//! Cryptographic verification of GitHub build-provenance attestations (Sigstore bundles).
//!
//! `dg verify-app` looks up the attestations GitHub holds for a build manifest's SHA-256. Each
//! candidate bundle is verified in-process before it can count:
//!
//! 1. **Signing certificate**: strict DER X.509 v3 parsing of `TBSCertificate`, validity window
//!    (`notBefore < notAfter`, and covering any transparency-log `integratedTime`), ECDSA P-256
//!    or P-384 `SubjectPublicKeyInfo`, `KeyUsage` (`digitalSignature`) / `ExtendedKeyUsage`
//!    (`codeSigning`) when present, and Fulcio OIDC extensions under `1.3.6.1.4.1.57264.1`
//!    matching the expected repository, workflow and ref (`--signer-workflow` on `master`). If
//!    the bundle carries an `x509CertificateChain`, every adjacent link in the chain is also
//!    cryptographically verified.
//! 2. **Subject binding**: the bundle's `dsseEnvelope` (`application/vnd.in-toto+json`) decodes
//!    as an in-toto Statement (`https://in-toto.io/Statement/v1` or `v0.1`) with a SLSA
//!    provenance predicate whose `subject` contains a `digest.sha256` equal to the fetched
//!    `forge-manifest.json` SHA-256.
//! 3. **DSSE signature**: at least one signature in `dsseEnvelope.signatures` cryptographically
//!    verifies over the DSSEv1 Pre-Authentication Encoding (`PAE(payloadType, payload)`) under
//!    the leaf signing certificate's public key.
//!
//! Full Fulcio certificate-chain and Rekor transparency-log verification against Sigstore's TUF
//! trust root is delegated to `gh attestation verify` in [`crate::verify_app`] whenever `gh` is
//! installed; when `gh` is absent, the output explicitly notes that the Fulcio chain was not
//! checked.

use std::collections::BTreeMap;

use base64::Engine as _;
use p256::ecdsa::signature::Verifier as _;
use serde::Deserialize;

/// The signing workflow `dg verify-app` expects by default, in `gh`'s `--signer-workflow`
/// form: `<owner>/<repo>/<path of the workflow file>`.
pub const DEFAULT_SIGNER_WORKFLOW: &str = "PastaPastaPasta/dash-forge/.github/workflows/pages.yml";

/// The only ref the deploy workflow's attestations count from.
pub const SIGNER_REF: &str = "refs/heads/master";

/// The OIDC issuer of GitHub Actions tokens.
pub const ACTIONS_ISSUER: &str = "https://token.actions.githubusercontent.com";

/// DSSE payload type for in-toto statements.
const INTOTO_PAYLOAD_TYPE: &str = "application/vnd.in-toto+json";

/// `1.3.6.1.4.1.57264.1` as DER content bytes; the extension number follows.
const FULCIO_ARC: [u8; 9] = [0x2B, 0x06, 0x01, 0x04, 0x01, 0x83, 0xBF, 0x30, 0x01];

/// `1.2.840.10045.2.1` (`id-ecPublicKey`).
const OID_EC_PUBLIC_KEY: [u8; 7] = [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01];
/// `1.2.840.10045.3.1.7` (`prime256v1` / NIST P-256).
const OID_PRIME256V1: [u8; 8] = [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07];
/// `1.3.132.0.34` (`secp384r1` / NIST P-384).
const OID_SECP384R1: [u8; 5] = [0x2B, 0x81, 0x04, 0x00, 0x22];
/// `1.2.840.10045.4.3.2` (`ecdsa-with-SHA256`).
const OID_ECDSA_SHA256: [u8; 8] = [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02];
/// `1.2.840.10045.4.3.3` (`ecdsa-with-SHA384`).
const OID_ECDSA_SHA384: [u8; 8] = [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x03];
/// `2.5.29.15` (`id-ce-keyUsage`).
const OID_KEY_USAGE: [u8; 3] = [0x55, 0x1D, 0x0F];
/// `2.5.29.37` (`id-ce-extKeyUsage`).
const OID_EXT_KEY_USAGE: [u8; 3] = [0x55, 0x1D, 0x25];
/// `1.3.6.1.5.5.7.3.3` (`id-kp-codeSigning`).
const OID_CODE_SIGNING: [u8; 8] = [0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x03];

/// The signer a build's attestation must name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedSigner {
    /// `<owner>/<repo>`: the repository that ran the workflow.
    pub repo: String,
    /// The workflow file's path in that repository, e.g. `.github/workflows/pages.yml`.
    pub workflow: String,
}

impl ExpectedSigner {
    /// Parse a `--signer-workflow` value: `<owner>/<repo>/.github/workflows/<file>.yml`.
    pub fn parse(spec: &str) -> Result<Self, String> {
        let mut parts = spec.splitn(3, '/');
        let (Some(owner), Some(repo), Some(workflow)) = (parts.next(), parts.next(), parts.next())
        else {
            return Err(format!(
                "{spec} is not <owner>/<repo>/.github/workflows/<file>.yml"
            ));
        };
        let name_ok = |s: &str| {
            !s.is_empty()
                && !s.starts_with('.')
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        };
        let file = workflow.strip_prefix(".github/workflows/");
        let workflow_ok = file.is_some_and(|f| {
            name_ok(f)
                && std::path::Path::new(f).extension().is_some_and(|e| {
                    e.eq_ignore_ascii_case("yml") || e.eq_ignore_ascii_case("yaml")
                })
        });
        if !name_ok(owner) || !name_ok(repo) || !workflow_ok {
            return Err(format!(
                "{spec} is not <owner>/<repo>/.github/workflows/<file>.yml"
            ));
        }
        Ok(Self {
            repo: format!("{owner}/{repo}"),
            workflow: workflow.to_string(),
        })
    }

    /// The certificate's Build Signer URI for this workflow at [`SIGNER_REF`].
    fn build_signer_uri(&self) -> String {
        format!(
            "https://github.com/{}/{}@{SIGNER_REF}",
            self.repo, self.workflow
        )
    }

    /// The `--signer-workflow` form, for messages.
    pub fn spec(&self) -> String {
        format!("{}/{}", self.repo, self.workflow)
    }
}

/// The identity fields of a Sigstore signing certificate (GitHub Actions' ones).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SignerIdentity {
    /// `1.3.6.1.4.1.57264.1.8`: the OIDC issuer.
    pub issuer: Option<String>,
    /// `.1.9`: the workflow that signed, with its ref (`…/pages.yml@refs/heads/master`).
    pub build_signer: Option<String>,
    /// `.1.12`: the repository the workflow ran in.
    pub source_repo: Option<String>,
    /// `.1.14`: the ref it ran on.
    pub source_ref: Option<String>,
}

