//! `dg repo edit / protect / policy / archive / unarchive` — a repository's settings after
//! creation (QA D-503: until now nothing but the fixture seeder wrote `config` after a repo
//! was created).
//!
//! - The default branch, the protected patterns and the archived flag live in forge-core's
//!   append-only `config` (maintainers only at consensus; newest wins). Each change appends a
//!   new config carrying every other field over. A private repository's config is sealed:
//!   `RepoService::update_config` re-seals it under the current write epoch.
//! - The description and topics live on the `repo` document, which only its owner can edit
//!   (a document replace; `name`, `visibility` and `forkOf` are immutable).
//! - The branch policy is forge-community's `policy` (maintainers only, newest wins). It is a
//!   client rule: every Forge client applies it to its merge controls, a maintainer can
//!   override it, and nothing at consensus requires approvals.
//! - Protection itself is consensus-backed: a ref matching a protected pattern is updated
//!   through `protectedRefUpdate`, which only a maintainer can write, and a plain `refUpdate`
//!   naming it is inert for every reader (`forge-v2.md` §5).
//!
//! Every write shows its estimate and asks first; a change that already holds signs nothing.

use anyhow::Result;
use serde_json::{json, Value};

use forge_core::repo::{check_patterns, ConfigChange, CurrentConfig, RepoEdit, RepoService};
use forge_core::rules::review::Policy;
use forge_core::rules::v2::Role;
use forge_core::user_error::{codes, UserError};

use crate::common::{resolve_identity, Reader, Session};
use crate::context::Ctx;
use crate::fmt::{cost_json, cost_line, safe};
use crate::{RepoEditArgs, RepoPolicyCommand, RepoPolicySetArgs, RepoProtectCommand};

/// Estimate of one `config` write, in credits: the measured base of a config document plus
/// the storage of its text (forge-web `BASE_CREDITS.config` + `CREDITS_PER_TEXT_BYTE`).
const CONFIG_BASE_CREDITS: u64 = 34_000_000;
/// Estimate of a repository's first `policy` (its subtree is created): 33.9M on moutai
/// (2026-09-27), 42.8M on sakura (QW4-046: it was quoted 34M).
const POLICY_FIRST_CREDITS: u64 = 46_000_000;
/// Estimate of a later `policy` (one already exists): 35.5M on sakura with one required check
/// and its source (QW4-046).
const POLICY_LATER_CREDITS: u64 = 38_000_000;
/// Estimate of a document replace: the fixed part plus every changed byte (forge-web
/// `previewReplace`, measured on moutai 2026-09-27).
const REPLACE_BASE_CREDITS: u64 = 17_000_000;
/// The marginal credits of one stored text byte (storage plus the processing it adds).
const CREDITS_PER_TEXT_BYTE: u64 = 27_500;

/// The estimate of appending `config` (its text is what grows the document).
fn config_estimate(c: &CurrentConfig) -> u64 {
    let text: usize = c.default_branch.len()
        + c.protected_patterns.iter().map(String::len).sum::<usize>()
        + c.backend_uris.iter().map(String::len).sum::<usize>()
        // `movedTo`: a 32-byte id (36.2M measured on sakura with it, 2026-10-05)
        + if c.moved_to.is_some() { 32 } else { 0 };
    CONFIG_BASE_CREDITS + CREDITS_PER_TEXT_BYTE * text as u64
}

pub(crate) fn backend_estimate(uris: &[String]) -> u64 {
    CONFIG_BASE_CREDITS + CREDITS_PER_TEXT_BYTE * uris.iter().map(|u| u.len() as u64).sum::<u64>()
}

/// The estimate of appending `policy`, the repository's first when `first`: its required check
/// names and the ids of their sources are what grow the document.
fn policy_estimate(policy: &Policy, first: bool) -> u64 {
    let base = if first {
        POLICY_FIRST_CREDITS
    } else {
        POLICY_LATER_CREDITS
    };
    let bytes = policy
        .required_checks
        .iter()
        .map(String::len)
        .sum::<usize>()
        + 32 * policy.required_check_sources.len();
    base + CREDITS_PER_TEXT_BYTE * bytes as u64
}

/// `main` → `refs/heads/main`; a pattern already naming `refs/…` is kept as it is. What
/// consensus routing matches is the full ref name, so a bare branch would protect nothing.
fn full_pattern(p: &str) -> String {
    if p.starts_with("refs/") {
        p.to_string()
    } else {
        format!("refs/heads/{p}")
    }
}

// ---------------------------------------------------------------------------------------
// dg repo edit
// ---------------------------------------------------------------------------------------

