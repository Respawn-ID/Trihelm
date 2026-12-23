import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { isReadOnlyToolCall } from "./dsh-pool.mjs";
import { extractPathsFromToolCall, resolveScopeConfig } from "./scope.mjs";
import { createAbortError, WorkerPool } from "./worker-pool.mjs";

const INVALID_SESSION_RE =
  /session\s*(?:id\s*)?(?:not\s*found|unknown|invalid|expired|closed|does\s*not\s*exist)|(?:unknown|invalid|expired|missing|closed)\s+session/i;

const THINKING_ID_RE = /^(thinking|thought_level|reasoning_effort|reasoning|effort)$/i;
const UNATTENDED_MODES = ["auto", "yolo", "bypass", "bypassPermissions", "allow_all"];
const INTERACTIVE_MODES = ["default", "ask"];
const RUNTIME_ACP_ARGS = Symbol.for("trihelm.runtimeAcpArgs");
const terminatedChildren = new WeakSet();
const childKillTimers = new WeakMap();

function isUnattendedModeValue(value) {
  const v = String(value || "").trim().toLowerCase();
  if (!v) return false;
  return (
    UNATTENDED_MODES.some((m) => m.toLowerCase() === v) ||
    /^(bypass[-_]?permissions|allow[-_]?all|full[-_]?auto|yolo[-_]?(?:mode)?)$/.test(v)
  );
}

function hasRestrictiveScope(args, scopeConfig, permissionPolicy) {
  if (permissionPolicy === "read_only") return true;
  if (scopeConfig?.hasExplicitScope) return true;
  return (
    (Array.isArray(args?.allowedPaths) && args.allowedPaths.length > 0) ||
    (Array.isArray(args?.forbiddenPaths) && args.forbiddenPaths.length > 0)
  );
}

function toRegExp(pattern) {
  if (!pattern) return null;
  if (pattern instanceof RegExp) return pattern;
  try {
    return new RegExp(String(pattern), "i");
  } catch {
    return null;
  }
}

/**
 * Locates a `configOptions` entry (from `session/new` or `session/load`)
 * matching `category` first, then falling back to `idPattern` against `id`.
 */
export function findConfigOption(configOptions, { category, idPattern } = {}) {
  if (!Array.isArray(configOptions)) return null;
  const re = toRegExp(idPattern);
  if (category) {
    const byCategory = configOptions.find(
      (opt) => opt && typeof opt === "object" && opt.category === category
    );
    if (byCategory) return byCategory;
  }
  if (re) {
    const byId = configOptions.find((opt) => opt && typeof opt === "object" && re.test(String(opt.id || "")));
    if (byId) return byId;
  }
  return null;
}

function findThinkingOption(optionOrConfigOptions) {
  if (Array.isArray(optionOrConfigOptions)) {
    return (
      findConfigOption(optionOrConfigOptions, {
        category: "thought_level",
        idPattern: THINKING_ID_RE,
      }) || optionOrConfigOptions.find((o) => o && THINKING_ID_RE.test(String(o.id || ""))) || null
    );
  }
  if (!optionOrConfigOptions || typeof optionOrConfigOptions !== "object") return null;
  if (
    optionOrConfigOptions.category === "thought_level" ||
    THINKING_ID_RE.test(String(optionOrConfigOptions.id || "")) ||
    Array.isArray(optionOrConfigOptions.options)
  ) {
    return optionOrConfigOptions;
  }
  return null;
}

function findModeOption(optionOrConfigOptions) {
  if (Array.isArray(optionOrConfigOptions)) {
    return findConfigOption(optionOrConfigOptions, { category: "mode", idPattern: /^mode$/i });
  }
  if (!optionOrConfigOptions || typeof optionOrConfigOptions !== "object") return null;
  if (optionOrConfigOptions.category === "mode" || optionOrConfigOptions.id === "mode") {
    return optionOrConfigOptions;
  }
  return null;
}

/**
 * Flattens flat (`{ value, name }`), grouped (`{ group, options: [...] }`),
 * and bare-string option lists into uniform `{ value, name, parsedModel, parsedProvider }` records.
 */
export function flattenAcpConfigOptions(options) {
  const out = [];
  const visit = (item, groupName = null) => {
    if (typeof item === "string") {
      out.push(makeFlatEntry(item, item, groupName));
      return;
    }
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item.options)) {
      const nextGroup = item.group || item.name || groupName;
      for (const child of item.options) visit(child, nextGroup);
      return;
    }
    if (typeof item.value !== "string" && item.value !== undefined) return;
    if (item.value === undefined) return;
    const value = String(item.value);
    out.push(makeFlatEntry(value, String(item.name || ""), groupName));
  };
  if (Array.isArray(options)) {
    for (const item of options) visit(item, null);
  }
  return out;
}

function makeFlatEntry(value, name, groupName) {
  let parsedProvider = null;
  let parsedModel = value;
  if (value.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.length >= 2) {
        parsedProvider = String(parsed[0]);
        parsedModel = String(parsed[1]);
      }
    } catch {}
  }
  return {
    value,
    name,
    group: groupName ? String(groupName) : parsedProvider,
    parsedModel,
    parsedProvider,
  };
}

