//! S3-compatible object storage. Binary stays out of PostgreSQL.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicUsize, Ordering};
use std::time::Duration;

use futures_util::stream::{BoxStream, StreamExt as _};
use object_store::aws::{AmazonS3, AmazonS3Builder};
use object_store::memory::InMemory;
use object_store::path::Path;
use object_store::signer::Signer as _;
use object_store::{
    ClientOptions, GetOptions, GetRange, ObjectStoreExt as _, PutPayload, RetryConfig,
};
use tokio::sync::{Notify, Semaphore};
use tokio::time::{Instant, timeout_at};

/// Why a read from the object store failed. The text is for the server log only: it can carry the
/// endpoint, the bucket and the key, so no client ever sees it.
#[derive(Debug)]
pub enum StoreError {
    /// The store answered that the object is not there. For a file PostgreSQL knows, the two
    /// disagree: that is not a passing outage.
    Missing(String),
    /// The store could not be reached, did not answer in time, or answered that it is overloaded
    /// or not ready, also after the client's own retries. Trying again later may work.
    Unavailable(String),
    /// The store has no space left for what was to be written.
    Full(String),
    /// Anything else (refused credentials, a malformed answer, ...).
    Other(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing(detail) => write!(f, "object missing: {detail}"),
            Self::Unavailable(detail) => write!(f, "object storage unavailable: {detail}"),
            Self::Full(detail) => write!(f, "object storage full: {detail}"),
            Self::Other(detail) => write!(f, "object storage failed: {detail}"),
        }
    }
}

impl StoreError {
    fn from_store(error: object_store::Error) -> Self {
        if matches!(error, object_store::Error::NotFound { .. }) {
            return Self::Missing(error.to_string());
        }
        if is_full(&error.to_string()) {
            Self::Full(error.to_string())
        } else if is_transient(&error) {
            Self::Unavailable(error.to_string())
        } else {
            Self::Other(error.to_string())
        }
    }
}

/// The error of a read of a file the person may see: an outage is `StorageUnavailable` (try
/// again later); a missing object or another failure is an internal error, logged with its cause.
impl From<StoreError> for crate::CoreError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Unavailable(detail) => Self::StorageUnavailable(detail),
            StoreError::Full(detail) => Self::StorageFull(detail),
            other => Self::Internal(other.to_string()),
        }
    }
}

/// Whether the store's answer says it has no room. The pinned MinIO answers a full volume with `500 InternalError`,
/// "... cause(no space left on device)" (recorded on a small tmpfs volume); `XMinioStorageFull` is its answer when the
/// free space is under its reserve, and `507` is how other S3 stores say it.
fn is_full(answer: &str) -> bool {
    answer.contains("no space left on device")
        || answer.contains("XMinioStorageFull")
        || answer.contains("non-2xx status code: 507")
}

