# Twiggy Genie

Order food safely from any AI assistant over **MCP**, or through **Genie**, Twiggy's own streaming web agent—built as a compact TypeScript monorepo (`npm` workspaces) for **AccioJob India AI Open Round 2 (AI Engineer · Build)**.

> **Live Deployment Links (fill in after publishing):**
> - Frontend (Vercel): `<PENDING_VERCEL_URL>`
> - Backend API: `<PENDING_BACKEND_URL>`
> - Remote MCP endpoint: `<PENDING_BACKEND_URL>/mcp`
> - Eval token endpoint: `POST <PENDING_BACKEND_URL>/api/eval/token`
> - GitHub repository: `<PENDING_PUBLIC_GITHUB_URL>`

See [ARCHITECTURE.md](ARCHITECTURE.md) for system design and security boundaries, and [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) for the 20-minute presenter guide.

---

## Tech Stack & Structure

- **`apps/web`** — Next.js `15.5` (App Router, TypeScript), local port **`3001`**
- **`apps/server`** — Express `5` (ESM TypeScript), local port **`4000`**
- **Database** — PostgreSQL (`pg`) with one migration tool: **`node-pg-migrate`** v8 (`db/migrations/001`–`005`)
- **MCP** — Official **`@modelcontextprotocol/sdk`** v1.32.3, stateless Streamable HTTP at **`/mcp`**
- **Agent** — Official **`@google/genai`** v3.12.0 (configurable Gemini model + real MCP client)

---

## Environment Variables

If **`.env` at the repo root** is missing, copy [`.env.example`](.env.example) there. Otherwise, edit the existing file in place. Restart the server after saving so it reads the updated settings. Never commit real secrets, tokens, or `data/raw/`.

| Variable | Side | Required | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Server | Yes | PostgreSQL connection string (Docker Compose, Neon, Supabase, or local Postgres) |
| `PORT` | Server | Optional (`4000`) | HTTP port for Express (`process.env.PORT` injected by Render/Railway) |
| `WEB_ORIGIN` | Server | Yes (prod) | Allowed CORS origin(s), comma-separated; trailing slashes ignored (e.g. `https://twiggy-genie.vercel.app`) |
| `GEMINI_API_KEY` | Server | Yes (Genie chat) | Server-side Gemini API key (**never** prefix with `NEXT_PUBLIC_`) |
| `GEMINI_MODEL` | Server | Optional (`gemini-2.5-flash`) | Configurable Gemini model ID |
| `MCP_SERVER_URL` | Server | Optional | URL Genie connects to for MCP (`http://127.0.0.1:4000/mcp` default locally; set `https://<backend>/mcp` in prod) |
| `NEXT_PUBLIC_API_URL` | Web | Yes | Public backend base URL (e.g. `http://localhost:4000` locally or `https://<backend>` on Vercel) |

---

## Local Setup, Migrations & Seeding

```bash
cp -n .env.example .env       # Keep an existing .env; add missing DATABASE_URL and GEMINI_API_KEY locally
npm install

# Optional: start local PostgreSQL if Docker Desktop is installed
npm run db:up

# Run all 5 SQL migrations and seed canonical JSON (idempotent upsert)
npm run db:migrate
npm run db:seed
npm run db:seed               # Verify idempotency: counts must remain identical

# Start frontend (3001) + backend (4000)
npm run dev
```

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

Because deployment requires your accounts and approval, nothing has been published externally yet.

1. **PostgreSQL (Neon or Supabase):**
   - Create a Postgres database and copy the connection string (`DATABASE_URL`, with `sslmode=require`).
   - Run migrations & seed **from your Mac** against that hosted `DATABASE_URL` (so `data/raw/` never needs to be committed to Git):
     ```bash
     DATABASE_URL="<hosted-url>" npm run db:migrate
     DATABASE_URL="<hosted-url>" npm run db:seed
     ```
2. **Backend (`apps/server` on Render, Railway, or Fly.io):**
   - Connect your **public** GitHub repo.
   - Use a Node web service (supports Streamable HTTP POST responses without serverless timeout issues):
     - Build command: `npm install && npm run build -w apps/server`
     - Start command: `npm run start -w apps/server`
     - Health check path: `/health`
   - Set server env vars: `DATABASE_URL`, `WEB_ORIGIN` (your Vercel URL), `GEMINI_API_KEY`, `GEMINI_MODEL=gemini-2.5-flash`, `MCP_SERVER_URL=https://<your-backend-domain>/mcp`.
3. **Frontend (`apps/web` on Vercel):**
   - Import the same GitHub repo in Vercel.
   - Set **Root Directory** to `apps/web` (Next.js auto-detected).
   - Set env var: `NEXT_PUBLIC_API_URL=https://<your-backend-domain>`.
   - Deploy, then confirm `WEB_ORIGIN` on the backend matches the live Vercel origin (no secret needed).
