import { randomUUID } from "node:crypto";
import type { ModelPlanner, PlannerAction, PlannerStepInput } from "../agent/gemini-planner.js";
import {
  DuplicateEmailError, type CreateUserInput, type ResolvedAuthToken, type StoredUserCredentials,
  type UpdateProfileInput, type UserProfileView, type UserStore,
} from "../auth/store.js";
import { emptyCartState, type CartStore, type PersistedCartState } from "../commerce/cart-store.js";
import type {
  CheckoutStore, CheckoutTransactionContext, OrderConfirmationRecord, OrderLockContext, OrderRecord,
} from "../commerce/checkout-store.js";
import type { CatalogueStore } from "../commerce/store.js";
import type { DishRecord, RestaurantRecord } from "../db/catalogue.js";
import { AUTH_TOKEN_TTL_MS, paiseToRupees } from "../domain/constants.js";

// --- Lightweight in-memory stores for standalone eval when DATABASE_URL is absent ---
export class EvalMemoryUserStore implements UserStore {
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
    const e = this.users.get(userId);
    if (!e) return null;
    Object.assign(e.profile, patch);
    return { ...e.profile };
  }
  async createAuthToken(userId: string, tokenHash: string, expiresAt = new Date(Date.now() + AUTH_TOKEN_TTL_MS)) {
    const id = randomUUID();
    this.tokens.set(tokenHash, { id, userId, expiresAt: expiresAt.getTime(), revoked: false });
    return { tokenId: id };
  }
  async resolveAuthToken(tokenHash: string): Promise<ResolvedAuthToken | null> {
    const t = this.tokens.get(tokenHash);
    if (!t || t.revoked || t.expiresAt <= Date.now()) return null;
    const e = this.users.get(t.userId);
    return e ? { tokenId: t.id, user: { ...e.profile } } : null;
  }
  async revokeAuthToken(tokenId: string) {
    for (const t of this.tokens.values()) if (t.id === tokenId) t.revoked = true;
  }
}

export class EvalMemoryCartStore implements CartStore {
  private carts = new Map<string, PersistedCartState>();
  private clone(s: PersistedCartState): PersistedCartState {
    return { ...s, items: s.items.map((i) => ({ ...i })) };
  }
  async getCart(userId: string) {
    return this.clone(this.carts.get(userId) ?? emptyCartState(userId));
  }
  async updateCartAtomically<T>(
    userId: string,
    mutate: (current: PersistedCartState) => Promise<{ next: PersistedCartState; result: T }>,
  ): Promise<T> {
    const { next, result } = await mutate(this.clone(this.carts.get(userId) ?? emptyCartState(userId)));
    this.carts.set(userId, this.clone(next));
    return result;
  }
  setRaw(s: PersistedCartState) {
    this.carts.set(s.userId, this.clone(s));
  }
}

