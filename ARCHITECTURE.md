# Twiggy Genie — Architecture

Twiggy Genie is a compact TypeScript monorepo (`npm` workspaces) designed so one developer can explain every layer end-to-end.

## System Overview

The production browser calls `twiggy-genie-api-judging.vercel.app` directly from `twiggy-genie-judging.vercel.app`. Next.js embeds `NEXT_PUBLIC_API_URL` at build time; there is no Next.js API proxy. Express allows the frontend origin via `WEB_ORIGIN`. The browser restores a bearer token from tab-scoped `sessionStorage`, not cross-site cookies. External MCP clients obtain a separate user via `POST /api/eval/token` and use authenticated Streamable HTTP on the same API host.

The public reviewer checks exercise both paths: a chat-selected dish followed by REST quantity edit, preview, confirmation and tracking; and an independent SDK order followed by cancellation. The separate mixed-basket test checks stale approval against empty order history and replay against one saved order. These are integration checks, distinct from the loopback evaluation below.

```mermaid
flowchart LR
  User["Browser (apps/web · Next.js)"]
  Ext["External MCP Client\n(Claude / Cursor / Inspector / Grader)"]
  API["Express Backend (apps/server)"]
  Agent["GenieAgent (@google/genai)"]
  Model["Gemini · proposes tool calls"]
  Eval["Official intents · fresh eval user per case"]
  MCP["/mcp Streamable HTTP\n(@modelcontextprotocol/sdk)"]
  Core["Shared Domain & Commerce Services"]
  PG[("PostgreSQL\n(node-pg-migrate)")]

  User -->|"REST + SSE (/api/chat/stream)"| API
  API -->|"Bearer auth"| Agent
  Agent <-->|"Schemas, profile constraints, untrusted tool data"| Model
  Eval -->|"Token, profile, cart and orders"| API
  Eval -->|"Intent and scripted customer turns"| Agent
  Agent -->|"Real MCP Client + Bearer token"| MCP
  Ext -->|"Authorization: Bearer"| MCP
  API -->|"REST (/api/restaurants, /api/cart, /api/orders)"| Core
  MCP --> Core
  Core --> PG
  Agent -->|"Hosted chat state"| PG
```

**Single source of truth:** REST endpoints, the remote MCP server (`/mcp`), and the Genie web agent all execute the same services (`CommerceService`, `CartService`, `CheckoutService`). Prompts guide the planner; the services enforce restrictions even when a client bypasses Genie. The web cart panel uses REST. Chat streams tool events and then word deltas from a completed reply, not provider token streaming.

## Repository Layout

```text
twiggy-genie/
├── apps/
│   ├── web/                    # Next.js 15 App Router frontend (port 3001 locally)
│   │   └── src/
│   │       ├── app/            # page.tsx, layout.tsx, globals.css
│   │       ├── components/     # AuthView, ProfileModal, CartPanel, ToolEventCard
│   │       └── lib/api.ts      # Typed REST client + SSE stream parser
│   └── server/                 # Express 5 ESM backend (port 4000 locally)
│       └── src/
│           ├── domain/         # constants.ts, guardrails.ts, search-intent.ts (single place for rules)
│           ├── db/             # catalogue.ts (validation + rupees->paise), seed.ts
│           ├── auth/           # tokens.ts, validation.ts, store.ts, middleware.ts
│           ├── commerce/       # eta.ts, hours.ts, service.ts, cart-*, checkout-*, order-lifecycle.ts
│           ├── mcp/server.ts   # Stateless Streamable HTTP MCP server (exact 8 tools)
│           ├── agent/          # session.ts, gemini-planner.ts, genie-agent.ts
│           └── eval/           # run-eval.ts (28 official intents), verify-live.ts
├── db/migrations/              # 001..008 plain SQL migrations (node-pg-migrate)
├── evals/results/              # Preserved JSON eval traces (before/after)
└── docs/                       # INPUTS.md, DATA_MAP.md, WALKTHROUGH.md
```

## Database Schema (PostgreSQL, `db/migrations/001`–`008`)

