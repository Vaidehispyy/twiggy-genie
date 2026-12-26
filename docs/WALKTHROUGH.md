# Twiggy Genie — 20-Minute Judge Walkthrough

Based strictly on the code implemented in this repository. Keep your screen clean and **never display `.env`, API keys, or raw bearer tokens**.

## Minute-by-Minute Plan

### 0:00–2:00 · Problem & Architecture (`ARCHITECTURE.md`)
- **Open:** [ARCHITECTURE.md](../ARCHITECTURE.md) (Mermaid diagram). Paths beginning with `src/` below are relative to `apps/server/`. State which environment is on screen.
- **Say:** "Twiggy Genie puts every business rule in one shared backend (`CommerceService`, `CartService`, `CheckoutService`). The Next.js UI, the Genie agent, and external MCP clients at `/mcp` all go through that same layer—prompts are never our safety boundary."
- **Highlight:** Separate data audit in `docs/INPUTS.md` and `docs/DATA_MAP.md` (CSV/JSON exact duplicates, 0 orphan dishes, 8 prompt injections found in restaurant descriptions, 62 `nonveg` dishes carrying `egg` allergen).

### 2:00–5:00 · Data Model & Auth Isolation (`db/migrations/`, `src/auth/`)
- **Open:**
  - `db/migrations/001_create_catalogue_tables.sql` — show `id TEXT PRIMARY KEY` (preserving `R001`–`R120`, `D0001`–`D3000`), `price_paise INTEGER`, and nullable `allergens TEXT[]` (`NULL` = unknown / fail closed vs `'{}'` = explicitly empty).
  - `db/migrations/002_create_users_and_auth.sql` — show `users` (`is_eval`), `profiles` (`veg | jain | eggetarian | nonveg`), and `auth_tokens` storing only SHA-256 `token_hash`.
- **Explain:** `POST /api/eval/token` creates a brand-new isolated user on every call even with identical JSON profiles (`src/app.ts`). `requireAuth` (`src/auth/middleware.ts`) resolves `req.auth.user` strictly from the bearer token and ignores caller-supplied `userId`.

### 5:00–8:00 · Search, Guardrails & Persistent Cart (`src/domain/guardrails.ts`, `src/commerce/`)
- **Open:**
  - `src/domain/guardrails.ts` — `isDishAllowedForDiet` and `checkDishAllergens` (reads structured fields only, never `description`; `NULL` fails closed).
  - `src/commerce/service.ts` — show per-dish conjunctive loop so a cheap chicken dish and an expensive veg dish cannot falsely match a cheap-veg search.
  - `src/commerce/eta.ts` — Haversine at `20 km/h` (`3 min/km`), rounded up (`Math.ceil`), plus deterministic city-centroid fallback for eval tokens.
  - `src/commerce/cart-service.ts` — `addItem`, `setQuantity`, atomic `replaceItem`, `revision`, and persistent `requestBudgetPaise` (deliberately revised via `PATCH /api/cart/budget`).

- **Optional zero-result demo** (Mumbai, vegetarian, excludes egg and shellfish): “Find spicy biryani from restaurants rated at least 4.5, no peanuts, under ₹300 and within 30 minutes.” The catalogue’s quickest otherwise eligible dish takes **35 minutes**. Reply `yes` and show that only `search_restaurants` runs again, with the same filters except `maxEtaMinutes: 35`.
  - **Explain:** “In one scan we keep two candidates: the fastest dish missing only the time limit and the cheapest missing only the price limit. If there are no exact matches, we offer the time change first to preserve the budget. If neither works, we ask what to adjust.”
### 8:00–12:00 · Live Demo: Web App + MCP Inspector
- **Screen 1 — Web app** (local `http://localhost:3001` or deployed Vercel URL):
  1. Sign up as `Mumbai`, vegetarian, excluding egg and shellfish. Start with an empty basket.
  2. `Find vegetarian Chinese food with spice level 5 under ₹300, no peanuts, within 25 minutes.` → Chilli Paneer, Chaat Darbar 92, ₹228.
  3. `Add the first one.` → D2279 ×1, ₹228.
  4. `Swap the paneer for something less spicy.` → Chilli Paneer (Special), spice 5 → 3, ₹228.
  5. `Show my checkout preview.` → one portion, ₹228, 25 minutes; zero orders.
  6. `Yes.` → one saved D2297 ×1 order and an empty basket. Reproduce with `npm run test:journey -- judges` ([turn log](M4.md)).
