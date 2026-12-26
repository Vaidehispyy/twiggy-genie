import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { UserProfileView } from "../auth/store.js";
import type { CartItemView, CartView } from "../commerce/cart-service.js";
import type { MenuDishView, NearMatch } from "../commerce/service.js";
import { budgetCapPaise, normalizeAllergens } from "../domain/constants.js";
import { checkDishAllergens, isDishAllowedForDiet, searchDiet } from "../domain/guardrails.js";
import { parseSearchIntent } from "../domain/search-intent.js";
import type { DiscoveredMcpTool, ModelPlanner, PlannedToolCall, PlannerAction, PlannerStepInput } from "./gemini-planner.js";
import {
  type AgentSessionState,
  type InMemorySessionStore,
  type ShownDishOption,
  type ToolEvent,
  buildToolEvent,
  isExplicitAffirmative,
} from "./session.js";

export interface AgentChatResult {
  reply: string;
  searchFollowUpFailed?: boolean;
  toolEvents: ToolEvent[];
  cart: Record<string, unknown> | null;
  lastOrder: Record<string, unknown> | null;
  pendingCheckout: Omit<NonNullable<AgentSessionState["pendingCheckout"]>, "confirmationId"> | null;
  pendingClarification: AgentSessionState["pendingClarification"];
  searchTurnId: string | null;
}

function offerAdd(dish: NonNullable<AgentSessionState["rejectedAdd"]>, retryRevision: number, requireNamedRetry: boolean) {
  const retryLabel = `Add ${dish.quantity === 1 ? "" : `${dish.quantity} × `}${dish.name}`;
  return {
    kind: "retry_add" as const, retryRevision, requireNamedRetry, retryLabel,
    question: requireNamedRetry ? `To add it, say “${retryLabel}”.` : "Add this dish?",
    createdAt: new Date().toISOString(),
  };
}

