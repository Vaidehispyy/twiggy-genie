// Opt-in local Chrome checks. Requires npm run dev and the seeded catalogue.
// purchase, multi, limit-consent, judges, high and budget-checkout each create one local test order. Never included in npm run eval.
// Run npm run test:journey -- simulated for the isolated follow-up outage.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const web = process.env.LIVE_WEB_URL || (process.env.TWIGGY_RELEASE === "1" ? "http://localhost:3101" : "http://localhost:3001");
const api = new URL(process.env.LIVE_API_URL || (process.env.TWIGGY_RELEASE === "1" ? "http://localhost:4100" : "http://localhost:4000")).origin;
if (process.env.LIVE_WEB_URL || process.env.LIVE_API_URL) {
  assert.ok(process.env.LIVE_WEB_URL && process.env.LIVE_API_URL, "Set both public origins");
  assert.deepEqual(process.argv.slice(2), ["judges"], "Only the judges journey supports public hosts");
  assert.equal(new URL(web).protocol, "https:");
  assert.equal(new URL(api).protocol, "https:");
  console.log("Judges targets:", new URL(web).origin, api);
}
const meal = "Find spicy vegetarian food under ₹300, no peanuts, arriving within 30 minutes.";

async function signup(page, budget, city = "Mumbai") {
  await page.goto(web);
  await page.click("#auth-tab-signup");
  await page.fill("#auth-email", `journey-${crypto.randomUUID()}@example.com`);
  await page.fill("#auth-password", crypto.randomUUID());
  await page.fill("#auth-name", "Journey Demo");
  await page.selectOption("#auth-city", city);
  await page.selectOption("#auth-diet", "veg");
  if (budget) await page.fill("#auth-budget", String(budget));
  const allergens = city === "Bengaluru" ? ["peanut"] : ["egg", "shellfish"];
  for (const allergen of allergens) await page.click(`[for=signup-allergen-${allergen}]`);
  await page.click(".auth-form button[type=submit]");
  await page.waitForSelector(".composer input:enabled");
}

