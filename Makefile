.PHONY: install format check check-deps test-unit test-integration test-e2e test-mutation mutation test-load test migrate update-data build-indexes build run smoke clean

GIT_SHA := $(shell git rev-parse --short HEAD 2>/dev/null || echo "dev")

install:
	npm ci

format:
	npm run format

check:
	npm run check

check-deps:
	npm run check-deps

test-unit:
	npm test

test-mutation:
	npm run test:mutation

mutation: test-mutation

test-integration:
	@set -eu; \
	cleanup() { docker compose stop postgres valkey >/dev/null 2>&1 || true; }; \
	trap cleanup EXIT; \
	docker compose up -d postgres valkey >/dev/null; \
	ready=0; \
	for i in $$(seq 1 30); do \
		if docker compose exec -T postgres pg_isready -U notification_gateway -d notification_gateway >/dev/null 2>&1 && \
			docker compose exec -T valkey valkey-cli -p 6379 ping 2>/dev/null | grep -q PONG; then \
			ready=1; break; \
		fi; \
		sleep 1; \
	done; \
	if [ "$$ready" -ne 1 ]; then echo "PostgreSQL or Valkey did not become ready" >&2; exit 1; fi; \
	DATABASE_URL='postgresql://notification_gateway:notification_gateway@localhost:55432/notification_gateway' \
	VALKEY_URL='redis://localhost:56379' \
	SERVICE_BEARER_TOKEN='integration-test-token' \
	npx vitest run src/integration.test.ts

test-load: build
	@set -eu; \
	docker compose up -d postgres valkey >/dev/null; \
	app_pid=; \
	log_file=$$(mktemp); \
	cleanup() { \
		if [ -n "$$app_pid" ]; then kill "$$app_pid" 2>/dev/null || true; wait "$$app_pid" 2>/dev/null || true; fi; \
		docker compose stop postgres valkey >/dev/null 2>&1 || true; \
		rm -f "$$log_file"; \
	}; \
	trap cleanup EXIT; \
	ready=0; \
	for i in $$(seq 1 30); do \
		if docker compose exec -T postgres pg_isready -U notification_gateway -d notification_gateway >/dev/null 2>&1 && docker compose exec -T valkey valkey-cli ping >/dev/null 2>&1; then ready=1; break; fi; \
		sleep 1; \
	done; \
	if [ "$$ready" -ne 1 ]; then echo "PostgreSQL or Valkey did not become ready" >&2; exit 1; fi; \
	GIT_SHA=$(GIT_SHA) PORT=3998 DATABASE_URL='postgresql://notification_gateway:notification_gateway@localhost:55432/notification_gateway' VALKEY_URL='redis://localhost:56379' SERVICE_BEARER_TOKEN='load-test-token' node dist/index.js >"$$log_file" 2>&1 & \
	app_pid=$$!; \
	ready=0; \
	for i in $$(seq 1 30); do \
		if curl --fail --silent http://127.0.0.1:3998/health >/dev/null; then ready=1; break; fi; \
		sleep 1; \
	done; \
	if [ "$$ready" -ne 1 ]; then cat "$$log_file" >&2; echo "Application did not become ready" >&2; exit 1; fi; \
	LOAD_TEST_URL='http://127.0.0.1:3998' EXPECTED_GIT_SHA=$(GIT_SHA) SERVICE_BEARER_TOKEN='load-test-token' node scripts/test-load.mjs

test-e2e: test-integration

test: test-unit test-e2e

migrate:
	npm run migrate

update-data:
	npm run update-data

build-indexes:
	npm run build-indexes

build:
	npm run build

run: build
	GIT_SHA=$(GIT_SHA) node dist/index.js

smoke: build
	@docker compose up -d postgres valkey >/dev/null; \
	trap 'kill $$pid 2>/dev/null || true; docker compose stop postgres valkey >/dev/null 2>&1 || true' EXIT; \
	GIT_SHA=$(GIT_SHA) PORT=3999 DATABASE_URL='postgresql://notification_gateway:notification_gateway@localhost:55432/notification_gateway' VALKEY_URL='redis://localhost:56379' SERVICE_BEARER_TOKEN='smoke-token' node dist/index.js & \
	pid=$$!; sleep 1; \
	out=$$(curl -s localhost:3999/version); \
	kill $$pid; \
	echo "$$out"; \
	echo "$$out" | grep -q '"version":"$(GIT_SHA)"'

clean:
	rm -rf dist
