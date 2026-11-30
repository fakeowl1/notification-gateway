import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

const businessProcessContext = new AsyncLocalStorage<string>();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function currentBusinessProcessId(): string | undefined {
  return businessProcessContext.getStore();
}

export function runWithBusinessProcessId<T>(id: string, callback: () => T): T {
  return businessProcessContext.run(id, callback);
}

export function createBusinessProcessId(candidate: string | undefined): string {
  return candidate && uuidPattern.test(candidate) ? candidate : randomUUID();
}
