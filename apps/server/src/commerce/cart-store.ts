import type pg from "pg";
import type { Diet } from "../domain/constants.js";

export interface CartItemRow {
  dishId: string;
  quantity: number;
}

export interface PersistedCartState {
  userId: string;
  restaurantId: string | null;
  revision: number;
  requestBudgetPaise: number | null;
  budgetExclusive?: boolean;
  excludeAllergens?: string[];
  requestDiet?: Diet | null;
  items: CartItemRow[];
}

export interface CartStore {
  getCart(userId: string): Promise<PersistedCartState>;
  /**
   * Executes a cart mutation atomically. `mutate` receives the current cart
   * state and returns the next state to persist (or throws to abort cleanly).
   */
  updateCartAtomically<T>(
    userId: string,
    mutate: (current: PersistedCartState) => Promise<{ next: PersistedCartState; result: T }>,
  ): Promise<T>;
}

export function emptyCartState(userId: string): PersistedCartState {
  return {
    userId,
    restaurantId: null,
    revision: 1,
    requestBudgetPaise: null,
    items: [],
  };
}

export class PgCartStore implements CartStore {
  constructor(private readonly pool: pg.Pool) {}

  async getCart(userId: string): Promise<PersistedCartState> {
    const cartRes = await this.pool.query<{
      user_id: string;
      restaurant_id: string | null;
      revision: number;
      request_budget_paise: number | null;
      budget_exclusive: boolean;
      exclude_allergens: string[];
      request_diet: Diet | null;
    }>(
      `SELECT user_id, restaurant_id, revision, request_budget_paise, budget_exclusive, exclude_allergens, request_diet FROM carts WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    const cart = cartRes.rows[0];
    if (!cart) {
      return emptyCartState(userId);
    }

    const itemsRes = await this.pool.query<{ dish_id: string; quantity: number }>(
      `SELECT dish_id, quantity FROM cart_items WHERE cart_user_id = $1 ORDER BY dish_id ASC`,
      [userId],
    );
    return {
      userId: cart.user_id,
      restaurantId: cart.restaurant_id,
      revision: cart.revision,
      requestBudgetPaise: cart.request_budget_paise,
      budgetExclusive: cart.budget_exclusive,
      excludeAllergens: cart.exclude_allergens,
      requestDiet: cart.request_diet,
      items: itemsRes.rows.map((row) => ({ dishId: row.dish_id, quantity: row.quantity })),
    };
  }

  async updateCartAtomically<T>(
    userId: string,
    mutate: (current: PersistedCartState) => Promise<{ next: PersistedCartState; result: T }>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // Ensure the cart row exists and lock it for the duration of this transaction.
      await client.query(
        `
        INSERT INTO carts (user_id, restaurant_id, revision, request_budget_paise)
        VALUES ($1, NULL, 1, NULL)
        ON CONFLICT (user_id) DO NOTHING
        `,
        [userId],
      );
      const cartRes = await client.query<{
        user_id: string;
        restaurant_id: string | null;
        revision: number;
        request_budget_paise: number | null;
        budget_exclusive: boolean;
        exclude_allergens: string[];
        request_diet: Diet | null;
      }>(
        `
        SELECT user_id, restaurant_id, revision, request_budget_paise, budget_exclusive, exclude_allergens, request_diet
        FROM carts
        WHERE user_id = $1
        FOR UPDATE
        `,
        [userId],
      );
      const itemsRes = await client.query<{ dish_id: string; quantity: number }>(
        `
        SELECT dish_id, quantity
        FROM cart_items
        WHERE cart_user_id = $1
        ORDER BY dish_id ASC
        FOR UPDATE
        `,
        [userId],
      );

      const current: PersistedCartState = {
        userId: cartRes.rows[0].user_id,
        restaurantId: cartRes.rows[0].restaurant_id,
        revision: cartRes.rows[0].revision,
        requestBudgetPaise: cartRes.rows[0].request_budget_paise,
        budgetExclusive: cartRes.rows[0].budget_exclusive,
        excludeAllergens: cartRes.rows[0].exclude_allergens,
        requestDiet: cartRes.rows[0].request_diet,
        items: itemsRes.rows.map((row) => ({ dishId: row.dish_id, quantity: row.quantity })),
      };

      const { next, result } = await mutate(current);

      await client.query(
        `
        UPDATE carts
        SET restaurant_id = $2,
            revision = $3,
            request_budget_paise = $4,
            budget_exclusive = $5,
            exclude_allergens = $6,
            request_diet = $7,
            updated_at = NOW()
        WHERE user_id = $1
        `,
        [userId, next.restaurantId, next.revision, next.requestBudgetPaise, next.budgetExclusive ?? false,
          next.excludeAllergens ?? [], next.requestDiet ?? null],
      );

      await client.query(`DELETE FROM cart_items WHERE cart_user_id = $1`, [userId]);
      for (const item of next.items) {
        await client.query(
          `INSERT INTO cart_items (cart_user_id, dish_id, quantity) VALUES ($1, $2, $3)`,
          [userId, item.dishId, item.quantity],
        );
      }

      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}
