// MCP Apps live monitor coverage: initialize capabilities, monitor resource
// listing/reading (including TRIHELM_MONITOR_HTML override and fallback), tool
// metadata, and structuredContent snapshots over real MCP stdio JSON-RPC.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  EXPECTED_VERSION,
  baseEnv,
  makeTempDir,
  makeTempGitRepo,
  readPayload,
  startMcpServer,
  writeMockCodex,
} from "./helpers.mjs";

const MONITOR_URI = "ui://trihelm/monitor.html";
const MONITOR_MIME = "text/html;profile=mcp-app";

function monitorEnv(tmpDir, extra = {}) {
  return {
    ...baseEnv(tmpDir, {
      dshBin: path.join(tmpDir, "absent-dsh"),
      zcodeBin: path.join(tmpDir, "absent-zcode"),
      codexBin: path.join(tmpDir, "absent-codex"),
    }),
    HOME: tmpDir,
    CLAUDE_BIN: path.join(tmpDir, "absent-claude"),
    ...extra,
  };
}

function assertSnapshotShape(snapshot) {
  assert.equal(typeof snapshot.generatedAt, "string");
  assert.ok(Number.isFinite(Date.parse(snapshot.generatedAt)));
  assert.equal(snapshot.version, EXPECTED_VERSION);

  assert.deepEqual(
    Object.keys(snapshot.summary).sort(),
    [
      "activeCooldownCount",
      "cacheHitRatePct",
      "cancelledJobs",
      "completedJobs",
      "externalCallsToday",
      "failedJobs",
      "orchestratedCallsToday",
      "reworkCallsToday",
      "runningJobs",
      "totalCachedTokensToday",
      "totalCallsToday",
      "totalCostUsdToday",
      "totalInputTokensToday",
      "totalJobs",
      "totalOutputTokensToday",
      "verdictRejectionsToday",
    ].sort()
  );

  assert.ok(Array.isArray(snapshot.pools));
  const poolIds = snapshot.pools.map((pool) => pool.id);
  for (const id of ["cc", "codex", "dsh", "zcode"]) {
    assert.ok(poolIds.includes(id), `built-in pool ${id} must always be present`);
  }
  assert.equal(new Set(poolIds).size, poolIds.length, "pool ids must be unique");
  for (const pool of snapshot.pools) {
    assert.ok(pool.kind === "builtin" || pool.kind === "acp", `unexpected pool.kind ${pool.kind}`);
    if (["cc", "codex", "dsh", "zcode"].includes(pool.id)) {
      assert.equal(pool.kind, "builtin");
    }
    assert.deepEqual(
      Object.keys(pool).sort(),
      [
        "available",
        "boundSessions",
        "busyWorkers",
        "enabled",
        "family",
        "id",
        "kind",
        "label",
        "maxConcurrency",
        "queuedWaiters",
        "todayCalls",
        "version",
      ].sort()
    );
  }

  assert.ok(Array.isArray(snapshot.cooldowns));
  assert.ok(Array.isArray(snapshot.jobs));
  assert.ok(Array.isArray(snapshot.todayByModel));
  assert.ok(Array.isArray(snapshot.routingStats));
  assert.ok(Array.isArray(snapshot.worktrees));

  assert.ok(snapshot.pricing && typeof snapshot.pricing === "object");
  assert.deepEqual(
    Object.keys(snapshot.pricing).sort(),
    [
      "autoSync",
      "customOverrideCount",
      "fetchedAt",
      "lastError",
      "lastSyncOutcome",
      "modelCount",
      "secondaryModelCount",
      "source",
      "stale",
      "syncing",
    ].sort()
  );
  assert.equal(snapshot.pricing.source, "models.dev");
  assert.ok(Number.isInteger(snapshot.pricing.secondaryModelCount));
  for (const row of snapshot.todayByModel) {
    assert.ok("costSource" in row, "todayByModel rows must expose costSource");
    assert.ok("pricingMatch" in row, "todayByModel rows must expose pricingMatch");
    assert.ok(row.origin === "orchestrated" || row.origin === "external");
    assert.equal(typeof row.source, "string");
    assert.ok(row.sourceLabel === null || typeof row.sourceLabel === "string");
  }

  assert.ok(snapshot.externalTelemetry && typeof snapshot.externalTelemetry === "object");
  assert.deepEqual(
    Object.keys(snapshot.externalTelemetry).sort(),
    ["scanLocalSessions", "sources", "totalCallsToday"].sort()
  );
  assert.equal(typeof snapshot.externalTelemetry.scanLocalSessions, "boolean");
  assert.ok(Array.isArray(snapshot.externalTelemetry.sources));
  assert.equal(typeof snapshot.externalTelemetry.totalCallsToday, "number");

  assert.deepEqual(
    Object.keys(snapshot.profile).sort(),
    [
      "acpAgents",
      "activeCodingPools",
      "availableBackends",
      "codexDailyEffort",
      "codexDailyModel",
      "codexHeavyEffort",
      "codexHeavyModel",
      "codexImageModel",
      "primaryCodingPool",
      "profilePath",
      "uiModel",
    ].sort()
  );
  assert.ok(Array.isArray(snapshot.profile.acpAgents));
  assert.ok(JSON.stringify(snapshot).length < 200_000);
}

