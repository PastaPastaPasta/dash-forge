//! The agent's way out (mixed-visibility DESIGN §4.9, "Network"): an HTTP `CONNECT` proxy in the
//! runner process that lets through the endpoints of the AI service an access notice names and
//! refuses everything else, writing one line per attempt to the job's egress log.
//!
//! The agent's container sits on a Docker network with no route out (`--internal`) and no DNS for
//! outside names; the only thing it reaches is a relay container (socat) on that network and the
//! bridge, which forwards to this proxy. So the allowlist is enforced by where packets can go, not
//! by the agent honouring `HTTPS_PROXY`: an agent that ignores the variable reaches nothing.
//!
//! Only `CONNECT host:port` is served (TLS end to end; the proxy never sees the content). A
//! request in the clear (`GET http://…`) is refused: an endpoint is reached over TLS or not at all.

use std::collections::BTreeMap;
use std::io::{BufRead as _, BufReader, Read as _, Write as _};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context as _, Result};
use base64::Engine as _;

/// How long the proxy waits for a request's head, and for the upstream connection.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);

/// The largest request head read (a `CONNECT` line and its headers).
const MAX_HEAD: usize = 8 * 1024;

/// One endpoint an agent may reach: a host name (lower case) and a port.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Endpoint {
    /// The host, lower case.
    pub host: String,
    /// The port.
    pub port: u16,
}

impl Endpoint {
    /// `host:port` (a host name or an IPv4 address; no scheme, path or user), else `None`.
    pub fn parse(s: &str) -> Option<Self> {
        let (host, port) = s.trim().rsplit_once(':')?;
        let port: u16 = port.parse().ok().filter(|p| *p > 0)?;
        let host = host.to_ascii_lowercase();
        let ok = !host.is_empty()
            && host.len() <= 253
            && host
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-')
            && !host.starts_with(['.', '-'])
            && !host.ends_with(['.', '-']);
        ok.then_some(Self { host, port })
    }
}

impl std::fmt::Display for Endpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.host, self.port)
    }
}

/// How many connections the proxy serves at once; more are refused (and logged).
const MAX_CONNECTIONS: usize = 64;

/// Maximum attempts kept in RAM and written to `egress.log` per job; additional attempts
/// increment an overflow counter instead of growing RAM or disk unboundedly.
pub const MAX_LOG_ENTRIES: usize = 10_000;

/// Username embedded in the per-job `Proxy-Authorization: Basic` credential.
const PROXY_USER: &str = "forge";

/// What the proxy did with one attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// Let through to an allowed endpoint (logged when the tunnel opens, not when it closes).
    Allowed,
    /// Refused: not on the list.
    Denied,
    /// Refused: missing or wrong per-job `Proxy-Authorization` credential.
    Unauthorized,
    /// Refused: not a `CONNECT` (a request in the clear, or not HTTP at all).
    NotConnect,
    /// Allowed, but the endpoint could not be reached.
    Unreachable,
    /// Refused: too many connections at once.
    Busy,
}

impl Verdict {
    fn word(&self) -> &'static str {
        match self {
            Self::Allowed => "allow",
            Self::Denied => "deny",
            Self::Unauthorized => "deny-auth",
            Self::NotConnect => "deny-not-connect",
            Self::Unreachable => "allow-unreachable",
            Self::Busy => "deny-busy",
        }
    }
}

/// One line of the egress log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attempt {
    /// When (ms since 1970).
    pub at: u64,
    /// What was asked for (`host:port`, or what the request named).
    pub target: String,
    /// What the proxy did.
    pub verdict: Verdict,
}

/// Bounded in-memory log state with an overflow counter for omitted attempts.
#[derive(Default)]
struct LogState {
    entries: Vec<Attempt>,
    overflow: u64,
    overflow_noted: bool,
}