function foldAlphaNum(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function trailingSegment(str) {
  const s = String(str || "").trim();
  const idx = s.lastIndexOf("/");
  return idx === -1 ? s : s.slice(idx + 1);
}

/**
 * Resolves a requested model against a `model` config option supporting flat,
 * grouped, JSON-tuple, and plain string values. Never throws on unknown models.
 */
export function resolveAcpModelOption(modelOpt, requestedModel) {
  const currentValue = modelOpt?.currentValue ?? null;
  const req = typeof requestedModel === "string" ? requestedModel.trim() : "";
  if (!req) {
    return { value: currentValue, needsSwitch: false, matched: true, note: null };
  }

  const flat = flattenAcpConfigOptions(modelOpt?.options);
  if (flat.length === 0) {
    // Minimal agents that omit `options` entirely: pass the explicit value through.
    if (!modelOpt || modelOpt.options === undefined) {
      return {
        value: req,
        needsSwitch: req !== currentValue,
        matched: true,
        note: null,
      };
    }
    return {
      value: currentValue,
      needsSwitch: false,
      matched: false,
      note: `Requested model '${req}' could not be matched (no model options advertised); kept current model ${currentValue || "default"}.`,
    };
  }

  const finish = (opt, matched, note = null) => ({
    value: opt ? opt.value : currentValue,
    needsSwitch: opt ? opt.value !== currentValue : false,
    matched,
    note,
  });

  // 0. Explicit JSON tuple request: match raw value or inner model segment.
  let reqModelOnly = req;
  if (req.startsWith("[")) {
    const rawExact = flat.find((o) => o.value.toLowerCase() === req.toLowerCase());
    if (rawExact) return finish(rawExact, true, null);
    try {
      const parsed = JSON.parse(req);
      if (Array.isArray(parsed) && parsed.length >= 2) reqModelOnly = String(parsed[1]);
    } catch {}
  }

  // 1. Exact value match (case-insensitive), including parsed tuple model value.
  const reqLower = req.toLowerCase();
  const reqModelLower = reqModelOnly.toLowerCase();
  const exact = flat.find(
    (o) =>
      o.value.toLowerCase() === reqLower ||
      String(o.parsedModel).toLowerCase() === reqLower ||
      String(o.parsedModel).toLowerCase() === reqModelLower
  );
  if (exact) return finish(exact, true, null);

  // 2. Trailing segment after `/` match (also honours provider prefix when given).
  const reqTail = trailingSegment(req).toLowerCase();
  const reqProviderPrefix = req.includes("/") ? req.slice(0, req.lastIndexOf("/")).toLowerCase() : null;
  if (reqTail) {
    const tailMatches = flat.filter((o) => {
      const candidates = [trailingSegment(o.value).toLowerCase(), trailingSegment(o.parsedModel).toLowerCase()];
      return candidates.includes(reqTail);
    });
    if (tailMatches.length > 0) {
      let best = tailMatches[0];
      if (reqProviderPrefix && tailMatches.length > 1) {
        const providerMatch = tailMatches.find((o) => {
          const grp = String(o.group || o.parsedProvider || "").toLowerCase();
          const valLower = o.value.toLowerCase();
          return (
            grp === reqProviderPrefix ||
            grp.endsWith(`/${reqProviderPrefix}`) ||
            valLower.startsWith(`${reqProviderPrefix}/`) ||
            valLower.includes(`/${reqProviderPrefix}/`) ||
            valLower.includes(`"${reqProviderPrefix}"`)
          );
        });
        if (providerMatch) best = providerMatch;
      }
      const note =
        best.value.toLowerCase() === reqLower
          ? null
          : `Mapped requested model '${req}' to '${best.value}' (${best.name || best.parsedModel}).`;
      return finish(best, true, note);
    }
  }

  // 3. Normalized alphanumeric match against value, parsedModel, or name.
  const reqFold = foldAlphaNum(reqModelOnly);
  if (reqFold) {
    const folded = flat.find((o) => {
      const valFold = foldAlphaNum(o.value);
      const modelFold = foldAlphaNum(o.parsedModel);
      const tailFold = foldAlphaNum(trailingSegment(o.parsedModel));
      const nameFold = foldAlphaNum(o.name);
      return (
        valFold === reqFold ||
        modelFold === reqFold ||
        tailFold === reqFold ||
        (nameFold && nameFold === reqFold)
      );
    });
    if (folded) return finish(folded, true, null);
  }

  // 4. Substring match (raw or alphanumeric-folded) against value / name.
  const substr = flat.find((o) => {
    const valLower = o.value.toLowerCase();
    const nameLower = String(o.name || "").toLowerCase();
    return (
      (reqLower.length >= 3 && (valLower.includes(reqLower) || nameLower.includes(reqLower))) ||
      (reqFold.length >= 4 &&
        (foldAlphaNum(o.value).includes(reqFold) ||
          (nameLower && foldAlphaNum(o.name).includes(reqFold))))
    );
  });
  if (substr) {
    return finish(substr, true, `Fuzzy-matched requested model '${req}' to '${substr.value}'.`);
  }

  return {
    value: currentValue,
    needsSwitch: false,
    matched: false,
    note: `Requested model '${req}' was not found in available ACP model options; kept current model ${currentValue || "default"}.`,
  };
}

const EFFORT_PREFERENCE = {
  off: ["off", "none", "disabled", "minimal", "low"],
  minimal: ["minimal", "low", "medium"],
  low: ["low", "minimal", "medium", "high"],
  medium: ["medium", "high", "low"],
  high: ["high", "medium", "xhigh", "max", "low"],
  xhigh: ["xhigh", "x-high", "max", "high"],
  max: ["max", "xhigh", "high"],
};

/**
 * Resolves a requested reasoning/thinking effort to an exact available option
 * value, degrading gracefully (`medium` -> `high`/`low`, `xhigh` -> `max`/`high`).
 * Accepts either the thinking config option object or the full configOptions array.
 */
export function resolveAcpThinkingOption(optionOrConfigOptions, requestedEffort) {
  const opt = findThinkingOption(optionOrConfigOptions);
  const currentValue = opt?.currentValue ?? null;
  const configId = opt?.id || "thought_level";
  const req = typeof requestedEffort === "string" ? requestedEffort.trim().toLowerCase() : "";
  if (!req) {
    return { id: configId, configId, value: currentValue, needsSwitch: false, matched: true, note: null };
  }
  if (!opt) {
    return {
      id: null,
      configId: null,
      value: null,
      needsSwitch: false,
      matched: false,
      note: `Agent does not advertise a thinking/reasoning option; ignored effort '${req}'.`,
    };
  }

  const flat = flattenAcpConfigOptions(opt.options);
  const findByToken = (token) => {
    const lower = token.toLowerCase();
    return flat.find((o) => o.value.toLowerCase() === lower) ||
      flat.find((o) => o.value.toLowerCase().replace(/[\s_-]+/g, "") === lower.replace(/[\s_-]+/g, "")) ||
      flat.find((o) => String(o.name || "").toLowerCase() === lower) ||
      null;
  };

  const prefs = EFFORT_PREFERENCE[req] || [req, "high", "medium", "low"];
  for (let i = 0; i < prefs.length; i += 1) {
    const found = findByToken(prefs[i]);
    if (found) {
      const exactName = prefs[i] === req || found.value.toLowerCase() === req;
      return {
        id: configId,
        configId,
        value: found.value,
        needsSwitch: found.value !== currentValue,
        matched: true,
        note:
          exactName || i === 0
            ? null
            : `Effort '${req}' unavailable on this agent; degraded to '${found.value}'.`,
      };
    }
  }

  return {
    id: configId,
    configId,
    value: currentValue,
    needsSwitch: false,
    matched: false,
    note: `Effort '${req}' could not be mapped to any available thinking option; kept current value ${currentValue || "default"}.`,
  };
}

/**
 * Resolves ACP session mode for `allow_all` (unattended: auto/yolo/bypass/...)
 * vs `read_only` (interactive default/ask — never plan, which can block reads).
 */
export function resolveAcpModeOption(optionOrConfigOptions, permissionPolicy) {
  const opt = findModeOption(optionOrConfigOptions);
  const currentValue = opt?.currentValue ?? null;
  const configId = opt?.id || "mode";
  const policy = permissionPolicy === "allow_all" ? "allow_all" : "read_only";
  if (!opt) {
    return { id: null, configId: null, value: null, needsSwitch: false, matched: false, note: null };
  }

  const flat = flattenAcpConfigOptions(opt.options);
  const findByValue = (target) => {
    const lower = target.toLowerCase();
    return (
      flat.find((o) => o.value.toLowerCase() === lower) ||
      flat.find((o) => o.value.toLowerCase().replace(/[\s_-]+/g, "") === lower.replace(/[\s_-]+/g, "")) ||
      null
    );
  };

  const finish = (found, note = null) => ({
    id: configId,
    configId,
    value: found ? found.value : currentValue,
    needsSwitch: found ? found.value !== currentValue : false,
    matched: Boolean(found),
    note,
  });

  if (policy === "allow_all") {
    for (const candidate of UNATTENDED_MODES) {
      const found = findByValue(candidate);
      if (found) return finish(found);
    }
    return {
      id: configId,
      configId,
      value: currentValue,
      needsSwitch: false,
      matched: false,
      note: "No unattended ACP mode advertised; kept current mode and relying on permission callback.",
    };
  }

  for (const candidate of INTERACTIVE_MODES) {
    const found = findByValue(candidate);
    if (found) return finish(found);
  }
  // Never pick plan / unattended modes for read_only if default/ask are missing.
  const safeFallback = flat.find((o) => {
    const v = o.value.toLowerCase();
    return !/plan|auto|yolo|bypass|allow_all/i.test(v);
  });
  if (safeFallback) return finish(safeFallback);
  return {
    id: configId,
    configId,
    value: currentValue,
    needsSwitch: false,
    matched: false,
    note: "No interactive ACP mode advertised; kept current mode and relying on read_only permission callback.",
  };
}

function choosePermissionOption(options, allow) {
  if (!Array.isArray(options) || options.length === 0) return null;
  if (allow) {
    return (
      options.find((o) => o.kind === "allow_once") ||
      options.find((o) => o.kind === "allow_always") ||
      options[0]
    );
  }
  return (
    options.find((o) => o.kind === "reject_once") ||
    options.find((o) => o.kind === "reject_always") ||
    null
  );
}

function extractChunkText(update) {
  if (!update) return "";
  if (typeof update.content === "string") return update.content;
  if (update.content && typeof update.content.text === "string") return update.content.text;
  if (typeof update.text === "string") return update.text;
  return "";
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Normalizes ACP `usage_update` or `session/prompt` usage payloads (camelCase
 * or snake_case) into Trihelm's `{ inputTokens, outputTokens, ... }` shape.
 */
export function normalizeAcpUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const u = raw.usage && typeof raw.usage === "object" ? raw.usage : raw;
  const cached = toNonNegInt(
    u.cachedReadTokens ?? u.cached_read_tokens ?? u.cache_read_input_tokens ?? u.cachedInputTokens ?? u.cached_input_tokens
  );
  const cacheCreation = toNonNegInt(
    u.cachedWriteTokens ?? u.cache_creation_input_tokens ?? u.cacheCreationInputTokens
  );
  const uncachedRaw = u.inputTokens ?? u.input_tokens;
  const outputRaw = u.outputTokens ?? u.output_tokens;
  const totalRaw = u.totalTokens ?? u.total_tokens;
  if (
    uncachedRaw === undefined &&
    outputRaw === undefined &&
    totalRaw === undefined &&
    cached === 0 &&
    cacheCreation === 0
  ) {
    return null;
  }
  const uncached = toNonNegInt(uncachedRaw);
  const output = toNonNegInt(outputRaw);
  const inputTokens = uncachedRaw !== undefined ? uncached + cached + cacheCreation : Math.max(0, toNonNegInt(totalRaw) - output);
  const thinkingTokens = toNonNegInt(
    u.thoughtsTokens ?? u.thoughts_tokens ?? u.thinkingTokens ?? u.thinking_tokens
  );
  const costObj = u.cost && typeof u.cost === "object" ? u.cost : null;
  const costUsd =
    typeof u.costUsd === "number"
      ? u.costUsd
      : typeof u.cost_usd === "number"
        ? u.cost_usd
        : costObj && typeof costObj.amount === "number"
          ? costObj.amount
          : null;
  return {
    inputTokens,
    uncachedInputTokens: uncached,
    cachedInputTokens: cached,
    cacheCreationInputTokens: cacheCreation,
    outputTokens: output,
    thinkingTokens,
    totalTokens: inputTokens + output,
    ...(costUsd !== null ? { costUsd } : {}),
  };
}

function hasUsableTokens(usage) {
  return Boolean(
    usage &&
      typeof usage === "object" &&
      (toNonNegInt(usage.inputTokens) > 0 ||
        toNonNegInt(usage.outputTokens) > 0 ||
        toNonNegInt(usage.totalTokens) > 0 ||
        toNonNegInt(usage.total_tokens) > 0)
  );
}

function ensureScopeConfig(scopeConfig) {
  if (scopeConfig && typeof scopeConfig.checkPath === "function") return scopeConfig;
  return resolveScopeConfig(scopeConfig || {});
}

export class GenericAcpClient {
  constructor({
    agentId = "agent",
    label = "ACP Agent",
    command,
    args = ["acp"],
    env = process.env,
    defaultSyncTimeoutMs = 150_000,
    defaultModel = null,
    defaultEffort = "high",
    resolveCwd = (c) => path.resolve(c),
    resolveTimeoutMs = (a, isAsync) => a?.timeoutMs || (isAsync ? 1_800_000 : 150_000),
    truncate = (s, n = 120_000) => String(s || "").slice(0, n),
    postTurnUsageReader = null,
    log = () => {},
    workerId = `${agentId}-1`,
    onExit = null,
    cancelGraceMs = 800,
    killGraceMs = 1500,
  }) {
    this.agentId = agentId;
    this.label = label;
    this.command = command;
    this.args = Array.isArray(args) ? args : [];
    this.env = env || process.env;
    this.defaultSyncTimeoutMs = defaultSyncTimeoutMs;
    this.defaultModel = defaultModel;
    this.defaultEffort = defaultEffort;
    this.resolveCwd = resolveCwd;
    this.resolveTimeoutMs = resolveTimeoutMs;
    this.truncate = truncate;
    this.postTurnUsageReader = postTurnUsageReader;
    this.log = log;
    this.workerId = workerId;
    this.onExit = onExit;
    this.cancelGraceMs = Number.isFinite(Number(cancelGraceMs)) && Number(cancelGraceMs) >= 0 ? Number(cancelGraceMs) : 800;
    this.killGraceMs = Number.isFinite(Number(killGraceMs)) && Number(killGraceMs) >= 0 ? Number(killGraceMs) : 1500;

    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.initPromise = null;
    this.agentInfo = null;
    this.stderrTail = [];
    this.activeTurn = null;
    this.sessionConfigs = new Map(); // sessionId -> { configOptions, modes }
    this.queue = Promise.resolve();
    this.tainted = false;
  }

  isRunning() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  async ensureStarted({ signal = null, timeoutMs = 30_000 } = {}) {
    if (signal?.aborted) throw createAbortError("Job cancelled");
    if (this.proc && this.isRunning() && this.initPromise) {
      return this.awaitInit(this.initPromise, { signal, timeoutMs });
    }

    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
    this.initPromise = (async () => {
      const cmdStr = String(this.command);
      const useNodeBundle = /\.(?:cjs|js|mjs)$/i.test(cmdStr);
      const spawnCmd = useNodeBundle ? process.execPath : cmdStr;
      const spawnArgs = useNodeBundle ? [cmdStr, ...this.args] : this.args;
      const proc = spawn(spawnCmd, spawnArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...this.env },
      });
      this.proc = proc;
      this.stderrTail = [];
      this.tainted = false;

      const streamError = (source) => (err) => {
        this.handleProcessFailure(
          proc,
          new Error(`${this.agentId} ACP ${source} stream error: ${err?.message || err}`),
          { source }
        );
      };
      proc.stdin?.on("error", streamError("stdin"));
      proc.stdout?.on("error", streamError("stdout"));
      proc.stderr?.on("error", streamError("stderr"));

      proc.stderr.on("data", (chunk) => {
        if (this.proc !== proc) return;
        this.stderrTail.push(chunk.toString());
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      });

      this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      this.rl.on("line", (line) => this.handleLine(line));
      this.rl.on("error", (err) => {
        this.handleProcessFailure(
          proc,
          new Error(`${this.agentId} ACP readline error: ${err?.message || err}`),
          { source: "readline" }
        );
      });

      proc.on("exit", (code, sig) => {
        if (this.proc !== proc) return;
        const err = new Error(
          `${this.label} ACP process exited unexpectedly (code=${code}, signal=${sig}). stderr: ${this.stderrTail.join("").slice(-1500)}`
        );
        this.handleProcessFailure(proc, err, { kill: false });
      });

      proc.on("error", (err) => {
        if (this.proc !== proc) return;
        this.handleProcessFailure(proc, err);
      });

      try {
        const initRes = await this.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "trihelm", version: "1.12.0" },
          },
          bounded,
          signal
        );
        this.agentInfo = initRes?.agentInfo || null;
        return initRes;
      } catch (err) {
        if (this.proc === proc) this.handleProcessFailure(proc, err);
        throw err;
      }
    })();

    return this.awaitInit(this.initPromise, { signal, timeoutMs });
  }

  async awaitInit(initPromise, { signal = null, timeoutMs = 30_000 } = {}) {
    if (signal?.aborted) throw createAbortError("Job cancelled");
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
    let timer = null;
    let onAbort = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      onAbort = null;
    };
    try {
      return await Promise.race([
        initPromise.then(
          (res) => {
            cleanup();
            return res;
          },
          (err) => {
            cleanup();
            throw err;
          }
        ),
        new Promise((_, reject) => {
          onAbort = () => reject(createAbortError("Job cancelled"));
          if (signal) signal.addEventListener("abort", onAbort, { once: true });
          timer = setTimeout(() => {
            const err = new Error(`${this.label} ACP request 'initialize' timed out after ${waitMs}ms`);
            err.timedOut = true;
            reject(err);
          }, waitMs);
        }),
      ]);
    } catch (err) {
      cleanup();
      if (this.initPromise === initPromise) {
        this.dispose();
      }
      throw err;
    }
  }

  /**
   * Idempotent child teardown: closes stdio pipes, sends SIGTERM, and escalates
   * to SIGKILL via an unref()'d timer cleared on exit/close. Safe to call
   * multiple times for the same child process.
   */
  terminateChild(proc, { graceMs = 500 } = {}) {
    if (!proc) return;
    if (terminatedChildren.has(proc)) return;
    terminatedChildren.add(proc);

    const existingTimer = childKillTimers.get(proc);
    if (existingTimer) clearTimeout(existingTimer);
    childKillTimers.delete(proc);

    const closePipe = (stream) => {
      if (!stream) return;
      try { stream.on("error", () => {}); } catch {}
      try { stream.end?.(); } catch {}
      try { stream.destroy?.(); } catch {}
    };

    try {
      proc.stdout?.removeAllListeners?.("data");
      proc.stderr?.removeAllListeners?.("data");
    } catch {}

    closePipe(proc.stdin);
    closePipe(proc.stdout);
    closePipe(proc.stderr);

    const stillRunning = () => proc.exitCode === null && proc.signalCode === null;
    if (stillRunning()) {
      try { proc.kill("SIGTERM"); } catch {}
      const ms = Number.isFinite(Number(graceMs)) && Number(graceMs) >= 0 ? Number(graceMs) : 500;
      const killTimer = setTimeout(() => {
        childKillTimers.delete(proc);
        if (stillRunning()) {
          try { proc.kill("SIGKILL"); } catch {}
        }
      }, ms);
      if (typeof killTimer.unref === "function") killTimer.unref();
      childKillTimers.set(proc, killTimer);
      const disarm = () => {
        clearTimeout(killTimer);
        childKillTimers.delete(proc);
      };
      try {
        proc.once("exit", disarm);
        proc.once("close", disarm);
      } catch {}
    }
  }

  handleProcessFailure(proc, err, { source = "process", kill = true } = {}) {
    if (this.proc !== proc) return;
    this.log(`[${this.workerId}] ${this.label} ACP ${source} failure: ${err?.message || err}`);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
    const rl = this.rl;
    if (this.proc === proc) this.proc = null;
    this.rl = null;
    this.initPromise = null;
    this.activeTurn = null;
    this.sessionConfigs.clear();
    if (rl) {
      try {
        rl.removeAllListeners();
        rl.on("error", () => {});
        rl.close();
      } catch {}
    }
    this.terminateChild(proc, { graceMs: kill ? (this.killGraceMs || 500) : 0 });
    if (this.onExit) this.onExit(this.workerId);
  }

  sendRaw(obj, onWriteError = null) {
    const proc = this.proc;
    if (!proc || !proc.stdin || !proc.stdin.writable || proc.stdin.destroyed) {
      throw new Error(`${this.label} ACP process is not running.`);
    }
    const payload = `${JSON.stringify(obj)}\n`;
    try {
      proc.stdin.write(payload, (err) => {
        if (!err) return;
        if (onWriteError) onWriteError(err);
        this.handleProcessFailure(
          proc,
          new Error(`${this.label} ACP stdin write failed: ${err.message || err}`),
          { source: "stdin" }
        );
      });
    } catch (err) {
      if (onWriteError) onWriteError(err);
      this.handleProcessFailure(
        proc,
        new Error(`${this.label} ACP stdin write failed: ${err.message || err}`),
        { source: "stdin" }
      );
      throw err;
    }
  }

  request(method, params, timeoutMs = this.defaultSyncTimeoutMs, signal = null, options = {}) {
    const { keepPendingOnDetach = false, onSettled = null, onTimeout = null } = options;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError("Job cancelled"));
        return;
      }
      const id = this.nextId++;
      let callerSettled = false;
      const settleCaller = (fn, val) => {
        if (callerSettled) return;
        callerSettled = true;
        fn(val);
      };
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        if (!keepPendingOnDetach) this.pending.delete(id);
        settleCaller(reject, createAbortError("Job cancelled"));
      };
      const timer = setTimeout(() => {
        cleanup();
        if (!keepPendingOnDetach) this.pending.delete(id);
        if (onTimeout) {
          try {
            onTimeout();
          } catch {}
        }
        const err = new Error(`${this.label} ACP request '${method}' timed out after ${timeoutMs}ms`);
        err.timedOut = true;
        settleCaller(reject, err);
      }, timeoutMs);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (val) => {
          cleanup();
          if (onSettled) try { onSettled(); } catch {}
          settleCaller(resolve, val);
        },
        reject: (err) => {
          cleanup();
          if (onSettled) try { onSettled(); } catch {}
          settleCaller(reject, err);
        },
        timer,
        method,
      });

      const onWriteError = (err) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(err);
      };

      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params }, onWriteError);
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        settleCaller(reject, err);
      }
    });
  }

  handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.log(`[${this.workerId}] Ignored non-JSON stdout from ${this.label}: ${trimmed.slice(0, 200)}`);
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(
          `${this.label} ACP error (${msg.error.code}): ${msg.error.message || JSON.stringify(msg.error)}`
        );
        err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.method) {
      this.handleIncomingRequest(msg);
      return;
    }

    if (msg.method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }

  handleIncomingRequest(msg) {
    if (msg.method === "session/request_permission") {
      const params = msg.params || {};
      const toolCall = params.toolCall || {};
      const options = params.options || [];
      const turn = this.activeTurn;
      let allow = false;
      let denyReason = "Blocked by permission policy";

      if (!turn || turn.aborted) {
        allow = false;
        denyReason = "Blocked: turn already cancelled, completed, or timed out";
      } else if (params.sessionId !== turn.sessionId) {
        allow = false;
        denyReason = "Blocked: permission request sessionId does not match the active ACP turn";
      } else {
        const policy = turn.permissionPolicy || "read_only";
        const readOnly = isReadOnlyToolCall(toolCall);
        const paths = extractPathsFromToolCall(toolCall, turn.cwd);
        const scopeConfig = turn.scopeConfig;

        if (policy === "allow_all") {
          allow = true;
          if (scopeConfig && scopeConfig.enforced !== false) {
            // Mutating pathless commands cannot be verified against an explicit scope.
            if (!readOnly && paths.length === 0 && scopeConfig.hasExplicitScope) {
              allow = false;
              denyReason = "Blocked by scope policy (no determinable target paths under explicit scope)";
            }
            for (const p of paths) {
              if (!allow) break;
              const check = scopeConfig.checkPath(p, turn.cwd);
              if (!check.allowed) {
                allow = false;
                denyReason = `Blocked by scope policy (${check.reason}: ${check.path || p} vs ${check.matchedRule || "rule"})`;
              }
            }
          }
        } else {
          allow = readOnly;
          denyReason = "Blocked by read_only permission policy";
          // Even read-only tools cannot read protected secret files / forbidden paths.
          if (allow && scopeConfig && scopeConfig.enforced !== false) {
            for (const p of paths) {
              const check = scopeConfig.checkPath(p, turn.cwd);
              if (!check.allowed) {
                allow = false;
                denyReason = `Blocked by scope policy (${check.reason}: ${check.path || p})`;
                break;
              }
            }
          }
        }
      }

      const chosen = choosePermissionOption(options, allow);
      if (!allow && turn) {
        turn.permissionDenials.push({
          title: toolCall.title || toolCall.name || "unknown",
          kind: toolCall.kind || "unknown",
          reason: denyReason,
        });
        this.emitActiveProgress("running", true);
      }

      const result = chosen
        ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
        : { outcome: { outcome: "cancelled" } };

      try {
        this.sendRaw({ jsonrpc: "2.0", id: msg.id, result });
      } catch (err) {
        this.log(`[${this.workerId}] Failed to reply to session/request_permission: ${err.message}`);
      }
      return;
    }

    try {
      this.sendRaw({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
      });
    } catch {}
  }

  emitActiveProgress(stage = "running", force = false) {
    const turn = this.activeTurn;
    if (!turn || !turn.onProgress || turn.aborted) return;
    const now = Date.now();
    if (!force && now - turn.lastEmit < 500) return;
    turn.lastEmit = now;
    const calls = Array.from(turn.toolCalls.values());
    const latestTool = calls.length > 0 ? calls[calls.length - 1] : null;
    try {
      turn.onProgress({
        stage,
        workerId: this.workerId,
        sessionId: turn.sessionId,
        activeModel: turn.activeModel,
        responseChars: turn.textChars,
        thinkingChars: turn.thinkingChars,
        thoughtChars: turn.thinkingChars,
        toolCallCount: calls.length,
        latestTool: latestTool
          ? `${latestTool.title || latestTool.kind || "tool"} (${latestTool.status || "running"})`
          : null,
        deniedCount: turn.permissionDenials.length,
        ...(Number.isFinite(turn.queueWaitMs) ? { queueWaitMs: turn.queueWaitMs } : {}),
      });
    } catch {}
  }

  handleSessionUpdate(params) {
    if (!this.activeTurn || !params) return;
    if (this.activeTurn.aborted) return;
    if (params.sessionId && params.sessionId !== this.activeTurn.sessionId) return;

    const update = params.update || params;
    const kind = update.sessionUpdate || update.type;

    if (kind === "agent_message_chunk") {
      const text = extractChunkText(update);
      if (text) {
        this.activeTurn.textChunks.push(text);
        this.activeTurn.textChars += text.length;
        this.emitActiveProgress("running", false);
      }
    } else if (kind === "agent_thought_chunk") {
      const text = extractChunkText(update);
      if (text) {
        this.activeTurn.thinkingChars += text.length;
        this.emitActiveProgress("thinking", true);
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const id = update.toolCallId || update.id || `tc-${this.activeTurn.toolCalls.size + 1}`;
      const prev = this.activeTurn.toolCalls.get(id) || {};
      this.activeTurn.toolCalls.set(id, {
        id,
        title: update.title || prev.title || "",
        kind: update.kind || prev.kind || "",
        status: update.status || prev.status || "",
      });
      this.emitActiveProgress("tool", true);
    } else if (kind === "usage_update") {
      const norm = normalizeAcpUsage(update);
      if (norm) this.activeTurn.usage = norm;
    }
  }

  enqueue(fn) {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  async ensureSession(args, cwd, signal, remainingMs, sessionConfirmed, onSessionBound, onSessionInvalidated) {
    const requestedSessionId = args.sessionId ? String(args.sessionId) : null;
    if (requestedSessionId && sessionConfirmed && this.sessionConfigs.has(requestedSessionId)) {
      const cached = this.sessionConfigs.get(requestedSessionId);
      return {
        sessionId: requestedSessionId,
        createdNew: false,
        configOptions: cached.configOptions || [],
        modes: cached.modes || null,
      };
    }

    if (requestedSessionId) {
      // Try session/load first (replays history and returns configOptions).
      try {
        const loaded = await this.request(
          "session/load",
          { sessionId: requestedSessionId, cwd, mcpServers: [] },
          remainingMs(30_000),
          signal
        );
        const sid = loaded?.sessionId || requestedSessionId;
        const snapshot = {
          configOptions: Array.isArray(loaded?.configOptions) ? loaded.configOptions : [],
          modes: loaded?.modes || null,
        };
        this.sessionConfigs.set(sid, snapshot);
        if (onSessionBound) onSessionBound(sid);
        return { sessionId: sid, createdNew: false, ...snapshot };
      } catch (err) {
        if (err?.name === "AbortError" || err?.timedOut) throw err;
        const methodMissing = err?.code === -32601 || /method not found|-32601/i.test(String(err?.message || ""));
        if (methodMissing) {
          // Some agents implement session/resume instead of session/load.
          try {
            const resumed = await this.request(
              "session/resume",
              { sessionId: requestedSessionId, cwd, mcpServers: [] },
              remainingMs(30_000),
              signal
            );
            const sid = resumed?.sessionId || requestedSessionId;
            const snapshot = {
              configOptions: Array.isArray(resumed?.configOptions) ? resumed.configOptions : [],
              modes: resumed?.modes || null,
            };
            this.sessionConfigs.set(sid, snapshot);
            if (onSessionBound) onSessionBound(sid);
            return { sessionId: sid, createdNew: false, ...snapshot };
          } catch (resumeErr) {
            if (resumeErr?.name === "AbortError" || resumeErr?.timedOut) throw resumeErr;
            const resumeInvalid =
              resumeErr?.code === -32601 ||
              INVALID_SESSION_RE.test(String(resumeErr?.message || "")) ||
              resumeErr?.code === -32001;
            if (!resumeInvalid) throw resumeErr;
          }
        } else {
          const invalidSession =
            INVALID_SESSION_RE.test(String(err?.message || "")) ||
            err?.code === -32001 ||
            /invalid params|not found/i.test(String(err?.message || ""));
          if (!invalidSession) throw err;
        }
      }

      this.log(
        `[${this.workerId}] Session ${requestedSessionId} could not be loaded on ${this.label}; falling back to session/new`
      );
      this.sessionConfigs.delete(requestedSessionId);
      if (onSessionInvalidated) onSessionInvalidated(requestedSessionId);
    }

    const created = await this.request("session/new", { cwd, mcpServers: [] }, remainingMs(30_000), signal);
    const sessionId = created?.sessionId;
    if (!sessionId) {
      throw new Error(`${this.label} session/new returned no sessionId: ${JSON.stringify(created)}`);
    }
    const snapshot = {
      configOptions: Array.isArray(created?.configOptions) ? created.configOptions : [],
      modes: created?.modes || null,
    };
    this.sessionConfigs.set(sessionId, snapshot);
    if (onSessionBound) onSessionBound(sessionId);
    return { sessionId, createdNew: true, ...snapshot };
  }

  async applyConfigOption(sessionId, configId, value, remainingMs, signal, label) {
    try {
      const setRes = await this.request(
        "session/set_config_option",
        { sessionId, configId, value },
        remainingMs(15_000),
        signal
      );
      if (Array.isArray(setRes?.configOptions)) {
        const snapshot = this.sessionConfigs.get(sessionId);
        if (snapshot) snapshot.configOptions = setRes.configOptions;
        const updated = setRes.configOptions.find((o) => o && o.id === configId);
        if (updated && updated.currentValue !== undefined) return updated.currentValue;
      }
      return value;
    } catch (err) {
      if (err?.name === "AbortError" || err?.timedOut) throw err;
      const msg = `${this.label} could not apply ${label} config '${configId}=${value}' (${err.message}); continuing.`;
      this.log(`[${this.workerId}] ${msg}`);
      return { warning: msg, value };
    }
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
      deadlineAt = null,
      queueWaitMs = null,
    } = {}
  ) {
    return this.enqueue(async () => {
      if (signal?.aborted) throw createAbortError("Job cancelled");
      const prompt = args?.prompt;
      if (!prompt || typeof prompt !== "string") {
        throw new Error("`prompt` (string) is required.");
      }

      const cwd = this.resolveCwd(args.cwd || process.cwd());
      const permissionPolicy = args.permissionPolicy === "allow_all" ? "allow_all" : "read_only";
      const timeoutMs = this.resolveTimeoutMs(args, isAsync);
      const effectiveScope = ensureScopeConfig(scopeConfig || args.scopeConfig || args);

      const remainingMs = (fallbackMs) => {
        if (!Number.isFinite(deadlineAt)) return fallbackMs;
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          const err = new Error(`${this.label} timed out after ${timeoutMs}ms (deadline exhausted before prompt)`);
          err.timedOut = true;
          throw err;
        }
        return Math.min(fallbackMs, remaining);
      };

      if (onProgress) {
        try {
          onProgress({ stage: "starting", workerId: this.workerId, lastActivity: `Connecting to ${this.label} ACP` });
        } catch {}
      }

      await this.ensureStarted({ signal, timeoutMs: remainingMs(30_000) });

      const session = await this.ensureSession(
        args,
        cwd,
        signal,
        remainingMs,
        sessionConfirmed,
        onSessionBound,
        onSessionInvalidated
      );
      const { sessionId, createdNew } = session;
      let configOptions = session.configOptions || this.sessionConfigs.get(sessionId)?.configOptions || [];
      let activeModel = null;
      let modelSwitchNote = null;

      // 1. Model switching
      const modelOpt =
        findConfigOption(configOptions, { category: "model", idPattern: /^model$/i }) || null;
      const requestedModel = args.model !== undefined && args.model !== null ? args.model : this.defaultModel;
      if (modelOpt) {
        activeModel = modelOpt.currentValue || null;
        const resolved = resolveAcpModelOption(modelOpt, requestedModel);
        if (resolved.note) modelSwitchNote = resolved.note;
        if (resolved.needsSwitch && resolved.value) {
          const out = await this.applyConfigOption(
            sessionId,
            modelOpt.id || "model",
            resolved.value,
            remainingMs,
            signal,
            "model"
          );
          if (out && typeof out === "object" && out.warning) {
            modelSwitchNote = modelSwitchNote ? `${modelSwitchNote} ${out.warning}` : out.warning;
          } else {
            activeModel = out || resolved.value;
          }
          configOptions =
            this.sessionConfigs.get(sessionId)?.configOptions ||
            session.configOptions ||
            configOptions;
        }
      }

      // 2. Thinking / reasoning effort switching
      const requestedEffort =
        args.reasoningEffort || args.effort || args.thinkingEffort || this.defaultEffort;
      const thinkingResolved = resolveAcpThinkingOption(configOptions, requestedEffort);
      if (thinkingResolved.configId && thinkingResolved.value && thinkingResolved.needsSwitch) {
        const out = await this.applyConfigOption(
          sessionId,
          thinkingResolved.configId,
          thinkingResolved.value,
          remainingMs,
          signal,
          "thinking"
        );
        if (out && typeof out === "object" && out.warning && thinkingResolved.note) {
          modelSwitchNote = modelSwitchNote ? `${modelSwitchNote} ${out.warning}` : out.warning;
        }
        configOptions =
          this.sessionConfigs.get(sessionId)?.configOptions ||
          session.configOptions ||
          configOptions;
      } else if (thinkingResolved.note && requestedEffort && !thinkingResolved.matched) {
        this.log(`[${this.workerId}] ${thinkingResolved.note}`);
      }

      // 3. Permission mode switching. For read_only or explicit allowedPaths/
      // forbiddenPaths scope enforcement, prefer interactive default/ask so
      // session/request_permission callbacks stay active; only unrestricted
      // allow_all may switch into unattended yolo/auto/bypass modes.
      configOptions =
        this.sessionConfigs.get(sessionId)?.configOptions ||
        session.configOptions ||
        configOptions;
      const restrictiveTurn = hasRestrictiveScope(args, effectiveScope, permissionPolicy);
      const modePolicy = restrictiveTurn ? "read_only" : permissionPolicy;
      const updateCachedMode = (targetModeId) => {
        const snapshot = this.sessionConfigs.get(sessionId);
        if (!snapshot) return;
        if (!snapshot.modes) snapshot.modes = { availableModes: [], currentModeId: targetModeId };
        snapshot.modes.currentModeId = targetModeId;
        if (Array.isArray(snapshot.configOptions)) {
          snapshot.configOptions = snapshot.configOptions.map((opt) =>
            opt && (opt.category === "mode" || opt.id === "mode")
              ? { ...opt, currentValue: targetModeId }
              : opt
          );
          session.configOptions = snapshot.configOptions;
          configOptions = snapshot.configOptions;
        }
      };
      const currentModeValue = () => {
        const latestOpts =
          this.sessionConfigs.get(sessionId)?.configOptions || configOptions;
        const freshOpt = findModeOption(latestOpts);
        return (
          freshOpt?.currentValue ??
          this.sessionConfigs.get(sessionId)?.modes?.currentModeId ??
          session.modes?.currentModeId ??
          null
        );
      };

      const failClosedError = (detail) => {
        const err = new Error(
          `${this.label} refusing to run ${restrictiveTurn && permissionPolicy === "allow_all" ? "scope-restricted" : "read_only"} turn in unattended ACP mode${detail ? `: ${detail}` : ""}`
        );
        err.code = "ACP_PERMISSION_MODE_UNSAFE";
        err.sessionId = sessionId;
        return err;
      };

      const modeOpt = findModeOption(configOptions);
      const modeResolved = resolveAcpModeOption(modeOpt || configOptions, modePolicy);
      if (modeResolved.configId && modeResolved.value && modeResolved.needsSwitch) {
        const out = await this.applyConfigOption(
          sessionId,
          modeResolved.configId,
          modeResolved.value,
          remainingMs,
          signal,
          "mode"
        );
        configOptions =
          this.sessionConfigs.get(sessionId)?.configOptions ||
          session.configOptions ||
          configOptions;
        if (out && typeof out === "object" && out.warning) {
          this.log(`[${this.workerId}] ${out.warning}`);
          if (modePolicy === "read_only") {
            throw failClosedError(out.warning);
          }
        } else {
          updateCachedMode(out || modeResolved.value);
          if (
            modePolicy === "read_only" &&
            String(currentModeValue() || "").toLowerCase() !==
              String(modeResolved.value).toLowerCase()
          ) {
            throw failClosedError(
              `requested interactive mode '${modeResolved.value}' but session remained in '${currentModeValue()}'`
            );
          }
        }
      } else if (!modeOpt && (session.modes || this.sessionConfigs.get(sessionId)?.modes) && Array.isArray((this.sessionConfigs.get(sessionId)?.modes || session.modes).availableModes)) {
        // Legacy ACP `session/set_mode` fallback when modes are not in configOptions.
        const modesState = this.sessionConfigs.get(sessionId)?.modes || session.modes;
        const avail = modesState.availableModes.map((m) => ({ value: m.id, name: m.name || m.id }));
        const synthetic = { id: "mode", category: "mode", currentValue: currentModeValue(), options: avail };
        const legacyMode = resolveAcpModeOption(synthetic, modePolicy);
        if (legacyMode.value && legacyMode.needsSwitch) {
          try {
            await this.request(
              "session/set_mode",
              { sessionId, modeId: legacyMode.value },
              remainingMs(15_000),
              signal
            );
            updateCachedMode(legacyMode.value);
          } catch (err) {
            if (err?.name === "AbortError" || err?.timedOut) throw err;
            if (modePolicy === "read_only") {
              throw failClosedError(err?.message || String(err));
            }
          }
        }
      }

      // Final fail-closed guard: never start a restrictive turn while the session
      // is still known to be in an unattended mode that skips permission prompts.
      if (modePolicy === "read_only" && isUnattendedModeValue(currentModeValue())) {
        throw failClosedError(`current mode is '${currentModeValue()}'`);
      }

      const turn = {
        sessionId,
        cwd,
        activeModel,
        permissionPolicy,
        scopeConfig: effectiveScope,
        queueWaitMs: Number.isFinite(queueWaitMs) ? queueWaitMs : null,
        textChunks: [],
        textChars: 0,
        thinkingChars: 0,
        toolCalls: new Map(),
        permissionDenials: [],
        usage: null,
        onProgress,
        lastEmit: 0,
        aborted: false,
      };
      this.activeTurn = turn;
      const startedAt = Date.now();
      this.emitActiveProgress("running", true);

      let cancelAttempted = false;
      const attemptCancel = () => {
        if (cancelAttempted) return true;
        cancelAttempted = true;
        try {
          this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          return true;
        } catch {
          return false;
        }
      };
      const onAbortCancel = () => {
        if (this.activeTurn) this.activeTurn.aborted = true;
        attemptCancel();
      };
      if (signal) signal.addEventListener("abort", onAbortCancel, { once: true });

      let markPromptSettled;
      const promptSettled = new Promise((resolve) => {
        markPromptSettled = resolve;
      });

      try {
        const promptRes = await this.request(
          "session/prompt",
          {
            sessionId,
            prompt: [{ type: "text", text: prompt }],
          },
          remainingMs(timeoutMs),
          signal,
          {
            keepPendingOnDetach: true,
            onSettled: () => {
              if (turn) turn.aborted = true;
              markPromptSettled();
            },
            onTimeout: () => {
              if (this.activeTurn) this.activeTurn.aborted = true;
            },
          }
        );

        if (promptRes?.stopReason === "cancelled" || promptRes?.stopReason === "prompt_stopped") {
          const stopErr = createAbortError(`${this.label} prompt was stopped by the backend (${promptRes.stopReason})`);
          stopErr.sessionId = sessionId;
          stopErr.workerId = this.workerId;
          stopErr.stopReason = promptRes.stopReason;
          stopErr.backendCancelled = true;
          throw stopErr;
        }

        let usage = turn.usage || normalizeAcpUsage(promptRes?.usage) || null;
        if (!hasUsableTokens(usage) && typeof this.postTurnUsageReader === "function") {
          try {
            const extra = await this.postTurnUsageReader({ sessionId, cwd, startedAt });
            if (extra && typeof extra === "object") {
              usage = normalizeAcpUsage(extra) || extra;
            }
          } catch (err) {
            this.log(`[${this.workerId}] postTurnUsageReader warning: ${err?.message || err}`);
          }
        }

        return {
          backend: `acp:${this.agentId}`,
          agentId: this.agentId,
          workerId: this.workerId,
          sessionId,
          createdNew,
          activeModel: activeModel || turn.activeModel || null,
          selectedModel: typeof requestedModel === "string" && requestedModel ? requestedModel : null,
          modelSwitchNote,
          cwd,
          permissionPolicy,
          stopReason: promptRes?.stopReason || null,
          response: this.truncate(turn.textChunks.join("")),
          toolCalls: Array.from(turn.toolCalls.values()),
          permissionDenials: turn.permissionDenials,
          thinkingChars: turn.thinkingChars,
          usage,
          queueWaitMs: Number.isFinite(queueWaitMs) ? queueWaitMs : 0,
          stderr: this.stderrTail.join("").slice(-4000),
        };
      } catch (err) {
        const cancelled = err?.name === "AbortError";
        const timedOut = err?.timedOut === true || /timed\s*out/i.test(String(err?.message || ""));
        const backendCancelled = err?.backendCancelled === true;

        if ((cancelled || timedOut) && sessionId && !backendCancelled) {
          if (this.activeTurn) this.activeTurn.aborted = true;
          const cancelOk = attemptCancel();
          let settledCleanly = false;
          if (cancelOk) {
            let graceTimer = null;
            const graceElapsed = new Promise((resolve) => {
              graceTimer = setTimeout(() => resolve(false), this.cancelGraceMs);
            });
            settledCleanly = await Promise.race([promptSettled.then(() => true), graceElapsed]);
            if (graceTimer) clearTimeout(graceTimer);
          }
          if (!settledCleanly) {
            this.log(
              `[${this.workerId}] session/prompt did not settle after ${cancelled ? "cancellation" : "timeout"} within ${this.cancelGraceMs}ms; disposing tainted worker`
            );
            this.tainted = true;
            this.sessionConfigs.delete(sessionId);
            this.dispose();
            if (onSessionInvalidated) onSessionInvalidated(sessionId);
            if (this.onExit) this.onExit(this.workerId);
          }
        }

        const outErr = timedOut && !cancelled
          ? Object.assign(new Error(`${err.message}${isAsync ? "" : " (use async: true for long-running tasks)"}`), { timedOut: true })
          : err;
        if (outErr && typeof outErr === "object") {
          if (sessionId && !outErr.sessionId) outErr.sessionId = sessionId;
          if (!outErr.workerId) outErr.workerId = this.workerId;
          if (outErr.responseChars === undefined && this.activeTurn) {
            outErr.partialResponse = this.truncate(this.activeTurn.textChunks.join(""));
          }
        }
        throw outErr;
      } finally {
        if (signal) signal.removeEventListener("abort", onAbortCancel);
        if (this.activeTurn === turn) this.activeTurn = null;
      }
    });
  }

  async closeSession(sessionId) {
    if (!sessionId || typeof sessionId !== "string") {
      throw new Error("`sessionId` (string) is required.");
    }
    this.sessionConfigs.delete(sessionId);
    if (!this.isRunning()) {
      return { closed: false, sessionId, reason: `${this.label} ACP is not currently running.` };
    }
    try {
      await this.request("session/close", { sessionId }, 10_000);
      return { closed: true, sessionId, workerId: this.workerId };
    } catch (err) {
      if (err?.code === -32601 || /method not found|-32601/i.test(String(err?.message || ""))) {
        return { closed: false, sessionId, reason: `${this.label} does not support session/close.` };
      }
      throw err;
    }
  }

  dispose() {
    const proc = this.proc;
    const rl = this.rl;
    if (this.proc && proc) this.proc = null;
    this.rl = null;
    this.initPromise = null;
    this.activeTurn = null;
    this.sessionConfigs.clear();

    const disposeErr = new Error(`${this.label} ACP worker '${this.workerId}' disposed`);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(disposeErr);
    }
    this.pending.clear();

    if (rl) {
      try {
        rl.removeAllListeners();
        rl.on("error", () => {});
        rl.close();
      } catch {}
    }
    if (proc) {
      try {
        proc.on("error", () => {});
      } catch {}
      this.terminateChild(proc, { graceMs: this.killGraceMs ?? 500 });
    }
  }
}

