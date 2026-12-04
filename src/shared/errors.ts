export class GatewayError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class DuplicateIdempotencyKeyError extends Error {
  constructor() {
    super("Idempotency key already exists");
  }
}

export class InvalidStatusTransitionError extends Error {
  constructor(entity: "delivery" | "notification", from: string, to: string) {
    super(`Invalid ${entity} status transition: ${from} -> ${to}`);
  }
}
