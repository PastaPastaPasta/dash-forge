# Organizations made and grown in Forge: final live QA (deployed testnet site)

2026-11-30 UTC. **Deployed** https://testnet-forge.dashhq.org, driven by headless Chromium (Playwright 1.64, `harness/final-e2e.mjs`), with one browser context and state file per person. dg and git-remote-dash were built from master 43bcfc6e (`cargo build --release`), each person with a fresh `XDG_CONFIG_HOME`. Chain reads come from `harness/keys.mjs`, `states.mjs`, `roster.mjs` and `chain-state.mjs` (trusted evo-sdk 5.1.0).

## Deployed builds (checked before step 1, `logs/manifests.txt`)

| Site | `forge-manifest.json` `.commit` |
|---|---|
| https://testnet-forge.dashhq.org | `43bcfc6ed180e443ad75dd4c704d7713947d330b` (network testnet) |
| https://forge.dashhq.org | `43bcfc6ed180e443ad75dd4c704d7713947d330b` (network mainnet) |

Every screenshot footer reads "About this build: 43bcfc6ed180".

## People

| Role | Identity | How |
|---|---|---|
| A (creator) | `95LdMtNS9UhfCxiSyVyYjhYkxYcK5rujegYbUdz6H2dv` | fresh: **Sign in → Create a new identity** in the deployed site, 0.05 tDASH deposit |
| B (joins from the web) | `42EGER4xSo6Xn3NRv49aU4tg6366FtFRmX1rXQmmgEF9` | fresh, the same way |
| C (joins with dg) | `DktsSLn5Q8z1Ev6o5bUUDQBKmcvSQ6jnygzbHP2oVjMa` | existing `dg auth new` identity with a sync key (secret `dash-forge/testnet-sync-first-key-dg-identity`) |

The sign-in sheet's funding button is a link ("Get free test DASH", it opens faucet.thepasta.org with the address filled in and a captcha), so the harness paid the same deposit address through the faucet API. A's and B's phrases are in the secret store (`dash-forge-testnet-org-grow-final-{alice,bob}-phrase`).

## Organization

**"Grow Final 1130"**, `ENQ4JppMir4WiDKiAsEswmdsCasoDyQPhAVLVZtZj2gk` (room = its id). Repository **`grow-final`**. Roster `org` document `B5cevKd5EHB8fWsrHQS1ti3XdsFM8s9yhQ2S2Qg1TT1f` (rev 2, keyId 10, no relay).

## Steps

