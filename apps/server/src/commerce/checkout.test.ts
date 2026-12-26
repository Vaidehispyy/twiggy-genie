import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { UserProfileView } from "../auth/store.js";
import type { DishRecord, RestaurantRecord } from "../db/catalogue.js";
import { CONFIRMATION_TTL_MS } from "../domain/constants.js";
import { CartService } from "./cart-service.js";
import { emptyCartState, type CartStore, type PersistedCartState } from "./cart-store.js";
import { CheckoutError, CheckoutService } from "./checkout-service.js";
import type {
  CheckoutStore,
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
  setRaw(state: PersistedCartState) {
    this.carts.set(state.userId, this.clone(state));
  }
}

class MemoryCheckoutStore implements CheckoutStore {
  private confirmations = new Map<string, OrderConfirmationRecord>();
  private orders = new Map<string, OrderRecord>();
  private locks = new Map<string, Promise<void>>();

  private cloneConf(c: OrderConfirmationRecord): OrderConfirmationRecord {
    return { ...c, itemsSnapshot: c.itemsSnapshot.map((i) => ({ ...i })) };
  }
  private cloneOrder(o: OrderRecord): OrderRecord {
    return { ...o, items: o.items.map((i) => ({ ...i })) };
  }

  countOrders(): number {
    return this.orders.size;
  }

  async createConfirmation(record: OrderConfirmationRecord) {
    this.confirmations.set(record.id, this.cloneConf(record));
    return this.cloneConf(record);
  }

