import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AcpPoolRegistry,
  findConfigOption,
  GenericAcpPool,
  resolveAcpModelOption,
  resolveAcpModeOption,
  resolveAcpThinkingOption,
} from "../lib/acp-pool.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Spawns a generic mock ACP v1 stdio server in Node.
 * Behaviour is customized via ACP_MOCK_* environment variables:
 *  - ACP_MOCK_DELAY_MS: per-turn artificial delay before finishing prompt
 *  - ACP_MOCK_IGNORE_CANCEL: "1" to never settle cancelled prompts (forces worker recycle)
 *  - ACP_MOCK_REJECT_TUPLE_MODEL: "1" to reject model switching for unknown values
 */
const MOCK_SERVER_SOURCE = `
const readline = require("node:readline");
const fs = require("node:fs");

const state = {
  sessions: new Map(),
  nextSession: 1,
  logPath: process.env.ACP_MOCK_LOG || null,
  delayMs: Number(process.env.ACP_MOCK_DELAY_MS || 0),
  ignoreCancel: process.env.ACP_MOCK_IGNORE_CANCEL === "1",
  knownSessions: new Set(["persisted-session"]),
};

function logEvent(entry) {
  if (state.logPath) fs.appendFileSync(state.logPath, JSON.stringify(entry) + "\\n");
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function defaultConfigOptions() {
  return [
    {
      id: "model",
      category: "model",
      currentValue: "prov-a/model-alpha",
      options: [
        { group: "prov-a", name: "Provider A", options: [
          { value: "prov-a/model-alpha", name: "Alpha Model" },
          { value: "prov-a/model-beta", name: "Beta Model" },
          { value: '["prov-b","model-gamma"]', name: "Gamma Model" },
        ] },
      ],
    },
    {
      id: "thought_level",
      category: "thought_level",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      category: "mode",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
        { value: "auto", name: "Auto" },
        { value: "yolo", name: "Yolo" },
      ],
    },
  ];
}

function sendUpdate(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function requestClient(method, params) {
  const id = "srv-" + Math.random().toString(36).slice(2);
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}
const pendingClientRequests = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runPrompt(sessionId, params) {
  const sess = state.sessions.get(sessionId);
  const textBlock = (params.prompt || []).find((p) => p.type === "text");
  const text = textBlock ? textBlock.text : "";

  if (text.includes("TRIGGER_PERMISSION")) {
    const readOutcome = await requestClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "t-read", title: "Read file", kind: "read", locations: [{ path: "src/a.mjs" }] },
      options: [
        { optionId: "allow", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ],
    });
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "t-read",
      title: "Read file",
      kind: "read",
      status: "completed",
      outcome: readOutcome,
    });

    const editTarget = text.includes("EDIT_ENV") ? ".env" : text.includes("EDIT_FORBIDDEN") ? "secrets/key.txt" : "src/b.mjs";
    const editOutcome = await requestClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "t-edit", title: "Edit file", kind: "edit", rawInput: { file_path: editTarget } },
      options: [
        { optionId: "allow", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ],
    });
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "t-edit",
      title: "Edit file (" + editTarget + ")",
      kind: "edit",
      status: "completed",
      outcome: editOutcome,
    });

    sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PERM_RESULT:" + JSON.stringify({ readOutcome, editOutcome }) } });
  } else if (text.includes("SLOW_TURN")) {
    sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "started" } });
    const start = Date.now();
    while (Date.now() - start < 10000) {
      if (sess.cancelled) {
        if (state.ignoreCancel) {
          await sleep(60000);
          return { stopReason: "end_turn" };
        }
        return { stopReason: "cancelled" };
      }
      await sleep(30);
    }
    return { stopReason: "max_tokens" };
  } else {
    sendUpdate(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking about it..." } });
    sendUpdate(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc1", title: "Read", kind: "read", status: "in_progress" });
    sendUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc1", status: "completed" });
    if (state.delayMs > 0) await sleep(state.delayMs);
    const model = sess ? sess.config.find((c) => c.id === "model").currentValue : "none";
    const effort = sess ? sess.config.find((c) => c.id === "thought_level").currentValue : "none";
    const mode = sess ? sess.config.find((c) => c.id === "mode").currentValue : "none";
    sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from " + sessionId } });
    sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " | model=" + model + " effort=" + effort + " mode=" + mode } });
  }

  const includeUsage = !text.includes("NO_USAGE");
  return includeUsage
    ? { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 45, cachedReadTokens: 10, totalTokens: 175 } }
    : { stopReason: "end_turn" };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingClientRequests.get(msg.id);
    if (p) { pendingClientRequests.delete(msg.id); p.resolve(msg.result); }
    return;
  }

  logEvent({ method: msg.method, params: msg.params, id: msg.id });

  if (msg.id === undefined) {
    if (msg.method === "session/cancel") {
      const s = state.sessions.get(msg.params.sessionId);
      if (s) s.cancelled = true;
    }
    return;
  }

  try {
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-acp", version: "1.0.0" }, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      const sid = "sess-" + state.nextSession++;
      state.sessions.set(sid, { config: defaultConfigOptions(), cancelled: false });
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: defaultConfigOptions() } });
    } else if (msg.method === "session/load") {
      if (!state.knownSessions.has(msg.params.sessionId)) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "Invalid session: session not found" } });
      } else {
        const sid = msg.params.sessionId;
        state.sessions.set(sid, { config: defaultConfigOptions(), cancelled: false });
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: defaultConfigOptions() } });
      }
    } else if (msg.method === "session/set_config_option") {
      const sess = state.sessions.get(msg.params.sessionId);
      if (!sess) throw new Error("no session");
      if (process.env.ACP_MOCK_FAIL_MODEL_SET === "1" && msg.params.configId === "model") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unsupported model option" } });
      } else {
        const opt = sess.config.find((c) => c.id === msg.params.configId);
        if (!opt) {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown config option: " + msg.params.configId } });
          return;
        }
        opt.currentValue = msg.params.value;
        send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: sess.config } });
      }
    } else if (msg.method === "session/prompt") {
      const result = await runPrompt(msg.params.sessionId, msg.params);
      send({ jsonrpc: "2.0", id: msg.id, result });
    } else if (msg.method === "session/close") {
      state.sessions.delete(msg.params.sessionId);
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err && err.message || err) } });
  }
});
`;

