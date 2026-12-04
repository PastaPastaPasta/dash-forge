//! `dg org …` is on exactly where the embedded deployment record holds a registered forge-org
//! (docs/launch/orgs-mainnet-runbook.md): mainnet before the switch refuses with one sentence,
//! a network with the record lists organizations. Offline: a fresh config with no identity and no
//! organization reads nothing from Platform.

use std::path::Path;
use std::process::{Command, Stdio};

fn org_list(home: &Path, network: &str) -> String {
    let out = Command::new(env!("CARGO_BIN_EXE_dg"))
        .args(["--network", network, "org", "list"])
        .env_clear()
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("PATH", "/usr/bin:/bin")
        .env("DASH_FORGE_NO_KEYCHAIN", "1")
        .stdin(Stdio::null())
        .output()
        .expect("run dg");
    String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr)
}

/// Whether the committed record for `network` holds a registered forge-org in Forge's group.
fn records_forge_org(network: &str) -> bool {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join(format!("../../forge-contracts/deployments/{network}.json"));
    let file: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let org = &file["org"];
    org["status"] == "registered"
        && org["contractId"].as_str().is_some_and(|s| !s.is_empty())
        && org["contractGroupId"] == file["v2"]["contractGroupId"]
}

#[test]
fn org_commands_follow_the_forge_org_record() {
    let home = tempfile::tempdir().unwrap();
    for network in ["mainnet", "testnet"] {
        let text = org_list(home.path(), network);
        let refused = format!("Organizations are not available on {network} yet.");
        if records_forge_org(network) {
            assert!(!text.contains(&refused), "{network}: {text}");
            assert!(text.contains("No organizations yet"), "{network}: {text}");
        } else {
            assert!(text.contains(&refused), "{network}: {text}");
            assert!(text.contains("[E205]"), "{network}: {text}");
        }
    }
}
