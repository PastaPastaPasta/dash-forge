//! `dg storage` — the user's storage profiles and a repo's storage policy.
//!
//! - `add | list | remove` — manage `~/.config/dash-forge/storage.toml` (secrets are
//!   `env:`/`keychain:` references; values are never written, printed or sent anywhere).
//! - `test <profile>` — put/get/delete a probe object, then check the public read URL and
//!   browser CORS, printing the exact provider CORS config to paste when it is missing.
//! - `use <profiles>` — set `dash.storage` / `dash.replicas` in git config: where
//!   `git push` stores packs.
//! - `advertise <repo>` — write the policy's mode + public read URLs to the on-chain
//!   `config.backend` so readers know where to look.
//! - `status <repo>` — per-URI availability matrix for a repo's packs.

use std::process::Command as Process;

use anyhow::{bail, Context, Result};
use forge_core::user_error::{codes, UserError};
use serde_json::json;

use forge_core::backends::ipfs::{is_pinata_upload, PINATA_PSA_ENDPOINT, PINATA_UPLOAD_API};
use forge_core::backends::{IpfsBackend, PackBackend, PackMeta, S3Backend, Uri};
use forge_core::storage::copies::{count_copies, policy_copies, CopyCount};
use forge_core::storage::cors::{cors_fix, kubo_cors_fix, probe_cors, provider_of};
use forge_core::storage::policy::{
    git_config_scoped, git_config_scoped_with, parse_git_bool, pick_scoped, GitConfigRun,
};
use forge_core::storage::profiles::{
    valid_profile_name, KeyId, KuboProfile, PinningProfile, PlatformProfile, S3Profile,
};
use forge_core::storage::publish::{
    profile_problems, refuse_unpublishable, ALLOW_PRIVATE_URI_GIT_KEY,
};
use forge_core::storage::{
    PackReader, Profile, ResolvedPolicy, SecretRef, StoragePolicy, StorageProfiles,
    PLATFORM_PROFILE,
};

use crate::common::{resolve, RepoRef};
use crate::context::Ctx;
use crate::{ProfileKindArg, StorageAddArgs, StorageCommand};

/// Dispatch a `storage` subcommand.
pub async fn run(ctx: &Ctx, cmd: &StorageCommand) -> Result<()> {
    match cmd {
        StorageCommand::Status { repo } => status(ctx, repo).await,
        StorageCommand::Add(args) => add(ctx, args).await,
        StorageCommand::List => list(ctx).await,
        StorageCommand::Remove { name } => remove(ctx, name).await,
        StorageCommand::Test { name } => test(ctx, name).await,
        StorageCommand::Use {
            profiles,
            replicas,
            platform_fallback,
            global,
        } => use_profiles(ctx, profiles, *replicas, *platform_fallback, *global).await,
        StorageCommand::Share {
            repo,
            profiles,
            copies,
            stop,
        } => share(ctx, repo, profiles.as_deref(), *copies, *stop).await,
        StorageCommand::Advertise { repo, remote } => advertise(ctx, repo, remote.as_deref()).await,
        StorageCommand::Mirror(cmd) => crate::pack_mirror::run(ctx, cmd).await,
        StorageCommand::Sync(cmd) => crate::sync::run_key_command(ctx, cmd).await,
    }
}

fn need(field: Option<&String>, flag: &str, kind: &str) -> Result<String> {
    field
        .cloned()
        .with_context(|| format!("--{flag} is required for a {kind} profile"))
}

fn secret_ref(value: Option<&String>, flag: &str) -> Result<Option<SecretRef>> {
    value
        .map(|v| v.parse::<SecretRef>().with_context(|| format!("--{flag}")))
        .transpose()
}

/// Build a profile from `dg storage add` flags.
#[allow(clippy::too_many_lines)]
pub(crate) fn profile_from_args(a: &StorageAddArgs) -> Result<Profile> {
    let kind = a.kind.ok_or_else(|| {
        crate::errors::usage(
            "--kind is required (s3, ipfs-kubo, ipfs-pinning-service, pinata or platform)",
        )
    })?;
    let s3_only = [
        ("endpoint", a.endpoint.is_some()),
        ("region", a.region.is_some()),
        ("bucket", a.bucket.is_some()),
        ("public-url", a.public_url.is_some()),
        ("prefix", a.prefix.is_some()),
        ("access-key-id", a.access_key_id.is_some()),
        ("secret-access-key", a.secret_access_key.is_some()),
        ("session-token", a.session_token.is_some()),
        ("virtual-hosted", a.virtual_hosted),
    ];
    let ipfs_only = [
        ("api", a.api.is_some()),
        ("gateway", a.gateway.is_some()),
        ("public-gateway", a.public_gateway.is_some()),
        ("api-auth", a.api_auth.is_some()),
    ];
    let pin_only = [
        ("pinning-endpoint", a.pinning_endpoint.is_some()),
        ("pinning-token", a.pinning_token.is_some()),
        ("pin-timeout-secs", a.pin_timeout_secs.is_some()),
    ];
    let reject = |flags: &[(&str, bool)], kind: &str| -> Result<()> {
        if let Some((f, _)) = flags.iter().find(|(_, set)| *set) {
            return Err(crate::errors::usage(format!(
                "--{f} does not apply to a {kind} profile"
            )));
        }
        Ok(())
    };
    let profile = match kind {
        ProfileKindArg::S3 => {
            reject(&ipfs_only, "s3")?;
            reject(&pin_only, "s3")?;
            Profile::S3(S3Profile {
                endpoint: need(a.endpoint.as_ref(), "endpoint", "s3")?,
                region: a.region.clone().unwrap_or_else(|| "us-east-1".into()),
                bucket: need(a.bucket.as_ref(), "bucket", "s3")?,
                path_style: !a.virtual_hosted,
                public_url: a.public_url.clone(),
                prefix: a.prefix.clone().unwrap_or_default(),
                access_key_id: a
                    .access_key_id
                    .as_deref()
                    .map(KeyId::parse)
                    .transpose()
                    .context("--access-key-id")?,
                secret_access_key: secret_ref(a.secret_access_key.as_ref(), "secret-access-key")?,
                session_token: secret_ref(a.session_token.as_ref(), "session-token")?,
                allow_private_uri: a.allow_private_uri,
            })
        }
        ProfileKindArg::IpfsKubo => {
            reject(&s3_only, "ipfs-kubo")?;
            reject(&pin_only, "ipfs-kubo")?;
            Profile::IpfsKubo(KuboProfile {
                api: need(a.api.as_ref(), "api", "ipfs-kubo")?,
                gateway: a.gateway.clone(),
                public_gateway: a.public_gateway.clone(),
                api_auth: secret_ref(a.api_auth.as_ref(), "api-auth")?,
                allow_private_uri: a.allow_private_uri,
            })
        }
        ProfileKindArg::IpfsPinningService => {
            reject(&s3_only, "ipfs-pinning-service")?;
            Profile::IpfsPinningService(PinningProfile {
                api: need(a.api.as_ref(), "api", "ipfs-pinning-service")?,
                gateway: a.gateway.clone(),
                public_gateway: a.public_gateway.clone(),
                api_auth: secret_ref(a.api_auth.as_ref(), "api-auth")?,
                pinning_endpoint: need(
                    a.pinning_endpoint.as_ref(),
                    "pinning-endpoint",
                    "ipfs-pinning-service",
                )?,
                pinning_token: secret_ref(a.pinning_token.as_ref(), "pinning-token")?
                    .context("--pinning-token is required for an ipfs-pinning-service profile")?,
                pin_timeout_secs: a.pin_timeout_secs,
                allow_private_uri: a.allow_private_uri,
            })
        }
        ProfileKindArg::Pinata => {
            reject(&s3_only, "pinata")?;
            reject(
                &[
                    ("api", a.api.is_some()),
                    ("gateway", a.gateway.is_some()),
                    ("api-auth", a.api_auth.is_some()),
                    ("pinning-endpoint", a.pinning_endpoint.is_some()),
                ],
                "pinata",
            )?;
            Profile::IpfsPinningService(PinningProfile {
                api: PINATA_UPLOAD_API.into(),
                gateway: None,
                public_gateway: a.public_gateway.clone(),
                api_auth: None,
                pinning_endpoint: PINATA_PSA_ENDPOINT.into(),
                pinning_token: secret_ref(a.pinning_token.as_ref(), "pinning-token")?.context(
                    "--pinning-token (a Pinata JWT reference) is required for a pinata profile",
                )?,
                pin_timeout_secs: a.pin_timeout_secs,
                allow_private_uri: a.allow_private_uri,
            })
        }
        ProfileKindArg::Platform => {
            if a.allow_private_uri {
                return Err(crate::errors::usage(
                    "--allow-private-uri does not apply to a platform profile",
                ));
            }
            reject(&s3_only, "platform")?;
            reject(&ipfs_only, "platform")?;
            reject(&pin_only, "platform")?;
            Profile::Platform(PlatformProfile {})
        }
    };
    profile.validate()?;
    Ok(profile)
}

/// `dg storage add`: from flags, or — with no arguments at all, in a terminal — the prompt
/// flow ([`crate::storage_wizard`]).
async fn add(ctx: &Ctx, args: &StorageAddArgs) -> Result<()> {
    let Some(name) = args.name.as_deref() else {
        let no_args = *args == StorageAddArgs::default();
        if no_args && ctx.interactive() {
            let default_before = crate::sync::global_default_policy();
            let added = crate::storage_wizard::run(
                &mut crate::prompt::TtyPrompter,
                ctx.network().web_origin(),
            )
            .await?;
            let saved = StorageProfiles::load()?.profiles.get(&added.name).cloned();
            let _ = crate::sync::after_profile_change(ctx, &added.name, saved.as_ref()).await;
            if let Some(policy) =
                crate::sync::global_default_policy().filter(|p| Some(p) != default_before.as_ref())
            {
                crate::sync::after_default_policy(ctx, &policy).await;
            }
            return Ok(());
        }
        return Err(UserError::new(codes::USAGE, "storage profile not added: no profile name")
            .cause(if no_args {
                "the interactive setup needs a terminal, and runs only without --json and --yes"
            } else {
                "flags were given without the profile name"
            })
            .fix("pass the profile as flags: `dg storage add <name> --kind s3 --endpoint … --bucket …` (see `dg storage add --help`)")
            .fix("run `dg storage add` with no arguments in a terminal to be asked for each value")
            .into());
    };
    let (profile, path, replaced) = save_profile(name, args)?;
    let _ = crate::sync::after_profile_change(ctx, name, Some(&profile)).await;
    let unresolved: Vec<String> = profile
        .secret_refs()
        .iter()
        .filter(|(_, r)| !r.is_available())
        .map(|(f, r)| format!("{f} → {r}"))
        .collect();
    let url_warnings = publish_warnings(&profile);
    ctx.emit(
        json!({
            "status": if replaced { "replaced" } else { "added" },
            "profile": name,
            "kind": profile.kind(),
            "path": path.display().to_string(),
            "unresolvedSecrets": unresolved,
            "warnings": url_warnings,
            "allowPrivateUri": profile.allow_private_uri(),
        }),
        || {
            println!(
                "{} storage profile {name:?} ({}) in {}",
                if replaced { "Replaced" } else { "Added" },
                profile.kind(),
                path.display()
            );
            for u in &unresolved {
                println!("  note: secret {u} does not resolve yet (set it before pushing)");
            }
            for w in &url_warnings {
                println!("  warning: {w}");
            }
            println!("  next: dg storage test {name}");
        },
    );
    Ok(())
}

/// Validate `name` and the flags, then add (or replace) the profile in storage.toml.
/// Returns the profile, the file, and whether a profile of that name was replaced.
pub(crate) fn save_profile(
    name: &str,
    args: &StorageAddArgs,
) -> Result<(Profile, std::path::PathBuf, bool)> {
    if !valid_profile_name(name) {
        return Err(crate::errors::usage(format!(
            "profile name {name:?} must be letters, digits, '-', '_' or '.'"
        )));
    }
    let profile = profile_from_args(args)?;
    let path = StorageProfiles::default_path()?;
    let mut profiles = StorageProfiles::load_from(&path)?;
    let replaced = profiles
        .profiles
        .insert(name.to_string(), profile.clone())
        .is_some();
    profiles.save_to(&path)?;
    Ok((profile, path, replaced))
}

/// Warnings about the addresses `profile` would record on chain, one line each, saying
/// whether a push will refuse them.
pub(crate) fn publish_warnings(profile: &Profile) -> Vec<String> {
    profile_problems(profile)
        .iter()
        .map(|p| {
            let consequence = if !p.problem.refused() {
                ""
            } else if profile.allow_private_uri() {
                " allow_private_uri is set, so pushes record it anyway."
            } else {
                " `git push` refuses to record it unless you pass `-o allow-private-uri` or \
                 re-add the profile with --allow-private-uri."
            };
            format!("{}: {}.{consequence}", p.field, p.describe())
        })
        .collect()
}

