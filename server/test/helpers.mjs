// Shared test utilities: package version, temp dirs/git repos, MCP stdio client,
// mock ACP/ZCode/Codex backends, and JSON artifact readers.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { DshAcpPool } from "../lib/dsh-pool.mjs";
import { ZcodeAppServerPool } from "../lib/zcode-pool.mjs";
import { WorkerPool } from "../lib/worker-pool.mjs";

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_DIR = path.resolve(TEST_DIR, "..");
export const REPO_ROOT = path.resolve(SERVER_DIR, "..");
export const SERVER_ENTRY = path.join(SERVER_DIR, "index.mjs");
export const WAIT_JOB_ENTRY = path.join(SERVER_DIR, "wait-job.mjs");
export const FIXTURES_DIR = path.join(TEST_DIR, "fixtures");
export const MOCK_ZCODE = path.join(FIXTURES_DIR, "mock-zcode-app-server.mjs");

// Single source of truth for the server version. Never hardcode it in tests.
export const EXPECTED_VERSION = JSON.parse(
  fs.readFileSync(path.join(SERVER_DIR, "package.json"), "utf8")
).version;

export const DAY_MS = 24 * 60 * 60 * 1000;

export function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function initGitRepo(dir, files = { "README.md": "# Demo\n" }) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

/**
 * Create an isolated git repository with deterministic identity and files.
 * `files` maps repo-relative paths to contents; parent directories are created
 * automatically and the initial commit contains every file.
 */
export function makeTempGitRepo({
  prefix = "trihelm-test-repo-",
  repoName = "demo-repo",
  files = { "README.md": "# Demo\n" },
} = {}) {
  const root = makeTempDir(prefix);
  const repoDir = path.join(root, repoName);
  initGitRepo(repoDir, files);
  return { root, repoDir };
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function localDateKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function readMetrics(file) {
  const target =
    fs.existsSync(file) && fs.statSync(file).isDirectory()
      ? path.join(file, "metrics.json")
      : file;
  return readJson(target);
}

export function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim());
}

export function approx(actual, expected, tolerance = 1e-9, label = "value") {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ~${expected}, got ${actual}`
  );
}

/**
 * Spawn the MCP server over stdio and return a JSON-RPC client.
 * Server-initiated notifications (for example notifications/progress) are
 * collected in `notifications` so E2E tests can assert on them without
 * re-implementing the readline plumbing.
 */
let defaultPricingCacheSeq = 0;

export function startMcpServer(envOverrides = {}, { timeoutMs = 20_000 } = {}) {
  const env = {
    TRIHELM_PRICING_DISABLE_FETCH: "1",
    TRIHELM_DISABLE_LOCAL_SCAN: "1",
    ...(envOverrides && Object.prototype.hasOwnProperty.call(envOverrides, "TRIHELM_PRICING_CACHE_FILE")
      ? {}
      : {
          TRIHELM_PRICING_CACHE_FILE: path.join(
            os.tmpdir(),
            `trihelm-test-disabled-pricing-${process.pid}-${++defaultPricingCacheSeq}.json`
          ),
        }),
    ...envOverrides,
  };
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  child.stderr.resume();

  const pending = new Map();
  const notifications = [];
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
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry.resolve(msg);
      return;
    }
    if (msg.method) notifications.push(msg);
  });

  child.on("exit", () => {
    for (const entry of pending.values()) {
      entry.reject(new Error("MCP server exited before replying"));
    }
    pending.clear();
  });

  const call = (method, params = {}, callTimeoutMs = timeoutMs) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP call '${method}' timed out`));
      }, callTimeoutMs);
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

  return { child, call, close, notifications, pending };
}


export const EXPECTED_TOOL_COUNT = 24;

/**
 * Assert the MCP tool surface and return tools keyed by name. Callers may pass
 * a representative subset of required tools; the full count is always checked.
 */
