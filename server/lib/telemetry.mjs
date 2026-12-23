import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeTokenUsage } from "./pricing.mjs";

const MAX_DAYS_RETAINED = 30;
const MAX_ORCHESTRATED_SESSION_IDS_PER_DAY = 2000;
const MAX_TASKS_RETAINED = 100;
const MAX_LOOPS_RETAINED = 100;
const TASK_TTL_MS = 24 * 60 * 60 * 1000;
const LOOP_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 15_000;

/**
 * Synchronous bounded wait that works across all Node >= 18 platforms without
 * busy-spinning the CPU. Falls back to a wall-clock loop when Atomics.wait is
 * unavailable (for example in some worker environments).
 */
function sleepSyncMs(ms) {
  const delayMs = Math.floor(Number(ms));
  if (!Number.isFinite(delayMs) || delayMs <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  } catch {
    const end = Date.now() + delayMs;
    while (Date.now() < end) {}
  }
}

/**
 * A lock owner is only provably dead when `process.kill(pid, 0)` reports
 * `ESRCH`. `EPERM` means the process exists (owned by another user), and any
 * missing/invalid pid is never treated as proof of death.
 */
function isProcessProvablyDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

const RECLAIM_MUTEX_STALE_MS = 30_000;

/**
 * Companion exclusive mutex (`<lock>.reclaim`) that serializes stale-lock
 * reclamation and owner-safe release. It is itself auto-reclaimed only when
 * the owner PID is provably dead (`ESRCH`) or it is older than 30s, and the
 * acquirer always unlinks its own instance in `finally` after verifying
 * dev/ino + token.
 */
