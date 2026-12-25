// End-to-end MCP stdio coverage for v1.12.0 universal ACP tools (`acp_run`,
// `acp_close`), ACP monitor pool/telemetry attribution, and external local
// session + ingest telemetry priced by a loopback gateway `/v1/models`.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import {
  EXPECTED_VERSION,
  baseEnv,
  makeTempDir,
  makeTempGitRepo,
  readPayload,
  startMcpServer,
} from "./helpers.mjs";

const MOCK_ACP_SOURCE = `
const readline = require("node:readline");
const fs = require("node:fs");

const sessions = new Map();
let nextSession = 1;
const logFile = process.env.MOCK_ACP_LOG || null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const configOptions = () => [
  {
    id: "model",
    category: "model",
    currentValue: "mock-model-alpha",
    options: [
      { value: "mock-model-alpha", name: "Mock Alpha" },
      { value: "mock-model-beta", name: "Mock Beta" },
    ],
  },
  {
    id: "mode",
    category: "mode",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
    ],
  },
];

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "mock-acp", version: "1.0.0" }, agentCapabilities: {} },
    });
    return;
  }
  if (msg.method === "session/new") {
    const sid = "mock-acp-sess-" + nextSession++;
    sessions.set(sid, true);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    const opt = configOptions().find((c) => c.id === msg.params.configId);
    if (opt) opt.currentValue = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt[0].text;
    if (logFile) fs.appendFileSync(logFile, text + "\\n", "utf8");
    const reply = text.includes("VERDICT_REQUEST")
      ? JSON.stringify({ verdict: "ACCEPTED", summary: "mock acp verdict ok", commands_run: [], findings: [], unverified: [] })
      : "MOCK_ACP_REPLY:" + text.split("\\n")[0];
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 40, cachedReadTokens: 20, totalTokens: 160 } },
    });
    return;
  }
  if (msg.method === "session/close") {
    sessions.delete(msg.params.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

async function callTool(server, name, args) {
  return readPayload(
    await server.call("tools/call", { name, arguments: args }, 30_000)
  );
}

test("MCP ACP E2E: acp_run (read_only verdict + allow_all scopeAudit) and acp_close update pools and telemetry", async (t) => {
  const tmpDir = makeTempDir("trihelm-acp-e2e-");
  const { repoDir } = makeTempGitRepo({
    prefix: "trihelm-acp-e2e-repo-",
    files: { "README.md": "# ACP E2E\n" },
  });
  const scriptPath = path.join(tmpDir, "mock-acp-server.cjs");
  fs.writeFileSync(scriptPath, MOCK_ACP_SOURCE, "utf8");
  const logFile = path.join(tmpDir, "prompts.log");
  const profilePath = path.join(tmpDir, "profile.json");
  fs.writeFileSync(
    profilePath,
    JSON.stringify({
      acpAgents: {
        "mock-acp": {
          label: "Mock ACP",
          command: scriptPath,
          args: [],
          model: "mock-model-alpha",
          family: "mock",
          enabled: true,
          maxConcurrency: 1,
        },
      },
    }),
    "utf8"
  );

  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: path.join(tmpDir, "absent-dsh"),
      zcodeBin: path.join(tmpDir, "absent-zcode"),
      codexBin: path.join(tmpDir, "absent-codex"),
    }),
    CLAUDE_BIN: path.join(tmpDir, "absent-claude"),
    HOME: tmpDir,
    TRIHELM_PROFILE_FILE: profilePath,
    MOCK_ACP_LOG: logFile,
  });

  t.after(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    try {
      fs.rmSync(path.dirname(repoDir), { recursive: true, force: true });
    } catch {}
  });

  const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

  const listed = await server.call("tools/list", {});
  const toolNames = listed.result.tools.map((tool) => tool.name);
  assert.equal(toolNames.length, 24);
  assert.ok(toolNames.includes("acp_run"));
  assert.ok(toolNames.includes("acp_close"));

  const status = await callTool(server, "orchestrator_status", {});
  const agents = status.acp?.agents || [];
  const mockAgent = agents.find((a) => a.id === "mock-acp");
  assert.ok(mockAgent, "orchestrator_status acp.agents must list mock-acp");
  assert.equal(mockAgent.enabled, true);
  assert.equal(mockAgent.available, true);
  assert.equal(
    status.profile?.effective?.acpAgents?.["mock-acp"]?.available,
    true,
    "profile.effective.acpAgents.<id>.available must align with live acp.agents availability"
  );

  const snapBefore = await server.call("tools/call", {
    name: "trihelm_monitor_snapshot",
    arguments: {},
  });
  const beforePools = snapBefore.result.structuredContent.pools;
  const poolBefore = beforePools.find((p) => p.id === "acp:mock-acp");
  assert.ok(poolBefore, "monitor snapshot must include acp:mock-acp pool");
  assert.equal(poolBefore.kind, "acp");

  // 1. Sync read_only + verdictMode turn.
  const verdictRes = await callTool(server, "acp_run", {
    agent: "mock-acp",
    prompt: "VERDICT_REQUEST review README",
    cwd: repoDir,
    permissionPolicy: "read_only",
    verdictMode: true,
    async: false,
  });
  assert.equal(verdictRes.sessionId !== null && Boolean(verdictRes.sessionId), true);
  assert.equal(verdictRes.parsedVerdict?.verdict, "ACCEPTED");

  // 2. Sync allow_all turn with allowedPaths scope audit.
  const writeRes = await callTool(server, "acp_run", {
    agent: "mock-acp",
    prompt: "EDIT_WRITE turn",
    cwd: repoDir,
    permissionPolicy: "allow_all",
    allowedPaths: ["README.md"],
    async: false,
  });
  assert.ok(String(writeRes.response).includes("MOCK_ACP_REPLY:EDIT_WRITE turn"));
  assert.ok(writeRes.scopeAudit, "allow_all acp_run must return scopeAudit");
  assert.equal(writeRes.scopeAudit.enforced, true);
  assert.deepEqual(writeRes.scopeAudit.violations, []);

  const closeRes = await callTool(server, "acp_close", {
    agent: "mock-acp",
    sessionId: writeRes.sessionId,
  });
  assert.equal(closeRes.closed, true);

  const snapAfter = await server.call("tools/call", {
    name: "trihelm_monitor_snapshot",
    arguments: {},
  });
  const snapshot = snapAfter.result.structuredContent;
  const poolAfter = snapshot.pools.find((p) => p.id === "acp:mock-acp");
  assert.ok(poolAfter, "acp:mock-acp pool must still exist after acp_close");
  assert.ok(poolAfter.todayCalls >= 2, `expected >=2 calls for acp:mock-acp, got ${poolAfter.todayCalls}`);
  assert.ok(
    snapshot.summary.orchestratedCallsToday >= 2,
    "orchestratedCallsToday must include acp_run turns"
  );

  // Model key format: resolveModelKey uses job.meta.model || result.activeModel.
  const acpRows = snapshot.todayByModel.filter(
    (row) => row.origin === "orchestrated" && row.key.startsWith("acp:mock-acp:")
  );
  assert.ok(
    acpRows.length >= 1,
    `todayByModel must record acp:mock-acp:<model> rows; got ${JSON.stringify(snapshot.todayByModel.map((r) => r.key))}`
  );
  assert.ok(acpRows.some((row) => row.key === "acp:mock-acp:mock-model-alpha"));
  assert.ok(acpRows.reduce((sum, row) => sum + row.calls, 0) >= 2);
});

test("MCP external telemetry E2E: local Kimi wire.jsonl + ingest JSONL priced via loopback gateway /v1/models", async (t) => {
  const tmpDir = makeTempDir("trihelm-ext-e2e-");
  const homeDir = path.join(tmpDir, "home");
  const kimiWireDir = path.join(homeDir, ".kimi-code", "sessions", "wd_x", "session_ext_1", "agents", "main");
  fs.mkdirSync(kimiWireDir, { recursive: true });

  const nowMs = Date.now();
  fs.writeFileSync(
    path.join(kimiWireDir, "wire.jsonl"),
    [
      JSON.stringify({ type: "metadata", time: nowMs }),
      JSON.stringify({
        type: "context.append_loop_event",
        time: nowMs,
        event: {
          type: "step.end",
          model: "gateway-only-k3.2-test",
          usage: { inputOther: 1_000_000, output: 500_000 },
        },
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  // Also write a second distinct external source through the ingest drop-in so
  // sources reporting is exercised beyond a single built-in scanner.
  fs.writeFileSync(
    path.join(tmpDir, "telemetry-events.jsonl"),
    JSON.stringify({
      ts: nowMs,
      source: "external-gateway-ingest",
      sourceLabel: "External Gateway Ingest",
      model: "gateway-only-k3.2-test",
      inputTokens: 2_000_000,
      outputTokens: 1_000_000,
      sessionId: "session-ingest-1",
    }) + "\n",
    "utf8"
  );

  const httpServer = http.createServer((req, res) => {
    if (req.url === "/v1/models" || req.url === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "gateway-only-k3.2-test",
              owned_by: "test-gateway",
              pricing: { prompt: "0.0000003", completion: "0.0000012" },
            },
          ],
        })
      );
      return;
    }
    // Serve an empty models.dev-style catalog for primary pricing sync so no
    // external network access is attempted.
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({}));
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const profilePath = path.join(tmpDir, "profile.json");
  fs.writeFileSync(
    profilePath,
    JSON.stringify({
      monitor: { scanLocalSessions: true },
      pricing: {
        autoDiscoverLocalGateway: false,
        sourceUrl: `${baseUrl}/models-dev`,
        secondaryUrls: [`${baseUrl}/v1/models`],
      },
    }),
    "utf8"
  );

  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: path.join(tmpDir, "absent-dsh"),
      zcodeBin: path.join(tmpDir, "absent-zcode"),
      codexBin: path.join(tmpDir, "absent-codex"),
    }),
    CLAUDE_BIN: path.join(tmpDir, "absent-claude"),
    HOME: homeDir,
    TRIHELM_PROFILE_FILE: profilePath,
    TRIHELM_PRICING_CACHE_FILE: path.join(tmpDir, "models-dev-pricing.json"),
    TRIHELM_DISABLE_LOCAL_SCAN: "0",
    TRIHELM_PRICING_DISABLE_FETCH: "0",
  });

  t.after(async () => {
    await server.close();
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await server.call("initialize", { protocolVersion: "2025-03-26" });
  const res = await server.call("tools/call", {
    name: "trihelm_monitor_snapshot",
    arguments: { refreshPricing: true },
  });
  assert.notEqual(res.result.isError, true, res.result.content?.[0]?.text);
  const snapshot = res.result.structuredContent;

  assert.ok(
    snapshot.pricing.secondaryModelCount >= 1,
    `expected secondaryModelCount >= 1, got ${snapshot.pricing.secondaryModelCount}`
  );

  const externalRows = snapshot.todayByModel.filter((row) => row.origin === "external");
  const matching = externalRows.filter((row) => row.model === "gateway-only-k3.2-test");
  assert.ok(
    matching.length >= 2,
    `expected external rows from Kimi + ingest for gateway-only-k3.2-test, got ${JSON.stringify(externalRows)}`
  );
  for (const row of matching) {
    assert.equal(row.costSource, "gateway", `expected gateway costSource for ${row.key}`);
    assert.ok(
      typeof row.costUsd === "number" && row.costUsd > 0,
      `expected non-zero costUsd for ${row.key}, got ${row.costUsd}`
    );
  }
  // Verify exact gateway cost math on the Kimi row: 1M input * $0.3/M + 0.5M output * $1.2/M = $0.90.
  const kimiRow = matching.find((row) => row.key === "local:kimi:gateway-only-k3.2-test");
  assert.ok(kimiRow, "expected Kimi external row local:kimi:gateway-only-k3.2-test");
  assert.ok(Math.abs(kimiRow.costUsd - 0.9) < 1e-6, `expected Kimi costUsd ~0.9, got ${kimiRow.costUsd}`);

  assert.ok(
    snapshot.summary.externalCallsToday >= 2,
    `expected externalCallsToday >= 2, got ${snapshot.summary.externalCallsToday}`
  );
  assert.equal(
    snapshot.externalTelemetry.totalCallsToday,
    snapshot.summary.externalCallsToday
  );
  const activeSources = (snapshot.externalTelemetry.sources || []).filter((s) => s.active);
  assert.ok(
    activeSources.length >= 2,
    `expected active external sources (kimi + ingest), got ${JSON.stringify(snapshot.externalTelemetry.sources)}`
  );
  const sourceIds = snapshot.externalTelemetry.sources.map((s) => s.id);
  assert.ok(sourceIds.includes("kimi"));
  assert.ok(sourceIds.includes("ingest"));
});

const MOCK_KIMI_WIRE_ACP_SOURCE = `
const readline = require("node:readline");
const fs = require("node:fs");
const path = require("node:path");

