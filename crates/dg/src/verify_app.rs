//! `dg verify-app <url>`: check a deployed copy of the web app, file by file, against a
//! published build manifest (docs/guides/verify-the-app.md).
//!
//! Every web build carries `forge-manifest.json` at its root: the SHA-256 of each file it made
//! (`forge-web/scripts/build-manifest.mjs`). Whoever serves the site could rewrite that file, so
//! it is trusted only when it is published elsewhere:
//!
//! - `--manifest <file or https URL>`: a manifest you got yourself, for example a release's
//!   `forge-web-<version>.manifest.json` from `dg release download` (proof-checked on Platform);
//! - otherwise a GitHub build-provenance attestation of the served manifest's SHA-256 by this
//!   repository's CI. It is looked up through GitHub's API, and its signing certificate must
//!   name this repository's Pages deploy workflow (`pages.yml`) on `master` (`--signer-workflow`
//!   changes the workflow): a build attested by another workflow, ref or repository fails.
//!   `gh attestation verify` checks the Sigstore signature too, and the output names that command.
//!
//! Then every file the trusted manifest lists is fetched from the site and hashed. Any file that
//! is missing or differs fails the check. It proves what this run was served, not what another
//! visitor gets. One rewrite is let through: the Cloudflare Web Analytics beacon Cloudflare
//! injects before `</body>`, in its exact form and only beside the build's own beacon for the same
//! site ([`without_cf_injected_beacon`]).

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use anyhow::{Context, Result};
use futures::stream::{self, StreamExt};
use serde::Deserialize;
use serde_json::json;

use forge_core::backends::sigv4::sha256_hex;
use forge_core::user_error::{codes, UserError};

use crate::attestation_signer::{
    check_attestations, ExpectedSigner, SignerCheck, ACTIONS_ISSUER, DEFAULT_SIGNER_WORKFLOW,
    SIGNER_REF,
};
use crate::context::Ctx;

/// Where the site serves its manifest (`MANIFEST_NAME` in build-manifest.mjs).
pub const MANIFEST_NAME: &str = "forge-manifest.json";

/// Files fetched at once.
const CONCURRENCY: usize = 12;

/// Maximum bytes read for a single site file (`32 MiB`, well above the ~16 MB wasm chunks).
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// Maximum bytes read for a manifest file or GitHub attestations API response (`16 MiB`).
const MAX_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum total bytes fetched across all files of a site in one run (`256 MiB`).
const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

/// Maximum initial `Vec` preallocation per response (`4 MiB`), growing as bytes arrive.
const MAX_INITIAL_CAPACITY: usize = 4 * 1024 * 1024;

/// Maximum file entries allowed in a single build manifest.
const MAX_MANIFEST_FILES: usize = 10_000;

/// A build manifest (`forge-web/scripts/build-manifest.mjs`, format 1).
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Manifest {
    pub format: u32,
    #[serde(default)]
    pub commit: Option<String>,
    #[serde(default)]
    pub network: Option<String>,
    #[serde(default)]
    pub variant: Option<String>,
    /// Path (relative to the site root, `/`-separated) → SHA-256, lowercase hex.
    pub files: BTreeMap<String, String>,
}

impl Manifest {
    /// Parse a manifest, refusing a format this dg does not know or any unsafe file path.
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let m: Self =
            serde_json::from_slice(bytes).context("the build manifest is not valid JSON")?;
        if m.format != 1 {
            anyhow::bail!(
                "the build manifest has format {}; this dg reads format 1 (update dg)",
                m.format
            );
        }
        if m.files.len() > MAX_MANIFEST_FILES {
            anyhow::bail!(
                "the build manifest lists {} files (at most {MAX_MANIFEST_FILES} allowed)",
                m.files.len()
            );
        }
        for path in m.files.keys() {
            validate_manifest_path(path)?;
        }
        Ok(m)
    }
}

/// `dg verify-app` arguments.
#[derive(Debug, clap::Args)]
pub struct VerifyAppArgs {
    /// The site to check, e.g. https://forge.dashhq.org or an IPFS gateway URL of a release.
    pub url: String,
    /// Check against this manifest (a file, or an https URL) instead of looking up the served
    /// one's GitHub attestation: for example a release's forge-web-<version>.manifest.json from
    /// `dg release download`.
    #[arg(long, value_name = "FILE|URL")]
    pub manifest: Option<String>,
    /// Also require the build to be this commit (7 characters or more): otherwise any build
    /// this repository ever published passes, an older one included.
    #[arg(long, value_name = "SHA")]
    pub commit: Option<String>,
    /// The workflow whose attestation vouches for the build (`<owner>/<repo>/.github/workflows/<file>`),
    /// on refs/heads/master: the same as `gh attestation verify --signer-workflow`. A build
    /// attested by any other workflow, ref or repository fails. Only for a fork's own deploys.
    #[arg(
        long,
        value_name = "OWNER/REPO/WORKFLOW",
        default_value = DEFAULT_SIGNER_WORKFLOW
    )]
    pub signer_workflow: String,
}

fn is_http_scheme_url(s: &str) -> bool {
    s.get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
        || s.get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
}

fn is_local_dev_host(url: &reqwest::Url) -> bool {
    url.host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1" || h == "[::1]")
}

/// Enforce `https://` on remote URLs (allowing `http://127.0.0.1`, `http://localhost`, and
/// `http://[::1]` only for local development/tests) and reject embedded credentials.
fn require_https_or_local(url: &reqwest::Url, label: &str) -> Result<()> {
    if url.host_str().is_none() {
        return Err(crate::errors::usage(format!("{label} has no host")));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(crate::errors::usage(format!(
            "{label} must not contain credentials"
        )));
    }
    match url.scheme() {
        "https" => Ok(()),
        "http" if is_local_dev_host(url) => Ok(()),
        "http" => Err(crate::errors::usage(format!(
            "{label} must use https:// (plain http:// is allowed only for 127.0.0.1 or localhost)"
        ))),
        _ => Err(crate::errors::usage(format!(
            "{label} must be an https:// URL"
        ))),
    }
}

