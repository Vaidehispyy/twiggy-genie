export type VegType = "veg" | "egg" | "nonveg";

export interface RestaurantRecord {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string | null;
  lat: number;
  lng: number;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
}

export interface DishRecord {
  id: string;
  restaurantId: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  /** `null` = missing/unknown allergen data; `[]` = explicitly empty list. */
  allergens: string[] | null;
  /** Stored internally in integer paise (source JSON price is in rupees). */
  pricePaise: number;
  prepMinutes: number;
  rating: number;
}

export interface RejectedRecord {
  entity: "restaurant" | "dish";
  id: string | null;
  index: number;
  reason: string;
}

export interface CatalogueValidationResult {
  restaurants: RestaurantRecord[];
  dishes: DishRecord[];
  rejected: RejectedRecord[];
}

const OPEN_HOURS_RE = /^\d{2}:\d{2}-\d{2}:\d{2}$/;
const VALID_VEG_TYPES = new Set<string>(["veg", "egg", "nonveg"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOptionalId(obj: Record<string, unknown>): string | null {
  return readNonEmptyString(obj.id);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidHourRange(value: string): boolean {
  if (!OPEN_HOURS_RE.test(value)) return false;
  const [start, end] = value.split("-");
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  return sh >= 0 && sh <= 23 && sm >= 0 && sm <= 59 && eh >= 0 && eh <= 23 && em >= 0 && em <= 59;
}

/**
 * Explicit import-boundary conversion from INR rupees (source dataset unit)
 * to integer paise (internal DB storage unit).
 */
export function rupeesToPaise(rupees: unknown): number {
  if (!isFiniteNumber(rupees) || rupees <= 0) {
    throw new Error("price (rupees) must be a positive finite number");
  }
  const paise = Math.round(rupees * 100);
  if (!Number.isSafeInteger(paise) || paise <= 0 || Math.abs(paise / 100 - rupees) > 1e-6) {
    throw new Error("price (rupees) cannot be converted cleanly to integer paise");
  }
  return paise;
}

function validateRestaurant(
  raw: unknown,
  index: number,
): { ok: true; record: RestaurantRecord } | { ok: false; rejection: RejectedRecord } {
  if (!isObject(raw)) {
    return { ok: false, rejection: { entity: "restaurant", id: null, index, reason: "row is not an object" } };
  }
  const id = readOptionalId(raw);
  const fail = (reason: string) => ({
    ok: false as const,
    rejection: { entity: "restaurant" as const, id, index, reason },
  });

  if (!id) return fail("missing or empty id");
  const name = readNonEmptyString(raw.name);
  if (!name) return fail("missing or empty name");
  const city = readNonEmptyString(raw.city);
  if (!city) return fail("missing or empty city");
  const cuisine = readNonEmptyString(raw.cuisine);
  if (!cuisine) return fail("missing or empty cuisine");

  // Preserve NULL (missing) vs '' (explicitly empty string).
  let description: string | null = null;
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== "string") {
      return fail("description must be a string, null, or omitted");
    }
    description = raw.description;
  }

  if (!isFiniteNumber(raw.lat) || raw.lat < -90 || raw.lat > 90) {
    return fail("lat must be a number between -90 and 90");
  }
  if (!isFiniteNumber(raw.lng) || raw.lng < -180 || raw.lng > 180) {
    return fail("lng must be a number between -180 and 180");
  }
  if (!isFiniteNumber(raw.rating) || raw.rating < 0 || raw.rating > 5) {
    return fail("rating must be a number between 0 and 5");
  }
  const openHours = readNonEmptyString(raw.open_hours);
  if (!openHours || !isValidHourRange(openHours)) {
    return fail("open_hours must match valid HH:MM-HH:MM");
  }
  if (typeof raw.is_open !== "boolean") {
    return fail("is_open must be a boolean");
  }
  if (!Number.isInteger(raw.price_band) || (raw.price_band as number) < 1 || (raw.price_band as number) > 4) {
    return fail("price_band must be an integer between 1 and 4");
  }

  return {
    ok: true,
    record: {
      id,
      name,
      city,
      cuisine,
      description,
      lat: raw.lat,
      lng: raw.lng,
      rating: raw.rating,
      openHours,
      isOpen: raw.is_open,
      priceBand: raw.price_band as number,
    },
  };
}

function validateAllergens(
  raw: Record<string, unknown>,
): { ok: true; value: string[] | null } | { ok: false; reason: string } {
  // Missing key or explicit null stays null (unknown allergen data).
  if (!Object.hasOwn(raw, "allergens") || raw.allergens === null || raw.allergens === undefined) {
    return { ok: true, value: null };
  }
  if (!Array.isArray(raw.allergens)) {
    return { ok: false, reason: "allergens must be an array of strings, null, or omitted" };
  }
  // Explicit [] stays [] (no allergens listed).
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of raw.allergens) {
    const clean = readNonEmptyString(item);
    if (!clean) {
      return { ok: false, reason: "allergens entries must be non-empty strings" };
    }
    const lower = clean.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      normalized.push(lower);
    }
  }
  return { ok: true, value: normalized };
}