// Read persisted state independently of the chat response.
async function read(page, path) {
  return page.evaluate(async url => {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${sessionStorage.getItem("twiggy_genie_token")}` },
    });
    if (!res.ok) throw new Error(`Read failed: ${res.status}`);
    return res.json();
  }, `${api}/api/${path}`);
}

async function send(page, message, button) {
  const response = page.waitForResponse(r =>
    r.request().method() === "POST" && r.url().endsWith("/api/chat/stream"), { timeout: 90000 })
    .then(r => {
      assert.ok(r.request().postDataJSON().message === message, "Unexpected chat command");
      return r.text();
    });
  if (button) await button.click();
  else {
    await page.fill(".composer input", message);
    await page.press(".composer input", "Enter");
  }
  const stream = await response;
  const done = stream.match(/event: done\ndata: (.*)/);
  assert.ok(done, `No completed response for ${message}`);
  await page.waitForSelector(".composer input:enabled");
  const result = JSON.parse(done[1]);
  const [{ cart }, { orders }] = await Promise.all([read(page, "cart"), read(page, "orders")]);
  const bubble = page.locator(".msg-bubble.assistant").last();
  const visible = (await bubble.innerText()).replace(/\s+/g, " ");
  const traces = page.locator(".msg-row.assistant").last().locator(".tool-label");
  assert.deepEqual(await traces.allTextContents(), result.toolEvents.map(e => e.label));
  const tools = result.toolEvents.map(e => `${e.toolName}:${e.outcome}`).join(", ");
  console.log(message, tools, visible.replace(/[0-9a-f-]{32,}/gi, "[id]"),
    cart.items.map(i => `${i.dishId}×${i.quantity}`).join(","), `₹${cart.subtotalRupees}`, `orders=${orders.length}`);
  if (cart.items.length) {
    const total = page.locator(".cart-desktop .cart-totals strong");
    await total.waitFor({ timeout: 4000 });
    assert.equal(await total.innerText(), `₹${cart.subtotalRupees}`);
  } else {
    await page.locator(".cart-desktop").getByText("Your basket is empty").waitFor({ timeout: 4000 });
  }
  return result;
}

async function checkMenu(page, result) {
  const choices = result.toolEvents.at(-1).search.choices;
  assert.ok(choices.length > 0 && choices.length <= 5);
  const bubble = page.locator(".msg-bubble.assistant").last();
  assert.equal(await bubble.locator("ol").count(), 1);
  assert.equal(await bubble.locator("p").count(), 0);
  assert.equal(await bubble.locator(".dish-choice button:enabled").count(), choices.length);
  const dietLabel = d => d.vegType === "nonveg" ? "Non-veg" : d.vegType === "egg" ? "Egg" : d.jainFriendly ? "Jain" : d.vegType === "veg" ? "Veg" : null;
  const rows = await bubble.locator(".dish-choice span").allTextContents();
  assert.deepEqual(rows, choices.map(d => `${d.name} · ${[d.restaurantName, dietLabel(d), d.spiceLevel !== undefined ? `Spice ${d.spiceLevel}/5` : null].filter(Boolean).join(" · ")} · ₹${d.priceRupees} · ${d.etaMinutes} min`));
  assert.equal(new Set(choices.map(d => d.dishId)).size, choices.length);
  console.log(rows.map((row, i) => `${choices[i].dishId}: ${row}`));
  return choices[0];
}

// npm run test:journey -- selection. Reuse the exact displayed turn, even after panel resets.
async function selection(page) {
  const result = await send(page, meal);
  const first = await checkMenu(page, result);
  const { turnId, choices } = result.toolEvents.at(-1).search;
  assert.equal(first.dishId, "D1238", "Expected Pani Puri (Special) as the first displayed choice");
  const seedIndex = choices.findIndex(d => d.restaurantId === first.restaurantId && d.priceRupees === 170);
  assert.ok(seedIndex > 0, "Expected a ₹170 dish from the same restaurant");
  const seed = choices[seedIndex];
  const buttons = page.locator(".dish-choice button");
  const reset = async () => {
    await page.click('.cart-desktop [aria-label^="Decrease quantity"]');
    await page.waitForSelector(".composer input:enabled");
  };
  for (const seeded of [false, true]) {
    if (seeded) await send(page, `Add option ${seedIndex + 1}`, buttons.nth(seedIndex));
    const outcomes = [];
    for (const click of [true, false]) {
      const { cart: before } = await read(page, "cart");
      assert.deepEqual(before.items.map(i => [i.dishId, i.quantity]), seeded ? [[seed.dishId, 1]] : []);
      assert.equal(before.subtotalRupees, seeded ? seed.priceRupees : 0);
      assert.equal(before.requestBudgetRupees, seeded ? 300 : null);
      const added = click ? await send(page, "Add option 1", buttons.first()) : await send(page, "Add the first one.");
      assert.equal(added.searchTurnId, turnId);
      assert.deepEqual(added.toolEvents.map(t => t.toolName), ["add_to_cart"]);
      const [tool] = added.toolEvents;
      assert.equal(tool.purpose, `Add 1× ${first.dishId} to cart`);
      const projected = before.subtotalRupees + first.priceRupees;
      const { cart: after } = await read(page, "cart");
      assert.equal(after.requestBudgetRupees, 300);
      if (seeded) {
        assert.ok(projected > 300);
        assert.equal(tool.outcome, "error");
        assert.match(tool.summary, /REQUEST_BUDGET_EXCEEDED/);
        assert.ok(added.reply.includes(`₹${projected}`) && added.reply.includes("₹300"));
        assert.equal(after.revision, before.revision);
        assert.equal(after.subtotalRupees, before.subtotalRupees);
      } else {
        assert.equal(tool.outcome, "ok");
        assert.equal(after.restaurantId, first.restaurantId);
        assert.deepEqual(after.items.map(i => [i.dishId, i.quantity]), [[first.dishId, 1]]);
        assert.equal(after.subtotalRupees, projected);
        await reset();
      }
      const observation = { operation: tool.purpose, initial: before.subtotalRupees, projected,
        saved: after.subtotalRupees, outcome: tool.outcome };
      console.log(click ? "Click 1" : "Typed first", observation);
      outcomes.push(observation);
    }
    assert.deepEqual(outcomes[0], outcomes[1]);
  }
}

async function multiRestaurant(page, limit) {
  const panel = page.locator(".cart-desktop");
  await send(page, "Find Jeera Rice (Special) from Dosa Junction 97");
  await send(page, "Add");
  await send(page, "Make it two");
  await panel.getByLabel("Edit order limit").click();
  await panel.getByLabel("Maximum order total (₹)").fill(String(limit));
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await panel.getByLabel("Edit order limit").waitFor();
  const { cart: before } = await read(page, "cart");
  assert.equal(before.subtotalPaise, 57200);
  assert.equal(before.requestBudgetRupees, limit);
  const menu = await send(page, "Find Paneer Butter Masala from Dosa Co 25");
  const choice = menu.toolEvents[0].search.choices.find(d => d.dishId === "D0621");
  assert.ok(choice);
  assert.equal(choice.index, 2);
  const reply = await send(page, `Add option ${choice.index}`, page.getByRole("button", { name: `Add ${choice.name} from ${choice.restaurantName} to cart` }));
  const { cart } = await read(page, "cart");
  if (limit === 980) {
    assert.deepEqual(cart, before);
    assert.match(reply.reply, /₹981.*₹980.*₹572/);
    return;
  }
  assert.deepEqual(cart.items.map(i => [i.restaurantId, i.dishId, i.quantity]).sort(), [["R025", "D0621", 1], ["R097", "D2415", 2]]);
  assert.equal(cart.itemCount, 3);
  assert.equal(cart.subtotalPaise, 98100);
  assert.equal(cart.requestBudgetPaise - cart.subtotalPaise, 201900);
  assert.match(reply.reply, /₹981 of ₹3,000/);
  assert.equal(await panel.locator(".cart-restaurant").count(), 2);
  await panel.getByRole("button", { name: "Preview Order" }).click();
  await panel.locator(".preview-total").waitFor();
  assert.equal(await panel.locator(".preview-items").count(), 2);
  assert.match(await panel.locator(".preview-total").innerText(), /₹981/);
  await preview(page, cart);
  assert.equal((await read(page, "orders")).orders.length, 0);
  await send(page, "yes");
  const { orders } = await read(page, "orders");
  assert.equal(orders.length, 1);
  const { tracking } = await read(page, `orders/${orders[0].orderId}/track`);
  const lines = items => items.map(i => [i.restaurantId, i.restaurantName, i.dishId, i.quantity, i.lineTotalPaise]).sort();
  for (const saved of [orders[0], tracking]) {
    assert.equal(saved.totalRupees, 981);
    assert.deepEqual(lines(saved.items), lines(cart.items));
  }
}

async function budgetRecovery(page) {
  const query = "Find vegetarian Street Food in Mumbai with minimum spice level 3, under ₹300, no peanuts, within 30 minutes.";
  const search = await send(page, query);
  const first = await checkMenu(page, search);
  assert.equal(first.dishId, "D1238");
  await send(page, "Add the first one");
  const { cart: before } = await read(page, "cart");
  assert.equal(before.subtotalRupees, 136);
  assert.equal(before.budgetExclusive, true);
  const panel = page.locator(".cart-desktop");
  const edit = panel.getByRole("button", { name: "Edit order limit" });
  const field = panel.getByLabel("Maximum order total (₹)");
  const save = panel.getByRole("button", { name: "Save", exact: true });
  await edit.press("Enter");
  assert.equal(await field.inputValue(), "300");
  await field.fill("135.99");
  await save.press("Enter");
  assert.match(await panel.getByRole("alert").innerText(), /Remove ₹0.01/);
  await field.fill("306.001");
  await save.click();
  assert.match(await panel.getByRole("alert").innerText(), /two decimal/);
  await field.fill("306");
  await page.route(`${api}/api/cart/budget`, route => route.fulfill({
    status: 503, json: { error: "Service unavailable" },
  }), { times: 1 });
  await save.press("Enter");
  await panel.getByRole("alert").waitFor();
  assert.match(await panel.getByRole("alert").innerText(), /Could not save the order limit/);
  assert.equal(await field.inputValue(), "306");
  await panel.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  assert.deepEqual((await read(page, "cart")).cart, before);
  console.log("Cancel and validation: unchanged revision", before.revision);
  const action = label => page.locator(".budget-actions").getByRole("button", { name: label, exact: true });
  const reject = async () => {
    const blocked = await send(page, "Add option 2");
    const row = page.locator(".msg-row.assistant").last();
    assert.equal(await row.locator(".tool-label").innerText(), "Item not added — over budget");
    const message = await row.locator(".msg-bubble").innerText();
    assert.match(message, /₹306.*₹6.*₹300.*₹136/);
    assert.doesNotMatch(message, /PATCH|\/api/);
    const chips = await page.locator(".starter-row button").allTextContents();
    assert.ok(chips.includes("Keep my cart") && !chips.includes("Add the first one"));
    await action("Raise limit to ₹306").waitFor();
    await action("Find a cheaper dish").waitFor();
    const { cart } = await read(page, "cart");
    assert.equal(cart.revision, before.revision);
    assert.deepEqual(cart.items, before.items);
    assert.equal(blocked.toolEvents[0].budget.overLimitPaise, 600);
    console.log(message, "Saved:", cart.subtotalRupees, "revision", cart.revision);
  };
  await reject();
  const chip = label => page.locator(".starter-row").getByText(label, { exact: true });
  const kept = await send(page, "Keep my cart", chip("Keep my cart"));
  assert.equal(kept.cart.revision, before.revision);
  console.log(kept.reply);
  await reject();
  const cheaper = await send(page, "Find a cheaper dish", action("Find a cheaper dish"));
  assert.deepEqual(cheaper.toolEvents.map(t => t.toolName), ["search_restaurants"]);
  await checkMenu(page, cheaper);
  for (const d of cheaper.toolEvents[0].search.choices) {
    assert.ok(d.priceRupees < 164 && d.etaMinutes <= 30 && d.spiceLevel >= 3 && d.vegType === "veg");
  }
  assert.equal((await read(page, "cart")).cart.revision, before.revision);
  assert.equal((await read(page, "cart")).cart.requestBudgetRupees, 300);
  await checkMenu(page, await send(page, query));
  await reject();
  const raised = await send(page, "Raise limit to ₹306", action("Raise limit to ₹306"));
  assert.match(raised.reply, /₹306.*Add Pav Bhaji \(Special\)/);
  const { cart } = await read(page, "cart");
  assert.equal(cart.requestBudgetRupees, 306);
  assert.equal(cart.budgetExclusive, false);
  assert.match(await panel.locator(".order-limit").innerText(), /Order limit ₹306/);
  assert.deepEqual(cart.items, before.items);
  assert.equal((await read(page, "profile")).user.defaultBudgetRupees, 750);
  console.log(raised.reply, "Saved:", cart.subtotalRupees);
  const label = "Add Pav Bhaji (Special)";
  const retry = await send(page, label, action(label));
  assert.deepEqual(retry.toolEvents.map(t => t.toolName), ["add_to_cart"]);
  const { cart: final } = await read(page, "cart");
  assert.equal(final.subtotalRupees, 306);
  assert.equal(final.requestBudgetRupees, 306);
  assert.equal((await read(page, "profile")).user.defaultBudgetRupees, 750);
  assert.equal((await read(page, "orders")).orders.length, 0);
  console.log(retry.reply, "Saved:", final.subtotalRupees);
  await panel.getByRole("button", { name: "Preview Order", exact: true }).click();
  await panel.locator(".preview-card").waitFor();
  await edit.click();
  await field.fill("310.25");
  await save.evaluate(el => { el.click(); el.click(); });
  await field.waitFor({ state: "detached" });
  const revised = (await read(page, "cart")).cart;
  assert.equal(revised.revision, final.revision + 1);
  assert.equal(revised.requestBudgetPaise, 31025);
  assert.equal(revised.subtotalPaise, 30600);
  assert.equal(await panel.locator(".preview-card").count(), 0);
  assert.equal((await read(page, "profile")).user.defaultBudgetRupees, 750);
  console.log("Double save: one revision, limit", revised.requestBudgetRupees, "preview invalidated");
}

async function budgetCheckout(page) {
  const panel = page.locator(".cart-desktop");
  const button = name => panel.getByRole("button", { name, exact: true });
  const action = name => page.locator(".budget-actions").getByRole("button", { name, exact: true });
  async function record(step, total, limit, count = 0) {
    await page.waitForSelector(".composer input:enabled");
    const [{ cart }, { user }, { orders }] = await Promise.all(
      ["cart", "profile", "orders"].map(path => read(page, path)),
    );
    const values = [cart.subtotalRupees, cart.requestBudgetRupees, user.defaultBudgetRupees, orders.length];
    console.log(step, "basket / limit / default / orders", values, "revision", cart.revision);
    assert.deepEqual(values, [total, limit, 750, count]);
    if (total) {
      assert.equal(await panel.locator(".cart-totals strong").innerText(), `₹${total}`);
      const exclusive = step === "First add" || step === "Rejected add";
      assert.equal(cart.budgetExclusive, exclusive);
      assert.equal(await panel.locator(".order-limit b").innerText(), `${exclusive ? "under " : ""}₹${limit}`);
    }
    return { cart, orders };
  }
  await record("Signup", 0, null);
  const result = await send(page, "Find vegetarian Street Food in Mumbai with minimum spice level 3, under ₹300, no peanuts, within 30 minutes.");
  await checkMenu(page, result);
  await record("Search", 0, null);
  const adds = page.locator(".dish-choice button");
  await send(page, "Add option 1", adds.first());
  const { cart: initial } = await record("First add", 136, 300);
  const blocked = await send(page, "Add option 2", adds.nth(1));
  assert.equal(blocked.toolEvents.at(-1).budget.overLimitPaise, 600);
  assert.deepEqual((await record("Rejected add", 136, 300)).cart, initial);
  const raise = "Raise limit to ₹306";
  const raised = await send(page, raise, action(raise));
  assert.match(raised.reply, /Add Pav Bhaji \(Special\)/);
  const { cart: revised } = await record("Raise", 136, 306);
  assert.deepEqual(revised.items, initial.items);
  assert.equal(revised.budgetExclusive, false);
  const retry = "Add Pav Bhaji (Special)";
  await send(page, retry, action(retry));
  const { cart: both } = await record("Confirm add", 306, 306);

  async function previewCart(cart) {
    const response = page.waitForResponse(r => r.url().endsWith("/api/orders/preview") && r.request().method() === "POST");
    await button("Preview Order").click();
    const { preview } = await (await response).json();
    assert.ok(preview.confirmationId && Date.parse(preview.expiresAt) > Date.now());
    assert.equal(preview.cartRevision, cart.revision);
    assert.equal(preview.totalPaise, cart.subtotalPaise);
    const lines = items => items.map(i => [i.dishId, i.name, i.quantity, i.unitPricePaise, i.lineTotalPaise]);
    assert.deepEqual(lines(preview.items), lines(cart.items));
    await button("Confirm & Place Order").waitFor();
    assert.deepEqual(await panel.locator(".preview-items li").allTextContents(),
      cart.items.map(i => `${i.quantity}× ${i.name}₹${i.lineTotalRupees}`));
    assert.equal(await panel.locator(".preview-total strong").innerText(), `₹${cart.subtotalRupees}`);
    console.log("Preview items", lines(preview.items));
    return preview;
  }
  await previewCart(both);
  await record("Preview", 306, 306);
  // Allow a second Pani Puri, then isolate the quantity change from the limit change.
  await button("Edit order limit").click();
  await panel.getByLabel("Maximum order total (₹)").fill("442");
  await button("Save").click();
  await button("Edit order limit").waitFor();
  assert.equal(await panel.locator(".preview-card").count(), 0);
  const { cart: edited } = await record("Edit limit", 306, 442);
  const old = await previewCart(edited);
  await record("Pre-edit preview", 306, 442);
  await button("Increase quantity of Pani Puri (Special)").click();
  await panel.locator(".preview-card").waitFor({ state: "detached" });
  const { cart: changed } = await record("Quantity +1", 442, 442);
  const stale = await page.evaluate(async ({ api, confirmationId }) => {
    const response = await fetch(`${api}/api/orders`, {
      method: "POST", body: JSON.stringify({ confirmationId }),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionStorage.getItem("twiggy_genie_token")}` },
    });
    return [response.status, (await response.json()).code];
  }, { api, confirmationId: old.confirmationId });
  console.log("Direct API replay", stale);
  assert.deepEqual(stale, [409, "NEW_PREVIEW_REQUIRED"]);
  assert.deepEqual((await record("Stale ID", 442, 442)).cart, changed);
  const fresh = await previewCart(changed);
  assert.notEqual(fresh.confirmationId, old.confirmationId);
  await record("Fresh preview", 442, 442);
  await button("Confirm & Place Order").evaluate(el => { el.click(); el.click(); });
  await panel.locator(".order-id").waitFor();
  const { orders: [order] } = await record("Checkout", 0, null, 1);
  assert.equal(order.confirmationId, fresh.confirmationId);
  assert.deepEqual(order.items, fresh.items);
  assert.equal(order.totalRupees, 442);
  const sameOrder = await page.evaluate(async ({ api, confirmationId, orderId }) => {
    const response = await fetch(`${api}/api/orders`, {
      method: "POST", body: JSON.stringify({ confirmationId }),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionStorage.getItem("twiggy_genie_token")}` },
    });
    return response.ok && (await response.json()).order.orderId === orderId;
  }, { api, confirmationId: fresh.confirmationId, orderId: order.orderId });
  assert.ok(sameOrder, "Retry must recover the same order");
  assert.ok((await panel.locator(".order-id").innerText()).includes(order.orderId));
  await button("Refresh").click();
  const { tracking } = await read(page, `orders/${order.orderId}/track`);
  assert.equal(tracking.orderId, order.orderId);
  assert.equal(tracking.totalRupees, order.totalRupees);
  console.log("Tracking", tracking.status, tracking.totalRupees);
  await record("Track", 0, null, 1);
}

async function preview(page, cart) {
  const { pendingCheckout: summary, reply } = await send(page, "Show my checkout preview.");
  assert.equal(summary.cartRevision, cart.revision);
  const ids = [...new Set(cart.items.map(i => i.restaurantId))];
  if (ids.length === 1) assert.equal(summary.restaurantId, cart.restaurantId);
  const expected = ids.map(id => {
    const items = cart.items.filter(i => i.restaurantId === id);
    const prefix = ids.length > 1 ? `${items[0].restaurantName}: ` : "";
    return prefix + items.map(i => `${i.quantity}× ${i.name}`).join(", ");
  });
  assert.equal(summary.itemsSummary, expected.join("\n"));
  assert.equal(summary.totalRupees, cart.subtotalPaise / 100);
  assert.ok(reply.includes(summary.itemsSummary) && reply.includes(`Total ₹${summary.totalRupees}`));
  assert.equal(await page.locator(".msg-bubble.assistant").last().textContent(), reply);
  console.log("Preview", cart.revision, summary.itemsSummary, summary.totalRupees);
}

async function purchase(page, simulated = false) {
  assert.equal((await read(page, "orders")).orders.length, 0);
  const result = await send(page, simulated ? meal.replace("food", "food to order") : meal);
  const first = await checkMenu(page, result);
  if (simulated) {
    const alerts = page.locator(".chat-messages [role=alert]");
    assert.equal(await alerts.count(), 1);
    assert.match(await alerts.innerText(), /follow-up/);
    assert.equal((await read(page, "cart")).cart.itemCount, 0);
  }
  const added = await send(page, "Add the first one.");
  assert.deepEqual(added.toolEvents.map(e => e.toolName), ["add_to_cart"]);
  const { cart } = await read(page, "cart");
  assert.equal(cart.items.length, 1);
  const item = cart.items[0];
  console.log("Displayed / saved", first.dishId, item.dishId);
  assert.equal(item.dishId, first.dishId);
  assert.equal(item.quantity, 1);
  assert.equal(item.unitPricePaise, first.priceRupees * 100);
  assert.equal(item.vegType, "veg");
  assert.ok(item.spiceLevel >= 3 && first.etaMinutes > 0 && first.etaMinutes <= 30);
  assert.ok(item.allergens && !item.allergens.some(a => ["egg", "shellfish", "peanut"].includes(a)));
  if (simulated) return;
  await send(page, "Make it two.");
  const { cart: two } = await read(page, "cart");
  assert.equal(two.items[0].quantity, 2);
  assert.equal(two.subtotalPaise, 2 * item.unitPricePaise);
  assert.equal(two.requestBudgetRupees, 300);
  const missing = await send(page, "Swap the paneer for something less spicy.");
  assert.deepEqual((await read(page, "cart")).cart, two);
  assert.match(missing.reply, /paneer/i);
  await preview(page, two);

  // Edit through the panel, outside chat, so the backend must reject the old revision.
  await page.click('.cart-desktop [aria-label^="Decrease quantity"]');
  await page.waitForSelector(".composer input:enabled");
  const { cart: edited } = await read(page, "cart");
  assert.ok(edited.revision > two.revision);
  assert.equal(edited.items[0].quantity, 1);
  const stale = await send(page, "Yes");
  assert.deepEqual(stale.toolEvents.map(e => e.toolName), ["view_cart"]);
  assert.match(stale.reply, /fresh checkout preview/);
  assert.equal(stale.pendingCheckout, null);
  assert.equal((await read(page, "cart")).cart.revision, edited.revision);
  assert.equal((await read(page, "orders")).orders.length, 0);
  await preview(page, edited);
  const confirmed = await send(page, "Yes, place the order.");
  assert.deepEqual(confirmed.toolEvents.map(e => e.toolName), ["view_cart", "place_order"]);
  const { orders } = await read(page, "orders");
  assert.equal(orders.length, 1);
  const [order] = orders;
  assert.equal(confirmed.lastOrder?.orderId, order.orderId);
  assert.equal(order.totalRupees, edited.subtotalRupees);
  assert.equal(order.items[0].dishId, first.dishId);
  assert.equal(order.items[0].quantity, 1);
  const { tracking } = await read(page, `orders/${order.orderId}/track`);
  assert.equal(tracking.orderId, order.orderId);
  assert.equal(tracking.totalRupees, order.totalRupees);
  await page.locator(".cart-desktop .order-id").filter({ hasText: order.orderId }).waitFor();
  assert.equal((await read(page, "cart")).cart.items.length, 0);
  console.log("One order; tracking ID matches", tracking.status, tracking.totalRupees);
}

async function swap(page, judges = false) {
  const menu = await send(page, "Find vegetarian Chinese food with spice level 5 under ₹300, no peanuts, within 25 minutes.");
  const first = await checkMenu(page, menu);
  assert.equal(first.dishId, "D2279");
  await send(page, "Add the first one.");
  const { cart } = await read(page, "cart");
  assert.deepEqual(cart.items.map(i => [i.dishId, i.quantity]), [["D2279", 1]]);
  if (!judges) {
    const blocked = await send(page, "Make it two.");
    assert.deepEqual((await read(page, "cart")).cart, cart);
    assert.match(blocked.reply, /₹228/);
    assert.match(blocked.reply, /₹456/);
  }
  const swapped = await send(page, "Swap the paneer for something less spicy.");
  const { cart: after } = await read(page, "cart");
  assert.equal(after.items.length, 1);
  assert.ok(after.items[0].spiceLevel < cart.items[0].spiceLevel);
  assert.equal(after.items[0].quantity, 1);
  assert.equal(after.items[0].vegType, "veg");
  assert.ok(after.items[0].allergens.every(a => !["egg", "shellfish", "peanut"].includes(a)));
  assert.ok(after.subtotalPaise < 30000 && after.budgetExclusive);
  assert.equal((await read(page, "orders")).orders.length, 0);
  assert.equal(after.items[0].dishId, "D2297");
  assert.ok(swapped.reply.includes(after.items[0].name));
  await preview(page, after);
  if (judges) {
    await send(page, "Yes.");
    const { orders } = await read(page, "orders");
    assert.equal(orders.length, 1);
    assert.deepEqual(orders[0].items.map(i => [i.dishId, i.quantity, i.lineTotalPaise]), [["D2297", 1, 22800]]);
    assert.equal(orders[0].etaMinutes, 25);
    assert.equal((await read(page, "cart")).cart.itemCount, 0);
    return;
  }
  await send(page, "Raise this order’s limit to ₹600");
  await send(page, "Add the first one.");
  const both = (await read(page, "cart")).cart;
  assert.equal(both.items.length, 2);
  const question = await send(page, "Swap the paneer for something less spicy.");
  assert.equal(question.reply.match(/\?/g)?.length, 1);
  assert.deepEqual(question.pendingClarification.candidateDishIds, both.items.map(i => i.dishId));
  assert.equal((await send(page, "Yes")).reply, question.reply);
  assert.deepEqual((await read(page, "cart")).cart, both);
  const choice = await send(page, "Option 1");
  assert.deepEqual(choice.toolEvents.map(e => e.toolName), ["view_cart", "get_menu", "add_to_cart"]);
  const final = (await read(page, "cart")).cart;
  assert.equal(final.items.length, 2);
  assert.ok(final.items.some(i => i.dishId === both.items[1].dishId));
  assert.ok(!final.items.some(i => i.dishId === both.items[0].dishId));
  const noMatch = await send(page, "Swap the paneer for something less spicy.");
  assert.deepEqual(noMatch.toolEvents.map(e => e.toolName), ["view_cart", "get_menu"]);
  assert.match(noMatch.reply, /kept Chilli Paneer/);
  assert.deepEqual((await read(page, "cart")).cart, final);
  assert.equal((await read(page, "orders")).orders.length, 0);
}

async function zero(page) {
  const before = await read(page, "profile");
  const { cart } = await read(page, "cart");
  const empty = await send(page, meal.replace("food", "biryani from restaurants rated at least 4.5"));
  assert.deepEqual(empty.toolEvents[0].search.choices, []);
  assert.match(empty.reply, /35 minutes/);
  assert.equal(await page.locator(".msg-bubble.assistant").last().textContent(), empty.reply);
  assert.equal(await page.locator(".dish-choice, .starter-row :text-is('Add the first one')").count(), 0);
  const next = await send(page, "Yes");
  assert.deepEqual(next.toolEvents.map(t => t.toolName), ["search_restaurants"]);
  const first = await checkMenu(page, next);
  assert.equal(first.etaMinutes, 35);
  assert.ok(first.priceRupees <= 300);
  assert.equal((await read(page, "cart")).cart.revision, cart.revision);
  assert.ok(JSON.stringify(await read(page, "profile")) === JSON.stringify(before));
  assert.equal((await read(page, "orders")).orders.length, 0);
  const price = await send(page, "Find vegetarian food under ₹1.");
  assert.equal(price.pendingClarification.adjustment.preference, "maxPriceRupees");
  const relaxed = await send(page, "Yes");
  assert.deepEqual(relaxed.toolEvents.map(t => t.toolName), ["search_restaurants"]);
  await checkMenu(page, relaxed);
  assert.deepEqual((await read(page, "cart")).cart, cart);
  assert.equal((await read(page, "orders")).orders.length, 0);
  await send(page, "Find vegetarian food under ₹1.");
  const missing = await send(page, "Add the first one.");
  assert.match(missing.reply, /search for next\?/);
  assert.deepEqual(missing.toolEvents, []);
  assert.deepEqual((await read(page, "cart")).cart, cart);
}

async function consent(page) {
  const empty = await send(page, "Make it two.");
  assert.equal(empty.reply.match(/\?/g)?.length, 1);
  await checkMenu(page, await send(page, meal));
  await send(page, "Add the first one.");
  const { cart } = await read(page, "cart");
  await preview(page, cart);
  const rejected = await send(page, "Add option 2");
  assert.equal(rejected.toolEvents[0].budget.projectedSubtotalPaise, 30600);
  await send(page, "Raise limit to ₹306");
  const answer = await send(page, "Yes");
  assert.deepEqual(answer.toolEvents, []);
  assert.deepEqual((await read(page, "cart")).cart.items, cart.items);
  await send(page, "Add Pav Bhaji (Special)");
  const before = (await read(page, "cart")).cart;
  assert.equal(before.subtotalRupees, 306);
  await preview(page, before);
  const ambiguous = await send(page, "Make it two.");
  assert.equal(ambiguous.reply.match(/\?/g)?.length, 1);
  assert.equal((await send(page, "Yes")).reply, ambiguous.reply);
  assert.deepEqual((await read(page, "cart")).cart, before);
  assert.equal((await read(page, "orders")).orders.length, 0);
}

async function limitConsent(page) {
  const profile = (await read(page, "profile")).user;
  assert.equal(profile.defaultBudgetRupees, 750);
  assert.equal(profile.city, "Mumbai");
  assert.equal(profile.diet, "veg");
  assert.deepEqual(profile.allergens, ["egg", "shellfish"]);
  const initial = (await read(page, "cart")).cart;
  assert.equal(initial.itemCount, 0);
  let search = await send(page, meal);
  console.log(search.toolEvents[0].purpose);
  if (search.toolEvents[0].search?.choices.length === 0) {
    assert.match(search.reply, /No dishes matched|matching dish/i);
    assert.deepEqual((await read(page, "cart")).cart, initial);
    assert.match((await send(page, "Add the first one.")).reply, /search for next/);
    search = await send(page, "Find vegetarian Street Food in Mumbai with minimum spice level 3, under ₹300, no peanuts, within 30 minutes.");
    console.log(search.toolEvents[0].purpose);
  }
  const first = await checkMenu(page, search);
  assert.deepEqual((await read(page, "cart")).cart, initial);
  const second = search.toolEvents.at(-1).search.choices[1];
  await send(page, "Add the first one.");
  const before = (await read(page, "cart")).cart;
  const lines = cart => cart.items.map(i => [i.dishId, i.quantity]);
  assert.deepEqual(lines(before), [[first.dishId, 1]]);
  assert.equal(before.subtotalRupees, 136);
  assert.equal(before.requestBudgetRupees, 300);
  const blocked = await send(page, "Add option 2");
  assert.equal(blocked.toolEvents[0].budget.projectedSubtotalPaise, 30600);
  await page.locator(".budget-actions").getByText("Raise limit to ₹306").waitFor();
  assert.deepEqual((await read(page, "cart")).cart, before);
  const raise = await send(page, "yes");
  const raised = (await read(page, "cart")).cart;
  console.log("Order limit before / after yes:", before.requestBudgetRupees, raised.requestBudgetRupees);
  assert.equal(raised.requestBudgetRupees, 306);
  assert.match(blocked.reply, /raise.*₹306.*\?/i);
  assert.deepEqual(raise.toolEvents.map(t => t.toolName), ["add_to_cart"]);
  assert.equal(raise.toolEvents[0].label, "Order limit");
  assert.equal(raised.budgetExclusive, false);
  assert.deepEqual(raised.items, before.items);
  assert.equal(raised.subtotalRupees, 136);
  assert.equal(raised.revision, before.revision + 1);
  assert.deepEqual((await read(page, "profile")).user, profile);
  assert.equal((await read(page, "orders")).orders.length, 0);
  const add = await send(page, `Add ${second.name}.`);
  assert.deepEqual(add.toolEvents.map(t => t.toolName), ["add_to_cart"]);
  const both = (await read(page, "cart")).cart;
  assert.equal(both.revision, raised.revision + 1);
  assert.deepEqual(lines(both), [[first.dishId, 1], [second.dishId, 1]]);
  assert.equal(both.subtotalRupees, 306);
  const question = await send(page, "Make it two.");
  assert.equal(question.reply.match(/\?/g)?.length, 1);
  assert.ok(question.reply.includes(first.name) && question.reply.includes(second.name));
  assert.deepEqual(question.toolEvents.map(t => t.toolName), ["view_cart"]);
  assert.deepEqual((await read(page, "cart")).cart, both);
  await preview(page, both);
  assert.equal((await read(page, "orders")).orders.length, 0);
  // Reducing the second line from one to zero keeps the approved ₹306 ceiling.
  await page.locator(".cart-desktop").getByRole("button", { name: `Decrease quantity of ${second.name}`, exact: true }).click();
  await page.waitForSelector(".composer input:enabled");
  const edited = (await read(page, "cart")).cart;
  assert.deepEqual(lines(edited), [[first.dishId, 1]]);
  assert.equal(edited.subtotalRupees, 136);
  const stale = await send(page, "yes");
  assert.match(stale.reply, /fresh checkout preview/);
  assert.deepEqual(stale.toolEvents.map(t => t.toolName), ["view_cart"]);
  assert.equal((await read(page, "orders")).orders.length, 0);
  await preview(page, edited);
  const confirmed = await send(page, "Yes, place the order.");
  assert.deepEqual(confirmed.toolEvents.map(t => t.toolName), ["view_cart", "place_order"]);
  const { orders } = await read(page, "orders");
  assert.equal(orders.length, 1);
  assert.deepEqual(lines(orders[0]), lines(edited));
  assert.equal(orders[0].totalPaise, edited.subtotalPaise);
  assert.equal((await read(page, "cart")).cart.itemCount, 0);
  assert.deepEqual((await read(page, "profile")).user, profile);
}

async function highValue(page) {
  const first = await checkMenu(page, await send(page, meal));
  await send(page, "Add the first one.");
  await send(page, "Raise this order’s limit to ₹2040");
  for (let i = 2; i <= 15; i++) {
    await page.click('.cart-desktop [aria-label^="Increase quantity"]');
    await page.waitForSelector(".composer input:enabled");
  }
  const { cart } = await read(page, "cart");
  assert.equal(cart.subtotalPaise, 204000);
  await preview(page, cart);
  assert.deepEqual((await send(page, "Okay")).toolEvents, []);
  const warning = await send(page, "Yes");
  assert.equal(warning.pendingCheckout.highValueStep, 1);
  assert.equal((await read(page, "orders")).orders.length, 0);
  await send(page, "Yes");
  const { orders } = await read(page, "orders");
  assert.equal(orders.length, 1);
  assert.deepEqual(orders[0].items.map(i => [i.dishId, i.quantity, i.lineTotalPaise]), [[first.dishId, 15, 204000]]);
  assert.equal((await read(page, "cart")).cart.itemCount, 0);
}

const browser = await chromium.launch({ channel: "chrome" });
try {
  const cases = process.argv.slice(2);
  for (const name of cases.length ? cases : ["purchase", "zero"]) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    const origins = new Set();
    page.on("request", request => origins.add(new URL(request.url()).origin));
    console.log(name, new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }), "IST");
    await signup(page, ["budget", "budget-checkout", "limit-consent"].includes(name) ? 750 : undefined,
      name.startsWith("multi") ? "Bengaluru" : "Mumbai");
    if (name === "zero") await zero(page);
    else if (name === "swap" || name === "judges") await swap(page, name === "judges");
    else if (name === "consent") await consent(page);
    else if (name === "limit-consent") await limitConsent(page);
    else if (name === "high") await highValue(page);
    else if (name === "budget") await budgetRecovery(page);
    else if (name === "budget-checkout") await budgetCheckout(page);
    else if (name === "selection") await selection(page);
    else if (name.startsWith("multi")) await multiRestaurant(page, name === "multi-low" ? 980 : 3000);
    else if (name === "purchase") await purchase(page);
    else if (name === "simulated" || name === "failed-search") {
      const { withFollowUpOutage } = await import("./follow-up-outage.mjs");
      await withFollowUpOutage(async url => {
        await page.route(`${api}/api/chat/stream`, route => route.continue({ url }));
        if (name === "simulated") await purchase(page, true);
        else {
          const failed = await send(page, meal);
          assert.deepEqual(failed.toolEvents.map(e => [e.toolName, e.outcome]), [["search_restaurants", "error"]]);
          assert.equal(await page.locator(".chat-messages [role=alert]").count(), 1);
          await page.locator(".tool-event-toggle").click();
          assert.match(await page.locator(".tool-event-body").innerText(), /search_restaurants.*Blocked \/ Error/s);
          assert.equal(await page.locator(".dish-choice").count(), 0);
          assert.equal((await read(page, "cart")).cart.itemCount, 0);
          assert.equal((await read(page, "orders")).orders.length, 0);
        }
      }, name === "failed-search");
    } else throw new Error(`Unknown journey: ${name}`);
    if (process.env.LIVE_WEB_URL) {
      assert.deepEqual(origins, new Set([new URL(web).origin, api]));
      console.log("Verified browser request origins:", ...origins);
    }
    console.log(name, "PASS");
    await page.context().close();
  }
} finally {
  await browser.close();
}
