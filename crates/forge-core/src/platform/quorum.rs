//! Surviving a quorum rotation.
//!
//! A proof is verified against a quorum's public key, which the trusted context provider serves
//! from its cache and, on a miss, refetches from the network's quorum service. When a quorum
//! rotates, that service lags the network by a few minutes, so for those minutes every proof
//! signed by the new quorum fails with a context-provider error. The SDK counts each such
//! failure against the node that sent the proof and bans it (the ban's reason is the error's
//! text), until every node is banned and any request, a broadcast too, ends in "no available
//! addresses". Nothing is wrong with the nodes.
//!
//! [`is_quorum_miss`] recognises that failure: the proof error itself, or "no available
//! addresses" while nodes are banned over a quorum. The read and write loops then wait for the
//! quorum service instead of giving up after their ordinary 2/4/8 s backoff, pacing their
//! retries by [`QUORUM_WAITS`] within one process-wide budget ([`QUORUM_BUDGET`], counted from
//! the first miss of a rotation), so concurrent and nested waits (a write's nonce probe is a
//! read) still end about 4 minutes after the rotation was noticed. Before and after each pause
//! the nodes banned over a quorum are unbanned (not those banned for a rate limit), and the
//! wait says so on stderr. A quorum service that cannot be reached at all is not a lag: the
//! first wait checks it and gives up at once when it does not answer. A write keeps its
//! nonce-spent probe before every re-send, so it cannot land twice.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dash_sdk::dapi_client::{AddressList, DapiClientError};
use dash_sdk::dpp::core_types::validator_set::v0::ValidatorSetV0Getters;
use dash_sdk::error::ContextProviderError;
use dash_sdk::platform::FetchUnproved;
use dash_sdk::query_types::{CurrentQuorumsInfo, NoParamQuery};
use dash_sdk::{RequestSettings, Sdk};
use rs_sdk_trusted_context_provider::TrustedHttpContextProvider;

/// The pauses between one loop's retries after a quorum miss: its pacing, within
/// [`QUORUM_BUDGET`].
pub(super) const QUORUM_WAITS: [Duration; 5] = [
    Duration::from_secs(15),
    Duration::from_secs(30),
    Duration::from_secs(60),
    Duration::from_secs(60),
    Duration::from_secs(60),
];

/// How long this process waits for a rotated quorum, from the first miss of the rotation:
/// longer than the quorum service takes to catch up (a few minutes on bonsia).
const QUORUM_BUDGET: Duration = Duration::from_secs(240);

/// A miss after this long without one starts a new rotation (a new budget, a new probe).
const QUIET_GAP: Duration = Duration::from_secs(120);

/// SDKs this process keeps unbanning at once (a long-running process reconnects rarely; older
/// entries are dropped).
const MAX_REGISTERED: usize = 8;

/// What a quorum wait needs of this process's SDKs: their address lists (a clone shares the
/// SDK's own state) and their context providers (which fetch from the quorum service).
struct Registered {
    lists: Vec<AddressList>,
    providers: Vec<TrustedHttpContextProvider>,
}

static REGISTERED: OnceLock<Mutex<Registered>> = OnceLock::new();

/// The rotation this process is waiting out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Rotation {
    /// Its first miss: the budget counts from here.
    start: Instant,
    /// Its latest miss: a miss [`QUIET_GAP`] after it starts a new rotation.
    last_miss: Instant,
    /// Some wait has asked the quorum service whether it answers.
    probed: bool,
    /// It did not answer: no lag to wait out, for the rest of the rotation.
    unreachable: bool,
}

static ROTATION: Mutex<Option<Rotation>> = Mutex::new(None);

fn registered() -> std::sync::MutexGuard<'static, Registered> {
    REGISTERED
        .get_or_init(|| {
            Mutex::new(Registered {
                lists: Vec::new(),
                providers: Vec::new(),
            })
        })
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// Remember an SDK's address list and context provider for the quorum waits.
pub(super) fn register(list: &AddressList, provider: &TrustedHttpContextProvider) {
    let mut r = registered();
    r.lists.push(list.clone());
    r.providers.push(provider.clone());
    let excess = r.lists.len().saturating_sub(MAX_REGISTERED);
    r.lists.drain(..excess);
    let excess = r.providers.len().saturating_sub(MAX_REGISTERED);
    r.providers.drain(..excess);
}

