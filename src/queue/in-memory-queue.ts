import type { DeliveryJob, NotificationQueue } from "../core/ports.js";
import { runWithBusinessProcessId } from "../shared/business-process-context.js";

type Processor = (job: DeliveryJob) => Promise<void>;

export class InMemoryNotificationQueue implements NotificationQueue {
  private processor: Processor | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(private readonly onError: (job: DeliveryJob) => void = () => {}) {}

  setProcessor(processor: Processor): void {
    this.processor = processor;
  }

  async enqueue(job: DeliveryJob, delayMs = 0): Promise<void> {
    if (this.closed) {
      throw new Error("Queue is closed");
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      const processor = this.processor;
      if (!processor || this.closed) return;
      runWithBusinessProcessId(job.businessProcessId, () => {
        void Promise.resolve()
          .then(() => processor(job))
          .catch(() => this.onError(job));
      });
    }, delayMs);
    this.timers.add(timer);
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