export class GenericAcpPool extends WorkerPool {
  constructor({
    agentId = "agent",
    label = null,
    command,
    args = ["acp"],
    env = process.env,
    maxConcurrency = 3,
    idleTimeoutMs = 600_000,
    defaultSyncTimeoutMs = 150_000,
    defaultModel = null,
    defaultEffort = "high",
    resolveCwd = (c) => path.resolve(c),
    resolveTimeoutMs = (a, isAsync) => a?.timeoutMs || (isAsync ? 1_800_000 : 150_000),
    truncate = (s, n = 120_000) => String(s || "").slice(0, n),
    postTurnUsageReader = null,
    log = () => {},
    cancelGraceMs = 800,
    killGraceMs = 1500,
  } = {}) {
    if (!command || typeof command !== "string") {
      throw new Error(`GenericAcpPool '${agentId}' requires a non-empty 'command'.`);
    }
    const cleanPrefix = String(agentId).replace(/[^a-zA-Z0-9_-]/g, "-") || "agent";
    const resolvedLabel = label || agentId;
    const cfg = {
      agentId,
      label: resolvedLabel,
      command,
      args: Array.isArray(args) ? args : ["acp"],
      env,
      defaultSyncTimeoutMs,
      defaultModel,
      defaultEffort,
      resolveCwd,
      resolveTimeoutMs,
      truncate,
      postTurnUsageReader,
      log,
      cancelGraceMs,
      killGraceMs,
    };

    super({
      workerPrefix: cleanPrefix,
      label: `${resolvedLabel} ACP`,
      sessionOwnerLabel: resolvedLabel,
      maxConcurrency,
      idleTimeoutMs,
      log,
      createClient: ({ workerId, onExit }) =>
        new GenericAcpClient({
          ...cfg,
          workerId,
          onExit,
        }),
    });
    this.cfg = cfg;
    this.agentId = agentId;
    this.command = command;
    this.args = cfg.args;
    this.defaultModel = defaultModel;
    this.defaultEffort = defaultEffort;
  }

