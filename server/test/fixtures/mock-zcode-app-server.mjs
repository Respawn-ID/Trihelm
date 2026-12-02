#!/usr/bin/env node
/**
 * Mock ZCode app-server used by server/test/zcode.test.mjs.
 *
 * Speaks the live-tested v1.5.0 NDJSON protocol: NO `jsonrpc` field, string
 * request ids, responses `{ id, result|error }`, notifications `{ method, params }`
 * and bidirectional server->client RPC requests `{ id, method, params }`.
 */
import readline from "node:readline";

const sessions = new Map();
let sessionSeq = 0;
let messageSeq = 0;
let serverReqSeq = 0;
let permissionSeq = 0;
let eventSeq = 0;
const pendingServer = new Map();
const protocolViolations = [];

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function reply(id, result) {
  send({ id, result });
}

function replyError(id, code, message, data = undefined) {
  send({
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  });
}

function notify(method, params) {
  send({ method, params });
}

function recordViolation(method, message) {
  protocolViolations.push({ method, message });
  notify("mock/protocolViolation", { method, message });
}

function requestFromServer(method, params, validate = null) {
  return new Promise((resolve) => {
    const id = `srv-${++serverReqSeq}`;
    pendingServer.set(id, { resolve, method, validate });
    send({ id, method, params });
  });
}

const AVAILABLE_MODELS = [
  {
    ref: { providerId: "zcode", modelId: "glm-5" },
    label: "GLM-5",
    providerLabel: "ZCode",
    reasoning: {
      levels: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
      defaultLevel: "low",
    },
  },
  {
    ref: { providerId: "zcode", modelId: "glm-4.6" },
    label: "GLM-4.6",
    providerLabel: "ZCode",
    reasoning: {
      levels: [{ value: "low", label: "Low" }],
      defaultLevel: "low",
    },
  },
  {
    ref: { providerId: "alt", modelId: "glm-5" },
    label: "Alt GLM-5",
    providerLabel: "Alt Provider",
    reasoning: {
      levels: [{ value: "low", label: "Low" }],
      defaultLevel: "low",
    },
  },
];

function snapshot(session) {
  return {
    session: {
      sessionId: session.id,
      mode: session.mode,
      workspace: { workspacePath: session.workspacePath },
    },
    workspace: { workspacePath: session.workspacePath },
    settings: {
      mode: { current: session.mode },
      permission: { mode: session.mode },
      model: {
        available: AVAILABLE_MODELS,
        current: {
          providerId: session.model.providerId,
          modelId: session.model.modelId,
          options: { reasoningLevel: session.thoughtLevel },
        },
      },
      thoughtLevel: session.thoughtLevel,
    },
  };
}

function newSession(params = {}) {
  const session = {
    id: `${process.pid}-${++sessionSeq}`,
    mode: params.mode || "build",
    workspacePath: params.workspace?.workspacePath || process.cwd(),
    model: { providerId: "zcode", modelId: "glm-5" },
    thoughtLevel: "low",
    toolDenylist: Array.isArray(params.toolDenylist) ? [...params.toolDenylist] : null,
    toolAllowlist: Array.isArray(params.toolAllowlist) ? [...params.toolAllowlist] : null,
    sendToolDenylist: null,
    sendToolAllowlist: null,
    messages: [],
    revision: 0,
    turnSeq: 0,
    currentTurnId: null,
    stopped: false,
    stopDelayMs: 0,
    cleanStopResolver: null,
    historySeeded: false,
  };
  sessions.set(session.id, session);
  return session;
}

function nextMessageId() {
  messageSeq += 1;
  return `msg-${messageSeq}`;
}

function currentTurnId(session, turn = null) {
  return turn?.turnId || session.currentTurnId || null;
}

function completeTurn(session, parts, info, turn = null) {
  const turnId = currentTurnId(session, turn);
  session.revision += 1;
  session.messages.push({
    id: nextMessageId(),
    role: "assistant",
    parts,
    info: { ...(info || {}), ...(turnId ? { turnId } : {}) },
  });
  notify("state.updated", {
    sessionId: session.id,
    ...(turnId ? { turnId } : {}),
    revision: session.revision,
    reason: "prompt_completed",
  });
}

