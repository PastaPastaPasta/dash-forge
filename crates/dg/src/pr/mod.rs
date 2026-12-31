//! `dg pr` — pull requests on forge-v2.
//!
//! * `create` opens a `patch` in the target repo pointing at the repo that holds the head
//!   commit (`sourceRepoId`): the target itself, or a fork. With no flags it uses the
//!   current branch, and finds where it lives: the signer's fork of the target when one
//!   exists (`forkOf`), else the target.
//! * `list` / `view` fold the PR's `event` + `authorEvent` log (§3) and count approvals from
//!   members' reviews on the current head (§6).
//! * `view --comments` adds the conversations: inline threads under their file and line,
//!   outdated and resolved marked, suggestions, and general comments ([`threads`]).
//! * `review` / `comment` ([`review`]): a verdict plus inline comments (single lines, ranges,
//!   file-level, suggestions) as one review and N comments, resumably, or held as a pending
//!   review; a single comment or reply.
//! * `edit`, `sync`, `ready` / `draft`, `resolve` / `unresolve`, `request-review`,
//!   `dismiss-review`, `checks`, `commits` ([`state`]).
//! * `merge` does the merge locally, in a throwaway repository: fetch base and head over
//!   `dash://`, fast-forward, a clean merge commit (`git merge-tree`) or a squash, push it to
//!   the base branch (the helper routes a protected branch to `protectedRefUpdate`, which
//!   needs a maintainer), then post the `merge` event. The branch policy is checked first
//!   (E804). Each step is reported; a failure names what already happened. `--event-only`
//!   just posts the event.
//! * `revert` builds the inverse of a recorded merge the same way and opens a PR for it
//!   ([`revert`]).
//! * `update-branch` and `suggestion apply` commit to the PR's source branch and move its
//!   head ([`branch`]).
//! * `checkout` / `diff` fetch the head from the source repo (`dash://<repoId>`).
//!
//! Review-parity spec (docs/design/review-parity-spec.md) §2.5 C1–C13.

pub mod branch;
pub mod inline;
pub mod owners;
mod revert;
pub mod review;
pub mod state;
pub mod threads;
pub(crate) mod verify;

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde_json::json;

use forge_core::collab::v2::{
    approvals_over, Collab, Patch, PatchInput, PatchView, TargetKind, TargetRead,
};
use forge_core::create::default_journal_dir;
use forge_core::private::key_letter::ReadTarget;
use forge_core::repo::short_branch_name;
use forge_core::rules::v2::{Role, StateAction};
use forge_core::rules::RefState;
use forge_core::scope::RepoRef as Repo;
use forge_core::user_error::{codes, UserError};

use crate::common::{number_arg, resolve, Reader, RepoRef, Session};
use crate::context::Ctx;
use crate::fmt::{cost_json, cost_line, safe, short, transition_route_text};
use crate::git::{self, MergePlan};
use crate::PrCommand;

/// Where a PR comment's id is listed, for a refused comment id.
const PR_COMMENT_IDS: &str = "`dg pr view <repo> <n> --comments --json`";

/// Refuse a comment or review id argument that cannot be a document id, before any read
/// (QW2-076).
fn check_id_args(cmd: &PrCommand) -> Result<()> {
    use crate::common::document_id_arg;
    match cmd {
        PrCommand::Resolve { comment_id, .. } | PrCommand::Unresolve { comment_id, .. } => {
            document_id_arg(comment_id, "comment id", PR_COMMENT_IDS)
        }
        PrCommand::DismissReview { review_id, .. } => document_id_arg(
            review_id,
            "review id",
            "`dg pr view <repo> <n> --json` (`reviews[].id`)",
        ),
        PrCommand::Suggestion(crate::PrSuggestionCommand::Apply { comment_ids, .. }) => comment_ids
            .iter()
            .try_for_each(|id| document_id_arg(id, "comment id", PR_COMMENT_IDS)),
        _ => Ok(()),
    }
}

/// Dispatch a `pr` subcommand.
#[allow(clippy::too_many_lines)] // one arm per subcommand
pub async fn run(ctx: &Ctx, cmd: &PrCommand) -> Result<()> {
    use crate::PrSuggestionCommand as Sg;
    check_id_args(cmd)?;
    match cmd {
        PrCommand::Status { repo } => crate::status::pr_status(ctx, repo).await,
        PrCommand::Create(args) => create(ctx, args).await,
        PrCommand::List(args) => list(ctx, args).await,
        PrCommand::View {
            repo,
            number,
            comments,
            show_hidden,
        } => view(ctx, repo, *number, *comments, *show_hidden).await,
        PrCommand::Verify { repo, number } => Box::pin(verify::run(ctx, repo, *number)).await,
        PrCommand::Checkout { repo, number } => checkout(ctx, repo, *number).await,
        PrCommand::Review(a) => review::review(ctx, a).await,
        PrCommand::Comment(a) => review::comment(ctx, a).await,
        PrCommand::Edit(a) => state::edit(ctx, a).await,
        PrCommand::Sync { repo, number, head } => {
            state::sync(ctx, repo, *number, head.as_deref()).await
        }
        PrCommand::Ready { repo, number } => state::set_draft(ctx, repo, *number, false).await,
        PrCommand::Draft { repo, number } => state::set_draft(ctx, repo, *number, true).await,
        PrCommand::Lock { repo, number, off } => state::set_locked(ctx, repo, *number, !off).await,
        PrCommand::Hide {
            repo,
            number,
            comment,
            review,
            reason,
            off,
        } => {
            let item = match (comment, review) {
                (Some(c), _) => Some(("comment", c.as_str())),
                (None, Some(r)) => Some(("review", r.as_str())),
                (None, None) => None,
            };
            state::hide(
                ctx,
                repo,
                *number,
                item,
                reason.map(crate::HideReasonArg::as_str),
                !off,
            )
            .await
        }
        PrCommand::Resolve {
            repo,
            number,
            comment_id,
        } => state::resolve(ctx, repo, *number, comment_id, true).await,
        PrCommand::Unresolve {
            repo,
            number,
            comment_id,
        } => state::resolve(ctx, repo, *number, comment_id, false).await,
        PrCommand::RequestReview {
            repo,
            number,
            reviewers,
            remove,
        } => state::request_review(ctx, repo, *number, reviewers, !*remove).await,
        PrCommand::UnrequestReview {
            repo,
            number,
            reviewers,
        } => state::request_review(ctx, repo, *number, reviewers, false).await,
        PrCommand::DismissReview {
            repo,
            number,
            review_id,
            reason,
        } => state::dismiss(ctx, repo, *number, review_id, reason).await,
        PrCommand::Checks { repo, number } => state::checks(ctx, repo, *number).await,
        PrCommand::Commits {
            repo,
            number,
            limit,
        } => state::commits(ctx, repo, *number, *limit).await,
        PrCommand::Merge(a) => Box::pin(merge(ctx, a)).await,
        PrCommand::Revert {
            repo,
            number,
            branch,
        } => Box::pin(revert::run(ctx, repo, *number, branch.as_deref())).await,
        PrCommand::UpdateBranch { repo, number } => {
            Box::pin(branch::update_branch(ctx, repo, *number)).await
        }
        PrCommand::Suggestion(Sg::Apply {
            repo,
            number,
            comment_ids,
            all,
        }) => {
            Box::pin(branch::apply_suggestions(
                ctx,
                repo,
                *number,
                comment_ids,
                *all,
            ))
            .await
        }
        PrCommand::Close { repo, number } => set_open(ctx, repo, *number, true).await,
        PrCommand::Reopen { repo, number } => set_open(ctx, repo, *number, false).await,
        PrCommand::Diff { repo, number } => diff(ctx, repo, *number).await,
    }
}

/// Shared estimates still used by make-public and metadata edits. Comments use the
/// calibrated first-write quote; the author-event and replace allowances remain unchanged.
#[derive(Debug, Clone, Copy)]
pub enum Est {
    /// A `comment`, including first-write subtrees and contract nonce.
    Comment,
    /// An `authorEvent`: 72M + 27.5k per value byte.
    AuthorEvent,
    /// A `patch` replace: 17M + 27.5k per changed byte.
    Replace,
}

/// A `refUpdate` a push to the PR branch pays, priced as `git push` prices one (a ref's first
/// update, the upper bound): bonsia charged 56.8M-92M (QW2-020; this was a steady 45M).
pub const REF_UPDATE_CREDITS: u64 = forge_core::cost::push_fees::REF_FIRST;

/// Credits for one write of `kind` carrying `text_bytes` of text.
pub fn estimate(kind: Est, text_bytes: usize) -> u64 {
    let bytes = u64::try_from(text_bytes).unwrap_or(u64::MAX / 27_500);
    match kind {
        Est::Comment => crate::quote::comment(bytes),
        Est::AuthorEvent => 72_000_000 + 27_500 * bytes,
        Est::Replace => 17_000_000 + 27_500 * bytes,
    }
}

/// The estimate for an event of `route` with a `value` of `value_bytes`.
pub fn event_estimate(route: forge_core::collab::v2::StateRoute, value_bytes: usize) -> u64 {
    match route {
        forge_core::collab::v2::StateRoute::Member => {
            crate::quote::event(value_bytes as u64, false)
        }
        forge_core::collab::v2::StateRoute::Author => estimate(Est::AuthorEvent, value_bytes),
    }
}

fn not_found(repo: &str, number: u64) -> anyhow::Error {
    crate::errors::not_found(
        format!("pull request #{number} not found in {repo}"),
        format!("`dg pr list {repo} --state all` lists its pull requests"),
    )
}

/// The v2 PR `number` of `handle`, or E102.
pub(crate) async fn patch(
    collab: &Collab<'_>,
    handle: &Repo,
    repo: &str,
    number: u64,
) -> Result<Patch> {
    collab
        .patch(handle, number_arg(number)?)
        .await?
        .ok_or_else(|| not_found(repo, number))
}

/// PR `number` of `handle` as the signer reads it to comment on or review it, and whether a
/// bot's `read` letter is in use: a bot reads a members-only PR through its letter for it
/// ([`crate::bot::reply_letter`]: `job`'s, else the newest naming the PR, looked up only when
/// the PR does not open otherwise), never with the members key. Anyone else reads it as
/// [`patch`] does.
pub(crate) async fn reply_patch(
    collab: &Collab<'_>,
    handle: &Repo,
    repo: &str,
    number: u64,
    job: Option<&str>,
) -> Result<(Patch, bool)> {
    let n = number_arg(number)?;
    let target = ReadTarget::Pr(n);
    if job.is_some() && crate::bot::reply_letter(collab, handle, target, job).await? {
        return Ok((patch(collab, handle, repo, number).await?, true));
    }
    match patch(collab, handle, repo, number).await {
        Ok(p) => Ok((p, false)),
        Err(e) => {
            let members_only = matches!(
                collab.target_read(handle, TargetKind::Patch, n).await,
                Ok(Some(TargetRead::MembersOnly(_)))
            );
            if members_only && crate::bot::reply_letter(collab, handle, target, None).await? {
                Ok((patch(collab, handle, repo, number).await?, true))
            } else {
                Err(e)
            }
        }
    }
}

/// A PR and the connection it was read over: a signing [`Session`] for a command that writes,
/// a [`Reader`] (no key for a public repository, L-12) for one that only reads.
pub(crate) struct Pr<S = Session> {
    pub(crate) s: S,
    pub(crate) view: PatchView,
}

/// Open `repo` to read (an archived repository is readable; a public one needs no identity)
/// and read PR `number`'s view.
pub(crate) async fn open_pr_read(ctx: &Ctx, repo: &str, number: u64) -> Result<Pr<Reader>> {
    let s = Reader::open_discussion(ctx, repo).await?;
    let collab = s.collab();
    let p = patch(&collab, &s.repo, repo, number).await?;
    let view = collab.patch_view(&s.repo, p).await?;
    Ok(Pr { s, view })
}

/// Open a session on `repo` to write (`action` names what is refused when it is archived,
/// E606) and read PR `number`'s view.
pub(crate) async fn open_pr(ctx: &Ctx, repo: &str, number: u64, action: &str) -> Result<Pr> {
    let s = Session::open_for_write(ctx, repo, action).await?;
    let collab = s.collab();
    let p = patch(&collab, &s.repo, repo, number).await?;
    let view = collab.patch_view(&s.repo, p).await?;
    Ok(Pr { s, view })
}

/// The stable three-value `"state"` field in JSON output: `merged`, `closed` or `open`. Draft is
/// already its own boolean field (`"draft"`), so unlike [`state_label`] this never returns
/// `"draft"` — a consumer filtering on `state=="open"` (as `gh`'s `state: OPEN` / `isDraft` split
/// encourages) must keep seeing open drafts as `open`.
pub(crate) fn state_field(v: &PatchView) -> &'static str {
    if v.state.merged {
        "merged"
    } else if !v.state.open {
        "closed"
    } else {
        "open"
    }
}

/// The label `dg pr list` / `dg pr view` print for a PR's state in plain text: `merged`
/// (terminal), `closed` (state code 1 or 9 — closed takes precedence over draft, as the web's
/// `pullStatus` does), `draft` (open, state code 8) or `open`. JSON output uses [`state_field`]
/// instead, since it already carries a separate `"draft"` boolean.
pub(crate) fn state_label(v: &PatchView) -> &'static str {
    if v.state.merged {
        "merged"
    } else if !v.state.open {
        "closed"
    } else if v.state.draft {
        "draft"
    } else {
        "open"
    }
}

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_lines)]
async fn create(ctx: &Ctx, args: &crate::PrCreateArgs) -> Result<()> {
    let mut s = Session::open(ctx, &args.repo).await?;
    // In a clone of a fork with no repository named, the PR goes to the fork's parent, with
    // the fork as its source, as `gh pr create` does (QW2-014). Naming the fork opens it
    // there.
    let fork = if crate::infer::repo_from_clone() {
        let fork = into_fork_parent(&s.client, &mut s.repo, "the PR goes to the fork").await?;
        if let Some(fork) = &fork {
            // stderr, with --json too: where the PR goes is worth saying either way
            eprintln!(
                "{} is a fork of {}: the PR goes there (`dg pr create {} …` opens it in the fork)",
                fork.display(),
                s.repo.display(),
                fork.display()
            );
        }
        fork
    } else {
        None
    };
    s.refuse_if_archived(ctx, "pull request not created")
        .await?;
    s.refuse_if_banned("pull request not created").await?;
    if !args.to.is_empty() && s.repo.visibility == forge_core::rules::v2::Visibility::Private {
        return Err(UserError::new(
            codes::USAGE,
            "pull requests for specific people aren't supported in a private repository",
        )
        .cause("its branch names would be stored in a form anyone could check a guess against")
        .fix("open it for the repository's members (leave out --to)")
        .note("nothing was written")
        .into());
    }
    // a members-only branch of the target is the source only when no other source is named
    let named_source = args.head_repo.is_some() || fork.is_some();
    let handle = &s.repo;
    let forge = handle.forge();
    let cwd = std::env::current_dir().context("reading the current directory")?;

    // Where the branch may live: --head-repo, else (in a fork's clone) that fork, else the
    // signer's forks of the target, then the target itself. The first that has the branch is
    // the source.
    let candidates = if let Some(r) = &args.head_repo {
        vec![resolve(&s.client, &s.identity, &RepoRef::parse(r)?).await?]
    } else if let Some(fork) = fork {
        vec![fork, handle.clone()]
    } else {
        let mut c =
            forge_core::resolve::find_forks(&s.client, forge, handle.id(), Some(&s.identity.id()))
                .await?;
        c.push(handle.clone());
        c
    };
    let svc = forge_core::repo::RepoService::new(&s.client, &s.identity, &s.bridge);
    // One `Collab` for the command: the audience it asks for applies to the PR it opens.
    let collab = s.collab();
    // A member reads the target's members-only branches too (DESIGN §4.3): a PR from one, or
    // into one, is members-only.
    let fold = collab.members_refs(handle).await?;
    let PrHead {
        source,
        source_refs,
        ref_name: head_ref,
        oid: head_oid,
    } = resolve_head(
        args,
        &cwd,
        &svc,
        candidates,
        fold.as_deref()
            .filter(|_| !named_source)
            .map(|f| (handle, f)),
    )
    .await?;
    // The base branch: --base, else the target's default branch. It must be a branch of the
    // target now (D-501): a merge counts only into a base that existed when the PR was opened.
    let base = if let Some(b) = &args.base {
        git::full_ref(b)
    } else {
        let d = svc
            .read_default_branch(handle)
            .await?
            .unwrap_or_else(|| "main".into());
        git::full_ref(&d)
    };
    let target_refs = match fold.as_deref() {
        Some(f) => member_ref_states(f),
        None if source.id() == handle.id() => source_refs,
        None => svc.read_refs(handle).await?,
    };
    require_base_branch(handle, &base, &target_refs, "pull request not created")?;
    if source.id() == handle.id() && head_ref == base {
        return Err(from_its_own_base(&head_ref, &s.repo).into());
    }
    let members_ref = |name: &str| {
        fold.as_deref()
            .and_then(|f| f.get(name))
            .is_some_and(|r| r.members_only)
    };
    // a branch for fewer people (phase 3F) is never the source or base of a pull request every
    // member reads (DESIGN §4.3): its name and commits would reach all of them
    let narrower_ref = |name: &str| {
        fold.as_deref()
            .and_then(|f| f.get(name))
            .is_some_and(|r| r.narrower)
    };
    let narrower = [
        (source.id() == handle.id()).then_some(&head_ref),
        Some(&base),
    ]
    .into_iter()
    .flatten()
    .find(|n| narrower_ref(n));
    if let Some(n) = narrower {
        let name = forge_core::keyring::short_branch(n);
        return Err(UserError::new(
            codes::USAGE,
            format!("pull request not created: {name} is for fewer people than all members"),
        )
        .cause("every member reads a members-only pull request, its branch names included")
        .fix(format!(
            "publish its work onto a public branch when it is ready: `dg publish {name} --onto <branch>`"
        ))
        .note("nothing was written")
        .into());
    }
    let (source_members, base_members) = (
        source.id() == handle.id() && members_ref(&head_ref),
        members_ref(&base),
    );
    let branch_members = source_members || base_members;
    let members = args.members || branch_members;
    if members && !args.to.is_empty() {
        return Err(UserError::new(
            codes::USAGE,
            "pull request not created: a pull request for specific people comes from a public branch into a public one",
        )
        .cause(if branch_members {
            "its branch is members-only, and the people it would go to may not be members"
        } else {
            "--members and --to ask for two audiences"
        })
        .fix("open it members-only (--members), or from a public branch with --to")
        .note("nothing was written")
        .into());
    }
    if branch_members && !args.members && !ctx.json {
        eprintln!(
            "{} is members-only, so this pull request is members-only too",
            safe(short_branch_name(if source_members {
                &head_ref
            } else {
                &base
            }))
        );
    }
    let crate::audience::Requested { audience, to } = crate::audience::requested(
        &s.client,
        &collab,
        handle,
        crate::audience::Ask {
            members,
            public: false,
            to: &args.to,
        },
        None,
        None,
    )
    .await?;
    // How a members-only PR names its branches and head (DESIGN §4.4): a members-only source's
    // head is the blind its ref update carries (rule C), sealed beside the real commit.
    let mut head_bytes = hex::decode(&head_oid).context("head oid")?;
    if members && handle.visibility == forge_core::rules::v2::Visibility::Public {
        let head = if source_members {
            let b = fold
                .as_deref()
                .and_then(|f| f.updates.blind_of(&head_ref, &head_oid))
                .ok_or_else(|| {
                    UserError::new(
                        codes::USAGE,
                        format!(
                            "pull request not created: {} was never pushed to {}",
                            short(&head_oid),
                            safe(short_branch_name(&head_ref))
                        ),
                    )
                    .cause(
                        "a members-only pull request names a commit its members-only branch held",
                    )
                    .fix("push it first, or leave out --head-oid")
                    .note("nothing was written")
                })?;
            head_bytes.clone_from(&b.blind);
            Some(forge_core::collab::private::HeadBlind {
                real: b.real.clone(),
                salt: b.salt,
            })
        } else {
            None
        };
        collab.request_members_patch(Some(forge_core::collab::private::MembersPatch {
            base_public: !base_members,
            source_public: !source_members,
            head,
        }));
    }
    let title = match &args.title {
        Some(t) => t.clone(),
        None => git::git(&cwd, &["log", "-1", "--format=%s", &head_oid], &[])
            .ok()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| crate::errors::usage("pass --title (the head commit is not local)"))?,
    };

    let body_text = match &args.body_file {
        Some(path) => inline::read_body_file(path)?,
        None => args.body.clone(),
    };
    // A body longer than the field is stored as a repository artifact (forge-v2.md §6.3); the
    // PR carries its first part and the line naming it.
    let planned = crate::long_body::Planned::new(
        handle,
        forge_core::collab::long_body::BodyField::Patch {
            title: &title,
            base_ref_name: &base,
            source_ref_name: &head_ref,
        },
        None,
        &body_text,
        audience,
    )?;
    let mut input = PatchInput {
        title: title.clone(),
        // the field as an interrupted create's journal keys it (replaced by the stored field
        // below, which keys alike)
        body: planned.journal_text(),
        base_ref_name: base.clone(),
        source_repo_id: source.id().to_string(),
        source_ref_name: Some(head_ref.clone()),
        head_oid: head_bytes,
        draft: args.draft,
        patch_manifest_hash: None,
    };
    let journal = default_journal_dir()?;
    // An interrupted create of this same PR resumes (it is not a second PR).
    if !collab.patch_create_pending(handle, &input, &journal)? {
        refuse_duplicate(&s, handle, &source, &head_ref, &base, args.draft).await?;
    }
    // Once the PR may be created: the base's CODEOWNERS: whom to ask for review once the PR is open (GitHub's behaviour).
    let base_tip = target_refs
        .iter()
        .find(|(n, _)| *n == base)
        .and_then(|(_, st)| forge_core::rules::tip_of(st));
    // a members-only base's files are members-only: its code owners are not read
    let owner_plan = match (&base_tip, args.no_code_owners || base_members) {
        (Some(tip), false) => {
            owners::plan(
                ctx, &s, handle, &cwd, &base, tip, &source, &head_ref, &head_oid,
            )
            .await
        }
        _ => None,
    };
    if !ctx.json {
        println!(
            "Open {}PR {title:?} in {}{to}: {} {head_ref} ({}) → {base}",
            crate::audience::prefix(handle, audience),
            handle.display(),
            source.display(),
            short(&head_oid)
        );
    }
    // The PR's title, body and ref names are its text (QW2-020: this was a fixed "~0.0001").
    let text = input.title.len() as u64
        + planned.field_bytes()
        + input.base_ref_name.len() as u64
        + input.source_ref_name.as_deref().map_or(0, str::len) as u64;
    let pr_quote = crate::quote::target_create(text) + planned.extra_credits(handle);
    let price = ctx.fiat_price();
    let stored = planned.clause();
    // Each code owner review request is one more event naming its reviewer.
    let asked = owner_plan.as_ref().map_or(0, |p| p.requests.request.len());
    let requests_quote = owner_plan.as_ref().map_or(0, |p| {
        (event_estimate(p.route, 0) + crate::quote::ADDRESSEE_EXTRA) * asked as u64
    });
    if let (Some(plan), false) = (&owner_plan, ctx.json) {
        owners::print_plan(plan);
    }
    let requests_text = match asked {
        0 => String::new(),
        1 => " and one code owner review request".to_string(),
        n => format!(" and {n} code owner review requests"),
    };
    ctx.confirm_or_cancel(&if args.draft {
        format!(
            "Open it as a draft? (the PR and a draft transition{requests_text}: {} documents, {}{stored})",
            2 + asked,
            cost_line(pr_quote + crate::quote::TRANSITION + requests_quote, price)
        )
    } else if asked > 0 {
        format!(
            "Open it? (the PR{requests_text}: {} documents, {}{stored})",
            1 + asked,
            cost_line(pr_quote + requests_quote, price)
        )
    } else {
        format!(
            "Open it? (one document, {}{stored})",
            cost_line(pr_quote, price)
        )
    })?;
    let before = s.balance().await;
    // An interrupted create of this PR that landed is finished first, before a long body's
    // artifact would be stored (and paid for) again.
    let created =
        if let Some(created) = collab.resume_patch_create(handle, &input, &journal).await? {
            created
        } else {
            input.body = planned.field_text(&collab, handle, None).await?;
            collab.create_patch(handle, &input, &journal).await?
        };
    let requested = match &owner_plan {
        Some(plan) if !plan.requests.request.is_empty() => {
            owners::request(&s, handle, created.number, &created.document_id, plan).await
        }
        _ => Vec::new(),
    };
    let spent = s.spent_since(before).await;
    let link = crate::common::thread_link(ctx, handle, "pull", created.number.into());
    ctx.emit(
        json!({
            "status": "created",
            "number": created.number,
            "documentId": created.document_id,
            "id": created.document_id,
            "title": title,
            "baseRef": base,
            "headRef": head_ref,
            "headOid": head_oid,
            "sourceRepoId": source.id(),
            "sourceRepo": source.display(),
            "draft": args.draft,
            "audience": crate::audience::json(audience),
            "draftTransitionId": created.draft_transition,
            "resumed": created.resumed,
            "url": link,
            "codeOwners": owner_plan.as_ref().map(|p| json!({
                "file": p.file,
                "requested": requested,
                "skipped": p.requests.skipped,
            })),
            "cost": cost_json(spent, price),
        }),
        || {
            let how = if created.resumed {
                " (finished an interrupted create; not paid twice)"
            } else {
                ""
            };
            println!(
                "✓ opened {}{}PR #{} in {}{how} · {}",
                if args.draft { "draft " } else { "" },
                crate::audience::prefix(handle, audience),
                created.number,
                handle.display(),
                cost_line(spent, price)
            );
            crate::common::print_link(link.as_deref());
            let ok = requested.iter().filter(|r| r["requested"] == true).count();
            if ok > 0 {
                println!(
                    "✓ asked {ok} code owner{} for review",
                    if ok == 1 { "" } else { "s" }
                );
            }
        },
    );
    Ok(())
}

/// When `repo` is a fork, point it at the fork's parent and return the fork; `None` (`repo`
/// unchanged) when it is not one, or its parent is gone (a note then ends with `gone`).
pub(crate) async fn into_fork_parent(
    client: &forge_core::platform::PlatformClient,
    repo: &mut Repo,
    gone: &str,
) -> Result<Option<Repo>> {
    let Some(parent_id) = forge_core::resolve::fork_parent(client, repo)
        .await
        .context("reading whether this clone's repository is a fork")?
    else {
        return Ok(None);
    };
    let parent = match forge_core::resolve::resolve_id(client, &parent_id).await {
        Ok(p) => p,
        Err(forge_core::Error::NotFound) => {
            eprintln!(
                "note: {} is a fork of {parent_id}, which no longer exists; {gone}",
                repo.display()
            );
            return Ok(None);
        }
        Err(e) => return Err(e).context("resolving the fork's parent"),
    };
    Ok(Some(std::mem::replace(repo, parent)))
}

/// The PR's source repository, branch and head commit. The branch is `--head` (else the
/// current branch); the source is the first of `candidates` holding it; the head is
/// `--head-oid`, else where the branch points there now, so the PR names a commit reviewers
/// can fetch.
async fn resolve_head(
    args: &crate::PrCreateArgs,
    cwd: &Path,
    svc: &forge_core::repo::RepoService<'_>,
    candidates: Vec<Repo>,
    members: Option<(&Repo, &forge_core::repo::MembersRefs)>,
) -> Result<PrHead> {
    let head_ref =
        match (&args.head, git::current_branch(cwd)) {
            (Some(h), _) => git::full_ref(h),
            (None, Some(b)) => git::full_ref(&b),
            (None, None) => return Err(crate::errors::usage(
                "no --head given and not on a branch: pass --head <branch> (in the source repo)",
            )),
        };
    let mut found = None;
    // a members-only branch of the target, which only a member sees (it never lives in a fork)
    if let Some((target, fold)) = members {
        if let Some(tip) = fold
            .get(&head_ref)
            .filter(|r| r.members_only)
            .and_then(|r| forge_core::rules::tip_of(&r.state))
        {
            found = Some((target.clone(), member_ref_states(fold), tip));
        }
    }
    for repo in &candidates {
        if found.is_some() {
            break;
        }
        let refs = svc.read_refs(repo).await?;
        if let Some(tip) = refs
            .iter()
            .find(|(n, _)| *n == head_ref)
            .and_then(|(_, st)| forge_core::rules::tip_of(st))
        {
            found = Some((repo.clone(), refs, tip));
            break;
        }
    }
    let Some((source, source_refs, remote_tip)) = found else {
        let first = &candidates[0];
        return Err(UserError::new(
            codes::NOT_FOUND,
            format!(
                "pull request not created: {head_ref} is not in {}",
                candidates
                    .iter()
                    .map(Repo::display)
                    .collect::<Vec<_>>()
                    .join(" or ")
            ),
        )
        .cause("the PR must name a commit reviewers can fetch from the source repository")
        .fix(format!(
            "push it first: `git push {} {head_ref}`",
            first.remote_url()
        ))
        .into());
    };
    let head_oid = match &args.head_oid {
        Some(o) => o.to_ascii_lowercase(),
        None => remote_tip.clone(),
    };
    if !git::is_oid(&head_oid) {
        return Err(crate::errors::usage(
            "--head-oid must be a full hex commit id",
        ));
    }
    if !head_oid.eq_ignore_ascii_case(&remote_tip) {
        eprintln!(
            "warning: {head_ref} in {} is at {}, not {head_oid}; the PR names {head_oid}",
            source.display(),
            short(&remote_tip)
        );
    }
    Ok(PrHead {
        source,
        source_refs,
        ref_name: head_ref,
        oid: head_oid,
    })
}

/// Every ref a member reads, public and members-only, as `read_refs` lists them.
fn member_ref_states(fold: &forge_core::repo::MembersRefs) -> Vec<(String, RefState)> {
    fold.refs
        .iter()
        .map(|r| (r.name.clone(), r.state.clone()))
        .collect()
}

/// Where a new PR's head lives ([`resolve_head`]).
struct PrHead {
    /// The repository holding the branch.
    source: Repo,
    /// Every ref of `source`, as read to find the branch (reused to check the base when the
    /// source is the target).
    source_refs: Vec<(String, RefState)>,
    /// The branch, `refs/heads/<name>`.
    ref_name: String,
    /// The commit the PR names (hex).
    oid: String,
}

/// The refusal of a PR from a branch into itself (`dg pr create` on the default branch): it
/// would change nothing, and cannot be deleted.
fn from_its_own_base(head_ref: &str, repo: &Repo) -> UserError {
    let branch = safe(short_branch_name(head_ref));
    let public = repo.visibility == forge_core::rules::v2::Visibility::Public;
    let mut e = UserError::new(
        codes::USAGE,
        format!("pull request not created: {branch} is the branch it would go into"),
    )
    .cause(format!(
        "a pull request goes from one branch of {}{} into another",
        repo.display(),
        if public { " (or of a fork)" } else { "" }
    ))
    .fix("put your commits on a branch and push it: `git switch -c <branch>`, `git push -u origin <branch>`, then `dg pr create`");
    if public {
        e = e.fix("not a writer there? run `dg repo fork` in this clone, and push the branch to `fork` instead of `origin`");
    }
    e.fix("or name the branches: `--head <branch>`, `--base <branch>`")
        .note("nothing was written")
}