function acquireReclaimMutex(lockPath, { timeoutMs = 250, pollMs = 10 } = {}) {
  const reclaimPath = `${lockPath}.reclaim`;
  const token = `${process.pid}-${crypto.randomUUID()}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(reclaimPath, "wx", 0o600);
      try {
        fs.writeSync(
          fd,
          JSON.stringify({ pid: process.pid, token, createdAt: Date.now() })
        );
      } catch (err) {
        try {
          fs.unlinkSync(reclaimPath);
        } catch {}
        throw err;
      } finally {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      fd = null;
      let stat = null;
      try {
        stat = fs.statSync(reclaimPath);
      } catch {}
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (stat) {
            const cur = fs.statSync(reclaimPath);
            if (cur.dev !== stat.dev || cur.ino !== stat.ino) return;
          }
          let parsed = null;
          try {
            parsed = JSON.parse(fs.readFileSync(reclaimPath, "utf8"));
          } catch {}
          if (parsed && typeof parsed === "object" && parsed.token !== token) return;
          fs.unlinkSync(reclaimPath);
        } catch {}
      };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (err?.code !== "EEXIST") return null;
      let reclaimable = false;
      try {
        const st = fs.statSync(reclaimPath);
        let parsed = null;
        try {
          parsed = JSON.parse(fs.readFileSync(reclaimPath, "utf8"));
        } catch {}
        if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          reclaimable =
            isProcessProvablyDead(parsed.pid) ||
            Date.now() - st.mtimeMs > RECLAIM_MUTEX_STALE_MS;
        } else {
          reclaimable = Date.now() - st.mtimeMs > RECLAIM_MUTEX_STALE_MS;
        }
      } catch (e) {
        if (e?.code === "ENOENT") continue;
      }
      if (reclaimable) {
        try {
          fs.unlinkSync(reclaimPath);
        } catch {}
        continue;
      }
      if (Date.now() >= deadline) return null;
      sleepSyncMs(pollMs);
    }
  }
}

function inspectTelemetryLock(lockPath, staleLockMs) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (err) {
    return { status: err?.code === "ENOENT" ? "gone" : "active" };
  }
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    return { status: err?.code === "ENOENT" ? "gone" : "active" };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {}
  const hasPid =
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Number.isInteger(parsed.pid) &&
    parsed.pid > 0;
  const stale = hasPid
    ? isProcessProvablyDead(parsed.pid)
    : Date.now() - stat.mtimeMs > staleLockMs;
  return { status: stale ? "stale" : "active", dev: stat.dev, ino: stat.ino };
}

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

const TRACKED_POOL_PREFIXES = ["cc", "dsh", "zcode", "codex"];

/**
 * Daily call counts grouped by dispatch-pool prefix. Always returns all known
 * pool keys (zero-filled) so callers can apply budget math without undefined
 * checks. Only a daily bucket's sanitized `calls` counter is consulted.
 */
function aggregateTodayCallsByPool(state, now = Date.now()) {
  const byPool = { cc: 0, dsh: 0, zcode: 0, codex: 0 };
  const day = localDateKey(now);
  if (!state || !state.daily || !hasOwn(state.daily, day)) return byPool;
  const buckets = state.daily[day];
  if (!buckets || typeof buckets !== "object") return byPool;
  for (const [key, bucket] of Object.entries(buckets)) {
    const separator = key.indexOf(":");
    const prefix = separator >= 0 ? key.slice(0, separator) : key;
    if (prefix === "acp") {
      const rest = separator >= 0 ? key.slice(separator + 1) : "";
      const agentEnd = rest.indexOf(":");
      const agentId = (agentEnd >= 0 ? rest.slice(0, agentEnd) : rest).trim();
      if (agentId && agentId !== "__proto__" && agentId !== "prototype" && agentId !== "constructor") {
        const poolKey = `acp:${agentId}`;
        if (!hasOwn(byPool, poolKey)) byPool[poolKey] = 0;
        byPool[poolKey] += safeNonNegNumber(bucket?.calls);
      }
      continue;
    }
    if (!TRACKED_POOL_PREFIXES.includes(prefix)) continue;
    byPool[prefix] += safeNonNegNumber(bucket?.calls);
  }
  return byPool;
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
  if (value === "cc" || value.startsWith("cc_")) return "cc";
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
    // v1.8.0 additive evidence. Old v1.7/v1.6 entries migrate with these
    // defaults and every counter/EMA is sanitized independently.
    directReworks: 0,
    avgDurationMs: 0,
    durationSamples: 0,
    avgEffectiveDurationMs: null,
    effectiveDurationSamples: 0,
    avgTokens: null,
    tokenSamples: 0,
    lastUpdatedAt: null,
  };
}

/**
 * Converts a persisted number without ever invoking user-controlled
 * `toString`/`valueOf` hooks on objects. A corrupt `{ toString: null }` field
 * must degrade to the fallback instead of throwing inside `readState()`.
 */
export function safeNonNegNumber(value, fallback = 0) {
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Nullable numeric counter used by the v1.8 EMAs. `null` means "never
 * observed" and must stay distinct from a genuine zero observation.
 */
function safeNullableNonNegNumber(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function normalizeRoutingEntry(entry) {
  const out = emptyRoutingEntry();
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return out;
  out.alpha = safeNonNegNumber(entry.alpha);
  out.beta = safeNonNegNumber(entry.beta);
  out.samples = safeNonNegNumber(entry.samples);
  out.cleanRuns = safeNonNegNumber(entry.cleanRuns);
  out.scopeViolations = safeNonNegNumber(entry.scopeViolations);
  out.confirmedReworks = safeNonNegNumber(entry.confirmedReworks);
  out.directReworks = safeNonNegNumber(entry.directReworks);
  out.avgDurationMs = safeNonNegNumber(entry.avgDurationMs);
  out.durationSamples = safeNonNegNumber(entry.durationSamples);
  out.avgEffectiveDurationMs = safeNullableNonNegNumber(entry.avgEffectiveDurationMs);
  out.effectiveDurationSamples = safeNonNegNumber(entry.effectiveDurationSamples);
  out.avgTokens = safeNullableNonNegNumber(entry.avgTokens);
  out.tokenSamples = safeNonNegNumber(entry.tokenSamples);
  out.lastUpdatedAt =
    typeof entry.lastUpdatedAt === "string" && entry.lastUpdatedAt
      ? entry.lastUpdatedAt
      : null;
  return out;
}

export function decayRoutingEntry(entry, now = Date.now(), halfLifeMs = ROUTING_HALF_LIFE_MS) {
  const normalized = normalizeRoutingEntry(entry);
  const halfLife = normalizeHalfLifeMs(halfLifeMs);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const timestamp = normalized.lastUpdatedAt ? Date.parse(normalized.lastUpdatedAt) : NaN;
  const elapsedMs = Number.isFinite(timestamp) ? Math.max(0, nowMs - timestamp) : 0;
  const factor = elapsedMs > 0 ? Math.pow(0.5, elapsedMs / halfLife) : 1;
  // Anchor the result to the later of the previous timestamp and `now`. This
  // keeps persisted time monotonic on clock rollback and makes a second decay
  // at the same `now` a no-op instead of double-decaying the posterior.
  const nextTs = Number.isFinite(timestamp) && timestamp > 0 ? Math.max(timestamp, nowMs) : nowMs;
  const nextTsIso = new Date(nextTs).toISOString();
  return {
    alpha: normalized.alpha * factor,
    beta: normalized.beta * factor,
    // Raw integer counters are intentionally never decayed so sample counts
    // stay truthful even after the Beta posterior has faded back to its prior.
    samples: normalized.samples,
    cleanRuns: normalized.cleanRuns,
    scopeViolations: normalized.scopeViolations,
    confirmedReworks: normalized.confirmedReworks,
    // v1.8 counters and EMAs are truth-preserving observations, never decayed
    // with the Beta posterior.
    directReworks: normalized.directReworks,
    avgDurationMs: normalized.avgDurationMs,
    durationSamples: normalized.durationSamples,
    avgEffectiveDurationMs: normalized.avgEffectiveDurationMs,
    effectiveDurationSamples: normalized.effectiveDurationSamples,
    avgTokens: normalized.avgTokens,
    tokenSamples: normalized.tokenSamples,
    lastUpdatedAt: nextTsIso,
    decayedThrough: nextTsIso,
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
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const decayed = decayRoutingEntry(current, nowMs, halfLifeMs);
  mutate(decayed);
  const previousMs = current?.lastUpdatedAt ? Date.parse(current.lastUpdatedAt) : 0;
  const nextTs = previousMs > 0 ? Math.max(previousMs, nowMs) : nowMs;
  decayed.lastUpdatedAt = new Date(nextTs).toISOString();
  decayed.decayedThrough = decayed.lastUpdatedAt;
  ensureRoutingStats(state)[taskType][poolId] = decayed;
  return decayed;
}

/**
 * Updates the duration EMA in place. The first observation (including a real
 * zero-duration sample) initializes the average instead of being mistaken for
 * "no data", and internal values keep full float precision.
 */
function updateRoutingEma(entry, durationMs, emaAlpha = ROUTING_EMA_ALPHA) {
  const dur = Number(durationMs);
  if (!Number.isFinite(dur) || dur < 0 || !entry || typeof entry !== "object") return entry;
  const alpha = Math.min(1, Math.max(Number.EPSILON, Number(emaAlpha) || ROUTING_EMA_ALPHA));
  const samples = safeNonNegNumber(entry.durationSamples);
  if (samples <= 0 || entry.avgDurationMs == null) {
    entry.avgDurationMs = dur;
    entry.durationSamples = 1;
    return entry;
  }
  entry.avgDurationMs = safeNonNegNumber(entry.avgDurationMs) * (1 - alpha) + dur * alpha;
  entry.durationSamples = samples + 1;
  return entry;
}

/**
 * Same first-observation semantics as `updateRoutingEma`, but for nullable
 * EMAs (`avgEffectiveDurationMs`, `avgTokens`). A missing observation must
 * leave both the average and the sample counter untouched instead of being
 * recorded as a zero-cost sample.
 */
function updateNullableEma(
  entry,
  value,
  averageKey,
  samplesKey,
  emaAlpha = ROUTING_EMA_ALPHA
) {
  if (!entry || typeof entry !== "object") return entry;
  const sample = Number(value);
  if (!Number.isFinite(sample) || sample < 0) return entry;
  const alpha = Math.min(1, Math.max(Number.EPSILON, Number(emaAlpha) || ROUTING_EMA_ALPHA));
  const samples = safeNonNegNumber(entry[samplesKey]);
  const current = entry[averageKey];
  const currentNumber = Number(current);
  if (samples === 0 || current == null || !Number.isFinite(currentNumber)) {
    entry[averageKey] = sample;
    entry[samplesKey] = 1;
    return entry;
  }
  entry[averageKey] = currentNumber * (1 - alpha) + sample * alpha;
  entry[samplesKey] = samples + 1;
  return entry;
}

function emptyDailyBucket() {
  return {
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
    cacheCreationInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cliCostUsd: 0,
    lastUsedAt: null,
  };
}

/**
 * Sanitizes one daily bucket independently. Callers can then trust every
 * counter even if a single persisted field was corrupted.
 */
function sanitizeDailyBucket(raw) {
  const bucket = emptyDailyBucket();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bucket;
  bucket.calls = safeNonNegNumber(raw.calls);
  bucket.succeeded = safeNonNegNumber(raw.succeeded);
  bucket.failed = safeNonNegNumber(raw.failed);
  bucket.reworkCalls = safeNonNegNumber(raw.reworkCalls);
  bucket.verdictRejections = safeNonNegNumber(raw.verdictRejections);
  bucket.quotaErrors = safeNonNegNumber(raw.quotaErrors);
  bucket.rateLimitErrors = safeNonNegNumber(raw.rateLimitErrors);
  bucket.authErrors = safeNonNegNumber(raw.authErrors);
  bucket.totalDurationMs = safeNonNegNumber(raw.totalDurationMs);
  bucket.inputTokens = safeNonNegNumber(raw.inputTokens);
  bucket.cachedInputTokens = safeNonNegNumber(raw.cachedInputTokens);
  bucket.cacheCreationInputTokens = safeNonNegNumber(raw.cacheCreationInputTokens);
  bucket.outputTokens = safeNonNegNumber(raw.outputTokens);
  bucket.thinkingTokens = safeNonNegNumber(raw.thinkingTokens);
  bucket.cliCostUsd = safeNonNegNumber(raw.cliCostUsd);
  bucket.lastUsedAt = typeof raw.lastUsedAt === "string" ? raw.lastUsedAt : null;
  return bucket;
}

function sanitizeTaskRecord(raw, fallbackTaskId, now) {
  const task = {
    taskId: fallbackTaskId,
    attempts: 0,
    implAttempts: 0,
    reworkAttempts: 0,
    verdictRejections: 0,
    totalDurationMs: 0,
    implDurationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    modelsUsed: [],
    acceptance: null,
    lastTool: null,
    lastStatus: null,
    authorPoolId: null,
    authorTaskType: null,
    pendingRejection: false,
    // `lastOutcomeWasEnvError` is kept as a backwards-compatible mirror. The
    // implementation-only flag is authoritative because review turns must never
    // erase an earlier implementation outage marker.
    lastOutcomeWasEnvError: false,
    lastImplOutcomeWasEnvError: false,
    // End-to-end duration evidence is valid only when every contributing
    // implementation turn reported a finite, non-negative duration.
    implDurationValid: true,
    implDurationHasInvalid: false,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return task;
  task.taskId =
    typeof raw.taskId === "string" && raw.taskId ? raw.taskId : fallbackTaskId;
  task.attempts = safeNonNegNumber(raw.attempts);
  task.reworkAttempts = safeNonNegNumber(raw.reworkAttempts);
  task.verdictRejections = safeNonNegNumber(raw.verdictRejections);
  task.totalDurationMs = safeNonNegNumber(raw.totalDurationMs);
  task.implDurationMs = safeNonNegNumber(raw.implDurationMs);
  task.inputTokens = safeNonNegNumber(raw.inputTokens);
  task.outputTokens = safeNonNegNumber(raw.outputTokens);
  task.modelsUsed = Array.isArray(raw.modelsUsed)
    ? raw.modelsUsed.filter((value) => typeof value === "string")
    : [];
  task.acceptance = typeof raw.acceptance === "string" ? raw.acceptance : null;
  task.lastTool = typeof raw.lastTool === "string" ? raw.lastTool : null;
  task.lastStatus = typeof raw.lastStatus === "string" ? raw.lastStatus : null;
  task.authorPoolId = typeof raw.authorPoolId === "string" ? raw.authorPoolId : null;
  task.authorTaskType = typeof raw.authorTaskType === "string" ? raw.authorTaskType : null;
  task.pendingRejection = normalizePendingRejection(raw.pendingRejection, task);
  // Legacy records did not separate implementation turns from review turns.
  // Conservative migration: a review-only record (or one whose attempts are
  // fully explained by verdict rejections) starts at zero implementation
  // attempts, so the first real implementation after it is not miscounted as
  // rework.
  if (hasOwn(raw, "implAttempts")) {
    task.implAttempts = safeNonNegNumber(raw.implAttempts, task.attempts);
  } else {
    const legacyReviewOnly =
      task.lastTool === "codex_review" ||
      (task.verdictRejections > 0 && task.attempts <= task.verdictRejections);
    task.implAttempts = legacyReviewOnly ? 0 : task.attempts;
  }
  // A single invalid contributing duration permanently poisons the end-to-end
  // accumulator for evidence purposes. Legacy records without the flag are
  // treated as valid unless they explicitly recorded an invalid contribution.
  task.implDurationHasInvalid = raw.implDurationHasInvalid === true;
  task.implDurationValid = hasOwn(raw, "implDurationValid")
    ? raw.implDurationValid !== false
    : !task.implDurationHasInvalid;
  // Set by the previous implementation turn so a retry after an
  // environment/quota/auth/cancel failure can never be mistaken for a
  // controller-driven rework. Review turns never update this marker.
  const recordedImplOutcome =
    typeof raw.lastImplOutcomeWasEnvError === "boolean"
      ? raw.lastImplOutcomeWasEnvError
      : typeof raw.lastOutcomeWasEnvError === "boolean"
        ? raw.lastOutcomeWasEnvError
        : null;
  if (recordedImplOutcome != null) {
    task.lastImplOutcomeWasEnvError = recordedImplOutcome;
  } else {
    // v2/v3 records predate the split between review and implementation
    // outcomes. A legacy record may have been overwritten by a review turn
    // (lastTool === "codex_review", a `verdict_*` status) or by an
    // environment-shaped failure; otherwise the outcome simply cannot be
    // established. In every case the conservative migration is to suppress
    // direct-rework attribution for the first post-upgrade implementation
    // until a new turn records a trustworthy outcome.
    task.lastImplOutcomeWasEnvError = true;
  }
  // Keep the legacy field readable and in sync for older consumers.
  task.lastOutcomeWasEnvError = task.lastImplOutcomeWasEnvError;
  task.createdAt =
    typeof raw.createdAt === "string" && raw.createdAt
      ? raw.createdAt
      : new Date(now).toISOString();
  task.updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt
      ? raw.updatedAt
      : new Date(now).toISOString();
  return task;
}

function normalizePendingRejection(value, task = {}) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const authorPoolId =
      typeof value.authorPoolId === "string" && value.authorPoolId
        ? value.authorPoolId
        : null;
    if (!authorPoolId) return false;
    return {
      authorPoolId,
      authorTaskType:
        typeof value.authorTaskType === "string" ? value.authorTaskType : null,
    };
  }
  // Legacy boolean payloads can be upgraded only when the author is known.
  if (value === true && typeof task.authorPoolId === "string" && task.authorPoolId) {
    return {
      authorPoolId: task.authorPoolId,
      authorTaskType:
        typeof task.authorTaskType === "string" ? task.authorTaskType : null,
    };
  }
  return false;
}

function pendingRejectionOf(task) {
  if (task?.pendingRejection && typeof task.pendingRejection === "object") {
    const authorPoolId =
      typeof task.pendingRejection.authorPoolId === "string"
        ? task.pendingRejection.authorPoolId
        : null;
    if (authorPoolId) {
      return {
        authorPoolId,
        authorTaskType:
          typeof task.pendingRejection.authorTaskType === "string"
            ? task.pendingRejection.authorTaskType
            : null,
      };
    }
  }
  return null;
}

export function resolveModelKey(tool, args = {}, result = null) {
  const acpToolMatch =
    typeof tool === "string" ? /^acp:([a-z0-9][a-z0-9_-]{0,63})$/i.exec(tool) : null;
  const acpAgentArg =
    tool === "acp_run" || tool?.startsWith("acp:")
      ? typeof args?.agent === "string"
        ? args.agent.trim()
        : ""
      : "";
  const acpAgent = acpToolMatch ? acpToolMatch[1] : acpAgentArg;
  const isAcpTool = Boolean(acpAgent) || tool === "acp_run" || tool === "acp";
  const backend = isAcpTool
    ? `acp:${acpAgent || "agent"}`
    : tool === "cc" || tool?.startsWith("cc_")
    ? "cc"
    : tool?.startsWith("codex_")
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
  const rawActiveModel = result?.activeModel;
  const activeModelName =
    typeof rawActiveModel === "string"
      ? rawActiveModel
      : rawActiveModel && typeof rawActiveModel === "object"
        ? typeof rawActiveModel.modelId === "string"
          ? rawActiveModel.modelId
          : typeof rawActiveModel.model === "string"
            ? rawActiveModel.model
            : ""
        : "";
  const selectedModelName =
    typeof result?.selectedModel === "string" ? result.selectedModel.trim() : "";
  const resultModel =
    activeModelName ||
    selectedModelName ||
    (typeof result?.model === "string" && result.model ? result.model : "");
  const rawModel =
    isAcpTool && resultModel ? resultModel : args?.model || resultModel || envModel;
  const model =
    rawModel ||
    (backend === "dsh"
      ? "default-dsh"
      : backend === "zcode"
        ? "default-zcode"
        : backend === "codex"
          ? "default-codex"
          : backend === "cc"
            ? "default-cc"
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

function parseTimestampMs(value) {
  if (typeof value !== "string" && typeof value !== "number") return 0;
  const parsed = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Persisted cooldown entries are untrusted JSON. Coerce/sanitize the fields
 * that are later used as object keys so a corrupt `errorKind` object can never
 * invoke a user-controlled `toString`/`valueOf` hook during pruning,
 * evaluation, or `getSummary()`.
 */
function sanitizeCooldownEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = { ...raw };
  if (typeof entry.errorKind !== "string") delete entry.errorKind;
  return entry;
}

export function resolveCooldownExpiryMs(entry) {
  if (entry?.expiresAt) {
    const parsed = parseTimestampMs(entry.expiresAt);
    if (parsed) return parsed;
  }
  const recordedMs = parseTimestampMs(entry?.recordedAt);
  if (!recordedMs) return 0;
  const errorKind = typeof entry?.errorKind === "string" ? entry.errorKind : "";
  const fallbackTtl =
    COOLDOWN_POLICY[errorKind]?.ttlMs ?? COOLDOWN_POLICY.quota_exhausted.ttlMs;
  return recordedMs + fallbackTtl;
}

/**
 * Shared cooldown evaluation used by both dispatch (`checkCooldown`) and the
 * adaptive router, so expiry and blocksDispatch semantics cannot diverge.
 */
export function evaluateCooldownEntry(entry, now = Date.now()) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { active: false, blocksDispatch: false, remainingMs: 0, entry: null };
  }
  const expiresMs = resolveCooldownExpiryMs(entry);
  const remainingMs = Math.max(0, expiresMs - nowMs);
  if (remainingMs <= 0) {
    return { active: false, blocksDispatch: false, remainingMs: 0, entry: null };
  }
  const errorKind = typeof entry.errorKind === "string" ? entry.errorKind : "";
  const policy = (errorKind && COOLDOWN_POLICY[errorKind]) || { blocksDispatch: true };
  const blocksDispatch =
    typeof entry.blocksDispatch === "boolean" ? entry.blocksDispatch : Boolean(policy.blocksDispatch);
  return { active: true, blocksDispatch, remainingMs, entry };
}

export function isCooldownEntryActive(entry, now = Date.now()) {
  return evaluateCooldownEntry(entry, now).active;
}

/**
 * Evaluates one exact dispatch key. Key-only entries (no `backend` field) are
 * supported because dispatch keys are self-describing (`dsh:...`).
 */
export function evaluateCooldownMap(cooldowns, targetKey, now = Date.now()) {
  if (!cooldowns || typeof cooldowns !== "object" || !targetKey) {
    return { key: targetKey || null, active: false, blocksDispatch: false, remainingMs: 0, entry: null };
  }
  if (!hasOwn(cooldowns, targetKey)) {
    return { key: targetKey, active: false, blocksDispatch: false, remainingMs: 0, entry: null };
  }
  return { key: targetKey, ...evaluateCooldownEntry(cooldowns[targetKey], now) };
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
    const lockTimeoutMs = Number(options?.lockTimeoutMs);
    this.lockTimeoutMs =
      Number.isFinite(lockTimeoutMs) && lockTimeoutMs > 0
        ? lockTimeoutMs
        : DEFAULT_LOCK_TIMEOUT_MS;
    const staleLockMs = Number(options?.staleLockMs);
    this.staleLockMs =
      Number.isFinite(staleLockMs) && staleLockMs > 0 ? staleLockMs : DEFAULT_STALE_LOCK_MS;
    this.lockStats = { acquired: 0, staleRemoved: 0, timedOut: 0, errors: 0 };
  }

  getLockStats() {
    return { ...this.lockStats };
  }

  /**
   * Cross-process mutex for `metrics.json` read-modify-write cycles. Uses an
   * exclusive-create lock file (`<metricsPath>.lock`) containing
   * `{ pid, acquiredAt, token }`, reclaims locks only from provably dead
   * owner PIDs (`ESRCH`) or unreadable/corrupt lock payloads older than
   * `staleLockMs`, and returns null after `lockTimeoutMs`. Callers must skip
   * persisting to disk when this returns null so a live lock holder's
   * `metrics.json` is never clobbered by an unlocked write. Live owners are
   * never reclaimed merely because the lock is old.
   */
  acquireStateLock() {
    if (!this.metricsPath) return null;
    const lockPath = `${this.metricsPath}.lock`;
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    } catch {
      this.lockStats.errors += 1;
      return null;
    }
    const token = `${process.pid}-${Date.now().toString(36)}-${crypto
      .randomBytes(6)
      .toString("hex")}`;
    const startedAt = Date.now();
    let backoffMs = 5;
    while (true) {
      let fd = null;
      try {
        fd = fs.openSync(lockPath, "wx", 0o600);
        let lockStat = null;
        try {
          fs.writeSync(
            fd,
            JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token })
          );
          try {
            lockStat = fs.fstatSync(fd);
          } catch {}
        } finally {
          try {
            fs.closeSync(fd);
          } catch {}
          fd = null;
        }
        this.lockStats.acquired += 1;
        return {
          lockPath,
          token,
          dev: lockStat ? lockStat.dev : null,
          ino: lockStat ? lockStat.ino : null,
        };
      } catch (err) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
        if (err?.code !== "EEXIST") {
          this.lockStats.errors += 1;
          return null;
        }
      }
      const staleResult = this.tryRemoveStaleLock(lockPath);
      if (staleResult === "removed") {
        this.lockStats.staleRemoved += 1;
        continue;
      }
      if (staleResult === "gone") continue;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= this.lockTimeoutMs) {
        this.lockStats.timedOut += 1;
        return null;
      }
      sleepSyncMs(Math.min(backoffMs, this.lockTimeoutMs - elapsed));
      backoffMs = Math.min(backoffMs * 2, 100);
    }
  }

  tryRemoveStaleLock(lockPath) {
    const quick = inspectTelemetryLock(lockPath, this.staleLockMs);
    if (quick.status === "gone") return "gone";
    if (quick.status !== "stale") return "active";
    const releaseMutex = acquireReclaimMutex(lockPath);
    if (!releaseMutex) return "active";
    try {
      const current = inspectTelemetryLock(lockPath, this.staleLockMs);
      if (current.status === "gone") return "gone";
      if (current.status !== "stale") return "active";
      if (current.dev !== quick.dev || current.ino !== quick.ino) return "active";
      try {
        const latest = fs.statSync(lockPath);
        if (latest.dev !== current.dev || latest.ino !== current.ino) return "active";
        fs.unlinkSync(lockPath);
        return "removed";
      } catch (err) {
        return err?.code === "ENOENT" ? "gone" : "active";
      }
    } finally {
      releaseMutex();
    }
  }

  releaseStateLock(lock) {
    if (!lock || !lock.lockPath) return;
    const releaseMutex = acquireReclaimMutex(lock.lockPath);
    try {
      let before;
      try {
        before = fs.statSync(lock.lockPath);
      } catch {
        return;
      }
      if (
        lock.dev !== undefined &&
        lock.dev !== null &&
        lock.ino !== undefined &&
        lock.ino !== null &&
        (before.dev !== lock.dev || before.ino !== lock.ino)
      ) {
        return;
      }
      let raw;
      try {
        raw = fs.readFileSync(lock.lockPath, "utf8");
      } catch {
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {}
      if (!parsed || typeof parsed !== "object" || parsed.token !== lock.token) return;
      try {
        const current = fs.statSync(lock.lockPath);
        if (current.dev !== before.dev || current.ino !== before.ino) return;
        if (
          lock.dev !== undefined &&
          lock.dev !== null &&
          lock.ino !== undefined &&
          lock.ino !== null &&
          (current.dev !== lock.dev || current.ino !== lock.ino)
        ) {
          return;
        }
        fs.unlinkSync(lock.lockPath);
      } catch {}
    } finally {
      if (releaseMutex) releaseMutex();
    }
  }

  withStateLock(fn) {
    const lock = this.acquireStateLock();
    const persist = !this.metricsPath || Boolean(lock);
    try {
      return fn({ lock, persist });
    } finally {
      this.releaseStateLock(lock);
    }
  }

  readState() {
    const empty = {
      version: 4,
      daily: Object.create(null),
      cooldowns: Object.create(null),
      tasks: Object.create(null),
      loops: Object.create(null),
      routingStats: Object.create(null),
      orchestratedSessions: Object.create(null),
    };
    if (!this.metricsPath || !fs.existsSync(this.metricsPath)) return empty;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.metricsPath, "utf8"));
      const daily = toNullProtoDict(parsed?.daily);
      for (const dayKey of Object.keys(daily)) {
        const rawBuckets = toNullProtoDict(daily[dayKey]);
        const buckets = Object.create(null);
        for (const [key, rawBucket] of Object.entries(rawBuckets)) {
          buckets[key] = sanitizeDailyBucket(rawBucket);
        }
        daily[dayKey] = buckets;
      }
      const rawTasks = toNullProtoDict(parsed?.tasks);
      const tasks = Object.create(null);
      for (const [taskId, rawTask] of Object.entries(rawTasks)) {
        tasks[taskId] = sanitizeTaskRecord(rawTask, taskId, Date.now());
      }
      const rawCooldowns = toNullProtoDict(parsed?.cooldowns);
      const cooldowns = Object.create(null);
      for (const [key, rawEntry] of Object.entries(rawCooldowns)) {
        const entry = sanitizeCooldownEntry(rawEntry);
        if (entry) cooldowns[key] = entry;
      }
      const orchestratedSessions = Object.create(null);
      const rawOrch = toNullProtoDict(parsed?.orchestratedSessions);
      for (const [dayKey, list] of Object.entries(rawOrch)) {
        if (!Array.isArray(list)) continue;
        const clean = [];
        const seen = new Set();
        for (const item of list) {
          if (typeof item !== "string" || !item || seen.has(item)) continue;
          seen.add(item);
          clean.push(item);
          if (clean.length >= MAX_ORCHESTRATED_SESSION_IDS_PER_DAY) break;
        }
        if (clean.length > 0) orchestratedSessions[dayKey] = clean;
      }
      return {
        version: 4,
        daily,
        cooldowns,
        tasks,
        loops: toNullProtoDict(parsed?.loops),
        routingStats: readRoutingStats(parsed?.routingStats),
        orchestratedSessions,
      };
    } catch {
      return empty;
    }
  }

  writeState(state) {
    if (!this.metricsPath) return;
    try {
      fs.mkdirSync(path.dirname(this.metricsPath), { recursive: true });
      const tmp = `${this.metricsPath}.${process.pid}.${crypto
        .randomBytes(5)
        .toString("hex")}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
        fs.renameSync(tmp, this.metricsPath);
      } catch (err) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
        throw err;
      }
    } catch {}
  }

  prune(state, now = Date.now()) {
    const days = Object.keys(state.daily).sort();
    while (days.length > MAX_DAYS_RETAINED) {
      const oldest = days.shift();
      delete state.daily[oldest];
    }

    if (!state.orchestratedSessions || typeof state.orchestratedSessions !== "object") {
      state.orchestratedSessions = Object.create(null);
    }
    const cutoffDay = localDateKey(now - (MAX_DAYS_RETAINED - 1) * 24 * 60 * 60 * 1000);
    for (const dayKey of Object.keys(state.orchestratedSessions)) {
      if (dayKey < cutoffDay) {
        delete state.orchestratedSessions[dayKey];
        continue;
      }
      const list = state.orchestratedSessions[dayKey];
      if (!Array.isArray(list) || list.length === 0) {
        delete state.orchestratedSessions[dayKey];
      } else if (list.length > MAX_ORCHESTRATED_SESSION_IDS_PER_DAY) {
        state.orchestratedSessions[dayKey] = list.slice(-MAX_ORCHESTRATED_SESSION_IDS_PER_DAY);
      }
    }

    for (const [k, entry] of Object.entries(state.cooldowns)) {
      const expiresMs = resolveCooldownExpiryMs(entry);
      if (!expiresMs || now >= expiresMs) {
        delete state.cooldowns[k];
      }
    }

    for (const [k, entry] of Object.entries(state.tasks)) {
      const updatedMs = parseTimestampMs(entry?.updatedAt);
      if (!updatedMs || now - updatedMs > TASK_TTL_MS) {
        delete state.tasks[k];
      }
    }
    const remainingTasks = Object.entries(state.tasks).sort(
      (a, b) => parseTimestampMs(b[1]?.updatedAt) - parseTimestampMs(a[1]?.updatedAt)
    );
    for (const [staleKey] of remainingTasks.slice(MAX_TASKS_RETAINED)) {
      delete state.tasks[staleKey];
    }

    for (const [k, entry] of Object.entries(state.loops)) {
      const updatedMs = parseTimestampMs(entry?.updatedAt);
      if (!updatedMs || now - updatedMs > LOOP_TTL_MS) {
        delete state.loops[k];
      }
    }
    const remainingLoops = Object.entries(state.loops).sort(
      (a, b) => parseTimestampMs(b[1]?.updatedAt) - parseTimestampMs(a[1]?.updatedAt)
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
    const evaluated = evaluateCooldownEntry(entry, now);
    if (!evaluated.active) {
      return { blocked: false, advisory: false, key, entry: null, remainingMs: 0 };
    }
    return {
      blocked: evaluated.blocksDispatch,
      advisory: !evaluated.blocksDispatch,
      key,
      entry: evaluated.entry,
      remainingMs: evaluated.remainingMs,
    };
  }

  recordCall(callArgs) {
    return this.withStateLock(({ persist }) =>
      this.recordCallLocked(callArgs, { persist })
    );
  }

  recordCallLocked(
    {
      tool,
      args = {},
      ok = true,
      durationMs = undefined,
      usage = null,
      errorInfo = null,
      result = null,
      now = Date.now(),
    },
    { persist = true } = {}
  ) {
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
    const poolId = resolvePoolId(tool) || (key.startsWith("acp:") ? dispatchKey.split(":").slice(0, 2).join(":") : null);
    const isReviewTurn = verdictMode || tool === "codex_review";
    const isWorkerPool =
      poolId === "dsh" || poolId === "zcode" || poolId === "cc" || Boolean(poolId?.startsWith("acp:"));

    if (!hasOwn(state.daily, day)) state.daily[day] = Object.create(null);
    const bucket = hasOwn(state.daily[day], key)
      ? sanitizeDailyBucket(state.daily[day][key])
      : emptyDailyBucket();

    // Only an explicitly supplied measured duration counts: a finite number
    // >= 0 or a non-empty numeric string. Omission, null, booleans, blank
    // strings, NaN and negatives must not create a bogus zero-duration sample.
    const numericDuration =
      typeof durationMs === "number"
        ? durationMs
        : typeof durationMs === "string" && durationMs.trim() !== ""
          ? Number(durationMs)
          : Number.NaN;
    const hasValidDuration =
      (typeof durationMs === "number" || typeof durationMs === "string") &&
      Number.isFinite(numericDuration) &&
      numericDuration >= 0;
    const dur = hasValidDuration ? numericDuration : 0;
    bucket.calls += 1;
    bucket.totalDurationMs += dur;
    bucket.lastUsedAt = new Date(now).toISOString();

    // Callers normally pass `usage` explicitly, but a backend result may carry
    // its own `result.usage` payload (for example `cc_run`). Fall back to it so
    // daily token accounting stays complete either way.
    const effectiveUsage =
      usage && typeof usage === "object"
        ? usage
        : result?.usage && typeof result.usage === "object"
          ? result.usage
          : null;
    const normalizedUsage = effectiveUsage ? normalizeTokenUsage(effectiveUsage) : null;
    const inTok = normalizedUsage ? normalizedUsage.inputTokens : 0;
    const cachedTok = normalizedUsage ? normalizedUsage.cachedInputTokens : 0;
    const cacheCreationTok = normalizedUsage ? normalizedUsage.cacheCreationInputTokens : 0;
    const outTok = normalizedUsage ? normalizedUsage.outputTokens : 0;
    const thinkingTok = normalizedUsage
      ? Math.min(normalizedUsage.thinkingTokens, outTok)
      : 0;
    const cliCost = normalizedUsage && normalizedUsage.costUsd !== null ? normalizedUsage.costUsd : 0;
    if (inTok > 0) bucket.inputTokens += inTok;
    if (cachedTok > 0) bucket.cachedInputTokens += cachedTok;
    if (cacheCreationTok > 0) bucket.cacheCreationInputTokens += cacheCreationTok;
    if (outTok > 0) bucket.outputTokens += outTok;
    if (thinkingTok > 0) bucket.thinkingTokens += thinkingTok;
    if (cliCost > 0) bucket.cliCostUsd += cliCost;
    // Only genuinely reported positive tokens count. A missing `usage` object
    // (for example DSH ACP) leaves the routing token EMA untouched instead of
    // recording a bogus 0-token observation. Some backends only expose a
    // total, so fall back to a validated positive `total_tokens`/`totalTokens`
    // when no input/output breakdown is available.
    let totalReportedTokens =
      (Number.isFinite(inTok) && inTok > 0 ? inTok : 0) +
      (Number.isFinite(outTok) && outTok > 0 ? outTok : 0);
    if (totalReportedTokens === 0) {
      for (const rawTotal of [effectiveUsage?.total_tokens, effectiveUsage?.totalTokens]) {
        const parsedTotal =
          typeof rawTotal === "number" || typeof rawTotal === "string"
            ? Number(rawTotal)
            : NaN;
        if (Number.isFinite(parsedTotal) && parsedTotal > 0) {
          totalReportedTokens = parsedTotal;
          break;
        }
      }
    }

    // A backend may report a stop even when the transport call itself
    // resolved. Never let that masquerade as a clean routing success or as
    // authorship evidence.
    const backendCancelled =
      result?.stopReason === "cancelled" || result?.stopReason === "prompt_stopped";
    const effectiveOk = ok && !backendCancelled;
    const rawErrorKind =
      typeof errorInfo?.errorKind === "string" ? errorInfo.errorKind : "";
    const effectiveErrorKind = effectiveOk
      ? null
      : backendCancelled
        ? "cancelled"
        : rawErrorKind || "backend_error";
    const verdictValue = result?.parsedVerdict?.verdict || null;
    const isVerdictRejected = effectiveOk && verdictValue === "REJECTED";
    const isVerdictAccepted = effectiveOk && verdictValue === "ACCEPTED";
    if (isVerdictRejected) {
      bucket.verdictRejections += 1;
    }

    if (effectiveOk) {
      bucket.succeeded += 1;
      for (const clearKey of new Set([dispatchKey, key])) {
        if (hasOwn(state.cooldowns, clearKey)) {
          delete state.cooldowns[clearKey];
        }
      }
    } else {
      bucket.failed += 1;
      const kind = effectiveErrorKind;
      if (kind === "quota_exhausted") bucket.quotaErrors += 1;
      else if (kind === "rate_limited") bucket.rateLimitErrors += 1;
      else if (kind === "auth_error") bucket.authErrors += 1;

      // A cancellation is not an environment/quota signal and must never
      // install a fresh cooldown (nor, above, clear an active one).
      if (errorInfo?.reportBeforeFallback && kind !== "cancelled") {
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
    const failureKind = effectiveErrorKind;
    const environmentFailure = Boolean(
      !effectiveOk && failureKind && NON_LOOP_ERROR_KINDS.has(failureKind)
    );

    if (!isReviewTurn && isWorkerPool && !backendCancelled) {
      if (!effectiveOk && !environmentFailure) {
        mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, (entry) => {
          entry.beta += 1;
          entry.samples += 1;
        });
      } else if (effectiveOk && scopeViolated) {
        mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, (entry) => {
          entry.beta += 1;
          entry.scopeViolations += 1;
          entry.samples += 1;
          if (hasValidDuration) updateRoutingEma(entry, dur, emaAlpha);
        });
      } else if (effectiveOk && !scopeViolated) {
        mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, (entry) => {
          entry.alpha += 1;
          entry.cleanRuns += 1;
          entry.samples += 1;
          if (hasValidDuration) updateRoutingEma(entry, dur, emaAlpha);
        });
      }
    }

    // Task attempt & rework tracking (when taskId is provided)
    let taskSummary = null;
    const rawTaskId =
      typeof args?.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : null;
    if (rawTaskId && rawTaskId !== "__proto__" && rawTaskId !== "prototype") {
      const task = sanitizeTaskRecord(
        hasOwn(state.tasks, rawTaskId) ? state.tasks[rawTaskId] : null,
        rawTaskId,
        now
      );
      // Historical tasks did not track implementation turns separately.
      task.implAttempts = Number.isFinite(task.implAttempts)
        ? task.implAttempts
        : Number.isFinite(task.attempts)
          ? task.attempts
          : 0;

      task.attempts += 1;
      if (!isReviewTurn) {
        task.implAttempts += 1;
        if (task.implAttempts > 1) {
          task.reworkAttempts += 1;
          bucket.reworkCalls += 1;
        }
      }
      if (isVerdictRejected) {
        task.verdictRejections += 1;
      }

      // End-to-end implementation duration: every non-review turn that was
      // not an environment/quota/auth/cancel failure contributes, including
      // scope-violating rework turns (they really did spend wall-clock time).
      // Invalid durations are never accumulated and permanently mark the
      // accumulator as unusable for effective-duration evidence.
      if (!isReviewTurn && !environmentFailure) {
        if (hasValidDuration) {
          task.implDurationMs += dur;
        } else {
          task.implDurationHasInvalid = true;
          task.implDurationValid = false;
        }
      }

      const pending = pendingRejectionOf(task);
      if (!isReviewTurn && pending && effectiveOk && !scopeViolated) {
        // A real rework after a review rejection is proof the reviewer was
        // correct. Only now do we penalize the authoring pool, and always the
        // pool that actually authored this task (not the retry backend). A
        // failed/rate-limited/timed-out retry leaves the pending rejection
        // untouched so the next clean implementation turn can still confirm it.
        mutateRoutingEntry(
          state,
          pending.authorTaskType || taskType,
          pending.authorPoolId,
          now,
          halfLifeMs,
          (entry) => {
            entry.beta += 1;
            entry.confirmedReworks += 1;
          }
        );
        task.pendingRejection = false;
      } else if (
        !isReviewTurn &&
        isWorkerPool &&
        effectiveOk &&
        !scopeViolated &&
        task.implAttempts > 1 &&
        typeof task.authorPoolId === "string" &&
        task.authorPoolId &&
        task.lastImplOutcomeWasEnvError !== true &&
        task.lastOutcomeWasEnvError !== true
      ) {
        // Controller-driven rework: the controller asked the same task to run
        // again without an explicit reviewer rejection (for example because a
        // prior attempt was abandoned or judged insufficient). This is weaker
        // evidence than a confirmed review rejection, so apply a lighter
        // 0.75 penalty to the pool that authored the previous attempt. A retry
        // after an environment/quota/auth/cancel failure is explicitly
        // excluded so backend outages never punish a healthy author.
        mutateRoutingEntry(
          state,
          typeof task.authorTaskType === "string" && task.authorTaskType
            ? task.authorTaskType
            : taskType,
          task.authorPoolId,
          now,
          halfLifeMs,
          (entry) => {
            entry.beta += 0.75;
            entry.directReworks += 1;
          }
        );
      }

      if (!isReviewTurn && isWorkerPool && effectiveOk && !scopeViolated) {
        // First/most-recent clean non-review worker turn that authored this
        // task. Failed or scope-violating turns must never steal authorship
        // from the real author.
        task.authorPoolId = poolId;
        task.authorTaskType = taskType;

        // Attribute the observed end-to-end task duration to the pool that
        // actually completed the work. A sample is recorded only when the
        // current turn's duration is valid AND every contributing duration on
        // the task was valid, so `-1`/`NaN` never inflate the evidence count.
        mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, (entry) => {
          if (hasValidDuration && task.implDurationValid !== false) {
            updateNullableEma(
              entry,
              task.implDurationMs,
              "avgEffectiveDurationMs",
              "effectiveDurationSamples",
              emaAlpha
            );
          }
        });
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
          // that the rejection reflected a real defect. Bind the rejection to
          // the reviewed author so a cross-pool retry cannot shift the blame.
          task.pendingRejection = {
            authorPoolId: task.authorPoolId,
            authorTaskType:
              typeof task.authorTaskType === "string" ? task.authorTaskType : null,
          };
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
      task.lastStatus = !effectiveOk
        ? backendCancelled
          ? "cancelled"
          : errorInfo?.errorKind || "failed"
        : verdictValue
          ? `verdict_${verdictValue.toLowerCase()}`
          : "completed";
      // Remember whether the last IMPLEMENTATION turn failed for an
      // environment-shaped reason. Review turns must never overwrite this:
      // a clean ACCEPTED review after an auth error does not make the follow-up
      // implementation retry a controller-driven rework.
      if (!isReviewTurn) {
        task.lastImplOutcomeWasEnvError = Boolean(environmentFailure);
        task.lastOutcomeWasEnvError = task.lastImplOutcomeWasEnvError;
      }
      task.updatedAt = new Date(now).toISOString();
      state.tasks[rawTaskId] = task;

      taskSummary = {
        taskId: task.taskId,
        attempt: task.attempts,
        implAttempts: task.implAttempts,
        reworkAttempts: task.reworkAttempts,
        verdictRejections: task.verdictRejections,
        lastStatus: task.lastStatus,
      };
    }

    // Token cost evidence belongs to the worker pool itself, independent of
    // task grouping. Standalone dsh_run/zcode_run calls without a taskId must
    // still feed avgTokens/tokenSamples. Missing/zero usage never records a
    // bogus zero-token sample.
    if (
      !isReviewTurn &&
      isWorkerPool &&
      effectiveOk &&
      !scopeViolated &&
      totalReportedTokens > 0
    ) {
      mutateRoutingEntry(state, taskType, poolId, now, halfLifeMs, (entry) => {
        updateNullableEma(entry, totalReportedTokens, "avgTokens", "tokenSamples", emaAlpha);
      });
    }

    // Programmatic loop detection (tracks execution error streaks and verdict rejection streaks
    // independently so successful rework turns do NOT erase a verdict REJECTED streak;
    // strictly excludes quota/rate-limit/auth/cancel errors).
    let loopStatus = null;
    const scopeKey = resolveLoopScopeKey(args);
    const errorLoopKey = `err|${scopeKey}`;
    const verdictLoopKey = `verdict|${scopeKey}`;

    if (!effectiveOk) {
      const kind = effectiveErrorKind;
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

    if (!state.orchestratedSessions || typeof state.orchestratedSessions !== "object") {
      state.orchestratedSessions = Object.create(null);
    }
    if (!Array.isArray(state.orchestratedSessions[day])) {
      state.orchestratedSessions[day] = [];
    }
    const sessionList = state.orchestratedSessions[day];
    const sessionSet = new Set(sessionList);
    const candidates = [
      result?.sessionId,
      result?.threadId,
      args?.sessionId,
      args?.threadId,
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const id = candidate.trim();
      if (!id || sessionSet.has(id)) continue;
      sessionSet.add(id);
      sessionList.push(id);
      if (sessionList.length > MAX_ORCHESTRATED_SESSION_IDS_PER_DAY) {
        const removed = sessionList.shift();
        if (removed !== undefined) sessionSet.delete(removed);
      }
    }

    this.prune(state, now);
    if (persist) this.writeState(state);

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
        const decayed = decayRoutingEntry(entry, now, halfLifeMs);
        // Internal state keeps full float precision; only public snapshots
        // round the duration/token averages for display. `null` keeps its
        // "never observed" meaning instead of masquerading as zero cost.
        poolSnapshot[poolId] = {
          ...decayed,
          avgDurationMs: Math.round(decayed.avgDurationMs),
          avgEffectiveDurationMs:
            decayed.avgEffectiveDurationMs == null
              ? null
              : Math.round(decayed.avgEffectiveDurationMs),
          avgTokens: decayed.avgTokens == null ? null : Math.round(decayed.avgTokens),
        };
      }
      snapshot[taskType] = poolSnapshot;
    }
    return snapshot;
  }

  /**
   * Aggregates today's dispatch counts by pool prefix. Unknown/custom model
   * keys are ignored, and corrupted daily buckets degrade to zero instead of
   * throwing.
   */
  getTodayCallsByPool(now = Date.now()) {
    return aggregateTodayCallsByPool(this.readState(), now);
  }

  getTodayOrchestratedSessionIds(now = Date.now()) {
    const day = localDateKey(now);
    const state = this.readState();
    const list = state.orchestratedSessions?.[day];
    return new Set(Array.isArray(list) ? list.filter((id) => typeof id === "string" && id) : []);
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
      .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));

    const recentTasks = Object.values(state.tasks)
      .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
      .slice(0, 10);

    return {
      metricsFile: this.metricsPath,
      date: day,
      totalCallsToday,
      reworkCallsToday,
      verdictRejectionsToday,
      todayByModel,
      todayCallsByPool: aggregateTodayCallsByPool(state, now),
      activeCooldowns: { ...state.cooldowns },
      routingStats: this.getRoutingStatsSnapshot(now, options),
      ...(activeLoops.length > 0 ? { activeLoops } : {}),
      ...(recentTasks.length > 0 ? { recentTasks } : {}),
    };
  }
}
