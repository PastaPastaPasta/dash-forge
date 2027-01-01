//! `dg collab` — repository members: accept / add / remove / list.
//!
//! On forge-v2 a member is a `writer` or `maintainer` document the repo owner creates
//! (add) or deletes (remove); consensus refuses the removed member's next write at once. A
//! `writer` document's role is writer, triage or reader (RC2 member roles); adding a member
//! with another of those roles replaces the document. Copy names the roles as GitHub does
//! (Read, Triage, Write, Maintain, Owner: [`Role::label`]); `--role` and JSON keep the internal
//! names.
//! There is no suspend: remove and re-add instead. Adding is a two-party invite: the member
//! first accepts (`dg collab accept`, their own `consent` document), and the owner's add names
//! that consent (RC1 `member_consent`); `dg collab add --wait` waits for it.
//!
//! On a repository with a **members key** — every private repository, and a public one with
//! members-only content turned on (`dg repo members enable`, DESIGN §4.1) — add also wraps the
//! current key epoch to the new member (every human role holds it, readers included), and remove
//! rotates the key after the delete (a new epoch wrapped to every remaining member, you first,
//! then its anchor). Past content stays readable to the removed member: encryption can't take
//! back what was shared. This keys on the members key existing, never on visibility alone
//! (`keyring::has_members_key`). A private
//! repository refuses an add before anything is written when the member has no encryption key;
//! a public one adds them and says the key will be shared once they have one.

use anyhow::{Context, Result};
use serde_json::json;

use forge_core::keyring::PrivateSigner;
use forge_core::members::{
    awaiting_consent, check_grant, doc_type, holds_members_key, ConsentService, MemberReader,
    MemberService,
};
use forge_core::rules::v2::{Role, Visibility};
use forge_core::user_error::{codes, UserError};

use crate::fmt::{cost_json, cost_line};

use crate::common::{resolve_identity, Reader, Session};
use crate::context::Ctx;
use crate::{CollabCommand, RoleArg};

/// Dispatch a `collab` subcommand.
pub async fn run(ctx: &Ctx, cmd: &CollabCommand) -> Result<()> {
    match cmd {
        CollabCommand::Add {
            repo,
            member,
            role,
            wait,
            phrase,
        } => {
            if Box::pin(crate::org::route_member_change(
                ctx,
                repo,
                member,
                role.to_core(),
                true,
                phrase,
            ))
            .await?
            .is_some()
            {
                return Ok(());
            }
            Box::pin(add(ctx, repo, member, *role, *wait)).await
        }
        CollabCommand::Accept { repo, withdraw } => accept(ctx, repo, *withdraw).await,
        CollabCommand::Remove {
            repo,
            member,
            role,
            no_resave,
            phrase,
        } => {
            if Box::pin(crate::org::route_member_change(
                ctx,
                repo,
                member,
                role.to_core(),
                false,
                phrase,
            ))
            .await?
            .is_some()
            {
                return Ok(());
            }
            Box::pin(remove(ctx, repo, member, *role, *no_resave)).await
        }
        CollabCommand::List { repo } => list(ctx, repo).await,
    }
}

/// A member delete (`dg collab remove`), estimated. A grant is `quote::MEMBER_GRANT`.
const MEMBER_DOC_ESTIMATE_CREDITS: u64 = 20_000_000;
/// How long `dg collab remove` waits for the deleted role to leave a proved read before it
/// rotates: attempts, and the pause between them.
const DELETE_VISIBLE_ATTEMPTS: usize = 12;
const DELETE_VISIBLE_DELAY: std::time::Duration = std::time::Duration::from_millis(1500);

/// How often `dg collab add --wait` looks for the member's acceptance.
const CONSENT_POLL: std::time::Duration = std::time::Duration::from_secs(5);

/// Wait up to `wait` seconds for `member`'s consent to `handle` (none: look once). Refused with
/// the fix when it does not come.
async fn require_consent(
    ctx: &Ctx,
    client: &forge_core::platform::PlatformClient,
    handle: &forge_core::scope::RepoRef,
    member: &str,
    wait: Option<u64>,
) -> Result<()> {
    if member == handle.owner_id() {
        return Ok(());
    }
    let reader = MemberReader::new(client);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(wait.unwrap_or(0));
    let mut told = false;
    loop {
        if reader.consented(handle, member).await? {
            return Ok(());
        }
        if std::time::Instant::now() >= deadline {
            return Err(awaiting_consent(handle, member).into());
        }
        if !told && !ctx.json {
            eprintln!(
                "waiting for {member} to run `dg collab accept {}` …",
                handle.display()
            );
            told = true;
        }
        tokio::time::sleep(CONSENT_POLL).await;
    }
}

async fn accept(ctx: &Ctx, repo: &str, withdraw: bool) -> Result<()> {
    let s = Session::open(ctx, repo).await?;
    let (client, handle) = (&s.client, &s.repo);
    let consent = ConsentService::new(client, &s.identity, &s.bridge);
    if withdraw {
        let removed = consent
            .withdraw(handle)
            .await
            .context("withdrawing your acceptance")?;
        ctx.emit(
            json!({
                "status": if removed { "withdrawn" } else { "not_accepted" },
                "repo": handle.display(),
            }),
            || {
                if removed {
                    println!("Withdrew your acceptance of {}.", handle.display());
                } else {
                    println!(
                        "You had not accepted {}; nothing to withdraw.",
                        handle.display()
                    );
                }
            },
        );
        return Ok(());
    }
    if !ctx.confirm(&format!(
        "Accept membership of {}? Its owner can then add you as a member (one document, {})",
        handle.display(),
        cost_line(crate::quote::CONSENT, ctx.fiat_price())
    ))? {
        return Err(crate::errors::cancelled());
    }
    let before = s.balance().await;
    let (document_id, written) = consent
        .accept(handle)
        .await
        .context("accepting membership")?;
    let spent = if written {
        s.spent_since(before).await
    } else {
        0
    };
    let price = ctx.fiat_price();
    let me = s.identity.id();
    ctx.emit(
        json!({
            "cost": cost_json(spent, price),
            "status": if written { "accepted" } else { "already_accepted" },
            "repo": handle.display(),
            "identityId": me,
            "documentId": document_id,
            "id": document_id,
        }),
        || {
            println!(
                "Accepted membership of {}. Its owner can now run `dg collab add {} {me}`.",
                handle.display(),
                handle.display()
            );
            if written {
                println!("  {}", cost_line(spent, price));
            }
        },
    );
    Ok(())
}

