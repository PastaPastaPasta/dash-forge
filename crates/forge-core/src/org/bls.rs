//! BLS12-381 in Platform's scheme (IETF basic: public keys in G1, signatures in G2, ciphersuite
//! `BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_NUL_`), and the polynomial arithmetic a threshold
//! group needs.

use blstrs_plus::group::{Curve, Group};
use blstrs_plus::{pairing, G1Affine, G1Projective, G2Affine, G2Projective, Scalar};
use hash2curve::ExpandMsgXmd;

pub const DST: &[u8] = b"BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_NUL_";

/// `OS2IP(bytes) mod r` for up to 64 bytes.
pub fn scalar_from_be_wide(bytes: &[u8]) -> Scalar {
    debug_assert!(bytes.len() <= 64);
    let mut wide = zeroize::Zeroizing::new([0u8; 64]);
    for (dst, src) in wide.iter_mut().zip(bytes.iter().rev()) {
        *dst = *src;
    }
    Scalar::from_bytes_wide(&wide)
}

/// A 32-byte hex scalar reduced mod r (`scalarFromHex`).
pub fn scalar_from_hex_mod(h: &str) -> Option<Scalar> {
    let bytes = hex::decode(h).ok()?;
    (bytes.len() <= 64).then(|| scalar_from_be_wide(&bytes))
}

/// A share as its box carries it: exactly 64 lower-case hex digits, below r.
pub fn parse_share(text: &str) -> Option<Scalar> {
    if text.len() != 64
        || !text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let bytes: [u8; 32] = hex::decode(text).ok()?.try_into().ok()?;
    Option::from(Scalar::from_be_bytes(&bytes))
}

pub fn g1(s: &Scalar) -> G1Projective {
    G1Projective::generator() * s
}

pub fn g1_hex(p: &G1Projective) -> String {
    hex::encode(p.to_affine().to_compressed())
}

pub fn g1_from_hex(h: &str) -> Option<G1Projective> {
    let bytes: [u8; 48] = hex::decode(h).ok()?.try_into().ok()?;
    Option::<G1Affine>::from(G1Affine::from_compressed(&bytes)).map(G1Projective::from)
}

pub fn g2_from_bytes(bytes: &[u8]) -> Option<G2Projective> {
    let bytes: [u8; 96] = bytes.try_into().ok()?;
    Option::<G2Affine>::from(G2Affine::from_compressed(&bytes)).map(G2Projective::from)
}

pub fn g2_bytes(p: &G2Projective) -> [u8; 96] {
    p.to_affine().to_compressed()
}

pub fn eval_poly(coefficients: &[Scalar], x: u64) -> Scalar {
    let x = Scalar::from(x);
    let mut acc = Scalar::ZERO;
    let mut xk = Scalar::ONE;
    for a in coefficients {
        acc += *a * xk;
        xk *= x;
    }
    acc
}

pub fn eval_commitments(commitments: &[G1Projective], x: u64) -> G1Projective {
    let x = Scalar::from(x);
    let mut acc = G1Projective::identity();
    let mut xk = Scalar::ONE;
    for c in commitments {
        acc += *c * xk;
        xk *= x;
    }
    acc
}

/// Lagrange coefficient `λ_i(0)` over distinct, non-zero evaluation points `indices` containing `i`.
/// Returns `None` if `i == 0`, any index is `0`, `indices` contains duplicates, or `i` is absent.
pub fn lagrange_at_zero(i: u64, indices: &[u64]) -> Option<Scalar> {
    if i == 0 || indices.is_empty() {
        return None;
    }
    let mut seen_i = false;
    let mut num = Scalar::ONE;
    let mut den = Scalar::ONE;
    for (pos, &j) in indices.iter().enumerate() {
        if j == 0 || indices[..pos].contains(&j) {
            return None;
        }
        if j == i {
            seen_i = true;
            continue;
        }
        num *= Scalar::from(j);
        den *= Scalar::from(j) - Scalar::from(i);
    }
    if !seen_i {
        return None;
    }
    let inv = Option::<Scalar>::from(den.invert())?;
    Some(num * inv)
}

pub fn hash_to_g2(message: &[u8]) -> G2Projective {
    G2Projective::hash::<ExpandMsgXmd<sha2_011::Sha256>>(message, DST)
}

/// `share · H(message)`, compressed.
pub fn sign_share(share: &Scalar, message: &[u8]) -> [u8; 96] {
    g2_bytes(&(hash_to_g2(message) * share))
}

/// Whether `signature` (hex) is a valid signature of `message` under `public_key` (hex).
pub fn verify_hex(signature: &str, message: &[u8], public_key: &str) -> bool {
    match hex::decode(signature) {
        Ok(sig) => verify(&sig, message, public_key),
        Err(_) => false,
    }
}

pub fn verify(signature: &[u8], message: &[u8], public_key: &str) -> bool {
    let (Some(pk), Some(sig)) = (g1_from_hex(public_key), g2_from_bytes(signature)) else {
        return false;
    };
    if bool::from(pk.is_identity()) || bool::from(sig.is_identity()) {
        return false;
    }
    pairing(&G1Projective::generator().to_affine(), &sig.to_affine())
        == pairing(&pk.to_affine(), &hash_to_g2(message).to_affine())
}

/// `Σ λⱼ·σⱼ` over the given distinct, non-zero `(index, share signature)` pairs.
pub fn combine(shares: &[(u64, Vec<u8>)]) -> Option<[u8; 96]> {
    if shares.is_empty() {
        return None;
    }
    let indices: Vec<u64> = shares.iter().map(|(i, _)| *i).collect();
    let mut acc = G2Projective::IDENTITY;
    for (i, sig) in shares {
        let point = g2_from_bytes(sig)?;
        if bool::from(point.is_identity()) {
            return None;
        }
        acc += point * lagrange_at_zero(*i, &indices)?;
    }
    if bool::from(acc.is_identity()) {
        return None;
    }
    Some(g2_bytes(&acc))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lagrange_and_combine_reject_duplicates_zero_and_empty() {
        assert!(lagrange_at_zero(1, &[]).is_none());
        assert!(lagrange_at_zero(0, &[0, 1]).is_none());
        assert!(lagrange_at_zero(1, &[0, 1]).is_none());
        assert!(lagrange_at_zero(1, &[1, 1, 2]).is_none());
        assert!(lagrange_at_zero(2, &[1, 1, 2]).is_none());
        assert!(lagrange_at_zero(3, &[1, 2]).is_none());

        assert!(combine(&[]).is_none());
        let s1 = Scalar::from(7u64);
        let s2 = Scalar::from(11u64);
        let coeffs = [s1, s2];
        let msg = b"dash-forge threshold test";
        let sig1 = sign_share(&eval_poly(&coeffs, 1), msg).to_vec();
        let sig2 = sign_share(&eval_poly(&coeffs, 2), msg).to_vec();
        // Duplicate index returns None instead of panicking or corrupting the signature.
        assert!(combine(&[(1, sig1.clone()), (1, sig1.clone())]).is_none());
        assert!(combine(&[(1, sig1.clone()), (1, sig1.clone()), (2, sig2.clone())]).is_none());
        assert!(combine(&[(0, sig1.clone()), (1, sig2.clone())]).is_none());
        // Valid 2-of-2 combination verifies against the group public key g1(coeffs[0]).
        let combined = combine(&[(1, sig1), (2, sig2)]).expect("valid combine");
        assert!(verify(&combined, msg, &g1_hex(&g1(&coeffs[0]))));
    }
}