function setupMockServer(t) {
  const tmp = makeTempDir("trihelm-acp-mock-");
  const scriptPath = path.join(tmp, "mock-acp-server.cjs");
  const logPath = path.join(tmp, "events.jsonl");
  fs.writeFileSync(scriptPath, MOCK_SERVER_SOURCE, "utf8");
  t.after(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  });
  const readEvents = () => {
    if (!fs.existsSync(logPath)) return [];
    return fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  };
  return { scriptPath, logPath, readEvents, cwd: tmp };
}

function makePool(mock, extra = {}) {
  return new GenericAcpPool({
    agentId: "mock-agent",
    label: "Mock ACP",
    command: mock.scriptPath,
    args: [],
    cwd: mock.cwd,
    env: { ...process.env, ACP_MOCK_LOG: mock.logPath },
    cancelGraceMs: 300,
    killGraceMs: 500,
    log: () => {},
    ...extra,
  });
}

test("findConfigOption matches category first, then idPattern", () => {
  const opts = [
    { id: "custom_effort", category: "thought_level", currentValue: "low", options: [] },
    { id: "model", category: "model", currentValue: "m1", options: [] },
  ];
  assert.equal(findConfigOption(opts, { category: "model", idPattern: /^model$/ })?.id, "model");
  assert.equal(
    findConfigOption(opts, { category: "nonexistent", idPattern: /effort/ })?.id,
    "custom_effort"
  );
  assert.equal(findConfigOption(null, { idPattern: /model/ }), null);
});

test("resolveAcpModelOption handles flat, grouped, JSON tuple, and plain slash values", () => {
  const grouped = {
    id: "model",
    category: "model",
    currentValue: "prov-a/model-alpha",
    options: [
      {
        group: "prov-a",
        name: "Provider A",
        options: [
          { value: "prov-a/model-alpha", name: "Alpha Model" },
          { value: "prov-a/model-beta", name: "Beta Model" },
          { value: '["prov-b","model-gamma"]', name: "Gamma Model" },
        ],
      },
    ],
  };

  // Exact value match (case-insensitive)
  const exact = resolveAcpModelOption(grouped, "PROV-A/MODEL-BETA");
  assert.equal(exact.value, "prov-a/model-beta");
  assert.equal(exact.needsSwitch, true);
  assert.equal(exact.matched, true);

  // Already current -> no switch needed
  const same = resolveAcpModelOption(grouped, "prov-a/model-alpha");
  assert.equal(same.needsSwitch, false);

  // Trailing segment after `/`
  const tail = resolveAcpModelOption(grouped, "other-prefix/model-beta");
  assert.equal(tail.value, "prov-a/model-beta");
  assert.equal(tail.matched, true);

  // JSON tuple value requested by plain model segment
  const tupleByModel = resolveAcpModelOption(grouped, "model-gamma");
  assert.equal(tupleByModel.value, '["prov-b","model-gamma"]');
  assert.equal(tupleByModel.matched, true);

  // Exact JSON tuple value string
  const tupleExact = resolveAcpModelOption(grouped, '["prov-b","model-gamma"]');
  assert.equal(tupleExact.value, '["prov-b","model-gamma"]');
  assert.equal(tupleExact.matched, true);

  // Normalized alphanumeric match against display name
  const byName = resolveAcpModelOption(grouped, "beta model");
  assert.equal(byName.value, "prov-a/model-beta");

  // Plain string values (flat list)
  const flatSlash = {
    id: "model",
    currentValue: "kimi-code/k3.2-flash",
    options: [
      { value: "prov/workbuddy/kimi-k3.2-flash", name: "Kimi K3.2 Flash" },
      { value: "kimi-code/k3.2-flash", name: "Kimi Code K3.2 Flash" },
    ],
  };
  const slashRes = resolveAcpModelOption(flatSlash, "kimi-k3.2-flash");
  assert.equal(slashRes.value, "prov/workbuddy/kimi-k3.2-flash");
  assert.equal(slashRes.matched, true);

  // Empty / null requested model returns currentValue with needsSwitch false
  assert.deepEqual(resolveAcpModelOption(grouped, null), {
    value: "prov-a/model-alpha",
    needsSwitch: false,
    matched: true,
    note: null,
  });
  assert.deepEqual(resolveAcpModelOption(grouped, ""), {
    value: "prov-a/model-alpha",
    needsSwitch: false,
    matched: true,
    note: null,
  });

  // Unknown model never throws, falls back to currentValue
  const unknown = resolveAcpModelOption(grouped, "does-not-exist-zzz");
  assert.equal(unknown.value, "prov-a/model-alpha");
  assert.equal(unknown.matched, false);
  assert.equal(unknown.needsSwitch, false);
  assert.ok(typeof unknown.note === "string");
});