#[allow(clippy::too_many_lines)] // one flow: consent, key checks, the grant and its wrap
async fn add(ctx: &Ctx, repo: &str, member: &str, role: RoleArg, wait: Option<u64>) -> Result<()> {
    let role = role.to_core();
    let s = Session::open(ctx, repo).await?;
    let (client, handle) = (&s.client, &s.repo);
    if handle.owner_id() != s.identity.id() {
        if let Some(e) =
            crate::org::org_owner_refusal(client, handle, crate::org::ACCESS_REQUEST).await
        {
            return Err(e);
        }
    }
    // `member` is an identity id or a DPNS name; resolve it once so every check and write
    // below sees a plain identity id.
    let member: &str = &resolve_identity(client, member, "member").await?;
    // The owner cannot take triage or reader (as the web refuses it).
    check_grant(handle, member, role)?;
    // A Bot row needs the contracts' Bot role (C2): on sakura's live set a bot is an identity
    // outside the members (DESIGN §4.9).
    if role == Role::Bot && !forge_core::members::bot_role_available(client, handle).await? {
        return Err(forge_core::members::no_bot_role(handle, member).into());
    }
    let signer = crate::keys::signer(&s);
    // The member's consent comes first (checked before any cost prompt or key work), unless
    // they already hold the role: re-running an add to finish its key wrap needs none. A
    // writer document with another role is a role change (its consent is checked too).
    let current = MemberReader::new(client)
        .role_doc(handle, member, role)
        .await?
        .map(|m| m.role);
    let held = current == Some(role);
    let change_from = current.filter(|r| *r != role);
    if !held {
        require_consent(ctx, client, handle, member, wait).await?;
    }
    let private = handle.visibility == Visibility::Private;
    // The key goes to the new member whenever the repository has one and the role holds it:
    // a private repository, or a public one with members-only content (never by visibility
    // alone: an add that skipped the wrap would leave a member who cannot read).
    let plan = add_plan(
        forge_core::keyring::has_members_key(client, handle).await?,
        role,
        change_from,
    );
    let (keyed, loses_key) = (plan.wrap, plan.rotate);
    // a bot gets its post key instead of the members key (§23), when the repository has one
    let post_key =
        role == Role::Bot && forge_core::keyring::has_members_key(client, handle).await?;
    // with the write pre-check off (DASH_FORGE_SKIP_WRITE_PRECHECK, the e2e suites' switch) a
    // bot's add also attempts a wrap to it, of a fresh random key and never the members key, so
    // consensus is seen refusing it (L4: `repoKey.mr` admits no 4)
    let probe_l4 = post_key && !forge_core::collab::v2::precheck_enabled();
    let can_receive =
        !(keyed || post_key) || crate::keys::member_can_receive(client, handle, member).await?;
    let sends_post_key = post_key && can_receive && {
        let kr = signer.keyring(handle).await?;
        kr.writer(handle)?;
        kr.resolution().write_epoch.is_some()
    };
    if keyed {
        // Checked before anything is written: in a private repository a member with no
        // encryption key could be granted a role but never read it (§5.5, ux-dx-spec §9). In a
        // public one they can still do everything public; the key is shared once they add one.
        if private && !can_receive {
            return Err(UserError::new(
                codes::NO_ENCRYPTION_KEY,
                format!("{member} has no encryption key yet"),
            )
            .cause(format!(
                "{} is private: its key is wrapped to each member's encryption key",
                handle.display()
            ))
            .fix(format!(
                "send them this: `dg auth keys add --encryption`, or Settings → Members-only and private content in the web app (one master-key signature); then run `dg collab add {repo} {member}` again"
            ))
            .note("nothing was written")
            .into());
        }
        // The key must be wrappable by us now (our own key, and an epoch we can write: not a
        // burned or unreadable one).
        let kr = signer.keyring(handle).await?;
        kr.writer(handle)?;
        // §5.3: anchors count only from current maintainers, so a new maintainer's earlier
        // configs (from a past maintainer role) would count again and could replace an anchor.
        if role == forge_core::rules::v2::Role::Maintainer {
            let id = forge_core::platform::decode_identifier(member)?;
            if let Some(epoch) = kr.maintainer_would_move_anchors(id) {
                return Err(UserError::new(
                    codes::ROTATION_PENDING,
                    format!(
                        "adding {member} as a maintainer of {repo} would change key epoch {epoch}"
                    ),
                )
                .cause("a config from their earlier maintainer role would count again")
                .fix("add them as a writer, or make a new identity of theirs the maintainer")
                .note("nothing was written")
                .into());
            }
        }
    }
    // QW4-049: the public add said "(one small document)" with no estimate; both were quoted
    // at 20M, under the 48.1M sakura charged.
    let what = if keyed && can_receive {
        format!(
            "a membership document + a key wrap, {}",
            cost_line(
                crate::quote::MEMBER_GRANT + crate::keys::WRAP_ESTIMATE_CREDITS,
                ctx.fiat_price()
            )
        )
    } else if sends_post_key {
        format!(
            "a membership document + the bot's key for its members-only posts, {}",
            cost_line(
                crate::quote::MEMBER_GRANT + forge_core::bot_keys::letter_credits(),
                ctx.fiat_price()
            )
        )
    } else {
        format!(
            "one membership document, {}",
            cost_line(crate::quote::MEMBER_GRANT, ctx.fiat_price())
        )
    };
    let question = match change_from {
        Some(from) => format!(
            "Change {member}'s access to {repo} from {} to {}? (their writer document is \
             deleted and a new one written: 1 delete + {what})",
            from.label(),
            role.label()
        ),
        None => format!("Give {member} {} access to {repo}? ({what})", role.label()),
    };
    // Environments (DESIGN §4.5, D34): a new maintainer's earlier snapshots (ignored until now)
    // start counting with the role, so the environments they would change are saved first,
    // unchanged; and every environment whose group the change widens or narrows is saved again
    // for its audience once the role lands. Both are planned against the members as they will be.
    let before_members = MemberReader::new(client).list(handle).await?;
    let after_members = crate::env::members_after(&before_members, member, role, true);
    let promotion = if role == Role::Maintainer && !held {
        Some(crate::env::prepare_promotion(&s, member, &before_members).await?)
    } else {
        None
    };
    // a demotion (a role change) lists what they could read in the environments they leave
    let regroup = crate::env::prepare_regroup(
        &s,
        &after_members,
        None,
        change_from.is_some(),
        &promotion
            .as_ref()
            .map(crate::env::Promotion::envs)
            .unwrap_or_default(),
    )
    .await?;
    let question = match &promotion {
        Some(p) => format!("{}{question}", p.explain(member, ctx.fiat_price())),
        None => question,
    };
    // branches for fewer people (phase 3F, D34): anyone the change adds to one gets its key, and
    // anyone it takes off means a new key for everyone left, in this same flow
    let narrow = crate::narrow::prepare(&s, &after_members).await?;
    let question = format!(
        "{question}{}{}",
        regroup.explain(ctx.fiat_price()),
        narrow.explain(ctx.fiat_price())
    );
    if !ctx.confirm(&question)? {
        return Err(crate::errors::cancelled());
    }
    let before = s.balance().await;
    let (protected, protected_text, protected_hashes) = match &promotion {
        Some(p) => p.save(&s).await,
        None => (serde_json::Value::Null, String::new(), Vec::new()),
    };
    if !protected_text.is_empty() {
        eprintln!("{}", protected_text.trim_start());
    }
    let granted = MemberService::new(client, &s.identity, &s.bridge)
        .grant(handle, member, role)
        .await
        .context("adding the member")?;
    if probe_l4 {
        forge_core::keyring::wrap_probe_to_bot(&signer, handle, member)
            .await
            .context(
                "wrapping a key to the bot (a probe of a random key, never the members key)",
            )?;
    }
    if keyed && can_receive {
        forge_core::keyring::add_member_wrap(&signer, handle, member, role)
            .await
            .context("wrapping the repository key to the new member (re-run `dg collab add` to finish: the membership stands)")?;
    }
    let rotation = if loses_key {
        Some(
            rotate_after_removal(&signer, handle, member, None)
                .await
                .map_err(|e| not_rotated(&e, repo, member, &Unrotated::RoleChanged))?,
        )
    } else {
        None
    };
    // the bot's post key for the current epoch, after any rotation above (which sends every Bot
    // row its key already); a re-run or a rotation leaves only a missing one to send
    let post_keys = if sends_post_key {
        let kr = signer.keyring(handle).await?;
        let keys = kr
            .write_epoch_keys()
            .context("the members key changed while adding the bot: run `dg repo keys repair` to send its key")?;
        // only a bot whose access notice allows members-only replies gets one (§22.1)
        let bots = Box::pin(forge_core::bot_keys::with_post_access(
            &signer,
            handle,
            vec![member.to_string()],
        ))
        .await?;
        let bots = if bots.is_empty() || held || rotation.is_some() {
            Box::pin(forge_core::bot_keys::missing(&signer, handle, keys, &bots)).await?
        } else {
            bots
        };
        Some(
            Box::pin(forge_core::bot_keys::issue(&signer, handle, keys, &bots))
                .await
                .context("sending the bot its key (re-run `dg collab add` to finish: the membership stands)")?,
        )
    } else {
        None
    };
    // after the role (and any rotation) landed: the environments whose group it changed
    let (regrouped, regroup_text) = regroup.save(&s, &protected_hashes).await;
    if !regroup_text.is_empty() {
        eprintln!("{}", regroup_text.trim_start());
    }
    let (relettered, narrow_text) = narrow.save(&s).await;
    if !narrow_text.is_empty() {
        eprintln!("{}", narrow_text.trim_start());
    }
    let demoted = change_from == Some(Role::Maintainer) && role != Role::Maintainer;
    let shared = if role == Role::Maintainer || demoted {
        crate::sync::after_membership_change(ctx, &s, demoted.then_some(member)).await
    } else {
        None
    };
    let shared_wrote = shared
        .as_ref()
        .is_some_and(|d| d.share_written || !d.granted.is_empty() || !d.revoked.is_empty());
    // A role already held writes nothing (a keyed repository's wrap, or its shared storage, may
    // still): measured after every write of this command.
    let spent = if held
        && !keyed
        && !shared_wrote
        && post_keys.as_ref().is_none_or(|p| p.sent.is_empty())
    {
        0
    } else {
        s.spent_since(before).await
    };
    let key_pending = (keyed || post_key) && !can_receive;
    let storage_shared = shared.as_ref().map(|d| {
        if d.revoked.iter().any(|m| m == member) {
            "revoked"
        } else if d.waiting.iter().any(|m| m == member) {
            "after-wallet-sign-in"
        } else if d.granted.iter().any(|m| m == member) {
            "shared"
        } else if d.shared {
            "unchanged"
        } else {
            "nothing-to-share"
        }
    });
    let price = ctx.fiat_price();
    ctx.emit(
        json!({
            "status": "granted",
            "member": member,
            "role": granted.role.as_str(),
            "previousRole": change_from.map(Role::as_str),
            "environmentsSavedFirst": protected,
            "environmentsSavedAgain": regrouped,
            "environmentPlan": regroup.planned,
            "branchesShared": relettered,
            "documentId": granted.document_id,
            "id": granted.document_id,
            "repo": handle.display(),
            "cost": cost_json(spent, price),
            "keyShared": keyed && can_receive,
            "keyPending": key_pending,
            "postKeySent": post_keys.as_ref().is_some_and(|p| !p.sent.is_empty()),
            "rotation": rotation.as_ref().map(crate::keys::rotation_json),
            "storageShared": storage_shared,
        }),
        || {
            println!(
                "{member} has {} access to {} (document {}) · {}",
                role_word(handle, member, granted.role),
                handle.display(),
                granted.document_id,
                cost_line(spent, price)
            );
            if key_pending && role == Role::Bot {
                println!(
                    "  {member} has no encryption key yet, so it can't post members-only content; once it adds one (`dg auth keys add --encryption`), run `dg repo keys repair {}`",
                    handle.display()
                );
            } else if key_pending {
                println!(
                    "  {member} has no encryption key yet, so they can't read members-only content; once they add one (`dg auth keys add --encryption`), run `dg repo keys repair {}`",
                    handle.display()
                );
            }
            if post_keys.as_ref().is_some_and(|p| !p.sent.is_empty()) {
                println!("  sent {member} the key for its members-only posts");
            }
            if let Some(r) = &rotation {
                crate::keys::print_rotation(handle, r);
            }
            let stop_printed = shared
                .as_ref()
                .is_some_and(|d| crate::sync::print_stopped_default(ctx, &handle.display(), d));
            if let Some(d) = &shared {
                if role == Role::Maintainer && !d.repo_policy_set {
                    println!(
                        "  {}",
                        forge_core::user_sync::no_repo_storage_line(member, &handle.display())
                    );
                }
            }
            match storage_shared {
                Some("shared") => println!("  {member} pushes to your storage for this repository (Platform fees stay theirs)"),
                Some("after-wallet-sign-in") => println!("  {member} gets your storage for this repository after signing in with a wallet once"),
                Some("revoked") if !stop_printed => {
                    println!("  {}", crate::sync::rotate_line(member));
                }
                _ => {}
            }
        },
    );
    Ok(())
}