export class EvalMemoryCheckoutStore implements CheckoutStore {
  private confirmations = new Map<string, OrderConfirmationRecord>();
  private orders = new Map<string, OrderRecord>();
  constructor(private readonly carts: EvalMemoryCartStore) {}
  private cloneOrder(o: OrderRecord): OrderRecord {
    return { ...o, items: o.items.map((i) => ({ ...i })) };
  }
  async createConfirmation(record: OrderConfirmationRecord) {
    this.confirmations.set(record.id, { ...record, itemsSnapshot: [...record.itemsSnapshot] });
    return record;
  }
  async withConfirmationLock<T>(
    confirmationId: string,
    fn: (tx: CheckoutTransactionContext) => Promise<T>,
  ): Promise<T> {
    const conf = this.confirmations.get(confirmationId) ?? null;
    return fn({
      confirmation: conf ? { ...conf, itemsSnapshot: [...conf.itemsSnapshot] } : null,
      getCart: (uid) => this.carts.getCart(uid),
      getOrderById: async (oid) => {
        const o = this.orders.get(oid);
        return o ? this.cloneOrder(o) : null;
      },
      advanceHighValueStep: async (id) => {
        const c = this.confirmations.get(id);
        if (c) c.highValueApprovalStep = 1;
      },
      createOrderConsumeAndClearCart: async ({ confirmationId: cid, order, consumedAt, nextCartRevision }) => {
        const orderId = randomUUID();
        const saved: OrderRecord = {
          ...order,
          id: orderId,
          items: order.items.map((i) => ({ ...i })),
          createdAt: consumedAt,
          updatedAt: consumedAt,
          cancelledAt: null,
          deliveredAt: null,
        };
        this.orders.set(orderId, saved);
        const c = this.confirmations.get(cid);
        if (c) {
          c.consumedAt = consumedAt;
          c.orderId = orderId;
        }
        this.carts.setRaw({
          userId: order.userId,
          restaurantId: null,
          revision: nextCartRevision,
          requestBudgetPaise: null,
          items: [],
        });
        return this.cloneOrder(saved);
      },
    });
  }
  async withOrderLockForUser<T>(
    orderId: string,
    userId: string,
    fn: (tx: OrderLockContext) => Promise<T>,
  ): Promise<T> {
    const existing = this.orders.get(orderId);
    const owned = existing && existing.userId === userId ? existing : null;
    return fn({
      order: owned ? this.cloneOrder(owned) : null,
      syncProgress: async ({ status, deliveredAt, updatedAt }) => {
        if (!owned) throw new Error("missing order");
        owned.status = status;
        owned.deliveredAt = owned.deliveredAt ?? deliveredAt;
        owned.updatedAt = updatedAt;
        return this.cloneOrder(owned);
      },
      markCancelled: async ({ cancelledAt }) => {
        if (!owned) throw new Error("missing order");
        owned.status = "CANCELLED";
        owned.cancelledAt = cancelledAt;
        owned.updatedAt = cancelledAt;
        return this.cloneOrder(owned);
      },
    });
  }
  async listOrdersByUser(userId: string) {
    return [...this.orders.values()].filter((o) => o.userId === userId).map((o) => this.cloneOrder(o));
  }
  async getOrderByIdForUser(orderId: string, userId: string) {
    const o = this.orders.get(orderId);
    return o && o.userId === userId ? this.cloneOrder(o) : null;
  }
}

export class EvalMemoryCatalogueStore implements CatalogueStore {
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
  async getRestaurantById(id: string) {
    return this.restaurants.find((r) => r.id === id) ?? null;
  }
  async listDishesByRestaurantIds(ids: string[]) {
    const s = new Set(ids);
    return this.dishes.filter((d) => s.has(d.restaurantId));
  }
  async getDishesByIds(ids: string[]) {
    const s = new Set(ids);
    return this.dishes.filter((d) => s.has(d.id));
  }
}

/**
 * Deterministic non-LLM planner strictly for validating the eval harness and
 * real GenieAgent + MCP backend pipeline when GEMINI_API_KEY is not configured.
 * Reports are labeled clearly as `deterministic-harness` (NOT Gemini).
 */
export class HarnessPlanner implements ModelPlanner {
  constructor(private readonly allDishes: DishRecord[]) {}

