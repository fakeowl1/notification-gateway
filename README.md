# About

A microservice for multi-channel notifications (Email, Telegram, Discord).

## Run with Docker

Notification state and dead-letter records are stored in PostgreSQL; delivery jobs are stored in BullMQ/Valkey. The provider adapters remain simulated: no real messages are sent. Delivery is at-least-once, and PostgreSQL reconciliation re-enqueues pending deliveries at startup and periodically.

Build and start the app, PostgreSQL, and Valkey with:

```sh
docker compose up --build -d
```

The API listens at `http://localhost:3000`. For local development, the default bearer token is `local-dev-token`; set `SERVICE_BEARER_TOKEN` before `docker compose up` to override it. The app container waits for healthy PostgreSQL and Valkey, then checks PostgreSQL, initializes its schema, and starts. `GET /health` is also used as the container health check. `docker compose down` stops the services but preserves database volumes; `docker compose down -v` also deletes their data.

To try an authenticated request, set the token and send:

```sh
export SERVICE_BEARER_TOKEN=local-dev-token
curl -i http://localhost:3000/api/v1/notifications \
  -H "Authorization: Bearer $SERVICE_BEARER_TOKEN" \
  -H "Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000" \
  -H "Content-Type: application/json" \
  -d '{
    "channels": ["email", "telegram"],
    "recipients": {"email": "user@example.com", "telegram_chat_id": "123456"},
    "subject": "Deployment finished",
    "body": "Build #42 succeeded.",
    "priority": "normal"
  }'
```

The request returns `202` and a notification `id`; use that ID with the status endpoint. Reusing the idempotency key and payload returns the same ID; a changed payload returns `409`.

## Run the app directly

Start only the dependencies with `docker compose up -d postgres valkey`, set `DATABASE_URL=postgresql://notification_gateway:notification_gateway@localhost:55432/notification_gateway`, `VALKEY_URL=redis://localhost:56379`, and `SERVICE_BEARER_TOKEN`, then run `npm run build && npm start`. Authenticated API requests use `Authorization: Bearer <SERVICE_BEARER_TOKEN>`.

- `POST /api/v1/notifications` with `Idempotency-Key` submits deliveries for `email`, `telegram`, and/or `discord`.
- `GET /api/v1/notifications/:id` returns aggregate and per-channel delivery status.
- `GET /health` and `GET /version` do not require authentication.

For recipients, use `email`, `telegram_chat_id`, and `discord_webhook_url` keys as applicable. The status API intentionally omits the original payload and recipient values.

## Development checks

- `make check` runs formatting, lint, type-checking, and unit tests.
- `make test-integration` starts PostgreSQL and Valkey and tests the HTTP API against PostgreSQL.
- `make smoke` builds and starts the service briefly, then checks `/version`.

## PostgreSQL migrations

Versioned migrations live in `migrations/*.sql`. Apply them with:

```sh
npm run migrate
```

The migration runner acquires a PostgreSQL advisory lock, checks checksums, and applies each pending migration in its own transaction. Container startup runs migrations before the application starts.
