//! `dg release verify <repo> <tag>` (epic E5): whether a release's tag and assets are what was
//! first published, from the chain ([`forge_core::rules::provenance`]), and the tag's signature
//! when this directory's git holds the tag object. Exits with E504 when the tag moved, was
//! deleted or races, the assets changed since the first publish, a sealed asset list cannot be
//! verified across revisions, the release records another commit than its tag held then
//! (`release.targetOid`), or the tag carries an invalid/malformed signature, so a script can stop
//! before it installs from the tag.

use std::collections::BTreeMap;

use anyhow::{bail, Result};
use serde_json::json;

use forge_core::collab::Release;
use forge_core::rules::provenance::{
    release_provenance, ProvenanceAsset, ProvenanceRevision, ReleaseProvenance, TagVerdict,
};
use forge_core::rules::signature::{split_signed_tag, verify_tag_signature, SignatureVerdict};
use forge_core::user_error::{codes, UserError};

use crate::common::Reader;
use crate::context::Ctx;
use crate::fmt::{safe, short};

/// The tag's signature as this directory's git sees it.
enum LocalSignature {
    /// The tag object is here and carries a signature.
    Signed(SignatureVerdict),
    /// An annotated tag without a signature.
    Unsigned,
    /// The tag names a commit directly: a lightweight tag has no signature.
    Lightweight,
    /// The object is not in this directory's git (or this is no git repository).
    NotHere,
    /// The tag is signed, but the repository's signing keys could not be read.
    KeysUnread(String),
}

impl LocalSignature {
    /// Whether the tag carries a signature that failed cryptographic verification or is malformed.
    fn is_invalid(&self) -> bool {
        matches!(
            self,
            Self::Signed(v)
                if matches!(
                    v.reason.as_deref(),
                    Some("bad_signature" | "malformed")
                )
        )
    }

    fn json(&self) -> serde_json::Value {
        match self {
            Self::Signed(v) => json!({"state": "signed", "verdict": v}),
            Self::Unsigned => json!({"state": "unsigned"}),
            Self::Lightweight => json!({"state": "lightweight"}),
            Self::NotHere => json!({"state": "not-checked"}),
            Self::KeysUnread(e) => json!({"state": "not-checked", "reason": e}),
        }
    }
}

/// Outcome of inspecting sealed asset lists on a private repository's release.
#[derive(Debug, Clone, PartialEq, Eq)]
enum SealedAssetsCheck {
    /// Public release, or every sealed revision's asset list was opened and checked.
    Checked,
    /// Sealed release whose first and newest live revisions point to the same sealed
    /// `asset_manifest` hash, though the encrypted list could not be opened from storage.
    SameManifestUnopened(String),
    /// Sealed release whose asset list could not be verified (different/missing manifest or
    /// unreadable sealed revision).
    Unavailable(String),
}

impl SealedAssetsCheck {
    fn unverified_reason(&self) -> Option<&str> {
        match self {
            Self::Checked => None,
            Self::SameManifestUnopened(why) | Self::Unavailable(why) => Some(why.as_str()),
        }
    }
}

/// An unpublish, or a sealed draft (not yet published).
fn unpublished(r: &Release) -> bool {
    r.is_unpublish() || r.sealed.as_ref().is_some_and(|s| s.fields.draft)
}

/// What a release records of its target: a sealed revision's pin, and a public revision's
/// `targetOid` (read on a public repository only).
#[derive(Debug, Default, PartialEq, Eq)]
struct Recorded {
    pin: Option<String>,
    target: Option<String>,
}

/// First and newest live (published) revisions of a release, ordered by `(created_at, document_id)`.
fn live_endpoints<'a>(all: &[&'a Release]) -> (Option<&'a Release>, Option<&'a Release>) {
    let mut live: Vec<&'a Release> = all.iter().copied().filter(|r| !unpublished(r)).collect();
    live.sort_by(|a, b| (a.created_at, &a.document_id).cmp(&(b.created_at, &b.document_id)));
    (live.first().copied(), live.last().copied())
}