let nextSession = 1;
let wireDir = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

function ensureWireDir(sid) {
  const dir = path.join(process.env.HOME, ".kimi-code", "sessions", "wd_mock", sid, "agents", "main");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "wire.jsonl");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-kimi", version: "1.0.0" }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    const sid = "kimi-wire-resumed-sess";
    wireDir = ensureWireDir(sid);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    wireDir = ensureWireDir(sid);
    // Each turn appends 100 uncached + 20 cached input and 40 output tokens,
    // and intentionally omits ACP usage so postTurnUsageReader reads wire.jsonl.
    const entry = {
      type: "context.append_loop_event",
      time: Date.now(),
      sessionId: sid,
      event: {
        type: "step.end",
        model: "kimi-wire-test-model",
        usage: { inputOther: 100, inputCacheRead: 20, output: 40 },
      },
    };
    fs.appendFileSync(wireDir, JSON.stringify(entry) + "\\n", "utf8");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

test("MCP ACP E2E: hot-reloads profile.json for acp_run/acp_close/DAG without orchestrator_status and redacts public status", async (t) => {
  const tmpDir = makeTempDir("trihelm-acp-hotreload-");
  const { repoDir } = makeTempGitRepo({
    prefix: "trihelm-acp-hotreload-repo-",
    files: { "README.md": "# Hot reload\n" },
  });
  const scriptPath = path.join(tmpDir, "mock-acp-server.cjs");
  fs.writeFileSync(scriptPath, MOCK_ACP_SOURCE, "utf8");
  const profilePath = path.join(tmpDir, "profile.json");
  const writeProfile = (acpAgents, extra = {}) =>
    fs.writeFileSync(profilePath, JSON.stringify({ acpAgents, ...extra }), "utf8");

  writeProfile({
    "alpha-agent": {
      label: "Alpha Agent",
      command: scriptPath,
      args: ["--secret-flag", "TOP_SECRET_ARG_VALUE"],
      model: "mock-model-alpha",
      family: "mock",
      enabled: true,
      maxConcurrency: 5,
    },
  });

  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: path.join(tmpDir, "absent-dsh"),
      zcodeBin: path.join(tmpDir, "absent-zcode"),
      codexBin: path.join(tmpDir, "absent-codex"),
    }),
    CLAUDE_BIN: path.join(tmpDir, "absent-claude"),
    HOME: tmpDir,
    TRIHELM_PROFILE_FILE: profilePath,
    TRIHELM_PRICING_DISABLE_FETCH: "0",
  });

  t.after(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    try {
      fs.rmSync(path.dirname(repoDir), { recursive: true, force: true });
    } catch {}
  });

  await server.call("initialize", { protocolVersion: "2025-03-26" });

  // orchestrator_status must strip raw args and strip secondaryUrls userinfo.
  writeProfile(
    {
      "alpha-agent": {
        label: "Alpha Agent",
        command: scriptPath,
        args: ["--secret-flag", "TOP_SECRET_ARG_VALUE"],
        model: "mock-model-alpha",
        family: "mock",
        enabled: true,
        maxConcurrency: 5,
      },
    },
    { pricing: { secondaryUrls: ["http://user:TOP_SECRET_PASS@127.0.0.1:9/v1/models"] } }
  );
  const statusRes = await server.call("tools/call", {
    name: "orchestrator_status",
    arguments: {},
  });
  const statusText = statusRes.result.content[0].text;
  assert.ok(!statusText.includes("TOP_SECRET_ARG_VALUE"), "status must not leak raw acp args");
  assert.ok(!statusText.includes("TOP_SECRET_PASS"), "status must not leak secondaryUrls userinfo");
  const status = JSON.parse(statusText);
  const alphaStatus = status.acp.agents.find((a) => a.id === "alpha-agent");
  assert.ok(alphaStatus, "expected alpha-agent in status.acp.agents");
  assert.equal("args" in alphaStatus, false);
  assert.equal(alphaStatus.command, path.basename(scriptPath));
  assert.equal("args" in (status.profile.effective.acpAgents["alpha-agent"] || {}), false);
  const pubUrls = status.profile.effective.pricing?.secondaryUrls || [];
  for (const u of pubUrls) assert.ok(!u.includes("@"), `userinfo not stripped from ${u}`);

  // Unstarted pool maxConcurrency reflects profile maxConcurrency (5).
  const preSnap = await server.call("tools/call", {
    name: "trihelm_monitor_snapshot",
    arguments: {},
  });
  const prePool = preSnap.result.structuredContent.pools.find((p) => p.id === "acp:alpha-agent");
  assert.equal(prePool.maxConcurrency, 5);

  // DAG MCP schema must accept "acp:<agentId>" via oneOf pattern.
  const listed = await server.call("tools/list", {});
  const dagTool = listed.result.tools.find((tool) => tool.name === "dag_run");
  const backendSchema = dagTool.inputSchema.properties.nodes.items.properties.backend;
  assert.ok(Array.isArray(backendSchema.oneOf), "dag_run backend schema must use oneOf");
  const patternEntry = backendSchema.oneOf.find((s) => s.pattern);
  assert.ok(new RegExp(patternEntry.pattern).test("acp:beta-agent"));

  // Hot-edit profile.json: disable alpha-agent, enable beta-agent. Do NOT call
  // orchestrator_status between this write and the acp_run calls.
  writeProfile({
    "alpha-agent": {
      command: scriptPath,
      enabled: false,
    },
    "beta-agent": {
      label: "Beta Agent",
      command: scriptPath,
      args: [],
      model: "mock-model-alpha",
      family: "mock",
      enabled: true,
      maxConcurrency: 4,
    },
  });

  const disabledRes = await server.call("tools/call", {
    name: "acp_run",
    arguments: { agent: "alpha-agent", prompt: "should fail", cwd: repoDir, async: false },
  });
  assert.equal(disabledRes.result.isError, true, "alpha-agent disabled in hot profile must fail");

  const betaRes = await callTool(server, "acp_run", {
    agent: "beta-agent",
    prompt: "hot-loaded beta turn",
    cwd: repoDir,
    async: false,
  });
  assert.ok(String(betaRes.response).includes("hot-loaded beta turn"));

  // DAG dispatch with acp:<agentId> also hot-reloads profile.json: disable beta,
  // re-add alpha with updated model, and run a DAG worker on acp:alpha-agent.
  writeProfile({
    "beta-agent": { command: scriptPath, enabled: false },
    "alpha-agent": {
      label: "Alpha Agent v2",
      command: scriptPath,
      args: [],
      model: "mock-model-beta",
      family: "mock",
      enabled: true,
      maxConcurrency: 2,
    },
  });
  const dagRes = await callTool(server, "dag_run", {
    cwd: repoDir,
    async: false,
    nodes: [
      {
        id: "w1",
        kind: "worker",
        prompt: "DAG hot-loaded alpha turn",
        backend: "acp:alpha-agent",
      },
    ],
  });
  assert.equal(dagRes.status, "completed", `DAG should complete: ${JSON.stringify(dagRes)}`);
});

