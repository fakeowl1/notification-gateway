# Notification gateway

**Date:** 2026-11-22 | **Status:** Implemented prototype + PostgreSQL integration
**ADRs:** [ADR-001](../docs/adr/001-async-queue-bullmq.md), [ADR-002](../docs/adr/002-duplicate-deliveries.md), [ADR-003](../docs/adr/003-channel-adapter-ports.md), [ADR-004](../docs/adr/004-database-management-system.md), [ADR-005](../docs/adr/005-logging-strategy.md), [ADR-006](../docs/adr/006-manage-dependencies.md)

## What & Why

**What:** Asynchronous microservice that accepts notification requests and delivers them via Email, Telegram, and Discord with per-channel tracking and retries.  
**Why:** Decouples upstream services from slow or rate-limited messaging APIs while preventing duplicate or dropped deliveries.  
**Storage:** PostgreSQL (notification state), Valkey (BullMQ jobs).

## Out of scope

- User preference management, opt-out lists, template visual editors.
- Inbound webhooks, two-way chat replies, SMS/push channels.

## Acceptance Criteria

**Functional**

- [x] **AC-1:** Given a valid request for two or more channels with an `Idempotency-Key`, when `POST /api/v1/notifications` is called, then the service persists one `PENDING` notification and one `QUEUED` delivery per channel and returns `202` with the notification ID.
- [x] **AC-2:** Given the same `Idempotency-Key` and identical payload (same `payload_hash`), then it returns `202` with the existing ID and creates no new deliveries; with a different payload it returns `409`.
- [x] **AC-3:** Given a queued delivery, when the adapter returns `2xx`/provider acceptance, then the delivery becomes `SENT`, `provider_message_id` is stored, and the notification's aggregate status is updated.
- [x] **AC-4:** Given an invalid request to `POST /api/v1/notifications`, then the service returns:
  - `401` for a missing or invalid credential;
  - `400` for an invalid payload or missing `Idempotency-Key`;
  - `503` if PostgreSQL or Valkey is unavailable, with no partial writes.

* [x] **AC-5:** Given a duplicate `POST /api/v1/notifications` request with the same `Idempotency-Key` and a different payload, then the service rejects it with `409 Conflict`, and logs the error.

* [x] **AC-6:** Given a downstream delivery failure or timeout when sending a notification,
      then the service applies the retry policy, updates the notification status on final failure without losing the record, and logs each attempt.

- [x] **AC-7:** Given a running service, when `GET /version` is called, then it returns `200` with the build's git SHA.

- [ ] **AC-8:** Given daily backup schedule policies, the service creates a full backup once every 24 hours.

- [ ] **AC-9:** Given incremental backup schedule policies, the service creates an incremental backup every 4 hours.

- [ ] **AC-10:** Given a restore operation after a failure, the service completes recovery within 1 hour.

- [ ] **AC-11:** Given a data loss incident, data loss does not exceed 8 hours.

**Non-functional**

- [ ] **NFR-1 (Reliability):** Retry up to 5 attempts total with exponential backoff plus jitter (`1s`-`60s`); after the 5th failure mark the delivery `DEAD`, store `last_error`, and emit a dead-letter record.
- [ ] **NFR-2 (Performance):** `p95` ingestion latency under `120 ms` at `500 rps` sustained; `5s` timeout on external API calls.
- [x] **NFR-3 (Security):** Authenticate callers with scoped service bearer tokens; redact bot tokens, SMTP credentials, and webhook URLs from logs and responses (including `last_error`).

* [x] **NFR-4:** Given any `4xx` or `5xx` error during notification processing, then the service returns a structured error response without exposing sensitive data.

* [x] **NFR-5:** Given a log entry emitted by the service during request or background processing, the log entry includes a valid `business-process ID` to trace the workflow end-to-end.

**Verification:** `make test-unit` (AC-3, NFR-1), `make test-integration` (AC-1, AC-2, AC-4), `make test-load` (NFR-2), `make check-deps` (section 4 rules), `make smoke` (AC-5).

## Architecture

