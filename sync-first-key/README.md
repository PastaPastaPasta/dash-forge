# Turn on settings sync with the recovery phrase: live testnet proof

2026-11-30 UTC, branch `fix/sync-first-key`. Local static build of forge-web (`NEXT_PUBLIC_NETWORK=testnet`) served on `localhost:4391`, driven by headless Chromium (`harness/first-key-e2e.mjs`). The dg proof used a debug build of this branch with its own `HOME`. Chain reads come from `harness/keys.mjs` and `harness/states.mjs` (trusted evo-sdk 5.1.0). forge-user on testnet is `46phmETaASw6L1AsBc3MDTCQTMGkiVV8hGwsgi5ay6BU`.

## Web: an identity made in the browser

Identity `AtsyWEZXQocubxbJjoATeBue8Wa1B1C4tcK9wQ3Bdood`, made with **Sign in → Create a new identity**: 12 words, a passphrase, and a 0.05 tDASH faucet deposit. Before the turn-on its keys were 0–5 (DIP-13 from the phrase plus this browser's limited key). Key 4 is the plain ENCRYPTION key, which is not bound to forge-user, so it had no sync key. Revision was 0 and the balance 4,819,673,320 credits.

| Step | Result | Shots |
|---|---|---|
| /org | "Turn on settings sync to create an organization…" and one button, **Turn on sync** (before: "Add the sync key", which failed) | `shots/web/3-org-turn-on-sync` |
| The sheet | Title "Turn on settings sync"; "Turn on settings sync: adds a sync key made from your recovery phrase to your identity (one small fee)."; button **Turn on sync** | `shots/web/4-turn-on-sheet` |
| Phrase → Turn on sync | One IdentityUpdate (revision 1) added **key 6**: ENCRYPTION, MEDIUM, ECDSA, bound to forge-user, rotation 0. `storage`, `prefs` and `org` were started empty under key 6. The page moved on to the New organization form, the one next step. | `shots/web/fail-syncon` (the harness waited for the sheet's Done, but the sheet unmounts because the org screen is ready; that shot shows the form) |
| Create "First Key QA 1019" (1 of 1) | Funded by the faucet (deposit `yTnBMUbW3px2MJuc52mFsukHejyZ4KxzZV`, txid `c56d50aa…50b5cf`), created in about 40 s | `shots/web/8-org-funding`, `shots/web/9-org-1of1` |

Organization `9i7HfbHXnuiyKv3VrAt2qSNHrBAjPnUwDmgeUvBEuoeE`. Afterwards the identity's `org` slot is at revision 3 under key 6: the member phrase and the pointer, written into the slot the turn-on started.

The harness saves the browser state only at the end, so the sheet's browser context was lost with its vault. A new context then showed **Add the sync key**, the unchanged path, and adding the key with the phrase worked (`7a-add-key-done`). Settings → Storage then read "Synced with your identity" (`7b-settings-synced`). That new context showed the new-key alert for #6 (`9-org-1of1`). The sheet now notes its own key (`noteOwnKey`), so the browser that registers it raises no alert.

### First attempt: found and fixed

Identity `BvafrvaonoXCZdqWLahKdQpUxL2RceY1Kz2CPZrrSxca`, also made in the browser.
- **What happened:** the update landed (key 6, revision 1, and `storage` created under key 6), but the sheet then said "the synced storage settings did not read back as written" (`shots/web-first-attempt/5-turn-on-done`).
- **Why:** the document just created was not yet on the node that was read next. Moves had the same gap. forge-core's `write_plain` already re-reads (4 tries, growing wait), but the web move code read back once.
- **Fix:** commit `67113d0d`. Every read-back in a move or turn-on now tries 4 times; there is a test.
- **Data:** nothing was lost. That identity has key 6 and its `storage` slot; `prefs` and `org` start when first used.

## dg: an identity made with `dg auth new`

Identity `DktsSLn5Q8z1Ev6o5bUUDQBKmcvSQ6jnygzbHP2oVjMa` (`dg auth new --json`, 0.05 tDASH faucet deposit, `logs/dg-auth-new.log`).

1. `dg storage sync move-key --master B.identity.json` refused with E205 "This identity doesn't sync yet." and the fix "turn sync on first: `dg storage sync add-key`". Nothing was written.
2. `dg storage sync add-key --master B.identity.json --json` returned `{"status":"on","keyId":6,"registered":true,"resealed":[],"created":["storage","prefs","org"]}`. The key was stored passphrase-encrypted. On chain: revision 1, key 6 (ENCRYPTION, MEDIUM, forge-user), and `storage`, `prefs`, `org` at revision 1 under key 6.
3. Running `add-key` again printed "This computer already holds your sync key (key #6)." Nothing was written and the balance did not change.

## Fees (credits; 1 DASH = 10^11)

| Who | What | Credits |
|---|---|---|
| web identity | turn on: identity update + 3 slot creates | 122,485,580 (0.00122 DASH) |
| dg identity | turn on: identity update + 3 slot creates | 121,735,020 (0.00122 DASH) |
| web identity | 1-of-1 organization creation (member-phrase slot write, ceremony messages, member docs, pointer) | 496,274,920 (0.00496 DASH) |
| organization | funded by its own 0.05 tDASH asset lock | |

## Not covered live

- An identity whose forge-user keys are all disabled. That case (next rotation, every slot re-sealed) is covered by unit tests in both clients.
- A turn-on whose answer was lost and was then finished. That path is covered by unit tests.