/// `dg repo edit`: default branch (a config write), description and topics (a repo replace).
#[allow(clippy::too_many_lines)] // one command: plan, quote, confirm, two writes, report
pub async fn edit(ctx: &Ctx, args: &RepoEditArgs) -> Result<()> {
    if args.default_branch.is_none()
        && args.description.is_none()
        && args.topics.is_none()
        && args.moved_to.is_none()
    {
        return Err(crate::errors::usage(
            "nothing to change: pass --default-branch, --description, --topics and/or --moved-to",
        ));
    }
    let repo_edit = RepoEdit {
        description: args.description.clone(),
        topics: args.topics.as_deref().map(parse_topics),
    };
    repo_edit.validate()?;
    let s = Session::open(ctx, &args.repo).await?;
    let moved_to = match args.moved_to.as_deref() {
        None => None,
        Some(target) => Some(moved_target(&s, target).await?),
    };
    let change = ConfigChange {
        default_branch: args.default_branch.clone(),
        moved_to: moved_to
            .as_ref()
            .map(|m| m.as_ref().map(|r| r.repo_id.clone())),
        ..ConfigChange::default()
    };
    change.validate()?;
    let svc = RepoService::new(&s.client, &s.identity, &s.bridge);
    let price = ctx.fiat_price();
    let is_owner = s.repo.owner_id() == s.identity.id();
    let doc_changes = repo_edit.description.is_some() || repo_edit.topics.is_some();
    if doc_changes && !is_owner {
        return Err(owner_only(&s.repo.display()));
    }
    let current = if change.default_branch.is_some() || change.moved_to.is_some() {
        let what = if change.default_branch.is_some() {
            "change the default branch"
        } else {
            "mark the repository as moved"
        };
        s.collab()
            .require_role(&s.repo, Role::Maintainer, what)
            .await?;
        Some(svc.current_config(&s.repo).await?)
    } else {
        None
    };
    let next = current.as_ref().map(|c| c.apply(&change));
    let config_changes = matches!((&current, &next), (Some(c), Some(n)) if c != n);

    let estimate = edit_plan(
        ctx,
        &s.repo.display(),
        current
            .as_ref()
            .zip(next.as_ref())
            .filter(|_| config_changes),
        moved_to.as_ref(),
        &repo_edit,
        price,
    );
    if estimate > 0 {
        ctx.confirm_or_cancel(&format!("Edit {}?", s.repo.display()))?;
    }
    // Measured per write: a balance read right after two writes can show only the first.
    let mut spent = 0;
    let mut config_id = None;
    if config_changes {
        let before = s.balance().await;
        config_id = svc.update_config(&s.repo, &change).await?;
        if config_id.is_some() {
            spent += s.spent_since(before).await;
        }
    }
    let mut edited = false;
    if doc_changes {
        let before = s.balance().await;
        edited = svc.edit_repo(&s.repo, &repo_edit).await?;
        // The `topic` documents Explore counts follow the list (also repairs a lagging set).
        if let Some(t) = &repo_edit.topics {
            edited |= s.collab().reconcile_topic_docs(&s.repo, t).await?;
        }
        if edited {
            spent += s.spent_since(before).await;
        }
    }
    let default_branch = next.as_ref().map(|n| n.default_branch.clone());
    ctx.emit(
        json!({
            "status": if config_id.is_some() || edited { "edited" } else { "unchanged" },
            "repo": s.repo.display(),
            "defaultBranch": default_branch,
            "description": repo_edit.description,
            "topics": repo_edit.topics,
            "movedTo": next.as_ref().and_then(|n| n.moved_to.clone()),
            "configDocumentId": config_id,
            "repoEdited": edited,
            "cost": cost_json(spent, price),
        }),
        || {
            if config_id.is_none() && !edited {
                println!("✓ nothing to change; nothing was written");
                return;
            }
            if let (Some(id), Some(n)) = (&config_id, &next) {
                print_config_edit(id, n, &change, moved_to.as_ref());
            }
            if edited {
                println!("✓ repo document updated");
            }
            println!("  cost: {}", cost_line(spent, price));
        },
    );
    Ok(())
}

/// What a `dg repo edit` config write changed (human mode).
fn print_config_edit(
    id: &str,
    next: &CurrentConfig,
    change: &ConfigChange,
    moved_to: Option<&Option<forge_core::scope::RepoRef>>,
) {
    if change.default_branch.is_some() {
        println!(
            "✓ default branch is now {} (config {id})",
            safe(&next.default_branch)
        );
    }
    match moved_to {
        Some(Some(r)) => println!("✓ marked as moved to {} (config {id})", safe(&r.display())),
        Some(None) => println!("✓ no longer marked as moved (config {id})"),
        None => {}
    }
}