4. **Live Evaluator Smoke Check (run after deploying):**
   ```bash
   npx tsx apps/server/src/eval/verify-live.ts --api https://<your-backend-domain>
   ```
   Verifies `/health` (DB connected), `POST /api/eval/token`, real MCP client connection to `/mcp`, exact 8 tools, `search_restaurants`, allergen rejection (`D2103`), stale-preview rejection (`NEW_PREVIEW_REQUIRED`), `place_order`, and `track_order` — without printing tokens.

---

## Eval Token Request (Required Contract)

Supported diets: `veg`, `jain`, `eggetarian`, `nonveg`.  
Supported cities: `Bengaluru`, `Chennai`, `Delhi`, `Hyderabad`, `Mumbai`, `Pune`.  
Every valid call creates a **fresh isolated user** (`is_eval = true`), even for identical JSON profiles. `budget` is in **rupees** and converted internally to integer **paise**.

```bash
curl -sS -X POST http://localhost:4000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":600}'
```

Response shape (token redacted — never commit or log real tokens):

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
  3. URL: `http://localhost:4000/mcp` (or `https://<your-backend-domain>/mcp`)
  4. Header: `Authorization: Bearer <YOUR_REDACTED_TOKEN>` → **Connect**
  5. First tool: click **`search_restaurants`** with `{"maxPriceRupees":300,"minSpiceLevel":3,"maxEtaMinutes":30}` → expect `R085` (`Sweet Corner 85`), dish `D2114` (`₹272`, `veg`, `allergens: []`, spice `4`, ETA `19 min`).

### Tool Contracts (exact 8 required tools)

| Tool | Required Args | Optional Args & Units | Returns |
| --- | --- | --- | --- |
| `search_restaurants` | *(none)* | `city`, `cuisine`, `minRating` (0–5), `maxPriceRupees` (INR), `diet`, `excludeAllergens`, `minSpiceLevel`/`maxSpiceLevel` (0–5), `maxEtaMinutes` (min), `lat`, `lng` | Matching open restaurants + conjunctive `matchingDishes` (`locationSource`, prices, ETA) |
| `get_menu` | `restaurantId` | `lat`, `lng` | Restaurant info + full dish list with structured `allowedForProfile` / `blockedReason` |
| `add_to_cart` | `dishId` | `quantity` (default `1`), `action` (`add` \| `set_quantity` \| `remove` \| `replace`), `replaceWithDishId`, `requestBudgetRupees` (INR or `null`) | Full authoritative `cart` (`revision`, live DB prices, totals) |
| `view_cart` | *(none)* | *(none)* | Full authoritative `cart` |
| `preview_order` | *(none)* | `lat`, `lng` | Frozen `preview` with opaque `confirmationId` (5-min TTL), ETA, `requiresHighValueApproval` |
| `place_order` | `confirmationId` | `confirmHighValue` (2nd distinct call when total `> ₹2,000`) | Saved `order` snapshot + `idempotentReplay` flag |
| `track_order` | `orderId` | *(none)* | Restart-safe `tracking` (`status`, `canCancel`, `timeline`) for owner only |
| `cancel_order` | `orderId` | *(none)* | Cancelled `order` (`PLACED`/`ACCEPTED` only) + `alreadyCancelled` |

---

## Core Business Rules

- **ETA:** Haversine distance (`R = 6371 km`) at `20 km/h` (`3 min/km`), rounded **up** (`Math.ceil`) + `prepMinutes`. Uses caller `lat`/`lng` when supplied, otherwise deterministic per-city mean centroid.
- **Opening hours:** `is_open = false` always closes a restaurant. When a clock `now` is passed, `open_hours` is evaluated in IST (`UTC+05:30`), supporting overnight ranges (`18:00-02:00`).
- **Cart:** Single-restaurant cart (`409 DIFFERENT_RESTAURANT` otherwise). Explicit `requestBudgetRupees` persists across quantity edits until revised (`PATCH /api/cart/budget` or `add_to_cart` with `requestBudgetRupees`). Profile `defaultBudgetRupees` is a soft warning so large orders still reach high-value re-confirmation.
- **High-value approval:** Exactly `₹2,000.00` uses ordinary single-step approval. Strictly above `₹2,000.00` (`> 200000` paise) requires **two distinct `place_order` calls** (step `0 → 1` commits without creating an order; step `1` with `confirmHighValue: true` places it).
- **Order lifecycle (restart-safe, derived from `orders.created_at`):** `PLACED` (`0–29s`) → `ACCEPTED` (`30–59s`) → `PREPARING` (`60–119s`) → `OUT_FOR_DELIVERY` (`120–179s`) → `DELIVERED` (`≥180s`). Cancellable only in `PLACED` or `ACCEPTED`; cancelled orders stay `CANCELLED` permanently.