/// Refuse a PR base that is not a branch of `target` (never pushed, a typo, or deleted): a
/// merge event into it would never count (`pr_base_tips`), and `dg pr merge` would create the
/// branch (D-501). `refs` are the target's refs as `read_refs` returns them.
pub(crate) fn require_base_branch(
    target: &Repo,
    base: &str,
    refs: &[(String, RefState)],
    headline: &str,
) -> Result<()> {
    git::require_branch_ref(base)?;
    let mut live = refs
        .iter()
        .filter(|(_, st)| !matches!(st, RefState::Unborn))
        .map(|(n, _)| n.as_str());
    if live.clone().any(|n| n == base) {
        return Ok(());
    }
    let mut branches: Vec<&str> = live
        .by_ref()
        .filter_map(|n| n.strip_prefix("refs/heads/"))
        .collect();
    branches.sort_unstable();
    let known = if branches.is_empty() {
        "it has no branches yet".to_string()
    } else {
        format!("its branches: {}", safe(&branches.join(", ")))
    };
    Err(UserError::new(
        codes::NOT_FOUND,
        format!(
            "{headline}: {} is not a branch of {}",
            safe(base),
            target.display()
        ),
    )
    .cause(format!(
        "a PR merges into an existing branch, and a merge into a branch created later never counts ({known})"
    ))
    .fix("pass --base <branch> naming one of them, or push the base branch first")
    .note("nothing was written")
    .into())
}

/// How many of the target's newest PRs a private repository's duplicate check reads (its
/// patches are sealed, so the branch index cannot find them).
const DUPLICATE_SCAN: u32 = 100;

/// At most this many of your PRs from the branch are read in full by the duplicate check.
const DUPLICATE_READS: usize = 20;

/// Refuse a PR when you already have an open one from the same head branch into the same base
/// (E603), as GitHub does: PRs cannot be deleted, so a duplicate is paid for and stays
/// (QW-036). Only your own PRs count, so nobody can block your branch by opening a PR from it
/// first. A public source is found through the `sourceRef` index, whatever the PR's age; a
/// private repository's newest [`DUPLICATE_SCAN`] PRs are read instead. A PR that cannot be
/// read is skipped: the check is advisory, like the role pre-checks.
async fn refuse_duplicate(
    s: &Session,
    target: &Repo,
    source: &Repo,
    head_ref: &str,
    base: &str,
    draft: bool,
) -> Result<()> {
    let collab = s.collab();
    let me = s.identity.id();
    let open: Vec<PatchView> = if target.visibility == forge_core::rules::v2::Visibility::Public
        && source.visibility == forge_core::rules::v2::Visibility::Public
    {
        let mine: Vec<Patch> = collab
            .patches_from_branch(target.forge(), source.id(), head_ref)
            .await?
            .into_iter()
            .filter(|p| p.repo_id == target.id() && p.author == me)
            .take(DUPLICATE_READS)
            .collect();
        let mut views = Vec::new();
        for p in mine {
            // The index saw the raw document; the reader rule (§5) is per repo.
            let read = async {
                match collab.patch(target, p.number).await? {
                    Some(p) => collab.patch_view(target, p).await.map(Some),
                    None => Ok(None),
                }
            };
            match read.await {
                Ok(Some(v)) => views.push(v),
                Ok(None) => {}
                Err(e) => {
                    tracing::warn!(pr = p.number, error = %e, "duplicate check: skipping a pull request that cannot be read");
                }
            }
        }
        views
    } else {
        collab
            .list_patch_views(target, DUPLICATE_SCAN)
            .await?
            .rows
            .into_iter()
            .map(|(v, _)| v)
            .filter(|v| v.patch.author == me)
            .collect()
    };
    let Some(existing) = open
        .iter()
        .find(|v| same_head_and_base(v, source.id(), head_ref, base))
    else {
        return Ok(());
    };
    let n = existing.patch.number;
    let repo = target.display();
    let u = UserError::new(
        codes::ALREADY_EXISTS,
        format!(
            "pull request not created: your #{n} is already open for {} → {}",
            safe(head_ref.trim_start_matches("refs/heads/")),
            safe(base.trim_start_matches("refs/heads/"))
        ),
    )
    .cause(format!(
        "you have an open pull request from this branch into the same base of {repo}; a second one could not be deleted"
    ))
    .fix(format!(
        "push to the branch to update #{n} (`dg pr sync {repo} {n}` moves its head if the push did not)"
    ));
    let u = if draft && !existing.state.draft {
        u.fix(format!("`dg pr draft {repo} {n}` makes it a draft"))
    } else {
        u.fix(format!("`dg pr view {repo} {n}` shows it"))
    };
    Err(u
        .note("checked before anything was signed; nothing was written or paid")
        .into())
}

/// Whether `v` is an open PR from `head_ref` in `source_id` into `base` (after retargets).
fn same_head_and_base(v: &PatchView, source_id: &str, head_ref: &str, base: &str) -> bool {
    v.state.open
        && v.patch.source_repo_id == source_id
        && v.patch.source_ref_name.as_deref() == Some(head_ref)
        && git::full_ref(&v.merge_base.ref_name) == base
}

// ---------------------------------------------------------------------------
// list / view
// ---------------------------------------------------------------------------

fn ref_matches(actual: &str, want: &str) -> bool {
    short_branch_name(actual) == short_branch_name(want)
}

fn pr_row_matches_filters(
    args: &crate::PrListArgs,
    author: Option<&str>,
    assignee: Option<&Option<String>>,
    row: &PrRow,
) -> bool {
    if !args.audience.is_none_or(|a| a.matches(row.audience())) {
        return false;
    }
    match row {
        PrRow::Pr((v, _)) => {
            author.is_none_or(|a| v.patch.author == a)
                && args.labels.iter().all(|l| v.state.labels.contains(l))
                && match assignee {
                    None => true,
                    Some(None) => v.state.assignees.is_empty(),
                    Some(Some(a)) => v.state.assignees.contains(a),
                }
                && args
                    .base
                    .as_deref()
                    .is_none_or(|b| ref_matches(&v.merge_base.ref_name, b))
                && args.head.as_deref().is_none_or(|h| {
                    v.patch
                        .source_ref_name
                        .as_deref()
                        .is_some_and(|s| ref_matches(s, h))
                })
                && args.draft.is_none_or(|want| v.state.draft == want)
        }
        PrRow::Sealed(x) => {
            args.labels.is_empty()
                && assignee.is_none()
                && args.base.is_none()
                && args.head.is_none()
                && args.draft.is_none()
                && author.is_none_or(|a| x.placeholder.author == a)
        }
    }
}

/// How many 100-row pages `dg pr list` walks at most (matching `forge_core::collab::boards`).
const PR_LIST_PAGES: usize = forge_core::collab::boards::PR_PAGES;

/// The result of walking `list_patch_views_before` pages for `dg pr list`.
struct CollectedPrs {
    /// Matching rows after non-state and state filters, sorted by `args.sort`.
    rows: Vec<PrRow>,
    /// Unique PRs read (readable rows plus public sealed placeholders).
    read: usize,
    /// Unreadable or malformed rows left out (includes unreadable private rows on private repos).
    hidden: usize,
    /// Rows matching all non-state filters that `--state` excluded.
    others: usize,
    /// Stopped walking early because `--sort newest` already filled the requested page.
    stopped_early: bool,
    /// Reached `max_pages` (or an unadvancing full page) while older PRs still existed.
    hit_cap: bool,
}

/// Walk newest-first PR pages (`list_patch_views_before`) until the repository is exhausted,
/// `max_pages` is reached, or (`--sort newest`) enough matching rows exist to fill `page * limit`.
async fn collect_pr_pages<F, Fut>(
    args: &crate::PrListArgs,
    author: Option<&str>,
    assignee: Option<&Option<String>>,
    is_public: bool,
    max_pages: usize,
    mut fetch_page: F,
) -> Result<CollectedPrs>
where
    F: FnMut(Option<u64>) -> Fut,
    Fut: std::future::Future<
        Output = Result<(
            forge_core::collab::v2::Listed<(PatchView, forge_core::rules::v2::Approvals)>,
            Vec<forge_core::collab::v2::SealedTarget>,
        )>,
    >,
{
    let per = if args.limit == 0 {
        100
    } else {
        args.limit as usize
    };
    let need = (args.page as usize).saturating_mul(per);
    let mut seen = std::collections::HashSet::new();
    let mut before: Option<u64> = None;
    let mut rows: Vec<PrRow> = Vec::new();
    let mut read = 0usize;
    let mut hidden = 0usize;
    let mut others = 0usize;
    let mut stopped_early = false;
    let mut hit_cap = false;

    for page_idx in 0..max_pages {
        let (listed, sealed) = fetch_page(before).await?;
        let oldest = listed
            .rows
            .iter()
            .map(|(v, _)| v.patch.created_at)
            .chain(listed.members_only.iter().map(|m| m.created_at))
            .min();
        hidden += listed.hidden.saturating_sub(listed.members_only.len());
        let mut added = 0usize;
        let mut consider = |row: PrRow| {
            read += 1;
            if pr_row_matches_filters(args, author, assignee, &row) {
                let (open, merged) = row.open_merged();
                if args.state.matches(open, merged) {
                    rows.push(row);
                } else {
                    others += 1;
                }
            }
        };

        for (v, a) in listed.rows {
            if seen.insert(v.patch.document_id.clone()) {
                added += 1;
                consider(PrRow::Pr((v, a)));
            }
        }
        for x in sealed {
            if seen.insert(x.placeholder.document_id.clone()) {
                added += 1;
                if is_public {
                    consider(PrRow::Sealed(x));
                } else {
                    hidden += 1;
                }
            }
        }

        if !listed.more {
            break;
        }
        if args.sort == crate::PrSortArg::Newest && rows.len() >= need {
            stopped_early = true;
            break;
        }
        if oldest.is_none() || (added == 0 && before == oldest) || page_idx + 1 == max_pages {
            hit_cap = true;
            break;
        }
        before = oldest;
    }

    match args.sort {
        crate::PrSortArg::Newest => rows.sort_by_key(|r| std::cmp::Reverse(r.number())),
        crate::PrSortArg::Oldest => rows.sort_by_key(PrRow::number),
    }

    Ok(CollectedPrs {
        rows,
        read,
        hidden,
        others,
        stopped_early,
        hit_cap,
    })
}

fn empty_prs_line(
    args: &crate::PrListArgs,
    total_matched: usize,
    per: usize,
    read: usize,
    hit_cap: bool,
) -> String {
    if total_matched > 0 && args.page > 1 {
        let pages = total_matched.div_ceil(per).max(1);
        let qualifier = if hit_cap {
            format!(" (among the newest {read} searched)")
        } else {
            String::new()
        };
        return format!(
            "page {} is past the last page ({pages}) of {}{qualifier}",
            args.page,
            crate::fmt::plural(total_matched, "pull request")
        );
    }
    let filtered = args.author.is_some()
        || !args.labels.is_empty()
        || args.assignee.is_some()
        || args.base.is_some()
        || args.head.is_some()
        || args.draft.is_some()
        || args.audience.is_some();
    let among = if hit_cap {
        format!(" among the newest {read}")
    } else {
        String::new()
    };
    format!(
        "{}{}{among}",
        args.state.empty("pull requests"),
        if filtered { " match the filters" } else { "" }
    )
}

fn more_prs_note(
    page: u32,
    per: usize,
    read: usize,
    has_more_pages: bool,
    stopped_early: bool,
    hit_cap: bool,
) -> Option<String> {
    let next = page + 1;
    if has_more_pages {
        if per < 100 {
            Some(format!(
                "(more pull requests exist: pass --page {next} or raise --limit, up to 100)"
            ))
        } else {
            Some(format!("(more pull requests exist: pass --page {next})"))
        }
    } else if stopped_early {
        if per < 100 {
            Some(format!(
                "(the newest pull requests only; older ones exist: pass --page {next} or raise --limit, up to 100)"
            ))
        } else {
            Some(format!(
                "(the newest pull requests only; older ones exist: pass --page {next})"
            ))
        }
    } else if hit_cap {
        Some(format!(
            "(stopped after searching the newest {read} pull requests; older ones exist)"
        ))
    } else {
        None
    }
}

#[allow(clippy::too_many_lines)] // the reads, then the JSON and the human list
async fn list(ctx: &Ctx, args: &crate::PrListArgs) -> Result<()> {
    if args.limit > 100 {
        return Err(crate::errors::usage(
            "--limit is 1-100 (or 0 for 100; use --page for more)",
        ));
    }
    if args.page == 0 {
        return Err(crate::errors::usage("--page starts at 1"));
    }
    let repo = args.repo.as_str();
    let state = args.state;
    let include_hidden = args.include_hidden;
    let s = Reader::open_discussion(ctx, repo).await?;
    let author = match &args.author {
        Some(a) => Some(crate::meta::identity_arg(&s.client, || s.me(ctx), a).await?),
        None => None,
    };
    let assignee = match args.assignee.as_deref() {
        Some("none") => Some(None),
        Some(a) => Some(Some(
            crate::meta::identity_arg(&s.client, || s.me(ctx), a).await?,
        )),
        None => None,
    };
    let handle = &s.repo;
    let collab = s.collab();
    // A public repo's members-only PRs this reader cannot open are rows of their own ("#4 ·
    // members-only pull request by @alice · open", DESIGN D14), filtered and moderated like
    // the others; malformed ones are counted.
    let is_public = handle.visibility == forge_core::rules::v2::Visibility::Public;
    // A fixed number of requests per 100-row page (D-500); stops after 1 page on repos with
    // <= 100 PRs or when `--sort newest` already filled the requested page.
    let collab_ref = &collab;
    let reader_ref = &s;
    let collected = collect_pr_pages(
        args,
        author.as_deref(),
        assignee.as_ref(),
        is_public,
        PR_LIST_PAGES,
        |before| async move {
            let (listed, sealed) = collab_ref
                .list_patch_views_before(handle, 0, before)
                .await?;
            let sealed = if is_public {
                sealed
                    .into_iter()
                    .map(|mut x| {
                        x.placeholder = reader_ref
                            .placeholders(vec![x.placeholder])
                            .pop()
                            .expect("one in, one out");
                        x
                    })
                    .collect()
            } else {
                sealed
            };
            Ok((listed, sealed))
        },
    )
    .await?;
    let CollectedPrs {
        rows,
        read,
        hidden,
        others,
        stopped_early,
        hit_cap,
    } = collected;
    let total_matched = rows.len();
    let per = if args.limit == 0 {
        100
    } else {
        args.limit as usize
    };
    let start = (args.page as usize - 1).saturating_mul(per);
    let has_more_pages = start.saturating_add(per) < total_matched;
    let rows: Vec<PrRow> = rows.into_iter().skip(start).take(per).collect();
    let more = has_more_pages || stopped_early || hit_cap;
    // RC2 MOD: the PRs a maintainer hid, from the events already read (the feed).
    let threads: Vec<(forge_core::collab::v2::Target, &[forge_core::rules::Event])> =
        rows.iter().map(|r| (r.target(), r.events())).collect();
    let hides = collab.hidden_threads(handle, &threads).await;
    let (rows, omitted) = crate::fmt::split_hidden(rows, &hides, PrRow::id, include_hidden);
    let (total_sealed, total_letters) =
        crate::audience::count_sealed(rows.iter().filter_map(|(r, _)| match r {
            PrRow::Sealed(x) => Some(&x.placeholder),
            PrRow::Pr(_) => None,
        }));
    let names = if ctx.json {
        std::collections::BTreeMap::new()
    } else {
        let moderators = rows.iter().filter_map(|(_, h)| h.map(|h| h.by.as_str()));
        let authors = rows.iter().filter_map(|(r, _)| match r {
            PrRow::Sealed(x) => Some(x.placeholder.author.as_str()),
            PrRow::Pr(_) => None,
        });
        s.client.dpns_first_names(moderators.chain(authors)).await
    };
    let who = |id: &str| crate::fmt::with_name(id, &names);
    let json_rows: Vec<_> = rows
        .iter()
        .map(|(r, h)| {
            let row = match r {
                PrRow::Pr((v, a)) => json!({
                    "number": v.patch.number,
                    "title": v.patch.title,
                    "author": v.patch.author,
                    "state": state_field(v),
                    "baseRef": v.patch.base_ref_name,
                    "baseRefName": v.merge_base.ref_name,
                    "baseTip": v.base_tip,
                    "retargetedTo": v.merge_base.retargeted.then_some(&v.merge_base.ref_name),
                    "headOid": v.head,
                    "repoId": v.patch.repo_id,
                    "sourceRepoId": v.patch.source_repo_id,
                    "sourceRefName": v.patch.source_ref_name,
                    "draft": v.state.draft,
                    "approvals": a.approvers.len(),
                    "changesRequested": a.changes_requested.len(),
                    "audience": crate::audience::json(v.patch.audience),
                    "readable": true,
                }),
                PrRow::Sealed(x) => json!({
                    "number": x.placeholder.number,
                    "title": null,
                    "author": x.placeholder.author,
                    "state": crate::audience::state_word(
                        forge_core::collab::v2::TargetKind::Patch,
                        &x.log
                    ),
                    "audience": crate::audience::json(x.placeholder.audience),
                    "readable": false,
                    "why": crate::audience::why_word(x.placeholder.why),
                }),
            };
            crate::fmt::with_hidden_by(row, *h)
        })
        .collect();
    ctx.emit(
        json!({
            "count": rows.len(),
            "membersOnly": total_sealed,
            "toSpecificPeople": total_letters,
            "prs": json_rows,
            "hidden": hidden,
            "hiddenOmitted": omitted,
            "truncated": more,
            "otherStates": others,
        }),
        || {
            if rows.is_empty() && omitted == 0 {
                println!(
                    "{}",
                    empty_prs_line(args, total_matched, per, read, hit_cap)
                );
                if let (true, true, Some(other)) = (total_matched == 0, others > 0, state.others())
                {
                    println!(
                        "({others} {other}: `--state all` lists {})",
                        if others == 1 { "it" } else { "them" }
                    );
                }
            }
            for (r, h) in &rows {
                let hid = h
                    .map(|h| crate::fmt::hidden_row_mark(h, &who))
                    .unwrap_or_default();
                match r {
                    PrRow::Pr((v, a)) => {
                        let mark = crate::audience::suffix_of(
                            handle,
                            v.patch.audience,
                            v.patch.while_private,
                        );
                        println!("{}{mark}", pr_line(v, a, &hid));
                    }
                    PrRow::Sealed(x) => println!(
                        "#{:<4} {:<6} · {} by {}{}",
                        x.placeholder.number.unwrap_or_default(),
                        crate::audience::state_word(
                            forge_core::collab::v2::TargetKind::Patch,
                            &x.log
                        ),
                        crate::audience::sealed_noun(&x.placeholder, "pull request"),
                        crate::audience::at_name(&x.placeholder.author, &names),
                        safe(&hid)
                    ),
                }
            }
            if let Some(line) = crate::audience::sealed_rows_line(
                "Pull requests",
                rows.len(),
                (total_sealed, total_letters),
                handle,
            ) {
                println!("{line}");
            }
            if let Some(note) = crate::fmt::hidden_rows_note(omitted) {
                println!("{note}");
            }
            if hidden > 0 {
                println!("{}", crate::fmt::hidden_note(handle, hidden));
            }
            if let Some(note) =
                more_prs_note(args.page, per, read, has_more_pages, stopped_early, hit_cap)
            {
                println!("{note}");
            }
        },
    );
    Ok(())
}

/// One row of `dg pr list`: a PR, or a members-only one this reader cannot open.
#[allow(clippy::large_enum_variant)] // a page of at most 100, built once
enum PrRow {
    Pr((PatchView, forge_core::rules::v2::Approvals)),
    Sealed(forge_core::collab::v2::SealedTarget),
}

impl PrRow {
    /// Who it is for.
    fn audience(&self) -> forge_core::rules::v2::Audience {
        match self {
            PrRow::Pr((v, _)) => v.patch.audience,
            PrRow::Sealed(x) => x.placeholder.audience,
        }
    }

    fn id(&self) -> &str {
        match self {
            PrRow::Pr((v, _)) => &v.patch.document_id,
            PrRow::Sealed(x) => &x.placeholder.document_id,
        }
    }

    fn number(&self) -> u32 {
        match self {
            PrRow::Pr((v, _)) => v.patch.number,
            PrRow::Sealed(x) => x.placeholder.number.unwrap_or_default(),
        }
    }

    /// Open, and merged: a members-only PR's from its transitions (public).
    fn open_merged(&self) -> (bool, bool) {
        match self {
            PrRow::Pr((v, _)) => (v.state.open, v.state.merged),
            PrRow::Sealed(x) => {
                let st = forge_core::rules::v2::status_of_code(x.log.state_code());
                (st.open, st.merged)
            }
        }
    }

    fn events(&self) -> &[forge_core::rules::Event] {
        match self {
            PrRow::Pr((v, _)) => &v.log.events,
            PrRow::Sealed(x) => &x.log.events,
        }
    }

    fn target(&self) -> forge_core::collab::v2::Target {
        match self {
            PrRow::Pr((v, _)) => v.patch.target(),
            PrRow::Sealed(x) => forge_core::collab::v2::Target {
                kind: TargetKind::Patch,
                id: x.placeholder.document_id.clone(),
                number: x.placeholder.number.unwrap_or_default(),
                author: x.placeholder.author.clone(),
            },
        }
    }
}

/// One `dg pr list` row: number, state, title, head, approvals and change requests, and `hid`,
/// a hidden PR's mark (`--include-hidden`).
fn pr_line(v: &PatchView, a: &forge_core::rules::v2::Approvals, hid: &str) -> String {
    let count = |mark: &str, n: usize| {
        if n == 0 {
            String::new()
        } else {
            format!("  {mark}{n}")
        }
    };
    let extra = count("✓", a.approvers.len()) + &count("✗", a.changes_requested.len());
    format!(
        "#{:<4} {:<6} {}  ({}){extra}{}",
        v.patch.number,
        state_label(v),
        safe(&v.patch.title),
        // the commit itself for a member, behind a members-only PR's blind when it is known
        short(&Collab::real_head_of(v, None)),
        safe(hid)
    )
}

/// A PR's reviews for `dg pr view --json`: stale when not on the current head, dismissed when
/// a `reviewDismiss` names it, with how many of its announced comments have landed.
fn reviews_json(
    repo: &forge_core::scope::RepoRef,
    reviews: &[forge_core::collab::v2::Review],
    comments: &[forge_core::collab::v2::Comment],
    head: &str,
    dismissed: &std::collections::BTreeMap<String, String>,
    incomplete: &std::collections::BTreeMap<String, String>,
    made_public: &std::collections::BTreeMap<String, String>,
) -> Vec<serde_json::Value> {
    let flat: Vec<forge_core::rules::v2::ReviewComment> = comments
        .iter()
        .map(|c| forge_core::rules::v2::ReviewComment {
            id: c.document_id.clone(),
            owner: c.author.clone(),
            review_id: c.review_id.clone(),
            created_at: c.created_at,
        })
        .collect();
    reviews
        .iter()
        .map(|r| {
            let group = forge_core::rules::v2::group_review_comments(
                &r.document_id,
                &r.reviewer,
                r.comment_count,
                &flat,
            );
            json!({
                "id": r.document_id,
                "reviewer": r.reviewer,
                "verdict": r.verdict.code(),
                "verdictLabel": r.verdict.label(),
                "commitOid": r.commit_oid,
                "stale": r.commit_oid != head,
                "dismissed": dismissed.contains_key(&r.document_id),
                "dismissReason": dismissed.get(&r.document_id),
                "commentCount": r.comment_count,
                "commentsLanded": group.landed,
                "commentIds": group.comments,
                "body": r.body,
                "bodyIncomplete": incomplete.get(&r.document_id),
                "createdAt": r.created_at,
                "audience": crate::audience::json(r.audience),
                "writtenWhilePrivate": crate::audience::written_while_private(repo, r.while_private),
                "readableByEveryone": crate::audience::readable_by_everyone(repo, r.while_private),
                "letter": r.letter.as_ref().map(crate::audience::letter_json),
                // a members-only review this reader cannot open: its verdict counts (D15)
                "readable": !r.members_only,
                // the public comment its author attached to make its text public (DESIGN §4.6)
                "textMadePublic": made_public.get(&r.document_id),
            })
        })
        .collect()
}

/// A PR's comments for `dg pr view --json`: thread, review and anchor (`anchor_of`: null for
/// a general or malformed-anchor comment), and why only the first part of a long body was read
/// (`incomplete`, by id).
fn comments_json(
    repo: &forge_core::scope::RepoRef,
    comments: &[forge_core::collab::v2::Comment],
    incomplete: &std::collections::BTreeMap<String, String>,
) -> Vec<serde_json::Value> {
    comments
        .iter()
        .map(|c| {
            json!({
                "id": c.document_id,
                "author": c.author,
                "body": c.body,
                "bodyIncomplete": incomplete.get(&c.document_id),
                "replyTo": c.reply_to,
                "reviewId": c.review_id,
                "anchor": forge_core::rules::v2::anchor_of(&c.anchor),
                "createdAt": c.created_at,
                "audience": crate::audience::json(c.audience),
                "writtenWhilePrivate": crate::audience::written_while_private(repo, c.while_private),
                "readableByEveryone": crate::audience::readable_by_everyone(repo, c.while_private),
                "letter": c.letter.as_ref().map(crate::audience::letter_json),
            })
        })
        .collect()
}

