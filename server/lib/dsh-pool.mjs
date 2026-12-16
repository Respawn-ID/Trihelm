import { spawn } from "node:child_process";
import readline from "node:readline";
import { extractPathsFromToolCall } from "./scope.mjs";
import { createAbortError, WorkerPool } from "./worker-pool.mjs";

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "other"]);
const READ_ONLY_NAME_PATTERNS = [
  /^read/i,
  /^view/i,
  /^list/i,
  /^ls$/i,
  /^find/i,
  /^glob/i,
  /^grep/i,
  /^search/i,
  /^cat$/i,
  /^git\s+(status|diff|log|show|branch)/i,
];
const WRITE_NAME_PATTERNS = [
  /write/i,
  /edit/i,
  /patch/i,
  /delete/i,
  /remove/i,
  /unlink/i,
  /move/i,
  /rename/i,
  /mkdir/i,
  /exec/i,
  /bash/i,
  /shell/i,
  /terminal/i,
  /run_command/i,
];

const INVALID_SESSION_RE =
  /session\s*(?:id\s*)?(?:not\s*found|unknown|invalid|expired|closed|does\s*not\s*exist)|(?:unknown|invalid|expired|missing|closed)\s+session/i;

export function isReadOnlyToolCall(toolCall) {
  const kind = String(toolCall?.kind || "").toLowerCase();
  const title = String(toolCall?.title || toolCall?.name || "");
  if (kind === "edit" || kind === "delete" || kind === "move" || kind === "execute") {
    return false;
  }
  if (kind === "read" || kind === "search" || kind === "think") {
    return true;
  }
  if (WRITE_NAME_PATTERNS.some((re) => re.test(title))) {
    return false;
  }
  if (READ_ONLY_NAME_PATTERNS.some((re) => re.test(title))) {
    return true;
  }
  return (
    READ_ONLY_TOOL_KINDS.has(kind) &&
    title.length > 0 &&
    !WRITE_NAME_PATTERNS.some((re) => re.test(title))
  );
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

function flattenModelOptions(modelOpt) {
  const flat = [];
  if (!modelOpt || !Array.isArray(modelOpt.options)) return flat;

  const pushOpt = (opt, groupName = null) => {
    if (!opt || typeof opt !== "object") return;
    if (Array.isArray(opt.options)) {
      for (const child of opt.options) {
        pushOpt(child, opt.group || opt.name || groupName);
      }
      return;
    }
    if (typeof opt.value !== "string") return;
    let parsedProvider = null;
    let parsedModel = opt.value;
    try {
      const parsed = JSON.parse(opt.value);
      if (Array.isArray(parsed) && parsed.length >= 2) {
        parsedProvider = String(parsed[0]);
        parsedModel = String(parsed[1]);
      }
    } catch {}
    flat.push({
      value: opt.value,
      name: String(opt.name || ""),
      group: groupName ? String(groupName) : parsedProvider,
      parsedProvider,
      parsedModel,
    });
  };

  for (const item of modelOpt.options) {
    pushOpt(item, null);
  }
  return flat;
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

/**
 * Score-1 fallback fold: strips routing prefix, version numbers, snapshot date
 * suffixes (4-digit like "1214" or 8-digit like "20240108") and trailing or
 * parenthesized "max" tokens, so `deepseek-v4.1-flash-1214(-max)` folds to the
 * same key as `DeepSeek-V4.1-Flash` / `auto/deepseek-v4.1-flash`. Never strips
 * "pro" or "flash" segments, so `deepseek-v4-pro` can never collapse into
 * `deepseek-flash`. Used ONLY in the score-1 fallback tier; exact/folded
 * matches (scores 2-4) keep the raw snapshot tokens so explicit 1214
 * options are still preferred when present on a machine.
 */
function foldModelWithoutVersion(str) {
  return stripRoutingPrefix(str)
    .toLowerCase()
    .replace(/v\d+(?:\.\d+)*/g, "")
    .replace(/\s*\(\s*max\s*\)/g, "")
    .replace(/(?:^|[\s_-])max(?=$|[\s_-])/g, "")
    .replace(/(?:^|[\s_-])\d{4}(?:\d{4})?(?=$|[\s_-])/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

function modelMatchesOption(targetModel, opt) {
  const reqRaw = String(targetModel || "").trim().toLowerCase();
  const reqStripped = stripRoutingPrefix(reqRaw).toLowerCase();
  const reqFold = foldModelToken(targetModel);
  const optModelRaw = String(opt.parsedModel || "").trim().toLowerCase();
  const optModelStripped = stripRoutingPrefix(optModelRaw).toLowerCase();
  const optModelFold = foldModelToken(opt.parsedModel);
  const optNameFold = foldModelToken(opt.name);

  if (reqRaw && (reqRaw === optModelRaw || reqRaw === opt.value.toLowerCase())) return 4;
  if (reqStripped && (reqStripped === optModelStripped || reqStripped === optModelRaw)) return 3;
  if (reqFold && (reqFold === optModelFold || reqFold === optNameFold)) return 3;
  if (reqFold && (optNameFold.includes(reqFold) || optModelFold.includes(reqFold))) return 2;

  const reqNoVer = foldModelWithoutVersion(targetModel);
  const optModelNoVer = foldModelWithoutVersion(opt.parsedModel);
  const optNameNoVer = foldModelWithoutVersion(opt.name);
  if (reqNoVer && reqNoVer.length >= 6 && (reqNoVer === optModelNoVer || reqNoVer === optNameNoVer)) {
    return 1;
  }
  return 0;
}

/**
 * Resolves a requested DSH provider/model against the live `session/new`
 * model configOptions so both official model names (e.g. `deepseek-flash`,
 * `DeepSeek-V4.1-Flash`) and routed names (e.g. `auto/deepseek-v4.1-flash`)
 * work seamlessly across different machines.
 */
export function resolveDshModelOption(modelOpt, { provider, model } = {}) {
  const reqProvider = provider ? String(provider).trim() : "";
  const reqModel = model ? String(model).trim() : "";
  const currentValue = modelOpt?.currentValue || null;

  if (!reqProvider && !reqModel) {
    return { value: currentValue, needsSwitch: false, matched: true, note: null };
  }

  const options = flattenModelOptions(modelOpt);

  // If raw JSON tuple string was passed directly
  if (reqModel.startsWith("[")) {
    const exact = options.find((o) => o.value === reqModel);
    if (exact) {
      return { value: exact.value, needsSwitch: exact.value !== currentValue, matched: true, note: null };
    }
    if (options.length === 0) {
      return { value: reqModel, needsSwitch: reqModel !== currentValue, matched: true, note: null };
    }
    try {
      const parsed = JSON.parse(reqModel);
      if (Array.isArray(parsed) && parsed.length >= 2) {
        return resolveDshModelOption(modelOpt, { provider: parsed[0], model: parsed[1] });
      }
    } catch {}
  }

  // If DSH didn't report an options list (e.g. minimal mock), fall back to legacy tuple formatting
  if (options.length === 0) {
    let fallbackValue;
    if (reqProvider && reqModel) {
      fallbackValue = JSON.stringify([reqProvider, reqModel]);
    } else if (currentValue) {
      let curProvider = reqProvider;
      let curModel = reqModel;
      try {
        const parsed = JSON.parse(currentValue);
        if (Array.isArray(parsed) && parsed.length >= 2) {
          if (!curProvider) curProvider = String(parsed[0]);
          if (!curModel) curModel = String(parsed[1]);
        }
      } catch {}
      fallbackValue = curProvider && curModel ? JSON.stringify([curProvider, curModel]) : reqModel || currentValue;
    } else {
      fallbackValue = reqProvider && reqModel ? JSON.stringify([reqProvider, reqModel]) : reqModel;
    }
    return { value: fallbackValue, needsSwitch: Boolean(fallbackValue && fallbackValue !== currentValue), matched: true, note: null };
  }

  // Score every available option on this machine
  const candidates = options
    .map((opt) => {
      const providerMatch =
        !reqProvider ||
        String(opt.parsedProvider || "").toLowerCase() === reqProvider.toLowerCase() ||
        String(opt.group || "").toLowerCase() === reqProvider.toLowerCase();
      const modelScore = reqModel ? modelMatchesOption(reqModel, opt) : 2;
      const isCurrent = opt.value === currentValue ? 1 : 0;
      return { opt, providerMatch, modelScore, isCurrent };
    })
    .filter((c) => (reqModel ? c.modelScore > 0 : c.providerMatch));

  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      if (a.providerMatch !== b.providerMatch) return a.providerMatch ? -1 : 1;
      if (a.modelScore !== b.modelScore) return b.modelScore - a.modelScore;
      if (a.isCurrent !== b.isCurrent) return b.isCurrent - a.isCurrent;
      return 0;
    });
    const best = candidates[0];
    const adaptedNote =
      !best.providerMatch && reqProvider
        ? `Provider '${reqProvider}' unavailable on this DSH; auto-mapped to ${best.opt.value} (${best.opt.name}).`
        : null;
    return {
      value: best.opt.value,
      needsSwitch: best.opt.value !== currentValue,
      matched: true,
      note: adaptedNote,
    };
  }

  return {
    value: currentValue,
    needsSwitch: false,
    matched: false,
    note: `Requested model '${reqProvider ? `${reqProvider}/` : ""}${reqModel}' was not found in DSH options; kept current default ${currentValue || "model"}.`,
  };
}

export class DshAcpClient {
  constructor({
    dshBin,
    dshArgs = ["--profile", "acp"],
    defaultSyncTimeoutMs = 150_000,
    resolveCwd,
    resolveTimeoutMs,
    truncate,
    log = () => {},
    workerId = "dsh-1",
    onExit = null,
    cancelGraceMs = 800,
    killGraceMs = 1500,
  }) {
    this.dshBin = dshBin;
    this.dshArgs = dshArgs;
    this.defaultSyncTimeoutMs = defaultSyncTimeoutMs;
    this.resolveCwd = resolveCwd;
    this.resolveTimeoutMs = resolveTimeoutMs;
    this.truncate = truncate;
    this.log = log;
    this.workerId = workerId;
    this.onExit = onExit;
    const parsedCancelGrace = Number(cancelGraceMs);
    this.cancelGraceMs =
      Number.isFinite(parsedCancelGrace) && parsedCancelGrace >= 0
        ? parsedCancelGrace
        : 800;
    const parsedKillGrace = Number(killGraceMs);
    this.killGraceMs =
      Number.isFinite(parsedKillGrace) && parsedKillGrace >= 0
        ? parsedKillGrace
        : 1500;

    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.initPromise = null;
    this.agentInfo = null;
    this.stderrTail = [];
    this.activeTurn = null;
    this.sessionModels = new Map();
    this.queue = Promise.resolve();
    this.tainted = false;
  }

  isRunning() {
    return Boolean(this.proc && !this.proc.killed);
  }

  /**
   * Cold start (spawn + `initialize`). Shared between concurrent callers via
   * `initPromise`, but every caller's own `signal` / `timeoutMs` bounds how
   * long IT waits: an aborted or expired caller disposes the still-uninitialized
   * child so the pool slot is released immediately instead of waiting out the
   * full handshake timeout for a wedged backend.
   */
  async ensureStarted({ signal = null, timeoutMs = 30_000 } = {}) {
    if (signal?.aborted) {
      throw createAbortError("Job cancelled");
    }
    if (this.proc && !this.proc.killed && this.initPromise) {
      return this.awaitInit(this.initPromise, { signal, timeoutMs });
    }

    const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
    this.initPromise = (async () => {
      // JS bundles must run through the current Node executable; executing a
      // `.mjs`/`.cjs` file directly relies on slow/ambiguous shebang handling
      // (and fails entirely on hosts without a node on PATH).
      const useNodeBundle = /\.(?:cjs|js|mjs)$/i.test(String(this.dshBin));
      const command = useNodeBundle ? process.execPath : this.dshBin;
      const args = useNodeBundle ? [this.dshBin, ...this.dshArgs] : this.dshArgs;
      const proc = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      this.proc = proc;
      this.stderrTail = [];

      // Keep stream "error" listeners attached for the entire lifetime of the
      // child (including after dispose). A late EPIPE on stdin/stdout must never
      // become an unhandled EventEmitter error that crashes the parent MCP
      // server.
      const streamError = (source) => (err) => {
        this.handleProcessFailure(
          proc,
          new Error(`dsh ACP ${source} stream error: ${err?.message || err}`),
          { source }
        );
      };
      proc.stdin?.on("error", streamError("stdin"));
      proc.stdout?.on("error", streamError("stdout"));
      proc.stderr?.on("error", streamError("stderr"));

      proc.stderr.on("data", (chunk) => {
        if (this.proc !== proc) return;
        const text = chunk.toString();
        this.stderrTail.push(text);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      });

      this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      this.rl.on("line", (line) => this.handleLine(line));
      // Route readline failures through the same generation-aware process
      // failure handler as the raw streams. Without this listener an abruptly
      // closed stdout can surface as an uncaught EventEmitter error.
      this.rl.on("error", (err) => {
        this.handleProcessFailure(
          proc,
          new Error(`dsh ACP readline error: ${err?.message || err}`),
          { source: "readline" }
        );
      });

      proc.on("exit", (code, signal) => {
        if (this.proc !== proc) return;
        this.log(`[${this.workerId}] dsh ACP exited (code=${code}, signal=${signal})`);
        const err = new Error(
          `dsh ACP process exited unexpectedly (code=${code}, signal=${signal}). stderr: ${this.stderrTail
            .join("")
            .slice(-1500)}`
        );
        this.handleProcessFailure(proc, err, { kill: false });
      });

      proc.on("error", (err) => {
        if (this.proc !== proc) return;
        this.log(`[${this.workerId}] dsh ACP spawn error: ${err.message}`);
        this.handleProcessFailure(proc, err);
      });

      try {
        const initRes = await this.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {},
          },
          bounded
        );
        this.agentInfo = initRes?.agentInfo || null;
        return initRes;
      } catch (err) {
        if (this.proc === proc) {
          this.handleProcessFailure(proc, err);
        }
        throw err;
      }
    })();

    return this.awaitInit(this.initPromise, { signal, timeoutMs });
  }

  /**
   * Waits on the shared startup promise under this caller's own abort/deadline
   * budget. On expiry the still-uninitialized child is disposed (which rejects
   * its pending `initialize` request) and the caller rejects at once.
   */
  async awaitInit(initPromise, { signal = null, timeoutMs = 30_000 } = {}) {
    if (signal?.aborted) {
      throw createAbortError("Job cancelled");
    }
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000;
    let timer = null;
    let onAbort = null;
    let settled = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      onAbort = null;
    };
    const giveUp = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      // The child never finished initializing: tear it down so the pending
      // `initialize` request rejects and the pool slot is released now.
      if (this.initPromise === initPromise) {
        const proc = this.proc;
        this.dispose();
        if (proc && this.onExit) this.onExit(this.workerId);
      }
      throw err;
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
            const err = new Error(
              `dsh ACP request 'initialize' timed out after ${waitMs}ms`
            );
            err.timedOut = true;
            reject(err);
          }, waitMs);
        }),
      ]);
    } catch (err) {
      return giveUp(err);
    }
  }

  handleProcessFailure(proc, err, { source = "process", kill = true } = {}) {
    if (this.proc !== proc) return;
    this.log(`[${this.workerId}] dsh ACP ${source} failure: ${err?.message || err}`);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
    const rl = this.rl;
    this.proc = null;
    this.rl = null;
    this.initPromise = null;
    this.activeTurn = null;
    this.sessionModels.clear();
    if (rl) {
      try {
        // Detach line/error listeners and close the reader, but intentionally
        // leave the raw stdin/stdout/stderr "error" listeners attached for the
        // life of the child so a late EPIPE can never escape uncaught.
        rl.removeAllListeners();
        // readline re-emits the underlying stdout error after detaching; keep
        // a no-op sink so that re-emit cannot become an uncaught error.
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
      throw new Error("dsh ACP process is not running.");
    }
    const payload = `${JSON.stringify(obj)}\n`;
    try {
      proc.stdin.write(payload, (err) => {
        if (!err) return;
        if (onWriteError) onWriteError(err);
        this.handleProcessFailure(
          proc,
          new Error(`dsh ACP stdin write failed: ${err.message || err}`),
          { source: "stdin" }
        );
      });
    } catch (err) {
      if (onWriteError) onWriteError(err);
      this.handleProcessFailure(
        proc,
        new Error(`dsh ACP stdin write failed: ${err.message || err}`),
        { source: "stdin" }
      );
      throw err;
    }
  }

  request(method, params, timeoutMs = this.defaultSyncTimeoutMs, signal = null, options = {}) {
    const {
      keepPendingOnDetach = false,
      onSettled = null,
      onTimeout = null,
    } = options;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError("Job cancelled"));
        return;
      }

      const id = this.nextId++;
      let callerSettled = false;
      let rpcSettled = false;

      const markRpcSettled = () => {
        if (rpcSettled) return;
        rpcSettled = true;
        if (onSettled) {
          try {
            onSettled();
          } catch {}
        }
      };

      const settleCaller = (fn, value) => {
        if (callerSettled) return;
        callerSettled = true;
        fn(value);
      };

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        cleanupListeners();
        // A cancelled/timed-out prompt may still receive a late terminal
        // response. Keep its pending entry (when asked) so `onSettled` can
        // fire and the caller knows the subprocess is quiescent.
        if (!keepPendingOnDetach) this.pending.delete(id);
        settleCaller(reject, createAbortError("Job cancelled"));
      };

      const timer = setTimeout(() => {
        cleanupListeners();
        if (!keepPendingOnDetach) this.pending.delete(id);
        // Let the active turn be marked aborted synchronously in the timeout
        // tick, before any cancel RPC or grace period can run.
        if (onTimeout) {
          try {
            onTimeout();
          } catch {}
        }
        settleCaller(
          reject,
          new Error(`dsh ACP request '${method}' timed out after ${timeoutMs}ms`)
        );
      }, timeoutMs);

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (val) => {
          cleanupListeners();
          markRpcSettled();
          settleCaller(resolve, val);
        },
        reject: (err) => {
          cleanupListeners();
          markRpcSettled();
          settleCaller(reject, err);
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
        this.sendRaw({ jsonrpc: "2.0", id, method, params }, onWriteError);
      } catch (err) {
        this.pending.delete(id);
        cleanupListeners();
        markRpcSettled();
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
      this.log(`[${this.workerId}] Ignored non-JSON stdout from dsh ACP: ${trimmed.slice(0, 200)}`);
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(
          new Error(
            `dsh ACP error (${msg.error.code}): ${msg.error.message || JSON.stringify(msg.error)}`
          )
        );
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
      let allow;
      let denyReason;

      if (!turn || turn.aborted) {
        // A cancelled/timed-out turn has no authority left to approve tools.
        // Permission arrives during the cancel grace window often enough that
        // it must be revoked synchronously, even under allow_all.
        allow = false;
        denyReason = "Blocked: turn already cancelled or timed out";
      } else if (
        typeof params.sessionId !== "string" ||
        params.sessionId.trim().length === 0 ||
        typeof turn.sessionId !== "string" ||
        turn.sessionId.trim().length === 0 ||
        params.sessionId !== turn.sessionId
      ) {
        // A permission request is only authoritative for the turn that is
        // actually active on this worker. Bind it to the session like ZCode:
        // a missing/blank sessionId (or one the turn never had) is denied too,
        // never treated as "unscoped". Strict string equality also rejects
        // array/object values such as `["active"]` instead of coercing them.
        allow = false;
        denyReason = "Blocked: permission request sessionId does not match the active DSH turn";
      } else {
        const policy = turn.permissionPolicy || "read_only";
        const readOnly = isReadOnlyToolCall(toolCall);
        allow = policy === "allow_all" ? true : readOnly;
        denyReason = "Blocked by read_only permission policy";

        // Even under allow_all, enforce path-level scope guard when target paths are detectable
        if (allow && turn.scopeConfig) {
          const paths = extractPathsFromToolCall(toolCall, turn.cwd);
          const scopeEnforced = turn.scopeConfig.enforced !== false;
          const explicitScope = turn.scopeConfig.hasExplicitScope === true;
          if (!readOnly) {
            // A recognized mutating tool call that exposes NO determinable
            // target path cannot be proven to stay inside an *explicit* scope.
            // Only explicit allowedPaths/forbiddenPaths make pathless shell
            // commands (e.g. `npm test`) unverifiable; default `allow_all`
            // turns with no explicit scope must keep working.
            if (paths.length === 0 && explicitScope) {
              allow = false;
              denyReason =
                "Blocked by scope policy (no_target_paths: mutating tool exposed no determinable target paths under explicit scope restrictions)";
            }
            if (allow && scopeEnforced) {
              for (const p of paths) {
                const check = turn.scopeConfig.checkPath(p, null);
                if (!check.allowed) {
                  allow = false;
                  denyReason = `Blocked by scope policy (${check.reason}: ${p} vs ${check.matchedRule})`;
                  break;
                }
              }
            }
          } else if (scopeEnforced) {
            // Read-only turns can still read `.env` secrets or out-of-scope
            // files. Apply explicit allowedPaths and sensitive-file
            // forbiddenPaths to reads too (parity with ZCode).
            for (const p of paths) {
              const check = turn.scopeConfig.checkPath(p, null);
              if (!check.allowed) {
                allow = false;
                denyReason = `Blocked by scope policy (${check.reason}: ${p} vs ${check.matchedRule})`;
                break;
              }
            }
          }
        }
      }

      const chosen = choosePermissionOption(options, allow);

      if (!allow && turn) {
        turn.deniedActions.push({
          title: toolCall.title || toolCall.name || "unknown",
          kind: toolCall.kind || "unknown",
          reason: denyReason,
        });
        this.emitActiveProgress(true);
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

  handleSessionUpdate(params) {
    if (!this.activeTurn || !params) return;
    // A timed-out/cancelled turn may still receive late chunks while we wait
    // for its terminal RPC settlement. Never let those pollute a later turn.
    if (this.activeTurn.aborted) return;
    if (params.sessionId && params.sessionId !== this.activeTurn.sessionId) return;

    const update = params.update || params;
    const kind = update.sessionUpdate || update.type;

    if (kind === "agent_message_chunk") {
      const text =
        typeof update.content === "string"
          ? update.content
          : update.content?.type === "text"
            ? update.content.text
            : update.text || "";
      if (text) {
        this.activeTurn.textChunks.push(text);
        this.activeTurn.textChars += text.length;
        this.emitActiveProgress(false);
      }
    } else if (kind === "agent_thought_chunk") {
      const text =
        typeof update.content === "string"
          ? update.content
          : update.content?.type === "text"
            ? update.content.text
            : update.text || "";
      if (text) {
        // Only a numeric counter is ever reported; retaining the raw reasoning
        // strings would pin megabytes of text in memory for no consumer.
        this.activeTurn.thoughtChars += text.length;
        this.emitActiveProgress(false);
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
      this.emitActiveProgress(true);
    }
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
      deadlineAt = null,
      queueWaitMs = null,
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

      // Remaining admission budget: queue wait + session setup + prompt
      // execution together must never exceed the caller's `deadlineAt`. An
      // already-expired deadline fails fast instead of dispatching one last RPC.
      const remainingMs = (fallbackMs) => {
        if (!Number.isFinite(deadlineAt)) return fallbackMs;
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          const err = new Error(
            `dsh ACP request timed out after ${timeoutMs}ms (deadline exhausted before the backend prompt could start)`
          );
          err.timedOut = true;
          throw err;
        }
        return Math.min(fallbackMs, remaining);
      };

      if (onProgress) {
        onProgress({ stage: "starting", workerId: this.workerId, lastActivity: "Connecting to DSH ACP" });
      }

      // Cold start is bounded by the caller's remaining budget (never more
      // than the 30s handshake ceiling) and honours `signal`, so an aborted or
      // expired turn never waits out a wedged `initialize` for a full 30s.
      await this.ensureStarted({
        signal,
        timeoutMs: remainingMs(30_000),
      });

      let sessionId = args.sessionId ? String(args.sessionId) : null;
      let createdNew = false;
      let confirmedSession = Boolean(sessionId && sessionConfirmed);
      let activeModel = sessionId ? this.sessionModels.get(sessionId) || null : null;
      let modelOpt = null;
      if (!sessionId) {
        const created = await this.request("session/new", { cwd, mcpServers: [] }, remainingMs(30_000), signal);
        sessionId = created?.sessionId;
        if (!sessionId) {
          throw new Error(`dsh ACP session/new returned no sessionId: ${JSON.stringify(created)}`);
        }
        modelOpt = Array.isArray(created?.configOptions)
          ? created.configOptions.find((opt) => opt.id === "model") || null
          : null;
        if (modelOpt?.currentValue) {
          activeModel = modelOpt.currentValue;
          this.sessionModels.set(sessionId, activeModel);
        }
        createdNew = true;
        confirmedSession = true;
        if (onSessionBound) {
          onSessionBound(sessionId);
        }
      }

      const requestedModel = args.model || process.env.DSH_DEFAULT_MODEL || "";
      const requestedProvider = args.provider || process.env.DSH_DEFAULT_PROVIDER || "";
      let modelSwitchWarning = null;

      if (requestedModel || requestedProvider) {
        const resolved = resolveDshModelOption(modelOpt || { currentValue: activeModel, options: [] }, {
          provider: requestedProvider,
          model: requestedModel,
        });
        if (resolved.note) {
          modelSwitchWarning = resolved.note;
          this.log(`[${this.workerId}] ${resolved.note}`);
        }
        if (resolved.needsSwitch && resolved.value) {
          try {
            const setRes = await this.request(
              "session/set_config_option",
              {
                sessionId,
                configId: "model",
                value: resolved.value,
              },
              remainingMs(15_000),
              signal
            );
            const updatedModelOpt = Array.isArray(setRes?.configOptions)
              ? setRes.configOptions.find((opt) => opt.id === "model")
              : null;
            activeModel = updatedModelOpt?.currentValue || resolved.value;
            this.sessionModels.set(sessionId, activeModel);
          } catch (err) {
            if (err.name === "AbortError") throw err;
            modelSwitchWarning = `Could not switch DSH model to ${resolved.value} (${err.message}); continued with ${activeModel || "DSH default"}.`;
            this.log(`[${this.workerId}] ${modelSwitchWarning}`);
          }
        }
      }

      if (args.reasoningEffort) {
        try {
          await this.request(
            "session/set_config_option",
            {
              sessionId,
              configId: "reasoning_effort",
              value: String(args.reasoningEffort),
            },
            remainingMs(15_000),
            signal
          );
        } catch (err) {
          if (err.name === "AbortError" || err.timedOut) throw err;
          this.log(`[${this.workerId}] session/set_config_option warning: ${err.message}`);
        }
      }

      this.activeTurn = {
        sessionId,
        cwd,
        activeModel,
        permissionPolicy,
        scopeConfig,
        queueWaitMs: Number.isFinite(queueWaitMs) ? queueWaitMs : null,
        textChunks: [],
        textChars: 0,
        thoughtChars: 0,
        toolCalls: new Map(),
        deniedActions: [],
        onProgress,
        lastEmit: 0,
        aborted: false,
      };
      this.emitActiveProgress(true);

      let cancelAttempted = false;
      let cancelSucceeded = false;
      const attemptCancel = () => {
        if (cancelAttempted) return cancelSucceeded;
        cancelAttempted = true;
        try {
          this.sendRaw({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId },
          });
          cancelSucceeded = true;
        } catch {
          cancelSucceeded = false;
        }
        return cancelSucceeded;
      };
      const onAbortCancel = () => {
        // Mark the turn aborted synchronously in the abort dispatch itself,
        // before the cancel RPC or any grace-period await can run. A permission
        // request can otherwise slip in and be auto-approved under allow_all.
        if (this.activeTurn) this.activeTurn.aborted = true;
        attemptCancel();
      };
      if (signal) signal.addEventListener("abort", onAbortCancel, { once: true });

      let markPromptSettled;
      const promptSettled = new Promise((resolve) => {
        markPromptSettled = resolve;
      });
      let promptRpcSettled = false;
      const onPromptSettled = () => {
        if (promptRpcSettled) return;
        promptRpcSettled = true;
        // A terminal prompt response revokes tool authority immediately. A
        // permission request can arrive in the same stdout batch right after
        // the response; it must see an aborted turn and be denied, even under
        // allow_all, before the awaited continuation can clear activeTurn.
        if (this.activeTurn) this.activeTurn.aborted = true;
        markPromptSettled();
      };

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
            onSettled: onPromptSettled,
            onTimeout: () => {
              if (this.activeTurn) this.activeTurn.aborted = true;
            },
          }
        );

        if (
          promptRes?.stopReason === "cancelled" ||
          promptRes?.stopReason === "prompt_stopped"
        ) {
          // The backend reported cancellation in a normal JSON-RPC result.
          // Classify it as a cancellation instead of a clean routing success.
          const stopErr = createAbortError(
            `DSH prompt was stopped by the backend (${promptRes.stopReason})`
          );
          stopErr.sessionId = sessionId;
          stopErr.workerId = this.workerId;
          stopErr.stopReason = promptRes.stopReason;
          stopErr.backendCancelled = true;
          throw stopErr;
        }

        const responseText = this.activeTurn.textChunks.join("");
        const toolCalls = Array.from(this.activeTurn.toolCalls.values());
        const deniedActions = this.activeTurn.deniedActions;

        return {
          backend: "dsh-acp",
          workerId: this.workerId,
          agentInfo: this.agentInfo,
          sessionId,
          createdNew,
          activeModel,
          ...(modelSwitchWarning ? { modelSwitchWarning } : {}),
          cwd,
          permissionPolicy,
          stopReason: promptRes?.stopReason || null,
          response: responseText,
          toolCalls,
          deniedActions,
        };
      } catch (err) {
        let outErr = err;
        const cancelled = err?.name === "AbortError";
        const timedOut = err?.timedOut === true || /timed\s*out/i.test(String(err?.message || ""));
        // A backend-reported stop already settled the prompt RPC; sending
        // session/cancel again would be a pointless second cancellation.
        const backendCancelled = err?.backendCancelled === true;

        if ((cancelled || timedOut) && sessionId && !backendCancelled) {
          // Suppress late session/update chunks for the abandoned turn while
          // waiting for the original RPC to settle.
          if (this.activeTurn) this.activeTurn.aborted = true;
          const cancelOk = attemptCancel();
          let settledCleanly = false;
          if (cancelOk) {
            let graceTimer = null;
            const graceElapsed = new Promise((resolve) => {
              graceTimer = setTimeout(() => resolve(false), this.cancelGraceMs);
            });
            settledCleanly = await Promise.race([
              promptSettled.then(() => true),
              graceElapsed,
            ]);
            if (graceTimer) clearTimeout(graceTimer);
          }
          if (!settledCleanly) {
            this.log(
              `[${this.workerId}] session/prompt did not settle after ${
                cancelled ? "cancellation" : "timeout"
              } within ${this.cancelGraceMs}ms${
                cancelOk ? "" : " (session/cancel failed)"
              }; disposing tainted worker`
            );
            this.tainted = true;
            this.sessionModels.delete(sessionId);
            this.dispose();
            if (onSessionInvalidated) onSessionInvalidated(sessionId);
            if (this.onExit) this.onExit(this.workerId);
          }
        }

        if (timedOut) {
          outErr = new Error(
            `${err.message}${isAsync ? "" : " (use async: true for long-running coding tasks)"}`
          );
        }
        const invalidSession = INVALID_SESSION_RE.test(String(outErr?.message || ""));
        if (invalidSession && sessionId) {
          this.sessionModels.delete(sessionId);
          confirmedSession = false;
          if (onSessionInvalidated) {
            onSessionInvalidated(sessionId);
          }
        }
        if (outErr && typeof outErr === "object") {
          if (sessionId && confirmedSession && this.isRunning() && !outErr.sessionId) {
            outErr.sessionId = sessionId;
          }
          if (!outErr.workerId) outErr.workerId = this.workerId;
        }
        throw outErr;
      } finally {
        if (signal) signal.removeEventListener("abort", onAbortCancel);
        this.activeTurn = null;
      }
    });
  }

  async closeSession(sessionId) {
    if (!sessionId || typeof sessionId !== "string") {
      throw new Error("`sessionId` (string) is required.");
    }
    if (!this.proc) {
      return { closed: false, reason: "dsh ACP is not currently running." };
    }
    await this.request("session/close", { sessionId }, 15_000);
    this.sessionModels.delete(sessionId);
    return { closed: true, sessionId, workerId: this.workerId };
  }

  dispose() {
    const proc = this.proc;
    const rl = this.rl;
    this.proc = null;
    this.rl = null;
    this.initPromise = null;
    this.activeTurn = null;
    this.sessionModels.clear();

    const disposeErr = new Error(`dsh ACP worker '${this.workerId}' disposed`);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(disposeErr);
    }
    this.pending.clear();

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

