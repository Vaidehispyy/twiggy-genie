import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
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
import { CommerceService } from "../commerce/service.js";
import type { CatalogueStore } from "../commerce/store.js";
import { validateAndNormalizeCatalogue, type DishRecord, type RestaurantRecord } from "../db/catalogue.js";
import { AUTH_TOKEN_TTL_MS, budgetCapPaise, paiseToRupees } from "../domain/constants.js";
import type { ModelPlanner, PlannerAction, PlannerStepInput } from "./gemini-planner.js";
import { GenieAgent } from "./genie-agent.js";
import { InMemorySessionStore } from "./session.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
const rawDir = path.join(repoRoot, "data/raw/twiggy_genie_v1");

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
    const e = this.users.get(userId);
    if (!e) return null;
    Object.assign(e.profile, patch);
    return { ...e.profile };
  }
  async createAuthToken(userId: string, tokenHash: string, expiresAt = new Date(Date.now() + AUTH_TOKEN_TTL_MS)) {
    const id = randomUUID();
    this.tokens.set(tokenHash, { id, userId, expiresAt: expiresAt.getTime(), revoked: false });
    return { tokenId: id };
  }
  async resolveAuthToken(tokenHash: string): Promise<ResolvedAuthToken | null> {
    const t = this.tokens.get(tokenHash);
    if (!t || t.revoked || t.expiresAt <= Date.now()) return null;
    const e = this.users.get(t.userId);
    return e ? { tokenId: t.id, user: { ...e.profile } } : null;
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
  countOrdersForUser(userId: string) {
    return [...this.orders.values()].filter((o) => o.userId === userId).length;
  }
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
  unavailable = new Set<string>();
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
    return this.dishes.filter((d) => s.has(d.id) && !this.unavailable.has(d.id));
  }
}

class ScriptedPlanner implements ModelPlanner {
  constructor(private readonly handler: (input: PlannerStepInput) => PlannerAction) {}
  async nextStep(input: PlannerStepInput): Promise<PlannerAction> {
    return this.handler(input);
  }
}

let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let baseUrl = "";
let checkoutStore: MemoryCheckoutStore;
let userStore: MemoryUserStore;
let catalogueStore: MemoryCatalogueStore;
const cartStore = new MemoryCartStore();

before(async () => {
  const rawRestaurants = JSON.parse(await readFile(path.join(rawDir, "restaurants.json"), "utf8"));
  const rawDishes = JSON.parse(await readFile(path.join(rawDir, "dishes.json"), "utf8"));
  const { restaurants, dishes } = validateAndNormalizeCatalogue(rawRestaurants, rawDishes);

  catalogueStore = new MemoryCatalogueStore(restaurants, dishes);
  checkoutStore = new MemoryCheckoutStore(cartStore);
  userStore = new MemoryUserStore();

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
    userStore,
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

async function makeEvalUser(profile: {
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[];
  city: string;
  budget: number;
}) {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(profile),
  });
  const { token } = (await res.json()) as { token: string };
  const profRes = await fetch(`${baseUrl}/api/profile`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const { user } = (await profRes.json()) as { user: UserProfileView };
  return { token, user };
}

test("Add option 2 appends across restaurants and quotes authoritative saved lines", async () => {
  const signup = await fetch(`${baseUrl}/api/auth/signup`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: `${randomUUID()}@example.com`, password: randomUUID(), city: "Bengaluru", diet: "veg" }),
  });
  assert.equal(signup.status, 201);
  const { user, token } = await signup.json() as { user: UserProfileView; token: string };
  const carts = new CartService(cartStore, catalogueStore);
  const original = await carts.addItem(user, { dishId: "D2415", quantity: 2, requestBudgetPaise: 98000 });
  const sessions = new InMemorySessionStore();
  const session = sessions.getOrCreate(user.id);
  const agent = new GenieAgent({ sessions, mcpServerUrl: `${baseUrl}/mcp`,
    planner: new ScriptedPlanner(() => assert.fail("Ordinal choices bypass planning")) });
  const send = () => agent.handleMessage({ user, bearerToken: token, message: "Add option 2" });
  session.searchTurnId = randomUUID();
  session.lastShownOptions = ["D0602", "D0621"].map((dishId, i) => ({
    index: i + 1, dishId, restaurantId: "R025", name: "stale label", restaurantName: "stale restaurant",
    priceRupees: 1, vegType: "veg", spiceLevel: 1, etaMinutes: null,
  }));
  assert.match((await send()).reply, /₹981.*₹980.*₹572/);
  assert.deepEqual(await carts.viewCart(user), original);
  await carts.setRequestBudget(user, 300000);
  const result = await send();
  assert.deepEqual(result.toolEvents.map(e => e.toolName), ["add_to_cart"]);
  assert.match(result.reply, /Added 1 Paneer Butter Masala .*from Dosa Co 25.*₹981 of ₹3,000/);
  assert.equal((await carts.viewCart(user)).itemCount, 3);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
});


test("a vague opening asks one question before searching; an actionable answer searches", async () => {
  const { token, user } = await makeEvalUser({ city: "Mumbai", diet: "veg", allergens: [], budget: 750 });
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`, sessions: new InMemorySessionStore(),
    planner: new ScriptedPlanner(() => ({
      type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }],
    })),
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  const question = await send("Recommend me something tasty!");
  assert.equal(question.reply.match(/\?/g)?.length, 1);
  assert.equal(question.pendingClarification?.kind, "general");
  assert.deepEqual(question.toolEvents, []);
  assert.deepEqual((await send("Yes")).toolEvents, []);
  assert.equal((await send("Find spicy vegetarian food")).toolEvents[0].toolName, "search_restaurants");
  assert.equal((await cartStore.getCart(user.id)).items.length, 0);
});

test("restaurant recommendations never substitute a different kitchen or add by guess", async () => {
  const { user, token } = await makeEvalUser({ city: "Mumbai", diet: "veg", allergens: [], budget: 750 });
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`, sessions: new InMemorySessionStore(),
    planner: new ScriptedPlanner(() => assert.fail("An exact restaurant lookup needs no guessed cuisine")),
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  const menu = await send("Order from Spice Point 50");
  const choices = menu.toolEvents[0].search!.choices;
  assert.ok(choices.length && choices.every(d => d.restaurantName === "Spice Point 50"));
  const missing = await send("Order from Imaginary Kitchen, whatever they recommend");
  assert.deepEqual(missing.toolEvents[0].search!.choices, []);
  assert.match(missing.reply, /No matching dishes.*Imaginary Kitchen/);
  assert.deepEqual((await send("Add the first one")).toolEvents, []);
  assert.equal((await cartStore.getCart(user.id)).items.length, 0);
});