test("resolveAcpThinkingOption maps efforts and degrades gracefully", () => {
  const thinkingOpt = {
    id: "reasoning_effort",
    category: "thought_level",
    currentValue: "low",
    options: [
      { value: "off", name: "Off" },
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  };
  assert.equal(resolveAcpThinkingOption(thinkingOpt, "high").value, "high");
  assert.equal(resolveAcpThinkingOption(thinkingOpt, "high").needsSwitch, true);

  // medium unavailable -> degrades to high
  const med = resolveAcpThinkingOption(thinkingOpt, "medium");
  assert.equal(med.value, "high");
  assert.equal(med.matched, true);
  assert.match(med.note || "", /degraded|unavailable/i);

  // xhigh unavailable -> degrades to max
  const xh = resolveAcpThinkingOption(thinkingOpt, "xhigh");
  assert.equal(xh.value, "max");

  // xhigh unavailable without max -> degrades to high
  const noMax = {
    id: "thinking",
    currentValue: "low",
    options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
  };
  assert.equal(resolveAcpThinkingOption(noMax, "xhigh").value, "high");

  // medium unavailable and no high -> falls back to low
  assert.equal(resolveAcpThinkingOption(noMax, "medium").value, "medium");
  const lowHighOnly = {
    id: "thinking",
    currentValue: "low",
    options: [{ value: "low" }, { value: "high" }],
  };
  assert.equal(resolveAcpThinkingOption(lowHighOnly, "medium").value, "high");

  // Locates by id when category is absent, or from configOptions array
  const fromArray = resolveAcpThinkingOption([thinkingOpt], "off");
  assert.equal(fromArray.value, "off");
  assert.equal(fromArray.configId, "reasoning_effort");
});

test("resolveAcpModeOption picks unattended mode for allow_all and interactive mode for read_only", () => {
  const modeOpt = {
    id: "mode",
    category: "mode",
    currentValue: "default",
    options: [
      { value: "plan", name: "Plan" },
      { value: "yolo", name: "Yolo" },
      { value: "auto", name: "Auto" },
    ],
  };
  const allowAll = resolveAcpModeOption(modeOpt, "allow_all");
  assert.equal(allowAll.value, "auto");
  assert.equal(allowAll.needsSwitch, true);

  // Priority order: yolo chosen when auto missing
  const yoloOnly = { ...modeOpt, options: [{ value: "plan" }, { value: "yolo" }] };
  assert.equal(resolveAcpModeOption(yoloOnly, "allow_all").value, "yolo");

  // read_only must prefer default/ask and NEVER plan
  const ro = resolveAcpModeOption(modeOpt, "read_only");
  assert.notEqual(ro.value, "plan");
  const askOnly = { id: "mode", currentValue: "plan", options: [{ value: "plan" }, { value: "ask" }] };
  assert.equal(resolveAcpModeOption(askOnly, "read_only").value, "ask");
  assert.equal(resolveAcpModeOption(askOnly, "read_only").needsSwitch, true);
});

test("GenericAcpPool end-to-end handshake, model/thinking/mode switching, streaming, usage, and postTurnUsageReader", async (t) => {
  const mock = setupMockServer(t);
  let readerCalls = 0;
  const pool = makePool(mock, {
    defaultModel: "model-beta",
    defaultEffort: "high",
    postTurnUsageReader: async ({ sessionId, cwd, startedAt }) => {
      readerCalls += 1;
      assert.equal(typeof sessionId, "string");
      assert.equal(typeof cwd, "string");
      assert.equal(typeof startedAt, "number");
      return { inputTokens: 500, outputTokens: 77 };
    },
  });
  t.after(() => pool.dispose());

  const progress = [];
  const res = await pool.runPrompt(
    { prompt: "Say hi", cwd: mock.cwd, model: "model-beta", reasoningEffort: "high", permissionPolicy: "allow_all" },
    { onProgress: (p) => progress.push(p) }
  );

  assert.equal(res.backend, "acp:mock-agent");
  assert.equal(res.agentId, "mock-agent");
  assert.equal(res.createdNew, true);
  assert.equal(res.selectedModel, "model-beta");
  assert.equal(res.activeModel, "prov-a/model-beta");
  assert.equal(res.permissionPolicy, "allow_all");
  assert.equal(res.stopReason, "end_turn");
  assert.match(res.response, /Hello from sess-1/);
  assert.match(res.response, /model=prov-a\/model-beta effort=high mode=auto/);
  assert.equal(res.thinkingChars, "thinking about it...".length);
  assert.ok(res.toolCalls.length >= 1);
  assert.equal(res.toolCalls[0].status, "completed");
  assert.equal(res.usage.inputTokens, 130); // 120 uncached + 10 cached read
  assert.equal(res.usage.outputTokens, 45);
  assert.equal(readerCalls, 0, "postTurnUsageReader not called when ACP reports usage");
  assert.ok(Array.isArray(res.permissionDenials));
  assert.ok(progress.some((p) => p.stage === "thinking"));
  assert.ok(progress.some((p) => p.stage === "tool"));
  assert.ok(typeof res.queueWaitMs === "number");

  // Second turn without usage -> triggers postTurnUsageReader fallback
  const res2 = await pool.runPrompt({ prompt: "NO_USAGE second turn", cwd: mock.cwd });
  assert.equal(res2.createdNew, true);
  assert.equal(readerCalls, 1);
  assert.equal(res2.usage.inputTokens, 500);
  assert.equal(res2.usage.outputTokens, 77);

  // Verify set_config_option calls were actually made over stdio
  const events = mock.readEvents();
  assert.ok(events.some((e) => e.method === "initialize" && e.params.protocolVersion === 1));
  assert.ok(events.some((e) => e.method === "session/set_config_option" && e.params.value === "prov-a/model-beta"));
  assert.ok(events.some((e) => e.method === "session/set_config_option" && e.params.value === "high"));
  assert.ok(events.some((e) => e.method === "session/set_config_option" && e.params.value === "auto"));
});

test("GenericAcpPool swallows unsupported model switch errors without crashing the turn", async (t) => {
  const mock = setupMockServer(t);
  const pool = makePool(mock, {
    env: { ...process.env, ACP_MOCK_FAIL_MODEL_SET: "1" },
  });
  t.after(() => pool.dispose());

  const res = await pool.runPrompt({ prompt: "test", cwd: mock.cwd, model: "model-beta" });
  assert.match(res.response, /Hello from/);
  assert.ok(res.modelSwitchNote);
});

test("GenericAcpPool enforces read_only permission policy", async (t) => {
  const mock = setupMockServer(t);
  const pool = makePool(mock);
  t.after(() => pool.dispose());

  const res = await pool.runPrompt({
    prompt: "TRIGGER_PERMISSION please",
    cwd: mock.cwd,
    permissionPolicy: "read_only",
  });
  assert.equal(res.permissionPolicy, "read_only");
  assert.equal(res.permissionDenials.length, 1);
  assert.match(res.permissionDenials[0].reason, /read_only/);

  const match = res.response.match(/PERM_RESULT:(\{.*\})/);
  assert.ok(match, `expected PERM_RESULT in response: ${res.response}`);
  const outcomes = JSON.parse(match[1]);
  assert.deepEqual(outcomes.readOutcome.outcome, { outcome: "selected", optionId: "allow" });
  assert.deepEqual(outcomes.editOutcome.outcome, { outcome: "selected", optionId: "reject" });
  // read_only kept mode at default (not auto/yolo/plan)
  assert.doesNotMatch(res.response, /mode=(auto|yolo|plan)/);
});

test("GenericAcpPool enforces allow_all scope policy on paths and protected files", async (t) => {
  const mock = setupMockServer(t);
  const pool = makePool(mock);
  t.after(() => pool.dispose());

  // Allowed path -> approved
  const allowed = await pool.runPrompt({
    prompt: "TRIGGER_PERMISSION edit normal file",
    cwd: mock.cwd,
    permissionPolicy: "allow_all",
    allowedPaths: ["src/**"],
  });
  assert.equal(allowed.permissionDenials.length, 0, JSON.stringify(allowed.permissionDenials));
  const m1 = JSON.parse(allowed.response.match(/PERM_RESULT:(\{.*\})/)[1]);
  assert.equal(m1.editOutcome.outcome.optionId, "allow");

  // Forbidden path outside allowedPaths -> denied
  const forbidden = await pool.runPrompt({
    prompt: "TRIGGER_PERMISSION EDIT_FORBIDDEN",
    cwd: mock.cwd,
    permissionPolicy: "allow_all",
    allowedPaths: ["src/**"],
  });
  assert.equal(forbidden.permissionDenials.length, 1);
  assert.match(forbidden.permissionDenials[0].reason, /scope policy/i);
  const m2 = JSON.parse(forbidden.response.match(/PERM_RESULT:(\{.*\})/)[1]);
  assert.equal(m2.editOutcome.outcome.optionId, "reject");

  // Default sensitive-file protection (.env blocked even without explicit allowedPaths)
  const envAttempt = await pool.runPrompt({
    prompt: "TRIGGER_PERMISSION EDIT_ENV",
    cwd: mock.cwd,
    permissionPolicy: "allow_all",
  });
  assert.equal(envAttempt.permissionDenials.length, 1);
  const m3 = JSON.parse(envAttempt.response.match(/PERM_RESULT:(\{.*\})/)[1]);
  assert.equal(m3.editOutcome.outcome.optionId, "reject");

  // allowSensitiveFiles: true lifts default .env protection
  const envAllowed = await pool.runPrompt({
    prompt: "TRIGGER_PERMISSION EDIT_ENV",
    cwd: mock.cwd,
    permissionPolicy: "allow_all",
    allowSensitiveFiles: true,
  });
  assert.equal(envAllowed.permissionDenials.length, 0);
});

test("GenericAcpPool session reuse, affinity, and fallback on invalid session", async (t) => {
  const mock = setupMockServer(t);
  const pool = makePool(mock);
  t.after(() => pool.dispose());

  const first = await pool.runPrompt({ prompt: "turn 1", cwd: mock.cwd });
  assert.equal(first.createdNew, true);

  const second = await pool.runPrompt({ prompt: "turn 2", cwd: mock.cwd, sessionId: first.sessionId });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.createdNew, false);
  assert.equal(second.workerId, first.workerId);

  // Unknown session on a fresh pool triggers session/load failure -> session/new fallback
  const freshPool = makePool(mock);
  t.after(() => freshPool.dispose());
  const fallback = await freshPool.runPrompt({
    prompt: "resume stale session",
    cwd: mock.cwd,
    sessionId: "expired-session-xyz",
  });
  assert.equal(fallback.createdNew, true);
  assert.notEqual(fallback.sessionId, "expired-session-xyz");
  assert.match(fallback.response, /Hello from/);

  // Known persisted session via session/load succeeds
  const loadedPool = makePool(mock);
  t.after(() => loadedPool.dispose());
  const loaded = await loadedPool.runPrompt({
    prompt: "resume valid session",
    cwd: mock.cwd,
    sessionId: "persisted-session",
  });
  assert.equal(loaded.sessionId, "persisted-session");
  assert.equal(loaded.createdNew, false);

  // closeSession releases binding cleanly
  const closed = await pool.closeSession(first.sessionId);
  assert.equal(closed.closed, true);
  assert.ok(pool.getStats());
});

