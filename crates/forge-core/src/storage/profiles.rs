//! Storage profiles: the user's own named storage targets, kept in
//! `~/.config/dash-forge/storage.toml` and shared by `dg` and `git-remote-dash`.
//!
//! A profile says *where* bytes go and *how to authenticate*, never the secret itself.
//! Secret fields hold a [`SecretRef`] (`env:VAR` or `keychain:service/account`), resolved
//! at use time into a redacting [`Secret`]; a literal secret in the file is refused at load
//! time. Nothing here is ever written on-chain — the chain only learns the public read
//! URIs a push records in its `packManifest`.
//!
//! ```toml
//! [read]
//! ipfs_gateways = ["http://127.0.0.1:8080", "https://ipfs.filebase.io"]  # optional override
//!
//! [profiles.r2-main]
//! kind = "s3"
//! endpoint = "https://<account>.r2.cloudflarestorage.com"
//! region = "auto"
//! bucket = "forge"
//! path_style = true
//! public_url = "https://pub-<hash>.r2.dev"
//! access_key_id = "env:R2_ACCESS_KEY_ID"
//! secret_access_key = "keychain:dash-forge/r2-main"
//!
//! [profiles.kubo]
//! kind = "ipfs-kubo"
//! api = "http://127.0.0.1:5001"
//! gateway = "http://127.0.0.1:8080"
//! ```
//!
//! The same field names (camel-cased) are what the web app's settings will store in its
//! encrypted vault, so a profile can be described identically on both sides.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::backends::ipfs::{IpfsConfig, PinningServiceConfig, DEFAULT_PIN_TIMEOUT};
use crate::backends::s3::{S3Config, S3Credentials};
use crate::backends::{IpfsBackend, PackBackend, S3Backend};
use crate::error::{Error, Result};
use crate::keystore::Secret;

/// The built-in profile name for on-chain `chunk` storage. Always available; it may also
/// be declared explicitly (`kind = "platform"`) under another name.
pub const PLATFORM_PROFILE: &str = "platform";

/// Environment override for the profiles file path (tests, CI, multiple setups).
pub const STORAGE_CONFIG_ENV: &str = "DASH_FORGE_STORAGE_CONFIG";

/// A reference to a secret held outside the profiles file.
#[derive(Clone)]
pub enum SecretRef {
    /// An environment variable name (`env:R2_SECRET_ACCESS_KEY`).
    Env(String),
    /// An OS keychain entry (`keychain:<service>/<account>`): the macOS login keychain,
    /// Windows Credential Manager, or the freedesktop Secret Service (see
    /// [`crate::keychain::get`]).
    Keychain {
        /// Keychain service name.
        service: String,
        /// Keychain account name.
        account: String,
    },
    /// A secret held in memory only: a profile synced with the identity
    /// ([`crate::user_sync`]). It never serializes, so it can never reach storage.toml.
    Value(Secret),
}

impl PartialEq for SecretRef {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (SecretRef::Env(a), SecretRef::Env(b)) => a == b,
            (
                SecretRef::Keychain { service, account },
                SecretRef::Keychain {
                    service: s2,
                    account: a2,
                },
            ) => service == s2 && account == a2,
            (SecretRef::Value(a), SecretRef::Value(b)) => {
                use subtle::ConstantTimeEq as _;
                bool::from(a.expose().as_bytes().ct_eq(b.expose().as_bytes()))
            }
            _ => false,
        }
    }
}

impl Eq for SecretRef {}

impl std::fmt::Debug for SecretRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The reference is not secret (it names where the secret lives), so show it.
        f.write_str(&self.to_string())
    }
}

impl std::fmt::Display for SecretRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SecretRef::Env(v) => write!(f, "env:{v}"),
            SecretRef::Keychain { service, account } => write!(f, "keychain:{service}/{account}"),
            SecretRef::Value(_) => f.write_str("synced"),
        }
    }
}

impl std::str::FromStr for SecretRef {
    type Err = Error;

    // No error here echoes `s`: it may be a secret pasted in place of a reference, with or
    // without a prefix in front of it.
    fn from_str(s: &str) -> Result<Self> {
        if let Some(var) = s.strip_prefix("env:") {
            let ok = !var.is_empty() && var.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
            if !ok {
                return Err(Error::Config(
                    "`env:` reference needs a variable name of letters, digits and '_'".into(),
                ));
            }
            return Ok(SecretRef::Env(var.to_string()));
        }
        if let Some(rest) = s.strip_prefix("keychain:") {
            let (service, account) = rest.split_once('/').ok_or_else(|| {
                Error::Config("`keychain:` reference must be keychain:<service>/<account>".into())
            })?;
            if service.is_empty() || account.is_empty() {
                return Err(Error::Config(
                    "`keychain:` reference has an empty service or account".into(),
                ));
            }
            return Ok(SecretRef::Keychain {
                service: service.to_string(),
                account: account.to_string(),
            });
        }
        // Deliberately does not echo `s`: it may be a pasted secret.
        Err(Error::Config(
            "a secret must be a reference — `env:VAR_NAME` or `keychain:<service>/<account>` — \
             never the literal value (secrets are not stored in storage.toml)"
                .into(),
        ))
    }
}

