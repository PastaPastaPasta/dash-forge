//! What an organization command spends, said before it writes (organizations design §10.3), and
//! on mainnet asked first, as dg's other writes that spend real DASH are.
//!
//! A member's own `forge-org` messages are paid by the member's signed-in identity; the
//! organization pays for its own writes when a request lands. A member's messages are shown at
//! the charge they are expected to make, the same per-message figures as
//! `forge-web/lib/org/cost.ts` (both checked against `forge-contracts/fixtures/org/cost-v1.json`);
//! the organization's own writes are priced by document type from
//! `forge-contracts/evidence/testnet/org-fees-2026-12-07.md`; the creation and key change
//! figures are the testnet charges in `forge-org-2026-11-28.md` and `org-grow-dg-2026-11-30.md`
//! (the member's part with the web's headroom).

use forge_core::network::Network;
use forge_core::org::request::Request;
use forge_core::org::state::ProposalStatus;
use forge_core::org::Org;

use crate::context::Ctx;
use crate::fmt::{cost_line, Price};

/// What each `orgMessage` is shown to charge, from 250 of them on testnet (2026-12-05/06, Platform
/// Explorer fees): a proposal (one part of a request) 56.2M-66.4M; a signature or a decline
/// 43.2M-47.0M; a broadcast (send) record 39.4M-42.9M. As `forge-web/lib/org/cost.ts`'s
/// `*_EXPECTED`.
const PROPOSAL: u64 = 66_000_000;
const APPROVE: u64 = 47_000_000;
const BROADCAST: u64 = 43_000_000;
/// A member's first forge-org write for an organization: its `orgMember` and `orgShare`, at the
/// web's headroomed figure (64M and 61M measured).
const FIRST_WRITE: u64 = with_headroom(64_000_000 + 61_000_000);
/// The creator's messages for a 1-of-1 organization (`orgMember`, change, hello, config, the
/// ceremony's steps, `orgShare`): 12 writes, 0.0053 DASH measured, with a margin, and a new
/// synced member phrase (one forge-user write).
const CREATE_MESSAGES: u64 = 560_000_000;
/// The organization's own writes when it is created, paid from its deposit: the identity
/// (0.00125 DASH) and its first profile (0.00037).
const CREATE_ORG: u64 = 162_000_000;
/// One member's messages for a change of signers to at most [`CHANGE_MEASURED_MEMBERS`] signers
/// (hello, config, the ceremony's steps, the key change's parts and signatures): at most 0.0118
/// DASH measured, for a new member of a 2 of 2. A ceremony's messages grow with its signers.
const CHANGE_MESSAGES: u64 = 1_200_000_000;
const CHANGE_MEASURED_MEMBERS: usize = 3;
/// The organization's key change: identity update (0.0007 DASH), roster (0.0004), profile.
const KEY_CHANGE: u64 = 112_000_000;
/// The organization's own document writes, by what they are, as testnet charged an organization
/// that already has a repository (`org-fees-2026-12-07.md`): a `repo` 62.0M-62.2M, its
/// `maintainer` 41.8M-42.0M (a creator's grant 42.3M), its first `config` 39.9M-41.0M, a roster
/// (`org`) 40.9M; a profile replace 6.5M-6.7M; a `runner` 55.9M (`org-dg-e2e-2026-11-28.md`).
/// The organization's first repository pays about 26M more (its `repo` 80.7M, `maintainer`
/// 49.7M).
const ORG_REPO: u64 = 62_000_000;
const ORG_MAINTAINER: u64 = 42_000_000;
const ORG_RUNNER: u64 = 56_000_000;
/// Any other document it creates (a `config`, a roster, a writer grant).
const ORG_CREATE: u64 = 41_000_000;
/// One of its replaces or deletes.
const ORG_OTHER: u64 = 7_000_000;

const fn with_headroom(credits: u64) -> u64 {
    credits.div_ceil(100) * 106
}

/// What a command will spend.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Quote {
    /// Credits the signed-in identity pays, for `messages` of its own (0: for `detail`).
    pub member: u64,
    pub messages: usize,
    pub detail: &'static str,
    /// Credits the organization pays for its own writes, and when (`org_when`).
    pub org: u64,
    pub org_when: &'static str,
    /// Duffs a new organization's deposit takes from a wallet.
    pub deposit: Option<u64>,
}

