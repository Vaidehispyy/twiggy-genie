import {
  CANCELLABLE_ORDER_STATUSES,
  ORDER_STAGE_SCHEDULE,
  type OrderStatus,
} from "../domain/constants.js";

export interface OrderTimelineEvent {
  status: OrderStatus;
  occurredAt: Date;
}

export interface ComputedOrderLifecycle {
  status: OrderStatus;
  events: OrderTimelineEvent[];
  canCancel: boolean;
  nextStatus: OrderStatus | null;
  nextTransitionAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
}

export function isOrderCancellable(status: OrderStatus): boolean {
  return CANCELLABLE_ORDER_STATUSES.includes(status);
}

/**
 * Computes the restart-safe lifecycle state strictly from persisted timestamps:
 * - If `cancelledAt` is present, the order stays CANCELLED forever.
 * - Otherwise, the active stage is derived from elapsed time since `createdAt`.
 */
export function computeOrderLifecycle(
  createdAt: Date,
  now: Date,
  cancelledAt: Date | null,
): ComputedOrderLifecycle {
  if (cancelledAt !== null) {
    const events: OrderTimelineEvent[] = [];
    for (const stage of ORDER_STAGE_SCHEDULE) {
      const at = new Date(createdAt.getTime() + stage.offsetSeconds * 1000);
      if (at.getTime() <= cancelledAt.getTime() && stage.status !== "DELIVERED") {
        events.push({ status: stage.status, occurredAt: at });
      }
    }
    events.push({ status: "CANCELLED", occurredAt: cancelledAt });
    return {
      status: "CANCELLED",
      events,
      canCancel: false,
      nextStatus: null,
      nextTransitionAt: null,
      deliveredAt: null,
      cancelledAt,
    };
  }

  const events: OrderTimelineEvent[] = [];
  let status: OrderStatus = "PLACED";
  let nextStatus: OrderStatus | null = null;
  let nextTransitionAt: Date | null = null;
  let deliveredAt: Date | null = null;

  for (const stage of ORDER_STAGE_SCHEDULE) {
    const at = new Date(createdAt.getTime() + stage.offsetSeconds * 1000);
    if (at.getTime() <= now.getTime()) {
      status = stage.status;
      events.push({ status: stage.status, occurredAt: at });
      if (stage.status === "DELIVERED") {
        deliveredAt = at;
      }
    } else if (nextStatus === null) {
      nextStatus = stage.status;
      nextTransitionAt = at;
    }
  }

  return {
    status,
    events,
    canCancel: isOrderCancellable(status),
    nextStatus,
    nextTransitionAt,
    deliveredAt,
    cancelledAt: null,
  };
}
