import type { DeliveryJob, NotificationQueue } from "../core/ports.js";
import { runWithBusinessProcessId } from "../shared/business-process-context.js";

type Processor = (job: DeliveryJob) => Promise<void>;

export class InMemoryNotificationQueue implements NotificationQueue {
  private processor: Processor | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly queuedJobs = new Set<string>();
  private closed = false;

  constructor(private readonly onError: (job: DeliveryJob) => void = () => {}) {}

  setProcessor(processor: Processor): void {
    this.processor = processor;
  }

  async initialize(): Promise<void> {}

  async enqueue(job: DeliveryJob, delayMs = 0): Promise<void> {
    if (this.closed) {
      throw new Error("Queue is closed");
    }
    const jobKey = `${job.deliveryId}-${job.attemptCount}`;
    if (this.queuedJobs.has(jobKey)) return;
    this.queuedJobs.add(jobKey);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      const processor = this.processor;
      if (!processor || this.closed) {
        this.queuedJobs.delete(jobKey);
        return;
      }
      runWithBusinessProcessId(job.businessProcessId, () =>
        Promise.resolve()
          .then(() => processor(job))
          .catch(() => this.onError(job))
          .finally(() => this.queuedJobs.delete(jobKey)),
      );
    }, delayMs);
    this.timers.add(timer);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.queuedJobs.clear();
  }
}
