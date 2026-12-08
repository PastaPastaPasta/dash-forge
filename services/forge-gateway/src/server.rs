//! The HTTP surface.
//!
//! | Route | What |
//! |---|---|
//! | `GET /<owner>/<name>.git/info/refs?service=git-upload-pack` | ref advertisement (smart HTTP) |
//! | `POST /<owner>/<name>.git/git-upload-pack` | clone / fetch |
//! | `GET /<owner>/<name>.git/forge-manifest.json` | what is served, as of which Platform block |
//! | `GET /<owner>/<name>` | redirect to the web app |
//! | `GET /badge/<owner>/<name>/<stars\|ci\|release\|issues>.<svg\|json>` | README badges |
//! | `GET /feed/<owner>/<name>/<releases\|commits\|issues>.atom` | Atom feeds |
//! | `GET /og/<owner>/<name>[/<short path>]` | share link: preview tags, then the web app |
//! | `GET /og/<owner>/<name>.png`, `/og/<owner>/<name>/<issues\|pull>/<n>.png` | card images |
//! | `GET /healthz`, `/readyz`, `/metrics` | liveness, readiness (with the version), Prometheus |
//! | `GET /.well-known/security.txt` | how to report a vulnerability (RFC 9116) |
//!
//! A repository the operator's deny list names ([`crate::deny`]) answers `451` on the git,
//! manifest, redirect, badge, feed and share-link routes, and one the curation list hides
//! ([`crate::curation`]) gets the site's own link-preview card.
//!
//! `<owner>` is an identity id or a DPNS name, so `badge`, `feed`, `og`, `healthz`, `readyz`
//! and `metrics` cannot be served as owners (DPNS names that equal them are reachable by id).

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{ConnectInfo, FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, HeaderValue, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use bytes::Bytes;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Semaphore;

use crate::badge::{self, Badge, Kind};
use crate::cache::{Lookup, RenderCache, Rendered};
use crate::config::{Config, TrustProxy};
use crate::curation::Hidden;
use crate::deny::{self, DenyList};
use crate::feed::{self, Entry, Feed};
use crate::git_http::{self, BackendRequest};
use crate::limits::{ClientConcurrency, RateLimiter};
use crate::metrics::{Gauges, Metrics};
use crate::mirror::{Mirrors, Slot, Unavailable};
use crate::og;
use crate::upstream::{Item, ItemKind, RepoInfo};

/// The largest `git-upload-pack` request body (wants and haves; git gzips it).
pub const MAX_UPLOAD_PACK_REQUEST: usize = 16 * 1024 * 1024;

/// How long a client may take to send a `git-upload-pack` request body.
pub const UPLOAD_PACK_BODY_TIMEOUT: Duration = Duration::from_secs(30);

/// How long any request may take to produce its response's head, beyond the cold-mirror wait
/// (`--cold-wait-secs`): a backstop for a Platform read, a body or a backend that never ends.
/// A response that has started streaming is bounded by its own deadline instead.
const REQUEST_TIMEOUT_BEYOND_COLD_WAIT: Duration = Duration::from_secs(120);

/// How long a resolved `owner/name` is trusted, and an absent one.
const RESOLVE_TTL: Duration = Duration::from_secs(300);
const RESOLVE_MISS_TTL: Duration = Duration::from_secs(60);

/// How old a resolution may be and still be used while Platform cannot be read. Past this a
/// request answers `503` rather than keep serving a repository nobody can show still exists
/// (a reset devnet looks like an outage until Platform answers again).
const RESOLVE_STALE_MAX: Duration = Duration::from_secs(3600);

/// The header on a response served from data older than Platform could confirm, because a
/// Platform read failed: the data's age in seconds (the mirror's snapshot, or the render).
pub const STALE_HEADER: &str = "x-forge-stale";

/// The most `owner/name` resolutions kept.
const MAX_RESOLVED: usize = 50_000;

/// How long a repository's item count is trusted when it covers the number asked for, and
/// (shorter, so an item created a moment ago has a card soon) when it does not.
const ITEM_COUNT_TTL: Duration = Duration::from_secs(60);
const ITEM_COUNT_RECHECK: Duration = Duration::from_secs(5);

/// The most repositories whose item counts are kept.
const MAX_COUNTS: usize = 10_000;

/// How often a request without the trusted proxy header is logged (at most).
const PROXY_WARN_EVERY: Duration = Duration::from_secs(3600);

/// This gateway's version, as `/readyz` reports it: the crate's, and the commit it was built
/// from when the build said (`DASH_FORGE_BUILD_SHA`, the Dockerfile's build argument).
const VERSION: &str = env!("CARGO_PKG_VERSION");
const BUILD_SHA: Option<&str> = option_env!("DASH_FORGE_BUILD_SHA");

/// Entries in the feed.
const FEED_ENTRIES: usize = 30;

/// Maximum concurrent `/og/*.png` renders (`resvg` on `spawn_blocking`).
pub const PNG_RENDERS_MAX: usize = 4;

/// How long an uncached `/og/*.png` request waits for a render permit before answering `503`.
const PNG_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(10);

/// `Content-Security-Policy` for SVG badge responses.
const SVG_CSP: &str = "default-src 'none'; sandbox";

/// `Content-Security-Policy` for gateway HTML pages without inline scripts (such as `/`).
const HTML_CSP: &str =
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// A resolution and when it was made (`None`: no such public repository).
type Resolved = (Instant, Option<RepoInfo>);

/// Resolutions by `(owner, name)` as the request named them.
type ResolveCache = Mutex<HashMap<(String, String), Resolved>>;

/// Snapshot tips by repo id ([`AppState::tips`]).
type TipsCache = Mutex<HashMap<String, (Instant, Arc<RepoTips>)>>;

/// Item counts by repo id, and when they were read ([`AppState::item_total`]).
type CountsCache = Mutex<HashMap<String, (Instant, u64)>>;

/// A repository a request names, resolved.
struct Target {
    info: RepoInfo,
    /// The curation list hides it: its link previews are the site's own.
    hidden: bool,
    /// Platform could not be read, so this is a resolution older than [`RESOLVE_TTL`] (and
    /// younger than [`RESOLVE_STALE_MAX`]).
    stale: bool,
}

/// A repository's branch and tag tips (`refs/heads/main` → oid) and its default branch, as the
/// mirror's manifest or a proved snapshot names them.
#[derive(Debug)]
struct RepoTips {
    default_branch: Option<String>,
    tips: std::collections::BTreeMap<String, String>,
}

/// The most repositories whose snapshot tips are kept ([`AppState::tips`]).
const MAX_TIPS: usize = 10_000;

/// Shared state.
pub struct AppState {
    /// Settings.
    pub cfg: Arc<Config>,
    /// The mirrors.
    pub mirrors: Arc<Mirrors>,
    /// Counters.
    pub metrics: Arc<Metrics>,
    rate: RateLimiter,
    clone_rate: RateLimiter,
    new_mirror_rate: RateLimiter,
    png_rate: RateLimiter,
    clone_per_client: ClientConcurrency,
    clones: Arc<Semaphore>,
    png_renders: Arc<Semaphore>,
    renders: Arc<RenderCache>,
    resolved: Arc<ResolveCache>,
    /// Snapshot tips of repositories without a mirror, by repo id, for the render TTL: a badge
    /// for any `?branch=` costs at most one snapshot read per repository per TTL.
    tips: Arc<TipsCache>,
    /// Item counts of repositories, for the render TTL at most.
    counts: Arc<CountsCache>,
    fonts: Arc<resvg::usvg::fontdb::Database>,
    allowed: Mutex<HashSet<String>>,
    /// The operator's deny list (`GATEWAY_DENY`).
    deny: Arc<DenyList>,
    /// What the curation list hides on this network.
    hidden: Hidden,
    /// When a request without the trusted proxy header was last logged.
    proxy_warned: Mutex<Option<Instant>>,
    /// The repositories a request met on the deny list, for the list generation noted: each is
    /// purged once, not on every request for it.
    denied_seen: Mutex<(u64, HashSet<String>)>,
}

impl AppState {
    /// State over `mirrors`.
    pub fn new(cfg: Arc<Config>, mirrors: Arc<Mirrors>, metrics: Arc<Metrics>) -> Self {
        let minute = Duration::from_secs(60);
        let renders = Arc::new(RenderCache::new(
            Duration::from_secs(cfg.render_ttl_secs),
            10_000,
        ));
        let resolved = Arc::<ResolveCache>::default();
        let tips = Arc::<TipsCache>::default();
        let counts = Arc::<CountsCache>::default();
        {
            // A repository proved gone (or deleted for the operator) answers 404 (or 451) at
            // once: nothing cached keeps it alive.
            let (renders, resolved, tips, counts) = (
                Arc::clone(&renders),
                Arc::clone(&resolved),
                Arc::clone(&tips),
                Arc::clone(&counts),
            );
            let resolved_recovered = Arc::clone(&resolved);
            mirrors.on_gone(move |repo| {
                forget_repo(&renders, &resolved, &tips, &counts, &repo.repo_id);
            });
            mirrors.on_recovered(move |repo| {
                resolved_recovered
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .retain(|(_, name), (_, info)| {
                        info.is_some() || !name.eq_ignore_ascii_case(&repo.name)
                    });
            });
        }
        let hidden = Hidden::embedded(&mirrors.upstream().network());
        Self {
            rate: RateLimiter::new(cfg.rate_per_min, minute),
            // Costly work is limited per IPv6 /48 (a /64 key would give a free tunnel's 65,536
            // subnets one allowance each).
            clone_rate: RateLimiter::new(cfg.clones_per_min, minute).wide(),
            new_mirror_rate: RateLimiter::new(cfg.new_mirrors_per_hour, Duration::from_secs(3600))
                .wide(),
            png_rate: RateLimiter::new(cfg.png_renders_per_min, minute).wide(),
            clone_per_client: ClientConcurrency::new(cfg.clones_per_client).wide(),
            clones: Arc::new(Semaphore::new(cfg.clones_max.max(1))),
            png_renders: Arc::new(Semaphore::new(PNG_RENDERS_MAX)),
            renders,
            resolved,
            tips,
            counts,
            fonts: og::fonts(cfg.font_dir.as_deref()),
            allowed: Mutex::default(),
            deny: Arc::new(DenyList::new(cfg.deny_file.clone(), deny::CHECK_EVERY)),
            hidden,
            proxy_warned: Mutex::default(),
            denied_seen: Mutex::default(),
            cfg,
            mirrors,
            metrics,
        }
    }

    /// Serve `repo` even without `--all-public` (it is in `--repos`).
    pub fn allow(&self, repo: &RepoInfo) {
        self.allowed
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(repo.repo_id.clone());
    }

    /// Hide `hidden` instead of the compiled-in list (tests).
    #[must_use]
    pub fn with_hidden(mut self, hidden: Hidden) -> Self {
        self.hidden = hidden;
        self
    }

    /// The operator's deny list.
    pub fn deny(&self) -> &Arc<DenyList> {
        &self.deny
    }

    /// The semaphore capping concurrent `/og/*.png` renders.
    pub fn png_render_permits(&self) -> &Arc<Semaphore> {
        &self.png_renders
    }

    /// Drop everything cached about `repo_id` (Platform proved it gone).
    fn forget(&self, repo_id: &str) {
        forget_repo(
            &self.renders,
            &self.resolved,
            &self.tips,
            &self.counts,
            repo_id,
        );
    }

    /// Delete the mirror of `repo_id` and forget everything cached about it. `true` when there
    /// was a mirror.
    fn purge(&self, repo_id: &str) -> bool {
        let had = self.mirrors.purge(repo_id);
        self.forget(repo_id);
        had
    }

    /// A request met `repo_id` on the deny list: delete its mirror and drop what is cached about
    /// it, the first time for each version of the list (a flood of requests for a denied
    /// repository must not scan the caches each).
    fn drop_denied(&self, repo_id: &str) {
        let generation = self.deny.generation();
        let first = {
            let mut seen = self
                .denied_seen
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if seen.0 != generation || seen.1.len() >= MAX_COUNTS {
                *seen = (generation, HashSet::new());
            }
            seen.1.insert(repo_id.to_string())
        };
        if first || self.mirrors.known(repo_id) {
            self.purge(repo_id);
        }
    }

    /// Apply the deny list to what this gateway holds: resolve the names it lists to
    /// repository ids, and delete the mirror (and every cached render) of each repository it
    /// names. Run on a timer ([`spawn_deny_enforcement`]) so a change to the file takes effect
    /// without a request for the repository. Returns how many mirrors were deleted.
    pub async fn enforce_deny(&self) -> usize {
        if self.deny.is_empty() {
            return 0;
        }
        self.deny
            .resolve_names(self.mirrors.upstream().as_ref())
            .await;
        self.mirrors
            .all()
            .into_iter()
            .filter(|slot| {
                self.deny
                    .denies(&slot.repo, &slot.repo.owner_id, &slot.repo.name)
            })
            .map(|slot| usize::from(self.purge(&slot.repo.repo_id)))
            .sum()
    }

    /// The repository's issue and pull request count: the last read within [`ITEM_COUNT_TTL`]
    /// when it covers `number`, one within [`ITEM_COUNT_RECHECK`] when it does not, else read
    /// now. `None` when Platform cannot be asked (the card is then built as it was before
    /// counts).
    async fn item_total(&self, info: &RepoInfo, number: u32) -> Option<u64> {
        let cached = self
            .counts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&info.repo_id)
            .copied();
        if let Some((at, total)) = cached {
            let covers = u64::from(number) <= total;
            let fresh = if covers {
                ITEM_COUNT_TTL
            } else {
                ITEM_COUNT_RECHECK
            };
            if at.elapsed() < fresh {
                return Some(total);
            }
        }
        match self.mirrors.upstream().item_count(info).await {
            Ok(total) => {
                self.metrics.upstream(true);
                let mut all = self.counts.lock().unwrap_or_else(PoisonError::into_inner);
                if all.len() >= MAX_COUNTS {
                    all.retain(|_, (at, _)| at.elapsed() < ITEM_COUNT_TTL);
                    if all.len() >= MAX_COUNTS {
                        all.clear();
                    }
                }
                all.insert(info.repo_id.clone(), (Instant::now(), total));
                Some(total)
            }
            Err(e) => {
                self.metrics.upstream(false);
                tracing::warn!(error = %format!("{e:#}"), "item count read failed");
                None
            }
        }
    }

    /// Note a request without `CF-Connecting-IP` under `GATEWAY_TRUST_PROXY=cloudflare`: counted,
    /// and logged now and then (at most once an hour).
    fn note_missing_proxy_header(&self) {
        Metrics::inc(&self.metrics.proxy_header_missing);
        let mut last = self
            .proxy_warned
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if last.is_none_or(|t| t.elapsed() >= PROXY_WARN_EVERY) {
            *last = Some(Instant::now());
            tracing::warn!("GATEWAY_TRUST_PROXY=cloudflare, but a request arrived without CF-Connecting-IP: every client behind that connection shares one rate-limit key. Set GATEWAY_TRUST_PROXY=none unless this gateway is reached only through Cloudflare (a tunnel), or x-forwarded-for behind a proxy you run");
        }
    }

    fn gauges(&self) -> Gauges {
        let (mirrors, mirrors_ready, cache_bytes) = self.mirrors.stats();
        Gauges {
            mirrors,
            mirrors_ready,
            cache_bytes,
            cache_max_bytes: self.cfg.cache_max_bytes,
            upload_packs_active: self.clone_per_client.active() as u64,
            deny_entries: self.deny.len() as u64,
            deny_unreadable: u64::from(self.deny.unreadable()),
        }
    }
}