#[allow(clippy::too_many_lines)] // one removal: prompt, re-anchor, revoke, rotate, environments
async fn remove(ctx: &Ctx, repo: &str, member: &str, role: RoleArg, no_resave: bool) -> Result<()> {
    let role = role.to_core();
    let s = Session::open(ctx, repo).await?;
    let (client, handle) = (&s.client, &s.repo);
    // `member` is an identity id or a DPNS name; resolve it once so every check and write
    // below sees a plain identity id.
    let member: &str = &resolve_identity(client, member, "member").await?;
    // A repository with a members key (private, or public with members-only content) rotates
    // it away from a removed member whose role held it: keyed on the key, never on visibility.
    let keyed = remove_rotates(
        forge_core::keyring::has_members_key(client, handle).await?,
        role,
    );
    if handle.owner_id() != s.identity.id() {
        if let Some(e) =
            crate::org::org_owner_refusal(client, handle, crate::org::ACCESS_REQUEST).await
        {
            return Err(e);
        }
        return Err(forge_core::Error::NotPermitted {
            action: format!("remove a member of {repo}"),
            reason: "only the repository's owner can change its members".into(),
            needs: "owner".into(),
        }
        .into());
    }
    // Writer, triage and reader are one `writer` document: name the role it grants. A member who
    // holds only the other document type is refused before anything is written, naming their
    // access and the `--role` that removes it (the default `--role writer` never removes a
    // maintainer).
    if let Some(e) = forge_core::members::owner_row_refusal(handle, member, role) {
        return Err(e.into());
    }
    let held = MemberReader::new(client).roles_of(handle, member).await?;
    let held_roles: Vec<Role> = held.iter().map(|m| m.role).collect();
    if let Some(e) = wrong_role_refusal(&handle.display(), member, role, &held_roles) {
        return Err(e.into());
    }
    let shown = held
        .iter()
        .find(|m| doc_type(m.role) == doc_type(role))
        .map_or(role, |m| m.role);
    let prompt = if keyed {
        let members = MemberReader::new(client).list(handle).await?;
        let kr = crate::keys::signer(&s).keyring(handle).await?;
        keyed_remove_prompt(&kr, &members, handle, repo, member, shown, ctx.fiat_price())
    } else {
        format!(
            "Remove {member}'s {} access to {repo}? Their next write is refused at once",
            shown.label()
        )
    };
    // Environments (DESIGN §4.5), read before they go: what they could read (keyed = held the
    // key), and those whose counted head a removed maintainer wrote, pinned and saved again
    // after the rotation (their snapshots stop counting when they go).
    let before_members = MemberReader::new(client).list(handle).await?;
    let mut removal = crate::env::prepare_removal(&s, member, role, &before_members, keyed).await;
    let explained = if no_resave {
        removal.explain_skipped(member)
    } else {
        removal.explain(ctx.fiat_price())
    };
    // branches for fewer people the member leaves (phase 3F, D34): a new key for everyone left
    let after_members = crate::env::members_after(&before_members, member, role, false);
    let narrow = crate::narrow::prepare(&s, &after_members).await?;
    let prompt = format!("{prompt}{explained}{}", narrow.explain(ctx.fiat_price()));
    if !ctx.confirm(&prompt)? {
        return Err(crate::errors::cancelled());
    }
    // the saves are a separate decision (`--yes` answers both)
    if removal.saves() && !ctx.confirm("Save those environments again as you after the removal?")? {
        removal.skip_saves(member);
    }
    let signer = crate::keys::signer(&s);
    // Removing a maintainer withdraws their anchors (§5.3): re-anchor their epochs under the
    // same keys first, or the repo would fall back to an older key.
    let (dropped, losing) = if keyed && role == forge_core::rules::v2::Role::Maintainer {
        reanchor(&signer, handle, member).await?
    } else {
        (Vec::new(), Vec::new())
    };
    let removed_role = MemberService::new(client, &s.identity, &s.bridge)
        .revoke(handle, member, role)
        .await
        .context("removing the member")?;
    let removed = removed_role.is_some();
    let shown = removed_role.unwrap_or(shown);
    // A private removal rotates. Also when the member was already gone but the repair check
    // still names them, or the current epoch is burned (an earlier removal whose rotation did
    // not finish, or anyone's interrupted burn: finishing it is the recovery path, and the prompt
    // above named who burned it): re-running `dg collab remove` finishes it.
    // Dropping only the writer role of someone who stays a maintainer changes nobody's access
    // to the key: no rotation (dropping the maintainer role of someone who stays a writer does
    // rotate, since their wraps stop counting, §5.4; they are wrapped the new key).
    let stays_maintainer = role != Role::Maintainer
        && MemberReader::new(client)
            .role_doc(handle, member, forge_core::rules::v2::Role::Maintainer)
            .await?
            .is_some();
    let needs_rotation = keyed
        && !stays_maintainer
        && (removed
            || rotation_still_pending(&signer, handle, member)
                .await
                .with_context(|| {
                    format!("checking whether {member} still holds the key of {repo}")
                })?);
    let rotation = if needs_rotation {
        Some(
            rotate_after_removal(&signer, handle, member, Some(role))
                .await
                .map_err(|e| {
                    let kept = held_roles.iter().find(|r| doc_type(**r) != doc_type(role));
                    let left = match kept {
                        Some(k) => Unrotated::RoleRemoved {
                            role,
                            holds_key: holds_members_key(*k),
                        },
                        None => Unrotated::Removed(role),
                    };
                    not_rotated(&e, repo, member, &left)
                })?,
        )
    } else {
        None
    };
    // after the rotation: the pinned environments saved again, unless changed meanwhile. Also
    // when they were gone already: a run that stopped before its saves is finished this way.
    let (resaved, exposed_lines) = crate::env::finish_removal(&s, &removal).await;
    // Also when the membership was already gone: a removal run again finishes the revocation.
    let reconciled = if stays_maintainer {
        None
    } else {
        crate::sync::after_membership_change(ctx, &s, Some(member)).await
    };
    let stop_printed = reconciled
        .as_ref()
        .is_some_and(|d| crate::sync::print_stopped_default(ctx, &handle.display(), d));
    let storage_revoked = reconciled
        .as_ref()
        .is_some_and(|d| d.revoked.iter().any(|m| m == member));
    let (relettered, narrow_text) = narrow.save(&s).await;
    if !narrow_text.is_empty() {
        eprintln!("{}", narrow_text.trim_start());
    }
    ctx.emit(
        json!({
            "status": if removed { "removed" } else { "not_a_member" },
            "member": member,
            "role": shown.as_str(),
            "repo": handle.display(),
            "rotation": rotation.as_ref().map(crate::keys::rotation_json),
            "droppedEpochs": dropped,
            "losingMembers": losing,
            "environments": removal.exposed,
            "environmentPlan": removal.regroup_json(),
            "resavedEnvironments": resaved,
            "branchesShared": relettered,
            "sharedStorageRevoked": storage_revoked,
        }),
        || {
            if !dropped.is_empty() {
                println!(
                    "key epochs {dropped:?} were anchored by {member} and held by no other maintainer: they stop existing (content under them stays unreadable)"
                );
                for m in &losing {
                    println!("  {m} held a key for them and loses that content too");
                }
            }
            if let Some(r) = &rotation {
                crate::keys::print_rotation(handle, r);
            }
            if removed {
                println!(
                    "Removed {member}'s {} access to {}.{exposed_lines}",
                    shown.label(),
                    handle.display()
                );
                if storage_revoked && !stop_printed {
                    println!("  {}", crate::sync::rotate_line(member));
                }
            } else {
                println!(
                    "{member} doesn't have {} access to {}; nothing to remove.{exposed_lines}",
                    shown.label(),
                    handle.display()
                );
            }
        },
    );
    Ok(())
}

