# Organizations on Platform: final live QA on testnet (master a88c04c9)

2026-11-28/29 UTC. The site is the deployed https://testnet-forge.dashhq.org; `/forge-manifest.json` serves `a88c04c9d58727d7025438f8dfe85153fe4cfe0c`, network testnet. It ran in headless Chromium (Playwright 1.55) in a boat.dev sandbox. `dg` was built in the same sandbox from a `git archive` of a88c04c9 with `cargo build --release -p dg`, in the foreground, so `--version` prints "unknown" for the commit.

The QA org is `7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL` (2 of 3), using forge-org `61dAELEsWbi1Nz9kyVo4WY2GGAUBzMw8AzNn74vhJHjx`. The members are alice = QA OWNER `AyvEsSQf…`, bob = QA MAINTAINER `HJu2c168…` and carol = QA COLLAB `EXHftJ1D…`. The runner is QA CI-RUNNER `8bQvtrkm…`.

Every dg run used a fresh `XDG_CONFIG_HOME` with `--identity <file>`, and nobody ran `dg org connect`. Every browser signed in by importing its identity file into a fresh profile. No phrase appears in any output; the phrase screenshots show only the masked field.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | A signed-out visitor sees "Organization · 2 of 3" | PASS on the org page and on the repo owner chip (`org-qa-dg1`). The profile page `/u/?id=` has no chip by design (the chip is in the repo header and on `/org`). That page shows the declared link "multisig.dashhq.org/?network=testnet#org=2of3". | shots/1-visitor-* |
| 2 | Publish reports "already published", with nothing paid | PASS. `dg org publish` printed "Nothing to ask Forge QA org: it is already that way." and exited 0. The web shows no Publish panel, since `PublishOrg` returns null when the org is published. alice's balance did not change. | cli/step2-dg.txt, shots/2-publish-alice |
| 3a | Cross-client, web → dg: alice asks on the web (Settings, description of `org-qa-dg1`); bob signs with dg on a fresh config | PASS. Request `9d45e8b3154c12b2-e4c45f1ab09916f3`. bob's `dg auth status` said "1 request waits for your signature". His `dg org sign` was the last signature and put the request on Platform. The web shows Done, and the new description is live. | cli/step3a-dg.txt, shots/3a-* |
| 3b | Cross-client profile edit, dg → web. The web has no org-profile editor, so alice asked with dg and bob signed on the web. | PASS. Request `1420b2f1af0f0773-e4c45f1ab09916f3` set the location to "Testnet QA lab". The web shows Done; the profile has the new location and keeps the declared link. | cli/step3b-dg.txt, shots/3b-*, shots/3-profile-before/after |
| 4 | Runners, cross-client: carol runs `dg ci runner add` and alice signs on the web | PASS, after a workaround (bug B1). Request `2bcd77bb2a978ed9-91f262f844210bdd`. The web shows Done, and `dg ci runner list` shows `8bQvtrkm…` (membership `DfZr64rw…`). | cli/step4-dg*.txt, shots/4-* |
| 5 | Refused request | PASS. carol posted a crafted org profile edit that changes `pubkeys` (`7cf0449a389716de-91f262f844210bdd`). The web says "Forge won't sign this: it changes the profile's pubkeys, which an organization's request never does." and offers Dismiss. dg stopped with `error: Forge won't sign this: … [E613]`, a `dg org dismiss` fix, no `dg doctor` hint, exit 6. bob and the org paid nothing. Minor web bug B2 below. | cli/step5.txt, shots/5-* |
| 6 | Declined wording is the same in both clients | PASS. Request `cda6838adedd11ff-91f262f844210bdd`: carol asked with dg, alice declined on the web, bob declined with dg. Both clients show "Declined: too many members declined it to reach 2 of 3." | cli/step6.txt, shots/6-* |
| 7 | The web phrase box is masked and has a Show toggle | PASS. The input has `type=password`; Show switches it to `text` (`aria-pressed=true`) and Hide switches it back to `password`. The screenshot was taken while masked. | shots/7-phrase-masked |
| 8 | Mainnet makes no org reads | PASS. https://forge.dashhq.org `/forge-manifest.json` serves a88c04c9 (network mainnet). `/org` and `/org/?id=…` both say "Organizations are not available on mainnet yet." The only Platform calls were SDK start-up (quorums, epochs, contract versions): no documents or forge-org reads. `dg --network mainnet org list` stops with E205 and exits 2. | shots/8-*, cli/step8-dg.txt |

