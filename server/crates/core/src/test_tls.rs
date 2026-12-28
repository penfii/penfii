//! What the HTTP clients that leave the deployment (sign-in providers, push services) do on the wire: whom they trust,
//! what they offer and send, and whether they go through a proxy of the environment. The same checks run against
//! whatever HTTP library builds the clients.

use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_rustls::LazyConfigAcceptor;
use tokio_rustls::rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio_rustls::rustls::{ServerConfig, crypto::aws_lc_rs, server::Acceptor};

/// What a server of this module has received.
#[derive(Default)]
pub(crate) struct Seen {
    /// The protocols each TLS client offered.
    pub(crate) offered: Vec<Vec<String>>,
    /// The head of each request that arrived.
    pub(crate) requests: Vec<String>,
}

pub(crate) struct Server {
    pub(crate) url: String,
    /// The certificate authority that signed the server's certificate, which no root store holds.
    pub(crate) ca_pem: String,
    pub(crate) ca_der: Vec<u8>,
    pub(crate) seen: Arc<Mutex<Seen>>,
}

const REDIRECT: &str =
    "HTTP/1.1 302 Found\r\nlocation: /elsewhere\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";

async fn answer<S: AsyncReadExt + AsyncWriteExt + Unpin>(mut stream: S, seen: &Mutex<Seen>) {
    let mut head = Vec::new();
    let mut buffer = [0u8; 1024];
    while !head.windows(4).any(|end| end == b"\r\n\r\n") {
        match stream.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(n) => head.extend_from_slice(&buffer[..n]),
        }
    }
    if head.is_empty() {
        return;
    }
    let head = String::from_utf8_lossy(&head).into_owned();
    seen.lock().unwrap().requests.push(head);
    let _ = stream.write_all(REDIRECT.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// What differs from a certificate for 127.0.0.1, in date, under a root that may name anything.
pub(crate) struct Shape {
    /// The only DNS name (and those below it) the root may certify.
    pub(crate) roots_names: Option<String>,
    /// The name or address in the server's certificate.
    pub(crate) certified: &'static str,
    /// The host of the server's URL.
    pub(crate) host: &'static str,
    pub(crate) expired: bool,
}

impl Default for Shape {
    fn default() -> Self {
        Self {
            roots_names: None,
            certified: "127.0.0.1",
            host: "127.0.0.1",
            expired: false,
        }
    }
}

/// An HTTPS server on 127.0.0.1 that answers every request with a redirect.
pub(crate) async fn https() -> Server {
    https_as(Shape::default()).await
}

pub(crate) async fn https_as(mut shape: Shape) -> Server {
    // A root limited to DNS names certifies a DNS name; a limit on those says nothing about an address.
    if shape.roots_names.is_some() {
        shape.certified = shape.host;
    }
    let ca_key = rcgen::KeyPair::generate().unwrap();
    let mut ca = rcgen::CertificateParams::new(Vec::new()).unwrap();
    ca.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    if let Some(name) = shape.roots_names {
        ca.name_constraints = Some(rcgen::NameConstraints {
            permitted_subtrees: vec![rcgen::GeneralSubtree::DnsName(name)],
            excluded_subtrees: Vec::new(),
        });
    }
    let root = ca.self_signed(&ca_key).unwrap();
    let (ca_pem, ca_der) = (root.pem(), root.der().to_vec());
    let issuer = rcgen::Issuer::new(ca, ca_key);
    let key = rcgen::KeyPair::generate().unwrap();
    let mut leaf = rcgen::CertificateParams::new(vec![shape.certified.to_owned()]).unwrap();
    if shape.expired {
        leaf.not_before = rcgen::date_time_ymd(2000, 1, 1);
        leaf.not_after = rcgen::date_time_ymd(2001, 1, 1);
    }
    let leaf = leaf.signed_by(&key, &issuer).unwrap();
    let mut config = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf.der().clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der())),
        )
        .unwrap();
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    let config = Arc::new(config);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let url = format!("https://{}:{port}/", shape.host);
    let seen = Arc::new(Mutex::new(Seen::default()));
    let record = seen.clone();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let (config, seen) = (config.clone(), record.clone());
            tokio::spawn(async move {
                let Ok(start) = LazyConfigAcceptor::new(Acceptor::default(), tcp).await else {
                    return;
                };
                let offered = start
                    .client_hello()
                    .alpn()
                    .into_iter()
                    .flatten()
                    .map(|name| String::from_utf8_lossy(name).into_owned())
                    .collect();
                seen.lock().unwrap().offered.push(offered);
                if let Ok(stream) = start.into_stream(config).await {
                    answer(stream, &seen).await;
                }
            });
        }
    });
    Server {
        url,
        ca_pem,
        ca_der,
        seen,
    }
}

