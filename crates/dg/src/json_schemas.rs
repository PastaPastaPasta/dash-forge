//! The `--json` schemas under `docs/schemas/` (written by `docs/schemas/generate.py`) against
//! dg itself:
//!
//! - every dg command is in the schema index, with a schema or a reason it prints no JSON, and
//!   the index names no command dg doesn't have;
//! - every schema compiles (JSON Schema draft 2020-12, its `common.schema.json` references
//!   resolved);
//! - the output of dg's own JSON builders, versioned as dg prints it, validates against the
//!   schema of the command that prints it;
//! - the case files in `e2e/cli/json-fixtures/` (shapes copied from reading each emitter, and
//!   wrong shapes that must fail; the e2e suite's capture checks real dg output) get the verdict each expects, so this full
//!   validator and `e2e/cli/json_check.py`, which checks the e2e suite's real output, agree.
//!
//! CI also runs `python3 docs/schemas/generate.py --check`, so a schema edited by hand without
//! its spec fails there, and `json_check.py --cases` on the same case files.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use clap::{Command, CommandFactory};
use jsonschema::{Draft, JSONSchema};
use serde_json::{json, Value};

use crate::errors::{versioned, SCHEMA_VERSION};
use crate::Cli;

fn schemas_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/schemas/dg")
}

fn read(file: &str) -> Value {
    let p = schemas_dir().join(file);
    let text = std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

/// Every leaf command of dg's CLI, as its words (`issue view`).
fn leaves() -> BTreeSet<String> {
    fn walk(c: &Command, path: &mut Vec<String>, out: &mut BTreeSet<String>) {
        let subs: Vec<&Command> = c
            .get_subcommands()
            .filter(|s| s.get_name() != "help")
            .collect();
        if subs.is_empty() {
            out.insert(path.join(" "));
            return;
        }
        for s in subs {
            path.push(s.get_name().to_string());
            walk(s, path, out);
            path.pop();
        }
    }
    let mut out = BTreeSet::new();
    walk(&Cli::command(), &mut Vec::new(), &mut out);
    out
}

/// The schema of `file`, compiled with the shared definitions.
fn compile(file: &str) -> JSONSchema {
    let common = read("common.schema.json");
    let common_id = common["$id"].as_str().unwrap().to_string();
    JSONSchema::options()
        .with_draft(Draft::Draft202012)
        .with_document(common_id, common)
        .compile(&read(file))
        .unwrap_or_else(|e| panic!("{file} does not compile: {e}"))
}

/// Why `printed` does not match `schema` (empty: it matches).
fn problems(schema: &JSONSchema, printed: &Value) -> Vec<String> {
    match schema.validate(printed) {
        Ok(()) => Vec::new(),
        Err(errors) => errors
            .map(|e| format!("{} at {}", e, e.instance_path))
            .collect(),
    }
}

/// The schema a run of `command` that exited `exit` is checked against: the command's own on
/// exit 0, the error schema otherwise (docs/VERSIONING.md).
fn schema_file(command: &str, exit: i64) -> String {
    let index = read("index.json");
    let key = if exit == 0 {
        &index["commands"][command]
    } else {
        &index["error"]
    };
    key.as_str()
        .unwrap_or_else(|| panic!("no schema for `dg {command}` (exit {exit})"))
        .to_string()
}

/// `value` as dg prints it, checked against the schema of `command`.
fn assert_valid(command: &str, value: &Value) {
    let file = schema_file(command, 0);
    let printed = versioned(value);
    let why = problems(&compile(&file), &printed);
    assert!(
        why.is_empty(),
        "`dg {command} --json` does not match {file}:\n{}\n{printed:#}",
        why.join("\n")
    );
}

/// `body` printed with `error`'s block, as a failed run prints it, checked against the error
/// schema.
fn assert_error_valid(body: &Value, error: &forge_core::user_error::UserError) {
    let printed = versioned(&crate::errors::with_error(Some(body), error));
    let why = problems(&compile("error.schema.json"), &printed);
    assert!(why.is_empty(), "{}\n{printed:#}", why.join("\n"));
}

/// `value` checked against the shared definition `name` (common.schema.json).
fn assert_def(name: &str, value: &Value) {
    let common = read("common.schema.json");
    let id = common["$id"].as_str().unwrap().to_string();
    let schema = JSONSchema::options()
        .with_draft(Draft::Draft202012)
        .with_document(id.clone(), common)
        .compile(&json!({ "$ref": format!("{id}#/$defs/{name}") }))
        .unwrap_or_else(|e| panic!("$defs/{name}: {e}"));
    let why = problems(&schema, value);
    assert!(why.is_empty(), "{}\n{value:#}", why.join("\n"));
}

fn test_repo(name: &str) -> forge_core::scope::RepoRef {
    forge_core::scope::RepoRef {
        forge: forge_core::network::ForgeIds::test_forge(),
        repo_id: format!("{name}-id"),
        owner_id: "4X5xgudNAwLhWEL3jgsisYszZXPnf33VbyaAqjbUB9Yi".into(),
        name: name.into(),
        visibility: forge_core::rules::v2::Visibility::Public,
    }
}

#[test]
fn every_command_is_in_the_index() {
    let index = read("index.json");
    assert_eq!(index["schemaVersion"], json!(SCHEMA_VERSION));
    let mut listed = BTreeSet::new();
    for key in ["commands", "noJson"] {
        for name in index[key].as_object().unwrap().keys() {
            listed.insert(name.clone());
        }
    }
    let commands = leaves();
    let missing: Vec<&String> = commands.difference(&listed).collect();
    let extra: Vec<&String> = listed.difference(&commands).collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "docs/schemas/generate.py is out of step with dg's commands: add a schema (or a reason it \
         prints no JSON) for {missing:?}; remove {extra:?}; then run python3 docs/schemas/generate.py"
    );
}