/// `dg pr view`: the PR's state, reviewers, approvals, reviews and (with `--comments`, or
/// always in `--json`) its conversations. Works signed out for a public repo; with an identity
/// it adds "new commits since your review", and opens a private repo's sealed documents.
#[allow(clippy::too_many_lines)]
async fn view(
    ctx: &Ctx,
    repo: &str,
    number: u64,
    show_comments: bool,
    show_hidden: bool,
) -> Result<()> {
    // A public PR is read without opening any key (a sealed one would ask for its
    // passphrase); a private repo's sealed documents open with the identity's keys. The
    // viewer ("new commits since your review") is named when the key source says who it is.
    let s = Reader::open_discussion(ctx, repo).await?;
    let (client, handle, collab) = (&s.client, &s.repo, s.collab());
    let num = number_arg(number)?;
    // A members-only PR this reader cannot open is its row, exit 0 (its number is public).
    match collab.target_read(handle, TargetKind::Patch, num).await? {
        None => return Err(not_found(repo, number)),
        Some(TargetRead::MembersOnly(sealed)) => {
            return crate::audience::target_view(ctx, &s, TargetKind::Patch, num, &sealed).await
        }
        Some(TargetRead::Readable(_)) => {}
    }
    let p = patch(&collab, handle, repo, number).await?;
    let mut v = collab.patch_view(handle, p).await?;
    // a members-only PR from a members-only branch: the real commit behind its blinded head,
    // for members (git uses it; every fold keeps the blind)
    let real_head = if v.patch.from_members_only_branch() {
        Some(collab.real_head(handle, &v).await)
    } else {
        None
    };
    let oracle = collab.member_oracle(handle).await?;
    let doc_id = v.patch.document_id.clone();
    // Every review that counts, a members-only one this reader cannot open included (its
    // verdict counts for everyone, DESIGN D15); the members-only ones that neither open nor
    // count, and the members-only comments this reader cannot open, as placeholders.
    let (mut reviews, uncounted_reviews, malformed_reviews) =
        collab.reviews_read(handle, &doc_id).await?;
    let approvals = approvals_over(&reviews, &v, &oracle);
    let (mut comments, members_only, malformed_comments) =
        collab.comments_read(handle, &doc_id).await?;
    let (members_only, uncounted_reviews) = (
        s.placeholders(members_only),
        s.placeholders(uncounted_reviews),
    );
    let hidden_comments = malformed_comments + members_only.len();
    let hidden_reviews = malformed_reviews + uncounted_reviews.len();
    let (placeholders, _) = crate::audience::shown(handle, &members_only);
    let pr_audience = v.patch.audience;
    let pr_era = v.patch.while_private;
    // Long bodies (forge-v2.md §6.3): each field's full text, fetched and checked; a text whose
    // rest cannot be read keeps its first part and says why: in `bodyIncomplete` (the
    // description's, and by id each comment's and review's), and in a line under it when printed.
    let mut why = crate::long_body::read_in_place(
        &collab,
        handle,
        std::iter::once((&mut v.patch.body, pr_audience))
            .chain(comments.iter_mut().map(|c| {
                let aud = c.audience;
                (&mut c.body, aud)
            }))
            .chain(reviews.iter_mut().map(|r| {
                let aud = r.audience;
                (&mut r.body, aud)
            }))
            .collect(),
    )
    .await
    .into_iter();
    let body_incomplete = why.next().flatten();
    let incomplete: std::collections::BTreeMap<String, String> = comments
        .iter()
        .map(|c| &c.document_id)
        .chain(reviews.iter().map(|r| &r.document_id))
        .zip(why)
        .filter_map(|(id, w)| w.map(|w| (id.clone(), w)))
        .collect();
    let review_state = v.review_with_threads(&comments);
    // RC2 MOD: what maintainers hid. Collapsed in the human view unless --show-hidden; a hidden
    // review's verdict still counts (only a dismissal stops it), so approvals are unchanged.
    let moderation = collab
        .hidden_items(handle, &v.patch.target(), &v.log, &comments, &reviews)
        .await?;
    // A members-only review whose author made its text public: that text, for everyone (DESIGN
    // §4.6); the comment carrying it is not listed again (unless a maintainer hid it).
    let made_public =
        forge_core::collab::v2::apply_review_texts(&mut reviews, &mut comments, |id| {
            moderation.item(id).is_some()
        });
    let trusted = |who: &str| {
        who == handle.owner_id()
            || oracle.current_role(who) == Some(forge_core::rules::v2::Role::Maintainer)
    };
    let mut conv = threads::threads(&comments, &v.head, &review_state.resolved_threads);
    // A mirrored hunk shows only from a signer who may mirror (the web's trust set: the owner
    // and the current maintainers), as the web shows it.
    threads::drop_untrusted_hunks(&mut conv, trusted);
    // The conversations as printed: a hidden comment's body is its one "hidden by" line, and a
    // long body read only in part has the line saying why under it.
    // members-only comments (and those written while the repository was private), marked beside
    // their author when printed
    let comment_marks: std::collections::BTreeMap<&str, &'static str> = comments
        .iter()
        .filter_map(|c| {
            crate::audience::reading(handle, c.audience, c.while_private)
                .words()
                .map(|w| (c.document_id.as_str(), w))
        })
        .collect();
    // what maintainers made public (DESIGN §4.6): the PR itself, its comments and reviews
    let published = crate::audience::Published::of(
        &collab,
        std::iter::once(v.patch.document_id.as_str())
            .chain(comments.iter().map(|c| c.document_id.as_str()))
            .chain(reviews.iter().map(|r| r.document_id.as_str()))
            .chain(members_only.iter().map(|m| m.document_id.as_str())),
    );
    let audience_of: std::collections::BTreeMap<&str, forge_core::rules::v2::Audience> = comments
        .iter()
        .map(|c| (c.document_id.as_str(), c.audience))
        .collect();
    let letters: std::collections::BTreeMap<&str, &forge_core::collab::v2::LetterInfo> = comments
        .iter()
        .filter_map(|c| c.letter.as_ref().map(|l| (c.document_id.as_str(), l)))
        .chain(
            reviews
                .iter()
                .filter_map(|r| r.letter.as_ref().map(|l| (r.document_id.as_str(), l))),
        )
        .collect();
    let printed_conv = if (show_hidden || moderation.items.is_empty()) && incomplete.is_empty() {
        None
    } else {
        let shown: Vec<_> = comments
            .iter()
            .map(|c| {
                let hidden = (!show_hidden)
                    .then(|| moderation.item(&c.document_id))
                    .flatten();
                match (hidden, incomplete.get(&c.document_id)) {
                    (Some(h), _) => forge_core::collab::v2::Comment {
                        body: crate::fmt::hidden_line(
                            "comment",
                            h,
                            &|id: &str| id.to_string(),
                            false,
                        ),
                        ..c.clone()
                    },
                    (None, Some(why)) => forge_core::collab::v2::Comment {
                        body: format!("{}\n{}", c.body, crate::long_body::partial_line(why)),
                        ..c.clone()
                    },
                    (None, None) => c.clone(),
                }
            })
            .collect();
        let mut printed = threads::threads(&shown, &v.head, &review_state.resolved_threads);
        threads::drop_untrusted_hunks(&mut printed, trusted);
        Some(printed)
    };
    let rows = threads::reviewer_rows(
        &reviews,
        &review_state,
        &approvals,
        &oracle,
        &v.head,
        &v.patch.author,
    );
    let since = s
        .viewer()
        .and_then(|me| threads::since_your_review(&reviews, &review_state, me));
    let policy = collab.policy(handle).await?;
    let policy_status = policy
        .as_ref()
        .map(|p| forge_core::rules::v2::meets_policy(&approvals, &oracle, p));
    // The policy's required checks on the head, as `dg pr merge` and the web merge box judge
    // them (QW2-011: the approvals alone were shown as "met" while a required check failed).
    // `Err`: they could not be read, which the merge treats as not met.
    // Judged on an open PR only, as the web's merge box: a merged or closed PR has no merge
    // to gate (a later run on its head says nothing about how it was merged).
    let judged = v.state.open;
    let checks = match &policy {
        Some(p) if judged => required_checks(&collab, handle, &v, &oracle, p)
            .await
            .map_err(|e| format!("{e:#}")),
        _ => Ok(None),
    };
    let unmet = if let (Some(p), Some(st), true) = (&policy, &policy_status, judged) {
        let mut u = unmet_rules(p, st, checks.as_ref().ok().and_then(Option::as_ref));
        if checks.is_err() {
            u.push("required checks: could not be read".to_string());
        }
        u
    } else {
        Vec::new()
    };
    // Q5-B02: `requireCodeOwners` needs git (CODEOWNERS on the base, the changed files), which
    // view never fetches: it is named as checked at merge, and the policy is never called met.
    let owners_at_merge = judged && policy.as_ref().is_some_and(|p| p.require_code_owners);
    let bypasses = policy_bypasses(&v);
    let dismissed: std::collections::BTreeMap<String, String> = review_state
        .dismissed_reviews
        .iter()
        .map(|d| (d.review_id.clone(), d.reason.clone()))
        .collect();
    let source = if v.patch.source_repo_id == handle.id() {
        handle.display()
    } else {
        forge_core::resolve::resolve_id(client, &v.patch.source_repo_id)
            .await
            .map_or_else(|_| v.patch.source_repo_id.clone(), |r| r.display())
    };

    let reviews_json = reviews_json(
        handle,
        &reviews,
        &comments,
        &v.head,
        &dismissed,
        &incomplete,
        &made_public,
    );
    let unread_comments: Vec<_> = members_only.iter().collect();
    let unread_reviews: Vec<_> = uncounted_reviews.iter().collect();
    let members_notes: Vec<String> =
        crate::audience::hidden_notes(handle, malformed_comments, &unread_comments, "comment")
            .into_iter()
            .chain(crate::audience::hidden_notes(
                handle,
                malformed_reviews,
                &unread_reviews,
                "review",
            ))
            .collect();
    let unresolved = conv.threads.iter().filter(|t| !t.resolved).count();
    // Merge integrity: whether the recorded merge contains the PR, checked here only when the
    // current repository already holds the commits (`dg pr verify` fetches them).
    let merge_check = verify::checkable_merge(&v).map(|oid| {
        let local = std::env::current_dir()
            .ok()
            .filter(|d| verify::has_merge_objects(d, &v))
            .and_then(|d| verify::merged_content(&d, &v))
            .filter(|c| c.verdict != forge_core::rules::merge_check::MergeVerdict::Unknown);
        (oid, local)
    });
    let standing = json!({
        // Whether the recorded merge contains the PR (`null`: not merged, or the commits are not
        // in the current repository; `dg pr verify` fetches them).
        "mergeContent": merge_check.as_ref().and_then(|(oid, c)| c.as_ref().map(|c| verify::content_json(oid, c))),
        // Each required check's run on the head (the names are `policy.requiredChecks`).
        "requiredCheckRuns": checks.as_ref().ok().cloned().flatten(),
        "requiredCheckRunsError": checks.as_ref().err(),
        // The whole policy (approvals and checks), judged on an open PR only; `approvals` is
        // the count alone (QW4-060: `policyStatus.met` and `policyMet` said different things).
        // `null` too when only the code owner approvals are left: `dg pr merge` checks them.
        "policyMet": policy.as_ref().filter(|_| judged).and_then(|_| policy_met(&unmet, owners_at_merge)),
        "unmetRules": unmet,
        // The policy requires code owner approvals, which `dg pr merge` checks (`checked`:
        // always false here); `null` when it does not, or the PR is not open.
        "codeOwners": owners_at_merge.then(|| json!({ "required": true, "checked": false })),
        "policyBypasses": bypasses.iter().map(|b| json!({
            "id": b.id, "actor": b.actor, "rules": b.value, "mergeOid": b.oid, "createdAt": b.created_at,
            "namesThisMerge": merged_at(&v, b.oid.as_deref().unwrap_or_default()),
        })).collect::<Vec<_>>(),
    });
    let mut out = json!({
            "number": v.patch.number,
            "id": v.patch.document_id,
            "repoId": v.patch.repo_id,
            "title": v.patch.title,
            "body": v.patch.body,
            "bodyIncomplete": body_incomplete,
            "author": v.patch.author,
            "state": state_field(&v),
            "draft": v.state.draft,
            "labels": v.state.labels,
            "assignees": v.state.assignees,
            "retargetedTo": v.merge_base.retargeted.then_some(&v.merge_base.ref_name),
            "baseRef": v.patch.base_ref_name,
            "baseRefName": v.merge_base.ref_name,
            "baseTip": v.base_tip,
            "headOid": v.head,
            "initialHeadOid": v.patch.head_oid,
            "headOnBase": v.head_on_base,
            "headUpdates": review_state.head_updates.iter().map(|h| json!({
                "oid": h.oid, "actor": h.actor, "createdAt": h.created_at, "id": h.id,
            })).collect::<Vec<_>>(),
            "resolvedThreads": review_state.resolved_threads,
            "milestone": review_state.milestone,
            "sourceRepoId": v.patch.source_repo_id,
            "sourceRepo": source,
            "sourceRefName": v.patch.source_ref_name,
            "approvedBy": approvals.approvers,
            "changesRequestedBy": approvals.changes_requested,
            "reviewers": rows,
            "requestedReviewers": review_state.requested_reviewers,
            "dismissedReviews": review_state.dismissed_reviews,
            "sinceYourReview": since,
            // The shape `dg repo policy show --json` prints (QW4-060: raw integers here).
            "policy": policy.as_ref().map(crate::repo_settings::policy_json),
            "approvals": policy_status.as_ref().map(|s| json!({ "have": s.have, "need": s.need, "blockedBy": s.blocked_by })),
            "reviews": reviews_json,
            "threads": conv.threads,
            "generalComments": conv.general,
            "comments": comments_json(handle, &comments, &incomplete),
            "hiddenComments": hidden_comments,
            "hiddenReviews": hidden_reviews,
            "moderation": moderation,
            "hiddenEventValues": v.log.hidden_values,
            "plaintextEventValues": v.log.plaintext_values,
    });
    out["realHeadOid"] = json!(real_head);
    // Who it is for, and the members-only comments this reader cannot open: the ones D14
    // shows, and how many (kept out of the `json!` above: its macro depth is at the limit).
    let audience = json!({
        "createdAt": v.patch.created_at,
        "audience": crate::audience::json(pr_audience),
        "writtenWhilePrivate": crate::audience::written_while_private(handle, pr_era),
        "readableByEveryone": crate::audience::readable_by_everyone(handle, pr_era),
        "readable": true,
        "membersOnlyComments": placeholders.iter().map(|m| crate::audience::placeholder_json(m)).collect::<Vec<_>>(),
        "membersOnlyHidden": members_only.len(),
        "membersOnlyReviewsHidden": uncounted_reviews.len(),
        "madePublic": std::iter::once(v.patch.document_id.as_str()).chain(comments.iter().map(|c| c.document_id.as_str())).chain(reviews.iter().map(|r| r.document_id.as_str())).filter_map(|id| Some((id.to_string(), Some(published.json(id)).filter(|j| !j.is_null())?))).collect::<serde_json::Map<_, _>>(),
        "bundleAlerts": crate::audience::alerts_json(&collab.bundle_alerts()),
    });
    for extra in [standing, audience] {
        if let (Some(o), serde_json::Value::Object(extra)) = (out.as_object_mut(), extra) {
            o.extend(extra);
        }
    }
    // DPNS names for the human view, as `dg issue view` shows them (QW3-070), read together;
    // a failed read shows the bare id.
    let names = if ctx.json {
        std::collections::BTreeMap::default()
    } else {
        let ids = std::iter::once(v.patch.author.as_str())
            .chain(v.state.assignees.iter().map(String::as_str))
            .chain(approvals.approvers.iter().map(String::as_str))
            .chain(approvals.changes_requested.iter().map(String::as_str))
            .chain(rows.iter().map(|r| r.identity.as_str()))
            .chain(reviews.iter().map(|r| r.reviewer.as_str()))
            .chain(placeholders.iter().map(|m| m.author.as_str()))
            .chain(published.people())
            .chain(bypasses.iter().map(|b| b.actor.as_str()))
            // who hid the thread or a review, for its "hidden by" line
            .chain(moderation.thread.iter().map(|h| h.by.as_str()))
            .chain(moderation.items.values().map(|h| h.by.as_str()))
            // the people of the messages to specific people (DESIGN §10: names after posting)
            .chain(
                letters
                    .values()
                    .flat_map(|l| l.recipients.iter().map(String::as_str)),
            );
        client.dpns_first_names(ids).await
    };
    let who = |id: &str| crate::fmt::with_name(id, &names);
    let me = s.viewer().unwrap_or_default();
    let bots = if ctx.json {
        std::collections::BTreeSet::new()
    } else {
        Box::pin(crate::collab::bots_of(client, handle)).await
    };
    let bot_of: std::collections::BTreeMap<&str, &'static str> = comments
        .iter()
        .map(|c| {
            (
                c.document_id.as_str(),
                crate::collab::bot_tag(&bots, &c.author),
            )
        })
        .collect();
    let letter_mark = |id: &str| match letters.get(id) {
        Some(l) => format!(
            " · to {}",
            crate::audience::letter_to(&l.recipients, l.group, Some(me), &names)
        ),
        None if comment_marks.contains_key(id) => format!(" · {}", comment_marks[id]),
        None => {
            let aud = audience_of
                .get(id)
                .copied()
                .unwrap_or(forge_core::rules::v2::Audience::Public);
            published
                .line(id, aud, &who)
                .map_or(String::new(), |l| format!(" · {l}"))
        }
    };
    let mark = |id: &str| {
        format!(
            "{}{}",
            bot_of.get(id).copied().unwrap_or_default(),
            letter_mark(id)
        )
    };
    ctx.emit(
        out,
        || {
            println!(
                "#{} [{}] {}",
                v.patch.number,
                state_label(&v),
                safe(&v.patch.title)
            );
            println!("author: {}", who(&v.patch.author));
            if let Some(line) = crate::audience::reading(handle, pr_audience, pr_era).header(handle) {
                println!("{line}");
            }
            if let Some(line) = published.line(&v.patch.document_id, pr_audience, &who) {
                println!("{line}");
            }
            if let Some(h) = &moderation.thread {
                println!("{}", crate::fmt::hidden_line("this pull request", h, &who, show_hidden));
                if !show_hidden {
                    return;
                }
            }
            println!(
                "{} {} ({}) → {}",
                source,
                safe(v.patch.source_ref_name.as_deref().unwrap_or("(no branch)")),
                // a member reads the commit behind a members-only PR's blinded head
                short(real_head.as_deref().unwrap_or(&v.head)),
                safe(&v.merge_base.ref_name)
            );
            if v.merge_base.ref_name != v.patch.base_ref_name {
                println!("retargeted from {}", safe(&v.patch.base_ref_name));
            }
            match &merge_check {
                Some((oid, Some(c))) => println!("{}", verify::merge_line(oid, c)),
                Some((oid, None)) => println!(
                    "merged as {} (`dg pr verify {repo} {number}` checks that it contains this PR)",
                    short(oid)
                ),
                None => {}
            }
            let labels: Vec<&str> = v.state.labels.iter().map(String::as_str).collect();
            let assignees: Vec<String> = v.state.assignees.iter().map(|a| who(a)).collect();
            let milestone = review_state.milestone.as_deref();
            for line in crate::fmt::triage_lines(&labels, &assignees, milestone) {
                println!("{line}");
            }
            if let Some(m) = &since {
                println!(
                    "! new commits since your review: you reviewed {}, the PR is at {} ({} head update{} since) — re-review with `dg pr review {repo} {number}`",
                    short(&m.reviewed_oid),
                    short(&m.head_oid),
                    m.head_updates,
                    if m.head_updates == 1 { "" } else { "s" }
                );
            }
            if !approvals.approvers.is_empty() {
                let by: Vec<_> = approvals.approvers.iter().map(|a| who(a)).collect();
                println!(
                    "approved by {} on {}: {}",
                    by.len(),
                    short(&v.head),
                    by.join(", ")
                );
            }
            if !approvals.changes_requested.is_empty() {
                let by: Vec<_> = approvals.changes_requested.iter().map(|a| who(a)).collect();
                println!("changes requested by {}", by.join(", "));
            }
            if let (Some(p), Some(st)) = (&policy, &policy_status) {
                let approvals = format!(
                    "{} of {} required approval{}{}",
                    st.have,
                    st.need,
                    if st.need == 1 { "" } else { "s" },
                    if p.approver_role == 1 { " (maintainers)" } else { "" },
                );
                if !judged {
                    println!("policy: {approvals}");
                } else if unmet.is_empty() && !owners_at_merge {
                    println!("policy: met ({approvals})");
                } else if unmet.is_empty() {
                    println!("policy: the other rules are met ({approvals}); {OWNERS_AT_MERGE}");
                } else {
                    // Rule text carries check names reported by members and runners.
                    let owners = if owners_at_merge {
                        format!(". {}", crate::repo_settings::capitalize(OWNERS_AT_MERGE))
                    } else {
                        String::new()
                    };
                    println!("policy: not met: {}{owners}", safe(&unmet.join("; ")));
                }
                if let Some(line) = checks_words(&checks) {
                    println!("required checks: {line}");
                }
            }
            for b in &bypasses {
                let rules = safe(b.value.as_deref().unwrap_or("rules not readable here"));
                let oid = b.oid.as_deref().unwrap_or_default();
                if merged_at(&v, oid) {
                    println!(
                        "! merged by bypassing the branch rules ({rules}), by {} at {}",
                        who(&b.actor),
                        short(oid)
                    );
                } else {
                    // Any member can write the event: one that names no merge of this PR
                    // records a claim, not a merge.
                    println!(
                        "! {} recorded a branch-rules bypass ({rules}) naming {}, which is not this PR's merge",
                        who(&b.actor),
                        short(oid)
                    );
                }
            }
            if !rows.is_empty() {
                println!("\nReviewers");
                for r in &rows {
                    let extra = match (&r.dismiss_reason, r.re_requested, &r.reviewed_oid) {
                        (Some(reason), _, _) if !reason.is_empty() => format!(": {}", safe(reason)),
                        (_, true, _) => " (re-requested)".into(),
                        (_, _, Some(oid)) if r.state == threads::Standing::Stale => {
                            format!(" (reviewed {})", short(oid))
                        }
                        _ => String::new(),
                    };
                    println!("  {}  {}{extra}", who(&r.identity), r.label());
                }
            }
            if !v.patch.body.is_empty() {
                println!("\n{}", safe(&v.patch.body));
            }
            if let Some(why) = &body_incomplete {
                println!("{}", crate::long_body::partial_line(why));
            }
            for r in &reviews {
                let tag = if dismissed.contains_key(&r.document_id) {
                    " (dismissed)".to_string()
                } else if let Some(role) = uncounted_role(&oracle, r) {
                    // A Read or Triage member's verdict (a stale client's): shown, never counted.
                    format!(" ({} access; doesn't count)", role.label())
                } else if r.commit_oid == v.head {
                    String::new()
                } else {
                    " (stale — new commits since)".to_string()
                };
                println!(
                    "\n{} — {} on {}{tag}  [{}]{}",
                    r.verdict.label(),
                    who(&r.reviewer),
                    short(&r.commit_oid),
                    short(&r.document_id),
                    if r.members_only {
                        String::new()
                    } else if r.letter.is_some() {
                        mark(&r.document_id)
                    } else {
                        crate::audience::suffix_of(handle, r.audience, r.while_private)
                    }
                );
                if r.members_only && r.audience == forge_core::rules::v2::Audience::SpecificPeople {
                    println!("  review text for specific people (its verdict counts)");
                } else if r.members_only {
                    // DESIGN §10: "Approved by @bob · review text visible to members"
                    if uncounted_role(&oracle, r).is_some() {
                        println!("  review text visible to members");
                    } else {
                        println!("  review text visible to members (its verdict counts)");
                    }
                }
                if made_public.contains_key(&r.document_id) {
                    println!("  Review text made public by {}", who(&r.reviewer));
                }
                if let Some(line) = published.line(&r.document_id, r.audience, &who) {
                    println!("  {line}");
                }
                if let Some(h) = moderation.item(&r.document_id) {
                    // Still counted: hiding is display only (dismiss to stop it counting).
                    println!(
                        "  {} (its verdict still counts unless dismissed)",
                        crate::fmt::hidden_line("review", h, &who, show_hidden)
                    );
                    if !show_hidden {
                        continue;
                    }
                }
                if !r.body.is_empty() {
                    println!("  {}", safe(&r.body));
                }
                if let Some(why) = incomplete.get(&r.document_id) {
                    println!("  {}", crate::long_body::partial_line(why));
                }
            }
            if show_comments {
                print_conversations(printed_conv.as_ref().unwrap_or(&conv), &mark);
                if !placeholders.is_empty() {
                    println!("\nMembers-only");
                    for m in &placeholders {
                        println!(
                            "  — {} [{}]: [{}]",
                            who(&m.author),
                            short(&m.document_id),
                            crate::audience::sealed_noun(m, "comment")
                        );
                    }
                }
            } else if !comments.is_empty() {
                println!(
                    "\n{} in {} ({unresolved} unresolved) — `--comments` shows them",
                    crate::fmt::plural(comments.len(), "comment"),
                    crate::fmt::plural(conv.threads.len() + conv.general.len(), "thread")
                );
            }
            for note in &members_notes {
                println!("\n{note}");
            }
            for line in crate::audience::alert_lines(&collab.bundle_alerts(), &who) {
                println!("\n{line}");
            }
            if let Some(n) =
                crate::fmt::event_values_note(v.log.hidden_values, v.log.plaintext_values)
            {
                println!("\n{n}");
            }
        },
    );
    Ok(())
}

/// The PR's policy-bypass events (kind 23): the record of each merge that bypassed the branch
/// rules, oldest first.
fn policy_bypasses(v: &PatchView) -> Vec<&forge_core::rules::Event> {
    let mut out: Vec<_> = v
        .log
        .events
        .iter()
        .filter(|e| e.kind == forge_core::rules::EventKind::PolicyBypass)
        .collect();
    out.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
    out
}

/// Whether a merge `transition` of the PR names `oid` (a policy-bypass event is shown as the
/// merge's only when it names that merge).
fn merged_at(v: &PatchView, oid: &str) -> bool {
    !oid.is_empty()
        && v.log.transitions.iter().any(|t| {
            t.kind == forge_core::rules::transition::PR_MERGE
                && t.oid
                    .as_deref()
                    .is_some_and(|o| o.eq_ignore_ascii_case(oid))
        })
}

/// `dg pr view`'s line for the policy's required checks: "build passed, lint failing"; `None`
/// when none are judged.
fn checks_words(
    checks: &std::result::Result<Option<forge_core::rules::v2::ChecksState>, String>,
) -> Option<String> {
    match checks {
        Err(_) => Some("could not be read".to_string()),
        Ok(None) => None,
        Ok(Some(c)) if c.required.is_empty() => Some("none reported on the head".to_string()),
        Ok(Some(c)) => Some(
            c.required
                .iter()
                .map(|r| format!("{} {}", safe(&r.name), check_word(r.state)))
                .collect::<Vec<_>>()
                .join(", "),
        ),
    }
}

/// A required check's state in `dg`'s words ("passed", "failing", "pending", "missing").
fn check_word(state: forge_core::rules::v2::CheckState) -> &'static str {
    use forge_core::rules::v2::CheckState;
    match state {
        CheckState::Passed => "passed",
        CheckState::Failing => "failing",
        CheckState::Pending => "pending",
        CheckState::Missing => "missing",
    }
}

/// The threads under their file and line, then the general comments.
fn print_conversations(conv: &threads::Conversations, mark: &dyn Fn(&str) -> String) {
    // " · members-only", " · to bob and you" for a message to specific people, or who made it
    // public, beside a comment's author, added here (never written into the comment: who wrote it
    // is what the hunk-trust check reads)
    let mut last_path = "";
    for t in &conv.threads {
        if t.anchor.path != last_path {
            println!("\n{}", safe(&t.anchor.path));
            last_path = &t.anchor.path;
        }
        let mut tags = Vec::new();
        if t.outdated {
            tags.push(format!("outdated, on {}", short(&t.anchor.commit_oid)));
        }
        if t.resolved {
            tags.push("resolved".to_string());
        }
        let tags = if tags.is_empty() {
            String::new()
        } else {
            format!(" [{}]", tags.join(", "))
        };
        println!("  ▸ {}{tags}  (thread {})", safe(&t.location), short(&t.id));
        if let Some(h) = &t.diff_hunk {
            for line in safe(h).lines() {
                println!("    │ {line}");
            }
        }
        for c in &t.comments {
            println!("    — {}{} [{}]:", c.author, mark(&c.id), short(&c.id));
            for line in safe(&c.body).lines() {
                println!("      {line}");
            }
            for s in &c.suggestions {
                println!("      suggested change:");
                for line in safe(s).lines() {
                    println!("      + {line}");
                }
            }
        }
    }
    if !conv.general.is_empty() {
        println!("\nConversation");
        for c in &conv.general {
            println!("  — {}{} [{}]:", c.author, mark(&c.id), short(&c.id));
            for line in safe(&c.body).lines() {
                println!("    {line}");
            }
        }
    }
}

// ---------------------------------------------------------------------------
// close / reopen
// ---------------------------------------------------------------------------

async fn set_open(ctx: &Ctx, repo: &str, number: u64, close: bool) -> Result<()> {
    let s = Session::open_for_write(ctx, repo, "state not changed").await?;
    let collab = s.collab();
    let p = patch(&collab, &s.repo, repo, number).await?;
    let verb = if close { "Close" } else { "Reopen" };
    let price = ctx.fiat_price();
    ctx.confirm_or_cancel(&format!(
        "{verb} PR #{number}? (one transition, {})",
        cost_line(crate::quote::TRANSITION, price)
    ))?;
    let action = if close {
        StateAction::Close
    } else {
        StateAction::Reopen
    };
    let target = p.target();
    let (change, spent) = s
        .metered(|| collab.set_state(&s.repo, &target, action, None))
        .await?;
    ctx.emit(
        json!({
            "status": if close { "closed" } else { "reopened" },
            "pr": number,
            "via": change.route,
            "transitionId": change.transition_id,
            "kind": change.kind,
            // a closed draft stays a draft (kind 16/17)
            "draft": forge_core::rules::v2::status_of_code(change.after).draft,
            "cost": cost_json(spent, price),
        }),
        || {
            println!(
                "✓ {} PR #{number} {} · {}",
                if close { "closed" } else { "reopened" },
                transition_route_text(change.route),
                cost_line(spent, price)
            );
        },
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// merge
// ---------------------------------------------------------------------------

/// One reported step of a merge (or of a commit to the PR branch).
pub(crate) struct Steps {
    pub(crate) json: bool,
    pub(crate) done: Vec<serde_json::Value>,
}

impl Steps {
    pub(crate) fn new(json: bool) -> Self {
        Self {
            json,
            done: Vec::new(),
        }
    }

    pub(crate) fn ok(&mut self, step: &str, detail: impl Into<String>) {
        let detail = detail.into();
        if !self.json {
            eprintln!("  ✓ {step:<9} {detail}");
        }
        self.done
            .push(json!({ "step": step, "ok": true, "detail": detail }));
    }
}

/// How the head is brought into the base.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Method {
    /// Fast-forward when the base is behind the head, else a merge commit.
    Merge,
    /// One new commit on the base with the merged tree.
    Squash,
    /// The PR's commits replayed on the base (`git rebase --merge`), then a fast-forward.
    Rebase,
}

impl Method {
    /// `merge` / `squash` (`--json`'s `method`).
    fn as_str(self) -> &'static str {
        match self {
            Method::Merge => "merge",
            Method::Squash => "squash",
            Method::Rebase => "rebase",
        }
    }
}