/// git config `dash.allowPrivateUri`, or `remote.<remote>.dashAllowPrivateUri` by the
/// helper's scope rule ([`pick_scoped`]).
pub(crate) fn allow_private_uri_config(remote: Option<&str>) -> Result<bool> {
    let value = pick_scoped(
        remote.and_then(|r| git_config_scoped(&format!("remote.{r}.dashAllowPrivateUri"))),
        git_config_scoped(ALLOW_PRIVATE_URI_GIT_KEY),
    );
    Ok(value
        .map(|v| parse_git_bool(ALLOW_PRIVATE_URI_GIT_KEY, &v))
        .transpose()?
        .unwrap_or(false))
}

/// The command-line override a `dg` command offers for a non-public address.
pub(crate) const ALLOW_FLAG: &str = "--allow-private-uri";

/// Refuse (E501) before anything is written when one of `targets` would record a read
/// address that is not public https on chain, unless the command's own override (`flag`:
/// its name, and whether it was given), git config `dash.allowPrivateUri` (or
/// `remote.<remote>.dashAllowPrivateUri`, by the same scope rule as the helper) or the
/// profile's own `allow_private_uri` allows it. The same rule `git push` applies.
pub(crate) fn check_publishable<'a>(
    targets: impl IntoIterator<Item = (&'a str, &'a Profile)>,
    flag: Option<(&str, bool)>,
    remote: Option<&str>,
    lead: &str,
) -> Result<()> {
    let from_git = allow_private_uri_config(remote)?;
    let given = flag.is_some_and(|(_, on)| on);
    refuse_unpublishable(targets, given || from_git, lead, flag.map(|(f, _)| f)).map_err(Into::into)
}

/// Whether two synced values of a profile differ in their secrets alone (a rotated credential).
fn only_secrets_differ(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    use forge_core::user_sync::storage::profile_meaning;
    let without_secrets = |v: &serde_json::Value| {
        let mut m = profile_meaning(v, false);
        m["secrets"] = serde_json::Value::Null;
        m
    };
    without_secrets(a) == without_secrets(b)
}

/// The synced entries `dg storage share` writes: every named profile as synced (a profile only in
/// storage.toml, or one whose synced copy differs, is uploaded from storage.toml) and the
/// repository's policy over them. Errors name the profile, never a secret.
fn share_changes(
    names: &[String],
    copies: Option<usize>,
    repo_id: &str,
    local: &StorageProfiles,
    synced: Option<&forge_core::user_sync::SlotDoc>,
    at: u64,
) -> Result<forge_core::user_sync::SlotDoc> {
    use forge_core::user_sync::{storage as us, SlotDoc, SLOT_STORAGE};
    let mut changes = SlotDoc::new(SLOT_STORAGE);
    let mut external = 0usize;
    for name in names {
        if name == PLATFORM_PROFILE {
            continue;
        }
        // As first sync does: a name the synced copy holds is shared as synced (this computer's
        // copy never overwrites it account-wide), one it removed is not revived, and only a name
        // it has never held is uploaded from storage.toml.
        let entry = synced.and_then(|d| d.entries.get(&us::profile_key(name)));
        let profile = match (entry, local.profiles.get(name)) {
            (Some(e), _) if e.v.is_none() => {
                return Err(UserError::new(
                    codes::STORAGE_POLICY,
                    format!("{name} was removed from your synced storage on another device"),
                )
                .fix(format!(
                    "add it again with `dg storage add {name} …`, then share it"
                ))
                .into());
            }
            (Some(e), Some(p)) => {
                let held = e.v.as_ref().expect("live");
                if let Some(v) = us::profile_to_synced(p)
                    .ok()
                    .filter(|v| !us::same_profile_value(held, v))
                {
                    let err = UserError::new(
                        codes::STORAGE_POLICY,
                        format!("{name} in storage.toml differs from your synced {name}"),
                    )
                    .cause("`dg storage share` shares only the synced copy, and never replaces it with this computer's");
                    let err = if only_secrets_differ(held, &v) {
                        err.fix(format!(
                            "if you rotated its credentials here, run `dg storage add {name}` again with all its settings and the new secret in place: that updates the synced copy"
                        ))
                        .fix("or share the synced copy under another name")
                    } else {
                        err.fix("share the synced copy under another name, or remove this computer's copy from storage.toml")
                    };
                    return Err(err.into());
                }
                us::profile_from_synced(held).ok().flatten()
            }
            (Some(e), None) => {
                e.v.as_ref()
                    .and_then(|v| us::profile_from_synced(v).ok().flatten())
            }
            (None, Some(p)) => {
                let value = us::profile_to_synced(p).map_err(|e| {
                    UserError::new(codes::STORAGE_POLICY, format!("{name} can't be shared"))
                        .cause(e.to_string())
                        .fix("set its secrets in this shell or keychain, then run it again")
                })?;
                changes.set(&us::profile_key(name), at, value.clone());
                us::profile_from_synced(&value).ok().flatten()
            }
            (None, None) => None,
        };
        let Some(profile) = profile else {
            return Err(crate::errors::not_found(
                format!("no usable storage profile {name:?}"),
                "`dg storage list` lists the profiles",
            ));
        };
        if !profile.is_platform() {
            external += 1;
        }
    }
    if external == 0 {
        return Err(UserError::new(
            codes::STORAGE_POLICY,
            "name at least one storage profile other than platform",
        )
        .fix("to stop sharing, run `dg storage share <repo> --stop`")
        .into());
    }
    let most = names.len().min(8);
    if copies.is_some_and(|c| c == 0 || c > most) {
        return Err(UserError::new(
            codes::STORAGE_POLICY,
            format!("--copies must be 1 to {most}"),
        )
        .cause("a copy goes to a different profile named here, and 8 copies is the most")
        .into());
    }
    let policy = StoragePolicy {
        targets: names.to_vec(),
        replicas: copies,
        platform_fallback: false,
    };
    changes.set(&us::repo_key(repo_id), at, us::policy_to_synced(&policy));
    Ok(changes)
}

/// The owner's sync key on this computer, or why there is none (never asking for a passphrase).
fn owner_sync_key(ctx: &Ctx, me: &str) -> Result<forge_core::user_sync::SyncKey> {
    use forge_core::user_sync::key::LocalKey;
    match forge_core::user_sync::key::load(&ctx.network_label(), me) {
        LocalKey::Held(key) => Ok(key),
        LocalKey::Locked => Err(UserError::new(
            codes::USAGE,
            "settings sync is off for this run: its key is in a passphrase-sealed file",
        )
        .fix("set DASH_FORGE_PASSPHRASE and run it again")
        .into()),
        LocalKey::Absent => Err(UserError::new(
            codes::USAGE,
            "settings sync is off on this computer",
        )
        .fix("sign in with your wallet: `dg auth login --wallet`")
        .into()),
    }
}

/// Comma-separated profile names, trimmed, each once, in order.
fn profile_names(list: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for n in list.split(',').map(str::trim).filter(|n| !n.is_empty()) {
        if !out.iter().any(|o| o == n) {
            out.push(n.to_string());
        }
    }
    out
}

fn confirm_share(
    ctx: &Ctx,
    repo: &str,
    profiles: Option<&[String]>,
    maintainers: usize,
    old_grants: usize,
    slot_bytes: usize,
) -> Result<()> {
    let (action, grants, bytes) = match profiles {
        None => (
            format!("Stop sharing storage with {repo}'s maintainers"),
            0,
            slot_bytes,
        ),
        Some(names) => (
            format!(
                "Share {} with {} on {repo}",
                names.join(", "),
                crate::fmt::plural(maintainers, "maintainer")
            ),
            maintainers,
            2 * slot_bytes,
        ),
    };
    // One settings slot and one share, plus access to revoke or grant.
    let writes = 2 + old_grants + grants;
    crate::sync::confirm_writes(ctx, &action, writes, bytes, false)
}

/// `dg storage share <owner/repo> <profiles> [--copies N]` and `--stop`: set (or remove) the storage
/// a repository's maintainers get, then lend it to them (`identity-synced-state.md` §5).
async fn share(
    ctx: &Ctx,
    repo: &str,
    profiles: Option<&str>,
    copies: Option<usize>,
    stop: bool,
) -> Result<()> {
    use forge_core::user_sync::{self as us, SlotDoc, UserSync, SLOT_STORAGE};
    ctx.require_confirmable("dg storage share")?;
    let Some(contract) = ctx.target.v2.as_ref().and_then(|f| f.user.clone()) else {
        return Err(
            UserError::new(codes::UNSUPPORTED, "sync isn't available on this network").into(),
        );
    };
    let s = crate::common::Session::open(ctx, repo).await?;
    let me = s.identity.id();
    if s.repo.owner_id() != me {
        return Err(UserError::new(
            codes::USAGE,
            "only the repository's owner sets the storage its maintainers get",
        )
        .into());
    }
    let key = owner_sync_key(ctx, &me)?;
    let names = profile_names(profiles.unwrap_or_default());
    let local = StorageProfiles::load()?;
    let repo_id = s.repo.id().to_string();
    let maintainers = us::repo::current_maintainers(&s.client, &s.repo).await?;
    let done = crate::sync::Writer::new(&s.client, &s.bridge, &s.identity)
        .with_store(&contract, async |store| {
            let sync = UserSync::new(&key, store);
            let current = sync.read_slot(SLOT_STORAGE).await?.map(|r| r.doc);
            let at = us::now_ms();
            let had_entry = current
                .as_ref()
                .is_some_and(|d| d.get(&us::storage::repo_key(&repo_id)).is_some());
            let changes = if stop {
                // Always a tombstone: an older entry another device merges later loses to it.
                let mut c = SlotDoc::new(SLOT_STORAGE);
                c.remove(&us::storage::repo_key(&repo_id), at);
                c
            } else {
                share_changes(&names, copies, &repo_id, &local, current.as_ref(), at)?
            };
            let existing = store.grants_of_repo(&me, &repo_id).await?;
            let mut proposed = current.unwrap_or_else(|| SlotDoc::new(SLOT_STORAGE));
            proposed.merge(&changes);
            confirm_share(
                ctx,
                repo,
                (!stop).then_some(names.as_slice()),
                maintainers.len(),
                existing.len(),
                proposed.to_json()?.len(),
            )?;
            if !changes.entries.is_empty() {
                sync.merge_into(SLOT_STORAGE, &changes).await?;
            }
            Ok((
                sync.reconcile_repo_by_rule(&repo_id, &maintainers).await?,
                had_entry,
            ))
        })
        .await?;
    let (done, had_entry) = done;
    let shown = s.repo.display();
    if !stop && !done.shared {
        return Err(UserError::new(
            codes::STORAGE_POLICY,
            format!("the storage for {shown} was saved, but isn't shared"),
        )
        .cause("another device changed your synced storage at the same time")
        .fix("check `dg storage list`, then run it again")
        .into());
    }
    ctx.emit(
        json!({
            "status": if stop { "stopped" } else { "shared" },
            "repo": shown,
            "profiles": if stop { Vec::new() } else { names.clone() },
            "epoch": done.epoch,
            "granted": done.granted,
            "waiting": done.waiting,
            "revoked": done.revoked,
        }),
        || print_shared(&shown, &names, &done, stop, had_entry),
    );
    Ok(())
}

fn print_shared(
    shown: &str,
    names: &[String],
    done: &forge_core::user_sync::Reconciled,
    stop: bool,
    had_entry: bool,
) {
    if stop && !done.stopped {
        println!("Nothing was shared with this repo's maintainers.");
        if had_entry {
            println!("Your own pushes to {shown} use your default storage again.");
        }
    } else if stop {
        println!(
            "Stopped sharing storage with {shown}'s maintainers; your own pushes to it use your default storage again. {}",
            forge_core::user_sync::rotate_pointer()
        );
        for m in &done.revoked {
            println!("  {m} lost access.");
        }
    } else {
        println!(
            "{shown}'s maintainers push to {} (Platform fees stay theirs).",
            names.join(", ")
        );
        if !done.waiting.is_empty() {
            println!(
                "  {} get it after signing in with a wallet once",
                done.waiting.join(", ")
            );
        }
    }
}

/// A one-line, secret-free description of a profile.
fn describe(profile: &Profile) -> String {
    match profile {
        Profile::S3(p) => format!(
            "{} bucket {} ({}, {}){}",
            p.endpoint,
            p.bucket,
            p.region,
            if p.path_style {
                "path-style"
            } else {
                "virtual-hosted"
            },
            p.public_url.as_ref().map_or_else(
                || ", private (no public_url)".to_string(),
                |u| format!(", public {u}")
            )
        ),
        Profile::IpfsKubo(p) => format!("kubo {}", p.api),
        Profile::IpfsPinningService(p) if is_pinata_upload(&p.api) => "Pinata (no node)".into(),
        Profile::IpfsPinningService(p) => format!("kubo {} + pins {}", p.api, p.pinning_endpoint),
        Profile::Platform(_) => "on-chain chunk documents".into(),
    }
}