#[test]
fn every_schema_compiles_and_carries_the_version() {
    let index = read("index.json");
    for (name, file) in index["commands"].as_object().unwrap() {
        let file = file.as_str().unwrap();
        compile(file);
        let schema = read(file);
        assert_eq!(
            schema["properties"]["schemaVersion"]["const"],
            json!(SCHEMA_VERSION),
            "{name}"
        );
    }
    compile("error.schema.json");
}

#[test]
fn printed_objects_carry_the_version_and_raw_reads_do_not_need_it() {
    assert_eq!(
        versioned(&json!({"a": 1}))["schemaVersion"],
        json!(SCHEMA_VERSION)
    );
    // An array (none of dg's commands prints one but `dg api`, raw) is printed as it is.
    assert_eq!(versioned(&json!([1, 2])), json!([1, 2]));
}

#[test]
fn an_error_matches_the_error_schema() {
    let u = forge_core::user_error::UserError::new(
        forge_core::user_error::codes::USAGE,
        "issue not created: the title is empty",
    )
    .cause("a title is required")
    .fix("pass --title");
    let printed = versioned(&u.to_json());
    let schema = compile("error.schema.json");
    let why: Vec<String> = match schema.validate(&printed) {
        Ok(()) => Vec::new(),
        Err(errors) => errors.map(|e| e.to_string()).collect(),
    };
    assert!(why.is_empty(), "{}\n{printed:#}", why.join("\n"));
}

