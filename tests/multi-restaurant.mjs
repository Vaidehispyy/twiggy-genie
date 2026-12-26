// Opt-in against the running app. Creates isolated eval users and one test order.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const api = process.env.LIVE_API_URL
  ? new URL(process.env.LIVE_API_URL).origin
  : process.env.TWIGGY_RELEASE === "1" ? "http://localhost:4100" : "http://localhost:4000";
if (process.env.LIVE_API_URL) assert.equal(new URL(api).protocol, "https:");
console.log("Mixed cart MCP:", new URL(api).hostname);
for (const limit of [980, 3000, 1000]) {
  const signup = await fetch(`${api}/api/eval/token`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ city: "Bengaluru", diet: "veg", allergens: [], budget: limit }),
  });
  assert.equal(signup.status, 201);
  const { token } = await signup.json();
  const headers = { Authorization: `Bearer ${token}` };
  const client = new Client({ name: "multi-restaurant", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp`), { requestInit: { headers } }));
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text);
  }
  try {
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), [
      "add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart",
    ]);
    const { cart: before } = await call("add_to_cart", { dishId: "D2415", quantity: 2, requestBudgetRupees: limit });
    assert.equal(before.subtotalPaise, 57200);
    const add = () => call("add_to_cart", { dishId: "D0621" });
    if (limit === 980) {
      assert.equal((await add()).code, "REQUEST_BUDGET_EXCEEDED");
      assert.deepEqual((await call("view_cart")).cart, before);
      console.log("₹980: rejected; ₹572 basket and revision unchanged");
      continue;
    }
    const stale = (await call("preview_order")).preview;
    if (limit === 1000) {
      const concurrent = await Promise.all([add(), add()]);
      assert.equal(concurrent.filter(r => r.cart).length, 1);
      assert.equal(concurrent.filter(r => r.code === "REQUEST_BUDGET_EXCEEDED").length, 1);
    } else {
      assert.ok((await add()).cart);
    }
    const { cart } = await call("view_cart");
    const lines = basket => basket.items.map(i => [i.restaurantId, i.restaurantName, i.dishId, i.quantity, i.unitPricePaise]).sort();
    assert.deepEqual(lines(cart), [["R025", "Dosa Co 25", "D0621", 1, 40900], ["R097", "Dosa Junction 97", "D2415", 2, 28600]]);
    assert.equal(cart.itemCount, 3);
    assert.equal(cart.subtotalPaise, 98100);
    assert.equal(cart.revision, before.revision + 1);
    assert.equal((await call("place_order", { confirmationId: stale.confirmationId })).code, "NEW_PREVIEW_REQUIRED");
    const history = await fetch(`${api}/api/orders`, { headers });
    assert.equal(history.status, 200);
    assert.deepEqual((await history.json()).orders, []);
    if (limit === 1000) {
      console.log("₹1,000 concurrent adds: one accepted, one rejected; ₹981 saved");
      continue;
    }
    assert.equal(cart.requestBudgetPaise - cart.subtotalPaise, 201900);
    const { preview } = await call("preview_order");
    assert.deepEqual(lines(preview), lines(cart));
    assert.equal(preview.totalPaise, 98100);
    const approve = () => call("place_order", { confirmationId: preview.confirmationId });
    const { order } = await approve();
    assert.deepEqual(lines(order), lines(cart));
    assert.equal((await approve()).order.orderId, order.orderId);
    const { tracking } = await call("track_order", { orderId: order.orderId });
    assert.deepEqual(lines(tracking), lines(cart));
    const { orders } = await (await fetch(`${api}/api/orders`, { headers })).json();
    assert.equal(orders.length, 1);
    assert.deepEqual(lines(orders[0]), lines(cart));
    assert.equal((await call("view_cart")).cart.itemCount, 0);
    console.log("₹3,000: ₹572 → ₹981, 3 portions, ₹2,019 left. Preview, stale rejection, placement, replay, tracking and history passed.");
  } finally {
    await client.close();
  }
}
