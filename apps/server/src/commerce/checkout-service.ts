import type { RestaurantRecord } from "../db/catalogue.js";
import { randomBytes } from "node:crypto";
import type { UserProfileView } from "../auth/store.js";
import {
  CANCELLABLE_ORDER_STATUSES,
  CONFIRMATION_TTL_MS,
  HIGH_VALUE_THRESHOLD_PAISE,
  budgetCapPaise,
  normalizeCity,
  paiseToRupees,
} from "../domain/constants.js";
import { checkDishAllergens, isDishAllowedForDiet, searchDiet } from "../domain/guardrails.js";
import type { CartStore, PersistedCartState } from "./cart-store.js";
import type {
  CheckoutStore,
  OrderRecord,
  OrderSnapshotItem,
} from "./checkout-store.js";
import { CITY_DEFAULT_COORDS, type Coordinates, computeEta } from "./eta.js";
import { isRestaurantOpenAt } from "./hours.js";
import { computeOrderLifecycle } from "./order-lifecycle.js";
import type { CatalogueStore } from "./store.js";

export type CheckoutErrorCode =
  | "DELIVERY_UNAVAILABLE"
  | "EMPTY_CART"
  | "MISSING_CONFIRMATION_ID"
  | "CONFIRMATION_NOT_FOUND"
  | "CONFIRMATION_EXPIRED"
  | "NEW_PREVIEW_REQUIRED"
  | "RESTAURANT_CLOSED"
  | "DISH_NOT_FOUND"
  | "DIET_VIOLATION"
  | "ALLERGEN_CONFLICT"
  | "UNKNOWN_ALLERGENS"
  | "REQUEST_BUDGET_EXCEEDED"
  | "HIGH_VALUE_CONFIRMATION_REQUIRED"
  | "ORDER_NOT_FOUND"
  | "CANCELLATION_NOT_ALLOWED";

export class CheckoutError extends Error {
  constructor(
    public readonly code: CheckoutErrorCode,
    message: string,
    public readonly statusCode: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CheckoutError";
  }
}