  async withConfirmationLock<T>(
    confirmationId: string,
    fn: Parameters<CheckoutStore["withConfirmationLock"]>[1],
  ): Promise<T> {
    // Serialize calls per confirmationId just like Postgres `SELECT ... FOR UPDATE`.
    const prev = this.locks.get(confirmationId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(confirmationId, prev.then(() => current));
    await prev;

    try {
      const conf = this.confirmations.get(confirmationId) ?? null;
      const result = await fn({
        confirmation: conf ? this.cloneConf(conf) : null,
        getCart: async (userId) => this.cartsRef.getCart(userId),
        getOrderById: async (orderId) => {
          const o = this.orders.get(orderId);
          return o ? this.cloneOrder(o) : null;
        },
        advanceHighValueStep: async (id) => {
          const c = this.confirmations.get(id);
          if (c) c.highValueApprovalStep = 1;
        },
        createOrderConsumeAndClearCart: async ({ confirmationId: cid, order, consumedAt, nextCartRevision }) => {
          // Enforce DB-equivalent uniqueness on confirmationId
          for (const existing of this.orders.values()) {
            if (existing.confirmationId === cid) {
              throw new Error(`duplicate confirmation_id: ${cid}`);
            }
          }
          // Brief yield to maximize interleaving pressure in concurrency tests
          await new Promise((r) => setTimeout(r, 10));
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
          this.cartsRef.setRaw({
            userId: order.userId,
            restaurantId: null,
            revision: nextCartRevision,
            requestBudgetPaise: null,
            items: [],
          });
          return this.cloneOrder(saved);
        },
      });
      return result as T;
    } finally {
      release();
    }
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
    return [...this.orders.values()]
      .filter((o) => o.userId === userId)
      .map((o) => this.cloneOrder(o));
  }

  async getOrderByIdForUser(orderId: string, userId: string) {
    const o = this.orders.get(orderId);
    return o && o.userId === userId ? this.cloneOrder(o) : null;
  }

  constructor(private readonly cartsRef: MemoryCartStore) {}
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
    {
      id: "D_EXACT_2000",
      restaurantId: "R085",
      name: "Family Thali (Exact 2000)",
      vegType: "veg",
      jainFriendly: true,
      spiceLevel: 2,
      allergens: [],
      pricePaise: 200000, // exactly ₹2,000.00
      prepMinutes: 20,
      rating: 4.8,
    },
    {
      id: "D_OVER_2000",
      restaurantId: "R085",
      name: "Grand Thali (2000.01)",
      vegType: "veg",
      jainFriendly: true,
      spiceLevel: 2,
      allergens: [],
      pricePaise: 200001, // ₹2,000.01
      prepMinutes: 20,
      rating: 4.8,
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
  const checkoutStore = new MemoryCheckoutStore(cartStore);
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
    diet: "veg",
    allergens: [],
    defaultBudgetPaise: 100000,
    defaultBudgetRupees: 1000,
  };

  return { restaurants, dishes, cartStore, checkoutStore, cartService, checkoutService, userA, userB };
}

test("mixed cart caps are exact in paise and a closed second kitchen preserves the entire approved cart", async () => {
  const { restaurants, dishes, cartService, checkoutService, checkoutStore, userA } = makeFixture();
  restaurants.push({ ...restaurants[0], id: "R002", name: "Second Kitchen", openHours: "10:00-19:01" });
  const extra = { ...dishes[0], restaurantId: "R002", id: "second", name: "Rice", pricePaise: 272801 };
  dishes.push(extra);
  const now = new Date("2026-12-21T13:30:00Z"); // 19:00 IST
  const original = await cartService.addItem(userA, { dishId: "D2114", requestBudgetPaise: 300000 }, { now });
  const add = () => cartService.addItem(userA, { dishId: extra.id }, { now });
  await assert.rejects(add, { code: "REQUEST_BUDGET_EXCEEDED", message: /₹3000\.01/ });
  assert.deepEqual(await cartService.viewCart(userA), original);
  extra.pricePaise--;
  const mixed = await add();
  assert.equal(mixed.subtotalPaise, 300000);
  const preview = await checkoutService.previewOrder(userA, { now });
  assert.equal(preview.items.length, 2);
  const confirmationId = preview.confirmationId;
  await assert.rejects(checkoutService.placeOrder(userA, { confirmationId }, { now }),
    { code: "HIGH_VALUE_CONFIRMATION_REQUIRED" });
  await assert.rejects(checkoutService.placeOrder(userA, { confirmationId, confirmHighValue: true },
    { now: new Date(now.getTime() + 60000) }), { code: "RESTAURANT_CLOSED", message: /Second Kitchen.*Rice/ });
  assert.equal(checkoutStore.countOrders(), 0);
  assert.deepEqual(await cartService.viewCart(userA), mixed);
  restaurants[1].isOpen = false;
  await assert.rejects(cartService.addItem(userA, { dishId: extra.id }), { code: "RESTAURANT_CLOSED" });
  const edited = await cartService.removeItem(userA, { dishId: extra.id });
  assert.deepEqual(edited.items, original.items);
  assert.equal(edited.restaurantId, "R085");
});

test("strict under ₹300, delivery, diet and allergen failures preserve the first restaurant", async () => {
  const { restaurants, dishes, cartService, userA } = makeFixture();
  const second = { ...restaurants[0], id: "R002", name: "Second Kitchen" };
  restaurants.push(second);
  const extra = { ...dishes[0], restaurantId: second.id, id: "second", pricePaise: 2800 };
  dishes.push(extra);
  const before = await cartService.addItem(userA, { dishId: "D2114", requestBudgetPaise: 30000, budgetExclusive: true });
  const add = (maxEtaMinutes?: number) => cartService.addItem(userA, { dishId: extra.id, maxEtaMinutes });
  await assert.rejects(add(), { code: "REQUEST_BUDGET_EXCEEDED" });
  extra.pricePaise--;
  await assert.rejects(add(1), { code: "DELIVERY_UNAVAILABLE" });
  second.city = "Mumbai";
  await assert.rejects(add(), { code: "DELIVERY_UNAVAILABLE" });
  second.city = "Bengaluru";
  extra.vegType = "nonveg";
  await assert.rejects(add(), { code: "DIET_VIOLATION" });
  extra.vegType = "veg";
  extra.allergens = ["peanut"];
  await assert.rejects(add(), { code: "ALLERGEN_CONFLICT" });
  assert.deepEqual(await cartService.viewCart(userA), before);
  extra.allergens = [];
  assert.equal((await add()).subtotalPaise, 29999);
  await cartService.setRequestBudget(userA, 40000);
  const doubled = await add();
  assert.equal(doubled.items.length, 2);
  assert.equal(doubled.items.find(i => i.dishId === extra.id)?.quantity, 2);
  second.isOpen = false;
  const reduced = await cartService.setQuantity(userA, { dishId: extra.id, quantity: 1 });
  assert.equal(reduced.subtotalPaise, 29999);
});

test("normal placement, item price snapshot, cart clearing, and lost-response idempotent retry", async () => {
  const { dishes, cartService, checkoutService, checkoutStore, userA } = makeFixture();
  const t0 = new Date("2026-12-21T13:30:00Z");

  await cartService.addItem(userA, { dishId: "D2114", quantity: 2 }, { now: t0 });
  const preview = await checkoutService.previewOrder(userA, { now: t0 });

  assert.ok(preview.confirmationId.startsWith("cf_"));
  assert.equal(preview.totalPaise, 54400);
  assert.equal(preview.requiresHighValueApproval, false);
  assert.equal(preview.cartRevision, 2);

  const placed = await checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId }, { now: t0 });
  assert.equal(placed.idempotentReplay, false);
  assert.equal(placed.order.status, "PLACED");
  assert.equal(placed.order.totalPaise, 54400);
  assert.equal(placed.order.items[0].unitPricePaise, 27200);
  assert.equal(checkoutStore.countOrders(), 1);

