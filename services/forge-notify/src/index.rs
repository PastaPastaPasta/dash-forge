//! The background work besides the relay's repo polling:
//!
//! * [`Indexer::refresh_all`] (every `FORGE_NOTIFY_INDEX_SECS`, and for one subscriber right
//!   after they sign up): each active subscriber's followed repositories (watched, owned,
//!   member), capped per subscriber and in total; their DPNS label for mentions; and the watch
//!   feed the embedded relay polls (followed public repos and the repos of threads they take
//!   part in).
//! * [`Indexer::poll_addressed`] (every `FORGE_NOTIFY_ADDRESSED_SECS`): review requests and
//!   assignments addressed to each subscriber in repositories they follow (watch, own, or belong
//!   to), past a stored cursor. Scoping to followed repositories prevents strangers on unfollowed
//!   repos from phishing subscribers or exhausting quotas. In a private repository the notice
//!   names the repository and the thread number only.
//! * [`Indexer::poll_private`] (every 5 minutes): for subscribers who asked, "new activity in a
//!   private repository you belong to", from public metadata (a document's type, repo and
//!   time); never a title or text, and never for their own writes.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use tokio::sync::watch;

use crate::chain::{Chain, RepoInfo, KIND_ASSIGN, KIND_REVIEW_REQUEST};
use crate::config::Limits;
use crate::dispatch::{Dispatcher, OutNotice, Reason};
use crate::error::Result;
use crate::route::MentionIndex;
use crate::store::{now_ms, Follow, FollowReason, Store, Subscriber};

/// Subscribers waiting for a re-index ([`ReindexQueue`]); more requests are dropped (the
/// periodic rebuild still reaches them).
const MAX_PENDING_REINDEX: usize = 10_000;

/// Requests to re-index one subscriber now (after a sign-up or a change of choices), merged:
/// an identity waits at most once, however often it asks, and the watch feed is rebuilt once
/// per batch rather than once per request.
#[derive(Default)]
pub struct ReindexQueue {
    pending: Mutex<BTreeSet<String>>,
    wake: tokio::sync::Notify,
}

impl ReindexQueue {
    /// Ask for `identity` to be re-indexed soon.
    pub fn request(&self, identity: &str) {
        let mut p = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if p.len() < MAX_PENDING_REINDEX {
            p.insert(identity.to_string());
        }
        drop(p);
        self.wake.notify_one();
    }

    /// Wait for requests and take them all.
    pub async fn next_batch(&self) -> BTreeSet<String> {
        loop {
            let batch = std::mem::take(
                &mut *self
                    .pending
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            );
            if !batch.is_empty() {
                return batch;
            }
            self.wake.notified().await;
        }
    }
}

/// How long a repository's name and visibility, and an identity's DPNS label, are cached.
const REPO_TTL: Duration = Duration::from_secs(3600);

/// Builds the follow index and runs the pollers.
pub struct Indexer {
    /// The store.
    pub store: Store,
    /// Platform reads.
    pub chain: Arc<dyn Chain>,
    /// Delivery.
    pub dispatcher: Arc<Dispatcher>,
    /// The relay's watch feed.
    pub feed: watch::Sender<BTreeSet<String>>,
    /// Mentions.
    pub mentions: Arc<RwLock<MentionIndex>>,
    /// Caps.
    pub limits: Limits,
    /// The forge-web origin, for links.
    pub web_url: String,
    repos: TtlCache<Option<RepoInfo>>,
    names: TtlCache<Option<String>>,
}

/// A small read cache: entries live [`REPO_TTL`], and the whole cache is dropped past 20,000.
struct TtlCache<V>(Mutex<HashMap<String, (V, Instant)>>);

