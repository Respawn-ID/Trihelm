/**
 * Claude Code CLI (`claude -p --output-format stream-json`) pooled runner.
 * Zero external dependencies; enforces FIFO concurrency and streams NDJSON.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { normalizeConcurrency } from "./worker-pool.mjs";

const KILL_AFTER_MS = 2_000;
const toCount = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0; };
const str = (v) => (typeof v === "string" ? v.trim() : "");
const abortError = (msg = "Claude Code turn aborted") =>
  Object.assign(new Error(msg), { name: "AbortError" });
const disposedError = () =>
  Object.assign(new Error("Claude Code pool has been disposed"), { code: "CC_POOL_DISPOSED" });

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
  return {
    inputTokens: toCount(usage.input_tokens ?? usage.inputTokens ?? event.input_tokens),
    cachedInputTokens: toCount(
      usage.cache_read_input_tokens ?? usage.cached_input_tokens ??
        usage.cachedInputTokens ?? usage.cache_creation_input_tokens
    ),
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
    spawnImpl = spawn, probeTimeoutMs = 15_000,
  } = {}) {
    this.claudeBin = claudeBin || "claude";
    this.maxConcurrency = normalizeConcurrency(maxConcurrency, { defaultValue: 3 });
    this.env = env;
    this.spawnImpl = typeof spawnImpl === "function" ? spawnImpl : spawn;
    this.probeTimeoutMs = Number(probeTimeoutMs) > 0 ? Number(probeTimeoutMs) : 15_000;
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
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, KILL_AFTER_MS);
    if (typeof timer.unref === "function") timer.unref();
    return timer;
  }
  async probeVersion({ timeoutMs = this.probeTimeoutMs } = {}) {
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.probeTimeoutMs;
    const run = await new Promise((resolve) => {
      let stdout = "", stderr = "", done = false, timer = null, child;
      const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
      try { child = this._spawn(["--version"], { stdio: ["ignore", "pipe", "pipe"] }); }
      catch (err) { return finish({ code: null, stdout, stderr, error: err?.message || String(err) }); }
      if (!child || typeof child.on !== "function") return finish({ code: null, stdout, stderr, error: "Failed to spawn claude binary." });
      child.stdout?.on?.("data", (c) => (stdout += c.toString()));
      child.stderr?.on?.("data", (c) => (stderr += c.toString()));
      child.on("error", (err) => finish({ code: null, stdout, stderr, error: err?.message || String(err) }));
      child.on("close", (code) => finish({ code, stdout, stderr, error: null }));
      timer = setTimeout(() => {
        this._killChild(child);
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
  _acquireSlot(signal) {
    if (this.disposed) return Promise.reject(disposedError());
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.busyWorkers < this.maxConcurrency) {
      this.busyWorkers += 1;
      return Promise.resolve({ queueWaitMs: 0 });
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, queuedAt: Date.now(), settled: false };
      if (signal && typeof signal.addEventListener === "function") {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(abortError());
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener?.("abort", waiter.onAbort);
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
    let tempDir = null;
    if (opts.effectivePolicy === "allow_all") {
      args.push("--permission-mode", "bypassPermissions");
      const denyRules = buildForbiddenDenyRules(opts.forbiddenPaths);
      if (denyRules.length > 0) {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "trihelm-cc-"));
        const settingsFile = path.join(tempDir, "settings.json");
        try {
          fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { deny: denyRules } }), "utf8");
        } catch (err) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ } throw err; }
        args.push("--settings", settingsFile);
      }
    } else {
      args.push("--tools", "Read,Grep,Glob", "--permission-mode", "bypassPermissions");
    }
    if (opts.isolateMcp === true) args.push("--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}');
    if (opts.outputSchema && typeof opts.outputSchema === "object") args.push("--json-schema", JSON.stringify(opts.outputSchema));
    return { args, tempDir };
  }
  _consume(turn, event) {
    if (!event || typeof event !== "object") return;
    if (typeof event.session_id === "string" && event.session_id) turn.sessionId = event.session_id;
    if (typeof event.model === "string" && event.model) turn.model = event.model;
    if (event.type === "system" && event.subtype === "init") return turn.emit("starting");
    if (event.type === "result") {
      turn.result = event;
      if (typeof event.result === "string" && event.result.length > 0) turn.response = event.result;
      return turn.emit("running");
    }
    if (event.type !== "assistant" && event.type !== "user") return;
    const message = event.message && typeof event.message === "object" ? event.message : {};
    if (typeof message.model === "string" && message.model) turn.model = message.model;
    let touched = false;
    for (const block of Array.isArray(message.content) ? message.content : []) {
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
      }
    }
    if (touched) turn.emit("running");
  }
  async runTurn({
    prompt, cwd = process.cwd(), sessionId = null, model = null,
    reasoningEffort = null, permissionPolicy = "read_only", outputSchema = null,
    forbiddenPaths = [], isolateMcp = false, timeoutMs = 150_000,
    signal = null, onProgress = null,
  }) {
    const slot = await this._acquireSlot(signal);
    const queueWaitMs = slot.queueWaitMs;
    const requestedSessionId = sessionId || null;
    const workerId = `cc-worker-${this.nextWorkerNum++}`;
    const effectivePolicy = permissionPolicy === "allow_all" ? "allow_all" : "read_only";
    let tempDir = null, child = null;
    try {
      if (this.disposed) throw disposedError();
      if (signal?.aborted) throw abortError();
      const built = this._buildArgs({ prompt, sessionId: requestedSessionId, model, reasoningEffort, effectivePolicy, forbiddenPaths, isolateMcp, outputSchema });
      tempDir = built.tempDir;
      return await new Promise((resolve, reject) => {
        const state = { settled: false, buffer: "", stderr: "", timedOut: false, aborted: false, exit: null, exitFallback: null, killTimer: null, timeoutTimer: null, abortListener: null };
        const toolCalls = [];
        const turn = {
          sessionId: requestedSessionId, model: model || null, response: "",
          result: null, toolCalls, toolById: new Map(), latestTool: null, thoughtChars: 0,
          emit: (stage) => {
            if (typeof onProgress !== "function") return;
            try {
              const pending = onProgress({
                stage, workerId, sessionId: turn.sessionId, activeModel: turn.model,
                responseChars: turn.response.length, thoughtChars: turn.thoughtChars,
                toolCallCount: toolCalls.length, latestTool: turn.latestTool ? turn.latestTool.name : null, queueWaitMs,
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
          if (signal && state.abortListener && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", state.abortListener);
          }
          if (child) this.activeChildren.delete(child);
          fn();
        };
        const fail = (err, extra = {}) => { Object.assign(err, { stderr: state.stderr.trim() }, extra); settle(() => reject(err)); };
        const finishTurn = () => {
          if (state.buffer.trim()) {
            const parsed = parseClaudeStreamLine(state.buffer);
            if (parsed) this._consume(turn, parsed);
            state.buffer = "";
          }
          const trimmedStderr = state.stderr.trim();
          const code = state.exit?.code;
          const exitSignal = state.exit?.signal;
          if (state.timedOut || state.aborted) {
            const err = state.timedOut
              ? Object.assign(new Error(`Claude Code turn timed out after ${timeoutMs}ms`), { code: "CC_TIMEOUT" })
              : abortError();
            return fail(err);
          }
          if (turn.result?.is_error === true) {
            const detail = str(turn.result.result) || str(turn.result.error) || trimmedStderr || "unknown error";
            return fail(new Error(`Claude Code reported an error: ${detail}`), { result: detail, exitCode: code ?? null });
          }
          if (code !== 0) {
            const detail = trimmedStderr || str(turn.result?.result) || str(turn.result?.error) || "";
            return fail(
              new Error(`Claude Code exited with code ${code}${exitSignal ? ` (signal ${exitSignal})` : ""}${detail ? `: ${detail}` : ""}`),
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
          }));
        };

        try { child = this._spawn(built.args, { cwd, stdio: ["ignore", "pipe", "pipe"] }); }
        catch (err) { return settle(() => reject(err)); }
        if (!child || typeof child.on !== "function") return settle(() => reject(new Error("Failed to spawn claude binary.")));
        this.activeChildren.add(child);
        child.stdout?.on?.("data", (chunk) => {
          if (state.settled) return;
          state.buffer += chunk.toString();
          let idx;
          while ((idx = state.buffer.indexOf("\n")) !== -1) {
            const line = state.buffer.slice(0, idx);
            state.buffer = state.buffer.slice(idx + 1);
            const parsed = parseClaudeStreamLine(line);
            if (parsed) this._consume(turn, parsed);
          }
        });
        child.stderr?.on?.("data", (chunk) => { if (!state.settled) state.stderr += chunk.toString(); });
        child.on("error", (err) => settle(() => reject(err)));
        child.on("close", (code, exitSignal) => { if (state.settled) return; state.exit = { code, signal: exitSignal }; finishTurn(); });
        child.on("exit", (code, exitSignal) => {
          if (state.settled || state.exit) return;
          state.exit = { code, signal: exitSignal };
          // Some test doubles emit only "exit"; give "close" a moment to flush stdio.
          state.exitFallback = setTimeout(() => finishTurn(), 50);
        });
        const triggerAbort = (flagSetter) => {
          if (state.settled) return;
          flagSetter();
          clearTimeout(state.killTimer);
          state.killTimer = this._killChild(child);
          const err = state.timedOut
            ? Object.assign(new Error(`Claude Code turn timed out after ${timeoutMs}ms`), { code: "CC_TIMEOUT", stderr: state.stderr.trim() })
            : Object.assign(abortError(), { stderr: state.stderr.trim() });
          settle(() => reject(err));
        };
        if (signal && typeof signal.addEventListener === "function") {
          state.abortListener = () => triggerAbort(() => (state.aborted = true));
          if (signal.aborted) state.abortListener();
          else signal.addEventListener("abort", state.abortListener, { once: true });
        }
        const limit = Number(timeoutMs);
        if (Number.isFinite(limit) && limit > 0) state.timeoutTimer = setTimeout(() => triggerAbort(() => (state.timedOut = true)), limit);
      });
    } finally {
      if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ } }
      if (child) this.activeChildren.delete(child);
      this._releaseSlot();
    }
  }
  async closeSession(sessionId) {
    if (!sessionId) return { closed: false, sessionId: sessionId ?? null };
    return { closed: this.sessions.delete(sessionId), sessionId };
  }
  dispose() {
    this.disposed = true;
    for (const child of Array.from(this.activeChildren)) this._killChild(child);
    this.activeChildren.clear();
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.cleanup?.();
      waiter.reject(disposedError());
    }
    this.sessions.clear();
  }
}
