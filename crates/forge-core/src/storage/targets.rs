//! The push-side storage seam: [`StorageTarget`], the verified external target, and the
//! N-of-M [`replicate`] engine.
//!
//! The push path only ever talks to `&dyn StorageTarget`. The external kinds (S3, kubo,
//! pinning services) are implemented here over [`PackBackend`]s; the Platform `chunk` tier
//! is implemented next to the contract model (`crate::repo::PlatformChunkTarget`), so a
//! new contract generation replaces that one type and leaves this engine and the helper
//! untouched.
//!
//! **Ordering guarantee.** [`replicate`] returns `Ok` only when at least `required` targets
//! have stored AND verified the bytes. The caller writes the `packManifest`, and only then
//! the refs, after that `Ok` — so a ref never points at history fewer than N targets hold.

use std::fmt;

use crate::backends::cid::cid_v1_raw_leaves;
use crate::backends::{sha256, ByteRange, PackBackend, PackMeta, Uri};
use crate::error::{Error, Result};
use crate::user_error::one_line;

/// Packs up to this size are verified by a full re-download + SHA-256. Larger ones by a
/// size check plus byte-exact comparison of the head and tail windows (the store already
/// checked the full body hash on upload: S3 via `x-amz-content-sha256`, IPFS via the CID).
pub const FULL_VERIFY_MAX: u64 = 16 * 1024 * 1024;

/// Window compared at each end of a large upload.
const EDGE_WINDOW: u64 = 64 * 1024;

/// One confirmed copy of an artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Replica {
    /// The profile name that stored it.
    pub target: String,
    /// The URIs the manifest records for it (public read URLs first).
    pub uris: Vec<Uri>,
    /// Whether this copy is on-chain `chunk` documents.
    pub platform: bool,
}

/// What a manifest's `uris` field can hold: a typed array of at most `max_items` strings of
/// at most `max_item_len` bytes each.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UriBudget {
    /// The item-count limit.
    pub max_items: usize,
    /// The per-item length limit.
    pub max_item_len: usize,
}

impl UriBudget {
    /// A typed string array.
    pub const fn array(max_items: usize, max_item_len: usize) -> Self {
        Self {
            max_items,
            max_item_len,
        }
    }

    /// Whether `uris` fits.
    pub fn fits(&self, uris: &[String]) -> bool {
        uris.len() <= self.max_items
            && uris
                .iter()
                .all(|u| !u.is_empty() && u.len() <= self.max_item_len)
    }
}

/// A target that did not confirm, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetFailure {
    /// The profile name.
    pub target: String,
    /// The error, one line.
    pub reason: String,
}

/// A successful replication (≥ N confirmed).
#[derive(Debug, Clone, Default)]
pub struct Replication {
    /// Confirmed copies, in policy order.
    pub replicas: Vec<Replica>,
    /// Targets that failed (fewer than would have broken the policy).
    pub failures: Vec<TargetFailure>,
}

impl Replication {
    /// Whether any external (off-chain) copy was confirmed.
    pub fn has_external(&self) -> bool {
        self.replicas.iter().any(|r| !r.platform)
    }

    /// Whether the on-chain copy was confirmed.
    pub fn has_platform(&self) -> bool {
        self.replicas.iter().any(|r| r.platform)
    }

    /// Every recorded URI, de-duplicated: the on-chain `platform://` locator FIRST when a
    /// Platform copy exists (released helpers read `uris[0]` of a `storage = 0` manifest as
    /// the chunk locator), then public http(s) URLs (what browsers and credential-less
    /// readers use), then the rest (`ipfs://`, `s3://`), each group in policy order.
    pub fn uris(&self) -> Vec<String> {
        let mut groups: [Vec<String>; 3] = Default::default();
        for r in &self.replicas {
            for u in &r.uris {
                let g = match u.scheme() {
                    Some(crate::backends::PLATFORM_SCHEME) => 0,
                    Some("https" | "http") => 1,
                    _ => 2,
                };
                if !groups[g].contains(&u.0) {
                    groups[g].push(u.0.clone());
                }
            }
        }
        groups.concat()
    }