type St = State<Arc<AppState>>;

/// Apply the deny list every [`deny::CHECK_EVERY`] ([`AppState::enforce_deny`]), until the
/// process ends.
pub fn spawn_deny_enforcement(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(deny::CHECK_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            state.enforce_deny().await;
        }
    });
}

/// Drop every cached resolution, render, snapshot tip and item count of `repo_id`.
fn forget_repo(
    renders: &RenderCache,
    resolved: &ResolveCache,
    tips: &TipsCache,
    counts: &CountsCache,
    repo_id: &str,
) {
    renders.forget_repo(repo_id);
    counts
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .remove(repo_id);
    resolved
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .retain(|_, (_, info)| info.as_ref().is_none_or(|i| i.repo_id != repo_id));
    tips.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .remove(repo_id);
}

/// Mark `r` as served from data `age` old that Platform could not confirm ([`STALE_HEADER`]).
fn mark_stale(mut r: Response, age: Duration) -> Response {
    r.headers_mut()
        .insert(STALE_HEADER, HeaderValue::from(age.as_secs()));
    r
}

/// `r`, marked stale when the mirror `slot` serves may be behind Platform: its last refresh
/// failed, or the repository was resolved from a stale resolution.
fn mark_mirror(r: Response, slot: &Slot, target_stale: bool) -> Response {
    match slot.snapshot_age() {
        Some(age) if target_stale || slot.refresh_failing() => mark_stale(r, age),
        _ => r,
    }
}

/// The router.
pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/healthz", get(|| async { "ok\n" }))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics))
        .route("/.well-known/security.txt", get(security_txt))
        .route("/badge/{owner}/{name}/{file}", get(badge_route))
        .route("/feed/{owner}/{name}/{file}", get(feed_route))
        .route("/og/{*path}", get(og_route))
        .route("/{owner}/{repo}/info/refs", get(info_refs))
        .route("/{owner}/{repo}/git-upload-pack", post(upload_pack))
        .route("/{owner}/{repo}/git-receive-pack", post(read_only))
        .route("/{owner}/{repo}/forge-manifest.json", get(manifest_route))
        .route("/{owner}/{repo}", get(repo_page))
        .fallback(|| async { text(StatusCode::NOT_FOUND, "not found\n") })
        .layer(middleware::from_fn_with_state(Arc::clone(&state), guard))
        .with_state(state)
}

/// The client address limits are keyed by (never logged).
#[derive(Debug, Clone, Copy)]
pub struct ClientIp(pub IpAddr);

impl FromRequestParts<Arc<AppState>> for ClientIp {
    type Rejection = std::convert::Infallible;

    fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> impl std::future::Future<Output = Result<Self, Self::Rejection>> + Send {
        std::future::ready(Ok(Self(client_ip(
            &parts.headers,
            parts.extensions.get(),
            state.cfg.trust_proxy,
        ))))
    }
}

fn client_ip(
    headers: &HeaderMap,
    conn: Option<&ConnectInfo<SocketAddr>>,
    trust: TrustProxy,
) -> IpAddr {
    let from_proxy = match trust {
        TrustProxy::None => None,
        TrustProxy::Cloudflare => headers
            .get("cf-connecting-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse().ok()),
        TrustProxy::XForwardedFor => headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit(',').next())
            .and_then(|v| v.trim().parse().ok()),
    };
    from_proxy
        .or_else(|| conn.map(|c| c.0.ip()))
        .unwrap_or(IpAddr::from([0, 0, 0, 0]))
}

