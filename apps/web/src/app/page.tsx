"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AuthView } from "@/components/AuthView";
import { BrandMark } from "@/components/BrandMark";
import { OrderIcon } from "@/components/OrderIcon";
import { CartPanel } from "@/components/CartPanel";
import { ProfileModal } from "@/components/ProfileModal";
import { ToolEventCard } from "@/components/ToolEventCard";
import {
  ApiError,
  DIET_LABELS,
  allergenLabel,
  apiRequest,
  streamChat,
  type CartView,
  type CheckoutPreview,
  type HealthResponse,
  type OrderTracking,
  type OrderView,
  type ServiceAvailability,
  type ToolEvent,
  type UserProfile,
} from "@/lib/api";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  toolEvents: ToolEvent[];
  retryLabel?: string;
  streaming?: boolean;
  searchFollowUpFailed?: boolean;
  error?: boolean;
}

const SESSION_TOKEN_KEY = "twiggy_genie_token";

function dietCategoryLabel(vegType?: string, jainFriendly?: boolean): string | null {
  if (vegType === "nonveg") return "Non-veg";
  if (vegType === "egg") return "Egg";
  if (jainFriendly) return "Jain";
  if (vegType === "veg") return "Veg";
  return null;
}

function profileStarterPrompts(user: UserProfile): string[] {
  const avoid = user.allergens.length > 0
    ? ` without ${user.allergens.map(allergenLabel).join(" and ").toLowerCase()}`
    : "";
  const cap = user.defaultBudgetRupees !== null ? Math.min(500, user.defaultBudgetRupees) : 500;
  if (user.diet === "nonveg") {
    return [
      `Find spicy non-veg food${avoid}`,
      `Show meals under ₹${cap}`,
      `Find quick chicken dishes${avoid}`,
      `Recommend something less spicy${avoid}`,
    ];
  }
  const dietWord = user.diet === "jain" ? "Jain" : user.diet === "eggetarian" ? "eggetarian" : "vegetarian";
  return [
    `Find spicy ${dietWord} food${avoid}`,
    `Show ${dietWord} meals under ₹${cap}`,
    `Find ${dietWord} dishes within 30 minutes${avoid}`,
    `Recommend something less spicy${avoid}`,
  ];
}

