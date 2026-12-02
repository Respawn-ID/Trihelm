import fs from "node:fs";
import path from "node:path";

const MAX_DAYS_RETAINED = 30;
const MAX_TASKS_RETAINED = 100;
const MAX_LOOPS_RETAINED = 100;
const TASK_TTL_MS = 24 * 60 * 60 * 1000;
const LOOP_TTL_MS = 2 * 60 * 60 * 1000;

export const ROUTING_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
export const ROUTING_EMA_ALPHA = 0.3;

export const VALID_TASK_TYPES = [
  "feature",
  "bugfix",
  "test",
  "refactor",
  "large_context",
  "review",
  "general",
];

const VALID_TASK_TYPE_SET = new Set(VALID_TASK_TYPES);

export const NON_LOOP_ERROR_KINDS = new Set([
  "quota_exhausted",
  "rate_limited",
  "auth_error",
  "cancelled",
]);

export const COOLDOWN_POLICY = {
  rate_limited: { ttlMs: 3 * 60 * 1000, blocksDispatch: true },
  quota_exhausted: { ttlMs: 30 * 60 * 1000, blocksDispatch: true },
  auth_error: { ttlMs: 15 * 60 * 1000, blocksDispatch: false },
};

function toNullProtoDict(obj) {
  const dict = Object.create(null);
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      if (k === "__proto__" || k === "prototype") continue;
      dict[k] = v;
    }
  }
  return dict;
}

function hasOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function localDateKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function normalizeHalfLifeMs(value, fallback = ROUTING_HALF_LIFE_MS) {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  const fallbackParsed = Number(fallback);
  return Number.isFinite(fallbackParsed) && fallbackParsed > 0
    ? fallbackParsed
    : ROUTING_HALF_LIFE_MS;
}

export function normalizeTaskType(raw, { tool, verdictMode } = {}) {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_TASK_TYPE_SET.has(normalized)) return normalized;
  if (verdictMode === true || tool === "codex_review") return "review";
  return "general";
}

export function resolvePoolId(tool) {
  const value = typeof tool === "string" ? tool.trim() : "";
  if (value.startsWith("dsh_")) return "dsh";
  if (value.startsWith("zcode_")) return "zcode";
  if (value.startsWith("codex_")) return "codex";
  return null;
}

function emptyRoutingEntry() {
  return {
    alpha: 0,
    beta: 0,
    samples: 0,
    cleanRuns: 0,
    scopeViolations: 0,
    confirmedReworks: 0,
    avgDurationMs: 0,
    lastUpdatedAt: null,
  };
}

