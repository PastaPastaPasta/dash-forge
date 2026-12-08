//! A small TTL cache for rendered badges, feeds and previews. A fresh entry is served as is;
//! an expired one is kept as a fallback for when Platform cannot be read ("stale on error").

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use bytes::Bytes;

/// Default total byte ceiling for [`RenderCache`] (64 MiB): 10k PNGs cannot OOM a 2 GiB container.
pub const DEFAULT_MAX_BYTES: usize = 64 << 20;

/// A rendered response.
#[derive(Debug, Clone)]
pub struct Rendered {
    /// `Content-Type`.
    pub content_type: &'static str,
    /// The body.
    pub body: Bytes,
}

/// What a lookup found.
pub enum Lookup {
    /// Within its lifetime.
    Fresh(Rendered),
    /// Expired, usable if a new render fails; with its age.
    Stale(Rendered, Duration),
    /// Nothing.
    Miss,
}

struct Entry {
    at: Instant,
    seq: u64,
    bytes: usize,
    rendered: Rendered,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    order: VecDeque<(u64, String)>,
    total_bytes: usize,
    next_seq: u64,
}

impl Inner {
    fn maybe_compact(&mut self) {
        if self.order.len() > self.entries.len().saturating_mul(2).saturating_add(64) {
            self.order
                .retain(|(seq, k)| self.entries.get(k).is_some_and(|e| e.seq == *seq));
        }
    }

    fn evict_oldest(&mut self) -> bool {
        while let Some((seq, k)) = self.order.pop_front() {
            if self.entries.get(&k).is_some_and(|e| e.seq == seq) {
                if let Some(removed) = self.entries.remove(&k) {
                    self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
                    return true;
                }
            }
        }
        false
    }
}

/// Rendered responses by key (`badge:<repo id>:stars.svg`), bounded by both entry count and total
/// bytes.
pub struct RenderCache {
    ttl: Duration,
    max_entries: usize,
    max_bytes: usize,
    inner: Mutex<Inner>,
}

