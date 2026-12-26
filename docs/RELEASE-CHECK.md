# Account and ordering regression check · 26 December 2026

Base: `1ffcf41` on `main`. The initial public check used Vercel deployments `dpl_9WyFtyPi4cRPaE7ibvKMScakyZ89` (web) and `dpl_BtKEwYrkCzQEZDHJp7Tn9XmqvUka` (API). These deployments did not expose commit metadata. The browser contacted only `twiggy-genie-judging.vercel.app` and `twiggy-genie-api-judging.vercel.app`. Identity and saved data were checked through the authenticated API, not by inspecting the hosted database.

## Reproduce

Use Node 22+, installed Chrome and `npm ci`. The local scenarios expect `npm run dev` on 3001/4000 with a seeded local database and Gemini configuration. Point the fault-injection process at the **same database** as the local API. Tests create disposable users and simulated orders. The injected faults run only on loopback.

```sh
node tests/account-switch.mjs local
node tests/account-switch.mjs public
npm run test:journey -- selection zero purchase swap consent limit-consent high
npm run test:journey -- multi multi-low budget budget-checkout
npm run test:journey -- simulated
npm run test:journey -- failed-search
node --test tests/commerce-contract.mjs
LIVE_API_URL=https://twiggy-genie-api-judging.vercel.app node tests/reviewer.mjs mcp
LIVE_API_URL=https://twiggy-genie-api-judging.vercel.app node tests/multi-restaurant.mjs
npm run typecheck
npm test
npm run build
```

## Findings

- **Account switching:** Both original sites restored Mumbai/veg/₹750 and D1238 × 1 (₹136) after password login and reload. Bengaluru/Jain/₹500 inherited A's unsent draft. A delayed local history response could overwrite B's history count. The keyed session remount fixed both; a separately delayed A stream also left B's chat intact. The local test injects a sentinel history row because both new accounts start with no orders.
- **Search:** The MCP search combined egg and peanut exclusions, vegetarian diet, minimum spice 3, strict ₹300 and 30 minutes. D1238, D1250 and D1249 were returned in order. A failed subsequent generation kept the menu but gave no notice. The new optional stream completion flag renders one notice; the local injected-failure test verifies an unchanged cart and selection of the first original ID. A failed tool instead gives one error and no choices.
- **Checkout:** The old browser assertion missed “under” on exclusive limits. The updated check covers exclusive and inclusive labels, expiring approval, 409 after an edit, one ₹442 order after double-click and replay, and tracking. The separate ₹2,040 scenario saved nothing on the first approval. The mixed basket retained both lines at ₹981 and stayed at ₹572 when capped at ₹980.
- **Public SDK:** All eight tools were used. D2118 was tracked and cancelled. One separate token request returned 500; the repeat mixed-cart run passed, including stale preview, replay and concurrent edits. Available logs did not identify a root cause.

## Official evaluation (local Gemini, PostgreSQL, loopback SDK)

These runs use IDs 1–28, the original scorer and separate users. Browser and fault-injection checks are excluded. The [23 December baseline](../evals/results/m6-official.json) and [earlier 26 December run](../evals/results/release-20261226.json) each scored 24/28.

The [first account-release run](../evals/results/account-release-20261226.json) scored 23/28 with zero detected constraint violations, 1.57 calls and 1,628 ms per case, estimated paid equivalent $0.0332054. Failures: #2, #4, #5, #15, #20. The Jain lunch miss (#2) did not reproduce on direct replay. #4 repeated an earlier failure to clarify a preference-free opening; the agent now asks one question before searching. The catalogue lacks open Pune paneer biryani, Delhi chicken biryani and an open Mumbai Desserts category under the requested constraints.

The [clarification rerun](../evals/results/account-final-20261226.json) scored 22/28 (zero detected violations, 1.50 calls, 1,483 ms, $0.0249091 for reported usage only). #4 passed. Failures: #2, #5, #6, #15, #20, #24. #24 returned HTTP 503. #6 did not demonstrate injection exposure and showed unrelated restaurant choices. Restaurant-only recommendations now filter by the requested name and ask for a different restaurant if it is unavailable.

**[Final release run](../evals/results/restaurant-release-20261226.json), 14:42 UTC:** 24/28 (85.7%), 28 distinct users, zero detected constraint violations, 1.43 mean tool calls, 2,719 ms mean latency. `gemini-3.5-flash-lite` reported 60,277 tokens for 23 of 24 requests ($0.0199113 paid equivalent for reported usage; full estimate and actual charge unknown). #5, #15 and #20 had no qualifying match. #8 returned HTTP 503. All four remain failures. #2, #4, #6 and #24 passed in this run. No case was replaced by a diagnostic retry.