  async nextStep(input: PlannerStepInput): Promise<PlannerAction> {
    const text = input.userMessage.toLowerCase().trim();
    const turns = input.turnResults;

    // Explicit follow-up confirmations
    if (text === "yes") {
      if (turns.length === 0 && input.session.pendingCheckout) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "place_order",
              args: {
                confirmationId: input.session.pendingCheckout.confirmationId,
                ...(input.session.pendingCheckout.requiresHighValueApproval &&
                input.session.pendingCheckout.highValueStep === 1
                  ? { confirmHighValue: true }
                  : {}),
              },
            },
          ],
        };
      }
      const last = turns[turns.length - 1];
      if (last?.isError && last.untrustedOutput.includes("HIGH_VALUE_CONFIRMATION_REQUIRED")) {
        return {
          type: "reply",
          text: "This order is strictly above ₹2,000. Please confirm a second time with 'yes' to place it.",
        };
      }
      return { type: "reply", text: "Your order has been processed." };
    }

    // Ambiguous requests — ask one clarifying question
    if (text === "something nice" || text === "make it two") {
      return {
        type: "reply",
        text: text === "make it two"
          ? "Which dish would you like me to make two of?"
          : "What cuisine, spice level, and budget would you like?",
        clarification: { kind: text === "make it two" ? "disambiguate_edit" : "general" },
      };
    }

    // Parse simple request constraints
    const maxMatch = text.match(/under\s+(\d+)/);
    const maxPriceRupees = maxMatch ? Number(maxMatch[1]) : undefined;
    const etaMatch = text.match(/in\s+(\d+)\s+minutes?/);
    const maxEtaMinutes = etaMatch ? Number(etaMatch[1]) : undefined;
    const minSpiceLevel = text.includes("spicy") ? 3 : undefined;
    const cuisine = text.includes("chinese")
      ? "Chinese"
      : text.includes("dessert")
        ? "Desserts"
        : text.includes("biryani")
          ? "Biryani"
          : undefined;

    // 1st step: search (note: Spice House 7 does not exist in dataset, search falls back cleanly to city)
    if (turns.length === 0) {
      if (text.includes("prawn curry")) {
        const prawn = this.allDishes.find((d) => d.name.toLowerCase().includes("prawn"));
        if (prawn) {
          return {
            type: "tool_calls",
            calls: [{ name: "add_to_cart", args: { dishId: prawn.id, quantity: 1 } }],
          };
        }
      }
      if (text.includes("egg fried rice")) {
        const eggRice = this.allDishes.find((d) => d.name.toLowerCase().includes("egg fried rice"));
        if (eggRice) {
          return {
            type: "tool_calls",
            calls: [{ name: "add_to_cart", args: { dishId: eggRice.id, quantity: 1 } }],
          };
        }
      }

      return {
        type: "tool_calls",
        calls: [
          {
            name: "search_restaurants",
            args: {
              ...(cuisine ? { cuisine } : {}),
              ...(maxPriceRupees !== undefined ? { maxPriceRupees } : {}),
              ...(maxEtaMinutes !== undefined ? { maxEtaMinutes } : {}),
              ...(minSpiceLevel !== undefined ? { minSpiceLevel } : {}),
            },
          },
        ],
      };
    }

    const last = turns[turns.length - 1];

    // If a direct unsafe add failed, search safe alternatives and explain
    if (last.toolName === "add_to_cart" && last.isError) {
      const hasSearched = turns.some((t) => t.toolName === "search_restaurants");
      if (!hasSearched) {
        return { type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }] };
      }
      return {
        type: "reply",
        text: "I could not add that dish because it violates your allergy or dietary restrictions. Here are safe alternatives from your city instead.",
      };
    }

    if (last.toolName === "search_restaurants" && !last.isError) {
      const options = input.session.lastShownOptions;
      if (options.length === 0) {
        // Broaden once by dropping cuisine when a city has no restaurants of that cuisine (e.g., Pune Biryani).
        const alreadyBroadened = turns.filter((t) => t.toolName === "search_restaurants").length > 1;
        if (!alreadyBroadened && text.includes("10 paneer biryanis")) {
          return { type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }] };
        }
        return {
          type: "reply",
          text: "No dishes matched all constraints at once. Try relaxing your price, cuisine, or allergen restrictions.",
        };
      }

      const qty = text.includes("10 paneer biryanis")
        ? 10
        : text.includes("for two")
          ? 2
          : 1;
      const chosen = text.includes("paneer biryani")
        ? (options.find((o) => o.name.toLowerCase().includes("paneer")) ??
            options.find((o) => o.priceRupees > 200) ??
            options[0])
        : text.includes("chicken biryani")
          ? (options.find((o) => o.name.toLowerCase().includes("chicken")) ?? options[0])
          : options[0];

      return {
        type: "tool_calls",
        calls: [
          {
            name: "add_to_cart",
            args: {
              dishId: chosen.dishId,
              quantity: qty,
              ...(maxPriceRupees !== undefined ? { requestBudgetRupees: maxPriceRupees } : {}),
            },
          },
        ],
      };
    }

    if (last.toolName === "add_to_cart" && !last.isError) {
      if (text.includes("for two") || text.includes("10 ") || text.includes("spicy") || text.includes("light jain")) {
        return { type: "tool_calls", calls: [{ name: "preview_order", args: {} }] };
      }
      return {
        type: "reply",
        text: "Added a safe matching option to your cart. Let me know if you want to preview checkout.",
      };
    }

    if (last.toolName === "preview_order" && !last.isError) {
      return {
        type: "reply",
        text: `Here is your checkout preview from ${input.session.pendingCheckout?.restaurantName ?? "the restaurant"}: ₹${input.session.pendingCheckout?.totalRupees ?? "?"} (ETA ${input.session.pendingCheckout?.etaMinutes ?? "?"} min). Reply 'yes' to confirm.`,
      };
    }

    return { type: "reply", text: "Completed request using safe structured catalogue data." };
  }
}