/// What a grant does with the repository's members key (DESIGN §4.1, stream 1F): it keys on the
/// key existing (`has_key`: a private repository, or a public one with members-only content),
/// never on visibility alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct KeyPlan {
    /// Wrap the current key to the member (their new role holds it).
    wrap: bool,
    /// Rotate it away from them (a role change to a role that does not hold it).
    rotate: bool,
}

/// The [`KeyPlan`] of granting `role` (changing from `change_from`) in a repository that has a
/// members key or not.
fn add_plan(has_key: bool, role: Role, change_from: Option<Role>) -> KeyPlan {
    KeyPlan {
        wrap: has_key && holds_members_key(role),
        rotate: has_key && change_from.is_some_and(holds_members_key) && !holds_members_key(role),
    }
}

/// Whether removing `role` from a member must rotate the members key (when they keep no other
/// role that holds it, which the caller checks): the repository has one and the role held it.
fn remove_rotates(has_key: bool, role: Role) -> bool {
    has_key && holds_members_key(role)
}

/// Refuse a removal whose `--role` names a document type `member` does not hold while they hold
/// the other one (a maintainer removed with the default `--role writer`, say): `None` when they
/// hold the requested type, or no role at all (nothing to remove, as before).
fn wrong_role_refusal(
    repo: &str,
    member: &str,
    requested: Role,
    held: &[Role],
) -> Option<UserError> {
    if held.iter().any(|r| doc_type(*r) == doc_type(requested)) {
        return None;
    }
    let other = *held.iter().min()?;
    let asked = if requested == Role::Maintainer {
        "Maintain access"
    } else {
        "Write, Triage or Read access"
    };
    Some(
        UserError::new(
            codes::USAGE,
            format!(
                "{member} has {} access to {repo}, not {asked}",
                other.label()
            ),
        )
        .cause(format!(
            "`--role {}` removes {asked}, which they don't have",
            requested.as_str()
        ))
        .fix(format!(
            "remove their {} access: `dg collab remove {repo} {member} --role {}`",
            other.label(),
            other.as_str()
        ))
        .note("nothing was written"),
    )
}