#[allow(clippy::too_many_lines)]
async fn merge(ctx: &Ctx, a: &crate::PrMergeArgs) -> Result<()> {
    let (repo, number, event_only) = (a.repo.as_str(), a.number, a.event_only);
    let method = if a.squash {
        Method::Squash
    } else if a.rebase {
        Method::Rebase
    } else {
        Method::Merge
    };
    let s = Session::open_for_write(ctx, repo, "merge").await?;
    let (handle, collab) = (&s.repo, s.collab());
    let p = patch(&collab, handle, repo, number).await?;
    let mut view = collab.patch_view(handle, p).await?;
    // The description as readers show it (a long body's full text, forge-v2.md §6.3): the
    // issues it closes and a squash commit's message come from all of it, never its trailer.
    // When only its first part can be read, the merge goes on with that part, and says so.
    let read = collab.read_long_body(handle, &view.patch.body).await;
    if let Some(why) = read.incomplete() {
        eprintln!(
            "warning: only the first part of the description could be read ({why}): the issues \
             it closes and a squash commit's message come from that part only"
        );
    }
    view.patch.body = read.text().to_string();
    if a.record_bypass {
        return record_missing_bypass(ctx, &s, &view, number).await;
    }
    if view.state.merged {
        ctx.emit(
            json!({ "status": "already_merged", "pr": number, "merged": true }),
            || println!("PR #{number} is already merged; nothing to do"),
        );
        return Ok(());
    }
    refuse_unmergeable(&view, number)?;
    refuse_members_merge(&view, handle, number)?;
    refuse_missing_base(&view, number, event_only)?;
    let merge_oid = event_only
        .then(|| event_only_oid(&view, a.merge_oid.as_deref(), number))
        .transpose()?;
    // A squash's or a rebase's method is known now; a merge's (fast-forward or merge commit)
    // once planned.
    let method_bit = match method {
        Method::Squash => Some(METHOD_SQUASH),
        Method::Rebase => Some(METHOD_REBASE),
        Method::Merge => None,
    };
    let MergeRights { policy, bypassed } =
        require_merge_rights(ctx, &s, handle, &view, method_bit, a.override_policy).await?;
    // A recorded merge is permanent: `--event-only` names a commit that must contain the PR.
    // A squash or rebase whose files the base changed too is allowed, but the confirmation says
    // those files were not checked (Q5-A01).
    let unchecked = match &merge_oid {
        Some(oid) => require_merge_contains_pr(ctx, handle, &view, oid)?,
        None => Vec::new(),
    };
    if !ctx.json && !unchecked.is_empty() {
        eprintln!("warning: {}", unchecked_clause(&unchecked));
    }
    // `--delete-branch` needs write access to the source repo, and must not pull the branch
    // from under another open PR: refuse before merging rather than after.
    let mut branch_check_note = None;
    let delete = if a.delete_branch || a.force_delete_branch {
        let src = branch::deletable_source(&s, &view, number).await?;
        if !a.force_delete_branch {
            branch_check_note = branch::refuse_dependents(&collab, handle, &view, &src).await?;
            if let (Some(n), false) = (&branch_check_note, ctx.json) {
                eprintln!("note: --delete-branch {n}");
            }
        }
        Some(src)
    } else {
        None
    };
    // GitHub's "Some checks were not successful": checks on the head that are not passing, and
    // that the branch policy did not already refuse (it requires none, or none of these), are a
    // warning, never a refusal (QW-083: `dg pr merge` merged over a failing lint run silently).
    let not_passing = if bypassed.is_empty() {
        head_checks_not_passing(&collab, handle, &view, policy.as_ref()).await
    } else {
        Vec::new()
    };
    let mut steps = Steps::new(ctx.json);
    if !ctx.json && !not_passing.is_empty() {
        eprintln!(
            "warning: some checks on the head are not passing: {} (`dg pr checks {repo} {number}` shows the runs)",
            not_passing.join(", ")
        );
    }
    if !ctx.json {
        eprintln!(
            "Merging PR #{number} of {} into {}{}",
            handle.display(),
            view.merge_base.ref_name,
            match method {
                Method::Squash => " (squash)",
                Method::Rebase => " (rebase)",
                Method::Merge => "",
            }
        );
    }
    // The git side first, in a scratch repository, before the price is shown: what the push
    // costs (a fast-forward, a merge commit, a fork's commits, the browse index it folds) is the
    // helper's own price for it, read from a dry run, and `--yes` caps the push at that price.
    let built = if event_only {
        None
    } else {
        let how = MergeHow {
            method,
            message: a.message.as_deref(),
            no_ff: a.no_ff,
            signer: &s.identity.id(),
            policy: policy.as_ref(),
        };
        Some(
            build_merge_push(ctx, handle, &view, &how, &mut steps).map_err(|e| {
                crate::errors::reported(
                    merge_failure(&e, number, repo),
                    json!({ "status": "failed", "pr": number, "steps": steps.done }),
                )
            })?,
        )
    };
    let base_url = format!("dash://{}", handle.id());
    let target = built
        .as_ref()
        .and_then(|b| b.target.as_deref().map(|t| (b, t)));
    let price = target.and_then(|(b, t)| {
        helper_price(
            ctx,
            b.scratch.path(),
            &base_url,
            t,
            &view.merge_base.ref_name,
        )
    });
    let (push_quote, priced) = match (target, price) {
        (Some(_), Some(price)) => (price, true),
        // The helper could not price it: the calibrated quote stands in (a pack of up to
        // MERGE_PACK_BYTES; a bigger push is refused under `--yes`, asked otherwise).
        (Some((_, t)), None) => {
            let default = default_branch_of(&s, handle).await;
            let push = crate::quote::MergePush {
                history_index: default
                    .is_none_or(|d| git::full_ref(&d) == view.merge_base.ref_name),
                platform_bytes: merge_stores_on_platform(),
                uploads_pack: view.patch.source_repo_id != handle.id() || t != view.head,
            };
            (crate::quote::merge_push(push), false)
        }
        // records only, or nothing to push
        (None, _) => (0, true),
    };
    let pushes = target.is_some();
    // QW3-021: the open issues the description closes ("Fixes #12"), closed after the merge as
    // the web's merge box does (`--keep-linked-open` leaves them).
    let Linked {
        open: linked,
        omitted,
        imported,
    } = if a.keep_linked_open {
        Linked::default()
    } else {
        linked_open_issues(&collab, handle, &view).await
    };
    if !ctx.json && omitted > 0 {
        eprintln!(
            "note: the description closes {} more than a merge closes ({LINKED_ISSUES_MAX}); close them from their pages",
            crate::fmt::plural(omitted, "issue")
        );
    }
    if !ctx.json && imported {
        eprintln!(
            "note: this PR was imported: its `Fixes #n` are the source forge's numbers, so no issue here is closed by the merge (the web's merge box maps them)"
        );
    }
    // A bypass is recorded as one more event naming the rules it bypassed (QW4-046: the quote
    // left it out, and a squash with `--override-policy` charged 13 % over it).
    let bypass_quote = if bypassed.is_empty() {
        0
    } else {
        crate::quote::event(bypass_value(&bypassed).len() as u64, false)
    };
    let merge_quote = crate::quote::merge(None, delete.is_some())
        + push_quote
        + crate::quote::TRANSITION * linked.len() as u64
        + bypass_quote;
    ctx.confirm_or_cancel(&format!(
        "Merge PR #{number}{}? ({}{}{}{}{}; {}{})",
        if not_passing.is_empty() {
            String::new()
        } else {
            format!(" although {} not passing", plural_checks(not_passing.len()))
        },
        if pushes {
            "pushes to the base branch, then records the merge"
        } else {
            "records the merge only"
        },
        if unchecked.is_empty() {
            String::new()
        } else {
            format!(", although {}", unchecked_clause(&unchecked))
        },
        bypass_clause(&bypassed),
        if delete.is_some() {
            ", then deletes the source branch"
        } else {
            ""
        },
        closes_phrase(&linked),
        cost_line(merge_quote, ctx.fiat_price()),
        if priced {
            String::new()
        } else {
            format!(
                ", with up to {} KiB of new objects",
                crate::quote::MERGE_PACK_BYTES / 1024
            )
        }
    ))?;

    // What the merge costs: the push (the helper pays from this identity) and the events.
    let before = s.balance().await;
    let merge_oid = match (merge_oid, built) {
        (Some(oid), _) => {
            steps.ok("plan", format!("record only, naming {}", short(&oid)));
            oid
        }
        (
            None,
            Some(MergeBuild {
                scratch,
                target: Some(target),
            }),
        ) => {
            // `--yes` approves the push's share of the quote, and no more ([`YesCap`]).
            let cap = YesCap::Quoted(push_quote);
            if let Err(e) = push_merge(ctx, &view, &mut steps, &scratch, &base_url, &target, cap) {
                return Err(crate::errors::reported(
                    merge_failure(&e, number, repo),
                    json!({ "status": "failed", "pr": number, "steps": steps.done }),
                ));
            }
            target
        }
        // nothing to push: the base already holds the merge
        (None, Some(MergeBuild { target: None, .. })) => view.base_tip.clone().unwrap_or_default(),
        (None, None) => unreachable!("a merge that is not --event-only builds one"),
    };

    let transition_id = post_merge_event(&collab, handle, &view, &merge_oid, event_only, repo)
        .await
        .map_err(|u| {
            crate::errors::reported(
                *u,
                json!({ "status": "pushed_no_event", "pr": number, "mergeOid": merge_oid, "steps": steps.done }),
            )
        })?;
    steps.ok(
        "record",
        format!("merge transition {}", short(&transition_id)),
    );

    // A maintainer's bypass is recorded on the PR as a policy-bypass `event` (kind 23), where
    // every reader sees it: GitHub's bypass is a timeline event the actor cannot delete, and an
    // `event` is immutable and non-deletable (a comment was neither). The merge stands if this
    // fails; the command then fails once the rest is done, naming the re-run that records it.
    let mut bypass_failed = None;
    if !bypassed.is_empty() {
        match post_bypass(&collab, handle, &view, &merge_oid, &bypassed).await {
            Ok(id) => steps.ok(
                "bypass",
                format!("recorded ({}) in event {}", bypassed.join("; "), short(&id)),
            ),
            Err(e) => {
                if !ctx.json {
                    eprintln!("  ✗ bypass    the merge stands; recording the bypass failed: {e:#}");
                }
                steps
                    .done
                    .push(json!({ "step": "bypass", "ok": false, "detail": format!("{e:#}") }));
                bypass_failed = Some(e);
            }
        }
    }

    let mut branch_deleted = false;
    if let Some(d) = &delete {
        match branch::delete_source_branch(ctx, d, YesCap::Quoted(REF_UPDATE_CREDITS)) {
            Ok(()) => {
                branch_deleted = true;
                steps.ok("delete", format!("{} in {}", d.ref_name, d.repo_display));
            }
            Err(e) => {
                // The merge stands; say what did not happen.
                if !ctx.json {
                    eprintln!("  ✗ delete    {e:#}");
                }
                steps
                    .done
                    .push(json!({ "step": "delete", "ok": false, "detail": format!("{e:#}") }));
            }
        }
    }

    // The linked issues, once the merge is recorded. The merge stands if one fails; say so.
    let mut closed_issues = Vec::new();
    for (n, target) in &linked {
        let closed = match u32::try_from(number) {
            Ok(pr) => collab.close_by_merge(handle, target, pr).await,
            Err(_) => {
                collab
                    .set_state(handle, target, StateAction::Close, None)
                    .await
            }
        };
        match closed {
            Ok(_) => {
                closed_issues.push(*n);
                steps.ok("close", format!("issue #{n}"));
            }
            Err(e) => {
                if !ctx.json {
                    eprintln!("  ✗ close     the merge stands; closing issue #{n} failed: {e:#}");
                }
                steps.done.push(
                    json!({ "step": "close", "issue": n, "ok": false, "detail": format!("{e:#}") }),
                );
            }
        }
    }

    // Re-read: "merged" is the chain fact (the transition landed); whether its commit is on
    // the base is what readers label. The push above moved the base branch, so the ref
    // history is read again.
    // The transition is confirmed, so a re-read that does not show it yet came from a lagging
    // node: read again for a while before reporting the merge as only recorded.
    // A retry's read error keeps the last read: the merge stands and is reported as recorded.
    let mut after = None;
    for attempt in 0..=MERGE_VISIBLE_RETRIES {
        if attempt > 0 {
            tokio::time::sleep(MERGE_VISIBLE_DELAY).await;
        }
        collab.refs_changed();
        let read = match collab.patch(handle, view.patch.number).await {
            Ok(Some(p)) => collab.patch_view(handle, p).await.ok(),
            Ok(None) => None,
            Err(e) if attempt == 0 => return Err(e.into()),
            Err(_) => continue,
        };
        if read.is_some() || after.is_none() {
            after = read;
        }
        if after.as_ref().is_some_and(|v| v.state.merged) {
            break;
        }
    }
    let merged = after.as_ref().is_some_and(|v| v.state.merged);
    let on_base = after.as_ref().and_then(|v| v.state.merge_on_base);
    let spent = s.spent_since(before).await;
    let price = ctx.fiat_price();
    let mut body = json!({
        "status": if merged { "merged" } else { "merge_recorded" },
        "pr": number,
        "method": method.as_str(),
        "mergeOid": merge_oid,
        "transitionId": transition_id,
        "merged": merged,
        "mergeOnBase": on_base,
        "branchDeleted": branch_deleted,
        "branchCheckNote": branch_check_note,
        "bypassedRules": bypassed,
        "checksNotPassing": not_passing,
        "uncheckedFiles": unchecked,
        "closedIssues": closed_issues,
        "linkedIssuesOmitted": omitted,
        "linkedIssuesImported": imported,
        "cost": cost_json(spent, price),
        "steps": steps.done,
    });
    if let Some(e) = bypass_failed {
        if !ctx.json {
            println!(
                "merged PR #{number} ({}), but its policy bypass is not recorded",
                short(&merge_oid)
            );
            println!("  cost: {}", cost_line(spent, price));
        }
        body["status"] = json!("merged_bypass_unrecorded");
        return Err(crate::errors::reported(
            bypass_unrecorded(&e, number, repo),
            body,
        ));
    }
    ctx.emit(body, || {
        if !merged {
            println!(
                "Recorded the merge of PR #{number} ({}); it does not read as merged yet \
                     (the read may lag a block).",
                short(&merge_oid)
            );
        } else if on_base == Some(false) {
            println!(
                "✓ merged PR #{number} ({}); note: {} is not (yet) a tip of {}, so \
                     readers label the merge commit as not found on the base",
                short(&merge_oid),
                short(&merge_oid),
                view.merge_base.ref_name
            );
        } else {
            println!("✓ merged PR #{number} ({})", short(&merge_oid));
        }
        println!("  cost: {}", cost_line(spent, price));
        let remote = crate::storage::dash_remote_name()
            .filter(|_| merged && crate::infer::repo_from_clone());
        if let Some(remote) = remote {
            let base = short_branch_name(&view.merge_base.ref_name);
            println!(
                "  next: on {}, `git pull {} {}` brings the merge into this clone",
                safe(base),
                crate::storage_wizard::shell_word(&remote),
                crate::storage_wizard::shell_word(base)
            );
        }
    });
    Ok(())
}

/// The most linked issues a merge closes, as the web's merge box offers (`LINKED_ISSUES_MAX`).
const LINKED_ISSUES_MAX: usize = 10;

/// What a merge does to the issues its description closes ([`linked_open_issues`]).
#[derive(Default)]
struct Linked {
    /// The open ones it closes, with their targets.
    open: Vec<(u32, forge_core::collab::v2::Target)>,
    /// Numbers past [`LINKED_ISSUES_MAX`], left alone (and said).
    omitted: usize,
    /// The PR was imported: its `#n` are the source forge's numbers, so none is closed.
    imported: bool,
}

/// The open issues `view`'s description closes ("Fixes #12", [`linked_issues`]), never the PR
/// itself (issues and PRs share one numbering), at most [`LINKED_ISSUES_MAX`], read together.
/// An imported PR's `#n` are the source forge's numbers, not this repository's: none (the web's
/// merge box maps them through the mirror). One that cannot be read is left out (the merge does
/// not wait on it).
async fn linked_open_issues(collab: &Collab<'_>, handle: &Repo, view: &PatchView) -> Linked {
    let numbers: Vec<u32> = forge_core::rules::review::linked_issues(&view.patch.body)
        .into_iter()
        .filter(|n| *n != view.patch.number)
        .collect();
    if view.patch.imported.is_some() {
        return Linked {
            imported: !numbers.is_empty(),
            ..Linked::default()
        };
    }
    let omitted = numbers.len().saturating_sub(LINKED_ISSUES_MAX);
    let reads = numbers
        .into_iter()
        .take(LINKED_ISSUES_MAX)
        .map(|n| async move {
            let issue = collab.issue(handle, n).await.ok().flatten()?;
            let target = issue.target();
            let code = collab.state_sum(handle, &target.id).await.ok()?;
            forge_core::rules::v2::status_of_code(code)
                .open
                .then_some((n, target))
        });
    Linked {
        open: futures::future::join_all(reads)
            .await
            .into_iter()
            .flatten()
            .collect(),
        omitted,
        imported: false,
    }
}