/// Every request: the per-client rate limit, security headers, and one log line (method,
/// path, status, time; never the client's address or user agent).
async fn guard(State(state): St, req: Request<Body>, next: Next) -> Response {
    let ip = client_ip(req.headers(), req.extensions().get(), state.cfg.trust_proxy);
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let probe = matches!(path.as_str(), "/healthz" | "/readyz" | "/metrics");
    if !probe
        && state.cfg.trust_proxy == TrustProxy::Cloudflare
        && !req.headers().contains_key("cf-connecting-ip")
    {
        state.note_missing_proxy_header();
    }
    if !probe {
        if let Err(wait) = state.rate.check(ip) {
            Metrics::inc(&state.metrics.rate_limited);
            let r = too_many(wait, "too many requests from your address; slow down\n");
            return if browser_read(&path) { cors(r) } else { r };
        }
    }
    let started = Instant::now();
    let limit = Duration::from_secs(state.cfg.cold_wait_secs) + REQUEST_TIMEOUT_BEYOND_COLD_WAIT;
    let mut resp = match tokio::time::timeout(limit, next.run(req)).await {
        Ok(r) => r,
        Err(_) => text(
            StatusCode::SERVICE_UNAVAILABLE,
            "the request took too long; try again shortly\n",
        ),
    };
    if browser_read(&path) {
        resp = cors(resp);
    }
    let h = resp.headers_mut();
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if !h.contains_key(header::CONTENT_SECURITY_POLICY) {
        let ct = h
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        if ct.starts_with("image/svg+xml") {
            h.insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(SVG_CSP),
            );
        } else if ct.starts_with("text/html") {
            h.insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(HTML_CSP),
            );
        }
    }
    if !probe {
        tracing::info!(
            %method,
            path = %path,
            status = resp.status().as_u16(),
            ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            "request"
        );
    }
    resp
}

/// Routes the web app's Verify reads from the browser: every reply carries CORS headers, errors
/// too, so the page can show the gateway's own message.
fn browser_read(path: &str) -> bool {
    path.ends_with("/info/refs") || path.ends_with("/forge-manifest.json")
}

fn text(status: StatusCode, body: impl Into<String>) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        body.into(),
    )
        .into_response()
}

fn too_many(wait: Duration, msg: &str) -> Response {
    let mut r = text(StatusCode::TOO_MANY_REQUESTS, msg);
    if let Ok(v) = HeaderValue::from_str(&wait.as_secs().max(1).to_string()) {
        r.headers_mut().insert(header::RETRY_AFTER, v);
    }
    r
}

fn cors(mut r: Response) -> Response {
    let h = r.headers_mut();
    h.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    // The web app's verify check reads it.
    h.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(STALE_HEADER),
    );
    r
}

/// An owner or name as a URL segment: letters, digits, `.`, `_`, `-`.
fn segment_ok(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && !s.starts_with('.')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// `name` without its `.git`.
fn repo_name(repo: &str) -> &str {
    repo.strip_suffix(".git").unwrap_or(repo)
}

/// Record a resolution, keeping at most [`MAX_RESOLVED`] however many names are asked for:
/// when full, drop the expired entries and the misses, and if it is still full, start over.
fn remember(
    resolved: &mut HashMap<(String, String), Resolved>,
    key: (String, String),
    info: Option<RepoInfo>,
) {
    if resolved.len() >= MAX_RESOLVED {
        resolved.retain(|_, (at, i)| at.elapsed() < RESOLVE_TTL && i.is_some());
        if resolved.len() >= MAX_RESOLVED {
            resolved.clear();
        }
    }
    resolved.insert(key, (Instant::now(), info));
}

/// Resolve `owner/name` to a public repository this gateway serves, or the response that says
/// why not. A failed Platform read falls back to the last resolution if it is at most
/// [`RESOLVE_STALE_MAX`] old (a mirror keeps serving through a short outage). A private
/// repository is cached and answered exactly as an absent one.
async fn resolve(state: &AppState, owner: &str, name: &str) -> Result<Target, Box<Response>> {
    let net = state.mirrors.upstream().network();
    let absent = || {
        Metrics::inc(&state.metrics.repo_not_found);
        Box::new(text(
            StatusCode::NOT_FOUND,
            format!("no public repository {owner}/{name} on {net}\n"),
        ))
    };
    if !segment_ok(owner, 64) || !segment_ok(name, 100) {
        return Err(absent());
    }
    // The operator's list first, by the name the request used: no Platform read for it.
    if state.deny.denies_request(owner, name) {
        return Err(Box::new(denied(state, owner, name)));
    }
    let key = (owner.to_string(), name.to_string());
    let cached = state
        .resolved
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&key)
        .cloned();
    let (info, from_stale) = match cached.clone() {
        Some((at, info))
            if at.elapsed()
                < if info.is_some() {
                    RESOLVE_TTL
                } else {
                    RESOLVE_MISS_TTL
                } =>
        {
            (info, false)
        }
        _ => match state.mirrors.upstream().resolve(owner, name).await {
            Ok(info) => {
                state.metrics.upstream(true);
                // As absent, cached alike: a gateway never serves (or confirms) a private
                // repository.
                let info = info.filter(|i| i.public);
                recheck_replaced(state, cached.and_then(|(_, old)| old), info.as_ref());
                remember(
                    &mut state
                        .resolved
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner),
                    key,
                    info.clone(),
                );
                (info, false)
            }
            Err(e) => {
                state.metrics.upstream(false);
                tracing::warn!(error = %format!("{e:#}"), "resolve failed");
                match stale_fallback(cached) {
                    Some((_, info)) => (info, true),
                    None => {
                        return Err(Box::new(text(
                            StatusCode::SERVICE_UNAVAILABLE,
                            "Dash Platform cannot be read right now; try again shortly, or clone with dash:// (git-remote-dash reads Platform directly)\n",
                        )))
                    }
                }
            }
        },
    };
    let Some(info) = info else {
        return Err(absent());
    };
    // Then by what the name resolved to (the repository's id, its owner, either spelling of
    // its name), before the allow check: a listed repository is refused however it is asked
    // for, and whatever mirror this gateway holds of it goes.
    refuse_if_denied(state, &info, owner, name)?;
    settle_deny(state, &info, owner, name).await?;
    let listed = state
        .allowed
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .contains(&info.repo_id);
    if !state.cfg.all_public && !listed {
        return Err(Box::new(text(
            StatusCode::NOT_FOUND,
            format!("{owner}/{name} is not mirrored by this gateway (it serves only the repositories its operator lists)\n"),
        )));
    }
    Ok(Target {
        hidden: state.hidden.hides(&info),
        info,
        stale: from_stale,
    })
}

/// A listed `<DPNS name>/<name>` that has not been resolved to its repository yet (the
/// background pass has not run, or its read failed) could stand for `info`, named by its owner's
/// id: settle it now, or do not serve what cannot be told from a listed repository.
async fn settle_deny(
    state: &AppState,
    info: &RepoInfo,
    owner: &str,
    name: &str,
) -> Result<(), Box<Response>> {
    let unavailable = || {
        Box::new(text(
            StatusCode::SERVICE_UNAVAILABLE,
            "this gateway cannot check its deny list against Dash Platform right now; try again shortly, or clone with dash:// (git-remote-dash reads Platform directly)\n",
        ))
    };
    let unsettled = state.deny.unsettled_for(info);
    if unsettled.is_empty() {
        return Ok(());
    }
    let upstream = state.mirrors.upstream();
    if !state.deny.settle(upstream.as_ref(), unsettled).await {
        return Err(unavailable());
    }
    refuse_if_denied(state, info, owner, name)
}

/// `451` when the deny list names `info`, which a request named `owner/name`; whatever this
/// gateway holds of it goes ([`AppState::drop_denied`]).
fn refuse_if_denied(
    state: &AppState,
    info: &RepoInfo,
    owner: &str,
    name: &str,
) -> Result<(), Box<Response>> {
    if state.deny.denies(info, owner, name) {
        state.drop_denied(&info.repo_id);
        return Err(Box::new(denied(state, owner, name)));
    }
    Ok(())
}

/// `451 Unavailable For Legal Reasons` (RFC 7725): this gateway does not serve `owner/name`.
/// The operator decided that; Dash Platform still holds the repository, and `dash://` still
/// reads it.
fn denied(state: &AppState, owner: &str, name: &str) -> Response {
    Metrics::inc(&state.metrics.denied);
    let mut r = text(
        StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS,
        format!("{owner}/{name} is not served by this gateway (451 Unavailable For Legal Reasons). That is this gateway's operator's decision, not a change to Dash Platform: the repository is still there, and `git clone dash://{owner}/{name}` (git-remote-dash) still works.\n"),
    );
    // A cache in front (Cloudflare) must not keep the refusal: lifting the entry has to take
    // effect at once.
    r.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // RFC 7725 section 3: who blocks.
    let blocked_by = format!("<{}>; rel=\"blocked-by\"", state.cfg.public_base());
    if let Ok(v) = HeaderValue::from_str(&blocked_by) {
        r.headers_mut().insert(header::LINK, v);
    }
    r
}

/// The resolution a request may use while Platform cannot be read: the last one, if it is at
/// most [`RESOLVE_STALE_MAX`] old.
fn stale_fallback(cached: Option<Resolved>) -> Option<Resolved> {
    cached.filter(|(at, _)| at.elapsed() < RESOLVE_STALE_MAX)
}

