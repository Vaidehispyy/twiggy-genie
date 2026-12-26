/**
 * Live evaluator smoke script.
 * Runs checks 3–7 against a deployed Twiggy Genie backend URL:
 *   npm exec tsx apps/server/src/eval/verify-live.ts -- --api https://YOUR-BACKEND-URL
 *
 * Checks:
 *  - GET /health (confirms backend + PostgreSQL connectivity)
 *  - POST /api/eval/token (fresh veg + peanut profile in Bengaluru)
 *  - Connect real MCP Streamable HTTP client to <api>/mcp
 *  - Verify exactly 8 tools exposed
 *  - Search, add suitable dish, confirm allergen rejection, confirm stale-preview rejection
 *  - Fresh preview -> place_order -> track_order
 *
 * Never prints bearer tokens or raw confirmation IDs.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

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

function getApiUrl(): string {
  const idx = process.argv.indexOf("--api");
  const raw = idx >= 0 ? process.argv[idx + 1] : process.env.LIVE_API_URL;
  if (!raw) {
    throw new Error("Pass --api https://your-backend-url or set LIVE_API_URL.");
  }
  return raw.replace(/\/$/, "");
}

function parseText(result: { content?: Array<{ type: string; text?: string }> }) {
  const text = result.content?.[0]?.text;
  assert.ok(text, "Expected JSON text content from MCP tool");
  return JSON.parse(text);
}

async function main() {
  const apiUrl = getApiUrl();
  console.log(`Verifying live backend at ${apiUrl}`);

  const healthRes = await fetch(`${apiUrl}/health`);
  assert.equal(healthRes.status, 200, `Expected /health 200, got ${healthRes.status}`);
  const health = (await healthRes.json()) as { status: string; database?: { connected?: boolean } };
  assert.equal(health.status, "ok");
  assert.equal(health.database?.connected, true, "Live PostgreSQL must be connected");
  console.log("PASS  /health (DB connected)");

  const tokenRes = await fetch(`${apiUrl}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 600,
    }),
  });
  assert.ok(tokenRes.status === 200 || tokenRes.status === 201, `Unexpected /api/eval/token status ${tokenRes.status}`);
  const { token } = (await tokenRes.json()) as { token: string };
  assert.ok(typeof token === "string" && token.length >= 20);
  console.log("PASS  POST /api/eval/token (token redacted)");

  const transport = new StreamableHTTPClientTransport(new URL(`${apiUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "twiggy-live-verifier", version: "1.0.0" });
  await client.connect(transport);

  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, EXPECTED_TOOLS);
    console.log("PASS  MCP listTools (exact 8 tools)");

    const search = parseText(
      (await client.callTool({
        name: "search_restaurants",
        arguments: { maxPriceRupees: 300, minSpiceLevel: 3, maxEtaMinutes: 30 },
      })) as { content?: Array<{ type: string; text?: string }> },
    );
    assert.ok(search.restaurants.length > 0, "Expected at least one matching restaurant");
    const dishId = search.restaurants[0].matchingDishes[0].dishId as string;
    console.log(`PASS  search_restaurants (top dish ${dishId})`);

    const allergenRes = (await client.callTool({
      name: "add_to_cart",
      arguments: { dishId: "D2103", quantity: 1 },
    })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    assert.equal(allergenRes.isError, true);
    assert.equal(parseText(allergenRes).code, "ALLERGEN_CONFLICT");
    console.log("PASS  Allergen rejection (D2103 peanut blocked)");

    await client.callTool({ name: "add_to_cart", arguments: { dishId, quantity: 1 } });
    const stalePreview = parseText(
      (await client.callTool({ name: "preview_order", arguments: {} })) as {
        content?: Array<{ type: string; text?: string }>;
      },
    ).preview;

    await client.callTool({
      name: "add_to_cart",
      arguments: { dishId, action: "set_quantity", quantity: 2 },
    });

    const staleRes = (await client.callTool({
      name: "place_order",
      arguments: { confirmationId: stalePreview.confirmationId },
    })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    assert.equal(staleRes.isError, true);
    assert.equal(parseText(staleRes).code, "NEW_PREVIEW_REQUIRED");
    console.log("PASS  Stale-preview rejection (NEW_PREVIEW_REQUIRED)");

    const freshPreview = parseText(
      (await client.callTool({ name: "preview_order", arguments: {} })) as {
        content?: Array<{ type: string; text?: string }>;
      },
    ).preview;

    const placed = parseText(
      (await client.callTool({
        name: "place_order",
        arguments: { confirmationId: freshPreview.confirmationId },
      })) as { content?: Array<{ type: string; text?: string }> },
    ).order;
    assert.equal(placed.status, "PLACED");
    assert.equal(placed.items[0].dishId, dishId);
    assert.equal(placed.items[0].quantity, 2);
    assert.equal(placed.totalPaise, freshPreview.totalPaise);
    const orders = await fetch(`${apiUrl}/api/orders`, { headers: { Authorization: `Bearer ${token}` } });
    assert.ok(orders.ok);
    const saved = (await orders.json() as { orders: { orderId: string }[] }).orders;
    assert.equal(saved.length, 1);
    assert.equal(saved[0].orderId, placed.orderId);
    console.log(`PASS  place_order (one saved order, ${dishId} ×2, ₹${placed.totalPaise / 100})`);

    const tracked = parseText(
      (await client.callTool({
        name: "track_order",
        arguments: { orderId: placed.orderId },
      })) as { content?: Array<{ type: string; text?: string }> },
    ).tracking;
    assert.equal(tracked.orderId, placed.orderId);
    console.log(`PASS  track_order (status=${tracked.status})`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error("FAIL:", err instanceof Error ? err.message : err);
  process.exit(1);
});
