//! Behaviour tests. Fake secrets are assembled at run time so that none appears whole in this
//! repository (GitHub push protection reads its bytes).

use crate::util::{crc32, encode_base};
use crate::{
    decide, git_blob_id, github_checksum_ok, gitlab_checksum_ok, is_env_file_name, is_test_path,
    scan_file, scan_unread, verdict, AllowList, Rule, Severity, WarnReason,
};

const B62: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const B36: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";

fn github_token(random: &str) -> String {
    let check = encode_base(u64::from(crc32(random.as_bytes())), B62, 6);
    format!("{}{}{random}{check}", "gh", "p_")
}

fn gitlab_token(payload: &str) -> String {
    let prefix = format!("{}{}", "gl", "pat-");
    let len = encode_base(payload.len() as u64, B36, 2);
    let crc = encode_base(
        u64::from(crc32(format!("{prefix}{payload}.01.{len}").as_bytes())),
        B36,
        7,
    );
    format!("{prefix}{payload}.01.{len}{crc}")
}

fn pem() -> String {
    let line = "VGhpcyBpcyBub3QgYSByZWFsIGtleSwgaXQgaXMgYSBGb3JnZSB0ZXN0LiBUaGlz";
    let label = format!("EC {}", "PRIVATE KEY");
    format!("-----BEGIN {label}-----\n{line}\n{line}\n-----END {label}-----\n")
}

fn rules(path: &str, text: &str) -> Vec<Rule> {
    scan_file(path, text.as_bytes())
        .into_iter()
        .map(|f| f.rule)
        .collect()
}

#[test]
fn env_file_names() {
    for p in [
        ".env",
        "a/.env",
        ".env.local",
        ".env.production",
        "x/.env.staging",
    ] {
        assert!(is_env_file_name(p), "{p}");
    }
    for p in [
        ".env.example",
        ".env.sample",
        ".env.template",
        ".env.local.example",
        ".envrc",
        "env",
        "x.env",
        ".environment",
    ] {
        assert!(!is_env_file_name(p), "{p}");
    }
}

#[test]
fn a_new_env_refuses_and_its_example_passes() {
    let f = scan_file(".env", b"SECRET=x\n");
    assert_eq!(f.len(), 1);
    assert_eq!(verdict(&f[0], false).severity, Severity::Refuse);
    assert!(scan_file(".env.example", b"SECRET=x\n").is_empty());
}

#[test]
fn test_folders_and_history_warn() {
    assert!(is_test_path("test/key.pem"));
    assert!(is_test_path("a/testdata/b/key.pem"));
    assert!(is_test_path("src/wallet.test.ts"));
    assert!(is_test_path("src/wallet.spec.tsx"));
    assert!(is_test_path("crates/forge-secrets/src/tests.rs"));
    assert!(is_test_path("crates/forge-core/src/org/vector_tests.rs"));
    assert!(is_test_path("pkg/auth_test.go"));
    assert!(!is_test_path("test"));
    assert!(!is_test_path(".test.ts"));
    assert!(!is_test_path("src/attest.rs"));
    assert!(!is_test_path("latest/key.pem"));
    let f = &scan_file("test/key.pem", pem().as_bytes())[0];
    assert_eq!(f.rule, Rule::PrivateKey);
    assert_eq!(verdict(f, false).reason, Some(WarnReason::TestPath));
    let f = &scan_file("key.pem", pem().as_bytes())[0];
    assert_eq!(verdict(f, false).severity, Severity::Refuse);
    assert_eq!(verdict(f, true).reason, Some(WarnReason::History));
}

#[test]
fn github_checksums() {
    let token = github_token("FakeTokenForForgeSecretsScan01");
    assert!(github_checksum_ok(&token));
    let mut bad = token.clone();
    bad.pop();
    bad.push(if token.ends_with('A') { 'B' } else { 'A' });
    assert!(!github_checksum_ok(&bad));
    assert_eq!(rules("a.sh", &format!("T={token}\n")), [Rule::GithubToken]);
    assert_eq!(
        rules("a.sh", &format!("T={bad}\n")),
        [Rule::UnverifiedToken]
    );
    // Inside a longer word it is not a token.
    assert!(rules("a.sh", &format!("T=x{token}\n")).is_empty());
}

#[test]
fn gitlab_checksums() {
    let token = gitlab_token("FakeGitLabPayloadForForgeScanTests01");
    assert!(gitlab_checksum_ok(&token));
    assert!(!gitlab_checksum_ok(&token.replace(".01.", ".02.")));
    assert_eq!(
        rules("ci.yml", &format!("token: {token}.\n")),
        [Rule::GitlabToken]
    );
}