test("menu search shows up to five MCP dishes without a second generation", async () => {
  const { token, user } = await makeEvalUser({
    city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 300,
  });
  const sessions = new InMemorySessionStore();
  const planner = new ScriptedPlanner(({ turnResults }) => {
    if (turnResults.length) throw new Error("UNAVAILABLE");
    return { type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }] };
  });
  const restaurants = [
    { restaurantId: "R1", name: "Demo Cafe", matchingDishes: [
      { dishId: "D4", name: "Chaat", priceRupees: 160, etaMinutes: 22 },
      { dishId: "D2", name: "Dosa", priceRupees: 150, etaMinutes: null },
    ] },
    { restaurantId: "R2", name: "Demo Diner", matchingDishes: [
      { dishId: "D3", name: "Idli", priceRupees: 120, etaMinutes: 20 },
      { dishId: "D1", name: "Poha", priceRupees: 110, etaMinutes: 21 },
    ] },
  ];
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`, sessions, planner,
    callToolOverride: async (_, { name }) => {
      assert.equal(name, "search_restaurants");
      return { structuredContent: { restaurants }, content: [{ type: "text", text: "4 results" }] };
    },
  });
  const result = await agent.handleMessage({ user, bearerToken: token, message: "Find spicy vegetarian food" });
  assert.equal(result.cart, null);
  assert.equal(result.toolEvents.length, 1);
  assert.match(result.toolEvents[0].summary, /4 matching/);
  assert.deepEqual(result.reply.split("\n"), [
    "1. Idli — Demo Diner · Veg · Spice 0/5 · ₹120 · 20 min",
    "2. Poha — Demo Diner · Veg · Spice 0/5 · ₹110 · 21 min",
    "3. Chaat — Demo Cafe · Veg · Spice 0/5 · ₹160 · 22 min",
    "4. Dosa — Demo Cafe · Veg · Spice 0/5 · ₹150",
  ]);
  assert.deepEqual(sessions.getOrCreate(user.id).lastShownOptions.map(d => d.dishId), ["D3", "D1", "D4", "D2"]);
  assert.deepEqual(result.toolEvents[0].search?.choices.map(d => d.dishId), ["D3", "D1", "D4", "D2"]);
});

test("explicit dessert request survives an omitted cuisine and only exposes eligible dessert options", async () => {
  const { token, user } = await makeEvalUser({
    city: "Bengaluru", diet: "veg", allergens: ["tree_nut"], budget: 500,
  });
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`, sessions: new InMemorySessionStore(),
    planner: new ScriptedPlanner(() => ({
      type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }],
    })),
  });
  const result = await agent.handleMessage({ user, bearerToken: token, message: "a dessert under 150" });
  const choices = result.toolEvents[0].search!.choices;
  assert.ok(choices.length > 0);
  const eligible = await catalogueStore.listRestaurants({ city: "Bengaluru", cuisine: "Desserts" });
  for (const choice of choices) {
    assert.ok(eligible.some(r => r.id === choice.restaurantId));
    assert.ok(choice.priceRupees < 150);
  }
  assert.deepEqual((await cartStore.getCart(user.id)).items, []);
});

