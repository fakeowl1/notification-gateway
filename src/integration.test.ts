import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryNotificationQueue } from "./queue/in-memory-queue.js";
import { PostgresNotificationRepository } from "./repositories/postgres-notification-repository.js";

const connectionString =
  process.env.DATABASE_URL ??
  "postgresql://notification_gateway:notification_gateway@localhost:55432/notification_gateway";

describe("PostgreSQL notification integration", () => {
  it("persists, deduplicates, and reads notification status through the HTTP API", async () => {
    const repository = new PostgresNotificationRepository(connectionString);
    const app = buildApp({
      config: {
        port: 3000,
        gitSha: "integration-test",
        serviceBearerToken: "integration-test-token",
        postgresUrl: connectionString,
        valkeyUrl: "redis://localhost:56379",
      },
      repository,
      queue: new InMemoryNotificationQueue(),
    });

    try {
      const idempotencyKey = randomUUID();
      const payload = {
        channels: ["email", "discord"],
        recipients: {
          email: "integration@example.com",
          discord_webhook_url: "https://discord.example/webhook/secret",
        },
        subject: "Integration",
        body: "PostgreSQL integration",
        priority: "normal",
      };

      const accepted = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: "Bearer integration-test-token",
          "idempotency-key": idempotencyKey,
        },
        payload,
      });
      expect(accepted.statusCode).toBe(202);
      const id = accepted.json().id as string;

      const duplicate = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: "Bearer integration-test-token",
          "idempotency-key": idempotencyKey,
        },
        payload,
      });
      expect(duplicate.statusCode).toBe(202);
      expect(duplicate.json().id).toBe(id);

      const status = await app.inject({
        method: "GET",
        url: `/api/v1/notifications/${id}`,
        headers: { authorization: "Bearer integration-test-token" },
      });
      expect(status.statusCode).toBe(200);
      expect(status.json().deliveries).toHaveLength(2);
      expect(status.body).not.toContain("discord.example");
    } finally {
      await app.close();
    }
  });
});