async fn list(ctx: &Ctx) -> Result<()> {
    use forge_core::user_sync::Origin;
    let path = StorageProfiles::default_path()?;
    let local = StorageProfiles::load_from(&path)?;
    let sync = crate::sync::state(ctx);
    let effective = crate::sync::merged(ctx, &local).await;
    let profiles = &effective.profiles;
    let origin_word = |name: &str| match effective.origin.get(name) {
        Some(Origin::Synced) => "synced",
        Some(Origin::Both) => "local+synced",
        Some(Origin::LocalOverSynced) => "local (synced copy differs)",
        Some(Origin::Shared) => "shared",
        _ => "local",
    };
    let mut rows: Vec<_> = profiles
        .profiles
        .iter()
        .map(|(name, p)| {
            let secrets: Vec<_> = p
                .secret_refs()
                .iter()
                .map(|(f, r)| json!({ "field": f, "ref": r.to_string(), "available": r.is_available() }))
                .collect();
            json!({ "name": name, "kind": p.kind(), "target": describe(p), "secrets": secrets, "builtIn": false, "origin": origin_word(name) })
        })
        .collect();
    // The human list shows the built-in profile too; so does the JSON (QW-081).
    rows.push(json!({
        "name": PLATFORM_PROFILE,
        "kind": "platform",
        "target": "on-chain chunk documents",
        "secrets": [],
        "builtIn": true,
    }));
    let unusable: Vec<_> = effective
        .unusable
        .iter()
        .map(|(n, why)| json!({ "name": n, "why": why }))
        .collect();
    let synced_here = matches!(&sync, crate::sync::SyncState::On { .. });
    let moved = match &sync {
        crate::sync::SyncState::On { key, contract } if !ctx.json => match ctx.connect().await {
            Ok(client) => crate::sync::moved_away(&client, contract, key).await,
            Err(_) => false,
        },
        _ => false,
    };
    let off_line = match &sync {
        crate::sync::SyncState::Off if !ctx.json => crate::sync::off_reason(ctx).await.line(),
        _ => "",
    };
    ctx.emit(
        json!({
            "path": path.display().to_string(),
            "profiles": rows,
            "ipfsGateways": profiles.ipfs_gateways(),
            "sync": sync.label(),
            "unusableSynced": unusable,
        }),
        || {
            println!("Storage profiles ({}):", path.display());
            if profiles.profiles.is_empty() {
                println!("  (none — add one with `dg storage add <name> --kind …`)");
            }
            for (name, p) in &profiles.profiles {
                let origin = if synced_here {
                    format!("  [{}]", origin_word(name))
                } else {
                    String::new()
                };
                println!("  {name:<16} {:<22} {}{origin}", p.kind(), describe(p));
                for (field, r) in p.secret_refs() {
                    let state = if r.is_available() { "set" } else { "NOT SET" };
                    println!("  {:<16} {:<22}   {field} = {r} ({state})", "", "");
                }
            }
            println!("  {PLATFORM_PROFILE:<16} {:<22} built in", "platform");
            println!(
                "IPFS read gateways: {}",
                profiles.ipfs_gateways().join(", ")
            );
            for (name, why) in &effective.unusable {
                println!("  synced profile {name} is not usable here: {why}");
            }
            match &sync {
                crate::sync::SyncState::On { .. } if moved => {
                    println!("Note: {}", crate::sync::ADD_KEY_NOTE);
                }
                crate::sync::SyncState::On { .. } => {
                    println!("Synced with your identity: profiles marked synced come from another device.");
                }
                crate::sync::SyncState::Off => println!("{off_line}"),
                crate::sync::SyncState::Locked => println!(
                    "Settings sync is off for this run: its key is in a passphrase-sealed file; set DASH_FORGE_PASSPHRASE to use it"
                ),
                crate::sync::SyncState::Unavailable => {}
            }
        },
    );
    Ok(())
}

async fn remove(ctx: &Ctx, name: &str) -> Result<()> {
    let path = StorageProfiles::default_path()?;
    let mut profiles = StorageProfiles::load_from(&path)?;
    let Some(removed) = profiles.profiles.remove(name) else {
        let effective = crate::sync::merged(ctx, &profiles).await;
        if effective.origin.get(name) == Some(&forge_core::user_sync::Origin::Synced) {
            if !crate::sync::after_profile_change(ctx, name, None).await {
                return Err(UserError::new(
                    codes::UNEXPECTED,
                    format!("synced storage profile {name:?} was not removed"),
                )
                .cause(
                    "the change did not reach your identity's synced settings (see the note above)",
                )
                .fix(format!("run `dg storage remove {name}` again"))
                .into());
            }
            ctx.emit(
                json!({ "status": "removed", "profile": name, "synced": true }),
                || println!("Removed synced storage profile {name:?} from your identity (every device stops using it)."),
            );
            return Ok(());
        }
        return Err(crate::errors::not_found(
            format!("no storage profile {name:?} in {}", path.display()),
            "`dg storage list` lists the profiles",
        ));
    };
    profiles.save_to(&path)?;
    // The profile is gone first: a keychain that cannot be reached must not keep it.
    let secrets = remove_owned_secrets(name, &removed, &profiles, forge_core::keychain::delete);
    let _ = crate::sync::after_profile_change(ctx, name, None).await;
    ctx.emit(
        json!({ "status": "removed", "profile": name, "keychain": secrets.to_json() }),
        || {
            println!("Removed storage profile {name:?}. Repos whose dash.storage names it will refuse to push until it is re-added or dropped from dash.storage.");
            secrets.print();
        },
    );
    Ok(())
}

/// What `dg storage remove` did with the keychain entries the removed profile referenced.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct SecretCleanup {
    /// The profile's own entry (`dash-forge/<profile>`), deleted.
    deleted: Vec<String>,
    /// The profile's own entry, referenced but not in the keychain (nothing to delete).
    absent: Vec<String>,
    /// The profile's own entry, kept because another profile still names it:
    /// `(reference, profile)`.
    shared: Vec<(String, String)>,
    /// The profile's own entry, which could not be deleted: `(reference, why)`.
    failed: Vec<(String, String)>,
    /// Every other entry it referenced (another service, another profile's name, a
    /// `dg auth` key): never touched.
    foreign: Vec<String>,
}

/// Delete the keychain entry `dg storage add` stores a pasted secret under for profile
/// `name` (`keychain:dash-forge/<name>`), when the removed profile references it and no
/// profile in `remaining` still does. Every other entry it references is left alone and
/// reported: one under another service, a `dg auth` key (`dash-forge/<network>/<id>`), or
/// another profile's `dash-forge/<other>` entry, which may be a secret the user stored by
/// hand. `delete` is [`forge_core::keychain::delete`] (`Ok(false)`: no such entry).
pub(crate) fn remove_owned_secrets(
    name: &str,
    removed: &Profile,
    remaining: &StorageProfiles,
    mut delete: impl FnMut(&str, &str) -> forge_core::Result<bool>,
) -> SecretCleanup {
    use forge_core::keychain::SERVICE;
    let mut out = SecretCleanup::default();
    let mut seen = std::collections::BTreeSet::new();
    for (_, r) in removed.secret_refs() {
        let SecretRef::Keychain { service, account } = r else {
            continue;
        };
        let reference = r.to_string();
        if !seen.insert(reference.clone()) {
            continue;
        }
        if service != SERVICE || account != name {
            out.foreign.push(reference);
            continue;
        }
        let user = remaining
            .profiles
            .iter()
            .find(|(_, p)| p.secret_refs().iter().any(|(_, o)| *o == r))
            .map(|(other, _)| other.clone());
        if let Some(other) = user {
            out.shared.push((reference, other));
            continue;
        }
        match delete(service, account) {
            Ok(true) => out.deleted.push(reference),
            Ok(false) => out.absent.push(reference),
            Err(e) => out.failed.push((reference, e.to_string())),
        }
    }
    out
}

impl SecretCleanup {
    fn to_json(&self) -> serde_json::Value {
        let pairs = |v: &[(String, String)], k: &str| -> Vec<serde_json::Value> {
            v.iter().map(|(r, x)| json!({ "ref": r, k: x })).collect()
        };
        json!({
            "deleted": self.deleted,
            "notFound": self.absent,
            "keptSharedWith": pairs(&self.shared, "profile"),
            "failed": pairs(&self.failed, "error"),
            "notOwned": self.foreign,
        })
    }

    fn print(&self) {
        let store = forge_core::keychain::store_name();
        for r in &self.deleted {
            println!("Deleted its secret {r} from the {store}.");
        }
        for r in &self.absent {
            println!("{r} was not in the {store}; nothing to delete.");
        }
        for (r, other) in &self.shared {
            println!("Kept {r}: profile {other:?} still uses it.");
        }
        for (r, why) in &self.failed {
            // Only `keychain:dash-forge/<profile>` entries are ever deleted (or fail to be).
            let service = forge_core::keychain::SERVICE;
            let account = r
                .strip_prefix(&format!("keychain:{service}/"))
                .unwrap_or_default();
            let by_hand = if cfg!(target_os = "macos") {
                format!("`security delete-generic-password -s {service} -a {account}`")
            } else {
                format!("the {store}")
            };
            eprintln!("warning: could not delete {r} ({why}); remove it with {by_hand}");
        }
        for r in &self.foreign {
            println!("Left {r} in place: dg storage add did not create it for this profile.");
        }
    }
}

/// One storage check.
struct Step {
    name: &'static str,
    ok: bool,
    warn: bool,
    detail: String,
}

/// The checks [`run_checks`] ran, plus the provider fixes to print.
#[derive(Default)]
pub(crate) struct Report {
    steps: Vec<Step>,
    pub fixes: Vec<String>,
    /// Print each row as it is recorded (human mode), so a slow check shows progress.
    live: bool,
    /// The web app origin the browser CORS checks present ([`forge_core::network::Network::web_origin`]).
    origin: &'static str,
}

impl Report {
    fn record(&mut self, name: &'static str, ok: bool, warn: bool, detail: String) {
        if self.live {
            let mark = match (ok, warn) {
                (false, _) => "FAIL",
                (true, true) => "WARN",
                (true, false) => " OK ",
            };
            println!("  [{mark}] {name:<14} {detail}");
        }
        self.steps.push(Step {
            name,
            ok,
            warn,
            detail,
        });
    }

    /// A problem that does not fail the test (what works still works).
    fn warn(&mut self, name: &'static str, detail: impl Into<String>) {
        self.record(name, true, true, detail.into());
    }

    fn pass(&mut self, name: &'static str, detail: impl Into<String>) {
        self.record(name, true, false, detail.into());
    }

    fn fail(&mut self, name: &'static str, detail: impl Into<String>) {
        self.record(name, false, false, detail.into());
    }

    /// Record `res` as step `name`; `Some(value)` on success.
    fn check<T, E: std::fmt::Display>(
        &mut self,
        name: &'static str,
        res: std::result::Result<T, E>,
        ok_detail: impl FnOnce(&T) -> String,
    ) -> Option<T> {
        match res {
            Ok(v) => {
                self.pass(name, ok_detail(&v));
                Some(v)
            }
            Err(e) => {
                self.fail(name, e.to_string());
                None
            }
        }
    }

    pub fn ok(&self) -> bool {
        self.steps.iter().all(|s| s.ok)
    }

    /// The names of the failing checks.
    pub fn failed(&self) -> Vec<&'static str> {
        self.steps
            .iter()
            .filter(|s| !s.ok)
            .map(|s| s.name)
            .collect()
    }

    /// The names of the checks that only warned.
    pub fn warnings(&self) -> Vec<&'static str> {
        self.steps
            .iter()
            .filter(|s| s.warn)
            .map(|s| s.name)
            .collect()
    }

    /// The `--json` rows.
    pub fn steps_json(&self) -> Vec<serde_json::Value> {
        self.steps
            .iter()
            .map(|s| json!({"step": s.name, "ok": s.ok, "warn": s.warn, "detail": s.detail}))
            .collect()
    }
}

/// Run every check for `profile` (the same ones for `dg storage test` and the end of the
/// `dg storage add` prompts): a signed PUT, a signed GET, an anonymous GET through the
/// public URL, the browser CORS preflight for `Range`, and a delete of the probe (IPFS:
/// add + pin, gateway reads, unpin). `live` prints each row as it finishes. The CORS checks
/// present `origin`, the web app of the network in use.
pub(crate) async fn run_checks(profile: &Profile, live: bool, origin: &'static str) -> Report {
    run_checks_with_auth(profile, live, None, origin).await
}

/// The managed node verifies with its private token even when no keychain is available.
/// An override stays in memory; it never enters the environment or storage.toml.
pub(crate) async fn run_checks_with_auth(
    profile: &Profile,
    live: bool,
    auth: Option<&str>,
    origin: &'static str,
) -> Report {
    let http = forge_core::storage::http_client();
    let mut r = Report {
        live,
        origin,
        ..Report::default()
    };
    for w in publish_warnings(profile) {
        r.warn("public address", w);
    }
    match profile {
        Profile::Platform(_) => r.pass(
            "platform",
            "on-chain storage needs no probe; `dg auth balance` shows the credits it spends",
        ),
        Profile::S3(p) => test_s3(p, &http, &mut r).await,
        Profile::IpfsKubo(_) | Profile::IpfsPinningService(_) => {
            test_ipfs(profile, &http, &mut r, auth).await;
        }
    }
    r
}

/// A unique probe body (so a cached/stale object can never pass for this run's upload).
fn probe_body() -> Vec<u8> {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    format!("dash-forge storage probe {nonce}\n").into_bytes()
}