| # | Step | Result | Chain state after | Shots / logs |
|---|---|---|---|---|
| 1a | A on /org before sync | **PASS.** The page shows "Turn on settings sync to create an organization…" and one button, **Turn on sync**. | | `after-org-connect-nosync`, `alice-3-org-turn-on-sync` |
| 1b | Turn on sync (A and B) | **PASS.** Sheet "Turn on settings sync", then the phrase; the toast reads "Settings sync turned on · 0.000894 DASH for 3 writes". The page moves on to the New organization form. | revision 1, key 6 (ENCRYPTION/MEDIUM, bound to forge-user); `org`, `prefs`, `storage` under key 6 | `alice-4-turn-on-sheet`, `alice-6-org-ready` (= `after-org-connect`), `logs/chain-after-syncon.txt` |
| 1c | Create "Grow Final 1130" (1 of 1) | **PASS.** Name → Create; the step list (Your organization key, Funding, Making its keys, Creating the organization, Publishing its profile); deposit `yLRMwQUrGSeDkCPPjScSYDyJD5P7i5D2QD` paid 0.05 tDASH (txid `d7f5438b…4dd5`). Funded → created in 70 s. | revision 0, keys 0–3 BLS; the A `org` slot holds phrase + pointer | `after-org-1of1`, `fixcheck-1/2/3-*` (\*) |
| 2a | New repository from the org page (web) | **PASS.** The one primary button is **New repository**. Note: "Grow Final 1130 creates it now and pays the fee. You also get Maintain access…"; confirm **Sign & create**, ~0.004876 DASH. A is MAINTAINER beside the org; the chip reads "Organization · 1 of 1". | | `4a`–`4d` |
| 2b | Web write at 1 of 1 | **PASS.** Label `by-a-1of1`, made with A's own key. | | `2a-1of1-web-label` |
| 2c | dg clone + push at 1 of 1 | **PASS.** `dg auth login --mnemonic` (key #7), `dg storage sync add-key` ("This computer now holds your sync key (key #6)"), `git clone dash://ENQ4…/grow-final`, then the push of `05c83c3`. The web shows the commit. | | `logs/dg-alice-*`, `2b-1of1-web-commits` |
| 3a | A: Add a member B, "2 of 2", Invite | **PASS.** Link `…/org/?id=ENQ4…&join=db29ba7fae8ea524&from=95Ld…`; steps Joined / Making keys / Signing / Done. | | `6-2of2-add-member`, `6-2of2-invited` (= `after-org-invite`) |
| 3b | B opens the link in a second context → Join | **PASS.** "Join Grow Final 1130 as one of 2 signers" → **Join**. Both pages ran the ceremony and signed by themselves. Invite 11:42:22 → 2 of 2 at 11:44:32. | **revision 1, keys 0–3 disabled, 4–7 enabled**, roster created | `6-2of2-join` (= `after-org-join`), `6-2of2-*-step*`, `after-org-2of2`, `logs/chain-2of2.txt` |
| 3c | A writes at 2 of 2 | **PASS.** Label `by-a-2of2` (web), dg push of `fed4d81`. | | `7-2of2-web-label`, `logs/dg-alice-push-2of2.log` |
| 4a | A adds C, keeping 2 (2 of 3); B approves in the web | **PASS.** The default selection was "2 of 3" (keep N). B's page showed **Approve** (B is a current signer) and B clicked it. | | `8-2of3-add-member`, `8-2of3-invited`, `8-2of3-bob-approve-screen` |
| 4b | C: `dg org join ENQ4…` | **PASS.** "95Ld… asks to change Grow Final 1130's signers to 2 of 3 …" → waiting for B → making keys (config, commits, reveals, completions) → signing → "Grow Final 1130 is now 2 of 3." Invite 11:53:47 → done 11:55:15. | **revision 2, keys 4–7 disabled, 8–11 enabled**, roster rev 2 keyId 10 | `logs/dg-carol-join.log`, `logs/chain-2of3.txt` |
| 4c | "2 of 3" in the web and in `dg org show` | **PASS** for the web and for C's dg (C joined there): `Grow Final 1130 (2 of 3)`, the three signers. **FAIL** for A's dg (a computer that only signed in): wrong label, numbered members, a stale "change … under way". Bug, fixed in [#824](https://github.com/PastaPastaPasta/dash-forge/pull/824). | | `after-org-2of3`, `logs/dg-carol-org-show-2of3.log`, `logs/dg-master-fresh-2of3-show.log` |
| 4d | The repo keeps working at 2 of 3 | **PASS.** A's dg push of `7f79564`; the web commit list shows it; web label `by-a-2of3`. | | `9-2of3-web-commits`, `9-2of3-web-label` |
| 4e | An owner action that needs 2 signatures | **PASS.** A in the web: Settings → description → **Sign & ask co-signers** ("…once 2 of 3 members of Grow Final 1130 sign"). C ran `dg org requests` → `dg org show 9f1d0ab100b43655-653950fa128e0a09` → `dg org sign …`: "Signed. That was the last signature: Edit the listing of grow-final is on Platform." Visitors see the new description. | | `desc-1`…`desc-4`, `logs/dg-carol-*` |
| 5 | Visitor (signed out) | **PASS.** The repo chip and the org chip read "Organization · 2 of 3"; the repo page and the commit list show all 3 commits. See the UI findings for the org page. | | `after-org-visitor`, `visitor-org-page`, `visitor-repo-page`, `visitor-repo-history` |
| 6 | QA org `7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL` for OWNER `AyvEsSQf…` | **PASS.** /org lists "Forge QA org · 2 of 3"; its page shows its open requests (with Forge's refusals), its 6 repositories and Members (3). Nothing was rotated. The first sign-in hit a read-back lag (UI finding U6). | | `compat-qa-org`, `compat-qa-org-page`, `finding-signin-import-readback` |

(\*) A harness rerun for the fix check below wrote over A's `1-org-new-form`, `2-org-create-progress` and `3-org-funding` shots. The same screens for B's "Fix Check 1210" are kept as `fixcheck-*`. `after-org-1of1` is A's org page at 1 of 1, taken at 11:34 before the repository was created. `logs/web.log` has A's own step lines.

The organization's id, its repository and the repository's history never changed (3 commits: `05c83c3` at 1 of 1, `fed4d81` at 2 of 2, `7f79564` at 2 of 3).

## Fees (credits; 1 DASH = 10^11; proved balance reads, `logs/balances.txt`)

| Who | What | Credits |
|---|---|---|
| A | turn on sync (identity update + 3 slot creates; toast) | 89,400,000 (0.000894 DASH) |
| A | 1-of-1 creation (member phrase, ceremony messages, orgMember, orgShare, pointer): 4,696,898,840 → 4,197,732,580 | 499,166,260 |
| A | label + dg login key + first dg push: 4,197,732,580 → 3,252,190,020 | 945,542,560 (the push alone: dg "Platform charged ≈0.0081 DASH") |
| A | later dg pushes | ≈0.0073 and ≈0.0068 DASH (dg's charged figures) |
| organization | repository creation (org's repo + A's consent and maintainer grant), quoted ~0.004876: 4,837,187,040 → 4,625,728,060 | 211,458,980 |
| organization | 1 of 1 → 2 of 2 key change (identity update + roster create + profile replace) | 112,335,260 |
| organization | 2 of 2 → 2 of 3 key change (identity update + roster replace + profile replace) | 78,147,460 |
| organization | description edit at 2 of 3 | 8,035,320 |
| B | join 2 of 2 + approve 2 of 3 (ceremonies, signatures): 4,697,554,460 → 3,470,852,100 | 1,226,702,360 |
| C | dg login key + join 2 of 3 + signing the description: 4,698,003,560 → 3,956,291,040 | 741,712,520 |

The organization was funded by its own 0.05 tDASH asset lock; its balance went 4,837,187,040 → 4,427,210,020. A ran low (0.017 DASH after the second push) and got a 0.05 tDASH top-up with `tools/mint-identity topup` (`logs/alice-topup.log`), which is test infrastructure, not part of the product.

## Bug found and fixed

**dg does not find an organization made in the web app on a computer that didn't make or join it there** → [#824](https://github.com/PastaPastaPasta/dash-forge/pull/824) (`fix/org-grow-qa-dg-discover`, not merged).

- At 1 of 1 (no roster), `dg org list/show` said "has no roster on Platform yet, and https://multisig.dashhq.org has no finished key ceremony for its group" (`logs/dg-alice-org-1of1.log`). That miss is then cached for an hour, so `dg org list` kept saying it at 2 of 2 until `--refresh` (`logs/dg-alice-org-2of2.log`).
- Once grown, it showed the org under its id, as "member 1, member 2", and "A change to 1 of 1 / 2 of 2 is under way: `dg org continue`…" (`logs/dg-alice-org-show-2of2.json`, `logs/dg-master-fresh-2of3-show.log`).
- The fixed build, on fresh configs, lists `Fix Check 1210 1 of 1` (B's own web-made 1-of-1 org, `FQ5c33YYvweUpBCo3RSzMHmpNiqpghPyP5E2hNjzQExa`, made for this check) and `Grow Final 1130 (2 of 3)` with names and `openChange: null` (`logs/dg-fix-final-*.log`).
- No data was at risk. `dg org continue` was not run on the stale change.

## UI-rule findings (one obvious next step, details collapsed, no error-looking text without a purpose)

| # | Where | Finding | Shot |
|---|---|---|---|
| U1 | /org, signed out | A visitor gets the New organization form (Name, Create) as the main card; the next step for a visitor is Sign in. | `after-org-visitor` |
| U2 | Org page, signed out | The heading reads "Organization", not the profile's name "Grow Final 1130". The main card is "Connect organization / Group invite link or group id", with "If you are one of its members, connect it here…", which is the multisig.dashhq.org flow; members of a Forge-made org don't connect. The repo page also says "Member? Connect it to sign its requests." | `visitor-org-page`, `visitor-repo-page` |
| U3 | dg push | The first push printed `warning: the pack was stored but its browse index was not published (… 1 of the 1 chunk(s) … are visible …) … until dg repo reindex`. `dg repo reindex` then said "already in the browse index; nothing to publish", and the web showed the commit. This is error-looking text with no action needed (a node lag on the read-back). | `logs/dg-alice-push-1of1.log`, `logs/dg-alice-reindex-1of1.log` |
| U4 | `dg org list` with no orgs | "No organizations connected. `dg org connect <group id>` connects one." points a Forge user at the multisig flow; `dg org create` is the first step now. | `logs/dg-carol-org-list-before-join.log` |
| U5 | `dg org show` | "`dg org requests` shows its open requests." is printed although `dg org requests` says "No open requests." (it counts finished requests). | `logs/dg-fix-final-bob.log` |
| U6 | Sign in → Identity file (QA OWNER) | "Key saved on this device, but signing in did not finish (this browser's key does not show on the identity yet — try again in a moment). Unlock to continue." The key had landed (a read-back lag, like the one #823 fixed for moves), and the user must unlock by hand. A rerun in a new context registered a second key. | `finding-signin-import-readback` |
| U7 | Org page at 1 of 1 | The **New repository** button sits flush under the heading, without the gap the 2 of 2 page has before **Add a member** (cosmetic). | `after-org-1of1` vs `after-org-2of2` |

Purposeful and fine:
- A's red "A key was added to your identity… #7" banner is dg's login key, with **It was me** to dismiss it.
- The invite page shows exactly one link and the steps.
- The join page has one button.
- Signers and the backup are collapsed on every org page.
- The New organization card is collapsed once you have an org (`after-org-list-member`).

## Before / after

`before/` was re-made from a local static build of **68854986** (testnet, `FORGE_BUILD_COMMIT=68854986e7b0…`, served on 127.0.0.1:4399): `before-org-visitor.png` and `before-org-connect.png` (signed in as `5Es7N9Q5…`, org-grow CONTRIB, no organizations). The shots expected at /work/scratch/org-grow/shots/ did not exist on strixbox (searched /work and /state), so they were made again with `harness/before-shots.mjs`.

| Before (68854986) | After (43bcfc6e) |
|---|---|
| `before/before-org-visitor.png`: Connect organization + "Open multisig.dashhq.org" steps | `shots/after-org-visitor.png` |
| `before/before-org-connect.png`: the same, signed in | `shots/after-org-connect.png` (sync on: New organization), `shots/after-org-connect-nosync.png` (Turn on sync) |
| — | `after-org-1of1`, `after-org-2of2`, `after-org-2of3`, `after-org-invite`, `after-org-join`, `after-org-list-member` |

## Not covered

- dg's own `dg org create` / `dg org add` (this run grew the org from the web; C used `dg org join`).
- The fixed dg on the QA multisig org: its roster names a relay, so it takes the unchanged path. Only the code was reviewed.
