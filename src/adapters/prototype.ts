import { randomUUID } from "node:crypto";
import type { ChannelAdapter } from "../core/ports.js";
import type { Channel, NotificationPayload } from "../shared/types.js";

export class PrototypeChannelAdapter implements ChannelAdapter {
  async send(
    _payload: NotificationPayload,
    channel: Channel,
  ): Promise<{ providerMessageId: string }> {
    return { providerMessageId: `${channel}-${randomUUID()}` };
  }
}
