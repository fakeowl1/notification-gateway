import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { NotificationService } from "./notification-service.js";
import type { ChannelAdapter, DeliveryJob, NotificationQueue } from "./ports.js";
import { InMemoryNotificationRepository } from "../repositories/in-memory-notification-repository.js";
import type { Channel, NotificationPayload } from "../shared/types.js";

describe("NotificationService", () => {
  it("uses the updated repository result instead of reloading during delivery finalization", async () => {
    const repository = new InMemoryNotificationRepository();
    const jobs: DeliveryJob[] = [];
    const queue: NotificationQueue = {
      initialize: async () => {},
      setProcessor: () => {},
      close: async () => {},
      enqueue: async (job) => {
        jobs.push(job);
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
    const { notification } = await submitNotification(service);
    const findById = vi.spyOn(repository, "findById");
    const job = jobs[0];
    if (!job) throw new Error("Expected an initial delivery job");

    await service.processDelivery(job);

    expect(findById).toHaveBeenCalledOnce();
    expect((await service.get(notification.id))?.status).toBe("SENT");
  });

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

  it("schedules the retry below the max-attempt boundary with the expected backoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00.000Z"));
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const harness = createFailingService();

    try {
      const { notification } = await submitNotification(harness.service);
      let job = takeNextJob(harness.pendingJobs);

      for (let attempt = 1; attempt < MAX_ATTEMPTS - 1; attempt += 1) {
        await harness.service.processDelivery(job);
        job = takeNextJob(harness.pendingJobs);
      }

      await harness.service.processDelivery(job);

      const retry = harness.enqueuedJobs.at(-1);
      const current = await harness.service.get(notification.id);
      expect(retry?.job.attemptCount).toBe(MAX_ATTEMPTS - 1);
      expect(retry?.delayMs).toBe(4_500);
      expect(retry?.job.nextAttemptAt).toBe("2025-01-01T00:00:04.500Z");
      expect(current?.status).toBe("PROCESSING");
      expect(current?.deliveries[0]?.status).toBe("RETRYING");
      expect(harness.pendingJobs).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("stops scheduling retries and marks the delivery failed at the exact limit", async () => {
    const harness = createFailingService();
    const { notification } = await submitNotification(harness.service);
    let job = takeNextJob(harness.pendingJobs);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await harness.service.processDelivery(job);
      if (attempt < MAX_ATTEMPTS) job = takeNextJob(harness.pendingJobs);
    }

    const failed = await harness.service.get(notification.id);
    expect(harness.send).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(harness.enqueuedJobs).toHaveLength(MAX_ATTEMPTS);
    expect(harness.enqueuedJobs.slice(1).map(({ job: queued }) => queued.attemptCount)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(harness.pendingJobs).toHaveLength(0);
    expect(failed?.status).toBe("FAILED");
    expect(failed?.deliveries[0]).toMatchObject({
      status: "DEAD",
      attemptCount: MAX_ATTEMPTS,
    });
  });

  it("does not enqueue duplicate retries for jobs beyond the limit after failure", async () => {
    const harness = createFailingService();
    const { notification } = await submitNotification(harness.service);
    let job = takeNextJob(harness.pendingJobs);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await harness.service.processDelivery(job);
      if (attempt < MAX_ATTEMPTS) job = takeNextJob(harness.pendingJobs);
    }

    const enqueuedBeforeDuplicate = harness.enqueuedJobs.length;
    await harness.service.processDelivery({
      ...job,
      attemptCount: MAX_ATTEMPTS + 1,
    });

    const failed = await harness.service.get(notification.id);
    expect(harness.send).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(harness.enqueuedJobs).toHaveLength(enqueuedBeforeDuplicate);
    expect(failed?.status).toBe("FAILED");
    expect(failed?.deliveries[0]?.status).toBe("DEAD");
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

const MAX_ATTEMPTS = 5;

function createFailingService() {
  const pendingJobs: DeliveryJob[] = [];
  const enqueuedJobs: Array<{ job: DeliveryJob; delayMs: number }> = [];
  const queue: NotificationQueue = {
    initialize: async () => {},
    setProcessor: () => {},
    close: async () => {},
    enqueue: async (job, delayMs = 0) => {
      const enqueued = { job, delayMs };
      enqueuedJobs.push(enqueued);
      pendingJobs.push(job);
    },
  };
  const send = vi.fn<ChannelAdapter["send"]>(async () => {
    throw new Error("temporary provider failure");
  });
  const adapter: ChannelAdapter = { send };

  return {
    service: new NotificationService(new InMemoryNotificationRepository(), queue, {
      email: adapter,
      telegram: adapter,
      discord: adapter,
    }),
    pendingJobs,
    enqueuedJobs,
    send,
  };
}

async function submitNotification(service: NotificationService) {
  return service.submit(
    randomUUID(),
    {
      channels: ["email"],
      recipients: { email: "user@example.com" },
      subject: "Retry boundary",
      body: "Test retry limits",
      priority: "normal",
    },
    randomUUID(),
  );
}

function takeNextJob(pendingJobs: DeliveryJob[]): DeliveryJob {
  const job = pendingJobs.shift();
  if (!job) throw new Error("Expected a queued delivery job");
  return job;
}