impl TryFrom<String> for SecretRef {
    type Error = Error;
    fn try_from(s: String) -> Result<Self> {
        s.parse()
    }
}

impl From<SecretRef> for String {
    fn from(r: SecretRef) -> String {
        r.to_string()
    }
}

impl Serialize for SecretRef {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        if matches!(self, SecretRef::Value(_)) {
            return Err(serde::ser::Error::custom(
                "a synced secret is held in memory only and is never written to storage.toml",
            ));
        }
        s.serialize_str(&self.to_string())
    }
}

impl<'de> Deserialize<'de> for SecretRef {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        s.parse().map_err(serde::de::Error::custom)
    }
}

impl SecretRef {
    /// Resolve the reference to the secret value. Errors name the reference, never the value.
    pub fn resolve(&self) -> Result<Secret> {
        match self {
            SecretRef::Env(var) => match std::env::var(var) {
                Ok(v) if !v.is_empty() => Ok(Secret::new(v)),
                _ => Err(Error::Config(format!(
                    "secret {self} is not set (export {var}=… in the environment git and dg run in)"
                ))),
            },
            SecretRef::Keychain { service, account } => {
                match crate::keychain::get(service, account) {
                    Ok(Some(secret)) => Ok(secret),
                    Ok(None) => Err(Error::Config(format!(
                    "secret {self}: no keychain entry for service {service:?} account {account:?}"
                ))),
                    Err(why) => Err(Error::Config(format!("secret {self}: {why}"))),
                }
            }
            SecretRef::Value(secret) => Ok(secret.clone()),
        }
    }

    /// Whether the reference currently resolves (for `dg storage list`), without keeping
    /// the value.
    pub fn is_available(&self) -> bool {
        self.resolve().is_ok()
    }
}

/// An access key id: a literal (it is not secret — it appears in every signed request) or
/// a reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyId {
    /// A literal access key id.
    Literal(String),
    /// A reference resolved at use time.
    Ref(SecretRef),
}

impl Serialize for KeyId {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            KeyId::Literal(v) => s.serialize_str(v),
            KeyId::Ref(r) => r.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for KeyId {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        KeyId::parse(&s).map_err(serde::de::Error::custom)
    }
}

impl KeyId {
    /// Parse an `env:`/`keychain:` reference, or take the string as a literal id.
    pub fn parse(s: &str) -> Result<Self> {
        if s.starts_with("env:") || s.starts_with("keychain:") {
            Ok(KeyId::Ref(s.parse()?))
        } else if s.is_empty() {
            Err(Error::Config("access_key_id is empty".into()))
        } else {
            Ok(KeyId::Literal(s.to_string()))
        }
    }

    fn resolve(&self) -> Result<String> {
        match self {
            KeyId::Literal(v) => Ok(v.clone()),
            KeyId::Ref(r) => r.resolve().map(|s| s.expose().to_string()),
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_region() -> String {
    "us-east-1".into()
}

/// One named storage target.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Profile {
    /// An S3-compatible bucket.
    S3(S3Profile),
    /// A kubo node's RPC API (add + local pin).
    IpfsKubo(KuboProfile),
    /// kubo add + a remote IPFS Pinning Service API pin.
    IpfsPinningService(PinningProfile),
    /// On-chain `chunk` documents.
    Platform(PlatformProfile),
}

/// `kind = "platform"` has no settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlatformProfile {}

/// `kind = "s3"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct S3Profile {
    /// API endpoint origin.
    pub endpoint: String,
    /// SigV4 region.
    #[serde(default = "default_region")]
    pub region: String,
    /// Bucket name.
    pub bucket: String,
    /// Path-style addressing (default `true`: works for R2, B2, MinIO and AWS).
    #[serde(default = "default_true")]
    pub path_style: bool,
    /// Public read origin (`https://pub-….r2.dev`, a custom domain, …). Omit for a
    /// private bucket that only credentialed CLIs can read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_url: Option<String>,
    /// Key prefix inside the bucket.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub prefix: String,
    /// Access key id (literal or reference). Omit, with the secret, for an anonymous
    /// public-write bucket (the local S3 fixture only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_key_id: Option<KeyId>,
    /// Secret access key reference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_access_key: Option<SecretRef>,
    /// STS session token reference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_token: Option<SecretRef>,
    /// Record a non-public read address (loopback, LAN, plain http, a temporary tunnel) on
    /// chain anyway: a local test or a LAN-only mirror. Pushes refuse such an address
    /// otherwise ([`super::publish::refuse_unpublishable`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_private_uri: bool,
}

/// `kind = "ipfs-kubo"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KuboProfile {
    /// kubo RPC API origin (`http://127.0.0.1:5001`).
    pub api: String,
    /// A gateway that serves this node's content, used to re-read uploads for
    /// verification (`http://127.0.0.1:8080`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway: Option<String>,
    /// A PUBLIC https gateway serving this node's content. When set, pushes also record
    /// `<public_gateway>/ipfs/<cid>` so browsers can read it directly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_gateway: Option<String>,
    /// Full `Authorization` header value for an RPC API behind auth.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_auth: Option<SecretRef>,
    /// Record a non-public read address (loopback, LAN, plain http, a temporary tunnel) on
    /// chain anyway: a local test or a LAN-only mirror. Pushes refuse such an address
    /// otherwise ([`super::publish::refuse_unpublishable`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_private_uri: bool,
}