/// After Platform resolved a name to `now` (or to nothing): a mirror of what the name meant
/// before (`old`, or another repository with the same owner and name: one deleted and created
/// again) is refreshed, so a repository that is gone is proved gone and removed now rather
/// than left on disk, or served again after a restart.
fn recheck_replaced(state: &AppState, old: Option<RepoInfo>, now: Option<&RepoInfo>) {
    let others = now.map_or_else(Vec::new, |n| state.mirrors.find(&n.owner_id, &n.name));
    for slot in old
        .filter(|o| state.mirrors.known(&o.repo_id))
        .map(|o| state.mirrors.slot(&o))
        .into_iter()
        .chain(others)
    {
        if now.is_none_or(|n| n.repo_id != slot.repo.repo_id) {
            state.mirrors.trigger(&slot);
        }
    }
}

/// The mirror of `repo`, ready to serve, or the response that says why not. Starting a new
/// mirror counts against the client's hourly allowance.
async fn ready_mirror(
    state: &AppState,
    ip: IpAddr,
    repo: &RepoInfo,
) -> Result<Arc<Slot>, Box<Response>> {
    if !state.mirrors.known(&repo.repo_id) {
        if let Err(wait) = state.new_mirror_rate.check(ip) {
            Metrics::inc(&state.metrics.rate_limited);
            return Err(Box::new(too_many(
                wait,
                "too many new mirrors started from your address; try again later\n",
            )));
        }
    }
    let slot = state.mirrors.slot(repo);
    match state
        .mirrors
        .ready(&slot, Duration::from_secs(state.cfg.cold_wait_secs))
        .await
    {
        Ok(()) => Ok(slot),
        Err(u) => Err(Box::new(refused(state, &u))),
    }
}

/// [`unavailable`], counting a repository proved gone as not found.
fn refused(state: &AppState, u: &Unavailable) -> Response {
    if *u == Unavailable::Gone {
        Metrics::inc(&state.metrics.repo_not_found);
    }
    unavailable(u)
}

/// The answer when `slot` was ready a moment ago and serves nothing now: removed because
/// Platform proved its repository gone (`404`), or evicted (try again).
fn not_served(state: &AppState, slot: &Slot) -> Response {
    refused(
        state,
        &if slot.gone() {
            Unavailable::Gone
        } else {
            Unavailable::Pending
        },
    )
}

fn unavailable(u: &Unavailable) -> Response {
    match u {
        Unavailable::Pending => {
            let mut r = text(
                StatusCode::SERVICE_UNAVAILABLE,
                "this repository is being mirrored from Dash Platform for the first time; try again in a minute (or clone with dash://)\n",
            );
            r.headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("30"));
            r
        }
        Unavailable::TooLarge { bytes, cap } => text(
            StatusCode::FORBIDDEN,
            format!(
                "this repository ({} MiB) is larger than this gateway mirrors ({} MiB); clone it with dash://\n",
                bytes >> 20,
                cap >> 20
            ),
        ),
        Unavailable::Failed(_) => text(
            StatusCode::SERVICE_UNAVAILABLE,
            "this repository cannot be mirrored right now (Dash Platform or its storage is unreachable); clone it with dash://\n",
        ),
        Unavailable::Gone => text(
            StatusCode::NOT_FOUND,
            "this repository is no longer on Dash Platform\n",
        ),
    }
}

#[derive(Debug, Deserialize)]
struct ServiceQuery {
    service: Option<String>,
}

async fn info_refs(
    State(state): St,
    ClientIp(ip): ClientIp,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<ServiceQuery>,
    headers: HeaderMap,
) -> Response {
    Metrics::inc(&state.metrics.requests_git);
    match q.service.as_deref() {
        Some("git-upload-pack") => {}
        Some("git-receive-pack") => return read_only().await,
        _ => {
            return text(
                StatusCode::FORBIDDEN,
                "this gateway speaks git's smart HTTP protocol only (git 1.6.6 or newer)\n",
            )
        }
    }
    let Target { info, stale, .. } = match resolve(&state, &owner, repo_name(&repo)).await {
        Ok(t) => t,
        Err(r) => return *r,
    };
    let slot = match ready_mirror(&state, ip, &info).await {
        Ok(s) => s,
        Err(r) => return *r,
    };
    let Some(guard) = state.mirrors.checkout(&slot) else {
        return not_served(&state, &slot);
    };
    let req = BackendRequest {
        method: "GET".into(),
        path_info: format!("/{}.git/info/refs", info.repo_id),
        query: "service=git-upload-pack".into(),
        git_protocol: header_str(&headers, "git-protocol"),
        ..BackendRequest::default()
    };
    match git_http::serve(
        &state.mirrors,
        Arc::clone(&state.metrics),
        req,
        vec![Box::new(guard)],
        Duration::from_secs(60),
    )
    .await
    {
        Ok(r) => mark_mirror(r, &slot, stale),
        Err(e) => {
            tracing::warn!(error = %format!("{e:#}"), "info/refs failed");
            text(
                StatusCode::INTERNAL_SERVER_ERROR,
                "the mirror could not be read\n",
            )
        }
    }
}

fn header_str(h: &HeaderMap, name: &str) -> Option<String> {
    h.get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

async fn upload_pack(
    State(state): St,
    ClientIp(ip): ClientIp,
    Path((owner, repo)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    Metrics::inc(&state.metrics.requests_git);
    let Target { info, stale, .. } = match resolve(&state, &owner, repo_name(&repo)).await {
        Ok(t) => t,
        Err(r) => return *r,
    };
    if let Err(wait) = state.clone_rate.check(ip) {
        Metrics::inc(&state.metrics.rate_limited);
        return too_many(wait, "too many clones from your address; slow down\n");
    }
    // The client's own slot bounds how many bodies it can have in flight; a client that
    // trickles its body holds only that, and the gateway's slots are taken once the body is in
    // and the mirror is ready.
    let Some(client_permit) = state.clone_per_client.acquire(ip) else {
        Metrics::inc(&state.metrics.rate_limited);
        return too_many(
            Duration::from_secs(10),
            "too many clones at once from your address\n",
        );
    };
    let body = match tokio::time::timeout(
        UPLOAD_PACK_BODY_TIMEOUT,
        axum::body::to_bytes(body, MAX_UPLOAD_PACK_REQUEST),
    )
    .await
    {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => return text(StatusCode::PAYLOAD_TOO_LARGE, "request too large\n"),
        Err(_) => {
            return text(
                StatusCode::REQUEST_TIMEOUT,
                "the request body took too long\n",
            )
        }
    };
    let slot = match ready_mirror(&state, ip, &info).await {
        Ok(s) => s,
        Err(r) => return *r,
    };
    let Ok(global_permit) = Arc::clone(&state.clones).try_acquire_owned() else {
        Metrics::inc(&state.metrics.rate_limited);
        let mut r = text(
            StatusCode::SERVICE_UNAVAILABLE,
            "this gateway is busy; try again shortly (or clone with dash://)\n",
        );
        r.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("10"));
        return r;
    };
    let Some(guard) = state.mirrors.checkout(&slot) else {
        return not_served(&state, &slot);
    };
    Metrics::inc(&state.metrics.upload_packs);
    let req = BackendRequest {
        method: "POST".into(),
        path_info: format!("/{}.git/git-upload-pack", info.repo_id),
        query: String::new(),
        content_type: header_str(&headers, "content-type"),
        content_encoding: header_str(&headers, "content-encoding"),
        git_protocol: header_str(&headers, "git-protocol"),
        body,
    };
    match git_http::serve(
        &state.mirrors,
        Arc::clone(&state.metrics),
        req,
        vec![
            Box::new(guard),
            Box::new(client_permit),
            Box::new(global_permit),
        ],
        Duration::from_secs(state.cfg.serve_timeout_secs),
    )
    .await
    {
        Ok(r) => mark_mirror(r, &slot, stale),
        Err(e) => {
            tracing::warn!(error = %format!("{e:#}"), "upload-pack failed");
            text(
                StatusCode::INTERNAL_SERVER_ERROR,
                "the mirror could not be read\n",
            )
        }
    }
}

async fn read_only() -> Response {
    text(
        StatusCode::FORBIDDEN,
        "this gateway is a read-only mirror; push with dash:// (git-remote-dash signs your push to Dash Platform)\n",
    )
}

async fn manifest_route(
    State(state): St,
    ClientIp(ip): ClientIp,
    Path((owner, repo)): Path<(String, String)>,
) -> Response {
    Metrics::inc(&state.metrics.requests_other);
    let Target { info, stale, .. } = match resolve(&state, &owner, repo_name(&repo)).await {
        Ok(t) => t,
        Err(r) => return *r,
    };
    let slot = match ready_mirror(&state, ip, &info).await {
        Ok(s) => s,
        Err(r) => return *r,
    };
    let Some(m) = slot.manifest() else {
        return not_served(&state, &slot);
    };
    let body = serde_json::to_string_pretty(&*m).unwrap_or_default();
    mark_mirror(
        (
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::CACHE_CONTROL, "public, max-age=30"),
            ],
            body,
        )
            .into_response(),
        &slot,
        stale,
    )
}

async fn repo_page(State(state): St, Path((owner, repo)): Path<(String, String)>) -> Response {
    Metrics::inc(&state.metrics.requests_other);
    let name = repo_name(&repo);
    if !segment_ok(&owner, 64) || !segment_ok(name, 100) {
        return text(StatusCode::NOT_FOUND, "not found\n");
    }
    if !state.deny.is_empty() {
        if state.deny.denies_request(&owner, name) {
            return denied(&state, &owner, name);
        }
        match resolve(&state, &owner, name).await {
            Err(r)
                if matches!(
                    r.status(),
                    StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS | StatusCode::SERVICE_UNAVAILABLE
                ) =>
            {
                return *r;
            }
            Ok(_) | Err(_) => {}
        }
    }
    (
        StatusCode::FOUND,
        [(
            header::LOCATION,
            format!("{}/{owner}/{name}", state.cfg.web_base()),
        )],
    )
        .into_response()
}

