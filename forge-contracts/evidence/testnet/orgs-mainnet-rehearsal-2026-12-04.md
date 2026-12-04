# Organizations on mainnet: testnet rehearsal (2026-12-04)

This is a rehearsal of [docs/launch/orgs-mainnet-runbook.md](../../../docs/launch/orgs-mainnet-runbook.md) on testnet, from branch `feat/orgs-mainnet-switch` (commit `2763f777`, the gate change). Only testnet identities and tDASH were used. No credentials are shown. **Nothing was written to mainnet;** the mainnet reads were proof-verified and read-only.

## Setup: a stand-in for mainnet

The live testnet record has had forge-org since 2026-11-28, so it can't show the "before" state. A second forge-org registered into the live testnet group would also give every testnet `dg` an unknown group member. So the rehearsal used the **2026-11-24 scratch set** instead:

- Deployer `SCRATCH_DEPLOYER` `CCFcNqhKo9H3Jo9TRdeBBhD1mpfehWmTYd6a4hpfqdeX`, group `9P6sbYpXKLsCGYCnQn1EifqXJtE9aeYeQq4mtUx18cHP` (owner = deployer, no admins).
- Contracts: core `3SuHNnD6Sueip4tUw1VWE6P8h16hemPu16hZV3dg3hXY`, collab `3uDn7NeyZiq6zomDwQULhBygbJUC77kxj83HDGyNWh9J`, community `9uYW7G2WoCUFMCSxkCHnPsJdyLCMVLLBbeLWXFDCkUEo`, meta `Hnrdt8r4sPhKkDpqQj5CLQqKuZ4bAmEjQL9em7ZhV3Yg`.
- A proved read of the scratch set and of mainnet's four contracts showed that the document schemas are byte-for-byte equal once the contract ids in cross-contract references are swapped.

A rehearsal-only `forge-contracts/deployments/testnet.json`, never committed, pointed the local builds at the scratch set. It held the scratch set's ids and group plus testnet's DAPI list and chain id.

**Precondition (mainnet has it already).** forge-user was registered into the scratch group so that the record has mainnet's shape: four contracts, a group and forge-user, but no org.

```
node forge-contracts/scripts/deploy-user.mjs --network testnet --identity …/SCRATCH_DEPLOYER.identity.json
forge-user EhG9sUY2kTwAzQusKTWRTerKeZHCtfdYLczTz84fq92e, nonce 9, 2240 B, 20,194,804,450 credits (0.2019 tDASH)
```

## Steps

| # | Step | Command | Result |
|---|---|---|---|
| 1 | Before: record without `org` | dg built from the branch: `dg org list` | `error: Organizations are not available on testnet yet. [E205]`: PASS |
| 2 | Dry run | `node forge-contracts/scripts/deploy-org.mjs --network testnet --identity …/SCRATCH_DEPLOYER.identity.json --dry-run` | `forge-org: id GE83PfonUhL6H4q7hBNABEnkrJvwLPcbutWFG4gfBzeH, nonce 10, group 9P6sbYpX…, 2455 B`; the record was byte-identical afterwards: PASS |
| 3 | Register | the same without `--dry-run` | `registered`: forge-org **`GE83PfonUhL6H4q7hBNABEnkrJvwLPcbutWFG4gfBzeH`**, nonce 10, **24,220,887,060 credits (0.2422 tDASH)**. Testnet's own forge-org cost 24,220,725,020 on 2026-11-28. PASS |
| 4 | Verify | `node forge-contracts/scripts/verify-group-contract.mjs --network testnet` | version 1, owner = deployer, group owner = deployer, admins `[]`, member: yes, types `org, orgMember, orgMessage, orgShare`. Schemas sha256: chain `4a2b4840d81706fd0dd44fa2770e58670a6d67153c529699a0d94b1f188757bc` = `contracts/org/forge-org.json`. PASS |
| 5 | Switch | the record now holds `org` (the 12-line diff below); dg and web rebuilt from it | — |
| 6 | Sign in two fresh members | `dg auth login <file>`, then `dg storage sync add-key --master <file>` (sync on, the mainnet default path) | A `9zkuwnNA4wQ4ZSXL5tRVZKorC5ZGoAJPd6n3wdYvb8op` and B `6Upk9z9r6HmRWfmRYhXTrhDDN6PCQcYC3WgeHU2ASh6e`, both minted fresh with 0.4 tDASH each (`tools/mint-identity`, fund-from-key): PASS |
| 7 | 1-of-1 organization | A: `dg org create "Reh Orgs 1204" --amount 0.05`; the deposit came from the faucet to the address dg printed (QR + address) | Asset lock `acab8a7b…5fd0`. `Created Reh Orgs 1204 (1 of 1): BEypoxVobMX8ircojmCXuHgZadKpDjkxseyVxo5PuShq`: PASS |
| 8 | Repository | A: `dg repo create reh-orgs-1204 --owner "Reh Orgs 1204"` | Repo, the organization's Maintain grant and config, signed at once: "You maintain it, so you push with your own identity": PASS |
| 9 | Push | A: `git push origin main` | `main → 0a855c6`, ≈0.0078 tDASH: PASS |
| 10 | Grow to 2 of 2 | A: `dg org add "Reh Orgs 1204" 6Upk9z9r… --threshold 2`; B: `dg org join BEypoxVo…` | Both: `Reh Orgs 1204 is now 2 of 2.` `dg org show` (B): 2 of 2, both signers. PASS |
| 11 | Push after growing | A: `git push` | `0a855c6..9e46ced`, ≈0.0064 tDASH: PASS |
| 12 | A 2-of-2 request | A: `dg repo create reh-two --owner "Reh Orgs 1204"` (1 of 2 collected); B: `dg org requests`, `dg org sign a46ace899b13f63d-963c7b1ce04e22e4` | "That was the last signature: Create Reh Orgs 1204/reh-two is on Platform". `dg repo list --owner BEypoxVo…` lists both repos. PASS |
| 13 | Web, switch on (localhost, signed out) | walk of `/`, `/org/`, `/org/?id=BEypoxVo…`, the repository, `/u/?id=BEypoxVo…` | `/org/` hub (Sign in). The org page reads "Reh Orgs 1204 · Organization · 1 of 1", then "· 2 of 2" after step 10. The repository has the owner chip. No console errors. PASS |
| 14 | Rollback: remove `org`, rebuild | the record equals step 1's byte for byte | — |
| 15 | Rollback, web | the same walk, plus `reh-two` | `/org/` and the org page show "Organizations are not available on testnet yet." Both repositories and the profile load, with no chip and no errors. PASS |
| 16 | Rollback, dg | `dg org list/show/requests`, `dg repo create … --owner` | E205 each. `dg repo list --owner`, `dg auth status`, A's `git push` (`9e46ced..ac3cc33`, ≈0.0065 tDASH) and B's `git clone` all work. PASS |
| 17 | Group note (a dg that doesn't know the group's forge-org, like released v0.3.2 on mainnet after registration) | rollback dg: `dg auth login <file> --strict-group`; then without it; then the switch-on dg with `--strict-group` | Strict: `E204 refusing to bind a key to the forge contract group … holds members this dg does not know (GE83Pfon…)`. Default: `note: a newer Forge contract revision present in the forge group, added by the Forge deployer: GE83Pfon…; this dg doesn't use it yet`, then signed in. Switch-on dg with strict: signed in, no note. PASS |

