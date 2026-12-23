// Regression tests for TelemetryStore orchestrated session/thread deduplication
// storage and resolveModelKey attribution for ACP turns.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TelemetryStore, resolveModelKey } from "../lib/telemetry.mjs";

test("TelemetryStore.getTodayOrchestratedSessionIds captures sync cc_run, codex threadId, and DAG sessionIds", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trihelm-telemetry-orch-"));
  const metricsPath = path.join(tmpDir, "metrics.json");
  const now = Date.now();
  try {
    const store = new TelemetryStore(metricsPath);
    assert.equal(store.getTodayOrchestratedSessionIds(now).size, 0);

    store.recordCall({
      tool: "cc_run",
      args: { prompt: "implement" },
      ok: true,
      result: { sessionId: "cc-sess-sync-1" },
      now,
    });
    store.recordCall({
      tool: "codex_run",
      args: { prompt: "review" },
      ok: true,
      result: { threadId: "codex-thread-sync-1" },
      now,
    });
    // DAG runDagBackend passes tool: "acp_run" / "cc_run" with args carrying sessionId
    // and result carrying sessionId.
    store.recordCall({
      tool: "acp_run",
      args: { agent: "kimi", sessionId: "dag-resume-sess-1" },
      ok: true,
      result: { sessionId: "dag-sess-1" },
      now,
    });

    const ids = store.getTodayOrchestratedSessionIds(now);
    for (const expected of [
      "cc-sess-sync-1",
      "codex-thread-sync-1",
      "dag-resume-sess-1",
      "dag-sess-1",
    ]) {
      assert.ok(ids.has(expected), `expected getTodayOrchestratedSessionIds to include ${expected}`);
    }

    // Yesterday's IDs must not leak into today's set.
    store.recordCall({
      tool: "cc_run",
      args: { prompt: "old" },
      ok: true,
      result: { sessionId: "yesterday-sess" },
      now: now - 2 * 24 * 60 * 60 * 1000,
    });
    assert.ok(!store.getTodayOrchestratedSessionIds(now).has("yesterday-sess"));

    // Persisted in metrics.json top-level `orchestratedSessions`, NOT inside `daily[day]`
    // (so getSummary model buckets never include synthetic non-model keys).
    const persisted = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
    const dayKey = Object.keys(persisted.orchestratedSessions)[0];
    assert.ok(Array.isArray(persisted.orchestratedSessions[dayKey]));
    const dayBuckets = persisted.daily[dayKey] || {};
    assert.ok(!Object.prototype.hasOwnProperty.call(dayBuckets, "__orchestratedSessionIds"));
    const summary = store.getSummary(now);
    assert.equal(summary.todayByModel.__orchestratedSessionIds, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveModelKey for acp_run prefers confirmed result.activeModel / selectedModel over requested args.model", () => {
  assert.equal(
    resolveModelKey(
      "acp_run",
      { agent: "kimi", model: "requested-model" },
      { activeModel: "actual-model" }
    ),
    "acp:kimi:actual-model"
  );
  assert.equal(
    resolveModelKey(
      "acp_run",
      { agent: "kimi", model: "requested-model" },
      { selectedModel: "selected-model" }
    ),
    "acp:kimi:selected-model"
  );
  // activeModel takes precedence over selectedModel and result.model.
  assert.equal(
    resolveModelKey(
      "acp_run",
      { agent: "kimi", model: "requested-model" },
      { activeModel: { modelId: "actual-obj" }, selectedModel: "selected-model", model: "other-model" }
    ),
    "acp:kimi:actual-obj"
  );
  // Null/failed before execution: keep args.model for cooldown/error tracking.
  assert.equal(
    resolveModelKey("acp_run", { agent: "kimi", model: "requested-model" }, null),
    "acp:kimi:requested-model"
  );
  assert.equal(
    resolveModelKey("acp_run", { agent: "kimi", model: "requested-model" }, {}),
    "acp:kimi:requested-model"
  );
});