/// The repository `--moved-to` names (`Ok(None)` for `""`, which clears the mark): it must
/// exist and must not be this one. Only a public repository can be marked.
async fn moved_target(s: &Session, target: &str) -> Result<Option<forge_core::scope::RepoRef>> {
    if target.trim().is_empty() {
        return Ok(None);
    }
    if s.repo.visibility == forge_core::rules::v2::Visibility::Private {
        return Err(UserError::new(
            codes::USAGE,
            format!("{} is private: only a public repository can be marked as moved", s.repo.display()),
        )
        .cause("readers follow a move on public repositories only, and a private repository's settings are sealed")
        .into());
    }
    let target_ref = crate::common::RepoRef::parse(target)?;
    let me = s.identity.id();
    let to = crate::common::resolve_viewing(&s.client, None, Some(&me), &target_ref).await?;
    if to.repo_id == s.repo.repo_id {
        return Err(crate::errors::usage("a repository cannot move to itself"));
    }
    Ok(Some(to))
}

/// Print what `dg repo edit` will write (human mode) and return its estimate in credits:
/// the config append when the default branch or the move changes, the repo replace when its
/// text does.
fn edit_plan(
    ctx: &Ctx,
    repo: &str,
    branch: Option<(&CurrentConfig, &CurrentConfig)>,
    moved_to: Option<&Option<forge_core::scope::RepoRef>>,
    edit: &RepoEdit,
    price: crate::fmt::Price,
) -> u64 {
    let text_bytes = edit.description.as_deref().map_or(0, str::len)
        + edit
            .topics
            .as_ref()
            .map_or(0, |t| t.iter().map(String::len).sum());
    let mut estimate = branch.map_or(0, |(_, n)| config_estimate(n));
    if edit.description.is_some() || edit.topics.is_some() {
        estimate += REPLACE_BASE_CREDITS + CREDITS_PER_TEXT_BYTE * text_bytes as u64;
    }
    if !ctx.json {
        println!("Editing {repo} on {}", ctx.network_label());
        if let Some((c, n)) = branch {
            if c.default_branch != n.default_branch {
                println!(
                    "  default branch: {} → {}",
                    safe(&c.default_branch),
                    safe(&n.default_branch)
                );
            }
            if c.moved_to != n.moved_to {
                match moved_to {
                    Some(Some(r)) => println!("  moved to:       {}", safe(&r.display())),
                    _ => println!("  moved to:       (cleared)"),
                }
            }
        }
        if let Some(d) = &edit.description {
            println!("  description:    {:?}", safe(d));
        }
        if let Some(t) = &edit.topics {
            println!("  topics:         {}", t.join(", "));
        }
        println!("  estimate:       {}", cost_line(estimate, price));
    }
    estimate
}

/// `a, b,c` → `["a", "b", "c"]`; `""` → `[]`.
fn parse_topics(s: &str) -> Vec<String> {
    s.split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect()
}

/// E601 before anything is signed: only the owner can replace the `repo` document.
fn owner_only(repo: &str) -> anyhow::Error {
    crate::errors::reported(
        UserError::new(
            codes::NOT_A_WRITER,
            "repository not edited: only its owner can change the description and topics",
        )
        .cause(format!(
            "the description and topics live on {repo}'s repo document, which only its owner may edit"
        ))
        .fix("ask the owner to run `dg repo edit` (maintainers can change the default branch)")
        .note("checked before anything was signed; nothing was written or paid"),
        json!({ "status": "refused", "repo": repo }),
    )
}

// ---------------------------------------------------------------------------------------
// dg repo protect
// ---------------------------------------------------------------------------------------

/// What a `dg repo protect` write changes.
enum ProtectEdit<'a> {
    /// Add one pattern (already a full ref pattern).
    Add(String),
    /// Add whatever the new-repository default (the default branch and every tag) is missing.
    Defaults,
    /// Remove one pattern (as listed, or a bare branch name).
    Remove(&'a str),
}

