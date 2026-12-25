// MCP stdio end-to-end coverage: tool surface, async jobs, wait-job, telemetry,
// routing preferences, DAG sync/async/resume, and ZCode runs.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";

import { VALID_TASK_TYPES } from "../lib/telemetry.mjs";
import {
  EXPECTED_VERSION,
  MOCK_ZCODE,
  SERVER_ENTRY,
  WAIT_JOB_ENTRY,
  baseEnv as helperBaseEnv,
  delay,
  expectMcpError,
  initGitRepo,
  localDateKey,
  makeTempDir,
  makeTempGitRepo,
  readJson,
  readLog,
  readMetrics,
  readPayload,
  runWaitJob as runWaitJobCli,
  startMcpServer as helperStartMcpServer,
  writeMockCodex,
  writeMockDsh,
  writeMockZcode,
} from "./helpers.mjs";

const WAIT_JOB_SCRIPT = WAIT_JOB_ENTRY;
const EXPECTED_TOOL_COUNT = 24;
const CLEAN_PROCESS_ENV = { ...process.env };
for (const key of [
  "ZCODE_DISABLED",
  "TRIHELM_DISABLE_ZCODE",
  "DSH_DISABLED",
  "TRIHELM_DISABLE_DSH",
  "CC_DISABLED",
  "TRIHELM_DISABLE_CC",
]) {
  delete CLEAN_PROCESS_ENV[key];
}

function startMcpServer(env = {}, options = {}) {
  return helperStartMcpServer(
    {
      ZCODE_DISABLED: "",
      TRIHELM_DISABLE_ZCODE: "",
      DSH_DISABLED: "",
      TRIHELM_DISABLE_DSH: "",
      CC_DISABLED: "",
      TRIHELM_DISABLE_CC: "",
      ...env,
    },
    options
  );
}

