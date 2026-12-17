//! [`IpfsBackend`] — content-addressed storage over a kubo (IPFS) node, optionally
//! replicated to a remote IPFS Pinning Service API endpoint.
//!
//! - **Write**: multipart `POST` to the kubo RPC API `/api/v0/add` with the import
//!   parameters pinned (`cid-version=1`, `raw-leaves=true`, `chunker=size-262144`,
//!   `hash=sha2-256`, balanced layout with 174 links per node, pinned). The CID kubo returns must equal the CID this crate derives
//!   locally from the same bytes ([`super::cid`]) — a second, independent integrity check
//!   next to the manifest SHA-256 (PRD 04 §2) — and `pin/ls` must then show it pinned.
//!   URI form `ipfs://<CID>`.
//! - **Remote pin** (optional): after the local add, the CID is pinned through an
//!   [IPFS Pinning Service API](https://ipfs.github.io/pinning-services-api-spec/)
//!   endpoint, with the kubo node's addresses as `origins`, and the write only counts once
//!   the service reports `pinned`. An existing pin for the CID is reused (idempotent).
//! - **Pinata** (no kubo node): when the write API is Pinata's upload API
//!   ([`PINATA_UPLOAD_API`]), the bytes go to Pinata's `POST /v3/files` as a public file with
//!   the pinning token, and the CID Pinata reports must equal the local derivation.
//! - **Read**: gateway `GET …/ipfs/<CID>` with HTTP Range, reusing the shared HTTP get.
//!   Pack readers do not come through here; they race a configurable gateway list
//!   ([`crate::storage::PackReader`]).
//! - **Probe**: gateway `HEAD …/ipfs/<CID>`.

use std::time::Duration;

use reqwest::{multipart, Client, RequestBuilder, StatusCode};
use serde::Deserialize;

use super::https::{
    http_get, http_get_capped, http_probe, read_body_watched, transport_err, truncate_chars,
};
use super::{ByteRange, Caps, Health, PackBackend, PackMeta, Uri};
use crate::error::{Error, Result};
use crate::keystore::Secret;
use crate::storage::egress::{may_fetch, public_read_client, Trusted};

/// The IPFS scheme label.
pub const IPFS_SCHEME: &str = "ipfs";

/// The kubo `add` query that pins every import parameter the local CID derivation assumes.
const ADD_PARAMS: &str = "cid-version=1&raw-leaves=true&chunker=size-262144&hash=sha2-256\
     &trickle=false&max-file-links=174&pin=true&quieter=true";

/// Pinata's upload API origin. A pinning-service profile whose `api` is this origin needs no
/// kubo node: it uploads straight to Pinata with its pinning token (a Pinata JWT), and the CID
/// Pinata reports must still equal the local derivation.
pub const PINATA_UPLOAD_API: &str = "https://uploads.pinata.cloud";
/// Pinata's Pinning Service API endpoint, recorded in a Pinata profile so older builds read a
/// complete pinning-service profile.
pub const PINATA_PSA_ENDPOINT: &str = "https://api.pinata.cloud/psa";
/// Pinata's management API (file lookup, delete, key check).
const PINATA_API: &str = "https://api.pinata.cloud";
/// The largest file sent as one multipart `POST` (Pinata takes up to 100 MB that way).
const PINATA_SINGLE_POST_MAX: usize = 64 * 1024 * 1024;
/// Resumable upload chunk size (Pinata allows at most 50 MiB).
const PINATA_TUS_CHUNK: usize = 48 * 1024 * 1024;
/// How long Pinata may take to register a resumable upload once all bytes are in.
const PINATA_PROCESSING_TIMEOUT: Duration = Duration::from_secs(600);

/// Whether `api` is Pinata's upload API ([`PINATA_UPLOAD_API`]).
pub fn is_pinata_upload(api: &str) -> bool {
    api.trim_end_matches('/')
        .eq_ignore_ascii_case(PINATA_UPLOAD_API)
}

/// How long to wait for a remote pinning service to report `pinned` by default.
pub const DEFAULT_PIN_TIMEOUT: Duration = Duration::from_secs(120);

/// Maximum response body size accepted from kubo RPC or Pinning Service API JSON calls (1 MiB):
/// prevents an untrusted or malfunctioning endpoint from exhausting memory.
const MAX_RPC_RESPONSE_BYTES: u64 = 1024 * 1024;

/// Per-request timeout for lightweight kubo metadata RPCs and Pinning Service API calls.
const RPC_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// A remote IPFS Pinning Service API endpoint.
#[derive(Debug, Clone)]
pub struct PinningServiceConfig {
    /// The API base URL, no trailing slash (e.g. `https://api.pinata.cloud/psa`).
    pub endpoint: String,
    /// The bearer access token.
    pub token: Secret,
    /// How long to wait for `pinned` before counting the replica as failed.
    pub timeout: Duration,
    /// Poll interval while the pin is `queued`/`pinning`.
    pub poll_interval: Duration,
}

/// Configuration for an [`IpfsBackend`]: the kubo RPC API, a read gateway, and an optional
/// remote pinning service.
#[derive(Debug, Clone)]
pub struct IpfsConfig {
    /// The kubo RPC API origin, no trailing slash (e.g. `http://127.0.0.1:5001`).
    /// `None` disables writes (read-only via gateway).
    pub api: Option<String>,
    /// A full `Authorization` header value for a kubo RPC API behind auth
    /// (kubo `API.Authorizations`, or a reverse proxy).
    pub api_auth: Option<Secret>,
    /// The gateway origin, no trailing slash (e.g. `http://127.0.0.1:8081`).
    pub gateway: String,
    /// Remote pinning after the local add.
    pub pinning: Option<PinningServiceConfig>,
}

impl IpfsConfig {
    /// A read+write config against a local kubo node's API + gateway.
    pub fn local(api: impl Into<String>, gateway: impl Into<String>) -> Self {
        Self {
            api: Some(api.into().trim_end_matches('/').to_string()),
            api_auth: None,
            gateway: gateway.into().trim_end_matches('/').to_string(),
            pinning: None,
        }
    }

    /// A read-only config against a gateway only (no write API).
    pub fn gateway_only(gateway: impl Into<String>) -> Self {
        Self {
            api: None,
            api_auth: None,
            gateway: gateway.into().trim_end_matches('/').to_string(),
            pinning: None,
        }
    }
}

/// A kubo-backed IPFS backend.
#[derive(Debug, Clone)]
pub struct IpfsBackend {
    config: IpfsConfig,
    /// Kubo RPC and Pinning Service API client: bounded timeouts and **no redirects** so
    /// `api_auth` / bearer tokens are never leaked on 30x responses.
    rpc_client: Client,
    /// Gateway read/probe client: egress-checked ([`public_read_client`] trusting the local
    /// profile's configured gateway, or `shared_backend_client` for shared profiles).
    read_client: Client,
    /// Origins permitted on gateway reads (`config.gateway` for local profiles; empty for shared).
    read_trusted: Trusted,
    /// Pinata's management API when `config.api` is Pinata's upload API: writes go to Pinata,
    /// not to a kubo node.
    pinata_api: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PinataData<T> {
    data: T,
}

#[derive(Debug, Deserialize)]
struct PinataFile {
    id: String,
    cid: String,
    #[serde(default)]
    is_duplicate: bool,
}

#[derive(Debug, Deserialize)]
struct PinataFiles {
    #[serde(default)]
    files: Vec<PinataFile>,
}

/// A Pinning Service API `PinStatus`.
#[derive(Debug, Clone, Deserialize)]
pub struct PinStatus {
    /// The service's id for this pin request.
    pub requestid: String,
    /// `queued | pinning | pinned | failed`.
    pub status: String,
}

#[derive(Debug, Deserialize)]
struct PinResults {
    #[serde(default)]
    results: Vec<PinStatus>,
}

impl IpfsBackend {
    /// The HTTP client kubo RPC and Pinning Service API requests use: bounded timeouts and
    /// **no redirects** ([`reqwest::redirect::Policy::none`]) so `Authorization` / bearer
    /// tokens are never forwarded to a redirect target.
    pub fn rpc_client() -> Client {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(120))
            .build()
            .expect("building IPFS RPC HTTP client")
    }