#[test]
fn aws_needs_the_secret() {
    let id = format!("{}{}", "AK", "IAFAKEFAKEFAKEFAKE");
    let secret = format!("{}{}", "Fake", "SecretKeyForForgeScanTest/NotReal000");
    assert!(rules("a.ini", &format!("id = {id}\n")).is_empty());
    assert_eq!(
        rules("a.ini", &format!("id = {id}\nsecret = {secret}\n")),
        [Rule::AwsKeyPair]
    );
    // Written NAME=value, as shells, Dockerfiles and compose files do.
    assert_eq!(
        rules(
            "deploy.sh",
            &format!("export AWS_ACCESS_KEY_ID={id}\nexport AWS_SECRET_ACCESS_KEY={secret}\n")
        ),
        [Rule::AwsKeyPair]
    );
    // A git object id is not an AWS secret.
    assert!(rules(
        "a.ini",
        &format!("id = {id}\ncommit {}\n", "ab12".repeat(10))
    )
    .is_empty());
}

#[test]
fn private_key_markers_need_a_body() {
    assert_eq!(rules("k.pem", &pem()), [Rule::PrivateKey]);
    let marker = format!("-----BEGIN {}-----", "RSA PRIVATE KEY");
    assert!(rules("pem.rs", &format!("const M: &str = \"{marker}\";\n")).is_empty());
    // Encrypted keys carry header lines; they are skipped, the body still counts.
    let enc = pem().replace("KEY-----\n", "KEY-----\nProc-Type: 4,ENCRYPTED\n\n");
    assert_eq!(rules("k.pem", &enc), [Rule::PrivateKey]);
}

#[test]
fn wifs_refuse_outside_tests_and_need_their_checksum() {
    // Dash Core src/test/data/key_io_valid.json (public test vectors).
    let w = "XK9kG3y8JeDgSNrXdomWiCiBMs7D2eNJSrux1rx7GuGLWpMxEH3w";
    let f = scan_file("contrib/k.py", format!("K = '{w}'\n").as_bytes());
    assert_eq!(f.len(), 1);
    assert_eq!(f[0].rule, Rule::Wif);
    assert_eq!(verdict(&f[0], false).severity, Severity::Refuse);
    let in_test = scan_file("test/k.py", format!("K = '{w}'\n").as_bytes());
    assert_eq!(
        verdict(&in_test[0], false).reason,
        Some(WarnReason::TestPath)
    );
    let bad = format!("{}v", &w[..w.len() - 1]);
    assert!(rules("k.py", &format!("K = '{bad}'\n")).is_empty());
}

#[test]
fn forge_keys_refuse_and_do_not_duplicate_wif() {
    let id = "8hJmcHWTsdvkHyCrk4UgjbyugDAmE7QfuCTQXpXAc7nB";
    let hex = "a1b2c3d4".repeat(8);
    let wif = "cN9spWsvaxA8taS7DFMxnk1yJD2gaF2PX1npuTpy3vuZFJdwavaw";
    let key_dfk = format!("{}{}:testnet:{id}:1:{wif}", "df", "k1");
    let repo_key = format!("{}{}:{id}:0:{hex}", "df", "rk1");
    let sync_key = format!("{}{}:mainnet:{id}:4:{hex}", "fu", "e1");
    for (k, v) in [
        ("KEY", &key_dfk),
        ("REPO_KEY", &repo_key),
        ("SYNC_KEY", &sync_key),
    ] {
        let f = scan_file("deploy.sh", format!("{k}={v}\n").as_bytes());
        assert_eq!(f.len(), 1, "{k}: {f:?}");
        assert_eq!(f[0].rule, Rule::ForgeKey);
        assert_eq!(verdict(&f[0], false).severity, Severity::Refuse);
    }
    let placeholder = format!("{}{}:<network>:<identityId>:<keyId>:<wif>\n", "df", "k1");
    assert!(rules("docs/auth.md", &placeholder).is_empty());
}

#[test]
fn bip39_mnemonics_require_valid_checksum() {
    let m12 = format!("{}about", "abandon ".repeat(11));
    let m24 = format!("{}art", "abandon ".repeat(23));
    let bad = format!("{}ability", "abandon ".repeat(11));
    let f12 = scan_file("notes.txt", format!("seed: {m12}\n").as_bytes());
    assert_eq!(f12.len(), 1);
    assert_eq!(f12[0].rule, Rule::Mnemonic);
    assert_eq!(verdict(&f12[0], false).severity, Severity::Refuse);
    let f24 = scan_file("notes.txt", format!("seed: {m24}\n").as_bytes());
    assert_eq!(f24.len(), 1);
    assert_eq!(f24[0].rule, Rule::Mnemonic);
    assert!(rules("notes.txt", &format!("words: {bad}\n")).is_empty());
}

