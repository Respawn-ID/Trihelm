import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ADAPTIVE_TASK_TYPES,
  buildRoutingOverview,
  classifyMaturity,
  recommendWorkerPool,
  sampleBeta,
  WORKER_PROFILES,
} from "../lib/router.mjs";
import { DshAcpPool } from "../lib/dsh-pool.mjs";
import { ZcodeAppServerPool } from "../lib/zcode-pool.mjs";
import {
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
    if (text.includes("BACKEND_CANCEL")) {
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      }, 5);
      return;
    }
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

function writeSettledPermissionDsh(
  tmpDir,
  resultFile,
  { name = "settled-permission-dsh" } = {}
) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const RESULT_FILE = ${JSON.stringify(resultFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sessionId = "settled-permission-session";
const permissionId = 9101;

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "settled-permission-dsh" } } });
    return;
  }

  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: [] } });
    return;
  }

  if (msg.method === "session/prompt") {
    // One stdout write keeps the terminal prompt response and the permission
    // request in the same readline batch, exactly like a backend that asks for
    // authority immediately after settling the turn.
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) +
        "\\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          id: permissionId,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              kind: "edit",
              title: "edit notes.txt",
              rawInput: { file_path: "notes.txt" },
            },
            options: [
              { optionId: "allow-1", kind: "allow_once" },
              { optionId: "deny-1", kind: "reject_once" },
            ],
          },
        }) +
        "\\n"
    );
    return;
  }

  if (msg.id === permissionId) {
    fs.writeFileSync(RESULT_FILE, JSON.stringify(msg.result || null));
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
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
    assert.deepEqual(envStore.readState().tasks["env-rework"].pendingRejection, {
      authorPoolId: "dsh",
      authorTaskType: "feature",
    });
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
    assert.equal(metrics.version, 4);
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

// ---------------------------------------------------------------------------
// 8. v1.7.0 regression coverage (Codex Sol independent review findings)
// ---------------------------------------------------------------------------

function createDshPoolForTest(mockDsh, tmpDir, options = {}) {
  return new DshAcpPool({
    dshBin: mockDsh,
    dshArgs: [],
    maxConcurrency: 2,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    resolveCwd: (cwd) => cwd || tmpDir,
    resolveTimeoutMs: (args, isAsync) =>
      Number(args?.timeoutMs) > 0 ? Number(args.timeoutMs) : isAsync ? 20_000 : 10_000,
    truncate: (s) => s,
    log: () => {},
    ...options,
  });
}

function createZcodePoolForTest(mockZcode, tmpDir, options = {}) {
  return new ZcodeAppServerPool({
    zcodeBin: mockZcode,
    maxConcurrency: 2,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    resolveCwd: (cwd) => cwd || tmpDir,
    resolveTimeoutMs: (args, isAsync) =>
      Number(args?.timeoutMs) > 0 ? Number(args.timeoutMs) : isAsync ? 20_000 : 10_000,
    truncate: (s) => s,
    log: () => {},
    env: { ...process.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "" },
    ...options,
  });
}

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

test("DSH backend-reported cancelled stopReason surfaces a typed AbortError", async () => {
  const tmp = makeTempDir("trihelm-v17-dsh-cancel-");
  try {
    const mockDsh = writeMockDsh(tmp);
    const pool = createDshPoolForTest(mockDsh, tmp);
    try {
      let caught = null;
      try {
        await pool.runPrompt({ prompt: "BACKEND_CANCEL", cwd: tmp, timeoutMs: 5_000 });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, "a cancelled stopReason must not resolve as a clean run");
      assert.equal(caught.name, "AbortError");
      assert.equal(caught.stopReason, "cancelled");
      assert.ok(caught.sessionId, "sessionId must be preserved for resumability");
      assert.ok(caught.workerId);

      const follow = await pool.runPrompt({ prompt: "after cancel", cwd: tmp, timeoutMs: 5_000 });
      assert.match(follow.response, /ECHO:after cancel/);
    } finally {
      pool.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ZCode backend-reported prompt_stopped surfaces a typed AbortError", async () => {
  const tmp = makeTempDir("trihelm-v17-zcode-stop-");
  try {
    const pool = createZcodePoolForTest(MOCK_ZCODE, tmp);
    try {
      let caught = null;
      try {
        await pool.runPrompt({ prompt: "BACKEND_STOP_TURN", cwd: tmp, timeoutMs: 5_000 });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, "prompt_stopped must not hang until timeout");
      assert.equal(caught.name, "AbortError");
      assert.equal(caught.stopReason, "prompt_stopped");
      assert.ok(caught.sessionId, "sessionId must be preserved for resumability");
      assert.ok(caught.workerId);

      const follow = await pool.runPrompt({ prompt: "AFTER_BACKEND_STOP", cwd: tmp });
      assert.match(follow.response, /ECHO:AFTER_BACKEND_STOP/);
    } finally {
      pool.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MCP strict taskType validation rejects invalid strings/numbers and accepts review advisory", async () => {
  const tmpDir = makeTempDir("trihelm-v17-tasktype-");
  const jobsDir = path.join(tmpDir, "jobs");
  const metricsFile = path.join(tmpDir, "metrics.json");
  const mockDsh = writeMockDsh(tmpDir);
  const absent = path.join(tmpDir, "absent-backend");

  const server = startMcpServer({
    DSH_BIN: mockDsh,
    DSH_MAX_CONCURRENCY: "1",
    ZCODE_BIN: absent,
    CODEX_BIN: absent,
    JOBS_DIR: jobsDir,
    METRICS_FILE: metricsFile,
  });

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, "1.7.0");

    const invalidNumber = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: { taskType: 42 },
    });
    assert.equal(invalidNumber.result.isError, true);
    assert.match(invalidNumber.result.content[0].text, /Invalid taskType/);

    const invalidString = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: { taskType: "not_a_task_type" },
    });
    assert.equal(invalidString.result.isError, true);
    assert.match(invalidString.result.content[0].text, /Valid values:/);

    const invalidDsh = await server.call("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "do work", cwd: tmpDir, taskType: 7 },
    });
    assert.equal(invalidDsh.result.isError, true);
    assert.match(invalidDsh.result.content[0].text, /Invalid taskType/);

    const invalidReview = await server.call("tools/call", {
      name: "codex_review",
      arguments: { cwd: tmpDir, taskType: "bogus" },
    });
    assert.equal(invalidReview.result.isError, true);
    assert.match(invalidReview.result.content[0].text, /Invalid taskType/);

    const normalized = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: { taskType: "  FEATURE " },
    });
    assert.notEqual(normalized.result.isError, true);
    const status = JSON.parse(normalized.result.content[0].text);
    assert.equal(status.routing.activeRecommendation.taskType, "feature");

    const review = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: { taskType: "review" },
    });
    assert.notEqual(review.result.isError, true);
    const reviewStatus = JSON.parse(review.result.content[0].text);
    assert.equal(reviewStatus.routing.activeRecommendation.mode, "not_applicable");
    assert.equal(reviewStatus.routing.activeRecommendation.adaptive, false);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Pass-2 surgical fixes (small-shape Beta, cooldown parity, attribution,
//    legacy migration, backend-stop accounting, DSH prompt settlement)
// ---------------------------------------------------------------------------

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

test("DSH denies a permission request arriving right after prompt settlement", async () => {
  const tmp = makeTempDir("trihelm-v17-dsh-settled-permission-");
  const resultFile = path.join(tmp, "permission-result.json");
  try {
    const mockDsh = writeSettledPermissionDsh(tmp, resultFile);
    const pool = createDshPoolForTest(mockDsh, tmp);
    try {
      const result = await pool.runPrompt({
        prompt: "SETTLED_PERMISSION",
        cwd: tmp,
        timeoutMs: 5_000,
        permissionPolicy: "allow_all",
      });
      assert.equal(result.stopReason, "end_turn");

      let parsed = null;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(resultFile)) {
          parsed = JSON.parse(fs.readFileSync(resultFile, "utf8"));
          break;
        }
        await delay(20);
      }

      assert.ok(parsed, "the client must answer the post-settlement permission request");
      assert.equal(parsed.outcome.outcome, "selected");
      assert.equal(
        parsed.outcome.optionId,
        "deny-1",
        "prompt settlement must revoke allow_all synchronously"
      );
      assert.notEqual(parsed.outcome.optionId, "allow-1");
      assert.equal(result.deniedActions.length, 1);
      assert.match(result.deniedActions[0].reason, /cancelled or timed out/i);
    } finally {
      pool.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