/// The site's root URL with a trailing slash, so file paths join under it.
fn site_root(url: &str) -> Result<reqwest::Url> {
    let mut root = reqwest::Url::parse(url)
        .map_err(|e| crate::errors::usage(format!("{url} is not a URL: {e}")))?;
    require_https_or_local(&root, url)?;
    if root.query().is_some() || root.fragment().is_some() {
        return Err(crate::errors::usage(format!(
            "{url} must be a site root URL without a query or fragment"
        )));
    }
    if !root.path().ends_with('/') {
        let path = format!("{}/", root.path());
        root.set_path(&path);
    }
    Ok(root)
}

/// Strictly validate a manifest key as a clean relative path before joining onto a site root.
fn validate_manifest_path(path: &str) -> Result<()> {
    if path.is_empty() {
        anyhow::bail!("manifest path is empty");
    }
    if path.starts_with('/') {
        anyhow::bail!("manifest path {path:?} must be relative (leading '/')");
    }
    if path.contains('\\') {
        anyhow::bail!("manifest path {path:?} must not contain backslashes");
    }
    if path.chars().any(|c| c.is_ascii_control()) {
        anyhow::bail!("manifest path {path:?} must not contain control characters");
    }
    if path.contains("://") {
        anyhow::bail!("manifest path {path:?} must not contain a URL scheme");
    }
    if let Some((scheme, _)) = path.split_once(':') {
        if !scheme.is_empty()
            && scheme.as_bytes()[0].is_ascii_alphabetic()
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        {
            anyhow::bail!("manifest path {path:?} must not start with a URL scheme");
        }
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            anyhow::bail!("manifest path {path:?} contains invalid path segment {seg:?}");
        }
    }
    Ok(())
}

/// `path` (a manifest key) as a URL under `root`: validated as a clean relative path,
/// percent-encoded so servers cannot reinterpret special characters, and verified to remain
/// under `root`'s origin and path prefix.
pub fn file_url(root: &reqwest::Url, path: &str) -> Result<reqwest::Url> {
    validate_manifest_path(path)?;
    let mut encoded = String::with_capacity(path.len());
    for c in path.chars() {
        match c {
            'A'..='Z'
            | 'a'..='z'
            | '0'..='9'
            | '-'
            | '.'
            | '_'
            | '~'
            | '/'
            | '@'
            | '+'
            | '='
            | ',' => {
                encoded.push(c);
            }
            _ => {
                let mut buf = [0u8; 4];
                for b in c.encode_utf8(&mut buf).bytes() {
                    let _ = write!(encoded, "%{b:02X}");
                }
            }
        }
    }
    let joined = root
        .join(&encoded)
        .with_context(|| format!("joining {path} to {root}"))?;
    if joined.origin() != root.origin() {
        anyhow::bail!(
            "manifest path {path:?} escaped site origin {}",
            root.origin().ascii_serialization()
        );
    }
    let root_prefix = if root.path().ends_with('/') {
        root.path().to_string()
    } else {
        format!("{}/", root.path())
    };
    if !joined.path().starts_with(&root_prefix) || joined.path().len() <= root_prefix.len() {
        anyhow::bail!("manifest path {path:?} escaped site path {root_prefix}");
    }
    if joined.query().is_some() || joined.fragment().is_some() {
        anyhow::bail!("manifest path {path:?} introduced a URL query or fragment");
    }
    Ok(joined)
}

/// Stream a response body up to `max_bytes` (and an optional shared total cap across a run).
async fn read_bounded(
    mut resp: reqwest::Response,
    url: &str,
    max_bytes: u64,
    total_cap: Option<(&AtomicU64, u64)>,
) -> Result<Vec<u8>> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes {
            anyhow::bail!("{url} claims {len} bytes, exceeding the {max_bytes}-byte limit");
        }
    }
    let initial = resp
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(0)
        .min(MAX_INITIAL_CAPACITY);
    let mut buf = Vec::with_capacity(initial);
    while let Some(chunk) = resp
        .chunk()
        .await
        .with_context(|| format!("reading {url}"))?
    {
        let next_len = (buf.len() as u64).saturating_add(chunk.len() as u64);
        if next_len > max_bytes {
            anyhow::bail!("{url} exceeded the {max_bytes}-byte limit");
        }
        if let Some((total, max_total)) = total_cap {
            let new_total = total
                .fetch_add(chunk.len() as u64, Ordering::Relaxed)
                .saturating_add(chunk.len() as u64);
            if new_total > max_total {
                anyhow::bail!("site exceeded the {max_total}-byte total download limit");
            }
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

async fn get(
    client: &reqwest::Client,
    url: reqwest::Url,
    max_bytes: u64,
    total_cap: Option<(&AtomicU64, u64)>,
) -> Result<Option<Vec<u8>>> {
    // Asked as a browser asks: a host or CDN that rewrites pages only for browsers (an injected
    // script) must not serve this check something else.
    let resp = client
        .get(url.clone())
        .header("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")
        .send()
        .await
        .with_context(|| format!("fetching {url}"))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if resp.status().is_redirection() {
        let loc = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("<missing>");
        anyhow::bail!(
            "refused redirect ({}) from {url} to {loc}",
            resp.status().as_u16()
        );
    }
    let resp = resp
        .error_for_status()
        .with_context(|| format!("fetching {url}"))?;
    Ok(Some(
        read_bounded(resp, url.as_str(), max_bytes, total_cap).await?,
    ))
}

/// The attestations (Sigstore bundles) GitHub holds for `digest` (hex SHA-256) in `repo`.
async fn attestations(
    client: &reqwest::Client,
    repo: &str,
    digest: &str,
) -> Result<Vec<serde_json::Value>> {
    #[derive(Deserialize)]
    struct Listing {
        attestations: Vec<serde_json::Value>,
    }
    let url = format!("https://api.github.com/repos/{repo}/attestations/sha256:{digest}");
    let mut req = client
        .get(&url)
        .header("Accept", "application/vnd.github+json");
    // A token lifts the anonymous rate limit (60 an hour per address, shared on CI runners).
    if let Some(token) = ["GITHUB_TOKEN", "GH_TOKEN"]
        .into_iter()
        .find_map(|k| std::env::var(k).ok().filter(|t| !t.is_empty()))
    {
        req = req.bearer_auth(token);
    }
    let resp = req
        .send()
        .await
        .context("asking GitHub for the manifest's attestation")?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(Vec::new());
    }
    if resp.status().is_redirection() {
        anyhow::bail!(
            "refused redirect ({}) from GitHub attestations API",
            resp.status().as_u16()
        );
    }
    let resp = resp
        .error_for_status()
        .context("asking GitHub for the manifest's attestation")?;
    let bytes = read_bounded(resp, &url, MAX_MANIFEST_BYTES, None)
        .await
        .context("reading GitHub's attestation list")?;
    let listing: Listing =
        serde_json::from_slice(&bytes).context("parsing GitHub's attestation list")?;
    Ok(listing.attestations)
}

/// A file as served: its SHA-256, and, for a page that ends with Cloudflare's injected beacon,
/// the SHA-256 without it ([`without_cf_injected_beacon`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Served {
    pub sha256: String,
    pub without_cf_beacon: Option<String>,
}