impl<V: Clone> TtlCache<V> {
    fn new() -> Self {
        Self(Mutex::new(HashMap::new()))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (V, Instant)>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn get(&self, key: &str) -> Option<V> {
        self.lock()
            .get(key)
            .filter(|(_, at)| at.elapsed() < REPO_TTL)
            .map(|(v, _)| v.clone())
    }

    fn put(&self, key: &str, v: V) {
        let mut cache = self.lock();
        if cache.len() > 20_000 {
            cache.clear();
        }
        cache.insert(key.to_string(), (v, Instant::now()));
    }
}

fn repo_url(web: &str, r: &RepoInfo) -> String {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("owner", &r.owner)
        .append_pair("name", &r.name)
        .finish();
    format!("{}/repo/?{query}", web.trim_end_matches('/'))
}

fn thread_url(web: &str, kind: &str, r: &RepoInfo, number: u64) -> String {
    let num = number.to_string();
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("owner", &r.owner)
        .append_pair("name", &r.name)
        .append_pair("number", &num)
        .finish();
    format!("{}/repo/{kind}/?{query}", web.trim_end_matches('/'))
}

fn short(id: &str) -> String {
    forge_relay::sinks::render::short_id(id)
}

impl Indexer {
    /// An indexer.
    pub fn new(
        store: Store,
        chain: Arc<dyn Chain>,
        dispatcher: Arc<Dispatcher>,
        feed: watch::Sender<BTreeSet<String>>,
        mentions: Arc<RwLock<MentionIndex>>,
        limits: Limits,
        web_url: String,
    ) -> Self {
        Self {
            store,
            chain,
            dispatcher,
            feed,
            mentions,
            limits,
            web_url,
            repos: TtlCache::new(),
            names: TtlCache::new(),
        }
    }

    /// A repository's name and visibility (cached).
    pub async fn repo(&self, id: &str) -> Result<Option<RepoInfo>> {
        if let Some(r) = self.repos.get(id) {
            return Ok(r);
        }
        let r = self.chain.repo(id).await?;
        self.repos.put(id, r.clone());
        Ok(r)
    }

    /// An identity as a notice names it: its DPNS label (cached), else a short id.
    async fn name(&self, id: &str) -> String {
        let label = if let Some(label) = self.names.get(id) {
            label
        } else {
            let label = self.chain.dpns_label(id).await.unwrap_or(None);
            self.names.put(id, label.clone());
            label
        };
        label.unwrap_or_else(|| short(id))
    }

    async fn display(&self, r: &RepoInfo) -> String {
        format!("{}/{}", self.name(&r.owner).await, r.name)
    }

    /// Rebuild one subscriber's follows and label.
    pub async fn refresh_one(&self, s: &Subscriber) -> Result<()> {
        let mut follows: Vec<Follow> = Vec::new();
        let mut seen = BTreeSet::new();
        let member = self.chain.member_repos(&s.identity).await?;
        let watched = self.chain.watched(&s.identity).await?;
        let wanted = member
            .into_iter()
            .map(|r| (r, FollowReason::Member))
            .chain(watched.into_iter().map(|r| (r, FollowReason::Watch)));
        for (repo_id, reason) in wanted {
            if follows.len() >= self.limits.max_repos_per_user {
                tracing::info!(
                    cap = self.limits.max_repos_per_user,
                    "a subscriber follows more repositories than the cap; the rest are skipped"
                );
                break;
            }
            if !seen.insert(repo_id.clone()) {
                continue;
            }
            let Some(info) = self.repo(&repo_id).await? else {
                continue;
            };
            // A `watch` document is public and anyone can write one: a private repository is
            // followed through membership only.
            if info.private && reason == FollowReason::Watch {
                continue;
            }
            follows.push(Follow {
                repo_id,
                reason,
                private: info.private,
            });
        }
        self.store.set_follows(&s.identity, &follows)?;
        let label = self.chain.dpns_label(&s.identity).await.unwrap_or(None);
        if label != s.name {
            self.store.set_name(&s.identity, label.as_deref())?;
        }
        Ok(())
    }

    /// Rebuild every active subscriber's follows, then the mention index and the watch feed.
    pub async fn refresh_all(&self) -> Result<()> {
        let subs = self.store.active_subscribers()?;
        for s in &subs {
            if let Err(e) = self.refresh_one(s).await {
                tracing::warn!(error = %e, "refreshing a subscriber's repositories failed; keeping the last set");
            }
        }
        self.rebuild_feed()
    }

