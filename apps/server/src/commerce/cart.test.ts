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
import { validateAndNormalizeCatalogue, type DishRecord, type RestaurantRecord } from "../db/catalogue.js";
import { AUTH_TOKEN_TTL_MS, paiseToRupees } from "../domain/constants.js";
import { CartService } from "./cart-service.js";
import { emptyCartState, type CartStore, type PersistedCartState } from "./cart-store.js";
import { CommerceService } from "./service.js";
import type { CatalogueStore } from "./store.js";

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
    const token = this.tokens.get(tokenHash);
    if (!token || token.revoked || token.expiresAt <= Date.now()) return null;
    const entry = this.users.get(token.userId);
    return entry ? { tokenId: token.id, user: { ...entry.profile } } : null;
  }

  async revokeAuthToken(tokenId: string) {
    for (const token of this.tokens.values()) {
      if (token.id === tokenId) token.revoked = true;
    }
  }
}

class MemoryCartStore implements CartStore {
  private carts = new Map<string, PersistedCartState>();

  private clone(state: PersistedCartState): PersistedCartState {
    return {
      ...state,
      items: state.items.map((item) => ({ ...item })),
    };
  }

  async getCart(userId: string): Promise<PersistedCartState> {
    return this.clone(this.carts.get(userId) ?? emptyCartState(userId));
  }

