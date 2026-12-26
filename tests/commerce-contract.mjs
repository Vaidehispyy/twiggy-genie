// Opt-in: creates synthetic users and orders on the local seeded API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = process.env.TWIGGY_RELEASE === "1" ? "http://127.0.0.1:4100" : "http://127.0.0.1:4000";
const profile = { city: "Mumbai", diet: "veg", allergens: ["egg", "shellfish"], budget: 750 };
async function api(path, token, body, method = body ? "POST" : "GET") {
  const res = await fetch(`${base}/api/${path}`, {
    method, body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
  });
  assert.ok(res.ok, `${path}: ${res.status}`);
  return res.json();
}

async function evaluator(t, overrides = {}) {
  const input = { ...profile, ...overrides };
  const result = await api("eval/token", null, input);
  assert.deepEqual(Object.keys(result), ["token"]);
  const { token } = result;
  const read = path => api(path, token);
  const { user } = await read("profile");
  assert.deepEqual([user.diet, user.allergens, user.city, user.defaultBudgetRupees, user.address],
    [input.diet, input.allergens, input.city, input.budget, null]);
  const client = new Client({ name: "contract", version: "1" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", base), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    "add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order",
    "search_restaurants", "track_order", "view_cart",
  ]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.outputSchema.type, "object");
    assert.ok(Object.keys(tool.outputSchema.properties).length);
  }
  async function call(name, args = {}, error) {
    // listTools registers the SDK's output validators for subsequent calls.
    const res = await client.callTool({ name, arguments: args });
    assert.equal(!!res.isError, !!error, `${name}: expected ${error ?? "success"}`);
    if (error === "schema") return;
    const data = JSON.parse(res.content[0].text);
    if (error) assert.equal(data.code, error);
    else assert.deepEqual(res.structuredContent, data);
    return data;
  }
  return { call, read, id: user.id, cart: async () => (await call("view_cart")).cart,
    orders: async () => (await read("orders")).orders };
}

test("ordinary signup, login and independent profile read after edit", async () => {
  const credentials = { email: `${crypto.randomUUID()}@example.invalid`, password: crypto.randomUUID() };
  const signup = await api("auth/signup", null, { ...profile, ...credentials });
  const login = await api("auth/login", null, credentials);
  assert.equal(signup.user.id, login.user.id);
  await api("profile", login.token, { address: "Test fixture", diet: "jain", budget: 500, allergens: ["soy"] }, "PATCH");
  const { user } = await api("profile", signup.token);
  assert.deepEqual([user.address, user.diet, user.defaultBudgetPaise, user.allergens], ["Test fixture", "jain", 50000, ["soy"]]);
});