/// `dg repo protect list | add | defaults | remove`.
pub async fn protect(ctx: &Ctx, cmd: &RepoProtectCommand) -> Result<()> {
    match cmd {
        RepoProtectCommand::List { repo } => {
            let s = Reader::open(ctx, repo).await?;
            let cfg = s.service().current_config(&s.repo).await?;
            ctx.emit(
                json!({
                    "repo": s.repo.display(),
                    "protectedPatterns": cfg.protected_patterns,
                    "defaultBranch": cfg.default_branch,
                }),
                || {
                    if cfg.protected_patterns.is_empty() {
                        println!("no protected patterns: every member can update every ref");
                        println!(
                            "  protect the default branch and tags with `dg repo protect defaults {}`",
                            s.repo.display()
                        );
                    }
                    for p in &cfg.protected_patterns {
                        println!("{}", safe(p));
                    }
                },
            );
            Ok(())
        }
        RepoProtectCommand::Add { repo, pattern } => {
            change_protection(ctx, repo, ProtectEdit::Add(full_pattern(pattern))).await
        }
        RepoProtectCommand::Defaults { repo } => {
            change_protection(ctx, repo, ProtectEdit::Defaults).await
        }
        RepoProtectCommand::Remove { repo, pattern } => {
            change_protection(ctx, repo, ProtectEdit::Remove(pattern)).await
        }
    }
}

/// The protected patterns `edit` leaves on `current`, and what the messages name (the pattern,
/// or the patterns `defaults` adds); `None` when a removal names no protected pattern.
fn protect_edit(current: &CurrentConfig, edit: ProtectEdit<'_>) -> Option<(Vec<String>, String)> {
    let mut patterns = current.protected_patterns.clone();
    let named = match edit {
        ProtectEdit::Remove(pattern) => {
            // `remove main` finds `refs/heads/main` too.
            let full = full_pattern(pattern);
            let before = patterns.len();
            patterns.retain(|p| p != pattern && *p != full);
            if patterns.len() == before {
                return None;
            }
            pattern.to_string()
        }
        ProtectEdit::Add(pattern) => {
            if !patterns.contains(&pattern) {
                patterns.push(pattern.clone());
            }
            pattern
        }
        ProtectEdit::Defaults => {
            let missing = forge_core::rules::missing_default_protection(
                &current.default_branch,
                &current.protected_patterns,
            );
            if missing.is_empty() {
                format!("{} and every tag", current.default_branch)
            } else {
                patterns.extend(missing.iter().cloned());
                missing.join(" and ")
            }
        }
    };
    Some((patterns, named))
}

async fn change_protection(ctx: &Ctx, repo: &str, edit: ProtectEdit<'_>) -> Result<()> {
    let s = Session::open(ctx, repo).await?;
    let add = !matches!(edit, ProtectEdit::Remove(_));
    let verb = if add { "protect" } else { "unprotect" };
    s.collab()
        .require_role(&s.repo, Role::Maintainer, &format!("{verb} branches"))
        .await?;
    let svc = RepoService::new(&s.client, &s.identity, &s.bridge);
    let current = svc.current_config(&s.repo).await?;
    let removing = match &edit {
        ProtectEdit::Remove(p) => Some((*p).to_string()),
        _ => None,
    };
    let Some((patterns, pattern)) = protect_edit(&current, edit) else {
        return Err(crate::errors::usage(format!(
            "{:?} is not a protected pattern of {} (see `dg repo protect list {repo}`)",
            removing.unwrap_or_default(),
            s.repo.display()
        )));
    };
    let pattern = pattern.as_str();
    check_patterns(&patterns)?;
    let change = ConfigChange {
        protected_patterns: Some(patterns),
        ..ConfigChange::default()
    };
    let next = current.apply(&change);
    let price = ctx.fiat_price();
    let estimate = if next == current {
        0
    } else {
        config_estimate(&next)
    };
    if !ctx.json {
        println!(
            "{} {} in {} on {}",
            if add { "Protecting" } else { "Unprotecting" },
            safe(pattern),
            s.repo.display(),
            ctx.network_label()
        );
        println!(
            "  patterns: {}",
            if next.protected_patterns.is_empty() {
                "(none)".to_string()
            } else {
                next.protected_patterns.join(", ")
            }
        );
        println!("  estimate: {}", cost_line(estimate, price));
    }
    if estimate > 0 {
        ctx.confirm_or_cancel(&format!(
            "Write a new config for {}? (maintainers only)",
            s.repo.display()
        ))?;
    }
    let before = s.balance().await;
    let id = svc.update_config(&s.repo, &change).await?;
    let spent = if id.is_some() {
        s.spent_since(before).await
    } else {
        0
    };
    ctx.emit(
        json!({
            "status": match (&id, add) {
                (None, _) => "unchanged",
                (Some(_), true) => "protected",
                (Some(_), false) => "unprotected",
            },
            "repo": s.repo.display(),
            "pattern": pattern,
            "protectedPatterns": next.protected_patterns,
            "configDocumentId": id,
            "cost": cost_json(spent, price),
        }),
        || match &id {
            None => println!("✓ nothing to change; nothing was written"),
            Some(id) => {
                println!("✓ {verb}ed {} (config {id})", safe(pattern));
                if add {
                    println!(
                        "  only maintainers can update matching refs now; a writer's push is refused"
                    );
                }
                println!("  cost: {}", cost_line(spent, price));
            }
        },
    );
    Ok(())
}

