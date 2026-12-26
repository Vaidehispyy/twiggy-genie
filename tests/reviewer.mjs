// Opt-in public smoke tests. Creates disposable users and one simulated order per journey.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const api = "https://twiggy-genie-api-judging.vercel.app";
const web = "https://twiggy-genie-judging.vercel.app";
let stage = "target";

async function browserJourney() {
  assert.ok(process.env.LIVE_WEB_URL === web);
  console.log(new URL(web).hostname);
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const origins = new Set();
    page.on("request", req => origins.add(new URL(req.url()).origin));
    const panel = page.locator(".cart-desktop");
    const wait = (path, method = "POST") => page.waitForResponse(
      r => r.url() === api + path && r.request().method() === method, { timeout: 90000 });
    const read = path => page.evaluate(async url => {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${sessionStorage.getItem("twiggy_genie_token")}` },
      });
      if (!response.ok) throw new Error();
      return response.json();
    }, `${api}/api/${path}`);
    async function chat(action) {
      const [response] = await Promise.all([wait("/api/chat/stream"), action()]);
      assert.match(response.headers()["content-type"], /text\/event-stream/);
      const text = await response.text();
      assert.match(text, /event: delta/);
      await page.waitForSelector(".composer input:enabled");
      return JSON.parse(text.match(/event: done\ndata: (.*)/)[1]);
    }
    stage = "signup";
    await page.goto(web);
    await page.click("#auth-tab-signup");
    await page.fill("#auth-email", `review-${crypto.randomUUID()}@example.com`);
    await page.fill("#auth-password", crypto.randomUUID());
    await page.fill("#auth-name", "Mira Demo");
    await page.selectOption("#auth-city", "Mumbai");
    await page.selectOption("#auth-diet", "veg");
    await page.click(".auth-form button[type=submit]");
    await page.waitForSelector(".composer input:enabled");
    stage = "dish search";
    const result = await chat(async () => {
      await page.fill(".composer input", "Find spicy vegetarian food under ₹300, no peanuts, arriving within 30 minutes.");
      await page.press(".composer input", "Enter");
    });
    const choices = result.toolEvents.find(t => t.search)?.search.choices ?? [];
    const index = choices.findIndex(d => d.priceRupees * 2 < 300);
    assert.ok(index >= 0, "No eligible pair");
    const dish = choices[index];
    const option = page.locator(".dish-choice").nth(index);
    assert.ok((await option.innerText()).includes(dish.name));
    stage = "selected option";
    await chat(() => option.locator("button").click());
    const { cart } = await read("cart");
    assert.deepEqual(cart.items.map(i => [i.dishId, i.quantity]), [[dish.dishId, 1]]);
    stage = "quantity and preview";
    const total = `₹${2 * dish.priceRupees}`;
    await panel.locator('[aria-label^="Increase quantity"]').click();
    await panel.locator(".cart-totals strong").filter({ hasText: total }).waitFor();
    const [response] = await Promise.all([wait("/api/orders/preview"), panel.getByText("Preview Order").click()]);
    const { preview } = await response.json();
    assert.equal(preview.totalPaise, 200 * dish.priceRupees);
    assert.deepEqual(preview.items.map(i => [i.dishId, i.quantity]), [[dish.dishId, 2]]);
    assert.equal(await panel.locator(".preview-total strong").innerText(), total);
    assert.equal((await read("orders")).orders.length, 0);
    stage = "explicit approval and tracking";
    const [placed] = await Promise.all([wait("/api/orders"), panel.getByText("Confirm & Place Order", { exact: true }).click()]);
    const { order } = await placed.json();
    await panel.getByText("Confirmed Order").waitFor();
    const { tracking } = await read(`orders/${order.orderId}/track`);
    const { orders } = await read("orders");
    assert.deepEqual(orders.map(o => o.orderId), [order.orderId]);
    assert.equal(tracking.orderId, order.orderId);
    assert.equal(orders[0].totalPaise, preview.totalPaise);
    assert.deepEqual(orders[0].items.map(i => [i.dishId, i.quantity]), [[dish.dishId, 2]]);
    assert.deepEqual(origins, new Set([web, api]));
    console.log("Web:", dish.dishId, "×2", total, "one order", tracking.status);
  } finally {
    await browser.close();
  }
}

async function mcpJourney() {
  stage = "eval token";
  const response = await fetch(`${api}/api/eval/token`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ city: "Bengaluru", diet: "veg", allergens: ["peanut"], budget: 600 }),
  });
  assert.equal(response.status, 201);
  const { token } = await response.json();
  assert.ok(token);
  const headers = { Authorization: `Bearer ${token}` };
  const client = new Client({ name: "twiggy-review", version: "1" });
  async function call(name, args = {}, rejection) {
    stage = name;
    const result = await client.callTool({ name, arguments: args });
    const data = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), Boolean(rejection));
    if (rejection) assert.equal(data.code, rejection);
    return data;
  }
  try {
    stage = "MCP discovery";
    await client.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`), { requestInit: { headers } }));
    const names = (await client.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual(names, ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order",
      "search_restaurants", "track_order", "view_cart"]);
    console.log(names.join(", "));
    const { restaurants } = await call("search_restaurants", { maxPriceRupees: 300 });
    const { restaurantId, matchingDishes } = restaurants[0];
    const { dishId, priceRupees } = matchingDishes[0];
    const { dishes } = await call("get_menu", { restaurantId });
    assert.ok(dishes.some(d => d.dishId === dishId && d.allowedForProfile && d.priceRupees === priceRupees));
    const { cart } = await call("add_to_cart", { dishId });
    assert.equal(cart.items[0].dishId, dishId);
    assert.deepEqual((await call("view_cart")).cart, cart);
    await call("add_to_cart", { dishId: "D2103" }, "ALLERGEN_CONFLICT");
    assert.deepEqual((await call("view_cart")).cart, cart);
    console.log("Allergen block preserved basket and revision");
    const { preview } = await call("preview_order");
    assert.equal(preview.totalPaise, priceRupees * 100);
    const { order } = await call("place_order", { confirmationId: preview.confirmationId });
    assert.equal(order.totalPaise, preview.totalPaise);
    assert.equal(order.items[0].dishId, dishId);
    const args = { orderId: order.orderId };
    const { tracking } = await call("track_order", args);
    assert.equal(tracking.orderId, order.orderId);
    assert.ok(tracking.canCancel && ["PLACED", "ACCEPTED"].includes(tracking.status));
    await call("cancel_order", args);
    assert.equal((await call("track_order", args)).tracking.status, "CANCELLED");
    const { orders } = await (await fetch(`${api}/api/orders`, { headers })).json();
    assert.deepEqual(orders.map(o => o.orderId), [order.orderId]);
    console.log("MCP:", dishId, `₹${priceRupees}`, tracking.status, "→ CANCELLED, one order");
  } finally {
    await client.close();
  }
}

try {
  assert.ok(process.env.LIVE_API_URL === api);
  console.log(new URL(api).hostname);
  if (process.argv[2] === "web") await browserJourney();
  else if (process.argv[2] === "mcp") await mcpJourney();
  else throw new Error();
} catch (error) {
  console.error("Failed:", stage, error.name, error.stack?.match(/reviewer\.mjs:\d+/)?.[0]);
  process.exitCode = 1;
}
