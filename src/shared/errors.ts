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
