import Fastify, { LogController } from "fastify";
import { PrototypeChannelAdapter } from "./adapters/prototype.js";
import type { ChannelAdapter, NotificationQueue, NotificationRepository } from "./core/ports.js";
import { NotificationService } from "./core/notification-service.js";
import { loadConfig, type AppConfig } from "./shared/config.js";
import type { Channel } from "./shared/types.js";
import { registerApiRoutes } from "./api/routes.js";
import { PostgresNotificationRepository } from "./repositories/postgres-notification-repository.js";
import { InMemoryNotificationQueue } from "./queue/in-memory-queue.js";

export interface BuildAppOptions {
  config?: AppConfig;
  repository?: NotificationRepository;
  queue?: NotificationQueue;
  adapters?: Partial<Record<Channel, ChannelAdapter>>;
}

export function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: { redact: ["req.headers.authorization"] },
    logController: new LogController({ disableRequestLogging: true }),
  });
  const config = options.config ?? loadConfig();
  const repository = options.repository ?? createPostgresRepository(config);
  const queue =
    options.queue ??
    new InMemoryNotificationQueue((job) => {
      app.log.error(
        { businessProcessId: job.businessProcessId, notificationId: job.notificationId },
        "Notification job failed unexpectedly",
      );
    });
  const prototypeAdapter = new PrototypeChannelAdapter();
  const adapters: Record<Channel, ChannelAdapter> = {
    email: options.adapters?.email ?? prototypeAdapter,
    telegram: options.adapters?.telegram ?? prototypeAdapter,
    discord: options.adapters?.discord ?? prototypeAdapter,
  };
  const notifications = new NotificationService(repository, queue, adapters);
  app.addHook("onReady", () => repository.initialize());
  app.addHook("onClose", () => repository.close());
  if (queue instanceof InMemoryNotificationQueue) {
    queue.setProcessor((job) => notifications.processDelivery(job));
    app.addHook("onClose", async () => queue.close());
  }

  app.get("/version", async () => ({ version: config.gitSha }));
  app.get("/health", async () => {
    await repository.checkHealth();
    return { status: "ok" };
  });
  registerApiRoutes(app, notifications, config);

  app.setErrorHandler((error, request, reply) => {
    const businessProcessId = request.headers["x-business-process-id"];
    const code = error instanceof Error && "code" in error ? String(error.code) : "INTERNAL_ERROR";
    if (code === "IDEMPOTENCY_CONFLICT") {
      app.log.warn(
        { businessProcessId, code },
        "Notification request rejected due to idempotency conflict",
      );
      return reply.code(409).send({
        error: {
          code,
          message:
            error instanceof Error
              ? error.message
              : "Idempotency key was used with a different payload",
        },
      });
    }
    if (code === "INVALID_REQUEST" || (error as { statusCode?: number }).statusCode === 400) {
      return reply.code(400).send({
        error: {
          code: "INVALID_REQUEST",
          message:
            code === "INVALID_REQUEST" && error instanceof Error
              ? error.message
              : "Invalid request",
        },
      });
    }
    app.log.error({ businessProcessId, code }, "Notification request failed");
    return reply.code(503).send({
      error: { code: "SERVICE_UNAVAILABLE", message: "Notification service unavailable" },
    });
  });

  return app;
}

function createPostgresRepository(config: AppConfig): PostgresNotificationRepository {
  if (!config.postgresUrl) {
    throw new Error("DATABASE_URL must be configured");
  }
  return new PostgresNotificationRepository(config.postgresUrl);
}