  async updateCartAtomically<T>(
    userId: string,
    mutate: (current: PersistedCartState) => Promise<{ next: PersistedCartState; result: T }>,
  ): Promise<T> {
    const snapshot = this.clone(this.carts.get(userId) ?? emptyCartState(userId));
    // Only commit `next` if `mutate` succeeds without throwing.
    const { next, result } = await mutate(snapshot);
    this.carts.set(userId, this.clone(next));
    return result;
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

  async getRestaurantById(restaurantId: string) {
    return this.restaurants.find((r) => r.id === restaurantId) ?? null;
  }

  async listDishesByRestaurantIds(restaurantIds: string[]) {
    const idSet = new Set(restaurantIds);
    return this.dishes.filter((d) => idSet.has(d.restaurantId));
  }

  async getDishesByIds(dishIds: string[]) {
    const idSet = new Set(dishIds);
    return this.dishes.filter((d) => idSet.has(d.id));
  }
}

let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let baseUrl = "";

before(async () => {
  const rawRestaurants = JSON.parse(await readFile(path.join(rawDir, "restaurants.json"), "utf8"));
  const rawDishes = JSON.parse(await readFile(path.join(rawDir, "dishes.json"), "utf8"));
  const { restaurants, dishes } = validateAndNormalizeCatalogue(rawRestaurants, rawDishes);

  const catalogueStore = new MemoryCatalogueStore(restaurants, dishes);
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
    cartService: new CartService(new MemoryCartStore(), catalogueStore),
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function createEvalToken(profile: {
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[];
  city: string;
  budget: number;
}): Promise<string> {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(profile),
  });
  assert.equal(res.status, 201);
  return (await res.json()).token;
}

test("all four cart demonstrations: qty update, direct excluded add, failed atomic swap, and user B isolation", async () => {
  const tokenA = await createEvalToken({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 500,
  });
  const tokenB = await createEvalToken({
    diet: "nonveg",
    allergens: [],
    city: "Bengaluru",
    budget: 1000,
  });

  const authA = { authorization: `Bearer ${tokenA}`, "content-type": "application/json" };
  const authB = { authorization: `Bearer ${tokenB}`, "content-type": "application/json" };

  const userAId = (await (await fetch(`${baseUrl}/api/profile`, { headers: authA })).json()).user.id;
  const userBId = (await (await fetch(`${baseUrl}/api/profile`, { headers: authB })).json()).user.id;
  assert.notEqual(userAId, userBId);

  // Initial cart state
  const emptyA = (await (await fetch(`${baseUrl}/api/cart`, { headers: authA })).json()).cart;
  assert.equal(emptyA.revision, 1);
  assert.equal(emptyA.itemCount, 0);
  assert.equal(emptyA.subtotalPaise, 0);

  // DEMO 1: Add suitable dish D2114 (₹272, veg, no peanut) with spoofed client price ignored
  const add1Res = await fetch(`${baseUrl}/api/cart/items`, {
    method: "POST",
    headers: authA,
    body: JSON.stringify({ dishId: "D2114", quantity: 1, price: 1 }),
  });
  assert.equal(add1Res.status, 200);
  const cartAfterAdd = (await add1Res.json()).cart;
  assert.equal(cartAfterAdd.revision, 2);
  assert.equal(cartAfterAdd.items[0].dishId, "D2114");
  assert.equal(cartAfterAdd.items[0].quantity, 1);
  assert.equal(cartAfterAdd.subtotalPaise, 27200); // authoritative DB price, NOT spoofed 1

  // Set quantity to 2
  const qty2Res = await fetch(`${baseUrl}/api/cart/items/D2114`, {
    method: "PATCH",
    headers: authA,
    body: JSON.stringify({ quantity: 2 }),
  });
  assert.equal(qty2Res.status, 200);
  const cartQty2 = (await qty2Res.json()).cart;
  assert.equal(cartQty2.revision, 3);
  assert.equal(cartQty2.items[0].quantity, 2);
  assert.equal(cartQty2.subtotalPaise, 54400);
  assert.equal(cartQty2.subtotalRupees, 544);
  assert.equal(cartQty2.exceedsProfileBudget, true); // soft warning vs profile default ₹500

  // DEMO 2: Try to add excluded dishes directly by ID (allergen, diet, closed restaurant)
  const addPeanut = await fetch(`${baseUrl}/api/cart/items`, {
    method: "POST",
    headers: authA,
    body: JSON.stringify({ dishId: "D2103", quantity: 1 }), // Lemon Rice with peanut
  });
  assert.equal(addPeanut.status, 422);
  assert.equal((await addPeanut.json()).code, "ALLERGEN_CONFLICT");

  const addNonveg = await fetch(`${baseUrl}/api/cart/items`, {
    method: "POST",
    headers: authA,
    body: JSON.stringify({ dishId: "D2121", quantity: 1 }), // Chettinad Chicken
  });
  assert.equal(addNonveg.status, 422);
  assert.equal((await addNonveg.json()).code, "DIET_VIOLATION");

  const addClosed = await fetch(`${baseUrl}/api/cart/items`, {
    method: "POST",
    headers: authA,
    body: JSON.stringify({ dishId: "D0301", quantity: 1 }), // Closed restaurant R013
  });
  assert.equal(addClosed.status, 409);
  assert.equal((await addClosed.json()).code, "RESTAURANT_CLOSED");

  // Confirm cart revision & total unchanged after rejected direct adds
  const cartAfterRejects = (await (await fetch(`${baseUrl}/api/cart`, { headers: authA })).json()).cart;
  assert.equal(cartAfterRejects.revision, 3);
  assert.equal(cartAfterRejects.items[0].dishId, "D2114");
  assert.equal(cartAfterRejects.items[0].quantity, 2);
  assert.equal(cartAfterRejects.subtotalPaise, 54400);

  // DEMO 3: Atomic failed swap (D2114 -> peanut dish D2103) leaves original dish, qty & revision intact
  const failedSwap = await fetch(`${baseUrl}/api/cart/items/replace`, {
    method: "POST",
    headers: authA,
    body: JSON.stringify({ fromDishId: "D2114", toDishId: "D2103" }),
  });
  assert.equal(failedSwap.status, 422);
  assert.equal((await failedSwap.json()).code, "ALLERGEN_CONFLICT");

  const cartAfterFailedSwap = (await (await fetch(`${baseUrl}/api/cart`, { headers: authA })).json()).cart;
  assert.equal(cartAfterFailedSwap.revision, 3);
  assert.equal(cartAfterFailedSwap.items.length, 1);
  assert.equal(cartAfterFailedSwap.items[0].dishId, "D2114");
  assert.equal(cartAfterFailedSwap.items[0].quantity, 2);
  assert.equal(cartAfterFailedSwap.subtotalPaise, 54400);

  // DEMO 4: User B cannot read or mutate User A's cart (even passing userId=userA)
  const bRead = await fetch(`${baseUrl}/api/cart?userId=${userAId}`, { headers: authB });
  assert.equal(bRead.status, 200);
  const bCart = (await bRead.json()).cart;
  assert.equal(bCart.userId, userBId);
  assert.equal(bCart.itemCount, 0);
  assert.equal(bCart.revision, 1);

  const bPatch = await fetch(`${baseUrl}/api/cart/items/D2114`, {
    method: "PATCH",
    headers: authB,
    body: JSON.stringify({ userId: userAId, quantity: 9 }),
  });
  assert.equal(bPatch.status, 404);
  assert.equal((await bPatch.json()).code, "ITEM_NOT_IN_CART");

  const bDelete = await fetch(`${baseUrl}/api/cart/items/D2114?userId=${userAId}`, {
    method: "DELETE",
    headers: authB,
  });
  assert.equal(bDelete.status, 404);

  // User A's cart is completely untouched
  const aFinal = (await (await fetch(`${baseUrl}/api/cart`, { headers: authA })).json()).cart;
  assert.equal(aFinal.revision, 3);
  assert.equal(aFinal.items[0].quantity, 2);
  assert.equal(aFinal.subtotalPaise, 54400);
});

test("explicit request budget ('under ₹300') persists across quantity changes until deliberately revised", async () => {
  const token = await createEvalToken({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 500,
  });
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  // Add D2114 (₹272) with explicit "under ₹300" request limit
  const addRes = await fetch(`${baseUrl}/api/cart/items`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ dishId: "D2114", quantity: 1, requestBudgetRupees: 300 }),
  });
  assert.equal(addRes.status, 200);
  const c1 = (await addRes.json()).cart;
  assert.equal(c1.revision, 2);
  assert.equal(c1.requestBudgetRupees, 300);

  // Setting quantity to 2 (₹544 > ₹300) MUST be rejected while preserving limit & revision
  const overRes = await fetch(`${baseUrl}/api/cart/items/D2114`, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ quantity: 2 }),
  });
  assert.equal(overRes.status, 422);
  assert.equal((await overRes.json()).code, "REQUEST_BUDGET_EXCEEDED");

  // Deliberately revise request budget limit to ₹600
  const reviseRes = await fetch(`${baseUrl}/api/cart/budget`, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ requestBudgetRupees: 600 }),
  });
  assert.equal(reviseRes.status, 200);
  const c2 = (await reviseRes.json()).cart;
  assert.equal(c2.revision, 3);
  assert.equal(c2.requestBudgetRupees, 600);

  // Now quantity 2 (₹544 <= ₹600) succeeds!
  const qty2Res = await fetch(`${baseUrl}/api/cart/items/D2114`, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ quantity: 2 }),
  });
  assert.equal(qty2Res.status, 200);
  const c3 = (await qty2Res.json()).cart;
  assert.equal(c3.revision, 4);
  assert.equal(c3.items[0].quantity, 2);
  assert.equal(c3.subtotalRupees, 544);
});

test("cross-restaurant append and explicit swap merging into an existing line", async () => {
  const token = await createEvalToken({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 500,
  });
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  // Add D2114 from R085
  assert.equal(
    (
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ dishId: "D2114", quantity: 1 }),
      })
    ).status,
    200,
  );

  // Append D0604 without dropping D2114.
  const diffRes = await fetch(`${baseUrl}/api/cart/items`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ dishId: "D0604", quantity: 1 }),
  });
  assert.equal(diffRes.status, 200);
  const mixed = (await diffRes.json()).cart;
  assert.deepEqual(mixed.items.map((i: { restaurantId: string }) => i.restaurantId), ["R085", "R025"]);

  // Replacing D2114 (R085) with suitable D0604 (R025) succeeds atomically
  const swapRes = await fetch(`${baseUrl}/api/cart/items/replace`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ fromDishId: "D2114", toDishId: "D0604" }),
  });
  assert.equal(swapRes.status, 200);
  const swapped = (await swapRes.json()).cart;
  assert.equal(swapped.restaurantId, "R025");
  assert.equal(swapped.items[0].dishId, "D0604");
  assert.equal(swapped.items[0].quantity, 2);
  assert.equal(swapped.revision, 4);
});