test("initial planner outage still searches fully understood filters without dropping restrictions", async () => {
  const { token, user } = await makeEvalUser({
    city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 750,
  });
  const sessions = new InMemorySessionStore();
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`, sessions,
    planner: new ScriptedPlanner(() => { throw Object.assign(new Error("UNAVAILABLE"), { status: 503 }); }),
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  const found = await send("Find spicy vegetarian food under ₹300, no peanuts, arriving within 30 minutes.");
  assert.deepEqual(found.toolEvents.map(t => t.toolName), ["search_restaurants"]);
  const search = sessions.getOrCreate(user.id).activeSearch!;
  assert.deepEqual(new Set(search.excludeAllergens as string[]), new Set(["egg", "shellfish", "peanut"]));
  assert.equal(search.budgetExclusive, true);
  assert.equal(search.maxPriceRupees, 300);
  assert.equal(search.minSpiceLevel, 3);
  assert.equal(search.maxEtaMinutes, 30);
  assert.deepEqual((await cartStore.getCart(user.id)).items, []);
  const first = found.toolEvents[0].search!.choices[0];
  assert.equal(first.dishId, "D1238");
  await send("Add the first one.");
  const saved = await cartStore.getCart(user.id);
  assert.deepEqual(saved.items, [{ dishId: first.dishId, quantity: 1 }]);
  await assert.rejects(send("Find vegetarian meals without mustard"), /UNAVAILABLE/);
  assert.deepEqual(await cartStore.getCart(user.id), saved);
});

test("simulated Gemini follow-up outage preserves real MCP results and the selected ID", async () => {
  const { token, user } = await makeEvalUser({
    city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 300,
  });
  let failedFollowUps = 0;
  const planner = new ScriptedPlanner(({ turnResults }) => {
    if (turnResults.length) {
      failedFollowUps++;
      throw Object.assign(new Error("UNAVAILABLE"), { status: 503 });
    }
    return { type: "tool_calls", calls: [{ name: "search_restaurants", args: {
      excludeAllergens: ["peanut"], maxPriceRupees: 300, maxEtaMinutes: 30, minSpiceLevel: 3,
    } }] };
  });
  const agent = new GenieAgent({ mcpServerUrl: `${baseUrl}/mcp`, planner, sessions: new InMemorySessionStore() });
  const ctx = { user, bearerToken: token, sessionId: "menu" };
  const result = await agent.handleMessage({ ...ctx, message: "Find spicy vegetarian food to order under ₹300" });
  assert.equal(failedFollowUps, 1);
  assert.equal(result.searchFollowUpFailed, true);
  const search = result.toolEvents[0].search!;
  assert.ok(search.choices.length > 0 && search.choices.length <= 5);
  assert.equal(result.reply.split("\n").length, search.choices.length);
  assert.ok(result.reply.startsWith(`1. ${search.choices[0].name} — ${search.choices[0].restaurantName}`));
  assert.equal((await cartStore.getCart(user.id)).items.length, 0);
  const select = { ...ctx, searchTurnId: search.turnId, message: "Add the first one" };
  const wrongConversation = await agent.handleMessage({ ...select, sessionId: "other" });
  assert.equal(wrongConversation.toolEvents.length, 0);
  const added = await agent.handleMessage(select);
  assert.deepEqual(added.toolEvents.map(e => e.toolName), ["add_to_cart"]);
  const saved = await cartStore.getCart(user.id);
  assert.deepEqual(saved.items, [{ dishId: search.choices[0].dishId, quantity: 1 }]);
  assert.equal(saved.requestBudgetPaise, 30000);
});

test("a replacement, empty search or failed lookup never selects a previous menu", async () => {
  const { token, user } = await makeEvalUser({ city: "Mumbai", diet: "veg", allergens: [], budget: 300 });
  const planner = new ScriptedPlanner(({ userMessage }) => ({
    type: "tool_calls", calls: [{ name: "search_restaurants", args: {
      maxPriceRupees: userMessage === "empty" ? 1 : userMessage === "invalid" ? -1 : 300,
    } }],
  }));
  const agent = new GenieAgent({ mcpServerUrl: `${baseUrl}/mcp`, planner, sessions: new InMemorySessionStore() });
  const send = (message: string, searchTurnId?: string) =>
    agent.handleMessage({ user, bearerToken: token, message, searchTurnId });
  const first = await send("search");
  const second = await send("search");
  assert.ok(first.searchTurnId && second.searchTurnId && first.searchTurnId !== second.searchTurnId);
  assert.equal((await send("Add the first one", first.searchTurnId)).toolEvents.length, 0);
  const empty = await send("empty");
  assert.deepEqual(empty.toolEvents[0].search?.choices, []);
  assert.match(empty.reply, /lowest-priced matching dish/);
  assert.equal(empty.searchTurnId, null);
  assert.equal((await send("the first one")).toolEvents.length, 0);
  await send("search");
  const failed = await send("invalid");
  assert.equal(failed.toolEvents[0].outcome, "error");
  assert.match(failed.reply, /couldn’t search/);
  assert.equal((await send("Add the first one")).toolEvents.length, 0);
  assert.equal((await cartStore.getCart(user.id)).items.length, 0);
});

for (const scenario of [
  {
    name: "ETA only", filters: { cuisine: "Biryani", minRating: 4.5 },
    adjustment: { preference: "maxEtaMinutes", value: 35 },
    question: "The quickest matching dish takes 35 minutes. Would you like to include it?",
  },
  {
    name: "price only", filters: { cuisine: "Seafood" },
    adjustment: { preference: "maxPriceRupees", value: 471 },
    question: "The lowest-priced matching dish costs ₹471. Would you like to include it?",
  },
  {
    name: "only nonvegetarian dishes", filters: { cuisine: "Biryani", minSpiceLevel: 5 },
    adjustment: undefined,
    question: "No safe dishes met that spice level right now. Would you like to see milder options instead?",
  },
]) {
  test(`zero matches: ${scenario.name}; yes cannot edit the cart or confirm a preview`, async () => {
    const { token, user } = await makeEvalUser({
      city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 300,
    });
    const sessions = new InMemorySessionStore();
    const filters = {
      excludeAllergens: ["peanut"], minSpiceLevel: 3, maxPriceRupees: 300, maxEtaMinutes: 30,
      ...scenario.filters,
    };
    const agent = new GenieAgent({
      mcpServerUrl: `${baseUrl}/mcp`, sessions,
      planner: new ScriptedPlanner(({ userMessage, turnResults }) => {
        if (userMessage === "seed") return turnResults.length ? { type: "reply", text: "Added" }
          : { type: "tool_calls", calls: [{ name: "add_to_cart", args: { dishId: "D1238" } }] };
        assert.equal(userMessage, "search", "a search answer must not go back to the planner");
        return { type: "tool_calls", calls: [{ name: "search_restaurants", args: filters }] };
      }),
    });
    const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
    await send("seed");
    assert.ok((await send("Preview checkout")).pendingCheckout);
    const cart = await cartStore.getCart(user.id);
    assert.equal(cart.items[0].quantity, 1);
    const unchanged = async () => {
      assert.deepEqual(await userStore.getUserProfile(user.id), user);
      assert.deepEqual(await cartStore.getCart(user.id), cart);
      assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
    };
    const empty = await send("search");
    const session = sessions.getOrCreate(user.id);
    const original = { ...filters, city: "Mumbai", diet: "veg", excludeAllergens: ["egg", "shellfish", "peanut"] };
    assert.deepEqual(session.activeSearch, original);
    assert.deepEqual(empty.toolEvents.map(t => t.toolName), ["search_restaurants"]);
    assert.deepEqual(empty.toolEvents[0].search?.choices, []);
    assert.equal(empty.toolEvents[0].search?.question, scenario.question);
    assert.equal(empty.reply, scenario.question);
    const proposed = empty.pendingClarification?.adjustment;
    assert.equal(proposed?.preference, scenario.adjustment?.preference);
    assert.equal(proposed?.value, scenario.adjustment?.value);
    assert.equal(empty.pendingCheckout, null);
    await unchanged();
    const answer = await send("yes");
    await unchanged();
    const change = scenario.adjustment;
    if (!change) {
      assert.deepEqual(answer.toolEvents, []);
      assert.equal(answer.reply, scenario.question);
      assert.deepEqual(session.activeSearch, original);
      const unrestricted = await new CommerceService(catalogueStore).searchRestaurants({
        city: "Mumbai", cuisine: "Biryani", minSpiceLevel: 5, excludeAllergens: original.excludeAllergens,
      });
      const dishes = unrestricted.restaurants.flatMap(r => r.matchingDishes);
      assert.ok(dishes.length && dishes.every(d => d.vegType === "nonveg"));
      return;
    }
    assert.deepEqual(answer.toolEvents.map(t => t.toolName), ["search_restaurants"]);
    assert.deepEqual(session.activeSearch, { ...original, [change.preference]: change.value });
    assert.equal(answer.pendingClarification, null);
    const choices = answer.toolEvents[0].search!.choices;
    const candidate = choices.find(d => d.dishId === proposed?.dishId);
    assert.ok(candidate);
    assert.equal(change.preference === "maxEtaMinutes" ? candidate.etaMinutes : candidate.priceRupees, change.value);
    for (const d of choices) {
      assert.equal(d.vegType, "veg");
      assert.ok(d.spiceLevel >= 3);
      assert.ok(d.etaMinutes !== null && d.etaMinutes <= (change.preference === "maxEtaMinutes" ? 35 : 30));
      assert.ok(d.priceRupees <= (change.preference === "maxPriceRupees" ? 471 : 300));
    }
  });
}

test("planner edits cannot drop the request's extra allergy or strict limit", async () => {
  const { user, token } = await makeEvalUser({
    city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 750,
  });
  const agent = new GenieAgent({
    sessions: new InMemorySessionStore(), mcpServerUrl: `${baseUrl}/mcp`,
    planner: new ScriptedPlanner(({ userMessage, turnResults }) => {
      if (turnResults.length) return { type: "reply", text: "Done" };
      if (userMessage.startsWith("Find")) return { type: "tool_calls", calls: [{
        name: "search_restaurants", args: { cuisine: "Street Food", maxPriceRupees: 300 },
      }] };
      return { type: "tool_calls", calls: [{ name: "add_to_cart", args: { dishId: userMessage } }] };
    }),
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  await send("Find street food under 300, no peanuts");
  await send("D1231");
  assert.deepEqual((await cartStore.getCart(user.id)).items, []);
  await send("D1238");
  const cart = await cartStore.getCart(user.id);
  assert.equal(cart.requestBudgetPaise, 30000);
  assert.equal(cart.budgetExclusive, true);
});

for (const limit of [300, 272]) {
  test(`under ₹${limit}: rejected add is atomic; explicit cheaper search cannot approve checkout`, async () => {
    const { user, token } = await makeEvalUser({
      city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 750,
    });
    const agent = new GenieAgent({
      sessions: new InMemorySessionStore(), mcpServerUrl: `${baseUrl}/mcp`,
      planner: new ScriptedPlanner(({ userMessage }) => {
        assert.equal(userMessage, `Find spicy street food under ₹${limit}, no peanuts, within 30 minutes`);
        return { type: "tool_calls", calls: [{ name: "search_restaurants", args: {
          cuisine: "Street Food", minSpiceLevel: 3, maxPriceRupees: limit,
          maxEtaMinutes: 30, excludeAllergens: ["peanut"],
        } }] };
      }),
    });
    const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
    await send(`Find spicy street food under ₹${limit}, no peanuts, within 30 minutes`);
    await send("Add option 1");
    const before = await cartStore.getCart(user.id);
    assert.deepEqual(before.items, [{ dishId: "D1238", quantity: 1 }]);
    assert.ok((await send("Preview checkout")).pendingCheckout);
    const blocked = await send("Add option 2");
    assert.deepEqual(await cartStore.getCart(user.id), before);
    const event = blocked.toolEvents[0];
    assert.equal(event.label, "Item not added — over budget");
    assert.equal(event.budget?.currentSubtotalPaise, 13600);
    assert.equal(event.budget?.projectedSubtotalPaise, 30600);
    assert.equal(event.budget?.requestBudgetPaise, limit * 100);
    assert.equal(event.budget?.overLimitPaise, (306 - limit) * 100);
    assert.doesNotMatch(blocked.reply, /PATCH|\/api/);
    const cheaper = await send("Find a cheaper dish");
    assert.deepEqual(cheaper.toolEvents.map(e => e.toolName), ["search_restaurants"]);
    assert.equal(cheaper.pendingCheckout, null);
    const choices = cheaper.toolEvents[0].search!.choices;
    if (limit === 272) {
      // The real ₹136 alternatives would land exactly at ₹272.
      assert.deepEqual(choices, []);
      assert.match(cheaper.reply, /No other dish fits/);
      const equal = await send("Make it two");
      assert.match(equal.reply, /must stay under ₹272/);
    } else {
      assert.equal(budgetCapPaise(30000, true) - 13600, 16399);
      assert.equal(budgetCapPaise(30000, false) - 13600, 16400);
      assert.ok(choices.length);
      for (const d of choices) {
        assert.ok(d.priceRupees < 164 && d.etaMinutes !== null && d.etaMinutes <= 30);
        const [dish] = await catalogueStore.getDishesByIds([d.dishId]);
        assert.ok(dish.vegType === "veg" && dish.spiceLevel >= 3);
        assert.ok(dish.allergens && !dish.allergens.some(a => ["egg", "shellfish", "peanut"].includes(a)));
      }
    }
    assert.deepEqual(await cartStore.getCart(user.id), before);
    assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
    const raised = await send("Raise this order’s limit to ₹310");
    assert.equal(raised.pendingClarification?.kind, "retry_add");
    assert.equal(raised.cart?.requestBudgetRupees, 310);
    assert.equal(raised.cart?.subtotalRupees, 136);
    assert.equal((await userStore.getUserProfile(user.id))?.defaultBudgetRupees, 750);
    const retry = await send("yes");
    assert.equal(retry.cart?.subtotalRupees, 306);
    assert.deepEqual((await cartStore.getCart(user.id)).items, [
      { dishId: "D1238", quantity: 1 }, { dishId: "D1250", quantity: 1 },
    ]);
    assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
  });
}

test("suggested limit requotes a changed basket and the separate retry checks live availability", async () => {
  const { user, token } = await makeEvalUser({
    city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 750,
  });
  const agent = new GenieAgent({
    sessions: new InMemorySessionStore(), mcpServerUrl: `${baseUrl}/mcp`,
    planner: new ScriptedPlanner(({ userMessage }) => {
      assert.equal(userMessage, "Find street food under ₹300");
      return { type: "tool_calls", calls: [{ name: "search_restaurants", args: {
        cuisine: "Street Food", minSpiceLevel: 3, maxPriceRupees: 300, maxEtaMinutes: 30,
        excludeAllergens: ["peanut"],
      } }] };
    }),
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  await send("Find street food under ₹300");
  await send("Add option 1");
  const blocked = await send("Add option 2");
  assert.equal(blocked.toolEvents[0].budget?.projectedSubtotalPaise, 30600);
  const carts = new CartService(cartStore, catalogueStore);
  const changed = await carts.setQuantity(user, { dishId: "D1238", quantity: 2 });
  assert.match(blocked.reply, /Raise this order’s limit to ₹306/);
  const stale = await send("yes");
  assert.equal(stale.toolEvents[0].budget?.projectedSubtotalPaise, 44200);
  assert.equal(stale.toolEvents[0].budget?.cartRevision, changed.revision);
  assert.deepEqual(await carts.viewCart(user), changed);
  const raised = await send("Raise limit to ₹442");
  assert.equal(raised.cart?.subtotalRupees, 272);
  assert.equal(raised.cart?.requestBudgetRupees, 442);
  assert.equal(raised.pendingClarification?.retryLabel, "Add Pav Bhaji (Special)");
  assert.deepEqual((await send("yes")).toolEvents, []);
  const beforeRetry = await cartStore.getCart(user.id);
  // A menu change need not change the cart revision. Even a lower quote needs a fresh click.
  const [dish] = await catalogueStore.getDishesByIds(["D1250"]);
  const originalPrice = dish.pricePaise;
  try {
    dish.pricePaise -= 50;
    const requoted = await send("Add Pav Bhaji (Special)");
    assert.match(requoted.reply, /₹441\.5.*Add Pav Bhaji \(Special\)/);
    assert.equal(requoted.pendingClarification?.retryLabel, "Add Pav Bhaji (Special)");
    assert.deepEqual(await cartStore.getCart(user.id), beforeRetry);
  } finally {
    dish.pricePaise = originalPrice;
  }
  catalogueStore.unavailable.add("D1250");
  try {
    const retry = await send("Add Pav Bhaji (Special)");
    assert.match(retry.toolEvents[0].summary, /DISH_NOT_FOUND/);
    assert.deepEqual(await cartStore.getCart(user.id), beforeRetry);
    assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
  } finally {
    catalogueStore.unavailable.delete("D1250");
  }
});

test("out-of-range asks once; same-name dishes resolve by displayed position, not name", async () => {
  const profile = { city: "Mumbai", diet: "veg" as const, allergens: [], budget: 600 };
  const { token, user } = await makeEvalUser(profile);
  const other = await makeEvalUser(profile);
  const ctx = { user, bearerToken: token, sessionId: "same-menu" };
  const calls: string[] = [];
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`,
    sessions: new InMemorySessionStore(),
    planner: new ScriptedPlanner(() => ({ type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }] })),
    callToolOverride: async (client, call) => {
      calls.push(call.name);
      const result = await client.callTool(call);
      assert(!("toolResult" in result));
      if (call.name !== "search_restaurants") return result;
      // Restrict the real catalogue result to two restaurants serving the same named dish.
      const menu = result.structuredContent as {
        restaurants: { restaurantId: string; name: string; matchingDishes: { dishId: string }[] }[];
      };
      const restaurants = menu.restaurants.map(r => ({
        ...r, matchingDishes: r.matchingDishes.filter(d => ["D2747", "D1538"].includes(d.dishId)),
      })).filter(r => r.matchingDishes.length);
      return { structuredContent: { restaurants } };
    },
  });
  const found = await agent.handleMessage({ ...ctx, message: "Find paneer salad" });
  const { choices, turnId } = found.toolEvents[0].search!;
  assert.equal(choices.length, 2);
  assert.equal(choices[0].name, choices[1].name);
  assert.notEqual(choices[0].restaurantId, choices[1].restaurantId);
  const before = await cartStore.getCart(user.id);
  const invalid = await agent.handleMessage({ ...ctx, message: "add option 3", searchTurnId: turnId });
  assert.equal(invalid.reply, "Which option would you like, 1 or 2?");
  assert.deepEqual(await cartStore.getCart(user.id), before);
  const foreign = await agent.handleMessage({
    ...ctx, user: other.user, bearerToken: other.token, message: "add the first one", searchTurnId: turnId,
  });
  assert.equal(foreign.toolEvents.length, 0);
  assert.equal((await cartStore.getCart(other.user.id)).items.length, 0);
  const added = await agent.handleMessage({ ...ctx, message: "add the second one", searchTurnId: turnId });
  assert.deepEqual(calls, ["search_restaurants", "add_to_cart"]);
  assert.equal(added.cart?.restaurantId, choices[1].restaurantId);
  assert.equal((await cartStore.getCart(user.id)).items[0].dishId, choices[1].dishId);
});

