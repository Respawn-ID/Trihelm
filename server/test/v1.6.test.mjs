import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DshAcpClient, DshAcpPool } from "../lib/dsh-pool.mjs";
import * as zcodePoolModule from "../lib/zcode-pool.mjs";
import * as zcodeProtocol from "../lib/zcode-protocol.mjs";
import { normalizeConcurrency, WorkerPool } from "../lib/worker-pool.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "../index.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeMockDsh(tmpDir, { initialDelay = 0, promptDelay = 0, name = "mock-dsh" } = {}) {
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
    }, ${promptDelay});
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

function writeMockZcode(tmpDir, { capsDelay = 0, name = "mock-zcode" } = {}) {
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

function createStubPool(maxConcurrency) {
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

function writeStubbornDsh(tmpDir, { name = "stubborn-dsh" } = {}) {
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

function writePermissionGraceDsh(tmpDir, resultFile, { name = "permission-grace-dsh" } = {}) {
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

function writeSigtermTrappingDsh(tmpDir, { name = "sigterm-trap-dsh" } = {}) {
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

function runNodeScript(script, timeoutMs = 8_000) {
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

function createDshPool(mockDsh, tmpDir, options = {}) {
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

  const call = (method, params = {}, timeoutMs = 15_000) => {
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

test("normalizeConcurrency defaults, strict rejection, and runtime clamping/truncation", () => {
  // Defaults for absent runtime/installer values.
  assert.equal(normalizeConcurrency(undefined), 3);
  assert.equal(normalizeConcurrency(null), 3);
  assert.equal(normalizeConcurrency(""), 3);
  assert.equal(normalizeConcurrency(undefined, { defaultValue: 4 }), 4);

  // Strict installer mode rejects non-integers, out-of-range values, and
  // leading-zero/whitespace spellings that the historical regex rejected.
  for (const value of ["garbage", "0", "7", "2.5", "02", " 3", true]) {
    assert.throws(
      () => normalizeConcurrency(value, { strict: true }),
      /must be an integer from 1 to 6/,
      `strict normalization must reject ${JSON.stringify(value)}`
    );
  }
  assert.throws(
    () => normalizeConcurrency(2.5, { strict: true }),
    /must be an integer from 1 to 6/
  );
  assert.equal(normalizeConcurrency("1", { strict: true }), 1);
  assert.equal(normalizeConcurrency("6", { strict: true }), 6);
  assert.equal(normalizeConcurrency(3, { strict: true }), 3);
  assert.equal(normalizeConcurrency("", { strict: true }), 3);

  // Runtime mode truncates and clamps, and falls back for invalid/non-positive.
  assert.equal(normalizeConcurrency(2.5), 2);
  assert.equal(normalizeConcurrency("2.9"), 2);
  assert.equal(normalizeConcurrency(99), 6);
  assert.equal(normalizeConcurrency(-4), 3);
  assert.equal(normalizeConcurrency("garbage"), 3);
  assert.equal(normalizeConcurrency("NaN"), 3);
  assert.equal(normalizeConcurrency(2.5, { min: 1, max: 2 }), 2);
});

test("DshAcpClient handles synthetic stdin/stdout/readline EPIPE without crashing", async () => {
  const tmpDir = makeTempDir("trihelm-v16-dsh-epipe-");
  const mockDsh = writeMockDsh(tmpDir);
  const client = new DshAcpClient({
    dshBin: mockDsh,
    dshArgs: [],
    resolveCwd: (cwd) => cwd || tmpDir,
    resolveTimeoutMs: () => 5_000,
    truncate: (s) => s,
    log: () => {},
  });

  try {
    // Write-callback errors must reject the matching RPC immediately.
    await client.ensureStarted();
    const firstProc = client.proc;
    const originalWrite = firstProc.stdin.write.bind(firstProc.stdin);
    firstProc.stdin.write = (payload, callback) => {
      process.nextTick(() => callback?.(new Error("mock EPIPE")));
      return true;
    };
    await assert.rejects(
      () => client.request("debug/hang", {}, 1_000),
      /mock EPIPE/
    );
    firstProc.stdin.write = originalWrite;
    assert.equal(client.proc, null);

    // Synthetic stdin EPIPE while an RPC is pending.
    await client.ensureStarted();
    const stdinRequest = client.request("debug/hang", {}, 1_000);
    await delay(0);
    assert.doesNotThrow(() =>
      client.proc.stdin.emit("error", new Error("synthetic stdin EPIPE"))
    );
    await assert.rejects(stdinRequest, /stdin stream error|EPIPE/);
    assert.equal(client.proc, null);

    // Synthetic stdout EPIPE while an RPC is pending.
    await client.ensureStarted();
    const stdoutRequest = client.request("debug/hang", {}, 1_000);
    await delay(0);
    assert.doesNotThrow(() =>
      client.proc.stdout.emit("error", new Error("synthetic stdout EPIPE"))
    );
    await assert.rejects(stdoutRequest, /stdout stream error|EPIPE/);
    assert.equal(client.proc, null);

    // Synthetic readline EPIPE must not escape as an uncaught emitter error.
    await client.ensureStarted();
    assert.doesNotThrow(() =>
      client.rl.emit("error", new Error("synthetic readline EPIPE"))
    );
    await delay(50);
    assert.equal(client.proc, null);

    // A late EPIPE after dispose stays attached to a no-op generation.
    await client.ensureStarted();
    const deadStdin = client.proc.stdin;
    client.dispose();
    assert.doesNotThrow(() => deadStdin.write(`${JSON.stringify({ id: "late" })}\n`, () => {}));
    await delay(100);
  } finally {
    client.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DshAcpPool dispose rejects queued waiters immediately and does not revive slots", async () => {
  const tmpDir = makeTempDir("trihelm-v16-dsh-dispose-");
  const mockDsh = writeMockDsh(tmpDir, { promptDelay: 5_000, name: "mock-dsh-slow" });
  const pool = createDshPool(mockDsh, tmpDir, { maxConcurrency: 1 });

  try {
    const first = pool.runPrompt({ prompt: "SLOW_TURN", cwd: tmpDir });
    await delay(60);
    const second = pool.runPrompt({ prompt: "MUST_NEVER_RUN", cwd: tmpDir });
    await delay(60);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);

    const firstRejected = assert.rejects(first, /disposed|exited/i);
    const secondRejected = assert.rejects(second, /disposed/i);
    pool.dispose();

    assert.equal(pool.disposed, true);
    assert.equal(pool.getPoolStats().queuedWaiters, 0);
    assert.equal(pool.getPoolStats().activeWorkers, 0);
    await firstRejected;
    await secondRejected;

    await assert.rejects(
      () => pool.runPrompt({ prompt: "AFTER_DISPOSE", cwd: tmpDir }),
      /disposed/i
    );
    await assert.rejects(() => pool.closeSession("anything"), /disposed/i);

    // Reaping or disposing again must not resurrect cleared slots.
    pool.reapIdleWorkers(Date.now() + 10_000_000);
    pool.dispose();
    assert.equal(pool.slots.size, 0);
    assert.equal(pool.sessionToWorker.size, 0);
    assert.equal(pool.pendingSessions.size, 0);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DshAcpPool serializes concurrent unbound resumes and preserves single-owner handoff", async () => {
  const tmpDir = makeTempDir("trihelm-v16-dsh-affinity-");
  const mockDsh = writeMockDsh(tmpDir, { promptDelay: 200, name: "mock-dsh-affinity" });
  const pool = createDshPool(mockDsh, tmpDir);

  try {
    const sessionId = "shared-unbound-session";
    const first = pool.runPrompt({ prompt: "FIRST_UNBOUND", cwd: tmpDir, sessionId });
    await delay(30);
    const second = pool.runPrompt({ prompt: "SECOND_UNBOUND", cwd: tmpDir, sessionId });
    const [r1, r2] = await Promise.all([first, second]);

    assert.equal(r1.workerId, r2.workerId);
    assert.equal(pool.getPoolStats().activeWorkers, 1);
    assert.equal(pool.getPoolStats().boundSessions, 1);
    assert.match(r1.response, /ECHO:FIRST_UNBOUND/);
    assert.match(r2.response, /ECHO:SECOND_UNBOUND/);
  } finally {
    pool.dispose();
  }

  // Direct acquireSlot hand-off: worker exit clears ownership, release must
  // atomically restore a single owner before the queued caller resumes.
  const handoffPool = createDshPool("dsh-not-spawned", tmpDir, { maxConcurrency: 2 });
  try {
    const sessionId = "single-owner-session";
    const first = await handoffPool.acquireSlot(sessionId);
    assert.equal(handoffPool.pendingSessions.get(sessionId), first.id);

    const secondPromise = handoffPool.acquireSlot(sessionId);
    await delay(0);
    assert.equal(handoffPool.getPoolStats().queuedWaiters, 1);

    handoffPool.handleWorkerExit(first.id);
    // A busy slot keeps its active lease until releaseSlot; dropping it here
    // would let a concurrent acquire bind the same session to a second worker.
    assert.equal(handoffPool.pendingSessions.get(sessionId), first.id);
    assert.equal(handoffPool.sessionToWorker.has(sessionId), false);

    handoffPool.releaseSlot(first);
    const second = await secondPromise;
    assert.equal(second.id, first.id);
    assert.equal(handoffPool.pendingSessions.get(sessionId), first.id);

    const thirdPromise = handoffPool.acquireSlot(sessionId);
    await delay(0);
    assert.equal(handoffPool.getPoolStats().queuedWaiters, 1);
    assert.equal(handoffPool.slots.size, 1, "third caller must not bind a second slot");

    handoffPool.releaseSlot(second);
    const third = await thirdPromise;
    assert.equal(third.id, first.id);
    handoffPool.releaseSlot(third);
  } finally {
    handoffPool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("zcode-protocol.mjs exposes pure helpers and zcode-pool.mjs re-exports them", () => {
  const pureFunctions = [
    "isInvalidSessionError",
    "extractSnapshotMode",
    "extractSnapshotWorkspacePath",
    "resolveZcodeModelOption",
    "canonicalWorkspacePath",
    "assertWorkspaceMatches",
    "errorDetailText",
    "toAssistantError",
    "normalizeUsage",
    "normalizeCompletionReason",
    "pickTextPart",
    "extractMessageArray",
    "messageIdOf",
    "evaluateZcodePermission",
  ];
  for (const name of pureFunctions) {
    assert.equal(typeof zcodeProtocol[name], "function", `${name} must be a pure function`);
    assert.equal(zcodePoolModule[name], zcodeProtocol[name], `${name} must be re-exported`);
  }

  assert.deepEqual(zcodeProtocol.ZCODE_READ_ONLY_ALLOWLIST, [
    "Read",
    "Glob",
    "Grep",
    "TodoRead",
  ]);
  assert.ok(zcodeProtocol.ZCODE_MUTATING_DENYLIST.includes("Bash"));
  assert.equal(
    zcodePoolModule.ZCODE_MUTATING_DENYLIST,
    zcodeProtocol.ZCODE_MUTATING_DENYLIST
  );
  assert.equal(
    zcodePoolModule.ZCODE_READ_ONLY_ALLOWLIST,
    zcodeProtocol.ZCODE_READ_ONLY_ALLOWLIST
  );

  assert.equal(
    zcodeProtocol.extractSnapshotMode({ settings: { mode: { current: "build" } } }),
    "build"
  );
  assert.equal(
    zcodeProtocol.extractSnapshotWorkspacePath({
      session: { workspace: { workspacePath: "/tmp/workspace" } },
    }),
    "/tmp/workspace"
  );
  const invalid = Object.assign(new Error("unknown session 's-1'"), { code: -32004 });
  assert.equal(zcodeProtocol.isInvalidSessionError(invalid), true);
  const transient = Object.assign(new Error("runtime not ready"), {
    code: -32004,
    data: { code: "runtimeNotReady" },
  });
  assert.equal(zcodeProtocol.isInvalidSessionError(transient), false);

  const resolved = zcodeProtocol.resolveZcodeModelOption(
    [{ ref: { providerId: "group", modelId: "glm" }, label: "GLM" }],
    "group",
    "glm",
    null,
    null
  );
  assert.equal(resolved.value, "group/glm");
  assert.equal(resolved.needsSwitch, true);

  const allowed = zcodeProtocol.evaluateZcodePermission(
    { sessionId: "s-1", toolName: "Read", input: {} },
    {
      sessionId: "s-1",
      turnActive: true,
      permissionPolicy: "read_only",
      scopeConfig: null,
      cwd: "/tmp",
    }
  );
  assert.equal(allowed.allow, true);

  const denied = zcodeProtocol.evaluateZcodePermission(
    { sessionId: "s-1", toolName: "Write", input: {} },
    {
      sessionId: "s-1",
      turnActive: true,
      permissionPolicy: "read_only",
      scopeConfig: null,
      cwd: "/tmp",
    }
  );
  assert.equal(denied.allow, false);
  assert.match(denied.reason, /read_only/);
  assert.equal(denied.deniedAction.toolName, "Write");

  assert.equal(typeof zcodePoolModule.ZcodeAppServerClient, "function");
  assert.equal(typeof zcodePoolModule.ZcodeAppServerPool, "function");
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
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
    ZCODE_DEFAULT_MODEL: "",
    ZCODE_DEFAULT_PROVIDER: "",
    JOBS_DIR: path.join(tmpDir, "jobs"),
    METRICS_FILE: path.join(tmpDir, "metrics.json"),
  });

  let badServer = null;
  try {
    const init = await server.call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, "1.7.0");

    const listed = await server.call("tools/list", {});
    assert.equal(listed.result.tools.length, 13);

    const started = Date.now();
    const statusRes = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: {},
    });
    const elapsed = Date.now() - started;
    const status = JSON.parse(statusRes.result.content[0].text);

    assert.equal(status.version, "1.7.0");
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
    assert.equal(failedStatus.version, "1.7.0");
    assert.equal(failedStatus.dsh.acpHandshake.ok, false);
    assert.ok(failedStatus.dsh.acpHandshake.error);
    assert.equal(failedStatus.zcode.appServerHandshake.ok, true);
  } finally {
    if (badServer) await badServer.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v1.6.0 Codex Sol review regressions
// ---------------------------------------------------------------------------

test("WorkerPool keeps a busy session lease through worker exit and never double-owns", async () => {
  const pool = createStubPool(2);
  try {
    const a = await pool.acquireSlot("same");
    assert.equal(a.id, "stub-1");
    assert.equal(pool.pendingSessions.get("same"), a.id);
    assert.equal(a.activeSessionId, "same");

    const queued = pool.acquireSlot("same");
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);

    pool.handleWorkerExit(a.id);
    // The busy lease must survive the exit notification until releaseSlot.
    assert.equal(pool.pendingSessions.get("same"), a.id);
    assert.equal(pool.sessionToWorker.has("same"), false);

    const newer = pool.acquireSlot("same");
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 2);
    assert.equal(pool.slots.size, 1, "a newer caller must not bind a second worker");

    pool.releaseSlot(a);
    const queuedSlot = await queued;
    assert.equal(queuedSlot.id, a.id);
    assert.equal(pool.pendingSessions.get("same"), a.id);
    assert.equal(pool.getPoolStats().busyWorkers, 1);

    pool.releaseSlot(queuedSlot);
    const newerSlot = await newer;
    assert.equal(newerSlot.id, a.id);
    assert.equal(pool.pendingSessions.get("same"), a.id);
    assert.equal(pool.getPoolStats().busyWorkers, 1);
    assert.equal(pool.slots.size, 1);

    pool.releaseSlot(newerSlot);
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    pool.dispose();
  }
});

test("WorkerPool keeps same-session waiters strictly FIFO across owner exit", async () => {
  const pool = createStubPool(2);
  try {
    const order = [];
    const first = await pool.acquireSlot("fifo-session");
    order.push(1);

    const secondPromise = pool.acquireSlot("fifo-session").then((slot) => {
      order.push(2);
      return slot;
    });
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);

    // The owner "exits" while the second caller is queued. A newer acquire
    // must queue behind it instead of grabbing a fresh second worker.
    pool.handleWorkerExit(first.id);
    const thirdPromise = pool.acquireSlot("fifo-session").then((slot) => {
      order.push(3);
      return slot;
    });
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 2);
    assert.equal(pool.slots.size, 1, "the newer caller must not spawn a second worker");

    pool.releaseSlot(first);
    const second = await secondPromise;
    assert.deepEqual(order, [1, 2], "the earlier waiter must execute first");
    assert.equal(second.id, first.id);
    assert.equal(pool.getPoolStats().busyWorkers, 1);

    pool.releaseSlot(second);
    const third = await thirdPromise;
    assert.deepEqual(order, [1, 2, 3]);
    assert.equal(third.id, first.id);
    pool.releaseSlot(third);
  } finally {
    pool.dispose();
  }
});

test("DshAcpClient disposes a stubborn timed-out worker so late STALE chunks never leak", async () => {
  const tmpDir = makeTempDir("trihelm-v16-dsh-stale-");
  const mockDsh = writeStubbornDsh(tmpDir);
  const pool = createDshPool(mockDsh, tmpDir, {
    maxConcurrency: 1,
    cancelGraceMs: 50,
  });
  try {
    await assert.rejects(
      () => pool.runPrompt({ prompt: "FIRST_TIMEOUT", cwd: tmpDir, timeoutMs: 60 }),
      /timed out/i
    );

    const slot = pool.slots.get("dsh-1");
    assert.ok(slot, "the pool slot must still exist after a tainted timeout");
    assert.equal(slot.client.tainted, true);
    assert.equal(slot.client.proc, null);
    assert.equal(pool.sessionToWorker.has("stubborn-session"), false);
    assert.equal(pool.pendingSessions.has("stubborn-session"), false);

    const current = await pool.runPrompt({
      prompt: "CURRENT",
      cwd: tmpDir,
      sessionId: "stubborn-session",
      timeoutMs: 2_000,
    });
    assert.match(current.response, /CURRENT/);
    assert.doesNotMatch(current.response, /STALE/);
    assert.equal(current.response.includes("STALECURRENT"), false);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Immediate dispose after spawning a missing binary never emits an uncaught ENOENT error", async () => {
  const tmpDir = makeTempDir("trihelm-v16-missing-bin-");
  const missing = path.join(tmpDir, "definitely-not-a-real-binary");
  const dshUrl = pathToFileURL(path.resolve(__dirname, "../lib/dsh-pool.mjs")).href;
  const zcodeUrl = pathToFileURL(path.resolve(__dirname, "../lib/zcode-pool.mjs")).href;
  const script = `
import { DshAcpClient } from ${JSON.stringify(dshUrl)};
import { ZcodeAppServerClient } from ${JSON.stringify(zcodeUrl)};

let uncaught = 0;
let unhandled = 0;
process.on("uncaughtException", (err) => {
  uncaught += 1;
  process.stderr.write("UNCAUGHT:" + (err?.message || err) + "\\n");
});
process.on("unhandledRejection", (err) => {
  unhandled += 1;
  process.stderr.write("UNHANDLED:" + (err?.message || err) + "\\n");
});

const missing = ${JSON.stringify(missing)};

async function startThenDispose(client) {
  const started = client.ensureStarted();
  started.catch(() => {});
  client.dispose();
  let rejected = false;
  try {
    await started;
  } catch {
    rejected = true;
  }
  return rejected;
}

const dshRejected = await startThenDispose(new DshAcpClient({
  dshBin: missing,
  dshArgs: [],
  resolveCwd: (cwd) => cwd,
  resolveTimeoutMs: () => 1000,
  truncate: (s) => s,
  log: () => {},
}));

const zcodeRejected = await startThenDispose(new ZcodeAppServerClient({
  zcodeBin: missing,
  resolveCwd: (cwd) => cwd,
  resolveTimeoutMs: () => 1000,
  truncate: (s) => s,
  log: () => {},
  env: {},
}));

await new Promise((resolve) => setTimeout(resolve, 200));
process.stdout.write("RESULT:" + JSON.stringify({ dshRejected, zcodeRejected, uncaught, unhandled }) + "\\n");
process.exitCode = dshRejected && zcodeRejected && uncaught === 0 && unhandled === 0 ? 0 : 1;
`;

  try {
    const result = await runNodeScript(script);
    assert.equal(result.code, 0, `child crashed or counted errors:\n${result.stderr}`);
    const line = result.stdout
      .split("\n")
      .find((entry) => entry.startsWith("RESULT:"));
    assert.ok(line, `missing RESULT line:\n${result.stdout}\n${result.stderr}`);
    const parsed = JSON.parse(line.slice("RESULT:".length));
    assert.equal(parsed.dshRejected, true);
    assert.equal(parsed.zcodeRejected, true);
    assert.equal(parsed.uncaught, 0);
    assert.equal(parsed.unhandled, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WorkerPool.closeSession rejects cleanly when dispose wins the waiter handoff", async () => {
  let closeCalls = 0;
  const pool = new WorkerPool({
    workerPrefix: "close",
    maxConcurrency: 2,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    log: () => {},
    createClient: () => ({
      isRunning: () => true,
      dispose: () => {},
      closeSession: async () => {
        closeCalls += 1;
        return { closed: true };
      },
      runPrompt: async () => ({}),
    }),
  });

  try {
    const slot = await pool.acquireSlot("close-session");
    slot.boundSessions.add("close-session");
    pool.pendingSessions.delete("close-session");
    pool.sessionToWorker.set("close-session", slot.id);

    const closing = pool.closeSession("close-session");
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);

    // Wake the waiter and dispose in the same synchronous turn, before its
    // continuation can touch the backend.
    pool.releaseSlot(slot);
    pool.dispose();

    await assert.rejects(closing, /disposed|aborted/i);
    assert.equal(closeCalls, 0);
  } finally {
    pool.dispose();
  }
});

test("ZcodeAppServerClient resolves bundle-compatible configs and strips incompatible ambient env", async () => {
  const tmpDir = makeTempDir("trihelm-v16-zcode-bundle-");
  try {
    const mockZcode = writeMockZcode(tmpDir, { name: "mock-zcode-bundle" });
    const appRoot = path.join(tmpDir, "ZCode.app");
    const appConfig = path.join(
      appRoot,
      "Contents",
      "Resources",
      "config",
      "provider",
      "zcode-builtin.json"
    );
    fs.mkdirSync(path.dirname(appConfig), { recursive: true });
    fs.writeFileSync(appConfig, "{}\n", "utf8");

    // Unrelated binary: an inherited ZCode.app config must be deleted.
    const unrelated = new zcodePoolModule.ZcodeAppServerClient({
      zcodeBin: mockZcode,
      resolveCwd: (cwd) => cwd || tmpDir,
      resolveTimeoutMs: () => 5_000,
      truncate: (s) => s,
      log: () => {},
      env: { ...process.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: appConfig },
    });
    try {
      const caps = await unrelated.ensureStarted();
      assert.equal(caps.builtinConfigEnv, null);
      assert.equal(unrelated.zcodeBuiltinConfig, null);
    } finally {
      unrelated.dispose();
    }

    // Compatible explicit override: a bundle binary inside the same app root
    // keeps the explicit config (and forwards it to the child process).
    const bundleBin = path.join(appRoot, "Contents", "Resources", "glm", "zcode.mjs");
    fs.mkdirSync(path.dirname(bundleBin), { recursive: true });
    fs.copyFileSync(mockZcode, bundleBin);
    fs.chmodSync(bundleBin, 0o755);

    const compatible = new zcodePoolModule.ZcodeAppServerClient({
      zcodeBin: bundleBin,
      zcodeBuiltinConfig: appConfig,
      resolveCwd: (cwd) => cwd || tmpDir,
      resolveTimeoutMs: () => 5_000,
      truncate: (s) => s,
      log: () => {},
      env: {
        ...process.env,
        // A different ambient bundle config must lose to the compatible
        // explicit override for this binary.
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(
          tmpDir,
          "Other.app",
          "Contents",
          "Resources",
          "config",
          "provider",
          "zcode-builtin.json"
        ),
      },
    });
    try {
      const caps = await compatible.ensureStarted();
      assert.equal(caps.builtinConfigEnv, appConfig);
      assert.equal(compatible.zcodeBuiltinConfig, appConfig);
    } finally {
      compatible.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("normalizeConcurrency clamps defaults and rejects non-primitive types cleanly", () => {
  // Defaults are clamped through [min, max] exactly like explicit values.
  assert.equal(normalizeConcurrency(undefined, { min: 4, max: 6 }), 4);
  assert.equal(normalizeConcurrency(null, { min: 4, max: 6 }), 4);
  assert.equal(normalizeConcurrency("", { min: 4, max: 6 }), 4);
  assert.equal(
    normalizeConcurrency(undefined, { min: 4, max: 6, strict: true }),
    4
  );
  assert.equal(
    normalizeConcurrency(undefined, { defaultValue: 2, min: 4, max: 6 }),
    4
  );

  // Non-primitive runtime inputs fall back safely instead of throwing an
  // incidental TypeError from Number(Symbol()) or JSON.stringify(2n).
  assert.equal(normalizeConcurrency(Symbol("x")), 3);
  assert.equal(normalizeConcurrency(2n), 3);
  assert.equal(normalizeConcurrency({}), 3);
  assert.equal(
    normalizeConcurrency(Symbol("x"), { defaultValue: 5, min: 4, max: 6 }),
    5
  );

  // Strict installer mode must raise the documented validation Error.
  for (const value of [2n, Symbol("x"), {}]) {
    assert.throws(
      () => normalizeConcurrency(value, { strict: true }),
      (err) => {
        assert.equal(err.name, "Error");
        assert.match(err.message, /must be an integer from 1 to 6/);
        return true;
      }
    );
  }
});

test("orchestrate-review skill uses configured concurrency for the busy-pool threshold", () => {
  const skillPath = path.resolve(
    __dirname,
    "../../skills/orchestrate-review/SKILL.md"
  );
  const skill = fs.readFileSync(skillPath, "utf8");
  assert.match(skill, /busyWorkers >= maxConcurrency/);
  assert.doesNotMatch(skill, /3 个 worker 全在忙/);
});

// ---------------------------------------------------------------------------
// v1.6.0 Codex Sol Pass-2 regressions
// ---------------------------------------------------------------------------

test("WorkerPool keeps an independent active lease through bindSession, invalidateSession, and worker exit", async () => {
  let alive = true;
  let finishTurn;
  const turnGate = new Promise((resolve) => {
    finishTurn = resolve;
  });
  let markBound;
  const bound = new Promise((resolve) => {
    markBound = resolve;
  });
  let invalidateHook = null;

  const pool = new WorkerPool({
    workerPrefix: "lease",
    maxConcurrency: 2,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    log: () => {},
    createClient: () => ({
      isRunning: () => alive,
      dispose: () => {},
      closeSession: async () => ({ closed: true }),
      runPrompt: async (_args, hooks) => {
        invalidateHook = hooks.onSessionInvalidated;
        // The turn started WITHOUT a requested sessionId; the backend reports
        // the real session id mid-turn.
        hooks.onSessionBound("leased-midturn");
        markBound();
        await turnGate;
        return { sessionId: "leased-midturn" };
      },
    }),
  });

  try {
    const firstTurn = pool.runPrompt({ prompt: "FIRST" });
    await bound;

    const slot = pool.slots.get("lease-1");
    assert.ok(slot, "the first turn must own a slot");
    assert.equal(slot.busy, true);
    assert.equal(slot.activeSessionId, "leased-midturn");
    assert.equal(pool.activeLeases.get("leased-midturn"), "lease-1");
    assert.equal(slot.activeSessionIds.has("leased-midturn"), true);

    // Backend invalidation during the active turn clears the binding only.
    invalidateHook("leased-midturn");
    assert.equal(slot.boundSessions.has("leased-midturn"), false);
    assert.equal(pool.sessionToWorker.has("leased-midturn"), false);
    assert.equal(
      pool.activeLeases.get("leased-midturn"),
      "lease-1",
      "the independent lease must survive backend invalidation"
    );

    // A worker exit during the active turn must also preserve the lease.
    alive = false;
    pool.handleWorkerExit("lease-1");
    assert.equal(pool.sessionToWorker.has("leased-midturn"), false);
    assert.equal(
      pool.activeLeases.get("leased-midturn"),
      "lease-1",
      "the independent lease must survive a worker exit until releaseSlot"
    );

    const secondPromise = pool.acquireSlot("leased-midturn");
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);
    assert.equal(
      pool.slots.size,
      1,
      "a concurrent acquire must never lease a second slot for a held session"
    );

    finishTurn();
    await firstTurn;
    const second = await secondPromise;
    assert.equal(second.id, "lease-1");
    assert.equal(pool.activeLeases.get("leased-midturn"), "lease-1");

    pool.releaseSlot(second);
    assert.equal(pool.activeLeases.has("leased-midturn"), false);
  } finally {
    finishTurn?.();
    pool.dispose();
  }
});

test("WorkerPool hands a dead worker's queued same-session turn an unconfirmed session", async () => {
  let alive = true;
  let finishFirst;
  const firstGate = new Promise((resolve) => {
    finishFirst = resolve;
  });
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const confirmations = [];

  const pool = new WorkerPool({
    workerPrefix: "confirm",
    maxConcurrency: 2,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    log: () => {},
    createClient: () => ({
      isRunning: () => alive,
      dispose: () => {},
      closeSession: async () => ({ closed: true }),
      runPrompt: async (args, hooks) => {
        confirmations.push({
          prompt: args.prompt,
          sessionConfirmed: hooks.sessionConfirmed,
        });
        if (args.prompt === "FIRST") {
          hooks.onSessionBound("dead-worker-session");
          markStarted();
          await firstGate;
        }
        return { sessionId: "dead-worker-session" };
      },
    }),
  });

  try {
    const first = pool.runPrompt({ prompt: "FIRST" });
    await started;

    const slot = pool.slots.get("confirm-1");
    assert.ok(slot);
    assert.equal(slot.boundSessions.has("dead-worker-session"), true);
    assert.equal(pool.activeLeases.get("dead-worker-session"), "confirm-1");

    const second = pool.runPrompt({
      prompt: "SECOND",
      sessionId: "dead-worker-session",
    });
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);

    // worker-1 dies during turn 1, then the queued waiter takes worker-1 for
    // turn 2. Stale bindings must be purged BEFORE the handoff.
    alive = false;
    pool.handleWorkerExit("confirm-1");
    finishFirst();
    await first;

    await second;
    assert.equal(confirmations.length, 2);
    assert.equal(confirmations[1].prompt, "SECOND");
    assert.equal(
      confirmations[1].sessionConfirmed,
      false,
      "a turn handed a dead worker must never claim a confirmed session"
    );
  } finally {
    finishFirst?.();
    pool.dispose();
  }
});

test("DshAcpClient denies session/request_permission during the cancel grace period", async () => {
  const tmpDir = makeTempDir("trihelm-v16-dsh-permission-grace-");
  const resultFile = path.join(tmpDir, "permission-result.json");
  const mockDsh = writePermissionGraceDsh(tmpDir, resultFile);
  const pool = createDshPool(mockDsh, tmpDir, {
    maxConcurrency: 1,
    cancelGraceMs: 500,
    killGraceMs: 500,
  });

  try {
    await assert.rejects(
      () =>
        pool.runPrompt({
          prompt: "REQUEST_EDIT",
          cwd: tmpDir,
          timeoutMs: 60,
          permissionPolicy: "allow_all",
        }),
      /timed out/i
    );

    let parsed = null;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(resultFile)) {
        parsed = JSON.parse(fs.readFileSync(resultFile, "utf8"));
        break;
      }
      await delay(20);
    }

    assert.ok(parsed, "the client must answer the late permission request");
    assert.equal(parsed.outcome.outcome, "selected");
    assert.equal(
      parsed.outcome.optionId,
      "deny-1",
      "allow_all must be revoked once the turn is aborted"
    );
    assert.notEqual(
      parsed.outcome.optionId,
      "allow-1",
      "a cancelled/timed-out turn must never auto-approve an edit"
    );
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DshAcpClient SIGKILLs a child that ignores SIGTERM after killGraceMs", async () => {
  const tmpDir = makeTempDir("trihelm-v16-dsh-sigkill-");
  const mockDsh = writeSigtermTrappingDsh(tmpDir);
  const client = new DshAcpClient({
    dshBin: mockDsh,
    dshArgs: [],
    resolveCwd: (cwd) => cwd || tmpDir,
    resolveTimeoutMs: () => 5_000,
    truncate: (s) => s,
    log: () => {},
    killGraceMs: 120,
  });

  let proc = null;
  let failsafe = null;
  try {
    await client.ensureStarted();
    proc = client.proc;
    assert.ok(proc, "the child process must be running before dispose");

    const startedAt = Date.now();
    client.dispose();
    assert.equal(client.proc, null);

    // Attach after dispose, which intentionally detaches its own process-level
    // listeners. The child ignores SIGTERM, so no exit can be missed here.
    const exited = new Promise((resolve) => {
      proc.once("exit", (code, signal) => resolve({ code, signal }));
    });
    failsafe = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, 3_000);
    if (typeof failsafe.unref === "function") failsafe.unref();

    const outcome = await exited;
    clearTimeout(failsafe);
    failsafe = null;

    assert.equal(
      outcome.signal,
      "SIGKILL",
      `expected SIGKILL escalation, received code=${outcome.code} signal=${outcome.signal}`
    );
    assert.equal(outcome.code, null);
    assert.ok(
      Date.now() - startedAt >= 80,
      "SIGKILL must wait for the configured grace window instead of firing immediately"
    );
    assert.equal(proc.stdin.destroyed, true);
    assert.equal(proc.stdout.destroyed, true);
    assert.equal(proc.stderr.destroyed, true);
  } finally {
    if (failsafe) clearTimeout(failsafe);
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    client.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