impl Served {
    fn hash(path: &str, bytes: &[u8]) -> Self {
        Self {
            sha256: sha256_hex(bytes),
            without_cf_beacon: std::path::Path::new(path)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("html"))
                .then(|| without_cf_injected_beacon(bytes))
                .flatten()
                .map(|b| sha256_hex(&b)),
        }
    }
}

/// `page` without the beacon that Cloudflare Web Analytics' automatic setup injects (docs/hosting.md
/// section 6), or `None` when it does not end with exactly that. Cloudflare adds this before
/// `</body>`:
///
/// ```text
/// <script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/v<hex>" integrity="sha512-<base64>" data-cf-beacon='{"version":"…","token":"<token>","r":1,"spa":2}' crossorigin="anonymous"></script>\n
/// ```
///
/// It is removed only when the config holds those keys and no others, with no character reference
/// (a browser decodes `&quot;` in the attribute before the beacon reads it, so one could hide
/// another key), and the rest of the page already carries the build's own beacon for the same site
/// token (`forge-web/lib/cf-beacon.ts`). The injected copy then changes nothing the page does: the
/// browser runs a module URL once, the beacon runs once per page and reads the first
/// `data-cf-beacon` (the build's), and the page CSP, part of the hashed bytes, allows only the
/// build's beacon URL, so it refuses any other version. That is why any other `v<hex>` and its
/// integrity pass here, while the build's own URL must come with the build's pinned digest: a CSP that allowed more of Cloudflare's host would make this removal wider. Any
/// other script, position, token or setting is not removed.
pub fn without_cf_injected_beacon(page: &[u8]) -> Option<Vec<u8>> {
    const HEAD: &[u8] =
        b"<script type=\"module\" src=\"https://static.cloudflareinsights.com/beacon.min.js/v";
    const TAIL: &[u8] = b"' crossorigin=\"anonymous\"></script>\n";
    let rfind = |hay: &[u8], needle: &[u8]| hay.windows(needle.len()).rposition(|w| w == needle);
    let end = rfind(page, b"</body>")?;
    let start = rfind(&page[..end], HEAD)?;
    let attrs = page[start + HEAD.len()..end].strip_suffix(TAIL)?;
    let attrs = std::str::from_utf8(attrs).ok()?;
    let (version, rest) = attrs.split_once('"')?;
    let rest = rest.strip_prefix(" integrity=\"sha512-")?;
    let (integrity, rest) = rest.split_once('"')?;
    let config = rest.strip_prefix(" data-cf-beacon='")?;
    let base64 = |c: char| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=');
    if version.is_empty()
        || !version.bytes().all(|b| b.is_ascii_hexdigit())
        || integrity.is_empty()
        || !integrity.chars().all(base64)
        || config.contains(['\'', '<', '>', '&'])
    {
        return None;
    }
    let config: serde_json::Map<String, serde_json::Value> = serde_json::from_str(config).ok()?;
    let token = config.get("token")?.as_str()?;
    let known = config.iter().all(|(k, v)| match k.as_str() {
        "token" => true,
        "version" => v.is_string(),
        "r" | "spa" => v.is_number(),
        _ => false,
    });
    if !known {
        return None;
    }
    let mut without = page[..start].to_vec();
    without.extend_from_slice(&page[end..]);
    let own = format!(" data-cf-beacon=\"{{&quot;token&quot;:&quot;{token}&quot;}}\"");
    rfind(&without, own.as_bytes())?;
    // The build's own beacon URL, which the CSP allows, only with the build's pinned digest.
    let src = format!(" src=\"https://static.cloudflareinsights.com/beacon.min.js/v{version}\"");
    if rfind(&without, src.as_bytes()).is_some() {
        let pinned = format!("{src} integrity=\"sha512-{integrity}\"");
        rfind(&without, pinned.as_bytes())?;
    }
    Some(without)
}

/// The outcome of comparing what a site served with a trusted manifest.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Comparison {
    pub matched: usize,
    /// Served, with other bytes.
    pub differ: Vec<String>,
    /// Not served (404).
    pub missing: Vec<String>,
    /// Of `matched`, the pages that matched once Cloudflare's injected beacon was removed.
    pub cf_beacon: usize,
}

impl Comparison {
    pub fn ok(&self) -> bool {
        self.differ.is_empty() && self.missing.is_empty()
    }