for (const delayedStage of ["planner", "mcp"]) {
  test(`late ${delayedStage} completion cannot replace a newer menu`, async () => {
    const { token, user } = await makeEvalUser({ city: "Mumbai", diet: "veg", allergens: [], budget: 600 });
    const ctx = { user, bearerToken: token };
    const sessions = new InMemorySessionStore();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const agent = new GenieAgent({
      mcpServerUrl: `${baseUrl}/mcp`, sessions,
      planner: {
        async nextStep({ userMessage }) {
          const old = userMessage === "old";
          if (old && delayedStage === "planner") {
            started();
            await gate;
          }
          return { type: "tool_calls", calls: [{ name: "search_restaurants", args: { maxPriceRupees: old ? 1 : 300 } }] };
        },
      },
      callToolOverride: async (client, call) => {
        const result = await client.callTool(call);
        assert(!("toolResult" in result));
        if (delayedStage === "mcp" && call.arguments.maxPriceRupees === 1) {
          started();
          await gate;
        }
        return result;
      },
    });
    const older = agent.handleMessage({ ...ctx, message: "old" });
    await waiting;
    const newer = await agent.handleMessage({ ...ctx, message: "new" });
    release();
    const late = await older;
    const displayed = newer.toolEvents[0].search!;
    assert.equal(late.searchTurnId, displayed.turnId);
    assert.deepEqual(sessions.getOrCreate(user.id).lastShownOptions, displayed.choices);
    const selected = await agent.handleMessage({ ...ctx, message: "add option 3", searchTurnId: displayed.turnId });
    assert.deepEqual(selected.toolEvents.map(t => t.toolName), ["add_to_cart"]);
    assert.equal((await cartStore.getCart(user.id)).items[0].dishId, displayed.choices[2].dishId);
  });
}

