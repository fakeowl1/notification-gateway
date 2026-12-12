import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { InvalidStatusTransitionError } from "../shared/errors.js";
import type {
  DeliveryRecord,
  DeliveryStatus,
  NotificationRecord,
  NotificationStatus,
} from "../shared/types.js";
import { InMemoryNotificationRepository } from "./in-memory-notification-repository.js";
import { createComponentLogger } from "../shared/logger.js";

describe("InMemoryNotificationRepository status transitions", () => {
  it("includes the business-process ID in the persisted-operation log", async () => {
    const stream = new PassThrough();
    let output = "";
    stream.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const repository = new InMemoryNotificationRepository(createComponentLogger(stream));
    const notification = createNotification();

    await repository.create(notification);

    expect(output).toContain(notification.businessProcessId);
  });

  it("allows queued deliveries to retry and eventually become terminal", async () => {
    const repository = new InMemoryNotificationRepository();
    const notification = createNotification();
    await repository.create(notification);

    await repository.updateNotification(notification.id, { status: "PROCESSING" });
    expect(await repository.claimDelivery(notification.id, notification.deliveries[0]!.id, 0)).toBe(
      true,
    );
    await repository.updateDelivery(notification.id, notification.deliveries[0]!.id, {
      status: "RETRYING",
    });
    expect(await repository.claimDelivery(notification.id, notification.deliveries[0]!.id, 1)).toBe(
      true,
    );
    await repository.updateDelivery(notification.id, notification.deliveries[0]!.id, {
      status: "SENT",
      providerMessageId: "provider-message",
    });
    await repository.updateNotification(notification.id, { status: "SENT" });

    const updated = await repository.findById(notification.id);
    expect(updated?.status).toBe("SENT");
    expect(updated?.deliveries[0]).toMatchObject({
      status: "SENT",
      attemptCount: 2,
      providerMessageId: "provider-message",
    });
  });

  it("rejects out-of-order delivery transitions without changing stored state", async () => {
    const repository = new InMemoryNotificationRepository();
    const notification = createNotification();
    await repository.create(notification);

    await expect(
      repository.updateDelivery(notification.id, notification.deliveries[0]!.id, {
        status: "SENT",
      }),
    ).rejects.toBeInstanceOf(InvalidStatusTransitionError);

    const stored = await repository.findById(notification.id);
    expect(stored?.deliveries[0]?.status).toBe("QUEUED");
  });

  it.each([
    ["SENT", "RETRYING"],
    ["DEAD", "SENT"],
  ] as const)(
    "rejects terminal delivery transition %s -> %s without changing state",
    async (currentStatus, nextStatus) => {
      const repository = new InMemoryNotificationRepository();
      const notification = createNotification("PROCESSING", currentStatus);
      await repository.create(notification);

      await expect(
        repository.updateDelivery(notification.id, notification.deliveries[0]!.id, {
          status: nextStatus,
        }),
      ).rejects.toThrow(`Invalid delivery status transition: ${currentStatus} -> ${nextStatus}`);

      const stored = await repository.findById(notification.id);
      expect(stored?.deliveries[0]?.status).toBe(currentStatus);
    },
  );

  it.each([
    ["SENT", "PROCESSING"],
    ["FAILED", "SENT"],
    ["PARTIAL_FAILED", "FAILED"],
  ] as const)(
    "rejects terminal notification transition %s -> %s without changing state",
    async (currentStatus, nextStatus) => {
      const repository = new InMemoryNotificationRepository();
      const notification = createNotification(currentStatus, "SENT");
      await repository.create(notification);

      await expect(
        repository.updateNotification(notification.id, { status: nextStatus }),
      ).rejects.toThrow(
        `Invalid notification status transition: ${currentStatus} -> ${nextStatus}`,
      );

      expect((await repository.findById(notification.id))?.status).toBe(currentStatus);
    },
  );
});

function createNotification(
  status: NotificationStatus = "PENDING",
  deliveryStatus: DeliveryStatus = "QUEUED",
): NotificationRecord {
  const id = randomUUID();
  const delivery: DeliveryRecord = {
    id: randomUUID(),
    notificationId: id,
    channel: "email",
    status: deliveryStatus,
    attemptCount: deliveryStatus === "QUEUED" ? 0 : 1,
    nextAttemptAt: null,
    lastError: null,
    providerMessageId: deliveryStatus === "SENT" ? "provider-message" : null,
  };
  return {
    id,
    idempotencyKey: randomUUID(),
    payloadHash: "a".repeat(64),
    businessProcessId: randomUUID(),
    payload: {
      channels: ["email"],
      recipients: { email: "user@example.com" },
      subject: "State transition",
      body: "Test repository status transitions",
      priority: "normal",
    },
    status,
    createdAt: new Date().toISOString(),
    deliveries: [delivery],
  };
}
