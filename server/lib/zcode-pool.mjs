import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import { resolveZcodeBuiltinConfig, resolveZcodeSpawnSpec } from "./paths.mjs";
import {
  evaluatePathsAgainstScope,
  extractPathsFromToolCall,
  resolveScopeConfig,
} from "./scope.mjs";

export const ZCODE_READ_ONLY_ALLOWLIST = Object.freeze([
  "Read",
  "Glob",
  "Grep",
  "TodoRead",
]);

export const ZCODE_MUTATING_DENYLIST = Object.freeze([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "bash",
  "js",
  "Agent",
  "CreateWorkflow",
  "AmendWorkflow",
  "FillWorkflowHole",
  "OffPeakCreate",
  "CronPauseSelf",
  "TodoWrite",
]);

const READ_ONLY_TOOL_NAMES = new Set(
  ZCODE_READ_ONLY_ALLOWLIST.map((name) => name.toLowerCase())
);
const MUTATING_TOOL_NAMES = new Set(
  ZCODE_MUTATING_DENYLIST.map((name) => name.toLowerCase())
);

const INVALID_SESSION_RE =
  /session\s*(?:id\s*)?(?:not\s*found|unknown|invalid|expired|closed|does\s*not\s*exist)|(?:unknown|invalid|expired|missing|closed)\s+session/i;
const TRANSIENT_RUNTIME_RE = /runtime\s*not\s*ready|runtimeNotReady|temporarily\s*unavailable/i;

const INVALID_SESSION_CODES = new Set([-32004, "-32004"]);

// Stop settlement is intentionally bounded independently of the prompt
// deadline: a caller timeout must still leave enough time to acknowledge the
// stop and observe the correlated terminal state event (or taint the worker).
const ZCODE_STOP_GRACE_MS = 1_000;

function createAbortError(message = "Aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function isInvalidSessionError(err) {
  if (!err) return false;
  const dataCode = String(err?.data?.code || "");
  const detail = `${err.message || ""} ${err?.data?.message || ""} ${err?.data?.error || ""}`;
  if (TRANSIENT_RUNTIME_RE.test(dataCode) || TRANSIENT_RUNTIME_RE.test(detail)) {
    return false;
  }
  if (INVALID_SESSION_CODES.has(err.code)) return true;
  return INVALID_SESSION_RE.test(String(err.message || ""));
}

export function extractSnapshotMode(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const nested = [
    snapshot?.settings?.mode?.current,
    snapshot?.settings?.permission?.mode,
    snapshot?.session?.mode,
  ];
  for (const value of nested) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  if (typeof snapshot?.settings?.mode === "string" && snapshot.settings.mode.trim()) {
    return snapshot.settings.mode.trim();
  }
  if (typeof snapshot?.mode === "string" && snapshot.mode.trim()) return snapshot.mode.trim();
  return null;
}

