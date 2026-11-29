# Organizations overnight wave: live testnet check (#794, #795)

2026-11-29 UTC. Both PR branches were merged into a local scratch branch, which was never pushed. They were built with `NEXT_PUBLIC_NETWORK=testnet pnpm build`, served from `out/` on localhost in a boat.dev sandbox, and driven with headless Chromium (Playwright 1.65) against live testnet Platform. The branches are `fix/org-describe-written` at e8859b8f (#794) and `feat/org-profile-editor` at 0bb34570 (#795), both on master c37e6852. `harness/qa.mjs` is the driver: the final-QA harness plus an `editprofile` step.

- **QA org:** `7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL` ("Forge QA org", 2 of 3).
- **Members:** alice = QA OWNER, bob = QA MAINTAINER, carol = QA COLLAB. Each browser signed in by importing its identity file.
- **Phrases:** every phrase field stayed masked, and no phrase appears in any output.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Finished and closed requests read as the values they wrote (#794) | PASS. Earlier done, declined and refused requests now read "Set the organization's profile: bio “…”, company “…”, links “…”, location “…”" and "Set the listing of Forge QA org/org-qa-dg1: …". The finished profile edit that used to read "no change" (`8473638e…`) now lists its own values. | shots/0-org-alice |
| 2 | A member sees Edit profile. The normal form opens without the declared link and shows "Up to 3". | PASS. The form's link inputs were `["","",""]`: the profile's only link is the declared one, which the edit keeps. The cost shows beside "Ask co-signers". | shots/1-edit-button, 1-edit-form, 1-edit-confirm |
| 3 | Saving creates an org request with one next step | PASS. Request `6fbbbc18aaa29aab-e4c45f1ab09916f3`. The page shows "Send this to your co-signers", the form is closed, and Edit profile is disabled with "A profile change is waiting for signatures." | shots/1-edit-sent |
| 4 | An open request keeps the diff signers need; once done it reads as its values | PASS. bob's card read "Update the organization's profile: set the bio to “… Edited on the web (overnight QA).”". After bob signed, it read Done with "Set the organization's profile: bio “…”, company “Forge QA”, links “…#org=2of3”, location “Testnet QA lab”". | shots/2-sign-* |
| 5 | A later edit does not change how the first request reads (#794 repro) | PASS. alice changed the location (request `15ad2b0ea88e7087-e4c45f1ab09916f3`) and bob signed. Afterwards carol's view shows `6fbbbc18…` still with location “Testnet QA lab”, its own value, and `15ad2b0e…` with “Testnet QA lab (overnight)”. | shots/3-*, 4-sign-*, 5-after-carol |
| 6 | The profile carries both edits and keeps the declared link | PASS. The profile page shows the new bio, "Testnet QA lab (overnight)", and "multisig.dashhq.org/?network=testnet#org=2of3". | shots/5-profile |
| 7 | A visitor does not see Edit profile | PASS. A signed-out visitor on the org page had 0 Edit profile buttons. A signed-in non-member has no org record and gets the same visitor branch. | shots/6-visitor |

Costs on testnet were small. The "Saved" toast for alice's request said 0.001046 DASH for 2 writes, and bob's confirm dialog estimated ~0.000954 DASH for the last signature.
