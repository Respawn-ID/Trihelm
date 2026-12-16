/**
 * Pure, dependency-free adaptive worker-pool recommender.
 *
 * Each worker pool owns a Beta(alpha, beta) success posterior. Telemetry
 * supplies time-decayed evidence; this module combines it with each pool's
 * prior and draws a Thompson sample to balance exploration (cold pools) with
 * exploitation (pools with a confident track record).
 */

import { evaluateCooldownMap, resolveModelKey } from "./telemetry.mjs";

export const WORKER_PROFILES = {
  dsh: {
    id: "dsh",
    tool: "dsh_run",
    capabilities: { largeContext: true, parallelPool: true },
    prior: { alpha: 2, beta: 1 },
    costWeight: 1.0,
  },
  zcode: {
    id: "zcode",
    tool: "zcode_run",
    capabilities: { largeContext: true, parallelPool: true },
    prior: { alpha: 2, beta: 1 },
    costWeight: 1.0,
  },
  cc: {
    id: "cc",
    tool: "cc_run",
    capabilities: { largeContext: true, parallelPool: true },
    prior: { alpha: 2, beta: 1 },
    costWeight: 1.0,
  },
};

/**
 * Runtime routing preferences. Weights are applied to the quality posterior,
 * effective speed, and relative cost respectively. The quality term always
 * gates the speed/cost bonuses (see `buildCandidates`), so an unreliable pool
 * can never buy its way to the top just by being fast or cheap.
 */
export const VALID_PREFERENCES = ["balanced", "quality", "fast", "economy"];

export const PREFERENCE_PROFILES = {
  balanced: { quality: 0.72, speed: 0.18, cost: 0.10 },
  quality: { quality: 0.88, speed: 0.08, cost: 0.04 },
  fast: { quality: 0.55, speed: 0.35, cost: 0.10 },
  economy: { quality: 0.60, speed: 0.10, cost: 0.30 },
};

const PREFERENCE_SET = new Set(VALID_PREFERENCES);

/**
 * Normalizes a runtime preference. Invalid values degrade to `balanced` by
 * default; `strict` surfaces a typed error at the MCP boundary instead.
 */
export function normalizePreference(raw, { strict = false } = {}) {
  // Omitted keeps the backwards-compatible default; an explicit `null` under
  // strict mode is a caller bug and must fail fast instead of silently
  // degrading to `balanced`.
  if (raw === undefined) return "balanced";
  if (raw === null) {
    if (strict) {
      throw new Error(
        `Invalid preference: null. Expected one of: ${VALID_PREFERENCES.join(", ")}`
      );
    }
    return "balanced";
  }
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (PREFERENCE_SET.has(normalized)) return normalized;
    if (strict) {
      throw new Error(
        `Invalid preference: ${raw}. Expected one of: ${VALID_PREFERENCES.join(", ")}`
      );
    }
    return "balanced";
  }
  if (strict) {
    const label =
      typeof raw === "number" || typeof raw === "boolean" ? String(raw) : typeof raw;
    throw new Error(
      `Invalid preference: ${label}. Expected one of: ${VALID_PREFERENCES.join(", ")}`
    );
  }
  return "balanced";
}

function positiveFiniteOrNull(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Resolves optional positive-finite environment overrides on top of the base
 * worker profiles. Invalid/zero/negative values are ignored completely so a
 * typo can never disable a pool or corrupt scoring.
 */
export function resolveWorkerProfiles(baseProfiles = WORKER_PROFILES, env = process.env) {
  const source = baseProfiles && typeof baseProfiles === "object" ? baseProfiles : {};
  const environment = env && typeof env === "object" ? env : {};
  const resolved = {};
  for (const [poolId, profile] of Object.entries(source)) {
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) continue;
    const id =
      typeof profile.id === "string" && profile.id ? profile.id : String(poolId);
    const next = {
      ...profile,
      capabilities: { ...(profile.capabilities || {}) },
      prior: { ...(profile.prior || {}) },
      costWeight: positiveFiniteOrNull(profile.costWeight) ?? 1.0,
    };
    const envPrefix = id.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    const costOverride = positiveFiniteOrNull(environment[`${envPrefix}_COST_WEIGHT`]);
    if (costOverride != null) next.costWeight = costOverride;
    const softBudgetOverride = positiveFiniteOrNull(
      environment[`${envPrefix}_DAILY_SOFT_CALLS`]
    );
    if (softBudgetOverride != null) {
      next.softBudget = softBudgetOverride;
      next.dailySoftCalls = softBudgetOverride;
    }
    resolved[poolId] = next;
  }
  return resolved;
}