/// The word for `member`'s `role` in copy: "Owner" for the repository owner's own maintainer
/// document, else [`Role::label`] (Maintain, Write, Triage, Read).
pub(crate) fn role_word(
    handle: &forge_core::scope::RepoRef,
    member: &str,
    role: Role,
) -> &'static str {
    if role == Role::Maintainer && member == handle.owner_id() {
        "Owner"
    } else {
        role.label()
    }
}

/// The bots of `repo` (its Bot rows, `writer.role` 4), for the " (bot)" mark beside their
/// posts: read only where the contracts have the Bot role (none on sakura's live set), and empty
/// when the read fails (the mark is a label, never a check).
pub(crate) async fn bots_of(
    client: &forge_core::platform::PlatformClient,
    repo: &forge_core::scope::RepoRef,
) -> std::collections::BTreeSet<String> {
    if !forge_core::members::bot_role_available(client, repo)
        .await
        .unwrap_or(false)
    {
        return std::collections::BTreeSet::new();
    }
    MemberReader::new(client)
        .list(repo)
        .await
        .map(|members| {
            forge_core::bot_keys::bots_of(&members, &[])
                .into_iter()
                .collect()
        })
        .unwrap_or_default()
}

/// " (bot)" beside a post by one of `bots` (DESIGN §4.9: the Bot label comes from the role-4
/// row of this repo, never from a profile name), else nothing.
pub(crate) fn bot_tag(bots: &std::collections::BTreeSet<String>, id: &str) -> &'static str {
    if bots.contains(id) {
        " (bot)"
    } else {
        ""
    }
}