function assertToolList(listed, expected = []) {
  const tools = listed.result.tools;
  assert.equal(tools.length, EXPECTED_TOOL_COUNT);
  const toolNames = tools.map((tool) => tool.name);
  for (const required of ["acp_run", "acp_close"]) {
    assert.ok(toolNames.includes(required), `Missing required tool ${required}`);
  }
  for (const name of expected) {
    assert.ok(toolNames.includes(name), `Missing tool ${name}`);
  }
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

// Keep routing assertions deterministic regardless of whether the host happens
// to have a real `claude` binary installed; individual tests opt in explicitly.
function baseEnv(tmpDir, options = {}) {
  const env = helperBaseEnv(tmpDir, options);
  return {
    ...env,
    CLAUDE_BIN: options.claudeBin || path.join(tmpDir, "absent-claude"),
  };
}

function writeMockClaude(tmpDir, { name = "claude-mock.mjs" } = {}) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.0 (Claude Code mock)\\n");
  process.exit(0);
}
const promptIdx = args.indexOf("-p");
const prompt = promptIdx !== -1 ? args[promptIdx + 1] : "";
const modelIdx = args.indexOf("--model");
const model = modelIdx !== -1 ? args[modelIdx + 1] : "claude-mock-model";
const sessionIdx = args.indexOf("--resume");
const sessionId = sessionIdx !== -1 ? args[sessionIdx + 1] : "cc-session-mock-1";
const isWrite = !args.includes("--tools");
const hasSchema = args.includes("--json-schema");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (prompt.includes("CC_QUOTA_EXHAUSTED")) {
  send({ type: "system", subtype: "init", session_id: sessionId, model });
  send({
    type: "result",
    subtype: "error",
    is_error: true,
    session_id: sessionId,
    model,
    result: "HTTP 429: quota exceeded for mock claude",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  process.exit(0);
}

send({ type: "system", subtype: "init", session_id: sessionId, model });
send({
  type: "assistant",
  session_id: sessionId,
  message: {
    model,
    content: [
      { type: "tool_use", id: "cc-tool-1", name: isWrite ? "Write" : "Read", input: { path: "notes.txt" } },
    ],
  },
});

let response;
let structured = null;
const isProseVerdict = hasSchema && prompt.includes("CC_VERDICT_PROSE");
if (hasSchema) {
  structured = {
    verdict: "ACCEPTED",
    summary: "mock claude accepted",
    commands_run: [],
    findings: [],
    unverified: [],
  };
  response = isProseVerdict ? "Checking..." : JSON.stringify(structured);
} else if (isWrite) {
  fs.writeFileSync(path.join(process.cwd(), "cc-edit.txt"), "written by mock claude\\n", "utf8");
  response = "CC_WROTE_FILE:" + prompt;
} else {
  response = "CC_READ_ONLY:" + prompt;
}

send({
  type: "assistant",
  session_id: sessionId,
  message: { model, content: [{ type: "text", text: response }] },
});
send({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: sessionId,
  model,
  result: response,
  ...(structured ? { structured_output: structured } : {}),
  stop_reason: "end_turn",
  usage: {
    input_tokens: 120,
    cache_read_input_tokens: 30,
    output_tokens: 45,
  },
  total_cost_usd: 0.0123,
});
`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function writeGuardMockClaude(tmpDir, logFile, { name = "claude-guard-mock.mjs" } = {}) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const LOG_FILE = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);

function log(entry) {
  fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + "\\n", "utf8");
}

if (args.includes("--version")) {
  process.stdout.write("2.1.0 (Claude Code guard mock)\\n");
  process.exit(0);
}

const promptIdx = args.indexOf("-p");
const prompt = promptIdx !== -1 ? String(args[promptIdx + 1] || "") : "";
const modelIdx = args.indexOf("--model");
const model = modelIdx !== -1 ? String(args[modelIdx + 1]) : "claude-guard-model";
const sessionIdx = args.indexOf("--resume");
const sessionId = sessionIdx !== -1 ? String(args[sessionIdx + 1]) : "cc-guard-session-1";
const settingsIdx = args.indexOf("--settings");
const settingsPath = settingsIdx !== -1 ? args[settingsIdx + 1] : null;
let settings = null;
try {
  settings = settingsPath && fs.existsSync(settingsPath)
    ? JSON.parse(fs.readFileSync(settingsPath, "utf8"))
    : null;
} catch {}
log({ kind: "run", args, prompt, settings, settingsPath });
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "system", subtype: "init", session_id: sessionId, model });

if (prompt.includes("CC_GUARD_VIOLATION")) {
  const command = settings?.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command || null;
  if (command) {
    try {
      execFileSync("/bin/sh", ["-c", command], {
        input: JSON.stringify({
          tool_name: "Write",
          tool_input: { file_path: "unauthorized.txt" },
          cwd: process.cwd(),
        }),
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      log({ kind: "hook-exec", status: 0 });
    } catch (err) {
      log({
        kind: "hook-exec",
        status: typeof err.status === "number" ? err.status : 1,
        stderr: String(err.stderr || ""),
      });
    }
  }
  // Simulate a write that slipped past the hook so scopeAudit reports a
  // violation and rollbackOnScopeViolation restores the pre-turn checkpoint.
  fs.writeFileSync(path.join(process.cwd(), "unauthorized.txt"), "violating write\\n", "utf8");
}

const response = prompt.includes("CC_GUARD_VIOLATION")
  ? "CC_GUARD_RESPONSE"
  : "CC_GUARD_OK:" + prompt;
emit({
  type: "assistant",
  session_id: sessionId,
  message: { id: "msg-guard-1", model, content: [{ type: "text", text: response }] },
});
emit({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: sessionId,
  model,
  result: response,
  stop_reason: "end_turn",
  usage: { input_tokens: 20, cache_read_input_tokens: 5, output_tokens: 10 },
  total_cost_usd: 0.01,
});
`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function initRepo(dir) {
  return initGitRepo(dir, { "README.md": "# v1.8 DAG E2E\n" });
}

test("MCP stdio server exposes the tool surface, validates verdictMode, and forwards notifications/progress", async () => {
  const { root, repoDir } = makeTempGitRepo({ prefix: "trihelm-mcp-e2e-", files: { "README.md": "# Demo\n", "src/api/orders.js": "export const v = 1;\n" } });
  const mockDshBin = path.join(root, "mock-dsh.sh");
  const jobsDir = path.join(root, "jobs");

  fs.writeFileSync(
    mockDshBin,
    `#!/bin/sh
exec "${process.execPath}" -e '
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(o){ process.stdout.write(JSON.stringify(o) + "\\n"); }
rl.on("line", (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "mock" } } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-progress", configOptions: [] } });
  else if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const text = (m.params.prompt && m.params.prompt[0] && m.params.prompt[0].text) || "";
    if (text.includes("SIMULATE_QUOTA_EXHAUSTED")) {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "HTTP 429: insufficient_quota - You exceeded your current quota" } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "grep_search", kind: "search", status: "running" } } });
    setTimeout(() => {
      const verdict = JSON.stringify({ verdict: "ACCEPTED", summary: "All good", commands_run: [], findings: [], unverified: [] });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: verdict } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }, 120);
  }
});
'
`,
    { mode: 0o755 }
  );

  const server = startMcpServer({
    ...CLEAN_PROCESS_ENV,
    DSH_BIN: mockDshBin,
    CLAUDE_BIN: path.join(root, "absent-claude"),
    JOBS_DIR: jobsDir,
  });
  const rpc = server.call;
  const notifications = server.notifications;

  try {
    const init = await rpc("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    const listed = await rpc("tools/list", {});
    assertToolList(listed, ["worktree_create", "worktree_list", "worktree_cleanup", "codex_run", "dsh_run"]);

    // Reject verdictMode with sessionId
    const badVerdict = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "check", cwd: repoDir, verdictMode: true, sessionId: "old-sess" },
    });
    assert.equal(badVerdict.result.isError, true);
    assert.match(badVerdict.result.content[0].text, /fresh verifier context/);

    // Progress notification + parsedVerdict via sync dsh_run
    const okVerdict = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "verify repo", cwd: repoDir, verdictMode: true },
      _meta: { progressToken: "tok-42" },
    });
    assert.notEqual(okVerdict.result.isError, true);
    const body = JSON.parse(okVerdict.result.content[0].text);
    assert.equal(body.verdictMode, true);
    assert.equal(body.parsedVerdict.verdict, "ACCEPTED");

    const progNotices = notifications.filter(
      (n) => n.method === "notifications/progress" && n.params?.progressToken === "tok-42"
    );
    assert.ok(progNotices.length >= 1, "Expected at least one notifications/progress message");
    assert.equal(progNotices[0].params.progress, 1);

    // Async jobId high entropy check (16 hex chars)
    const asyncStart = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "async verify", cwd: repoDir, verdictMode: true, async: true },
    });
    const asyncBody = JSON.parse(asyncStart.result.content[0].text);
    assert.match(asyncBody.jobId, /^job-[a-z0-9]+-[0-9a-f]{16}$/);

    const polled = await rpc("tools/call", {
      name: "job_status",
      arguments: { jobId: asyncBody.jobId, waitSeconds: 5 },
      _meta: { progressToken: "tok-poll" },
    });
    const polledBody = JSON.parse(polled.result.content[0].text);
    assert.equal(polledBody.status, "completed");
    assert.equal(polledBody.result.parsedVerdict.verdict, "ACCEPTED");

    // Quota exhaustion detection: sync isError includes structured reportBeforeFallback hint
    const syncQuota = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "SIMULATE_QUOTA_EXHAUSTED", cwd: repoDir },
    });
    assert.equal(syncQuota.result.isError, true);
    assert.match(syncQuota.result.content[0].text, /"errorKind": "quota_exhausted"/);
    assert.match(syncQuota.result.content[0].text, /"reportBeforeFallback": true/);

    // Quota exhaustion detection: async job_status exposes structured errorInfo
    const asyncQuotaStart = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "SIMULATE_QUOTA_EXHAUSTED", cwd: repoDir, async: true, ignoreCooldown: true },
    });
    const asyncQuotaId = JSON.parse(asyncQuotaStart.result.content[0].text).jobId;
    const asyncQuotaPolled = await rpc("tools/call", {
      name: "job_status",
      arguments: { jobId: asyncQuotaId, waitSeconds: 5 },
    });
    const asyncQuotaBody = JSON.parse(asyncQuotaPolled.result.content[0].text);
    assert.equal(asyncQuotaBody.status, "failed");
    assert.equal(asyncQuotaBody.errorInfo.errorKind, "quota_exhausted");
    assert.equal(asyncQuotaBody.errorInfo.retryable, false);
    assert.equal(asyncQuotaBody.errorInfo.reportBeforeFallback, true);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("wait-job.mjs wakes immediately on async MCP job completion, supports --any/--all, and MCP exposes telemetry & spilled output", async () => {
  const { root, repoDir } = makeTempGitRepo({ prefix: "trihelm-wait-e2e-" });
  const mockDshBin = path.join(root, "mock-dsh.sh");
  const jobsDir = path.join(root, "jobs");
  const metricsFile = path.join(root, "metrics.json");

  fs.writeFileSync(
    mockDshBin,
    `#!/bin/sh
exec "${process.execPath}" -e '
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(o){ process.stdout.write(JSON.stringify(o) + "\\n"); }
rl.on("line", (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "mock-v13" } } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-" + Date.now() + "-" + Math.random(), configOptions: [] } });
  else if (m.method === "session/set_config_option") send({ jsonrpc: "2.0", id: m.id, result: { configOptions: [{ id: m.params.configId, currentValue: m.params.value }] } });
  else if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const text = (m.params.prompt && m.params.prompt[0] && m.params.prompt[0].text) || "";
    const delay = text.includes("SLOW") ? 600 : 180;
    const reply = text.includes("HUGE") ? ("START_" + "X".repeat(5000) + "_END") : ("OK:" + text);
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }, delay);
  }
});
'
`,
    { mode: 0o755 }
  );

  const server = startMcpServer({
      ...CLEAN_PROCESS_ENV,
      DSH_BIN: mockDshBin,
      CLAUDE_BIN: path.join(root, "absent-claude"),
      JOBS_DIR: jobsDir,
      METRICS_FILE: metricsFile,
      MAX_INLINE_RESPONSE_CHARS: "2000",
    });
  const rpc = server.call;
  const notifications = server.notifications;

  function runWaitJob(cliArgs) {
    return new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [WAIT_JOB_ENTRY, ...cliArgs], {
        env: { ...process.env, JOBS_DIR: jobsDir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d.toString()));
      p.stderr.on("data", (d) => (stderr += d.toString()));
      p.on("error", reject);
      p.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  try {
    const init = await rpc("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    // Start two concurrent async jobs: fast HUGE + slow normal
    const j1Res = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "HUGE_PAYLOAD", cwd: repoDir, async: true, model: "auto/deepseek-v4.1-flash" },
    });
    const j1 = JSON.parse(j1Res.result.content[0].text);
    assert.ok(j1.waitCommand && j1.waitCommand.includes("wait-job.mjs"));

    const j2Res = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "SLOW_TASK", cwd: repoDir, async: true, model: "auto/deepseek-v4.1-flash" },
    });
    const j2 = JSON.parse(j2Res.result.content[0].text);

    // --any wakes as soon as j1 finishes
    const anyWait = await runWaitJob(["--any", j1.jobId, j2.jobId]);
    assert.equal(anyWait.code, 0, anyWait.stderr);
    const anyOut = JSON.parse(anyWait.stdout);
    assert.equal(anyOut.event, "completed");
    assert.equal(anyOut.jobs.some((j) => j.status === "completed"), true);

    // --all waits for both to finish
    const allWait = await runWaitJob(["--all", j1.jobId, j2.jobId]);
    assert.equal(allWait.code, 0, allWait.stderr);
    const allOut = JSON.parse(allWait.stdout);
    assert.equal(allOut.event, "completed");
    assert.equal(allOut.jobs.every((j) => j.status === "completed"), true);

    // Verify spilled output file on j1
    const j1StatusRes = await rpc("tools/call", {
      name: "job_status",
      arguments: { jobId: j1.jobId, waitSeconds: 0 },
    });
    const j1Status = JSON.parse(j1StatusRes.result.content[0].text);
    assert.equal(j1Status.result.outputTruncated, true);
    assert.ok(j1Status.result.outputFile && fs.existsSync(j1Status.result.outputFile));
    assert.match(fs.readFileSync(j1Status.result.outputFile, "utf8"), /^START_X+_END$/);

    // Verify orchestrator_status exposes telemetry counts
    const statusRes = await rpc("tools/call", {
      name: "orchestrator_status",
      arguments: {},
    });
    const status = JSON.parse(statusRes.result.content[0].text);
    assert.equal(status.version, EXPECTED_VERSION);
    assert.equal(status.telemetry.totalCallsToday, 2);
    assert.equal(status.telemetry.todayByModel["dsh:auto/deepseek-v4.1-flash"].succeeded, 2);

    // Verify codex_run validates missing input image paths before dispatching
    const badImg = await rpc("tools/call", {
      name: "codex_run",
      arguments: { prompt: "edit image", cwd: repoDir, images: ["nonexistent-ref.png"] },
    });
    assert.equal(badImg.result.isError, true);
    assert.match(badImg.result.content[0].text, /Input image file does not exist/);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP E2E enforces cooldown pre-check with ignoreCooldown escape hatch, acceptance prompt, and verdict loop warning", async () => {
  const { root, repoDir } = makeTempGitRepo({ prefix: "trihelm-cooldown-e2e-" });
  const mockDshBin = path.join(root, "mock-dsh-v14.sh");
  const jobsDir = path.join(root, "jobs");
  const metricsFile = path.join(root, "metrics.json");

  fs.writeFileSync(
    mockDshBin,
    `#!/bin/sh
exec "${process.execPath}" -e '
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(o){ process.stdout.write(JSON.stringify(o) + "\\n"); }
rl.on("line", (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "mock-v14" } } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-" + Date.now() + "-" + Math.random(), configOptions: [] } });
  else if (m.method === "session/set_config_option") send({ jsonrpc: "2.0", id: m.id, result: { configOptions: [{ id: m.params.configId, currentValue: m.params.value }] } });
  else if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const text = (m.params.prompt && m.params.prompt[0] && m.params.prompt[0].text) || "";
    if (text.includes("TRIGGER_QUOTA")) {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "HTTP 429 quota exceeded" } });
      return;
    }
    let reply = "ECHO:" + text;
    if (text.includes("REJECT_ME")) {
      reply = JSON.stringify({
        verdict: "REJECTED",
        summary: "Still failing acceptance check",
        commands_run: [],
        findings: [{ severity: "high", file: "src/multi.js", line_start: 1, line_end: 3, evidence: "bug", fix: "fix it" }],
        unverified: []
      });
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});
'
`,
    { mode: 0o755 }
  );

  const server = startMcpServer({
      ...CLEAN_PROCESS_ENV,
      DSH_BIN: mockDshBin,
      CLAUDE_BIN: path.join(root, "absent-claude"),
      JOBS_DIR: jobsDir,
      METRICS_FILE: metricsFile,
    });
  const rpc = server.call;
  const notifications = server.notifications;

  try {
    await rpc("initialize", { protocolVersion: "2025-03-26" });

    // 1. Quota error puts model into cooldown
    const quotaErr = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "TRIGGER_QUOTA", cwd: repoDir, model: "deepseek-flash" },
    });
    assert.equal(quotaErr.result.isError, true);
    assert.match(quotaErr.result.content[0].text, /quota_exhausted/);

    // 2. Immediate follow-up on same model is blocked pre-dispatch without hitting backend
    const blocked = await rpc("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "NORMAL_CALL", cwd: repoDir, model: "deepseek-flash" },
    });
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /"cooldownBlocked": true/);

    // 3. Passing ignoreCooldown: true bypasses cooldown, succeeds, and clears cooldown
    const bypassed = await rpc("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "CHECK_ACCEPTANCE",
        cwd: repoDir,
        model: "deepseek-flash",
        taskId: "demo-task-1",
        acceptance: "All unit tests pass",
        ignoreCooldown: true,
      },
    });
    assert.notEqual(bypassed.result.isError, true);
    const bypassedPayload = JSON.parse(bypassed.result.content[0].text);
    assert.match(bypassedPayload.response, /Acceptance criteria: All unit tests pass/);
    assert.equal(bypassedPayload.taskSummary.taskId, "demo-task-1");
    assert.equal(bypassedPayload.taskSummary.attempt, 1);

    // 4. Two consecutive verdictMode REJECTED responses on same taskId trigger loopWarning
    const v1 = await rpc("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "REJECT_ME round 1",
        cwd: repoDir,
        model: "deepseek-flash",
        verdictMode: true,
        taskId: "review-loop-task",
      },
    });
    const v1Payload = JSON.parse(v1.result.content[0].text);
    assert.equal(v1Payload.parsedVerdict.verdict, "REJECTED");
    assert.equal(v1Payload.loopWarning, undefined);

    const v2 = await rpc("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "REJECT_ME round 2",
        cwd: repoDir,
        model: "deepseek-flash",
        verdictMode: true,
        taskId: "review-loop-task",
      },
    });
    const v2Payload = JSON.parse(v2.result.content[0].text);
    assert.equal(v2Payload.parsedVerdict.verdict, "REJECTED");
    assert.equal(v2Payload.loopWarning?.loopDetected, true);
    assert.equal(v2Payload.loopWarning?.reason, "verdict_rejected");
    assert.equal(v2Payload.loopWarning?.consecutiveFailures, 2);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("wait-job.mjs surfaces taskId, taskSummary, verdictConsistencyWarning, and loopWarning", () => {
  const jobsDir = makeTempDir("trihelm-v141-wait-");
  try {
    const jobId = "job-v141-summary";
    fs.writeFileSync(
      path.join(jobsDir, `${jobId}.json`),
      JSON.stringify({
        jobId,
        tool: "codex_run",
        status: "completed",
        startedAt: Date.now() - 2500,
        finishedAt: Date.now(),
        meta: { taskId: "task-auth-fix", model: "gpt-6.2-sol" },
        result: {
          parsedVerdict: { verdict: "REJECTED" },
          verdictConsistencyWarning: "Verifier returned ACCEPTED despite 1 blocking finding(s); downgraded to REJECTED.",
          taskSummary: { taskId: "task-auth-fix", attempt: 3, reworkAttempts: 1, verdictRejections: 2 },
          loopWarning: { loopDetected: true, reason: "verdict_rejected", consecutiveFailures: 2 },
        },
      }),
      "utf8"
    );

    const out = execFileSync(
      process.execPath,
      [WAIT_JOB_ENTRY, "--jobs-dir", jobsDir, jobId],
      { encoding: "utf8" }
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.event, "completed");
    assert.equal(parsed.jobs[0].taskId, "task-auth-fix");
    assert.equal(parsed.jobs[0].verdict, "REJECTED");
    assert.equal(parsed.jobs[0].taskSummary.verdictRejections, 2);
    assert.equal(parsed.jobs[0].loopWarning.loopDetected, true);
    assert.match(parsed.jobs[0].verdictConsistencyWarning, /downgraded to REJECTED/);
  } finally {
    fs.rmSync(jobsDir, { recursive: true, force: true });
  }
});
test("MCP end-to-end: dsh_run compacts large toolCalls, spills full >120k response without pre-truncation, and downgrades contradictory verdict", async () => {
  const tmpDir = makeTempDir("trihelm-v141-e2e-");
  const jobsDir = path.join(tmpDir, "jobs");
  const metricsFile = path.join(tmpDir, "metrics.json");
  const mockDsh = path.join(tmpDir, "mock-dsh-e2e.mjs");

  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import readline from "node:readline";
let seq = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-dsh-e2e" } } }) + "\\n");
  } else if (msg.method === "session/new") {
    seq += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "e2e-" + seq, configOptions: [] } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text.includes("HUGE_TOOLS")) {
      for (let i = 0; i < 16; i += 1) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "t-" + i,
              title: "tool " + i,
              kind: "read",
              status: i === 3 ? "failed" : "completed"
            }
          }
        }) + "\\n");
      }
      const huge = "A".repeat(130000) + "\\nTAIL_SENTINEL_130K";
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: huge } } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      return;
    }
    if (text.includes("BAD_VERDICT")) {
      const verdictJson = JSON.stringify({
        verdict: "ACCEPTED",
        summary: "Contradictory verdict",
        commands_run: [],
        findings: [{ severity: "critical", file: "a.js", line_start: 1, line_end: 2, evidence: "bug", fix: "fix" }],
        unverified: []
      });
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: verdictJson } } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      return;
    }
  }
});
`,
    "utf8"
  );
  fs.chmodSync(mockDsh, 0o755);

  const server = startMcpServer({
      ...CLEAN_PROCESS_ENV,
      DSH_BIN: mockDsh,
      CLAUDE_BIN: path.join(tmpDir, "absent-claude"),
      JOBS_DIR: jobsDir,
      METRICS_FILE: metricsFile,
    });
  const call = server.call;
  const notifications = server.notifications;

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });

    const r1 = await call("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "HUGE_TOOLS", cwd: tmpDir },
    });
    assert.equal(r1.result.isError, undefined);
    const p1 = JSON.parse(r1.result.content[0].text);
    assert.equal(p1.toolCallsSummary.total, 16);
    assert.equal(p1.toolCallsSummary.failed, 1);
    assert.equal(p1.toolCalls.length, 5); // 1 failed + 4 recent non-failed
    assert.ok(p1.toolCallsLogFile && fs.existsSync(p1.toolCallsLogFile));
    assert.equal(p1.outputTruncated, true);
    assert.ok(p1.outputTotalChars > 130_000, "full >120k output should reach spillLargeOutput intact");
    assert.ok(fs.readFileSync(p1.outputFile, "utf8").includes("TAIL_SENTINEL_130K"));

    const r2 = await call("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "BAD_VERDICT", cwd: tmpDir, verdictMode: true, taskId: "t-contradict" },
    });
    const p2 = JSON.parse(r2.result.content[0].text);
    assert.equal(p2.parsedVerdict.verdict, "REJECTED");
    assert.equal(p2.parsedVerdict.originalVerdict, "ACCEPTED");
    assert.match(p2.verdictConsistencyWarning, /downgraded to REJECTED/);
    assert.equal(p2.taskSummary.verdictRejections, 1);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("orchestrator_status probes DSH and ZCode concurrently and isolates failures", async () => {
  const tmpDir = makeTempDir("trihelm-v16-status-");
  const slowDsh = writeMockDsh(tmpDir, { initialDelay: 600, name: "slow-dsh" });
  const slowZcode = writeMockZcode(tmpDir, { capsDelay: 600, name: "slow-zcode" });
  const absentCodex = path.join(tmpDir, "no-codex-here");
  const server = startMcpServer({
    DSH_BIN: slowDsh,
    ZCODE_BIN: slowZcode,
    CODEX_BIN: absentCodex,
    CLAUDE_BIN: absentCodex,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
    ZCODE_DEFAULT_MODEL: "",
    ZCODE_DEFAULT_PROVIDER: "",
    JOBS_DIR: path.join(tmpDir, "jobs"),
    METRICS_FILE: path.join(tmpDir, "metrics.json"),
  });

  let badServer = null;
  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    const listed = await server.call("tools/list", {});
    assertToolList(listed);

    const started = Date.now();
    const statusRes = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: {},
    });
    const elapsed = Date.now() - started;
    const status = JSON.parse(statusRes.result.content[0].text);

    assert.equal(status.version, EXPECTED_VERSION);
    assert.equal(status.dsh.acpHandshake.ok, true);
    assert.equal(status.zcode.appServerHandshake.ok, true);
    assert.equal(status.zcode.appServerHandshake.capabilities.protocolVersion, "mock-status-1");
    assert.ok(
      elapsed < 1_100,
      `DSH and ZCode handshakes must run concurrently (~600ms), took ${elapsed}ms`
    );

    // Independent failure isolation: a dying DSH handshake must not hide a
    // healthy ZCode handshake (nor reject the whole status call).
    const badDsh = path.join(tmpDir, "bad-dsh.sh");
    fs.writeFileSync(badDsh, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const fastZcode = writeMockZcode(tmpDir, { capsDelay: 150, name: "fast-zcode" });
    badServer = startMcpServer({
      DSH_BIN: badDsh,
      ZCODE_BIN: fastZcode,
      CODEX_BIN: absentCodex,
      CLAUDE_BIN: absentCodex,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
      ZCODE_DEFAULT_MODEL: "",
      ZCODE_DEFAULT_PROVIDER: "",
      JOBS_DIR: path.join(tmpDir, "jobs-bad"),
      METRICS_FILE: path.join(tmpDir, "metrics-bad.json"),
    });

    const failed = await badServer.call("tools/call", {
      name: "orchestrator_status",
      arguments: {},
    });
    const failedStatus = JSON.parse(failed.result.content[0].text);
    assert.equal(failedStatus.version, EXPECTED_VERSION);
    assert.equal(failedStatus.dsh.acpHandshake.ok, false);
    assert.ok(failedStatus.dsh.acpHandshake.error);
    assert.equal(failedStatus.zcode.appServerHandshake.ok, true);
  } finally {
    if (badServer) await badServer.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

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
    CLAUDE_BIN: path.join(tmpDir, "no-claude-here"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
    ZCODE_DEFAULT_MODEL: "",
    ZCODE_DEFAULT_PROVIDER: "",
    JOBS_DIR: jobsDir,
    METRICS_FILE: metricsFile,
  });

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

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
    assert.equal(status.version, EXPECTED_VERSION);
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
    CLAUDE_BIN: absent,
    JOBS_DIR: jobsDir,
    METRICS_FILE: metricsFile,
  });

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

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

test("MCP stdio: initialize reports the package version, 24 tools, and strict multi-objective preference routing", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-status-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, { logFile, promptDelay: 5, quotaMarker: "QUOTA_EXHAUSTED", slowMarker: "SLOW_TIMEOUT" });
  const absentCodex = path.join(tmpDir, "no-codex");
  const server = startMcpServer(baseEnv(tmpDir, {
    dshBin: mockDsh,
    zcodeBin: MOCK_ZCODE,
    codexBin: absentCodex,
  }));

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    const listed = await server.call("tools/list", {});
    const tools = assertToolList(listed, [
      "orchestrator_status",
      "codex_run",
      "codex_review",
      "dsh_run",
      "zcode_run",
      "worktree_create",
      "job_status",
      "dag_run",
      "dag_resume",
    ]);
    assert.equal(tools.dag_run.inputSchema.properties.async.type, "boolean");
    assert.deepEqual(tools.dag_run.inputSchema.properties.preference.enum, [
      "balanced",
      "quality",
      "fast",
      "economy",
    ]);
    assert.deepEqual(tools.orchestrator_status.inputSchema.properties.preference.enum, [
      "balanced",
      "quality",
      "fast",
      "economy",
    ]);

    const status = readPayload(
      await server.call("tools/call", {
        name: "orchestrator_status",
        arguments: { taskType: "feature", preference: "fast" },
      })
    );
    assert.equal(status.version, EXPECTED_VERSION);
    assert.equal(status.routing.preference, "fast");
    assert.equal(status.routing.scoringModel, "quality_modulated_multi_objective");
    assert.equal(status.routing.activeRecommendation.taskType, "feature");
    assert.equal(status.routing.activeRecommendation.preference, "fast");
    assert.equal(status.routing.byTaskType.feature.preference, "fast");
    assert.ok(Array.isArray(status.routing.activeRecommendation.candidates));
    assert.ok(status.routing.activeRecommendation.candidates.length >= 2);
    for (const candidate of status.routing.activeRecommendation.candidates) {
      assert.equal(candidate.preference, "fast");
      assert.equal(typeof candidate.breakdown.quality, "number");
      assert.equal(typeof candidate.breakdown.speed, "number");
      assert.equal(typeof candidate.breakdown.cost, "number");
      assert.equal(typeof candidate.metrics.expectedSuccessRate, "number");
      assert.equal(typeof candidate.metrics.costWeight, "number");
      assert.equal(typeof candidate.metrics.budgetPressure, "number");
    }

    const badString = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: { taskType: "feature", preference: "turbo" },
    });
    assert.equal(badString.result.isError, true);
    assert.match(badString.result.content[0].text, /Invalid preference/i);

    const badNumber = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: { taskType: "feature", preference: 42 },
    });
    assert.equal(badNumber.result.isError, true);
    assert.match(badNumber.result.content[0].text, /Invalid preference/i);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio: ZCODE_DISABLED=1 cleanly disables the ZCode backend without spawning it", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-disabled-e2e-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, { promptDelay: 5 });
  const absentCodex = path.join(tmpDir, "no-codex");

  // Logging mock ZCode: records every spawn so the test can prove the ZCode
  // subprocess is NEVER started while the backend is disabled.
  const spawnMarker = path.join(tmpDir, "zcode-spawned.marker");
  const mockZcode = path.join(tmpDir, "zcode-logging-mock.mjs");
  fs.writeFileSync(
    mockZcode,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const MARKER = ${JSON.stringify(spawnMarker)};
fs.appendFileSync(MARKER, "SPAWNED\\n", "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "runtime/capabilities") {
    send({ id: msg.id, result: { protocolVersion: "mock-status-1" } });
    return;
  }
  send({ id: msg.id, result: {} });
});
`,
    "utf8"
  );
  fs.chmodSync(mockZcode, 0o755);

  const server = startMcpServer({
    ...baseEnv(tmpDir, { dshBin: mockDsh, zcodeBin: mockZcode, codexBin: absentCodex }),
    ZCODE_DISABLED: "1",
  });

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    // orchestrator_status still reports the configured bin, but marks the
    // backend disabled, skips the app-server handshake entirely, and routes
    // every adaptive task type (including large_context) to dsh.
    const status = readPayload(
      await server.call("tools/call", {
        name: "orchestrator_status",
        arguments: {},
      })
    );
    assert.equal(status.version, EXPECTED_VERSION);
    assert.equal(status.zcode.exists, true);
    assert.equal(status.zcode.disabled, true);
    assert.equal(status.zcode.appServerHandshake, null);
    assert.equal(status.routing.byTaskType.feature.recommendedPool, "dsh");
    assert.equal(status.routing.byTaskType.large_context.recommendedPool, "dsh");
    assert.equal(
      status.routing.byTaskType.large_context.candidates.find((c) => c.poolId === "zcode")
        .available,
      false
    );

    // zcode_run fails fast with a clear ZCODE_DISABLED error before touching
    // the pool.
    const runRes = await server.call("tools/call", {
      name: "zcode_run",
      arguments: { prompt: "must not run", cwd: repoDir },
    });
    assert.equal(runRes.result.isError, true);
    assert.match(runRes.result.content[0].text, /ZCODE_DISABLED/);

    // zcode_close returns a clean disabled payload without touching zcodePool.
    const closeRes = await server.call("tools/call", {
      name: "zcode_close",
      arguments: { sessionId: "never-created-session" },
    });
    const closed = JSON.parse(closeRes.result.content[0].text);
    assert.deepEqual(closed, {
      closed: false,
      disabled: true,
      sessionId: "never-created-session",
    });

    // dag_run with an auto worker node routes to dsh and never spawns ZCode.
    const dagRes = await server.call(
      "tools/call",
      {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          timeoutMs: 60_000,
          nodes: [
            {
              id: "auto-worker",
              kind: "worker",
              backend: "auto",
              taskType: "feature",
              prompt: "AUTO_WORKER_ROUTES_TO_DSH",
            },
          ],
        },
      },
      60_000
    );
    const dag = readPayload(dagRes);
    assert.equal(dag.status, "completed");
    const autoNode = dag.nodes.find((node) => node.id === "auto-worker");
    assert.equal(autoNode.status, "completed");
    assert.equal(autoNode.backend, "dsh");

    assert.equal(
      fs.existsSync(spawnMarker),
      false,
      "ZCode subprocess must never be spawned while ZCODE_DISABLED=1"
    );
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio: DSH_DISABLED=1 cleanly disables the DSH backend without spawning it", async () => {
  const tmpDir = makeTempDir("trihelm-dsh-disabled-e2e-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const absentCodex = path.join(tmpDir, "no-codex");
  const mockZcode = path.join(tmpDir, "zcode-mock.mjs");
  fs.copyFileSync(MOCK_ZCODE, mockZcode);
  fs.chmodSync(mockZcode, 0o755);

  // Logging mock DSH: records every spawn so the test can prove the DSH
  // subprocess is NEVER started while the backend is disabled.
  const spawnMarker = path.join(tmpDir, "dsh-spawned.marker");
  const mockDsh = path.join(tmpDir, "dsh-logging-mock.mjs");
  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import fs from "node:fs";
const MARKER = ${JSON.stringify(spawnMarker)};
fs.appendFileSync(MARKER, "SPAWNED\\n", "utf8");
process.exit(0);
`,
    "utf8"
  );
  fs.chmodSync(mockDsh, 0o755);

  const server = startMcpServer({
    ...baseEnv(tmpDir, { dshBin: mockDsh, zcodeBin: mockZcode, codexBin: absentCodex }),
    DSH_DISABLED: "1",
  });

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    const listed = await server.call("tools/list", {});
    assertToolList(listed, ["dsh_run", "dsh_close", "zcode_run", "dag_run"]);

    // orchestrator_status reports the configured DSH binary as disabled, skips
    // the ACP handshake entirely, and excludes DSH from adaptive routing.
    const status = readPayload(
      await server.call("tools/call", {
        name: "orchestrator_status",
        arguments: {},
      })
    );
    assert.equal(status.version, EXPECTED_VERSION);
    assert.equal(status.dsh.exists, true);
    assert.equal(status.dsh.disabled, true);
    assert.equal(status.dsh.acpHandshake, null);
    assert.equal(status.routing.byTaskType.feature.recommendedPool, "zcode");
    assert.equal(status.routing.byTaskType.large_context.recommendedPool, "zcode");
    assert.equal(
      status.routing.byTaskType.feature.candidates.find((c) => c.poolId === "dsh").available,
      false
    );
    assert.equal(
      status.routing.byTaskType.feature.candidates.find((c) => c.poolId === "zcode").available,
      true
    );

    // dsh_run fails fast with a clear DSH_DISABLED error before touching the pool.
    const runRes = await server.call("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "must not run", cwd: repoDir },
    });
    assert.equal(runRes.result.isError, true);
    assert.match(runRes.result.content[0].text, /DSH_DISABLED/);

    // dsh_close returns a clean disabled payload without touching dshPool.
    const closeRes = await server.call("tools/call", {
      name: "dsh_close",
      arguments: { sessionId: "never-created-dsh-session" },
    });
    assert.deepEqual(JSON.parse(closeRes.result.content[0].text), {
      closed: false,
      disabled: true,
      sessionId: "never-created-dsh-session",
    });

    // dag_run auto worker routes to ZCode and never spawns DSH.
    const dagRes = await server.call(
      "tools/call",
      {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          timeoutMs: 60_000,
          nodes: [
            {
              id: "auto-worker",
              kind: "worker",
              backend: "auto",
              taskType: "feature",
              prompt: "AUTO_WORKER_ROUTES_TO_ZCODE",
            },
          ],
        },
      },
      60_000
    );
    const dag = readPayload(dagRes);
    assert.equal(dag.status, "completed");
    const autoNode = dag.nodes.find((node) => node.id === "auto-worker");
    assert.equal(autoNode.status, "completed");
    assert.equal(autoNode.backend, "zcode");

    assert.equal(
      fs.existsSync(spawnMarker),
      false,
      "DSH subprocess must never be spawned while DSH_DISABLED=1"
    );
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio: dag_run executes parallel dsh/zcode workers, a zero-LLM shell, and a cross-family review with clean telemetry", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-dag-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, { logFile, promptDelay: 5, quotaMarker: "QUOTA_EXHAUSTED", slowMarker: "SLOW_TIMEOUT" });
  const mockCodex = writeMockCodex(tmpDir);
  const server = startMcpServer(baseEnv(tmpDir, {
    dshBin: mockDsh,
    zcodeBin: MOCK_ZCODE,
    codexBin: mockCodex,
  }));

  try {
    const response = await server.call(
      "tools/call",
      {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          preference: "fast",
          autoWorktree: true,
          maxConcurrency: 2,
          timeoutMs: 60_000,
          nodes: [
            {
              id: "dsh-track",
              kind: "worker",
              backend: "dsh",
              permissionPolicy: "allow_all",
              taskType: "feature",
              taskId: "v18-e2e:dsh-track",
              prompt: "IMPLEMENT_DSH_TRACK",
            },
            {
              id: "zcode-track",
              kind: "worker",
              backend: "zcode",
              permissionPolicy: "allow_all",
              taskType: "feature",
              taskId: "v18-e2e:zcode-track",
              prompt: "IMPLEMENT_ZCODE_TRACK",
            },
            {
              id: "verify",
              kind: "shell",
              dependsOn: ["dsh-track", "zcode-track"],
              // Explicit integration checkout: both worker tracks ran in
              // isolated worktrees, so a cwd-less fan-in is intentionally rejected.
              cwd: repoDir,
              argv: [process.execPath, "-e", "console.log('DETERMINISTIC_SHELL_OK')"],
            },
            {
              id: "review",
              kind: "review",
              backend: "auto",
              dependsOn: ["verify"],
              prompt: "Review the combined tracks. verify={{nodes.verify.summary}}",
            },
          ],
        },
      },
      60_000
    );
    const result = readPayload(response);

    assert.equal(result.status, "completed");
    assert.equal(result.preference, "fast");
    assert.match(result.dagId, /^dag-/);
    assert.ok(fs.existsSync(result.checkpointFile));
    assert.deepEqual(result.summaryCounts, {
      completed: 4,
      failed: 0,
      paused_quota: 0,
      blocked: 0,
      skipped: 0,
      cancelled: 0,
    });
    assert.equal(result.createdWorktrees.length, 2);
    const worktreeNodes = new Set(result.createdWorktrees.map((entry) => entry.nodeId));
    assert.deepEqual(worktreeNodes, new Set(["dsh-track", "zcode-track"]));
    for (const entry of result.createdWorktrees) {
      assert.ok(fs.existsSync(entry.worktreePath), `Missing worktree ${entry.worktreePath}`);
      assert.match(entry.branch, /^orch\//);
    }

    const nodes = Object.fromEntries(result.nodes.map((node) => [node.id, node]));
    assert.equal(nodes["dsh-track"].status, "completed");
    assert.equal(nodes["dsh-track"].backend, "dsh");
    assert.equal(nodes["zcode-track"].status, "completed");
    assert.equal(nodes["zcode-track"].backend, "zcode");
    assert.equal(nodes.verify.status, "completed");
    assert.match(nodes.verify.summary, /DETERMINISTIC_SHELL_OK/);
    assert.equal(nodes.review.status, "completed");
    assert.equal(nodes.review.backend, "codex");
    assert.equal(nodes.review.verdict, "ACCEPTED");

    // Each parent DAG call is a coordinator, not a backend turn: only the three
    // child backend turns may land in daily telemetry.
    const metrics = readMetrics(tmpDir);
    const daily = metrics.daily[localDateKey()];
    assert.ok(daily, "expected today's telemetry bucket");
    const dailyKeys = Object.keys(daily);
    assert.ok(dailyKeys.some((key) => key.startsWith("dsh:")), "expected dsh telemetry");
    assert.ok(dailyKeys.some((key) => key.startsWith("zcode:")), "expected zcode telemetry");
    assert.ok(dailyKeys.some((key) => key.startsWith("codex:")), "expected codex review telemetry");
    assert.ok(!dailyKeys.some((key) => /dag_run|dag_resume/.test(key)));
    assert.ok(!dailyKeys.some((key) => key.startsWith("orchestrator:dag")));
    const dshCalls = dailyKeys
      .filter((key) => key.startsWith("dsh:"))
      .reduce((sum, key) => sum + (daily[key].calls || 0), 0);
    const zcodeCalls = dailyKeys
      .filter((key) => key.startsWith("zcode:"))
      .reduce((sum, key) => sum + (daily[key].calls || 0), 0);
    assert.equal(dshCalls, 1);
    assert.equal(zcodeCalls, 1);

    const featureStats = metrics.routingStats.feature;
    assert.ok(featureStats.dsh.samples >= 1, "DSH worker must feed routingStats.feature");
    assert.ok(featureStats.zcode.samples >= 1, "ZCode worker must feed routingStats.feature");

    const prompts = readLog(logFile);
    assert.equal(prompts.filter((line) => line.includes("IMPLEMENT_DSH_TRACK")).length, 1);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio: per-worktree test and review tracks keep isolated effective workspaces", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-track-review-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, { logFile, promptDelay: 5, quotaMarker: "QUOTA_EXHAUSTED", slowMarker: "SLOW_TIMEOUT" });
  const mockCodex = writeMockCodex(tmpDir);
  const server = startMcpServer(
    baseEnv(tmpDir, {
      dshBin: mockDsh,
      zcodeBin: MOCK_ZCODE,
      codexBin: mockCodex,
    })
  );

  try {
    const response = await server.call(
      "tools/call",
      {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          preference: "fast",
          autoWorktree: true,
          maxConcurrency: 2,
          timeoutMs: 60_000,
          nodes: [
            {
              id: "api",
              kind: "worker",
              backend: "dsh",
              permissionPolicy: "allow_all",
              taskType: "feature",
              prompt: "IMPLEMENT_API_TRACK",
            },
            {
              id: "api-test",
              kind: "shell",
              dependsOn: ["api"],
              argv: [process.execPath, "-e", "console.log('API_TEST_OK')"],
            },
            {
              id: "api-review",
              kind: "review",
              backend: "codex",
              dependsOn: ["api-test"],
              prompt: "Review the API track only.",
            },
            {
              id: "ui",
              kind: "worker",
              backend: "zcode",
              permissionPolicy: "allow_all",
              taskType: "feature",
              prompt: "IMPLEMENT_UI_TRACK",
            },
            {
              id: "ui-test",
              kind: "shell",
              dependsOn: ["ui"],
              argv: [process.execPath, "-e", "console.log('UI_TEST_OK')"],
            },
            {
              id: "ui-review",
              kind: "review",
              backend: "codex",
              dependsOn: ["ui-test"],
              prompt: "Review the UI track only.",
            },
          ],
        },
      },
      60_000
    );
    const result = readPayload(response);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.summaryCounts, {
      completed: 6,
      failed: 0,
      paused_quota: 0,
      blocked: 0,
      skipped: 0,
      cancelled: 0,
    });
    assert.equal(result.createdWorktrees.length, 2);

    const worktrees = new Map(
      result.createdWorktrees.map((entry) => [entry.nodeId, entry.worktreePath])
    );
    const nodes = Object.fromEntries(result.nodes.map((node) => [node.id, node]));
    for (const track of ["api", "ui"]) {
      const worktreePath = worktrees.get(track);
      assert.ok(worktreePath && fs.existsSync(worktreePath), `missing ${track} worktree`);
      assert.equal(nodes[`${track}-test`].effectiveWorkspace, worktreePath);
      assert.equal(nodes[`${track}-review`].effectiveWorkspace, worktreePath);
      assert.equal(nodes[`${track}-review`].status, "completed");
      assert.equal(nodes[`${track}-review`].verdict, "ACCEPTED");
    }
    assert.match(nodes["api-test"].summary, /API_TEST_OK/);
    assert.match(nodes["ui-test"].summary, /UI_TEST_OK/);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio: async dag_run returns jobId/waitCommand and wakes through wait-job.mjs", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-async-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, { logFile, promptDelay: 5, quotaMarker: "QUOTA_EXHAUSTED", slowMarker: "SLOW_TIMEOUT" });
  const absentCodex = path.join(tmpDir, "no-codex");
  const server = startMcpServer(baseEnv(tmpDir, {
    dshBin: mockDsh,
    zcodeBin: MOCK_ZCODE,
    codexBin: absentCodex,
  }));

  try {
    const started = readPayload(
      await server.call("tools/call", {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: true,
          timeoutMs: 60_000,
          nodes: [
            {
              id: "async-worker",
              kind: "worker",
              backend: "dsh",
              taskType: "bugfix",
              prompt: "ASYNC_DAG_WORKER",
            },
            {
              id: "async-shell",
              kind: "shell",
              dependsOn: ["async-worker"],
              argv: [process.execPath, "-e", "console.log('ASYNC_DAG_SHELL_OK')"],
            },
          ],
        },
      })
    );
    assert.equal(started.status, "running");
    assert.match(started.jobId, /^job-/);
    assert.match(started.waitCommand, /wait-job\.mjs/);
    assert.ok(started.waitCommand.includes(started.jobId));

    const waiter = spawn(
      process.execPath,
      [WAIT_JOB_SCRIPT, "--timeout-ms", "30000", started.jobId],
      {
        env: { ...process.env, JOBS_DIR: path.join(tmpDir, "jobs") },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let waiterOut = "";
    waiter.stdout.on("data", (chunk) => {
      waiterOut += chunk.toString();
    });
    waiter.stderr.resume();
    const exitCode = await new Promise((resolve) => waiter.once("exit", resolve));
    assert.equal(exitCode, 0, `wait-job failed: ${waiterOut}`);
    const wake = JSON.parse(waiterOut);
    assert.equal(wake.event, "completed");
    assert.equal(wake.jobs[0].jobId, started.jobId);
    assert.equal(wake.jobs[0].status, "completed");

    const status = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: started.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(status.status, "completed");
    assert.equal(status.result.status, "completed");
    assert.equal(status.result.summaryCounts.completed, 2);
    const asyncNodes = Object.fromEntries(status.result.nodes.map((node) => [node.id, node]));
    assert.match(asyncNodes["async-shell"].summary, /ASYNC_DAG_SHELL_OK/);

    const daily = readMetrics(tmpDir).daily[localDateKey()];
    assert.ok(!Object.keys(daily).some((key) => /dag_run|dag_resume/.test(key)));
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio: dag_run pauses on quota and dag_resume patchNodes switches backend without re-running completed nodes", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-patch-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, { logFile, promptDelay: 5, quotaMarker: "QUOTA_EXHAUSTED", slowMarker: "SLOW_TIMEOUT" });
  const absentCodex = path.join(tmpDir, "no-codex");
  const server = startMcpServer(baseEnv(tmpDir, {
    dshBin: mockDsh,
    zcodeBin: MOCK_ZCODE,
    codexBin: absentCodex,
  }));

  try {
    const paused = readPayload(
      await server.call(
        "tools/call",
        {
          name: "dag_run",
          arguments: {
            cwd: repoDir,
            async: false,
            timeoutMs: 60_000,
            nodes: [
              {
                id: "quota-worker",
                kind: "worker",
                backend: "dsh",
                taskType: "bugfix",
                prompt: "QUOTA_EXHAUSTED",
              },
              {
                id: "after-quota",
                kind: "shell",
                dependsOn: ["quota-worker"],
                argv: [process.execPath, "-e", "console.log('AFTER_QUOTA_OK')"],
              },
            ],
          },
        },
        60_000
      )
    );
    assert.equal(paused.status, "paused_quota");
    assert.equal(paused.reportBeforeFallback, true);
    assert.deepEqual(paused.pausedQuotaNodeIds, ["quota-worker"]);
    const pausedNodes = Object.fromEntries(paused.nodes.map((node) => [node.id, node]));
    assert.equal(pausedNodes["quota-worker"].status, "paused_quota");
    assert.equal(pausedNodes["quota-worker"].reportBeforeFallback, true);
    assert.match(pausedNodes["quota-worker"].errorInfo.errorKind, /quota/);
    assert.equal(pausedNodes["after-quota"].status, "blocked");
    assert.match(paused.resumeHint, /report to the user before switching/i);
    assert.equal(readLog(logFile).length, 1);

    const resumed = readPayload(
      await server.call(
        "tools/call",
        {
          name: "dag_resume",
          arguments: {
            dagId: paused.dagId,
            async: false,
            timeoutMs: 60_000,
            patchNodes: [
              {
                id: "quota-worker",
                backend: "zcode",
                prompt: "RECOVERED_AFTER_QUOTA",
              },
            ],
          },
        },
        60_000
      )
    );
    assert.equal(resumed.status, "completed");
    assert.deepEqual(resumed.summaryCounts, {
      completed: 2,
      failed: 0,
      paused_quota: 0,
      blocked: 0,
      skipped: 0,
      cancelled: 0,
    });
    const resumedNodes = Object.fromEntries(resumed.nodes.map((node) => [node.id, node]));
    assert.equal(resumedNodes["quota-worker"].status, "completed");
    assert.equal(resumedNodes["quota-worker"].backend, "zcode");
    assert.match(resumedNodes["quota-worker"].summary, /RECOVERED_AFTER_QUOTA/);
    assert.match(resumedNodes["after-quota"].summary, /AFTER_QUOTA_OK/);
    // The paused DSH node was patched, never silently retried on dsh.
    assert.equal(readLog(logFile).length, 1);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio: dag_resume skipNodes bypasses a failed shell and never re-runs completed worker nodes", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-skip-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, { logFile, promptDelay: 5, quotaMarker: "QUOTA_EXHAUSTED", slowMarker: "SLOW_TIMEOUT" });
  const absentCodex = path.join(tmpDir, "no-codex");
  const server = startMcpServer(baseEnv(tmpDir, {
    dshBin: mockDsh,
    zcodeBin: MOCK_ZCODE,
    codexBin: absentCodex,
  }));

  try {
    const failed = readPayload(
      await server.call(
        "tools/call",
        {
          name: "dag_run",
          arguments: {
            cwd: repoDir,
            async: false,
            timeoutMs: 60_000,
            nodes: [
              {
                id: "skip-worker",
                kind: "worker",
                backend: "dsh",
                taskType: "test",
                prompt: "SKIP_WORKER_OK",
              },
              {
                id: "failing-shell",
                kind: "shell",
                dependsOn: ["skip-worker"],
                argv: [process.execPath, "-e", "process.exit(1)"],
              },
              {
                id: "downstream",
                kind: "shell",
                dependsOn: ["failing-shell"],
                argv: [process.execPath, "-e", "console.log('DOWNSTREAM_OK')"],
              },
            ],
          },
        },
        60_000
      )
    );
    assert.equal(failed.status, "failed");
    const failedNodes = Object.fromEntries(failed.nodes.map((node) => [node.id, node]));
    assert.equal(failedNodes["skip-worker"].status, "completed");
    assert.equal(failedNodes["failing-shell"].status, "failed");
    assert.equal(failedNodes.downstream.status, "blocked");
    assert.equal(readLog(logFile).length, 1);

    const resumed = readPayload(
      await server.call(
        "tools/call",
        {
          name: "dag_resume",
          arguments: {
            dagId: failed.dagId,
            async: false,
            timeoutMs: 60_000,
            skipNodes: ["failing-shell"],
          },
        },
        60_000
      )
    );
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.summaryCounts.completed, 2);
    assert.equal(resumed.summaryCounts.skipped, 1);
    const resumedNodes = Object.fromEntries(resumed.nodes.map((node) => [node.id, node]));
    assert.equal(resumedNodes["skip-worker"].status, "completed");
    assert.equal(resumedNodes["skip-worker"].attempts, 1);
    assert.equal(resumedNodes["failing-shell"].status, "skipped");
    assert.match(resumedNodes.downstream.summary, /DOWNSTREAM_OK/);
    // The completed worker was not re-run during the resume.
    assert.equal(readLog(logFile).length, 1);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio rejects null preference, over-limit concurrency, and malformed resume mutations before queuing", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-strict-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const absent = path.join(tmpDir, "absent");
  const server = startMcpServer(baseEnv(tmpDir, {
    dshBin: absent,
    zcodeBin: absent,
    codexBin: absent,
  }));
  const jobsDir = path.join(tmpDir, "jobs");

  try {
    expectMcpError(
      await server.call("tools/call", {
        name: "orchestrator_status",
        arguments: { preference: null },
      }),
      /Invalid preference/i
    );
    expectMcpError(
      await server.call("tools/call", {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          maxConcurrency: 5,
          nodes: [
            { id: "S", kind: "shell", argv: [process.execPath, "-e", "console.log('x')"] },
          ],
        },
      }),
      /maximum is 4|maxConcurrency/i
    );
    expectMcpError(
      await server.call("tools/call", {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          preference: null,
          nodes: [
            { id: "S", kind: "shell", argv: [process.execPath, "-e", "console.log('x')"] },
          ],
        },
      }),
      /Invalid preference/i
    );

    const completed = readPayload(
      await server.call("tools/call", {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          nodes: [
            { id: "S", kind: "shell", argv: [process.execPath, "-e", "console.log('VALID')"] },
          ],
        },
      })
    );
    assert.equal(completed.status, "completed");

    const jobsBefore = fs.existsSync(jobsDir)
      ? fs.readdirSync(jobsDir).filter((name) => name.startsWith("job-") && name.endsWith(".json"))
          .length
      : 0;

    expectMcpError(
      await server.call("tools/call", {
        name: "dag_resume",
        arguments: { dagId: completed.dagId, preference: null },
      }),
      /Invalid preference/i
    );
    expectMcpError(
      await server.call("tools/call", {
        name: "dag_resume",
        arguments: { dagId: completed.dagId, async: true, patchNodes: "not-an-array" },
      }),
      /patchNodes.*array/i
    );
    expectMcpError(
      await server.call("tools/call", {
        name: "dag_resume",
        arguments: {
          dagId: completed.dagId,
          async: true,
          patchNodes: [
            {
              id: "S",
              forceRerun: true,
              command: "echo both",
              argv: ["echo", "both"],
            },
          ],
        },
      }),
      /both .*command.*argv|exactly one execution mode/i
    );
    expectMcpError(
      await server.call("tools/call", {
        name: "dag_resume",
        arguments: {
          dagId: completed.dagId,
          async: true,
          rewireDependencies: [{ nodeId: "S", dependsOn: ["S"] }],
        },
      }),
      /itself|cycle/i
    );
    expectMcpError(
      await server.call("tools/call", {
        name: "dag_resume",
        arguments: { dagId: completed.dagId, async: true, skipNodes: [42] },
      }),
      /skipNodes/i
    );

    const jobsAfter = fs.existsSync(jobsDir)
      ? fs.readdirSync(jobsDir).filter((name) => name.startsWith("job-") && name.endsWith(".json"))
          .length
      : 0;
    assert.equal(jobsAfter, jobsBefore, "invalid async resumes must fail before job creation");

    // A concurrent async resume must be rejected before a second job is
    // created, not queued and failed later inside the job runner.
    const runningResume = readPayload(
      await server.call("tools/call", {
        name: "dag_resume",
        arguments: {
          dagId: completed.dagId,
          async: true,
          timeoutMs: 10_000,
          patchNodes: [
            {
              id: "S",
              forceRerun: true,
              argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
            },
          ],
        },
      })
    );
    assert.equal(runningResume.status, "running");
    expectMcpError(
      await server.call("tools/call", {
        name: "dag_resume",
        arguments: { dagId: completed.dagId, async: true },
      }),
      /DAG .* is already running/
    );
    const cancelledJob = readPayload(
      await server.call("tools/call", {
        name: "job_cancel",
        arguments: { jobId: runningResume.jobId },
      })
    );
    assert.equal(cancelledJob.cancelled, true);
    assert.equal(cancelledJob.status, "cancelling");
    const cancelledStatus = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: runningResume.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(cancelledStatus.status, "cancelled");
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP stdio enforces graph timeout in sync and async dag_run and forwards node.timeoutMs", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-timeout-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, { logFile, promptDelay: 5, quotaMarker: "QUOTA_EXHAUSTED", slowMarker: "SLOW_TIMEOUT" });
  const absentCodex = path.join(tmpDir, "no-codex");
  const server = startMcpServer(baseEnv(tmpDir, {
    dshBin: mockDsh,
    zcodeBin: MOCK_ZCODE,
    codexBin: absentCodex,
  }));

  try {
    // 1) Sync graph timeout aborts the active shell and returns a cancelled result.
    const syncStarted = Date.now();
    const syncTimedOut = readPayload(
      await server.call(
        "tools/call",
        {
          name: "dag_run",
          arguments: {
            cwd: repoDir,
            async: false,
            timeoutMs: 150,
            nodes: [
              {
                id: "slow-shell",
                kind: "shell",
                argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
              },
            ],
          },
        },
        10_000
      )
    );
    assert.equal(syncTimedOut.status, "cancelled");
    assert.ok(Date.now() - syncStarted < 2500, "sync DAG timeout was not applied promptly");

    // 2) Async graph timeout is armed too and surfaces through the job result.
    const asyncStarted = Date.now();
    const started = readPayload(
      await server.call("tools/call", {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: true,
          timeoutMs: 150,
          nodes: [
            {
              id: "slow-async-shell",
              kind: "shell",
              argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
            },
          ],
        },
      })
    );
    assert.equal(started.status, "running");
    const asyncStatus = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: started.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(asyncStatus.status, "completed");
    assert.equal(asyncStatus.result.status, "cancelled");
    assert.ok(Date.now() - asyncStarted < 3000, "async DAG timeout was not applied");

    // 3) node.timeoutMs must reach the backend runner. The mock DSH sleeps
    // 1500ms for SLOW_TIMEOUT, so a forwarded 120ms timeout fails fast.
    const nodeStarted = Date.now();
    const nodeTimedOut = readPayload(
      await server.call(
        "tools/call",
        {
          name: "dag_run",
          arguments: {
            cwd: repoDir,
            async: false,
            timeoutMs: 10_000,
            nodes: [
              {
                id: "slow-worker",
                kind: "worker",
                backend: "dsh",
                permissionPolicy: "read_only",
                prompt: "SLOW_TIMEOUT",
                timeoutMs: 120,
              },
            ],
          },
        },
        10_000
      )
    );
    assert.equal(nodeTimedOut.status, "failed");
    const slowWorker = nodeTimedOut.nodes.find((node) => node.id === "slow-worker");
    assert.equal(slowWorker.status, "failed");
    assert.ok(Date.now() - nodeStarted < 1200, "node.timeoutMs was not forwarded");
    assert.match(
      `${slowWorker.errorInfo?.errorKind || ""} ${slowWorker.errorTail || ""}`,
      /timeout|timed out/i
    );

    // 4) Graph timeout is armed for dag_resume in both sync and async modes.
    const resumeBase = readPayload(
      await server.call("tools/call", {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          nodes: [
            {
              id: "resume-slow",
              kind: "shell",
              argv: [process.execPath, "-e", "console.log('base')"],
            },
          ],
        },
      })
    );
    assert.equal(resumeBase.status, "completed");
    const resumeStarted = Date.now();
    const syncResume = readPayload(
      await server.call(
        "tools/call",
        {
          name: "dag_resume",
          arguments: {
            dagId: resumeBase.dagId,
            async: false,
            timeoutMs: 150,
            patchNodes: [
              {
                id: "resume-slow",
                forceRerun: true,
                argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
              },
            ],
          },
        },
        10_000
      )
    );
    assert.equal(syncResume.status, "cancelled");
    assert.ok(Date.now() - resumeStarted < 2500, "sync resume timeout was not applied");

    const asyncResumeStarted = readPayload(
      await server.call("tools/call", {
        name: "dag_resume",
        arguments: {
          dagId: resumeBase.dagId,
          async: true,
          timeoutMs: 150,
          patchNodes: [
            {
              id: "resume-slow",
              forceRerun: true,
              argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
            },
          ],
        },
      })
    );
    assert.equal(asyncResumeStarted.status, "running");
    const asyncResume = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: asyncResumeStarted.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(asyncResume.status, "completed");
    assert.equal(asyncResume.result.status, "cancelled");
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio E2E: zcode_run verdict/toolCalls/spill, zcode status handshake, async jobs, and zcode_close", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-e2e-");
  const jobsDir = path.join(tmpDir, "jobs");
  const metricsFile = path.join(tmpDir, "metrics.json");
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const mockZcode = path.join(binDir, "zcode-mock.mjs");
  fs.copyFileSync(MOCK_ZCODE, mockZcode);
  const builtinConfig = path.join(binDir, "provider", "zcode-builtin.json");
  fs.mkdirSync(path.dirname(builtinConfig), { recursive: true });
  fs.writeFileSync(builtinConfig, "{}\n", "utf8");

  const server = startMcpServer({
      ...CLEAN_PROCESS_ENV,
      ZCODE_BIN: mockZcode,
      ZCODE_MAX_CONCURRENCY: "2",
      CLAUDE_BIN: path.join(tmpDir, "no-claude-here"),
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
      JOBS_DIR: jobsDir,
      METRICS_FILE: metricsFile,
    });
  const call = server.call;
  const notifications = server.notifications;

  try {
    const init = await call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);
    assert.match(EXPECTED_VERSION, /^\d+\.\d+\.\d+/);

    const listed = await call("tools/list", {});
    assertToolList(listed, [
      "zcode_run",
      "zcode_close",
      "dsh_run",
      "dsh_close",
      "codex_run",
      "orchestrator_status",
    ]);

    const statusRes = await call("tools/call", {
      name: "orchestrator_status",
      arguments: {},
    });
    const status = JSON.parse(statusRes.result.content[0].text);
    assert.equal(status.version, EXPECTED_VERSION);
    assert.equal(status.zcode.bin, mockZcode);
    assert.equal(status.zcode.exists, true);
    assert.equal(status.zcode.builtinConfig, builtinConfig);
    assert.equal(status.zcode.builtinConfigExists, true);
    assert.equal(status.zcode.appServerHandshake.ok, true);
    assert.equal(status.zcode.appServerHandshake.capabilities.builtinConfigEnv, builtinConfig);
    assert.equal(status.zcode.appServerHandshake.capabilities.protocolVersion, "0.18.0");
    assert.equal(status.zcode.pool.maxConcurrency, 2);

    const runRes = await call("tools/call", {
      name: "zcode_run",
      arguments: {
        prompt: "HUGE_BAD_VERDICT",
        cwd: tmpDir,
        verdictMode: true,
        taskId: "task-zcode-verdict",
        timeoutMs: 20_000,
      },
      _meta: { progressToken: "zcode-tok" },
    });
    assert.notEqual(runRes.result.isError, true);
    const run = JSON.parse(runRes.result.content[0].text);
    assert.equal(run.backend, "zcode-app-server");
    assert.equal(run.verdictMode, true);
    assert.equal(run.parsedVerdict.verdict, "REJECTED");
    assert.equal(run.parsedVerdict.originalVerdict, "ACCEPTED");
    assert.match(run.verdictConsistencyWarning, /downgraded to REJECTED/);
    assert.equal(run.toolCallsSummary.total, 16);
    assert.equal(run.toolCallsSummary.failed, 1);
    assert.equal(run.toolCalls.length, 5);
    assert.ok(run.toolCallsLogFile && fs.existsSync(run.toolCallsLogFile));
    assert.equal(run.outputTruncated, true);
    assert.ok(run.outputTotalChars > 130_000);
    assert.ok(run.outputFile && fs.existsSync(run.outputFile));
    assert.match(fs.readFileSync(run.outputFile, "utf8"), /TAIL_SENTINEL_130K/);
    assert.match(run.response, /Edit/);
    assert.match(run.response, /NotebookEdit/);
    assert.equal(typeof run.sessionId, "string");
    assert.equal(run.usage.input_tokens, 100);
    assert.equal(run.usage.cached_input_tokens, 20);
    assert.equal(run.usage.output_tokens, 50);
    assert.equal(run.cost, 0.42);
    assert.equal(run.model, "glm-5");
    assert.equal(run.provider, "zcode");
    assert.equal(run.taskSummary.taskId, "task-zcode-verdict");

    // Verdict mode must reject a resumable sessionId
    const badVerdict = await call("tools/call", {
      name: "zcode_run",
      arguments: {
        prompt: "x",
        cwd: tmpDir,
        verdictMode: true,
        sessionId: run.sessionId,
      },
    });
    assert.equal(badVerdict.result.isError, true);
    assert.match(badVerdict.result.content[0].text, /fresh verifier context/);

    // Async path shares the same job manager
    const asyncRes = await call("tools/call", {
      name: "zcode_run",
      arguments: { prompt: "ASYNC_ZCODE", cwd: tmpDir, async: true },
    });
    const asyncBody = JSON.parse(asyncRes.result.content[0].text);
    assert.match(asyncBody.jobId, /^job-/);
    const polled = await call("tools/call", {
      name: "job_status",
      arguments: { jobId: asyncBody.jobId, waitSeconds: 5 },
    });
    const polledBody = JSON.parse(polled.result.content[0].text);
    assert.equal(polledBody.status, "completed");
    assert.match(polledBody.result.response, /ECHO:ASYNC_ZCODE/);

    const closeRes = await call("tools/call", {
      name: "zcode_close",
      arguments: { sessionId: run.sessionId },
    });
    const closed = JSON.parse(closeRes.result.content[0].text);
    assert.equal(closed.closed, true);
    assert.equal(closed.sessionId, run.sessionId);
    assert.equal(typeof closed.workerId, "string");
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio E2E: cc_run runs verdict/read-only/write turns, records real tokens, and cc_close tracks sessions", async () => {
  const tmpDir = makeTempDir("trihelm-cc-e2e-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const absent = path.join(tmpDir, "absent-backend");
  const mockClaude = writeMockClaude(tmpDir);

  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: absent,
      claudeBin: mockClaude,
    }),
    CC_MAX_CONCURRENCY: "2",
  });
  const call = server.call;

  try {
    const init = await call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    const listed = await call("tools/list", {});
    const tools = assertToolList(listed, ["cc_run", "cc_close", "orchestrator_status"]);
    assert.equal(tools.cc_run.inputSchema.properties.reasoningEffort.type, "string");
    assert.equal(tools.cc_run.inputSchema.properties.reasoningEffort.enum, undefined);
    assert.match(
      tools.cc_run.inputSchema.properties.async.description,
      /Defaults to true for write turns/
    );

    const status = readPayload(
      await call("tools/call", { name: "orchestrator_status", arguments: {} })
    );
    assert.equal(status.version, EXPECTED_VERSION);
    assert.equal(status.cc.bin, mockClaude);
    assert.equal(status.cc.exists, true);
    assert.equal(status.cc.disabled, false);
    assert.equal(status.cc.versionProbe.ok, true);
    assert.match(status.cc.versionProbe.version, /Claude Code mock/);
    assert.equal(status.cc.pool.maxConcurrency, 2);
    assert.equal(
      status.routing.byTaskType.feature.candidates.find((c) => c.poolId === "cc").available,
      true
    );

    // 1. verdictMode: read-only structured verdict + real token usage.
    const verdictRes = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "VERIFY_CC_CHANGES",
        cwd: repoDir,
        verdictMode: true,
        taskId: "task-cc-verdict",
        model: "claude-sonnet-mock",
        timeoutMs: 20_000,
      },
    });
    assert.notEqual(verdictRes.result.isError, true);
    const verdict = JSON.parse(verdictRes.result.content[0].text);
    assert.equal(verdict.backend, "cc-cli");
    assert.equal(verdict.verdictMode, true);
    assert.equal(verdict.permissionPolicy, "read_only");
    assert.equal(verdict.parsedVerdict.verdict, "ACCEPTED");
    assert.equal(verdict.usage.inputTokens, 150);
    assert.equal(verdict.usage.uncachedInputTokens, 120);
    assert.equal(verdict.usage.cachedInputTokens, 30);
    assert.equal(verdict.usage.outputTokens, 45);
    assert.equal(verdict.usage.costUsd, 0.0123);
    assert.equal(verdict.model, "claude-sonnet-mock");
    assert.equal(typeof verdict.sessionId, "string");
    assert.equal(verdict.taskSummary.taskId, "task-cc-verdict");

    // verdictMode must reject a resumable sessionId.
    const badVerdict = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "x",
        cwd: repoDir,
        verdictMode: true,
        sessionId: verdict.sessionId,
      },
    });
    assert.equal(badVerdict.result.isError, true);
    assert.match(badVerdict.result.content[0].text, /fresh verifier context/);

    // 2. Write turn with omitted async defaults to a background job (30 min).
    const writeStartRes = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_WRITE_TURN",
        cwd: repoDir,
        permissionPolicy: "allow_all",
        model: "claude-sonnet-mock",
      },
    });
    assert.notEqual(writeStartRes.result.isError, true);
    const writeJob = JSON.parse(writeStartRes.result.content[0].text);
    assert.match(writeJob.jobId, /^job-/);
    assert.equal(writeJob.status, "running");
    assert.equal(writeJob.timeoutMs, 1_800_000);
    const writePolledRes = await call("tools/call", {
      name: "job_status",
      arguments: { jobId: writeJob.jobId, waitSeconds: 10 },
    });
    const writePolled = JSON.parse(writePolledRes.result.content[0].text);
    assert.equal(writePolled.status, "completed");
    assert.equal(writePolled.result.backend, "cc-cli");
    assert.equal(writePolled.result.permissionPolicy, "allow_all");
    assert.match(writePolled.result.response, /CC_WROTE_FILE/);
    assert.ok(writePolled.result.scopeAudit.changedFiles.includes("cc-edit.txt"));

    // 3. Plain read-only turn stays synchronous.
    const readRes = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_READ_ONLY_TURN",
        cwd: repoDir,
        model: "claude-sonnet-mock",
      },
    });
    assert.notEqual(readRes.result.isError, true);
    const read = JSON.parse(readRes.result.content[0].text);
    assert.equal(read.jobId, undefined);
    assert.equal(read.permissionPolicy, "read_only");
    assert.match(read.response, /CC_READ_ONLY/);

    // 4. cc_close closes a tracked session and reports unknown sessions cleanly.
    const closeRes = await call("tools/call", {
      name: "cc_close",
      arguments: { sessionId: verdict.sessionId },
    });
    const closed = JSON.parse(closeRes.result.content[0].text);
    assert.equal(closed.closed, true);
    assert.equal(closed.sessionId, verdict.sessionId);
    const closeAgainRes = await call("tools/call", {
      name: "cc_close",
      arguments: { sessionId: verdict.sessionId },
    });
    assert.equal(JSON.parse(closeAgainRes.result.content[0].text).closed, false);

    // 5. Real token usage from all three turns is persisted in telemetry.
    const finalStatus = readPayload(
      await call("tools/call", { name: "orchestrator_status", arguments: {} })
    );
    const bucket = finalStatus.telemetry.todayByModel["cc:claude-sonnet-mock"];
    assert.ok(bucket, "expected cc:claude-sonnet-mock telemetry bucket");
    assert.equal(bucket.calls, 3);
    assert.equal(bucket.inputTokens, 450);
    assert.equal(bucket.cachedInputTokens, 90);
    assert.equal(bucket.outputTokens, 135);
    assert.equal(finalStatus.telemetry.todayCallsByPool.cc, 3);

    // 6. DAG worker and review nodes dispatch through the cc backend.
    const dagRes = await call(
      "tools/call",
      {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          timeoutMs: 60_000,
          nodes: [
            {
              id: "cc-worker",
              kind: "worker",
              backend: "cc",
              permissionPolicy: "read_only",
              prompt: "CC_DAG_WORKER",
            },
            {
              id: "cc-review",
              kind: "review",
              backend: "cc",
              dependsOn: ["cc-worker"],
              prompt: "CC_DAG_REVIEW",
            },
          ],
        },
      },
      60_000
    );
    const dag = readPayload(dagRes);
    assert.equal(dag.status, "completed");
    const workerNode = dag.nodes.find((node) => node.id === "cc-worker");
    assert.equal(workerNode.status, "completed");
    assert.equal(workerNode.backend, "cc");
    const reviewNode = dag.nodes.find((node) => node.id === "cc-review");
    assert.equal(reviewNode.status, "completed");
    assert.equal(reviewNode.backend, "cc");

    // 7. Quota errors install a cc cooldown that blocks the next dispatch.
    const quotaRes = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_QUOTA_EXHAUSTED",
        cwd: repoDir,
        model: "claude-quota-mock",
      },
    });
    assert.equal(quotaRes.result.isError, true);
    const quotaText = quotaRes.result.content[0].text;
    assert.match(quotaText, /quota_exhausted/);
    assert.match(quotaText, /reportBeforeFallback/);
    const blockedRes = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_SHOULD_BE_COOLDOWN_BLOCKED",
        cwd: repoDir,
        model: "claude-quota-mock",
      },
    });
    assert.equal(blockedRes.result.isError, true);
    assert.match(blockedRes.result.content[0].text, /cooldown/i);
    const cooldownStatus = readPayload(
      await call("tools/call", { name: "orchestrator_status", arguments: {} })
    );
    assert.equal(
      cooldownStatus.telemetry.activeCooldowns["cc:claude-quota-mock"].backend,
      "cc"
    );
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio E2E: cc_run verdictMode prefers structured_output over prose response text", async () => {
  const tmpDir = makeTempDir("trihelm-cc-verdict-structured-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const absent = path.join(tmpDir, "absent-backend");
  const mockClaude = writeMockClaude(tmpDir);

  const server = startMcpServer(
    baseEnv(tmpDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: absent,
      claudeBin: mockClaude,
    })
  );
  const call = server.call;

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });
    const res = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_VERDICT_PROSE",
        cwd: repoDir,
        verdictMode: true,
        timeoutMs: 20_000,
      },
    });
    assert.notEqual(res.result.isError, true);
    const body = JSON.parse(res.result.content[0].text);
    assert.equal(body.verdictMode, true);
    assert.equal(body.response, "Checking...");
    assert.equal(body.parsedVerdict.verdict, "ACCEPTED");
    assert.equal(body.verdictParseWarning, undefined);
    assert.equal(body.verdictConsistencyWarning, undefined);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio: CC_DISABLED=1 cleanly disables Claude Code without spawning it", async () => {
  const tmpDir = makeTempDir("trihelm-cc-disabled-e2e-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const absent = path.join(tmpDir, "absent-backend");
  const mockDsh = writeMockDsh(tmpDir, { promptDelay: 5 });

  // Logging mock Claude: records every spawn so the test can prove the Claude
  // subprocess is NEVER started while the backend is disabled.
  const spawnMarker = path.join(tmpDir, "cc-spawned.marker");
  const mockClaude = path.join(tmpDir, "claude-logging-mock.mjs");
  fs.writeFileSync(
    mockClaude,
    `#!/usr/bin/env node
import fs from "node:fs";
const MARKER = ${JSON.stringify(spawnMarker)};
fs.appendFileSync(MARKER, "SPAWNED\\n", "utf8");
process.stdout.write("2.1.0 (disabled mock)\\n");
`,
    "utf8"
  );
  fs.chmodSync(mockClaude, 0o755);

  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: mockDsh,
      zcodeBin: absent,
      codexBin: absent,
      claudeBin: mockClaude,
    }),
    CC_DISABLED: "1",
  });

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    const status = readPayload(
      await server.call("tools/call", {
        name: "orchestrator_status",
        arguments: {},
      })
    );
    assert.equal(status.cc.exists, true);
    assert.equal(status.cc.disabled, true);
    assert.equal(status.cc.versionProbe, null);
    assert.equal(status.routing.byTaskType.feature.recommendedPool, "dsh");
    assert.equal(
      status.routing.byTaskType.feature.candidates.find((c) => c.poolId === "cc").available,
      false
    );

    const runRes = await server.call("tools/call", {
      name: "cc_run",
      arguments: { prompt: "must not run", cwd: repoDir },
    });
    assert.equal(runRes.result.isError, true);
    assert.match(runRes.result.content[0].text, /CC_DISABLED/);

    const closeRes = await server.call("tools/call", {
      name: "cc_close",
      arguments: { sessionId: "never-created-cc-session" },
    });
    assert.deepEqual(JSON.parse(closeRes.result.content[0].text), {
      closed: false,
      disabled: true,
      sessionId: "never-created-cc-session",
    });

    const dagRes = await server.call(
      "tools/call",
      {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          timeoutMs: 60_000,
          nodes: [
            {
              id: "auto-worker",
              kind: "worker",
              backend: "auto",
              taskType: "feature",
              prompt: "AUTO_WORKER_ROUTES_TO_DSH",
            },
          ],
        },
      },
      60_000
    );
    const dag = readPayload(dagRes);
    assert.equal(dag.status, "completed");
    const autoNode = dag.nodes.find((node) => node.id === "auto-worker");
    assert.equal(autoNode.status, "completed");
    assert.equal(autoNode.backend, "dsh");

    assert.equal(
      fs.existsSync(spawnMarker),
      false,
      "Claude Code subprocess must never be spawned while CC_DISABLED=1"
    );
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP E2E: write-mode delegations default to async, honor async:false, and keep read-only/verdictMode sync", async () => {
  const tmpDir = makeTempDir("trihelm-default-async-e2e-");
  const jobsDir = path.join(tmpDir, "jobs");
  const mockDsh = writeMockDsh(tmpDir, { promptDelay: 10 });
  const mockZcode = path.join(tmpDir, "zcode-mock.mjs");
  fs.copyFileSync(MOCK_ZCODE, mockZcode);
  fs.chmodSync(mockZcode, 0o755);

  const server = startMcpServer({
    DSH_BIN: mockDsh,
    DSH_MAX_CONCURRENCY: "2",
    ZCODE_BIN: mockZcode,
    ZCODE_MAX_CONCURRENCY: "2",
    CLAUDE_BIN: path.join(tmpDir, "no-claude-here"),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
    ZCODE_DEFAULT_MODEL: "",
    ZCODE_DEFAULT_PROVIDER: "",
    JOBS_DIR: jobsDir,
  });
  const call = server.call;

  async function pollUntilDone(jobId) {
    const polled = await call("tools/call", {
      name: "job_status",
      arguments: { jobId, waitSeconds: 10 },
    });
    return JSON.parse(polled.result.content[0].text);
  }

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });

    // Schema docs advertise the new defaults.
    const listed = await call("tools/list", {});
    const tools = Object.fromEntries(listed.result.tools.map((tool) => [tool.name, tool]));
    for (const name of ["dsh_run", "zcode_run"]) {
      const description = tools[name].inputSchema.properties.async.description;
      assert.match(description, /Defaults to true for write turns/);
      assert.match(description, /permissionPolicy='allow_all'/);
      assert.match(description, /set false to force synchronous execution/);
    }
    const codexAsyncDescription = tools.codex_run.inputSchema.properties.async.description;
    assert.match(codexAsyncDescription, /Defaults to true for write turns/);
    assert.match(codexAsyncDescription, /sandboxMode='workspace-write'/);
    assert.match(codexAsyncDescription, /set false to force synchronous execution/);

    // 1. Write-mode dsh_run with omitted async now starts a background job.
    const dshAsyncRes = await call("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "DEFAULT_ASYNC_DSH", cwd: tmpDir, permissionPolicy: "allow_all" },
    });
    assert.notEqual(dshAsyncRes.result.isError, true);
    const dshAsync = JSON.parse(dshAsyncRes.result.content[0].text);
    assert.match(dshAsync.jobId, /^job-/);
    assert.equal(dshAsync.status, "running");
    assert.equal(dshAsync.timeoutMs, 1_800_000);
    assert.equal(dshAsync.waitCommand, `node ${JSON.stringify(WAIT_JOB_SCRIPT)} ${dshAsync.jobId}`);
    const dshPolled = await pollUntilDone(dshAsync.jobId);
    assert.equal(dshPolled.status, "completed");
    assert.match(dshPolled.result.response, /DEFAULT_ASYNC_DSH/);

    // 2. Explicit async:false still executes synchronously and returns the payload.
    const dshSyncRes = await call("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "FORCED_SYNC_DSH",
        cwd: tmpDir,
        permissionPolicy: "allow_all",
        async: false,
      },
    });
    assert.notEqual(dshSyncRes.result.isError, true);
    const dshSync = JSON.parse(dshSyncRes.result.content[0].text);
    assert.equal(dshSync.jobId, undefined);
    assert.equal(dshSync.status, undefined);
    assert.match(dshSync.response, /FORCED_SYNC_DSH/);

    // 3. verdictMode is always read-only: allow_all is rejected synchronously and
    // never queued as an async job; a plain verdictMode call also stays sync.
    const verdictWriteRes = await call("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "VERDICT_WRITE_DEFAULT",
        cwd: tmpDir,
        permissionPolicy: "allow_all",
        verdictMode: true,
      },
    });
    assert.equal(verdictWriteRes.result.isError, true);
    const verdictWriteText = verdictWriteRes.result.content[0].text;
    assert.match(verdictWriteText, /verdictMode enforces read-only/);
    assert.doesNotMatch(verdictWriteText, /"jobId"/);

    const verdictSyncRes = await call("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "VERDICT_STAYS_SYNC", cwd: tmpDir, verdictMode: true },
    });
    assert.notEqual(verdictSyncRes.result.isError, true);
    const verdictSync = JSON.parse(verdictSyncRes.result.content[0].text);
    assert.equal(verdictSync.verdictMode, true);
    assert.equal(verdictSync.jobId, undefined);

    // 4. Write-mode zcode_run with omitted async also defaults to async.
    const zcodeAsyncRes = await call("tools/call", {
      name: "zcode_run",
      arguments: { prompt: "DEFAULT_ASYNC_ZCODE", cwd: tmpDir, permissionPolicy: "allow_all" },
    });
    assert.notEqual(zcodeAsyncRes.result.isError, true);
    const zcodeAsync = JSON.parse(zcodeAsyncRes.result.content[0].text);
    assert.match(zcodeAsync.jobId, /^job-/);
    assert.equal(zcodeAsync.status, "running");
    assert.equal(zcodeAsync.timeoutMs, 1_800_000);
    const zcodePolled = await pollUntilDone(zcodeAsync.jobId);
    assert.equal(zcodePolled.status, "completed");
    assert.match(zcodePolled.result.response, /ECHO:DEFAULT_ASYNC_ZCODE/);

    // 5. Omitted permissionPolicy (read_only) with omitted async stays synchronous.
    const readOnlyRes = await call("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "READ_ONLY_STAYS_SYNC", cwd: tmpDir },
    });
    assert.notEqual(readOnlyRes.result.isError, true);
    const readOnly = JSON.parse(readOnlyRes.result.content[0].text);
    assert.equal(readOnly.jobId, undefined);
    assert.match(readOnly.response, /READ_ONLY_STAYS_SYNC/);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio preserves live foreign-owner jobs, fails dead-PID orphans, and refuses foreign cancellation", async () => {
  const tmpDir = makeTempDir("trihelm-job-owner-e2e-");
  const jobsDir = path.join(tmpDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const now = Date.now();

  const liveId = "job-foreign-live";
  fs.writeFileSync(
    path.join(jobsDir, `${liveId}.json`),
    JSON.stringify({
      jobId: liveId,
      tool: "dsh_run",
      pid: process.pid,
      status: "running",
      startedAt: now - 1_000,
      updatedAt: now - 500,
      timeoutMs: 1_800_000,
      meta: {},
      progress: { stage: "running" },
    }),
    "utf8"
  );

  const liveCancellingId = "job-foreign-cancelling";
  fs.writeFileSync(
    path.join(jobsDir, `${liveCancellingId}.json`),
    JSON.stringify({
      jobId: liveCancellingId,
      tool: "dsh_run",
      pid: process.pid,
      status: "cancelling",
      startedAt: now - 900,
      updatedAt: now - 400,
      timeoutMs: 1_800_000,
      meta: {},
      progress: { stage: "running" },
    }),
    "utf8"
  );

  const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"]);
  const deadPid = await new Promise((resolve, reject) => {
    deadChild.once("exit", () => resolve(deadChild.pid));
    deadChild.once("error", reject);
  });
  const deadId = "job-dead-orphan";
  fs.writeFileSync(
    path.join(jobsDir, `${deadId}.json`),
    JSON.stringify({
      jobId: deadId,
      tool: "dsh_run",
      pid: deadPid,
      status: "running",
      startedAt: now - 800,
      updatedAt: now - 300,
      timeoutMs: 1_800_000,
      meta: {},
      progress: { stage: "running" },
    }),
    "utf8"
  );

  const server = startMcpServer(
    baseEnv(tmpDir, {
      dshBin: writeMockDsh(tmpDir, { promptDelay: 5 }),
      zcodeBin: MOCK_ZCODE,
      codexBin: path.join(tmpDir, "absent-codex"),
    })
  );

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });

    const live = readPayload(
      await server.call("tools/call", { name: "job_status", arguments: { jobId: liveId } })
    );
    assert.equal(live.status, "running");
    assert.equal(live.foreignOwner, true);
    assert.equal(live.error, undefined);

    const liveCancelling = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: liveCancellingId },
      })
    );
    assert.equal(liveCancelling.status, "cancelling");

    const dead = readPayload(
      await server.call("tools/call", { name: "job_status", arguments: { jobId: deadId } })
    );
    assert.equal(dead.status, "failed");
    assert.match(dead.error, /exited before this background job completed/);
    assert.equal(dead.errorInfo.errorKind, "mcp_server_exited");

    const listed = readPayload(
      await server.call("tools/call", { name: "job_list", arguments: {} })
    );
    const byId = Object.fromEntries(listed.jobs.map((job) => [job.jobId, job]));
    assert.equal(byId[liveId].status, "running");
    assert.equal(byId[liveCancellingId].status, "cancelling");
    assert.equal(byId[deadId].status, "failed");

    const cancelLive = readPayload(
      await server.call("tools/call", { name: "job_cancel", arguments: { jobId: liveId } })
    );
    assert.equal(cancelLive.cancelled, false);
    assert.equal(cancelLive.status, "running");
    assert.match(cancelLive.reason, /another MCP process \(pid=/);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("wait-job.mjs and job_status both report failed for a cancelling record with a missing or invalid pid", async () => {
  const tmpDir = makeTempDir("trihelm-invalid-pid-e2e-");
  const jobsDir = path.join(tmpDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const now = Date.now();

  const writeRecord = (id, pidValue) => {
    const record = {
      jobId: id,
      tool: "dsh_run",
      status: "cancelling",
      startedAt: now - 900,
      updatedAt: now - 400,
      timeoutMs: 1_800_000,
      meta: {},
      progress: { stage: "running" },
    };
    if (pidValue !== undefined) record.pid = pidValue;
    fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify(record), "utf8");
  };

  const missingPidId = "job-cancelling-missing-pid";
  const nonIntegerPidId = "job-cancelling-noninteger-pid";
  const zeroPidId = "job-cancelling-zero-pid";
  writeRecord(missingPidId, undefined);
  writeRecord(nonIntegerPidId, "not-a-pid");
  writeRecord(zeroPidId, 0);
  const invalidIds = [missingPidId, nonIntegerPidId, zeroPidId];

  // The CLI waiter must settle each orphan as `failed` (never hang until the
  // wait ceiling) even though the record says `cancelling`.
  const waiter = await runWaitJobCli([...invalidIds, "--timeout-ms", "5000"], {
    JOBS_DIR: jobsDir,
  });
  assert.equal(waiter.code, 0, waiter.stderr);
  const waitedBody = JSON.parse(waiter.stdout);
  assert.equal(waitedBody.event, "completed", `wait-job did not settle: ${waiter.stderr}`);
  const byWaiter = Object.fromEntries(waitedBody.jobs.map((job) => [job.jobId, job]));
  for (const id of invalidIds) {
    assert.equal(byWaiter[id].status, "failed", `${id} must be reported as failed by wait-job`);
    assert.equal(byWaiter[id].errorInfo?.errorKind, "mcp_server_exited");
  }

  const server = startMcpServer(
    baseEnv(tmpDir, {
      dshBin: writeMockDsh(tmpDir, { promptDelay: 5 }),
      zcodeBin: MOCK_ZCODE,
      codexBin: path.join(tmpDir, "absent-codex"),
    })
  );
  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    for (const id of invalidIds) {
      const status = readPayload(
        await server.call("tools/call", { name: "job_status", arguments: { jobId: id } })
      );
      assert.equal(status.status, "failed", `${id} must be reported as failed by job_status`);
      assert.equal(status.errorInfo?.errorKind, "mcp_server_exited");
      assert.match(status.error, /exited before this background job completed/);
    }
    const listed = readPayload(
      await server.call("tools/call", { name: "job_list", arguments: {} })
    );
    const byId = Object.fromEntries(listed.jobs.map((job) => [job.jobId, job]));
    for (const id of invalidIds) {
      assert.equal(byId[id].status, "failed", `${id} must be listed as failed`);
    }
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio job_cancel moves active jobs through cancelling and only settles cancelled after runner settlement", async () => {
  const tmpDir = makeTempDir("trihelm-cancelling-e2e-");
  const jobsDir = path.join(tmpDir, "jobs");
  const mockDsh = writeMockDsh(tmpDir, {
    slowMarker: "SLOW_CANCEL",
    slowDelay: 5_000,
  });
  const server = startMcpServer(
    baseEnv(tmpDir, { dshBin: mockDsh, zcodeBin: MOCK_ZCODE, codexBin: path.join(tmpDir, "absent-codex") })
  );

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    const started = readPayload(
      await server.call("tools/call", {
        name: "dsh_run",
        arguments: { prompt: "SLOW_CANCEL", cwd: tmpDir, async: true },
      })
    );
    assert.match(started.jobId, /^job-/);
    assert.equal(started.status, "running");

    // Let session/new and the prompt dispatch complete so cancellation exercises
    // the active-turn settlement path rather than an early setup abort.
    await delay(300);
    const waiter = runWaitJobCli([started.jobId], { JOBS_DIR: jobsDir });
    const cancel = readPayload(
      await server.call("tools/call", {
        name: "job_cancel",
        arguments: { jobId: started.jobId },
      })
    );
    assert.equal(cancel.cancelled, true);
    assert.equal(cancel.status, "cancelling");

    const stillPending = await Promise.race([
      waiter.then(() => "settled"),
      delay(120).then(() => "pending"),
    ]);
    assert.equal(stillPending, "pending", "wait-job must not resolve while the job is still cancelling");

    const immediate = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: started.jobId, waitSeconds: 0 },
      })
    );
    assert.equal(immediate.status, "cancelling");
    assert.equal(immediate.finishedAt, null);

    const settled = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: started.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(settled.status, "cancelled");

    const waited = await waiter;
    assert.equal(waited.code, 0, waited.stderr);
    const waitedBody = JSON.parse(waited.stdout);
    assert.equal(waitedBody.event, "completed");
    assert.equal(waitedBody.jobs[0].status, "cancelled");
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cancelled jobs preserve a structured result and scopeAudit on job_status", async () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-cancel-audit-e2e-",
    files: { "README.md": "# Cancel audit\n" },
  });
  const partialFile = path.join(repoDir, "partial.txt");
  const mockDsh = path.join(root, "cancel-audit-dsh.mjs");
  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "cancel-audit-dsh" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cancel-audit-session", configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    fs.writeFileSync(${JSON.stringify(partialFile)}, "partial work\\n", "utf8");
    // Deliberately never settle the prompt; cancellation must unwind it.
    return;
  }
  if (msg.method === "session/cancel") return;
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
    "utf8"
  );
  fs.chmodSync(mockDsh, 0o755);

  const server = startMcpServer(
    baseEnv(root, {
      dshBin: mockDsh,
      zcodeBin: MOCK_ZCODE,
      codexBin: path.join(root, "absent-codex"),
    })
  );

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    const started = readPayload(
      await server.call("tools/call", {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: true,
          nodes: [
            {
              id: "W",
              kind: "worker",
              backend: "dsh",
              prompt: "WRITE_THEN_HANG",
            },
          ],
        },
      })
    );
    assert.equal(started.status, "running");

    // Let session/new + prompt dispatch complete and the mock write its file
    // after the scope snapshot was captured.
    const wrote = await (async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(partialFile)) return true;
        await delay(25);
      }
      return false;
    })();
    assert.equal(wrote, true, "mock DSH must write before cancellation");

    const cancel = readPayload(
      await server.call("tools/call", {
        name: "job_cancel",
        arguments: { jobId: started.jobId },
      })
    );
    assert.equal(cancel.cancelled, true);

    const settled = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: started.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(settled.status, "cancelled");
    assert.ok(settled.result && typeof settled.result === "object", "structured result must be preserved");
    assert.equal(settled.result.status, "cancelled");
    const node = settled.result.nodes.find((entry) => entry.id === "W");
    assert.ok(node, "cancelled DAG result must keep its nodes");
    assert.equal(node.status, "cancelled");
    assert.ok(node.scopeAudit && typeof node.scopeAudit === "object", "per-node scopeAudit must be preserved");
    assert.ok(
      Array.isArray(node.scopeAudit.changedFiles) &&
        node.scopeAudit.changedFiles.includes("partial.txt"),
      `scopeAudit must include the file written before cancellation: ${JSON.stringify(node.scopeAudit)}`
    );

    // The persisted record must carry the same structured result for wait-job
    // and later job_status calls.
    const persisted = readJson(path.join(root, "jobs", `${started.jobId}.json`));
    assert.equal(persisted.status, "cancelled");
    assert.equal(persisted.result.status, "cancelled");
    assert.ok(persisted.result.nodes.find((entry) => entry.id === "W").scopeAudit);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP stdio pruneOldJobs never deletes an active running job file", async () => {
  const tmpDir = makeTempDir("trihelm-prune-e2e-");
  const jobsDir = path.join(tmpDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const now = Date.now();

  for (let i = 0; i < 60; i += 1) {
    const id = `job-prune-${String(i).padStart(3, "0")}`;
    fs.writeFileSync(
      path.join(jobsDir, `${id}.json`),
      JSON.stringify({
        jobId: id,
        tool: "dsh_run",
        pid: process.pid,
        status: "completed",
        startedAt: now - 60_000 + i,
        updatedAt: now - 60_000 + i,
        finishedAt: now - 60_000 + i,
      }),
      "utf8"
    );
  }

  const activeId = "job-prune-active";
  const activePath = path.join(jobsDir, `${activeId}.json`);
  fs.writeFileSync(
    activePath,
    JSON.stringify({
      jobId: activeId,
      tool: "dsh_run",
      pid: process.pid,
      status: "running",
      startedAt: now - 3_600_000,
      updatedAt: now - 3_600_000,
      timeoutMs: 1_800_000,
      meta: {},
      progress: { stage: "running" },
    }),
    "utf8"
  );
  // Make the active job the oldest file: mtime-only pruning would delete it.
  const oldSeconds = (now - 3_600_000) / 1000;
  fs.utimesSync(activePath, oldSeconds, oldSeconds);

  // Non-terminal / unreadable records must be immune to pruning regardless of
  // mtime, even when their owner PID is dead: orphan settlement is the job of
  // `loadFromDisk`, never of the pruner.
  const corruptPath = path.join(jobsDir, "job-prune-corrupt.json");
  fs.writeFileSync(corruptPath, "{ not valid json <<<", "utf8");
  const unknownPath = path.join(jobsDir, "job-prune-unknown.json");
  fs.writeFileSync(
    unknownPath,
    JSON.stringify({
      jobId: "job-prune-unknown",
      tool: "dsh_run",
      pid: process.pid,
      status: "some_future_state",
      startedAt: now - 3_600_000,
      updatedAt: now - 3_600_000,
    }),
    "utf8"
  );
  const orphanCancellingPath = path.join(jobsDir, "job-prune-orphan-cancelling.json");
  fs.writeFileSync(
    orphanCancellingPath,
    JSON.stringify({
      jobId: "job-prune-orphan-cancelling",
      tool: "dsh_run",
      pid: 999_999_999,
      status: "cancelling",
      startedAt: now - 3_600_000,
      updatedAt: now - 3_600_000,
      timeoutMs: 1_800_000,
      meta: {},
      progress: { stage: "running" },
    }),
    "utf8"
  );
  // Make every protected record the oldest on disk.
  for (const p of [corruptPath, unknownPath, orphanCancellingPath]) {
    fs.utimesSync(p, oldSeconds, oldSeconds);
  }

  const server = startMcpServer(
    baseEnv(tmpDir, {
      dshBin: writeMockDsh(tmpDir, { promptDelay: 5 }),
      zcodeBin: MOCK_ZCODE,
      codexBin: path.join(tmpDir, "absent-codex"),
    })
  );

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    const started = readPayload(
      await server.call("tools/call", {
        name: "dsh_run",
        arguments: { prompt: "PRUNE_TRIGGER", cwd: tmpDir, async: true },
      })
    );
    const settled = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: started.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(settled.status, "completed");

    assert.ok(fs.existsSync(activePath), "active running job file was pruned");
    assert.equal(readJson(activePath).status, "running");
    assert.ok(fs.existsSync(corruptPath), "unreadable/corrupt job file was pruned");
    assert.ok(fs.existsSync(unknownPath), "unknown-status job file was pruned");
    assert.ok(
      fs.existsSync(orphanCancellingPath),
      "non-terminal (cancelling) record with a dead owner pid was pruned"
    );
    assert.equal(readJson(orphanCancellingPath).status, "cancelling");

    const terminalFiles = fs
      .readdirSync(jobsDir)
      .filter((name) => name.startsWith("job-") && name.endsWith(".json"))
      .filter((name) => !["job-prune-active.json", "job-prune-corrupt.json", "job-prune-unknown.json", "job-prune-orphan-cancelling.json"].includes(name));
    // 50 terminal records are kept; the protected non-terminal/unreadable files
    // are never counted against that cap.
    assert.equal(terminalFiles.length, 50, "disk pruning must keep at most 50 terminal jobs");
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio admission deadline fails a timed-out job instead of cancelling it", async () => {
  const tmpDir = makeTempDir("trihelm-admission-e2e-");
  const mockDsh = writeMockDsh(tmpDir, {
    slowMarker: "SLOW_ADMISSION",
    slowDelay: 5_000,
  });
  const server = startMcpServer(
    baseEnv(tmpDir, { dshBin: mockDsh, zcodeBin: MOCK_ZCODE, codexBin: path.join(tmpDir, "absent-codex") })
  );

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    const started = readPayload(
      await server.call("tools/call", {
        name: "dsh_run",
        arguments: {
          prompt: "SLOW_ADMISSION",
          cwd: tmpDir,
          async: true,
          timeoutMs: 200,
        },
      })
    );
    assert.equal(started.status, "running");
    assert.equal(typeof started.deadlineAt, "number");

    const settled = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: started.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(settled.status, "failed");
    assert.notEqual(settled.status, "cancelled");
    assert.match(settled.error, /timed out after \d+ms/);
    assert.equal(settled.errorInfo.errorKind, "timeout");
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio attaches partial scopeAudit to failed write turns in sync errors and async job payloads", async () => {
  const { root, repoDir } = makeTempGitRepo({ prefix: "trihelm-scope-failure-e2e-" });
  const mockDsh = path.join(root, "mock-write-fail-dsh.mjs");
  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const REPO = ${JSON.stringify(repoDir)};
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
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "write-fail" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "write-fail-session", configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
    const target = text.includes("WRITE_SYNC_FAIL") ? "sync-notes.txt" : "async-notes.txt";
    fs.writeFileSync(path.join(REPO, target), "partial write before failure\\n", "utf8");
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "mock write turn failed" } });
    }, 20);
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`,
    { mode: 0o755 }
  );

  const server = startMcpServer(
    baseEnv(root, {
      dshBin: mockDsh,
      zcodeBin: MOCK_ZCODE,
      codexBin: path.join(root, "absent-codex"),
    })
  );

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });

    const syncFailed = await server.call("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "WRITE_SYNC_FAIL",
        cwd: repoDir,
        permissionPolicy: "allow_all",
        async: false,
        allowedPaths: ["src/"],
      },
    });
    assert.equal(syncFailed.result.isError, true);
    const syncText = syncFailed.result.content[0].text;
    assert.match(syncText, /scopeAudit/);
    assert.match(syncText, /sync-notes\.txt/);
    assert.match(syncText, /outside_allowed_paths/);

    const asyncStarted = readPayload(
      await server.call("tools/call", {
        name: "dsh_run",
        arguments: {
          prompt: "WRITE_ASYNC_FAIL",
          cwd: repoDir,
          permissionPolicy: "allow_all",
          allowedPaths: ["src/"],
        },
      })
    );
    assert.match(asyncStarted.jobId, /^job-/);

    const failed = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: asyncStarted.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(failed.status, "failed");
    assert.ok(Array.isArray(failed.scopeAudit?.changedFiles), "expected changedFiles scope audit");
    assert.ok(failed.scopeAudit.changedFiles.includes("async-notes.txt"));
    assert.ok(
      failed.scopeAudit.violations.some(
        (violation) =>
          violation.path === "async-notes.txt" && violation.reason === "outside_allowed_paths"
      ),
      "expected the partial scope audit to report the out-of-scope write"
    );
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP stdio never attributes another turn's edits to a write turn that expired while queued", async () => {
  const { root, repoDir } = makeTempGitRepo({ prefix: "trihelm-queued-scope-e2e-" });
  // Turn A (HOLD_SLOT) writes a file and keeps the only DSH slot busy until
  // the test releases it; turn B must expire in the queue without ever running.
  const mockDsh = path.join(root, "mock-queued-scope-dsh.mjs");
  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const REPO = ${JSON.stringify(repoDir)};