    /// Build a backend from `config` with hardened RPC (no redirects, bounded timeouts) and
    /// gateway-read (`public_read_client` trusting `config.gateway` when configured) clients.
    pub fn new(config: IpfsConfig) -> Self {
        let read_trusted =
            Trusted::of((!config.gateway.is_empty()).then_some(config.gateway.as_str()));
        let read_client = public_read_client(&read_trusted);
        Self {
            pinata_api: pinata_api_for(&config),
            config,
            rpc_client: Self::rpc_client(),
            read_client,
            read_trusted,
        }
    }

    /// Build a backend from `config`. Kept for source compatibility; always uses the
    /// no-redirect RPC client ([`Self::rpc_client`]) and egress-checked read client
    /// ([`public_read_client`]) so callers passing a redirect-following client cannot leak
    /// credentials or bypass egress rules.
    #[allow(clippy::needless_pass_by_value)]
    pub fn with_client(config: IpfsConfig, _client: Client) -> Self {
        Self::new(config)
    }

    /// Build a backend with explicit RPC and read clients plus trusted read origins (used for
    /// [`crate::user_sync::Origin::Shared`] profiles).
    pub(crate) fn with_clients(
        config: IpfsConfig,
        rpc_client: Client,
        read_client: Client,
        read_trusted: Trusted,
    ) -> Self {
        Self {
            pinata_api: pinata_api_for(&config),
            config,
            rpc_client,
            read_client,
            read_trusted,
        }
    }

    /// The backend's config.
    pub fn config(&self) -> &IpfsConfig {
        &self.config
    }

    /// The gateway URL for a CID (`<gateway>/ipfs/<cid>`).
    fn gateway_url(&self, cid: &str) -> String {
        format!("{}/ipfs/{}", self.config.gateway, cid)
    }

