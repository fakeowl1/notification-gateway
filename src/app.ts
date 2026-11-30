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
  NotificationQueueService,
  NotificationRepositoryService,
  NotificationServiceContext,
} from "./core/dependencies.js";
import { loadConfig, type AppConfig } from "./shared/config.js";
import type { Channel } from "./shared/types.js";
import { registerApiRoutes } from "./api/routes.js";
import { PostgresNotificationRepository } from "./repositories/postgres-notification-repository.js";
import { InMemoryNotificationQueue } from "./queue/in-memory-queue.js";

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
}

export function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: { redact: ["req.headers.authorization"] },
    logController: new LogController({ disableRequestLogging: true }),
  });
  const config = options.config ?? loadConfig();
  const runtime = createNotificationRuntime(config, options, (job) => {
    app.log.error(
      { businessProcessId: job.businessProcessId, notificationId: job.notificationId },
      "Notification job failed unexpectedly",
    );
  });
  app.addHook("onReady", () => runtime.initialize());
  app.addHook("onClose", () => runtime.dispose());

  app.get("/version", async () => ({ version: config.gitSha }));
  app.get("/health", async () => {
    await runtime.checkDatabase();
    return { status: "ok" };
  });
  registerApiRoutes(app, () => runtime.notificationService(), config);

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

function createNotificationRuntime(
  config: AppConfig,
  options: BuildAppOptions,
  onQueueError: (job: DeliveryJob) => void,
): NotificationRuntime {
  const configLayer = Layer.succeed(AppConfigService)(config);
  const repositoryLayer = Layer.effect(
    NotificationRepositoryService,
    Effect.gen(function* () {
      const currentConfig = yield* AppConfigService;
      const repository = yield* Effect.acquireRelease(
        Effect.sync(() => options.repository ?? createPostgresRepository(currentConfig)),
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
      const queue = yield* Effect.acquireRelease(
        Effect.sync(() => options.queue ?? new InMemoryNotificationQueue(onQueueError)),
        (resource) =>
          Effect.sync(() => {
            if (resource instanceof InMemoryNotificationQueue) resource.close();
          }),
      );
      return NotificationQueueService.of(queue);
    }),
  );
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
  );
  const applicationLayer = NotificationService.layer.pipe(Layer.provideMerge(infrastructureLayer));
  const managedRuntime = ManagedRuntime.make(applicationLayer);
  let notifications: NotificationService | undefined;
  let repository: NotificationRepository | undefined;
  let queue: NotificationQueue | undefined;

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
      if (queue instanceof InMemoryNotificationQueue) {
        queue.setProcessor((job) => notificationService.processDelivery(job));
      }
    },
    notificationService() {
      if (!notifications) throw new Error("Notification runtime is not initialized");
      return notifications;
    },
    checkDatabase() {
      if (!repository) throw new Error("Notification runtime is not initialized");
      return repository.checkHealth();
    },
    dispose() {
      return managedRuntime.dispose();
    },
  };
}

function createPostgresRepository(config: AppConfig): PostgresNotificationRepository {
  if (!config.postgresUrl) {
    throw new Error("DATABASE_URL must be configured");
  }
  return new PostgresNotificationRepository(config.postgresUrl);
}