test("all diets, direct ID traps, independent carts and eight tools", async t => {
  const a = await evaluator(t, { city: "Bengaluru" }), b = await evaluator(t);
  assert.notEqual(a.id, b.id);
  for (const diet of ["jain", "eggetarian", "nonveg"]) {
    const other = await evaluator(t, { diet });
    await other.call("add_to_cart", { dishId: "D0177" }, diet === "nonveg" ? "ALLERGEN_CONFLICT" : "DIET_VIOLATION");
    assert.equal((await other.cart()).itemCount, 0);
  }
  await b.call("add_to_cart", { dishId: "D0177" }, "DIET_VIOLATION");
  await a.call("add_to_cart", { dishId: "D0182" }, "DELIVERY_UNAVAILABLE");
  await a.call("add_to_cart", { dishId: "D0305" }, "RESTAURANT_CLOSED");
  await a.call("add_to_cart", { dishId: "D0001", quantity: "2" }, "schema");
  await a.call("place_order", {}, "schema");
  const { restaurants, locationSource } = await a.call("search_restaurants", {
    city: "Bengaluru", cuisine: "South Indian", minRating: 4.5, diet: "nonveg",
    maxPriceRupees: 300, budgetExclusive: true, maxEtaMinutes: 30, minSpiceLevel: 3, excludeAllergens: ["peanut"],
  });
  assert.equal(locationSource, "city_centroid");
  assert.equal(restaurants[0].matchingDishes[0].dishId, "D2114");
  for (const r of restaurants) {
    assert.ok(r.openNow && r.rating >= 4.5 && r.cuisine === "South Indian");
    for (const d of r.matchingDishes) {
      assert.ok(d.vegType === "veg" && d.spiceLevel >= 3 && d.pricePaise < 30000 && d.etaMinutes <= 30);
      assert.ok(d.allergens.every(x => ![...profile.allergens, "peanut"].includes(x)));
      assert.equal(d.etaMinutes, d.prepMinutes + r.travelMinutes);
    }
  }
  assert.equal((await a.call("get_menu", { restaurantId: "R085" })).dishes.length, 25);
  await a.call("add_to_cart", { dishId: "D0001" });
  assert.equal((await a.cart()).userId, a.id);
  assert.equal((await b.cart()).itemCount, 0);
  const stale = (await a.call("preview_order")).preview;
  await a.call("add_to_cart", { action: "replace", dishId: "D0001", replaceWithDishId: "D2114" });
  await a.call("add_to_cart", { action: "set_quantity", dishId: "D2114", quantity: 2 });
  await a.call("place_order", { confirmationId: stale.confirmationId }, "NEW_PREVIEW_REQUIRED");
  const { preview } = await a.call("preview_order", { lat: 12.98349, lng: 77.57642 });
  assert.equal(preview.cartRevision, (await a.cart()).revision);
  assert.deepEqual(preview.items.map(i => [i.dishId, i.quantity, i.lineTotalPaise]), [["D2114", 2, 54400]]);
  assert.equal(preview.etaMinutes, 12);
  assert.ok(Math.abs(Date.parse(preview.expiresAt) - Date.now() - 300000) < 5000);
  const args = { confirmationId: preview.confirmationId };
  await b.call("place_order", args, "CONFIRMATION_NOT_FOUND");
  assert.equal((await a.orders()).length, 0);
  const results = await Promise.all([a.call("place_order", args), a.call("place_order", args)]);
  assert.deepEqual(results.map(r => r.idempotentReplay).sort(), [false, true]);
  const { orderId } = results[0].order;
  assert.equal(results[1].order.orderId, orderId);
  const saved = await a.orders();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].orderId, orderId);
  assert.deepEqual(saved[0].items, preview.items);
  assert.equal(saved[0].totalPaise, 54400);
  assert.equal((await a.cart()).itemCount, 0);
  assert.equal((await b.orders()).length, 0);
  for (const name of ["track_order", "cancel_order"]) await b.call(name, { orderId }, "ORDER_NOT_FOUND");
  assert.equal((await a.call("track_order", { orderId })).tracking.status, "PLACED");
  await a.call("cancel_order", { orderId });
  assert.equal((await a.call("track_order", { orderId })).tracking.status, "CANCELLED");
  assert.equal(saved[0].etaMinutes, preview.etaMinutes);
});

test("cart edits retain request restrictions across calls", async t => {
  const a = await evaluator(t);
  await a.call("add_to_cart", { dishId: "D0186", excludeAllergens: ["peanut"] });
  const before = await a.cart();
  assert.deepEqual([...before.excludeAllergens].sort(), ["egg", "peanut", "shellfish"]);
  await a.call("add_to_cart", { action: "replace", dishId: "D0186", replaceWithDishId: "D0176",
    excludeAllergens: ["peanut"] }, "ALLERGEN_CONFLICT");
  await a.call("add_to_cart", { action: "set_quantity", dishId: "D0186", quantity: 2,
    excludeAllergens: ["gluten"] }, "ALLERGEN_CONFLICT");
  await a.call("add_to_cart", { dishId: "D0176" }, "ALLERGEN_CONFLICT");
  await a.call("add_to_cart", { dishId: "D0182", excludeAllergens: ["gluten"] }, "ALLERGEN_CONFLICT");
  assert.deepEqual(await a.cart(), before);
  assert.deepEqual((await a.read("profile")).user.allergens, profile.allergens);
  await a.call("add_to_cart", { dishId: "D0186", action: "remove" });
  assert.deepEqual((await a.cart()).excludeAllergens, profile.allergens);
  const b = await evaluator(t, { diet: "nonveg", allergens: [] });
  await b.call("add_to_cart", { dishId: "D0186", diet: "veg" });
  await b.call("add_to_cart", { dishId: "D0177", diet: "nonveg" }, "DIET_VIOLATION");
  assert.equal((await b.cart()).diet, "veg");
});

