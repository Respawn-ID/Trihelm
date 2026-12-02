import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildRoutingOverview,
  classifyMaturity,
  recommendWorkerPool,
  sampleBeta,
  WORKER_PROFILES,
} from "../lib/router.mjs";
import {
  decayRoutingEntry,
  normalizeTaskType,
  resolvePoolId,
  ROUTING_HALF_LIFE_MS,
  TelemetryStore,
  VALID_TASK_TYPES,
} from "../lib/telemetry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "../index.mjs");
const MOCK_ZCODE = path.resolve(__dirname, "fixtures", "mock-zcode-app-server.mjs");
const DAY_MS = 24 * 60 * 60 * 1000;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function localDateKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function writeMockDsh(tmpDir, { name = "mock-dsh" } = {}) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-dsh" } } });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "mock-session-" + Date.now(), configOptions: [] },
    });
    return;
  }

  if (msg.method === "session/prompt") {
    const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
    const sessionId = msg.params && msg.params.sessionId;
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ECHO:" + text },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 5);
    return;
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function startMcpServer(env) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  child.stderr.resume();

  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id === undefined || !pending.has(msg.id)) return;
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    entry.resolve(msg);
  });

  child.on("exit", () => {
    for (const entry of pending.values()) {
      entry.reject(new Error("MCP server exited before replying"));
    }
    pending.clear();
  });

  const call = (method, params = {}, timeoutMs = 20_000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP call '${method}' timed out`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const close = async () => {
    try {
      child.stdin.end();
    } catch {}
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      child.kill("SIGTERM");
    } catch {}
    const done = await Promise.race([exited.then(() => true), delay(1_500).then(() => false)]);
    if (!done) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  };

  return { child, call, close };
}

function readMetrics(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// ---------------------------------------------------------------------------
// 1. Telemetry schema migration
// ---------------------------------------------------------------------------

test("telemetry v2 metrics.json migrates to v3 without losing daily, cooldowns, tasks, or loops", () => {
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
    assert.equal(migrated.version, 3);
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
    assert.equal(persisted.version, 3);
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

// ---------------------------------------------------------------------------
// 2. Exponential time decay
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 3. Anti-pollution: environment/quota/auth/cancel failures never affect routing
// ---------------------------------------------------------------------------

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
    assert.equal(envStore.readState().tasks["env-rework"].pendingRejection, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Scope violation attribution
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 5. Cross-taskId attribution and reviewer-hallucination protection
// ---------------------------------------------------------------------------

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
    assert.equal(store.readState().tasks["task-1"].pendingRejection, true);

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

// ---------------------------------------------------------------------------
// 6. Thompson Sampling router
// ---------------------------------------------------------------------------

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
  };

  const cold = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    rng: mulberry32(7),
  });
  assert.equal(cold.mode, "explore");
  assert.ok(["dsh", "zcode"].includes(cold.recommendedPool));
  assert.equal(cold.recommendedTool, `${cold.recommendedPool}_run`);
  assert.match(cold.reason, /cold start exploration/i);
  assert.equal(cold.candidates.length, 2);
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
  };

  const largeContextStats = {
    large_context: {
      dsh: { alpha: 0, beta: 50, samples: 5 },
      zcode: { alpha: 0, beta: 50, samples: 5 },
    },
  };
  const large = recommendWorkerPool({
    taskType: "large_context",
    routingStats: largeContextStats,
    poolStates: pools,
    rng: mulberry32(11),
  });
  assert.equal(large.recommendedPool, "zcode");
  assert.match(large.reason, /large_context capability/i);

  const cooled = recommendWorkerPool({
    taskType: "feature",
    routingStats: {},
    poolStates: pools,
    activeCooldowns: {
      "dsh:default-dsh": { backend: "dsh", blocksDispatch: true, errorKind: "rate_limited" },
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
      third: { available: true, busyWorkers: 0, maxConcurrency: 2 },
    },
    profiles,
    rng: mulberry32(51),
  });
  assert.equal(recommendation.recommendedPool, "third");
  assert.equal(recommendation.recommendedTool, "third_run");
  assert.equal(recommendation.candidates.length, 3);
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

// ---------------------------------------------------------------------------
// 7. MCP E2E: taskType schema, routing overview, dsh/zcode persistence
// ---------------------------------------------------------------------------

test("MCP E2E: status returns routing overview and dsh_run/zcode_run persist taskType", async () => {
  const tmpDir = makeTempDir("trihelm-v17-mcp-");
  const jobsDir = path.join(tmpDir, "jobs");
  const metricsFile = path.join(tmpDir, "metrics.json");
  const mockDsh = writeMockDsh(tmpDir);
  const mockZcode = path.join(tmpDir, "zcode-mock.mjs");
  fs.copyFileSync(MOCK_ZCODE, mockZcode);
  fs.chmodSync(mockZcode, 0o755);
  const absentCodex = path.join(tmpDir, "no-codex-here");

  const server = startMcpServer({
    DSH_BIN: mockDsh,
    DSH_MAX_CONCURRENCY: "2",
    ZCODE_BIN: mockZcode,
    ZCODE_MAX_CONCURRENCY: "2",
    CODEX_BIN: absentCodex,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
    ZCODE_DEFAULT_MODEL: "",
    ZCODE_DEFAULT_PROVIDER: "",
    JOBS_DIR: jobsDir,
    METRICS_FILE: metricsFile,
  });

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, "1.7.0");

    const listed = await server.call("tools/list", {});
    const tools = Object.fromEntries(listed.result.tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(tools.orchestrator_status.inputSchema.properties.taskType.enum, VALID_TASK_TYPES);
    assert.deepEqual(tools.dsh_run.inputSchema.properties.taskType.enum, VALID_TASK_TYPES);
    assert.deepEqual(tools.zcode_run.inputSchema.properties.taskType.enum, VALID_TASK_TYPES);
    assert.deepEqual(tools.codex_run.inputSchema.properties.taskType.enum, VALID_TASK_TYPES);
    assert.deepEqual(tools.codex_review.inputSchema.properties.taskType.enum, VALID_TASK_TYPES);
    assert.equal(tools.codex_review.inputSchema.properties.taskType.type, "string");
    assert.equal(tools.orchestrator_status.inputSchema.properties.taskType.type, "string");

    const statusRes = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: { taskType: "feature" },
    });
    assert.notEqual(statusRes.result.isError, true);
    const status = JSON.parse(statusRes.result.content[0].text);
    assert.equal(status.version, "1.7.0");
    assert.equal(status.routing.algorithm, "thompson_sampling_beta_decay");
    assert.equal(status.routing.halfLifeDays, 14);
    assert.equal(status.routing.activeRecommendation.taskType, "feature");
    assert.deepEqual(Object.keys(status.routing.byTaskType), [
      "feature",
      "bugfix",
      "test",
      "refactor",
      "large_context",
      "general",
    ]);

    const dshRes = await server.call("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "implement the feature",
        cwd: tmpDir,
        taskType: "feature",
        taskId: "mcp-dsh-task",
        timeoutMs: 20_000,
      },
    });
    assert.notEqual(dshRes.result.isError, true);
    const dshPayload = JSON.parse(dshRes.result.content[0].text);
    assert.equal(dshPayload.taskSummary.taskId, "mcp-dsh-task");

    const zcodeRes = await server.call("tools/call", {
      name: "zcode_run",
      arguments: {
        prompt: "fix the bug",
        cwd: tmpDir,
        taskType: "bugfix",
        taskId: "mcp-zcode-task",
        timeoutMs: 20_000,
      },
    });
    assert.notEqual(zcodeRes.result.isError, true);
    const zcodePayload = JSON.parse(zcodeRes.result.content[0].text);
    assert.equal(zcodePayload.taskSummary.taskId, "mcp-zcode-task");

    const metrics = readMetrics(metricsFile);
    assert.equal(metrics.version, 3);
    assert.equal(metrics.routingStats.feature.dsh.samples, 1);
    assert.ok(metrics.routingStats.feature.dsh.alpha >= 1);
    assert.equal(metrics.routingStats.bugfix.zcode.samples, 1);
    assert.ok(metrics.routingStats.bugfix.zcode.alpha >= 1);
    assert.equal(metrics.tasks["mcp-dsh-task"].authorPoolId, "dsh");
    assert.equal(metrics.tasks["mcp-dsh-task"].authorTaskType, "feature");
    assert.equal(metrics.tasks["mcp-zcode-task"].authorPoolId, "zcode");
    assert.equal(metrics.tasks["mcp-zcode-task"].authorTaskType, "bugfix");

    const focusedRes = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: { taskType: "large_context" },
    });
    const focused = JSON.parse(focusedRes.result.content[0].text);
    assert.equal(focused.routing.activeRecommendation.taskType, "large_context");
    assert.equal(focused.telemetry.routingStats.feature.dsh.samples, 1);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