/// `kind = "ipfs-pinning-service"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PinningProfile {
    /// The kubo node the content is added through (and that the service fetches from).
    pub api: String,
    /// A gateway for verification re-reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway: Option<String>,
    /// A public https gateway to record alongside `ipfs://`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_gateway: Option<String>,
    /// kubo RPC `Authorization` header reference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_auth: Option<SecretRef>,
    /// The Pinning Service API base URL.
    pub pinning_endpoint: String,
    /// The service access token reference.
    pub pinning_token: SecretRef,
    /// Seconds to wait for `pinned` (default 120).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_timeout_secs: Option<u64>,
    /// Record a non-public read address (loopback, LAN, plain http, a temporary tunnel) on
    /// chain anyway: a local test or a LAN-only mirror. Pushes refuse such an address
    /// otherwise ([`super::publish::refuse_unpublishable`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_private_uri: bool,
}

/// Reader settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadSettings {
    /// IPFS gateways to race for `ipfs://` URIs (replaces the shared default list).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ipfs_gateways: Option<Vec<String>>,
}

/// The whole `storage.toml`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StorageProfiles {
    /// Reader settings.
    #[serde(default)]
    pub read: ReadSettings,
    /// Named profiles.
    #[serde(default)]
    pub profiles: BTreeMap<String, Profile>,
}

/// Whether `name` is a usable profile name (it becomes part of git config values, so no
/// commas or whitespace).
pub fn valid_profile_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn http_origin(field: &str, value: &str) -> Result<()> {
    // The value is not echoed: a URL can carry a pasted token (userinfo, query).
    let url = reqwest::Url::parse(value)
        .map_err(|e| Error::Config(format!("{field} is not a URL: {e}")))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(Error::Config(format!("{field} must be an http(s) URL")));
    }
    crate::backends::s3::reject_url_extras(field, &url)
}