/// `, then closes issues #1, #3` for the merge prompt (empty when none).
fn closes_phrase(linked: &[(u32, forge_core::collab::v2::Target)]) -> String {
    match linked {
        [] => String::new(),
        [(n, _)] => format!(", then closes issue #{n}"),
        many => format!(
            ", then closes issues {}",
            many.iter()
                .map(|(n, _)| format!("#{n}"))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

/// "1 check is" / "2 checks are".
fn plural_checks(n: usize) -> String {
    if n == 1 {
        "1 check is".to_string()
    } else {
        format!("{n} checks are")
    }
}

/// The checks on the PR head whose newest trusted run is not passing ("lint failing"), that
/// the branch policy did not already judge: the policy refuses (or a bypass records) a required
/// check that is not passing, so those are left out. Best effort: empty when unreadable.
pub(crate) async fn head_checks_not_passing(
    collab: &Collab<'_>,
    handle: &Repo,
    view: &PatchView,
    policy: Option<&forge_core::rules::review::Policy>,
) -> Vec<String> {
    let judged: std::collections::BTreeSet<&str> = match policy {
        Some(p) if checks_judged(p) && p.required_checks.is_empty() => return Vec::new(),
        Some(p) => p.required_checks.iter().map(String::as_str).collect(),
        None => std::collections::BTreeSet::new(),
    };
    let Ok(oracle) = collab.member_oracle(handle).await else {
        return Vec::new();
    };
    let every = forge_core::rules::v2::ChecksPolicy {
        require_checks: true,
        required_checks: Vec::new(),
        required_check_sources: Vec::new(),
    };
    match collab
        .head_checks(handle, &view.head, &oracle, &every)
        .await
    {
        Ok(state) => not_passing_words(&state, &judged),
        Err(_) => Vec::new(),
    }
}

/// `name state` for each check of `state` that is not passing and not in `judged`.
fn not_passing_words(
    state: &forge_core::rules::v2::ChecksState,
    judged: &std::collections::BTreeSet<&str>,
) -> Vec<String> {
    use forge_core::rules::v2::CheckState;
    state
        .required
        .iter()
        .filter(|c| c.state != CheckState::Passed && !judged.contains(c.name.as_str()))
        .map(|c| format!("{} {}", safe(&c.name), check_word(c.state)))
        .collect()
}

/// What a merge builds.
struct MergeHow<'a> {
    method: Method,
    /// `--message`: the merge or squash commit's message (review-parity M2).
    message: Option<&'a str>,
    /// `--no-ff`: a merge commit even where the base could fast-forward.
    no_ff: bool,
    /// The signing identity (the commit author when git has no `user.name`).
    signer: &'a str,
    /// The branch policy in force (also under `--override-policy`): its merge methods are
    /// checked once the merge is planned.
    policy: Option<&'a forge_core::rules::review::Policy>,
}

/// Record the merge: a merge `transition` (kind 13, a member's) naming `merge_oid`; on
/// failure, the user error saying what already happened.
/// Re-reads after a confirmed merge transition before `dg pr merge` reports it as only
/// recorded: about 15 s for a lagging node to catch up.
const MERGE_VISIBLE_RETRIES: usize = 10;
const MERGE_VISIBLE_DELAY: std::time::Duration = std::time::Duration::from_millis(1500);

pub(crate) async fn post_merge_event(
    collab: &Collab<'_>,
    handle: &Repo,
    view: &PatchView,
    merge_oid: &str,
    event_only: bool,
    repo: &str,
) -> std::result::Result<String, Box<UserError>> {
    let posted = async {
        let oid = hex::decode(merge_oid).context("merge oid")?;
        Ok::<_, anyhow::Error>(
            collab
                .set_state(handle, &view.patch.target(), StateAction::Merge, Some(&oid))
                .await?
                .transition_id,
        )
    }
    .await;
    posted.map_err(|e| {
        Box::new(
            forge_core::user_error::classify(
                e.chain(),
                &forge_core::user_error::ErrorContext {
                    goal: Some("merge not recorded"),
                    repo: Some(repo),
                    ..Default::default()
                },
            )
            .note(if event_only {
                "nothing else was written".to_string()
            } else {
                format!(
                "the base branch already holds {}; re-run with `--event-only` to record the merge",
                short(merge_oid)
            )
            }),
        )
    })
}

/// Refuse to merge a members-only pull request from a members-only branch (DESIGN §4.4, D10):
/// into a public base it is published (`dg publish --pr`, a squash by default), never merged
/// with members-only parents; into a members-only base, `dg` cannot merge it yet, so the fix
/// is git (and `dg publish` would only send the reader back here).
fn refuse_members_merge(view: &PatchView, handle: &Repo, number: u64) -> Result<()> {
    if !view.patch.from_members_only_branch() {
        return Ok(());
    }
    Err(members_merge_refusal(number, &handle.display()).into())
}

/// The refusal of [`refuse_members_merge`]: what to do for each kind of base.
fn members_merge_refusal(number: u64, repo: &str) -> UserError {
    UserError::new(
        codes::USAGE,
        format!("PR #{number} is from a members-only branch: it is published, not merged"),
    )
    .cause("into a public base, a merge commit with members-only parents would leave the public branch without its history")
    .fix(format!(
        "dg publish --pr {number}     # into a public base: one new public commit; run it in a clone of {repo}"
    ))
    .fix(format!(
        "dg publish --pr {number} --history     # into a public base: publish its commits as they are"
    ))
    .fix(format!(
        "into a members-only base, merge PR #{number} with git (git merge, git push). Forge can't mark it merged yet"
    ))
    .note("nothing was written")
}

/// A merge is legal only from an open, ready PR (the contract's `c3_mergedAfter`: the sum
/// after it is 2, so 0 before): a draft is marked ready first, a closed PR reopened. Refused
/// before anything is pushed, so the base never takes a merge the chain would refuse.
pub(crate) fn refuse_unmergeable(view: &PatchView, number: u64) -> Result<()> {
    let (why, fix) = match (view.state.open, view.state.draft) {
        (true, false) => return Ok(()),
        (true, true) => (
            "it is a draft",
            format!("`dg pr ready <owner>/<repo> {number}` marks it ready for review"),
        ),
        (false, _) => (
            "it is closed",
            format!("`dg pr reopen <owner>/<repo> {number}` reopens it"),
        ),
    };
    Err(UserError::new(
        codes::REJECTED,
        format!("merge not attempted: PR #{number} cannot be merged, {why}"),
    )
    .cause("a merge is recorded only from an open PR that is ready for review")
    .fix(fix)
    .note("nothing was pushed or written")
    .into())
}

/// `dg pr merge` merges into an existing base branch only (D-501). A base that was no branch
/// when the PR was opened has no tips (`pr_base_tips`), so no merge into it would count; and
/// pushing a merge to a base that does not exist now would create it. `--event-only` may still
/// record a merge into a base deleted since: its tips keep counting.
pub(crate) fn refuse_missing_base(view: &PatchView, number: u64, event_only: bool) -> Result<()> {
    let base = safe(&view.merge_base.ref_name);
    let when = if view.merge_base.retargeted {
        "retargeted to it"
    } else {
        "opened"
    };
    let (headline, cause) = if view.base_tips.is_empty() {
        (
            format!("{base} was not a branch when PR #{number} was {when}"),
            "a merge counts only into a branch that existed when the PR was opened or retargeted to it, so this PR cannot show as merged into it",
        )
    } else if view.base_tip.is_none() && !event_only {
        (
            format!("the base branch {base} has been deleted"),
            "merging would push to it and re-create it",
        )
    } else {
        return Ok(());
    };
    Err(UserError::new(codes::NOT_FOUND, format!("merge not attempted: {headline}"))
        .cause(cause)
        .fix(format!(
            "retarget PR #{number} to an existing branch (`dg pr edit <repo> {number} --base <branch>`)"
        ))
        .note("nothing was written")
        .into())
}

/// The commit a `--event-only` merge event names: `--merge-oid`, else the PR head. Either
/// must already have been a tip of the base branch: a merge event is permanent, and one
/// naming a commit the base never held would not count now and would flip the PR to merged
/// the day that commit is pushed.
fn event_only_oid(view: &PatchView, given: Option<&str>, number: u64) -> Result<String> {
    let oid = given.map_or_else(|| view.head.clone(), str::to_ascii_lowercase);
    if !git::is_oid(&oid) {
        return Err(crate::errors::usage(
            "--merge-oid must be a full hex commit id",
        ));
    }
    if !view.base_tips.contains(&oid) {
        return Err(UserError::new(
            codes::USAGE,
            format!(
                "merge event not posted: {} has never been a tip of {}",
                short(&oid),
                view.merge_base.ref_name
            ),
        )
        .cause("a merge event counts only for a commit the base branch has held, and it cannot be deleted")
        .fix(format!(
            "push the merge to {} first, or run `dg pr merge` without --event-only to merge PR #{number}",
            view.merge_base.ref_name
        ))
        .note("nothing was written")
        .into());
    }
    Ok(oid)
}

/// `--event-only` records a merge nobody can undo, so the commit it names must contain the PR:
/// its head is that commit or an ancestor of it, or the commit is a squash or a rebase of the PR
/// on the base (the shared reader rule `merge_check`, which `dg pr verify` and the web apply to
/// every recorded merge). Fetches the base and the head unless the commit is the head itself.
/// Returns the squash's or rebase's `combined` paths: files the base changed too, whose merged
/// version the rule does not check for the PR's change (the web does not offer to record such a
/// merge and points here; the confirmation names them).
fn require_merge_contains_pr(
    ctx: &Ctx,
    handle: &Repo,
    view: &PatchView,
    oid: &str,
) -> Result<Vec<String>> {
    use forge_core::rules::merge_check::{merge_content, MergeVerdict};
    if oid == view.head {
        return Ok(Vec::new());
    }
    let number = view.patch.number;
    let scratch = verify::scratch_for_check(ctx, handle, view, &view.head)?;
    let facts = verify::merge_facts(scratch.path(), &view.head, oid, &view.tip_before(oid));
    let content = merge_content(&facts);
    let (headline, cause) = match content.verdict {
        MergeVerdict::Contains => return Ok(Vec::new()),
        MergeVerdict::Squash | MergeVerdict::Rebase => return Ok(content.combined),
        MergeVerdict::Missing => (
            format!("{} does not contain PR #{number}", short(oid)),
            format!(
                "the PR head {} is not in it, and it does not make the PR's changes",
                short(&view.head)
            ),
        ),
        MergeVerdict::Unknown => (
            format!("could not check that {} contains PR #{number}", short(oid)),
            "the commits needed for the check could not be fetched".to_string(),
        ),
    };
    Err(UserError::new(
        codes::USAGE,
        format!("merge event not posted: {headline}"),
    )
    .cause(cause)
    .fix(format!(
        "name the commit that merged the PR with --merge-oid, or run `dg pr merge` without --event-only to merge PR #{number}"
    ))
    .note("a merge event cannot be deleted, and readers label a merge that does not contain its PR. Nothing was written")
    .into())
}

/// What [`require_merge_rights`] found: the policy in force (its merge methods are checked once
/// the merge is planned) and, under a maintainer's `--override-policy`, the rules the merge
/// bypasses (empty: none, the policy is met or there is none).
pub(crate) struct MergeRights {
    pub(crate) policy: Option<forge_core::rules::review::Policy>,
    pub(crate) bypassed: Vec<String>,
}

/// The checks before any git work, all E601/E804 with nothing paid. Only members can merge
/// (the merge event is member-gated at consensus). The branch policy (a client rule every Forge
/// client applies; consensus does not enforce it) must be met: its approvals (the PR author's own
/// never count) and required checks, and `method` (a merge-method bit) when known; an unreadable
/// policy fails closed. A maintainer's `override_policy` is the explicit bypass (GitHub's "bypass
/// rules"): the unmet rules are returned, to be recorded on the PR, and the allowed merge methods
/// still apply. A writer cannot merge into a protected base (only a maintainer's
/// `protectedRefUpdate` can move it), and that holds for `--event-only` too: recording a merge
/// into a branch the writer could not have pushed is the same claim.
pub(crate) async fn require_merge_rights(
    ctx: &Ctx,
    s: &Session,
    handle: &Repo,
    view: &PatchView,
    method: Option<u8>,
    override_policy: bool,
) -> Result<MergeRights> {
    let number = u64::from(view.patch.number);
    let collab = s.collab();
    collab
        .require_role(
            handle,
            Role::Writer,
            &format!("merge pull request #{number}"),
        )
        .await?;
    // `require_role` just read it; a failure here is transient, and guessing "writer" would
    // wrongly refuse a maintainer, so surface it.
    let maintainer = collab.signer_role(handle).await? == Some(Role::Maintainer);
    if override_policy && !maintainer {
        return Err(UserError::new(
            codes::NOT_A_WRITER,
            format!(
                "merge refused: only maintainers of {} can override the branch policy",
                handle.display()
            ),
        )
        .cause("--override-policy was given by a writer")
        .fix("drop --override-policy, or ask a maintainer to merge")
        .note("checked before fetching or paying for anything; no merge event was posted")
        .into());
    }
    // The branch policy (a client rule): its approvals and checks now; its method once the merge
    // is planned. Read under an override too: the bypass names what it bypasses.
    // The policy document first, then where the PR stands against it: an override keeps the
    // policy's merge methods even when its approvals or checks cannot be read.
    let read = match collab.policy(handle).await {
        Ok(Some(policy)) => {
            let standing = async {
                let oracle = collab.member_oracle(handle).await?;
                let (approvals, _) = collab.approvals_with(handle, view, &oracle).await?;
                let checks = required_checks(&collab, handle, view, &oracle, &policy).await?;
                Ok::<_, anyhow::Error>((
                    forge_core::rules::review::meets_policy(&approvals, &oracle, &policy),
                    checks,
                ))
            }
            .await;
            Ok(Some((policy, standing)))
        }
        Ok(None) => Ok(None),
        Err(e) => Err(anyhow::Error::from(e)),
    };
    // DASH_FORGE_SKIP_WRITE_PRECHECK skips only the consensus-backed protected-branch check (so
    // consensus can be seen refusing it); the policy is a client rule nothing else enforces.
    // Decided before the code owners are read (a writer's merge into a protected base cannot
    // happen whatever they say), refused after the policy, which is named first.
    let base = view.merge_base.ref_name.as_str();
    let protected_base = !maintainer
        && forge_core::collab::v2::precheck_enabled()
        && forge_core::repo::RepoService::new(&s.client, &s.identity, &s.bridge)
            .protected_patterns(handle)
            .await
            .is_ok_and(|patterns| forge_core::rules::matches_protected(base, &patterns));
    // `requireCodeOwners` (UPDATE-1): its own git read (maybe a fetch), judged with the policy's
    // other rules so one refusal names every rule left unmet. Not read when the merge is refused
    // whatever it says: a protected base, an unread standing without the override, or a merge
    // method the policy does not allow.
    let code_owners = match &read {
        Ok(Some((p, standing)))
            if p.require_code_owners
                && !protected_base
                && (standing.is_ok() || override_policy)
                && method_allowed(p, method) =>
        {
            Some(owners::code_owner_status(ctx, s, handle, view, p).await)
        }
        _ => None,
    };
    let rights = judge_policy(
        read,
        code_owners.as_ref(),
        override_policy,
        method,
        &handle.display(),
        number,
    )?;
    if !protected_base {
        return Ok(rights);
    }
    Err(UserError::new(
        codes::NOT_A_WRITER,
        format!(
            "merge failed: only maintainers of {} can update {base}",
            handle.display()
        ),
    )
    .cause("the base branch matches the repo's protected patterns, and you are a writer")
    .fix("ask a maintainer to merge it (`dg pr merge` as a maintainer)")
    .note("checked before anything was pushed or paid; no merge event was posted")
    .into())
}

/// Whether `policy` allows the merge-method bit `method` (`None`: not known yet; 0 allows any).
fn method_allowed(policy: &forge_core::rules::review::Policy, method: Option<u8>) -> bool {
    method.is_none_or(|m| policy.merge_methods == 0 || policy.merge_methods & m != 0)
}

/// What a push `dg` runs under `--yes` may spend without asking (the helper has no terminal
/// there, and would refuse with E801).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum YesCap {
    /// The push's share of the price the command quoted, in credits: `--yes` approved that much,
    /// so the helper's guard refuses (E801, before anything is stored) a push it prices higher.
    Quoted(u64),
    /// The command's confirmation quotes no price for its push: the guard is off, as before.
    Unquoted,
}

impl YesCap {
    /// `self`, kept under the user's own hard cap (`dash.confirm=refuse` with its threshold,
    /// `user`, credits): `--yes` approves the quote, never more than a cap the user set, and does
    /// not turn the user's cap off where the command quotes nothing.
    pub(crate) fn within(self, user: Option<u64>) -> Self {
        match (self, user) {
            (Self::Quoted(q), Some(u)) => Self::Quoted(q.min(u)),
            (Self::Unquoted, Some(u)) => Self::Quoted(u),
            (cap, None) => cap,
        }
    }
}

/// The user's own hard cap, credits: `dash.confirm=refuse` and its `dash.costWarnThreshold`
/// (0.05 DASH when unset), as git config reads them in `dir`. `None` in any other mode, or with
/// the threshold `off`.
pub(crate) fn user_refuse_cap(dir: &Path) -> Option<u64> {
    let mode = git::config_get(dir, "dash.confirm")?;
    if !mode.trim().eq_ignore_ascii_case("refuse") {
        return None;
    }
    let dash = match git::config_get(dir, "dash.costWarnThreshold") {
        Some(v) => forge_core::storage::policy::parse_cost_warn_threshold(&v).ok()??,
        None => forge_core::storage::policy::DEFAULT_COST_WARN_THRESHOLD_DASH,
    };
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    Some((dash * forge_core::cost::CREDITS_PER_DASH as f64).floor() as u64)
}

/// The `-c` arguments that hand `--yes` (`yes`) to the helper's cost guard, as `cap` allows.
pub(crate) fn yes_args(yes: bool, cap: YesCap) -> Vec<String> {
    match (yes, cap) {
        (false, _) => Vec::new(),
        // `refuse`: never a prompt; above the threshold the push fails before anything is paid
        (true, YesCap::Quoted(credits)) => vec![
            "-c".into(),
            "dash.confirm=refuse".into(),
            "-c".into(),
            format!("dash.costWarnThreshold={}", crate::quote::cap_dash(credits)),
        ],
        (true, YesCap::Unquoted) => vec!["-c".into(), "dash.confirm=never".into()],
    }
}

/// The `git` argv of a merge's push to the base: the storage overrides as `-c`, under `--yes`
/// the quote as the helper's cap ([`yes_args`]), and the helper's `allow-archived` push option
/// under `--allow-archived` (else it refuses with E606).
fn merge_push_argv(
    overrides: Vec<String>,
    yes: bool,
    cap: YesCap,
    allow_archived: bool,
    remote: &str,
    refspec: &str,
) -> Vec<String> {
    let mut argv: Vec<String> = Vec::new();
    for kv in overrides {
        argv.push("-c".into());
        argv.push(kv);
    }
    argv.extend(yes_args(yes, cap));
    argv.extend(["push".into(), "-q".into()]);
    if allow_archived {
        argv.extend(["-o".into(), "allow-archived".into()]);
    }
    argv.extend([remote.to_string(), refspec.to_string()]);
    argv
}

/// Merge-method bits of `policy.mergeMethods` (review-parity spec §3.6): 1 fast-forward,
/// 2 merge commit, 4 squash, 8 rebase; 0 allows any.
pub const METHOD_FF: u8 = 1;
/// A merge commit.
pub const METHOD_MERGE: u8 = 2;
/// A squash.
pub const METHOD_SQUASH: u8 = 4;
/// A rebase.
pub const METHOD_REBASE: u8 = 8;

/// When `policy` requires checks, where the head's checks stand: the newest trusted run per name
/// decides (`checks_state`, the web merge box's rule too).
async fn required_checks(
    collab: &forge_core::collab::v2::Collab<'_>,
    handle: &Repo,
    view: &PatchView,
    oracle: &forge_core::rules::v2::RoleOracle,
    policy: &forge_core::rules::review::Policy,
) -> Result<Option<forge_core::rules::v2::ChecksState>> {
    // Checks are judged when `requireChecks` is set or the policy names required checks (the
    // web merge box's gate, and `checks_state`'s own rule: named checks must each pass); then the
    // named checks and their pinned sources, when the policy has them, decide.
    if !checks_judged(policy) {
        return Ok(None);
    }
    let rules = policy.checks_policy();
    Ok(Some(
        collab
            .head_checks(handle, &view.head, oracle, &rules)
            .await?,
    ))
}

/// Whether `policy` requires checks at all: `requireChecks`, or named `requiredChecks` (which
/// `checks_state` requires by themselves). The web merge box's `checksRequired`.
fn checks_judged(policy: &forge_core::rules::review::Policy) -> bool {
    policy.require_checks || !policy.required_checks.is_empty()
}

/// E804 when the branch policy requires checks and the head's newest trusted runs do not all
/// pass (or none is reported). `None` when they are met.
fn checks_refusal(
    checks: &forge_core::rules::v2::ChecksState,
    repo: &str,
    number: u64,
) -> Option<UserError> {
    use forge_core::rules::v2::CheckState;
    if checks.met {
        return None;
    }
    let not_passing: Vec<String> = checks
        .required
        .iter()
        .filter(|c| c.state != CheckState::Passed)
        .map(|c| format!("{} {}", c.name, check_word(c.state)))
        .collect();
    let cause = if checks.required.is_empty() {
        "the branch policy requires checks, and no member or runner reported any on the head"
            .to_string()
    } else {
        format!("required checks not passing: {}", not_passing.join(", "))
    };
    Some(
        UserError::new(
            codes::POLICY_NOT_MET,
            format!("merge refused: PR #{number} does not meet the branch policy of {repo}"),
        )
        .cause(cause)
        .fix(format!("`dg pr checks {repo} {number}` shows the runs; a maintainer can merge with `--override-policy`"))
        .note("checked before anything was pushed or paid; no merge event was posted"),
    )
}

/// E804 when the branch policy is not met: too few counted approvals, or a merge method it does
/// not allow (`method` is the bit the merge would use; `None` checks approvals only). The policy
/// is a client rule every Forge client applies; consensus does not enforce it.
fn policy_refusal(
    policy: &forge_core::rules::review::Policy,
    status: &forge_core::rules::review::PolicyStatus,
    method: Option<u8>,
    repo: &str,
    number: u64,
) -> Option<UserError> {
    let method_ok = method_allowed(policy, method);
    if status.met && method_ok {
        return None;
    }
    let cause = if status.met {
        "the branch policy does not allow this merge method".to_string()
    } else if !status.short() {
        format!(
            "{} ({})",
            changes_requested_rule(status.blocked_by.len()),
            status.blocked_by.join(", ")
        )
    } else {
        format!(
            "{} of {}{}",
            status.have,
            crate::fmt::plural(status.need, "required approval"),
            if policy.approver_role == 1 {
                " from maintainers"
            } else {
                ""
            }
        )
    };
    let u = UserError::new(
        codes::POLICY_NOT_MET,
        format!("merge refused: PR #{number} does not meet the branch policy of {repo}"),
    )
    .cause(cause);
    // `--override-policy` lifts the approvals, never the allowed merge methods.
    let u = if status.met {
        u.fix(format!(
            "choose an allowed merge method (`dg repo policy show {repo}` lists them); `--override-policy` does not lift it"
        ))
    } else {
        let u = if status.short() {
            u.fix(format!("get the missing approvals (`dg pr review {repo} {number} --approve` by a member other than the PR author)"))
        } else {
            u
        };
        let u = if status.blocked_by.is_empty() {
            u
        } else {
            u.fix("make the requested changes and ask the reviewer to approve, or have a maintainer or writer dismiss the review (`dg pr dismiss-review`)")
        };
        u.fix("a maintainer can merge anyway with `--override-policy` (recorded on the PR)")
    };
    Some(u.note(
        "nothing was pushed and no merge event was posted. Forge apps enforce the branch policy, not Platform",
    ))
}

/// The PR's standing against a read policy: its approvals status and its required checks.
type PolicyStanding = (
    forge_core::rules::review::PolicyStatus,
    Option<forge_core::rules::v2::ChecksState>,
);

/// What the read branch policy allows (`read`: the policy and the PR's standing against it,
/// `None` without a policy). Without `override_policy`, unmet approvals or checks, a disallowed
/// `method`, or a policy or standing that cannot be read refuse the merge (E804). A maintainer's
/// `override_policy` bypasses the approvals and checks (returned, to be recorded) but never the
/// allowed merge methods of a policy it could read.
fn judge_policy(
    read: Result<Option<(forge_core::rules::review::Policy, Result<PolicyStanding>)>>,
    code_owners: Option<&owners::CodeOwnerCheck>,
    override_policy: bool,
    method: Option<u8>,
    repo: &str,
    number: u64,
) -> Result<MergeRights> {
    let unread = |e: &anyhow::Error, what: &str| -> anyhow::Error {
        UserError::new(
            codes::POLICY_NOT_MET,
            format!("merge refused: couldn't read the branch policy{what} of {repo}"),
        )
        .cause(format!("{e:#}"))
        .fix("retry; a maintainer can merge with `--override-policy` (recorded on the PR)")
        .into()
    };
    match read {
        Ok(Some((policy, standing))) if override_policy => {
            // The bypass lifts approvals and checks; the allowed merge methods still apply (as
            // GitHub's repository merge settings do).
            let met = forge_core::rules::review::PolicyStatus::nothing_required();
            if let Some(u) = policy_refusal(&policy, &met, method, repo, number) {
                return Err(u.into());
            }
            let mut bypassed = match standing {
                Ok((status, checks)) => unmet_rules(&policy, &status, checks.as_ref()),
                Err(_) => vec![STANDING_UNREAD.to_string()],
            };
            bypassed.extend(
                code_owners
                    .map(|c| owners::code_owner_rules(&c.status))
                    .unwrap_or_default(),
            );
            Ok(MergeRights {
                policy: Some(policy),
                bypassed,
            })
        }
        Ok(Some((_, Err(e)))) => Err(unread(&e, "'s approvals or checks")),
        Ok(Some((policy, Ok((status, checks))))) => {
            if let Some(u) = policy_refusal(&policy, &status, method, repo, number) {
                // A merge method refusal stands alone: no override lifts it.
                if status.met {
                    return Err(u.into());
                }
                let others = unmet_rules(&policy, &status, checks.as_ref());
                let u = name_every_unmet_rule(u, &policy, &status, checks.as_ref(), repo, number);
                return Err(with_code_owners(u, &others, code_owners, repo, number).into());
            }
            if let Some(u) = checks
                .as_ref()
                .and_then(|c| checks_refusal(c, repo, number))
            {
                let others = unmet_rules(&policy, &status, checks.as_ref());
                return Err(with_code_owners(u, &others, code_owners, repo, number).into());
            }
            if let Some(c) = code_owners.filter(|c| !c.status.met) {
                return Err(code_owners_refusal(c, repo, number).into());
            }
            Ok(MergeRights {
                policy: Some(policy),
                bypassed: Vec::new(),
            })
        }
        Ok(None) => Ok(MergeRights {
            policy: None,
            bypassed: Vec::new(),
        }),
        Err(_) if override_policy => Ok(MergeRights {
            policy: None,
            bypassed: vec![POLICY_UNREAD.to_string()],
        }),
        Err(e) => Err(unread(&e, "")),
    }
}

/// QW4-048: an approvals refusal (E804) whose required checks are unmet too names every unmet
/// rule in its cause, as the bypass record and `dg pr view` do, not the approvals alone, and
/// points at the runs.
fn name_every_unmet_rule(
    u: UserError,
    policy: &forge_core::rules::review::Policy,
    status: &forge_core::rules::review::PolicyStatus,
    checks: Option<&forge_core::rules::v2::ChecksState>,
    repo: &str,
    number: u64,
) -> UserError {
    if status.met || checks.is_none_or(|c| c.met) {
        return u;
    }
    u.cause(unmet_rules(policy, status, checks).join("; "))
        .fix(format!(
            "`dg pr checks {repo} {number}` shows the required checks"
        ))
}

/// E804: the policy requires a code owner's approval of files that have none, or the code owners
/// could not be read (the rule fails closed). The cause names each file
/// ([`owners::code_owner_rules`]); the fixes say what helps in each case.
fn code_owners_refusal(check: &owners::CodeOwnerCheck, repo: &str, number: u64) -> UserError {
    let message = if check.status.unreadable {
        format!("merge refused: the code owner approvals of pull request #{number} of {repo} could not be checked")
    } else {
        format!("merge refused: pull request #{number} of {repo} needs a code owner's approval")
    };
    let u = UserError::new(codes::POLICY_NOT_MET, message)
        .cause(owners::code_owner_rules(&check.status).join("; "));
    code_owner_fixes(u, check, repo, number)
        .fix("a maintainer can merge with `--override-policy` (recorded on the PR)")
        .note("checked before anything was pushed or paid; no merge event was posted")
}

/// A refusal for the policy's other rules (`others`, one line each, [`unmet_rules`]) that names
/// the code owner approvals left unmet too (one E804 for all of them, not one after another),
/// with their fixes.
fn with_code_owners(
    u: UserError,
    others: &[String],
    check: Option<&owners::CodeOwnerCheck>,
    repo: &str,
    number: u64,
) -> UserError {
    let Some(check) = check.filter(|c| !c.status.met) else {
        return override_last(u);
    };
    let mut rules = others.to_vec();
    rules.extend(owners::code_owner_rules(&check.status));
    let u = u.cause(rules.join("; "));
    override_last(code_owner_fixes(u, check, repo, number))
}

/// `u` with its `--override-policy` fix last: the ways to meet every rule (approvals, checks,
/// code owners) come before the maintainer's bypass of them all.
fn override_last(mut u: UserError) -> UserError {
    let (bypass, meet): (Vec<String>, Vec<String>) = std::mem::take(&mut u.fix)
        .into_iter()
        .partition(|f| f.contains("--override-policy"));
    u.fix = meet.into_iter().chain(bypass).collect();
    u
}

/// The fixes for unmet code owner approvals, by case: the files could not be read (retry, and
/// why), owners who can approve (ask them), or files no owner can approve (fix `CODEOWNERS`).
fn code_owner_fixes(
    u: UserError,
    check: &owners::CodeOwnerCheck,
    repo: &str,
    number: u64,
) -> UserError {
    const SHOWN: usize = 3;
    if check.status.unreadable {
        let why = check
            .unread
            .as_deref()
            .map_or_else(String::new, |w| format!(" ({})", crate::fmt::safe(w)));
        return u.fix(format!(
            "retry: reading CODEOWNERS on the base branch, the changed files or an owner's name failed{why}"
        ));
    }
    let (can, cannot): (Vec<_>, Vec<_>) = check.status.pending.iter().partition(|p| p.approvable);
    // The first few by name, as the web's branch rules card names them.
    let named = |files: &[&forge_core::rules::codeowners::PendingFile]| {
        let shown: Vec<String> = files
            .iter()
            .take(SHOWN)
            .map(|p| crate::fmt::safe(&p.path).into_owned())
            .collect();
        if files.len() > SHOWN {
            format!("{} and {} more", shown.join(", "), files.len() - SHOWN)
        } else {
            shown.join(", ")
        }
    };
    // Every file, or (when some have no owner who can approve) only those that have one.
    let which = if cannot.is_empty() {
        "each file".to_string()
    } else {
        named(&can)
    };
    let u = if can.is_empty() {
        u
    } else {
        u.fix(format!(
            "ask an owner of {which} (named in CODEOWNERS on the base branch) to approve (`dg pr review {repo} {number} --approve`)"
        ))
    };
    if cannot.is_empty() {
        return u;
    }
    let files = named(&cannot);
    u.fix(format!(
        "no owner of {files} can approve: an owner must be a registered name or identity id, not the PR's author, with a role that counts toward the policy. Fix CODEOWNERS on the base branch, or give an owner that role"
    ))
}

/// `dg pr view`'s line for a policy that requires code owner approvals: view reads no git, so
/// it leaves them to `dg pr merge`.
const OWNERS_AT_MERGE: &str = "code owner approval is checked at merge (`dg pr merge`)";

/// `policyMet` of `dg pr view --json`: false with a rule unmet, true with none, and unknown
/// (`None`) when only the code owner approvals are left, which only `dg pr merge` checks.
fn policy_met(unmet: &[String], owners_at_merge: bool) -> Option<bool> {
    if !unmet.is_empty() {
        Some(false)
    } else if owners_at_merge {
        None
    } else {
        Some(true)
    }
}

/// The `--event-only` warning for a squash or rebase whose `combined` files the base changed too:
/// the merge check sees both sides changed them, never that the commit's version holds the PR's
/// change (an unrelated push to the same file looks the same, Q5-A01).
fn unchecked_clause(combined: &[String]) -> String {
    format!(
        "{} {} not checked for this PR's change",
        verify::both_sides(combined),
        if combined.len() == 1 { "was" } else { "were" }
    )
}

/// The confirmation's clause for a merge that bypasses the branch policy (QW4-048): the bypass
/// is recorded on the PR as an event nobody can delete, and names what it bypasses.
fn bypass_clause(bypassed: &[String]) -> String {
    if bypassed.is_empty() {
        return String::new();
    }
    format!(
        ", then records a policy bypass on the PR that nobody can delete ({})",
        bypassed.join("; ")
    )
}

/// The bypass record's line for a policy read whose approvals or checks could not be.
const STANDING_UNREAD: &str = "required approvals and checks: could not be read";

/// The bypass record's line for a policy that could not be read.
const POLICY_UNREAD: &str = "the branch policy could not be read";

/// The branch-rule line for standing requests for changes that block a merge. The web merge box
/// writes the same (`changesRequestedRule`).
fn changes_requested_rule(n: usize) -> String {
    format!(
        "changes requested by {n} reviewer{}",
        if n == 1 { "" } else { "s" }
    )
}

/// The branch rules `status` and `checks` leave unmet, one line each ("required approvals: 0 of
/// 1 (maintainers only)", "required check `build`: missing"); empty when all are met. The web
/// merge box names the same rules (`unmetRules`).
fn unmet_rules(
    policy: &forge_core::rules::review::Policy,
    status: &forge_core::rules::review::PolicyStatus,
    checks: Option<&forge_core::rules::v2::ChecksState>,
) -> Vec<String> {
    use forge_core::rules::v2::CheckState;
    let mut out = Vec::new();
    if status.short() {
        out.push(format!(
            "required approvals: {} of {}{}",
            status.have,
            status.need,
            if policy.approver_role == 1 {
                " (maintainers only)"
            } else {
                ""
            }
        ));
    }
    if !status.blocked_by.is_empty() {
        out.push(changes_requested_rule(status.blocked_by.len()));
    }
    if let Some(c) = checks.filter(|c| !c.met) {
        if c.required.is_empty() {
            out.push("required checks: none reported on the head".to_string());
        }
        for r in c.required.iter().filter(|r| r.state != CheckState::Passed) {
            out.push(format!(
                "required check `{}`: {}",
                r.name,
                check_word(r.state)
            ));
        }
    }
    out
}

/// The `value` of the policy-bypass event a maintainer's bypass records: the rules not met,
/// `; `-joined, within the event's 120 characters (whole rules only; those that do not fit are
/// counted, "(+2 more)"). The web writes the same (`bypassValue`).
fn bypass_value(rules: &[String]) -> String {
    // forge-community `event.value`: `maxLength` 120 (and 480 bytes, which 120 chars never pass).
    const MAX: usize = 120;
    let mut out = String::new();
    for (i, r) in rules.iter().enumerate() {
        let rest = rules.len() - i - 1;
        let sep = if out.is_empty() { "" } else { "; " };
        let more = if rest == 0 {
            String::new()
        } else {
            format!(" (+{rest} more)")
        };
        let fits = out.chars().count() + sep.len() + r.chars().count() + more.chars().count();
        if fits > MAX {
            if out.is_empty() {
                // The first rule alone is too long: its start, cut, then what follows it.
                let keep = MAX - more.chars().count() - 1;
                return r.chars().take(keep).collect::<String>() + "…" + &more;
            }
            return format!("{out} (+{} more)", rest + 1);
        }
        out.push_str(sep);
        out.push_str(r);
    }
    if out.is_empty() {
        out.push_str("the branch rules");
    }
    out
}

/// Post the policy-bypass event of the merge `merge_oid` naming the `bypassed` rules.
async fn post_bypass(
    collab: &Collab<'_>,
    handle: &Repo,
    view: &PatchView,
    merge_oid: &str,
    bypassed: &[String],
) -> Result<String> {
    let oid = hex::decode(merge_oid).context("merge oid")?;
    Ok(collab
        .post_event(
            handle,
            &view.patch.target(),
            forge_core::rules::EventKind::PolicyBypass,
            Some(&bypass_value(bypassed)),
            Some(&oid),
        )
        .await?)
}

/// The error of a merge that landed while its policy-bypass record did not: the re-run with
/// `--override-policy` records the bypass alone ([`record_missing_bypass`]).
fn bypass_unrecorded(e: &anyhow::Error, number: u64, repo: &str) -> UserError {
    UserError::new(
        codes::PARTIAL,
        format!("PR #{number} is merged, but its policy bypass is not recorded"),
    )
    .cause(format!("posting the policy-bypass event failed: {e:#}"))
    .fix(format!(
        "record it: `dg pr merge {repo} {number} --override-policy --record-bypass` (writes the bypass event and nothing else)"
    ))
    .note("the merge stands; until the bypass is recorded, readers do not see that it bypassed the branch rules")
}

/// The merge of a merged PR that no policy-bypass event names, when it has one: `--record-bypass`
/// records the bypass its merge did not.
fn unrecorded_bypass_merge(view: &PatchView) -> Option<String> {
    let oid = forge_core::rules::transition::merge_transition(&view.log.transitions)?
        .oid
        .clone()
        .filter(|o| !o.is_empty())?;
    let recorded = policy_bypasses(view).iter().any(|b| {
        b.oid
            .as_deref()
            .is_some_and(|o| o.eq_ignore_ascii_case(&oid))
    });
    (!recorded).then_some(oid)
}

/// `dg pr merge --override-policy --record-bypass`: on a merged PR whose merge no bypass names,
/// judge the branch rules as a merge would, and record the ones not met as the merge's
/// policy-bypass event. Nothing to record when they are met now, or a bypass already names the
/// merge; refused for a PR not merged.
async fn record_missing_bypass(
    ctx: &Ctx,
    s: &Session,
    view: &PatchView,
    number: u64,
) -> Result<()> {
    if !view.state.merged {
        return Err(crate::errors::usage(format!(
            "PR #{number} is not merged: --record-bypass records the bypass of a merge that already landed"
        )));
    }
    let Some(oid) = unrecorded_bypass_merge(view) else {
        ctx.emit(
            json!({ "status": "already_merged", "pr": number, "merged": true, "bypassRecorded": false }),
            || println!("PR #{number} is merged, and its merge's policy bypass is already recorded (or it names no merge commit); nothing to do"),
        );
        return Ok(());
    };
    let oid = oid.as_str();
    let (handle, collab) = (&s.repo, s.collab());
    let MergeRights { bypassed, .. } =
        require_merge_rights(ctx, s, handle, view, None, true).await?;
    if bypassed.is_empty() {
        ctx.emit(
            json!({ "status": "already_merged", "pr": number, "merged": true, "bypassRecorded": false }),
            || println!("PR #{number} is already merged and its branch rules are met; no bypass to record"),
        );
        return Ok(());
    }
    let quote = crate::quote::event(bypass_value(&bypassed).len() as u64, false);
    ctx.confirm_or_cancel(&format!(
        "PR #{number} is merged ({}) without a record of its policy bypass. Record it ({})? ({})",
        short(oid),
        bypassed.join("; "),
        cost_line(quote, ctx.fiat_price())
    ))?;
    let before = s.balance().await;
    let id = post_bypass(&collab, handle, view, oid, &bypassed).await?;
    let spent = s.spent_since(before).await;
    let price = ctx.fiat_price();
    ctx.emit(
        json!({
            "status": "bypass_recorded",
            "pr": number,
            "mergeOid": oid,
            "eventId": id,
            "bypassedRules": bypassed,
            "cost": cost_json(spent, price),
        }),
        || {
            println!(
                "✓ recorded the policy bypass of PR #{number}'s merge ({}) in event {}",
                short(oid),
                short(&id)
            );
            println!("  cost: {}", cost_line(spent, price));
        },
    );
    Ok(())
}

/// The E-coded error for a failed merge step (conflicts are E105; the rest classify).
pub(crate) fn merge_failure(e: &anyhow::Error, number: u64, repo: &str) -> UserError {
    step_failure(e, number, repo, "merge failed", "no merge event was posted")
}

/// The E-coded error for a failed step of `goal` on PR `number`; `nothing` says what did not
/// happen (added to a helper's own error when it has no note of its own).
pub(crate) fn step_failure(
    e: &anyhow::Error,
    number: u64,
    repo: &str,
    goal: &str,
    nothing: &str,
) -> UserError {
    if let Some(u) = e.downcast_ref::<UserError>() {
        let u = u.clone();
        return if u.note.is_none() {
            u.note(format!("{nothing} for PR #{number}"))
        } else {
            u
        };
    }
    forge_core::user_error::classify(
        e.chain(),
        &forge_core::user_error::ErrorContext {
            goal: Some(goal),
            repo: Some(repo),
            ..Default::default()
        },
    )
    .note(format!("{nothing} for PR #{number}"))
}

/// The git side of a merge, done before its price is shown ([`build_merge_push`]).
struct MergeBuild {
    /// The throwaway repository holding the base, the head and the merge.
    scratch: tempfile::TempDir,
    /// The commit to push to the base; `None` when the base already holds the merge.
    target: Option<String>,
}

/// Fetch the base and the head into a throwaway repository and build the merge there
/// ([`build_merge`]). Nothing is pushed or paid for.
fn build_merge_push(
    ctx: &Ctx,
    handle: &Repo,
    view: &PatchView,
    how: &MergeHow<'_>,
    steps: &mut Steps,
) -> Result<MergeBuild> {
    let scratch = scratch_with_pr(ctx, handle, view)?;
    steps.ok(
        "fetch",
        format!(
            "base {} · head {}",
            view.base_tip.as_deref().map_or("(empty)", short),
            short(&view.head)
        ),
    );
    let target = build_merge(scratch.path(), handle, view, how, steps)?;
    Ok(MergeBuild { scratch, target })
}

/// Push the merge `target` built in `scratch` to the base branch (`url`), under `cap`.
fn push_merge(
    ctx: &Ctx,
    view: &PatchView,
    steps: &mut Steps,
    scratch: &tempfile::TempDir,
    url: &str,
    target: &str,
    cap: YesCap,
) -> Result<()> {
    let base_ref = &view.merge_base.ref_name;
    // Push to the base. The helper refuses a writer's push to a protected ref before paying
    // (E601 naming maintainer) and routes a maintainer's to `protectedRefUpdate`.
    push_to(
        scratch.path(),
        &push_argv(ctx, url, target, base_ref, cap),
        &git::dash_env_signing(ctx)?,
        "merge failed",
    )?;
    steps.ok("push", format!("{base_ref} → {}", short(target)));
    Ok(())
}

/// What git-remote-dash prices the push of `oid` to `dst` at `url` from `dir` at: a `--dry-run`
/// of it, which builds the pack and prices it as the push will (the storage policy, the browse
/// index it folds, the history index), and stores nothing. `None` when the dry run fails.
pub(crate) fn helper_price(ctx: &Ctx, dir: &Path, url: &str, oid: &str, dst: &str) -> Option<u64> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut argv: Vec<String> = Vec::new();
    for kv in git::storage_overrides(&cwd) {
        argv.extend(["-c".into(), kv]);
    }
    argv.extend(["push".into(), "--dry-run".into(), "--porcelain".into()]);
    if ctx.allow_archived {
        argv.extend(["-o".into(), "allow-archived".into()]);
    }
    argv.extend([url.to_string(), format!("{oid}:{dst}")]);
    let out = git::dash_env_signing(ctx)
        .and_then(|env| env.git_command())
        .ok()?
        .current_dir(dir)
        .args(&argv)
        .env("GIT_DASH_JSON", "1")
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        tracing::debug!(
            stderr = %String::from_utf8_lossy(&out.stderr),
            "the push's dry run failed; quoting it from the calibrated figures"
        );
        return None;
    }
    let report = forge_import::gitsync::parse_push(
        &String::from_utf8_lossy(&out.stdout),
        &String::from_utf8_lossy(&out.stderr),
    );
    let fallback = crate::storage::push_policy_in(&cwd).is_ok_and(|p| p.platform_fallback);
    Some(forge_import::gitsync::price_helper_estimate(report, fallback).est_credits)
}

/// Refuse a PR whose base ref or head could not safely reach git: the base must be a plain
/// branch (it becomes a refspec and a push destination), the head a hex commit id. Both are
/// document fields anyone could have written.
pub(crate) fn require_git_safe(view: &PatchView) -> Result<()> {
    git::require_branch_ref(&view.merge_base.ref_name)?;
    if !git::is_oid(&view.head) {
        anyhow::bail!(
            "the PR names a malformed head commit {:?}",
            safe(&view.head)
        );
    }
    Ok(())
}

/// A throwaway bare repository (removed when dropped).
pub(crate) fn scratch_repo() -> Result<tempfile::TempDir> {
    let scratch = tempfile::tempdir().context("creating a scratch directory")?;
    git::git(scratch.path(), &["init", "-q", "--bare"], &[])?;
    Ok(scratch)
}

/// The environment for fetching from a repository: the key is handed over only when it is
/// `private`, whose content needs it (a private repository cannot be forked, so a PR's source
/// repository is as private as its target). A public fetch never gets the key.
pub(crate) fn read_env(ctx: &Ctx, private: bool) -> Result<git::DashEnv<'_>> {
    if private {
        git::dash_env_signing(ctx)
    } else {
        Ok(git::dash_env(ctx))
    }
}

/// A scratch repository holding the PR's base branch and head ([`fetch_base_and_head`]).
pub(crate) fn scratch_with_pr(
    ctx: &Ctx,
    handle: &Repo,
    view: &PatchView,
) -> Result<tempfile::TempDir> {
    let scratch = scratch_repo()?;
    let private = handle.visibility == forge_core::rules::v2::Visibility::Private;
    fetch_base_and_head(scratch.path(), handle, view, &read_env(ctx, private)?)?;
    Ok(scratch)
}

/// Fetch the base branch (its whole history) and the PR head (from its source repository)
/// into the bare repository `dir`. The base ref and head are PR document fields anyone could
/// have written, and become a refspec here (and a push destination later): both are checked
/// first.
pub(crate) fn fetch_base_and_head(
    dir: &Path,
    handle: &Repo,
    view: &PatchView,
    env: &git::DashEnv<'_>,
) -> Result<()> {
    require_git_safe(view)?;
    if view.base_tip.is_some() {
        fetch_base(dir, handle, &view.merge_base.ref_name, env)?;
    }
    fetch_pr_head(dir, &view.patch.source_repo_id, &view.head, env)
}

/// Fetch `base_ref` of `handle` (a checked branch name) into `dir` as `refs/remotes/base/tip`.
pub(crate) fn fetch_base(
    dir: &Path,
    handle: &Repo,
    base_ref: &str,
    env: &git::DashEnv<'_>,
) -> Result<()> {
    git::git_dash(
        dir,
        &[
            "fetch",
            "-q",
            &format!("dash://{}", handle.id()),
            &format!("+{base_ref}:refs/remotes/base/tip"),
        ],
        env,
    )
    .context("fetching the base branch")?;
    Ok(())
}

/// Fetch the PR head `head` from its source repository `source_id` into `dir`, unless `dir` has it.
pub(crate) fn fetch_pr_head(
    dir: &Path,
    source_id: &str,
    head: &str,
    env: &git::DashEnv<'_>,
) -> Result<()> {
    if !git::has_object(dir, head) {
        // Refspec fixed by us: a PR's `sourceRefName` is attacker-chosen and never used as a
        // refspec. The helper downloads the repo's packs whatever is asked for.
        git::git_dash(
            dir,
            &[
                "fetch",
                "-q",
                &format!("dash://{source_id}"),
                "+refs/heads/*:refs/remotes/source/*",
            ],
            env,
        )
        .context("fetching the PR head from its source repository")?;
    }
    if !git::has_object(dir, head) {
        anyhow::bail!(
            "the PR head {} is not in its source repository (it may have been force-pushed away)",
            short(head)
        );
    }
    Ok(())
}

/// The repository's default branch, `None` when it cannot be read (or is not set).
async fn default_branch_of(s: &Session, handle: &Repo) -> Option<String> {
    forge_core::repo::RepoService::new(&s.client, &s.identity, &s.bridge)
        .read_default_branch(handle)
        .await
        .ok()
        .flatten()
}

/// Whether a merge's push from here stores its bytes on Platform, as [`push_argv`]'s push
/// resolves its storage: the current repository's `dash.storage` resolved against the storage
/// profiles (Platform when nothing is set), or a Platform fallback. A policy that cannot be read
/// or resolved counts as Platform, the dearer case.
pub(crate) fn merge_stores_on_platform() -> bool {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let Ok(policy) = crate::storage::push_policy_in(&cwd) else {
        return true;
    };
    let resolved = forge_core::storage::StorageProfiles::load()
        .ok()
        .and_then(|profiles| policy.resolve(&profiles).ok());
    policy.platform_fallback || resolved.is_none_or(|r| r.platform)
}

/// `git [-c storage…] [-c dash.confirm…] push -q <url> <oid>:<ref>`: the user's storage
/// settings, and `--yes` passed on to the helper's cost guard as `cap` allows ([`yes_args`]).
pub(crate) fn push_argv(ctx: &Ctx, url: &str, oid: &str, dst: &str, cap: YesCap) -> Vec<String> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    merge_push_argv(
        git::storage_overrides(&cwd),
        ctx.yes,
        cap.within(user_refuse_cap(&cwd)),
        ctx.allow_archived,
        url,
        &format!("{oid}:{dst}"),
    )
}

/// The E105 for a merge of `head` into `base` that has conflicts, naming the files.
pub(crate) fn conflict_error(
    dir: &Path,
    handle: &Repo,
    number: u32,
    base_ref: &str,
    base: &str,
    head: &str,
) -> anyhow::Error {
    let files = git::conflicted_paths(dir, base, head);
    let mut cause = format!(
        "a three-way merge of {} into {} has conflicts",
        short(head),
        short(base)
    );
    if !files.is_empty() {
        cause.push_str(" in ");
        cause.push_str(&files.join(", "));
    }
    UserError::new(
        codes::MERGE_CONFLICT,
        format!("merge failed: PR #{number} conflicts with {base_ref}"),
    )
    .cause(cause)
    .fix(format!(
        "`dg pr update-branch {} {number}` merges {base_ref} into the PR branch when it is clean; otherwise `dg pr checkout {} {number}`, merge {base_ref} into it and resolve, push it to the PR's branch, then `dg pr sync`",
        handle.display(),
        handle.display(),
    ))
    .note("nothing was pushed and no merge event was posted")
    .into()
}

/// `git rebase` of the PR head onto `base` in `dir`: the tip to push and how it was reached, or
/// `None` when every commit's change is already in the base (nothing to push).
fn build_rebase(
    dir: &Path,
    handle: &Repo,
    view: &PatchView,
    base: &str,
    committer: &[(String, String)],
    steps: &mut Steps,
) -> Result<Option<(String, &'static str)>> {
    let base_ref = &view.merge_base.ref_name;
    match git::rebase(dir, base, &view.head, committer)? {
        git::Rebased::Tip(tip) if tip == view.head => Ok(Some((tip, "fast-forward to"))),
        git::Rebased::Tip(tip) if tip == base => {
            steps.ok(
                "merge",
                format!("every commit's change is already in {base_ref}; nothing to push"),
            );
            Ok(None)
        }
        git::Rebased::Tip(tip) => Ok(Some((tip, "rebased; new tip"))),
        git::Rebased::Stopped { commit, paths } => Err(rebase_conflict_error(
            handle,
            view.patch.number,
            base_ref,
            &commit,
            &paths,
        )),
    }
}

