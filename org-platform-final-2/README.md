# Organizations on Platform: final live QA, second run (master e30e4a41)

2026-11-29 UTC. Both https://forge.dashhq.org (mainnet) and https://testnet-forge.dashhq.org serve `/forge-manifest.json` commit `e30e4a41517da7f0ed5b90ddeb9ed7bdfaa5b449`. The site ran in headless Chromium (Playwright 1.55) in a boat.dev sandbox. `dg` was built in that sandbox from a `git archive` of e30e4a41, in the foreground, so `--version` prints "unknown" for the commit.

This run re-checks #796, #797, #799/#803, #800, #801 and #802 against the first run (`evidence/org-platform-final`, on a88c04c9). The QA org is `7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL` (2 of 3): alice = QA OWNER, bob = QA MAINTAINER, carol = QA COLLAB. The runner is QA CI-RUNNER `8bQvtrkm…`.

Every dg run used a fresh `XDG_CONFIG_HOME` with `--identity <file>`. Nobody ran `dg org connect`, and nobody ran `dg org list` before an action. Every browser started from a fresh profile and imported its identity file. No phrase appears in any output; the phrase screenshots are masked.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | A signed-out visitor sees "Organization · 2 of 3" | PASS on the org page and on the repo owner chip (`org-qa-dg1`). The profile page has no chip by design; it shows the declared link. | shots/1-* |
| 2 | Publish reports "already published", with nothing paid | PASS. `dg org publish` printed "Nothing to ask Forge QA org: it is already that way." and exited 0. The web has no Publish button and does show "Edit profile". | cli/step2-dg.txt, shots/2-org-alice-alice |
| 3 | alice edits the org profile on the web (#800); bob signs with dg on a fresh config | PASS. alice used "Edit profile" to set the location to "Testnet QA lab (final QA 2)"; the declared link is not in the editable fields and was kept. That made request `d9d69dc2350a0187-e4c45f1ab09916f3`. bob, on an empty config, saw `Orgs: … wait for your signature`. `dg org show` read "Signed by: alice". His `dg org sign` was the last signature and put the request on Platform. The web shows Done, and the profile shows the new location with the link still there. | cli/step3-dg.txt, shots/3-* |
| 4 | carol runs `dg ci runner add` with no workaround (B1, #797); alice signs on the web | PASS. On an empty config with no `dg org list`, carol's command made org request `cb020e744e8d2296-91f262f844210bdd` for `org-qa-web1`. alice signed it on the web, the card shows Done, and `dg ci runner list` shows `8bQvtrkm…` (membership `9oAXuWna…`). `dg collab add` on another empty config also routes to the org and reaches the normal member-consent check (E604). It no longer asks for "dg org connect". | cli/step4-*.txt, shots/4-* |
| 5 | Refused request; Dismiss on the request link page (B2, #796) | PASS. carol posted a crafted profile edit that changes `pubkeys` (`09959463ff8f54b3-91f262f844210bdd`). The web says "Forge won't sign this: it changes the profile's pubkeys, which an organization's request never does." and offers Dismiss. On `/org/?id=…&request=<id>`, the card is gone after Dismiss, so B2 is fixed. dg stops with `[E613]`, gives a `dg org dismiss` fix, has no `dg doctor` hint, and exits 6. bob and the org paid 0. | cli/step5.txt, shots/5-* |
| 6 | Declined wording is the same in both clients | PASS. Request `6ac6b6e30f4f2e0c-91f262f844210bdd`: carol asked with dg, alice declined on the web, bob declined with dg. Both clients show "Declined: too many members declined it to reach 2 of 3." dg prints "Declined by: alice, bob (…)" on one line (F3 fixed). | cli/step6.txt, shots/6-* |
| 7 | The web phrase box is masked and has a Show toggle | PASS. The input is `password`; Show switches it to `text` (`aria-pressed=true`) and Hide switches it back to `password`. | shots/3-web-profile-phrase-masked |
| 8 | Mainnet makes no org reads | PASS. The manifest is e30e4a41. `/org` and `/org/?id=…` say "Organizations are not available on mainnet yet." The only Platform calls were SDK start-up; there were no documents or forge-org reads. `dg --network mainnet org list` stops with E205 and exits 2. | shots/8-*, cli/step8-dg.txt |

## Re-checks of the first run's findings

- **B1:** fixed (step 4, no workaround).
- **B2:** fixed (step 5).
- **F1/B3, finished requests describe what they wrote:** fixed in both clients. Done and declined requests list the fields they wrote, for example "Set the listing of … description “…”". `fda12ef6…` no longer reads "remove the company".
- **F2, org name on a fresh browser:** fixed. The title and unlock dialog say "Forge QA org".
- **Member names:** alice, bob and carol everywhere. The web shows them in "Asked by" and in the member list; dg in "Signed by:" and "Declined by:". No "member N" remains.
- **#802:** `dg org list --refresh` works.
- **Not covered:** a password-protected `--identity` file (#801), because no such QA file exists.

## New finding

**B4 (dg, minor): `dg auth status` counts requests Forge won't sign.**
On a fresh config, bob's `dg auth status` says "Orgs: 2 requests wait for your signature". In fact no request waits: the two open ones are both crafted `pubkeys` probes that `dg org requests` and `dg org sign` refuse (E613).

The cause is `Session::waiting()` (`crates/forge-core/src/org/session.rs:1028`). It drops requests that write as another identity, using an offline check, but not ones refused by the chain-backed review (protected profile fields, nonce). The web's badge counts by status and doesn't have this problem.

Also cosmetic: with several refused requests, `dg org requests` prints "Hide it on this computer: dg org dismiss <first id>" for the first one only.

## Costs (credits, from Platform Explorer balance differences; 1 DASH = 10^11)

| Write | Credits | DASH |
|---|---|---|
| Browser key registration on identity import | 28.6M / 28.8M / 29.1M | ~0.00029 |
| Org profile request plus own signature (web, alice); the dialog estimated 0.001219 | 103,715,660 | 0.00104 |
| One-part request (dg: carol runner 99.97M, carol profile 104.4M) | ~100–104M | ~0.0010 |
| Last signature plus broadcast (dg bob 81.68M, web alice 81.06M) | ~81M | 0.00081 |
| Decline (web alice / dg bob) | 37,760,660 / 38,662,520 | 0.00038 |
| Org's own writes: profile replace / runner create | 2,798,740 / 40,003,640 | 0.00003 / 0.00040 |
| Refused sign, publish no-op, declined request (org) | 0 | 0 |
| Crafted refused probe (carol, test-only) | 109,483,080 | 0.00109 |

## Harness

The harness is the same as the first run's, plus a `profileedit` command and a `view` action. `craft-refused.live.test.ts` ran only in the sandbox copy of forge-web, with the review throw in `createRequest` skipped under `FORGE_CRAFT=1`. That edit was never committed.