impl SignerIdentity {
    /// Whether this is `expected`'s signature: the issuer is GitHub Actions, the workflow is the
    /// expected file at [`SIGNER_REF`], and it ran in the expected repository on that ref. A
    /// field the certificate lacks fails.
    pub fn check(&self, expected: &ExpectedSigner) -> Result<(), String> {
        let want_signer = expected.build_signer_uri();
        let want_repo = format!("https://github.com/{}", expected.repo);
        let field = |name: &str, got: &Option<String>, want: &str| match got.as_deref() {
            Some(g) if g == want => Ok(()),
            Some(g) => Err(format!("{name} is {g}, not {want}")),
            None => Err(format!("it has no {name}")),
        };
        field("issuer", &self.issuer, ACTIONS_ISSUER)?;
        field("signing workflow", &self.build_signer, &want_signer)?;
        field("source repository", &self.source_repo, &want_repo)?;
        field("source ref", &self.source_ref, SIGNER_REF)
    }
}

/// ECDSA public key extracted from a certificate's `SubjectPublicKeyInfo`.
#[derive(Debug, Clone)]
enum LeafPublicKey {
    P256(p256::ecdsa::VerifyingKey),
    P384(p384::ecdsa::VerifyingKey),
}

impl LeafPublicKey {
    /// Verify a DER-encoded ECDSA signature over `message`.
    fn verify_der(&self, message: &[u8], der_sig: &[u8]) -> bool {
        match self {
            Self::P256(vk) => p256::ecdsa::Signature::from_der(der_sig)
                .is_ok_and(|sig| vk.verify(message, &sig).is_ok()),
            Self::P384(vk) => p384::ecdsa::Signature::from_der(der_sig)
                .is_ok_and(|sig| vk.verify(message, &sig).is_ok()),
        }
    }

    /// Whether `sig_alg_oid` matches this key's ECDSA hash/curve algorithm.
    fn matches_sig_alg(&self, sig_alg_oid: &[u8]) -> bool {
        match self {
            Self::P256(_) => sig_alg_oid == OID_ECDSA_SHA256,
            Self::P384(_) => sig_alg_oid == OID_ECDSA_SHA384,
        }
    }
}

/// Parsed fields of a DER X.509 v3 certificate needed for Fulcio + DSSE verification.
struct ParsedCert<'a> {
    tbs_raw: &'a [u8],
    sig_alg_oid: &'a [u8],
    sig_bytes: &'a [u8],
    not_before: i64,
    not_after: i64,
    public_key: LeafPublicKey,
    identity: SignerIdentity,
}

/// One strict DER element: `(tag, content, rest after it)`. Enforces minimal DER length
/// encoding and refuses lengths over 4 bytes.
fn tlv(buf: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = buf.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (len, rest) = if first < 0x80 {
        (usize::from(first), rest)
    } else {
        let n = usize::from(first & 0x7F);
        if n == 0 || n > 4 || rest.len() < n || rest[0] == 0 {
            return None;
        }
        let len = rest[..n]
            .iter()
            .fold(0usize, |acc, b| (acc << 8) | usize::from(*b));
        if len < 0x80 {
            return None;
        }
        (len, &rest[n..])
    };
    if rest.len() < len {
        return None;
    }
    Some((tag, &rest[..len], &rest[len..]))
}

struct RawTlv<'a> {
    tag: u8,
    content: &'a [u8],
    raw: &'a [u8],
    rest: &'a [u8],
}

/// Parse one DER element and also return its full raw TLV bytes (header + content).
fn tlv_with_raw(buf: &[u8]) -> Option<RawTlv<'_>> {
    let (tag, content, rest) = tlv(buf)?;
    let raw_len = buf.len().checked_sub(rest.len())?;
    Some(RawTlv {
        tag,
        content,
        raw: &buf[..raw_len],
        rest,
    })
}

/// A Fulcio string extension's value. Numbers 8 and up wrap a DER UTF8String; 1 to 7 (the
/// deprecated ones) are the raw text.
fn fulcio_string(number: u8, value: &[u8]) -> Option<String> {
    let text = if number >= 8 {
        let (tag, content, rest) = tlv(value)?;
        if tag != 0x0C || !rest.is_empty() {
            return None;
        }
        content
    } else {
        value
    };
    String::from_utf8(text.to_vec()).ok()
}

/// Days since 1970-01-01 (Howard Hinnant's civil-from-days algorithm).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Parse an ASN.1 UTCTime (`0x17`) or GeneralizedTime (`0x18`) value into Unix seconds.
fn parse_x509_time(tag: u8, bytes: &[u8]) -> Option<i64> {
    let s = std::str::from_utf8(bytes).ok()?;
    let body = s.strip_suffix('Z')?;
    if !body.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (year, rest) = match tag {
        0x17 if body.len() == 12 => {
            let yy: i64 = body[..2].parse().ok()?;
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
            (year, &body[2..])
        }
        0x18 if body.len() == 14 => (body[..4].parse().ok()?, &body[4..]),
        _ => return None,
    };
    let month: u32 = rest[0..2].parse().ok()?;
    let day: u32 = rest[2..4].parse().ok()?;
    let hour: i64 = rest[4..6].parse().ok()?;
    let minute: i64 = rest[6..8].parse().ok()?;
    let second: i64 = rest[8..10].parse().ok()?;
    if !(1..=12).contains(&month)
        || day == 0
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second)
}

/// Extract the leading OID from an X.509 `AlgorithmIdentifier` SEQUENCE body.
fn parse_algorithm_oid(alg_body: &[u8]) -> Option<&[u8]> {
    let (tag, oid, _) = tlv(alg_body)?;
    (tag == 0x06).then_some(oid)
}

/// Parse an ECDSA P-256 or P-384 `SubjectPublicKeyInfo` SEQUENCE body.
fn parse_ecdsa_spki(spki_body: &[u8]) -> Option<LeafPublicKey> {
    let (alg_tag, alg_body, rest) = tlv(spki_body)?;
    if alg_tag != 0x30 {
        return None;
    }
    let (key_tag, key_bits, tail) = tlv(rest)?;
    if key_tag != 0x03 || !tail.is_empty() {
        return None;
    }
    let (&unused_bits, sec1) = key_bits.split_first()?;
    if unused_bits != 0 {
        return None;
    }
    let (oid_tag, alg_oid, alg_rest) = tlv(alg_body)?;
    if oid_tag != 0x06 || alg_oid != OID_EC_PUBLIC_KEY {
        return None;
    }
    let (param_tag, curve_oid, param_tail) = tlv(alg_rest)?;
    if param_tag != 0x06 || !param_tail.is_empty() {
        return None;
    }
    if curve_oid == OID_PRIME256V1 {
        p256::ecdsa::VerifyingKey::from_sec1_bytes(sec1)
            .ok()
            .map(LeafPublicKey::P256)
    } else if curve_oid == OID_SECP384R1 {
        p384::ecdsa::VerifyingKey::from_sec1_bytes(sec1)
            .ok()
            .map(LeafPublicKey::P384)
    } else {
        None
    }
}

