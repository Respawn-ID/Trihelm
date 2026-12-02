import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "../index.mjs");
const WAIT_JOB_SCRIPT = path.resolve(__dirname, "../wait-job.mjs");
const MOCK_ZCODE = path.resolve(__dirname, "fixtures", "mock-zcode-app-server.mjs");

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

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# v1.8 DAG E2E\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

function writeMockDsh(tmpDir, logFile, { name = "mock-dsh" } = {}) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const LOG_FILE = ${JSON.stringify(logFile)};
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
    fs.appendFileSync(LOG_FILE, text + "\\n", "utf8");
    if (text.includes("QUOTA_EXHAUSTED")) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "quota exhausted for mock dsh" },
      });
      return;
    }
    const responseDelay = text.includes("SLOW_TIMEOUT") ? 1500 : 5;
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
    }, responseDelay);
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

function writeMockCodex(tmpDir, { name = "mock-codex" } = {}) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mock-codex 1.8.0\\n");
  process.exit(0);
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const verdict = {
    verdict: "ACCEPTED",
    summary: "mock codex accepted the DAG work",
    commands_run: [],
    findings: [],
    unverified: [],
  };
  const events = [
    { type: "thread.started", thread_id: "mock-thread-v18" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(verdict) } },
    { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } },
  ];
  for (const event of events) {
    process.stdout.write(JSON.stringify(event) + "\\n");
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

function readPayload(response) {
  assert.notEqual(
    response.result?.isError,
    true,
    response.result?.content?.[0]?.text || "unexpected MCP tool error"
  );
  return JSON.parse(response.result.content[0].text);
}

function baseEnv(tmpDir, { dshBin, zcodeBin, codexBin }) {
  return {
    DSH_BIN: dshBin,
    DSH_MAX_CONCURRENCY: "2",
    ZCODE_BIN: zcodeBin,
    ZCODE_MAX_CONCURRENCY: "2",
    CODEX_BIN: codexBin,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
    ZCODE_DEFAULT_MODEL: "",
    ZCODE_DEFAULT_PROVIDER: "",
    DSH_COST_WEIGHT: "",
    ZCODE_COST_WEIGHT: "",
    DSH_DAILY_SOFT_CALLS: "",
    ZCODE_DAILY_SOFT_CALLS: "",
    JOBS_DIR: path.join(tmpDir, "jobs"),
    METRICS_FILE: path.join(tmpDir, "metrics.json"),
  };
}

function readMetrics(tmpDir) {
  return JSON.parse(fs.readFileSync(path.join(tmpDir, "metrics.json"), "utf8"));
}

function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim());
}

// ---------------------------------------------------------------------------
// 1 + 2. initialize, tools/list, preference routing, strict validation
// ---------------------------------------------------------------------------

test("v1.8 MCP stdio: initialize reports 1.8.0, 15 tools, and strict multi-objective preference routing", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-status-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, logFile);
  const absentCodex = path.join(tmpDir, "no-codex");
  const server = startMcpServer(baseEnv(tmpDir, {
    dshBin: mockDsh,
    zcodeBin: MOCK_ZCODE,
    codexBin: absentCodex,
  }));

  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, "1.8.0");

    const listed = await server.call("tools/list", {});
    const toolNames = listed.result.tools.map((tool) => tool.name);
    assert.equal(toolNames.length, 15);
    for (const expected of [
      "orchestrator_status",
      "codex_run",
      "codex_review",
      "dsh_run",
      "zcode_run",
      "worktree_create",
      "job_status",
      "dag_run",
      "dag_resume",
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool ${expected}`);
    }
    const tools = Object.fromEntries(listed.result.tools.map((tool) => [tool.name, tool]));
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
    assert.equal(status.version, "1.8.0");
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

// ---------------------------------------------------------------------------
// 3. Real multi-node DAG over MCP stdio
// ---------------------------------------------------------------------------

test("v1.8 MCP stdio: dag_run executes parallel dsh/zcode workers, a zero-LLM shell, and a cross-family review with clean telemetry", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-dag-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, logFile);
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

// ---------------------------------------------------------------------------
// 3b. Documented per-worktree test + review DAG shape
// ---------------------------------------------------------------------------

test("v1.8 MCP stdio: per-worktree test and review tracks keep isolated effective workspaces", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-track-review-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, logFile);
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

// ---------------------------------------------------------------------------
// 4. Async dag_run wakes through wait-job.mjs and job_status
// ---------------------------------------------------------------------------

test("v1.8 MCP stdio: async dag_run returns jobId/waitCommand and wakes through wait-job.mjs", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-async-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, logFile);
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

// ---------------------------------------------------------------------------
// 5. Pause on quota -> patchNodes; failed shell -> skipNodes
// ---------------------------------------------------------------------------

test("v1.8 MCP stdio: dag_run pauses on quota and dag_resume patchNodes switches backend without re-running completed nodes", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-patch-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, logFile);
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

test("v1.8 MCP stdio: dag_resume skipNodes bypasses a failed shell and never re-runs completed worker nodes", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-skip-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, logFile);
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

// ---------------------------------------------------------------------------
// 6. v1.8.0 review-fix regressions (strict MCP validation, timeout wiring)
// ---------------------------------------------------------------------------

function expectMcpError(response, pattern) {
  assert.equal(response.result?.isError, true, "expected an MCP tool error");
  const text = response.result.content?.[0]?.text || "";
  assert.match(text, pattern);
  return text;
}

test("v1.8 MCP stdio rejects null preference, over-limit concurrency, and malformed resume mutations before queuing", async () => {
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

test("v1.8 MCP stdio enforces graph timeout in sync and async dag_run and forwards node.timeoutMs", async () => {
  const tmpDir = makeTempDir("trihelm-v18-e2e-timeout-");
  const repoDir = path.join(tmpDir, "repo");
  const logFile = path.join(tmpDir, "dsh-prompts.log");
  initRepo(repoDir);
  const mockDsh = writeMockDsh(tmpDir, logFile);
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
