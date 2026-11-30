import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";

const baseUrl = process.env.LOAD_TEST_URL ?? "http://127.0.0.1:3998";
const token = process.env.SERVICE_BEARER_TOKEN;
const expectedGitSha = process.env.EXPECTED_GIT_SHA;
const targetRps = Number(process.env.LOAD_TARGET_RPS ?? 500);
const durationSeconds = Number(process.env.LOAD_DURATION_SECONDS ?? 10);
const maxP95Ms = Number(process.env.LOAD_MAX_P95_MS ?? 120);

if (!token) throw new Error("SERVICE_BEARER_TOKEN must be set");
if (!Number.isFinite(targetRps) || targetRps <= 0) {
  throw new Error("LOAD_TARGET_RPS must be a positive number");
}
if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
  throw new Error("LOAD_DURATION_SECONDS must be a positive number");
}
if (!Number.isFinite(maxP95Ms) || maxP95Ms <= 0) {
  throw new Error("LOAD_MAX_P95_MS must be a positive number");
}

const versionResponse = await fetch(`${baseUrl}/version`);
if (!versionResponse.ok) {
  throw new Error(`/version returned HTTP ${versionResponse.status}`);
}
const versionInfo = await versionResponse.json();
if (expectedGitSha && versionInfo.version !== expectedGitSha) {
  throw new Error(
    `/version returned ${JSON.stringify(versionInfo.version)}, expected ${expectedGitSha}`,
  );
}

const requestCount = Math.ceil(targetRps * durationSeconds);
const intervalMs = 1000 / targetRps;
const payload = {
  channels: ["email"],
  recipients: { email: "load-test@example.com" },
  subject: "Load test",
  body: "Synthetic request for ingestion load testing.",
  priority: "normal",
};
const latenciesMs = [];
const failures = [];
const requestStarts = [];
const runStartedAt = performance.now();
const requests = [];

for (let index = 0; index < requestCount; index += 1) {
  const scheduledAt = runStartedAt + index * intervalMs;
  const delayMs = scheduledAt - performance.now();
  if (delayMs > 0) await sleep(delayMs);

  const requestStartedAt = performance.now();
  requestStarts.push(requestStartedAt);
  requests.push(
    fetch(`${baseUrl}/api/v1/notifications`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    }).then(async (response) => {
      await response.arrayBuffer();
      latenciesMs.push(performance.now() - requestStartedAt);
      if (response.status !== 202) {
        failures.push(`HTTP ${response.status}`);
      }
    }).catch((error) => {
      failures.push(error instanceof Error ? error.message : String(error));
      latenciesMs.push(performance.now() - requestStartedAt);
    }),
  );
}

await Promise.all(requests);

const sortedLatencies = [...latenciesMs].sort((a, b) => a - b);
const p95Ms = sortedLatencies[Math.ceil(sortedLatencies.length * 0.95) - 1] ?? 0;
const measuredSeconds =
  ((requestStarts.at(-1) ?? runStartedAt) - runStartedAt + intervalMs) / 1000;
const achievedRps = requestCount / measuredSeconds;
const report = {
  version: versionInfo.version,
  targetRps,
  achievedRps: Number(achievedRps.toFixed(2)),
  durationSeconds,
  requests: requestCount,
  failures: failures.length,
  p95Ms: Number(p95Ms.toFixed(2)),
  maxP95Ms,
  passed:
    failures.length === 0 &&
    achievedRps >= targetRps * 0.99 &&
    p95Ms < maxP95Ms,
};

console.log(JSON.stringify(report, null, 2));
if (failures.length > 0) {
  console.error(`First request failures: ${failures.slice(0, 5).join("; ")}`);
}
if (!report.passed) process.exitCode = 1;
