# Organizations made and grown in Forge: live testnet e2e (web lane)

2026-11-30 UTC. Local static build of `feat/org-grow-web` (at 4eaf1593), served on `localhost:4377` against **testnet**, driven by headless Chromium (Playwright 1.65, `harness/grow-e2e.mjs`). Each person used a separate browser context and state file.

## People (fresh testnet identities, minted for this run)

| Role | Forge identity |
|---|---|
| alice (creator) | `38ePmMjPRpxeztq7N9MAUc3vBTef5LuE6UbPQxemuPWq` |
| bob | `2UqnnSpKLqFT445nqKu4wAnQUVZSMcwygvK44gQxaCEE` |
| carol | `FkjbbZo3Ahh4LjGNhEJmarDi9TQZikfHh4W53XKTgxzP` |

Minted with `tools/mint-identity` (pool, fund-from-key, 0.05 DASH each). Identity files are in the secret store (`forge-secrets/testnet/org-grow/{OWNER,MAINTAINER,COLLAB}.identity.json`). The QA identities could not be used: their forge-user sync keys are not made by their phrases ("This recovery phrase doesn't make this identity's sync key"), so their browsers can't hold `E`. Each fresh identity got the forge-user sync key a wallet sign-in registers (DIP-15 rotation 0 from its phrase, `harness/sync-setup.test.ts`), then "Add the sync key" with its phrase in Settings → Storage, after a full unlock.

## Organization

`GqwRjfxqD8unxPebce4hR1HoTAYjUsw6XsmTSxenfujo` ("Grow QA 0746"), room = its id. Repository `widgets` = `AZAAA6YvtJVN3B89zTzZ64LTSNWVtX78qXrvD6RXr2c8`. Roster `org` document `6DhaSEABfLpQf3HsMjW9Gb5BL13MLyCShqqS4D68eEmU`, profile `5dC1M9Nf5NUDGhtD9CNRaDWpeFPVFRCzxRTozYs9KPLp`.

| Step | Result | Chain state after (proved reads, `harness/chain-state.mjs`) | Shots |
|---|---|---|---|
| /org empty state | New organization is the one card; multisig connect is collapsed | | 1-org-empty |
| Create "Grow QA 0746" | Step list; funding with the faucet button; deposit `yMx3rFgd8borcVQKbUHCiz9Av8bFkxkdxm` paid 0.05 tDASH by the faucet API. Funded → created in about 60 s | revision 0, keys 0–3 BLS (master, critical, high, transfer), profile `#org=1of1` | 2-create-funding, 3-org-1of1 |
| New repository (1 of 1) | Created at once, no co-signers; alice is MAINTAINER beside the org; repo chip "Organization · 1 of 1" | repo rev 1 | 4-repo-confirm, 4-repo-created |
| Creator writes as maintainer | Label `by-creator-1of1` created with alice's own identity (0.000519 DASH) | | 5-1of1-creator-label |
| Add bob, 2 of 2 | Invite → link; bob opened it, Join; both pages ran the ceremony, the key change and its signatures by themselves. Joined → keys → signing → done in about 2 min (07:52:52 → 07:54:52) | **revision 1, keys 0–3 disabled, 4–7 enabled**; roster created (threshold 2, keyId 6); profile `#org=2of2`; repo rev 1 | 6-2of2-add-member, 6-2of2-invited, 6-2of2-join, 7-org-2of2 |
| Creator still writes | Label `by-creator-2of2` | | 7-2of2-creator-label |
| Add carol, 2 of 3 | Invite; bob Approve (a current member named in the change), carol Join; done in about 1.5 min (07:56:33 → 07:57:58) | **revision 2, keys 4–7 disabled, 8–11 enabled**; roster replaced (rev 2, keyId 10); profile `#org=2of3`; repo rev 1 | 8-2of3-add-member, 8-2of3-invited, 8-2of3-join, 9-org-2of3 |
| Creator still writes | Label `by-creator-2of3` | | 9-2of3-creator-label |

The identity id, its repository and its documents never changed.

## Costs (credits; 1 DASH = 10^11)

| Who | What | Credits |
|---|---|---|
| organization | 2 of 2 → 2 of 3 key change (identity update + roster replace + profile replace) | 77,363,460 (0.00077 DASH) |
| organization | balance after creation, repo, first key change | 4,516,010,420 of a 0.05 DASH lock |
| alice | everything (browser key, sync key, creation messages, 3 labels, 2 invites, ceremonies, 2 key-change requests, finishing) | 2,451,000,000 approx (0.0245 DASH) |
| bob | join 2 of 2, approve 2 of 3, both ceremonies and signatures | 1,219,000,000 approx (0.0122 DASH) |
| carol | join 2 of 3 | 652,000,000 approx (0.0065 DASH) |

Member figures are mint balance (4.865·10^9) minus the balance at the end, so they include each browser's key and sync key registration.

## Found and fixed during the run

- The invitee's join page showed both Join and Approve (`8-2of3-join`, taken before the fix): Approve is now only for current signers (`components/org/grow.tsx`, test in `grow-ui.test.tsx`).
- `/new` said "Create request" for a 1-of-1 organization (the confirm already said "Sign & create"); it now says "Create repository".

## Not covered live

- The QA org `7xmySib…` (relay ceremony) was not read or signed in this run; its paths are covered by the unchanged `flow.test.ts`.
- A create interrupted mid-way and resumed was tested only with the fake port (`grow-flow.test.ts`).