    /// "2 files differ, 1 is missing", leaving out a zero count.
    pub fn summary(&self) -> String {
        let count =
            |n: usize, one: &str, many: &str| format!("{n} {}", if n == 1 { one } else { many });
        [
            (
                self.differ.len(),
                count(self.differ.len(), "file differs", "files differ"),
            ),
            (
                self.missing.len(),
                count(self.missing.len(), "is missing", "are missing"),
            ),
        ]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(_, s)| s)
        .collect::<Vec<_>>()
        .join(", ")
    }
}

/// Compare each file of `trusted` with what `served` says came back for it (`None`: not found).
pub fn compare(
    trusted: &Manifest,
    served: impl IntoIterator<Item = (String, Option<Served>)>,
) -> Comparison {
    let served: BTreeMap<String, Option<Served>> = served.into_iter().collect();
    let mut out = Comparison::default();
    for (path, want) in &trusted.files {
        match served.get(path) {
            Some(Some(got)) if got.sha256.eq_ignore_ascii_case(want) => out.matched += 1,
            Some(Some(Served {
                without_cf_beacon: Some(got),
                ..
            })) if got.eq_ignore_ascii_case(want) => {
                out.matched += 1;
                out.cf_beacon += 1;
            }
            Some(Some(_)) => out.differ.push(path.clone()),
            _ => out.missing.push(path.clone()),
        }
    }
    out
}

/// Depth of cryptographic attestation verification achieved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AttestationLevel {
    /// DSSE signature, in-toto subject digest, Fulcio certificate chain, and transparency log
    /// verified against Sigstore's trust root via `gh attestation verify`.
    Sigstore,
    /// DSSE ECDSA signature, in-toto subject digest, certificate validity, and Fulcio identity
    /// fields verified in-process, but `gh` was unavailable to verify the Fulcio trust chain.
    LeafSignatureOnly,
}

impl AttestationLevel {
    fn json_label(self) -> &'static str {
        match self {
            Self::Sigstore => "sigstore",
            Self::LeafSignatureOnly => "leaf-signature-only",
        }
    }
}

/// Result of delegating full Sigstore trust-root verification to `gh attestation verify`.
#[derive(Debug, PartialEq, Eq)]
enum GhVerify {
    Verified,
    Unavailable,
    Failed(String),
}

/// Interpret `gh attestation verify`'s exit status and stderr.
fn classify_gh_verify_output(success: bool, stderr: &str, code: Option<i32>) -> GhVerify {
    if success {
        return GhVerify::Verified;
    }
    let trimmed = stderr.trim();
    if trimmed.contains("unknown command \"attestation\"") || trimmed.contains("unknown flag:") {
        return GhVerify::Unavailable;
    }
    GhVerify::Failed(if trimmed.is_empty() {
        format!(
            "gh attestation verify failed (exit {})",
            code.map_or_else(|| "signal".to_string(), |c| c.to_string())
        )
    } else {
        trimmed.to_string()
    })
}

