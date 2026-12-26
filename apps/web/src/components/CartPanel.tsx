"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { CartView, CheckoutPreview, OrderTracking } from "@/lib/api";
import { OrderIcon } from "./OrderIcon";

function byRestaurant<T extends { restaurantId: string; restaurantName: string }>(items: T[]) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(item.restaurantId) ?? [];
    group.push(item);
    groups.set(item.restaurantId, group);
  }
  return [...groups.values()];
}

const ORDER_STEPS = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
] as const;

interface CartPanelProps {
  cart: CartView | null;
  highlight: "total" | "limit" | null;
  loading: boolean;
  preview: CheckoutPreview | null;
  previewExpired: boolean;
  tracking: OrderTracking | null;
  busyAction: string | null;
  panelError: string | null;
  onUpdateQty: (dishId: string, quantity: number) => void;
  onSaveLimit: (rupees: number, revision: number) => Promise<void>;
  onPreviewOrder: () => void;
  onPlaceOrder: (confirmHighValue?: boolean) => void;
  onDiscardPreview: () => void;
  onRefreshTracking: () => void;
  onCancelOrder: () => void;
  onCloseMobile?: () => void;
}

function OrderLimit({ cart, busyAction, onSaveLimit }: Pick<CartPanelProps, "busyAction" | "onSaveLimit"> & { cart: CartView }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  const hintId = useId();
  const edit = useRef<HTMLButtonElement>(null);
  const saving = useRef(false);
  const busy = busyAction !== null;
  function close() {
    setDraft(null);
    setError("");
    requestAnimationFrame(() => edit.current?.focus());
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || saving.current || draft === null) return;
    const text = draft.trim();
    const paise = Math.round(Number(text) * 100);
    if (!/^\d+(?:\.\d{1,2})?$/.test(text) || paise < 1 || paise > 2147483647) {
      setError("Enter a positive amount up to ₹21474836.47 with at most two decimal places.");
      return;
    }
    if (paise < cart.subtotalPaise) {
      setError(`Remove ₹${(cart.subtotalPaise - paise) / 100} from your cart before saving this limit.`);
      return;
    }
    saving.current = true;
    setError("");
    try {
      await onSaveLimit(paise / 100, cart.revision);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the order limit.");
    } finally {
      saving.current = false;
    }
  }
  if (draft === null) return (
    <div className="order-limit">
      <span>Order limit <b>{cart.requestBudgetRupees === null ? "not set" : `${cart.budgetExclusive ? "under " : ""}₹${cart.requestBudgetRupees}`}</b>
        {cart.requestBudgetPaise !== null && <small> · ₹{(cart.requestBudgetPaise - Number(cart.budgetExclusive) - cart.subtotalPaise) / 100} left</small>}
      </span>
      <button type="button" ref={edit} disabled={busy} aria-label="Edit order limit"
        onClick={() => setDraft(String(cart.requestBudgetRupees ?? ""))}><OrderIcon name="edit" size={14} />Edit</button>
    </div>
  );
  return (
    <form className="limit-editor" onSubmit={save} onKeyDown={e => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!busy) close();
      }
    }}>
      <label>Maximum order total (₹)
        <input autoFocus inputMode="decimal" value={draft} disabled={busy} aria-invalid={!!error}
          aria-describedby={hintId} onChange={e => { setDraft(e.target.value); setError(""); }} />
      </label>
      <span id={hintId} className="muted-sm">Applies to this order only.</span>
      {error && <span className="alert err" role="alert">{error}</span>}
      <div className="chip-row">
        <button className="btn primary" type="submit" disabled={busy}>{busyAction === "limit" ? "Saving…" : "Save"}</button>
        <button className="btn ghost" type="button" disabled={busy} onClick={close}>Cancel</button>
      </div>
    </form>
  );
}

