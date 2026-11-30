import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NotificationService } from "./notification-service.js";
import type { ChannelAdapter, DeliveryJob, NotificationQueue } from "./ports.js";
import { InMemoryNotificationRepository } from "../repositories/in-memory-notification-repository.js";
import type { Channel, NotificationPayload } from "../shared/types.js";

describe("NotificationService", () => {
  it("retries a failed delivery five times and then marks it DEAD", async () => {
    const jobs: DeliveryJob[] = [];
    const retryDelays: number[] = [];
    const queue: NotificationQueue = {
      initialize: async () => {},
      setProcessor: () => {},
      close: async () => {},
      enqueue: async (job, delayMs) => {
        jobs.push(job);
        if (job.attemptCount > 0) retryDelays.push(delayMs ?? 0);
      },
    };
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

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const job = jobs.shift();
      expect(job).toBeDefined();
      if (!job) throw new Error("Expected retry job to be queued");
      await service.processDelivery(job);
      if (attempt === 0) await service.processDelivery(job);
    }

    const completed = await service.get(notification.id);
    expect(completed?.status).toBe("FAILED");
    expect(completed?.deliveries[0]?.status).toBe("DEAD");
    expect(completed?.deliveries[0]?.attemptCount).toBe(5);
    expect(completed?.deliveries[0]?.lastError).toBe("Delivery attempt failed");
    expect(completed?.deliveries[0]?.lastError).not.toContain("credentials");
    expect(retryDelays).toHaveLength(4);
    expect(retryDelays[0]).toBe(1_000);
    expect(retryDelays[1]).toBeGreaterThanOrEqual(1_000);
    expect(retryDelays[1]).toBeLessThanOrEqual(2_001);
    expect(retryDelays[2]).toBeLessThanOrEqual(4_001);
    expect(retryDelays[3]).toBeLessThanOrEqual(8_001);
  });

  it("recovers a persisted delivery after enqueueing fails", async () => {
    const repository = new InMemoryNotificationRepository();
    const recoveredJobs: DeliveryJob[] = [];
    let available = false;
    const queue: NotificationQueue = {
      initialize: async () => {},
      setProcessor: () => {},
      close: async () => {},
      enqueue: async (job) => {
        if (!available) throw new Error("Valkey unavailable");
        recoveredJobs.push(job);
      },
    };
    const adapter: ChannelAdapter = {
      send: async () => ({ providerMessageId: "provider-id" }),
    };
    const service = new NotificationService(repository, queue, {
      email: adapter,
      telegram: adapter,
      discord: adapter,
    });
    const payload: NotificationPayload = {
      channels: ["email"],
      recipients: { email: "user@example.com" },
      subject: "Deployment",
      body: "Deployment finished",
      priority: "normal",
    };

    await expect(service.submit(randomUUID(), payload, randomUUID())).rejects.toThrow(
      "Valkey unavailable",
    );
    const [persisted] = await repository.findPendingDeliveries();
    expect(persisted).toBeDefined();

    available = true;
    await service.recoverPendingDeliveries();

    expect(recoveredJobs).toEqual([persisted]);
  });

  it("reconciles an aggregate status after terminal deliveries were saved", async () => {
    const repository = new InMemoryNotificationRepository();
    const queue: NotificationQueue = {
      initialize: async () => {},
      setProcessor: () => {},
      close: async () => {},
      enqueue: async () => {},
    };
    const adapter: ChannelAdapter = {
      send: async () => ({ providerMessageId: "provider-id" }),
    };
    const service = new NotificationService(repository, queue, {
      email: adapter,
      telegram: adapter,
      discord: adapter,
    });
    const notificationId = randomUUID();
    await repository.create({
      id: notificationId,
      idempotencyKey: randomUUID(),
      payloadHash: "a".repeat(64),
      businessProcessId: randomUUID(),
      payload: {
        channels: ["email"],
        recipients: { email: "user@example.com" },
        subject: "Deployment",
        body: "Deployment finished",
        priority: "normal",
      },
      status: "PROCESSING",
      createdAt: new Date().toISOString(),
      deliveries: [
        {
          id: randomUUID(),
          notificationId,
          channel: "email",
          status: "SENT",
          attemptCount: 1,
          nextAttemptAt: null,
          lastError: null,
          providerMessageId: "provider-id",
        },
      ],
    });

    await service.recoverPendingDeliveries();

    expect((await service.get(notificationId))?.status).toBe("SENT");
  });
});
