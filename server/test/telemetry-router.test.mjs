// Telemetry storage (cooldowns, loops, migrations, decay) and multi-objective
// weighted routing (Beta sampling, budgets, preferences).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  ADAPTIVE_TASK_TYPES,
  buildRoutingOverview,
  classifyMaturity,
  normalizePreference,
  PREFERENCE_PROFILES,
  recommendWorkerPool,
  resolveWorkerProfiles,
  sampleBeta,
  VALID_PREFERENCES,
  WORKER_PROFILES,
} from "../lib/router.mjs";
import { classifyBackendError } from "../lib/errors.mjs";
import {
  COOLDOWN_POLICY,
  decayRoutingEntry,
  evaluateCooldownEntry,
  evaluateCooldownMap,
  normalizeTaskType,
  resolveModelKey,
  resolvePoolId,
  ROUTING_HALF_LIFE_MS,
  TelemetryStore,
  VALID_TASK_TYPES,
} from "../lib/telemetry.mjs";
import {
  DAY_MS,
  approx,
  delay,
  localDateKey,
  makeTempDir,
  mulberry32,
  readMetrics,
  writeMockDsh,
} from "./helpers.mjs";

// A constant RNG makes Thompson samples deterministic without mocking the
// sampler, so scoring assertions stay stable across Node versions.
const constRng = () => 0.5;

function healthyPools() {
  return {
    dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
  };
}

