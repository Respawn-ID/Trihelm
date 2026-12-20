/**
 * Claude Code CLI (`claude -p --output-format stream-json`) pooled runner.
 * Zero external dependencies; enforces FIFO concurrency and streams NDJSON.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { readHookBlocks } from "./cc-hook.mjs";
import { normalizeConcurrency } from "./worker-pool.mjs";

const toCount = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0; };
const str = (v) => (typeof v === "string" ? v.trim() : "");
const CC_HOOK_SCRIPT = fileURLToPath(new URL("./cc-hook.mjs", import.meta.url));
const PRE_TOOL_USE_MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash|Read|Grep|Glob";
const CLAUDE_BUDGET_MESSAGE_RE =
  /error_max_budget_usd|max[_\s-]*budget[_\s-]*usd|(?:max(?:imum)?[_\s-]+)?budget[_\s-]*(?:limit[_\s-]*|cap[_\s-]*)?(?:exceeded|reached)|(?:exceeded|reached)[_\s-]+(?:the[_\s-]+)?(?:max(?:imum)?[_\s-]+)?(?:usd[_\s-]+)?budget/i;
// Account-wide quota / billing / rate-limit / auth messages take strict
// precedence over generic free-text budget matching, even when a per-run
// `maxBudgetUsd` cap is configured on the turn.
const CLAUDE_ACCOUNT_QUOTA_RE =
  /account|monthly|organization|\borg\b|billing|subscription|\bplan\b|insufficient[_\s-]*quota|\bquota\b|rate[_\s-]*limit|too\s+many\s+requests|\b429\b|\b401\b|\b403\b|unauthorized|invalid[_\s-]*api[_\s-]*key|authentication|not\s+logged\s+in|login\s+required|credits?\b|spending\s+limit|usage[_\s-]*limit|\bhard\s+limit\b|overloaded|额度|配额|余额不足/i;
const CLAUDE_LOCAL_BUDGET_HINT_RE =
  /--max-budget-usd|max[_\s-]*budget[_\s-]*usd|maxBudgetUsd|per-run\s+(?:usd\s+)?(?:budget\s+)?cap/i;
const isClaudeAccountQuotaMessage = (detail) =>
  CLAUDE_ACCOUNT_QUOTA_RE.test(typeof detail === "string" ? detail : "");
const isClaudeLocalBudgetCap = ({ budgetCap, usageCostUsd, detail }) => {
  if (budgetCap === null || budgetCap === undefined) return false;
  if (isClaudeAccountQuotaMessage(detail)) return false;
  if (Number.isFinite(usageCostUsd) && usageCostUsd >= budgetCap) return true;
  const text = typeof detail === "string" ? detail : "";
  return CLAUDE_BUDGET_MESSAGE_RE.test(text) || CLAUDE_LOCAL_BUDGET_HINT_RE.test(text);
};

const normalizePathList = (value) => {
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter(Boolean);
  }
  return typeof value === "string" && value.trim() ? [value.trim()] : [];
};
const normalizePositiveNumber = (value) => {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const normalizePositiveInteger = (value) => {
  const n = normalizePositiveNumber(value);
  return n === null ? null : Math.trunc(n);
};
const quoteShellArg = (value) => {
  const text = String(value);
  if (process.platform === "win32") return `"${text.replace(/"/g, '\\"')}"`;
  return `"${text.replace(/(["\\$`])/g, "\\$1")}"`;
};
const collectResultDetail = (resultEvent, stderrText) => {
  const parts = [];
  const pushPart = (value) => {
    const text = str(value);
    if (text && !parts.includes(text)) parts.push(text);
  };
  if (Array.isArray(resultEvent?.errors)) {
    for (const entry of resultEvent.errors) {
      if (typeof entry === "string") pushPart(entry);
    }
  }
  pushPart(resultEvent?.result);
  pushPart(resultEvent?.error);
  pushPart(resultEvent?.subtype);
  pushPart(stderrText);
  return parts.join(" | ");
};
// Only the CLI's explicit structured budget-cap subtype counts as a local
// max-budget stop without a configured cap; free-text budget messages alone
// must not be misclassified (they can be account-level quota errors).
const isClaudeBudgetResult = (resultEvent) => {
  if (!resultEvent || typeof resultEvent !== "object") return false;
  return str(resultEvent.subtype).toLowerCase() === "error_max_budget_usd";
};
const abortError = (msg = "Claude Code turn aborted") =>
  Object.assign(new Error(msg), { name: "AbortError" });
const disposedError = () =>
  Object.assign(new Error("Claude Code pool has been disposed"), { code: "CC_POOL_DISPOSED" });
const timeoutError = (msg = "Claude Code turn timed out") =>
  Object.assign(new Error(msg), { code: "CC_TIMEOUT" });
const decodeChunk = (decoder, chunk) =>
  typeof chunk === "string" ? chunk : decoder.write(chunk);
const SENSITIVE_READ_DENY_RULES = [
  "Read(.env)",
  "Read(.env.*)",
  "Read(**/.env)",
  "Read(**/.env.*)",
];