/// The verbatim §9 warning and the cost of a removal from a repository with a members key:
/// after it, everyone else (the rotator included) gets a wrap, plus an anchor. A public
/// repository's warning names only its members-only content.
fn keyed_remove_prompt(
    kr: &forge_core::keyring::Keyring,
    members: &[forge_core::members::Member],
    handle: &forge_core::scope::RepoRef,
    repo: &str,
    member: &str,
    role: forge_core::rules::v2::Role,
    price: crate::fmt::Price,
) -> String {
    // Writer, triage and reader are one `writer` document: another role is the other type.
    let keeps_other_role = members.iter().any(|m| {
        m.identity_id == member
            && doc_type(m.role) != doc_type(role)
            && forge_core::members::holds_members_key(m.role)
    });
    let remaining = crate::keys::distinct_members(members)
        - usize::from(
            members
                .iter()
                .any(|m| m.identity_id == member && forge_core::members::holds_members_key(m.role))
                && !keeps_other_role,
        );
    let (est, what) = crate::keys::rotation_cost(kr, remaining);
    // Finishing someone else's burn is the recovery path: say whose it is, don't block it.
    let burned = kr
        .burned_by()
        .filter(|(_, by)| *by != *kr.reader())
        .map(|(n, by)| {
            format!(
                "\nKey epoch {n} is burned by {}; this removal's rotation also finishes that burn.",
                forge_core::platform::encode_identifier(by)
            )
        })
        .unwrap_or_default();
    let unreadable = if handle.visibility == Visibility::Private {
        "New pushes, issues and comments"
    } else {
        "New members-only issues, comments and reviews"
    };
    format!(
        "Removing {member} rotates the repo key. {unreadable} will be unreadable to {member}. \
         Everything {member} could already read stays readable to {member} — encryption can't \
         take back what was shared.{burned}\n\
         Remove {member}'s {} access to {repo}? (1 delete + {what}, {})",
        role.label(),
        cost_line(est + MEMBER_DOC_ESTIMATE_CREDITS, price)
    )
}

/// Re-anchor every epoch `member` anchored before their maintainer role goes, or refuse.
/// Returns the epochs that stop existing with the removal (§5.3: `member` anchored them, no
/// maintainer who stays holds them, and nothing readable sits above), and the members who stay
/// and lose the content under them.
async fn reanchor(
    signer: &PrivateSigner<'_>,
    handle: &forge_core::scope::RepoRef,
    member: &str,
) -> Result<(Vec<u32>, Vec<String>)> {
    let r = forge_core::keyring::reanchor_before_removal(signer, handle, member)
        .await
        .context(
            "re-anchoring the maintainer's key epochs before the removal (nothing was removed)",
        )?;
    Ok((r.dropped, r.losing))
}

/// The membership change that landed while its rotation failed.
enum Unrotated {
    /// They are no longer a member.
    Removed(Role),
    /// They lost `role` and keep another, which holds the key or not.
    RoleRemoved { role: Role, holds_key: bool },
    /// Their role changed to one that does not hold the key.
    RoleChanged,
}

