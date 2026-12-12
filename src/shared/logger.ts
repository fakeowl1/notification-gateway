import { randomUUID } from "node:crypto";
import type { FastifyLoggerOptions } from "fastify";
import pino, { type Logger } from "pino";
import { currentBusinessProcessId } from "./business-process-context.js";

const fallbackBusinessProcessId = randomUUID();

export type AppLoggerStream = NonNullable<FastifyLoggerOptions["stream"]>;
export type AppLogger = Pick<Logger, "info" | "warn" | "error">;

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

export function createComponentLogger(stream?: AppLoggerStream): Logger {
  return stream ? pino(createLoggerOptions(), stream) : pino(createLoggerOptions());
}