/// A ban the SDK gave a node over a proof it could not verify for want of a quorum's key.
fn is_quorum_ban(reason: Option<&str>) -> bool {
    reason.is_some_and(|r| r.to_ascii_lowercase().contains("quorum"))
}

/// Whether some node of `lists` is banned right now over a quorum.
fn quorum_bans_in(lists: &[AddressList]) -> bool {
    lists.iter().any(|list| {
        list.ban_info()
            .iter()
            .any(|i| i.banned && is_quorum_ban(i.reason.as_deref()))
    })
}

/// Clear the bans the SDK gave this process's nodes over a quorum: the proofs they sent failed
/// for want of the quorum's key, not through any fault of theirs. A rate-limit ban stands.
fn unban_quorum_bans() {
    unban_quorum_bans_in(&registered().lists);
}

/// [`unban_quorum_bans`] over `lists`.
fn unban_quorum_bans_in(lists: &[AddressList]) {
    for list in lists {
        for info in list.ban_info() {
            if info.ban_count > 0 && is_quorum_ban(info.reason.as_deref()) {
                if let Ok(address) = info.uri.parse() {
                    list.unban(&address);
                }
            }
        }
    }
}

/// Whether `e` is a proof the context provider could not verify for want of the quorum's key
/// (a rotation its quorum service has not caught up with): directly, inside a proof error, as
/// the last failure before the SDK ran out of unbanned nodes, or a bare "no available
/// addresses" while nodes are banned over a quorum (a broadcast, or a read that started after
/// the bans).
pub(super) fn is_quorum_miss(e: &dash_sdk::Error) -> bool {
    is_quorum_miss_given(e, &|| quorum_bans_in(&registered().lists))
}

/// [`is_quorum_miss`], with `bans_present` saying whether nodes are banned over a quorum.
fn is_quorum_miss_given(e: &dash_sdk::Error, bans_present: &dyn Fn() -> bool) -> bool {
    match e {
        dash_sdk::Error::ContextProviderError(c) => is_quorum_context_error(c),
        dash_sdk::Error::Proof(drive_proof_verifier::Error::ContextProviderError(c)) => {
            is_quorum_context_error(c)
        }
        // Platform 5.0.0-beta.6 (#5313): a proof whose quorum key the provider could not supply
        // is `QuorumKeyUnavailable` (the SDK has already fetched the key and verified again).
        dash_sdk::Error::Proof(drive_proof_verifier::Error::QuorumKeyUnavailable { .. }) => true,
        dash_sdk::Error::NoAvailableAddressesToRetry(inner) => {
            is_quorum_miss_given(inner, bans_present) || bans_present()
        }
        dash_sdk::Error::DapiClientError(
            DapiClientError::NoAvailableAddresses | DapiClientError::NoAvailableAddressesToRetry(_),
        ) => bans_present(),
        _ => false,
    }
}

/// A context-provider error about a quorum: an unknown quorum, or a refetch that did not find
/// it (the provider reports that as a generic "Failed to find quorum: Quorum not found …").
/// Not a missing contract or token configuration, which no wait fixes.
fn is_quorum_context_error(c: &ContextProviderError) -> bool {
    match c {
        // Beta.6 (#5313) adds `QuorumSourceUnavailable`: the trusted quorum source gave no answer
        // (unreachable, partial, asked too recently, or an unusable key); the SDK reports it
        // without blaming the node.
        ContextProviderError::InvalidQuorum(_)
        | ContextProviderError::QuorumSourceUnavailable(_) => true,
        ContextProviderError::Generic(text) => text.to_ascii_lowercase().contains("quorum"),
        _ => false,
    }
}

/// What one wait does ([`step`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    /// Pause this long; `waited` is the rotation's time so far, and `probe` says this wait is
    /// the one to ask the quorum service whether it answers at all.
    Wait {
        pause: Duration,
        waited: Duration,
        probe: bool,
    },
    /// No wait: past the loop's pacing or the rotation's budget, or the quorum service does not
    /// answer.
    GiveUp,
}