/// The error of a membership change whose rotation failed after it landed.
fn not_rotated(e: &anyhow::Error, repo: &str, member: &str, left: &Unrotated) -> anyhow::Error {
    let why = forge_core::user_error::classify(
        e.chain(),
        &forge_core::user_error::ErrorContext::default(),
    );
    let what = match left {
        Unrotated::Removed(_) => format!("{member} was removed from {repo}"),
        Unrotated::RoleRemoved { role, .. } => {
            format!("{member}'s {} access to {repo} was removed", role.label())
        }
        Unrotated::RoleChanged => format!("{member}'s access to {repo} was changed"),
    };
    let mut u = UserError::new(
        codes::ROTATION_PENDING,
        format!("{what}, but the key was not rotated"),
    )
    .cause(format!("{}: {}", why.code, why))
    .fix(format!(
        "change the key now: `dg repo keys rotate {repo}` (any maintainer can)"
    ));
    if let Unrotated::Removed(role) = left {
        u = u.fix(format!(
            "then run `dg collab remove {repo} {member} --role {}` again, which finishes the rest of the removal",
            role.as_str()
        ));
    }
    if matches!(left, Unrotated::RoleRemoved { .. }) {
        u = u.fix(format!(
            "then check the environments {member} saved last, which were not saved again: `dg env ls {repo}`"
        ));
    }
    u.note(if matches!(left, Unrotated::RoleRemoved { holds_key: true, .. }) {
        format!("the key copies {member} gave other members no longer count: until the key rotates, those members may not be able to write")
    } else {
        format!("until the key rotates, {member} can still read new content: write nothing new before it")
    })
    .into()
}

/// Whether an earlier removal of `member` (not a member now) left its rotation unfinished: the
/// repair check still names them, or the current epoch is burned (the removal's rotation burned
/// it and stopped before the next epoch).
async fn rotation_still_pending(
    signer: &PrivateSigner<'_>,
    repo: &forge_core::scope::RepoRef,
    member: &str,
) -> Result<bool> {
    let member = forge_core::platform::decode_identifier(member)?;
    let kr = signer.keyring(repo).await?;
    Ok(kr
        .resolution()
        .repair
        .as_ref()
        .is_some_and(|r| r.rotate && (r.non_members.is_empty() || r.non_members.contains(&member))))
}

/// Whether `member` (not a member now) still holds the current epoch's key.
async fn still_holds_current_key(
    signer: &PrivateSigner<'_>,
    repo: &forge_core::scope::RepoRef,
    member: &str,
) -> Result<bool> {
    let member = forge_core::platform::decode_identifier(member)?;
    let kr = signer.keyring(repo).await?;
    Ok(kr
        .resolution()
        .repair
        .as_ref()
        .is_some_and(|r| r.rotate && r.non_members.contains(&member)))
}

/// The rotation a removal from a repository with a members key runs (§5.5). The member's
/// deletion must be visible first: a wrap for the new epoch to them would hand back what the
/// removal took (they are excluded explicitly too, whatever a lagging read says). A member
/// still holding another role that holds the key keeps it, so they stay a member and are
/// wrapped like the rest. `removed_role` `None`: a role change to a role that does not hold the
/// key (their document was replaced, not deleted), so they are excluded outright.
async fn rotate_after_removal(
    signer: &PrivateSigner<'_>,
    repo: &forge_core::scope::RepoRef,
    member: &str,
    removed_role: Option<forge_core::rules::v2::Role>,
) -> Result<forge_core::keyring::Rotation> {
    let exclude: Vec<String> = match removed_role {
        None => vec![member.to_string()],
        Some(removed_role) => {
            // Wait until the deleted role document is gone from a proved read (a lagging node
            // would otherwise list them, and the rotation must not wrap to them). `rotate`
            // excludes them explicitly as well, unless they still hold another keyed role.
            let reader = MemberReader::new(signer.client);
            let removed_type = doc_type(removed_role);
            let mut roles = reader.roles_of(repo, member).await?;
            for _ in 0..DELETE_VISIBLE_ATTEMPTS {
                if !roles.iter().any(|m| doc_type(m.role) == removed_type) {
                    break;
                }
                tokio::time::sleep(DELETE_VISIBLE_DELAY).await;
                roles = reader.roles_of(repo, member).await?;
            }
            let keeps_key = roles
                .iter()
                .any(|m| doc_type(m.role) != removed_type && holds_members_key(m.role));
            if keeps_key {
                Vec::new()
            } else {
                vec![member.to_string()]
            }
        }
    };
    let first = forge_core::keyring::rotate(signer, repo, &exclude)
        .await
        .context("rotating the repository key after the removal")?;
    // §5.6: a concurrent rotation that won from a stale member list may still have wrapped the
    // removed member; the repair check then says rotate again. Once more settles what this
    // removal changed. Anything else (another maintainer's burned epoch, a missing wrap) is
    // theirs or `dg repo keys repair`'s to pay for, with a confirmation: not spent silently here.
    if !still_holds_current_key(signer, repo, member).await? {
        return Ok(first);
    }
    let report = forge_core::keyring::repair(signer, repo)
        .await
        .context("re-checking the key after the rotation")?;
    Ok(report.rotated.unwrap_or(first))
}