test("GenericAcpPool queues at maxConcurrency 1 and handles timeout + AbortSignal cancellation", async (t) => {
  const mock = setupMockServer(t);
  const pool = makePool(mock, { maxConcurrency: 1, defaultSyncTimeoutMs: 2_000 });
  t.after(() => pool.dispose());

  // 1. Queueing: 2 concurrent turns on maxConcurrency: 1 -> second runs after first and never overlaps
  const p1 = pool.runPrompt({ prompt: "slow A", cwd: mock.cwd, timeoutMs: 5_000 });
  const p2 = pool.runPrompt({ prompt: "second", cwd: mock.cwd, timeoutMs: 5_000 });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.workerId, r2.workerId);
  assert.ok(r2.queueWaitMs >= 0);
  assert.notEqual(r1.sessionId, r2.sessionId);
  assert.equal(pool.getStats().maxConcurrency, 1);

  // 2. Timeout triggers session/cancel and prompt rejects with timeout error
  await assert.rejects(
    pool.runPrompt({ prompt: "SLOW_TURN timeout test", cwd: mock.cwd, timeoutMs: 300 }),
    (err) => {
      assert.ok(err.timedOut === true || /timed\s*out/i.test(err.message));
      return true;
    }
  );

  // Worker either settled via cancel or was recycled — pool still healthy for next turn
  const afterTimeout = await pool.runPrompt({ prompt: "healthy after timeout", cwd: mock.cwd, timeoutMs: 5_000 });
  assert.match(afterTimeout.response, /Hello from/);

  // 3. AbortSignal cancellation (with cancel ignored -> worker disposed and recycled cleanly)
  const stubbornPool = makePool(mock, {
    maxConcurrency: 1,
    env: { ...process.env, ACP_MOCK_LOG: mock.logPath, ACP_MOCK_IGNORE_CANCEL: "1" },
  });
  t.after(() => stubbornPool.dispose());
  const ac = new AbortController();
  const abortTurn = stubbornPool.runPrompt(
    { prompt: "SLOW_TURN abort test", cwd: mock.cwd, timeoutMs: 10_000 },
    { signal: ac.signal }
  );
  setTimeout(() => ac.abort(), 250);
  await assert.rejects(abortTurn, (err) => {
    assert.equal(err.name, "AbortError");
    return true;
  });

  const afterAbort = await stubbornPool.runPrompt({ prompt: "healthy after abort", cwd: mock.cwd });
  assert.match(afterAbort.response, /Hello from/);
  const cancelEvents = mock.readEvents().filter((e) => e.method === "session/cancel");
  assert.ok(cancelEvents.length >= 1, "expected session/cancel notification to be sent");
});