export interface PreviewOrderItemView {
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

export interface PreviewOrderView {
  confirmationId: string;
  cartRevision: number;
  restaurantId: string;
  restaurantName: string;
  city: string;
  deliveryAddress: string | null;
  items: PreviewOrderItemView[];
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
  confirmationId: string;
  status: OrderRecord["status"];
  restaurantId: string;
  restaurantName: string;
  city: string;
  deliveryAddress: string | null;
  items: PreviewOrderItemView[];
  subtotalPaise: number;
  subtotalRupees: number;
  totalPaise: number;
  totalRupees: number;
  distanceKm: number;
  travelMinutes: number;
  etaMinutes: number;
  createdAt: string;
  updatedAt: string;
}

export interface PlaceOrderResult {
  order: OrderView;
  idempotentReplay: boolean;
}

export interface OrderTrackingView {
  items: PreviewOrderItemView[];
  orderId: string;
  restaurantId: string;
  restaurantName: string;
  status: OrderRecord["status"];
  canCancel: boolean;
  placedAt: string;
  updatedAt: string;
  deliveredAt: string | null;
  cancelledAt: string | null;
  nextStatus: OrderRecord["status"] | null;
  nextTransitionAt: string | null;
  etaMinutes: number;
  totalRupees: number;
  timeline: { status: OrderRecord["status"]; occurredAt: string }[];
}

export interface CancelOrderResult {
  order: OrderTrackingView;
  alreadyCancelled: boolean;
}

function generateConfirmationId(): string {
  return `cf_${randomBytes(24).toString("base64url")}`;
}

function toItemViews(items: OrderSnapshotItem[]): PreviewOrderItemView[] {
  return items.map((item) => ({
    restaurantId: item.restaurantId,
    restaurantName: item.restaurantName,
    dishId: item.dishId,
    name: item.dishName,
    quantity: item.quantity,
    unitPricePaise: item.unitPricePaise,
    unitPriceRupees: paiseToRupees(item.unitPricePaise),
    lineTotalPaise: item.lineTotalPaise,
    lineTotalRupees: paiseToRupees(item.lineTotalPaise),
  }));
}

function toOrderView(order: OrderRecord): OrderView {
  return {
    orderId: order.id,
    confirmationId: order.confirmationId,
    status: order.status,
    restaurantId: order.restaurantId,
    restaurantName: order.restaurantName,
    city: order.city,
    deliveryAddress: order.deliveryAddress,
    items: toItemViews(order.items),
    subtotalPaise: order.subtotalPaise,
    subtotalRupees: paiseToRupees(order.subtotalPaise),
    totalPaise: order.totalPaise,
    totalRupees: paiseToRupees(order.totalPaise),
    distanceKm: order.distanceKm,
    travelMinutes: order.travelMinutes,
    etaMinutes: order.etaMinutes,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
}

export class CheckoutService {
  constructor(
    private readonly carts: CartStore,
    private readonly checkout: CheckoutStore,
    private readonly catalogue: CatalogueStore,
    private readonly clock?: () => Date,
  ) {}

  private async validateCartForCheckout(
    user: UserProfileView,
    cart: PersistedCartState,
    clockNow: Date | undefined,
    userLocation?: Coordinates,
  ) {
    if (cart.items.length === 0) {
      throw new CheckoutError("EMPTY_CART", "Your cart is empty. Add items before previewing an order.", 400);
    }

    clockNow ??= this.clock?.();
    const dishes = await this.catalogue.getDishesByIds(cart.items.map((item) => item.dishId));
    const dishMap = new Map(dishes.map((d) => [d.id, d]));

    const restaurants = new Map<string, RestaurantRecord>();
    for (const id of new Set(dishes.map(d => d.restaurantId))) {
      const restaurant = await this.catalogue.getRestaurantById(id);
      const affected = dishes.filter(d => d.restaurantId === id);
      if (!restaurant || !isRestaurantOpenAt(restaurant, clockNow)) {
        throw new CheckoutError("RESTAURANT_CLOSED",
          `${restaurant?.name ?? id} is currently closed. Affected items: ${affected.map(d => d.name).join(", ")}. Your basket is unchanged.`,
          409, { restaurantId: id, dishIds: affected.map(d => d.id) });
      }
      if (normalizeCity(restaurant.city) !== normalizeCity(user.city)) {
        throw new CheckoutError("DELIVERY_UNAVAILABLE", `${restaurant.name} does not deliver to ${user.city}.`, 422);
      }
      restaurants.set(id, restaurant);
    }
    const itemsSnapshot: OrderSnapshotItem[] = [];
    let maxPrepMinutes = 0;
    let subtotalPaise = 0;

    const diet = searchDiet(user.diet, cart.requestDiet);
    const allergens = [...user.allergens, ...(cart.excludeAllergens ?? [])];
    for (const row of cart.items) {
      const dish = dishMap.get(row.dishId);
      if (!dish) {
        throw new CheckoutError("DISH_NOT_FOUND", `Dish ${row.dishId} is no longer available`, 404, {
          dishId: row.dishId,
        });
      }
      if (!isDishAllowedForDiet(dish, diet)) {
        throw new CheckoutError(
          "DIET_VIOLATION",
          `${dish.name} (${dish.id}) is not compatible with diet "${diet}"`,
          422,
          { dishId: dish.id, diet },
        );
      }
      const allergenCheck = checkDishAllergens(dish, allergens);
      if (allergenCheck.blocked) {
        throw new CheckoutError(
          allergenCheck.reason === "unknown_allergens" ? "UNKNOWN_ALLERGENS" : "ALLERGEN_CONFLICT",
          allergenCheck.reason === "unknown_allergens"
            ? `${dish.name} (${dish.id}) has unknown allergen data`
            : `${dish.name} (${dish.id}) contains blocked allergen(s): ${allergenCheck.conflicts.join(", ")}`,
          422,
          { dishId: dish.id, conflicts: allergenCheck.conflicts },
        );
      }

      const lineTotalPaise = dish.pricePaise * row.quantity;
      subtotalPaise += lineTotalPaise;
      if (dish.prepMinutes > maxPrepMinutes) maxPrepMinutes = dish.prepMinutes;

      itemsSnapshot.push({
        restaurantId: dish.restaurantId,
        restaurantName: restaurants.get(dish.restaurantId)!.name,
        dishId: dish.id,
        dishName: dish.name,
        quantity: row.quantity,
        unitPricePaise: dish.pricePaise,
        lineTotalPaise,
      });
    }

    if (cart.requestBudgetPaise !== null && subtotalPaise > budgetCapPaise(cart.requestBudgetPaise, cart.budgetExclusive)) {
      throw new CheckoutError(
        "REQUEST_BUDGET_EXCEEDED",
        `Order total ₹${paiseToRupees(subtotalPaise)} exceeds your active request budget of ₹${paiseToRupees(cart.requestBudgetPaise)}`,
        422,
        {
          totalPaise: subtotalPaise,
          requestBudgetPaise: cart.requestBudgetPaise,
        },
      );
    }

    // Parallel deliveries: quote the last arrival, not a route from the first kitchen.
    const routes = [...restaurants.values()].map(restaurant => {
      const city = normalizeCity(restaurant.city);
      const origin = userLocation ?? (city ? CITY_DEFAULT_COORDS[city] : restaurant);
      const prep = Math.max(...dishes.filter(d => d.restaurantId === restaurant.id).map(d => d.prepMinutes));
      return computeEta(origin, restaurant, prep);
    });
    const eta = routes.reduce((a, b) => a.etaMinutes >= b.etaMinutes ? a : b);
    // Retain a stable representative FK for legacy order headers only.
    const restaurant = restaurants.get(itemsSnapshot[0].restaurantId)!;
    const restaurantName = [...new Map(itemsSnapshot.map(i => [i.restaurantId, i.restaurantName])).values()].join(" · ");
    return {
      restaurant,
      restaurantName,
      itemsSnapshot,
      subtotalPaise,
      totalPaise: subtotalPaise,
      maxPrepMinutes,
      eta,
    };
  }

  async previewOrder(
    user: UserProfileView,
    options: { now?: Date; userLocation?: Coordinates } = {},
  ): Promise<PreviewOrderView> {
    const now = options.now ?? new Date();
    const cart = await this.carts.getCart(user.id);
    // Pass options.now (not defaulted `new Date()`) so open/closed behavior matches search/cart consistently.
    const validated = await this.validateCartForCheckout(user, cart, options.now, options.userLocation);

    const requiresHighValueApproval = validated.totalPaise > HIGH_VALUE_THRESHOLD_PAISE;
    const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);
    const confirmationId = generateConfirmationId();

    await this.checkout.createConfirmation({
      id: confirmationId,
      userId: user.id,
      restaurantId: validated.restaurant.id,
      cartRevision: cart.revision,
      itemsSnapshot: validated.itemsSnapshot,
      subtotalPaise: validated.subtotalPaise,
      totalPaise: validated.totalPaise,
      etaMinutes: validated.eta.etaMinutes,
      distanceKm: validated.eta.distanceKm,
      travelMinutes: validated.eta.travelMinutes,
      deliveryAddress: user.address,
      requiresHighValueApproval,
      highValueApprovalStep: 0,
      expiresAt,
      consumedAt: null,
      orderId: null,
    });

    const totalRupees = paiseToRupees(validated.totalPaise);
    return {
      confirmationId,
      cartRevision: cart.revision,
      restaurantId: validated.restaurant.id,
      restaurantName: validated.restaurantName,
      city: validated.restaurant.city,
      deliveryAddress: user.address,
      items: toItemViews(validated.itemsSnapshot),
      subtotalPaise: validated.subtotalPaise,
      subtotalRupees: paiseToRupees(validated.subtotalPaise),
      totalPaise: validated.totalPaise,
      totalRupees,
      prepMinutes: validated.maxPrepMinutes,
      travelMinutes: validated.eta.travelMinutes,
      distanceKm: validated.eta.distanceKm,
      etaMinutes: validated.eta.etaMinutes,
      expiresAt: expiresAt.toISOString(),
      requiresHighValueApproval,
      highValueApprovalStep: 0,
      message: requiresHighValueApproval
        ? `Order total ₹${totalRupees} exceeds ₹2,000. Show this summary to the user. Placing requires two distinct approvals: first call place_order with this confirmationId to acknowledge the high-value warning, then confirm again and call place_order a second time with confirmHighValue: true.`
        : `Ready to place ₹${totalRupees} order from ${validated.restaurantName}. Confirm with the user and call place_order with this confirmationId before it expires.`,
    };
  }

  async placeOrder(
    user: UserProfileView,
    input: { confirmationId?: string; confirmHighValue?: boolean },
    options: { now?: Date; userLocation?: Coordinates } = {},
  ): Promise<PlaceOrderResult> {
    const confirmationId = input.confirmationId?.trim();
    if (!confirmationId) {
      throw new CheckoutError(
        "MISSING_CONFIRMATION_ID",
        "A valid confirmationId from preview_order is required to place an order.",
        400,
      );
    }

    const txOutcome = await this.checkout.withConfirmationLock<
      { ok: true; value: PlaceOrderResult } | { ok: false; error: CheckoutError }
    >(confirmationId, async (tx) => {
      const confirmation = tx.confirmation;
      if (!confirmation || confirmation.userId !== user.id) {
        return {
          ok: false,
          error: new CheckoutError(
            "CONFIRMATION_NOT_FOUND",
            "Confirmation ID was not found for your account.",
            404,
          ),
        };
      }

      const now = options.now ?? new Date();
      if (confirmation.expiresAt.getTime() <= now.getTime()) {
        return {
          ok: false,
          error: new CheckoutError(
            "CONFIRMATION_EXPIRED",
            "This confirmation ID has expired. Call preview_order to generate a fresh preview.",
            410,
            { requiresNewPreview: true, expiredAt: confirmation.expiresAt.toISOString() },
          ),
        };
      }

      // Only a still-valid confirmation may replay the original order.
      if (confirmation.consumedAt !== null && confirmation.orderId !== null) {
        const existingOrder = await tx.getOrderById(confirmation.orderId);
        if (existingOrder) {
          return { ok: true, value: { order: toOrderView(existingOrder), idempotentReplay: true } };
        }
      }

      const cart = await tx.getCart(user.id);
      if (cart.items.length === 0 || cart.revision !== confirmation.cartRevision) {
        return {
          ok: false,
          error: new CheckoutError(
            "NEW_PREVIEW_REQUIRED",
            "Your cart has changed since this preview was generated. Call preview_order again before placing.",
            409,
            {
              requiresNewPreview: true,
              previewRevision: confirmation.cartRevision,
              currentRevision: cart.revision,
            },
          ),
        };
      }

      // Re-validate availability, diet, allergens, request budget, and live prices right now.
      let validated: Awaited<ReturnType<CheckoutService["validateCartForCheckout"]>>;
      try {
        validated = await this.validateCartForCheckout(user, cart, options.now, options.userLocation);
      } catch (err) {
        if (err instanceof CheckoutError) return { ok: false, error: err };
        throw err;
      }

      const approved = new Map(confirmation.itemsSnapshot.map(item => [item.dishId, item]));
      if (validated.totalPaise !== confirmation.totalPaise ||
          validated.restaurant.id !== confirmation.restaurantId ||
          validated.itemsSnapshot.length !== approved.size ||
          validated.itemsSnapshot.some(item => {
            const line = approved.get(item.dishId);
            return !line || (line.restaurantId ?? confirmation.restaurantId) !== item.restaurantId ||
              (line.restaurantName !== undefined && line.restaurantName !== item.restaurantName) || line.quantity !== item.quantity || line.dishName !== item.dishName ||
              line.unitPricePaise !== item.unitPricePaise;
          })) {
        return {
          ok: false,
          error: new CheckoutError(
            "NEW_PREVIEW_REQUIRED",
            "Items or prices changed since your preview. Call preview_order again to review the updated cart.",
            409,
            {
              requiresNewPreview: true,
              previewTotalPaise: confirmation.totalPaise,
              currentTotalPaise: validated.totalPaise,
            },
          ),
        };
      }

      // Two-step server-side high-value approval strictly above ₹2,000.
      // Returning `{ ok: false }` (instead of throwing inside the tx) commits step 0 -> 1 cleanly.
      if (confirmation.requiresHighValueApproval) {
        if (confirmation.highValueApprovalStep === 0) {
          await tx.advanceHighValueStep(confirmation.id);
          return {
            ok: false,
            error: new CheckoutError(
              "HIGH_VALUE_CONFIRMATION_REQUIRED",
              `High-value order (₹${paiseToRupees(validated.totalPaise)} > ₹2,000). No order was placed yet. Confirm with the user a second time, then call place_order again with the same confirmationId and confirmHighValue: true.`,
              409,
              {
                orderCreated: false,
                requiresSecondApproval: true,
                highValueApprovalStep: 1,
                totalPaise: validated.totalPaise,
                totalRupees: paiseToRupees(validated.totalPaise),
                confirmationId: confirmation.id,
              },
            ),
          };
        }
        if (!input.confirmHighValue) {
          return {
            ok: false,
            error: new CheckoutError(
              "HIGH_VALUE_CONFIRMATION_REQUIRED",
              `High-value order (₹${paiseToRupees(validated.totalPaise)} > ₹2,000) still requires explicit confirmHighValue: true on the second approval call.`,
              409,
              {
                orderCreated: false,
                requiresSecondApproval: true,
                highValueApprovalStep: 1,
                totalPaise: validated.totalPaise,
                totalRupees: paiseToRupees(validated.totalPaise),
                confirmationId: confirmation.id,
              },
            ),
          };
        }
      }

      const order = await tx.createOrderConsumeAndClearCart({
        confirmationId: confirmation.id,
        consumedAt: now,
        nextCartRevision: cart.revision + 1,
        order: {
          userId: user.id,
          restaurantId: validated.restaurant.id,
          restaurantName: validated.restaurantName,
          confirmationId: confirmation.id,
          status: "PLACED",
          deliveryAddress: confirmation.deliveryAddress,
          city: validated.restaurant.city,
          subtotalPaise: validated.subtotalPaise,
          totalPaise: validated.totalPaise,
          // place_order has no coordinates; preserve the route approved at preview.
          etaMinutes: confirmation.etaMinutes,
          distanceKm: confirmation.distanceKm,
          travelMinutes: confirmation.travelMinutes,
          items: validated.itemsSnapshot,
        },
      });

      return { ok: true, value: { order: toOrderView(order), idempotentReplay: false } };
    });

    if (!txOutcome.ok) {
      throw txOutcome.error;
    }
    return txOutcome.value;
  }

  async listOrders(user: UserProfileView): Promise<OrderView[]> {
    const orders = await this.checkout.listOrdersByUser(user.id);
    return orders.map(toOrderView);
  }

  async getOrder(user: UserProfileView, orderId: string): Promise<OrderView | null> {
    const order = await this.checkout.getOrderByIdForUser(orderId, user.id);
    return order ? toOrderView(order) : null;
  }

  /**
   * Restart-safe order tracking scoped strictly to the authenticated owner.
   * Returns identical `ORDER_NOT_FOUND` (404) for missing orders and other users' orders.
   */
  async trackOrder(
    user: UserProfileView,
    orderId: string,
    options: { now?: Date } = {},
  ): Promise<OrderTrackingView> {
    const now = options.now ?? new Date();
    const txOutcome = await this.checkout.withOrderLockForUser<
      { ok: true; value: OrderTrackingView } | { ok: false; error: CheckoutError }
    >(orderId, user.id, async (tx) => {
      if (!tx.order) {
        return {
          ok: false,
          error: new CheckoutError("ORDER_NOT_FOUND", "Order not found.", 404),
        };
      }

      const lifecycle = computeOrderLifecycle(tx.order.createdAt, now, tx.order.cancelledAt);
      const saved =
        tx.order.cancelledAt === null &&
        (tx.order.status !== lifecycle.status ||
          (lifecycle.deliveredAt !== null && tx.order.deliveredAt === null))
          ? await tx.syncProgress({
              status: lifecycle.status,
              events: lifecycle.events,
              deliveredAt: lifecycle.deliveredAt,
              updatedAt: now,
            })
          : tx.order;

      return {
        ok: true,
        value: {
          orderId: saved.id,
          restaurantId: saved.restaurantId,
          restaurantName: saved.restaurantName,
          items: toItemViews(saved.items),
          status: lifecycle.status,
          canCancel: lifecycle.canCancel,
          placedAt: saved.createdAt.toISOString(),
          updatedAt: saved.updatedAt.toISOString(),
          deliveredAt: lifecycle.deliveredAt ? lifecycle.deliveredAt.toISOString() : null,
          cancelledAt: lifecycle.cancelledAt ? lifecycle.cancelledAt.toISOString() : null,
          nextStatus: lifecycle.nextStatus,
          nextTransitionAt: lifecycle.nextTransitionAt ? lifecycle.nextTransitionAt.toISOString() : null,
          etaMinutes: saved.etaMinutes,
          totalRupees: paiseToRupees(saved.totalPaise),
          timeline: lifecycle.events.map((ev) => ({
            status: ev.status,
            occurredAt: ev.occurredAt.toISOString(),
          })),
        },
      };
    });

    if (!txOutcome.ok) throw txOutcome.error;
    return txOutcome.value;
  }

  /**
   * Cancels an order owned by the authenticated user if it is still in
   * `PLACED` or `ACCEPTED` (before kitchen preparation begins).
   * Always evaluates elapsed time first so a late cancel cannot slip through
   * even if `trackOrder` was never called.
   */
  async cancelOrder(
    user: UserProfileView,
    orderId: string,
    options: { now?: Date } = {},
  ): Promise<CancelOrderResult> {
    const now = options.now ?? new Date();
    const txOutcome = await this.checkout.withOrderLockForUser<
      { ok: true; value: CancelOrderResult } | { ok: false; error: CheckoutError }
    >(orderId, user.id, async (tx) => {
      if (!tx.order) {
        return {
          ok: false,
          error: new CheckoutError("ORDER_NOT_FOUND", "Order not found.", 404),
        };
      }

      if (tx.order.cancelledAt !== null || tx.order.status === "CANCELLED") {
        const lifecycle = computeOrderLifecycle(
          tx.order.createdAt,
          now,
          tx.order.cancelledAt ?? tx.order.updatedAt,
        );
        return {
          ok: true,
          value: {
            alreadyCancelled: true,
            order: {
              orderId: tx.order.id,
              restaurantId: tx.order.restaurantId,
              restaurantName: tx.order.restaurantName,
              items: toItemViews(tx.order.items),
              status: "CANCELLED",
              canCancel: false,
              placedAt: tx.order.createdAt.toISOString(),
              updatedAt: tx.order.updatedAt.toISOString(),
              deliveredAt: null,
              cancelledAt: lifecycle.cancelledAt ? lifecycle.cancelledAt.toISOString() : null,
              nextStatus: null,
              nextTransitionAt: null,
              etaMinutes: tx.order.etaMinutes,
              totalRupees: paiseToRupees(tx.order.totalPaise),
              timeline: lifecycle.events.map((ev) => ({
                status: ev.status,
                occurredAt: ev.occurredAt.toISOString(),
              })),
            },
          },
        };
      }

      // Advance status from persisted createdAt BEFORE checking cancellation eligibility.
      const currentLifecycle = computeOrderLifecycle(tx.order.createdAt, now, null);
      if (!currentLifecycle.canCancel) {
        await tx.syncProgress({
          status: currentLifecycle.status,
          events: currentLifecycle.events,
          deliveredAt: currentLifecycle.deliveredAt,
          updatedAt: now,
        });
        return {
          ok: false,
          error: new CheckoutError(
            "CANCELLATION_NOT_ALLOWED",
            `Order ${tx.order.id} is already ${currentLifecycle.status} and can no longer be cancelled. Cancellation is allowed only in: ${CANCELLABLE_ORDER_STATUSES.join(", ")}.`,
            409,
            {
              orderId: tx.order.id,
              currentStatus: currentLifecycle.status,
              allowedStatuses: [...CANCELLABLE_ORDER_STATUSES],
            },
          ),
        };
      }

      const cancelledLifecycle = computeOrderLifecycle(tx.order.createdAt, now, now);
      const saved = await tx.markCancelled({
        cancelledAt: now,
        events: cancelledLifecycle.events,
      });

      return {
        ok: true,
        value: {
          alreadyCancelled: false,
          order: {
            orderId: saved.id,
            restaurantId: saved.restaurantId,
            restaurantName: saved.restaurantName,
            items: toItemViews(saved.items),
            status: "CANCELLED",
            canCancel: false,
            placedAt: saved.createdAt.toISOString(),
            updatedAt: saved.updatedAt.toISOString(),
            deliveredAt: null,
            cancelledAt: now.toISOString(),
            nextStatus: null,
            nextTransitionAt: null,
            etaMinutes: saved.etaMinutes,
            totalRupees: paiseToRupees(saved.totalPaise),
            timeline: cancelledLifecycle.events.map((ev) => ({
              status: ev.status,
              occurredAt: ev.occurredAt.toISOString(),
            })),
          },
        },
      };
    });

    if (!txOutcome.ok) throw txOutcome.error;
    return txOutcome.value;
  }
}
