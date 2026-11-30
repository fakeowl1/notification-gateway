import { timingSafeEqual, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { GatewayError } from "../shared/errors.js";
import type { AppConfig } from "../shared/config.js";
import type {
  Channel,
  NotificationPayload,
  NotificationRecord,
  Priority,
} from "../shared/types.js";
import type { NotificationService } from "../core/notification-service.js";

const recipientKey: Record<Channel, string> = {
  email: "email",
  telegram: "telegram_chat_id",
  discord: "discord_webhook_url",
};

export function registerApiRoutes(
  app: FastifyInstance,
  getNotifications: () => NotificationService,
  config: AppConfig,
): void {
  app.addHook("onRequest", async (request, reply) => {
    const suppliedId = request.headers["x-business-process-id"];
    const businessProcessId =
      typeof suppliedId === "string" && isUuid(suppliedId) ? suppliedId : randomUUID();
    request.headers["x-business-process-id"] = businessProcessId;
    reply.header("x-business-process-id", businessProcessId);
  });

  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api/v1/")) return;
    if (!authorized(request, config.serviceBearerToken)) {
      return reply.code(401).send({
        error: { code: "UNAUTHORIZED", message: "Valid bearer token required" },
      });
    }
  });

  app.post<{ Body: unknown }>("/api/v1/notifications", async (request, reply) => {
    const idempotencyKey = request.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      throw new GatewayError("INVALID_REQUEST", "Idempotency-Key header is required");
    }

    const payload = validatePayload(request.body);
    const businessProcessId = request.headers["x-business-process-id"] as string;
    const result = await getNotifications().submit(idempotencyKey, payload, businessProcessId);
    if (!result.created) {
      app.log.info(
        { businessProcessId, notificationId: result.notification.id },
        "Duplicate notification request accepted",
      );
    }
    return reply
      .code(202)
      .header("location", `/api/v1/notifications/${result.notification.id}`)
      .send({
        id: result.notification.id,
        status: result.notification.status,
        createdAt: result.notification.createdAt,
      });
  });

  app.get<{ Params: { id: string } }>("/api/v1/notifications/:id", async (request, reply) => {
    const notification = await getNotifications().get(request.params.id);
    if (!notification) {
      return reply.code(404).send({
        error: { code: "NOT_FOUND", message: "Notification not found" },
      });
    }
    return notificationView(notification);
  });
}

function authorized(request: FastifyRequest, configuredToken: string | undefined): boolean {
  const authorization = request.headers.authorization;
  if (!configuredToken || typeof authorization !== "string") return false;
  const match = /^Bearer ([^\s]+)$/.exec(authorization);
  if (!match?.[1]) return false;
  const candidate = Buffer.from(match[1]);
  const expected = Buffer.from(configuredToken);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function validatePayload(input: unknown): NotificationPayload {
  if (!isRecord(input)) return invalid("Request body must be an object");
  if (
    !Array.isArray(input.channels) ||
    input.channels.length === 0 ||
    !input.channels.every(isChannel) ||
    new Set(input.channels).size !== input.channels.length
  ) {
    return invalid("channels must contain one or more unique supported channels");
  }
  if (!isRecord(input.recipients)) return invalid("recipients must be an object");

  const recipients: Record<string, string> = {};
  for (const channel of input.channels) {
    const key = recipientKey[channel];
    const value = input.recipients[key];
    if (typeof value !== "string" || value.trim().length === 0) {
      return invalid(`recipients.${key} is required for ${channel}`);
    }
    recipients[key] = value;
  }
  if (
    input.channels.includes("email") &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipients.email ?? "")
  ) {
    return invalid("recipients.email must be a valid email address");
  }
  if (typeof input.body !== "string" || input.body.trim().length === 0) {
    return invalid("body is required");
  }
  if (
    input.channels.includes("email") &&
    (typeof input.subject !== "string" || !input.subject.trim())
  ) {
    return invalid("subject is required for email");
  }
  if (input.subject !== undefined && typeof input.subject !== "string") {
    return invalid("subject must be a string");
  }
  if (input.priority !== "normal" && input.priority !== "high") {
    return invalid("priority must be normal or high");
  }

  return {
    channels: input.channels,
    recipients,
    ...(input.subject === undefined ? {} : { subject: input.subject }),
    body: input.body,
    priority: input.priority as Priority,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChannel(value: unknown): value is Channel {
  return value === "email" || value === "telegram" || value === "discord";
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function invalid(message: string): never {
  throw new GatewayError("INVALID_REQUEST", message);
}

function notificationView(notification: NotificationRecord) {
  return {
    id: notification.id,
    status: notification.status,
    createdAt: notification.createdAt,
    businessProcessId: notification.businessProcessId,
    deliveries: notification.deliveries.map((delivery) => ({
      id: delivery.id,
      channel: delivery.channel,
      status: delivery.status,
      attemptCount: delivery.attemptCount,
      nextAttemptAt: delivery.nextAttemptAt,
      lastError: delivery.lastError,
      providerMessageId: delivery.providerMessageId,
    })),
  };
}