    /// The CID out of an `ipfs://<CID>` URI (or a bare CID), erroring on a foreign scheme.
    pub fn cid_of(uri: &Uri) -> Result<String> {
        let cid = match uri.scheme() {
            Some(IPFS_SCHEME) => uri.rest().unwrap_or_default().to_string(),
            None => uri.0.clone(),
            other => {
                return Err(Error::Config(format!(
                    "ipfs backend cannot serve uri scheme {other:?}: {uri}"
                )))
            }
        };
        // A CID is base-encoded: letters and digits only. Anything else (a `/`, `?`, `#`)
        // would let a hostile manifest steer the gateway request somewhere else.
        if cid.is_empty() || !cid.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(Error::Config(format!("not a CID: {cid:?}")));
        }
        Ok(cid)
    }

    /// The URL to read `uri` from: `ipfs://<cid>` through this backend's gateway; an
    /// already-http(s) gateway URL (as recorded for a public gateway) verbatim. Refuses any
    /// URL that fails [`may_fetch`] against this backend's trusted gateway origin.
    fn read_url(&self, uri: &Uri) -> Result<String> {
        let url = if matches!(uri.scheme(), Some("http" | "https")) {
            uri.0.clone()
        } else {
            if self.config.gateway.is_empty() {
                return Err(Error::Config(
                    "this ipfs backend has no gateway configured".into(),
                ));
            }
            self.gateway_url(&Self::cid_of(uri)?)
        };
        if !may_fetch(&url, &self.read_trusted) {
            return Err(Error::Config(
                "ipfs backend refused to fetch URI: not a public https URL or configured gateway"
                    .into(),
            ));
        }
        Ok(url)
    }

    fn api(&self) -> Result<&str> {
        self.config.api.as_deref().ok_or_else(|| {
            Error::Config("this ipfs backend is gateway-only (no write API configured)".into())
        })
    }

    /// A `POST` to the kubo RPC API (every RPC is a POST), with auth when configured.
    fn rpc(&self, path_and_query: &str) -> Result<RequestBuilder> {
        let mut req = self
            .rpc_client
            .post(format!("{}/api/v0/{path_and_query}", self.api()?));
        if let Some(auth) = &self.config.api_auth {
            req = req.header(reqwest::header::AUTHORIZATION, auth.expose());
        }
        Ok(req)
    }

    async fn rpc_text(
        &self,
        what: &str,
        mut req: RequestBuilder,
        timeout: Option<Duration>,
    ) -> Result<String> {
        if let Some(t) = timeout {
            req = req.timeout(t);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| transport_err(&format!("kubo {what} failed"), &e))?;
        let status = resp.status();
        let bytes = read_body_watched(
            resp,
            Some(MAX_RPC_RESPONSE_BYTES),
            &format!("kubo {what} response"),
            None,
        )
        .await?;
        let body = String::from_utf8_lossy(&bytes).into_owned();
        if !status.is_success() {
            let hint = if status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED {
                " (the RPC API needs an Authorization header — set api_auth in the profile)"
            } else {
                ""
            };
            let snippet = truncate_chars(body.trim().to_string(), 400);
            return Err(Error::Io(format!(
                "kubo {what} failed with status {status}{hint}: {snippet}"
            )));
        }
        Ok(body)
    }

    /// `ipfs version` — used by `dg storage test` to confirm the API answers.
    pub async fn version(&self) -> Result<String> {
        if self.pinata_api.is_some() {
            self.pinata_check_auth().await?;
            return Ok("Pinata".into());
        }
        let body = self
            .rpc_text("version", self.rpc("version")?, Some(RPC_REQUEST_TIMEOUT))
            .await?;
        let v: serde_json::Value = serde_json::from_str(&body)?;
        Ok(v.get("Version")
            .and_then(|s| s.as_str())
            .unwrap_or("unknown")
            .to_string())
    }

    /// Add `bytes` with the pinned import parameters, returning kubo's CID.
    pub async fn add(&self, bytes: &[u8]) -> Result<String> {
        let part = multipart::Part::bytes(bytes.to_vec()).file_name("pack");
        let form = multipart::Form::new().part("file", part);
        let body = self
            .rpc_text(
                "add",
                self.rpc(&format!("add?{ADD_PARAMS}"))?.multipart(form),
                None,
            )
            .await?;
        parse_add_cid(&body)
    }

    /// Whether `cid` is pinned (recursively) on the kubo node.
    pub async fn is_pinned(&self, cid: &str) -> Result<bool> {
        Self::cid_of(&Uri(format!("ipfs://{cid}")))?;
        if self.pinata_api.is_some() {
            return Ok(!self.pinata_files(cid).await?.is_empty());
        }
        let req = self
            .rpc("pin/ls")?
            .query(&[("arg", cid), ("type", "recursive")]);
        match self
            .rpc_text("pin/ls", req, Some(RPC_REQUEST_TIMEOUT))
            .await
        {
            Ok(body) => {
                let value: serde_json::Value = serde_json::from_str(&body)?;
                Ok(value
                    .get("Keys")
                    .and_then(serde_json::Value::as_object)
                    .is_some_and(|keys| {
                        keys.iter().any(|(key, pin)| {
                            super::cid::normalize_cid(key)
                                .zip(super::cid::normalize_cid(cid))
                                .is_some_and(|(a, b)| a == b)
                                && pin.get("Type").and_then(serde_json::Value::as_str)
                                    == Some("recursive")
                        })
                    }))
            }
            // kubo answers 500 "not pinned" for an unpinned CID.
            Err(Error::Io(msg)) if msg.contains("not pinned") => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Pin a CID fetched from the swarm, limiting the announced block count and elapsed time.
    /// A failed attempt is unpinned before returning, including when the stream times out.
    pub async fn pin_add_bounded(
        &self,
        cid: &str,
        max_bytes: u64,
        timeout: Duration,
    ) -> Result<()> {
        Self::cid_of(&Uri(format!("ipfs://{cid}")))?;
        let result = tokio::time::timeout(timeout, self.pin_stream(cid, max_bytes)).await;
        let result = result.unwrap_or_else(|_| Err(Error::Io("IPFS swarm pin timed out".into())));
        if result.is_err() {
            let _ = tokio::time::timeout(Duration::from_secs(10), self.unpin(cid)).await;
        }
        result
    }

    async fn pin_stream(&self, cid: &str, max_bytes: u64) -> Result<()> {
        let mut response = self
            .rpc("pin/add")?
            .query(&[("arg", cid), ("progress", "true")])
            .send()
            .await
            .map_err(|e| transport_err("kubo pin/add failed", &e))?;
        if response.status() == StatusCode::FORBIDDEN {
            return Err(Error::Io(
                "this node's token does not allow pin/add — run `dg ipfs up` to refresh it".into(),
            ));
        }
        if !response.status().is_success() {
            return Err(Error::Io(format!(
                "kubo pin/add failed with status {}",
                response.status()
            )));
        }
        let mut pending = Vec::new();
        let mut done = false;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| transport_err("reading kubo pin/add response", &e))?
        {
            // Parse incrementally: an untrusted node must not grow a response without bound.
            for byte in chunk {
                if byte == b'\n' {
                    done |= pin_progress(&pending, cid, max_bytes)?;
                    pending.clear();
                } else {
                    if pending.len() >= 65_536 {
                        return Err(Error::Io("kubo pin/add response line is too large".into()));
                    }
                    pending.push(byte);
                }
            }
        }
        if !pending.is_empty() {
            done |= pin_progress(&pending, cid, max_bytes)?;
        }
        if !done {
            return Err(Error::Io(
                "kubo pin/add ended without confirming the pin".into(),
            ));
        }
        Ok(())
    }

    /// Unpin `cid` (used by `dg storage test` to clean up its probe).
    pub async fn unpin(&self, cid: &str) -> Result<()> {
        Self::cid_of(&Uri(format!("ipfs://{cid}")))?;
        if self.pinata_api.is_some() {
            for attempt in 0..5 {
                let ids = self.pinata_files(cid).await?;
                if !ids.is_empty() {
                    for id in ids {
                        self.pinata_delete(&id).await?;
                    }
                    return Ok(());
                }
                if attempt < 4 {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
            return Err(Error::Io(format!(
                "Pinata does not list {cid}; delete it in Pinata's Files page"
            )));
        }
        let req = self.rpc("pin/rm")?.query(&[("arg", cid)]);
        match self
            .rpc_text("pin/rm", req, Some(RPC_REQUEST_TIMEOUT))
            .await
        {
            Ok(_) => Ok(()),
            Err(Error::Io(msg)) if msg.contains("not pinned") => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// The node's announced multiaddrs (`/api/v0/id`), passed to a pinning service as
    /// `origins` so it can fetch the content directly.
    pub async fn origins(&self) -> Result<Vec<String>> {
        let body = self
            .rpc_text("id", self.rpc("id")?, Some(RPC_REQUEST_TIMEOUT))
            .await?;
        let v: serde_json::Value = serde_json::from_str(&body)?;
        Ok(v.get("Addresses")
            .and_then(|a| a.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|s| s.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default())
    }

    /// Add + verify: kubo's CID must equal the locally derived one, and it must be pinned.
    async fn add_verified(&self, bytes: &[u8]) -> Result<String> {
        let expected = super::cid::cid_v1_raw_leaves(bytes);
        let cid = self.add(bytes).await?;
        if cid != expected {
            return Err(Error::Io(format!(
                "kubo returned CID {cid} but these bytes derive to {expected} under the \
                 pinned import parameters — the node altered the import (an old kubo, or a \
                 proxy rewriting the request); refusing to record it"
            )));
        }
        if !self.is_pinned(&cid).await? {
            return Err(Error::Io(format!(
                "kubo added {cid} but does not report it pinned; a gc would drop it"
            )));
        }
        Ok(cid)
    }

    fn pinata_token(&self) -> Result<&Secret> {
        self.config
            .pinning
            .as_ref()
            .map(|p| &p.token)
            .ok_or_else(|| Error::Config("a Pinata profile needs its Pinata JWT".into()))
    }

    fn pinata_url(&self, path: &str) -> String {
        format!("{}{path}", self.pinata_api.as_deref().unwrap_or(PINATA_API))
    }

    async fn pinata_json<T: for<'de> Deserialize<'de>>(
        &self,
        what: &str,
        req: RequestBuilder,
        timeout: Option<Duration>,
    ) -> Result<T> {
        let mut req = req.bearer_auth(self.pinata_token()?.expose());
        if let Some(t) = timeout {
            req = req.timeout(t);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| transport_err(&format!("Pinata {what} failed"), &e))?;
        let status = resp.status();
        let bytes = read_body_watched(
            resp,
            Some(MAX_RPC_RESPONSE_BYTES),
            &format!("Pinata {what} response"),
            None,
        )
        .await?;
        if !status.is_success() {
            let hint = if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                " (check the Pinata JWT and its permissions)"
            } else {
                ""
            };
            let body = truncate_chars(String::from_utf8_lossy(&bytes).trim().to_string(), 400);
            return Err(Error::Io(format!(
                "Pinata {what} failed with status {status}{hint}: {body}"
            )));
        }
        serde_json::from_slice(&bytes).map_err(Error::from)
    }

    /// An authenticated read of the account's public files (`GET /v3/files/public?limit=1`).
    async fn pinata_check_auth(&self) -> Result<()> {
        let req = self
            .rpc_client
            .get(self.pinata_url("/v3/files/public"))
            .query(&[("limit", "1")]);
        self.pinata_json::<serde_json::Value>("key check", req, Some(RPC_REQUEST_TIMEOUT))
            .await
            .map(|_| ())
    }

    /// Upload `bytes` as a public file. Pinata's `v1` CIDs use kubo's `cid-version=1` import
    /// parameters, so the CID it reports must equal the local derivation.
    async fn pinata_upload(&self, bytes: &[u8], name: &str) -> Result<String> {
        let expected = super::cid::cid_v1_raw_leaves(bytes);
        let (cid, id) = if bytes.len() <= PINATA_SINGLE_POST_MAX {
            let form = multipart::Form::new()
                .text("network", "public")
                .text("name", name.to_string())
                .text("cid_version", "v1")
                .part(
                    "file",
                    multipart::Part::bytes(bytes.to_vec()).file_name("pack"),
                );
            let req = self
                .rpc_client
                .post(format!("{}/v3/files", self.api()?))
                .multipart(form);
            let file = self
                .pinata_json::<PinataData<PinataFile>>("upload", req, None)
                .await?
                .data;
            (file.cid, (!file.is_duplicate).then_some(file.id))
        } else {
            (self.pinata_resumable(bytes, name).await?, None)
        };
        if super::cid::normalize_cid(&cid).is_some_and(|c| c == expected) {
            return Ok(expected);
        }
        let left = if let Some(id) = id {
            let _ = self.pinata_delete(&id).await;
            ""
        } else {
            ". Delete it in Pinata's Files page"
        };
        Err(Error::Io(format!(
            "Pinata returned CID {cid} but these bytes derive to {expected} under the pinned \
             import parameters; refusing to record it{left}"
        )))
    }

    /// A resumable (tus 1.0) upload, which Pinata needs above 100 MB: create, then `PATCH` the
    /// bytes in chunks, then read the CID from `Upload-Cid` (polling with `HEAD` while Pinata
    /// still processes the file).
    async fn pinata_resumable(&self, bytes: &[u8], name: &str) -> Result<String> {
        use base64::Engine as _;
        let b64 = |v: &str| base64::engine::general_purpose::STANDARD.encode(v);
        let api = self.api()?;
        let token = self.pinata_token()?;
        let metadata = format!(
            "filename {},network {},cid_version {}",
            b64(name),
            b64("public"),
            b64("v1")
        );
        let created = self
            .rpc_client
            .post(format!("{api}/v3/files"))
            .bearer_auth(token.expose())
            .header("Tus-Resumable", "1.0.0")
            .header("Upload-Length", bytes.len())
            .header("Upload-Metadata", metadata)
            .timeout(RPC_REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|e| transport_err("Pinata upload start failed", &e))?;
        let created = tus_ok("upload start", created)?;
        let location = created
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| Error::Io("Pinata started an upload without a Location".into()))?;
        let upload = pinata_upload_url(api, location)?;
        let mut offset = 0usize;
        let mut cid = None;
        for chunk in bytes.chunks(PINATA_TUS_CHUNK) {
            let resp = self
                .rpc_client
                .patch(&upload)
                .bearer_auth(token.expose())
                .header("Tus-Resumable", "1.0.0")
                .header("Upload-Offset", offset)
                .header(
                    reqwest::header::CONTENT_TYPE,
                    "application/offset+octet-stream",
                )
                .body(chunk.to_vec())
                .timeout(pinata_chunk_timeout(chunk.len()))
                .send()
                .await
                .map_err(|e| transport_err("Pinata upload failed", &e))?;
            let resp = tus_ok("upload", resp)?;
            offset += chunk.len();
            if header_str(&resp, "upload-offset") != Some(offset.to_string().as_str()) {
                return Err(Error::Io(
                    "Pinata acknowledged a different upload offset".into(),
                ));
            }
            cid = header_str(&resp, "upload-cid").map(str::to_string).or(cid);
        }
        if let Some(cid) = cid {
            return Ok(cid);
        }
        let deadline = std::time::Instant::now() + PINATA_PROCESSING_TIMEOUT;
        loop {
            let resp = self
                .rpc_client
                .head(&upload)
                .bearer_auth(token.expose())
                .header("Tus-Resumable", "1.0.0")
                .timeout(RPC_REQUEST_TIMEOUT)
                .send()
                .await
                .map_err(|e| transport_err("Pinata upload status failed", &e))?;
            let resp = tus_ok("upload status", resp)?;
            let status = header_str(&resp, "upload-status");
            if let Some(cid) =
                header_str(&resp, "upload-cid").filter(|_| matches!(status, None | Some("ready")))
            {
                return Ok(cid.to_string());
            }
            if status == Some("ready") {
                return Err(Error::Io(
                    "Pinata finished the upload without reporting its CID".into(),
                ));
            }
            if status == Some("failed") {
                let why = header_str(&resp, "upload-error").unwrap_or("no reason given");
                return Err(Error::Io(format!(
                    "Pinata could not store the upload: {}",
                    truncate_chars(why.to_string(), 200)
                )));
            }
            if std::time::Instant::now() >= deadline {
                return Err(Error::Io(format!(
                    "Pinata was still processing the upload after {}s",
                    PINATA_PROCESSING_TIMEOUT.as_secs()
                )));
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }

    /// The ids of this account's public Pinata files holding `cid`.
    async fn pinata_files(&self, cid: &str) -> Result<Vec<String>> {
        let want = super::cid::normalize_cid(cid);
        let req = self
            .rpc_client
            .get(self.pinata_url("/v3/files/public"))
            .query(&[("cid", cid), ("limit", "100")]);
        let files = self
            .pinata_json::<PinataData<PinataFiles>>("file lookup", req, Some(RPC_REQUEST_TIMEOUT))
            .await?
            .data
            .files;
        Ok(files
            .into_iter()
            .filter(|f| want.is_some() && super::cid::normalize_cid(&f.cid) == want)
            .map(|f| f.id)
            .collect())
    }

    async fn pinata_delete(&self, id: &str) -> Result<()> {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(Error::Io("Pinata returned a malformed file id".into()));
        }
        let req = self
            .rpc_client
            .delete(self.pinata_url(&format!("/v3/files/public/{id}")));
        self.pinata_json::<serde_json::Value>("delete", req, Some(RPC_REQUEST_TIMEOUT))
            .await
            .map(|_| ())
    }

    /// Pin `cid` on the configured remote pinning service and wait for `pinned`.
    pub async fn remote_pin(&self, cid: &str, name: &str) -> Result<PinStatus> {
        let psa = self.config.pinning.as_ref().ok_or_else(|| {
            Error::Config("no pinning service configured on this ipfs backend".into())
        })?;
        let client = PinningClient::with_hardened_client(&self.rpc_client, psa);
        // Reuse an existing request for this CID (a re-push) rather than paying twice.
        let existing = client.find(cid).await?;
        if let Some(done) = existing.iter().find(|p| p.status == "pinned") {
            return Ok(done.clone());
        }
        let pending = if let Some(p) = existing
            .into_iter()
            .find(|p| matches!(p.status.as_str(), "queued" | "pinning"))
        {
            p
        } else {
            let origins = self.origins().await.unwrap_or_default();
            client.add(cid, name, &origins).await?
        };
        client.wait_pinned(pending).await
    }
}

/// A chunk's whole-request deadline: one minute plus a minute per 8 MiB (a ~140 KB/s floor).
fn pinata_chunk_timeout(len: usize) -> Duration {
    Duration::from_secs(60 + 60 * (len as u64).div_ceil(8 * 1024 * 1024))
}

fn header_str<'a>(resp: &'a reqwest::Response, name: &str) -> Option<&'a str> {
    resp.headers().get(name).and_then(|v| v.to_str().ok())
}

fn tus_ok(what: &str, resp: reqwest::Response) -> Result<reqwest::Response> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }
    let hint = if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        " (check the Pinata JWT and its permissions)"
    } else if status == StatusCode::PAYLOAD_TOO_LARGE {
        " (larger than the Pinata plan allows)"
    } else {
        ""
    };
    Err(Error::Io(format!(
        "Pinata {what} failed with status {status}{hint}"
    )))
}