/// `r`, cacheable for `max_age` seconds.
fn respond(r: Rendered, max_age: u64) -> Response {
    (
        [
            (header::CONTENT_TYPE, r.content_type.to_string()),
            (header::CACHE_CONTROL, format!("public, max-age={max_age}")),
        ],
        r.body,
    )
        .into_response()
}

/// A cached render: fresh from the cache, else rendered now, else (Platform failing) the stale
/// copy, else `fallback`.
async fn cached<F, Fut>(
    state: &AppState,
    key: String,
    render: F,
    fallback: impl FnOnce() -> Option<Rendered>,
) -> Response
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<Rendered>>,
{
    let ttl = state.renders.ttl().as_secs();
    let expired = match state.renders.get(&key) {
        Lookup::Fresh(r) => return respond(r, ttl),
        Lookup::Stale(r, age) => Some((r, age)),
        Lookup::Miss => None,
    };
    match render().await {
        Ok(r) => {
            state.metrics.upstream(true);
            state.renders.put(key, r.clone());
            respond(r, ttl)
        }
        Err(e) => {
            state.metrics.upstream(false);
            tracing::warn!(error = %format!("{e:#}"), "render failed");
            if let Some((r, age)) = expired {
                Metrics::inc(&state.metrics.stale_renders);
                return mark_stale(respond(r, 60), age);
            }
            match fallback() {
                Some(r) => respond(r, 60),
                None => text(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Dash Platform cannot be read right now; try again shortly\n",
                ),
            }
        }
    }
}

#[derive(Debug, Deserialize)]
struct BadgeQuery {
    branch: Option<String>,
}

fn svg_rendered(b: &Badge) -> Rendered {
    Rendered {
        content_type: "image/svg+xml; charset=utf-8",
        body: Bytes::from(badge::svg(b)),
    }
}

async fn badge_route(
    State(state): St,
    Path((owner, name, file)): Path<(String, String, String)>,
    Query(q): Query<BadgeQuery>,
) -> Response {
    Metrics::inc(&state.metrics.requests_badge);
    let Some((kind, ext)) = file.rsplit_once('.') else {
        return text(
            StatusCode::NOT_FOUND,
            "badges are <kind>.svg or <kind>.json\n",
        );
    };
    let (Some(kind), true) = (Kind::parse(kind), matches!(ext, "svg" | "json")) else {
        return text(
            StatusCode::NOT_FOUND,
            "badge kinds: stars, ci, release, issues (.svg or .json)\n",
        );
    };
    let json = ext == "json";
    let ttl = state.cfg.render_ttl_secs;
    let to_rendered = move |b: &Badge| {
        if json {
            Rendered {
                content_type: "application/json",
                body: Bytes::from(badge::endpoint_json(b, ttl)),
            }
        } else {
            svg_rendered(b)
        }
    };
    let label = match kind {
        Kind::Stars => "stars",
        Kind::Ci => "checks",
        Kind::Release => "release",
        Kind::Issues => "issues",
    };
    let info = match resolve(&state, &owner, &name).await {
        Ok(t) => t.info,
        Err(r) => {
            // Platform failing (503) is not a missing repository (404).
            let status = r.status();
            let b = match status {
                StatusCode::SERVICE_UNAVAILABLE => Badge::unavailable(label),
                StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS => {
                    Badge::new("dash forge", "not served here", "lightgrey")
                }
                _ => Badge::new("dash forge", "repo not found", "lightgrey"),
            };
            let mut resp = respond(to_rendered(&b), 60);
            *resp.status_mut() = status;
            if status == StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS {
                // The refusal's own headers: not cacheable, and who blocks.
                resp.headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                if let Some(link) = r.headers().get(header::LINK) {
                    resp.headers_mut().insert(header::LINK, link.clone());
                }
            }
            return cors(resp);
        }
    };
    let Ok(branch) = badge_branch(&state, &info, kind, q.branch).await else {
        let b = Badge::new("checks", "no branch", "lightgrey");
        return cors(respond(to_rendered(&b), ttl));
    };
    let key = format!(
        "badge:{}:{file}:{}",
        info.repo_id,
        branch.as_deref().unwrap_or("")
    );
    let s = Arc::clone(&state);
    let resp = cached(
        &state,
        key,
        || async move {
            let up = s.mirrors.upstream();
            let b = match kind {
                Kind::Stars => Badge::new("stars", up.stars(&info).await?.to_string(), "blue"),
                Kind::Issues => badge::issues(&up.open_issues(&info).await?),
                Kind::Release => match up.releases(&info).await?.into_iter().find(|r| !r.yanked) {
                    Some(r) => Badge::new("release", r.tag, "blue"),
                    None => Badge::new("release", "none", "lightgrey"),
                },
                Kind::Ci => {
                    let tip = branch_tip(&s, &info, branch.as_deref()).await?;
                    match tip {
                        Some(oid) => badge::ci(&up.checks(&info, &oid).await?),
                        None => Badge::new("checks", "no branch", "lightgrey"),
                    }
                }
            };
            Ok(to_rendered(&b))
        },
        || Some(to_rendered(&Badge::unavailable(label))),
    )
    .await;
    cors(resp)
}

/// The `?branch=` a badge reads: only the checks badge reads one, and only a servable name.
/// `Err` when the repository has no such branch, which is known without a render (or a cache
/// entry, or a Platform read) per name.
async fn badge_branch(
    state: &AppState,
    info: &RepoInfo,
    kind: Kind,
    branch: Option<String>,
) -> Result<Option<String>, ()> {
    let Some(b) = branch
        .filter(|b| kind == Kind::Ci && crate::mirror::servable_ref(&format!("refs/heads/{b}")))
    else {
        return Ok(None);
    };
    match repo_tips(state, info).await {
        Ok(t) if !t.tips.contains_key(&format!("refs/heads/{b}")) => Err(()),
        // Platform failing: render as usual, so a stale render can still answer.
        _ => Ok(Some(b)),
    }
}

/// The tip of `branch` (default: the default branch), from [`repo_tips`].
async fn branch_tip(
    state: &AppState,
    info: &RepoInfo,
    branch: Option<&str>,
) -> anyhow::Result<Option<String>> {
    let t = repo_tips(state, info).await?;
    let want = branch
        .or(t.default_branch.as_deref())
        .map_or_else(|| "refs/heads/main".into(), |b| format!("refs/heads/{b}"));
    Ok(t.tips.get(&want).cloned())
}

/// `info`'s tips: from the mirror's manifest when it has one, else from a proved snapshot read
/// at most once per render TTL.
async fn repo_tips(state: &AppState, info: &RepoInfo) -> anyhow::Result<Arc<RepoTips>> {
    if state.mirrors.known(&info.repo_id) {
        if let Some(m) = state.mirrors.slot(info).manifest() {
            return Ok(Arc::new(RepoTips {
                default_branch: m.default_branch.clone(),
                tips: m
                    .refs
                    .iter()
                    .map(|r| (r.name.clone(), r.oid.clone()))
                    .collect(),
            }));
        }
    }
    let ttl = state.renders.ttl();
    let cached = state
        .tips
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&info.repo_id)
        .filter(|(at, _)| at.elapsed() < ttl)
        .map(|(_, t)| Arc::clone(t));
    if let Some(t) = cached {
        return Ok(t);
    }
    let Some(snap) = state.mirrors.upstream().snapshot(info).await? else {
        state.forget(&info.repo_id);
        anyhow::bail!("{} is no longer on Dash Platform", info.repo_id);
    };
    let t = Arc::new(RepoTips {
        tips: snap.tips(),
        default_branch: snap.default_branch,
    });
    let mut all = state.tips.lock().unwrap_or_else(PoisonError::into_inner);
    if all.len() >= MAX_TIPS {
        all.retain(|_, (at, _)| at.elapsed() < ttl);
        if all.len() >= MAX_TIPS {
            all.clear();
        }
    }
    all.insert(info.repo_id.clone(), (Instant::now(), Arc::clone(&t)));
    Ok(t)
}

/// `s` percent-encoded as one URL path segment.
fn path_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

async fn feed_route(
    State(state): St,
    ClientIp(ip): ClientIp,
    Path((owner, name, file)): Path<(String, String, String)>,
) -> Response {
    Metrics::inc(&state.metrics.requests_feed);
    let Some(kind) = file.strip_suffix(".atom") else {
        return text(
            StatusCode::NOT_FOUND,
            "feeds: releases.atom, commits.atom, issues.atom\n",
        );
    };
    if !matches!(kind, "releases" | "commits" | "issues") {
        return text(
            StatusCode::NOT_FOUND,
            "feeds: releases.atom, commits.atom, issues.atom\n",
        );
    }
    let Target { info, stale, .. } = match resolve(&state, &owner, &name).await {
        Ok(t) => t,
        Err(r) => return *r,
    };
    // The commit feed reads the mirror (git log), so it needs one.
    let slot = if kind == "commits" {
        match ready_mirror(&state, ip, &info).await {
            Ok(s) => Some(s),
            Err(r) => return *r,
        }
    } else {
        None
    };
    let (owner_key, _) = canonical_owner(&info, &owner);
    let web = format!("{}/{owner_key}/{name}", state.cfg.web_base());
    let net = state.mirrors.upstream().network();
    let feed_id = format!("urn:dash-forge:{net}:{}:{kind}", info.repo_id);
    let self_url = format!("{}/feed/{owner_key}/{name}/{file}", state.cfg.public_base());
    let key = format!("feed:{}:{kind}:{owner_key}", info.repo_id);
    let s = Arc::clone(&state);
    let kind = kind.to_string();
    let mirror = slot.clone();
    let resp = cached(
        &state,
        key,
        || async move {
            let entries = feed_entries(&s, &info, &kind, slot, &web, &net).await?;
            let xml = Feed {
                id: feed_id,
                title: format!("{owner_key}/{name} {kind}"),
                self_url,
                link: web,
                entries,
            }
            .render();
            Ok(Rendered {
                content_type: "application/atom+xml; charset=utf-8",
                body: Bytes::from(xml),
            })
        },
        || None,
    )
    .await;
    // The commit feed is the mirror's log: as stale as the mirror (a stale render says so
    // already).
    cors(match mirror {
        Some(slot) if !resp.headers().contains_key(STALE_HEADER) => mark_mirror(resp, &slot, stale),
        _ => resp,
    })
}