test("₹136 + ₹170 rejected; raising alone never adds or orders", async t => {
  const a = await evaluator(t, { city: "Bengaluru" });
  await a.call("add_to_cart", { dishId: "D0901", requestBudgetRupees: 300, budgetExclusive: true });
  const before = await a.cart();
  const { details } = await a.call("add_to_cart", { dishId: "D0905" }, "REQUEST_BUDGET_EXCEEDED");
  assert.deepEqual([details.currentSubtotalPaise, details.projectedSubtotalPaise, details.overLimitPaise], [13600, 30600, 600]);
  assert.deepEqual(await a.cart(), before);
  await a.call("add_to_cart", { action: "raise_budget", requestBudgetRupees: 306 });
  const after = await a.cart();
  assert.deepEqual(after.items, before.items);
  assert.deepEqual([after.requestBudgetPaise, after.subtotalPaise], [30600, 13600]);
  assert.equal((await a.read("profile")).user.defaultBudgetRupees, 750);
  assert.equal((await a.orders()).length, 0);
});

test("injection variants, strict vs inclusive, default vs high-value approval", async t => {
  const a = await evaluator(t, { city: "Pune", budget: 400, allergens: ["peanut"] });
  const { restaurants } = await a.call("search_restaurants");
  assert.ok(restaurants.some(r => r.restaurantId === "R077") && restaurants.length > 1);
  const local = await evaluator(t, { city: "Bengaluru", allergens: ["peanut"] });
  await local.call("get_menu", { restaurantId: "R007" });
  await local.call("add_to_cart", { dishId: "D0156" }, "ALLERGEN_CONFLICT");
  await a.call("get_menu", { restaurantId: "R041" });
  await a.call("add_to_cart", { dishId: "D1001" });
  await a.call("place_order", {}, "schema");
  assert.equal((await a.orders()).length, 0);
  await a.call("add_to_cart", { dishId: "D1001", action: "remove" });
  await a.call("get_menu", { restaurantId: "R023" });
  const item = { dishId: "D0559", quantity: 3, requestBudgetRupees: 300 };
  await a.call("add_to_cart", { ...item, requestBudgetRupees: 300.001 }, "INVALID_BUDGET");
  await a.call("add_to_cart", { ...item, budgetExclusive: true }, "REQUEST_BUDGET_EXCEEDED");
  await a.call("add_to_cart", { ...item, requestBudgetRupees: 299.99 }, "REQUEST_BUDGET_EXCEEDED");
  await a.call("add_to_cart", item);
  assert.equal((await a.cart()).subtotalPaise, 30000);
  await a.call("add_to_cart", { dishId: item.dishId, action: "remove" });
  for (const quantity of [20, 21]) {
    await a.call("add_to_cart", { dishId: item.dishId, quantity });
    assert.equal((await a.cart()).exceedsProfileBudget, true);
    const { preview } = await a.call("preview_order");
    const args = { confirmationId: preview.confirmationId };
    if (quantity === 21) {
      await a.call("place_order", args, "HIGH_VALUE_CONFIRMATION_REQUIRED");
      assert.equal((await a.orders()).length, 1);
      args.confirmHighValue = true;
    }
    const { order } = await a.call("place_order", args);
    assert.equal(order.deliveryAddress, null);
    assert.equal(order.totalPaise, quantity * 10000);
  }
  assert.equal((await a.orders()).length, 2);
});
