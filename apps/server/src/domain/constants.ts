export const SUPPORTED_CITIES = [
  "Bengaluru",
  "Chennai",
  "Delhi",
  "Hyderabad",
  "Mumbai",
  "Pune",
] as const;

export type SupportedCity = (typeof SUPPORTED_CITIES)[number];

const CITY_LOOKUP = new Map<string, SupportedCity>(
  SUPPORTED_CITIES.map((city) => [city.toLowerCase(), city]),
);

export function normalizeCity(value: string): SupportedCity | null {
  return CITY_LOOKUP.get(value.trim().toLowerCase()) ?? null;
}

export const DIET_VALUES = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIET_VALUES)[number];

export function normalizeAllergens(values: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    const clean = item.trim().toLowerCase().replace(/^peanuts$/, "peanut");
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result;
}

export function paiseToRupees(paise: number): number {
  return paise / 100;
}

/** Inclusive cap for integer-paise comparisons, including "under" requests. */
export function budgetCapPaise(limit: number, exclusive = false): number {
  return exclusive ? limit - 1 : limit;
}

/** Opaque bearer token lifetime: 7 days. */
export const AUTH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Orders above ₹2,000 (200,000 paise) require extra re-confirmation before placing. */
export const HIGH_VALUE_THRESHOLD_PAISE = 200_000;

/** Checkout confirmation ID lifetime: 5 minutes. */
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * Restart-safe demo simulator schedule (seconds elapsed since `orders.created_at`).
 * Total demo lifecycle: 3 minutes (180 seconds).
 */
export const ORDER_STAGE_SCHEDULE = [
  { status: "PLACED", offsetSeconds: 0 },
  { status: "ACCEPTED", offsetSeconds: 30 },
  { status: "PREPARING", offsetSeconds: 60 },
  { status: "OUT_FOR_DELIVERY", offsetSeconds: 120 },
  { status: "DELIVERED", offsetSeconds: 180 },
] as const;

/** Cancellation is permitted before kitchen preparation begins. */
export const CANCELLABLE_ORDER_STATUSES: readonly OrderStatus[] = ["PLACED", "ACCEPTED"];
