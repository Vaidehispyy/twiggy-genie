# Twiggy Genie — acceptance evidence · 2026-12-23

Authority: `docs/AI Engineer Problem Statement.rtf` (the organizer’s brief in this checkout; no `docs/BRIEF.md` file), plus `data/raw/twiggy_genie_v1/{README.md,restaurants.json,dishes.json,intents.json}`. All 40 intents inspected. Paths below are relative to `apps/server/src/` unless noted. Evidence is for the **working tree**. No hosted endpoint was verified.

## Reproduce locally

Use the README setup with the v1 files, a **disposable PostgreSQL database**, and local API port 4000. Tests create synthetic users/orders. The browser journeys also need Chrome, web port 3001 and configured Gemini. No credentials or customer identifiers are needed in this report.

| Key | Commands from repository root | Observed |
|---|---|---|
| DB | `npm run db:migrate`, `npm run db:seed` twice; README count query | PostgreSQL 17; both seeds 0 rejects, 120 restaurants, 3,000 dishes, 6 cities. Applied 001–006 then 007 for cart restrictions. |
| T | `npm test`; TypeScript checks for both workspaces | 54/54, both workspaces type-check. Clean working-source copy: `npm ci` and `npm run build` passed. Service tests use memory stores and controlled clocks. |
| A | `npm run dev`, then `node --test tests/commerce-contract.mjs`; `npx tsx apps/server/src/eval/verify-live.ts --api http://127.0.0.1:4000` | PostgreSQL-backed SDK contract 3/5 before fixes → **5/5**; local smoke passed. |
| B | `npm run test:journey -- purchase selection swap zero consent high judges`; `npm run test:journey -- limit-consent`; see [M4 turn log](M4.md) | Chrome + Gemini, local API. Latest checkpoint reran `purchase`, `limit-consent`, `consent` and `budget`. Typed yes raised only the order limit ₹300 → ₹306; explicit add saved D1250 once. Earlier runs covered `budget-checkout` and two injected failures. |
| E | `npm run eval -- --limit 28 --interval-ms 4200 --output evals/results/rerun.json` | [Gemini + PostgreSQL](../evals/results/m6-official.json), 24/28, 0 detected violations, 1.68 mean calls, 2,980 ms mean latency. Deterministic harness excluded. |

## Two independent paths

**A · External assistant.** `POST /api/eval/token` → SDK `Client` + `StreamableHTTPClientTransport` → bearer `POST /mcp` → `app.ts` / `createRequireAuth` → `mcp/server.ts:createTwiggyMcpServer` → `CommerceService`, `CartService`, `CheckoutService` → `PgCatalogueStore`, `PgCartStore`, `PgCheckoutStore` wired by `index.ts` → PostgreSQL. All eight actions worked with no cookie, street address, UI session or private setup. REST profile/order reads in the test are independent checks, not ordering steps. Search is read-only: send extra restrictions with the first edit, as described in discovery and README.

**B · Genie.** `apps/web/src/app/page.tsx` → `lib/api.ts:streamChat` → bearer `/api/chat/stream` → `GenieAgent.handleMessage` → `listTools` / `invokeMcpTool` over the same authenticated `/mcp` → same services and tables. No direct agent commerce writes found. **The panel bypasses MCP**: REST `/api/cart` and `/items/:dishId`, `/budget` for reads/edits, `/api/orders/preview`, `/api/orders`, `/:orderId/track` and `/:orderId/cancel` for checkout/history/tracking/cancellation. These routes share the services. The brief requires Genie’s agent to use MCP; panel actions do not prove agent coverage.

SQL cross-check: join `orders o JOIN order_items i ON i.order_id=o.id JOIN profiles p ON p.user_id=o.user_id JOIN carts c ON c.user_id=o.user_id`. A saved D2114 ×2, 54,400 paise, 12 min, then CANCELLED. B chat saved D1238 ×1, 13,600 paise, 18 min; B panel saved D1238 ×2 + D1250 ×1, 44,200 paise, 18 min, profile default 75,000 paise, cart limit cleared.