/// Verify an X.509 `KeyUsage` extension value includes `digitalSignature` (bit 0).
fn key_usage_allows_digital_signature(value: &[u8]) -> bool {
    let Some((0x03, bits, tail)) = tlv(value) else {
        return false;
    };
    if !tail.is_empty() {
        return false;
    }
    let Some((&unused, bytes)) = bits.split_first() else {
        return false;
    };
    unused <= 7 && bytes.first().is_some_and(|b| (b & 0x80) != 0)
}

/// Verify an X.509 `ExtKeyUsageSyntax` extension value includes `id-kp-codeSigning`.
fn eku_allows_code_signing(value: &[u8]) -> bool {
    let Some((0x30, mut list, tail)) = tlv(value) else {
        return false;
    };
    if !tail.is_empty() {
        return false;
    }
    let mut has_code_signing = false;
    while !list.is_empty() {
        let Some((0x06, oid, next)) = tlv(list) else {
            return false;
        };
        if oid == OID_CODE_SIGNING {
            has_code_signing = true;
        }
        list = next;
    }
    has_code_signing
}

/// Parse extensions from `[3] EXPLICIT Extensions` and optionally enforce leaf key-usage / EKU.
fn parse_extensions(
    ext_wrapper: &[u8],
    require_leaf_usage: bool,
) -> Result<SignerIdentity, String> {
    let (tag, mut list, tail) =
        tlv(ext_wrapper).ok_or_else(|| "certificate extensions are malformed".to_string())?;
    if tag != 0x30 || !tail.is_empty() {
        return Err("certificate extensions are malformed".to_string());
    }
    let mut id = SignerIdentity::default();
    let mut seen_fulcio = [false; 256];
    while !list.is_empty() {
        let (tag, ext, rest) =
            tlv(list).ok_or_else(|| "certificate extension is malformed".to_string())?;
        list = rest;
        if tag != 0x30 {
            return Err("certificate extension is malformed".to_string());
        }
        // Extension ::= SEQUENCE { extnID OID, critical BOOLEAN DEFAULT FALSE, extnValue OCTET STRING }
        let (tag, oid, mut after) =
            tlv(ext).ok_or_else(|| "certificate extension OID is malformed".to_string())?;
        if tag != 0x06 {
            return Err("certificate extension OID is malformed".to_string());
        }
        let (mut tag, mut value, mut next) =
            tlv(after).ok_or_else(|| "certificate extension value is malformed".to_string())?;
        if tag == 0x01 {
            after = next;
            (tag, value, next) =
                tlv(after).ok_or_else(|| "certificate extension value is malformed".to_string())?;
        }
        if tag != 0x04 || !next.is_empty() {
            return Err("certificate extension value is malformed".to_string());
        }
        if require_leaf_usage && oid == OID_KEY_USAGE && !key_usage_allows_digital_signature(value)
        {
            return Err("certificate KeyUsage does not allow digitalSignature".to_string());
        }
        if require_leaf_usage && oid == OID_EXT_KEY_USAGE && !eku_allows_code_signing(value) {
            return Err("certificate ExtendedKeyUsage does not allow codeSigning".to_string());
        }
        let Some(number) = oid
            .strip_prefix(&FULCIO_ARC[..])
            .and_then(|n| <[u8; 1]>::try_from(n).ok())
            .map(|[n]| n)
        else {
            continue;
        };
        if seen_fulcio[usize::from(number)] {
            return Err(format!("duplicate Fulcio extension .{number}"));
        }
        seen_fulcio[usize::from(number)] = true;
        let slot = match number {
            8 => &mut id.issuer,
            9 => &mut id.build_signer,
            12 => &mut id.source_repo,
            14 => &mut id.source_ref,
            _ => continue,
        };
        *slot = Some(
            fulcio_string(number, value)
                .ok_or_else(|| format!("malformed Fulcio extension .{number}"))?,
        );
    }
    Ok(id)
}

/// Parse an X.509 `Validity ::= SEQUENCE { notBefore Time, notAfter Time }` body.
fn parse_validity(validity: &[u8]) -> Result<(i64, i64), String> {
    let Some((start_tag, start_bytes, val_rest)) = tlv(validity) else {
        return Err("its certificate notBefore is malformed".to_string());
    };
    let Some((end_tag, end_bytes, val_tail)) = tlv(val_rest) else {
        return Err("its certificate notAfter is malformed".to_string());
    };
    if !val_tail.is_empty() {
        return Err("its certificate validity has trailing data".to_string());
    }
    let (Some(not_before), Some(not_after)) = (
        parse_x509_time(start_tag, start_bytes),
        parse_x509_time(end_tag, end_bytes),
    ) else {
        return Err("its certificate validity timestamps could not be parsed".to_string());
    };
    if not_before >= not_after {
        return Err(
            "its certificate has an invalid validity window (notBefore >= notAfter)".to_string(),
        );
    }
    Ok((not_before, not_after))
}

