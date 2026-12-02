/**
 * Pure, dependency-free adaptive worker-pool recommender.
 *
 * Each worker pool owns a Beta(alpha, beta) success posterior. Telemetry
 * supplies time-decayed evidence; this module combines it with each pool's
 * prior and draws a Thompson sample to balance exploration (cold pools) with
 * exploitation (pools with a confident track record).
 */

import { evaluateCooldownEntry, resolveModelKey } from "./telemetry.mjs";

export const WORKER_PROFILES = {
  dsh: {
    id: "dsh",
    tool: "dsh_run",
    capabilities: { largeContext: false, parallelPool: true },
    prior: { alpha: 2, beta: 1 },
  },
  zcode: {
    id: "zcode",
    tool: "zcode_run",
    capabilities: { largeContext: true, parallelPool: true },
    prior: { alpha: 2, beta: 1 },
  },
};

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
const LANCZOS_COEFFICIENTS = [
  676.5203681218851,
  -1259.1392167224028,
  771.3234287776531,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.984369578019572e-6,
  1.5056327351493116e-7,
];

function logGamma(z) {
  if (!Number.isFinite(z) || z <= 0) return 0;
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  let x = z - 1;
  let a = 0.99999999999980993;
  for (let i = 0; i < LANCZOS_COEFFICIENTS.length; i += 1) {
    a += LANCZOS_COEFFICIENTS[i] / (x + i + 1);
  }
  const t = x + LANCZOS_COEFFICIENTS.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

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
 * Stable Beta sampler for shapes below one. Working in log space keeps tiny
 * positive shapes from both underflowing to zero and collapsing the ratio to
 * the 0/0 fallback of 0.5.
 */
function sampleSmallShapeBeta(alpha, beta, rng) {
  const u1 = uniform(rng);
  const u2 = uniform(rng);
  const logX = logGamma(alpha + 1) + Math.log(u1) / alpha;
  const logY = logGamma(beta + 1) + Math.log(u2) / beta;
  const diff = logY - logX;
  let value;
  if (!Number.isFinite(diff)) {
    value = 0.5;
  } else if (diff >= 0) {
    const expNeg = Math.exp(-diff);
    value = expNeg / (1 + expNeg);
  } else {
    value = 1 / (1 + Math.exp(diff));
  }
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
  if (a < 1 || b < 1) return sampleSmallShapeBeta(a, b, rng);

  const opts = typeof options === "number" ? { maxAttempts: options } : options || {};
  const parsedMax = Number(opts.maxAttempts);
  const maxAttempts =
    Number.isFinite(parsedMax) && parsedMax > 0
      ? Math.floor(parsedMax)
      : DEFAULT_MAX_SAMPLE_ATTEMPTS;
  const state = { attempts: 0, maxAttempts };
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

function readEffectiveStats(routingStats, taskType, poolId) {
  const exact = routingStats?.[taskType]?.[poolId];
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
    };
  }
  if (taskType !== "general") {
    const general = routingStats?.general?.[poolId];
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
      };
    }
  }
  return { alpha: 0, beta: 0, rawSamples: 0, effectiveSamples: 0, source: "prior" };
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
 */
function findBlockingCooldown(activeCooldowns, poolId, profile, now) {
  if (!activeCooldowns || typeof activeCooldowns !== "object") return null;
  const defaultKey = defaultDispatchKey(profile, poolId);
  for (const [key, entry] of Object.entries(activeCooldowns)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const evaluated = evaluateCooldownEntry(entry, now);
    if (!evaluated.active || !evaluated.blocksDispatch) continue;
    const hasBackend =
      typeof entry.backend === "string" && entry.backend.trim() ? entry.backend.trim() : null;
    if (hasBackend && hasBackend !== poolId) continue;
    // Only the default dispatch key blocks the default route. Key-only
    // entries (no `entry.backend`) match by key, so a cooldown scoped to a
    // custom model can never hide a healthy default route.
    if (key === defaultKey) return { key, entry };
  }
  return null;
}

function buildCandidates({
  taskType,
  routingStats,
  poolStates,
  activeCooldowns,
  profiles,
  rng,
  now,
}) {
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
    const expectedSuccessRate = posteriorAlpha / (posteriorAlpha + posteriorBeta);
    const thompsonScore = sampleBeta(posteriorAlpha, posteriorBeta, rng);

    let capabilityBoost = 0;
    if (taskType === "large_context" && profile.capabilities?.largeContext) {
      capabilityBoost = LARGE_CONTEXT_BOOST;
    }
    // Saturation is a dispatch constraint, not a quality signal. Keep the
    // unconstrained score clean so displacement can be reported accurately.
    const score = Math.min(1, thompsonScore + capabilityBoost);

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
      expectedSuccessRate: Math.min(1, Math.max(0, expectedSuccessRate)),
      thompsonScore,
      capabilityBoost,
      score,
      recommended: false,
    });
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

function reviewRoutingAdvisory() {
  return {
    taskType: "review",
    adaptive: false,
    recommendedPool: null,
    recommendedTool: null,
    mode: "not_applicable",
    allSaturated: false,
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
} = {}) {
  const normalizedTaskType =
    typeof taskType === "string" && taskType.trim()
      ? taskType.trim().toLowerCase()
      : "general";
  if (normalizedTaskType === "review") return reviewRoutingAdvisory();

  const candidates = buildCandidates({
    taskType: normalizedTaskType,
    routingStats,
    poolStates,
    activeCooldowns,
    profiles,
    rng,
    now,
  });

  if (candidates.length === 0) {
    return {
      taskType: normalizedTaskType,
      adaptive: true,
      recommendedPool: null,
      recommendedTool: null,
      mode: "unavailable",
      allSaturated: false,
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
      reason: `unavailable: no dispatch-capable worker pool for ${normalizedTaskType} (cooldowns/unavailable)`,
      candidates,
    };
  }

  // 1. Pick the best candidate solely by quality.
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
} = {}) {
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
    });
  }

  return {
    algorithm: "thompson_sampling_beta_decay",
    halfLifeDays: ROUTING_HALF_LIFE_DAYS,
    adaptiveTaskTypes: ADAPTIVE_TASK_TYPES,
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
          }),
        }
      : {}),
    byTaskType,
  };
}