/// A feed's entries, newest first. `web` is the repository's page; the commit feed reads the
/// mirror `slot` (`git log` of `HEAD`).
async fn feed_entries(
    s: &AppState,
    info: &RepoInfo,
    kind: &str,
    slot: Option<Arc<Slot>>,
    web: &str,
    net: &str,
) -> anyhow::Result<Vec<Entry>> {
    let up = s.mirrors.upstream();
    Ok(match kind {
        "releases" => up
            .releases(info)
            .await?
            .into_iter()
            .map(|r| Entry {
                id: format!("urn:dash-forge:{net}:release:{}", r.document_id),
                title: format!(
                    "{}{}",
                    if r.name.is_empty() { &r.tag } else { &r.name },
                    if r.yanked { " (yanked)" } else { "" }
                ),
                link: format!("{web}/releases/tag/{}", path_segment(&r.tag)),
                updated_ms: r.created_at,
                author: None,
                content: (!r.notes.is_empty()).then(|| badge::clip(&r.notes, 4000)),
            })
            .take(FEED_ENTRIES)
            .collect(),
        "issues" => up
            .issues(info, FEED_ENTRIES)
            .await?
            .into_iter()
            .map(|i| Entry {
                id: format!("urn:dash-forge:{net}:issue:{}", i.document_id),
                title: format!("#{} {}", i.number, i.title),
                link: format!("{web}/issues/{}", i.number),
                updated_ms: i.created_at,
                author: Some(og::short_owner(&i.author)),
                content: None,
            })
            .collect(),
        _ => {
            let slot = slot.ok_or_else(|| anyhow::anyhow!("a commit feed needs a mirror"))?;
            let guard = s
                .mirrors
                .checkout(&slot)
                .ok_or_else(|| anyhow::anyhow!("the mirror was evicted"))?;
            let mut c = s.mirrors.git(&guard.slot().dir);
            c.args([
                "log",
                "-n",
                &FEED_ENTRIES.to_string(),
                feed::LOG_FORMAT,
                "HEAD",
                "--",
            ]);
            let out = tokio::time::timeout(Duration::from_secs(30), c.output()).await??;
            let log = if out.status.success() {
                feed::parse_log(&String::from_utf8_lossy(&out.stdout))
            } else {
                Vec::new()
            };
            log.into_iter()
                .map(|c| Entry {
                    id: format!("urn:dash-forge:{net}:commit:{}", c.oid),
                    title: if c.subject.is_empty() {
                        c.oid.clone()
                    } else {
                        c.subject
                    },
                    link: format!("{web}/commit/{}", c.oid),
                    updated_ms: c.time.saturating_mul(1000),
                    author: Some(c.author),
                    content: None,
                })
                .collect()
        }
    })
}

/// The site the cards name (`forge.dashhq.org`): the web app's host.
fn site(cfg: &Config) -> String {
    cfg.web_base()
        .split("://")
        .nth(1)
        .unwrap_or_default()
        .to_string()
}

/// A repo id the web app's `?repo=` pin can hold (base58, the length of a 32-byte id).
fn pin_ok(s: &str) -> bool {
    (32..=50).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() && !b"0OIl".contains(&b))
}

/// Canonical cache-key owner and display owner for a resolved repository.
/// Identity ids stay exact (case-sensitive base58); DPNS names are lowercased with `.dash`
/// stripped so `Alice`/`aLice`/`alice.dash` share one cache entry and deterministic card/feed
/// spelling without letting a lookalike spelling (`a1ice`) poison another spelling's cached render.
fn canonical_owner(info: &RepoInfo, owner: &str) -> (String, String) {
    if owner == info.owner_id || forge_core::resolve::looks_like_identity_id(owner) {
        (info.owner_id.clone(), og::short_owner(&info.owner_id))
    } else {
        let lower = owner.to_ascii_lowercase();
        let label = lower.strip_suffix(".dash").unwrap_or(&lower);
        (label.to_string(), og::short_owner(label))
    }
}

/// `GET /og/<owner>/<name>[/<rest>][.png]`: a share link's page or card image. The path after
/// the repository mirrors the web app's short URLs (`issues/7`, `pull/7/files`, `tree/main/src`)
/// and is read raw, still percent-encoded, so `tree/feature%2Fx` reaches the web app as written.
async fn og_route(State(state): St, ClientIp(ip): ClientIp, uri: axum::http::Uri) -> Response {
    Metrics::inc(&state.metrics.requests_og);
    let path = uri.path().strip_prefix("/og/").unwrap_or_default();
    let (owner, rest) = path.split_once('/').unwrap_or((path, ""));
    let (name, rest) = rest.split_once('/').unwrap_or((rest, ""));
    if rest.is_empty() {
        if let Some(name) = name.strip_suffix(".png") {
            return repo_png(&state, ip, owner, name).await;
        }
    }
    let share = og::parse_share(rest).filter(|_| segment_ok(owner, 64) && segment_ok(name, 100));
    let Some(share) = share else {
        return text(StatusCode::NOT_FOUND, "not a Dash Forge share link\n");
    };
    // `?repo=<id>`, the web app's pin to one exact repository, is carried on to it (the first
    // one that is an id; base58 needs no decoding). Any other query is dropped, never refused:
    // an unfurler must get its card whatever a link picked up on the way.
    let pin = uri
        .query()
        .unwrap_or_default()
        .split('&')
        .filter_map(|kv| kv.strip_prefix("repo="))
        .find(|p| pin_ok(p))
        .map(str::to_string);
    match share {
        og::Share::ItemImage(kind, n) => item_png(&state, ip, owner, name, kind, n).await,
        og::Share::Item(kind, n) => {
            share_page(&state, owner, name, rest, Some((kind, n)), pin.as_deref()).await
        }
        og::Share::Repo => share_page(&state, owner, name, rest, None, pin.as_deref()).await,
    }
}

/// `value`, cached in the render cache as JSON under `key`: fresh, else read now, else (the read
/// failing) the expired copy with its age. `None` when nothing could be read. A preview's data is
/// cached rather than its page, so a page for any view of a repository (whose path the page
/// repeats) costs no Platform read beyond the one per TTL its data takes.
async fn cached_data<T, F, Fut>(
    state: &AppState,
    key: String,
    read: F,
) -> Option<(T, Option<Duration>)>
where
    T: serde::Serialize + serde::de::DeserializeOwned,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<T>>,
{
    let parse = |r: &Rendered| serde_json::from_slice::<T>(&r.body).ok();
    let expired = match state.renders.get(&key) {
        Lookup::Fresh(r) => match parse(&r) {
            Some(v) => return Some((v, None)),
            None => None,
        },
        Lookup::Stale(r, age) => parse(&r).map(|v| (v, age)),
        Lookup::Miss => None,
    };
    match read().await {
        Ok(v) => {
            state.metrics.upstream(true);
            if let Ok(body) = serde_json::to_vec(&v) {
                state.renders.put(
                    key,
                    Rendered {
                        content_type: "application/json",
                        body: Bytes::from(body),
                    },
                );
            }
            Some((v, None))
        }
        Err(e) => {
            state.metrics.upstream(false);
            tracing::warn!(error = %format!("{e:#}"), "preview read failed");
            let (v, age) = expired?;
            Metrics::inc(&state.metrics.stale_renders);
            Some((v, Some(age)))
        }
    }
}

/// Issue or pull request `n` of `info` as a card shows it (`None`: nothing of it is shown).
async fn item_data(
    state: &Arc<AppState>,
    info: &RepoInfo,
    kind: ItemKind,
    n: u32,
) -> Option<(Option<Item>, Option<Duration>)> {
    // Issues and pull requests share one dense sequence, so a number above the repository's
    // count has no item and costs no read of one (a walk over fresh numbers would otherwise
    // read each).
    if let Some(total) = state.item_total(info, n).await {
        if u64::from(n) > total {
            Metrics::inc(&state.metrics.items_beyond_count);
            return Some((None, None));
        }
    }
    let key = format!("og:{}:item:{}:{n}", info.repo_id, kind.segment());
    let up = state.mirrors.upstream();
    cached_data(state, key, || async move { up.item(info, kind, n).await }).await
}