#[test]
fn assignments_warn_once_per_line() {
    assert_eq!(
        rules("s.py", "API_TOKEN = \"q8Zr2LxP0vNw7TkB4mYcHs9D\"\n"),
        [Rule::SecretAssignment]
    );
    // A token on the line is reported as the token, not also as an assignment.
    let token = github_token("FakeTokenForForgeSecretsScan01");
    assert_eq!(
        rules("s.py", &format!("GITHUB_TOKEN = \"{token}\"\n")),
        [Rule::GithubToken]
    );
    assert!(rules("s.py", "token_url = \"https://example.org/oauth/token\"\n").is_empty());
}

#[test]
fn fingerprints_are_short_stable_and_per_path() {
    let a = &scan_file(".env", b"A=1\n")[0];
    let b = &scan_file(".env", b"A=1\n")[0];
    let c = &scan_file("x/.env", b"A=1\n")[0];
    assert_eq!(a.fingerprint.len(), 12);
    assert_eq!(a.fingerprint, b.fingerprint);
    assert_ne!(a.fingerprint, c.fingerprint);
    let mut allow = AllowList::new();
    assert!(allow.add_fingerprint(&a.fingerprint));
    assert!(allow.allows_fingerprint(a) && !allow.allows_fingerprint(c));
    // The name-only fingerprint of an unread file is the same as the read one's: both use the
    // blob id, never the path alone.
    let unread = &scan_unread(".env", &git_blob_id(b"A=1\n"))[0];
    assert_eq!(unread.fingerprint, a.fingerprint);
    assert_ne!(
        scan_unread(".env", &"0".repeat(40))[0].fingerprint,
        a.fingerprint
    );
}

#[test]
fn blob_ids_match_git() {
    // `printf 'A=1\n' | git hash-object --stdin`
    assert_eq!(
        git_blob_id(b"A=1\n"),
        "bd2c89c15cf5290bc8b5e0d71f071132864134c3"
    );
    assert_eq!(git_blob_id(b""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
}

#[test]
fn a_stray_begin_does_not_hide_a_later_key() {
    let marker = format!("-----BEGIN {}-----", "RSA PRIVATE KEY");
    let text = format!("{marker} is how a key starts\n{}", pem());
    assert_eq!(rules("notes.md", &text), [Rule::PrivateKey]);
    // Thousands of markers stay cheap and find nothing.
    let many = format!("{marker}\n").repeat(10_000);
    assert!(rules("many.txt", &many).is_empty());
    // Over 64 public certificates before a real private key do not exhaust PEM_MAX_MARKERS.
    let cert = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n".repeat(70);
    assert_eq!(
        rules("bundle.pem", &format!("{cert}{}", pem())),
        [Rule::PrivateKey]
    );
}

#[test]
fn env_files_case_bom_and_colons() {
    assert!(is_env_file_name("APP/.ENV"));
    assert!(is_env_file_name(".Env.Production"));
    assert!(!is_env_file_name(".ENV.EXAMPLE"));
    assert_eq!(rules(".env", "\u{feff}A=1\n"), [Rule::EnvFile]);
    assert_eq!(
        rules(".env.yaml", "DB_PASSWORD: not-real\n"),
        [Rule::EnvFile]
    );
    assert!(rules(".env", "# fill in: later\n").is_empty());
}

#[test]
fn a_tests_env_is_still_refused() {
    let f = &scan_file("tests/.env", b"A=1\n")[0];
    assert_eq!(verdict(f, false).severity, Severity::Refuse);
    assert_eq!(verdict(f, true).reason, Some(WarnReason::History));
}

#[test]
fn a_path_glob_warns_and_a_fingerprint_silences() {
    let f = &scan_file("deploy/k.pem", pem().as_bytes())[0];
    let by_path = AllowList::parse("deploy/*.pem\n");
    let v = decide(f, false, &by_path).expect("printed");
    assert_eq!(
        (v.severity, v.reason),
        (Severity::Warn, Some(WarnReason::AllowedPath))
    );
    let by_fp = AllowList::parse(&format!("{}\n", f.fingerprint));
    assert!(decide(f, false, &by_fp).is_none());
    // A bare name is anchored at the root.
    assert!(decide(f, false, &AllowList::parse("k.pem\n"))
        .is_some_and(|v| v.severity == Severity::Refuse));
}

#[test]
fn binary_and_oversized_files_are_matched_by_name_only() {
    let token = github_token("FakeTokenForForgeSecretsScan01");
    assert!(rules("a.bin", &format!("\0{token}")).is_empty());
    let big = format!("{token}\n{}", "a".repeat(crate::MAX_SCAN_BYTES));
    assert!(rules("big.txt", &big).is_empty());
    assert_eq!(
        scan_unread(".env", &"a".repeat(40))
            .iter()
            .map(|f| f.rule)
            .collect::<Vec<_>>(),
        [Rule::EnvFile]
    );
}