The switch (step 5), as `diff` of the record:

```
>     "org": {
>         "contractId": "GE83PfonUhL6H4q7hBNABEnkrJvwLPcbutWFG4gfBzeH",
>         "ownerId": "CCFcNqhKo9H3Jo9TRdeBBhD1mpfehWmTYd6a4hpfqdeX",
>         "identityNonce": "10",
>         "contractGroupId": "9P6sbYpXKLsCGYCnQn1EifqXJtE9aeYeQq4mtUx18cHP",
>         "sizeBytes": 2455,
>         "status": "registered",
>         "reservedAt": "2026-12-04T02:50:44.851Z",
>         "sourceFile": "forge-contracts/contracts/org/forge-org.json",
>         "deployedAt": "2026-12-04T02:50:48.859Z",
>         "costCredits": "24220887060"
>     }
```

## Costs (Platform Explorer balances after the run)

| Who | Spent |
|---|---|
| Deployer: forge-user + forge-org | 44,415,691,510 credits: 0.2019 + **0.2422** tDASH |
| Organization `BEypoxVo…` (from its 0.05 deposit): identity create, two repositories, the key change | 0.00615 tDASH (balance 0.04385) |
| Member A: sign-in, sync on, creation and key-change messages, 3 pushes (≈0.0207) | 0.0397 tDASH |
| Member B: three sign-ins (including step 17), sync on, join and sign messages | 0.0120 tDASH |

## Mainnet compat (read-only)

- **Simulated switch.** A local `mainnet.json` got an `org` record with the id `deploy-org.mjs` would give now: `D9bBx9u6cCE7fgNuFaLWG44iMc2bzD67rAfGcy54fucM`, deployer nonce 10 (read-only nonce read; the deployer balance is 0.4812 DASH). The id is marked as simulated and was not registered or committed.
- **Tests with it.**
  - web `vitest run`: 10,995 passed. Four failed:
    - `group-trust.test.ts` "reads no forge-org on mainnet" was a hard-coded assumption, now rewritten to build both states;
    - the docs catalog, which lacked this runbook at the time;
    - two `xdiff.parity` histogram tests, which fail the same way on master with this box's git 2.53.
  - `cargo test --no-fail-fast -p forge-core -p dg -p git-remote-dash`: everything passed (forge-core 1,390; dg 653 plus the integration tests).
- **dg, v0.3.2 release (sha256-verified archive) vs this branch's dg with the switch on, both signed out on mainnet.** `repo list --owner CL4UTHLA…`, `repo view …/dash-forge`, `repo activity`, `issue list`, `pr list`, `release list`, `collab list`, `search repos`, `auth status`, `doctor`, and `git clone dash://CL4UTHLA…/dash-forge` gave identical output. The clone came out at `79d2efb18` with 4,672 commits for both. The one difference is `dg org list`: v0.3.2 gives E205, the branch says "No organizations yet."
- **Web.** The mainnet build with the switch on (localhost) was walked against the live forge.dashhq.org (the switch off), signed out: landing, the dash-forge repository, its issues and settings, the forg3.dash profile, Settings → Storage, Explore, and the sign-in sheet ("Sign in to Dash Forge … Use my Dash wallet …"). The same pages rendered with the same headings. The live site's only console errors are Cloudflare's analytics beacon (CORS), and the local build showed none. `/org/` is the only difference: the hub (Sign in) instead of "not available".
- **Signed in.** We hold no mainnet Forge identity, so the signed-in mainnet check was not run.

The raw run logs were not committed; the commands and outputs above are copied from them.
