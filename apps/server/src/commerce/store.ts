import type pg from "pg";
import type { DishRecord, RestaurantRecord, VegType } from "../db/catalogue.js";

export interface CatalogueStore {
  listRestaurants(filters?: { city?: string; cuisine?: string }): Promise<RestaurantRecord[]>;
  getRestaurantById(restaurantId: string): Promise<RestaurantRecord | null>;
  listDishesByRestaurantIds(restaurantIds: string[]): Promise<DishRecord[]>;
  getDishesByIds(dishIds: string[]): Promise<DishRecord[]>;
}

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string | null;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  price_paise: number;
  prep_minutes: number;
  rating: number;
}

function mapRestaurant(row: RestaurantRow): RestaurantRecord {
  return {
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    description: row.description,
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    openHours: row.open_hours,
    isOpen: row.is_open,
    priceBand: row.price_band,
  };
}

function mapDish(row: DishRow): DishRecord {
  return {
    id: row.id,
    restaurantId: row.restaurant_id,
    name: row.name,
    vegType: row.veg_type,
    jainFriendly: row.jain_friendly,
    spiceLevel: row.spice_level,
    allergens: row.allergens,
    pricePaise: row.price_paise,
    prepMinutes: row.prep_minutes,
    rating: row.rating,
  };
}

export class PgCatalogueStore implements CatalogueStore {
  constructor(private readonly pool: pg.Pool) {}

  async listRestaurants(filters?: { city?: string; cuisine?: string }): Promise<RestaurantRecord[]> {
    const clauses: string[] = [];
    const values: unknown[] = [];

    if (filters?.city) {
      values.push(filters.city);
      clauses.push(`LOWER(city) = LOWER($${values.length})`);
    }
    if (filters?.cuisine) {
      values.push(filters.cuisine);
      clauses.push(`LOWER(cuisine) = LOWER($${values.length})`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const result = await this.pool.query<RestaurantRow>(
      `
      SELECT id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band
      FROM restaurants
      ${where}
      ORDER BY rating DESC, id ASC
      `,
      values,
    );
    return result.rows.map(mapRestaurant);
  }

  async getRestaurantById(restaurantId: string): Promise<RestaurantRecord | null> {
    const result = await this.pool.query<RestaurantRow>(
      `
      SELECT id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band
      FROM restaurants
      WHERE id = $1
      LIMIT 1
      `,
      [restaurantId],
    );
    return result.rows[0] ? mapRestaurant(result.rows[0]) : null;
  }

  async listDishesByRestaurantIds(restaurantIds: string[]): Promise<DishRecord[]> {
    if (restaurantIds.length === 0) return [];
    const result = await this.pool.query<DishRow>(
      `
      SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price_paise, prep_minutes, rating
      FROM dishes
      WHERE restaurant_id = ANY($1::text[])
      ORDER BY restaurant_id ASC, id ASC
      `,
      [restaurantIds],
    );
    return result.rows.map(mapDish);
  }

  async getDishesByIds(dishIds: string[]): Promise<DishRecord[]> {
    if (dishIds.length === 0) return [];
    const result = await this.pool.query<DishRow>(
      `
      SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price_paise, prep_minutes, rating
      FROM dishes
      WHERE id = ANY($1::text[])
      `,
      [dishIds],
    );
    return result.rows.map(mapDish);
  }
}
