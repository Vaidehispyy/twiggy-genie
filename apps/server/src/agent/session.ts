import type { NearMatch } from "../commerce/service.js";

export interface ShownDishOption {
  index: number; // 1-based ("first one" -> index 1)
  restaurantId: string;
  restaurantName: string;
  dishId: string;
  name: string;
  priceRupees: number;
  vegType: string;
  jainFriendly?: boolean;
  spiceLevel: number;
  etaMinutes: number | null;
  rating?: number;
}

export interface PendingClarification {
  kind: "disambiguate_edit" | "confirm_dish_selection" | "general" | "adjust_search" | "raise_limit" | "retry_add";
  adjustment?: NearMatch;
  retryRevision?: number;
  retryLabel?: string;
  requireNamedRetry?: boolean;
  question: string;
  candidateDishIds?: string[];
  candidateDishNames?: string[];
  editAction?: "milder";
  createdAt: string;
}

export interface PendingCheckout {
  confirmationId: string;
  cartRevision: number;
  restaurantId: string;
  restaurantName: string;
  totalRupees: number;
  etaMinutes: number;
  expiresAt: string;
  requiresHighValueApproval: boolean;
  highValueStep: 0 | 1;
  itemsSummary: string;
}

export interface PlacementAttempt {
  confirmationId: string;
  status: "in_flight" | "succeeded" | "failed";
  orderId?: string;
}

export interface ToolEvent {
  toolName: string;
  label: string;
  purpose: string;
  outcome: "ok" | "error";
  summary: string;
  timestamp: string;
  search?: { turnId: string; choices: ShownDishOption[]; question?: string };
  budget?: {
    dishName?: string;
    cartRevision: number;
    currentSubtotalPaise: number;
    projectedSubtotalPaise: number;
    requestBudgetPaise: number;
    overLimitPaise: number;
    budgetExclusive: boolean;
  };
}

export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
}

export interface AgentSessionState {
  sessionId: string;
  userId: string;
  history: ConversationTurn[];
  turnNumber: number;
  searchTurnNumber: number;
  lastShownOptions: ShownDishOption[];
  searchTurnId: string | null;
  activeSearch: Record<string, unknown> | null;
  deliveryLimits: Record<string, number>;
  rejectedAdd: {
    dishId: string; name: string; quantity: number; excludeAllergens: string[];
    cartRevision: number; projectedPaise: number;
  } | null;
  lastFocusedDishId: string | null;
  pendingClarification: PendingClarification | null;
  pendingCheckout: PendingCheckout | null;
  lastPlacementAttempt: PlacementAttempt | null;
  lastOrderId: string | null;
}

export function createEmptySession(sessionId: string, userId: string): AgentSessionState {
  return {
    sessionId,
    userId,
    history: [],
    turnNumber: 0,
    searchTurnNumber: 0,
    lastShownOptions: [],
    searchTurnId: null,
    activeSearch: null,
    deliveryLimits: {},
    rejectedAdd: null,
    lastFocusedDishId: null,
    pendingClarification: null,
    pendingCheckout: null,
    lastPlacementAttempt: null,
    lastOrderId: null,
  };
}

export class InMemorySessionStore {
  private sessions = new Map<string, AgentSessionState>();

  getOrCreate(userId: string, sessionId = userId): AgentSessionState {
    const key = `${userId}:${sessionId}`;
    let session = this.sessions.get(key);
    if (!session) {
      session = createEmptySession(sessionId, userId);
      this.sessions.set(key, session);
    }
    return session;
  }
}

const AFFIRMATIVE_RE =
  /^yes(?:,?\s+(?:please|place (?:it|(?:the|my) order)|confirm|go ahead|proceed))?[.!]*$/i;

export function isExplicitAffirmative(message: string): boolean {
  return AFFIRMATIVE_RE.test(message.trim());
}

const SENSITIVE_KEY_RE = /(token|authorization|password|apikey|api_key|secret|confirmationid|confirmation_id)/i;

/** Removes tokens, confirmation IDs, credentials, and other sensitive fields before returning tool traces. */
export function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = sanitizeValue(v);
      }
    }
    return out;
  }
  return value;
}

export function describeToolPurpose(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case "search_restaurants":
      return [
        "Search open restaurants", args.city, args.cuisine,
        args.requestedVegType === "nonveg" ? "non-veg dishes" : args.diet,
        args.dishQuery ? `dish “${args.dishQuery}”` : null,
        args.minRating != null && `rating ≥ ${args.minRating}`,
        args.minSpiceLevel != null && `spice ≥ ${args.minSpiceLevel}`,
        args.maxPriceRupees != null && `${args.budgetExclusive ? "under" : "up to"} ₹${args.maxPriceRupees}`,
        args.maxEtaMinutes != null && `within ${args.maxEtaMinutes} min`,
      ].filter(Boolean).join(" · ");
    case "get_menu":
      return `Inspect menu for restaurant ${String(args.restaurantId ?? "")}`.trim();
    case "add_to_cart": {
      const action = typeof args.action === "string" ? args.action : "add";
      if (action === "raise_budget") return "Revise the limit for this order only";
      if (action === "set_quantity") return `Update quantity of ${String(args.dishId ?? "item")} to ${String(args.quantity ?? "")}`;
      if (action === "remove") return `Remove ${String(args.dishId ?? "item")} from cart`;
      if (action === "replace") return `Swap ${String(args.dishId ?? "item")} for ${String(args.replaceWithDishId ?? "new item")}`;
      return `Add ${String(args.quantity ?? 1)}× ${String(args.dishId ?? "item")} to cart`;
    }
    case "view_cart":
      return "Read your current cart and authoritative total";
    case "preview_order":
      return "Generate an order preview and confirmation request";
    case "place_order":
      return args.confirmHighValue
        ? "Place high-value order after second explicit confirmation"
        : "Place order using the active preview confirmation";
    case "track_order":
      return `Check live status for order ${String(args.orderId ?? "")}`.trim();
    case "cancel_order":
      return `Request cancellation for order ${String(args.orderId ?? "")}`.trim();
    default:
      return `Call tool ${toolName}`;
  }
}