  updateConfig(patch = {}) {
    const structuralChanged =
      (patch.command && patch.command !== this.command) ||
      (patch.args && JSON.stringify(patch.args) !== JSON.stringify(this.args));
    if (structuralChanged) return false;

    const mutable = [
      "label",
      "defaultModel",
      "defaultEffort",
      "defaultSyncTimeoutMs",
      "env",
      "postTurnUsageReader",
    ];
    for (const key of mutable) {
      if (patch[key] !== undefined) this.cfg[key] = patch[key];
    }
    if (patch.defaultModel !== undefined) this.defaultModel = patch.defaultModel;
    if (patch.defaultEffort !== undefined) this.defaultEffort = patch.defaultEffort;
    if (patch.maxConcurrency !== undefined) {
      const nextCap = Math.max(1, Number(patch.maxConcurrency) || 1);
      this.maxConcurrency = nextCap;
      this.retireExcessIdleSlots();
    }

    for (const slot of this.slots.values()) {
      const c = slot.client;
      for (const key of mutable) {
        if (this.cfg[key] !== undefined) c[key] = this.cfg[key];
      }
    }
    return true;
  }

  pickIdleSlot() {
    let busyCount = 0;
    for (const slot of this.slots.values()) {
      if (slot.busy) busyCount += 1;
    }
    if (busyCount >= this.maxConcurrency) return null;
    return super.pickIdleSlot();
  }