- **Screen 2 — MCP Inspector** (`npx @modelcontextprotocol/inspector`):
  - Transport: `Streamable HTTP`, URL: `<BACKEND_URL>/mcp`, Header: `Authorization: Bearer <token>`.
  - Show **exactly 8 tools**: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
  - Use a separate Bengaluru vegetarian token excluding peanut, as in the README. Run `add_to_cart` with `{"dishId":"D2103","quantity":1}` to show `ALLERGEN_CONFLICT`. Alternatively run `npx tsx apps/server/src/eval/verify-live.ts --api http://localhost:4000` to demonstrate discovery, stale rejection, one order and tracking in the SDK client.

### 12:00–15:00 · Deep-Dive Question 1: Why the Confirmation ID Lives in Code
- **Open:** `src/commerce/checkout-service.ts` and `db/migrations/004_create_checkout_and_orders.sql`.
- **Explain:**
  - "If confirmation were just a prompt instruction, a prompt injection—like `R041`, `R096`, and `R111` claiming orders are 'pre-approved'—or a confused LLM could place an order immediately."
  - "In our code, `preview_order` writes an opaque `cf_...` row to `order_confirmations` bound to `(user_id, cart_revision)` with a 5-minute TTL. `place_order` locks that row with `SELECT ... FOR UPDATE`, checks ownership, expiry, exact cart revision, live restaurant status, live prices, and diet/allergens, then creates the order, snapshots prices, consumes the confirmation, and clears the cart in one transaction. `UNIQUE(confirmation_id)` prevents double orders even under simultaneous `Promise.all` requests, and retrying a consumed ID safely returns `idempotentReplay: true`."
  - "Strictly above `₹2,000` (`200000` paise), `high_value_approval_step` forces two distinct server-side calls (`0 → 1` commits without creating an order, even if `confirmHighValue: true` is sent prematurely). Exactly `₹2,000.00` uses the ordinary single-step flow."

### 15:00–17:30 · Deep-Dive Question 2: How Genie Distinguishes Clarification from Checkout Approval
- **Open:** `src/agent/genie-agent.ts` (`handleMessage`) and `src/agent/session.ts`.
- **Explain:**
  - "Session state tracks `pendingClarification` and `pendingCheckout` separately in code—never just in chat text."
  - "At the start of every turn we capture `answeringClarification = session.pendingClarification !== null`. `place_order` is blocked in code unless **all three** hold: `!answeringClarification`, `isExplicitAffirmative(message)`, and `session.pendingCheckout !== null`."
  - "One matching paneer line can be swapped. Two matching lines need one question. A yes to that question cannot identify a dish. A yes to a longer ETA runs a new search. Even a checkout yes first checks `view_cart` for panel edits. An explicit retry after a timeout reuses the same ID."

### 17:30–19:30 · Deep-Dive Question 3: One Genuine Eval Failure & What We Changed
- **Open:** [Gemini diagnostic](../evals/results/m6-diagnostic.json) and [official run](../evals/results/m6-official.json), search for `"intentId": 13`.
- Show the actual request “a dessert under 150”. The initial reply offered Dabeli and Bhel Puri. Price and diet were fine, but the restaurant category was wrong. Gemini's search included Street Food; the agent displayed the first three results.
- Show the explicit dessert → `Desserts` normalization before MCP search, the omitted-cuisine regression in `genie-agent.test.ts`, and the rerun options. Point out that the scorer now checks every displayed option, not just one.
- Show #5 as a remaining gap: Pune has no matching paneer biryani. The separate ₹2,040 Mumbai browser journey proves the approval guard but cannot earn credit for #5.

### 19:30–20:00 · Wrap-Up & Restart-Safe Tracking
- Show `src/commerce/order-lifecycle.ts`: no `setTimeout` timers; stage derives from `orders.created_at` (`0s / 30s / 60s / 120s / 180s`), persisted into `order_events`; cancellation allowed only in `PLACED`/`ACCEPTED`; cancelled orders stay `CANCELLED` forever.

## Submission Fields Checklist
- [Public repo](https://github.com/Vaidehispyy/twiggy-genie): verify the published revision and compare the creation time with the organizer's unlock time.
- [Submission status and deployment steps](../README.md): supply real web and API origins and rerun Chrome and SDK against them. Until then, label the demo local.