test("MCP Apps: resources capability, monitor HTML fallback/override, tool metadata, and snapshot shapes", async () => {
  const tmpDir = makeTempDir("trihelm-monitor-");
  const server = startMcpServer(
    monitorEnv(tmpDir, {
      TRIHELM_MONITOR_HTML: "",
    })
  );
  const call = server.call;

  try {
    const init = await call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);
    assert.equal(typeof init.result.capabilities.tools, "object");
    assert.equal(typeof init.result.capabilities.resources, "object");

    // Resource listing advertises the MCP App HTML with the MCP App MIME.
    const listedResources = await call("resources/list", {});
    assert.ok(Array.isArray(listedResources.result.resources));
    const resource = listedResources.result.resources.find((r) => r.uri === MONITOR_URI);
    assert.ok(resource, "monitor resource must be listed");
    assert.equal(resource.mimeType, MONITOR_MIME);
    assert.equal(resource.name, "Trihelm Monitor");
    assert.equal(typeof resource.description, "string");
    assert.equal(resource._meta?.ui?.prefersBorder, false);

    // Default resources/read serves the shipped self-contained MCP App HTML bundle.
    const readBundled = await call("resources/read", { uri: MONITOR_URI });
    assert.equal(readBundled.error, undefined);
    const bundledContent = readBundled.result.contents[0];
    assert.equal(bundledContent.uri, MONITOR_URI);
    assert.equal(bundledContent.mimeType, MONITOR_MIME);
    assert.match(bundledContent.text, /<!doctype html>/i);
    assert.match(bundledContent.text, /Trihelm Live Monitor/);
    assert.doesNotMatch(bundledContent.text, /Trihelm Monitor UI bundle not found/);
    assert.doesNotMatch(bundledContent.text, /<(?:script|link)\b[^>]+(?:src|href)=["']https?:\/\//i);
    assert.ok(bundledContent.text.length > 10_000, "shipped monitor bundle must be non-trivial");
    assert.equal(bundledContent._meta?.ui?.prefersBorder, false);

    // Unknown resources are rejected with JSON-RPC -32602.
    const badResource = await call("resources/read", { uri: "ui://trihelm/unknown.html" });
    assert.equal(badResource.error?.code, -32602);
    assert.match(badResource.error?.message || "", /Resource not found/);

    // tools/list advertises all 24 tools with MCP App metadata for the monitor.
    const listedTools = await call("tools/list", {});
    const tools = listedTools.result.tools;
    assert.equal(tools.length, 24);
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    for (const name of [
      "worktree_checkpoint",
      "worktree_rollback",
      "worktree_merge",
      "trihelm_monitor",
      "trihelm_monitor_snapshot",
      "acp_run",
      "acp_close",
    ]) {
      assert.ok(byName[name], `missing tool ${name}`);
    }

    assert.equal(byName.trihelm_monitor._meta?.ui?.resourceUri, MONITOR_URI);
    const entrypoints = byName.trihelm_monitor._meta?.["com.google.antigravity/ui"]?.entrypoints;
    assert.ok(Array.isArray(entrypoints));
    assert.deepEqual(
      entrypoints.map((entry) => entry.type),
      ["aux_pane", "global"]
    );
    assert.ok(entrypoints.every((entry) => entry.title === "Trihelm Monitor"));
    assert.deepEqual(byName.trihelm_monitor_snapshot._meta?.ui?.visibility, ["app"]);

    // cc_run schema exposes opt-in caps and checkpoint/rollback controls.
    const ccProps = byName.cc_run.inputSchema.properties;
    assert.equal(ccProps.maxBudgetUsd.type, "number");
    assert.equal(ccProps.maxTurns.type, "integer");
    assert.equal(ccProps.maxConsecutiveToolErrors.type, "integer");
    assert.equal(ccProps.enableScopeHook.type, "boolean");
    assert.equal(ccProps.autoCheckpoint.type, "boolean");
    assert.equal(ccProps.rollbackOnScopeViolation.type, "boolean");
    for (const workerTool of ["codex_run", "dsh_run", "zcode_run", "cc_run"]) {
      const props = byName[workerTool].inputSchema.properties;
      assert.equal(props.autoCheckpoint.type, "boolean", `${workerTool} autoCheckpoint`);
      assert.equal(
        props.rollbackOnScopeViolation.type,
        "boolean",
        `${workerTool} rollbackOnScopeViolation`
      );
    }
    const dagNodeProps = byName.dag_run.inputSchema.properties.nodes.items.properties;
    for (const field of [
      "maxBudgetUsd",
      "maxTurns",
      "maxConsecutiveToolErrors",
      "enableScopeHook",
      "autoCheckpoint",
      "rollbackOnScopeViolation",
    ]) {
      assert.ok(dagNodeProps[field], `dag node schema missing ${field}`);
    }

    // trihelm_monitor emits summary text + full structuredContent snapshot.
    const monitorRes = await call("tools/call", {
      name: "trihelm_monitor",
      arguments: {},
    });
    assert.notEqual(monitorRes.result.isError, true);
    assert.equal(monitorRes.result.content[0].type, "text");
    assert.match(monitorRes.result.content[0].text, /Trihelm Monitor v1\.12\.0/);
    assert.match(monitorRes.result.content[0].text, /Pools: cc=/);
    const snapshot = monitorRes.result.structuredContent;
    assert.ok(snapshot && typeof snapshot === "object");
    assertSnapshotShape(snapshot);

    // trihelm_monitor_snapshot returns a concise one-line content summary (no
    // duplicated JSON blob) alongside structuredContent for the MCP App.
    const snapshotRes = await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { jobLimit: 10 },
    });
    assert.notEqual(snapshotRes.result.isError, true);
    assert.match(
      snapshotRes.result.content[0].text,
      /^Trihelm monitor snapshot \(\d+ jobs, \d+ running\)$/
    );
    assert.equal(snapshotRes.result.content[0].text.includes('"summary"'), false);
    assertSnapshotShape(snapshotRes.result.structuredContent);
    assert.ok(
      Buffer.byteLength(JSON.stringify(snapshotRes.result.structuredContent), "utf8") <=
        256 * 1024
    );
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP Apps: shipped monitor UI bundle ships bilingual switcher and no browser storage", () => {
  const bundled = fs.readFileSync(new URL("../ui/monitor.html", import.meta.url), "utf8");

  // Language switcher hook must exist in the shipped bundle.
  assert.ok(bundled.includes("toggle-lang"), "bundle must wire the language toggle");
  assert.ok(bundled.includes("btn-lang"), "bundle must style the language toggle");

  // Safe send review modal hooks must exist in the shipped bundle.
  assert.ok(bundled.includes("confirm-send-chat"), "bundle must include confirm-send-chat action");
  assert.ok(bundled.includes("copy-send-draft"), "bundle must include copy-send-draft action");
  assert.ok(bundled.includes("close-send-modal"), "bundle must include close-send-modal action");
  assert.ok(bundled.includes("send-draft-input"), "bundle must include editable send draft textarea");

  // Pricing sync hook must exist in the shipped bundle.
  assert.ok(bundled.includes("sync-pricing"), "bundle must include sync-pricing action");
  assert.ok(bundled.includes("refreshPricing"), "bundle must forward refreshPricing to snapshot");

  // esbuild's default ASCII charset emits non-ASCII copy as \uXXXX escapes;
  // decode them so assertions match the runtime strings.
  const decoded = bundled.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );
  assert.ok(decoded.includes("实时任务流"), "bundle must contain Chinese job stream title");
  assert.ok(decoded.includes("模型统计"), "bundle must contain Chinese model telemetry title");

  // Universal v1.12.0 origin filter and gateway cost badges (English + Chinese).
  for (const label of [
    "telemetry.filterAll",
    "telemetry.filterMcp",
    "telemetry.filterLocal",
    "pricing.srcGateway",
  ]) {
    assert.ok(decoded.includes(`"${label}"`), `bundle must contain i18n key ${label}`);
  }
  for (const copy of [
    '"All"',
    '"MCP"',
    '"Local"',
    "全部",
    "编排",
    "本地",
    "Gateway",
    "网关",
  ]) {
    assert.ok(decoded.includes(copy), `bundle must contain origin/gateway label ${copy}`);
  }

  // Strict MCP App sandbox policy: no browser storage APIs.
  assert.ok(!bundled.includes("localStorage"), "bundle must not reference localStorage");
  assert.ok(!bundled.includes("sessionStorage"), "bundle must not reference sessionStorage");
});

