import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryNotificationRepository } from "./repositories/in-memory-notification-repository.js";
import { InMemoryNotificationQueue } from "./queue/in-memory-queue.js";
import { createLoggerOptions } from "./shared/logger.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("notification HTTP API", () => {
  it("supports health and version without authentication", async () => {
    vi.stubEnv("GIT_SHA", "test-sha");
    const repository = new InMemoryNotificationRepository();
    const initialize = vi.spyOn(repository, "initialize");
    const checkHealth = vi.spyOn(repository, "checkHealth");
    const closeRepository = vi.spyOn(repository, "close");
    const app = buildApp({ repository, queue: new InMemoryNotificationQueue() });

    try {
      const version = await app.inject({ method: "GET", url: "/version" });
      const health = await app.inject({ method: "GET", url: "/health" });

      expect(version.statusCode).toBe(200);
      expect(version.json()).toEqual({ version: "test-sha" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: "ok" });
      expect(initialize).toHaveBeenCalledOnce();
      expect(checkHealth).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
    expect(closeRepository).toHaveBeenCalledOnce();
  });

  it("generates a business-process ID when the header is empty or malformed", async () => {
    const app = buildApp({
      repository: new InMemoryNotificationRepository(),
      queue: new InMemoryNotificationQueue(),
    });

    try {
      for (const candidate of ["", "not-a-uuid"]) {
        const response = await app.inject({
          method: "GET",
          url: "/health",
          headers: { "x-business-process-id": candidate },
        });

        expect(response.statusCode).toBe(200);
        expect(response.headers["x-business-process-id"]).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
        expect(response.headers["x-business-process-id"]).not.toBe(candidate);
      }
    } finally {
      await app.close();
    }
  });

  it("redacts Authorization credentials from logs and error responses regardless of header casing", async () => {
    const bearerToken = "request-bearer-secret";
    const providerCredential = "database-credential-secret";
    vi.stubEnv("SERVICE_BEARER_TOKEN", bearerToken);

    const loggerStream = new PassThrough();
    const logLines: string[] = [];
    loggerStream.on("data", (chunk: Buffer) => logLines.push(chunk.toString()));
    const logger = pino(createLoggerOptions(), loggerStream);

    const repository = new InMemoryNotificationRepository();
    vi.spyOn(repository, "findByIdempotencyKey").mockRejectedValue(
      new Error(`Connection failed with ${providerCredential}`),
    );
    const app = buildApp({
      repository,
      queue: new InMemoryNotificationQueue(),
      loggerStream,
    });

    try {
      for (const headerName of ["authorization", "Authorization"]) {
        const requestLog = {
          req: { headers: { [headerName]: `Bearer ${bearerToken}` } },
        };
        logger.info(requestLog, `request log redaction ${headerName}`);
        logger.error(requestLog, `error log redaction ${headerName}`);

        const response = await app.inject({
          method: "POST",
          url: "/api/v1/notifications",
          headers: {
            [headerName]: `Bearer ${bearerToken}`,
            "idempotency-key": randomUUID(),
          },
          payload: {
            channels: ["email"],
            recipients: { email: "user@example.com" },
            subject: "Sensitive request",
            body: "Verify redaction",
            priority: "normal",
          },
        });

        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({
          error: {
            code: "SERVICE_UNAVAILABLE",
            message: "Notification service unavailable",
          },
        });
        expect(response.body).not.toContain(bearerToken);
        expect(response.body).not.toContain(providerCredential);
      }
    } finally {
      await app.close();
    }

    type LogRecord = {
      msg?: string;
      req?: { headers?: Record<string, unknown> };
    };
    const logRecords = logLines.map((line) => JSON.parse(line) as LogRecord);
    for (const headerName of ["authorization", "Authorization"]) {
      const requestLog = logRecords.find(
        (record) => record.msg === `request log redaction ${headerName}`,
      );
      const errorLog = logRecords.find(
        (record) => record.msg === `error log redaction ${headerName}`,
      );

      expect(requestLog?.req?.headers?.[headerName]).toBe("[REDACTED]");
      expect(errorLog?.req?.headers?.[headerName]).toBe("[REDACTED]");
    }

    const serializedLogs = logLines.join("");
    expect(serializedLogs).not.toContain(bearerToken);
    expect(serializedLogs).not.toContain(providerCredential);
  });

  it("authenticates, accepts, deduplicates, and exposes delivery status", async () => {
    vi.stubEnv("SERVICE_BEARER_TOKEN", "prototype-token");
    const loggerStream = new PassThrough();
    const logLines: string[] = [];
    loggerStream.on("data", (chunk: Buffer) => logLines.push(chunk.toString()));
    const app = buildApp({
      repository: new InMemoryNotificationRepository(),
      queue: new InMemoryNotificationQueue(),
      loggerStream,
    });
    const idempotencyKey = randomUUID();
    const payload = {
      channels: ["email", "telegram", "discord"],
      recipients: {
        email: "user@example.com",
        telegram_chat_id: "123456",
        discord_webhook_url: "https://discord.example/webhook/secret",
      },
      subject: "Deployment",
      body: "Deployment finished",
      priority: "normal",
    };

    try {
      const unauthorized = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: { "idempotency-key": randomUUID() },
        payload,
      });
      expect(unauthorized.statusCode).toBe(401);
      expect(unauthorized.json()).toEqual({
        error: {
          code: "UNAUTHORIZED",
          message: "Valid bearer token required",
        },
      });

      const accepted = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: "Bearer prototype-token",
          "idempotency-key": idempotencyKey,
        },
        payload,
      });
      expect(accepted.statusCode).toBe(202);
      const { id } = accepted.json() as { id: string };
      expect(accepted.headers.location).toBe(`/api/v1/notifications/${id}`);
      expect(accepted.headers["x-business-process-id"]).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );

      const businessProcessId = randomUUID();
      const duplicate = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: "Bearer prototype-token",
          "idempotency-key": idempotencyKey,
          "x-business-process-id": businessProcessId,
        },
        payload: {
          priority: "normal",
          body: "Deployment finished",
          subject: "Deployment",
          recipients: payload.recipients,
          channels: payload.channels,
        },
      });
      expect(duplicate.statusCode).toBe(202);
      expect(duplicate.json().id).toBe(id);
      expect(duplicate.headers["x-business-process-id"]).toBe(businessProcessId);
      const duplicateLog = logLines
        .map((line) => JSON.parse(line) as { msg?: string; businessProcessId?: string })
        .find((record) => record.msg === "Duplicate notification request accepted");
      expect(duplicateLog?.businessProcessId).toBe(businessProcessId);

      const conflict = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: "Bearer prototype-token",
          "idempotency-key": idempotencyKey,
        },
        payload: { ...payload, body: "Different message" },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toEqual({
        error: {
          code: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency key was used with a different payload",
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      const status = await app.inject({
        method: "GET",
        url: `/api/v1/notifications/${id}`,
        headers: { authorization: "Bearer prototype-token" },
      });
      expect(status.statusCode).toBe(200);
      expect(status.json().status).toBe("SENT");
      expect(status.json().deliveries).toHaveLength(3);
      expect(
        status
          .json()
          .deliveries.every((delivery: { status: string }) => delivery.status === "SENT"),
      ).toBe(true);
      expect(
        status.json().deliveries.map((delivery: { channel: string }) => delivery.channel),
      ).toEqual(["email", "telegram", "discord"]);
      expect(status.body).not.toContain("discord.example");

      const missingKey = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: { authorization: "Bearer prototype-token" },
        payload,
      });
      expect(missingKey.statusCode).toBe(400);
      expect(missingKey.json()).toEqual({
        error: {
          code: "INVALID_REQUEST",
          message: "Idempotency-Key header is required",
        },
      });

      const invalidPayload = await app.inject({
        method: "POST",
        url: "/api/v1/notifications",
        headers: {
          authorization: "Bearer prototype-token",
          "idempotency-key": randomUUID(),
        },
        payload: {
          channels: ["email"],
          recipients: {},
          body: "Missing recipient and subject",
          priority: "normal",
        },
      });
      expect(invalidPayload.statusCode).toBe(400);
      expect(invalidPayload.json()).toEqual({
        error: {
          code: "INVALID_REQUEST",
          message: "recipients.email is required for email",
        },
      });

      const notFound = await app.inject({
        method: "GET",
        url: `/api/v1/notifications/${randomUUID()}`,
        headers: { authorization: "Bearer prototype-token" },
      });
      expect(notFound.statusCode).toBe(404);
      expect(notFound.json()).toEqual({
        error: {
          code: "NOT_FOUND",
          message: "Notification not found",
        },
      });
    } finally {
      await app.close();
    }
  });
});