    /// The mention index and the relay's watch feed, from the store.
    pub fn rebuild_feed(&self) -> Result<()> {
        let subs = self.store.active_subscribers()?;
        *self
            .mentions
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = MentionIndex::build(
            subs.iter()
                .map(|s| (s.identity.as_str(), s.name.as_deref())),
        );
        let mut repos = self.store.followed_public_repos(self.limits.max_repos)?;
        for s in &subs {
            for r in self.store.participating_repos(&s.identity)? {
                if repos.len() >= self.limits.max_repos {
                    break;
                }
                repos.insert(r);
            }
        }
        let n = repos.len();
        self.feed.send_if_modified(|cur| {
            if *cur == repos {
                false
            } else {
                *cur = repos;
                true
            }
        });
        tracing::info!(subscribers = subs.len(), repos = n, "follow index rebuilt");
        Ok(())
    }

    /// Poll review requests and assignments for every active subscriber.
    pub async fn poll_addressed(&self) -> Result<()> {
        for s in self.store.active_subscribers()? {
            if !(s.prefs.review_requested || s.prefs.assigned) {
                continue;
            }
            if let Err(e) = self.poll_addressed_one(&s).await {
                tracing::warn!(error = %e, "reading addressed events failed; retrying next cycle");
            }
        }
        Ok(())
    }

    async fn poll_addressed_one(&self, s: &Subscriber) -> Result<()> {
        let key = format!("addr:{}", s.identity);
        // The first poll starts now: no backlog of old requests for a new subscriber.
        let Some(since) = self.store.cursor(&key)? else {
            self.store.set_cursor(&key, now_ms())?;
            return Ok(());
        };
        let followed: BTreeSet<String> = self
            .store
            .follows(&s.identity)?
            .into_iter()
            .map(|f| f.repo_id)
            .collect();
        let participating = self.store.participating_repos(&s.identity)?;
        let found = self.chain.addressed(&s.identity, since).await?;
        let total_found = found.len();
        let mut cursor = since;
        for a in found {
            cursor = cursor.max(a.created_at);
            // `event` docs (`!via_author`) are contract-gated to repo maintainers and writers, so
            // they still reach outside contributors, org members, and users past `max_repos_per_user`.
            // Only `authorEvent` (`via_author`) lets a non-member PR author request a review, so
            // require the subscriber to follow or participate in that repo to stop stranger phishing.
            if a.via_author && !followed.contains(&a.repo_id) && !participating.contains(&a.repo_id)
            {
                continue;
            }
            // forge-web's inbox rules: an assignment is a member's `event`; a review request
            // asks only on a pull request, and either must name a thread of its own repository.
            let reason = match a.kind {
                KIND_ASSIGN if !a.via_author => Reason::Assigned,
                KIND_REVIEW_REQUEST => Reason::ReviewRequested,
                _ => continue,
            };
            if a.author == s.identity {
                continue;
            }
            let notice_id = format!("addressed:{}", a.doc_id);
            // `addressed` queries `$createdAt >= since` so same-ms siblings are never skipped;
            // short-circuit already-delivered notices before extra target/repo RPCs.
            if self.store.is_sent(&s.identity, &notice_id)? {
                continue;
            }
            let Some(target) = self.chain.target(&a.target_id).await? else {
                continue;
            };
            if target.repo_id != a.repo_id || (reason == Reason::ReviewRequested && !target.is_pr) {
                continue;
            }
            let Some(repo) = self.repo(&a.repo_id).await? else {
                continue;
            };
            let what = if target.is_pr {
                "pull request"
            } else {
                "issue"
            };
            let verb = if reason == Reason::Assigned {
                format!("assigned you to {what} #{}", target.number)
            } else {
                format!("requested your review on {what} #{}", target.number)
            };
            let who = self.name(&a.author).await;
            let title = match (&target.title, repo.private) {
                (Some(t), false) => format!(
                    "{who} {verb}: {}",
                    forge_relay::sinks::render::clean_line(t, 150)
                ),
                _ => format!("{who} {verb}"),
            };
            let kind = if target.is_pr { "pull" } else { "issue" };
            let n = OutNotice {
                id: notice_id,
                repo_id: repo.id.clone(),
                repo: self.display(&repo).await,
                title,
                excerpt: String::new(),
                url: thread_url(&self.web_url, kind, &repo, target.number),
                tag: format!(
                    "{}:{}:{}",
                    repo.id,
                    if target.is_pr { "pr" } else { "issue" },
                    target.number
                ),
                reason,
            };
            if crate::route::wants(s, reason, None) {
                self.dispatcher.deliver(&s.identity, &n).await?;
            }
        }
        // If a burst at a single timestamp filled the entire same-ms drain cap without advancing,
        // nudge past `since` so a single-block flood cannot wedge the poller forever.
        if total_found
            >= crate::chain::ADDRESSED_PAGE as usize * crate::chain::ADDRESSED_SAME_MS_PAGES
            && cursor == since
        {
            cursor = since.saturating_add(1);
        }
        self.store.set_cursor(&key, cursor)?;
        Ok(())
    }

