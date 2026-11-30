import type { DeliveryJob, NotificationQueue } from "../core/ports.js";

export class NotificationWorker implements NotificationQueue {
  async enqueue(_job: DeliveryJob, _delayMs?: number): Promise<void> {
    throw new Error("BullMQ worker is not configured in the database-free prototype");
  }
}