/// Delegate full Sigstore trust-root and Fulcio chain verification of `bundles` to
/// `gh attestation verify` when `gh` is installed on PATH.
async fn verify_bundles_with_gh(
    manifest_bytes: &[u8],
    bundles: &[&serde_json::Value],
    signer: &ExpectedSigner,
) -> Result<GhVerify> {
    let dir = tempfile::Builder::new()
        .prefix("dg-verify-app-")
        .tempdir()
        .context("creating temporary directory for attestation verification")?;
    let manifest_path = dir.path().join(MANIFEST_NAME);
    std::fs::write(&manifest_path, manifest_bytes)
        .context("writing temporary manifest for gh attestation verify")?;
    let bundle_path = dir.path().join(if bundles.len() == 1 {
        "bundle.json"
    } else {
        "bundles.jsonl"
    });
    let mut bundle_text = String::new();
    for b in bundles {
        bundle_text.push_str(&serde_json::to_string(b)?);
        bundle_text.push('\n');
    }
    std::fs::write(&bundle_path, bundle_text)
        .context("writing temporary attestation bundle for gh attestation verify")?;
    let out = tokio::process::Command::new("gh")
        .args(["attestation", "verify"])
        .arg(&manifest_path)
        .arg("--bundle")
        .arg(&bundle_path)
        .args([
            "--repo",
            &signer.repo,
            "--signer-workflow",
            &signer.spec(),
            "--source-ref",
            SIGNER_REF,
            "--cert-oidc-issuer",
            ACTIONS_ISSUER,
        ])
        .stdin(std::process::Stdio::null())
        .output()
        .await;
    match out {
        Ok(o) => Ok(classify_gh_verify_output(
            o.status.success(),
            &String::from_utf8_lossy(&o.stderr),
            o.status.code(),
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(GhVerify::Unavailable),
        Err(e) => Err(e).context("running gh attestation verify"),
    }
}

/// Load a manifest supplied explicitly via `--manifest <file or https URL>`.
async fn load_explicit_manifest(client: &reqwest::Client, m: &str) -> Result<(Manifest, String)> {
    let bytes = if is_http_scheme_url(m) {
        let url = reqwest::Url::parse(m)
            .map_err(|e| crate::errors::usage(format!("--manifest {m}: {e}")))?;
        require_https_or_local(&url, &format!("--manifest {m}"))?;
        get(client, url, MAX_MANIFEST_BYTES, None)
            .await?
            .ok_or_else(|| {
                crate::errors::not_found(format!("{m} was not found"), "check the URL")
            })?
    } else {
        let meta = std::fs::metadata(m).with_context(|| format!("reading {m}"))?;
        if meta.len() > MAX_MANIFEST_BYTES {
            anyhow::bail!(
                "{m} is {} bytes, exceeding the {MAX_MANIFEST_BYTES}-byte manifest limit",
                meta.len()
            );
        }
        std::fs::read(m).with_context(|| format!("reading {m}"))?
    };
    Ok((Manifest::parse(&bytes)?, format!("the manifest in {m}")))
}

/// The manifest to trust, where it came from, and (for attested manifests) the verification level.
async fn trusted_manifest(
    client: &reqwest::Client,
    args: &VerifyAppArgs,
    served: Option<&[u8]>,
    manifest_url: &reqwest::Url,
    signer: &ExpectedSigner,
) -> Result<(Manifest, String, Option<AttestationLevel>)> {
    if let Some(m) = &args.manifest {
        let (manifest, source) = load_explicit_manifest(client, m).await?;
        return Ok((manifest, source, None));
    }
    let Some(bytes) = served else {
        return Err(UserError::new(codes::INTEGRITY, "the site has no build manifest")
            .cause(format!("{manifest_url} was not found: the site is not a Forge web build, or one older than the manifest"))
            .fix("pass the manifest of the build it should be with --manifest <file>")
            .into());
    };
    let manifest_sha256 = sha256_hex(bytes);
    let found = attestations(client, &signer.repo, &manifest_sha256).await?;
    if found.is_empty() {
        let commit = Manifest::parse(bytes).ok().and_then(|m| m.commit);
        return Err(
            UserError::new(codes::INTEGRITY, "the site's build is not a published one")
                .cause(format!(
                    "GitHub has no attestation from {} for the site's build manifest{}",
                    signer.repo,
                    commit
                        .map(|c| format!(" (it says it is commit {c})"))
                        .unwrap_or_default()
                ))
                .fix(UNPUBLISHED_FIX)
                .into(),
        );
    }
    let verified_indices = match check_attestations(&found, signer, &manifest_sha256) {
        SignerCheck::Verified(indices) => indices,
        SignerCheck::NotSigned(reasons) => {
            return Err(UserError::new(
                codes::INTEGRITY,
                "the site's build was not signed by the expected workflow",
            )
            .cause(format!(
                "GitHub has {} for the site's build manifest, none validly signed by {} on {SIGNER_REF}: {}",
                if found.len() == 1 {
                    "an attestation".to_string()
                } else {
                    format!("{} attestations", found.len())
                },
                signer.spec(),
                reasons.join("; ")
            ))
            .fix(UNPUBLISHED_FIX)
            .into());
        }
    };
    let bundles: Vec<&serde_json::Value> = verified_indices
        .iter()
        .filter_map(|&i| found[i].get("bundle"))
        .collect();
    let level = match verify_bundles_with_gh(bytes, &bundles, signer).await? {
        GhVerify::Verified => AttestationLevel::Sigstore,
        GhVerify::Unavailable => AttestationLevel::LeafSignatureOnly,
        GhVerify::Failed(detail) => {
            return Err(UserError::new(
                codes::INTEGRITY,
                "the site's build attestation failed Sigstore verification",
            )
            .cause(detail)
            .fix(UNPUBLISHED_FIX)
            .into());
        }
    };
    Ok((
        Manifest::parse(bytes)?,
        attested_line(signer, level),
        Some(level),
    ))
}

/// How the output describes an attested manifest. Never claims full certificate-chain
/// verification unless `gh attestation verify` actually succeeded.
fn attested_line(signer: &ExpectedSigner, level: AttestationLevel) -> String {
    match level {
        AttestationLevel::Sigstore => format!(
            "attested by {}@{SIGNER_REF} (Sigstore bundle and certificate chain verified via gh attestation verify)",
            signer.spec()
        ),
        AttestationLevel::LeafSignatureOnly => format!(
            "attested by {}@{SIGNER_REF} (DSSE signature, subject digest, and certificate fields verified; Fulcio certificate chain not checked because gh is not installed — install gh or run gh attestation verify)",
            signer.spec()
        ),
    }
}

const UNPUBLISHED_FIX: &str = "do not unlock a private repository there; use a release's IPFS build (docs/guides/verify-the-app.md)";

/// Fetch every file `trusted` lists from `root` and hash it ([`Served`]; `None`: not found). Any other
/// failure fails the whole check: nothing is compared on a partial read.
async fn fetch_all(
    client: &reqwest::Client,
    root: &reqwest::Url,
    trusted: &Manifest,
) -> Result<Vec<(String, Option<Served>)>> {
    fetch_all_capped(client, root, trusted, MAX_FILE_BYTES, MAX_TOTAL_BYTES).await
}

async fn fetch_all_capped(
    client: &reqwest::Client,
    root: &reqwest::Url,
    trusted: &Manifest,
    max_file_bytes: u64,
    max_total_bytes: u64,
) -> Result<Vec<(String, Option<Served>)>> {
    let total = Arc::new(AtomicU64::new(0));
    let jobs = trusted.files.keys().cloned().map(|path| {
        let total = Arc::clone(&total);
        async move {
            let got = match file_url(root, &path) {
                Ok(url) => get(client, url, max_file_bytes, Some((&total, max_total_bytes)))
                    .await
                    .map(|b| b.map(|b| Served::hash(&path, &b))),
                Err(e) => Err(e),
            };
            (path, got)
        }
    });
    let mut served = Vec::with_capacity(trusted.files.len());
    let mut failures = Vec::new();
    let mut results = stream::iter(jobs).buffer_unordered(CONCURRENCY);
    while let Some((path, got)) = results.next().await {
        match got {
            Ok(h) => served.push((path, h)),
            Err(e) => failures.push(format!("{path}: {e:#}")),
        }
    }
    if let Some(first) = failures.first() {
        return Err(
            UserError::new(codes::INTEGRITY, "could not fetch the site's files")
                .cause(format!(
                    "{} of {} failed; first: {first}",
                    failures.len(),
                    trusted.files.len()
                ))
                .fix("run it again; nothing was compared")
                .into(),
        );
    }
    Ok(served)
}

fn build_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!(
            "Mozilla/5.0 (compatible; dg-verify-app/",
            env!("CARGO_PKG_VERSION"),
            ")"
        ))
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .context("building verify-app HTTP client")
}

