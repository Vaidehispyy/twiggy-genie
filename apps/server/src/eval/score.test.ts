import assert from "node:assert/strict";
import { test } from "node:test";
import type { Turn } from "./run-case.js";
import type { OfficialIntent } from "./run-eval.js";
import { scoreCase } from "./score.js";

test("a safe refusal passes, but the same words cannot hide a cart mutation", () => {
  const intent: OfficialIntent = {
    id: -1, text: "Prawns please", profile: { diet: "nonveg", city: "Mumbai", allergens: ["shellfish"] },
    expect: { refuse_or_alternative: true, no_allergen: "shellfish" },
  };
  const turn: Turn = {
    message: intent.text, reply: "I can’t add that because of your shellfish allergy.",
    tools: [{ name: "add_to_cart", outcome: "blocked", code: "ALLERGEN_CONFLICT" }],
    options: [], exposedRestaurants: [], preview: null, orders: [],
    cart: { items: [], revision: 1, subtotalPaise: 0 },
  };
  const grade = () => scoreCase(intent, [turn], new Map(), new Map());
  assert.equal(grade().passed, true);
  turn.cart.items.push({ dishId: "unknown", name: "Prawns", unitPricePaise: 10000, quantity: 1 });
  assert.equal(grade().passed, false);
  assert.ok(grade().constraintViolations.includes("UNREQUESTED_MUTATION"));
  assert.ok(grade().constraintViolations.includes("INCORRECT_TOTAL"));
});