function finiteNonNegative(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizeRoutingEntry(entry) {
  const out = emptyRoutingEntry();
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return out;
  out.alpha = finiteNonNegative(entry.alpha);
  out.beta = finiteNonNegative(entry.beta);
  out.samples = finiteNonNegative(entry.samples);
  out.cleanRuns = finiteNonNegative(entry.cleanRuns);
  out.scopeViolations = finiteNonNegative(entry.scopeViolations);
  out.confirmedReworks = finiteNonNegative(entry.confirmedReworks);
  out.avgDurationMs = finiteNonNegative(entry.avgDurationMs);
  out.lastUpdatedAt =
    typeof entry.lastUpdatedAt === "string" && entry.lastUpdatedAt
      ? entry.lastUpdatedAt
      : null;
  return out;
}

export function decayRoutingEntry(entry, now = Date.now(), halfLifeMs = ROUTING_HALF_LIFE_MS) {
  const normalized = normalizeRoutingEntry(entry);
  const halfLife = normalizeHalfLifeMs(halfLifeMs);
  const timestamp = normalized.lastUpdatedAt ? Date.parse(normalized.lastUpdatedAt) : NaN;
  const elapsedMs = Number.isFinite(timestamp) ? Math.max(0, Number(now) - timestamp) : 0;
  const factor = elapsedMs > 0 ? Math.pow(0.5, elapsedMs / halfLife) : 1;
  return {
    alpha: normalized.alpha * factor,
    beta: normalized.beta * factor,
    // Raw integer counters are intentionally never decayed so sample counts
    // stay truthful even after the Beta posterior has faded back to its prior.
    samples: normalized.samples,
    cleanRuns: normalized.cleanRuns,
    scopeViolations: normalized.scopeViolations,
    confirmedReworks: normalized.confirmedReworks,
    avgDurationMs: normalized.avgDurationMs,
    lastUpdatedAt: normalized.lastUpdatedAt,
  };
}

function ensureRoutingStats(state) {
  if (!state.routingStats || typeof state.routingStats !== "object") {
    state.routingStats = Object.create(null);
  }
  return state.routingStats;
}

function readRoutingStats(raw) {
  const routingStats = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return routingStats;
  for (const [taskType, pools] of Object.entries(raw)) {
    if (taskType === "__proto__" || taskType === "prototype") continue;
    const poolDict = Object.create(null);
    if (pools && typeof pools === "object" && !Array.isArray(pools)) {
      for (const [poolId, entry] of Object.entries(pools)) {
        if (poolId === "__proto__" || poolId === "prototype") continue;
        poolDict[poolId] = normalizeRoutingEntry(entry);
      }
    }
    routingStats[taskType] = poolDict;
  }
  return routingStats;
}

function getOrCreateRoutingEntry(state, taskType, poolId) {
  const routingStats = ensureRoutingStats(state);
  if (!hasOwn(routingStats, taskType) || !routingStats[taskType]) {
    routingStats[taskType] = Object.create(null);
  }
  const byPool = routingStats[taskType];
  if (!hasOwn(byPool, poolId) || !byPool[poolId]) {
    byPool[poolId] = emptyRoutingEntry();
  }
  return byPool[poolId];
}

function mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, mutate) {
  if (!taskType || !poolId) return null;
  const current = getOrCreateRoutingEntry(state, taskType, poolId);
  const decayed = decayRoutingEntry(current, now, halfLifeMs);
  mutate(decayed);
  decayed.lastUpdatedAt = new Date(now).toISOString();
  ensureRoutingStats(state)[taskType][poolId] = decayed;
  return decayed;
}

function updateRoutingEma(previous, durationMs, emaAlpha = ROUTING_EMA_ALPHA) {
  const dur = Math.max(0, Math.round(Number(durationMs) || 0));
  const prev = Math.max(0, Number(previous) || 0);
  const alpha = Math.min(1, Math.max(Number.EPSILON, Number(emaAlpha) || ROUTING_EMA_ALPHA));
  if (prev <= 0) return dur;
  return Math.round(prev * (1 - alpha) + dur * alpha);
}

export function resolveModelKey(tool, args = {}, result = null) {
  const backend = tool?.startsWith("codex_")
    ? "codex"
    : tool?.startsWith("dsh_")
      ? "dsh"
      : tool?.startsWith("zcode_")
        ? "zcode"
        : "orchestrator";
  const envModel =
    backend === "dsh"
      ? process.env.DSH_DEFAULT_MODEL || ""
      : backend === "zcode"
        ? process.env.ZCODE_DEFAULT_MODEL || ""
        : "";
  const rawModel = args?.model || result?.model || envModel;
  const model =
    rawModel ||
    (backend === "dsh"
      ? "default-dsh"
      : backend === "zcode"
        ? "default-zcode"
        : backend === "codex"
          ? "default-codex"
          : "default");

  if (backend === "dsh" || backend === "zcode") {
    const envProvider =
      backend === "dsh"
        ? process.env.DSH_DEFAULT_PROVIDER || ""
        : process.env.ZCODE_DEFAULT_PROVIDER || "";
    const provider = String(args?.provider || result?.provider || envProvider || "").trim();
    if (provider) {
      return `${backend}:${provider}/${String(model)}`;
    }
  }

  return `${backend}:${String(model)}`;
}