/// A member's messages: `proposals` parts, `approvals` signatures or declines, `broadcasts` send
/// records, and, when `first`, its `orgMember` and `orgShare`. The expected charge and the count.
fn messages(proposals: usize, approvals: usize, broadcasts: usize, first: bool) -> (u64, usize) {
    let n = |k: usize| u64::try_from(k).unwrap_or(u64::MAX);
    let credits = PROPOSAL * n(proposals)
        + APPROVE * n(approvals)
        + BROADCAST * n(broadcasts)
        + if first { FIRST_WRITE } else { 0 };
    (
        credits,
        proposals + approvals + broadcasts + if first { 2 } else { 0 },
    )
}

/// What the organization pays to broadcast a write of `action` (`create`, `replace`, `delete`)
/// on a `document_type`.
fn org_write(document_type: &str, action: &str) -> u64 {
    match (action, document_type) {
        ("create", "repo") => ORG_REPO,
        ("create", "maintainer") => ORG_MAINTAINER,
        ("create", "runner") => ORG_RUNNER,
        ("create", _) => ORG_CREATE,
        _ => ORG_OTHER,
    }
}

/// The organization's own document writes `unsigned` (serialized transitions), priced by what
/// they write; one that does not decode, as a `repo` create, the dearest.
fn org_writes<'a>(unsigned: impl IntoIterator<Item = &'a [u8]>) -> u64 {
    unsigned
        .into_iter()
        .map(|u| {
            forge_core::platform::org::decode_unsigned(u)
                .map_or(ORG_REPO, |d| org_write(&d.document_type, &d.action))
        })
        .sum()
}

impl Quote {
    /// `dg org create`: the deposit (none when a lock already holds it) and the creation.
    pub fn create(deposit: Option<u64>) -> Self {
        Self {
            member: with_headroom(CREATE_MESSAGES),
            messages: 12,
            detail: "",
            org: CREATE_ORG,
            org_when: "from its deposit, to register it and its profile",
            deposit,
        }
    }

    /// `dg org add|threshold|join|continue`: one member's part of a change to `signers`, at most.
    pub fn change(signers: usize) -> Self {
        let scale = u64::try_from(signers.div_ceil(CHANGE_MEASURED_MEMBERS).max(1)).unwrap_or(1);
        Self {
            member: with_headroom(CHANGE_MESSAGES) * scale,
            messages: 0,
            detail: " at most, for your part of the key ceremony and the key change",
            org: KEY_CHANGE,
            org_when: "for its key change, once",
            deposit: None,
        }
    }

    /// `dg org connect`: the member's `orgMember` and `orgShare`.
    pub fn connect() -> Self {
        let (member, messages) = messages(0, 0, 0, true);
        Self {
            member,
            messages,
            ..Self::default()
        }
    }

    /// A new request of `writes` (the organization's unsigned transitions): a proposal and this
    /// member's signature for each; the organization pays once enough members sign.
    pub fn request(writes: &[forge_core::platform::org::UnsignedWrite], first: bool) -> Self {
        let (member, messages) = messages(writes.len(), writes.len(), 0, first);
        Self {
            member,
            messages,
            detail: "",
            org: org_writes(writes.iter().map(|w| w.unsigned.as_slice())),
            org_when: "once enough members sign",
            deposit: None,
        }
    }

    /// A 1-of-1 organization's owner action: broadcast at once, the organization pays; a new
    /// repository adds its creator's `consent` (theirs) and maintainer grant (the organization's).
    pub fn alone(writes: &[forge_core::platform::org::UnsignedWrite], new_repo: bool) -> Self {
        Self {
            member: if new_repo { crate::quote::CONSENT } else { 0 },
            messages: 0,
            detail: " for your consent to maintain the new repository",
            org: org_writes(writes.iter().map(|w| w.unsigned.as_slice()))
                + if new_repo { ORG_MAINTAINER } else { 0 },
            org_when: "now",
            deposit: None,
        }
    }

    /// `dg org sign`: this member's signatures, and when they complete the request, its
    /// broadcast records and the organization's writes. `me` is the member's identity id.
    pub fn sign(org: &Org, req: &Request, me: &str) -> Self {
        let auth = &org.record.auth_pub;
        let open = open_parts(org, req);
        let unsigned = open
            .iter()
            .filter(|p| !p.approvals.contains_key(auth) && !p.status.is_signed())
            .count();
        let (_, threshold) = org.progress(req);
        let completes = !open.is_empty()
            && open.iter().all(|p| {
                p.status.is_signed()
                    || (!p.approvals.contains_key(auth) && p.approvals.len() + 1 >= threshold)
            });
        let broadcasts = if completes { open.len() } else { 0 };
        let (member, messages) = messages(0, unsigned, broadcasts, !org.is_bound(auth, me));
        Self {
            member,
            messages,
            detail: "",
            org: if completes { org_parts(&open) } else { 0 },
            org_when: "as your signature completes the request",
            deposit: None,
        }
    }