impl Profile {
    /// Short kind label (`s3`, `ipfs-kubo`, …).
    pub fn kind(&self) -> &'static str {
        match self {
            Profile::S3(_) => "s3",
            Profile::IpfsKubo(_) => "ipfs-kubo",
            Profile::IpfsPinningService(_) => "ipfs-pinning-service",
            Profile::Platform(_) => "platform",
        }
    }

    /// Whether this is the on-chain tier.
    pub fn is_platform(&self) -> bool {
        matches!(self, Profile::Platform(_))
    }

    /// Structural validation (URLs parse, S3 names are sane, credential pairs complete).
    pub fn validate(&self) -> Result<()> {
        match self {
            Profile::S3(p) => {
                p.to_config_unresolved().validate()?;
                if p.access_key_id.is_some() != p.secret_access_key.is_some() {
                    return Err(Error::Config(
                        "s3 profile needs both access_key_id and secret_access_key, or neither"
                            .into(),
                    ));
                }
                if p.session_token.is_some() && p.secret_access_key.is_none() {
                    return Err(Error::Config("s3 session_token without access keys".into()));
                }
                Ok(())
            }
            Profile::IpfsKubo(p) => {
                http_origin("api", &p.api)?;
                if let Some(g) = &p.gateway {
                    http_origin("gateway", g)?;
                }
                if let Some(g) = &p.public_gateway {
                    http_origin("public_gateway", g)?;
                }
                Ok(())
            }
            Profile::IpfsPinningService(p) => {
                http_origin("api", &p.api)?;
                http_origin("pinning_endpoint", &p.pinning_endpoint)?;
                if let Some(g) = &p.gateway {
                    http_origin("gateway", g)?;
                }
                if let Some(g) = &p.public_gateway {
                    http_origin("public_gateway", g)?;
                }
                Ok(())
            }
            Profile::Platform(_) => Ok(()),
        }
    }

    /// The secret references this profile uses (for `dg storage list`).
    pub fn secret_refs(&self) -> Vec<(&'static str, &SecretRef)> {
        let mut out = Vec::new();
        match self {
            Profile::S3(p) => {
                if let Some(KeyId::Ref(r)) = &p.access_key_id {
                    out.push(("access_key_id", r));
                }
                if let Some(r) = &p.secret_access_key {
                    out.push(("secret_access_key", r));
                }
                if let Some(r) = &p.session_token {
                    out.push(("session_token", r));
                }
            }
            Profile::IpfsKubo(p) => {
                if let Some(r) = &p.api_auth {
                    out.push(("api_auth", r));
                }
            }
            Profile::IpfsPinningService(p) => {
                if let Some(r) = &p.api_auth {
                    out.push(("api_auth", r));
                }
                out.push(("pinning_token", &p.pinning_token));
            }
            Profile::Platform(_) => {}
        }
        out
    }

    /// Validate that every URL this profile can contact is a valid public `https://` URL
    /// (passing [`super::egress::may_fetch`] with no trusted private origins — no loopback,
    /// RFC 1918, link-local, `.local`/`.internal`, or plain HTTP). Required for
    /// [`crate::user_sync::Origin::Shared`] profiles supplied by a repository owner.
    pub fn validate_shared(&self) -> Result<()> {
        self.validate()?;
        let empty = super::egress::Trusted::default();
        for (field, url) in super::publish::all_urls(self) {
            if !super::egress::may_fetch(url, &empty) {
                return Err(Error::Config(format!(
                    "shared storage profile {field} must be a public https URL \
                     (loopback, private networks and plain http are refused)"
                )));
            }
        }
        Ok(())
    }

    /// Build the backend for an external profile, resolving its secrets. `None` for the
    /// platform kind (the on-chain tier is not a [`PackBackend`] the push path owns).
    ///
    /// Note: `_client` is retained for API compatibility and ignored; each backend builds its own
    /// no-redirect credentialed client and egress-checked read client.
    pub fn build_backend(&self, _client: &reqwest::Client) -> Result<Option<Box<dyn PackBackend>>> {
        Ok(match self {
            // S3 uses its own no-redirect client (see `S3Backend::client`).
            Profile::S3(p) => Some(Box::new(S3Backend::with_client(
                p.to_config()?,
                S3Backend::client(),
            ))),
            // IPFS uses its own no-redirect RPC client and egress-checked read client.
            Profile::IpfsKubo(p) => Some(Box::new(IpfsBackend::new(IpfsConfig {
                api: Some(p.api.trim_end_matches('/').to_string()),
                api_auth: p.api_auth.as_ref().map(SecretRef::resolve).transpose()?,
                gateway: verify_gateway(p.gateway.as_deref(), p.public_gateway.as_deref()),
                pinning: None,
            }))),
            Profile::IpfsPinningService(p) => Some(Box::new(IpfsBackend::new(IpfsConfig {
                api: Some(p.api.trim_end_matches('/').to_string()),
                api_auth: p.api_auth.as_ref().map(SecretRef::resolve).transpose()?,
                gateway: verify_gateway(p.gateway.as_deref(), p.public_gateway.as_deref()),
                pinning: Some(PinningServiceConfig {
                    endpoint: p.pinning_endpoint.trim_end_matches('/').to_string(),
                    token: p.pinning_token.resolve()?,
                    timeout: p
                        .pin_timeout_secs
                        .map_or(DEFAULT_PIN_TIMEOUT, Duration::from_secs),
                    poll_interval: Duration::from_secs(2),
                }),
            }))),
            Profile::Platform(_) => None,
        })
    }

    /// Build the backend for an [`crate::user_sync::Origin::Shared`] profile supplied by a
    /// repository owner: validates that every URL is public `https://` ([`Self::validate_shared`])
    /// before resolving secrets, routes credentialed API calls through
    /// [`super::egress::shared_backend_client`] (`PublicOnlyResolver`, no redirects, no proxy), and
    /// routes unauthenticated verification reads through [`super::egress::shared_read_client`]
    /// (`PublicOnlyResolver`, no proxy, public-HTTPS-only redirects so subdomain gateways like
    /// `dweb.link` still work).
    pub fn build_shared_backend(&self) -> Result<Option<Box<dyn PackBackend>>> {
        self.validate_shared()?;
        let write_client = super::egress::shared_backend_client();
        let read_client = super::egress::shared_read_client();
        let untrusted = super::egress::Trusted::default();
        Ok(match self {
            Profile::S3(p) => Some(Box::new(S3Backend::with_clients(
                p.to_config()?,
                write_client,
                read_client,
                untrusted,
            ))),
            Profile::IpfsKubo(p) => Some(Box::new(IpfsBackend::with_clients(
                IpfsConfig {
                    api: Some(p.api.trim_end_matches('/').to_string()),
                    api_auth: p.api_auth.as_ref().map(SecretRef::resolve).transpose()?,
                    gateway: verify_gateway(p.gateway.as_deref(), p.public_gateway.as_deref()),
                    pinning: None,
                },
                write_client,
                read_client,
                untrusted,
            ))),
            Profile::IpfsPinningService(p) => Some(Box::new(IpfsBackend::with_clients(
                IpfsConfig {
                    api: Some(p.api.trim_end_matches('/').to_string()),
                    api_auth: p.api_auth.as_ref().map(SecretRef::resolve).transpose()?,
                    gateway: verify_gateway(p.gateway.as_deref(), p.public_gateway.as_deref()),
                    pinning: Some(PinningServiceConfig {
                        endpoint: p.pinning_endpoint.trim_end_matches('/').to_string(),
                        token: p.pinning_token.resolve()?,
                        timeout: p
                            .pin_timeout_secs
                            .map_or(DEFAULT_PIN_TIMEOUT, Duration::from_secs),
                        poll_interval: Duration::from_secs(2),
                    }),
                },
                write_client,
                read_client,
                untrusted,
            ))),
            Profile::Platform(_) => None,
        })
    }

    /// The public gateway to record for an ipfs profile.
    pub fn public_gateway(&self) -> Option<&str> {
        match self {
            Profile::IpfsKubo(p) => p.public_gateway.as_deref(),
            Profile::IpfsPinningService(p) => p.public_gateway.as_deref(),
            _ => None,
        }
    }

    /// Whether the profile opts in to recording a non-public read address
    /// (`allow_private_uri = true`).
    pub fn allow_private_uri(&self) -> bool {
        match self {
            Profile::S3(p) => p.allow_private_uri,
            Profile::IpfsKubo(p) => p.allow_private_uri,
            Profile::IpfsPinningService(p) => p.allow_private_uri,
            Profile::Platform(_) => false,
        }
    }

    /// Turn `allow_private_uri` off: a profile someone else wrote never records a non-public
    /// address from this machine.
    pub fn forbid_private_uri(&mut self) {
        match self {
            Profile::S3(p) => p.allow_private_uri = false,
            Profile::IpfsKubo(p) => p.allow_private_uri = false,
            Profile::IpfsPinningService(p) => p.allow_private_uri = false,
            Profile::Platform(_) => {}
        }
    }

    /// Whether uploads to this profile can be re-read for verification.
    pub fn can_reread(&self) -> bool {
        match self {
            Profile::IpfsKubo(p) => p.gateway.is_some() || p.public_gateway.is_some(),
            Profile::IpfsPinningService(p) => p.gateway.is_some() || p.public_gateway.is_some(),
            _ => true,
        }
    }
}

