/**
 * Pure, dependency-free adaptive worker-pool recommender.
 *
 * Each worker pool owns a Beta(alpha, beta) success posterior. Telemetry
 * supplies time-decayed evidence; this module combines it with each pool's
 * prior and draws a Thompson sample to balance exploration (cold pools) with
 * exploitation (pools with a confident track record).
 */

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

const BY_TASK_TYPE_KEYS = [
  "feature",
  "bugfix",
  "test",
  "refactor",
  "large_context",
  "general",
];

function clampShape(value, fallback = 1) {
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

function sampleStandardNormal(rng) {
  // Box-Muller: one cosine component is enough for Gamma's acceptance loop.
  const u1 = uniform(rng);
  const u2 = uniform(rng);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function sampleGamma(shape, rng) {
  const a = clampShape(shape);
  if (a < 1) {
    // Boost shape < 1 using the standard Gamma identity.
    return sampleGamma(a + 1, rng) * Math.pow(uniform(rng), 1 / a);
  }
  const d = a - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    let x;
    let v;
    do {
      x = sampleStandardNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = uniform(rng);
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  // Numerically pathological RNGs still get a finite, sane value.
  return d;
}

/**
 * Marsaglia-Tsang Gamma sampler composed into a Beta sampler. `rng` is
 * injectable so tests can use a deterministic seeded generator.
 */
export function sampleBeta(alpha, beta, rng = Math.random) {
  const a = clampShape(alpha);
  const b = clampShape(beta);
  const ga = sampleGamma(a, rng);
  const gb = sampleGamma(b, rng);
  const total = ga + gb;
  if (!Number.isFinite(total) || total <= 0) return 0.5;
  return Math.min(1, Math.max(0, ga / total));
}

export function classifyMaturity(samples) {
  const count = Number(samples);
  const safe = Number.isFinite(count) && count > 0 ? count : 0;
  if (safe < 5) return "cold_start";
  if (safe < 15) return "warming";
  return "confident";
}

function nonNegative(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function readEffectiveStats(routingStats, taskType, poolId) {
  const exact = routingStats?.[taskType]?.[poolId];
  const exactSamples = nonNegative(exact?.samples);
  if (exactSamples > 0) {
    return {
      alpha: nonNegative(exact?.alpha),
      beta: nonNegative(exact?.beta),
      samples: exactSamples,
      source: "exact",
    };
  }
  if (taskType !== "general") {
    const general = routingStats?.general?.[poolId];
    const generalSamples = nonNegative(general?.samples);
    if (generalSamples > 0) {
      return {
        alpha: nonNegative(general?.alpha) * 0.3,
        beta: nonNegative(general?.beta) * 0.3,
        samples: generalSamples,
        source: "general_fallback",
      };
    }
  }
  return { alpha: 0, beta: 0, samples: 0, source: "prior" };
}

function findBlockingCooldown(activeCooldowns, poolId) {
  if (!activeCooldowns || typeof activeCooldowns !== "object") return null;
  for (const [key, entry] of Object.entries(activeCooldowns)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.backend === poolId && entry.blocksDispatch !== false) {
      return { key, entry };
    }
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
}) {
  const candidates = [];
  for (const [poolId, profile] of Object.entries(profiles || {})) {
    if (!profile || typeof profile !== "object") continue;
    const id = profile.id || poolId;
    const pool = poolStates?.[id] || {};
    const available = pool.available !== false;
    const cooldown = findBlockingCooldown(activeCooldowns, id);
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
    let score = Math.min(1, thompsonScore + capabilityBoost);
    if (saturated) score -= 1;

    const eligible = available && !cooldownBlocked;
    const maturity = classifyMaturity(stats.samples);
    candidates.push({
      poolId: id,
      tool: profile.tool || `${id}_run`,
      available,
      cooldownBlocked,
      saturated,
      eligible,
      samples: stats.samples,
      maturity,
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
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return String(a.poolId).localeCompare(String(b.poolId));
  });
  return candidates;
}

function buildReason({ selected, candidates, taskType, fallbackBlocked, allSaturated }) {
  const id = selected.poolId;
  const pct = Math.round(selected.expectedSuccessRate * 100);
  const blocked = candidates.filter((c) => !c.available || c.cooldownBlocked);
  if (allSaturated) {
    return `fallback due to saturation: every available pool is at max concurrency; selected ${id} (queueing) for ${taskType}`;
  }
  if (fallbackBlocked.length > 0) {
    const names = fallbackBlocked
      .map((c) =>
        c.available ? `${c.poolId} cooldown` : `${c.poolId} unavailable`
      )
      .join(", ");
    return `fallback due to cooldown/unavailability (${names}); selected ${id} for ${taskType}`;
  }
  if (selected.maturity === "cold_start") {
    const basis = selected.samples > 0 ? `${selected.samples} sample(s)` : "no samples";
    return `cold start exploration: ${id} has ${basis} for ${taskType}; Thompson sample ${pct}% expected success`;
  }
  if (taskType === "large_context" && selected.capabilityBoost > 0) {
    return `confident performance: ${id} has ${selected.samples} samples (${pct}% expected success) with large_context capability boost and idle slots`;
  }
  return `confident performance: ${id} has ${selected.samples} samples (${pct}% expected success) with idle slots for ${taskType}`;
}

/**
 * Recommend a worker pool for the given task type.
 */
export function recommendWorkerPool({
  taskType = "general",
  routingStats = {},
  poolStates = {},
  activeCooldowns = {},
  profiles = WORKER_PROFILES,
  rng = Math.random,
} = {}) {
  const normalizedTaskType =
    typeof taskType === "string" && taskType.trim()
      ? taskType.trim().toLowerCase()
      : "general";
  const candidates = buildCandidates({
    taskType: normalizedTaskType,
    routingStats,
    poolStates,
    activeCooldowns,
    profiles,
    rng,
  });

  if (candidates.length === 0) {
    return {
      taskType: normalizedTaskType,
      recommendedPool: null,
      recommendedTool: null,
      mode: "unavailable",
      reason: `no worker profiles registered for ${normalizedTaskType}`,
      candidates: [],
    };
  }

  const eligible = candidates.filter((c) => c.eligible);
  if (eligible.length === 0) {
    return {
      taskType: normalizedTaskType,
      recommendedPool: null,
      recommendedTool: null,
      mode: "unavailable",
      reason: `unavailable: no dispatch-capable worker pool for ${normalizedTaskType} (cooldowns/unavailable)`,
      candidates,
    };
  }

  const selected = eligible[0];
  selected.recommended = true;
  const fallbackBlocked = candidates.filter(
    (c) => !c.eligible && c.poolId !== selected.poolId
  );
  const allSaturated = eligible.every((c) => c.saturated);
  const mode = allSaturated || fallbackBlocked.length > 0
    ? "fallback"
    : selected.maturity === "cold_start"
      ? "explore"
      : "exploit";

  return {
    taskType: normalizedTaskType,
    recommendedPool: selected.poolId,
    recommendedTool: selected.tool,
    mode,
    reason: buildReason({
      selected,
      candidates,
      taskType: normalizedTaskType,
      fallbackBlocked,
      allSaturated,
    }),
    candidates,
  };
}

/**
 * Build the `orchestrator_status.routing` payload. The byTaskType map always
 * exposes the six dispatch-oriented task types; `activeRecommendation` is only
 * included when the caller supplied a concrete taskType.
 */
export function buildRoutingOverview({
  routingStats = {},
  poolStates = {},
  activeCooldowns = {},
  taskType = null,
  profiles = WORKER_PROFILES,
  rng = Math.random,
} = {}) {
  const byTaskType = {};
  for (const key of BY_TASK_TYPE_KEYS) {
    byTaskType[key] = recommendWorkerPool({
      taskType: key,
      routingStats,
      poolStates,
      activeCooldowns,
      profiles,
      rng,
    });
  }

  return {
    algorithm: "thompson_sampling_beta_decay",
    halfLifeDays: ROUTING_HALF_LIFE_DAYS,
    ...(taskType
      ? {
          activeRecommendation: recommendWorkerPool({
            taskType,
            routingStats,
            poolStates,
            activeCooldowns,
            profiles,
            rng,
          }),
        }
      : {}),
    byTaskType,
  };
}
