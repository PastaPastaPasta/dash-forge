//! Gist-claim author flow (PRD 06 author mapping).
//!
//! Currently **disabled** until cryptographic on-chain verification is implemented
//! (<https://github.com/PastaPastaPasta/dash-forge/issues/915>). Calling [`verify`] always
//! returns an error and never reports a claim as verified.
//!
//! Challenge format (retained for the future on-chain implementation):
//! ```text
//! dash-forge-author-claim
//! identity: <base58 Dash identity id>
//! github: <login>
//! signature: <base64 signature over the two preceding lines>
//! ```

use anyhow::{anyhow, bail, Result};

/// Error message returned while author-claim verification is disabled.
pub const DISABLED_REASON: &str = "author-claim verification is disabled until cryptographic on-chain verification is implemented (https://github.com/PastaPastaPasta/dash-forge/issues/915)";

/// The verified result of a gist claim.
#[derive(Debug, Clone)]
pub struct AuthorClaim {
    /// The GitHub login proven controlled.
    pub github_login: String,
    /// The Dash identity id (base58) the login is bound to.
    pub identity_id: String,
    /// The gist URL that carried the challenge.
    pub gist_url: String,
    /// The signature string from the challenge.
    pub signature: String,
}

/// Extract and strictly validate the hexadecimal gist id (`^[0-9a-fA-F]+$`) from a
/// `https://gist.github.com/<user>/<id>` URL or bare hex id.
pub fn gist_id(url_or_id: &str) -> Result<&str> {
    let trimmed = url_or_id.trim().trim_end_matches('/');
    let candidate = if trimmed.contains("://") {
        let rest = trimmed.strip_prefix("https://gist.github.com/").ok_or_else(|| {
            anyhow!(
                "invalid gist URL {url_or_id:?}: expected https://gist.github.com/<user>/<id> or a hex gist id"
            )
        })?;
        let mut parts = rest.split('/');
        match (parts.next(), parts.next(), parts.next()) {
            (Some(id), None, None) => id,
            (Some(user), Some(id), None) if !user.is_empty() => id,
            _ => bail!(
                "invalid gist URL {url_or_id:?}: expected https://gist.github.com/<user>/<id> or a hex gist id"
            ),
        }
    } else if trimmed.contains('/') {
        bail!(
            "invalid gist id {url_or_id:?}: expected a hex gist id or https://gist.github.com/<user>/<id>"
        );
    } else {
        trimmed
    };
    if candidate.is_empty() || !candidate.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("invalid gist id {candidate:?}: must match ^[0-9a-fA-F]+$");
    }
    Ok(candidate)
}

/// Author-claim verification is disabled until cryptographic on-chain verification is
/// implemented (<https://github.com/PastaPastaPasta/dash-forge/issues/915>).
pub fn verify(_expected_login: &str, _gist_url: &str) -> Result<AuthorClaim> {
    bail!("{DISABLED_REASON}");
}

/// The parsed challenge fields (retained for the future on-chain implementation).
#[cfg(test)]
struct Challenge {
    identity: String,
    github: String,
    signature: String,
}

/// Parse the `identity:` / `github:` / `signature:` lines from a challenge body, requiring
/// all three and the header marker.
#[cfg(test)]
fn parse_challenge(body: &str) -> Result<Challenge> {
    let mut identity = None;
    let mut github = None;
    let mut signature = None;
    let mut header = false;
    for line in body.lines() {
        let line = line.trim();
        if line == "dash-forge-author-claim" {
            header = true;
        } else if let Some(v) = line.strip_prefix("identity:") {
            identity = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("github:") {
            github = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("signature:") {
            signature = Some(v.trim().to_string());
        }
    }
    if !header {
        bail!("challenge missing the `dash-forge-author-claim` header line");
    }
    let identity = identity.filter(|s| !s.is_empty()).ok_or_else(|| {
        anyhow!("challenge missing a non-empty `identity:` line (base58 Dash identity id)")
    })?;
    let github = github
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("challenge missing a non-empty `github:` line"))?;
    let signature = signature
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("challenge missing a non-empty `signature:` line"))?;
    if signature.len() < 16 {
        bail!(
            "challenge `signature:` is implausibly short ({} chars)",
            signature.len()
        );
    }
    Ok(Challenge {
        identity,
        github,
        signature,
    })
}

#[cfg(test)]
mod tests {
    use super::{gist_id, parse_challenge, verify};

    #[test]
    fn verify_is_disabled_until_issue_915() {
        let err = verify("octocat", "https://gist.github.com/octocat/abc123").unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("disabled"), "{msg}");
        assert!(
            msg.contains("https://github.com/PastaPastaPasta/dash-forge/issues/915"),
            "{msg}"
        );
    }

    #[test]
    fn extracts_valid_hex_gist_id() {
        assert_eq!(
            gist_id("https://gist.github.com/alice/abc123").unwrap(),
            "abc123"
        );
        assert_eq!(
            gist_id("https://gist.github.com/alice/DEADBEEF09/").unwrap(),
            "DEADBEEF09"
        );
        assert_eq!(gist_id("https://gist.github.com/abc123").unwrap(), "abc123");
        assert_eq!(gist_id("abc123").unwrap(), "abc123");
        assert_eq!(
            gist_id("  0123456789abcdefABCDEF  ").unwrap(),
            "0123456789abcdefABCDEF"
        );
    }

    #[test]
    fn rejects_invalid_or_traversal_gist_ids() {
        for bad in [
            "",
            "   ",
            "/",
            "not-hex-xyz",
            "abc123?per_page=1",
            "abc123#file",
            "../repos/o/r",
            "alice/abc123",
            "-abc123",
            "http://gist.github.com/alice/abc123",
            "https://evil.example/alice/abc123",
            "https://gist.github.com/alice/abc123/raw",
            "https://gist.github.com//abc123",
            "https://gist.github.com/alice/nothex!",
            "https://gist.github.com/",
        ] {
            assert!(gist_id(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn parses_wellformed_challenge() {
        let body = "dash-forge-author-claim\n\
                    identity: 8hJmcHWTsdvkHyCrk4UgjbyugDAmE7QfuCTQXpXAc7nB\n\
                    github: octocat\n\
                    signature: c2lnbmF0dXJlLXBsYWNlaG9sZGVyLWJhc2U2NA==\n";
        let c = parse_challenge(body).unwrap();
        assert_eq!(c.identity, "8hJmcHWTsdvkHyCrk4UgjbyugDAmE7QfuCTQXpXAc7nB");
        assert_eq!(c.github, "octocat");
        assert!(c.signature.len() >= 16);
    }

    #[test]
    fn rejects_incomplete_challenge() {
        assert!(parse_challenge("identity: x\ngithub: y\nsignature: zzzzzzzzzzzzzzzz").is_err());
        assert!(parse_challenge("dash-forge-author-claim\ngithub: y").is_err());
        assert!(parse_challenge(
            "dash-forge-author-claim\nidentity: x\ngithub: y\nsignature: short"
        )
        .is_err());
    }
}