/// GET `url` anonymously and require exactly `body`; on success, check browser CORS.
async fn check_public_read(
    r: &mut Report,
    http: &reqwest::Client,
    name: &'static str,
    url: &str,
    body: &[u8],
) -> bool {
    let got = forge_core::backends::HttpsBackend::with_client(http.clone())
        .get_capped(&Uri(url.to_string()), body.len() as u64)
        .await;
    match got {
        Ok(b) if b == body => r.pass(name, format!("anonymous GET {url} OK")),
        Ok(_) => r.fail(
            name,
            format!("{url} served different bytes (a stale cache?)"),
        ),
        Err(e) => r.fail(name, format!("{url}: {e}")),
    }
    let ok = r.steps.last().is_some_and(|s| s.ok);
    if ok {
        let cors = probe_cors(http, url, r.origin).await;
        if !cors.browser_ok() {
            r.fail("browser CORS", cors.problems.join("; "));
        } else if cors.warnings.is_empty() {
            r.pass(
                "browser CORS",
                "GET + Range preflight allowed, Content-Range exposed",
            );
        } else {
            r.warn(
                "browser CORS",
                format!(
                    "GET + Range preflight allowed; {}",
                    cors.warnings.join("; ")
                ),
            );
        }
    }
    ok
}

async fn test(ctx: &Ctx, name: &str) -> Result<()> {
    let profiles = crate::sync::merged(ctx, &StorageProfiles::load()?)
        .await
        .profiles;
    let profile = profiles
        .get(name)
        .with_context(|| format!("no storage profile {name:?} (see `dg storage list`)"))?;
    if !ctx.json {
        println!("Testing storage profile {name:?} ({}):", profile.kind());
    }
    let r = run_checks(&profile, !ctx.json, ctx.network().web_origin()).await;

    let ok = r.ok();
    let body = json!({
        "profile": name,
        "kind": profile.kind(),
        "ok": ok,
        "steps": r.steps_json(),
        "fixes": r.fixes,
    });
    if ctx.json && !ok {
        // Printed once, with the error block, by the renderer.
    } else {
        ctx.emit(body.clone(), || {
            for f in &r.fixes {
                println!("\nFix:\n{f}");
            }
            let warned = r.warnings();
            if ok && !warned.is_empty() {
                println!(
                    "\nChecks passed with warnings ({}): pushes work, but read the [WARN] rows above.",
                    warned.join(", ")
                );
            } else if ok {
                println!(
                    "\nAll checks passed — run `dg storage use <profiles>` in a repo to push here."
                );
            } else {
                println!("\nSome checks failed (see above).");
            }
        });
    }
    if ok {
        return Ok(());
    }
    let failed = r.failed();
    let mut err = UserError::new(
        codes::STORAGE_TEST,
        format!("storage profile {name:?} failed its checks"),
    )
    .cause(format!("failing: {}", failed.join(", ")))
    .fix(format!(
        "fix what the failing rows name (a CORS fix is printed above), then `dg storage test {name}`"
    ));
    if failed == ["browser CORS"] {
        err = err.note(
            "git push and clone work without CORS; only the web app cannot read this storage",
        );
    }
    Err(crate::errors::reported(err, body))
}

async fn test_s3(p: &S3Profile, http: &reqwest::Client, r: &mut Report) {
    let Some(cfg) = r.check("credentials", p.to_config(), |c| {
        if c.credentials.is_some() {
            "resolved (SigV4 signing)".into()
        } else {
            "none — anonymous requests (only a public-write bucket accepts them)".into()
        }
    }) else {
        return;
    };
    let backend = S3Backend::with_client(cfg, S3Backend::client());
    let body = probe_body();
    let key = backend.object_key(&format!(
        "probe/dg-storage-test-{}.txt",
        forge_core::backends::sigv4::sha256_hex(&body)
    ));

    if r.check(
        "put",
        backend.put_object(&key, &body, "text/plain").await,
        |()| format!("wrote {key} (signed PUT)"),
    )
    .is_none()
    {
        return;
    }
    match backend.get_object(&key, None).await {
        Ok(b) if b == body => r.pass("get", "read back identical bytes (signed GET)"),
        Ok(b) => r.fail("get", format!("read back {} bytes that differ", b.len())),
        Err(e) => r.fail("get", e.to_string()),
    }

    if let Some(url) = backend.public_url(&key) {
        let steps_before = r.steps.len();
        let public_ok = check_public_read(r, http, "public read", &url, &body).await;
        let cors_failed = r.steps[steps_before..]
            .iter()
            .any(|s| s.name == "browser CORS" && !s.ok);
        if !public_ok {
            r.fixes.push(format!(
                "Make objects publicly readable at public_url ({}). R2: Settings → Public access \
                 → enable the r2.dev subdomain or connect a custom domain. B2: make the bucket \
                 allPublic. AWS: a bucket policy granting s3:GetObject on {}/*, or CloudFront. \
                 MinIO: `mc anonymous set download <alias>/{}`.",
                p.public_url.as_deref().unwrap_or_default(),
                p.bucket,
                p.bucket
            ));
        } else if cors_failed {
            let fix = cors_fix(provider_of(&p.endpoint), &p.bucket, r.origin);
            r.fixes.push(fix);
        }
    } else {
        r.pass(
            "public read",
            "no public_url: only CLIs holding this profile can read these packs (browsers and \
             other users use the repo's other copies)",
        );
    }

    r.check("delete", backend.delete_object(&key).await, |()| {
        "probe removed".into()
    });
}

#[allow(clippy::too_many_lines)]
async fn test_ipfs(
    profile: &Profile,
    http: &reqwest::Client,
    r: &mut Report,
    auth_override: Option<&str>,
) {
    let (api, local_gw, public_gw, api_auth) = match profile {
        Profile::IpfsKubo(p) => (&p.api, &p.gateway, &p.public_gateway, &p.api_auth),
        Profile::IpfsPinningService(p) => (&p.api, &p.gateway, &p.public_gateway, &p.api_auth),
        _ => return,
    };
    let auth = if is_pinata_upload(api) {
        None
    } else {
        let Some(auth) = r.check(
            "credentials",
            auth_override.map_or_else(
                || api_auth.as_ref().map(SecretRef::resolve).transpose(),
                |value| Ok(Some(forge_core::keystore::Secret::new(value))),
            ),
            |a| {
                if a.is_some() {
                    "RPC auth resolved".into()
                } else {
                    "no RPC auth".into()
                }
            },
        ) else {
            return;
        };
        auth
    };
    let pinning = match profile {
        Profile::IpfsPinningService(p) if is_pinata_upload(api) => {
            let Some(token) = r.check("pinata jwt", p.pinning_token.resolve(), |_| {
                format!("{} resolved", p.pinning_token)
            }) else {
                return;
            };
            Some(forge_core::backends::ipfs::PinningServiceConfig {
                endpoint: p.pinning_endpoint.trim_end_matches('/').to_string(),
                token,
                timeout: forge_core::backends::ipfs::DEFAULT_PIN_TIMEOUT,
                poll_interval: std::time::Duration::from_secs(2),
            })
        }
        _ => None,
    };
    let kubo = IpfsBackend::with_client(
        forge_core::backends::ipfs::IpfsConfig {
            api: Some(api.trim_end_matches('/').to_string()),
            api_auth: auth,
            gateway: public_gw
                .clone()
                .or_else(|| local_gw.clone())
                .unwrap_or_default(),
            pinning,
        },
        http.clone(),
    );
    let pinata = is_pinata_upload(api);
    if r.check(
        if pinata { "pinata key" } else { "kubo api" },
        kubo.version().await,
        |v| {
            if pinata {
                "Pinata accepted the key".into()
            } else {
                format!("kubo {v} at {api}")
            }
        },
    )
    .is_none()
    {
        return;
    }
    let body = probe_body();
    let Some(uris) = r.check(
        "add + pin",
        kubo.put(&body, &PackMeta::for_bytes(&body)).await,
        |u| {
            format!(
                "{} (CIDv1 raw-leaves, matches the local derivation, pinned)",
                u[0]
            )
        },
    ) else {
        return;
    };
    let cid = IpfsBackend::cid_of(&uris[0]).unwrap_or_default();
    if let Some(gw) = local_gw {
        let url = format!("{}/ipfs/{cid}", gw.trim_end_matches('/'));
        match forge_core::backends::HttpsBackend::with_client(http.clone())
            .get_capped(&Uri(url.clone()), body.len() as u64)
            .await
        {
            Ok(b) if b == body => r.pass("gateway", format!("GET {url} OK")),
            Ok(_) => r.fail("gateway", format!("{url} served different bytes")),
            Err(e) => r.fail("gateway", format!("{url}: {e}")),
        }
    }
    if let Some(gw) = public_gw {
        let url = format!("{}/ipfs/{cid}", gw.trim_end_matches('/'));
        let before = r.steps.len();
        check_public_read(r, http, "public gateway", &url, &body).await;
        if r.steps[before..]
            .iter()
            .any(|s| s.name == "browser CORS" && !s.ok)
        {
            r.fixes.push(kubo_cors_fix().to_string());
        }
    } else {
        let gateways = StorageProfiles::load().unwrap_or_default().ipfs_gateways();
        check_shared_gateways(r, http, gateways, &cid, &body).await;
    }
    if let Profile::IpfsPinningService(p) = profile {
        if !pinata {
            test_pinning_auth(p, http, r).await;
        }
    }
    r.check("cleanup", kubo.unpin(&cid).await, |()| {
        "probe unpinned".into()
    });
}

/// How long `dg storage test` gives the shared gateways to find a fresh probe CID.
const SHARED_GATEWAY_FETCH: std::time::Duration = std::time::Duration::from_secs(30);

/// A profile without `public_gateway`: readers can only fetch what it stores through the
/// shared gateway list (`[read] ipfs_gateways`, else the defaults), which must find this node
/// on the IPFS network. Ask each live one for the probe just added; warn (never fail: git
/// push works either way) when none serves it, since then an IPFS-only repo is unreadable.
async fn check_shared_gateways(
    r: &mut Report,
    http: &reqwest::Client,
    gateways: Vec<String>,
    cid: &str,
    body: &[u8],
) {
    if r.live {
        println!(
            "  ....   {:<14} asking {} for the probe (up to {} s)…",
            "shared gateway",
            crate::fmt::plural(gateways.len(), "shared gateway"),
            SHARED_GATEWAY_FETCH.as_secs()
        );
    }
    let results = forge_core::storage::read::fetch_from_gateways(
        http,
        &gateways,
        cid,
        body,
        SHARED_GATEWAY_FETCH,
    )
    .await;
    if let Some((gw, _)) = results.iter().find(|(_, res)| res.is_ok()) {
        r.pass(
            "shared gateway",
            format!("{gw} fetched the probe (no public_gateway is set)"),
        );
        return;
    }
    let tried = results
        .iter()
        .filter_map(|(gw, res)| res.as_ref().err().map(|e| format!("{gw}: {e}")))
        .collect::<Vec<_>>()
        .join("; ");
    r.warn(
        "shared gateway",
        format!(
            "no IPFS gateway could fetch what this node stores ({}), so readers cannot clone \
             or browse a repo stored only here. Set a public gateway that reaches this node \
             (`dg storage add <name> … --public-gateway https://…`), add one that does to \
             [read] ipfs_gateways in storage.toml, or add a second, non-IPFS profile to \
             the repo's policy",
            if tried.is_empty() {
                "no gateways configured".to_string()
            } else {
                tried
            }
        ),
    );
}

async fn test_pinning_auth(p: &PinningProfile, http: &reqwest::Client, r: &mut Report) {
    let Some(token) = r.check("pinning token", p.pinning_token.resolve(), |_| {
        format!("{} resolved", p.pinning_token)
    }) else {
        return;
    };
    let cfg = forge_core::backends::ipfs::PinningServiceConfig {
        endpoint: p.pinning_endpoint.trim_end_matches('/').to_string(),
        token,
        timeout: std::time::Duration::from_secs(p.pin_timeout_secs.unwrap_or(120)),
        poll_interval: std::time::Duration::from_secs(2),
    };
    let client = forge_core::backends::ipfs::PinningClient::new(http, &cfg);
    r.check("pinning api", client.check_auth().await, |()| {
        format!("authenticated to {}", p.pinning_endpoint)
    });
}

