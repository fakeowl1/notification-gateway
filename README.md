# About

A microservice for multi-channel notifications (Email, Telegram, Discord).

## Prototype

Notification state is stored in PostgreSQL. The queue and provider adapters remain simulated and in-memory: no real messages are sent, and queued work may be lost when the service restarts.

Start the local database with `docker compose up -d postgres`, set `DATABASE_URL=postgresql://notification_gateway:notification_gateway@localhost:5432/notification_gateway` and `SERVICE_BEARER_TOKEN`, then run `npm run build && npm start`. The service creates its schema at startup. Authenticated API requests use `Authorization: Bearer <SERVICE_BEARER_TOKEN>`.

- `POST /api/v1/notifications` with `Idempotency-Key` submits deliveries for `email`, `telegram`, and/or `discord`.
- `GET /api/v1/notifications/:id` returns aggregate and per-channel delivery status.
- `GET /health` and `GET /version` do not require authentication.

For recipients, use `email`, `telegram_chat_id`, and `discord_webhook_url` keys as applicable. The status API intentionally omits the original payload and recipient values.

Example request:

```sh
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

The request returns `202` and a notification `id`; use that ID with the status endpoint. Reusing the idempotency key and payload returns the same ID, while a changed payload returns `409`.