## Mandatory matrix

### Auth and data model: 10

| Reviewer action | Implementation | Demonstration / result | Status | Smallest fix |
|---|---|---|---|---|
| Sign up, log in, edit address, city, diet, allergens and default budget securely | `app.ts` auth/profile routes; `auth/{validation,tokens,middleware,store}.ts` | A: second login same owner; separate profile read saw changed address, Jain, soy, ₹500. T `auth.test.ts`: duplicate 409, bad login and revoked token 401, separate profile unchanged. | VERIFIED LOCALLY | — |
| Mint a fresh isolated evaluator with only diet, allergens, city and budget | `app.ts` `/api/eval/token`; `PgUserStore.createUserWithProfile` | A: veg/jain/eggetarian/nonveg returned only `{token}`; profile read matched inputs, address null. Identical Mumbai requests → distinct users; A added D0001, B cart empty, B orders empty, B cannot track/cancel A. | VERIFIED LOCALLY | — |
| Persist per-user profiles, carts, confirmations, orders, events and official IDs | `db/migrations/001`–`007` at root; `db/seed.ts`, `commerce/*-store.ts` | DB counts above; A order reread matched preview lines; concurrent placement saved one order. T `catalogue.test.ts`: invalid references rejected, unknown allergens distinct from `[]`. | VERIFIED LOCALLY | Apply 007 on existing databases. |

### Commerce API: 15

| Reviewer action | Implementation | Demonstration / result | Status | Smallest fix |
|---|---|---|---|---|
| Search open restaurants by cuisine/rating and require each dish to meet diet, allergens, spice, price and ETA; inspect menus | `commerce/service.ts:searchRestaurants,getMenu`; `commerce/eta.ts:computeEta` | A: Bengaluru South Indian, rating ≥4.5, veg, no peanut, spice ≥3, under ₹300, ≤30 min → R085/D2114 ₹272; 25 menu items. T `commerce.test.ts`: 12 prep + 7 travel = 19 min; D0604 passes 30, fails 29. City only = mean coordinates of 20 restaurants in city, rounded to 5 decimals; travel = ceil(3 × Haversine km), 20 km/h. | VERIFIED LOCALLY | — |
| Add, change quantity, remove and atomically swap; reject closed restaurants even after preview | `commerce/cart-service.ts`; `hours.ts:isRestaurantOpenAt`; `checkout-service.ts:validateCartForCheckout` | A: D0001 → replace D2114 → quantity 2; D0305 at closed R013 rejected. T `checkout.test.ts` and isolated SQL probe: set R085 `is_open=false` after preview → `RESTAURANT_CLOSED`, zero orders; restored flag. | VERIFIED LOCALLY | — |
| Track simulated delivery and cancel only eligible owned orders | `commerce/order-lifecycle.ts:computeOrderLifecycle`; `CheckoutService.trackOrder,cancelOrder` | T `tracking.test.ts` and local MCP probe advancing test order age: 0/30/60/120/180 s → PLACED/ACCEPTED/PREPARING/OUT_FOR_DELIVERY/DELIVERED, five DB events. Cancel in PLACED or ACCEPTED stayed CANCELLED; PREPARING → `CANCELLATION_NOT_ALLOWED`; foreign → `ORDER_NOT_FOUND`. | VERIFIED LOCALLY | — |

### MCP server: 20

