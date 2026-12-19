# Pinner as bulk storage for Forge and dash.site: what it needs

Status: proposal, 2026-12-09. Nothing here is agreed with Pinner or built.

Owner request (2026-12-09): work with [Pinner](https://pinner.xyz) (IPFS pinning backed by
Sia, MIT-licensed, source under [github.com/LumeWeb](https://github.com/LumeWeb)) rather than
run a pinning service of our own. Two requirements are fixed:

1. **Sign in with Dash.** A Dash identity is the account, reached through `dashpay://connect`.
   No email, no password.
2. **Pay with Dash.** The user sends DASH from a Dash wallet and their storage is funded.

Everything else is flexible, as long as the result is good bulk storage for Forge, dash.site
and other Dash apps.

This page records what Pinner's code does today, the gaps against those two requirements, a
design for each, who would build what, and what is still unverified.

## Summary

| Need | Pinner today | Gap | Size |
|---|---|---|---|
| Sign in with a Dash identity | Wallet sign-in exists for Ethereum and Solana, as a plugin extension point that creates an account with no email | A `dash` key type, and a way for the server to read identity keys from Platform | Small. We can write both |
| Session for an app on another origin | Verify answers with a redirect and a cookie | A JSON token response | Very small |
| Pay with DASH | Crypto through ATLOS, which has no Dash | A top-up for a signed-in account that credits what arrives; DASH reaches it as USDC through a swap the client starts | Small on Pinner's side |
| A prepaid balance that pays for storage | A credit ledger exists; nothing spends it on storage, and nothing ends a plan when its period ends | Renewal from balance, period expiry, a grace period | Medium. The largest item |
| Anonymous reads from a browser | Reads need a login, and serve raw blocks only. `ipfs.pub/ipfs/<cid>` answers with a landing page | A public read path for pinned content with Range and CORS | Small to medium |
| Uploads that keep Forge's CID | 256 KiB chunks and 174 links per node, the same as Forge; CAR upload; tus; Pinning Service API | Confirm raw leaves give the same CID | Spike |
| A price that fits a small repository | Plans start at $5 a month for 250 GB | A lower entry point | Pinner's decision |

With these, a Forge user who has signed in with their wallet gets Pinner storage with no new
account, no API key to paste and no second sign-in, and pays by scanning a `dash:` QR.

## What Pinner has today

Read from source on 2026-12-09 (commits in [Evidence](#evidence)) and from the live service.

### Accounts and sign-in

- **Key-identity sign-in is a plugin extension point.** `core.KeyIdentityHandler`
  (`portal/core/key_identity.go`) has four methods: `NormalizeKey`, `ValidateMetadata`,
  `IssueChallenge` and `VerifyProof`. A plugin registers a handler for a key type through
  `PluginInfo.KeyIdentityHandlers`. The handlers that exist are `ethereum` (EIP-4361 text,
  EIP-191 signature) and `solana` (`portal/core/keyidentity/`).
- **Routes.** `POST /api/auth/key/challenge` takes `{key_type, key, metadata}` and returns
  `{message, nonce}`. `POST /api/auth/key/verify` takes `{key_type, key, message, signature}`.
- **First use creates the account.** When the key is not linked to an account, verify checks
  the proof, creates an account with the placeholder email `anon_<key>@local.invalid`, marks it
  verified and links the key (`registerAnonKeyIdentity` in
  `portal-plugin-dashboard/internal/api/api_keyidentity.go`). Uploads require a verified
  account (`VerifiedWrites` in `portal-plugin-ipfs`), and these accounts pass.
- **Sessions.** A login token is a JWT that lasts 24 hours, sent as a cookie or a bearer
  header. Verify answers with a `302` to `/api/auth/complete` unless the account has a second
  factor, so a `fetch` from another origin does not get the token in the body.
- **API keys.** A JWT with a fixed 30-day life and no scopes: the key acts as the whole
  account (`api_keys.go`).
- **Not there.** Organizations, teams, sub-accounts, delegated access. Roles are `admin` and
  `user`.

### Billing and quota

- **Gateways.** Stripe and ATLOS, both inside `portal-plugin-billing`
  (`internal/service/billing/billing.go` lists them by name). The `PaymentGateway` interface
  covers subscriptions, plan changes, pause and cancel, so a gateway that only takes top-ups
  would have to stub most of it.
- **ATLOS.** Non-custodial; funds go to the merchant's own wallet. Its site lists Bitcoin,
  Ethereum, Solana, BNB Chain, Tron, Base, Arbitrum, Polygon, Litecoin, Dogecoin and Monero.
  Dash is not listed. A payment is confirmed by a postback signed with HMAC-SHA256.
- **Credit ledger.** `billing_credits` holds signed entries in USD with two decimals; the
  balance is their sum. Users read it at `GET /api/account/billing/balance`.
- **One-off payments.** `POST /api/billing/credits/purchase` is an HTTP 402 (x402) flow for
  agents. It needs an EVM wallet and an EIP-3009 signature, takes stablecoins on EVM chains
  only, and creates an account keyed by that EVM address. The checkout page sells
  subscriptions only.
- **Nothing spends the balance on storage.** A subscription payment credits the amount paid
  and debits the period price in one step. No job renews a plan from a balance. No code
  compares a subscriber's period end with the clock, so a plan stays assigned until it is
  cancelled. Pinner's terms describe a 10-business-day window and a 30-day suspension; we did
  not find them in these repositories.
- **Quota.** A plan sets storage, upload and download limits. Over the limit, uploads are
  refused and downloads answer `429`. Downloads count against the uploader's quota.
- **Plans.** $5 a month for 250 GB, $10 for 1 TB, $50 for 5 TB, $100 for 10 TB
  ([pricing page](https://pinner.xyz/pricing/)).

### IPFS

- **Upload.** `POST /api/upload` (multipart, 100 MiB by default), tus at `/api/upload/tus`,
  CAR files with one root, and the Pinning Service API at `/pins`.
- **Import parameters.** 256 KiB chunks and 174 links per node
  (`portal-plugin-ipfs/internal/upload/common/components.go`). Forge derives its CIDs with the
  same two values, CID v1, SHA-256 and raw leaves (`crates/forge-core/src/backends/ipfs.rs`).
- **Reading, checked live.**
  - `https://ipfs.pinner.xyz/ipfs/<cid>` answers `401` without a login. With one it serves raw
    blocks; CAR responses are not implemented.
  - `https://ipfs.pub/ipfs/<cid>` answers `200` with the gateway's landing page for a CID that
    Pinner pins, with no CORS headers.
  - A website on its own domain is served with Range support (`pinner.xyz` answered `206`).
  - The node announces a browser-dialable address, `/dns/web.ipfs.pinner.xyz/tcp/443/wss`, and
    `https://ipfs.pinner.xyz/routing/v1/providers/<cid>` names it for a pinned CID, with CORS.
- **Moderation.** Pinner's terms name a DMCA agent, a three-notice repeat-infringer rule and
  hash scanning of public pins. The portal has a content-scanner interface. The abuse plugin
  is not in the production plugin list (`pinner.xyz-portal/portal-plugins.yaml`).

## Design

### 1. Sign in with Dash

A new plugin, `portal-plugin-dash`, registers a `dash` key type. It needs no change to the
portal core.

**Key.** The identity id, base58. Production accepts mainnet. A testnet deployment prefixes
the network, so an account never spans two networks.

**Challenge.** The client sends `{key_type: "dash", key: <identity id>, metadata: {network,
key_id}}`. The handler returns text it wrote, in the shape of the existing handlers:

```
account.pinner.xyz wants you to sign in with your Dash identity:
<identity id>

URI: https://account.pinner.xyz
Version: 1
Network: mainnet
Key ID: 7
Nonce: <16 random bytes, hex>
Issued At: 2026-12-09T20:00:00Z
Expiration Time: 2026-12-09T20:05:00Z
```

**Signature.** A 65-byte recoverable ECDSA secp256k1 signature, base64, over
`SHA-256(SHA-256("Dash Identity Sign-In v1\n" ‖ message))`. The domain line means the signed
bytes can never be a Platform state transition. A recoverable signature gives the server the
public key, which it needs because a wallet-granted key is `ECDSA_HASH160` and Platform stores
only its hash. This fits the existing `{message, signature}` request with no new field.

This is an off-chain convention, like Forge's [signed requests](service-auth.md). It is not a
Platform protocol feature, and no wallet signs it for the user: the app signs with the key the
wallet granted it.

**Verification.** The handler accepts the proof when:

- the message matches an unspent nonce and has not expired;
- key `Key ID` of the identity, read from Platform with proofs, is enabled, of purpose
  `AUTHENTICATION`, security level `HIGH` or `CRITICAL`, and type `ECDSA_SECP256K1` or
  `ECDSA_HASH160`;
- the recovered public key equals the key's data, or hashes to it.

**Reading Platform from Go.** Platform proofs are verified by Rust code, and there is no Go
verifier. So the handler calls a small local service, `dash-identity-verifier`, which we
build and maintain: a Rust binary and container image built on the code that already does this
for `forge-notify` (`services/forge-notify/src/auth.rs`). One call:
`POST /verify {network, identity, key_id, public_key}` returns whether that key qualifies and
which contract it is bound to. It holds no secrets and no state.

**Which keys may sign in.** A key that a wallet grants through App Connect is bound to the
app's contract or contract group. Two policies are possible:

| Policy | Effect |
|---|---|
| Any qualifying key signs in as the identity (proposed for v1) | One Pinner account per identity, shared by Forge, dash.site and any other app the user connected. An app the user connected can remove another app's pins |
| Pins are namespaced by the key's bound contract | An app's key manages only its own pins; the balance is shared; an unbound key manages everything. More work in the pin model |

**A JSON answer from verify.** An app on another origin cannot use the redirect and cookie.
Verify should answer `{token, new_account}` when the request sends `Accept: application/json`.

**What each client does.**

- **Forge web and dash.site.** The user has already signed in with their wallet, so the app
  holds a granted key. It asks for a challenge, signs it and gets a 24-hour token. The user
  sees nothing. When the token expires the app signs again, so it stores no Pinner credential.
- **`dg`, the GitHub Action, the runner.** The same exchange with the key they already hold
  (`DASH_FORGE_KEY`). CI needs no Pinner secret and no 30-day key to rotate.
- **Pinner's own dashboard.** A "Sign in with Dash" tile shows a `dashpay://connect` QR, a
  button and a copyable link. This needs Pinner to be an app on Platform: an identity with a
  DPNS name, and a small contract whose id is the App Connect `appId` (wallets show the
  owner's name on the approval sheet). The dashboard runs the request and polls Platform in
  the browser with the MIT `platform-auth` library that Yappr and Forge vendor, then signs the
  challenge as above. The granted key needs no spending budget. Later milestone.

### 2. Pay with Dash

**Proposed first step: the user pays DASH, Pinner receives USDC.**

1. The signed-in client asks Pinner for a top-up of a USD amount. Pinner creates an ATLOS
   invoice for that account and returns a USDC deposit address on a low-fee chain such as Base.
2. The client asks NEAR Intents (the 1Click API) for a quote from DASH to USDC, delivered to
   that address, and shows a `dash:<address>?amount=<n>` QR, a wallet button and a copyable
   link.
3. The user pays from any Dash wallet. The swap delivers USDC, ATLOS posts back, and Pinner
   credits the account.

Why this first: Pinner adds no Dash node, holds no DASH and takes no exchange risk.
dashpay/dash-bridge#44 uses the same API in the other direction.

Checked on 2026-12-09 with dry-run quotes:

| Swap | Pays | Receives | Estimate |
|---|---|---|---|
| DASH to exactly 1 USDC on Base | 0.03501985 DASH ($1.015) | 1.00 USDC | 129 s |
| DASH to exactly 5 USDC on Base | 0.17476262 DASH ($5.066) | 5.00 USDC | 129 s |
| 0.2 DASH to USDC on Base | 0.2 DASH ($5.798) | 5.780 USDC | 129 s |

So the swap costs about 1.3% at $5, including network fees. No live swap has been run yet.

Changes on Pinner's side:

- **A top-up for a signed-in account.** `POST /api/account/billing/topups {amount_usd}`
  returns the deposit address, asset, chain and expiry. The x402 flow already creates ATLOS
  invoices with per-asset addresses; this is that step for the logged-in user, without the
  EVM-wallet signature.
- **Credit what arrives.** A swap rarely lands on the exact cent. Today's x402 path credits
  nothing when the amount is off by more than $0.01. A top-up should credit the amount ATLOS
  reports.
- **Small amounts.** The ledger's `charge` type has a $1 minimum. Either keep $1 as the
  smallest top-up and say so, or lower it.

**Later, if volume justifies it: DASH paid straight to Pinner.** Two shapes, neither built or
verified:

- An address per account derived from an extended public key, with a watcher that credits on
  an InstantSend lock and posts to billing's webhook route the way ATLOS does. Pinner then
  holds DASH.
- A Platform credit transfer from the user's identity to Pinner's identity, so the payment
  itself proves who paid. It depends on wallets signing a transfer through `dashpay://sign`,
  which we have not checked in released wallets.

### 3. A balance that pays for storage

"Send DASH and it keeps working" needs the balance to be spent. Proposed:

- **Renew from balance.** At period end, if the balance covers the plan price, debit it and
  start the next period. This is the debit the ATLOS path already makes at payment time, moved
  to a scheduled job and made idempotent on (subscriber, period).
- **End a period that was not paid.** If the balance does not cover it, mark the account past
  due, keep reads working for a grace period, refuse new uploads, then unpin. Pinner's terms
  already describe 10 business days and 30 days.
- **Tell the app.** `GET /api/account/billing/balance` should also return the plan, the period
  end and the date the balance runs out, so Forge can show "paid until 12 March" and warn
  before it lapses.
- **An entry point that fits a repository.** A source repository is usually far smaller than
  the 250 GB the $5 plan includes. A small tier (for example $1 a month, or $10 a year
  prepaid) would let Forge offer backup for cents. The price is Pinner's call.

### 4. Reading

Forge and dash.site read in the visitor's browser, signed out. Every byte is checked against a
hash from Dash Platform, so a read source is never trusted. It only has to answer.

- **Works with no change, to confirm in the spike.** Forge's web app already reads IPFS packs
  as a libp2p peer over WebSockets (`forge-web/lib/storage/p2p`). Pinner's node announces a
  `wss` address and answers delegated routing with CORS. Adding both to
  `forge-contracts/config/storage-defaults.json` should make Pinner-pinned packs readable in
  the browser.
- **Needed for `git clone`, `dg` and the gateways.** These read whole files over HTTPS with
  `Range`. Request: `https://<gateway>/ipfs/<cid>` served anonymously for content Pinner pins,
  as plain bytes (not only raw blocks), with `Range`, `Access-Control-Allow-Origin: *` and
  `Range` in the allowed request headers. It should never fetch content Pinner does not pin.
  Pinner's website gateway is already built on the boxo gateway, which serves ranges.
- **Who pays for reads.** Downloads count against the uploader's quota, and `429` follows when
  it is used up. A popular public repository could exhaust its owner's allowance. Forge falls
  back to other copies, so this costs availability on Pinner only, but the owner should see it
  coming: usage in the balance response, and a clear status on the read.
- **Removed content.** When Pinner removes a CID, the read should answer `410` or `451`, not
  `404`, so Forge can say why a copy is gone.

### 5. Uploading

- **Forge.** A `pinner` storage preset in the same stored shape as the Pinata preset (#952):
  an `ipfs-pinning-service` profile that uploads over HTTP and needs no local node. `POST
  /api/upload` up to 100 MiB, tus above. The upload is accepted only when the CID Pinner
  returns equals the one Forge derived.
- **dash.site.** A site record can already point at `ipfs://<cid>` of a UnixFS directory
  (`docs/DESIGN.md` in dash-sites); nothing serves it yet. Publishing uploads a CAR of the
  directory. The shell's service worker then needs the same anonymous read path as Forge.
- **Existing node users.** `dg` with a local kubo node can already hand a pin to a Pinning
  Service API endpoint with the node as origin. To confirm against `/pins`.

### 6. Moderation and terms

In this model the user is Pinner's customer and Pinner is the host. Forge and dash.site store
a CID on Platform and link to Pinner; they do not resell storage. Pinner's terms require
written permission to "resell, sublicense, or commercially exploit" the service. An
integration that sends it customers should have that in writing anyway, along with:

- how a takedown reaches the uploader (the account has no email; a Dash identity can be shown
  a notice in Forge if Pinner exposes it on the account);
- that removal is per CID, and what ends an account;
- notice and an export window if the service is wound down. CIDs are portable and Forge keeps
  the manifest on Platform, so a user can re-pin elsewhere; they need time to do it.

Pinner publishes a [revenue-sharing programme](https://pinner.xyz/partners/) for app builders.
Whether to use it is a business term for the owners to settle, not part of this design.

## Who builds what

All of Pinner's code is MIT, so we can send pull requests for any of it. Sizes are rough
estimates of agent-assisted work and assume review by Pinner's maintainer.

| # | Item | Where | Who | Size |
|---|---|---|---|---|
| A1 | `dash-identity-verifier` service and image | new repository | us | 3 to 4 days |
| A2 | `portal-plugin-dash`: the `dash` key handler, tests | new plugin | us, Pinner reviews and deploys | 1 week |
| A3 | JSON token answer from `/api/auth/key/verify` | `portal-plugin-dashboard` | Pinner, or our PR | 1 day |
| B1 | Top-up for a signed-in account, crediting what arrives | `portal-plugin-billing` | Pinner, or our PR | 2 to 4 days |
| B2 | Renewal from balance, period expiry, grace, balance fields | `portal-plugin-billing`, `portal-plugin-quota` | Pinner | 1 to 2 weeks |
| B3 | A low entry tier | configuration | Pinner | a decision |
| C1 | Anonymous read path with Range and CORS | gateway | Pinner | days to 1 week |
| C2 | `410`/`451` for removed content | gateway | Pinner | 1 day |
| D1 | Forge: `pinner` preset, silent sign-in, top-up sheet with QR, balance display | forge-web, forge-core, `dg`, Action | us | 1 to 2 weeks |
| D2 | Forge: Pinner peer and router in the shared storage defaults | `forge-contracts/config` | us | 1 day after the spike |
| D3 | dash.site: publish to and serve `ipfs://` | dash-sites | us | 1 to 2 weeks |
| E1 | Pinner dashboard: `dashpay://connect` tile, Pinner's Platform identity, name and app contract | Pinner web, Platform | Pinner with our help | 1 week |

## Milestones

| | Outcome | Items | Needs from Pinner |
|---|---|---|---|
| M0 | Spike on today's service with an email account and an API key: upload a real Forge repository, compare CIDs, read it in the browser over `wss`, time one small live DASH to USDC swap | none | nothing |
| M1 | A Forge user gets Pinner storage with no new account | A1, A2, A3, D1 (sign-in part), D2 | deploy the plugin and verifier |
| M2 | They fund it by scanning a `dash:` QR, and it keeps working while funded | B1, B2, B3, D1 (top-up part) | billing changes |
| M3 | `git clone` and dash.site read from Pinner | C1, C2, D3 | gateway change |
| M4 | A Dash user signs in on Pinner's own dashboard | E1 | dashboard work |

M0 decides whether the rest is worth starting.

## Open questions

For Pinner:

1. Is the key policy in v1 "any qualifying key signs in as the identity", or per-app pins?
2. Will top-ups credit the received amount, and what is the smallest top-up?
3. Is renewal from balance acceptable as the default for accounts with no card, and what are
   the grace periods?
4. Is there a price point below $5 a month?
5. Can pinned content be read anonymously, and on which host?
6. Written permission for the integration, and the takedown path for accounts with no email.

For us:

7. Refund address. A swap needs a Dash address to return funds to if it fails. A wallet that
   scans a QR does not tell us one. Ask the user once and remember it, or use the fixed-input
   swap, which fails less often.
8. Does Forge offer Pinner as the recommended paid IPFS option, and on which networks? Pinner
   is mainnet infrastructure; Forge's testnet site would need a testnet deployment or leave it
   out.
9. Private repositories. Their packs are encrypted before upload, so Pinner's hash scan sees
   ciphertext. Whether Pinner accepts that is its decision.

## Not verified

- No upload, pin or read has been made with a Pinner account. CID equality, the Pinning
  Service API and browser reads over `wss` are untested.
- No DASH to USDC swap has been executed; the figures above are dry-run quotes.
- The session middleware (`portal-middleware`) was not read; cookie and bearer handling is
  inferred from its callers.
- Whether ATLOS can issue a plain invoice address for a logged-in account outside the x402
  flow was read from code, not tried.
- Estimates of Pinner's work are ours, not its maintainer's.
- `dashpay://sign` support in released wallets was not checked.

## Evidence

Source read at these commits on 2026-12-09:

| Repository | Commit |
|---|---|
| LumeWeb/portal | `aa167a442c` |
| LumeWeb/portal-plugin-dashboard | `c806c4f7b7` |
| LumeWeb/portal-plugin-billing | `bff9bcea39` |
| LumeWeb/portal-plugin-quota | `8835d3e9c9` |
| LumeWeb/portal-plugin-ipfs | `7fcb4627f2` |
| LumeWeb/ipfs-website-gateway | `f33698fb8f` |
| LumeWeb/web | `fbb329c282` |
| LumeWeb/atlos-sdk | `28cec6b20e` |
| LumeWeb/pinner.xyz-portal | `a797fbac77` |

Live checks the same day: the four read probes under [IPFS](#ipfs),
`https://ipfs.pinner.xyz/api/info`, the NEAR Intents token list
(`https://1click.chaindefuser.com/v0/tokens`: DASH present, 234 tokens) and the three dry-run
quotes.