    /// The URI list for a manifest's `uris`, trimmed to fit `budget`: the `s3://` locators
    /// of copies that also have a public URL are dropped first (readers without that
    /// profile cannot use them, and the public URL still records the copy), then an error —
    /// never a silently truncated or empty list, and never one that loses a confirmed copy
    /// (a private bucket's locator is its only record).
    pub fn manifest_uris(&self, budget: UriBudget) -> Result<Vec<String>> {
        let fits = |v: &Vec<String>| budget.fits(v);
        let mut uris = self.uris();
        if uris.is_empty() {
            return Err(Error::Config(
                "no confirmed copy recorded any URI; refusing to write a manifest nothing can read"
                    .into(),
            ));
        }
        if fits(&uris) {
            return Ok(uris);
        }
        let redundant: Vec<&str> = self
            .replicas
            .iter()
            .filter(|r| r.uris.iter().any(|u| !u.0.starts_with("s3://")))
            .flat_map(|r| r.uris.iter().map(|u| u.0.as_str()))
            .filter(|u| u.starts_with("s3://"))
            .collect();
        uris.retain(|u| !redundant.contains(&u.as_str()));
        if fits(&uris) && !uris.is_empty() {
            return Ok(uris);
        }
        Err(Error::Config(
            "the confirmed copies' URIs do not fit the manifest's uris field; use shorter \
             public URLs or fewer targets"
                .into(),
        ))
    }
}

/// Fewer than N targets confirmed.
#[derive(Debug, Clone)]
pub struct ReplicationError {
    /// Copies that DID confirm (a fallback can build on them).
    pub confirmed: Vec<Replica>,
    /// Confirmations the policy requires.
    pub required: usize,
    /// Targets that failed, with reasons.
    pub failures: Vec<TargetFailure>,
    /// Targets not attempted because the policy could no longer be met (Platform chunks
    /// are skipped rather than paid for when the result would be discarded anyway).
    pub skipped: Vec<String>,
}

impl fmt::Display for ReplicationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "storage policy not met: {} of {} required target(s) confirmed",
            self.confirmed.len(),
            self.required
        )?;
        for fail in &self.failures {
            write!(f, "; {}: {}", fail.target, fail.reason)?;
        }
        if !self.skipped.is_empty() {
            write!(
                f,
                "; skipped (would not change the outcome): {}",
                self.skipped.join(", ")
            )?;
        }
        Ok(())
    }
}

impl std::error::Error for ReplicationError {}

/// Where a push writes an artifact.
#[async_trait::async_trait]
pub trait StorageTarget: Send + Sync {
    /// The profile name (`r2-main`, `kubo`, `platform`).
    fn name(&self) -> &str;

    /// Whether this is the on-chain `chunk` tier (paid in credits; attempted last).
    fn is_platform(&self) -> bool;

    /// Store `bytes` and verify the store holds exactly them, returning the URIs to record.
    /// Must be idempotent for identical bytes (a re-push).
    async fn store(&self, bytes: &[u8], meta: &PackMeta) -> Result<Vec<Uri>>;
}

/// How one target's store went, reported by [`Observed`] as soon as it finishes.
pub struct StoreOutcome<'a> {
    /// The target's profile name.
    pub target: &'a str,
    /// Whether it is the on-chain tier.
    pub platform: bool,
    /// Wall time of the store (upload + verification).
    pub elapsed: std::time::Duration,
    /// The recorded URIs, or the failure.
    pub result: std::result::Result<&'a [Uri], &'a Error>,
}

/// A [`StorageTarget`] that reports each store's outcome the moment it completes, so a
/// caller can print one progress line per target while the others are still uploading.
pub struct Observed<'a> {
    inner: &'a dyn StorageTarget,
    on_done: &'a (dyn Fn(&StoreOutcome<'_>) + Send + Sync),
}

impl<'a> Observed<'a> {
    /// Wrap `inner`, calling `on_done` after every `store`.
    pub fn new(
        inner: &'a dyn StorageTarget,
        on_done: &'a (dyn Fn(&StoreOutcome<'_>) + Send + Sync),
    ) -> Self {
        Self { inner, on_done }
    }
}