/// Every revision of `tag`'s release, and the target its first published revision records.
/// `opened_sealed` carries decrypted asset lists for sealed revisions (keyed by `document_id`).
fn revisions_of(
    all: &[&Release],
    public: bool,
    opened_sealed: &BTreeMap<String, Vec<ProvenanceAsset>>,
) -> (Vec<ProvenanceRevision>, Recorded) {
    let revisions = all
        .iter()
        .map(|r| ProvenanceRevision {
            id: r.document_id.clone(),
            created_at: r.created_at,
            // A sealed draft is not a publish: the release is first published when a
            // revision leaves draft.
            delta: if unpublished(r) { -1 } else { r.delta },
            publisher: r.publisher.clone(),
            assets: if r.sealed.is_some() {
                opened_sealed
                    .get(&r.document_id)
                    .cloned()
                    .unwrap_or_default()
            } else {
                r.assets
                    .iter()
                    .map(|a| ProvenanceAsset {
                        name: a.name.clone(),
                        sha256: a.sha256.clone(),
                    })
                    .collect()
            },
        })
        .collect();
    let (first, _) = live_endpoints(all);
    let pin = first
        .and_then(|r| r.sealed.as_ref())
        .and_then(|s| s.fields.target_oid.clone());
    let target = first
        .filter(|r| public && r.sealed.is_none())
        .and_then(|r| r.target_oid.clone());
    (revisions, Recorded { pin, target })
}

/// Open sealed asset lists for the first and newest live revisions so provenance can compare
/// sealed assets rather than silently treating them as empty.
async fn open_sealed_assets(
    s: &Reader,
    all: &[&Release],
    tag: &str,
    unknown_tags: &[String],
) -> (BTreeMap<String, Vec<ProvenanceAsset>>, SealedAssetsCheck) {
    let mut opened = BTreeMap::new();
    if unknown_tags.iter().any(|t| t == tag) {
        return (
            opened,
            SealedAssetsCheck::Unavailable(
                "a newer sealed revision of this release could not be decrypted".into(),
            ),
        );
    }
    let (first, newest) = live_endpoints(all);
    let first_hash = first.and_then(|r| r.sealed.as_ref()?.fields.asset_manifest.as_deref());
    let newest_hash = newest.and_then(|r| r.sealed.as_ref()?.fields.asset_manifest.as_deref());
    let mut by_hash: BTreeMap<String, std::result::Result<Vec<ProvenanceAsset>, String>> =
        BTreeMap::new();
    let mut first_error: Option<String> = None;

    for rev in [first, newest].into_iter().flatten() {
        let Some(sealed) = rev.sealed.as_ref() else {
            continue;
        };
        let Some(hash) = sealed.fields.asset_manifest.as_ref() else {
            continue;
        };
        if !by_hash.contains_key(hash) {
            let res = s
                .collab()
                .release_manifest(&s.repo, &sealed.fields)
                .await
                .map(|m| {
                    m.assets
                        .into_iter()
                        .map(|a| ProvenanceAsset {
                            name: a.name,
                            sha256: a.sha256,
                        })
                        .collect()
                })
                .map_err(|e| e.to_string());
            by_hash.insert(hash.clone(), res);
        }
        match by_hash.get(hash) {
            Some(Ok(assets)) => {
                opened.insert(rev.document_id.clone(), assets.clone());
            }
            Some(Err(why)) if first_error.is_none() => {
                first_error = Some(why.clone());
            }
            Some(Err(_)) | None => {}
        }
    }

    let check = match first_error {
        None => SealedAssetsCheck::Checked,
        Some(why) if first_hash == newest_hash => SealedAssetsCheck::SameManifestUnopened(why),
        Some(why) => SealedAssetsCheck::Unavailable(why),
    };
    (opened, check)
}

/// The tag object `oid` in this directory's git, or the signature state there is without one.
fn local_tag_object(oid: &str) -> std::result::Result<Vec<u8>, LocalSignature> {
    let git = |args: &[&str]| {
        std::process::Command::new("git")
            .args(args)
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| o.stdout)
    };
    match git(&["cat-file", "-t", oid])
        .as_deref()
        .map(<[u8]>::trim_ascii)
    {
        Some(b"tag") => git(&["cat-file", "tag", oid]).ok_or(LocalSignature::NotHere),
        Some(b"commit") => Err(LocalSignature::Lightweight),
        _ => Err(LocalSignature::NotHere),
    }
}

/// What the tag's verdict means, in a sentence.
fn headline(p: &ReleaseProvenance, tag: &str) -> String {
    if p.record_differs && matches!(p.tag, TagVerdict::Unchanged | TagVerdict::Restored) {
        return format!(
            "{tag} pointed at another commit than the release records when it was published"
        );
    }
    match p.tag {
        TagVerdict::Unchanged => {
            format!("{tag} points where it did when the release was published")
        }
        TagVerdict::Restored => {
            format!("{tag} was moved after the release was published, then moved back")
        }
        TagVerdict::Moved if p.pinned_by == "release" => {
            format!("{tag} no longer points at the commit the release records")
        }
        TagVerdict::Moved => format!("{tag} was moved after the release was published"),
        TagVerdict::Deleted => format!("{tag} was deleted after the release was published"),
        TagVerdict::Diverged => format!("two pushes race on {tag}: it points at no single commit"),
        TagVerdict::Missing => format!("no tag named {tag} was ever pushed"),
    }
}

