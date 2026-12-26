import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { UserProfileView } from "../auth/store.js";
import type { DishRecord, RestaurantRecord } from "../db/catalogue.js";
import { CartService } from "./cart-service.js";
import { emptyCartState, type CartStore, type PersistedCartState } from "./cart-store.js";
import { CheckoutError, CheckoutService } from "./checkout-service.js";
import type {
  CheckoutStore,
  CheckoutTransactionContext,
  OrderConfirmationRecord,
  OrderLockContext,
  OrderRecord,
} from "./checkout-store.js";
import { CITY_DEFAULT_COORDS } from "./eta.js";
import type { CatalogueStore } from "./store.js";

class MemoryCartStore implements CartStore {
  private carts = new Map<string, PersistedCartState>();
  private clone(s: PersistedCartState): PersistedCartState {
    return { ...s, items: s.items.map((i) => ({ ...i })) };
  }
  async getCart(userId: string) {
    return this.clone(this.carts.get(userId) ?? emptyCartState(userId));
  }
  async updateCartAtomically<T>(
    userId: string,
    mutate: (current: PersistedCartState) => Promise<{ next: PersistedCartState; result: T }>,
  ): Promise<T> {
    const { next, result } = await mutate(this.clone(this.carts.get(userId) ?? emptyCartState(userId)));
    this.carts.set(userId, this.clone(next));
    return result;
  }
  setRaw(s: PersistedCartState) {
    this.carts.set(s.userId, this.clone(s));
  }
}

class MemoryTrackingCheckoutStore implements CheckoutStore {
  private confirmations = new Map<string, OrderConfirmationRecord>();
  private orders = new Map<string, OrderRecord>();
  constructor(private readonly carts: MemoryCartStore) {}

  private cloneOrder(o: OrderRecord): OrderRecord {
    return { ...o, items: o.items.map((i) => ({ ...i })) };
  }

  async createConfirmation(record: OrderConfirmationRecord) {
    this.confirmations.set(record.id, { ...record, itemsSnapshot: [...record.itemsSnapshot] });
    return record;
  }

  async withConfirmationLock<T>(
    confirmationId: string,
    fn: (tx: CheckoutTransactionContext) => Promise<T>,
  ): Promise<T> {
    const conf = this.confirmations.get(confirmationId) ?? null;
    return fn({
      confirmation: conf ? { ...conf, itemsSnapshot: [...conf.itemsSnapshot] } : null,
      getCart: (uid) => this.carts.getCart(uid),
      getOrderById: async (oid) => {
        const o = this.orders.get(oid);
        return o ? this.cloneOrder(o) : null;
      },
      advanceHighValueStep: async (id) => {
        const c = this.confirmations.get(id);
        if (c) c.highValueApprovalStep = 1;
      },
      createOrderConsumeAndClearCart: async ({ confirmationId: cid, order, consumedAt, nextCartRevision }) => {
        const orderId = randomUUID();
        const saved: OrderRecord = {
          ...order,
          id: orderId,
          items: order.items.map((i) => ({ ...i })),
          createdAt: consumedAt,
          updatedAt: consumedAt,
          cancelledAt: null,
          deliveredAt: null,
        };
        this.orders.set(orderId, saved);
        const c = this.confirmations.get(cid);
        if (c) {
          c.consumedAt = consumedAt;
          c.orderId = orderId;
        }
        this.carts.setRaw({
          userId: order.userId,
          restaurantId: null,
          revision: nextCartRevision,
          requestBudgetPaise: null,
          items: [],
        });
        return this.cloneOrder(saved);
      },
    });
  }

  async withOrderLockForUser<T>(
    orderId: string,
    userId: string,
    fn: (tx: OrderLockContext) => Promise<T>,
  ): Promise<T> {
    const existing = this.orders.get(orderId);
    const owned = existing && existing.userId === userId ? existing : null;
    return fn({
      order: owned ? this.cloneOrder(owned) : null,
      syncProgress: async ({ status, deliveredAt, updatedAt }) => {
        if (!owned) throw new Error("missing order");
        owned.status = status;
        owned.deliveredAt = owned.deliveredAt ?? deliveredAt;
        owned.updatedAt = updatedAt;
        return this.cloneOrder(owned);
      },
      markCancelled: async ({ cancelledAt }) => {
        if (!owned) throw new Error("missing order");
        owned.status = "CANCELLED";
        owned.cancelledAt = cancelledAt;
        owned.updatedAt = cancelledAt;
        return this.cloneOrder(owned);
      },
    });
  }

  async listOrdersByUser(userId: string) {
    return [...this.orders.values()].filter((o) => o.userId === userId).map((o) => this.cloneOrder(o));
  }

  async getOrderByIdForUser(orderId: string, userId: string) {
    const o = this.orders.get(orderId);
    return o && o.userId === userId ? this.cloneOrder(o) : null;
  }
}