test("dish removed after search is rejected by the authenticated cart tool without changing the cart", async () => {
  const { token, user } = await makeEvalUser({ city: "Mumbai", diet: "veg", allergens: [], budget: 300 });
  const planner = new ScriptedPlanner(() => ({ type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }] }));
  const agent = new GenieAgent({ mcpServerUrl: `${baseUrl}/mcp`, planner, sessions: new InMemorySessionStore() });
  const ctx = { user, bearerToken: token };
  const found = await agent.handleMessage({ ...ctx, message: "Find food" });
  const id = found.toolEvents[0].search!.choices[0].dishId;
  const before = await cartStore.getCart(user.id);
  catalogueStore.unavailable.add(id);
  try {
    const rejected = await agent.handleMessage({ ...ctx, message: "Add the first one", searchTurnId: found.searchTurnId });
    assert.equal(rejected.toolEvents[0].toolName, "add_to_cart");
    assert.match(rejected.toolEvents[0].summary, /DISH_NOT_FOUND/);
    assert.equal(rejected.searchTurnId, null);
    assert.deepEqual(await cartStore.getCart(user.id), before);
  } finally {
    catalogueStore.unavailable.delete(id);
  }
});

test("a browse turn cannot add even if the planner batches a mutation; empty edits ask once", async () => {
  const { user, token } = await makeEvalUser({ city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 750 });
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`, sessions: new InMemorySessionStore(),
    planner: new ScriptedPlanner(() => ({ type: "tool_calls", calls: [
      { name: "search_restaurants", args: { cuisine: "North Indian", minSpiceLevel: 5 } },
      { name: "add_to_cart", args: { dishId: "D1238" } },
    ] })),
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  const found = await send("Find spicy vegetarian food under ₹300, no peanuts, arriving within 30 minutes.");
  assert.deepEqual(found.toolEvents.map(t => t.toolName), ["search_restaurants"]);
  assert.equal(found.toolEvents[0].search?.choices[0].dishId, "D1238");
  const informal = await send("Any spicy vegetarian food under ₹300?");
  assert.deepEqual(informal.toolEvents.map(t => t.toolName), ["search_restaurants"]);
  const empty = await send("Make it two.");
  assert.match(empty.reply, /Which dish.*\?/);
  assert.equal(empty.reply.match(/\?/g)?.length, 1);
  assert.deepEqual((await send("yes")).toolEvents, []);
  assert.deepEqual((await cartStore.getCart(user.id)).items, []);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
});

test("milder swap preserves the source on an unavailable target and respects ETA, exclusions and quantity", async () => {
  const { user, token } = await makeEvalUser({ city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 750 });
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`, sessions: new InMemorySessionStore(),
    planner: new ScriptedPlanner(() => ({ type: "tool_calls", calls: [
      { name: "search_restaurants", args: { cuisine: "Chinese", minSpiceLevel: 5 } },
    ] })),
    callToolOverride: async (client, call) => {
      const result = await client.callTool(call);
      assert(!("toolResult" in result));
      if (call.name !== "get_menu") return result;
      const menu = result.structuredContent as { dishes: { dishId: string; etaMinutes: number }[] };
      // A changed ETA makes the milder paneer ineligible even though it costs the same.
      menu.dishes.find(d => d.dishId === "D2297")!.etaMinutes = 31;
      return result;
    },
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  await send("Find Chinese food under ₹500, no peanuts, within 30 minutes");
  await send("Add the first one.");
  await send("Make it two.");
  const before = await cartStore.getCart(user.id);
  assert.deepEqual(before.items, [{ dishId: "D2279", quantity: 2 }]);
  catalogueStore.unavailable.add("D2281");
  try {
    const failed = await send("Swap the paneer for something less spicy.");
    assert.match(failed.toolEvents.at(-1)!.summary, /DISH_NOT_FOUND/);
    assert.deepEqual(await cartStore.getCart(user.id), before);
  } finally {
    catalogueStore.unavailable.delete("D2281");
  }
  const result = await send("Swap the paneer for something less spicy.");
  assert.deepEqual(result.toolEvents.map(t => t.toolName), ["view_cart", "get_menu", "add_to_cart"]);
  assert.deepEqual((await cartStore.getCart(user.id)).items, [{ dishId: "D2281", quantity: 2 }]);
  assert.equal(result.cart?.subtotalPaise, 45600);
  assert.deepEqual(result.cart?.excludeAllergens, ["egg", "shellfish", "peanut"]);
  assert.equal(result.cart?.requestBudgetPaise, 50000);
  assert.equal(result.cart?.budgetExclusive, true);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
});

