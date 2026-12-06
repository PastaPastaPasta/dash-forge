# Lane B rough edges: live testnet check (2026-12-06)

Local static builds served on one localhost origin, testnet: **after** = origin/master 24ddd074 + `fix/org-message-estimates` + `fix/org-request-copy` + `fix/new-members-only-label`; **before** = origin/master 24ddd074. Headless Chromium (Playwright). Identity: the org-grow final QA's B (`42EGER4x…`), restored from its recovery phrase. It is a member of "Fix Check 1210" (Forge-made, 1 of 1) and "Grow Final 1130" (2 of 3). The testnet faucet was out of funds (`low_balance`), so no fresh identity could be funded.

| Check | Before | After |
|---|---|---|
| /new members-only summary, cold load (MutationObserver) | `(on)` visible for 266 ms, then `(off: needs your encryption key)` | `(on)` invisible for 332 ms (place kept), then `(off: needs your encryption key)` |
| /new owner picker | `You · Grow Final 1130 2 of 3 · Fix Check 1210 1 of 1` | `You · Fix Check 1210 · Grow Final 1130` |
| Settings → Members on the 1-of-1 org's repo | "Changes are requests: they take effect once 1 of 1 members of Fix Check 1210 sign." | "Fix Check 1210 makes changes here at once and pays the fee." |
| 1-of-1 org repo create toast | (personal-path labels not applied; dialog fallback) | "Creating the repository… · 0.000409 DASH" → "Repository created · 0.000409 DASH" |
| 2-of-3 org repository request | "Saved · … for 6 writes" (QA report) | "Repository request sent to co-signers · …" (no write count) |
| 2-of-3 request estimate vs charge | ~0.003657 shown (old estimator) | ~0.00339 shown; Platform charged 0.003095 for the 6 writes (57.06M + 44.82M + 57.64M + 45.01M + 61.06M + 43.93M credits, Platform Explorer): 1.10× |
| Mainnet build, /explore/ (read-only) | live forge.dashhq.org: label "Search repos, profiles and organizations" | label "Search repos and profiles", placeholder "Search repos and people…"; no "organization" text on the page |

`web.log` has the harness lines; `shots/` the screens.
