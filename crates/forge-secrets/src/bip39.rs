//! Canonical English BIP-39 wordlist (2048 sorted words) and checksum validation.

use std::sync::OnceLock;

use crate::util::sha256;

const RAW_WORDS: &str = include_str!("bip39_english.txt");

fn words() -> &'static [&'static str] {
    static LIST: OnceLock<Vec<&'static str>> = OnceLock::new();
    LIST.get_or_init(|| RAW_WORDS.lines().collect())
}

/// The 0..2047 BIP-39 index of `word`, or `None` when it is not in the English wordlist.
pub(crate) fn word_index(word: &str) -> Option<u16> {
    words()
        .binary_search(&word)
        .ok()
        .and_then(|i| u16::try_from(i).ok())
}

/// Whether 12 or 24 BIP-39 word indices carry a valid SHA-256 checksum (4 bits for 12 words,
/// 8 bits for 24 words).
pub(crate) fn checksum_ok(indices: &[u16]) -> bool {
    if !matches!(indices.len(), 12 | 24) {
        return false;
    }
    let mut buf = [0u8; 33];
    let mut bit = 0usize;
    for &idx in indices {
        for shift in (0..11).rev() {
            if (idx >> shift) & 1 != 0 {
                buf[bit / 8] |= 1 << (7 - (bit % 8));
            }
            bit += 1;
        }
    }
    if indices.len() == 12 {
        let digest = sha256(&buf[..16]);
        (buf[16] >> 4) == (digest[0] >> 4)
    } else {
        let digest = sha256(&buf[..32]);
        buf[32] == digest[0]
    }
}