export function summarizeToolOutcome(
  toolName: string,
  isError: boolean,
  payload: Record<string, unknown> | null,
): string {
  if (isError) {
    const code = typeof payload?.code === "string" ? payload.code : "ERROR";
    const msg = typeof payload?.error === "string" ? payload.error : "Tool call failed";
    return `${code}: ${msg}`;
  }
  if (!payload) return "Completed";

  switch (toolName) {
    case "search_restaurants": {
      const restaurants = Array.isArray(payload.restaurants) ? payload.restaurants : [];
      const dishCount = restaurants.reduce((sum, r) => {
        const list = r && typeof r === "object" && Array.isArray((r as Record<string, unknown>).matchingDishes)
          ? ((r as Record<string, unknown>).matchingDishes as unknown[]).length
          : 0;
        return sum + list;
      }, 0);
      return `Found ${restaurants.length} restaurant(s) and ${dishCount} matching dish(es)`;
    }
    case "get_menu": {
      const dishes = Array.isArray(payload.dishes) ? payload.dishes : [];
      return `Loaded ${dishes.length} dish(es) from menu`;
    }
    case "add_to_cart":
    case "view_cart": {
      const cart = payload.cart as Record<string, unknown> | undefined;
      if (!cart) return "Cart updated";
      return `Cart has ${String(cart.itemCount ?? 0)} item(s), total ₹${String(cart.subtotalRupees ?? 0)} (rev ${String(cart.revision ?? "?")})`;
    }
    case "preview_order": {
      const preview = payload.preview as Record<string, unknown> | undefined;
      if (!preview) return "Preview ready";
      const extra = preview.requiresHighValueApproval ? " (high-value: requires 2 approvals)" : "";
      return `Preview ready: ₹${String(preview.totalRupees ?? "?")} from ${String(preview.restaurantName ?? "")}, ETA ${String(preview.etaMinutes ?? "?")} min${extra}`;
    }
    case "place_order": {
      const order = payload.order as Record<string, unknown> | undefined;
      const replay = payload.idempotentReplay ? " (recovered existing order)" : "";
      return `Order ${String(order?.orderId ?? "")} is ${String(order?.status ?? "PLACED")} — ₹${String(order?.totalRupees ?? "?")}${replay}`;
    }
    case "track_order": {
      const tracking = payload.tracking as Record<string, unknown> | undefined;
      return `Order ${String(tracking?.orderId ?? "")} status: ${String(tracking?.status ?? "?")}`;
    }
    case "cancel_order": {
      const order = payload.order as Record<string, unknown> | undefined;
      const already = payload.alreadyCancelled ? " (already cancelled)" : "";
      return `Order ${String(order?.orderId ?? "")} status: ${String(order?.status ?? "CANCELLED")}${already}`;
    }
    default:
      return "Completed";
  }
}

export function describeToolLabel(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case "search_restaurants":
      return "Searching menus";
    case "get_menu":
      return "Inspecting menu";
    case "add_to_cart": {
      const action = typeof args.action === "string" ? args.action : "add";
      if (action === "raise_budget") return "Order limit";
      if (action === "set_quantity") return "Updating quantity";
      if (action === "remove") return "Removing from basket";
      if (action === "replace") return "Swapping dish";
      return "Adding to basket";
    }
    case "view_cart":
      return "Checking basket";
    case "preview_order":
      return "Preparing checkout preview";
    case "place_order":
      return "Placing order";
    case "track_order":
      return "Tracking order";
    case "cancel_order":
      return "Updating order cancellation";
    default:
      return toolName;
  }
}

export function buildToolEvent(
  toolName: string,
  args: Record<string, unknown>,
  isError: boolean,
  payload: Record<string, unknown> | null,
): ToolEvent {
  const safeArgs = sanitizeValue(args) as Record<string, unknown>;
  const safePayload = payload ? (sanitizeValue(payload) as Record<string, unknown>) : null;
  const overBudget = toolName === "add_to_cart" && isError && payload?.code === "REQUEST_BUDGET_EXCEEDED"
    && ((args.action ?? "add") === "add" || args.action === "raise_budget");
  return {
    toolName,
    label: overBudget ? "Item not added — over budget"
      : payload?.code === "HIGH_VALUE_CONFIRMATION_REQUIRED" ? "Second approval needed"
      : payload?.code === "REQUEST_BUDGET_EXCEEDED" ? "Over limit — basket unchanged"
      : payload?.code === "NEW_PREVIEW_REQUIRED" ? "Preview out of date"
      : describeToolLabel(toolName, safeArgs),
    budget: overBudget ? safePayload?.details as ToolEvent["budget"] : undefined,
    purpose: describeToolPurpose(toolName, safeArgs),
    outcome: isError ? "error" : "ok",
    summary: summarizeToolOutcome(toolName, isError, safePayload),
    timestamp: new Date().toISOString(),
  };
}
