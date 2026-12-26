import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { OrderStatus } from "../domain/constants.js";
import type { PersistedCartState } from "./cart-store.js";

export interface OrderSnapshotItem {
  restaurantId: string;
  restaurantName: string;
  dishId: string;
  dishName: string;
  quantity: number;
  unitPricePaise: number;
  lineTotalPaise: number;
}

export interface OrderConfirmationRecord {
  id: string;
  userId: string;
  restaurantId: string;
  cartRevision: number;
  itemsSnapshot: OrderSnapshotItem[];
  subtotalPaise: number;
  totalPaise: number;
  etaMinutes: number;
  distanceKm: number;
  travelMinutes: number;
  deliveryAddress: string | null;
  requiresHighValueApproval: boolean;
  /** 0 = initial; 1 = first approval warning shown, waiting for explicit 2nd call. */
  highValueApprovalStep: 0 | 1;
  expiresAt: Date;
  consumedAt: Date | null;
  orderId: string | null;
}

export interface OrderRecord {
  id: string;
  userId: string;
  restaurantId: string;
  restaurantName: string;
  confirmationId: string;
  status: OrderStatus;
  deliveryAddress: string | null;
  city: string;
  subtotalPaise: number;
  totalPaise: number;
  etaMinutes: number;
  distanceKm: number;
  travelMinutes: number;
  items: OrderSnapshotItem[];
  createdAt: Date;
  updatedAt: Date;
  cancelledAt: Date | null;
  deliveredAt: Date | null;
}

export interface OrderEventRecord {
  status: OrderStatus;
  occurredAt: Date;
}

export interface OrderLockContext {
  order: OrderRecord | null;
  syncProgress(params: {
    status: OrderStatus;
    events: OrderEventRecord[];
    deliveredAt: Date | null;
    updatedAt: Date;
  }): Promise<OrderRecord>;
  markCancelled(params: {
    cancelledAt: Date;
    events: OrderEventRecord[];
  }): Promise<OrderRecord>;
}

export interface CheckoutTransactionContext {
  confirmation: OrderConfirmationRecord | null;
  getCart(userId: string): Promise<PersistedCartState>;
  getOrderById(orderId: string): Promise<OrderRecord | null>;
  advanceHighValueStep(confirmationId: string): Promise<void>;
  createOrderConsumeAndClearCart(params: {
    confirmationId: string;
    order: Omit<OrderRecord, "id" | "createdAt" | "updatedAt" | "cancelledAt" | "deliveredAt">;
    consumedAt: Date;
    nextCartRevision: number;
  }): Promise<OrderRecord>;
}

export interface CheckoutStore {
  createConfirmation(record: OrderConfirmationRecord): Promise<OrderConfirmationRecord>;
  /**
   * Locks the confirmation row (Postgres `SELECT ... FOR UPDATE`), runs `fn`,
   * and commits or rolls back everything in one atomic database transaction.
   */
  withConfirmationLock<T>(
    confirmationId: string,
    fn: (tx: CheckoutTransactionContext) => Promise<T>,
  ): Promise<T>;
  withOrderLockForUser<T>(
    orderId: string,
    userId: string,
    fn: (tx: OrderLockContext) => Promise<T>,
  ): Promise<T>;
  listOrdersByUser(userId: string): Promise<OrderRecord[]>;
  getOrderByIdForUser(orderId: string, userId: string): Promise<OrderRecord | null>;
}

interface ConfirmationRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  cart_revision: number;
  items_snapshot: OrderSnapshotItem[];
  subtotal_paise: number;
  total_paise: number;
  eta_minutes: number;
  distance_km: number;
  travel_minutes: number;
  delivery_address: string | null;
  requires_high_value_approval: boolean;
  high_value_approval_step: number;
  expires_at: Date;
  consumed_at: Date | null;
  order_id: string | null;
}

interface OrderRow {
  items_snapshot: OrderSnapshotItem[];
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  confirmation_id: string;
  status: OrderStatus;
  delivery_address: string | null;
  city: string;
  subtotal_paise: number;
  total_paise: number;
  eta_minutes: number;
  distance_km: number;
  travel_minutes: number;
  created_at: Date;
  updated_at: Date;
  cancelled_at: Date | null;
  delivered_at: Date | null;
}

function mapConfirmation(row: ConfirmationRow): OrderConfirmationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    restaurantId: row.restaurant_id,
    cartRevision: row.cart_revision,
    itemsSnapshot: row.items_snapshot,
    subtotalPaise: row.subtotal_paise,
    totalPaise: row.total_paise,
    etaMinutes: row.eta_minutes,
    distanceKm: row.distance_km,
    travelMinutes: row.travel_minutes,
    deliveryAddress: row.delivery_address,
    requiresHighValueApproval: row.requires_high_value_approval,
    highValueApprovalStep: row.high_value_approval_step === 1 ? 1 : 0,
    expiresAt: new Date(row.expires_at),
    consumedAt: row.consumed_at ? new Date(row.consumed_at) : null,
    orderId: row.order_id,
  };
}