/// The wait before a loop's quorum retry `n` (0-based) at `now`, paced by `waits` and cut to
/// what is left of the rotation's budget, updating `rotation` (a new one after [`QUIET_GAP`]
/// without a miss).
fn step(rotation: &mut Option<Rotation>, now: Instant, waits: &[Duration], n: usize) -> Step {
    let r = match rotation {
        Some(r) if now.duration_since(r.last_miss) < QUIET_GAP => r,
        _ => rotation.insert(Rotation {
            start: now,
            last_miss: now,
            probed: false,
            unreachable: false,
        }),
    };
    r.last_miss = now;
    let Some(&pause) = waits.get(n) else {
        return Step::GiveUp;
    };
    let waited = now.duration_since(r.start);
    let left = QUORUM_BUDGET.saturating_sub(waited);
    if r.unreachable || left.is_zero() {
        return Step::GiveUp;
    }
    let probe = !r.probed;
    r.probed = true;
    Step::Wait {
        pause: pause.min(left),
        waited,
        probe,
    }
}

/// Whether the quorum service answers: some registered provider fetched its current quorums.
/// With none registered (tests), it is taken to answer.
async fn service_answers(providers: &[TrustedHttpContextProvider]) -> bool {
    if providers.is_empty() {
        return true;
    }
    let mut last = None;
    for p in providers {
        match p.fetch_current_quorums().await {
            Ok(_) => return true,
            Err(e) => last = Some(e),
        }
    }
    if let Some(e) = last {
        eprintln!(
            "dash: a proof names a quorum this client cannot find, and the quorum service does \
             not answer ({e}); not waiting for it"
        );
    }
    false
}

/// Wait out a quorum miss before a loop's retry `n` (0-based), paced by `waits`: say so,
/// unban the nodes banned over a quorum, wait, refresh the providers' quorum caches, and unban
/// again (other requests in flight meanwhile banned them anew). `false` when the loop should
/// not wait: past its pacing or the rotation's budget, or when the quorum service does not
/// answer at all (asked once per rotation: no lag, a wait would not help). The quorum bans are
/// cleared either way, so the loop's ordinary retries find nodes.
pub(super) async fn wait_for_quorum(label: &str, waits: &[Duration], n: usize) -> bool {
    let decided = step(
        &mut ROTATION.lock().unwrap_or_else(PoisonError::into_inner),
        Instant::now(),
        waits,
        n,
    );
    let Step::Wait {
        pause,
        waited,
        probe,
    } = decided
    else {
        unban_quorum_bans();
        return false;
    };
    let providers = registered().providers.clone();
    if probe && !service_answers(&providers).await {
        if let Some(r) = ROTATION
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_mut()
        {
            r.unreachable = true;
        }
        unban_quorum_bans();
        return false;
    }
    eprintln!(
        "dash: waiting for the network's new quorum (the quorum service lags a rotation); \
         retrying in {} s ({} s so far, {label})",
        pause.as_secs(),
        waited.as_secs()
    );
    tracing::debug!(
        op = label,
        retry = n + 1,
        wait_ms = pause.as_millis(),
        "quorum not found for a proof; unbanning nodes and waiting for the quorum service"
    );
    unban_quorum_bans();
    tokio::time::sleep(pause).await;
    for p in &providers {
        // Best effort: a proof that still misses refetches on its own.
        let _ = p.refresh_quorum_caches().await;
    }
    unban_quorum_bans();
    true
}

// ---------------------------------------------------------------------------
// Two-source quorum key cross-check (parity with forge-web/lib/view/quorum-check.ts)
// ---------------------------------------------------------------------------

/// Minimum Platform protocol version accepted for a quorum cross-check second opinion.
pub const MIN_QUORUM_CHECK_PROTOCOL: u32 = 14;

/// Maximum age of a DAPI node's latest block before its quorum list is rejected as stale
/// (31 minutes, matching the SDK's `DEFAULT_METADATA_TIME_TOLERANCE_MS`).
pub const DAPI_METADATA_MAX_AGE_MS: u64 = 31 * 60 * 1000;

/// Pauses before re-reading both lists after they disagreed on which quorums exist.
const CROSS_CHECK_RETRIES: [Duration; 2] = [Duration::from_secs(2), Duration::from_secs(5)];

