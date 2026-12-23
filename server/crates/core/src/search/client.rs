//! A small OpenSearch HTTP client. Nothing outside `search` knows about index names or the query DSL.

use std::time::Duration;

pub use reqwest::Method;
use serde_json::Value;

#[derive(Debug)]
pub enum OsError {
    /// Could not connect, timed out, or the server answered 5xx.
    Unavailable(String),
    /// The server understood and refused (4xx). Carries the status and the error type only.
    Rejected(u16, String),
}

/// Whose failure it is. What is sent again, and how (and what an attempt is worth), hangs on this.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// The content's own: this document (or a request this large or this malformed) is refused however often it is
    /// sent. A batch is split to find the one that is.
    Poison,
    /// The service's state (unreachable, overloaded, not permitted, not there): nothing about any one document. The
    /// batch is given back as it is.
    Service,
}

impl Failure {
    /// The class of the status of one bulk item.
    pub fn of_item(status: u64) -> Self {
        match status {
            401 | 403 | 404 | 429 | 500.. => Failure::Service,
            _ => Failure::Poison,
        }
    }
}

impl OsError {
    pub fn failure(&self) -> Failure {
        match self {
            OsError::Rejected(400 | 413, _) => Failure::Poison,
            _ => Failure::Service,
        }
    }

    pub fn code(&self) -> String {
        match self {
            OsError::Unavailable(_) => "search_unavailable".into(),
            OsError::Rejected(status, kind) => format!("search_rejected_{status}_{kind}"),
        }
    }
}

/// What Local use gets when `PENFII_OPENSEARCH_INDEX_PREFIX` is not set. Every other
/// environment sets its own, so two environments never share index names.
pub const DEFAULT_PREFIX: &str = "penfii-dev";

/// Lower case letters, digits, `-` and `_`, starting with a letter or digit: valid in an index name.
pub fn valid_prefix(prefix: &str) -> bool {
    let mut chars = prefix.chars();
    prefix.len() <= 40
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

#[derive(Clone)]
pub struct OsConfig {
    pub url: String,
    pub user: Option<String>,
    pub password: Option<String>,
    pub prefix: String,
    pub search_timeout: Duration,
    pub bulk_timeout: Duration,
}

impl OsConfig {
    /// Not set `PENFII_OPENSEARCH_URL`: no search (`Ok(None)`). `PENFII_OPENSEARCH_USER` and `_PASSWORD` are set
    /// together or not at all, and only make sense with the URL.
    pub fn from_env() -> Result<Option<Self>, String> {
        Self::from_lookup(&crate::config::process_env)
    }

    pub fn from_lookup(lookup: crate::config::Lookup<'_>) -> Result<Option<Self>, String> {
        let credentials = crate::config::group(
            lookup,
            "OpenSearch credentials",
            &["PENFII_OPENSEARCH_USER", "PENFII_OPENSEARCH_PASSWORD"],
        )?;
        let Some(url) = crate::config::get(lookup, "PENFII_OPENSEARCH_URL") else {
            if credentials.is_some() {
                return Err("PENFII_OPENSEARCH_USER and PENFII_OPENSEARCH_PASSWORD are set but PENFII_OPENSEARCH_URL is not".into());
            }
            return Ok(None);
        };
        let (user, password) = match credentials {
            Some(values) => {
                let [user, password]: [String; 2] = values
                    .try_into()
                    .map_err(|_| "OpenSearch credentials: two settings are needed".to_owned())?;
                (Some(user), Some(password))
            }
            None => (None, None),
        };
        Ok(Some(Self {
            url: url.trim_end_matches('/').to_owned(),
            user,
            password,
            prefix: crate::config::get(lookup, "PENFII_OPENSEARCH_INDEX_PREFIX")
                .unwrap_or_else(|| DEFAULT_PREFIX.into()),
            search_timeout: Duration::from_secs(5),
            bulk_timeout: Duration::from_secs(30),
        }))
    }

    pub fn with_prefix(url: &str, prefix: &str) -> Self {
        Self {
            url: url.trim_end_matches('/').to_owned(),
            user: None,
            password: None,
            prefix: prefix.to_owned(),
            search_timeout: Duration::from_secs(5),
            bulk_timeout: Duration::from_secs(30),
        }
    }
}

#[derive(Clone)]
pub struct OsClient {
    http: reqwest::Client,
    pub config: OsConfig,
}

impl OsClient {
    pub fn new(config: OsConfig) -> Result<Self, String> {
        if !valid_prefix(&config.prefix) {
            return Err(format!(
                "PENFII_OPENSEARCH_INDEX_PREFIX {:?} must be 1 to 40 characters of a-z, 0-9, '-' or '_'",
                config.prefix
            ));
        }
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(2))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { http, config })
    }

    pub async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<(u16, Value), OsError> {
        self.send(
            method,
            path,
            body.map(|b| b.to_string()),
            "application/json",
            timeout,
        )
        .await
    }

    pub async fn search_request(&self, path: &str, body: &Value) -> Result<(u16, Value), OsError> {
        self.request(Method::POST, path, Some(body), self.config.search_timeout)
            .await
    }

    pub async fn admin(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(u16, Value), OsError> {
        self.request(method, path, body, self.config.bulk_timeout)
            .await
    }

    /// A request refused as a whole (4xx) is an error: its answer names no item, and nothing was written.
    pub async fn bulk(&self, ndjson: String) -> Result<Value, OsError> {
        let (status, value) = self
            .send(
                Method::POST,
                "/_bulk",
                Some(ndjson),
                "application/x-ndjson",
                self.config.bulk_timeout,
            )
            .await?;
        if status == 429 {
            return Err(OsError::Unavailable(format!("status {status}")));
        }
        if !(200..300).contains(&status) {
            let kind = value["error"]["type"].as_str().unwrap_or("unknown");
            return Err(OsError::Rejected(status, kind.to_owned()));
        }
        Ok(value)
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<String>,
        content_type: &str,
        timeout: Duration,
    ) -> Result<(u16, Value), OsError> {
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.config.url))
            .timeout(timeout);
        if let (Some(user), Some(password)) = (&self.config.user, &self.config.password) {
            request = request.basic_auth(user, Some(password));
        }
        if let Some(body) = body {
            request = request.header("content-type", content_type).body(body);
        }
        let response = request
            .send()
            .await
            .map_err(|e| OsError::Unavailable(e.to_string()))?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| OsError::Unavailable(e.to_string()))?;
        let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if status >= 500 {
            return Err(OsError::Unavailable(format!("status {status}")));
        }
        Ok((status, value))
    }

    pub fn alias(&self, kind: &str) -> String {
        format!("{}-{kind}", self.config.prefix)
    }
}