// ---------------------------------------------------------------------------------------
// dg repo policy
// ---------------------------------------------------------------------------------------

/// Merge-method bits (review-parity spec §3.6): 1 ff, 2 merge commit, 4 squash, 8 rebase.
const METHODS: [(&str, u8); 4] = [("ff", 1), ("merge", 2), ("squash", 4), ("rebase", 8)];

/// `ff,squash` → 5; `any` or `""` → 0.
fn parse_methods(s: &str) -> Result<u8> {
    let mut mask = 0;
    for part in s.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        if part == "any" {
            return Ok(0);
        }
        let Some((_, bit)) = METHODS.iter().find(|(n, _)| *n == part) else {
            return Err(crate::errors::usage(format!(
                "unknown merge method {part:?}: use ff, merge, squash, rebase or any"
            )));
        };
        mask |= bit;
    }
    Ok(mask)
}

/// 5 → `["ff", "squash"]`; 0 → `["any"]`.
fn method_names(mask: u8) -> Vec<&'static str> {
    if mask == 0 {
        return vec!["any"];
    }
    METHODS
        .iter()
        .filter(|(_, b)| mask & b != 0)
        .map(|(n, _)| *n)
        .collect()
}

pub(crate) fn policy_json(p: &Policy) -> Value {
    json!({
        "requiredApprovals": p.required_approvals,
        "maintainersOnly": p.approver_role == 1,
        "requireChecks": p.require_checks,
        "mergeMethods": method_names(p.merge_methods),
        "requiredChecks": p.required_checks,
        "requiredCheckSources": p.required_check_sources,
        "requireCodeOwners": p.require_code_owners,
    })
}

/// The policy line every surface prints next to it.
const POLICY_NOTE: &str = "Forge apps enforce the branch policy, not Platform. Maintainers can override it, and the override is recorded on the PR";

/// Whose approvals a policy counts, as `policy show` says it: `approver_role` 1 counts
/// maintainers only, 0 maintainers and writers. A triage member's or reader's approval never
/// counts (QW4-053: this said "any member").
fn approvers(approver_role: u8) -> &'static str {
    if approver_role == 1 {
        "maintainers only"
    } else {
        "maintainers and writers"
    }
}

fn policy_lines(p: &Policy) -> Vec<String> {
    let mut lines = vec![
        format!(
            "required approvals: {} ({})",
            p.required_approvals,
            approvers(p.approver_role)
        ),
        format!("require checks:     {}", p.require_checks),
        format!(
            "code owners:        {}",
            if p.require_code_owners {
                "an owner approves each owned file"
            } else {
                "not required"
            }
        ),
        format!(
            "merge methods:      {}",
            method_names(p.merge_methods).join(", ")
        ),
    ];
    for (i, name) in p.required_checks.iter().enumerate() {
        let from = p
            .required_check_sources
            .get(i)
            .map_or(String::new(), |s| format!(" (runs by {s} only)"));
        lines.push(format!(
            "required check:     {}{from}",
            crate::fmt::safe(name)
        ));
    }
    lines
}

/// `dg repo policy show | set`.
pub async fn policy(ctx: &Ctx, cmd: &RepoPolicyCommand) -> Result<()> {
    match cmd {
        RepoPolicyCommand::Show { repo } => {
            let s = Reader::open(ctx, repo).await?;
            let p = s.collab().policy(&s.repo).await?;
            ctx.emit(
                json!({
                    "repo": s.repo.display(),
                    "policy": p.as_ref().map(policy_json),
                    "note": POLICY_NOTE,
                }),
                || match &p {
                    None => println!("no branch policy: merges need no approvals"),
                    Some(p) => {
                        println!("{}", policy_lines(p).join("\n"));
                        println!("note: {POLICY_NOTE}");
                    }
                },
            );
            Ok(())
        }
        RepoPolicyCommand::Set(args) => set_policy(ctx, args).await,
    }
}