fn when(ms: u64) -> String {
    crate::cost::format_utc(ms) + " UTC"
}

/// The E504 integrity error to return when verification failed, or `None` when it passed.
fn verify_error(
    tag: &str,
    p: &ReleaseProvenance,
    sig: &LocalSignature,
    assets: &SealedAssetsCheck,
) -> Option<UserError> {
    if p.altered() {
        return Some(
            UserError::new(
                codes::INTEGRITY,
                format!("{tag} changed since its release was published"),
            )
            .cause(headline(p, tag))
            .fix("ask the repository's maintainers which commit and files the release should name before installing from it"),
        );
    }
    if sig.is_invalid() {
        let cause = if let LocalSignature::Signed(v) = sig {
            crate::signing::verdict_words(v, &|id: &str| safe(id).into_owned())
        } else {
            "the tag signature is invalid".into()
        };
        return Some(
            UserError::new(codes::INTEGRITY, format!("{tag} has an invalid tag signature"))
                .cause(cause)
                .fix("the tag object was tampered with or its signature is malformed; do not install from it"),
        );
    }
    if let SealedAssetsCheck::Unavailable(why) = assets {
        return Some(
            UserError::new(
                codes::INTEGRITY,
                format!("{tag} sealed asset list could not be verified"),
            )
            .cause(why.clone())
            .fix("unlock the repository key and ensure release asset storage is reachable, then re-run verification"),
        );
    }
    None
}

fn print_human(
    p: &ReleaseProvenance,
    tag: &str,
    repo: &str,
    sig: &LocalSignature,
    assets: &SealedAssetsCheck,
) {
    let failed =
        p.altered() || sig.is_invalid() || matches!(assets, SealedAssetsCheck::Unavailable(_));
    let mark = if failed {
        "✗"
    } else if matches!(assets, SealedAssetsCheck::SameManifestUnopened(_)) {
        "?"
    } else {
        "✓"
    };
    println!("{mark} {}: {}", safe(tag), headline(p, &safe(tag)));
    println!("  repository  {}", safe(repo));
    if let Some(pb) = &p.published {
        println!("  published   {} by {}", when(pb.at), pb.by);
    }
    if let Some(b) = &p.baseline {
        if p.pinned_by == "release" {
            println!("  recorded    {} (the release's own record)", short(&b.oid));
        } else {
            println!(
                "  {:<11} {} pushed by {} at {}",
                if p.late_tag {
                    "first push"
                } else {
                    "at publish"
                },
                short(&b.oid),
                b.by,
                when(b.at)
            );
        }
    }
    if let (Some(r), "tag") = (&p.recorded, p.pinned_by.as_str()) {
        if p.record_differs {
            println!(
                "  recorded    {} by the release: the tag did not point there",
                short(r)
            );
        } else {
            println!("  recorded    {} by the release: matches", short(r));
        }
    }
    if let Some(c) = &p.current {
        println!(
            "  now         {} pushed by {} at {}",
            short(&c.oid),
            c.by,
            when(c.at)
        );
    }
    for m in &p.moves {
        match &m.to {
            Some(to) => println!("  moved       {} by {} to {}", when(m.at), m.by, short(to)),
            None => println!("  deleted     {} by {}", when(m.at), m.by),
        }
    }
    print_assets_and_signature(p, sig, assets);
}

