import { DuplicateIdempotencyKeyError } from "../shared/errors.js";
import type { NotificationRecord } from "../shared/types.js";
import type { DeliveryUpdate, NotificationRepository } from "../core/ports.js";

export class InMemoryNotificationRepository implements NotificationRepository {
  private readonly notifications = new Map<string, NotificationRecord>();
  private readonly idempotencyKeys = new Map<string, string>();

  async initialize(): Promise<void> {}

  async checkHealth(): Promise<void> {}

  async close(): Promise<void> {}

  async create(notification: NotificationRecord): Promise<void> {
    if (this.idempotencyKeys.has(notification.idempotencyKey)) {
      throw new DuplicateIdempotencyKeyError();
    }
    this.notifications.set(notification.id, structuredClone(notification));
    this.idempotencyKeys.set(notification.idempotencyKey, notification.id);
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

  async updateDelivery(
    notificationId: string,
    deliveryId: string,
    update: DeliveryUpdate,
  ): Promise<NotificationRecord | undefined> {
    const notification = this.notifications.get(notificationId);
    const delivery = notification?.deliveries.find((item) => item.id === deliveryId);
    if (!notification || !delivery) return undefined;
    Object.assign(delivery, update);
    return structuredClone(notification);
  }

  async updateNotification(id: string, update: Pick<NotificationRecord, "status">): Promise<void> {
    const notification = this.notifications.get(id);
    if (notification) Object.assign(notification, update);
  }
}