pub(crate) fn git_config(global: bool, args: &[&str]) -> Result<()> {
    let mut cmd = Process::new("git");
    cmd.arg("config");
    if global {
        cmd.arg("--global");
    }
    let out = cmd.args(args).output().context("running git config")?;
    // `--unset` of an absent key exits 5; that is fine.
    if !out.status.success() && out.status.code() != Some(5) {
        bail!(
            "git config {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

/// How the live packs of the repository behind this git repository's `dash://` remote
/// compare with a storage policy (F-15: a policy only applies to packs pushed after it).
pub(crate) struct ExistingCopies {
    /// `owner/name`.
    pub repo: String,
    /// The copies the policy asks for.
    pub required: usize,
    /// What the manifests record.
    pub count: CopyCount,
    /// The command that stores one consolidated pack under the policy.
    pub fix: String,
}

impl ExistingCopies {
    /// The copies the policy asks for, in words (`1 copy`, `2 copies`).
    pub fn required_copies(&self) -> String {
        let noun = if self.required == 1 { "copy" } else { "copies" };
        format!("{} {noun}", self.required)
    }

    /// One line: how many live packs have fewer copies than the policy asks for.
    pub fn summary(&self) -> String {
        format!(
            "{} of {} of {} have fewer than {} ({})",
            self.count.thin.len(),
            crate::fmt::plural(self.count.live, "live pack"),
            self.repo,
            self.required_copies(),
            crate::fmt::plural(
                self.count.thin.iter().map(|t| t.size_bytes).sum::<u64>(),
                "byte"
            )
        )
    }
}

/// This git repository's forge remote, as `(name, dash:// URL)`: `origin` when it is one,
/// else the first `dash://` remote.
fn dash_remote_url() -> Option<(String, String)> {
    dash_remote_url_in(std::path::Path::new("."))
}

/// [`dash_remote_url`] of the repository at `dir`.
fn dash_remote_url_in(dir: &std::path::Path) -> Option<(String, String)> {
    let out = Process::new("git")
        .current_dir(dir)
        .args(["config", "--get-regexp", r"^remote\..*\.url$"])
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let remotes: Vec<(&str, &str)> = text
        .lines()
        .filter_map(|l| l.split_once(' '))
        .filter(|(_, url)| url.starts_with("dash://"))
        .collect();
    remotes
        .iter()
        .find(|(k, _)| *k == "remote.origin.url")
        .or_else(|| remotes.first())
        .map(|(k, url)| {
            let name = k.trim_start_matches("remote.").trim_end_matches(".url");
            (name.to_string(), (*url).to_string())
        })
}

/// Whether this git repository's forge remote names `repo`: its id, or its owner (id or DPNS
/// name, as the URL gives it) and name. What a command that follows the clone's storage
/// policy checks first, so a policy is never applied to another repository.
pub(crate) fn dash_remote_is(repo: &forge_core::scope::RepoRef, owner_label: &str) -> bool {
    let Some((owner, name)) =
        dash_remote_url().and_then(|(_, url)| crate::publish::parse_dash_url(&url))
    else {
        return false;
    };
    match name {
        None => owner == repo.id(),
        Some(name) => {
            name == repo.name()
                && (owner == repo.owner_id() || owner.eq_ignore_ascii_case(owner_label))
        }
    }
}

/// The name of this git repository's forge (`dash://`) remote, when it has one.
pub(crate) fn dash_remote_name() -> Option<String> {
    dash_remote_url().map(|(name, _)| name)
}

/// The repository this git repository's forge remote names, as a `dg` repository argument
/// (`owner/name`, or the repo id of a `dash://<id>` remote).
pub(crate) fn clone_repo() -> Option<String> {
    let (_, url) = dash_remote_url()?;
    Some(match crate::publish::parse_dash_url(&url)? {
        (owner, Some(name)) => format!("{owner}/{name}"),
        (id, None) => id,
    })
}

/// The storage policy a push through this repository's forge remote uses: its
/// `remote.<name>.dash*` settings over `dash.*`, by the helper's scope rule.
pub(crate) fn push_policy() -> Result<ResolvedPolicy> {
    Ok(push_policy_in(std::path::Path::new("."))?.resolve(&StorageProfiles::load()?)?)
}

/// The unresolved storage policy a push through the forge remote of the repository at `dir`
/// uses ([`push_policy`]'s rule: `remote.<name>.dash*` over `dash.*`).
pub(crate) fn push_policy_in(dir: &std::path::Path) -> Result<StoragePolicy> {
    let scoped = |key: &str| {
        git_config_scoped_with(key, |args| {
            match Process::new("git")
                .current_dir(dir)
                .args(args)
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
            {
                Ok(out) if out.status.success() => {
                    GitConfigRun::Found(String::from_utf8_lossy(&out.stdout).into_owned())
                }
                Ok(out) if out.status.code() == Some(1) => GitConfigRun::Unset,
                _ => GitConfigRun::Failed,
            }
        })
    };
    let remote = dash_remote_url_in(dir).map(|(name, _)| name);
    let value = |remote_key: &str, key: &str| {
        pick_scoped(
            remote
                .as_deref()
                .and_then(|r| scoped(&format!("remote.{r}.{remote_key}"))),
            scoped(&format!("dash.{key}")),
        )
    };
    Ok(StoragePolicy::from_git_values(
        value("dashStorage", "storage").as_deref(),
        value("dashReplicas", "replicas").as_deref(),
        value("dashPlatformFallback", "platformFallback").as_deref(),
    )?)
}

/// The command that repacks `repo` onto every target of `policy`, Platform included, each
/// of which must confirm: the consolidated pack then has the copies the policy asks for,
/// and so covers every pack recorded before it ([`count_copies`]).
fn repack_command(repo: &str, policy: &ResolvedPolicy) -> String {
    format!(
        "dg repack {repo} --profile {}",
        policy.target_names().join(",")
    )
}

/// Count the copies of every live pack of this git repository's forge repo against what
/// `policy` can make ([`policy_copies`]). `Ok(None)` when there is no `dash://` remote or
/// the policy asks for one copy (every stored pack has one). Reads only (no spend), within
/// 15 seconds.
pub(crate) async fn existing_copies(
    ctx: &Ctx,
    policy: &ResolvedPolicy,
) -> Result<Option<ExistingCopies>> {
    let required = policy_copies(policy);
    if required <= 1 {
        return Ok(None);
    }
    let Some((_, url)) = dash_remote_url() else {
        return Ok(None);
    };
    let (owner, name) = crate::publish::parse_dash_url(&url)
        .with_context(|| format!("remote URL {url} is not dash://<owner>/<repo>"))?;
    let viewer = ctx.identity_id_hint();
    let read = async {
        // Reads only: no identity needed.
        let client = ctx.connect().await?;
        let handle = match &name {
            Some(n) => {
                forge_core::resolve::resolve_named_for(&client, &owner, viewer.as_deref(), n)
                    .await?
            }
            None => forge_core::resolve::resolve_id(&client, &owner).await?,
        };
        let svc = forge_core::repo::RepoService::reader(&client);
        let manifests = svc.read_pack_manifests(&handle).await?;
        let roles = svc.copy_roles(&handle).await?;
        anyhow::Ok((handle.display(), manifests, roles))
    };
    let (repo, manifests, roles) = tokio::time::timeout(std::time::Duration::from_secs(15), read)
        .await
        .map_err(|_| anyhow::anyhow!("reading the pack manifests timed out after 15 s"))??;
    Ok(Some(ExistingCopies {
        count: count_copies(&manifests, &roles, required),
        fix: repack_command(&repo, policy),
        repo,
        required,
    }))
}

/// The names in `policy` that resolved to Platform storage under another name (a saved
/// `kind = "platform"` profile), which `dash.storage` records as `platform`.
fn platform_aliases<'a>(policy: &'a StoragePolicy, resolved: &ResolvedPolicy) -> Vec<&'a str> {
    policy
        .targets
        .iter()
        .filter(|t| *t != PLATFORM_PROFILE && !resolved.external.iter().any(|(n, _)| n == *t))
        .map(String::as_str)
        .collect()
}

#[allow(clippy::too_many_lines)] // one flow: set the policy, then say what it leaves behind
async fn use_profiles(
    ctx: &Ctx,
    list: &str,
    replicas: Option<usize>,
    platform_fallback: bool,
    global: bool,
) -> Result<()> {
    let effective = crate::sync::merged(ctx, &StorageProfiles::load()?).await;
    let profiles = effective.profiles;
    let replicas_s = replicas.map(|r| r.to_string());
    let fallback_s = platform_fallback.then_some("true");
    let policy = StoragePolicy::from_git_values(Some(list), replicas_s.as_deref(), fallback_s)?;
    let resolved = policy.resolve(&profiles)?;
    let names = resolved.target_names().join(",");
    git_config(global, &["dash.storage", &names])?;
    match replicas {
        Some(r) => git_config(global, &["dash.replicas", &r.to_string()])?,
        None => git_config(global, &["--unset", "dash.replicas"])?,
    }
    if platform_fallback {
        git_config(global, &["dash.platformFallback", "true"])?;
    } else {
        git_config(global, &["--unset", "dash.platformFallback"])?;
    }
    if global {
        crate::sync::after_default_policy(ctx, &policy).await;
    }
    let url_warnings: Vec<String> = resolved
        .external
        .iter()
        .flat_map(|(n, p)| {
            publish_warnings(p)
                .into_iter()
                .map(move |w| format!("{n}: {w}"))
        })
        .collect();
    // A policy only applies to packs pushed after it: say what that leaves behind, from the
    // repo's manifests when they can be read (free reads), else in general.
    let existing = if global {
        Ok(None)
    } else {
        existing_copies(ctx, &resolved).await
    };
    // QW3-072: the repository's public config still names the storage it was created with
    // (the web's badge); say so when this policy differs.
    let advertised = if global {
        Advertised::NoClone
    } else {
        advertised_elsewhere(ctx, &resolved).await
    };
    ctx.emit(
        json!({
            "storage": names,
            "replicas": resolved.replicas,
            "platformFallback": resolved.platform_fallback,
            "scope": if global { "global" } else { "repo" },
            "warnings": url_warnings,
            "advertisedMode": match &advertised {
                Advertised::Elsewhere(_, mode) => Some(*mode),
                _ => None,
            },
            "existingPacks": match &existing {
                Ok(e) => e.as_ref().map(|e| json!({
                    "repo": e.repo,
                    "live": e.count.live,
                    "belowPolicy": e.count.thin.len(),
                    "fix": e.fix,
                })),
                Err(err) => Some(json!({ "error": format!("{err:#}") })),
            },
        }),
        || {
            println!(
                "git push will store packs on: {names} (need {} of {}){}",
                resolved.replicas,
                resolved.total(),
                if resolved.platform_fallback { ", falling back to Platform" } else { "" }
            );
            for alias in platform_aliases(&policy, &resolved) {
                println!("note: {alias} is Dash Platform storage, which git config records as `platform`");
            }
            for w in &url_warnings {
                println!("warning: {w}");
            }
            match &existing {
                Ok(Some(e)) if !e.count.thin.is_empty() => {
                    println!(
                        "Packs already pushed keep the copies they were stored with: {}.",
                        e.summary()
                    );
                    println!(
                        "  Store them again under this policy as one consolidated pack (it asks first; one pack and one browse-index upload per target, plus two small manifest writes):\n  {}",
                        e.fix
                    );
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) if policy_copies(&resolved) <= 1 => {}
                other => {
                    if let Err(e) = other {
                        println!("(could not count the copies of packs already pushed: {e:#})");
                    }
                    println!(
                        "This applies to packs pushed from now on; packs already pushed keep the copies they were stored with. \
                         To store them under this policy as one consolidated pack: {}",
                        repack_command("<owner>/<repo>", &resolved)
                    );
                }
            }
            // QW4-064: the hint names the clone's repository, and is left out when its config
            // already says where the packs are.
            match &advertised {
                Advertised::Elsewhere(repo, mode) => println!(
                    "note: {repo} still tells readers its packs are on {} (its public config); `dg storage advertise {repo}` records this policy  (one small on-chain config write)",
                    mode_name(*mode)
                ),
                Advertised::Unread(repo) if !resolved.external.is_empty() => println!(
                    "Tell readers where to look: dg storage advertise {repo}  (one small on-chain config write)"
                ),
                Advertised::NoClone if !resolved.external.is_empty() => println!(
                    "Tell readers where to look: dg storage advertise <owner>/<repo>  (one small on-chain config write)"
                ),
                Advertised::Matches | Advertised::Unread(_) | Advertised::NoClone => {}
            }
        },
    );
    Ok(())
}

/// What a `config.backend.mode` says, in words.
fn mode_name(mode: u8) -> &'static str {
    match mode {
        0 => "Platform",
        1 => "IPFS",
        2 => "S3-compatible storage",
        _ => "several storages",
    }
}

/// What the clone's repository's public config advertises against `policy` ([`Advertised`]).
/// A read only, with no identity, given 15 s.
async fn advertised_elsewhere(ctx: &Ctx, policy: &ResolvedPolicy) -> Advertised {
    let Some((_, url)) = dash_remote_url() else {
        return Advertised::NoClone;
    };
    let Some((owner, name)) = crate::publish::parse_dash_url(&url) else {
        return Advertised::NoClone;
    };
    // The repository as the remote names it, for a hint when its config cannot be read.
    let named = name
        .as_ref()
        .map_or_else(|| owner.clone(), |n| format!("{owner}/{n}"));
    let viewer = ctx.identity_id_hint();
    let read = async {
        let client = ctx.connect().await?;
        let handle = match &name {
            Some(n) => {
                forge_core::resolve::resolve_named_for(&client, &owner, viewer.as_deref(), n)
                    .await?
            }
            None => forge_core::resolve::resolve_id(&client, &owner).await?,
        };
        let config = forge_core::repo::RepoService::reader(&client)
            .current_config(&handle)
            .await?;
        anyhow::Ok((handle.display(), config.backend_mode, config.backend_uris))
    };
    match tokio::time::timeout(std::time::Duration::from_secs(15), read).await {
        Ok(Ok((repo, mode, _))) if mode != policy.advertised_mode() => {
            Advertised::Elsewhere(repo, mode)
        }
        // The same mode at other read URLs (another bucket) still wants an advertise.
        Ok(Ok((repo, _, uris))) if !same_uris(&uris, &policy.advertised_uris()) => {
            Advertised::Unread(repo)
        }
        Ok(Ok(_)) => Advertised::Matches,
        _ => Advertised::Unread(named),
    }
}