/// The absolute URL of a resumable upload from its `Location`. The bearer token goes only to
/// the upload API's own origin or another `https://*.pinata.cloud` host.
fn pinata_upload_url(api: &str, location: &str) -> Result<String> {
    let base = reqwest::Url::parse(&format!("{}/", api.trim_end_matches('/')))
        .map_err(|_| Error::Config("the Pinata upload API is not a URL".into()))?;
    let url = base
        .join(location)
        .map_err(|_| Error::Io("Pinata returned an unusable upload Location".into()))?;
    let same_origin = url.origin() == base.origin();
    let pinata = url.scheme() == "https"
        && url.host_str().is_some_and(|h| {
            h.eq_ignore_ascii_case("pinata.cloud")
                || h.to_ascii_lowercase().ends_with(".pinata.cloud")
        });
    if !(same_origin || pinata) || !url.username().is_empty() || url.password().is_some() {
        return Err(Error::Io(
            "Pinata returned an upload Location outside Pinata; refusing to send the JWT there"
                .into(),
        ));
    }
    Ok(url.to_string())
}

fn pinata_api_for(config: &IpfsConfig) -> Option<String> {
    config
        .api
        .as_deref()
        .filter(|api| is_pinata_upload(api))
        .map(|_| PINATA_API.to_string())
}

