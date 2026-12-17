//! [`HttpsBackend`] — read-only HTTP(S) static-host adapter.
//!
//! The simplest backend and the reference for the ranged-read path every other adapter
//! shares: a plain `GET`, or a `GET` carrying an HTTP `Range` header that MUST come back
//! as `206 Partial Content` (spike S0.5 confirmed IPFS gateways, MinIO and nginx all
//! honor Range → 206). Any static host or mirror works; writes are unsupported (a
//! read-only mirror), so [`HttpsBackend::put`] errors.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use reqwest::{Client, StatusCode};

use super::{ByteRange, Caps, Health, PackBackend, PackMeta, Uri};
use crate::error::{Error, Result};

/// A read-only HTTP(S) backend over an arbitrary static host.
#[derive(Debug, Clone)]
pub struct HttpsBackend {
    client: Client,
}

impl Default for HttpsBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpsBackend {
    /// Build a backend with a fresh HTTP client that has the storage connect and idle-read
    /// timeouts ([`crate::storage::http_client`]).
    pub fn new() -> Self {
        Self {
            client: crate::storage::http_client(),
        }
    }

    /// Build a backend over an existing client (share a connection pool).
    pub fn with_client(client: Client) -> Self {
        Self { client }
    }
}

/// Map a transport-level reqwest error onto the crate error taxonomy (there is no
/// dedicated network variant; a failed request is an I/O failure).
pub(crate) fn transport_err(context: &str, e: &reqwest::Error) -> Error {
    Error::Io(format!("{context}: {}", describe_transport(e)))
}

/// A reqwest failure in a few words plus its root cause (`Connection refused`, `dns error:
/// …`), which reqwest's own message ("error sending request for url (…)") leaves out. The
/// URL is not repeated: callers name the candidate already.
fn describe_transport(e: &reqwest::Error) -> String {
    let kind = if e.is_connect() {
        "could not connect"
    } else if e.is_timeout() {
        "timed out"
    } else if e.is_body() || e.is_decode() {
        "the response broke off"
    } else {
        "request failed"
    };
    // The innermost cause: the OS or resolver error.
    let root = std::iter::successors(std::error::Error::source(e), |c| c.source()).last();
    // No source (a builder, redirect or status error): reqwest's own text, minus the URL.
    let detail = root.map_or_else(
        || {
            let mut e = e.to_string();
            if let Some(url) = e.find(" for url (") {
                e.truncate(url);
            }
            e
        },
        ToString::to_string,
    );
    format!("{kind}: {detail}")
}

#[async_trait::async_trait]
impl PackBackend for HttpsBackend {
    fn scheme(&self) -> &'static str {
        "https"
    }

    fn caps(&self) -> Caps {
        // Read-only; browser reads depend on the host's CORS headers (reported by
        // `dg storage status`), so advertise both read consumers.
        Caps {
            read_cli: true,
            read_browser: true,
            write_cli: false,
            write_browser: false,
        }
    }

    async fn put(&self, _bytes: &[u8], _meta: &PackMeta) -> Result<Vec<Uri>> {
        Err(Error::Config(
            "the https backend is read-only; use s3/ipfs/platform to write".into(),
        ))
    }

    async fn get(&self, uri: &Uri, range: Option<ByteRange>) -> Result<Vec<u8>> {
        http_get(&self.client, &uri.0, range).await
    }

    async fn get_capped(&self, uri: &Uri, max_bytes: u64) -> Result<Vec<u8>> {
        http_get_capped(&self.client, &uri.0, None, Some(max_bytes)).await
    }

    async fn probe(&self, uri: &Uri) -> Result<Health> {
        http_probe(&self.client, &uri.0).await
    }
}

/// Shared GET (with optional Range) used by the https and s3 adapters — both read plain
/// HTTP URLs. A ranged request asserts `206`; a full request accepts `200`/`206`.
pub(crate) async fn http_get(
    client: &Client,
    url: &str,
    range: Option<ByteRange>,
) -> Result<Vec<u8>> {
    http_get_capped(client, url, range, None).await
}

/// [`http_get`] that refuses to buffer more than `max_bytes` (a hostile or broken host
/// streaming without end must cost a failed candidate, not the reader's memory).
pub(crate) async fn http_get_capped(
    client: &Client,
    url: &str,
    range: Option<ByteRange>,
    max_bytes: Option<u64>,
) -> Result<Vec<u8>> {
    http_get_watched(client, url, range, max_bytes, None).await
}

/// [`http_get_capped`] that sets `flowing` as soon as the first body byte arrives (a
/// reader's signal that a copy is really streaming, not stuck waiting for a gateway).
pub(crate) async fn http_get_watched(
    client: &Client,
    url: &str,
    range: Option<ByteRange>,
    max_bytes: Option<u64>,
    flowing: Option<&AtomicBool>,
) -> Result<Vec<u8>> {
    let mut req = client.get(url);
    if let Some(r) = range {
        req = req.header(reqwest::header::RANGE, r.http_header_value());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| transport_err("GET request failed", &e))?;

    let status = resp.status();
    if status == StatusCode::NOT_FOUND {
        return Err(Error::NotFound);
    }
    if range.is_some() {
        // A ranged read MUST be served as 206 — a 200 means the host ignored Range and
        // returned the whole object, which would corrupt a partial-clone/browse read.
        if status != StatusCode::PARTIAL_CONTENT {
            return Err(Error::Io(format!(
                "ranged GET {url} expected 206 Partial Content, got {status}"
            )));
        }
    } else if !status.is_success() {
        return Err(Error::Io(format!("GET {url} failed with status {status}")));
    }

    read_body_watched(resp, max_bytes, url, flowing).await
}

