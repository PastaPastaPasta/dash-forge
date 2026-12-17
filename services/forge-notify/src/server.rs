//! Wiring: the store, Platform, the embedded relay, the router, the pollers and the API.

use std::collections::BTreeSet;
use std::future::IntoFuture as _;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use tokio::sync::watch;

use forge_core::platform::PlatformClient;
use forge_relay::config::{CliOverrides, RelayConfig};
use forge_relay::daemon::Embed;
use forge_relay::sinks::{EventSink, NameCache};

use crate::api::{self, ApiSettings, App};
use crate::auth::PlatformKeys;
use crate::chain::PlatformChain;
use crate::config::{secret_env, Config};
use crate::crypto::Vault;
use crate::dispatch::Dispatcher;
use crate::error::{NotifyError, Result};
use crate::index::{Indexer, ReindexQueue};
use crate::limits::RateLimiter;
use crate::mail::{Mailer, SmtpMailer};
use crate::push::{Pusher, WebPusher};
use crate::route::{MentionIndex, NotifySink, Router};
use crate::store::{day_of, now_ms, Store};

/// How often private repositories are polled for activity.
const PRIVATE_POLL: Duration = Duration::from_secs(300);

/// How soon to retry the initial index build if it fails at startup.
const INITIAL_INDEX_RETRY: Duration = Duration::from_secs(30);

/// Maximum time graceful HTTP shutdown waits for in-flight requests to finish before stopping.
const SHUTDOWN_DRAIN: Duration = Duration::from_secs(15);

/// Coordinates `/readyz`: true only while BOTH the initial follow index has been built and the
/// embedded relay watcher is running.
struct ReadyGate {
    state: std::sync::Mutex<(bool, bool)>,
    ready: Arc<AtomicBool>,
}

impl ReadyGate {
    fn new(ready: Arc<AtomicBool>) -> Self {
        Self {
            state: std::sync::Mutex::new((false, false)),
            ready,
        }
    }

    fn set_index(&self, up: bool) {
        let mut g = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        g.0 = up;
        self.ready.store(g.0 && g.1, Ordering::SeqCst);
    }

    fn set_relay(&self, up: bool) {
        let mut g = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        g.1 = up;
        self.ready.store(g.0 && g.1, Ordering::SeqCst);
    }
}

/// Whether daily maintenance (digests and purge) is due at `now` (Unix ms) for `digest_hour`
/// UTC: true at or past `digest_hour` whenever today has not yet been completed, so a restart or
/// outage during `digest_hour` catches up instead of skipping the day.
fn daily_due(now: u64, digest_hour: u8, last_day: Option<u64>) -> bool {
    let today = day_of(now);
    let hour = (now / 3_600_000) % 24;
    hour >= u64::from(digest_hour) && last_day.is_none_or(|d| d < today)
}

/// Run the daily digest pass and store purge independently when due. Each records its own day
/// cursor (`digest:day` and `purge:day`) only after succeeding, so a persistent digest error
/// cannot starve store cleanup and either task retries on the next tick.
async fn run_daily_maintenance(
    dispatcher: &Dispatcher,
    store: &Store,
    digest_hour: u8,
    now: u64,
) -> bool {
    let today = day_of(now);
    let mut ran = false;

    match store.cursor("digest:day") {
        Ok(last_day) if daily_due(now, digest_hour, last_day) => {
            match dispatcher.send_digests().await {
                Ok(n) => {
                    tracing::info!(digests = n, "daily digests sent");
                    if let Err(e) = store.set_cursor("digest:day", today) {
                        tracing::warn!(error = %e, "saving daily digest cursor failed");
                    }
                    ran = true;
                }
                Err(e) => {
                    tracing::warn!(error = %e, "daily digests failed; will retry");
                }
            }
        }
        Ok(_) => {}
        Err(e) => tracing::warn!(error = %e, "reading daily digest cursor failed"),
    }

    match store.cursor("purge:day") {
        Ok(last_day) if daily_due(now, digest_hour, last_day) => match store.purge() {
            Ok(()) => {
                if let Err(e) = store.set_cursor("purge:day", today) {
                    tracing::warn!(error = %e, "saving daily purge cursor failed");
                }
                ran = true;
            }
            Err(e) => tracing::warn!(error = %e, "purge failed; will retry"),
        },
        Ok(_) => {}
        Err(e) => tracing::warn!(error = %e, "reading daily purge cursor failed"),
    }

    ran
}

