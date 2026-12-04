import { randomUUID } from "node:crypto";
import type { FastifyLoggerOptions } from "fastify";
import { currentBusinessProcessId } from "./business-process-context.js";

const fallbackBusinessProcessId = randomUUID();

export type AppLoggerStream = NonNullable<FastifyLoggerOptions["stream"]>;

export function createLoggerOptions(stream?: AppLoggerStream) {
  return {
    redact: {
      paths: ["req.headers.authorization", "req.headers.Authorization"],
      censor: "[REDACTED]",
    },
    mixin: () => ({
      businessProcessId: currentBusinessProcessId() ?? fallbackBusinessProcessId,
    }),
    ...(stream ? { stream } : {}),
  };
}
