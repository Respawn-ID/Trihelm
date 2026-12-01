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
const pendingServer = new Map();

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function reply(id, result) {
  send({ id, result });
}

function replyError(id, code, message) {
  send({ id, error: { code, message } });
}

function notify(method, params) {
  send({ method, params });
}

function requestFromServer(method, params) {
  return new Promise((resolve) => {
    const id = `srv-${++serverReqSeq}`;
    pendingServer.set(id, resolve);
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
    session: { sessionId: session.id },
    settings: {
      mode: session.mode,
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

function newSession(mode, toolDenylist) {
  const session = {
    id: `${process.pid}-${++sessionSeq}`,
    mode: mode || "guarded",
    model: { providerId: "zcode", modelId: "glm-5" },
    thoughtLevel: "low",
    toolDenylist: Array.isArray(toolDenylist) ? toolDenylist : null,
    messages: [],
    stopped: false,
  };
  sessions.set(session.id, session);
  return session;
}

function nextMessageId() {
  messageSeq += 1;
  return `msg-${messageSeq}`;
}

function completeTurn(session, parts, info) {
  session.messages.push({
    id: nextMessageId(),
    role: "assistant",
    parts,
    info: info || {},
  });
  notify("state.updated", { sessionId: session.id, reason: "prompt_completed" });
}

function failTurn(session, message) {
  session.messages.push({
    id: nextMessageId(),
    role: "assistant",
    parts: [],
    info: { error: { message } },
  });
  notify("state.updated", {
    sessionId: session.id,
    reason: "prompt_failed",
    error: { message },
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function askPermission(sessionId, toolName, input, riskLevel = "low") {
  const res = await requestFromServer("interaction/requestPermission", {
    requestId: `perm-${++permissionSeq}`,
    sessionId,
    toolName,
    input,
    reason: "mock permission request",
    riskLevel,
    options: [
      { id: "allow-once", kind: "allow_once", label: "Allow once" },
      { id: "reject", kind: "reject_once", label: "Reject" },
    ],
  });
  return res.error ? { error: res.error } : res.result;
}

async function runCallbacksTurn(session) {
  const prefs = await requestFromServer("session/requestRuntimePreferences", {
    sessionId: session.id,
  });
  const lang = await requestFromServer("session/readReplyLanguage", {
    sessionId: session.id,
  });
  const auth = await requestFromServer("interaction/requestOfficialMcpAuthHeaders", {
    sessionId: session.id,
  });
  const readDecision = await askPermission(session.id, "Read", { path: "src/app.js" });
  const writeDecision = await askPermission(session.id, "Write", { file_path: "src/app.js" });
  const bashDecision = await askPermission(session.id, "Bash", { command: "rm -rf build" });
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
    createMode: session.mode,
  })}`;
  completeTurn(session, [{ type: "text", text }], {
    tokens: { input: 10, output: 5 },
  });
}

async function runPathDenyTurn(session) {
  const forbidden = await askPermission(session.id, "Write", {
    file_path: "secret/secret.txt",
  });
  const allowed = await askPermission(session.id, "Write", {
    file_path: "src/ok.js",
  });
  const noPath = await askPermission(session.id, "Bash", { command: "npm test" });
  const text = `PATH_RESULT:${JSON.stringify({
    forbidden,
    allowed,
    noPath,
    mode: session.mode,
  })}`;
  completeTurn(session, [{ type: "text", text }], {});
}

function runHugeBadVerdictTurn(session) {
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
  });
}

async function runTurn(session, content) {
  const text = String(content || "");
  if (text.includes("TIMEOUT_TURN")) {
    // Intentionally never complete; the client must time out and send session/stop.
    return;
  }
  if (text.includes("FAIL_TURN")) {
    failTurn(session, "simulated prompt failure");
    return;
  }
  if (text.includes("CALLBACKS")) {
    await runCallbacksTurn(session);
    return;
  }
  if (text.includes("PATH_DENY")) {
    await runPathDenyTurn(session);
    return;
  }
  if (text.includes("HUGE_BAD_VERDICT")) {
    runHugeBadVerdictTurn(session);
    return;
  }
  if (text.includes("SLOW_TURN")) {
    await delay(250);
    completeTurn(session, [{ type: "text", text: `SLOW_DONE:${session.id}` }], {});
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
    }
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

  // Client reply to a server->client RPC request.
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingServer.get(msg.id);
    if (resolve) {
      pendingServer.delete(msg.id);
      resolve(msg);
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
    const session = newSession(params.mode, params.toolDenylist);
    reply(msg.id, snapshot(session));
    return;
  }

  if (msg.method === "session/resume") {
    const requested = params.sessionId;
    if (String(requested).startsWith("expired")) {
      replyError(msg.id, -32004, `unknown session '${requested}'`);
      return;
    }
    let session = sessions.get(requested);
    if (!session) {
      session = newSession(params.mode || "guarded", null);
      sessions.delete(session.id);
      session.id = String(requested);
      sessions.set(session.id, session);
    }
    reply(msg.id, snapshot(session));
    return;
  }

  if (msg.method === "session/subscribe") {
    reply(msg.id, { subscribed: true });
    return;
  }

  if (msg.method === "session/setMode") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(msg.id, -32004, `unknown session '${params.sessionId}'`);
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
      const limit = Number(params.limit) > 0 ? Number(params.limit) : 1;
      list = list.slice(-limit);
    }
    reply(msg.id, { messages: list });
    return;
  }

  if (msg.method === "session/send") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(msg.id, -32004, `unknown session '${params.sessionId}'`);
      return;
    }
    reply(msg.id, { accepted: true, messageId: `pending-${session.id}` });
    setTimeout(() => {
      runTurn(session, params.content).catch((err) => {
        failTurn(session, String(err?.message || err));
      });
    }, 10);
    return;
  }

  if (msg.method === "session/stop") {
    const session = sessions.get(params.sessionId);
    if (session) session.stopped = true;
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