#[async_trait::async_trait]
impl StorageTarget for Observed<'_> {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn is_platform(&self) -> bool {
        self.inner.is_platform()
    }

    async fn store(&self, bytes: &[u8], meta: &PackMeta) -> Result<Vec<Uri>> {
        let started = std::time::Instant::now();
        let res = self.inner.store(bytes, meta).await;
        (self.on_done)(&StoreOutcome {
            target: self.inner.name(),
            platform: self.inner.is_platform(),
            elapsed: started.elapsed(),
            result: res.as_deref(),
        });
        res
    }
}

/// Store `bytes` on `targets`, requiring `required` verified confirmations.
///
/// External targets run in parallel. Platform targets run afterwards, and only if the
/// policy can still be met with them — so a push whose external copies failed does not
/// pay for chunk documents it is about to throw away. Returns [`ReplicationError`] (as
/// [`Error::Io`] carrying its message) when fewer than `required` confirm.
pub async fn replicate(
    targets: &[&dyn StorageTarget],
    bytes: &[u8],
    meta: &PackMeta,
    required: usize,
) -> std::result::Result<Replication, ReplicationError> {
    if required == 0 || targets.is_empty() {
        // A zero requirement would "succeed" with no copy at all.
        return Err(ReplicationError {
            confirmed: Vec::new(),
            required: required.max(1),
            failures: vec![TargetFailure {
                target: "policy".into(),
                reason: "at least one target and one required confirmation are needed".into(),
            }],
            skipped: Vec::new(),
        });
    }
    let (external, platform): (Vec<&dyn StorageTarget>, Vec<&dyn StorageTarget>) =
        targets.iter().copied().partition(|t| !t.is_platform());

    let results = futures::future::join_all(
        external
            .iter()
            .map(|t| async move { (*t, t.store(bytes, meta).await) }),
    )
    .await;

    let mut replicas = Vec::new();
    let mut failures = Vec::new();
    for (t, res) in results {
        match res {
            Ok(uris) => replicas.push(Replica {
                target: t.name().to_string(),
                uris,
                platform: false,
            }),
            Err(e) => failures.push(TargetFailure {
                target: t.name().to_string(),
                reason: one_line(&e.to_string()),
            }),
        }
    }

    let mut skipped = Vec::new();
    for (i, t) in platform.iter().enumerate() {
        let still_possible = replicas.len() + (platform.len() - i) >= required;
        if !still_possible {
            skipped.extend(platform[i..].iter().map(|t| t.name().to_string()));
            break;
        }
        match t.store(bytes, meta).await {
            Ok(uris) => replicas.push(Replica {
                target: t.name().to_string(),
                uris,
                platform: true,
            }),
            Err(e) => failures.push(TargetFailure {
                target: t.name().to_string(),
                reason: one_line(&e.to_string()),
            }),
        }
    }

    if replicas.len() >= required {
        Ok(Replication { replicas, failures })
    } else {
        Err(ReplicationError {
            confirmed: replicas,
            required,
            failures,
            skipped,
        })
    }
}

/// An external (S3 / IPFS) target: `put` through its backend, then re-read and verify.
pub struct ExternalTarget {
    name: String,
    backend: Box<dyn PackBackend>,
    /// A public https gateway to record next to `ipfs://` (IPFS profiles only).
    public_gateway: Option<String>,
    /// Whether the store can be re-read (an IPFS profile with no gateway cannot; its
    /// verification is the CID re-derivation + pin check inside the backend).
    reread: bool,
}

impl ExternalTarget {
    /// Wrap `backend` as the target `name`.
    pub fn new(
        name: impl Into<String>,
        backend: Box<dyn PackBackend>,
        public_gateway: Option<String>,
        reread: bool,
    ) -> Self {
        Self {
            name: name.into(),
            backend,
            public_gateway: public_gateway.map(|g| g.trim_end_matches('/').to_string()),
            reread,
        }
    }

