export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export const SUPPORTED_CITIES = [
  "Bengaluru",
  "Chennai",
  "Delhi",
  "Hyderabad",
  "Mumbai",
  "Pune",
] as const;

export const DIET_OPTIONS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIET_OPTIONS)[number];

export const DIET_LABELS: Record<Diet, string> = {
  veg: "Vegetarian",
  jain: "Jain",
  eggetarian: "Eggetarian",
  nonveg: "Non-veg",
};

export const ALLERGEN_OPTIONS = [
  "dairy",
  "egg",
  "gluten",
  "peanut",
  "shellfish",
  "soy",
  "tree_nut",
] as const;

export const ALLERGEN_LABELS: Record<(typeof ALLERGEN_OPTIONS)[number], string> = {
  dairy: "Dairy",
  egg: "Egg",
  gluten: "Gluten",
  peanut: "Peanut",
  shellfish: "Shellfish",
  soy: "Soy",
  tree_nut: "Tree nut",
};

export function allergenLabel(code: string): string {
  return Object.hasOwn(ALLERGEN_LABELS, code)
    ? ALLERGEN_LABELS[code as keyof typeof ALLERGEN_LABELS]
    : code;
}

export type ServiceAvailability = "checking" | "ready" | "unavailable" | "unreachable";

export interface HealthResponse {
  status: string;
  service: string;
  timestamp: string;
  database: {
    status: "ready" | "unavailable";
    configured: boolean;
    connected: boolean;
    migrated: boolean;
    reason: "ok" | "not_configured" | "unreachable" | "migrations_pending";
    message: string;
  };
  chat?: {
    status: "ready" | "unavailable";
    configured: boolean;
  };
}

export interface UserProfile {
  id: string;
  email: string;
  isEval: boolean;
  name: string | null;
  address: string | null;
  city: string;
  diet: Diet;
  allergens: string[];
  defaultBudgetPaise: number | null;
  defaultBudgetRupees: number | null;
}

export interface CartItem {
  restaurantName: string;
  dishId: string;
  restaurantId: string;
  name: string;
  quantity: number;
  vegType: "veg" | "egg" | "nonveg";
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[] | null;
  prepMinutes: number;
  unitPricePaise: number;
  unitPriceRupees: number;
  lineTotalPaise: number;
  lineTotalRupees: number;
}

export interface CartView {
  budgetExclusive: boolean;
  userId: string;
  restaurantId: string | null;
  restaurantName: string | null;
  revision: number;
  requestBudgetPaise: number | null;
  requestBudgetRupees: number | null;
  items: CartItem[];
  itemCount: number;
  subtotalPaise: number;
  subtotalRupees: number;
  exceedsProfileBudget: boolean;
  highValueRequiresReconfirm: boolean;
}

export interface OrderItem {
  restaurantId: string;
  restaurantName: string;
  dishId: string;
  name: string;
  quantity: number;
  unitPricePaise: number;
  unitPriceRupees: number;
  lineTotalPaise: number;
  lineTotalRupees: number;
}

export interface CheckoutPreview {
  confirmationId: string;
  cartRevision: number;
  restaurantId: string;
  restaurantName: string;
  city: string;
  deliveryAddress: string | null;
  items: OrderItem[];
  subtotalPaise: number;
  subtotalRupees: number;
  totalPaise: number;
  totalRupees: number;
  prepMinutes: number;
  travelMinutes: number;
  distanceKm: number;
  etaMinutes: number;
  expiresAt: string;
  requiresHighValueApproval: boolean;
  highValueApprovalStep: 0 | 1;
  message: string;
}

export interface OrderView {
  orderId: string;
  status: string;
  restaurantId: string;
  restaurantName: string;
  city: string;
  deliveryAddress: string | null;
  items: OrderItem[];
  totalRupees: number;
  etaMinutes: number;
  createdAt: string;
}