#[test]
fn builders_match_their_commands_schemas() {
    assert_valid(
        "auth balance",
        &crate::fmt::balance_json(
            "4X5xgudNAwLhWEL3jgsisYszZXPnf33VbyaAqjbUB9Yi",
            123_456_789,
            "devnet",
        ),
    );
    let policy = forge_core::rules::review::Policy {
        required_approvals: 1,
        approver_role: 1,
        required_checks: vec!["build".into()],
        ..Default::default()
    };
    let shown = crate::repo_settings::policy_json(&policy);
    assert_valid(
        "repo policy show",
        &json!({ "repo": "o/r", "policy": shown, "note": "n" }),
    );
    assert_valid(
        "repo policy show",
        &json!({ "repo": "o/r", "policy": null, "note": "n" }),
    );
    let content = forge_core::rules::merge_check::MergeContent {
        verdict: forge_core::rules::merge_check::MergeVerdict::Squash,
        combined: vec!["src/a.rs".into()],
    };
    assert_valid(
        "pr verify",
        &json!({ "pr": 3, "merged": true, "mergeContent": crate::pr::verify::content_json(&"a".repeat(40), &content) }),
    );
    let cost = crate::fmt::cost_json(45_300_000, forge_core::fiat::Price::fixed_usd(25.0, true));
    assert_valid(
        "issue comment",
        &json!({ "status": "commented", "issue": 2, "commentId": "C", "audience": crate::audience::json(forge_core::rules::v2::Audience::Members), "cost": cost }),
    );
    assert_valid(
        "label list",
        &json!({ "count": 1, "labels": [{ "name": "bug", "color": "#d73a4a", "description": "", "retired": false }] }),
    );
    // A request that created a repository says where it is.
    let mut made = json!({ "status": "done", "org": "w8org", "id": "R", "collected": 2, "threshold": 2, "broadcast": 3 });
    if let (Some(v), Some(c)) = (
        made.as_object_mut(),
        crate::org::created_json(
            &forge_core::network::Network::Testnet,
            "Org1",
            "app",
            "Repo1",
        )
        .as_object(),
    ) {
        v.extend(c.clone());
    }
    assert_valid("org sign", &made);
    assert_valid("org finish", &made);
    assert_valid(
        "ci log",
        &json!({ "name": "build", "bytes": 12, "output": "/tmp/build.log" }),
    );
    assert_valid(
        "ci log",
        &json!({ "name": "build", "bytes": 12, "log": "ok\n" }),
    );
    let ci_log_schema = compile(&schema_file("ci log", 0));
    assert!(
        !problems(
            &ci_log_schema,
            &versioned(&json!({ "name": "build", "bytes": 12 })),
        )
        .is_empty(),
        "ci log without output or log must fail oneOf"
    );
    assert!(
        !problems(
            &ci_log_schema,
            &versioned(&json!({ "name": "build", "bytes": 12, "output": "x", "log": "y" })),
        )
        .is_empty(),
        "ci log with both output and log must fail oneOf"
    );
}

// Review round 1 of the schemas: each of the commands below printed a shape its schema did not
// allow. The bodies come from the builders the commands print with.

/// `dg import`: the summary on success; the summary with the error block when it did not finish.
#[test]
fn import_summaries_match() {
    use forge_import::summary::{Status, Summary};
    let mut summary = Summary::new("devnet-sakura".into(), "github.com/o/r".into());
    for status in [Status::Ok, Status::DryRun] {
        summary.status = status;
        let (body, error) = crate::import::outcome(&summary).unwrap();
        assert!(error.is_none());
        assert_valid("import", &body);
    }
    summary.warnings.push("issue #4 skipped".into());
    for (status, error) in [
        (Status::Partial, None),
        (Status::CapExceeded, Some("would spend more than 0.1 DASH")),
        (Status::Error, Some("the source refused the token")),
    ] {
        summary.status = status;
        summary.error = error.map(String::from);
        let (body, error) = crate::import::outcome(&summary).unwrap();
        assert_error_valid(&body, &error.expect("a run that did not finish fails"));
    }
}

/// `dg search issues` / `dg search prs`: `query` is the parsed query.
#[test]
fn search_queries_match() {
    use forge_core::rules::search::{parse_issue_search, parse_pull_search, IssueQuery, PullQuery};
    let base = IssueQuery {
        state: "all".into(),
        ..IssueQuery::default()
    };
    let issues = parse_issue_search(
        "crash label:bug -label:wontfix assignee:me in:title is:closed comments:>2",
        &base,
    );
    assert_valid(
        "search issues",
        &json!({ "repo": "o/r", "query": issues.query, "notApplied": issues.unresolved, "total": 0, "count": 0, "issues": [] }),
    );
    let base = PullQuery {
        state: "all".into(),
        ..PullQuery::default()
    };
    let prs = parse_pull_search("is:draft review-requested:me label:ui", &base);
    assert_valid(
        "search prs",
        &json!({ "repo": "o/r", "query": prs.query, "notApplied": prs.unresolved, "total": 0, "count": 0, "prs": [] }),
    );
}

