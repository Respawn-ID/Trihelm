import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DshAcpClient, DshAcpPool } from "../lib/dsh-pool.mjs";
import * as zcodePoolModule from "../lib/zcode-pool.mjs";
import * as zcodeProtocol from "../lib/zcode-protocol.mjs";
import { normalizeConcurrency } from "../lib/worker-pool.mjs";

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
    assert.equal(handoffPool.pendingSessions.has(sessionId), false);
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
    assert.equal(init.result.serverInfo.version, "1.6.0");

    const listed = await server.call("tools/list", {});
    assert.equal(listed.result.tools.length, 13);

    const started = Date.now();
    const statusRes = await server.call("tools/call", {
      name: "orchestrator_status",
      arguments: {},
    });
    const elapsed = Date.now() - started;
    const status = JSON.parse(statusRes.result.content[0].text);

    assert.equal(status.version, "1.6.0");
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
    assert.equal(failedStatus.version, "1.6.0");
    assert.equal(failedStatus.dsh.acpHandshake.ok, false);
    assert.ok(failedStatus.dsh.acpHandshake.error);
    assert.equal(failedStatus.zcode.appServerHandshake.ok, true);
  } finally {
    if (badServer) await badServer.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
