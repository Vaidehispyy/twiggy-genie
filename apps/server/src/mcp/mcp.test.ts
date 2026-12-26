import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../app.js";
import {
  DuplicateEmailError,
  type CreateUserInput,
  type ResolvedAuthToken,
  type StoredUserCredentials,
  type UpdateProfileInput,
  type UserProfileView,
  type UserStore,
} from "../auth/store.js";
import { CartService } from "../commerce/cart-service.js";
import { emptyCartState, type CartStore, type PersistedCartState } from "../commerce/cart-store.js";
import { CheckoutService } from "../commerce/checkout-service.js";
import type {
  CheckoutStore,
  CheckoutTransactionContext,
  OrderConfirmationRecord,
  OrderLockContext,
  OrderRecord,
} from "../commerce/checkout-store.js";
import type { CatalogueStore } from "../commerce/store.js";
import { CommerceService } from "../commerce/service.js";
import { validateAndNormalizeCatalogue, type DishRecord, type RestaurantRecord } from "../db/catalogue.js";
import { AUTH_TOKEN_TTL_MS, paiseToRupees } from "../domain/constants.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
const rawDir = path.join(repoRoot, "data/raw/twiggy_genie_v1");

const EXPECTED_TOOLS = [
  "add_to_cart",
  "cancel_order",
  "get_menu",
  "place_order",
  "preview_order",
  "search_restaurants",
  "track_order",
  "view_cart",
];

class MemoryUserStore implements UserStore {
  private users = new Map<string, { creds: StoredUserCredentials; profile: UserProfileView }>();
  private emails = new Map<string, string>();
  private tokens = new Map<string, { id: string; userId: string; expiresAt: number; revoked: boolean }>();

  async createUserWithProfile(input: CreateUserInput): Promise<UserProfileView> {
    if (this.emails.has(input.email)) throw new DuplicateEmailError();
    const id = randomUUID();
    const profile: UserProfileView = {
      id,
      email: input.email,
      isEval: input.isEval,
      name: input.name,
      address: input.address,
      city: input.city,
      diet: input.diet,
      allergens: [...input.allergens],
      defaultBudgetPaise: input.defaultBudgetPaise,
      defaultBudgetRupees:
        input.defaultBudgetPaise === null ? null : paiseToRupees(input.defaultBudgetPaise),
    };
    this.users.set(id, {
      creds: { id, email: input.email, passwordHash: input.passwordHash, isEval: input.isEval },
      profile,
    });
    this.emails.set(input.email, id);
    return profile;
  }
  async findCredentialsByEmail(email: string) {
    const id = this.emails.get(email);
    return id ? (this.users.get(id)?.creds ?? null) : null;
  }
  async getUserProfile(userId: string) {
    return this.users.get(userId)?.profile ?? null;
  }
  async updateProfile(userId: string, patch: UpdateProfileInput) {
    const entry = this.users.get(userId);
    if (!entry) return null;
    Object.assign(entry.profile, patch);
    return { ...entry.profile };
  }
  async createAuthToken(userId: string, tokenHash: string, expiresAt = new Date(Date.now() + AUTH_TOKEN_TTL_MS)) {
    const id = randomUUID();
    this.tokens.set(tokenHash, { id, userId, expiresAt: expiresAt.getTime(), revoked: false });
    return { tokenId: id };
  }
  async resolveAuthToken(tokenHash: string): Promise<ResolvedAuthToken | null> {
    const t = this.tokens.get(tokenHash);
    if (!t || t.revoked || t.expiresAt <= Date.now()) return null;
    const entry = this.users.get(t.userId);
    return entry ? { tokenId: t.id, user: { ...entry.profile } } : null;
  }
  async revokeAuthToken(tokenId: string) {
    for (const t of this.tokens.values()) if (t.id === tokenId) t.revoked = true;
  }
}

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

