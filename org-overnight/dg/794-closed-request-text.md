# #794: closed requests described from their own writes (dg)

```
$ dg org show fda12ef6fe89b923-e4c45f1ab09916f3            # done
  1. Set the organization's profile: bio “Forge QA organization (2 of 3), testnet.”, links “https://multisig.dashhq.org/?network=testnet#org=2of3”
$ dg org show 8473638eccbb6683-e4c45f1ab09916f3            # done
  1. Set the organization's profile: bio “…”, company “Forge QA”, links “…”
$ dg org show 1420b2f1af0f0773-e4c45f1ab09916f3            # done
  1. Set the organization's profile: bio “…”, company “Forge QA”, links “…”, location “Testnet QA lab”
$ dg org show 9d45e8b3154c12b2-e4c45f1ab09916f3            # done
  1. Set the listing of Forge QA org/org-qa-dg1: defaultBranch “main”, description “Org QA repo, edited on the web by alice (final QA 2026-11-28)”, name “org-qa-dg1”, visibility “public”
$ dg org show 7cf0449a389716de-91f262f844210bdd            # refused (invalid)
  1. Set the organization's profile: bio “…”, company “Forge QA”, links “…”, location “Testnet QA lab”, pubkeys “ssh-ed25519 … qa-probe”
$ dg org show 555de74daecabaff-91f262f844210bdd            # declined delete: still names what it deletes
  1. Remove the CI runner 8bQvtrkmFvaPa29sQ4SGCZXdYwYbLCCZ926yCNcm7daV from Forge QA org/org-qa-dg1
$ dg org sign fda12ef6fe89b923-e4c45f1ab09916f3 --phrase-file … --yes   # closed: no diff printed first
error: This request is done. [E201]
```

PR #803. Once its document is gone, a finished delete reads "Remove a CI runner (its document is gone now)".

Before this fix, `fda12ef6` read "Update the organization's profile: … remove company", because it was diffed against the profile as it is now.

The shared wording, for web to match:
- A profile create or replace: `Set the organization's profile: <field> “<value>”, …`
- A repository listing replace: `Set the listing of <repo>: <field> “<value>”, …`

Fields are listed in key order, `$` fields aside. Every other write keeps its usual sentence, and a delete still names what it deletes. Open requests keep the "set X to …; remove Y" diff against the current document.