/// Strictly parse a DER X.509 v3 certificate into its TBS bytes, signature, validity window,
/// ECDSA public key, and Fulcio identity extensions.
fn parse_certificate(cert: &[u8], require_leaf_usage: bool) -> Result<ParsedCert<'_>, String> {
    let err = |msg: &str| Err(msg.to_string());
    // Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signatureValue }
    let Some((0x30, cert_body, cert_tail)) = tlv(cert) else {
        return err("its certificate could not be read");
    };
    if !cert_tail.is_empty() {
        return err("its certificate has trailing data");
    }
    let Some(RawTlv {
        tag: 0x30,
        content: tbs,
        raw: tbs_raw,
        rest,
    }) = tlv_with_raw(cert_body)
    else {
        return err("its certificate TBSCertificate could not be read");
    };
    let Some((0x30, outer_alg, rest)) = tlv(rest) else {
        return err("its certificate signatureAlgorithm could not be read");
    };
    let Some((0x03, sig_bits, tail)) = tlv(rest) else {
        return err("its certificate signatureValue could not be read");
    };
    if !tail.is_empty() {
        return err("its certificate has unexpected trailing fields");
    }
    let Some((&0, sig_bytes)) = sig_bits.split_first() else {
        return err("its certificate signatureValue is malformed");
    };
    let Some(sig_alg_oid) = parse_algorithm_oid(outer_alg) else {
        return err("its certificate signatureAlgorithm OID is malformed");
    };

    // TBSCertificate: [0] version (v3 = 2), serialNumber, signature, issuer, validity,
    // subject, subjectPublicKeyInfo, optional [1]/[2], [3] extensions.
    let Some((first_tag, first_val, mut cursor)) = tlv(tbs) else {
        return err("its certificate TBSCertificate is empty");
    };
    if first_tag == 0xA0 {
        let Some((0x02, ver, ver_tail)) = tlv(first_val) else {
            return err("its certificate version is malformed");
        };
        if ver != [2] || !ver_tail.is_empty() {
            return err("its certificate is not X.509 v3");
        }
        let Some((0x02, _, next)) = tlv(cursor) else {
            return err("its certificate serialNumber is malformed");
        };
        cursor = next;
    } else if first_tag != 0x02 {
        return err("its certificate serialNumber is malformed");
    }
    let Some((0x30, inner_alg, next)) = tlv(cursor) else {
        return err("its certificate inner signature algorithm is malformed");
    };
    if parse_algorithm_oid(inner_alg) != Some(sig_alg_oid) {
        return err("its certificate signature algorithms do not match");
    }
    let Some((0x30, _, next)) = tlv(next) else {
        return err("its certificate issuer is malformed");
    };
    let Some((0x30, validity, next)) = tlv(next) else {
        return err("its certificate validity is malformed");
    };
    let (not_before, not_after) = parse_validity(validity)?;
    let Some((0x30, _, next)) = tlv(next) else {
        return err("its certificate subject is malformed");
    };
    let Some((0x30, spki, mut cursor)) = tlv(next) else {
        return err("its certificate public key is malformed");
    };
    let Some(public_key) = parse_ecdsa_spki(spki) else {
        return err("its certificate does not carry a supported ECDSA P-256 or P-384 public key");
    };

    let mut extensions = None;
    while !cursor.is_empty() {
        let Some((tag, content, next)) = tlv(cursor) else {
            return err("its certificate trailing TBSCertificate field is malformed");
        };
        match tag {
            0x81 | 0x82 if extensions.is_none() => {}
            0xA3 if extensions.is_none() => extensions = Some(content),
            _ => return err("its certificate contains unexpected TBSCertificate fields"),
        }
        cursor = next;
    }

    let identity = match extensions {
        Some(ext) => parse_extensions(ext, require_leaf_usage)?,
        None if require_leaf_usage => return err("its certificate has no extensions"),
        None => SignerIdentity::default(),
    };

    Ok(ParsedCert {
        tbs_raw,
        sig_alg_oid,
        sig_bytes,
        not_before,
        not_after,
        public_key,
        identity,
    })
}

/// Read the signer identity out of a DER X.509 certificate. `None` when it is not a
/// well-formed certificate.
#[cfg(test)]
pub fn identity_from_der(cert: &[u8]) -> Option<SignerIdentity> {
    parse_certificate(cert, true).ok().map(|c| c.identity)
}

/// Extract DER certificate(s) from a Sigstore bundle as GitHub's attestations API returns it:
/// `verificationMaterial.certificate.rawBytes` (bundle v0.3), or all entries of
/// `verificationMaterial.x509CertificateChain.certificates` (v0.1/0.2).
fn bundle_certificates(attestation: &serde_json::Value) -> Option<Vec<Vec<u8>>> {
    let material = attestation.pointer("/bundle/verificationMaterial")?;
    if let Some(raw) = material
        .pointer("/certificate/rawBytes")
        .and_then(serde_json::Value::as_str)
    {
        let der = base64::engine::general_purpose::STANDARD.decode(raw).ok()?;
        return Some(vec![der]);
    }
    let certs = material
        .pointer("/x509CertificateChain/certificates")
        .and_then(serde_json::Value::as_array)?;
    if certs.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(certs.len());
    for entry in certs {
        let raw = entry.get("rawBytes").and_then(serde_json::Value::as_str)?;
        let der = base64::engine::general_purpose::STANDARD.decode(raw).ok()?;
        out.push(der);
    }
    Some(out)
}

/// DSSEv1 Pre-Authentication Encoding (`PAE(type, body)`):
/// `"DSSEv1" SP LEN(type) SP type SP LEN(body) SP body`.
fn dsse_pae(payload_type: &str, payload: &[u8]) -> Vec<u8> {
    let prefix = format!(
        "DSSEv1 {} {} {} ",
        payload_type.len(),
        payload_type,
        payload.len()
    );
    let mut out = Vec::with_capacity(prefix.len() + payload.len());
    out.extend_from_slice(prefix.as_bytes());
    out.extend_from_slice(payload);
    out
}

#[derive(Debug, Deserialize)]
struct InTotoStatement {
    #[serde(rename = "_type")]
    stmt_type: String,
    #[serde(rename = "predicateType", default)]
    predicate_type: String,
    #[serde(default)]
    subject: Vec<InTotoSubject>,
}

#[derive(Debug, Deserialize)]
struct InTotoSubject {
    #[serde(default)]
    digest: BTreeMap<String, String>,
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Check any `tlogEntries[].integratedTime` against the leaf certificate's validity window.
fn check_tlog_timestamps(
    attestation: &serde_json::Value,
    leaf: &ParsedCert<'_>,
) -> Result<(), String> {
    let Some(entries) = attestation
        .pointer("/bundle/verificationMaterial/tlogEntries")
        .and_then(serde_json::Value::as_array)
    else {
        return Ok(());
    };
    for entry in entries {
        let Some(raw) = entry.get("integratedTime") else {
            continue;
        };
        let ts = match raw {
            serde_json::Value::Number(n) => n.as_i64(),
            serde_json::Value::String(s) => s.parse::<i64>().ok(),
            _ => None,
        }
        .ok_or_else(|| "transparency log integratedTime could not be parsed".to_string())?;
        if ts < leaf.not_before || ts > leaf.not_after {
            return Err(
                "signing certificate was not valid at the transparency log integratedTime"
                    .to_string(),
            );
        }
    }
    Ok(())
}

/// Verify the DSSE envelope's in-toto statement, subject SHA-256 binding, and ECDSA signature
/// under `leaf_key`.
fn verify_dsse_envelope(
    attestation: &serde_json::Value,
    leaf_key: &LeafPublicKey,
    expected_sha256: &str,
) -> Result<(), String> {
    let envelope = attestation
        .pointer("/bundle/dsseEnvelope")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| "bundle has no dsseEnvelope".to_string())?;
    let payload_type = envelope
        .get("payloadType")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "dsseEnvelope has no payloadType".to_string())?;
    if payload_type != INTOTO_PAYLOAD_TYPE {
        return Err(format!(
            "dsseEnvelope payloadType is {payload_type}, not {INTOTO_PAYLOAD_TYPE}"
        ));
    }
    let payload_b64 = envelope
        .get("payload")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "dsseEnvelope has no payload".to_string())?;
    let payload_bytes = base64::engine::general_purpose::STANDARD
        .decode(payload_b64)
        .map_err(|_| "dsseEnvelope payload is not valid base64".to_string())?;
    let stmt: InTotoStatement = serde_json::from_slice(&payload_bytes)
        .map_err(|_| "dsseEnvelope payload is not a valid in-toto statement".to_string())?;
    if !matches!(
        stmt.stmt_type.as_str(),
        "https://in-toto.io/Statement/v1" | "https://in-toto.io/Statement/v0.1"
    ) {
        return Err(format!(
            "in-toto statement _type is {}, expected Statement/v1",
            stmt.stmt_type
        ));
    }
    if !matches!(
        stmt.predicate_type.as_str(),
        "https://slsa.dev/provenance/v1" | "https://slsa.dev/provenance/v0.2"
    ) {
        return Err(format!(
            "in-toto statement predicateType is {}, expected SLSA provenance",
            stmt.predicate_type
        ));
    }
    let subject_matches = stmt.subject.iter().any(|s| {
        s.digest
            .get("sha256")
            .is_some_and(|d| is_sha256_hex(d) && d.eq_ignore_ascii_case(expected_sha256))
    });
    if !subject_matches {
        return Err(
            "in-toto statement subject digest.sha256 does not match the site's forge-manifest.json"
                .to_string(),
        );
    }
    let sigs = envelope
        .get("signatures")
        .and_then(serde_json::Value::as_array)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "dsseEnvelope has no signatures".to_string())?;
    let pae = dsse_pae(payload_type, &payload_bytes);
    let verified = sigs.iter().any(|entry| {
        entry
            .get("sig")
            .and_then(serde_json::Value::as_str)
            .and_then(|s| base64::engine::general_purpose::STANDARD.decode(s).ok())
            .is_some_and(|sig_bytes| leaf_key.verify_der(&pae, &sig_bytes))
    });
    if !verified {
        return Err("DSSE signature did not verify under the signing certificate".to_string());
    }
    Ok(())
}