/// Whether two read-URL lists name the same URLs, in any order.
fn same_uris(a: &[String], b: &[String]) -> bool {
    let a: std::collections::BTreeSet<&str> = a.iter().map(String::as_str).collect();
    let b: std::collections::BTreeSet<&str> = b.iter().map(String::as_str).collect();
    a == b
}

/// What the clone's repository tells readers about its storage, against a new policy.
enum Advertised {
    /// Not inside a clone of a Forge repository (or `--global`).
    NoClone,
    /// Its public config names another storage mode: (the repository, that mode).
    Elsewhere(String, u8),
    /// Its public config already says what this policy does.
    Matches,
    /// It could not be read (the repository as the remote names it), or it advertises other
    /// read URLs than this policy's (another bucket in the same mode): advertising is advised
    /// either way.
    Unread(String),
}

async fn advertise(ctx: &Ctx, repo: &str, remote: Option<&str>) -> Result<()> {
    ctx.require_confirmable("dg storage advertise")?;
    // The same precedence the helper uses (forge_core::storage::policy::pick_scoped).
    let value = |remote_key: &str, key: &str| {
        pick_scoped(
            remote.and_then(|r| git_config_scoped(&format!("remote.{r}.{remote_key}"))),
            git_config_scoped(&format!("dash.{key}")),
        )
    };
    let storage = value("dashStorage", "storage");
    let replicas = value("dashReplicas", "replicas");
    let fallback = value("dashPlatformFallback", "platformFallback");
    let policy = StoragePolicy::from_git_values(
        storage.as_deref(),
        replicas.as_deref(),
        fallback.as_deref(),
    )?;
    let effective = crate::sync::merged(ctx, &StorageProfiles::load()?).await;
    let resolved = policy.resolve(&effective.profiles)?;
    check_publishable(
        resolved.external.iter().map(|(n, p)| (n.as_str(), p)),
        None,
        remote,
        "nothing advertised",
    )?;
    let mode = resolved.advertised_mode();
    let uris = resolved.advertised_uris();
    let repo_ref = RepoRef::parse(repo)?;
    let (client, bridge, identity) = ctx.connect_with_identity().await?;
    let handle = resolve(&client, &identity, &repo_ref).await?;
    let svc = forge_core::repo::RepoService::new(&client, &identity, &bridge);
    let next = forge_core::repo::CurrentConfig {
        backend_mode: mode,
        backend_uris: uris.clone(),
        ..svc.current_config(&handle).await?
    };
    ctx.confirm_or_cancel(&advertise_prompt(repo, &next, ctx.fiat_price()))?;
    let name = mode_name(mode);
    let doc = svc
        .set_backend(&handle, mode, Some(&uris))
        .await
        .context("writing config.backend")?;
    ctx.emit(
        json!({
            "status": if doc.is_some() { "advertised" } else { "unchanged" },
            "mode": mode,
            "uris": uris,
            "configDocId": doc,
        }),
        || match &doc {
            Some(id) => println!(
                "Advertised {name} with {} (config {id}).",
                crate::fmt::plural(uris.len(), "read URL")
            ),
            None => println!(
                "{name} with these {} is already advertised.",
                crate::fmt::plural(uris.len(), "read URL")
            ),
        },
    );
    Ok(())
}

fn advertise_prompt(
    repo: &str,
    next: &forge_core::repo::CurrentConfig,
    price: crate::fmt::Price,
) -> String {
    let name = mode_name(next.backend_mode);
    let read_from = if next.backend_uris.is_empty() {
        String::new()
    } else {
        format!(" (read from {})", next.backend_uris.join(", "))
    };
    let cost = crate::fmt::cost_line(crate::repo_settings::config_estimate(next), price);
    forge_core::user_error::one_line(&crate::fmt::safe(&format!(
        "Advertise {name} on {repo}{read_from} for {cost}?"
    )))
}

/// Probe each pack's mirror URIs and report an availability matrix. Platform-tier packs
/// (on-chain `chunk` docs) are reported as on-chain; external copies are probed live —
/// `ipfs://` URIs through every configured read gateway.
async fn status(ctx: &Ctx, repo: &str) -> Result<()> {
    // A read: a public repository's key is never opened (QW-034: a sealed key without a
    // terminal failed this with E303).
    let opened = crate::common::Reader::open(ctx, repo).await?;
    let handle = opened.repo.clone();
    let svc = opened.service();
    let manifests = svc.read_pack_manifests(&handle).await.unwrap_or_default();
    let scope = handle.scope()?;
    let roles = svc.copy_roles(&handle).await.unwrap_or_default();
    let reader = svc.repo_reader(&handle, &manifests, &roles).await;

    let mut packs = Vec::new();
    for m in &manifests {
        // Each manifest is one uploader's copy (on v2 a pack may have several).
        let mut uris: Vec<String> = m.uris.clone();
        uris.sort();
        uris.dedup();
        let locator = scope.locator(&m.owner_id, &hex::encode(m.pack_hash));
        let rows = probe_rows(m, &uris, &locator, &reader).await;
        // A pack whose recorded copies are down may still be read from a mirror someone
        // recorded for it; say so beside the DOWN rows.
        let own_copies_down = rows.iter().any(|r| r["ok"] == json!(false))
            && !rows.iter().any(|r| r["ok"] == json!(true));
        let mirror =
            if own_copies_down && handle.visibility == forge_core::rules::v2::Visibility::Public {
                Some(mirror_status(&opened.client, &handle, m, &roles, &reader).await)
            } else {
                None
            };
        packs.push(json!({
            "packHash": hex::encode(m.pack_hash),
            "uploader": m.owner_id,
            // Named, as the manifest kinds read (QW4-060: it was the raw integer).
            "kind": artifact_kind(m.kind),
            "kindCode": m.kind,
            "sizeBytes": m.size_bytes,
            "chunkCount": m.chunk_count,
            "storageTier": if m.storage == 0 { "platform" } else { "external" },
            "mirrors": rows,
            "packMirror": mirror,
        }));
    }

    ctx.emit(
        json!({
            "repoId": handle.id(),
            "packCount": manifests.len(),
            "ipfsGateways": reader.gateways(),
            "packs": packs,
        }),
        || {
            println!("Storage status for {}:", handle.display());
            if manifests.is_empty() {
                println!("  (no packs)");
            }
            for p in &packs {
                let hash = p["packHash"].as_str().unwrap_or("");
                println!(
                    "  {} {}  ({} bytes, {})",
                    p["kind"].as_str().unwrap_or("pack"),
                    &hash[..hash.len().min(12)],
                    p["sizeBytes"],
                    p["storageTier"].as_str().unwrap_or("")
                );
                if let Some(mirrors) = p["mirrors"].as_array() {
                    for m in mirrors {
                        let mark = match m["ok"].as_bool() {
                            Some(true) => "OK  ",
                            Some(false) => "DOWN",
                            None => " -- ",
                        };
                        println!("    [{mark}] {}", m["uri"].as_str().unwrap_or(""));
                    }
                }
                if let Some(line) = mirror_line(&p["packMirror"]) {
                    println!("    {line}");
                }
            }
        },
    );
    Ok(())
}

/// How many mirror addresses `dg storage status` probes for one pack, in the order a reader tries
/// them (members' mirrors first).
const MIRRORS_PROBED: usize = 8;

/// Whether a pack whose own copies are down is still answered by a mirror someone recorded for
/// it (`dg storage mirror add`): `{ "checked": true, "recorded": n, "serving": { uri, by } | null }`,
/// or `{ "checked": false, "detail": why }` when the records could not be read. A mirror
/// "answers" when a probe finds the pack's size there, as for the other copies: the bytes are
/// not downloaded or hashed here (a clone checks them against the pack's hash).
async fn mirror_status(
    client: &forge_core::platform::PlatformClient,
    repo: &forge_core::scope::RepoRef,
    m: &forge_core::repo::PackManifestInfo,
    roles: &forge_core::repo::RoleMap,
    reader: &PackReader,
) -> serde_json::Value {
    let checked = async {
        let contract = client
            .fetch_contract(repo.forge().home(forge_core::pack_mirror::DOC_PACK_MIRROR))
            .await?;
        let members = forge_core::repo::trusted_members(roles);
        let hash = hex::encode(m.pack_hash);
        forge_core::pack_mirror::mirrors_of(client, &contract, repo, &hash, &members).await
    }
    .await;
    let mirrors = match checked {
        Ok(found) => found,
        Err(e) => {
            return json!({
                "checked": false,
                "detail": forge_core::user_error::one_line(&e.to_string()),
            })
        }
    };
    let recorded = mirrors.len();
    // The addresses in the order a reader tries them (kind, caps and members' records first), so
    // what is said here is what a clone would do; a winner is credited to the record that has it.
    let hash = hex::encode(m.pack_hash);
    let order = forge_core::pack_mirror::read_order(
        repo,
        &hash,
        std::slice::from_ref(&hash),
        &mirrors,
        roles,
    );
    // Four at a time, in order: each probe ends by its own timeout, so a pack costs at most
    // `MIRRORS_PROBED / 4` of them whatever the mirrors do.
    let probed = order.len().min(MIRRORS_PROBED);
    let answers: Vec<Vec<serde_json::Value>> = {
        use futures::StreamExt as _;
        futures::stream::iter(order.iter().take(MIRRORS_PROBED))
            .map(|uri| probe_uris(std::slice::from_ref(uri), reader))
            .buffered(4)
            .collect()
            .await
    };
    for (uri, rows) in order.iter().zip(answers) {
        for row in rows {
            let size = row["sizeBytes"].as_u64();
            // A size the probe reports must be the pack's; none reported (no Content-Length)
            // still answers, and is said to be unknown.
            let size_ok = size.is_none_or(|n| m.size_bytes == 0 || n == m.size_bytes);
            if row["ok"] == json!(true) && size_ok {
                // Several records may hold one address: the one a reader ranks first is credited.
                let by = mirrors
                    .iter()
                    .filter(|x| x.uris.contains(uri))
                    .min_by_key(|x| {
                        let member = forge_core::repo::trusted_member(roles, &x.owner_id);
                        (!member, x.created_at, x.id.clone())
                    })
                    .map_or("", |x| x.owner_id.as_str());
                return json!({
                    "checked": true,
                    "recorded": recorded,
                    "addresses": order.len(),
                    "probed": probed,
                    "serving": { "uri": row["uri"], "by": by, "sizeKnown": size.is_some() },
                });
            }
        }
    }
    json!({
        "checked": true,
        "recorded": recorded,
        "addresses": order.len(),
        "probed": probed,
        "serving": serde_json::Value::Null,
    })
}

/// The line under a pack's DOWN rows that says what its mirrors do ([`mirror_status`]); `None`
/// when mirrors do not apply (a private repository) or the pack's own copies answer.
fn mirror_line(mirror: &serde_json::Value) -> Option<String> {
    if mirror.is_null() {
        return None;
    }
    if mirror["checked"] == json!(false) {
        return Some(format!(
            "pack mirrors not checked: {}",
            crate::fmt::safe(mirror["detail"].as_str().unwrap_or("could not be read"))
        ));
    }
    let recorded = mirror["recorded"].as_u64().unwrap_or(0);
    if recorded == 0 {
        return Some("no pack mirror recorded for it".into());
    }
    let serving = &mirror["serving"];
    if serving.is_null() {
        let (addresses, probed) = (
            mirror["addresses"].as_u64().unwrap_or(0),
            mirror["probed"].as_u64().unwrap_or(0),
        );
        // Addresses past the probe limit were not tried: not the same as not answering.
        if addresses > probed {
            return Some(format!(
                "none of the first {probed} of {addresses} recorded pack mirror addresses answers; the rest were not checked ({recorded} recorded)"
            ));
        }
        return Some(format!(
            "no recorded pack mirror answers either ({recorded} recorded)"
        ));
    }
    let size = if serving["sizeKnown"] == json!(false) {
        "it did not report a size"
    } else {
        "it answers with a pack of this size"
    };
    Some(format!(
        "served by a pack mirror: {} (recorded by {}; {size}, the bytes are not checked here)",
        crate::fmt::safe(serving["uri"].as_str().unwrap_or("")),
        serving["by"].as_str().unwrap_or("")
    ))
}