test("scenario 1: normal purchase (search -> add first -> make it two -> preview -> yes -> PLACED) with sanitized events", async () => {
  const { token, user } = await makeEvalUser({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 600,
  });

  const planner = new ScriptedPlanner((input) => {
    const msg = input.userMessage.toLowerCase();
    if (msg.includes("spicy veg") && input.turnResults.length === 0) {
      return {
        type: "tool_calls",
        calls: [{ name: "search_restaurants", args: { maxPriceRupees: 300, minSpiceLevel: 3, maxEtaMinutes: 30 } }],
      };
    }
    if (msg.includes("checkout") && input.turnResults.length === 0) {
      return { type: "tool_calls", calls: [{ name: "preview_order", args: {} }] };
    }
    if (msg === "yes" && input.turnResults.length === 0) {
      return { type: "tool_calls", calls: [{ name: "place_order", args: { confirmationId: "model-ignored" } }] };
    }
    return { type: "reply", text: "Done." };
  });

  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`,
    planner,
    sessions: new InMemorySessionStore(),
  });

  const s1 = await agent.handleMessage({ user, bearerToken: token, message: "Find spicy veg food under ₹300, no peanuts, within 30 minutes" });
  const s2 = await agent.handleMessage({ user, bearerToken: token, message: "add the first one" });
  const blocked = await agent.handleMessage({ user, bearerToken: token, message: "make it two" });
  assert.match(blocked.toolEvents.at(-1)!.summary, /REQUEST_BUDGET_EXCEEDED/);
  assert.equal(blocked.cart?.itemCount, 1);
  // Two ₹272 portions require an explicit increase to the original ₹300 limit.
  const raised = await fetch(`${baseUrl}/api/cart/budget`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requestBudgetRupees: 600 }),
  });
  assert.equal(raised.status, 200);
  const s3 = await agent.handleMessage({ user, bearerToken: token, message: "make it two" });
  const repeat = await agent.handleMessage({ user, bearerToken: token, message: "Make it two." });
  assert.deepEqual(repeat.toolEvents.map(e => e.toolName), ["view_cart"]);
  assert.equal(repeat.cart?.revision, s3.cart?.revision);
  const s4 = await agent.handleMessage({ user, bearerToken: token, message: "checkout" });
  const s5 = await agent.handleMessage({ user, bearerToken: token, message: "yes" });

  assert.equal(s1.toolEvents[0].toolName, "search_restaurants");
  assert.equal(s2.cart?.itemCount, 1);
  assert.equal(s3.cart?.itemCount, 2);
  assert.equal(s3.cart?.subtotalRupees, 544);
  assert.equal(s4.pendingCheckout?.totalRupees, 544);
  assert.equal(s5.lastOrder?.status, "PLACED");
  assert.equal(s5.lastOrder?.totalRupees, 544);
  assert.equal(s5.pendingCheckout, null);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 1);

  // Confirm no bearer token or raw confirmation ID leaks into toolEvents
  const serialized = JSON.stringify([s1, s2, s3, s4, s5].map((r) => r.toolEvents));
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes("cf_"), false);
});

test("scenarios 2 & 4: ambiguous edit asks clarifying question, and 'yes' answering a clarification NEVER places an order", async () => {
  const { token, user } = await makeEvalUser({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 1000,
  });

  const planner = new ScriptedPlanner((input) => {
    const msg = input.userMessage.toLowerCase();
    if (msg === "seed_two" && input.turnResults.length === 0) {
      return {
        type: "tool_calls",
        calls: [
          { name: "add_to_cart", args: { dishId: "D2114", quantity: 1 } },
          { name: "add_to_cart", args: { dishId: "D2101", quantity: 1 } },
        ],
      };
    }
    if (msg === "make it two") {
      return {
        type: "reply",
        text: "Did you mean the second dish (Masala Dosa)?",
        clarification: { kind: "disambiguate_edit", candidateDishIds: ["D2114", "D2101"] },
      };
    }
    // Even if a buggy/injected planner TRIES to call place_order on "yes", code MUST block it!
    if (msg === "yes" && input.turnResults.length === 0) {
      return { type: "tool_calls", calls: [{ name: "place_order", args: {} }] };
    }
    return { type: "reply", text: "Please confirm which dish you meant; no order was placed." };
  });

  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`,
    planner,
    sessions: new InMemorySessionStore(),
  });

  await agent.handleMessage({ user, bearerToken: token, message: "seed_two" });
  const preview = await agent.handleMessage({ user, bearerToken: token, message: "Preview checkout" });
  assert.deepEqual(preview.toolEvents.map(e => e.toolName), ["preview_order"]);
  assert.ok(preview.pendingCheckout);
  assert.ok(preview.reply.includes(`Total ₹${preview.pendingCheckout.totalRupees}`));
  const amb = await agent.handleMessage({ user, bearerToken: token, message: "make it two" });
  assert.equal(amb.pendingCheckout, null);
  assert.ok(amb.pendingClarification);
  assert.match(amb.reply, /Which dish/);
  assert.equal(amb.cart?.itemCount, 2);
  assert.equal(amb.lastOrder, null);

  const afterYes = await agent.handleMessage({ user, bearerToken: token, message: "yes" });
  assert.equal(afterYes.lastOrder, null);
  assert.deepEqual(afterYes.toolEvents, []);
  assert.equal(afterYes.reply, amb.reply);
  const candidates = amb.pendingClarification.candidateDishNames!;
  assert.equal(candidates.length, 2);
  for (const name of candidates) assert.ok(amb.reply.includes(name));
  const chosen = await agent.handleMessage({ user, bearerToken: token, message: "Option 2" });
  assert.deepEqual(chosen.toolEvents.map(e => e.toolName), ["view_cart", "add_to_cart"]);
  assert.equal(chosen.pendingClarification, null);
  assert.equal(chosen.cart?.itemCount, 3);
  assert.equal((await cartStore.getCart(user.id)).items.find(i =>
    i.dishId === amb.pendingClarification?.candidateDishIds?.[1])?.quantity, 2);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
});