/// The gateway an ipfs backend re-reads through: the node's own gateway when set (a fresh
/// CID is there immediately, while a public gateway may take minutes to find it), else the
/// public one, else empty (no re-read; the CID + pin checks stand alone).
fn verify_gateway(local: Option<&str>, public: Option<&str>) -> String {
    local
        .or(public)
        .unwrap_or_default()
        .trim_end_matches('/')
        .to_string()
}

impl S3Profile {
    fn to_config_unresolved(&self) -> S3Config {
        S3Config {
            endpoint: self.endpoint.trim_end_matches('/').to_string(),
            region: self.region.clone(),
            bucket: self.bucket.clone(),
            path_style: self.path_style,
            public_url: self
                .public_url
                .as_ref()
                .map(|u| u.trim_end_matches('/').to_string()),
            prefix: self.prefix.clone(),
            credentials: None,
        }
    }

    /// The backend config with secrets resolved.
    pub fn to_config(&self) -> Result<S3Config> {
        let mut cfg = self.to_config_unresolved();
        if let (Some(id), Some(secret)) = (&self.access_key_id, &self.secret_access_key) {
            cfg.credentials = Some(S3Credentials {
                access_key_id: id.resolve()?,
                secret_access_key: secret.resolve()?,
                session_token: self
                    .session_token
                    .as_ref()
                    .map(SecretRef::resolve)
                    .transpose()?,
            });
        }
        cfg.validate()?;
        Ok(cfg)
    }
}

impl StorageProfiles {
    /// The default profiles path: `$DASH_FORGE_STORAGE_CONFIG`, else
    /// `~/.config/dash-forge/storage.toml`.
    pub fn default_path() -> Result<PathBuf> {
        if let Some(p) = std::env::var_os(STORAGE_CONFIG_ENV) {
            return Ok(PathBuf::from(p));
        }
        let dir = crate::keystore::forge_config_dir().ok_or_else(|| {
            Error::Config(
                "neither XDG_CONFIG_HOME nor HOME is set; cannot locate dash-forge/storage.toml"
                    .into(),
            )
        })?;
        Ok(dir.join("storage.toml"))
    }

    /// Load from the default path (empty when the file does not exist).
    pub fn load() -> Result<Self> {
        Self::load_from(&Self::default_path()?)
    }

    /// Load from `path` (empty when absent), validating every profile.
    pub fn load_from(path: &Path) -> Result<Self> {
        let raw = match std::fs::read_to_string(path) {
            Ok(r) => r,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(Error::Io(format!("reading {}: {e}", path.display()))),
        };
        let parsed =
            Self::parse(&raw).map_err(|e| Error::Config(format!("{}: {e}", path.display())))?;
        Ok(parsed)
    }