/// What the proxy's threads share.
struct Shared {
    allowed: Vec<Endpoint>,
    /// Expected base64-encoded `forge:<token>` credential for `Proxy-Authorization: Basic`.
    expected_basic: String,
    log: Mutex<LogState>,
    max_log_entries: usize,
    log_path: PathBuf,
    next_conn_id: AtomicU64,
    /// The open connections (client and upstream ends), keyed by connection id and removed as
    /// soon as each tunnel finishes so closed sockets never leak file descriptors.
    live: Mutex<BTreeMap<u64, (TcpStream, TcpStream)>>,
    active: AtomicUsize,
    stop: AtomicBool,
}

/// Removes a tunnel's cloned sockets from [`Shared::live`] when the tunnel finishes.
struct LiveGuard<'a> {
    shared: &'a Shared,
    id: u64,
}

impl Drop for LiveGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut live) = self.shared.live.lock() {
            live.remove(&self.id);
        }
    }
}

impl Shared {
    /// Append `a` to the log and its file (`<ms> <verdict> <target>`), up to
    /// `self.max_log_entries`; further attempts increment the overflow counter instead of growing
    /// RAM or disk.
    fn record(&self, a: Attempt) {
        let Ok(mut l) = self.log.lock() else { return };
        if l.entries.len() < self.max_log_entries {
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .append(true)
                .open(&self.log_path)
            {
                let line = format!("{} {} {}\n", a.at, a.verdict.word(), a.target);
                let _ = f.write_all(line.as_bytes());
            }
            l.entries.push(a);
        } else {
            l.overflow = l.overflow.saturating_add(1);
            if !l.overflow_noted {
                l.overflow_noted = true;
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .append(true)
                    .open(&self.log_path)
                {
                    let line = format!("{} log-cap-reached max={}\n", a.at, self.max_log_entries);
                    let _ = f.write_all(line.as_bytes());
                }
            }
        }
    }

    /// Keep clones of `(client, upstream)` under a fresh connection id so [`Proxy::drop`] can
    /// shut them down; dropping the returned guard removes them when `tunnel()` finishes.
    fn hold_pair(&self, client: &TcpStream, upstream: &TcpStream) -> Option<LiveGuard<'_>> {
        let c = client.try_clone().ok()?;
        let u = upstream.try_clone().ok()?;
        let id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut live) = self.live.lock() {
            live.insert(id, (c, u));
        }
        Some(LiveGuard { shared: self, id })
    }
}

