import { createHash, randomUUID } from "node:crypto";
import { Effect, Layer } from "effect";
import { DuplicateIdempotencyKeyError, GatewayError } from "../shared/errors.js";
import type {
  Channel,
  DeliveryRecord,
  NotificationPayload,
  NotificationRecord,
} from "../shared/types.js";
import type {
  ChannelAdapter,
  DeliveryJob,
  NotificationQueue,
  NotificationRepository,
} from "./ports.js";
import {
  ChannelAdaptersService,
  NotificationLoggerService,
  NotificationQueueService,
  NotificationRepositoryService,
  NotificationServiceContext,
} from "./dependencies.js";
import { createComponentLogger, type AppLogger } from "../shared/logger.js";

const MAX_ATTEMPTS = 5;

export class NotificationService {
  static readonly layer = Layer.effect(
    NotificationServiceContext,
    Effect.gen(function* () {
      const repository = yield* NotificationRepositoryService;
      const queue = yield* NotificationQueueService;
      const adapters = yield* ChannelAdaptersService;
      const logger = yield* NotificationLoggerService;
      return NotificationServiceContext.of(
        new NotificationService(repository, queue, adapters, logger),
      );
    }),
  );

  constructor(
    private readonly repository: NotificationRepository,
    private readonly queue: NotificationQueue,
    private readonly adapters: Record<Channel, ChannelAdapter>,
    private readonly logger: AppLogger = createComponentLogger(),
  ) {}

  async submit(
    idempotencyKey: string,
    payload: NotificationPayload,
    businessProcessId: string,
  ): Promise<{ notification: NotificationRecord; created: boolean }> {
    const payloadHash = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    const existing = await this.repository.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      return this.resolveDuplicate(existing, payloadHash);
    }

    const notificationId = randomUUID();
    const notification: NotificationRecord = {
      id: notificationId,
      idempotencyKey,
      payloadHash,
      businessProcessId,
      payload,
      status: "PENDING",
      createdAt: new Date().toISOString(),
      deliveries: payload.channels.map((channel) => ({
        id: randomUUID(),
        notificationId,
        channel,
        status: "QUEUED",
        attemptCount: 0,
        nextAttemptAt: null,
        lastError: null,
        providerMessageId: null,
      })),
    };

    try {
      await this.repository.create(notification);
    } catch (error) {
      if (!(error instanceof DuplicateIdempotencyKeyError)) {
        throw error;
      }

      const concurrent = await this.repository.findByIdempotencyKey(idempotencyKey);
      if (!concurrent) {
        throw new GatewayError("SERVICE_UNAVAILABLE", "Notification service unavailable");
      }
      return this.resolveDuplicate(concurrent, payloadHash);
    }

    await this.enqueuePending(notification);
    this.logger.info(
      {
        notificationId,
        businessProcessId,
        deliveryCount: notification.deliveries.length,
      },
      "Notification accepted and delivery jobs queued",
    );

