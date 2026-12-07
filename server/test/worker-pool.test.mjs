// DSH ACP pool and generic worker-pool lifecycle: concurrency, leases, FIFO
// handoff, cancellation, EPIPE, and process teardown.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { DshAcpClient, DshAcpPool, isReadOnlyToolCall } from "../lib/dsh-pool.mjs";
import { normalizeConcurrency, WorkerPool } from "../lib/worker-pool.mjs";
import { resolveScopeConfig } from "../lib/scope.mjs";

import {
  TEST_DIR,
  createDshPool,
  createStubPool,
  delay,
  makeTempDir,
  runNodeScript,
  writeMockDsh,
  writePermissionGraceDsh,
  writeSettledPermissionDsh,
  writeSigtermTrappingDsh,
  writeStubbornDsh,
} from "./helpers.mjs";

const createDshPoolForTest = createDshPool;

/**
 * Mock DSH that fires several `session/request_permission` calls during a
 * single prompt and reports every decision the client sent back. Used to
 * prove session binding, unknown-target mutation denial, and sensitive read
 * protection in `handleIncomingRequest`.
 */
function writeScopePermissionDsh(tmpDir, resultFile, { name = "scope-permission-dsh" } = {}) {
  const file = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const RESULT_FILE = ${JSON.stringify(resultFile)};
const sessionId = "scope-permission-session";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const decisions = {};
let promptId = null;
const pending = [
  ["mismatchedSession", 9201, { sessionId: "some-other-session", toolCall: { kind: "edit", title: "edit src/ok.js", rawInput: { file_path: "src/ok.js" } } }],
  ["missingSessionId", 9208, { toolCall: { kind: "edit", title: "edit src/app.js", rawInput: { file_path: "src/app.js" } } }],
  ["blankSessionId", 9209, { sessionId: "   ", toolCall: { kind: "read", title: "read src/app.js", rawInput: { file_path: "src/app.js" } } }],
  ["arraySessionId", 9210, { sessionId: [sessionId], toolCall: { kind: "read", title: "read src/app.js", rawInput: { file_path: "src/app.js" } } }],
  ["noTargetEdit", 9202, { sessionId, toolCall: { kind: "edit", title: "edit_file", rawInput: {} } }],
  ["bashNoTarget", 9203, { sessionId, toolCall: { kind: "execute", title: "bash", rawInput: { command: "npm test" } } }],
  ["envRead", 9204, { sessionId, toolCall: { kind: "read", title: "read .env", rawInput: { file_path: ".env" } } }],
  ["envEdit", 9211, { sessionId, toolCall: { kind: "edit", title: "edit .env", rawInput: { file_path: ".env" } } }],
  ["srcRead", 9205, { sessionId, toolCall: { kind: "read", title: "read src/app.js", rawInput: { file_path: "src/app.js" } } }],
  ["srcEdit", 9206, { sessionId, toolCall: { kind: "edit", title: "edit src/app.js", rawInput: { file_path: "src/app.js" } } }],
  ["secretEdit", 9207, { sessionId, toolCall: { kind: "edit", title: "edit secret/x.js", rawInput: { file_path: "secret/x.js" } } }],
];
let idx = 0;
function nextPermission() {
  if (idx >= pending.length) {
    if (promptId !== null) {
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      promptId = null;
    }
    return;
  }
  const [key, permId, params] = pending[idx++];
  decisions[key] = null;
  send({
    jsonrpc: "2.0",
    id: permId,
    method: "session/request_permission",
    params: {
      ...params,
      options: [
        { optionId: "allow-1", kind: "allow_once" },
        { optionId: "deny-1", kind: "reject_once" },
      ],
    },
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "scope-permission-dsh" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    nextPermission();
    return;
  }
  if (msg.id !== undefined && msg.method === undefined) {
    const entry = pending.find(([, id]) => id === msg.id);
    if (entry) {
      decisions[entry[0]] = msg.result || null;
      fs.writeFileSync(RESULT_FILE, JSON.stringify(decisions));
      nextPermission();
      return;
    }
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

test("dsh-pool.mjs runs concurrent workers in parallel, preserves session affinity, and blocks forbidden paths", async () => {
  const tmpDir = makeTempDir("orch-mock-acp-");
  const mockAcpScript = path.join(tmpDir, "mock-acp.mjs");

  fs.writeFileSync(
    mockAcpScript,
    `import fs from "node:fs";
import readline from "node:readline";
const pid = process.pid;
const BARRIER_DIR = ${JSON.stringify(tmpDir)};
let seq = 1;
let barrierCount = 0;
let barrierOverlap = false;
let barrierWaiters = [];
function releaseBarrier() {
  const waiters = barrierWaiters;
  barrierWaiters = [];
  for (const waiter of waiters) waiter();
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pendingPerm = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pendingPerm.get(msg.id);
    if (fn) { pendingPerm.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-dsh", pid } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + pid + "-" + (seq++), configOptions: [] } });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
  } else if (msg.method === "session/prompt") {
    const text = msg.params.prompt[0].text;
    const sessionId = msg.params.sessionId;
    if (text.includes("TRY_FORBIDDEN_WRITE")) {
      const permId = 9000 + seq++;
      pendingPerm.set(permId, (permResult) => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + JSON.stringify(permResult) } } }
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      });
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { kind: "edit", title: "edit .env.local", rawInput: { file_path: ".env.local" } },
          options: [{ optionId: "allow-1", kind: "allow_once" }, { optionId: "deny-1", kind: "reject_once" }]
        }
      });
      return;
    }
    let responded = false;
    const respond = () => {
      if (responded) return;
      responded = true;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "pid=" + pid + " echo=" + text + " overlap=" + barrierOverlap }
          }
        }
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    };
    if (text === "job-A" || text === "job-B") {
      // Cross-process rendezvous: each worker writes its own marker. Only a
      // truly concurrent dispatch lets both markers coexist before the 2s
      // safety deadline, so serialized execution fails the overlap assertion
      // instead of hanging the suite.
      fs.writeFileSync(BARRIER_DIR + "/barrier-" + text, "x");
      const bothArrived = () =>
        fs.existsSync(BARRIER_DIR + "/barrier-job-A") &&
        fs.existsSync(BARRIER_DIR + "/barrier-job-B");
      const deadline = Date.now() + 2000;
      const waitForPeer = () => {
        if (bothArrived()) {
          barrierOverlap = true;
          respond();
          return;
        }
        if (Date.now() > deadline) {
          respond();
          return;
        }
        setTimeout(waitForPeer, 10);
      };
      waitForPeer();
      return;
    }
    respond();
  }
});
`,
    "utf8"
  );

  const pool = new DshAcpPool({
    dshBin: process.execPath,
    dshArgs: [mockAcpScript],
    maxConcurrency: 2,
    resolveCwd: (c) => c || tmpDir,
    resolveTimeoutMs: () => 10_000,
    truncate: (s) => s,
  });

  try {
    // 1. Two concurrent calls should run in parallel on two separate workers
    const t0 = Date.now();
    const [r1, r2] = await Promise.all([
      pool.runPrompt({ prompt: "job-A", cwd: tmpDir }),
      pool.runPrompt({ prompt: "job-B", cwd: tmpDir }),
    ]);
    const elapsed = Date.now() - t0;
    assert.notEqual(r1.workerId, r2.workerId);
    // Both prompts must have been in flight before either replied; the mock
    // only sets overlap=true when the second prompt arrives while the first is
    // still pending. This is a strict concurrency assertion, not a timing flake.
    assert.match(r1.response, /overlap=true/, "first concurrent turn was not overlapping");
    assert.match(r2.response, /overlap=true/, "second concurrent turn was not overlapping");
    assert.ok(elapsed < 1500, `Expected parallel execution (<1500ms), took ${elapsed}ms`);

    // 2. Follow-up turn with sessionId routes back to the owning worker
    const follow = await pool.runPrompt({ prompt: "followup", cwd: tmpDir, sessionId: r1.sessionId });
    assert.equal(follow.workerId, r1.workerId);
    assert.equal(follow.sessionId, r1.sessionId);

    // 3. Even under allow_all, scopeConfig blocks forbidden .env.local edit
    const scopeConfig = resolveScopeConfig({ allowedPaths: ["src/"] });
    const blocked = await pool.runPrompt(
      { prompt: "TRY_FORBIDDEN_WRITE", cwd: tmpDir, permissionPolicy: "allow_all" },
      { scopeConfig }
    );
    assert.equal(blocked.deniedActions.length, 1);
    assert.match(blocked.deniedActions[0].reason, /Blocked by scope policy/);
    assert.match(blocked.response, /deny-1/);

    // 4. Close session unbinds from pool stats
    const closed = await pool.closeSession(r1.sessionId);
    assert.equal(closed.closed, true);
    assert.equal(pool.getPoolStats().activeWorkers, 2);

    // Sanity check helper
    assert.equal(isReadOnlyToolCall({ kind: "read", title: "view_file" }), true);
    assert.equal(isReadOnlyToolCall({ kind: "edit", title: "edit_file" }), false);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DshAcpPool binds sessionId before prompt failure, returns resumable sessionId, and reaps stale bound workers", async () => {
  const tmpDir = makeTempDir("trihelm-v141-pool-");
  const mockDsh = path.join(tmpDir, "mock-dsh.mjs");
  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import readline from "node:readline";
let seq = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-dsh" } } }) + "\\n");
  } else if (msg.method === "session/new") {
    seq += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + seq, configOptions: [] } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text.includes("FAIL_TURN")) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "simulated prompt failure" } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RESUMED:" + msg.params.sessionId } } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    "utf8"
  );
  fs.chmodSync(mockDsh, 0o755);

  const pool = new DshAcpPool({
    dshBin: mockDsh,
    dshArgs: [],
    maxConcurrency: 2,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    resolveCwd: (c) => c || tmpDir,
    resolveTimeoutMs: () => 10_000,
    truncate: (s) => s,
  });

  try {
    let capturedSessionId = null;
    await assert.rejects(
      async () => {
        await pool.runPrompt({ prompt: "FAIL_TURN", cwd: tmpDir });
      },
      (err) => {
        assert.match(err.message, /simulated prompt failure/);
        assert.equal(err.sessionId, "sess-1");
        assert.equal(err.workerId, "dsh-1");
        capturedSessionId = err.sessionId;
        return true;
      }
    );

    assert.equal(pool.getPoolStats().boundSessions, 1, "session should remain bound after prompt error");

    // Resume on the same sessionId and verify it routes to the same live worker
    const resumed = await pool.runPrompt({
      prompt: "CONTINUE",
      cwd: tmpDir,
      sessionId: capturedSessionId,
    });
    assert.equal(resumed.workerId, "dsh-1");
    assert.equal(resumed.response, "RESUMED:sess-1");

    // Simulate long idle past boundSessionIdleTimeoutMs -> stale bound session should be reaped
    const futureNow = Date.now() + 25_000;
    pool.reapIdleWorkers(futureNow);
    assert.equal(pool.getPoolStats().boundSessions, 0, "stale bound session should be cleared after idle TTL");
    assert.equal(pool.getPoolStats().runningWorkers, 0, "stale worker process should be disposed");

    // Regression: unconfirmed expired sessionId rejected by worker must NOT be bound or reported resumable
    const slot = pool.slots.values().next().value || pool.createSlot();
    await slot.client.ensureStarted();
    const origReq = slot.client.request.bind(slot.client);
    slot.client.request = async (method, params, timeoutMs, signal) => {
      if (method === "session/prompt" && params?.sessionId === "expired-999") {
        throw new Error("dsh ACP error (-32001): unknown session 'expired-999'");
      }
      return origReq(method, params, timeoutMs, signal);
    };
    await assert.rejects(
      async () => {
        await pool.runPrompt({ prompt: "CONTINUE", cwd: tmpDir, sessionId: "expired-999" });
      },
      (err) => {
        assert.match(err.message, /unknown session/i);
        assert.equal(err.sessionId, undefined, "expired unknown session must not be advertised as resumable");
        return true;
      }
    );
    assert.equal(pool.getPoolStats().boundSessions, 0, "expired session must not stay bound");
    slot.client.request = origReq;

    // Regression: dispose() must immediately reject and clear pending RPCs
    const pendingRpc = slot.client.request("session/close", { sessionId: "s-hang" }, 5000);
    assert.equal(slot.client.pending.size, 1);
    slot.client.dispose();
    assert.equal(slot.client.pending.size, 0, "dispose() must clear pending RPCs immediately");
    await assert.rejects(pendingRpc, /disposed/i);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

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
  const dshUrl = pathToFileURL(path.resolve(TEST_DIR, "../lib/dsh-pool.mjs")).href;
  const zcodeUrl = pathToFileURL(path.resolve(TEST_DIR, "../lib/zcode-pool.mjs")).href;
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
    TEST_DIR,
    "../../skills/orchestrate-review/SKILL.md"
  );
  const skill = fs.readFileSync(skillPath, "utf8");
  assert.match(skill, /busyWorkers >= maxConcurrency/);
  assert.doesNotMatch(skill, /3 个 worker 全在忙/);
});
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

test("DSH backend-reported cancelled stopReason surfaces a typed AbortError", async () => {
  const tmp = makeTempDir("trihelm-v17-dsh-cancel-");
  try {
    const mockDsh = writeMockDsh(tmp, { cancelMarker: "BACKEND_CANCEL" });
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

test("WorkerPool.runPrompt reports queueWaitMs and fails fast when deadlineAt expires while queued", async () => {
  let backendCalls = 0;
  let finishFirst;
  const firstGate = new Promise((resolve) => {
    finishFirst = resolve;
  });
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => {
    markFirstStarted = resolve;
  });
  const pool = new WorkerPool({
    workerPrefix: "admission",
    maxConcurrency: 1,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    log: () => {},
    createClient: () => ({
      isRunning: () => true,
      dispose: () => {},
      closeSession: async () => ({ closed: true }),
      runPrompt: async (args, hooks) => {
        backendCalls += 1;
        if (args.prompt === "OCCUPY") {
          markFirstStarted();
          await firstGate;
        }
        return { backend: "stub", sessionId: `s-${args.prompt}`, queueWaitSeen: hooks.queueWaitMs };
      },
    }),
  });

  try {
    // A turn that gets a slot immediately reports a zero queue wait and
    // forwards the measured value into the backend hooks.
    const immediate = await pool.runPrompt({ prompt: "IMMEDIATE" });
    assert.equal(Number.isFinite(immediate.queueWaitMs), true);
    assert.ok(immediate.queueWaitMs >= 0 && immediate.queueWaitMs < 1_000);
    assert.equal(Number.isFinite(immediate.queueWaitSeen), true);

    // Occupy the only slot, then queue a second turn behind it with an
    // already-expired admission deadline. The waiter must leave the queue and
    // reject on its own timer, BEFORE the occupying turn releases the slot.
    const occupant = pool.runPrompt({ prompt: "OCCUPY" });
    await firstStarted;
    const deadlineAt = Date.now() + 40;
    const queued = pool.runPrompt(
      { prompt: "NEVER_DISPATCH" },
      { deadlineAt }
    );
    assert.equal(pool.getPoolStats().queuedWaiters, 1);
    let occupantFinished = false;
    occupant.then(() => {
      occupantFinished = true;
    });
    await assert.rejects(
      () => queued,
      (err) => {
        assert.match(err.message, /timed out while queued/);
        assert.equal(err.timedOut, true);
        assert.ok(Number.isFinite(err.queueWaitMs) && err.queueWaitMs >= 0);
        return true;
      }
    );
    assert.equal(occupantFinished, false, "queued waiter must not wait for the occupying turn");
    assert.equal(pool.getPoolStats().queuedWaiters, 0, "expired waiter must leave the queue at once");
    finishFirst();
    await occupant;

    assert.equal(backendCalls, 2, "the expired queued turn must never invoke the backend");
    assert.equal(pool.getPoolStats().busyWorkers, 0, "the slot must be released after the timeout");
    assert.equal(pool.getPoolStats().queuedWaiters, 0);

    // A non-expired deadline lets the turn run and still reports the wait.
    const later = await pool.runPrompt(
      { prompt: "WITHIN_DEADLINE" },
      { deadlineAt: Date.now() + 10_000 }
    );
    assert.ok(later.queueWaitMs >= 0 && later.queueWaitMs < 1_000);
    assert.equal(backendCalls, 3);
  } finally {
    finishFirst?.();
    pool.dispose();
  }
});

test("WorkerPool.acquireSlot enforces deadlineAt while queued without an abort signal", async () => {
  let backendCalls = 0;
  let releaseOccupant;
  const occupantGate = new Promise((resolve) => {
    releaseOccupant = resolve;
  });
  let markOccupantStarted;
  const occupantStarted = new Promise((resolve) => {
    markOccupantStarted = resolve;
  });
  const pool = new WorkerPool({
    workerPrefix: "queue-deadline",
    maxConcurrency: 1,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    log: () => {},
    createClient: () => ({
      isRunning: () => true,
      dispose: () => {},
      closeSession: async () => ({ closed: true }),
      runPrompt: async (args) => {
        backendCalls += 1;
        if (args.prompt === "HOLD_SLOT") {
          markOccupantStarted();
          await occupantGate;
        }
        return { backend: "stub", sessionId: `s-${args.prompt}` };
      },
    }),
  });

  try {
    const occupant = pool.runPrompt({ prompt: "HOLD_SLOT" });
    await occupantStarted;

    // No abort signal at all: only the admission deadline may unblock this
    // waiter, and it must do so well before the occupying turn finishes.
    const queuedStartedAt = Date.now();
    const queued = pool.runPrompt(
      { prompt: "QUEUED_DEADLINE" },
      { deadlineAt: Date.now() + 200 }
    );
    await delay(20);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);
    assert.equal(pool.getPoolStats().busyWorkers, 1);

    await assert.rejects(
      () => queued,
      (err) => {
        assert.match(err.message, /timed out while queued/);
        assert.equal(err.timedOut, true);
        assert.ok(
          Number.isFinite(err.queueWaitMs) && err.queueWaitMs >= 150 && err.queueWaitMs < 1_500,
          `queueWaitMs should reflect the real queue time, got ${err.queueWaitMs}`
        );
        return true;
      }
    );
    const queuedElapsed = Date.now() - queuedStartedAt;
    assert.ok(queuedElapsed < 1_500, `deadline must expire promptly, took ${queuedElapsed}ms`);
    assert.equal(pool.getPoolStats().queuedWaiters, 0, "expired waiter must be removed immediately");
    assert.equal(pool.getPoolStats().busyWorkers, 1, "the occupying turn must still be running");
    assert.equal(backendCalls, 1, "the queued turn must never reach the backend");

    // The occupant is untouched and finishes normally once released.
    releaseOccupant();
    await occupant;
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    releaseOccupant?.();
    pool.dispose();
  }
});

test("DSH session/request_permission binds sessionId, denies unknown-target mutations, and protects sensitive reads", async () => {
  const tmp = makeTempDir("trihelm-p0-dsh-scope-permission-");
  const resultFile = path.join(tmp, "scope-permission-result.json");
  try {
    const mockDsh = writeScopePermissionDsh(tmp, resultFile);
    const pool = createDshPoolForTest(mockDsh, tmp, { maxConcurrency: 1 });
    try {
      const scopeConfig = resolveScopeConfig({
        allowedPaths: ["src/"],
        forbiddenPaths: ["secret/"],
      });
      const result = await pool.runPrompt(
        {
          prompt: "SCOPE_PERMISSIONS",
          cwd: tmp,
          timeoutMs: 5_000,
          permissionPolicy: "allow_all",
        },
        { scopeConfig }
      );
      assert.equal(result.stopReason, "end_turn");

      let decisions = null;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(resultFile)) {
          decisions = JSON.parse(fs.readFileSync(resultFile, "utf8"));
          if (Object.keys(decisions).length >= 11) break;
        }
        await delay(20);
      }
      assert.ok(decisions, "the client must answer every permission request");
      assert.equal(Object.keys(decisions).length, 11);

      // 1. A permission request for a different session is denied outright, and
      //    so is one with a missing or blank sessionId: the binding must be
      //    exact, never "unscoped" when the field is absent (ACP spec parity).
      //    Array/object values are never string-coerced into a match.
      assert.equal(decisions.mismatchedSession.outcome.outcome, "selected");
      assert.equal(decisions.mismatchedSession.outcome.optionId, "deny-1");
      assert.equal(decisions.missingSessionId.outcome.optionId, "deny-1");
      assert.equal(decisions.blankSessionId.outcome.optionId, "deny-1");
      assert.equal(decisions.arraySessionId.outcome.optionId, "deny-1");

      // 2. Recognized mutating tools with no extractable target path are
      //    denied under explicit scope, regardless of kind or title spelling.
      assert.equal(decisions.noTargetEdit.outcome.optionId, "deny-1");

      // 3. A plain shell command exposes no verifiable file target either and
      //    is denied under explicit scope, matching ZCode (Bash is in its
      //    mutating set). Unscoped turns never enter this branch.
      assert.equal(decisions.bashNoTarget.outcome.optionId, "deny-1");

      // 4. Read-only calls are checked against sensitive/out-of-scope paths.
      assert.equal(decisions.envRead.outcome.optionId, "deny-1");
      assert.equal(decisions.srcRead.outcome.optionId, "allow-1");

      // 5. Extractable mutating targets are still checked path-by-path.
      assert.equal(decisions.srcEdit.outcome.optionId, "allow-1");
      assert.equal(decisions.secretEdit.outcome.optionId, "deny-1");

      const deniedTitles = result.deniedActions.map((entry) => entry.title);
      assert.ok(
        result.deniedActions.some((entry) =>
          /sessionId does not match the active DSH turn/.test(entry.reason)
        ),
        "mismatched sessionId denial must be recorded"
      );
      assert.ok(
        result.deniedActions.filter((entry) => /no_target_paths/.test(entry.reason)).length >= 1,
        "unknown-target mutation denial must be recorded"
      );
      assert.ok(deniedTitles.includes("read .env"), "sensitive read denial must be recorded");
      assert.equal(
        result.deniedActions.filter((entry) => /sessionId does not match/.test(entry.reason)).length,
        4,
        "mismatched, missing, blank, and non-string sessionId denials must be recorded"
      );
      assert.equal(result.deniedActions.length, 9);
    } finally {
      pool.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DSH read_only turns deny sensitive .env reads under the default scope protection", async () => {
  const tmp = makeTempDir("trihelm-p0-dsh-readonly-env-");
  const resultFile = path.join(tmp, "readonly-env-result.json");
  try {
    const mockDsh = writeScopePermissionDsh(tmp, resultFile);
    const pool = createDshPoolForTest(mockDsh, tmp, { maxConcurrency: 1 });
    try {
      // No explicit allowedPaths: the default sensitive-file forbiddenPaths
      // must still apply to read-only permission requests.
      const scopeConfig = resolveScopeConfig({});
      assert.equal(scopeConfig.hasExplicitScope, false);
      assert.equal(scopeConfig.enforced, true);
      const result = await pool.runPrompt(
        { prompt: "READONLY_SCOPE", cwd: tmp, timeoutMs: 5_000 },
        { scopeConfig }
      );
      assert.equal(result.stopReason, "end_turn");

      let decisions = null;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(resultFile)) {
          decisions = JSON.parse(fs.readFileSync(resultFile, "utf8"));
          if (Object.keys(decisions).length >= 11) break;
        }
        await delay(20);
      }
      assert.ok(decisions);
      assert.equal(decisions.envRead.outcome.optionId, "deny-1");
      assert.equal(decisions.envEdit.outcome.optionId, "deny-1");
      assert.equal(decisions.srcRead.outcome.optionId, "allow-1");
      // read_only policy denies every mutating request before scope checks.
      assert.equal(decisions.noTargetEdit.outcome.optionId, "deny-1");
      assert.equal(decisions.srcEdit.outcome.optionId, "deny-1");
      // Session binding is checked before the permission policy: a missing or
      // blank sessionId is denied even for an otherwise-allowed read.
      assert.equal(decisions.missingSessionId.outcome.optionId, "deny-1");
      assert.equal(decisions.blankSessionId.outcome.optionId, "deny-1");
      assert.equal(decisions.arraySessionId.outcome.optionId, "deny-1");
    } finally {
      pool.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DSH default allow_all permits pathless shell commands while still denying sensitive .env access", async () => {
  const tmp = makeTempDir("trihelm-p0-dsh-default-scope-shell-");
  const resultFile = path.join(tmp, "default-scope-result.json");
  try {
    const mockDsh = writeScopePermissionDsh(tmp, resultFile, { name: "default-scope-dsh" });
    const pool = createDshPoolForTest(mockDsh, tmp, { maxConcurrency: 1 });
    try {
      // No explicit allowedPaths/forbiddenPaths: the default sensitive-file
      // protection applies, but targetless mutations are NOT denied just
      // because the scope config exists.
      const scopeConfig = resolveScopeConfig({});
      assert.equal(scopeConfig.hasExplicitScope, false);
      assert.equal(scopeConfig.enforced, true);
      const result = await pool.runPrompt(
        {
          prompt: "DEFAULT_SCOPE_PERMISSIONS",
          cwd: tmp,
          timeoutMs: 5_000,
          permissionPolicy: "allow_all",
        },
        { scopeConfig }
      );
      assert.equal(result.stopReason, "end_turn");

      let decisions = null;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(resultFile)) {
          decisions = JSON.parse(fs.readFileSync(resultFile, "utf8"));
          if (Object.keys(decisions).length >= 11) break;
        }
        await delay(20);
      }
      assert.ok(decisions, "the client must answer every permission request");
      assert.equal(Object.keys(decisions).length, 11);

      // Ordinary pathless shell commands must remain usable under the default
      // allow_all policy with no explicit scope.
      assert.equal(decisions.bashNoTarget.outcome.optionId, "allow-1");
      assert.equal(decisions.noTargetEdit.outcome.optionId, "allow-1");
      // Sensitive files stay protected even without explicit scope.
      assert.equal(decisions.envRead.outcome.optionId, "deny-1");
      assert.equal(decisions.envEdit.outcome.optionId, "deny-1");
      // Non-sensitive paths are unrestricted when no explicit scope was given.
      assert.equal(decisions.srcRead.outcome.optionId, "allow-1");
      assert.equal(decisions.srcEdit.outcome.optionId, "allow-1");
      assert.equal(decisions.secretEdit.outcome.optionId, "allow-1");
      // Non-string sessionId values are still rejected.
      assert.equal(decisions.arraySessionId.outcome.optionId, "deny-1");

      assert.equal(
        result.deniedActions.filter((entry) => /no_target_paths/.test(entry.reason)).length,
        0,
        "default scope must not deny targetless mutations"
      );
      const deniedTitles = result.deniedActions.map((entry) => entry.title);
      assert.ok(deniedTitles.includes("read .env"), ".env reads must stay denied");
      assert.ok(deniedTitles.includes("edit .env"), ".env edits must stay denied");
    } finally {
      pool.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DSH honours deadlineAt across session setup and prompt execution", async () => {
  const tmp = makeTempDir("trihelm-p0-dsh-deadline-");
  // The mock delays session/new by 150ms and then answers the prompt 200ms
  // later. A deadline of 250ms must expire during the prompt phase, and the
  // prompt timeout must be the *remaining* budget rather than the full one.
  const mockDsh = path.join(tmp, "deadline-dsh.mjs");
  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "deadline-dsh" } } });
    return;
  }
  if (msg.method === "session/new") {
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "deadline-session", configOptions: [] } });
    }, 150);
    return;
  }
  if (msg.method === "session/prompt") {
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 200);
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`,
    "utf8"
  );
  fs.chmodSync(mockDsh, 0o755);

  const pool = createDshPoolForTest(mockDsh, tmp, {
    maxConcurrency: 1,
    cancelGraceMs: 50,
    killGraceMs: 300,
  });
  try {
    const startedAt = Date.now();
    await assert.rejects(
      () =>
        pool.runPrompt(
          { prompt: "DEADLINE_TURN", cwd: tmp, timeoutMs: 10_000 },
          { deadlineAt: Date.now() + 250 }
        ),
      (err) => {
        assert.match(err.message, /timed out/i);
        return true;
      }
    );
    const elapsed = Date.now() - startedAt;
    // The full timeoutMs (10s) must NOT have been used for session/prompt:
    // the prompt had ~100ms of remaining budget and must fail promptly.
    assert.ok(elapsed < 1_500, `deadline must bound setup + prompt, took ${elapsed}ms`);

    // A deadline that expires *during* session/new must fail before any
    // session/prompt is ever dispatched. Count at the prototype level because
    // the timed-out worker above may have been disposed and replaced.
    let promptDispatched = false;
    const originalRequest = DshAcpClient.prototype.request;
    DshAcpClient.prototype.request = function patched(method, params, timeoutMs, signal, options) {
      if (method === "session/prompt") promptDispatched = true;
      return originalRequest.call(this, method, params, timeoutMs, signal, options);
    };
    try {
      await assert.rejects(
        () =>
          pool.runPrompt(
            { prompt: "NEVER_PROMPTED", cwd: tmp, timeoutMs: 10_000 },
            { deadlineAt: Date.now() + 50 }
          ),
        /timed out/i
      );
    } finally {
      DshAcpClient.prototype.request = originalRequest;
    }
    assert.equal(
      promptDispatched,
      false,
      "a deadline exhausted during session setup must not dispatch session/prompt"
    );
  } finally {
    pool.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DSH cold ensureStarted is bounded by deadlineAt and signal and releases the slot immediately", async () => {
  const tmp = makeTempDir("trihelm-p0-dsh-stalled-init-");
  // The mock acknowledges nothing: `initialize` is left pending forever, so a
  // cold worker can only be unblocked by the caller's deadline or abort signal.
  const mockDsh = path.join(tmp, "stalled-init-dsh.mjs");
  fs.writeFileSync(
    mockDsh,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", () => {});
setInterval(() => {}, 60_000);
`,
    "utf8"
  );
  fs.chmodSync(mockDsh, 0o755);

  const pool = createDshPoolForTest(mockDsh, tmp, {
    maxConcurrency: 1,
    cancelGraceMs: 50,
    killGraceMs: 200,
  });
  try {
    // 1. A short admission deadline must reject promptly (far below the 30s
    //    handshake ceiling) instead of awaiting the wedged initialize.
    const startedAt = Date.now();
    await assert.rejects(
      () =>
        pool.runPrompt(
          { prompt: "STALLED_INIT_DEADLINE", cwd: tmp, timeoutMs: 10_000 },
          { deadlineAt: Date.now() + 300 }
        ),
      (err) => {
        assert.match(err.message, /timed out/i);
        return true;
      }
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 2_500, `stalled initialize must be deadline-bounded, took ${elapsed}ms`);
    assert.equal(pool.getPoolStats().busyWorkers, 0, "slot must be released after deadline expiry");
    assert.equal(pool.getPoolStats().queuedWaiters, 0);

    // 2. An abort signal during a cold start must reject with AbortError just
    //    as promptly and likewise free the slot for the next turn.
    const controller = new AbortController();
    const pending = pool.runPrompt(
      { prompt: "STALLED_INIT_ABORT", cwd: tmp, timeoutMs: 10_000 },
      { signal: controller.signal }
    );
    await delay(150);
    assert.equal(pool.getPoolStats().busyWorkers, 1);
    controller.abort();
    const abortStartedAt = Date.now();
    await assert.rejects(
      () => pending,
      (err) => {
        assert.equal(err.name, "AbortError");
        return true;
      }
    );
    assert.ok(Date.now() - abortStartedAt < 2_000, "abort must unblock a stalled initialize promptly");
    assert.equal(pool.getPoolStats().busyWorkers, 0, "slot must be released after abort");
    assert.equal(pool.getPoolStats().queuedWaiters, 0);

    // 3. The disposed uninitialized child must not linger as a running worker.
    assert.equal(pool.getPoolStats().runningWorkers, 0);
  } finally {
    pool.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});