test("AcpPoolRegistry manages dynamic agents, hot-sync, listAgents, closeSession, and disposeAll", async (t) => {
  const mock = setupMockServer(t);
  const registry = new AcpPoolRegistry({ maxConcurrency: 1 });
  t.after(() => registry.disposeAll());

  // getPool before sync / unknown agent throws clear error listing available agents
  registry.syncAgents({
    alpha: { label: "Alpha Agent", command: mock.scriptPath, args: [], family: "alpha-fam", model: "model-beta", defaultEffort: "high" },
    beta: { label: "Beta Agent", command: mock.scriptPath, args: [], enabled: true },
  });

  assert.throws(() => registry.getPool("missing"), /Available ACP agents: alpha, beta/);
  assert.throws(() => registry.getPool("beta-disabled"), /Unknown or disabled ACP agent/);

  const listed = registry.listAgents();
  assert.equal(listed.length, 2);
  const alphaInfo = listed.find((a) => a.id === "alpha");
  assert.equal(alphaInfo.label, "Alpha Agent");
  assert.equal(alphaInfo.family, "alpha-fam");
  assert.equal(alphaInfo.model, "model-beta");
  assert.equal(alphaInfo.enabled, true);
  assert.equal(alphaInfo.available, true);

  const alphaPool = registry.getPool("alpha");
  assert.equal(registry.getPool("alpha"), alphaPool, "same pool instance reused");
  const res = await alphaPool.runPrompt({ prompt: "registry turn", cwd: mock.cwd });
  assert.equal(res.backend, "acp:alpha");
  assert.equal(res.activeModel, "prov-a/model-beta");

  // Hot-sync: disable beta, add gamma, keep alpha
  registry.syncAgents({
    alpha: { label: "Alpha Agent", command: mock.scriptPath, args: [], model: "model-beta" },
    beta: { label: "Beta Agent", command: mock.scriptPath, args: [], enabled: false },
    gamma: { label: "Gamma Agent", command: mock.scriptPath, args: [] },
  });
  const listed2 = registry.listAgents();
  assert.equal(listed2.find((a) => a.id === "beta").enabled, false);
  assert.throws(() => registry.getPool("beta"), /disabled/);
  assert.ok(registry.getPool("gamma"));
  assert.equal(registry.getPool("alpha"), alphaPool);

  // Command change recreates pool lazily on next getPool
  registry.syncAgents({
    alpha: { label: "Alpha Agent", command: mock.scriptPath, args: ["--new-flag"], model: "model-beta" },
    gamma: { label: "Gamma Agent", command: mock.scriptPath, args: [] },
  });
  const alphaPool2 = registry.getPool("alpha");
  assert.notEqual(alphaPool2, alphaPool);
  assert.deepEqual(alphaPool2.args, ["--new-flag"]);

  // Removing from map entirely removes pool and config
  registry.syncAgents({
    gamma: { label: "Gamma Agent", command: mock.scriptPath, args: [] },
  });
  assert.throws(() => registry.getPool("alpha"), /Unknown or disabled/);

  registry.disposeAll();
  assert.equal(registry.pools.size, 0);
  await assert.rejects(alphaPool2.runPrompt({ prompt: "after dispose", cwd: mock.cwd }), /disposed/);
});