export function extractSnapshotWorkspacePath(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const value =
    snapshot?.session?.workspace?.workspacePath || snapshot?.workspace?.workspacePath || null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function canonicalWorkspacePath(value) {
  if (!value || typeof value !== "string") return null;
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function assertWorkspaceMatches(snapshot, requestedCwd, context) {
  const backendWorkspace = extractSnapshotWorkspacePath(snapshot);
  if (!backendWorkspace || !requestedCwd) return;
  const backendCanonical = canonicalWorkspacePath(backendWorkspace);
  const requestedCanonical = canonicalWorkspacePath(requestedCwd);
  if (backendCanonical !== requestedCanonical) {
    throw new Error(
      `${context} workspace mismatch: ZCode session is bound to '${backendWorkspace}' (${backendCanonical}) but requested cwd is '${requestedCwd}' (${requestedCanonical}). Refusing to send a prompt or audit a mismatched directory.`
    );
  }
}

function errorDetailText(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (typeof error !== "object") return String(error);
  const data = error.data && typeof error.data === "object" ? error.data : null;
  const nested =
    data?.error && typeof data.error === "object" ? data.error : null;
  const pieces = [
    error.name,
    data?.message,
    data?.error,
    nested?.message,
    error.message,
    error.error,
  ];
  const meta = [];
  if (data?.statusCode !== undefined) meta.push(`status=${data.statusCode}`);
  else if (error.statusCode !== undefined) meta.push(`status=${error.statusCode}`);
  if (data?.code !== undefined) meta.push(`code=${data.code}`);
  else if (error.code !== undefined) meta.push(`code=${error.code}`);
  const text = pieces
    .filter((part) => typeof part === "string" && part.trim())
    .map((part) => part.trim())
    .filter((part, idx, arr) => arr.indexOf(part) === idx)
    .join(": ");
  const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
  return `${text || "zcode assistant error"}${suffix}`;
}

function toAssistantError(error) {
  const detail = errorDetailText(error);
  const err = new Error(detail);
  if (error && typeof error === "object") {
    if (error.name) err.zcodeErrorName = error.name;
    if (error.code !== undefined) err.code = error.code;
    if (error.data !== undefined) err.data = error.data;
  }
  return err;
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

  const entries = (Array.isArray(availableModels) ? availableModels : []).filter(
    (entry) => entry && entry.ref && entry.ref.modelId
  );

  // Literal catalog model IDs may themselves contain "/" (for example
  // "group/glm" or "autoclaw-cn/zai_glm-5.4"). Resolve exact catalog
  // modelId / providerId+modelId matches before treating the first slash as a
  // provider separator.
  if (reqModel.includes("/") && entries.length > 0) {
    const exactMatches = entries.filter((entry) => {
      const providerId = String(entry.ref.providerId || "");
      const modelId = String(entry.ref.modelId || "");
      const fullKey = providerId ? `${providerId}/${modelId}` : modelId;
      const exactModel = reqModel.toLowerCase() === modelId.toLowerCase();
      const exactFull = reqModel.toLowerCase() === fullKey.toLowerCase();
      if (!exactModel && !exactFull) return false;
      return !reqProvider || providerMatches(reqProvider, entry);
    });
    if (exactMatches.length > 0) {
      const exactCurrent = exactMatches.find((entry) => modelEntryKey(entry) === currentKey);
      const best = exactCurrent || exactMatches[0];
      return {
        value: modelEntryKey(best),
        ref: {
          providerId: best.ref.providerId ? String(best.ref.providerId) : null,
          modelId: String(best.ref.modelId),
        },
        needsSwitch: modelEntryKey(best) !== currentKey,
        matched: true,
        note: null,
      };
    }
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

  if (entries.length === 0) {
    if (!reqModel && impliedProvider) {
      return {
        value: null,
        ref: null,
        needsSwitch: false,
        matched: false,
        note: `Provider '${impliedProvider}' was requested without a model, but ZCode exposed no model catalog to resolve it against.`,
      };
    }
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
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  const input = Number(
    tokens.input_tokens ?? tokens.inputTokens ?? tokens.input ?? tokens.prompt_tokens ?? 0
  );
  const cached = Number(
    tokens.cached_input_tokens ??
      tokens.cachedInputTokens ??
      tokens.cachedInput ??
      tokens.cached_tokens ??
      cache.read ??
      cache.read_tokens ??
      cache.readTokens ??
      0
  );
  const cacheWrite = Number(
    tokens.cache_write_tokens ??
      tokens.cacheWriteTokens ??
      tokens.cache_write ??
      cache.write ??
      cache.write_tokens ??
      cache.writeTokens ??
      0
  );
  const output = Number(
    tokens.output_tokens ?? tokens.outputTokens ?? tokens.output ?? tokens.completion_tokens ?? 0
  );
  const total = Number(tokens.total_tokens ?? tokens.totalTokens ?? tokens.total ?? 0);
  if (
    ![input, cached, cacheWrite, output, total].some(
      (n) => Number.isFinite(n) && n > 0
    )
  ) {
    return null;
  }
  return {
    input_tokens: Number.isFinite(input) ? input : 0,
    cached_input_tokens: Number.isFinite(cached) ? cached : 0,
    cache_read_tokens: Number.isFinite(cached) ? cached : 0,
    cache_write_tokens: Number.isFinite(cacheWrite) ? cacheWrite : 0,
    output_tokens: Number.isFinite(output) ? output : 0,
    ...(Number.isFinite(total) && total > 0 ? { total_tokens: total } : {}),
  };
}

function normalizeCompletionReason(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return null;
  if (text === "prompt_completed" || text === "prompt_failed") return text;
  if (text === "prompt_cancelled" || text === "prompt_canceled" || text === "prompt_stopped") {
    return "prompt_stopped";
  }
  return null;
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
    this.sessionPolicies = new Map();
    this.queue = Promise.resolve();
    this.tainted = false;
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

  async ensureStarted(timeoutMs = null) {
    if (this.proc && !this.proc.killed && this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      const spec = resolveZcodeSpawnSpec(this.zcodeBin);
      const proc = spawn(spec.command, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: this.buildEnv(),
        ...(spec.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
      });
      this.proc = proc;
      this.stderrTail = [];
      this.tainted = false;

      // Keep stream "error" listeners attached for the entire lifetime of the
      // child (including after dispose). A late EPIPE on stdin must never become
      // an unhandled EventEmitter error that crashes the parent MCP server.
      const streamError = (source) => (err) => {
        this.handleProcessFailure(
          proc,
          new Error(`zcode app-server ${source} stream error: ${err?.message || err}`),
          { source }
        );
      };
      proc.stdin?.on("error", streamError("stdin"));
      proc.stdout?.on("error", streamError("stdout"));
      proc.stderr?.on("error", streamError("stderr"));

      proc.stderr?.on("data", (chunk) => {
        if (this.proc !== proc) return;
        const text = chunk.toString();
        this.stderrTail.push(text);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      });

      this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      this.rl.on("line", (line) => this.handleLine(line));
      // Route readline failures through the same generation-aware process
      // failure handler as the raw streams. Without this listener a malformed
      // or abruptly closed stdout can surface as an uncaught EventEmitter error.
      this.rl.on("error", (err) => {
        this.handleProcessFailure(
          proc,
          new Error(`zcode app-server readline error: ${err?.message || err}`),
          { source: "readline" }
        );
      });

      proc.on("exit", (code, signal) => {
        if (this.proc !== proc) return;
        this.log(`[${this.workerId}] zcode app-server exited (code=${code}, signal=${signal})`);
        const err = new Error(
          `zcode app-server process exited unexpectedly (code=${code}, signal=${signal}). stderr: ${this.stderrTail
            .join("")
            .slice(-1500)}`
        );
        this.handleProcessFailure(proc, err, { kill: false });
      });

      proc.on("error", (err) => {
        if (this.proc !== proc) return;
        this.log(`[${this.workerId}] zcode app-server spawn error: ${err.message}`);
        this.handleProcessFailure(proc, err);
      });

      try {
        const caps = await this.request(
          "runtime/capabilities",
          {},
          timeoutMs === null ? 30_000 : Math.max(1, Number(timeoutMs) || 1)
        );
        this.capabilities = caps || {};
        return this.capabilities;
      } catch (err) {
        if (this.proc === proc) {
          this.handleProcessFailure(proc, err);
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

  handleProcessFailure(proc, err, { source = "process", kill = true } = {}) {
    if (this.proc !== proc) return;
    this.log(
      `[${this.workerId}] zcode app-server ${source} failure: ${err?.message || err}`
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
    const rl = this.rl;
    this.proc = null;
    this.rl = null;
    this.initPromise = null;
    this.capabilities = null;
    this.sessionSnapshots.clear();
    this.sessionPolicies?.clear();
    if (rl) {
      try {
        // Detach line/error listeners and close the reader, but intentionally
        // leave the raw stdin/stdout/stderr "error" listeners attached for the
        // life of the child so a late EPIPE can never escape uncaught.
        rl.removeAllListeners();
        // readline re-emits the same underlying stdout error on its interface
        // after its own input listener runs. Keep a no-op error sink so that
        // synchronous re-emit cannot become an uncaught EventEmitter error now
        // that the interface has been detached.
        rl.on("error", () => {});
        rl.close();
      } catch {}
    }
    if (kill) {
      try {
        if (!proc.killed) proc.kill("SIGTERM");
      } catch {}
    }
    if (this.onExit) this.onExit(this.workerId);
  }

  sendRaw(obj, onWriteError = null) {
    const proc = this.proc;
    if (!proc || !proc.stdin || !proc.stdin.writable || proc.stdin.destroyed) {
      throw new Error("zcode app-server process is not running.");
    }
    const payload = `${JSON.stringify(obj)}\n`;
    try {
      proc.stdin.write(payload, (err) => {
        if (!err) return;
        if (onWriteError) onWriteError(err);
        this.handleProcessFailure(
          proc,
          new Error(`zcode app-server stdin write failed: ${err.message || err}`),
          { source: "stdin" }
        );
      });
    } catch (err) {
      if (onWriteError) onWriteError(err);
      this.handleProcessFailure(
        proc,
        new Error(`zcode app-server stdin write failed: ${err.message || err}`),
        { source: "stdin" }
      );
      throw err;
    }
  }

  request(method, params = {}, timeoutMs = this.defaultSyncTimeoutMs, signal = null) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError("Job cancelled"));
        return;
      }

      const effectiveTimeout =
        Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
          ? Number(timeoutMs)
          : 1;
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
        reject(
          new Error(
            `zcode app-server request '${method}' timed out after ${effectiveTimeout}ms`
          )
        );
      }, effectiveTimeout);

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

      const onWriteError = (err) => {
        const pendingEntry = this.pending.get(id);
        if (!pendingEntry) return;
        this.pending.delete(id);
        pendingEntry.reject(err);
      };

      try {
        this.sendRaw({ id, method, params }, onWriteError);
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

  notificationSessionId(params) {
    if (!params || typeof params !== "object") return null;
    const payload =
      params.payload && typeof params.payload === "object" ? params.payload : null;
    const nestedState =
      params.state && typeof params.state === "object"
        ? params.state
        : params.data && typeof params.data === "object"
          ? params.data
          : payload?.state && typeof payload.state === "object"
            ? payload.state
            : null;
    return params.sessionId || payload?.sessionId || nestedState?.sessionId || null;
  }

  notificationRevision(params) {
    if (!params || typeof params !== "object") return null;
    const payload =
      params.payload && typeof params.payload === "object" ? params.payload : null;
    const nestedState =
      params.state && typeof params.state === "object"
        ? params.state
        : params.data && typeof params.data === "object"
          ? params.data
          : payload?.state && typeof payload.state === "object"
            ? payload.state
            : null;
    const revision = Number(
      params.revision ?? payload?.revision ?? nestedState?.revision
    );
    return Number.isFinite(revision) ? revision : null;
  }

  notificationTurnId(params) {
    if (!params || typeof params !== "object") return null;
    const payload =
      params.payload && typeof params.payload === "object" ? params.payload : null;
    const nestedState =
      params.state && typeof params.state === "object"
        ? params.state
        : params.data && typeof params.data === "object"
          ? params.data
          : payload?.state && typeof payload.state === "object"
            ? payload.state
            : null;
    return params.turnId || payload?.turnId || nestedState?.turnId || null;
  }

  shouldBufferPreAckEvent(method, params) {
    const turn = this.activeTurn;
    if (!turn || !turn.ackPending || !turn.completion) return false;
    const sessionId = this.notificationSessionId(params);
    if (sessionId && sessionId !== turn.sessionId) return false;
    const eventTurnId = this.notificationTurnId(params);
    if (!sessionId && turn.turnId && eventTurnId && String(eventTurnId) !== String(turn.turnId)) {
      return false;
    }
    return Boolean(sessionId || method === "state.updated" || method === "session/event");
  }

  matchesAcceptedTurn(turn, params) {
    const revision = this.notificationRevision(params);
    if (
      Number.isFinite(turn.acceptedRevision) &&
      Number.isFinite(revision) &&
      !(revision > turn.acceptedRevision)
    ) {
      return false;
    }
    const eventTurnId = this.notificationTurnId(params);
    if (turn.turnId && eventTurnId && String(eventTurnId) !== String(turn.turnId)) {
      return false;
    }
    return true;
  }

  replaysBufferedEvents(turn) {
    const buffered = Array.isArray(turn.preAckEvents) ? turn.preAckEvents.splice(0) : [];
    for (const event of buffered) {
      if (!this.matchesAcceptedTurn(turn, event.params)) continue;
      this.handleNotification(event.method, event.params);
    }
  }

  handleNotification(method, params) {
    if (
      (method === "state.updated" || method === "session/event") &&
      this.shouldBufferPreAckEvent(method, params)
    ) {
      // `session/send` is still in flight, so no accepted revision/turnId has
      // been established yet. Buffer instead of letting an old notification
      // complete the freshly created turn.
      this.activeTurn.preAckEvents.push({ method, params });
      return;
    }

    if (method === "state.updated") {
      this.handleStateUpdated(params);
      return;
    }

    if (method === "session/event") {
      this.handleSessionEvent(params);
      const payload =
        params?.payload && typeof params.payload === "object" ? params.payload : null;
      const reason = normalizeCompletionReason(
        params?.reason ||
          payload?.reason ||
          payload?.kind ||
          params?.type ||
          params?.status
      );
      if (reason) {
        this.handleStateUpdated({
          ...(payload || {}),
          ...params,
          sessionId: params?.sessionId || payload?.sessionId,
          turnId: params?.turnId || payload?.turnId,
          revision: params?.revision ?? payload?.revision,
          reason,
          error:
            params?.error ||
            payload?.error ||
            payload?.errorInfo ||
            params?.errorInfo ||
            null,
        });
      }
      return;
    }

    const state = params?.event || params?.update || params?.state || params;
    const reason = normalizeCompletionReason(
      state?.reason || state?.kind || state?.status || params?.reason
    );
    if (state && typeof state === "object" && reason) {
      this.handleStateUpdated({
        ...state,
        sessionId: state.sessionId || params?.sessionId,
        turnId: state.turnId || params?.turnId,
        revision: state.revision ?? params?.revision,
        reason,
      });
    }
  }

  handleStateUpdated(params) {
    const turn = this.activeTurn;
    if (!turn || !turn.completion) return;
    if (!params || typeof params !== "object") return;
    if (turn.ackPending) {
      turn.preAckEvents.push({ method: "state.updated", params });
      return;
    }
    const payload =
      params.payload && typeof params.payload === "object" ? params.payload : null;
    const nestedState =
      params.state && typeof params.state === "object"
        ? params.state
        : params.data && typeof params.data === "object"
          ? params.data
          : payload?.state && typeof payload.state === "object"
            ? payload.state
            : null;
    const sessionId = params.sessionId || payload?.sessionId || nestedState?.sessionId;
    if (!sessionId || sessionId !== turn.sessionId) return;

    const eventTurnId = params.turnId || payload?.turnId || nestedState?.turnId || null;
    if (turn.turnId && eventTurnId && String(eventTurnId) !== String(turn.turnId)) {
      return;
    }
    if (!turn.turnId && eventTurnId) turn.turnId = String(eventTurnId);

    const revision = Number(
      params.revision ?? payload?.revision ?? nestedState?.revision
    );
    if (Number.isFinite(turn.acceptedRevision) && Number.isFinite(revision)) {
      // A notification whose state revision is not newer than the revision
      // returned by session/send belongs to an earlier turn.
      if (!(revision > turn.acceptedRevision)) return;
    }

    const reason = normalizeCompletionReason(
      params.reason ||
        nestedState?.reason ||
        payload?.reason ||
        payload?.kind ||
        (typeof params.state === "string" ? params.state : null) ||
        params.status
    );
    if (!reason) return;

    turn.terminal = true;
    turn.terminalReason = reason;
    // The turn is over: revoke permission authorization immediately so a late
    // interaction/requestPermission callback can never be approved.
    turn.turnActive = false;
    if (turn.completion.settled) return;
    if (reason !== "prompt_completed" && reason !== "prompt_failed") return;
    turn.completion.resolve({
      reason,
      error:
        params.error ||
        params.errorInfo ||
        nestedState?.error ||
        payload?.error ||
        null,
      params,
    });
  }

  handleSessionEvent(params) {
    const turn = this.activeTurn;
    if (!turn || !params) return;
    if (turn.ackPending) {
      turn.preAckEvents.push({ method: "session/event", params });
      return;
    }
    if (params.sessionId && params.sessionId !== turn.sessionId) return;

    const payload =
      params.payload && typeof params.payload === "object" ? params.payload : null;
    const event =
      (payload?.event && typeof payload.event === "object" ? payload.event : null) ||
      (params.event && typeof params.event === "object" ? params.event : null) ||
      (params.update && typeof params.update === "object" ? params.update : null) ||
      payload ||
      params;
    const turnId = params.turnId || payload?.turnId || event?.turnId || null;
    if (turn.turnId && turnId && String(turnId) !== String(turn.turnId)) return;
    if (!turn.turnId && turnId) turn.turnId = String(turnId);

    const eventRevision = Number(
      params.revision ?? payload?.revision ?? event?.revision
    );
    if (
      Number.isFinite(turn.acceptedRevision) &&
      Number.isFinite(eventRevision) &&
      !(eventRevision > turn.acceptedRevision)
    ) {
      return;
    }

    const types = [
      params.type,
      payload?.type,
      payload?.kind,
      event?.type,
      event?.kind,
      event?.eventType,
    ]
      .filter((value) => typeof value === "string" && value.trim())
      .map((value) => value.toLowerCase());
    const type = types.join(" ");

    let text = "";
    const textCandidates = [
      payload?.text,
      payload?.delta,
      payload?.delta?.text,
      payload?.delta?.content,
      payload?.textDelta,
      payload?.text_delta,
      payload?.content?.text,
      payload?.content?.delta?.text,
      payload?.content,
      event?.text,
      event?.delta,
      event?.delta?.text,
      event?.delta?.content,
      event?.textDelta,
      event?.text_delta,
      event?.content?.text,
      event?.content?.delta?.text,
      event?.content,
    ];
    for (const candidate of textCandidates) {
      if (typeof candidate === "string" && candidate.length > 0) {
        text = candidate;
        break;
      }
    }

    if (
      text &&
      /(?:text|message|assistant|delta|thought|reasoning|stream)/.test(type) &&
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
      const tool =
        (payload?.toolCall && typeof payload.toolCall === "object"
          ? payload.toolCall
          : null) ||
        (payload?.toolUpdate && typeof payload.toolUpdate === "object"
          ? payload.toolUpdate
          : null) ||
        (event?.toolCall && typeof event.toolCall === "object" ? event.toolCall : null) ||
        (payload?.tool && typeof payload.tool === "object" ? payload.tool : null) ||
        (event?.tool && typeof event.tool === "object" ? event.tool : null) ||
        {};
      const id =
        payload?.toolCallId ||
        payload?.callId ||
        tool.toolCallId ||
        tool.callId ||
        tool.id ||
        event?.toolCallId ||
        event?.callId ||
        event?.id ||
        `tc-${turn.toolCalls.size + 1}`;
      const prev = turn.toolCalls.get(id) || {};
      const title =
        payload?.toolName ||
        tool.toolName ||
        tool.name ||
        tool.tool ||
        tool.title ||
        event?.toolName ||
        event?.tool ||
        event?.title ||
        prev.title ||
        "";
      turn.toolCalls.set(id, {
        toolCallId: id,
        title,
        kind: tool.kind || payload?.kind || event?.kind || prev.kind || "",
        status:
          payload?.status ||
          payload?.state?.status ||
          tool.status ||
          tool.state?.status ||
          event?.state?.status ||
          event?.status ||
          prev.status ||
          "",
        input:
          payload?.input !== undefined
            ? payload.input
            : payload?.state?.input !== undefined
              ? payload.state.input
              : tool.input !== undefined
                ? tool.input
                : tool.state?.input !== undefined
                  ? tool.state.input
                  : event?.state?.input !== undefined
                    ? event.state.input
                    : event?.input !== undefined
                      ? event.input
                      : prev.input,
        error:
          payload?.error !== undefined
            ? payload.error
            : tool.error !== undefined
              ? tool.error
              : event?.state?.error !== undefined
                ? event.state.error
                : event?.error !== undefined
                  ? event.error
                  : prev.error,
      });
      turn.lastActivity = `Tool: ${turn.toolCalls.get(id).title || id}`;
      this.emitActiveProgress(true);
      return;
    }

    if (payload?.status || payload?.state || event?.status || event?.state) {
      turn.lastActivity = String(
        payload?.status || payload?.state || event?.status || event?.state
      );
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
      replyResult({ language: null });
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
    if (!turn || turn.turnActive === false) {
      return {
        allow: false,
        reason: "No active ZCode turn matches this permission request",
      };
    }

    const requestSessionId = params?.sessionId;
    if (!requestSessionId || requestSessionId !== turn.sessionId) {
      return {
        allow: false,
        reason: "Permission request sessionId does not match the active ZCode turn",
      };
    }
    if (params?.turnId && turn.turnId && String(params.turnId) !== String(turn.turnId)) {
      return {
        allow: false,
        reason: "Permission request turnId does not match the active ZCode turn",
      };
    }

    const toolName = String(params.toolName || params.tool || "unknown");
    const toolKey = toolName.trim().toLowerCase();
    const input = params.input || params.toolInput || params.arguments || null;
    const policy = turn.permissionPolicy || "read_only";
    const scopeConfig = turn.scopeConfig;
    const paths = extractPathsFromToolCall(
      { name: toolName, title: toolName, input },
      turn.cwd
    );
    const explicitScope = Boolean(scopeConfig?.hasExplicitScope);
    const sensitiveProtectionActive = Boolean(
      scopeConfig && scopeConfig.enforced !== false
    );
    const scopeMustApply = explicitScope || sensitiveProtectionActive;

    const denyForScope = () => {
      const evaluation = evaluatePathsAgainstScope(scopeConfig, paths, turn.cwd);
      if (evaluation.allowed) return null;
      const reason = `Blocked by scope policy (${evaluation.reason}: ${evaluation.path} vs ${evaluation.matchedRule})`;
      this.recordDeniedAction(params, toolName, reason, input);
      return { allow: false, reason };
    };

    if (policy !== "allow_all") {
      if (!READ_ONLY_TOOL_NAMES.has(toolKey)) {
        const reason = `Blocked by read_only permission policy: ${toolName} is not a read-only tool`;
        this.recordDeniedAction(params, toolName, reason, input);
        return { allow: false, reason };
      }
      // Read-only tools can still read sensitive or out-of-scope files. Apply
      // explicit allowedPaths and sensitive-file forbiddenPaths to reads too.
      if (scopeMustApply) {
        const denied = denyForScope();
        if (denied) return denied;
      }
      return { allow: true };
    }

    if (scopeMustApply) {
      const mutatingOrShell = MUTATING_TOOL_NAMES.has(toolKey);
      if (mutatingOrShell && paths.length === 0) {
        const reason = `Blocked by scope policy (no_target_paths: ${toolName} is mutating/shell and exposed no determinable target paths under the active workspace restrictions)`;
        this.recordDeniedAction(params, toolName, reason, input);
        return { allow: false, reason };
      }
      const denied = denyForScope();
      if (denied) return denied;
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

  async waitForTurnTermination(turn, graceMs) {
    const end = Date.now() + Math.max(0, graceMs);
    while (Date.now() < end) {
      if (turn?.terminal) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return Boolean(turn?.terminal);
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
    const timeoutMs = this.resolveTimeoutMs(args, isAsync);
    const deadline = Date.now() + timeoutMs;
    const remainingMs = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        // Never dispatch a new RPC with an already-expired deadline. Clamping
        // to 1ms would allow session/send (and other mutations) to run after
        // the caller's timeout has elapsed.
        const err = new Error(`zcode app-server prompt timed out after ${timeoutMs}ms`);
        err.code = "ZCODE_DEADLINE_EXPIRED";
        throw err;
      }
      return Math.ceil(remaining);
    };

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
      const turnScopeConfig =
        scopeConfig || args.scopeConfig || resolveScopeConfig(args);
      const explicitScope = Boolean(turnScopeConfig?.hasExplicitScope);
      const yoloAllowed =
        permissionPolicy === "allow_all" &&
        !explicitScope &&
        args.allowSensitiveFiles === true;
      const mode = yoloAllowed ? "yolo" : "build";
      const workspace = { workspacePath: cwd, workspaceKey: cwd };
      const readOnlyToolParams =
        permissionPolicy === "read_only"
          ? {
              toolAllowlist: [...ZCODE_READ_ONLY_ALLOWLIST],
              toolDenylist: [...ZCODE_MUTATING_DENYLIST],
            }
          : {};

      if (onProgress) {
        onProgress({
          stage: "starting",
          workerId: this.workerId,
          lastActivity: "Connecting to zcode app-server",
        });
      }

      await this.ensureStarted(remainingMs());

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
            ...readOnlyToolParams,
          };
          const created = await this.request(
            "session/create",
            createParams,
            remainingMs(),
            signal
          );
          sessionId = created?.session?.sessionId || created?.sessionId || null;
          if (!sessionId) {
            throw new Error(
              `zcode session/create returned no sessionId: ${JSON.stringify(created)}`
            );
          }
          snapshot = created;
          createdNew = true;
          confirmedSession = true;
          // Validate the workspace the backend actually reported, not just the
          // one we requested. A create that silently binds elsewhere must never
          // receive a prompt or be audited as the requested directory.
          assertWorkspaceMatches(created, cwd, "session/create");
          this.sessionSnapshots.set(sessionId, snapshot);
          this.sessionPolicies.set(sessionId, {
            permissionPolicy,
            workspace: canonicalWorkspacePath(cwd),
          });
          if (onSessionBound) onSessionBound(sessionId);
        } else if (!this.sessionSnapshots.has(sessionId)) {
          const resumed = await this.request(
            "session/resume",
            { sessionId, workspace, ...readOnlyToolParams },
            remainingMs(),
            signal
          );
          assertWorkspaceMatches(resumed, cwd, "session/resume");
          snapshot = resumed;
          confirmedSession = true;
          this.sessionSnapshots.set(sessionId, snapshot || {});
          this.sessionPolicies.set(sessionId, {
            permissionPolicy,
            workspace: canonicalWorkspacePath(cwd),
          });
          if (onSessionBound) onSessionBound(sessionId);
        } else {
          assertWorkspaceMatches(snapshot, cwd, "Cached ZCode session");
          const cachedPolicy = this.sessionPolicies.get(sessionId);
          if (cachedPolicy?.workspace && cachedPolicy.workspace !== canonicalWorkspacePath(cwd)) {
            throw new Error(
              `Cached ZCode session '${sessionId}' was validated for workspace '${cachedPolicy.workspace}' but requested cwd is '${canonicalWorkspacePath(
                cwd
              )}'. Refusing to reuse the cached session.`
            );
          }
          if (!cachedPolicy || cachedPolicy.permissionPolicy !== permissionPolicy) {
            // The cached session was created under a different effective tool
            // policy. Reload it (without putting toolAllowlist on session/send,
            // which real ZCode rejects) so read_only sessions regain the strict
            // allowlist before any prompt is dispatched.
            const reloaded = await this.request(
              "session/resume",
              { sessionId, workspace, ...readOnlyToolParams },
              remainingMs(),
              signal
            );
            assertWorkspaceMatches(reloaded, cwd, "session/resume");
            snapshot = reloaded;
            this.sessionSnapshots.set(sessionId, snapshot || {});
            this.sessionPolicies.set(sessionId, {
              permissionPolicy,
              workspace: canonicalWorkspacePath(cwd),
            });
            if (onSessionBound) onSessionBound(sessionId);
          }
          confirmedSession = true;
        }

        // Keep the requested mode aligned on resumed or pre-existing sessions.
        // `build` is the restrictive mode used for read_only and all mediated
        // scoped writes, so failure to enter it must never be silently ignored.
        const currentMode = extractSnapshotMode(snapshot);
        if (currentMode !== mode) {
          try {
            const setModeRes = await this.request(
              "session/setMode",
              { sessionId, mode },
              remainingMs(),
              signal
            );
            let effectiveMode = extractSnapshotMode(setModeRes);
            if (!effectiveMode) {
              // Some ZCode builds acknowledge setMode without echoing the new
              // mode. Read the session back before allowing a restrictive turn.
              const readBack = await this.request(
                "session/read",
                { sessionId },
                remainingMs(),
                signal
              );
              effectiveMode = extractSnapshotMode(readBack);
            }
            if (effectiveMode && effectiveMode !== mode) {
              throw new Error(
                `session/setMode returned '${effectiveMode}' but '${mode}' is required`
              );
            }
            if (!effectiveMode) {
              if (mode === "build") {
                throw new Error(
                  "session/setMode did not confirm the required 'build' mode"
                );
              }
              modeWarning = `Could not confirm zcode session mode ${mode}; continued with ${currentMode || "unknown"}.`;
              this.log(`[${this.workerId}] ${modeWarning}`);
            }
            if (snapshot && typeof snapshot === "object") {
              snapshot.settings = {
                ...(snapshot.settings || {}),
                mode: {
                  ...(snapshot.settings?.mode &&
                  typeof snapshot.settings.mode === "object"
                    ? snapshot.settings.mode
                    : {}),
                  current: mode,
                },
              };
              snapshot.session = {
                ...(snapshot.session || {}),
                mode,
              };
              this.sessionSnapshots.set(sessionId, snapshot);
            }
          } catch (err) {
            if (err.name === "AbortError") throw err;
            if (mode === "build") {
              throw new Error(
                `Could not enforce required zcode session mode 'build' (${err.message})`
              );
            }
            modeWarning = `Could not switch zcode session mode to ${mode} (${err.message}); continued with ${currentMode || "unknown"}.`;
            this.log(`[${this.workerId}] ${modeWarning}`);
          }
        }

        try {
          await this.request(
            "session/subscribe",
            { sessionId, deliveryKind: "desktop-continuous", includeSnapshot: false },
            remainingMs(),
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
                remainingMs(),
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
              if (snapshot && typeof snapshot === "object") {
                snapshot.settings = {
                  ...(snapshot.settings || {}),
                  model: {
                    ...(snapshot.settings?.model || {}),
                    current: {
                      ...(snapshot.settings?.model?.current || {}),
                      providerId: activeModel.providerId,
                      modelId: activeModel.modelId,
                      options: {
                        ...(snapshot.settings?.model?.current?.options || {}),
                        ...(activeModel.reasoningLevel
                          ? { reasoningLevel: activeModel.reasoningLevel }
                          : {}),
                      },
                    },
                  },
                };
                this.sessionSnapshots.set(sessionId, snapshot);
              }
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
          if (
            supportedLevels &&
            supportedLevels.length > 0 &&
            !supportedLevels.includes(requestedLevel)
          ) {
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
                remainingMs(),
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

        // Establish a forward-only cursor before sending. A backward cursor can
        // miss the newest message when the backend filters rows, which would
        // leak old history into this turn's response.
        let beforeMessageId = null;
        const seenMessageIds = new Set();
        if (resumingExisting) {
          let beforeRes;
          try {
            beforeRes = await this.request(
              "session/messages",
              { sessionId, direction: "forward" },
              remainingMs(),
              signal
            );
          } catch (err) {
            if (err.name === "AbortError") throw err;
            throw new Error(
              `Unable to establish a safe pre-turn message cursor for resumed ZCode session '${sessionId}': ${err.message}`
            );
          }
          const messages = extractMessageArray(beforeRes);
          for (const message of messages) {
            const id = messageIdOf(message);
            if (id) seenMessageIds.add(String(id));
          }
          for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
            const id = messageIdOf(messages[idx]);
            if (id) {
              beforeMessageId = id;
              break;
            }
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
          acceptedRevision: null,
          turnId: null,
          terminal: false,
          terminalReason: null,
          turnActive: true,
          ackPending: true,
          preAckEvents: [],
        };
        const turn = this.activeTurn;

        const completion = this.createCompletion(sessionId, timeoutMs, signal, deadline, turn);
        turn.completion = completion;
        this.emitActiveProgress(true);

        const sendParams = {
          sessionId,
          content: prompt,
          ...(permissionPolicy === "read_only"
            ? { toolDenylist: [...ZCODE_MUTATING_DENYLIST] }
            : {}),
        };

        let sendRes;
        try {
          sendRes = await this.request("session/send", sendParams, remainingMs(), signal);
        } catch (err) {
          completion.cancel();
          throw err;
        }

        const acceptedRevision = Number(sendRes?.stateRevision);
        if (Number.isFinite(acceptedRevision)) {
          turn.acceptedRevision = acceptedRevision;
        }
        const acceptedTurnId =
          sendRes?.turnId || sendRes?.session?.turnId || sendRes?.turn?.turnId || null;
        if (acceptedTurnId) turn.turnId = String(acceptedTurnId);
        turn.ackPending = false;
        if (!completion.settled) {
          // Replay only pre-ack notifications that belong to the turn the
          // backend actually accepted. Anything older is stale history.
          this.replaysBufferedEvents(turn);
        } else {
          turn.preAckEvents.length = 0;
        }
        this.emitActiveProgress(true);

        const completionState = await completion.promise;

        const messagesRes = await this.request(
          "session/messages",
          {
            sessionId,
            direction: "forward",
            ...(beforeMessageId ? { afterMessageId: beforeMessageId } : {}),
          },
          remainingMs(),
          signal
        );

        const messages = extractMessageArray(messagesRes).filter((message) => {
          const id = messageIdOf(message);
          if (id && seenMessageIds.has(String(id))) return false;
          const msgTurnId =
            message?.turnId || message?.info?.turnId || message?.info?.turn?.turnId || null;
          if (turn.turnId && msgTurnId && String(msgTurnId) !== String(turn.turnId)) {
            return false;
          }
          return true;
        });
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
        if (!responseText && turn) {
          responseText = turn.textChunks.join("");
        }

        if (messageModel) activeModel = messageModel;

        const completionError =
          completionState.error ||
          (completionState.reason === "prompt_failed" ? messageError : null) ||
          messageError;

        if (completionState.reason === "prompt_failed" || messageError) {
          throw toAssistantError(completionError);
        }

        const finalToolCalls =
          toolCalls.length > 0
            ? toolCalls
            : turn
              ? Array.from(turn.toolCalls.values())
              : [];
        const deniedActions = turn ? turn.deniedActions : [];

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
          const turn = this.activeTurn;
          if (turn) turn.turnActive = false;
          if (turn && !turn.terminal) {
            const graceEnd = Date.now() + ZCODE_STOP_GRACE_MS;
            let stopAcknowledged = false;
            try {
              await this.request(
                "session/stop",
                { sessionId },
                Math.max(1, graceEnd - Date.now())
              );
              stopAcknowledged = true;
            } catch (stopErr) {
              this.log(
                `[${this.workerId}] session/stop failed during ${cancelled ? "cancel" : "timeout"}: ${
                  stopErr?.message || stopErr
                }`
              );
            }
            const stoppedCleanly =
              stopAcknowledged &&
              (await this.waitForTurnTermination(
                turn,
                Math.max(0, graceEnd - Date.now())
              ));
            if (!stoppedCleanly) {
              this.log(
                `[${this.workerId}] Active ZCode turn did not confirm stop (rpc ack + correlated terminal state) within grace period; disposing tainted worker`
              );
              this.tainted = true;
              this.dispose();
              if (this.onExit) this.onExit(this.workerId);
            }
          }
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
          this.sessionPolicies.delete(sessionId);
          confirmedSession = false;
          if (onSessionInvalidated) onSessionInvalidated(sessionId);
        }
        if (outErr && typeof outErr === "object") {
          if (sessionId && confirmedSession && !outErr.sessionId) {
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

  createCompletion(
    sessionId,
    timeoutMs,
    signal,
    deadline = Date.now() + timeoutMs,
    turn = null
  ) {
    let settled = false;
    let timer = null;
    let resolveFn;
    let rejectFn;

    const revokePermissionAuth = () => {
      if (turn) turn.turnActive = false;
    };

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
      revokePermissionAuth();
      cleanup();
      rejectFn(createAbortError("Job cancelled"));
    }

    if (signal) {
      if (signal.aborted) {
        settled = true;
        revokePermissionAuth();
        rejectFn(createAbortError("Job cancelled"));
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (!settled) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        revokePermissionAuth();
        cleanup();
        rejectFn(
          new Error(`zcode app-server prompt timed out after ${timeoutMs}ms`)
        );
      }, Math.max(0, deadline - Date.now()));
    }

    return {
      promise,
      get settled() {
        return settled;
      },
      resolve: (value) => {
        if (settled) return;
        settled = true;
        revokePermissionAuth();
        cleanup();
        resolveFn(value);
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        revokePermissionAuth();
        cleanup();
        rejectFn(err);
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        revokePermissionAuth();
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
      this.sessionPolicies.delete(sessionId);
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
    this.sessionPolicies.clear();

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
        // See handleProcessFailure: readline can synchronously re-emit a
        // stream error after the interface is detached.
        rl.on("error", () => {});
        rl.close();
      } catch {}
    }
    if (proc) {
      try {
        // Process-level listeners can be detached, but leave the stdin/stdout/
        // stderr "error" listeners attached. Late EPIPE events on closing pipes
        // must remain handled; they are no-ops because this.proc is now null.
        proc.removeAllListeners("exit");
        proc.removeAllListeners("error");
        proc.stderr?.removeAllListeners("data");
        proc.stdout?.removeAllListeners("data");
      } catch {}
      if (!proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
    }
  }
}

function disposedPoolError() {
  const err = new Error("ZCode app-server pool has been disposed");
  err.code = "ZCODE_POOL_DISPOSED";
  return err;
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
    const requestedConcurrency = Number(maxConcurrency);
    const integerConcurrency = Number.isFinite(requestedConcurrency)
      ? Math.trunc(requestedConcurrency)
      : 3;
    this.maxConcurrency = Math.min(Math.max(integerConcurrency, 1), 6);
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
    this.pendingSessions = new Map();
    this.waiters = [];
    this.disposed = false;

    this.reaper = setInterval(() => this.reapIdleWorkers(), 60_000);
    if (typeof this.reaper.unref === "function") this.reaper.unref();
  }

  createSlot() {
    if (this.disposed) throw disposedPoolError();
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
    for (const [sid, ownerId] of this.pendingSessions.entries()) {
      if (ownerId === workerId) this.pendingSessions.delete(sid);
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
    if (this.disposed) throw disposedPoolError();
    if (signal?.aborted) {
      throw createAbortError("Job cancelled");
    }

    const waitOnSlot = async (target) => {
      if (onProgress) {
        onProgress({
          stage: "queued",
          workerId: target.id,
          lastActivity: `Waiting for bound ZCode worker ${target.id}`,
        });
      }
      const waited = await this.waitForSlot(
        (slot) => slot.id === target.id,
        signal,
        sessionId
      );
      if (this.disposed) throw disposedPoolError();
      return waited;
    };

    if (sessionId && this.sessionToWorker.has(sessionId)) {
      const targetId = this.sessionToWorker.get(sessionId);
      const target = this.slots.get(targetId);
      if (target) {
        if (!target.busy) {
          target.busy = true;
          return target;
        }
        return waitOnSlot(target);
      }
      this.sessionToWorker.delete(sessionId);
    }

    // An unbound persisted session is reserved on its first worker immediately,
    // before session/resume returns. A second concurrent request must queue on
    // that worker rather than spawning a competing resume on worker 2.
    if (sessionId && this.pendingSessions.has(sessionId)) {
      const targetId = this.pendingSessions.get(sessionId);
      const target = this.slots.get(targetId);
      if (target) {
        if (!target.busy) {
          target.busy = true;
          return target;
        }
        return waitOnSlot(target);
      }
      this.pendingSessions.delete(sessionId);
    }

    const reserve = (slot) => {
      slot.busy = true;
      if (sessionId) this.pendingSessions.set(sessionId, slot.id);
      return slot;
    };

    const idle = this.pickIdleSlot();
    if (idle) return reserve(idle);

    if (this.slots.size < this.maxConcurrency) {
      return reserve(this.createSlot());
    }

    if (onProgress) {
      onProgress({
        stage: "queued",
        lastActivity: `Waiting for free ZCode pool slot (${this.slots.size}/${this.maxConcurrency} busy)`,
      });
    }
    const slot = await this.waitForSlot(() => true, signal, sessionId);
    if (this.disposed) {
      this.releaseSlot(slot);
      throw disposedPoolError();
    }
    if (sessionId) {
      const owner = this.sessionToWorker.get(sessionId) || this.pendingSessions.get(sessionId);
      if (owner && owner !== slot.id) {
        // Another same-session waiter won a different slot in the same tick.
        // Give this slot back and queue on the owner instead.
        this.releaseSlot(slot);
        return this.acquireSlot(sessionId, signal, onProgress);
      }
      this.pendingSessions.set(sessionId, slot.id);
    }
    return slot;
  }

  waitForSlot(predicate, signal, sessionId = null) {
    return new Promise((resolve, reject) => {
      if (this.disposed) {
        reject(disposedPoolError());
        return;
      }
      if (signal?.aborted) {
        reject(createAbortError("Job cancelled"));
        return;
      }
      const detach = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        detach();
        reject(createAbortError("Job cancelled"));
      };
      const waiter = {
        predicate,
        sessionId: sessionId ? String(sessionId) : null,
        resolve: (slot) => {
          detach();
          resolve(slot);
        },
        reject: (err) => {
          detach();
          reject(err);
        },
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  releaseSlot(slot) {
    if (!slot) return;
    slot.lastUsedAt = Date.now();
    if (this.disposed || !this.slots.has(slot.id)) {
      slot.busy = false;
      return;
    }
    const idx = this.waiters.findIndex((w) => w.predicate(slot));
    if (idx !== -1) {
      const [waiter] = this.waiters.splice(idx, 1);
      if (waiter.sessionId) {
        // Atomically restore ownership before the waiter resumes. Worker exit
        // may have cleared sessionToWorker in the meantime; without this a
        // third concurrent acquireSlot(sessionId) could bind a second worker.
        if (slot.boundSessions.has(waiter.sessionId)) {
          this.sessionToWorker.set(waiter.sessionId, slot.id);
          this.pendingSessions.delete(waiter.sessionId);
        } else {
          this.pendingSessions.set(waiter.sessionId, slot.id);
        }
      }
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
    if (this.disposed) throw disposedPoolError();
    const requestedSessionId = args?.sessionId ? String(args.sessionId) : null;
    const slot = await this.acquireSlot(requestedSessionId, hooks.signal, hooks.onProgress);
    if (this.disposed) throw disposedPoolError();
    const sessionConfirmed = Boolean(
      requestedSessionId &&
        slot.boundSessions.has(requestedSessionId) &&
        this.sessionToWorker.get(requestedSessionId) === slot.id
    );
    const bindSession = (sid) => {
      if (!sid) return;
      if (this.disposed || !this.slots.has(slot.id)) return;
      if (requestedSessionId && requestedSessionId !== sid) {
        this.pendingSessions.delete(requestedSessionId);
      }
      this.pendingSessions.delete(sid);
      slot.boundSessions.add(sid);
      this.sessionToWorker.set(sid, slot.id);
    };
    const invalidateSession = (sid) => {
      if (!sid) return;
      slot.boundSessions.delete(sid);
      this.pendingSessions.delete(sid);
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
      if (requestedSessionId && this.pendingSessions.get(requestedSessionId) === slot.id) {
        this.pendingSessions.delete(requestedSessionId);
      }
      this.releaseSlot(slot);
    }
  }

  async closeSession(sessionId) {
    if (this.disposed) throw disposedPoolError();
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
      slot = await this.waitForSlot((s) => s.id === workerId, null, sessionId);
    }
    try {
      const res = await slot.client.closeSession(sessionId);
      slot.boundSessions.delete(sessionId);
      this.pendingSessions.delete(sessionId);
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
    if (this.disposed) throw disposedPoolError();
    let slot = this.slots.values().next().value;
    if (!slot) slot = this.createSlot();
    return slot.client.ensureStarted();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.reaper);
    const err = disposedPoolError();
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      try {
        waiter.reject(err);
      } catch {}
    }
    this.pendingSessions.clear();
    const slots = Array.from(this.slots.values());
    this.slots.clear();
    this.sessionToWorker.clear();
    for (const slot of slots) {
      slot.busy = false;
      slot.boundSessions.clear();
      slot.client.dispose();
    }
  }

}
