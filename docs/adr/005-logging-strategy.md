---
status: "proposed"
date: 2026-11-29
decision-makers: Roman
---

# Logging strategy across modules

## Context and Problem Statement

The multi-channel notification microservice processes requests and BullMQ jobs across multiple layers. To trace a notification end-to-end, every log entry must carry a correlation/job ID. Simply tagging logs at the repository level does not provide end-to-end correlation, and manually threading a raw ID string through every function signature is error-prone and noisy. We need a consistent pattern for managing and propagating execution context and bound loggers across modules.

## Decision Drivers

- **End-to-end traceability:** Every log emitted during an HTTP request or BullMQ job-from entry point to channel dispatch and DB persistence—must automatically include the correlation/job ID. **Minimal boilerplate and signature pollution:** Avoid cluttering business logic and repository function signatures with raw tracing parameters.
- **Explicitness and testability:** Keep module dependencies clear so unit and integration tests remain easy to write and reason about.
- **Async boundary safety:** Context must survive async/await chains, promises, retries, and concurrent BullMQ job executions without leaking between jobs.
- **Architectural complexity:** Balance maintainability against the overhead of introducing a DI framework or implicit runtime state.

## Considered Options

- Explicit context object as the first/last argument of application functions
- `AsyncLocalStorage` (single root hook/middleware initializes context; logger reads ID implicitly)
- Commands / DI container injecting a request- or job-scoped bound logger

*(Excluded: Manually passing a raw correlation ID string through all calls; repository-only logger tagging.)*

## Decision Outcome

Chosen option: "`AsyncLocalStorage` (single root hook/middleware initializes context; logger reads ID implicitly)", because it avoids heavy architectural abstractions (such as a Commands/DI container strategy) and eliminates boilerplate across function signatures while still delivering end-to-end correlation across all layers.

### Consequences

- **Good, because** function signatures across services, channel adapters (Email, Telegram, Discord), and PostgreSQL repositories stay clean and free of context-passing boilerplate, requiring only ~30 lines of setup at the entry points and logger layer.
- **Neutral, because** correlation context is initialized once per HTTP request or BullMQ job via a root wrapper and read implicitly by the logger, meaning unit tests asserting on correlation IDs will simply need to execute within an `AsyncLocalStorage.run(...)` wrapper.
- **Bad, because** context becomes implicit runtime state rather than an explicit function parameter, and edge cases with callback-based libraries or connection pools must be monitored to ensure async context is not dropped.

### Confirmation

- Run an integration test executing two concurrent BullMQ jobs (e.g., Email and Telegram) and assert that emitted log lines carry the exact correlation ID of their respective job with zero cross-talk.
- Add a lint rule or code-review checklist item ensuring raw correlation IDs are not manually threaded through domain/repository signatures and that entry points (HTTP middleware, BullMQ worker processor) initialize the chosen context mechanism.

## Pros and Cons of the Options

### Explicit context object as the first/last argument of application functions

- **Good, because** dependencies and context flow are 100% explicit, type-safe, and easy to trace statically without hidden runtime magic.
- **Good, because** unit testing is trivial—pass a mock `ctx` object with a stub logger directly into any function.
- **Good, because** it is immune to Node.js async-context loss across third-party libraries or event emitters.
- **Bad, because** it adds a `ctx` parameter to nearly every service, adapter, and repository signature, creating boilerplate across the codebase.
- **Bad, because** forgetting to forward `ctx` to a helper or nested call silently breaks correlation for that branch.

### `AsyncLocalStorage` (single root hook/middleware initializes context; logger reads ID implicitly)

- **Good, because** it requires minimal code (~30 lines for the store and logger mixin) and zero changes to existing function signatures across services, channel adapters, and repositories.
- **Good, because** a single HTTP middleware and BullMQ worker wrapper automatically cover the entire execution tree.
- **Good, because** it uses a built-in Node.js API (`node:async_hooks`) with no external DI framework required.
- **Bad, because** context becomes implicit ("invisible") state, making it harder to see at a glance what a function depends on.
- **Bad, because** certain callback-based libraries, connection pools, or custom queues can occasionally drop async context if not wrapped carefully.
- **Bad, because** tests that assert on correlation IDs must run inside a `storage.run(...)` wrapper.

### Commands / DI container injecting a request- or job-scoped bound logger

- **Good, because** it keeps function/method signatures clean while keeping dependencies explicit in class/command constructors.
- **Good, because** it scales well if the microservice grows to manage many scoped dependencies (e.g., per-request DB transactions, metrics, feature flags) alongside the logger.
- **Good, because** mocking injected loggers in unit tests is straightforward via constructor injection.
- **Bad, because** it introduces significant architectural boilerplate (container setup, scoped lifecycles, command/handler classes) for what may only be a small microservice.
- **Bad, because** creating a child DI scope per BullMQ job adds lifecycle management complexity and potential memory-leak risks if scopes are not disposed properly.
- **Bad, because** coupling code to a specific DI container makes refactoring or adopting lightweight functional patterns harder.