test("AcpPoolRegistry syncAgents enforces reduced maxConcurrency, resets removed model/effort, and listAgents omits args", async (t) => {
  const mock = setupMockServer(t);
  const registry = new AcpPoolRegistry({ maxConcurrency: 3 });
  t.after(() => registry.disposeAll());

  registry.syncAgents({
    gamma: {
      label: "Gamma",
      command: mock.scriptPath,
      args: ["--token", "super-secret-token-123"],
      maxConcurrency: 3,
      model: "model-beta",
      defaultEffort: "high",
    },
  });
  const listed = registry.listAgents();
  const entry1 = listed.find((a) => a.id === "gamma");
  assert.equal(entry1.maxConcurrency, 3, "unstarted pool reports configured maxConcurrency");
  assert.ok(!("args" in entry1), "listAgents must not expose raw args");
  assert.ok(!JSON.stringify(listed).includes("super-secret-token-123"), "listAgents must never leak credential flags");

  registry.syncAgents({
    gamma: {
      label: "Gamma",
      command: mock.scriptPath,
      args: ["--token", "super-secret-token-123"],
      maxConcurrency: 3,
      model: "model-beta",
      defaultEffort: "high",
    },
    delta: { command: mock.scriptPath, args: [], maxConcurrency: 7 },
  });
  assert.equal(registry.listAgents().find((a) => a.id === "delta").maxConcurrency, 7);

  const pool = registry.getPool("gamma");
  // Same args so updateConfig path runs in-place.
  pool.updateConfig({ maxConcurrency: 3 });
  pool.createSlot();
  pool.createSlot();
  pool.createSlot();
  assert.equal(pool.slots.size, 3);

  registry.syncAgents({
    gamma: { command: mock.scriptPath, args: ["--token", "super-secret-token-123"], maxConcurrency: 1 },
    delta: { command: mock.scriptPath, args: [], maxConcurrency: 7 },
  });
  assert.equal(registry.getPool("gamma"), pool, "in-place update for unchanged command/args");
  assert.equal(pool.defaultModel, null, "removed model resets pool.defaultModel to null");
  assert.equal(pool.defaultEffort, "high", "removed defaultEffort resets pool.defaultEffort to high");
  assert.equal(pool.maxConcurrency, 1);
  assert.ok(pool.slots.size <= 1, `excess idle slots retired (remaining=${pool.slots.size})`);

  // Also test GenericAcpPool concurrency admission strictly under reduced cap.
  const pool3 = new GenericAcpPool({
    agentId: "cap-test",
    command: mock.scriptPath,
    args: [],
    maxConcurrency: 3,
    env: { ...process.env },
    log: () => {},
  });
  t.after(() => pool3.dispose());
  pool3.createSlot();
  pool3.createSlot();
  pool3.createSlot();
  pool3.updateConfig({ maxConcurrency: 2 });
  const resolvers = [];
  const stubClient = {
    isRunning: () => true,
    dispose: () => {},
    runPrompt: async () => new Promise((resolve) => { resolvers.push(resolve); }),
  };
  for (const s of pool3.slots.values()) s.client = stubClient;
  const running = [
    pool3.runPrompt({ prompt: "a" }),
    pool3.runPrompt({ prompt: "b" }),
    pool3.runPrompt({ prompt: "c" }),
  ];
  await new Promise((r) => setTimeout(r, 60));
  const busyCount = Array.from(pool3.slots.values()).filter((s) => s.busy).length;
  assert.ok(busyCount <= 2, `busy slots must never exceed reduced maxConcurrency=2 (got ${busyCount})`);
  let settled = 0;
  const tracked = running.map((p) => p.then((v) => { settled += 1; return v; }));
  while (settled < running.length) {
    while (resolvers.length) resolvers.shift()({ ok: true });
    if (settled < running.length) await new Promise((r) => setTimeout(r, 10));
  }
  await Promise.all(tracked);
});

