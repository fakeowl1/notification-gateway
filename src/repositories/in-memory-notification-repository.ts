import { DuplicateIdempotencyKeyError } from "../shared/errors.js";
import type { NotificationRecord } from "../shared/types.js";
import type { DeliveryJob, DeliveryUpdate, NotificationRepository } from "../core/ports.js";
import { assertDeliveryTransition, assertNotificationTransition } from "./status-transitions.js";
import { createComponentLogger, type AppLogger } from "../shared/logger.js";

export class InMemoryNotificationRepository implements NotificationRepository {
  private readonly notifications = new Map<string, NotificationRecord>();
  private readonly idempotencyKeys = new Map<string, string>();

  constructor(private readonly logger: AppLogger = createComponentLogger()) {}

  async initialize(): Promise<void> {}

  async checkHealth(): Promise<void> {}

  async close(): Promise<void> {}

  async create(notification: NotificationRecord): Promise<void> {
    if (this.idempotencyKeys.has(notification.idempotencyKey)) {
      throw new DuplicateIdempotencyKeyError();
    }
    this.notifications.set(notification.id, structuredClone(notification));
    this.idempotencyKeys.set(notification.idempotencyKey, notification.id);
    this.logger.info(
      {
        operation: "createNotification",
        notificationId: notification.id,
        businessProcessId: notification.businessProcessId,
        deliveryCount: notification.deliveries.length,
        result: "persisted",
      },
      "Notification database operation completed",
    );
  }

  async delete(id: string): Promise<void> {
    const notification = this.notifications.get(id);
    if (!notification) return;
    this.notifications.delete(id);
    this.idempotencyKeys.delete(notification.idempotencyKey);
  }

  async findById(id: string): Promise<NotificationRecord | undefined> {
    const notification = this.notifications.get(id);
    return notification ? structuredClone(notification) : undefined;
  }

  async findByIdempotencyKey(key: string): Promise<NotificationRecord | undefined> {
    const id = this.idempotencyKeys.get(key);
    return id ? this.findById(id) : undefined;
  }

  async findPendingDeliveries(): Promise<DeliveryJob[]> {
    return [...this.notifications.values()].flatMap((notification) =>
      notification.deliveries
        .filter((delivery) => delivery.status === "QUEUED" || delivery.status === "RETRYING")
        .map((delivery) => ({
          notificationId: notification.id,
          deliveryId: delivery.id,
          businessProcessId: notification.businessProcessId,
          attemptCount: delivery.attemptCount,
          nextAttemptAt: delivery.nextAttemptAt,
        })),
    );
  }

  async claimDelivery(
    notificationId: string,
    deliveryId: string,
    attemptCount: number,
  ): Promise<boolean> {
    const delivery = this.notifications
      .get(notificationId)
      ?.deliveries.find((item) => item.id === deliveryId);
    if (
      !delivery ||
      delivery.attemptCount !== attemptCount ||
      delivery.status === "SENT" ||
      delivery.status === "DEAD" ||
      delivery.status === "SENDING"
    ) {
      return false;
    }
    delivery.status = "SENDING";
    delivery.attemptCount += 1;
    delivery.nextAttemptAt = null;
    return true;
  }

  async reconcileCompletedNotifications(): Promise<void> {
    for (const notification of this.notifications.values()) {
      if (
        !notification.deliveries.length ||
        !notification.deliveries.every((delivery) => ["SENT", "DEAD"].includes(delivery.status))
      ) {
        continue;
      }
      const sentCount = notification.deliveries.filter(
        (delivery) => delivery.status === "SENT",
      ).length;
      const status =
        sentCount === notification.deliveries.length
          ? "SENT"
          : sentCount === 0
            ? "FAILED"
            : "PARTIAL_FAILED";
      assertNotificationTransition(notification.status, status);
      notification.status = status;
    }
  }

  async markDeliveryDead(
    notificationId: string,
    deliveryId: string,
    attemptCount: number,
    lastError: string,
  ): Promise<void> {
    const delivery = this.notifications
      .get(notificationId)
      ?.deliveries.find((item) => item.id === deliveryId);
    if (!delivery || delivery.status !== "SENDING" || delivery.attemptCount !== attemptCount) {
      return;
    }
    delivery.status = "DEAD";
    delivery.lastError = lastError;
    delivery.nextAttemptAt = null;
  }

  async updateDelivery(
    notificationId: string,
    deliveryId: string,
    update: DeliveryUpdate,
  ): Promise<NotificationRecord | undefined> {
    const notification = this.notifications.get(notificationId);
    const delivery = notification?.deliveries.find((item) => item.id === deliveryId);
    if (!notification || !delivery) return undefined;
    if (update.status !== undefined) assertDeliveryTransition(delivery.status, update.status);
    Object.assign(delivery, update);
    return structuredClone(notification);
  }

  async updateNotification(id: string, update: Pick<NotificationRecord, "status">): Promise<void> {
    const notification = this.notifications.get(id);
    if (notification) {
      assertNotificationTransition(notification.status, update.status);
      Object.assign(notification, update);
    }
  }
}