test("telemetry.mjs tracks per-model daily stats, token usage, and clears cooldown upon recovery", () => {
  const tmpDir = makeTempDir("orch-telemetry-");
  try {
    const store = new TelemetryStore(path.join(tmpDir, "metrics.json"));
    store.recordCall({
      tool: "codex_run",
      args: { model: "gpt-6.2-sol" },
      ok: true,
      durationMs: 1200,
      usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 250 },
    });
    store.recordCall({
      tool: "dsh_run",
      args: { model: "auto/deepseek-v4.1-flash" },
      ok: false,
      durationMs: 400,
      errorInfo: {
        errorKind: "quota_exhausted",
        backend: "dsh",
        reportBeforeFallback: true,
        message: "HTTP 429 quota exceeded",
      },
    });

    const mid = store.getSummary();
    assert.equal(mid.totalCallsToday, 2);
    assert.equal(mid.todayByModel["codex:gpt-6.2-sol"].inputTokens, 500);
    assert.equal(mid.todayByModel["codex:gpt-6.2-sol"].outputTokens, 250);
    assert.equal(mid.todayByModel["dsh:auto/deepseek-v4.1-flash"].quotaErrors, 1);
    assert.ok(mid.activeCooldowns["dsh:auto/deepseek-v4.1-flash"]);

    // Subsequent successful call clears active cooldown
    store.recordCall({
      tool: "dsh_run",
      args: { model: "auto/deepseek-v4.1-flash" },
      ok: true,
      durationMs: 800,
    });
    const after = store.getSummary();
    assert.equal(after.totalCallsToday, 3);
    assert.equal(after.activeCooldowns["dsh:auto/deepseek-v4.1-flash"], undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("telemetry.mjs enforces per-kind cooldown TTLs, advisory auth errors, task rework, and loop detection", () => {
  const tmpDir = makeTempDir("trihelm-v14-telemetry-");
  try {
    const store = new TelemetryStore(path.join(tmpDir, "metrics.json"));
    const t0 = Date.UTC(2026, 10, 27, 8, 0, 0);

    // 1. rate_limited blocks for 3 min, expires after 3m+1s
    store.recordCall({
      tool: "codex_run",
      args: { model: "gpt-6.2-sol" },
      ok: false,
      now: t0,
      errorInfo: {
        errorKind: "rate_limited",
        backend: "codex",
        reportBeforeFallback: true,
        message: "HTTP 429 too many requests",
      },
    });
    assert.equal(store.checkCooldown("codex_run", { model: "gpt-6.2-sol" }, t0 + 60_000).blocked, true);
    assert.equal(
      store.checkCooldown(
        "codex_run",
        { model: "gpt-6.2-sol" },
        t0 + COOLDOWN_POLICY.rate_limited.ttlMs + 1000
      ).blocked,
      false
    );

    // 2. auth_error is advisory only (never hard-blocks dispatch after re-login)
    store.recordCall({
      tool: "codex_run",
      args: { model: "gpt-6.2-astra" },
      ok: false,
      now: t0,
      errorInfo: {
        errorKind: "auth_error",
        backend: "codex",
        reportBeforeFallback: true,
        message: "401 unauthorized",
      },
    });
    const authCheck = store.checkCooldown("codex_run", { model: "gpt-6.2-astra" }, t0 + 5_000);
    assert.equal(authCheck.blocked, false);
    assert.equal(authCheck.advisory, true);

    // 3. quota_exhausted does NOT increment loop counter even if repeated
    const q1 = store.recordCall({
      tool: "dsh_run",
      args: { taskId: "task-q", model: "deepseek-flash" },
      ok: false,
      now: t0,
      errorInfo: {
        errorKind: "quota_exhausted",
        backend: "dsh",
        reportBeforeFallback: true,
        message: "quota exceeded",
      },
    });
    const q2 = store.recordCall({
      tool: "dsh_run",
      args: { taskId: "task-q", model: "deepseek-flash" },
      ok: false,
      now: t0 + 1000,
      errorInfo: {
        errorKind: "quota_exhausted",
        backend: "dsh",
        reportBeforeFallback: true,
        message: "quota exceeded",
      },
    });
    assert.equal(q1.loopStatus, null);
    assert.equal(q2.loopStatus, null);

    // 4. Same runtime error >= 2 times on a task triggers loopDetected + tracks reworkAttempts
    const e1 = store.recordCall({
      tool: "dsh_run",
      args: { taskId: "task-build", acceptance: "npm test passes" },
      ok: false,
      now: t0 + 2000,
      errorInfo: {
        errorKind: "backend_error",
        backend: "dsh",
        reportBeforeFallback: false,
        message: "Build failed at line 42: Cannot find module foo",
      },
    });
    assert.equal(e1.loopStatus, null);
    assert.equal(e1.taskSummary.attempt, 1);
    assert.equal(e1.taskSummary.reworkAttempts, 0);

    const e2 = store.recordCall({
      tool: "dsh_run",
      args: { taskId: "task-build", acceptance: "npm test passes" },
      ok: false,
      now: t0 + 3000,
      errorInfo: {
        errorKind: "backend_error",
        backend: "dsh",
        reportBeforeFallback: false,
        message: "Build failed at line 99: Cannot find module foo",
      },
    });
    assert.equal(e2.loopStatus?.loopDetected, true);
    assert.equal(e2.loopStatus?.consecutiveFailures, 2);
    assert.equal(e2.taskSummary.attempt, 2);
    assert.equal(e2.taskSummary.reworkAttempts, 1);

    // 5. Success clears active error loop
    const okRec = store.recordCall({
      tool: "dsh_run",
      args: { taskId: "task-build" },
      ok: true,
      now: t0 + 4000,
    });
    assert.equal(okRec.loopStatus, null);
    const summary = store.getSummary(t0 + 5000);
    assert.equal(summary.activeLoops, undefined);
    assert.equal(summary.reworkCallsToday >= 2, true);

    // 6. REJECTED -> successful rework -> REJECTED preserves rejection streak and fires loopDetected; ACCEPTED clears it
    const r1 = store.recordCall({
      tool: "codex_run",
      args: { taskId: "task-review-rework", verdictMode: true, model: "gpt-6.2-sol" },
      ok: true,
      now: t0 + 6000,
      result: { parsedVerdict: { verdict: "REJECTED" } },
    });
    assert.equal(r1.loopStatus, null);
    store.recordCall({
      tool: "dsh_run",
      args: { taskId: "task-review-rework" },
      ok: true,
      now: t0 + 7000,
    });
    const r2 = store.recordCall({
      tool: "codex_run",
      args: { taskId: "task-review-rework", verdictMode: true, model: "gpt-6.2-sol" },
      ok: true,
      now: t0 + 8000,
      result: { parsedVerdict: { verdict: "REJECTED" } },
    });
    assert.equal(r2.loopStatus?.loopDetected, true);
    assert.equal(r2.loopStatus?.reason, "verdict_rejected");
    store.recordCall({
      tool: "codex_run",
      args: { taskId: "task-review-rework", verdictMode: true, model: "gpt-6.2-sol" },
      ok: true,
      now: t0 + 9000,
      result: { parsedVerdict: { verdict: "ACCEPTED" } },
    });
    assert.equal(store.getSummary(t0 + 9500).activeLoops, undefined);

    // 7. DSH provider-aware cooldown isolation + advisory auth_error does NOT erase active quota block
    store.recordCall({
      tool: "dsh_run",
      args: { provider: "prov-a", model: "flash" },
      ok: false,
      now: t0 + 10_000,
      errorInfo: { errorKind: "quota_exhausted", backend: "dsh", reportBeforeFallback: true, message: "quota" },
    });
    assert.equal(store.checkCooldown("dsh_run", { provider: "prov-a", model: "flash" }, t0 + 11_000).blocked, true);
    assert.equal(store.checkCooldown("dsh_run", { provider: "prov-b", model: "flash" }, t0 + 11_000).blocked, false);
    store.recordCall({
      tool: "dsh_run",
      args: { provider: "prov-a", model: "flash" },
      ok: false,
      now: t0 + 12_000,
      errorInfo: { errorKind: "auth_error", backend: "dsh", reportBeforeFallback: true, message: "401" },
    });
    assert.equal(store.checkCooldown("dsh_run", { provider: "prov-a", model: "flash" }, t0 + 13_000).blocked, true);

    // 8. US spelling "canceled" classified as cancelled and never triggers loop; prototype taskIds safe
    const canceledInfo = classifyBackendError("request canceled by client", "dsh_run");
    assert.equal(canceledInfo.errorKind, "cancelled");
    store.recordCall({ tool: "dsh_run", args: { taskId: "task-cancel" }, ok: false, now: t0 + 14_000, errorInfo: canceledInfo });
    const c2 = store.recordCall({ tool: "dsh_run", args: { taskId: "task-cancel" }, ok: false, now: t0 + 15_000, errorInfo: canceledInfo });
    assert.equal(c2.loopStatus, null);

    const protoRec = store.recordCall({ tool: "dsh_run", args: { taskId: "constructor" }, ok: true, now: t0 + 16_000 });
    assert.equal(protoRec.taskSummary.taskId, "constructor");
    const protoRec2 = store.recordCall({ tool: "dsh_run", args: { taskId: "__proto__" }, ok: true, now: t0 + 17_000 });
    assert.equal(protoRec2.taskSummary, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("telemetry v2 metrics.json migrates to v4 without losing daily, cooldowns, tasks, or loops", () => {
  const tmp = makeTempDir("trihelm-v17-migrate-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = Date.now();
    const day = localDateKey(now);
    const legacyTaskId = "legacy-task";
    const legacyLoopKey = `err|task:${legacyTaskId}`;
    fs.writeFileSync(
      metricsFile,
      JSON.stringify(
        {
          version: 2,
          daily: {
            [day]: {
              "dsh:legacy": {
                calls: 2,
                succeeded: 1,
                failed: 1,
                reworkCalls: 0,
                verdictRejections: 0,
                quotaErrors: 0,
                rateLimitErrors: 0,
                authErrors: 0,
                totalDurationMs: 200,
                inputTokens: 10,
                cachedInputTokens: 0,
                outputTokens: 5,
                lastUsedAt: new Date(now).toISOString(),
              },
            },
          },
          cooldowns: {
            "dsh:legacy": {
              errorKind: "rate_limited",
              backend: "dsh",
              tool: "dsh_run",
              blocksDispatch: true,
              message: "legacy cooldown",
              recordedAt: new Date(now).toISOString(),
              expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
            },
          },
          tasks: {
            [legacyTaskId]: {
              taskId: legacyTaskId,
              attempts: 1,
              reworkAttempts: 0,
              verdictRejections: 0,
              totalDurationMs: 100,
              inputTokens: 1,
              outputTokens: 1,
              modelsUsed: ["dsh:legacy"],
              acceptance: null,
              lastTool: "dsh_run",
              lastStatus: "completed",
              createdAt: new Date(now).toISOString(),
              updatedAt: new Date(now).toISOString(),
            },
          },
          loops: {
            [legacyLoopKey]: {
              scopeKey: `task:${legacyTaskId}`,
              reason: "repeated_error",
              fingerprint: "err:legacy",
              consecutiveFailures: 2,
              lastTool: "dsh_run",
              lastModel: "dsh:legacy",
              updatedAt: new Date(now).toISOString(),
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    const migrated = store.readState();
    assert.equal(migrated.version, 4);
    assert.equal(Object.getPrototypeOf(migrated.routingStats), null);
    assert.equal(migrated.daily[day]["dsh:legacy"].calls, 2);
    assert.equal(migrated.cooldowns["dsh:legacy"].errorKind, "rate_limited");
    assert.equal(migrated.tasks[legacyTaskId].attempts, 1);
    assert.equal(migrated.loops[legacyLoopKey].consecutiveFailures, 2);

    // A subsequent write must persist schema v3 and the new routing bucket.
    store.recordCall({
      tool: "dsh_run",
      args: { taskId: "new-task", taskType: "feature" },
      ok: true,
      durationMs: 50,
      now,
    });
    const persisted = readMetrics(metricsFile);
    assert.equal(persisted.version, 4);
    assert.equal(persisted.daily[day]["dsh:legacy"].calls, 2);
    assert.equal(persisted.cooldowns["dsh:legacy"].errorKind, "rate_limited");
    assert.equal(persisted.tasks[legacyTaskId].attempts, 1);
    assert.equal(persisted.loops[legacyLoopKey].consecutiveFailures, 2);
    assert.equal(persisted.routingStats.feature.dsh.samples, 1);
    assert.equal(persisted.routingStats.feature.dsh.alpha, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("normalizeTaskType and resolvePoolId normalise routing keys defensively", () => {
  assert.deepEqual(VALID_TASK_TYPES, [
    "feature",
    "bugfix",
    "test",
    "refactor",
    "large_context",
    "review",
    "general",
  ]);
  assert.equal(normalizeTaskType("  FEATURE "), "feature");
  assert.equal(normalizeTaskType("large_context"), "large_context");
  assert.equal(normalizeTaskType("unknown"), "general");
  assert.equal(normalizeTaskType(undefined, { verdictMode: true }), "review");
  assert.equal(normalizeTaskType(undefined, { tool: "codex_review" }), "review");
  assert.equal(normalizeTaskType(undefined, { tool: "dsh_run" }), "general");
  assert.equal(resolvePoolId("dsh_run"), "dsh");
  assert.equal(resolvePoolId("zcode_run"), "zcode");
  assert.equal(resolvePoolId("codex_review"), "codex");
  assert.equal(resolvePoolId("orchestrator_status"), null);
});
test("routing quality decays by half every 14 days while raw sample counters stay truthful", () => {
  const now = 1_800_000_000_000;
  const entry = {
    alpha: 8,
    beta: 4,
    samples: 12,
    cleanRuns: 10,
    scopeViolations: 2,
    confirmedReworks: 1,
    avgDurationMs: 1234,
    lastUpdatedAt: new Date(now - 14 * DAY_MS).toISOString(),
  };

  const oneHalfLife = decayRoutingEntry(entry, now);
  assert.ok(Math.abs(oneHalfLife.alpha - 4) < 1e-5, "alpha must halve after 14 days");
  assert.ok(Math.abs(oneHalfLife.beta - 2) < 1e-5, "beta must halve after 14 days");
  assert.equal(oneHalfLife.samples, 12);
  assert.equal(oneHalfLife.cleanRuns, 10);
  assert.equal(oneHalfLife.scopeViolations, 2);
  assert.equal(oneHalfLife.confirmedReworks, 1);
  assert.equal(oneHalfLife.avgDurationMs, 1234);

  const twoHalfLives = decayRoutingEntry(entry, now + 14 * DAY_MS);
  assert.ok(Math.abs(twoHalfLives.alpha - 2) < 1e-5);
  assert.ok(Math.abs(twoHalfLives.beta - 1) < 1e-5);
  assert.equal(twoHalfLives.samples, 12);

  const customHalfLife = decayRoutingEntry(entry, now - 7 * DAY_MS, 7 * DAY_MS);
  assert.ok(Math.abs(customHalfLife.alpha - 4) < 1e-5);
  assert.equal(ROUTING_HALF_LIFE_MS, 14 * DAY_MS);

  // The store snapshot applies the same decay without mutating raw counters.
  const tmp = makeTempDir("trihelm-v17-decay-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({ version: 3, routingStats: { feature: { dsh: entry } } }),
      "utf8"
    );
    const store = new TelemetryStore(metricsFile);
    const snapshot = store.getRoutingStatsSnapshot(now);
    assert.ok(Math.abs(snapshot.feature.dsh.alpha - 4) < 1e-5);
    assert.equal(snapshot.feature.dsh.samples, 12);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("quota, rate-limit, auth, and cancel failures never modify routingStats", () => {
  const tmp = makeTempDir("trihelm-v17-pollution-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    const base = Date.now();
    for (const [index, kind] of [
      "quota_exhausted",
      "rate_limited",
      "auth_error",
      "cancelled",
    ].entries()) {
      store.recordCall({
        tool: "dsh_run",
        args: { taskType: "feature", taskId: `pollution-${kind}` },
        ok: false,
        durationMs: 10,
        errorInfo: {
          errorKind: kind,
          backend: "dsh",
          message: `${kind} from backend`,
          reportBeforeFallback: true,
        },
        now: base + index * 1000,
      });
      const snapshot = store.getRoutingStatsSnapshot(base + index * 1000);
      assert.equal(
        snapshot.feature?.dsh,
        undefined,
        `${kind} must never create or modify routingStats`
      );
    }

    const summary = store.getSummary(base + 5000);
    assert.equal(summary.totalCallsToday, 4);
    assert.equal(summary.routingStats.feature?.dsh, undefined);
    // Environment failures still participate in cooldown accounting.
    assert.ok(Object.keys(summary.activeCooldowns).length > 0);

    // A rate-limited retry after a review rejection proves nothing about the
    // author: it must not trigger the confirmed-rework penalty or clear the
    // pending rejection.
    const envMetrics = path.join(tmp, "metrics-env-rework.json");
    const envStore = new TelemetryStore(envMetrics);
    const envNow = base + 10_000;
    envStore.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "env-rework" },
      ok: true,
      durationMs: 50,
      now: envNow,
    });
    envStore.recordCall({
      tool: "codex_review",
      args: { taskId: "env-rework" },
      ok: true,
      result: { parsedVerdict: { verdict: "REJECTED" } },
      now: envNow + 1000,
    });
    const beforeRateLimit = envStore.getRoutingStatsSnapshot(envNow + 1001);
    envStore.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "env-rework" },
      ok: false,
      errorInfo: { errorKind: "rate_limited", backend: "dsh", reportBeforeFallback: true },
      now: envNow + 2000,
    });
    const afterRateLimit = envStore.getRoutingStatsSnapshot(envNow + 2001);
    assert.equal(afterRateLimit.feature.dsh.samples, beforeRateLimit.feature.dsh.samples);
    assert.equal(afterRateLimit.feature.dsh.confirmedReworks, 0);
    assert.ok(afterRateLimit.feature.dsh.beta < 0.001);
    assert.deepEqual(envStore.readState().tasks["env-rework"].pendingRejection, {
      authorPoolId: "dsh",
      authorTaskType: "feature",
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("scope violations penalize beta and increment scopeViolations", () => {
  const tmp = makeTempDir("trihelm-v17-scope-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    const now = Date.now();
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "bugfix", taskId: "scope-task" },
      ok: true,
      durationMs: 400,
      result: {
        scopeAudit: {
          violations: [{ path: "secret/config.js", reason: "forbidden_path" }],
        },
      },
      now,
    });

    let snapshot = store.getRoutingStatsSnapshot(now + 10);
    assert.equal(snapshot.bugfix.dsh.alpha, 0);
    assert.ok(Math.abs(snapshot.bugfix.dsh.beta - 1) < 1e-5);
    assert.equal(snapshot.bugfix.dsh.samples, 1);
    assert.equal(snapshot.bugfix.dsh.scopeViolations, 1);
    assert.equal(snapshot.bugfix.dsh.cleanRuns, 0);
    assert.ok(snapshot.bugfix.dsh.avgDurationMs > 0);

    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "bugfix", taskId: "scope-task-clean" },
      ok: true,
      durationMs: 600,
      result: { scopeAudit: { violations: [] } },
      now: now + 1000,
    });
    snapshot = store.getRoutingStatsSnapshot(now + 1010);
    assert.ok(Math.abs(snapshot.bugfix.zcode.alpha - 1) < 1e-5);
    assert.equal(snapshot.bugfix.zcode.beta, 0);
    assert.equal(snapshot.bugfix.zcode.scopeViolations, 0);
    assert.equal(snapshot.bugfix.zcode.cleanRuns, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("ACCEPTED boosts author alpha; REJECTED waits for a confirmed rework before penalizing", () => {
  const tmp = makeTempDir("trihelm-v17-attribution-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    const now = Date.now();

    // Initial worker turn establishes dsh as the author for task-1.
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "task-1" },
      ok: true,
      durationMs: 100,
      now,
    });
    let snapshot = store.getRoutingStatsSnapshot(now + 1);
    assert.ok(Math.abs(snapshot.feature.dsh.alpha - 1) < 1e-5);
    assert.equal(snapshot.feature.dsh.samples, 1);
    assert.equal(store.readState().tasks["task-1"].authorPoolId, "dsh");
    assert.equal(store.readState().tasks["task-1"].pendingRejection, false);

    // A rejected review sets pendingRejection but does NOT immediately penalize.
    store.recordCall({
      tool: "codex_run",
      args: { taskType: "review", taskId: "task-1", verdictMode: true },
      ok: true,
      durationMs: 200,
      result: { parsedVerdict: { verdict: "REJECTED" } },
      now: now + 1000,
    });
    snapshot = store.getRoutingStatsSnapshot(now + 1001);
    assert.ok(Math.abs(snapshot.feature.dsh.alpha - 1) < 1e-5);
    assert.equal(snapshot.feature.dsh.beta, 0, "rejection alone must not penalize the author");
    assert.equal(snapshot.feature.dsh.confirmedReworks, 0);
    assert.deepEqual(store.readState().tasks["task-1"].pendingRejection, {
      authorPoolId: "dsh",
      authorTaskType: "feature",
    });

    // The subsequent real rework confirms the rejection and penalizes the author.
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "task-1" },
      ok: true,
      durationMs: 120,
      now: now + 2000,
    });
    snapshot = store.getRoutingStatsSnapshot(now + 2001);
    assert.equal(snapshot.feature.dsh.confirmedReworks, 1);
    assert.ok(snapshot.feature.dsh.beta > 0.99, "confirmed rework must increment beta");
    assert.ok(Math.abs(snapshot.feature.dsh.alpha - 2) < 1e-5);
    assert.equal(snapshot.feature.dsh.samples, 2);
    assert.equal(store.readState().tasks["task-1"].pendingRejection, false);

    // ACCEPTED review adds fractional positive confirmation and clears pending.
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "bugfix", taskId: "task-2" },
      ok: true,
      durationMs: 100,
      now: now + 3000,
    });
    store.recordCall({
      tool: "codex_review",
      args: { taskId: "task-2" },
      ok: true,
      durationMs: 200,
      result: { parsedVerdict: { verdict: "ACCEPTED" } },
      now: now + 4000,
    });
    snapshot = store.getRoutingStatsSnapshot(now + 4001);
    assert.ok(Math.abs(snapshot.bugfix.zcode.alpha - 1.5) < 1e-5);
    assert.equal(snapshot.bugfix.zcode.samples, 1);
    assert.equal(snapshot.bugfix.zcode.beta, 0);
    const acceptedTask = store.readState().tasks["task-2"];
    assert.equal(acceptedTask.authorPoolId, "zcode");
    assert.equal(acceptedTask.authorTaskType, "bugfix");
    assert.equal(acceptedTask.pendingRejection, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("router samples Beta deterministically and classifies maturity", () => {
  const first = sampleBeta(2, 5, mulberry32(1234));
  const second = sampleBeta(2, 5, mulberry32(1234));
  assert.ok(first >= 0 && first <= 1);
  assert.equal(first, second);
  assert.equal(classifyMaturity(0), "cold_start");
  assert.equal(classifyMaturity(4), "cold_start");
  assert.equal(classifyMaturity(5), "warming");
  assert.equal(classifyMaturity(14), "warming");
  assert.equal(classifyMaturity(15), "confident");
  assert.equal(classifyMaturity(100), "confident");
});
test("router explores on cold start and converges on a confidently successful pool", () => {
  const pools = {
    dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    cc: { available: true, busyWorkers: 0, maxConcurrency: 3 },
  };

  const cold = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    rng: mulberry32(7),
  });
  assert.equal(cold.mode, "explore");
  assert.ok(["cc", "dsh", "zcode"].includes(cold.recommendedPool));
  assert.equal(cold.recommendedTool, `${cold.recommendedPool}_run`);
  assert.match(cold.reason, /cold start exploration/i);
  assert.equal(cold.candidates.length, 3);
  assert.ok(cold.candidates.every((c) => c.maturity === "cold_start"));

  const routingStats = {
    feature: {
      dsh: {
        alpha: 60,
        beta: 4,
        samples: 30,
        cleanRuns: 28,
        scopeViolations: 2,
        confirmedReworks: 0,
        avgDurationMs: 1000,
      },
      zcode: {
        alpha: 2,
        beta: 20,
        samples: 30,
        cleanRuns: 2,
        scopeViolations: 0,
        confirmedReworks: 0,
        avgDurationMs: 1000,
      },
      cc: {
        alpha: 1,
        beta: 20,
        samples: 30,
        cleanRuns: 1,
        scopeViolations: 0,
        confirmedReworks: 0,
        avgDurationMs: 1000,
      },
    },
  };
  const rng = mulberry32(99);
  for (let i = 0; i < 8; i += 1) {
    const pick = recommendWorkerPool({
      taskType: "feature",
      routingStats,
      poolStates: pools,
      rng,
    });
    assert.equal(pick.recommendedPool, "dsh", "confident dsh must dominate Thompson sampling");
    assert.equal(pick.mode, "exploit");
    assert.match(pick.reason, /confident performance/i);
    assert.equal(pick.candidates[0].recommended, true);
  }
});
test("router prefers ZCode for large_context, skips blocked pools, and yields saturation", () => {
  const pools = {
    dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
  };

  const largeContextStats = {
    large_context: {
      dsh: { alpha: 0, beta: 50, samples: 5 },
      zcode: { alpha: 0, beta: 50, samples: 5 },
    },
  };
  // Explicit fixture: only one pool carries the large_context capability so the
  // boost is deterministic regardless of the shipped WORKER_PROFILES defaults.
  const largeContextProfiles = {
    dsh: {
      ...WORKER_PROFILES.dsh,
      capabilities: { largeContext: false, parallelPool: true },
    },
    zcode: {
      ...WORKER_PROFILES.zcode,
      capabilities: { largeContext: true, parallelPool: true },
    },
  };
  const large = recommendWorkerPool({
    taskType: "large_context",
    routingStats: largeContextStats,
    poolStates: pools,
    profiles: largeContextProfiles,
    rng: mulberry32(11),
  });
  assert.equal(large.recommendedPool, "zcode");
  assert.match(large.reason, /large_context capability/i);

  const cooled = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    activeCooldowns: {
      "dsh:default-dsh": {
        backend: "dsh",
        blocksDispatch: true,
        errorKind: "rate_limited",
        recordedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    },
    rng: mulberry32(21),
  });
  assert.equal(cooled.recommendedPool, "zcode");
  assert.equal(cooled.candidates.find((c) => c.poolId === "dsh").cooldownBlocked, true);
  assert.match(cooled.reason, /cooldown/i);

  const unavailable = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: {
      dsh: { available: false, busyWorkers: 0, maxConcurrency: 3 },
      zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
    rng: mulberry32(31),
  });
  assert.equal(unavailable.recommendedPool, "zcode");

  const allUnavailable = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: {
      dsh: { available: false, busyWorkers: 0, maxConcurrency: 3 },
      zcode: { available: false, busyWorkers: 0, maxConcurrency: 3 },
      cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
  });
  assert.equal(allUnavailable.mode, "unavailable");
  assert.equal(allUnavailable.recommendedPool, null);

  const saturated = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: { alpha: 50, beta: 1, samples: 30 },
        zcode: { alpha: 1, beta: 20, samples: 30 },
      },
    },
    poolStates: {
      dsh: { available: true, busyWorkers: 3, maxConcurrency: 3 },
      zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
    rng: mulberry32(41),
  });
  assert.equal(saturated.recommendedPool, "zcode", "saturated pool must yield to idle capacity");
  assert.equal(saturated.candidates.find((c) => c.poolId === "dsh").saturated, true);
});
test("router supports a custom third worker profile without special cases", () => {
  const profiles = {
    ...WORKER_PROFILES,
    third: {
      id: "third",
      tool: "third_run",
      capabilities: { largeContext: false, parallelPool: true },
      prior: { alpha: 2, beta: 1 },
    },
  };
  const recommendation = recommendWorkerPool({
    taskType: "test",
    routingStats: {
      test: {
        dsh: { alpha: 1, beta: 8, samples: 20 },
        zcode: { alpha: 1, beta: 8, samples: 20 },
        third: { alpha: 80, beta: 1, samples: 40 },
      },
    },
    poolStates: {
      dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      cc: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      third: { available: true, busyWorkers: 0, maxConcurrency: 2 },
    },
    profiles,
    rng: mulberry32(51),
  });
  assert.equal(recommendation.recommendedPool, "third");
  assert.equal(recommendation.recommendedTool, "third_run");
  assert.equal(recommendation.candidates.length, 4);
  assert.ok(recommendation.candidates.some((candidate) => candidate.poolId === "cc"));
  assert.equal(recommendation.mode, "exploit");
});
test("buildRoutingOverview exposes the algorithm, half-life, and all dispatch task types", () => {
  const overview = buildRoutingOverview({
    routingStats: {},
    poolStates: {},
    activeCooldowns: {},
    taskType: "bugfix",
    rng: mulberry32(61),
  });
  assert.equal(overview.algorithm, "thompson_sampling_beta_decay");
  assert.equal(overview.halfLifeDays, 14);
  assert.equal(overview.activeRecommendation.taskType, "bugfix");
  assert.deepEqual(Object.keys(overview.byTaskType), [
    "feature",
    "bugfix",
    "test",
    "refactor",
    "large_context",
    "general",
  ]);
  for (const key of Object.keys(overview.byTaskType)) {
    assert.equal(overview.byTaskType[key].taskType, key);
  }

  const noFocus = buildRoutingOverview({ routingStats: {}, poolStates: {} });
  assert.equal(noFocus.activeRecommendation, undefined);
});
test("cross-pool rate-limited retry preserves the reviewed author and pendingRejection", () => {
  const tmp = makeTempDir("trihelm-v17-crosspool-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    const now = Date.now();
    const taskId = "cross-pool-task";

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 50,
      now,
    });
    store.recordCall({
      tool: "codex_run",
      args: { taskType: "review", taskId, verdictMode: true },
      ok: true,
      result: { parsedVerdict: { verdict: "REJECTED" } },
      now: now + 1_000,
    });
    let state = store.readState();
    assert.equal(state.tasks[taskId].authorPoolId, "dsh");
    assert.deepEqual(state.tasks[taskId].pendingRejection, {
      authorPoolId: "dsh",
      authorTaskType: "feature",
    });

    const before = store.getRoutingStatsSnapshot(now + 1_001);
    // A rate-limited retry on the same pool must not steal authorship, clear
    // the pending rejection, or penalize the author.
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: false,
      errorInfo: {
        errorKind: "rate_limited",
        backend: "dsh",
        reportBeforeFallback: true,
        message: "429 rate limited",
      },
      now: now + 2_000,
    });
    state = store.readState();
    assert.equal(state.tasks[taskId].authorPoolId, "dsh");
    assert.deepEqual(state.tasks[taskId].pendingRejection, {
      authorPoolId: "dsh",
      authorTaskType: "feature",
    });
    const afterFailure = store.getRoutingStatsSnapshot(now + 2_001);
    assert.equal(afterFailure.feature.dsh.samples, before.feature.dsh.samples);
    assert.equal(afterFailure.feature.dsh.confirmedReworks, 0);

    // A clean cross-pool rework confirms the rejection against the original
    // author (dsh), then authorship moves to the pool that actually reworked.
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 75,
      now: now + 3_000,
    });
    state = store.readState();
    assert.equal(state.tasks[taskId].authorPoolId, "zcode");
    assert.equal(state.tasks[taskId].authorTaskType, "feature");
    assert.equal(state.tasks[taskId].pendingRejection, false);
    const afterRework = store.getRoutingStatsSnapshot(now + 3_001);
    assert.equal(afterRework.feature.dsh.confirmedReworks, 1);
    assert.ok(afterRework.feature.dsh.beta > 0.99, "the original dsh author is penalized");
    assert.equal(afterRework.feature.dsh.samples, 1);
    assert.ok(Math.abs(afterRework.feature.zcode.alpha - 1) < 1e-9);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("codex_review never increments reworkAttempts or daily reworkCalls", () => {
  const tmp = makeTempDir("trihelm-v17-review-attempts-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    const now = Date.now();
    const taskId = "review-attempts-task";

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 10,
      now,
    });
    store.recordCall({
      tool: "codex_review",
      args: { taskId },
      ok: true,
      result: { parsedVerdict: { verdict: "REJECTED" } },
      now: now + 1_000,
    });
    let state = store.readState();
    assert.equal(state.tasks[taskId].attempts, 2);
    assert.equal(state.tasks[taskId].implAttempts, 1);
    assert.equal(state.tasks[taskId].reworkAttempts, 0);

    store.recordCall({
      tool: "codex_run",
      args: { taskId, verdictMode: true, taskType: "review" },
      ok: true,
      result: { parsedVerdict: { verdict: "REJECTED" } },
      now: now + 2_000,
    });
    state = store.readState();
    assert.equal(state.tasks[taskId].attempts, 3);
    assert.equal(state.tasks[taskId].implAttempts, 1);
    assert.equal(state.tasks[taskId].reworkAttempts, 0);

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 10,
      now: now + 3_000,
    });
    state = store.readState();
    assert.equal(state.tasks[taskId].attempts, 4);
    assert.equal(state.tasks[taskId].implAttempts, 2);
    assert.equal(state.tasks[taskId].reworkAttempts, 1);
    const key = resolveModelKey("dsh_run", {});
    const bucket = state.daily[localDateKey(now + 3_000)][key];
    assert.equal(bucket.reworkCalls, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("corrupt object fields degrade independently instead of wiping daily history", () => {
  const tmp = makeTempDir("trihelm-v17-corrupt-values-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = Date.now();
    const day = localDateKey(now);
    const anchor = new Date(now).toISOString();
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({
        version: 3,
        daily: {
          [day]: {
            "dsh:healthy": { calls: 5, succeeded: 4, failed: 1, totalDurationMs: 100 },
            "dsh:corrupt": {
              calls: { toString: null },
              succeeded: 2,
              totalDurationMs: { toString: null },
            },
          },
        },
        cooldowns: {
          "dsh:corrupt-cooldown": {
            errorKind: "rate_limited",
            recordedAt: { toString: null },
            expiresAt: { toString: null },
          },
        },
        tasks: {
          corrupt: {
            taskId: "corrupt",
            attempts: { toString: null },
            reworkAttempts: "3",
            pendingRejection: { toString: null },
            authorPoolId: "dsh",
            updatedAt: anchor,
          },
          healthy: { taskId: "healthy", attempts: 2, updatedAt: anchor },
        },
        loops: {
          "err|task:corrupt": { updatedAt: { toString: null }, consecutiveFailures: 2 },
        },
        routingStats: {
          feature: {
            dsh: {
              alpha: { toString: null },
              beta: "2",
              samples: { toString: null },
              lastUpdatedAt: anchor,
            },
            zcode: { alpha: 1, beta: 2, samples: 3, lastUpdatedAt: anchor },
          },
        },
      }),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    let state;
    assert.doesNotThrow(() => {
      state = store.readState();
    });
    assert.equal(state.daily[day]["dsh:healthy"].calls, 5);
    assert.equal(state.daily[day]["dsh:corrupt"].calls, 0);
    assert.equal(state.daily[day]["dsh:corrupt"].succeeded, 2);
    assert.equal(state.tasks.corrupt.attempts, 0);
    assert.equal(state.tasks.corrupt.reworkAttempts, 3);
    assert.equal(state.tasks.corrupt.pendingRejection, false);
    assert.equal(state.tasks.healthy.attempts, 2);
    assert.equal(state.routingStats.feature.dsh.alpha, 0);
    assert.equal(state.routingStats.feature.dsh.beta, 2);
    assert.equal(state.routingStats.feature.dsh.samples, 0);
    assert.equal(state.routingStats.feature.zcode.alpha, 1);
    assert.equal(state.routingStats.feature.zcode.samples, 3);
    assert.doesNotThrow(() => store.getSummary(now));

    assert.doesNotThrow(() => {
      store.recordCall({
        tool: "dsh_run",
        args: { taskType: "feature", taskId: "corrupt" },
        ok: true,
        durationMs: 10,
        now,
      });
    });
    const persisted = readMetrics(metricsFile);
    assert.equal(persisted.daily[day]["dsh:healthy"].calls, 5);
    assert.equal(persisted.tasks.healthy.attempts, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("decay anchor is monotonic and idempotent at the same now", () => {
  const now = 1_800_000_000_000;
  const entry = {
    alpha: 8,
    beta: 4,
    samples: 12,
    cleanRuns: 10,
    scopeViolations: 2,
    confirmedReworks: 1,
    avgDurationMs: 1234.5,
    durationSamples: 3,
    lastUpdatedAt: new Date(now).toISOString(),
  };
  const once = decayRoutingEntry(entry, now);
  const twice = decayRoutingEntry(once, now);
  assert.equal(once.alpha, entry.alpha);
  assert.equal(once.beta, entry.beta);
  assert.equal(once.lastUpdatedAt, new Date(now).toISOString());
  assert.deepEqual(
    { alpha: twice.alpha, beta: twice.beta, lastUpdatedAt: twice.lastUpdatedAt },
    { alpha: once.alpha, beta: once.beta, lastUpdatedAt: once.lastUpdatedAt }
  );

  // Clock rollback must not move the persisted anchor backwards or decay twice.
  const rolledBack = decayRoutingEntry(entry, now - DAY_MS);
  assert.equal(rolledBack.alpha, entry.alpha);
  assert.equal(rolledBack.beta, entry.beta);
  assert.equal(rolledBack.lastUpdatedAt, new Date(now).toISOString());

  const tmp = makeTempDir("trihelm-v17-monotonic-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "monotonic" },
      ok: true,
      durationMs: 10,
      now,
    });
    const anchor = readMetrics(metricsFile).routingStats.feature.dsh.lastUpdatedAt;
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "monotonic" },
      ok: true,
      durationMs: 10,
      now: now - DAY_MS,
    });
    const persisted = readMetrics(metricsFile);
    assert.equal(persisted.routingStats.feature.dsh.lastUpdatedAt, anchor);
    assert.equal(persisted.routingStats.feature.dsh.samples, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("duration EMA keeps float precision and treats zero as an initialized sample", () => {
  const tmp = makeTempDir("trihelm-v17-ema-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "ema-task" },
      ok: true,
      durationMs: 10.25,
      now,
    });
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "ema-task" },
      ok: true,
      durationMs: 20.5,
      now: now + 1_000,
    });
    const raw = store.readState().routingStats.feature.dsh;
    const expected = 10.25 * 0.7 + 20.5 * 0.3;
    assert.ok(Math.abs(raw.avgDurationMs - expected) < 1e-9);
    assert.equal(raw.durationSamples, 2);
    const snapshot = store.getRoutingStatsSnapshot(now + 1_001);
    assert.equal(snapshot.feature.dsh.avgDurationMs, Math.round(expected));

    // A real zero first observation must initialize the EMA; a later 100ms
    // sample must average against it instead of reinitializing to 100.
    const zeroMetrics = path.join(tmp, "metrics-zero.json");
    const zeroStore = new TelemetryStore(zeroMetrics, { routingEmaAlpha: 0.3 });
    zeroStore.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "ema-zero" },
      ok: true,
      durationMs: 0,
      now,
    });
    assert.equal(zeroStore.readState().routingStats.feature.dsh.avgDurationMs, 0);
    assert.equal(zeroStore.readState().routingStats.feature.dsh.durationSamples, 1);
    zeroStore.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "ema-zero" },
      ok: true,
      durationMs: 100,
      now: now + 1_000,
    });
    const zeroRaw = zeroStore.readState().routingStats.feature.dsh;
    assert.ok(Math.abs(zeroRaw.avgDurationMs - 30) < 1e-9);

    const invalidMetrics = path.join(tmp, "metrics-invalid.json");
    const invalidStore = new TelemetryStore(invalidMetrics, { routingEmaAlpha: 0.3 });
    invalidStore.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "ema-invalid" },
      ok: true,
      durationMs: Number.NaN,
      now,
    });
    invalidStore.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "ema-invalid" },
      ok: true,
      durationMs: -5,
      now: now + 1_000,
    });
    const invalidRaw = invalidStore.readState().routingStats.feature.dsh;
    assert.equal(invalidRaw.durationSamples, 0, "non-finite/negative durations must not seed the EMA");
    assert.equal(invalidRaw.avgDurationMs, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("Gamma/Beta sampling is bounded for adversarial RNGs and stable for tiny shapes", () => {
  const makeAdversarialRng = () => {
    let index = 0;
    return () => {
      index += 1;
      return index % 2 === 1 ? Number.EPSILON : 0.5;
    };
  };

  const started = Date.now();
  const capped = sampleBeta(2, 2, makeAdversarialRng(), { maxAttempts: 50 });
  assert.ok(Date.now() - started < 1_000, "the retry cap must terminate immediately");
  assert.ok(Number.isFinite(capped) && capped >= 0 && capped <= 1);
  assert.ok(
    Number.isFinite(sampleBeta(2, 2, makeAdversarialRng(), 25)),
    "a numeric maxAttempts argument is supported"
  );
  assert.ok(
    Number.isFinite(
      sampleBeta(2, 2, () => {
        throw new Error("rng exploded");
      }, { maxAttempts: 10 })
    )
  );

  const tiny = [1, 2, 3, 4, 5].map((seed) => sampleBeta(1e-6, 1e-6, mulberry32(seed)));
  for (const value of tiny) {
    assert.ok(Number.isFinite(value));
    assert.ok(value >= 0 && value <= 1);
  }
  assert.ok(
    tiny.some((value) => value < 0.49 || value > 0.51),
    "tiny shapes must not both underflow and collapse to 0.5"
  );
});
test("router cooldown matching is exact, key-only aware, and expiry checked", () => {
  const pools = {
    dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
  };
  const now = Date.now();
  const future = new Date(now + 60_000).toISOString();
  const past = new Date(now - 60_000).toISOString();
  const defaultKey = resolveModelKey("dsh_run", {});

  const customModel = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    activeCooldowns: {
      "dsh:provider/custom-model": {
        backend: "dsh",
        blocksDispatch: true,
        errorKind: "rate_limited",
        expiresAt: future,
      },
    },
    rng: mulberry32(1),
    now,
  });
  assert.equal(
    customModel.candidates.find((c) => c.poolId === "dsh").cooldownBlocked,
    false,
    "a custom-model cooldown must not hide the healthy default route"
  );

  const keyOnlyCustom = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    activeCooldowns: {
      "dsh:provider/custom-model": {
        blocksDispatch: true,
        errorKind: "rate_limited",
        expiresAt: future,
      },
    },
    rng: mulberry32(5),
    now,
  });
  assert.equal(
    keyOnlyCustom.candidates.find((c) => c.poolId === "dsh").cooldownBlocked,
    false,
    "a key-only custom-model cooldown must not hide the default route either"
  );

  const keyOnly = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    activeCooldowns: {
      [defaultKey]: { blocksDispatch: true, errorKind: "rate_limited", expiresAt: future },
    },
    rng: mulberry32(2),
    now,
  });
  assert.equal(keyOnly.candidates.find((c) => c.poolId === "dsh").cooldownBlocked, true);
  assert.equal(keyOnly.recommendedPool, "zcode");
  assert.equal(keyOnly.mode, "fallback");

  const expired = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    activeCooldowns: {
      [defaultKey]: { blocksDispatch: true, errorKind: "rate_limited", expiresAt: past },
    },
    rng: mulberry32(3),
    now,
  });
  assert.equal(expired.candidates.find((c) => c.poolId === "dsh").cooldownBlocked, false);

  const advisory = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    activeCooldowns: {
      [defaultKey]: { blocksDispatch: false, errorKind: "auth_error", expiresAt: future },
    },
    rng: mulberry32(4),
    now,
  });
  assert.equal(advisory.candidates.find((c) => c.poolId === "dsh").cooldownBlocked, false);

  assert.equal(evaluateCooldownEntry({ expiresAt: past }, now).active, false);
  assert.equal(evaluateCooldownMap({ [defaultKey]: { expiresAt: future } }, defaultKey, now).blocksDispatch, true);
  assert.equal(evaluateCooldownMap({}, defaultKey, now).active, false);
});
test("router reports fallback mode on constraint displacement and allSaturated", () => {
  const now = Date.now();
  const stats = {
    feature: {
      dsh: { alpha: 50, beta: 1, samples: 30 },
      zcode: { alpha: 1, beta: 20, samples: 30 },
    },
  };

  const displaced = recommendWorkerPool({
    taskType: "feature",
    routingStats: stats,
    poolStates: {
      dsh: { available: true, busyWorkers: 3, maxConcurrency: 3 },
      zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
    rng: mulberry32(41),
    now,
  });
  assert.equal(displaced.recommendedPool, "zcode");
  assert.equal(displaced.mode, "fallback");
  assert.equal(displaced.allSaturated, false);
  assert.match(displaced.reason, /saturated/);

  const allSaturated = recommendWorkerPool({
    taskType: "feature",
    routingStats: stats,
    poolStates: {
      dsh: { available: true, busyWorkers: 3, maxConcurrency: 3 },
      zcode: { available: true, busyWorkers: 3, maxConcurrency: 3 },
      cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
    rng: mulberry32(42),
    now,
  });
  assert.equal(allSaturated.mode, "fallback");
  assert.equal(allSaturated.allSaturated, true);
  assert.ok(allSaturated.recommendedPool);
  assert.match(allSaturated.reason, /saturation|queued fallback/i);

  const displacedByAvailability = recommendWorkerPool({
    taskType: "feature",
    routingStats: { feature: { dsh: { alpha: 50, beta: 1, samples: 30 } } },
    poolStates: {
      dsh: { available: false, busyWorkers: 0, maxConcurrency: 3 },
      zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
    rng: mulberry32(44),
    now,
  });
  assert.equal(displacedByAvailability.recommendedPool, "zcode");
  assert.equal(
    displacedByAvailability.candidates.find((c) => c.poolId === "zcode").maturity,
    "cold_start"
  );
  assert.equal(
    displacedByAvailability.mode,
    "fallback",
    "constraint displacement must be fallback even for a cold-start replacement"
  );
  assert.match(displacedByAvailability.reason, /fallback due to constraints/);
});
test("router maturity and general fallback use decayed effective evidence", () => {
  const pools = {
    dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
  };
  const now = Date.now();

  const decayed = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: { alpha: 0.001, beta: 0.001, samples: 30 },
        zcode: { alpha: 30, beta: 1, samples: 30 },
      },
    },
    poolStates: pools,
    rng: mulberry32(51),
    now,
  });
  const dsh = decayed.candidates.find((c) => c.poolId === "dsh");
  assert.equal(dsh.rawSamples, 30);
  assert.ok(dsh.effectiveSamples < 1);
  assert.equal(dsh.maturity, "cold_start", "fully decayed evidence must not stay confident");

  const general = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      general: { dsh: { alpha: 10, beta: 2, samples: 20 } },
    },
    poolStates: pools,
    rng: mulberry32(52),
    now,
  });
  const generalDsh = general.candidates.find((c) => c.poolId === "dsh");
  assert.equal(generalDsh.usedGeneralFallback, true);
  assert.equal(generalDsh.statsSource, "general_fallback");
  assert.equal(generalDsh.rawSamples, 20);
  assert.ok(Math.abs(generalDsh.effectiveSamples - 3.6) < 1e-9);
  assert.equal(generalDsh.maturity, "cold_start");
});
test("review taskType returns the explicit non-adaptive advisory", () => {
  const direct = recommendWorkerPool({ taskType: "review" });
  assert.equal(direct.adaptive, false);
  assert.equal(direct.recommendedPool, null);
  assert.equal(direct.recommendedTool, null);
  assert.equal(direct.mode, "not_applicable");
  assert.equal(
    direct.reason,
    "Review turns follow cross-family verification rules rather than worker-pool Thompson Sampling."
  );

  const overview = buildRoutingOverview({
    taskType: "review",
    routingStats: {},
    poolStates: {},
    rng: mulberry32(61),
  });
  assert.deepEqual(Object.keys(overview.byTaskType), ADAPTIVE_TASK_TYPES);
  assert.equal(overview.activeRecommendation.mode, "not_applicable");
  assert.equal(overview.activeRecommendation.adaptive, false);
  assert.equal(overview.activeRecommendation.recommendedPool, null);
  assert.match(overview.activeRecommendation.reason, /cross-family verification/i);
});
test("backend-reported cancellation never becomes routing evidence or authorship", () => {
  const tmp = makeTempDir("trihelm-v17-backend-cancel-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    const now = Date.now();

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "cancel-1" },
      ok: true,
      durationMs: 20,
      result: { stopReason: "cancelled" },
      now,
    });
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "bugfix", taskId: "cancel-2" },
      ok: true,
      durationMs: 20,
      result: { stopReason: "prompt_stopped" },
      now: now + 1_000,
    });
    let state = store.readState();
    assert.equal(state.routingStats.feature?.dsh, undefined);
    assert.equal(state.routingStats.bugfix?.zcode, undefined);
    assert.equal(state.tasks["cancel-1"].authorPoolId, null);
    assert.equal(state.tasks["cancel-2"].authorPoolId, null);
    assert.equal(state.tasks["cancel-1"].lastStatus, "cancelled");

    // A rejected review binds the dsh author; a backend-stopped zcode retry
    // must leave the rejection pending and unconfirmed.
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "cancel-rework" },
      ok: true,
      durationMs: 20,
      now: now + 2_000,
    });
    store.recordCall({
      tool: "codex_run",
      args: { taskType: "review", taskId: "cancel-rework", verdictMode: true },
      ok: true,
      result: { parsedVerdict: { verdict: "REJECTED" } },
      now: now + 3_000,
    });
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature", taskId: "cancel-rework" },
      ok: true,
      durationMs: 20,
      result: { stopReason: "prompt_stopped" },
      now: now + 4_000,
    });
    state = store.readState();
    assert.equal(state.tasks["cancel-rework"].authorPoolId, "dsh");
    assert.deepEqual(state.tasks["cancel-rework"].pendingRejection, {
      authorPoolId: "dsh",
      authorTaskType: "feature",
    });
    const routing = store.getRoutingStatsSnapshot(now + 4_001);
    assert.equal(routing.feature.dsh.confirmedReworks, 0);
    assert.ok(routing.feature.dsh.beta < 0.001);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("small-shape Beta sampling uses exact Gamma variates with correct variance", () => {
  const sampleCount = 50_000;
  const rng = mulberry32(20260701);
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const value = sampleBeta(0.999999, 1, rng);
    assert.ok(Number.isFinite(value));
    assert.ok(value >= 0 && value <= 1);
    sum += value;
    sumSq += value * value;
  }
  const mean = sum / sampleCount;
  const variance = sumSq / sampleCount - mean * mean;
  const alpha = 0.999999;
  const beta = 1;
  const theoretical =
    (alpha * beta) / ((alpha + beta) ** 2 * (alpha + beta + 1));
  assert.ok(Math.abs(theoretical - 0.08333) < 0.0001, "fixture sanity check");
  assert.ok(
    Math.abs(variance - theoretical) < 0.005,
    `Beta(0.999999, 1) variance ${variance} must track theoretical ${theoretical}`
  );

  const tiny = [];
  for (let seed = 1; seed <= 40; seed += 1) {
    tiny.push(sampleBeta(1e-6, 1e-6, mulberry32(seed)));
  }
  for (const value of tiny) {
    assert.ok(Number.isFinite(value), "subnormal shapes must stay finite");
    assert.ok(value >= 0 && value <= 1, "subnormal shapes must stay in [0, 1]");
  }
  assert.ok(
    tiny.some((value) => Math.abs(value - 0.5) > 1e-9),
    "subnormal shapes must not all collapse to 0.5"
  );
});
test("router exact-key cooldown matches checkCooldown despite mismatched backend metadata", () => {
  const tmp = makeTempDir("trihelm-v17-cooldown-parity-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = Date.now();
    const defaultKey = resolveModelKey("dsh_run", {});
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({
        version: 3,
        cooldowns: {
          [defaultKey]: {
            errorKind: "rate_limited",
            // Stale/mismatched metadata must not let dispatch and the router
            // disagree about the exact default key.
            backend: "zcode",
            blocksDispatch: true,
            recordedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 60_000).toISOString(),
          },
        },
      }),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    const checked = store.checkCooldown("dsh_run", {}, now);
    assert.equal(checked.blocked, true, "dispatch blocks the exact key");

    const recommendation = recommendWorkerPool({
      taskType: "feature",
      routingStats: {},
      poolStates: {
        dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
        zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
        cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
      },
      activeCooldowns: store.readState().cooldowns,
      rng: mulberry32(9),
      now,
    });
    assert.equal(
      recommendation.candidates.find((c) => c.poolId === "dsh").cooldownBlocked,
      checked.blocked,
      "router must agree with checkCooldown for the same exact key"
    );
    assert.equal(recommendation.recommendedPool, "zcode");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("scope-violating retry preserves pendingRejection and the reviewed author", () => {
  const tmp = makeTempDir("trihelm-v17-scope-pending-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    const now = Date.now();
    const taskId = "scope-pending-task";

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 40,
      now,
    });
    store.recordCall({
      tool: "codex_run",
      args: { taskType: "review", taskId, verdictMode: true },
      ok: true,
      result: { parsedVerdict: { verdict: "REJECTED" } },
      now: now + 1_000,
    });

    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 40,
      result: {
        scopeAudit: {
          violations: [{ path: "src/secret.env", reason: "forbidden_path" }],
        },
      },
      now: now + 2_000,
    });

    let state = store.readState();
    assert.equal(
      state.tasks[taskId].authorPoolId,
      "dsh",
      "a scope-violating retry must not steal authorship"
    );
    assert.equal(state.tasks[taskId].authorTaskType, "feature");
    assert.deepEqual(state.tasks[taskId].pendingRejection, {
      authorPoolId: "dsh",
      authorTaskType: "feature",
    });
    let routing = store.getRoutingStatsSnapshot(now + 2_001);
    assert.equal(routing.feature.dsh.confirmedReworks, 0);
    assert.equal(routing.feature.zcode.scopeViolations, 1);

    // Only a clean rework confirms the rejection and moves authorship.
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 40,
      now: now + 3_000,
    });
    state = store.readState();
    assert.equal(state.tasks[taskId].authorPoolId, "zcode");
    assert.equal(state.tasks[taskId].pendingRejection, false);
    routing = store.getRoutingStatsSnapshot(now + 3_001);
    assert.equal(routing.feature.dsh.confirmedReworks, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("legacy review-only task records start implAttempts at zero", () => {
  const tmp = makeTempDir("trihelm-v17-legacy-impl-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = Date.now();
    const anchor = new Date(now).toISOString();
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({
        version: 3,
        tasks: {
          "legacy-review": {
            taskId: "legacy-review",
            attempts: 1,
            verdictRejections: 1,
            lastTool: "codex_review",
            lastStatus: "verdict_rejected",
            updatedAt: anchor,
          },
          "legacy-rejections": {
            taskId: "legacy-rejections",
            attempts: 2,
            verdictRejections: 2,
            lastTool: "codex_run",
            updatedAt: anchor,
          },
          "legacy-normal": {
            taskId: "legacy-normal",
            attempts: 3,
            verdictRejections: 0,
            lastTool: "dsh_run",
            updatedAt: anchor,
          },
        },
      }),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    let state = store.readState();
    assert.equal(state.tasks["legacy-review"].implAttempts, 0);
    assert.equal(state.tasks["legacy-rejections"].implAttempts, 0);
    assert.equal(
      state.tasks["legacy-normal"].implAttempts,
      3,
      "non-review legacy records keep the historical attempts fallback"
    );

    let index = 0;
    for (const taskId of ["legacy-review", "legacy-rejections", "legacy-normal"]) {
      store.recordCall({
        tool: "dsh_run",
        args: { taskType: "feature", taskId },
        ok: true,
        durationMs: 10,
        now: now + index * 1_000,
      });
      index += 1;
    }
    state = store.readState();
    assert.equal(state.tasks["legacy-review"].implAttempts, 1);
    assert.equal(state.tasks["legacy-review"].reworkAttempts, 0);
    assert.equal(state.tasks["legacy-rejections"].implAttempts, 1);
    assert.equal(state.tasks["legacy-rejections"].reworkAttempts, 0);
    assert.equal(state.tasks["legacy-normal"].implAttempts, 4);
    assert.equal(state.tasks["legacy-normal"].reworkAttempts, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("backend stop preserves active cooldowns and execution-error streaks", () => {
  const tmp = makeTempDir("trihelm-v17-backend-stop-state-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = Date.now();
    const defaultKey = resolveModelKey("dsh_run", {});
    const loopKey = "err|task:backend-stop";
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({
        version: 3,
        cooldowns: {
          [defaultKey]: {
            errorKind: "rate_limited",
            backend: "dsh",
            blocksDispatch: true,
            recordedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 60_000).toISOString(),
          },
        },
        loops: {
          [loopKey]: {
            scopeKey: "task:backend-stop",
            reason: "repeated_error",
            fingerprint: "err:boom",
            consecutiveFailures: 3,
            lastTool: "dsh_run",
            lastModel: defaultKey,
            updatedAt: new Date(now).toISOString(),
          },
        },
      }),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    assert.equal(store.checkCooldown("dsh_run", {}, now).blocked, true);

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "backend-stop" },
      ok: true,
      durationMs: 15,
      result: { stopReason: "prompt_stopped" },
      now,
    });

    const state = store.readState();
    assert.ok(
      Object.prototype.hasOwnProperty.call(state.cooldowns, defaultKey),
      "a backend stop must not clear an active cooldown"
    );
    assert.equal(state.loops[loopKey].consecutiveFailures, 3);
    assert.equal(
      state.daily[localDateKey(now)][defaultKey].succeeded,
      0,
      "a backend stop is not a routing success"
    );
    assert.equal(state.daily[localDateKey(now)][defaultKey].failed, 1);
    assert.equal(state.routingStats.feature, undefined);
    assert.equal(state.tasks["backend-stop"].authorPoolId, null);
    assert.equal(state.tasks["backend-stop"].lastStatus, "cancelled");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("malformed cooldown errorKind survives getSummary and prune", () => {
  const tmp = makeTempDir("trihelm-v17-cooldown-errorkind-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = Date.now();
    const defaultKey = resolveModelKey("dsh_run", {});
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({
        version: 3,
        cooldowns: {
          [defaultKey]: {
            errorKind: { toString: null },
            backend: "dsh",
            blocksDispatch: true,
            recordedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 60_000).toISOString(),
          },
        },
      }),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    assert.doesNotThrow(() => store.readState());
    assert.doesNotThrow(() => store.getSummary(now));
    assert.equal(store.checkCooldown("dsh_run", {}, now).blocked, true);
    assert.doesNotThrow(() =>
      evaluateCooldownEntry(
        {
          errorKind: { toString: null },
          recordedAt: new Date(now).toISOString(),
        },
        now
      )
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v3 metrics migrate to v4 preserving every old field and initialising new evidence independently", () => {
  const tmp = makeTempDir("trihelm-v18-migrate-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = 1_800_000_000_000;
    const day = localDateKey(now);
    const anchor = new Date(now).toISOString();
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({
        version: 3,
        daily: {
          [day]: {
            "dsh:healthy": { calls: 5, succeeded: 4, failed: 1, totalDurationMs: 100 },
            "zcode:alt": { calls: 2, succeeded: 2, totalDurationMs: 20 },
            "orchestrator:status": { calls: 9, succeeded: 9, totalDurationMs: 9 },
          },
        },
        tasks: {
          legacy: {
            taskId: "legacy",
            attempts: 2,
            implAttempts: 1,
            reworkAttempts: 0,
            authorPoolId: "dsh",
            authorTaskType: "feature",
            updatedAt: anchor,
          },
        },
        routingStats: {
          feature: {
            dsh: {
              alpha: 9,
              beta: 3,
              samples: 12,
              cleanRuns: 10,
              scopeViolations: 2,
              confirmedReworks: 1,
              avgDurationMs: 1234.5,
              durationSamples: 4,
              lastUpdatedAt: anchor,
            },
            zcode: {
              alpha: 4,
              beta: { toString: null },
              samples: 5,
              cleanRuns: 4,
              directReworks: { toString: null },
              avgEffectiveDurationMs: { toString: null },
              effectiveDurationSamples: "2",
              avgTokens: "not-a-number",
              tokenSamples: 3,
              lastUpdatedAt: anchor,
            },
          },
        },
      }),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    const state = store.readState();
    assert.equal(state.version, 4);
    assert.equal(Object.getPrototypeOf(state.routingStats), null);

    const dsh = state.routingStats.feature.dsh;
    // Every v1.7 field survives untouched.
    assert.equal(dsh.alpha, 9);
    assert.equal(dsh.beta, 3);
    assert.equal(dsh.samples, 12);
    assert.equal(dsh.cleanRuns, 10);
    assert.equal(dsh.scopeViolations, 2);
    assert.equal(dsh.confirmedReworks, 1);
    assert.equal(dsh.avgDurationMs, 1234.5);
    assert.equal(dsh.durationSamples, 4);
    assert.equal(dsh.lastUpdatedAt, anchor);
    // v1.8 fields initialise cleanly.
    assert.equal(dsh.directReworks, 0);
    assert.equal(dsh.avgEffectiveDurationMs, null);
    assert.equal(dsh.effectiveDurationSamples, 0);
    assert.equal(dsh.avgTokens, null);
    assert.equal(dsh.tokenSamples, 0);

    // A corrupt v1.8 field must not wipe the sibling old fields or the other
    // pool entry.
    const zcode = state.routingStats.feature.zcode;
    assert.equal(zcode.alpha, 4);
    assert.equal(zcode.beta, 0);
    assert.equal(zcode.samples, 5);
    assert.equal(zcode.cleanRuns, 4);
    assert.equal(zcode.directReworks, 0);
    assert.equal(zcode.avgEffectiveDurationMs, null);
    assert.equal(zcode.effectiveDurationSamples, 2);
    assert.equal(zcode.avgTokens, null);
    assert.equal(zcode.tokenSamples, 3);

    // todayCallsByPool only aggregates known dispatch prefixes.
    const summary = store.getSummary(now);
    assert.deepEqual(summary.todayCallsByPool, { cc: 0, dsh: 5, zcode: 2, codex: 0 });
    assert.deepEqual(store.getTodayCallsByPool(now), {
      cc: 0,
      dsh: 5,
      zcode: 2,
      codex: 0,
    });
    assert.equal(summary.totalCallsToday, 16);

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "migrated-new" },
      ok: true,
      durationMs: 10,
      now,
    });
    const persisted = readMetrics(metricsFile);
    assert.equal(persisted.version, 4);
    assert.equal(persisted.daily[day]["dsh:healthy"].calls, 5);
    assert.equal(persisted.tasks.legacy.attempts, 2);
    assert.equal(persisted.routingStats.feature.dsh.alpha, 10);
    assert.equal(persisted.routingStats.feature.dsh.samples, 13);
    assert.equal(persisted.routingStats.feature.dsh.directReworks, 0);
    assert.equal(persisted.routingStats.feature.dsh.avgEffectiveDurationMs, 10);
    assert.equal(persisted.routingStats.feature.dsh.effectiveDurationSamples, 1);

    const snapshot = store.getRoutingStatsSnapshot(now);
    assert.equal(snapshot.feature.dsh.directReworks, 0);
    assert.equal(snapshot.feature.dsh.avgEffectiveDurationMs, 10);
    assert.equal(snapshot.feature.dsh.effectiveDurationSamples, 1);
    assert.equal(snapshot.feature.dsh.avgTokens, null);
    assert.equal(snapshot.feature.dsh.tokenSamples, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("direct controller rework penalises the previous author by 0.75 and increments directReworks", () => {
  const tmp = makeTempDir("trihelm-v18-direct-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();
    const taskId = "direct-rework-task";

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 100,
      now,
    });
    let snapshot = store.getRoutingStatsSnapshot(now + 1);
    assert.equal(snapshot.feature.dsh.beta, 0);
    assert.equal(snapshot.feature.dsh.directReworks, 0);
    assert.equal(snapshot.feature.dsh.avgEffectiveDurationMs, 100);
    assert.equal(snapshot.feature.dsh.effectiveDurationSamples, 1);
    assert.equal(store.readState().tasks[taskId].implAttempts, 1);

    // A second clean implementation turn without a reviewer rejection is a
    // controller-driven rework. The pool that authored the previous attempt
    // is penalised; the pool doing the rework is not.
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 150,
      usage: { input_tokens: 10, output_tokens: 20 },
      now: now + 1_000,
    });
    snapshot = store.getRoutingStatsSnapshot(now + 1_001);
    assert.equal(snapshot.feature.dsh.directReworks, 1);
    approx(snapshot.feature.dsh.beta, 0.75, 1e-9, "dsh beta");
    approx(snapshot.feature.dsh.alpha, 1, 1e-5, "dsh alpha");
    assert.equal(snapshot.feature.zcode.directReworks, 0);
    assert.equal(snapshot.feature.zcode.beta, 0);
    approx(snapshot.feature.zcode.alpha, 1, 1e-5, "zcode alpha");
    assert.equal(snapshot.feature.zcode.avgEffectiveDurationMs, 250);
    assert.equal(snapshot.feature.zcode.avgTokens, 30);

    const task = store.readState().tasks[taskId];
    assert.equal(task.authorPoolId, "zcode");
    assert.equal(task.implAttempts, 2);
    assert.equal(task.reworkAttempts, 1);
    assert.equal(task.implDurationMs, 250);

    // One more controller rework keeps accumulating lighter penalties.
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 50,
      now: now + 2_000,
    });
    snapshot = store.getRoutingStatsSnapshot(now + 2_001);
    assert.equal(snapshot.feature.zcode.directReworks, 1);
    approx(snapshot.feature.zcode.beta, 0.75, 1e-9, "zcode beta");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("retrying after quota/rate-limit/cancel failures never triggers direct rework", () => {
  const tmp = makeTempDir("trihelm-v18-env-retry-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();
    const cases = [
      {
        taskType: "bugfix",
        taskId: "retry-rate-limit",
        failure: { ok: false, errorInfo: { errorKind: "rate_limited", reportBeforeFallback: true } },
      },
      {
        taskType: "test",
        taskId: "retry-quota",
        failure: { ok: false, errorInfo: { errorKind: "quota_exhausted", reportBeforeFallback: true } },
      },
      {
        taskType: "refactor",
        taskId: "retry-cancel",
        failure: { ok: true, result: { stopReason: "cancelled" } },
      },
    ];

    for (const [index, entry] of cases.entries()) {
      const base = now + index * 10_000;
      store.recordCall({
        tool: "dsh_run",
        args: { taskType: entry.taskType, taskId: entry.taskId },
        ok: true,
        durationMs: 100,
        now: base,
      });
      store.recordCall({
        tool: "dsh_run",
        args: { taskType: entry.taskType, taskId: entry.taskId },
        durationMs: 50,
        ...entry.failure,
        now: base + 1_000,
      });
      let task = store.readState().tasks[entry.taskId];
      assert.equal(task.lastOutcomeWasEnvError, true);
      assert.equal(task.implAttempts, 2);
      assert.equal(task.implDurationMs, 100, "environment failures must not add implementation time");

      store.recordCall({
        tool: "dsh_run",
        args: { taskType: entry.taskType, taskId: entry.taskId },
        ok: true,
        durationMs: 300,
        now: base + 2_000,
      });
      const snapshot = store.getRoutingStatsSnapshot(base + 2_001);
      assert.equal(
        snapshot[entry.taskType].dsh.directReworks,
        0,
        `${entry.taskId}: environment retry must not direct-rework`
      );
      approx(snapshot[entry.taskType].dsh.beta, 0, 1e-9, "env retry beta");
      approx(snapshot[entry.taskType].dsh.alpha, 2, 1e-5, "env retry alpha");
      task = store.readState().tasks[entry.taskId];
      assert.equal(task.lastOutcomeWasEnvError, false);
      assert.equal(task.implDurationMs, 400);

      // A genuinely clean fourth turn now IS a controller rework, proving the
      // guard only suppresses the immediate post-outage retry.
      store.recordCall({
        tool: "dsh_run",
        args: { taskType: entry.taskType, taskId: entry.taskId },
        ok: true,
        durationMs: 100,
        now: base + 3_000,
      });
      const after = store.getRoutingStatsSnapshot(base + 3_001);
      assert.equal(after[entry.taskType].dsh.directReworks, 1);
      approx(after[entry.taskType].dsh.beta, 0.75, 1e-9, "post-retry direct beta");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("avgEffectiveDurationMs accumulates rework duration across attempts on the same taskId", () => {
  const tmp = makeTempDir("trihelm-v18-effective-duration-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();
    const taskId = "effective-duration-task";

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 100,
      now,
    });
    let raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.avgEffectiveDurationMs, 100);
    assert.equal(raw.effectiveDurationSamples, 1);
    assert.equal(raw.avgDurationMs, 100, "per-turn duration remains independent");

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 300,
      now: now + 1_000,
    });
    raw = store.readState().routingStats.feature.dsh;
    approx(raw.avgEffectiveDurationMs, 0.7 * 100 + 0.3 * 400, 1e-9, "second observation");
    assert.equal(raw.effectiveDurationSamples, 2);
    assert.equal(store.readState().tasks[taskId].implDurationMs, 400);
    // The single-turn EMA still tracks only the current 300ms turn.
    approx(raw.avgDurationMs, 0.7 * 100 + 0.3 * 300, 1e-9, "single-turn EMA");

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 600,
      now: now + 2_000,
    });
    raw = store.readState().routingStats.feature.dsh;
    const second = 0.7 * 100 + 0.3 * 400;
    approx(raw.avgEffectiveDurationMs, 0.7 * second + 0.3 * 1000, 1e-9, "third observation");
    assert.equal(raw.effectiveDurationSamples, 3);
    assert.equal(store.readState().tasks[taskId].implDurationMs, 1000);
    assert.equal(store.getRoutingStatsSnapshot(now + 2_001).feature.dsh.avgEffectiveDurationMs, 433);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("missing or zero token usage never seeds avgTokens and the router skips token ratios", () => {
  const tmp = makeTempDir("trihelm-v18-tokens-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "no-usage" },
      ok: true,
      durationMs: 10,
      now,
    });
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "zero-usage" },
      ok: true,
      durationMs: 10,
      usage: { input_tokens: 0, output_tokens: 0 },
      now: now + 1_000,
    });
    let raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.avgTokens, null);
    assert.equal(raw.tokenSamples, 0);

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "reported-usage" },
      ok: true,
      durationMs: 10,
      usage: { input_tokens: 10, output_tokens: 30 },
      now: now + 2_000,
    });
    raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.avgTokens, 40);
    assert.equal(raw.tokenSamples, 1);

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId: "reported-usage-2" },
      ok: true,
      durationMs: 10,
      usage: { input_tokens: 20, output_tokens: 40 },
      now: now + 3_000,
    });
    raw = store.readState().routingStats.feature.dsh;
    approx(raw.avgTokens, 0.7 * 40 + 0.3 * 60, 1e-9, "token EMA");
    assert.equal(raw.tokenSamples, 2);

    const stats = {
      feature: {
        dsh: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgTokens: 1000,
          tokenSamples: 5,
        },
        zcode: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgTokens: null,
          tokenSamples: 0,
        },
      },
    };
    // Restrict this fixture to the two token-reporting pools under test.
    const tokenProfiles = {
      dsh: WORKER_PROFILES.dsh,
      zcode: WORKER_PROFILES.zcode,
    };
    const skipped = recommendWorkerPool({
      taskType: "feature",
      routingStats: stats,
      poolStates: healthyPools(),
      profiles: tokenProfiles,
      rng: constRng,
    });
    assert.ok(skipped.candidates.every((candidate) => candidate.metrics.usedTokenCost === false));
    assert.equal(skipped.candidates.find((c) => c.poolId === "dsh").breakdown.cost, 0.5);
    assert.equal(skipped.candidates.find((c) => c.poolId === "zcode").breakdown.cost, 0.5);

    const reported = {
      feature: {
        dsh: { ...stats.feature.dsh },
        zcode: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgTokens: 1000,
          tokenSamples: 5,
        },
      },
    };
    const used = recommendWorkerPool({
      taskType: "feature",
      routingStats: reported,
      poolStates: healthyPools(),
      profiles: tokenProfiles,
      rng: constRng,
    });
    assert.ok(used.candidates.every((candidate) => candidate.metrics.usedTokenCost === true));
    assert.equal(used.candidates.find((c) => c.poolId === "dsh").breakdown.cost, 0.5);
    assert.equal(used.candidates.find((c) => c.poolId === "zcode").breakdown.cost, 0.5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("speed is neutral until a pool has at least three effective duration samples", () => {
  const pools = healthyPools();
  const profiles = {
    dsh: WORKER_PROFILES.dsh,
    zcode: WORKER_PROFILES.zcode,
  };
  const cold = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgEffectiveDurationMs: 100,
          effectiveDurationSamples: 2,
        },
        zcode: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgEffectiveDurationMs: 1000,
          effectiveDurationSamples: 2,
        },
      },
    },
    poolStates: pools,
    profiles,
    rng: constRng,
  });
  for (const candidate of cold.candidates) {
    assert.equal(candidate.breakdown.speed, 0.5, "cold start must be neutral, never rewarded");
    assert.equal(candidate.metrics.avgEffectiveDurationMs !== null, true);
  }

  const warmed = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgEffectiveDurationMs: 100,
          effectiveDurationSamples: 3,
        },
        zcode: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgEffectiveDurationMs: 1000,
          effectiveDurationSamples: 3,
        },
      },
    },
    poolStates: pools,
    profiles,
    rng: constRng,
  });
  const fast = warmed.candidates.find((candidate) => candidate.poolId === "dsh");
  const slow = warmed.candidates.find((candidate) => candidate.poolId === "zcode");
  assert.ok(fast.breakdown.speed > 0.5, "faster pool must score above neutral");
  assert.ok(slow.breakdown.speed < 0.5, "slower pool must score below neutral");
  approx(fast.breakdown.speed + slow.breakdown.speed, 1, 1e-12, "symmetric speed scores");

  // Only one measured pool is not enough for a meaningful reference.
  const single = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgEffectiveDurationMs: 100,
          effectiveDurationSamples: 5,
        },
        zcode: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgEffectiveDurationMs: 1000,
          effectiveDurationSamples: 2,
        },
      },
    },
    poolStates: pools,
    profiles,
    rng: constRng,
  });
  for (const candidate of single.candidates) {
    assert.equal(candidate.breakdown.speed, 0.5, "a single measured pool must not skew speed");
  }

  // Per-turn duration is used when no effective-duration observations exist.
  const rawOnly = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: { alpha: 10, beta: 2, samples: 12, avgDurationMs: 100, durationSamples: 5 },
        zcode: { alpha: 10, beta: 2, samples: 12, avgDurationMs: 1000, durationSamples: 5 },
      },
    },
    poolStates: pools,
    profiles,
    rng: constRng,
  });
  const rawFast = rawOnly.candidates.find((candidate) => candidate.poolId === "dsh");
  assert.ok(rawFast.breakdown.speed > 0.5);
  assert.equal(rawFast.metrics.avgEffectiveDurationMs, null);
  assert.equal(rawFast.metrics.avgDurationMs, 100);
});
test("equal quality: a 2x faster pool wins under both balanced and fast preferences", () => {
  const routingStats = {
    feature: {
      dsh: {
        alpha: 10,
        beta: 2,
        samples: 12,
        avgEffectiveDurationMs: 2000,
        effectiveDurationSamples: 6,
      },
      zcode: {
        alpha: 10,
        beta: 2,
        samples: 12,
        avgEffectiveDurationMs: 1000,
        effectiveDurationSamples: 6,
      },
    },
  };

  for (const preference of ["balanced", "fast"]) {
    const recommendation = recommendWorkerPool({
      taskType: "feature",
      routingStats,
      poolStates: healthyPools(),
      rng: constRng,
      preference,
    });
    assert.equal(recommendation.recommendedPool, "zcode", `${preference} must prefer speed`);
    assert.equal(recommendation.preference, preference);
    const dsh = recommendation.candidates.find((candidate) => candidate.poolId === "dsh");
    const zcode = recommendation.candidates.find((candidate) => candidate.poolId === "zcode");
    assert.equal(dsh.breakdown.quality, zcode.breakdown.quality);
    assert.ok(zcode.breakdown.speed > dsh.breakdown.speed);
    assert.ok(zcode.score > dsh.score);
    assert.equal(zcode.metrics.avgEffectiveDurationMs, 1000);
    assert.equal(dsh.metrics.avgEffectiveDurationMs, 2000);
    assert.equal(zcode.metrics.costWeight, 1);
    assert.equal(zcode.metrics.budgetPressure, 1);
  }
});
test("quality gates speed/cost: a reliable slow pool beats a flaky fast pool even under fast", () => {
  const routingStats = {
    feature: {
      dsh: {
        alpha: 90,
        beta: 10,
        samples: 100,
        avgEffectiveDurationMs: 2000,
        effectiveDurationSamples: 8,
      },
      zcode: {
        alpha: 55,
        beta: 45,
        samples: 100,
        avgEffectiveDurationMs: 1000,
        effectiveDurationSamples: 8,
      },
    },
  };

  const recommendation = recommendWorkerPool({
    taskType: "feature",
    routingStats,
    poolStates: healthyPools(),
    rng: constRng,
    preference: "fast",
  });
  const reliable = recommendation.candidates.find((candidate) => candidate.poolId === "dsh");
  const flaky = recommendation.candidates.find((candidate) => candidate.poolId === "zcode");
  assert.ok(reliable.breakdown.quality > 0.9, "reliable pool quality");
  assert.ok(flaky.breakdown.quality < 0.6, "flaky pool quality");
  assert.ok(flaky.breakdown.speed > reliable.breakdown.speed, "flaky pool is faster");
  assert.equal(
    recommendation.recommendedPool,
    "dsh",
    "quality must multiply the fast/cheap bonus so speed cannot rescue a flaky pool"
  );
});
test("economy preference strongly favours a lower costWeight", () => {
  const profiles = {
    dsh: { ...WORKER_PROFILES.dsh, costWeight: 4 },
    zcode: { ...WORKER_PROFILES.zcode, costWeight: 0.1 },
  };
  const routingStats = {
    feature: {
      dsh: { alpha: 10, beta: 2, samples: 12 },
      zcode: { alpha: 10, beta: 2, samples: 12 },
    },
  };

  const balanced = recommendWorkerPool({
    taskType: "feature",
    routingStats,
    poolStates: healthyPools(),
    profiles,
    rng: constRng,
    preference: "balanced",
  });
  const economy = recommendWorkerPool({
    taskType: "feature",
    routingStats,
    poolStates: healthyPools(),
    profiles,
    rng: constRng,
    preference: "economy",
  });
  const dsh = economy.candidates.find((candidate) => candidate.poolId === "dsh");
  const zcode = economy.candidates.find((candidate) => candidate.poolId === "zcode");
  assert.equal(economy.preference, "economy");
  assert.equal(economy.recommendedPool, "zcode");
  assert.equal(dsh.metrics.costWeight, 4);
  assert.equal(zcode.metrics.costWeight, 0.1);
  assert.ok(
    zcode.breakdown.cost > dsh.breakdown.cost,
    "cheaper pool must receive a higher cost score"
  );
  const economyMargin = zcode.score - dsh.score;
  const balancedMargin =
    balanced.candidates.find((candidate) => candidate.poolId === "zcode").score -
    balanced.candidates.find((candidate) => candidate.poolId === "dsh").score;
  assert.ok(
    economyMargin > balancedMargin,
    "economy weights must amplify the cost advantage"
  );
  assert.equal(
    PREFERENCE_PROFILES.economy.cost,
    0.3,
    "economy cost weight must stay the strongest of the profiles"
  );
});
test("soft daily budget pressure raises cost and shifts the recommendation cleanly", () => {
  const routingStats = {
    feature: {
      dsh: { alpha: 10, beta: 2, samples: 12 },
      zcode: { alpha: 10, beta: 2, samples: 12 },
    },
  };
  const poolStates = healthyPools();

  const withoutBudgets = recommendWorkerPool({
    taskType: "feature",
    routingStats,
    poolStates,
    rng: constRng,
    todayCallsByPool: { dsh: 100, zcode: 100 },
    softBudgets: {},
  });
  assert.equal(withoutBudgets.candidates.find((c) => c.poolId === "dsh").metrics.budgetPressure, 1);
  assert.equal(withoutBudgets.recommendedPool, "dsh", "equal scores fall back to pool id order");

  const pressured = recommendWorkerPool({
    taskType: "feature",
    routingStats,
    poolStates,
    rng: constRng,
    todayCallsByPool: { dsh: 100, zcode: 10 },
    softBudgets: { dsh: 100, zcode: 100 },
  });
  const dsh = pressured.candidates.find((candidate) => candidate.poolId === "dsh");
  const zcode = pressured.candidates.find((candidate) => candidate.poolId === "zcode");
  assert.equal(dsh.metrics.budgetPressure, 3, "100% of a soft budget maps to 3x pressure");
  assert.equal(zcode.metrics.budgetPressure, 1);
  assert.ok(zcode.breakdown.cost > dsh.breakdown.cost);
  assert.equal(pressured.recommendedPool, "zcode");

  const capped = recommendWorkerPool({
    taskType: "feature",
    routingStats,
    poolStates,
    rng: constRng,
    todayCallsByPool: { dsh: 1000, zcode: 0 },
    softBudgets: { dsh: 100, zcode: 100 },
  });
  assert.equal(capped.candidates.find((c) => c.poolId === "dsh").metrics.budgetPressure, 5);
});
test("normalizePreference validates strictly or degrades safely", () => {
  assert.deepEqual(VALID_PREFERENCES, ["balanced", "quality", "fast", "economy"]);
  assert.equal(normalizePreference(undefined), "balanced");
  assert.equal(normalizePreference(null), "balanced");
  assert.equal(normalizePreference("  QUALITY "), "quality");
  assert.equal(normalizePreference("ECONOMY"), "economy");
  assert.equal(normalizePreference("turbo"), "balanced");
  assert.equal(normalizePreference("turbo", { strict: false }), "balanced");
  assert.throws(() => normalizePreference("turbo", { strict: true }), /Invalid preference/);
  assert.throws(() => normalizePreference(42, { strict: true }), /Invalid preference/);
  assert.equal(normalizePreference(42), "balanced");
  assert.equal(normalizePreference({}), "balanced");

  const recommendation = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: healthyPools(),
    rng: constRng,
    preference: "unknown",
  });
  assert.equal(recommendation.preference, "balanced");
});
test("resolveWorkerProfiles applies only positive finite env overrides and never mutates base profiles", () => {
  assert.equal(WORKER_PROFILES.dsh.costWeight, 1.0);
  assert.equal(WORKER_PROFILES.zcode.costWeight, 1.0);
  // Both shipped pools advertise the large_context capability: DeepSeek 1214
  // (dsh) has native 1M context alongside ZCode's 1M-context models.
  assert.equal(WORKER_PROFILES.dsh.capabilities.largeContext, true);
  assert.equal(WORKER_PROFILES.zcode.capabilities.largeContext, true);

  const defaults = resolveWorkerProfiles(WORKER_PROFILES, {});
  assert.equal(defaults.dsh.costWeight, 1.0);
  assert.equal(defaults.zcode.costWeight, 1.0);
  assert.equal(defaults.dsh.softBudget, undefined);

  const resolved = resolveWorkerProfiles(WORKER_PROFILES, {
    DSH_COST_WEIGHT: "2.5",
    ZCODE_COST_WEIGHT: "-1",
    DSH_DAILY_SOFT_CALLS: "0",
    ZCODE_DAILY_SOFT_CALLS: "400",
  });
  assert.equal(resolved.dsh.costWeight, 2.5);
  assert.equal(resolved.zcode.costWeight, 1.0, "negative override is ignored");
  assert.equal(resolved.dsh.softBudget, undefined, "zero soft budget is ignored");
  assert.equal(resolved.zcode.softBudget, 400);
  assert.equal(resolved.zcode.dailySoftCalls, 400);
  assert.equal(WORKER_PROFILES.dsh.costWeight, 1.0, "base profiles stay immutable");
  assert.equal(WORKER_PROFILES.zcode.softBudget, undefined);

  const garbage = resolveWorkerProfiles(WORKER_PROFILES, {
    DSH_COST_WEIGHT: "not-a-number",
    ZCODE_DAILY_SOFT_CALLS: "",
  });
  assert.equal(garbage.dsh.costWeight, 1.0);
  assert.equal(garbage.zcode.softBudget, undefined);

  // Profile-level soft budgets are honoured by the router without an explicit
  // softBudgets argument.
  const profiles = resolveWorkerProfiles(WORKER_PROFILES, {
    DSH_DAILY_SOFT_CALLS: "100",
    ZCODE_DAILY_SOFT_CALLS: "100",
  });
  const recommendation = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: { alpha: 10, beta: 2, samples: 12 },
        zcode: { alpha: 10, beta: 2, samples: 12 },
      },
    },
    poolStates: healthyPools(),
    profiles,
    rng: constRng,
    todayCallsByPool: { dsh: 100, zcode: 0 },
  });
  assert.equal(
    recommendation.candidates.find((candidate) => candidate.poolId === "dsh").metrics
      .budgetPressure,
    3
  );
  assert.equal(recommendation.recommendedPool, "zcode");
});
test("buildRoutingOverview keeps the v1.7 algorithm key and adds the scoring model + preference", () => {
  const overview = buildRoutingOverview({
    routingStats: {},
    poolStates: healthyPools(),
    taskType: "feature",
    rng: constRng,
    preference: "quality",
  });
  assert.equal(overview.algorithm, "thompson_sampling_beta_decay");
  assert.equal(overview.scoringModel, "quality_modulated_multi_objective");
  assert.equal(overview.preference, "quality");
  assert.equal(overview.halfLifeDays, 14);
  assert.equal(overview.activeRecommendation.preference, "quality");
  for (const [taskType, recommendation] of Object.entries(overview.byTaskType)) {
    assert.equal(recommendation.taskType, taskType);
    for (const candidate of recommendation.candidates) {
      assert.equal(candidate.preference, "quality");
      assert.deepEqual(Object.keys(candidate.breakdown).sort(), [
        "capabilityBoost",
        "cost",
        "quality",
        "speed",
      ]);
      assert.deepEqual(Object.keys(candidate.metrics).sort(), [
        "avgDurationMs",
        "avgEffectiveDurationMs",
        "budgetPressure",
        "costWeight",
        "expectedSuccessRate",
        "reworkRate",
        "usedTokenCost",
      ]);
    }
  }

  // Decay still applies to quality evidence only, never to the raw counters.
  const now = Date.now();
  const decayed = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: { alpha: 8, beta: 4, samples: 12, directReworks: 3, lastUpdatedAt: new Date(now).toISOString() },
        zcode: { alpha: 1, beta: 1, samples: 2 },
      },
    },
    poolStates: healthyPools(),
    rng: constRng,
    now,
    preference: "balanced",
  });
  const dsh = decayed.candidates.find((candidate) => candidate.poolId === "dsh");
  assert.equal(dsh.rawSamples, 12);
  approx(dsh.metrics.reworkRate, 3 / 12, 1e-12, "rework rate uses raw counters");
  assert.ok(dsh.rawSamples > 0);
  assert.ok(decayed.candidates.every((candidate) => Number.isFinite(candidate.score)));

  // Corrupt persisted observation fields degrade independently instead of
  // throwing inside the scoring pass.
  assert.doesNotThrow(() =>
    recommendWorkerPool({
      taskType: "feature",
      routingStats: {
        feature: {
          dsh: {
            alpha: 4,
            beta: 1,
            samples: 5,
            avgEffectiveDurationMs: { toString: null },
            effectiveDurationSamples: 5,
            avgTokens: { toString: null },
            tokenSamples: 5,
          },
        },
      },
      poolStates: healthyPools(),
      rng: constRng,
    })
  );
});
test("an ACCEPTED review never erases a prior implementation environment error before a retry", () => {
  const tmp = makeTempDir("trihelm-v18-review-env-marker-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();
    const taskId = "review-after-auth-error";

    // Clean DSH author.
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 100,
      now,
    });
    // Auth error retry: an environment failure, not controller rework.
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: false,
      durationMs: 25,
      errorInfo: { errorKind: "auth_error", reportBeforeFallback: true },
      now: now + 1_000,
    });
    let task = store.readState().tasks[taskId];
    assert.equal(task.lastImplOutcomeWasEnvError, true);
    assert.equal(task.lastOutcomeWasEnvError, true);

    // A clean cross-family ACCEPTED review must not overwrite the
    // implementation-only outage marker.
    store.recordCall({
      tool: "codex_review",
      args: { taskType: "review", taskId, verdictMode: true },
      ok: true,
      durationMs: 40,
      result: { parsedVerdict: { verdict: "ACCEPTED" } },
      now: now + 2_000,
    });
    task = store.readState().tasks[taskId];
    assert.equal(
      task.lastImplOutcomeWasEnvError,
      true,
      "review turns must never clear the implementation environment-error marker"
    );
    assert.equal(task.lastOutcomeWasEnvError, true, "legacy mirror stays in sync");

    // The post-review retry is still a retry of the outage, so DSH must not be
    // charged a direct rework.
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 200,
      now: now + 3_000,
    });
    const snapshot = store.getRoutingStatsSnapshot(now + 3_001);
    assert.equal(snapshot.feature.dsh.directReworks, 0);
    approx(snapshot.feature.dsh.beta, 0, 1e-9, "dsh direct-rework beta");
    assert.ok(snapshot.feature.dsh.alpha > 1.4, "clean author + accepted review credit");
    assert.equal(snapshot.feature.zcode.directReworks, 0);
    approx(snapshot.feature.zcode.alpha, 1, 1e-5, "retrying pool earns clean credit");
    task = store.readState().tasks[taskId];
    assert.equal(task.lastImplOutcomeWasEnvError, false, "retry updates the implementation marker");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("legacy tasks without implementation outcome evidence suppress the first false direct rework", () => {
  const tmp = makeTempDir("trihelm-v18-legacy-env-marker-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = Date.now();
    const anchor = new Date(now).toISOString();
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({
        version: 3,
        tasks: {
          "legacy-rate-limited": {
            taskId: "legacy-rate-limited",
            attempts: 1,
            implAttempts: 1,
            reworkAttempts: 0,
            authorPoolId: "dsh",
            authorTaskType: "feature",
            lastTool: "dsh_run",
            lastStatus: "rate_limited",
            updatedAt: anchor,
          },
          "legacy-ambiguous": {
            taskId: "legacy-ambiguous",
            attempts: 2,
            implAttempts: 2,
            reworkAttempts: 1,
            authorPoolId: "dsh",
            authorTaskType: "bugfix",
            lastTool: "dsh_run",
            lastStatus: "completed",
            updatedAt: anchor,
          },
          "legacy-review-only": {
            taskId: "legacy-review-only",
            attempts: 1,
            implAttempts: 0,
            authorPoolId: null,
            lastTool: "codex_review",
            lastStatus: "verdict_accepted",
            updatedAt: anchor,
          },
        },
        routingStats: {
          feature: {
            dsh: { alpha: 1, beta: 0, samples: 1, cleanRuns: 1, lastUpdatedAt: anchor },
          },
          bugfix: {
            dsh: { alpha: 1, beta: 0, samples: 1, cleanRuns: 1, lastUpdatedAt: anchor },
          },
        },
      }),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    let state = store.readState();
    assert.equal(state.tasks["legacy-rate-limited"].lastImplOutcomeWasEnvError, true);
    assert.equal(state.tasks["legacy-rate-limited"].lastOutcomeWasEnvError, true);
    assert.equal(
      state.tasks["legacy-ambiguous"].lastImplOutcomeWasEnvError,
      true,
      "unknown prior implementation outcome is treated as environment-shaped"
    );
    assert.equal(
      state.tasks["legacy-review-only"].lastImplOutcomeWasEnvError,
      true,
      "a review-overwritten legacy record cannot establish an implementation outcome"
    );

    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature", taskId: "legacy-rate-limited" },
      ok: true,
      durationMs: 50,
      now,
    });
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "bugfix", taskId: "legacy-ambiguous" },
      ok: true,
      durationMs: 50,
      now: now + 1_000,
    });
    const snapshot = store.getRoutingStatsSnapshot(now + 1_001);
    assert.equal(snapshot.feature.dsh.directReworks, 0);
    assert.equal(snapshot.bugfix.dsh.directReworks, 0);
    assert.equal(snapshot.feature.dsh.beta, 0);
    assert.equal(snapshot.bugfix.dsh.beta, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("invalid durations never increment effectiveDurationSamples even after later valid turns", () => {
  const tmp = makeTempDir("trihelm-v18-invalid-duration-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();
    const taskId = "invalid-duration-task";

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 100,
      now,
    });
    let raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.effectiveDurationSamples, 1);
    assert.equal(raw.avgEffectiveDurationMs, 100);

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: -1,
      now: now + 1_000,
    });
    let task = store.readState().tasks[taskId];
    raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.effectiveDurationSamples, 1, "-1 must not add an effective sample");
    assert.equal(raw.avgEffectiveDurationMs, 100);
    assert.equal(task.implDurationValid, false);
    assert.equal(task.implDurationHasInvalid, true);
    assert.equal(task.implDurationMs, 100, "invalid durations are never accumulated");

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: Number.NaN,
      now: now + 2_000,
    });
    raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.effectiveDurationSamples, 1, "NaN must not add an effective sample");

    // A later valid turn cannot retroactively make the poisoned accumulator a
    // valid end-to-end observation.
    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature", taskId },
      ok: true,
      durationMs: 50,
      now: now + 3_000,
    });
    raw = store.readState().routingStats.feature.dsh;
    task = store.readState().tasks[taskId];
    assert.equal(raw.effectiveDurationSamples, 1);
    assert.equal(raw.avgEffectiveDurationMs, 100);
    assert.equal(task.implDurationValid, false);
    assert.equal(task.implDurationMs, 150);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("standalone worker calls without a taskId still record token evidence", () => {
  const tmp = makeTempDir("trihelm-v18-standalone-tokens-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature" },
      ok: true,
      durationMs: 10,
      usage: { input_tokens: 10, output_tokens: 30 },
      now,
    });
    let raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.avgTokens, 40);
    assert.equal(raw.tokenSamples, 1);
    assert.deepEqual(store.readState().tasks, Object.create(null));

    store.recordCall({
      tool: "dsh_run",
      args: { taskType: "feature" },
      ok: true,
      durationMs: 10,
      usage: { input_tokens: 20, output_tokens: 40 },
      now: now + 1_000,
    });
    raw = store.readState().routingStats.feature.dsh;
    approx(raw.avgTokens, 0.7 * 40 + 0.3 * 60, 1e-9, "standalone token EMA");
    assert.equal(raw.tokenSamples, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("total-only usage falls back to validated positive total_tokens/totalTokens", () => {
  const tmp = makeTempDir("trihelm-v18-total-tokens-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();

    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature" },
      ok: true,
      durationMs: 10,
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 120 },
      now,
    });
    let raw = store.readState().routingStats.feature.zcode;
    assert.equal(raw.avgTokens, 120);
    assert.equal(raw.tokenSamples, 1);

    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature" },
      ok: true,
      durationMs: 10,
      usage: { totalTokens: 80 },
      now: now + 1_000,
    });
    raw = store.readState().routingStats.feature.zcode;
    approx(raw.avgTokens, 0.7 * 120 + 0.3 * 80, 1e-9, "camelCase total fallback");
    assert.equal(raw.tokenSamples, 2);

    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature" },
      ok: true,
      durationMs: 10,
      usage: { total_tokens: -5 },
      now: now + 2_000,
    });
    raw = store.readState().routingStats.feature.zcode;
    assert.equal(raw.avgTokens, 108);
    assert.equal(raw.tokenSamples, 2, "invalid total must not seed a sample");

    // Explicit input/output breakdown wins over a contradictory total.
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature" },
      ok: true,
      durationMs: 10,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 9999 },
      now: now + 3_000,
    });
    raw = store.readState().routingStats.feature.zcode;
    approx(raw.avgTokens, 0.7 * 108 + 0.3 * 15, 1e-9, "breakdown wins over total");
    assert.equal(raw.tokenSamples, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("speed gating uses unrounded effective evidence, not the display-rounded value", () => {
  const recommendation = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: {
          alpha: 2.9999,
          beta: 0,
          samples: 3,
          avgEffectiveDurationMs: 100,
          effectiveDurationSamples: 5,
        },
        zcode: {
          alpha: 10,
          beta: 0,
          samples: 10,
          avgEffectiveDurationMs: 1000,
          effectiveDurationSamples: 5,
        },
      },
    },
    poolStates: healthyPools(),
    rng: constRng,
  });
  const dsh = recommendation.candidates.find((candidate) => candidate.poolId === "dsh");
  const zcode = recommendation.candidates.find((candidate) => candidate.poolId === "zcode");
  assert.equal(dsh.effectiveSamples, 3, "display rounding still shows 3");
  assert.equal(dsh.breakdown.speed, 0.5, "2.9999 raw samples must stay neutral");
  assert.equal(
    zcode.breakdown.speed,
    0.5,
    "the sole remaining measured candidate cannot form a speed reference"
  );
});
test("a sole eligible measured pool with an unavailable peer stays speed-neutral", () => {
  const recommendation = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgEffectiveDurationMs: 100,
          effectiveDurationSamples: 5,
        },
        zcode: {
          alpha: 10,
          beta: 2,
          samples: 12,
          avgEffectiveDurationMs: 1000,
          effectiveDurationSamples: 5,
        },
      },
    },
    poolStates: {
      dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      zcode: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
    rng: constRng,
  });
  for (const candidate of recommendation.candidates) {
    assert.equal(
      candidate.breakdown.speed,
      0.5,
      `${candidate.poolId}: ineligible peers must never form the speed reference`
    );
  }
});
test("extreme finite cost weights never overflow cost scoring to neutral", () => {
  const profiles = {
    dsh: { ...WORKER_PROFILES.dsh, costWeight: 1.7e308 },
    zcode: { ...WORKER_PROFILES.zcode, costWeight: 1 },
  };
  const recommendation = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: { alpha: 10, beta: 2, samples: 12 },
        zcode: { alpha: 10, beta: 2, samples: 12 },
      },
    },
    poolStates: healthyPools(),
    profiles,
    rng: constRng,
    preference: "balanced",
    todayCallsByPool: { dsh: 90, zcode: 0 },
    softBudgets: { dsh: 100, zcode: 100 },
  });
  const dsh = recommendation.candidates.find((candidate) => candidate.poolId === "dsh");
  const zcode = recommendation.candidates.find((candidate) => candidate.poolId === "zcode");
  assert.equal(dsh.metrics.budgetPressure, 2);
  assert.equal(Number.isFinite(dsh.breakdown.cost), true);
  assert.ok(dsh.breakdown.cost > 0, "extreme cost must not underflow to an invalid score");
  assert.notEqual(dsh.breakdown.cost, 0.5, "overflow must not collapse to neutral");
  assert.ok(zcode.breakdown.cost > dsh.breakdown.cost);
  assert.equal(Number.isFinite(dsh.score), true);
  assert.equal(recommendation.recommendedPool, "zcode");
});
test("usedTokenCost is reported per candidate, not copied from a global flag", () => {
  const profiles = {
    dsh: { ...WORKER_PROFILES.dsh },
    zcode: { ...WORKER_PROFILES.zcode },
    edge: {
      id: "edge",
      tool: "edge_run",
      capabilities: { largeContext: false, parallelPool: true },
      prior: { alpha: 2, beta: 1 },
      costWeight: 1,
    },
  };
  const recommendation = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        dsh: { alpha: 10, beta: 2, samples: 12, avgTokens: 100, tokenSamples: 5 },
        zcode: { alpha: 10, beta: 2, samples: 12, avgTokens: 100, tokenSamples: 5 },
      },
    },
    poolStates: {
      dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      edge: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
    profiles,
    rng: constRng,
  });
  const byPool = Object.fromEntries(
    recommendation.candidates.map((candidate) => [candidate.poolId, candidate])
  );
  assert.equal(byPool.dsh.metrics.usedTokenCost, true);
  assert.equal(byPool.zcode.metrics.usedTokenCost, true);
  assert.equal(
    byPool.edge.metrics.usedTokenCost,
    false,
    "an ineligible candidate without token observations must not inherit the global flag"
  );
});
test("normalizePreference distinguishes omitted preference from an explicit null", () => {
  assert.equal(normalizePreference(undefined), "balanced");
  assert.equal(normalizePreference(undefined, { strict: true }), "balanced");
  assert.equal(normalizePreference(null), "balanced");
  assert.throws(
    () => normalizePreference(null, { strict: true }),
    /Invalid preference: null\. Expected one of: balanced, quality, fast, economy/
  );
});
test("legacy review-overwritten tasks suppress false direct rework until a new outcome is recorded", () => {
  const tmp = makeTempDir("trihelm-v18-legacy-review-overwritten-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const now = Date.now();
    const anchor = new Date(now).toISOString();
    fs.writeFileSync(
      metricsFile,
      JSON.stringify({
        version: 3,
        tasks: {
          "legacy-review-overwritten": {
            taskId: "legacy-review-overwritten",
            attempts: 3,
            implAttempts: 2,
            reworkAttempts: 1,
            authorPoolId: "dsh",
            authorTaskType: "feature",
            lastTool: "codex_review",
            lastStatus: "verdict_accepted",
            updatedAt: anchor,
          },
          "legacy-verdict-status": {
            taskId: "legacy-verdict-status",
            attempts: 2,
            implAttempts: 2,
            reworkAttempts: 1,
            authorPoolId: "dsh",
            authorTaskType: "bugfix",
            lastTool: "dsh_run",
            lastStatus: "verdict_rejected",
            updatedAt: anchor,
          },
        },
        routingStats: {
          feature: {
            dsh: { alpha: 1, beta: 0, samples: 1, cleanRuns: 1, lastUpdatedAt: anchor },
          },
          bugfix: {
            dsh: { alpha: 1, beta: 0, samples: 1, cleanRuns: 1, lastUpdatedAt: anchor },
          },
        },
      }),
      "utf8"
    );

    const store = new TelemetryStore(metricsFile);
    let state = store.readState();
    assert.equal(
      state.tasks["legacy-review-overwritten"].lastImplOutcomeWasEnvError,
      true,
      "a review-overwritten task must not be read as a clean implementation"
    );
    assert.equal(
      state.tasks["legacy-verdict-status"].lastImplOutcomeWasEnvError,
      true,
      "a verdict_* legacy status is review-shaped evidence"
    );

    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "feature", taskId: "legacy-review-overwritten" },
      ok: true,
      durationMs: 50,
      now,
    });
    store.recordCall({
      tool: "zcode_run",
      args: { taskType: "bugfix", taskId: "legacy-verdict-status" },
      ok: true,
      durationMs: 50,
      now: now + 1_000,
    });
    const snapshot = store.getRoutingStatsSnapshot(now + 1_001);
    assert.equal(snapshot.feature.dsh.directReworks, 0);
    assert.equal(snapshot.bugfix.dsh.directReworks, 0);
    assert.equal(snapshot.feature.dsh.beta, 0);
    assert.equal(snapshot.bugfix.dsh.beta, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("durationSamples counts only explicitly supplied finite non-negative durations", () => {
  const tmp = makeTempDir("trihelm-v18-strict-duration-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    const now = Date.now();
    const args = { taskType: "feature" };

    const invalidDurations = [undefined, null, false, true, " ", "", Number.NaN, -1, "-2"];
    invalidDurations.forEach((durationMs, index) => {
      store.recordCall({
        tool: "dsh_run",
        args,
        ok: true,
        ...(durationMs === undefined ? {} : { durationMs }),
        now: now + index * 10,
      });
    });
    let raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.durationSamples, 0, "invalid/omitted durations must not add samples");
    assert.equal(raw.avgDurationMs, 0, "no duration observation may be recorded");

    // An explicitly measured zero is a real sample.
    store.recordCall({ tool: "dsh_run", args, ok: true, durationMs: 0, now: now + 1_000 });
    raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.durationSamples, 1);
    assert.equal(raw.avgDurationMs, 0);

    // Non-empty numeric strings are valid measurements.
    store.recordCall({ tool: "dsh_run", args, ok: true, durationMs: "0", now: now + 2_000 });
    store.recordCall({ tool: "dsh_run", args, ok: true, durationMs: "12.5", now: now + 3_000 });
    raw = store.readState().routingStats.feature.dsh;
    assert.equal(raw.durationSamples, 3);
    assert.ok(raw.avgDurationMs > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("cc worker profile is first-class and honours CC_COST_WEIGHT and CC_DAILY_SOFT_CALLS", () => {
  assert.deepEqual(WORKER_PROFILES.cc, {
    id: "cc",
    tool: "cc_run",
    capabilities: { largeContext: true, parallelPool: true },
    prior: { alpha: 2, beta: 1 },
    costWeight: 1.0,
  });

  const defaults = resolveWorkerProfiles(WORKER_PROFILES, {});
  assert.equal(defaults.cc.costWeight, 1.0);
  assert.equal(defaults.cc.softBudget, undefined);

  const resolved = resolveWorkerProfiles(WORKER_PROFILES, {
    CC_COST_WEIGHT: "2.5",
    CC_DAILY_SOFT_CALLS: "300",
  });
  assert.equal(resolved.cc.costWeight, 2.5);
  assert.equal(resolved.cc.softBudget, 300);
  assert.equal(resolved.cc.dailySoftCalls, 300);
  assert.equal(WORKER_PROFILES.cc.costWeight, 1.0, "base cc profile stays immutable");
  assert.equal(WORKER_PROFILES.cc.softBudget, undefined);

  const ignored = resolveWorkerProfiles(WORKER_PROFILES, {
    CC_COST_WEIGHT: "0",
    CC_DAILY_SOFT_CALLS: "-5",
  });
  assert.equal(ignored.cc.costWeight, 1.0);
  assert.equal(ignored.cc.softBudget, undefined);

  const stats = {
    feature: {
      cc: { alpha: 10, beta: 2, samples: 12 },
      dsh: { alpha: 10, beta: 2, samples: 12 },
      zcode: { alpha: 10, beta: 2, samples: 12 },
    },
  };
  const allPools = {
    cc: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
  };
  const costWeighted = recommendWorkerPool({
    taskType: "feature",
    routingStats: stats,
    poolStates: allPools,
    profiles: resolveWorkerProfiles(WORKER_PROFILES, { CC_COST_WEIGHT: "4" }),
    rng: constRng,
  });
  assert.equal(
    costWeighted.candidates.find((candidate) => candidate.poolId === "cc").metrics.costWeight,
    4
  );

  const budgeted = recommendWorkerPool({
    taskType: "feature",
    routingStats: stats,
    poolStates: allPools,
    profiles: resolveWorkerProfiles(WORKER_PROFILES, { CC_DAILY_SOFT_CALLS: "100" }),
    rng: constRng,
    todayCallsByPool: { cc: 100, dsh: 0, zcode: 0 },
  });
  assert.equal(
    budgeted.candidates.find((candidate) => candidate.poolId === "cc").metrics.budgetPressure,
    3
  );
  assert.notEqual(budgeted.recommendedPool, "cc");
});
test("resolvePoolId and resolveModelKey map cc tools to the cc pool and default-cc model", () => {
  assert.equal(resolvePoolId("cc_run"), "cc");
  assert.equal(resolvePoolId("cc_review"), "cc");
  assert.equal(resolvePoolId("cc"), "cc");
  assert.equal(resolvePoolId("dsh_run"), "dsh");
  assert.equal(resolvePoolId("zcode_run"), "zcode");
  assert.equal(resolvePoolId("orchestrator_status"), null);

  assert.equal(resolveModelKey("cc_run", {}), "cc:default-cc");
  assert.equal(resolveModelKey("cc", {}), "cc:default-cc");
  assert.equal(resolveModelKey("cc_run", { model: "claude-sonnet" }), "cc:claude-sonnet");
  assert.equal(
    resolveModelKey("cc_run", {}, { activeModel: "claude-opus" }),
    "cc:claude-opus"
  );
  assert.equal(
    resolveModelKey("cc_run", {}, { activeModel: { modelId: "claude-opus" } }),
    "cc:claude-opus"
  );
  assert.equal(resolveModelKey("cc_run", {}, { model: "claude-haiku" }), "cc:claude-haiku");
  assert.equal(
    resolveModelKey("cc_run", { model: "explicit" }, { activeModel: "runtime" }),
    "cc:explicit",
    "an explicit requested model wins over the runtime activeModel"
  );
});
test("cc_run records daily tokens and routing evidence under cc", () => {
  const tmp = makeTempDir("trihelm-v19-cc-telemetry-");
  try {
    const metricsFile = path.join(tmp, "metrics.json");
    const store = new TelemetryStore(metricsFile, { routingEmaAlpha: 0.3 });
    const now = Date.now();

    store.recordCall({
      tool: "cc_run",
      args: { taskType: "feature", taskId: "cc-task" },
      ok: true,
      durationMs: 120,
      usage: { inputTokens: 100, cachedInputTokens: 25, outputTokens: 40 },
      now,
    });
    // A backend result carrying its own usage payload is recorded as well.
    store.recordCall({
      tool: "cc_run",
      args: { taskType: "feature", taskId: "cc-task" },
      ok: true,
      durationMs: 80,
      result: { usage: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 20 } },
      now: now + 1_000,
    });

    const summary = store.getSummary(now + 1_001);
    const bucket = summary.todayByModel["cc:default-cc"];
    assert.equal(bucket.calls, 2);
    assert.equal(bucket.inputTokens, 150);
    assert.equal(bucket.cachedInputTokens, 35);
    assert.equal(bucket.outputTokens, 60);
    assert.equal(summary.todayCallsByPool.cc, 2);

    const snapshot = store.getRoutingStatsSnapshot(now + 1_001);
    assert.equal(snapshot.feature.cc.samples, 2);
    assert.ok(Math.abs(snapshot.feature.cc.alpha - 2) < 1e-5);
    assert.equal(snapshot.feature.cc.tokenSamples, 2);
    approx(snapshot.feature.cc.avgTokens, 0.7 * 140 + 0.3 * 70, 1e-9, "cc token EMA");

    const task = store.readState().tasks["cc-task"];
    assert.equal(task.authorPoolId, "cc");
    assert.equal(task.inputTokens, 150);
    assert.equal(task.outputTokens, 60);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("router recommends cc when dsh/zcode are unavailable and excludes it when cc.available is false", () => {
  const onlyCcAvailable = {
    dsh: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    cc: { available: true, busyWorkers: 0, maxConcurrency: 3 },
  };
  const ccOnly = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: onlyCcAvailable,
    rng: constRng,
  });
  assert.equal(ccOnly.recommendedPool, "cc");
  assert.equal(ccOnly.recommendedTool, "cc_run");
  assert.equal(ccOnly.mode, "explore");
  assert.equal(ccOnly.candidates.find((candidate) => candidate.poolId === "cc").eligible, true);
  assert.equal(ccOnly.candidates.find((candidate) => candidate.poolId === "dsh").eligible, false);
  assert.equal(ccOnly.candidates.find((candidate) => candidate.poolId === "zcode").eligible, false);

  const ccDisabled = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        cc: { alpha: 90, beta: 1, samples: 50 },
        dsh: { alpha: 10, beta: 2, samples: 12 },
      },
    },
    poolStates: {
      dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
      cc: { available: false, busyWorkers: 0, maxConcurrency: 3 },
    },
    rng: constRng,
  });
  assert.ok(["dsh", "zcode"].includes(ccDisabled.recommendedPool));
  const disabledCc = ccDisabled.candidates.find((candidate) => candidate.poolId === "cc");
  assert.equal(disabledCc.available, false);
  assert.equal(disabledCc.eligible, false);
  assert.equal(disabledCc.dispatchable, false);

  const allActive = {
    dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    cc: { available: true, busyWorkers: 0, maxConcurrency: 3 },
  };
  const ccWins = recommendWorkerPool({
    taskType: "feature",
    routingStats: {
      feature: {
        cc: { alpha: 90, beta: 1, samples: 50 },
        dsh: { alpha: 1, beta: 30, samples: 30 },
        zcode: { alpha: 1, beta: 30, samples: 30 },
      },
    },
    poolStates: allActive,
    rng: constRng,
  });
  assert.equal(ccWins.recommendedPool, "cc");
  assert.equal(ccWins.recommendedTool, "cc_run");
  assert.equal(ccWins.mode, "exploit");
  assert.equal(ccWins.candidates.length, 3);

  const now = Date.now();
  const cooled = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: onlyCcAvailable,
    activeCooldowns: {
      "cc:default-cc": {
        backend: "cc",
        blocksDispatch: true,
        errorKind: "rate_limited",
        recordedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
      },
    },
    rng: constRng,
    now,
  });
  assert.equal(cooled.candidates.find((candidate) => candidate.poolId === "cc").cooldownBlocked, true);
  assert.equal(cooled.mode, "unavailable");
  assert.equal(cooled.recommendedPool, null);
});