/// Refuse, before signing, a policy whose check sources are no longer a runner or maintainer of
/// the repo: forge-community admits each source only while one of those documents exists
/// (`requiredCheckSources` `refersTo`), so the write would be refused on chain.
async fn refuse_stale_sources(
    s: &Session,
    collab: &forge_core::collab::v2::Collab<'_>,
    policy: &Policy,
) -> Result<()> {
    if policy.required_check_sources.is_empty() {
        return Ok(());
    }
    let oracle = collab.member_oracle(&s.repo).await?;
    let runners: std::collections::BTreeSet<String> = forge_core::ci::RunnerReader::new(&s.client)
        .list(&s.repo)
        .await?
        .into_iter()
        .map(|r| r.identity_id)
        .collect();
    let stale: Vec<&str> = policy
        .required_check_sources
        .iter()
        .filter(|id| oracle.current_role(id) != Some(Role::Maintainer) && !runners.contains(*id))
        .map(String::as_str)
        .collect();
    if stale.is_empty() {
        return Ok(());
    }
    Err(UserError::new(
        codes::REJECTED,
        format!(
            "the policy's required checks are pinned to {}, no longer a runner or maintainer of {}",
            stale.join(", "),
            s.repo.display()
        ),
    )
    .cause("forge-community accepts a check source only while it is a runner or maintainer of the repository")
    .fix("re-enrol it (`dg ci runner add`), or pass --clear-required-checks to drop the required checks and their sources")
    .note("checked before anything was signed; nothing was written or paid")
    .into())
}

/// `--required-check NAME[=SOURCE]` values as the policy's names and (unresolved) sources:
/// every check pinned to a source, or none (the policy pairs them by position); each name once.
fn required_checks(values: &[String]) -> Result<(Vec<String>, Vec<String>)> {
    let mut names = Vec::new();
    let mut sources = Vec::new();
    for v in values {
        // The source after the last `=`, when it reads as one (an identity id, `@name` or a
        // DPNS name): a name may hold `=` itself (`test (os=linux)`).
        let (name, source) = match v.rsplit_once('=') {
            Some((n, s)) if s.trim().is_empty() || looks_like_source(s.trim()) => {
                (n.trim(), Some(s.trim()))
            }
            _ => (v.trim(), None),
        };
        if name.is_empty() || source.is_some_and(str::is_empty) {
            return Err(crate::errors::usage(format!(
                "--required-check {v:?}: give a check name, optionally `=<source>`"
            )));
        }
        if names.iter().any(|n: &String| n == name) {
            return Err(crate::errors::usage(format!(
                "--required-check names {name:?} twice"
            )));
        }
        names.push(name.to_string());
        if let Some(s) = source {
            sources.push(s.to_string());
        }
    }
    if !sources.is_empty() && sources.len() != names.len() {
        return Err(crate::errors::usage(format!(
            "{} of {} required checks name a source: pin every check (`name=<source>`) or none",
            sources.len(),
            names.len()
        )));
    }
    if names.len() > 10 || names.iter().any(|n| n.chars().count() > 100) {
        return Err(crate::errors::usage(
            "a policy takes at most 10 required checks, each named in 1-100 characters",
        ));
    }
    Ok((names, sources))
}

/// Whether `s` reads as a check source: an identity id, `@name`, or a DPNS name.
fn looks_like_source(s: &str) -> bool {
    s.starts_with('@')
        || forge_core::resolve::looks_like_identity_id(s)
        || forge_core::resolve::dpns_label(s).is_some()
}