/// The relay settings the service embeds: no relay identity, no webhooks, no listener (the
/// service serves its own), a non-durable queue (nothing is ever retried without a hook).
pub fn relay_config(cfg: &Config) -> Result<RelayConfig> {
    let mut rc = RelayConfig::load(
        None,
        &CliOverrides {
            network: cfg.network.clone(),
            poll_interval_secs: Some(cfg.poll_interval.as_secs()),
            web_base_url: Some(cfg.web_url.clone()),
            lookback: Some(0),
            ..CliOverrides::default()
        },
    )
    .map_err(|e| NotifyError::Config(e.to_string()))?;
    rc.use_platform_webhooks = false;
    rc.identity_path = None;
    rc.listen = None;
    rc.state_dir = None;
    rc.state_dir_explicit = false;
    Ok(rc)
}

/// Run the service until SIGTERM or ctrl-c.
pub async fn run(cfg: Config) -> Result<()> {
    let vault = Arc::new(Vault::from_base64(
        secret_env("FORGE_NOTIFY_DATA_KEY")?
            .ok_or_else(|| {
                NotifyError::Config(
                    "FORGE_NOTIFY_DATA_KEY (or _FILE) is required: `forge-notify keys` makes one"
                        .into(),
                )
            })?
            .as_str(),
    )?);
    let store = Store::open(&cfg.data_dir)?;
    let relay_cfg = relay_config(&cfg)?;
    let client = Arc::new(PlatformClient::connect(relay_cfg.target.clone()).await?);
    let chain = Arc::new(PlatformChain::connect(Arc::clone(&client)).await?);
    // Present: connecting the chain needs forge-v2.
    let forge = relay_cfg.target.v2.clone().ok_or_else(|| {
        NotifyError::Config(format!(
            "forge-v2 is not deployed on {}",
            relay_cfg.target.network
        ))
    })?;

    let (mailer, pusher) = channels(&cfg)?;
    tracing::info!(
        network = %relay_cfg.target.network,
        email = mailer.is_some(),
        push = pusher.is_some(),
        operator = %cfg.operator,
        "forge-notify starting"
    );

    let dispatcher = Arc::new(Dispatcher {
        store: store.clone(),
        vault: Arc::clone(&vault),
        mailer,
        pusher,
        public_url: cfg.public_url.clone(),
        web_url: cfg.web_url.clone(),
        operator: cfg.operator.clone(),
        contact: cfg.contact.clone(),
        per_user_daily: cfg.limits.per_user_daily,
        daily_budget: cfg.limits.daily_send_budget,
        push_hosts: cfg.push_hosts.clone(),
        insecure_local: cfg.insecure_local,
    });
    let (feed_tx, feed_rx) = watch::channel(BTreeSet::new());
    let mentions = Arc::new(RwLock::new(MentionIndex::default()));
    let indexer = Arc::new(Indexer::new(
        store.clone(),
        chain,
        Arc::clone(&dispatcher),
        feed_tx,
        Arc::clone(&mentions),
        cfg.limits,
        cfg.web_url.clone(),
    ));

    let (sink, events) = NotifySink::new();
    tokio::spawn(
        Router {
            store: store.clone(),
            dispatcher: Arc::clone(&dispatcher),
            names: Some(Arc::new(NameCache::new(Arc::clone(&client)))),
            mentions,
        }
        .run(events),
    );

    let ready = Arc::new(AtomicBool::new(false));
    let gate = Arc::new(ReadyGate::new(Arc::clone(&ready)));
    let reindex = Arc::new(ReindexQueue::default());
    spawn_background(
        &cfg,
        &indexer,
        &dispatcher,
        &store,
        Arc::clone(&reindex),
        Arc::clone(&gate),
    );

    let relay = spawn_relay(relay_cfg, sink, feed_rx, gate);

    let app = Arc::new(App {
        store,
        vault,
        keys: Arc::new(PlatformKeys::new(client)),
        dispatcher,
        limiter: RateLimiter::new(cfg.limits.per_ip_per_minute),
        reindex,
        ready,
        settings: api_settings(&cfg, forge),
    });
    serve(cfg.listen, app, relay).await
}

