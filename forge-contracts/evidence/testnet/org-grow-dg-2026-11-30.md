# Organizations made and grown in dg: live testnet proof (2026-11-30)

dg built from `feat/org-grow-core` (organizations design §12), each member on its own fresh
`XDG_CONFIG_HOME` (copied host records removed), `DASH_FORGE_NO_KEYCHAIN=1`.

| Member | Identity | Organization key |
|---|---|---|
| creator (QA CONTRIB) | `G1SAVd3dfdjNHJo2YmaNmhKThEa9kPVcwefCpeinC8ce` | created in its synced `org` slot (`dg storage sync add-key --master` put the identity's sync key #16 on this computer, nothing written) |
| second (QA MAINTAINER) | `HJu2c168iR72DYPVTakTBSy68zs1PpQrTpQgcHTLiLkD` | typed, `--phrase-file` (24 words, secret `dash-forge-testnet-org-grow-bob-phrase`) |
| third (QA COLLAB) | `EXHftJ1DQ9SsLFSJgv8p2GiVNC4qtCbKdmNmub9ktGNu` | typed, `--phrase-file` (secret `dash-forge-testnet-org-grow-carol-phrase`) |

Organization **Grow QA 1130**: `8a7V97nUUSxJkCupMBGgVjSzdX24p6DfATD2Kt1YeUic` (room = its id, §12.9.1).
Repository: `dash://8a7V97nUUSxJkCupMBGgVjSzdX24p6DfATD2Kt1YeUic/grow-qa-1130`.

## Steps

1. `dg org create "Grow QA 1130" --amount 0.05` (creator). Deposit address `yPbFpHDBZ2RNecJX1qwvDFNCrrn4G8bZMK` (registration key `m/44'/1'/17492'/1'/0'`), funded from the faucet; asset lock `87058ac9daac44386d2bff43d220fcc4944745e1b5243a99c8fb49b2f040961a`. The 1-of-1 ceremony and `IdentityCreate` `65E3BB4D…DDC2` landed; the first run then stopped on a bug (a change read as not eligible once its own key set was current, fixed in the branch). Running the same command again resumed from the journal and Platform: it reused the asset lock, wrote the `orgShare` and the profile (`displayName`, `#org=1of1`), and printed `Created Grow QA 1130 (1 of 1)`.
2. `dg org show` → `Grow QA 1130 (1 of 1)`, one signer (you).
3. `dg repo create grow-qa-1130 --owner "Grow QA 1130"`: 1 of 1, so signed at once: repo, the organization's maintainer, config, then the creator's `consent` and the creator's `maintainer` grant ("You maintain it, so you push with your own identity").
4. Push as the creator (git-remote-dash): `main → 7df4f5a`, Platform charged ≈ 0.0080 DASH.
5. `dg org add "Grow QA 1130" HJu2c168… --threshold 2` (creator) while the second member ran `dg org join 8a7V97…`: hello, config, commits, reveals, completions, then the key change (identity update + `org` roster create + profile replace). The second member's first run stopped when it read the request while its parts were still being posted (fixed: readers now wait for a whole request); `dg org continue 8a7V97…` signed and finished it. `IdentityUpdate` `97965893…F899` (revision 1, keys 4–7 added, 0–3 disabled). Both members: `Grow QA 1130 is now 2 of 2`.
6. Push as the creator: `main → a5ff6cc` (≈ 0.0069 DASH).
7. `dg org add "Grow QA 1130" EXHftJ1D…` (threshold kept at 2) while the third ran `dg org join 8a7V97… 36820a525169b2f1` and the second ran `dg org continue`: `IdentityUpdate` `292FC7A4…7931` (revision 2, keys 8–11 added, 4–7 disabled), roster replace, profile replace. All three: `… is now 2 of 3`. `dg org show` (third member): `Grow QA 1130 (2 of 3)`, three signers.
8. Push as the creator: `main → 6dee0cd` (≈ 0.0067 DASH).

9. After the review fixes (strict key-change review, consent before a hello, a newer change replaces an older one): `dg org threshold "Grow QA 1130" 3` (creator) while the second and third ran `dg org continue`. Each was shown "… asks to change Grow QA 1130's signers to 3 of 3: …" and confirmed (`--yes`); all three: `… is now 3 of 3`. Identity revision 3, keys 12–15 enabled, 0–11 disabled.

After step 8, the organization identity on Platform: revision 2, keys 0–7 disabled, 8 (MASTER), 9 (CRITICAL), 10 (HIGH), 11 (TRANSFER) enabled, all BLS12-381. The identity id, the repository and its history never changed.

## Fees (proved reads from Platform Explorer, `gasUsed`)

| Write | Paid by | DASH |
|---|---|---|
| IdentityCreate (4 BLS keys with proofs) | organization | 0.00125 |
| first profile | organization | 0.00037 |
| repo, org maintainer, config, creator maintainer grant | organization | 0.00080, 0.00049, 0.00040, 0.00035 |
| key change 1→2 of 2: identity update, roster create, profile replace | organization | 0.00069, 0.00040, 0.000027 |
| key change →2 of 3: identity update, roster replace, profile replace | organization | 0.00070, 0.000058, 0.000027 |
| creation messages (orgMember, change, hello, config, steps, orgShare) | creator | ≈ 0.0053 (12 writes) |
| growing to 2 of 2 (creator / second member) | members | ≈ 0.0162 incl. one push / ≈ 0.0118 (25 writes) |
| growing to 2 of 3 (creator / third member) | members | ≈ 0.0108 incl. one push / ≈ 0.0060 (12 writes) |

A reveal message is the largest member write (≈ 0.0017 DASH a part).

## Compatibility with an organization made in multisig.dashhq.org

Fresh XDG for QA OWNER: `dg org list` found **Forge QA org** `7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL` (2 of 3) through its `orgMember`; `dg org show` → `Forge QA org (2 of 3)`, signers alice (you), bob, carol. `dg profile set --owner 7xmySib… --location "Testnet QA lab (org grow compat 2026-11-30)" --phrase-file …/org-qa/alice.mnemonic` posted request `c19a04d71d74e9ca-e4c45f1ab09916f3` (1 of 2); QA MAINTAINER on a fresh XDG ran `dg org sign c19a04d71d74e9ca-e4c45f1ab09916f3 --phrase-file …/org-qa/bob.mnemonic`: "That was the last signature". The QA org's keys were not changed.