/// The E105 for a rebase that stops at `commit` (conflicting in `paths`).
fn rebase_conflict_error(
    handle: &Repo,
    number: u32,
    base_ref: &str,
    commit: &str,
    paths: &[String],
) -> anyhow::Error {
    let mut cause = format!("commit {} does not apply cleanly", short(commit));
    if !paths.is_empty() {
        cause.push_str(" (conflicts in ");
        cause.push_str(&paths.join(", "));
        cause.push(')');
    }
    UserError::new(
        codes::MERGE_CONFLICT,
        format!("merge failed: PR #{number} does not rebase cleanly onto {base_ref}"),
    )
    .cause(cause)
    .fix(format!(
        "merge it without --rebase (a merge commit or --squash may still be clean), or `dg pr checkout {} {number}`, rebase it onto {base_ref} and resolve, push it to the PR's branch, then `dg pr sync`",
        handle.display(),
    ))
    .note("nothing was pushed and no merge event was posted")
    .into()
}

/// Decide and build the merge in `dir` (holding base and head): the commit to push to the
/// base, or `None` when the head is already in the base (nothing to push).
fn build_merge(
    dir: &Path,
    handle: &Repo,
    view: &PatchView,
    how: &MergeHow<'_>,
    steps: &mut Steps,
) -> Result<Option<String>> {
    let base_ref = &view.merge_base.ref_name;
    let head = &view.head;
    let base_tip = view.base_tip.as_deref();
    let plan = git::plan_merge(
        base_tip,
        head,
        base_tip.is_some_and(|b| git::is_ancestor(dir, head, b)),
        base_tip.is_some_and(|b| git::is_ancestor(dir, b, head)),
    );
    // --no-ff writes a merge commit (the merge-commit method), except onto an empty base, which
    // has nothing to merge into: the head becomes the branch.
    let no_ff = how.no_ff && base_tip.is_some();
    let method = match (&plan, how.method) {
        (MergePlan::AlreadyMerged { .. }, _) => None,
        (_, Method::Squash) => Some(METHOD_SQUASH),
        (_, Method::Rebase) => Some(METHOD_REBASE),
        (MergePlan::FastForward { .. }, Method::Merge) if no_ff => Some(METHOD_MERGE),
        (MergePlan::FastForward { .. }, Method::Merge) => Some(METHOD_FF),
        (MergePlan::MergeCommit { .. }, Method::Merge) => Some(METHOD_MERGE),
    };
    if let (Some(policy), Some(m)) = (how.policy, method) {
        let met = forge_core::rules::review::PolicyStatus::nothing_required();
        if let Some(u) = policy_refusal(
            policy,
            &met,
            Some(m),
            &handle.display(),
            u64::from(view.patch.number),
        ) {
            return Err(u.into());
        }
    }
    let conflict = |base: &str, head: &str| {
        conflict_error(dir, handle, view.patch.number, base_ref, base, head)
    };
    let author = || git::merge_author_here(how.signer);
    let (commit, detail) = match (&plan, how.method) {
        (MergePlan::AlreadyMerged { .. }, _) => {
            steps.ok("merge", format!("already in {base_ref}; nothing to push"));
            return Ok(None);
        }
        // Squash: one commit on the base tip whose tree is the merged tree (the head's own
        // tree when the base is behind it).
        (plan, Method::Squash) => {
            let tree = match plan {
                MergePlan::MergeCommit { base, head } => {
                    git::merge_tree(dir, base, head)?.ok_or_else(|| conflict(base, head))?
                }
                _ => git::git(dir, &["rev-parse", &format!("{head}^{{tree}}")], &[])?,
            };
            // The PR's author (its oldest commit's) authors the squash, the merger commits it,
            // as GitHub credits a squash (QW4-008); the browser merge does the same.
            let authors = git::authors(dir, base_tip, head).unwrap_or_default();
            let author = squash_identity(&authors, author());
            let message = match how.message {
                Some(m) => m.to_string(),
                // A members-only PR's title and body are for members: the public squash commit
                // names only its number (parity: forge-web `membersSquashMessage`).
                None if view.patch.audience != forge_core::rules::v2::Audience::Public => {
                    members_squash_message(view.patch.number, &authors, &author_line(&author))
                }
                None => squash_message(
                    &view.patch.title,
                    &view.patch.body,
                    view.patch.number,
                    &authors,
                    &author_line(&author),
                ),
            };
            let parents: Vec<&str> = base_tip.into_iter().collect();
            let c = git::commit_tree(dir, &tree, &parents, &message, &author)?;
            (c, "squash commit")
        }
        // Rebase: `git rebase --merge` of the head onto the base tip, as the browser replays it
        // (forge-web `lib/merge/rebase.ts`, held to git by its parity suite).
        (_, Method::Rebase) => match base_tip {
            // An empty base: the head becomes the branch.
            None => (head.clone(), "fast-forward to"),
            Some(base) => {
                let Some(built) = build_rebase(dir, handle, view, base, &author(), steps)? else {
                    return Ok(None);
                };
                built
            }
        },
        (MergePlan::FastForward { oid }, Method::Merge) if !no_ff => {
            if how.message.is_some() {
                return Err(crate::errors::usage(format!(
                    "PR #{} fast-forwards {base_ref}: no commit is written, so --message has nothing to set (add --no-ff to write a merge commit)",
                    view.patch.number
                )));
            }
            (oid.clone(), "fast-forward to")
        }
        // --no-ff onto a base the head descends from: the head's tree, parents base tip then head.
        (MergePlan::FastForward { oid }, Method::Merge) => {
            let base = base_tip.unwrap_or_default();
            let tree = git::git(dir, &["rev-parse", &format!("{oid}^{{tree}}")], &[])?;
            let message = merge_commit_message(view, how.message);
            let c = git::commit_tree(dir, &tree, &[base, oid], &message, &author())?;
            (c, "merge commit (--no-ff)")
        }
        (MergePlan::MergeCommit { base, head }, Method::Merge) => {
            let message = merge_commit_message(view, how.message);
            let c = git::merge_commit(dir, base, head, &message, &author())?
                .ok_or_else(|| conflict(base, head))?;
            (c, "merge commit")
        }
    };
    steps.ok("merge", format!("{detail} {}", short(&commit)));
    Ok(Some(commit))
}

/// The merge commit's message: `--message` as typed (review-parity M2), else the subject naming
/// the PR's source branch by its short name (`feature/x`, not `refs/heads/feature/x`), matching
/// the browser merge's format (`forge-web` `lib/merge/engine.ts` `mergeMessage`) and closer to
/// GitHub's `owner/branch` (Forge has no login to put before the branch), and the PR title.
fn merge_commit_message(view: &PatchView, message: Option<&str>) -> String {
    if let Some(m) = message {
        return m.to_string();
    }
    let source = view
        .patch
        .source_ref_name
        .as_deref()
        .map_or(view.head.as_str(), short_branch_name);
    // A members-only PR's title is for members: the public merge commit names only its number.
    if view.patch.audience != forge_core::rules::v2::Audience::Public {
        return format!("Merge pull request #{} from {}", view.patch.number, source);
    }
    format!(
        "Merge pull request #{} from {}\n\n{}",
        view.patch.number, source, view.patch.title
    )
}

/// `Name <email>` of a [`git::merge_author`] environment.
fn author_line(env: &[(String, String)]) -> String {
    let get = |k: &str| {
        env.iter()
            .find(|(key, _)| key == k)
            .map_or("", |(_, v)| v.as_str())
    };
    format!("{} <{}>", get("GIT_AUTHOR_NAME"), get("GIT_AUTHOR_EMAIL"))
}

/// The squash commit's identity environment (QW4-008): the first of `authors` (`Name <email>`,
/// oldest first: the PR's author) as `GIT_AUTHOR_*`, the merger (`merger`, a
/// [`git::merge_author`] environment) as `GIT_COMMITTER_*`; the merger as both when there is no
/// author or it is not an ident git accepts. Parity: forge-web `squashAuthor`.
pub(crate) fn squash_identity(
    authors: &[String],
    merger: Vec<(String, String)>,
) -> Vec<(String, String)> {
    let Some((name, email)) = authors.first().and_then(|a| parse_ident(a)) else {
        return merger;
    };
    merger
        .into_iter()
        .map(|(k, v)| match k.as_str() {
            "GIT_AUTHOR_NAME" => (k, name.clone()),
            "GIT_AUTHOR_EMAIL" => (k, email.clone()),
            _ => (k, v),
        })
        .collect()
}

/// git's `crud()` (ident.c; `.` is not one): what `strbuf_addstr_without_crud` strips from both
/// ends of an ident's name and email.
fn crud(c: char) -> bool {
    c <= ' ' || matches!(c, ',' | ':' | ';' | '<' | '>' | '"' | '\\' | '\'')
}

/// `Name <email>` as git writes it into a commit (crud stripped from both ends of each part), or
/// `None` when git would refuse it: a stray `<`, `>` or newline, or a part left empty. Parity:
/// forge-web `parseIdent`, so the CLI and the browser write the same author.
fn parse_ident(line: &str) -> Option<(String, String)> {
    let (name, rest) = line.split_once(" <")?;
    let email = rest.strip_suffix('>')?;
    if [name, email].iter().any(|v| v.contains(['<', '>', '\n'])) {
        return None;
    }
    let (name, email) = (name.trim_matches(crud), email.trim_matches(crud));
    (!name.is_empty() && !email.is_empty()).then(|| (name.to_string(), email.to_string()))
}

/// An author line in the form git writes it, for comparing two of them (the raw line when
/// unparsable).
fn canonical_ident(line: &str) -> String {
    parse_ident(line).map_or_else(|| line.to_string(), |(n, e)| format!("{n} <{e}>"))
}

/// A squash commit's message (review-parity M1): the PR title with its number, the body, and
/// a `Co-authored-by` trailer for each commit author other than the squash commit's own author
/// (`author`: [`squash_identity`]'s, compared as git writes both).
pub(crate) fn squash_message(
    title: &str,
    body: &str,
    number: u32,
    authors: &[String],
    author: &str,
) -> String {
    let mut m = format!("{title} (#{number})");
    if !body.trim().is_empty() {
        m.push_str("\n\n");
        m.push_str(body.trim_end());
    }
    let own = canonical_ident(author);
    let co: Vec<&String> = authors
        .iter()
        .filter(|a| canonical_ident(a) != own)
        .collect();
    if !co.is_empty() {
        m.push_str("\n\n");
        for a in co {
            m.push_str("Co-authored-by: ");
            m.push_str(a);
            m.push('\n');
        }
        m.truncate(m.trim_end().len());
    }
    m
}

/// A members-only PR's squash message: its number (`#N`) and the co-author trailers of the
/// squashed commits, never its title or body (they are for members; the commit is public).
/// Parity: forge-web `membersSquashMessage`.
pub(crate) fn members_squash_message(number: u32, authors: &[String], author: &str) -> String {
    let own = canonical_ident(author);
    let co: Vec<String> = authors
        .iter()
        .filter(|a| canonical_ident(a) != own)
        .map(|a| format!("Co-authored-by: {a}"))
        .collect();
    if co.is_empty() {
        format!("#{number}")
    } else {
        format!("#{number}\n\n{}", co.join("\n"))
    }
}

/// Run `git push` (`argv`) in `dir` for `goal` ("merge failed", "suggestions not applied"),
/// surfacing the helper's own E-coded error when it refused.
pub(crate) fn push_to(
    dir: &Path,
    argv: &[String],
    env: &git::DashEnv<'_>,
    goal: &str,
) -> Result<()> {
    let out = env
        .git_command()?
        .current_dir(dir)
        .args(argv)
        .stdin(std::process::Stdio::null())
        .output()
        .context("running git push")?;
    if out.status.success() {
        return Ok(());
    }
    Err(push_rejection(
        argv,
        &String::from_utf8_lossy(&out.stderr),
        goal,
    ))
}

/// The error of a failed `git push` run with `argv`, from its `stderr`: the helper's E-code and
/// headline when it printed one.
fn push_rejection(argv: &[String], stderr: &str, goal: &str) -> anyhow::Error {
    // The helper prints `dash: error: … [E601]` blocks; keep the code for the classifier.
    let mut lines: Vec<&str> = stderr
        .lines()
        .filter(|l| l.starts_with("dash: ") || l.starts_with("error:") || l.contains(" ! "))
        .collect();
    if lines.is_empty() {
        lines = stderr.lines().rev().take(4).collect::<Vec<_>>();
        lines.reverse();
    }
    let text = lines.join("\n");
    if let Some(code) = text
        .split(['[', ']'])
        .find(|t| t.len() == 4 && t.starts_with('E') && t[1..].bytes().all(|b| b.is_ascii_digit()))
    {
        let headline = text
            .lines()
            .find(|l| l.contains(code))
            .map_or("the push was rejected", |l| {
                l.trim_start_matches("dash: ").trim_start_matches("error: ")
            })
            .replace(&format!("[{code}]"), "")
            .trim()
            .to_string();
        let code = forge_core::user_error::catalogued(code).unwrap_or(codes::REJECTED);
        let u =
            UserError::new(code, format!("{goal}: {headline}")).cause(text.replace("dash: ", ""));
        // `--yes` capped the push at its quote ([`YesCap::Quoted`]) and the push costs more.
        let capped = argv.iter().any(|a| a == "dash.confirm=refuse");
        return if capped && code == codes::COST_GUARD {
            u.fix("`--yes` approves only the price the command quoted, and this push costs more: run it again without `--yes` to see the push's own price and confirm it")
        } else {
            u
        }
        .into();
    }
    anyhow::anyhow!("{goal}: git push failed: {text}")
}

// ---------------------------------------------------------------------------
// checkout / diff
// ---------------------------------------------------------------------------

/// Where a PR's pieces are: the source repo id, the head oid, the base ref, and the target
/// repo's id.
struct Located {
    source: String,
    head: String,
    base_ref: String,
    target: String,
    /// Whether the target repository is private (its fetches need the key).
    private: bool,
    /// A members-only PR from a members-only branch (its head is the real commit here).
    members: bool,
    /// Merged PRs only: what their merge recorded.
    merged: Option<MergedAt>,
}

/// A merged PR's recorded merge, which `dg pr diff` compares (#670): its base now contains the
/// head, so the diff starts from the tip the merge built on, as `dg pr verify` and the web judge it.
struct MergedAt {
    /// The base tip just before the merge, or `None` when no recorded merge names one.
    tip_before: Option<String>,
    /// The head as it was merged.
    head: String,
}

async fn locate(ctx: &Ctx, repo: &str, number: u64) -> Result<Located> {
    // a member's identity is loaded in a public repository, so a members-only PR opens
    let s = Reader::open_discussion(ctx, repo).await?;
    let target = s.repo.id().to_string();
    let collab = s.collab();
    let p = patch(&collab, &s.repo, repo, number).await?;
    // The PR's current head: its newest headUpdate, else the head it was opened with.
    let view = collab.patch_view(&s.repo, p).await?;
    // A members-only PR from a members-only branch names a blind: git needs the real commit
    // behind it, which only a member reads (DESIGN §4.4), and its fetch needs the key.
    let members = view.patch.from_members_only_branch();
    let head = if members {
        let real = collab.real_head(&s.repo, &view).await;
        if real.eq_ignore_ascii_case(&view.head) {
            return Err(members_key_needed(
                &s.repo,
                "check out a members-only pull request",
            ));
        }
        real
    } else {
        view.head.clone()
    };
    let merged = recorded_merge(&view, members, &head);
    let (source, base_ref) = (view.patch.source_repo_id, view.merge_base.ref_name);
    // Every field came from a document anyone could have written: check the shapes before
    // any of them reaches git.
    if !git::is_oid(&head) {
        anyhow::bail!("PR #{number} names a malformed head commit {head:?}");
    }
    if let Some(m) = &merged {
        for oid in m.tip_before.iter().chain([&m.head]) {
            if !git::is_oid(oid) {
                anyhow::bail!("PR #{number}'s merge names a malformed commit {oid:?}");
            }
        }
    }
    Ok(Located {
        source,
        head,
        base_ref,
        target,
        private: members || s.repo.visibility == forge_core::rules::v2::Visibility::Private,
        members,
        merged,
    })
}

/// The refusal for a members-only action this reader cannot take: no members key held (not a
/// member, locked, or no key shared yet).
pub(crate) fn members_key_needed(repo: &Repo, action: &str) -> anyhow::Error {
    UserError::new(
        codes::MEMBERS_ONLY,
        format!(
            "can't {action} in {}: your key for its members-only content isn't available",
            repo.display()
        ),
    )
    .fix("run `dg auth status`: its Private line says how to store your encryption key (a key protected by a passphrase needs a terminal, or DASH_FORGE_PASSPHRASE); then try again")
    .fix(format!(
        "if you are a member and no key was shared with you yet, ask a maintainer: `dg repo keys repair {}`",
        repo.display()
    ))
    .note("nothing was written")
    .into()
}

/// Fetch a PR head into the repository at `cwd` from `dash://<source>` (fixed refspec —
/// the PR's own `sourceRefName` is attacker-chosen and never used as one).
fn fetch_head(ctx: &Ctx, cwd: &Path, source: &str, head: &str, private: bool) -> Result<bool> {
    if source.is_empty() || git::has_object(cwd, head) {
        return Ok(false);
    }
    let url = format!("dash://{source}");
    git::git_dash(
        cwd,
        &[
            "fetch",
            "-q",
            &url,
            &format!("+refs/heads/*:refs/remotes/dash-pr/{source}/*"),
        ],
        &read_env(ctx, private)?,
    )
    .context("fetching the PR head from its source repository")?;
    Ok(true)
}

async fn checkout(ctx: &Ctx, repo: &str, number: u64) -> Result<()> {
    let Located {
        source,
        head,
        private,
        members,
        ..
    } = locate(ctx, repo, number).await?;
    let cwd = std::env::current_dir()?;
    if !git::git_ok(&cwd, &["rev-parse", "--git-dir"]) {
        return Err(UserError::new(
            codes::GIT_REPO,
            format!("dg pr checkout {repo} {number} needs a git repository to put the branch in"),
        )
        .fix(format!(
            "clone it first, then run this inside the clone: dg repo clone {repo}"
        ))
        .note("nothing was fetched")
        .into());
    }
    let fetched = fetch_head(ctx, &cwd, &source, &head, private)?;
    if !git::has_object(&cwd, &head) {
        return Err(crate::errors::not_found(
            format!(
                "PR #{number} head {} is not in its source repository",
                short(&head)
            ),
            format!("try `git fetch dash://{source}` by hand"),
        ));
    }
    let branch = format!("pr/{number}");
    let step = place_pr_branch(&cwd, &branch, &head)?;
    if members {
        // pushing it later stays members-only (D12's local intent)
        crate::branch::set_audience(&cwd, &branch, forge_core::rules::v2::Audience::Members)?;
    }
    let switched = !matches!(step, CheckoutStep::CreateOnly(_));
    ctx.emit(
        json!({
            "pr": number,
            "headOid": head,
            "branch": branch,
            "sourceRepoId": source,
            "fetched": fetched,
            "branchCreated": step != CheckoutStep::FastForward,
            "switched": switched,
        }),
        || match step {
            CheckoutStep::CreateAndSwitch => {
                println!("✓ switched to branch {branch} at {}", short(&head));
            }
            CheckoutStep::FastForward => {
                println!("✓ branch {branch} (checked out) at {}", short(&head));
            }
            CheckoutStep::CreateOnly(why) => {
                println!(
                    "✓ branch {branch} at {} (git switch {branch})",
                    short(&head)
                );
                println!("  not switched: {why}");
            }
        },
    );
    Ok(())
}

/// Point `branch` (`pr/<n>`) at `head` in the repository at `cwd` and switch to it when that
/// loses nothing ([`checkout_step`]).
fn place_pr_branch(cwd: &Path, branch: &str, head: &str) -> Result<CheckoutStep> {
    // A `pr/<n>` holding commits the PR head does not is left alone (as `gh pr checkout`
    // refuses a non-fast-forward): moving it would leave them only in the reflog.
    let local = format!("refs/heads/{branch}");
    if git::git_ok(cwd, &["rev-parse", "--verify", "-q", &local])
        && !git::is_ancestor(cwd, &local, head)
    {
        return Err(UserError::new(
            codes::GIT_REPO,
            format!(
                "branch {branch} has commits the PR head {} does not",
                short(head)
            ),
        )
        .cause("moving it to the PR head would drop them; nothing was changed")
        .fix(format!(
            "keep them under another name (`git branch -m {branch} {branch}-old`) or drop them \
             (`git branch -D {branch}`, from another branch), then run it again"
        ))
        .into());
    }
    // Tracked changes only: git refuses a switch that would overwrite an untracked file.
    let clean = git::git(cwd, &["status", "--porcelain", "--untracked-files=no"], &[])
        .is_ok_and(|out| out.is_empty());
    let current = git::current_branch(cwd);
    // A detached HEAD no ref holds would be left only in the reflog by a switch.
    let a_ref_holds_head = || {
        git::git(
            cwd,
            &[
                "for-each-ref",
                "--count=1",
                "--contains",
                "HEAD",
                "refs/heads",
                "refs/tags",
                "refs/remotes",
            ],
            &[],
        )
        .is_ok_and(|out| !out.is_empty())
    };
    let stay = if !clean {
        Some("the working tree has uncommitted changes")
    } else if current.is_none() && !a_ref_holds_head() {
        Some("HEAD is detached at a commit no branch or tag holds")
    } else if ignored_overwritten_by(cwd, head) {
        // git replaces an ignored file (a local `.env`, …) silently when a switch brings a
        // tracked file to its path.
        Some("the PR head tracks a path that is an ignored file here, which a switch would overwrite")
    } else {
        None
    };
    let step = checkout_step(current.as_deref(), branch, stay);
    if step == CheckoutStep::FastForward {
        // Never a real merge: the check above made the branch an ancestor of the head. An
        // ignored file in the way stops it instead of being overwritten.
        git::git(
            cwd,
            &["merge", "--ff-only", "--no-overwrite-ignore", "-q", head],
            &[],
        )
        .with_context(|| format!("moving {branch} (checked out) to the PR head"))?;
    } else {
        git::git(cwd, &["branch", "-f", branch, head], &[])
            .with_context(|| format!("creating branch {branch}"))?;
    }
    if step == CheckoutStep::CreateAndSwitch {
        git::git(cwd, &["switch", "-q", branch], &[]).with_context(|| {
            format!("switching to {branch} (it is created: git switch {branch})")
        })?;
    }
    Ok(step)
}

/// Whether checking out `head` would overwrite an ignored, untracked file of the working tree
/// at `cwd` (a path, or a directory holding one, that `head` tracks). `true` when either
/// listing fails: the caller then stays put.
fn ignored_overwritten_by(cwd: &Path, head: &str) -> bool {
    let listing = |args: &[&str]| -> Option<Vec<String>> {
        let out = git::git(cwd, args, &[]).ok()?;
        Some(
            out.split('\0')
                .filter(|p| !p.is_empty())
                .map(str::to_owned)
                .collect(),
        )
    };
    let (Some(ignored), Some(tracked)) = (
        listing(&[
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
        ]),
        listing(&["ls-tree", "-r", "-z", "--name-only", head]),
    ) else {
        return true;
    };
    overlaps(&ignored, &tracked)
}

/// Whether a path in `tracked` is, or lies under, an entry of `ignored` (a directory entry
/// ends in `/`), or an ignored file sits where `tracked` has a directory.
fn overlaps(ignored: &[String], tracked: &[String]) -> bool {
    // Sorted, so the paths under `dir/` are one range: a build tree's thousands of ignored
    // files cost a lookup each, not a scan of the tree.
    let tracked: std::collections::BTreeSet<&str> = tracked.iter().map(String::as_str).collect();
    ignored.iter().any(|i| {
        let dir = i.trim_end_matches('/');
        let under = format!("{dir}/");
        tracked.contains(dir)
            || tracked
                .range(under.as_str()..)
                .next()
                .is_some_and(|t| t.starts_with(&under))
    })
}

/// What `dg pr checkout` does with branch `pr/<n>`, as `gh pr checkout` does, never losing
/// work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CheckoutStep {
    /// Point the branch at the head and switch to it.
    CreateAndSwitch,
    /// Point the branch at the head, stay put, for this reason (uncommitted changes, …).
    CreateOnly(&'static str),
    /// The branch is checked out: fast-forward it (git refuses what would lose work).
    FastForward,
}

/// `stay`: why switching away from where the user is could lose work, if it could.
fn checkout_step(current: Option<&str>, branch: &str, stay: Option<&'static str>) -> CheckoutStep {
    match stay {
        _ if current == Some(branch) => CheckoutStep::FastForward,
        Some(why) => CheckoutStep::CreateOnly(why),
        None => CheckoutStep::CreateAndSwitch,
    }
}

async fn diff(ctx: &Ctx, repo: &str, number: u64) -> Result<()> {
    let Located {
        source,
        head,
        base_ref,
        target,
        private,
        merged,
        ..
    } = locate(ctx, repo, number).await?;
    git::require_branch_ref(&base_ref)?;
    let (cwd, _scratch) = diff_workdir(std::env::current_dir()?)?;
    let env = read_env(ctx, private)?;
    // The base as the target repository has it now, fetched fresh (its packs bring every tip it held).
    let base_local = format!("refs/remotes/dash-pr/base-{number}");
    let target_url = format!("dash://{target}");
    let fetched = git::git_dash(
        &cwd,
        &[
            "fetch",
            "-q",
            &target_url,
            &format!("+{base_ref}:{base_local}"),
        ],
        &env,
    );
    let plan = diff_plan(merged.as_ref());
    let head = merged.as_ref().map_or(head, |m| m.head.clone());
    if plan.from.is_empty() {
        fetched.context("fetching the base branch")?;
    } else if fetched.is_err() {
        // A merged PR's base branch may be deleted since: any branch brings the old tips.
        let _ = git::git_dash(
            &cwd,
            &[
                "fetch",
                "-q",
                &target_url,
                &format!("+refs/heads/*:refs/remotes/dash-pr/target-{number}/*"),
            ],
            &env,
        );
    }
    // A merged PR's source branch may be gone; its head usually came with the base.
    let head_fetch = fetch_head(ctx, &cwd, &source, &head, private);
    if merged.is_none() {
        head_fetch?;
    }
    let base = if plan.from.is_empty() {
        base_local
    } else {
        plan.from.clone()
    };
    for (what, oid) in [("head", &head), ("base tip before the merge", &base)] {
        if git::is_oid(oid) && !git::has_object(&cwd, oid) {
            return Err(crate::errors::not_found(
                format!("PR #{number}'s {what} {} could not be fetched", short(oid)),
                format!("try `git fetch dash://{target}` and `git fetch dash://{source}` by hand"),
            ));
        }
    }
    let range = format!("{base}...{head}");
    let text = git::git(&cwd, &["--no-pager", "diff", &range], &[])?;
    if let Some(note) = plan.note(number, &base_ref, text.is_empty()) {
        if !ctx.json {
            eprintln!("{note}");
        }
    }
    ctx.emit(
        json!({
            "pr": number,
            "range": range,
            "comparedWith": plan.compared,
            "diffAvailable": true,
            "diff": text,
        }),
        || println!("{text}"),
    );
    Ok(())
}

/// Where `dg pr diff` starts its comparison (#670).
#[derive(Debug, PartialEq, Eq)]
struct DiffPlan {
    /// The base commit to compare from, or `""` for the base branch as it is now.
    from: String,
    /// `"base"` (open), `"tipBeforeMerge"` (merged), or `"baseNow"` (merged, no recorded tip).
    compared: &'static str,
}

impl DiffPlan {
    fn note(&self, number: u64, base_ref: &str, empty: bool) -> Option<String> {
        match self.compared {
            "tipBeforeMerge" => Some(format!(
                "PR #{number} is merged: showing its changes against {} as it was just before the merge ({})",
                short_branch_name(base_ref),
                short(&self.from)
            )),
            "baseNow" if empty => Some(format!(
                "PR #{number} is merged, but its merge records no earlier base tip to compare from, so its diff against {} as it is now is empty (`dg pr verify` checks what the merge brought in)",
                short_branch_name(base_ref)
            )),
            _ => None,
        }
    }
}

/// `view`'s recorded merge, when it is merged. `head` is its current head (the real one for a
/// members-only PR, whose head in the review fold is blinded).
fn recorded_merge(view: &PatchView, members: bool, head: &str) -> Option<MergedAt> {
    view.state.merged.then(|| MergedAt {
        tip_before: verify::checkable_merge(view)
            .map(|m| view.tip_before(&m))
            .filter(|t| !t.is_empty()),
        head: (!members)
            .then(|| verify::merged_head(view))
            .flatten()
            .unwrap_or_else(|| head.to_string()),
    })
}

/// The comparison for a PR: an open one from the base fetched now, a merged one from the tip
/// its merge built on, when recorded.
fn diff_plan(merged: Option<&MergedAt>) -> DiffPlan {
    match merged.map(|m| m.tip_before.as_ref()) {
        None => DiffPlan {
            from: String::new(),
            compared: "base",
        },
        Some(Some(before)) => DiffPlan {
            from: before.clone(),
            compared: "tipBeforeMerge",
        },
        Some(None) => DiffPlan {
            from: String::new(),
            compared: "baseNow",
        },
    }
}

/// Where `dg pr diff` fetches and diffs: the git repository at `cwd`, which keeps the objects
/// for next time, or a scratch one when `cwd` is not in a repository (as `gh pr diff` runs anywhere).
fn diff_workdir(cwd: PathBuf) -> Result<(PathBuf, Option<tempfile::TempDir>)> {
    if git::git_ok(&cwd, &["rev-parse", "--git-dir"]) {
        return Ok((cwd, None));
    }
    let scratch = scratch_repo()?;
    Ok((scratch.path().to_path_buf(), Some(scratch)))
}

/// The role of `r`'s reviewer when `r` is a member's approve or request changes that does not
/// count for their role (Read or Triage access, D15), judged for this review: what a stale client
/// wrote, shown with "(Read access; doesn't count)".
fn uncounted_role(
    oracle: &forge_core::rules::v2::RoleOracle,
    r: &forge_core::collab::v2::Review,
) -> Option<Role> {
    use forge_core::rules::Verdict;
    if !matches!(r.verdict, Verdict::Approve | Verdict::RequestChanges) {
        return None;
    }
    threads::member_without_verdict(oracle, &r.reviewer, r.created_at)
}

#[cfg(test)]
pub(crate) mod tests {
    /// `dg pr create` on the default branch is refused with the way to a branch of its own.
    #[test]
    fn a_pull_request_into_its_own_branch_is_refused() {
        use forge_core::rules::v2::Visibility;
        let repo = |visibility| forge_core::scope::RepoRef {
            forge: forge_core::network::ForgeIds::test_forge(),
            repo_id: "R".into(),
            owner_id: "o".into(),
            name: "r".into(),
            visibility,
        };
        let e = super::from_its_own_base("refs/heads/main", &repo(Visibility::Public));
        assert_eq!((e.code, e.exit_code()), ("E201", 2));
        assert!(e.message.ends_with("main is the branch it would go into"));
        assert!(e.fix[0].contains("git switch -c <branch>"), "{:?}", e.fix);
        assert!(e.fix[1].contains("dg repo fork"), "{:?}", e.fix);
        // a private repository can't be forked
        let e = super::from_its_own_base("refs/heads/main", &repo(Visibility::Private));
        assert!(!e.render("", false).contains("fork"), "{e:?}");
    }

