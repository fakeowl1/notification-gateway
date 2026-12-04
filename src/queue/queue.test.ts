import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryJob } from "../core/ports.js";
import { currentBusinessProcessId } from "../shared/business-process-context.js";

const bullMqMocks = vi.hoisted(() => ({
  workerReadyError: undefined as Error | undefined,
  queues: [] as Array<{
    name: string;
    options: unknown;
    waitUntilReady: ReturnType<typeof vi.fn>;
    add: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }>,
  workers: [] as Array<{
    name: string;
    processor: (job: { data: DeliveryJob }) => Promise<void>;
    options: unknown;
    waitUntilReady: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    failedHandler?: (job: { data: DeliveryJob } | undefined) => void;
  }>,
}));

vi.mock("bullmq", () => {
  class Queue {
    private readonly record: (typeof bullMqMocks.queues)[number];

    constructor(name: string, options: unknown) {
      this.record = {
        name,
        options,
        waitUntilReady: vi.fn().mockResolvedValue(undefined),
        add: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      };
      bullMqMocks.queues.push(this.record);
    }

    waitUntilReady(): Promise<void> {
      return this.record.waitUntilReady();
    }

    add(...args: unknown[]): Promise<void> {
      return this.record.add(...args);
    }

    close(): Promise<void> {
      return this.record.close();
    }
  }

  class Worker {
    private readonly record: (typeof bullMqMocks.workers)[number];

    constructor(
      name: string,
      processor: (job: { data: DeliveryJob }) => Promise<void>,
      options: unknown,
    ) {
      this.record = {
        name,
        processor,
        options,
        waitUntilReady: vi.fn(() =>
          bullMqMocks.workerReadyError
            ? Promise.reject(bullMqMocks.workerReadyError)
            : Promise.resolve(),
        ),
        close: vi.fn().mockResolvedValue(undefined),
        on: vi.fn((event: string, handler: (job: { data: DeliveryJob } | undefined) => void) => {
          if (event === "failed") this.record.failedHandler = handler;
        }),
      };
      bullMqMocks.workers.push(this.record);
    }

    waitUntilReady(): Promise<void> {
      return this.record.waitUntilReady();
    }

    close(): Promise<void> {
      return this.record.close();
    }

    on(event: string, handler: (job: { data: DeliveryJob } | undefined) => void): this {
      this.record.on(event, handler);
      return this;
    }
  }

  return { Queue, Worker };
});

import { BullMqNotificationQueue } from "./bullmq-notification-queue.js";
import { InMemoryNotificationQueue } from "./in-memory-queue.js";

const createJob = (overrides: Partial<DeliveryJob> = {}): DeliveryJob => ({
  notificationId: "notification-1",
  deliveryId: "delivery-1",
  businessProcessId: "business-process-1",
  attemptCount: 1,
  nextAttemptAt: null,
  ...overrides,
});

