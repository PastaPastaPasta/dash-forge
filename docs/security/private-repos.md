# Private repositories: key model, framing and rules

Status: design for roadmap Phase 3, revision 2 after an independent cryptographic review ("sound, with changes needed"; every finding is addressed, see §14). Implementers: `crates/forge-core/src/private.rs` (the `RepoCodec`, `RefNameHasher`, `PackCipher`, `RepoKeyReader` seams), `git-remote-dash`, `dg`, and `forge-web/lib/private/`. The contract fields this design writes into are fixed in `docs/contracts/forge-v2.md` §5 and `forge-contracts/contracts/forge-core.json` (`repoKey`, `enc`/`epoch` on `refUpdate`, `protectedRefUpdate`, `config`) and `forge-collab.json` (`enc`/`epoch` on `issue`, `patch`, `comment`, `review`). §13 lists the schema changes this design needs before mainnet registration. §16 specifies sealed releases within the registered RC1 `release` schema; `dg`, forge-web and forge-import implement it (§16's status). Where this document and §5 differ, this document wins and §5 is to be updated with it.

Everything below is normative unless marked as a note. Byte layouts are exact; all integers are big-endian; `‖` is concatenation; `u8`/`u16`/`u32`/`u64` are 1, 2, 4 and 8 bytes.

## 1. Goal and non-goals

Consensus cannot hide data, so privacy is client-side: a private repo's content (pack bytes, ref names, issue/PR/comment/review text, config) is encrypted under a per-repo key that only members hold. The gate the contract enforces (`repoKey` and `config` are maintainer-only) is what stops a non-maintainer from *distributing* keys or *declaring* epochs through the contract; the encryption is what stops everyone else from *reading*; the reader rules in §5 are what stop a former maintainer from doing either after removal.

Phase 3 gate (roadmap): an outsider with full bucket and chain access learns nothing but sizes and timing. §7 lists exactly what "nothing but" means. We do **not** aim for forward secrecy against a removed member for anything they could already read, deniability, hiding the repo's existence, or protecting content from a maintainer who is a maintainer *now* (who by construction can hand the key to anyone).

## 2. Key hierarchy

### 2.1 Epoch key

One repo has a sequence of **epochs** `e = 0, 1, 2, …` (`u32`, contiguous from 0: an epoch exists only if every epoch below it does, §5.3). Each epoch has a 32-byte **epoch key** `K_e`, drawn from the OS CSPRNG (`getrandom` / `crypto.getRandomValues`) by the maintainer who creates the epoch. Nothing is derived from a password or from an identity key; `K_e` is independent of every other epoch's key.

### 2.2 Subkeys

All uses of `K_e` go through HKDF-SHA256 (RFC 5869):

```
PRK_e            = HKDF-Extract(salt = repoId (32 B), IKM = K_e)      = HMAC-SHA256(key = repoId, msg = K_e)
subkey(label, x) = HKDF-Expand(PRK_e, info = "dash-forge/v2/" ‖ label ‖ 0x00 ‖ u32(e) ‖ x, L = 32)
```

| Subkey | label | x | Used for |
|---|---|---|---|
| `K_doc,e` | `doc` | (empty) | AES-256-GCM of document `enc` fields (§4) |
| `K_ref,e` | `ref` | (empty) | HMAC-SHA256 ref-name hashing (§4.5) |
| `K_pack,e,f` | `pack` | `0x01` (header version) ‖ `fileId` (16 B) | AES-256-GCM of one sealed artifact (§3) |
| `KCV_e` | `kcv` | (empty) | first 14 bytes = the epoch's key-check value (§5.1) |
| `COMMIT_e` | `commit` | (empty) | the 32-byte key commitment carried by anchors (§4.2, §5.3) |
| `K_hedge,e` | `hedge` | (empty) | RNG hedging for nonces and file ids (§3.6) |
| `K_tag,e` | `tag` | (empty) | HMAC-SHA256 of a sealed release's tag, its plaintext `tagName` (§16.1) |

The salt binds every subkey to the repo, so a key accidentally wrapped into two repos still yields different subkeys, and the label/epoch in `info` separates purposes and epochs. There are no commit- or tree-level keys: the unit of pack encryption is the whole artifact, as the browse plane already reads packs by byte range.

### 2.3 Key identifiers

An epoch number identifies a key everywhere the contract needs one (`epoch` on documents, `epoch` on `repoKey`, `epoch` in the pack header). `KCV_e` is an *error-detection* code (it tells "wrong key" from "corrupt data" and lets the UI name a key: "epoch 3 · `7cab1ab7…`"); it is not an authentication tag and never authorizes anything. `COMMIT_e` is the *key commitment* an anchor carries; it is what a reader checks a wrap against. No other key id exists.

## 3. Sealed artifacts (packs, locators, flat indexes)

Every `packManifest` artifact of a private repo, whatever its `kind` (0 git pack, 1 objectLocator, 2 flatIndex, 3 history index, 4 release assets (§16.5), 6 long body (forge-v2.md §6.3), …), is stored **sealed**. The plaintext is the exact bytes a public repo would store, so `git index-pack`, `ObjectLocator::parse` and the flatIndex reader are unchanged after decryption.

### 3.1 Cipher

AES-256-GCM (96-bit nonce, 128-bit tag), in **segments** so a reader can decrypt any byte range without the rest of the file (the STREAM construction, as `age` uses it).

Why AES-GCM rather than XChaCha20-Poly1305: the browser decrypts packs for the browse plane, and AES-GCM is native in WebCrypto (`crypto.subtle`, hardware-accelerated, off the JS heap) while XChaCha would run in JavaScript through `@noble/ciphers` at a tenth of the speed on multi-megabyte packs. Rust has `aes-gcm` with AES-NI. GCM's short nonce is the reason for the per-file key in §3.3: nonces are counters under a key used for one file only, so misuse is structurally impossible. AES-GCM is not key-committing; §4.2 adds an explicit commitment where that matters (anchors), and packs are bound to an epoch by the header and to a key by the anchor chain, so a split-view attack on a pack is caught at the document layer rather than the pack layer.

### 3.2 Layout

```
offset  size  field
0       4     magic            "DFPK" (0x44 0x46 0x50 0x4b)
4       1     version          0x01
5       1     segLog2          L; segment size S = 2^L. Writers MUST use L = 14 (S = 16 KiB). Readers accept 10 ≤ L ≤ 20.
6       2     reserved         MUST be 0x0000; a reader refuses anything else
8       4     epoch            u32 e
12      8     plaintextLen     u64, exact byte length of the plaintext
20      16    fileId           per sealed artifact, §3.6
36      …     segments         nSeg = max(1, ceil(plaintextLen / S)) segments
```

Segment `i` (0-based) covers plaintext bytes `[i·S, min((i+1)·S, plaintextLen))` and is stored as `ciphertext ‖ tag(16)`, so every segment but the last is exactly `S + 16` bytes. A zero-length plaintext has exactly one segment of 16 bytes (an empty ciphertext with a tag). Sealed length is therefore `36 + plaintextLen + 16·nSeg`.

```
nonce_i = u64(i) ‖ 0x00 0x00 0x00 ‖ final          final = 0x01 for the last segment, else 0x00
AD      = the 36-byte header
```

### 3.3 Per-file key

`K_pack,e,fileId = HKDF-Expand(PRK_e, "dash-forge/v2/pack" ‖ 0x00 ‖ u32(e) ‖ 0x01 ‖ fileId)`. The header version byte is part of the domain string so a future layout cannot reuse a key with the same `fileId`. `fileId` is 16 bytes unique per artifact (§3.6), so two artifacts never share a key, the counter nonces never repeat, and re-sealing the same plaintext produces a different ciphertext and a different `packHash`.

### 3.4 `packHash` and the manifest

**`packHash = SHA-256(sealed bytes)`**, the ciphertext hash. Reasons: the pack reader rule and `dg reseed` must let anyone (a reseeder, a mirror auditor, a non-member with a bucket) verify a copy against its manifest without keys; a plaintext hash would let an observer confirm that a private repo holds a known public pack (content-equality oracle) and would give storage nothing to check. Plaintext integrity comes from the per-segment tags, then from git's own pack checksum and object ids.

The manifest is written as for a public repo except:

- `sizeBytes` is the sealed length (what the storage holds; it is what chunking and ranged reads count).
- `objectCount`, `chunkCount`, `kind`, `tips`, `supersedes`, `uris`, `storage` are as today. `tips` are OIDs, visible anyway in `newOid` (§7).
- `offsetIndexParts` is 0 (it is 0 on every kind already; `manifestPart` is never written), except on a history index (kind 3), where it is the index's format version (0 = v1, 2 = with per-path version lists). That is plaintext metadata, like `kind`: it says which layout the sealed artifact has, nothing about its content.

**Reseed copies sealed bytes.** `dg reseed`, `packMirror` and every other re-upload path copy the sealed artifact verbatim; nothing ever re-seals, since a re-seal would change `packHash` and orphan every locator row pointing at the pack.

The **objectLocator rows index plaintext offsets** (they are part of the git pack view). Ranged reads map plaintext ranges to sealed ranges (§3.5). The locator artifact is itself sealed; the browse reader does a ranged read of segment 0 for the fanout header (1024 B), then one more range for the 1/256 slice, exactly as today with one indirection.

### 3.5 Reading and ranged reads

Before any allocation or decryption the reader checks, in order:

1. `sealedLen` (the byte length the storage reports, or the sum of chunk payloads) equals the manifest's `sizeBytes`; otherwise the copy failed verification.
2. The 36-byte header: magic, `version = 0x01`, `10 ≤ L ≤ 20`, `reserved = 0`, and `36 + plaintextLen + 16·nSeg == sealedLen` with `nSeg` computed from `plaintextLen`. Any mismatch is `SealedPackCorrupt`, except a `DFPK` magic with another version: that is `UnknownVersion` (0x02 is the specific-people header of §3.7, opened by its own reader; anything later is a layout a newer client writes for a narrower audience), and readers **skip** such an artifact like one they hold no key for. It is never fatal, so a header version added later cannot break a shipped client (vectors `private_pack_open__version_2`, `…__version_3`).
3. The header's `epoch` is one the reader holds a key for (§5); otherwise `Unreadable(NoKey)`.

Then each needed segment's tag is checked, with the `final` flag set only on segment `nSeg−1`. A failed tag, a segment count that does not match `plaintextLen`, or a trailing byte after the last segment is `SealedPackCorrupt`; the copy is then treated like a copy that failed `packHash` verification in the pack reader rule (forge-v2.md §4): skipped, next copy tried.

For a plaintext range `[a, b)` of an artifact with segment size `S`:

```
s0 = a >> L ;  s1 = (b − 1) >> L
sealedRange = [36 + s0·(S+16), min(36 + (s1+1)·(S+16), sealedLen))
```

A ranged reader **fetches the header first** (one 36-byte read, or the first segment's range extended to start at 0) and caches it per `(packHash, copy)` for the session, **only after a segment tag has verified under it** (the header is every segment's AD, so a verified tag authenticates it) and after checking it against the manifest's `sizeBytes`; a `SealedPackCorrupt` copy's entry is evicted. A ranged read cannot check `packHash`, so a header cached before any tag verified would let one hostile copy poison every honest copy of the pack for the session. It never derives a key or nonce from a header it has not read. It decrypts segments `s0..=s1`, concatenates, slices `[a − s0·S, b − s0·S)`, inflates, applies deltas, and **checks the reconstructed object's git OID against the OID it looked up** before returning it; an OID mismatch is `SealedPackCorrupt` for that copy. Over Platform chunks, the sealed range maps to `chunk.seq` by the existing 14,700-byte payload arithmetic; over HTTP/S3/IPFS it is an HTTP `Range`. A blob's `deltaChainSpan ≤ 64 KiB` read costs at most five 16 KiB segments, so the "3–5 requests, O(view) bytes" cold-load budget in `docs/architecture.md` holds with roughly 1.1× the bytes.

### 3.6 Randomness: hedged file ids and nonces

`fileId` (§3.2) and every document nonce (§4.1) are drawn through an RNG hedge, so a weak or repeating CSPRNG cannot repeat a nonce under a key:

```
fileId     = HMAC-SHA256(K_hedge,e, 0x01 ‖ rnd(32) ‖ SHA-256(plaintext))[0..16]
doc nonce  = HMAC-SHA256(K_hedge,e, 0x02 ‖ rnd(32) ‖ AD ‖ SHA-256(plaintext))[0..12]
```

`rnd(32)` is fresh CSPRNG output. Production `seal` APIs (`PackCipher::seal`, `RepoCodec::seal`, and their TypeScript equivalents) take **no** caller-supplied `fileId` or nonce; the deterministic variants used to produce the §11 vectors live behind a test-only constructor (`#[cfg(test)]` / a `vectors` build flag that release builds do not set).

### 3.7 Artifacts sealed to specific people (header version 0x02)

An artifact for a list of people rather than the repository's members (an environment snapshot, a branch grant) is keyed by a fresh per-artifact `K_obj` wrapped to each recipient, exactly as a specific-people letter is (§4.1, version 0x04). Its header carries the letter's slot block where version 0x01 carries its epoch; every other field keeps its meaning:

```
offset      size      field
0           4         magic         "DFPK"
4           1         version       0x02
5           1         segLog2       L, as §3.2 (writers 14, readers 10..20)
6           2         reserved      0x0000
8           1         n             1..64 recipients, the sender first
9           4         senderKeyId   u32, the manifest owner's ENCRYPTION key
13          32        COMMIT_obj
45          64·n      slots         IV ‖ AES-256-CBC-PKCS7(S, IV, 0x02 ‖ KCV_obj ‖ K_obj), as §4.1
45+64n      8         plaintextLen  u64
53+64n      16        fileId        fresh CSPRNG output (K_obj is fresh, so no hedge key exists)
69+64n      …         segments      as §3.2, AD = the whole header
K_pack,obj,fileId = HKDF-Expand(PRK_obj, "dash-forge/v2/obj-pack" ‖ 0x00 ‖ 0x02 ‖ fileId, 32)
```

An artifact holds at most **64** recipients (a document letter, §4.1, at most 16: its slots share one 5,120 B field). `n` is a u8; 64 slots make a 4,165-byte header. Writers keep a sealed environment snapshot within one Platform chunk, so a large environment for many people may be refused before signing.

The sealed length is `69 + 64·n + plaintextLen + 16·nSeg`. The artifact names no owner of its own: a reader opens only bytes that hash to the `packHash` of the owner-signed `packManifest` it fetched them for (the pack reader rule), and takes the sender's keys from that manifest's `$ownerId`. It then checks the manifest's `sizeBytes`, then the header (magic, version 0x02, `L`, reserved, `1 ≤ n ≤ 64`, the length), then applies the letter reader rule of §4.1 with the `packManifest`'s `$ownerId` as the sender (`malformed` when its key `senderKeyId` is not an `ECDSA_SECP256K1` `ENCRYPTION` key, `notARecipient` when no slot opens to `COMMIT_obj`), then every segment tag (`SealedPackCorrupt`). The header is every segment's AD, so a changed slot fails every reader. An artifact has no TLV, so it carries no recipient list: a format that wants one (an environment snapshot) puts it in its own plaintext. The whole artifact is opened at once; there is no ranged read of a version-0x02 artifact.

## 4. Encrypted document fields

### 4.1 `enc` layouts of content: version 0x01 (private repositories), 0x03 (members-only), 0x04 (specific people)

**Version 0x01** (issue, patch, comment, review, event, refUpdate, protectedRefUpdate of a private repository):

```
enc = 0x01 ‖ nonce(12) ‖ AES-256-GCM(K_doc,e, nonce, plaintext, AD) ‖ tag(16)
```

Minimum length 29 bytes (schema `minItems` 28 admits it). Maximum plaintext per type is `maxItems − 29`: **5091 bytes** for collab types, **1507 bytes** for `refUpdate`/`protectedRefUpdate` under the forge-core `enc.maxItems` of 1536 (§13; 995 bytes under the earlier 1024).

**Which version where.** A document's `vis` equals its repository's visibility when it is written (consensus checks it), and the document's **own** `vis`, never the repository's current kind, decides the content versions a reader admits (a repository made public keeps its earlier documents' `vis: "private"`, §18.1): **0x01 and 0x03 when `vis` is private, 0x03 when `vis` is public**, 0x04 in either; `config` is 0x02 in both (§4.2). A v0x01 `enc` on a public document is `Malformed` at the framing step, before a key is used (`mixed_doc_open__v01_relabelled_refused`). Readers admit v0x03 on a private document (mixed-visibility DESIGN D38, `mixed_doc_open__v03_in_private_member`; the AD does not bind `vis`). Private repositories write v0x01 on a contract without `aud` (sakura's) and v0x03 for **new** issues, PRs, comments and reviews where forge-collab declares `aud` (the mainnet registration, D38's writer half: `seal_private_v3`, `vis` private in the AD and a private document's TLV, so one document's per-object key can be given on its own; vectors `mixed_doc_seal__v03_private_d38*`); a text that fits v0x01's room but not v0x03's, 32 bytes smaller, stays v0x01, and events and edits are sealed as before, so a private repository there holds both. A bot's members-only post is **0x05** (§23), opened only when its author holds a Bot row of the repository (`Unreadable(NotABot)` otherwise, `converted_repo_open__v05_not_a_bot_*`). A content envelope whose `enc[0]` is **0x06 or later** is a later client's (a narrower branch's ref update is 0x06, §21): `open_content` returns `Unreadable(UnknownVersion)` for any type but `config` and `release`, never `Malformed` and never an error (`converted_repo_open__unknown_*`). The content predicate admits such an issue, patch, comment or review in a public repository (shown as members-only) and anything sealed in a private one; a public repository's git plane still reads plaintext only (§17.2).

**Version 0x03: members-only content of a public repository.** The repository's members hold an epoch chain exactly as a private repository's (§5; its anchors are `config` documents with `vis: "public"`, no settings and an empty TLV). Each document is sealed under a per-object key bound to its nonce and its AD, and carries a key commitment:

```
enc        = 0x03 ‖ nonce(12) ‖ COMMIT_obj(32) ‖ AES-256-GCM(K_doc,obj, nonce, TLV, AD') ‖ tag(16)
K_obj      = HKDF-Expand(PRK_e, "dash-forge/v2/obj" ‖ 0x00 ‖ u32(e) ‖ nonce ‖ SHA-256(AD), 32)
PRK_obj    = HKDF-Extract(salt = repoId, IKM = K_obj)
K_doc,obj  = HKDF-Expand(PRK_obj, "dash-forge/v2/obj-doc" ‖ 0x00, 32)
COMMIT_obj = HKDF-Expand(PRK_obj, "dash-forge/v2/obj-commit" ‖ 0x00, 32)
AD'        = AD (§4.4, enc[0] = 0x03) ‖ COMMIT_obj
```

The nonce is hedged as §3.6 (`K_hedge,e`, over the AD with `enc[0] = 0x03` and the padded TLV). Overhead is 61 bytes, so a collab type's TLV holds 5,059 bytes and a ref update's 1,475. A reader derives `K_obj` from `PRK_e`, the nonce and the AD, and **compares `COMMIT_obj` before GCM runs**: a mismatch is `Unreadable(CommitMismatch)`, never `BadTag` and never dropped silently (`mixed_doc_open__commit_mismatch`). Then GCM under `K_doc,obj` with `AD'`, the TLV, the ref-name hash check (§4.5; a members PR may instead name a public branch by its public `sha256`), and the late-content rule (§8.2) as for v0x01. Why each part:

- **The AD is in `K_obj`.** A revealed `K_obj` (making one document public) opens that revision and nothing else, and cannot be used to mint content members accept: re-encrypting other text under it as another document gives another AD, so members derive another key and refuse it as `CommitMismatch` (`…__forged_after_reveal_refused`, `…__moved_to_other_target`).
- **The commitment.** AES-GCM does not commit to its key. `COMMIT_obj` lets a member check that a revealed key is the one they derive, and anyone holding a revealed key check that it is the key the ciphertext was made under.
- **GCM runs under `K_doc,obj`**, never under `K_obj`, so one key never feeds both the commitment and AES.

**Version 0x04: specific-people letters**, in public and private repositories, always with `epoch = 0`. A fresh `K_obj` (CSPRNG output, per seal and per revision) is wrapped by ECDH to each recipient's ENCRYPTION key:

```
enc  = 0x04 ‖ n(u8, 1..16) ‖ senderKeyId(u32) ‖ COMMIT_obj(32) ‖ n × slot(64)
       ‖ nonce(12) ‖ AES-256-GCM(K_doc,obj, nonce, TLV, AD') ‖ tag(16)                        (66 + 64·n)
slot = IV(16) ‖ AES-256-CBC-PKCS7(S, IV, 0x02 ‖ KCV_obj(14) ‖ K_obj(32))
S    = SHA-256((y & 1 | 2) ‖ x) of senderEncPriv · recipientEncPub          (derive_shared_key_ecdh)
PRK_obj, K_doc,obj, COMMIT_obj as for 0x03;   KCV_obj = COMMIT_obj[0..14]
H    = enc[1 .. 38 + 64·n];   AD' = AD (§4.4, enc[0] = 0x04, epoch = 0) ‖ SHA-256(H)
TLV  = content records ‖ tag 25 (recipient identity id) × n, in slot order ‖ [tag 29 group] ‖ padding
```

A slot is exactly the `encryptedFor` byte string (`ecdh-secp256k1-aes256-cbc`, §5.1's scheme) with a fresh random IV; `S` hashes the whole 33-byte compressed point, parity byte included. Its version byte `0x02` keeps a letter slot and a `repoKey` wrap (`0x01 ‖ KCV_e ‖ K_e`) from ever parsing as each other (`named_envelope_open__slot_version_1_refused`). The nonce is random (there is no hedge key; `K_obj` is used once). The sender always takes slot 0, so it can read its letter back, and counts toward the 16; no identity appears twice. Framing is 258 bytes for 3 recipients and 1,090 for 16, plus 35 bytes per recipient id in the TLV.

*Writer rule.* Each recipient key is that identity's usable ENCRYPTION key (§5.2: the highest-id enabled `ECDSA_SECP256K1` key unbound or bound to forge-core, else the highest-id one bound to forge-user), never a DECRYPTION key. *Reader rule.* Consensus checks none of this. The document must be an issue, PR, comment, review or event with `epoch = 0` and `1 ≤ n ≤ 16`, with room for the framing (`…__n_zero`, `…__n_seventeen`, `…__truncated`, `…__ref_update_refused`, `…__config_refused`). The sender key is the key `senderKeyId` of **this document's** `$ownerId` and nothing else; it must be a 33-byte `ECDSA_SECP256K1` key of purpose `ENCRYPTION` that is a point on the curve (disabled is allowed for reading), else `Malformed` (`…__wrong_sender_key_type`, `…__wrong_sender_key_purpose`, `…__sender_key_missing`, `…__sender_key_not_a_point`, `…__sender_key_uncompressed`). One ECDH per key the reader holds, then every slot is tried; a slot counts only when its PKCS#7 padding, the version byte `0x02`, the `KCV_obj` prefix of the header's `COMMIT_obj` and the full `COMMIT_obj` re-derived from the unwrapped `K_obj` all match; none is `notARecipient`. Then GCM (`badTag`: a header, slot or body that changed, `…__swapped_slots`, `…__other_slot_flipped`), then the recipient list as the writer rule makes it: `count(tag 25) = n`, the owner at slot 0, no identity twice, and the reader's own identity at its slot index, else `Malformed` (`…__recipient_list_short`, `…__sender_not_slot0`, `…__duplicate_recipient`, `…__reader_not_at_its_slot`). The recipient list is shown as "listed by the sender". The commitment is what stops a sender showing two recipients two letters (`…__equivocating_slot`: a slot wrapping another key fails the KCV of the header's commitment). The reader checks the **full** 32-byte `COMMIT_obj`, re-derived from the unwrapped `K_obj`, not only the 14-byte KCV: the KCV is a filter that spares an HKDF per wrong slot, but a sender choosing its own keys finds two keys with the same 112-bit KCV in about 2⁵⁶ work (a birthday search), which would let two recipients accept different keys; two keys with the same 256-bit commitment cost about 2¹²⁸. A PKCS#7 or KCV oracle does not exist: a reader decrypts only under ECDH with the document's own `$ownerId`, whose signature covers every `enc` byte. A client caches `S` per (sender key, reader key) for the session. `open_content` (§8.1) holds no ECDH keys: a well-framed v0x04 document is `Unreadable(Letter)` there, in either kind of repository (`mixed_doc_open__v04_public`, `…__v04_private`), and opens through the letter reader. The writer refuses what the reader would (`named_envelope__refused_*`: the sender not first, an identity twice, 17 recipients, epoch 1, a ref update, a body over the room).

**Padding** (versions 0x03 and 0x04). GCM lengths are exact, so a short reply is recognisable by its size. Issue, PR, comment and review TLVs end with one tag-64 record of zero bytes that brings the TLV to the next multiple of 64 bytes (§4.3); a TLV already on a multiple gains a whole 64, as a sealed release's does (§16.2). The record never takes the TLV past the room the envelope leaves and is left out when its 3-byte header does not fit (`mixed_doc_seal__v03_long_body`). Ref updates, events and configs are not padded. Readers skip the record like any extension record (`mixed_doc_open__pad_roundtrip`).

### 4.2 `enc` layout, version 0x02 (config, always)

Every private `config` is a candidate anchor (§5.3), and AES-GCM does not commit to its key, so `config` carries an explicit commitment:

```
enc = 0x02 ‖ COMMIT_e(32) ‖ nonce(12) ‖ AES-256-GCM(K_doc,e, nonce, plaintext, AD) ‖ tag(16)
COMMIT_e = HKDF-Expand(PRK_e, "dash-forge/v2/commit" ‖ 0x00 ‖ u32(e), 32)
```

A reader **compares `COMMIT_e` against the commitment derived from its own key before running GCM**; a mismatch is `CommitMismatch`, not `BadTag`, and is surfaced as in §5.4. Overhead is 61 bytes; the maximum config plaintext is 1475 bytes under the 1536-byte cap of §13 (963 bytes under the earlier 1024).

### 4.3 Plaintext: TLV

The plaintext is a sequence of records `tag(u8) ‖ len(u16) ‖ value`. No JSON: key order, escaping and number formatting differ across Rust and TypeScript, and a deterministic encoding keeps the conformance vectors byte-exact.

| tag | field | type | in | cap (from the public schema) |
|---|---|---|---|---|
| 1 | `title` | UTF-8 | issue, patch | 1–256 chars, ≤ 1024 B |
| 2 | `body` | UTF-8 | issue, patch, comment, review, release (its `notes`) | ≤ 5120 chars and bytes |
| 3 | `refName` | UTF-8 | refUpdate, protectedRefUpdate | 1–255 B |
| 4 | `baseRefName` | UTF-8 | patch | 1–255 B |
| 5 | `sourceRefName` | UTF-8 | patch | 1–255 B |
| 6 | `defaultBranch` | UTF-8 | config | 1–255 B |
| 7 | `protectedPattern` | UTF-8, **repeatable**, order kept | config | 1–100 chars each, ≤ 8 records |
| 8 | `prevEpoch` | u32 | config, `e ≥ 1` | exactly 4 B |
| 9 | `prevEpochKey` | bytes | config, `e ≥ 1`, not burned | exactly 32 B |
| 10 | `path` | UTF-8 | comment (inline review comment) | ≤ 500 chars, ≤ 1000 B |
| 11 | `burned` | the single byte `0x01` | config, `e ≥ 1` | exactly 1 B, value `0x01` |
| 12 | `skipEpochKey` | bytes | config, `e ≥ 1`, not burned | exactly 32 B |
| 13 | `importedAuthor` | UTF-8 | issue, patch, comment, review, release (`imported.author`) | 1–120 chars, ≤ 480 B |
| 14 | `importedUrl` | UTF-8 | issue, patch, comment, review, release (`imported.url`) | 1–300 B |
| 15 | `eventValue` | UTF-8 | event (`value`: a label or milestone name, a dismiss reason, an assignee, a retarget base) | 1–120 chars, ≤ 480 B |
| 16–21 | a release's `tag`, `name`, `targetOid`, flags, `importedCreatedAt`, `assetManifest` | see §16.2 | release only | §16.2 (a release also carries tags 2, 13 and 14) |
| 22–24 | a members-only ref update's real `newOid` (22) and `prevOid` (23), a members-only PR's or head update's real head (24) | bytes | `enc` **v0x03** only: 22 and 23 in `refUpdate` / `protectedRefUpdate`, 24 in `patch` and `event` (§19); reserved everywhere else | exactly 20 or 32 B |
| 25 | a letter's recipient identity id, **repeatable**, consecutive, in slot order | bytes | `enc` v0x04 only (§4.1) | exactly 32 B each |
| 27 | the salt of the document's OID blinds | bytes | `enc` **v0x03** only, beside 22, 23 or 24 and present exactly when one of them is (§19.1); reserved everywhere else | exactly 32 B |
| 29 | a letter's role group: `0x01` Maintainers, `0x02` Writers and maintainers; at most once, after the tag-25 records | one byte | `enc` v0x04 only (§17.7) | exactly 1 B, value 1 or 2 |
| 32–36 | a board's `name` (32) and `spec` (33); a card's `col` (34), `rank` (35) and `f` (36) | see §4.6 | `board` and `card` only (UPDATE-3) | §4.6 |
| 64 | padding | zero bytes | members-only and specific-people documents (§4.1); sealed releases, boards and cards (§16.2, §4.6) | skipped |
| 65 | seal-off marker | bytes | interpreted in `config` only; skipped in other kinds | 30 B fresh, 34 B start-over; §18.5 |

**Strictness** (any violation is `Malformed`):

- Records are in strictly ascending tag order, except that consecutive tag-7 records repeat, and so do consecutive tag-25 records in a letter; any other repeated tag is malformed (two padding records included, `mixed_doc_open__pad_twice_refused`).
- A record whose declared `len` runs past the end of the plaintext, or fewer than 3 trailing bytes after the last complete record, is malformed. There are no padding bytes outside records: padding is the tag-64 record of §4.1, which, as an extension record, comes after every other record.
- Tags 22–63 are **reserved**: a record with one is malformed. Three exceptions are defined: **tags 25 and 29** are fields of `enc` v0x04 only (in v0x01 and v0x03 they are still reserved, `mixed_doc_open__recipient_tag_refused`, `mixed_doc_open__group_tag_refused`; in a letter tag 29 is one byte, 1 or 2, at most once, after the recipients, `named_envelope_open__group_*`), and tags **22–24 and 27** are fields of `enc` v0x03 members-only ref updates, PRs and head updates (§19): in v0x01, v0x04 and every other kind they stay reserved (`sealed_ref__open_v01_blind_tags_reserved`, `mixed_doc_open__blind_tags_reserved`), and a client from before §19 refuses such a document as malformed instead of folding its blinds as commits (DESIGN S5 V5). An event carries a value (15), a head (24), or both. Tags 64–255 are **extension** tags: a reader skips them (forward compatibility), except tag 65 in a `config`, the seal-off marker (§18.5). Tag 64 is the padding record. Unknown tag-65 values in configs are retained so their epoch still supplies a boundary. (Tags 16–21 were reserved before §16; they are release-only, so in every other kind they are still malformed, as "not listed for the kind" below.) Likewise tags 32–36 are the board's and the card's (§4.6) and malformed in every other kind.
- A tag not listed for the document's kind (tag 3 in an issue, say) is malformed. Tags 11 and 12 are allowed only in a config with `e ≥ 1` (never epoch 0); tag 11's only value is the one byte `0x01`. A **burned** config (tag 11) carries `prevEpoch` but neither `prevEpochKey` nor `skipEpochKey`: its key may sit with someone who never held the key below it.
- Every UTF-8 value must be valid UTF-8, within the cap above, and non-empty unless the cap says otherwise; a zero-length record for a field with `minLength 1` counts as absent. Fixed-size tags must be exactly their size.
- Required fields by kind: issue/patch `title`; comment `body`; event `eventValue` (an event without a value is not sealed, see §7), or in `enc` v0x03 a head (24) instead (a members-only PR's head update, §19.4); refUpdate/protectedRefUpdate `refName`; every config with `e ≥ 1`, anchor or not, `prevEpoch`, and unless burned `prevEpochKey` (neither is allowed when `e = 0`): any config of an epoch can become its anchor when an earlier one's author stops being a maintainer (§5.3), and it must then still chain to the previous epoch, so a writer copies the anchor's whole chain link (`prevEpoch`, `prevEpochKey`, `skipEpochKey`, the burned flag) into every later config of the epoch; review and epoch-0 config have none. An empty plaintext is therefore valid only for a review or an epoch-0 non-anchor config.
- Combined size: the `enc` cap (5120) minus the v0x01 framing (29) minus 3 bytes per TLV record the type carries: issue title + body ≤ 5085 bytes; PR title + body + `baseRefName` + `sourceRefName` ≤ 5079; comment `body` + `path` ≤ 5085; review body ≤ 5088. Under v0x03 the framing is 61 bytes, so 32 fewer bytes in each (a comment body alone ≤ 5,056, `mixed_doc_seal__v03_body_over_cap`); under v0x04 it is `66 + 64·n` plus `35·n` for the recipient records (a comment body at n = 16 ≤ 3,467). The padding record is added only where it fits and never counts against the text. An imported document's `imported.author` / `imported.url` (tags 13, 14) share the same `enc`, so they reduce what is left for the text. The web app and `dg` enforce them before encrypting and say so in the composer (vectors `private_collab_seal__*_at_cap` / `*_over_cap`).

### 4.4 Associated data

```
AD = "dash-forge/v2/doc" ‖ 0x00 ‖ enc[0] ‖ repoId(32) ‖ $ownerId(32) ‖ u32(epoch) ‖ docType(ASCII) ‖ 0x00 ‖ bind
```

`enc[0]` is the version byte (`0x01` to `0x04`), so a ciphertext cannot be re-framed under another version. A specific-people letter (v0x04) has no epoch keys: its AD is built from `repoId` alone with the literal `epoch = 0`, and is then extended to `AD'` by `SHA-256(H)` (§4.1); a config, whose bind is `COMMIT_e`, has no such AD. `docType` is the contract's type name (`issue`, `patch`, `comment`, `review`, `event`, `authorEvent`, `refUpdate`, `protectedRefUpdate`, `config`, `release`, and forge-meta's `board` and `card`, UPDATE-3). An `authorEvent` (an issue's or PR's author's own event) is sealed only where the contract declares `authorEvent.enc` (mainnet M3): its value (a retarget's new base) is TLV 15 as an event's, never a head (`private_collab_seal__author_event_retarget`). `bind` is the type's immutable plaintext identity:

| type | bind |
|---|---|
| issue, patch | `u32(number)` |
| comment, event, authorEvent | `targetId` (32) |
| review | `patchId` (32) |
| refUpdate, protectedRefUpdate | `refNameHash` (32) ‖ `oidf(newOid)` ‖ `oidf(prevOid or empty)` ‖ `force` (0x00/0x01) |
| config | `COMMIT_e` (32) |
| release | the document's `tagName` string, as its 43 ASCII bytes (§16.2) |
| board | `u32(key)` (the board's `name` and `spec` sealed together; [boards.md](../design/boards.md) §3.3) |
| card | `u32(board)` ‖ `item` (32) (the card's `col`, `rank` and `f` sealed; its `state` stays plaintext) |

`oidf(x) = u8(len(x)) ‖ x`. Binding `repoId`, `$ownerId`, `epoch` and the type means a ciphertext lifted from one document cannot be replayed as another: not by an outsider into a new comment in the same repo (different `$ownerId`), not into another repo, not under another type or epoch. `$ownerId` is safe to bind because none of these types is transferable; making one transferable would be a breaking change to this design. The ref-update binding ties the hidden name to the visible tip, so a stored `enc` cannot be re-used to name a different ref for the same OID. A board's or a card's binding is its immutable keys, so a sealed payload cannot be moved to another board or item; both are mutable, and a member's edit re-seals the whole payload under the repository's current epoch (a card is one document per member, item and board, so a replace is its only way to change). The document's `$id`, `$createdAt` and `$createdAtBlockHeight` are not bound (unknown at encryption time).

### 4.6 Boards and cards (UPDATE-3)

A private repository's `board` and `card` documents ([boards.md](../design/boards.md) §3.3) seal their content into `enc` **v0x01** under the repository's current write epoch, with the AD of §4.4 (`docType` `board`, `bind = u32(key)`; `docType` `card`, `bind = u32(board) ‖ item (32)`). Both types are mutable, one document per member, and every save re-seals the whole payload under the epoch current then (a replace sets `enc`, `epoch` and the plaintext `state` and `r`). `enc` caps: 5120 bytes for a board, 2560 for a card (forge-meta `board.enc` / `card.enc` `maxItems`), so 5091 and 2531 bytes of TLV.

| tag | field | type | in | cap (the plaintext schema's) |
|---|---|---|---|---|
| 32 | `name` | UTF-8 | board, **required** | 1–63 chars, ≤ 252 B, no control character, at least one character that is not white space |
| 33 | `spec` | UTF-8 (the definition's JSON, boards.md §2.7) | board, **required** | 1–4096 B |
| 34 | `col` | one byte, 0–255 | card | exactly 1 B |
| 35 | `rank` | ASCII | card | 1–63 B, `^[0-9A-Za-z]*[1-9A-Za-z]$` |
| 36 | `f` | UTF-8 (the field values' JSON) | card | 1–2048 B |
| 64 | padding | zero bytes | both | the writer pads the TLV to a multiple of 32 bytes within the cap, as a release does (§16.2); readers skip it |

The rules of §4.3 apply as written: records strictly ascending and none repeated; a tag 1–63 not listed for the kind (a card's tag in a board, tag 2 anywhere here) is malformed; 64–255 are skipped; a zero-length record of a text field counts as absent (so a board missing tag 32 or 33 is malformed); every value within its cap and valid UTF-8. A card may carry no record at all but the padding (an item archived or removed before it was ever placed). The TLV does not judge the JSON of `spec` and `f`: the board rules do, exactly as for a public board (a definition they refuse reads as a board with no definition; field values they drop read as none).

**Reading** (in order): a document with `enc` that also carries a plaintext `name` / `spec` (board) or `col` / `rank` / `f` (card), with no `enc`, with no u32 `epoch`, or with an `enc` shorter than 29 bytes is `Malformed` (skipped, as every malformed document is); an `enc[0]` other than `0x01` is `Unreadable(UnknownVersion)` (a later client's, such as a public repository's members-only board in `enc` v0x03, boards.md §3.3: listed, never malformed); then `NoEpoch`, `NoKey`, AES-GCM (`BadTag`: the AD binds the repository, the signer, the epoch, the type and the board's key or the card's board and item, so a payload copied to another board, item, member or type fails), the TLV (`Malformed`), and the burned clause of §8.2 (`Late` for a document under a burned epoch whose signer is not a current member). The height part of the late-content rule does not apply: both types are member-gated at consensus on every create and replace, as a member `event` is. A board that does not open reads with no name or definition; a card that does not open keeps its plaintext `state` with no column, rank or fields (unknown, not empty: a writer applies its change to the newest card it can open). In a repository made public (§18) a sealed board or card is opened with the published keys; any other public repository's sealed one (a later client's members-only board) reads as unreadable. Neither is dropped, so newest-wins never brings an older revision back; and a writer finds its own document among the raw rows, so one it skips as malformed is still the one it replaces.

Vectors `sealed_board__seal_*` and `sealed_board__open_*` (`tools/private-repos-vectors/boards.py`, an independent Python reference over this section; forge-web `lib/private/board.conformance.test.ts`, forge-core `private::board`).

### 4.5 Ref-name hashing, and the hash check on read

Private: `refNameHash = HMAC-SHA256(K_ref,e, refName)` with `e` the epoch the update is written under; `patch.baseRefNameHash` and `sourceRefNameHash` likewise under the patch's epoch. Public: `sha256(refName)` (unchanged).

On read, after decryption, `open_content` **recomputes the hash from the decrypted name and compares it with the document's plaintext hash field**: `refNameHash` against tag 3 for ref updates; `baseRefNameHash` against tag 4 and `sourceRefNameHash` against tag 5 for a patch. A hash field that is present requires its name in `enc` (a patch indexed under a base branch it does not name is exactly the disagreement this check prevents); an absent hash field is not checked. A mismatch, or a present hash whose name is missing, is `Malformed` (vectors `private_doc_open__patch_*_hash_without_name`). Without this check a writer could index an update under one branch's hash while naming another inside `enc`, and a reader resolving refs from `enc` and a reader resolving from the `refState` index would disagree.

**A patch keeps its epoch.** A PR's ref-name hashes are immutable (the review-parity forge-collab freezes `baseRefNameHash`, `baseRefName`, `sourceRefNameHash`, `sourceRefName`), and they are HMACs under the patch's epoch, so a title/body edit re-seals `enc` under the **same** `epoch` the patch was created with; re-sealing under a newer epoch would fail this check and make the PR `Malformed`. The consequence, stated plainly: an edit to a PR opened before a rotation is readable by members removed by that rotation (they hold its key), exactly as the original text was. And it is judged late by `$updatedAtBlockHeight` (§8.2): once its author is no longer a member, an edit made after the rotation's grace period makes the PR `Unreadable(LateEdit)` for everyone. `dg pr edit` says so before it signs when the PR's epoch is older than the repo's. Issues and comments carry no ref-name hash; their edits re-seal under the current epoch like any new write. An edit re-seals the **whole** content it read (the untouched fields, a comment's `path`, an importer's author and URL carried over), through the same transform as a create (`private_collab_seal`), and the replace sets only `enc` / `epoch`. The CLI guards every edit with the revision it read: a replace against a newer stored revision is refused (`E607`), so an edit never silently drops a concurrent one (the web guards issue and PR edits the same way, "changed since you opened it"; its comment edits get the guard in review-parity PR 3). The CLI also clears any plaintext `title` / `body` an older client left next to `enc`, and refuses a document whose `repoId` is not the repository named (so the document's own repository, never the caller's argument, decides whether the edit is sealed). The CLI's is `Collab::update_target` / `update_comment` (`reseal_edit`); the web's is `sealEdit`.

The hash is **per epoch**, so a removed member cannot confirm by dictionary that a branch created after their removal exists. The cost: one ref's history spans several hash values across epochs. Readers resolve ref state from the decrypted `refName` over the reflog index `(repoId, $createdAt)`, as the v2 reader does today; a targeted lookup of one ref (`refState` index) is one query per epoch the reader holds, and rotations are rare.

## 5. Wrapping, anchoring and membership

### 5.1 The `repoKey` wrap

`wrapped` uses `encryptedFor` exactly as the contract declares (`ecdh-secp256k1-aes256-cbc`): shared key `SHA-256(parity ‖ x)` of `senderPriv · recipientPub`, random 16-byte IV, AES-256-CBC with PKCS#7. Implementations call the SDK helpers rather than re-implementing it: Rust `dash_sdk::platform::encrypted_for::{encrypt_property, decrypt_property, EncryptedPropertyEnvelope::read}`; TypeScript `sdk.encryptedFor.encrypt / decrypt / envelope` (evo-sdk `4.2.0-beta.7`, `WasmSdk.encryptDocumentProperty` etc.). They read the declaration from the contract, write `recipientKeyId`/`senderKeyId`, and refuse a wrong-shaped ciphertext.

The wrap plaintext is **47 bytes**, padded to 48, so `wrapped` is always **64 bytes** (16 IV + 48):

```
0x01 ‖ KCV_e(14) ‖ K_e(32)
```

CBC has no tag. The version byte and `KCV_e` are **error detection**: after decryption, recompute `KCV_e` from the recovered `K_e` (§2.2) and compare; a mismatch means wrong keys or corrupt bytes (`WrapUnreadable`), never a protocol violation. They do not authenticate the wrap; only the anchor check in §5.4 does. Widening `KCV` to 14 bytes costs nothing (the padded block was mostly padding) and makes an accidental false positive negligible.

Keys: the **sender** is the wrapping maintainer's identity key with purpose `ENCRYPTION` (the contract's `senderKeyId` reference demands it; `DECRYPTION`-purpose keys are refused by consensus); the **recipient** is the member's `ENCRYPTION` key named by `recipientKeyId` (the `memberId` reference requires purpose `encryption`). Both are `ECDSA_SECP256K1`, security level MEDIUM (the only level Platform allows for these purposes). A reader decrypts with its own `ENCRYPTION` private key and the sender's public key; the sender can read its own wraps back with its private key and the recipient's public key.

### 5.2 Encryption keys: derivation, custody, blast radius, rekey

Most identities have no `ENCRYPTION` key of their own. Adding one is an `IdentityUpdate` signed by the master key: `dg auth keys add --encryption`, or the web app's Settings → Members-only and private content ("Register a new key").

**The wallet's key.** Every DashPay sign-in (App Connect v2) delivers one more: the forge-user key, an `ECDSA_SECP256K1` / `ENCRYPTION` / `MEDIUM` key bound to forge-user, derived by the wallet from the seed (`docs/design/identity-synced-state.md` §2). It is a usable key too, ranked below the identity's own: **the usable key is the highest-id enabled `ENCRYPTION` `ECDSA_SECP256K1` key that is unbound or bound to forge-core (a primary key), else the highest-id one bound to forge-user.** An identity that has a primary key is read and written exactly as before; one that signed in only with a wallet needs no setup. Clients that predate this rule see no key for such an identity: they leave it out as a member without a key, and lose nothing. Webhook secrets keep the primary rule, since deployed relays read them.

**Derivation.** Where the identity comes from a seed, the encryption private key is derived under a hardened Forge-specific branch of the identity's key tree whose last element is a hardened **key index** `k'`: the exact path constants are fixed when `dg auth keys add --encryption` is implemented, but the invariant is normative: `k` starts at 0, every rekey uses `k+1`, and the path is hardened at every level, so a leaked key `k` gives no information about key `k+1` and a mnemonic restore can re-derive every key it ever had by walking `k` upward until it finds no matching public key on the identity. An identity created from a raw key gets a random encryption key and is told to back it up. Writers use the recipient's usable key (above) and record the id they used.

**Multi-device.** All devices of an identity share its encryption private key, so one wrap per member suffices. The browser vault (ux-dx-spec §2.3) therefore holds the encryption private key alongside the limited AUTH key: the limited key cannot decrypt anything. The encryption key cannot sign, so a vault compromise exposes reading, not writing.

**Blast radius, stated plainly.** ECDH is symmetric, so an identity's encryption private key decrypts **every wrap it received and every wrap it sent**. For a plain member that is every epoch of every private repo they belong to. For a maintainer it is additionally every epoch key they ever wrapped for anyone: a compromised maintainer encryption key exposes every repo they maintain. The UI says: "This key can read every private repo you're a member of, and every key you've handed out as a maintainer."

**Rekey flow** (`dg auth keys rotate --encryption`; the web app's Settings → Devices & keys → "Lost a device?" gives that command, and Settings → Members-only and private content adds the new key to a browser). Order matters:

1. Add the new encryption key `k+1` (master-key `IdentityUpdate`). Do **not** disable the old key yet.
2. For every repo where the identity is a **current maintainer** (its `maintainer` documents, via the `memberId` index): run the rotation of §5.5 with the new key as the self-wrap recipient (the new epoch key is wrapped to every member's highest enabled encryption key, the rotator's included).
3. For every repo where the identity is only a **writer**, or a member of a repo it does not maintain: nothing can be written; the client shows "ask a maintainer to rotate". Maintainers' clients detect it through the repair check in §5.6 (a wrap to a key that is now disabled, or a member with no wrap to an enabled key, fails the check) and rotate on their next visit.
4. Disable the old key `k` (master-key `IdentityUpdate`). From here, wraps to `k` are unreadable by this identity; the chain from any new-epoch anchor still reaches old content (§5.3).

A user who disables first and rotates later loses nothing (old epochs are reachable through the chain from any epoch they receive later) but is locked out until a maintainer rotates.

### 5.3 Epoch anchors and the current epoch

The **anchor** of epoch `e` is the first `config` document, by **`($createdAtBlockHeight, $id)`**, with `epoch = e` **whose `$ownerId` is a current maintainer** (`RoleOracle::current_role == Maintainer`), whether or not the reader can open it. `$createdAt` is written by the client (within a consensus tolerance) and is never used to order anchors; `$createdAtBlockHeight` is set by the network. **`$id` is compared as its raw 32 bytes** (lexicographically, as Platform orders identifiers), never as a base58 or hex string: base58 strings of 32-byte ids are 43 or 44 characters long, so string order and byte order disagree, and two clients (or a writer confirming it is first, §5.5 step 4) could pick different anchors at the same block height (vector `private_epoch__anchor_tie_by_raw_id_bytes_not_base58`). **For `e ≥ 1` a config counts only if it comes strictly after `stated(e − 1)` in that order**: the first config for `e − 1` (itself after `stated(e − 2)`), by anyone, that carries the commitment of `anchor(e − 1)` — the moment that epoch's key was first stated on chain. A config posted before the epoch below it had its key is never an anchor, whoever wrote it and whatever their role later becomes: no honest flow pre-posts (a rotation posts `n+1` after `n`'s anchor exists; a re-anchor is for an existing epoch), and this closes the whole family of pre-posted configs that would otherwise become anchors once the epochs below them fill in or their author is granted the maintainer role again (vectors `private_epoch__preposted_future_config_ignored`, `…__preposted_config_ignored_after_regrant`, `…__preposted_after_other_key_ignored`). It is measured from the key's first statement rather than from the selected anchor because `config` history is fixed while membership changes: re-anchoring epoch `e` (same commitment, later height) after its anchor's author is removed must not make epoch `e + 1` stop existing (`…__reanchor_of_middle_epoch_keeps_epochs_above`). `$createdAtBlockHeight` is set by consensus, so every node orders these configs the same way; at equal heights the raw-byte `$id` decides (`…__anchor_tie_at_same_height_after_prev_by_id`). `config` is maintainer-gated and non-deletable, so an anchor is a maintainer's durable statement "epoch `e` uses the key committed here"; the current-maintainer condition means that statement lapses with the maintainer's membership. A config **without `enc`** (the schema allows one: only `enc` requires `epoch`) states no key and is no candidate at all: never an anchor, never `stated(e)`, never an `EpochGap` (`…__config_without_enc_not_a_candidate`).

**Epochs are contiguous.** Epoch 0 exists when it has an anchor; epoch `e ≥ 1` exists when it has an anchor **and epoch `e − 1` exists**. A current maintainer's config for an epoch above the first missing number is not an anchor: the reader raises an **`EpochGap`** alert naming its author and ignores it, and its wraps and content are those of a non-existent epoch (vectors `private_epoch__epoch_gap_ignored`, `…__chain_with_skipped_epoch_number`, `…__chain_prev_epoch_without_anchor`). A config at a huge epoch number therefore cannot exhaust the epoch space (`…__huge_epoch_from_current_maintainer_is_a_gap`), and a since-removed maintainer's configs are no candidates at all (`…__huge_epoch_from_removed_maintainer_ignored`). The **current epoch** is the highest existing epoch, and a new epoch is always **current + 1**. The anchor of epoch `e ≥ 1` carries tag 8 `prevEpoch`, with **`prevEpoch = e − 1`** required, and, unless it is burned, tag 9 `prevEpochKey`: the previous epoch's key encrypted under the new one.

**Burned epochs.** A rotation may find that the key it must use for `n+1` has already reached someone outside the remaining members (its own earlier run's wrap, §5.5). It then wraps `K_{n+1}` to every remaining member (so any maintainer sees the burn and can finish it; nothing is ever sealed under a burned key), anchors `n+1` with tag 11 **`burned`** and **no `prevEpochKey`**, and at once rotates on to `n+2`. A burned anchor never carries the key below it: the burned key may sit with someone who never held `K_n`, and would hand it to them (`…__burned_anchor_has_no_prev_key`). The next anchor that is not burned carries `prevEpochKey` (the burned epoch's key) and tag 12 **`skipEpochKey`**: the key of the nearest epoch below the burned run that is not burned, so the chain steps over the run (`…__skip_key_walks_past_burned`, `…__consecutive_burned_skip`); epochs inside a run of several burned epochs stay unreadable through the chain, and nothing is sealed under them. An anchor whose `prevEpoch` is burned and that carries no valid `skipEpochKey` is `ChainBroken` (`…__missing_skip_key_chain_broken`). The flag of an epoch is the flag of its **anchor**; every config of a burned epoch carries it, so a re-anchor keeps it (`…__burned_flag_only_on_the_anchor_counts`). A burned epoch exists and is a link like any other (`…__burned_epoch_chain_walks`), but a link only: its `writeEpoch` is null, so nothing is written under it (`…__burned_epoch_not_writable`); content and manifests sealed under it are `Unreadable(Late)` and suspect unless their author is a current member (§8.2; `private_doc_open__content_under_burned_epoch_*`); and the repair check rotates past it while it is current, even when no non-member is wrapped (§5.6; `…__burned_current_requires_rotation`), so any maintainer finishes an interrupted burn. Clients show who anchored a burned current epoch.

**Removing a maintainer re-anchors first.** A maintainer cannot drop their **own** role while they anchor any existing epoch: their anchors would stop counting with it and nobody could re-anchor them first (only the repo owner can delete a maintainer document, and the owner anchors epoch 0), so every epoch from the lowest of theirs up would stop existing; the client refuses. Every epoch whose anchor that maintainer wrote would otherwise stop existing (or fall to another config), rolling the current epoch back to one a previously removed member may hold. Before deleting a maintainer's role, the remover posts, for each such epoch it can read, a config sealed under the same key that **repeats the anchor's burned flag and chain link** (`prevEpoch`, `prevEpochKey`, `skipEpochKey`), so the next anchor by `($createdAtBlockHeight, $id)` among the remaining maintainers carries the same commitment. It then checks the outcome on a proof-verified read with the leaving maintainer's statements taken out: every epoch up to the surviving current one must keep its anchor commitment, its burned flag and its chain link (`COMMIT(prevEpochKey)` equal to the post-removal anchor of `e − 1`), and every key the remover held must still be readable; otherwise the removal is refused and nothing is deleted. Epochs the remover cannot read are dropped only when the leaving maintainer anchored every one of them, none the remover can read lies above them, and no maintainer who stays wrote or received a wrap for any of them — not counting the leaving maintainer's own wraps, which stop counting with the role (wrap rows are public, so this needs no keys; a remover whose own wrap lags must not drop an epoch another maintainer holds): they stop existing under contiguity, and the next rotation takes the lowest of their numbers again. Members who stay and hold a wrap for a dropped epoch are named as losing its content. The removal is refused before anything is written when an unreadable epoch the leaving maintainer anchored lies below a readable one, or when the remover cannot read the epoch that survives as current (the removal's rotation must chain from it): a maintainer who holds it wraps it to the remover first. Before the check, the remover wraps to itself every epoch it holds only through the leaving maintainer's wraps; when the refusal comes from another current maintainer's config taking over an anchor, the client names that maintainer. **Adding a maintainer must not change any anchor**: a returning maintainer's configs from an earlier role would count again and could come first, so the client resolves the anchors with the new maintainer included and refuses if any anchor or the current epoch would change ("this identity can't be made maintainer again: grant writer, or use a new identity"). Their configs for epochs above the current one never count (they predate the epoch below them being stated, see above). Because `config` is newest-wins, an anchor also repeats the current `defaultBranch` and `protectedPatterns`. Epoch 0's anchor is the repo's first `config`, written in the same session as `repo` and the owner's `maintainer` document.

**Chain walk.** Older epochs are reached **only** through the `prevEpochKey` chain starting from an existing (current-maintainer) anchor the reader can open: from `e`, decrypt the anchor, stop at a burned anchor, else take `(prevEpoch, prevEpochKey)`, require `prevEpoch = e − 1` (`…__chain_prev_epoch_must_be_e_minus_1`), derive `COMMIT_prevEpoch` from `prevEpochKey`, and require that it equals the commitment in **the anchor of `prevEpoch`** (again the first current-maintainer config for that epoch). If that anchor is burned, take `skipEpochKey`, find the largest `s < e − 1` whose anchor's commitment it matches, require that anchor not to be burned, and continue from `s`. If `prevEpoch ≠ e − 1`, a commitment differs, or a needed `skipEpochKey` is missing or matches no epoch that is not burned, the walk stops there with a `ChainBroken` alert naming the anchor's author; nothing below is readable through that chain. An epoch with no anchor (all its configs were written by since-removed maintainers) is not an epoch: its documents and packs are `Unreadable(NoKey)` to everyone and the UI shows maintainers "n documents under an unrecognised epoch".

Writers **never write under an epoch without an anchor**, and re-read the repo's anchors (a proof-verified read of all `config` documents for the repo; they are few) **before every write** — a client that caches keys across one command (to read once) still resolves them afresh for each sealed write, so a prompt or a long import never seals under an epoch a rotation superseded meanwhile, so a rotation that landed since the last write is picked up. Readers **never accept a wrap whose key does not match an anchor** (§5.4).

### 5.4 Reader rule for `repoKey`

A client holding identity `I` accepts a `repoKey` `w` for `(repoId, e)` iff:

1. `w.memberId = I` and `w.recipientKeyId` names an encryption key `I` holds (enabled or not: a wrap to a since-disabled key still opens history);
2. **`w.$ownerId` is a current maintainer** of the repo. A wrap written by an identity that is no longer a maintainer is ignored, even though the gate admitted it at the time; the removal of a maintainer withdraws every key statement they made, which is what makes rotation on maintainer removal effective (a removed maintainer could otherwise pre-post wraps and anchors for `n+1`). This rule says whose wrap a client **accepts**, not who **holds** a key: the repair check asks the second question and counts more (§5.6);
3. epoch `e` exists (§5.3);
4. unwrapping yields version `0x01` and a `KCV_e` that matches the recovered key (else `WrapUnreadable`);
5. `COMMIT_e` derived from the recovered key equals the commitment carried by **the anchor** of `e`.

If (5) fails, the client raises a **`KeyMismatch` alert** naming `w.$ownerId`: a maintainer gave this member a key that is not the epoch's key (a split view, or a race loser's leftover wrap). The client **never** looks for a later config that the wrong key does open; the anchor is the anchor. When several accepted wraps exist for `(I, e)`, at most one key can pass (5), so they cannot disagree; a second wrap whose key differs is the alert case above. The readable epochs are the union of accepted wraps and the chain walk from each. Vectors: `private_epoch__*`.

Consequence to note in the UI: if every wrap a member ever received came from since-removed maintainers, and no current maintainer has rotated since, the member reads nothing until the repair check (§5.6) runs on a maintainer's client. This is the price of C1 and is acceptable because a maintainer's removal always triggers a rotation (§5.5).

### 5.5 Rotation and membership changes

**Add member.** Requires the member to have an enabled `ENCRYPTION` key. Write the `maintainer`/`writer` document, then one `repoKey` for the **current** epoch (two transitions). Past epochs come from the chain.

**Remove member** (maintainer, or a writer document of any role: writer, triage or reader; the owner included). Delete the membership document, then rotate:

1. Re-read the anchors; let `n` be the current epoch (burned or not: a burned `n` still chains). Draw `K_{n+1}`, or reuse the key of this maintainer's own standing self-wrap for `n+1` (the journal, below).
2. Post `repoKey` wraps for `n+1` to every **remaining** member's highest enabled encryption key, **self first**.
3. Post the anchor `config` for `n+1` (current config fields + `prevEpoch = n`, `prevEpochKey = K_n`, `enc` version `0x02` with `COMMIT_{n+1}`). This is the commit point.
4. Wait for a proof-verified read at a block height ≥ the anchor's `$createdAtBlockHeight` that lists the repo's configs with `epoch = n+1`; confirm yours is first by `($createdAtBlockHeight, $id)` among those written by current maintainers. Only then does this client write content under `n+1`. (Anything committed at or before that height is visible in that read, so an earlier anchor cannot appear later.)

Cost: `members + 1` transitions, one per state transition (batch cap 1), shown before confirming. Nothing already written is re-encrypted: the removed member could already read it, and rewriting refs would only churn the reflog. The product says so in the words of ux-dx-spec §9.

**Concurrent rotations.** Two maintainers both rotate to `n+1` with different keys. The unique index `(repoId, memberId, epoch, $ownerId)` lets both post wraps. Step 4 decides: the earlier `($createdAtBlockHeight, $id)` anchor **by a current maintainer** is the anchor; the other maintainer sees in step 4 that they lost, checks that the winner's `$ownerId` is a current maintainer (if not, the "winner" is no anchor at all and the loser is in fact first), discards its journal entry and posts nothing more. Its wraps for `n+1` remain on chain and fail check (5) for their recipients, who see a `KeyMismatch` alert naming the loser; the loser's client, on its next visit, sees the same and shows "you posted a superseded key; nothing to do". The winner wrapped for every remaining member, the loser included. Whether the two removals composed correctly is then settled by the repair check below.

**Crash between steps 2 and 3**: `n+1` has wraps and no anchor, so it does not exist and no one writes under it. The rotator's own self-wrap for `n+1` is the journal (it is posted first, and the unique index `(repoId, memberId, epoch, $ownerId)` keeps it, so it is the only key `n+1` can have for this maintainer): unwrapping it recovers `K_{n+1}`, and the rotation resumes with it. Epoch numbers are contiguous, so there is no other number to move to.

**Burn.** If that key may have reached someone outside the remaining members — any of this maintainer's wraps for `n+1` to such an identity is visible, or the rotation removes a member and an earlier run's key for `n+1` exists at all (a lagging read may hide that run's wrap to the member being removed) — the rotator:

1. wraps `K_{n+1}` to every remaining member (a member it cannot wrap is skipped), then posts the anchor of `n+1` under that key with tag 11 `burned`, `prevEpoch = n` and no `prevEpochKey`;
2. waits for a proof-verified read listing `n+1`'s anchor, as in step 4, and checks it is its own (author and commitment). If another maintainer's anchor for `n+1` came first, theirs stands: the rotator posts nothing more and reports that it lost, and the repair check (§5.6) settles the rest;
3. otherwise rotates to `n+2` (steps 2–4) with `prevEpoch = n+1`, `prevEpochKey = K_{n+1}` and `skipEpochKey` = the key of the nearest epoch below `n+1` that is not burned (`K_n`, unless `n` was burned too), wrapping only the remaining members.

A crash after (1) leaves a burned current epoch, which the repair check rotates past on any maintainer's next visit: every remaining maintainer holds its key and can read the key below it. A resumed epoch whose standing wrap to a member cannot be replaced (they changed keys since) is burned the same way, since a wrap cannot be replaced within an epoch.

**Orphan hazard.** A maintainer who posts an anchor for `e` and then loses the key before wrapping anyone leaves `e` unreadable to all but themselves. Self-first wrapping in step 2, before the anchor in step 3, makes this require two independent failures; the repair check makes it visible.

### 5.6 The repair check (every maintainer client, on every visit)

After loading a private repo's membership, `repoKey` and `config` documents, a client whose identity is a current maintainer computes, for the current epoch `n`:

- `wrapped(n)` = the set of `memberId`s with an accepted-shape wrap for `n` from a current maintainer (checks 2–3 of §5.4, no decryption needed; for other members the client cannot open the wrap, and does not need to);
- `held(n)` = `wrapped(n)`, the author of every config for `n` that carries the commitment of `anchor(n)` (they **stated** `K_n`, so they have it, wrapped to themselves or not), and the `memberId`s of every wrap for `n` whose author, **a maintainer or not by now, had `K_n`**: they stated it, or the wrap's `$createdAtBlockHeight` is above the block height of `stated(n)` (§5.3). A wrap row with no block height counts as above it;
- `members` = current `maintainer` ∪ `writer` holders (a `writer` document of any role: writer, triage or reader, forge-v2.md §2.1);
- `enabledKeyOf(m)` = whether the `recipientKeyId` used for `m`'s wrap is still an enabled key on `m`'s identity.

The check passes iff `n` is not burned, `held(n) ⊆ members`, **and** every `m ∈ members` has a wrap for `n` from a current maintainer to an enabled key. A burned `n` raises `RotationRequired` with an empty member list. While `held(n) ⊄ members`, `writeEpoch` is null for every reader: nothing is written under a key a non-member holds until the rotation lands (vector `private_epoch__rotation_required_when_wrapped_non_member`). Otherwise:

- an identity in `held(n)` that is not a member (a removed member whose removal never got its rotation, one who slipped through concurrent rotations, or a wrap posted by a maintainer to an outsider), **or a burned current epoch** (§5.3) → **rotate** (§5.5 steps 1–4) whenever the check says so, excluding the non-members if there are any, with the cost shown and confirmed: another maintainer's burn is not paid for silently; `dg` does it on the next command that touches the repo and prints what it did; the web app does it on the next visit and shows "rotating the repo key: bob still had the current key";
- a member with no wrap to an enabled key (added by a maintainer who crashed after the membership write; or the member rekeyed, §5.2) → wrap them for `n` (one transition each), no rotation needed.

**Why `held(n)` counts former maintainers.** A maintainer who rotated made `K_n` and wrapped it to themselves; if they are removed and the removal's rotation does not land, their own wrap is no longer a current maintainer's, yet they still hold the key everyone writes under (`…__rotation_required_when_former_maintainer_made_the_key`, `…__former_maintainer_made_the_key_without_own_wrap`, `…__former_maintainer_wrap_after_statement_requires_rotation`). The two conditions say when the author had `K_n`, and no more: a maintainer cannot state or wrap `K_n` before it exists, so what they posted for `n` in advance, or under a key that lost the race, is ignored (`…__former_maintainer_preposted_wrap_ignored`, `…__former_maintainer_other_key_ignored`). Once they are no longer a maintainer they can write neither document, so a former maintainer can cause at most the one rotation that takes the key from them, never one per epoch. It is measured from `stated(n)`, not from the anchor, so a re-anchor does not move it (`…__former_maintainer_wrap_counts_from_stated_height`). Their wraps still never count as a member's own (§5.4, `…__former_maintainer_who_stays_a_member_no_rotation`). A client without this rule keeps writing under such a key while one with it refuses to, until a maintainer rotates; after that both agree.

`dg doctor` reports the same. The check is a pure function over flattened rows (vector `private_epoch__rotation_required_when_wrapped_non_member`, `…__missing_wrap_repaired_without_rotation`).

## 6. Threat model

| Adversary | Has | Learns / can do | Defence |
|---|---|---|---|
| Storage provider (bucket, gateway, pinning service, Platform chunk reader) | every sealed artifact | sizes, timing, access patterns (which segments a browser fetches, so which objects are hot); can withhold or corrupt | AES-GCM tags + `packHash` + OID check after inflate; the pack reader rule tries other copies; content unreadable |
| Platform observer (any node, any indexer) | every document | the §7 table; can post plaintext or garbage into un-gated types | AD-bound AEAD; the well-formedness rule hides garbage; the gate on `repoKey`, refs, packs, config |
| Removed member (writer) | every key up to their removal epoch; all sealed bytes | everything written before rotation, forever; `refNameHash` dictionary for old epochs; sizes/timing after; can still write plaintext-namespace documents (un-gated types) under their own `$ownerId` | new epoch per removal; per-epoch ref keys; late-content rule (§8.2); stated plainly in the UI |
| Removed maintainer | all of the above, plus pre-posted `repoKey`/`config` for future epochs | tries to define `n+1` before the real rotation, or to hand the old key to outsiders | anchors and wraps count only from **current** maintainers (§5.3, §5.4); a removed maintainer's pre-posts are inert; late-content rule |
| Current malicious maintainer | the key; may write anchors and wraps | can wrap to anyone (consensus cannot stop it); can attempt a split view (different keys to different members) | out of scope for content: a current maintainer is trusted with it by definition; split views are detected (key-committing anchors, `KeyMismatch`/`ChainBroken` alerts name the author) and every wrap is attributable |
| Reader (a `writer` document with role 3) | the key | can read and leak everything from its grant on; can write only un-gated types (issues, PRs, comments, reviews), sealed; its approvals do not count | revoke + rotate, like any member |
| Malicious writer (member with `writer`) | the key; can write refs/packs/manifests | can push garbage packs or malformed `enc`; cannot wrap or rotate | pack verification; malformed documents skipped and counted; revoke + rotate |
| Compromised encryption key (browser vault, laptop) | the identity's encryption private key | reads every wrap that identity received **and sent** (§5.2), until the key is disabled and every affected repo rotated | vault encryption (passkey PRF / Argon2id), auto-lock; the rekey flow of §5.2; the repair check |
| Outsider posting into the namespace | nothing | can post plaintext or ciphertext under their own `$ownerId` to `issue`/`patch`/`comment`/`review` | AD binds `$ownerId`, so their bytes never decrypt as a member's; clients show only documents that decrypt (§8) |

Not defended: traffic analysis, the browser's or OS's memory, a malicious web-app build (roadmap D-C / IPFS build), and Platform itself being wrong about `$ownerId` or block heights.

## 7. Metadata that stays visible

| Visible to everyone | Where |
|---|---|
| The repo exists, its `name`, `displayName`, `description`, `topics`, owner, `forkOf`, creation time | `repo` (plaintext by design: the slug is the URL) |
| Member list and roles, when each joined | `maintainer`/`writer` documents |
| Epoch numbers, when each rotation happened, who rotated, who was wrapped and to which key id; that an epoch number exists (not whether it is burned: tag 11 is inside `enc`) | `repoKey`, anchor `config` |
| Number and timing (ms and block height) of ref updates, pushes, issues, PRs, comments, reviews; who wrote each (`$ownerId`) | every document |
| **Commit-level equality oracles**: `refUpdate.newOid`/`prevOid`, `packManifest.tips`, `patch.headOid`, `review.commitOid`, `comment.commitOid`. Anyone who already knows a commit hash can confirm the repo contains it (and roughly when). Commit *contents* stay hidden; git commit ids are not preimage-resistant hiding of content that is public elsewhere | plaintext fields the rules need |
| `force`; event kinds (close, merge, label added, milestone set…), so *that* a label was added or a review dismissed, and when and by whom. The event's `value` (the label or milestone name, the dismiss reason, the assignee, the retarget base) is sealed in `enc` (TLV 15, bound to `targetId`); an event without a value (close, reopen, merge, draft…) carries no `enc`. **An assignee stays visible**: an assign / unassign also names the identity in the plaintext `refId` (the `addressee` index behind "assigned to me", platform-parity-spec §1.2), so sealing its `value` hides nothing there | `event`, `authorEvent` |
| Which updates share a ref name within an epoch (equal `refNameHash`); which PRs target the same base within an epoch | `refNameHash`, `baseRefNameHash`, `sourceRefNameHash` |
| `patch.sourceRepoId` (which fork a PR comes from, so the fork's membership and activity); `patch.patchManifestHash` (a pointer to a sealed manifest in the fork: a ciphertext hash, not a content oracle) | `patch` |
| Sealed artifact sizes (`sizeBytes`), object counts (`objectCount`), chunk counts, `supersedes`, storage URIs; inside the sealed file, the header's `epoch` and exact `plaintextLen` | `packManifest`, sealed header |
| Approximate plaintext length of every encrypted field (ciphertext − 29, or − 61 for config) | `enc` length |
| Issue/PR numbers, comment targets, `replyTo`, review `verdict`, inline comment `line`/`side`/`startLine` (the `path` is encrypted, §4.3) | plaintext fields |
| When an imported document was created at its source (`imported.createdAt`); its author handle and source URL are sealed (tags 13, 14) | `imported` |
| Review structure and edit times (docs/design/review-parity-spec.md §3): `$updatedAt`/`$updatedAtBlockHeight` (when an issue, PR or comment was last edited); `comment.reviewId` (which review a comment belongs to), `review.commentCount`, `patch.draft`; `event`/`authorEvent` `refId` (the resolved thread's root comment, a requested reviewer's identity, a dismissed review, an assignee) and `oid` (a `headUpdate`'s new head, another commit-equality oracle); `policy` (required approvals, approver role, checks, merge methods) | plaintext by design; none carries a path or free text |
| A sealed release's revisions: that one exists, when, by which maintainer, under which epoch; which revisions of one epoch share a tag (equal keyed `tagName`); the `enc` length; its kind-4 asset manifest's size and timing, and its sealed asset objects' sizes. The tag, name, notes, flags, target commit, provenance and asset list are sealed (§16.6) | `release`, `packManifest` kind 4, storage |
| `label` definitions (`name`, `color`, `description`), `checkRun` (`name`, `summary`, `detailsUrl`), `webhook.url` | **not encrypted in this release** (§13). A label put on an issue is sealed, but a repository that also publishes its label **definitions** publishes the vocabulary: the event value hides *which* label an issue carries, not which labels exist. The importer therefore leaves definitions out of a private destination unless `--include-label-definitions` |

Sizes are not padded. Padding to buckets would cost real credits at 27,000 credits/byte for little gain against an adversary who sees timing anyway. The Verification card says so: for a private repository, or a public one with members-only content, its "Private content" / "Members-only content" row states what is encrypted and that "Sizes and timing are visible" (`forge-web/lib/view/trust.ts`, `derivePrivacy`). The row is a disclosure, not a check: it carries no state and never changes the card's headline. On a network without the Forge contracts it reads "Not deployed".

## 8. Well-formedness and the read path

### 8.1 `open_content`

The well-formedness rule (rules v2) stays pure and changes in one place: `comment.path` becomes a **content field** of `ContentKind::Comment` (plaintext fields: `body` required, `path`), so a private comment carrying a plaintext `path` is malformed. Otherwise a private document is well-formed iff it has a non-empty `enc`, an `epoch`, and no plaintext content field. Since public repositories may hold members-only content (§17) the rule is two predicates: `content_well_formed` (issues, patches, comments, reviews, event values; vectors `well_formed__*`, `content_well_formed__*`), which in a public repository also admits `enc` v0x03 and v0x04, and `git_plane_well_formed` (the settings fold and the ref fold; vectors `git_plane_well_formed__*`), which admits no `enc` at all. This design adds a key-dependent layer, `open_content(doc, keys, epochs) → Readable(fields) | Unreadable(reason) | Malformed`:

1. `len(enc) < 29`; or `enc[0]` not `0x01` (non-config) / `0x02` (config); or a config `enc` shorter than 61 → `Malformed`.
2. `epoch` does not exist (§5.3) → `Unreadable(NoEpoch)`; exists but the reader holds no key → `Unreadable(NoKey)`.
3. Config only: `COMMIT_epoch` from the reader's key ≠ `enc[1..33]` → `Unreadable(CommitMismatch)` (alert if the document is the anchor, §5.4).
4. AES-GCM under `K_doc,epoch` with the §4.4 AD fails → `Unreadable(BadTag)` (a tampered document, an outsider's bytes, or a copy-paste).
5. TLV parse fails per §4.3 → `Malformed`.
6. Ref-name hash check per §4.5 fails → `Malformed`.
7. The late-content rule of §8.2 applies → `Unreadable(Late)`. (A reading layer that sees `BadTag` or `CommitMismatch` on a document, or a segment-tag failure on an intact sealed pack, dated before `stated(e)` — when the epoch's current key was first stated, §5.3 — reports it as `Unreadable(EarlierUse)`: sealed under an earlier use of the epoch number, whose epochs stopped existing with a maintainer's removal, not tampering. A malformed or truncated pack is still `SealedPackCorrupt`.) A document without `$createdAtBlockHeight` (required by the schema, §13) cannot be judged and is `Malformed`, never assumed early. A member `event` skips this step: it is gated at consensus to current maintainers and writers, so a removed member cannot write one under any key, and its schema does not carry `$createdAtBlockHeight` (vectors `private_doc_open__event_not_judged_late`, `…__event_without_height`). An `authorEvent` does **not** skip it: consensus gates it to the author of its issue or PR (`ownerRefersTo`), not to members, so a removed member keeps writing them on their own issues and PRs under the keys they held. Its schema carries no `$createdAtBlockHeight` either, so a sealed `authorEvent` without one is judged as written after every cut-off: under a superseded or burned epoch, one whose `$ownerId` is not a current member is `Unreadable(Late)`, and one that does carry a height is judged by it (vectors `private_doc_open__author_event_*`). A removed member's sealed author values from before the removal are hidden with it; the event itself (its kind, `refId` and `oid`) still stands. A plaintext `authorEvent` (a public repository's, from a fork author who was never a member) is not sealed and is not judged. A sealed `release` skips its height clause on the same grounds as an `event`, and keeps its burned clause (§16.4).

Every other rule (folds, approvals, ref resolution) runs over `Readable` documents only. A member `event` is **always kept**: its kind and `refId` are plaintext and member-gated, so a close, a merge mark or a review dismissal counts whatever happens to its value. Only its `value` depends on the read: one sealed in `enc` is opened in place (TLV 15), and dropped when it does not open (`Unreadable` for this reader); a plaintext `value` next to `enc` is dropped too, the sealed one being the only one that counts. A plaintext `value` on its own was written by a client from before event sealing: consensus admits `event` only from a current member, so it is authentic member data, and it is kept and shown marked "not encrypted". An empty value is no value. The value-driven fold arms (label, assign, milestone, retarget) do nothing without a value; a dismissal still dismisses, without its reason. Readers report how many values were not readable and how many were plaintext (`dg … view` `hiddenEventValues` / `plaintextEventValues`; the web shows a note). The UI hides `Unreadable` and `Malformed` documents and shows maintainers the count (ux-dx-spec §9). A `review` whose `enc` is unreadable still has a plaintext `verdict` and `commitOid`. In a **private** repository it is **not** counted, which keeps a non-member's approval from ever being tallied by accident, in line with `count_approvals` taking well-formed input. In a **public** repository a members-only review that carries `asMember` **is** counted for every reader, opened or not (§17.4): the verdict is plaintext and `memberVerdict` admits a member verdict only with the proof, so members and outsiders count it alike; one without the proof is a stranger's and is not counted.

For sealed artifacts the equivalent is §3.5; a `SealedPackCorrupt` copy is a copy that failed verification in `select_pack_copy` / `v2_pack_list` (`verified = Some(false)`).

### 8.2 Late content under a superseded epoch

A removed member keeps `K_n` and may keep writing documents under `n` (un-gated types), or may have queued packs. The member-gated `event` is outside the rule (§8.1 step 7): consensus refuses it from a removed member. An `authorEvent` is inside it: consensus admits one from the target's author, member or not. Let `next(n)` be the smallest existing epoch greater than `n`, and **`H` the block height of `stated(next(n))`** (§5.3): the `$createdAtBlockHeight` of the first `config` for `next(n)`, by anyone, that comes after `stated(n)` and carries the commitment of `next(n)`'s anchor — the moment `next(n)`'s key was first stated on chain. `H` is never above the anchor's own height (the anchor is such a config); an anchor whose `enc` carries no well-formed v0x02 commitment matches no other config, so `H` is its own height. A document or manifest with `epoch = n` (for a manifest: the sealed header's `epoch`) and `$createdAtBlockHeight > H + GRACE_BLOCKS` is `Unreadable(Late)` **unless its `$ownerId` is a current member** (`RoleOracle::current_role` is `Some`). `GRACE_BLOCKS = 240` (`FORGE_RULES_V2`; roughly a quarter of an hour of Platform blocks, enough for a client whose last anchor read predates the rotation to finish a push). Content under `n` from before `H + GRACE_BLOCKS` is shown to everyone who can decrypt it, as before. Content under a **burned** epoch (§5.3) is `Unreadable(Late)` at any height unless its `$ownerId` is a current member: nothing is ever written under a burned epoch by an honest client that knew it was burned.

**Why `stated`, not the anchor.** The anchor is re-selected whenever membership changes: when the maintainer who anchored `next(n)` is removed, a remaining maintainer re-anchors it (§5.3: same commitment, later height), and any maintainer may post a further config for the same key at any time (every config repeats the current settings, and `config` is newest-wins). Measured from the selected anchor, each of these would move `H` later, reopening the window in which a removed member's content under `n` is shown, and even re-legitimising content already hidden as `Late`. `stated(next(n))` is fixed by history: `config` is immutable, non-deletable and maintainer-gated at consensus, its `$createdAtBlockHeight` is set by the network (no one can backdate it), and a later config repeating the same commitment does not change which one came first. Only configs carrying the anchor's commitment count, so a config for `next(n)` under another key (a race loser's, a since-removed maintainer's pre-post, an earlier use of the epoch number) moves `H` neither earlier nor later: nobody can pull the cut-off forward over honest content without the epoch's actual key. The reader already fetches every `config` of the repo to select anchors, and the commitment is plaintext (`enc[1..33]`, §4.2), so `H` costs no read and no key, and every reader computes the same `H`. A config without `enc` states no key and never counts (§5.3). Wraps are not used: a wrap for `next(n)` also states the key, but only its recipient can check which key, so readers would disagree, and a crashed or losing run's wraps would pull `H` forward by any amount. An honest rotation posts its wraps (one transition per remaining member) just before the anchor; with many members that span can exceed `GRACE_BLOCKS`, which only means that a removed member's content in it is shown, as it always was (vectors `private_epoch__reanchored_next_epoch_keeps_first_height`, `…__burned_next_epoch_reanchored_keeps_first_height`, `…__late_cutoff_ignores_other_key_config`, `…__config_without_enc_not_a_candidate`, `private_doc_open__late_cutoff_from_stated_height`, `…__issue_edited_after_stated_height_late`). The same holds for a burned `next(n)`: its re-anchor repeats its commitment and flag, so `H` stays where the burned key was first stated.

What `H` does not survive is a change of `next(n)`'s **key**, which rewrites the epoch for everyone. It happens in two ways, both driven by a current maintainer, and current maintainers are trusted with content (§6): the anchor's author is removed without the re-anchor §5.3 requires (a client that bypasses the removal check), so a different-key config becomes the anchor; or `next(n)` is dropped at a maintainer's removal and its number reused by the next rotation (§5.3), so the epoch that fixed `H` no longer exists. Either way `H` becomes the new key's first statement, and may move later; the old rule behaved the same. `H` moves **earlier** than the anchor only when a config carrying the same commitment was posted before it: the intended case is the anchor's own earlier statement by a since-removed maintainer; otherwise someone had to post a key before its own rotation did (a maintainer re-posting another run's key, or a resumed journal key reused for a number another maintainer's anchor once held). That errs towards hiding: only non-members' content under `n` is affected, and current members' content is always shown.

**Edits are judged too.** `issue`, `patch` and `comment` are replaceable, and a replace keeps `$createdAtBlockHeight`, so the rule also reads `$updatedAtBlockHeight` (required on those three types by the review-parity forge-collab and set by the network on every replace): a document whose `$updatedAtBlockHeight > H + GRACE_BLOCKS` under a superseded epoch `n` is `Unreadable(Late)` on the same terms, unless its owner is a current member. Without this a removed member could keep rewriting their own earlier documents under the old key. A document created in time but edited late is `Unreadable(LateEdit)`, not `Late`: a replace keeps only the newest text, so the original cannot be shown instead, and the reader says "edited after its author was removed; the original text is gone" rather than let the document vanish silently (vectors `private_doc_open__issue_edited_*`, `…__issue_created_late_and_edited_is_late`). A patch is the exception to "re-seal under the current epoch" (§4.5), and an honest author who is a current member is covered by the member exception.

Writers re-read anchors before every write (§5.3), so an honest client rarely writes late; if it does (a long push straddling a rotation), its content is still shown because it is a current member. A reader that sees a **sealed pack whose header epoch is older than the epoch that was current at the manifest's block height** (epoch `e` is current from the height of `stated(e)`, not of its selected anchor, for the reason above) flags the manifest as suspect, and so does a sealed header naming a burned epoch: the UI shows it to maintainers as "uploaded under an old key", and it is read only if its uploader is a current member.

## 9. UX constraints (ux-dx-spec §9) and how the design meets them

- **Create**: `visibility` immutable; the CLI/web refuse to create a private repo unless the creator's identity has an enabled `ENCRYPTION` key, and write `repo` + `maintainer` + anchor `config(epoch 0)` + a self-`repoKey` in one session. The four facts in the confirmation map to §7 and §5.5.
- **Add member**: the app looks up the identity's enabled `ENCRYPTION` keys; none → Add is disabled with the spec's message. Two transitions (`~0.0006 DASH`).
- **Remove member**: the verbatim warning; then delete → wraps (self first) → anchor → confirm; cost `members + 1` writes shown beforehand. The members list reads the current epoch and its anchor's block time/`$ownerId` for "key epoch 3 · rotated 2 d ago by alice".
- **Repair and alerts** (new): "rotating the repo key: bob still had the current key" (§5.6); "alice gave you a key that isn't this repo's key (epoch 3)" (`KeyMismatch`); "the key chain is broken at epoch 2 (anchor by carol)" (`ChainBroken`); "n documents under an unrecognised epoch". Alerts are shown to the affected member and to maintainers; they never silently downgrade.
- **Reading**: the lock chip names the epoch the view decrypted with; hidden-document count from §8, split into "not encrypted for this repo", "wrong or missing key" and "written after the key was rotated".
- **Outsiders**: no decrypted string renders; §6.3's private state comes from `repo.visibility` and the absence of a usable wrap.
- **CLI**: `git clone dash://…` looks up the keychain identity's encryption key; missing → a new error code (§13) `private repo: your identity has no encryption key · fix: dg auth keys add --encryption`. Unwrap failure, `KeyMismatch`, `ChainBroken`, "rotation pending", "sealed pack corrupt" and "late content" get their own codes.
- **Rekey**: `dg auth keys rotate --encryption` and the web equivalent run the §5.2 flow and list the repos rotated and the repos where a maintainer must act.

**Performance.** Browser AES-GCM through WebCrypto runs at hundreds of MB/s; a blob view decrypts ≤ 5 segments (≈ 80 KiB) in well under a millisecond of CPU, dominated by network. Subkeys are derived once per epoch and cached in the session (never persisted outside the vault). The in-browser fallback clone decrypts packs streaming into the IndexedDB pack store, segment by segment, without holding a sealed copy. In Rust, `PackCipher::seal/open` gain streaming variants over `Read`/`Write` so multi-hundred-MB packs are not held twice in memory.

## 10. Libraries

**Rust** (`forge-core`; the SDK stays confined to `forge-core::platform` per the style guide): `aes-gcm = "0.10"` (with `aes` on AES-NI), used as a plain AEAD with the §3.2 nonce built by hand: **not** `aead::stream` (its nonce layout and final-flag convention differ from ours and from the TypeScript side, which has no such helper). `hkdf = "0.12"` (shares `hmac 0.12`/`sha2 0.10`, already present), `getrandom`/`rand_core` for `K_e` and the `rnd(32)` inputs of §3.6. ECDH + AES-CBC wrapping goes through `dash_sdk::platform::encrypted_for` (already a dependency), so no direct `k256`/`secp256k1` use in forge-core. `zeroize` on key material.

**TypeScript** (`forge-web`): `crypto.subtle` for AES-GCM, HKDF, HMAC and SHA-256 (the app is served over HTTPS/localhost, so a secure context is guaranteed). `K_e` is imported once as a **non-extractable** HKDF base key; `K_doc,e`, `K_pack,e,f`, `K_ref,e`, `K_tag,e` and `K_hedge,e` are derived with `deriveKey` as non-extractable `AES-GCM`/`HMAC` keys, and only `KCV_e`, `COMMIT_e` (which must be compared as bytes) and `prevEpochKey` (which must be re-imported) go through `deriveBits`/raw bytes. `@noble/hashes` (present) for HMAC/HKDF in tests and for parity checks; it must produce identical bytes. Wrapping through `@dashevo/evo-sdk` pinned to the exact version `4.2.0-beta.7` (no range specifier) via `sdk.encryptedFor.encrypt/decrypt/envelope`. No `@noble/ciphers`, no `@noble/curves` in the app path.

Specific-people letters and version-0x02 artifacts (§3.7, §4.1) do not go through the SDK's `encryptedFor` helpers, which need a declared property and draw their own IV: Rust uses `platform_encryption` through `forge_core::envelope` (one ECDH per key pair, `envelope::SharedKey`), TypeScript `@noble/secp256k1` `getSharedSecret` (already in the app path; the SHA-256 is over the whole compressed point) and WebCrypto AES-CBC. Both harnesses open every vector slot through the SDK's own decrypt (rs-sdk `decrypt_property`, the evo-sdk facade) with the `repoKey.wrapped` declaration as a carrier, so any drift of the scheme fails a test.

Both stacks are validated against §11 before either ships; a byte difference between them is a release blocker.

## 11. Conformance vectors

New vector cases in `forge-contracts/vectors/` with `"rules": "v2"`, one file per case, dispatched by `case`. Fixed inputs used throughout: `repoId = 0x11×32`, `$ownerId = 0x22×32`, `K_0 = 00 01 … 1f`, `K_1 = 20 21 … 3f`, `nonce = 000102030405060708090a0b` (through the test-only constructor of §3.6). Expected outputs below were produced independently in Python (`cryptography` 44, HKDF/HMAC/AES-GCM/AES-CBC; secp256k1 by hand) and are the values both implementations must reproduce.

**`private_kdf`** (input: `repoId`, `K_e`, `e`; output: subkeys):
- `PRK_0 = 74b9ee840de5d5a97a0a075fb825e319f4f1fd18e73809ef1dd0cd89fe5921b5`
- `K_doc,0 = 0f21a88819aca66526d4965dcd7854ba141266e080d843b25b79e49cda40ee39`, `K_ref,0 = 6141d2b714c98c85bd535dee436535c7c9c27e91bed3a9cb5d6e7517dffa629e`, `KCV_0 = 7cab1ab77a4b34d31fa6ef954054`, `COMMIT_0 = 2ae6cfc9c4d7f570f56f946332e8d950b2f39d4d3c8c60b7a33d8275ebf3e584`
- `K_doc,1 = 88011c08c79c9c87dba7ba9a464ce66c8c057a4b42e7d29d54e1a98087aa94c2`, `K_ref,1 = e4afad398b71356f3f6955487651500e127071fb4774ea234b85036f4cbed895`, `KCV_1 = 52533798d0b561eddfe088451253`, `COMMIT_1 = 307277ccb5bcfa7871f82e43c6e58515464a5065460b829def44e1cc32521c33`
- `K_pack,0,fileId=f0e1d2c3b4a5968778695a4b3c2d1e0f = 7c3836d19c8c22116136d9a49d6cc92914771e1010c697673a7baba1c521932b` (info ends `… ‖ u32(0) ‖ 0x01 ‖ fileId`)

**`private_ref_hash`**: `refs/heads/main` under `K_ref,0` → `e729d18b929db396450159dfc6256e24302b94c9c3c9eb40643f5ae0be3fe579`; under `K_ref,1` → `7310537f7a9b04d1eaab334d91ee963c89be088d7309ed5dcf84951ed7bb215a` (must differ per epoch); the public `sha256` → `f921bd05e68b03740c450e565e0e6173e546193170b2dd404ddb6f153e9b5bf3` (a private repo carrying the public hash is a bug).

**`private_doc__seal` / `__open`** (input: kind, epoch, bind fields, plaintext fields, nonce; output: AD hex, TLV hex, `enc` hex; the open direction takes the document and yields the fields or the failure):
- issue #7, title `Rotate the signing key`, body `See the runbook.`: AD `646173682d666f7267652f76322f646f6300 01 11…11 22…22 00000000 6973737565 00 00000007` (spaces for reading only); TLV `010016526f7461746520746865207369676e696e67206b6579020010536565207468652072756e626f6f6b2e`; `enc` (73 B) `01000102030405060708090a0b1f7039a0ac468d0d3a5c60dba50b8e67de7316a802d264e22094824ccaf8a0d1650855aba0344d75612e31c48cdfc7b2d5d8c2c6a98c23a1320093aa`.
- refUpdate `refs/heads/main`, `refNameHash` as above (epoch 0), `newOid = aa×20`, no `prevOid`, `force = false`: TLV `03000f726566732f68656164732f6d61696e`; `enc` `01000102030405060708090a0b1d702080a6549f56371975d7b304906fd0738aace1e93172a442bd35c7f049054557` → `Readable`.
- **refUpdate hash mismatch** (H3): the same plaintext sealed with `refNameHash = HMAC(K_ref,0, "refs/heads/dev") = eef70d7506d9e18be1005f88cd0889a9fa321fb0bce4dc1209442c41cc0c47e2` in the bind and on the document: `enc` `01000102030405060708090a0b1d702080a6549f56371975d7b304906fd07300c3612fcbb987e4b0ae16ad06494ccd` decrypts (tag valid) but the recomputed hash of `refs/heads/main` ≠ `refNameHash` → `Malformed`. A patch vector does the same with `baseRefNameHash`/tag 4 and `sourceRefNameHash`/tag 5.
- comment on `targetId = 0x33×32`, empty plaintext: `enc` (29 B) `01000102030405060708090a0bbd9c1374076ddd93b6478109a3cc02c4` → decrypts, then `Malformed` (`body` required).
- inline comment, body `nit: rename`, path `src/lib.rs`: TLV `02000b6e69743a2072656e616d650a000a7372632f6c69622e7273`; `enc` `01000102030405060708090a0b1c70249caa46d6592d197ad2ad4ef70eb36e0da54a9e66e577e4f16f2a8e55d2c8ed09dc06cd085c7a26e3`.
- **config anchor epoch 0** (v0x02), `defaultBranch = refs/heads/main`: AD `… 02 … 00000000 636f6e666967 00 ‖ COMMIT_0`; TLV `06000f726566732f68656164732f6d61696e`; `enc` (79 B) `022ae6cfc9c4d7f570f56f946332e8d950b2f39d4d3c8c60b7a33d8275ebf3e584000102030405060708090a0b18702080a6549f56371975d7b304906fd0739b4b2701a46ecedc74a79a665a7b3473`.
- **config anchor epoch 1** under `K_doc,1`, with tag 6 `defaultBranch = refs/heads/main`, tag 7 `protectedPattern = refs/heads/main`, tag 8 `prevEpoch = 0`, tag 9 `prevEpochKey = K_0`: TLV `06000f726566732f68656164732f6d61696e07000f726566732f68656164732f6d61696e08000400000000090020000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f`; `enc` `02307277ccb5bcfa7871f82e43c6e58515464a5065460b829def44e1cc32521c33000102030405060708090a0bd0b9cc2c71a2a510ad23e4af9dc285bf3b180fe8ade1be1e55826633284d4657b8bb74aad1ab382bbcebb6776071579f82f9905c711e7dd4af5478299d221175e8af28f11d2cce5f87a7b0fa5bd88567ca44d954ae135b0551f16c90b8d2`. Opening it with `K_1` yields the fields; deriving `COMMIT_0` from tag 9 must equal `2ae6cf…e584`, the epoch-0 anchor's commitment (chain walk succeeds).
- **split view** (H1): the same epoch-1 plaintext sealed under `K_x = 0x77×32` carries `COMMIT = 89f8dd4eb6cb38196f7958b1b644b4f761f82979c8d965aa291f3a2820ca7775`: `enc` `0289f8dd4eb6cb38196f7958b1b644b4f761f82979c8d965aa291f3a2820ca7775000102030405060708090a0b62d8b509a110c74363a7f13c991f9540e7cadfbfca8f15f458b0df9cae818010a978835f90e2633689bc080a101a5d3f0700d9645e9f0c36f60301625817759d9812eb95a6506f4a0145b672c01f5101421fbe9cac9e11adb6104751312f`. A reader holding `K_1` returns `Unreadable(CommitMismatch)` **without** attempting GCM; a reader holding `K_x` opens it, but if the epoch-1 anchor is the `K_1` document above, that reader's wrap fails §5.4(5) → `KeyMismatch` alert.
- negative cases: the issue `enc` opened with `number = 8` → `Unreadable(BadTag)`; with `$ownerId = 0x23×32` → `BadTag`; with `epoch = 1` → `BadTag`; with `enc[0]` rewritten to `0x02` (and 32 bytes inserted) → `Malformed` for a non-config kind; a config with `enc[0] = 0x01` → `Malformed`; a TLV with tag 1 twice → `Malformed`; tags out of order (2 then 1) → `Malformed`; tag 16 in an issue (reserved when this list was written, now release-only) → `Malformed`; tag 11 (`burned`) in an issue, in an epoch-0 config, with value `0x02` or with length 2 → `Malformed`; a burned config with tag 9 or tag 12 → `Malformed`; tag 12 in an issue, in an epoch-0 config or of 31 bytes → `Malformed`; extension tag 200 → skipped, `Readable`; two trailing bytes → `Malformed`; tag 8 with length 3 → `Malformed`; tag 3 in an issue → `Malformed`; tag 8/9 in an epoch-0 config → `Malformed`; a title of 257 characters → `Malformed`.
- late content: a context anchor may carry `statedHeight`, the height of `stated(e)` (absent: its own `height`, the anchor being the key's first statement), and the late rule counts from it (`late_cutoff_from_stated_height`, `issue_edited_after_stated_height_late`: an anchor at 3500 whose key was first stated at 1000 hides a non-member's write, or edit, under the epoch below at 1241).

**`private_collab_seal__*`** (input: the properties the public writer would produce for an issue, PR, comment or review, the epoch key, `$ownerId` and a fixed nonce; output: the sealed properties). Every present sealed field (issue `title`/`body`; PR `title`, `body`, `baseRefName`, `sourceRefName`; comment `body`/`path`; review `body`) leaves the plaintext for `enc`; a PR's `baseRefNameHash`/`sourceRefNameHash` become `HMAC(K_ref,e, name)` (absent when there is no source branch); `epoch` and `enc` are added; everything else (`number`, `targetId`, `patchId`, `sourceRepoId`, `headOid`, `patchManifestHash`, `draft`, `replyTo`, `reviewId`, `commitOid`, `line`, `startLine`, `side`, `verdict`, `commentCount`) is copied unchanged. The CLI and the web app produce these byte for byte. A create whose number is taken re-seals for the new number (`issue_renumbered_8`: the AD binds it). An `event` seals its `value` as TLV 15 bound to `targetId`; `targetNumber`, `kind` and `refId` stay plaintext (`event_label_add`, `event_milestone_set`, `event_review_dismiss`, `event_retarget`); `private_doc_open__event_*` pin the open, the target bind (`event_other_target` → `BadTag`), the required value, and that the late rule does not apply to a member-gated event.

**`private_pack__seal` / `__open` / `__range`** (input: plaintext = bytes `i mod 251` for `i in 0..40000`, `epoch 0`, `fileId` above, `L = 14`):
- header `4446504b010e0000000000000000000000009c40f0e1d2c3b4a5968778695a4b3c2d1e0f`; 3 segments; sealed length 40,084; segment tags `bd93a5ffb088dee81cd4e5c8d6750d33`, `fb62d98c6a0e1d864129988e24495f65`, `69789e159bdc8234933d844b7a8ed32c`; `packHash = 7e7e4e4ed63d4c51a46f0ecd9b3a2a50b2f5fed46e89c58b8ac6450bf7582315` (the plaintext's sha256 `8f272ca6d96caedf3d860ff34ed21868f04ce18a2f41686f513c3c989146ca79` must not be used as `packHash`).
- empty plaintext: sealed = `4446504b010e0000000000000000000000000000f0e1d2c3b4a5968778695a4b3c2d1e0f70ae66b8c3bceb742661fa2f54aa8f1b` (52 B).
- range `[20000, 20100)` → segments `1..=1`, sealed range `[16436, 32836)`, output = plaintext bytes 20000–20099.
- negative: last segment's `final` flag cleared → `SealedPackCorrupt`; sealed bytes truncated by one segment → `SealedPackCorrupt` (caught at the length check before decryption); `reserved = 0x0001` → refused; header `epoch` changed to 1 → every tag fails; `L = 9` → refused; `sizeBytes` in the manifest one byte off → the copy failed verification, nothing allocated.

**`private_wrap`** (deterministic keys: `senderPriv = 840fa5c84d8f6ecf5c27fd778356ba94480b9b35f264e7690933dcf1676f9ac0` → pub `03f3d414f81ac96cea14d3ec25685430f04c47c8b0559fff0ffe77113d8ada7948`; `recipientPriv = f16baad1b1863c015869f5a6a2db471537d06a31d3bd78d961300f13f6b14239` → pub `035bf470bf1fbffac4b0b01c0ae8480b0b56d6695482bb116286c62e99af15e337`):
- shared key `e6cf085ee93d30ba8b5f81451d11709e9856c12acef291ce4e084b18a4c4856b` (both directions);
- wrap plaintext for epoch 0 (47 B): `017cab1ab77a4b34d31fa6ef954054000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f`;
- with IV `0f0e0d0c0b0a09080706050403020100`: `wrapped` (64 B) `0f0e0d0c0b0a09080706050403020100828afa35dca4dbd8eb40591d52f363f10671f7b77f5f619a25ee6d03fb88043c7fa0037e5c0d83ea667f9ba7289a82cc`.
- The SDK helper draws its own IV, so the seal direction is vectorized on the shared key and on the raw AES-CBC primitive; the open direction (`wrapped` → `K_0`, `KCV` matches, `COMMIT_0` matches the epoch-0 anchor) is vectorized end to end. Negative: `KCV` byte flipped in the plaintext → `WrapUnreadable`; decrypt with a third key → padding error or `KCV` mismatch → `WrapUnreadable`; a wrap of `K_x` (commit `89f8dd…7775`) against the `K_1` anchor → `KeyMismatch`.

**`private_epoch__*`** (pure, over flattened `repoKey`, `config` and membership rows with `owner_role`, `created_at_block_height`, `id`, `commit`, like `pack_copies__*`):
`accept_wrap_from_current_maintainer`, `reject_wrap_from_non_maintainer`, **`revoked_maintainer_wrap_not_current`** (a wrap whose author has no current `maintainer` document is ignored even though it predates the revocation), **`removed_maintainer_preposted_anchor_ignored`** (a config for `n+1` by a since-removed maintainer, earlier by block height than the real one, is not the anchor; the current maintainer's later config is), `anchor_first_by_block_height_then_id_among_current_maintainers`, `anchor_created_at_ms_not_used_for_order`, **`anchor_does_not_open_alert_no_skip`** (the first current-maintainer config for `e` has a commitment the reader's key does not match → `KeyMismatch`, and a later config for `e` that does match is *not* used), `unanchored_epoch_not_writable_and_unreadable`, `current_epoch_is_highest_anchored`, **`epoch_gap_ignored`** (a config above a missing epoch number is not an anchor: `EpochGap`), **`preposted_future_config_ignored`**, **`preposted_config_ignored_after_regrant`** (a config posted before the epoch below it had its key never counts), `preposted_after_other_key_ignored`, `reanchor_of_middle_epoch_keeps_epochs_above`, `anchor_tie_at_same_height_after_prev_by_id`, `huge_epoch_from_removed_maintainer_ignored`, `huge_epoch_from_current_maintainer_is_a_gap`, `chain_walk_reaches_epoch_0_from_one_wrap`, `chain_with_skipped_epoch_number` (now a gap), **`chain_prev_epoch_must_be_e_minus_1`**, **`burned_anchor_has_no_prev_key`**, **`skip_key_walks_past_burned`**, `consecutive_burned_skip`, **`missing_skip_key_chain_broken`**, `chain_prev_epoch_must_be_smaller` (`prevEpoch ≥ e` → `ChainBroken`), `chain_prev_epoch_without_anchor` (no epoch 0: a gap), **`burned_epoch_not_writable`**, `burned_epoch_chain_walks`, **`burned_current_requires_rotation`**, `burned_flag_only_on_the_anchor_counts`, **`chain_key_must_open_first_anchor_of_prev`** (`prevEpochKey` commits to a config for `prevEpoch` that is not its anchor → `ChainBroken`), **`rotation_required_when_wrapped_non_member`** (H2: `wrapped(n)` contains a removed member → the repair check returns `Rotate`, and no write epoch until it lands), **`rotation_required_when_former_maintainer_made_the_key`** and the `former_maintainer_*` vectors (`held(n)`, §5.6), `missing_wrap_repaired_without_rotation`, `wrap_to_disabled_key_requires_repair`, **`late_content_hidden_after_next_anchor_plus_grace`** (document under `n` at height `H + 241` by a removed member → `Unreadable(Late)`), `late_content_within_grace_shown`, `late_content_from_current_member_shown`, **`reanchored_next_epoch_keeps_first_height`** (`H` is `stated(n+1)`: a re-anchor of `n+1` after its author's removal does not move the cut-off later, for content or for the suspect flag), `burned_next_epoch_reanchored_keeps_first_height` (the same for a burned `n+1`), `late_cutoff_ignores_other_key_config` (a config for `n+1` under another key does not move it either), `config_without_enc_not_a_candidate`, `manifest_under_old_epoch_flagged_suspect`.

**`private_release_seal__*` / `private_release_open__*`**: sealed releases, listed in §16.7.

**`sealed_board__seal_*` / `sealed_board__open_*`**: a private repository's boards and cards, §4.6 (seal: the padded TLV, the AD and `enc` under the fixed inputs, or the writer's refusal; open: what a reader makes of a stored document, every failure of §4.6's order).

**`mixed_doc_seal__*` / `mixed_doc_open__*`** (members-only, `enc` v0x03; the fixed inputs above, `vis: "public"`): a comment on `targetId = 0x33×32` with body `members-only: the fix is in sec/cve-1` under `K_0` and the fixed nonce gives `K_obj = 4faf51f6930dfb44ded0de72f22d0bd0233a50c420b375ece2ce3edc56fb6958`, `COMMIT_obj = f9a7fa2b8dc201ec7c98681cdcfcfdd62d0c8514308e08b3254c75e528853e9f`, the padded TLV `0200256d656d626572732d6f6e6c793a207468652066697820697320696e207365632f6376652d31400015` followed by 21 zero bytes (64 B), and `enc` (125 B) `03000102030405060708090a0bf9a7fa2b8dc201ec7c98681cdcfcfdd62d0c8514308e08b3254c75e528853e9f68c2c84f9892eab0fdb7a611874cf68f179a64d1f255e203d2fcd039a43f1e5e4427ffea6920a5296635807834ce89db33640789703539675c630fe4e0e9e440fa0941eba61eeb6f2957e4f93ebbccfe`. The seal cases cover an issue, a review, an inline comment, a body at the v0x03 room (no padding record fits), an empty review (one bucket), an unpadded event, and the writer's refusals (a private header, a config, a body one byte over, a field not of the kind). The open cases: `member`, `outsider_placeholder` (no key: `NoKey`), `no_lane` (`NoEpoch`), `commit_mismatch`, `body_tampered` (`BadTag`), `forged_after_reveal_refused`, `moved_to_other_target`, `v01_relabelled_refused`, `v01_byte_relabelled_as_v03` (`CommitMismatch`), `v03_in_private_member` (readable, D38), `v03_too_short`, `pad_roundtrip`, `pad_mid_bucket`, `pad_twice_refused`, `pad_before_content_refused`, `recipient_tag_refused`, `blind_tags_reserved` (tag 22), `reserved_tag_23`, `reserved_tag_24`, `reserved_tag_27`, `late`, `v04_public` and `v04_private` (`Unreadable(Letter)`), `config_anchor_public`.

**`oid_blind__*`, `sealed_ref__*`, `sealed_patch__*`** (members-only branches and pull requests, §19; `tools/private-repos-vectors/members_git.py`): the blind and its check; S5's PR scenarios in blind space (rule C across a rotation, a mismatched head update, a re-blinded commit that counts for no one); sealing and opening members-only ref updates (create, update, force, delete, protected, SHA-256 width, epoch 1) with every malformed shape and the blind alerts; the member fold's input over public and members-only updates of one name (S5 V1, V1b, V1c); members-only PRs from members-only and public sources, head updates, and their refusals. **`members_pack_plan__*`, `publish_guard__*`** are the git helper's (Rust only, §19.5, §19.6).

**`named_envelope__n1|n3|n16` / `named_envelope_open__*`** (specific-people letters, `enc` v0x04; parties derived from `SHA-256("dash-forge vectors: named <name>")`, identities from the `id` rule of the epoch vectors): the sender alice (`priv 2ad1b589f470e72d6946b4924abacbed51bb782d293e76cc8541010dec32ddb3`, pub `021d144ab1f60cb016060ab65044c6cc99287f65bcddb72ed65aca72fd61ff0082`) writing to herself gives `S = c7524c877dacb46526e61feb3284a734dce449c07bfb0aae69308c5062f8c7f5`, `COMMIT_obj = 2dc65817226a703692c4718be4d43ac458a7ef18f38f925fe833b0c134e6ccd1` and a 258-byte `enc`. Every vector lists each recipient's open (fields, recipient list, slot); `named_envelope__refused_*` are the writer's refusals; `named_envelope__group_maintainers` and `…__group_writers` carry the tag-29 group, read back by every recipient. The negatives: `swapped_slots`, `not_a_recipient`, `other_slot_flipped`, `equivocating_slot`, `wrong_sender_key_type`, `wrong_sender_key_purpose`, `sender_key_missing`, `sender_key_not_a_point`, `sender_key_uncompressed`, `other_owner`, `second_key_opens`, `recipient_list_short`, `sender_not_slot0`, `duplicate_recipient`, `reader_not_at_its_slot`, `epoch_not_zero`, `n_zero`, `n_seventeen`, `truncated`, `ref_update_refused`, `config_refused`, `slot_version_1_refused`, and for tag 29 `group_byte_zero`, `group_byte_three`, `group_two_bytes`, `group_twice`, `group_before_recipients`. **`role_group_letter__*`** (`tools/private-repos-vectors/letters.py`, rules only): who a letter goes to (§17.7): presets, "and you", keyless people left out or refused, more than 16, replies re-listing their parents, widening, a narrower list refused, members-only parents, and when the group tag is written.

**`named_artifact__n3` / `named_artifact_open__*`** (§3.7): a 512-byte environment snapshot sealed to three people; the negatives `slot_flipped` (`notARecipient` for the owner of the slot, `SealedPackCorrupt` for the others), `size_mismatch`, `wrong_sender_key_type`, `truncated`, `version_1_refused`.

## 12. Changes this design asks of other documents and code

1. **forge-v2.md §5**: the key-check value is the 14-byte `KCV_e` inside the wrap (error detection) and the key is authenticated by the anchor's commitment; anchors, wraps and the current epoch count only from current maintainers; `refNameHash` is under `K_ref,e`, a subkey, not the raw epoch key; `enc` layouts, TLV and AD as §4; the late-content rule of §8.2. Update the "Phase 3 fixes the exact field" sentence to point here. State in §6's rule table: `open_content`, `select_anchor`, `current_epoch`, `chain_walk`, `repair_check`, `is_late`, with the vectors of §11.
2. **rules v2 `is_well_formed`**: `comment.path` joins `ContentKind::Comment`'s plaintext fields (vector `well_formed__private_comment_plaintext_path`).
3. **errors.md**: new codes for "no encryption key", "no usable repoKey (not a member, or removed)", "key mismatch (a maintainer gave you the wrong key)", "key chain broken", "rotation pending / repair running", "sealed pack corrupt", "written after the key was rotated".
4. **private.rs**: `RepoKeyReader` grows `current_epoch() -> Result<u32>`, `epoch_key(e)` walks the chain, `repair_check()`; `PackCipher` gets streaming and ranged forms with the header cache (keyed by the copy, and filled only once a segment tag has authenticated the header); `RefNameHasher` takes the epoch; `RepoCodec` grows `open_content`. Production seal APIs take no nonce/fileId (§3.6).
5. **Not encrypted in this release** and to be stated in the UI: `label` definitions, `checkRun.summary`/`detailsUrl`, `webhook.url`, `repo.description`. `event.value` is sealed (TLV 15). Releases are sealed as §16 specifies; until the clients implement it they refuse releases on private repositories. `label` already has `enc`/`epoch` in forge-core (§13 row 6); `repo.description` should be left empty by private-repo creators and the create flow says so.

## 13. Contract changes required before mainnet registration

These are schema changes to `forge-core.json` / `forge-collab.json`; they must land before the mainnet registration (roadmap D-J) and should be registered on the devnet first. **Status:** changes 1–3 are in the schemas and were registered on moutai on 2026-09-26, then again from the same schemas after the 2026-09-27 chain reset (forge-core `6DJ3px1ZDGpx9kvLEMDuLdLtHo4WYirWzyJ2GVWegGux`, forge-collab `6BbENuf3uZhkntw9DSsxQcTu9a5fATxQoSe6Ph1JxHkS`, which also carries the review-parity changes; `docs/contracts/forge-v2.md` §8), and again after the 2026-09-28 reset to drive 4.2.0-beta.6 (forge-core `A2KL77ngVM1ft1t1em2XKt1rWCBZANdAJMyfWrDGCcd1`, forge-collab `C1zHeeG7EUudXdB5ZyDQnXVU35hrCfvd1fRCybXEqaPS`), and a live create of every changed type under them succeeded (`forge-web/lib/private/private.live.test.ts`). The RC1 registration on devnet bonsia (2026-09-29: forge-core `6SbihK14KP8RhUpSH4Tc6WNvWKziWEoAbkNZmi7RadwJ`, forge-collab `H1H5VfTt2KWy1NhwEHoHuwYZGJm8eoetUCUt5xGNuZUp`, forge-community `6ktYsH3cpxC7FbazwtVWGiNuVb4TNE5YrHD1hNY8XqNx`) carries changes 1–3 as well; in RC1 `repoKey` lives in forge-collab and `event` in forge-community. Adding a required system field or raising `maxItems` is fine for a fresh registration; on the existing moutai contracts, raising a byte array's `maxItems` is a compatible update, while adding to `required` is not, so moutai needs a `--force-new` re-registration.

| # | Contract | Change | Why |
|---|---|---|---|
| 1 | forge-core `schemaDefs.enc.maxItems` | 1024 → **1536** | a v0x02 config anchor is 61 bytes of overhead plus up to 1124 bytes of TLV (8 patterns × 103 + `defaultBranch` 258 + `prevEpoch` 7 + `prevEpochKey` 35); the current cap leaves 963 bytes |
| 2 | forge-core `config.required` | add **`$createdAtBlockHeight`** | anchor ordering (§5.3) and the late-content rule (§8.2) must use a network-set order, not the client-set `$createdAt` |
| 3 | forge-core `repoKey`, `refUpdate`, `protectedRefUpdate`, `packManifest`; forge-collab `issue`, `patch`, `comment`, `review` — `required` | add **`$createdAtBlockHeight`** | the late-content rule compares every private document's and manifest's block height with `stated(next(n))`'s (§8.2) |
| 4 | forge-core `config` | no new index | anchors are found by reading all of a repo's `config` documents (append-only, rarely written) over the existing `(repoId, $createdAt)` index and ordering client-side; a `(repoId, epoch, $createdAtBlockHeight)` index is optional and can be added later, since indexes are additive on a fresh registration only |
| 5 | forge-collab `comment.path` | none (stays optional plaintext-capable) | it becomes content by client rule (§8.1); the schema does not change |
| 6 | (follow-up, not required) `release`, `label`, `event` | add optional `enc` + `epoch` with `dependentRequired` | to close the §7 plaintext list in a later release; additive. **`event` done** in the review-parity forge-collab (`6BbENuf3uZhkntw9DSsxQcTu9a5fATxQoSe6Ph1JxHkS`, 2026-09-27): optional `enc` (the shared `enc` shape) and `epoch`, `dependentRequired {enc: [epoch]}`; the CLI and the web seal every valued event with it (TLV 15). `release` and `label` are forge-core: **done** in the fresh registration after the beta.6 reset (forge-core `A2KL77ngVM1ft1t1em2XKt1rWCBZANdAJMyfWrDGCcd1`, 2026-09-28), `dependentRequired {enc: [epoch]}` plus a `noPlain` rule, and kept in the RC1 registration on bonsia. Release sealing is specified in §16, which fits that schema with no change; the clients do not seal releases or labels yet |

The `webhook.secret` `encryptedFor` field, and both contracts' `readonly` decision, are unaffected.

## 14. Review changelog (revision 2)

- **C1** current-maintainer rule for anchors, wraps and the current epoch (§5.3, §5.4); the "revoked maintainer's wraps still count" text is gone; race losers check the winner's author (§5.5); threat table row for removed maintainers; vectors `removed_maintainer_preposted_anchor_ignored`, `revoked_maintainer_wrap_not_current`.
- **H1** anchor = first current-maintainer config by block height whether or not it opens; `KeyMismatch` alert, never skip; key-committing `enc` v0x02 for config with `COMMIT_e` checked before GCM (§4.2, §5.4); "cannot disagree" reworded; split-view vector and `anchor_does_not_open_alert_no_skip`.
- **H2** repair check `wrapped(n) ⊆ members` plus enabled-key coverage, automatic re-rotation (§5.6); vector `rotation_required_when_wrapped_non_member`.
- **H3** `open_content` recomputes `refNameHash`/`baseRefNameHash`/`sourceRefNameHash` (§4.5, §8.1 step 6); negative vector `refUpdate hash mismatch` and a patch equivalent.
- **M1** anchors ordered by `($createdAtBlockHeight, $id)`; contract change #2/#3; writers confirm their anchor is first with a proof-verified read at ≥ its height before using the epoch (§5.5 step 4).
- **M2** late-content rule with `GRACE_BLOCKS = 240` and the current-member exception (§8.2); anchors re-read before every write; old-epoch manifests flagged suspect; vectors `late_content_*`, `manifest_under_old_epoch_flagged_suspect`.
- **M3** `comment.path` → TLV tag 10 and a content field in `is_well_formed`; commit-equality oracles, `patchManifestHash` (ciphertext hash), `sourceRepoId`, header `plaintextLen`/`epoch`, `event.value` added to §7.
- **M4** hardened key index in the encryption-key path, bumped on rekey; blast radius (sent and received wraps) stated; rekey flow add → rotate → disable, with the maintainer-driven repair for writer-only repos (§5.2).
- **L1** `KCV` widened to 14 bytes (wrap stays 64 B), described as error detection. **L2** chain walk requires `prevEpoch < e` (revision 3: `prevEpoch = e − 1`, §5.3) and the key must open the *anchor* of `prevEpoch`; `ChainBroken`. **L3** `enc[0]` in the doc AD; header version in the pack key's domain string. **L4** hedged `fileId`/nonces via `K_hedge,e`; reseed copies sealed bytes; production APIs take no nonce/fileId. **L5** `sizeBytes` check before allocation, `reserved = 0`, header fetched/cached before ranged reads, OID check after inflate. **L6** TLV strictness table (§4.3). **L7** epoch-1 anchor vector description lists tag 6. **L8** hand-rolled segment nonce (not `aead::stream`), WebCrypto HKDF with non-extractable keys, evo-sdk pinned exactly.
- New §13 lists every contract change; all §11 vectors regenerated and cross-checked for the new layouts.

## 15. Open risks for the reviewer

- **Availability cost of C1.** A member whose only wraps came from since-removed maintainers reads nothing until a current maintainer's client runs the repair check. Acceptable given removal always rotates; confirm.
- **Random 96-bit GCM nonces for documents** across many writers, hedged: the collision bound is 2⁻³² at 2³² documents per epoch. Acceptable for a repo; confirm.
- **`GRACE_BLOCKS = 240`** is a judgement call between hiding a removed member's late writes and hiding an honest slow push; the current-member exception covers the honest case.
- **`$ownerId` in AD** assumes the nine sealed types stay non-transferable (they are).
- **Member events skip the late-content rule** (§8.1 step 7) on the strength of the `event` schema: immutable, non-deletable and `ownerRefersTo`-gated to current maintainers and writers, so a removed member cannot write one under an old key. A contract change that relaxed any of the three would need the rule back; `forge-web/lib/private/event-contract.test.ts` and the Rust `event_schema_is_member_gated_and_append_only` test pin them. An `authorEvent` is gated to its target's author, who may no longer be a member, so it gets the rule; with no `$createdAtBlockHeight` in its schema it is judged as written after every cut-off, which also hides a removed author's sealed values written before the removal (§8.1 step 7).
- **Encryption-key custody in the browser** widens the vault's blast radius to "read every private repo, and every key handed out as a maintainer". Passkey PRF must be the default where available.
- **Sealed releases skip the height clause of the late-content rule** (§16.4; the burned clause still applies) on the strength of the forge-core `release` schema: immutable, non-deletable and `ownerRefersTo`-gated to a current maintainer. The same caveat as for events applies: relaxing any of the three needs the rule back, and the rule would then need `$createdAtBlockHeight` in `release.required`.
- **Un-encrypted label definitions** may surprise users; the UI must say so. (Event values, including the labels put on issues, are sealed; releases are sealed as §16 specifies.)

## 16. Sealed releases

Status: specification, revision 2 after two independent security reviews (§16.9). The readers implement it (forge-core `releases()`, `dg release list` and `download`, forge-web `readReleases`), and so do the writers (forge-core `create_release_stored`, `dg release create` and `unpublish`, forge-web `createRelease` through `lib/repo/sealed-release.ts`), and forge-import seals the releases it mirrors into a private destination through `create_release_stored` (`crates/forge-import/src/sealed_release.rs`). The section fits the forge-core `release` type as registered for RC1 on bonsia (§13), which mainnet registers unchanged. It needs **no schema change**, and the documents it produces are accepted by that schema (the "§16" cases of `forge-contracts/vectors/rc1/forge-core.json`, judged by `tools/contract-validate --vectors`).

### 16.0 What the registered contract fixes

- `tagName` is required: a string of 1–63 bytes that matches the ref-grammar `pattern`. It keys three indexes, none of them unique: `tag (repoId, tagName, $createdAt)`, `created (repoId, $createdAt)` and `perTag (repoId, tagName)`, which is `summable` on `delta` and `rangeSummable`.
- `enc` (`$defs.enc`, 29–1536 bytes) and `epoch` (u32), with `dependentRequired {enc: [epoch]}`. The dependency is one-way: `epoch` without `enc` is admitted.
- `noPlain`: a document either has no `enc` and `vis = "public"`, or carries none of `name`, `notes`, `assets` and `assetManifest`. `yanked` and `imported` are outside the rule.
- `oneLive`: with `enc` present, `delta = 0`. Otherwise the tag's `delta` sum after the write must be `min(delta + 1, 1)`. The live suite refuses a sealed release with `delta = 1` (`rc1-live.mjs`, "a sealed release that publishes").
- `vis` is required, and `ownerRefersTo` needs a current `maintainer` document of the repository with the same `vis`. So only a current maintainer writes a release, and a private repository's releases are stamped `private`.
- `documentsMutable: false` and `canBeDeleted: false`: every revision is a new document, and none is ever removed.
- `release.required` has no `$createdAtBlockHeight`, so a release carries no network-set height. Its only time is `$createdAt`.

Sealing a release is therefore **not** entirely a consensus rule: the contract also admits a `vis = "private"` release with no `enc`, a plaintext `tagName` and a plaintext `yanked` or `imported`. Readers treat those as malformed (§16.2), but they are on chain.

That gives four constraints, handled below:

- `tagName` must be a keyed hash that fits 63 bytes of the grammar (§16.1).
- Every sealed document has `delta = 0`, so the per-tag ledger and its "one live release" guarantee become client-side (§16.3).
- The whole sealed content must fit 1536 − 29 = **1507 bytes** of plaintext (§16.2), so the asset list, and long notes, live in a sealed artifact (§16.5).
- The height part of the late-content rule cannot be judged, and is not needed. Its burned-epoch part needs no height and still applies (§16.4).

### 16.1 The plaintext `tagName`

```
K_tag,e = HKDF-Expand(PRK_e, "dash-forge/v2/tag" ‖ 0x00 ‖ u32(e), 32)      (§2.2 label "tag")
tagName = base64url(HMAC-SHA256(K_tag,e, tag))                              (RFC 4648 §5, unpadded: 43 characters)
```

`tag` is the release's tag as UTF-8, and `e` is the epoch the revision is sealed under, the document's `epoch`. The tag must be 1–63 bytes of the contract's `tagName` grammar (`rules::is_legal_tag_name`). The writer checks it before sealing, and the reader checks it again after decrypting, so a sealed tag never escapes the public grammar.

- **It fits the contract.** The result is 43 characters of `[A-Za-z0-9_-]`, which the `tagName` pattern admits at every position: no `.`, `/`, `@` or `{`, and a leading `-` is legal (RC1 vector `tagName '-Ab3_x9QkZ'`). Both reviews fuzzed the pattern against random HMAC outputs and against `is_legal_tag_name`, and found no disagreement.
- **It has its own subkey, not `K_ref,e`.** `K_tag,e` and `K_ref,e` are independent HKDF outputs, so the release-tag and ref-name hash domains are independent PRFs. A release's `tagName` never equals, and never derives from, any `refNameHash`, `baseRefNameHash` or `sourceRefNameHash`, whatever the tag is called. For example, the tag `refs/heads/main` gives `365b9_MPzBqkrDwjvQNRk03R0LJ96TexlyGFYJkoUbY`, while the branch's `refNameHash` under `K_ref,0` is `e729d18b…` (`private_release_seal__tag_named_like_a_branch`). So an outsider cannot link a release to its `refs/tags/<tag>` update by equal hashes. That link is also why `HMAC(K_ref,e, "refs/tags/" ‖ tag)` was not used. A writer that hashes under `K_ref` produces a document readers refuse (`private_release_open__tag_name_under_ref_key`). `K_tag,e` is only ever an HMAC key. In the browser it is derived as a non-extractable HMAC key, like `K_ref,e` (§10).
- **It is per epoch, like ref names (§4.5).** A removed member cannot use a dictionary to confirm that a tag exists in an epoch created after their removal. The cost is that one tag's revisions carry a different `tagName` in each epoch, so readers group revisions by the decrypted tag (§16.3).
- **Readers compare strings, never decode.** The 43rd character carries 2 unused bits, so four spellings decode to the same 32 bytes. A reader computes the canonical encoding and compares it with the document's `tagName` as bytes, in constant time. Any other spelling is `Malformed` (`…__tag_name_noncanonical_base64`). The AD binds the string itself, not its decoding (§16.2).
- Values (inputs of §11): `K_tag,0 = c0fde38636cc9f84810a94cd882035292ca5891c5884563869b17b5231bf91ee`. The tag `v1.0.0` gives `A0TK3ZkbqTL94-CbAhgvnnKHPpCVVjvXTNKOyh6BhlM` under epoch 0 and `RIgIOsyi-3hmGZTqr75wHSm48J_2WLR3WawK5CVj4Qg` under `K_1`, epoch 1.

### 16.2 `enc`: framing, associated data and TLV

`enc` is version `0x01` (§4.1) under `K_doc,e`, with a hedged random nonce (§3.6). The AD is §4.4's with `docType = "release"` and **`bind` = the document's `tagName` string** (its 43 ASCII bytes):

```
AD = "dash-forge/v2/doc" ‖ 0x00 ‖ 0x01 ‖ repoId(32) ‖ $ownerId(32) ‖ u32(epoch) ‖ "release" ‖ 0x00 ‖ tagName
```

The prefix up to `u32(epoch)` has a fixed length, and no `docType` contains `0x00`, so no release AD equals another type's. The AD binds the repository, `$ownerId`, the epoch, the type and the `tagName`, so a revision's `enc` cannot be:

- moved under another tag (`…__enc_moved_to_other_tag` → `BadTag`);
- moved into another repository or epoch;
- re-posted as another maintainer's (`…__other_owner` → `BadTag`).

`release` is not transferable, so binding `$ownerId` is safe (§4.4). What the AD cannot stop is a copy of one of a maintainer's own earlier `enc`s, posted under their identity. That needs only their signing key, not the content key, and §16.3 ignores such copies.

Maximum plaintext: forge-core's `enc.maxItems` 1536 − 29 = **1507 bytes**. The collab types get 5091.

TLV (§4.3 strictness unchanged), for kind `release`:

| tag | field | type | reader cap | writer |
|---|---|---|---|---|
| 2 | `notes` (the `body` tag) | UTF-8 | ≤ 5120 chars and bytes (in practice ≤ 1504 − the other records) | never written empty; a prefix when the notes continue in the manifest (flag `0x10`) |
| 13 | `importedAuthor` | UTF-8 | 1–120 chars, ≤ 480 B (as §4.3) | the release schema's `imported.author` cap: ≤ 64 chars, ≤ 256 B |
| 14 | `importedUrl` | UTF-8 | 1–300 B | same |
| 16 | `tag` | UTF-8, **required** | 1–63 B, the `tagName` grammar | same |
| 17 | `name` | UTF-8 | 1–120 chars, ≤ 480 B | same |
| 18 | `targetOid` | bytes | exactly 20 or 32 B | the commit the tag named at publish, when the writer knows it |
| 19 | flags | u8, **required** | exactly 1 B; `0x01` prerelease, `0x02` draft, `0x04` yanked, `0x08` unpublished, `0x10` notes continue in the manifest; any other bit is malformed | always written, `0x00` when no flag is set |
| 20 | `importedCreatedAt` | u64 | exactly 8 B, ≤ 2⁵³ − 1 | `imported.createdAt` (ms) |
| 21 | `assetManifest` | bytes | exactly 32 B | the `packHash` of the sealed kind-4 manifest (§16.5) |
| 64 | padding | zero bytes | skipped, as every extension tag | see below |

The rules for these records:

- Tags 16–21 are release-only. In every other kind they are malformed, as "not listed for the kind" (§4.3), so no reader of an existing kind changes. Tags 22–63 stay reserved. Tags 2, 13 and 14 keep their meaning and reader caps. Tags 1, 3–12 and 15 are malformed in a release (`…__tlv_title_in_release`).
- Tags 16 and 19 are required. Flag `0x10` requires tag 21. Provenance needs its URL, as the public `imported` object does: tag 13 or 20 without tag 14 is malformed (`…__tlv_imported_without_url`).
- **Flags are always written.** An edit, a yank and an unpublish then differ in length only by what they change, never by a flag appearing.
- **Padding.** After the records, the writer appends one tag-64 record of zero bytes that brings the TLV to the next multiple of 32 bytes. It never takes the TLV past 1507 bytes, and is left out when not even its 3-byte header fits. Readers skip it like any extension record (§4.3). It costs at most 34 bytes (about 0.9 M credits) and hides the exact length of short revisions, a tag-only one included.
- **Draft and pre-release are sealed-only flags.** The public `release` has no draft, and it derives pre-release from the tag's suffix (`is_prerelease`). A sealed release is a pre-release if flag `0x01` is set **or** its tag has a pre-release suffix, so it is never less of a pre-release than the public rule makes it. Draft is a label, not access control (§16.3). `dg release list` prints both. Adding them to public releases would be a platform-parity item (`docs/design/platform-parity-spec.md`), not part of this section.
- **Budget.** The records, without the padding, must fit 1507 bytes; the TLV sealer refuses anything larger with `TooLarge` (vectors `…__at_enc_cap`, `…__over_enc_cap`). The release writer does not hit that refusal with a manifest available. If the notes do not fit whole, it puts the full notes in the manifest's `notes` (§16.5), keeps in tag 2 a prefix cut on a character boundary, and sets `0x10`. The prefix is left out when it would be empty. With the schema's caps every other record totals at most 1,196 bytes, so the prefix always has room for at least a few hundred bytes. The CLI says "a private release holds 1507 bytes of tag, name, notes preview and provenance". The web composer shows the budget as it does for issues.

**The document.** A writer's release carries exactly `repoId`, `tagName` (§16.1), `vis = "private"`, `delta = 0`, `epoch` and `enc`, plus the `$createdAt` every document has. The seal vectors' `props` list all of these but `repoId` and `$createdAt`. A writer never puts on a sealed release:

- `name`, `notes`, `assets` or `assetManifest`, which `noPlain` refuses;
- `yanked` or `imported`. The contract admits both next to `enc`, so this is a client rule: a sealed release carrying either, `yanked: false` included, is `Malformed` and hidden (`…__plaintext_yanked_next_to_enc`, `…__plaintext_imported_next_to_enc`). `imported` requires a plaintext `url`, which would publish the source.

Rules v2 `is_well_formed` gains `ContentKind::Release`, whose plaintext content fields are `name`, `notes`, `assets`, `assetManifest`, `yanked` and `imported`. A release of a private repository without `enc` and `epoch` is malformed, like every other private content type (`…__private_without_enc`). A release that carries `enc` in a public repository is malformed too: public readers hold no keys (`…__public_with_enc`). A public release with `epoch` and no `enc` has its `epoch` ignored.

### 16.3 Revisions, `delta` and `oneLive`: the ledger moves to the reader

Every sealed release has `delta = 0`. For a private repository that means:

- `perTag` sums to 0 for every tag. The proved release count (forge-web `readReleaseCount`, the "Releases N" of a public repository) is not a count here, and clients neither call it nor show it for a private repository.
- Consensus no longer keeps one live release per tag. Two maintainers may publish the same tag at the same time, and both revisions land.

**The fold** (`private_release_fold__*`) runs over the revisions a reader opened (§16.4):

1. **Order.** Revisions are ordered by `($createdAt, $id)`, with `$id` compared as its **raw 32 bytes**, as §5.3 orders anchors, never as base58 strings (`…__tie_by_raw_id_bytes`).
2. **Replays are ignored.** An honest writer never produces the same `enc` twice: the hedged nonce is fresh every time. A `Readable` revision whose `enc` equals an earlier revision's is a copy, and the fold ignores it. Such a copy needs only the maintainer's signing key: a spend-capped AUTH key, which never holds the content key (§5.2). Without this rule the copy would become the newest revision and could reverse a yank or an unpublish (`…__replay_ignored`).
3. **Group by the decrypted tag** (tag 16), compared as bytes, across all epochs (`…__across_epochs`).
4. **The newest revision of a tag is the release**, and the others are its history, newest first.
5. **Unpublish.** The tag is live unless its newest revision has flag `0x08`. Every revision of an unpublished tag is history. A later revision without the flag publishes the tag again (`…__unpublish_and_republish`).
6. **A revision is a complete statement.** The writer carries forward every field it does not change: name, notes, target, provenance, manifest. This holds for an edit, a yank **and an unpublish**. A reader never merges fields across revisions.

**What readers show:**

- **Count**: the live tags whose newest revision is not a draft. A yanked release is still live and counts, as on a public repository (`…__draft_not_counted`).
- **Latest release**: each client's public rule (`latest_release`, `latestRelease`) over the live releases that are not drafts, with pre-release as in §16.2 and yanked from the flag.
- **Order**: each client's public order: `dg` by version, the web by publish date (`importedCreatedAt`, else `$createdAt`).
- **Drafts** are shown to every member, marked "draft". Every member holds the key, so a draft is a label, not access control.
- **Unreadable revisions** (`NoEpoch`, `NoKey`, `BadTag`, `Late`, `Malformed`) are hidden and counted, as §8.1 counts them: "n release revisions could not be read".
- **A tag in doubt.** A revision that does not open (`BadTag`, `Malformed`) but shares an epoch and a `tagName` with one of a tag's readable revisions, and is newer than the tag's newest readable revision, puts the tag in the fold's `unknownTags`. The tag is shown with its newest readable revision, marked "a newer revision of this release could not be read; its state is unknown" (`…__newer_unopenable_same_tag_name`).
- **A stale list.** A `NoKey` revision has no tag the reader can compute. When one is newer than every readable revision, the fold sets `stale`, and the list says "releases may be out of date: newer revisions are under a key you don't hold yet". This is typically a member whose wrap for the current epoch lags (§5.4) (`…__newer_revision_under_missing_key`).
- **EarlierUse.** A revision sealed under an earlier use of an epoch number (§8.1 step 7) cannot be told from tampering by height, because a release has none. Readers compare its `$createdAt` with the block time of `stated(e)`, best-effort (`$createdAt` is set by the client). A `BadTag` revision before that time is reported as "sealed under a key this repository no longer uses", not as tampering.
  - **How the time is taken.** The time of `stated(e)` is the earliest `$createdAt` of epoch `e`'s configs at the block height where its current key was first stated; a later re-anchor does not move it.
  - **Counting.** Such a revision is counted among the hidden ones, and does not put its tag in doubt (it is not `BadTag`).
  - **Where it is shown.** `dg release list` shows "n release revision(s) could not be read (m sealed under a key this repository no longer uses)" (JSON `earlierUse`), and so does the web releases page.

  (forge-core `Keyring::open_release`, forge-web `releaseStatusOf`.)
- **A non-member** sees no tags, names or count. The repository page is already locked (§9), and its Releases tab says the releases are encrypted.

**Lookups.** Every read, including `dg release download <tag>`, lists the repository's revisions through `created (repoId, $createdAt)` and filters locally. Clients never query `tag` or `perTag` with a keyed `tagName`. A burst of one query per epoch would show the node that answers which `tagName`s across epochs are one tag. Releases are few, so listing costs little.

**Writers.** Before writing, a writer:

1. re-reads the anchors (§5.3) and every revision of the tag (to carry fields forward);
2. seals with fresh randomness (§3.6), so it never repeats an `enc`.

After the write it reads the tag's revisions again, at a height at or above the write, and warns when its revision is not the newest. "Your revision is older than X's": either a concurrent revision (a lost update: the writer carried forward fields that another maintainer changed meanwhile) or a clock behind the other writer's, since `$createdAt` is set by the client. Consensus no longer refuses the race, so the warning is the guard. The CLI prints it, and the web shows it with the other revision.

### 16.4 Epochs, keys and reading

**Which key seals a revision.** A revision is sealed under the writer's write epoch (§5.3): the current epoch, not burned, with the repair check passing. Writers re-read the anchors before every write. The document's `epoch` names that epoch, and the `tagName` and the AD use the same one. An edit, a yank or an unpublish is a new revision under the **current** epoch. Unlike a PR (§4.5), nothing ties a release to its first epoch, because revisions are grouped by the decrypted tag. Rotation re-seals nothing: revisions written before a removal stay readable to the removed member, as issues do (§5.5).

**How readers find the key.** As for every sealed document: an accepted wrap for `epoch` (§5.4), or the chain walk from a later anchor (§5.3). A member added later reads older revisions through the chain.

**`open`**, in the order of §8.1:

0. **Well-formedness, before any key is used.** The document has `enc` and `epoch`, no plaintext content field (§16.2), `vis = "private"` and `delta = 0`, and its `tagName` is 43 base64url characters (`…__tag_name_not_43_base64url`). The contract guarantees `delta = 0` when `enc` is present; readers check it anyway.
1. **Framing.** `len(enc) ≥ 29` and `enc[0] = 0x01`, else `Malformed` (`…__enc_version_2`).
2. **Epoch and key.** The epoch exists, else `Unreadable(NoEpoch)`. The reader holds its key, else `Unreadable(NoKey)`.
3. (Config only in §8.1; releases carry no commitment.)
4. **AES-GCM** under `K_doc,epoch` with the §16.2 AD, else `Unreadable(BadTag)`.
5. **TLV.** The TLV parses per §16.2, else `Malformed`.
6. **The `tagName` check.** This is §4.5's H3 check for releases. The reader recomputes `base64url(HMAC(K_tag,epoch, tag))` from tag 16 and compares it with the document's `tagName` as bytes. A mismatch is `Malformed` (`…__tag_name_hash_mismatch`). Without the check, one revision could be indexed under one tag and name another, and a lookup by tag would disagree with the list.
7. **Late content, burned clause only.** A revision under a **burned** epoch is `Unreadable(Late)` unless its `$ownerId` is a current member (§8.2), and this needs no height. It closes a plant: a maintainer is wrapped `K_{n+1}` by a rotation that crashes, writes a release under `n+1` that no one else can see yet, and is then removed. The resumed rotation burns `n+1`, which anchors it, and without the clause the planted revision would open for everyone (`…__under_burned_epoch_by_removed_owner`, `…__under_burned_epoch_by_current_maintainer`).

The height clause of §8.2 does not apply. Like a member `event` (§8.1 step 7), a release carries no `$createdAtBlockHeight`, and it does not need the clause: consensus admits a release only from a current maintainer (`ownerRefersTo`), and releases are immutable and undeletable, so a removed maintainer cannot write one under any key (`…__late_rule_not_applied`). A contract change that relaxed any of the three would need the clause back, and `$createdAtBlockHeight` in `release.required` (§15).

**The `tagName` check also commits to the key.** AES-GCM does not commit to its key, so a maintainer could in principle craft one `enc` that opens under two keys (a split view, §5.4). Such a revision is `Readable` only where `HMAC(K_tag, tag)` matches the one `tagName` on the document, for both keys and both decrypted tags. That needs a cross-key HMAC-SHA256 collision, which is infeasible. A sealed release therefore cannot read as two different releases to two members. §5.4's `KeyMismatch` detects the split view itself.

### 16.5 Assets: a sealed kind-4 manifest and sealed files

A sealed release never lists assets in `enc`: at about 255 bytes per entry, 1507 bytes hold a handful at most. Its asset list is always a `packManifest` of **kind 4** (`releaseAssets`, `docs/design/release-asset-manifest.md` §1.2), stored **sealed** like every artifact of a private repository (§3): same header, per-file key and segments; `packHash = SHA-256(sealed bytes)`; `sizeBytes` is the sealed length. Tag 21 holds that `packHash`.

**The `packManifest` document publishes nothing about the list.** On a private repository, a kind-4 manifest has `objectCount = 0`, no `tips` and no `supersedes`. `chunkCount`, `storage` and `uris` are as for any artifact. Otherwise `objectCount` would publish the asset count, `tips` the target commit, and `supersedes` a link between two revisions' manifests across epochs. Readers ignore the three fields on kind 4. The RC1 vector "sealed release asset manifest (kind 4, §16.5)" is accepted by the registered schema.

**The plaintext** is canonical JSON: UTF-8, keys sorted by code point, no insignificant whitespace, non-ASCII characters not escaped, integers without a fraction or exponent. It uses the v1 format of release-asset-manifest.md §1.2 with these keys, and no others:

- `v` is `1`.
- `tag` is the plaintext tag (tag 16). A reader refuses a manifest whose `tag` differs (`…__manifest_for_another_tag`). The `tag` ties the manifest to one tag, and tag 21, inside a maintainer's `enc`, ties it to one revision.
- `total` equals the number of `assets` (`…__manifest_total_mismatch`).
- `notes` (new, sealed-only; 1–5120 chars and bytes, the public notes cap) holds the full notes. It is present **exactly** when the release sets flag `0x10`, and the reader then shows it in place of tag 2's prefix (`…__manifest_notes_without_flag`).
- `source` is as in §1.2, for imports. If present, it is non-empty.
- `assets` is a list of `{name, sha256, sizeBytes, uris, sealedSha256, sealedSizeBytes}`:
  - `name` is non-empty. `uris` holds 1–8 non-empty strings.
  - `sha256` and `sizeBytes` describe the **plaintext** file: what the user downloads and checks against a `SHA256SUMS`, with the same meaning as on a public release.
  - `sealedSha256` (64 lowercase hex) and `sealedSizeBytes` describe the sealed object that `uris` point at. That object is a §3 artifact of its own, with its own hedged `fileId`, sealed under the revision's epoch. A sealed entry always has a 64-hex `sha256` (the writer hashed the file it sealed), and `sealedSizeBytes ≥ 36 + sizeBytes + 16` (`…__manifest_sealed_entry_without_sha256`, `…__manifest_sealed_size_too_small`).
  - An entry without `sealedSha256` and `sealedSizeBytes` is an **external link**: an import whose source file could not be fetched and sealed. Its `sha256` may be `""`, as on a public release. Its URL is inside the sealed manifest, so it is not published. Readers show it as external and "not verified", warn before opening it (it contacts the source's host), and never try to open it as sealed.

**A reader:**

1. refuses a manifest whose `sizeBytes` is over **1 MiB**, before fetching anything (`…__manifest_over_size_cap`);
2. fetches the manifest by `(repoId, packHash)`, and checks `SHA-256(copy)` against tag 21 before any decryption. A mismatch is a failed copy, and the reader tries the next (`…__manifest_hash_mismatch`);
3. runs the §3.5 checks with the key of the header's epoch, which may be older than the revision's;
4. parses the JSON and requires the plaintext to be **its own canonical re-encoding, byte for byte**. This refuses whitespace, duplicate keys, other escapes and number spellings such as `1.0`, which two JSON parsers could read differently and so show two different lists (`…__manifest_not_canonical`, `…__manifest_version_float`);
5. checks the keys above: `v`, `tag`, `total`, `notes` against flag `0x10`, and every entry.

Any failure is `manifestMismatch` or `SealedPackCorrupt`. The revision is then shown without assets ("asset list unavailable") and without the continued notes (tag 2's prefix, marked incomplete).

A kind-4 manifest is only ever reached through tag 21 of a readable revision. One that no readable revision names is ignored, never listed. §8.2's "uploaded under an old key" flag never makes one that is named unreadable: the maintainer's `enc` commits to its exact bytes. Maintainers are still warned of a late upload (below). A later revision may keep naming an unchanged older manifest: anyone who can open it could before.

**Upload before sign, same epoch.** A writer uploads the sealed assets and the manifest first, then writes the release. Every artifact it newly writes for a revision must carry, in its sealed header, the revision's `epoch`. After the final anchor re-read before signing (§5.3), if the write epoch has changed, the writer re-seals and re-uploads under the new epoch (or aborts) before it signs. Otherwise a rotation that lands during a long upload would leave the new assets readable to the member it removed. Readers also warn maintainers when a named kind-4 `packManifest`, which carries a `$createdAtBlockHeight`, was written after `H + GRACE_BLOCKS` for its header epoch `e`, `H` being the height of `stated(next(e))` (§8.2). How the warning is judged and shown:

- **The first upload decides.** The height is the list's first upload, the lowest `$createdAtBlockHeight` among its kind-4 copies. A later copy, such as a `dg reseed` of the same bytes, does not count.
- **Burned epochs.** A list whose header names a burned epoch is always late, as §8.2's burned clause makes any content under one.
- **No member exception.** The list stays readable, because the revision's `enc` commits to it. The warning is what a member removed by the rotation may read, whoever uploaded it.
- **What it says.** `dg release list` (JSON `assetListUploadedLate`) and the web release page say, to maintainers only: "uploaded under an old key, after the key was rotated: a member removed since may be able to read it; publish the release again with its files to seal a new list".
- **No verdict.** A list whose header no copy serves is not judged.

(forge-core `Collab::late_asset_lists`, forge-web `assetListUploadedLate`.)

**Storage.**

- **External storage only.** A writer stores a sealed release's asset objects and its kind-4 manifest on the external targets of the repository's storage policy (S3, R2, IPFS and the like). It never stores them as Platform `chunk` documents, even when the policy also names Platform. The kind-4 `packManifest` it records has `storage = 1` and `chunkCount = 0`.
  - Under a policy with no external target, a revision with new files is refused before anything is sealed or stored: `dg release create` says "no storage for the assets", and the web says it needs storage of your own. A revision that needs a new list only for notes that continue in it is refused when the list is to be stored, before anything is uploaded or written.
  - An edit that keeps the list as it is needs no storage.
  - Readers follow a kind-4 `packManifest` to wherever it says the list is, Platform chunks included, so a list another client stored on Platform still opens.
  - This matches forge-core (`dg release create`'s asset targets are the policy's external ones), forge-web (`NO_EXTERNAL_STORAGE`) and forge-import (the policy's non-Platform profiles).
- An object stored under a content name uses `sealedSha256`, **never** the plaintext `sha256`. A plaintext-hash name would tell an outsider which public binaries a private repository ships (§3.4's reasoning for `packHash`).
- A sealed manifest is not content-addressed across runs: a re-seal gives a new `packHash`. So a retried release reuses the manifest it already uploaded (it is on chain under its `packManifest`) instead of sealing a new one (release-asset-manifest.md §1.3). Before it seals a new list, a writer looks among its own kind-4 manifests (the same `$ownerId`) that no readable revision names and that were recorded after the revision it carries forward, newest first, opening at most four. It reuses one only when all of these hold:
  - it opens under exactly the write key;
  - it states exactly the list the writer would build: the same tag, the kept entries unchanged, then each new file with the same name, `sha256` and size (sealed, so its URIs and sealed hash are the earlier attempt's), the same continued notes and the same `source`;
  - each new file it names is still stored, sealed under the write epoch at its recorded sealed size (the writer reads the header of the file's first copy that answers).

  Nothing is sealed or uploaded again: not the list, not the files. A list under any other key (the epoch moved since) is not reused, and the writer seals anew. If the key moves after a reuse and before signing, the reused list is reported with what is left named by nothing. The search is best-effort: a candidate that cannot be read or checked is skipped, and the worst case is the old behaviour, a new list. The web lists the newest 100 kind-4 manifests of every uploader (no index narrows by `$ownerId`). It never bounds that query by the carried revision's `$createdAt`, which would show the node which revision the next one belongs to (§16.3). (forge-core `stored_asset_list`, forge-web `storedAssetList`.)
- `dg reseed` and mirrors copy the sealed bytes verbatim.

**Padding (optional).** A writer MAY pad a sealed asset's plaintext with zero bytes (for example to a multiple of 64 KiB). The manifest's `sizeBytes` and `sha256` stay the file's own. Readers MUST truncate the decrypted plaintext to `sizeBytes` before checking `sha256`. The reader rule is mandatory, so writers can adopt padding later without a format change (§16.6).

Vector `private_release_seal__manifest_kind4` pins the canonical JSON and its sealed bytes (830 B, `packHash = 4a3f5093cd8d639b3f998ec93e3ebb5628c53b819f12895a4a54c62f6e8746fa`). Its first asset is the 40,000-byte file of the §11 pack vector, sealed exactly as that vector seals it (`sealedSha256 = 7e7e4e4e…`, `sha256 = 8f272ca6…`).

### 16.6 What an outsider learns

Anyone with the chain and the storage learns:

- **The revisions.** That a release revision exists, when (`$createdAt`), which maintainer wrote it, and its epoch; so the number of revisions.
- **Revisions of one tag, within an epoch.** Which revisions share a tag (equal `tagName`), and so the number of distinct tags in that epoch and how often each was revised. Equal `tagName`s link nothing across epochs.
- **Lengths.** The `enc` length is the padded TLV length plus 29 bytes, so revision lengths come in 32-byte buckets. A flag change never changes the length (the flags record is always written), and an unpublish carries every field forward, so a yank or an unpublish is as long as the edit it follows. A change to the name, notes or target can move a revision to another bucket. Revisions of similar length by the same maintainer around a rotation can be guessed to be one tag: length and timing are a weak link across epochs, never a proof. The tag-only revision `v0.1` is 61 bytes of `enc`, like every other TLV of up to 32 bytes.
- **The manifest.** The kind-4 manifest's `packManifest`: uploader, time, sealed size (about the canonical JSON's size, so roughly the number of assets and the length of the continued notes), chunk count and storage URIs. Its `objectCount`, `tips` and `supersedes` carry nothing (§16.5). Timing likely links it to its release, even though the link itself is inside `enc`. The `kind` index lets anyone count a repository's kind-4 manifests, which is roughly the number of revisions with assets.
- **The asset objects** in storage: how many, their upload times and download patterns, and their sizes. The sealed header carries each object's exact `plaintextLen` (§3.2). Unless a writer pads (§16.5), those exact sizes can match an imported release to the public source release it mirrors, even with the source URL sealed. The importer warns about this on a private destination.
- **The likely target commit, by timing.** A `refs/tags/*` ref update just before a release names its commit in plaintext `newOid` (§7's commit-equality oracle). Sealing `targetOid` hides nothing the ref update shows; it adds nothing either.
- **Nothing from `delta` or `perTag`**, which are always 0.
- **Queries.** What a DAPI node sees of a reader's queries is traffic analysis, which is out of scope (§6). Clients never look up a tag by its keyed name (§16.3), so no query links a tag across epochs.

Hidden: the tag, the name, the notes, the flags (draft, pre-release, yanked, unpublished), the target commit, the provenance, the asset names, hashes and URIs, and which manifest a revision names.

A **removed member** keeps every revision, manifest and asset sealed under an epoch they held, forever, as for all content (§6). After the rotation they read nothing new: a writer re-seals the artifacts of a revision that straddles the rotation (§16.5). They cannot test tag names by dictionary in the new epochs.

**Keys and nonces.** A release's `enc` nonce is a hedged 96-bit random value under `K_doc,e`, shared with the epoch's other documents. The §15 bound is unchanged; releases only add to the per-epoch count. Manifests and asset files use per-file keys with counter nonces (§3.3), so no nonce repeats under any key. `K_tag,e` is used only as an HMAC key, and no subkey serves two purposes. The vectors use a fixed nonce and fixed file ids through the test-only constructors of §3.6, with a distinct file id per test manifest.

### 16.7 Vectors

**Where they come from.** The vectors are written by `tools/private-repos-vectors/gen.py`, the independent Python reference. `gen.py` also asserts §16.1's values and the `v1_0_0` TLV and `enc` against this document. forge-core's `private::release` (`crates/forge-core/src/private/release.rs`) and forge-web's `lib/private/release.ts` reproduce every file byte for byte in their conformance tests. The fixed inputs are §11's (`repoId = 0x11×32`, `$ownerId = 0x22×32`, `K_0`, `K_1`, nonce `000102…0b`).

**`private_release_seal__*`.** The input is the key, epoch, owner, nonce and release fields. The output is `tagHash`, `tagName`, the AD, the padded TLV, `enc` and the document's plaintext properties (`props`); or the writer's refusal (`malformed`, `tooLarge`).

- Accepted:
  - `v1_0_0` (125 B `enc`);
  - `v1_0_0_epoch1`, with a different `tagName` under epoch 1;
  - `tag_only`;
  - `prerelease_draft`;
  - `yanked` and `unpublished`, both carrying every field forward, and both as long as `v1_0_0`;
  - `imported_with_manifest`, with every tag and a 32-byte target;
  - `tag_named_like_a_branch`;
  - `at_enc_cap`, a 1536-byte `enc` with no room for padding.
- Refused:
  - `over_enc_cap`;
  - `illegal_tag`, `tag_64_bytes` and `empty_tag`;
  - `name_121_chars`;
  - `notes_continue_without_manifest`;
  - `target_oid_21_bytes`;
  - `imported_author_65_chars`, the writer's release cap;
  - `imported_author_without_url`.
- Also `manifest_kind4`, the sealed manifest.

**`private_release_open__*`.** The input is the reader's context (§11's shape) and a stored document, or a sealed manifest with the release's `tag`, tag 21 and flag `0x10`. The output is `readable` with the fields, `unreadable` with its reason, `malformed`, a readable manifest or `manifestMismatch`. Covered:

- opens: `v1_0_0`, `v1_0_0_epoch1`, `imported_with_manifest` and `late_rule_not_applied`;
- the burned clause: `under_burned_epoch_by_removed_owner` (`late`) and `under_burned_epoch_by_current_maintainer`;
- unreadable: `no_key`, `no_epoch`, `other_owner` and `enc_moved_to_other_tag`;
- step 0 and framing: `enc_version_2`, `tag_name_not_43_base64url`, `private_without_enc` and `public_with_enc`;
- the `tagName` check: `tag_name_hash_mismatch`, `tag_name_noncanonical_base64` and `tag_name_under_ref_key`;
- plaintext next to `enc`: `plaintext_yanked_next_to_enc` and `plaintext_imported_next_to_enc`;
- TLV:
  - the required tag and flags: `tlv_without_tag`, `tlv_without_flags` and `tlv_flags_zero` (readable);
  - bad flags: `tlv_flags_unknown_bit`, `tlv_flags_two_bytes` and `tlv_notes_continue_without_manifest`;
  - field values: `tlv_notes_empty` (readable, empty notes), `tlv_target_oid_21_bytes`, `tlv_illegal_tag_grammar`, `tlv_created_at_over_2_53` and `tlv_manifest_31_bytes`;
  - tags and framing: `tlv_title_in_release`, `tlv_tag_twice`, `tlv_extension_before_tag`, `tlv_truncated`, `tlv_extension_skipped` (readable) and `tlv_reserved_tag_22`;
  - provenance: `tlv_imported_without_url`, and `tlv_imported_author_100_chars` (readable: the reader's cap is §4.3's);
- the manifest:
  - `manifest_kind4` (readable);
  - binding to the release: `manifest_for_another_tag`, `manifest_notes_without_flag`, `manifest_over_size_cap` and `manifest_hash_mismatch`;
  - contents: `manifest_total_mismatch`, `manifest_not_canonical`, `manifest_version_float`, `manifest_sealed_size_too_small` and `manifest_sealed_entry_without_sha256`.

**`private_release_fold__*`** (§16.3, a pure function). The input is opened revisions: `id`, `createdAt`, `epoch`, `tagName`, status, `enc` and fields. The output is the live tags, the history, the count, the replays, `unknownTags`, `stale` and the hidden count. Cases:

- `publish_edit_publish`;
- `across_epochs`;
- `unpublish_and_republish`;
- `draft_not_counted`;
- `replay_ignored`;
- `tie_by_raw_id_bytes`, using the ids of `private_epoch__anchor_tie_by_raw_id_bytes_not_base58`;
- `newer_unopenable_same_tag_name`;
- `newer_revision_under_missing_key` and `older_revision_under_missing_key`;
- `late_and_malformed_hidden`.

**RC1 contract vectors** (`forge-contracts/schema/vectors.py`). These use the real `tagName` and `enc` of the `v1_0_0`, `v1_0_0_epoch1`, `imported_with_manifest` and `at_enc_cap` seal vectors, signed by `0x22×32`.

- Accepted, item R-02: those four documents.
- Refused, item R-02: the imported one with its manifest hash also in plaintext (`noPlain`), and the cap one with one more `enc` byte (`maxItems`).
- Accepted, item R-11: the sealed kind-4 `packManifest`, with `objectCount = 0` and no `tips`.

### 16.8 What the implementation changes (non-normative)

- **Readers first.** Today's readers (forge-core `newest_per_tag`, forge-web `newestPerTag`) would list a sealed revision as a release named by a 43-character hash. The first step, before or with any writer, is readers that open and fold per §16.3, and that hide every release carrying `enc` until they do.
- **forge-core.**
  - `private::keys` gains `K_tag,e` and `tag_name`.
  - `private` gains a `release` codec (`private::release`, promoted from the vectors' test-only reference): the TLV and its padding (§16.2), the AD, the open of §16.4, the manifest reader of §16.5 and the fold of §16.3. Its seal draws a hedged nonce and takes no nonce parameter (§3.6).
  - `rules::v2` gains `ContentKind::Release`, and `keyring::header_of` handles `release`.
  - `collab::v2::create_release` seals when the repository is private. It resolves the write epoch and reads the tag's revisions (from the `created` listing) to carry fields forward. It uploads the sealed assets and manifest under the write epoch, re-seals if a final anchor re-read moved the epoch, writes the release with `delta = 0` and no `oneLive` retry, then re-reads and warns (§16.3).
  - `releases()` opens and folds per §16.3.
- **`dg release`.**
  - `create` drops `require_public`. It seals every `--asset` with `PackCipher::seal` before upload and records `sealedSha256` and `sealedSizeBytes`. It writes the manifest (`packManifest` kind 4, `objectCount = 0`, no `tips`) through the push path, and states the 1507-byte budget.
  - `list` and `download` fold per §16.3. `download` checks `sealedSha256`, decrypts, truncates to `sizeBytes`, then checks `sha256`.
- **forge-import** writes a private destination's releases through `create_release_stored`: provenance in TLV 13, 14 and 20 and the manifest's `source`; every source asset it can download within its per-run budget, checked against the source's size and digest, sealed; the others as external links. A re-run compares the folded, decrypted current revision and writes only what changed. It warns that exact asset sizes can identify a mirrored public release.
- **forge-web.**
  - `lib/repo/releases.ts`: `readReleases` opens and folds sealed revisions, shows `unknownTags` and `stale`, and never calls `readReleaseCount` for a private repository.
  - `lib/repo/writes.ts` `createRelease` seals: `PRIVATE_RELEASE_REFUSED` goes.
  - `lib/repo/new-release.ts` seals the files and writes the manifest.
  - The new-release dialog shows the budget and the draft and pre-release switches.
  - `lib/private/conformance.test.ts` drops its skip of `private_release_*`.

### 16.9 Review (revision 2)

Two independent security reviews read revision 1 of this section: a Fable reviewer and a code-review validator. Both found no critical or high issue and no key or nonce reuse. Both confirmed the `K_tag`/`K_ref` separation, the injective AD, the canonical `tagName` comparison, the key-commitment argument and the contract fit. The Fable reviewer's verdict was "sound, with changes needed"; the validator's was "requires changes". Revision 2 applies every finding within the registered contract:

- **Replay by a signing key alone** (validator; the Fable reviewer raised the clock and tie side). The fold ignores a revision whose `enc` repeats an earlier one's. `$id` ties are broken on raw bytes. Writers re-read after the write and warn when they are not the newest (§16.3).
- **Length channel** (both). The flags record is always written, TLV padding goes to 32-byte buckets, and an unpublish carries every field forward. §16.6 was rewritten to match.
- **Kind-4 `packManifest` fields** (both). `objectCount = 0`, no `tips`, no `supersedes`, with an RC1 vector (§16.5).
- **Rotation during a long upload** (validator). The new artifacts carry the revision's epoch, and the writer re-seals if the epoch moved (§16.5).
- **Burned-epoch plant** (validator). The burned clause of §8.2 applies to releases, with vectors (§16.4 step 7).
- **Cross-epoch linkage by queries** (both). Clients never query by keyed `tagName` (§16.3).
- **Unreadable newest revisions and EarlierUse** (both). `unknownTags` and `stale` define exactly what can be known; EarlierUse is judged best-effort by `$createdAt` (§16.3).
- **Manifest parsing** (both). Canonical bytes, a 1 MiB cap, the entry shape, `notes` tied to flag `0x10`, and a non-empty `sha256` on sealed entries (§16.5).
- **Asset-size fingerprint** (both). Documented, with an optional writer padding that readers must support (§16.5, §16.6).
- **Coverage and consistency.** Fold vectors; step 0 now covers `delta`, the `tagName` shape and documents without `enc`; provenance needs its URL; distinct file ids for the test manifests; the nits in §4.3, §10, §11 and forge-v2.md.
- **Draft and pre-release flags** (Fable). Kept, because the owner asked for them, and marked sealed-only (§16.2).

## 17. Mixed repositories: members-only content in a public repository

A **public** repository may hold **members-only** content beside its public content: issues, comments and reviews only its members can read (DESIGN `mixed-visibility/DESIGN.md` §4.1, phase 1). This section is the rule level; the `enc` v0x03 / v0x04 envelopes, their key commitment and padding are §4.x. Nothing here changes a private repository. The user-facing account, with what stays public and what can still leak, is [Who can read what](audiences.md); the contract-level summary is forge-v2.md §5.1.

### 17.1 The members key ("lane 0")

A public repository's members key **is** a private repository's epoch chain (§2, §5): `repoKey` wraps, anchors, rotations, burned epochs, the repair check and the late-content rule run unchanged. A maintainer turns it on (`dg repo members enable`) by posting epoch 0: a self-wrap, then an anchor `config`, then a wrap to every current member whose role holds the key. Only the anchor differs:

- it is stamped `vis: "public"` (consensus refuses `"private"` on a public repository, 40127);
- it carries **no settings**: no `defaultBranch` or `protectedPatterns` in its TLV, and no plaintext `backend` or `archived`. Its TLV is empty at epoch 0 and holds only the chain link above it (tags 8, 9, 11, 12);
- rotations and re-anchors carry **nothing forward**: the repository's settings live in its plaintext configs only.

Vectors `mixed_anchor__*`. Every membership change keys on **"this repository has a members key"** (any sealed `config`), never on visibility alone: an add wraps the key to the new member, a removal (writer, triage, reader; a maintainer with the re-anchor of §5.3) rotates it, a role change to a role that does not hold the key would rotate it, but every human role holds it (owner, maintainers, writers, triage and readers; `members::holds_members_key`), so a role change never does. Readers (role 3) are members on a public repository too and hold the key; a `runner` document is not a membership and never receives a wrap.

### 17.2 Two predicates

`content_well_formed(doc, public)` admits the plaintext form or `enc` v0x03 (members) / v0x04 (specific people) with an `epoch` and no plaintext content field; v0x01 and v0x02 stay private-only. `git_plane_well_formed(doc)` admits the plaintext form only, for every kind, whatever `enc` carries: the settings fold, the config timeline and the ref fold read through it, so the members-key anchor (a sealed `config`) is never the newest settings row, and a sealed ref update is never a public ref. Every other public fold that reads plaintext fields as such (the public release fold, PR lookups by plaintext branch name) takes the plaintext form only too.

### 17.3 Reads are per document

Whether a document is sealed is read from the document (`enc` present, and `enc[0]`), never from the repository. A plaintext document is read as it is whatever keys the reader holds; a sealed one is opened with the members key, and a reader who cannot open it gets a **placeholder**: its id, author, time, number (an issue's or PR's), audience and `asMember`, and the reason (not a member; a member whose key source holds no encryption key; a member the key was not shared with yet, **E311**; a member whose key is locked, with no way to ask for its passphrase; or keys that do not open it, filed with a `badTag` or `CommitMismatch` under "not encrypted for this repo"). `dg issue view` / `dg pr view` of a members-only issue or PR prints its row and exits 0. A removed member's client still loads the members key when the reader holds a wrap from an earlier epoch, so content written before the removal stays readable to them, as in a private repository. A public repository's keys are loaded only when a sealed document is met, and an outsider never gets an error (E306, E307) or "not found" for one: an issue or PR read by number is "members-only" (**E313** where an error is the only answer). Placeholders are shown for documents carrying `asMember` or a thread's root; the rest are hidden and counted (DESIGN D14).

### 17.4 Approvals (D15)

A members-only review's plaintext `verdict` counts for **every reader** when it carries `asMember`, opened or not; the late-content rule is not applied to the verdict. Members who open the body see its text; an unopenable body never drops the verdict, so members and outsiders count the same approvals. A sealed review without `asMember` is a stranger's and does not count. Older clients drop every sealed review before counting, so they undercount and refuse a merge a current client allows (E804), never the reverse. Vectors `approval_count__*`.

### 17.5 Writing

- **Audience fixed at creation.** An edit keeps the document's audience: a members-only document is re-sealed as a whole; a plaintext edit of it, and a members-only edit of a public document, are refused before signing (vectors `mixed_edit__*`). Consensus `noPlain` admits an `enc` → `body` replace of a `comment`, so this is the clients' rule.
- **Make public by the author (mixed-visibility DESIGN §4.6).** The one audience change the clients allow: the author's replace of their own `enc` v0x03 or v0x04 issue, patch or comment in a public repository that removes `enc` and `epoch` and sets the plaintext as it reads now (`rules::make_public::audience_edit` returns `makesPublic`; vectors `make_public__edit_*`). On the live contracts `comment.path`, `patch.baseRefName`/`sourceRefName` and `imported` are immutable, so a made-public inline comment loses its path for everyone and sealed import provenance is refused (`make_public_changes`). A comment inside a members-only conversation is refused as a new public reply would be. A review is immutable: its author writes a public comment with `reviewId` and no `path`, `line`, `replyTo` or `commitOid` (consensus `reviewId … where $ownerId` admits only the review's author), and readers show the newest such comment by the reviewer in place of the review's text (`review_text_carriers`, vectors `make_public__review_text_*`).
- **Make public by a maintainer (DESIGN §4.6, D5).** A current maintainer (or the owner) publishes the per-object keys of members-only (v0x03) and specific-people (v0x04) issues, comments and reviews in a make-public bundle: a plaintext kind-7 artifact on Platform chunks (§18.3's layout) whose entries are `0x01` comment, `0x02` issue, `0x03` review or `0x04` pull request, `target` the document `$id`, `revision` its `$revision` and `key` that revision's `K_obj` (a member derives it under the epoch key and checks it against the document's commitment; a letter's is unwrapped from the maintainer's own slot, so a letter the maintainer was not sent cannot be bundled by them). By default the current revision; "Also publish earlier edits" adds one entry per earlier sealed revision of an issue (Platform keeps an issue's history, `getDocumentHistory`; comments and reviews keep none). A PR's entry is written only when its key publishes nothing members-only (`doc::bundle_would_publish_members_only`): a key opens the whole `enc`, so a PR from or into a members-only branch, whose `enc` holds that branch's name and the real head with its salt (§19.4), is left out (publishing its salt would also let anyone check the ref update that introduced its head); its author can still make its title and description public by an edit, which publishes only those. Readers show a PR's entry as a published key can check it (`doc::bundled_patch`, vectors `make_public__bundle_open_pr_*`): its title, its body and the name of each branch whose hash field is `sha256(name)`; a branch hashed under an epoch's ref key is never shown (a hash whose name the PR does not seal is malformed), nor are the real head and its salt (TLV 24, 27), so another client's bundle of such a PR shows no more than this one would write. A member who opens a bundled PR with their own keys reads it so, and it is still shown as made public. A PR's later edit stays sealed (a public edit cannot keep its branch names, which are immutable on the live contracts); readers say it was edited after it was made public. A text that continues in a kind-70 artifact is refused. **Readers** (`private::bundle::read_revision`, vectors `make_public__bundle_*`) honour a document entry only in a public repository, only in a bundle whose manifest's `$ownerId` is a current maintainer or the owner (anyone else's is ignored with no alert; on mainnet consensus refuses it, C3), and only for the document its `target` names: they rebuild the AD from the document's public fields, compare the commitment `K_obj` derives with the one in `enc` **before** GCM (a key that does not commit is a lying entry: an alert naming the bundle's author, and the entry is ignored), then GCM and the TLV (for a letter, its recipient list without a reader slot). A bundled revision is public for every reader, members included, and is shown as made public by the bundle's author. A published key alone also opens a copy someone minted under it (the AD is public), which is why a key is used only for the `$id` its entry names; members refuse such a copy anyway (§4.1). When the current revision is not covered but an earlier one is, its author sealed it again: readers say it was "edited after it was made public" (an issue shows the published revision from its history; a comment or review cannot). Once an entry's key opens a document's current revision (an entry that does not open it covers nothing), its author's client writes later edits as Public (the edit to Public above), and a reply under it defaults to Public; an issue sealed again reads, for every reader, members included, as the bundle published it. The relay reports each post a bundle made public as an `edited` event marked `dash_made_public`, which forge-notify sends to the post's author; the web inbox tells the author too.
- **A child's audience is a subset of its parent's.** Before sealing a comment, a reply, a review or an event value, the writer reads the parent (the target issue or PR, and a reply's thread root): a members-only comment on a public thread is allowed, a public reply to a members-only comment or a public comment on a members-only issue is refused, and an event value is sealed exactly when its target is. Without a request the default is the parent's audience.
- **`asMember` on every sealed write by a member**, and a write whose proof consensus refuses is never retried without it when it is sealed (a member removed meanwhile is told so).
- **The mainnet fields (DESIGN §4.11, M-B part 2)**, written only where the loaded contract declares them (sakura's declares none; `rules::aud`, vectors `aud__*` judge both shapes). An issue, PR, comment or review states its class in `aud`, from `enc[0]` (0x01, 0x03, 0x05: 1; 0x04: 2), absent exactly when `enc` is, and a member restates its current `writer` role in `mRole` on every create and replace that carries `asMember` (a maintainer leaves it out). A replace that drops `enc` (the author's edit to Public) drops `aud`, and there the contract lets it set `comment.path` once, so a made-public inline comment keeps its file (a PR's branch names stay unset: a members-only branch's name is keyed). An `event` or `authorEvent` carries its target's stored `aud` as `tAud`, and its value is sealed whenever `tAud` is set (also after a maintainer's bundle, which leaves the target at `aud = 1`); an author's value on a members-only target is sealed as an `authorEvent` where the type declares `enc`, and refused before signing elsewhere. Readers treat a document whose `aud` disagrees with its `enc` (an `aud` without `enc`, outside 1..2, or naming the other class) as malformed, before any key is used.
- **No members-only text at rest or in public storage.** The create journal's fingerprint is keyed for anything not public. A members-only pending review that `dg` keeps on disk is the draft sealed under the members key (`{"dashForgeMembersReviewDraft":1,"sealed":…}`), never plaintext; the web keeps a members-only draft in memory only. A members-only text that does not fit its field (the v0x03 room, 32 bytes less than v0x01's) is a **kind-70** artifact (§17.6) in `dg`; the web refuses it before signing until it writes kind 70 too. It is never stored as a public kind-6 artifact.
- Only members write members-only content: a non-member is refused before signing, a repository without a members key with **E312**, a member without a shared key with **E311**.

### 17.6 Artifacts: pack manifest kinds

`packManifest.kind` is an open integer (forge-v2.md §2); readers skip a kind they do not know, so the kinds below need no contract change (DESIGN D6). Sealed artifacts are DFPK files (§3): version `0x01` under an epoch key, or `0x02` with the specific-people slot header (§3.7); readers skip any other version (§3.5).

| Kind | What | Status |
|---|---|---|
| 7 | **make-public bundle**: plaintext keys that make sealed content readable to everyone (§18.3 has the layout); with 8, 9 and 11 written with `r = 0` where `packManifest.r` admits 0 (mainnet C3: only the maintainer operand passes it) | used: a maintainer's document entries (0x01–0x04, §17.5) and the epoch keys (entry 0x06) the owner of a repository made public published (§18.3) |
| 8 | **environment snapshot**: one environment's canonical JSON, padded to 512-byte buckets, sealed as DFPK `0x02` to the people its audience covers when it is saved, the writer first, at most 64 (§3.7): a group (Maintainers, Writers and maintainers, All members; resolved from the member documents at write time, never bots), a group plus people, or specific people. Never under the members key: phase-1 snapshots in DFPK `0x01` under the members key (audience Members, the "old format") are read only. `supersedes` names earlier counted snapshots of the same environment. Readers check the bytes against the owner-signed `packHash` before decrypting, and count a snapshot only when its `$ownerId` is a current maintainer (DESIGN D24); vectors `env_snapshot__*` (`env_snapshot__v2_*` for the current artifact) | used |
| 9 | environment registry | reserved (phase 4) |
| 10 | **key letter** (§20): a typed letter of keys sealed as DFPK `0x02` to its recipients, the writer first, at most 64: a branch as it is now (`branch`), a narrower branch's key generations (`branchKey`, phase 3F), a bot's post key (`postKey`, §23.2) and one job's keys (phase 4). Consensus admits it from a maintainer or a Write member; readers take it only from a current one (a `postKey` only from a current maintainer), after checking the bytes against the owner-signed `packHash`; vectors `key_letter__*`, `bot_post__letter*` | used: `branch` (phase 3G), `postKey` (phase 4A) |
| 64 + k | the members-only (sealed) form of plain kind k in a public repository: 64 git pack (one members-only branch's, D22), 65 object locator, 66 flat index, 67 history index, 68 release assets, 69 history version lists. DFPK `0x01` under the members key; **never `tips`** (a sealed kind's tips would be the real commits its blinds hide), and a kind-64 pack never supersedes another (§19.4) | 64 and 65 written by the git helper (§19.5); 66–69 defined, not written |
| 70 | **members-only long body** (64 + 6): the full text of a members-only issue, comment or review longer than its field, sealed as DFPK `0x01` under the members key at the write epoch, re-read before the write. A members-only field's trailer resolves only to a kind-70 copy, a public field's only to kind 6. The reader checks `packHash`, then the late-content rule on the copy's `$ownerId` and height, then opens it with any epoch it holds | used by `dg`; the web refuses members-only long text for now |

In a private repository every artifact is sealed under its usual kind (§3): kinds 64–70 are for the members-only side of a public repository only. `dg repo view` counts kind 0 only; `dg storage status` lists every kind and names 70 `members-only-long-body`.

### 17.7 Letters in documents: issues, comments and reviews for specific people

An issue, comment (inline ones included) or review may be a **letter** (`enc` v0x04, §4.1) in a public or a private repository: sealed to a list of identities its writer resolves when it is posted (mixed-visibility DESIGN §4.2, D2, D26). A pull request is not a letter yet (phase 3). Letters need no members key: anyone with an encryption key may send one and receive one.

*Who it goes to* (`rules::letters::plan`, `lib/rules/letters.ts`; vectors `role_group_letter__*`). The writer is slot 0, in the group or not; the rest follow in ascending identity id (base58) order; at most 16 in all.

- A **preset** resolves from the member documents at post time: *Maintainers* is the repository's owner and every `maintainer`; *Writers and maintainers* adds every `writer` with role 1 (never role 2 or 3). People named one by one are added to it.
- A **reply** under letters (the target, the comment replied to, the thread's root) re-lists them: a list as it was written, a group parent's group **as it is now** plus that parent's writer. Someone who joined the group since reads from the reply on; nobody reads an earlier letter they were not on. A reply may add people; a list that leaves out someone a parent letter went to is refused (the web's exact list), except people a group parent listed who have left the group since. A members-only or public child of a letter is refused; a letter under a members-only parent goes to members only.
- Recipient keys are each identity's highest-id usable ENCRYPTION key (§4.1 writer rule). Someone named one by one without one is refused before signing; someone from a group or a parent without one is left out and reported.
- The TLV names the group (tag 29) only when every recipient but the writer is in that group now; the recipients read it back as "maintainers when sent", "as listed by the sender": nothing proves it. A reader therefore honours tag 29 only on a letter that carries `asMember` (consensus proved its writer a member): a stranger's letter with a group tag is read, labelled and replied to as the plain list of its people, so a reply never re-lists a group on a non-member's word.
- The document carries `epoch = 0`, the repository's `vis`, and `asMember` when the writer is a member (a stranger's letter has none, D14).

*Reading.* `open_content` stays keyless (a well-framed letter is `Unreadable(Letter)` there); the collaboration readers (`collab::v2` `LetterKeys`, the web's letter opener) open each letter with the reader's ENCRYPTION keys and the identity keys of **that document's** `$ownerId`, fetched for it, under the §4.1 reader rule. An opened letter carries its recipients and group to the views. A reader who is not on it, signed out, or with no key gets a placeholder carrying the **recipient count** (`enc[1]`, public), never the text; D14's placeholder rule applies (shown when it carries `asMember` or is an issue or PR, else hidden and counted), so a stranger's letter is shown to its people and counted for everyone else. Relays and notice services learn the count only (`dash_recipients`).

*Writing and keeping.* A letter's text lives only in its own `enc`: a text too long for it is refused (there is no letter long-body artifact: a kind-70 copy would be under the members key, wider than the letter). An edit re-seals the whole letter to the same people in the same order, with their current keys and a fresh `K_obj`, and the same group; it is refused when one of them no longer has a usable key. An event whose value would be sealed (a label, milestone, assignee value) on a letter issue is refused for now; state transitions are not. A letter's text is never at rest: no draft keeps it, and `dg pr review` submits a letter review in one command (no pending review on disk).

## 18. Repositories made public: what readers do

A private repository's owner can make it public once (mixed-visibility DESIGN §4.10, D36): a **seal-off rotation** to a fresh epoch `E'` while it is still private, the flip of `repo.visibility`, a plaintext `config`, plaintext ref updates over a fresh plaintext pack of the refs the owner picks, and, for "Everything", a make-public bundle publishing the keys of every epoch below `E'`. Writing it is phase 5 (§18.5), and needs the mainnet contract (the live contracts freeze `repo.visibility`). This section is mostly what **readers** do, shipped long before so that a converted repository opens in every client that people already have (phase R6). A repository is **converted** when it is public now and has a `config` stamped `vis: "private"`; a repository can only ever go from private to public, so nothing else produces one. Everything below is derived from the repository's own documents; nothing is configured.

### 18.1 Documents

A document is opened as its **own** `vis` says (§4.1), not as its repository is now: a document stamped `"private"` in a converted repository is a private document, v0x01 (or v0x03), opened with any key the reader holds or the owner published, and otherwise the same members-only placeholder as before ("#N · members-only"). A type with no `vis` (an `event`) is its repository's, except a v0x01 one in a converted repository, which only the private era wrote. A document stamped `"public"` in a private repository cannot exist and is `Malformed`. The content predicate takes the document's own `vis` too (`doc_visibility`, `content_well_formed`), and so does the writer's audience check: a parent written while the repository was private does not bind a reply (an old thread takes public replies, DESIGN L3), though its audience stays the reply's default. Vectors `converted_repo_open__*`.

**The conversion facts** come from the `config` timeline alone (vectors `converted_repo_facts__*`): the **seal-off epoch** `E'` is the highest existing epoch with a `config` stamped `vis: "private"`, and the **conversion marker** is the first `config` stamped `vis: "public"`, by block height. This stated epoch is an upper bound: a member completing conversion also applies the sealed seal-off marker and any local boundary (§18.5), taking the lowest.

### 18.2 Packs and other artifacts

A public repository's artifacts are plaintext, except in a converted repository, whose artifacts stored while it was private are sealed (§3), and in a fork of one made by an older client. Every reader checks the first bytes of an artifact before it hands them on:

1. **Before downloading**, in a converted repository, a pack manifest recorded at or before the marker's block height (or any, before a marker exists) may be sealed: the reader reads its first 36 bytes (the first `chunk` of a Platform copy, which its uploader wrote, else a ranged read of an external copy). A `DFPK` header under an epoch the reader holds no key for, or of another version, is **skipped without downloading the rest**. A plaintext head (a pack pushed between the flip and the marker) is downloaded as usual. Vectors `converted_repo_skip__*`.
2. **After downloading** (the bytes verified against `packHash`), in any public repository, a `DFPK` artifact is opened with the epoch keys the owner published (§18.3), under the late-content rule (§8.2), or skipped. A member's own keys never open a public repository's artifacts: what they feed (a clone, a mirror, a browse index a push folds, a reindex, a repack) is public, and a member reads old content through its documents. A host that lies about the head can make a pack be skipped or downloaded in vain; it never makes anything else be read.
3. A skipped pack is set aside like a pack whose copies are down: a clone or fetch fails only when the wanted history needs it (E307), and a converted repository's published refs never do, since the conversion stores their history in a fresh plaintext pack.

`git-remote-dash` reads a public repository anonymously, as before (it never asks for an identity to clone a public repository). The gateway reads through it and counts no skipped pack toward a mirror's size. A **fork** never records a converted parent's sealed packs, even when the person forking holds the parent's keys: a fork has no key chain, so nobody could open them from it. A pack that may be sealed and whose first bytes no copy serves refuses the fork until it can be told apart.

### 18.3 Published epoch keys

A make-public bundle (`packManifest.kind` 7) is a plaintext artifact:

```
bundle = "DFRV" ‖ 0x01 ‖ count(u16) ‖ count × entry ‖ note (UTF-8, at most 1 KiB, may be empty)
entry  = type(u8) ‖ target(32) ‖ revision(u32) ‖ key(32)                                  (69 B)
```

Integers are big-endian. Entry types: 0x01 comment, 0x02 issue, 0x03 review, 0x04 pull request (a document revision's `K_obj`: a maintainer's bundle, §17.5), **0x06 an epoch key** (`target` = the repository id, `revision` = the epoch `e`, `key` = `K_e`), 0x40 a sealed artifact (`target` = its `packHash`, `revision` 0). A bundle that does not parse is ignored whole; readers skip entry types they do not read.

A reader honours an 0x06 entry only when all of these hold, and ignores it otherwise (vectors `converted_repo_keys__*`):

- the repository is converted (a private repository's bundles are all ignored);
- the bundle's manifest was written by the repository's owner (`$ownerId` of the `repo` document);
- `target` is this repository and `e < E'`, so nothing written from the seal-off rotation on is ever published;
- `e` exists and `COMMIT_e` derived from `key` equals the commitment of `e`'s anchor (§4.2, §5.4 rule 5). A key that does not match raises a `PublishedKeyMismatch` alert naming the owner, and the entry is ignored.

Each honoured key is added to the keys the reader holds, with every epoch its `prevEpochKey` chain reaches (§5.3). The write epoch never changes. Bundles that cannot be read publish nothing and never fail a read.

### 18.4 The minimum client version

A converted repository needs a reader with this section: an older one hands a sealed pack to git (the clone fails) and drops old documents as malformed. The first release with it is **0.2.0** (`forge_core::private::convert::CONVERTED_REPO_MIN_CLIENT_VERSION`, and its forge-web twin), which the "Make this repo public" dialog names: "People on Forge older than 0.2.0 can't clone it until they update."

### 18.5 Making one public: `dg repo make-public`

The writer side (phase 5A) needs a contract whose `repo.visibility` is frozen only once public (mainnet C1): `dg` reads the `immutable` entry of the loaded contract and refuses before signing (E103) where it is frozen outright, as on the live sakura contracts. Its steps, each reading the chain first so a run that stops is finished by running it again (`--resume`):

1. **The check**, signing nothing: the signer holds the current epoch key and no repair is pending (E307, E310); the private era's refs (the `vis: "private"` ref updates, opened with the member's own keys through the repository's *private view*) and settings; a work repository holding every private-era git pack the member opens; the refs each mode publishes (Code only: the default branch and the tags reachable from it, or `--ref`; Everything: every live ref); the secret scan (forge-secrets, the push helper's rules) of the objects the mode publishes and, with Everything, of every object of every private-era pack and of the current text of every opened issue, pull request, comment, review and event value (not scanned, and said so in the dialog: earlier revisions, deleted comments, long bodies kept in storage and sealed releases; a pack that could not be fetched blocks Everything); Everything's counts (documents stamped `vis: "private"`, their earlier revisions, letters apart, hide and bot-request events written up to the conversion marker, deleted branches and force-pushes, imported authors by host, and the authors who are no longer members); E812 for every environment whose chain holds a DFPK 0x01 snapshot that needs attention (§4.5); and the estimate.
2. **The seal-off rotation** (§5.5), by the owner while the repository is private, carries the sealed tag-65 marker below. A run adopts an existing owner marker even without a local record, checks below its boundary, chooses its refs again, and asks for the usual typed words. It never rotates a second time while that boundary is current.
3. **The flip**: the owner replaces `repo` with `visibility: "public"` and `defaultBranch`.
4. **The first public `config`**: the private settings as they are, written even when they equal the defaults, since it is also the conversion marker (§18.1).
5. **The code**: one push with `public` and `publish-private=<tip>` for each published tip through `git-remote-dash`, from the work repository built only from packs below the run's boundary. The explicit overrides let a Code only → Everything upgrade publish pre-boundary tips that kept members-only branches descend from; they never authorize withheld tips. The push's bases are public tips only. A ref that is public already, or that members continued as members-only after the flip, is not pushed.

   **5b. Keep for members.** After the flip, on every dg run (including a maintainer's `--resume` after conversion finished), compare the live private-era fold over all epochs with its fold below the same clamped boundary used by step 5. A changed branch whose tip public already reaches is skipped; a tip an ordinary members-only branch already contains is already kept. Otherwise push it through the helper with `-o members`, using a temporary public clone loaded with the private-era packs the signer opens. Keep its name only when it is neither live publicly, live below the boundary, a members-only name, nor the default branch. Otherwise use `members/<name>` (`-2`, `-3`, … on collision). Tags are reported, never kept. A taken parent name (for example a branch named `members`) can make the prescribed alias impossible. Report that branch as `Not kept: <name> (<reason>)`, along with branches whose names or history cannot be read or represented, and keep the other branches. Verify the new member refs; an unconfirmed ref is also reported individually. These per-branch failures allow the conversion to finish, remove its on-disk copy, and set a nonzero `notKeptForMembers` count in JSON. A service, push or cleanup failure instead leaves the run unfinished, prints its cause and `Not kept yet: run dg repo make-public <label> --resume`, and sets `keptForMembersError`. Always delete the temporary clone, including on failure. At the next keep step and finished-run cleanup, sweep interrupted `keep-*` clones under an OS lock that excludes an active keeper. A sweep failure after completion warns and preserves the directory without changing the completed result. If keeping and temporary cleanup both fail, report both causes and retain the original keep error. A terminated process releases that lock; the next run removes its plaintext copy. Readers use the existing members-only ref and pack rules; no private-era key is published by this step. The JSON result adds top-level `keptForMembers` as `{name, tip, keep}` objects, plus `keptForMembersError` and `notKeptForMembers`, leaving the step names unchanged. Without a boundary (a pre-marker conversion), there is no withheld interval to keep. Plan with exact tips first: already-public/already-kept tips need no clone or pack load. Before the push, show the planned branch count and a conservative cost estimate for a full sealed pack and browse index per branch on Platform. A keep-only resume asks for consent when no publication confirmation was typed; `--yes` accepts the normal prompt and `dash.confirm=never` skips it, while `dash.confirm=refuse` preserves the helper's actual cost cap even with `--yes`, and `dash.confirm=always` preserves its per-push prompt. Keep-only runs report that this run published nothing, set `keepOnly: true` in JSON, and report `mode: null` when the mode was inferred. An explicit owner `--resume --code-only` with no `--ref` is also keep-only once public refs exist. A bare resume on a computer without a record infers a placeholder mode only after the flip and only when public refs already exist; that run publishes no code. If no public refs exist, the owner must still say which mode to finish. Web conversions show owners and maintainers the pending count and this dg command, since the web does not write kept branches.

6. **Notifications** sign nothing: readers learn of the conversion from the flip, the marker and the bundles.
7. **The history** (Everything, the owner): make-public bundles (§18.3) of one 0x06 entry per epoch below `E'` the owner holds, at most 198 entries per bundle (one Platform chunk), published last. Bundles are built the same way on every run, so a bundle whose `packHash` the owner already recorded is not stored again.

Code only becomes Everything by running it again with `--everything`: steps 5 and 7 for what is not public yet.

**Seal-off marker** (distinct from the public conversion marker of §18.1). A private config of epoch `e ≥ 1` carries this tag-65 extension, last in its unpadded TLV, sealed in the existing v0x02 `enc`:

```
ver(1)=0x01 ‖ mode(1) ‖ conversionId(16) ‖ boundaryEpoch(u32) ‖ startedAtMs(u64)
[‖ replacesEpoch(u32)]
```

Integers are big-endian. Mode 1 is Code only, mode 2 Everything. The run id is random and kept in its local record too. The boundary equals the enclosing epoch. The client timestamp is informational. Start-over alone adds `replacesEpoch`. The signed config supplies the owner identity; Platform supplies its block height.

`active_seal_off(configs, owner)` / `activeSealOff` reads every config already fetched for anchor selection. Only the repository owner's configs stamped private at epoch ≥ 1 count, opened with that epoch's **anchored** key. A commitment differing from the anchor's is ignored. Configs at epochs the resolved chain proves burned are skipped: burned anchors carry no marker and their keys need not be held. Any other owner config that cannot be opened yields `Unknown`: refuse E310 and repair keys. Every counted tag-65 value supplies a candidate at its enclosing epoch; a wrong length, version, mode or boundary still supplies that epoch with unknown mode. A valid owner candidate at epoch `e` with `replacesEpoch = r < e` sets aside every candidate at an epoch at or below `r`. A local record at or below that threshold is also set aside. The active boundary is the lowest remaining epoch, with ties by (block height, raw document id). An unmarked rotation, settings config or re-anchor never clears it.

The run uses the lower of its local boundary still in force and the active marker, and reports a disagreement. While private it adopts a current boundary without rotating, waits/refuses E310 when the key epoch is below it, and refuses E310 when the key epoch is above it. In the last case alone the owner's start-over words authorize a new marked rotation whose `replacesEpoch` is the highest of the local record and every unreplaced owner candidate. This covers stale records on other devices and concurrent owner runs. After the flip, publishing stops below the lowest of the stated epoch, local record and marker, including on another device. A replacement observed after the final pre-flip read cannot raise the history cutoff above the boundary this run checked. A later resumed run can adopt the replacement at entry and check below it before publishing. A marker discovered only after the initial check requires another check below it. The current key and marker are read again before the flip.

The marker is inside immutable authenticated owner configs. If another maintainer's anchor wins the rotation, the owner writes and confirms a follow-up marked config under the winning key, repeating the settings and the anchor's chain link. The local record retains `replacesEpoch` until confirmation too: a start-over whose follow-up is interrupted finishes that marker without rotating again. No notice or flip precedes marker confirmation. If the owner marker exists only in a race-losing anchor and the winning-key follow-up never lands, readers ignore that marker. Another device without the local record cannot discover that unfinished boundary and may start a new conversion; completing the follow-up is required to make the boundary discoverable.

`config.enc` remains capped at 1536 bytes: 61 bytes of envelope leave 1475 TLV bytes. The largest link uses 77, and a start-over marker 37, leaving 1361 for settings. A 255-byte branch plus eight 100-byte ASCII patterns totals 1196 bytes with link and marker. Both checks dry-seal the marked anchor before rotation posts any wraps; oversized settings are refused with “shorten the protected patterns”. Neither contracts nor schema changes are needed.

Members opening the repository see the active marker as a conversion-start notice, qualified with “unless the owner starts the conversion over”. A replacement also warns that earlier writing may now be published. An external notice pointer carries `conversionId`, `boundaryEpoch` and, for start-over, `replacesEpoch`; `notice_for(conversion_id)` / `sealOffNoticeFor(active, conversionId)` refuses to create a pointer unless that exact run is active; `confirms_notice` / `confirmsSealOffNotice` confirms a received pointer against the owner marker. A pointer without a matching marker is unconfirmed. The current notification-service API has no conversion-start send action; external email/push delivery is not implemented here. The marker remains the authority.

Shared byte and rule vectors are `forge-contracts/vectors/seal_off_marker__*.json`, generated independently by `python3 tools/private-repos-vectors/seal_off_marker.py --write-vectors` and read by both stacks' conformance suites. The generator supports a separate `--check` for freshness; the suites do not invoke it, and CI does not currently run that generator check.


## 19. Members-only branches and pull requests

A public repository's members may keep **branches** and **pull requests** only they can read (mixed-visibility DESIGN §4.3, §4.4, D4, D21, D22). This section is the rule level: the blind, the documents, the member fold, the packs, the ledger and the publication guard. Vectors: `oid_blind__*`, `sealed_ref__*`, `sealed_patch__*` (both implementations, byte for byte), `members_pack_plan__*` and `publish_guard__*` (the git helper's, Rust only), generated by `tools/private-repos-vectors/members_git.py`.

### 19.1 OID blinds

The contracts index and fold commit ids in plaintext (`refUpdate.newOid`/`prevOid`, `patch.headOid`, a head update's `oid`, `review.commitOid`, `comment.commitOid`, `checkRun.headOid`). A members-only document puts a **blind** there instead, a salted commitment:

```
blind(salt, oid) = SHA-256("dash-forge/v2/oid-blind" ‖ 0x00 ‖ salt(32) ‖ oid)[0 .. len(oid)]       len(oid) = 20 or 32
```

`salt` is 32 fresh CSPRNG bytes of the document that **introduces** the commit, sealed in its `enc` (TLV 27) beside the real value (TLV 22, 23 or 24). No key is involved: without the salt nobody can test a guess (the salt is members-only), and publishing a salt lets anyone check what landed. A blind is as wide as its commit id.

- **Rule C.** A blind is computed once, by the introducing document (the ref update that pushed the commit; a PR or head update only for a commit no members-only ref update introduced). Every later field naming that commit **copies those bytes**: the PR's `headOid` and its head updates' `oid` (which also copy the salt into their own TLV 27, so each is checkable alone), reviews and inline comments (from the folded head), check runs, a merge into a members-only base. Re-blinding a commit under a fresh salt gives a value nobody folds: such a review or check run counts for no one (`oid_blind__pr_v4_recomputed_blind`). Blinds do not depend on the epoch, so a rotation changes nothing about them.
- **Nulls stay plain**: an all-zero `newOid` (a delete) and an absent `prevOid` (a create). That a members-only branch was created or deleted is public.
- **`prevOid` is blinded under the update's own salt**, never copied from the update that introduced the previous tip, so the public cannot chain a members-only branch's updates; within an epoch it still sees which updates share a name (`refNameHash`) and `force`.
- **The check** (`check(plain, real, salt)`, `oid_blind__check_*`): a null plaintext with no real value is `null`; a non-null plaintext without its real value or salt, or a null one with a real value, is `malformed`; a width other than the real value's is `width`; otherwise `ok` or `mismatch`. `width` and `mismatch` **keep the document and raise an alert** (consensus `oidWidth` checks each field alone, so it admits both): members fold a ref update on its real values and a PR on its blinds as written, like the public, so the two audiences never fold different documents. A writer refuses to sign either.

### 19.2 Members-only ref updates

A `refUpdate` or `protectedRefUpdate` with `vis: "public"`, `refName` absent, `refNameHash = HMAC(K_ref,e, name)` under the members key's epoch, blinded `newOid`/`prevOid` (§19.1), `force` plain, and `enc` v0x03 (§4.1, AD per §4.4, binding the blinds as written) whose TLV is `3 refName ‖ [22 newOid] ‖ [23 prevOid] ‖ 27 salt`, never padded. A writer refuses an id that is not 20 or 32 bytes, a `prevOid` of another width than `newOid`, and an update that names no commit (`sealed_ref__seal_*`).

A reader opens it as any members-only document (framing, epoch, key, commitment, GCM, TLV, the name-hash check of §4.5, the late rule of §8.2), then takes its **real values**: each plaintext OID checked against its TLV value under the salt (§19.1); a non-null plaintext OID whose real value is missing is malformed (`sealed_ref__open_*`). In a private repository ref updates are not blinded (v0x01, real ids in plaintext), and tags 22–24 and 27 stay reserved in every private document, v0x03 included (D38; the AD does not bind `vis`, so the reader takes the parse from the document's own `vis`, `sealed_ref__open_v03_private_blind_tags_reserved`).

### 19.3 What members and the public fold

- **Members** fold each ref name over the **union** of the public updates of that name (plaintext, §17.2's git-plane form) and the members-only updates they open, every one restated with `refNameHash = sha256(name)` and its real values, by the same `resolve_ref` as any repository (`sealed_ref__union_*`; `forge_core::refs::members_updates_of`, `read_members_refs`). The path is chosen **per document** (a plaintext update as written, a sealed one only by opening it), never by the repository's visibility. A **members-only update** is one carrying `enc` and stamped `vis: "public"`; it is opened only as `enc` v0x03 with its name only inside `enc`, and every other one (a plaintext `refName` beside `enc`, a later envelope such as a narrower branch's 0x06), like one under an epoch the reader does not hold, late or malformed, is **counted** (`unreadable`) and not folded. A private-era update of a repository made public is stamped private and is not a members-only branch. One name has one `refNameHash` per epoch, so a branch's history spans several hashes; the fold groups by the decrypted name.
- **Public names win** (D29): consensus cannot see a sealed update's name, so any member could seal one naming `main`. When a name's public updates alone resolve to a live branch, its members-only updates are left out with an alert (`publicName`, `sealed_ref__union_public_name_wins`), and members read the same public branch as everyone. A name whose public branch was deleted (V1c) or never existed folds the union.
- **The public** folds plaintext updates only: a members-only branch never becomes a public ref. It sees that sealed updates exist (their count and their distinct name hashes, `members_only_ref_count`), which the interfaces show as "this repository also has members-only branches", never as a number to outsiders (DESIGN §10). The counts appear only in machine-readable output: the gateway manifest's `membersOnlyRefsNotServed` and `dg verify-mirror --json`'s `membersOnly` (the distinct name hashes of the sealed updates, an upper bound: one per branch and epoch, deleted branches and junk `enc` included). A gateway holds no key and serves this public fold alone; `dg verify-mirror` shows both counts and judges neither (an omitted members-only branch is not a mismatch).

### 19.4 Members-only pull requests and head updates

A members-only PR is a `patch` sealed in `enc` v0x03 (§17.5) with TLV `1 title ‖ [2 body] ‖ 4 baseRefName ‖ 5 sourceRefName ‖ [13, 14] ‖ [24 headOid ‖ 27 salt] ‖ pad`:

| Field | Members-only source | Public source |
|---|---|---|
| `baseRefNameHash` | `sha256(base)` for a public base (so the public can verify a merge on it; it learns which public branch is targeted), `HMAC(K_ref,e, base)` for a members-only one | the same |
| `sourceRefNameHash` | `HMAC(K_ref,e, source)` | `sha256(source)` |
| `headOid` | the blind copied from the source's ref update (rule C); its real value and salt in TLV 24 and 27 | the plain commit; no 24, no 27 |

A **head update** of such a PR (`event` kind 16) carries the blind copied from the ref update that moved the branch in `oid` and the real head and that update's salt in TLV 24 and 27, with no value (TLV 15), sealed under the current epoch (the PR keeps its own epoch for its text and name hashes, §4.5). A writer refuses a `headOid` or `oid` that is not the blind of the real head it seals, a blind on a public source, a members-only source without its blind, and a head on any event but kind 16; the generic members-only writer takes no PR and no event with an `oid` (`sealed_patch__seal_*`). A reader keeps a mismatched one with an alert and trusts no real value for it (`sealed_patch__open_*`). Unlike a ref update's, a PR's `headOid` and a head update's `oid` are not bound into the AD (their types bind the number and the target): only the blind check ties them to TLV 24 and 27, so a document's own writer who changes them shows up as an alert, never as a tag failure. An **edit** of a members-only PR re-seals its whole content under the PR's own epoch and carries TLV 24 and 27 over (`collab::private::reseal_members_patch_edit`, the same bytes as the create when the text is unchanged).

Every reader folds the PR (`fold_pr_review_v2`, `count_approvals`, `checks_state`, verdict counts, check-run lookups) **on the blinds as written**. Members also keep a map from each **verified** blind to its real commit (`private::blind::BlindMap`) for git: diff, fetch, checkout, merge and display. They never put a real commit into a folded field: compared with blinded reviews and check runs it would count nothing (S5 V2), and every write path that copies the folded head (a review's `commitOid`, a check run's `headOid`, a head update's `oid`) would publish it. `pr_sync` finds a members-only PR by every hash its source may carry: `sha256(name)` and `HMAC(K_ref,e, name)` per held epoch (`private::members_ref::name_hashes`).

### 19.5 Packs by audience and the ledger

A push uploads one **public** pack (kind 0: `want` = the batch's new public tips not already public, `have` = P, the public tips the pusher holds, and nothing else) and then one **members-only** pack per members-only branch (kind 64: `want` = its new tip, `have` = P ∪ the batch's new public tips ∪ that branch's previous tip; none when the bases already reach the tip) (`members_pack_plan__*`, `members_git::plan`). P-only bases for the public pack are required for correctness: with members-only tips among them, a pusher repository with a reachability bitmap leaked a members-only blob into a public pack as a delta base (S4). No members-only pack ever uses another members-only branch's objects as bases, so publishing one branch's pack exposes no other. Members-only artifacts (kinds 64–69) are DFPK `0x01` under the members key's write epoch, carry **no `tips`** (the browse indexes name what they index inside the sealed artifact), and a kind-64 pack never supersedes another.

**The members-only browse index (kind 65)** (`pack::members_index`, vectors `members_index__*`, both implementations). Each members-only pack gets its own index, written by the pusher right after the pack to the same storage: plaintext `"DFML" ‖ 0x01 ‖ packHash(32) ‖ objectLocator`, where `packHash` is the kind-64 pack's and the locator is the kind-1 layout with every row at `packRef` 0, that pack. The manifest's `objectCount` is its row count. A member's browser reads a members-only branch through the public index plus these: it opens a kind-65 artifact with the members key and trusts it only when it names a kind-64 pack it holds, comes from that pack's own uploader and indexes every object of the pack (its row count is the pack's `objectCount`); it then range-reads the pack like any sealed pack (§3.5) instead of downloading it whole. A pack without such an index, or with one that fails any of this, is downloaded whole and indexed in the browser. A later layout version is skipped, never fatal. Kinds 66–69 are not written: the flat and history indexes are read for a repository's default branch, which is always public (D12), and members-only release assets wait for members-only releases.

The clone's **sealed-object ledger** is `<git common dir>/dash/sealed-ledger` (`members_git::ledger`): the header `# dash sealed-object ledger v1`, then append-only lines `commit <40|64 hex> [<audience>]` (every members-only ref's `newOid` the clone fetched or pushed, a members-only tag's tag object included) and `pack <64 hex> [<audience>]`. The optional audience column is absent (or `members`) for the members key, and any other token (`[a-z0-9:._-]`) is a narrower audience (phase 3F), kept as the narrowest recorded per id. A first line other than the header, or any other entry line (another keyword, a tab, upper case, a malformed id), makes the ledger **unknown**, never empty: a new entry type is a new version. It is created empty on a clone or the first fetch into a repository with no refs (only a clone of the dash remote, below), never because it is missing (written to a temporary file and linked into place, so a crash never leaves it without its header), and appended to (synced) by the helper for every members-only object it fetches or pushes.

### 19.6 The publication guard

Before anything is signed, once per push batch, the helper runs `members_git::guard::guard` over its object graph (every git call under `GIT_NO_REPLACE_OBJECTS=1` and `GIT_GRAFT_FILE=/dev/null`; P fetched first):

```
S := ledger commits ∪ { every members-only newOid the pusher decrypts from the fold history }
     ∪ { plaintext newOid of private-stamped v0x01 ref updates at epoch ≥ stated E′ }
     ∪ { the batch's new members-only tips }
public update (dst, T), T ≠ null:
  a members-only tag object in T's peel chain                     → finding (tag)
  T' a commit: rev-list(T' ^P) \ rev-list(T' ^P ^S)               → finding (commits)
  T' a tree or blob in objects(S ^P)                              → finding (object)
  dst under refs/notes/: a note naming a members-only object       → finding (note)
  dst = refs/replace/<X>, X members-only                          → finding (replace)
members-only update (dst, T): commits it adds that only a narrower audience holds (recorded narrower, not also members-only) → finding (commits)
any finding → refuse the whole batch (E805); each -o publish-private=<T> lets that tip through and lists what it publishes
public update (dst, T) of a commit, allowed and said:
  a gitlink (mode 160000) naming a members-only commit, introduced by a commit T adds      → note (gitlink)
  opt-in (git config dash.patchIdCheck true): a commit T adds whose `git patch-id --stable`
  equals a members-only commit's                                                       → warning (remade)
```

The keyless private-stamped set includes both ordinary and protected ref updates, excludes deletions, and activates the guard even before any branch has been kept. The stated E′ comes from the conversion config timeline; when the clamped boundary is earlier, kept members-only refs cover the gap.

It **fails closed** (E806) in a repository with a members key when no key is at hand and there is no ledger, and, in any repository, whenever the ledger is unknown (it is the clone's, shared by every dash remote it pushes to, and another version may record what no key here opens). An empty ledger and no key lets a push through with one line (`noKeyEmptyLedger`). A gitlink to a members-only commit publishes the commit's id and none of its content (an oracle only): it is allowed and the helper names it (`Outcome::gitlinks`; a gitlink is noted where a commit introduces it, an entry that differs from at least one parent's, as `git log --raw -m` lists it). Commits re-made with new ids (a cherry-pick, a rebase) are out of scope: the guard stops accidents, not intent. With `git config dash.patchIdCheck true` the helper also compares patch ids and warns, naming each public commit beside the members-only commit with the same changes (`Outcome::remade`); the push goes on (S4: about 1 s over 2k members-only commits). Vectors `publish_guard__*` cover S4's scenarios that need no git: merges, fast-forwards, squashes, tags lightweight, annotated and members-only, notes, replace refs, trees and blobs as targets, a force-pushed-away branch, a batch whose new members-only tip a public tag names, the override, the unavailable and empty-ledger cases, the narrower-audience rule, gitlinks and the patch-id warning.

### 19.7 Reading and writing them (`dg`, the collab plane)

What the clients do with §19.1–19.4 (DESIGN §4.3, §4.4; `forge_core::refs::MembersUpdates`, `repo::RepoService::read_members_refs`, `collab::v2`):

- **The member view.** A member's refs of a public repository are the §19.3 fold, each name marked members-only when the update that set its tip is a members-only one (a name whose public branch was deleted and that then went members-only is members-only). Beside every folded members-only update the reader keeps the blind its `newOid` carries and that blind's salt, when the blind checked: rule C's source for every PR head and head update that names the same commit (`MembersUpdates::blind_of`). Anyone else learns only `members_only_ref_count`, shown as "This repo also has members-only branches."
- **A members-only PR's head** stays the blind as written in every fold (`PatchView.head`). An opened PR whose TLV 24 checks against its `headOid` also names its real head (`Patch::real_head`), and every checked blind of the member fold maps to its real commit (`MembersUpdates::blind_map`): git (fetch, checkout, diff, publish) uses those, never a folded field.
- **Merge verification** of a PR into a members-only base: the base's tips are folded on real values and each is restated as the blind its update carries (`MembersUpdates::merge_base`), since a merge into a members-only base copies the blind of the update that landed it. A public base is folded as for any PR. A reader who cannot read the base gets no tips ("merged (unverified)", S5 V3b).
- **Finding a members-only PR by its branch** (`patches_from_branch`, `prs_following`, `pr_sync`): the `sourceRef` index is read under `sha256(name)` and, for a reader holding the source repository's members keys, under `HMAC(K_ref,e, name)` for every held epoch (`members_ref::name_hashes`); the members-only rows are opened and matched on their decrypted `sourceRefName`. A PR is "already at the new tip" when its folded head is the new commit or its blind.
- **Writing.** A members-only PR is sealed by `seal_members_patch_props` with how its branches are seen: a public base or source by `sha256`, a members-only one by its keyed hash, a members-only source's head as the blind its newest checked ref update carries, sealed beside the real commit. A head update (`dg pr sync`, and the push helper's `pr_sync` for the members-only moves it hands over) is a member's `event` kind 16 sealed by `seal_members_head_update_props`, its `oid` the blind of the ref update that moved the branch, looked up in the member fold after the push (an `authorEvent` cannot carry `enc` on the live contracts), written only by a signer whose role writes member events. A members-only branch's move never gives a public PR a head update. A pull request for specific people is refused in a private repository (its names would be hashed with the public `sha256`). A PR from a members-only branch, or into one, is members-only whatever was asked.
- **Merging into a public base** is a publication (`dg publish --pr N`): the branch is squashed into one commit on the base by default (or published with history with `-o publish-private=<tip>`), and the merge transition names the public commit's real id. The publish checks what `dg pr merge` checks first (ready, a base that existed when the PR was opened, the merger's role, the branch policy's approvals, checks and merge methods), and re-running it after a failed transition records only the merge. A merge commit with members-only parents is never produced; `dg pr merge` refuses a PR from a members-only branch. A PR's members-only base is folded for members only when the PR itself is members-only, so members and the public fold a public PR alike.
- **Not yet:** members-only releases (they need an envelope of their own; readers keep counting a sealed release in a public repository as hidden), and merging a members-only PR into a members-only base from `dg`. A maintainer makes a members-only PR between public branches public with a bundle (entry 0x04, §17.5); a PR from or into a members-only branch only its author can make public (title and description), since its key would publish the branch.

### 19.8 The git helper

`git-remote-dash` wires §19.2–§19.6 into `list`, `fetch` and `push` of a public repository (`crates/git-remote-dash/src/members.rs`, `helper.rs`).

**List and fetch.** The helper reads the repository's history once and folds the public view. Only when it holds members-only ref updates does it look for the reader's members key: the identity is loaded only when a key source is set up, so an anonymous clone stays anonymous, and a key file sealed with a passphrase is opened on a plain fetch only when the clone already holds members-only commits (nobody is asked for a passphrase only to learn whether they are a member). With the key, `list` answers the member view (§19.3, real names and real tips) and the fetch downloads the members-only packs (kind 64) as well (`list` reads them first, so a members-only branch no stored pack holds, such as a ref update written without its pack, is left out with a warning instead of failing the whole fetch; a clone that already holds its commits keeps it), each opened with the reader's own members key under the late-content rule (§8.2); every other pack of a public repository still opens only with keys its owner published (§18.2). Before a members-only pack is indexed, the clone's ledger records it and every members-only `newOid` the reader decrypts from the fold history (a clone without a ledger gets one now: no helper before this one could fetch members-only objects). A clone fetches members-only branches only once its `pre-push` hook is in place and git runs this helper: the hook is installed in the repository's own hooks directory, and a `core.hooksPath` directory gets it only from `dg doctor --install-hook`. git sends a `git ls-remote` the same `list` as a fetch, so in a clone that already has refs a `list` installs nothing: it answers the member view, and the first members-only fetch installs the hook in its `fetch`, before anything else, then reads the members-only packs (a members-only branch no stored pack holds then fails that fetch; the next one leaves it out with the warning). The `list` installs it at once when the hook cannot wait: a clone being made (no refs yet: a failed clone is deleted, so its retry would meet the same `list`), a clone whose ledger records members-only commits and lost its hook, and a clone that already holds an offered members-only tip (git sends no `fetch` for objects it has). Until then, and when another `git-remote-dash` comes first on `PATH`, the fetch takes the public view with an E810 note, or fails with E810 when the ledger already records members-only commits. **The fetch fails closed:** a clone whose ledger records members-only commits (or cannot be read), whose remote-tracking refs for this remote hold a branch the public view lacks (or that fetches a URL, where it cannot tell), and whose key cannot open them now fails with E806 rather than serve the public view, which would let `git fetch --prune` delete its members-only branches. A clone writes a commit-graph after its first fetch of a repository with members-only packs (the guard walks that history on every push, S4). A wanted history that still has a gap after every pack, in a repository with members-only packs, is a merge whose members-only parent this reader cannot open (a conforming client never makes one): the helper grafts each merge with a parent it holds and one it does not to the parents it holds (`refs/replace/<M>`, recorded in `<common dir>/dash/grafts`; a commit none of whose parents is here is lost history and is never grafted) inside `fetch`, before git's connectivity check, marks the packs it indexed `.promisor` with the remote as their promisor (`extensions.partialClone`), so `fsck`, `gc` and `repack` keep working, and warns that the history is incomplete there.

**Only a clone of the dash remote.** The helper keeps its state (the repository pin in git config, the ledger and the fetch records in `<common dir>/dash/`, the `pre-push` hook) only in a repository that is a clone of the dash remote it serves: git named a remote the repository's own config defines (`git fetch origin`; `git clone` writes `origin` first; any `url` or `pushurl`, since `insteadOf` may rewrite it), or a remote of its own config has that exact URL as its `url` or `pushurl`. A bare `git ls-remote dash://…` or `git fetch dash://…` in another repository (or outside one, or naming a remote only `git -c` or a global config defines) writes nothing there and gets the public branches only ("only a clone of it fetches them"); a members-only branch pushed from one is refused (E810), and a push from one keeps only what it needs to retry (its journal under `<common dir>/dash/`). In a clone with refs, the pin is checked at `list` and recorded by the fetch or push after it, never by a `list` alone; a clone being made records it at its `list`.

**Push.** Each accepted ref gets its audience before anything is built (DESIGN D12, `members::decide`): an existing ref keeps its own (`-o members` on a public branch is E809, `-o public` on a members-only one E805); a new branch takes the first of `branch.<b>.dashAudience` (`dg branch new --members`), `-o members` / `-o public`, inheritance (its new commits build on members-only ones) and `dash.newBranches`; else, once the repository has a members-only branch, the owner is not its only member and it is not empty, E811 once per clone (`<common dir>/dash/new-branch-asked`), and public after that. The default branch is always public (members-only asked for it is E809); a tag follows inheritance only. The inheritance check includes the keyless withheld private-stamped `newOid`s as well as ordinary members-only tips, so a new branch or tag building on withheld code inherits the members audience even before the keep step. Members-only asked for in a repository without members-only content is refused, never public. Then the guard (§19.6) runs once over the batch, with S from the ledger, the member view's decryptable `newOid`s, the keyless withheld private-stamped `newOid`s and the batch's members-only tips, and P the live public tips: E806 refuses the whole push when it cannot run, E805 when it finds anything, naming the first commits as `%h %s` with a count and the members-only branch a held tip reaches them from. `-o publish-private=<oid>` is honoured only when given on the command line (a `push.pushOption` value is ignored with a warning, security L6). The public pack's delta bases are P only; each members-only branch gets its own pack (kind 64, DFPK `0x01` under the members key's write epoch read now, §5.3) planned by `members_git::plan`, priced, guarded and stored like a public pack, and kept sealed under `.git/dash/sealed/` until its refs land so a retry stores the same bytes. The ledger records the members-only tips and packs after the packs are stored and before any ref names them, and the first members-only branch a clone pushes needs the `pre-push` hook in place, as a fetch of one does (else E810). Without the key, a push that deletes a branch this clone knows as members-only (from `refs/remotes/<remote>/`), or creates a public branch of that name, is refused (E806): written without the key, it would publish the name. A graft the helper wrote is never pushed. A push to a **private** repository from a clone whose ledger records members-only commits runs the same check with every ref treated as public, against the repository's refs and the public tips the clone knows: a private repository's members are another audience (D21 rev 4). Members-only ref updates are sealed per §19.2 and read back through the member view; their moves go to the PR head sync like any branch's, which moves a members-only PR with a sealed head update and gives no public PR a head update (§19.7). The hook point for `branch` key letters to runner bots (phase 4) writes nothing yet.

**The pre-push hook (E810).** `<hooks dir>/pre-push` hands git's arguments and input to `git-remote-dash --pre-push` (by the absolute path of the helper that installed it, else the one on `PATH`), then runs a `pre-push` hook that was there before (kept as `pre-push.dash-chained`). The check runs the guard with the ledger as S (no key needed), every ref as public, and P the public tips the clone's fetches and pushes listed (`<common dir>/dash/public-tips`) plus what the remote already has (its tips in git's input; never `refs/remotes/<remote>/*`, which holds a dash remote's members-only branches under their real names while `pushurl` or `pushInsteadOf` sends the push elsewhere). It also refuses the grafts the helper wrote. An empty or missing ledger passes; an unreadable one is refused (E806). A dash remote served by this same helper is left to its guard, which knows each ref's audience; another helper's dash remote is checked like any remote. `git push --mirror` to a backup sends members-only branches, so it is refused; `git push --no-verify` skips the hook and is a publication.

After storing each members-only pack the helper writes its browse index (kind 65, §19.5) to the same places, best-effort: a failure is a warning, and members' browsers then read that pack whole. On a public push that passes, the guard's gitlink notes and (opted in) patch-id warnings are printed (§19.6). Pack building (`pack::build_pack`) ignores replace refs and a legacy graft file, as the guard does.

### 19.9 Check runs on members-only branches

A `checkRun` is a public document in the forge-community contract: its `headOid`, `name`, status, conclusion and times are plaintext, and the live contracts cannot tell a blind from a commit id. A run on a members-only branch therefore carries only what may be public (DESIGN §4.3 "CI on a members branch"; `private::members_check`, `forge-web/lib/private/members-check.ts`):

- **`headOid` is the commit's blind** as the ref update that introduced it carries it (rule C), or a members-only PR's `headOid` as written, so the PR's `checks_state` counts it. The run is found and keyed by that blind; the real commit never appears.
- **The name is opaque**, keyed per pushed commit by the blind's salt (TLV 27), which members hold and nobody else does, so the public cannot link two pushes of one branch by their check names, as it cannot link their blinds:

```
K_name  = HMAC-SHA256(salt, "dash-forge/v2/check-name")
name'   = base32(HMAC-SHA256(K_name, 0x01 ‖ name))[0..16]                (RFC 4648 alphabet, lower case, 80 bits)
```

- **No text.** No `summary`, `detailsUrl`, `externalId` or `artifacts` (`CheckReport::members_only`; where forge-community declares `checkRun.aud` (M1) the run is created with `aud: 1`, so consensus refuses that text). Without an external id, a report continues the reporter's open run of that (opaque) name on that blind, as on a private repository.
- **The log is sealed** and named by `logUrl` (`https://` or `ipfs://`) with `logSha256` over the sealed bytes, which anyone may fetch and none but members open. Its header names the check, so members resolve the opaque name by opening it; a runner attaches a log to every report, even a queued one (the header alone), so a member reads the name before the run finishes:

```
K_log   = HMAC-SHA256(K_name, 0x02 ‖ nonce)                               (0x01 and 0x02 keep K_name's two uses apart)
AD      = "DFCL" ‖ 0x01 ‖ u8(len(blind)) ‖ blind ‖ name'
P       = u32(len(H)) ‖ H ‖ u64(len(log)) ‖ log ‖ 0x00 … (to a multiple of 4,096 bytes)
H       = {"head":"<real commit, lower-case hex>","name":"<check name>","v":1}  (exactly this form)
log URL → "DFCL" ‖ 0x01 ‖ nonce(12) ‖ AES-256-GCM(K_log, nonce, P, AD)
```

  `H` is read only in its one canonical form: these three keys in this order, no spaces, JSON's shortest escapes, lower-case hex (a header a reader would re-serialise differently, such as a key written twice, `1.0`, an escaped `/` or a byte-order mark, is refused), so every reader reads the same name. A reader refuses a sealed log that does not open, whose padding is not zeros, whose header is not that form, or whose header names a check that does not hash to the run's opaque name or a commit whose blind is not the run's `headOid`: a log moved to another run, or another commit, does not open there. A later version byte is skipped, not treated as corruption. Vectors `members_check__*` (name, seal, open and its refusals).
- **Who reports.** Until branch key letters (phase 4: a kind-10 `branch` letter carries the head, the salt and so `K_name`), the reporter is a member: `forge-runner` with `members_branches` runs as a member identity holding its encryption key, and `dg ci report --members-branch <b>` looks the commit's blind and salt up in the member fold (`MembersUpdates::sealed`), real commit or blind given.
- **Reading.** `dg ci status` and `dg ci log` read a member's commit on every blind the member fold maps it to and open each run's log for its name; the public sees each check's outcome under a 16-character name and never the branch, the commit or the log's text.

## 20. Key letters (kind 10)

A **key letter** hands keys to specific people without the members key (DESIGN §4.3 "Branch keys for CI and people", §4.9 "Key letters"; `forge_core::private::key_letter`, web `lib/private/key-letter.ts`; vectors `key_letter__*` from `tools/private-repos-vectors/key_letters.py`).

### 20.1 The letter

The artifact is a DFPK `0x02` file (§3.7) to its recipients, the writer in slot 0, at most 64, stored on Platform chunks as a kind-10 `packManifest` (`objectCount` 0, no `tips`, no `supersedes`). Its plaintext is a JSON object in an environment snapshot's canonical form: keys sorted by code point, no whitespace, strings with exactly the escapes `\"` `\\` `\b` `\f` `\n` `\r` `\t` and a lowercase `\u00xx` for every other C0 control (everything else raw UTF-8, no lone surrogate), integers `0 ..= 2^53 − 1` only, `true`, `false`, `null`; padded with spaces to a multiple of 512 bytes, at most 64 KiB. A reader takes only those exact bytes (re-encoding must reproduce them). `type` (a string) and `v` (an integer) are always present; every type has its own fields and version, and a reader skips a type or version it does not know.

**Reader rule.** A letter counts only when its manifest's `$ownerId` is a **current** maintainer or Write member of the repository (as consensus admits the manifest; a letter from someone since removed or demoted is ignored), its bytes hash to the manifest's `packHash` and match `sizeBytes` before anything is decrypted, the sender key is that owner's ENCRYPTION key named in the header, and a slot opens to the reader's ENCRYPTION key (the letter reader rule of §3.7).

### 20.2 `branch` (v 1): one members-only branch as it is now

```
{"asOf":ms,"checkNameKey":hex32,"head":[blind,oid,salt],"name":"refs/heads/…",
 "packs":[[packHash,K_pack],…],"refNameHash":hex32,"type":"branch","v":1}
```

- `name`, `refNameHash`, `head` and `asOf` come from the members-only ref update that set the branch's tip (§19.2): its real name, its keyed `refNameHash`, its blind `newOid` with the real commit and the salt, and its `$createdAt`. `head` must check (§19.1) and must not be null.
- `packs` are the members-only packs (kind 64) the writer chose to cover `rev-list(head ^P)`, P the public tips (D22 keeps them per branch, §19.5), each with its own file key `K_pack,e,fileId` (§3.3, read from the pack's header under the members key). A file key opens that one file and nothing else; the members key is never in a letter. Sorted by `packHash`, each once, at least one.
- `checkNameKey` = `HMAC-SHA256(salt, "dash-forge/v2/check-name")` of the head's salt: the key that names the head's check runs (phase 3D), so the recipient can read which checks ran on it. A letter whose `checkNameKey` is not its salt's is malformed.

**Writing** (`dg branch share <b> --to @x`): a member with Write or more who holds the members key, from a clone holding the branch's tip and the public tips, shares a branch whose newest push is a current member's. It opens every members-only pack, indexes each in a scratch repository under `<git common dir>/dash` that borrows the clone's objects (its own objects are those before the delta bases `index-pack --fix-thin` appends), and picks packs until they hold every object of `rev-list --objects head ^P` and every delta base they need that P does not reach, preferring at each step the pack carrying the fewest commits not on the branch. Objects the chosen packs carry beyond the branch and P (stored with its commits by another members-only branch, or by an earlier push since overwritten) are counted and shown before the confirmation. It writes one letter to the recipients and itself. It is a snapshot: a later push to the branch is under the members key, which the recipient does not hold; sharing again writes a new letter.

**Reading** (`git-remote-dash`, a reader with an identity whose members key does not open the branch): `list` adds each shared branch at its `head` when a letter from a current maintainer or Write member names a members-only ref update of this repository with that `refNameHash` and that blind as `newOid`, written by a current member (not a bot), and its packs are kind-64 manifests of this repository stored by a current member. The newest such letter per name wins; a public branch of the same name wins over it. The fetch downloads those packs, checks each against its `packHash` and opens it with the file key alone (`pack::open_with_file_key`; a key that does not open it sets the pack aside and the branch is left out with a warning); the clone's ledger records the head and the packs first (they are members-only commits, §19.5), the clone's public tips are remembered for the `pre-push` hook (§19.8), and the hook must be in place, as for any members-only fetch. Letters a reader opened that are not addressed to it are remembered per identity (`<common dir>/dash/letters-not-for-<id>`) and not fetched again; the branches it was given are listed in `<common dir>/dash/shared-branches`. **Fail closed:** a clone holding shared commits whose shares can no longer be read fails the fetch (retry), and one whose shared branch is no longer shared (its writer lost Write access, or the push it names was by someone since removed) fails with E806 naming the branch and how to forget it locally, rather than let `git fetch --prune` drop it. The recipient sees nothing pushed to the branch later.

## 21. Narrower branches (phase 3F)

A branch can be for fewer people than all members: Maintainers, Writers and maintainers, a group plus people (`maintainers,@ci-bot`), or people. It has its own **branch key** in generations, which only its audience receives (mixed-visibility DESIGN §4.3 "Narrower branches", D34, D39; `forge_core::private::branch_key`, `forge_core::narrow`, web `lib/private/branch-key.ts`; vectors `branch_key__*` from `tools/private-repos-vectors/branch_key.py`, and the narrower `publish_guard__*` cases).

### 21.1 Keys, ref updates and packs

```
K_br,g      = 32 random bytes, generation g = 0, 1, …
PRK_br,g    = HKDF-Extract(salt = repoId, IKM = K_br,g)
KCV_br,g    = HKDF-Expand(PRK_br,g, "dash-forge/v2/br-kcv" ‖ 0x00, 14)
refNameHash = HMAC-SHA256(HKDF-Expand(PRK_br,g, "dash-forge/v2/br-ref" ‖ 0x00, 32), name)
enc v0x06   = 0x06 ‖ KCV_br,g[0..4] ‖ nonce(12) ‖ COMMIT_obj(32) ‖ AES-256-GCM(K_doc,obj, nonce, TLV, AD ‖ COMMIT_obj) ‖ tag(16)
K_obj       = HKDF-Expand(PRK_br,g, "dash-forge/v2/obj" ‖ 0x00 ‖ u32(g) ‖ nonce ‖ SHA-256(AD), 32)
DFPK 0x03   = "DFPK" ‖ 0x03 ‖ L ‖ 00 00 ‖ KCV_br,g[0..4] ‖ u64(plaintextLen) ‖ fileId(16)
K_pack      = HKDF-Expand(PRK_br,g, "dash-forge/v2/pack" ‖ 0x00 ‖ 0x03 ‖ fileId, 32)
```

- A narrower branch's ref update is a `refUpdate` / `protectedRefUpdate` of a public repository exactly as a members-only one (§19.2: `refName` absent, blinded OIDs under the update's own salt, TLV 3, 22, 23, 27, never padded), with the branch key's name hash, `enc` v0x06 and **`epoch` = the generation** (the AD binds it, version byte `0x06`). Only branches (`refs/heads/…`) can be narrower.
- Its packs are kind-64 manifests whose artifact is DFPK `0x03` (segments as `0x01`, the header the AD), one per branch per push (§19.5's plan treats a narrower branch as a members-only one). A reader selects a key by the KCV prefix and the generation, then checks it the usual way (the commitment before GCM for v0x06, every segment tag for a pack); four bytes select, they never authorize.
- **Readers without the key** (members outside the audience) count a v0x06 update as unreadable and skip a DFPK 0x03 pack (§18's rule for versions they do not open); the member fold shows each name hash whose newest unreadable v0x06 update is not a delete as "A branch you don't have access to" (one per key generation: generations cannot be linked from outside). Outsiders see what they see for any members-only branch, plus that letters exist and to how many people.

### 21.2 `branchKey` (v 1) letters

```
{"gen":g,"group":"maintainers"|"writers"|"members"|null,"keys":[K_br,0 … K_br,g],
 "name":"refs/heads/…","people":[base58,…],"to":[base58,…],"type":"branchKey","v":1}
```

A kind-10 key letter (§20.1's format) carrying **every generation's key**: a joiner never received the earlier letters, and no on-chain anchor per generation exists to walk. `group` and `people` are the audience (people ascending, at most 63, a group or at least one person); `to` lists every recipient (the writer among them, ascending, at most 64), which the next re-lettering compares with the audience. Any other field, a repeated key, `gen` not `len(keys) − 1`, or a name outside `refs/heads/` makes the letter malformed (ignored, never fatal).

**The fold** (`branch_key::fold`): the letters a reader opens (§20.1's packHash, size and slot checks; its "current sender" rule is replaced by the one below), whose `to` lists exactly the letter's recipients with the reader among them, in (height, id) order. A letter **counts** only when its sender (the manifest's `$ownerId`) is in the audience as it resolves now: a branch's first letter, its own audience (nobody outside an audience can start a branch for it, so a name cannot be front-run); a later letter, the branch's audience so far. Per name the first counted letter starts the chain; a later one counts only when it also agrees with the chain on every generation both carry (it may extend it), otherwise it is ignored (`otherChain`, `sender`). So a holder who leaves the audience cannot keep the branch on a generation they made (their letters stop counting, and the next counted generation replaces theirs), cannot fill it to the generation cap, and a writer outside it cannot redirect it. Each generation is issued at the height of the first counted letter carrying it; the audience is the newest counted letter's at the highest generation; the current generation's holders are the union of its counted letters' `to`. The keys of letters that do not count are kept **read-only**: they open what was written under them, never what is written next.

**Late across generations.** A ref update under generation g written after generation g+1 was issued plus `GRACE_BLOCKS`, by someone who is not in the branch's audience as it resolves now, is late: never folded (a removed recipient keeps the old key, like an ex-member). Under a read-only key the cut-off is the first counted generation at or after g, so a leaver's own updates under a key they made stop counting once a counted generation replaces it, while audience members' work under it is kept.

### 21.3 Who gets a letter, and when

The audience resolves against the member documents now, as an environment's does (the owner in every group; groups never include bots; plus the people), and only people with a usable encryption key can receive one; whoever sets an audience is always in it. With `holders` the current generation's and `now` the audience resolved:

- someone in `holders` is not in `now` (the audience shrank): a **new generation** (a fresh key appended, every earlier key carried; at most 256, then the branch is re-made) to everyone in `now`; the next push uses it;
- otherwise someone in `now` is not in `holders` (it grew): a letter of the **current generation**, so the joiners read the whole history;
- otherwise nothing (an audience change that moves nobody still writes a letter, recording it).

Every letter goes to **everyone in `now`**, so every holder's record of who holds the key stays complete (a letter to the joiners alone would hide them from the next person to re-letter, who could then miss their removal). After writing, the writer reads the letters back and seals only when its ring is on the generation the letter carried.

The person making a role change does it in the same flow when they hold the key (`dg collab add` / `remove`, the web's member-change plan), after the role lands; `dg branch audience <b> --to …` does it for an audience change; and the helper does it on every push of the branch, so a change its maker could not complete is completed by the next pusher. A branch the actor does not hold is listed as such and left to its next pusher.

### 21.4 The helper and the guard

- `dg branch new --to <who> <b>` records `branch.<b>.dashAudience` as a comma list (`maintainers`, `writers`, `members`, identity ids); a value other than `public` or `members` alone is a narrower audience. On the first push the helper makes generation 0, sends its letter, reads the letters back and pushes only when readers keep its chain for the name; then it stores the pack and writes the ref update. A name whose branch was deleted keeps its key: the pusher re-letters it for the audience asked for now when they are in its audience, and a name with a key from anyone else is refused (E809). Asked for the default branch, a tag, a name that already exists (public or for all members) or in a repository without members-only content, the push is refused before anything is signed (E809, E312). An existing narrower branch keeps its audience; `-o public` on it is E805.
- A name that has a narrower update the reader opens keeps only its narrower updates: a members-key update of the same name is left out with an alert (`narrowerName`), as public names win over members-only ones (D29), so a member outside the audience cannot move the branch or turn it into an all-members branch.
- A fetch of a repository with narrower branches whose letters cannot be read fails closed (E806) in a clone whose ledger records commits of a narrower branch, as §19.8's fetch does for members-only ones.
- The clone's ledger records a narrower branch's commits with the token `branch:<16 hex of SHA-256("dash-forge/v2/br-id" ‖ 0x00 ‖ repoId ‖ K_br,0)>`, so a branch made again under the same name is another audience and the name is never written.
- **The guard over audiences** (§19.6 generalised, D21 rev 4): S's commits are grouped by audience (members, or a narrower token); a sealed ref update (members-only or narrower) is refused the commits it adds that only audiences it is not **within** hold, minus what an audience it is within already held before the batch. An audience is within another when its group is no wider (Maintainers ⊂ Writers and maintainers ⊂ All members) and it lists no one the other does not; a narrower audience the push does not know is within itself only. So a Maintainers branch's commits are refused on an All-members branch or a Writers branch, and members-only commits on an "All members + @ci-bot" branch (the bot never holds the members key). Public refs are refused anything in S, as before.
- A narrower branch is never the source or base of an All-members pull request (`dg pr create` and the web refuse it; publishing it works as for a members-only branch, squash by default).

## 22. Bot access: notices, requests and `read` letters

A bot reads nothing members-only by default (DESIGN §4.9, D33). What a maintainer lets it do is public; what it is given for one request is a snapshot. The pure formats are `forge_core::private::access_notice`, `private::key_letter::ReadLetter` and `rules::agent_request` (web: `lib/private/access-notice.ts`, `lib/private/read-letter.ts`, `lib/rules/agent-request.ts`); the service is `collab::v2::bots`; vectors `access_notice__*` and `key_letter__read_*` from `tools/private-repos-vectors/access.py`.

### 22.1 Access notices (kind 11)

A notice is a typed object in the key letters' canonical form (§20.1), padded to 512 bytes:

```
{"askers":"writers"|"maintainers","bot":hex32,"may":["ciMembersBranches","post","postMembersOnly","readOnRequest"],
 "note":TEXT,"processor":TEXT|null,"revokes":[packHash,…],"threads":"all"|[n,…],"type":"accessNotice","until":ms|null,"v":1}
```

- `may`, sorted, each once, ASCII letters and digits: `post` (comments and reviews), `postMembersOnly` (members-only replies on threads it is asked about, phase 4A), `readOnRequest` (a `read` letter per request), `ciMembersBranches` (a `branch` letter on every members push, phase 4C). An ability a reader does not know is kept and grants nothing; so are fields a later version adds. Phase 4E adds `push` with the `push` and `pushPolicy` fields (§24.2). A notice allowing nothing (`may` empty) takes the bot's access away (`dg bot revoke`).
- `askers`: who may ask it (writers: Write, Maintain and the owner; maintainers: Maintain and the owner). `threads`: `"all"` or 1–100 issue and pull request numbers, sorted. `processor`: the AI service that processes what the bot is given (1–100 characters, not blank, no control character). `until`: when it ends (ms); a notice past it allows nothing. `note`: at most 500 characters, newlines allowed. `revokes`: the `packHash`es of the notices it replaces (a record only).
- **Storage.** A `packManifest` of kind 11 on Platform chunks (`objectCount` 0, no `tips`, no `supersedes`). In a public repository the bytes are stored as they are. In a private one, twice: sealed under the members key (DFPK `0x01`) for members, and a DFPK `0x02` artifact to the bot and the writer, since a bot never holds the members key. The first bytes say which (`pack::sniff`).
- **Reader rule.** The bytes must hash to `packHash`. Per bot, the notice that counts is the newest (by `$createdAt`, then manifest id) whose writer is a **current** maintainer or the owner; anyone else's is ignored, and on the mainnet set consensus refuses it (C3, `r = 0`). Clients write `r = 0` where `packManifest.r` admits 0.
- **Public line** (`access_notice::public_line`, DESIGN §10): "@ci-bot can post here and read pull requests and issues it's asked about. Asked by writers and maintainers. Processed by <service>. Until 30 Nov 2026."
- A notice for the owner or a current human member is refused before signing (members already read members-only content); on the live set a bot is a non-member identity, on the mainnet set a role-4 row (phase 4A).

### 22.2 Requests (event kind 27)

`forge-v2.md` §3.4: `refId` the bot, `value` the task (1–120 characters), sealed on a members-only thread. Before anything is signed the asker's client checks the bot's current notice (`check_ask`), in this order, each refusal E813: there is one and it allows something; it has not ended; the asker's role is among its askers (the owner counts as a maintainer); it covers the thread; and, on a members-only thread, it allows `readOnRequest`. It also refuses (E813) a thread that is a message to specific people, a members-only pull request from a fork or from someone outside the members (§4.9: such a pull request's members-only content is never handed to a bot; a public one is asked about with no letter), and, in a private repository whose contract has no members-only envelope of its own (sakura's: no `aud`), any request the bot may read for (its posts and the task itself are under the older envelope, which no letter hands on). On the mainnet contract a private repository's request is sealed per object (v0x03, as D38 seals its posts), so the bot gets the task's key in its letter. A letter too large to write (64 KiB) is refused before signing too. Readers and runners apply the same check to the notice that counted when the request was written (the newest by a current maintainer before its `$createdAt`) and the asker's role then (`request_allowed`); `dg bot jobs` and `dg bot read` mark a request outside it. Everyone sees that someone asked; only members, and the bot through its letter, see a members-only task.

### 22.3 `read` letters (kind 10, `type` "read", v 1)

```
{"asOf":ms,"checkNameKey":hex32|null,"docs":[[id,revision,kObj],…],"heads":[[blind,oid,salt],…],"job":hex32,
 "packs":[[packHash,key],…],"target":{"pr":n}|{"issue":n}|{"branch":hex32},"type":"read","v":1}
```

- `job` is the request's event id; `target` its thread. `docs`, sorted by (id, revision), each once, revisions ≥ 1: every members-only revision of the thread the asker opens when asking (v0x03, and a bot's own v0x05 posts by their per-object key under that bot's post key) (the issue or pull request itself, its comments and reviews) and the request event itself, each with its per-object key `K_obj` (`doc::read_obj_key`, checked against the commitment it carries). A key opens that one revision only (§4.1: the AD and the nonce are bound into it), so a comment written or a post edited after the request is under a key the bot never had. Messages to specific people (v0x04) are never included, nor are posts under the older envelope (v0x01, no key of its own: "Older items in this repo can't be shared one at a time").
- `packs` and `heads`: a members-only pull request's code, as `dg branch share` would share its branch (§20.2): the head as blind, commit and salt, the kind-64 packs holding its commits beyond the public branches with their file keys (the asker is told when they also carry commits that are not on the branch). Only `dg bot ask` run in a clone holding the branch writes them; `checkNameKey` is the first head's check-name key (§19.9), null with no head. `packs` also carries the members-only long bodies (kind 70, §17.6) of the listed documents, by their trailer's SHA-256 (their `packHash`) and file key; the bot reads such a body whole only when the bytes open with that key and match the trailer's hash and length.
- **Opening** (`doc::open_shared_with_key`): a document whose `(id, $revision)` the letter lists opens with its key alone, the commitment compared before GCM. A post edited after the request is read at the listed revision from its history (issues, pull requests and comments keep theirs). A pull request's branch names hashed under the epoch key (members-only branches) cannot be checked without it and are dropped; names hashed as their plain SHA-256 are kept.
- **Who writes, who reads.** The asker (Write or Maintain, as consensus admits a kind-10 manifest from a maintainer or a role-1 writer) seals it to themself (slot 0) and the bot. The bot takes a letter only from a current maintainer or Write member (§20.1) who is the request's asker, naming the request's job and thread; the newest such letter counts. `dg bot read <job>` shows the thread as the letter opens it: public posts written up to the request, the members-only revisions it covers, and the rest marked "not shared with you".
- **Replying** (`dg pr comment`, `dg issue comment`, `dg pr review`; public repositories). A bot (the Bot role, §23) replies on a members-only thread through its `read` letter for that thread, never with the members key: with `--job <request id>` (what a runner passes, §22.4) the letter of that request, refused before signing (E102) when the id is not a request to the bot about this thread; without it, the newest letter naming the thread whose request (to this bot, about this thread) its writer asked. The revisions it lists open with their keys: the issue or pull request at the listed revision (read from its history when edited since), and, unlike `dg bot read`, comments and reviews only while they are still at the listed revision. That is what the reply needs: the pull request's head for an inline comment, the root of a `--reply-to`. The reply's audience is read from the stored documents (a reply in a members-only thread is members-only) and it is written v0x05 under the bot's post key (§23). A bot with no such letter is refused before anything is signed (E311: "nothing members-only in pull request #3 of o/r has been shared with you"), and so is its `--reply-to` a members-only comment the letter does not list (written or edited after the request). A bot's `--reply-to` on a public thread goes the same way: a members-only comment it replies to must open through its letter for the thread. The letter is looked up only when the thread or the comment replied to does not open otherwise (or `--job` is given); a human member's path is unchanged, and `--job` is ignored for anyone but a bot. A bot in a private-only repository does not reply this way yet (its posts need the repository's keys to read the thread).

### 22.4 Runners: `branch` letters for checks, and agents mode

**Checks on members-only branches (`ciMembersBranches`).** After a push moves members-only branches of a public
repository (members-key branches; not narrower ones, whose audience is their own, §21), the pusher's git helper
writes each bot whose current notice is live and lists `ciMembersBranches` a `branch` letter (§20.2) of each moved
branch as it is now, sealed to the pusher and the bot (`Collab::letter_ci_bots`; the pack choice is
`members_git::share`, shared with `dg branch share`). Only a maintainer's or a Write member's helper writes one (only
theirs count); a bot without an encryption key gets none. It never fails the push: the refs already landed, and
the helper names what it could not share. The pusher pays for each letter (one Platform chunk, about 0.002 DASH) and
waits for them (at most two minutes); a branch whose push the repository does not show yet is tried once more. A private-only repository's branches are not members-only branches: its
runner stays a member with the Read role (§19.9).

The bot's runner reads the shared branches as git lists them with its key: `dg ci refs` adds them, as `members`, for
a reader outside the members (`"sharedView": true`), and `dg ci report --members-branch` takes the head's blind and
salt from the newest letter of that branch (the run is reported on the blind, under names keyed by the salt, §19.9),
only at the head that letter names. Nothing pushed later is readable to it until the next push's letter.

**Agents mode** (forge-runner `agents = true`, DESIGN §4.9 "The runner"; runner conventions, not consensus):

- It works on a request only while the bot's current notice is live and allowed the asker and the thread when the
  request was written (§22.2); otherwise nothing is done.
- **Members mode** only for a proper request: the notice lists `readOnRequest`, the asker wrote a `read` letter
  naming the job (§22.3), and the thread is not a pull request from a fork or from someone outside the members
  (`dg bot read --json` reports `foreignPull` from the PR's `sourceRepoId` and author, readable on a members-only PR
  too). Anything else runs in **public mode**: `dg bot read --public` opens no letter, the runner keeps only public
  posts, and a members-only task or thread leaves nothing to work on.
- The runner's `dg` opens the letter and the posts; the agent process gets plaintext (`/in/job.json`) and the code
  (`/work`): a members-only head is indexed from the letter's packs on top of the public branches, fetched without
  the key; other code is fetched without the key from the repository or the fork.
- **Taint**: a job that read a members-only task, post or pack posts only members-only replies. A public post the
  agent asks for is refused before `dg` runs. A bot outside the members (sakura's live contracts) cannot post
  members-only, so a tainted job there posts nothing.
- **Egress**: the agent's container is on an internal Docker network whose gateway does not reach the host
  (`gateway_mode_ipv4=isolated`, Docker Engine 28 or newer, which the runner checks) and with no outside DNS; a relay
  on a network of its own is its only way out, to the runner's `CONNECT` proxy, which lets through the `host:port`
  endpoints the runner's configuration gives for the notice's `processor` and logs every attempt as it is decided
  (`<state>/agents/<repo>/<job>.egress.log`). A notice whose `processor` the runner does not know is not worked on;
  one with none gives the agent no endpoint. Residual: the allowed endpoint itself is a channel (an agent steered by
  the thread could use credentials of its own at the same service), as DESIGN §4.9's threat model says.
- **Output**: a reply cut to `max_reply_bytes` (at most 4,800, so a bot's members-only post fits one document) and at
  most `max_suggestions` suggested changes on a pull request's lines. Never an edit to public, never a push (4E). In
  members mode each members-only post passes its request (`dg … comment … --members --job <job>`), so `dg` reads the
  thread through that request's letter (§22.3 "Replying").

## 23. Bots' members-only posts (`enc` v0x05)

A **bot** is a member with the Bot role: a `writer` document with `role` 4 (mixed-visibility DESIGN §4.9, D33; the
contract admits role 4 only where it is built with `mainnet_bot_role`, so on sakura's live contracts a bot is an
identity outside the members and `dg collab add --role bot` is refused before signing). It never holds the members key:
consensus refuses a `repoKey` wrap to a role-4 row (L4, `repoKey.mr`), clients never wrap to one, and adding or
removing a bot rotates nothing. It posts members-only issues, comments and reviews under a **post key** instead
(`forge_core::private::bot_post`, web `lib/private/bot-post.ts`; vectors `bot_post__*` from
`tools/private-repos-vectors/bot_post.py`). On a members-only thread it reads what it replies to only through its `read` letter for
that thread (§22.3 "Replying"): with none it does not reply there.

### 23.1 The envelope

```
W_{e,b}  = HKDF-Expand(PRK_e, "dash-forge/v2/bot-post" ‖ 0x00 ‖ u32(e) ‖ botId(32), 32)
PRK_b    = HKDF-Extract(salt = repoId, IKM = W_{e,b})
K_obj    = HKDF-Expand(PRK_b, "dash-forge/v2/obj" ‖ 0x00 ‖ u32(e) ‖ nonce ‖ SHA-256(AD), 32)
enc      = 0x05 ‖ nonce(12) ‖ COMMIT_obj(32) ‖ AES-256-GCM(K_doc,obj, nonce, TLV, AD ‖ COMMIT_obj) ‖ tag(16)
```

`PRK_obj`, `K_doc,obj`, `COMMIT_obj`, the TLV, its padding and the room (5,120 − 61 bytes) are v0x03's (§4.1); the AD is
§4.4's with version 0x05, so it binds the bot's `$ownerId` and the epoch. The writer's nonce is hedged as §3.6's under
`K_hedge,b = HKDF-Expand(PRK_b, "dash-forge/v2/hedge" ‖ 0x00 ‖ u32(e), 32)` (the bot holds no `K_hedge,e`). Only issues,
comments and reviews (a PR names its branches by keys of the epoch, which a bot never holds), in public repositories
(`vis: "public"`) and private-only ones alike. A bot edits its own post by opening it with the post key of its epoch and
sealing it again under the current one.

**Reading** (`open_content`, step order of §8.1): framing (`enc[0] = 0x05`, at least 61 bytes, an issue, comment or
review), the epoch exists, the reader holds its key, the document's `$ownerId` holds a **Bot row of the repository
now** (else `Unreadable(NotABot)`: a removed bot's members-only posts end with its row, and a v0x05 document by anyone
else is never opened), then `W` derived from the epoch key and that `$ownerId`, the commitment before GCM
(`CommitMismatch`), GCM (`BadTag`), the TLV, and the late-content rule: a bot is not among the key's members, so its
post under epoch `e` written after the next epoch's anchor plus the grace period is late (a rotation gives it a new
post key). A post key opens and mints only its own bot's documents under its epoch; a bot can never derive `PRK_e`.
Each post's `K_obj` is per object, so a maintainer's bundle (§17.5) and a read letter can publish or share one post.
Outsiders see the members-only placeholder (`NoKey`). For an issue, PR, comment or review, `enc` versions from
**0x06** are the unknown ones (§4; 0x06 is a narrower branch's ref update, §21).

### 23.2 Post keys (`postKey` letters)

```
{"epoch":e,"key":"<64 lowercase hex: W_{e,b}>","type":"postKey","v":1}
```

A kind-10 key letter (§20.1) sealed to the sending maintainer (slot 0) and the bot. A **maintainer** sends one to each
bot (each bot's key differs) whenever the key a bot needs changes, in the same run as the wraps:

- turning members-only content on (epoch 0), and adding a bot (`dg collab add <repo> @ci-bot --role bot`, after the
  bot accepted with `dg collab accept`);
- every rotation, once its anchor is the epoch's anchor (a rotation by a client that sends no post keys silently stops
  the bot's members-only posts until a repair);
- `dg repo keys repair` (and the web's Repair): to each bot none of this signer's letters gave the current epoch's key
  to (the signer opens its own letters and matches each carried key against `W` derived for each bot, since a letter
  does not name its bot; another maintainer's letter is not visible, so a key may be sent twice, which is harmless).

A bot takes a `postKey` letter only from a **current maintainer** (only maintainers change the key) and uses the
newest one per epoch; with none for the current epoch it is refused before signing with E311 ("no post key for epoch
N"). A bot without a usable encryption key is skipped and reported, and sent its key by a repair once it has one.
Only a Bot row whose current access notice (§22.1) is live and allows `postMembersOnly` is sent a post key, on every
path above (`bot_keys::with_post_access`; web `withPostAccess`); `dg bot allow --members-only-replies` sends it at once
(the web's repair banner offers it). A bot whose notice stops allowing it, is revoked or ends gets none at the next
rotation, so its members-only posting stops there.

## 24. Bot push grants (phase 4E)

A maintainer lets a bot push, per repository and per branch, visibly and revocably (DESIGN §4.9 "Pushing", D42). The
pure rules are `forge_core::rules::push_grant` (web: `lib/rules/push-grant.ts`); the service is
`RepoService::{read,write,delete}_push_grant(s)` and `collab::v2::bot_push`; vectors `bot_push__*` and
`access_notice__format_push` from `tools/private-repos-vectors/push.py` and `access.py`. Only the mainnet contract has
grants (`pushGrant`, `forge-v2.md` §9.1 B1); on sakura's live set a bot is not a member and every bot push and grant
is refused before signing ("Bots can't push to this repo yet.", E205; the helper E814).

### 24.1 Grants

- **What one covers.** `prefix`: every public ref whose name starts with it, `refs/heads/bot/<bot name>/` by default
  (`dg bot allow <repo> @ci-bot --push`). A pattern `bot/x/*` is the prefix `refs/heads/bot/x/`; one branch
  (`--push gh-pages`) is granted as the prefix of its full name, which also covers longer names that start with it, and
  the dialog says so. Another glob, or a name outside `refs/heads/`, is refused (`prefix_of`). `scope`: one
  members-only branch **shared with the bot** (a narrower branch, §21, whose audience includes it), as its name hash
  under the branch key's current generation; only a maintainer holding the branch key can write it. A members-key
  branch ("All members") can never be granted: a bot never holds the members key. A prefix that is or covers a
  members-only branch's name the maintainer can read is refused before signing (the grant and the notice are public
  and would name it); so is any prefix when the repository has members-only branches and the maintainer's members key
  isn't available (nothing can be checked). A branch for fewer people the maintainer is not among is not checked:
  its name is unknown to them, so the prefix they type cannot publish it, and a public push of the same name is
  anyone's possibility, not a bot's (§21). A private repository has no grants (a bot never holds its key, and a prefix would publish its branch names).
- **How long.** 30 days by default (`--push-until`, else the access's own `until` when sooner); at most 90 days
  (`ttl90`); a client asks for 10 minutes less than 90 days at most, so the block's time never disagrees
  (`until_for`). "Renew" (`dg bot renew`) is offered from 14 days before the end: a new grant per branch or prefix,
  and the renewing maintainer's own old grants are deleted.
- **Which one a bot pushes under** (`usable`, `pick`): the bot holds a Bot row written no later than the grant (a bot
  removed and added again does not get its push back), the granter is still a maintainer (consensus checks this too:
  `grantor`), and now is before `until`; of those covering the ref, the one that ends last.
- **A new branch-key generation** (§21.3) changes the branch's name hash: the bot's exact grant then names an earlier
  generation's hash and stops working. `dg bot renew` (by a maintainer holding the branch key) writes it again under
  the current hash, if the bot is still in the branch's audience.

### 24.2 The notice's push fields

`may` gains `push`, and the notice lists the grants it gives and the runner's rules:

```
"push":[{"grant":hex32,"match":"prefix","ref":"refs/heads/bot/ci-bot/"},{"branch":hex32,"grant":hex32,"members":true}],
"pushPolicy":{"deleteOwnOnly":true,"fastForwardOnly":true,"openPrNotPush":false}
```

Entries are sorted by grant id (lowercase hex of the document id); a prefix entry's `ref` must be a prefix
`prefix_of` accepts as it is. A malformed list makes the notice allow no push. `pushPolicy` absent or malformed is
the defaults (fast-forward only, delete own branches only). The grants are the truth: a usable grant missing from the
list is shown to maintainers as "@m let @ci-bot push here; this isn't in @ci-bot's access settings". The members-only
entry carries only the name hash the grant document already shows. A newer notice without `push` **suspends** every
push (`dg bot suspend`, any maintainer); `dg bot resume` lists the usable grants again; `dg bot allow` without
`--push` keeps the push fields as they are, and `dg bot allow --push` resumes a suspended bot (it says so); `dg bot
revoke` (everything) and `dg bot revoke --push` (only the push access this maintainer gave) delete the signer's own
grants, and never lift another maintainer's suspension. An exact grant naming an earlier generation's hash is shown
as stale ("the branch's key changed. Renew") and left out of the notice's list.

### 24.3 Writing a bot's push

Where the signer holds a Bot row, the helper reads the bot's access before anything is built (`bot_push::plan`) and
refuses with E814 each ref no usable grant covers, a protected ref (a bot never updates one), every ref when a
maintainer suspended its pushes, and every ref of a private repository. Each accepted ref update claims `r` 4 and
names its grant (`pp` for a prefix grant, `pg` for an exact one) and the grant's granter (`grantor`); its
`packManifest`s and `chunk`s claim `r` 4 too. A bot's manifest never supersedes (`botPack`): its push publishes a
browse-index fragment but never folds the fragments (the next member's push does), and writes no history index
(kinds 3 and 5 are not a bot's). A bot never writes a key letter: it never starts a narrower branch and never re-sends
one's key; a branch whose audience changed gets its key with a member's next push. A bot without the members key that
holds a narrower branch's key pushes that branch through the helper (the push's view opens with the branch ring
alone, and `dg branch list` names it); fetching it through the helper is not built: a job gets its commits through a
`branch` letter (phase 4C). The helper also holds a bot to its notice's rules: no forced push while `fastForwardOnly`,
and no delete of a branch someone else pushed last while `deleteOwnOnly`. A bot's public long body (kind 6) is stored claiming `r` 4 too; its members-only text stays capped
(§23).

### 24.4 The runner's push path

`forge-runner push <repo> --branch B --commit C` (and the agents mode, which calls `push::push`) pushes a job's output
through `git push` with the bot's key, after its own checks (`push::decide`, runner conventions): the request is a
proper one (a member asked, not a fork's pull request); a job that read members-only input pushes only to a
members-only branch shared with the bot whose people are all among the narrowest members-only input it read, never to
a public branch (taint); a usable grant covers the branch (`dg bot list --json`, status `usable`); the bot's pushes are
not suspended; the push fast-forwards the branch unless `fastForwardOnly` is off, and with `openPrNotPush` the branch
must not exist. The helper then checks the grant again and runs the publication guard, ledger and secret scan.

### 24.5 How readers show a bot's push

The Bot label comes from the pusher's current role-4 row: `dg branch` shows "pushed by @ci-bot (bot)" beside a branch
a bot pushed last, `dg repo activity` "@ci-bot (bot)" on each of its pushes. A push is marked "outside the access
@ci-bot was given" (`mark`) when the grant it named was written before the bot's current member row and it landed
after that row, or when the bot's notice in force when it landed (the newest by a current maintainer then) did not
allow pushing; a grant deleted later takes nothing back. A public bot update whose `refNameHash` is not
`sha256(refName)` is dropped like anyone's (vector `bot_push__name_hash_mismatch_ignored`).