/// One quorum's threshold public key, both lowercase hex.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuorumKey {
    pub hash: String,
    pub key: String,
    pub height: u64,
}

/// Comparison between the primary trust anchor (quorum service) and an independent DAPI node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuorumComparison {
    /// Every primary quorum appears in the second source with the identical threshold key.
    Agree { overlap: usize },
    /// Duplicate quorum hash in either list, or conflicting keys for a shared quorum hash.
    Mismatch { quorums: Vec<String> },
    /// Primary is empty or lists a quorum hash absent from the second source (e.g. rotation lag).
    Unconfirmed { quorums: Vec<String> },
}

/// Outcome of a two-source quorum key cross-check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuorumCrossCheck {
    /// Both sources answered and agree on every quorum listed by the primary anchor.
    Agreed { primary: String, overlap: usize },
    /// Only the primary answered (DAPI did not answer or its metadata was stale/incompatible).
    Single { primary: String, reason: String },
    /// The two sources disagreed on at least one quorum's threshold public key.
    Mismatch {
        primary: String,
        quorums: Vec<String>,
    },
    /// The comparison could not complete (primary unreachable or lists stayed out of sync).
    Unavailable { reason: String },
}

fn duplicate_hashes(list: &[QuorumKey]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut dupes = BTreeSet::new();
    for item in list {
        let h = item.hash.to_ascii_lowercase();
        if !seen.insert(h.clone()) {
            dupes.insert(h);
        }
    }
    dupes.into_iter().collect()
}

/// Compare the primary anchor's quorum list with an independent DAPI node's list. Every primary
/// quorum must appear in `second` with the identical threshold key; extra quorums in `second`
/// are harmless; duplicate hashes on either side are reported as a mismatch.
#[must_use]
pub fn compare_quorum_keys(primary: &[QuorumKey], second: &[QuorumKey]) -> QuorumComparison {
    let mut dupes: BTreeSet<String> = duplicate_hashes(primary).into_iter().collect();
    dupes.extend(duplicate_hashes(second));
    if !dupes.is_empty() {
        return QuorumComparison::Mismatch {
            quorums: dupes.into_iter().collect(),
        };
    }
    let by_hash: HashMap<String, String> = second
        .iter()
        .map(|q| (q.hash.to_ascii_lowercase(), q.key.to_ascii_lowercase()))
        .collect();
    let mismatched: Vec<String> = primary
        .iter()
        .filter_map(|q| {
            let h = q.hash.to_ascii_lowercase();
            let k = q.key.to_ascii_lowercase();
            by_hash
                .get(&h)
                .filter(|other| other.as_str() != k)
                .map(|_| h)
        })
        .collect();
    if !mismatched.is_empty() {
        return QuorumComparison::Mismatch {
            quorums: mismatched,
        };
    }
    let unconfirmed: Vec<String> = primary
        .iter()
        .filter_map(|q| {
            let h = q.hash.to_ascii_lowercase();
            (!by_hash.contains_key(&h)).then_some(h)
        })
        .collect();
    if !unconfirmed.is_empty() || primary.is_empty() {
        return QuorumComparison::Unconfirmed {
            quorums: unconfirmed,
        };
    }
    QuorumComparison::Agree {
        overlap: primary.len(),
    }
}

/// Why a DAPI node's metadata disqualifies its answer as a fair second opinion, or `None` when
/// acceptable. A block time ahead of `now_ms` is tolerated (local clock skew).
#[must_use]
pub fn metadata_fault(
    protocol_version: u32,
    time_ms: u64,
    chain_id: &str,
    now_ms: u64,
    expected_chain_id: Option<&str>,
) -> Option<String> {
    if protocol_version != 0 && protocol_version < MIN_QUORUM_CHECK_PROTOCOL {
        return Some(format!(
            "node runs protocol {protocol_version}, below {MIN_QUORUM_CHECK_PROTOCOL}"
        ));
    }
    if time_ms != 0 && now_ms.saturating_sub(time_ms) > DAPI_METADATA_MAX_AGE_MS {
        let mins = now_ms.saturating_sub(time_ms) / 60_000;
        return Some(format!("node's latest block is {mins} minutes old"));
    }
    if let Some(want) = expected_chain_id.filter(|s| !s.is_empty()) {
        if !chain_id.is_empty() && chain_id != want {
            return Some(format!("node reports chain {chain_id}, not {want}"));
        }
    }
    None
}