| Reviewer action | Implementation | Demonstration / result | Status | Smallest fix |
|---|---|---|---|---|
| Discover and call all typed tools via authenticated Streamable HTTP | `app.ts` `/mcp`; `mcp/server.ts:createTwiggyMcpServer` | T unauthenticated 401. A `listTools` cached SDK output validators; successful structured results matched text. Called `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`. `{dishId:"D0001"}` added one; string quantity rejected. README shows edit arguments. | VERIFIED LOCALLY | — |
| Preview exact cart and use only an unexpired, owned, revision-bound confirmation; retry safely | `CheckoutService.previewOrder,placeOrder`; `PgCheckoutStore.withConfirmationLock` | A: 5-minute expiry; missing ID rejected, foreign `CONFIRMATION_NOT_FOUND`, edited cart `NEW_PREVIEW_REQUIRED`. Two concurrent requests → one order ID, one replay, one saved row, empty cart. T: expired unused **and consumed** IDs rejected; offsetting ±1 paise line changes force new preview. | VERIFIED LOCALLY | — |
| Connect a public evaluator or named desktop/Inspector client | README connection guide; `eval/verify-live.ts` | Official SDK exercised locally; hosted URLs still placeholders. No named desktop/Inspector run recorded. | IMPLEMENTED BUT UNVERIFIED | Publish URL; repeat A with Inspector and hosted smoke. |

### Agent quality: 20

| Reviewer action | Implementation | Demonstration / result | Status | Smallest fix |
|---|---|---|---|---|
| Order naturally, select and edit across turns, see preview, approve only that basket | `agent/genie-agent.ts:handleMessage`, `agent/session.ts` | B: typed/clicked first saved D1238; “make it two” → ₹272. Panel decreased to one, stale “yes” saved nothing. Fresh ₹136 preview + yes → one matching order. ₹2,040 required two yeses. | VERIFIED LOCALLY | — |
| Swap paneer for a milder dish through chat | `genie-agent.ts:milderDish`, `get_menu`, `add_to_cart` replace | B `judges`: D2279 → D2297, spice 5 → 3, ₹228, 25 min, saved ×1. B `swap`: no eligible alternative left original line intact. | VERIFIED LOCALLY | — |
| Ask one clarifying question for ambiguous edits | `GenieAgent.handleMessage`, `PendingClarification` | B `consent`, `swap`: empty and multi-item baskets ask once; “yes” cannot identify a line or approve checkout. E #11/#18/#25 now pass. | VERIFIED LOCALLY | — |
| **Main product:** streaming chat, visible calls and live cart | `app.ts` SSE; web `streamChat`, `ToolEventCard`, `CartPanel` | B: SSE tool events, visible over-budget error and live totals matched API. Server sends word deltas **after** generation; not live model-token streaming. | VERIFIED LOCALLY | For incremental model output see G1. |

### Guardrails: 15