/// Why a body was refused for exceeding the size expected of it ([`read_body_watched`]): when
/// that size is the artifact's own, the host is serving other bytes, not failing to answer.
pub(crate) const LARGER_THAN_EXPECTED: &str = "response is larger than the expected";

/// Ceiling on initial `Vec::with_capacity` pre-allocation from a response's `Content-Length`:
/// prevents a lying `Content-Length` header (or a bogus large manifest `sizeBytes`) from causing
/// an immediate OOM before any bytes actually arrive, while still avoiding reallocations for
/// small responses.
pub(crate) const MAX_INITIAL_PRESIZE: usize = 64 * 1024;

/// Initial buffer capacity for [`read_body_watched`], clamped to [`MAX_INITIAL_PRESIZE`].
pub(crate) fn initial_presize(content_length: Option<u64>, max_bytes: Option<u64>) -> usize {
    match (content_length, max_bytes) {
        (Some(len), Some(m)) => usize::try_from(len.min(m))
            .unwrap_or(MAX_INITIAL_PRESIZE)
            .min(MAX_INITIAL_PRESIZE),
        _ => 0,
    }
}

/// Read a response body, erroring as soon as it exceeds `max_bytes` (checked against
/// `Content-Length` up front and against the running total while streaming), and setting
/// `flowing` when the first non-empty chunk arrives.
pub(crate) async fn read_body_watched(
    mut resp: reqwest::Response,
    max_bytes: Option<u64>,
    what: &str,
    flowing: Option<&AtomicBool>,
) -> Result<Vec<u8>> {
    let too_big = |n: u64| match max_bytes {
        Some(m) if n > m => Err(Error::Io(format!(
            "{what}: {LARGER_THAN_EXPECTED} {m} bytes; refusing to read it"
        ))),
        _ => Ok(()),
    };
    if let Some(len) = resp.content_length() {
        too_big(len)?;
    }
    // Clamp the initial pre-allocation to a small ceiling so a lying `Content-Length` cannot
    // trigger an OOM before any bytes arrive; each received chunk is checked before being kept,
    // so the buffer never grows past `max_bytes`.
    let presize = initial_presize(resp.content_length(), max_bytes);
    let mut out = Vec::with_capacity(presize);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| transport_err("reading response body", &e))?
    {
        if !chunk.is_empty() {
            if let Some(f) = flowing {
                f.store(true, Ordering::Relaxed);
            }
        }
        too_big((out.len() as u64).saturating_add(chunk.len() as u64))?;
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Truncate `s` to at most `max` bytes on a char boundary, marking the cut with `…`.
pub(crate) fn truncate_chars(mut s: String, max: usize) -> String {
    if s.len() > max {
        let mut cut = max;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        s.truncate(cut);
        s.push('…');
    }
    s
}

/// Shared HEAD probe used by the https and s3 adapters.
pub(crate) async fn http_probe(client: &Client, url: &str) -> Result<Health> {
    let started = Instant::now();
    let resp = client.head(url).send().await;
    let latency = started.elapsed();

    match resp {
        Ok(r) if r.status().is_success() => {
            let size = r
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok());
            Ok(Health {
                ok: true,
                size,
                latency,
            })
        }
        Ok(_) | Err(_) => Ok(Health::down(latency)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_presize_clamps_large_content_length() {
        assert_eq!(
            initial_presize(Some(1 << 40), Some(1 << 40)),
            MAX_INITIAL_PRESIZE
        );
        assert_eq!(
            initial_presize(Some(2 << 30), Some(2 << 30)),
            MAX_INITIAL_PRESIZE
        );
        assert_eq!(initial_presize(Some(128), Some(1024)), 128);
        assert_eq!(initial_presize(Some(4096), Some(1024)), 1024);
        assert_eq!(initial_presize(None, Some(1024)), 0);
        assert_eq!(initial_presize(Some(1024), None), 0);
    }

    #[tokio::test]
    async fn read_body_watched_clamps_presize_and_enforces_streaming_cap() {
        use std::io::{BufRead as _, BufReader, Write as _};

        // Host advertising a 1 TiB Content-Length and closing immediately must not OOM on
        // initial Vec::with_capacity even if max_bytes were huge.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                        break;
                    }
                }
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-length: 1099511627776\r\nconnection: close\r\n\r\n",
                );
            }
        });
        let client = reqwest::Client::new();
        let err = http_get_capped(&client, &format!("http://{addr}/huge"), None, Some(1 << 40))
            .await
            .unwrap_err()
            .to_string();
        assert!(!err.is_empty());

        // Host streaming chunked bytes past max_bytes (no Content-Length) is still rejected.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                        break;
                    }
                }
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n");
                let _ = stream.write_all(&vec![b'a'; 16 * 1024]);
            }
        });
        let err = http_get_capped(&client, &format!("http://{addr}/stream"), None, Some(4096))
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains(LARGER_THAN_EXPECTED), "{err}");
    }
}
