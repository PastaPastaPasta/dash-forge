# #798: member names and sealed identities (PR #801)

## Names on a fresh computer

```
$ dg org show 555de74daecabaff-91f262f844210bdd          # carol, fresh XDG
Forge QA org · request 555de74daecabaff-91f262f844210bdd · Declined: too many members declined it to reach 2 of 3.
  1. Remove the CI runner 8bQvtrkmFvaPa29sQ4SGCZXdYwYbLCCZ926yCNcm7daV from Forge QA org/org-qa-dg1
Signed by: carol
Declined by: alice, bob (QA check only)
$ jq -c '.[0].members|map(.name)' orgs.json
["alice","bob","carol"]
```

Before this fix: `Signed by: member 3` / `Declined by: member 1, member 2 (QA check only)`.

## A record saved by an earlier dg

The test record had numbered names and no ceremony cache.

```
["member 1","member 2","member 3"]          # before
Signed by: carol
Declined by: alice, bob (QA check only)
["alice","bob","carol"]                     # after; org-ceremonies/testnet-7xmy….json written (20718 bytes)
```

## Sealed `--identity`

The sealed file was made with `dg auth export -o …`, and `DASH_FORGE_PASSPHRASE` was set.

```
$ dg ci runner revoke 7xmy…/org-qa-dg1 8bQv… --phrase-file … < /dev/null
  1. Remove the CI runner 8bQv… from Forge QA org/org-qa-dg1
error: confirmation required [E802]
  cause: Ask Forge QA org (2 of 3) to: Remove the CI runner … — and stdin is not a terminal
$ dg collab remove 7xmy…/org-qa-dg1 HJu2c168… --role maintain --phrase-file … < /dev/null
  cause: Ask Forge QA org (2 of 3) to: Remove HJu2c168…'s Maintain access … — and stdin is not a terminal
$ dg org decline 555de74d… --phrase-file …        # signs: opens the key
Declined: Remove the CI runner 8bQv… from Forge QA org/org-qa-dg1.
$ dg org show 555de74d…                           # a read: never opens the key (L-12)
Organizations found through your identity show in commands that open its key (dg org sign, decline, finish); a read doesn't open it.
error: no organization is connected [E102]
$ dg auth status --json | jq .orgRequestsWaiting
0                                                  # null before: the org was not found
```

Before this fix, runner and collab changes with a sealed identity got E601 ("owned by an organization … its members must sign a request").
