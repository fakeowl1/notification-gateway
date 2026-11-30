# DEFENSE — Завдання 2: Робочий застосунок

**Що я реалізував:** Реалізував асинхронний gateway для Email, Telegram і Discord із PostgreSQL-станом, BullMQ/Valkey чергою, ідемпотентністю та відстеженням доставок.

**Топ-3, де я «зрізав кути» / знайшов і виправив (проти spec):**
- Замінив in-memory сховище на PostgreSQL-транзакції та перевірку БД.
- Додав `jobId = delivery.id`, компенсацію enqueue-збою та recovery pending-job sweeper.
- Додав N+1-аудитоване завантаження статусу без пер-вузла запитів на доставку та структуровані помилки з redaction/business-process tracing.

**Ключове рішення — які альтернативи зважив і чому обрав (ADR):** Обрав BullMQ/Valkey замість PostgreSQL-черги або RabbitMQ: готові retry/backoff і проста інтеграція з Node.js; PostgreSQL лишається джерелом істини.

**Перевірка (на реально запущеній системі):** `make check` → форматування, lint, typecheck і 5 unit-тестів пройшли; `make test-integration` → 1 HTTP+PostgreSQL інтеграційний тест пройшов; `make smoke` із PostgreSQL/Valkey → `/version` повернув `{"version":"0eefd13"}`. NFR load-тест поки не реалізований.

**Здача:** (а) https://github.com/fakeowl1/notification-gateway/pull/2; (б) цей заповнений DEFENSE.md.