    /// `dg org decline`: a decline for each part this member has not declined.
    pub fn decline(org: &Org, req: &Request, me: &str) -> Self {
        let auth = &org.record.auth_pub;
        let parts = req
            .proposals
            .iter()
            .filter_map(|id| org.state.proposals.get(id))
            .filter(|p| !p.rejections.contains_key(auth))
            .count();
        let (member, messages) = messages(0, parts, 0, !org.is_bound(auth, me));
        Self {
            member,
            messages,
            ..Self::default()
        }
    }

    /// `dg org finish`: the organization's writes still to land, and a broadcast record each;
    /// nothing while a part still collects signatures (it stops without writing).
    pub fn finish(org: &Org, req: &Request) -> Self {
        let open = open_parts(org, req);
        if open.is_empty() || !open.iter().all(|p| p.status.is_signed()) {
            return Self::default();
        }
        let (member, messages) = messages(0, 0, open.len(), false);
        Self {
            member,
            messages,
            detail: "",
            org: org_parts(&open),
            org_when: "for its writes that land now",
            deposit: None,
        }
    }

    /// `dg org migrate`: `proposals` proposal messages and `others` signatures, declines and
    /// broadcast records copied from the relay (each priced as a signature, the dearer).
    pub fn migrate(proposals: usize, others: usize, first: bool) -> Self {
        let (member, messages) = messages(proposals, others, 0, first);
        Self {
            member,
            messages,
            ..Self::default()
        }
    }

    /// Whether it spends anything.
    pub fn spends(&self) -> bool {
        self.member > 0 || self.org > 0 || self.deposit.is_some()
    }

    /// Its lines, as the command prints them before it writes.
    pub fn lines(&self, price: Price) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(duffs) = self.deposit {
            out.push(format!(
                "Deposit: {} from your wallet; it becomes the organization's credits.",
                cost_line(duffs.saturating_mul(1000), price)
            ));
        }
        if self.member > 0 {
            let what = match self.messages {
                0 => self.detail.to_string(),
                1 => " (1 message)".to_string(),
                n => format!(" ({n} messages)"),
            };
            out.push(format!(
                "Cost: {} from your identity{what}.",
                cost_line(self.member, price)
            ));
        }
        if self.org > 0 {
            out.push(format!(
                "The organization pays {} {}.",
                cost_line(self.org, price),
                self.org_when
            ));
        }
        out
    }
}

/// The parts of `req` not on Platform yet.
fn open_parts<'a>(org: &'a Org, req: &Request) -> Vec<&'a forge_core::org::state::Proposal> {
    req.proposals
        .iter()
        .filter_map(|id| org.state.proposals.get(id))
        .filter(|p| p.status != ProposalStatus::Executed)
        .collect()
}

fn org_parts(parts: &[&forge_core::org::state::Proposal]) -> u64 {
    let bytes: Vec<Vec<u8>> = parts
        .iter()
        .map(|p| hex::decode(p.unsigned_hex()).unwrap_or_default())
        .collect();
    org_writes(bytes.iter().map(Vec::as_slice))
}

/// Whether an organization command asks before it spends on `network`: on mainnet, where the
/// DASH is real. Elsewhere it says the cost and goes on, as before.
pub fn asks(network: &Network) -> bool {
    matches!(network, Network::Mainnet)
}

/// Up front, before any read: on mainnet, refuse (E802) when the question could not be answered.
pub fn require_confirmable(ctx: &Ctx, what: &str) -> Result<(), anyhow::Error> {
    if asks(ctx.network()) {
        ctx.require_confirmable(what)
    } else {
        Ok(())
    }
}

/// Say what `quote` spends (stderr; nothing in `--json` mode).
pub fn show(ctx: &Ctx, quote: &Quote) {
    if !ctx.json {
        for l in quote.lines(ctx.fiat_price()) {
            eprintln!("{l}");
        }
    }
}

