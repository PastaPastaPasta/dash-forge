//! A sealed key file stays unlocked for a while after its passphrase was typed, so a run of
//! `dg` and `git push` commands asks once, as `sudo` does.
//!
//! What is kept is the file's derived 32-byte key, never the passphrase or the identity key: it
//! opens that one sealed file and nothing else, and sealing the file again makes it useless. It
//! lives in the Linux kernel's **session keyring** ([`TTL_ENV`] minutes after its last use): in
//! kernel memory, never written to disk. Every program started from this login session can read
//! it, as with an unlocked keychain or `ssh-agent`; opening the key also takes reading the file
//! itself, which only its owner can. Where the system gives logins no session keyring of their
//! own, the kernel uses one per user.
//!
//! Only a limited key's file is kept open: a full identity (master key or recovery words) asks
//! every time. Elsewhere (macOS and Windows have a keychain; a container may forbid keyrings)
//! every call here does nothing and the passphrase is asked for as before.

use std::path::Path;

use zeroize::Zeroizing;

use crate::sealed::{self, FileKey};

/// Minutes a file stays unlocked after its last use (default [`DEFAULT_MINUTES`]); `0` asks
/// every time.
pub const TTL_ENV: &str = "DASH_FORGE_UNLOCK_MINUTES";
/// The default of [`TTL_ENV`], `sudo`'s.
pub const DEFAULT_MINUTES: u32 = 15;
/// The most [`TTL_ENV`] is taken for: a day.
const MAX_MINUTES: u32 = 24 * 60;

/// How long a file stays unlocked. A value that is not a number asks every time: the setting is
/// there to shorten the window, so a typo never lengthens it.
pub fn minutes() -> u32 {
    minutes_from(std::env::var_os(TTL_ENV).as_deref())
}

fn minutes_from(value: Option<&std::ffi::OsStr>) -> u32 {
    match value.map(|v| v.to_string_lossy().trim().to_string()) {
        None => DEFAULT_MINUTES,
        Some(v) if v.is_empty() => DEFAULT_MINUTES,
        Some(v) => v.parse().unwrap_or(0).min(MAX_MINUTES),
    }
}

/// What the sealed file text `raw` holds, when it is the file still unlocked here.
pub(crate) fn open(raw: &str) -> Option<Zeroizing<Vec<u8>>> {
    let ttl = minutes();
    if ttl == 0 {
        return None;
    }
    let salt = sealed::salt_of(raw)?;
    let entry = store::get()?;
    let (key, of) = entry.split_first_chunk::<KEY_LEN>()?;
    if of != salt {
        return None;
    }
    if let Ok(plain) = sealed::open_with(raw, &Zeroizing::new(*key)) {
        store::touch(ttl * 60);
        Some(plain)
    } else {
        store::remove();
        None
    }
}

/// Whether the key file at `source` opens without asking for its passphrase.
pub fn is_unlocked(source: &Path) -> bool {
    crate::keystore::is_file_source(source)
        && std::fs::read_to_string(source)
            .map(Zeroizing::new)
            .is_ok_and(|raw| open(&raw).is_some())
}

/// Keep the sealed file `raw` unlocked with `key`, in place of any other. Returns for how many
/// minutes, or `None` when it is not kept.
pub(crate) fn keep(raw: &str, key: &FileKey) -> Option<u32> {
    let ttl = minutes();
    if ttl == 0 {
        return None;
    }
    let mut entry = Zeroizing::new(Vec::with_capacity(KEY_LEN + 16));
    entry.extend_from_slice(key.as_slice());
    entry.extend_from_slice(&sealed::salt_of(raw)?);
    store::put(&entry, ttl * 60).then_some(ttl)
}

/// Lock the file this login session keeps unlocked. Returns whether there was one.
pub fn lock() -> bool {
    store::remove()
}

const KEY_LEN: usize = 32;

#[cfg(target_os = "linux")]
mod store {
    use linux_keyutils::{Key, KeyRing, KeyRingIdentifier};
    use zeroize::Zeroizing;