/// A `packManifest.kind` by name: what the artifact is (`forge_core::pack` `KIND_*`); a
/// members-only kind (64 + k, DESIGN D6) is its plain kind's name with `members-only-` before it.
fn artifact_kind(kind: u64) -> &'static str {
    use forge_core::pack::{
        KIND_ENV_SNAPSHOT, KIND_FLAT_INDEX, KIND_GIT_PACK, KIND_HISTORY_INDEX,
        KIND_HISTORY_VERSIONS, KIND_KEY_LETTER, KIND_LONG_BODY, KIND_MAKE_PUBLIC,
        KIND_MEMBERS_LONG_BODY, KIND_OBJECT_LOCATOR, KIND_RELEASE_ASSETS, KIND_SEALED_BASE,
    };
    const MEMBERS_PACK: u8 = KIND_SEALED_BASE + KIND_GIT_PACK;
    const MEMBERS_LOCATOR: u8 = KIND_SEALED_BASE + KIND_OBJECT_LOCATOR;
    const MEMBERS_FLAT: u8 = KIND_SEALED_BASE + KIND_FLAT_INDEX;
    const MEMBERS_HISTORY: u8 = KIND_SEALED_BASE + KIND_HISTORY_INDEX;
    const MEMBERS_ASSETS: u8 = KIND_SEALED_BASE + KIND_RELEASE_ASSETS;
    const MEMBERS_VERSIONS: u8 = KIND_SEALED_BASE + KIND_HISTORY_VERSIONS;
    match u8::try_from(kind) {
        Ok(KIND_GIT_PACK) => "pack",
        Ok(KIND_OBJECT_LOCATOR) => "browse-index",
        Ok(KIND_FLAT_INDEX) => "flat-index",
        Ok(KIND_HISTORY_INDEX) => "history-index",
        Ok(KIND_RELEASE_ASSETS) => "release-assets",
        Ok(KIND_HISTORY_VERSIONS) => "history-versions",
        Ok(KIND_LONG_BODY) => "long-body",
        Ok(KIND_MAKE_PUBLIC) => "make-public",
        Ok(KIND_ENV_SNAPSHOT) => "environment",
        Ok(KIND_KEY_LETTER) => "share",
        Ok(MEMBERS_PACK) => "members-only-pack",
        Ok(MEMBERS_LOCATOR) => "members-only-browse-index",
        Ok(MEMBERS_FLAT) => "members-only-flat-index",
        Ok(MEMBERS_HISTORY) => "members-only-history-index",
        Ok(MEMBERS_ASSETS) => "members-only-release-assets",
        Ok(MEMBERS_VERSIONS) => "members-only-history-versions",
        Ok(KIND_MEMBERS_LONG_BODY) => "members-only-long-body",
        _ => "unknown",
    }
}

/// The availability rows for one pack: its on-chain copy, every http(s) URL, every
/// `ipfs://` CID on every configured gateway, and the credentialed `s3://` locators. A
/// manifest is written by whoever pushed: its URLs are probed through `reader`, so one on
/// plain http, this machine or a private network is reported, never contacted.
async fn probe_rows(
    m: &forge_core::repo::PackManifestInfo,
    uris: &[String],
    platform_locator: &str,
    reader: &PackReader,
) -> Vec<serde_json::Value> {
    let mut rows = Vec::new();
    // Platform tier (storage == 0) means the bytes are on-chain chunk docs.
    if m.storage == 0 || m.uris.is_empty() {
        rows.push(json!({
            "uri": platform_locator,
            "scheme": "platform",
            "ok": m.chunk_count > 0,
            "detail": "on-chain chunk documents",
        }));
    }
    rows.extend(probe_uris(uris, reader).await);
    rows
}

/// The availability rows for `uris`: every http(s) URL, every `ipfs://` CID on every
/// configured gateway, and the credentialed `s3://` locators.
async fn probe_uris(uris: &[String], reader: &PackReader) -> Vec<serde_json::Value> {
    use futures::StreamExt as _;
    let mut probe_urls: Vec<String> = Vec::new();
    for u in uris {
        let uri = Uri(u.clone());
        match uri.scheme() {
            Some("http" | "https") => probe_urls.push(u.clone()),
            Some("ipfs") => {
                if let Ok(cid) = IpfsBackend::cid_of(&uri) {
                    probe_urls.extend(reader.gateways().iter().map(|g| format!("{g}/ipfs/{cid}")));
                }
            }
            _ => {}
        }
    }
    probe_urls.sort();
    probe_urls.dedup();

    let mut rows = Vec::new();
    // A few at a time, in order: each probe ends by its own timeout.
    let healths: Vec<_> = futures::stream::iter(&probe_urls)
        .map(|url| reader.probe(url))
        .buffered(4)
        .collect()
        .await;
    for (url, health) in probe_urls.iter().zip(healths) {
        let Some(health) = health else {
            rows.push(json!({
                "uri": url,
                "scheme": Uri(url.clone()).scheme(),
                "ok": serde_json::Value::Null,
                "detail": reader.unfollowed(std::slice::from_ref(url)).join("; "),
            }));
            continue;
        };
        rows.push(json!({
            "uri": url,
            "scheme": Uri(url.clone()).scheme(),
            "ok": health.ok,
            "sizeBytes": health.size,
            "latencyMs": u64::try_from(health.latency.as_millis()).unwrap_or(u64::MAX),
        }));
    }
    for u in uris.iter().filter(|u| u.starts_with("s3://")) {
        rows.push(json!({
            "uri": u,
            "scheme": "s3",
            "ok": serde_json::Value::Null,
            "detail": "credentialed locator (readable with the matching storage profile)",
        }));
    }
    rows
}

#[cfg(test)]
pub(crate) mod tests {
    #[test]
    fn advertise_quotes_the_full_config_and_shows_urls_on_one_safe_line() {
        use forge_core::repo::CurrentConfig;
        let mut config = CurrentConfig {
            backend_uris: vec!["https://bucket.example/\x1b[31m\nobjects".into()],
            ..CurrentConfig::default()
        };
        let price = crate::fmt::Price::fixed_usd(30.0, true);
        let prompt = advertise_prompt("alice/demo", &config, price);
        assert!(prompt.contains("https://bucket.example/[31m objects"));
        assert!(!prompt.chars().any(char::is_control));
        config.protected_patterns = vec!["r".repeat(100)];
        config.moved_to = Some("destination".into());
        let larger = advertise_prompt("alice/demo", &config, price);
        let cost = crate::fmt::cost_line(crate::repo_settings::config_estimate(&config), price);
        assert!(larger.ends_with(&format!("for {cost}?")));
        assert_ne!(larger, prompt);
    }

    use super::*;

    #[tokio::test]
    async fn sharing_or_stopping_without_a_terminal_requires_yes_before_opening_a_repo() {
        let ctx = Ctx::scripted(false, false, false, None);
        for stop in [false, true] {
            let err = share(&ctx, "alice/demo", Some("store"), None, stop)
                .await
                .unwrap_err();
            assert_eq!(err.downcast_ref::<UserError>().unwrap().code, "E802");
        }
    }

    use clap::Parser as _;

    #[test]
    fn a_saved_platform_profile_is_named_as_platform_storage() {
        let profiles = StorageProfiles::parse(
            "[profiles.chain]\nkind = \"platform\"\n[profiles.r2]\nkind = \"s3\"\nendpoint = \"https://a.r2.cloudflarestorage.com\"\nbucket = \"b\"\n",
        )
        .unwrap();
        let aliases = |list: &str| {
            let policy = StoragePolicy::from_git_values(Some(list), None, None).unwrap();
            let resolved = policy.resolve(&profiles).unwrap();
            platform_aliases(&policy, &resolved)
                .into_iter()
                .map(str::to_string)
                .collect::<Vec<_>>()
        };
        assert_eq!(aliases("chain"), vec!["chain".to_string()]);
        assert_eq!(aliases("r2,chain"), vec!["chain".to_string()]);
        assert!(aliases("platform").is_empty());
        assert!(aliases("r2,platform").is_empty());
    }

    #[test]
    fn storage_share_sets_the_repository_entry_and_uploads_what_is_only_local() {
        use forge_core::user_sync::{storage as us, ShareRule, SlotDoc, SLOT_STORAGE};
        let local = StorageProfiles::parse(
            r#"
[profiles.nas]
kind = "ipfs-kubo"
api = "https://kubo.example.org:5001"
public_gateway = "https://gw.example.org"
"#,
        )
        .unwrap();
        let mut synced = SlotDoc::new(SLOT_STORAGE);
        let web = serde_json::json!({"settings": {"kind": "s3", "provider": "r2", "endpoint": "https://files.example.org", "region": "auto", "bucket": "b", "pathStyle": true, "publicUrl": "https://pub.example.org", "prefix": ""}, "secrets": {"accessKeyId": "AK", "secretAccessKey": "SK"}});
        synced.set("profile:web-r2", 1, web.clone());
        let names = vec![
            "nas".to_string(),
            "web-r2".to_string(),
            "platform".to_string(),
        ];
        let changes = share_changes(&names, Some(2), "REPO", &local, Some(&synced), 5).unwrap();
        // The local-only profile is uploaded; the synced one is used as it is.
        assert!(changes.get("profile:nas").is_some());
        assert!(changes.get("profile:web-r2").is_none());
        let policy = us::policy_from_synced(changes.get(&us::repo_key("REPO")).unwrap()).unwrap();
        assert_eq!(policy.targets, names);
        assert_eq!(policy.replicas, Some(2));
        // What the share rule then makes of it: both profiles, as synced.
        let mut after = synced.clone();
        after.merge(&changes);
        let ShareRule::Content(c) = ShareRule::of(Some(&after), "REPO") else {
            panic!("the repository's own entry shares")
        };
        assert_eq!(c.profiles.keys().collect::<Vec<_>>(), ["nas", "web-r2"]);
        assert_eq!(c.profiles["web-r2"], web);
        // This computer's differing copy never replaces the synced one, nor revives a removed one.
        let mut differing = synced.clone();
        differing.set(
            "profile:nas",
            2,
            serde_json::json!({"settings": {"kind": "ipfs-kubo", "provider": "kubo", "api": "https://other.example.org:5001", "gateway": "", "publicGateway": "", "pinningEndpoint": ""}, "secrets": {}}),
        );
        let nas = vec!["nas".to_string()];
        let shown = |doc: &forge_core::user_sync::SlotDoc| {
            let err = share_changes(&nas, None, "REPO", &local, Some(doc), 5).unwrap_err();
            err.downcast_ref::<UserError>()
                .map(|u| u.render("", false))
                .unwrap_or_default()
        };
        let other = shown(&differing);
        assert!(
            other.contains("another name") && !other.contains("dg storage add"),
            "{other}"
        );
        // Only the secret differs, as after a rotation done here: re-adding it is the fix.
        let mut rotated = synced.clone();
        let mut held = us::profile_to_synced(&local.profiles["nas"]).unwrap();
        held["secrets"] = serde_json::json!({"apiAuth": "Bearer old"});
        rotated.set("profile:nas", 2, held);
        let rotation = shown(&rotated);
        assert!(
            rotation.contains("run `dg storage add nas` again"),
            "{rotation}"
        );
        let mut removed = synced.clone();
        removed.remove("profile:nas", 3);
        assert!(share_changes(&nas, None, "REPO", &local, Some(&removed), 5).is_err());
        // Refusals: a name with no profile, Platform alone, and a copy count past the list.
        let missing = vec!["gone".to_string()];
        assert!(share_changes(&missing, None, "REPO", &local, Some(&synced), 5).is_err());
        let platform = vec!["platform".to_string()];
        assert!(share_changes(&platform, None, "REPO", &local, None, 5).is_err());
        let one = vec!["nas".to_string()];
        assert!(share_changes(&one, Some(2), "REPO", &local, None, 5).is_err());
        assert!(share_changes(&one, Some(0), "REPO", &local, None, 5).is_err());
        // Never more than 8 copies, however many profiles are named.
        let mut many = synced.clone();
        let mut nine = Vec::new();
        for i in 0..9 {
            let name = format!("r2-{i}");
            many.set(&format!("profile:{name}"), 1, web.clone());
            nine.push(name);
        }
        let err = share_changes(&nine, Some(9), "REPO", &local, Some(&many), 5).unwrap_err();
        assert!(err.to_string().contains("1 to 8"), "{err}");
        let eight = share_changes(&nine, Some(8), "REPO", &local, Some(&many), 5).unwrap();
        let policy = us::policy_from_synced(eight.get(&us::repo_key("REPO")).unwrap()).unwrap();
        assert_eq!(policy.replicas, Some(8));
    }

    pub(crate) fn add_args(argv: &[&str]) -> StorageAddArgs {
        let mut full = vec!["dg", "storage", "add"];
        full.extend_from_slice(argv);
        match crate::Cli::parse_from(full).command {
            crate::Command::Storage(StorageCommand::Add(a)) => *a,
            _ => panic!("expected storage add"),
        }
    }

    #[test]
    fn a_down_pack_says_what_its_mirrors_do() {
        // Q5: `storage status` showed DOWN with no word about a mirror serving it.
        assert_eq!(
            mirror_line(&serde_json::Value::Null),
            None,
            "no mirror to say anything of"
        );
        let served = json!({ "checked": true, "recorded": 2, "serving": { "uri": "https://m.example/p.pack", "by": "EnwFStj" } });
        let line = mirror_line(&served).unwrap();
        assert!(
            line.starts_with("served by a pack mirror: https://m.example/p.pack"),
            "{line}"
        );
        assert!(line.contains("recorded by EnwFStj"), "{line}");
        let none = json!({ "checked": true, "recorded": 2, "serving": null });
        assert_eq!(
            mirror_line(&none).unwrap(),
            "no recorded pack mirror answers either (2 recorded)"
        );
        let empty = json!({ "checked": true, "recorded": 0, "serving": null });
        assert_eq!(
            mirror_line(&empty).unwrap(),
            "no pack mirror recorded for it"
        );
        let unread = json!({ "checked": false, "detail": "could not reach Dash Platform" });
        assert_eq!(
            mirror_line(&unread).unwrap(),
            "pack mirrors not checked: could not reach Dash Platform"
        );
    }