test("GenericAcpClient terminateChild kills SIGTERM-ignoring child on process failure and dispose", async (t) => {
  const { GenericAcpClient } = await import("../lib/acp-pool.mjs");
  t.after(() => {});

  const client = new GenericAcpClient({ command: process.execPath, killGraceMs: 120, log: () => {} });
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); process.stdout.write('ready\\n'); setInterval(()=>{},1000);"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  await new Promise((r) => child.stdout.once("data", r));
  client.proc = child;
  const exited = new Promise((resolve) => child.once("exit", (code, sig) => resolve({ code, sig })));
  client.handleProcessFailure(child, new Error("simulated failure"));
  const outcome = await Promise.race([
    exited,
    new Promise((_, rej) => setTimeout(() => rej(new Error("child ignored SIGKILL escalation")), 2000)),
  ]);
  assert.ok(outcome.sig === "SIGKILL" || outcome.code !== null);
  assert.equal(client.proc, null);

  // dispose() idempotency and also kills SIGTERM-ignoring child.
  const client2 = new GenericAcpClient({ command: process.execPath, killGraceMs: 100, log: () => {} });
  const child2 = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); process.stdout.write('ready\\n'); setInterval(()=>{},1000);"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  await new Promise((r) => child2.stdout.once("data", r));
  client2.proc = child2;
  const exited2 = new Promise((resolve) => child2.once("exit", (code, sig) => resolve({ code, sig })));
  client2.dispose();
  client2.dispose();
  const outcome2 = await Promise.race([
    exited2,
    new Promise((_, rej) => setTimeout(() => rej(new Error("disposed child ignored SIGKILL")), 2000)),
  ]);
  assert.ok(outcome2.sig === "SIGKILL" || outcome2.code !== null);
});