    /// Build from a profile (resolving its secrets). Errors for the Platform kind.
    ///
    /// Note: `client` is forwarded to [`super::Profile::build_backend`] for API compatibility and
    /// ignored; each backend constructs its own no-redirect credentialed client and egress-checked
    /// read client.
    pub fn from_profile(
        name: &str,
        profile: &super::Profile,
        client: &reqwest::Client,
    ) -> Result<Self> {
        let backend = profile.build_backend(client)?.ok_or_else(|| {
            Error::Config(format!(
                "profile {name:?} is Platform storage, not external"
            ))
        })?;
        Ok(Self::new(
            name,
            backend,
            profile.public_gateway().map(str::to_string),
            profile.can_reread(),
        ))
    }

    /// Build from an [`crate::user_sync::Origin::Shared`] profile supplied by a repository owner:
    /// enforces public HTTPS URLs on every endpoint and routes every request through
    /// [`super::egress::shared_backend_client`] (`PublicOnlyResolver`, no redirects, no proxy).
    pub fn from_shared_profile(name: &str, profile: &super::Profile) -> Result<Self> {
        let backend = profile.build_shared_backend()?.ok_or_else(|| {
            Error::Config(format!(
                "profile {name:?} is Platform storage, not external"
            ))
        })?;
        Ok(Self::new(
            name,
            backend,
            profile.public_gateway().map(str::to_string),
            profile.can_reread(),
        ))
    }