test("MCP Apps: TRIHELM_MONITOR_HTML override, live job snapshot, and worktree monitoring", async () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-monitor-live-",
    files: { "README.md": "# Monitor\n", "src/app.js": "export const v = 1;\n" },
  });
  const mockCodex = writeMockCodex(root);
  const customHtml = "<!doctype html><html><body>Custom Trihelm Monitor Override</body></html>";
  const server = startMcpServer({
    ...baseEnv(root, {
      dshBin: path.join(root, "absent-dsh"),
      zcodeBin: path.join(root, "absent-zcode"),
      codexBin: mockCodex,
    }),
    HOME: root,
    CLAUDE_BIN: path.join(root, "absent-claude"),
    TRIHELM_MONITOR_HTML: customHtml,
  });
  const call = server.call;

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });

    const read = await call("resources/read", { uri: MONITOR_URI });
    assert.equal(read.result.contents[0].text, customHtml);

    // Create a linked worktree + checkpoint, then dirty it so the monitor can
    // report its branch, checkpoint count, dirty count, and conflict status.
    const created = readPayload(
      await call("tools/call", {
        name: "worktree_create",
        arguments: { repoCwd: repoDir, name: "monitor-track" },
      })
    );
    const worktreePath = fs.realpathSync(created.worktreePath);
    const checkpoint = readPayload(
      await call("tools/call", {
        name: "worktree_checkpoint",
        arguments: { repoCwd: repoDir, worktreePath, label: "monitor-cp" },
      })
    );
    assert.match(checkpoint.checkpointId, /^cp-/);
    fs.writeFileSync(path.join(worktreePath, "monitor-dirty.txt"), "dirty\n", "utf8");

    // Run a real async mocked Codex turn to produce a durable job record.
    const startJob = readPayload(
      await call("tools/call", {
        name: "codex_run",
        arguments: {
          prompt: "MONITOR_JOB",
          cwd: repoDir,
          sandboxMode: "read-only",
          async: true,
        },
      })
    );
    assert.match(startJob.jobId, /^job-/);
    let jobView = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      jobView = readPayload(
        await call("tools/call", {
          name: "job_status",
          arguments: { jobId: startJob.jobId, waitSeconds: 5 },
        })
      );
      if (jobView.status === "completed" || jobView.status === "failed") break;
    }
    assert.equal(jobView.status, "completed");

    const snapRes = await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { repoCwd: repoDir, jobLimit: 10 },
    });
    const snapshot = snapRes.result.structuredContent;
    assertSnapshotShape(snapshot);

    assert.ok(snapshot.summary.completedJobs >= 1);
    assert.ok(snapshot.summary.totalJobs >= 1);
    assert.ok(snapshot.summary.totalCallsToday >= 1);

    const job = snapshot.jobs.find((entry) => entry.jobId === startJob.jobId);
    assert.ok(job, "expected monitor jobs to include the codex job");
    assert.equal(job.tool, "codex_run");
    assert.equal(job.status, "completed");
    assert.equal(typeof job.responsePreview, "string");
    assert.equal(job.response, undefined, "raw response must be stripped to responsePreview");
    assert.ok(job.responsePreview.length <= 800);
    assert.ok(Array.isArray(job.hookBlocks));
    assert.equal(typeof job.rolledBack, "boolean");
    assert.ok("checkpointId" in job);

    const wt = snapshot.worktrees.find((entry) => entry.path === worktreePath);
    assert.ok(wt, "expected monitor worktrees to include the created worktree");
    assert.ok(wt.branch && wt.branch.startsWith("orch/"));
    assert.equal(wt.checkpointsCount, 1);
    assert.equal(wt.latestCheckpointId, checkpoint.checkpointId);
    assert.equal(wt.dirtyFiles, 1);
    assert.equal(wt.conflictStatus, "dirty");
    assert.equal(wt.probeStatus, "ok");
    assert.equal(snapshot.worktreesProbeStatus, "ok");

    // A second snapshot within the TTL is served from the async cache and
    // stays fast (no synchronous git worktree/status subprocesses per poll).
    const cachedStartedAt = Date.now();
    const cachedRes = await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { repoCwd: repoDir, jobLimit: 10 },
    });
    assert.ok(Date.now() - cachedStartedAt < 1500, "cached monitor snapshot should be fast");
    assert.equal(cachedRes.result.structuredContent.worktreesProbeStatus, "ok");
    assert.equal(cachedRes.result.structuredContent.worktrees.length, 1);

    const monitorToolRes = await call("tools/call", {
      name: "trihelm_monitor",
      arguments: { repoCwd: repoDir, jobLimit: 10 },
    });
    assert.notEqual(monitorToolRes.result.isError, true);
    assert.match(monitorToolRes.result.content[0].text, /Worktrees: 1/);
    assert.equal(monitorToolRes.result.structuredContent.worktrees.length, 1);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP Apps: monitor snapshot compacts job fields and enforces the 256 KiB byte budget", async () => {
  const tmpDir = makeTempDir("trihelm-monitor-budget-");
  const jobsDir = path.join(tmpDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const now = Date.now();
  for (let i = 0; i < 60; i += 1) {
    const id = `job-synth-${String(i).padStart(3, "0")}`;
    const ts = new Date(now - (60 - i) * 1000).toISOString();
    const job = {
      jobId: id,
      tool: "codex_run",
      status: "completed",
      startedAt: ts,
      updatedAt: ts,
      finishedAt: ts,
      meta: { cwd: tmpDir, model: "m" },
      result: {
        response: "R".repeat(2000),
        verdict: { verdict: "ACCEPTED", summary: "ok" },
        hookBlocks: Array.from({ length: 25 }, (_, j) => ({
          toolName: "Write",
          paths: Array.from(
            { length: 6 },
            (_, k) => `deep/path/${i}/${j}/file-${k}-${"x".repeat(200)}.txt`
          ),
          reason: "X".repeat(500),
          matchedRule: "src/",
          ts,
        })),
        scopeAudit: {
          enforced: true,
          changedFiles: Array.from(
            { length: 80 },
            (_, j) => `src/${i}/changed-${j}-${"y".repeat(300)}.js`
          ),
          violations: Array.from({ length: 40 }, (_, j) => ({
            path: `bad/${i}/${j}-${"z".repeat(300)}.js`,
            reason: "forbidden_path",
            matchedRule: "**/secret/**",
          })),
          diffStat: { totalAdded: 10, totalDeleted: 2, files: [] },
        },
        errorInfo: {
          errorKind: "backend_error",
          reason: "some_reason",
          cap: 5,
          hint: "H".repeat(1000),
          extra: "should be stripped",
        },
      },
    };
    fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify(job), "utf8");
  }

  const server = startMcpServer(monitorEnv(tmpDir));
  const call = server.call;
  try {
    await call("initialize", { protocolVersion: "2025-03-26" });
    const res = await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { jobLimit: 500 },
    });
    assert.notEqual(res.result.isError, true, res.result.content?.[0]?.text);
    const snapshot = res.result.structuredContent;
    assert.ok(snapshot.jobs.length >= 1);
    assert.ok(snapshot.jobs.length <= 60, "jobLimit must clamp to 60");
    assert.equal(snapshot.truncated, true, "oversized snapshot must be marked truncated");
    assert.ok(
      Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= 256 * 1024,
      "serialized snapshot must stay within the 256 KiB budget"
    );

    for (const job of snapshot.jobs) {
      assert.ok(
        job.verdict === "ACCEPTED" || job.verdict === "REJECTED" || job.verdict === null,
        "verdict must be a string or null"
      );
      assert.ok(job.hookBlocks.length <= 10);
      for (const block of job.hookBlocks) {
        assert.ok(!block.reason || block.reason.length <= 160);
        assert.ok(!block.paths || block.paths.length <= 3);
      }
      assert.ok(job.scopeAudit.changedFiles.length <= 30);
      assert.ok(job.scopeAudit.violations.length <= 10);
      assert.ok(job.errorInfo);
      assert.deepEqual(
        Object.keys(job.errorInfo).sort(),
        ["cap", "errorKind", "hint", "reason"]
      );
      assert.ok(job.errorInfo.hint.length <= 200);
    }
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP Apps: monitor snapshot bounds a single running job with a 300 KB taskId within 256 KiB", async () => {
  const tmpDir = makeTempDir("trihelm-monitor-huge-taskid-");
  const jobsDir = path.join(tmpDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const ts = new Date().toISOString();
  fs.writeFileSync(
    path.join(jobsDir, "job-huge-task.json"),
    JSON.stringify({
      jobId: "job-huge-task",
      tool: "codex_run",
      status: "running",
      startedAt: ts,
      updatedAt: ts,
      meta: {
        cwd: tmpDir,
        model: "m".repeat(5000),
        acceptance: "a".repeat(5000),
        taskId: "T".repeat(300 * 1024),
      },
    }),
    "utf8"
  );
  const server = startMcpServer(monitorEnv(tmpDir));
  const call = server.call;
  try {
    await call("initialize", { protocolVersion: "2025-03-26" });
    const res = await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { jobLimit: 10 },
    });
    assert.notEqual(res.result.isError, true, res.result.content?.[0]?.text);
    const snapshot = res.result.structuredContent;
    assert.equal(snapshot.jobs.length, 1);
    assert.ok(snapshot.jobs[0].taskId.length <= 160);
    assert.ok(snapshot.jobs[0].model.length <= 120);
    assert.ok(snapshot.jobs[0].acceptance.length <= 300);
    assert.ok(
      Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= 256 * 1024,
      "single running job snapshot must stay within 256 KiB"
    );
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP Apps: monitor snapshot byte-budget fallback compacts oversized active jobs", async () => {
  const tmpDir = makeTempDir("trihelm-monitor-active-budget-");
  const jobsDir = path.join(tmpDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const now = Date.now();
  for (let i = 0; i < 30; i += 1) {
    const id = `job-running-${String(i).padStart(3, "0")}`;
    const ts = new Date(now - i * 1000).toISOString();
    fs.writeFileSync(
      path.join(jobsDir, `${id}.json`),
      JSON.stringify({
        jobId: id,
        tool: "codex_run",
        status: "running",
        startedAt: ts,
        updatedAt: ts,
        meta: { cwd: tmpDir, model: "m" },
        result: {
          hookBlocks: Array.from({ length: 40 }, (_, j) => ({
            toolName: "Write",
            paths: Array.from({ length: 8 }, (_, k) => `deep/${i}/${j}/file-${k}-${"x".repeat(250)}.txt`),
            reason: "R".repeat(500),
            matchedRule: "src/",
            ts,
          })),
          scopeAudit: {
            enforced: true,
            changedFiles: Array.from({ length: 60 }, (_, j) => `src/${i}/${j}-${"y".repeat(300)}.js`),
            violations: Array.from({ length: 30 }, (_, j) => ({
              path: `bad/${i}/${j}-${"z".repeat(300)}.js`,
              reason: "forbidden_path",
              matchedRule: "**/secret/**",
            })),
            diffStat: { totalAdded: 1, totalDeleted: 0, files: [] },
          },
        },
      }),
      "utf8"
    );
  }
  const server = startMcpServer(monitorEnv(tmpDir));
  const call = server.call;
  try {
    await call("initialize", { protocolVersion: "2025-03-26" });
    const res = await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { jobLimit: 60 },
    });
    assert.notEqual(res.result.isError, true, res.result.content?.[0]?.text);
    const snapshot = res.result.structuredContent;
    assert.equal(snapshot.truncated, true, "oversized active-job snapshot must be marked truncated");
    assert.ok(snapshot.jobs.length >= 1);
    assert.ok(
      Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= 256 * 1024,
      "compacted active jobs must fit strictly within 256 KiB"
    );
    for (const job of snapshot.jobs) {
      assert.equal(typeof job.jobId, "string");
      assert.equal(typeof job.tool, "string");
      assert.equal(typeof job.status, "string");
      assert.ok(job.taskId === null || job.taskId.length <= 64);
      assert.ok(job.model === null || job.model.length <= 64);
    }
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP Apps: missing TRIHELM_MONITOR_HTML file path falls back gracefully", async () => {
  const tmpDir = makeTempDir("trihelm-monitor-fallback-");
  const server = startMcpServer({
    ...monitorEnv(tmpDir),
    TRIHELM_MONITOR_HTML: path.join(tmpDir, "missing-monitor.html"),
  });
  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    const res = await server.call("resources/read", { uri: MONITOR_URI });
    assert.equal(res.error, undefined);
    assert.match(res.result.contents[0].text, /Trihelm Monitor UI bundle not found/);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
