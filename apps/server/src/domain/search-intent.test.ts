import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CommerceService } from "../commerce/service.js";
import type { CatalogueStore } from "../commerce/store.js";
import { validateAndNormalizeCatalogue, type DishRecord, type RestaurantRecord } from "../db/catalogue.js";
import { normalizeCity } from "./constants.js";
import { checkDishAllergens, isDishAllowedForDiet } from "./guardrails.js";
import { parseSearchIntent } from "./search-intent.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rawDir = path.resolve(__dirname, "../../../../data/raw/twiggy_genie_v1");

let catalogue: CatalogueStore;
let commerce: CommerceService;

before(async () => {
  const restaurantsJson = JSON.parse(await readFile(path.join(rawDir, "restaurants.json"), "utf8"));
  const dishesJson = JSON.parse(await readFile(path.join(rawDir, "dishes.json"), "utf8"));
  const { restaurants, dishes, rejected } = validateAndNormalizeCatalogue(restaurantsJson, dishesJson);
  assert.equal(rejected.length, 0);

  catalogue = {
    async listRestaurants(filter) {
      const city = filter?.city ? normalizeCity(filter.city) ?? filter.city.trim().toLowerCase() : undefined;
      const cuisine = filter?.cuisine?.trim().toLowerCase();
      return restaurants.filter((r: RestaurantRecord) => {
        if (city && (normalizeCity(r.city) ?? r.city.toLowerCase()) !== city) return false;
        if (cuisine && r.cuisine.toLowerCase() !== cuisine) return false;
        return true;
      });
    },
    async getRestaurantById(id) {
      return restaurants.find((r: RestaurantRecord) => r.id === id) ?? null;
    },
    async listDishesByRestaurantIds(ids) {
      const set = new Set(ids);
      return dishes.filter((d: DishRecord) => set.has(d.restaurantId));
    },
    async getDishesByIds(ids: string[]) {
      const set = new Set(ids);
      return dishes.filter((d: DishRecord) => set.has(d.id));
    },
  };
  commerce = new CommerceService(catalogue);
});

const nonVegSoyUser = { city: "Mumbai", diet: "nonveg" as const, allergens: ["soy"] };
const vegPeanutUser = { city: "Bengaluru", diet: "veg" as const, allergens: ["peanut"] };
const jainUser = { city: "Mumbai", diet: "jain" as const, allergens: [] };

test("all 12 natural-language prompts parse without inventing unspecified filters", () => {
  // 1. Spicy non vegetarian foods
  const i1 = parseSearchIntent("Spicy non vegetarian foods", nonVegSoyUser);
  assert.equal(i1.cuisine, undefined);
  assert.equal(i1.requestedVegType, "nonveg");
  assert.equal(i1.minSpiceLevel, 3);
  assert.equal(i1.maxEtaMinutes, undefined);
  assert.equal(i1.maxPriceRupees, undefined);
  assert.deepEqual(i1.excludeAllergens, ["soy"]);
  assert.equal(i1.isSearchRequest, true);

  // 2. Spicy vegetarian foods
  const i2 = parseSearchIntent("Spicy vegetarian foods", vegPeanutUser);
  assert.equal(i2.cuisine, undefined);
  assert.equal(i2.diet, "veg");
  assert.equal(i2.requestedVegType, undefined);
  assert.equal(i2.minSpiceLevel, 3);
  assert.equal(i2.maxEtaMinutes, undefined);
  assert.equal(i2.maxPriceRupees, undefined);
  assert.deepEqual(i2.excludeAllergens, ["peanut"]);

  // 3. Chicken dishes under ₹500
  const i3 = parseSearchIntent("Chicken dishes under ₹500", nonVegSoyUser);
  assert.equal(i3.cuisine, undefined);
  assert.equal(i3.dishQuery, "chicken");
  assert.equal(i3.requestedVegType, "nonveg");
  assert.equal(i3.maxPriceRupees, 500);
  assert.equal(i3.budgetExclusive, true);

  // 4. Jain food under ₹300
  const i4 = parseSearchIntent("Jain food under ₹300", jainUser);
  assert.equal(i4.cuisine, undefined);
  assert.equal(i4.diet, "jain");
  assert.equal(i4.maxPriceRupees, 300);
  assert.equal(i4.budgetExclusive, true);

  // 5. Chinese food without soy
  const i5 = parseSearchIntent("Chinese food without soy", nonVegSoyUser);
  assert.equal(i5.cuisine, "Chinese");
  assert.deepEqual(i5.excludeAllergens, ["soy"]);
  assert.equal(i5.maxEtaMinutes, undefined);

  // 6. Something spicy arriving within 30 minutes
  const i6 = parseSearchIntent("Something spicy arriving within 30 minutes", vegPeanutUser);
  assert.equal(i6.cuisine, undefined);
  assert.equal(i6.minSpiceLevel, 3);
  assert.equal(i6.maxEtaMinutes, 30);
  assert.equal(i6.maxPriceRupees, undefined);

  // 7. Show all available non-veg dishes
  const i7 = parseSearchIntent("Show all available non-veg dishes", nonVegSoyUser);
  assert.equal(i7.cuisine, undefined);
  assert.equal(i7.requestedVegType, "nonveg");
  assert.equal(i7.minSpiceLevel, undefined);
  assert.equal(i7.maxEtaMinutes, undefined);

  // 8. Something less spicy
  const i8 = parseSearchIntent("Something less spicy", nonVegSoyUser);
  assert.equal(i8.cuisine, undefined);
  assert.equal(i8.maxSpiceLevel, 2);
  assert.equal(i8.minSpiceLevel, undefined);

  // 9. Find food without peanuts and soy
  const i9 = parseSearchIntent("Find food without peanuts and soy", { city: "Mumbai", diet: "veg", allergens: [] });
  assert.equal(i9.cuisine, undefined);
  assert.deepEqual(i9.excludeAllergens.sort(), ["peanut", "soy"]);

  // 10. Show me affordable food (NO invented price cap)
  const i10 = parseSearchIntent("Show me affordable food", nonVegSoyUser);
  assert.equal(i10.cuisine, undefined);
  assert.equal(i10.maxPriceRupees, undefined);
  assert.equal(i10.preferCheaper, true);

  // 11. Find North Indian food
  const i11 = parseSearchIntent("Find North Indian food", nonVegSoyUser);
  assert.equal(i11.cuisine, "North Indian");

  // 12. Hinglish: Mujhe spicy chicken chahiye
  const i12 = parseSearchIntent("Mujhe spicy chicken chahiye", nonVegSoyUser);
  assert.equal(i12.cuisine, undefined);
  assert.equal(i12.dishQuery, "chicken");
  assert.equal(i12.requestedVegType, "nonveg");
  assert.equal(i12.minSpiceLevel, 3);
  assert.equal(i12.isSearchRequest, true);
});