beforeEach(() => {
  bullMqMocks.workerReadyError = undefined;
  bullMqMocks.queues.length = 0;
  bullMqMocks.workers.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("InMemoryNotificationQueue", () => {
  it("initializes without requiring a processor", async () => {
    const queue = new InMemoryNotificationQueue();

    await expect(queue.initialize()).resolves.toBeUndefined();
  });

  it("processes enqueued jobs with their business-process context", async () => {
    const queue = new InMemoryNotificationQueue();
    const job = createJob();
    const processor = vi.fn(async () => {
      expect(currentBusinessProcessId()).toBe(job.businessProcessId);
    });

    queue.setProcessor(processor);
    await queue.enqueue(job);
    await vi.advanceTimersByTimeAsync(0);

    expect(processor).toHaveBeenCalledExactlyOnceWith(job);
    expect(currentBusinessProcessId()).toBeUndefined();
  });

  it("waits for the requested delay before processing", async () => {
    const queue = new InMemoryNotificationQueue();
    const processor = vi.fn(async () => {});

    queue.setProcessor(processor);
    await queue.enqueue(createJob(), 50);
    await vi.advanceTimersByTimeAsync(49);
    expect(processor).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(processor).toHaveBeenCalledOnce();
  });

  it("ignores duplicate delivery-attempt keys while allowing another attempt", async () => {
    const queue = new InMemoryNotificationQueue();
    const processor = vi.fn(async () => {});
    const job = createJob();

    queue.setProcessor(processor);
    await queue.enqueue(job);
    await queue.enqueue(job);
    await queue.enqueue(createJob({ attemptCount: 2 }));
    await vi.advanceTimersByTimeAsync(0);

    expect(processor).toHaveBeenCalledTimes(2);
    expect(processor).toHaveBeenNthCalledWith(1, job);
    expect(processor).toHaveBeenNthCalledWith(2, createJob({ attemptCount: 2 }));
  });

  it("reports processor failures and allows the same job to be enqueued again", async () => {
    const onError = vi.fn();
    const queue = new InMemoryNotificationQueue(onError);
    const job = createJob();
    const processor = vi.fn().mockRejectedValue(new Error("delivery failed"));

    queue.setProcessor(processor);
    await queue.enqueue(job);
    await vi.advanceTimersByTimeAsync(0);

    expect(onError).toHaveBeenCalledExactlyOnceWith(job);
    await queue.enqueue(job);
    await vi.advanceTimersByTimeAsync(0);
    expect(processor).toHaveBeenCalledTimes(2);
  });

  it("discards jobs that become due before a processor is set", async () => {
    const queue = new InMemoryNotificationQueue();
    const job = createJob();
    await queue.enqueue(job);
    await vi.advanceTimersByTimeAsync(0);

    const processor = vi.fn(async () => {});
    queue.setProcessor(processor);
    await queue.enqueue(job);
    await vi.advanceTimersByTimeAsync(0);

    expect(processor).toHaveBeenCalledExactlyOnceWith(job);
  });

  it("cancels pending work on close and rejects later enqueues", async () => {
    const queue = new InMemoryNotificationQueue();
    const processor = vi.fn(async () => {});

    queue.setProcessor(processor);
    await queue.enqueue(createJob(), 50);
    await queue.close();
    await queue.close();

    await expect(queue.enqueue(createJob())).rejects.toThrow("Queue is closed");
    await vi.advanceTimersByTimeAsync(50);
    expect(processor).not.toHaveBeenCalled();
  });
});

describe("BullMqNotificationQueue", () => {
  it.each(["redis://localhost:6379", "rediss://localhost:6379"])(
    "accepts the %s protocol",
    (url) => {
      expect(() => new BullMqNotificationQueue(url)).not.toThrow();
    },
  );

  it.each(["http://localhost:6379", "not a URL"])("rejects invalid URLs: %s", (url) => {
    expect(() => new BullMqNotificationQueue(url)).toThrow();
  });

  it("rejects initialization until a processor is set", async () => {
    const queue = new BullMqNotificationQueue("redis://localhost:6379");

    await expect(queue.initialize()).rejects.toThrow(
      "Queue processor must be set before initialization",
    );
    expect(bullMqMocks.queues).toHaveLength(0);
  });

  it("initializes queue and worker once with the expected options", async () => {
    const queue = new BullMqNotificationQueue("rediss://localhost:6379");
    queue.setProcessor(vi.fn(async () => {}));

    await queue.initialize();
    await queue.initialize();

    expect(bullMqMocks.queues).toHaveLength(1);
    expect(bullMqMocks.workers).toHaveLength(1);
    expect(bullMqMocks.queues[0]).toMatchObject({
      name: "notification-deliveries",
      options: {
        connection: { url: "rediss://localhost:6379", maxRetriesPerRequest: null },
      },
    });
    expect(bullMqMocks.workers[0]).toMatchObject({
      name: "notification-deliveries",
      options: {
        connection: { url: "rediss://localhost:6379", maxRetriesPerRequest: null },
        concurrency: 10,
        maxStalledCount: 2,
      },
    });
    expect(bullMqMocks.queues[0]?.waitUntilReady).toHaveBeenCalledOnce();
    expect(bullMqMocks.workers[0]?.waitUntilReady).toHaveBeenCalledOnce();
  });

  it("waits for both queue and worker readiness", async () => {
    const queue = new BullMqNotificationQueue("redis://localhost:6379");
    queue.setProcessor(vi.fn(async () => {}));
    const initialized = queue.initialize();
    const queueReady = bullMqMocks.queues[0]?.waitUntilReady;
    const workerReady = bullMqMocks.workers[0]?.waitUntilReady;

    expect(queueReady).toHaveBeenCalledOnce();
    expect(workerReady).toHaveBeenCalledOnce();
    await initialized;
  });

  it("runs processor callbacks within the job business-process context", async () => {
    const queue = new BullMqNotificationQueue("redis://localhost:6379");
    const job = createJob();
    const processor = vi.fn(async () => {
      expect(currentBusinessProcessId()).toBe(job.businessProcessId);
    });

    queue.setProcessor(processor);
    await queue.initialize();
    await bullMqMocks.workers[0]?.processor({ data: job });

    expect(processor).toHaveBeenCalledExactlyOnceWith(job);
    expect(currentBusinessProcessId()).toBeUndefined();
  });

  it("does not allow replacing the processor while initialized", async () => {
    const queue = new BullMqNotificationQueue("redis://localhost:6379");
    queue.setProcessor(vi.fn(async () => {}));
    await queue.initialize();

    expect(() => queue.setProcessor(vi.fn(async () => {}))).toThrow(
      "Cannot replace the processor after queue initialization",
    );
  });

  it("reports failed worker jobs but ignores missing job details", async () => {
    const onError = vi.fn();
    const queue = new BullMqNotificationQueue("redis://localhost:6379", onError);
    const job = createJob();

    queue.setProcessor(vi.fn(async () => {}));
    await queue.initialize();
    const failedHandler = bullMqMocks.workers[0]?.failedHandler;
    failedHandler?.(undefined);
    expect(onError).not.toHaveBeenCalled();

    failedHandler?.({ data: job });
    expect(onError).toHaveBeenCalledExactlyOnceWith(job);
  });

  it("rejects enqueue before initialization and forwards job options", async () => {
    const queue = new BullMqNotificationQueue("redis://localhost:6379");
    const job = createJob();
    await expect(queue.enqueue(job)).rejects.toThrow("Queue is not initialized");

    queue.setProcessor(vi.fn(async () => {}));
    await queue.initialize();
    await queue.enqueue(job);
    await queue.enqueue(createJob({ attemptCount: 2 }), 125);

    expect(bullMqMocks.queues[0]?.add).toHaveBeenNthCalledWith(1, "deliver-notification", job, {
      jobId: "delivery-1-1",
      delay: 0,
      removeOnComplete: true,
      removeOnFail: true,
    });
    expect(bullMqMocks.queues[0]?.add).toHaveBeenNthCalledWith(
      2,
      "deliver-notification",
      createJob({ attemptCount: 2 }),
      {
        jobId: "delivery-1-2",
        delay: 125,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  });

  it("uses stable job IDs for duplicate attempts around the retry limit", async () => {
    const maxAttempts = 5;
    const queue = new BullMqNotificationQueue("redis://localhost:6379");
    queue.setProcessor(vi.fn(async () => {}));
    await queue.initialize();

    const belowLimit = createJob({ attemptCount: maxAttempts - 1 });
    const atLimit = createJob({ attemptCount: maxAttempts });
    await queue.enqueue(belowLimit, 4_500);
    await queue.enqueue(atLimit);
    await queue.enqueue(atLimit);

    expect(bullMqMocks.queues[0]?.add).toHaveBeenNthCalledWith(
      1,
      "deliver-notification",
      belowLimit,
      {
        jobId: "delivery-1-4",
        delay: 4_500,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
    expect(bullMqMocks.queues[0]?.add).toHaveBeenNthCalledWith(2, "deliver-notification", atLimit, {
      jobId: "delivery-1-5",
      delay: 0,
      removeOnComplete: true,
      removeOnFail: true,
    });
    expect(bullMqMocks.queues[0]?.add).toHaveBeenNthCalledWith(
      3,
      "deliver-notification",
      atLimit,
      expect.objectContaining({ jobId: "delivery-1-5" }),
    );
  });

  it("propagates readiness and enqueue failures", async () => {
    const queue = new BullMqNotificationQueue("redis://localhost:6379");
    queue.setProcessor(vi.fn(async () => {}));
    const readyError = new Error("worker unavailable");
    bullMqMocks.workerReadyError = readyError;
    await expect(queue.initialize()).rejects.toThrow("worker unavailable");

    const addError = new Error("could not enqueue");
    bullMqMocks.queues[0]?.add.mockRejectedValueOnce(addError);
    await expect(queue.enqueue(createJob())).rejects.toThrow("could not enqueue");
  });

  it("closes initialized resources and can be initialized again", async () => {
    const queue = new BullMqNotificationQueue("redis://localhost:6379");
    queue.setProcessor(vi.fn(async () => {}));
    await queue.initialize();
    const firstQueue = bullMqMocks.queues[0];
    const firstWorker = bullMqMocks.workers[0];

    await queue.close();
    await queue.close();

    expect(firstQueue?.close).toHaveBeenCalledOnce();
    expect(firstWorker?.close).toHaveBeenCalledOnce();
    await expect(queue.enqueue(createJob())).rejects.toThrow("Queue is not initialized");

    await queue.initialize();
    expect(bullMqMocks.queues).toHaveLength(2);
    expect(bullMqMocks.workers).toHaveLength(2);
  });

  it("allows closing before initialization", async () => {
    const queue = new BullMqNotificationQueue("redis://localhost:6379");

    await expect(queue.close()).resolves.toBeUndefined();
    expect(bullMqMocks.queues).toHaveLength(0);
    expect(bullMqMocks.workers).toHaveLength(0);
  });
});