    /// The one entry: the file's key, then the file's salt (which file it opens).
    const NAME: &str = "dash-forge:unlocked";
    /// Larger than any entry [`super::keep`] writes.
    const MAX_LEN: usize = 128;

    /// The login session's keyring. Not created: one made here would end with this process.
    #[cfg(not(test))]
    fn ring() -> Option<KeyRing> {
        KeyRing::from_special_id(KeyRingIdentifier::Session, false).ok()
    }

    /// A test's own, so tests never touch the developer's unlocked file, or each other's.
    #[cfg(test)]
    fn ring() -> Option<KeyRing> {
        KeyRing::from_special_id(KeyRingIdentifier::Thread, true).ok()
    }

    fn find() -> Option<Key> {
        ring()?.search(NAME).ok()
    }

    pub fn get() -> Option<Zeroizing<Vec<u8>>> {
        let mut buf = Zeroizing::new([0u8; MAX_LEN]);
        let n = find()?.read(&mut *buf).ok()?;
        buf.get(..n).map(|b| Zeroizing::new(b.to_vec()))
    }

    pub fn put(entry: &[u8], secs: u32) -> bool {
        let Some(key) = ring().and_then(|r| r.add_key(NAME, entry).ok()) else {
            return false;
        };
        // Never left without an end.
        if key.set_timeout(secs as usize).is_err() {
            let _ = key.invalidate();
            return false;
        }
        true
    }

    pub fn touch(secs: u32) {
        if let Some(key) = find() {
            let _ = key.set_timeout(secs as usize);
        }
    }

    pub fn remove() -> bool {
        find().is_some_and(|key| key.invalidate().is_ok())
    }
}

#[cfg(not(target_os = "linux"))]
mod store {
    pub fn get() -> Option<zeroize::Zeroizing<Vec<u8>>> {
        None
    }
    pub fn put(_entry: &[u8], _secs: u32) -> bool {
        false
    }
    pub fn touch(_secs: u32) {}
    pub fn remove() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASS: &str = "correct horse battery";

    #[test]
    fn the_window_is_short_unless_asked_and_a_typo_asks_every_time() {
        let of = |v: &str| minutes_from(Some(std::ffi::OsStr::new(v)));
        assert_eq!(minutes_from(None), DEFAULT_MINUTES);
        assert_eq!(of(""), DEFAULT_MINUTES);
        assert_eq!(of("0"), 0);
        assert_eq!(of(" 5 "), 5);
        assert_eq!(of("never"), 0);
        assert_eq!(of("-1"), 0);
        assert_eq!(of("999999"), MAX_MINUTES);
    }

    /// The kernel keyring is per machine: where a sandbox forbids it, nothing is kept.
    #[test]
    fn a_kept_file_opens_without_its_passphrase_until_it_is_sealed_again_or_locked() {
        let raw = sealed::seal(b"secret", PASS).unwrap();
        assert!(open(&raw).is_none(), "nothing is kept before it is opened");
        let (plain, key) = sealed::open_keyed(&raw, PASS).unwrap();
        assert_eq!(plain.as_slice(), b"secret");
        if keep(&raw, &key).is_none() {
            eprintln!("SKIP: no session keyring here");
            return;
        }
        assert_eq!(open(&raw).unwrap().as_slice(), b"secret");

        // Sealed again under the same passphrase: another salt, so it asks.
        let again = sealed::seal(b"secret", PASS).unwrap();
        assert!(open(&again).is_none());

        // The same salt over other bytes: the kept key does not open it, and is dropped.
        let tampered = raw.replace("\"t\": 3", "\"t\": 2");
        assert!(open(&tampered).is_none());
        assert!(open(&raw).is_none());

        keep(&raw, &key).unwrap();
        assert!(lock());
        assert!(!lock(), "nothing is left to lock");
        assert!(open(&raw).is_none());
    }
}
