---
status: "proposed"
date: 2026-11-29
decision-makers: [TBD]
---

# Selection of Module and Dependency Management Strategy

## Context and Problem Statement

The modules must be wired together cleanly at startup, torn down gracefully on shutdown, and easily swapped for mocks in tests. This decision affects how services declare, receive, and resolve their dependencies across the entire codebase.

## Decision Drivers

- **Testability and isolation:** Ability to swap real external integrations (SMTP, Telegram API, Discord webhooks, PostgreSQL) with stubs or mocks in unit and integration tests.
- **Type safety and compile-time checks:** Detecting missing or mismatched module dependencies at compile time rather than failing at runtime.
- **Lifecycle management:** Clean initialization and graceful shutdown of stateful resources (PostgreSQL connection pools, Redis/BullMQ connections).
- **Explicitness of dependencies:** Making it obvious what each service or adapter depends on without hunting through implementation details.

## Considered Options

- Dependency Injection (DI)
- Context-Register (Service Locator / Registry)
- `AsyncLocalStorage` / `contextvars`
- Effect (`Effect-TS` Context & Layers)

## Decision Outcome

Chosen option: "Effect (`Effect-TS` Context & Layers)", because it fits the microservice's requirements for compile-time dependency verification, structured resource lifecycle management (PostgreSQL and BullMQ), and resilient error/retry handling, while also giving the opportunity to evaluate Effect-TS in a focused real-world service.

### Consequences

- **Good, because** all module dependencies (PostgreSQL repositories, BullMQ, and Email/Telegram/Discord adapters) are tracked in the type system (`R`) and verified at compile time via `Layer`, eliminating runtime wiring bugs.
- **Good, because** built-in `Scope` finalizers, typed errors, and retry schedules directly support graceful shutdown and reliable multi-channel notification delivery.
- **Neutral, because** application services, adapters, and repositories will follow Effect idioms (`Effect.gen`, `Context.Tag`, `Layer`) instead of standard `async/await`, and Effect's native `FiberRef` / structured logger can either replace or complement the `AsyncLocalStorage` setup.
- **Bad, because** Effect-TS has a steeper learning curve and viral adoption model, which may slow initial development ve

### Confirmation

- Run unit tests for core notification services using mock `Layer` implementations for Email, Telegram, Discord, and PostgreSQL repositories to confirm full decoupling.
- Run a startup/shutdown smoke test confirming `Scope` finalizers cleanly close PostgreSQL pools and BullMQ connections on `SIGINT`/`SIGTERM`.

## Pros and Cons of the Options

### Dependency Injection (DI)

- **Good, because** dependencies are explicit in constructors or factory functions, making module contracts clear and unit testing straightforward.
- **Good, because** manual DI (composition root with plain factory functions) requires zero external libraries and gives full compile-time type safety.
- **Good, because** it is a widely understood pattern with minimal onboarding friction.
- **Bad, because** manual wiring at the composition root can grow verbose as the number of channel adapters and services increases.
- **Bad, because** using a DI container framework (e.g., Inversify, TSyringe) introduces decorators, reflection metadata, and runtime resolution errors if bindings are missed.

### Context-Register (Service Locator / Registry)

- **Good, because** it provides a single, simple registry object where modules (repositories, channel adapters) are registered once and fetched anywhere with minimal wiring boilerplate.
- **Good, because** adding a new notification channel or utility is fast without updating multiple constructor signatures.
- **Bad, because** it hides module dependencies inside function bodies (the Service Locator anti-pattern), making it unclear what a service requires until you read its implementation.
- **Bad, because** missing or misnamed registrations typically fail at runtime rather than compile time, and unit tests must manually populate or reset global/shared registry state.

### `AsyncLocalStorage` / `contextvars`

- **Good, because** it eliminates parameter threading and works well for dynamically scoped, per-job or per-request dependencies (e.g., correlation IDs, bound loggers, or per-request DB transactions).
- **Good, because** it uses built-in runtime APIs with minimal setup code.
- **Bad, because** it is poorly suited as a primary mechanism for wiring static application modules (like Email/Telegram/Discord adapters), as it makes the entire dependency graph implicit at runtime.
- **Bad, because** missing context throws runtime errors, unit tests require wrapping executions in a store context, and certain callback-based libraries can drop async context.

### Effect (`Effect-TS` Context & Layers)

- **Good, because** the type system tracks every required dependency (`R` in `Effect<A, E, R>`) and verifies the entire dependency graph at compile time via `Layer`.
- **Good, because** it includes built-in resource lifecycle management (`Scope` / finalizers for graceful DB and Redis shutdown), typed errors, and structured retries—all directly relevant to a notification microservice.
- **Bad, because** it has a steep learning curve and requires the team to learn functional effect-system idioms.
- **Bad, because** it is viral—to get its full benefits, services, repositories, and channel adapters must be written in Effect style rather than standard `async/await`.