/// The share page of `owner/name` and the view `rest` names: HTTP 200 with the card's tags for
/// every client (an unfurler must never get a redirect), whatever the repository or item is. A
/// private, absent or unlisted repository, and one Platform cannot resolve now, gets the site's
/// own card, as alike as their 404s elsewhere; a members-only, hidden or absent item gets a card
/// naming only its repository, kind and number. The page sends people to the same path on the
/// web app (`GATEWAY_WEB_URL`, never the request's host).
async fn share_page(
    state: &Arc<AppState>,
    owner: &str,
    name: &str,
    rest: &str,
    item: Option<(ItemKind, u32)>,
    pin: Option<&str>,
) -> Response {
    let public = state.cfg.public_base();
    let web = state.cfg.web_base();
    let mut suffix = if rest.is_empty() {
        String::new()
    } else {
        format!("/{rest}")
    };
    if let Some(p) = pin {
        let _ = write!(suffix, "?repo={p}");
    }
    let url = format!("{public}/og/{owner}/{name}{suffix}");
    let target = format!("{web}/{owner}/{name}{suffix}");
    let mut ttl = state.renders.ttl().as_secs();
    let info = match resolve(state, owner, name).await {
        Ok(t) => {
            if t.stale {
                // Resolved from before Platform stopped answering: cacheable briefly only.
                ttl = ttl.min(60);
            }
            if t.hidden {
                // Curation: the site's own card, naming nothing of the repository.
                return page_response(&og::Page::site(&web, url, target), ttl, None);
            }
            t.info
        }
        // The operator's refusal is said as it is, not dressed as a site card.
        Err(r) if r.status() == StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS => return *r,
        Err(r) => {
            let max_age = if r.status() == StatusCode::NOT_FOUND {
                ttl
            } else {
                60
            };
            return page_response(&og::Page::site(&web, url, target), max_age, None);
        }
    };
    let label = format!("{}/{name}", og::short_owner(owner));
    let repo_image = format!("{public}/og/{owner}/{name}.png");
    let (page, read) = if let Some((kind, n)) = item {
        let read = item_data(state, &info, kind, n).await;
        let item = read.as_ref().and_then(|(i, _)| i.as_ref());
        let image = if item.is_some() {
            format!("{public}/og/{owner}/{name}/{}/{n}.png", kind.segment())
        } else {
            repo_image
        };
        let page = og::Page::item(&label, kind, n, item, image, url, target);
        (page, read.map(|(_, age)| age))
    } else {
        let up = state.mirrors.upstream();
        let key = format!("og:{}:about", info.repo_id);
        let read = cached_data(state, key, || async { up.description(&info).await }).await;
        let desc = read.as_ref().map_or("", |(d, _)| d.as_str());
        let page = og::Page::repo(&label, desc, repo_image, url, target);
        (page, read.map(|(_, age)| age))
    };
    let (max_age, data_age) = match read {
        Some(None) => (ttl, None),
        Some(age) => (ttl.min(60), age),
        None => (ttl.min(60), None),
    };
    page_response(&page, max_age, data_age)
}

/// A share page, cacheable for `max_age` seconds, marked stale when built from data `stale` old.
fn page_response(page: &og::Page, max_age: u64, stale: Option<Duration>) -> Response {
    let mut r = respond(
        Rendered {
            content_type: "text/html; charset=utf-8",
            body: Bytes::from(og::page_html(page)),
        },
        max_age,
    );
    r.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(og::PAGE_CSP),
    );
    match stale {
        Some(age) => mark_stale(r, age),
        None => r,
    }
}

/// `GET /og/<owner>/<name>.png`: the repository's card.
async fn repo_png(state: &Arc<AppState>, ip: IpAddr, owner: &str, name: &str) -> Response {
    match resolve(state, owner, name).await {
        Ok(t) if t.hidden => site_card(state),
        Ok(t) => repo_png_of(state, ip, t.info, owner).await,
        Err(r) => *r,
    }
}

/// The site's own card image (the web app's `og.png`), for a repository the curation list
/// hides.
fn site_card(state: &AppState) -> Response {
    (
        StatusCode::FOUND,
        [
            (header::LOCATION, format!("{}/og.png", state.cfg.web_base())),
            (
                header::CACHE_CONTROL,
                format!("public, max-age={}", state.renders.ttl().as_secs()),
            ),
        ],
    )
        .into_response()
}

/// [`repo_png`] of the resolved `info`.
async fn repo_png_of(state: &Arc<AppState>, ip: IpAddr, info: RepoInfo, owner: &str) -> Response {
    let (owner_key, owner_label) = canonical_owner(&info, owner);
    let key = format!("og:{}:{owner_key}:true", info.repo_id);
    let ttl = state.renders.ttl().as_secs();
    let expired = match state.renders.get(&key) {
        Lookup::Fresh(r) => return respond(r, ttl),
        Lookup::Stale(r, age) => Some((r, age)),
        Lookup::Miss => None,
    };
    if let Err(wait) = state.png_rate.check(ip) {
        if let Some((r, age)) = expired {
            Metrics::inc(&state.metrics.stale_renders);
            return mark_stale(respond(r, 60), age);
        }
        Metrics::inc(&state.metrics.rate_limited);
        return too_many(
            wait,
            "too many preview renders from your address; slow down\n",
        );
    }
    let up = state.mirrors.upstream();
    let description = match up.description(&info).await {
        Ok(d) => {
            state.metrics.upstream(true);
            d
        }
        Err(e) => {
            state.metrics.upstream(false);
            tracing::warn!(error = %format!("{e:#}"), "render failed");
            if let Some((r, age)) = expired {
                Metrics::inc(&state.metrics.stale_renders);
                return mark_stale(respond(r, 60), age);
            }
            return text(
                StatusCode::SERVICE_UNAVAILABLE,
                "Dash Platform cannot be read right now; try again shortly\n",
            );
        }
    };
    let stars = up.stars(&info).await.ok();
    let default_branch = state
        .mirrors
        .known(&info.repo_id)
        .then(|| state.mirrors.slot(&info).manifest())
        .flatten()
        .and_then(|m| m.default_branch.clone());
    let card = og::Card {
        owner: owner_label,
        name: info.name,
        description,
        stars,
        default_branch,
        site: site(&state.cfg),
    };
    render_cached_png(state, key, og::card_svg(&card), expired, ttl).await
}

/// `GET /og/<owner>/<name>/<issues|pull>/<n>.png`: an issue's or pull request's card, or the
/// repository's when nothing of the item is shown (members-only, hidden, absent).
async fn item_png(
    state: &Arc<AppState>,
    ip: IpAddr,
    owner: &str,
    name: &str,
    kind: ItemKind,
    n: u32,
) -> Response {
    let info = match resolve(state, owner, name).await {
        Ok(t) if t.hidden => return site_card(state),
        Ok(t) => t.info,
        Err(r) => return *r,
    };
    let item = match item_data(state, &info, kind, n).await {
        Some((Some(item), _)) => item,
        Some((None, _)) => return repo_png_of(state, ip, info, owner).await,
        None => {
            return text(
                StatusCode::SERVICE_UNAVAILABLE,
                "Dash Platform cannot be read right now; try again shortly\n",
            )
        }
    };
    let (owner_key, owner_label) = canonical_owner(&info, owner);
    let key = format!("og:{}:{owner_key}:{}:{n}.png", info.repo_id, kind.segment());
    let ttl = state.renders.ttl().as_secs();
    let expired = match state.renders.get(&key) {
        Lookup::Fresh(r) => return respond(r, ttl),
        Lookup::Stale(r, age) => Some((r, age)),
        Lookup::Miss => None,
    };
    if let Err(wait) = state.png_rate.check(ip) {
        if let Some((r, age)) = expired {
            Metrics::inc(&state.metrics.stale_renders);
            return mark_stale(respond(r, 60), age);
        }
        Metrics::inc(&state.metrics.rate_limited);
        return too_many(
            wait,
            "too many preview renders from your address; slow down\n",
        );
    }
    let card = og::ItemCard {
        repo: format!("{owner_label} / {}", info.name),
        kind,
        number: n,
        item,
        site: site(&state.cfg),
    };
    render_cached_png(state, key, og::item_svg(&card), expired, ttl).await
}

/// Render `svg` to a PNG behind [`AppState::png_renders`], store it under `key`, and answer.
/// Concurrency saturation answers `503` (or stale) without marking Platform upstream degraded.
async fn render_cached_png(
    state: &AppState,
    key: String,
    svg: String,
    expired: Option<(Rendered, Duration)>,
    ttl: u64,
) -> Response {
    let Ok(Ok(permit)) = tokio::time::timeout(
        PNG_ACQUIRE_TIMEOUT,
        Arc::clone(&state.png_renders).acquire_owned(),
    )
    .await
    else {
        if let Some((r, age)) = expired {
            Metrics::inc(&state.metrics.stale_renders);
            return mark_stale(respond(r, 60), age);
        }
        let mut r = text(
            StatusCode::SERVICE_UNAVAILABLE,
            "preview renderer is busy; try again shortly\n",
        );
        r.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
        return r;
    };
    match png(state, permit, svg).await {
        Ok(r) => {
            state.renders.put(key, r.clone());
            respond(r, ttl)
        }
        Err(e) => {
            tracing::warn!(error = %format!("{e:#}"), "PNG render failed");
            if let Some((r, age)) = expired {
                Metrics::inc(&state.metrics.stale_renders);
                return mark_stale(respond(r, 60), age);
            }
            text(
                StatusCode::SERVICE_UNAVAILABLE,
                "preview image could not be rendered\n",
            )
        }
    }
}

/// `svg` drawn as a PNG, off the async threads, holding `permit` until rendering finishes.
async fn png(
    s: &AppState,
    permit: tokio::sync::OwnedSemaphorePermit,
    svg: String,
) -> anyhow::Result<Rendered> {
    let fonts = Arc::clone(&s.fonts);
    let png = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        og::render_png(&svg, fonts)
    })
    .await??;
    Ok(Rendered {
        content_type: "image/png",
        body: Bytes::from(png),
    })
}