    use super::*;

    pub(crate) fn view_with(base: &str, head: &str) -> PatchView {
        let patch = Patch {
            number: 1,
            document_id: "d".into(),
            repo_id: "r".into(),
            author: "a".into(),
            title: "t".into(),
            body: String::new(),
            base_ref_name: base.into(),
            source_repo_id: "s".into(),
            source_ref_name: Some("refs/heads/f".into()),
            head_oid: head.into(),
            patch_manifest_hash: None,
            created_at: 0,
            imported: None,
            upstream_number: None,
            audience: forge_core::rules::v2::Audience::Public,
            letter: None,
            while_private: None,
            real_head: None,
        };
        PatchView {
            state: forge_core::rules::PrState::default(),
            head: head.into(),
            review: forge_core::rules::v2::fold_pr_review_v2(
                &[],
                &[],
                "a",
                head,
                &std::collections::BTreeSet::new(),
            ),
            merge_base: forge_core::rules::v2::MergeBase {
                ref_name: base.into(),
                since: 0,
                retargeted: false,
            },
            base_tip: Some("1".repeat(40)),
            head_on_base: false,
            base_tips: std::collections::BTreeSet::new(),
            base_history: Vec::new(),
            log: forge_core::collab::v2::TargetLog::default(),
            patch,
        }
    }

    /// A merge whose policy-bypass record failed fails the command (E106, not a ✓ and exit 0),
    /// and names the re-run that records it; that re-run finds the merge no bypass names.
    #[test]
    fn an_unrecorded_bypass_fails_the_merge_with_the_rerun_that_records_it() {
        let e = bypass_unrecorded(&anyhow::anyhow!("40120: refused"), 4, "alice/project");
        assert_eq!(e.code, codes::PARTIAL);
        let text = format!("{e:?}");
        assert!(
            text.contains("PR #4 is merged, but its policy bypass is not recorded"),
            "{text}"
        );
        assert!(text.contains("40120: refused"), "{text}");
        assert!(
            text.contains("dg pr merge alice/project 4 --override-policy"),
            "{text}"
        );

        let oid = "ab".repeat(20);
        let mut v = view_with("refs/heads/main", &"2".repeat(40));
        // Not merged: no merge to record a bypass for.
        assert_eq!(unrecorded_bypass_merge(&v), None);
        v.log.transitions.push(
            serde_json::from_value(
                json!({ "kind": forge_core::rules::transition::PR_MERGE, "oid": oid }),
            )
            .unwrap(),
        );
        assert_eq!(unrecorded_bypass_merge(&v).as_deref(), Some(oid.as_str()));
        // A bypass naming another commit is not this merge's.
        let bypass = |named: &str| forge_core::rules::Event {
            id: "e".into(),
            target_id: "d".into(),
            kind: forge_core::rules::EventKind::PolicyBypass,
            actor: "m".into(),
            value: Some("required approvals: 0 of 1".into()),
            oid: Some(named.into()),
            ref_id: None,
            created_at: 1,
        };
        v.log.events.push(bypass(&"cd".repeat(20)));
        assert_eq!(unrecorded_bypass_merge(&v).as_deref(), Some(oid.as_str()));
        // Recorded (in any case of hex): nothing left to record.
        v.log.events.push(bypass(&oid.to_ascii_uppercase()));
        assert_eq!(unrecorded_bypass_merge(&v), None);
    }

    /// MIXE-13: the refusal sends a members-only base to git, not back to `dg publish`.
    #[test]
    fn a_members_only_pr_is_published_or_merged_with_git_never_in_a_circle() {
        let e = members_merge_refusal(7, "alice/project");
        let text = format!("{e:?}");
        assert!(text.contains("PR #7 is from a members-only branch: it is published, not merged"));
        assert!(text.contains("dg publish --pr 7"));
        assert!(text.contains("into a public base"));
        assert!(text.contains(
            "into a members-only base, merge PR #7 with git (git merge, git push). Forge can't mark it merged yet"
        ));
        assert!(!text.contains("dg pr merge"));
    }

    /// QW-036: an open PR from the same source branch into the same base (after a retarget)
    /// is a duplicate; a closed one, another branch, source or base is not.
    #[test]
    fn a_duplicate_is_an_open_pr_from_the_same_branch_into_the_same_base() {
        let head = "a".repeat(40);
        let v = view_with("refs/heads/main", &head);
        assert!(v.state.open, "a fresh PrState is open");
        assert!(same_head_and_base(
            &v,
            "s",
            "refs/heads/f",
            "refs/heads/main"
        ));
        assert!(!same_head_and_base(
            &v,
            "s",
            "refs/heads/g",
            "refs/heads/main"
        ));
        assert!(!same_head_and_base(
            &v,
            "fork",
            "refs/heads/f",
            "refs/heads/main"
        ));
        assert!(!same_head_and_base(
            &v,
            "s",
            "refs/heads/f",
            "refs/heads/dev"
        ));
        let mut retargeted = view_with("refs/heads/main", &head);
        retargeted.merge_base = forge_core::rules::v2::MergeBase {
            ref_name: "dev".into(),
            since: 1,
            retargeted: true,
        };
        assert!(same_head_and_base(
            &retargeted,
            "s",
            "refs/heads/f",
            "refs/heads/dev"
        ));
        assert!(!same_head_and_base(
            &retargeted,
            "s",
            "refs/heads/f",
            "refs/heads/main"
        ));
        let mut closed = view_with("refs/heads/main", &head);
        closed.state.open = false;
        assert!(!same_head_and_base(
            &closed,
            "s",
            "refs/heads/f",
            "refs/heads/main"
        ));
    }

    /// QW3-021: the merge prompt names the linked issues it closes.
    #[test]
    fn the_merge_prompt_names_the_issues_it_closes() {
        let t = |n: u32| {
            (
                n,
                forge_core::collab::v2::Target {
                    kind: forge_core::collab::v2::TargetKind::Issue,
                    id: format!("issue-{n}"),
                    number: n,
                    author: String::new(),
                },
            )
        };
        assert_eq!(closes_phrase(&[]), "");
        assert_eq!(closes_phrase(&[t(1)]), ", then closes issue #1");
        assert_eq!(closes_phrase(&[t(1), t(3)]), ", then closes issues #1, #3");
    }

    /// `dg pr list` / `dg pr view` show an open draft (state code 8) as `draft`, not `open`
    /// (it used to fall through to the `open` branch and read as a plain open PR). A closed
    /// draft (code 9) still reads as `closed`, matching the web's `pullStatus` precedence.
    #[test]
    fn state_label_shows_an_open_draft_as_draft() {
        let ok = "2".repeat(40);
        let with = |merged: bool, open: bool, draft: bool| {
            let mut v = view_with("refs/heads/main", &ok);
            v.state.merged = merged;
            v.state.open = open;
            v.state.draft = draft;
            v
        };
        assert_eq!(state_label(&with(false, true, false)), "open");
        assert_eq!(state_label(&with(false, true, true)), "draft");
        assert_eq!(state_label(&with(false, false, true)), "closed");
        assert_eq!(state_label(&with(false, false, false)), "closed");
        assert_eq!(state_label(&with(true, false, false)), "merged");
    }

    /// Run git in `dir` for a test fixture (no signing, fixed identity), returning stdout.
    fn fixture_git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.org"])
            .args([
                "-c",
                "commit.gpgsign=false",
                "-c",
                "init.defaultBranch=main",
            ])
            .args(args)
            .output()
            .expect("git");
        assert!(out.status.success(), "git {args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    #[test]
    fn diff_workdir_uses_the_repository_it_is_in_or_a_scratch_one() {
        let (repo, _) = checkout_fixture();
        let (dir, scratch) = diff_workdir(repo.path().to_path_buf()).unwrap();
        assert_eq!(dir, repo.path());
        assert!(scratch.is_none());

        let outside = tempfile::tempdir().unwrap();
        if git::git_ok(outside.path(), &["rev-parse", "--git-dir"]) {
            return;
        }
        let (dir, scratch) = diff_workdir(outside.path().to_path_buf()).unwrap();
        assert_ne!(dir, outside.path());
        assert_eq!(dir, scratch.as_ref().unwrap().path());
        assert!(git::git_ok(&dir, &["rev-parse", "--git-dir"]));
    }

    /// #670: a merged PR (fast-forwarded into its base, which moved on since) diffs from the base
    /// tip its merge built on, against the head as merged; the base as it is now gives nothing.
    #[test]
    fn a_merged_pr_diffs_from_the_tip_before_its_merge() {
        let (repo, head) = checkout_fixture();
        let d = repo.path();
        let before = fixture_git(d, &["rev-parse", "main"]);
        fixture_git(d, &["merge", "-q", "--ff-only", &head]);
        std::fs::write(d.join("later.txt"), "after the merge\n").unwrap();
        fixture_git(d, &["add", "later.txt"]);
        fixture_git(d, &["commit", "-q", "-m", "later"]);
        let now = fixture_git(d, &["rev-parse", "main"]);

        let mut v = view_with("refs/heads/main", &head);
        assert!(recorded_merge(&v, false, &head).is_none());
        assert_eq!(diff_plan(None).compared, "base");
        v.state.merged = true;
        v.state.merge_on_base = Some(true);
        v.base_history = vec![before.clone(), head.clone(), now];
        v.log.transitions.push(
            serde_json::from_value(
                json!({ "kind": forge_core::rules::transition::PR_MERGE, "oid": head }),
            )
            .unwrap(),
        );
        let m = recorded_merge(&v, false, &head).unwrap();
        assert_eq!(m.tip_before.as_deref(), Some(before.as_str()));
        assert_eq!(m.head, head);
        let plan = diff_plan(Some(&m));
        assert_eq!(plan.compared, "tipBeforeMerge");
        let diff = |range: &str| fixture_git(d, &["--no-pager", "diff", range]);
        assert_eq!(
            diff(&format!("main...{head}")),
            "",
            "the bug: the base now has the head"
        );
        let text = diff(&format!("{}...{head}", plan.from));
        assert!(text.contains("pr.txt"), "{text}");
        assert!(!text.contains("later.txt"), "{text}");
        assert!(plan
            .note(3, "refs/heads/main", false)
            .unwrap()
            .contains("PR #3 is merged"));

        // A merge whose commit was never a tip of the base names no earlier tip: say so.
        v.base_history.clear();
        let m = recorded_merge(&v, false, &head).unwrap();
        let plan = diff_plan(Some(&m));
        assert_eq!((plan.from.as_str(), plan.compared), ("", "baseNow"));
        assert!(plan
            .note(3, "refs/heads/main", true)
            .unwrap()
            .contains("dg pr verify"));
        assert!(plan.note(3, "refs/heads/main", false).is_none());
    }

    /// A repository on `main` (one commit) with a PR head one commit ahead of it that adds
    /// `pr.txt`; returns the repository and the head oid.
    fn checkout_fixture() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        fixture_git(d, &["init", "-q"]);
        std::fs::write(d.join("a.txt"), "a\n").unwrap();
        fixture_git(d, &["add", "a.txt"]);
        fixture_git(d, &["commit", "-q", "-m", "base"]);
        fixture_git(d, &["switch", "-q", "-c", "work"]);
        std::fs::write(d.join("pr.txt"), "from the PR\n").unwrap();
        fixture_git(d, &["add", "pr.txt"]);
        fixture_git(d, &["commit", "-q", "-m", "head"]);
        let head = fixture_git(d, &["rev-parse", "HEAD"]);
        fixture_git(d, &["switch", "-q", "main"]);
        fixture_git(d, &["branch", "-q", "-D", "work"]);
        (dir, head)
    }

    /// The real git work of `dg pr checkout`, against temp repositories: it switches from a
    /// clean tree, and never loses uncommitted changes, ignored files, extra commits on
    /// `pr/<n>` or an unheld detached HEAD.
    #[test]
    fn place_pr_branch_never_loses_work() {
        let at = |d: &Path, r: &str| fixture_git(d, &["rev-parse", r]);
        // Clean: created and switched to.
        let (dir, head) = checkout_fixture();
        let d = dir.path();
        assert_eq!(
            place_pr_branch(d, "pr/7", &head).unwrap(),
            CheckoutStep::CreateAndSwitch
        );
        assert_eq!(git::current_branch(d).as_deref(), Some("pr/7"));
        assert_eq!(at(d, "pr/7"), head);

        // Already on pr/7, behind the head: fast-forwarded.
        fixture_git(d, &["reset", "-q", "--hard", "HEAD~1"]);
        assert_eq!(
            place_pr_branch(d, "pr/7", &head).unwrap(),
            CheckoutStep::FastForward
        );
        assert_eq!(at(d, "HEAD"), head);

        // Uncommitted tracked change: the branch is placed, the tree and branch stay.
        let (dir, head) = checkout_fixture();
        let d = dir.path();
        std::fs::write(d.join("a.txt"), "edited\n").unwrap();
        assert!(matches!(
            place_pr_branch(d, "pr/7", &head).unwrap(),
            CheckoutStep::CreateOnly(_)
        ));
        assert_eq!(git::current_branch(d).as_deref(), Some("main"));
        assert_eq!(
            std::fs::read_to_string(d.join("a.txt")).unwrap(),
            "edited\n"
        );
        assert_eq!(at(d, "pr/7"), head);

        // An ignored file at a path the head tracks: not switched, the file is kept.
        let (dir, head) = checkout_fixture();
        let d = dir.path();
        std::fs::write(d.join(".git/info/exclude"), "pr.txt\n").unwrap();
        std::fs::write(d.join("pr.txt"), "my local secret\n").unwrap();
        assert!(matches!(
            place_pr_branch(d, "pr/7", &head).unwrap(),
            CheckoutStep::CreateOnly(_)
        ));
        assert_eq!(git::current_branch(d).as_deref(), Some("main"));
        assert_eq!(
            std::fs::read_to_string(d.join("pr.txt")).unwrap(),
            "my local secret\n"
        );

        // pr/7 holds a commit the head does not: refused, nothing moves.
        let (dir, head) = checkout_fixture();
        let d = dir.path();
        fixture_git(d, &["switch", "-q", "-c", "pr/7"]);
        std::fs::write(d.join("mine.txt"), "mine\n").unwrap();
        fixture_git(d, &["add", "mine.txt"]);
        fixture_git(d, &["commit", "-q", "-m", "mine"]);
        let mine = at(d, "pr/7");
        fixture_git(d, &["switch", "-q", "main"]);
        assert!(place_pr_branch(d, "pr/7", &head).is_err());
        assert_eq!(at(d, "pr/7"), mine);

        // A detached HEAD at a commit no ref holds: not switched away from.
        let (dir, head) = checkout_fixture();
        let d = dir.path();
        fixture_git(d, &["switch", "-q", "--detach"]);
        std::fs::write(d.join("loose.txt"), "loose\n").unwrap();
        fixture_git(d, &["add", "loose.txt"]);
        fixture_git(d, &["commit", "-q", "-m", "loose"]);
        let loose = at(d, "HEAD");
        assert!(matches!(
            place_pr_branch(d, "pr/7", &head).unwrap(),
            CheckoutStep::CreateOnly(_)
        ));
        assert_eq!(at(d, "HEAD"), loose);
    }

    #[test]
    fn an_ignored_path_overlaps_a_tracked_file_or_directory() {
        let s = |v: &[&str]| v.iter().map(ToString::to_string).collect::<Vec<_>>();
        let tracked = s(&["src/main.rs", "config/app.toml", "README.md"]);
        assert!(overlaps(&s(&["README.md"]), &tracked));
        assert!(overlaps(&s(&["config/"]), &tracked));
        assert!(overlaps(&s(&["src"]), &tracked)); // an ignored file where the head has a dir
        assert!(!overlaps(&s(&["target/", "src.bak", "READ"]), &tracked));
    }

    /// QW-083: `dg pr checkout` switches to `pr/<n>` as `gh pr checkout` does, but only from
    /// a clean working tree; already on it, it fast-forwards instead of failing.
    #[test]
    fn checkout_switches_only_from_a_clean_tree() {
        let dirty = Some("the working tree has uncommitted changes");
        assert_eq!(
            checkout_step(Some("main"), "pr/7", None),
            CheckoutStep::CreateAndSwitch
        );
        assert_eq!(
            checkout_step(None, "pr/7", None),
            CheckoutStep::CreateAndSwitch
        );
        assert_eq!(
            checkout_step(Some("main"), "pr/7", dirty),
            CheckoutStep::CreateOnly("the working tree has uncommitted changes")
        );
        assert_eq!(
            checkout_step(Some("pr/7"), "pr/7", dirty),
            CheckoutStep::FastForward
        );
        assert_eq!(
            checkout_step(Some("pr/71"), "pr/7", None),
            CheckoutStep::CreateAndSwitch
        );
    }

    /// JSON's `"state"` field stays a stable three-value enum (`open`/`closed`/`merged`) even
    /// for a draft, since `"draft"` is already its own boolean field: an open draft must keep
    /// matching `dg pr list --state open --json | jq 'select(.state=="open")'`, unlike the
    /// plain-text label which collapses it to `draft` ([`state_label_shows_an_open_draft_as_draft`]).
    #[test]
    fn state_field_never_reports_draft() {
        let ok = "2".repeat(40);
        let with = |merged: bool, open: bool, draft: bool| {
            let mut v = view_with("refs/heads/main", &ok);
            v.state.merged = merged;
            v.state.open = open;
            v.state.draft = draft;
            v
        };
        assert_eq!(state_field(&with(false, true, false)), "open");
        assert_eq!(state_field(&with(false, true, true)), "open");
        assert_eq!(state_field(&with(false, false, true)), "closed");
        assert_eq!(state_field(&with(false, false, false)), "closed");
        assert_eq!(state_field(&with(true, false, false)), "merged");
    }

    /// A merge is recorded only from an open, ready PR (`c3_mergedAfter`): a draft or closed
    /// PR is refused before anything is pushed to the base.
    #[test]
    fn only_an_open_ready_pr_is_merged() {
        let ok = "2".repeat(40);
        let with = |open: bool, draft: bool| {
            let mut v = view_with("refs/heads/main", &ok);
            v.state.open = open;
            v.state.draft = draft;
            v
        };
        assert!(refuse_unmergeable(&with(true, false), 3).is_ok());
        let draft = refuse_unmergeable(&with(true, true), 3).unwrap_err();
        assert!(format!("{draft:#}").contains("it is a draft"), "{draft:#}");
        let closed = refuse_unmergeable(&with(false, false), 3).unwrap_err();
        assert!(format!("{closed:#}").contains("it is closed"), "{closed:#}");
        assert!(refuse_unmergeable(&with(false, true), 3).is_err());
    }

    /// `update-branch`, `suggestion apply`, `merge` and `commits` all fetch through
    /// `fetch_base_and_head`: a malformed base or head is refused before any git runs.
    #[test]
    fn a_malformed_base_or_head_never_reaches_git() {
        let ok = "2".repeat(40);
        assert!(require_git_safe(&view_with("refs/heads/main", &ok)).is_ok());
        for bad in [
            "+refs/heads/x:refs/heads/main",
            "refs/heads/*",
            "refs/tags/v1",
            "main",
            "refs/heads/-x --upload-pack=evil",
            "refs/heads/a\nb",
        ] {
            assert!(require_git_safe(&view_with(bad, &ok)).is_err(), "{bad:?}");
            let dir = tempfile::tempdir().unwrap();
            let err = fetch_base_and_head(
                dir.path(),
                &dummy_repo(),
                &view_with(bad, &ok),
                &git::DashEnv::default(),
            )
            .unwrap_err();
            assert!(
                format!("{err:#}").contains("not a plain branch"),
                "{bad:?}: {err:#}"
            );
        }
        assert!(require_git_safe(&view_with("refs/heads/main", "HEAD~1")).is_err());
    }

    fn dummy_repo() -> Repo {
        Repo {
            forge: forge_core::network::ForgeIds::test_forge(),
            repo_id: "r".into(),
            owner_id: "o".into(),
            name: "n".into(),
            visibility: forge_core::rules::v2::Visibility::Public,
        }
    }

    fn policy(need: u32, maintainers: bool, methods: u8) -> forge_core::rules::review::Policy {
        forge_core::rules::review::Policy {
            required_approvals: need,
            approver_role: u8::from(maintainers),
            require_checks: false,
            merge_methods: methods,
            ..Default::default()
        }
    }

    fn status(have: u32, need: u32) -> forge_core::rules::review::PolicyStatus {
        forge_core::rules::review::PolicyStatus {
            met: have >= need,
            have,
            need,
            blocked_by: Vec::new(),
        }
    }

    #[test]
    fn unmet_rules_refuse_everyone_and_a_bypass_names_them_but_keeps_the_methods() {
        let unmet = || {
            Ok(Some((
                policy(1, true, METHOD_SQUASH),
                Ok((status(0, 1), None)),
            )))
        };
        // No override: refused (a maintainer too; QW-001).
        let e = judge_policy(unmet(), None, false, None, "o/r", 7)
            .err()
            .unwrap();
        assert!(format!("{e:#}").contains("0 of 1 required approval from maintainers"));
        // The override bypasses the approvals, and names them for the record.
        let r = judge_policy(unmet(), None, true, None, "o/r", 7).unwrap();
        assert_eq!(
            r.bypassed,
            ["required approvals: 0 of 1 (maintainers only)"]
        );
        assert!(r.policy.is_some());
        // …but not the allowed merge methods, and does not claim it would.
        let e = judge_policy(unmet(), None, true, Some(METHOD_FF), "o/r", 7)
            .err()
            .unwrap();
        let u = e.downcast_ref::<UserError>().unwrap().to_json().to_string();
        assert!(u.contains("does not allow this merge method"), "{u}");
        assert!(u.contains("does not lift it"), "{u}");
        assert!(!u.contains("can merge anyway"), "{u}");
        // A met policy is no bypass, override or not.
        let met = || Ok(Some((policy(1, false, 0), Ok((status(1, 1), None)))));
        assert!(judge_policy(met(), None, true, None, "o/r", 7)
            .unwrap()
            .bypassed
            .is_empty());
        // The policy read but not its approvals or checks: refused without the override; with
        // it, the method rule still holds and the record says what could not be read.
        let blind = || {
            Ok(Some((
                policy(1, false, METHOD_SQUASH),
                Err(anyhow::anyhow!("down")),
            )))
        };
        assert!(judge_policy(blind(), None, false, None, "o/r", 7).is_err());
        assert!(judge_policy(blind(), None, true, Some(METHOD_MERGE), "o/r", 7).is_err());
        let r = judge_policy(blind(), None, true, Some(METHOD_SQUASH), "o/r", 7).unwrap();
        assert_eq!(r.bypassed, [STANDING_UNREAD]);
        // An unreadable policy refuses without the override (a maintainer too), and is named with it.
        assert!(judge_policy(Err(anyhow::anyhow!("down")), None, false, None, "o/r", 7).is_err());
        let r = judge_policy(Err(anyhow::anyhow!("down")), None, true, None, "o/r", 7).unwrap();
        assert_eq!(r.bypassed, [POLICY_UNREAD]);
    }

    fn owner_check(pending: &[(&str, bool)], unreadable: bool) -> owners::CodeOwnerCheck {
        use forge_core::rules::codeowners::{CodeOwnerStatus, PendingFile};
        owners::CodeOwnerCheck {
            status: CodeOwnerStatus {
                met: pending.is_empty() && !unreadable,
                unreadable,
                pending: pending
                    .iter()
                    .map(|(path, approvable)| PendingFile {
                        path: (*path).to_string(),
                        owners: vec!["@alice".to_string()],
                        approvable: *approvable,
                    })
                    .collect(),
            },
            unread: unreadable.then(|| "git fetch failed".to_string()),
        }
    }

    fn refusal(e: &anyhow::Error) -> serde_json::Value {
        e.downcast_ref::<UserError>().unwrap().to_json()["error"].clone()
    }

    #[test]
    fn one_refusal_names_the_code_owners_with_the_other_rules() {
        let owed = owner_check(&[("src/a.rs", true)], false);
        let short = || Ok(Some((policy(1, false, 0), Ok((status(0, 1), None)))));
        // Approvals short and a code owner pending: one E804 naming both.
        let e = judge_policy(short(), Some(&owed), false, None, "o/r", 7)
            .err()
            .unwrap();
        let u = refusal(&e);
        assert_eq!(
            u["cause"],
            "required approvals: 0 of 1; code owner approval: src/a.rs (@alice)"
        );
        assert!(
            u["fix"].to_string().contains("ask an owner of each file"),
            "{u}"
        );
        // Every way to meet the rules comes first; the maintainer's bypass last.
        let fixes: Vec<&str> = u["fix"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|f| f.as_str())
            .collect();
        assert_eq!(fixes.len(), 3, "{u}");
        assert!(fixes[0].starts_with("get the missing approvals"), "{u}");
        assert!(fixes[1].starts_with("ask an owner of each file"), "{u}");
        assert!(fixes[2].contains("--override-policy"), "{u}");
        // Approvals met: the code owner refusal alone.
        let met = || Ok(Some((policy(1, false, 0), Ok((status(1, 1), None)))));
        let e = judge_policy(met(), Some(&owed), false, None, "o/r", 7)
            .err()
            .unwrap();
        let u = refusal(&e);
        assert_eq!(u["cause"], "code owner approval: src/a.rs (@alice)");
        assert!(u["message"]
            .to_string()
            .contains("needs a code owner's approval"));
        // The override bypasses them all, and the record names them all.
        let r = judge_policy(short(), Some(&owed), true, None, "o/r", 7).unwrap();
        assert_eq!(
            r.bypassed,
            [
                "required approvals: 0 of 1",
                "code owner approval: src/a.rs (@alice)"
            ]
        );
        // Met code owners change nothing.
        let none = owner_check(&[], false);
        assert!(judge_policy(met(), Some(&none), false, None, "o/r", 7).is_ok());
        // A merge method refusal stands alone.
        let squash = || {
            Ok(Some((
                policy(0, false, METHOD_SQUASH),
                Ok((status(0, 0), None)),
            )))
        };
        let e = judge_policy(squash(), Some(&owed), false, Some(METHOD_FF), "o/r", 7)
            .err()
            .unwrap();
        assert!(!refusal(&e)["cause"].to_string().contains("code owner"));
    }

    #[test]
    fn the_code_owner_refusal_is_worded_for_each_case() {
        let fixes = |c: &owners::CodeOwnerCheck| {
            code_owners_refusal(c, "o/r", 7).to_json()["error"].clone()
        };
        // Unreadable: retry, and why; not "ask an owner".
        let u = fixes(&owner_check(&[], true));
        assert!(
            u["message"].to_string().contains("could not be checked"),
            "{u}"
        );
        let f = u["fix"].to_string();
        assert!(f.contains("retry") && f.contains("git fetch failed"), "{u}");
        assert!(!f.contains("ask an owner"), "{u}");
        // No owner can approve: fix CODEOWNERS; not "ask an owner".
        let u = fixes(&owner_check(&[("ops/x", false)], false));
        let f = u["fix"].to_string();
        assert!(
            f.contains("no owner of ops/x can approve") && f.contains("Fix CODEOWNERS"),
            "{u}"
        );
        assert!(!f.contains("ask an owner"), "{u}");
        // Many: the first few by name.
        let many: Vec<String> = (0..5).map(|i| format!("f{i}")).collect();
        let many: Vec<(&str, bool)> = many.iter().map(|f| (f.as_str(), false)).collect();
        let u = fixes(&owner_check(&many, false));
        assert!(
            u["fix"]
                .to_string()
                .contains("no owner of f0, f1, f2 and 2 more can approve"),
            "{u}"
        );
        // Both kinds: both fixes, and the override.
        let u = fixes(&owner_check(&[("src/a.rs", true), ("ops/x", false)], false));
        let f = u["fix"].to_string();
        assert!(
            f.contains("ask an owner of src/a.rs (named") && f.contains("no owner of ops/x"),
            "{u}"
        );
        // Not "each file": ops/x has no owner who can approve.
        assert!(!f.contains("each file"), "{u}");
        assert!(f.contains("--override-policy"), "{u}");
    }

    #[test]
    fn view_never_calls_a_code_owner_policy_met() {
        assert_eq!(policy_met(&[], false), Some(true));
        assert_eq!(policy_met(&[], true), None);
        assert_eq!(
            policy_met(&["required approvals: 0 of 1".into()], true),
            Some(false)
        );
    }

    #[test]
    fn named_required_checks_are_judged_without_require_checks() {
        // Parity with the web merge box and `checks_state`: a named required check must pass
        // even when `requireChecks` is off.
        let mut p = policy(0, false, 0);
        assert!(!checks_judged(&p));
        p.required_checks = vec!["build".into()];
        assert!(checks_judged(&p));
        let p = forge_core::rules::review::Policy {
            require_checks: true,
            ..policy(0, false, 0)
        };
        assert!(checks_judged(&p));
    }

    #[test]
    fn a_bypass_names_every_unmet_rule_as_the_web_does() {
        use forge_core::rules::v2::{CheckState, ChecksState, RequiredCheck};
        let checks = ChecksState {
            required: vec![
                RequiredCheck {
                    name: "build".into(),
                    state: CheckState::Missing,
                    run_id: None,
                },
                RequiredCheck {
                    name: "lint".into(),
                    state: CheckState::Passed,
                    run_id: Some("x".into()),
                },
            ],
            met: false,
            untrusted: 0,
        };
        assert_eq!(
            unmet_rules(&policy(1, true, 0), &status(0, 1), Some(&checks)),
            [
                "required approvals: 0 of 1 (maintainers only)",
                "required check `build`: missing"
            ]
        );
        assert!(unmet_rules(&policy(1, false, 0), &status(1, 1), None).is_empty());
        let no_runs = ChecksState {
            required: vec![],
            met: false,
            untrusted: 0,
        };
        assert_eq!(
            unmet_rules(&policy(0, false, 0), &status(0, 0), Some(&no_runs)),
            ["required checks: none reported on the head"]
        );
        // The bypass event's value: the rules, `; `-joined (the web's `bypassValue`).
        assert_eq!(
            bypass_value(&[
                "required approvals: 0 of 1".to_string(),
                "required check `lint`: failing".to_string()
            ]),
            "required approvals: 0 of 1; required check `lint`: failing"
        );
    }

    #[test]
    fn merge_warns_of_checks_not_passing_that_the_policy_did_not_judge() {
        use forge_core::rules::v2::{CheckState, ChecksState, RequiredCheck};
        let check = |name: &str, state| RequiredCheck {
            name: name.into(),
            state,
            run_id: Some("r".into()),
        };
        let state = ChecksState {
            required: vec![
                check("build", CheckState::Passed),
                check("e2e", CheckState::Pending),
                check("lint", CheckState::Failing),
            ],
            met: false,
            untrusted: 0,
        };
        let none = std::collections::BTreeSet::new();
        assert_eq!(
            not_passing_words(&state, &none),
            ["e2e pending", "lint failing"]
        );
        // a required check is the policy's to refuse (or a bypass's to record)
        let judged = std::collections::BTreeSet::from(["lint"]);
        assert_eq!(not_passing_words(&state, &judged), ["e2e pending"]);
        assert_eq!(plural_checks(1), "1 check is");
        assert_eq!(plural_checks(2), "2 checks are");
    }