    /// Poll the private repositories followed by subscribers who asked for activity notices.
    pub async fn poll_private(&self) -> Result<()> {
        let repos: BTreeMap<String, Vec<String>> = self.store.followed_private_repos()?;
        for (repo_id, followers) in repos {
            let mut wanting = Vec::new();
            for who in followers {
                if let Some(s) = self.store.subscriber(&who)? {
                    if s.prefs.private_activity {
                        wanting.push(s);
                    }
                }
            }
            if wanting.is_empty() {
                continue;
            }
            let key = format!("priv:{repo_id}");
            let prev = self.store.cursor(&key)?;
            let Some(activity) = self.chain.activity_since(&repo_id, prev).await? else {
                continue;
            };
            let latest = activity.latest;
            let Some(prev) = prev else {
                // The first read only sets where the next one starts.
                self.store.set_cursor(&key, latest)?;
                continue;
            };
            if latest <= prev {
                continue;
            }
            let Some(repo) = self.repo(&repo_id).await? else {
                continue;
            };
            let n = OutNotice {
                id: format!("private:{repo_id}:{latest}"),
                repo_id: repo_id.clone(),
                repo: self.display(&repo).await,
                title: "New activity in a private repository you belong to. Open Forge to read it."
                    .into(),
                excerpt: String::new(),
                url: repo_url(&self.web_url, &repo),
                tag: format!("{repo_id}:private"),
                reason: Reason::PrivateActivity,
            };
            for s in wanting {
                // Nobody is told about their own writes, but only when every write in the
                // window is theirs: another writer's earlier activity is still news.
                let only_theirs =
                    activity.writers.len() == 1 && activity.writers.contains(&s.identity);
                if !only_theirs {
                    self.dispatcher.deliver(&s.identity, &n).await?;
                }
            }
            // Saved once delivered: a failed delivery is retried by the next poll.
            self.store.set_cursor(&key, latest)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_and_thread_urls_percent_encode_repo_name() {
        let r = RepoInfo {
            id: "R1".into(),
            owner: "O1".into(),
            name: "a&b=c#d e".into(),
            private: false,
        };
        assert_eq!(
            repo_url("https://forge.test/", &r),
            "https://forge.test/repo/?owner=O1&name=a%26b%3Dc%23d+e"
        );
        assert_eq!(
            thread_url("https://forge.test/", "pull", &r, 7),
            "https://forge.test/repo/pull/?owner=O1&name=a%26b%3Dc%23d+e&number=7"
        );
    }

    struct SameMsChain {
        items: Mutex<Vec<crate::chain::Addressed>>,
        target_calls: std::sync::atomic::AtomicUsize,
    }

    impl Chain for SameMsChain {
        fn watched(&self, _: &str) -> crate::chain::Read<'_, Vec<String>> {
            Box::pin(async { Ok(vec!["R1".into()]) })
        }
        fn member_repos(&self, _: &str) -> crate::chain::Read<'_, Vec<String>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn repo(&self, id: &str) -> crate::chain::Read<'_, Option<RepoInfo>> {
            let id = id.to_string();
            Box::pin(async move {
                Ok(Some(RepoInfo {
                    id,
                    owner: "O1".into(),
                    name: "proj".into(),
                    private: false,
                }))
            })
        }
        fn addressed(
            &self,
            _: &str,
            since: u64,
        ) -> crate::chain::Read<'_, Vec<crate::chain::Addressed>> {
            let out: Vec<_> = self
                .items
                .lock()
                .unwrap()
                .iter()
                .filter(|a| a.created_at >= since)
                .cloned()
                .collect();
            Box::pin(async move { Ok(out) })
        }
        fn target(&self, _: &str) -> crate::chain::Read<'_, Option<crate::chain::TargetInfo>> {
            self.target_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async {
                Ok(Some(crate::chain::TargetInfo {
                    is_pr: true,
                    repo_id: "R1".into(),
                    number: 7,
                    title: Some("Fix".into()),
                }))
            })
        }
        fn activity_since(
            &self,
            _: &str,
            _: Option<u64>,
        ) -> crate::chain::Read<'_, Option<crate::chain::Activity>> {
            Box::pin(async { Ok(None) })
        }
        fn dpns_label(&self, _: &str) -> crate::chain::Read<'_, Option<String>> {
            Box::pin(async { Ok(None) })
        }
    }

    #[tokio::test]
    async fn addressed_poller_delivers_same_ms_siblings_and_skips_already_sent_rpcs() {
        let store = Store::memory().unwrap();
        let vault = Arc::new(crate::crypto::Vault::new(&[5; 32]));
        let mailer = Arc::new(crate::mail::CaptureMailer::default());
        let id = "FrNpRnZQPP5gLFAjD7Foz4tZaML5DJ88CqaCvAkYNYjU";
        store.ensure_subscriber(id).unwrap();
        store
            .add_pending(
                "tok",
                &crate::store::Pending {
                    identity: id.into(),
                    email_sealed: vault
                        .seal(&crate::dispatch::email_context(id), b"a@example.org")
                        .unwrap(),
                    email_idx: vault.email_index("a@example.org"),
                    expires_at: now_ms() + 60_000,
                },
            )
            .unwrap();
        store.confirm_pending("tok").unwrap().unwrap();
        store.set_cursor(&format!("addr:{id}"), 1_000).unwrap();

        let dispatcher = Arc::new(Dispatcher {
            store: store.clone(),
            vault,
            mailer: Some(Arc::clone(&mailer) as Arc<dyn crate::mail::Mailer>),
            pusher: None,
            public_url: "https://notify.test".into(),
            web_url: "https://forge.test".into(),
            operator: "notify.test".into(),
            contact: None,
            per_user_daily: 50,
            daily_budget: 100,
            push_hosts: Vec::new(),
            insecure_local: false,
        });
        let chain = Arc::new(SameMsChain {
            items: Mutex::new(vec![crate::chain::Addressed {
                doc_id: "ev1".into(),
                kind: KIND_ASSIGN,
                repo_id: "R1".into(),
                target_id: "T1".into(),
                author: "BOB".into(),
                created_at: 2_000,
                via_author: false,
            }]),
            target_calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let (feed_tx, _) = watch::channel(BTreeSet::new());
        let ix = Indexer::new(
            store.clone(),
            Arc::clone(&chain) as Arc<dyn Chain>,
            dispatcher,
            feed_tx,
            Arc::new(RwLock::new(MentionIndex::default())),
            Limits::default(),
            "https://forge.test".into(),
        );

        // Poll 1 delivers ev1 at t=2000 and sets cursor to 2000.
        ix.poll_addressed().await.unwrap();
        assert_eq!(mailer.sent.lock().unwrap().len(), 1);
        assert_eq!(
            chain.target_calls.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert_eq!(store.cursor(&format!("addr:{id}")).unwrap(), Some(2_000));

        // A sibling event arrives in the exact same millisecond (t=2000).
        chain.items.lock().unwrap().push(crate::chain::Addressed {
            doc_id: "ev2".into(),
            kind: KIND_ASSIGN,
            repo_id: "R1".into(),
            target_id: "T2".into(),
            author: "BOB".into(),
            created_at: 2_000,
            via_author: false,
        });

        // Poll 2 re-reads t>=2000: ev1 is skipped BEFORE target() RPC, and ev2 is delivered.
        ix.poll_addressed().await.unwrap();
        assert_eq!(mailer.sent.lock().unwrap().len(), 2);
        assert_eq!(
            chain.target_calls.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "already-sent ev1 must not incur a second target() RPC"
        );

        // Poll 3 with no new events incurs zero additional target() RPCs.
        ix.poll_addressed().await.unwrap();
        assert_eq!(
            chain.target_calls.load(std::sync::atomic::Ordering::SeqCst),
            2
        );
    }
}