/// Say what `quote` spends, then on mainnet ask `question` (`--yes` answers it; a "no" is the
/// E803 cancellation, nothing written).
pub fn confirm(ctx: &Ctx, quote: &Quote, question: &str) -> Result<(), anyhow::Error> {
    show(ctx, quote);
    if asks(ctx.network()) && quote.spends() {
        ctx.confirm_or_cancel(question)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::TYPED_ANSWER;
    use forge_core::network::NetworkSettings;
    use forge_core::user_error::{classify, ErrorContext};

    /// A script's context on mainnet, with a forge-org deployment record (in memory: orgs are
    /// not registered on mainnet yet).
    fn mainnet(yes: bool, json: bool, stdin_tty: bool) -> Ctx {
        let mut ctx = Ctx::scripted(yes, json, stdin_tty, None);
        ctx.target = NetworkSettings::from_flags(Some("mainnet".into()), None, None)
            .resolve()
            .unwrap();
        ctx.target.v2.as_mut().expect("mainnet forge set").org =
            Some("4ttDzmPPA6PNe1jkMrDHqDZr7sXpU7UeRAaX5kfN9mZN".into());
        ctx
    }

    fn code(e: &anyhow::Error) -> (&'static str, Option<String>) {
        let u = classify(e.chain(), &ErrorContext::default());
        (u.code, u.note)
    }

    fn type_answer(answer: &str) {
        TYPED_ANSWER.with(|a| *a.borrow_mut() = Some(answer.into()));
    }

    fn untyped() -> bool {
        TYPED_ANSWER.with(|a| a.borrow_mut().take()).is_some()
    }

    #[test]
    fn only_mainnet_asks_before_an_organization_spends() {
        assert!(asks(&Network::Mainnet));
        assert!(!asks(&Network::Testnet));
        assert!(!asks(&Network::from_key("devnet-sakura")));
    }

    #[test]
    fn on_mainnet_a_no_writes_nothing_and_yes_or_the_flag_goes_on() {
        let quote = Quote::create(Some(5_000_000));
        type_answer("n");
        let e = confirm(&mainnet(false, false, true), &quote, "Create Acme?").unwrap_err();
        assert_eq!(code(&e).0, "E803");
        type_answer("y");
        confirm(&mainnet(false, false, true), &quote, "Create Acme?").unwrap();
        // --yes answers without reading an answer
        type_answer("n");
        confirm(&mainnet(true, false, false), &quote, "Create Acme?").unwrap();
        assert!(untyped());
    }

    #[test]
    fn on_mainnet_a_script_without_yes_is_refused_before_anything() {
        for ctx in [mainnet(false, false, false), mainnet(false, true, true)] {
            let (c, note) = code(&require_confirmable(&ctx, "`dg org sign`").unwrap_err());
            assert_eq!(c, "E802");
            assert_eq!(note.as_deref(), Some("nothing was written"));
            let (c, note) = code(&confirm(&ctx, &Quote::connect(), "Connect it?").unwrap_err());
            assert_eq!((c, note.as_deref()), ("E802", Some("nothing was written")));
        }
        require_confirmable(&mainnet(true, true, false), "`dg org sign`").unwrap();
    }

    #[test]
    fn off_mainnet_the_cost_is_said_and_nothing_is_asked() {
        let mut testnet = Ctx::scripted(false, false, false, None);
        for network in ["testnet", "devnet-sakura"] {
            testnet.target.network = Network::from_key(network);
            require_confirmable(&testnet, "`dg org create`").unwrap();
            type_answer("n");
            confirm(&testnet, &Quote::create(Some(5_000_000)), "Create Acme?").unwrap();
            assert!(untyped(), "a {network} write asked");
        }
    }

    #[test]
    fn nothing_to_spend_asks_nothing_on_mainnet() {
        type_answer("n");
        confirm(&mainnet(false, false, true), &Quote::default(), "Sign it?").unwrap();
        assert!(untyped());
    }

    #[test]
    fn the_lines_say_who_pays_what_in_dash() {
        let price = Price::new(false);
        let lines = Quote::create(Some(5_000_000)).lines(price);
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(lines[0].starts_with("Deposit: ~0.05 DASH"), "{lines:?}");
        assert!(lines[0].ends_with("from your wallet; it becomes the organization's credits."));
        assert!(lines[1].starts_with("Cost: ~0.00594 DASH"), "{lines:?}");
        assert!(
            lines[1].ends_with("from your identity (12 messages)."),
            "{lines:?}"
        );
        assert!(
            lines[2].starts_with("The organization pays ~0.00162 DASH"),
            "{lines:?}"
        );
        let connect = Quote::connect().lines(price);
        assert_eq!(connect.len(), 1);
        assert!(connect[0].contains("(2 messages)"), "{connect:?}");
        assert!(Quote::create(None).lines(price)[0].starts_with("Cost: "));
        let change = Quote::change(2).lines(price);
        assert!(change[0].starts_with("Cost: ~0.0127 DASH"), "{change:?}");
        assert!(change[0].contains("at most"), "{change:?}");
        assert_eq!(Quote::change(16).member, Quote::change(3).member * 6);
    }

    /// The web and dg show the same expected charge for the same messages: the cases both check
    /// (`forge-web/lib/org/cost.test.ts` reads the file too).
    #[test]
    fn member_messages_match_the_web_on_the_shared_vectors() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../forge-contracts/fixtures/org/cost-v1.json");
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let cases = v["cases"].as_array().unwrap();
        assert!(cases.len() >= 5);
        for c in cases {
            let n = |k: &str| usize::try_from(c[k].as_u64().unwrap_or(0)).unwrap();
            let first = c["member"].as_bool().unwrap_or(false);
            let (credits, _) = messages(n("proposals"), n("approvals"), n("broadcasts"), first);
            assert_eq!(credits, c["expected"].as_u64().unwrap(), "{}", c["name"]);
            if c["member"] == true && n("proposals") + n("approvals") + n("broadcasts") == 0 {
                assert_eq!(Quote::connect().member, credits, "dg org connect");
            }
        }
    }

    /// Re-walk 2026-12-07 on testnet (Platform Explorer fees): dg's request for a repository in
    /// Rewalk 1206 (2 of 2) charged its member 316.3M for six messages and, once signed, the
    /// organization 145.2M for the `repo`, `maintainer` and `config`. dg showed 365.7M (+16%) and
    /// 240M (+65%); both now land within 5% under to 10% over.
    #[test]
    fn a_repository_request_is_shown_near_its_testnet_charge() {
        let (member, count) = messages(3, 3, 0, false);
        assert_eq!(count, 6);
        let near = |shown: u64, charged: u64| {
            shown >= charged * 95 / 100 && shown <= charged * 110 / 100
        };
        assert!(near(member, 316_300_000), "{member}");
        let org = ["repo", "maintainer", "config"]
            .iter()
            .map(|t| org_write(t, "create"))
            .sum::<u64>();
        assert!(near(org, 145_242_260), "{org}");
        // the 1-of-1 path adds the creator's grant (42.3M charged)
        assert!(near(org + ORG_MAINTAINER, 145_242_260 + 42_340_400));
        // a runner grant charged 55.9M (org-dg-e2e-2026-11-28.md)
        assert!(near(org_write("runner", "create"), 55_920_000));
        assert_eq!(org_write("org", "replace"), ORG_OTHER);
        assert_eq!(org_write("profile", "delete"), ORG_OTHER);
        assert_eq!(org_writes([&b"not a transition"[..]]), ORG_REPO);
        assert_eq!(Quote::migrate(2, 3, false).messages, 5);
    }

    /// `dg org create` on mainnet stops at its question: the deposit and the costs are said,
    /// a "no" is E803, and nothing was read or written (no Platform connection, no journal).
    #[tokio::test]
    async fn org_create_on_mainnet_asks_before_it_connects() {
        let ctx = mainnet(false, false, true);
        let journal = crate::config::config_dir()
            .unwrap()
            .join("org-create-mainnet.json");
        let before = std::fs::read_to_string(&journal).ok();
        // an unfinished creation here is the only name `dg org create` takes
        let name = before
            .as_deref()
            .and_then(|j| serde_json::from_str::<serde_json::Value>(j).ok())
            .and_then(|j| j["label"].as_str().map(str::to_string))
            .unwrap_or_else(|| format!("cost-test-{}", std::process::id()));
        type_answer("no");
        let phrase = crate::org::PhraseArgs::default();
        let e = Box::pin(crate::org::grow::create(&ctx, &name, 0.05, &phrase))
            .await
            .unwrap_err();
        assert_eq!(code(&e).0, "E803", "{e:#}");
        assert_eq!(
            std::fs::read_to_string(&journal).ok(),
            before,
            "the journal changed"
        );
    }
}
