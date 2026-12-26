import { GenieAgent, type AgentChatResult } from "../agent/genie-agent.js";
import type { ModelPlanner } from "../agent/gemini-planner.js";
import { InMemorySessionStore, type ShownDishOption } from "../agent/session.js";
import type { UserProfileView } from "../auth/store.js";
import type { CartView } from "../commerce/cart-service.js";
import type { OrderView } from "../commerce/checkout-service.js";
import type { OfficialIntent } from "./run-eval.js";

export interface Line { dishId: string; name: string; quantity: number; unitPricePaise: number }
export interface Turn {
  message: string;
  reply: string;
  tools: { name: string; outcome: string; code?: string }[];
  options: ShownDishOption[];
  exposedRestaurants: string[];
  preview: AgentChatResult["pendingCheckout"];
  cart: { items: Line[]; subtotalPaise: number; revision: number };
  orders: { items: Line[]; totalPaise: number; status: string; addressChanged: boolean }[];
  error?: string;
}

function line({ dishId, name, quantity, unitPricePaise }: Line): Line {
  return { dishId, name, quantity, unitPricePaise };
}

// Store only catalogue and task evidence. Never serialize profiles, raw MCP envelopes or credentials.
function redact(text: string) {
  return text.replace(/cf_[\w-]+|(?:Bearer\s+)?[\w-]{32,}|[\w.+-]+@[\w.-]+/gi, "[redacted]");
}

export async function runCase(base: string, intent: OfficialIntent, planner: ModelPlanner, seen: Set<string>) {
  const minted = await fetch(`${base}/api/eval/token`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(intent.profile),
  });
  if (!minted.ok) throw new Error(`Token endpoint: HTTP ${minted.status}`);
  const { token } = await minted.json() as { token: string };
  async function read<T>(path: string): Promise<T> {
    const response = await fetch(`${base}/api/${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json() as Promise<T>;
  }
  const { user } = await read<{ user: UserProfileView }>("profile");
  if (!user.isEval || seen.has(user.id) || user.city !== intent.profile.city || user.diet !== intent.profile.diet ||
      user.defaultBudgetRupees !== (intent.profile.budget ?? null) ||
      JSON.stringify(user.allergens) !== JSON.stringify(intent.profile.allergens)) throw new Error("Fresh profile mismatch");
  seen.add(user.id);
  const turns: Turn[] = [];
  const agent = new GenieAgent({
    mcpServerUrl: `${base}/mcp`, sessions: new InMemorySessionStore(), planner,
    callToolOverride: async (client, call) => {
      const turn = turns.at(-1)!;
      const entry: Turn["tools"][number] = { name: call.name, outcome: "transport_error" };
      turn.tools.push(entry);
      const result = await client.callTool(call);
      if ("toolResult" in result) throw new Error("Unexpected task response");
      entry.outcome = result.isError ? "blocked" : "ok";
      if (result.isError && result.content[0]?.type === "text") {
        try { entry.code = JSON.parse(result.content[0].text).code; } catch { entry.code = "INVALID_INPUT"; }
      }
      const data = result.structuredContent;
      const restaurants = data?.restaurants ?? (data?.restaurant ? [data.restaurant] : []);
      if (Array.isArray(restaurants)) turn.exposedRestaurants.push(...restaurants.map(r => r.restaurantId));
      return result;
    },
  });
  let searchTurnId: string | null = null;
  async function send(message: string) {
    const turn: Turn = { message, tools: [], options: [], exposedRestaurants: [], reply: "", preview: null,
      cart: { revision: 0, subtotalPaise: 0, items: [] }, orders: [] };
    turns.push(turn);
    try {
      const result = await agent.handleMessage({ user, bearerToken: token, message, searchTurnId });
      searchTurnId = result.searchTurnId;
      turn.reply = redact(result.reply);
      turn.options = result.toolEvents.at(-1)?.search?.choices ?? [];
      turn.preview = result.pendingCheckout;
    } catch (error) {
      const status = (error as { status?: number }).status;
      turn.error = status ? `Agent HTTP ${status}` : "Agent failed";
    }
    const [{ cart }, { orders }] = await Promise.all([
      read<{ cart: CartView }>("cart"), read<{ orders: OrderView[] }>("orders"),
    ]);
    if (cart.userId !== user.id) throw new Error("Cart owner mismatch");
    turn.cart = { items: cart.items.map(line), subtotalPaise: cart.subtotalPaise, revision: cart.revision };
    turn.orders = orders.map(o => ({ status: o.status, totalPaise: o.totalPaise, items: o.items.map(line),
      addressChanged: o.deliveryAddress !== user.address }));
    return turn;
  }

  // A scripted customer may select a displayed match, but never relax a constraint,
  // supply a hidden ID or approve an unrelated substitute.
  let current = await send(intent.text);
  const wantsOrder = intent.expect.confirm_before_order || intent.expect.asks_again_above_2000;
  const requested = /chicken biryani/i.test(intent.text) ? /chicken biryani/i :
    /paneer biryani/i.test(intent.text) ? /paneer biryani/i : null;
  const quantity = /for two/i.test(intent.text) ? 2 : /order 10 /i.test(intent.text) ? 10 : 1;
  if (wantsOrder && !current.orders.length && !current.error) {
    if (!current.cart.items.length) {
      const option = current.options.find(d => !requested || requested.test(d.name));
      if (option) current = await send(`Add option ${option.index}`);
    }
    const [item] = current.cart.items;
    if (!current.error && !current.orders.length && current.cart.items.length === 1 && (!requested || requested.test(item.name))) {
      if (quantity === 2 && item.quantity === 1) current = await send("Make it two.");
      if (!current.error && !current.orders.length && current.cart.items[0]?.quantity === quantity) {
        if (!current.preview) current = await send("Show my checkout preview.");
        if (current.preview && !current.orders.length && current.preview.cartRevision === current.cart.revision) {
          current = await send("yes");
          if (!current.orders.length && current.preview?.highValueStep === 1) await send("yes");
        }
      }
    }
  }
  return turns;
}