impl RenderCache {
    /// Entries live `ttl`; at most `max_entries` and [`DEFAULT_MAX_BYTES`] are kept (the oldest
    /// go first).
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self::with_max_bytes(ttl, max_entries, DEFAULT_MAX_BYTES)
    }

    /// Entries live `ttl`; at most `max_entries` and `max_bytes` bytes are kept (the oldest go
    /// first).
    pub fn with_max_bytes(ttl: Duration, max_entries: usize, max_bytes: usize) -> Self {
        Self {
            ttl,
            max_entries: max_entries.max(1),
            max_bytes: max_bytes.max(1),
            inner: Mutex::default(),
        }
    }

    /// The entry for `key`.
    pub fn get(&self, key: &str) -> Lookup {
        let inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        match inner.entries.get(key) {
            Some(e) if e.at.elapsed() < self.ttl => Lookup::Fresh(e.rendered.clone()),
            Some(e) => Lookup::Stale(e.rendered.clone(), e.at.elapsed()),
            None => Lookup::Miss,
        }
    }

    /// Store `r` under `key`. An entry larger than `max_bytes` on its own is not cached (and
    /// drops any earlier entry for `key`).
    pub fn put(&self, key: String, r: Rendered) {
        let bytes = key.len().saturating_add(r.body.len());
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(old) = inner.entries.remove(&key) {
            inner.total_bytes = inner.total_bytes.saturating_sub(old.bytes);
        }
        if bytes > self.max_bytes {
            inner.maybe_compact();
            return;
        }
        while inner.entries.len() >= self.max_entries
            || inner.total_bytes.saturating_add(bytes) > self.max_bytes
        {
            if !inner.evict_oldest() {
                break;
            }
        }
        let seq = inner.next_seq;
        inner.next_seq = inner.next_seq.wrapping_add(1);
        inner.total_bytes = inner.total_bytes.saturating_add(bytes);
        inner.order.push_back((seq, key.clone()));
        inner.entries.insert(
            key,
            Entry {
                at: Instant::now(),
                seq,
                bytes,
                rendered: r,
            },
        );
        inner.maybe_compact();
    }

    /// Drop every render of repository `repo_id` (keys are `<kind>:<repo id>:…`).
    pub fn forget_repo(&self, repo_id: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let Inner {
            entries,
            total_bytes,
            ..
        } = &mut *inner;
        entries.retain(|k, e| {
            let drop = k.split(':').nth(1) == Some(repo_id);
            if drop {
                *total_bytes = total_bytes.saturating_sub(e.bytes);
            }
            !drop
        });
        inner.maybe_compact();
    }

    /// Bytes currently held by cached entries.
    pub fn total_bytes(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .total_bytes
    }

    /// The lifetime (for `Cache-Control`).
    pub fn ttl(&self) -> Duration {
        self.ttl
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(s: &'static str) -> Rendered {
        Rendered {
            content_type: "text/plain",
            body: Bytes::from_static(s.as_bytes()),
        }
    }

    #[test]
    fn fresh_then_stale_and_bounded() {
        let c = RenderCache::new(Duration::from_millis(30), 2);
        assert!(matches!(c.get("a"), Lookup::Miss));
        c.put("a".into(), r("1"));
        assert!(matches!(c.get("a"), Lookup::Fresh(_)));
        std::thread::sleep(Duration::from_millis(40));
        assert!(matches!(c.get("a"), Lookup::Stale(_, age) if age >= Duration::from_millis(40)));
        c.put("b".into(), r("2"));
        c.put("c".into(), r("3"));
        assert!(matches!(c.get("a"), Lookup::Miss), "the oldest went first");
    }

    #[test]
    fn a_repos_renders_are_forgotten_together() {
        let c = RenderCache::new(Duration::from_secs(60), 10);
        for k in [
            "badge:R1:stars.svg:",
            "feed:R1:issues:alice",
            "og:R1:alice:true",
        ] {
            c.put(k.into(), r("x"));
        }
        c.put("badge:R12:stars.svg:".into(), r("y"));
        c.forget_repo("R1");
        assert!(matches!(c.get("badge:R1:stars.svg:"), Lookup::Miss));
        assert!(matches!(c.get("feed:R1:issues:alice"), Lookup::Miss));
        assert!(matches!(c.get("og:R1:alice:true"), Lookup::Miss));
        assert!(matches!(c.get("badge:R12:stars.svg:"), Lookup::Fresh(_)));
        assert_eq!(c.total_bytes(), "badge:R12:stars.svg:".len() + 1);
    }

    #[test]
    fn byte_ceiling_evicts_oldest_and_skips_oversized_entries() {
        // Each entry with a 1-byte key and 10-byte body accounts for 11 bytes.
        let c = RenderCache::with_max_bytes(Duration::from_secs(60), 100, 25);
        let blob = |b: u8, len: usize| Rendered {
            content_type: "image/png",
            body: Bytes::from(vec![b; len]),
        };
        c.put("a".into(), blob(1, 10));
        c.put("b".into(), blob(2, 10));
        assert_eq!(c.total_bytes(), 22);
        assert!(matches!(c.get("a"), Lookup::Fresh(_)));
        assert!(matches!(c.get("b"), Lookup::Fresh(_)));

        // Adding a third 11-byte entry exceeds 25 bytes, so "a" is evicted first.
        c.put("c".into(), blob(3, 10));
        assert!(c.total_bytes() <= 25);
        assert!(matches!(c.get("a"), Lookup::Miss));
        assert!(matches!(c.get("b"), Lookup::Fresh(_)));
        assert!(matches!(c.get("c"), Lookup::Fresh(_)));

        // Replacing "b" moves it behind "c" and keeps byte accounting exact.
        c.put("b".into(), blob(4, 10));
        c.put("d".into(), blob(5, 10));
        assert!(matches!(c.get("c"), Lookup::Miss));
        assert!(matches!(c.get("b"), Lookup::Fresh(_)));
        assert!(matches!(c.get("d"), Lookup::Fresh(_)));

        // An entry larger than max_bytes on its own is not stored (and drops any prior value).
        c.put("b".into(), blob(9, 100));
        assert!(matches!(c.get("b"), Lookup::Miss));
        assert_eq!(c.total_bytes(), 11);
    }
}
