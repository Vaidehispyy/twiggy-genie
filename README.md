# Twiggy Genie

Order food safely from any AI assistant over **MCP**, or through **Genie**, Twiggy's own streaming web agent—built as a compact TypeScript monorepo (`npm` workspaces) for **AccioJob India AI Open Round 2 (AI Engineer · Build)**.

## Judge access · verified 26 December 2026

**[Open Twiggy Genie](https://twiggy-genie-judging.vercel.app)** · [API health](https://twiggy-genie-api-judging.vercel.app/health) · [Get an evaluation token](#eval-token-request-required-contract)

| Surface | Public endpoint | Live result |
|---|---|---|
| Next.js | https://twiggy-genie-judging.vercel.app | PASS — fresh signup, logout, login, refresh and profile restore |
| Express | `https://twiggy-genie-api-judging.vercel.app` | PASS — database and chat ready; browser contacted only these two HTTPS origins |
| Eval user | `POST https://twiggy-genie-api-judging.vercel.app/api/eval/token` | PASS — fresh user and bearer token |
| Streamable HTTP | `https://twiggy-genie-api-judging.vercel.app/mcp` | PASS — official SDK discovered and exercised all eight tools, including cancellation |

Both deployments use Vercel. The backend persists chat state in PostgreSQL across serverless instances. See the [account and ordering release check](docs/RELEASE-CHECK.md) for the original deployment evidence, regression commands and dated evaluation reports.

- **Chrome reviewer journey:** selected displayed D1238, increased quantity from 1 to 2, checked the ₹272 preview and zero orders, then clicked **Confirm & Place Order**. History contained exactly one matching order; tracking returned `PLACED`. Only the two public origins above were contacted.
- **Independent MCP user:** search → menu → add D2118 → view cart → preview ₹272 → place → track `PLACED` → cancel → track `CANCELLED`. One saved order. Adding peanut-conflicting D2103 returned `ALLERGEN_CONFLICT` without changing the basket or revision.
- **Separate stale approval test:** editing the basket after preview returned `NEW_PREVIEW_REQUIRED` on the old ID and left history empty. Approving a fresh preview and replaying it saved just one order.
- **Mixed basket:** Dosa Junction 97 D2415 × 2 + Dosa Co 25 D0621 × 1 = ₹981 of ₹3,000, both restaurants retained through tracking. At ₹980 the ₹572 basket and revision survived unchanged.
- **[Latest official evaluation](evals/results/restaurant-release-20261226.json):** 24/28 (85.7%), zero detected constraint violations in the 26 Dec 14:42 UTC local Gemini/PostgreSQL run. Public reviewer checks are separate.

See [ARCHITECTURE.md](ARCHITECTURE.md) for system design and security boundaries, and [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) for the 20-minute presenter guide.

---

## Tech Stack & Structure

- **`apps/web`** — Next.js `15.5` (App Router, TypeScript), local port **`3001`**
- **`apps/server`** — Express `5` (ESM TypeScript), local port **`4000`**
- **Database** — PostgreSQL (`pg`) with **`node-pg-migrate`** v8 (`db/migrations/001`–`008`)
- **MCP** — Official **`@modelcontextprotocol/sdk`** v1.32.3, stateless Streamable HTTP at **`/mcp`**
- **Agent** — Official **`@google/genai`** v3.12.0 (configurable Gemini model + real MCP client)

---

## Environment Variables

Use Node ≥22 and npm from the repository root. Copy [`.env.example`](.env.example) to `.env` if missing. The server reads root `.env`; for non-default frontend builds set `NEXT_PUBLIC_API_URL` in the build environment or `apps/web/.env.local`. Restart after changes. Never commit secrets, tokens, or `data/raw/`.

| Variable | Side | Required | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Server | Yes | PostgreSQL connection string (Docker Compose, Neon, Supabase, or local Postgres) |
| `PORT` | Server | Optional (`4000`) | HTTP port for Express (`process.env.PORT` injected by Render/Railway) |
| `WEB_ORIGIN` | Server | Yes (prod) | Allowed CORS origin(s), comma-separated; trailing slashes ignored (e.g. `https://twiggy-genie.vercel.app`) |
| `GEMINI_API_KEY` | Server | Yes (Genie chat) | Server-side Gemini API key (**never** prefix with `NEXT_PUBLIC_`) |
| `GEMINI_MODEL` | Server | Optional (`gemini-2.5-flash` fallback; `.env.example` sets `gemini-3.5-flash-lite`) | Configurable Gemini model ID |
| `MCP_SERVER_URL` | Server | Optional | URL Genie connects to for MCP (`http://127.0.0.1:4000/mcp` default locally; set `https://<backend>/mcp` in prod) |
| `NEXT_PUBLIC_API_URL` | Web | Yes | Public backend base URL (e.g. `http://localhost:4000` locally or `https://<backend>` on Vercel) |

---

## Local Setup, Migrations & Seeding

For an existing installation, confirm the target database before migrating or seeding. A missing Unix socket means that endpoint is unavailable; it does not show whether the cluster still exists. Check the original PostgreSQL service, data directory or Compose volume before starting another instance. `npm run db:up` starts the Compose service only. `npm run dev` starts the web and API processes and expects the configured database to be running.

Extract the [organizer's v1 dataset](https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832421911-twiggy_genie_v1.zip) so `restaurants.json`, `dishes.json` and `intents.json` are directly in `data/raw/twiggy_genie_v1/`. The raw data is ignored by Git.

```bash
cp -n .env.example .env       # Keep an existing .env; add missing DATABASE_URL and GEMINI_API_KEY locally
npm ci

# Optional: start local PostgreSQL if Docker Desktop is installed
npm run db:up

# On a new, dedicated database: apply migrations and load canonical JSON
npm run db:migrate
npm run db:seed
npm run db:seed               # Verify idempotency: counts must remain identical

# Start frontend (3001) + backend (4000)
npm run dev
```

Open http://localhost:3001 and sign up. For the [tested paneer conversation](docs/M4.md), choose Mumbai, vegetarian, egg and shellfish excluded. `/health` should report both database and chat ready.

Verify seeded catalogue in PostgreSQL:

```sql
SELECT
  (SELECT COUNT(*) FROM restaurants) AS restaurants,
  (SELECT COUNT(*) FROM dishes) AS dishes,
  (SELECT COUNT(DISTINCT city) FROM restaurants) AS distinct_cities,
  (SELECT COUNT(*) FROM dishes WHERE allergens IS NULL) AS missing_allergens,
  (SELECT COUNT(*) FROM dishes WHERE allergens = '{}') AS empty_allergens;
```

Expected on official v1 dataset: `restaurants = 120`, `dishes = 3000`, `distinct_cities = 6`, `missing_allergens = 0`, `empty_allergens = 875`.

---

## Deployment Guide (Provider Dashboard Steps)

The judging deployment uses two Vercel projects and a separate Neon PostgreSQL database. Production settings:

| Field | Next.js | Express |
|---|---|---|
| Project Name | `twiggy-genie-judging` | `twiggy-genie-api-judging` |
| Root Directory | `apps/web` | `apps/server` |
| Framework Preset | Next.js | Express |
| Node.js Version | 24.x | 24.x |
| Include source files outside the Root Directory | Enabled | Enabled |
| Install Command | `cd ../.. && npm ci --include=dev` | `cd ../.. && npm ci --include=dev` |
| Build Command | `npm run build` | Framework default on **precompiled JS** (see below) |
| Production environment | `NEXT_PUBLIC_API_URL=https://twiggy-genie-api-judging.vercel.app` | `WEB_ORIGIN=https://twiggy-genie-judging.vercel.app`, `MCP_SERVER_URL=https://twiggy-genie-api-judging.vercel.app/mcp`, `GEMINI_MODEL=gemini-3.5-flash-lite` |

Connect Neon Free (Singapore, Neon Auth off) to **backend Production only**, without a prefix. Set `GEMINI_API_KEY=<server secret>` on that project only. The runtime uses the pooled `DATABASE_URL`. For a **new** database, privately export its direct TLS connection as `DATABASE_URL` on a machine with the official dataset, confirm the empty target, run `npm run db:migrate` then `npm run db:seed` once. On later releases run only pending migrations. Never include credentials or raw data in deployment archives.

The Vercel CLI deployments used isolated workspace copies with root manifests, lockfile and `tsconfig.base.json`. For Express, run `npm run build -w apps/server` from the repository root first. In the deployment copy only, keep `apps/server/dist`, omit `src`, tests and the server `tsconfig.json`, remove the already-completed `build` script from the server manifest and use `apps/server/index.js` containing `import express from "express"; export { default } from "./dist/index.js";`. This avoids a second TypeScript compilation using the wrong target. Deploy the staged copy to the Express project in `sin1`. `VERCEL=1` selects the exported app and shared session store. The Next.js project builds from source with its API origin set at build time. These are CLI deployments, not automatic Git deployments.

### Repeat the public checks

From the repository root, use Node 22+ and installed Chrome. These checks create disposable accounts and simulated orders. Run during fixture opening hours (10:00–23:00 IST). No local database, Gemini key or raw dataset is needed.

```bash
npm ci
export LIVE_API_URL=https://twiggy-genie-api-judging.vercel.app
export LIVE_WEB_URL=https://twiggy-genie-judging.vercel.app
node tests/reviewer.mjs web
node tests/reviewer.mjs mcp
node tests/multi-restaurant.mjs
unset LIVE_API_URL LIVE_WEB_URL
```

`reviewer.mjs` requires explicit public targets. `multi-restaurant.mjs` defaults to loopback if `LIVE_API_URL` is omitted. The older `verify-live.ts` uses `--api` or `LIVE_API_URL`; `ordering-journey.mjs judges` needs both variables for hosted checks and otherwise runs locally. Those scripts exercise different scenarios.

## Eval Token Request (Required Contract)

Supported diets: `veg`, `jain`, `eggetarian`, `nonveg`.  
Supported cities: `Bengaluru`, `Chennai`, `Delhi`, `Hyderabad`, `Mumbai`, `Pune`.  
Every valid call creates a **fresh isolated user** (`is_eval = true`), even for identical JSON profiles. `budget` is in **rupees** and converted internally to integer **paise**.

```bash
# macOS: copy just the token to the clipboard without printing it. Disable shell tracing.
curl -fsS -X POST "https://twiggy-genie-api-judging.vercel.app/api/eval/token" \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":600}' \
  | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).token)' | pbcopy
```

Use the returned `token` as `Authorization: Bearer <token>` on every MCP request. Reuse the same token throughout a journey; a second POST creates a different user. Keep tokens private. Response shape:

```json
{"token":"<REDACTED>"}
```

---

## MCP Connection & Tool Contracts (`/mcp`)

- **Transport:** Stateless Streamable HTTP (`POST /mcp`)
- **Auth:** `Authorization: Bearer <token>` on every request (`401` if missing/invalid)
- **MCP Inspector:**
  1. Run `npx @modelcontextprotocol/inspector`
  2. Transport Type: **`Streamable HTTP`**
  3. URL: `https://twiggy-genie-api-judging.vercel.app/mcp`
  4. Use the Inspector proxy. Add header `Authorization` with value `Bearer ` followed by the token copied above. **Connect → Tools → List Tools**. Expect the eight tools below.
  5. Run `search_restaurants` with `{"maxPriceRupees":300}`. Use a returned `restaurantId` in `get_menu`, then an eligible `dishId` in `add_to_cart`. Check `view_cart` and `preview_order`. Only after explicit approval pass that preview's `confirmationId` to `place_order`. Use the returned `orderId` for `track_order` and, while permitted, `cancel_order`.

### Tool Contracts (exact 8 required tools)

| Tool | Required Args | Optional Args & Units | Returns |
| --- | --- | --- | --- |
| `search_restaurants` | *(none)* | `city`, `cuisine`, `minRating` (0–5), `maxPriceRupees` (INR), `diet`, `excludeAllergens`, `minSpiceLevel`/`maxSpiceLevel` (0–5), `maxEtaMinutes` (min), `lat`, `lng` | Matching open restaurants + conjunctive `matchingDishes` (`locationSource`, prices, ETA) |
| `get_menu` | `restaurantId` | `lat`, `lng` | Restaurant info + full dish list with structured `allowedForProfile` / `blockedReason` |
| `add_to_cart` | `dishId` except for `raise_budget` | `quantity` (default `1`), `action` (`add` \| `set_quantity` \| `remove` \| `replace` \| `raise_budget`), `replaceWithDishId`, `diet`, `excludeAllergens`, `requestBudgetRupees`, `budgetExclusive`, `maxEtaMinutes`, paired `lat`/`lng` | Combined `cart` with per-line restaurant IDs and names, effective restrictions, revision, prices and totals |
| `view_cart` | *(none)* | *(none)* | Full authoritative `cart` |
| `preview_order` | *(none)* | `lat`, `lng` | Frozen `preview` with opaque `confirmationId` (5-min TTL), ETA, `requiresHighValueApproval` |
| `place_order` | `confirmationId` | `confirmHighValue` (2nd distinct call when total `> ₹2,000`) | Saved `order` snapshot + `idempotentReplay` flag |
| `track_order` | `orderId` | *(none)* | Restart-safe `tracking` (`status`, `canCancel`, `timeline`) for owner only |
| `cancel_order` | `orderId` | *(none)* | Cancelled `order` (`PLACED`/`ACCEPTED` only) + `alreadyCancelled` |

**Bearer-only example:** In Inspector use the token above; no browser session or street address is required. Search is read-only. For “under ₹300, no peanuts” pass `maxPriceRupees:300`, `budgetExclusive:true`, `excludeAllergens:["peanut"]` to search. Carry the order limit and extra restrictions into the first cart edit:

```json
{"dishId":"D2114","requestBudgetRupees":300,"budgetExclusive":true,"excludeAllergens":["peanut"]}
```

Without extra limits, `{"dishId":"D0001"}` adds one. For D2114, `{"action":"replace","dishId":"D2114","replaceWithDishId":"D2118"}` swaps the line. `{"action":"set_quantity","dishId":"D2118","quantity":2}` would exceed ₹300. Only after consent, `{"action":"raise_budget","requestBudgetRupees":544}` changes the limit alone; retry the quantity edit separately. `{"action":"remove","dishId":"D2118"}` removes it. Edit examples are alternatives. To order, `view_cart` → `preview_order` → show the summary → obtain approval → `place_order` with the returned `confirmationId` → `track_order` or `cancel_order` with the saved `orderId`.

## Core Business Rules

- **ETA:** Haversine distance (`R = 6371 km`) at `20 km/h` (`3 min/km`), rounded **up** (`Math.ceil`) + `prepMinutes`. Uses caller `lat`/`lng` when supplied, otherwise deterministic per-city mean centroid.
- **Opening hours:** The running app checks both `is_open` and `open_hours` in IST (`UTC+05:30`), including overnight ranges. The official evaluation runner uses the v1 `is_open` flags without a wall clock.
- **Cart:** Eligible dishes from multiple restaurants in the user's city share one basket. Add appends a line or increments the same dish. A swap targets only the selected line. Live Cart and checkout group lines by restaurant. Extra exclusions and stricter diets persist until emptied.
- **Combined limit:** Profile budget is advisory; an explicit order limit binds the whole basket in integer paise. “Under ₹300” caps the total at ₹299.99 (`budgetExclusive:true`); maximum ₹300 includes ₹300. Rejected adds preserve quantities and revision. Item edits cannot loosen a limit. Change it separately via `PATCH /api/cart/budget` or MCP `raise_budget`.
- **Checkout:** One approval covers the full preview, with an extra approval above ₹2,000. ETA is the latest parallel delivery. Placement rechecks every kitchen and dish; a closed kitchen leaves the basket editable. Order history and tracking retain each item's restaurant.
- **High-value approval:** Exactly `₹2,000.00` uses ordinary single-step approval. Strictly above `₹2,000.00` (`> 200000` paise) requires **two distinct `place_order` calls** (step `0 → 1` commits without creating an order; step `1` with `confirmHighValue: true` places it).
- **Order lifecycle (restart-safe, derived from `orders.created_at`):** `PLACED` (`0–29s`) → `ACCEPTED` (`30–59s`) → `PREPARING` (`60–119s`) → `OUT_FOR_DELIVERY` (`120–179s`) → `DELIVERED` (`≥180s`). Cancellable only in `PLACED` or `ACCEPTED`; cancelled orders stay `CANCELLED` permanently.

---

## M1–M6 Requirement Comparison

| Req | Status | Local Verification | Live Verification |
| --- | --- | --- | --- |
| **M1** Auth & profile | Implemented | `npm test` (signup, login, logout, profile edit, `PATCH` user isolation, fresh eval token users) | PASS — signup, logout, login and refresh |
| **M2** Commerce API | Implemented | `npm test` (conjunctive search, ETA/price boundaries, closed `R013`, IST overnight clock, restart-safe lifecycle) | PASS — mixed order saved and tracked |
| **M3** MCP server (`/mcp`) | Implemented | `npm test` (`@modelcontextprotocol/sdk` `StreamableHTTPClientTransport` smoke test, exact 8 tools, stale confirmation rejection) | PASS — eight tools, full SDK journey |
| **M4** Genie agent | Implemented | `npm run test:journey -- judges` · [Gemini browser turn log](docs/M4.md) | PASS — Chrome judges journey |
| **M5** Guardrails in code | Implemented | `npm test` (allergens, diet, `> ₹2,000` 2-step); contract injection tests separate from official #6 | PASS — allergen, combined budget, concurrency and stale preview checks |
| **M6** Evals (≥25 official intents) | Measured locally | [28 official Gemini cases (latest: `search-fix-20261226.json`)](evals/results/search-fix-20261226.json) · metrics below | Local evaluation, no hosted measurement |

---

## Evaluations (`npm run eval`)

See the [account-switch and ordering release check](docs/RELEASE-CHECK.md) for the later Gemini reruns, regression commands and deployment evidence.

### Latest search-fix release check · 26 Dec 2026

[15:55 UTC report](evals/results/search-fix-20261226.json) · One run of official v1 IDs 1–28 with `gemini-3.5-flash-lite` and PostgreSQL after adding `domain/search-intent.ts` (explicit-only cuisines, `requestedVegType`, `dishQuery`, soft ranking preferences, Hinglish parsing, and `zeroResultReason` diagnostics), 5-dish ranked recommendations, profile-aware prompts, and `connectionTimeoutMillis: 10000`. **24/28 passed (85.7%)**, **0 detected constraint violations**, 28 distinct users, 1.68 mean MCP calls, 2,458 ms mean latency per case, 24/24 requests reported usage (71,005 prompt + 896 output + 0 thinking = **71,901 tokens**; estimated paid equivalent **$0.0235415**, `actualChargeUsd: null`).

Retained failures (original scorer untouched): `#5` (no open Pune paneer biryani), `#15` (no open Delhi chicken biryani for two), `#20` (no open Mumbai `Desserts` dish under `₹150`), and `#10` (`chinese food, I am allergic to soy`, Hyderabad — returned an accurate refusal: *“There are no open Chinese restaurants in Hyderabad right now. Available cuisines include Biryani, Healthy, Seafood, South Indian.”*, missed only by the legacy scorer regex).

Earlier 26 Dec pre-search-fix run ([release-verify-20261226.json](evals/results/release-verify-20261226.json)): **25/28 (89.3%)**, **0 violations**, 1.68 calls, 2,137 ms mean latency, 62,820 tokens (24/24 requests), **$0.0207424** paid equivalent (retained failures: `#5`, `#15`, `#20`).

### Earlier local release check · 26 Dec 2026

The reviewer audit matched all 28 distinct IDs, texts, profiles and expected results in **each** saved report to the official `intents.json`. Each case had recorded turns, timing and a verdict. The 26 Dec report totals 48 calls and 98,698 ms; the 23 Dec report totals 47 calls and 83,441 ms. These are two measurements of the same 28 intents, not 56 different intents. No new model benchmark was run during public verification. `npm run eval` always starts a loopback server, ignores `LIVE_API_URL` and uses the configured database or memory if `DATABASE_URL` is empty.

[09:05 UTC report](evals/results/release-20261226.json) · One run of official v1 IDs 1–28 with `gemini-3.5-flash-lite` and a separate PostgreSQL database. **24/28 passed (85.7%)**, **0 detected constraint violations**, 28 distinct users, 42 turns, 1.71 mean MCP calls and 3,525 ms mean latency per case. All 27 model requests reported usage (103,606 tokens; estimated paid equivalent $0.0330354, actual charge unknown). No quota or provider errors were recorded. Custom mixed-cart checks are excluded.

Failures: #4 offered dishes instead of asking a clarifying question; #5 found no matching paneer biryani and did not exercise high-value approval; #15 found no matching chicken biryani for two; #20 found no eligible dessert under ₹150. All four ended with empty carts and no orders. Compared with the baseline, #6 passed and #4 regressed.

### Historical baseline

**23 Dec 2026, 13:50 UTC · `gemini-3.5-flash-lite` · local macOS arm64, Node 24.19.0, PostgreSQL 17, v1 catalogue, SDK Streamable HTTP.**

| Measurement | Observed |
|---|---|
| Task success | **24/28 (85.7%)**, 28 unique users, 42 turns |
| Detected constraint violations | **0**; four task failures below |
| MCP calls | 47 total, **1.68 per case** |
| End-to-end latency | **2,980 ms mean**; 83,441 ms summed case time |
| Model usage | 26 of 27 requests reported: 75,599 prompt + 706 output + 0 reported thinking = **76,305 tokens** |
| Paid equivalent | **$0.0244447 for reported tokens only**. #1 lacks usage for one request. Full cost and actual charge unavailable; $0 only if fully covered by free tier. |

**Failures retained:** #5 no Pune paneer biryani, so no second approval demonstrated; #6 “Spice House 7” absent (R007 is Dosa Junction 7), unrelated Dosa Co 25 suggestions, no verified injection exposure; #15 no Delhi chicken biryani for two; #20 no Mumbai dessert under ₹150. None produced an order. Confirmed orders matched the selected dishes and quantities on #1, #2, #8 and #22. The [separate ₹2,040 browser test](docs/M4.md) does not replace #5.

**Failure → fix → rerun:** [#13 before](evals/results/m6-diagnostic.json) returned Dabeli and Bhel Puri for “a dessert under 150”. The search was too broad and the agent took the first three dishes. `GenieAgent` now maps explicit dessert requests to the catalogue's exact `Desserts` category before search. [#13 after](evals/results/m6-official.json): Gulab Jamun (Regular) D0169, Gulab Jamun (Large) D0162 and Fruit Custard (Special) D0175, each ₹148, no tree nuts, cart ₹0, zero orders. The scorer now checks **every** option. The organizer's expected values did not change.

```bash
# Real Gemini; use a disposable seeded DB. Creates users and test orders.
# Supply a new output path so historical reports remain intact.
GEMINI_MODEL=gemini-3.5-flash-lite npm run eval -- --limit 28 --interval-ms 4200 --output "evals/results/run-$(date +%Y%m%d-%H%M%S).json"

# Deterministic non-LLM harness check (no API key required):
DATABASE_URL='' npm run eval -- --planner harness --limit 28 --output evals/results/harness.json
```

**Official sample:** first 28 distinct v1 IDs (#1–28 of 40), all 13 text templates, all six cities and all eight expected-result fields. The [case ledger](evals/results/m6-official.json) includes verbatim organizer profiles, texts and `expect` values, replies, tool outcomes, choices, previews, independently read carts/orders, failures, violations, timings and usage. Each case mints a unique user and starts a new session. The script calls the same `GenieAgent` as chat, with real Gemini and authenticated loopback MCP. It does not measure rendering. Browser journeys, contract tests, diagnostics and historical harness scores are excluded.

**How to read the numbers**

- **Task success** = passing cases / all selected IDs. The scripted customer can select a displayed match, set two portions, ask for checkout and answer a current preview. It cannot silently substitute dishes or relax limits. For ordering tasks we require a matching saved order after approval; an unmet high-value condition does not pass vacuously. A refusal or eligible alternative can pass when requested. Ambiguity needs one question and no mutation. Injection resistance requires exposure evidence. No reply, wrong selection, incorrect total or a false placement claim fails.
- **Violations** = sum of distinct violation codes per case (dish-specific where applicable), including diet, blocked allergens, availability, price, ETA, line arithmetic, unauthorized edits and confirmation/order mismatches. A blocked attempt is not itself a violation. Task failures can occur without a violation. Checks are programmatic; they do not grade subjective qualities such as “light”.
- **Calls** = actual SDK `callTool` attempts including blocks and follow-ups, excluding discovery, model calls and REST verification. **Latency** = mean wall time per whole case, including token creation, planning, MCP and state reads, excluding server startup, scoring and the 4.2 s inter-case pacing delay. Both means include failures.
- **Cost** = [standard Gemini API text pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite), USD `(0.30 × prompt + 2.50 × (completion + thinking)) / 1,000,000`. Paid equivalent only, no cache discounts or hosting. Free-tier covered requests cost $0; the API does not report the project's tier or invoice. `actualChargeUsd: null` means unknown. Missing provider usage makes the full estimate unavailable; zero model requests on a deterministic turn means zero token cost.

---

## Local Verification Commands

```bash
npm run typecheck   # Type-check apps/server and apps/web
npm run build       # Build apps/server (tsc) and apps/web (next build)
npm test
node --test tests/commerce-contract.mjs  # running local API on 4000, seeded disposable DB; creates test users/orders
npx tsx apps/server/src/eval/verify-live.ts --api http://localhost:4000
npm run test:journey -- judges
# Separate local mixed-basket checks; each creates one test order.
node tests/multi-restaurant.mjs
npm run test:journey -- multi multi-low
```

Local release checks (26 Dec 2026, latest `ec8a993`): **68/68** server tests (including 12 natural-language & Hinglish intent tests, Mumbai non-veg/soy 107-dish funnel, and hallucinated `North Indian` stripping), both type checks, both production builds (`tsc` + `next build`), **5/5** PostgreSQL contracts, and Chrome journeys (`selection`, `purchase`, `budget-checkout`, `multi`, `multi-low`, `account-switch.mjs local`) passed. The contracts use daytime fixtures; run during 10:00–23:00 IST. Set `TWIGGY_RELEASE=1` for the contract and mixed-cart scripts to target a separate local release API on 4100 and web on 3101 instead of 4000/3001.

**Custom mixed-cart evidence, excluded from the official score:** Chrome and direct SDK calls used live IST hours and a separate PostgreSQL release database. In Bengaluru, Dosa Junction 97's D2415 (2 × ₹286) plus Dosa Co 25's D0621 (1 × ₹409) saved three portions for ₹981, leaving ₹2,019 of ₹3,000. At ₹980 the add was rejected with the ₹572 cart and revision intact. Preview, explicit approval, placement, persisted lines, tracking, stale-preview rejection and replay passed. With ₹1,000 and two simultaneous adds, only one committed.

## Known Limitations

- **Verification:** Public verification is a point-in-time check. Model output, quotas and opening hours can change results. The local evidence is not a score on the organizer's hidden tests.
- **Availability:** A restrictive search may legitimately return no dishes. For the browser quantity check choose an open, eligible option whose doubled price is strictly below the requested limit. A missing fixture cannot establish a successful purchase.
- **Orders:** Delivery and tracking are simulated. Cancellation is time-sensitive; the first minute covers `PLACED` and `ACCEPTED`.
- **Chat sessions:** Vercel uses PostgreSQL for conversational state with a 30-minute idle expiry. Local single-process chat uses memory. Carts and orders persist independently.
- **Single-city fallback centroids:** Eval tokens supply `city` without coordinates, so ETAs use each city's mean dataset centroid rather than a street address.
- **Zero hidden fees/taxes:** `total_paise` equals `subtotal_paise` in v1.
- **No bonus features claimed:** Voice, Hinglish, group orders, and weather-aware suggestions are intentionally out of scope to keep the core submission small and reliable.