export interface OrderTracking {
  items: OrderItem[];
  orderId: string;
  restaurantId: string;
  restaurantName: string;
  status: string;
  canCancel: boolean;
  placedAt: string;
  updatedAt: string;
  deliveredAt: string | null;
  cancelledAt: string | null;
  nextStatus: string | null;
  nextTransitionAt: string | null;
  etaMinutes: number;
  totalRupees: number;
  timeline: { status: string; occurredAt: string }[];
}

export interface ToolEvent {
  budget?: { projectedSubtotalPaise: number; cartRevision: number };
  toolName: string;
  label: string;
  purpose: string;
  outcome: "ok" | "error";
  summary: string;
  timestamp: string;
  search?: {
    turnId: string;
    question?: string;
    choices: {
      dishId: string;
      restaurantId: string;
      restaurantName: string;
      name: string;
      priceRupees: number;
      vegType?: string;
      jainFriendly?: boolean;
      spiceLevel?: number;
      etaMinutes: number | null;
      rating?: number;
    }[];
  };
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit & { token?: string | null } = {},
): Promise<T> {
  const { token, headers, ...rest } = options;
  const res = await fetch(`${API_URL}${path}`, {
    ...rest,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers ?? {}),
    },
    cache: "no-store",
  });

  if (res.status === 204) {
    return undefined as T;
  }

  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    // Non-JSON response
  }

  if (!res.ok) {
    const detailsArr = Array.isArray(data.details)
      ? (data.details as { field?: string; message?: string }[])
          .map((d) => `${d.field ? `${d.field}: ` : ""}${d.message ?? ""}`)
          .join("; ")
      : null;
    const message =
      (typeof data.error === "string" ? data.error : `Request failed (HTTP ${res.status})`) +
      (detailsArr ? ` — ${detailsArr}` : "");
    throw new ApiError(
      message,
      res.status,
      typeof data.code === "string" ? data.code : undefined,
      data.details && !Array.isArray(data.details) ? (data.details as Record<string, unknown>) : undefined,
    );
  }

  return data as T;
}

export async function streamChat(params: {
  token: string;
  message: string;
  sessionId: string;
  searchTurnId: string | null;
  onTool: (event: ToolEvent) => void;
  onDelta: (chunk: string) => void;
  onDone: (result: {
    reply: string;
    searchFollowUpFailed?: boolean;
    searchTurnId: string | null;
    pendingCheckout: Pick<CheckoutPreview, "cartRevision" | "expiresAt"> | null;
    pendingClarification: { kind: string; candidateDishIds?: string[]; retryLabel?: string } | null;
    toolEvents: ToolEvent[];
    cart: CartView | null;
    lastOrder: OrderView | null;
  }) => void;
}): Promise<void> {
  const res = await fetch(`${API_URL}/api/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${params.token}`,
    },
    body: JSON.stringify({
      message: params.message,
      sessionId: params.sessionId,
      searchTurnId: params.searchTurnId,
    }),
  });

  if (!res.ok) {
    let errText = `Chat failed (HTTP ${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) errText = data.error;
    } catch {
      // ignore parse failure
    }
    throw new ApiError(errText, res.status);
  }

  if (!res.body) {
    throw new ApiError("Streaming response body is unavailable.", 500);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";

    for (const frame of frames) {
      const lines = frame.split("\n");
      let eventName = "message";
      let dataLine = "";
      for (const line of lines) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
      }
      if (!dataLine) continue;
      const parsed = JSON.parse(dataLine) as Record<string, unknown>;
      if (eventName === "tool") {
        params.onTool(parsed as unknown as ToolEvent);
      } else if (eventName === "delta" && typeof parsed.text === "string") {
        params.onDelta(parsed.text);
      } else if (eventName === "done") {
        params.onDone(
          parsed as unknown as Parameters<typeof params.onDone>[0],
        );
        return;
      } else if (eventName === "error") {
        throw new ApiError(
          typeof parsed.error === "string" ? parsed.error : "Streaming error",
          500,
        );
      }
    }
  }
  throw new ApiError("Genie’s reply was interrupted. Please try again.", 502);
}
