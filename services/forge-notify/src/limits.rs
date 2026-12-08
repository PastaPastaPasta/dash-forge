//! Per-address request limits (a fixed one-minute window), and the client address.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::HeaderMap;

#[derive(Debug, Clone, Copy)]
struct Window {
    start: Instant,
    last: Instant,
    count: u32,
}

/// Requests per minute per client address.
pub struct RateLimiter {
    per_minute: u32,
    max_tracked: usize,
    windows: Mutex<HashMap<IpAddr, Window>>,
}

const MAX_TRACKED: usize = 100_000;
const WINDOW_DURATION: Duration = Duration::from_secs(60);

impl RateLimiter {
    /// A limiter allowing `per_minute` requests per address.
    pub fn new(per_minute: u32) -> Self {
        Self::with_max_tracked(per_minute, MAX_TRACKED)
    }

    fn with_max_tracked(per_minute: u32, max_tracked: usize) -> Self {
        Self {
            per_minute,
            max_tracked: max_tracked.max(1),
            windows: Mutex::new(HashMap::new()),
        }
    }

    /// Count a request from `ip`: false when it is over the limit.
    pub fn allow(&self, ip: IpAddr) -> bool {
        self.allow_at(ip, Instant::now())
    }

    fn allow_at(&self, ip: IpAddr, now: Instant) -> bool {
        let key = normalize(ip);
        let mut w = self
            .windows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if w.len() >= self.max_tracked && !w.contains_key(&key) {
            w.retain(|_, v| now.saturating_duration_since(v.start) < WINDOW_DURATION);
            if w.len() >= self.max_tracked {
                // Evict the oldest tenth, preferring non-blocked entries so an IP-spray cannot
                // clear active rate-limit state for hammered clients.
                let target = (self.max_tracked * 9 / 10).min(self.max_tracked.saturating_sub(1));
                let to_evict = w.len().saturating_sub(target);
                if to_evict > 0 {
                    let mut candidates: Vec<(bool, Instant, IpAddr)> = w
                        .iter()
                        .map(|(&k, v)| (v.count >= self.per_minute, v.last, k))
                        .collect();
                    candidates.select_nth_unstable(to_evict - 1);
                    for &(_, _, k) in &candidates[..to_evict] {
                        w.remove(&k);
                    }
                }
            }
        }
        let e = w.entry(key).or_insert(Window {
            start: now,
            last: now,
            count: 0,
        });
        if now.saturating_duration_since(e.start) >= WINDOW_DURATION {
            *e = Window {
                start: now,
                last: now,
                count: 0,
            };
        }
        e.last = now;
        e.count = e.count.saturating_add(1);
        e.count <= self.per_minute
    }
}

/// IPv6 clients are limited per /64 (one host usually holds a whole /64); IPv4-mapped IPv6
/// addresses normalize to their IPv4 address.
fn normalize(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return IpAddr::V4(v4);
            }
            let mut seg = v6.segments();
            for s in &mut seg[4..] {
                *s = 0;
            }
            IpAddr::V6(seg.into())
        }
        v4 @ IpAddr::V4(_) => v4,
    }
}

/// Where the client's address comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum TrustProxy {
    /// The socket peer (the service is reached directly).
    None,
    /// `CF-Connecting-IP`, which Cloudflare sets and overwrites (only behind Cloudflare).
    Cloudflare,
    /// The last `X-Forwarded-For` entry: the one the proxy in front appended. Earlier entries
    /// come from the client and are ignored.
    Forwarded,
}

/// The client's address, per `trust` (the socket peer when the header is missing or bad).
pub fn client_ip(peer: SocketAddr, headers: &HeaderMap, trust: TrustProxy) -> IpAddr {
    let ip = match trust {
        TrustProxy::None => None,
        TrustProxy::Cloudflare => headers
            .get("cf-connecting-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse().ok()),
        TrustProxy::Forwarded => headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit(',').next())
            .and_then(|v| v.trim().parse().ok()),
    };
    ip.unwrap_or_else(|| peer.ip())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_per_address_and_per_v6_prefix() {
        let l = RateLimiter::new(2);
        let a: IpAddr = "192.0.2.1".parse().unwrap();
        assert!(l.allow(a) && l.allow(a) && !l.allow(a));
        assert!(l.allow("192.0.2.2".parse().unwrap()));
        let v6a: IpAddr = "2001:db8::1".parse().unwrap();
        let v6b: IpAddr = "2001:db8::2".parse().unwrap();
        assert!(l.allow(v6a) && l.allow(v6b) && !l.allow(v6a));
    }

    #[test]
    fn proxy_headers_only_when_trusted() {
        let peer: SocketAddr = "10.0.0.1:5000".parse().unwrap();
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "198.51.100.7, 10.0.0.1".parse().unwrap());
        h.insert("cf-connecting-ip", "203.0.113.9".parse().unwrap());
        assert_eq!(client_ip(peer, &h, TrustProxy::None), peer.ip());
        // The proxy appended 10.0.0.1; 198.51.100.7 is whatever the client sent.
        assert_eq!(
            client_ip(peer, &h, TrustProxy::Forwarded),
            "10.0.0.1".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_ip(peer, &h, TrustProxy::Cloudflare),
            "203.0.113.9".parse::<IpAddr>().unwrap()
        );
        h.remove("cf-connecting-ip");
        assert_eq!(client_ip(peer, &h, TrustProxy::Cloudflare), peer.ip());

        // Multi-header X-Forwarded-For: a client sends a spoofed header and the proxy appends
        // a second one; we must read the last header, not the first.
        let mut multi = HeaderMap::new();
        multi.append("x-forwarded-for", "198.51.100.7".parse().unwrap());
        multi.append("x-forwarded-for", "203.0.113.55".parse().unwrap());
        assert_eq!(
            client_ip(peer, &multi, TrustProxy::Forwarded),
            "203.0.113.55".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn ipv4_mapped_v6_normalizes_to_ipv4() {
        let mapped: IpAddr = "::ffff:192.0.2.9".parse().unwrap();
        assert_eq!(normalize(mapped), "192.0.2.9".parse::<IpAddr>().unwrap());
    }

    #[test]
    fn targeted_eviction_bounds_map_without_wiping_blocked_clients() {
        let l = RateLimiter::with_max_tracked(2, 10);
        let t = Instant::now();
        let attacker: IpAddr = "198.51.100.1".parse().unwrap();
        assert!(l.allow_at(attacker, t));
        assert!(l.allow_at(attacker, t));
        assert!(!l.allow_at(attacker, t), "attacker is now blocked");

        // Spray 25 fresh IPs to exceed max_tracked: targeted eviction drops non-blocked
        // spray entries rather than calling w.clear() and resetting attacker's block.
        for i in 1u8..=25 {
            let ip = IpAddr::from([203, 0, 113, i]);
            assert!(l.allow_at(ip, t + Duration::from_millis(u64::from(i))));
        }
        assert!(l.windows.lock().unwrap().len() <= 10);
        assert!(
            !l.allow_at(attacker, t + Duration::from_secs(1)),
            "blocked client must remain rate-limited after spray eviction"
        );
        // Once the window expires, the attacker is allowed again.
        assert!(l.allow_at(attacker, t + Duration::from_secs(61)));
    }
}
