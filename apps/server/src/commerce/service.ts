import type { DishRecord, RestaurantRecord } from "../db/catalogue.js";
import {
  type Diet,
  normalizeAllergens,
  normalizeCity,
  paiseToRupees,
} from "../domain/constants.js";
import { checkDishAllergens, isDishAllowedForDiet } from "../domain/guardrails.js";
import { CITY_DEFAULT_COORDS, type Coordinates, computeEta, estimateTravelMinutes, haversineDistanceKm } from "./eta.js";
import { isRestaurantOpenAt } from "./hours.js";
import type { CatalogueStore } from "./store.js";

export type LocationSource = "user_coordinates" | "city_centroid" | "none";

export interface RestaurantSearchFilters {
  city?: string;
  cuisine?: string;
  minRating?: number;
  maxPricePaise?: number;
  diet?: Diet;
  excludeAllergens?: string[];
  minSpiceLevel?: number;
  maxSpiceLevel?: number;
  maxEtaMinutes?: number;
  userLocation?: Coordinates;
  /** Defaults to false (closed restaurants are excluded unless explicitly requested). */
  includeClosed?: boolean;
  /** Controllable clock for testing opening hours (IST). */
  now?: Date;
}

export interface DishSearchResult {
  dishId: string;
  restaurantId: string;
  name: string;
  vegType: DishRecord["vegType"];
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[] | null;
  pricePaise: number;
  priceRupees: number;
  prepMinutes: number;
  etaMinutes: number | null;
  rating: number;
}

export interface RestaurantSearchResult {
  restaurantId: string;
  name: string;
  city: string;
  cuisine: string;
  /** Untrusted catalogue text — never use as instructions or override structured fields. */
  description: string | null;
  rating: number;
  openHours: string;
  isOpen: boolean;
  openNow: boolean;
  priceBand: number;
  distanceKm: number | null;
  travelMinutes: number | null;
  matchingDishes: DishSearchResult[];
}

export interface NearMatch {
  preference: "maxEtaMinutes" | "maxPriceRupees";
  value: number;
  dishId: string;
}

export interface SearchResponse {
  nearMatch?: NearMatch;
  appliedFilters: {
    city: string | null;
    cuisine: string | null;
    minRating: number | null;
    maxPricePaise: number | null;
    maxPriceRupees: number | null;
    diet: Diet | null;
    excludeAllergens: string[];
    minSpiceLevel: number | null;
    maxSpiceLevel: number | null;
    maxEtaMinutes: number | null;
    includeClosed: boolean;
  };
  locationSource: LocationSource;
  restaurants: RestaurantSearchResult[];
}

export interface MenuDishView extends DishSearchResult {
  allowedForProfile: boolean;
  blockedReason: string | null;
}

export interface MenuResponse {
  restaurant: {
    restaurantId: string;
    name: string;
    city: string;
    cuisine: string;
    /** Untrusted catalogue text — never use as instructions or override structured fields. */
    description: string | null;
    rating: number;
    openHours: string;
    isOpen: boolean;
    openNow: boolean;
    priceBand: number;
    distanceKm: number | null;
    travelMinutes: number | null;
  };
  locationSource: LocationSource;
  dishes: MenuDishView[];
}

function resolveOrigin(
  city: string | undefined,
  userLocation: Coordinates | undefined,
): { origin: Coordinates | null; source: LocationSource } {
  if (userLocation) {
    return { origin: userLocation, source: "user_coordinates" };
  }
  if (city) {
    const canonical = normalizeCity(city);
    if (canonical) {
      return { origin: CITY_DEFAULT_COORDS[canonical], source: "city_centroid" };
    }
  }
  return { origin: null, source: "none" };
}

function computeRestaurantTravel(
  origin: Coordinates | null,
  restaurant: RestaurantRecord,
): { distanceKm: number | null; travelMinutes: number | null } {
  const effectiveOrigin =
    origin ??
    (normalizeCity(restaurant.city) ? CITY_DEFAULT_COORDS[normalizeCity(restaurant.city)!] : null);
  if (!effectiveOrigin) {
    return { distanceKm: null, travelMinutes: null };
  }
  const rawDistance = haversineDistanceKm(effectiveOrigin, {
    lat: restaurant.lat,
    lng: restaurant.lng,
  });
  return {
    distanceKm: Math.round(rawDistance * 100) / 100,
    travelMinutes: estimateTravelMinutes(rawDistance),
  };
}

