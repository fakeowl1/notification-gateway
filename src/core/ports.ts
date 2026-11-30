import type {
  Channel,
  DeliveryRecord,
  NotificationPayload,
  NotificationRecord,
} from "../shared/types.js";

export interface NotificationRepository {
  initialize(): Promise<void>;
  checkHealth(): Promise<void>;
  close(): Promise<void>;
  create(notification: NotificationRecord): Promise<void>;
  delete(id: string): Promise<void>;
  findById(id: string): Promise<NotificationRecord | undefined>;
  findByIdempotencyKey(key: string): Promise<NotificationRecord | undefined>;
  updateDelivery(
    notificationId: string,
    deliveryId: string,
    update: DeliveryUpdate,
  ): Promise<NotificationRecord | undefined>;
  updateNotification(id: string, update: Pick<NotificationRecord, "status">): Promise<void>;
}

export type DeliveryUpdate = Partial<
  Pick<
    DeliveryRecord,
    "status" | "attemptCount" | "nextAttemptAt" | "lastError" | "providerMessageId"
  >
>;

export interface DeliveryJob {
  notificationId: string;
  deliveryId: string;
  businessProcessId: string;
}

export interface NotificationQueue {
  enqueue(job: DeliveryJob, delayMs?: number): Promise<void>;
}

export interface ChannelAdapter {
  send(payload: NotificationPayload, channel: Channel): Promise<{ providerMessageId: string }>;
}