/// Create `path` empty with mode `0600` at creation time on Unix.
fn create_log_file(path: &Path) -> Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }
    opts.open(path)
        .with_context(|| format!("writing {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// A running proxy. Dropping it stops it and closes every tunnel it opened.
pub struct Proxy {
    addr: SocketAddr,
    token: String,
    shared: Arc<Shared>,
}

impl Proxy {
    /// Listen at `listen` (`addr:port`, port 0 for any), requiring a fresh random per-job
    /// `Proxy-Authorization: Basic` token, letting through `allowed` only, and logging up to
    /// [`MAX_LOG_ENTRIES`] attempts to `log_path`.
    pub fn start(listen: &str, allowed: Vec<Endpoint>, log_path: &Path) -> Result<Self> {
        Self::start_with_limit(listen, allowed, log_path, MAX_LOG_ENTRIES)
    }

    fn start_with_limit(
        listen: &str,
        allowed: Vec<Endpoint>,
        log_path: &Path,
        max_log_entries: usize,
    ) -> Result<Self> {
        let listener =
            TcpListener::bind(listen).with_context(|| format!("egress proxy: binding {listen}"))?;
        let addr = listener.local_addr()?;
        let token = crate::envs::nonce().context("egress proxy: generating auth token")?;
        let expected_basic =
            base64::engine::general_purpose::STANDARD.encode(format!("{PROXY_USER}:{token}"));
        create_log_file(log_path)?;
        let shared = Arc::new(Shared {
            allowed,
            expected_basic,
            log: Mutex::new(LogState::default()),
            max_log_entries,
            log_path: log_path.to_owned(),
            next_conn_id: AtomicU64::new(1),
            live: Mutex::new(BTreeMap::new()),
            active: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
        });
        {
            let shared = Arc::clone(&shared);
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    if shared.stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(conn) = conn else { continue };
                    if shared.active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                        shared.active.fetch_sub(1, Ordering::SeqCst);
                        let _ = conn.shutdown(Shutdown::Both);
                        shared.record(Attempt {
                            at: crate::run::now_ms(),
                            target: "-".into(),
                            verdict: Verdict::Busy,
                        });
                        continue;
                    }
                    let shared = Arc::clone(&shared);
                    std::thread::spawn(move || {
                        serve(conn, &shared);
                        shared.active.fetch_sub(1, Ordering::SeqCst);
                    });
                }
            });
        }
        Ok(Self {
            addr,
            token,
            shared,
        })
    }

    /// The port it listens on.
    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// The `http://forge:<token>@<host>:<port>` URL for the agent's `HTTPS_PROXY`/`HTTP_PROXY`.
    pub fn proxy_url(&self, host: &str, port: u16) -> String {
        format!("http://{PROXY_USER}:{}@{host}:{port}", self.token)
    }

    /// Every recorded attempt so far (capped at [`MAX_LOG_ENTRIES`]).
    pub fn attempts(&self) -> Vec<Attempt> {
        self.shared
            .log
            .lock()
            .map(|l| l.entries.clone())
            .unwrap_or_default()
    }

    /// How many attempts were omitted after reaching the log cap.
    pub fn overflow(&self) -> u64 {
        self.shared.log.lock().map_or(0, |l| l.overflow)
    }

    #[cfg(test)]
    fn basic_auth_header(&self) -> String {
        format!("Proxy-Authorization: Basic {}", self.shared.expected_basic)
    }

    #[cfg(test)]
    fn live_count(&self) -> usize {
        self.shared.live.lock().map_or(0, |l| l.len())
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        // wake the accept loop so it sees the flag, and end every tunnel still open
        let _ = TcpStream::connect_timeout(&self.addr, Duration::from_millis(200));
        if let Ok(mut live) = self.shared.live.lock() {
            for (c, u) in live.values() {
                let _ = c.shutdown(Shutdown::Both);
                let _ = u.shutdown(Shutdown::Both);
            }
            live.clear();
        }
        let overflow = self.overflow();
        if overflow > 0 {
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .append(true)
                .open(&self.shared.log_path)
            {
                let line = format!(
                    "{} log-overflow-total omitted={overflow}\n",
                    crate::run::now_ms()
                );
                let _ = f.write_all(line.as_bytes());
            }
        }
    }
}

/// Constant-time byte-slice equality (for comparing `Proxy-Authorization` tokens).
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Whether `head` carries a single valid `Proxy-Authorization: Basic <expected_basic>` header.
fn authorized(head: &str, expected_basic: &str) -> bool {
    let mut matched = false;
    for line in head.lines().skip(1) {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if !name.trim().eq_ignore_ascii_case("proxy-authorization") {
            continue;
        }
        if matched {
            // Reject duplicate Proxy-Authorization headers.
            return false;
        }
        let Some((scheme, cred)) = value.trim().split_once(|c: char| c.is_ascii_whitespace())
        else {
            return false;
        };
        if !scheme.eq_ignore_ascii_case("basic") {
            return false;
        }
        if !ct_eq(cred.trim().as_bytes(), expected_basic.as_bytes()) {
            return false;
        }
        matched = true;
    }
    matched
}