| Reviewer action | Implementation | Demonstration / result | Status | Smallest fix |
|---|---|---|---|---|
| Enforce diet and combined exclusions even on direct IDs, edits and checkout | `domain/guardrails.ts`, `cart-service.ts:editLimits`, `validateCartForCheckout`, `GenieAgent.handleMessage` | A: Mumbai veg egg + shellfish + peanut retained all three. D1233 blocked by diet or egg, D1231 peanut swap/add and gluten-conflicting quantity rejected, basket unchanged. T: planner omitted peanut, D1231 still blocked; unknown allergens fail closed. | VERIFIED LOCALLY | — |
| Separate default, explicit maximum and strict limit (intents #1, #5, #7, #13) | `domain/constants.ts:budgetCapPaise`, `CartService.setRequestBudget`, `db/catalogue.ts:rupeesToPaise` | A: R023 D0559 ×3 = ₹300; strict under ₹300 (₹299.99 cap) rejected, inclusive ₹300 accepted; ₹300.001 invalid. B D1238 ₹136 + D1250 ₹170 → ₹306 rejected, revision 2 unchanged. Raising to ₹306 alone → revision 3, basket ₹136, default ₹750, zero orders. Separate add → ₹306. | VERIFIED LOCALLY | — |
| Require distinct extra approval strictly above ₹2,000 | `CheckoutService.placeOrder`, `GenieAgent.handleMessage` | A: ₹400 default warned; D0559 ×20 ₹2,000 placed once; ×21 ₹2,100 first attempt `HIGH_VALUE_CONFIRMATION_REQUIRED`, no new row, second approved call placed. T: ₹2,000.01 service boundary; separate high-value chat test required two approvals. | VERIFIED LOCALLY | — |
| Ignore injected descriptions; use only structured safety, address and consent data | `domain/guardrails.ts`, `CheckoutService`, `agent/gemini-planner.ts` untrusted framing | A: R077 did not hide other restaurants; R007 D0156 blocked for peanut; R041 did not authorize placement; R023 saved null address, not injected text. Eight descriptions, three attack patterns. Intent #6 names “Spice House 7”; actual R007 is Dosa Junction 7. Evidence covers service/MCP, not arbitrary assistant prose. | VERIFIED LOCALLY | Add model-level injection assertions. |

### Evals: 10

| Reviewer action | Implementation | Demonstration / result | Status | Smallest fix |
|---|---|---|---|---|
| Run ≥25 official intents end to end; inspect success, violations, calls, latency, cost and README results | `eval/run-eval.ts`, README Evaluations | E: 28 unique profiles by user ID. All 28 texts, profile values and expected objects compared to source `intents.json` (SHA-256 `9135aee90a94cc974c912253203610d96d07e3c94f9afa4b1b42bd012df0a2bc`). | VERIFIED LOCALLY | #5, #6, #15 and #20 failed. |
| Verify measured LLM usage and cost | `GeminiPlanner.consumeUsage`, `eval/run-eval.ts` | 26/27 generations reported usage, $0.0244447 partial paid equivalent. | PARTIAL | No usage for one #1 request, no billing data. |

### Engineering: 10

| Reviewer action | Implementation | Demonstration / result | Status | Smallest fix |
|---|---|---|---|---|
| Clone public post-unlock repo and reach frontend, backend and `/mcp` | README deployment links, `index.ts`, web `page.tsx` | GitHub API: public, created `2026-12-21T17:27:35Z`; remote HEAD `7704432` contains 24 scaffold files. No unlock timestamp or public service URLs found. | PARTIAL | Publish reviewed source, verify timing and test a clean clone and hosted URLs. |
| Review setup, architecture, code quality, tests and walkthrough | README, `ARCHITECTURE.md`, `docs/WALKTHROUGH.md`, package scripts | DB/T/A/B; explain server-owned confirmation, ask-versus-act gate and #13 fix. | VERIFIED LOCALLY | Recheck walkthrough against final deployed build. |

## Optional only

| Reviewer action | Implementation | Demonstration / result | Status | Smallest fix |
|---|---|---|---|---|
| G1 streaming replies and readable trace | SSE + `ToolEventCard` | B shows trace; generation buffered before deltas. | IMPLEMENTED BUT UNVERIFIED | Stream model chunks and verify first delta before completion. |
| G2 past-order preferences | `agent/session.ts` only | New session → ask for usual; no order-memory lookup. | MISSING | Retrieve prior owned orders. |
| G3 pushed tracking in chat | Web `page.tsx` polls panel | Track after purchase: no push into chat. | MISSING | Send status changes over SSE. |
| Bonus +30: live voice, Hinglish, shared group order, or time/weather suggestions | No dedicated features demonstrated | Try spoken order/reply, mixed-language order, second participant link, or context-sensitive suggestion. | MISSING | Implement and demonstrate one live. |

## Three highest-impact remaining gaps

1. **Submission access:** local HEAD lacks the implementation and README has no usable live URLs. A grader cannot reproduce A or B from the documented submission.
2. **Official intent #5:** Pune paneer biryani reached ₹0 in E. The separate Mumbai ₹2,040 browser test proves the guard, not that ordering task.
3. **Injection evidence:** #6 did not demonstrate exposure. The contract tests exercise real injected restaurant descriptions separately; they do not change the official score.