/// Run the embedded relay until SIGTERM or ctrl-c, updating the readiness gate around its run.
fn spawn_relay(
    relay_cfg: RelayConfig,
    sink: NotifySink,
    feed_rx: watch::Receiver<BTreeSet<String>>,
    gate: Arc<ReadyGate>,
) -> tokio::task::JoinHandle<forge_relay::error::Result<()>> {
    tokio::spawn(async move {
        let sinks: Vec<Arc<dyn EventSink>> = vec![Arc::new(sink)];
        gate.set_relay(true);
        let r = forge_relay::daemon::run_with(
            relay_cfg,
            Embed {
                sinks,
                watch_feed: Some(feed_rx),
                watch_events: Vec::new(),
            },
        )
        .await;
        gate.set_relay(false);
        r
    })
}

/// Serve the API until the embedded relay stops (it handles SIGTERM and ctrl-c), then drain
/// in-flight HTTP requests gracefully.
async fn serve(
    listen: SocketAddr,
    app: Arc<App>,
    relay: tokio::task::JoinHandle<forge_relay::error::Result<()>>,
) -> Result<()> {
    let listener = tokio::net::TcpListener::bind(listen)
        .await
        .map_err(|e| NotifyError::Config(format!("listening on {listen}: {e}")))?;
    tracing::info!(listen = %listen, "API listening");
    let ready = Arc::clone(&app.ready);
    serve_on(listener, api::router(app), ready, relay).await
}

async fn serve_on<E>(
    listener: tokio::net::TcpListener,
    router: axum::Router,
    ready: Arc<AtomicBool>,
    relay: tokio::task::JoinHandle<std::result::Result<(), E>>,
) -> Result<()>
where
    E: std::fmt::Display + Send + 'static,
{
    serve_on_with_drain(listener, router, ready, relay, SHUTDOWN_DRAIN).await
}

async fn serve_on_with_drain<E>(
    listener: tokio::net::TcpListener,
    router: axum::Router,
    ready: Arc<AtomicBool>,
    relay: tokio::task::JoinHandle<std::result::Result<(), E>>,
    drain_timeout: Duration,
) -> Result<()>
where
    E: std::fmt::Display + Send + 'static,
{
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let (stopped_tx, stopped_rx) = tokio::sync::oneshot::channel::<()>();
    let relay_result = Arc::new(tokio::sync::Mutex::new(None));
    let relay_result_task = Arc::clone(&relay_result);
    let watcher = tokio::spawn(async move {
        let r = relay.await;
        ready.store(false, Ordering::SeqCst);
        *relay_result_task.lock().await = Some(r);
        let _ = stop_tx.send(());
        let _ = stopped_tx.send(());
    });

    let server = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = stop_rx.await;
    })
    .into_future();
    tokio::pin!(server);

    let outcome = tokio::select! {
        res = &mut server => Some(res),
        _ = stopped_rx => {
            if let Ok(res) = tokio::time::timeout(drain_timeout, &mut server).await {
                Some(res)
            } else {
                tracing::warn!(
                    secs = drain_timeout.as_secs(),
                    "HTTP graceful shutdown drain timed out; stopping with active connections"
                );
                None
            }
        }
    };

    watcher.abort();
    if let Some(r) = relay_result.lock().await.take() {
        match r {
            Ok(Ok(())) => tracing::info!("stopped"),
            Ok(Err(e)) => {
                return Err(NotifyError::Unavailable(format!(
                    "the watcher stopped: {e}"
                )));
            }
            Err(e) => {
                return Err(NotifyError::Internal(format!("the watcher panicked: {e}")));
            }
        }
    }
    match outcome {
        Some(res) => res.map_err(|e| NotifyError::Internal(format!("server: {e}"))),
        None => Ok(()),
    }
}

/// The mailer and the pusher.
type Channels = (Option<Arc<dyn Mailer>>, Option<Arc<dyn Pusher>>);

