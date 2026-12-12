import Fastify, { LogController } from "fastify";
import { Effect, Layer, ManagedRuntime } from "effect";
import { PrototypeChannelAdapter } from "./adapters/prototype.js";
import type {
  ChannelAdapter,
  DeliveryJob,
  NotificationQueue,
  NotificationRepository,
} from "./core/ports.js";
import { NotificationService } from "./core/notification-service.js";
import {
  AppConfigService,
  ChannelAdaptersService,
  NotificationLoggerService,
  NotificationQueueService,
  NotificationRepositoryService,
  NotificationServiceContext,
} from "./core/dependencies.js";
import { loadConfig, type AppConfig } from "./shared/config.js";
import {
  createBusinessProcessId,
  runWithBusinessProcessId,
} from "./shared/business-process-context.js";
import { createLoggerOptions } from "./shared/logger.js";
import { createComponentLogger, type AppLoggerStream } from "./shared/logger.js";
import type { Channel } from "./shared/types.js";
import { registerApiRoutes } from "./api/routes.js";
import { PostgresNotificationRepository } from "./repositories/postgres-notification-repository.js";
import { BullMqNotificationQueue } from "./queue/bullmq-notification-queue.js";

export interface NotificationRuntime {
  initialize(): Promise<void>;
  notificationService(): NotificationService;
  checkDatabase(): Promise<void>;
  dispose(): Promise<void>;
}

export interface BuildAppOptions {
  config?: AppConfig;
  repository?: NotificationRepository;
  queue?: NotificationQueue;
  adapters?: Partial<Record<Channel, ChannelAdapter>>;
  loggerStream?: AppLoggerStream;
}

export function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: createLoggerOptions(options.loggerStream),
    logController: new LogController({ disableRequestLogging: true }),
  });
  const componentLogger = createComponentLogger(options.loggerStream);
  app.addHook("onRequest", (request, reply, done) => {
    const header = request.headers["x-business-process-id"];
    const businessProcessId = createBusinessProcessId(
      typeof header === "string" ? header : undefined,
    );
    request.headers["x-business-process-id"] = businessProcessId;
    reply.header("x-business-process-id", businessProcessId);
    runWithBusinessProcessId(businessProcessId, done);
  });
  const config = options.config ?? loadConfig();
  const runtime = createNotificationRuntime(
    config,
    options,
    componentLogger,
    (job) => {
      app.log.error(
        {
          notificationId: job.notificationId,
          businessProcessId: job.businessProcessId,
        },
        "Notification job failed unexpectedly",
      );
    },
    (error) => {
      app.log.error(
        { errorName: error instanceof Error ? error.name : "UnknownError" },
        "Failed to recover pending delivery jobs",
      );
    },
  );
  app.addHook("onReady", () => runtime.initialize());
  app.addHook("onClose", () => runtime.dispose());

  app.get("/version", async () => ({ version: config.gitSha }));
  app.get("/health", async () => {
    await runtime.checkDatabase();
    return { status: "ok" };
  });
  registerApiRoutes(app, () => runtime.notificationService(), config);

  app.setErrorHandler((error, request, reply) => {
    const code = error instanceof Error && "code" in error ? String(error.code) : "INTERNAL_ERROR";
    if (code === "IDEMPOTENCY_CONFLICT") {
      app.log.warn({ code }, "Notification request rejected due to idempotency conflict");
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
    app.log.error({ code }, "Notification request failed");
    return reply.code(503).send({
      error: { code: "SERVICE_UNAVAILABLE", message: "Notification service unavailable" },
    });
  });

  return app;
}

