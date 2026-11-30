import { Context } from "effect";
import type { AppConfig } from "../shared/config.js";
import type { Channel } from "../shared/types.js";
import type { ChannelAdapter, NotificationQueue, NotificationRepository } from "./ports.js";
import type { NotificationService } from "./notification-service.js";

export class AppConfigService extends Context.Service<AppConfigService, AppConfig>()(
  "notification-gateway/AppConfig",
) {}

export class NotificationRepositoryService extends Context.Service<
  NotificationRepositoryService,
  NotificationRepository
>()("notification-gateway/NotificationRepository") {}

export class NotificationQueueService extends Context.Service<
  NotificationQueueService,
  NotificationQueue
>()("notification-gateway/NotificationQueue") {}

export class ChannelAdaptersService extends Context.Service<
  ChannelAdaptersService,
  Record<Channel, ChannelAdapter>
>()("notification-gateway/ChannelAdapters") {}

export class NotificationServiceContext extends Context.Service<
  NotificationServiceContext,
  NotificationService
>()("notification-gateway/NotificationService") {}