test("scenario 3: dietary and allergen rejection leaves cart empty with clear tool event", async () => {
  const { token, user } = await makeEvalUser({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 600,
  });

  const planner = new ScriptedPlanner((input) => {
    if (input.turnResults.length === 0) {
      return {
        type: "tool_calls",
        calls: [
          { name: "add_to_cart", args: { dishId: "D2103", quantity: 1 } }, // peanut allergen
          { name: "add_to_cart", args: { dishId: "D2121", quantity: 1 } }, // nonveg diet
          { name: "view_cart", args: {} },
        ],
      };
    }
    return { type: "reply", text: "Both dishes were blocked by your dietary and peanut-allergy rules." };
  });

  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`,
    planner,
    sessions: new InMemorySessionStore(),
  });

  const res = await agent.handleMessage({ user, bearerToken: token, message: "add D2103 and D2121" });
  assert.equal(res.toolEvents[0].outcome, "error");
  assert.match(res.toolEvents[0].summary, /ALLERGEN_CONFLICT/);
  assert.equal(res.toolEvents[1].outcome, "error");
  assert.match(res.toolEvents[1].summary, /DIET_VIOLATION/);
  assert.equal(res.cart?.itemCount, 0);
});

test("panel edit rejects stale chat approval; a fresh high-value preview takes two separate confirmations", async () => {
  const { token, user } = await makeEvalUser({
    city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 3000,
  });
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`,
    sessions: new InMemorySessionStore(),
    planner: new ScriptedPlanner(() => assert.fail("approval must never replan the basket")),
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  await new CartService(cartStore, catalogueStore).addItem(user, { dishId: "D1238" });
  assert.equal((await send("Preview checkout")).pendingCheckout?.totalRupees, 136);
  const edit = await fetch(`${baseUrl}/api/cart/items/D1238`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ quantity: 15 }),
  });
  assert.equal(edit.status, 200);
  const basket = await cartStore.getCart(user.id);
  const stale = await send("Yes");
  assert.deepEqual(stale.toolEvents.map(t => t.toolName), ["view_cart"]);
  assert.match(stale.reply, /fresh checkout preview/);
  assert.equal(stale.pendingCheckout, null);
  assert.deepEqual(await cartStore.getCart(user.id), basket);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
  assert.equal((await send("Preview checkout")).pendingCheckout?.totalRupees, 2040);
  const first = await send("Yes, place the order.");
  assert.equal(first.pendingCheckout?.highValueStep, 1);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
  const second = await send("Yes");
  assert.equal(second.lastOrder?.totalRupees, 2040);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 1);
});

