import { InvalidStatusTransitionError } from "../shared/errors.js";
import type { DeliveryStatus, NotificationStatus } from "../shared/types.js";

const deliveryTransitions: Record<DeliveryStatus, readonly DeliveryStatus[]> = {
  QUEUED: ["SENDING"],
  SENDING: ["SENT", "RETRYING", "DEAD"],
  SENT: [],
  RETRYING: ["SENDING"],
  DEAD: [],
};

const notificationTransitions: Record<NotificationStatus, readonly NotificationStatus[]> = {
  PENDING: ["PROCESSING", "SENT", "PARTIAL_FAILED", "FAILED"],
  PROCESSING: ["SENT", "PARTIAL_FAILED", "FAILED"],
  SENT: [],
  PARTIAL_FAILED: [],
  FAILED: [],
};

export function assertDeliveryTransition(from: DeliveryStatus, to: DeliveryStatus): void {
  if (from !== to && !deliveryTransitions[from].includes(to)) {
    throw new InvalidStatusTransitionError("delivery", from, to);
  }
}

export function assertNotificationTransition(
  from: NotificationStatus,
  to: NotificationStatus,
): void {
  if (from !== to && !notificationTransitions[from].includes(to)) {
    throw new InvalidStatusTransitionError("notification", from, to);
  }
}