/// The mailer and the pusher the configuration asks for (at least one).
fn channels(cfg: &Config) -> Result<Channels> {
    let mailer: Option<Arc<dyn Mailer>> = match &cfg.smtp {
        Some(t) => Some(Arc::new(
            SmtpMailer::new(t, &cfg.operator).map_err(NotifyError::Config)?,
        )),
        None => None,
    };
    let pusher: Option<Arc<dyn Pusher>> = match (
        secret_env("FORGE_NOTIFY_VAPID_PRIVATE_KEY")?,
        &cfg.vapid_subject,
    ) {
        (Some(k), Some(subject)) => Some(Arc::new(WebPusher::with_insecure_local(
            k.as_str(),
            subject,
            cfg.insecure_local,
        )?)),
        (None, None) => None,
        _ => {
            return Err(NotifyError::Config(
                "push needs both FORGE_NOTIFY_VAPID_PRIVATE_KEY and FORGE_NOTIFY_VAPID_SUBJECT"
                    .into(),
            ))
        }
    };
    if mailer.is_none() && pusher.is_none() {
        return Err(NotifyError::Config(
            "nothing to send with: configure SMTP (FORGE_NOTIFY_SMTP_HOST) and/or Web Push \
             (FORGE_NOTIFY_VAPID_PRIVATE_KEY)"
                .into(),
        ));
    }
    Ok((mailer, pusher))
}

/// The API's view of the configuration.
pub fn api_settings(cfg: &Config, forge: forge_core::network::ForgeIds) -> ApiSettings {
    ApiSettings {
        operator: cfg.operator.clone(),
        forge,
        public_url: cfg.public_url.clone(),
        allowed_origins: cfg.allowed_origins.clone(),
        privacy_url: cfg.privacy_url.clone(),
        contact: cfg.contact.clone(),
        push_hosts: cfg.push_hosts.clone(),
        insecure_local: cfg.insecure_local,
        trust_proxy: cfg.trust_proxy,
        max_subscribers: cfg.limits.max_subscribers,
        max_repos_per_user: cfg.limits.max_repos_per_user,
        digest_hour: cfg.digest_hour,
    }
}