/// `dg repo create` / `dg init`: `membersOnly` in each outcome (on, off and why, failed with the
/// error block, null for a re-run that created nothing).
#[test]
fn create_members_only_matches() {
    use crate::publish::{members_json, MembersPlan};
    use forge_core::create::{CreateRepoResult, MembersOnly, StepOutcome};
    let result = |outcome: StepOutcome, members_only| CreateRepoResult {
        repo: test_repo("r"),
        steps: vec![("repo", outcome)],
        members_only,
        cost_credits: 1_000,
    };
    let failed = MembersOnly::Failed(std::sync::Arc::new(forge_core::Error::Config("no".into())));
    let cases = [
        (
            result(
                StepOutcome::Created,
                Some(MembersOnly::On(forge_core::keyring::Enabled::default())),
            ),
            MembersPlan::On,
            "on",
        ),
        (
            result(StepOutcome::Created, Some(failed)),
            MembersPlan::On,
            "failed",
        ),
        (
            result(StepOutcome::Created, None),
            MembersPlan::Skipped,
            "off",
        ),
        (
            result(StepOutcome::Created, None),
            MembersPlan::NoKey { on_identity: true },
            "off",
        ),
        (result(StepOutcome::Existed, None), MembersPlan::On, ""),
        (result(StepOutcome::Created, None), MembersPlan::Private, ""),
    ];
    for (r, plan, status) in cases {
        let m = members_json(&r, plan);
        assert_eq!(m["status"].as_str().unwrap_or(""), status, "{plan:?}: {m}");
        if status == "failed" {
            assert!(
                m["error"]["fix"][0]
                    .as_str()
                    .unwrap()
                    .contains("dg repo members enable"),
                "{m}"
            );
        }
        for command in ["repo create", "init"] {
            assert_valid(
                command,
                &json!({ "status": "created", "repoId": "x", "ownerId": "o", "name": "r", "membersOnly": m }),
            );
        }
    }
}

/// `dg repo create` / `dg init`: `steps` maps each document to what this run did. `dg repo
/// fork`: `refsWritten` lists the refs; an incomplete fork is printed with its error.
#[test]
fn create_steps_and_forks_match() {
    use forge_core::create::{CreateRepoResult, StepOutcome};
    assert_def(
        "createSteps",
        &crate::publish::steps_json(&[
            ("repo", StepOutcome::Created),
            ("writer", StepOutcome::Resumed),
            ("config", StepOutcome::Existed),
        ]),
    );
    let parent = test_repo("parent");
    let mut fork = forge_core::fork::ForkResult {
        created: CreateRepoResult {
            repo: test_repo("fork"),
            steps: vec![("repo", StepOutcome::Created)],
            members_only: None,
            cost_credits: 1_000,
        },
        manifests_written: 1,
        platform_referenced: 1,
        manifests_existing: 0,
        unreferenceable: Vec::new(),
        refs_written: vec!["refs/heads/main".into(), "refs/tags/v1".into()],
        cost_credits: 45_300_000,
        copied: 1,
    };
    assert_valid(
        "repo fork",
        &crate::repo::fork_body(
            &parent,
            &fork,
            forge_core::fiat::Price::fixed_usd(25.0, true),
        ),
    );
    fork.unreferenceable.push([7; 32]);
    assert_error_valid(
        &crate::repo::fork_body(&parent, &fork, forge_core::fiat::Price::new(false)),
        &forge_core::user_error::UserError::new(
            forge_core::user_error::codes::PACKS_UNREADABLE,
            "fork incomplete",
        ),
    );
}

/// `dg reseed --from-local` (Q5-B16, Q5-B17): packs a repack superseded, and packs whose
/// recorded hosts do not answer, in the result and in the E503 it exits with.
#[test]
fn local_reseed_matches() {
    let repo = test_repo("r");
    let mut report = forge_core::repo::LocalReseedReport {
        healthy: vec![[3; 32]],
        superseded: vec![[1; 32]],
        ..Default::default()
    };
    assert_valid(
        "reseed",
        &crate::maint::local_reseed_json(&repo, "s3-main", &report),
    );
    report.missing.push([2; 32]);
    report.unreachable.push(forge_core::repo::UnreachablePack {
        pack_hash: [4; 32],
        hosts: vec!["gone.example".into()],
    });
    let body = crate::maint::local_reseed_json(&repo, "s3-main", &report);
    assert_valid("reseed", &body);
    assert_error_valid(
        &body,
        &crate::maint::local_reseed_error(&repo, &report).expect("an error"),
    );
}