// ---------------------------------------------------------------------------
// v1.11.0 — Cross-process atomic lockfile protection for metrics.json.
// ---------------------------------------------------------------------------

const TELEMETRY_MODULE_URL = new URL("../lib/telemetry.mjs", import.meta.url).href;

function spawnMetricsWriter(metricsFile, iterations) {
  const script = `
    import { TelemetryStore } from ${JSON.stringify(TELEMETRY_MODULE_URL)};
    const store = new TelemetryStore(${JSON.stringify(metricsFile)}, { lockTimeoutMs: 10_000 });
    for (let i = 0; i < ${iterations}; i += 1) {
      store.recordCall({
        tool: "dsh_run",
        args: { model: "concurrent-model" },
        ok: true,
        durationMs: 5,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("TelemetryStore loses zero updates when multiple processes write metrics.json concurrently", async () => {
  const tmpDir = makeTempDir("trihelm-telemetry-concurrent-");
  try {
    const metricsFile = path.join(tmpDir, "metrics.json");
    const writers = 4;
    const perWriter = 10;
    const results = await Promise.all(
      Array.from({ length: writers }, () => spawnMetricsWriter(metricsFile, perWriter))
    );
    for (const res of results) {
      assert.equal(res.code, 0, `metrics writer failed: ${res.stderr}`);
    }
    const data = JSON.parse(fs.readFileSync(metricsFile, "utf8"));
    const buckets = data.daily[localDateKey()];
    let totalCalls = 0;
    for (const bucket of Object.values(buckets)) {
      totalCalls += bucket.calls;
    }
    const expected = writers * perWriter;
    assert.equal(totalCalls, expected, "every concurrent recordCall must be persisted");
    assert.equal(buckets["dsh:concurrent-model"].calls, expected);
    assert.equal(buckets["dsh:concurrent-model"].succeeded, expected);
    assert.equal(fs.existsSync(`${metricsFile}.lock`), false, "lock file must be released");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TelemetryStore reclaims stale lockfiles only for dead owners or aged corrupt payloads, never live owners", () => {
  const tmpDir = makeTempDir("trihelm-telemetry-stale-lock-");
  try {
    const metricsFile = path.join(tmpDir, "metrics.json");
    const lockFile = `${metricsFile}.lock`;

    // 1) Dead owner PID (a process that has already exited) is reclaimed.
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = dead.pid;
    assert.ok(Number.isInteger(deadPid) && deadPid > 0);
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: deadPid, acquiredAt: Date.now(), token: "dead-owner" }),
      "utf8"
    );
    const storeDead = new TelemetryStore(metricsFile, {
      lockTimeoutMs: 500,
      staleLockMs: 60_000,
    });
    storeDead.recordCall({ tool: "dsh_run", args: { model: "stale-dead" }, ok: true });
    assert.equal(storeDead.getLockStats().staleRemoved, 1);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(fs.existsSync(`${lockFile}.reclaim`), false, "reclaim mutex must be cleaned up");
    assert.equal(
      JSON.parse(fs.readFileSync(metricsFile, "utf8")).daily[localDateKey()]["dsh:stale-dead"].calls,
      1
    );

    // 2) A live owner is NEVER reclaimed merely because the lock is old.
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now() - 5_000, token: "live-old" }),
      "utf8"
    );
    const beforeMtime = fs.statSync(lockFile).mtimeMs;
    const metricsBeforeLive = fs.readFileSync(metricsFile, "utf8");
    const storeLive = new TelemetryStore(metricsFile, {
      lockTimeoutMs: 100,
      staleLockMs: 20,
    });
    storeLive.recordCall({ tool: "dsh_run", args: { model: "live-old-owner" }, ok: true });
    assert.equal(storeLive.getLockStats().staleRemoved, 0, "live owner lock must not be reclaimed");
    assert.equal(storeLive.getLockStats().timedOut, 1);
    assert.equal(fs.existsSync(lockFile), true, "live owner lock preserved");
    assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).token, "live-old");
    assert.equal(fs.statSync(lockFile).mtimeMs, beforeMtime, "live lock file untouched");
    // Never persist an unlocked write while a live process holds the lock.
    assert.equal(fs.readFileSync(metricsFile, "utf8"), metricsBeforeLive);
    assert.equal(
      JSON.parse(metricsFile ? fs.readFileSync(metricsFile, "utf8") : "{}").daily[
        localDateKey()
      ]["dsh:live-old-owner"],
      undefined
    );
    fs.unlinkSync(lockFile);

    // 3) Corrupt/unreadable payload older than staleLockMs is reclaimed.
    fs.writeFileSync(lockFile, "{not-json", "utf8");
    const old = (Date.now() - 5_000) / 1000;
    fs.utimesSync(lockFile, old, old);
    const storeCorrupt = new TelemetryStore(metricsFile, {
      lockTimeoutMs: 500,
      staleLockMs: 100,
    });
    storeCorrupt.recordCall({ tool: "dsh_run", args: { model: "stale-corrupt" }, ok: true });
    assert.equal(storeCorrupt.getLockStats().staleRemoved, 1);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(
      JSON.parse(fs.readFileSync(metricsFile, "utf8")).daily[localDateKey()]["dsh:stale-corrupt"].calls,
      1
    );

    // 4) Fresh corrupt payload younger than staleLockMs is not reclaimed.
    fs.writeFileSync(lockFile, "{not-json", "utf8");
    const storeFreshCorrupt = new TelemetryStore(metricsFile, {
      lockTimeoutMs: 60,
      staleLockMs: 60_000,
    });
    storeFreshCorrupt.recordCall({ tool: "dsh_run", args: { model: "fresh-corrupt" }, ok: true });
    assert.equal(storeFreshCorrupt.getLockStats().staleRemoved, 0);
    assert.equal(fs.existsSync(lockFile), true);
    fs.unlinkSync(lockFile);

    // 5) Active foreign lock: wait bounded timeout, fail safe (write still
    // succeeds without crashing) and never delete a lock we do not own.
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: "active-foreign" }),
      "utf8"
    );
    const storeActive = new TelemetryStore(metricsFile, {
      lockTimeoutMs: 30,
      staleLockMs: 60_000,
    });
    storeActive.recordCall({ tool: "dsh_run", args: { model: "active-lock" }, ok: true });
    assert.equal(storeActive.getLockStats().timedOut, 1);
    assert.equal(storeActive.getLockStats().staleRemoved, 0);
    assert.equal(fs.existsSync(lockFile), true, "foreign active lock must be preserved");
    assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).token, "active-foreign");
    assert.equal(
      JSON.parse(fs.readFileSync(metricsFile, "utf8")).daily[localDateKey()]["dsh:active-lock"],
      undefined,
      "timed-out live lock must never result in an unlocked metrics write"
    );
    fs.unlinkSync(lockFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TelemetryStore withStateLock skips writeState entirely when an active lock times out", () => {
  const tmpDir = makeTempDir("trihelm-telemetry-lock-busy-");
  try {
    const metricsFile = path.join(tmpDir, "metrics.json");
    const lockFile = `${metricsFile}.lock`;
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: "busy-holder" }),
      "utf8"
    );
    const store = new TelemetryStore(metricsFile, {
      lockTimeoutMs: 25,
      staleLockMs: 60_000,
    });
    let writeCalls = 0;
    store.writeState = () => {
      writeCalls += 1;
    };
    const result = store.recordCall({
      tool: "dsh_run",
      args: { model: "must-not-persist" },
      ok: true,
    });
    assert.equal(writeCalls, 0, "writeState must not be invoked without the lock");
    assert.equal(fs.existsSync(metricsFile), false, "metrics.json must not be created unlocked");
    assert.equal(fs.existsSync(lockFile), true, "active lock preserved");
    assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).token, "busy-holder");
    assert.equal(store.getLockStats().timedOut, 1);
    assert.equal(typeof result?.key, "string");
    fs.unlinkSync(lockFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TelemetryStore releaseStateLock refuses to unlink a lock whose token or inode does not match", () => {
  const tmpDir = makeTempDir("trihelm-telemetry-lock-owner-");
  try {
    const metricsFile = path.join(tmpDir, "metrics.json");
    const lockFile = `${metricsFile}.lock`;
    const store = new TelemetryStore(metricsFile, { lockTimeoutMs: 1000 });

    // Same inode but different token: must not unlink.
    const lockA = store.acquireStateLock();
    assert.ok(lockA && lockA.token);
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: "foreign-token" }),
      "utf8"
    );
    store.releaseStateLock(lockA);
    assert.equal(fs.existsSync(lockFile), true, "token mismatch must not unlink");
    assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).token, "foreign-token");
    fs.unlinkSync(lockFile);

    // Same token but a different inode (replacement lock): must not unlink.
    const lockB = store.acquireStateLock();
    assert.ok(lockB && lockB.token);
    const backupPath = `${lockFile}.backup`;
    fs.renameSync(lockFile, backupPath);
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: lockB.token }),
      "utf8"
    );
    const replacementIno = fs.statSync(lockFile).ino;
    store.releaseStateLock(lockB);
    assert.equal(fs.existsSync(lockFile), true, "inode mismatch must not unlink");
    assert.equal(fs.statSync(lockFile).ino, replacementIno);
    assert.equal(fs.existsSync(backupPath), true, "old lock inode retained");
    fs.unlinkSync(lockFile);
    fs.unlinkSync(backupPath);

    // Matching lock (dev/ino/token) is released cleanly.
    const lockC = store.acquireStateLock();
    assert.ok(lockC);
    assert.equal(fs.existsSync(lockFile), true);
    store.releaseStateLock(lockC);
    assert.equal(fs.existsSync(lockFile), false, "own lock released");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TelemetryStore concurrent reclaimers of a dead-PID lock do not clobber newly acquired locks", async () => {
  const tmpDir = makeTempDir("trihelm-telemetry-lock-race-");
  try {
    const metricsFile = path.join(tmpDir, "metrics.json");
    const lockFile = `${metricsFile}.lock`;
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.ok(Number.isInteger(dead.pid) && dead.pid > 0);
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: dead.pid, acquiredAt: Date.now(), token: "dead-race" }),
      "utf8"
    );
    const writers = 4;
    const perWriter = 8;
    const results = await Promise.all(
      Array.from({ length: writers }, () => spawnMetricsWriter(metricsFile, perWriter))
    );
    for (const res of results) {
      assert.equal(res.code, 0, `metrics writer failed: ${res.stderr}`);
    }
    const data = JSON.parse(fs.readFileSync(metricsFile, "utf8"));
    const buckets = data.daily[localDateKey()];
    let totalCalls = 0;
    for (const bucket of Object.values(buckets)) {
      totalCalls += bucket.calls;
    }
    assert.equal(totalCalls, writers * perWriter, "no concurrent writes lost across reclamation");
    assert.equal(buckets["dsh:concurrent-model"].calls, writers * perWriter);
    assert.equal(fs.existsSync(lockFile), false, "lock released after racing writers finish");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TelemetryStore releases its own lock even when recordCall throws mid-mutation", () => {
  const tmpDir = makeTempDir("trihelm-telemetry-lock-release-");
  try {
    const metricsFile = path.join(tmpDir, "metrics.json");
    const store = new TelemetryStore(metricsFile);
    // A non-object result with a throwing getter exercises an exception path.
    const poisonArgs = {};
    Object.defineProperty(poisonArgs, "model", {
      enumerable: true,
      get() {
        throw new Error("poisoned model getter");
      },
    });
    assert.throws(() => store.recordCall({ tool: "dsh_run", args: poisonArgs, ok: true }), /poisoned/);
    assert.equal(fs.existsSync(`${metricsFile}.lock`), false, "lock must be released in finally");
    // Subsequent calls still work.
    store.recordCall({ tool: "dsh_run", args: { model: "after-throw" }, ok: true });
    assert.equal(
      JSON.parse(fs.readFileSync(metricsFile, "utf8")).daily[localDateKey()]["dsh:after-throw"].calls,
      1
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
