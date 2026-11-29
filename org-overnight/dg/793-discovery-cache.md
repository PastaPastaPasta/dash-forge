# #793: discovery cache and groups on another relay (PR #802)

dave wrote two crafted `orgMember` documents with throwaway member keys. A sandbox-only probe built them with forge-core's `transport::proof_message`; the probe is not committed.

- `D6nGs3HakKDGfcQfia5ZM11eWtALNR7ULPKox8CNTUE3`: the QA org, with a key not in its roster, so the result is "connect again".
- `E5HsMwXdTkH4QfsNSdHWUCWVQ2v1tqSDawKe7KCnapQZ`: the identity `8bQv…` (no roster), in a room no relay holds, so the result is "no ceremony".

```
$ time dg org list                     # dave, fresh XDG
The organization 8bQvtrkmFvaPa29sQ4SGCZXdYwYbLCCZ926yCNcm7daV has no roster on Platform yet, and https://multisig.dashhq.org has no finished key ceremony for its group: finish the ceremony there, or, if the group is on another relay, connect it once with `dg org connect 93b0d0728602b3e0a3aa6eb335778746 --relay <url>` (`dg org list --refresh` looks again)
7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL  your key is not in its current key: connect again with `dg org connect <group id>` (`dg org list --refresh` looks again)
  (4.081 s)
$ jq -c 'map({orgId, room, outcome: .found.outcome, at})' org-misses.json
[{"orgId":"7xmy…","room":"a52b096e…","outcome":"notInKey","at":1795922869},{"orgId":"8bQv…","room":"93b0d072…","outcome":"noCeremony","at":1795922869}]
$ time dg org list                     # cached: no lookups
  (.7309 s)
$ dg org list --refresh                # looks again: both `at` moved
```

**A relay named by a record on this computer is used.** A record for `8bQv…` naming `https://testnet-git-forge.dashhq.org`, with `via` set to another identity, was added. Discovery then read the ceremony from that URL, which is not a relay:

```
Couldn't read the organization 8bQv… on Platform: … could not reach the relay at https://testnet-git-forge.dashhq.org: HTTP status client error (404 Not Found) …
```

Before this fix, the second organization was listed as "connect again", and every command repeated both lookups (about 3.5 s).