/// The index rebuilds, the pollers, digests and the daily purge.
fn spawn_background(
    cfg: &Config,
    indexer: &Arc<Indexer>,
    dispatcher: &Arc<Dispatcher>,
    store: &Store,
    reindex: Arc<ReindexQueue>,
    gate: Arc<ReadyGate>,
) {
    let ix = Arc::clone(indexer);
    let every = cfg.index_interval;
    tokio::spawn(async move {
        let mut built_once = false;
        loop {
            match ix.refresh_all().await {
                Ok(()) => {
                    if !built_once {
                        built_once = true;
                        gate.set_index(true);
                    }
                    tokio::time::sleep(every).await;
                }
                Err(e) => {
                    tracing::warn!(error = %e, "index rebuild failed");
                    let wait = if built_once {
                        every
                    } else {
                        every.min(INITIAL_INDEX_RETRY)
                    };
                    tokio::time::sleep(wait).await;
                }
            }
        }
    });
    let ix = Arc::clone(indexer);
    let st = store.clone();
    tokio::spawn(async move {
        loop {
            for identity in reindex.next_batch().await {
                if let Ok(Some(s)) = st.subscriber(&identity) {
                    if let Err(e) = ix.refresh_one(&s).await {
                        tracing::warn!(error = %e, "indexing a subscriber failed");
                    }
                }
            }
            if let Err(e) = ix.rebuild_feed() {
                tracing::warn!(error = %e, "rebuilding the watch feed failed");
            }
        }
    });
    let ix = Arc::clone(indexer);
    let every = cfg.addressed_interval;
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(every).await;
            if let Err(e) = ix.poll_addressed().await {
                tracing::warn!(error = %e, "addressed poll failed");
            }
        }
    });
    let ix = Arc::clone(indexer);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(PRIVATE_POLL).await;
            if let Err(e) = ix.poll_private().await {
                tracing::warn!(error = %e, "private activity poll failed");
            }
        }
    });
    let d = Arc::clone(dispatcher);
    let st = store.clone();
    let hour = cfg.digest_hour;
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(300)).await;
            let _ = run_daily_maintenance(&d, &st, hour, now_ms()).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{OutNotice, Reason};
    use crate::mail::CaptureMailer;
    use crate::store::{Delivery, Pending, Prefs};

    const DAY_MS: u64 = 86_400_000;
    const HOUR_MS: u64 = 3_600_000;

    #[test]
    fn ready_gate_requires_both_index_and_relay() {
        let ready = Arc::new(AtomicBool::new(false));
        let gate = ReadyGate::new(Arc::clone(&ready));
        assert!(!ready.load(Ordering::SeqCst));
        gate.set_relay(true);
        assert!(
            !ready.load(Ordering::SeqCst),
            "not ready before initial index"
        );
        gate.set_index(true);
        assert!(ready.load(Ordering::SeqCst));
        gate.set_relay(false);
        assert!(!ready.load(Ordering::SeqCst), "not ready after relay stops");
    }

    #[tokio::test]
    async fn daily_maintenance_catches_up_after_digest_hour_and_runs_once_per_day() {
        let day10 = 10 * DAY_MS;
        assert!(!daily_due(day10 + 7 * HOUR_MS, 8, None));
        assert!(daily_due(day10 + 8 * HOUR_MS, 8, None));
        assert!(
            daily_due(day10 + 14 * HOUR_MS, 8, Some(9)),
            "missed digest_hour must catch up later the same day"
        );
        assert!(!daily_due(day10 + 14 * HOUR_MS, 8, Some(10)));

        let store = Store::memory().unwrap();
        let vault = Arc::new(Vault::new(&[9; 32]));
        let mailer = Arc::new(CaptureMailer::default());
        let id = "FrNpRnZQPP5gLFAjD7Foz4tZaML5DJ88CqaCvAkYNYjU";
        store.ensure_subscriber(id).unwrap();
        store
            .set_prefs(
                id,
                &Prefs {
                    delivery: Delivery::Daily,
                    ..Prefs::default()
                },
            )
            .unwrap();
        store
            .add_pending(
                "tok",
                &Pending {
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
        let d = Dispatcher {
            store: store.clone(),
            vault,
            mailer: Some(Arc::clone(&mailer) as Arc<dyn Mailer>),
            pusher: None,
            public_url: "https://notify.test".into(),
            web_url: "https://forge.test".into(),
            operator: "notify.test".into(),
            contact: None,
            per_user_daily: 10,
            daily_budget: 100,
            push_hosts: Vec::new(),
            insecure_local: false,
        };
        d.deliver(
            id,
            &OutNotice {
                id: "n1".into(),
                repo_id: "R".into(),
                repo: "alice/x".into(),
                title: "digest item".into(),
                excerpt: String::new(),
                url: "https://forge.test/x".into(),
                tag: "t".into(),
                reason: Reason::Watching,
            },
        )
        .await
        .unwrap();

        // Before digest_hour (07:00 UTC): skipped.
        assert!(!run_daily_maintenance(&d, &store, 8, day10 + 7 * HOUR_MS).await);
        assert!(mailer.sent.lock().unwrap().is_empty());
        assert_eq!(store.cursor("digest:day").unwrap(), None);

        // Late catch-up (14:00 UTC > 08:00 UTC): sends digest, runs purge, and records day 10.
        assert!(run_daily_maintenance(&d, &store, 8, day10 + 14 * HOUR_MS).await);
        assert_eq!(mailer.sent.lock().unwrap().len(), 1);
        assert_eq!(store.cursor("digest:day").unwrap(), Some(10));
        assert_eq!(store.cursor("purge:day").unwrap(), Some(10));

        // Second tick on day 10: does not re-run.
        assert!(!run_daily_maintenance(&d, &store, 8, day10 + 15 * HOUR_MS).await);
    }

    #[tokio::test]
    async fn daily_purge_still_runs_when_digest_send_fails() {
        let day10 = 10 * DAY_MS;
        let store = Store::memory().unwrap();
        let vault = Arc::new(Vault::new(&[10; 32]));
        let mailer = Arc::new(CaptureMailer::default());
        let id = "FrNpRnZQPP5gLFAjD7Foz4tZaML5DJ88CqaCvAkYNYjU";
        store.ensure_subscriber(id).unwrap();
        // Store a corrupt sealed email so `send_digests` fails on decryption.
        store
            .add_pending(
                "tok",
                &Pending {
                    identity: id.into(),
                    email_sealed: b"not-valid-ciphertext".to_vec(),
                    email_idx: vault.email_index("broken@example.org"),
                    expires_at: now_ms() + 60_000,
                },
            )
            .unwrap();
        store.confirm_pending("tok").unwrap().unwrap();
        store.push_digest(id, r#"{"id":"x","repo_id":"R","repo":"a/b","title":"t","excerpt":"","url":"https://forge.test","tag":"t","reason":"watching"}"#).unwrap();
        // Also insert an already-expired pending token to prove `purge()` cleans it up.
        store
            .add_pending(
                "expired",
                &Pending {
                    identity: id.into(),
                    email_sealed: vec![1, 2, 3],
                    email_idx: vault.email_index("old@example.org"),
                    expires_at: 1,
                },
            )
            .unwrap();

        let d = Dispatcher {
            store: store.clone(),
            vault,
            mailer: Some(Arc::clone(&mailer) as Arc<dyn Mailer>),
            pusher: None,
            public_url: "https://notify.test".into(),
            web_url: "https://forge.test".into(),
            operator: "notify.test".into(),
            contact: None,
            per_user_daily: 10,
            daily_budget: 100,
            push_hosts: Vec::new(),
            insecure_local: false,
        };

        assert!(run_daily_maintenance(&d, &store, 8, day10 + 14 * HOUR_MS).await);
        assert_eq!(
            store.cursor("digest:day").unwrap(),
            None,
            "failed digest pass must not advance digest:day"
        );
        assert_eq!(
            store.cursor("purge:day").unwrap(),
            Some(10),
            "purge must still run and advance purge:day when digests fail"
        );
        assert!(
            store.confirm_pending("expired").unwrap().is_none(),
            "expired pending token must have been purged"
        );
    }

    #[tokio::test]
    async fn serve_graceful_shutdown_stops_after_drain_timeout_when_request_is_stuck() {
        use axum::routing::get;
        use tokio::io::AsyncWriteExt as _;

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(tokio::sync::Mutex::new(Some(entered_tx)));
        let router = axum::Router::new().route(
            "/hung",
            get(move || {
                let entered_tx = Arc::clone(&entered_tx);
                async move {
                    if let Some(tx) = entered_tx.lock().await.take() {
                        let _ = tx.send(());
                    }
                    std::future::pending::<&'static str>().await
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ready = Arc::new(AtomicBool::new(true));
        let (stop_relay_tx, stop_relay_rx) = tokio::sync::oneshot::channel::<()>();
        let relay = tokio::spawn(async move {
            let _ = stop_relay_rx.await;
            Ok::<(), &'static str>(())
        });
        let server = tokio::spawn(serve_on_with_drain(
            listener,
            router,
            Arc::clone(&ready),
            relay,
            Duration::from_millis(80),
        ));

        let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
        sock.write_all(b"GET /hung HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        entered_rx.await.unwrap();

        stop_relay_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("shutdown must not hang forever on a stuck HTTP request")
            .unwrap()
            .unwrap();
        assert!(!ready.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn serve_drains_inflight_http_request_when_watcher_stops() {
        use axum::routing::get;
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(tokio::sync::Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(tokio::sync::Mutex::new(Some(release_rx)));
        let router = axum::Router::new().route(
            "/slow",
            get(move || {
                let entered_tx = Arc::clone(&entered_tx);
                let release_rx = Arc::clone(&release_rx);
                async move {
                    if let Some(tx) = entered_tx.lock().await.take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release_rx.lock().await.take() {
                        let _ = rx.await;
                    }
                    "drained-ok"
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ready = Arc::new(AtomicBool::new(true));
        let (stop_relay_tx, stop_relay_rx) = tokio::sync::oneshot::channel::<()>();
        let relay = tokio::spawn(async move {
            let _ = stop_relay_rx.await;
            Ok::<(), &'static str>(())
        });
        let server = tokio::spawn(serve_on(listener, router, Arc::clone(&ready), relay));

        // Start a request that blocks inside the handler.
        let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
        sock.write_all(b"GET /slow HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        entered_rx.await.unwrap();

        // Trigger watcher shutdown while the HTTP request is in flight.
        stop_relay_tx.send(()).unwrap();
        // Give graceful shutdown a moment to kick in, then release the handler.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!ready.load(Ordering::SeqCst));
        release_tx.send(()).unwrap();

        let mut response = String::new();
        sock.read_to_string(&mut response).await.unwrap();
        assert!(
            response.contains("200 OK") && response.contains("drained-ok"),
            "in-flight HTTP request must finish cleanly during graceful shutdown: {response}"
        );
        server.await.unwrap().unwrap();
    }
}