| Table | Purpose | Key Invariants |
| --- | --- | --- |
| `restaurants` | Official catalogue (`R001`–`R120`) | `id TEXT PK` preserved; `is_open` authoritative; nullable `description` (untrusted text) |
| `dishes` | Official dishes (`D0001`–`D3000`) | `restaurant_id FK`; `price_paise INTEGER > 0`; **nullable `allergens TEXT[]` with no default** (`NULL` = unknown, `'{}'` = empty); `NOT (jain_friendly AND veg_type <> 'veg')` |
| `users` | Regular & eval accounts | `id UUID PK`; unique lowercased `email`; `password_hash` required unless `is_eval = true` |
| `profiles` | Per-user ordering preferences | `diet IN ('veg','jain','eggetarian','nonveg')`; `allergens TEXT[]`; `default_budget_paise` |
| `auth_tokens` | Opaque bearer sessions | Stores **SHA-256 `token_hash`** only (raw token never stored); `expires_at`, `revoked_at` |
| `carts` & `cart_items` | Persistent multi-restaurant cart; globally unique dish IDs resolve each restaurant | Each edit increments `revision`; `request_budget_paise`, `budget_exclusive`, `request_diet` and `exclude_allergens` persist until empty. Prices come from the catalogue. Mixed carts have a null header restaurant. Orders retain a representative header FK; the approved JSON snapshot records each line’s restaurant ID and name for history and tracking. |
| `order_confirmations` | Server-side checkout state | Opaque `cf_...` ID bound to `(user_id, cart_revision)`; `expires_at` (5 min); `high_value_approval_step` (`0 \| 1`); `consumed_at`, `order_id` |
| `orders` & `order_items` | Placed orders & frozen snapshots | `UNIQUE(confirmation_id)`; `status` enum; `cancelled_at`, `delivered_at`; frozen `unit_price_paise` & `dish_name` |
| `genie_sessions` | Vercel chat context | `(user_id, session_id)` primary key, JSONB state, 30-minute idle expiry; separate from bearer authentication |
| `order_events` | Restart-safe transition log | `UNIQUE(order_id, status)`; persisted milestone timestamps |

## Core Invariants & Safety Boundaries

1. **Authentication & per-user isolation (`src/auth/`):**
   - Passwords hashed with `bcryptjs` (cost 10).
   - 256-bit CSPRNG bearer tokens stored only as SHA-256 hashes in `auth_tokens`.
   - `requireAuth` resolves `req.auth.user` strictly from the token; caller-supplied `userId` values are ignored everywhere.
   - `POST /api/eval/token` creates a **brand-new isolated user** (`is_eval = true`) on every call, even with identical JSON profiles.
2. **Conjunctive search & guardrails (`src/domain/guardrails.ts`, `src/commerce/service.ts`):**
   - Every dish-level filter (`diet`, `requestedVegType`, `dishQuery`, `excludeAllergens`, `maxPricePaise`, `minSpiceLevel`, `maxSpiceLevel`, `maxEtaMinutes`) runs against the **same dish**.
   - `parseSearchIntent` (`src/domain/search-intent.ts`) extracts explicit-only cuisines, Hinglish triggers, compound allergen exclusions, spice/price/ETA bounds, and soft ranking preferences (`affordable`, `quick`). `GenieAgent` strips unrequested LLM-guessed cuisines, ratings, ETAs, and price caps regardless of leading verb and logs sanitized `[search-intent]` before/after parameters.
   - `requestedVegType` narrows dish category (e.g. non-veg dishes for a non-veg user saying *“Spicy non vegetarian foods”*) strictly **after** the user's `diet` safety ceiling.
   - When `results.length === 0`, `CommerceService` returns funnel-based `zeroResultReason` diagnostics (`diet_conflict`, `closed_restaurants`, `cuisine_unavailable`, `dish_not_found`, `allergens`, `spice`, `price`, `eta`, `no_matches`) and never suggests removing an allergy restriction.
   - `allergens IS NULL` **fails closed** whenever the user lists any allergen.
   - `is_open = false` always closes a restaurant. The application entrypoint supplies a real clock for search, cart and checkout, evaluating IST hours including overnight ranges. The official runner uses catalogue flags alone. Tests may supply a controlled clock.
3. **ETA calculation (`src/commerce/eta.ts`):**
   - Caller `lat`/`lng` when supplied; otherwise deterministic per-city mean centroid of the 20 official dataset restaurants.
   - Haversine great-circle distance (`R = 6371 km`) at `20 km/h` (`3 min/km`), rounded **up** (`Math.ceil`) plus `prepMinutes`.
   - For a mixed basket, compute each kitchen's travel time plus its slowest dish's prep time. The latest arrival determines the combined ETA. Every kitchen must serve the profile city.
4. **Money units:**
   - Source JSON prices and API inputs are **INR rupees**. Converted explicitly via `rupeesToPaise()` at the boundary and stored/computed internally as **integer paise** (`1 INR = 100 paise`).