## Bugs

**B1 (dg, medium): `dg ci runner add|revoke` and `dg collab add|remove` don't find the organization on a fresh computer.**
They route through `org::connected()` (`crates/dg/src/org.rs:1225` `owning_org`, `:1330` `route_member_change`), which reads only the local `orgs.json`. Inbox by identity (`known()`) is used only by `--owner`, `org list|requests|show|sign`, and `auth status`.

To reproduce, as carol with an empty `XDG_CONFIG_HOME`, run `dg ci runner add <org>/org-qa-dg2 <runner>`:
- Without `-y`, it prompts for a personal-owner runner enrolment ("Enrol … as a runner …? (~0.00055 DASH)").
- With `-y`, it stops with E601 "only its owner … can enrol or revoke a runner", fix "only the author can edit it; comment instead…". That copy is wrong for runners and orgs.
- `dg collab add` says "a member connects it with `dg org connect <group id>`". That isn't needed since the move to Platform.

After any discovery command (`dg org list`), the same command makes the org request. Nothing is written or paid in the failing path.

**B2 (web, minor): Dismiss does nothing visible on a request's own link page.**
On `/org/?id=<org>&request=<id>`, the focused card comes from `findRequest(view.requests, …)` (`app/org/client.tsx`), not from the list without dismissed requests. After Dismiss, the card stays. On `/org/?id=<org>` it is hidden as expected (shots/5-web-refused-dismissed vs 5-web-after-dismiss-plain-bob).

## Other findings (UX, not blocking)

- **F1 (both clients): finished requests describe themselves against the current documents.** A done request reads "Update the organization's profile: no change" (web; dg prints "(no change)"). One reads the wrong change: `fda12ef6…`, which set the bio, now reads "remove the company" because a later request added the company.
- **F2 (web): the organization name is missing on a fresh browser.** The title and the unlock dialog show "7xmySi…1UbPhL". dg on a fresh config shows "Forge QA org" (its label comes from the ceremony or DPNS).
- **F3 (dg, cosmetic):** `dg org show` prints one "Declined by:" line per decliner. The web joins them.

## Costs (credits, from Platform Explorer balance differences; 1 DASH = 10^11)

| Write | Credits | DASH |
|---|---|---|
| Browser key registration on identity import (each member) | 28.2M / 28.5M / 29.1M | ~0.00028 |
| One-part request plus own signature (web, alice) | 101,220,780 | 0.00101 |
| One-part request (dg: alice 103.1M, carol 98.8M and 101.7M) | ~101M | ~0.00101 |
| Last signature plus broadcast record (dg, bob) | 79,375,380 | 0.00079 |
| Last signature plus broadcast record (web: bob 79.95M, alice 79.51M) | ~79.7M | 0.00080 |
| Decline (web, alice / dg, bob) | 37,705,340 / 37,491,760 | 0.00038 |
| Org's own write: repo replace / profile replace / runner create | 7,269,240 / 3,150,720 / 39,999,660 | 0.00007 / 0.00003 / 0.00040 |
| Refused sign (bob), `dg org publish` no-op, E601 attempts | 0 | 0 |
| Crafted refused probe (carol, test-only) | 105,452,480 | 0.00105 |

For the last signature, the web confirm dialog estimated ~0.000954 DASH; it cost 0.00080.

## Harness

`harness/qa.mjs` is the Playwright driver. `harness/craft-refused.live.test.ts` is a vitest live test that crafted the refused request. It ran only in the sandbox copy of forge-web with one local edit (`createRequest`'s review throw skipped under `FORGE_CRAFT=1`), which was never committed. `harness/bal.sh` reads the balances.