const RELEASE = ${JSON.stringify(path.join(root, "release-slot"))};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "queued-scope" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "queued-scope-session", configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
    if (text.includes("HOLD_SLOT")) {
      fs.writeFileSync(path.join(REPO, "other-turn.txt"), "written by the occupying turn\\n", "utf8");
      const wait = () => {
        if (fs.existsSync(RELEASE)) {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          return;
        }
        setTimeout(wait, 20);
      };
      wait();
      return;
    }
    fs.writeFileSync(path.join(REPO, "queued-turn.txt"), "the queued turn must never run\\n", "utf8");
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 20);
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`,
    { mode: 0o755 }
  );

  const env = baseEnv(root, {
    dshBin: mockDsh,
    zcodeBin: MOCK_ZCODE,
    codexBin: path.join(root, "absent-codex"),
  });
  env.DSH_MAX_CONCURRENCY = "1";
  const server = startMcpServer(env);

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });

    // Occupy the single slot with an async write turn that edits the repo.
    const occupying = readPayload(
      await server.call("tools/call", {
        name: "dsh_run",
        arguments: {
          prompt: "HOLD_SLOT",
          cwd: repoDir,
          permissionPolicy: "allow_all",
          allowedPaths: ["src/"],
        },
      })
    );
    assert.match(occupying.jobId, /^job-/);
    // Wait until the occupant has actually written its file (it holds the slot).
    const occupyDeadline = Date.now() + 5_000;
    while (!fs.existsSync(path.join(repoDir, "other-turn.txt"))) {
      if (Date.now() > occupyDeadline) {
        throw new Error("occupying turn never wrote its file");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // A short-budget sync write turn queues behind the occupant and must
    // expire there. It must NOT pick up the occupant's `other-turn.txt` edit.
    const queued = await server.call("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "QUEUED_WRITE",
        cwd: repoDir,
        permissionPolicy: "allow_all",
        allowedPaths: ["src/"],
        async: false,
        timeoutMs: 500,
      },
    });
    assert.equal(queued.result.isError, true);
    const text = queued.result.content[0].text;
    assert.match(text, /timed out/i);
    assert.doesNotMatch(text, /scopeAudit/, "a queue-expired turn must carry no scopeAudit");
    assert.doesNotMatch(text, /other-turn\.txt/, "another turn's edits must never be attributed");
    assert.equal(
      fs.existsSync(path.join(repoDir, "queued-turn.txt")),
      false,
      "the queued turn must never reach the backend"
    );

    // Release the occupant so the async job settles and the server can close.
    fs.writeFileSync(path.join(root, "release-slot"), "1", "utf8");
    const settled = readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId: occupying.jobId, waitSeconds: 10 },
      })
    );
    assert.equal(settled.status, "completed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await server.close();
  }
});

test("MCP E2E: codex write-mode sandboxes default to async, return a job handle, and honor async:false", async () => {
  const { root, repoDir } = makeTempGitRepo({ prefix: "trihelm-codex-write-async-e2e-" });
  const mockCodex = writeMockCodex(root);
  const server = startMcpServer(
    baseEnv(root, {
      dshBin: writeMockDsh(root, { promptDelay: 5 }),
      zcodeBin: MOCK_ZCODE,
      codexBin: mockCodex,
    })
  );

  async function pollUntilDone(jobId) {
    return readPayload(
      await server.call("tools/call", {
        name: "job_status",
        arguments: { jobId, waitSeconds: 10 },
      })
    );
  }

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });

    const workspaceWrite = readPayload(
      await server.call("tools/call", {
        name: "codex_run",
        arguments: {
          prompt: "CODEX_WORKSPACE_WRITE_DEFAULT_ASYNC",
          cwd: repoDir,
          sandboxMode: "workspace-write",
        },
      })
    );
    assert.match(workspaceWrite.jobId, /^job-/);
    assert.equal(workspaceWrite.status, "running");
    assert.equal(workspaceWrite.timeoutMs, 1_800_000);
    const workspaceWriteDone = await pollUntilDone(workspaceWrite.jobId);
    assert.equal(workspaceWriteDone.status, "completed");
    assert.equal(workspaceWriteDone.result.backend, "codex-sdk");
    assert.equal(workspaceWriteDone.result.sandboxMode, "workspace-write");

    const dangerFullAccess = readPayload(
      await server.call("tools/call", {
        name: "codex_run",
        arguments: {
          prompt: "CODEX_DANGER_FULL_ACCESS_DEFAULT_ASYNC",
          cwd: repoDir,
          sandboxMode: "danger-full-access",
        },
      })
    );
    assert.match(dangerFullAccess.jobId, /^job-/);
    assert.equal(dangerFullAccess.status, "running");
    const dangerDone = await pollUntilDone(dangerFullAccess.jobId);
    assert.equal(dangerDone.status, "completed");
    assert.equal(dangerDone.result.sandboxMode, "danger-full-access");

    const forcedSync = readPayload(
      await server.call("tools/call", {
        name: "codex_run",
        arguments: {
          prompt: "CODEX_FORCED_SYNC_WRITE",
          cwd: repoDir,
          sandboxMode: "workspace-write",
          async: false,
        },
      })
    );
    assert.equal(forcedSync.jobId, undefined);
    assert.equal(forcedSync.backend, "codex-sdk");
    assert.equal(forcedSync.sandboxMode, "workspace-write");

    const readOnly = readPayload(
      await server.call("tools/call", {
        name: "codex_run",
        arguments: { prompt: "CODEX_READ_ONLY_STAYS_SYNC", cwd: repoDir },
      })
    );
    assert.equal(readOnly.jobId, undefined);
    assert.equal(readOnly.backend, "codex-sdk");
    assert.equal(readOnly.sandboxMode, "read-only");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const PROFILE_ENV_KEYS = [
  "CODEX_DAILY_MODEL",
  "CODEX_HEAVY_MODEL",
  "CODEX_IMAGE_MODEL",
  "CODEX_DAILY_EFFORT",
  "CODEX_HEAVY_EFFORT",
  "TRIHELM_IMAGE_GEN",
  "TRIHELM_PRIMARY_POOL",
  "CC_MODEL_FAMILY",
  "TRIHELM_UI_MODEL",
  "TRIHELM_PROFILE_FILE",
];

function cleanProfileEnv(extra = {}) {
  const env = {};
  for (const key of PROFILE_ENV_KEYS) env[key] = "";
  return { ...env, ...extra };
}

test("MCP E2E: orchestrator_status reports v1.11.0 profile and hot-reloads profile.json live", async () => {
  const tmpDir = makeTempDir("trihelm-v110-profile-status-");
  const absent = path.join(tmpDir, "absent-backend");
  const profilePath = path.join(tmpDir, "profile.json");
  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: absent,
      claudeBin: absent,
    }),
    ...cleanProfileEnv({ TRIHELM_PROFILE_FILE: profilePath }),
  });

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);

    const first = readPayload(
      await server.call("tools/call", { name: "orchestrator_status", arguments: {} })
    );
    assert.equal(first.version, EXPECTED_VERSION);
    assert.ok(first.profile, "orchestrator_status must expose profile");
    assert.equal(first.profile.profilePath, profilePath);
    assert.equal(first.profile.exists, false);
    assert.equal(typeof first.profile.detected, "object");
    assert.equal(typeof first.profile.effective, "object");
    assert.deepEqual(first.profile.availableBackends, []);
    assert.deepEqual(first.profile.activeCodingPools, []);
    assert.equal(first.profile.effective.codex.dailyEffort, "medium");
    assert.equal(first.profile.effective.codex.heavyEffort, "high");

    // Write profile.json while the MCP server is already running.
    fs.writeFileSync(
      profilePath,
      JSON.stringify(
        {
          primaryCodingPool: "cc",
          codex: {
            dailyModel: "gpt-daily-live",
            heavyModel: "gpt-heavy-live",
            imageModel: "gpt-image-live",
          },
          pools: { cc: { family: "custom-cc-family" } },
          controller: {
            uiModel: "ui-live-model",
            notes: ["reply in Chinese", "prefer minimal diffs"],
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const second = readPayload(
      await server.call("tools/call", { name: "orchestrator_status", arguments: {} })
    );
    assert.equal(second.profile.exists, true);
    assert.equal(second.profile.parseError, null);
    assert.equal(second.profile.effective.primaryCodingPool, "cc");
    assert.equal(second.profile.effective.codex.dailyModel, "gpt-daily-live");
    assert.equal(second.profile.effective.codex.heavyModel, "gpt-heavy-live");
    assert.equal(second.profile.effective.codex.imageModel, "gpt-image-live");
    assert.equal(second.profile.effective.controller.uiModel, "ui-live-model");
    assert.deepEqual(second.profile.effective.controller.notes, [
      "reply in Chinese",
      "prefer minimal diffs",
    ]);
    assert.equal(second.profile.effective.pools.cc.family, "custom-cc-family");
    assert.deepEqual(second.profile.availableBackends, []);
    assert.deepEqual(second.profile.activeCodingPools, []);

    // A second edit must also be picked up on the very next tool call.
    fs.writeFileSync(
      profilePath,
      JSON.stringify(
        {
          codex: { dailyModel: "gpt-daily-second-edit" },
          controller: { uiModel: null, notes: ["updated live"] },
        },
        null,
        2
      ),
      "utf8"
    );
    const third = readPayload(
      await server.call("tools/call", { name: "orchestrator_status", arguments: {} })
    );
    assert.equal(third.profile.effective.codex.dailyModel, "gpt-daily-second-edit");
    assert.equal(third.profile.effective.controller.uiModel, null);
    assert.deepEqual(third.profile.effective.controller.notes, ["updated live"]);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP E2E: reasoningEffort schemas are freeform strings and blank values fail fast", async () => {
  const tmpDir = makeTempDir("trihelm-v110-effort-");
  const absent = path.join(tmpDir, "absent-backend");
  const profilePath = path.join(tmpDir, "profile.json");
  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: absent,
      claudeBin: absent,
    }),
    ...cleanProfileEnv({ TRIHELM_PROFILE_FILE: profilePath }),
  });

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    const listed = await server.call("tools/list", {});
    const tools = assertToolList(listed, [
      "codex_run",
      "codex_review",
      "dsh_run",
      "zcode_run",
      "cc_run",
    ]);
    for (const toolName of ["codex_run", "codex_review", "dsh_run", "zcode_run", "cc_run"]) {
      const effort = tools[toolName].inputSchema.properties.reasoningEffort;
      assert.equal(effort.type, "string", `${toolName} reasoningEffort must be a string`);
      assert.equal(effort.enum, undefined, `${toolName} reasoningEffort must not have a rigid enum`);
      assert.match(effort.description, /freeform/i);
    }
    assert.match(tools.codex_run.inputSchema.properties.reasoningEffort.description, /persistent/);
    assert.match(
      tools.codex_review.inputSchema.properties.reasoningEffort.description,
      /persistent/
    );
    assert.match(tools.codex_run.inputSchema.properties.model.description, /daily/);
    assert.match(tools.codex_run.inputSchema.properties.model.description, /heavy/);
    assert.match(tools.codex_run.inputSchema.properties.model.description, /image/);
    assert.match(tools.codex_review.inputSchema.properties.model.description, /daily/);

    const invalidCalls = [
      { name: "codex_run", arguments: { prompt: "x", cwd: tmpDir, reasoningEffort: "   " } },
      { name: "codex_run", arguments: { prompt: "x", cwd: tmpDir, reasoningEffort: 42 } },
      { name: "codex_review", arguments: { cwd: tmpDir, reasoningEffort: "" } },
      { name: "dsh_run", arguments: { prompt: "x", cwd: tmpDir, reasoningEffort: "  " } },
      { name: "zcode_run", arguments: { prompt: "x", cwd: tmpDir, reasoningEffort: "\t" } },
      { name: "cc_run", arguments: { prompt: "x", cwd: tmpDir, reasoningEffort: "   " } },
      { name: "codex_run", arguments: { prompt: "x", cwd: tmpDir, reasoningEffort: null } },
      { name: "codex_review", arguments: { cwd: tmpDir, reasoningEffort: null } },
      { name: "cc_run", arguments: { prompt: "x", cwd: tmpDir, reasoningEffort: null } },
    ];
    for (const call of invalidCalls) {
      const res = await server.call("tools/call", call);
      expectMcpError(res, /Invalid reasoningEffort/);
    }
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP E2E: codex_review resolves daily/heavy/image aliases from live profile.json", async () => {
  const tmpDir = makeTempDir("trihelm-v110-codex-alias-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const absent = path.join(tmpDir, "absent-backend");
  const profilePath = path.join(tmpDir, "profile.json");
  const mockCodex = writeMockCodex(tmpDir);
  const metricsFile = path.join(tmpDir, "metrics.json");
  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: mockCodex,
      claudeBin: absent,
    }),
    ...cleanProfileEnv({ TRIHELM_PROFILE_FILE: profilePath }),
  });

  const review = async (args) =>
    readPayload(
      await server.call("tools/call", {
        name: "codex_review",
        arguments: { cwd: repoDir, timeoutMs: 20_000, ...args },
      })
    );

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    fs.writeFileSync(
      profilePath,
      JSON.stringify(
        {
          codex: {
            dailyModel: "daily-slug-live",
            heavyModel: "heavy-slug-live",
            imageModel: "image-slug-live",
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const daily = await review({ model: "daily", taskId: "alias-daily" });
    assert.equal(daily.backend, "codex-review");
    assert.equal(daily.model, "daily-slug-live");
    assert.ok(daily.args.includes('model="daily-slug-live"'));
    assert.ok(!daily.args.includes('model="daily"'));
    assert.ok(
      daily.args.includes('model_reasoning_effort="medium"'),
      "omitted reasoningEffort on daily role must inherit profile.codex.dailyEffort"
    );

    const heavy = await review({ model: "heavy", taskId: "alias-heavy" });
    assert.equal(heavy.model, "heavy-slug-live");
    assert.ok(heavy.args.includes('model="heavy-slug-live"'));
    assert.ok(
      heavy.args.includes('model_reasoning_effort="high"'),
      "omitted reasoningEffort on heavy role must inherit profile.codex.heavyEffort"
    );

    const image = await review({ model: "image", taskId: "alias-image" });
    assert.equal(image.model, "image-slug-live");
    assert.ok(image.args.includes('model="image-slug-live"'));
    assert.ok(image.args.includes('model_reasoning_effort="medium"'));

    // Explicit reasoningEffort still overrides the profile role default.
    const explicitEffort = await review({
      model: "daily",
      reasoningEffort: "low",
      taskId: "alias-explicit-effort",
    });
    assert.ok(explicitEffort.args.includes('model_reasoning_effort="low"'));

    // Omitted model inherits the configured daily model; explicit slugs pass through.
    const omitted = await review({ taskId: "alias-default" });
    assert.equal(omitted.model, "daily-slug-live");
    assert.ok(omitted.args.includes('model_reasoning_effort="medium"'));
    const explicit = await review({ model: "gpt-custom-slug", taskId: "alias-explicit" });
    assert.equal(explicit.model, "gpt-custom-slug");
    assert.ok(explicit.args.includes('model="gpt-custom-slug"'));
    assert.ok(explicit.args.includes('model_reasoning_effort="medium"'));

    // Hot-reload: rewrite profile.json and resolve the alias + effort again without restart.
    fs.writeFileSync(
      profilePath,
      JSON.stringify(
        { codex: { dailyModel: "daily-slug-hot-reloaded", dailyEffort: "low" } },
        null,
        2
      ),
      "utf8"
    );
    const reloaded = await review({ model: "daily", taskId: "alias-reloaded" });
    assert.equal(reloaded.model, "daily-slug-hot-reloaded");
    assert.ok(reloaded.args.includes('model="daily-slug-hot-reloaded"'));
    assert.ok(reloaded.args.includes('model_reasoning_effort="low"'));

    // Telemetry records the resolved concrete model slug, never the raw alias.
    const metrics = readMetrics(metricsFile);
    assert.ok(
      metrics.tasks["alias-daily"].modelsUsed.includes("codex:daily-slug-live"),
      "telemetry must record resolved daily model slug"
    );
    assert.ok(
      !metrics.tasks["alias-daily"].modelsUsed.includes("codex:daily"),
      "telemetry must not record the raw alias"
    );
    assert.ok(metrics.tasks["alias-heavy"].modelsUsed.includes("codex:heavy-slug-live"));
    assert.ok(metrics.tasks["alias-image"].modelsUsed.includes("codex:image-slug-live"));
    assert.ok(metrics.tasks["alias-reloaded"].modelsUsed.includes("codex:daily-slug-hot-reloaded"));
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP E2E: inherited config.toml Codex default shares cooldown/telemetry key with explicit slug while omitting model on CLI", async () => {
  const tmpDir = makeTempDir("trihelm-v110-codex-inherit-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".codex", "config.toml"), 'model = "gpt-x"\n', "utf8");
  const absent = path.join(tmpDir, "absent-backend");
  const profilePath = path.join(tmpDir, "profile.json");
  const metricsFile = path.join(tmpDir, "metrics.json");
  const argvLog = path.join(tmpDir, "codex-argv.log");
  const mockCodex = path.join(tmpDir, "mock-codex-identity.mjs");
  fs.writeFileSync(
    mockCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mock-codex 1.10.0\\n");
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n", "utf8");
if (args[0] === "review") {
  if (args.includes("QUOTA_TRIGGER")) {
    process.stderr.write("HTTP 429: insufficient_quota\\n");
    process.exit(1);
  }
  process.stdout.write("mock review ok\\n");
  process.exit(0);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const events = [
    { type: "thread.started", thread_id: "mock-thread-inherit" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "mock run ok" } },
    { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } },
  ];
  for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");
});
`,
    "utf8"
  );
  fs.chmodSync(mockCodex, 0o755);

  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: mockCodex,
      claudeBin: absent,
    }),
    ...cleanProfileEnv({ TRIHELM_PROFILE_FILE: profilePath }),
    HOME: fakeHome,
  });

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });

    const inherited = readPayload(
      await server.call("tools/call", {
        name: "codex_review",
        arguments: { cwd: repoDir, taskId: "inherit-default" },
      })
    );
    assert.equal(inherited.backend, "codex-review");
    assert.equal(inherited.model, undefined);
    assert.ok(!inherited.args.some((arg) => arg.startsWith("model=")));

    const explicit = readPayload(
      await server.call("tools/call", {
        name: "codex_review",
        arguments: { cwd: repoDir, model: "gpt-x", taskId: "explicit-slug" },
      })
    );
    assert.equal(explicit.model, "gpt-x");
    assert.ok(explicit.args.includes('model="gpt-x"'));

    const inheritedRun = readPayload(
      await server.call("tools/call", {
        name: "codex_run",
        arguments: { prompt: "inherited run", cwd: repoDir, taskId: "inherit-run" },
      })
    );
    assert.equal(inheritedRun.backend, "codex-sdk");

    const logged = fs
      .readFileSync(argvLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const sdkEntries = logged.filter((args) => args[0] !== "review");
    assert.ok(sdkEntries.length >= 1, "expected codex_run SDK invocation to be logged");
    assert.ok(
      !sdkEntries[0].some((arg) => arg === "--model" || arg.includes("gpt-x")),
      "inherited codex_run must omit --model and not inject detected slug"
    );

    const metrics = readMetrics(metricsFile);
    assert.ok(metrics.tasks["inherit-default"].modelsUsed.includes("codex:gpt-x"));
    assert.ok(!metrics.tasks["inherit-default"].modelsUsed.includes("codex:default-codex"));
    assert.ok(metrics.tasks["explicit-slug"].modelsUsed.includes("codex:gpt-x"));
    assert.ok(metrics.tasks["inherit-run"].modelsUsed.includes("codex:gpt-x"));
    assert.ok(!metrics.tasks["inherit-run"].modelsUsed.includes("codex:default-codex"));

    // Quota error on explicit slug installs a cooldown under codex:gpt-x that
    // must also block the inherited-default (omitted model) call.
    const quotaErr = await server.call("tools/call", {
      name: "codex_review",
      arguments: {
        cwd: repoDir,
        model: "gpt-x",
        base: "QUOTA_TRIGGER",
        taskId: "quota-explicit",
      },
    });
    assert.equal(quotaErr.result.isError, true);
    const blocked = await server.call("tools/call", {
      name: "codex_review",
      arguments: { cwd: repoDir, taskId: "blocked-inherited" },
    });
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /"cooldownBlocked": true/);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP E2E: failing codex --version sets probeOk=false and excludes codex from availableBackends", async () => {
  const tmpDir = makeTempDir("trihelm-v110-codex-probe-");
  const absent = path.join(tmpDir, "absent-backend");
  const profilePath = path.join(tmpDir, "profile.json");
  const badCodex = path.join(tmpDir, "bad-codex.mjs");
  fs.writeFileSync(
    badCodex,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stderr.write("version probe exploded\\n");
  process.exit(3);
}
process.exit(0);
`,
    "utf8"
  );
  fs.chmodSync(badCodex, 0o755);
  const server = startMcpServer({
    ...baseEnv(tmpDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: badCodex,
      claudeBin: absent,
    }),
    ...cleanProfileEnv({ TRIHELM_PROFILE_FILE: profilePath }),
  });

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });
    const status = readPayload(
      await server.call("tools/call", { name: "orchestrator_status", arguments: {} })
    );
    assert.equal(status.codex.exists, true);
    assert.equal(status.codex.version, null);
    assert.equal(status.codex.probeOk, false);
    assert.match(status.codex.error, /exit code 3/);
    assert.match(status.codex.error, /version probe exploded/);
    assert.ok(!status.profile.availableBackends.includes("codex"));
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP E2E: DAG reasoningEffort rejects blank/non-string nodes and trims padded values", async () => {
  const tmpDir = makeTempDir("trihelm-v110-dag-effort-");
  const repoDir = path.join(tmpDir, "repo");
  initRepo(repoDir);
  const absent = path.join(tmpDir, "absent-backend");
  const configLog = path.join(tmpDir, "dsh-config.log");
  const mockDsh = path.join(tmpDir, "dsh-effort-mock.mjs");
  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-effort-dsh" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-" + Date.now(), configOptions: [] } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    fs.appendFileSync(${JSON.stringify(configLog)}, JSON.stringify({ configId: msg.params?.configId, value: msg.params?.value }) + "\\n", "utf8");
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: msg.params?.configId, currentValue: msg.params?.value }] } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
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
  fs.chmodSync(mockDsh, 0o755);
  const readConfigLog = () =>
    fs.existsSync(configLog)
      ? fs
          .readFileSync(configLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const server = startMcpServer(
    baseEnv(tmpDir, { dshBin: mockDsh, zcodeBin: absent, codexBin: absent })
  );

  try {
    await server.call("initialize", { protocolVersion: "2025-03-26" });

    for (const [label, effort] of [
      ["blank", ""],
      ["number", 42],
      ["null", null],
    ]) {
      const res = await server.call("tools/call", {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          timeoutMs: 30_000,
          nodes: [
            {
              id: `bad-${label}`,
              kind: "worker",
              backend: "dsh",
              prompt: "invalid effort node",
              reasoningEffort: effort,
            },
          ],
        },
      });
      if (res.result.isError) {
        assert.match(res.result.content[0].text, /Invalid reasoningEffort/);
      } else {
        const payload = readPayload(res);
        const node = payload.nodes.find((entry) => entry.id === `bad-${label}`);
        assert.equal(node.status, "failed");
        const detail = `${node.errorTail || ""} ${node.errorInfo?.message || ""}`;
        assert.match(detail, /Invalid reasoningEffort/);
      }
    }
    assert.equal(
      readConfigLog().filter((entry) => entry.configId === "reasoning_effort").length,
      0,
      "invalid reasoningEffort nodes must be rejected before spawning a backend turn"
    );

    const trimmedRes = await server.call("tools/call", {
      name: "dag_run",
      arguments: {
        cwd: repoDir,
        async: false,
        timeoutMs: 30_000,
        nodes: [
          {
            id: "trimmed-effort",
            kind: "worker",
            backend: "dsh",
            prompt: "valid trimmed effort",
            reasoningEffort: "  high  ",
          },
        ],
      },
    });
    const trimmedPayload = readPayload(trimmedRes);
    assert.equal(trimmedPayload.status, "completed");
    const trimmedEntries = readConfigLog().filter((entry) => entry.configId === "reasoning_effort");
    assert.ok(trimmedEntries.length >= 1);
    assert.equal(trimmedEntries[trimmedEntries.length - 1].value, "high");

    // Direct path also propagates the trimmed value to execution.
    const directRes = await server.call("tools/call", {
      name: "dsh_run",
      arguments: { prompt: "direct trimmed effort", cwd: repoDir, reasoningEffort: "  high  " },
    });
    assert.notEqual(directRes.result.isError, true);
    const directEntries = readConfigLog().filter((entry) => entry.configId === "reasoning_effort");
    assert.equal(directEntries[directEntries.length - 1].value, "high");
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio E2E: worktree_checkpoint, worktree_rollback, and worktree_merge work over MCP", async () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-v111-worktree-tools-",
    files: {
      "README.md": "# Worktree tools\n",
      "src/a.js": "export const a = 1;\n",
    },
  });
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const absent = path.join(root, "absent-backend");
  const server = startMcpServer(
    baseEnv(runtimeDir, { dshBin: absent, zcodeBin: absent, codexBin: absent })
  );
  const call = server.call;

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });
    const listed = await call("tools/list", {});
    assertToolList(listed, [
      "worktree_checkpoint",
      "worktree_rollback",
      "worktree_merge",
      "trihelm_monitor",
      "trihelm_monitor_snapshot",
    ]);

    const created = readPayload(
      await call("tools/call", {
        name: "worktree_create",
        arguments: { repoCwd: repoDir, name: "wt-tools" },
      })
    );
    const worktreePath = fs.realpathSync(created.worktreePath);

    const checkpoint = readPayload(
      await call("tools/call", {
        name: "worktree_checkpoint",
        arguments: { repoCwd: repoDir, worktreePath, label: "before-edit" },
      })
    );
    assert.match(checkpoint.checkpointId, /^cp-/);
    assert.match(checkpoint.ref, /^refs\/trihelm\/checkpoints\//);
    assert.equal(checkpoint.worktreePath, worktreePath);
    assert.equal(checkpoint.label, "before-edit");

    // Dirty the linked worktree (tracked edit + new untracked file), then roll back.
    fs.writeFileSync(path.join(worktreePath, "src/a.js"), "export const a = 2;\n", "utf8");
    fs.writeFileSync(path.join(worktreePath, "new-file.txt"), "new\n", "utf8");
    const rolledBack = readPayload(
      await call("tools/call", {
        name: "worktree_rollback",
        arguments: { repoCwd: repoDir, worktreePath, checkpointId: checkpoint.checkpointId },
      })
    );
    assert.equal(rolledBack.rolledBack, true);
    assert.equal(rolledBack.checkpointId, checkpoint.checkpointId);
    assert.equal(
      fs.readFileSync(path.join(worktreePath, "src/a.js"), "utf8"),
      "export const a = 1;\n"
    );
    assert.equal(fs.existsSync(path.join(worktreePath, "new-file.txt")), false);

    // Commit a clean change in the linked worktree and merge it atomically.
    fs.writeFileSync(path.join(worktreePath, "src/a.js"), "export const a = 3;\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: worktreePath });
    execFileSync("git", ["commit", "-q", "-m", "feat: linked worktree change"], {
      cwd: worktreePath,
    });

    const merged = readPayload(
      await call("tools/call", {
        name: "worktree_merge",
        arguments: {
          repoCwd: repoDir,
          worktreePaths: [worktreePath],
          verifyCommand: `"${process.execPath}" -e "process.exit(0)"`,
          verifyMode: "final",
          autoRollbackOnFailure: true,
        },
      })
    );
    assert.equal(merged.ok, true);
    assert.equal(merged.merged.length, 1);
    assert.equal(merged.merged[0].worktreePath, worktreePath);
    assert.equal(merged.merged[0].status, "merged");
    assert.equal(
      fs.readFileSync(path.join(repoDir, "src/a.js"), "utf8"),
      "export const a = 3;\n"
    );

    // Unknown checkpoints surface as MCP errors rather than crashing the server.
    const badRollback = await call("tools/call", {
      name: "worktree_rollback",
      arguments: { repoCwd: repoDir, worktreePath, checkpointId: "cp-does-not-exist" },
    });
    assert.equal(badRollback.result.isError, true);
    assert.match(badRollback.result.content[0].text, /Checkpoint not found/);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP stdio E2E: cc_run cap validation, live scope guard, autoCheckpoint rollback, and DAG forwarding", async () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-v111-cc-guard-",
    files: {
      "README.md": "# CC guard\n",
      "src/a.js": "export const a = 1;\n",
    },
  });
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const absent = path.join(root, "absent-backend");
  const logFile = path.join(root, "cc-guard.log");
  const mockClaude = writeGuardMockClaude(root, logFile);

  const server = startMcpServer(
    baseEnv(runtimeDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: absent,
      claudeBin: mockClaude,
    })
  );
  const call = server.call;

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });

    // Invalid opt-in caps / checkpoint controls are rejected synchronously.
    const invalidCases = [
      { maxBudgetUsd: 0 },
      { maxBudgetUsd: -1 },
      { maxBudgetUsd: null },
      { maxBudgetUsd: "0.5" },
      { maxTurns: 0 },
      { maxTurns: 1.5 },
      { maxTurns: null },
      { maxConsecutiveToolErrors: 0 },
      { maxConsecutiveToolErrors: -2 },
      { enableScopeHook: "yes" },
      { enableScopeHook: null },
      { autoCheckpoint: "true" },
      { rollbackOnScopeViolation: 1 },
    ];
    for (const bad of invalidCases) {
      const res = await call("tools/call", {
        name: "cc_run",
        arguments: { prompt: "CC_BAD_CAPS", cwd: repoDir, ...bad },
      });
      assert.equal(res.result.isError, true, `expected validation error for ${JSON.stringify(bad)}`);
      assert.match(res.result.content[0].text, /Invalid (max|enable|auto|rollback)/);
    }
    assert.equal(readLog(logFile).length, 0, "invalid caps must not spawn claude");

    const created = readPayload(
      await call("tools/call", {
        name: "worktree_create",
        arguments: { repoCwd: repoDir, name: "cc-guard" },
      })
    );
    const worktreePath = fs.realpathSync(created.worktreePath);

    // Synchronous write turn: PreToolUse hook records a block, the forbidden
    // file write triggers scopeAudit violation, and auto rollback restores the
    // pre-turn checkpoint.
    const syncRes = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_GUARD_VIOLATION",
        cwd: worktreePath,
        permissionPolicy: "allow_all",
        allowedPaths: ["src/"],
        model: "claude-guard-mock",
        maxBudgetUsd: 0.05,
        maxTurns: 5,
        maxConsecutiveToolErrors: 2,
        enableScopeHook: true,
        autoCheckpoint: true,
        rollbackOnScopeViolation: true,
        async: false,
        timeoutMs: 20_000,
      },
    });
    assert.notEqual(syncRes.result.isError, true, syncRes.result.content?.[0]?.text);
    const payload = readPayload(syncRes);
    assert.match(payload.checkpointId, /^cp-/);
    assert.equal(payload.rolledBack, true);
    assert.equal(payload.rollbackInfo.rolledBack, true);
    assert.equal(payload.rollbackInfo.checkpointId, payload.checkpointId);
    assert.equal(payload.assistantTurns, 1);
    assert.equal(payload.hookBlocks.length, 1);
    assert.equal(payload.hookBlocks[0].toolName, "Write");
    assert.deepEqual(payload.hookBlocks[0].paths, ["unauthorized.txt"]);
    assert.ok(
      payload.scopeAudit.violations.some((violation) => violation.path === "unauthorized.txt"),
      "expected scopeAudit violation for unauthorized.txt"
    );
    assert.equal(fs.existsSync(path.join(worktreePath, "unauthorized.txt")), false);
    assert.equal(
      execFileSync("git", ["status", "--porcelain"], { cwd: worktreePath, encoding: "utf8" }).trim(),
      "",
      "rollback must restore the pre-turn worktree state"
    );

    const syncLogs = readLog(logFile).map((line) => JSON.parse(line));
    const syncRun = syncLogs.find(
      (entry) => entry.kind === "run" && entry.prompt.includes("CC_GUARD_VIOLATION")
    );
    assert.ok(syncRun, "expected mock claude run log");
    assert.ok(syncRun.args.includes("--max-budget-usd"));
    assert.equal(syncRun.args[syncRun.args.indexOf("--max-budget-usd") + 1], "0.05");
    assert.ok(syncRun.settings?.hooks?.PreToolUse?.length >= 1, "scope hook settings expected");
    assert.ok(
      syncLogs.some((entry) => entry.kind === "hook-exec" && entry.status === 2),
      "PreToolUse hook should hard-block with exit code 2"
    );

    // Async write turn surfaces checkpointId/rolledBack/hookBlocks/assistantTurns
    // on both progress snapshots and the terminal result.
    const asyncStart = readPayload(
      await call("tools/call", {
        name: "cc_run",
        arguments: {
          prompt: "CC_GUARD_VIOLATION",
          cwd: worktreePath,
          permissionPolicy: "allow_all",
          allowedPaths: ["src/"],
          model: "claude-guard-mock",
          autoCheckpoint: true,
          rollbackOnScopeViolation: true,
          async: true,
        },
      })
    );
    let asyncJob = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      asyncJob = readPayload(
        await call("tools/call", {
          name: "job_status",
          arguments: { jobId: asyncStart.jobId, waitSeconds: 10 },
        })
      );
      if (asyncJob.status === "completed" || asyncJob.status === "failed") break;
    }
    assert.equal(asyncJob.status, "completed");
    assert.match(asyncJob.result.checkpointId, /^cp-/);
    assert.equal(asyncJob.result.rolledBack, true);
    assert.equal(asyncJob.result.hookBlocks.length, 1);
    assert.equal(asyncJob.result.assistantTurns, 1);
    assert.equal(asyncJob.progress.checkpointId, asyncJob.result.checkpointId);
    assert.equal(asyncJob.progress.rolledBack, true);
    assert.equal(asyncJob.progress.hookBlocks.length, 1);
    assert.equal(asyncJob.progress.assistantTurns, 1);
    assert.equal(fs.existsSync(path.join(worktreePath, "unauthorized.txt")), false);

    // DAG worker nodes forward CC caps + scope-hook controls to the backend.
    const dagRes = await call(
      "tools/call",
      {
        name: "dag_run",
        arguments: {
          cwd: repoDir,
          async: false,
          timeoutMs: 60_000,
          nodes: [
            {
              id: "cc-capped",
              kind: "worker",
              backend: "cc",
              permissionPolicy: "read_only",
              prompt: "CC_DAG_CAPS",
              maxBudgetUsd: 0.75,
              maxTurns: 3,
              maxConsecutiveToolErrors: 2,
              enableScopeHook: true,
            },
          ],
        },
      },
      60_000
    );
    const dag = readPayload(dagRes);
    assert.equal(dag.status, "completed");
    assert.equal(dag.nodes[0].status, "completed");
    const dagRun = readLog(logFile)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.kind === "run" && entry.prompt.includes("CC_DAG_CAPS"));
    assert.ok(dagRun, "expected DAG cc worker to spawn the mock claude");
    assert.ok(dagRun.args.includes("--max-budget-usd"));
    assert.equal(dagRun.args[dagRun.args.indexOf("--max-budget-usd") + 1], "0.75");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP stdio E2E: rollbackOnScopeViolation fails fast when checkpoint creation fails in a Git repo; autoCheckpoint attaches checkpointError", async () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-v111-checkpoint-fail-",
    files: {
      "README.md": "# Checkpoint failure\n",
      "src/a.js": "export const a = 1;\n",
    },
  });
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const absent = path.join(root, "absent-backend");
  const logFile = path.join(root, "cc-cp-fail.log");
  const mockClaude = writeGuardMockClaude(root, logFile, { name: "claude-cp-fail-mock.mjs" });
  const server = startMcpServer(
    baseEnv(runtimeDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: absent,
      claudeBin: mockClaude,
    })
  );
  const call = server.call;

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });

    // The main repository is a Git repo where linked-worktree checkpointing
    // cannot run; rollbackOnScopeViolation must fail before spawning claude.
    const failFast = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_CP_FAIL_FAST",
        cwd: repoDir,
        model: "claude-guard-mock",
        rollbackOnScopeViolation: true,
        timeoutMs: 20_000,
      },
    });
    assert.equal(failFast.result.isError, true);
    assert.match(failFast.result.content[0].text, /checkpoint/i);
    assert.match(failFast.result.content[0].text, /rollbackOnScopeViolation/);
    assert.equal(
      readLog(logFile).length,
      0,
      "must not spawn claude when rollbackOnScopeViolation cannot create a checkpoint"
    );

    // autoCheckpoint alone stays best-effort and reports checkpointError.
    const bestEffort = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_CP_BEST_EFFORT",
        cwd: repoDir,
        model: "claude-guard-mock",
        autoCheckpoint: true,
        timeoutMs: 20_000,
      },
    });
    assert.notEqual(bestEffort.result.isError, true, bestEffort.result.content?.[0]?.text);
    const payload = readPayload(bestEffort);
    assert.equal(payload.checkpointId, null);
    assert.match(payload.checkpointError, /Refusing to use the main repository worktree/);
    assert.match(payload.response, /CC_GUARD_OK:CC_CP_BEST_EFFORT/);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP stdio E2E: synchronous backend errors forward checkpointId, rolledBack, rollbackInfo, and hookBlocks", async () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-v111-sync-err-",
    files: {
      "README.md": "# Sync error forwarding\n",
      "src/a.js": "export const a = 1;\n",
    },
  });
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const absent = path.join(root, "absent-backend");
  const logFile = path.join(root, "cc-sync-err.log");
  const mockClaude = writeGuardMockClaude(root, logFile, { name: "claude-sync-err-mock.mjs" });
  const server = startMcpServer(
    baseEnv(runtimeDir, {
      dshBin: absent,
      zcodeBin: absent,
      codexBin: absent,
      claudeBin: mockClaude,
    })
  );
  const call = server.call;

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });
    const created = readPayload(
      await call("tools/call", {
        name: "worktree_create",
        arguments: { repoCwd: repoDir, name: "sync-err" },
      })
    );
    const worktreePath = fs.realpathSync(created.worktreePath);

    // Budget cap (0.01 > 0.001) turns the write turn into a synchronous error
    // after the scope violation was audited and rolled back.
    const res = await call("tools/call", {
      name: "cc_run",
      arguments: {
        prompt: "CC_GUARD_VIOLATION",
        cwd: worktreePath,
        permissionPolicy: "allow_all",
        allowedPaths: ["src/"],
        model: "claude-guard-mock",
        maxBudgetUsd: 0.001,
        enableScopeHook: true,
        autoCheckpoint: true,
        rollbackOnScopeViolation: true,
        async: false,
        timeoutMs: 20_000,
      },
    });
    assert.equal(res.result.isError, true);
    const text = res.result.content[0].text;
    assert.match(text, /max_budget_usd_exceeded|maxBudgetUsd cap/);
    assert.match(text, /checkpointId: cp-/);
    assert.match(text, /rolledBack: true/);
    assert.match(text, /rollbackInfo: \{.*"rolledBack":true/);
    assert.match(text, /hookBlocks: \[.*"toolName":"Write"/);
    assert.equal(
      fs.existsSync(path.join(worktreePath, "unauthorized.txt")),
      false,
      "rollback must remove the violating file"
    );
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
