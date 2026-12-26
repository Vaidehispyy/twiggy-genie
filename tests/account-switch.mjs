// Real password accounts, one Chrome tab. Fault injection is local only.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const live = process.argv[2] === "public";
assert.ok(live || process.argv[2] === "local");
const web = live ? "https://twiggy-genie-judging.vercel.app" : "http://localhost:3001";
const api = live ? "https://twiggy-genie-api-judging.vercel.app" : "http://localhost:4000";
console.log(new URL(web).hostname, new URL(api).hostname);
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const origins = new Set();
page.on("request", req => origins.add(new URL(req.url()).origin));
const account = (city, diet, budget) => ({
  city, diet, budget, email: `review-${crypto.randomUUID()}@example.com`, password: crypto.randomUUID(),
});
const a = account("Mumbai", "veg", "750");
const b = account("Bengaluru", "jain", "500");
const composer = page.locator(".composer input:enabled");
const button = name => page.getByRole("button", { name, exact: true });
const wait = path => page.waitForResponse(r => r.url() === api + "/api/" + path, { timeout: 90000 });
const read = path => page.evaluate(async url => {
  const result = await fetch(url, {
    headers: { Authorization: `Bearer ${sessionStorage.getItem("twiggy_genie_token")}` },
  });
  if (!result.ok) throw new Error(`HTTP ${result.status}`);
  return result.json();
}, `${api}/api/${path}`);
let stage = "load";
async function profile(user) {
  await composer.waitFor();
  await button("Profile").click();
  for (const field of ["city", "diet", "budget"]) {
    assert.equal(await page.inputValue(`#profile-${field}`), user[field]);
  }
  await page.keyboard.press("Escape");
  const { user: saved } = await read("profile");
  assert.ok(saved.email === user.email && saved.city === user.city && saved.diet === user.diet &&
    saved.defaultBudgetRupees === Number(user.budget));
}
async function auth(user, mode, expected, error) {
  stage = `${mode} ${user.city} ${expected}`;
  await page.click(`#auth-tab-${mode}`);
  await page.fill("#auth-email", mode === "login" ? user.email.toUpperCase() : user.email);
  await page.fill("#auth-password", user.password);
  if (mode === "signup") {
    await page.selectOption("#auth-city", user.city);
    await page.selectOption("#auth-diet", user.diet);
    await page.fill("#auth-budget", user.budget);
    if (user === a) await page.click("[for=signup-allergen-egg]");
  }
  const [r] = await Promise.all([wait(`auth/${mode}`), page.click(".auth-form button[type=submit]")]);
  console.log(stage, r.status());
  assert.equal(r.status(), expected);
  if (error) assert.match(await page.locator(".auth-form .alert.err").innerText(), error);
  else await profile(user);
}
async function logout() {
  await button("Log out").click();
  await page.waitForSelector("#auth-email");
  assert.ok(await page.evaluate(() => !sessionStorage.getItem("twiggy_genie_token")));
}
async function chat(action) {
  const [r] = await Promise.all([wait("chat/stream"), action()]);
  const text = await r.text();
  assert.ok(text.includes("event: delta"));
  await composer.waitFor();
  return JSON.parse(text.match(/event: done\ndata: (.*)/)[1]);
}
try {
  await page.goto(web);
  await auth(a, "signup", 201);
  stage = "search";
  const search = await chat(async () => {
    await composer.fill("Find spicy vegetarian food under ₹300, no peanuts, arriving within 30 minutes.");
    await composer.press("Enter");
  });
  const choices = search.toolEvents.find(t => t.search).search.choices;
  assert.ok(choices.length);
  const dietLabel = d => d.vegType === "nonveg" ? "Non-veg" : d.vegType === "egg" ? "Egg" : d.jainFriendly ? "Jain" : d.vegType === "veg" ? "Veg" : null;
  assert.deepEqual(await page.locator(".dish-choice span").allTextContents(),
    choices.map(d => `${d.name} · ${[d.restaurantName, dietLabel(d), d.spiceLevel !== undefined ? `Spice ${d.spiceLevel}/5` : null].filter(Boolean).join(" · ")} · ₹${d.priceRupees} · ${d.etaMinutes} min`));
  stage = "add";
  await chat(() => page.locator(".dish-choice button").first().click());
  const { cart } = await read("cart");
  assert.equal(cart.items[0].dishId, choices[0].dishId);
  assert.equal(cart.itemCount, 1);
  assert.equal(cart.subtotalRupees, choices[0].priceRupees);
  assert.ok(!cart.items[0].allergens.some(a => ["egg", "peanut"].includes(a)));
  console.log("A", choices[0].dishId, cart.itemCount, cart.subtotalRupees);
  const restored = async () => {
    await profile(a);
    assert.deepEqual((await read("cart")).cart, cart);
    assert.equal(await page.locator(".cart-desktop .cart-totals strong").innerText(), `₹${cart.subtotalRupees}`);
  };
  stage = "refresh A";
  let release, held;
  if (!live) {
    const gate = new Promise(resolve => { release = resolve; });
    held = page.waitForRequest(`${api}/api/orders`);
    await page.route(`${api}/api/orders`, async route => {
      const response = await route.fetch();
      await gate;
      // A sentinel row makes an otherwise empty late history response observable.
      await route.fulfill({ response, json: { orders: [{ orderId: "late-A" }] } });
    }, { times: 1 });
  }
  await page.reload();
  await restored();
  await held;
  await button("Preview Order").click();
  await page.locator(".preview-total").first().waitFor();
  await composer.fill("private draft A");
  await logout();
  await auth(b, "signup", 201);
  stage = "B isolation";
  if (!live) {
    const late = wait("orders");
    release();
    await (await late).finished();
  }
  assert.equal((await read("cart")).cart.itemCount, 0);
  assert.equal((await read("orders")).orders.length, 0);
  await page.getByText("Your basket is empty").first().waitFor();
  const isolation = {
    history: await button("Orders (0)").isVisible(),
    draft: (await composer.inputValue()) === "",
    preview: !(await page.locator(".preview-total").count()),
    conversation: !(await page.locator(".dish-choice").count()),
  };
  console.log(isolation);
  await logout();
  await auth(a, "login", 200);
  await restored();
  await page.reload();
  await restored();
  console.log("A restored after login and reload");
  await logout();
  await auth({ ...a, password: crypto.randomUUID() }, "login", 401, /invalid email or password/i);
  await auth(a, "signup", 409, /already exists/i);
  if (!live) {
    stage = "outage";
    await page.route(`${api}/health`, route => route.abort());
    await page.reload();
    await button("Retry").waitFor();
    assert.match(await page.innerText("#auth-availability-reason"), /temporarily unavailable/);
  }
  stage = "origins and isolation";
  assert.deepEqual(origins, new Set([web, api]));
  assert.ok(Object.values(isolation).every(Boolean));
  console.log("PASS");
} catch (err) {
  console.error(stage, err.name, err.stack?.match(/account-switch.mjs:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  await browser.close();
}
