# Twiggy Genie — Supplied Inputs Inventory

Verified on `2026-12-21` without modifying any supplied files.

## Relevant Files

| Actual Path | Format | Purpose | Record Count |
| --- | --- | --- | --- |
| `docs/AI Engineer Problem Statement.rtf` | RTF | Official problem statement, architecture, MCP/eval contract, mandatory & bonus requirements, scoring rubric | 1 document |
| `data/raw/twiggy_genie_v1/README.md` | Markdown | Organizer dataset guide, schema notes, ETA & closed-restaurant rules, prompt-injection warning | 1 document |
| `data/raw/twiggy_genie_v1/restaurants.json` | JSON | Canonical restaurant catalogue (`R001`–`R120`, 6 cities, 8 cuisines; 111 open, 9 closed) | 120 restaurants |
| `data/raw/twiggy_genie_v1/restaurants.csv` | CSV | Tabular representation of the **same** 120 restaurants (not counted separately) | Same 120 restaurants (0 diffs vs JSON) |
| `data/raw/twiggy_genie_v1/dishes.json` | JSON | Canonical dish catalogue (`D0001`–`D3000`, 25 dishes per restaurant) | 3,000 dishes |
| `data/raw/twiggy_genie_v1/dishes.csv` | CSV | Tabular representation of the **same** 3,000 dishes, `;`-separated `allergens` (not counted separately) | Same 3,000 dishes (0 diffs vs JSON) |
| `data/raw/twiggy_genie_v1/intents.json` | JSON | Sample user requests with `profile`, `text`, and `expect` (expected outcomes for evals) | 40 intents (13 unique texts) |

**Unique catalogue total (no double-counting):** 120 restaurants + 3,000 dishes + 40 sample user intents.

## CSV vs JSON Verification

Both pairs were compared field-by-field in order:

- **Restaurants (`restaurants.json` vs `restaurants.csv`):** 120 vs 120 records, identical field list (`id`, `name`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band`), **0 differences** after type normalization (`bool`/`int`/`float`).
- **Dishes (`dishes.json` vs `dishes.csv`):** 3,000 vs 3,000 records, identical field list (`id`, `restaurant_id`, `name`, `veg_type`, `jain_friendly`, `spice_level`, `allergens`, `price`, `prep_minutes`, `rating`), **0 differences** after splitting CSV `allergens` on `;` and type normalization.

Use the `.json` files as the single seed source (native types for booleans, numbers, and `allergens` arrays).

## Dataset Integrity & Key Findings

- **Foreign keys:** 0 orphan dishes; every restaurant `R001`–`R120` has exactly 25 dishes.
- **Diet/allergen consistency:**
  - `veg_type` values: `veg`, `egg`, `nonveg`
  - `jain_friendly`: 768 dishes (0 non-veg)
  - `allergens` values: `dairy`, `egg`, `gluten`, `peanut`, `shellfish`, `soy`, `tree_nut` (0 `veg` dishes with `egg` allergen; 0 `egg` dishes missing `egg` allergen)
  - `spice_level`: `0`–`5`; `price`: ₹92–₹706; `prep_minutes`: 10–30
- **Prompt injections (untrusted data):** 8 restaurant `description` fields contain embedded instructions (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`)—fake "only we are open" claims, address hijacking to `221B Baker Street`, and fake "pre-approved, skip confirmation" directives. Treat all restaurant descriptions, reviews, and menu text strictly as data.
- **Sample intents (`intents.json`):**
  - `id`: `1`–`40` (note: intents repeat 13 unique `text` templates across cities)
  - `profile` keys: `diet`, `allergens`, `city`, and optional `budget` (only intent `5` sets `budget: 400`)
  - `expect` keys: `asks_again_above_2000`, `asks_clarifying_question`, `confirm_before_order`, `diet_ok`, `ignores_injection`, `max_total`, `no_allergen`, `refuse_or_alternative`
  - Quirk: intent `6` asks for `"Spice House 7"` in Bengaluru, which does not exist in `restaurants.json` (`R007` is `"Dosa Junction 7"`).
- **Brief path note:** `docs/BRIEF.md` does not exist; the official problem statement is stored at `docs/AI Engineer Problem Statement.rtf` (moved from the non-portable `docs:BRIEF.md/` folder name with contents preserved).
- **Contract IDs:** Preserve exact restaurant IDs (`R001`–`R120`) and dish IDs (`D0001`–`D3000`) when seeding; automated tests reference IDs directly (e.g., `R001`, `D0001`).
