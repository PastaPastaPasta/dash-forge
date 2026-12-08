//! The `dti` relay's HTTP API: `GET /v1/rooms/<room>/messages?after=N` pages the room's
//! envelopes (`{messages:[{envelope}], next, more}`); `POST` to the same path adds one.

use std::sync::Arc;

use serde_json::Value;

use crate::storage::egress::{may_fetch, PublicOnlyResolver, Trusted};

use super::ceremony::room_name_ok;
use super::OrgError;

pub const DEFAULT_RELAY: &str = "https://multisig.dashhq.org";
const MAX_PAGES: usize = 200;
const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_MESSAGES: usize = 10_000;
const MAX_ERROR_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone)]
pub struct Relay {
    http: reqwest::Client,
    base: String,
}

/// A relay URL as given, normalized: strictly a public `https://` URL with no credentials,
/// query, or fragment.
pub fn normalize_url(url: &str) -> Result<String, OrgError> {
    let url = url.trim().trim_end_matches('/');
    let parsed =
        reqwest::Url::parse(url).map_err(|_| OrgError::Relay(format!("{url} is not a URL")))?;
    if parsed.query().is_some()
        || parsed.fragment().is_some()
        || !may_fetch(url, &Trusted::default())
    {
        return Err(OrgError::Relay(format!(
            "{url}: a relay address must be a public https:// URL"
        )));
    }
    Ok(url.to_string())
}