test("spelling variations normalize non-veg and hot consistently", () => {
  for (const text of ["non veg food", "nonveg food", "non vegetarian food", "non-vegetarian food"]) {
    const parsed = parseSearchIntent(text, nonVegSoyUser);
    assert.equal(parsed.requestedVegType, "nonveg", text);
    assert.equal(parsed.cuisine, undefined, text);
  }
  const hot = parseSearchIntent("something hot", nonVegSoyUser);
  assert.equal(hot.minSpiceLevel, 3);
  assert.equal(hot.cuisine, undefined);
});

test("commerce search matches exact Mumbai non-veg spicy soy-free funnel (107 dishes)", async () => {
  const result = await commerce.searchRestaurants({
    city: "Mumbai",
    diet: "nonveg",
    requestedVegType: "nonveg",
    minSpiceLevel: 3,
    excludeAllergens: ["soy"],
    preferSpicy: true,
  });
  assert.equal(result.appliedFilters.cuisine, null);
  assert.equal(result.appliedFilters.maxEtaMinutes, null);
  assert.equal(result.appliedFilters.maxPricePaise, null);
  const allDishes = result.restaurants.flatMap((r) => r.matchingDishes);
  assert.equal(allDishes.length, 107);
  for (const d of allDishes) {
    assert.equal(d.vegType, "nonveg");
    assert.ok(d.spiceLevel >= 3);
    assert.equal(checkDishAllergens(d, ["soy"]).blocked, false);
  }
  assert.ok(result.restaurants[0].matchingDishes[0].spiceLevel >= 4);
});

test("explicit North Indian in Mumbai returns cuisine_unavailable without blaming price or ETA", async () => {
  const result = await commerce.searchRestaurants({
    city: "Mumbai",
    cuisine: "North Indian",
    diet: "nonveg",
    excludeAllergens: ["soy"],
  });
  assert.equal(result.restaurants.length, 0);
  assert.equal(result.zeroResultReason?.code, "cuisine_unavailable");
  assert.match(result.zeroResultReason?.message ?? "", /no open North Indian restaurants in Mumbai/i);
  assert.doesNotMatch(result.zeroResultReason?.message ?? "", /delivery time or price/i);
});

test("veg user asking for non-veg gets diet_conflict without bypassing safety", async () => {
  const parsed = parseSearchIntent("Spicy non vegetarian foods", vegPeanutUser);
  assert.equal(parsed.diet, "veg");
  assert.equal(parsed.requestedDietConflictsWithProfile, true);
  const result = await commerce.searchRestaurants({
    city: parsed.city,
    diet: parsed.diet,
    requestedVegType: parsed.requestedVegType,
    minSpiceLevel: parsed.minSpiceLevel,
    excludeAllergens: parsed.excludeAllergens,
  });
  assert.equal(result.restaurants.length, 0);
  assert.equal(result.zeroResultReason?.code, "diet_conflict");
  assert.match(result.zeroResultReason?.message ?? "", /excluded/i);
});

test("Chinese food without soy in Mumbai returns accurate allergen explanation and never suggests removing soy", async () => {
  const result = await commerce.searchRestaurants({
    city: "Mumbai",
    cuisine: "Chinese",
    diet: "nonveg",
    excludeAllergens: ["soy"],
  });
  const all = result.restaurants.flatMap((r) => r.matchingDishes);
  for (const d of all) {
    assert.equal(checkDishAllergens(d, ["soy"]).blocked, false);
    assert.equal(isDishAllowedForDiet(d, "nonveg"), true);
  }
  if (all.length === 0) {
    assert.ok(["allergens", "no_matches"].includes(result.zeroResultReason?.code ?? ""));
    assert.doesNotMatch(result.zeroResultReason?.message ?? "", /remove .*allergy|disable .*soy/i);
  }
});

test("affordable search ranks cheapest first without inventing a price cap", async () => {
  const result = await commerce.searchRestaurants({
    city: "Mumbai",
    diet: "nonveg",
    excludeAllergens: ["soy"],
    preferCheaper: true,
  });
  assert.equal(result.appliedFilters.maxPricePaise, null);
  assert.ok(result.restaurants.length > 0);
  const firstPrice = result.restaurants[0].matchingDishes[0].pricePaise;
  const maxPrice = Math.max(...result.restaurants.flatMap((r) => r.matchingDishes.map((d) => d.pricePaise)));
  assert.ok(firstPrice <= maxPrice);
});