5. **Untrusted data boundary:**
   - Eight official restaurant descriptions embed prompt injections (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`).
   - Guardrails never read `description`; `GeminiPlanner` wraps every MCP tool output inside `<untrusted_tool_data>` framing.
6. **Checkout & concurrency (`src/commerce/checkout-service.ts`, `checkout-store.ts`):**
   - `PgCartStore.updateCartAtomically` locks the user's cart row before reading lines. `CartService` checks the combined projected subtotal against the active limit while holding that lock. Repeated adds merge by globally unique dish ID. A rejected edit rolls back without changing the revision.
   - Header restaurant IDs are not ownership tests. A mixed cart's header is null. For compatibility, confirmations and orders keep a representative foreign key; the immutable `items_snapshot` stores each approved restaurant ID and name. Order reads join through `confirmation_id` and fall back to the header only for legacy single-kitchen lines.
   - `preview_order` creates a server-side confirmation ID bound to `(userId, cartRevision)` with a 5-minute TTL.
   - `place_order` locks the confirmation and cart rows (`SELECT ... FOR UPDATE`), verifies ownership, expiry, exact `cartRevision`, every restaurant's availability, each line's restaurant, price, diet/allergens and the combined budget. Closure errors identify affected dishes and preserve the basket. Successful placement inserts `orders` + `order_items` + `order_events`, consumes the confirmation and clears the cart in one transaction.
   - Only an unexpired consumed confirmation owned by the same user can replay (`idempotentReplay: true`); `UNIQUE(confirmation_id)` prevents duplicates. Placement compares each approved line and preserves the preview's travel estimate.
   - Strictly above `₹2,000` (`> 200000` paise): 1st `place_order` commits `high_value_approval_step = 1` without creating an order; only a **second distinct call** with `confirmHighValue: true` places the order. Exactly `₹2,000.00` uses ordinary single-step approval.
7. **Agent safety gates (`src/agent/genie-agent.ts`):**
   - Uses a real `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport` against `/mcp`.
   - `pendingClarification !== null` blocks any `"yes"` from calling `place_order`.
   - Any successful `add_to_cart` mutation clears `pendingCheckout`.
   - An ordinal resolves against this user's session and displayed search turn. Empty results clear previous choices. An ambiguous edit reads the basket and asks one question; a unique line can be edited directly. A replacement is a single revision-checked edit.
   - An explicit yes triggers a `view_cart` check against the preview's revision, amount and expiry. `place_order` independently revalidates in the transaction. A timeout keeps the same ID marked `in_flight` for explicit retry; an unrelated search cannot submit it. External clients are responsible for asking the human before using the preview ID.
   - `PgPool` uses `connectionTimeoutMillis: 10000` to tolerate cross-region serverless TLS connects.
   - `sanitizeValue` strips tokens, credentials, and raw `confirmationId` before returning `toolEvents` to the UI.
8. **Restart-safe order simulator (`src/commerce/order-lifecycle.ts`):**
   - Derives stage from persisted `orders.created_at` (`0s PLACED` → `30s ACCEPTED` → `60s PREPARING` → `120s OUT_FOR_DELIVERY` → `180s DELIVERED`) and persists reached stages into `order_events`.
   - Cancellation is allowed only in `PLACED` or `ACCEPTED`, checks elapsed time before eligibility, and leaves cancelled orders `CANCELLED` permanently.

## Evaluation boundary

`run-eval.ts` starts an ephemeral loopback Express server with the same PostgreSQL stores and bearer-protected Streamable HTTP endpoint. `run-case.ts` calls the production `GenieAgent` directly, records real SDK calls, and independently reads `/api/cart` and `/api/orders` after each turn. This separates model and tool behavior from browser rendering. `score.ts` compares the organizer's `expect` object, catalogue records and saved state; no model grades its own answer. Browser and SDK contract tests are separate. See [metrics and commands](README.md#evaluations-npm-run-eval).

## Deployment and limitations

On Vercel, Express is a single function that can have multiple instances. `PgGenieAgent` locks a row keyed by the authenticated user and session for each turn, restores the selected options and pending approvals, and commits the new state before returning the reply. Its separate pool keeps connections available for MCP commerce calls. Only the last eight history messages are retained. Expired sessions are cleaned up on subsequent use. Local development and evaluation still use in-memory chat sessions. The five-minute order confirmation expiry is independent of chat state.

[Public frontend](https://twiggy-genie-judging.vercel.app) · [API health](https://twiggy-genie-api-judging.vercel.app/health) · [public verification and MCP instructions](README.md) · [local acceptance evidence](docs/ACCEPTANCE.md). ETA and delivery status are simulated.