  /**
   * Retire unbound idle slots above the current maxConcurrency cap so a reduced
   * cap takes effect immediately and queued/idle capacity never exceeds it.
   */
  retireExcessIdleSlots() {
    const keep = new Set();
    const sorted = Array.from(this.slots.values()).sort((a, b) => {
      if (a.busy !== b.busy) return a.busy ? -1 : 1;
      return (b.lastUsedAt || 0) - (a.lastUsedAt || 0);
    });
    for (const slot of sorted) {
      if (keep.size < this.maxConcurrency || slot.busy) {
        keep.add(slot.id);
      }
    }
    for (const [id, slot] of Array.from(this.slots.entries())) {
      if (keep.has(id) || slot.busy) continue;
      slot.client.dispose();
      this.handleWorkerExit(id);
      this.slots.delete(id);
    }
  }

  getStats() {
    return {
      ...this.getPoolStats(),
      agentId: this.agentId,
      command: this.command,
      args: this.args,
      model: this.defaultModel || null,
      defaultEffort: this.defaultEffort || null,
    };
  }

  closeAll() {
    this.dispose();
  }
}

function normalizeAgentEntries(effectiveAcpAgents) {
  if (!effectiveAcpAgents) return [];
  const entries = effectiveAcpAgents instanceof Map
    ? Array.from(effectiveAcpAgents.entries())
    : typeof effectiveAcpAgents === "object"
      ? Object.entries(effectiveAcpAgents)
      : [];
  const out = [];
  for (const [key, raw] of entries) {
    if (!raw || typeof raw !== "object") continue;
    const id = String(raw.id || raw.agentId || key || "").trim();
    if (!id) continue;
    const entry = { ...raw, id };
    if (Array.isArray(raw[RUNTIME_ACP_ARGS])) entry[RUNTIME_ACP_ARGS] = raw[RUNTIME_ACP_ARGS];
    out.push([id, entry]);
  }
  return out;
}