/// Serve one connection: read its request head, verify per-job `Proxy-Authorization`, judge it,
/// log it, and either tunnel it or refuse it. A connection that sends nothing (the proxy's own
/// wake-up, a port scan) is not logged.
fn serve(mut client: TcpStream, shared: &Shared) {
    let _ = client.set_read_timeout(Some(HEAD_TIMEOUT));
    let Some(head) = read_head(&client) else {
        return;
    };
    let at = crate::run::now_ms();
    if !authorized(&head, &shared.expected_basic) {
        answer(
            &mut client,
            shared,
            b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"forge-runner\"\r\nContent-Length: 0\r\n\r\n",
            Attempt {
                at,
                target: first_line_target(&head),
                verdict: Verdict::Unauthorized,
            },
        );
        return;
    }
    let target = match connect_target(&head) {
        Request::Connect(t) => t,
        Request::Other => {
            answer(
                &mut client,
                shared,
                b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n",
                Attempt {
                    at,
                    target: first_line_target(&head),
                    verdict: Verdict::NotConnect,
                },
            );
            return;
        }
    };
    let shown = target
        .as_ref()
        .map_or_else(|| first_line_target(&head), ToString::to_string);
    let Some(endpoint) = target.filter(|t| shared.allowed.contains(t)) else {
        answer(
            &mut client,
            shared,
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n",
            Attempt {
                at,
                target: shown,
                verdict: Verdict::Denied,
            },
        );
        return;
    };
    let upstream = (endpoint.host.as_str(), endpoint.port)
        .to_socket_addrs()
        .ok()
        .and_then(|mut addrs| {
            addrs.find_map(|a| TcpStream::connect_timeout(&a, HEAD_TIMEOUT).ok())
        });
    let Some(upstream) = upstream else {
        answer(
            &mut client,
            shared,
            b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n",
            Attempt {
                at,
                target: shown,
                verdict: Verdict::Unreachable,
            },
        );
        return;
    };
    shared.record(Attempt {
        at,
        target: shown,
        verdict: Verdict::Allowed,
    });
    if client
        .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
        .is_err()
    {
        return;
    }
    let _ = client.set_read_timeout(None);
    let Some(_guard) = shared.hold_pair(&client, &upstream) else {
        return;
    };
    if shared.stop.load(Ordering::SeqCst) {
        return;
    }
    tunnel(client, upstream);
}

/// Answer `client` with `response` and log `attempt`.
fn answer(client: &mut TcpStream, shared: &Shared, response: &[u8], attempt: Attempt) {
    let _ = client.write_all(response);
    shared.record(attempt);
}

/// The request head (up to the blank line), or `None` when nothing came.
fn read_head(client: &TcpStream) -> Option<String> {
    let mut r = BufReader::new(client.try_clone().ok()?.take(MAX_HEAD as u64));
    let mut head = String::new();
    loop {
        let mut line = String::new();
        match r.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let end = line == "\r\n" || line == "\n";
                head.push_str(&line);
                if end {
                    break;
                }
            }
        }
    }
    (!head.trim().is_empty()).then_some(head)
}

/// What a request asks for.
enum Request {
    /// `CONNECT`: its target, when it is `host:port` over HTTP/1.x.
    Connect(Option<Endpoint>),
    /// Anything else.
    Other,
}

/// What `head` asks for.
fn connect_target(head: &str) -> Request {
    let mut parts = head.lines().next().unwrap_or_default().split_whitespace();
    if !parts
        .next()
        .is_some_and(|m| m.eq_ignore_ascii_case("CONNECT"))
    {
        return Request::Other;
    }
    let target = parts.next().unwrap_or_default();
    let version_ok = parts.next().is_some_and(|v| v.starts_with("HTTP/1."));
    Request::Connect(Endpoint::parse(target).filter(|_| version_ok))
}

/// What a request's first line names, for the log: its target, cut short and printable.
fn first_line_target(head: &str) -> String {
    let line = head.lines().next().unwrap_or_default();
    let t = line.split_whitespace().nth(1).unwrap_or(line);
    t.chars().filter(char::is_ascii_graphic).take(120).collect()
}

/// Copy bytes both ways until either side closes.
fn tunnel(mut client: TcpStream, mut upstream: TcpStream) {
    let (Ok(mut c2), Ok(mut u2)) = (client.try_clone(), upstream.try_clone()) else {
        return;
    };
    let up = std::thread::spawn(move || {
        let _ = std::io::copy(&mut c2, &mut u2);
        let _ = u2.shutdown(Shutdown::Write);
    });
    let _ = std::io::copy(&mut upstream, &mut client);
    let _ = client.shutdown(Shutdown::Write);
    let _ = up.join();
}