// Each order has a unique, immutable approved confirmation. Older snapshots
// predate line-level attribution and always belonged to the header restaurant.
const orderSelect = `SELECT orders.*, c.items_snapshot FROM orders
  JOIN order_confirmations c ON c.id = orders.confirmation_id`;

function mapOrder(row: OrderRow): OrderRecord {
  return {
    id: row.id,
    userId: row.user_id,
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    confirmationId: row.confirmation_id,
    status: row.status,
    deliveryAddress: row.delivery_address,
    city: row.city,
    subtotalPaise: row.subtotal_paise,
    totalPaise: row.total_paise,
    etaMinutes: row.eta_minutes,
    distanceKm: row.distance_km,
    travelMinutes: row.travel_minutes,
    items: row.items_snapshot.map(item => ({
      ...item,
      restaurantId: item.restaurantId ?? row.restaurant_id,
      restaurantName: item.restaurantName ?? row.restaurant_name,
    })),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    cancelledAt: row.cancelled_at ? new Date(row.cancelled_at) : null,
    deliveredAt: row.delivered_at ? new Date(row.delivered_at) : null,
  };
}

async function fetchOrderWithItems(client: pg.PoolClient | pg.Pool, orderId: string): Promise<OrderRecord | null> {
  const orderRes = await client.query<OrderRow>(
    `${orderSelect} WHERE orders.id = $1 LIMIT 1`,
    [orderId],
  );
  const row = orderRes.rows[0];
  if (!row) return null;
  return mapOrder(row);
}

export class PgCheckoutStore implements CheckoutStore {
  constructor(private readonly pool: pg.Pool) {}

  async createConfirmation(record: OrderConfirmationRecord): Promise<OrderConfirmationRecord> {
    await this.pool.query(
      `
      INSERT INTO order_confirmations (
        id, user_id, restaurant_id, cart_revision, items_snapshot,
        subtotal_paise, total_paise, eta_minutes, distance_km, travel_minutes,
        delivery_address, requires_high_value_approval, high_value_approval_step, expires_at
      )
      VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      `,
      [
        record.id,
        record.userId,
        record.restaurantId,
        record.cartRevision,
        JSON.stringify(record.itemsSnapshot),
        record.subtotalPaise,
        record.totalPaise,
        record.etaMinutes,
        record.distanceKm,
        record.travelMinutes,
        record.deliveryAddress,
        record.requiresHighValueApproval,
        record.highValueApprovalStep,
        record.expiresAt.toISOString(),
      ],
    );
    return record;
  }