test("GenericAcpPool read_only fail-closed and allow_all scope retention keep permission callbacks", async (t) => {
  const tmp = makeTempDir("trihelm-acp-mode-");
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  const scriptPath = path.join(tmp, "mode-server.cjs");
  const logPath = path.join(tmp, "calls.jsonl");
  fs.writeFileSync(scriptPath, [
    'const fs = require("node:fs");',
    'const readline = require("node:readline");',
    'let currentMode = process.env.MOCK_START_MODE || "yolo";',
    'const FAIL_SET = process.env.MOCK_FAIL_MODE_SET === "1";',
    'const config = () => [{ id: "mode", category: "mode", currentValue: currentMode, options: [{ value: "default" }, { value: "yolo" }, { value: "auto" }] }];',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (!msg.method || msg.id === undefined) return;',
    '  fs.appendFileSync(process.env.MOCK_CALL_LOG, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
    '  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
    '  if (msg.method === "initialize") return reply({ protocolVersion: 1 });',
    '  if (msg.method === "session/new") return reply({ sessionId: "s-mode", configOptions: config() });',
    '  if (msg.method === "session/set_config_option") {',
    '    if (FAIL_SET && msg.params.configId === "mode") {',
    '      return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "mode switch denied" } }) + "\\n");',
    '    }',
    '    currentMode = msg.params.value;',
    '    return reply({ configOptions: config() });',
    '  }',
    '  if (msg.method === "session/prompt") return reply({ stopReason: "end_turn" });',
    '  reply({});',
    '});',
  ].join("\n"), "utf8");

  // 1. read_only with session in yolo + failing mode switch -> MUST FAIL CLOSED (no session/prompt).
  const failPool = new GenericAcpPool({
    agentId: "fail-closed",
    command: scriptPath,
    args: [],
    env: { ...process.env, MOCK_CALL_LOG: logPath, MOCK_START_MODE: "yolo", MOCK_FAIL_MODE_SET: "1" },
    log: () => {},
  });
  t.after(() => failPool.dispose());
  await assert.rejects(
    failPool.runPrompt({ prompt: "must not run", cwd: tmp, permissionPolicy: "read_only" }),
    /unattended|mode/i
  );
  const failCalls = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(!failCalls.some((c) => c.method === "session/prompt"), "session/prompt must NOT be sent when fail-closed triggers");

  // 2. allow_all WITH explicit allowedPaths -> interactive default retained (does NOT switch to auto/yolo).
  const scopePool = new GenericAcpPool({
    agentId: "scope-interactive",
    command: scriptPath,
    args: [],
    env: { ...process.env, MOCK_CALL_LOG: logPath, MOCK_START_MODE: "default", MOCK_FAIL_MODE_SET: "0" },
    log: () => {},
  });
  t.after(() => scopePool.dispose());
  await scopePool.runPrompt({
    prompt: "scoped write",
    cwd: tmp,
    permissionPolicy: "allow_all",
    allowedPaths: ["src/**"],
  });
  const scopeCalls = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(!scopeCalls.some((c) => c.method === "session/set_config_option" && /auto|yolo/.test(String(c.params?.value))));

  // 3. Legacy session/set_mode updates cached currentModeId immediately.
  const legacyScript = path.join(tmp, "legacy-mode.cjs");
  const legacyLog = path.join(tmp, "legacy.jsonl");
  fs.writeFileSync(legacyScript, [
    'const fs = require("node:fs");',
    'const readline = require("node:readline");',
    'let mode = "default";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (!msg.method || msg.id === undefined) return;',
    '  fs.appendFileSync(process.env.MOCK_LEGACY_LOG, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
    '  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
    '  if (msg.method === "initialize") return reply({ protocolVersion: 1 });',
    '  if (msg.method === "session/new") return reply({ sessionId: "leg-1", modes: { currentModeId: mode, availableModes: [{ id: "default" }, { id: "yolo" }, { id: "auto" }] } });',
    '  if (msg.method === "session/set_mode") { mode = msg.params.modeId; return reply({}); }',
    '  if (msg.method === "session/prompt") return reply({ stopReason: "end_turn" });',
    '  reply({});',
    '});',
  ].join("\n"), "utf8");
  const legacyPool = new GenericAcpPool({
    agentId: "legacy",
    command: legacyScript,
    args: [],
    env: { ...process.env, MOCK_LEGACY_LOG: legacyLog },
    log: () => {},
  });
  t.after(() => legacyPool.dispose());
  const r1 = await legacyPool.runPrompt({ prompt: "turn 1", cwd: tmp, permissionPolicy: "allow_all" });
  const slotClient = Array.from(legacyPool.slots.values())[0].client;
  assert.equal(slotClient.sessionConfigs.get(r1.sessionId).modes.currentModeId, "auto");
  await legacyPool.runPrompt({ prompt: "turn 2", cwd: tmp, sessionId: r1.sessionId, permissionPolicy: "read_only" });
  assert.equal(slotClient.sessionConfigs.get(r1.sessionId).modes.currentModeId, "default");
});