    #[test]
    fn view_names_each_required_check_after_the_approvals() {
        use forge_core::rules::v2::{CheckState, ChecksState, RequiredCheck};
        let state = ChecksState {
            required: vec![
                RequiredCheck {
                    name: "build".into(),
                    state: CheckState::Passed,
                    run_id: None,
                },
                RequiredCheck {
                    name: "lint".into(),
                    state: CheckState::Failing,
                    run_id: None,
                },
            ],
            met: false,
            untrusted: 0,
        };
        assert_eq!(
            checks_words(&Ok(Some(state))).as_deref(),
            Some("build passed, lint failing")
        );
        assert_eq!(checks_words(&Ok(None)), None);
        assert_eq!(
            checks_words(&Err("x".into())).as_deref(),
            Some("could not be read")
        );
    }

    #[test]
    fn a_bypass_value_fits_the_event_and_counts_what_does_not() {
        let rules: Vec<String> = (0..10)
            .map(|i| format!("required check `check-number-{i}`: missing"))
            .collect();
        let v = bypass_value(&rules);
        assert!(v.chars().count() <= 120, "{v}");
        assert!(
            v.starts_with("required check `check-number-0`: missing; "),
            "{v}"
        );
        assert!(v.ends_with(" (+8 more)"), "{v}");
        // one rule longer than the value: cut, and still counted
        let long = vec!["x".repeat(200)];
        let v = bypass_value(&long);
        assert!(v.chars().count() == 120 && v.ends_with('…'), "{v}");
        assert_eq!(bypass_value(&[]), "the branch rules");
    }

    #[test]
    fn an_unmet_policy_refuses_the_merge_with_e804() {
        let u = policy_refusal(&policy(2, true, 0), &status(1, 2), None, "o/r", 7).unwrap();
        assert_eq!((u.code, u.exit_code()), ("E804", 8));
        let text = u.to_json().to_string();
        assert!(
            text.contains("1 of 2 required approvals from maintainers"),
            "{text}"
        );
        assert!(text.contains("--override-policy"), "{text}");
        assert!(
            text.contains("Forge apps enforce the branch policy"),
            "{text}"
        );
        assert!(policy_refusal(&policy(2, false, 0), &status(2, 2), None, "o/r", 7).is_none());
    }

    #[test]
    fn required_checks_that_do_not_all_pass_refuse_the_merge_with_e804() {
        use forge_core::rules::v2::{
            checks_state, CheckRunRow, ChecksPolicy, Membership, Role, RoleOracle,
        };
        let head = "ab".repeat(20);
        let run =
            |id: &str, by: &str, at: u64, status: &str, conclusion: Option<&str>| CheckRunRow {
                id: id.into(),
                head_oid: head.clone(),
                name: "build".into(),
                status: status.into(),
                conclusion: conclusion.map(Into::into),
                reporter: by.into(),
                created_at: at,
                updated_at: None,
            };
        let oracle = RoleOracle::new(vec![Membership {
            identity: "m".into(),
            role: Role::Writer,
            created_at: 0,
        }]);
        let runners = std::collections::BTreeSet::from(["r".to_string()]);
        let policy = ChecksPolicy {
            require_checks: true,
            ..ChecksPolicy::default()
        };
        // The runner's newer failing run decides it, over the writer's older passing one.
        let runs = [
            run("1", "m", 1, "completed", Some("success")),
            run("2", "r", 2, "completed", Some("failure")),
        ];
        let state = checks_state(&runs, &head, &oracle, &runners, &policy);
        let u = checks_refusal(&state, "o/r", 7).unwrap();
        assert_eq!(u.code, "E804");
        assert!(u.to_json().to_string().contains("build failing"), "{u:?}");
        // A stranger's newer passing run changes nothing.
        let runs = [
            run("2", "r", 2, "completed", Some("failure")),
            run("3", "x", 3, "completed", Some("success")),
        ];
        assert!(checks_refusal(
            &checks_state(&runs, &head, &oracle, &runners, &policy),
            "o/r",
            7
        )
        .is_some());
        // No run at all: refused.
        assert!(checks_refusal(
            &checks_state(&[], &head, &oracle, &runners, &policy),
            "o/r",
            7
        )
        .is_some_and(|u| u
            .cause
            .as_deref()
            .is_some_and(|c| c.contains("no member or runner"))));
        // Passing: merge allowed.
        let runs = [run("4", "r", 4, "completed", Some("success"))];
        assert!(checks_refusal(
            &checks_state(&runs, &head, &oracle, &runners, &policy),
            "o/r",
            7
        )
        .is_none());
    }

    #[test]
    fn a_disallowed_merge_method_refuses_with_e804() {
        // squash only: a fast-forward and a merge commit are refused, 0 allows any.
        let squash = policy(0, false, 4);
        assert!(policy_refusal(&squash, &status(0, 0), Some(METHOD_FF), "o/r", 1).is_some());
        assert!(policy_refusal(&squash, &status(0, 0), Some(METHOD_MERGE), "o/r", 1).is_some());
        assert!(policy_refusal(&squash, &status(0, 0), Some(4), "o/r", 1).is_none());
        assert!(policy_refusal(
            &policy(0, false, 0),
            &status(0, 0),
            Some(METHOD_MERGE),
            "o/r",
            1
        )
        .is_none());
        assert!(policy_refusal(
            &policy(0, false, METHOD_FF),
            &status(0, 0),
            Some(METHOD_FF),
            "o/r",
            1
        )
        .is_none());
    }

    #[test]
    fn the_e804_fix_follows_what_is_missing() {
        let method = policy_refusal(
            &policy(0, false, 4),
            &status(0, 0),
            Some(METHOD_FF),
            "o/r",
            1,
        )
        .unwrap();
        let text = method.to_json().to_string();
        assert!(
            text.contains("choose an allowed merge method") && !text.contains("missing approvals"),
            "{text}"
        );
        let approvals =
            policy_refusal(&policy(1, false, 0), &status(0, 1), None, "o/r", 1).unwrap();
        assert!(approvals
            .to_json()
            .to_string()
            .contains("missing approvals"));
    }

    #[test]
    fn a_merge_push_passes_allow_archived_through_to_the_helper() {
        let argv = merge_push_argv(
            vec!["dash.storage=platform".into()],
            true,
            YesCap::Unquoted,
            true,
            "dash://R",
            "abc:refs/heads/main",
        );
        assert_eq!(
            argv,
            [
                "-c",
                "dash.storage=platform",
                "-c",
                "dash.confirm=never",
                "push",
                "-q",
                "-o",
                "allow-archived",
                "dash://R",
                "abc:refs/heads/main"
            ]
        );
        let plain = merge_push_argv(
            Vec::new(),
            false,
            YesCap::Quoted(1),
            false,
            "dash://R",
            "abc:refs/heads/main",
        );
        assert_eq!(plain, ["push", "-q", "dash://R", "abc:refs/heads/main"]);
    }

    /// `dg pr merge --yes` approves the quoted push, not any push: the helper gets the quote as
    /// its hard cap (`dash.confirm=refuse`, never `never`), rounded up to the threshold's 10⁻⁸
    /// DASH so the quoted price itself passes.
    #[test]
    fn yes_hands_the_helper_the_quote_as_its_cap() {
        let quote = crate::quote::merge_push(crate::quote::MergePush {
            history_index: true,
            platform_bytes: true,
            uploads_pack: true,
        });
        let argv = merge_push_argv(
            Vec::new(),
            true,
            YesCap::Quoted(quote),
            false,
            "dash://R",
            "abc:refs/heads/main",
        );
        assert_eq!(
            &argv[..4],
            [
                "-c",
                "dash.confirm=refuse",
                "-c",
                &format!("dash.costWarnThreshold={}", crate::quote::cap_dash(quote))
            ]
        );
        assert!(!argv.iter().any(|a| a == "dash.confirm=never"));
        // The cap, read back as the helper reads it, admits the quote and nothing above it.
        let t: f64 = crate::quote::cap_dash(quote).parse().unwrap();
        let dash = |c: u64| forge_core::repo::credits_to_dash(c);
        assert!(dash(quote) <= t);
        assert!(dash(quote.next_multiple_of(1_000) + 1_000) > t);
        assert_eq!(yes_args(false, YesCap::Quoted(quote)), Vec::<String>::new());
        assert_eq!(
            yes_args(true, YesCap::Unquoted),
            ["-c", "dash.confirm=never"]
        );
        // A cap the user set (`dash.confirm=refuse`) is kept: the smaller of the two, and never
        // turned off where the command quotes nothing.
        assert_eq!(YesCap::Quoted(500).within(Some(300)), YesCap::Quoted(300));
        assert_eq!(YesCap::Quoted(200).within(Some(300)), YesCap::Quoted(200));
        assert_eq!(YesCap::Quoted(200).within(None), YesCap::Quoted(200));
        assert_eq!(YesCap::Unquoted.within(Some(300)), YesCap::Quoted(300));
        assert_eq!(YesCap::Unquoted.within(None), YesCap::Unquoted);
        // A push over the cap is refused by the helper (E801), and the error says what `--yes`
        // approved and how to see the real price.
        let stderr = "dash: error: push stopped by the cost guard [E801]\ndash:   cause: this push would cost ~0.02 DASH, above dash.costWarnThreshold (0.0092); no terminal to confirm on\n";
        let e = push_rejection(&argv, stderr, "merge failed");
        let u = e.downcast_ref::<UserError>().unwrap();
        assert_eq!(u.code, codes::COST_GUARD);
        assert!(
            u.fix
                .iter()
                .any(|f| f.contains("run it again without `--yes`")),
            "{u:?}"
        );
        // Not capped (no --yes): the helper's own advice stands alone.
        let plain = merge_push_argv(
            Vec::new(),
            false,
            YesCap::Quoted(quote),
            false,
            "dash://R",
            "a:b",
        );
        let e = push_rejection(&plain, stderr, "merge failed");
        assert!(e.downcast_ref::<UserError>().unwrap().fix.is_empty());
    }

    #[test]
    fn an_archived_repo_refuses_writes_with_e606() {
        let u = crate::common::archived_refusal("o/r", "issue not created");
        assert_eq!((u.code, u.exit_code()), ("E606", 6));
        // QW-082: it read "issue not created refused: …"
        assert_eq!(u.message, "issue not created: o/r is archived");
        let text = u.to_json().to_string();
        assert!(
            text.contains("--allow-archived") && text.contains("dg repo unarchive o/r"),
            "{text}"
        );
    }

    #[test]
    fn a_squash_message_credits_every_other_author() {
        let m = squash_message(
            "Add x",
            "Body\n",
            7,
            &["A <a@x>".into(), "Me <me@x>".into(), "B <b@x>".into()],
            "Me <me@x>",
        );
        assert_eq!(
            m,
            "Add x (#7)\n\nBody\n\nCo-authored-by: A <a@x>\nCo-authored-by: B <b@x>"
        );
        assert_eq!(squash_message("T", "", 1, &[], "Me <m>"), "T (#1)");
        // a members-only PR: its number and the co-authors only, never its title or body
        assert_eq!(members_squash_message(4, &[], "Me <m>"), "#4");
        let mut members = view_with("refs/heads/main", &"2".repeat(40));
        members.patch.audience = forge_core::rules::v2::Audience::Members;
        assert_eq!(
            merge_commit_message(&members, None),
            "Merge pull request #1 from f"
        );
        assert_eq!(
            merge_commit_message(&view_with("refs/heads/main", &"2".repeat(40)), None),
            "Merge pull request #1 from f\n\nt"
        );
        assert_eq!(
            members_squash_message(4, &["Me <m>".into(), "Ann <a@x>".into()], "Me <m>"),
            "#4\n\nCo-authored-by: Ann <a@x>"
        );
    }

    #[test]
    fn files_changed_on_both_sides_are_named_as_unchecked() {
        assert_eq!(
            unchecked_clause(&["CHANGELOG.md".to_string()]),
            "1 file changed on both sides (CHANGELOG.md) was not checked for this PR's change"
        );
        let many: Vec<String> = ["a", "b", "c", "d", "e"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        assert_eq!(
            unchecked_clause(&many),
            "5 files changed on both sides (a, b, c and 2 more) were not checked for this PR's change"
        );
    }

    #[test]
    fn a_bypass_is_named_in_the_merge_confirmation() {
        assert_eq!(bypass_clause(&[]), "");
        let c = bypass_clause(&[
            "required approvals: 0 of 1".to_string(),
            "required check `build`: missing".to_string(),
        ]);
        assert!(
            c.contains("records a policy bypass on the PR that nobody can delete"),
            "{c}"
        );
        assert!(
            c.contains("(required approvals: 0 of 1; required check `build`: missing)"),
            "{c}"
        );
    }

    /// QW4-048: E804 for missing approvals names the unmet required checks too.
    #[test]
    fn an_approvals_refusal_names_the_unmet_checks_too() {
        use forge_core::rules::v2::{CheckState, ChecksState, RequiredCheck};
        let policy = forge_core::rules::review::Policy {
            required_approvals: 1,
            require_checks: true,
            required_checks: vec!["build".into()],
            ..Default::default()
        };
        let status = forge_core::rules::review::PolicyStatus {
            met: false,
            have: 0,
            need: 1,
            blocked_by: Vec::new(),
        };
        let checks = ChecksState {
            required: vec![RequiredCheck {
                name: "build".into(),
                state: CheckState::Missing,
                run_id: None,
            }],
            met: false,
            untrusted: 0,
        };
        let u = policy_refusal(&policy, &status, None, "o/r", 4).unwrap();
        let u = name_every_unmet_rule(u, &policy, &status, Some(&checks), "o/r", 4);
        assert_eq!(
            u.cause.as_deref(),
            Some("required approvals: 0 of 1; required check `build`: missing")
        );
        assert!(
            u.fix.iter().any(|f| f.contains("dg pr checks o/r 4")),
            "{u:?}"
        );
        // Checks met: the approvals alone, as before.
        let met = ChecksState {
            met: true,
            ..checks
        };
        let u = policy_refusal(&policy, &status, None, "o/r", 4).unwrap();
        let u = name_every_unmet_rule(u, &policy, &status, Some(&met), "o/r", 4);
        assert_eq!(u.cause.as_deref(), Some("0 of 1 required approval"));
    }

    #[test]
    fn a_squash_is_authored_by_the_pr_author_and_committed_by_the_merger() {
        let merger = || {
            [
                ("GIT_AUTHOR_NAME", "Me"),
                ("GIT_AUTHOR_EMAIL", "me@x"),
                ("GIT_COMMITTER_NAME", "Me"),
                ("GIT_COMMITTER_EMAIL", "me@x"),
            ]
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect::<Vec<_>>()
        };
        let env = squash_identity(&["A Person <a@x>".into(), "B <b@x>".into()], merger());
        assert_eq!(author_line(&env), "A Person <a@x>");
        assert!(env.contains(&("GIT_COMMITTER_NAME".into(), "Me".into())));
        assert!(env.contains(&("GIT_COMMITTER_EMAIL".into(), "me@x".into())));
        // No author, or one git would refuse: the merger is both.
        assert_eq!(squash_identity(&[], merger()), merger());
        assert_eq!(
            squash_identity(&["Bad <x> <b@x>".into()], merger()),
            merger()
        );
        assert_eq!(squash_identity(&[" <b@x>".into()], merger()), merger());
        assert_eq!(squash_identity(&[",; <b@x>".into()], merger()), merger());
        // As git writes it (crud stripped from both ends), so dg and the browser agree.
        let env = squash_identity(&[" John Doe, <\"j@x\">".into()], merger());
        assert_eq!(author_line(&env), "John Doe <j@x>");
        let env = squash_identity(&["A Jr. <j@x>".into()], merger());
        assert_eq!(author_line(&env), "A Jr. <j@x>");
        // The author is not listed again as a co-author, whatever spacing their line has.
        assert_eq!(
            squash_message(
                "T",
                "",
                1,
                &["A  <a@x>".into(), "B <b@x>".into()],
                "A <a@x>"
            ),
            "T (#1)\n\nCo-authored-by: B <b@x>"
        );
    }

    /// A bare scratch repository with commits written by plumbing: `commit(files, parents)`
    /// returns the oid of a commit whose tree holds `files` (`path`, `content`).
    struct Scratch(tempfile::TempDir);

    impl Scratch {
        fn new() -> Self {
            Self(scratch_repo().unwrap())
        }
        fn dir(&self) -> &Path {
            self.0.path()
        }
        fn commit(&self, files: &[(&str, &str)], parents: &[&str]) -> String {
            let index = tempfile::NamedTempFile::new().unwrap();
            let env = [(
                "GIT_INDEX_FILE".to_string(),
                index.path().to_string_lossy().into_owned(),
            )];
            git::git(self.dir(), &["read-tree", "--empty"], &env).unwrap();
            for (path, content) in files {
                let oid = git::hash_blob(self.dir(), content.as_bytes()).unwrap();
                git::git(
                    self.dir(),
                    &[
                        "update-index",
                        "--add",
                        "--cacheinfo",
                        &format!("100644,{oid},{path}"),
                    ],
                    &env,
                )
                .unwrap();
            }
            let tree = git::git(self.dir(), &["write-tree"], &env).unwrap();
            let who = [
                ("GIT_AUTHOR_NAME", "A"),
                ("GIT_AUTHOR_EMAIL", "a@x"),
                ("GIT_AUTHOR_DATE", "@1700000000 +0000"),
                ("GIT_COMMITTER_NAME", "A"),
                ("GIT_COMMITTER_EMAIL", "a@x"),
                ("GIT_COMMITTER_DATE", "@1700000000 +0000"),
            ]
            .map(|(k, v)| (k.to_string(), v.to_string()));
            git::commit_tree(self.dir(), &tree, parents, "c", &who).unwrap()
        }
        fn show(&self, rev: &str, format: &str) -> String {
            git::git(
                self.dir(),
                &["log", "-1", &format!("--format={format}"), rev],
                &[],
            )
            .unwrap()
        }
    }

    fn build(s: &Scratch, base: &str, head: &str, how: &MergeHow<'_>) -> Result<Option<String>> {
        let mut view = view_with("refs/heads/main", head);
        view.base_tip = Some(base.to_string());
        build_merge(s.dir(), &dummy_repo(), &view, how, &mut Steps::new(true))
    }

    /// Review-parity M1 (P1-2): `--rebase` replays the PR's commits on the base with `git rebase`
    /// (authors and messages kept), fast-forwards a linear head already on the base, skips a
    /// commit whose change the base already has, refuses a conflict naming the commit and paths,
    /// and is the rebase method a branch policy is checked against.
    #[test]
    fn a_rebase_replays_the_commits_and_refuses_a_conflict() {
        if !git::git_ok(Path::new("."), &["--version"]) {
            return;
        }
        let s = Scratch::new();
        let root = s.commit(&[("a.txt", "a\n"), ("b.txt", "b\n")], &[]);
        let base = s.commit(&[("a.txt", "A\n"), ("b.txt", "b\n")], &[&root]);
        let one = s.commit(&[("a.txt", "a\n"), ("b.txt", "B\n")], &[&root]);
        let two = s.commit(
            &[("a.txt", "a\n"), ("b.txt", "B\n"), ("c.txt", "c\n")],
            &[&one],
        );
        let how = MergeHow {
            method: Method::Rebase,
            message: None,
            no_ff: false,
            signer: "signer-identity-id",
            policy: None,
        };
        let tip = build(&s, &base, &two, &how).unwrap().unwrap();
        assert_ne!(tip, two);
        assert_eq!(s.show(&format!("{tip}~2"), "%H"), base);
        assert_eq!(s.show(&tip, "%an <%ae> %B"), "A <a@x> c");
        let files = git::git(s.dir(), &["ls-tree", "--name-only", &tip], &[]).unwrap();
        assert_eq!(files, "a.txt\nb.txt\nc.txt");
        assert_eq!(
            git::git(s.dir(), &["show", &format!("{tip}:a.txt")], &[]).unwrap(),
            "A"
        );

        // A linear head already on the base tip: fast-forwarded unchanged.
        let ahead = s.commit(&[("a.txt", "A\n"), ("b.txt", "B\n")], &[&base]);
        assert_eq!(build(&s, &base, &ahead, &how).unwrap(), Some(ahead.clone()));

        // The base already made the same change: git skips that commit (by patch-id).
        let other = s.commit(&[("a.txt", "a\n"), ("b.txt", "b\n"), ("e", "")], &[&root]);
        let dup = s.commit(&[("a.txt", "A\n"), ("b.txt", "b\n"), ("e", "")], &[&other]);
        let tip = build(&s, &base, &dup, &how).unwrap().unwrap();
        assert_eq!(s.show(&format!("{tip}~1"), "%H"), base);

        // A conflict: refused, naming the commit and the path.
        let clash = s.commit(&[("a.txt", "x\n"), ("b.txt", "b\n")], &[&root]);
        let err = format!("{:#}", build(&s, &base, &clash, &how).unwrap_err());
        assert!(err.contains("does not rebase cleanly"), "{err}");
        let cause = format!("{:?}", build(&s, &base, &clash, &how).unwrap_err());
        assert!(
            cause.contains("a.txt") && cause.contains(&clash[..7]),
            "{cause}"
        );

        // The rebase method (8): a policy allowing merge commits only refuses it.
        let merges_only = policy(0, false, METHOD_MERGE);
        let refused = build(
            &s,
            &base,
            &two,
            &MergeHow {
                policy: Some(&merges_only),
                ..how
            },
        )
        .unwrap_err();
        assert!(
            format!("{refused:#}").contains("merge method"),
            "{refused:#}"
        );
    }

    /// Review-parity M2: `--message` sets the merge commit's message (as the browser's merge box
    /// does), `--no-ff` writes a merge commit where the base could fast-forward, and `--message`
    /// on a fast-forward (which writes no commit) is refused rather than dropped.
    #[test]
    fn the_merge_commit_message_is_editable_and_no_ff_writes_one() {
        if !git::git_ok(Path::new("."), &["--version"]) {
            return;
        }
        let s = Scratch::new();
        let root = s.commit(&[("a.txt", "a\n"), ("b.txt", "b\n")], &[]);
        let base = s.commit(&[("a.txt", "A\n"), ("b.txt", "b\n")], &[&root]);
        let head = s.commit(&[("a.txt", "a\n"), ("b.txt", "B\n")], &[&root]);
        let how = |message, no_ff| MergeHow {
            method: Method::Merge,
            message,
            no_ff,
            signer: "signer-identity-id",
            policy: None,
        };
        let c = build(&s, &base, &head, &how(None, false)).unwrap().unwrap();
        assert_eq!(s.show(&c, "%B"), "Merge pull request #1 from f\n\nt");
        let c = build(
            &s,
            &base,
            &head,
            &how(Some("Ship it\n\nwith a body"), false),
        )
        .unwrap()
        .unwrap();
        assert_eq!(s.show(&c, "%B"), "Ship it\n\nwith a body");
        assert_eq!(s.show(&c, "%P"), format!("{base} {head}"));

        // A head that descends from the base: a fast-forward, unless --no-ff.
        let ahead = s.commit(&[("a.txt", "A\n"), ("b.txt", "B\n")], &[&base]);
        assert_eq!(
            build(&s, &base, &ahead, &how(None, false)).unwrap(),
            Some(ahead.clone())
        );
        let err = build(&s, &base, &ahead, &how(Some("m"), false)).unwrap_err();
        assert!(format!("{err:#}").contains("--no-ff"), "{err:#}");
        let c = build(&s, &base, &ahead, &how(Some("m"), true))
            .unwrap()
            .unwrap();
        assert_eq!(s.show(&c, "%P"), format!("{base} {ahead}"));
        assert_eq!(s.show(&c, "%T"), s.show(&ahead, "%T"));
        assert_eq!(s.show(&c, "%B"), "m");
        // --no-ff is the merge-commit method: a policy allowing fast-forwards only refuses it.
        let ff_only = policy(0, false, METHOD_FF);
        let refused = build(
            &s,
            &base,
            &ahead,
            &MergeHow {
                policy: Some(&ff_only),
                ..how(None, true)
            },
        )
        .unwrap_err();
        assert!(
            format!("{refused:#}").contains("merge method"),
            "{refused:#}"
        );
    }

    #[test]
    fn estimates_follow_the_calibrated_quotes() {
        // The old 340–360M range used steady-state moutai bases. The calibrated quote
        // reserves first-write subtrees and a nonce on each document, including when
        // a review bundle will share them: this 300-byte review + six comments is ~636M.
        let total = crate::quote::review(300) + 6 * estimate(Est::Comment, 150);
        assert!((600_000_000..650_000_000).contains(&total), "{total}");
        assert_eq!(estimate(Est::Comment, 18), crate::quote::comment(18));
        assert!(estimate(Est::Comment, 18) >= 73_027_280);
        // All member-route consumers (resolve, dismiss, review-request, head update)
        // inherit the event's first-write and contract-nonce allowance.
        assert_eq!(
            event_estimate(forge_core::collab::v2::StateRoute::Member, 6),
            crate::quote::event(6, false)
        );
        assert!(
            event_estimate(forge_core::collab::v2::StateRoute::Member, 6)
                >= 76_225_420 + 12_000_000
        );
    }

    fn synthetic_pr(number: u32, created_at: u64, author: &str, labels: &[&str]) -> PatchView {
        let mut v = view_with("refs/heads/main", &"a".repeat(40));
        v.patch.number = number;
        v.patch.document_id = format!("patch-{number}");
        v.patch.author = author.into();
        v.patch.created_at = created_at;
        v.state.labels = labels.iter().map(|s| (*s).to_string()).collect();
        v
    }

    fn default_pr_list_args() -> crate::PrListArgs {
        crate::PrListArgs {
            repo: "alice/proj".into(),
            limit: 0,
            state: crate::PrStateArg::Open,
            author: None,
            labels: Vec::new(),
            assignee: None,
            base: None,
            head: None,
            draft: None,
            page: 1,
            sort: crate::PrSortArg::Newest,
            include_hidden: false,
            audience: None,
        }
    }

    /// Fake `list_patch_views_before` over `all` (ordered newest first, 100 rows per page,
    /// inclusive `created_at <= before` boundary just like Drive).
    fn fake_page(
        all: &[PatchView],
        before: Option<u64>,
    ) -> (
        forge_core::collab::v2::Listed<(PatchView, forge_core::rules::v2::Approvals)>,
        Vec<forge_core::collab::v2::SealedTarget>,
    ) {
        let filtered: Vec<PatchView> = all
            .iter()
            .filter(|v| before.is_none_or(|b| v.patch.created_at <= b))
            .take(100)
            .cloned()
            .collect();
        let more = filtered.len() >= 100;
        let rows = filtered
            .into_iter()
            .map(|v| (v, forge_core::rules::v2::Approvals::default()))
            .collect();
        (
            forge_core::collab::v2::Listed {
                rows,
                hidden: 0,
                more,
                members_only: Vec::new(),
            },
            Vec::new(),
        )
    }

    #[tokio::test]
    async fn pr_list_walks_past_100_for_paging_oldest_and_filters() {
        // 250 PRs numbered 1..=250, newest first (250 down to 1).
        // PR #5 is authored by "alice" with label "needle"; all others by "bob".
        let all: Vec<PatchView> = (1..=250u32)
            .rev()
            .map(|n| {
                let (author, labels): (&str, &[&str]) = if n == 5 {
                    ("alice", &["needle"])
                } else {
                    ("bob", &[])
                };
                synthetic_pr(n, u64::from(n) * 1000, author, labels)
            })
            .collect();

        // 1. Default `--page 1 --sort newest`: stops after 1 page (early exit), reports stopped_early.
        let mut calls = 0usize;
        let args = default_pr_list_args();
        let got = collect_pr_pages(&args, None, None, true, PR_LIST_PAGES, |before| {
            calls += 1;
            let page = fake_page(&all, before);
            async move { Ok(page) }
        })
        .await
        .unwrap();
        assert_eq!(calls, 1, "newest page 1 should stop after one 100-row page");
        assert!(got.stopped_early && !got.hit_cap);
        assert_eq!(got.rows.len(), 100);
        assert_eq!(got.rows.first().unwrap().number(), 250);
        assert_eq!(got.rows.last().unwrap().number(), 151);

        // 2. `--page 2` with default limit (100): walks past 100, dedupes boundary overlap, yields #150..=#51.
        let mut args = default_pr_list_args();
        args.page = 2;
        let got = collect_pr_pages(&args, None, None, true, PR_LIST_PAGES, |before| {
            let page = fake_page(&all, before);
            async move { Ok(page) }
        })
        .await
        .unwrap();
        let page2: Vec<u32> = got
            .rows
            .iter()
            .skip(100)
            .take(100)
            .map(PrRow::number)
            .collect();
        assert_eq!(page2.len(), 100);
        assert_eq!(page2[0], 150);
        assert_eq!(page2[99], 51);
        assert!(!got.hit_cap);

        // 3. `--sort oldest`: walks every page and returns #1 first (not #151).
        let mut args = default_pr_list_args();
        args.sort = crate::PrSortArg::Oldest;
        let got = collect_pr_pages(&args, None, None, true, PR_LIST_PAGES, |before| {
            let page = fake_page(&all, before);
            async move { Ok(page) }
        })
        .await
        .unwrap();
        assert_eq!(got.rows.len(), 250);
        assert_eq!(got.rows[0].number(), 1);
        assert_eq!(got.rows[249].number(), 250);
        assert!(!got.stopped_early && !got.hit_cap);

        // 4. Filter (`--author` + `--label`) finds PR #5 beyond the newest 100.
        let mut args = default_pr_list_args();
        args.author = Some("alice".into());
        args.labels = vec!["needle".into()];
        let got = collect_pr_pages(&args, Some("alice"), None, true, PR_LIST_PAGES, |before| {
            let page = fake_page(&all, before);
            async move { Ok(page) }
        })
        .await
        .unwrap();
        assert_eq!(got.rows.len(), 1);
        assert_eq!(got.rows[0].number(), 5);
        assert!(!got.stopped_early && !got.hit_cap);

        // 5. Hitting `max_pages` sets `hit_cap` honestly instead of silently truncating.
        let mut args = default_pr_list_args();
        args.sort = crate::PrSortArg::Oldest;
        let got = collect_pr_pages(&args, None, None, true, 2, |before| {
            let page = fake_page(&all, before);
            async move { Ok(page) }
        })
        .await
        .unwrap();
        assert!(got.hit_cap);
        assert_eq!(got.read, 199);
    }

    #[test]
    fn pr_list_notes_are_honest_for_paging_and_caps() {
        assert_eq!(
            more_prs_note(1, 100, 100, false, true, false).as_deref(),
            Some("(the newest pull requests only; older ones exist: pass --page 2)")
        );
        assert_eq!(
            more_prs_note(1, 20, 100, true, true, false).as_deref(),
            Some("(more pull requests exist: pass --page 2 or raise --limit, up to 100)")
        );
        assert_eq!(
            more_prs_note(2, 100, 250, true, false, false).as_deref(),
            Some("(more pull requests exist: pass --page 3)")
        );
        assert_eq!(
            more_prs_note(1, 100, 3000, false, false, true).as_deref(),
            Some("(stopped after searching the newest 3000 pull requests; older ones exist)")
        );
        assert_eq!(more_prs_note(3, 100, 250, false, false, false), None);

        let mut args = default_pr_list_args();
        args.page = 4;
        assert_eq!(
            empty_prs_line(&args, 250, 100, 250, false),
            "page 4 is past the last page (3) of 250 pull requests"
        );
    }
}