/// A summary of `attempts`: each target once, with its verdict and how many times.
pub fn summary(attempts: &[Attempt]) -> Vec<String> {
    let mut seen: BTreeMap<(String, &'static str), usize> = BTreeMap::new();
    for a in attempts {
        *seen
            .entry((a.target.clone(), a.verdict.word()))
            .or_default() += 1;
    }
    seen.into_iter()
        .map(|((t, v), n)| format!("{v} {t} ×{n}"))
        .collect()
}

/// [`summary`], appending an overflow count when attempts exceeded [`MAX_LOG_ENTRIES`].
pub fn summary_with_overflow(attempts: &[Attempt], overflow: u64) -> Vec<String> {
    let mut out = summary(attempts);
    if overflow > 0 {
        out.push(format!("overflow omitted ×{overflow}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(port: u16, request: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(request.as_bytes()).unwrap();
        let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
        let mut out = vec![0u8; 64];
        let n = s.read(&mut out).unwrap_or(0);
        String::from_utf8_lossy(&out[..n]).into_owned()
    }

    fn wait_for(p: &Proxy, n: usize) -> Vec<Attempt> {
        for _ in 0..100 {
            let a = p.attempts();
            if a.len() >= n {
                return a;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        p.attempts()
    }

    #[test]
    fn endpoints_are_host_and_port_only() {
        assert_eq!(
            Endpoint::parse("API.Example.com:443"),
            Some(Endpoint {
                host: "api.example.com".into(),
                port: 443
            })
        );
        for bad in [
            "api.example.com",
            "https://api.example.com:443",
            "user@api.example.com:443",
            "api.example.com:0",
            "api.example.com:99999",
            ":443",
            "a/b:443",
            "[::1]:443",
        ] {
            assert_eq!(Endpoint::parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn only_listed_endpoints_are_tunnelled_and_every_attempt_is_logged() {
        // an "AI service" on loopback that answers with a greeting
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = upstream.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = upstream.accept() {
                let _ = s.write_all(b"hello from the service");
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("egress.log");
        let allowed = vec![Endpoint::parse(&format!("127.0.0.1:{up_port}")).unwrap()];
        let p = Proxy::start("127.0.0.1:0", allowed, &log).unwrap();

        let auth = p.basic_auth_header();
        let got = ask(
            p.port(),
            &format!("CONNECT 127.0.0.1:{up_port} HTTP/1.1\r\nHost: x\r\n{auth}\r\n\r\n"),
        );
        assert!(got.starts_with("HTTP/1.1 200"), "{got}");
        let got = ask(
            p.port(),
            &format!("CONNECT example.com:443 HTTP/1.1\r\n{auth}\r\n\r\n"),
        );
        assert!(got.starts_with("HTTP/1.1 403"), "{got}");
        let got = ask(
            p.port(),
            &format!("GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n{auth}\r\n\r\n"),
        );
        assert!(got.starts_with("HTTP/1.1 405"), "{got}");

        let attempts = wait_for(&p, 3);
        let verdicts: Vec<_> = attempts
            .iter()
            .map(|a| (a.target.clone(), a.verdict.clone()))
            .collect();
        assert!(verdicts.contains(&(format!("127.0.0.1:{up_port}"), Verdict::Allowed)));
        assert!(verdicts.contains(&("example.com:443".into(), Verdict::Denied)));
        assert!(verdicts.contains(&("http://example.com/".into(), Verdict::NotConnect)));
        let text = std::fs::read_to_string(&log).unwrap();
        assert_eq!(text.lines().count(), 3, "{text}");
        assert!(text.contains(" deny example.com:443"), "{text}");
        assert!(summary(&attempts)
            .iter()
            .any(|l| l == "deny example.com:443 ×1"));
    }

    #[test]
    fn a_connect_to_a_listed_host_on_another_port_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let p = Proxy::start(
            "127.0.0.1:0",
            vec![Endpoint::parse("api.example.com:443").unwrap()],
            &dir.path().join("e.log"),
        )
        .unwrap();
        let auth = p.basic_auth_header();
        let got = ask(
            p.port(),
            &format!("CONNECT api.example.com:22 HTTP/1.1\r\n{auth}\r\n\r\n"),
        );
        assert!(got.starts_with("HTTP/1.1 403"), "{got}");
        assert_eq!(wait_for(&p, 1)[0].verdict, Verdict::Denied);
    }

    #[test]
    fn unauthenticated_and_wrong_auth_requests_are_rejected_with_407() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("e.log");
        let p = Proxy::start(
            "127.0.0.1:0",
            vec![Endpoint::parse("api.example.com:443").unwrap()],
            &log,
        )
        .unwrap();
        let wrong_basic = base64::engine::general_purpose::STANDARD.encode("forge:wrong");
        let auth = p.basic_auth_header();
        for req in [
            "CONNECT api.example.com:443 HTTP/1.1\r\n\r\n".to_string(),
            format!("CONNECT api.example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic {wrong_basic}\r\n\r\n"),
            "CONNECT api.example.com:443 HTTP/1.1\r\nProxy-Authorization: Bearer tok\r\n\r\n".to_string(),
            format!("CONNECT api.example.com:443 HTTP/1.1\r\n{auth}\r\n{auth}\r\n\r\n"),
        ] {
            let got = ask(p.port(), &req);
            assert!(got.starts_with("HTTP/1.1 407"), "{got}");
        }
        let attempts = wait_for(&p, 4);
        assert_eq!(attempts.len(), 4);
        assert!(attempts.iter().all(|a| a.verdict == Verdict::Unauthorized));
        let text = std::fs::read_to_string(&log).unwrap();
        assert!(
            !text.contains(&p.token),
            "token must never appear in egress.log"
        );
    }

    #[test]
    fn completed_tunnels_remove_live_streams_without_leaking_fds() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = upstream.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut s in upstream.incoming().take(8).flatten() {
                let _ = s.write_all(b"pong");
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("e.log");
        let allowed = vec![Endpoint::parse(&format!("127.0.0.1:{up_port}")).unwrap()];
        let p = Proxy::start("127.0.0.1:0", allowed, &log).unwrap();
        let auth = p.basic_auth_header();

        for _ in 0..8 {
            let mut s = TcpStream::connect(("127.0.0.1", p.port())).unwrap();
            let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
            s.write_all(
                format!("CONNECT 127.0.0.1:{up_port} HTTP/1.1\r\n{auth}\r\n\r\n").as_bytes(),
            )
            .unwrap();
            let mut buf = Vec::new();
            let _ = s.read_to_end(&mut buf);
            let resp = String::from_utf8_lossy(&buf);
            assert!(
                resp.starts_with("HTTP/1.1 200") && resp.contains("pong"),
                "{resp}"
            );
        }

        // Wait briefly for all tunnel threads to unwind and drop their LiveGuards.
        for _ in 0..50 {
            if p.live_count() == 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            p.live_count(),
            0,
            "finished tunnels must release live sockets"
        );
    }

    #[test]
    fn egress_log_is_capped_in_ram_and_on_disk_with_overflow_counter() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("e.log");
        let p = Proxy::start_with_limit(
            "127.0.0.1:0",
            vec![Endpoint::parse("api.example.com:443").unwrap()],
            &log,
            5,
        )
        .unwrap();
        let auth = p.basic_auth_header();
        for _ in 0..12 {
            let got = ask(
                p.port(),
                &format!("CONNECT denied.example:443 HTTP/1.1\r\n{auth}\r\n\r\n"),
            );
            assert!(got.starts_with("HTTP/1.1 403"), "{got}");
        }
        for _ in 0..100 {
            if p.attempts().len() == 5 && p.overflow() == 7 {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(p.attempts().len(), 5);
        assert_eq!(p.overflow(), 7);
        let sum = summary_with_overflow(&p.attempts(), p.overflow());
        assert!(sum.iter().any(|s| s == "overflow omitted ×7"), "{sum:?}");
        drop(p);
        let text = std::fs::read_to_string(&log).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(
            lines.len(),
            7,
            "5 attempts + cap marker + final total: {text}"
        );
        assert!(text.contains("log-cap-reached max=5"), "{text}");
        assert!(text.contains("log-overflow-total omitted=7"), "{text}");
    }

    #[cfg(unix)]
    #[test]
    fn egress_log_file_is_created_mode_0600() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("e.log");
        let _p = Proxy::start("127.0.0.1:0", Vec::new(), &log).unwrap();
        let mode = std::fs::metadata(&log).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
}