  // Cart is cleared after placement
  const cartAfter = await cartService.viewCart(userA);
  assert.equal(cartAfter.itemCount, 0);
  assert.equal(cartAfter.revision, 3);

  // Mutating live catalogue price does NOT alter the saved order snapshot
  dishes[0].pricePaise = 99900;
  const retry = await checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId }, { now: t0 });
  assert.equal(retry.idempotentReplay, true);
  assert.equal(retry.order.orderId, placed.order.orderId);
  assert.equal(retry.order.totalPaise, 54400);
  assert.equal(checkoutStore.countOrders(), 1);
  await assert.rejects(
    () => checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId },
      { now: new Date(t0.getTime() + CONFIRMATION_TTL_MS) }),
    (err: unknown) => err instanceof CheckoutError && err.code === "CONFIRMATION_EXPIRED",
  );
  assert.equal(checkoutStore.countOrders(), 1);
});

test("rejects missing ID, expired ID, another user's ID, changed cart, and restaurant closing after preview", async () => {
  const { restaurants, cartService, checkoutService, checkoutStore, userA, userB } = makeFixture();
  const t0 = new Date("2026-12-21T13:30:00Z");

  // Missing ID
  await assert.rejects(
    () => checkoutService.placeOrder(userA, { confirmationId: "" }, { now: t0 }),
    (err: unknown) => err instanceof CheckoutError && err.code === "MISSING_CONFIRMATION_ID",
  );

  await cartService.addItem(userA, { dishId: "D2114", quantity: 1 }, { now: t0 });
  const preview = await checkoutService.previewOrder(userA, { now: t0 });

  // Expired ID
  const afterExpiry = new Date(t0.getTime() + CONFIRMATION_TTL_MS + 1000);
  await assert.rejects(
    () => checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId }, { now: afterExpiry }),
    (err: unknown) => err instanceof CheckoutError && err.code === "CONFIRMATION_EXPIRED",
  );

  // Another user's confirmation ID
  await assert.rejects(
    () => checkoutService.placeOrder(userB, { confirmationId: preview.confirmationId }, { now: t0 }),
    (err: unknown) => err instanceof CheckoutError && err.code === "CONFIRMATION_NOT_FOUND",
  );

  // Restaurant closes after preview
  restaurants[0].isOpen = false;
  await assert.rejects(
    () => checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId }, { now: t0 }),
    (err: unknown) => err instanceof CheckoutError && err.code === "RESTAURANT_CLOSED",
  );
  restaurants[0].isOpen = true;
  assert.equal(checkoutStore.countOrders(), 0);

  // Cart changes after preview -> NEW_PREVIEW_REQUIRED
  await cartService.setQuantity(userA, { dishId: "D2114", quantity: 2 }, { now: t0 });
  await assert.rejects(
    () => checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId }, { now: t0 }),
    (err: unknown) =>
      err instanceof CheckoutError &&
      err.code === "NEW_PREVIEW_REQUIRED" &&
      err.details?.requiresNewPreview === true &&
      err.details?.previewRevision === 2 &&
      err.details?.currentRevision === 3,
  );
});