    return { notification, created: true };
  }

  async recoverPendingDeliveries(): Promise<void> {
    await this.repository.reconcileCompletedNotifications();
    const jobs = await this.repository.findPendingDeliveries();
    await Promise.all(jobs.map((job) => this.enqueueJob(job)));
  }

  async get(id: string): Promise<NotificationRecord | undefined> {
    return this.repository.findById(id);
  }

  async processDelivery(job: DeliveryJob): Promise<void> {
    const notification = await this.repository.findById(job.notificationId);
    const delivery = notification?.deliveries.find((item) => item.id === job.deliveryId);
    if (!notification || !delivery || isTerminal(delivery.status)) {
      return;
    }

    const claimed = await this.repository.claimDelivery(
      notification.id,
      delivery.id,
      job.attemptCount,
    );
    if (!claimed) return;

    this.logger.info(
      {
        notificationId: notification.id,
        deliveryId: delivery.id,
        businessProcessId: job.businessProcessId,
        attemptCount: job.attemptCount + 1,
      },
      "Delivery attempt started",
    );
    await this.repository.updateNotification(notification.id, { status: "PROCESSING" });
    const attemptCount = job.attemptCount + 1;

    let result: { providerMessageId: string };
    try {
      result = await this.adapters[delivery.channel].send(notification.payload, delivery.channel);
    } catch (error) {
      const terminal = attemptCount >= MAX_ATTEMPTS;
      const delayMs = retryDelayMs(attemptCount);
      const nextAttemptAt = terminal ? null : new Date(Date.now() + delayMs).toISOString();
      let updatedNotification: NotificationRecord | undefined;
      this.logger.warn(
        {
          notificationId: notification.id,
          deliveryId: delivery.id,
          businessProcessId: job.businessProcessId,
          attemptCount,
          terminal,
          errorName: error instanceof Error ? error.name : "UnknownError",
        },
        "Delivery attempt failed",
      );
      if (terminal) {
        await this.repository.markDeliveryDead(
          notification.id,
          delivery.id,
          attemptCount,
          "Delivery attempt failed",
        );
      } else {
        updatedNotification = await this.repository.updateDelivery(notification.id, delivery.id, {
          status: "RETRYING",
          lastError: "Delivery attempt failed",
          nextAttemptAt,
        });
        await this.queue.enqueue(
          {
            ...job,
            attemptCount,
            nextAttemptAt,
          },
          delayMs,
        );
      }

      if (terminal) {
        await this.finalizeIfComplete(await this.repository.findById(notification.id));
      } else {
        await this.finalizeIfComplete(updatedNotification);
      }
      return;
    }

    const updatedNotification = await this.repository.updateDelivery(notification.id, delivery.id, {
      status: "SENT",
      providerMessageId: result.providerMessageId,
      lastError: null,
    });
    this.logger.info(
      {
        notificationId: notification.id,
        deliveryId: delivery.id,
        businessProcessId: job.businessProcessId,
        attemptCount,
      },
      "Delivery attempt succeeded",
    );
    await this.finalizeIfComplete(updatedNotification);
  }

  private async resolveDuplicate(
    existing: NotificationRecord,
    payloadHash: string,
  ): Promise<{ notification: NotificationRecord; created: false }> {
    if (existing.payloadHash !== payloadHash) {
      throw new GatewayError(
        "IDEMPOTENCY_CONFLICT",
        "Idempotency key was used with a different payload",
      );
    }
    await this.enqueuePending(existing);
    return { notification: existing, created: false };
  }

  private async enqueuePending(notification: NotificationRecord): Promise<void> {
    const pending = notification.deliveries.filter(
      (delivery) => delivery.status === "QUEUED" || delivery.status === "RETRYING",
    );
    await Promise.all(
      pending.map((delivery) =>
        this.enqueueJob({
          notificationId: notification.id,
          deliveryId: delivery.id,
          businessProcessId: notification.businessProcessId,
          attemptCount: delivery.attemptCount,
          nextAttemptAt: delivery.nextAttemptAt,
        }),
      ),
    );
  }

  private enqueueJob(job: DeliveryJob): Promise<void> {
    const delayMs = job.nextAttemptAt ? Math.max(0, Date.parse(job.nextAttemptAt) - Date.now()) : 0;
    return this.queue.enqueue(job, delayMs);
  }

  private async finalizeIfComplete(current: NotificationRecord | undefined): Promise<void> {
    if (!current || !current.deliveries.every((delivery) => isTerminal(delivery.status))) {
      return;
    }

    const sentCount = current.deliveries.filter((delivery) => delivery.status === "SENT").length;
    const status =
      sentCount === current.deliveries.length
        ? "SENT"
        : sentCount === 0
          ? "FAILED"
          : "PARTIAL_FAILED";
    await this.repository.updateNotification(current.id, { status });
    this.logger.info(
      {
        notificationId: current.id,
        businessProcessId: current.businessProcessId,
        status,
      },
      "Notification processing completed",
    );
  }
}

function isTerminal(status: DeliveryRecord["status"]): boolean {
  return status === "SENT" || status === "DEAD";
}

function retryDelayMs(attemptCount: number): number {
  const maximum = Math.max(1_000, Math.min(1_000 * 2 ** (attemptCount - 1), 60_000));
  return 1_000 + Math.floor(Math.random() * (maximum - 1_000 + 1));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