class MemoryCheckoutStore implements CheckoutStore {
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

class MemoryCatalogueStore implements CatalogueStore {
  constructor(
    private readonly restaurants: RestaurantRecord[],
    private readonly dishes: DishRecord[],
  ) {}
  async listRestaurants(filters?: { city?: string; cuisine?: string }) {
    return this.restaurants.filter((r) => {
      if (filters?.city && r.city.toLowerCase() !== filters.city.toLowerCase()) return false;
      if (filters?.cuisine && r.cuisine.toLowerCase() !== filters.cuisine.toLowerCase()) return false;
      return true;
    });
  }
  async getRestaurantById(id: string) {
    return this.restaurants.find((r) => r.id === id) ?? null;
  }
  async listDishesByRestaurantIds(ids: string[]) {
    const s = new Set(ids);
    return this.dishes.filter((d) => s.has(d.restaurantId));
  }
  async getDishesByIds(ids: string[]) {
    const s = new Set(ids);
    return this.dishes.filter((d) => s.has(d.id));
  }
}

let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let baseUrl = "";

before(async () => {
  const rawRestaurants = JSON.parse(await readFile(path.join(rawDir, "restaurants.json"), "utf8"));
  const rawDishes = JSON.parse(await readFile(path.join(rawDir, "dishes.json"), "utf8"));
  const { restaurants, dishes } = validateAndNormalizeCatalogue(rawRestaurants, rawDishes);

  const catalogueStore = new MemoryCatalogueStore(restaurants, dishes);
  const cartStore = new MemoryCartStore();
  const checkoutStore = new MemoryCheckoutStore(cartStore);

  const app = createApp({
    webOrigin: "http://localhost:3001",
    checkDatabaseHealth: async () => ({
      status: "unavailable",
      configured: false,
      connected: false,
      migrated: false,
      reason: "not_configured",
      message: "Database is not configured",
    }),
    userStore: new MemoryUserStore(),
    commerceService: new CommerceService(catalogueStore),
    cartService: new CartService(cartStore, catalogueStore),
    checkoutService: new CheckoutService(cartStore, checkoutStore, catalogueStore),
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function parseToolText(result: { content?: Array<{ type: string; text?: string }> }) {
  const text = result.content?.[0]?.text;
  assert.ok(text, "Expected JSON text content from MCP tool");
  return JSON.parse(text);
}

test("real MCP Streamable HTTP client end-to-end smoke test including stale confirmation rejection", async () => {
  // Unauthenticated /mcp must return 401
  const unauthRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(unauthRes.status, 401);

  // Request fresh eval token from organizer contract endpoint
  const tokenRes = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 600,
    }),
  });
  assert.equal(tokenRes.status, 201);
  const { token } = (await tokenRes.json()) as { token: string };

  // Connect real MCP Client over Streamable HTTP transport
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  const client = new Client({ name: "twiggy-smoke-client", version: "1.0.0" });
  await client.connect(transport);

  try {
    // 1. Discover tools — must expose EXACTLY the 8 required tools
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, EXPECTED_TOOLS);

    // 2. Search restaurants (inherits Bengaluru, veg, no-peanut from authenticated profile!)
    const searchRes = await client.callTool({
      name: "search_restaurants",
      arguments: { maxPriceRupees: 300, minSpiceLevel: 3, maxEtaMinutes: 30 },
    });
    assert.equal(searchRes.isError ?? false, false);
    const searchData = parseToolText(searchRes as { content?: Array<{ type: string; text?: string }> });
    assert.ok(searchData.restaurants.length >= 1);
    const topRestaurant = searchData.restaurants[0];
    const topDish = topRestaurant.matchingDishes[0];

    // 3. Inspect restaurant menu
    const menuRes = await client.callTool({
      name: "get_menu",
      arguments: { restaurantId: topRestaurant.restaurantId },
    });
    assert.equal(menuRes.isError ?? false, false);
    const menuData = parseToolText(menuRes as { content?: Array<{ type: string; text?: string }> });
    assert.equal(menuData.restaurant.restaurantId, topRestaurant.restaurantId);
    assert.ok(menuData.dishes.length > 0);

    // 4. Add suitable dish (simple call: just dishId + quantity)
    const addRes = await client.callTool({
      name: "add_to_cart",
      arguments: { dishId: topDish.dishId, quantity: 1 },
    });
    assert.equal(addRes.isError ?? false, false);

    // 5. View cart
    const viewRes = await client.callTool({ name: "view_cart", arguments: {} });
    assert.equal(viewRes.isError ?? false, false);
    const viewData = parseToolText(viewRes as { content?: Array<{ type: string; text?: string }> });
    assert.equal(viewData.cart.itemCount, 1);
    assert.equal(viewData.cart.items[0].dishId, topDish.dishId);

    // 6. Preview order -> gets first confirmationId
    const stalePreviewRes = await client.callTool({ name: "preview_order", arguments: {} });
    assert.equal(stalePreviewRes.isError ?? false, false);
    const stalePreview = parseToolText(
      stalePreviewRes as { content?: Array<{ type: string; text?: string }> },
    ).preview;

    // Modify cart via add_to_cart action='set_quantity' (no 9th tool!) -> invalidates preview
    const editRes = await client.callTool({
      name: "add_to_cart",
      arguments: { dishId: topDish.dishId, action: "set_quantity", quantity: 2 },
    });
    assert.equal(editRes.isError ?? false, false);
    const editedCart = parseToolText(editRes as { content?: Array<{ type: string; text?: string }> }).cart;
    assert.equal(editedCart.itemCount, 2);

    // 7. Attempt place_order with STALE confirmationId -> MUST fail with NEW_PREVIEW_REQUIRED
    const stalePlaceRes = await client.callTool({
      name: "place_order",
      arguments: { confirmationId: stalePreview.confirmationId },
    });
    assert.equal(stalePlaceRes.isError, true);
    const staleErr = parseToolText(stalePlaceRes as { content?: Array<{ type: string; text?: string }> });
    assert.equal(staleErr.code, "NEW_PREVIEW_REQUIRED");

    // 8. Fresh preview -> place -> track -> cancel
    const freshPreviewRes = await client.callTool({ name: "preview_order", arguments: {} });
    assert.equal(freshPreviewRes.isError ?? false, false);
    const freshPreview = parseToolText(
      freshPreviewRes as { content?: Array<{ type: string; text?: string }> },
    ).preview;

    const placeRes = await client.callTool({
      name: "place_order",
      arguments: { confirmationId: freshPreview.confirmationId },
    });
    assert.equal(placeRes.isError ?? false, false);
    const placedOrder = parseToolText(placeRes as { content?: Array<{ type: string; text?: string }> }).order;
    assert.equal(placedOrder.status, "PLACED");
    assert.equal(placedOrder.items[0].quantity, 2);

    const trackRes = await client.callTool({
      name: "track_order",
      arguments: { orderId: placedOrder.orderId },
    });
    assert.equal(trackRes.isError ?? false, false);
    const tracked = parseToolText(trackRes as { content?: Array<{ type: string; text?: string }> }).tracking;
    assert.equal(tracked.orderId, placedOrder.orderId);
    assert.equal(tracked.status, "PLACED");
    assert.equal(tracked.canCancel, true);
  } finally {
    await client.close();
  }
});