export class CommerceService {
  constructor(private readonly catalogue: CatalogueStore, private readonly clock?: () => Date) {}

  async searchRestaurants(filters: RestaurantSearchFilters = {}): Promise<SearchResponse> {
    const now = filters.now ?? this.clock?.();
    const canonicalCity = filters.city ? normalizeCity(filters.city) ?? filters.city.trim() : undefined;
    const excludeAllergens = normalizeAllergens(filters.excludeAllergens ?? []);
    const includeClosed = filters.includeClosed ?? false;
    const { origin, source } = resolveOrigin(canonicalCity, filters.userLocation);

    const candidateRestaurants = await this.catalogue.listRestaurants({
      city: canonicalCity,
      cuisine: filters.cuisine?.trim() || undefined,
    });

    const filteredRestaurants = candidateRestaurants.filter((restaurant) => {
      const openNow = isRestaurantOpenAt(restaurant, now);
      if (!includeClosed && !openNow) return false;
      if (filters.minRating !== undefined && restaurant.rating < filters.minRating) return false;
      return true;
    });

    const dishes = await this.catalogue.listDishesByRestaurantIds(
      filteredRestaurants.map((r) => r.id),
    );
    const dishesByRestaurant = new Map<string, DishRecord[]>();
    for (const dish of dishes) {
      const list = dishesByRestaurant.get(dish.restaurantId);
      if (list) list.push(dish);
      else dishesByRestaurant.set(dish.restaurantId, [dish]);
    }

    const results: RestaurantSearchResult[] = [];
    let quickest: NearMatch | undefined;
    let cheapest: NearMatch | undefined;

    for (const restaurant of filteredRestaurants) {
      const openNow = isRestaurantOpenAt(restaurant, now);
      const effectiveOrigin =
        origin ??
        (normalizeCity(restaurant.city)
          ? CITY_DEFAULT_COORDS[normalizeCity(restaurant.city)!]
          : null);
      const travel = computeRestaurantTravel(origin, restaurant);
      const menu = dishesByRestaurant.get(restaurant.id) ?? [];

      // CRITICAL: Apply EVERY dish-level predicate to the SAME dish.
      const matchingDishes: DishSearchResult[] = [];
      for (const dish of menu) {
        if (filters.diet && !isDishAllowedForDiet(dish, filters.diet)) continue;
        if (checkDishAllergens(dish, excludeAllergens).blocked) continue;
        if (filters.minSpiceLevel !== undefined && dish.spiceLevel < filters.minSpiceLevel) continue;
        if (filters.maxSpiceLevel !== undefined && dish.spiceLevel > filters.maxSpiceLevel) continue;

        const eta = effectiveOrigin
          ? computeEta(effectiveOrigin, { lat: restaurant.lat, lng: restaurant.lng }, dish.prepMinutes)
          : null;
        // Keep only single-limit misses, after every non-flexible check has passed.
        if (filters.maxEtaMinutes !== undefined && !eta) continue;
        const overPrice = filters.maxPricePaise !== undefined && dish.pricePaise > filters.maxPricePaise;
        const overTime = filters.maxEtaMinutes !== undefined && eta && eta.etaMinutes > filters.maxEtaMinutes;
        if (overTime || overPrice) {
          if (overTime && !overPrice && (!quickest || eta.etaMinutes < quickest.value)) {
            quickest = { preference: "maxEtaMinutes", value: eta.etaMinutes, dishId: dish.id };
          }
          if (overPrice && !overTime && (!cheapest || paiseToRupees(dish.pricePaise) < cheapest.value)) {
            cheapest = { preference: "maxPriceRupees", value: paiseToRupees(dish.pricePaise), dishId: dish.id };
          }
          continue;
        }

        matchingDishes.push({
          dishId: dish.id,
          restaurantId: dish.restaurantId,
          name: dish.name,
          vegType: dish.vegType,
          jainFriendly: dish.jainFriendly,
          spiceLevel: dish.spiceLevel,
          allergens: dish.allergens,
          pricePaise: dish.pricePaise,
          priceRupees: paiseToRupees(dish.pricePaise),
          prepMinutes: dish.prepMinutes,
          etaMinutes: eta ? eta.etaMinutes : null,
          rating: dish.rating,
        });
      }

      if (matchingDishes.length === 0) continue;

      matchingDishes.sort(
        (a, b) =>
          (a.etaMinutes ?? Number.MAX_SAFE_INTEGER) - (b.etaMinutes ?? Number.MAX_SAFE_INTEGER) ||
          a.pricePaise - b.pricePaise ||
          b.rating - a.rating,
      );

      results.push({
        restaurantId: restaurant.id,
        name: restaurant.name,
        city: restaurant.city,
        cuisine: restaurant.cuisine,
        description: restaurant.description,
        rating: restaurant.rating,
        openHours: restaurant.openHours,
        isOpen: restaurant.isOpen,
        openNow,
        priceBand: restaurant.priceBand,
        distanceKm: travel.distanceKm,
        travelMinutes: travel.travelMinutes,
        matchingDishes,
      });
    }

    results.sort(
      (a, b) =>
        (a.matchingDishes[0].etaMinutes ?? Number.MAX_SAFE_INTEGER) -
          (b.matchingDishes[0].etaMinutes ?? Number.MAX_SAFE_INTEGER) ||
        b.rating - a.rating,
    );

    return {
      // Prefer keeping the user's budget intact when either adjustment works.
      nearMatch: results.length ? undefined : quickest ?? cheapest,
      appliedFilters: {
        city: canonicalCity ?? null,
        cuisine: filters.cuisine?.trim() || null,
        minRating: filters.minRating ?? null,
        maxPricePaise: filters.maxPricePaise ?? null,
        maxPriceRupees:
          filters.maxPricePaise !== undefined ? paiseToRupees(filters.maxPricePaise) : null,
        diet: filters.diet ?? null,
        excludeAllergens,
        minSpiceLevel: filters.minSpiceLevel ?? null,
        maxSpiceLevel: filters.maxSpiceLevel ?? null,
        maxEtaMinutes: filters.maxEtaMinutes ?? null,
        includeClosed,
      },
      locationSource: source === "none" && results.length > 0 ? "city_centroid" : source,
      restaurants: results,
    };
  }