fn pin_progress(line: &[u8], cid: &str, max_bytes: u64) -> Result<bool> {
    if line.iter().all(u8::is_ascii_whitespace) {
        return Ok(false);
    }
    let value: serde_json::Value = serde_json::from_slice(line)?;
    let bytes = if let Some(bytes) = value.get("Bytes") {
        Some(
            bytes
                .as_u64()
                .ok_or_else(|| Error::Io("kubo pin/add returned an invalid byte count".into()))?,
        )
    } else if let Some(progress) = value.get("Progress") {
        let blocks = progress
            .as_u64()
            .ok_or_else(|| Error::Io("kubo pin/add returned an invalid block count".into()))?;
        Some(blocks.saturating_mul(256 * 1024))
    } else {
        None
    };
    if bytes.is_some_and(|bytes| bytes > max_bytes) {
        return Err(Error::Io(
            "IPFS swarm pin exceeded the recorded size limit".into(),
        ));
    }
    if value.get("Message").is_some() || value.get("Error").is_some() {
        return Err(Error::Io("kubo pin/add reported an error".into()));
    }
    Ok(value
        .get("Pins")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|pins| {
            pins.iter().filter_map(serde_json::Value::as_str).any(|p| {
                super::cid::normalize_cid(p)
                    .zip(super::cid::normalize_cid(cid))
                    .is_some_and(|(a, b)| a == b)
            })
        }))
}

enum PinningHttp<'a> {
    Borrowed(&'a Client),
    Owned(Client),
}

impl PinningHttp<'_> {
    fn client(&self) -> &Client {
        match self {
            Self::Borrowed(c) => c,
            Self::Owned(c) => c,
        }
    }
}

/// A minimal IPFS Pinning Service API client (the subset a push needs).
pub struct PinningClient<'a> {
    http: PinningHttp<'a>,
    cfg: &'a PinningServiceConfig,
}

impl<'a> PinningClient<'a> {
    /// Bind to `cfg`. Always uses a no-redirect, timeout-bounded HTTP client
    /// ([`IpfsBackend::rpc_client`]) so bearer tokens can never leak across 30x redirects.
    pub fn new(_http: &'a Client, cfg: &'a PinningServiceConfig) -> Self {
        Self {
            http: PinningHttp::Owned(IpfsBackend::rpc_client()),
            cfg,
        }
    }

    /// Bind to `cfg` over an already-hardened (no-redirect, timeout-bounded) client such as
    /// [`IpfsBackend::rpc_client`] or [`crate::storage::egress::shared_backend_client`].
    pub(crate) fn with_hardened_client(http: &'a Client, cfg: &'a PinningServiceConfig) -> Self {
        Self {
            http: PinningHttp::Borrowed(http),
            cfg,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.cfg.endpoint.trim_end_matches('/'))
    }

    fn auth(&self, req: RequestBuilder) -> RequestBuilder {
        req.bearer_auth(self.cfg.token.expose())
    }

    async fn json<T: for<'de> Deserialize<'de>>(
        &self,
        what: &str,
        req: RequestBuilder,
    ) -> Result<T> {
        let resp = self
            .auth(req)
            .timeout(RPC_REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|e| transport_err(&format!("pinning service {what} failed"), &e))?;
        let status = resp.status();
        let bytes = read_body_watched(
            resp,
            Some(MAX_RPC_RESPONSE_BYTES),
            &format!("pinning service {what} response"),
            None,
        )
        .await?;
        let body = String::from_utf8_lossy(&bytes);
        if !status.is_success() {
            let hint = if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                " (check the access token)"
            } else {
                ""
            };
            let body = truncate_chars(body.into_owned(), 400);
            return Err(Error::Io(format!(
                "pinning service {what} failed with status {status}{hint}: {body}"
            )));
        }
        serde_json::from_str(&body).map_err(Error::from)
    }

    /// `GET /pins?cid=<cid>&status=queued,pinning,pinned`.
    pub async fn find(&self, cid: &str) -> Result<Vec<PinStatus>> {
        let req = self
            .http
            .client()
            .get(self.url("/pins"))
            .query(&[("cid", cid), ("status", "queued,pinning,pinned")]);
        Ok(self.json::<PinResults>("list", req).await?.results)
    }

    /// `GET /pins?limit=1` — an authenticated no-op, for `dg storage test`.
    pub async fn check_auth(&self) -> Result<()> {
        let req = self
            .http
            .client()
            .get(self.url("/pins"))
            .query(&[("limit", "1")]);
        self.json::<PinResults>("list", req).await.map(|_| ())
    }

    /// `POST /pins`.
    pub async fn add(&self, cid: &str, name: &str, origins: &[String]) -> Result<PinStatus> {
        let body = serde_json::json!({ "cid": cid, "name": name, "origins": origins });
        let req = self.http.client().post(self.url("/pins")).json(&body);
        self.json("add", req).await
    }

    /// `GET /pins/<requestid>`.
    pub async fn status(&self, requestid: &str) -> Result<PinStatus> {
        if !requestid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(Error::Io(format!(
                "pinning service returned a malformed requestid {requestid:?}"
            )));
        }
        let req = self
            .http
            .client()
            .get(self.url(&format!("/pins/{requestid}")));
        self.json("status", req).await
    }

    /// Poll until `pinned` (success), `failed`, or the timeout.
    pub async fn wait_pinned(&self, mut pin: PinStatus) -> Result<PinStatus> {
        let deadline = std::time::Instant::now() + self.cfg.timeout;
        loop {
            match pin.status.as_str() {
                "pinned" => return Ok(pin),
                "failed" => {
                    return Err(Error::Io(format!(
                        "pinning service reports request {} failed",
                        pin.requestid
                    )))
                }
                _ => {}
            }
            if std::time::Instant::now() >= deadline {
                return Err(Error::Io(format!(
                    "pinning service request {} still {} after {}s — the service may not be \
                     able to reach your kubo node; make it publicly dialable or raise \
                     pin_timeout_secs",
                    pin.requestid,
                    pin.status,
                    self.cfg.timeout.as_secs()
                )));
            }
            tokio::time::sleep(self.cfg.poll_interval).await;
            pin = self.status(&pin.requestid).await?;
        }
    }
}