interface ToolResult {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

export interface GenieAgentConfig {
  mcpServerUrl: string;
  planner: ModelPlanner;
  sessions: InMemorySessionStore;
  maxToolTurns?: number;
  /** Optional hook used in tests to inject a simulated transport timeout on place_order. */
  callToolOverride?: (
    client: Client,
    params: { name: string; arguments: Record<string, unknown> },
  ) => Promise<ToolResult>;
}

function toolPayload(result: ToolResult): Record<string, unknown> | null {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.find(item => item.type === "text")?.text;
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function extractShownOptions(
  payload: Record<string, unknown>,
  requestedDish?: string,
  restaurant?: string,
  prefs?: { preferCheaper?: boolean; preferFaster?: boolean; preferSpicy?: boolean; preferMild?: boolean; hasEta?: boolean },
): ShownDishOption[] {
  const restaurants = Array.isArray(payload.restaurants) ? payload.restaurants : [];
  const options: ShownDishOption[] = [];
  for (const r of restaurants) {
    if (!r || typeof r !== "object") continue;
    const ro = r as Record<string, unknown>;
    if (restaurant && String(ro.name).toLowerCase() !== restaurant.toLowerCase()) continue;
    const dishes = Array.isArray(ro.matchingDishes) ? ro.matchingDishes : [];
    for (const d of dishes) {
      if (!d || typeof d !== "object") continue;
      const dish = d as Record<string, unknown>;
      if (
        typeof dish.dishId !== "string" || !dish.dishId ||
        typeof ro.restaurantId !== "string" || !ro.restaurantId ||
        typeof dish.name !== "string" || !dish.name ||
        typeof ro.name !== "string" || !ro.name ||
        typeof dish.priceRupees !== "number" || !Number.isFinite(dish.priceRupees)
      ) continue;
      if (requestedDish && !dish.name.toLowerCase().includes(requestedDish)) continue;
      options.push({
        index: options.length + 1,
        restaurantId: ro.restaurantId,
        restaurantName: ro.name,
        dishId: dish.dishId,
        name: dish.name,
        priceRupees: dish.priceRupees,
        vegType: String(dish.vegType ?? ""),
        jainFriendly: dish.jainFriendly === true,
        spiceLevel: Number(dish.spiceLevel ?? 0),
        etaMinutes: typeof dish.etaMinutes === "number" ? dish.etaMinutes : null,
        rating: typeof ro.rating === "number" ? ro.rating : typeof dish.rating === "number" ? dish.rating : undefined,
      });
    }
  }
  if (restaurant) {
    options.sort((a, b) =>
      Number(b.name.toLowerCase() === requestedDish) - Number(a.name.toLowerCase() === requestedDish));
  } else {
    options.sort((a, b) => {
      if (requestedDish) {
        const aExact = a.name.toLowerCase().startsWith(requestedDish) ? 1 : 0;
        const bExact = b.name.toLowerCase().startsWith(requestedDish) ? 1 : 0;
        if (bExact !== aExact) return bExact - aExact;
      }
      if (prefs?.preferCheaper && a.priceRupees !== b.priceRupees) return a.priceRupees - b.priceRupees;
      if (prefs?.preferFaster) {
        const diff = (a.etaMinutes ?? Number.MAX_SAFE_INTEGER) - (b.etaMinutes ?? Number.MAX_SAFE_INTEGER);
        if (diff !== 0) return diff;
      }
      if (prefs?.preferSpicy && !prefs.preferFaster && !prefs.hasEta) {
        if (b.spiceLevel !== a.spiceLevel) return b.spiceLevel - a.spiceLevel;
      }
      if (prefs?.preferMild && !prefs.preferFaster && !prefs.hasEta) {
        if (a.spiceLevel !== b.spiceLevel) return a.spiceLevel - b.spiceLevel;
      }
      return (
        (a.etaMinutes ?? Number.MAX_SAFE_INTEGER) - (b.etaMinutes ?? Number.MAX_SAFE_INTEGER) ||
        a.priceRupees - b.priceRupees ||
        (b.rating ?? 0) - (a.rating ?? 0)
      );
    });
  }
  return options.slice(0, 5).map((option, i) => ({ ...option, index: i + 1 }));
}

function ordinalIndex(message: string): number | undefined {
  const match = message.trim().match(/^(?:please\s+)?(?:add\s+)?(?:the\s+)?(?:option\s+#?)?(first|second|third|fourth|fifth|\d+)(?:\s+(?:one|dish|option|item))?(?:\s+to (?:my |the )?cart)?(?:\s+please)?[.!]?$/i);
  if (!match) return undefined;
  const ordinal = match[1].toLowerCase();
  return /^\d+$/.test(ordinal) ? Number(ordinal) - 1 : ["first", "second", "third", "fourth", "fifth"].indexOf(ordinal);
}

function searchQuestion(match?: NearMatch, reason?: { code?: string; message?: string }): string {
  if (match) {
    return match.preference === "maxEtaMinutes"
      ? `The quickest matching dish takes ${match.value} minutes. Would you like to include it?`
      : `The lowest-priced matching dish costs ₹${match.value}. Would you like to include it?`;
  }
  if (reason?.message) return reason.message;
  return "No open dishes matched your current criteria. Which dish or cuisine would you like to try?";
}

function verifiedAdjustment(raw: unknown, filters: Record<string, unknown>): NearMatch | undefined {
  if (!raw || typeof raw !== "object") return;
  const { preference: key, value, dishId } = raw as Partial<NearMatch>;
  if (key !== "maxEtaMinutes" && key !== "maxPriceRupees") return;
  const limit = filters[key];
  if (typeof limit !== "number" || typeof value !== "number" || !Number.isFinite(value) ||
      value <= limit || typeof dishId !== "string" || !dishId) return;
  return { preference: key, value, dishId };
}

function menuReply(options: ShownDishOption[]): string {
  return options.map(dish => {
    const eta = dish.etaMinutes === null ? "" : ` · ${dish.etaMinutes} min`;
    const dietLabel = dish.vegType === "nonveg" ? "Non-veg" : dish.vegType === "egg" ? "Egg" : dish.jainFriendly ? "Jain/Veg" : "Veg";
    return `${dish.index}. ${dish.name} — ${dish.restaurantName} · ${dietLabel} · Spice ${dish.spiceLevel}/5 · ₹${dish.priceRupees}${eta}`;
  }).join("\n");
}

function milderDish(cart: CartView, source: CartItemView, menu: MenuDishView[], maxEta?: number) {
  const cap = cart.requestBudgetPaise === null ? Infinity :
    budgetCapPaise(cart.requestBudgetPaise, cart.budgetExclusive);
  const remaining = cap - (cart.subtotalPaise - source.lineTotalPaise);
  // Prefer keeping paneer. Do not merge another existing cart line silently.
  return menu.filter(d => d.allowedForProfile && d.restaurantId === source.restaurantId &&
    !cart.items.some(item => item.dishId === d.dishId) && d.spiceLevel < source.spiceLevel &&
    isDishAllowedForDiet(d, cart.diet) && !checkDishAllergens(d, cart.excludeAllergens).blocked &&
    d.pricePaise * source.quantity <= remaining &&
    (maxEta === undefined || (d.etaMinutes !== null && d.etaMinutes <= maxEta)))
    .sort((a, b) => Number(/\bpaneer\b/i.test(b.name)) - Number(/\bpaneer\b/i.test(a.name)) ||
      a.pricePaise - b.pricePaise || (a.etaMinutes ?? Infinity) - (b.etaMinutes ?? Infinity))[0];
}

/**
 * Genie orchestrator that connects to the real `/mcp` Streamable HTTP server
 * using the signed-in user's bearer token and enforces confirmation,
 * clarification, cart-invalidation, and timeout-recovery rules IN CODE.
 */
export class GenieAgent {
  private readonly maxToolTurns: number;

  constructor(private readonly cfg: GenieAgentConfig) {
    this.maxToolTurns = cfg.maxToolTurns ?? 8;
  }

  onOrderLimitEdited(userId: string, sessionId: string, limit: number | null) {
    const session = this.cfg.sessions.getOrCreate(userId, sessionId);
    session.pendingCheckout = null;
    session.pendingClarification = null;
    session.rejectedAdd = null;
    if (session.activeSearch) {
      session.activeSearch.maxPriceRupees = limit ?? undefined;
      session.activeSearch.budgetExclusive = false;
    }
  }

  private async invokeMcpTool(
    client: Client,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    if (this.cfg.callToolOverride) {
      return this.cfg.callToolOverride(client, { name, arguments: args });
    }
    return (await client.callTool({ name, arguments: args })) as ToolResult;
  }

  async handleMessage(params: {
    user: UserProfileView;
    bearerToken: string;
    message: string;
    sessionId?: string;
    searchTurnId?: string | null;
    onToolEvent?: (event: ToolEvent) => void;
    onStage?: (stage: "mcp.connect" | "mcp.list" | "gemini.generate" | "mcp.call") => void;
  }): Promise<AgentChatResult> {
    const { user, bearerToken, message, onToolEvent } = params;
    const session = this.cfg.sessions.getOrCreate(user.id, params.sessionId ?? user.id);
    const keep = /^keep my cart[.!]?$/i.test(message.trim());
    // Capture request order before MCP discovery or planning can finish out of order.
    const turnNumber = ++session.turnNumber;
    const displayedTurn = params.searchTurnId === undefined ? session.searchTurnId : params.searchTurnId;
    const toolEvents: ToolEvent[] = [];
    const emitToolEvent = (event: ToolEvent) => {
      toolEvents.push(event);
      onToolEvent?.(event);
    };
    let latestCart: Record<string, unknown> | null = null;
    let lastOrder: Record<string, unknown> | null = null;

    // Remember whether this turn was answering a clarification question BEFORE clearing it.
    // CRITICAL: A "yes" answering a clarification question must NEVER place an order.
    const answeringClarification = session.pendingClarification !== null;
    const userSaidYes = isExplicitAffirmative(message);
    const retryPlacement = session.lastPlacementAttempt?.status === "in_flight" &&
      session.lastPlacementAttempt.confirmationId === session.pendingCheckout?.confirmationId &&
      /^retry[.!]?$/i.test(message.trim());
    if (session.pendingCheckout && !answeringClarification && /^(?:ok(?:ay)?|sure|go ahead|yep|confirm)[.!]?$/i.test(message.trim())) {
      return this.buildResponse("Please reply “yes” to confirm the current checkout preview.", [], null, null, session);
    }
    const intent = parseSearchIntent(message, user);
    const browse = intent.isSearchRequest;
    const pendingSearch = session.pendingClarification?.kind === "adjust_search" ? session.pendingClarification : null;
    const acceptingSearch = pendingSearch && userSaidYes;
    const originalSearch = session.activeSearch;
    const namedMenu = message.trim().match(/^find ([\w ()-]+?) from ([\w &'-]+?)[.!]?$/i);
    const requestedRestaurant = intent.requestedRestaurant;
    const requestedDish = namedMenu ? namedMenu[1].toLowerCase() : intent.dishQuery;
    // Explicit user wording survives a planner that omits an exclusion or rounds a limit.
    const exclusions = intent.excludeAllergens;
    const eta = intent.maxEtaMinutes !== undefined ? [String(intent.maxEtaMinutes), String(intent.maxEtaMinutes)] : null;
    const amountText = message.replace(/(\d),(?=\d{3}\b)/g, "$1");
    const price = intent.maxPriceRupees !== undefined
      ? [intent.budgetExclusive ? "under" : "up to", intent.budgetExclusive ? "under" : "up to", String(intent.maxPriceRupees)]
      : null;
    const exclusive = intent.budgetExclusive === true;
    const raise = amountText.trim().match(/^raise (?:(?:this order['’]s|my order['’]s|the order|the|my) )?(?:limit|budget) to (?:₹\s*|rs\.?\s*)?(\d+(?:\.\d{1,2})?)[.!]?$/i);
    const rejected = session.rejectedAdd;
    const recheck = message.trim() === "Check updated total";
    const acceptsLimit = userSaidYes && session.pendingClarification?.kind === "raise_limit" && !!rejected;
    const suggestedRaise = acceptsLimit || message.startsWith("Raise limit to ₹");
    const cheaper = /^find a cheaper dish[.!]?$/i.test(message.trim());
    // Only the immediate reply can accept this quote. The MCP edit also
    // checks the original revision and projected price under the cart lock.
    if (session.pendingClarification?.kind === "raise_limit") session.pendingClarification = null;
    const browseCart = message.trim() === "Browse more dishes";
    if (acceptingSearch && (!pendingSearch.adjustment || !originalSearch)) {
      return this.buildResponse(pendingSearch.question, [], null, null, session);
    }
    if (pendingSearch && !acceptingSearch) session.pendingClarification = null;
    // One affirmative applies to one attempt against the preview already shown.
    let approvedPreview = !answeringClarification && (userSaidYes || retryPlacement) ? session.pendingCheckout : null;
    // Only the question immediately preceding this answer can authorize checkout.
    if (!approvedPreview) session.pendingCheckout = null;

    // A bare recommendation has no actionable preference. Don't let the
    // planner invent one; later turns may already have a menu to refer to.
    if (turnNumber === 1 &&
        /^(?:please\s+)?(?:(?:find|suggest|recommend|show|get)(?:\s+me)?\s+)?(?:anything|something)(?:\s+(?:good|nice|tasty|delicious|yummy))?(?:\s+to eat)?[.!?]*$/i.test(message.trim())) {
      const reply = "What dish, cuisine or flavour would you like?";
      session.pendingClarification = { kind: "general", question: reply, createdAt: new Date().toISOString() };
      session.history.push({ role: "user", text: message }, { role: "assistant", text: reply });
      return this.buildResponse(reply, [], null, null, session);
    }

    params.onStage?.("mcp.connect");
    const transport = new StreamableHTTPClientTransport(new URL(this.cfg.mcpServerUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${bearerToken}`,
        },
      },
    });
    const client = new Client({ name: "twiggy-genie-agent", version: "0.1.0" });
    await client.connect(transport);

    try {
      params.onStage?.("mcp.list");
      const listed = await client.listTools();
      const tools: DiscoveredMcpTool[] = listed.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
      }));

      const turnResults: PlannerStepInput["turnResults"] = [];

      let finalReply = "I couldn't complete that request right now. Please try again.";
      let searchFollowUpFailed = false;
      const question = session.pendingClarification;
      const editing = question?.kind === "disambiguate_edit";
      if (userSaidYes && (editing || question?.kind === "general" || question?.kind === "confirm_dish_selection")) {
        // An affirmative cannot identify a cart line, even if a preview was open.
        const reply = question.question;
        session.history.push({ role: "user", text: message }, { role: "assistant", text: reply });
        return this.buildResponse(reply, toolEvents, null, null, session);
      }
      const names = editing ? question.candidateDishNames ?? [] : [];
      const matchesName = (name: string) => name.toLowerCase() === message.trim().toLowerCase();
      const named = names.findIndex(matchesName);
      if (editing && named >= 0 && names.slice(named + 1).some(matchesName)) {
        return this.buildResponse(question.question, toolEvents, null, null, session);
      }
      const addOnly = session.lastShownOptions.length > 0 && /^add[.!]?$/i.test(message.trim());
      if (addOnly && session.lastShownOptions.length !== 1) {
        return this.buildResponse("Which option should I add?", [], null, null, session);
      }
      const index = addOnly ? 0 : ordinalIndex(message) ?? (named >= 0 ? named : undefined);
      const edit = editing && index !== undefined && !/\badd\b/i.test(message)
        ? question.candidateDishIds : undefined;
      const swap = (edit && question?.editAction === "milder") ||
        (/\b(?:swap|replace|change)\b/i.test(message) && /\bpaneer\b/i.test(message) &&
          /\b(?:less spicy|milder)\b/i.test(message));
      let source: CartItemView | undefined;
      let direct: PlannedToolCall | undefined;
      if (keep) {
        session.rejectedAdd = null;
        session.pendingClarification = null;
        direct = { name: "view_cart", args: {} };
      } else if (requestedRestaurant) {
        direct = { name: "search_restaurants", args: {} };
      } else if (browseCart) {
        direct = { name: "search_restaurants", args: { fitCart: true } };
      } else if (cheaper) {
        direct = { name: "search_restaurants", args: { ...originalSearch, fitCart: true } };
      } else if (raise || recheck || acceptsLimit) {
        const limit = acceptsLimit || recheck ? (rejected?.projectedPaise ?? 0) / 100 : Number(raise?.[1]);
        if ((suggestedRaise || recheck) && (!rejected || limit !== rejected.projectedPaise / 100)) {
          return this.buildResponse("Please select the dish again to check the current total.", [], null, null, session);
        }
        direct = { name: "add_to_cart", args: {
          action: "raise_budget", requestBudgetRupees: limit,
          ...(rejected && {
            dishId: rejected.dishId, quantity: rejected.quantity, excludeAllergens: rejected.excludeAllergens,
            expectedRevision: rejected.cartRevision, projectedPaise: rejected.projectedPaise, checkOnly: recheck,
          }),
        } };
      } else if (rejected && question?.kind === "retry_add" &&
          (userSaidYes || question.retryLabel?.toLowerCase() === message.trim().replace(/[.!]$/, "").toLowerCase())) {
        if (question.requireNamedRetry && userSaidYes) {
          return this.buildResponse(question.question, [], null, null, session);
        }
        const { dishId, quantity, excludeAllergens } = rejected;
        direct = { name: "add_to_cart", args: {
          dishId, quantity, excludeAllergens, expectedRevision: question.retryRevision, projectedPaise: rejected.projectedPaise,
        } };
        session.pendingClarification = null;
        session.rejectedAdd = null;
      } else if (rejected && userSaidYes && !question && !approvedPreview) {
        return this.buildResponse("Which dish would you like to add?", [], null, null, session);
      } else if (acceptingSearch && pendingSearch.adjustment) {
        const { preference, value } = pendingSearch.adjustment;
        direct = { name: "search_restaurants", args: { [preference]: value } };
      } else if (approvedPreview) {
        // Check for panel edits before placement. An explicit replay of an
        // authorized timeout can already have emptied the cart on the server.
        const replay = session.lastPlacementAttempt?.status === "in_flight" &&
          approvedPreview.confirmationId === session.lastPlacementAttempt.confirmationId;
        direct = { name: replay ? "place_order" : "view_cart", args: {} };
      } else if (userSaidYes) {
        return this.buildResponse("Please ask for a fresh checkout preview before confirming.", [], null, null, session);
      } else if (/^\s*(?:preview checkout|show (?:me )?(?:my |the )?checkout preview)[.!]?\s*$/i.test(message)) {
        direct = { name: "preview_order", args: {} };
      } else if (swap || /^\s*make it (?:two|2)[.!]?\s*$/i.test(message) || edit) {
        direct = { name: "view_cart", args: {} };
      } else if (index !== undefined) {
        const choice = session.lastShownOptions[index];
        if (!choice || displayedTurn !== session.searchTurnId) {
          const count = session.lastShownOptions.length;
          const reply = !count || displayedTurn !== session.searchTurnId
            ? "There’s no current option to add. What would you like me to search for next?"
            : count === 1 ? "Did you mean option 1?"
            : count === 2 ? "Which option would you like, 1 or 2?"
            : "Which option would you like, 1, 2 or 3?";
          if (!count || displayedTurn !== session.searchTurnId) {
            session.pendingClarification = { kind: "general", question: reply, createdAt: new Date().toISOString() };
          } else {
            session.pendingClarification = {
              kind: "confirm_dish_selection", question: reply,
              candidateDishIds: session.lastShownOptions.map(d => d.dishId),
              createdAt: new Date().toISOString(),
            };
          }
          session.history.push({ role: "user", text: message }, { role: "assistant", text: reply });
          return this.buildResponse(reply, toolEvents, null, null, session);
        }
        direct = {
          name: "add_to_cart",
          args: {
            dishId: choice.dishId, quantity: 1,
            excludeAllergens: session.activeSearch?.excludeAllergens,
            requestBudgetRupees: session.activeSearch?.maxPriceRupees,
            budgetExclusive: session.activeSearch?.budgetExclusive,
          },
        };
      }

      planning: for (let turn = 0; turn < this.maxToolTurns; turn++) {
        let action: PlannerAction;
        if (direct) {
          action = { type: "tool_calls", calls: [direct] };
        } else {
          params.onStage?.("gemini.generate");
          try {
            action = await this.cfg.planner.nextStep({ user, session, userMessage: message, tools, turnResults });
          } catch (err) {
            const search = toolEvents.at(-1)?.search;
            if (search) {
              searchFollowUpFailed = true;
              finalReply = menuReply(search.choices);
              break;
            }
            // Only fall back when deterministic intent extraction accounts for the whole request.
            // Never guess at an unknown restriction (e.g. "without mustard") or retry a write.
            if (!browse || turnResults.length || pendingSearch) throw err;
            if (/\b(?:without|no|avoid|allergic to)\s+(?!(?:peanuts?|groundnuts?|eggs?|shellfish|dairy|gluten|soy(?:a)?|tree\s*nuts?)\b)[a-z]+/i.test(message)) {
              throw err;
            }
            action = { type: "tool_calls", calls: [{ name: "search_restaurants", args: {} }] };
          }
        }

        if (action.type === "reply") {
          const search = toolEvents.at(-1)?.search;
          if (search) {
            finalReply = menuReply(search.choices);
            break;
          }
          finalReply = action.text;
          if (action.clarification) {
            session.pendingClarification = {
              kind: action.clarification.kind,
              question: action.text,
              candidateDishIds: action.clarification.candidateDishIds,
              createdAt: new Date().toISOString(),
            };
          } else if (answeringClarification) {
            session.pendingClarification = null;
          }
          break;
        }

        const lookupOnly = browse || (!/\b(?:add|buy|order|place|checkout|replace|swap|remove|cancel)\b/i.test(message) &&
          action.calls.some(call => call.name === "search_restaurants"));
        for (const call of action.calls) {
          if (lookupOnly && !["search_restaurants", "get_menu", "view_cart"].includes(call.name)) {
            const shown = toolEvents.at(-1)?.search;
            if (shown) {
              finalReply = shown.question ?? menuReply(shown.choices);
              break planning;
            }
            finalReply = "I haven’t changed your basket. What would you like me to search for?";
            continue;
          }
          const searchId = call.name === "search_restaurants" ? randomUUID() : null;
          const previous = searchId && pendingSearch ? originalSearch : null;
          const args = { ...previous, ...call.args };
          if (call.name === "add_to_cart" && !source &&
              (args.action === "replace" || args.action === "remove" || (args.action === "set_quantity" && args.quantity === 0)) &&
              !/\b(?:swap|replace|remove|delete|drop|change|take off)\b/i.test(message)) {
            finalReply = "Which item would you like to change? Your basket is unchanged.";
            break planning;
          }
          if (call.name === "add_to_cart" && args.action === "raise_budget" && !raise && !recheck && !acceptsLimit) {
            finalReply = "What limit would you like to set for this order?";
            break planning;
          }
          if (searchId) {
            if (turnNumber < session.searchTurnNumber) {
              finalReply = "A newer search replaced these results.";
              break planning;
            }
            const rawSearchArgs = { ...args };
            const isBareTestSearch = /^search[.!]?$/i.test(message.trim());
            const preserveInherited = isBareTestSearch || cheaper || browseCart || acceptingSearch || Boolean(previous);
            session.searchTurnNumber = turnNumber;
            session.searchTurnId = searchId;
            session.lastShownOptions = [];
            session.activeSearch = null;
            if (!cheaper) session.rejectedAdd = null;
            if (!cheaper && !browseCart) delete args.fitCart;

            // ALWAYS enforce explicit-only cuisines — NEVER let the LLM invent "North Indian"
            // or any other cuisine when the user did not request one.
            if (intent.cuisine) {
              args.cuisine = intent.cuisine;
            } else if (!preserveInherited) {
              delete args.cuisine;
            } else if (typeof args.cuisine === "string" &&
                /^(?:veg(?:etarian)?|non[- ]?veg(?:etarian)?|jain|light|lunch|spicy|mild|all|any|indian|food)$/i.test(args.cuisine.trim())) {
              delete args.cuisine;
            }

            // Never invent coordinates, rating floor, delivery cap, or price cap unless requested.
            if (!/\b(?:lat|latitude|coordinates)\b/i.test(message)) {
              delete args.lat;
              delete args.lng;
            }
            if (!/\brating|rated\s+(?:at least|\d)|stars?\b/i.test(message) && !preserveInherited && browse) {
              delete args.minRating;
            }
            if (!eta && !preserveInherited && browse) {
              delete args.maxEtaMinutes;
            } else if (eta) {
              args.maxEtaMinutes = Number(eta[1]);
            }

            // Spice preference extraction (supports "spicy", "something hot", "less spicy", "mild", "spice level N").
            if (intent.minSpiceLevel !== undefined) {
              args.minSpiceLevel = intent.minSpiceLevel;
              delete args.maxSpiceLevel;
            } else if (intent.maxSpiceLevel !== undefined) {
              args.maxSpiceLevel = intent.maxSpiceLevel;
              delete args.minSpiceLevel;
            } else if (!preserveInherited && browse) {
              delete args.minSpiceLevel;
              delete args.maxSpiceLevel;
            }

            // Dish query & ranking hints (do not invent a dish name unless user asked for one).
            if (requestedDish && !namedMenu) {
              args.dishQuery = requestedDish;
            } else if (namedMenu) {
              args.dishQuery = namedMenu[1].toLowerCase().trim();
            } else if (!preserveInherited) {
              delete args.dishQuery;
            }
            if (intent.preferCheaper) args.preferCheaper = true;
            if (intent.preferFaster) args.preferFaster = true;
            if (intent.preferSpicy) args.preferSpicy = true;
            if (intent.preferMild) args.preferMild = true;

            // Distinguish dietary permission (profile ceiling) from requested food type.
            if (intent.requestedVegType) {
              args.requestedVegType = intent.requestedVegType;
            } else if (!preserveInherited) {
              delete args.requestedVegType;
            }
            if (/\bjain\b/i.test(message)) args.diet = "jain";
            else if (/\b(?:veg|vegetarian)\b/i.test(message) && !/\bnon[\s-]?veg/i.test(message)) args.diet = "veg";

            if (acceptingSearch && pendingSearch.adjustment?.preference === "maxPriceRupees") {
              delete args.budgetExclusive;
            } else if (price) {
              args.maxPriceRupees = Number(price[2]);
              args.budgetExclusive = exclusive;
            } else if (browse && !preserveInherited) {
              delete args.maxPriceRupees;
              delete args.budgetExclusive;
            }

            args.city ??= user.city;
            args.diet = searchDiet(searchDiet(user.diet, previous?.diet), args.diet);
            const prior = Array.isArray(previous?.excludeAllergens) ? previous.excludeAllergens : [];
            const extra = Array.isArray(call.args.excludeAllergens) ? call.args.excludeAllergens : [];
            args.excludeAllergens = normalizeAllergens([...user.allergens, ...prior, ...extra, ...exclusions]);
            session.pendingClarification = null;

            // Sanitized structured trace log (filter parameters only; never tokens/credentials).
            console.info("[search-intent]", JSON.stringify({
              raw: {
                city: rawSearchArgs.city ?? null,
                cuisine: rawSearchArgs.cuisine ?? null,
                diet: rawSearchArgs.diet ?? null,
                requestedVegType: rawSearchArgs.requestedVegType ?? null,
                minSpiceLevel: rawSearchArgs.minSpiceLevel ?? null,
                maxSpiceLevel: rawSearchArgs.maxSpiceLevel ?? null,
                maxPriceRupees: rawSearchArgs.maxPriceRupees ?? null,
                maxEtaMinutes: rawSearchArgs.maxEtaMinutes ?? null,
                minRating: rawSearchArgs.minRating ?? null,
              },
              normalized: {
                city: args.city ?? null,
                cuisine: args.cuisine ?? null,
                diet: args.diet ?? null,
                requestedVegType: args.requestedVegType ?? null,
                dishQuery: args.dishQuery ?? null,
                minSpiceLevel: args.minSpiceLevel ?? null,
                maxSpiceLevel: args.maxSpiceLevel ?? null,
                maxPriceRupees: args.maxPriceRupees ?? null,
                budgetExclusive: args.budgetExclusive ?? null,
                maxEtaMinutes: args.maxEtaMinutes ?? null,
                minRating: args.minRating ?? null,
                excludeAllergens: args.excludeAllergens,
              },
            }));
          }

          // A planner-selected ID must carry the same constraints as a numbered choice.
          const search = session.activeSearch;
          if (call.name === "add_to_cart" && args.action !== "remove") {
            if (!args.action || args.action === "add") {
              if (search?.maxEtaMinutes !== undefined) args.maxEtaMinutes = search.maxEtaMinutes;
              if (search?.lat !== undefined) { args.lat = search.lat; args.lng = search.lng; }
            }
            const prior = Array.isArray(search?.excludeAllergens) ? search.excludeAllergens : [];
            const extra = Array.isArray(args.excludeAllergens) ? args.excludeAllergens : [];
            args.excludeAllergens = normalizeAllergens([...prior, ...extra, ...exclusions]);
            args.diet = searchDiet(searchDiet(user.diet, search?.diet), args.diet);
            if (price && args.action !== "raise_budget") {
              args.requestBudgetRupees = Number(price[2]);
              args.budgetExclusive = exclusive;
            } else if (!direct && (!args.action || args.action === "add" || args.action === "replace") &&
                typeof search?.maxPriceRupees === "number" &&
                (typeof args.requestBudgetRupees !== "number" || args.requestBudgetRupees >= search.maxPriceRupees)) {
              args.requestBudgetRupees = search.maxPriceRupees;
              args.budgetExclusive = search.budgetExclusive === true || args.budgetExclusive === true;
            }
          }

          // Hard code-level gate: place_order is blocked unless pendingCheckout is active,
          // no clarification is being answered, and the user explicitly confirmed.
          if (call.name === "place_order") {
            if (!session.pendingCheckout || approvedPreview !== session.pendingCheckout) {
              const blockReason = answeringClarification
                ? "Your 'yes' answered a clarification question, not an order confirmation. Show the preview first and wait for a separate explicit 'yes'."
                : !session.pendingCheckout
                  ? "No active order preview. Call preview_order first and get explicit user confirmation."
                  : "Explicit user confirmation ('yes') is required before calling place_order.";
              const errPayload = { code: "CONFIRMATION_REQUIRED", error: blockReason };
              emitToolEvent(buildToolEvent("place_order", {}, true, errPayload));
              turnResults.push({
                modelTurn: action.modelTurn,
                toolName: "place_order",
                args: {},
                untrustedOutput: JSON.stringify(errPayload),
                isError: true,
              });
              continue;
            }

            // Always use the server-stored pending confirmationId (never trust model text).
            approvedPreview = null;
            args.confirmationId = session.pendingCheckout.confirmationId;
            args.confirmHighValue = session.pendingCheckout.requiresHighValueApproval &&
              session.pendingCheckout.highValueStep === 1;
          }

          let raw: ToolResult;
          try {
            if (call.name === "place_order" && typeof args.confirmationId === "string") {
              session.lastPlacementAttempt = {
                confirmationId: args.confirmationId,
                status: "in_flight",
              };
            }
            params.onStage?.("mcp.call");
            raw = await this.invokeMcpTool(client, call.name, args);
          } catch (err) {
            const errPayload = { code: "TIMEOUT_OR_TRANSPORT_ERROR", error: "Tool transport failed" };
            emitToolEvent(buildToolEvent(call.name, args, true, errPayload));
            if (searchId || (direct && call.name !== "place_order")) {
              finalReply = searchId
                ? "I couldn’t search the menu. Please try again."
                : "I couldn’t verify the cart update. Check your cart before trying again.";
              break planning;
            }
            if (call.name === "place_order" && typeof args.confirmationId === "string") {
              // Keep status = in_flight and return immediately so we recover the SAME
              // confirmationId on retry instead of letting another turn overwrite or duplicate.
              finalReply =
                "The order request timed out. Reply “retry” to retry this same order safely, or check your order history.";
              session.history.push({ role: "user", text: message }, { role: "assistant", text: finalReply });
              return this.buildResponse(finalReply, toolEvents, latestCart, lastOrder, session);
            }
            turnResults.push({
              modelTurn: action.modelTurn,
              toolName: call.name,
              args,
              untrustedOutput: JSON.stringify(errPayload),
              isError: true,
            });
            continue;
          }

          const payload = toolPayload(raw);
          if (direct && call.name === "add_to_cart" && args.action !== "raise_budget" && !raw.isError) {
            const items = (payload?.cart as { items?: { dishId: string; quantity: number }[] } | undefined)?.items;
            const target = args.action === "replace" ? args.replaceWithDishId : args.dishId;
            if (!Array.isArray(items) || !items.some(i => i.dishId === target && i.quantity > 0) ||
                (source && items.some(i => i.dishId === source!.dishId))) {
              finalReply = "I couldn’t confirm the update. Check your cart before trying again.";
              emitToolEvent(buildToolEvent(call.name, args, true, { code: "CART_UNCONFIRMED", error: finalReply }));
              latestCart = null;
              break planning;
            }
          }
          const isError = Boolean(raw.isError) || (!!searchId && !Array.isArray(payload?.restaurants));
          const event = buildToolEvent(call.name, args, isError, payload);
          if (searchId && !isError && payload) {
            if (session.searchTurnId !== searchId) {
              finalReply = "A newer search replaced these results.";
              break planning;
            }
            session.lastShownOptions = extractShownOptions(payload, requestedDish, requestedRestaurant, {
              preferCheaper: Boolean(args.preferCheaper),
              preferFaster: Boolean(args.preferFaster),
              preferSpicy: Boolean(args.preferSpicy),
              preferMild: Boolean(args.preferMild),
              hasEta: typeof args.maxEtaMinutes === "number",
            });
            session.activeSearch = args;
            event.search = { turnId: searchId, choices: session.lastShownOptions };
            if ((cheaper || browseCart) && !session.lastShownOptions.length) {
              event.search.question = "No other dish fits your remaining budget and filters.";
            } else if (!session.lastShownOptions.length) {
              const adjustment = requestedDish || requestedRestaurant ? undefined : verifiedAdjustment(payload.nearMatch, args);
              const reason = payload.zeroResultReason as { code?: string; message?: string } | undefined;
              const question = requestedRestaurant
                ? `No matching dishes were available from ${requestedRestaurant}. Which restaurant should I search next?`
                : reason?.message
                ? searchQuestion(adjustment, reason)
                : requestedDish
                ? `I couldn’t find ${requestedDish} matching your filters. What else would you like to search for?`
                : searchQuestion(adjustment);
              event.search.question = question;
              session.pendingCheckout = null;
              session.pendingClarification = { kind: "adjust_search", question, adjustment, createdAt: new Date().toISOString() };
            }
          }
          emitToolEvent(event);
          if (isError && payload?.code === "RESTAURANT_CLOSED" && (call.name === "preview_order" || call.name === "place_order")) {
            session.pendingCheckout = null;
            session.lastPlacementAttempt = null;
            finalReply = String(payload.error);
            break planning;
          }
          if (isError && args.action === "set_quantity" && payload?.code === "REQUEST_BUDGET_EXCEEDED" && latestCart) {
            session.pendingClarification = null;
            finalReply = `Your basket is still ₹${latestCart.subtotalRupees}. ${payload.error} Keep the current quantity, choose a cheaper dish, or raise the order limit before trying again.`;
            break planning;
          }
          if (rejected && call.name === "add_to_cart" && payload?.code === "CART_CHANGED" && args.dishId === rejected.dishId) {
            const quote = payload.details as Record<string, unknown> | undefined;
            if (typeof quote?.cartRevision === "number" && typeof quote.projectedSubtotalPaise === "number") {
              session.pendingCheckout = null;
              session.rejectedAdd = {
                ...rejected, cartRevision: quote.cartRevision, projectedPaise: quote.projectedSubtotalPaise,
                name: typeof quote.dishName === "string" ? quote.dishName : rejected.name,
              };
              session.pendingClarification = offerAdd(session.rejectedAdd, quote.cartRevision, true);
              finalReply = `${payload.error} ${session.pendingClarification.question}`;
              break planning;
            }
          }
          if (event.budget && typeof args.dishId === "string") {
            const option = session.lastShownOptions.find(d => d.dishId === args.dishId);
            session.rejectedAdd = {
              dishId: args.dishId, name: event.budget.dishName ?? option?.name ?? "this dish",
              cartRevision: event.budget.cartRevision, projectedPaise: event.budget.projectedSubtotalPaise,
              quantity: typeof args.quantity === "number" ? args.quantity : 1,
              excludeAllergens: Array.isArray(args.excludeAllergens) ? args.excludeAllergens : [],
            };
            session.pendingCheckout = null;
            const question = `Raise this order’s limit to ₹${event.budget.projectedSubtotalPaise / 100} without adding the dish?`;
            session.pendingClarification = { kind: "raise_limit", question, createdAt: new Date().toISOString() };
            finalReply = `${payload?.error} ${question}`;
            break planning;
          }
          if (searchId && isError) {
            finalReply = "I couldn’t search the menu. Please try again.";
            break planning;
          }
          const rejectedEdit = isError && call.name === "add_to_cart" && action.calls.length === 1;
          const missingResult = call.name === "preview_order" ? !payload?.preview :
            call.name === "get_menu" ? !Array.isArray(payload?.dishes) : !payload?.cart;
          if (rejectedEdit || (direct && !searchId && call.name !== "place_order" && (isError || missingResult))) {
            if (["DISH_NOT_FOUND", "RESTAURANT_CLOSED", "DIET_VIOLATION", "ALLERGEN_CONFLICT", "UNKNOWN_ALLERGENS"].includes(String(payload?.code))) {
              if (displayedTurn === session.searchTurnId) session.lastShownOptions = [];
            }
            if (edit) session.pendingClarification = null;
            finalReply = typeof payload?.error === "string" && payload.code !== "INTERNAL_ERROR"
              ? payload.error
              : "I couldn’t complete that cart action. Check your cart and try again.";
            break planning;
          }

          // Update structured session state from tool outcomes
          if (event.search) {
            // A standalone menu lookup is complete. Don't depend on a second
            // generation or let it reorder the choices used by ordinal follow-ups.
            if (requestedRestaurant || (lookupOnly && !/\bto order\b/i.test(message)) || cheaper || browseCart || acceptingSearch || !event.search.choices.length) {
              finalReply = event.search.question ?? menuReply(event.search.choices);
              break planning;
            }
          } else if (call.name === "get_menu" && source && latestCart) {
            const cart = latestCart as unknown as CartView;
            const target = milderDish(cart, source, payload!.dishes as MenuDishView[], session.deliveryLimits[source.dishId]);
            if (!target) {
              finalReply = `I couldn’t find a milder option that fits your restrictions. I kept ${source.name} in your basket.`;
              break planning;
            }
            direct = { name: "add_to_cart", args: {
              action: "replace", dishId: source.dishId, replaceWithDishId: target.dishId, expectedRevision: cart.revision,
            } };
            continue planning;
          } else if (call.name === "add_to_cart" && !isError && payload?.cart && typeof payload.cart === "object") {
            // ANY cart change invalidates pending checkout approval immediately.
            session.pendingCheckout = null;
            latestCart = payload.cart as Record<string, unknown>;
            const items = Array.isArray(latestCart.items) ? (latestCart.items as Record<string, unknown>[]) : [];
            session.lastFocusedDishId = items.length === 1 ? String(items[0].dishId ?? "") : null;
            session.pendingClarification = null;
            if (args.action === "raise_budget") {
              const limit = latestCart.requestBudgetRupees;
              session.activeSearch = { ...session.activeSearch, maxPriceRupees: limit, budgetExclusive: false };
              finalReply = `The limit for this order is now ₹${limit}.`;
              if (rejected) {
                session.pendingClarification = offerAdd(rejected, Number(latestCart.revision), suggestedRaise);
                finalReply += ` ${session.pendingClarification.question}`;
              }
              break planning;
            }
            session.rejectedAdd = null;
            if (source) {
              const replacement = items.find(i => i.dishId === args.replaceWithDishId)!;
              const eta = session.deliveryLimits[source.dishId];
              if (eta !== undefined) session.deliveryLimits[String(replacement.dishId)] = eta;
              delete session.deliveryLimits[source.dishId];
              finalReply = `Swapped ${source.name} for ${replacement.quantity} × ${replacement.name} (spice ${source.spiceLevel} → ${replacement.spiceLevel}). Total ₹${latestCart.subtotalRupees}.`;
              break planning;
            }
            if ((!args.action || args.action === "add") && typeof search?.maxEtaMinutes === "number") {
              session.deliveryLimits[String(args.dishId)] = search.maxEtaMinutes;
            }
            if ((!args.action || args.action === "add") && call === action.calls.at(-1)) {
              const additions = action.calls.filter(c => c.name === "add_to_cart" && (!c.args.action || c.args.action === "add"))
                .map(c => {
                  const item = items.find(i => i.dishId === c.args.dishId);
                  return item && `${c.args.quantity ?? 1} ${item.name} from ${item.restaurantName}`;
                }).filter(Boolean);
              const limit = latestCart.requestBudgetRupees;
              const suffix = typeof limit === "number" ? ` of ${latestCart.budgetExclusive ? "under " : ""}₹${limit.toLocaleString("en-IN")}` : "";
              finalReply = additions.length ? `Added ${additions.join(", ")}. Your cart total is ₹${Number(latestCart.subtotalRupees).toLocaleString("en-IN")}${suffix}.` : event.summary;
              break planning;
            }
            if (direct) {
              const item = items.find(i => i.dishId === args.dishId);
              finalReply = item ? `Your cart now has ${item.quantity} × ${item.name}.` : event.summary;
              break planning;
            }
          } else if (call.name === "view_cart" && !isError && payload?.cart && typeof payload.cart === "object") {
            latestCart = payload.cart as Record<string, unknown>;
            if (keep) {
              finalReply = `I kept your cart unchanged at ₹${latestCart.subtotalRupees}.`;
              break planning;
            }
            if (approvedPreview) {
              if (approvedPreview !== session.pendingCheckout || approvedPreview.cartRevision !== latestCart.revision ||
                  approvedPreview.totalRupees !== latestCart.subtotalRupees || Date.parse(approvedPreview.expiresAt) <= Date.now()) {
                if (approvedPreview === session.pendingCheckout) session.pendingCheckout = null;
                finalReply = "That preview is no longer valid. Request a fresh checkout preview before confirming.";
                break planning;
              }
              direct = { name: "place_order", args: {} };
              continue planning;
            }
            if (direct) {
              const lines = latestCart.items as CartItemView[];
              const items = swap ? lines.filter(i => /\bpaneer\b/i.test(i.name)) : lines;
              const item = edit ? items.find(i => i.dishId === edit[index!]) : items.length === 1 ? items[0] : null;
              if (swap && item) {
                source = item;
                session.pendingClarification = null;
                direct = { name: "get_menu", args: { restaurantId: item.restaurantId } };
                continue planning;
              }
              if (item) {
                if (item.quantity === 2) {
                  session.pendingClarification = null;
                  finalReply = `Your cart already has 2 × ${item.name}.`;
                  break planning;
                }
                direct = { name: "add_to_cart", args: { action: "set_quantity", dishId: item.dishId, quantity: 2 } };
                continue planning;
              }
              if (!items.length) {
                finalReply = swap ? "There’s no paneer in your basket. Which dish would you like to swap?"
                  : "Your basket is empty. Which dish would you like two of?";
                session.pendingClarification = { kind: "general", question: finalReply, createdAt: new Date().toISOString() };
              } else {
                session.pendingCheckout = null;
                const prompt = swap ? "Which paneer dish should I swap?" : "Which dish should I make two of?";
                finalReply = `${prompt}\n${items.map((i, n) => `${n + 1}. ${i.name}`).join("\n")}`;
                session.pendingClarification = {
                  editAction: swap ? "milder" : undefined,
                  kind: "disambiguate_edit", question: finalReply, candidateDishIds: items.map(i => i.dishId),
                  candidateDishNames: items.map(i => i.name),
                  createdAt: new Date().toISOString(),
                };
              }
              break planning;
            }
          } else if (call.name === "preview_order" && !isError && payload?.preview && typeof payload.preview === "object") {
            const p = payload.preview as Record<string, unknown>;
            const items = Array.isArray(p.items) ? (p.items as Record<string, unknown>[]) : [];
            const kitchens = [...new Set(items.map(i => i.restaurantId))];
            session.pendingCheckout = {
              confirmationId: String(p.confirmationId ?? ""),
              cartRevision: Number(p.cartRevision ?? 0),
              restaurantId: String(p.restaurantId ?? ""),
              restaurantName: String(p.restaurantName ?? ""),
              totalRupees: Number(p.totalRupees ?? 0),
              etaMinutes: Number(p.etaMinutes ?? 0),
              expiresAt: String(p.expiresAt ?? ""),
              requiresHighValueApproval: Boolean(p.requiresHighValueApproval),
              highValueStep: p.highValueApprovalStep === 1 ? 1 : 0,
              itemsSummary: kitchens.map(id => {
                const group = items.filter(i => i.restaurantId === id);
                const label = kitchens.length > 1 ? `${group[0].restaurantName}: ` : "";
                return label + group.map(i => `${i.quantity}× ${i.name}`).join(", ");
              }).join("\n"),
            };
            session.pendingClarification = null;
            session.rejectedAdd = null;
            const preview = session.pendingCheckout;
            const approval = preview.requiresHighValueApproval
              ? "This order requires two separate confirmations. Reply yes to acknowledge the high total."
              : "Reply yes to place this order.";
            const heading = kitchens.length > 1 ? `${kitchens.length} restaurants` : preview.restaurantName;
            finalReply = `Checkout preview · ${heading}\n${preview.itemsSummary}\nTotal ₹${preview.totalRupees} · ${preview.etaMinutes} min\n${approval}`;
            break planning;
          } else if (call.name === "place_order") {
            if (!isError && payload?.order && typeof payload.order === "object") {
              const ord = payload.order as Record<string, unknown>;
              session.lastPlacementAttempt = {
                confirmationId: String(args.confirmationId ?? ""),
                status: "succeeded",
                orderId: String(ord.orderId ?? ""),
              };
              session.lastOrderId = String(ord.orderId ?? "");
              session.pendingCheckout = null;
              session.activeSearch = null;
              session.deliveryLimits = {};
              session.lastShownOptions = [];
              session.rejectedAdd = null;
              latestCart = null;
              lastOrder = ord;
              finalReply = payload.idempotentReplay
                ? `I recovered your existing order at ${ord.restaurantName}. Total ₹${ord.totalRupees}.`
                : `Order confirmed at ${ord.restaurantName}. Total ₹${ord.totalRupees}.`;
            } else if (payload?.code === "HIGH_VALUE_CONFIRMATION_REQUIRED" && session.pendingCheckout) {
              session.pendingCheckout.highValueStep = 1;
              session.lastPlacementAttempt = null;
              finalReply = `Your total is ₹${session.pendingCheckout.totalRupees}. Reply yes again to place this high-value order.`;
            } else if (payload?.code === "NEW_PREVIEW_REQUIRED" || payload?.code === "CONFIRMATION_EXPIRED") {
              session.pendingCheckout = null;
              session.lastPlacementAttempt = null;
              finalReply = "That preview is no longer valid. Request a fresh checkout preview before confirming.";
            } else {
              session.lastPlacementAttempt = null;
              finalReply = "I couldn’t confirm this order. Check your order history before trying again.";
            }
            break planning;
          }

          turnResults.push({
            modelTurn: action.modelTurn,
            toolName: call.name,
            args: call.name === "place_order" ? { ...args, confirmationId: "[redacted]" } : args,
            untrustedOutput: JSON.stringify(payload ?? {}),
            isError,
          });
        }
      }

      session.history.push({ role: "user", text: message }, { role: "assistant", text: finalReply });
      const result = this.buildResponse(finalReply, toolEvents, latestCart, lastOrder, session);
      if (searchFollowUpFailed) result.searchFollowUpFailed = true;
      return result;
    } finally {
      await client.close().catch(() => {});
    }
  }

  private buildResponse(
    reply: string,
    toolEvents: ToolEvent[],
    cart: Record<string, unknown> | null,
    lastOrder: Record<string, unknown> | null,
    session: AgentSessionState,
  ): AgentChatResult {
    const safePending = session.pendingCheckout
      ? {
          cartRevision: session.pendingCheckout.cartRevision,
          restaurantId: session.pendingCheckout.restaurantId,
          restaurantName: session.pendingCheckout.restaurantName,
          totalRupees: session.pendingCheckout.totalRupees,
          etaMinutes: session.pendingCheckout.etaMinutes,
          expiresAt: session.pendingCheckout.expiresAt,
          requiresHighValueApproval: session.pendingCheckout.requiresHighValueApproval,
          highValueStep: session.pendingCheckout.highValueStep,
          itemsSummary: session.pendingCheckout.itemsSummary,
        }
      : null;

    return {
      reply,
      toolEvents,
      cart,
      lastOrder,
      pendingCheckout: safePending,
      pendingClarification: session.pendingClarification,
      searchTurnId: session.lastShownOptions.length ? session.searchTurnId : null,
    };
  }
}