fn print_assets_and_signature(
    p: &ReleaseProvenance,
    sig: &LocalSignature,
    assets: &SealedAssetsCheck,
) {
    let a = &p.assets;
    for (word, names) in [
        ("replaced", &a.replaced),
        ("added", &a.added),
        ("removed", &a.removed),
    ] {
        if !names.is_empty() {
            println!(
                "  assets      {word} since the first publish: {}",
                names
                    .iter()
                    .map(|n| safe(n).into_owned())
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
    }
    match assets {
        SealedAssetsCheck::Checked => {}
        SealedAssetsCheck::SameManifestUnopened(why) => println!(
            "  assets      not opened: sealed asset list is unavailable ({}); first and newest revisions reference the same sealed manifest hash",
            safe(why)
        ),
        SealedAssetsCheck::Unavailable(why) => println!(
            "  assets      not verified: sealed asset list is unavailable ({})",
            safe(why)
        ),
    }
    match sig {
        LocalSignature::Signed(v) => println!(
            "  signature   {}",
            crate::signing::verdict_words(v, &|id: &str| safe(id).into_owned())
        ),
        LocalSignature::Unsigned => println!("  signature   none: the tag is not signed"),
        LocalSignature::Lightweight => {
            println!("  signature   none: a lightweight tag has no signature");
        }
        LocalSignature::NotHere => println!(
            "  signature   not checked: this directory's git has no copy of the tag (run it in a clone after `git fetch --tags`)"
        ),
        LocalSignature::KeysUnread(e) => println!(
            "  signature   not checked: the repository's signing keys could not be read ({})",
            safe(e)
        ),
    }
}

/// `dg release verify <repo> <tag>`.
pub async fn verify(ctx: &Ctx, repo: &str, tag: &str) -> Result<()> {
    let s = Reader::open(ctx, repo).await?;
    let list = s.collab().releases(&s.repo).await?;
    let all: Vec<&Release> = list
        .current
        .iter()
        .chain(&list.previous)
        .filter(|r| r.tag_name == tag)
        .collect();
    if all.is_empty() {
        bail!(UserError::new(
            codes::USAGE,
            format!("no release of {tag} in {}", s.repo.display())
        )
        .fix(format!("`dg release list {repo}` lists the releases")));
    }
    let public = s.repo.visibility == forge_core::rules::v2::Visibility::Public;
    let (opened_sealed, sealed_assets) = if public {
        (BTreeMap::new(), SealedAssetsCheck::Checked)
    } else {
        open_sealed_assets(&s, &all, tag, &list.unknown_tags).await
    };
    let (revisions, recorded) = revisions_of(&all, public, &opened_sealed);
    let ref_name = format!("refs/tags/{tag}");
    let (hash, updates, configs) = s.service().ref_history(&s.repo, &ref_name).await?;
    let p = release_provenance(
        &hash,
        &updates,
        &configs,
        &revisions,
        recorded.pin.as_deref(),
        recorded.target.as_deref(),
    );
    // Best effort: the keys are read only for a signed tag object this git holds, and a failed
    // read leaves the signature unchecked rather than hiding the provenance.
    let sig = match p.current.as_ref().map(|c| local_tag_object(&c.oid)) {
        Some(Ok(raw)) if split_signed_tag(&raw).is_none() => LocalSignature::Unsigned,
        Some(Ok(raw)) => {
            match forge_core::signing_keys::repo_signers(&s.client, &s.repo, &[]).await {
                Ok(signers) => verify_tag_signature(&raw, &signers)
                    .map_or(LocalSignature::Unsigned, LocalSignature::Signed),
                Err(e) => LocalSignature::KeysUnread(format!("{e:#}")),
            }
        }
        Some(Err(state)) => state,
        None => LocalSignature::NotHere,
    };
    let display = s.repo.display();
    let mut body = json!({
        "repo": display,
        "tag": tag,
        "altered": p.altered(),
        "provenance": p,
        "signature": sig.json(),
        "assetsVerified": matches!(sealed_assets, SealedAssetsCheck::Checked),
    });
    if let Some(reason) = sealed_assets.unverified_reason() {
        body["assetsUnverifiedReason"] = json!(reason);
    }
    let human = || print_human(&p, tag, &display, &sig, &sealed_assets);
    if let Some(err) = verify_error(tag, &p, &sig, &sealed_assets) {
        if !ctx.json {
            human();
        }
        return Err(crate::errors::reported(err, body));
    }
    ctx.emit(body, human);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rev(id: &str, at: u64, delta: i64, target: Option<&str>) -> Release {
        Release {
            document_id: id.into(),
            tag_name: "v1".into(),
            name: String::new(),
            notes: String::new(),
            yanked: false,
            assets: Vec::new(),
            publisher: "M".into(),
            created_at: at,
            delta,
            sealed: None,
            target_oid: target.map(str::to_string),
        }
    }

    fn unchanged_provenance() -> ReleaseProvenance {
        let mut p = release_provenance("T", &[], &[], &[], None, None);
        p.tag = TagVerdict::Unchanged;
        p
    }

    fn sig_verdict(status: &str, reason: Option<&str>) -> SignatureVerdict {
        SignatureVerdict {
            status: status.into(),
            reason: reason.map(str::to_string),
            format: "ssh".into(),
            key: Some("SHA256:test".into()),
            signer: (status == "verified").then(|| "alice".into()),
        }
    }

    #[test]
    fn a_public_release_records_its_first_publishs_target() {
        let (a, b) = ("a".repeat(40), "b".repeat(40));
        let (r1, r2) = (rev("r1", 1, 1, Some(&a)), rev("r2", 2, 0, Some(&b)));
        let empty = BTreeMap::new();
        let (_, rec) = revisions_of(&[&r2, &r1], true, &empty);
        assert_eq!(rec.target.as_deref(), Some(a.as_str()));
        assert_eq!(rec.pin, None);
        // a private repository's plaintext target is never read
        let (_, rec) = revisions_of(&[&r2, &r1], false, &empty);
        assert_eq!(rec, Recorded::default());
    }

    #[test]
    fn a_record_that_differs_from_the_tag_is_named_first() {
        let p = release_provenance("T", &[], &[], &[], None, None);
        assert_eq!(p.tag, TagVerdict::Missing);
        let mut p = p;
        p.tag = TagVerdict::Unchanged;
        p.record_differs = true;
        assert!(headline(&p, "v1").contains("another commit than the release records"));
    }

    #[test]
    fn bad_or_malformed_tag_signature_fails_even_when_provenance_is_unchanged() {
        let p = unchanged_provenance();
        assert!(!p.altered());

        // Valid signature passes.
        let good = LocalSignature::Signed(sig_verdict("verified", None));
        assert!(verify_error("v1", &p, &good, &SealedAssetsCheck::Checked).is_none());

        // Unsigned / not-here / unknown_key do not fail release provenance on their own.
        assert!(verify_error(
            "v1",
            &p,
            &LocalSignature::Unsigned,
            &SealedAssetsCheck::Checked
        )
        .is_none());
        assert!(verify_error(
            "v1",
            &p,
            &LocalSignature::NotHere,
            &SealedAssetsCheck::Checked
        )
        .is_none());
        let unknown = LocalSignature::Signed(sig_verdict("unverified", Some("unknown_key")));
        assert!(verify_error("v1", &p, &unknown, &SealedAssetsCheck::Checked).is_none());

        // bad_signature and malformed MUST fail with E504 (INTEGRITY)!
        for reason in ["bad_signature", "malformed"] {
            let bad = LocalSignature::Signed(sig_verdict("unverified", Some(reason)));
            assert!(bad.is_invalid());
            let err = verify_error("v1", &p, &bad, &SealedAssetsCheck::Checked)
                .expect("invalid tag signature must exit non-zero");
            assert_eq!(err.code, codes::INTEGRITY);
            assert_eq!(err.exit_code(), 5);
        }
    }

    #[test]
    fn unavailable_sealed_assets_fail_instead_of_silently_passing() {
        let p = unchanged_provenance();
        let err = verify_error(
            "v1",
            &p,
            &LocalSignature::NotHere,
            &SealedAssetsCheck::Unavailable("storage offline".into()),
        )
        .expect("unavailable sealed asset list across revisions must fail");
        assert_eq!(err.code, codes::INTEGRITY);
        assert_eq!(err.exit_code(), 5);

        let unopened = SealedAssetsCheck::SameManifestUnopened("storage offline".into());
        assert_eq!(unopened.unverified_reason(), Some("storage offline"));
    }

    #[test]
    fn opened_sealed_assets_are_fed_into_provenance() {
        let mut r1 = rev("r1", 1, 0, None);
        let mut r2 = rev("r2", 2, 0, None);
        let sealed = forge_core::collab::SealedRelease {
            epoch: 1,
            fields: forge_core::private::release::ReleaseFields {
                tag: "v1".into(),
                asset_manifest: Some("01".repeat(32)),
                ..Default::default()
            },
        };
        r1.sealed = Some(sealed.clone());
        r2.sealed = Some(sealed);

        let mut opened = BTreeMap::new();
        opened.insert(
            "r1".into(),
            vec![ProvenanceAsset {
                name: "app.tar.gz".into(),
                sha256: "aa".repeat(32),
            }],
        );
        opened.insert(
            "r2".into(),
            vec![ProvenanceAsset {
                name: "app.tar.gz".into(),
                sha256: "bb".repeat(32),
            }],
        );
        let (revs, _) = revisions_of(&[&r1, &r2], false, &opened);
        let p = release_provenance("T", &[], &[], &revs, None, None);
        assert_eq!(p.assets.replaced, vec!["app.tar.gz"]);
        assert!(p.altered());
    }
}