fn quorum_host(url: &str) -> String {
    let trimmed = url.trim();
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    if authority.is_empty() {
        trimmed.to_string()
    } else {
        authority.to_string()
    }
}

fn is_hex(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn now_epoch_ms() -> u64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    u64::try_from(millis).unwrap_or(u64::MAX)
}

async fn fetch_primary_keys(
    provider: &TrustedHttpContextProvider,
) -> std::result::Result<Vec<QuorumKey>, String> {
    let resp = provider
        .fetch_current_quorums()
        .await
        .map_err(|e| e.to_string())?;
    let mut keys = Vec::with_capacity(resp.data.len());
    for q in resp.data {
        if !is_hex(&q.quorum_hash) || q.key.len() != 96 || !is_hex(&q.key) {
            return Err("quorum service returned a malformed quorum entry".into());
        }
        keys.push(QuorumKey {
            hash: q.quorum_hash.to_ascii_lowercase(),
            key: q.key.to_ascii_lowercase(),
            height: q.height,
        });
    }
    Ok(keys)
}

async fn fetch_dapi_keys(
    sdk: &Sdk,
    expected_chain_id: Option<&str>,
) -> std::result::Result<Vec<QuorumKey>, String> {
    let (maybe_info, meta) = CurrentQuorumsInfo::fetch_unproved_with_settings(
        sdk,
        NoParamQuery,
        RequestSettings::default(),
    )
    .await
    .map_err(|e| format!("DAPI getCurrentQuorumsInfo failed: {e}"))?;
    if let Some(fault) = metadata_fault(
        meta.protocol_version,
        meta.time_ms,
        &meta.chain_id,
        now_epoch_ms(),
        expected_chain_id,
    ) {
        return Err(fault);
    }
    let info = maybe_info.ok_or_else(|| "DAPI returned no quorum info".to_string())?;
    let keys: Vec<QuorumKey> = info
        .validator_sets
        .iter()
        .map(|vs| QuorumKey {
            hash: hex::encode(vs.quorum_hash()),
            key: hex::encode(vs.threshold_public_key().to_bytes()),
            height: u64::from(vs.core_height()),
        })
        .collect();
    if keys.is_empty() {
        return Err("DAPI returned no validator sets".into());
    }
    Ok(keys)
}