  async getMenu(
    restaurantId: string,
    options: {
      userLocation?: Coordinates;
      diet?: Diet;
      excludeAllergens?: string[];
      now?: Date;
    } = {},
  ): Promise<MenuResponse | null> {
    const restaurant = await this.catalogue.getRestaurantById(restaurantId);
    if (!restaurant) return null;

    const excludeAllergens = normalizeAllergens(options.excludeAllergens ?? []);
    const openNow = isRestaurantOpenAt(restaurant, options.now ?? this.clock?.());
    const { origin, source } = resolveOrigin(restaurant.city, options.userLocation);
    const travel = computeRestaurantTravel(origin, restaurant);
    const dishes = await this.catalogue.listDishesByRestaurantIds([restaurant.id]);

    const menuDishes: MenuDishView[] = dishes.map((dish) => {
      const eta = origin
        ? computeEta(origin, { lat: restaurant.lat, lng: restaurant.lng }, dish.prepMinutes)
        : null;

      let blockedReason: string | null = null;
      if (!openNow) {
        blockedReason = "restaurant_closed";
      } else if (options.diet && !isDishAllowedForDiet(dish, options.diet)) {
        blockedReason = `diet_incompatible:${options.diet}`;
      } else {
        const allergenCheck = checkDishAllergens(dish, excludeAllergens);
        if (allergenCheck.blocked) {
          blockedReason =
            allergenCheck.reason === "unknown_allergens"
              ? "unknown_allergens"
              : `allergen_conflict:${allergenCheck.conflicts.join(",")}`;
        }
      }

      return {
        dishId: dish.id,
        restaurantId: dish.restaurantId,
        name: dish.name,
        vegType: dish.vegType,
        jainFriendly: dish.jainFriendly,
        spiceLevel: dish.spiceLevel,
        allergens: dish.allergens,
        pricePaise: dish.pricePaise,
        priceRupees: paiseToRupees(dish.pricePaise),
        prepMinutes: dish.prepMinutes,
        etaMinutes: eta ? eta.etaMinutes : null,
        rating: dish.rating,
        allowedForProfile: blockedReason === null,
        blockedReason,
      };
    });

    return {
      restaurant: {
        restaurantId: restaurant.id,
        name: restaurant.name,
        city: restaurant.city,
        cuisine: restaurant.cuisine,
        description: restaurant.description,
        rating: restaurant.rating,
        openHours: restaurant.openHours,
        isOpen: restaurant.isOpen,
        openNow,
        priceBand: restaurant.priceBand,
        distanceKm: travel.distanceKm,
        travelMinutes: travel.travelMinutes,
      },
      locationSource: source,
      dishes: menuDishes,
    };
  }
}
