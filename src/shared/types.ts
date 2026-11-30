export type Channel = "email" | "telegram" | "discord";
export type Priority = "normal" | "high";
export type NotificationStatus = "PENDING" | "PROCESSING" | "SENT" | "PARTIAL_FAILED" | "FAILED";
export type DeliveryStatus = "QUEUED" | "SENDING" | "SENT" | "RETRYING" | "DEAD";

export interface NotificationPayload {
  channels: Channel[];
  recipients: Record<string, string>;
  subject?: string;
  body: string;
  priority: Priority;
}

export interface DeliveryRecord {
  id: string;
  notificationId: string;
  channel: Channel;
  status: DeliveryStatus;
  attemptCount: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  providerMessageId: string | null;
}

export interface NotificationRecord {
  id: string;
  idempotencyKey: string;
  payloadHash: string;
  businessProcessId: string;
  payload: NotificationPayload;
  status: NotificationStatus;
  createdAt: string;
  deliveries: DeliveryRecord[];
}
