# Organizations

An organization is a repository owner held by several people: any *N* of its *M* members sign together, and no one holds the whole key. You can make one in Forge and grow it there, or connect a group made in [multisig.dashhq.org](https://multisig.dashhq.org). How it works, and why, is in the [organizations design](../design/organizations.md).

Organizations are off on mainnet and work on any other network where Forge's organization contract (forge-org) is registered, which today is testnet only; elsewhere `dg org …` stops with [E702](../errors.md#e702) and the web app says the contract isn't on this network yet. On mainnet the pages, menu entry and badge are absent, and `dg org …` and `dg repo create --owner` stop with "Organizations are not available on mainnet yet." ([E205](../errors.md#e205)). A team on mainnet can share an [organization identity](collaborating.md#organizations) instead.

## Make an organization in Forge

Open **Organizations** in Forge (the account menu, or `/org`). Under **New organization**, give it a name and press **Create**. On testnet the funding is one click to the faucet. Forge makes the organization with you as its only signer (1 of 1), and the page lists each step as it runs. With dg: `dg org create <name>`.

Your organization key is a phrase Forge makes for you and keeps in your [synced settings](identity-and-keys.md#settings-that-follow-your-identity), so every device with your sync key has it and nobody types it. Making or joining an organization therefore needs settings sync: if your identity doesn't sync yet, the first step is **Turn on sync**; if it does but this device lacks the key, **Add the sync key** (both are `dg storage sync add-key`). To keep a copy, open "Back up your organization key" on the organization page, or run `dg org key backup`; with it, multisig.dashhq.org recovers your shares.

While it is 1 of 1, the organization's owner actions are signed and sent at once, with no request. A repository you create for it also gives you Maintain access, so you push with your own identity.

### Add members and change the threshold

On the organization page, **Add a member** takes a Forge name or identity id and how many signatures are needed afterwards (by default, as now), then **Invite** shows a link to send. The new member opens it and presses **Join**. The pages then make new keys among the new set of members (a key ceremony) and sign by themselves: keep the page open until the steps read done; closing it pauses, and reopening continues.

With dg:

```sh
dg org add acme bob --threshold 2        # invite bob; afterwards 2 must sign
dg org join <org id>                     # bob, on his computer
dg org threshold acme 2                  # change only how many must sign
dg org continue acme                     # pick up a change that stopped
```

Each change replaces the organization identity's keys in one identity update that the current members sign. The identity, its repositories, their maintainers and writers and everything in them stay the same. An organization has at most 16 signers.

## Connect a group made in multisig.dashhq.org

1. In multisig.dashhq.org, start a group and invite the other members.
2. Make the keys together (the key ceremony) and choose how many must sign.
3. Fund and create the organization's identity there.

Then open **Organizations** in Forge (the account menu, or `/org`), open **Already have a multisig group?**, paste the group's invite link or its group id, and press **Continue**. Forge reads the group's messages from the relay, checks the key ceremony, and checks that an identity on this network uses the group's signing key. It then asks which member you are and saves the organization in this browser. Only public values are saved: the group id, the relay, the organization's identity, its members' names and public keys.

## Ask for a change

These are owner actions, so the organization signs them:

- **New repository**: choose the organization as the owner on the New repository page. One request creates the repository, makes the organization its maintainer, and writes its first settings.
- **Members**: add a member, change a role or remove one under the repository's Settings → Members. A member still accepts the invitation first, as for any repository.
- **Description and topics**: edit them under Settings → General.

For a group connected from multisig.dashhq.org, each of these asks for your organization recovery phrase once per tab, signs the request with your share, and opens the request with a link to send to your co-signers. The phrase stays in the tab's memory; closing the tab or signing out forgets it. A phrase that does not belong to a member of the organization is refused. An organization made in Forge uses the organization key in your synced settings and asks for nothing; at 1 of 1 the change is signed and sent at once.

Maintainers and writers of an organization's repository push, merge and change settings with their own identities, as in any repository. A maintainer who is not a member of the organization sees that its members manage access.

## Sign

The header shows how many requests wait for your signature, and the Notifications page lists them under **Needs your signature**. Each request reads as a sentence that Forge builds from the transition it would sign, never from the text its creator typed. Forge refuses to sign a request that writes as another owner, to a contract that is not one of this network's Forge contracts, with a nonce already used, or an action it does not recognise.

**Sign** adds your share. The signature that completes the threshold also combines the shares, broadcasts the transitions in order, and confirms each with a proved read; the request then reads **Done**. **Decline** records that you declined; it does not block the others unless so many members decline that the rest can no longer reach the threshold, and then the request reads **Declined** and its nonces are free for new requests. A request overtaken by another change of the organization reads as expired.

## From the command line (dg)

### Owner commands

Owner actions need *N* of *M* signatures. In dg these are:

- `dg repo create <name> --owner <org>`: the repository, the organization's own Maintain access and the first settings, as one request. `--storage <profiles>` makes those settings say where the repository's files are read from, as for a repository of your own, and signers see the addresses; without it, Platform;
- `dg collab add` and `dg collab remove` on a repository the organization owns;
- `dg ci runner add` and `dg ci runner revoke` on a repository the organization owns;
- `dg profile set --owner <org> …`: the organization's profile (the same fields and limits as yours);
- `dg org publish <org>`: publish the organization on Platform (below).

### Connect the organization

You need the organization's group id (or its invite link), your multisig recovery phrase, and your own Forge identity on the network (`dg auth login`): requests, signatures and declines are documents your identity writes on Platform.

```sh
dg org connect t_0123456789abcdef
```

dg reads the key ceremony from the group's relay (`--relay`, default `https://multisig.dashhq.org`), checks it, and finds the organization's identity on the network. It then links your Forge identity to your member key on Platform and stores your share of the signing key there, sealed so that only your recovery phrase opens it. From then on dg needs only the phrase and Platform. It remembers the organization in `orgs.json` next to dg's `config.toml` (the identity id, the group id, the relay, your public key, the name, the threshold and the members) and keeps the ceremony's public messages in `org-ceremonies/`. Organizations your memberships name that gave no record (connect again, not readable, group elsewhere) are noted in `org-misses.json` so routine commands don't look them up each time. Nothing secret is stored on this computer. After upgrading from a dg that kept requests on the relay, connect each organization once more.

Your organization key (the words Forge shows under **Back up your organization key**, or your multisig.dashhq.org recovery phrase) is read from `--phrase-file <file>`, else `DG_ORG_PHRASE`, else a hidden prompt. A passphrase comes from `--passphrase-file`, `DG_ORG_PASSPHRASE`, or the prompt. dg never writes either to disk.

`dg org list` shows the organizations connected on this computer. On another computer, signing in with the same Forge identity is enough: `dg org list`, `dg org requests` and `dg auth status` find your organizations on Platform (signing still asks for the phrase). An organization whose current key no longer includes yours is listed with "connect again"; an organization that gave no record is looked up again after an hour (a failed read after five minutes), or now with `dg org list --refresh`. Before an organization publishes its roster, a fresh computer finds it through the default relay only: for a group on another relay, run `dg org connect <group id> --relay <url>` once. With a passphrase-protected `--identity` file, reads can't tell whose it is, so they show only organizations connected on this computer; commands that sign (`dg org sign`, `dg ci runner add`, `dg collab add`, …) open the key and find them.

### Make a request

```sh
dg repo create widgets --owner acme
```

This makes a request, signs it with your share, and prints what to send the other members:

```
Request 3f2a9c1e0b7d4a55-e40009bfc871bc5c: Create acme/widgets
1 of 2 collected. Send this to your co-signers:
  dg org sign 3f2a9c1e0b7d4a55-e40009bfc871bc5c
  or on the web: https://testnet-forge.dashhq.org/org/?id=<organization id>&request=3f2a9c1e0b7d4a55-e40009bfc871bc5c
```

A request id names the member who made it. The first part alone also works while no one else used it. Each message is a small Platform write by your identity; the organization pays only for its own writes when a request finishes ([what each command costs](#what-dg-org-commands-cost)).

An organization's repositories are public for now. A member added with `dg collab add` must accept first (`dg collab accept`), as on any repository. A repository with members-only content refuses member changes by an organization for now.

### Review and sign

```sh
dg org requests        # open requests, and which wait for you
dg org show 3f2a9c1e   # what it writes, who signed, who declined
dg org sign 3f2a9c1e
```

Before signing, dg decodes the request's transitions itself and checks them: the organization is the owner and its group key signs, there is one document write per transition, the write goes to this network's Forge contracts, the bytes to sign are the transition's, the nonce is unused, and the kind of write is one Forge makes for an owner. It refuses to sign anything else.

A request Forge won't sign reads "Forge won't sign this: <reasons>." and stops with [E613](../errors.md#e613). Nothing is wrong on your side: `dg org dismiss <request>` hides it on this computer, for free.

The signature that completes a request also puts it on Platform. If that stops part way, any member runs `dg org finish <request>`. A request is done once its writes are on Platform; a member's report that it broadcast is not enough. `dg org decline <request> --reason "…"` declines a request you disagree with; it stays open for the others until so many members decline that it can no longer reach the threshold, and then it reads "Declined: too many members declined it to reach N of M."

### Publish the organization

```sh
dg org publish acme
```

This makes one request with up to two writes, each left out when it is already there (and nothing at all when both are): the organization's roster (its members, threshold and signing key, from the key ceremony) and the "N of M" link in its profile, so every visitor sees it as an organization (Forge shows, for example, "Organization · 2 of 3 signers needed"). Its other profile fields are kept. Before signing, each member's dg checks that the roster is exactly the organization's key ceremony and that the link names its real N of M. Once it is published, members sign from their phrase and Platform alone, on any computer. After the organization re-runs its key ceremony in multisig.dashhq.org, publish it again.

### Requests made before the move to Platform

Requests made with an older dg or Forge live on the relay and are not shown. Each member who took part runs, once:

```sh
dg org migrate acme
```

It copies only your own messages in the relay's open requests (your requests, signatures, declines and broadcast records), so nobody can drop or re-time another member's. Requests nobody copies stay on the relay. multisig.dashhq.org checks each write of a request on its own, and signs, sends or declines only the writes that pass its review. Of the requests Forge made there, only access removals pass whole. It refuses a new repository's maintainer and first settings, granting or changing access, and listing edits (Forge made those without `newRevision`, #787), so copy those with `dg org migrate`. Don't sign the parts it does accept from such a request, such as a new repository's own record, the removal half of a role change, or a listing edit's topic removals: that leaves the request half done.

`dg auth status` prints one line when requests wait for your signature (only when an organization is connected).

### What `dg org` commands cost

Before it writes, every `dg org` command that spends prints what it expects to spend, in DASH with the fiat equivalent, split by who pays: your identity for your own messages, the organization for its own writes, and for `dg org create` the deposit from your wallet. The figures come from testnet charges ([design §10.3](../design/organizations.md#103-writing)): a request's messages and the organization's writes are shown at what they are expected to charge, the same as Forge on the web shows them; the key ceremony's figures are upper bounds:

| Command | Your identity | The organization |
|---|---|---|
| `dg org create` | about 0.006 DASH (the key ceremony's messages), plus the deposit (`--amount`, default 0.05 DASH) from your wallet | about 0.0016 DASH from its deposit (its identity and first profile) |
| `dg org add`, `threshold`, `join`, `continue` | at most about 0.013 DASH for up to three signers, 0.013 more per three more (your part of the key ceremony and the key change) | about 0.0011 DASH for the key change, once |
| `dg org connect` | about 0.0013 DASH (your membership and sealed share; nothing when they are there) | none |
| A new request (`dg repo create --owner`, `dg collab add\|remove`, `dg ci runner add\|revoke`, `dg profile set --owner`, `dg org publish`) | about 0.0011 DASH per write it asks for (the proposal and your signature) | about 0.0004 to 0.0006 DASH per new document (a new repository about 0.00145 DASH for its three; the organization's first repository about 0.0003 more), much less for an edit, once enough members sign |
| The same commands on a 1-of-1 organization (signed and sent at once) | nothing, or about 0.00045 DASH for your consent to maintain a new repository | about 0.0004 to 0.0006 DASH per new document now (a new repository adds your Maintain access), much less for an edit |
| `dg org sign` | about 0.0005 DASH per part you sign, and a broadcast record per part when your signature completes it | its writes, when your signature completes the request |
| `dg org decline`, `dg org finish`, `dg org migrate` | about 0.0005 DASH per message (0.0007 for a copied proposal); `finish` asks nothing while a part still needs signatures | `finish`: its writes still to land |

A member's first write for an organization also writes its membership and sealed share (about 0.0013 DASH), and a first `dg org create` or `dg org join` keeps a new organization key in your synced settings, only after the cost is shown (and, on mainnet, confirmed). On mainnet each of these commands asks before it writes; `--yes` (`-y`) answers for scripts, and without it a script or `--json` run stops with [E802](../errors.md#e802) and writes nothing (`dg org` commands stop before they read anything). On testnet and devnets they print the cost and go on, as before, except where they already asked (a new request, a 1-of-1 action, joining a change, `dg org migrate`).