export function CartPanel({
  cart,
  highlight,
  loading,
  preview,
  previewExpired,
  tracking,
  busyAction,
  panelError,
  onUpdateQty,
  onSaveLimit,
  onPreviewOrder,
  onPlaceOrder,
  onDiscardPreview,
  onRefreshTracking,
  onCancelOrder,
  onCloseMobile,
}: CartPanelProps) {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const previewRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (preview) previewRef.current?.scrollIntoView({ block: "nearest" });
  }, [preview, Boolean(onCloseMobile)]);

  useEffect(() => {
    if (!preview) {
      setSecondsLeft(null);
      return;
    }
    const update = () => {
      const diff = Math.max(0, Math.floor((new Date(preview.expiresAt).getTime() - Date.now()) / 1000));
      setSecondsLeft(diff);
    };
    update();
    const id = setInterval(update, 1000);
    return () => clearInterval(id);
  }, [preview]);

  const isExpiredNow = previewExpired || (preview !== null && secondsLeft === 0);
  const currentStepIndex = tracking ? ORDER_STEPS.indexOf(tracking.status as (typeof ORDER_STEPS)[number]) : -1;

  return (
    <aside className="cart-panel" aria-label="Cart and order tracking">
      <header className="cart-header">
        <h2><OrderIcon name="basket" size={26} />Live Cart</h2>
        {onCloseMobile ? (
          <button type="button" className="btn ghost mobile-only" onClick={onCloseMobile}>
            Close
          </button>
        ) : null}
      </header>

      {panelError ? <div className="alert err">{panelError}</div> : null}

      {loading && !cart ? (
        <div className="empty-box">Loading authoritative cart...</div>
      ) : !cart || cart.items.length === 0 ? (
        <div className="empty-box">
          <strong>Your basket is empty</strong>
          <p>Ask Genie to search dishes in your city, then add an item to see it here.</p>
        </div>
      ) : (
        <div className="cart-body">
          {byRestaurant(cart.items).map(group => (
            <section key={group[0].restaurantId}>
              <div className="cart-restaurant">
                <OrderIcon name="store" size={20} />{group[0].restaurantName}
              </div>
              <ul className="cart-items">
                {group.map((item) => (
                  <li key={item.dishId} className="cart-item">
                    <div className="cart-item-info">
                      <div className="cart-item-name">{item.name}</div>
                      <div className="muted-sm">
                        ₹{item.unitPriceRupees} each
                        <span className="item-diet">{item.vegType} · spice {item.spiceLevel}/5</span>
                      </div>
                    </div>
                    <div className="cart-item-controls">
                      <div className="qty-control">
                        <button
                          type="button"
                          aria-label={`Decrease quantity of ${item.name}`}
                          disabled={busyAction !== null}
                          onClick={() => onUpdateQty(item.dishId, item.quantity - 1)}
                        >
                          −
                        </button>
                        <span>{item.quantity}</span>
                        <button
                          type="button"
                          aria-label={`Increase quantity of ${item.name}`}
                          disabled={busyAction !== null}
                          onClick={() => onUpdateQty(item.dishId, item.quantity + 1)}
                        >
                          +
                        </button>
                      </div>
                      <div className="line-total">₹{item.lineTotalRupees}</div>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}

          <div className="cart-totals" data-highlight={highlight}>
            <div className="total-row">
              <span>Total <small>({cart.itemCount} {cart.itemCount === 1 ? "item" : "items"})</small></span>
              <strong>₹{cart.subtotalRupees}</strong>
            </div>
            <OrderLimit key={cart.revision} cart={cart} busyAction={busyAction} onSaveLimit={onSaveLimit} />
            {cart.exceedsProfileBudget ? (
              <div className="alert warn">This exceeds your profile&apos;s default budget.</div>
            ) : null}
            {cart.highValueRequiresReconfirm ? (
              <div className="alert warn">
                Total is above ₹2,000 — two separate confirmations are required to place.
              </div>
            ) : null}
          </div>

          {!preview ? (
            <button
              type="button"
              className="btn primary full"
              disabled={busyAction !== null}
              onClick={onPreviewOrder}
            >
              {busyAction === "preview" ? "Preparing preview..." : "Preview Order"}
              <OrderIcon name="next" size={19} />
            </button>
          ) : null}
        </div>
      )}

      {preview ? (
        <section ref={previewRef} className={`preview-card ${isExpiredNow ? "is-expired" : ""}`} aria-label="Checkout preview">
          <div className="preview-tag">
            {isExpiredNow ? "Preview Expired — Not Placed" : "Checkout Preview — Not Placed Yet"}
          </div>
          <div className="preview-meta">ETA {preview.etaMinutes} min</div>
          {byRestaurant(preview.items).map(group => (
            <section key={group[0].restaurantId}>
              <strong>{group[0].restaurantName}</strong>
              <ul className="preview-items">
                {group.map((item) => (
                  <li key={item.dishId}>
                    <span>
                      {item.quantity}× {item.name}
                    </span>
                    <span>₹{item.lineTotalRupees}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}

          <div className="total-row preview-total">
            <span>Preview Total</span>
            <strong>₹{preview.totalRupees}</strong>
          </div>

          {isExpiredNow ? (
            <div className="alert err">
              This preview expired or the cart changed. Generate a fresh preview before ordering.
            </div>
          ) : (
            <div className="muted-sm">
              Expires in {secondsLeft ?? "..."}s · cart rev {preview.cartRevision}
            </div>
          )}

          {preview.requiresHighValueApproval && !isExpiredNow ? (
            <div className="alert warn">
              {preview.highValueApprovalStep === 0
                ? "High-value order (>₹2,000): Step 1 of 2 — click below to acknowledge the warning. No order will be placed yet."
                : "High-value order (>₹2,000): Step 2 of 2 — click again to explicitly confirm and place this order."}
            </div>
          ) : null}

          <div className="preview-actions">
            {isExpiredNow ? (
              <button
                type="button"
                className="btn primary full"
                disabled={busyAction !== null || !cart || cart.items.length === 0}
                onClick={onPreviewOrder}
              >
                Generate Fresh Preview
              </button>
            ) : (
              <button
                type="button"
                className="btn primary full"
                disabled={busyAction !== null}
                onClick={() =>
                  onPlaceOrder(
                    preview.requiresHighValueApproval && preview.highValueApprovalStep === 1,
                  )
                }
              >
                {busyAction === "place"
                  ? "Confirming..."
                  : preview.requiresHighValueApproval && preview.highValueApprovalStep === 0
                    ? "Acknowledge High-Value Warning (1/2)"
                    : preview.requiresHighValueApproval
                      ? "Confirm & Place High-Value Order (2/2)"
                      : "Confirm & Place Order"}
              </button>
            )}
            <button type="button" className="btn ghost full" onClick={onDiscardPreview}>
              Dismiss Preview
            </button>
          </div>
        </section>
      ) : null}

      {tracking ? (
        <section className="tracking-card" aria-label="Order tracking">
          <div className="tracking-head">
            <div>
              <div className="tracking-tag">Confirmed Order</div>
              <div className="order-id">ID: {tracking.orderId}</div>
            </div>
            <span className={`pill ${tracking.status === "CANCELLED" ? "err" : "ok"}`}>
              {tracking.status}
            </span>
          </div>

          <div className="muted-sm">
            {tracking.restaurantName} · ₹{tracking.totalRupees} · ETA {tracking.etaMinutes} min
          </div>

          {tracking.items.map(item => <div className="muted-sm" key={item.dishId}>
            {item.quantity}× {item.name} · {item.restaurantName}
          </div>)}
          {tracking.status !== "CANCELLED" ? (
            <ol className="stepper">
              {ORDER_STEPS.map((step, idx) => (
                <li
                  key={step}
                  className={idx <= currentStepIndex ? "done" : ""}
                >
                  {step.replace(/_/g, " ")}
                </li>
              ))}
            </ol>
          ) : (
            <div className="alert err">This order was cancelled and will stay cancelled.</div>
          )}

          <ul className="timeline-list">
            {tracking.timeline.map((ev) => (
              <li key={ev.status}>
                <span>{ev.status.replace(/_/g, " ")}</span>
                <time>{new Date(ev.occurredAt).toLocaleTimeString()}</time>
              </li>
            ))}
          </ul>

          <div className="tracking-actions">
            <button
              type="button"
              className="btn ghost"
              disabled={busyAction !== null}
              onClick={onRefreshTracking}
            >
              {busyAction === "track" ? "Refreshing..." : "Refresh"}
            </button>
            {tracking.canCancel ? (
              <button
                type="button"
                className="btn danger"
                disabled={busyAction !== null}
                onClick={onCancelOrder}
              >
                {busyAction === "cancel" ? "Cancelling..." : "Cancel Order"}
              </button>
            ) : null}
          </div>
        </section>
      ) : null}
    </aside>
  );
}