/// Verify one attestation JSON object from GitHub's attestations API.
fn verify_one(
    attestation: &serde_json::Value,
    expected: &ExpectedSigner,
    expected_sha256: &str,
) -> Result<(), String> {
    let cert_ders = bundle_certificates(attestation)
        .ok_or_else(|| "its certificate could not be read".to_string())?;
    let mut parsed = Vec::with_capacity(cert_ders.len());
    for (idx, der) in cert_ders.iter().enumerate() {
        parsed.push(parse_certificate(der, idx == 0)?);
    }
    // Verify any adjacent chain links present in v0.1/v0.2 x509CertificateChain bundles.
    for link in parsed.windows(2) {
        let (child, issuer) = (&link[0], &link[1]);
        if child.not_before < issuer.not_before || child.not_before > issuer.not_after {
            return Err("certificate chain validity window does not cover leaf".to_string());
        }
        if !issuer.public_key.matches_sig_alg(child.sig_alg_oid)
            || !issuer.public_key.verify_der(child.tbs_raw, child.sig_bytes)
        {
            return Err("certificate chain signature did not verify".to_string());
        }
    }
    let leaf = &parsed[0];
    leaf.identity.check(expected)?;
    check_tlog_timestamps(attestation, leaf)?;
    verify_dsse_envelope(attestation, &leaf.public_key, expected_sha256)
}

/// The outcome of checking a list of attestations (as GitHub's API returns them) against the
/// expected signer and manifest SHA-256.
#[derive(Debug, PartialEq, Eq)]
pub enum SignerCheck {
    /// At least one attestation passed certificate parsing, Fulcio signer identity, in-toto
    /// subject digest binding, and DSSE ECDSA signature verification. Holds the matching indices.
    Verified(Vec<usize>),
    /// None did; one reason per attestation, in order.
    NotSigned(Vec<String>),
}

