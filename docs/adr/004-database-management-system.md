---
status: "proposed"
date: 2026-11-29
decision-makers: Roman
---

# Selection of Primary Database Management System for Multi-Channel Notification Microservice

## Context and Problem Statement

The notification microservice must reliably dispatch, track, and retry messages across heterogeneous channels (Email, Telegram, Discord). It requires persistent storage for notification templates, delivery logs, idempotency keys, and potentially a transactional outbox or job queue to survive worker restarts. This decision affects the persistence layer, worker concurrency model, deployment topology, and local development workflow.

## Decision Drivers

- **Write concurrency and queue locking:** Ability to safely claim and update pending notification jobs across one or multiple worker instances without race conditions or duplicate sends.
- **Heterogeneous payload storage:** Efficient storage and querying of channel-specific metadata (e.g., Email SMTP headers/attachments, Telegram `chat_id`/inline keyboards, Discord webhooks/embeds).
- **Operational and deployment overhead:** Complexity of provisioning, backing up, and maintaining the database in production and local environments.
- **Reliability and idempotency:** Strong ACID guarantees to prevent lost notifications or duplicate dispatches during retries and crashes.
- **Horizontal scaling path:** Ability to scale the microservice beyond a single container or node if notification volume grows.

## Considered Options

- PostgreSQL
- MariaDB
- SQLite

## Decision Outcome

Chosen option: "PostgreSQL", because it provides native support for partial indexes (useful for efficiently querying active or failed notification records) and strong ACID guarantees for reliable delivery tracking and idempotency.

### Consequences

- **Good, because** partial indexes keep index sizes small and queries fast for filtered notification states, while strict ACID compliance ensures consistent delivery logs and prevents duplicate dispatches.
- **Neutral, because** built-in DB-queue capabilities (`SKIP LOCKED`, `LISTEN/NOTIFY`) and external connection pooling (e.g., PgBouncer) are available if needed later, though queuing is currently handled separately by BullMQ.
- **Bad, because** it requires provisioning, running, and maintaining a separate database server (or managed instance) in both local and production environments.

### Confirmation

- Verify PostgreSQL migrations, partial index usage (via `EXPLAIN`), and ACID/idempotency constraints pass integration tests in CI.
- Run a concurrency smoke test with BullMQ workers dispatching Email, Telegram, and Discord payloads to confirm zero duplicate sends and accurate delivery state persistence in PostgreSQL.

## Pros and Cons of the Options

### PostgreSQL

- **Good, because** native `JSONB` with GIN indexing cleanly handles and queries varied Email, Telegram, and Discord payloads without rigid schema changes.
- **Good, because** `SELECT ... FOR UPDATE SKIP LOCKED` is mature and well-suited for building a reliable transactional outbox or DB-backed job queue with multiple concurrent workers.
- **Good, because** built-in `LISTEN/NOTIFY` can wake workers immediately on new notification inserts, reducing polling overhead.
- **Good, because** strict SQL standards compliance, partial indexes (e.g., indexing only `status = 'pending'`), and strong ACID guarantees fit idempotency and audit logging well.
- **Bad, because** it requires running and managing a separate database server or managed service, adding operational and memory overhead compared to an embedded database.
- **Bad, because** connection pooling (e.g., PgBouncer) is typically needed at higher concurrency due to its process-per-connection architecture.

### MariaDB

- **Good, because** it supports `SKIP LOCKED` (since 10.6) and InnoDB row-level locking, enabling multi-worker queue processing and high write throughput.
- **Good, because** it uses a thread-per-connection model that generally handles many short-lived connections with lower memory overhead than PostgreSQL without an external pooler.
- **Good, because** it is widely supported by hosting providers, ORMs, and existing MySQL-compatible tooling.
- **Bad, because** its `JSON` type is an alias for `LONGTEXT` with validation rather than a binary format; indexing nested channel metadata requires creating virtual/generated columns.
- **Bad, because** it lacks native partial indexes and a built-in `LISTEN/NOTIFY` equivalent, making event-driven worker wakeups reliant on polling or an external broker.
- **Bad, because** it still requires managing a separate database server or managed instance.

### SQLite

- **Good, because** it is embedded (zero separate server, zero network latency, single-file backups), making local setup and single-node deployment trivial.
- **Good, because** in WAL (Write-Ahead Logging) mode, it delivers very fast reads and respectable single-writer throughput for low-to-moderate notification volumes.
- **Good, because** modern versions include solid `JSON1` functions and generated columns for inspecting channel payloads.
- **Bad, because** it enforces a single-writer lock; scaling the microservice horizontally across multiple containers or nodes is not natively supported without third-party replication layers (e.g., LiteFS, Turso/libSQL).
- **Bad, because** it lacks `SELECT ... FOR UPDATE SKIP LOCKED`, making concurrent multi-worker job claiming harder to implement without lock contention (`SQLITE_BUSY`).
- **Bad, because** persistent local disk storage is required on the host/container, which complicates stateless container orchestration (e.g., Kubernetes, ephemeral PaaS instances).
