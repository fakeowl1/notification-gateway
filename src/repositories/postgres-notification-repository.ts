import { Pool, type QueryResultRow } from "pg";
import { DuplicateIdempotencyKeyError } from "../shared/errors.js";
import type {
  NotificationPayload,
  NotificationRecord,
  NotificationStatus,
  DeliveryStatus,
  Channel,
} from "../shared/types.js";
import type { DeliveryUpdate, NotificationRepository } from "../core/ports.js";

const schema = `
  CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    payload_hash CHAR(64) NOT NULL,
    business_process_id UUID NOT NULL,
    payload JSONB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'PARTIAL_FAILED', 'FAILED')),
    created_at TIMESTAMPTZ NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deliveries (
    id UUID PRIMARY KEY,
    notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
    channel TEXT NOT NULL CHECK (channel IN ('email', 'telegram', 'discord')),
    status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SENDING', 'SENT', 'RETRYING', 'DEAD')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at TIMESTAMPTZ,
    last_error TEXT,
    provider_message_id TEXT,
    UNIQUE (notification_id, channel)
  );

  CREATE INDEX IF NOT EXISTS deliveries_notification_id_idx
    ON deliveries(notification_id);
`;

interface NotificationRow extends QueryResultRow {
  id: string;
  idempotency_key: string;
  payload_hash: string;
  business_process_id: string;
  payload: NotificationPayload;
  status: NotificationStatus;
  created_at: Date | string;
}

interface DeliveryRow extends QueryResultRow {
  id: string;
  notification_id: string;
  channel: Channel;
  status: DeliveryStatus;
  attempt_count: number;
  next_attempt_at: Date | string | null;
  last_error: string | null;
  provider_message_id: string | null;
}

const deliveryColumns: Record<keyof DeliveryUpdate, string> = {
  status: "status",
  attemptCount: "attempt_count",
  nextAttemptAt: "next_attempt_at",
  lastError: "last_error",
  providerMessageId: "provider_message_id",
};

export class PostgresNotificationRepository implements NotificationRepository {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async initialize(): Promise<void> {
    await this.pool.query(schema);
  }

  async checkHealth(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async create(notification: NotificationRecord): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO notifications
          (id, idempotency_key, payload_hash, business_process_id, payload, status, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
        [
          notification.id,
          notification.idempotencyKey,
          notification.payloadHash,
          notification.businessProcessId,
          JSON.stringify(notification.payload),
          notification.status,
          notification.createdAt,
        ],
      );
      for (const delivery of notification.deliveries) {
        await client.query(
          `INSERT INTO deliveries
            (id, notification_id, channel, status, attempt_count, next_attempt_at, last_error, provider_message_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            delivery.id,
            delivery.notificationId,
            delivery.channel,
            delivery.status,
            delivery.attemptCount,
            delivery.nextAttemptAt,
            delivery.lastError,
            delivery.providerMessageId,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "Notification transaction failed and rollback could not complete",
        );
      }
      if (isIdempotencyViolation(error)) {
        throw new DuplicateIdempotencyKeyError();
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async delete(id: string): Promise<void> {
    await this.pool.query("DELETE FROM notifications WHERE id = $1", [id]);
  }

  async findById(id: string): Promise<NotificationRecord | undefined> {
    const result = await this.pool.query<NotificationRow>(
      `SELECT id, idempotency_key, payload_hash, business_process_id, payload, status, created_at
       FROM notifications WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? this.loadNotification(row) : undefined;
  }

  async findByIdempotencyKey(key: string): Promise<NotificationRecord | undefined> {
    const result = await this.pool.query<{ id: string }>(
      "SELECT id FROM notifications WHERE idempotency_key = $1",
      [key],
    );
    const id = result.rows[0]?.id;
    return id ? this.findById(id) : undefined;
  }

  async updateDelivery(
    notificationId: string,
    deliveryId: string,
    update: DeliveryUpdate,
  ): Promise<NotificationRecord | undefined> {
    const entries = Object.entries(update).filter(
      ([key, value]) => key in deliveryColumns && value !== undefined,
    ) as [keyof DeliveryUpdate, NonNullable<DeliveryUpdate[keyof DeliveryUpdate]>][];
    if (entries.length > 0) {
      const assignments = entries.map(([key], index) => `${deliveryColumns[key]} = $${index + 3}`);
      await this.pool.query(
        `UPDATE deliveries SET ${assignments.join(", ")}
         WHERE notification_id = $1 AND id = $2`,
        [notificationId, deliveryId, ...entries.map(([, value]) => value)],
      );
    }
    return this.findById(notificationId);
  }

  async updateNotification(id: string, update: Pick<NotificationRecord, "status">): Promise<void> {
    await this.pool.query("UPDATE notifications SET status = $2 WHERE id = $1", [
      id,
      update.status,
    ]);
  }

  private async loadNotification(row: NotificationRow): Promise<NotificationRecord> {
    const deliveries = await this.pool.query<DeliveryRow>(
      `SELECT id, notification_id, channel, status, attempt_count,
              next_attempt_at, last_error, provider_message_id
       FROM deliveries
       WHERE notification_id = $1
       ORDER BY array_position($2::text[], channel)`,
      [row.id, row.payload.channels],
    );
    return {
      id: row.id,
      idempotencyKey: row.idempotency_key,
      payloadHash: row.payload_hash,
      businessProcessId: row.business_process_id,
      payload: row.payload,
      status: row.status,
      createdAt: asIsoString(row.created_at),
      deliveries: deliveries.rows.map((delivery) => ({
        id: delivery.id,
        notificationId: delivery.notification_id,
        channel: delivery.channel,
        status: delivery.status,
        attemptCount: delivery.attempt_count,
        nextAttemptAt: delivery.next_attempt_at ? asIsoString(delivery.next_attempt_at) : null,
        lastError: delivery.last_error,
        providerMessageId: delivery.provider_message_id,
      })),
    };
  }
}

function isIdempotencyViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === "notifications_idempotency_key_key"
  );
}

function asIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