function failTurn(session, message, turn = null, error = null) {
  const turnId = currentTurnId(session, turn);
  session.revision += 1;
  const payload = error || { message };
  session.messages.push({
    id: nextMessageId(),
    role: "assistant",
    parts: [],
    info: {
      ...(turnId ? { turnId } : {}),
      error: payload,
    },
  });
  notify("state.updated", {
    sessionId: session.id,
    ...(turnId ? { turnId } : {}),
    revision: session.revision,
    reason: "prompt_failed",
    error: payload,
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enforceToolLists(session, toolName) {
  const key = String(toolName || "").toLowerCase();
  const allow = session.sendToolAllowlist || session.toolAllowlist;
  const deny = [
    ...(session.toolDenylist || []),
    ...(session.sendToolDenylist || []),
  ].map((name) => String(name).toLowerCase());
  if (allow && !allow.map((name) => String(name).toLowerCase()).includes(key)) {
    return false;
  }
  if (deny.includes(key)) return false;
  return true;
}

async function askPermission(session, toolName, input, options = {}) {
  if (!options.bypassDeny && !enforceToolLists(session, toolName)) {
    return { decision: "deny", reason: "mock backend enforced toolDenylist/toolAllowlist" };
  }
  const params = {
    requestId: `perm-${++permissionSeq}`,
    sessionId: options.sessionId || session.id,
    ...(options.omitTurnId
      ? {}
      : { turnId: options.turnId !== undefined ? options.turnId : session.currentTurnId }),
    toolName,
    input,
    reason: "mock permission request",
    riskLevel: options.riskLevel || "low",
    options: [
      { id: "allow-once", kind: "allow_once", label: "Allow once" },
      { id: "reject", kind: "reject_once", label: "Reject" },
    ],
  };
  const res = await requestFromServer("interaction/requestPermission", params);
  return res.error ? { error: res.error } : res.result;
}

function validatePreferences(result) {
  if (!result || typeof result !== "object") return "result must be an object";
  if (typeof result.nativeSearchEnhancementsEnabled !== "boolean") {
    return "nativeSearchEnhancementsEnabled must be a boolean";
  }
  return null;
}

function validateReplyLanguage(result) {
  if (!result || typeof result !== "object") return "result must be an object";
  const keys = Object.keys(result);
  if (keys.some((key) => key !== "language")) {
    return `readReplyLanguage returned unrecognized keys: ${keys.join(", ")}`;
  }
  if (!Object.prototype.hasOwnProperty.call(result, "language")) {
    return "readReplyLanguage must return a language key";
  }
  if (result.language !== null && typeof result.language !== "string") {
    return "readReplyLanguage language must be a string or null";
  }
  return null;
}

async function runCallbacksTurn(session, turn) {
  const prefs = await requestFromServer(
    "session/requestRuntimePreferences",
    { sessionId: session.id },
    validatePreferences
  );
  const lang = await requestFromServer(
    "session/readReplyLanguage",
    { sessionId: session.id },
    validateReplyLanguage
  );
  const auth = await requestFromServer("interaction/requestOfficialMcpAuthHeaders", {
    sessionId: session.id,
  });
  const readDecision = await askPermission(session, "Read", { path: "src/app.js" });
  const writeDecision = await askPermission(session, "Write", { file_path: "src/app.js" });
  const bashDecision = await askPermission(session, "Bash", { command: "rm -rf build" });
  const unknown = await requestFromServer("interaction/requestUserInput", {
    sessionId: session.id,
    question: "proceed?",
  });

  const text = `CALLBACKS_RESULT:${JSON.stringify({
    prefs: prefs.result,
    lang: lang.result,
    auth: auth.result,
    read: readDecision,
    write: writeDecision,
    bash: bashDecision,
    unknownError: unknown.error,
    createDenylist: session.toolDenylist,
    createAllowlist: session.toolAllowlist,
    sendDenylist: session.sendToolDenylist,
    sendAllowlist: session.sendToolAllowlist,
    createMode: session.mode,
    protocolViolations,
  })}`;
  completeTurn(session, [{ type: "text", text }], {
    tokens: { input: 10, output: 5 },
  }, turn);
}

async function runPermissionBindingTurn(session, turn) {
  const wrongSession = await askPermission(session, "Read", { path: "src/app.js" }, {
    sessionId: "wrong-session",
  });
  const wrongTurn = await askPermission(session, "Read", { path: "src/app.js" }, {
    turnId: "turn-from-another-session",
  });
  const missingTurn = await askPermission(session, "Read", { path: "src/app.js" }, {
    omitTurnId: true,
    bypassDeny: true,
  });
  const sensitiveRead = await askPermission(session, "Read", { path: ".env" }, {
    bypassDeny: true,
  });
  const safeRead = await askPermission(session, "Read", { path: "src/app.js" }, {
    bypassDeny: true,
  });
  const writeAttempt = await askPermission(session, "Write", { file_path: "src/app.js" }, {
    bypassDeny: true,
  });
  const text = `PERMISSION_BINDING_RESULT:${JSON.stringify({
    wrongSession,
    wrongTurn,
    missingTurn,
    sensitiveRead,
    safeRead,
    writeAttempt,
  })}`;
  completeTurn(session, [{ type: "text", text }], {}, turn);
}

async function runPathDenyTurn(session, turn) {
  const forbidden = await askPermission(session, "Write", {
    file_path: "secret/secret.txt",
  });
  const allowed = await askPermission(session, "Write", {
    file_path: "src/ok.js",
  });
  const targetedEdit = await askPermission(session, "Edit", {
    file_path: "src/inside.js",
    old_string: "a",
    new_string: "b",
  });
  const noPath = await askPermission(session, "Bash", { command: "npm test" });
  const text = `PATH_RESULT:${JSON.stringify({
    forbidden,
    allowed,
    targetedEdit,
    noPath,
    mode: session.mode,
    sendDenylist: session.sendToolDenylist,
    sendAllowlist: session.sendToolAllowlist,
  })}`;
  completeTurn(session, [{ type: "text", text }], {}, turn);
}

function runHugeBadVerdictTurn(session, turn) {
  const verdict = {
    verdict: "ACCEPTED",
    summary: `denylist=${JSON.stringify(
      session.toolDenylist
    )} ${"A".repeat(130_000)} TAIL_SENTINEL_130K`,
    commands_run: [],
    findings: [
      {
        severity: "critical",
        file: "a.js",
        line_start: 1,
        line_end: 2,
        evidence: "mock blocking bug",
        fix: "fix it",
      },
    ],
    unverified: [],
  };

  const parts = [];
  for (let i = 0; i < 16; i += 1) {
    parts.push({
      type: "tool",
      callId: `t-${i}`,
      tool: `tool ${i}`,
      kind: "read",
      state: {
        status: i === 3 ? "failed" : "completed",
        input: { path: `src/f${i}.js` },
        ...(i === 3 ? { error: "mock tool failure" } : {}),
      },
    });
  }
  parts.push({ type: "text", text: JSON.stringify(verdict) });

  completeTurn(session, parts, {
    tokens: { input: 100, cachedInput: 20, output: 50 },
    cost: 0.42,
    model: {
      providerId: "zcode",
      modelId: "glm-5",
      options: { reasoningLevel: "low" },
    },
  }, turn);
}

function runSeedHistoryTurn(session, turn) {
  const turnId = currentTurnId(session, turn);
  session.messages.push({
    id: nextMessageId(),
    role: "assistant",
    parts: [{ type: "text", text: "VISIBLE_OLD_HISTORY" }],
    info: { turnId },
  });
  session.messages.push({
    id: nextMessageId(),
    role: "assistant",
    parts: [{ type: "text", text: "HIDDEN_OLD_SECRET" }],
    info: { turnId },
    hiddenFromBackward: true,
  });
  session.revision += 1;
  session.historySeeded = true;
  notify("state.updated", {
    sessionId: session.id,
    turnId,
    revision: session.revision,
    reason: "prompt_completed",
  });
}

function sendSessionEvent(session, turn, type, payload) {
  eventSeq += 1;
  notify("session/event", {
    eventId: `event-${eventSeq}`,
    type,
    seq: eventSeq,
    sessionId: session.id,
    turnId: currentTurnId(session, turn),
    deliveryKind: "desktop-continuous",
    payload,
  });
}

async function runEventEnvelopeTurn(session, turn, textOnly = false) {
  sendSessionEvent(
    session,
    turn,
    "model.streaming",
    textOnly
      ? { text: "EVENT_STREAM_TEXT" }
      : { kind: "text-delta", text: "EVENT_IGNORED_BY_MESSAGE" }
  );
  sendSessionEvent(session, turn, "tool.updated", {
    kind: "tool-call",
    toolCallId: "real-call-1",
    toolName: "Read",
    status: "completed",
    input: { path: "src/event.js" },
  });
  await delay(15);
  if (textOnly) {
    completeTurn(session, [], {}, turn);
  } else {
    completeTurn(session, [{ type: "text", text: "ENVELOPE_DONE" }], {}, turn);
  }
}

async function runTurn(session, content, turn) {
  const text = String(content || "");
  if (text.includes("TIMEOUT_TURN")) {
    // Intentionally never completes. session/stop returns without a terminal
    // state event, forcing the client to dispose the unconfirmed worker.
    return;
  }
  if (text.includes("BACKEND_STOP_TURN")) {
    // Simulate an external/server-side stop: the backend terminates the turn
    // on its own without a local session/stop request.
    await delay(10);
    const turnId = currentTurnId(session, turn);
    session.revision += 1;
    notify("state.updated", {
      sessionId: session.id,
      ...(turnId ? { turnId } : {}),
      revision: session.revision,
      reason: "prompt_stopped",
    });
    return;
  }
  if (text.includes("STALE_SLOW_TURN")) {
    session.stopDelayMs = 2500;
    await delay(1500);
    completeTurn(session, [{ type: "text", text: `SLOW_DONE:${session.id}` }], {}, turn);
    return;
  }
  if (text.includes("PREACK_STALE_TURN")) {
    await delay(80);
    completeTurn(session, [{ type: "text", text: "PREACK_DONE" }], {}, turn);
    return;
  }
  if (text.includes("CLEAN_STOP_TURN")) {
    await new Promise((resolve) => {
      session.cleanStopResolver = resolve;
    });
    return;
  }
  if (text.includes("FAIL_TURN")) {
    failTurn(session, "simulated prompt failure", turn);
    return;
  }
  if (text.includes("STRUCTURED_ERROR")) {
    failTurn(session, "structured error", turn, {
      name: "APIError",
      data: {
        message: "insufficient quota for this account",
        statusCode: 429,
        code: "insufficient_quota",
      },
    });
    return;
  }
  if (text.includes("CALLBACKS")) {
    await runCallbacksTurn(session, turn);
    return;
  }
  if (text.includes("PERMISSION_BINDING")) {
    await runPermissionBindingTurn(session, turn);
    return;
  }
  if (text.includes("PATH_DENY")) {
    await runPathDenyTurn(session, turn);
    return;
  }
  if (text.includes("HUGE_BAD_VERDICT")) {
    runHugeBadVerdictTurn(session, turn);
    return;
  }
  if (text.includes("SEED_HISTORY")) {
    runSeedHistoryTurn(session, turn);
    return;
  }
  if (text.includes("EVENT_TEXT_ONLY")) {
    await runEventEnvelopeTurn(session, turn, true);
    return;
  }
  if (text.includes("EVENT_ENVELOPE")) {
    await runEventEnvelopeTurn(session, turn, false);
    return;
  }
  if (text.includes("CACHE_TOKENS")) {
    completeTurn(session, [{ type: "text", text: "CACHE_TOKENS_DONE" }], {
      tokens: { input: 10, output: 5, cache: { read: 7, write: 3 } },
    }, turn);
    return;
  }
  if (text.includes("SLOW_TURN")) {
    await delay(250);
    completeTurn(session, [{ type: "text", text: `SLOW_DONE:${session.id}` }], {}, turn);
    return;
  }
  completeTurn(
    session,
    [
      {
        type: "text",
        text: `ECHO:${text}:${session.id}:model=${session.model.providerId}/${
          session.model.modelId
        }:thought=${session.thoughtLevel}:mode=${session.mode}:builtin=${
          process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || "none"
        }`,
      },
    ],
    {
      tokens: { input: 7, output: 3 },
      model: {
        providerId: session.model.providerId,
        modelId: session.model.modelId,
        options: { reasoningLevel: session.thoughtLevel },
      },
    },
    turn
  );
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = String(line || "").trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") return;

  // Real ZCode rejects any inbound NDJSON carrying a jsonrpc key.
  if (Object.prototype.hasOwnProperty.call(msg, "jsonrpc")) {
    replyError(msg.id, -32600, "jsonrpc field is not supported by ZCode app-server");
    return;
  }

  // Client reply to a server->client RPC request.
  if (msg.id !== undefined && msg.method === undefined) {
    const entry = pendingServer.get(msg.id);
    if (entry) {
      pendingServer.delete(msg.id);
      if (entry.validate) {
        const violation = entry.validate(msg.result);
        if (violation) recordViolation(entry.method, violation);
      }
      entry.resolve(msg);
    }
    return;
  }

  const params = msg.params || {};

  if (msg.method === "runtime/capabilities") {
    reply(msg.id, {
      protocolVersion: "0.18.0",
      serverName: "mock-zcode-app-server",
      argv: process.argv.slice(2),
      builtinConfigEnv: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || null,
    });
    return;
  }

  if (msg.method === "session/create") {
    const session = newSession(params);
    reply(msg.id, snapshot(session));
    return;
  }

  if (msg.method === "session/resume") {
    const requested = String(params.sessionId);
    if (requested.startsWith("expired")) {
      replyError(msg.id, -32004, `unknown session '${requested}'`);
      return;
    }
    if (requested.startsWith("runtimeNotReady")) {
      replyError(msg.id, -32004, "runtime not ready", {
        code: "runtimeNotReady",
        message: "runtime not ready, retry shortly",
      });
      return;
    }
    let session = sessions.get(requested);
    if (!session) {
      session = newSession({ ...params, workspace: params.workspace });
      sessions.delete(session.id);
      session.id = requested;
      sessions.set(session.id, session);
    } else {
      // Resume may reload the effective tool policy for a cached session.
      if (Object.prototype.hasOwnProperty.call(params, "toolDenylist")) {
        session.toolDenylist = Array.isArray(params.toolDenylist)
          ? [...params.toolDenylist]
          : null;
      }
      if (Object.prototype.hasOwnProperty.call(params, "toolAllowlist")) {
        session.toolAllowlist = Array.isArray(params.toolAllowlist)
          ? [...params.toolAllowlist]
          : null;
      }
    }
    const finishResume = () => reply(msg.id, snapshot(session));
    if (requested.startsWith("slow-resume-")) {
      setTimeout(finishResume, 250);
      return;
    }
    finishResume();
    return;
  }

  if (msg.method === "session/subscribe") {
    reply(msg.id, { subscribed: true });
    return;
  }

  if (msg.method === "session/read") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(msg.id, -32004, `unknown session '${params.sessionId}'`);
      return;
    }
    reply(msg.id, snapshot(session));
    return;
  }

  if (msg.method === "session/setMode") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(msg.id, -32004, `unknown session '${params.sessionId}'`);
      return;
    }
    if (session.failSetMode) {
      replyError(msg.id, -32000, "mode switch rejected by mock");
      return;
    }
    if (params.mode !== "build" && params.mode !== "yolo") {
      replyError(msg.id, -32602, `unsupported mode '${params.mode}'`);
      return;
    }
    session.mode = params.mode;
    reply(msg.id, snapshot(session));
    return;
  }

  if (msg.method === "session/setModel") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(msg.id, -32004, `unknown session '${params.sessionId}'`);
      return;
    }
    session.model = {
      providerId: params.model?.providerId || session.model.providerId,
      modelId: params.model?.modelId || session.model.modelId,
    };
    reply(msg.id, snapshot(session));
    return;
  }

  if (msg.method === "session/setThoughtLevel") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(msg.id, -32004, `unknown session '${params.sessionId}'`);
      return;
    }
    session.thoughtLevel = params.thoughtLevel;
    reply(msg.id, snapshot(session));
    return;
  }

  if (msg.method === "session/messages") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(msg.id, -32004, `unknown session '${params.sessionId}'`);
      return;
    }
    let list = session.messages;
    if (params.afterMessageId) {
      const idx = list.findIndex(
        (m) => m.id === params.afterMessageId || m.messageId === params.afterMessageId
      );
      if (idx !== -1) list = list.slice(idx + 1);
    }
    if (params.direction === "backward") {
      list = list.filter((m) => !m.hiddenFromBackward);
      const limit = Number(params.limit) > 0 ? Number(params.limit) : 1;
      list = list.slice(-limit);
    }
    reply(msg.id, { messages: list });
    return;
  }

  if (msg.method === "session/send") {
    // Match real zcode.cjs' strict schema: session/send only accepts
    // toolDenylist. Sending toolAllowlist here is an invalid-params error.
    const allowedSendKeys = new Set(["sessionId", "content", "toolDenylist"]);
    const unknownKeys = Object.keys(params).filter((key) => !allowedSendKeys.has(key));
    if (unknownKeys.length > 0) {
      replyError(
        msg.id,
        -32602,
        `session/send does not support parameter(s): ${unknownKeys.join(", ")}`
      );
      return;
    }
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(msg.id, -32004, `unknown session '${params.sessionId}'`);
      return;
    }
    if (String(params.content || "").includes("PREACK_STALE_TURN")) {
      // Deliberately emit a stale terminal event before the send response.
      notify("state.updated", {
        sessionId: session.id,
        revision: session.revision,
        reason: "prompt_completed",
      });
    }
    session.stopped = false;
    session.sendToolDenylist = Array.isArray(params.toolDenylist)
      ? [...params.toolDenylist]
      : null;
    session.sendToolAllowlist = null;
    const turn = { turnId: `turn-${++session.turnSeq}` };
    session.currentTurnId = turn.turnId;
    reply(msg.id, {
      accepted: true,
      sessionId: session.id,
      stateRevision: session.revision,
      turnId: turn.turnId,
    });
    setTimeout(() => {
      runTurn(session, params.content, turn).catch((err) => {
        failTurn(session, String(err?.message || err), turn);
      });
    }, 10);
    return;
  }

  if (msg.method === "session/stop") {
    const session = sessions.get(params.sessionId);
    if (session) session.stopped = true;
    if (session?.cleanStopResolver) {
      const resolve = session.cleanStopResolver;
      session.cleanStopResolver = null;
      session.revision += 1;
      notify("state.updated", {
        sessionId: session.id,
        turnId: session.currentTurnId,
        revision: session.revision,
        reason: "prompt_completed",
      });
      resolve();
    }
    if (session?.stopDelayMs > 0) {
      const delayMs = session.stopDelayMs;
      session.stopDelayMs = 0;
      setTimeout(() => reply(msg.id, { stopped: true }), delayMs);
      return;
    }
    reply(msg.id, { stopped: true });
    return;
  }

  if (msg.method === "session/close") {
    sessions.delete(params.sessionId);
    reply(msg.id, { closed: true });
    return;
  }

  // Intentionally never reply; used to prove dispose() clears pending RPCs.
  if (msg.method === "debug/hang") {
    return;
  }

  replyError(msg.id, -32601, `mock unsupported method: ${msg.method}`);
});