    /// Re-read what was stored at `uri` and check it is exactly `bytes`.
    async fn verify(&self, uri: &Uri, bytes: &[u8], meta: &PackMeta) -> Result<()> {
        let size = bytes.len() as u64;
        if size <= FULL_VERIFY_MAX {
            let got = self.backend.get_capped(uri, size).await?;
            if hex::encode(sha256(&got)) != meta.pack_hash {
                return Err(Error::Io(format!(
                    "re-read of {uri} returned {} bytes that do not hash to the pack — the \
                     store (or a cache in front of it) is serving different content",
                    got.len()
                )));
            }
            return Ok(());
        }
        let health = self.backend.probe(uri).await?;
        if !health.ok || health.size.is_some_and(|s| s != size) {
            return Err(Error::Io(format!(
                "re-read of {uri}: object missing or wrong size ({:?} != {size})",
                health.size
            )));
        }
        for (start, end) in [
            (0, EDGE_WINDOW.min(size)),
            (size.saturating_sub(EDGE_WINDOW), size),
        ] {
            let range = ByteRange::new(start, end)?;
            let got = self.backend.get(uri, Some(range)).await?;
            let want =
                &bytes[usize::try_from(start).unwrap_or(0)..usize::try_from(end).unwrap_or(0)];
            if got != want {
                return Err(Error::Io(format!(
                    "re-read of {uri} bytes {start}..{end} differ from the pack"
                )));
            }
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl StorageTarget for ExternalTarget {
    fn name(&self) -> &str {
        &self.name
    }

    fn is_platform(&self) -> bool {
        false
    }

    async fn store(&self, bytes: &[u8], meta: &PackMeta) -> Result<Vec<Uri>> {
        let mut uris = self.backend.put(bytes, meta).await?;
        if uris.is_empty() {
            return Err(Error::Io(format!(
                "{} returned no URI for the upload",
                self.name
            )));
        }
        // Verify through the backend's own read path: the `ipfs://` CID through the node's
        // own gateway (a fresh CID on a public gateway can take minutes to appear), else the
        // first recorded URI (the S3 public URL, or its s3:// locator).
        let check = uris
            .iter()
            .find(|u| u.scheme() == Some("ipfs"))
            .unwrap_or(&uris[0])
            .clone();
        // IPFS: also record the public gateway URL (what browsers fetch).
        if let (Some(gw), Some(first)) = (&self.public_gateway, uris.first().cloned()) {
            if first.scheme() == Some("ipfs") {
                let cid = crate::backends::IpfsBackend::cid_of(&first)?;
                uris.insert(0, Uri(format!("{gw}/ipfs/{cid}")));
            }
        }
        if self.reread {
            if let Err(first) = self.verify(&check, bytes, meta).await {
                // A same-size but corrupt object at a content-addressed key would otherwise
                // fail every push forever: re-upload once, unconditionally, and re-check.
                tracing::warn!(target = %self.name, error = %first, "stored copy failed verification; re-uploading once");
                self.backend.reput(bytes, meta).await?;
                self.verify(&check, bytes, meta).await.map_err(|second| {
                    Error::Io(format!(
                        "{second} (also after a re-upload; first attempt: {first})"
                    ))
                })?;
            }
        } else if let Some(u) = uris.iter().find(|u| u.scheme() == Some("ipfs")) {
            // No gateway to re-read through: the backend already matched kubo's CID to a
            // local derivation and confirmed the pin. Re-check the CID here so this path
            // never records a URI that was not derived from these bytes.
            let cid = crate::backends::IpfsBackend::cid_of(u)?;
            if cid != cid_v1_raw_leaves(bytes) {
                return Err(Error::Io(format!(
                    "{}: CID {cid} does not match the bytes",
                    self.name
                )));
            }
        }
        Ok(uris)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A scripted target for policy tests.
    pub(crate) struct FakeTarget {
        pub name: String,
        pub platform: bool,
        pub fail: bool,
        pub calls: AtomicUsize,
    }

    impl FakeTarget {
        pub(crate) fn new(name: &str, platform: bool, fail: bool) -> Self {
            Self {
                name: name.into(),
                platform,
                fail,
                calls: AtomicUsize::new(0),
            }
        }
    }

    #[async_trait::async_trait]
    impl StorageTarget for FakeTarget {
        fn name(&self) -> &str {
            &self.name
        }
        fn is_platform(&self) -> bool {
            self.platform
        }
        async fn store(&self, _bytes: &[u8], meta: &PackMeta) -> Result<Vec<Uri>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.fail {
                Err(Error::Io(format!("{} is down\n(detail)", self.name)))
            } else if self.platform {
                Ok(vec![Uri(format!("platform://c/{}", meta.pack_hash))])
            } else {
                Ok(vec![
                    Uri(format!("https://{}.example/{}", self.name, meta.pack_hash)),
                    Uri(format!("s3://{}/{}", self.name, meta.pack_hash)),
                ])
            }
        }
    }

    fn meta() -> PackMeta {
        PackMeta::for_bytes(b"pack")
    }

    #[tokio::test]
    async fn zero_required_or_no_targets_is_an_error() {
        let a = FakeTarget::new("a", false, false);
        assert!(replicate(&[&a], b"pack", &meta(), 0).await.is_err());
        assert!(replicate(&[], b"pack", &meta(), 1).await.is_err());
        assert_eq!(a.calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn manifest_uris_refuse_an_empty_list() {
        let rep = Replication {
            replicas: vec![Replica {
                target: "a".into(),
                uris: vec![],
                platform: false,
            }],
            failures: vec![],
        };
        assert!(rep.manifest_uris(UriBudget::array(8, 300)).is_err());
    }

    #[tokio::test]
    async fn platform_locator_is_recorded_first() {
        let a = FakeTarget::new("a", false, false);
        let chain = FakeTarget::new("platform", true, false);
        let rep = replicate(&[&a, &chain], b"pack", &meta(), 2).await.unwrap();
        let uris = rep.uris();
        assert!(uris[0].starts_with("platform://"), "{uris:?}");
        assert!(uris[1].starts_with("https://"), "{uris:?}");
    }

    #[tokio::test]
    async fn all_targets_confirm() {
        let a = FakeTarget::new("a", false, false);
        let b = FakeTarget::new("b", false, false);
        let rep = replicate(&[&a, &b], b"pack", &meta(), 2).await.unwrap();
        assert_eq!(rep.replicas.len(), 2);
        assert!(rep.has_external() && !rep.has_platform());
        let uris = rep.uris();
        assert!(uris[0].starts_with("https://a.example"));
        assert!(
            uris[1].starts_with("https://b.example"),
            "public URLs first"
        );
        assert!(uris[2].starts_with("s3://"));
    }

    #[tokio::test]
    async fn n_not_met_fails_with_every_reason() {
        let a = FakeTarget::new("a", false, false);
        let b = FakeTarget::new("b", false, true);
        let err = replicate(&[&a, &b], b"pack", &meta(), 2).await.unwrap_err();
        assert_eq!(err.confirmed.len(), 1);
        assert_eq!(err.confirmed[0].target, "a");
        assert_eq!(err.failures[0].target, "b");
        let msg = err.to_string();
        assert!(msg.contains("1 of 2"), "{msg}");
        assert!(
            msg.contains("b is down (detail)") && !msg.contains('\n'),
            "one line: {msg}"
        );
    }

    #[tokio::test]
    async fn n_of_m_tolerates_a_failure() {
        let a = FakeTarget::new("a", false, true);
        let b = FakeTarget::new("b", false, false);
        let rep = replicate(&[&a, &b], b"pack", &meta(), 1).await.unwrap();
        assert_eq!(rep.replicas.len(), 1);
        assert_eq!(rep.failures.len(), 1);
    }

    #[tokio::test]
    async fn platform_is_not_paid_for_when_the_policy_is_already_lost() {
        let a = FakeTarget::new("a", false, true);
        let b = FakeTarget::new("b", false, true);
        let chain = FakeTarget::new("platform", true, false);
        let err = replicate(&[&chain, &a, &b], b"pack", &meta(), 2)
            .await
            .unwrap_err();
        assert_eq!(chain.calls.load(Ordering::SeqCst), 0, "no chunk writes");
        assert_eq!(err.skipped, vec!["platform".to_string()]);
    }

    #[tokio::test]
    async fn platform_counts_toward_n_and_runs_after_externals() {
        let a = FakeTarget::new("a", false, false);
        let chain = FakeTarget::new("platform", true, false);
        let rep = replicate(&[&chain, &a], b"pack", &meta(), 2).await.unwrap();
        assert_eq!(rep.replicas[0].target, "a");
        assert_eq!(rep.replicas[1].target, "platform");
        assert!(rep.has_platform() && rep.has_external());
    }

    #[test]
    fn manifest_uris_drop_private_locators_first() {
        let rep = Replication {
            replicas: vec![Replica {
                target: "a".into(),
                uris: vec![
                    Uri(format!("https://h/{}", "x".repeat(40))),
                    Uri(format!("s3://b/{}", "y".repeat(40))),
                ],
                platform: false,
            }],
            failures: vec![],
        };
        // A typed array bounded per item and in count.
        assert_eq!(
            rep.manifest_uris(UriBudget::array(8, 300)).unwrap().len(),
            2
        );
        let trimmed = rep.manifest_uris(UriBudget::array(1, 300)).unwrap();
        assert!(trimmed[0].starts_with("https://"));
        assert!(rep.manifest_uris(UriBudget::array(8, 10)).is_err());
    }

    /// A private bucket's `s3://` locator is its only recorded copy: trimming it would
    /// record fewer copies than confirmed, so the manifest is refused instead.
    #[test]
    fn a_private_buckets_only_locator_is_never_trimmed() {
        let replica = |t: &str, uris: &[&str]| Replica {
            target: t.into(),
            uris: uris.iter().map(|u| Uri((*u).to_string())).collect(),
            platform: false,
        };
        let rep = Replication {
            replicas: vec![
                replica("pub", &["https://h/p", "s3://b1/p"]),
                replica("private", &["s3://b2/p"]),
            ],
            failures: vec![],
        };
        // Room for two: only the public bucket's locator (it has a public URL) may go.
        let err = rep.manifest_uris(UriBudget::array(2, 300));
        assert_eq!(
            err.as_deref().ok(),
            Some(&["https://h/p".to_string(), "s3://b2/p".to_string()][..])
        );
        // Room for one: dropping either copy's last URI loses a copy.
        assert!(rep.manifest_uris(UriBudget::array(1, 300)).is_err());
    }

    /// An in-memory backend whose reads can be made to lie (`lie`), or whose first stored
    /// copy is corrupt until a `reput` repairs it (`corrupt_until_reput`).
    struct MemBackend {
        store: std::sync::Mutex<Option<Vec<u8>>>,
        lie: bool,
        corrupt_until_reput: std::sync::atomic::AtomicBool,
    }

    impl MemBackend {
        fn new(lie: bool) -> Self {
            Self {
                store: std::sync::Mutex::new(None),
                lie,
                corrupt_until_reput: std::sync::atomic::AtomicBool::new(false),
            }
        }
    }

    #[async_trait::async_trait]
    impl PackBackend for MemBackend {
        fn scheme(&self) -> &'static str {
            "https"
        }
        fn caps(&self) -> crate::backends::Caps {
            crate::backends::Caps::default()
        }
        async fn put(&self, bytes: &[u8], _meta: &PackMeta) -> Result<Vec<Uri>> {
            *self.store.lock().unwrap() = Some(bytes.to_vec());
            Ok(vec![Uri("https://mem/x".into())])
        }
        async fn reput(&self, bytes: &[u8], meta: &PackMeta) -> Result<Vec<Uri>> {
            self.corrupt_until_reput.store(false, Ordering::SeqCst);
            self.put(bytes, meta).await
        }
        async fn get(&self, _uri: &Uri, range: Option<ByteRange>) -> Result<Vec<u8>> {
            let mut b = self.store.lock().unwrap().clone().ok_or(Error::NotFound)?;
            if self.lie || self.corrupt_until_reput.load(Ordering::SeqCst) {
                b[0] ^= 1;
            }
            Ok(match range {
                Some(r) => {
                    b[usize::try_from(r.start).unwrap()..usize::try_from(r.end).unwrap()].to_vec()
                }
                None => b,
            })
        }
        async fn get_capped(&self, uri: &Uri, max_bytes: u64) -> Result<Vec<u8>> {
            crate::backends::within_cap(uri, self.get(uri, None).await?, max_bytes)
        }
        async fn probe(&self, _uri: &Uri) -> Result<crate::backends::Health> {
            let len = self.store.lock().unwrap().as_ref().map(|b| b.len() as u64);
            Ok(crate::backends::Health {
                ok: len.is_some(),
                size: len,
                latency: std::time::Duration::ZERO,
            })
        }
    }

    #[tokio::test]
    async fn external_target_rejects_a_store_that_serves_other_bytes() {
        let honest = ExternalTarget::new("ok", Box::new(MemBackend::new(false)), None, true);
        let m = PackMeta::for_bytes(b"pack-bytes");
        assert!(honest.store(b"pack-bytes", &m).await.is_ok());

        let liar = ExternalTarget::new("liar", Box::new(MemBackend::new(true)), None, true);
        let err = liar.store(b"pack-bytes", &m).await.unwrap_err().to_string();
        assert!(err.contains("do not hash"), "{err}");
    }

    #[tokio::test]
    async fn a_corrupt_same_size_copy_is_repaired_by_one_reput() {
        let backend = MemBackend::new(false);
        backend.corrupt_until_reput.store(true, Ordering::SeqCst);
        let t = ExternalTarget::new("heal", Box::new(backend), None, true);
        let m = PackMeta::for_bytes(b"pack-bytes");
        assert!(t.store(b"pack-bytes", &m).await.is_ok());
    }

    #[tokio::test]
    async fn large_uploads_verify_by_size_and_edges() {
        let big = vec![3u8; usize::try_from(FULL_VERIFY_MAX).unwrap() + 10];
        let m = PackMeta::for_bytes(&big);
        let honest = ExternalTarget::new("ok", Box::new(MemBackend::new(false)), None, true);
        assert!(honest.store(&big, &m).await.is_ok());
        let liar = ExternalTarget::new("liar", Box::new(MemBackend::new(true)), None, true);
        assert!(liar.store(&big, &m).await.is_err());
    }
}
