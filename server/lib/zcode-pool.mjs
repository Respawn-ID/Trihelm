import { spawn } from "node:child_process";
import readline from "node:readline";

import { isReadOnlyToolCall } from "./dsh-pool.mjs";
import { resolveZcodeBuiltinConfig, resolveZcodeSpawnSpec } from "./paths.mjs";
import { evaluatePathsAgainstScope, extractPathsFromToolCall } from "./scope.mjs";

const READ_ONLY_TOOL_NAMES = new Set([
  "read",
  "readfile",
  "read_file",
  "glob",
  "grep",
  "todoread",
  "todo_read",
  "ls",
  "list",
  "listdir",
  "list_dir",
  "view",
  "search",
]);

const READ_ONLY_DENYLIST = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

const INVALID_SESSION_RE =
  /session\s*(?:id\s*)?(?:not\s*found|unknown|invalid|expired|closed|does\s*not\s*exist)|(?:unknown|invalid|expired|missing|closed)\s+session/i;

const INVALID_SESSION_CODES = new Set([-32004, "-32004"]);

function createAbortError(message = "Aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isInvalidSessionError(err) {
  if (!err) return false;
  if (INVALID_SESSION_CODES.has(err.code)) return true;
  return INVALID_SESSION_RE.test(String(err.message || ""));
}