test("a search after a pre-commit timeout cannot submit the previous order", async () => {
  const { token, user } = await makeEvalUser({ city: "Mumbai", diet: "veg", allergens: [], budget: 750 });
  await new CartService(cartStore, catalogueStore).addItem(user, { dishId: "D1238" });
  let attempts = 0;
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`, sessions: new InMemorySessionStore(),
    planner: new ScriptedPlanner(() => ({ type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }] })),
    callToolOverride: async (client, call) => {
      if (call.name === "place_order" && ++attempts === 1) throw new Error("Request lost");
      const result = await client.callTool(call);
      assert(!("toolResult" in result));
      return result;
    },
  });
  const send = (message: string) => agent.handleMessage({ user, bearerToken: token, message });
  await send("Preview checkout");
  assert.match((await send("Yes")).reply, /timed out/);
  const search = await send("Find vegetarian food under ₹300");
  assert.deepEqual(search.toolEvents.map(t => t.toolName), ["search_restaurants"]);
  assert.equal(search.pendingCheckout, null);
  assert.equal(attempts, 1);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 0);
});

test("cart change discards pending checkout approval, and place_order timeout recovers existing order without duplicate", async () => {
  const { token, user } = await makeEvalUser({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 1000,
  });

  let simulateTimeoutOnce = true;
  const sessions = new InMemorySessionStore();
  const planner = new ScriptedPlanner((input) => {
    const msg = input.userMessage.toLowerCase();
    if (msg === "add" && input.turnResults.length === 0) {
      return { type: "tool_calls", calls: [{ name: "add_to_cart", args: { dishId: "D2114", quantity: 1 } }] };
    }
    if (msg === "preview" && input.turnResults.length === 0) {
      return { type: "tool_calls", calls: [{ name: "preview_order", args: {} }] };
    }
    if (msg === "qty2" && input.turnResults.length === 0) {
      return {
        type: "tool_calls",
        calls: [{ name: "add_to_cart", args: { dishId: "D2114", action: "set_quantity", quantity: 2 } }],
      };
    }
    if (msg === "yes" && input.turnResults.length === 0) {
      return { type: "tool_calls", calls: [{ name: "place_order", args: {} }] };
    }
    return { type: "reply", text: "ok" };
  });

  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`,
    planner,
    sessions,
    callToolOverride: async (client, params) => {
      const actual = (await client.callTool(params)) as {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      // Simulate lost response AFTER server actually created the order!
      if (params.name === "place_order" && simulateTimeoutOnce && !actual.isError) {
        simulateTimeoutOnce = false;
        throw new Error("Simulated network timeout after server commit");
      }
      return actual;
    },
  });

  await agent.handleMessage({ user, bearerToken: token, message: "add" });
  const p1 = await agent.handleMessage({ user, bearerToken: token, message: "preview" });
  assert.ok(p1.pendingCheckout);

  // Cart edit MUST discard pending checkout
  const changed = await agent.handleMessage({ user, bearerToken: token, message: "qty2" });
  assert.equal(changed.pendingCheckout, null);
  const stale = await agent.handleMessage({ user, bearerToken: token, message: "yes" });
  assert.deepEqual(stale.toolEvents, []);
  assert.match(stale.reply, /fresh checkout preview/);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 0);

  // Fresh preview -> first "yes" times out AFTER server commit
  await agent.handleMessage({ user, bearerToken: token, message: "preview" });
  const timedOut = await agent.handleMessage({ user, bearerToken: token, message: "yes" });
  assert.match(timedOut.reply, /timed out/i);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 1);

  // Next turn recovers existing order via SAME confirmationId (idempotentReplay) — still ONLY 1 order!
  const recovered = await agent.handleMessage({ user, bearerToken: token, message: "retry" });
  assert.equal(recovered.lastOrder?.status, "PLACED");
  assert.match(recovered.reply, /recovered your existing order/i);
  assert.equal(checkoutStore.countOrdersForUser(user.id), 1);
});

test("strips hallucinated North Indian cuisine, ETA, rating, and price cap on 'Spicy non vegetarian foods'", async () => {
  const { token, user } = await makeEvalUser({
    city: "Mumbai",
    diet: "nonveg",
    allergens: ["soy"],
    budget: 1000,
  });
  let receivedArgs: Record<string, unknown> | null = null;
  const agent = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`,
    sessions: new InMemorySessionStore(),
    planner: {
      async nextStep() {
        return {
          type: "tool_calls",
          calls: [{
            name: "search_restaurants",
            args: {
              city: "Mumbai",
              cuisine: "North Indian",
              diet: "nonveg",
              minSpiceLevel: 3,
              minRating: 4.5,
              maxEtaMinutes: 20,
              maxPriceRupees: 400,
            },
          }],
        };
      },
    },
    callToolOverride: async (client, call) => {
      if (call.name === "search_restaurants") receivedArgs = call.arguments;
      const res = await client.callTool(call);
      assert(!("toolResult" in res));
      return res;
    },
  });

  const search = await agent.handleMessage({ user, bearerToken: token, message: "Spicy non vegetarian foods" });
  assert.ok(receivedArgs);
  assert.equal((receivedArgs as Record<string, unknown>).cuisine, undefined);
  assert.equal((receivedArgs as Record<string, unknown>).minRating, undefined);
  assert.equal((receivedArgs as Record<string, unknown>).maxEtaMinutes, undefined);
  assert.equal((receivedArgs as Record<string, unknown>).maxPriceRupees, undefined);
  assert.equal((receivedArgs as Record<string, unknown>).requestedVegType, "nonveg");
  assert.equal((receivedArgs as Record<string, unknown>).minSpiceLevel, 3);
  assert.deepEqual((receivedArgs as Record<string, unknown>).excludeAllergens, ["soy"]);

  const event = search.toolEvents.find((e) => e.search);
  assert.ok(event?.search && event.search.choices.length === 5);
  for (const choice of event.search.choices) {
    assert.equal(choice.vegType, "nonveg");
    assert.ok(choice.spiceLevel >= 3);
  }
  const firstDishId = event.search.choices[0].dishId;
  assert.match(search.reply, /Non-veg/);
  assert.match(search.reply, /Spice [3-5]\/5/);

  // "Add option 1" and "Add the first one" resolve to the same dish ID.
  const added1 = await agent.handleMessage({
    user, bearerToken: token, message: "Add option 1", searchTurnId: search.searchTurnId,
  });
  assert.equal((added1.cart?.items as { dishId: string }[])[0].dishId, firstDishId);

  const agent2 = new GenieAgent({
    mcpServerUrl: `${baseUrl}/mcp`,
    sessions: new InMemorySessionStore(),
    planner: {
      async nextStep() {
        return { type: "tool_calls", calls: [{ name: "search_restaurants", args: { cuisine: "North Indian" } }] };
      },
    },
  });
  const user2 = await makeEvalUser({ city: "Mumbai", diet: "nonveg", allergens: ["soy"], budget: 1000 });
  const search2 = await agent2.handleMessage({ user: user2.user, bearerToken: user2.token, message: "Spicy non vegetarian foods" });
  const added2 = await agent2.handleMessage({
    user: user2.user, bearerToken: user2.token, message: "Add the first one", searchTurnId: search2.searchTurnId,
  });
  assert.equal((added2.cart?.items as { dishId: string }[])[0].dishId, firstDishId);
});