export function buildForbiddenDenyRules(forbiddenPaths = []) {
  const list = Array.isArray(forbiddenPaths) ? forbiddenPaths : [forbiddenPaths];
  const seen = new Set();
  const rules = [];
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const p = raw.trim().replace(/\\/g, "/");
    if (!p || seen.has(p)) continue;
    seen.add(p);
    rules.push(`Edit(${p})`, `Write(${p})`);
  }
  return rules;
}

export function parseClaudeStreamLine(line) {
  if (typeof line !== "string" || !line.trim()) return null;
  try {
    const parsed = JSON.parse(line.trim());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractClaudeUsage(resultEvent) {
  const event = resultEvent && typeof resultEvent === "object" ? resultEvent : {};
  const usage = event.usage && typeof event.usage === "object" ? event.usage : {};
  const outDetails =
    usage.output_tokens_details && typeof usage.output_tokens_details === "object"
      ? usage.output_tokens_details
      : {};
  const modelUsageValues =
    event.modelUsage && typeof event.modelUsage === "object"
      ? Object.values(event.modelUsage).filter((m) => m && typeof m === "object")
      : [];
  const modelThinking = modelUsageValues.reduce((sum, m) => sum + toCount(m.thinkingTokens), 0);
  const cost = event.total_cost_usd ?? event.cost_usd ?? event.costUsd;
  const uncachedInput = toCount(usage.input_tokens ?? usage.inputTokens ?? event.input_tokens);
  const cacheRead = toCount(
    usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? usage.cachedInputTokens
  );
  const cacheCreation = toCount(
    usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens
  );
  return {
    inputTokens: uncachedInput + cacheRead + cacheCreation,
    uncachedInputTokens: uncachedInput,
    cachedInputTokens: cacheRead,
    cacheCreationInputTokens: cacheCreation,
    outputTokens: toCount(usage.output_tokens ?? usage.outputTokens ?? event.output_tokens),
    thinkingTokens: toCount(
      outDetails.thinking_tokens ??
        outDetails.thinkingTokens ??
        usage.thinking_tokens ??
        usage.thinkingTokens ??
        event.thinking_tokens ??
        modelThinking
    ),
    costUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
  };
}

export class ClaudeCodePool {
  constructor({
    claudeBin = "claude", maxConcurrency = 3, env = process.env,
    spawnImpl = spawn, probeTimeoutMs = 15_000, killGraceMs = 2_000,
  } = {}) {
    this.claudeBin = claudeBin || "claude";
    this.maxConcurrency = normalizeConcurrency(maxConcurrency, { defaultValue: 3 });
    this.env = env;
    this.spawnImpl = typeof spawnImpl === "function" ? spawnImpl : spawn;
    this.probeTimeoutMs = Number(probeTimeoutMs) > 0 ? Number(probeTimeoutMs) : 15_000;
    this.killGraceMs =
      Number.isFinite(Number(killGraceMs)) && Number(killGraceMs) >= 0
        ? Number(killGraceMs)
        : 2_000;
    this.busyWorkers = 0; this.waiters = []; this.sessions = new Map();
    this.activeChildren = new Set(); this.nextWorkerNum = 1; this.disposed = false;
  }
  getPoolStats() {
    return {
      maxConcurrency: this.maxConcurrency, activeWorkers: this.busyWorkers,
      runningWorkers: this.busyWorkers, busyWorkers: this.busyWorkers,
      queuedWaiters: this.waiters.length, boundSessions: this.sessions.size,
    };
  }
  _spawn(args, options) {
    return this.spawnImpl(this.claudeBin, args, { env: this.env, shell: false, windowsHide: true, ...options });
  }
  _killChild(child) {
    if (!child || typeof child.kill !== "function") return null;
    try { child.kill("SIGTERM"); } catch { /* gone */ }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, this.killGraceMs);
    if (typeof timer.unref === "function") timer.unref();
    return timer;
  }
  async probeVersion({ timeoutMs = this.probeTimeoutMs } = {}) {
    if (this.disposed) {
      return { ok: false, version: null, error: "Claude Code pool has been disposed" };
    }
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.probeTimeoutMs;
    const run = await new Promise((resolve) => {
      let stdout = "", stderr = "", done = false, timer = null, killTimer = null, child;
      const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
      try { child = this._spawn(["--version"], { stdio: ["ignore", "pipe", "pipe"] }); }
      catch (err) { return finish({ code: null, stdout, stderr, error: err?.message || String(err) }); }
      if (!child || typeof child.on !== "function") return finish({ code: null, stdout, stderr, error: "Failed to spawn claude binary." });
      this.activeChildren.add(child);
      const cleanup = () => {
        this.activeChildren.delete(child);
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      };
      child.stdout?.on?.("data", (c) => (stdout += c.toString()));
      child.stderr?.on?.("data", (c) => (stderr += c.toString()));
      child.on("error", (err) => {
        cleanup();
        finish({ code: null, stdout, stderr, error: err?.message || String(err) });
      });
      child.on("close", (code) => {
        cleanup();
        finish({ code, stdout, stderr, error: null });
      });
      timer = setTimeout(() => {
        killTimer = this._killChild(child);
        finish({ code: null, stdout, stderr, error: `timed out after ${limit}ms` });
      }, limit);
    });
    const version = run.stdout.trim().split(/\r?\n/)[0]?.trim() || "";
    if (run.error) return { ok: false, version: version || null, error: run.error };
    if (run.code === 0 && version) return { ok: true, version, error: null };
    const detail = run.stderr.trim() || version;
    return {
      ok: false, version: version || null,
      error: run.code === 0
        ? "claude --version returned no output"
        : `claude --version exited with code ${run.code}${detail ? `: ${detail}` : ""}`,
    };
  }
  _acquireSlot(signal, deadlineAt = null) {
    if (this.disposed) return Promise.reject(disposedError());
    if (signal?.aborted) return Promise.reject(abortError());
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      return Promise.reject(timeoutError("Claude Code turn timed out while waiting for a worker slot"));
    }
    if (this.busyWorkers < this.maxConcurrency) {
      this.busyWorkers += 1;
      return Promise.resolve({ queueWaitMs: 0 });
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve, reject, signal, queuedAt: Date.now(), settled: false,
        deadlineAt: Number.isFinite(deadlineAt) ? deadlineAt : null,
        deadlineTimer: null,
      };
      const detach = () => {
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", waiter.onAbort);
        }
        if (waiter.deadlineTimer) {
          clearTimeout(waiter.deadlineTimer);
          waiter.deadlineTimer = null;
        }
      };
      waiter.cleanup = detach;
      waiter.onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        detach();
        reject(abortError());
      };
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      if (waiter.deadlineAt !== null) {
        const waitMs = Math.max(1, waiter.deadlineAt - Date.now());
        waiter.deadlineTimer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          detach();
          reject(timeoutError("Claude Code turn timed out while queued"));
        }, waitMs);
        if (typeof waiter.deadlineTimer.unref === "function") waiter.deadlineTimer.unref();
      }
      this.waiters.push(waiter);
    });
  }
  _releaseSlot() {
    if (this.busyWorkers > 0) this.busyWorkers -= 1;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.cleanup?.();
      if (this.disposed) { waiter.reject(disposedError()); continue; }
      if (waiter.signal?.aborted) { waiter.reject(abortError()); continue; }
      if (Number.isFinite(waiter.deadlineAt) && Date.now() >= waiter.deadlineAt) {
        waiter.reject(timeoutError("Claude Code turn timed out while queued"));
        continue;
      }
      this.busyWorkers += 1;
      waiter.resolve({ queueWaitMs: Math.max(0, Date.now() - waiter.queuedAt) });
      return;
    }
  }
  _buildArgs(opts) {
    const args = ["-p", String(opts.prompt), "--output-format", "stream-json", "--verbose"];
    if (opts.sessionId) args.push("--resume", String(opts.sessionId));
    if (opts.model) args.push("--model", String(opts.model));
    if (opts.reasoningEffort) args.push("--effort", String(opts.reasoningEffort));
    const maxBudgetUsd = normalizePositiveNumber(opts.maxBudgetUsd);
    if (maxBudgetUsd !== null) args.push("--max-budget-usd", String(maxBudgetUsd));

    const allowedPaths = normalizePathList(opts.allowedPaths);
    const forbiddenPaths = normalizePathList(opts.forbiddenPaths);
    const allowSensitiveFiles = opts.allowSensitiveFiles === true;
    const denyRules = buildForbiddenDenyRules(opts.forbiddenPaths);
    const isAllowAll = opts.effectivePolicy === "allow_all";
    let tempDir = null;
    let auditLogPath = null;

    if (isAllowAll) {
      args.push("--permission-mode", "bypassPermissions");
      if (!allowSensitiveFiles) {
        for (const rule of SENSITIVE_READ_DENY_RULES) {
          if (!denyRules.includes(rule)) denyRules.push(rule);
        }
      }
    } else {
      args.push("--tools", "Read,Grep,Glob", "--permission-mode", "bypassPermissions");
    }

    const wantsScopeHook =
      isAllowAll &&
      opts.enableScopeHook !== false &&
      (allowedPaths.length > 0 || forbiddenPaths.length > 0 || !allowSensitiveFiles);
    const needsSettings = !isAllowAll || denyRules.length > 0 || wantsScopeHook;

    if (needsSettings) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trihelm-cc-"));
      try {
        const settings = {};
        if (isAllowAll) {
          if (denyRules.length > 0) settings.permissions = { deny: denyRules };
          if (wantsScopeHook) {
            auditLogPath = path.join(dir, "hook-audit.ndjson");
            const policyPath = path.join(dir, "policy.json");
            fs.writeFileSync(
              policyPath,
              JSON.stringify(
                {
                  cwd:
                    typeof opts.cwd === "string" && opts.cwd.trim()
                      ? opts.cwd
                      : process.cwd(),
                  allowedPaths,
                  forbiddenPaths,
                  allowSensitiveFiles,
                  auditLogPath,
                },
                null,
                2
              ),
              "utf8"
            );
            settings.hooks = {
              PreToolUse: [
                {
                  matcher: PRE_TOOL_USE_MATCHER,
                  hooks: [
                    {
                      type: "command",
                      command: [
                        quoteShellArg(process.execPath),
                        quoteShellArg(CC_HOOK_SCRIPT),
                        quoteShellArg(policyPath),
                      ].join(" "),
                    },
                  ],
                },
              ],
            };
          }
        } else {
          settings.disableAllHooks = true;
          if (denyRules.length > 0) settings.permissions = { deny: denyRules };
        }
        const settingsFile = path.join(dir, "settings.json");
        fs.writeFileSync(settingsFile, JSON.stringify(settings), "utf8");
        tempDir = dir;
        args.push("--settings", settingsFile);
      } catch (err) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        throw err;
      }
    }

    const shouldIsolateMcp =
      opts.isolateMcp === true ||
      (opts.effectivePolicy !== "allow_all" && opts.isolateMcp !== false);
    if (shouldIsolateMcp) args.push("--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}');
    if (opts.outputSchema && typeof opts.outputSchema === "object") args.push("--json-schema", JSON.stringify(opts.outputSchema));
    return { args, tempDir, auditLogPath };
  }
  _consume(turn, event) {
    if (!event || typeof event !== "object") return;
    if (typeof event.session_id === "string" && event.session_id) turn.sessionId = event.session_id;
    if (typeof event.model === "string" && event.model) turn.model = event.model;
    if (event.type === "system" && event.subtype === "init") return turn.emit("starting");
    if (event.type === "result") {
      turn.result = event;
      if (typeof event.result === "string" && event.result.length > 0) turn.response = event.result;
      if (turn.maxBudgetUsd !== null) {
        const usage = extractClaudeUsage(event);
        if (usage.costUsd !== null && usage.costUsd >= turn.maxBudgetUsd) {
          turn.signalCap?.("max_budget_usd_exceeded");
        }
      }
      return turn.emit("running");
    }
    if (event.type !== "assistant" && event.type !== "user") return;
    const message = event.message && typeof event.message === "object" ? event.message : {};
    if (typeof message.model === "string" && message.model) turn.model = message.model;
    const content = Array.isArray(message.content) ? message.content : [];
    if (event.type === "assistant") {
      const messageId =
        typeof message.id === "string" && message.id
          ? message.id
          : typeof event.message_id === "string" && event.message_id
            ? event.message_id
            : null;
      const hasToolUse = content.some(
        (block) => block && typeof block === "object" && block.type === "tool_use"
      );
      let countsAsTurn = false;
      if (messageId) {
        if (!turn.seenAssistantMessageIds.has(messageId)) {
          turn.seenAssistantMessageIds.add(messageId);
          countsAsTurn = true;
        }
      } else if (hasToolUse) {
        countsAsTurn = true;
      }
      if (countsAsTurn) {
        turn.assistantTurns += 1;
        if (turn.maxTurns !== null && turn.assistantTurns > turn.maxTurns) {
          turn.signalCap?.("max_turns_exceeded");
        }
      }
    }
    let touched = false;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") { if (event.type === "assistant") turn.response += block.text; touched = true; }
      else if (block.type === "thinking") { turn.thoughtChars += String(block.thinking || block.text || "").length; touched = true; }
      else if (block.type === "tool_use") {
        const entry = { id: block.id || null, name: block.name || "tool", title: block.name || "tool", input: block.input ?? null, status: "running" };
        turn.toolCalls.push(entry);
        if (entry.id) turn.toolById.set(entry.id, entry);
        turn.latestTool = entry;
        touched = true;
      } else if (block.type === "tool_result") {
        const entry = block.tool_use_id ? turn.toolById.get(block.tool_use_id) : null;
        if (entry) { entry.status = block.is_error ? "error" : "completed"; touched = true; }
        if (block.is_error === true) {
          turn.consecutiveToolErrors += 1;
          if (
            turn.maxConsecutiveToolErrors !== null &&
            turn.consecutiveToolErrors >= turn.maxConsecutiveToolErrors
          ) {
            turn.signalCap?.("consecutive_tool_errors");
          }
        } else {
          turn.consecutiveToolErrors = 0;
        }
      }
    }
    if (touched) turn.emit("running");
  }
  async runTurn({
    prompt, cwd = process.cwd(), sessionId = null, model = null,
    reasoningEffort = null, permissionPolicy = "read_only", outputSchema = null,
    allowedPaths = [], forbiddenPaths = [], isolateMcp = null, allowSensitiveFiles = false,
    maxBudgetUsd = null, maxTurns = null, maxConsecutiveToolErrors = null,
    enableScopeHook = true,
    timeoutMs = 150_000, deadlineAt = null, signal = null,
    onProgress = null, onBeforeExecute = null,
  }) {
    const limit = Number(timeoutMs);
    const hasLimit = Number.isFinite(limit) && limit > 0;
    const effectiveDeadlineAt = Number.isFinite(deadlineAt)
      ? deadlineAt
      : hasLimit
        ? Date.now() + limit
        : null;
    const slot = await this._acquireSlot(signal, effectiveDeadlineAt);
    const queueWaitMs = slot.queueWaitMs;
    const requestedSessionId = sessionId || null;
    const workerId = `cc-worker-${this.nextWorkerNum++}`;
    const effectivePolicy = permissionPolicy === "allow_all" ? "allow_all" : "read_only";
    const budgetCap = normalizePositiveNumber(maxBudgetUsd);
    const maxTurnsCap = normalizePositiveInteger(maxTurns);
    const maxToolErrorCap = normalizePositiveInteger(maxConsecutiveToolErrors);
    let tempDir = null, auditLogPath = null, child = null, deferCleanupToClose = false;
    let childCleanedUp = false;
    let slotReleased = false;
    let clearCloseGrace = null;
    // Single idempotent cleanup routine: deletes activeChildren tracking,
    // removes the temp dir, and releases the worker slot exactly once.
    const finalizeChildCleanup = ({ destroyStreams = false } = {}) => {
      if (childCleanedUp) return;
      childCleanedUp = true;
      if (typeof clearCloseGrace === "function") {
        try { clearCloseGrace(); } catch { /* ignore */ }
        clearCloseGrace = null;
      }
      if (destroyStreams && child) {
        try { child.stdout?.destroy?.(); } catch { /* ignore */ }
        try { child.stderr?.destroy?.(); } catch { /* ignore */ }
      }
      if (child) this.activeChildren.delete(child);
      if (tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
        tempDir = null;
      }
      if (!slotReleased) {
        slotReleased = true;
        this._releaseSlot();
      }
    };
    try {
      if (this.disposed) throw Object.assign(disposedError(), { preSpawn: true });
      if (signal?.aborted) throw Object.assign(abortError(), { preSpawn: true });
      if (effectiveDeadlineAt !== null && effectiveDeadlineAt - Date.now() <= 0) {
        throw Object.assign(timeoutError(`Claude Code turn timed out after ${timeoutMs}ms`), { preSpawn: true });
      }
      const built = this._buildArgs({
        prompt, cwd, sessionId: requestedSessionId, model, reasoningEffort, effectivePolicy,
        allowedPaths, forbiddenPaths, isolateMcp, allowSensitiveFiles, outputSchema,
        maxBudgetUsd: budgetCap, enableScopeHook,
      });
      tempDir = built.tempDir;
      auditLogPath = built.auditLogPath || null;
      if (typeof onBeforeExecute === "function") {
        await onBeforeExecute();
        if (this.disposed) throw Object.assign(disposedError(), { preSpawn: true });
        if (signal?.aborted) throw Object.assign(abortError(), { preSpawn: true });
        if (effectiveDeadlineAt !== null && effectiveDeadlineAt - Date.now() <= 0) {
          throw Object.assign(timeoutError(`Claude Code turn timed out after ${timeoutMs}ms`), { preSpawn: true });
        }
      }
      const remainingMs = effectiveDeadlineAt !== null
        ? effectiveDeadlineAt - Date.now()
        : limit;
      if (effectiveDeadlineAt !== null && remainingMs <= 0) {
        throw Object.assign(timeoutError(`Claude Code turn timed out after ${timeoutMs}ms`), { preSpawn: true });
      }
      return await new Promise((resolve, reject) => {
        const state = {
          settled: false, buffer: "", stderr: "", timedOut: false, aborted: false,
          terminating: false, flushed: false, exit: null, exitFallback: null,
          capReason: null,
          killTimer: null, safetyTimer: null, timeoutTimer: null, abortListener: null,
        };
        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");
        const toolCalls = [];
        const turn = {
          sessionId: requestedSessionId, model: model || null, response: "",
          result: null, toolCalls, toolById: new Map(), latestTool: null, thoughtChars: 0,
          assistantTurns: 0, seenAssistantMessageIds: new Set(),
          consecutiveToolErrors: 0,
          maxTurns: maxTurnsCap, maxBudgetUsd: budgetCap,
          maxConsecutiveToolErrors: maxToolErrorCap,
          signalCap: null,
          emit: (stage) => {
            if (typeof onProgress !== "function") return;
            try {
              const pending = onProgress({
                stage, workerId, sessionId: turn.sessionId, activeModel: turn.model,
                responseChars: turn.response.length, thoughtChars: turn.thoughtChars,
                toolCallCount: toolCalls.length, latestTool: turn.latestTool ? turn.latestTool.name : null,
                assistantTurns: turn.assistantTurns,
                hookBlocksCount: readHookBlocks(auditLogPath).length,
                queueWaitMs,
              });
              if (pending && typeof pending.catch === "function") pending.catch(() => {});
            } catch { /* progress must never break a turn */ }
          },
        };
        const settle = (fn) => {
          if (state.settled) return;
          state.settled = true;
          clearTimeout(state.timeoutTimer);
          clearTimeout(state.exitFallback);
          clearTimeout(state.killTimer);
          clearTimeout(state.safetyTimer);
          if (signal && state.abortListener && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", state.abortListener);
          }
          fn();
        };
        const fail = (err, extra = {}) => {
          if (err && typeof err === "object" && err.hookBlocks === undefined) {
            try { err.hookBlocks = readHookBlocks(auditLogPath); } catch { /* ignore */ }
          }
          Object.assign(err, { stderr: state.stderr.trim() }, extra);
          settle(() => reject(err));
        };
        const finishTurn = () => {
          if (!state.flushed) {
            state.flushed = true;
            state.buffer += stdoutDecoder.end();
            state.stderr += stderrDecoder.end();
          }
          if (!state.terminating && state.buffer.trim()) {
            const parsed = parseClaudeStreamLine(state.buffer);
            if (parsed) this._consume(turn, parsed);
            state.buffer = "";
          }
          const trimmedStderr = state.stderr.trim();
          const code = state.exit?.code;
          const exitSignal = state.exit?.signal;
          const hasConfiguredBudgetCap = budgetCap !== null;
          const buildCapError = (reason, detail = "") => {
            const usage = extractClaudeUsage(turn.result);
            const capValue =
              reason === "max_turns_exceeded"
                ? maxTurnsCap
                : reason === "max_budget_usd_exceeded"
                  ? budgetCap
                  : maxToolErrorCap;
            const capLabel =
              reason === "max_turns_exceeded"
                ? `maxTurns cap (${maxTurnsCap} turns; observed ${turn.assistantTurns})`
                : reason === "max_budget_usd_exceeded"
                  ? `maxBudgetUsd cap (${budgetCap ?? "unknown"}${usage.costUsd !== null ? `, spent ${usage.costUsd}` : ""})`
                  : `maxConsecutiveToolErrors cap (${maxToolErrorCap} consecutive tool errors)`;
            const message = `Claude Code stopped: ${reason} — ${capLabel}${detail ? `: ${detail}` : ""}`;
            const sessionIdResolved = turn.sessionId || requestedSessionId || null;
            const err = new Error(message);
            err.code = "CC_CAP_EXCEEDED";
            err.sessionId = sessionIdResolved;
            err.workerId = workerId;
            err.hookBlocks = readHookBlocks(auditLogPath);
            err.errorInfo = {
              errorKind: "budget_exceeded",
              reason,
              backend: "cc",
              retryable: false,
              reportBeforeFallback: false,
              sessionId: sessionIdResolved,
              workerId,
              completedTurns: turn.assistantTurns,
              toolCallCount: toolCalls.length,
              costUsd: usage.costUsd,
              cap: capValue,
              message,
              hint: "Task stopped by opt-in cap; partial edits and sessionId are preserved—inspect diff and resume with sessionId and a higher cap if needed.",
            };
            return err;
          };
          if (state.capReason) {
            return fail(buildCapError(state.capReason), {
              result: state.capReason,
              exitCode: code ?? null,
            });
          }
          if (state.timedOut || state.aborted) {
            const err = state.timedOut
              ? timeoutError(`Claude Code turn timed out after ${timeoutMs}ms`)
              : abortError();
            return fail(err);
          }
          if (turn.result && isClaudeBudgetResult(turn.result)) {
            const detail = collectResultDetail(turn.result, trimmedStderr) || "max budget reached";
            return fail(buildCapError("max_budget_usd_exceeded", detail), {
              result: detail,
              exitCode: code ?? null,
            });
          }
          if (turn.result?.is_error === true) {
            const detail = collectResultDetail(turn.result, trimmedStderr) || "unknown error";
            // Free-text budget-looking CLI errors are only local cap stops
            // when an explicit maxBudgetUsd cap was configured on this turn
            // AND the message is not an account-wide quota/billing/rate-limit
            // error (which must classify as quota_exhausted downstream).
            const usageForError = extractClaudeUsage(turn.result);
            if (
              isClaudeLocalBudgetCap({
                budgetCap: hasConfiguredBudgetCap ? budgetCap : null,
                usageCostUsd: usageForError.costUsd,
                detail,
              })
            ) {
              return fail(buildCapError("max_budget_usd_exceeded", detail), {
                result: detail,
                exitCode: code ?? null,
              });
            }
            return fail(new Error(`Claude Code reported an error: ${detail}`), { result: detail, exitCode: code ?? null });
          }
          if (code !== 0) {
            const detail = trimmedStderr || str(turn.result?.result) || str(turn.result?.error) || "";
            const usageForExit = extractClaudeUsage(turn.result);
            if (
              isClaudeBudgetResult(turn.result) ||
              isClaudeLocalBudgetCap({
                budgetCap: hasConfiguredBudgetCap ? budgetCap : null,
                usageCostUsd: usageForExit.costUsd,
                detail,
              })
            ) {
              return fail(buildCapError("max_budget_usd_exceeded", detail), {
                result: detail,
                exitCode: code ?? null,
              });
            }
            return fail(
              new Error(`Claude Code exited with code ${code}${exitSignal ? ` (signal ${exitSignal})` : ""}${detail ? `: ${detail}` : ""}`),
              { exitCode: code ?? null }
            );
          }
          if (turn.result === null) {
            return fail(
              new Error("Claude Code exited cleanly without a terminal result event"),
              { exitCode: code ?? null }
            );
          }
          const structuredOutput =
            turn.result && turn.result.structured_output !== undefined
              ? turn.result.structured_output
              : null;
          const finalResponse =
            turn.response ||
            (structuredOutput !== null && structuredOutput !== undefined
              ? JSON.stringify(structuredOutput)
              : "");
          if (turn.sessionId) this.sessions.set(turn.sessionId, { lastUsedAt: Date.now(), model: turn.model });
          settle(() => resolve({
            backend: "cc-cli", workerId, sessionId: turn.sessionId,
            createdNew: !requestedSessionId, activeModel: turn.model, cwd,
            permissionPolicy: effectivePolicy,
            stopReason: turn.result?.stop_reason ?? turn.result?.subtype ?? null,
            response: finalResponse,
            structuredOutput,
            toolCalls, usage: extractClaudeUsage(turn.result), queueWaitMs, stderr: trimmedStderr,
            assistantTurns: turn.assistantTurns,
            hookBlocks: readHookBlocks(auditLogPath),
          }));
        };

        try { child = this._spawn(built.args, { cwd, stdio: ["ignore", "pipe", "pipe"] }); }
        catch (err) { return settle(() => reject(err)); }
        if (!child || typeof child.on !== "function") return settle(() => reject(new Error("Failed to spawn claude binary.")));
        this.activeChildren.add(child);
        child.stdout?.on?.("data", (chunk) => {
          if (state.settled || state.terminating) return;
          state.buffer += decodeChunk(stdoutDecoder, chunk);
          let idx;
          while ((idx = state.buffer.indexOf("\n")) !== -1) {
            if (state.settled || state.terminating) return;
            const line = state.buffer.slice(0, idx);
            state.buffer = state.buffer.slice(idx + 1);
            const parsed = parseClaudeStreamLine(line);
            if (parsed) this._consume(turn, parsed);
          }
        });
        child.stderr?.on?.("data", (chunk) => {
          if (!state.settled) state.stderr += decodeChunk(stderrDecoder, chunk);
        });
        child.on("error", (err) => {
          if (state.terminating) return;
          settle(() => reject(err));
        });
        let closeGraceTimer = null;
        let childClosed = false;
        clearCloseGrace = () => {
          if (closeGraceTimer) {
            clearTimeout(closeGraceTimer);
            closeGraceTimer = null;
          }
        };
        const startCloseGrace = () => {
          if (closeGraceTimer || childClosed || childCleanedUp) return;
          // If the OS process exited but a grandchild kept stdout/stderr open,
          // "close" may never arrive. Destroy the streams and finalize after a
          // short bounded grace so the slot, tracking, and temp dir never leak.
          closeGraceTimer = setTimeout(() => {
            closeGraceTimer = null;
            if (child) {
              try { child.stdout?.destroy?.(); } catch { /* ignore */ }
              try { child.stderr?.destroy?.(); } catch { /* ignore */ }
            }
            if (!state.settled) {
              if (!state.exit) state.exit = { code: null, signal: null };
              finishTurn();
            }
            finalizeChildCleanup();
          }, 1000);
        };
        child.on("close", (code, exitSignal) => {
          childClosed = true;
          if (closeGraceTimer) {
            clearTimeout(closeGraceTimer);
            closeGraceTimer = null;
          }
          this.activeChildren.delete(child);
          if (deferCleanupToClose) {
            finalizeChildCleanup();
            return;
          }
          if (state.settled) {
            finalizeChildCleanup();
            return;
          }
          state.exit = { code, signal: exitSignal };
          finishTurn();
        });
        child.on("exit", (code, exitSignal) => {
          // Stop tracking the OS process as soon as it exits, even when
          // cleanup is deferred or stdio streams are still held open.
          this.activeChildren.delete(child);
          if (childClosed || childCleanedUp) return;
          if (!state.exit) state.exit = { code, signal: exitSignal };
          if (deferCleanupToClose && !child.stdout && !child.stderr) {
            finalizeChildCleanup();
            return;
          }
          if (state.settled) {
            if (child.stdout || child.stderr) startCloseGrace();
            return;
          }
          // Only fall back to "exit" when the child has no stdio streams;
          // otherwise wait for "close" so stdout/stderr are fully drained,
          // bounded by the close grace so a grandchild cannot wedge cleanup.
          if (!child.stdout && !child.stderr) {
            if (!state.exitFallback) {
              state.exitFallback = setTimeout(() => {
                state.exitFallback = null;
                if (!state.settled) finishTurn();
              }, 50);
            }
            return;
          }
          startCloseGrace();
        });
        const triggerAbort = (flagSetter) => {
          if (state.settled || state.terminating) return;
          flagSetter();
          state.terminating = true;
          clearTimeout(state.timeoutTimer);
          clearTimeout(state.killTimer);
          state.killTimer = this._killChild(child);
          // Wait for the child to actually close before settling the turn and
          // releasing the worker slot; if the child is still stuck past the
          // watchdog fuse, report the error to the caller while keeping the
          // slot, tracking, and temp settings owned until close arrives.
          clearTimeout(state.safetyTimer);
          state.safetyTimer = setTimeout(() => {
            if (state.settled) return;
            deferCleanupToClose = true;
            if (child && typeof child.kill === "function") {
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
            }
            finishTurn();
            // Even if SIGKILL never produces exit/close, bound cleanup time.
            startCloseGrace();
          }, this.killGraceMs + 500);
        };
        turn.signalCap = (reason) => {
          if (!reason || state.capReason || state.settled || state.terminating) return;
          triggerAbort(() => { state.capReason = reason; });
        };
        if (signal && typeof signal.addEventListener === "function") {
          state.abortListener = () => triggerAbort(() => (state.aborted = true));
          if (signal.aborted) state.abortListener();
          else signal.addEventListener("abort", state.abortListener, { once: true });
        }
        if (effectiveDeadlineAt !== null) {
          state.timeoutTimer = setTimeout(
            () => triggerAbort(() => (state.timedOut = true)),
            Math.max(1, remainingMs)
          );
        }
      });
    } finally {
      if (!deferCleanupToClose) finalizeChildCleanup();
    }
  }
  async closeSession(sessionId) {
    if (!sessionId) return { closed: false, sessionId: sessionId ?? null };
    return { closed: this.sessions.delete(sessionId), sessionId };
  }
  dispose() {
    this.disposed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.cleanup?.();
      waiter.reject(disposedError());
    }
    this.sessions.clear();
    const children = Array.from(this.activeChildren);
    if (children.length === 0) return Promise.resolve();
    for (const child of children) {
      try { child.kill("SIGTERM"); } catch { /* gone */ }
    }
    return new Promise((resolve) => {
      let remaining = children.length;
      let finished = false;
      const timers = [];
      const done = () => {
        if (finished) return;
        finished = true;
        for (const timer of timers) clearTimeout(timer);
        this.activeChildren.clear();
        resolve();
      };
      const killTimer = setTimeout(() => {
        for (const child of children) {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
      }, this.killGraceMs);
      const fuseTimer = setTimeout(done, this.killGraceMs + 500);
      timers.push(killTimer, fuseTimer);
      for (const child of children) {
        let settled = false;
        const onGone = () => {
          if (settled) return;
          settled = true;
          this.activeChildren.delete(child);
          remaining -= 1;
          if (remaining <= 0) done();
        };
        if (typeof child.once === "function") {
          child.once("close", onGone);
          child.once("error", onGone);
        } else if (typeof child.on === "function") {
          child.on("close", onGone);
          child.on("error", onGone);
        } else {
          onGone();
        }
      }
    });
  }
}