    fn profiles(toml: &str) -> StorageProfiles {
        StorageProfiles::parse(toml).unwrap()
    }

    const KC_S3: &str = "[profiles.kc-s3]\nkind = \"s3\"\nendpoint = \"https://s3.example\"\n\
        bucket = \"b\"\naccess_key_id = \"AK\"\nsecret_access_key = \"keychain:dash-forge/kc-s3\"\n";

    /// Run the cleanup for profile `name` of `all` (removed from it first) against a fake
    /// keychain holding `present`; returns the report and the deletes attempted.
    fn cleanup(
        all: &str,
        name: &str,
        present: &[&str],
        fail: bool,
    ) -> (SecretCleanup, Vec<String>) {
        let mut all = profiles(all);
        let removed = all.profiles.remove(name).unwrap();
        let mut calls = Vec::new();
        let report = remove_owned_secrets(name, &removed, &all, |svc, acct| {
            calls.push(format!("{svc}/{acct}"));
            if fail {
                return Err(forge_core::Error::Config("the keychain is locked".into()));
            }
            Ok(present.contains(&acct))
        });
        (report, calls)
    }

    #[test]
    fn removing_a_profile_deletes_the_secret_the_wizard_stored_for_it() {
        // D-402: the pasted secret stayed in the keychain after `dg storage remove`.
        let (r, calls) = cleanup(KC_S3, "kc-s3", &["kc-s3"], false);
        assert_eq!(calls, ["dash-forge/kc-s3"]);
        assert_eq!(r.deleted, ["keychain:dash-forge/kc-s3"]);
        assert_eq!(r.to_json()["deleted"][0], "keychain:dash-forge/kc-s3");
    }

    #[test]
    fn a_missing_entry_or_an_unavailable_keychain_does_not_fail_the_remove() {
        let (r, _) = cleanup(KC_S3, "kc-s3", &[], false);
        assert_eq!(r.absent, ["keychain:dash-forge/kc-s3"]);
        assert!(r.deleted.is_empty());
        let (r, _) = cleanup(KC_S3, "kc-s3", &["kc-s3"], true);
        assert_eq!(r.failed.len(), 1);
        assert!(r.failed[0].1.contains("locked"), "{:?}", r.failed);
    }

    #[test]
    fn an_entry_another_profile_still_names_is_kept() {
        let both = format!(
            "{KC_S3}[profiles.copy]\nkind = \"s3\"\nendpoint = \"https://other.example\"\n\
             bucket = \"c\"\naccess_key_id = \"AK\"\nsecret_access_key = \"keychain:dash-forge/kc-s3\"\n"
        );
        let (r, calls) = cleanup(&both, "kc-s3", &["kc-s3"], false);
        assert!(calls.is_empty(), "nothing deleted: {calls:?}");
        assert_eq!(
            r.shared,
            [("keychain:dash-forge/kc-s3".to_string(), "copy".to_string())]
        );
        // Another profile's entry is never deleted by removing this one: it may be a secret
        // the user stored by hand under `dash-forge/<name>` and pointed several profiles at.
        let only_copy = both.replace(KC_S3, "");
        let (r, calls) = cleanup(&only_copy, "copy", &["kc-s3"], false);
        assert!(calls.is_empty(), "nothing deleted: {calls:?}");
        assert_eq!(r.foreign, ["keychain:dash-forge/kc-s3"]);
    }

    #[test]
    fn entries_dg_did_not_create_for_the_profile_are_never_deleted() {
        // The user's own entry (another service), and a `dg auth` identity key
        // (`dash-forge/<network>/<id>`) someone pointed a profile at.
        let own = "[profiles.p]\nkind = \"ipfs-pinning-service\"\napi = \"http://127.0.0.1:5001\"\n\
            pinning_endpoint = \"https://pins.example\"\npinning_token = \"keychain:my-vault/pin\"\n\
            api_auth = \"keychain:dash-forge/devnet-moutai/9Skb\"\n";
        let (r, calls) = cleanup(own, "p", &["pin", "devnet-moutai/9Skb"], false);
        assert!(calls.is_empty(), "nothing deleted: {calls:?}");
        assert_eq!(r.foreign.len(), 2, "{r:?}");
        // env: references have no keychain entry at all.
        let env = KC_S3.replace("keychain:dash-forge/kc-s3", "env:S3_SECRET");
        let (r, calls) = cleanup(&env, "kc-s3", &[], false);
        assert!(calls.is_empty());
        assert_eq!(r, SecretCleanup::default());
    }

    #[test]
    fn a_secret_named_twice_by_the_profile_is_deleted_once() {
        let twice = KC_S3.replace(
            "access_key_id = \"AK\"",
            "access_key_id = \"keychain:dash-forge/kc-s3\"",
        );
        let (r, calls) = cleanup(&twice, "kc-s3", &["kc-s3"], false);
        assert_eq!(calls.len(), 1);
        assert_eq!(r.deleted.len(), 1);
    }

    /// A gateway stub: `/ipfs/bafkqaaa` answers 200 (it is alive), everything else 504 (it
    /// cannot find content), like a real gateway that cannot reach a NAT-ed node.
    fn stub_gateway() -> String {
        use std::io::{BufRead as _, BufReader, Write as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                loop {
                    let mut h = String::new();
                    reader.read_line(&mut h).unwrap();
                    if h == "\r\n" || h.is_empty() {
                        break;
                    }
                }
                let status = if line.contains("/ipfs/bafkqaaa ") {
                    "200 OK"
                } else {
                    "504 Gateway Timeout"
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn status_reports_a_private_copy_without_contacting_it() {
        // An uploader's manifest naming this machine: listed, never probed.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/pack", listener.local_addr().unwrap());
        let m = forge_core::repo::PackManifestInfo {
            document_id: String::new(),
            created_at: 0,
            owner_id: String::new(),
            pack_hash: [0; 32],
            kind: 0,
            size_bytes: 1,
            object_count: 0,
            chunk_count: 0,
            storage: 1,
            uris: vec![url.clone()],
            supersedes: Vec::new(),
            tips: Vec::new(),
            created_at_block_height: 0,
        };
        let reader = PackReader::new(Vec::new(), &StorageProfiles::default());
        let rows = probe_rows(&m, &m.uris, "platform://x", &reader).await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["uri"], url.as_str());
        assert!(rows[0]["ok"].is_null(), "{rows:?}");
        let detail = rows[0]["detail"].as_str().unwrap();
        assert!(detail.contains("never followed"), "{detail}");
        assert!(
            matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "the private copy was contacted"
        );
    }

    #[tokio::test]
    async fn no_gateway_reaching_the_node_is_a_warning_not_a_failure() {
        let mut r = Report::default();
        let http = reqwest::Client::new();
        check_shared_gateways(&mut r, &http, vec![stub_gateway()], "bafkreiprobe", b"x").await;
        assert!(r.ok(), "a warning must not fail the test");
        assert_eq!(r.warnings(), ["shared gateway"]);
        let detail = &r.steps[0].detail;
        assert!(detail.contains("no IPFS gateway could fetch"), "{detail}");
        assert!(detail.contains("--public-gateway"), "{detail}");
        assert!(detail.contains("504"), "{detail}");

        // No gateways at all is the same warning.
        let mut r = Report::default();
        check_shared_gateways(&mut r, &http, vec![], "bafkreiprobe", b"x").await;
        assert_eq!(r.warnings(), ["shared gateway"]);
    }

    #[test]
    fn builds_an_r2_profile() {
        let a = add_args(&[
            "r2-main",
            "--kind",
            "s3",
            "--endpoint",
            "https://acct.r2.cloudflarestorage.com",
            "--region",
            "auto",
            "--bucket",
            "forge",
            "--public-url",
            "https://pub-1.r2.dev",
            "--access-key-id",
            "env:R2_ACCESS_KEY_ID",
            "--secret-access-key",
            "keychain:dash-forge/r2-main",
        ]);
        let Profile::S3(p) = profile_from_args(&a).unwrap() else {
            panic!()
        };
        assert!(p.path_style);
        assert_eq!(p.region, "auto");
        assert!(matches!(p.access_key_id, Some(KeyId::Ref(_))));
    }

    #[test]
    fn refuses_literal_secret_and_foreign_flags() {
        let a = add_args(&[
            "x",
            "--kind",
            "s3",
            "--endpoint",
            "https://h",
            "--bucket",
            "b",
            "--access-key-id",
            "AK",
            "--secret-access-key",
            "plain-secret-value",
        ]);
        let err = format!("{:#}", profile_from_args(&a).unwrap_err());
        assert!(err.contains("reference"), "{err}");
        assert!(!err.contains("plain-secret-value"));
        let a = add_args(&[
            "k",
            "--kind",
            "ipfs-kubo",
            "--api",
            "http://x",
            "--bucket",
            "b",
        ]);
        assert!(profile_from_args(&a).is_err());
        let a = add_args(&["k", "--kind", "ipfs-kubo"]);
        assert!(format!("{:#}", profile_from_args(&a).unwrap_err()).contains("--api"));
        // No kind: a usage error naming --kind.
        let a = add_args(&["k"]);
        assert!(format!("{:#}", profile_from_args(&a).unwrap_err()).contains("--kind"));
    }

    #[test]
    fn a_loopback_public_url_is_warned_about_and_the_flag_is_kept() {
        let base = [
            "loop",
            "--kind",
            "s3",
            "--endpoint",
            "http://127.0.0.1:9100",
            "--bucket",
            "forge",
            "--public-url",
            "http://127.0.0.1:9100/forge",
        ];
        let p = profile_from_args(&add_args(&base)).unwrap();
        let w = publish_warnings(&p);
        assert_eq!(w.len(), 1, "{w:?}");
        assert!(w[0].starts_with("public_url: 127.0.0.1:9100"), "{w:?}");
        assert!(w[0].contains("on chain forever"), "{w:?}");
        assert!(w[0].contains("-o allow-private-uri"), "{w:?}");
        let mut allowed = base.to_vec();
        allowed.push("--allow-private-uri");
        let a = add_args(&allowed);
        assert!(crate::storage_wizard::equivalent_command(&a).ends_with(" --allow-private-uri"));
        let p = profile_from_args(&a).unwrap();
        assert!(p.allow_private_uri());
        assert!(publish_warnings(&p)[0].contains("pushes record it anyway"));
        // A public https URL has nothing to say; --allow-private-uri is not for platform.
        let r2 = add_args(&[
            "r2",
            "--kind",
            "s3",
            "--endpoint",
            "https://a.r2.cloudflarestorage.com",
            "--bucket",
            "b",
            "--public-url",
            "https://files.example.org",
        ]);
        assert!(publish_warnings(&profile_from_args(&r2).unwrap()).is_empty());
        let platform = add_args(&["p", "--kind", "platform", "--allow-private-uri"]);
        assert!(profile_from_args(&platform).is_err());
    }

    #[test]
    fn warnings_pass_and_are_listed() {
        let mut r = Report::default();
        r.pass("put", "ok");
        r.warn("browser CORS", "Content-Range not exposed");
        assert!(r.ok());
        assert!(r.failed().is_empty());
        assert_eq!(r.warnings(), ["browser CORS"]);
        assert_eq!(r.steps_json()[1]["warn"], true);
        assert_eq!(r.steps_json()[1]["ok"], true);
        r.fail("get", "boom");
        assert_eq!(r.failed(), ["get"]);
    }

    #[test]
    fn the_repack_command_names_every_target_platform_included() {
        let profiles = StorageProfiles::parse(
            "[profiles.a]\nkind = \"ipfs-kubo\"\napi = \"http://127.0.0.1:5001\"\n\
             [profiles.b]\nkind = \"ipfs-kubo\"\napi = \"http://127.0.0.1:5002\"\n",
        )
        .unwrap();
        let policy = |s: &str| {
            StoragePolicy::from_git_values(Some(s), None, None)
                .unwrap()
                .resolve(&profiles)
                .unwrap()
        };
        // Every target, so the consolidated pack reaches N (Platform is one of the copies).
        let cmd = repack_command("o/r", &policy("a,b,platform"));
        assert_eq!(cmd, "dg repack o/r --profile a,b,platform");
        let cli = <crate::Cli as clap::Parser>::try_parse_from(cmd.split(' ')).unwrap();
        assert!(matches!(
            cli.command,
            crate::Command::Repack { profile: Some(ref p), .. } if p == "a,b,platform"
        ));
    }

    #[test]
    fn no_arguments_parse_as_the_empty_args_the_prompts_start_from() {
        assert_eq!(add_args(&[]), StorageAddArgs::default());
        assert_ne!(add_args(&["x"]), StorageAddArgs::default());
    }
}