export class DshAcpPool extends WorkerPool {
  constructor({
    dshBin,
    dshArgs = ["--profile", "acp"],
    maxConcurrency = 3,
    idleTimeoutMs = 600_000,
    boundSessionIdleTimeoutMs = null,
    defaultSyncTimeoutMs = 150_000,
    resolveCwd,
    resolveTimeoutMs,
    truncate,
    log = () => {},
    cancelGraceMs = 800,
    killGraceMs = 1500,
  }) {
    super({
      workerPrefix: "dsh",
      label: "DSH ACP",
      sessionOwnerLabel: "DSH",
      maxConcurrency,
      idleTimeoutMs,
      boundSessionIdleTimeoutMs,
      log,
      createClient: ({ workerId, onExit }) =>
        new DshAcpClient({
          dshBin,
          dshArgs,
          defaultSyncTimeoutMs,
          resolveCwd,
          resolveTimeoutMs,
          truncate,
          log,
          workerId,
          onExit,
          cancelGraceMs,
          killGraceMs,
        }),
    });

    this.dshBin = dshBin;
    this.dshArgs = dshArgs;
    this.defaultSyncTimeoutMs = defaultSyncTimeoutMs;
    this.resolveCwd = resolveCwd;
    this.resolveTimeoutMs = resolveTimeoutMs;
    this.truncate = truncate;
    this.cancelGraceMs = cancelGraceMs;
    this.killGraceMs = killGraceMs;
  }
}
