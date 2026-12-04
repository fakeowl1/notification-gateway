import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { ChannelAdapter } from "./core/ports.js";
import type { Channel } from "./shared/types.js";
import { currentBusinessProcessId } from "./shared/business-process-context.js";
import { buildApp } from "./app.js";
import { BullMqNotificationQueue } from "./queue/bullmq-notification-queue.js";
import { PostgresNotificationRepository } from "./repositories/postgres-notification-repository.js";

const connectionString =
  process.env.DATABASE_URL ??
  "postgresql://notification_gateway:notification_gateway@localhost:55432/notification_gateway";
const valkeyUrl = process.env.VALKEY_URL ?? "redis://localhost:56379";
const serviceBearerToken = process.env.SERVICE_BEARER_TOKEN ?? "integration-test-token";

describe("PostgreSQL and BullMQ integration", () => {
  it("completes the multi-channel happy path through persistence and the queue", async () => {
    const processedBusinessProcessIds: Array<string | undefined> = [];
    const emailSend = vi.fn<ChannelAdapter["send"]>(async () => {
      processedBusinessProcessIds.push(currentBusinessProcessId());
      return { providerMessageId: "provider-message-1" };
    });
    const telegramSend = vi.fn<ChannelAdapter["send"]>(async () => {
      processedBusinessProcessIds.push(currentBusinessProcessId());
      return { providerMessageId: "provider-message-2" };
    });
    const integration = await createIntegrationContext({
      email: { send: emailSend },
      telegram: { send: telegramSend },
    });
    const { app, repository } = integration;

    try {
      const idempotencyKey = randomUUID();
      const payload = {
        channels: ["email", "telegram"],
        recipients: {
          email: "integration@example.com",
          telegram_chat_id: "integration-chat",
        },
        subject: "Integration",
        body: "PostgreSQL and Valkey integration",
        priority: "normal",
      };
      const accepted = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: `Bearer ${serviceBearerToken}`,
          "idempotency-key": idempotencyKey,
        },
        payload,
      });

      expect(accepted.statusCode).toBe(202);
      expect(accepted.json().status).toBe("PENDING");
      const id = accepted.json().id as string;
      const businessProcessId = accepted.headers["x-business-process-id"];
      expect(businessProcessId).toBeTruthy();

      const duplicate = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: `Bearer ${serviceBearerToken}`,
          "idempotency-key": idempotencyKey,
        },
        payload,
      });
      expect(duplicate.statusCode).toBe(202);
      expect(duplicate.json().id).toBe(id);

      const status = await waitForStatus(app, id, (current) => current.status === "SENT");
      expect(status.deliveries).toEqual([
        expect.objectContaining({
          channel: "email",
          status: "SENT",
          attemptCount: 1,
          providerMessageId: "provider-message-1",
        }),
        expect.objectContaining({
          channel: "telegram",
          status: "SENT",
          attemptCount: 1,
          providerMessageId: "provider-message-2",
        }),
      ]);
      expect(emailSend).toHaveBeenCalledOnce();
      expect(telegramSend).toHaveBeenCalledOnce();
      expect(processedBusinessProcessIds).toEqual([businessProcessId, businessProcessId]);

      const persisted = await repository.findById(id);
      expect(persisted?.status).toBe("SENT");
      const delivery = persisted?.deliveries[0];
      if (!delivery) throw new Error("Persisted notification has no delivery");
      await expect(repository.updateNotification(id, { status: "PROCESSING" })).rejects.toThrow(
        "Invalid notification status transition: SENT -> PROCESSING",
      );
      await expect(
        repository.updateDelivery(id, delivery.id, { status: "RETRYING" }),
      ).rejects.toThrow("Invalid delivery status transition: SENT -> RETRYING");

      const afterRejectedTransitions = await repository.findById(id);
      expect(afterRejectedTransitions?.status).toBe("SENT");
      expect(afterRejectedTransitions?.deliveries[0]?.status).toBe("SENT");
    } finally {
      await integration.close();
    }
  });

  it("persists a failed delivery and processes its queued retry", async () => {
    let attempts = 0;
    const send = vi.fn<ChannelAdapter["send"]>(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary provider failure");
      return { providerMessageId: "provider-message-after-retry" };
    });
    const integration = await createIntegrationContext({ email: { send } });
    const { app } = integration;

    try {
      const accepted = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: `Bearer ${serviceBearerToken}`,
          "idempotency-key": randomUUID(),
        },
        payload: {
          channels: ["email"],
          recipients: { email: "retry@example.com" },
          subject: "Retry integration",
          body: "Retry this delivery",
          priority: "normal",
        },
      });
      expect(accepted.statusCode).toBe(202);
      const id = accepted.json().id as string;

      const retrying = await waitForStatus(
        app,
        id,
        (current) => current.deliveries[0]?.status === "RETRYING",
      );
      expect(retrying.deliveries[0]).toMatchObject({
        status: "RETRYING",
        attemptCount: 1,
        lastError: "Delivery attempt failed",
      });

      const sent = await waitForStatus(app, id, (current) => current.status === "SENT");
      expect(sent.deliveries[0]).toMatchObject({
        status: "SENT",
        attemptCount: 2,
        lastError: null,
        providerMessageId: "provider-message-after-retry",
      });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      await integration.close();
    }
  });
});

async function createIntegrationContext(adapters: Partial<Record<Channel, ChannelAdapter>>) {
  const schema = `notification_test_${randomUUID().replaceAll("-", "")}`;
  const adminPool = new Pool({ connectionString });
  await adminPool.query(`CREATE SCHEMA "${schema}"`);

  const schemaConnection = new URL(connectionString);
  schemaConnection.searchParams.set("options", `-c search_path=${schema}`);
  const isolatedConnectionString = schemaConnection.toString();
  const repository = new PostgresNotificationRepository(isolatedConnectionString);
  const app = buildApp({
    config: {
      port: 3000,
      gitSha: "integration-test",
      serviceBearerToken,
      postgresUrl: isolatedConnectionString,
      valkeyUrl,
    },
    repository,
    queue: new BullMqNotificationQueue(valkeyUrl),
    adapters,
  });

  return {
    app,
    repository,
    async close() {
      try {
        await app.close();
      } finally {
        try {
          await adminPool.query(`DROP SCHEMA "${schema}" CASCADE`);
        } finally {
          await adminPool.end();
        }
      }
    },
  };
}

interface NotificationStatus {
  status: string;
  deliveries: Array<{
    status: string;
    attemptCount: number;
    lastError: string | null;
    providerMessageId: string | null;
    channel: string;
  }>;
}

async function waitForStatus(
  app: ReturnType<typeof buildApp>,
  id: string,
  predicate: (status: NotificationStatus) => boolean,
): Promise<NotificationStatus> {
  const deadline = Date.now() + 10_000;
  let latestStatus: NotificationStatus | undefined;

  while (Date.now() < deadline) {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/notifications/${id}`,
      headers: { authorization: `Bearer ${serviceBearerToken}` },
    });
    expect(response.statusCode).toBe(200);
    latestStatus = response.json() as NotificationStatus;
    if (predicate(latestStatus)) return latestStatus;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error(
    `Notification ${id} did not reach the expected status: ${JSON.stringify(latestStatus)}`,
  );
}