/// Whether the failure says the store is out of reach or not ready, as opposed to a refusal or a
/// defect. The HTTP client of `object_store` names the kind of a transport failure; the status of an
/// answer is not exposed as a type, so a `5xx` or `429` that is still there after the retries is
/// recognised by the text the client gives it.
fn is_transient(error: &(dyn std::error::Error + 'static)) -> bool {
    use object_store::client::{HttpError, HttpErrorKind};
    let mut current = Some(error);
    while let Some(error) = current {
        if let Some(http) = error.downcast_ref::<HttpError>() {
            return matches!(
                http.kind(),
                HttpErrorKind::Connect
                    | HttpErrorKind::Request
                    | HttpErrorKind::Timeout
                    | HttpErrorKind::Interrupted
            );
        }
        let text = error.to_string();
        if let Some(status) = text
            .strip_prefix("Server returned non-2xx status code: ")
            .and_then(|rest| rest.get(..3))
            && (status.starts_with('5') || status == "429")
        {
            return true;
        }
        current = error.source();
    }
    false
}

#[derive(Clone)]
pub struct ObjectStore {
    inner: Arc<dyn object_store::ObjectStore>,
    /// The S3 client again, for the bucket request `object_store` does not make. Absent for the
    /// in-memory store used by tests.
    s3: Option<Arc<AmazonS3>>,
    /// File uploads use the attempt deadline instead of a fixed HTTP request timeout.
    upload_s3: Option<Arc<AmazonS3>>,
    /// Test hook: the next this many `delete` calls fail before they touch the store. Shared by
    /// clones. Production leaves it at zero.
    delete_failures: Arc<AtomicU32>,
    /// Test hook: while set, reads fail as they do when the store cannot be reached. Shared by
    /// clones. Production never sets it.
    outage: Arc<AtomicBool>,
    /// Test hook: the next this many `put` calls fail before they write anything. Shared by clones.
    put_failures: Arc<AtomicU32>,
    /// Test hook: that many writes are answered "no space left".
    full_failures: Arc<AtomicU32>,
    /// When a write was last answered "no space left" (Unix seconds; 0 is never). Shared by clones.
    refused_full: Arc<AtomicI64>,
    /// Test hook: every successful `put` waits here before returning its response (see [`WriteGate`]).
    gate: Option<Arc<GateState>>,
}

/// Holds successful writes before they report back, so tests can interleave uploads and cancel a
/// caller even after the store has its bytes.
#[derive(Clone)]
pub struct WriteGate(Arc<GateState>);

struct GateState {
    arrived: AtomicUsize,
    changed: Notify,
    permits: Semaphore,
}

impl WriteGate {
    /// Returns once `count` writes have reached the gate.
    pub async fn wait_for_arrivals(&self, count: usize) {
        loop {
            let notified = self.0.changed.notified();
            if self.0.arrived.load(Ordering::SeqCst) >= count {
                return;
            }
            notified.await;
        }
    }

    /// Lets the next `count` held writes go, oldest first.
    pub fn release(&self, count: usize) {
        self.0.permits.add_permits(count);
    }
}

impl ObjectStore {
    /// The object store the environment describes. `PENFII_S3_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY` and `_SECRET_KEY`
    /// are set together or not at all: none is "no object storage" (`Ok(None)`), some is an error that names what
    /// is missing. `PENFII_S3_REGION` is optional.
    pub fn from_env() -> Result<Option<Self>, String> {
        Self::from_lookup(&crate::config::process_env)
    }

    pub fn from_lookup(lookup: crate::config::Lookup<'_>) -> Result<Option<Self>, String> {
        let Some(values) = crate::config::group(
            lookup,
            "object storage",
            &[
                "PENFII_S3_ENDPOINT",
                "PENFII_S3_BUCKET",
                "PENFII_S3_ACCESS_KEY",
                "PENFII_S3_SECRET_KEY",
            ],
        )?
        else {
            return Ok(None);
        };
        let [endpoint, bucket, access_key, secret_key]: [String; 4] = values
            .try_into()
            .map_err(|_| "object storage: four settings are needed".to_owned())?;
        let region =
            crate::config::get(lookup, "PENFII_S3_REGION").unwrap_or_else(|| "us-east-1".into());
        let endpoint = endpoint.trim_end_matches('/').to_string();
        // Path-style requests (`{endpoint}/{bucket}/{key}`), which MinIO needs.
        let builder = AmazonS3Builder::new()
            .with_endpoint(&endpoint)
            .with_bucket_name(&bucket)
            .with_region(&region)
            .with_access_key_id(&access_key)
            .with_secret_access_key(&secret_key)
            .with_virtual_hosted_style_request(false)
            .with_retry(RetryConfig {
                max_retries: 2,
                retry_timeout: Duration::from_secs(10),
                ..Default::default()
            });
        let options = ClientOptions::new().with_allow_http(endpoint.starts_with("http://"));
        let build = |options| {
            builder
                .clone()
                .with_client_options(options)
                .build()
                .map(Arc::new)
                .map_err(|error| format!("object storage is not usable: {error}"))
        };
        let s3 = build(options.clone())?;
        // Keep the connection timeout and retries. Only the fixed 30 s total request timeout
        // would cut off a progressing upload before its own size-based deadline.
        let upload_s3 = build(options.with_timeout_disabled())?;
        Ok(Some(Self {
            inner: s3.clone(),
            s3: Some(s3),
            upload_s3: Some(upload_s3),
            delete_failures: Arc::new(AtomicU32::new(0)),
            outage: Arc::new(AtomicBool::new(false)),
            put_failures: Arc::new(AtomicU32::new(0)),
            full_failures: Arc::new(AtomicU32::new(0)),
            refused_full: Arc::default(),
            gate: None,
        }))
    }

    /// An object store that keeps bytes in memory. Tests use it so file sharing can be checked end
    /// to end without MinIO; the product never builds one.
    pub fn in_memory() -> Self {
        Self {
            inner: Arc::new(InMemory::new()),
            s3: None,
            upload_s3: None,
            delete_failures: Arc::new(AtomicU32::new(0)),
            outage: Arc::new(AtomicBool::new(false)),
            put_failures: Arc::new(AtomicU32::new(0)),
            full_failures: Arc::new(AtomicU32::new(0)),
            refused_full: Arc::default(),
            gate: None,
        }
    }

    /// The in-memory store whose writes wait at a gate the test opens (see [`WriteGate`]). The product never builds one.
    pub fn in_memory_gated() -> (Self, WriteGate) {
        let gate = Arc::new(GateState {
            arrived: AtomicUsize::new(0),
            changed: Notify::new(),
            permits: Semaphore::new(0),
        });
        let mut store = Self::in_memory();
        store.gate = Some(gate.clone());
        (store, WriteGate(gate))
    }

    /// The next `count` calls to [`put`] fail without writing. Tests use it. Clones share the counter.
    pub fn fail_next_puts(&self, count: u32) {
        self.put_failures.store(count, Ordering::SeqCst);
    }

    /// How long ago this process was last refused a write for lack of space. `doctor` only reads, so
    /// this is how a full store shows there.
    pub fn seconds_since_full(&self) -> Option<u64> {
        let at = self.refused_full.load(Ordering::SeqCst);
        (at > 0).then(|| u64::try_from(chrono::Utc::now().timestamp() - at).unwrap_or(0))
    }

    fn full(&self, error: StoreError) -> StoreError {
        if matches!(error, StoreError::Full(_)) {
            self.refused_full
                .store(chrono::Utc::now().timestamp(), Ordering::SeqCst);
        }
        error
    }

    /// Test hook: the next `count` writes are answered "no space left".
    pub fn fill_up(&self, count: u32) {
        self.full_failures.store(count, Ordering::SeqCst);
    }

    /// The next `count` calls to [`delete`] fail without touching the store. Tests use it. Clones
    /// share the counter.
    pub fn fail_next_deletes(&self, count: u32) {
        self.delete_failures.store(count, Ordering::SeqCst);
    }

    /// While `down` is set, reads fail as they do when the store cannot be reached (tests of an
    /// outage and the recovery after it). Clones share it.
    pub fn simulate_outage(&self, down: bool) {
        self.outage.store(down, Ordering::SeqCst);
    }

    fn check_outage(&self) -> Result<(), StoreError> {
        if self.outage.load(Ordering::SeqCst) {
            return Err(StoreError::Unavailable("simulated outage".into()));
        }
        Ok(())
    }

    pub async fn ensure_bucket(&self) -> Result<(), String> {
        let Some(s3) = &self.s3 else {
            return Ok(());
        };
        // A presigned `PUT {endpoint}/{bucket}/` is CreateBucket.
        let url = s3
            .signed_url(
                reqwest::Method::PUT,
                &Path::default(),
                Duration::from_secs(60),
            )
            .await
            .map_err(|error| error.to_string())?;
        let status = crate::net::http_client()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| error.to_string())?
            .put(url)
            .send()
            .await
            .map_err(|error| error.to_string())?
            .status()
            .as_u16();
        if status == 200 || status == 409 {
            return Ok(());
        }
        Err(format!("bucket request failed: {status}"))
    }

    /// Writes an object. The payload is the caller's own buffers (`Bytes`, or a list of chunks), written as
    /// they are: no copy of the content is made here.
    pub async fn put(&self, key: &str, payload: impl Into<PutPayload>) -> Result<(), StoreError> {
        self.write(self.inner.as_ref(), key, payload.into()).await
    }

    pub(super) async fn put_upload(
        &self,
        key: &str,
        payload: PutPayload,
        deadline: Instant,
    ) -> Result<(), StoreError> {
        if Instant::now() >= deadline {
            return Err(StoreError::Unavailable(
                "object write deadline elapsed".into(),
            ));
        }
        let store = self
            .upload_s3
            .as_deref()
            .map_or(self.inner.as_ref(), |s3| s3);
        timeout_at(deadline, self.write(store, key, payload))
            .await
            .map_err(|_| StoreError::Unavailable("object write deadline elapsed".into()))?
    }

    async fn write(
        &self,
        store: &dyn object_store::ObjectStore,
        key: &str,
        payload: PutPayload,
    ) -> Result<(), StoreError> {
        if self.put_failures.load(Ordering::SeqCst) > 0 {
            self.put_failures.fetch_sub(1, Ordering::SeqCst);
            return Err(StoreError::Unavailable(
                "object write failed: injected".into(),
            ));
        }
        if self.full_failures.load(Ordering::SeqCst) > 0 {
            self.full_failures.fetch_sub(1, Ordering::SeqCst);
            return Err(self.full(StoreError::Full("object write failed: injected".into())));
        }
        store
            .put(&Path::from(key), payload)
            .await
            .map_err(|error| self.full(StoreError::from_store(error)))?;
        if let Some(gate) = &self.gate {
            gate.arrived.fetch_add(1, Ordering::SeqCst);
            gate.changed.notify_waiters();
            if let Ok(permit) = gate.permits.acquire().await {
                permit.forget();
            }
        }
        Ok(())
    }

    pub async fn get(&self, key: &str) -> Result<Vec<u8>, StoreError> {
        self.check_outage()?;
        let read = async { self.inner.get(&Path::from(key)).await?.bytes().await };
        read.await
            .map(|bytes| bytes.to_vec())
            .map_err(StoreError::from_store)
    }

    /// Opens an object for streaming. `range` is a half-open byte range inside the object; without
    /// it the whole object is served. Nothing but the requested bytes is read into memory at once.
    pub async fn open(
        &self,
        key: &str,
        range: Option<std::ops::Range<u64>>,
    ) -> Result<Opened, StoreError> {
        self.check_outage()?;
        let options = GetOptions {
            range: range.map(GetRange::Bounded),
            ..GetOptions::default()
        };
        let result = self
            .inner
            .get_opts(&Path::from(key), options)
            .await
            .map_err(StoreError::from_store)?;
        let size = result.meta.size;
        let range = result.range.clone();
        // Once the first bytes are on their way the status cannot change any more: a store that
        // fails now ends the transfer early, and the client sees an incomplete download.
        let stream = result
            .into_stream()
            .map(|chunk| {
                chunk.map_err(|error| {
                    tracing::warn!(%error, "object read failed while it was being sent");
                    std::io::Error::other(error.to_string())
                })
            })
            .boxed();
        Ok(Opened {
            size,
            range,
            stream,
        })
    }

    /// The size of a stored object, without reading it.
    pub async fn size(&self, key: &str) -> Result<u64, StoreError> {
        self.check_outage()?;
        self.inner
            .head(&Path::from(key))
            .await
            .map(|meta| meta.size)
            .map_err(StoreError::from_store)
    }

    /// Whether the store answers, within `limit`: a metadata request for a key that is never
    /// written (it reads and changes nothing). "Not found" is an answer. The client's own retries
    /// are cut off at `limit`.
    pub async fn probe(&self, limit: Duration) -> Result<(), StoreError> {
        self.check_outage()?;
        match tokio::time::timeout(limit, self.inner.head(&Path::from(PROBE_KEY))).await {
            Ok(Ok(_)) | Ok(Err(object_store::Error::NotFound { .. })) => Ok(()),
            Ok(Err(error)) => Err(StoreError::from_store(error)),
            Err(_) => Err(StoreError::Unavailable(format!(
                "no answer within {} ms",
                limit.as_millis()
            ))),
        }
    }

    /// Every object of the bucket (`admin-cli files-verify`). The order is not defined, and a listing that fails
    /// part of the way is an error, never a shorter list.
    pub async fn list(&self) -> Result<Vec<Listed>, StoreError> {
        self.check_outage()?;
        let mut listing = self.inner.list(None);
        let mut all = Vec::new();
        while let Some(entry) = listing.next().await {
            let entry = entry.map_err(StoreError::from_store)?;
            all.push(Listed {
                key: entry.location.to_string(),
                bytes: entry.size,
                modified: entry.last_modified,
            });
        }
        Ok(all)
    }

    /// A missing object counts as deleted.
    pub async fn delete(&self, key: &str) -> Result<(), String> {
        if self.delete_failures.load(Ordering::SeqCst) > 0 {
            self.delete_failures.fetch_sub(1, Ordering::SeqCst);
            return Err("object delete failed: injected".into());
        }
        match self.inner.delete(&Path::from(key)).await {
            Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
            Err(error) => Err(format!("object delete failed: {error}")),
        }
    }
}