| Module         | Responsibility                                                   | Allowed deps             | Why this boundary                    |
| -------------- | ---------------------------------------------------------------- | ------------------------ | ------------------------------------ |
| `api`          | HTTP handlers, auth, validation, idempotency                     | `core`, `shared`         | Isolates transport from domain logic |
| `core`         | Lifecycle, routing, retry policy, ports                          | `shared`                 | Business rules independent of I/O    |
| `repositories` | PostgreSQL access: SQL and transactions                          | `core` (ports), `shared` | Only place that knows the DB         |
| `queue`        | BullMQ + Valkey job enqueueing, lock management, backoff retries | `core`, `shared`         | Decouples delivery from API traffic  |
| `adapters`     | Email, Telegram, Discord clients                                 | `core` (ports), `shared` | Swap SDKs without touching `core`    |
| `shared`       | Config, logger, errors, clock                                    | none                     | Prevents circular imports            |

**Composition root** (`app.ts`, `index.ts`): wires modules together and is the only code that may import all of them; it contains no business logic.
**Interaction:** `api` validates and delegates to `core`, which persists state through `repositories` ports and enqueues jobs through `queue` ports; workers pull jobs and call `adapters` through ports defined in `core`.  
**Forbidden:** `api` -> `adapters`; `adapters` -> other adapters, `queue` or `repositories`; `core` -> external SDKs; only `queue` imports `bullmq`/Valkey client; only `repositories` imports the PostgreSQL driver; `process.env` is read only in `shared/config`. **Enforced by:** `make check-deps` (CI).

| Endpoint                         | Purpose                           | Key codes                         |
| -------------------------------- | --------------------------------- | --------------------------------- |
| `POST /api/v1/notifications`     | Submit multi-channel notification | `202`, `400`, `401`, `409`, `503` |
| `GET /api/v1/notifications/{id}` | Notification + per-channel status | `200`, `401`, `404`, `503`        |
| `GET /health`                    | Liveness/readiness                | `200`, `503`                      |
| `GET /version`                   | Build identity (git SHA)          | `200`                             |

**Request payload** (header `Idempotency-Key: <client-generated UUID>`)

```json
{
  "channels": ["email", "telegram"],
  "recipients": { "email": "user@example.com", "telegram_chat_id": "123456" },
  "subject": "Deploy finished",
  "body": "Build #42 succeeded.",
  "priority": "normal"
}
```

Rules: `channels` is non-empty and a subset of `email|telegram|discord`; each channel needs a matching `recipients` entry; `subject` is required only for `email`; `priority` is `normal|high`. Invalid payload -> `400`. Channel-specific formatting (Markdown/HTML/embeds) is done in adapters, not in the payload. `payload_hash` = SHA-256 of the canonicalized JSON.

## Data & Relations
```mermaid
erDiagram
    NOTIFICATION ||--o{ DELIVERY : "fan-out"
    NOTIFICATION {
        uuid id PK
        string idempotency_key UK
        string payload_hash
        string business_process_id
        jsonb payload
        string status
        timestamp created_at
    }
    DELIVERY {
        uuid id PK
        uuid notification_id FK
        string channel
        string status
        int attempt_count
        timestamp next_attempt_at
        string last_error
        string provider_message_id
    }
```

**Transitions:** notification `PENDING -> PROCESSING -> SENT | PARTIAL_FAILED | FAILED`; delivery `QUEUED -> SENDING -> SENT | RETRYING -> DEAD`. `PENDING -> PROCESSING` happens when the first delivery becomes `SENDING`; the final notification status is set only when all deliveries are terminal (`SENT`/`DEAD`): all `SENT` -> `SENT`, all `DEAD` -> `FAILED`, mixed -> `PARTIAL_FAILED`.

Forbidden: `SENT -> RETRYING`, `DEAD -> SENT`
**Constraints:** unique index on `NOTIFICATION.idempotency_key` (global, so clients must use UUIDs; concurrent requests with one key are resolved by this index, the loser re-reads the existing row); FK `DELIVERY.notification_id -> NOTIFICATION.id`; index on `DELIVERY(notification_id)`. `next_attempt_at` is informational (shown in `GET`); retry scheduling is done by BullMQ in Valkey, not DB polling.

**Critical data:** `Notification` and `Delivery` tables, with the persistent state required to prevent duplicate or lost deliveries.
**Non-critical data:** Cache in Valkey that does not affect the main state and can be safely rebuilt.
**Load & growth:** `Delivery` is expected to have the highest record volume.

