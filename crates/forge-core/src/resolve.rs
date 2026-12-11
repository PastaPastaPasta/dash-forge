//! Resolving a repository reference (`owner/name`, or an id) to a [`RepoRef`].
//!
//! * `owner/name`: the name is checked and normalized as a slug
//!   ([`crate::rules::v2::normalize_repo_name`]), then looked up as a forge-core `repo`
//!   through its unique `($ownerId, name)` index (proof-verified: a proved absence is
//!   [`Error::NotFound`], a failed lookup is an error).
//! * an id: a forge-core `repo` document id, proof-verified.
//!
//! A network with no forge-v2 deployment resolves nothing: [`Error::V2NotDeployed`].

use crate::error::{Error, Result};
use crate::network::ForgeIds;
use crate::platform::{self, FetchedDocument, FieldValue, PlatformClient, QueryFilter, QueryOrder};
use crate::rules::v2::normalize_repo_name;
use crate::scope::{visibility_of, RepoRef};
use crate::user_error::{codes, UserError};

/// The forge-core document type of a repository.
pub const DOC_REPO: &str = "repo";

/// The `repo.name` slug `input` names, or a configuration error explaining the rule.
pub fn repo_slug(input: &str) -> Result<String> {
    normalize_repo_name(input).ok_or_else(|| {
        Error::Config(format!(
            "invalid repo name {input:?}: use 1-63 of a-z, 0-9, '.', '_', '-', starting with a \
             letter or digit (upper-case letters are folded to lower-case)"
        ))
    })
}

/// A forge-core `repo` document as a [`RepoRef`].
pub fn repo_ref_from_doc(forge: &ForgeIds, doc: &FetchedDocument) -> Result<RepoRef> {
    Ok(RepoRef {
        forge: forge.clone(),
        repo_id: doc.id.clone(),
        owner_id: doc.owner_id.clone(),
        name: doc
            .field_str("name")
            .ok_or_else(|| Error::Platform(format!("repo {} has no name", doc.id)))?,
        visibility: visibility_of(doc),
    })
}

/// Whether `s` is plausibly a base58 identity id (a 32-byte id is 40-44 base58 characters,
/// an alphabet without `0`, `O`, `I` and `l`), rather than a DPNS name. A DPNS label is at
/// most 63 characters of `a-z0-9-` and may be as long, so an all-lowercase 40+ character
/// string that also decodes as an id is ambiguous: the id reading wins, as in `dg`.
pub fn looks_like_identity_id(s: &str) -> bool {
    (40..=44).contains(&s.len())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() && !matches!(c, '0' | 'O' | 'I' | 'l'))
        && platform::decode_identifier(s).is_ok()
}

