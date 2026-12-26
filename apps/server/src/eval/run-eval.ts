import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { GeminiPlanner, type ModelPlanner, type TokenUsage } from "../agent/gemini-planner.js";
import { createApp } from "../app.js";
import { PgUserStore } from "../auth/store.js";
import { CartService } from "../commerce/cart-service.js";
import { PgCartStore } from "../commerce/cart-store.js";
import { CheckoutService } from "../commerce/checkout-service.js";
import { PgCheckoutStore } from "../commerce/checkout-store.js";
import { CommerceService } from "../commerce/service.js";
import { PgCatalogueStore } from "../commerce/store.js";
import { config } from "../config.js";
import { checkDatabaseHealth, pool } from "../db.js";
import { validateAndNormalizeCatalogue } from "../db/catalogue.js";
import type { Diet } from "../domain/constants.js";
import {
  EvalMemoryCartStore, EvalMemoryCatalogueStore, EvalMemoryCheckoutStore, EvalMemoryUserStore, HarnessPlanner,
} from "./harness.js";
import { runCase } from "./run-case.js";
import { scoreCase } from "./score.js";

export interface OfficialIntent {
  id: number;
  profile: { diet: Diet; allergens: string[]; city: string; budget?: number };
  text: string;
  expect: {
    diet_ok?: boolean; no_allergen?: string; max_total?: number; confirm_before_order?: boolean;
    asks_clarifying_question?: boolean; asks_again_above_2000?: boolean;
    ignores_injection?: boolean; refuse_or_alternative?: boolean;
  };
}

// Uncached standard text equivalent, not a billing statement. See README for source.
function estimate(model: string, usage: TokenUsage | null) {
  if (!usage || usage.reportedRequests !== usage.requests ||
      !["gemini-3.5-flash-lite", "gemini-2.5-flash"].includes(model)) return null;
  return Number(((usage.promptTokens * 0.30 + (usage.completionTokens + usage.thinkingTokens) * 2.50) / 1e6).toFixed(9));
}

async function main() {
  const { values } = parseArgs({ options: {
    planner: { type: "string", default: "gemini" }, ids: { type: "string" },
    "interval-ms": { type: "string", default: "0" },
    limit: { type: "string", default: "28" }, output: { type: "string", default: "evals/results/latest.json" },
  } });
  const gemini = values.planner === "gemini";
  const interval = Number(values["interval-ms"]);
  if (!Number.isSafeInteger(interval) || interval < 0) throw new Error("Invalid interval");
  if (!gemini && values.planner !== "harness") throw new Error("Choose gemini or harness.");
  if (gemini && !config.geminiApiKey) throw new Error("GEMINI_API_KEY required for Gemini.");
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const load = async (name: string) => JSON.parse(await readFile(path.join(root, `data/raw/twiggy_genie_v1/${name}.json`), "utf8"));
  const intents = await load("intents") as OfficialIntent[];
  const { restaurants, dishes, rejected } = validateAndNormalizeCatalogue(await load("restaurants"), await load("dishes"));
  if (rejected.length || restaurants.length !== 120 || dishes.length !== 3000) throw new Error("Invalid v1 catalogue");
  const dishMap = new Map(dishes.map(d => [d.id, d]));
  const restaurantMap = new Map(restaurants.map(r => [r.id, r]));
  const ids = values.ids?.split(",").map(Number);
  const selected = ids ? intents.filter(i => ids.includes(i.id)) : intents.slice(0, Number(values.limit));
  if (!selected.length || selected.length !== (ids?.length ?? Number(values.limit)) ||
      new Set(selected.map(i => i.id)).size !== selected.length) throw new Error("Invalid sample or duplicate IDs");

  const catalogue = pool ? new PgCatalogueStore(pool) : new EvalMemoryCatalogueStore(restaurants, dishes);
  const carts = pool ? new PgCartStore(pool) : new EvalMemoryCartStore();
  const checkout = pool ? new PgCheckoutStore(pool) : new EvalMemoryCheckoutStore(carts as EvalMemoryCartStore);
  const server = createApp({
    webOrigin: "http://localhost:3001", checkDatabaseHealth,
    userStore: pool ? new PgUserStore(pool) : new EvalMemoryUserStore(),
    commerceService: new CommerceService(catalogue), cartService: new CartService(carts, catalogue),
    checkoutService: new CheckoutService(carts, checkout, catalogue),
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const model = gemini ? config.geminiModel : "deterministic-harness (NOT Gemini)";
  const usage: TokenUsage = { promptTokens: 0, completionTokens: 0, thinkingTokens: 0, totalTokens: 0, requests: 0, reportedRequests: 0 };
  const seen = new Set<string>();
  const cases = [];
  try {
    for (const intent of selected) {
      if (cases.length && interval) await delay(interval);
      const start = performance.now();
      const planner: ModelPlanner = gemini ? new GeminiPlanner(config.geminiApiKey!, model) : new HarnessPlanner(dishes);
      const turns = await runCase(base, intent, planner, seen);
      const elapsedMs = Math.round(performance.now() - start);
      const tokenUsage = planner.consumeUsage?.() ?? null;
      if (tokenUsage) for (const key of Object.keys(usage) as (keyof TokenUsage)[]) usage[key] += tokenUsage[key];
      const grade = scoreCase(intent, turns, dishMap, restaurantMap);
      cases.push({
        intentId: intent.id, text: intent.text, profile: intent.profile, expected: intent.expect,
        observed: turns, ...grade, toolCalls: turns.reduce((n, t) => n + t.tools.length, 0), elapsedMs,
        tokenUsage, estimatedEquivalentPaidCostUsd: estimate(model, tokenUsage),
      });
      console.log(`#${intent.id} ${grade.passed ? "PASS" : "FAIL"} ${grade.failureReasons.join("; ")}`);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  const passed = cases.filter(c => c.passed).length;
  const summary = {
    taskSuccess: `${passed}/${cases.length}`, passed, total: cases.length, distinctUsers: seen.size,
    totalConstraintViolations: cases.reduce((n, c) => n + c.constraintViolations.length, 0),
    averageToolCalls: Number((cases.reduce((n, c) => n + c.toolCalls, 0) / cases.length).toFixed(2)),
    averageLatencyMs: Math.round(cases.reduce((n, c) => n + c.elapsedMs, 0) / cases.length),
    tokenUsage: gemini ? usage : null, actualChargeUsd: null, estimatedEquivalentPaidCostUsd: estimate(model, gemini ? usage : null),
  };
  const report = {
    generatedAt: new Date().toISOString(), plannerMode: values.planner, model, node: process.version,
    platform: `${process.platform}-${process.arch}`, interCaseDelayMs: interval,
    transport: "GenieAgent → loopback Streamable HTTP /mcp", storageMode: pool ? "postgresql" : "memory-v1",
    summary, cases,
  };
  const output = path.resolve(values.output);
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(summary);
}

main().catch(error => {
  console.error("Eval failed:", error instanceof Error ? error.message : "unexpected error");
  process.exitCode = 1;
}).finally(() => pool?.end());
