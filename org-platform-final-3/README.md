# Organizations on Platform: final live QA, third run (master 87fbed39)

2026-11-29 UTC. Both https://forge.dashhq.org (mainnet) and https://testnet-forge.dashhq.org serve `/forge-manifest.json` commit `87fbed390396f28d477a1b5ba68dc60a75d9c463`. The site ran in headless Chromium (Playwright 1.55) in a boat.dev sandbox. `dg` was built in that sandbox from a `git archive` of 87fbed39, in the foreground. The harness is the one from `evidence/org-platform-final-2`.

The QA org is `7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL` (2 of 3): alice = QA OWNER, bob = QA MAINTAINER, carol = QA COLLAB. Every dg run used a fresh `XDG_CONFIG_HOME` with `--identity <file>`. Nobody ran `dg org connect` or `dg org list` first. Every browser started from a fresh profile. No phrase appears in any output; the phrase screenshots are masked.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | A signed-out visitor sees "Organization · 2 of 3" | PASS on the org page and on the repo owner chip. | shots/1-*, cli/web-1-8.txt |
| 2 | Publish reports "already published", with nothing paid | PASS. `dg org publish` printed "Nothing to ask Forge QA org: it is already that way." and exited 0. | cli/step2-b4-8-dg.txt |
| 3 | alice edits the org profile on the web; bob signs with dg on a fresh config | PASS. Request `f24f3b67bb72fe39-e4c45f1ab09916f3` set the location to "Testnet QA lab (final QA 3)". bob's dg found it through his identity and signed; his was the last signature, which put it on Platform. The web shows Done, and the profile shows the new location with the declared link kept. | cli/step3-*.txt, shots/3-* |
| 4 | carol runs `dg ci runner add` on a fresh config with no workaround; alice signs on the web | PASS. Request `628802b8df936df1-91f262f844210bdd` for `org-qa-live-dg`. The web shows Done, and the runner is enrolled (membership `CugFgjCT…`). | cli/step4-dg.txt, shots/4-* |
| 5 | Refused request (the existing probe `09959463…`, in a fresh browser and a fresh config) | PASS. The web says "Forge won't sign this: …" and offers Dismiss; on the request link page the card is gone after Dismiss. dg stops with E613, gives a `dg org dismiss` fix, has no `dg doctor` hint, and exits 6. bob and the org paid 0. | cli/step5.txt, shots/5-* |
| 6 | Declined wording is the same in both clients | PASS. Request `1900cc288082f5fb-91f262f844210bdd`: carol asked with dg, alice declined on the web, bob declined with dg. Both clients show "Declined: too many members declined it to reach 2 of 3.", and dg prints "Declined by: alice, bob (…)". | cli/step6.txt, shots/6-* |
| 7 | The web phrase box is masked and has a Show toggle | PASS. The input is `password`; Show switches it to `text` (`aria-pressed=true`) and Hide switches it back to `password`. | shots/3-web-profile-phrase-masked |
| 8 | Mainnet makes no org reads | PASS. The manifest is 87fbed39. `/org` and `/org/?id=…` say "Organizations are not available on mainnet yet." The only calls were SDK start-up; there were no document or forge-org reads. `dg --network mainnet org list` stops with E205 and exits 2. | shots/8-*, cli/step2-b4-8-dg.txt |
| B4 | `dg auth status` counts only signable requests; `dg org requests` gives a dismiss line per refused request (#806) | PASS. On an empty config, with only three refused requests open, `dg auth status` printed no "waiting" line, and `dg org requests` printed a "Hide it on this computer: dg org dismiss <id>" line for each of the three. With one signable request next to the three refused ones, it said "1 request waits for your signature". After bob signed, the count was 0. | cli/step2-b4-8-dg.txt, cli/step3-dg.txt |

Names show as alice, bob and carol everywhere, and finished requests list the fields they wrote.

## Costs (credits, from Platform Explorer balance differences; 1 DASH = 10^11)

| Write | Credits | DASH |
|---|---|---|
| Browser key registration on identity import | ~28.9–29.1M | ~0.00029 |
| Org profile request plus own signature (web, alice; total minus her browser key) | ~103.8M | ~0.00104 |
| One-part request (dg: carol runner 101.2M, carol profile 106.8M) | ~101–107M | ~0.0010 |
| Last signature plus broadcast (dg bob 79.4M, web alice 81.5M) | ~80M | 0.0008 |
| Decline (web alice / dg bob) | 38.4M / 38.2M | 0.00038 |
| Org's own writes: profile replace / runner create | 2,690,980 / 40,286,860 | 0.00003 / 0.00040 |
| Refused sign and dismiss, publish no-op, org on the declined request | 0 | 0 |
