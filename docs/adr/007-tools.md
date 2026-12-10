---
status: "accepted"
date: 2026-12-10
decision-makers: Roman
---

# Adopt oxfmt, oxlint, tsc, and Vitest for TypeScript Tooling

## Context and Problem Statement

The TypeScript project needs a consistent toolchain for code formatting, static linting, type-checked compilation, and automated testing across source files, test suites, and CI checks. Standard fragmented setups (such as ESLint with multiple plugins plus Prettier, Jest, or bundler-coupled build steps) often introduce slow feedback loops and heavy configuration overhead. We need a fast, low-maintenance stack that fits TypeScript development and aligns with team familiarity.

## Decision Drivers

- Fast local and CI execution for formatting, linting, building, and testing.
- Simple, low-friction configuration with minimal plugin and boilerplate overhead.
- Familiarity and peer adoption across the team to ease onboarding, reviews, and debugging.
- Reliable TypeScript type checking and test ergonomics.

## Considered Options

- **oxfmt + oxlint + tsc + Vitest** (Oxc formatter and linter, official TypeScript compiler, and Vitest test runner)
- **Prettier + ESLint + tsc + Jest** (traditional JavaScript/TypeScript formatting, linting, compilation, and testing stack)
- **Biome + tsc + Vitest** (unified Rust-based formatter/linter paired with `tsc` and Vitest)

## Decision Outcome

Chosen option: "**oxfmt + oxlint + tsc + Vitest**", because `oxfmt` and `oxlint` provide fast execution and straightforward configuration, while Vitest matches peer familiarity and integrates cleanly with modern TypeScript workflows.

### Consequences

- **Good, because** `oxfmt` and `oxlint` run significantly faster than traditional Prettier and ESLint pipelines while keeping setup lightweight.
- **Good, because** Vitest aligns with peers' existing experience, reducing ramp-up time and friction when writing or reviewing tests.
- **Good, because** `tsc` remains the source of truth for TypeScript type checking and emit behavior.
- **Neutral, because** formatting, linting, type checking, and test execution remain separate commands in scripts and CI rather than a single monolithic runner.
- **Bad, because** `oxfmt` and `oxlint` may have fewer niche community plugins or edge-case rules than mature ESLint/Prettier ecosystems, and `tsc` type checking can still be slower on large codebases.

### Confirmation

- Run `oxfmt --check` (or `oxfmt`), `oxlint`, `tsc --noEmit` (or `tsc`), and `vitest run` in CI and local pre-commit/pre-push checks.
- Verify during code reviews that new packages, test files, and configuration changes pass all four checks without bypassing rules.

## Pros and Cons of the Options

### oxfmt + oxlint + tsc + Vitest

- **Good, because** `oxfmt` and `oxlint` are fast and easy to configure, keeping local feedback loops tight.
- **Good, because** Vitest is popular among peers, making test conventions and debugging easier across contributors.
- **Good, because** `tsc` provides direct, authoritative TypeScript compilation and type verification.
- **Bad, because** specialized ESLint/Prettier plugins may lack direct equivalents or require workarounds.
- **Bad, because** `oxfmt` has evolved rapidly (including `0.x` releases), so pinning versions helps avoid unexpected formatting diffs.

### Prettier + ESLint + tsc + Jest

- **Good, because** offers broad ecosystem maturity, extensive plugin support, and widespread familiarity.
- **Bad, because** ESLint + Prettier setups often require heavier configuration and slower lint/format runs in larger repositories.
- **Bad, because** Jest can require extra configuration for ESM and TypeScript compared to Vitest.

### Biome + tsc + Vitest

- **Good, because** combines formatting and linting into a single fast tool with straightforward setup.
- **Bad, because** lacks the specific `oxfmt` / `oxlint` advantages and may differ in rule set or team preference.