function makeFixture() {
  const restaurants: RestaurantRecord[] = [
    {
      id: "R085",
      name: "Sweet Corner 85",
      city: "Bengaluru",
      cuisine: "South Indian",
      description: "Fresh food",
      lat: CITY_DEFAULT_COORDS.Bengaluru.lat,
      lng: CITY_DEFAULT_COORDS.Bengaluru.lng,
      rating: 4.6,
      openHours: "10:00-23:00",
      isOpen: true,
      priceBand: 2,
    },
  ];
  const dishes: DishRecord[] = [
    {
      id: "D2114",
      restaurantId: "R085",
      name: "Mysore Masala Dosa (Regular)",
      vegType: "veg",
      jainFriendly: false,
      spiceLevel: 4,
      allergens: [],
      pricePaise: 27200,
      prepMinutes: 12,
      rating: 4.7,
    },
  ];
  const catalogue: CatalogueStore = {
    async listRestaurants() {
      return restaurants;
    },
    async getRestaurantById(id) {
      return restaurants.find((r) => r.id === id) ?? null;
    },
    async listDishesByRestaurantIds(ids) {
      const s = new Set(ids);
      return dishes.filter((d) => s.has(d.restaurantId));
    },
    async getDishesByIds(ids) {
      const s = new Set(ids);
      return dishes.filter((d) => s.has(d.id));
    },
  };
  const cartStore = new MemoryCartStore();
  const checkoutStore = new MemoryTrackingCheckoutStore(cartStore);
  const cartService = new CartService(cartStore, catalogue);
  const checkoutService = new CheckoutService(cartStore, checkoutStore, catalogue);

  const userA: UserProfileView = {
    id: randomUUID(),
    email: "a@example.com",
    isEval: true,
    name: "Asha",
    address: "12 MG Road, Bengaluru",
    city: "Bengaluru",
    diet: "veg",
    allergens: ["peanut"],
    defaultBudgetPaise: 50000,
    defaultBudgetRupees: 500,
  };
  const userB: UserProfileView = {
    id: randomUUID(),
    email: "b@example.com",
    isEval: true,
    name: "Ravi",
    address: "99 Indiranagar, Bengaluru",
    city: "Bengaluru",
    diet: "nonveg",
    allergens: [],
    defaultBudgetPaise: 100000,
    defaultBudgetRupees: 1000,
  };
  return { cartService, checkoutService, userA, userB };
}

function addSeconds(base: Date, seconds: number): Date {
  return new Date(base.getTime() + seconds * 1000);
}

test("order progresses through full lifecycle via controllable clock and survives skipped polls (restart-safe)", async () => {
  const { cartService, checkoutService, userA } = makeFixture();
  const t0 = new Date("2026-12-21T13:30:00Z");

  await cartService.addItem(userA, { dishId: "D2114", quantity: 1 }, { now: t0 });
  const preview = await checkoutService.previewOrder(userA, { now: t0 });
  const { order } = await checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId }, { now: t0 });

  assert.equal((await checkoutService.trackOrder(userA, order.orderId, { now: addSeconds(t0, 0) })).status, "PLACED");
  assert.equal((await checkoutService.trackOrder(userA, order.orderId, { now: addSeconds(t0, 30) })).status, "ACCEPTED");
  assert.equal((await checkoutService.trackOrder(userA, order.orderId, { now: addSeconds(t0, 60) })).status, "PREPARING");
  assert.equal((await checkoutService.trackOrder(userA, order.orderId, { now: addSeconds(t0, 120) })).status, "OUT_FOR_DELIVERY");

  const delivered = await checkoutService.trackOrder(userA, order.orderId, { now: addSeconds(t0, 180) });
  assert.equal(delivered.status, "DELIVERED");
  assert.equal(delivered.canCancel, false);
  assert.ok(delivered.deliveredAt);
  assert.deepEqual(
    delivered.timeline.map((e) => e.status),
    ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"],
  );
});

test("successful cancellation in ACCEPTED stays CANCELLED forever, late cancellation in PREPARING is rejected, and other user is blocked", async () => {
  const { cartService, checkoutService, userA, userB } = makeFixture();
  const t0 = new Date("2026-12-21T13:30:00Z");

  // Order 1: cancel at +40s (ACCEPTED)
  await cartService.addItem(userA, { dishId: "D2114", quantity: 1 }, { now: t0 });
  const p1 = await checkoutService.previewOrder(userA, { now: t0 });
  const { order: o1 } = await checkoutService.placeOrder(userA, { confirmationId: p1.confirmationId }, { now: t0 });

  const cancelled = await checkoutService.cancelOrder(userA, o1.orderId, { now: addSeconds(t0, 40) });
  assert.equal(cancelled.alreadyCancelled, false);
  assert.equal(cancelled.order.status, "CANCELLED");
  assert.equal(cancelled.order.canCancel, false);
  assert.ok(cancelled.order.cancelledAt);

  // Even 10 minutes later, cancelled order MUST stay CANCELLED
  const trackedLater = await checkoutService.trackOrder(userA, o1.orderId, { now: addSeconds(t0, 600) });
  assert.equal(trackedLater.status, "CANCELLED");
  assert.equal(trackedLater.deliveredAt, null);

  // Order 2: attempt cancel at +70s (PREPARING) without prior trackOrder call
  await cartService.addItem(userA, { dishId: "D2114", quantity: 1 }, { now: t0 });
  const p2 = await checkoutService.previewOrder(userA, { now: t0 });
  const { order: o2 } = await checkoutService.placeOrder(userA, { confirmationId: p2.confirmationId }, { now: t0 });

  await assert.rejects(
    () => checkoutService.cancelOrder(userA, o2.orderId, { now: addSeconds(t0, 70) }),
    (err: unknown) =>
      err instanceof CheckoutError &&
      err.code === "CANCELLATION_NOT_ALLOWED" &&
      err.details?.currentStatus === "PREPARING",
  );

  // User B cannot discover, track, or cancel User A's order
  await assert.rejects(
    () => checkoutService.trackOrder(userB, o2.orderId, { now: addSeconds(t0, 70) }),
    (err: unknown) => err instanceof CheckoutError && err.code === "ORDER_NOT_FOUND",
  );
  await assert.rejects(
    () => checkoutService.cancelOrder(userB, o2.orderId, { now: addSeconds(t0, 10) }),
    (err: unknown) => err instanceof CheckoutError && err.code === "ORDER_NOT_FOUND",
  );
  assert.equal(await checkoutService.getOrder(userB, o2.orderId), null);
});
