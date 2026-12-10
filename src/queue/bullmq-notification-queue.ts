import { Queue, Worker, type ConnectionOptions } from "bullmq";
import type { DeliveryJob, NotificationQueue } from "../core/ports.js";
import { runWithBusinessProcessId } from "../shared/business-process-context.js";
import { createComponentLogger, type AppLogger } from "../shared/logger.js";

const queueName = "notification-deliveries";

export class BullMqNotificationQueue implements NotificationQueue {
  private readonly connection: ConnectionOptions;
  private queue: Queue<DeliveryJob> | undefined;
  private worker: Worker<DeliveryJob> | undefined;
  private processor: ((job: DeliveryJob) => Promise<void>) | undefined;

  constructor(
    valkeyUrl: string,
    private readonly onError: (job: DeliveryJob) => void = () => {},
    private readonly logger: AppLogger = createComponentLogger(),
  ) {
    const url = new URL(valkeyUrl);
    if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
      throw new Error("VALKEY_URL must use redis:// or rediss://");
    }
    this.connection = { url: valkeyUrl, maxRetriesPerRequest: null };
  }

  setProcessor(processor: (job: DeliveryJob) => Promise<void>): void {
    if (this.worker) throw new Error("Cannot replace the processor after queue initialization");
    this.processor = processor;
  }

  async initialize(): Promise<void> {
    if (this.queue && this.worker) return;
    if (!this.processor) throw new Error("Queue processor must be set before initialization");
    const processor = this.processor;

    this.queue = new Queue<DeliveryJob>(queueName, {
      connection: this.connection,
    });
    this.worker = new Worker<DeliveryJob>(
      queueName,
      (job) =>
        runWithBusinessProcessId(job.data.businessProcessId, () => {
          this.logger.info(
            {
              notificationId: job.data.notificationId,
              deliveryId: job.data.deliveryId,
              businessProcessId: job.data.businessProcessId,
              attemptCount: job.data.attemptCount + 1,
            },
            "Delivery worker started job",
          );
          return processor(job.data);
        }),
      {
        connection: this.connection,
        concurrency: 10,
        maxStalledCount: 2,
      },
    );
    this.worker.on("failed", (job, error) => {
      if (job) {
        this.logger.error(
          {
            notificationId: job.data.notificationId,
            deliveryId: job.data.deliveryId,
            businessProcessId: job.data.businessProcessId,
            errorName: error instanceof Error ? error.name : "UnknownError",
          },
          "Delivery worker job failed",
        );
        this.onError(job.data);
      }
    });
    await Promise.all([this.queue.waitUntilReady(), this.worker.waitUntilReady()]);
  }

  async enqueue(job: DeliveryJob, delayMs = 0): Promise<void> {
    if (!this.queue) throw new Error("Queue is not initialized");
    await this.queue.add("deliver-notification", job, {
      jobId: `${job.deliveryId}-${job.attemptCount}`,
      delay: delayMs,
      removeOnComplete: true,
      removeOnFail: true,
    });
  }

  async close(): Promise<void> {
    await Promise.all([this.worker?.close(), this.queue?.close()]);
    this.worker = undefined;
    this.queue = undefined;
  }
}