export function normalizeErrorFingerprint(message) {
  return String(message || "")
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{8,}\b/g, "<hex>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function resolveCooldownExpiryMs(entry) {
  if (entry?.expiresAt) {
    const parsed = Date.parse(entry.expiresAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const recordedMs = entry?.recordedAt ? Date.parse(entry.recordedAt) : 0;
  if (!recordedMs) return 0;
  const fallbackTtl =
    COOLDOWN_POLICY[entry?.errorKind]?.ttlMs ?? COOLDOWN_POLICY.quota_exhausted.ttlMs;
  return recordedMs + fallbackTtl;
}

function resolveLoopScopeKey(args = {}) {
  if (args?.taskId && typeof args.taskId === "string" && args.taskId.trim()) {
    return `task:${args.taskId.trim()}`;
  }
  const cwd = args?.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  return `cwd:${cwd}`;
}

export class TelemetryStore {
  constructor(metricsPath, options = {}) {
    this.metricsPath = metricsPath;
    this.routingHalfLifeMs = normalizeHalfLifeMs(
      options?.routingHalfLifeMs ?? options?.halfLifeMs,
      ROUTING_HALF_LIFE_MS
    );
    this.routingEmaAlpha = Number.isFinite(Number(options?.routingEmaAlpha))
      ? Number(options.routingEmaAlpha)
      : ROUTING_EMA_ALPHA;
  }

  readState() {
    const empty = {
      version: 3,
      daily: Object.create(null),
      cooldowns: Object.create(null),
      tasks: Object.create(null),
      loops: Object.create(null),
      routingStats: Object.create(null),
    };
    if (!this.metricsPath || !fs.existsSync(this.metricsPath)) return empty;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.metricsPath, "utf8"));
      const daily = toNullProtoDict(parsed?.daily);
      for (const dayKey of Object.keys(daily)) {
        daily[dayKey] = toNullProtoDict(daily[dayKey]);
      }
      return {
        version: 3,
        daily,
        cooldowns: toNullProtoDict(parsed?.cooldowns),
        tasks: toNullProtoDict(parsed?.tasks),
        loops: toNullProtoDict(parsed?.loops),
        routingStats: readRoutingStats(parsed?.routingStats),
      };
    } catch {
      return empty;
    }
  }

  writeState(state) {
    if (!this.metricsPath) return;
    try {
      fs.mkdirSync(path.dirname(this.metricsPath), { recursive: true });
      const tmp = `${this.metricsPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
      fs.renameSync(tmp, this.metricsPath);
    } catch {}
  }

  prune(state, now = Date.now()) {
    const days = Object.keys(state.daily).sort();
    while (days.length > MAX_DAYS_RETAINED) {
      const oldest = days.shift();
      delete state.daily[oldest];
    }

    for (const [k, entry] of Object.entries(state.cooldowns)) {
      const expiresMs = resolveCooldownExpiryMs(entry);
      if (!expiresMs || now >= expiresMs) {
        delete state.cooldowns[k];
      }
    }

    for (const [k, entry] of Object.entries(state.tasks)) {
      const updatedMs = entry?.updatedAt ? Date.parse(entry.updatedAt) : 0;
      if (!updatedMs || now - updatedMs > TASK_TTL_MS) {
        delete state.tasks[k];
      }
    }
    const remainingTasks = Object.entries(state.tasks).sort(
      (a, b) => Date.parse(b[1]?.updatedAt || 0) - Date.parse(a[1]?.updatedAt || 0)
    );
    for (const [staleKey] of remainingTasks.slice(MAX_TASKS_RETAINED)) {
      delete state.tasks[staleKey];
    }

    for (const [k, entry] of Object.entries(state.loops)) {
      const updatedMs = entry?.updatedAt ? Date.parse(entry.updatedAt) : 0;
      if (!updatedMs || now - updatedMs > LOOP_TTL_MS) {
        delete state.loops[k];
      }
    }
    const remainingLoops = Object.entries(state.loops).sort(
      (a, b) => Date.parse(b[1]?.updatedAt || 0) - Date.parse(a[1]?.updatedAt || 0)
    );
    for (const [staleKey] of remainingLoops.slice(MAX_LOOPS_RETAINED)) {
      delete state.loops[staleKey];
    }
  }

  checkCooldown(tool, args = {}, now = Date.now()) {
    const key = resolveModelKey(tool, args);
    const state = this.readState();
    this.prune(state, now);
    const entry = hasOwn(state.cooldowns, key) ? state.cooldowns[key] : null;
    if (!entry) {
      return { blocked: false, advisory: false, key, entry: null, remainingMs: 0 };
    }
    const expiresMs = resolveCooldownExpiryMs(entry);
    const remainingMs = Math.max(0, expiresMs - now);
    if (remainingMs <= 0) {
      return { blocked: false, advisory: false, key, entry: null, remainingMs: 0 };
    }
    const policy = COOLDOWN_POLICY[entry.errorKind] || { blocksDispatch: true };
    const blocksDispatch =
      typeof entry.blocksDispatch === "boolean" ? entry.blocksDispatch : policy.blocksDispatch;
    return {
      blocked: blocksDispatch,
      advisory: !blocksDispatch,
      key,
      entry,
      remainingMs,
    };
  }

  recordCall({
    tool,
    args = {},
    ok = true,
    durationMs = 0,
    usage = null,
    errorInfo = null,
    result = null,
    now = Date.now(),
  }) {
    const day = localDateKey(now);
    // Dispatch routing is based only on what the caller asked for. A successful
    // response can legitimately report a different concrete model (for example
    // ZCode's default route resolving to a specific provider). Keep the dispatch
    // key stable so a recovery can clear the cooldown that blocked the retry.
    const dispatchKey = resolveModelKey(tool, args, null);
    const key = resolveModelKey(tool, args, result);
    const state = this.readState();
    this.prune(state, now);

    const halfLifeMs = normalizeHalfLifeMs(
      args?.routingHalfLifeMs ?? args?.halfLifeMs,
      this.routingHalfLifeMs
    );
    const emaAlpha = Number.isFinite(Number(args?.routingEmaAlpha))
      ? Number(args.routingEmaAlpha)
      : this.routingEmaAlpha;
    const verdictMode = Boolean(args?.verdictMode);
    const taskType = normalizeTaskType(args?.taskType, { tool, verdictMode });
    const poolId = resolvePoolId(tool);
    const isReviewTurn = verdictMode || tool === "codex_review";
    const isWorkerPool = poolId === "dsh" || poolId === "zcode";

    if (!hasOwn(state.daily, day)) state.daily[day] = Object.create(null);
    const bucket = hasOwn(state.daily[day], key)
      ? state.daily[day][key]
      : {
          calls: 0,
          succeeded: 0,
          failed: 0,
          reworkCalls: 0,
          verdictRejections: 0,
          quotaErrors: 0,
          rateLimitErrors: 0,
          authErrors: 0,
          totalDurationMs: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          lastUsedAt: null,
        };
    if (typeof bucket.reworkCalls !== "number") bucket.reworkCalls = 0;
    if (typeof bucket.verdictRejections !== "number") bucket.verdictRejections = 0;

    const dur = Math.max(0, Math.round(Number(durationMs) || 0));
    bucket.calls += 1;
    bucket.totalDurationMs += dur;
    bucket.lastUsedAt = new Date(now).toISOString();

    const inTok = Number(usage?.input_tokens ?? usage?.inputTokens ?? 0);
    const cachedTok = Number(usage?.cached_input_tokens ?? usage?.cachedInputTokens ?? 0);
    const outTok = Number(usage?.output_tokens ?? usage?.outputTokens ?? 0);
    if (Number.isFinite(inTok) && inTok > 0) bucket.inputTokens += inTok;
    if (Number.isFinite(cachedTok) && cachedTok > 0) bucket.cachedInputTokens += cachedTok;
    if (Number.isFinite(outTok) && outTok > 0) bucket.outputTokens += outTok;

    const verdictValue = result?.parsedVerdict?.verdict || null;
    const isVerdictRejected = ok && verdictValue === "REJECTED";
    const isVerdictAccepted = ok && verdictValue === "ACCEPTED";
    if (isVerdictRejected) {
      bucket.verdictRejections += 1;
    }

    if (ok) {
      bucket.succeeded += 1;
      for (const clearKey of new Set([dispatchKey, key])) {
        if (hasOwn(state.cooldowns, clearKey)) {
          delete state.cooldowns[clearKey];
        }
      }
    } else {
      bucket.failed += 1;
      const kind = errorInfo?.errorKind || "backend_error";
      if (kind === "quota_exhausted") bucket.quotaErrors += 1;
      else if (kind === "rate_limited") bucket.rateLimitErrors += 1;
      else if (kind === "auth_error") bucket.authErrors += 1;

      if (errorInfo?.reportBeforeFallback) {
        const policy = COOLDOWN_POLICY[kind] || COOLDOWN_POLICY.quota_exhausted;
        const existing = hasOwn(state.cooldowns, dispatchKey)
          ? state.cooldowns[dispatchKey]
          : null;
        const existingExpiresMs = existing ? resolveCooldownExpiryMs(existing) : 0;
        const existingBlocking =
          Boolean(existing) && existing.blocksDispatch !== false && existingExpiresMs > now;

        if (!policy.blocksDispatch && existingBlocking) {
          // Preserve an active blocking quota/rate-limit cooldown; attach advisory note only
          existing.lastAdvisoryError = {
            errorKind: kind,
            message: String(errorInfo.message || "").slice(0, 300),
            recordedAt: new Date(now).toISOString(),
          };
        } else {
          state.cooldowns[dispatchKey] = {
            errorKind: kind,
            backend: errorInfo.backend || dispatchKey.split(":")[0],
            tool,
            blocksDispatch: policy.blocksDispatch,
            message: String(errorInfo.message || "").slice(0, 300),
            recordedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + policy.ttlMs).toISOString(),
          };
        }
      }
    }

    // ---------------------------------------------------------------------
    // Routing quality attribution (workers only; reviews are attributed via
    // explicit verdicts below). Environment/quota/auth/cancel failures are
    // strictly excluded so they can never pollute routing quality.
    // ---------------------------------------------------------------------
    const scopeViolations = Array.isArray(result?.scopeAudit?.violations)
      ? result.scopeAudit.violations
      : [];
    const scopeViolated = scopeViolations.length > 0;
    const failureKind = ok ? null : errorInfo?.errorKind || "backend_error";
    const environmentFailure = Boolean(failureKind && NON_LOOP_ERROR_KINDS.has(failureKind));

    if (!isReviewTurn && isWorkerPool) {
      if (!ok && !environmentFailure) {
        mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, (entry) => {
          entry.beta += 1;
          entry.samples += 1;
        });
      } else if (ok && scopeViolated) {
        mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, (entry) => {
          entry.beta += 1;
          entry.scopeViolations += 1;
          entry.samples += 1;
          entry.avgDurationMs = updateRoutingEma(entry.avgDurationMs, dur, emaAlpha);
        });
      } else if (ok && !scopeViolated) {
        mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, (entry) => {
          entry.alpha += 1;
          entry.cleanRuns += 1;
          entry.samples += 1;
          entry.avgDurationMs = updateRoutingEma(entry.avgDurationMs, dur, emaAlpha);
        });
      }
    }

    // Task attempt & rework tracking (when taskId is provided)
    let taskSummary = null;
    const rawTaskId =
      typeof args?.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : null;
    if (rawTaskId && rawTaskId !== "__proto__" && rawTaskId !== "prototype") {
      const task = hasOwn(state.tasks, rawTaskId)
        ? state.tasks[rawTaskId]
        : {
            taskId: rawTaskId,
            attempts: 0,
            reworkAttempts: 0,
            verdictRejections: 0,
            totalDurationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            modelsUsed: [],
            acceptance: null,
            lastTool: null,
            lastStatus: null,
            authorPoolId: null,
            authorTaskType: null,
            pendingRejection: false,
            createdAt: new Date(now).toISOString(),
            updatedAt: new Date(now).toISOString(),
          };
      if (typeof task.pendingRejection !== "boolean") task.pendingRejection = false;
      if (typeof task.authorPoolId !== "string") task.authorPoolId = null;
      if (typeof task.authorTaskType !== "string") task.authorTaskType = null;

      task.attempts += 1;
      const isRework = task.attempts > 1 && !args?.verdictMode;
      if (isRework) {
        task.reworkAttempts += 1;
        bucket.reworkCalls += 1;
      }
      if (isVerdictRejected) {
        task.verdictRejections += 1;
      }

      if (
        isRework &&
        !isReviewTurn &&
        task.pendingRejection === true &&
        task.authorPoolId &&
        !environmentFailure
      ) {
        // A real rework after a review rejection is proof the reviewer was
        // correct. Only now do we penalize the authoring pool, which avoids
        // punishing pools for hallucinated reviewer findings. Environment
        // failures are excluded so a rate-limited retry proves nothing.
        mutateRoutingEntry(
          state,
          task.authorTaskType || taskType,
          task.authorPoolId,
          now,
          halfLifeMs,
          (entry) => {
            entry.beta += 1;
            entry.confirmedReworks += 1;
          }
        );
        task.pendingRejection = false;
      }

      if (!isReviewTurn && isWorkerPool) {
        // First/most-recent non-verdict worker pool that authored this task.
        task.authorPoolId = poolId;
        task.authorTaskType = taskType;
      }

      if (isReviewTurn && task.authorPoolId) {
        if (isVerdictAccepted) {
          mutateRoutingEntry(
            state,
            task.authorTaskType || taskType,
            task.authorPoolId,
            now,
            halfLifeMs,
            (entry) => {
              entry.alpha += 0.5;
            }
          );
          task.pendingRejection = false;
        } else if (isVerdictRejected) {
          // Do not penalize immediately: wait for a genuine rework to confirm
          // that the rejection reflected a real defect.
          task.pendingRejection = true;
        }
      }

      task.totalDurationMs += dur;
      if (Number.isFinite(inTok) && inTok > 0) task.inputTokens += inTok;
      if (Number.isFinite(outTok) && outTok > 0) task.outputTokens += outTok;
      if (!Array.isArray(task.modelsUsed)) task.modelsUsed = [];
      if (!task.modelsUsed.includes(key)) {
        task.modelsUsed.push(key);
      }
      if (typeof args?.acceptance === "string" && args.acceptance.trim()) {
        task.acceptance = args.acceptance.trim().slice(0, 300);
      }
      task.lastTool = tool;
      task.lastStatus = !ok
        ? errorInfo?.errorKind || "failed"
        : verdictValue
          ? `verdict_${verdictValue.toLowerCase()}`
          : "completed";
      task.updatedAt = new Date(now).toISOString();
      state.tasks[rawTaskId] = task;

      taskSummary = {
        taskId: task.taskId,
        attempt: task.attempts,
        reworkAttempts: task.reworkAttempts,
        verdictRejections: task.verdictRejections,
        lastStatus: task.lastStatus,
      };
    }

    // Programmatic loop detection (tracks execution error streaks and verdict rejection streaks
    // independently so successful rework turns do NOT erase a verdict REJECTED streak;
    // strictly excludes quota/rate-limit/auth/cancel errors).
    let loopStatus = null;
    const scopeKey = resolveLoopScopeKey(args);
    const errorLoopKey = `err|${scopeKey}`;
    const verdictLoopKey = `verdict|${scopeKey}`;

    if (!ok) {
      const kind = errorInfo?.errorKind || "backend_error";
      if (!NON_LOOP_ERROR_KINDS.has(kind)) {
        const fingerprint = `err:${normalizeErrorFingerprint(errorInfo?.message || kind)}`;
        const prev = hasOwn(state.loops, errorLoopKey) ? state.loops[errorLoopKey] : null;
        const consecutiveFailures =
          prev && prev.reason === "repeated_error" && prev.fingerprint === fingerprint
            ? prev.consecutiveFailures + 1
            : 1;
        state.loops[errorLoopKey] = {
          scopeKey,
          reason: "repeated_error",
          fingerprint,
          consecutiveFailures,
          lastTool: tool,
          lastModel: key,
          updatedAt: new Date(now).toISOString(),
        };
        if (consecutiveFailures >= 2) {
          loopStatus = {
            loopDetected: true,
            reason: "repeated_error",
            consecutiveFailures,
            scopeKey,
            hint: "Same blocker failed >= 2 consecutive times. Stop retrying blindly; report to the user in one line and escalate or pause.",
          };
        }
      }
    } else if (isVerdictRejected) {
      if (hasOwn(state.loops, errorLoopKey)) {
        delete state.loops[errorLoopKey];
      }
      const prev = hasOwn(state.loops, verdictLoopKey) ? state.loops[verdictLoopKey] : null;
      const consecutiveFailures =
        prev && prev.reason === "verdict_rejected" ? prev.consecutiveFailures + 1 : 1;
      state.loops[verdictLoopKey] = {
        scopeKey,
        reason: "verdict_rejected",
        fingerprint: "verdict_rejected",
        consecutiveFailures,
        lastTool: tool,
        lastModel: key,
        updatedAt: new Date(now).toISOString(),
      };
      if (consecutiveFailures >= 2) {
        loopStatus = {
          loopDetected: true,
          reason: "verdict_rejected",
          consecutiveFailures,
          scopeKey,
          hint: "Independent review rejected this task >= 2 consecutive times. Stop the rework loop; report to the user in one line and escalate or pause.",
        };
      }
    } else {
      // Successful run clears execution error streak; only ACCEPTED verdict clears verdict rejection streak
      if (hasOwn(state.loops, errorLoopKey)) {
        delete state.loops[errorLoopKey];
      }
      if (isVerdictAccepted && hasOwn(state.loops, verdictLoopKey)) {
        delete state.loops[verdictLoopKey];
      }
    }

    state.daily[day][key] = bucket;
    this.prune(state, now);
    this.writeState(state);

    return { key, taskSummary, loopStatus };
  }

  getRoutingStatsSnapshot(now = Date.now(), options = {}) {
    const state = this.readState();
    const halfLifeMs = normalizeHalfLifeMs(
      options?.routingHalfLifeMs ?? options?.halfLifeMs,
      this.routingHalfLifeMs
    );
    const snapshot = Object.create(null);
    for (const [taskType, pools] of Object.entries(state.routingStats)) {
      const poolSnapshot = Object.create(null);
      for (const [poolId, entry] of Object.entries(pools || {})) {
        poolSnapshot[poolId] = decayRoutingEntry(entry, now, halfLifeMs);
      }
      snapshot[taskType] = poolSnapshot;
    }
    return snapshot;
  }

  getSummary(now = Date.now(), options = {}) {
    const day = localDateKey(now);
    const state = this.readState();
    this.prune(state, now);

    const todayBuckets = hasOwn(state.daily, day) ? state.daily[day] : {};
    let totalCallsToday = 0;
    let reworkCallsToday = 0;
    let verdictRejectionsToday = 0;
    const todayByModel = {};
    for (const [k, b] of Object.entries(todayBuckets)) {
      totalCallsToday += b.calls || 0;
      reworkCallsToday += b.reworkCalls || 0;
      verdictRejectionsToday += b.verdictRejections || 0;
      todayByModel[k] = {
        ...b,
        avgDurationMs: b.calls > 0 ? Math.round((b.totalDurationMs || 0) / b.calls) : 0,
      };
    }

    const activeLoops = Object.values(state.loops)
      .filter((entry) => entry && entry.consecutiveFailures >= 2)
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

    const recentTasks = Object.values(state.tasks)
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
      .slice(0, 10);

    return {
      metricsFile: this.metricsPath,
      date: day,
      totalCallsToday,
      reworkCallsToday,
      verdictRejectionsToday,
      todayByModel,
      activeCooldowns: { ...state.cooldowns },
      routingStats: this.getRoutingStatsSnapshot(now, options),
      ...(activeLoops.length > 0 ? { activeLoops } : {}),
      ...(recentTasks.length > 0 ? { recentTasks } : {}),
    };
  }
}