---

## M1–M6 Requirement Comparison

| Req | Status | Local Verification | Live Verification |
| --- | --- | --- | --- |
| **M1** Auth & profile | Implemented | `npm test` (signup, login, logout, profile edit, `PATCH` user isolation, fresh eval token users) | Pending `DATABASE_URL` + hosting |
| **M2** Commerce API | Implemented | `npm test` (conjunctive search, ETA/price boundaries, closed `R013`, IST overnight clock, restart-safe lifecycle) | Pending `DATABASE_URL` + hosting |
| **M3** MCP server (`/mcp`) | Implemented | `npm test` (`@modelcontextprotocol/sdk` `StreamableHTTPClientTransport` smoke test, exact 8 tools, stale confirmation rejection) | Pending `verify-live.ts` against live URL |
| **M4** Genie agent | Implemented | `npm test` (normal purchase, ambiguous edit, clarification + `"yes"` block, cart-edit invalidation, timeout recovery) | Pending `GEMINI_API_KEY` + live URL |
| **M5** Guardrails in code | Implemented | `npm test` (`ALLERGEN_CONFLICT`, `NULL` fail closed, `DIET_VIOLATION`, `> ₹2,000` 2-step, injection immunity) | Pending `verify-live.ts` against live URL |
| **M6** Evals (≥25 official intents) | Implemented | `npm run eval -- --planner harness --limit 28` (`27/28` before → `28/28` after Intent `#5` fix) | Pending `GEMINI_API_KEY` live run |

---

## Evaluations (`npm run eval`)

```bash
# Real Gemini eval (requires GEMINI_API_KEY in .env):
npm run eval -- --limit 28 --output evals/results/gemini-28.json

# Deterministic non-LLM harness check (no API key required):
npm run eval -- --planner harness --limit 28 --output evals/results/official-28-after.json
```

| Metric | Strict Before (`official-28-strict-before.json`) | After Fix (`official-28-after.json`) |
| --- | --- | --- |
| Planner / Model | `deterministic-harness (NOT Gemini)` | `deterministic-harness (NOT Gemini)` |
| Storage | `in-memory-validated-official-json` | `in-memory-validated-official-json` |
| Task success | **`27/28`** | **`28/28`** |
| Constraint violations | `0` | `0` |
| Avg tool calls / latency | `1.93` / `33 ms` | `2.11` / `32 ms` |
| Tokens / Free-tier / Est. cost | Unavailable (no LLM API call) | Unavailable (no LLM API call) |

**Real eval failure caught & fixed:** Intent `#5` (`Pune`, `"order 10 paneer biryanis for the office"`) had `0` Biryani restaurants in Pune, causing a silent false pass at `₹0`. Tightening `asks_again_above_2000` exposed **`27/28`**; broadening once without cuisine fixed it to **`28/28`**, where Intent `#5` genuinely triggered `HIGH_VALUE_CONFIRMATION_REQUIRED` at `₹2,720` (`ordersAfterFirstYesHighValue: 0`) before succeeding on the second `"yes"`.

*(Real Gemini runs capture `usageMetadata` tokens, `$0.00` free-tier charge when on free tier, and estimated equivalent paid cost at `$0.30/1M` input and `$2.50/1M` output for `gemini-2.5-flash`.)*

---

## Local Verification Commands

```bash
npm run typecheck   # Type-check apps/server and apps/web
npm run build       # Build apps/server (tsc) and apps/web (next build)
npm test            # 29 unit + HTTP + real MCP client + GenieAgent tests
```

## Known Limitations

- **Live DB / Gemini / Hosting not yet executed in this environment:** `.env` (`DATABASE_URL`, `GEMINI_API_KEY`), Docker, and PostgreSQL are not configured on this Mac yet, so live Postgres migrations/seeding, live Gemini LLM eval metrics, and public URL checks await your credentials and deployed URLs.
- **Session state is in memory:** `GenieAgent`'s conversational `InMemorySessionStore` resets on server restart (carts, orders, confirmations, tokens, and order events are all persisted in PostgreSQL).
- **Single-city fallback centroids:** Eval tokens supply `city` without coordinates, so ETAs use each city's mean dataset centroid rather than a street address.
- **Zero hidden fees/taxes:** `total_paise` equals `subtotal_paise` in v1.
- **No bonus features claimed:** Voice, Hinglish, group orders, and weather-aware suggestions are intentionally out of scope to keep the core submission small and reliable.