#[async_trait::async_trait]
impl PackBackend for IpfsBackend {
    fn scheme(&self) -> &'static str {
        IPFS_SCHEME
    }

    fn caps(&self) -> Caps {
        // Read from CLI + browser (gateway race). Writes are CLI-only (a pinning API /
        // local kubo); browsers do not hold pinning credentials.
        Caps {
            read_cli: true,
            read_browser: true,
            write_cli: self.config.api.is_some(),
            write_browser: false,
        }
    }

    /// Add + verify the CID + confirm the local pin, then (when configured) pin remotely
    /// and wait for `pinned`. Idempotent: re-adding identical bytes yields the same CID.
    async fn put(&self, bytes: &[u8], meta: &PackMeta) -> Result<Vec<Uri>> {
        let name = format!(
            "dash-forge {}",
            &meta.pack_hash[..meta.pack_hash.len().min(16)]
        );
        if self.pinata_api.is_some() {
            let cid = self.pinata_upload(bytes, &name).await?;
            return Ok(vec![Uri(format!("{IPFS_SCHEME}://{cid}"))]);
        }
        let cid = self.add_verified(bytes).await?;
        if self.config.pinning.is_some() {
            self.remote_pin(&cid, &name).await?;
        }
        Ok(vec![Uri(format!("{IPFS_SCHEME}://{cid}"))])
    }

    async fn get(&self, uri: &Uri, range: Option<ByteRange>) -> Result<Vec<u8>> {
        http_get(&self.read_client, &self.read_url(uri)?, range).await
    }

    async fn get_capped(&self, uri: &Uri, max_bytes: u64) -> Result<Vec<u8>> {
        http_get_capped(
            &self.read_client,
            &self.read_url(uri)?,
            None,
            Some(max_bytes),
        )
        .await
    }

    async fn probe(&self, uri: &Uri) -> Result<Health> {
        http_probe(&self.read_client, &self.read_url(uri)?).await
    }
}