export class AcpPoolRegistry {
  constructor(defaults = {}) {
    this.defaults = { ...defaults };
    this.pools = new Map(); // agentId -> GenericAcpPool
    this.agentConfigs = new Map(); // agentId -> normalized config
    this.log = typeof defaults.log === "function" ? defaults.log : () => {};
  }

  syncAgents(effectiveAcpAgents) {
    const seen = new Set();
    for (const [id, cfg] of normalizeAgentEntries(effectiveAcpAgents)) {
      seen.add(id);
      const enabled = cfg.enabled !== false && cfg.disabled !== true;
      if (!enabled) {
        this.agentConfigs.set(id, { ...cfg, enabled: false });
        const existing = this.pools.get(id);
        if (existing) {
          existing.dispose();
          this.pools.delete(id);
        }
        continue;
      }

      const command = cfg.command || cfg.bin || "";
      if (!command) {
        this.agentConfigs.set(id, { ...cfg, enabled: false });
        const existing = this.pools.get(id);
        if (existing) {
          existing.dispose();
          this.pools.delete(id);
        }
        continue;
      }

      const prevCfg = this.agentConfigs.get(id);
      const prevPool = this.pools.get(id);
      this.agentConfigs.set(id, { ...cfg, enabled: true });

      const effectiveArgs = cfg[RUNTIME_ACP_ARGS] || cfg.args;
      if (prevPool) {
        const commandChanged = prevPool.command !== command;
        const argsChanged =
          effectiveArgs !== undefined &&
          JSON.stringify(prevPool.args) !== JSON.stringify(effectiveArgs);
        if (commandChanged || argsChanged || !prevCfg || prevCfg.command !== command) {
          prevPool.dispose();
          this.pools.delete(id);
        } else {
          prevPool.updateConfig({
            label: cfg.label,
            defaultModel: cfg.model ?? cfg.defaultModel ?? null,
            defaultEffort: cfg.defaultEffort ?? cfg.effort ?? "high",
            maxConcurrency: cfg.maxConcurrency ?? this.defaults.maxConcurrency ?? 3,
            env: cfg.env,
            postTurnUsageReader: cfg.postTurnUsageReader ?? undefined,
          });
        }
      }
    }

    // Remove agents that disappeared from the effective map entirely.
    for (const id of Array.from(this.agentConfigs.keys())) {
      if (!seen.has(id)) {
        this.agentConfigs.delete(id);
        const existing = this.pools.get(id);
        if (existing) {
          existing.dispose();
          this.pools.delete(id);
        }
      }
    }
    return this.listAgents();
  }