/// One object of a listing.
#[derive(Debug, Clone)]
pub struct Listed {
    pub key: String,
    pub bytes: u64,
    pub modified: chrono::DateTime<chrono::Utc>,
}

/// The key the readiness probe asks about. Nothing is stored under it.
const PROBE_KEY: &str = "readiness/probe";

/// An object being read: its full size, the byte range the stream carries, and the stream.
pub struct Opened {
    pub size: u64,
    pub range: std::ops::Range<u64>,
    pub stream: BoxStream<'static, Result<bytes::Bytes, std::io::Error>>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// An S3 client for a server on `port` (nothing needs to answer there).
    fn s3_at(port: u16) -> ObjectStore {
        let env = std::collections::HashMap::from([
            ("PENFII_S3_ENDPOINT", format!("http://127.0.0.1:{port}")),
            ("PENFII_S3_BUCKET", "probe-test".to_owned()),
            ("PENFII_S3_ACCESS_KEY", "key".to_owned()),
            ("PENFII_S3_SECRET_KEY", "secret".to_owned()),
        ]);
        let lookup = move |name: &str| env.get(name).cloned();
        ObjectStore::from_lookup(&lookup).unwrap().unwrap()
    }

    /// A server that answers every request with `status` (or, with `None`, takes the connection and
    /// never answers).
    async fn answering(status: Option<&'static str>) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buffer = vec![0u8; 8192];
                    loop {
                        match socket.read(&mut buffer).await {
                            Ok(0) | Err(_) => return,
                            Ok(_) => {}
                        }
                        let Some(status) = status else { continue };
                        let reply = format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\n\r\n");
                        if socket.write_all(reply.as_bytes()).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn an_s3_upload_can_outlast_the_default_http_request_timeout() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let store = s3_at(listener.local_addr().unwrap().port());
        let write = store.put_upload(
            "file",
            "x".into(),
            Instant::now() + Duration::from_secs(120),
        );
        tokio::pin!(write);
        let read_request = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") {
                headers.push(socket.read_u8().await.unwrap());
            }
            assert_eq!(socket.read_u8().await.unwrap(), b'x');
            socket
        };
        let mut socket = tokio::select! {
            socket = read_request => socket,
            result = &mut write => panic!("PUT returned before the server read its body: {result:?}"),
        };

        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(31)).await;
        assert!(futures_util::poll!(&mut write).is_pending());
        tokio::time::resume();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\netag: \"stored\"\r\n\r\n")
            .await
            .unwrap();
        tokio::select! {
            result = &mut write => result.unwrap(),
            _ = listener.accept() => panic!("the original PUT timed out and was retried"),
        }
    }

    fn closed_port() -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn a_store_that_cannot_be_reached_or_is_not_ready_is_unavailable() {
        let refused = s3_at(closed_port());
        assert!(matches!(
            refused.size("a/b").await,
            Err(StoreError::Unavailable(_))
        ));
        assert!(matches!(
            refused.probe(Duration::from_secs(2)).await,
            Err(StoreError::Unavailable(_))
        ));
        let busy = s3_at(answering(Some("503 Service Unavailable")).await);
        assert!(matches!(
            busy.get("a/b").await,
            Err(StoreError::Unavailable(_))
        ));
        assert!(matches!(
            busy.open("a/b", None).await,
            Err(StoreError::Unavailable(_))
        ));
    }

    #[tokio::test]
    async fn a_missing_object_and_a_refusal_are_not_an_outage() {
        let missing = s3_at(answering(Some("404 Not Found")).await);
        assert!(matches!(
            missing.size("a/b").await,
            Err(StoreError::Missing(_))
        ));
        assert!(
            missing.probe(Duration::from_secs(2)).await.is_ok(),
            "an answer"
        );
        let refused = s3_at(answering(Some("403 Forbidden")).await);
        assert!(matches!(
            refused.size("a/b").await,
            Err(StoreError::Other(_))
        ));
        let memory = ObjectStore::in_memory();
        assert!(matches!(
            memory.size("a/b").await,
            Err(StoreError::Missing(_))
        ));
        assert!(memory.probe(Duration::from_secs(2)).await.is_ok());
    }

    #[tokio::test]
    async fn the_probe_of_a_store_that_never_answers_ends_at_its_limit() {
        let silent = s3_at(answering(None).await);
        let started = std::time::Instant::now();
        let probe = silent.probe(Duration::from_millis(500)).await;
        assert!(matches!(probe, Err(StoreError::Unavailable(_))));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn the_core_error_of_an_outage_is_unavailable_and_of_the_rest_internal() {
        assert!(matches!(
            crate::CoreError::from(StoreError::Unavailable("x".into())),
            crate::CoreError::StorageUnavailable(_)
        ));
        for other in [
            StoreError::Missing("x".into()),
            StoreError::Other("x".into()),
        ] {
            assert!(matches!(
                crate::CoreError::from(other),
                crate::CoreError::Internal(_)
            ));
        }
    }
}

#[cfg(test)]
mod full_tests {
    use super::is_full;

    #[test]
    fn a_full_volume_is_told_from_an_outage_and_from_a_defect() {
        // What the pinned MinIO answered on a full tmpfs volume.
        assert!(is_full(
            "Server returned non-2xx status code: 500 Internal Server Error: <Error><Code>InternalError</Code>\
             <Message>We encountered an internal error, please try again.: cause(no space left on device)</Message></Error>"
        ));
        assert!(is_full("<Code>XMinioStorageFull</Code>"));
        assert!(is_full(
            "Server returned non-2xx status code: 507 Insufficient Storage"
        ));
        assert!(!is_full(
            "Server returned non-2xx status code: 503 Service Unavailable: <Code>SlowDown</Code>"
        ));
        assert!(!is_full(
            "Server returned non-2xx status code: 403 Forbidden"
        ));
    }
}