/// `dg repo reindex`: `cost` is null when the balance could not be read. `dg repo members
/// enable` hands a key that needs repair to `dg repo keys repair`, and prints its shape.
#[test]
fn reindex_and_key_repairs_match() {
    let report = forge_core::repo::ReindexReport {
        manifest_id: Some("M".into()),
        indexed: vec!["h".into()],
        index_objects: 40,
        skipped: vec![("h2".into(), "no copy can be read".into())],
    };
    for spent in [None, Some(1_000)] {
        assert_valid(
            "repo reindex",
            &crate::maint::reindex_body(
                &test_repo("r"),
                &report,
                spent,
                forge_core::fiat::Price::new(false),
            ),
        );
    }
    let rotation = crate::keys::rotation_json(&forge_core::keyring::Rotation {
        epoch: 3,
        wrapped: vec!["B".into()],
        skipped: Vec::new(),
        won: true,
        burned: Some(2),
        post_keys: forge_core::bot_keys::Issued {
            epoch: 3,
            sent: vec!["D".into()],
            skipped: Vec::new(),
            failed: None,
        },
    });
    let repaired = json!({ "status": "repaired", "rotated": rotation, "nonMembers": ["C"], "wrapped": [], "skipped": [], "cost": crate::fmt::cost_json(1, forge_core::fiat::Price::new(false)) });
    assert_valid("repo members enable", &repaired);
    assert_valid("repo keys repair", &repaired);
    assert_valid(
        "repo members enable",
        &json!({ "status": "already_on", "repo": "o/r", "epoch": 3 }),
    );
}

/// `dg storage mirror list --json`: each record as `mirror_json` prints it.
#[test]
fn a_mirror_list_matches_its_schema() {
    let m = forge_core::pack_mirror::PackMirror {
        id: "Doc1".into(),
        owner_id: "Owner1".into(),
        repo_id: "Repo1".into(),
        pack_hash: "ab".repeat(32),
        kind: 1,
        uris: vec!["https://mirror.example/p.pack".into()],
        created_at: 1_700_000_000_000,
    };
    assert_valid(
        "storage mirror list",
        &json!({ "mirrors": [crate::pack_mirror::mirror_json(&m, None)] }),
    );
    assert_valid(
        "storage mirror list",
        &json!({ "mirrors": [crate::pack_mirror::mirror_json(&m, Some("alice/project"))] }),
    );
}

/// The case files `e2e/cli/json_check.py --cases` checks, through this validator: both must give
/// each case its expected verdict.
#[test]
fn the_fixture_cases_get_their_verdicts() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../e2e/cli/json-fixtures");
    let mut names: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    names.sort();
    let mut checked = 0;
    for path in names {
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let case: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        let expect = case["expect"].as_str().unwrap_or("valid");
        if expect == "skipped" {
            continue;
        }
        let command = case["command"]
            .as_str()
            .unwrap_or_else(|| panic!("{name}: name the command"));
        let exit = case["exit"].as_i64().unwrap();
        let stdout = match &case["stdout"] {
            Value::String(text) => serde_json::from_str(text).ok(),
            v => Some(v.clone()),
        };
        let why = match &stdout {
            Some(v) => problems(&compile(&schema_file(command, exit)), v),
            None => vec!["stdout is not JSON".into()],
        };
        let got = if why.is_empty() { "valid" } else { "invalid" };
        assert_eq!(got, expect, "{name}: {}", why.join("\n"));
        checked += 1;
    }
    assert!(checked >= 20, "only {checked} cases in {}", dir.display());
}

#[test]
fn ipfs_pin_reports_match() {
    use forge_core::storage::pin::{PinPlan, PinReport};
    let body = json!({"status":"planned", "repoId":"repo", "profile":"kubo",
        "plan":PinPlan::default(), "totalBytes":0, "costDash":0, "report":PinReport::default()});
    assert_valid("ipfs pin", &body);
    let mut with_target = body.clone();
    with_target["plan"]["targets"] = json!([{
        "candidates":[{"cid":"bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq","swarmAllowed":false}],
        "sha256":"00", "size":5, "what":{"type":"pack","kind":0}
    }]);
    assert_valid("ipfs pin", &with_target);

    assert_valid("ipfs pin", &json!({"status":"unfollowed", "repoId":"repo"}));
    assert_valid(
        "ipfs pin",
        &json!({"status":"refreshed", "repos":[], "failed":[]}),
    );
    assert_error_valid(
        &body,
        &forge_core::user_error::UserError::new(
            forge_core::user_error::codes::PARTIAL,
            "some repository files could not be pinned",
        ),
    );
}