async fn list(ctx: &Ctx, repo: &str) -> Result<()> {
    // Membership is public, a private repository's included: no key is needed to list it.
    let r = Reader::open_unsealed(ctx, repo).await?;
    let (client, handle) = (&r.client, &r.repo);

    let members = MemberReader::new(client)
        .list(handle)
        .await
        .context("listing members")?;
    let rows: Vec<_> = members
        .iter()
        .map(|m| {
            json!({
                "identityId": m.identity_id,
                "role": m.role.as_str(),
                "documentId": m.document_id,
                "id": m.document_id,
                "since": m.created_at,
            })
        })
        .collect();
    // DPNS names for the human list only, read together; a failed read shows the bare id.
    let names = if ctx.json {
        std::collections::BTreeMap::default()
    } else {
        client
            .dpns_first_names(members.iter().map(|m| m.identity_id.as_str()))
            .await
    };
    ctx.emit(
        // `roles: true`: each member's `role` is its real role (maintainer, writer, triage or
        // reader). An older dg listed triage and reader documents as "writer"; a consumer that
        // trusts writers (forge-runner) refuses a list without the marker.
        json!({
            "count": rows.len(),
            "members": rows,
            "ownerId": handle.owner_id(),
            "roles": true,
        }),
        || {
            println!(
                "{} of {}:",
                crate::fmt::plural(members.len(), "member"),
                handle.display()
            );
            // Names and full ids differ in width, so pad the first column to keep roles aligned.
            let shown: Vec<String> = members
                .iter()
                .map(|m| crate::fmt::with_name(&m.identity_id, &names))
                .collect();
            let width = shown.iter().map(|s| s.chars().count()).max().unwrap_or(0);
            for (who, m) in shown.iter().zip(&members) {
                println!(
                    "  {who:<width$}  {}",
                    role_word(handle, &m.identity_id, m.role)
                );
            }
        },
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROLES: [Role; 4] = [Role::Maintainer, Role::Writer, Role::Triage, Role::Reader];

    #[test]
    fn an_unrotated_key_says_to_rotate_first_and_what_changed() {
        let e = anyhow::anyhow!("boom");
        let text = |left| match not_rotated(&e, "o/r", "bob", &left).downcast_ref::<UserError>() {
            Some(u) => (u.to_string(), u.render("dg", false)),
            None => panic!("a UserError"),
        };
        let (title, all) = text(Unrotated::Removed(Role::Maintainer));
        assert!(title.contains("bob was removed from o/r"), "{title}");
        let rotate = all.find("dg repo keys rotate o/r").unwrap();
        let again = all
            .find("dg collab remove o/r bob --role maintainer")
            .unwrap();
        assert!(rotate < again, "{all}");
        assert!(!all.contains("keys repair"), "{all}");
        let (title, all) = text(Unrotated::RoleChanged);
        assert!(title.contains("bob's access to o/r was changed"), "{title}");
        assert!(all.contains("dg repo keys rotate o/r"), "{all}");
        assert!(!all.contains("collab remove"), "{all}");
        let demoted = |holds_key| Unrotated::RoleRemoved {
            role: Role::Maintainer,
            holds_key,
        };
        let (title, all) = text(demoted(false));
        assert!(title.contains("access to o/r was removed"), "{title}");
        assert!(all.contains("bob can still read"), "{all}");
        assert!(!all.contains("collab remove"), "{all}");
        let (title, all) = text(demoted(true));
        let want = format!(
            "bob's {} access to o/r was removed",
            Role::Maintainer.label()
        );
        assert!(title.contains(&want), "{title}");
        assert!(all.contains("dg repo keys rotate o/r"), "{all}");
        assert!(!all.contains("collab remove"), "{all}");
        assert!(!all.contains("bob can still read"), "{all}");
    }

    #[test]
    fn a_repo_with_a_members_key_wraps_every_role_and_rotates_on_removal() {
        for role in ROLES {
            assert_eq!(
                add_plan(true, role, None),
                KeyPlan {
                    wrap: true,
                    rotate: false
                },
                "{role:?}"
            );
            assert!(remove_rotates(true, role), "{role:?}");
        }
    }

    #[test]
    fn a_public_repo_without_members_content_touches_no_key() {
        for role in ROLES {
            for from in [None, Some(Role::Writer), Some(Role::Reader)] {
                assert_eq!(
                    add_plan(false, role, from),
                    KeyPlan {
                        wrap: false,
                        rotate: false
                    }
                );
            }
            assert!(!remove_rotates(false, role));
        }
    }

    #[test]
    fn a_role_change_between_human_roles_never_rotates() {
        for from in ROLES {
            for to in ROLES {
                assert!(!add_plan(true, to, Some(from)).rotate, "{from:?} -> {to:?}");
            }
        }
    }

    #[test]
    fn removing_a_maintainer_with_the_writer_role_is_refused_naming_their_access() {
        let e = wrong_role_refusal("o/r", "bob", Role::Writer, &[Role::Maintainer]).unwrap();
        assert_eq!(e.code, codes::USAGE);
        let text = e.to_string();
        assert!(
            text.contains("bob has Maintain access to o/r, not Write, Triage or Read access"),
            "{text}"
        );
        assert!(
            e.fix
                .iter()
                .any(|f| f.contains("dg collab remove o/r bob --role maintainer")),
            "{e:?}"
        );
        // The other way round: a reader removed with `--role maintainer`.
        let e = wrong_role_refusal("o/r", "rae", Role::Maintainer, &[Role::Reader]).unwrap();
        assert!(e
            .to_string()
            .contains("rae has Read access to o/r, not Maintain access"));
        assert!(e.fix.iter().any(|f| f.contains("--role reader")), "{e:?}");
        // Holding the requested document type (any of its roles), or nothing at all, passes.
        assert!(wrong_role_refusal("o/r", "t", Role::Writer, &[Role::Triage]).is_none());
        assert!(wrong_role_refusal(
            "o/r",
            "m",
            Role::Maintainer,
            &[Role::Maintainer, Role::Writer]
        )
        .is_none());
        assert!(wrong_role_refusal("o/r", "x", Role::Writer, &[]).is_none());
    }

    #[test]
    fn roles_are_named_as_on_github() {
        let repo = forge_core::scope::RepoRef {
            forge: forge_core::network::ForgeIds::test_forge(),
            repo_id: "R".into(),
            owner_id: "alice".into(),
            name: "proj".into(),
            visibility: Visibility::Public,
        };
        assert_eq!(role_word(&repo, "alice", Role::Maintainer), "Owner");
        assert_eq!(role_word(&repo, "bob", Role::Maintainer), "Maintain");
        assert_eq!(role_word(&repo, "bob", Role::Writer), "Write");
        assert_eq!(role_word(&repo, "bob", Role::Triage), "Triage");
        assert_eq!(role_word(&repo, "bob", Role::Reader), "Read");
    }
}
