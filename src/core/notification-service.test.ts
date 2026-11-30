import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NotificationService } from "./notification-service.js";
import type { ChannelAdapter, NotificationQueue } from "./ports.js";
import { InMemoryNotificationRepository } from "../repositories/in-memory-notification-repository.js";
import type { Channel, NotificationPayload } from "../shared/types.js";

describe("NotificationService", () => {
  it("retries a failed delivery five times and then marks it DEAD", async () => {
    const queue: NotificationQueue = { enqueue: async () => {} };
    const failingAdapter: ChannelAdapter = {
      send: async (_payload: NotificationPayload, _channel: Channel) => {
        throw new Error("provider credentials must not be persisted");
      },
    };
    const service = new NotificationService(new InMemoryNotificationRepository(), queue, {
      email: failingAdapter,
      telegram: failingAdapter,
      discord: failingAdapter,
    });
    const payload: NotificationPayload = {
      channels: ["email"],
      recipients: { email: "user@example.com" },
      subject: "Deployment",
      body: "Deployment finished",
      priority: "normal",
    };
    const { notification } = await service.submit(randomUUID(), payload, randomUUID());
    const job = {
      notificationId: notification.id,
      deliveryId: notification.deliveries[0]!.id,
      businessProcessId: notification.businessProcessId,
    };

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await service.processDelivery(job);
    }

    const completed = await service.get(notification.id);
    expect(completed?.status).toBe("FAILED");
    expect(completed?.deliveries[0]?.status).toBe("DEAD");
    expect(completed?.deliveries[0]?.attemptCount).toBe(5);
    expect(completed?.deliveries[0]?.lastError).toBe("Delivery attempt failed");
    expect(completed?.deliveries[0]?.lastError).not.toContain("credentials");
  });
});