/// Verify which of `attestations` are cryptographically signed DSSE attestations by `expected`
/// whose in-toto subject `digest.sha256` equals `expected_sha256`.
pub fn check_attestations(
    attestations: &[serde_json::Value],
    expected: &ExpectedSigner,
    expected_sha256: &str,
) -> SignerCheck {
    if !is_sha256_hex(expected_sha256) {
        return SignerCheck::NotSigned(vec![
            "expected manifest digest is not valid SHA-256 hex".into()
        ]);
    }
    let mut verified = Vec::new();
    let mut reasons = Vec::new();
    for (idx, a) in attestations.iter().enumerate() {
        match verify_one(a, expected, expected_sha256) {
            Ok(()) => verified.push(idx),
            Err(why) => reasons.push(why),
        }
    }
    if verified.is_empty() {
        SignerCheck::NotSigned(reasons)
    } else {
        SignerCheck::Verified(verified)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Signer as _;
    use serde_json::json;

    /// A real signing certificate of this repository's Pages deploy on master (public data).
    const REAL_CERT: &str = include_str!("testdata/pages-attestation-cert.b64");
    const MANIFEST_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const OTHER_SHA: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn official() -> ExpectedSigner {
        ExpectedSigner::parse(DEFAULT_SIGNER_WORKFLOW).unwrap()
    }

    fn encode(tag: u8, content: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        let n = u16::try_from(content.len()).unwrap();
        match n {
            0..=0x7F => out.push(u8::try_from(n).unwrap()),
            0x80..=0xFF => out.extend([0x81, u8::try_from(n).unwrap()]),
            _ => out.extend([
                0x82,
                u8::try_from(n >> 8).unwrap(),
                u8::try_from(n & 0xFF).unwrap(),
            ]),
        }
        out.extend_from_slice(content);
        out
    }

    fn extension(oid: &[u8], value: &[u8]) -> Vec<u8> {
        let mut body = encode(0x06, oid);
        body.extend(encode(0x04, value));
        encode(0x30, &body)
    }

    fn fulcio_extension(number: u8, text: &str) -> Vec<u8> {
        let mut oid = FULCIO_ARC.to_vec();
        oid.push(number);
        let value = if number >= 8 {
            encode(0x0C, text.as_bytes())
        } else {
            text.as_bytes().to_vec()
        };
        extension(&oid, &value)
    }

    fn p256_key(seed: u8) -> p256::ecdsa::SigningKey {
        let mut raw = [0u8; 32];
        raw[31] = seed;
        p256::ecdsa::SigningKey::from_slice(&raw).unwrap()
    }

    fn p384_key(seed: u8) -> p384::ecdsa::SigningKey {
        let mut raw = [0u8; 48];
        raw[47] = seed;
        p384::ecdsa::SigningKey::from_slice(&raw).unwrap()
    }

    fn build_tbs(
        curve_oid: &[u8],
        sec1_pub: &[u8],
        sig_alg_oid: &[u8],
        not_before: &[u8],
        not_after: &[u8],
        exts: &[u8],
    ) -> Vec<u8> {
        let mut tbs = Vec::new();
        // version [0] EXPLICIT INTEGER 2 (v3)
        tbs.extend(encode(0xA0, &encode(0x02, &[2])));
        // serialNumber
        tbs.extend(encode(0x02, &[1]));
        // signature AlgorithmIdentifier
        tbs.extend(encode(0x30, &encode(0x06, sig_alg_oid)));
        // issuer Name (empty SEQUENCE)
        tbs.extend(encode(0x30, &[]));
        // validity
        let mut val = encode(0x17, not_before);
        val.extend(encode(0x17, not_after));
        tbs.extend(encode(0x30, &val));
        // subject Name (empty SEQUENCE)
        tbs.extend(encode(0x30, &[]));
        // subjectPublicKeyInfo
        let mut spki_alg = encode(0x06, &OID_EC_PUBLIC_KEY);
        spki_alg.extend(encode(0x06, curve_oid));
        let mut spki_bits = vec![0u8];
        spki_bits.extend_from_slice(sec1_pub);
        let mut spki = encode(0x30, &spki_alg);
        spki.extend(encode(0x03, &spki_bits));
        tbs.extend(encode(0x30, &spki));
        // [3] extensions
        tbs.extend(encode(0xA3, &encode(0x30, exts)));
        encode(0x30, &tbs)
    }

    fn wrap_cert(tbs: &[u8], sig_alg_oid: &[u8], sig_der: &[u8]) -> Vec<u8> {
        let mut body = tbs.to_vec();
        body.extend(encode(0x30, &encode(0x06, sig_alg_oid)));
        let mut sig_bits = vec![0u8];
        sig_bits.extend_from_slice(sig_der);
        body.extend(encode(0x03, &sig_bits));
        encode(0x30, &body)
    }

    fn fulcio_exts(issuer: &str, signer: &str, repo: &str, git_ref: &str) -> Vec<u8> {
        let mut exts = Vec::new();
        // KeyUsage: digitalSignature (bit 0 = 0x80, 7 unused bits)
        exts.extend(extension(&OID_KEY_USAGE, &encode(0x03, &[7, 0x80])));
        // EKU: codeSigning
        exts.extend(extension(
            &OID_EXT_KEY_USAGE,
            &encode(0x30, &encode(0x06, &OID_CODE_SIGNING)),
        ));
        exts.extend(fulcio_extension(8, issuer));
        exts.extend(fulcio_extension(9, signer));
        exts.extend(fulcio_extension(12, repo));
        exts.extend(fulcio_extension(14, git_ref));
        exts
    }

    fn cert_p256(
        key: &p256::ecdsa::SigningKey,
        issuer: &str,
        signer: &str,
        repo: &str,
        git_ref: &str,
    ) -> Vec<u8> {
        let pub_bytes = key.verifying_key().to_encoded_point(false);
        let exts = fulcio_exts(issuer, signer, repo, git_ref);
        let tbs = build_tbs(
            &OID_PRIME256V1,
            pub_bytes.as_bytes(),
            &OID_ECDSA_SHA256,
            b"261016214836Z",
            b"261016215836Z",
            &exts,
        );
        let sig: p256::ecdsa::Signature = key.sign(&tbs);
        wrap_cert(&tbs, &OID_ECDSA_SHA256, sig.to_der().as_bytes())
    }

    fn statement_bytes(sha256: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "_type": "https://in-toto.io/Statement/v1",
            "predicateType": "https://slsa.dev/provenance/v1",
            "subject": [{ "name": "forge-manifest.json", "digest": { "sha256": sha256 } }],
            "predicate": {}
        }))
        .unwrap()
    }

    fn signed_attestation_p256(
        key: &p256::ecdsa::SigningKey,
        der: &[u8],
        sha256: &str,
    ) -> serde_json::Value {
        let payload = statement_bytes(sha256);
        let pae = dsse_pae(INTOTO_PAYLOAD_TYPE, &payload);
        let sig: p256::ecdsa::Signature = key.sign(&pae);
        let b64 = base64::engine::general_purpose::STANDARD;
        json!({
            "bundle": {
                "mediaType": "application/vnd.dev.sigstore.bundle.v0.3+json",
                "verificationMaterial": {
                    "certificate": { "rawBytes": b64.encode(der) },
                    "tlogEntries": [{ "integratedTime": "1792187400" }]
                },
                "dsseEnvelope": {
                    "payloadType": INTOTO_PAYLOAD_TYPE,
                    "payload": b64.encode(&payload),
                    "signatures": [{ "sig": b64.encode(sig.to_der().as_bytes()) }]
                }
            }
        })
    }

    const ISSUER: &str = "https://token.actions.githubusercontent.com";
    const SIGNER: &str =
        "https://github.com/PastaPastaPasta/dash-forge/.github/workflows/pages.yml@refs/heads/master";
    const REPO: &str = "https://github.com/PastaPastaPasta/dash-forge";

    #[test]
    fn reads_the_identity_and_key_of_a_real_certificate() {
        let der = base64::engine::general_purpose::STANDARD
            .decode(REAL_CERT.trim())
            .unwrap();
        let parsed = parse_certificate(&der, true).unwrap();
        assert_eq!(parsed.identity.issuer.as_deref(), Some(ISSUER));
        assert_eq!(parsed.identity.build_signer.as_deref(), Some(SIGNER));
        assert_eq!(parsed.identity.source_repo.as_deref(), Some(REPO));
        assert_eq!(
            parsed.identity.source_ref.as_deref(),
            Some("refs/heads/master")
        );
        assert!(matches!(parsed.public_key, LeafPublicKey::P256(_)));
        assert_eq!(parsed.not_after - parsed.not_before, 600);
        parsed.identity.check(&official()).unwrap();
        // A cert-only JSON without a signed DSSE envelope MUST fail check_attestations.
        let cert_only = json!({"bundle": {"verificationMaterial": {"certificate": {
            "rawBytes": base64::engine::general_purpose::STANDARD.encode(&der)
        }}}});
        assert!(matches!(
            check_attestations(&[cert_only], &official(), MANIFEST_SHA),
            SignerCheck::NotSigned(_)
        ));
    }

    #[test]
    fn valid_p256_and_p384_signed_bundles_pass() {
        let k256 = p256_key(7);
        let der = cert_p256(&k256, ISSUER, SIGNER, REPO, "refs/heads/master");
        let att = signed_attestation_p256(&k256, &der, MANIFEST_SHA);
        assert_eq!(
            check_attestations(&[att], &official(), MANIFEST_SHA),
            SignerCheck::Verified(vec![0])
        );

        let k384 = p384_key(9);
        let pub_bytes = k384.verifying_key().to_encoded_point(false);
        let exts = fulcio_exts(ISSUER, SIGNER, REPO, "refs/heads/master");
        let tbs = build_tbs(
            &OID_SECP384R1,
            pub_bytes.as_bytes(),
            &OID_ECDSA_SHA384,
            b"261016214836Z",
            b"261016215836Z",
            &exts,
        );
        let c_sig: p384::ecdsa::Signature = k384.sign(&tbs);
        let der384 = wrap_cert(&tbs, &OID_ECDSA_SHA384, c_sig.to_der().as_bytes());
        let payload = statement_bytes(MANIFEST_SHA);
        let pae = dsse_pae(INTOTO_PAYLOAD_TYPE, &payload);
        let d_sig: p384::ecdsa::Signature = k384.sign(&pae);
        let b64 = base64::engine::general_purpose::STANDARD;
        let att384 = json!({
            "bundle": {
                "verificationMaterial": {
                    "certificate": { "rawBytes": b64.encode(&der384) }
                },
                "dsseEnvelope": {
                    "payloadType": INTOTO_PAYLOAD_TYPE,
                    "payload": b64.encode(&payload),
                    "signatures": [{ "sig": b64.encode(d_sig.to_der().as_bytes()) }]
                }
            }
        });
        assert_eq!(
            check_attestations(&[att384], &official(), MANIFEST_SHA),
            SignerCheck::Verified(vec![0])
        );
    }

    #[test]
    fn rejects_misbound_subject_digest_and_forged_dsse_signatures() {
        let k1 = p256_key(11);
        let k2 = p256_key(12);
        let der = cert_p256(&k1, ISSUER, SIGNER, REPO, "refs/heads/master");

        // 1. Valid signature, but statement subject digest is for a different manifest!
        let misbound = signed_attestation_p256(&k1, &der, OTHER_SHA);
        match check_attestations(&[misbound], &official(), MANIFEST_SHA) {
            SignerCheck::NotSigned(why) => {
                assert!(why[0].contains("subject digest.sha256"), "{why:?}");
            }
            SignerCheck::Verified(_) => panic!("misbound subject digest must fail"),
        }

        // 2. Tampered DSSE signature bytes!
        let mut tampered_sig = signed_attestation_p256(&k1, &der, MANIFEST_SHA);
        let bad_sig = base64::engine::general_purpose::STANDARD.encode(b"not-a-valid-sig");
        tampered_sig["bundle"]["dsseEnvelope"]["signatures"][0]["sig"] = json!(bad_sig);
        match check_attestations(&[tampered_sig], &official(), MANIFEST_SHA) {
            SignerCheck::NotSigned(why) => {
                assert!(why[0].contains("DSSE signature"), "{why:?}");
            }
            SignerCheck::Verified(_) => panic!("tampered signature must fail"),
        }

        // 3. Signature made by a different key than the leaf certificate's public key!
        let wrong_key = signed_attestation_p256(&k2, &der, MANIFEST_SHA);
        assert!(matches!(
            check_attestations(&[wrong_key], &official(), MANIFEST_SHA),
            SignerCheck::NotSigned(_)
        ));

        // 4. Tampered payload after signing!
        let mut tampered_payload = signed_attestation_p256(&k1, &der, MANIFEST_SHA);
        let mut p = statement_bytes(MANIFEST_SHA);
        p.push(b' ');
        tampered_payload["bundle"]["dsseEnvelope"]["payload"] =
            json!(base64::engine::general_purpose::STANDARD.encode(&p));
        assert!(matches!(
            check_attestations(&[tampered_payload], &official(), MANIFEST_SHA),
            SignerCheck::NotSigned(_)
        ));

        // 5. Transparency log integratedTime outside leaf certificate validity window!
        let mut expired = signed_attestation_p256(&k1, &der, MANIFEST_SHA);
        expired["bundle"]["verificationMaterial"]["tlogEntries"][0]["integratedTime"] =
            json!("1792199999");
        match check_attestations(&[expired], &official(), MANIFEST_SHA) {
            SignerCheck::NotSigned(why) => {
                assert!(why[0].contains("integratedTime"), "{why:?}");
            }
            SignerCheck::Verified(_) => panic!("expired cert at integratedTime must fail"),
        }
    }

    #[test]
    fn only_the_signer_differs_and_each_difference_fails() {
        let k = p256_key(5);
        let master = "refs/heads/master";
        let cases = [
            (
                cert_p256(
                    &k,
                    ISSUER,
                    "https://github.com/PastaPastaPasta/dash-forge/.github/workflows/release.yml@refs/heads/master",
                    REPO,
                    master,
                ),
                "signing workflow",
            ),
            (
                cert_p256(
                    &k,
                    ISSUER,
                    "https://github.com/PastaPastaPasta/dash-forge/.github/workflows/pages.yml@refs/heads/evil",
                    REPO,
                    "refs/heads/evil",
                ),
                "signing workflow",
            ),
            (
                cert_p256(
                    &k,
                    ISSUER,
                    "https://github.com/someone/dash-forge/.github/workflows/pages.yml@refs/heads/master",
                    "https://github.com/someone/dash-forge",
                    master,
                ),
                "signing workflow",
            ),
            (
                cert_p256(
                    &k,
                    ISSUER,
                    SIGNER,
                    "https://github.com/someone/dash-forge",
                    master,
                ),
                "source repository",
            ),
            (
                cert_p256(&k, ISSUER, SIGNER, REPO, "refs/heads/evil"),
                "source ref",
            ),
            (
                cert_p256(&k, "https://accounts.google.com", SIGNER, REPO, master),
                "issuer",
            ),
        ];
        for (der, what) in cases {
            let att = signed_attestation_p256(&k, &der, MANIFEST_SHA);
            match check_attestations(&[att], &official(), MANIFEST_SHA) {
                SignerCheck::NotSigned(why) => {
                    assert_eq!(why.len(), 1);
                    assert!(why[0].starts_with(what), "{} vs {what}", why[0]);
                }
                SignerCheck::Verified(_) => panic!("{what} should have failed"),
            }
        }
    }

    #[test]
    fn one_good_attestation_among_others_is_enough() {
        let k = p256_key(3);
        let bad = signed_attestation_p256(
            &k,
            &cert_p256(&k, ISSUER, SIGNER, REPO, "refs/heads/evil"),
            MANIFEST_SHA,
        );
        let good = signed_attestation_p256(
            &k,
            &cert_p256(&k, ISSUER, SIGNER, REPO, "refs/heads/master"),
            MANIFEST_SHA,
        );
        assert_eq!(
            check_attestations(&[bad, good], &official(), MANIFEST_SHA),
            SignerCheck::Verified(vec![1])
        );
        assert_eq!(
            check_attestations(&[], &official(), MANIFEST_SHA),
            SignerCheck::NotSigned(vec![])
        );
    }

    #[test]
    fn a_certificate_that_is_unreadable_or_missing_fields_fails() {
        let junk = json!({"bundle": {"verificationMaterial": {"certificate": {
            "rawBytes": base64::engine::general_purpose::STANDARD.encode(b"not a certificate")
        }}}});
        let no_bundle = json!({"repository_id": 1});
        let bare = json!({"bundle": {"verificationMaterial": {"certificate": {
            "rawBytes": base64::engine::general_purpose::STANDARD.encode(encode(0x30, &encode(0x30, &encode(0x02, &[1]))))
        }}}});
        for a in [junk, no_bundle, bare] {
            assert!(matches!(
                check_attestations(&[a], &official(), MANIFEST_SHA),
                SignerCheck::NotSigned(_)
            ));
        }
        let der = base64::engine::general_purpose::STANDARD
            .decode(REAL_CERT.trim())
            .unwrap();
        assert!(identity_from_der(&der[..der.len() / 2]).is_none());
    }

    #[test]
    fn v01_certificate_chain_signature_is_verified() {
        let ca_key = p256_key(20);
        let leaf_key = p256_key(21);
        let ca_pub = ca_key.verifying_key().to_encoded_point(false);
        let ca_tbs = build_tbs(
            &OID_PRIME256V1,
            ca_pub.as_bytes(),
            &OID_ECDSA_SHA256,
            b"260101000000Z",
            b"270101000000Z",
            &[],
        );
        let ca_sig: p256::ecdsa::Signature = ca_key.sign(&ca_tbs);
        let ca_der = wrap_cert(&ca_tbs, &OID_ECDSA_SHA256, ca_sig.to_der().as_bytes());

        let leaf_pub = leaf_key.verifying_key().to_encoded_point(false);
        let exts = fulcio_exts(ISSUER, SIGNER, REPO, "refs/heads/master");
        let leaf_tbs = build_tbs(
            &OID_PRIME256V1,
            leaf_pub.as_bytes(),
            &OID_ECDSA_SHA256,
            b"261016214836Z",
            b"261016215836Z",
            &exts,
        );
        let leaf_sig: p256::ecdsa::Signature = ca_key.sign(&leaf_tbs);
        let leaf_der = wrap_cert(&leaf_tbs, &OID_ECDSA_SHA256, leaf_sig.to_der().as_bytes());

        let payload = statement_bytes(MANIFEST_SHA);
        let pae = dsse_pae(INTOTO_PAYLOAD_TYPE, &payload);
        let dsse_sig: p256::ecdsa::Signature = leaf_key.sign(&pae);
        let b64 = base64::engine::general_purpose::STANDARD;
        let bundle = json!({
            "bundle": {
                "verificationMaterial": {
                    "x509CertificateChain": {
                        "certificates": [
                            {"rawBytes": b64.encode(&leaf_der)},
                            {"rawBytes": b64.encode(&ca_der)}
                        ]
                    }
                },
                "dsseEnvelope": {
                    "payloadType": INTOTO_PAYLOAD_TYPE,
                    "payload": b64.encode(&payload),
                    "signatures": [{ "sig": b64.encode(dsse_sig.to_der().as_bytes()) }]
                }
            }
        });
        assert_eq!(
            check_attestations(&[bundle], &official(), MANIFEST_SHA),
            SignerCheck::Verified(vec![0])
        );

        // If leaf cert was NOT signed by the CA cert in the chain, reject!
        let bad_leaf_der = cert_p256(&leaf_key, ISSUER, SIGNER, REPO, "refs/heads/master");
        let bad_chain = json!({
            "bundle": {
                "verificationMaterial": {
                    "x509CertificateChain": {
                        "certificates": [
                            {"rawBytes": b64.encode(&bad_leaf_der)},
                            {"rawBytes": b64.encode(&ca_der)}
                        ]
                    }
                },
                "dsseEnvelope": {
                    "payloadType": INTOTO_PAYLOAD_TYPE,
                    "payload": b64.encode(&payload),
                    "signatures": [{ "sig": b64.encode(dsse_sig.to_der().as_bytes()) }]
                }
            }
        });
        assert!(matches!(
            check_attestations(&[bad_chain], &official(), MANIFEST_SHA),
            SignerCheck::NotSigned(_)
        ));
    }

    #[test]
    fn a_custom_signer_workflow_is_matched_exactly() {
        let k = p256_key(15);
        let custom = ExpectedSigner::parse("someone/fork/.github/workflows/site.yaml").unwrap();
        assert_eq!(custom.repo, "someone/fork");
        let der = cert_p256(
            &k,
            ISSUER,
            "https://github.com/someone/fork/.github/workflows/site.yaml@refs/heads/master",
            "https://github.com/someone/fork",
            "refs/heads/master",
        );
        assert_eq!(
            check_attestations(
                &[signed_attestation_p256(&k, &der, MANIFEST_SHA)],
                &custom,
                MANIFEST_SHA
            ),
            SignerCheck::Verified(vec![0])
        );
        let real = cert_p256(&k, ISSUER, SIGNER, REPO, "refs/heads/master");
        assert!(matches!(
            check_attestations(
                &[signed_attestation_p256(&k, &real, MANIFEST_SHA)],
                &custom,
                MANIFEST_SHA
            ),
            SignerCheck::NotSigned(_)
        ));
    }

    #[test]
    fn dsse_pae_matches_spec_example() {
        assert_eq!(
            dsse_pae("http://example.com/HelloWorld", b"hello world"),
            b"DSSEv1 29 http://example.com/HelloWorld 11 hello world"
        );
    }

    #[test]
    fn x509_time_parsing_handles_utc_and_generalized_time() {
        assert_eq!(parse_x509_time(0x17, b"700101000000Z"), Some(0));
        assert_eq!(parse_x509_time(0x18, b"19700101000000Z"), Some(0));
        assert_eq!(parse_x509_time(0x17, b"261016214836Z"), Some(1_792_187_316));
        assert_eq!(parse_x509_time(0x17, b"261016215836Z"), Some(1_792_187_916));
        assert_eq!(parse_x509_time(0x17, b"260229000000Z"), None); // 2026 not leap year
        assert_eq!(parse_x509_time(0x17, b"240229000000Z"), Some(1_709_164_800));
    }

    #[test]
    fn signer_workflow_values_are_validated() {
        for ok in [
            DEFAULT_SIGNER_WORKFLOW,
            "a/b/.github/workflows/c.yaml",
            "a-b/c_d/.github/workflows/e-f.yml",
        ] {
            assert!(ExpectedSigner::parse(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "pages.yml",
            "owner/repo",
            "owner/repo/pages.yml",
            "owner/repo/.github/workflows/",
            "owner/repo/.github/workflows/pages.txt",
            "owner/repo/.github/workflows/../x.yml",
            "owner/repo/.github/workflows/a/b.yml",
            "owner/repo/.github/workflows/pages.yml@refs/heads/master",
            "o wner/repo/.github/workflows/pages.yml",
            "/repo/.github/workflows/pages.yml",
        ] {
            assert!(ExpectedSigner::parse(bad).is_err(), "{bad}");
        }
    }
}