async fn set_policy(ctx: &Ctx, args: &RepoPolicySetArgs) -> Result<()> {
    let methods = args
        .merge_methods
        .as_deref()
        .map(parse_methods)
        .transpose()?;
    if args.required_approvals.is_some_and(|n| n > 10) {
        return Err(crate::errors::usage("--required-approvals takes 0-10"));
    }
    // Checked before connecting, like the merge methods (QW3-066).
    let checks = if args.required_check.is_empty() {
        None
    } else {
        Some(required_checks(&args.required_check)?)
    };
    let s = Session::open(ctx, &args.repo).await?;
    let collab = s.collab();
    collab
        .require_role(&s.repo, Role::Maintainer, "set the branch policy")
        .await?;
    let current = collab.policy(&s.repo).await?;
    // What this command does not set (the required checks and their sources) is carried
    // forward: a policy is append-only and the newest wins. `--clear-required-checks` drops
    // them.
    let mut base = current.clone().unwrap_or_default();
    if args.clear_required_checks {
        base.required_checks.clear();
        base.required_check_sources.clear();
    }
    // QW3-066: named required checks, each optionally pinned to its source.
    let naming = checks.is_some();
    if let Some((names, sources)) = checks {
        let mut ids = Vec::with_capacity(sources.len());
        for who in &sources {
            ids.push(resolve_identity(&s.client, who, "check source").await?);
        }
        base.required_checks = names;
        base.required_check_sources = ids;
    }
    let next = Policy {
        required_approvals: args.required_approvals.unwrap_or(base.required_approvals),
        approver_role: args.maintainers_only.map_or(base.approver_role, u8::from),
        // Naming the checks a merge requires turns the requirement on (unless said otherwise).
        require_checks: args.require_checks.unwrap_or(base.require_checks || naming),
        merge_methods: methods.unwrap_or(base.merge_methods),
        require_code_owners: args.require_code_owners.unwrap_or(base.require_code_owners),
        ..base
    };
    refuse_stale_sources(&s, &collab, &next).await?;
    let price = ctx.fiat_price();
    if current.as_ref() == Some(&next) {
        ctx.emit(
            json!({ "status": "unchanged", "repo": s.repo.display(), "policy": policy_json(&next), "note": POLICY_NOTE }),
            || println!("✓ the policy already says that; nothing was written"),
        );
        return Ok(());
    }
    // Before the estimate and the prompt: an older Forge cannot store it, and the refusal must come before anyone is asked to pay (QA5 CO-8).
    if next.require_code_owners {
        collab.require_code_owner_policy_support(&s.repo).await?;
    }
    if !ctx.json {
        println!("Setting the branch policy of {}", s.repo.display());
        println!("  {}", policy_lines(&next).join("\n  "));
        println!("  note: {POLICY_NOTE}");
        println!(
            "  estimate: {}",
            cost_line(policy_estimate(&next, current.is_none()), price)
        );
    }
    ctx.confirm_or_cancel(&format!(
        "Write a policy for {}? (maintainers only)",
        s.repo.display()
    ))?;
    let before = s.balance().await;
    let id = collab.set_policy(&s.repo, &next).await?;
    let spent = s.spent_since(before).await;
    ctx.emit(
        json!({
            "status": "set",
            "repo": s.repo.display(),
            "policy": policy_json(&next),
            "documentId": id,
            "id": id,
            "note": POLICY_NOTE,
            "cost": cost_json(spent, price),
        }),
        || {
            println!("✓ branch policy set (policy {id})");
            println!("  cost: {}", cost_line(spent, price));
        },
    );
    Ok(())
}

// ---------------------------------------------------------------------------------------
// dg repo archive / unarchive
// ---------------------------------------------------------------------------------------

/// `dg repo archive` / `dg repo unarchive`: the config's `archived` flag.
pub async fn archive(ctx: &Ctx, repo: &str, on: bool) -> Result<()> {
    let s = Session::open(ctx, repo).await?;
    let verb = if on { "archive" } else { "unarchive" };
    s.collab()
        .require_role(&s.repo, Role::Maintainer, &format!("{verb} the repository"))
        .await?;
    let svc = RepoService::new(&s.client, &s.identity, &s.bridge);
    let current = svc.current_config(&s.repo).await?;
    let change = ConfigChange {
        archived: Some(on),
        ..ConfigChange::default()
    };
    let next = current.apply(&change);
    let price = ctx.fiat_price();
    if next == current {
        ctx.emit(
            json!({ "status": "unchanged", "repo": s.repo.display(), "archived": on }),
            || {
                println!(
                    "✓ {} is already {verb}d; nothing was written",
                    s.repo.display()
                );
            },
        );
        return Ok(());
    }
    let estimate = config_estimate(&next);
    if !ctx.json {
        println!(
            "{} {} on {}",
            if on { "Archiving" } else { "Unarchiving" },
            s.repo.display(),
            ctx.network_label()
        );
        if on {
            println!("  Forge apps will refuse pushes, issues and PRs. Reads keep working.");
            println!("  Forge apps enforce archiving, not Platform.");
        }
        println!("  estimate: {}", cost_line(estimate, price));
    }
    ctx.confirm_or_cancel(&format!("{} {}?", capitalize(verb), s.repo.display()))?;
    let before = s.balance().await;
    let id = svc.update_config(&s.repo, &change).await?;
    let spent = s.spent_since(before).await;
    ctx.emit(
        json!({
            "status": format!("{verb}d"),
            "repo": s.repo.display(),
            "archived": on,
            "configDocumentId": id,
            "cost": cost_json(spent, price),
        }),
        || {
            println!("✓ {verb}d {}", s.repo.display());
            println!("  cost: {}", cost_line(spent, price));
        },
    );
    Ok(())
}