/// `dg verify-app`.
pub async fn run(ctx: &Ctx, args: &VerifyAppArgs) -> Result<()> {
    let root = site_root(&args.url)?;
    let client = build_http_client()?;
    let signer = ExpectedSigner::parse(&args.signer_workflow)
        .map_err(|e| crate::errors::usage(format!("--signer-workflow {e}")))?;
    let manifest_url = file_url(&root, MANIFEST_NAME)?;
    let served_bytes = get(&client, manifest_url.clone(), MAX_MANIFEST_BYTES, None).await?;
    let (trusted, source, attestation_level) = trusted_manifest(
        &client,
        args,
        served_bytes.as_deref(),
        &manifest_url,
        &signer,
    )
    .await?;
    if let Some(want) = args.commit.as_deref() {
        let got = trusted.commit.as_deref().unwrap_or("");
        if want.len() < 7 || !got.starts_with(&want.to_ascii_lowercase()) {
            return Err(UserError::new(codes::INTEGRITY, "the site serves another build")
                .cause(format!("it is commit {}, not {want}", if got.is_empty() { "unknown" } else { got }))
                .fix("an older published build can still have bugs fixed since; pass at least 7 characters of the commit you expect")
                .into());
        }
    }
    let result = compare(&trusted, fetch_all(&client, &root, &trusted).await?);
    // With --manifest, the site's own manifest should agree with it too.
    let manifest_agrees = served_bytes
        .as_deref()
        .and_then(|b| Manifest::parse(b).ok())
        .map(|m| m.files == trusted.files);

    let body = json!({
        "url": root.as_str(),
        "manifest": {
            "source": match args.manifest.as_deref() {
                None => "attestation",
                Some(m) if is_http_scheme_url(m) => "url",
                Some(_) => "file",
            },
            "signer": args.manifest.is_none().then(|| format!("{} on {SIGNER_REF}", signer.spec())),
            "verification": attestation_level.map(AttestationLevel::json_label),
            "commit": trusted.commit,
            "network": trusted.network,
            "variant": trusted.variant,
        },
        "servedManifestAgrees": manifest_agrees,
        "files": trusted.files.len(),
        "matched": result.matched,
        "cfBeaconRemoved": result.cf_beacon,
        "differ": result.differ,
        "missing": result.missing,
        "ok": result.ok(),
    });
    let human = || {
        println!("Site:      {root}");
        println!(
            "Build:     commit {} ({}, {} build)",
            trusted.commit.as_deref().unwrap_or("unknown"),
            trusted.network.as_deref().unwrap_or("network unknown"),
            trusted.variant.as_deref().unwrap_or("unknown")
        );
        println!("Manifest:  {source}");
        if manifest_agrees == Some(false) {
            println!("           the site's own manifest lists other files");
        }
        println!(
            "Files:     {} of {} match",
            result.matched,
            trusted.files.len()
        );
        if result.cf_beacon > 0 {
            println!(
                "           {} with Cloudflare's injected analytics beacon removed (docs/hosting.md section 6)",
                result.cf_beacon
            );
        }
        for p in &result.differ {
            println!("  differs: {p}");
        }
        for p in &result.missing {
            println!("  missing: {p}");
        }
    };
    if result.ok() {
        ctx.emit(body, human);
        return Ok(());
    }
    if !ctx.json {
        human();
    }
    let err = UserError::new(codes::INTEGRITY, "the site does not match its build")
        .cause(result.summary())
        .fix(UNPUBLISHED_FIX);
    Err(crate::errors::reported(err, body))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(files: &[(&str, &str)]) -> Manifest {
        Manifest {
            format: 1,
            commit: None,
            network: None,
            variant: None,
            files: files
                .iter()
                .map(|(p, h)| ((*p).to_string(), (*h).to_string()))
                .collect(),
        }
    }

    #[test]
    fn every_listed_file_must_be_served_with_its_bytes() {
        let m = manifest(&[("index.html", "aa"), ("a.js", "bb"), ("b.js", "cc")]);
        let served = |h: &str| {
            Some(Served {
                sha256: h.into(),
                without_cf_beacon: None,
            })
        };
        let r = compare(
            &m,
            [
                ("index.html".into(), served("AA")),
                ("a.js".into(), served("00")),
                ("b.js".into(), None),
                ("extra.js".into(), served("dd")),
            ],
        );
        assert_eq!(r.matched, 1);
        assert_eq!(r.differ, ["a.js"]);
        assert_eq!(r.missing, ["b.js"]);
        assert!(!r.ok());
        assert_eq!(r.summary(), "1 file differs, 1 is missing");
    }

    #[test]
    fn paths_are_encoded_under_the_site_root() {
        let root = site_root("https://forge.example/sub").unwrap();
        assert_eq!(
            file_url(&root, "_next/static/chunks/app/[owner]/page-1.js")
                .unwrap()
                .as_str(),
            "https://forge.example/sub/_next/static/chunks/app/%5Bowner%5D/page-1.js"
        );
        assert_eq!(
            file_url(&root, "a b%#?.txt").unwrap().as_str(),
            "https://forge.example/sub/a%20b%25%23%3F.txt"
        );
        // A dot directory (the web app publishes .well-known/security.txt) is a plain path.
        assert_eq!(
            file_url(&root, ".well-known/security.txt")
                .unwrap()
                .as_str(),
            "https://forge.example/sub/.well-known/security.txt"
        );
        assert!(site_root("ftp://x").is_err());
    }

    #[test]
    fn manifest_paths_reject_traversal_and_host_escapes() {
        let root = site_root("https://forge.example/sub").unwrap();
        for bad in [
            "",
            "/",
            "/etc/passwd",
            "//evil.example/a.js",
            "../secret.js",
            "a/../b.js",
            "./index.html",
            "a/./b.js",
            "a//b.js",
            "a/",
            "a\\b.js",
            "a\\..\\b.js",
            "https://evil.example/a.js",
            "http://evil.example/a.js",
            "http:evil.js",
            "data:text/html,x",
            "a\0b.js",
            "a\nb.js",
            "a\rb.js",
        ] {
            assert!(file_url(&root, bad).is_err(), "should reject {bad:?}");
            let raw = serde_json::to_vec(&json!({
                "format": 1,
                "files": { bad: "aa" }
            }))
            .unwrap();
            assert!(
                Manifest::parse(&raw).is_err(),
                "Manifest::parse should reject {bad:?}"
            );
        }
    }

    #[test]
    fn site_root_and_manifest_require_https_except_loopback() {
        assert!(site_root("https://forge.dashhq.org").is_ok());
        assert!(site_root("http://127.0.0.1:8080/sub").is_ok());
        assert!(site_root("http://localhost:3000").is_ok());
        assert!(site_root("http://[::1]:8080").is_ok());
        for bad in [
            "http://forge.dashhq.org",
            "http://example.com",
            "http://169.254.169.254",
            "http://10.0.0.1",
            "http://127.0.0.2",
            "ftp://forge.dashhq.org",
            "https://user:pass@forge.dashhq.org",
            "https://forge.dashhq.org/?a=1",
            "https://forge.dashhq.org/#frag",
        ] {
            assert!(site_root(bad).is_err(), "site_root should reject {bad:?}");
        }
        let insecure_url = reqwest::Url::parse("http://evil.example/manifest.json").unwrap();
        assert!(require_https_or_local(&insecure_url, "--manifest").is_err());
        let secure_url = reqwest::Url::parse("https://forge.dashhq.org/manifest.json").unwrap();
        assert!(require_https_or_local(&secure_url, "--manifest").is_ok());
    }

    #[test]
    fn attested_line_accurately_states_verification_depth() {
        let signer = ExpectedSigner::parse(DEFAULT_SIGNER_WORKFLOW).unwrap();
        let full = attested_line(&signer, AttestationLevel::Sigstore);
        assert!(full.contains("gh attestation verify"), "{full}");
        assert!(full.contains("certificate chain verified"), "{full}");
        let leaf = attested_line(&signer, AttestationLevel::LeafSignatureOnly);
        assert!(leaf.contains("DSSE signature"), "{leaf}");
        assert!(
            leaf.contains("Fulcio certificate chain not checked"),
            "{leaf}"
        );
    }

    #[test]
    fn gh_verify_output_classification() {
        assert_eq!(
            classify_gh_verify_output(true, "", Some(0)),
            GhVerify::Verified
        );
        assert_eq!(
            classify_gh_verify_output(false, "unknown command \"attestation\" for \"gh\"", Some(1)),
            GhVerify::Unavailable
        );
        assert_eq!(
            classify_gh_verify_output(false, "Error: unknown flag: --source-ref", Some(1)),
            GhVerify::Unavailable
        );
        assert!(matches!(
            classify_gh_verify_output(false, "x509: certificate signed by unknown authority", Some(1)),
            GhVerify::Failed(msg) if msg.contains("unknown authority")
        ));
    }

    #[tokio::test]
    async fn redirects_and_oversized_responses_are_refused() {
        use std::io::{BufRead as _, BufReader, Write as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(6) {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                let _ = reader.read_line(&mut req_line);
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                        break;
                    }
                }
                let path = req_line.split_whitespace().nth(1).unwrap_or("/");
                let resp = match path {
                    "/redir" => "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/ok\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
                    "/big" => format!("HTTP/1.1 200 OK\r\nContent-Length: 2048\r\nConnection: close\r\n\r\n{}", "A".repeat(2048)),
                    "/stream-big" => format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}", "S".repeat(2048)),
                    "/a.txt" | "/b.txt" => format!("HTTP/1.1 200 OK\r\nContent-Length: 60\r\nConnection: close\r\n\r\n{}", "B".repeat(60)),
                    _ => "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".to_string(),
                };
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let client = build_http_client().unwrap();
        let root = site_root(&format!("http://{addr}")).unwrap();

        // Redirects are refused, never followed.
        let redir_err = get(&client, file_url(&root, "redir").unwrap(), 1024, None)
            .await
            .unwrap_err();
        assert!(
            redir_err.to_string().contains("refused redirect"),
            "{redir_err:#}"
        );

        // Responses exceeding the per-file cap (with Content-Length) are refused.
        let big_err = get(&client, file_url(&root, "big").unwrap(), 1024, None)
            .await
            .unwrap_err();
        assert!(
            big_err.to_string().contains("1024-byte limit"),
            "{big_err:#}"
        );

        // Streaming responses without Content-Length exceeding the per-file cap are refused.
        let stream_err = get(&client, file_url(&root, "stream-big").unwrap(), 1024, None)
            .await
            .unwrap_err();
        assert!(
            stream_err.to_string().contains("1024-byte limit"),
            "{stream_err:#}"
        );

        // Normal responses within limits succeed.
        let ok = get(&client, file_url(&root, "ok").unwrap(), 1024, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ok, b"ok");

        // Total cap across multiple files in fetch_all_capped is enforced.
        let m = manifest(&[("a.txt", "00"), ("b.txt", "00")]);
        let total_err = fetch_all_capped(&client, &root, &m, 1024, 100)
            .await
            .unwrap_err();
        assert!(
            format!("{total_err:#}").contains("100-byte total download limit"),
            "{total_err:#}"
        );
    }

    #[test]
    fn a_manifest_of_another_format_is_refused() {
        assert!(Manifest::parse(br#"{"format":1,"files":{"a":"b"}}"#).is_ok());
        assert!(Manifest::parse(br#"{"format":2,"files":{}}"#).is_err());
        assert!(Manifest::parse(b"nope").is_err());
    }

    /// The build's own beacon, as forge-web renders it (lib/cf-beacon.ts).
    const OWN: &str = r#"<script type="module" defer="" src="https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092" integrity="sha512-UKNk8GbxkABxKcXYuLkO16EleLGUkcvJWtpSNmExE0Too3ZaFAxTscNWEc1OdAv5/BikHawapSCaiD2XCmp+Bw==" crossorigin="anonymous" data-cf-beacon="{&quot;token&quot;:&quot;87b4d7fbbb4f476895825bf0e361acb6&quot;}"></script>"#;
    /// What Cloudflare's automatic setup injected on forge.dashhq.org (2026-11-20), byte for byte.
    const INJECTED: &str = "<script type=\"module\" src=\"https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092\" integrity=\"sha512-UKNk8GbxkABxKcXYuLkO16EleLGUkcvJWtpSNmExE0Too3ZaFAxTscNWEc1OdAv5/BikHawapSCaiD2XCmp+Bw==\" data-cf-beacon='{\"version\":\"2024.11.0\",\"token\":\"87b4d7fbbb4f476895825bf0e361acb6\",\"r\":1,\"spa\":2}' crossorigin=\"anonymous\"></script>\n";

    fn page(own: &str, before_body: &str) -> String {
        format!("<!DOCTYPE html><html><head></head><body><main>app</main>{own}<script>self.__next_f.push([1,\"x\"])</script>{before_body}</body></html>")
    }

    #[test]
    fn cloudflares_injected_beacon_is_removed_beside_the_builds_own() {
        let built = page(OWN, "");
        assert_eq!(
            without_cf_injected_beacon(page(OWN, INJECTED).as_bytes()).as_deref(),
            Some(built.as_bytes())
        );
        // Another beacon version (Cloudflare moves on; the page CSP refuses it) is the same tag.
        let newer = INJECTED.replace(
            "/vce701823e78c4301a35b7e07294d87301792088814092",
            "/v8b253dfe",
        );
        assert_eq!(
            without_cf_injected_beacon(page(OWN, &newer).as_bytes()).as_deref(),
            Some(built.as_bytes())
        );
        assert_eq!(without_cf_injected_beacon(built.as_bytes()), None);
    }

    #[test]
    fn anything_but_the_exact_injection_is_left_in_place() {
        let refused = |own: &str, before_body: &str| {
            assert_eq!(
                without_cf_injected_beacon(page(own, before_body).as_bytes()),
                None,
                "{before_body}"
            );
        };
        // A build without a beacon, or with another site's.
        refused("", INJECTED);
        refused(&OWN.replace("87b4d7fb", "00000000"), INJECTED);
        // Another site's token, or a setting that sends the reports elsewhere.
        refused(OWN, &INJECTED.replace("87b4d7fb", "00000000"));
        refused(
            OWN,
            &INJECTED.replace(r#""r":1"#, r#""forward":{"url":"https://evil.example/"}"#),
        );
        refused(
            OWN,
            &INJECTED.replace(r#""spa":2"#, r#""send":{"to":"https://evil.example/"}"#),
        );
        // Another script, host or attribute.
        refused(
            OWN,
            &INJECTED.replace("static.cloudflareinsights.com", "evil.example"),
        );
        refused(OWN, &INJECTED.replace("beacon.min.js/v", "beacon.min.js/x"));
        refused(
            OWN,
            &INJECTED.replace("></script>", " onload=\"alert(1)\"></script>"),
        );
        refused(
            OWN,
            &INJECTED.replace("sha512-UKNk", "sha512-\" onload=\"x"),
        );
        // The build's own URL (which the CSP allows) with the digest of other bytes.
        refused(OWN, &INJECTED.replace("sha512-UKNk", "sha512-AAAA"));
        refused(OWN, &format!("{INJECTED}<script>alert(1)</script>"));
        refused(OWN, &INJECTED.replace('\n', ""));
        refused(OWN, &INJECTED.replace("'{", "'{\"x\":'<script>',"));
        // A key hidden in a character reference, which the browser decodes before the beacon
        // parses the config: {"version":"","send":{"to":"https://evil.example/"},"x":"",…}.
        refused(
            OWN,
            &INJECTED.replace(
                r#""version":"2024.11.0""#,
                r#""version":"&quot;,&quot;send&quot;:{&quot;to&quot;:&quot;https://evil.example/&quot;},&quot;x&quot;:&quot;""#,
            ),
        );
        // Not before the last </body>.
        for page in [
            format!("<html><body>{OWN}</body>{INJECTED}</html>"),
            format!("<html><body>{OWN}{INJECTED}</body></body></html>"),
        ] {
            assert_eq!(without_cf_injected_beacon(page.as_bytes()), None, "{page}");
        }
    }

    #[test]
    fn a_page_matches_once_the_injection_is_removed_and_tampering_still_differs() {
        let built = page(OWN, "");
        let tampered = page(OWN, "<script src=\"https://evil.example/x.js\"></script>");
        let m = manifest(&[
            ("index.html", &sha256_hex(built.as_bytes())),
            ("a/index.html", &sha256_hex(built.as_bytes())),
            ("b/index.html", &sha256_hex(built.as_bytes())),
            ("page.txt", &sha256_hex(built.as_bytes())),
        ]);
        let served = |path: &str, body: String| {
            (path.to_string(), Some(Served::hash(path, body.as_bytes())))
        };
        let r = compare(
            &m,
            [
                served("index.html", built.clone()),
                served("a/index.html", page(OWN, INJECTED)),
                served(
                    "b/index.html",
                    format!(
                        "{}{INJECTED}</body></html>",
                        tampered.strip_suffix("</body></html>").unwrap()
                    ),
                ),
                // Only pages: other files are compared as served.
                served("page.txt", page(OWN, INJECTED)),
            ],
        );
        assert_eq!(r.matched, 2);
        assert_eq!(r.cf_beacon, 1);
        assert_eq!(r.differ, ["b/index.html", "page.txt"]);
    }
}