/// The DPNS label `owner` names (`alice` for `alice` or `alice.dash`, the suffix matched
/// case-insensitively as DPNS does), or `None` when it cannot be a DPNS name.
pub fn dpns_label(owner: &str) -> Option<&str> {
    let label = match owner.len().checked_sub(5) {
        Some(at) if owner.is_char_boundary(at) && owner[at..].eq_ignore_ascii_case(".dash") => {
            &owner[..at]
        }
        _ => owner,
    };
    (!label.is_empty()
        && label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    .then_some(label)
}

/// The owner the first segment of a `dash://<owner>/<name>` URL names: percent-decoded
/// (`Rewalk%201206` is the organization `Rewalk 1206`, as a copied link may write it), or as
/// written when it is not valid percent-encoding (an organization's name may hold a `%`).
pub fn url_owner(segment: &str) -> String {
    crate::org::owner::percent_decode(segment).unwrap_or_else(|| segment.to_string())
}

/// Whether `owner` (`@` allowed) could name a repository owner, by what this computer knows
/// without connecting: an identity id, a DPNS name, or the name of an organization in
/// `orgs.json` (any network: [`resolve_repo_owner`] then picks the right one).
pub fn could_name_owner(owner: &str) -> bool {
    let owner = owner.strip_prefix('@').unwrap_or(owner);
    looks_like_identity_id(owner)
        || dpns_label(owner).is_some()
        || crate::org::local::names_any(owner)
}

/// The identity id `who` names: `who` itself when it is a base58 identity id, else a DPNS
/// name (`alice`, `@alice`, `alice.dash`) resolved to the identity its `domain` record points
/// at (proof-verified). It resolves repository owners, members, assignees, reviewers and
/// runners alike. An unregistered name is E102 naming it and the network it was looked up on
/// (QW2-082: a name registered on another network reads the same as a typo); a string that
/// is neither is E203.
pub async fn resolve_owner(client: &PlatformClient, who: &str) -> Result<String> {
    let owner = who.strip_prefix('@').unwrap_or(who);
    if looks_like_identity_id(owner) {
        return Ok(owner.to_string());
    }
    let Some(label) = dpns_label(owner) else {
        return Err(owner_shape_error(who));
    };
    client.resolve_dpns_name(label).await?.ok_or_else(|| {
        not_registered(
            owner,
            label,
            &client.target().network.key(),
            client.target().is_default,
        )
    })
}

/// E203 for `who`, which is neither an identity id nor DPNS-shaped.
fn owner_shape_error(who: &str) -> Error {
    UserError::new(
        codes::INVALID_REPO_REF,
        format!("{who:?} is neither an identity id nor a DPNS name"),
    )
    .cause("a DPNS name is letters, digits and '-', optionally ending in .dash")
    .fix("use the base58 identity id or a DPNS username, e.g. `alice`, `@alice` or `alice.dash`")
    .into()
}

/// E102 for a DPNS name `label` (typed as `typed`) that is not registered on `network`.
/// `is_default`: only the built-in default chose `network`.
fn not_registered(typed: &str, label: &str, network: &str, is_default: bool) -> Error {
    let message = if typed.len() >= 40 {
        format!("{typed:?} is neither a valid identity id nor a DPNS name registered on {network}")
    } else {
        format!("no DPNS name {label}.dash is registered on {network}")
    };
    let clone = match network {
        "testnet" => format!("git clone -c dash.network=mainnet dash://{label}/<repo>"),
        "mainnet" if is_default => {
            format!("git clone -c dash.network=testnet dash://{label}/<repo>")
        }
        _ => "git clone -c dash.network=<testnet|mainnet> dash://…".to_string(),
    };
    UserError::new(codes::NOT_FOUND, message)
        .fix(format!(
            "check the spelling, and that {network} is the network you meant (dg: `--network`; git: `{clone}`, or `git config dash.network <testnet|mainnet>` in a clone)"
        ))
        .fix("use the identity's base58 id")
        .into()
}

/// Resolve `owner/name`; `owner` is a base58 identity id or a DPNS name ([`resolve_owner`]).
pub async fn resolve_named(client: &PlatformClient, owner: &str, name: &str) -> Result<RepoRef> {
    let slug = repo_slug(name)?;
    let owner = resolve_owner(client, owner).await?;
    let owner_bytes = platform::decode_identifier(&owner)?;
    let forge = client.target().require_v2()?;
    find_named(client, forge, owner_bytes, &slug)
        .await?
        .ok_or(Error::NotFound)
}

/// [`resolve_named`] where `owner` may also be the name of an organization this computer knows
/// ([`resolve_repo_owner`]; `viewer`: the signed-in identity, whose organizations count too).
pub async fn resolve_named_for(
    client: &PlatformClient,
    owner: &str,
    viewer: Option<&str>,
    name: &str,
) -> Result<RepoRef> {
    repo_slug(name)?;
    let owner = resolve_repo_owner(client, owner, viewer, Some(name)).await?;
    resolve_named(client, &owner, name).await
}

/// The identity id a repository owner names: an identity id; a DPNS name; or the name of an
/// organization this computer knows (`orgs.json`: connected here, or found through `viewer`), as
/// dg prints an organization's repositories (`w8org/orgrepo`). A name that is both a DPNS name
/// and an organization's name, for different identities, is an E203 naming both readings: a
/// squatted DPNS name must not take pushes meant for the organization. Network failures are
/// never read as "no such name". `name` is the repository, if any, for the messages.
pub async fn resolve_repo_owner(
    client: &PlatformClient,
    owner: &str,
    viewer: Option<&str>,
    name: Option<&str>,
) -> Result<String> {
    let dpns = resolve_owner(client, owner).await;
    if looks_like_identity_id(owner.strip_prefix('@').unwrap_or(owner)) {
        return dpns;
    }
    let orgs = crate::org::local::records_on(&client.target().network.key(), viewer);
    if orgs.is_empty() {
        return dpns;
    }
    choose_owner(owner, dpns, org_named(&orgs, owner), name)
}

/// [`resolve_repo_owner`]'s choice between the DPNS reading of `owner` (`dpns`) and the
/// organizations of that name (`orgs`).
fn choose_owner(
    owner: &str,
    dpns: Result<String>,
    orgs: OrgName,
    name: Option<&str>,
) -> Result<String> {
    match (dpns, orgs) {
        (Ok(id), OrgName::None) => Ok(id),
        (Ok(id), OrgName::One(org)) if org == id => Ok(id),
        (Ok(id), OrgName::One(org)) => Err(dpns_and_org(owner, &id, &[org], name).into()),
        (Ok(id), OrgName::Many(orgs)) => Err(dpns_and_org(owner, &id, &orgs, name).into()),
        (Err(Error::User(u)), OrgName::One(org))
            if u.code == codes::NOT_FOUND || u.code == codes::INVALID_REPO_REF =>
        {
            Ok(org)
        }
        (Err(Error::User(u)), OrgName::Many(orgs))
            if u.code == codes::NOT_FOUND || u.code == codes::INVALID_REPO_REF =>
        {
            Err(ambiguous_org(owner, &orgs, name).into())
        }
        (Err(Error::User(u)), OrgName::None) if u.code == codes::INVALID_REPO_REF => {
            Err(unknown_owner(owner).into())
        }
        (Err(e), _) => Err(e),
    }
}

/// E203 when the repository owner `owner` is neither an identity id nor DPNS-shaped, and no
/// organization this computer knows has that name.
fn unknown_owner(owner: &str) -> UserError {
    UserError::new(
        codes::INVALID_REPO_REF,
        format!(
            "{:?} is not an identity id, a DPNS name or the name of an organization dg knows here",
            crate::org::one_line(owner)
        ),
    )
    .cause("a DPNS name is letters, digits and '-', optionally ending in .dash")
    .fix("use the owner's base58 identity id or DPNS username, e.g. `alice/project`")
    .fix("for an organization, use its name as `dg org list` shows it, or its identity id")
}

/// Whether an organization `label` is the name `typed` (`@` allowed; surrounding space in the
/// label and ASCII case ignored, as `dg org` commands match names).
pub fn org_label_matches(label: &str, typed: &str) -> bool {
    label
        .trim()
        .eq_ignore_ascii_case(typed.strip_prefix('@').unwrap_or(typed))
}

/// What an owner name is among the organizations this computer knows.
#[derive(Debug, PartialEq, Eq)]
enum OrgName {
    None,
    One(String),
    /// Several organizations carry the name: their ids, sorted.
    Many(Vec<String>),
}

/// The organizations named `owner` (as typed, `@` allowed; ASCII case ignored, as `dg org`
/// commands match names). A name with any other difference (a look-alike letter, a `.dash`
/// suffix) is not that organization's.
fn org_named(orgs: &[crate::org::OrgRecord], owner: &str) -> OrgName {
    let mut ids: Vec<String> = orgs
        .iter()
        .filter(|r| org_label_matches(&r.label, owner))
        .map(|r| r.org_id.clone())
        .collect();
    ids.sort();
    ids.dedup();
    match ids.len() {
        0 => OrgName::None,
        1 => OrgName::One(ids.remove(0)),
        _ => OrgName::Many(ids),
    }
}

/// `owner/name` (or the bare id without a `name`) with each organization id in `ids`, as a
/// reader types it.
fn id_forms(ids: &[String], name: Option<&str>) -> String {
    ids.iter()
        .map(|id| match name {
            Some(name) => format!("`{id}/{name}`"),
            None => format!("`{id}`"),
        })
        .collect::<Vec<_>>()
        .join(" or ")
}

/// E203 when `owner` is the name of more than one organization this computer knows and no DPNS
/// name.
fn ambiguous_org(owner: &str, ids: &[String], name: Option<&str>) -> UserError {
    UserError::new(
        codes::INVALID_REPO_REF,
        format!(
            "{} is the name of {} of your organizations",
            crate::org::one_line(owner),
            ids.len()
        ),
    )
    .fix(format!(
        "name the organization by its id: {} (`dg org list` shows which is which)",
        id_forms(ids, name)
    ))
    .note("nothing was read or written")
}

/// E203 when `owner` is the DPNS name of `id` and also the name of organizations of yours
/// (`orgs`) that are other identities: both readings, by a form that names only one.
fn dpns_and_org(owner: &str, id: &str, orgs: &[String], name: Option<&str>) -> UserError {
    let shown = crate::org::one_line(owner);
    let label = dpns_label(owner.strip_prefix('@').unwrap_or(owner)).unwrap_or(owner);
    let dpns_form = match name {
        Some(name) => format!("`{label}.dash/{name}`"),
        None => format!("`{label}.dash`"),
    };
    UserError::new(
        codes::INVALID_REPO_REF,
        format!(
            "{shown} is both the DPNS name of {id} and the name of your organization {}",
            orgs.join(", ")
        ),
    )
    .fix(format!("for the DPNS name's owner use {dpns_form}"))
    .fix(format!(
        "for your organization use {} (`dg org list` shows which is which)",
        id_forms(orgs, name)
    ))
    .note("nothing was read or written")
}

/// The repo `owner` named `slug`, if it exists (proved either way).
pub async fn find_named(
    client: &PlatformClient,
    forge: &ForgeIds,
    owner: [u8; 32],
    slug: &str,
) -> Result<Option<RepoRef>> {
    let core = client.fetch_contract(&forge.core).await?;
    let docs = client
        .query_documents(
            &core,
            DOC_REPO,
            &[
                QueryFilter::eq("$ownerId", FieldValue::identifier(owner)),
                QueryFilter::eq("name", FieldValue::text(slug)),
            ],
            &[],
            1,
            None,
        )
        .await?;
    docs.first()
        .map(|d| repo_ref_from_doc(forge, d))
        .transpose()
}

/// Resolve a bare id: a forge-core `repo` document id.
pub async fn resolve_id(client: &PlatformClient, id: &str) -> Result<RepoRef> {
    platform::decode_identifier(id)?;
    let forge = client.target().require_v2()?;
    if forge.contains(id) {
        return Err(Error::Config(format!(
            "{id} is a forge-v2 contract, not a repository; address a repo as \
             dash://<owner>/<name> or by its repo id"
        )));
    }
    let core = client.fetch_contract(&forge.core).await?;
    match client.fetch_document(&core, DOC_REPO, id).await? {
        Some(doc) => repo_ref_from_doc(forge, &doc),
        None => Err(Error::NotFound),
    }
}

/// The forks of the forge-v2 repo `parent_id` (the `forkOf` index), optionally only those
/// `owner` holds.
pub async fn find_forks(
    client: &PlatformClient,
    forge: &ForgeIds,
    parent_id: &str,
    owner: Option<&str>,
) -> Result<Vec<RepoRef>> {
    let core = client.fetch_contract(&forge.core).await?;
    let docs = client
        .query_all_documents(
            &core,
            DOC_REPO,
            &[QueryFilter::eq(
                "forkOf",
                FieldValue::identifier(platform::decode_identifier(parent_id)?),
            )],
            &[QueryOrder::asc("forkOf")],
        )
        .await?;
    docs.iter()
        .filter(|d| owner.is_none_or(|o| d.owner_id == o))
        .map(|d| repo_ref_from_doc(forge, d))
        .collect()
}

/// The `forkOf` of a repo, if it is a fork.
pub async fn fork_parent(client: &PlatformClient, repo: &RepoRef) -> Result<Option<String>> {
    let core = client.fetch_contract(&repo.forge.core).await?;
    Ok(client
        .fetch_document(&core, DOC_REPO, &repo.repo_id)
        .await?
        .and_then(|d| d.field_bytes32("forkOf"))
        .map(platform::encode_identifier))
}

/// When the repo's `repo` document was created (`$createdAt`, ms), if the network recorded it:
/// the push helper's import point for its secret scan (commits older than the repository count
/// as imported history).
pub async fn repo_created_at(client: &PlatformClient, repo: &RepoRef) -> Result<Option<u64>> {
    let core = client.fetch_contract(&repo.forge.core).await?;
    Ok(client
        .fetch_document(&core, DOC_REPO, &repo.repo_id)
        .await?
        .and_then(|d| d.created_at))
}

/// The `description` of a repo's `repo` document, as [`list_owned`] reads it (`""` when it
/// has none).
pub async fn repo_description(client: &PlatformClient, repo: &RepoRef) -> Result<String> {
    let core = client.fetch_contract(&repo.forge.core).await?;
    Ok(client
        .fetch_document(&core, DOC_REPO, &repo.repo_id)
        .await?
        .and_then(|d| d.field_str("description"))
        .unwrap_or_default())
}

/// What a fork takes from its parent's `repo` document (QW2-013, QW2-062): the description
/// (`""` when it has none) and the default branch it names, if any (a public repo's newest
/// `config` names the current one; this is the fallback the web reads too).
pub async fn repo_fork_defaults(
    client: &PlatformClient,
    repo: &RepoRef,
) -> Result<(String, Option<String>)> {
    let core = client.fetch_contract(&repo.forge.core).await?;
    let doc = client
        .fetch_document(&core, DOC_REPO, &repo.repo_id)
        .await?;
    Ok((
        doc.as_ref()
            .and_then(|d| d.field_str("description"))
            .unwrap_or_default(),
        doc.as_ref()
            .and_then(|d| d.field_str("defaultBranch"))
            .filter(|b| !b.is_empty()),
    ))
}

/// Every repository `owner` has, by name.
pub async fn list_owned(client: &PlatformClient, owner: &str) -> Result<Vec<RepoSummary>> {
    let owner_bytes = platform::decode_identifier(owner)?;
    let forge = client.target().require_v2()?;
    let core = client.fetch_contract(&forge.core).await?;
    let docs = client
        .query_all_documents(
            &core,
            DOC_REPO,
            &[QueryFilter::eq(
                "$ownerId",
                FieldValue::identifier(owner_bytes),
            )],
            &[QueryOrder::asc("name")],
        )
        .await?;
    docs.iter()
        .map(|d| {
            Ok(RepoSummary {
                repo: repo_ref_from_doc(forge, d)?,
                description: d.field_str("description").unwrap_or_default(),
            })
        })
        .collect()
}

/// One row of [`list_owned`].
#[derive(Debug, Clone)]
pub struct RepoSummary {
    /// The repository.
    pub repo: RepoRef,
    /// Its `repo.description`.
    pub description: String,
}

#[cfg(test)]
mod tests {
    use super::{dpns_label, looks_like_identity_id, not_registered, repo_slug};

    fn org(id: &str, label: &str) -> crate::org::OrgRecord {
        crate::org::OrgRecord {
            network: "testnet".into(),
            org_id: id.into(),
            room: String::new(),
            relay: String::new(),
            auth_pub: String::new(),
            label: label.into(),
            threshold: 1,
            members: Vec::new(),
            dismissed: Vec::new(),
            via: None,
        }
    }

    /// An organization's name, as dg prints its repositories, names it; case is ignored as in
    /// `dg org`, and a look-alike or a `.dash` name does not.
    #[test]
    fn an_owner_name_matches_the_organizations_of_that_name() {
        use super::{org_named, OrgName};
        let orgs = [
            org("OrgA", "w8org"),
            org("OrgB", "other"),
            org("OrgA", "w8org"),
        ];
        assert_eq!(org_named(&orgs, "w8org"), OrgName::One("OrgA".into()));
        assert_eq!(org_named(&orgs, "@W8ORG"), OrgName::One("OrgA".into()));
        assert_eq!(org_named(&orgs, "w8org.dash"), OrgName::None);
        assert_eq!(org_named(&orgs, "w80rg"), OrgName::None);
        assert_eq!(org_named(&orgs, "nobody"), OrgName::None);
        let twins = [org("OrgB", "Team"), org("OrgA", "team")];
        assert_eq!(
            org_named(&twins, "team"),
            OrgName::Many(vec!["OrgA".into(), "OrgB".into()])
        );
    }

    /// Two organizations of one name: an error that names the id form of each, not a guess.
    #[test]
    fn an_ambiguous_organization_name_asks_for_the_id() {
        let u = super::ambiguous_org("team", &["OrgA".into(), "OrgB".into()], Some("app"));
        assert_eq!(u.code, "E203");
        assert_eq!(u.message, "team is the name of 2 of your organizations");
        assert_eq!(
            u.fix[0],
            "name the organization by its id: `OrgA/app` or `OrgB/app` (`dg org list` shows which is which)"
        );
    }

    /// Without a repository (an owner alone, `dg repo list <owner>`), the forms are bare ids.
    #[test]
    fn an_owner_without_a_repository_names_the_organization_ids_alone() {
        let u = super::ambiguous_org("team", &["OrgA".into(), "OrgB".into()], None);
        assert_eq!(
            u.fix[0],
            "name the organization by its id: `OrgA` or `OrgB` (`dg org list` shows which is which)"
        );
    }

    fn dpns_unregistered() -> crate::Result<String> {
        Err(not_registered("acme", "acme", "testnet", false))
    }

    fn user(r: crate::Result<String>) -> crate::user_error::UserError {
        match r {
            Err(crate::Error::User(u)) => *u,
            other => panic!("expected a phrased error, got {other:?}"),
        }
    }

    /// A DPNS name that is also your organization's name, for another identity, is not
    /// guessed: a squatted DPNS name must not take pushes meant for the organization. The
    /// error names both readings, each by a form that names only one.
    #[test]
    fn a_dpns_name_of_another_identity_than_the_organization_is_ambiguous() {
        use super::{choose_owner, OrgName};
        let u = user(choose_owner(
            "acme",
            Ok("Dpns1".into()),
            OrgName::One("OrgA".into()),
            Some("x"),
        ));
        assert_eq!(u.code, "E203");
        assert_eq!(
            u.message,
            "acme is both the DPNS name of Dpns1 and the name of your organization OrgA"
        );
        assert_eq!(u.fix[0], "for the DPNS name's owner use `acme.dash/x`");
        assert_eq!(
            u.fix[1],
            "for your organization use `OrgA/x` (`dg org list` shows which is which)"
        );
        let u = user(choose_owner(
            "@acme",
            Ok("Dpns1".into()),
            OrgName::Many(vec!["OrgA".into(), "OrgB".into()]),
            None,
        ));
        assert_eq!(u.code, "E203");
        assert_eq!(u.fix[0], "for the DPNS name's owner use `acme.dash`");
        assert_eq!(
            u.fix[1],
            "for your organization use `OrgA` or `OrgB` (`dg org list` shows which is which)"
        );
    }

    /// A DPNS name of the organization's own identity is the same owner either way.
    #[test]
    fn a_dpns_name_of_the_organization_itself_resolves() {
        use super::{choose_owner, OrgName};
        let id = choose_owner("acme", Ok("OrgA".into()), OrgName::One("OrgA".into()), None);
        assert_eq!(id.unwrap(), "OrgA");
        let id = choose_owner("acme", Ok("Dpns1".into()), OrgName::None, None);
        assert_eq!(id.unwrap(), "Dpns1");
        let id = choose_owner(
            "acme",
            dpns_unregistered(),
            OrgName::One("OrgA".into()),
            None,
        );
        assert_eq!(id.unwrap(), "OrgA");
    }

    /// An organization name that cannot be a DPNS name (a space, an `_`) still names the
    /// organization; a string that is neither keeps the original E203.
    #[test]
    fn an_organization_name_that_is_no_dpns_name_resolves_to_the_organization() {
        use super::{choose_owner, org_named, OrgName};
        let orgs = [org("OrgA", " Acme Corp "), org("OrgB", "acme_labs")];
        for (typed, want) in [("Acme Corp", "OrgA"), ("acme_labs", "OrgB")] {
            assert_eq!(
                super::dpns_label(typed),
                None,
                "{typed:?} is not DPNS-shaped"
            );
            let dpns = Err(super::owner_shape_error(typed));
            let id = choose_owner(typed, dpns, org_named(&orgs, typed), Some("x"));
            assert_eq!(id.unwrap(), want);
        }
        assert_eq!(org_named(&orgs, "No Such Co"), OrgName::None);
        let dpns = Err(super::owner_shape_error("No Such Co"));
        let u = user(choose_owner("No Such Co", dpns, OrgName::None, Some("x")));
        assert_eq!(u.code, "E203");
        assert_eq!(
            u.message,
            "\"No Such Co\" is not an identity id, a DPNS name or the name of an organization dg knows here"
        );
        assert!(u.fix[1].contains("dg org list"), "{:?}", u.fix);
        // an unregistered DPNS name with no organization of that name stays E102
        let u = user(choose_owner(
            "acme",
            dpns_unregistered(),
            OrgName::None,
            Some("x"),
        ));
        assert_eq!(u.code, "E102");
    }

    /// A `dash://` URL's owner may arrive percent-encoded (`%20` for a space); a `%` that is not
    /// an escape is part of the name.
    #[test]
    fn a_url_owner_is_percent_decoded() {
        assert_eq!(super::url_owner("Rewalk%201206"), "Rewalk 1206");
        assert_eq!(super::url_owner("Rewalk 1206"), "Rewalk 1206");
        assert_eq!(super::url_owner("alice"), "alice");
        assert_eq!(super::url_owner("100%"), "100%");
        assert_eq!(super::url_owner("a%zzb"), "a%zzb");
        assert_eq!(super::url_owner("a%+1b"), "a%+1b");
        assert_eq!(super::url_owner("%C3%A9quipe"), "équipe");
        assert_eq!(super::url_owner("%FF"), "%FF");
    }

    /// QW2-082: an unregistered name says which network it was looked up on, and the fix
    /// does not call every identity an owner (it resolves assignees and runners too).
    #[test]
    fn an_unregistered_name_names_the_network() {
        let crate::Error::User(u) =
            not_registered("qacli2dx7", "qacli2dx7", "devnet-moutai", false)
        else {
            panic!("expected a phrased error")
        };
        assert_eq!(u.code, "E102");
        assert_eq!(
            u.message,
            "no DPNS name qacli2dx7.dash is registered on devnet-moutai"
        );
        assert!(u.fix[0].contains("devnet-moutai is the network you meant"));
        assert!(
            u.fix[0].contains("git clone -c dash.network="),
            "git has no --network"
        );
        assert!(u.fix.iter().all(|f| !f.contains("owner")), "{:?}", u.fix);
        let crate::Error::User(u) = not_registered("alice", "alice", "testnet", false) else {
            panic!("expected a phrased error")
        };
        assert!(u.fix[0].contains("git clone -c dash.network=mainnet dash://alice/<repo>"));
        let crate::Error::User(u) = not_registered("alice", "alice", "mainnet", true) else {
            panic!("expected a phrased error")
        };
        assert!(u.message.ends_with("on mainnet"));
        assert!(u.fix[0].contains("git clone -c dash.network=testnet dash://alice/<repo>"));
        let crate::Error::User(u) = not_registered("alice", "alice", "mainnet", false) else {
            panic!("expected a phrased error")
        };
        assert!(!u.fix[0].contains("dash.network=testnet dash://alice"));
    }

    #[test]
    fn dpns_labels_strip_the_suffix_case_insensitively() {
        assert_eq!(dpns_label("alice"), Some("alice"));
        assert_eq!(dpns_label("alice.dash"), Some("alice"));
        assert_eq!(dpns_label("alice.DASH"), Some("alice"));
        assert_eq!(dpns_label(".dash"), None);
        assert_eq!(dpns_label("al ice"), None);
        assert_eq!(dpns_label("a_b"), None);
    }

    #[test]
    fn identity_ids_and_dpns_names_are_told_apart() {
        assert!(looks_like_identity_id(
            "9cBMULwtQUMtxhBkgaTKb4tJtoczd8TEQ8gmiroDWf4F"
        ));
        for name in ["alice", "alice.dash", "pasta", "a-b-c", &"x".repeat(44)] {
            assert!(!looks_like_identity_id(name), "{name:?} is a DPNS name");
        }
    }

    #[test]
    fn identity_id_length_boundary_is_40_to_44() {
        // 39 and 45 base58 characters are outside the range a 32-byte id decodes to.
        assert!(!looks_like_identity_id(&"a".repeat(39)));
        assert!(!looks_like_identity_id(&"a".repeat(45)));
        // Inside the range but containing a base58-excluded character (`0`, `O`, `I`, `l`)
        // is still not id-shaped, so it is tried as a DPNS name instead.
        let mut excluded = "a".repeat(39);
        excluded.push('0');
        assert_eq!(excluded.len(), 40);
        assert!(!looks_like_identity_id(&excluded));
    }

    #[test]
    fn an_id_shaped_string_wins_over_the_dpns_reading() {
        // `resolve_owner`'s doc comment promises the id reading wins when a string is both
        // id-shaped and a legal DPNS label (an all-lowercase 40+ character string of
        // `a-z0-9-`, e.g. a 44-char label, decodes as an id too): `looks_like_identity_id`
        // must be checked before `dpns_label` is even consulted, which `resolve_owner` does.
        let ambiguous = "9cBMULwtQUMtxhBkgaTKb4tJtoczd8TEQ8gmiroDWf4F";
        assert!(looks_like_identity_id(ambiguous));
        assert!(dpns_label(ambiguous).is_some());
    }

    #[test]
    fn slugs_follow_the_contract_pattern() {
        assert_eq!(repo_slug("Dash-Forge").unwrap(), "dash-forge");
        assert_eq!(repo_slug("a.b_c-1").unwrap(), "a.b_c-1");
        for bad in ["", ".x", "-x", "has space", "é", "a/b", &"x".repeat(64)] {
            assert!(repo_slug(bad).is_err(), "{bad:?} should be refused");
        }
    }
}