export function assertToolList(listed, expected = []) {
  const tools = listed.result.tools;
  assert.equal(tools.length, EXPECTED_TOOL_COUNT);
  const toolNames = tools.map((tool) => tool.name);
  for (const name of expected) {
    assert.ok(toolNames.includes(name), `Missing tool ${name}`);
  }
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

export function readPayload(response) {
  assert.notEqual(
    response.result?.isError,
    true,
    response.result?.content?.[0]?.text || "unexpected MCP tool error"
  );
  return JSON.parse(response.result.content[0].text);
}

export function expectMcpError(response, pattern) {
  assert.equal(response.result?.isError, true, "expected an MCP tool error");
  const text = response.result.content?.[0]?.text || "";
  assert.match(text, pattern);
  return text;
}

export function runWaitJob(cliArgs, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WAIT_JOB_ENTRY, ...cliArgs], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export function runNodeScript(script, timeoutMs = 8_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(`child node script timed out\n${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/**
 * Configurable ACP mock DSH server covering the behaviours used by the
 * worker-pool, router, telemetry, and MCP E2E suites.
 */
export function writeMockDsh(
  tmpDir,
  {
    name = "mock-dsh",
    initialDelay = 0,
    promptDelay = 0,
    logFile = null,
    quotaMarker = null,
    cancelMarker = null,
    slowMarker = null,
    slowDelay = 1_500,
    echoPrefix = "ECHO:",
  } = {}
) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const LOG_FILE = ${JSON.stringify(logFile)};
const QUOTA_MARKER = ${JSON.stringify(quotaMarker)};
const CANCEL_MARKER = ${JSON.stringify(cancelMarker)};
const SLOW_MARKER = ${JSON.stringify(slowMarker)};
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
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-dsh" } } });
    }, ${initialDelay});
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
    if (LOG_FILE) fs.appendFileSync(LOG_FILE, text + "\\n", "utf8");
    if (QUOTA_MARKER && text.includes(QUOTA_MARKER)) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "quota exhausted for mock dsh" } });
      return;
    }
    if (CANCEL_MARKER && text.includes(CANCEL_MARKER)) {
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      }, 5);
      return;
    }
    const responseDelay = SLOW_MARKER && text.includes(SLOW_MARKER) ? ${slowDelay} : ${promptDelay};
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: ${JSON.stringify(echoPrefix)} + text },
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

  if (String(msg.method || "").startsWith("debug/")) return;

  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
  return file;
}

export function writeMockZcode(tmpDir, { capsDelay = 0, name = "mock-zcode" } = {}) {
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

  if (msg.method === "runtime/capabilities") {
    setTimeout(() => {
      send({
        id: msg.id,
        result: {
          protocolVersion: "mock-status-1",
          builtinConfigEnv: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || null,
        },
      });
    }, ${capsDelay});
    return;
  }

  send({ id: msg.id, result: {} });
});
`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
  return file;
}

export function writeMockCodex(tmpDir, { name = "mock-codex" } = {}) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mock-codex " + ${JSON.stringify(EXPECTED_VERSION)} + "\\n");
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

export function writeStubbornDsh(tmpDir, { name = "stubborn-dsh" } = {}) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import readline from "node:readline";

// Deliberately ignore SIGTERM so the client must detach a dirty process
// instead of relying on the child to die promptly. The self-exit timer keeps
// the stray process from lingering after the test completes.
process.on("SIGTERM", () => {});
setTimeout(() => process.exit(0), 700);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const fallbackSessionId = "stubborn-session";

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "stubborn-dsh" } } });
    return;
  }

  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: fallbackSessionId, configOptions: [] } });
    return;
  }

  if (msg.method === "session/cancel") {
    return;
  }

  if (msg.method === "session/prompt") {
    const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
    const sessionId = (msg.params && msg.params.sessionId) || fallbackSessionId;
    if (text.includes("FIRST_TIMEOUT")) {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE" } },
          },
        });
      }, 90);
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 170);
    } else {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CURRENT" } },
          },
        });
      }, 130);
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 140);
    }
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

export function writePermissionGraceDsh(tmpDir, resultFile, { name = "permission-grace-dsh" } = {}) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const RESULT_FILE = ${JSON.stringify(resultFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sessionId = "permission-grace-session";
const permissionId = 9001;
let promptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "permission-grace-dsh" } } });
    return;
  }

  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: [] } });
    return;
  }

  if (msg.method === "session/prompt") {
    // Never answer: force the client to time out and enter its cancel grace.
    promptId = msg.id;
    return;
  }

  if (msg.method === "session/cancel") {
    // The permission request races the cancel handshake exactly like a real
    // ACP server that notices a pending edit after cancellation.
    send({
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
    });
    setTimeout(() => {
      if (promptId !== null) {
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
      }
    }, 25);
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

export function writeSettledPermissionDsh(tmpDir, resultFile, { name = "settled-permission-dsh" } = {}) {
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

export function writeSigtermTrappingDsh(tmpDir, { name = "sigterm-trap-dsh" } = {}) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import readline from "node:readline";

// Deliberately ignore SIGTERM; only the client's SIGKILL escalation can end
// this process. The interval keeps the event loop alive even after the parent
// tears down stdin, so a clean EOF can never mask a missing SIGKILL.
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);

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
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "sigterm-trap-dsh" } } });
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

export function createDshPool(mockDsh, tmpDir, options = {}) {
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

export function createZcodePool(mockZcode, tmpDir, options = {}) {
  const { env, ...rest } = options;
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
    env: {
      ...process.env,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
      ...(env || {}),
    },
    ...rest,
  });
}

export function createStubPool(maxConcurrency) {
  return new WorkerPool({
    workerPrefix: "stub",
    maxConcurrency,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    log: () => {},
    createClient: () => ({
      isRunning: () => true,
      dispose: () => {},
      closeSession: async () => ({ closed: true }),
      runPrompt: async () => ({}),
    }),
  });
}

export function baseEnv(tmpDir, { dshBin, zcodeBin, codexBin } = {}) {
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
    TRIHELM_PRICING_CACHE_FILE: path.join(tmpDir, "models-dev-pricing.json"),
    TRIHELM_PRICING_DISABLE_FETCH: "1",
  };
}
