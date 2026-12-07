//! `dg repo create --owner <org>` takes `--storage` (and `--replicas` with it) and checks them as
//! `dg repo create` does, before it connects to anything. Offline.
#![cfg(unix)]

use std::path::Path;
use std::process::{Command, Stdio};

fn dg(home: &Path, args: &[&str]) -> (bool, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_dg"))
        .args([
            "repo",
            "create",
            "widgets",
            "--owner",
            "acme",
            "--network",
            "testnet",
        ])
        .args(args)
        .env_clear()
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin")
        .env("DASH_FORGE_NO_KEYCHAIN", "1")
        // Nothing here may reach a node: a check that connected first would fail on this.
        .env("DASH_FORGE_DAPI_ADDRESSES", "127.0.0.1:9")
        .stdin(Stdio::null())
        .output()
        .expect("run dg");
    let text =
        String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
    (out.status.success(), text)
}

fn home_with_profiles() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join(".config/dash-forge");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("storage.toml"),
        "[profiles.lan]\nkind = \"ipfs-kubo\"\napi = \"http://127.0.0.1:5001\"\npublic_gateway = \"http://192.168.1.5:8080\"\n",
    )
    .unwrap();
    tmp
}

#[test]
fn remote_is_refused_with_owner() {
    let home = home_with_profiles();
    let (ok, text) = dg(home.path(), &["--remote", "upstream"]);
    assert!(!ok, "{text}");
    assert!(
        text.contains("--remote only applies with --push, which can't be used with --owner"),
        "{text}"
    );
}

#[test]
fn replicas_needs_storage_with_owner() {
    let home = home_with_profiles();
    let (ok, text) = dg(home.path(), &["--replicas", "1"]);
    assert!(!ok, "{text}");
    assert!(
        text.contains("--replicas needs --storage with --owner"),
        "{text}"
    );
}

#[test]
fn an_unknown_profile_stops_before_anything_is_read() {
    let home = home_with_profiles();
    let (ok, text) = dg(home.path(), &["--storage", "nosuch"]);
    assert!(!ok, "{text}");
    assert!(text.contains("nosuch"), "{text}");
    assert!(!text.contains("can't be used with --owner"), "{text}");
}

#[test]
fn a_private_read_address_is_refused_as_for_your_own_repository() {
    let home = home_with_profiles();
    let (ok, text) = dg(home.path(), &["--storage", "lan"]);
    assert!(!ok, "{text}");
    assert!(text.contains("repository not created"), "{text}");
    assert!(text.contains("--allow-private-uri"), "{text}");
}