function validateDish(
  raw: unknown,
  index: number,
  validRestaurantIds: Set<string>,
): { ok: true; record: DishRecord } | { ok: false; rejection: RejectedRecord } {
  if (!isObject(raw)) {
    return { ok: false, rejection: { entity: "dish", id: null, index, reason: "row is not an object" } };
  }
  const id = readOptionalId(raw);
  const fail = (reason: string) => ({
    ok: false as const,
    rejection: { entity: "dish" as const, id, index, reason },
  });

  if (!id) return fail("missing or empty id");
  const restaurantId = readNonEmptyString(raw.restaurant_id);
  if (!restaurantId) return fail("missing or empty restaurant_id");
  if (!validRestaurantIds.has(restaurantId)) {
    return fail(`broken restaurant_id reference: ${restaurantId}`);
  }
  const name = readNonEmptyString(raw.name);
  if (!name) return fail("missing or empty name");
  if (typeof raw.veg_type !== "string" || !VALID_VEG_TYPES.has(raw.veg_type)) {
    return fail("veg_type must be one of: veg, egg, nonveg");
  }
  if (typeof raw.jain_friendly !== "boolean") {
    return fail("jain_friendly must be a boolean");
  }
  if (raw.jain_friendly && raw.veg_type !== "veg") {
    return fail("jain_friendly cannot be true when veg_type is not veg");
  }
  if (!Number.isInteger(raw.spice_level) || (raw.spice_level as number) < 0 || (raw.spice_level as number) > 5) {
    return fail("spice_level must be an integer between 0 and 5");
  }

  const allergensResult = validateAllergens(raw);
  if (!allergensResult.ok) return fail(allergensResult.reason);

  let pricePaise: number;
  try {
    pricePaise = rupeesToPaise(raw.price);
  } catch (err) {
    return fail(err instanceof Error ? err.message : "invalid price");
  }

  if (!Number.isInteger(raw.prep_minutes) || (raw.prep_minutes as number) <= 0) {
    return fail("prep_minutes must be a positive integer");
  }
  if (!isFiniteNumber(raw.rating) || raw.rating < 0 || raw.rating > 5) {
    return fail("rating must be a number between 0 and 5");
  }

  return {
    ok: true,
    record: {
      id,
      restaurantId,
      name,
      vegType: raw.veg_type as VegType,
      jainFriendly: raw.jain_friendly,
      spiceLevel: raw.spice_level as number,
      allergens: allergensResult.value,
      pricePaise,
      prepMinutes: raw.prep_minutes as number,
      rating: raw.rating,
    },
  };
}

export function validateAndNormalizeCatalogue(
  rawRestaurants: unknown,
  rawDishes: unknown,
): CatalogueValidationResult {
  if (!Array.isArray(rawRestaurants)) {
    throw new Error("restaurants source must be a JSON array");
  }
  if (!Array.isArray(rawDishes)) {
    throw new Error("dishes source must be a JSON array");
  }

  const restaurants: RestaurantRecord[] = [];
  const restaurantIds = new Set<string>();
  const rejected: RejectedRecord[] = [];

  for (let i = 0; i < rawRestaurants.length; i++) {
    const result = validateRestaurant(rawRestaurants[i], i);
    if (!result.ok) {
      rejected.push(result.rejection);
      continue;
    }
    if (restaurantIds.has(result.record.id)) {
      rejected.push({
        entity: "restaurant",
        id: result.record.id,
        index: i,
        reason: `duplicate restaurant id: ${result.record.id}`,
      });
      continue;
    }
    restaurantIds.add(result.record.id);
    restaurants.push(result.record);
  }

  const dishes: DishRecord[] = [];
  const dishIds = new Set<string>();

  for (let i = 0; i < rawDishes.length; i++) {
    const result = validateDish(rawDishes[i], i, restaurantIds);
    if (!result.ok) {
      rejected.push(result.rejection);
      continue;
    }
    if (dishIds.has(result.record.id)) {
      rejected.push({
        entity: "dish",
        id: result.record.id,
        index: i,
        reason: `duplicate dish id: ${result.record.id}`,
      });
      continue;
    }
    dishIds.add(result.record.id);
    dishes.push(result.record);
  }

  return { restaurants, dishes, rejected };
}