/// A plain server on 127.0.0.1 that answers every request with a redirect: what a client sends can be read here, and it
/// stands in for a proxy.
pub(crate) async fn plain() -> (String, Arc<Mutex<Seen>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Seen::default()));
    let record = seen.clone();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let seen = record.clone();
            tokio::spawn(async move { answer(tcp, &seen).await });
        }
    });
    (url, seen)
}

/// Every check of one client. `send` makes a GET with the client as production builds it and gives the status, or the
/// whole error as text. `test` is the name of the calling test, which runs again as a process of its own for what only
/// the environment of a process can show.
pub(crate) async fn check<F, Fut>(test: &str, through_the_environments_proxy: bool, send: F)
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<u16, String>>,
{
    if let Ok(url) = std::env::var("PENFII_TEST_CLIENT_URL") {
        // The child process.
        let error = send(url)
            .await
            .expect_err("nothing in the environment makes it trusted");
        if std::env::var_os("SSL_CERT_FILE").is_some() {
            assert!(error.contains("UnknownIssuer"), "{error}");
        }
        return;
    }

    // A certificate that the bundled roots did not sign is refused before anything is sent.
    let server = https().await;
    let error = send(server.url.clone()).await.expect_err("not trusted");
    assert!(error.contains("UnknownIssuer"), "{error}");
    {
        let seen = server.seen.lock().unwrap();
        assert_eq!(seen.offered, [vec!["http/1.1".to_owned()]]);
        assert!(seen.requests.is_empty());
    }
    // The server is sound: a client that is told of its authority reaches it.
    let told = reqwest::Client::builder()
        .add_root_certificate(reqwest::Certificate::from_pem(server.ca_pem.as_bytes()).unwrap())
        .redirect(reqwest::redirect::Policy::none())
        .http1_only()
        .build()
        .unwrap();
    assert_eq!(
        told.get(&server.url)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        302
    );

    // The roots are the ones in the binary: an authority that the environment names is not one of them.
    let file = std::env::temp_dir().join(format!("penfii-test-ca-{}.pem", uuid::Uuid::new_v4()));
    std::fs::write(&file, &server.ca_pem).unwrap();
    child(
        test,
        &[
            ("PENFII_TEST_CLIENT_URL", &server.url),
            ("SSL_CERT_FILE", file.to_str().unwrap()),
        ],
    )
    .await;
    std::fs::remove_file(&file).unwrap();

    // A redirect is not followed, and no compression is asked for.
    let (url, seen) = plain().await;
    assert_eq!(send(format!("{url}/here")).await, Ok(302));
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.requests.len(), 1);
        let head = seen.requests[0].to_ascii_lowercase();
        assert!(head.starts_with("get /here http/1.1\r\n"), "{head}");
        assert!(!head.contains("accept-encoding"), "{head}");
    }

    let (proxy, seen) = plain().await;
    child(
        test,
        &[
            ("PENFII_TEST_CLIENT_URL", "https://provider.invalid/"),
            ("HTTPS_PROXY", &proxy),
        ],
    )
    .await;
    let asked: Vec<String> = seen
        .lock()
        .unwrap()
        .requests
        .iter()
        .map(|head| head.lines().next().unwrap().to_owned())
        .collect();
    if through_the_environments_proxy {
        assert_eq!(asked, ["CONNECT provider.invalid:443 HTTP/1.1"]);
    } else {
        assert!(asked.is_empty(), "{asked:?}");
    }
}

/// Runs the named test alone in a new process whose environment holds only `environment`.
async fn child(test: &str, environment: &[(&str, &str)]) {
    let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
    command
        .args([test, "--exact"])
        .env_clear()
        .envs(environment.iter().copied());
    let output = command.output().await.unwrap();
    let said = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && said.contains("1 passed"),
        "{said}{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