    /// Parse + validate TOML text.
    pub fn parse(raw: &str) -> Result<Self> {
        // `line N, column C: message`, never toml's rendered snippet: it quotes the source
        // line, which could print a secret pasted into the file.
        let parsed: Self = toml::from_str(raw)
            .map_err(|e| Error::Config(crate::config_file::describe_toml_error(raw, &e)))?;
        for (name, profile) in &parsed.profiles {
            if !valid_profile_name(name) {
                return Err(Error::Config(format!(
                    "profile name {name:?} must be letters, digits, '-', '_' or '.'"
                )));
            }
            profile
                .validate()
                .map_err(|e| Error::Config(format!("profile {name:?}: {e}")))?;
        }
        if let Some(gws) = &parsed.read.ipfs_gateways {
            for g in gws {
                http_origin("read.ipfs_gateways entry", g)?;
            }
        }
        Ok(parsed)
    }

    /// Serialize to TOML.
    pub fn to_toml(&self) -> Result<String> {
        toml::to_string_pretty(self)
            .map_err(|e| Error::Config(format!("serializing profiles: {e}")))
    }

    /// Write to `path` atomically (temp file + rename), creating the directory.
    pub fn save_to(&self, path: &Path) -> Result<()> {
        let body = format!(
            "# Dash Forge storage profiles (docs/guides/bring-your-own-storage.md).\n\
             # Secrets are references (env:VAR / keychain:service/account), never values.\n\n{}",
            self.to_toml()?
        );
        // Owner-only (it names keychain entries and access key ids), through an exclusively
        // created temp file that never follows a symlink planted at its name.
        crate::keystore::write_private_file(path, body.as_bytes())
    }

    /// Look up `name`, with `platform` always resolving to the built-in on-chain tier.
    pub fn get(&self, name: &str) -> Option<Profile> {
        match self.profiles.get(name) {
            Some(p) => Some(p.clone()),
            None if name == PLATFORM_PROFILE => Some(Profile::Platform(PlatformProfile {})),
            None => None,
        }
    }