pub(crate) fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    c.next()
        .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {

    #[test]
    fn protect_defaults_adds_only_what_is_missing() {
        use super::{protect_edit, CurrentConfig, ProtectEdit};
        let cfg = |patterns: &[&str]| CurrentConfig {
            default_branch: "main".into(),
            protected_patterns: patterns.iter().map(|p| (*p).to_string()).collect(),
            ..CurrentConfig::default()
        };
        let (got, named) = protect_edit(&cfg(&[]), ProtectEdit::Defaults).expect("defaults");
        assert_eq!(got, ["refs/heads/main", "refs/tags/**"]);
        assert_eq!(named, "refs/heads/main and refs/tags/**");
        let (got, _) =
            protect_edit(&cfg(&["refs/heads/main"]), ProtectEdit::Defaults).expect("defaults");
        assert_eq!(got, ["refs/heads/main", "refs/tags/**"]);
        let full = cfg(&["refs/heads/main", "refs/tags/**"]);
        let (got, named) = protect_edit(&full, ProtectEdit::Defaults).expect("defaults");
        assert_eq!(got, full.protected_patterns, "nothing to add");
        assert_eq!(named, "main and every tag");
        assert!(protect_edit(&full, ProtectEdit::Remove("dev")).is_none());
        let (got, _) = protect_edit(&full, ProtectEdit::Remove("main")).expect("remove");
        assert_eq!(got, ["refs/tags/**"]);
    }
    use super::{
        approvers, full_pattern, method_names, parse_methods, parse_topics, required_checks,
    };

    /// QW4-053: `policy show` names whose approvals count, as the web and the guide do; a
    /// triage member's or reader's never does.
    #[test]
    fn policy_summary_includes_the_approval_role_and_check_source() {
        use super::{policy_lines, Policy};
        let policy = Policy {
            required_approvals: 2,
            approver_role: 1,
            required_checks: vec!["unit".into()],
            required_check_sources: vec!["build-runner".into()],
            ..Policy::default()
        };
        let lines = policy_lines(&policy);
        assert!(lines.contains(&"required approvals: 2 (maintainers only)".into()));
        assert!(lines.contains(&"required check:     unit (runs by build-runner only)".into()));
    }

    #[test]
    fn policy_show_names_the_counted_approvers() {
        assert_eq!(approvers(0), "maintainers and writers");
        assert_eq!(approvers(1), "maintainers only");
    }

    /// QW3-066: required checks by name, each pinned to a source or none pinned.
    #[test]
    fn required_checks_take_names_and_optional_sources() {
        let v = |xs: &[&str]| xs.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
        assert_eq!(
            required_checks(&v(&["build", "lint"])).unwrap(),
            (v(&["build", "lint"]), vec![])
        );
        assert_eq!(
            required_checks(&v(&["build=@ci", "lint=alice"])).unwrap(),
            (v(&["build", "lint"]), v(&["@ci", "alice"]))
        );
        // a name may hold `=` when what follows is no source
        assert_eq!(
            required_checks(&v(&["test (os=linux)"])).unwrap(),
            (v(&["test (os=linux)"]), vec![])
        );
        let eleven: Vec<String> = (0..11).map(|i| format!("c{i}")).collect();
        assert!(required_checks(&eleven).is_err());
        for bad in [
            &["build=@ci", "lint"][..],
            &["build", "build"],
            &["=x"],
            &["build="],
        ] {
            let e = required_checks(&v(bad)).unwrap_err();
            let u = e
                .downcast_ref::<forge_core::user_error::UserError>()
                .unwrap();
            assert_eq!(u.code, "E201", "{bad:?}: {u:?}");
        }
    }

    #[test]
    fn bare_branches_become_full_ref_patterns() {
        assert_eq!(full_pattern("main"), "refs/heads/main");
        assert_eq!(full_pattern("release/*"), "refs/heads/release/*");
        assert_eq!(full_pattern("refs/tags/v*"), "refs/tags/v*");
    }

    #[test]
    fn merge_methods_round_trip_through_the_bitmask() {
        assert_eq!(parse_methods("ff,squash").unwrap(), 5);
        assert_eq!(parse_methods("merge, rebase").unwrap(), 10);
        assert_eq!(parse_methods("any").unwrap(), 0);
        assert_eq!(parse_methods("").unwrap(), 0);
        assert!(parse_methods("octopus").is_err());
        assert_eq!(method_names(5), vec!["ff", "squash"]);
        assert_eq!(method_names(0), vec!["any"]);
        assert_eq!(method_names(15), vec!["ff", "merge", "squash", "rebase"]);
    }

    #[test]
    fn topics_split_on_commas_and_empty_clears() {
        assert_eq!(parse_topics("a, b,c"), vec!["a", "b", "c"]);
        assert!(parse_topics("").is_empty());
        assert!(parse_topics(" , ").is_empty());
    }
}