## Data Update Scenarios

1. **Happy path:** `POST` commits `NOTIFICATION` (`null -> PENDING`, `payload`, `payload_hash`) and `DELIVERY` rows (`null -> QUEUED`) in one transaction, **then** enqueues one BullMQ job per delivery (`jobId = delivery.id`); worker sets `QUEUED -> SENDING` (and `PENDING -> PROCESSING` for the first one); on success `DELIVERY.status: SENDING -> SENT`, `provider_message_id` is set, and `NOTIFICATION.status` is finalized once all deliveries are terminal.

2. **Failure / retry:** On `429`/`5xx`/timeout, BullMQ delays the job with exponential backoff + jitter (`1s`-`60s`) while the worker updates DB state (`last_error`, `attempt_count: n -> n+1`, `next_attempt_at`, `SENDING -> RETRYING`); on attempt 5 failure, the job goes to failed/DLQ and the delivery becomes `DEAD`; the notification is finalized as `FAILED` or `PARTIAL_FAILED` once all deliveries are terminal.

3. **Infra failure / edge case:** If PostgreSQL is down on `POST`, return `503` with nothing written. If Valkey enqueue fails after commit, a compensating transaction deletes the new rows and `POST` returns `503`; if that also fails, a sweeper re-enqueues `QUEUED` deliveries older than 60s (idempotent thanks to `jobId`). If a worker crashes while `SENDING`, BullMQ lock expiry re-queues the stalled job and the worker sets `SENDING -> RETRYING` (counts as an attempt). A job whose `DELIVERY` row is not yet visible is retried. Delivery is **at-least-once**: a crash after provider acceptance but before `SENT` is saved may produce a duplicate message.

## Risks & Decisions

| Risk                                                  | Impact | Mitigation                                                                    | ADR                  |
| ----------------------------------------------------- | ------ | ----------------------------------------------------------------------------- | --------------------------------------------------- |
| Channel rate limits (`429`) delay urgent alerts       | High   | BullMQ worker concurrency limits and delayed backoff retries                  | [ADR-001](../docs/adr/001-async-queue-bullmq.md)    |
| Duplicate deliveries on network retries               | Med    | `idempotency_key` uniqueness, `provider_message_id`, at-least-once documented | [ADR-002](../docs/adr/002-duplicate-deliveries.md)  |
| Provider payload/formatting drift in Telegram/Discord | Med    | Isolate formatting and error mapping inside channel adapters                  | [ADR-003](../docs/adr/003-channel-adapter-ports.md) |

## Audit

- **PostgreSQL start:** pool is initialized, `SELECT now()` is executed, and schema initialization is completed before requests are accepted.
- **N+1:** status loading executes one notification query plus one delivery query; no list endpoint performs per-item repository calls. Recovery re-enqueues with a single pending-delivery query.
- **Infra failures:** PostgreSQL or Valkey startup failure stops startup; enqueue failure leaves persisted pending deliveries for periodic and startup reconciliation; worker crash is handled by lease expiry.
- **At-least-once:** provider acceptance followed by a crash before the status update may repeat a message; this is documented and client idempotency plus delivery job IDs limit duplicates.

## Continuous integration

- Triggers: Pull requests and pushes to working branches (excluding `main` as a separate trigger).
- Checks: lint, type check, conventional commits, formatting.
- Merge policy: blocked without green CI status via branch protection on `main`.
- Access boundaries: CI runner has no access to `staging`/`prod` databases and no SSH access to deployment/prod hosts; migrations run on container startup.
- Audit: intentional error, failed run, fix, green run; keep logs proof.

## Continuous delivery

- When it runs: After a commit or merge in `main`.
- Where it deploys: Internet-reachable `staging` environment, triggered without SSH from CI and with CI isolated from `staging`/`prod` databases.
- Container boot flow: Separate steps for blocking schema migrations, non-blocking data changes, and index builds on startup (seed kept outside migrations), identical across `staging` and `prod`.
- Zero-downtime and checks: Traffic moves to the new slot only after it is ready (blue-green), while `GET /version` exposes the active commit SHA; save deploy logs as evidence.