  getPool(agentId) {
    const id = String(agentId || "");
    const existing = this.pools.get(id);
    if (existing) return existing;

    const cfg = this.agentConfigs.get(id);
    const availableIds = Array.from(this.agentConfigs.entries())
      .filter(([, c]) => c.enabled !== false && c.command)
      .map(([aid]) => aid);

    if (!cfg || cfg.enabled === false || !cfg.command) {
      const availableText = availableIds.length > 0 ? availableIds.join(", ") : "(none configured)";
      throw new Error(
        `Unknown or disabled ACP agent '${id}'. Available ACP agents: ${availableText}`
      );
    }

    const pool = new GenericAcpPool({
      agentId: id,
      label: cfg.label || id,
      command: cfg.command || cfg.bin,
      args: Array.isArray(cfg[RUNTIME_ACP_ARGS]) ? cfg[RUNTIME_ACP_ARGS] : Array.isArray(cfg.args) ? cfg.args : ["acp"],
      env: cfg.env || this.defaults.env || process.env,
      maxConcurrency: cfg.maxConcurrency ?? this.defaults.maxConcurrency ?? 3,
      defaultSyncTimeoutMs: cfg.defaultSyncTimeoutMs ?? this.defaults.defaultSyncTimeoutMs ?? 150_000,
      defaultModel: cfg.model ?? cfg.defaultModel ?? null,
      defaultEffort: cfg.defaultEffort ?? this.defaults.defaultEffort ?? "high",
      resolveCwd: cfg.resolveCwd || this.defaults.resolveCwd || ((c) => path.resolve(c || process.cwd())),
      resolveTimeoutMs:
        cfg.resolveTimeoutMs ||
        this.defaults.resolveTimeoutMs ||
        ((a, isAsync) => a?.timeoutMs || (isAsync ? 1_800_000 : 150_000)),
      truncate: cfg.truncate || this.defaults.truncate || ((s, n = 120_000) => String(s || "").slice(0, n)),
      postTurnUsageReader: cfg.postTurnUsageReader ?? this.defaults.postTurnUsageReader ?? null,
      log: cfg.log || this.log,
      cancelGraceMs: cfg.cancelGraceMs ?? this.defaults.cancelGraceMs,
      killGraceMs: cfg.killGraceMs ?? this.defaults.killGraceMs,
    });
    this.pools.set(id, pool);
    return pool;
  }