async fn index(State(state): St) -> Response {
    Metrics::inc(&state.metrics.requests_other);
    let net = state.mirrors.upstream().network();
    let base = badge::xml_escape(&state.cfg.public_base());
    let web = badge::xml_escape(&state.cfg.web_base());
    let html = format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dash Forge gateway</title></head>
<body style="font-family:sans-serif;max-width:46rem;margin:2rem auto;line-height:1.5">
<h1>Dash Forge gateway</h1>
<p>A read-only git mirror of public <a href="{web}">Dash Forge</a> repositories on <code>{net}</code>, for tools that only speak plain git.</p>
<pre>git clone {base}/&lt;owner&gt;/&lt;name&gt;.git</pre>
<p>It is optional and never an authority: every repository's <code>forge-manifest.json</code> names the Platform documents behind each ref, and <code>dg verify-mirror {base}/&lt;owner&gt;/&lt;name&gt;.git</code> checks the mirror against Dash Platform with proofs. <code>git clone dash://&lt;owner&gt;/&lt;name&gt;</code> never needs this gateway.</p>
<p>Badges: <code>/badge/&lt;owner&gt;/&lt;name&gt;/{{stars,ci,release,issues}}.svg</code>. Feeds: <code>/feed/&lt;owner&gt;/&lt;name&gt;/{{releases,commits,issues}}.atom</code>. Share links with a preview card: <code>/og/&lt;owner&gt;/&lt;name&gt;</code>, or any short path after it (<code>/og/&lt;owner&gt;/&lt;name&gt;/issues/7</code>, <code>/pull/7</code>), which opens the same page on the web app.</p>
<p>Privacy: client addresses are held in memory for rate limiting only and are never logged. Private repositories are never served. The operator may delist a repository from this gateway (HTTP 451); that never changes what is on Dash Platform, and <code>git clone dash://&lt;owner&gt;/&lt;name&gt;</code> still reads it.</p>
</body></html>"#
    );
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
}

/// Where to report a vulnerability, in the RFC 9116 `security.txt` format. The same fields as
/// `forge-web/public/.well-known/security.txt` (a test keeps them equal); `Canonical` names this
/// gateway's own public URL, and is left out when none is configured.
async fn security_txt(State(state): St) -> Response {
    Metrics::inc(&state.metrics.requests_other);
    let body = security_txt_body(state.cfg.public_url.as_deref());
    (
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=3600"),
        ],
        body,
    )
        .into_response()
}

/// The `security.txt` text; `public_url` is this gateway's `GATEWAY_PUBLIC_URL`.
pub fn security_txt_body(public_url: Option<&str>) -> String {
    let mut out = String::from(
        "Contact: mailto:security@dashhq.org\n\
         Contact: https://github.com/PastaPastaPasta/dash-forge/security/advisories/new\n\
         Expires: 2027-10-16T00:00:00.000Z\n\
         Preferred-Languages: en\n",
    );
    if let Some(u) = public_url.filter(|u| u.starts_with("https://")) {
        let _ = writeln!(
            out,
            "Canonical: {}/.well-known/security.txt",
            u.trim_end_matches('/')
        );
    }
    out.push_str("Policy: https://github.com/PastaPastaPasta/dash-forge/blob/master/SECURITY.md\n");
    out
}

async fn readyz(State(state): St) -> Response {
    let (ok, failed) = state.metrics.upstream_times();
    let ready = match (ok, failed) {
        (_, None) => true,
        (Some(ok), Some(failed)) => ok >= failed,
        (None, Some(_)) => false,
    };
    let g = state.gauges();
    let body = json!({
        "status": if ready { "ok" } else { "degraded" },
        "network": state.mirrors.upstream().network(),
        "platform": if ready { "reachable" } else { "failing" },
        "mirrors": g.mirrors,
        "mirrorsReady": g.mirrors_ready,
        "cacheBytes": g.cache_bytes,
        // The operator's deny list: `off` (no GATEWAY_DENY), `ok`, or `unreadable` (the latest
        // look at the file failed, so the list in force may be out of date).
        "deny": {
            "state": if !state.deny.configured() {
                "off"
            } else if g.deny_unreadable > 0 {
                "unreadable"
            } else {
                "ok"
            },
            "entries": g.deny_entries,
        },
        "version": {
            "crate": VERSION,
            "buildSha": BUILD_SHA.map(str::trim).filter(|s| !s.is_empty() && *s != "unknown"),
        },
    });
    let status = if ready {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

async fn metrics(State(state): St) -> Response {
    (
        [(header::CONTENT_TYPE, "text/plain; version=0.0.4")],
        state.metrics.render(state.gauges()),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_resolution_cache_is_bounded() {
        let hit = |n: usize| {
            Some(RepoInfo {
                repo_id: format!("r{n}"),
                owner_id: "o".into(),
                name: format!("n{n}"),
                public: true,
            })
        };
        let mut m = HashMap::new();
        for n in 0..MAX_RESOLVED {
            let info = if n % 2 == 0 { hit(n) } else { None };
            remember(&mut m, ("o".into(), format!("n{n}")), info);
        }
        assert_eq!(m.len(), MAX_RESOLVED);
        // Full: the misses go, the live hits stay.
        remember(&mut m, ("o".into(), "new".into()), hit(MAX_RESOLVED));
        assert_eq!(m.len(), MAX_RESOLVED / 2 + 1);
        assert!(m.contains_key(&("o".to_string(), "n0".to_string())));
        assert!(!m.contains_key(&("o".to_string(), "n1".to_string())));
        // Full of live hits: it starts over rather than grow.
        let mut m = HashMap::new();
        for n in 0..MAX_RESOLVED {
            remember(&mut m, ("o".into(), format!("n{n}")), hit(n));
        }
        remember(&mut m, ("o".into(), "new".into()), None);
        assert_eq!(m.len(), 1);
    }

    #[test]
    fn a_stale_resolution_is_used_for_an_hour_at_most() {
        let info = Some(RepoInfo {
            repo_id: "R".into(),
            owner_id: "O".into(),
            name: "n".into(),
            public: true,
        });
        let used = |r: Option<Resolved>| stale_fallback(r).map(|(_, i)| i.is_some());
        assert_eq!(used(None), None);
        let ago = |secs| Instant::now().checked_sub(Duration::from_secs(secs));
        let Some(minutes) = ago(600) else { return };
        assert_eq!(used(Some((minutes, info.clone()))), Some(true));
        assert_eq!(used(Some((minutes, None))), Some(false));
        if let Some(hours) = ago(RESOLVE_STALE_MAX.as_secs() + 60) {
            assert_eq!(used(Some((hours, info))), None);
        }
    }

    #[test]
    fn segments_are_checked() {
        assert!(segment_ok("alice", 64));
        assert!(segment_ok("G6D3ejKx", 64));
        assert!(segment_ok("my-repo.rs", 100));
        assert!(!segment_ok("", 64));
        assert!(!segment_ok("..", 64));
        assert!(!segment_ok(".git", 64));
        assert!(!segment_ok("a/b", 64));
        assert!(!segment_ok("a%2Fb", 64));
        assert_eq!(repo_name("x.git"), "x");
        assert_eq!(repo_name("x"), "x");
    }

    #[test]
    fn the_client_address_comes_from_the_trusted_header_only() {
        let mut h = HeaderMap::new();
        h.insert("cf-connecting-ip", "198.51.100.7".parse().unwrap());
        h.insert(
            "x-forwarded-for",
            "203.0.113.1, 198.51.100.8".parse().unwrap(),
        );
        let conn = ConnectInfo(SocketAddr::from(([10, 0, 0, 1], 5000)));
        assert_eq!(
            client_ip(&h, Some(&conn), TrustProxy::None).to_string(),
            "10.0.0.1"
        );
        assert_eq!(
            client_ip(&h, Some(&conn), TrustProxy::Cloudflare).to_string(),
            "198.51.100.7"
        );
        assert_eq!(
            client_ip(&h, Some(&conn), TrustProxy::XForwardedFor).to_string(),
            "198.51.100.8"
        );
        assert_eq!(
            client_ip(&HeaderMap::new(), None, TrustProxy::Cloudflare).to_string(),
            "0.0.0.0"
        );
        // Multiple X-Forwarded-For headers: read the last (proxy-appended) header, not the first.
        let mut multi = HeaderMap::new();
        multi.append("x-forwarded-for", "198.51.100.1".parse().unwrap());
        multi.append(
            "x-forwarded-for",
            "198.51.100.2, 203.0.113.42".parse().unwrap(),
        );
        assert_eq!(
            client_ip(&multi, Some(&conn), TrustProxy::XForwardedFor).to_string(),
            "203.0.113.42"
        );
    }

    #[test]
    fn canonical_owner_normalizes_dpns_variants_and_keeps_ids_exact() {
        let id = "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3";
        let info = RepoInfo {
            repo_id: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2".into(),
            owner_id: id.into(),
            name: "proj".into(),
            public: true,
        };
        let (k0, l0) = canonical_owner(&info, "alice");
        for variant in ["Alice", "aLice", "ALICE", "alice.dash", "Alice.DASH"] {
            let (k, l) = canonical_owner(&info, variant);
            assert_eq!(k, k0, "{variant} must share one cache key");
            assert_eq!(l, l0, "{variant} must share canonical display label");
        }
        // Lookalike spelling must NOT collide with alice's cache key so it cannot poison alice's card/feed.
        assert_ne!(canonical_owner(&info, "a1ice").0, k0);
        // Identity IDs remain case-sensitive exact.
        let (kid, lid) = canonical_owner(&info, id);
        assert_eq!(kid, id);
        assert_eq!(lid, og::short_owner(id));
    }

    #[test]
    fn path_segments_are_encoded() {
        assert_eq!(path_segment("v1.0.0"), "v1.0.0");
        assert_eq!(path_segment("a/b c"), "a%2Fb%20c");
    }
}
