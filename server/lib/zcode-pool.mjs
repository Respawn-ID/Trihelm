import { spawn } from "node:child_process";
import readline from "node:readline";

import { resolveZcodeBuiltinConfig, resolveZcodeSpawnSpec } from "./paths.mjs";
import { resolveScopeConfig } from "./scope.mjs";
import { createAbortError, WorkerPool } from "./worker-pool.mjs";
import {
  assertWorkspaceMatches,
  canonicalWorkspacePath,
  evaluateZcodePermission,
  extractMessageArray,
  extractSnapshotMode,
  isInvalidSessionError,
  messageIdOf,
  normalizeCompletionReason,
  normalizeUsage,
  pickTextPart,
  resolveZcodeModelOption,
  toAssistantError,
  ZCODE_MUTATING_DENYLIST,
  ZCODE_READ_ONLY_ALLOWLIST,
  ZCODE_STOP_GRACE_MS,
} from "./zcode-protocol.mjs";

// Backward compatibility: callers historically imported every pure ZCode
// protocol helper from zcode-pool.mjs.
export * from "./zcode-protocol.mjs";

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
    killGraceMs = 1500,
  }) {
    const parsedKillGrace = Number(killGraceMs);
    this.killGraceMs =
      Number.isFinite(parsedKillGrace) && parsedKillGrace >= 0
        ? parsedKillGrace
        : 1500;
    this.zcodeBin = zcodeBin;
    this.env = env || process.env;
    // Resolve explicit overrides and ambient env through the same bundle
    // compatibility helper used by install.mjs and index.mjs. A config that
    // belongs to a different macOS ZCode.app bundle is never accepted.
    this.zcodeBuiltinConfig = resolveZcodeBuiltinConfig(zcodeBin, {
      env: this.env,
      explicitConfig: zcodeBuiltinConfig,
    });
    this.defaultSyncTimeoutMs = defaultSyncTimeoutMs;
    this.resolveCwd = resolveCwd;
    this.resolveTimeoutMs = resolveTimeoutMs;
    this.truncate = truncate;
    this.log = log;
    this.workerId = workerId;
    this.onExit = onExit;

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
    } else {
      // Never leak an incompatible ambient ZCode.app config inherited by the
      // MCP server into a child process running an unrelated binary.
      delete env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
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
    // `prompt_stopped` must settle the completion too: an external/server-side
    // stop otherwise hangs until timeout and is miscounted as a routing
    // failure. Locally-requested session/stop cancellation still rejects via
    // the AbortSignal first, so this path only fires when we did not cancel.
    if (
      reason !== "prompt_completed" &&
      reason !== "prompt_failed" &&
      reason !== "prompt_stopped"
    ) {
      return;
    }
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
        // Only a numeric counter is ever reported (parity with DSH); retaining
        // the raw reasoning strings would pin megabytes of text for no consumer.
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
    const decision = evaluateZcodePermission(params, this.activeTurn);
    if (decision.deniedAction && this.activeTurn) {
      this.activeTurn.deniedActions.push(decision.deniedAction);
      this.emitActiveProgress(true);
    }
    if (decision.allow) return { allow: true };
    return { allow: false, reason: decision.reason };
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
      ...(Number.isFinite(turn.queueWaitMs) ? { queueWaitMs: turn.queueWaitMs } : {}),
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
      deadlineAt = null,
      queueWaitMs = null,
    } = {}
  ) {
    const timeoutMs = this.resolveTimeoutMs(args, isAsync);
    // The admission deadline (queue + setup + execution) is authoritative when
    // the caller supplied one; otherwise the budget starts here as before.
    const localDeadline = Date.now() + timeoutMs;
    const deadline = Number.isFinite(deadlineAt) ? deadlineAt : localDeadline;
    const remainingMs = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        // Never dispatch a new RPC with an already-expired deadline. Clamping
        // to 1ms would allow session/send (and other mutations) to run after
        // the caller's timeout has elapsed.
        const err = new Error(`zcode app-server prompt timed out after ${timeoutMs}ms`);
        err.code = "ZCODE_DEADLINE_EXPIRED";
        err.timedOut = true;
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
          queueWaitMs: Number.isFinite(queueWaitMs) ? queueWaitMs : null,
          textChunks: [],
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

        if (completionState.reason === "prompt_stopped") {
          // The backend stopped the turn on its own. Surface it as a typed
          // cancellation (not a clean routing success) while keeping the
          // resumable session binding on the error.
          const stopErr = createAbortError(
            "ZCode turn was stopped by the backend (prompt_stopped)"
          );
          stopErr.sessionId = sessionId;
          stopErr.workerId = this.workerId;
          stopErr.stopReason = "prompt_stopped";
          stopErr.backendCancelled = true;
          throw stopErr;
        }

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
        const timedOut = err?.timedOut === true || /timed\s*out/i.test(String(err?.message || ""));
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
        // Late asynchronous spawn errors (ENOENT/EACCES) can fire after
        // dispose removed the generation-aware handler. Keep a no-op sink
        // attached so they can never become an uncaught 'error' event.
        proc.on("error", () => {});
        proc.stderr?.removeAllListeners("data");
        proc.stdout?.removeAllListeners("data");
      } catch {}
      if (!proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }

      // Defensively close every pipe. The stream-level "error" sinks attached
      // in `ensureStarted` (plus the no-op below) stay in place, so the EPIPE
      // storm caused by tearing down the pipes can never become uncaught.
      const closePipe = (stream) => {
        if (!stream) return;
        try {
          stream.on("error", () => {});
        } catch {}
        try {
          stream.end();
        } catch {}
        try {
          stream.destroy();
        } catch {}
      };
      closePipe(proc.stdin);
      closePipe(proc.stdout);
      closePipe(proc.stderr);

      // SIGTERM is a request, not a guarantee: a child that traps or ignores
      // it must still die. Escalate to SIGKILL after the grace window, and
      // disarm the timer the moment the child exits.
      if (proc.exitCode === null && proc.signalCode === null) {
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {}
          }
        }, this.killGraceMs);
        if (typeof killTimer.unref === "function") killTimer.unref();
        const disarm = () => clearTimeout(killTimer);
        proc.once("exit", disarm);
        proc.once("close", disarm);
      }
    }
  }
}

export class ZcodeAppServerPool extends WorkerPool {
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
    killGraceMs = 1500,
  }) {
    super({
      workerPrefix: "zcode",
      label: "ZCode app-server",
      sessionOwnerLabel: "ZCode",
      maxConcurrency,
      idleTimeoutMs,
      boundSessionIdleTimeoutMs,
      log,
      createClient: ({ workerId, onExit }) =>
        new ZcodeAppServerClient({
          zcodeBin,
          zcodeBuiltinConfig,
          defaultSyncTimeoutMs,
          resolveCwd,
          resolveTimeoutMs,
          truncate,
          log,
          workerId,
          onExit,
          env,
          killGraceMs,
        }),
    });

    this.zcodeBin = zcodeBin;
    this.zcodeBuiltinConfig = zcodeBuiltinConfig;
    this.defaultSyncTimeoutMs = defaultSyncTimeoutMs;
    this.resolveCwd = resolveCwd;
    this.resolveTimeoutMs = resolveTimeoutMs;
    this.truncate = truncate;
    this.env = env;
    this.killGraceMs = killGraceMs;
  }
}