    /// The IPFS gateway list readers race: the user's override, else the shared default.
    pub fn ipfs_gateways(&self) -> Vec<String> {
        self.read
            .ipfs_gateways
            .clone()
            .filter(|g| !g.is_empty())
            .unwrap_or_else(super::default_ipfs_gateways)
            .into_iter()
            .map(|g| g.trim_end_matches('/').to_string())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
[read]
ipfs_gateways = ["https://gw.example"]

[profiles.r2-main]
kind = "s3"
endpoint = "https://acct.r2.cloudflarestorage.com"
region = "auto"
bucket = "forge"
public_url = "https://pub-1.r2.dev/"
access_key_id = "env:R2_KEY_ID"
secret_access_key = "keychain:dash-forge/r2-main"

[profiles.kubo]
kind = "ipfs-kubo"
api = "http://127.0.0.1:5001"
gateway = "http://127.0.0.1:8080"

[profiles.pins]
kind = "ipfs-pinning-service"
api = "http://127.0.0.1:5001"
pinning_endpoint = "https://pins.example/psa"
pinning_token = "env:PIN_TOKEN"

[profiles.chain]
kind = "platform"
"#;

    #[test]
    fn parses_every_kind_and_round_trips() {
        let p = StorageProfiles::parse(SAMPLE).unwrap();
        assert_eq!(p.profiles.len(), 4);
        assert_eq!(p.profiles["r2-main"].kind(), "s3");
        assert_eq!(p.profiles["pins"].kind(), "ipfs-pinning-service");
        assert!(p.profiles["chain"].is_platform());
        assert_eq!(p.ipfs_gateways(), vec!["https://gw.example".to_string()]);
        let again = StorageProfiles::parse(&p.to_toml().unwrap()).unwrap();
        assert_eq!(again, p);
    }

    #[test]
    fn literal_secrets_are_refused_without_echoing_them() {
        let raw = r#"
[profiles.x]
kind = "s3"
endpoint = "https://s3.amazonaws.com"
bucket = "b"
access_key_id = "AKIDLITERALISFINE"
secret_access_key = "wJalrXUtnFEMI-LITERAL-SECRET"
"#;
        let err = StorageProfiles::parse(raw).unwrap_err().to_string();
        assert!(err.contains("reference"), "{err}");
        assert!(!err.contains("LITERAL-SECRET"), "{err}");
    }

    #[test]
    fn toml_errors_never_quote_the_source_line() {
        // Inline table: the error span is the secret's own line.
        let raw = "profiles.x = { kind = \"s3\", endpoint = \"https://h\", bucket = \"b\", \
                   access_key_id = \"AK\", secret_access_key = \"wJalrXUtnFEMI-INLINE-SECRET\" }\n";
        let err = StorageProfiles::parse(raw).unwrap_err().to_string();
        assert!(!err.contains("INLINE-SECRET"), "{err}");
        assert!(err.contains("line 1"), "{err}");
        // A plain syntax error on the secret's line.
        let raw = "[profiles.x]\nkind = \"s3\"\nsecret_access_key = \"SYNTAX-SECRET\" junk\n";
        let err = StorageProfiles::parse(raw).unwrap_err().to_string();
        assert!(!err.contains("SYNTAX-SECRET"), "{err}");
        assert!(err.contains("line 3, column "), "{err}");
        // A secret pasted into a NON-string field: serde's "invalid type" quotes the value.
        let raw = "[profiles.x]\nkind = \"s3\"\nendpoint = \"https://h\"\nbucket = \"b\"\n\
                   path_style = \"TYPE-MISMATCH-SECRET\"\n";
        let err = StorageProfiles::parse(raw).unwrap_err().to_string();
        assert!(!err.contains("TYPE-MISMATCH-SECRET"), "{err}");
        assert!(err.contains("invalid type"), "{err}");
    }

    #[test]
    fn urls_with_embedded_credentials_are_refused_without_echo() {
        let raw =
            "[profiles.k]\nkind = \"ipfs-kubo\"\napi = \"http://user:TOKEN123@127.0.0.1:5001\"\n";
        let err = StorageProfiles::parse(raw).unwrap_err().to_string();
        assert!(err.contains("credentials"), "{err}");
        assert!(!err.contains("TOKEN123"), "{err}");
        let raw = "[profiles.k]\nkind = \"ipfs-kubo\"\napi = \"http://127.0.0.1:5001?token=Q\"\n";
        assert!(StorageProfiles::parse(raw).is_err());
    }

    #[test]
    fn unknown_fields_and_bad_names_are_refused() {
        let typo =
            "[profiles.k]\nkind = \"ipfs-kubo\"\napi = \"http://x\"\ngatway = \"http://y\"\n";
        assert!(StorageProfiles::parse(typo).is_err());
        let bad_name = "[profiles.\"a,b\"]\nkind = \"platform\"\n";
        assert!(StorageProfiles::parse(bad_name).is_err());
        let bad_kind = "[profiles.k]\nkind = \"ftp\"\n";
        assert!(StorageProfiles::parse(bad_kind).is_err());
    }

    #[test]
    fn half_credentials_are_refused() {
        let raw = "[profiles.x]\nkind = \"s3\"\nendpoint = \"https://h\"\nbucket = \"b\"\naccess_key_id = \"AK\"\n";
        assert!(StorageProfiles::parse(raw).is_err());
    }

    #[test]
    fn platform_is_always_available() {
        let p = StorageProfiles::default();
        assert!(p.get("platform").unwrap().is_platform());
        assert!(p.get("nope").is_none());
        assert!(!p.ipfs_gateways().is_empty(), "shared default list applies");
    }

    #[test]
    fn env_refs_resolve_and_report_missing_without_values() {
        let r: SecretRef = "env:FORGE_TEST_SECRET_REF_X".parse().unwrap();
        std::env::remove_var("FORGE_TEST_SECRET_REF_X");
        let err = r.resolve().unwrap_err().to_string();
        assert!(err.contains("FORGE_TEST_SECRET_REF_X"));
        std::env::set_var("FORGE_TEST_SECRET_REF_X", "hunter2");
        let s = r.resolve().unwrap();
        assert_eq!(s.expose(), "hunter2");
        assert!(!format!("{s:?}").contains("hunter2"));
        std::env::remove_var("FORGE_TEST_SECRET_REF_X");
    }

    #[test]
    fn secret_ref_syntax() {
        assert!("env:".parse::<SecretRef>().is_err());
        assert!("env:A-B".parse::<SecretRef>().is_err());
        assert!("keychain:svc".parse::<SecretRef>().is_err());
        assert_eq!(
            "keychain:svc/acct"
                .parse::<SecretRef>()
                .unwrap()
                .to_string(),
            "keychain:svc/acct"
        );
        // A secret pasted after a prefix is refused without being echoed.
        for bad in ["env:sk-FAKE/secret+value", "keychain:skFAKEsecretvalue"] {
            let e = bad.parse::<SecretRef>().unwrap_err().to_string();
            assert!(!e.contains("FAKE"), "{e}");
        }
    }

    /// storage.toml is written owner-only through an exclusive temp file: a pre-existing
    /// 0644 file ends up 0600, and a symlink at the path is replaced, not written through.
    #[cfg(unix)]
    #[test]
    fn save_is_private_and_never_follows_a_symlink() {
        use std::os::unix::fs::PermissionsExt as _;
        let d = tempfile::tempdir().unwrap();
        let profiles = StorageProfiles::parse("").unwrap();
        let path = d.path().join("storage.toml");
        std::fs::write(&path, "old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        profiles.save_to(&path).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let target = d.path().join("elsewhere");
        std::fs::write(&target, "untouched").unwrap();
        std::fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        profiles.save_to(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "untouched");
        assert!(!std::fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());
        let left: Vec<_> = std::fs::read_dir(d.path())
            .unwrap()
            .filter_map(std::result::Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(left.is_empty(), "no temp file is left behind");
    }

    #[test]
    fn s3_profile_builds_a_redacted_backend() {
        std::env::set_var("FORGE_TEST_S3_SECRET_Y", "top-secret-value");
        let raw = "[profiles.x]\nkind = \"s3\"\nendpoint = \"http://127.0.0.1:9000\"\nbucket = \"b\"\naccess_key_id = \"AK\"\nsecret_access_key = \"env:FORGE_TEST_S3_SECRET_Y\"\n";
        let p = StorageProfiles::parse(raw).unwrap();
        let backend = p.profiles["x"]
            .build_backend(&reqwest::Client::new())
            .unwrap()
            .unwrap();
        assert_eq!(backend.scheme(), "s3");
        let Profile::S3(s3) = &p.profiles["x"] else {
            unreachable!()
        };
        let cfg = s3.to_config().unwrap();
        assert!(!format!("{cfg:?}").contains("top-secret-value"));
        std::env::remove_var("FORGE_TEST_S3_SECRET_Y");
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn shared_profile_validation_rejects_private_and_non_https_endpoints() {
        let bad_cases = [
            // S3 endpoint / public_url targeting loopback, metadata, RFC1918, plain http
            r#"[profiles.p]
kind = "s3"
endpoint = "http://127.0.0.1:9000"
bucket = "b""#,
            r#"[profiles.p]
kind = "s3"
endpoint = "http://169.254.169.254"
bucket = "b""#,
            r#"[profiles.p]
kind = "s3"
endpoint = "https://169.254.169.254"
bucket = "b""#,
            r#"[profiles.p]
kind = "s3"
endpoint = "https://192.168.1.5"
bucket = "b""#,
            r#"[profiles.p]
kind = "s3"
endpoint = "http://s3.example.org"
bucket = "b""#,
            r#"[profiles.p]
kind = "s3"
endpoint = "https://acct.r2.cloudflarestorage.com"
bucket = "b"
public_url = "http://127.0.0.1:9000/b""#,
            r#"[profiles.p]
kind = "s3"
endpoint = "https://acct.r2.cloudflarestorage.com"
bucket = "b"
public_url = "http://pub.example.org/b""#,
            // Kubo local/private/plain-http api, gateway, public_gateway
            r#"[profiles.p]
kind = "ipfs-kubo"
api = "http://127.0.0.1:5001""#,
            r#"[profiles.p]
kind = "ipfs-kubo"
api = "https://127.0.0.1:5001""#,
            r#"[profiles.p]
kind = "ipfs-kubo"
api = "http://10.0.0.5:5001""#,
            r#"[profiles.p]
kind = "ipfs-kubo"
api = "http://kubo.example.org:5001""#,
            r#"[profiles.p]
kind = "ipfs-kubo"
api = "https://kubo.example.org:5001"
gateway = "http://127.0.0.1:8080""#,
            r#"[profiles.p]
kind = "ipfs-kubo"
api = "https://kubo.example.org:5001"
public_gateway = "http://gw.example.org""#,
            // PinningService private/plain-http api, pinning_endpoint, gateway, public_gateway
            r#"[profiles.p]
kind = "ipfs-pinning-service"
api = "http://127.0.0.1:5001"
pinning_endpoint = "https://pins.example.org/psa"
pinning_token = "env:PIN_TOK""#,
            r#"[profiles.p]
kind = "ipfs-pinning-service"
api = "https://kubo.example.org:5001"
pinning_endpoint = "http://169.254.169.254/psa"
pinning_token = "env:PIN_TOK""#,
            r#"[profiles.p]
kind = "ipfs-pinning-service"
api = "https://kubo.example.org:5001"
pinning_endpoint = "https://172.16.0.5/psa"
pinning_token = "env:PIN_TOK""#,
            r#"[profiles.p]
kind = "ipfs-pinning-service"
api = "https://kubo.example.org:5001"
pinning_endpoint = "http://pins.example.org/psa"
pinning_token = "env:PIN_TOK""#,
            r#"[profiles.p]
kind = "ipfs-pinning-service"
api = "https://kubo.example.org:5001"
pinning_endpoint = "https://pins.example.org/psa"
pinning_token = "env:PIN_TOK"
gateway = "https://[::1]:8080""#,
        ];
        for raw in bad_cases {
            let p = StorageProfiles::parse(raw).unwrap();
            let prof = &p.profiles["p"];
            assert!(prof.validate_shared().is_err(), "validate_shared: {raw}");
            assert!(
                prof.build_shared_backend().is_err(),
                "build_shared_backend: {raw}"
            );
        }

        // Valid public HTTPS S3 and Kubo profiles pass and build hardened backends.
        let ok_raw = r#"
[profiles.s3]
kind = "s3"
endpoint = "https://acct.r2.cloudflarestorage.com"
bucket = "forge"
public_url = "https://pub.example.org"

[profiles.kubo]
kind = "ipfs-kubo"
api = "https://kubo.example.org:5001"
gateway = "https://kubo.example.org"
public_gateway = "https://gw.example.org"
"#;
        let ok = StorageProfiles::parse(ok_raw).unwrap();
        assert!(ok.profiles["s3"].validate_shared().is_ok());
        assert!(ok.profiles["s3"].build_shared_backend().unwrap().is_some());
        assert!(ok.profiles["kubo"].validate_shared().is_ok());
        assert!(ok.profiles["kubo"]
            .build_shared_backend()
            .unwrap()
            .is_some());
    }
}