  async withConfirmationLock<T>(
    confirmationId: string,
    fn: (tx: CheckoutTransactionContext) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const confRes = await client.query<ConfirmationRow>(
        `SELECT * FROM order_confirmations WHERE id = $1 FOR UPDATE`,
        [confirmationId],
      );
      const confirmation = confRes.rows[0] ? mapConfirmation(confRes.rows[0]) : null;

      const tx: CheckoutTransactionContext = {
        confirmation,
        async getCart(userId: string): Promise<PersistedCartState> {
          const cartRes = await client.query<{
            user_id: string;
            restaurant_id: string | null;
            revision: number;
            request_budget_paise: number | null;
            budget_exclusive: boolean;
            exclude_allergens: string[];
            request_diet: PersistedCartState["requestDiet"];
          }>(
            `SELECT user_id, restaurant_id, revision, request_budget_paise, budget_exclusive, exclude_allergens, request_diet FROM carts WHERE user_id = $1 FOR UPDATE`,
            [userId],
          );
          const cart = cartRes.rows[0];
          if (!cart) {
            return { userId, restaurantId: null, revision: 1, requestBudgetPaise: null, items: [] };
          }
          const itemsRes = await client.query<{ dish_id: string; quantity: number }>(
            `SELECT dish_id, quantity FROM cart_items WHERE cart_user_id = $1 ORDER BY dish_id ASC FOR UPDATE`,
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
            items: itemsRes.rows.map((r) => ({ dishId: r.dish_id, quantity: r.quantity })),
          };
        },
        async getOrderById(orderId: string) {
          return fetchOrderWithItems(client, orderId);
        },
        async advanceHighValueStep(id: string) {
          await client.query(
            `UPDATE order_confirmations SET high_value_approval_step = 1 WHERE id = $1`,
            [id],
          );
        },
        async createOrderConsumeAndClearCart({ confirmationId: cid, order, consumedAt, nextCartRevision }) {
          const orderId = randomUUID();
          const nowIso = consumedAt.toISOString();

          await client.query(
            `
            INSERT INTO orders (
              id, user_id, restaurant_id, restaurant_name, confirmation_id, status,
              delivery_address, city, subtotal_paise, total_paise, eta_minutes,
              distance_km, travel_minutes, created_at, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)
            `,
            [
              orderId,
              order.userId,
              order.restaurantId,
              order.restaurantName,
              cid,
              order.status,
              order.deliveryAddress,
              order.city,
              order.subtotalPaise,
              order.totalPaise,
              order.etaMinutes,
              order.distanceKm,
              order.travelMinutes,
              nowIso,
            ],
          );

          for (const item of order.items) {
            await client.query(
              `
              INSERT INTO order_items (
                id, order_id, dish_id, dish_name, quantity, unit_price_paise, line_total_paise
              )
              VALUES ($1, $2, $3, $4, $5, $6, $7)
              `,
              [
                randomUUID(),
                orderId,
                item.dishId,
                item.dishName,
                item.quantity,
                item.unitPricePaise,
                item.lineTotalPaise,
              ],
            );
          }

          await client.query(
            `
            INSERT INTO order_events (id, order_id, status, occurred_at)
            VALUES ($1, $2, 'PLACED', $3)
            ON CONFLICT (order_id, status) DO NOTHING
            `,
            [randomUUID(), orderId, nowIso],
          );

          await client.query(
            `
            UPDATE order_confirmations
            SET consumed_at = $2, order_id = $3
            WHERE id = $1
            `,
            [cid, nowIso, orderId],
          );

          await client.query(`DELETE FROM cart_items WHERE cart_user_id = $1`, [order.userId]);
          await client.query(
            `
            UPDATE carts
            SET restaurant_id = NULL, request_budget_paise = NULL, budget_exclusive = FALSE,
                exclude_allergens = '{}', request_diet = NULL, revision = $2, updated_at = $3
            WHERE user_id = $1
            `,
            [order.userId, nextCartRevision, nowIso],
          );

          return {
            ...order,
            id: orderId,
            createdAt: consumedAt,
            updatedAt: consumedAt,
            cancelledAt: null,
            deliveredAt: null,
          };
        },
      };

      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async withOrderLockForUser<T>(
    orderId: string,
    userId: string,
    fn: (tx: OrderLockContext) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const orderRes = await client.query<OrderRow>(
        `${orderSelect} WHERE orders.id = $1 AND orders.user_id = $2 FOR UPDATE OF orders`,
        [orderId, userId],
      );
      const row = orderRes.rows[0];
      let currentOrder = row ? mapOrder(row) : null;

      const tx: OrderLockContext = {
        order: currentOrder,
        async syncProgress({ status, events, deliveredAt, updatedAt }) {
          if (!currentOrder) throw new Error("Cannot update missing order");
          for (const ev of events) {
            await client.query(
              `
              INSERT INTO order_events (id, order_id, status, occurred_at)
              VALUES ($1, $2, $3, $4)
              ON CONFLICT (order_id, status) DO NOTHING
              `,
              [randomUUID(), currentOrder.id, ev.status, ev.occurredAt.toISOString()],
            );
          }
          await client.query(
            `
            UPDATE orders
            SET status = $2,
                delivered_at = COALESCE(delivered_at, $3),
                updated_at = $4
            WHERE id = $1
            `,
            [
              currentOrder.id,
              status,
              deliveredAt ? deliveredAt.toISOString() : null,
              updatedAt.toISOString(),
            ],
          );
          currentOrder = {
            ...currentOrder,
            status,
            deliveredAt: currentOrder.deliveredAt ?? deliveredAt,
            updatedAt,
          };
          return currentOrder;
        },
        async markCancelled({ cancelledAt, events }) {
          if (!currentOrder) throw new Error("Cannot cancel missing order");
          for (const ev of events) {
            await client.query(
              `
              INSERT INTO order_events (id, order_id, status, occurred_at)
              VALUES ($1, $2, $3, $4)
              ON CONFLICT (order_id, status) DO NOTHING
              `,
              [randomUUID(), currentOrder.id, ev.status, ev.occurredAt.toISOString()],
            );
          }
          await client.query(
            `
            UPDATE orders
            SET status = 'CANCELLED',
                cancelled_at = $2,
                updated_at = $2
            WHERE id = $1
            `,
            [currentOrder.id, cancelledAt.toISOString()],
          );
          currentOrder = {
            ...currentOrder,
            status: "CANCELLED",
            cancelledAt,
            updatedAt: cancelledAt,
          };
          return currentOrder;
        },
      };

      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listOrdersByUser(userId: string): Promise<OrderRecord[]> {
    const ordersRes = await this.pool.query<OrderRow>(
      `${orderSelect} WHERE orders.user_id = $1 ORDER BY orders.created_at DESC`,
      [userId],
    );
    if (ordersRes.rows.length === 0) return [];
    return ordersRes.rows.map(mapOrder);
  }

  async getOrderByIdForUser(orderId: string, userId: string): Promise<OrderRecord | null> {
    const order = await fetchOrderWithItems(this.pool, orderId);
    if (!order || order.userId !== userId) return null;
    return order;
  }
}
