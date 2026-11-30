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
  findPendingDeliveries(): Promise<DeliveryJob[]>;
  claimDelivery(notificationId: string, deliveryId: string, attemptCount: number): Promise<boolean>;
  reconcileCompletedNotifications(): Promise<void>;
  markDeliveryDead(
    notificationId: string,
    deliveryId: string,
    attemptCount: number,
    lastError: string,
  ): Promise<void>;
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
  attemptCount: number;
  nextAttemptAt: string | null;
}

export interface NotificationQueue {
  initialize(): Promise<void>;
  setProcessor(processor: (job: DeliveryJob) => Promise<void>): void;
  close(): Promise<void>;
  enqueue(job: DeliveryJob, delayMs?: number): Promise<void>;
}

export interface ChannelAdapter {
  send(payload: NotificationPayload, channel: Channel): Promise<{ providerMessageId: string }>;
}