test("MCP ACP E2E: Kimi wire.jsonl postTurnUsageReader sums only current turn without cache double-count", async (t) => {
  const tmpDir = makeTempDir("trihelm-kimi-wire-");
  const { repoDir } = makeTempGitRepo({
    prefix: "trihelm-kimi-wire-repo-",
    files: { "README.md": "# Kimi wire\n" },
  });
  const scriptPath = path.join(tmpDir, "mock-kimi-wire.cjs");
  fs.writeFileSync(scriptPath, MOCK_KIMI_WIRE_ACP_SOURCE, "utf8");
  const profilePath = path.join(tmpDir, "profile.json");
  fs.writeFileSync(
    profilePath,
    JSON.stringify({
      acpAgents: {
        kimi: {
          label: "Mock Kimi",
          command: scriptPath,
          args: [],
          enabled: true,
          maxConcurrency: 1,
        },
      },
    }),
    "utf8"
  );

  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: path.join(tmpDir, "absent-dsh"),
      zcodeBin: path.join(tmpDir, "absent-zcode"),
      codexBin: path.join(tmpDir, "absent-codex"),
    }),
    CLAUDE_BIN: path.join(tmpDir, "absent-claude"),
    HOME: tmpDir,
    TRIHELM_PROFILE_FILE: profilePath,
  });

  t.after(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    try {
      fs.rmSync(path.dirname(repoDir), { recursive: true, force: true });
    } catch {}
  });

  await server.call("initialize", { protocolVersion: "2025-03-26" });

  // Pre-seed an earlier historical turn well before startedAt: must NEVER be counted.
  const wirePath = path.join(
    tmpDir,
    ".kimi-code",
    "sessions",
    "wd_mock",
    "kimi-wire-resumed-sess",
    "agents",
    "main",
    "wire.jsonl"
  );
  fs.mkdirSync(path.dirname(wirePath), { recursive: true });
  fs.writeFileSync(
    wirePath,
    JSON.stringify({
      type: "context.append_loop_event",
      time: Date.now() - 60_000,
      sessionId: "kimi-wire-resumed-sess",
      event: {
        type: "step.end",
        model: "kimi-wire-test-model",
        usage: { inputOther: 5000, inputCacheRead: 1000, output: 900 },
      },
    }) + "\n",
    "utf8"
  );

  const turn1 = await callTool(server, "acp_run", {
    agent: "kimi",
    prompt: "turn 1",
    cwd: repoDir,
    async: false,
  });
  assert.equal(turn1.sessionId, "kimi-wire-resumed-sess");
  // Exclusive buckets: inputTokens inclusive total = 120, uncached = 100, cached = 20, output = 40.
  assert.equal(turn1.usage.inputTokens, 120, `turn1 inputTokens: ${JSON.stringify(turn1.usage)}`);
  assert.equal(turn1.usage.cachedInputTokens, 20);
  assert.equal(turn1.usage.outputTokens, 40);
  // Check internal normalized uncached bucket is 100 (not 120).
  assert.equal(turn1.usage.uncachedInputTokens, 100);

  // Ensure wall clock advances at least 1ms so record index/timestamp advance cleanly.
  await new Promise((r) => setTimeout(r, 20));
  const turn2 = await callTool(server, "acp_run", {
    agent: "kimi",
    prompt: "turn 2",
    cwd: repoDir,
    sessionId: turn1.sessionId,
    async: false,
  });
  assert.equal(turn2.sessionId, turn1.sessionId);
  assert.equal(turn2.usage.inputTokens, 120, `turn2 inputTokens: ${JSON.stringify(turn2.usage)}`);
  assert.equal(turn2.usage.cachedInputTokens, 20);
  assert.equal(turn2.usage.outputTokens, 40);
  assert.equal(turn2.usage.uncachedInputTokens, 100);

  // Monitor snapshot todayByModel sums daily buckets: 240 input total, 40 cached, 80 output.
  const snap = (await server.call("tools/call", { name: "trihelm_monitor_snapshot", arguments: {} }))
    .result.structuredContent;
  const row = snap.todayByModel.find((r) => r.origin === "orchestrated" && r.source === "acp:kimi");
  assert.ok(row, `expected orchestrated kimi row, got ${JSON.stringify(snap.todayByModel)}`);
  assert.equal(row.inputTokens, 240, `cumulative inputTokens must be 240, got ${row.inputTokens}`);
  assert.equal(row.cachedInputTokens, 40, `cumulative cachedInputTokens must be 40`);
  assert.equal(row.outputTokens, 80, `cumulative outputTokens must be 80`);
});