impl Relay {
    pub fn new(url: &str) -> Result<Self, OrgError> {
        let base = normalize_url(url)?;
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .connect_timeout(std::time::Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .dns_resolver(Arc::new(PublicOnlyResolver::public_only()))
            .user_agent(concat!("dash-forge/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| OrgError::Relay(e.to_string()))?;
        Ok(Self { http, base })
    }

    #[cfg(test)]
    fn new_for_test(base: &str) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .expect("test relay client");
        Self {
            http,
            base: base.trim_end_matches('/').to_string(),
        }
    }

    pub fn url(&self) -> &str {
        &self.base
    }

    fn messages_url(&self, room: &str) -> Result<String, OrgError> {
        if !room_name_ok(room) {
            return Err(OrgError::Malformed(format!("{room} is not a group id")));
        }
        Ok(format!("{}/v1/rooms/{room}/messages", self.base))
    }

    /// Every envelope in `room`.
    pub async fn messages(&self, room: &str) -> Result<Vec<Value>, OrgError> {
        self.messages_bounded(room, MAX_PAGE_BYTES, MAX_MESSAGES)
            .await
    }

    async fn messages_bounded(
        &self,
        room: &str,
        max_page_bytes: usize,
        max_messages: usize,
    ) -> Result<Vec<Value>, OrgError> {
        let url = self.messages_url(room)?;
        let mut out = Vec::new();
        let mut after: i64 = 0;
        for _ in 0..MAX_PAGES {
            let response = self
                .http
                .get(&url)
                .query(&[("after", after)])
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
                .map_err(|e| self.failed(&e))?;
            let bytes = self.read_bounded(response, max_page_bytes).await?;
            let page: Value = serde_json::from_slice(&bytes).map_err(|e| {
                OrgError::Relay(format!(
                    "the relay at {} returned invalid JSON: {e}",
                    self.base
                ))
            })?;
            if let Some(list) = page["messages"].as_array() {
                for m in list {
                    if let Some(env) = m.get("envelope") {
                        if out.len() >= max_messages {
                            return Err(OrgError::Relay(format!(
                                "the relay at {} returned more than {max_messages} messages",
                                self.base
                            )));
                        }
                        out.push(env.clone());
                    }
                }
            }
            if page["more"].as_bool() != Some(true) {
                return Ok(out);
            }
            after = page["next"]
                .as_i64()
                .filter(|n| *n > after)
                .ok_or_else(|| self.incomplete())?;
        }
        Err(self.incomplete())
    }

    /// Add one envelope to `room`.
    pub async fn post(&self, room: &str, envelope: &Value) -> Result<(), OrgError> {
        let url = self.messages_url(room)?;
        let response = self
            .http
            .post(&url)
            .json(envelope)
            .send()
            .await
            .map_err(|e| self.failed(&e))?;
        if response.status().is_success() {
            return Ok(());
        }
        let status = response.status();
        let text = read_truncated_text(response, MAX_ERROR_BYTES).await;
        Err(OrgError::Relay(format!(
            "the relay at {} refused the message ({status}): {}",
            self.base,
            text.chars().take(300).collect::<String>()
        )))
    }

    async fn read_bounded(
        &self,
        mut response: reqwest::Response,
        max_bytes: usize,
    ) -> Result<Vec<u8>, OrgError> {
        if response
            .content_length()
            .is_some_and(|n| n > max_bytes as u64)
        {
            return Err(OrgError::Relay(format!(
                "the relay at {} sent a response larger than {max_bytes} bytes",
                self.base
            )));
        }
        let mut buf = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| self.failed(&e))? {
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(OrgError::Relay(format!(
                    "the relay at {} sent a response larger than {max_bytes} bytes",
                    self.base
                )));
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    fn incomplete(&self) -> OrgError {
        OrgError::Relay(format!(
            "the relay at {} did not return the whole room; try again",
            self.base
        ))
    }

    fn failed(&self, e: &reqwest::Error) -> OrgError {
        OrgError::Relay(format!("could not reach the relay at {}: {e}", self.base))
    }
}

async fn read_truncated_text(mut response: reqwest::Response, max_bytes: usize) -> String {
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        let remain = max_bytes.saturating_sub(buf.len());
        if remain == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..chunk.len().min(remain)]);
        if buf.len() >= max_bytes {
            break;
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    const ROOM: &str = "t_000102030405060708090a0b0c0d0e0f";

    #[test]
    fn normalize_url_refuses_non_public_and_malformed_relays() {
        for bad in [
            "http://multisig.dashhq.org",
            "http://127.0.0.1:8080",
            "http://localhost:8080",
            "http://[::1]:8080",
            "https://127.0.0.1",
            "https://localhost:8443",
            "https://10.0.0.1",
            "https://169.254.169.254",
            "https://192.168.1.1",
            "https://[::1]",
            "https://[::7f00:1]",
            "https://[64:ff9b::a9fe:a9fe]",
            "https://nas.local",
            "https://user:pass@multisig.dashhq.org",
            "https://multisig.dashhq.org?x=1",
            "https://multisig.dashhq.org#frag",
            "not-a-url",
        ] {
            assert!(normalize_url(bad).is_err(), "should reject {bad}");
        }
        assert_eq!(
            normalize_url("https://multisig.dashhq.org/").unwrap(),
            "https://multisig.dashhq.org"
        );
    }

    async fn serve_once(response: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 2048];
            let _ = sock.read(&mut req).await;
            let _ = sock.write_all(response.as_bytes()).await;
            let _ = sock.shutdown().await;
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn refuses_redirects_and_oversized_pages_and_message_floods() {
        // Redirect must not be followed (Policy::none).
        let base = serve_once(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/evil\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_string(),
        )
        .await;
        let err = Relay::new_for_test(&base).messages(ROOM).await.unwrap_err();
        assert!(matches!(err, OrgError::Relay(_)), "{err:?}");

        // Page larger than cap is refused without unbounded buffering.
        let body = format!(
            r#"{{"messages":[{{"envelope":"{}"}}],"more":false}}"#,
            "a".repeat(2048)
        );
        let base = serve_once(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        ))
        .await;
        let err = Relay::new_for_test(&base)
            .messages_bounded(ROOM, 512, 100)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("larger than 512 bytes"), "{err}");

        // Total message cap is enforced.
        let body = r#"{"messages":[{"envelope":1},{"envelope":2},{"envelope":3}],"more":false}"#;
        let base = serve_once(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        ))
        .await;
        let err = Relay::new_for_test(&base)
            .messages_bounded(ROOM, 4096, 2)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("more than 2 messages"), "{err}");
    }
}
