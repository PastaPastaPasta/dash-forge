# Organizations on mainnet: runbook

**For Pasta, when you say go.** Organizations are built, tested and live on testnet. On mainnet they are off for one reason only: `forge-contracts/deployments/mainnet.json` has no `org` record. The web app and `dg` turn organizations on wherever their bundled deployment record holds a registered forge-org in Forge's group (`ForgeIds.org`, `ForgeIds::org`; [design §7](../design/organizations.md#7-gating)). Nothing else gates them.

So turning them on is two things:

1. **Register forge-org on mainnet.** This is permanent and costs about **0.2422 DASH**. You do it with the Forge deployer key.
2. **Commit the record it writes.** That is one file. The web app gets it on the next Pages deploy. `dg` gets it in the next release.

Every step below was rehearsed on testnet on 2026-12-04, against a byte-for-byte copy of the mainnet contract set ([§8](#8-testnet-rehearsal)).

1. [Before the go](#1-before-the-go)
2. [Register (Pasta)](#2-register-pasta)
3. [Verify the registration](#3-verify-the-registration)
4. [The switch: one record](#4-the-switch-one-record)
5. [Deploy](#5-deploy)
6. [Smoke test on mainnet](#6-smoke-test-on-mainnet)
7. [Rollback](#7-rollback)
8. [Testnet rehearsal](#8-testnet-rehearsal)
9. [What current mainnet users see](#9-what-current-mainnet-users-see)

## 1. Before the go

| Item | State (2026-12-04) | How to check |
|---|---|---|
| forge-user on mainnet (synced settings: organizations keep their organization key in the `org` slot) | Registered: `hxrzsQRUwprcekNur1N9ygc1zLX8jAuBaRTvnq3HmgK`, group `H5gXhGVa…`, proved read PASS | `node forge-contracts/scripts/verify-group-contract.mjs --network mainnet --record user` |
| The gate | Follows the record (this runbook's PR). Mainnet without `org` behaves exactly as before. | `forge-web/lib/org/gate.ts`, `crates/forge-core/src/org/mod.rs` `enabled` |
| Mainnet protocol | 14 (fee version 3). Testnet is 15 (fee version 4). The two schedules charge the same for registering a contract and for storage. | `curl -s https://api.pe.dashhq.org/status` (`versions.protocol.drive.current`) |
| Deployer balance | `CL4UTHLAyjYDvWNSgzmY7cXiBBba6fDt4BarAqt2XT3y` holds 48,121,596,188 credits (**0.4812 DASH**). That covers the registration, so no top-up is needed. | Platform Explorer, or the dry run in step R2 |
| Expected id | `D9bBx9u6cCE7fgNuFaLWG44iMc2bzD67rAfGcy54fucM` at deployer nonce 10. This holds only if the deployer signs nothing else first. The dry run prints the real one. | [step R2](#2-register-pasta) |
| Funding a new organization | Mainnet has no faucet. The web app shows the deposit address with a QR code, Copy, and "Open in a Dash wallet" with the amount filled in. `dg org create` prints the amount with its fiat value, a QR code and the address. The minimum is 0.02 DASH and 0.05 is suggested; the deposit becomes the organization's credits. | `components/org/grow.tsx` `OrgFunding`, `crates/dg/src/org/grow.rs` `show_deposit` |
| multisig.dashhq.org on mainnet | Serves `?network=mainnet` with writes on, behind its own "Mainnet, real DASH" confirmations. Organizations made in Forge don't need it. Only groups made there, and the `#org=NofM` profile link format (`https://multisig.dashhq.org/?network=mainnet#org=1of1`), refer to it. | `curl -s 'https://multisig.dashhq.org/?network=mainnet'` |
| CSP | No change needed on forge.dashhq.org. Organization reads and writes go to Platform (DAPI). The browser also reads the relay at multisig.dashhq.org, but only when someone connects a group made there (`lib/org/service.ts`, `pullRoom`). `connect-src https: wss:` allows both. A self-hosted mainnet site with a stricter CSP header must allow the relay origin once organizations are on ([hosting §5](../hosting.md)). | `forge-web/app/layout.tsx` |

## 2. Register (Pasta)

Run these on your Mac, in a checkout of `master` at or after this runbook's PR, with the deployer identity file. If you removed it after the launch (P7 of the [mainnet runbook](mainnet-runbook.md)), restore it from escrow to `~/forge-secrets/mainnet/deployer/FORGE_MAINNET_DEPLOYER.identity.json` first. Don't send the file to an agent. Nothing an agent needs from this step is secret.

The script signs with the deployer's CRITICAL authentication key, the same key forge-user used. It registers forge-org into the existing Forge group `H5gXhGVabbSdDdZMesVXevfbvNU8CgSCcHdhx6ekL2eJ`. It refuses to run unless the identity owns that group and the group has no admins.

**R1. Set up.** `(cd forge-contracts/sdk-v2 && npm ci)`

**R2. Dry run.** This writes nothing. It prints the id, nonce, group and size.

```
node forge-contracts/scripts/deploy-org.mjs --network mainnet \
  --identity ~/forge-secrets/mainnet/deployer/FORGE_MAINNET_DEPLOYER.identity.json \
  --i-have-owner-approval-for-orgs --dry-run
```

Expect: `forge-org: id <id>, nonce 10, group H5gXhGVabbSdDdZMesVXevfbvNU8CgSCcHdhx6ekL2eJ, 2455 B`. Afterwards `git status` shows no change.

**R3. Register.** Run the same command without `--dry-run`. It takes about 10 seconds. It writes a `broadcasting` reservation into `forge-contracts/deployments/mainnet.json`, broadcasts and waits. It then re-reads the contract and rewrites the record as `status: registered`, with `costCredits` taken from the deployer's balance before and after.

- **If it stops part way**, run the same command again. A recorded reservation keeps its nonce, so a rerun either confirms the contract that landed or registers it with the same id. It never registers twice. One case stops instead: if the reserved nonce is already used but the contract can't be read yet, it says "check it before registering again". Wait a minute and run step 3's check with `--contract <id>`; once that passes, rerun R3 to confirm the record.
- **If it says `mainnet.json.lock` exists**, make sure no other run is going, then delete the lock (a killed run leaves it).

**R4. Hand over.** Push the one-file change to a branch (for example `chore/mainnet-forge-org`), or send `forge-contracts/deployments/mainnet.json` to the agent. It holds no secrets.

## 3. Verify the registration

Anyone can run this from a checkout with the new record. It is read-only, proof-verified and needs no key:

```
node forge-contracts/scripts/verify-group-contract.mjs --network mainnet
```

It must end with `PASS`, having checked that:

- the record's `org` entry says `registered`, is in mainnet's group and is owned by the deployer (what the clients require);

- the contract exists at version 1 and is owned by the deployer `CL4UTHLA…`;
- the group `H5gXhGVa…` is owned by the deployer and has no admins;
- forge-org is a whole-contract member of that group;
- the on-chain config and document schemas equal `forge-contracts/contracts/org/forge-org.json`. The schemas' sha256 is `4a2b4840d81706fd0dd44fa2770e58670a6d67153c529699a0d94b1f188757bc`, the same as testnet's live forge-org and the rehearsal's.

To check an id before it is in the record, pass `--contract <id>`. That skips the record checks.

## 4. The switch: one record

The whole change is the top-level `org` record that R3 appends to `forge-contracts/deployments/mainnet.json`, with real values in place of the placeholders:

```json
  "org": {
    "contractId": "<id>",
    "ownerId": "CL4UTHLAyjYDvWNSgzmY7cXiBBba6fDt4BarAqt2XT3y",
    "identityNonce": "10",
    "contractGroupId": "H5gXhGVabbSdDdZMesVXevfbvNU8CgSCcHdhx6ekL2eJ",
    "sizeBytes": 2455,
    "status": "registered",
    "reservedAt": "…",
    "sourceFile": "forge-contracts/contracts/org/forge-org.json",
    "deployedAt": "…",
    "costCredits": "…"
  }
```

The clients read it only when `status` is `registered` and `contractGroupId` is mainnet's group (`forgeV2Ids` in `forge-web/lib/deployments.ts`, `parse_deployment` in `crates/forge-core/src/network.rs`). A `broadcasting` record, or one in another group, keeps organizations off.

The tests don't depend on which state is committed. `org-mainnet.test.tsx` (off) and `org-mainnet-on.test.tsx` (on) build both states from the committed record. So do `requests.test.ts`, `group-trust.test.ts` and `mainnet_orgs_switch_on_the_forge_org_record_alone` (forge-core). `crates/dg/tests/org_gate.rs` checks whichever state is committed. The rehearsal ran the full web, forge-core, dg and git-remote-dash suites with an `org` record added to `mainnet.json`, and all of them passed ([§8](#8-testnet-rehearsal)).

The same PR may also update the copy that says "testnet today" (copy only, no code):

- `docs/guides/organizations.md` (the gate paragraph);
- `docs/guides/collaborating.md` (Organizations) and `docs/guides/moving-from-github.md` (the organizations row);
- `docs/design/organizations.md` (the status line);
- `docs/hosting.md` (§5, the relay and CSP);
- `docs/errors.md` (E205);
- `docs/contracts/forge-v2.md` (the forge-org row and paragraph);
- `docs/deploying-to-a-network.md` (status);
- `docs/FAQ.md` ("organizations are on testnet only");
- `CHANGELOG.md`;
- an evidence note in `forge-contracts/evidence/mainnet/` (the R2/R3 output and the step 3 output).

## 5. Deploy

- **Web.** Merging to `master` deploys forge.dashhq.org (`pages.yml`) and the testnet site (`pages-testnet.yml`). The testnet site is unchanged, because its record doesn't change. Wait until `https://forge.dashhq.org/forge-manifest.json` shows the merge commit. Then **Organizations** shows in the header menu for signed-in users, and `/org/` shows the hub. A tab opened earlier keeps the old bundle until it reloads, and shows "not available" until then.
- **dg.** Contract ids are compiled into `dg` (`crates/forge-core/build.rs` embeds the deployment files). The **first release tagged after the record commit** turns on `dg org …` and `--owner` routing on mainnet. Released v0.3.2 keeps refusing with E205 ("Organizations are not available on mainnet yet.") and keeps working for everything else ([§9](#9-what-current-mainnet-users-see)). Release as usual: `release.yml` on the tag, with two `release` environment approvals.

## 6. Smoke test on mainnet

Use your own mainnet identity, signed in on forge.dashhq.org with sync on, and `dg` from the release (or built from the merge commit). Real DASH:

| # | Step | Expect | Cost |
|---|---|---|---|
| S1 | `/org/` → New organization → name it (for example "Forge smoke 1 of 1") → Create | Steps list; the funding step shows the QR code, Copy, "Open in a Dash wallet" (amount filled in), and "at least 0.02 DASH (≈ fiat); 0.05 DASH is suggested" | none |
| S2 | Send 0.05 DASH from your wallet to the QR | "Created … (1 of 1)" and the organization page | the 0.05 DASH becomes the organization's credits. Its identity create costs about 0.00125 DASH of that. Your own writes (orgMember, orgShare, ceremony messages) cost about 0.0053 DASH. |
| S3 | New repository with the organization as owner | Done at once (1 of 1). You get Maintain and push with your own identity. | about 0.002 DASH from the organization's credits |
| S4 | `dg org list` / `dg org show "<name>"` with the release `dg` | `<name> (1 of 1)`, one signer (you) | reads |
| S5 | A visitor (private window) opens `/org/?id=<org id>` and the repository | The organization's name, "Organization · 1 of 1", and the owner chip on the repository | reads |

Total spend: the 0.2422 DASH registration, the 0.05 DASH deposit (most of which stays as the organization's credits) and about 0.006 DASH of your own writes. Growing to 2 of 2 needs a second person's identity; it was rehearsed on testnet ([§8](#8-testnet-rehearsal)).

## 7. Rollback

**Undo:** revert the record change on `master` (one file). The next Pages deploy closes every organization page, menu entry, badge and read on forge.dashhq.org. The rehearsal showed that nothing else changes ([§8](#8-testnet-rehearsal), R-off). For `dg`, a release made after the revert closes the commands. **A dg release made while the record was in keeps organizations on until people upgrade.** So if a rollback is likely, hold the dg release until the web has run for a while.

**What stays (Platform keeps everything):**

- **The registration.** forge-org stays in Forge's group for good. Groups can't drop members, and Forge's contracts aren't deletable. A dg build that doesn't know it prints a one-line note when it binds a key, and `--strict-group` refuses ([§9](#9-what-current-mainnet-users-see)).
- **Documents.** Every `orgMember`, `orgShare`, `org` roster and `orgMessage` written stays (no forge-org type is deletable). With the gate closed, no client reads them.
- **Organizations.** An organization is an ordinary Platform identity, so it keeps its credits and its repositories.
  - Its repositories stay readable and clonable. Members who hold Maintain keep pushing and managing with their own identities, as any maintainer does.
  - Only actions that need the organization's own signature (a new repository, access changes as the owner, profile edits) wait until organizations are back on.
  - Turning them back on means re-adding the same record. Nothing is registered again.

## 8. Testnet rehearsal

The rehearsal ran on 2026-12-04 from this PR's branch. The full log is in [`forge-contracts/evidence/testnet/orgs-mainnet-rehearsal-2026-12-04.md`](../../forge-contracts/evidence/testnet/orgs-mainnet-rehearsal-2026-12-04.md).

It used the 2026-11-24 scratch set: deployer `CCFcNqhK…`, group `9P6sbYpX…`. Its four contracts' document schemas equal mainnet's byte for byte once the contract ids are swapped. A rehearsal-only `testnet.json` pointed the local builds at the scratch set, which stood in for mainnet; master's testnet record was never touched.

forge-user was registered into the scratch group first, so the record had mainnet's shape: four contracts, a group and forge-user. forge-org was then registered with the same `deploy-org.mjs`.

| Step | Result |
|---|---|
| Before: record without `org` (mainnet's shape) | dg: E205 "Organizations are not available on testnet yet." PASS |
| R2 dry run | Printed the id, nonce 10, group and 2455 B. The record was unchanged. PASS |
| R3 register | forge-org `GE83PfonUhL6H4q7hBNABEnkrJvwLPcbutWFG4gfBzeH`, 24,220,887,060 credits (**0.2422 tDASH**). PASS |
| §3 verify | PASS, schemas sha256 `4a2b4840…57bc` |
| §4 switch (record + local builds) | dg and the web (localhost) turned on. PASS |
| 1-of-1 org, repository, push | "Reh Orgs 1204" `BEypoxVobMX8ircojmCXuHgZadKpDjkxseyVxo5PuShq`; repo `reh-orgs-1204`; push ≈0.0078 tDASH. PASS |
| Grow to 2 of 2, then a 2-of-2 request | Grown to 2 of 2. `dg org sign` on the second member finished `reh-two`. PASS |
| Web (switch on, signed out) | `/org/` hub; org page "Organization · 2 of 2"; owner chip on the repository; no console errors. PASS |
| Rollback (record removed, rebuilt) | Web: `/org/` and the org page say "not available"; repository and profile pages load, with no chip. dg: org commands give E205; repo list, clone, auth status and the creator's push work. PASS |
| Group note (a dg without `org`, group with forge-org) | Default: note only. `--strict-group`: refused. The dg that knows `org`: neither. PASS |
| Full test suites with an `org` record added to `mainnet.json` | web 10,995 passed (2 failures: local-git-only xdiff parity, which fails the same way on master here, plus the docs link to this page, which this PR adds); forge-core 1,390, dg 653 + integration and git-remote-dash all passed. PASS |

## 9. What current mainnet users see

- **Web.** Nothing they use changes. The organization code runs only behind the gate. It reads only forge-org documents (and, for an owner chip, the owner's identity keys and profile), and it writes only forge-org documents and an organization's own identity and repositories. The four Forge contracts and forge-user keep their bytes, and so do the documents in them. The rehearsal compared a mainnet build with the switch on (a simulated `org` record) against the live site, signed out and read-only. Landing, a repository, its issues and settings, a profile, Settings → Storage, Explore and the sign-in sheet rendered the same with no new errors. Only `/org/` differed: the hub instead of "not available".
- **dg v0.3.2 (released).** It never reads forge-org, and its compiled mainnet record has no `org`, so `dg org …` keeps refusing with E205. Repo list, view, activity, issue, PR, release and collaborator lists, search, auth status, doctor and `git clone` gave the same output with v0.3.2 and with this branch's dg built with the switch on (the clone came out at `79d2efb18`, 4,672 commits, in both). After forge-org is registered, v0.3.2 behaves as the rehearsal's "dg without `org`" did:
  - when it binds a key (`dg auth login`, `dg auth new`, `dg auth keys add`), it prints one line: `note: a newer Forge contract revision present in the forge group, added by the Forge deployer: <forge-org id>; this dg doesn't use it yet`;
  - with `--strict-group` or `DASH_FORGE_STRICT_GROUP=1` it refuses to bind (E204, "update dg, or drop --strict-group").

  Reads, clones, pushes and every other write are unaffected. The web app's group check (`lib/auth/group-trust.ts`) accepts a member the pinned deployer owns in the same way.
- **A dg with the switch on (the next release).** Its only new behavior is behind the gate:
  - `dg org …` works;
  - `--owner` routing checks the repository owner's kind before an owner action (`owning_org`, `org_owner_refusal`), so an organization's repository gets a request instead of a personal write;
  - `dg auth status` counts waiting requests once an organization is connected or the signed-in identity is a member.