function stripRoutingPrefix(str) {
  return String(str || "")
    .trim()
    .replace(/^(auto|routing|default)\//i, "");
}

function foldModelToken(str) {
  return stripRoutingPrefix(str)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function foldModelWithoutVersion(str) {
  return stripRoutingPrefix(str)
    .toLowerCase()
    .replace(/v\d+(?:\.\d+)*/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

function modelEntryKey(entry) {
  const providerId = entry?.ref?.providerId ? String(entry.ref.providerId) : "";
  const modelId = entry?.ref?.modelId ? String(entry.ref.modelId) : "";
  if (!modelId) return null;
  return providerId ? `${providerId}/${modelId}` : modelId;
}

function scoreModelId(reqModel, entry) {
  const modelId = String(entry?.ref?.modelId || "");
  const label = String(entry?.label || "");
  const reqRaw = String(reqModel || "").trim().toLowerCase();
  const reqStripped = stripRoutingPrefix(reqRaw).toLowerCase();
  const reqFold = foldModelToken(reqModel);

  const modelIdRaw = modelId.toLowerCase();
  const modelIdStripped = stripRoutingPrefix(modelIdRaw).toLowerCase();
  const modelIdFold = foldModelToken(modelId);
  const labelFold = foldModelToken(label);

  if (reqRaw && reqRaw === modelIdRaw) return 4;
  if (reqStripped && (reqStripped === modelIdStripped || reqStripped === modelIdRaw)) return 3;
  if (reqFold && (reqFold === modelIdFold || reqFold === labelFold)) return 3;
  if (reqFold && (modelIdFold.includes(reqFold) || labelFold.includes(reqFold))) return 2;

  const reqNoVer = foldModelWithoutVersion(reqModel);
  const modelNoVer = foldModelWithoutVersion(modelId);
  const labelNoVer = foldModelWithoutVersion(label);
  if (
    reqNoVer &&
    reqNoVer.length >= 5 &&
    (reqNoVer === modelNoVer || reqNoVer === labelNoVer)
  ) {
    return 1;
  }
  return 0;
}

function providerMatches(reqProvider, entry) {
  if (!reqProvider) return true;
  const target = String(reqProvider).trim().toLowerCase();
  if (!target) return true;
  const providerId = String(entry?.ref?.providerId || "").toLowerCase();
  const providerLabel = String(entry?.providerLabel || "").toLowerCase();
  return providerId === target || providerLabel === target;
}

/**
 * Resolves a requested ZCode provider/model against the live `session/create`
 * (or `session/resume`) `settings.model.available` entries. Omitting both
 * provider and model inherits the current ZCode default; exact names, routing
 * prefixes (e.g. `auto/glm-5`) and folded fuzzy names all resolve.
 */
export function resolveZcodeModelOption(
  availableModels,
  provider,
  model,
  defaultProvider,
  defaultModel
) {
  const reqProvider = provider ? String(provider).trim() : "";
  let reqModel = model ? String(model).trim() : "";
  const curProvider = defaultProvider ? String(defaultProvider).trim() : "";
  const curModel = defaultModel ? String(defaultModel).trim() : "";
  const currentKey = curProvider && curModel ? `${curProvider}/${curModel}` : null;

  if (!reqProvider && !reqModel) {
    if (currentKey) {
      return {
        value: currentKey,
        ref: { providerId: curProvider, modelId: curModel },
        needsSwitch: false,
        matched: true,
        note: null,
      };
    }
    return { value: null, ref: null, needsSwitch: false, matched: true, note: null };
  }

  // Accept a combined `provider/model` request when provider is omitted.
  let impliedProvider = reqProvider;
  if (
    !impliedProvider &&
    reqModel.includes("/") &&
    !/^(auto|routing|default)\//i.test(reqModel)
  ) {
    const slash = reqModel.indexOf("/");
    impliedProvider = reqModel.slice(0, slash).trim();
    reqModel = reqModel.slice(slash + 1).trim();
  }

  const entries = (Array.isArray(availableModels) ? availableModels : []).filter(
    (entry) => entry && entry.ref && entry.ref.modelId
  );

  if (entries.length === 0) {
    if (impliedProvider && reqModel) {
      const ref = { providerId: impliedProvider, modelId: reqModel };
      return {
        value: `${impliedProvider}/${reqModel}`,
        ref,
        needsSwitch: `${impliedProvider}/${reqModel}` !== currentKey,
        matched: true,
        note: null,
      };
    }
    if (reqModel) {
      const ref = { providerId: curProvider || null, modelId: reqModel };
      return {
        value: curProvider ? `${curProvider}/${reqModel}` : reqModel,
        ref,
        needsSwitch: (curProvider ? `${curProvider}/${reqModel}` : reqModel) !== currentKey,
        matched: true,
        note: null,
      };
    }
    if (currentKey) {
      return {
        value: currentKey,
        ref: { providerId: curProvider, modelId: curModel },
        needsSwitch: false,
        matched: true,
        note: null,
      };
    }
    return { value: null, ref: null, needsSwitch: false, matched: false, note: null };
  }

  const candidates = [];
  for (const entry of entries) {
    const modelScore = reqModel ? scoreModelId(reqModel, entry) : 2;
    if (reqModel && modelScore <= 0) continue;
    const pMatch = providerMatches(impliedProvider, entry);
    if (!reqModel && !pMatch) continue;
    const key = modelEntryKey(entry);
    candidates.push({
      entry,
      key,
      modelScore,
      providerMatch: pMatch,
      isCurrent: key === currentKey,
    });
  }

  if (candidates.length === 0) {
    if (currentKey) {
      return {
        value: currentKey,
        ref: { providerId: curProvider, modelId: curModel },
        needsSwitch: false,
        matched: false,
        note: `Requested model '${impliedProvider ? `${impliedProvider}/` : ""}${reqModel}' was not found in ZCode options; kept current default ${currentKey}.`,
      };
    }
    return {
      value: null,
      ref: null,
      needsSwitch: false,
      matched: false,
      note: `Requested model '${impliedProvider ? `${impliedProvider}/` : ""}${reqModel}' was not found in ZCode options.`,
    };
  }

  candidates.sort((a, b) => {
    if (a.providerMatch !== b.providerMatch) return a.providerMatch ? -1 : 1;
    if (a.modelScore !== b.modelScore) return b.modelScore - a.modelScore;
    if (a.isCurrent !== b.isCurrent) return b.isCurrent - a.isCurrent;
    return 0;
  });

  const best = candidates[0];
  const note =
    impliedProvider && !best.providerMatch
      ? `Provider '${impliedProvider}' unavailable on this ZCode; auto-mapped to ${best.key}.`
      : null;

  return {
    value: best.key,
    ref: {
      providerId: best.entry.ref.providerId ? String(best.entry.ref.providerId) : null,
      modelId: String(best.entry.ref.modelId),
    },
    needsSwitch: best.key !== currentKey,
    matched: true,
    note,
  };
}

function pickTextPart(parts) {
  const texts = (Array.isArray(parts) ? parts : []).filter(
    (part) => part && part.type === "text" && typeof part.text === "string"
  );
  const real = texts.filter((part) => !part.ignored && !part.synthetic);
  const chosen = real.length > 0 ? real : texts;
  return chosen.map((part) => part.text).join("");
}

function extractMessageArray(result) {
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== "object") return [];
  for (const key of ["messages", "items", "data"]) {
    if (Array.isArray(result[key])) return result[key];
  }
  return [];
}

function messageIdOf(message) {
  if (!message || typeof message !== "object") return null;
  return (
    message.messageId ||
    message.id ||
    message.info?.messageId ||
    message.info?.id ||
    null
  );
}

function normalizeUsage(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const input = Number(
    tokens.input_tokens ?? tokens.inputTokens ?? tokens.input ?? tokens.prompt_tokens ?? 0
  );
  const cached = Number(
    tokens.cached_input_tokens ??
      tokens.cachedInputTokens ??
      tokens.cachedInput ??
      tokens.cached_tokens ??
      0
  );
  const output = Number(
    tokens.output_tokens ?? tokens.outputTokens ?? tokens.output ?? tokens.completion_tokens ?? 0
  );
  const total = Number(tokens.total_tokens ?? tokens.totalTokens ?? tokens.total ?? 0);
  if (![input, cached, output, total].some((n) => Number.isFinite(n) && n > 0)) return null;
  return {
    input_tokens: Number.isFinite(input) ? input : 0,
    cached_input_tokens: Number.isFinite(cached) ? cached : 0,
    output_tokens: Number.isFinite(output) ? output : 0,
    ...(Number.isFinite(total) && total > 0 ? { total_tokens: total } : {}),
  };
}

export class ZcodeAppServerClient {
  constructor({
    zcodeBin,
    zcodeBuiltinConfig = null,
    defaultSyncTimeoutMs = 150_000,
    resolveCwd,
    resolveTimeoutMs,
    truncate,
    log = () => {},
    workerId = "zcode-1",
    onExit = null,
    env = process.env,
  }) {
    this.zcodeBin = zcodeBin;
    this.zcodeBuiltinConfig =
      zcodeBuiltinConfig || resolveZcodeBuiltinConfig(zcodeBin) || null;
    this.defaultSyncTimeoutMs = defaultSyncTimeoutMs;
    this.resolveCwd = resolveCwd;
    this.resolveTimeoutMs = resolveTimeoutMs;
    this.truncate = truncate;
    this.log = log;
    this.workerId = workerId;
    this.onExit = onExit;
    this.env = env || process.env;

    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.initPromise = null;
    this.capabilities = null;
    this.stderrTail = [];
    this.activeTurn = null;
    this.sessionSnapshots = new Map();
    this.queue = Promise.resolve();
  }

  isRunning() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  buildEnv() {
    const env = { ...this.env };
    if (this.zcodeBuiltinConfig) {
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = this.zcodeBuiltinConfig;
    }
    return env;
  }

  async ensureStarted() {
    if (this.proc && !this.proc.killed && this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      const spec = resolveZcodeSpawnSpec(this.zcodeBin);
      const proc = spawn(spec.command, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: this.buildEnv(),
      });
      this.proc = proc;
      this.stderrTail = [];

      proc.stderr.on("data", (chunk) => {
        const text = chunk.toString();
        this.stderrTail.push(text);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      });

      this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      const lineReader = this.rl;
      this.rl.on("line", (line) => this.handleLine(line));

      proc.on("exit", (code, signal) => {
        if (this.proc !== proc) return;
        this.log(`[${this.workerId}] zcode app-server exited (code=${code}, signal=${signal})`);
        const err = new Error(
          `zcode app-server process exited unexpectedly (code=${code}, signal=${signal}). stderr: ${this.stderrTail
            .join("")
            .slice(-1500)}`
        );
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(err);
        }
        this.pending.clear();
        const activeTurn = this.activeTurn;
        if (activeTurn?.completion && !activeTurn.completion.settled) {
          activeTurn.completion.reject(err);
        }
        this.proc = null;
        this.rl = null;
        this.initPromise = null;
        this.capabilities = null;
        this.activeTurn = null;
        this.sessionSnapshots.clear();
        if (this.onExit) this.onExit(this.workerId);
      });

      proc.on("error", (err) => {
        if (this.proc !== proc) return;
        this.log(`[${this.workerId}] zcode app-server spawn error: ${err.message}`);
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(err);
        }
        this.pending.clear();
        const activeTurn = this.activeTurn;
        if (activeTurn?.completion && !activeTurn.completion.settled) {
          activeTurn.completion.reject(err);
        }
        this.proc = null;
        this.rl = null;
        this.initPromise = null;
        this.capabilities = null;
        this.sessionSnapshots.clear();
      });

      try {
        const caps = await this.request("runtime/capabilities", {}, 30_000);
        this.capabilities = caps || {};
        return this.capabilities;
      } catch (err) {
        // A failed handshake must not leak the spawned process on the next retry.
        if (this.proc === proc) {
          this.proc = null;
          this.rl = null;
          this.initPromise = null;
          this.capabilities = null;
          this.sessionSnapshots.clear();
          try {
            lineReader.removeAllListeners();
            lineReader.close();
          } catch {}
          try {
            proc.removeAllListeners();
            proc.stderr?.removeAllListeners();
            proc.stdout?.removeAllListeners();
            if (!proc.killed) proc.kill("SIGTERM");
          } catch {}
        }
        throw err;
      }
    })();

    try {
      return await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  sendRaw(obj) {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error("zcode app-server process is not running.");
    }
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  request(method, params = {}, timeoutMs = this.defaultSyncTimeoutMs, signal = null) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError("Job cancelled"));
        return;
      }

      const id = `${this.workerId}-req-${this.nextId++}`;
      const cleanupListeners = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        this.pending.delete(id);
        cleanupListeners();
        reject(createAbortError("Job cancelled"));
      };

      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanupListeners();
        reject(new Error(`zcode app-server request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (val) => {
          cleanupListeners();
          resolve(val);
        },
        reject: (err) => {
          cleanupListeners();
          reject(err);
        },
        timer,
        method,
      });

      try {
        this.sendRaw({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        cleanupListeners();
        reject(err);
      }
    });
  }

  handleLine(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.log(`[${this.workerId}] Ignored non-JSON stdout from zcode app-server: ${trimmed.slice(0, 200)}`);
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(
          `zcode app-server error (${msg.error.code}): ${
            msg.error.message || JSON.stringify(msg.error)
          }`
        );
        if (msg.error.code !== undefined) err.code = msg.error.code;
        if (msg.error.data !== undefined) err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      this.handleIncomingRequest(msg);
      return;
    }

    if (msg.method !== undefined) {
      this.handleNotification(msg.method, msg.params || {});
    }
  }

  handleNotification(method, params) {
    if (method === "state.updated") {
      this.handleStateUpdated(params);
      return;
    }

    if (method === "session/event") {
      this.handleSessionEvent(params);
      const nested =
        params?.event || params?.update || params?.state || params?.payload || params;
      if (
        nested &&
        typeof nested === "object" &&
        (nested.reason === "prompt_completed" || nested.reason === "prompt_failed")
      ) {
        this.handleStateUpdated({
          ...nested,
          sessionId: nested.sessionId || params?.sessionId,
        });
      }
      return;
    }

    const state = params?.event || params?.update || params?.state || params;
    if (
      state &&
      typeof state === "object" &&
      (state.reason === "prompt_completed" || state.reason === "prompt_failed")
    ) {
      this.handleStateUpdated({
        ...state,
        sessionId: state.sessionId || params?.sessionId,
      });
    }
  }

  handleStateUpdated(params) {
    const turn = this.activeTurn;
    if (!turn || !turn.completion) return;
    if (!params || typeof params !== "object") return;
    const nestedState =
      params.state && typeof params.state === "object"
        ? params.state
        : params.data && typeof params.data === "object"
          ? params.data
          : null;
    const sessionId = params.sessionId || nestedState?.sessionId;
    if (sessionId && sessionId !== turn.sessionId) return;
    const reason =
      params.reason ||
      nestedState?.reason ||
      (typeof params.state === "string" ? params.state : null) ||
      params.status;
    if (reason !== "prompt_completed" && reason !== "prompt_failed") return;
    if (turn.completion.settled) return;
    turn.completion.resolve({
      reason,
      error: params.error || params.errorInfo || nestedState?.error || null,
      params,
    });
  }

  handleSessionEvent(params) {
    const turn = this.activeTurn;
    if (!turn || !params) return;
    if (params.sessionId && params.sessionId !== turn.sessionId) return;

    const event = params.event || params.update || params;
    const type = String(event?.type || event?.kind || params.type || "").toLowerCase();

    let text = "";
    if (typeof event?.text === "string") text = event.text;
    else if (typeof event?.delta === "string") text = event.delta;
    else if (typeof event?.textDelta === "string") text = event.textDelta;
    else if (typeof event?.content?.text === "string") text = event.content.text;
    else if (typeof event?.content === "string") text = event.content;

    if (
      text &&
      /(?:text|message|assistant|delta|thought|reasoning)/.test(type) &&
      !/tool/.test(type)
    ) {
      if (/thought|reasoning/.test(type)) {
        turn.thoughtChunks.push(text);
        turn.thoughtChars += text.length;
      } else {
        turn.textChunks.push(text);
        turn.textChars += text.length;
      }
      turn.lastActivity = `Streaming response (${turn.textChars} chars)`;
      this.emitActiveProgress(false);
      return;
    }

    if (/tool/.test(type)) {
      const id = event.toolCallId || event.callId || event.id || `tc-${turn.toolCalls.size + 1}`;
      const prev = turn.toolCalls.get(id) || {};
      turn.toolCalls.set(id, {
        toolCallId: id,
        title: event.tool || event.title || event.name || prev.title || "",
        kind: event.kind || prev.kind || "",
        status: event.state?.status || event.status || prev.status || "",
        input: event.state?.input || event.input || prev.input,
        error: event.state?.error || event.error || prev.error,
      });
      turn.lastActivity = `Tool: ${turn.toolCalls.get(id).title || id}`;
      this.emitActiveProgress(true);
      return;
    }

    if (event?.status || event?.state) {
      turn.lastActivity = String(event.status || event.state);
      this.emitActiveProgress(false);
    }
  }

  handleIncomingRequest(msg) {
    const method = msg.method;
    const params = msg.params || {};

    const replyResult = (result) => {
      try {
        this.sendRaw({ id: msg.id, result });
      } catch (err) {
        this.log(`[${this.workerId}] Failed to reply to ${method}: ${err.message}`);
      }
    };
    const replyError = (code, message) => {
      try {
        this.sendRaw({ id: msg.id, error: { code, message } });
      } catch (err) {
        this.log(`[${this.workerId}] Failed to reply error to ${method}: ${err.message}`);
      }
    };

    if (method === "session/requestRuntimePreferences") {
      replyResult({ nativeSearchEnhancementsEnabled: false, memoryEnabled: false });
      return;
    }

    if (method === "session/readReplyLanguage") {
      replyResult({ replyLanguage: "auto" });
      return;
    }

    if (method === "interaction/requestOfficialMcpAuthHeaders") {
      replyResult({ ok: false, reason: "official_auth_unavailable" });
      return;
    }

    if (method === "interaction/requestPermission") {
      const decision = this.evaluatePermission(params);
      replyResult(
        decision.allow
          ? { decision: "allow" }
          : { decision: "deny", reason: decision.reason }
      );
      return;
    }

    replyError(-32601, `Unsupported headless client callback: ${method}`);
  }

  evaluatePermission(params) {
    const turn = this.activeTurn;
    const toolName = String(params.toolName || params.tool || "unknown");
    const toolKey = toolName.trim().toLowerCase();
    const input = params.input || params.toolInput || params.arguments || null;
    const policy = turn?.permissionPolicy || "read_only";

    if (policy !== "allow_all") {
      const allow =
        READ_ONLY_TOOL_NAMES.has(toolKey) ||
        isReadOnlyToolCall({ name: toolName, title: toolName, input });
      if (allow) return { allow: true };
      const reason = `Blocked by read_only permission policy: ${toolName} is not a read-only tool`;
      this.recordDeniedAction(params, toolName, reason, input);
      return { allow: false, reason };
    }

    const scopeConfig = turn?.scopeConfig;
    const cwd = turn?.cwd;
    if (scopeConfig) {
      const paths = extractPathsFromToolCall(
        { name: toolName, title: toolName, input },
        cwd
      );
      const evaluation = evaluatePathsAgainstScope(scopeConfig, paths);
      if (!evaluation.allowed) {
        const reason = `Blocked by scope policy (${evaluation.reason}: ${evaluation.path} vs ${evaluation.matchedRule})`;
        this.recordDeniedAction(params, toolName, reason, input);
        return { allow: false, reason };
      }
    }

    return { allow: true };
  }

  recordDeniedAction(params, toolName, reason, input) {
    if (!this.activeTurn) return;
    this.activeTurn.deniedActions.push({
      toolName,
      title: toolName,
      kind: params?.riskLevel || "unknown",
      reason,
      riskLevel: params?.riskLevel || null,
      requestId: params?.requestId || null,
      input: input || undefined,
    });
    this.emitActiveProgress(true);
  }

  emitActiveProgress(force = false) {
    const turn = this.activeTurn;
    if (!turn || !turn.onProgress) return;
    const now = Date.now();
    if (!force && now - turn.lastEmit < 1000) return;
    turn.lastEmit = now;
    const calls = Array.from(turn.toolCalls.values());
    const latestTool = calls.length > 0 ? calls[calls.length - 1] : null;
    turn.onProgress({
      stage: "running",
      workerId: this.workerId,
      sessionId: turn.sessionId,
      activeModel: turn.activeModel,
      responseChars: turn.textChars,
      thoughtChars: turn.thoughtChars,
      toolCallCount: calls.length,
      latestTool: latestTool
        ? `${latestTool.title || latestTool.kind} (${latestTool.status || "running"})`
        : null,
      deniedCount: turn.deniedActions.length,
    });
  }

  enqueue(fn) {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  async runPrompt(
    args,
    {
      signal,
      onProgress,
      isAsync = false,
      scopeConfig = null,
      onSessionBound = null,
      onSessionInvalidated = null,
      sessionConfirmed = false,
    } = {}
  ) {
    return this.enqueue(async () => {
      if (signal?.aborted) {
        throw createAbortError("Job cancelled");
      }

      const prompt = args?.prompt;
      if (!prompt || typeof prompt !== "string") {
        throw new Error("`prompt` (string) is required.");
      }

      const cwd = this.resolveCwd(args.cwd);
      const permissionPolicy = args.permissionPolicy === "allow_all" ? "allow_all" : "read_only";
      const timeoutMs = this.resolveTimeoutMs(args, isAsync);
      const turnScopeConfig = scopeConfig || args.scopeConfig || null;
      const mode =
        permissionPolicy === "read_only" || turnScopeConfig?.hasExplicitScope
          ? "guarded"
          : "yolo";
      const workspace = { workspacePath: cwd, workspaceKey: cwd };

      if (onProgress) {
        onProgress({
          stage: "starting",
          workerId: this.workerId,
          lastActivity: "Connecting to zcode app-server",
        });
      }

      await this.ensureStarted();

      let sessionId = args.sessionId ? String(args.sessionId) : null;
      const resumingExisting = Boolean(sessionId);
      let createdNew = false;
      let confirmedSession = Boolean(sessionId && sessionConfirmed);
      let snapshot = sessionId ? this.sessionSnapshots.get(sessionId) || null : null;
      let modelSwitchWarning = null;
      let modeWarning = null;

      try {
        if (!sessionId) {
          const createParams = {
            workspace,
            mode,
            titleGenerationEnabled: false,
            persistence: "deferred",
            ...(permissionPolicy === "read_only" ? { toolDenylist: [...READ_ONLY_DENYLIST] } : {}),
          };
          const created = await this.request("session/create", createParams, 30_000, signal);
          sessionId = created?.session?.sessionId || created?.sessionId || null;
          if (!sessionId) {
            throw new Error(
              `zcode session/create returned no sessionId: ${JSON.stringify(created)}`
            );
          }
          snapshot = created;
          createdNew = true;
          confirmedSession = true;
          this.sessionSnapshots.set(sessionId, snapshot);
          if (onSessionBound) onSessionBound(sessionId);
        } else if (!this.sessionSnapshots.has(sessionId)) {
          try {
            snapshot = await this.request(
              "session/resume",
              { sessionId, workspace },
              30_000,
              signal
            );
          } catch (err) {
            if (isInvalidSessionError(err)) {
              if (onSessionInvalidated) onSessionInvalidated(sessionId);
              throw err;
            }
            throw err;
          }
          confirmedSession = true;
          this.sessionSnapshots.set(sessionId, snapshot || {});
          if (onSessionBound) onSessionBound(sessionId);
        } else {
          confirmedSession = true;
        }

        // Keep the requested mode aligned on resumed or pre-existing sessions.
        const currentMode = snapshot?.settings?.mode || snapshot?.mode || null;
        if (currentMode && currentMode !== mode) {
          try {
            await this.request(
              "session/setMode",
              { sessionId, mode },
              15_000,
              signal
            );
            if (snapshot && typeof snapshot === "object") {
              snapshot.settings = { ...(snapshot.settings || {}), mode };
            }
          } catch (err) {
            if (err.name === "AbortError") throw err;
            modeWarning = `Could not switch zcode session mode to ${mode} (${err.message}); continued with ${currentMode}.`;
            this.log(`[${this.workerId}] ${modeWarning}`);
          }
        }

        try {
          await this.request(
            "session/subscribe",
            { sessionId, deliveryKind: "desktop-continuous", includeSnapshot: false },
            15_000,
            signal
          );
        } catch (err) {
          if (err.name === "AbortError") throw err;
          this.log(`[${this.workerId}] session/subscribe warning: ${err.message}`);
        }

        const modelSettings = snapshot?.settings?.model || null;
        const available = Array.isArray(modelSettings?.available) ? modelSettings.available : [];
        const currentModel = modelSettings?.current || null;
        let activeModel = currentModel
          ? {
              providerId: currentModel.providerId || null,
              modelId: currentModel.modelId || null,
              reasoningLevel: currentModel.options?.reasoningLevel || null,
            }
          : null;

        const requestedProvider = args.provider || process.env.ZCODE_DEFAULT_PROVIDER || "";
        const requestedModel = args.model || process.env.ZCODE_DEFAULT_MODEL || "";
        if (requestedProvider || requestedModel) {
          const resolved = resolveZcodeModelOption(
            available,
            requestedProvider,
            requestedModel,
            currentModel?.providerId || null,
            currentModel?.modelId || null
          );
          if (resolved.note) {
            modelSwitchWarning = resolved.note;
            this.log(`[${this.workerId}] ${resolved.note}`);
          }
          if (resolved.needsSwitch && resolved.ref && resolved.ref.modelId) {
            try {
              const setRes = await this.request(
                "session/setModel",
                {
                  sessionId,
                  model: {
                    providerId: resolved.ref.providerId || undefined,
                    modelId: resolved.ref.modelId,
                  },
                  persistAsWorkspaceLastUsed: false,
                },
                15_000,
                signal
              );
              const updated =
                setRes?.settings?.model?.current || setRes?.model?.current || resolved.ref;
              activeModel = {
                providerId: updated.providerId || resolved.ref.providerId || null,
                modelId: updated.modelId || resolved.ref.modelId,
                reasoningLevel:
                  updated.options?.reasoningLevel || activeModel?.reasoningLevel || null,
              };
            } catch (err) {
              if (err.name === "AbortError") throw err;
              modelSwitchWarning = `Could not switch zcode model to ${resolved.value} (${err.message}); continued with ${
                activeModel?.modelId || "ZCode default"
              }.`;
              this.log(`[${this.workerId}] ${modelSwitchWarning}`);
            }
          }
        }

        if (args.reasoningEffort && String(args.reasoningEffort) !== "off") {
          const requestedLevel = String(args.reasoningEffort);
          let supportedLevels = null;
          if (activeModel?.modelId) {
            const entry = available.find(
              (item) =>
                item?.ref?.modelId === activeModel.modelId &&
                (!activeModel.providerId || item?.ref?.providerId === activeModel.providerId)
            );
            if (entry?.reasoning?.levels) {
              supportedLevels = entry.reasoning.levels
                .map((level) => String(level?.value || ""))
                .filter(Boolean);
            }
          }
          if (supportedLevels && supportedLevels.length > 0 && !supportedLevels.includes(requestedLevel)) {
            this.log(
              `[${this.workerId}] thoughtLevel '${requestedLevel}' unsupported (available: ${supportedLevels.join(
                ", "
              )}); skipping.`
            );
          } else {
            try {
              await this.request(
                "session/setThoughtLevel",
                {
                  sessionId,
                  thoughtLevel: requestedLevel,
                  persistAsWorkspaceLastUsed: false,
                },
                15_000,
                signal
              );
              if (activeModel) activeModel.reasoningLevel = requestedLevel;
              if (snapshot?.settings) snapshot.settings.thoughtLevel = requestedLevel;
            } catch (err) {
              if (err.name === "AbortError") throw err;
              this.log(`[${this.workerId}] session/setThoughtLevel warning: ${err.message}`);
            }
          }
        }

        let beforeMessageId = null;
        if (resumingExisting) {
          try {
            const beforeRes = await this.request(
              "session/messages",
              { sessionId, direction: "backward", limit: 1 },
              15_000,
              signal
            );
            const messages = extractMessageArray(beforeRes);
            beforeMessageId = messageIdOf(messages[messages.length - 1]);
          } catch (err) {
            if (err.name === "AbortError") throw err;
            this.log(`[${this.workerId}] session/messages snapshot warning: ${err.message}`);
          }
        }

        this.activeTurn = {
          sessionId,
          cwd,
          activeModel,
          permissionPolicy,
          scopeConfig: turnScopeConfig,
          textChunks: [],
          thoughtChunks: [],
          textChars: 0,
          thoughtChars: 0,
          toolCalls: new Map(),
          deniedActions: [],
          onProgress,
          lastEmit: 0,
          lastActivity: null,
          completion: null,
        };

        const completion = this.createCompletion(sessionId, timeoutMs, signal);
        this.activeTurn.completion = completion;
        this.emitActiveProgress(true);

        const sendParams = {
          sessionId,
          content: prompt,
          ...(permissionPolicy === "read_only"
            ? { toolDenylist: [...READ_ONLY_DENYLIST] }
            : {}),
        };

        try {
          await this.request("session/send", sendParams, 30_000, signal);
        } catch (err) {
          completion.cancel();
          throw err;
        }

        const completionState = await completion.promise;

        const messagesRes = await this.request(
          "session/messages",
          {
            sessionId,
            direction: "forward",
            ...(beforeMessageId ? { afterMessageId: beforeMessageId } : {}),
          },
          30_000,
          signal
        );

        const messages = extractMessageArray(messagesRes);
        const textChunks = [];
        const toolCalls = [];
        let usage = null;
        let cost;
        let messageModel = null;
        let messageError = null;

        for (const message of messages) {
          if (!message || typeof message !== "object") continue;
          const role = String(
            message.role || message.info?.role || message.author || ""
          ).toLowerCase();
          if (role === "user" || role === "system") continue;

          const parts = Array.isArray(message.parts)
            ? message.parts
            : Array.isArray(message.content?.parts)
              ? message.content.parts
              : Array.isArray(message.content)
                ? message.content
                : [];

          const text = pickTextPart(parts);
          if (text) {
            textChunks.push(text);
          } else if (typeof message.content === "string" && message.content) {
            textChunks.push(message.content);
          }

          for (const part of parts) {
            if (!part || part.type !== "tool") continue;
            const state = part.state || {};
            const callId =
              part.callId || part.toolCallId || part.id || `tc-${toolCalls.length + 1}`;
            toolCalls.push({
              toolCallId: callId,
              title: part.tool || part.title || part.name || "",
              kind: part.kind || state.kind || "",
              status: state.status || part.status || "",
              input: state.input !== undefined ? state.input : part.input,
              error: state.error !== undefined ? state.error : part.error,
            });
          }

          const info = message.info || {};
          if (info.tokens) usage = normalizeUsage(info.tokens) || usage;
          if (info.cost !== undefined) cost = info.cost;
          if (info.model) {
            messageModel = {
              providerId: info.model.providerId || null,
              modelId: info.model.modelId || null,
              reasoningLevel: info.model.options?.reasoningLevel || null,
            };
          }
          if (info.error) messageError = info.error;
          if (message.error) messageError = message.error;
        }

        let responseText = textChunks.join("");
        if (!responseText && this.activeTurn) {
          responseText = this.activeTurn.textChunks.join("");
        }

        if (messageModel) activeModel = messageModel;

        const completionError =
          completionState.error ||
          (completionState.reason === "prompt_failed" ? messageError : null) ||
          messageError;

        if (completionState.reason === "prompt_failed" || messageError) {
          const detail =
            completionError?.message ||
            completionError?.error ||
            (typeof completionError === "string" ? completionError : null) ||
            "zcode prompt failed";
          throw new Error(String(detail));
        }

        const finalToolCalls =
          toolCalls.length > 0
            ? toolCalls
            : this.activeTurn
              ? Array.from(this.activeTurn.toolCalls.values())
              : [];
        const deniedActions = this.activeTurn ? this.activeTurn.deniedActions : [];

        return {
          backend: "zcode-app-server",
          workerId: this.workerId,
          capabilities: this.capabilities,
          sessionId,
          createdNew,
          mode,
          activeModel,
          ...(activeModel?.modelId ? { model: activeModel.modelId } : {}),
          ...(activeModel?.providerId ? { provider: activeModel.providerId } : {}),
          ...(modelSwitchWarning ? { modelSwitchWarning } : {}),
          ...(modeWarning ? { modeWarning } : {}),
          cwd,
          permissionPolicy,
          response: responseText,
          toolCalls: finalToolCalls,
          deniedActions,
          ...(usage ? { usage } : {}),
          ...(cost !== undefined ? { cost } : {}),
        };
      } catch (err) {
        let outErr = err;
        const cancelled = err?.name === "AbortError";
        const timedOut = /timed\s*out/i.test(String(err?.message || ""));
        if ((cancelled || timedOut) && sessionId) {
          try {
            await this.request("session/stop", { sessionId }, 5_000);
          } catch {}
        }
        if (cancelled && !(err instanceof Error)) {
          outErr = createAbortError("Job cancelled");
        }
        if (timedOut && isAsync === false && !/async: true/.test(String(outErr?.message || ""))) {
          outErr = new Error(
            `${outErr.message} (use async: true for long-running coding tasks)`
          );
        }
        if (isInvalidSessionError(outErr) && sessionId) {
          this.sessionSnapshots.delete(sessionId);
          confirmedSession = false;
          if (onSessionInvalidated) onSessionInvalidated(sessionId);
        }
        if (outErr && typeof outErr === "object") {
          if (sessionId && confirmedSession && this.isRunning() && !outErr.sessionId) {
            outErr.sessionId = sessionId;
          }
          if (!outErr.workerId) outErr.workerId = this.workerId;
        }
        throw outErr;
      } finally {
        this.activeTurn = null;
      }
    });
  }

  createCompletion(sessionId, timeoutMs, signal) {
    let settled = false;
    let timer = null;
    let resolveFn;
    let rejectFn;

    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    // Mark handled so early dispose/exit/abort rejections never surface as
    // unhandledRejection before runPrompt attaches its await.
    promise.catch(() => {});

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    function onAbort() {
      if (settled) return;
      settled = true;
      cleanup();
      rejectFn(createAbortError("Job cancelled"));
    }

    if (signal) {
      if (signal.aborted) {
        settled = true;
        rejectFn(createAbortError("Job cancelled"));
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (!settled) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectFn(
          new Error(`zcode app-server prompt timed out after ${timeoutMs}ms`)
        );
      }, timeoutMs);
    }

    return {
      promise,
      get settled() {
        return settled;
      },
      resolve: (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveFn(value);
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectFn(err);
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
      },
    };
  }

  async closeSession(sessionId) {
    if (!sessionId || typeof sessionId !== "string") {
      throw new Error("`sessionId` (string) is required.");
    }
    if (!this.proc) {
      return { closed: false, reason: "zcode app-server is not currently running." };
    }
    try {
      await this.request("session/close", { sessionId }, 15_000);
    } finally {
      this.sessionSnapshots.delete(sessionId);
    }
    return { closed: true, sessionId, workerId: this.workerId };
  }

  dispose() {
    const proc = this.proc;
    const rl = this.rl;
    const activeTurn = this.activeTurn;
    this.proc = null;
    this.rl = null;
    this.initPromise = null;
    this.capabilities = null;
    this.activeTurn = null;
    this.sessionSnapshots.clear();

    const disposeErr = new Error(`zcode app-server worker '${this.workerId}' disposed`);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(disposeErr);
    }
    this.pending.clear();
    if (activeTurn?.completion && !activeTurn.completion.settled) {
      activeTurn.completion.reject(disposeErr);
    }

    if (rl) {
      try {
        rl.removeAllListeners();
        rl.close();
      } catch {}
    }
    if (proc) {
      try {
        proc.removeAllListeners();
        proc.stderr?.removeAllListeners();
        proc.stdout?.removeAllListeners();
      } catch {}
      if (!proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
    }
  }
}

export class ZcodeAppServerPool {
  constructor({
    zcodeBin,
    zcodeBuiltinConfig = null,
    maxConcurrency = 3,
    idleTimeoutMs = 600_000,
    boundSessionIdleTimeoutMs = null,
    defaultSyncTimeoutMs = 150_000,
    resolveCwd,
    resolveTimeoutMs,
    truncate,
    log = () => {},
    env = process.env,
  }) {
    this.zcodeBin = zcodeBin;
    this.zcodeBuiltinConfig = zcodeBuiltinConfig;
    this.maxConcurrency = Math.min(Math.max(Number(maxConcurrency) || 3, 1), 6);
    this.idleTimeoutMs = Math.max(Number(idleTimeoutMs) || 600_000, 10_000);
    const parsedBoundIdle = Number(boundSessionIdleTimeoutMs);
    this.boundSessionIdleTimeoutMs =
      Number.isFinite(parsedBoundIdle) && parsedBoundIdle > 0
        ? Math.max(parsedBoundIdle, this.idleTimeoutMs)
        : Math.max(this.idleTimeoutMs * 3, 1_800_000);
    this.defaultSyncTimeoutMs = defaultSyncTimeoutMs;
    this.resolveCwd = resolveCwd;
    this.resolveTimeoutMs = resolveTimeoutMs;
    this.truncate = truncate;
    this.log = log;
    this.env = env;

    this.nextWorkerNum = 1;
    this.slots = new Map();
    this.sessionToWorker = new Map();
    this.waiters = [];

    this.reaper = setInterval(() => this.reapIdleWorkers(), 60_000);
    if (typeof this.reaper.unref === "function") this.reaper.unref();
  }

  createSlot() {
    const id = `zcode-${this.nextWorkerNum++}`;
    const client = new ZcodeAppServerClient({
      zcodeBin: this.zcodeBin,
      zcodeBuiltinConfig: this.zcodeBuiltinConfig,
      defaultSyncTimeoutMs: this.defaultSyncTimeoutMs,
      resolveCwd: this.resolveCwd,
      resolveTimeoutMs: this.resolveTimeoutMs,
      truncate: this.truncate,
      log: this.log,
      workerId: id,
      onExit: (exitedId) => this.handleWorkerExit(exitedId),
      env: this.env,
    });
    const slot = {
      id,
      client,
      busy: false,
      lastUsedAt: Date.now(),
      boundSessions: new Set(),
    };
    this.slots.set(id, slot);
    return slot;
  }

  handleWorkerExit(workerId) {
    const slot = this.slots.get(workerId);
    if (!slot) return;
    for (const sid of slot.boundSessions) {
      if (this.sessionToWorker.get(sid) === workerId) {
        this.sessionToWorker.delete(sid);
      }
    }
    slot.boundSessions.clear();
  }

  pickIdleSlot() {
    let best = null;
    for (const slot of this.slots.values()) {
      if (slot.busy) continue;
      if (!best) {
        best = slot;
      } else if (slot.client.isRunning() && !best.client.isRunning()) {
        best = slot;
      } else if (slot.boundSessions.size < best.boundSessions.size) {
        best = slot;
      }
    }
    return best;
  }

  async acquireSlot(sessionId, signal, onProgress) {
    if (signal?.aborted) {
      throw createAbortError("Job cancelled");
    }

    if (sessionId && this.sessionToWorker.has(sessionId)) {
      const targetId = this.sessionToWorker.get(sessionId);
      const target = this.slots.get(targetId);
      if (target) {
        if (!target.busy) {
          target.busy = true;
          return target;
        }
        if (onProgress) {
          onProgress({
            stage: "queued",
            workerId: target.id,
            lastActivity: `Waiting for bound ZCode worker ${target.id}`,
          });
        }
        return this.waitForSlot((slot) => slot.id === target.id, signal);
      }
      this.sessionToWorker.delete(sessionId);
    }

    const idle = this.pickIdleSlot();
    if (idle) {
      idle.busy = true;
      return idle;
    }

    if (this.slots.size < this.maxConcurrency) {
      const fresh = this.createSlot();
      fresh.busy = true;
      return fresh;
    }

    if (onProgress) {
      onProgress({
        stage: "queued",
        lastActivity: `Waiting for free ZCode pool slot (${this.slots.size}/${this.maxConcurrency} busy)`,
      });
    }
    return this.waitForSlot(() => true, signal);
  }

  waitForSlot(predicate, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError("Job cancelled"));
        return;
      }
      const waiter = {
        predicate,
        resolve: (slot) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(slot);
        },
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(createAbortError("Job cancelled"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  releaseSlot(slot) {
    slot.lastUsedAt = Date.now();
    const idx = this.waiters.findIndex((w) => w.predicate(slot));
    if (idx !== -1) {
      const [waiter] = this.waiters.splice(idx, 1);
      waiter.resolve(slot);
      return;
    }
    slot.busy = false;
  }

  reapIdleWorkers(now = Date.now()) {
    for (const [id, slot] of this.slots.entries()) {
      if (slot.busy) continue;
      const idleMs = now - slot.lastUsedAt;
      if (slot.boundSessions.size === 0) {
        if (this.slots.size <= 1) continue;
        if (idleMs >= this.idleTimeoutMs) {
          this.log(`[${id}] Reaping idle ZCode app-server worker`);
          slot.client.dispose();
          this.slots.delete(id);
        }
      } else if (idleMs >= this.boundSessionIdleTimeoutMs) {
        this.log(
          `[${id}] Reaping stale bound ZCode app-server worker (${slot.boundSessions.size} idle session(s))`
        );
        this.handleWorkerExit(id);
        slot.client.dispose();
        if (this.slots.size > 1) {
          this.slots.delete(id);
        }
      }
    }
  }

  async runPrompt(args, hooks = {}) {
    const requestedSessionId = args?.sessionId ? String(args.sessionId) : null;
    const slot = await this.acquireSlot(requestedSessionId, hooks.signal, hooks.onProgress);
    const sessionConfirmed = Boolean(
      requestedSessionId &&
        slot.boundSessions.has(requestedSessionId) &&
        this.sessionToWorker.get(requestedSessionId) === slot.id
    );
    const bindSession = (sid) => {
      if (!sid) return;
      slot.boundSessions.add(sid);
      this.sessionToWorker.set(sid, slot.id);
    };
    const invalidateSession = (sid) => {
      if (!sid) return;
      slot.boundSessions.delete(sid);
      if (this.sessionToWorker.get(sid) === slot.id) {
        this.sessionToWorker.delete(sid);
      }
    };
    try {
      const res = await slot.client.runPrompt(args, {
        ...hooks,
        sessionConfirmed,
        onSessionBound: bindSession,
        onSessionInvalidated: invalidateSession,
      });
      if (res?.sessionId) {
        bindSession(res.sessionId);
      }
      return res;
    } finally {
      this.releaseSlot(slot);
    }
  }

  async closeSession(sessionId) {
    if (!sessionId || typeof sessionId !== "string") {
      throw new Error("`sessionId` (string) is required.");
    }
    const workerId = this.sessionToWorker.get(sessionId);
    let slot = workerId ? this.slots.get(workerId) : null;
    if (!slot) {
      return { closed: false, sessionId, reason: "No active ZCode worker holds this sessionId." };
    }
    if (!slot.busy) {
      slot.busy = true;
    } else {
      slot = await this.waitForSlot((s) => s.id === workerId, null);
    }
    try {
      const res = await slot.client.closeSession(sessionId);
      slot.boundSessions.delete(sessionId);
      if (this.sessionToWorker.get(sessionId) === slot.id) {
        this.sessionToWorker.delete(sessionId);
      }
      return res;
    } finally {
      this.releaseSlot(slot);
    }
  }

  getPoolStats() {
    let busyWorkers = 0;
    let runningWorkers = 0;
    for (const slot of this.slots.values()) {
      if (slot.busy) busyWorkers += 1;
      if (slot.client.isRunning()) runningWorkers += 1;
    }
    return {
      maxConcurrency: this.maxConcurrency,
      activeWorkers: this.slots.size,
      runningWorkers,
      busyWorkers,
      queuedWaiters: this.waiters.length,
      boundSessions: this.sessionToWorker.size,
    };
  }

  async ensurePrimaryHandshake() {
    let slot = this.slots.values().next().value;
    if (!slot) slot = this.createSlot();
    return slot.client.ensureStarted();
  }

  dispose() {
    clearInterval(this.reaper);
    for (const slot of this.slots.values()) {
      slot.client.dispose();
    }
    this.slots.clear();
    this.sessionToWorker.clear();
  }
}