/// `dg board`'s builders: a board with a carded and a sourced item, viewed as the board and as
/// a saved view, a list, a card write and a bulk write that stopped early.
#[test]
#[allow(clippy::too_many_lines)] // one board, built up, then each output
fn board_outputs_match_their_schemas() {
    use forge_core::collab::boards::{
        Board, BoardItemSet, BoardRead, BoardRevision, BoardSnapshot, BoardState, BulkWritten,
        CardWritten,
    };
    use forge_core::rules::boards::{
        default_spec, fold_board, BoardItem, CardDoc, ItemKind, ItemState,
    };
    let home = "4X5xgudNAwLhWEL3jgsisYszZXPnf33VbyaAqjbUB9Yi";
    let spec = default_spec(home, 0);
    let item = |id: &str, kind, state| BoardItem {
        id: id.into(),
        number: 3,
        repo_id: home.into(),
        repo: Some(format!("{home}/proj")),
        kind,
        state,
        created_at: 5,
        closed_at: (state != ItemState::Open).then_some(9),
        title: "Fix it".into(),
        labels: vec!["bug".into()],
        assignees: Vec::new(),
        milestone: None,
        author: home.into(),
    };
    let items = vec![
        item("a", ItemKind::Issue, ItemState::Open),
        item("b", ItemKind::Pr, ItemState::Merged),
    ];
    let cards = vec![CardDoc {
        id: "c".into(),
        owner_id: home.into(),
        updated_at: 10,
        item: "a".into(),
        col: Some(2),
        rank: Some("1".into()),
        f: Some(r#"{"1":2,"2":3,"3":0}"#.into()),
        state: 0,
    }];
    let now = 86_400_000;
    let board = Board {
        key: 7,
        repo_id: home.into(),
        state: BoardState::Open,
        name: Some("Roadmap".into()),
        spec: Some(spec.clone()),
        spec_error: None,
        sealed: false,
        newest: BoardRevision {
            id: "r".into(),
            owner_id: home.into(),
            updated_at: 1,
        },
        revisions: Vec::new(),
    };
    let snap = BoardSnapshot {
        read: BoardRead {
            board: board.clone(),
            cards: Vec::new(),
            since: 10,
        },
        fold: Some(fold_board(&spec, home, &items, &cards, now)),
        items: BoardItemSet {
            items,
            ..BoardItemSet::default()
        },
        now,
    };
    for view in [None, spec.views.get(1)] {
        let shown = crate::board::shown(
            &snap,
            &spec,
            view,
            false,
            Some(home),
            &std::collections::HashMap::new(),
        );
        let body = crate::board::view_json(&snap, &shown);
        assert_valid("board view", &body);
        assert_eq!(body["columns"].as_array().map(Vec::len), Some(3));
    }
    let mut sealed = board.clone();
    (sealed.name, sealed.spec, sealed.spec_error) = (None, None, Some("unreadable".into()));
    assert_valid("board list", &crate::board::list_json(&[board, sealed]));
    let w = CardWritten {
        item: "a".into(),
        document_id: "d".into(),
        created: true,
        changed: true,
        col: Some(2),
        rank: Some("1".into()),
        f: None,
        state: 1,
    };
    let price = crate::fmt::Price::new(false);
    assert_valid(
        "board move",
        &json!({"status":"moved","board":7,"column":"Done","card":crate::board::card_json(&w, "#3"),
                "cost":crate::fmt::cost_json(1, price)}),
    );
    let done = BulkWritten {
        written: vec![w],
        failed: Some(("b".into(), forge_core::error::Error::NotFound)),
        skipped: vec!["e".into()],
    };
    let labels = [("a".to_string(), "#3".to_string())].into();
    let body = crate::board::bulk_json(
        "archived",
        7,
        &done,
        &labels,
        &crate::fmt::cost_json(1, price),
    );
    assert_valid("board archive", &body);
    assert_valid("board remove", &body);
    assert_error_valid(
        &body,
        &forge_core::user_error::UserError::new(
            forge_core::user_error::codes::PARTIAL,
            "1 of 3 archived",
        ),
    );
}