test("offsetting price changes cannot replace the approved line prices", async () => {
  const { dishes, cartService, checkoutService, checkoutStore, userA } = makeFixture();
  await cartService.addItem(userA, { dishId: "D2114" });
  await cartService.addItem(userA, { dishId: "D_EXACT_2000" });
  const { confirmationId } = await checkoutService.previewOrder(userA);
  dishes[0].pricePaise++;
  dishes.find(d => d.id === "D_EXACT_2000")!.pricePaise--;
  await assert.rejects(() => checkoutService.placeOrder(userA, { confirmationId }),
    (err: unknown) => err instanceof CheckoutError && err.code === "NEW_PREVIEW_REQUIRED");
  assert.equal(checkoutStore.countOrders(), 0);
});

test("exactly ₹2,000 uses ordinary single-step approval; ₹2,000.01 requires two distinct approvals", async () => {
  const { cartService, checkoutService, checkoutStore, userA } = makeFixture();
  const t0 = new Date("2026-12-21T13:30:00Z");

  // EXACTLY ₹2,000 (200000 paise) -> single step!
  await cartService.addItem(userA, { dishId: "D_EXACT_2000", quantity: 1 }, { now: t0 });
  const p2000 = await checkoutService.previewOrder(userA, { now: t0 });
  assert.equal(p2000.totalPaise, 200000);
  assert.equal(p2000.requiresHighValueApproval, false);

  const o2000 = await checkoutService.placeOrder(userA, { confirmationId: p2000.confirmationId }, { now: t0 });
  assert.equal(o2000.order.totalPaise, 200000);
  assert.equal(checkoutStore.countOrders(), 1);

  // ₹2,000.01 (200001 paise) -> MUST require two distinct calls!
  await cartService.addItem(userA, { dishId: "D_OVER_2000", quantity: 1 }, { now: t0 });
  const pOver = await checkoutService.previewOrder(userA, { now: t0 });
  assert.equal(pOver.totalPaise, 200001);
  assert.equal(pOver.requiresHighValueApproval, true);
  assert.equal(pOver.highValueApprovalStep, 0);

  // Even if caller passes confirmHighValue: true on the FIRST call, still MUST stop at step 1!
  await assert.rejects(
    () =>
      checkoutService.placeOrder(
        userA,
        { confirmationId: pOver.confirmationId, confirmHighValue: true },
        { now: t0 },
      ),
    (err: unknown) =>
      err instanceof CheckoutError &&
      err.code === "HIGH_VALUE_CONFIRMATION_REQUIRED" &&
      err.details?.orderCreated === false &&
      err.details?.highValueApprovalStep === 1,
  );
  assert.equal(checkoutStore.countOrders(), 1);

  // Calling a second time WITHOUT confirmHighValue: true still refuses
  await assert.rejects(
    () => checkoutService.placeOrder(userA, { confirmationId: pOver.confirmationId }, { now: t0 }),
    (err: unknown) =>
      err instanceof CheckoutError &&
      err.code === "HIGH_VALUE_CONFIRMATION_REQUIRED" &&
      err.details?.orderCreated === false,
  );
  assert.equal(checkoutStore.countOrders(), 1);

  // Second distinct approval WITH confirmHighValue: true succeeds!
  const oOver = await checkoutService.placeOrder(
    userA,
    { confirmationId: pOver.confirmationId, confirmHighValue: true },
    { now: t0 },
  );
  assert.equal(oOver.order.totalPaise, 200001);
  assert.equal(checkoutStore.countOrders(), 2);
});

test("two simultaneous placements using the same preview produce at most one order", async () => {
  const { cartService, checkoutService, checkoutStore, userA } = makeFixture();
  const t0 = new Date("2026-12-21T13:30:00Z");

  await cartService.addItem(userA, { dishId: "D2114", quantity: 1 }, { now: t0 });
  const preview = await checkoutService.previewOrder(userA, { now: t0 });

  const ordersBefore = checkoutStore.countOrders();
  const [r1, r2] = await Promise.all([
    checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId }, { now: t0 }),
    checkoutService.placeOrder(userA, { confirmationId: preview.confirmationId }, { now: t0 }),
  ]);
  const ordersAfter = checkoutStore.countOrders();

  assert.equal(ordersBefore, 0);
  assert.equal(ordersAfter, 1);
  assert.equal(r1.order.orderId, r2.order.orderId);
  assert.deepEqual(
    [r1.idempotentReplay, r2.idempotentReplay].sort(),
    [false, true],
  );
});
