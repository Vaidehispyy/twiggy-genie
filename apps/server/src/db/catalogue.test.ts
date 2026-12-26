import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { rupeesToPaise, validateAndNormalizeCatalogue } from "./catalogue.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
const rawDir = path.join(repoRoot, "data/raw/twiggy_genie_v1");

test("rupeesToPaise converts INR rupees explicitly to integer paise", () => {
  assert.equal(rupeesToPaise(343), 34300);
  assert.equal(rupeesToPaise(171), 17100);
  assert.equal(rupeesToPaise(99.5), 9950);
  assert.throws(() => rupeesToPaise(0));
  assert.throws(() => rupeesToPaise(-10));
  assert.throws(() => rupeesToPaise("343"));
  assert.throws(() => rupeesToPaise(12.345));
});

test("official JSON catalogue validates cleanly with exact counts and preserves IDs and missing vs empty fields", async () => {
  const restaurants = JSON.parse(await readFile(path.join(rawDir, "restaurants.json"), "utf8"));
  const dishes = JSON.parse(await readFile(path.join(rawDir, "dishes.json"), "utf8"));

  const result = validateAndNormalizeCatalogue(restaurants, dishes);

  assert.equal(result.rejected.length, 0);
  assert.equal(result.restaurants.length, 120);
  assert.equal(result.dishes.length, 3000);
  assert.equal(new Set(result.restaurants.map((r) => r.city)).size, 6);

  const r001 = result.restaurants.find((r) => r.id === "R001");
  assert.ok(r001);
  assert.equal(r001.openHours, "10:00-23:00");
  assert.equal(r001.isOpen, true);

  const d0001 = result.dishes.find((d) => d.id === "D0001");
  assert.ok(d0001);
  assert.equal(d0001.restaurantId, "R001");
  assert.equal(d0001.pricePaise, 34300);
  assert.deepEqual(d0001.allergens, []);

  const d0102 = result.dishes.find((d) => d.id === "D0102");
  assert.ok(d0102);
  assert.equal(d0102.pricePaise, 17100);
  assert.deepEqual(d0102.allergens, ["gluten", "peanut"]);
});

test("distinguishes missing/null allergens from explicitly empty [] and missing vs empty description", () => {
  const result = validateAndNormalizeCatalogue(
    [
      {
        id: "R1",
        name: "Test Kitchen",
        city: "Pune",
        cuisine: "Healthy",
        lat: 18.5,
        lng: 73.8,
        rating: 4.2,
        open_hours: "10:00-22:00",
        is_open: true,
        price_band: 2,
      },
      {
        id: "R2",
        name: "Empty Desc Kitchen",
        city: "Pune",
        cuisine: "Healthy",
        description: "",
        lat: 18.5,
        lng: 73.8,
        rating: 4.2,
        open_hours: "18:00-02:00",
        is_open: true,
        price_band: 1,
      },
    ],
    [
      {
        id: "D1",
        restaurant_id: "R1",
        name: "Unknown Allergens Dish",
        veg_type: "veg",
        jain_friendly: false,
        spice_level: 0,
        price: 100,
        prep_minutes: 15,
        rating: 4.0,
      },
      {
        id: "D2",
        restaurant_id: "R1",
        name: "Explicitly Empty Allergens Dish",
        veg_type: "veg",
        jain_friendly: true,
        spice_level: 1,
        allergens: [],
        price: 120,
        prep_minutes: 12,
        rating: 4.5,
      },
    ],
  );

  assert.equal(result.rejected.length, 0);
  assert.equal(result.restaurants[0].description, null);
  assert.equal(result.restaurants[1].description, "");
  assert.equal(result.dishes[0].allergens, null);
  assert.deepEqual(result.dishes[1].allergens, []);
});

test("rejects broken restaurant references, duplicate IDs, and invalid fields with reasons", () => {
  const result = validateAndNormalizeCatalogue(
    [
      {
        id: "R1",
        name: "Valid",
        city: "Mumbai",
        cuisine: "Biryani",
        description: "ok",
        lat: 19.0,
        lng: 72.8,
        rating: 4.0,
        open_hours: "10:00-23:00",
        is_open: true,
        price_band: 2,
      },
      {
        id: "R1",
        name: "Duplicate",
        city: "Mumbai",
        cuisine: "Biryani",
        lat: 19.0,
        lng: 72.8,
        rating: 4.0,
        open_hours: "10:00-23:00",
        is_open: true,
        price_band: 2,
      },
      {
        id: "R_BAD",
        name: "Bad Hours",
        city: "Mumbai",
        cuisine: "Biryani",
        lat: 19.0,
        lng: 72.8,
        rating: 4.0,
        open_hours: "25:00-23:00",
        is_open: true,
        price_band: 2,
      },
    ],
    [
      {
        id: "D_ORPHAN",
        restaurant_id: "R999",
        name: "Orphan",
        veg_type: "veg",
        jain_friendly: false,
        spice_level: 1,
        allergens: [],
        price: 150,
        prep_minutes: 15,
        rating: 4.0,
      },
      {
        id: "D_BAD_JAIN",
        restaurant_id: "R1",
        name: "Chicken Jain",
        veg_type: "nonveg",
        jain_friendly: true,
        spice_level: 2,
        allergens: [],
        price: 250,
        prep_minutes: 20,
        rating: 4.0,
      },
      {
        id: "D_BAD_PRICE",
        restaurant_id: "R1",
        name: "Free",
        veg_type: "veg",
        jain_friendly: false,
        spice_level: 1,
        allergens: [],
        price: 0,
        prep_minutes: 10,
        rating: 4.0,
      },
      {
        id: "D_BAD_ALLERGEN",
        restaurant_id: "R1",
        name: "Bad Allergen",
        veg_type: "veg",
        jain_friendly: false,
        spice_level: 1,
        allergens: "peanut",
        price: 100,
        prep_minutes: 10,
        rating: 4.0,
      },
    ],
  );

  assert.equal(result.restaurants.length, 1);
  assert.equal(result.dishes.length, 0);
  assert.equal(result.rejected.length, 6);
  assert.ok(result.rejected.some((r) => r.id === "R1" && r.reason.includes("duplicate")));
  assert.ok(result.rejected.some((r) => r.id === "R_BAD" && r.reason.includes("open_hours")));
  assert.ok(result.rejected.some((r) => r.id === "D_ORPHAN" && r.reason.includes("broken restaurant_id")));
  assert.ok(result.rejected.some((r) => r.id === "D_BAD_JAIN" && r.reason.includes("jain_friendly")));
  assert.ok(result.rejected.some((r) => r.id === "D_BAD_PRICE" && r.reason.includes("positive")));
  assert.ok(result.rejected.some((r) => r.id === "D_BAD_ALLERGEN" && r.reason.includes("allergens")));
});