function DishChoices({ search, disabled, onAdd }: {
  search: NonNullable<ToolEvent["search"]>;
  disabled: boolean;
  onAdd?: (index: number) => void;
}) {
  if (!search.choices.length) {
    return <p>{search.question ?? "No dishes matched all your filters."}</p>;
  }
  return (
    <ol className="dish-choices" aria-label="Matching dishes">
      {search.choices.map((dish, index) => {
        const dietLabel = dietCategoryLabel(dish.vegType, dish.jainFriendly);
        const meta = [
          dish.restaurantName,
          dietLabel,
          dish.spiceLevel !== undefined ? `Spice ${dish.spiceLevel}/5` : null,
        ].filter(Boolean).join(" · ");
        return (
          <li key={`${search.turnId}:${dish.restaurantId}:${dish.dishId}`}>
            <div className="dish-choice">
              <span className="menu-entry">
                <strong>{dish.name}</strong>
                <small><i className="sr-only"> · </i>{meta}</small>
                <b><i className="sr-only"> · </i>₹{dish.priceRupees}</b>
                {dish.etaMinutes != null && (
                  <small className="menu-eta"><i className="sr-only"> · </i><OrderIcon name="clock" size={13} />{dish.etaMinutes} min</small>
                )}
              </span>
              {onAdd && (
                <button
                  type="button"
                  className="btn ghost"
                  disabled={disabled}
                  aria-label={`Add ${dish.name} from ${dish.restaurantName} to cart`}
                  onClick={() => onAdd(index)}
                >
                  <OrderIcon name="plus" size={15} />Add
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export default function HomePage() {
  // A new component owns each session. Late reads and streams can only update
  // the old instance, never the next account in this tab.
  const [session, setSession] = useState(0);
  return <AccountSession key={session} onLogout={() => setSession(value => value + 1)} />;
}

function AccountSession({ onLogout }: { onLogout: () => void }) {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthState, setHealthState] = useState<ServiceAvailability>("checking");
  const [checkingHealth, setCheckingHealth] = useState(true);
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authBootstrapped, setAuthBootstrapped] = useState(false);
  const [sessionUnavailable, setSessionUnavailable] = useState(false);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [searchTurnId, setSearchTurnId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const [cart, setCart] = useState<CartView | null>(null);
  const [cartHighlight, setCartHighlight] = useState<"total" | "limit" | null>(null);
  const [cartLoading, setCartLoading] = useState(false);
  const [preview, setPreview] = useState<CheckoutPreview | null>(null);
  const [chatPreview, setChatPreview] = useState<Pick<CheckoutPreview, "cartRevision" | "expiresAt"> | null>(null);
  const [editCandidates, setEditCandidates] = useState<string[]>([]);
  const [budgetPrompt, setBudgetPrompt] = useState<string | null>(null);
  const [previewExpired, setPreviewExpired] = useState(false);
  const [tracking, setTracking] = useState<OrderTracking | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [showOrders, setShowOrders] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [mobileCartOpen, setMobileCartOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);

  const endRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const cartTriggerRef = useRef<HTMLButtonElement | null>(null);
  const cartPanelRef = useRef<HTMLDivElement | null>(null);
  const ordersDialogRef = useRef<HTMLDialogElement | null>(null);
  const profileTriggerRef = useRef<HTMLButtonElement | null>(null);
  const sessionIdRef = useRef<string>("web-session");
  const latestRequest = useRef(0);
  const actionPending = useRef(false);
  const cartRequest = useRef(0);

  // Only mutation responses provide a baseline. Reads (including error recovery)
  // can refresh the basket, but must never signal a successful edit.
  const acceptCart = useCallback((next: CartView, before?: CartView | null) => {
    ++cartRequest.current;
    const changed = before && before.userId === next.userId && next.revision > before.revision;
    setCartHighlight(!changed ? null :
      next.subtotalPaise !== before.subtotalPaise || next.restaurantId !== before.restaurantId ? "total" :
      next.requestBudgetPaise !== before.requestBudgetPaise ? "limit" : null);
    setCart(next);
    setCartLoading(false);
    setPreview(prev => prev?.cartRevision === next.revision ? prev : null);
    setChatPreview(prev => prev?.cartRevision === next.revision ? prev : null);
  }, []);

  useEffect(() => {
    if (!cartHighlight) return;
    const timer = window.setTimeout(() => setCartHighlight(null), 500);
    return () => window.clearTimeout(timer);
  }, [cart, cartHighlight]);

  useEffect(() => {
    if (!chatPreview) return;
    const timer = setTimeout(() => setChatPreview(null), Date.parse(chatPreview.expiresAt) - Date.now());
    return () => clearTimeout(timer);
  }, [chatPreview]);

  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => setPreviewExpired(true), Date.parse(preview.expiresAt) - Date.now());
    return () => clearTimeout(timer);
  }, [preview]);

  const checkHealth = useCallback(async () => {
    setCheckingHealth(true);
    setHealthState("checking");
    try {
      const res = await apiRequest<HealthResponse>("/health");
      setHealth(res);
      setHealthState(res.database.status === "ready" ? "ready" : "unavailable");
    } catch {
      setHealth(null);
      setHealthState("unreachable");
    } finally {
      setCheckingHealth(false);
    }
  }, []);

  useEffect(() => {
    void checkHealth();
  }, [checkHealth]);

  const refreshCart = useCallback(async (authToken: string) => {
    const request = ++cartRequest.current;
    setCartLoading(true);
    try {
      const res = await apiRequest<{ cart: CartView }>("/api/cart", { token: authToken });
      if (request === cartRequest.current) acceptCart(res.cart);
    } catch {
      // Leave panelError empty on initial quiet load
    } finally {
      if (request === cartRequest.current) setCartLoading(false);
    }
  }, [acceptCart]);

  const refreshTracking = useCallback(async (authToken: string, orderId: string) => {
    const res = await apiRequest<{ tracking: OrderTracking }>(`/api/orders/${orderId}/track`, {
      token: authToken,
    });
    setTracking(res.tracking);
  }, []);

  const refreshOrders = useCallback(async (authToken: string) => {
    try {
      const res = await apiRequest<{ orders: OrderView[] }>("/api/orders", { token: authToken });
      setOrders(res.orders);
    } catch {
      // non-fatal
    }
  }, []);

  // Restore token from sessionStorage (cleared when tab closes; never written to logs)
  useEffect(() => {
    const saved = typeof window !== "undefined" ? window.sessionStorage.getItem(SESSION_TOKEN_KEY) : null;
    if (!saved) {
      setAuthBootstrapped(true);
      return;
    }
    const controller = new AbortController();
    apiRequest<{ user: UserProfile }>("/api/profile", { token: saved, signal: controller.signal })
      .then((res) => {
        setToken(saved);
        setUser(res.user);
        sessionIdRef.current = crypto.randomUUID();
        void refreshCart(saved);
        void refreshOrders(saved);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
        } else {
          setSessionUnavailable(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setAuthBootstrapped(true);
      });
    return () => controller.abort();
  }, [refreshCart, refreshOrders]);

  // Auto-poll active order status every 10s
  useEffect(() => {
    if (!token || !tracking) return;
    if (tracking.status === "DELIVERED" || tracking.status === "CANCELLED") return;
    const id = setInterval(() => {
      void refreshTracking(token, tracking.orderId).catch(() => {});
    }, 10000);
    return () => clearInterval(id);
  }, [token, tracking, refreshTracking]);

  useEffect(() => {
    const log = endRef.current?.parentElement;
    if (log) log.scrollTop = log.scrollHeight;
  }, [messages, mobileCartOpen]);

  useEffect(() => {
    const viewport = window.visualViewport;
    const shell = shellRef.current;
    if (!viewport || !shell) return;
    // Mobile browsers can shrink only the visual viewport when the keyboard opens.
    const fitKeyboard = () => {
      if (viewport.scale !== 1 || window.innerWidth > 960) {
        shell.style.removeProperty("--visible-height");
        return;
      }
      const log = endRef.current?.parentElement;
      const atEnd = log && log.scrollHeight - log.clientHeight - log.scrollTop < 4;
      shell.style.setProperty("--visible-height", `${viewport.height}px`);
      if (atEnd) log.scrollTop = log.scrollHeight;
    };
    fitKeyboard();
    viewport.addEventListener("resize", fitKeyboard);
    return () => viewport.removeEventListener("resize", fitKeyboard);
  }, [user]);

  useEffect(() => {
    if (mobileCartOpen && window.matchMedia("(max-width: 960px)").matches) {
      cartPanelRef.current?.focus();
    }
  }, [mobileCartOpen]);

  useEffect(() => {
    const dialog = ordersDialogRef.current;
    if (!showOrders || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [showOrders]);

  function closeMobileCart() {
    setMobileCartOpen(false);
    cartTriggerRef.current?.focus();
  }

  function handleAuthenticated(nextToken: string, nextUser: UserProfile) {
    if (typeof window !== "undefined") {
      window.sessionStorage.setItem(SESSION_TOKEN_KEY, nextToken);
    }
    setToken(nextToken);
    setUser(nextUser);
    sessionIdRef.current = crypto.randomUUID();
    setSearchTurnId(null);
    setMessages([
      {
        id: "welcome",
        role: "assistant",
        text: `Hi${nextUser.name ? ` ${nextUser.name}` : ""}! I'm Genie. Your profile is set to ${nextUser.city}, ${DIET_LABELS[nextUser.diet]}${nextUser.allergens.length > 0 ? `, avoiding ${nextUser.allergens.map(allergenLabel).join(", ")}` : ""}. What would you like to eat?`,
        toolEvents: [],
      },
    ]);
    setPreview(null);
    setPreviewExpired(false);
    setTracking(null);
    setPanelError(null);
    void refreshCart(nextToken);
    void refreshOrders(nextToken);
  }

  async function handleLogout() {
    if (token) {
      await apiRequest("/api/auth/logout", { method: "POST", token }).catch(() => {});
    }
    if (typeof window !== "undefined") {
      window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
    }
    onLogout();
  }

  async function sendMessage(text: string) {
    if (!token || !text.trim() || actionPending.current || busyAction) return;
    actionPending.current = true;
    setPanelError(null);
    const clean = text.trim();
    const userMsgId = `u-${Date.now()}`;
    const assistantMsgId = `a-${Date.now() + 1}`;
    const sessionId = sessionIdRef.current;
    const request = ++latestRequest.current;
    let searchEvent: ToolEvent | undefined;

    setDraft("");
    setCartHighlight(null);
    setSending(true);
    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: "user", text: clean, toolEvents: [] },
      { id: assistantMsgId, role: "assistant", text: "", toolEvents: [], streaming: true },
    ]);

    try {
      await streamChat({
        token,
        message: clean,
        sessionId,
        searchTurnId,
        onTool: (toolEvent) => {
          if (sessionIdRef.current !== sessionId) return;
          if (toolEvent.toolName === "search_restaurants") {
            if (toolEvent.search && toolEvent.search.turnId === searchEvent?.search?.turnId) return;
            searchEvent = toolEvent;
            const search = toolEvent.search;
            if (request === latestRequest.current) setSearchTurnId(search?.choices.length ? search.turnId : null);
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantMsgId ? { ...m, toolEvents: [...m.toolEvents, toolEvent] } : m,
            ),
          );
        },
        onDelta: (chunk) => {
          if (searchEvent || sessionIdRef.current !== sessionId) return;
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantMsgId ? { ...m, text: m.text + chunk } : m)),
          );
        },
        onDone: (result) => {
          if (sessionIdRef.current !== sessionId) return;
          if (request === latestRequest.current) setSearchTurnId(result.searchTurnId);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantMsgId
                ? {
                    ...m,
                    text: result.reply,
                    searchFollowUpFailed: result.searchFollowUpFailed,
                    retryLabel: result.pendingClarification?.retryLabel,
                    // Keep the ordered records already shown, even if final wording differs.
                    toolEvents: searchEvent ? m.toolEvents : result.toolEvents,
                    streaming: false,
                  }
                : m,
            ),
          );
          const clarification = result.pendingClarification;
          setBudgetPrompt(clarification?.kind ?? null);
          setEditCandidates(clarification?.kind === "disambiguate_edit" ? clarification.candidateDishIds ?? [] : []);
          setChatPreview(result.pendingCheckout);
          if (result.cart && !result.lastOrder && !result.toolEvents.some(e => e.outcome === "error")) {
            acceptCart(result.cart, result.toolEvents.some(e => e.toolName === "add_to_cart") ? cart : null);
          } else void refreshCart(token);
          if (result.lastOrder) {
            setChatPreview(null);
            setPreview(null);
            setPreviewExpired(false);
            void refreshTracking(token, result.lastOrder.orderId).catch(() => {});
            void refreshOrders(token);
          }
        },
      });
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      void refreshCart(token);
      const msg = err instanceof ApiError && err.status < 500
        ? err.message
        : "Genie couldn’t finish this request. Please try again in a moment.";
      setMessages((prev) =>
        prev.map((m) =>
            m.id === assistantMsgId
              ? { ...m, text: searchEvent ? "" : msg, streaming: false, error: !searchEvent,
                  searchFollowUpFailed: Boolean(searchEvent?.search?.choices.length) }
            : m,
        ),
      );
    } finally {
      actionPending.current = false;
      if (sessionIdRef.current === sessionId && request === latestRequest.current) setSending(false);
    }
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    void sendMessage(draft);
  }

  async function handleSaveLimit(requestBudgetRupees: number, expectedRevision: number) {
    if (!token || actionPending.current || busyAction) throw new Error("Please wait for the current action.");
    actionPending.current = true;
    setBusyAction("limit");
    setCartHighlight(null);
    setPanelError(null);
    try {
      const res = await apiRequest<{ cart: CartView }>("/api/cart/budget", {
        method: "PATCH", token,
        body: JSON.stringify({ requestBudgetRupees, expectedRevision, sessionId: sessionIdRef.current }),
      });
      acceptCart(res.cart, cart);
      setEditCandidates([]);
      setBudgetPrompt(null);
      setPreviewExpired(false);
    } catch (err) {
      if (err instanceof ApiError && err.code === "CART_CHANGED") {
        await refreshCart(token);
        setPanelError(err.message);
        return;
      }
      throw new Error(err instanceof ApiError && err.status < 500 ? err.message : "Could not save the order limit. Please try again.");
    } finally {
      actionPending.current = false;
      setBusyAction(null);
    }
  }

  async function handleUpdateQty(dishId: string, quantity: number) {
    if (!token || actionPending.current || busyAction) return;
    actionPending.current = true;
    setBusyAction("qty");
    setCartHighlight(null);
    setPanelError(null);
    try {
      const res = await apiRequest<{ cart: CartView }>(`/api/cart/items/${dishId}`, {
        method: "PATCH",
        token,
        body: JSON.stringify({ quantity }),
      });
      acceptCart(res.cart, cart);
      setEditCandidates([]);
      setBudgetPrompt(prev => prev === "raise_limit" ? prev : null);
      setPreviewExpired(false);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : "Could not update quantity");
    } finally {
      actionPending.current = false;
      setBusyAction(null);
    }
  }

  async function handlePreviewOrder() {
    if (!token || actionPending.current || busyAction) return;
    actionPending.current = true;
    setBusyAction("preview");
    setPanelError(null);
    try {
      const res = await apiRequest<{ preview: CheckoutPreview }>("/api/orders/preview", {
        method: "POST",
        token,
        body: JSON.stringify({}),
      });
      setPreview(res.preview);
      setPreviewExpired(false);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : "Could not prepare preview");
    } finally {
      actionPending.current = false;
      setBusyAction(null);
    }
  }

  async function handlePlaceOrder(confirmHighValue = false) {
    if (!token || !preview || actionPending.current || busyAction || previewExpired) return;
    actionPending.current = true;
    setBusyAction("place");
    setPanelError(null);
    try {
      const res = await apiRequest<{ order: OrderView; idempotentReplay: boolean }>("/api/orders", {
        method: "POST",
        token,
        body: JSON.stringify({
          confirmationId: preview.confirmationId,
          confirmHighValue,
        }),
      });
      setPreview(null);
      setChatPreview(null);
      setEditCandidates([]);
      setBudgetPrompt(null);
      setPreviewExpired(false);
      await refreshCart(token);
      await refreshTracking(token, res.order.orderId);
      await refreshOrders(token);
    } catch (err) {
      if (err instanceof ApiError && err.code === "HIGH_VALUE_CONFIRMATION_REQUIRED") {
        // Advance preview UI cleanly to Step 2/2 without placing an order
        setPreview((prev) => (prev ? { ...prev, highValueApprovalStep: 1 } : null));
        setPanelError(err.message);
      } else if (
        err instanceof ApiError &&
        (err.code === "CONFIRMATION_EXPIRED" || err.code === "NEW_PREVIEW_REQUIRED")
      ) {
        setPreviewExpired(true);
        setPanelError(err.message);
      } else {
        setPanelError(err instanceof Error ? err.message : "Could not place order");
      }
    } finally {
      actionPending.current = false;
      setBusyAction(null);
    }
  }

  async function handleCancelOrder() {
    if (!token || !tracking) return;
    setBusyAction("cancel");
    setPanelError(null);
    try {
      const res = await apiRequest<{ order: OrderTracking }>(`/api/orders/${tracking.orderId}/cancel`, {
        method: "POST",
        token,
      });
      setTracking(res.order);
      void refreshOrders(token);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : "Could not cancel order");
      void refreshTracking(token, tracking.orderId).catch(() => {});
    } finally {
      setBusyAction(null);
    }
  }

  if (!authBootstrapped || sessionUnavailable) {
    return (
      <div className="auth-shell">
        <div className="auth-card">
          <h1>Twiggy Genie</h1>
          {sessionUnavailable ? (
            <>
              <p role="alert">Session check is temporarily unavailable.</p>
              <button className="btn primary" onClick={() => window.location.reload()}>Try again</button>
            </>
          ) : <p className="subtitle">Checking session...</p>}
        </div>
      </div>
    );
  }

  if (!token || !user) {
    return (
      <AuthView
        health={health}
        healthState={healthState}
        checkingHealth={checkingHealth}
        onRetryHealth={() => void checkHealth()}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  const cartBusy = sending ? "chat" : busyAction;
  const chatDisabled = cartBusy !== null || health?.chat?.status === "unavailable";
  const items = cart?.items ?? [];
  const hasPreview = (preview && !previewExpired) || chatPreview;
  const starterPrompts = profileStarterPrompts(user);
  const suggestions = editCandidates.length
    ? editCandidates.flatMap((id, i) => {
        const item = items.find(item => item.dishId === id);
        return item ? [{ label: `${i + 1}. ${item.name}`, message: `Option ${i + 1}` }] : [];
      })
    : [
        ...(budgetPrompt === "raise_limit" || budgetPrompt === "retry_add" ? ["Keep my cart"]
          : searchTurnId ? ["Add the first one"]
          : items.length ? ["Browse more dishes"]
          : starterPrompts),
        ...(items.some(item => item.quantity !== 2) ? ["Make it two"] : []),
        ...(items.length && !hasPreview ? ["Preview checkout"] : []),
      ].map(label => ({ label, message: label }));
  const placeholderAvoid = user.allergens.length > 0
    ? `, no ${user.allergens.map(allergenLabel).join(", ").toLowerCase()}`
    : "";
  const placeholderDiet = DIET_LABELS[user.diet].toLowerCase();

  return (
    <div className="app-shell" ref={shellRef}>
      <header className="topbar">
        <div className="topbar-left">
          <BrandMark size="sm" />
          <h1 className="brand-title">Twiggy Genie</h1>
          <div className="profile-summary">
            <OrderIcon name="pin" size={16} />
            <span>
              {user.city} · {DIET_LABELS[user.diet]}
              {user.allergens.length > 0 ? ` · no ${user.allergens.map(allergenLabel).join(", ")}` : ""}
              {user.defaultBudgetRupees !== null ? ` · ₹${user.defaultBudgetRupees} default` : ""}
            </span>
          </div>
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className="btn ghost mobile-only"
            ref={cartTriggerRef}
            aria-expanded={mobileCartOpen}
            aria-controls="live-cart"
            data-highlight={cartHighlight}
            onClick={() => setMobileCartOpen(open => !open)}
          >
            <OrderIcon name="basket" />Cart ({cart?.itemCount ?? 0})
          </button>
          <button type="button" className="btn ghost" aria-haspopup="dialog" onClick={() => setShowOrders(true)}>
            <OrderIcon name="orders" />Orders ({orders.length})
          </button>
          <button
            ref={profileTriggerRef}
            aria-haspopup="dialog"
            type="button"
            className="btn ghost"
            onClick={() => setShowProfile(true)}
          >
            <OrderIcon name="profile" />Profile
          </button>
          <button type="button" className="btn ghost" disabled={cartBusy !== null} onClick={handleLogout}>
            <OrderIcon name="logout" />Log out
          </button>
        </div>
      </header>

      <main className="workspace">
        <section className="chat-pane" aria-label="Ordering conversation">
          <h2 className="conversation-title">Order with <em>Genie</em></h2>
          <div className="chat-messages">
            {messages.length === 0 ? (
              <div className="empty-box">
                <strong>Start an order with Genie</strong>
                <p>Try one of the prompts below to search the official dataset.</p>
              </div>
            ) : null}

            {messages.map((msg) => {
              // A later cart or checkout action still needs its own confirmation text.
              const last = msg.toolEvents.at(-1);
              const event = last?.toolName === "search_restaurants" ? last : undefined;
              const search = event?.search;
              const failed = event && (event.outcome === "error" || !search);
              const latest = search && search.turnId === searchTurnId;
              const current = msg === messages.at(-1) && !msg.streaming;
              const budget = current && budgetPrompt === "raise_limit" ? last?.budget : undefined;
              const raiseLabel = budget && (cart?.revision === budget.cartRevision
                ? `Raise limit to ₹${budget.projectedSubtotalPaise / 100}` : "Check updated total");
              return (
                <div key={msg.id} className={`msg-row ${msg.role}`}>
                  {msg.role === "assistant" && <BrandMark size="sm" />}
                  <div className={`msg-bubble ${msg.role} ${msg.error || failed ? "is-error" : last?.outcome === "error" ? "is-blocked" : ""}`}>
                    {failed ? (
                      <p role="alert">I couldn’t search the menu. Please try again.</p>
                    ) : search ? (
                      <DishChoices
                        search={search}
                        disabled={chatDisabled}
                        onAdd={latest
                          ? (index) => void sendMessage(`Add option ${index + 1}`)
                          : undefined}
                      />
                    ) : msg.text ? (
                      <p role={msg.error || last?.outcome === "error" ? "alert" : undefined}>{msg.text}{msg.streaming ? <span className="cursor" /> : null}</p>
                    ) : msg.streaming ? (
                      <p className="muted-sm">Thinking...</p>
                    ) : null}
                    {search?.choices.length && msg.searchFollowUpFailed ? (
                      <span role="alert" className="muted-sm">The follow-up reply was interrupted. You can still choose a dish above.</span>
                    ) : null}
                  </div>

                  {raiseLabel && (
                    <div className="chip-row budget-actions">
                      <button type="button" className="chip active" disabled={chatDisabled || cartLoading}
                        onClick={() => void sendMessage(raiseLabel)}>{raiseLabel}</button>
                      <button type="button" className="chip" disabled={chatDisabled}
                        onClick={() => void sendMessage("Find a cheaper dish")}>Find a cheaper dish</button>
                    </div>
                  )}
                  {current && budgetPrompt === "retry_add" && msg.retryLabel && (
                    <div className="chip-row budget-actions">
                      <button type="button" className="chip active" disabled={chatDisabled}
                        onClick={() => void sendMessage(msg.retryLabel!)}>{msg.retryLabel}</button>
                    </div>
                  )}

                  {msg.toolEvents.length > 0 ? (
                    <div className="tool-event-list">
                      {msg.toolEvents.map((ev, idx) => (
                        <ToolEventCard key={`${msg.id}-${idx}-${ev.timestamp}`} event={ev} />
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
            <div ref={endRef} />
          </div>

          <div className="starter-row">
            {suggestions.map(({ label, message }) => (
              <button
                key={message}
                type="button"
                className="chip"
                disabled={chatDisabled}
                onClick={() => void sendMessage(message)}
              >
                {label}
              </button>
            ))}
          </div>

          {health?.chat?.status === "unavailable" ? (
            <div className="alert warn chat-alert">
              {process.env.NODE_ENV !== "production"
                ? "AI chat is unavailable because GEMINI_API_KEY is not set in repo-root .env. Your account, cart, and order tracking still work."
                : "AI chat is temporarily unavailable. Your account, cart, and order tracking still work."}
            </div>
          ) : null}

          <form className="composer" onSubmit={handleFormSubmit}>
            <input
              type="text"
              aria-label="Message Genie"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={
                health?.chat?.status === "unavailable"
                  ? "AI chat is currently unavailable"
                  : `Ask Genie for spicy ${placeholderDiet} food${placeholderAvoid}...`
              }
              disabled={chatDisabled}
            />
            <button
              type="submit"
              className="btn primary"
              disabled={chatDisabled || !draft.trim()}
            >
              {sending ? "Sending..." : "Send"} <OrderIcon name="send" />
            </button>
          </form>
        </section>

        <div className={`cart-desktop${mobileCartOpen ? " mobile-drawer" : ""}`} id="live-cart"
          ref={cartPanelRef} tabIndex={-1}
          onKeyDown={e => {
            if (mobileCartOpen && e.key === "Escape" && !e.defaultPrevented) closeMobileCart();
          }}>
          <CartPanel
            cart={cart}
            highlight={cartHighlight}
            onCloseMobile={mobileCartOpen ? closeMobileCart : undefined}
            loading={cartLoading}
            preview={preview}
            previewExpired={previewExpired}
            tracking={tracking}
            busyAction={cartBusy}
            panelError={panelError}
            onUpdateQty={handleUpdateQty}
            onSaveLimit={handleSaveLimit}
            onPreviewOrder={handlePreviewOrder}
            onPlaceOrder={handlePlaceOrder}
            onDiscardPreview={() => {
              setPreview(null);
              setPreviewExpired(false);
            }}
            onRefreshTracking={() => {
              if (token && tracking) {
                setBusyAction("track");
                void refreshTracking(token, tracking.orderId).finally(() => setBusyAction(null));
              }
            }}
            onCancelOrder={handleCancelOrder}
          />
        </div>
      </main>

      {showProfile ? (
        <ProfileModal
          token={token}
          user={user}
          onClose={() => {
            setShowProfile(false);
            requestAnimationFrame(() => profileTriggerRef.current?.focus());
          }}
          onSaved={(updated) => setUser(updated)}
        />
      ) : null}

      <dialog className="orders-dialog" ref={ordersDialogRef} aria-label="Order history"
        onCancel={() => setShowOrders(false)}>
        {showOrders && (
          <div className="modal-card">
            <div className="modal-head">
              <h2>Your Orders</h2>
              <button type="button" className="btn ghost" onClick={() => setShowOrders(false)}>
                Close
              </button>
            </div>
            {orders.length === 0 ? (
              <div className="empty-box">No orders placed yet.</div>
            ) : (
              <ul className="orders-list">
                {orders.map((ord) => (
                  <li key={ord.orderId} className="order-row">
                    <div>
                      <strong>{ord.restaurantName}</strong>
                      {ord.items.map(item => <div key={item.dishId} className="muted-sm">
                        {item.quantity}× {item.name} · {item.restaurantName}
                      </div>)}
                      <div className="muted-sm">
                        ₹{ord.totalRupees} · {ord.orderId.slice(0, 8)}...
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() => {
                        setShowOrders(false);
                        void refreshTracking(token, ord.orderId);
                        setMobileCartOpen(true);
                      }}
                    >
                      Track ({ord.status})
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </dialog>
    </div>
  );
}