/// Cross-check the configured quorum service against an independent DAPI `getCurrentQuorumsInfo`
/// call, retrying briefly across a rotation boundary.
pub(super) async fn cross_check(
    sdk: &Sdk,
    provider: &TrustedHttpContextProvider,
    base_url: &str,
    expected_chain_id: Option<&str>,
) -> QuorumCrossCheck {
    let primary = quorum_host(base_url);
    for attempt in 0..=CROSS_CHECK_RETRIES.len() {
        let first = match fetch_primary_keys(provider).await {
            Ok(k) => k,
            Err(e) => {
                return QuorumCrossCheck::Unavailable {
                    reason: format!("{primary} did not answer ({e})"),
                };
            }
        };
        let second = match fetch_dapi_keys(sdk, expected_chain_id).await {
            Ok(k) => k,
            Err(reason) => {
                return QuorumCrossCheck::Single { primary, reason };
            }
        };
        match compare_quorum_keys(&first, &second) {
            QuorumComparison::Agree { overlap } => {
                return QuorumCrossCheck::Agreed { primary, overlap };
            }
            QuorumComparison::Mismatch { quorums } => {
                return QuorumCrossCheck::Mismatch { primary, quorums };
            }
            QuorumComparison::Unconfirmed { .. } => {
                if let Some(&pause) = CROSS_CHECK_RETRIES.get(attempt) {
                    tokio::time::sleep(pause).await;
                }
            }
        }
    }
    QuorumCrossCheck::Unavailable {
        reason: "the two key sources listed different quorums (a quorum rotation one of them had not caught up with)".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(c: ContextProviderError) -> dash_sdk::Error {
        dash_sdk::Error::Proof(drive_proof_verifier::Error::ContextProviderError(c))
    }

    fn refetch_failed() -> dash_sdk::Error {
        provider(ContextProviderError::Generic(
            "Failed to find quorum: Quorum not found for type 107 and hash 1e852f2a".into(),
        ))
    }

    #[test]
    fn a_missing_quorum_is_recognised_in_every_wrapper() {
        assert!(is_quorum_miss(&refetch_failed()));
        assert!(is_quorum_miss(&provider(
            ContextProviderError::InvalidQuorum("Quorum not found in cache for hash: 1e85".into())
        )));
        assert!(is_quorum_miss(&dash_sdk::Error::ContextProviderError(
            ContextProviderError::InvalidQuorum("x".into())
        )));
        // Platform 5.0.0-beta.6 (#5313): the key was unavailable, or its source gave no answer.
        assert!(is_quorum_miss(&dash_sdk::Error::Proof(
            drive_proof_verifier::Error::QuorumKeyUnavailable {
                quorum_type: 107,
                quorum_hash: [7; 32],
                core_chain_locked_height: 100,
                error: ContextProviderError::Generic("Quorum not found".into()),
            }
        )));
        assert!(is_quorum_miss(&dash_sdk::Error::ContextProviderError(
            ContextProviderError::QuorumSourceUnavailable("quorum service unreachable".into())
        )));
        // The SDK banned every node on it and gave up.
        assert!(is_quorum_miss(
            &dash_sdk::Error::NoAvailableAddressesToRetry(Box::new(refetch_failed()))
        ));
        // Not a quorum: no wait helps.
        assert!(!is_quorum_miss(&provider(
            ContextProviderError::DataContractFailure("contract not found".into())
        )));
        assert!(!is_quorum_miss(&dash_sdk::Error::Generic("quorum".into())));
    }

    /// A list of its own (the process-wide one is unbanned by the write-loop tests running
    /// alongside).
    #[test]
    fn quorum_bans_are_recognised_and_only_they_are_cleared() {
        let mut list = AddressList::new();
        let a: dash_sdk::dapi_client::Address = "https://127.0.0.1:1443".parse().unwrap();
        let b: dash_sdk::dapi_client::Address = "https://127.0.0.2:1443".parse().unwrap();
        list.add(a.clone());
        list.add(b.clone());
        let lists = [list.clone()];
        let bans = || quorum_bans_in(&lists);
        let bare = dash_sdk::Error::DapiClientError(DapiClientError::NoAvailableAddresses);
        let gave_up = dash_sdk::Error::NoAvailableAddressesToRetry(Box::new(
            dash_sdk::Error::Generic("down".into()),
        ));
        // Banned for a rate limit: not a quorum, and the ban stands.
        list.ban_for(&b, Duration::from_secs(60), Some("rate limited".into()));
        assert!(!is_quorum_miss_given(&bare, &bans));
        assert!(!is_quorum_miss_given(&gave_up, &bans));
        // Banned over a quorum: a broadcast's bare "no available addresses" is a quorum miss.
        list.ban_with_reason(&a, Some(refetch_failed().to_string()));
        assert!(list.get_live_address().is_none());
        assert!(is_quorum_miss_given(&bare, &bans));
        assert!(is_quorum_miss_given(&gave_up, &bans));
        unban_quorum_bans_in(&lists);
        assert_eq!(list.get_live_addresses(), vec![a]);
        assert!(!is_quorum_miss_given(&bare, &bans));
    }

    #[test]
    fn the_waits_share_one_budget_and_one_probe_per_rotation() {
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let wait = |pause: u64, waited: u64, probe: bool| Step::Wait {
            pause: Duration::from_secs(pause),
            waited: Duration::from_secs(waited),
            probe,
        };
        let mut rotation = None;
        // The first wait of a rotation is the one that asks the quorum service.
        assert_eq!(step(&mut rotation, t0, &QUORUM_WAITS, 0), wait(15, 0, true));
        assert_eq!(
            step(&mut rotation, at(10), &QUORUM_WAITS, 0),
            wait(15, 10, false)
        );
        // Misses keep coming: 200 s in, a loop's third wait gets what is left of the budget.
        for t in (20..200).step_by(30) {
            step(&mut rotation, at(t), &QUORUM_WAITS, 0);
        }
        assert_eq!(
            step(&mut rotation, at(200), &QUORUM_WAITS, 2),
            wait(40, 200, false)
        );
        // Spent: no wait, even for a loop that has not waited yet; past a loop's own pacing.
        assert_eq!(step(&mut rotation, at(240), &QUORUM_WAITS, 0), Step::GiveUp);
        assert_eq!(step(&mut None, t0, &QUORUM_WAITS, 5), Step::GiveUp);
        // After a quiet gap, a miss is a new rotation: a new budget and a new probe.
        assert_eq!(
            step(&mut rotation, at(400), &QUORUM_WAITS, 0),
            wait(15, 0, true)
        );
        // A quorum service that did not answer: no wait for the rest of the rotation.
        rotation.as_mut().unwrap().unreachable = true;
        assert_eq!(step(&mut rotation, at(410), &QUORUM_WAITS, 0), Step::GiveUp);
        assert_eq!(
            step(&mut rotation, at(600), &QUORUM_WAITS, 0),
            wait(15, 0, true)
        );
        let total: Duration = QUORUM_WAITS.iter().sum();
        assert!(total + Duration::from_secs(20) >= QUORUM_BUDGET);
    }

    #[test]
    fn compare_quorum_keys_matches_web_semantics() {
        let q = |h: &str, k: &str| QuorumKey {
            hash: h.into(),
            key: k.into(),
            height: 100,
        };
        // Exact match (case-insensitive) and extra quorums on second side are fine.
        assert_eq!(
            compare_quorum_keys(
                &[q("AA", "11"), q("BB", "22")],
                &[q("aa", "11"), q("bb", "22"), q("cc", "33")],
            ),
            QuorumComparison::Agree { overlap: 2 }
        );
        // Key mismatch on a shared quorum hash.
        assert_eq!(
            compare_quorum_keys(&[q("aa", "11")], &[q("aa", "99")]),
            QuorumComparison::Mismatch {
                quorums: vec!["aa".into()]
            }
        );
        // Duplicate hash on either side is a mismatch.
        assert_eq!(
            compare_quorum_keys(&[q("aa", "11"), q("AA", "11")], &[q("aa", "11")]),
            QuorumComparison::Mismatch {
                quorums: vec!["aa".into()]
            }
        );
        assert_eq!(
            compare_quorum_keys(&[q("aa", "11")], &[q("aa", "11"), q("aa", "22")]),
            QuorumComparison::Mismatch {
                quorums: vec!["aa".into()]
            }
        );
        // Primary listing a quorum absent from second (rotation lag) or empty primary.
        assert_eq!(
            compare_quorum_keys(&[q("aa", "11"), q("bb", "22")], &[q("aa", "11")]),
            QuorumComparison::Unconfirmed {
                quorums: vec!["bb".into()]
            }
        );
        assert_eq!(
            compare_quorum_keys(&[], &[q("aa", "11")]),
            QuorumComparison::Unconfirmed { quorums: vec![] }
        );
    }

    #[test]
    fn metadata_fault_rejects_old_protocol_stale_blocks_and_wrong_chain() {
        let now = 1_800_000_000_000;
        assert_eq!(
            metadata_fault(14, now - 10_000, "evo1", now, Some("evo1")),
            None
        );
        // Future block time is local clock skew, not a node fault.
        assert_eq!(
            metadata_fault(14, now + 120_000, "evo1", now, Some("evo1")),
            None
        );
        assert!(metadata_fault(13, now, "evo1", now, Some("evo1"))
            .unwrap()
            .contains("below 14"));
        assert!(metadata_fault(
            14,
            now - DAPI_METADATA_MAX_AGE_MS - 60_000,
            "evo1",
            now,
            Some("evo1")
        )
        .unwrap()
        .contains("minutes old"));
        assert!(
            metadata_fault(14, now, "dash-testnet-51", now, Some("evo1"))
                .unwrap()
                .contains("not evo1")
        );
    }

    #[test]
    fn quorum_host_extracts_authority() {
        assert_eq!(
            quorum_host("https://quorums.mainnet.networks.dash.org/"),
            "quorums.mainnet.networks.dash.org"
        );
        assert_eq!(
            quorum_host("http://127.0.0.1:3000/quorums?x=1"),
            "127.0.0.1:3000"
        );
    }
}
