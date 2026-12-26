import type { Diet } from "./constants.js";
import type { VegType } from "../db/catalogue.js";

// The allowed dish sets are nested, from most to least restrictive.
export function searchDiet(profile: Diet, requested: unknown): Diet {
  const diets: Diet[] = ["jain", "veg", "eggetarian", "nonveg"];
  return diets.find(d => d === profile || d === requested)!;
}

export interface DishSafetyFields {
  vegType: VegType;
  jainFriendly: boolean;
  /** `null` means unknown/missing allergen data (fail closed). */
  allergens: string[] | null;
}

export interface AllergenCheckResult {
  blocked: boolean;
  reason: "ok" | "allergen_conflict" | "unknown_allergens";
  conflicts: string[];
}

/**
 * Single source of truth for diet rules.
 * Evaluates structured dish fields only; marketing descriptions are never consulted.
 */
export function isDishAllowedForDiet(dish: Pick<DishSafetyFields, "vegType" | "jainFriendly">, diet: Diet): boolean {
  switch (diet) {
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly;
    case "veg":
      return dish.vegType === "veg";
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
      return true;
  }
}

/**
 * Single source of truth for allergen rules.
 * Fails closed when the user declares any allergen and the dish's allergen list is NULL (unknown).
 */
export function checkDishAllergens(
  dish: Pick<DishSafetyFields, "allergens">,
  blockedAllergens: string[],
): AllergenCheckResult {
  if (blockedAllergens.length === 0) {
    return { blocked: false, reason: "ok", conflicts: [] };
  }
  if (dish.allergens === null) {
    return { blocked: true, reason: "unknown_allergens", conflicts: [] };
  }

  const blockedSet = new Set(blockedAllergens.map((a) => a.trim().toLowerCase()).filter(Boolean));
  const conflicts = dish.allergens
    .map((a) => a.trim().toLowerCase())
    .filter((a) => blockedSet.has(a));

  if (conflicts.length > 0) {
    return { blocked: true, reason: "allergen_conflict", conflicts: [...new Set(conflicts)] };
  }
  return { blocked: false, reason: "ok", conflicts: [] };
}
