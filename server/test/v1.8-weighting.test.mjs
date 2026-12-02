import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildRoutingOverview,
  normalizePreference,
  PREFERENCE_PROFILES,
  recommendWorkerPool,
  resolveWorkerProfiles,
  VALID_PREFERENCES,
  WORKER_PROFILES,
} from "../lib/router.mjs";
import { TelemetryStore } from "../lib/telemetry.mjs";

// A constant RNG makes Thompson samples deterministic without mocking the
// sampler, so scoring assertions stay stable across Node versions.
const constRng = () => 0.5;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function localDateKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function readMetrics(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function approx(actual, expected, tolerance = 1e-9, label = "value") {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ~${expected}, got ${actual}`
  );
}

function healthyPools() {
  return {
    dsh: { available: true, busyWorkers: 0, maxConcurrency: 3 },
    zcode: { available: true, busyWorkers: 0, maxConcurrency: 3 },
  };
}

// ---------------------------------------------------------------------------
// 1. Schema v3 -> v4 migration
// ---------------------------------------------------------------------------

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
    assert.deepEqual(summary.todayCallsByPool, { dsh: 5, zcode: 2, codex: 0 });
    assert.deepEqual(store.getTodayCallsByPool(now), {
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

// ---------------------------------------------------------------------------
// 2. Direct controller rework attribution
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 3. End-to-end effective duration
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 4. Fair token tracking + router token fallback
// ---------------------------------------------------------------------------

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
    const skipped = recommendWorkerPool({
      taskType: "feature",
      routingStats: stats,
      poolStates: healthyPools(),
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
      rng: constRng,
    });
    assert.ok(used.candidates.every((candidate) => candidate.metrics.usedTokenCost === true));
    assert.equal(used.candidates.find((c) => c.poolId === "dsh").breakdown.cost, 0.5);
    assert.equal(used.candidates.find((c) => c.poolId === "zcode").breakdown.cost, 0.5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Cold-start speed protection
// ---------------------------------------------------------------------------

test("speed is neutral until a pool has at least three effective duration samples", () => {
  const pools = healthyPools();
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
    rng: constRng,
  });
  const rawFast = rawOnly.candidates.find((candidate) => candidate.poolId === "dsh");
  assert.ok(rawFast.breakdown.speed > 0.5);
  assert.equal(rawFast.metrics.avgEffectiveDurationMs, null);
  assert.equal(rawFast.metrics.avgDurationMs, 100);
});

// ---------------------------------------------------------------------------
// 6. Quality-modulated multi-objective scoring
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 7. Preference validation and profile environment overrides
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 8. Backwards-compatible overview envelope
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 9. Codex Sol review regressions (findings #12–#16)
// ---------------------------------------------------------------------------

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