/// Extract the CID from a kubo `/api/v0/add` response body.
///
/// kubo streams one JSON object per added path (`{"Name":…,"Hash":<CID>,"Size":…}`); for
/// a single file that is one line. Parse the last non-empty line's `Hash`.
fn parse_add_cid(body: &str) -> Result<String> {
    let line = body
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .ok_or_else(|| Error::Io("empty IPFS add response".into()))?;
    let value: serde_json::Value = serde_json::from_str(line)?;
    value
        .get("Hash")
        .and_then(|h| h.as_str())
        .map(str::to_string)
        .ok_or_else(|| Error::Io(format!("IPFS add response missing Hash: {line}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pin_progress_prefers_bytes_and_bounds_256_kib_blocks() {
        let cid = "bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq";
        assert!(pin_progress(br#"{"Progress":5}"#, cid, 1024 * 1024).is_err());
        assert!(!pin_progress(br#"{"Progress":1}"#, cid, 1024 * 1024).unwrap());
        assert!(!pin_progress(br#"{"Progress":100,"Bytes":10}"#, cid, 10).unwrap());
        assert!(pin_progress(br#"{"Bytes":11}"#, cid, 10).is_err());
        assert!(pin_progress(br#"{"Bytes":"10"}"#, cid, 10).is_err());
        assert!(pin_progress(br#"{"Progress":-1}"#, cid, 10).is_err());
        let pins = serde_json::json!({"Pins":["k2cwue9rqdypmt3thjky14z1tk9fi9f0o5w7b3ofitdewlcf87lismqs"]}).to_string();
        assert!(pin_progress(pins.as_bytes(), cid, 10).unwrap());
        assert!(!pin_progress(br#"{"Pins":["invalid"]}"#, cid, 10).unwrap());
    }

    #[tokio::test]
    async fn pin_ls_normalizes_response_keys() {
        let (url, _) = crate::test_http::serve(|_| {
            crate::test_http::Reply::new(
                200,
                r#"{"Keys":{"zb2rhZfjRh2FHHB2RkHVEvL2vJnCTcu7kwRqgVsf9gpkLgteo":{"Type":"recursive"}}}"#,
            )
        });
        let backend = IpfsBackend::new(IpfsConfig::local(&url, &url));
        assert!(backend
            .is_pinned("bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq")
            .await
            .unwrap());
    }

    #[test]
    fn parses_single_line_add_response() {
        let body = r#"{"Name":"pack","Hash":"bafkreicg3yzp5qbqniqyhkorlhjyfi77zvd4z5vpr7lzizzq3ldjosm3mq","Size":"46"}"#;
        assert_eq!(
            parse_add_cid(body).unwrap(),
            "bafkreicg3yzp5qbqniqyhkorlhjyfi77zvd4z5vpr7lzizzq3ldjosm3mq"
        );
    }

    #[test]
    fn parses_last_line_of_multi_line_response() {
        let body = "{\"Name\":\"a\",\"Hash\":\"bafyA\",\"Size\":\"1\"}\n{\"Name\":\"pack\",\"Hash\":\"bafyROOT\",\"Size\":\"9\"}\n";
        assert_eq!(parse_add_cid(body).unwrap(), "bafyROOT");
    }

    #[test]
    fn errors_on_missing_hash() {
        assert!(parse_add_cid(r#"{"Name":"x"}"#).is_err());
        assert!(parse_add_cid("").is_err());
    }

    #[test]
    fn pinning_error_bodies_truncate_on_a_char_boundary() {
        // A multi-byte character straddling byte 400 must not panic.
        let body = format!("{}é{}", "a".repeat(399), "b".repeat(50));
        let cut = truncate_chars(body, 400);
        assert!(cut.ends_with('…'));
        assert!(cut.len() <= 400 + '…'.len_utf8());
    }

    #[test]
    fn cid_of_rejects_path_injection() {
        assert!(IpfsBackend::cid_of(&Uri("ipfs://bafyok".into())).is_ok());
        assert!(IpfsBackend::cid_of(&Uri("ipfs://bafy/../../api".into())).is_err());
        assert!(IpfsBackend::cid_of(&Uri("ipfs://bafy?x=1".into())).is_err());
        assert!(IpfsBackend::cid_of(&Uri("ipfs://".into())).is_err());
        assert!(IpfsBackend::cid_of(&Uri("https://x/y".into())).is_err());
    }

    /// A one-shot scripted HTTP server: answers each accepted connection with the next
    /// canned `(status, body)` and records the request lines it saw.
    fn scripted_server(
        replies: Vec<(u16, String)>,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        scripted_server_with_headers(
            replies
                .into_iter()
                .map(|(status, body)| (status, body, String::new()))
                .collect(),
        )
    }

    /// [`scripted_server`] whose replies also carry raw header lines (`name: value\r\n`…).
    fn scripted_server_with_headers(
        replies: Vec<(u16, String, String)>,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use std::io::{BufRead as _, BufReader, Read as _, Write as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        std::thread::spawn(move || {
            for (status, body, headers) in replies {
                let Ok((stream, _)) = listener.accept() else {
                    return;
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                reader.read_line(&mut request_line).unwrap();
                let mut content_length = 0usize;
                let mut auth = String::new();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(v) = lower.strip_prefix("content-length:") {
                        content_length = v.trim().parse().unwrap_or(0);
                    }
                    if lower.starts_with("authorization:") {
                        auth = line.trim().to_string();
                    }
                    if lower.starts_with("upload-") {
                        auth.push_str(" [");
                        auth.push_str(line.trim());
                        auth.push(']');
                    }
                }
                let mut body_in = vec![0u8; content_length];
                reader.read_exact(&mut body_in).unwrap();
                seen2.lock().unwrap().push(format!(
                    "{} | {auth} | {}",
                    request_line.trim(),
                    String::from_utf8_lossy(&body_in)
                ));
                let mut stream = stream;
                write!(
                    stream,
                    "HTTP/1.1 {status} X\r\n{headers}content-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        (format!("http://{addr}"), seen)
    }

    fn psa(endpoint: String) -> PinningServiceConfig {
        PinningServiceConfig {
            endpoint,
            token: Secret::new("tok-123"),
            timeout: Duration::from_secs(5),
            poll_interval: Duration::from_millis(10),
        }
    }

    #[tokio::test]
    async fn pinning_service_add_then_poll_until_pinned() {
        let (base, seen) = scripted_server(vec![
            (200, r#"{"count":0,"results":[]}"#.into()),
            (202, r#"{"requestid":"r1","status":"queued"}"#.into()),
            (200, r#"{"requestid":"r1","status":"pinning"}"#.into()),
            (200, r#"{"requestid":"r1","status":"pinned"}"#.into()),
        ]);
        let http = Client::new();
        let cfg = psa(base);
        let c = PinningClient::new(&http, &cfg);
        assert!(c.find("bafyX").await.unwrap().is_empty());
        let added = c
            .add("bafyX", "n", &["/ip4/1.2.3.4/tcp/4001".into()])
            .await
            .unwrap();
        let done = c.wait_pinned(added).await.unwrap();
        assert_eq!(done.status, "pinned");
        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with("GET /pins?cid=bafyX&status=queued%2Cpinning%2Cpinned"));
        assert!(seen[0].contains("Bearer tok-123"));
        assert!(seen[1].starts_with("POST /pins"));
        assert!(seen[1].contains(r#""cid":"bafyX""#));
        assert!(seen[1].contains("/ip4/1.2.3.4/tcp/4001"));
        assert!(seen[2].starts_with("GET /pins/r1"));
    }

    #[tokio::test]
    async fn pinning_service_failure_and_auth_errors_surface() {
        let (base, _) = scripted_server(vec![
            (200, r#"{"requestid":"r2","status":"failed"}"#.into()),
            (401, r#"{"error":{"reason":"UNAUTHORIZED"}}"#.into()),
        ]);
        let http = Client::new();
        let cfg = psa(base);
        let c = PinningClient::new(&http, &cfg);
        let pending = PinStatus {
            requestid: "r2".into(),
            status: "queued".into(),
        };
        let err = c.wait_pinned(pending).await.unwrap_err().to_string();
        assert!(err.contains("failed"), "{err}");
        let err = c.check_auth().await.unwrap_err().to_string();
        assert!(err.contains("check the access token"), "{err}");
        assert!(!err.contains("tok-123"));
    }

    #[tokio::test]
    async fn pinning_service_times_out_while_queued() {
        let (base, _) = scripted_server(
            (0..50)
                .map(|_| (200, r#"{"requestid":"r3","status":"queued"}"#.to_string()))
                .collect(),
        );
        let http = Client::new();
        let mut cfg = psa(base);
        cfg.timeout = Duration::from_millis(50);
        let c = PinningClient::new(&http, &cfg);
        let pending = PinStatus {
            requestid: "r3".into(),
            status: "queued".into(),
        };
        let err = c.wait_pinned(pending).await.unwrap_err().to_string();
        assert!(err.contains("still queued"), "{err}");
    }

    #[test]
    fn malformed_requestid_is_refused() {
        let http = Client::new();
        let cfg = psa("http://127.0.0.1:1".into());
        let c = PinningClient::new(&http, &cfg);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        assert!(rt.block_on(c.status("../../x")).is_err());
    }

    #[tokio::test]
    async fn rpc_and_pinning_clients_never_follow_redirects_or_leak_auth() {
        use std::io::{BufRead as _, BufReader, Write as _};

        let trap = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        trap.set_nonblocking(true).unwrap();
        let trap_addr = trap.local_addr().unwrap();

        let redir_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let redir_addr = redir_listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in redir_listener.incoming().take(4) {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                }
                let _ = write!(
                    stream,
                    "HTTP/1.1 302 Found\r\nlocation: http://{trap_addr}/steal\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
            }
        });
        let redir = format!("http://{redir_addr}");

        // Kubo RPC via both `new` and `with_client(redirecting_client)` must not follow 302.
        let cfg = IpfsConfig {
            api: Some(redir.clone()),
            api_auth: Some(Secret::new("Bearer SUPER-SECRET-RPC")),
            gateway: String::new(),
            pinning: None,
        };
        let err = IpfsBackend::new(cfg.clone())
            .version()
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("302"), "{err}");
        let err = IpfsBackend::with_client(cfg, Client::new())
            .version()
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("302"), "{err}");

        // PinningClient must not follow 302 even when handed a default redirecting Client.
        let psa_cfg = psa(redir);
        let default_client = Client::new();
        let err = PinningClient::new(&default_client, &psa_cfg)
            .check_auth()
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("302"), "{err}");

        assert!(
            matches!(trap.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "redirect target received a request and could have leaked auth credentials"
        );
    }

    #[tokio::test]
    async fn rpc_text_and_pinning_json_cap_oversized_responses() {
        use std::io::{BufRead as _, BufReader, Write as _};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let oversize = usize::try_from(MAX_RPC_RESPONSE_BYTES).unwrap() + 4096;
        std::thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                }
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {oversize}\r\nconnection: close\r\n\r\n"
                );
                let _ = stream.write_all(&vec![b'x'; oversize]);
            }
        });
        let base = format!("http://{addr}");

        let backend = IpfsBackend::new(IpfsConfig::local(&base, &base));
        let err = backend.version().await.unwrap_err().to_string();
        assert!(
            err.contains(super::super::https::LARGER_THAN_EXPECTED),
            "{err}"
        );

        let psa_cfg = psa(base);
        let http = Client::new();
        let err = PinningClient::new(&http, &psa_cfg)
            .check_auth()
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.contains(super::super::https::LARGER_THAN_EXPECTED),
            "{err}"
        );
    }

    #[tokio::test]
    async fn ipfs_backend_reads_enforce_public_egress_while_allowing_configured_gateway() {
        let (gw, _) = crate::test_http::serve(|req| {
            if req.path == "/ipfs/bafyok" {
                crate::test_http::Reply::new(200, "hello")
            } else {
                crate::test_http::Reply::new(404, "")
            }
        });
        let backend = IpfsBackend::new(IpfsConfig::local(&gw, &gw));
        assert_eq!(
            backend
                .get(&Uri("ipfs://bafyok".into()), None)
                .await
                .unwrap(),
            b"hello"
        );
        assert_eq!(
            backend
                .get_capped(&Uri("ipfs://bafyok".into()), 16)
                .await
                .unwrap(),
            b"hello"
        );
        assert!(
            backend
                .probe(&Uri("ipfs://bafyok".into()))
                .await
                .unwrap()
                .ok
        );

        // Unconfigured private/loopback URIs are refused before any connection is made.
        let trap = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        trap.set_nonblocking(true).unwrap();
        let trap_addr = trap.local_addr().unwrap();
        for bad in [
            format!("http://{trap_addr}/secret"),
            "http://169.254.169.254/latest/meta-data/".into(),
            "https://10.0.0.1/ipfs/bafyok".into(),
        ] {
            let uri = Uri(bad.clone());
            assert!(backend.get(&uri, None).await.is_err(), "get {bad}");
            assert!(backend.get_capped(&uri, 1024).await.is_err(), "cap {bad}");
            assert!(backend.probe(&uri).await.is_err(), "probe {bad}");
        }
        assert!(
            matches!(trap.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "unconfigured private host was contacted"
        );
    }

    fn pinata_backend(base: &str) -> IpfsBackend {
        let mut b = IpfsBackend::new(IpfsConfig {
            api: Some(base.to_string()),
            api_auth: None,
            gateway: String::new(),
            pinning: Some(psa(PINATA_PSA_ENDPOINT.into())),
        });
        b.pinata_api = Some(base.to_string());
        b
    }

    #[test]
    fn pinata_upload_api_is_recognized() {
        assert!(is_pinata_upload("https://uploads.pinata.cloud/"));
        assert!(!is_pinata_upload("http://127.0.0.1:5001"));
        let b = IpfsBackend::new(IpfsConfig {
            api: Some(PINATA_UPLOAD_API.into()),
            api_auth: None,
            gateway: String::new(),
            pinning: Some(psa(PINATA_PSA_ENDPOINT.into())),
        });
        assert_eq!(b.pinata_api.as_deref(), Some(PINATA_API));
        assert!(
            IpfsBackend::new(IpfsConfig::local("http://127.0.0.1:5001", ""))
                .pinata_api
                .is_none()
        );
    }

    #[tokio::test]
    async fn pinata_put_uploads_public_and_checks_the_cid() {
        let bytes = b"pinata pack".to_vec();
        let cid = super::super::cid::cid_v1_raw_leaves(&bytes);
        let (base, seen) = scripted_server(vec![(
            200,
            format!(r#"{{"data":{{"id":"f-1","cid":"{cid}","is_duplicate":false}}}}"#),
        )]);
        let uris = pinata_backend(&base)
            .put(&bytes, &PackMeta::for_bytes(&bytes))
            .await
            .unwrap();
        assert_eq!(uris, vec![Uri(format!("ipfs://{cid}"))]);
        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with("POST /v3/files "), "{}", seen[0]);
        assert!(seen[0].contains("Bearer tok-123"));
        assert!(seen[0].contains("public") && seen[0].contains("pinata pack"));
    }

    #[tokio::test]
    async fn pinata_put_refuses_and_deletes_a_foreign_cid() {
        let bytes = b"pinata pack".to_vec();
        let other = super::super::cid::cid_v1_raw_leaves(b"other");
        let (base, seen) = scripted_server(vec![
            (200, format!(r#"{{"data":{{"id":"f-2","cid":"{other}"}}}}"#)),
            (200, r#"{"data":null}"#.into()),
        ]);
        let err = pinata_backend(&base)
            .put(&bytes, &PackMeta::for_bytes(&bytes))
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("refusing to record it"), "{err}");
        assert!(!err.contains("tok-123"));
        assert!(seen.lock().unwrap()[1].starts_with("DELETE /v3/files/public/f-2 "));
    }

    #[tokio::test]
    async fn pinata_unpin_deletes_matching_files_only() {
        let cid = super::super::cid::cid_v1_raw_leaves(b"probe");
        let other = super::super::cid::cid_v1_raw_leaves(b"other");
        let (base, seen) = scripted_server(vec![
            (
                200,
                format!(
                    r#"{{"data":{{"files":[{{"id":"a1","cid":"{cid}"}},{{"id":"b2","cid":"{other}"}}]}}}}"#
                ),
            ),
            (200, r#"{"data":"OK"}"#.into()),
        ]);
        pinata_backend(&base).unpin(&cid).await.unwrap();
        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with(&format!("GET /v3/files/public?cid={cid}")));
        assert_eq!(seen.len(), 2);
        assert!(seen[1].starts_with("DELETE /v3/files/public/a1 "));
    }

    #[tokio::test]
    async fn pinata_large_upload_goes_up_resumably() {
        let bytes = b"resumable pack".to_vec();
        let cid = super::super::cid::cid_v1_raw_leaves(&bytes);
        let n = bytes.len();
        let (base, seen) = scripted_server_with_headers(vec![
            (201, String::new(), "location: /v3/files/up-1\r\n".into()),
            (204, String::new(), format!("upload-offset: {n}\r\n")),
            (
                200,
                String::new(),
                format!("upload-status: ready\r\nupload-cid: {cid}\r\n"),
            ),
        ]);
        let b = pinata_backend(&base);
        assert_eq!(b.pinata_resumable(&bytes, "p").await.unwrap(), cid);
        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with("POST /v3/files "), "{}", seen[0]);
        assert!(
            seen[0].contains(&format!("[upload-length: {n}]")),
            "{}",
            seen[0]
        );
        assert!(seen[1].starts_with("PATCH /v3/files/up-1 "), "{}", seen[1]);
        assert!(seen[1].contains("[upload-offset: 0]") && seen[1].contains("resumable pack"));
        assert!(seen[2].starts_with("HEAD /v3/files/up-1 "), "{}", seen[2]);
        assert!(seen.iter().all(|l| l.contains("Bearer tok-123")));
    }

    #[test]
    fn pinata_upload_location_stays_on_pinata() {
        let api = "https://uploads.pinata.cloud";
        assert_eq!(
            pinata_upload_url(api, "/v3/files/abc").unwrap(),
            "https://uploads.pinata.cloud/v3/files/abc"
        );
        assert!(pinata_upload_url(api, "https://eu.uploads.pinata.cloud/x").is_ok());
        assert!(pinata_upload_url(api, "https://evil.example/x").is_err());
        assert!(pinata_upload_url(api, "http://x.pinata.cloud/x").is_err());
        assert!(pinata_upload_url(api, "https://pinata.cloud.evil.example/x").is_err());
    }

    #[tokio::test]
    async fn pinata_never_deletes_a_duplicate_on_a_cid_mismatch() {
        let bytes = b"pinata pack".to_vec();
        let other = super::super::cid::cid_v1_raw_leaves(b"other");
        let (base, seen) = scripted_server(vec![(
            200,
            format!(r#"{{"data":{{"id":"old-1","cid":"{other}","is_duplicate":true}}}}"#),
        )]);
        let err = pinata_backend(&base)
            .put(&bytes, &PackMeta::for_bytes(&bytes))
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("Delete it in Pinata's Files page"), "{err}");
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    /// Real time: paused time auto-advances past the 30 s request timeout while the scripted
    /// server's thread is still answering, which failed the test under CI load.
    #[tokio::test]
    async fn pinata_unpin_retries_then_says_the_file_is_not_listed() {
        let cid = super::super::cid::cid_v1_raw_leaves(b"probe");
        let (base, seen) = scripted_server(
            (0..5)
                .map(|_| (200, r#"{"data":{"files":[]}}"#.to_string()))
                .collect(),
        );
        let err = pinata_backend(&base)
            .unpin(&cid)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("Pinata does not list"), "{err}");
        assert_eq!(seen.lock().unwrap().len(), 5);
    }
}