function createNotificationRuntime(
  config: AppConfig,
  options: BuildAppOptions,
  logger: ReturnType<typeof createComponentLogger>,
  onQueueError: (job: DeliveryJob) => void,
  onRecoveryError: (error: unknown) => void,
): NotificationRuntime {
  const configLayer = Layer.succeed(AppConfigService)(config);
  const repositoryLayer = Layer.effect(
    NotificationRepositoryService,
    Effect.gen(function* () {
      const currentConfig = yield* AppConfigService;
      const repository = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            options.repository ??
            createPostgresRepository(currentConfig, logger.child({ component: "repository" })),
        ),
        (resource) => Effect.promise(() => resource.close()),
      );
      yield* Effect.tryPromise({
        try: async () => {
          await repository.initialize();
          await repository.checkHealth();
        },
        catch: (cause) => cause,
      });
      return NotificationRepositoryService.of(repository);
    }),
  );
  const queueLayer = Layer.effect(
    NotificationQueueService,
    Effect.gen(function* () {
      const currentConfig = yield* AppConfigService;
      const queue = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            options.queue ??
            createBullMqQueue(
              currentConfig,
              onQueueError,
              logger.child({ component: "delivery-worker" }),
            ),
        ),
        (resource) => Effect.promise(() => resource.close()),
      );
      return NotificationQueueService.of(queue);
    }),
  ).pipe(Layer.provideMerge(configLayer));
  const prototypeAdapter = new PrototypeChannelAdapter();
  const adapters: Record<Channel, ChannelAdapter> = {
    email: options.adapters?.email ?? prototypeAdapter,
    telegram: options.adapters?.telegram ?? prototypeAdapter,
    discord: options.adapters?.discord ?? prototypeAdapter,
  };
  const infrastructureLayer = Layer.mergeAll(
    repositoryLayer.pipe(Layer.provideMerge(configLayer)),
    queueLayer,
    Layer.succeed(ChannelAdaptersService)(adapters),
    Layer.succeed(NotificationLoggerService)(logger.child({ component: "notification-service" })),
  );
  const applicationLayer = NotificationService.layer.pipe(Layer.provideMerge(infrastructureLayer));
  const managedRuntime = ManagedRuntime.make(applicationLayer);
  let notifications: NotificationService | undefined;
  let repository: NotificationRepository | undefined;
  let queue: NotificationQueue | undefined;
  let recoveryTimer: ReturnType<typeof setInterval> | undefined;

  return {
    async initialize() {
      const resources = await managedRuntime.runPromise(
        Effect.gen(function* () {
          return {
            notifications: yield* NotificationServiceContext,
            repository: yield* NotificationRepositoryService,
            queue: yield* NotificationQueueService,
          };
        }),
      );
      notifications = resources.notifications;
      repository = resources.repository;
      queue = resources.queue;
      const notificationService = resources.notifications;
      queue.setProcessor((job) => notificationService.processDelivery(job));
      await queue.initialize();
      await notificationService.recoverPendingDeliveries();
      recoveryTimer = setInterval(() => {
        void notificationService.recoverPendingDeliveries().catch(onRecoveryError);
      }, 30_000);
      recoveryTimer.unref();
    },
    notificationService() {
      if (!notifications) throw new Error("Notification runtime is not initialized");
      return notifications;
    },
    checkDatabase() {
      if (!repository) throw new Error("Notification runtime is not initialized");
      return repository.checkHealth();
    },
    async dispose() {
      if (recoveryTimer) clearInterval(recoveryTimer);
      return managedRuntime.dispose();
    },
  };
}

function createPostgresRepository(
  config: AppConfig,
  logger: ReturnType<typeof createComponentLogger>,
): PostgresNotificationRepository {
  if (!config.postgresUrl) {
    throw new Error("DATABASE_URL must be configured");
  }
  return new PostgresNotificationRepository(config.postgresUrl, logger);
}

function createBullMqQueue(
  config: AppConfig,
  onQueueError: (job: DeliveryJob) => void,
  logger: ReturnType<typeof createComponentLogger>,
): BullMqNotificationQueue {
  if (!config.valkeyUrl) {
    throw new Error("VALKEY_URL must be configured");
  }
  return new BullMqNotificationQueue(config.valkeyUrl, onQueueError, logger);
}