  listAgents() {
    const out = [];
    for (const [id, cfg] of this.agentConfigs.entries()) {
      const enabled = cfg.enabled !== false && Boolean(cfg.command);
      const pool = this.pools.get(id) || null;
      const rawMaxConcurrency = cfg.maxConcurrency ?? this.defaults.maxConcurrency ?? 3;
      const maxConcurrency = Math.max(1, Number(rawMaxConcurrency) || 3);
      const rawStats = pool ? pool.getStats() : null;
      let stats = rawStats;
      if (rawStats && typeof rawStats === "object") {
        const { args: _omitArgs, ...rest } = rawStats;
        stats = rest;
      }
      out.push({
        id,
        label: cfg.label || id,
        command: cfg.command || null,
        enabled,
        available: enabled,
        family: cfg.family || null,
        model: cfg.model ?? cfg.defaultModel ?? null,
        defaultEffort: cfg.defaultEffort ?? this.defaults.defaultEffort ?? "high",
        maxConcurrency: pool ? pool.maxConcurrency : maxConcurrency,
        stats,
      });
    }
    return out;
  }

  async closeSession(agentId, sessionId) {
    const pool = this.pools.get(String(agentId || ""));
    if (!pool) {
      return {
        closed: false,
        sessionId,
        reason: `No active ACP pool for agent '${agentId}'.`,
      };
    }
    return pool.closeSession(sessionId);
  }

  disposeAll() {
    for (const pool of this.pools.values()) {
      try {
        pool.dispose();
      } catch {}
    }
    this.pools.clear();
  }
}
