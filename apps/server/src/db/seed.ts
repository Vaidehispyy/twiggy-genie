import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { config } from "../config.js";
import { validateAndNormalizeCatalogue } from "./catalogue.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
const defaultCatalogueDir = path.join(repoRoot, "data/raw/twiggy_genie_v1");

const EXPECTED_RESTAURANTS = 120;
const EXPECTED_DISHES = 3000;

async function readJsonFile(filePath: string): Promise<unknown> {
  const contents = await readFile(filePath, "utf8");
  return JSON.parse(contents);
}

async function main() {
  if (!config.databaseUrl) {
    console.error("ERROR: DATABASE_URL is not set. Add it to repo-root .env before running db:seed.");
    process.exit(1);
  }

  const catalogueDir = process.env.CATALOGUE_DIR?.trim() || defaultCatalogueDir;
  const restaurantsPath = path.join(catalogueDir, "restaurants.json");
  const dishesPath = path.join(catalogueDir, "dishes.json");

  console.log(`Reading canonical JSON catalogue from ${catalogueDir}`);
  const [rawRestaurants, rawDishes] = await Promise.all([
    readJsonFile(restaurantsPath),
    readJsonFile(dishesPath),
  ]);

  const { restaurants, dishes, rejected } = validateAndNormalizeCatalogue(rawRestaurants, rawDishes);

  if (rejected.length > 0) {
    console.warn(`Rejected ${rejected.length} record(s) during validation:`);
    for (const item of rejected) {
      console.warn(`  - [${item.entity}] index=${item.index} id=${item.id ?? "null"}: ${item.reason}`);
    }
  } else {
    console.log("Validation passed: 0 rejected records.");
  }

  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();

  try {
    await client.query("BEGIN");

    for (const r of restaurants) {
      await client.query(
        `
        INSERT INTO restaurants (
          id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          city = EXCLUDED.city,
          cuisine = EXCLUDED.cuisine,
          description = EXCLUDED.description,
          lat = EXCLUDED.lat,
          lng = EXCLUDED.lng,
          rating = EXCLUDED.rating,
          open_hours = EXCLUDED.open_hours,
          is_open = EXCLUDED.is_open,
          price_band = EXCLUDED.price_band,
          updated_at = NOW()
        `,
        [
          r.id,
          r.name,
          r.city,
          r.cuisine,
          r.description,
          r.lat,
          r.lng,
          r.rating,
          r.openHours,
          r.isOpen,
          r.priceBand,
        ],
      );
    }

    for (const d of dishes) {
      await client.query(
        `
        INSERT INTO dishes (
          id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price_paise, prep_minutes, rating, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
        ON CONFLICT (id) DO UPDATE SET
          restaurant_id = EXCLUDED.restaurant_id,
          name = EXCLUDED.name,
          veg_type = EXCLUDED.veg_type,
          jain_friendly = EXCLUDED.jain_friendly,
          spice_level = EXCLUDED.spice_level,
          allergens = EXCLUDED.allergens,
          price_paise = EXCLUDED.price_paise,
          prep_minutes = EXCLUDED.prep_minutes,
          rating = EXCLUDED.rating,
          updated_at = NOW()
        `,
        [
          d.id,
          d.restaurantId,
          d.name,
          d.vegType,
          d.jainFriendly,
          d.spiceLevel,
          d.allergens,
          d.pricePaise,
          d.prepMinutes,
          d.rating,
        ],
      );
    }

    await client.query("COMMIT");

    const countsResult = await client.query<{
      restaurant_count: string;
      dish_count: string;
      city_count: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM restaurants) AS restaurant_count,
        (SELECT COUNT(*) FROM dishes) AS dish_count,
        (SELECT COUNT(DISTINCT city) FROM restaurants) AS city_count
    `);
    const counts = countsResult.rows[0];
    const restaurantCount = Number(counts.restaurant_count);
    const dishCount = Number(counts.dish_count);
    const cityCount = Number(counts.city_count);

    const sampleResult = await client.query(`
      SELECT
        r.id AS restaurant_id,
        r.name AS restaurant_name,
        r.city,
        r.cuisine,
        r.open_hours,
        r.is_open,
        d.id AS dish_id,
        d.name AS dish_name,
        d.veg_type,
        d.jain_friendly,
        d.spice_level,
        d.allergens,
        d.price_paise,
        d.prep_minutes,
        d.rating
      FROM restaurants r
      JOIN dishes d ON d.restaurant_id = r.id
      WHERE d.id = 'D0001'
      LIMIT 1
    `);

    console.log("Seed completed.");
    console.log(
      `Counts: restaurants=${restaurantCount} (expected ${EXPECTED_RESTAURANTS}), dishes=${dishCount} (expected ${EXPECTED_DISHES}), distinct_cities=${cityCount}`,
    );
    console.log("Sample joined record:", JSON.stringify(sampleResult.rows[0] ?? null, null, 2));

    if (restaurantCount !== EXPECTED_RESTAURANTS || dishCount !== EXPECTED_DISHES) {
      console.warn(
        "WARNING: Database counts differ from expected organizer totals (120 restaurants, 3,000 dishes).",
      );
    }
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    const message = err instanceof Error ? err.message : "unknown database error";
    console.error(`ERROR: Seed failed and was rolled back: ${message}`);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("ERROR:", err instanceof Error ? err.message : err);
  process.exit(1);
});