export const ROUTING_HALF_LIFE_DAYS = 14;
export const LARGE_CONTEXT_BOOST = 0.12;
export const ADAPTIVE_TASK_TYPES = [
  "feature",
  "bugfix",
  "test",
  "refactor",
  "large_context",
  "general",
];

export const REVIEW_ROUTING_REASON =
  "Review turns follow cross-family verification rules rather than worker-pool Thompson Sampling.";

const DEFAULT_MAX_SAMPLE_ATTEMPTS = 1_000;

function clampShape(value, fallback = 1) {
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function uniform(rng) {
  let value;
  try {
    value = Number(rng());
  } catch {
    value = 0.5;
  }
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1 - Number.EPSILON, Math.max(Number.EPSILON, value));
}

function clampOpenUnit(value) {
  if (!Number.isFinite(value)) return 0.5;
  if (value <= 0) return Number.MIN_VALUE;
  if (value >= 1) return 1 - Number.EPSILON;
  return value;
}

function nextAttempt(state) {
  if (!state || state.attempts >= state.maxAttempts) return false;
  state.attempts += 1;
  return true;
}

function sampleStandardNormal(rng, state) {
  // Box-Muller consumed through the shared attempt budget so an adversarial
  // rng can never spin one draw forever.
  if (!nextAttempt(state)) return 0;
  const u1 = uniform(rng);
  if (!nextAttempt(state)) return 0;
  const u2 = uniform(rng);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function sampleGamma(shape, rng, state) {
  const a = clampShape(shape);
  if (a < 1) {
    // Boost shape < 1 using the standard Gamma identity.
    const boosted = sampleGamma(a + 1, rng, state);
    return boosted * Math.pow(uniform(rng), 1 / a);
  }
  const d = a - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (nextAttempt(state)) {
    let x;
    let v;
    do {
      x = sampleStandardNormal(rng, state);
      v = 1 + c * x;
      if (state.attempts >= state.maxAttempts) return d;
    } while (v <= 0);
    v = v * v * v;
    if (!nextAttempt(state)) return d;
    const u = uniform(rng);
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  // Numerically pathological RNGs still get a finite, sane value.
  return d;
}

/**
 * Draws log(Gamma(shape, 1)) using the exact Gamma identity in log space.
 *
 * For shape >= 1 the Marsaglia-Tsang sampler already produces Gamma(shape, 1).
 * For shape < 1 we use the standard boost identity
 * `Gamma(shape) = Gamma(shape + 1) * U^(1 / shape)`, so working with
 * `log(Gamma(shape + 1)) + log(U) / shape` avoids the underflow that would
 * otherwise collapse tiny shapes.
 */
function sampleLogGamma(shape, rng, state) {
  const a = clampShape(shape);
  if (a >= 1) {
    const g = sampleGamma(a, rng, state);
    return Math.log(Math.max(g, Number.MIN_VALUE));
  }
  const g = sampleGamma(a + 1, rng, state);
  const u = clampOpenUnit(rng());
  return Math.log(Math.max(g, Number.MIN_VALUE)) + Math.log(u) / a;
}

/**
 * Stable Beta sampler for shapes below one. Working in log space keeps tiny
 * positive shapes from both underflowing to zero and collapsing the ratio to
 * the 0/0 fallback of 0.5.
 */
function sampleSmallShapeBeta(alpha, beta, rng, state) {
  const logX = sampleLogGamma(alpha, rng, state);
  const logY = sampleLogGamma(beta, rng, state);
  const diff = logY - logX;
  if (Number.isNaN(diff)) return 0.5;
  if (diff > 700) return 0;
  if (diff < -700) return 1;
  const value = 1 / (1 + Math.exp(diff));
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;
}

/**
 * Marsaglia-Tsang Gamma sampler composed into a Beta sampler. `rng` is
 * injectable so tests can use a deterministic seeded generator, and
 * `maxAttempts` (number or `{ maxAttempts }`) bounds every retry loop.
 */
export function sampleBeta(alpha, beta, rng = Math.random, options = {}) {
  const a = clampShape(alpha);
  const b = clampShape(beta);
  const opts = typeof options === "number" ? { maxAttempts: options } : options || {};
  const parsedMax = Number(opts.maxAttempts);
  const maxAttempts =
    Number.isFinite(parsedMax) && parsedMax > 0
      ? Math.floor(parsedMax)
      : DEFAULT_MAX_SAMPLE_ATTEMPTS;
  const state = { attempts: 0, maxAttempts };
  if (a < 1 || b < 1) return sampleSmallShapeBeta(a, b, rng, state);

  const ga = sampleGamma(a, rng, state);
  const gb = sampleGamma(b, rng, state);
  const total = ga + gb;
  if (!Number.isFinite(total) || total <= 0) return 0.5;
  const value = ga / total;
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;
}

export function classifyMaturity(samples) {
  const count = Number(samples);
  const safe = Number.isFinite(count) && count > 0 ? count : 0;
  if (safe < 5) return "cold_start";
  if (safe < 15) return "warming";
  return "confident";
}

function nonNegative(value) {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Reads a finite numeric observation without ever invoking user-controlled
 * `toString`/`valueOf` hooks on persisted objects.
 */
function finiteNumberOrNull(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function readEffectiveStats(routingStats, taskType, poolId) {
  const exact = routingStats?.[taskType]?.[poolId];
  const general = taskType !== "general" ? routingStats?.general?.[poolId] : null;
  const observationEntry =
    exact && typeof exact === "object"
      ? exact
      : general && typeof general === "object"
        ? general
        : null;
  const exactSamples = nonNegative(exact?.samples);
  if (exactSamples > 0) {
    const alpha = nonNegative(exact?.alpha);
    const beta = nonNegative(exact?.beta);
    return {
      alpha,
      beta,
      rawSamples: exactSamples,
      effectiveSamples: alpha + beta,
      source: "exact",
      entry: exact,
      observationEntry,
    };
  }
  if (taskType !== "general") {
    const generalSamples = nonNegative(general?.samples);
    if (generalSamples > 0) {
      const alpha = nonNegative(general?.alpha) * 0.3;
      const beta = nonNegative(general?.beta) * 0.3;
      return {
        alpha,
        beta,
        rawSamples: generalSamples,
        effectiveSamples: alpha + beta,
        source: "general_fallback",
        entry: general,
        observationEntry,
      };
    }
  }
  return {
    alpha: 0,
    beta: 0,
    rawSamples: 0,
    effectiveSamples: 0,
    source: "prior",
    entry: null,
    observationEntry,
  };
}

const COLD_START_SPEED_SCORE = 0.5;
const COLD_START_MIN_DURATION_SAMPLES = 3;
const MAX_BUDGET_PRESSURE = 5.0;

/**
 * Uses the end-to-end effective duration when it has observations, otherwise
 * falls back to the v1.7 single-turn duration. A zero/negative duration is
 * treated as unusable (neutral speed) rather than infinitely fast.
 */
function resolveDurationEvidence(entry) {
  if (!entry || typeof entry !== "object") {
    return { durationMs: null, samples: 0, source: null };
  }
  const effectiveSamples = nonNegative(entry.effectiveDurationSamples);
  if (effectiveSamples > 0) {
    return {
      durationMs: finiteNumberOrNull(entry.avgEffectiveDurationMs),
      samples: effectiveSamples,
      source: "effective",
    };
  }
  const samples = nonNegative(entry.durationSamples);
  if (samples > 0) {
    return {
      durationMs: finiteNumberOrNull(entry.avgDurationMs),
      samples,
      source: "raw",
    };
  }
  return { durationMs: null, samples: 0, source: null };
}

function resolveTokenEvidence(entry) {
  if (!entry || typeof entry !== "object") return { avgTokens: null, samples: 0 };
  const samples = nonNegative(entry.tokenSamples);
  const average = finiteNumberOrNull(entry.avgTokens);
  if (samples > 0 && average != null && average > 0) {
    return { avgTokens: average, samples };
  }
  return { avgTokens: null, samples: 0 };
}

function geometricMean(values) {
  const positive = values.filter((value) => Number.isFinite(value) && value > 0);
  if (positive.length === 0) return null;
  let logSum = 0;
  for (const value of positive) logSum += Math.log(value);
  const result = Math.exp(logSum / positive.length);
  return Number.isFinite(result) && result > 0 ? result : null;
}

function resolveBudgetPressure(todayCalls, softBudget) {
  const budget = positiveFiniteOrNull(softBudget);
  if (budget == null) return 1.0;
  const calls = nonNegative(todayCalls);
  const threshold = 0.8 * budget;
  if (calls <= threshold) return 1.0;
  const pressure =
    1 + 2 * Math.max(0, (calls - threshold) / (0.2 * budget));
  return Math.min(MAX_BUDGET_PRESSURE, pressure);
}

function defaultDispatchKey(profile, poolId) {
  const tool = profile?.tool || `${poolId}_run`;
  try {
    return resolveModelKey(tool, {});
  } catch {
    return `${poolId}:default-${poolId}`;
  }
}

/**
 * Exact cooldown matching. A cooldown scoped to a custom model (for example
 * `dsh:provider/custom`) must never hide the healthy default route, while a
 * key-only entry (`dsh:default-dsh` without `entry.backend`) still blocks.
 *
 * Matching mirrors `TelemetryStore.checkCooldown` exactly: the default
 * dispatch key is evaluated directly, so mismatched `entry.backend` metadata
 * on a persisted entry can never make the router disagree with dispatch.
 */
function findBlockingCooldown(activeCooldowns, poolId, profile, now) {
  if (!activeCooldowns || typeof activeCooldowns !== "object") return null;
  const defaultKey = defaultDispatchKey(profile, poolId);
  const evaluated = evaluateCooldownMap(activeCooldowns, defaultKey, now);
  if (!evaluated.active || !evaluated.blocksDispatch) return null;
  return { key: defaultKey, entry: evaluated.entry };
}

function buildCandidates({
  taskType,
  routingStats,
  poolStates,
  activeCooldowns,
  profiles,
  rng,
  now,
  preference = "balanced",
  todayCallsByPool = {},
  softBudgets = {},
}) {
  const weights = PREFERENCE_PROFILES[preference] || PREFERENCE_PROFILES.balanced;
  const candidates = [];
  for (const [poolId, profile] of Object.entries(profiles || {})) {
    if (!profile || typeof profile !== "object") continue;
    const id = profile.id || poolId;
    const pool = poolStates?.[id] || {};
    const available = pool.available !== false;
    const cooldown = findBlockingCooldown(activeCooldowns, id, profile, now);
    const cooldownBlocked = Boolean(cooldown);
    const maxConcurrency = Number(pool.maxConcurrency);
    const busyWorkers = Number(pool.busyWorkers);
    const saturated =
      Number.isFinite(maxConcurrency) &&
      maxConcurrency > 0 &&
      Number.isFinite(busyWorkers) &&
      busyWorkers >= maxConcurrency;

    const stats = readEffectiveStats(routingStats, taskType, id);
    const prior = profile.prior || {};
    const priorAlpha = clampShape(prior.alpha);
    const priorBeta = clampShape(prior.beta);
    const posteriorAlpha = priorAlpha + stats.alpha;
    const posteriorBeta = priorBeta + stats.beta;
    const expectedSuccessRate = Math.min(
      1,
      Math.max(0, posteriorAlpha / (posteriorAlpha + posteriorBeta))
    );
    // Dimension 1 · quality: existing Beta Thompson sample.
    const thompsonScore = sampleBeta(posteriorAlpha, posteriorBeta, rng);

    let capabilityBoost = 0;
    if (taskType === "large_context" && profile.capabilities?.largeContext) {
      capabilityBoost = LARGE_CONTEXT_BOOST;
    }

    const observation = stats.observationEntry;
    const durationEvidence = resolveDurationEvidence(observation);
    const tokenEvidence = resolveTokenEvidence(observation);
    const costWeight = positiveFiniteOrNull(profile.costWeight) ?? 1.0;
    const softBudget =
      positiveFiniteOrNull(softBudgets?.[id]) ??
      positiveFiniteOrNull(profile.softBudget) ??
      positiveFiniteOrNull(profile.dailySoftCalls);
    const todayCalls = nonNegative(todayCallsByPool?.[id]);
    const budgetPressure = resolveBudgetPressure(todayCalls, softBudget);
    const confirmedReworks = nonNegative(observation?.confirmedReworks);
    const directReworks = nonNegative(observation?.directReworks);
    const reworkRate =
      stats.rawSamples > 0
        ? Math.min(1, (confirmedReworks + directReworks) / stats.rawSamples)
        : 0;
    const rawDurationSamples = nonNegative(observation?.durationSamples);
    const rawDurationAverage = finiteNumberOrNull(observation?.avgDurationMs);
    const effectiveDurationSamples = nonNegative(observation?.effectiveDurationSamples);
    const effectiveDurationAverage = finiteNumberOrNull(
      observation?.avgEffectiveDurationMs
    );

    const eligible = available && !cooldownBlocked;
    const effectiveSamples = stats.effectiveSamples;
    candidates.push({
      poolId: id,
      tool: profile.tool || `${id}_run`,
      available,
      cooldownBlocked,
      saturated,
      eligible,
      dispatchable: eligible && !saturated,
      samples: stats.rawSamples,
      rawSamples: stats.rawSamples,
      effectiveSamples:
        Number.isFinite(effectiveSamples) && effectiveSamples > 0
          ? Math.round(effectiveSamples * 1000) / 1000
          : 0,
      usedGeneralFallback: stats.source === "general_fallback",
      maturity: classifyMaturity(effectiveSamples),
      statsSource: stats.source,
      priorAlpha,
      priorBeta,
      effectiveAlpha: stats.alpha,
      effectiveBeta: stats.beta,
      expectedSuccessRate,
      thompsonScore,
      capabilityBoost,
      preference,
      score: 0,
      breakdown: {
        quality: thompsonScore,
        speed: COLD_START_SPEED_SCORE,
        cost: 0.5,
        capabilityBoost,
      },
      metrics: {
        expectedSuccessRate,
        avgDurationMs:
          rawDurationSamples > 0 && Number.isFinite(rawDurationAverage)
            ? rawDurationAverage
            : null,
        avgEffectiveDurationMs:
          effectiveDurationSamples > 0 && Number.isFinite(effectiveDurationAverage)
            ? effectiveDurationAverage
            : null,
        reworkRate,
        costWeight,
        budgetPressure,
        usedTokenCost: false,
      },
      recommended: false,
      // Private scoring scratch fields, removed after the composite is built.
      _durationMs: durationEvidence.durationMs,
      _speedSamples: durationEvidence.samples,
      _rawEffectiveSamples: effectiveSamples,
      _tokenAverage: tokenEvidence.avgTokens,
      _tokenSamples: tokenEvidence.samples,
      _costWeight: costWeight,
      _budgetPressure: budgetPressure,
      _speed: COLD_START_SPEED_SCORE,
      _cost: 0.5,
    });
  }

  // -------------------------------------------------------------------
  // Dimension 2 · effective speed. A pool needs at least three duration
  // observations and at least three UNROUNDED effective quality samples before
  // it can be rewarded or punished for speed. The display-rounded
  // `effectiveSamples` must never gate scoring: 2.9999 rounds to 3 but is not
  // three observations. The reference is computed only across eligible
  // measured candidates; if fewer than two are eligible, every candidate stays
  // neutral instead of borrowing an unavailable peer's duration.
  // -------------------------------------------------------------------
  const measured = candidates.filter(
    (candidate) =>
      candidate._speedSamples >= COLD_START_MIN_DURATION_SAMPLES &&
      Number.isFinite(candidate._rawEffectiveSamples) &&
      candidate._rawEffectiveSamples >= COLD_START_MIN_DURATION_SAMPLES &&
      Number.isFinite(candidate._durationMs) &&
      candidate._durationMs > 0
  );
  const eligibleMeasured = measured.filter((candidate) => candidate.eligible);
  const speedReference =
    eligibleMeasured.length >= 2
      ? geometricMean(eligibleMeasured.map((candidate) => candidate._durationMs))
      : null;
  if (speedReference != null) {
    for (const candidate of eligibleMeasured) {
      candidate._speed = 1 / (1 + Math.pow(candidate._durationMs / speedReference, 1.5));
    }
  }

  // -------------------------------------------------------------------
  // Dimension 3 · relative cost. Soft daily budgets act as a primal-dual
  // pressure signal; token ratios are only used when EVERY reference pool
  // reports tokens, so non-reporting backends are never treated as free.
  // -------------------------------------------------------------------
  const eligibleCandidates = candidates.filter((candidate) => candidate.eligible);
  const costReferenceSet =
    eligibleCandidates.length > 0 ? eligibleCandidates : candidates;
  const allTokensReported =
    costReferenceSet.length > 0 &&
    costReferenceSet.every(
      (candidate) =>
        candidate._tokenSamples >= COLD_START_MIN_DURATION_SAMPLES &&
        candidate._tokenAverage != null &&
        candidate._tokenAverage > 0
    );
  const tokenReference = allTokensReported
    ? geometricMean(costReferenceSet.map((candidate) => candidate._tokenAverage))
    : null;
  const useTokenCost = allTokensReported && tokenReference != null;
  // Work entirely in log space. Multiplying huge-but-finite weights (for
  // example 1.7e308) by budget pressure overflows to Infinity and would
  // collapse every cost score to neutral 0.5; adding logs stays finite.
  for (const candidate of candidates) {
    let tokenFactor = 1.0;
    let tokenFactorApplied = false;
    if (
      useTokenCost &&
      candidate._tokenAverage != null &&
      candidate._tokenAverage > 0 &&
      tokenReference != null
    ) {
      tokenFactor = Math.min(2, Math.max(0.5, candidate._tokenAverage / tokenReference));
      tokenFactorApplied = true;
    }
    const costWeight = positiveFiniteOrNull(candidate._costWeight) ?? 1.0;
    const budgetPressure = positiveFiniteOrNull(candidate._budgetPressure) ?? 1.0;
    const safeTokenFactor = positiveFiniteOrNull(tokenFactor) ?? 1.0;
    const logCost =
      Math.log(costWeight) + Math.log(budgetPressure) + Math.log(safeTokenFactor);
    candidate._tokenFactor = safeTokenFactor;
    candidate._tokenFactorApplied = tokenFactorApplied;
    candidate._logCost = Number.isFinite(logCost) ? logCost : 0;
  }
  const meanLogCost =
    costReferenceSet.length > 0
      ? costReferenceSet.reduce((sum, candidate) => sum + candidate._logCost, 0) /
        costReferenceSet.length
      : 0;
  for (const candidate of candidates) {
    const rawDelta = candidate._logCost - meanLogCost;
    const delta = Number.isFinite(rawDelta)
      ? Math.min(700, Math.max(-700, rawDelta))
      : 0;
    const exponential = Math.exp(delta);
    candidate._cost = Number.isFinite(exponential)
      ? 1 / (1 + exponential)
      : delta > 0
        ? 0
        : 1;
  }

  // -------------------------------------------------------------------
  // Quality-modulated composite: speed and cost bonuses are multiplied by
  // quality, so a fast/cheap but unreliable pool can never beat a reliable
  // one. Capability boost stays additive and is clipped to [0, 1].
  // -------------------------------------------------------------------
  for (const candidate of candidates) {
    const quality = candidate.thompsonScore;
    const speed = candidate._speed;
    const cost = candidate._cost;
    const raw =
      weights.quality * quality +
      quality * (weights.speed * speed + weights.cost * cost) +
      candidate.capabilityBoost;
    candidate.score = Math.min(1, Math.max(0, raw));
    candidate.breakdown = {
      quality,
      speed,
      cost,
      capabilityBoost: candidate.capabilityBoost,
    };
    // Per-candidate truth: only mark token cost when THIS candidate actually
    // contributed token data to the applied factor.
    candidate.metrics.usedTokenCost = candidate._tokenFactorApplied === true;
    delete candidate._durationMs;
    delete candidate._speedSamples;
    delete candidate._rawEffectiveSamples;
    delete candidate._tokenAverage;
    delete candidate._tokenSamples;
    delete candidate._costWeight;
    delete candidate._budgetPressure;
    delete candidate._tokenFactor;
    delete candidate._tokenFactorApplied;
    delete candidate._logCost;
    delete candidate._speed;
    delete candidate._cost;
  }

  candidates.sort((a, b) => {
    if (a.dispatchable !== b.dispatchable) return a.dispatchable ? -1 : 1;
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return String(a.poolId).localeCompare(String(b.poolId));
  });
  return candidates;
}

function byUnconstrainedScore(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  return String(a.poolId).localeCompare(String(b.poolId));
}

function constraintName(candidate) {
  if (!candidate.available) return `${candidate.poolId} unavailable`;
  if (candidate.cooldownBlocked) return `${candidate.poolId} cooldown`;
  if (candidate.saturated) return `${candidate.poolId} saturated`;
  return `${candidate.poolId} constrained`;
}

function buildReason({ selected, candidates, taskType, allSaturated, displaced }) {
  const id = selected.poolId;
  const pct = Math.round(selected.expectedSuccessRate * 100);
  if (allSaturated) {
    return `fallback due to saturation: every available pool is at max concurrency; selected ${id} for ${taskType} (queued fallback)`;
  }
  const constrained = candidates.filter(
    (c) => c.poolId !== selected.poolId && (!c.eligible || c.saturated)
  );
  if (displaced && constrained.length > 0) {
    const names = constrained.map(constraintName).join(", ");
    return `fallback due to constraints (${names}); selected ${id} for ${taskType}`;
  }
  if (selected.maturity === "cold_start") {
    const basis =
      selected.effectiveSamples > 0
        ? `${selected.effectiveSamples} effective sample(s)`
        : "no samples";
    return `cold start exploration: ${id} has ${basis} for ${taskType}; Thompson sample ${pct}% expected success`;
  }
  if (taskType === "large_context" && selected.capabilityBoost > 0) {
    return `confident performance: ${id} has ${selected.effectiveSamples} effective samples (${pct}% expected success) with large_context capability boost and idle slots`;
  }
  return `confident performance: ${id} has ${selected.effectiveSamples} effective samples (${pct}% expected success) with idle slots for ${taskType}`;
}

function reviewRoutingAdvisory(preference = "balanced") {
  return {
    taskType: "review",
    adaptive: false,
    recommendedPool: null,
    recommendedTool: null,
    mode: "not_applicable",
    allSaturated: false,
    preference,
    reason: REVIEW_ROUTING_REASON,
    candidates: [],
  };
}

/**
 * Recommend a worker pool for the given task type. `review` is intentionally
 * not an adaptive worker-pool category: reviews follow cross-family
 * verification rules and return an explicit advisory instead.
 */
export function recommendWorkerPool({
  taskType = "general",
  routingStats = {},
  poolStates = {},
  activeCooldowns = {},
  profiles = WORKER_PROFILES,
  rng = Math.random,
  now = Date.now(),
  preference = "balanced",
  todayCallsByPool = {},
  softBudgets = {},
} = {}) {
  const normalizedTaskType =
    typeof taskType === "string" && taskType.trim()
      ? taskType.trim().toLowerCase()
      : "general";
  const normalizedPreference = normalizePreference(preference);
  if (normalizedTaskType === "review") {
    return reviewRoutingAdvisory(normalizedPreference);
  }

  const candidates = buildCandidates({
    taskType: normalizedTaskType,
    routingStats,
    poolStates,
    activeCooldowns,
    profiles,
    rng,
    now,
    preference: normalizedPreference,
    todayCallsByPool,
    softBudgets,
  });

  if (candidates.length === 0) {
    return {
      taskType: normalizedTaskType,
      adaptive: true,
      recommendedPool: null,
      recommendedTool: null,
      mode: "unavailable",
      allSaturated: false,
      preference: normalizedPreference,
      reason: `no worker profiles registered for ${normalizedTaskType}`,
      candidates: [],
    };
  }

  const available = candidates.filter((c) => c.eligible);
  if (available.length === 0) {
    return {
      taskType: normalizedTaskType,
      adaptive: true,
      recommendedPool: null,
      recommendedTool: null,
      mode: "unavailable",
      allSaturated: false,
      preference: normalizedPreference,
      reason: `unavailable: no dispatch-capable worker pool for ${normalizedTaskType} (cooldowns/unavailable)`,
      candidates,
    };
  }

  // 1. Pick the best candidate by the multi-objective composite score.
  const preferred = [...candidates].sort(byUnconstrainedScore)[0];
  // 2. Apply availability/cooldown/saturation constraints.
  let selected = null;
  if (preferred.eligible && !preferred.saturated) {
    selected = preferred;
  } else {
    const idle = available.filter((c) => !c.saturated).sort(byUnconstrainedScore);
    selected = idle[0] || [...available].sort(byUnconstrainedScore)[0];
  }
  selected.recommended = true;

  const allSaturated = available.every((c) => c.saturated);
  const displaced = selected.poolId !== preferred.poolId;
  const mode = allSaturated || displaced
    ? "fallback"
    : selected.maturity === "cold_start"
      ? "explore"
      : "exploit";

  return {
    taskType: normalizedTaskType,
    adaptive: true,
    recommendedPool: selected.poolId,
    recommendedTool: selected.tool,
    preferredPool: preferred.poolId,
    mode,
    allSaturated,
    preference: normalizedPreference,
    reason: buildReason({
      selected,
      candidates,
      taskType: normalizedTaskType,
      allSaturated,
      displaced,
    }),
    candidates,
  };
}

/**
 * Build the `orchestrator_status.routing` payload. The byTaskType map always
 * exposes the six adaptive dispatch task types; `activeRecommendation` is only
 * included when the caller supplied a concrete taskType (including `review`,
 * which returns a non-adaptive advisory).
 */
export function buildRoutingOverview({
  routingStats = {},
  poolStates = {},
  activeCooldowns = {},
  taskType = null,
  profiles = WORKER_PROFILES,
  rng = Math.random,
  now = Date.now(),
  preference = "balanced",
  todayCallsByPool = {},
  softBudgets = {},
} = {}) {
  const normalizedPreference = normalizePreference(preference);
  const byTaskType = {};
  for (const key of ADAPTIVE_TASK_TYPES) {
    byTaskType[key] = recommendWorkerPool({
      taskType: key,
      routingStats,
      poolStates,
      activeCooldowns,
      profiles,
      rng,
      now,
      preference: normalizedPreference,
      todayCallsByPool,
      softBudgets,
    });
  }

  return {
    algorithm: "thompson_sampling_beta_decay",
    scoringModel: "quality_modulated_multi_objective",
    halfLifeDays: ROUTING_HALF_LIFE_DAYS,
    adaptiveTaskTypes: ADAPTIVE_TASK_TYPES,
    preference: normalizedPreference,
    ...(taskType
      ? {
          activeRecommendation: recommendWorkerPool({
            taskType,
            routingStats,
            poolStates,
            activeCooldowns,
            profiles,
            rng,
            now,
            preference: normalizedPreference,
            todayCallsByPool,
            softBudgets,
          }),
        }
      : {}),
    byTaskType,
  };
}
