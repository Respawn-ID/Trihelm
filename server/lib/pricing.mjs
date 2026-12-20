/**
 * Trihelm v1.11.0 — Automatic models.dev pricing with compact local cache.
 *
 * Pure Node.js, zero external dependencies. Downloads and compacts the ~7 MB
 * models.dev api.json catalog into a small JSON file, resolves model rates
 * with user overrides/aliases taking precedence, and computes usage cost from
 * both camelCase and snake_case token usage payloads.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MODELS_DEV_URL = "https://models.dev/api.json";
export const DEFAULT_PRICING_TTL_HOURS = 24;
export const PRICING_SCHEMA_VERSION = 1;
export const MAX_PRICING_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;

export const CANONICAL_PROVIDERS = [
  "openai",
  "anthropic",
  "deepseek",
  "google",
  "zhipuai",
  "zai",
  "moonshotai",
  "alibaba",
  "qwen",
  "xai",
  "mistral",
  "meta",
  "minimax",
  "cohere",
];

const PER_M = 1_000_000;
const COST_FIELDS = ["input", "output", "cache_read", "cache_write", "reasoning"];
const KNOWN_BACKENDS = new Set(["cc", "codex", "dsh", "zcode"]);
const GATEWAY_PREFIXES = ["group/", "auto/", "models/", "providers/", "openrouter/", "auto-"];
const SPECIALIZED_VARIANTS = ["healthcare", "audio", "tts", "image", "vision", "legal"];
const TIER_GROUPS = [
  ["pro", "flash", "lite", "nano", "mini", "max", "ultra", "turbo", "plus"],
  ["opus", "sonnet", "haiku"],
  ["astra", "sol"],
  ["coder", "chat", "reasoner", "instruct", "thinking"],
];

function inferHomeProviders(rawModel) {
  const s = String(rawModel || "").toLowerCase();
  if (/deepseek/.test(s)) return ["deepseek"];
  if (/claude|sonnet|opus|haiku/.test(s)) return ["anthropic"];
  if (/gpt|o1|o3|o4|codex|astra|sol/.test(s)) return ["openai"];
  if (/gemini|gemma/.test(s)) return ["google"];
  if (/glm|zhipu/.test(s)) return ["zhipuai", "zai"];
  if (/qwen/.test(s)) return ["alibaba", "qwen"];
  if (/kimi|moonshot/.test(s)) return ["moonshotai"];
  if (/grok/.test(s)) return ["xai"];
  if (/mistral|mixtral|codestral/.test(s)) return ["mistral"];
  if (/minimax/.test(s)) return ["minimax"];
  return [];
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toNonNegNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function pickNonNeg(source, keys) {
  if (!isPlainObject(source)) return null;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const value = toNonNegNumber(source[key]);
    if (value !== null) return value;
  }
  return null;
}

export function sanitizeCost(rawCost) {
  if (!isPlainObject(rawCost)) return null;
  const cost = {};
  for (const field of COST_FIELDS) {
    const value = toNonNegNumber(rawCost[field]);
    if (value !== null) cost[field] = value;
  }
  if (cost.input === undefined || cost.output === undefined) return null;
  return cost;
}

/**
 * Compact a raw models.dev/api.json payload into the lightweight cache shape.
 * Only finite non-negative cost fields are kept; models missing input/output
 * costs are skipped.
 */
export function compactModelsDevCatalog(rawApiJson, meta = {}) {
  const entries = {};
  let providerCount = 0;
  let modelCount = 0;
  const raw = isPlainObject(rawApiJson)
    ? isPlainObject(rawApiJson.providers)
      ? rawApiJson.providers
      : rawApiJson
    : {};

  for (const [providerKey, providerRaw] of Object.entries(raw)) {
    if (!isPlainObject(providerRaw)) continue;
    const models = isPlainObject(providerRaw.models) ? providerRaw.models : null;
    if (!models) continue;
    const providerId = String(providerRaw.id || providerKey || "").trim();
    if (!providerId) continue;
    providerCount += 1;
    for (const [modelKey, modelRaw] of Object.entries(models)) {
      if (!isPlainObject(modelRaw)) continue;
      const cost = sanitizeCost(modelRaw.cost);
      if (!cost) continue;
      const id = String(modelRaw.id || modelKey || "").trim();
      if (!id) continue;
      const entryKey = `${providerId}/${id}`;
      if (Object.prototype.hasOwnProperty.call(entries, entryKey)) continue;
      const canonicalId =
        typeof modelRaw.canonical_model_id === "string" && modelRaw.canonical_model_id.trim()
          ? modelRaw.canonical_model_id.trim()
          : null;
      entries[entryKey] = {
        provider: providerId,
        id,
        name:
          typeof modelRaw.name === "string" && modelRaw.name.trim()
            ? modelRaw.name.trim()
            : id,
        canonicalId,
        cost,
      };
      modelCount += 1;
    }
  }

  return {
    schemaVersion: PRICING_SCHEMA_VERSION,
    sourceUrl:
      typeof meta.sourceUrl === "string" && meta.sourceUrl
        ? meta.sourceUrl
        : DEFAULT_MODELS_DEV_URL,
    fetchedAt:
      typeof meta.fetchedAt === "string" && meta.fetchedAt
        ? meta.fetchedAt
        : new Date().toISOString(),
    etag: typeof meta.etag === "string" && meta.etag ? meta.etag : null,
    providerCount,
    modelCount,
    entries,
  };
}

function normToken(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function tokenize(value) {
  return String(value || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function providerRank(provider) {
  const idx = CANONICAL_PROVIDERS.indexOf(String(provider || "").toLowerCase());
  return idx === -1 ? CANONICAL_PROVIDERS.length : idx;
}

function isCanonicalProvider(provider) {
  return CANONICAL_PROVIDERS.includes(String(provider || "").toLowerCase());
}

function pushKey(map, key, value) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  if (!arr.includes(value)) arr.push(value);
}

export function buildCatalogIndex(catalog) {
  const index = {
    byKey: new Map(),
    byId: new Map(),
    byNormId: new Map(),
    byNormCanonical: new Map(),
    byNameTokens: [],
  };
  const entries = isPlainObject(catalog?.entries) ? catalog.entries : {};
  for (const [entryKey, entry] of Object.entries(entries)) {
    if (!isPlainObject(entry)) continue;
    pushKey(index.byKey, entryKey.toLowerCase(), entryKey);
    const idLower = String(entry.id || "").toLowerCase();
    pushKey(index.byId, idLower, entryKey);
    pushKey(index.byNormId, normToken(entry.id), entryKey);
    const normCanonical = entry.canonicalId ? normToken(entry.canonicalId) : "";
    if (normCanonical) pushKey(index.byNormCanonical, normCanonical, entryKey);
    const nameTokens = tokenize(entry.name || entry.id);
    index.byNameTokens.push({
      entryKey,
      tokens: nameTokens,
      tokenSet: new Set(nameTokens),
    });
  }
  return index;
}

const INDEX_CACHE = new WeakMap();

export function getCatalogIndex(catalog) {
  if (!isPlainObject(catalog)) return null;
  let index = INDEX_CACHE.get(catalog);
  if (!index) {
    index = buildCatalogIndex(catalog);
    INDEX_CACHE.set(catalog, index);
  }
  return index;
}

export function cleanModelIdentifier(rawModel) {
  let value = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!value) return "";
  value = value.replace(/\[[^\]]*\]/g, "");
  value = value.replace(/:(?:free|beta|alpha|latest|nitro|preview)\b/gi, "");
  return value.trim();
}

function stripGatewayPrefixes(value) {
  let current = String(value || "").trim();
  for (let i = 0; i < 6; i += 1) {
    let changed = false;
    const lower = current.toLowerCase();
    for (const prefix of GATEWAY_PREFIXES) {
      if (lower.startsWith(prefix) && current.length > prefix.length) {
        current = current.slice(prefix.length).trim();
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return current;
}

function buildCandidateStems(rawModel) {
  const cleaned = cleanModelIdentifier(rawModel);
  if (!cleaned) return [];
  const stems = [];
  const add = (value) => {
    const trimmed = String(value || "").trim();
    if (!trimmed) return;
    if (stems.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) return;
    stems.push(trimmed);
  };
  add(cleaned);
  const stripped = stripGatewayPrefixes(cleaned);
  add(stripped);
  for (const base of [cleaned, stripped]) {
    const slash = base.lastIndexOf("/");
    if (slash > 0 && slash < base.length - 1) {
      const tail = base.slice(slash + 1);
      add(tail);
      add(stripGatewayPrefixes(tail));
    }
  }
  return stems;
}

function hasConflictingTier(candidateTokens, queryTokens) {
  const candSet = new Set(candidateTokens);
  const querySet = new Set(queryTokens);
  // Reject any candidate carrying a tier modifier the query never asked for.
  // A query for `gemini-2.5-flash` must never resolve `gemini-2.5-flash-lite`,
  // and `pro` must not match `pro-mini`/`pro-max` unless `mini`/`max` was
  // explicitly present in the query.
  for (const group of TIER_GROUPS) {
    for (const tier of group) {
      if (candSet.has(tier) && !querySet.has(tier)) return true;
    }
  }
  return false;
}

function isBenignNumericSuffix(suffixTokens) {
  if (!suffixTokens || suffixTokens.length === 0) return false;
  return suffixTokens.every((token) => /^\d+$/.test(token) || /^v\d+$/.test(token));
}

/**
 * Find the best models.dev catalog entry for a raw model identifier.
 * Prefers canonical providers over resellers, avoids specialized variant
 * suffixes (healthcare/audio/tts/image/vision/legal) unless the query itself
 * mentions them, and normalizes dots/hyphens/underscores plus version suffixes.
 */
export function matchCatalogEntry(rawModel, catalog, indexInput = null) {
  const entries = isPlainObject(catalog?.entries) ? catalog.entries : null;
  if (!entries || Object.keys(entries).length === 0) return null;
  const index = indexInput || getCatalogIndex(catalog);
  if (!index) return null;
  const stems = buildCandidateStems(rawModel);
  if (stems.length === 0) return null;

  const allQueryTokens = new Set();
  for (const stem of stems) {
    for (const token of tokenize(stem)) allQueryTokens.add(token);
  }
  const queryLower = stems.join(" ").toLowerCase();
  const hasUnexpectedVariant = (entry) => {
    const tokens = [...tokenize(entry.id), ...tokenize(entry.name)];
    return SPECIALIZED_VARIANTS.some(
      (variant) =>
        tokens.includes(variant) &&
        !allQueryTokens.has(variant) &&
        !queryLower.includes(variant)
    );
  };

  const award = (entryKeys, scoreFn = null) => {
    const filtered = entryKeys.filter(
      (key) => entries[key] && !hasUnexpectedVariant(entries[key])
    );
    if (filtered.length === 0) return null;
    filtered.sort((a, b) => {
      const pa = providerRank(entries[a].provider);
      const pb = providerRank(entries[b].provider);
      if (pa !== pb) return pa - pb;
      if (scoreFn) {
        const sa = scoreFn(entries[a], a);
        const sb = scoreFn(entries[b], b);
        if (sa !== sb) return sa - sb;
      }
      return a.localeCompare(b);
    });
    const key = filtered[0];
    return { entryKey: key, entry: entries[key] };
  };

  const homeProviders = new Set(inferHomeProviders(queryLower));
  const isHomeProvider = (provider) =>
    homeProviders.size > 0 && homeProviders.has(String(provider || "").toLowerCase());
  const awardFiltered = (entryKeys, pred, scoreFn = null) =>
    award(
      entryKeys.filter((key) => entries[key] && pred(entries[key])),
      scoreFn
    );
  const awardHome = (entryKeys, scoreFn = null) =>
    awardFiltered(entryKeys, (entry) => isHomeProvider(entry.provider), scoreFn);
  const awardCanonical = (entryKeys, scoreFn = null) =>
    awardFiltered(entryKeys, (entry) => isCanonicalProvider(entry.provider), scoreFn);

  // 1. Exact provider/id entry key (case-insensitive).
  for (const stem of stems) {
    if (!stem.includes("/")) continue;
    const keys = index.byKey.get(stem.toLowerCase());
    if (!keys || keys.length === 0) continue;
    const hit = award(keys);
    if (hit) return hit;
  }

  // Collect exact/normalized/prefix id matches across all providers.
  const exactIdKeys = [];
  for (const stem of stems) {
    const keys = index.byId.get(stem.toLowerCase()) || [];
    for (const key of keys) {
      if (!exactIdKeys.includes(key)) exactIdKeys.push(key);
    }
  }
  const normKeys = [];
  for (const stem of stems) {
    const norm = normToken(stem);
    if (!norm) continue;
    for (const key of [
      ...(index.byNormId.get(norm) || []),
      ...(index.byNormCanonical.get(norm) || []),
    ]) {
      if (!normKeys.includes(key)) normKeys.push(key);
    }
  }
  const prefixKeys = [];
  for (const stem of stems) {
    const norm = normToken(stem);
    if (!norm) continue;
    for (const map of [index.byNormId, index.byNormCanonical]) {
      for (const [key, keys] of map.entries()) {
        if (!key.startsWith(`${norm}-`)) continue;
        const suffix = key.slice(norm.length + 1).split("-").filter(Boolean);
        if (!isBenignNumericSuffix(suffix)) continue;
        for (const entryKey of keys) {
          if (!prefixKeys.includes(entryKey)) prefixKeys.push(entryKey);
        }
      }
    }
  }

  const queryTokenSets = [];
  for (const stem of stems) {
    const tokens = tokenize(stem);
    if (tokens.length === 0) continue;
    queryTokenSets.push({ tokens, set: new Set(tokens) });
  }
  const findNameMatch = (providerPred) => {
    const candidates = [];
    for (const row of index.byNameTokens) {
      const entry = entries[row.entryKey];
      if (!entry || !providerPred(entry.provider)) continue;
      if (hasUnexpectedVariant(entry)) continue;
      for (const query of queryTokenSets) {
        if (!query.tokens.every((token) => row.tokenSet.has(token))) continue;
        const entryTokens = [...tokenize(entry.id), ...tokenize(entry.name)];
        if (hasConflictingTier(entryTokens, query.tokens)) continue;
        candidates.push({
          key: row.entryKey,
          extra: row.tokens.length - query.set.size,
        });
        break;
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const pa = providerRank(entries[a.key].provider);
      const pb = providerRank(entries[b.key].provider);
      if (pa !== pb) return pa - pb;
      if (a.extra !== b.extra) return a.extra - b.extra;
      return a.key.localeCompare(b.key);
    });
    const key = candidates[0].key;
    return { entryKey: key, entry: entries[key] };
  };

  // 2. First-party home provider cascade (e.g. deepseek/* beats alibaba/deepseek-*).
  if (homeProviders.size > 0) {
    const homeHit =
      awardHome(exactIdKeys) ||
      awardHome(normKeys) ||
      awardHome(prefixKeys, (entry) => tokenize(entry.id).length) ||
      findNameMatch(isHomeProvider);
    if (homeHit) return homeHit;
  }

  // 3. Canonical provider cascade.
  const canonicalHit =
    awardCanonical(exactIdKeys) ||
    awardCanonical(normKeys) ||
    awardCanonical(prefixKeys, (entry) => tokenize(entry.id).length) ||
    findNameMatch(isCanonicalProvider);
  if (canonicalHit) return canonicalHit;

  // 4. Non-canonical reseller fallback (only when no canonical provider matched).
  const resellerHit =
    award(exactIdKeys) ||
    award(normKeys) ||
    award(prefixKeys, (entry) => tokenize(entry.id).length);
  if (resellerHit) return resellerHit;

  // 5. Version-stripped canonical fallback (strong family + tier token match).
  const baseQueries = [];
  for (const query of queryTokenSets) {
    const base = query.tokens.filter(
      (token) => !/^\d+$/.test(token) && !/^v\d+$/.test(token)
    );
    if (base.length < 2) continue;
    baseQueries.push({ tokens: query.tokens, base, baseSet: new Set(base) });
  }
  if (baseQueries.length > 0) {
    const fallbackCandidates = [];
    for (const [entryKey, entry] of Object.entries(entries)) {
      if (!isCanonicalProvider(entry.provider)) continue;
      if (hasUnexpectedVariant(entry)) continue;
      const entryTokens = [
        ...tokenize(entry.id),
        ...(entry.canonicalId ? tokenize(entry.canonicalId) : []),
        ...tokenize(entry.name),
      ];
      const entrySet = new Set(entryTokens);
      for (const baseQuery of baseQueries) {
        if (!baseQuery.base.every((token) => entrySet.has(token))) continue;
        if (hasConflictingTier(entryTokens, baseQuery.tokens)) continue;
        const overlap = baseQuery.tokens.filter((token) => entrySet.has(token)).length;
        fallbackCandidates.push({ key: entryKey, overlap, idLen: tokenize(entry.id).length });
        break;
      }
    }
    if (fallbackCandidates.length > 0) {
      fallbackCandidates.sort((a, b) => {
        const pa = providerRank(entries[a.key].provider);
        const pb = providerRank(entries[b.key].provider);
        if (pa !== pb) return pa - pb;
        if (a.overlap !== b.overlap) return b.overlap - a.overlap;
        if (a.idLen !== b.idLen) return a.idLen - b.idLen;
        return a.key.localeCompare(b.key);
      });
      const key = fallbackCandidates[0].key;
      return { entryKey: key, entry: entries[key] };
    }
  }

  return null;
}

function splitModelKey(modelOrKey) {
  const raw = typeof modelOrKey === "string" ? modelOrKey.trim() : "";
  if (!raw) return { backend: null, model: "" };
  const match = /^([a-z][a-z0-9_-]*):(.+)$/i.exec(raw);
  if (match && KNOWN_BACKENDS.has(match[1].toLowerCase())) {
    return { backend: match[1].toLowerCase(), model: match[2].trim() };
  }
  return { backend: null, model: raw };
}

function normalizeRateValue(rateRaw) {
  if (!isPlainObject(rateRaw)) return null;
  if (rateRaw.free === true) {
    return { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 };
  }
  const rate = {};
  const fields = [
    ["input", "input"],
    ["output", "output"],
    ["cache_read", "cache_read"],
    ["cacheRead", "cache_read"],
    ["cache_write", "cache_write"],
    ["cacheWrite", "cache_write"],
    ["reasoning", "reasoning"],
  ];
  for (const [sourceKey, targetKey] of fields) {
    if (!Object.prototype.hasOwnProperty.call(rateRaw, sourceKey)) continue;
    const value = toNonNegNumber(rateRaw[sourceKey]);
    if (value === null) continue;
    if (targetKey in rate) continue;
    rate[targetKey] = value;
  }
  return Object.keys(rate).length > 0 ? rate : null;
}

function findProfileModelEntry(models, rawModel, backend) {
  if (!isPlainObject(models)) return null;
  const keys = Object.keys(models);
  if (keys.length === 0) return null;
  const lowerMap = new Map();
  for (const key of keys) lowerMap.set(key.toLowerCase(), key);

  const lookup = (candidate) => {
    const trimmed = String(candidate || "").trim();
    if (!trimmed) return null;
    if (Object.prototype.hasOwnProperty.call(models, trimmed)) {
      return { key: trimmed, value: models[trimmed] };
    }
    const lowerKey = lowerMap.get(trimmed.toLowerCase());
    if (lowerKey !== undefined) {
      return { key: lowerKey, value: models[lowerKey] };
    }
    return null;
  };

  // 1. Exact backend:model (case-insensitive fallback).
  if (backend) {
    const hit = lookup(`${backend}:${rawModel}`);
    if (hit) return hit;
  }
  // 2. Exact raw model (case-insensitive fallback).
  {
    const hit = lookup(rawModel);
    if (hit) return hit;
  }
  // 3. Normalized bare model name (gateway prefixes and [1m]-style tags stripped).
  const cleaned = cleanModelIdentifier(rawModel);
  const stripped = stripGatewayPrefixes(cleaned);
  const bareVariants = [];
  const addBare = (value) => {
    const trimmed = String(value || "").trim();
    if (!trimmed) return;
    const norm = normToken(trimmed);
    for (const item of [trimmed, norm]) {
      if (!item) continue;
      if (bareVariants.some((existing) => existing.toLowerCase() === item.toLowerCase())) continue;
      bareVariants.push(item);
    }
  };
  addBare(cleaned);
  addBare(stripped);
  for (const base of [cleaned, stripped]) {
    const slash = base.lastIndexOf("/");
    if (slash > 0 && slash < base.length - 1) {
      addBare(base.slice(slash + 1));
    }
  }
  if (backend) {
    for (const variant of bareVariants) {
      const hit = lookup(`${backend}:${variant}`);
      if (hit) return hit;
    }
  }
  for (const variant of bareVariants) {
    const hit = lookup(variant);
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolve pricing for a model identifier / telemetry key.
 * Priority: user custom models/aliases > automatic models.dev catalog match > null.
 */
export function resolveModelPricing(
  modelOrKey,
  { catalog = null, profilePricing = null, backend = null } = {}
) {
  const parsed = splitModelKey(modelOrKey);
  const effectiveBackend =
    (typeof backend === "string" && backend.trim().toLowerCase()) ||
    parsed.backend ||
    null;
  const rawModel = parsed.model;
  if (!rawModel) return null;

  // Priority 1: user explicit overrides / aliases from profile.json.
  const models = isPlainObject(profilePricing?.models) ? profilePricing.models : null;
  if (models) {
    const hit = findProfileModelEntry(models, rawModel, effectiveBackend);
    if (hit) {
      const value = hit.value;
      if (isPlainObject(value)) {
        if (value.free === true) {
          return {
            source: "custom",
            matchedId: "custom:free",
            rate: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
          };
        }
        const rate = normalizeRateValue(value);
        if (rate) {
          return { source: "custom", matchedId: hit.key, rate };
        }
      } else if (typeof value === "string" && value.trim()) {
        const alias = value.trim();
        const aliasHit = matchCatalogEntry(alias, catalog);
        if (aliasHit) {
          return {
            source: "custom-alias",
            matchedId: aliasHit.entryKey,
            matchedName: aliasHit.entry.name,
            rate: aliasHit.entry.cost,
            aliasTarget: alias,
          };
        }
      }
    }
  }

  // Priority 2: automatic models.dev catalog match.
  if (catalog) {
    const hit = matchCatalogEntry(rawModel, catalog);
    if (hit) {
      return {
        source: "models.dev",
        matchedId: hit.entryKey,
        matchedName: hit.entry.name,
        rate: hit.entry.cost,
      };
    }
  }

  // Priority 3: unmatched.
  return null;
}

/**
 * Normalize camelCase and snake_case token usage payloads into canonical
 * camelCase fields. Handles both explicit `uncachedInputTokens` (Claude Code)
 * and total-inclusive `input_tokens`/`inputTokens` buckets (Codex / metrics).
 */
export function normalizeTokenUsage(rawUsage) {
  if (!isPlainObject(rawUsage)) return null;
  let cachedRead =
    pickNonNeg(rawUsage, ["cachedInputTokens", "cached_input_tokens", "cache_read_input_tokens"]) ?? 0;
  let cacheWrite =
    pickNonNeg(rawUsage, [
      "cacheCreationInputTokens",
      "cache_creation_input_tokens",
      "cache_write_input_tokens",
      "cacheWriteInputTokens",
      "cacheCreationTokens",
    ]) ?? 0;
  const outputTokens = pickNonNeg(rawUsage, ["outputTokens", "output_tokens"]) ?? 0;
  const thinkingTokens =
    pickNonNeg(rawUsage, [
      "thinkingTokens",
      "thinking_tokens",
      "reasoning_output_tokens",
      "reasoningTokens",
      "reasoning_tokens",
    ]) ?? 0;
  const rawInput = pickNonNeg(rawUsage, ["inputTokens", "input_tokens"]) ?? 0;
  const explicitUncached = pickNonNeg(rawUsage, ["uncachedInputTokens", "uncached_input_tokens"]);

  let uncachedInput;
  let inputTotal;
  if (explicitUncached !== null) {
    uncachedInput = explicitUncached;
    inputTotal = Math.max(rawInput, uncachedInput + cachedRead + cacheWrite);
  } else {
    // Total-inclusive input mode: overlapping or malformed cached/cache-write
    // counters are clamped so the sum of input buckets can never exceed the
    // reported total input tokens.
    inputTotal = rawInput;
    cachedRead = Math.min(cachedRead, inputTotal);
    cacheWrite = Math.min(cacheWrite, Math.max(0, inputTotal - cachedRead));
    uncachedInput = Math.max(0, inputTotal - cachedRead - cacheWrite);
  }

  const costUsd = pickNonNeg(rawUsage, ["costUsd", "cost_usd", "total_cost_usd"]);

  return {
    inputTokens: inputTotal,
    uncachedInputTokens: uncachedInput,
    cachedInputTokens: cachedRead,
    cacheCreationInputTokens: cacheWrite,
    outputTokens,
    thinkingTokens,
    costUsd,
  };
}

/**
 * Calculate USD cost from normalized (or raw camel/snake) usage and a per-1M
 * token rate. Reasoning/thinking tokens are assumed to be included in
 * `outputTokens`, so they are billed once at the reasoning rate.
 */
export function calculateUsageCost(usage, rate) {
  if (!isPlainObject(usage) || !isPlainObject(rate)) return null;
  const normalized =
    "uncachedInputTokens" in usage && "cacheCreationInputTokens" in usage
      ? usage
      : normalizeTokenUsage(usage);
  if (!normalized) return null;

  const inputRate = toNonNegNumber(rate.input) ?? 0;
  const cacheReadRate = toNonNegNumber(rate.cache_read) ?? inputRate;
  const cacheWriteRate = toNonNegNumber(rate.cache_write) ?? inputRate;
  const outputRate = toNonNegNumber(rate.output) ?? 0;
  const reasoningRate = toNonNegNumber(rate.reasoning) ?? outputRate;

  const uncachedInput = Math.max(0, Number(normalized.uncachedInputTokens) || 0);
  const cachedRead = Math.max(0, Number(normalized.cachedInputTokens) || 0);
  const cacheWrite = Math.max(0, Number(normalized.cacheCreationInputTokens) || 0);
  const outputTokens = Math.max(0, Number(normalized.outputTokens) || 0);
  const thinkingTokens = Math.max(0, Number(normalized.thinkingTokens) || 0);

  const billedReasoning = Math.min(thinkingTokens, outputTokens);
  const billedPlainOutput = Math.max(0, outputTokens - billedReasoning);

  const cost =
    (uncachedInput * inputRate +
      cachedRead * cacheReadRate +
      cacheWrite * cacheWriteRate +
      billedPlainOutput * outputRate +
      billedReasoning * reasoningRate) /
    PER_M;

  if (!Number.isFinite(cost)) return null;
  return Math.round(Math.max(0, cost) * 1e6) / 1e6;
}

function isHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\/\S+$/i.test(value.trim());
}

function resolveSourceUrl(profilePricing, defaultUrl, env) {
  const candidates = [
    profilePricing?.sourceUrl,
    env?.TRIHELM_PRICING_URL,
    defaultUrl,
    DEFAULT_MODELS_DEV_URL,
  ];
  for (const candidate of candidates) {
    if (isHttpUrl(candidate)) return candidate.trim();
  }
  return DEFAULT_MODELS_DEV_URL;
}

function resolveTtlHours(profilePricing) {
  const raw = profilePricing?.ttlHours;
  const numeric =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(numeric)) return DEFAULT_PRICING_TTL_HOURS;
  return Math.min(720, Math.max(1, numeric));
}

function isCatalogStale(catalog, profilePricing, now, sourceUrl = null) {
  if (!catalog || typeof catalog.fetchedAt !== "string") return true;
  if (sourceUrl && catalog.sourceUrl !== sourceUrl) return true;
  const fetchedAtMs = Date.parse(catalog.fetchedAt);
  if (!Number.isFinite(fetchedAtMs)) return true;
  const ttlMs = resolveTtlHours(profilePricing) * 60 * 60 * 1000;
  return now - fetchedAtMs > ttlMs;
}

function isLocalhostHost(hostname) {
  const host = String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Resolve and validate a redirect target. Blocks non-HTTP(S) schemes and
 * refuses HTTPS -> HTTP downgrades except for explicit local endpoints
 * (localhost/127.0.0.1) used by local proxies and tests.
 */
export function resolveSafeRedirect(currentUrl, location) {
  let current;
  let next;
  try {
    current = new URL(currentUrl);
    next = new URL(location, current);
  } catch {
    throw new Error("Pricing fetch received an invalid redirect location");
  }
  if (next.protocol !== "http:" && next.protocol !== "https:") {
    throw new Error(`Pricing fetch refused redirect to unsupported protocol ${next.protocol}`);
  }
  if (current.protocol === "https:" && next.protocol === "http:") {
    throw new Error("Pricing fetch refused HTTPS to HTTP redirect downgrade");
  }
  return next.toString();
}

async function fetchPricingResponse(sourceUrl, { headers, timeoutMs, fetchImpl }) {
  const signal = AbortSignal.timeout(timeoutMs);
  let currentUrl = sourceUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      headers,
      redirect: "manual",
      signal,
    });
    const status = response.status;
    const isRedirect = status >= 300 && status < 400 && status !== 304;
    if (!isRedirect) return response;
    const location = response.headers?.get?.("location");
    try {
      await response.body?.cancel?.();
    } catch {}
    if (!location) {
      throw new Error(`Pricing fetch failed: HTTP ${status} redirect missing Location header`);
    }
    if (hop === MAX_REDIRECT_HOPS) {
      throw new Error(`Pricing fetch exceeded ${MAX_REDIRECT_HOPS} redirects`);
    }
    currentUrl = resolveSafeRedirect(currentUrl, location);
  }
  throw new Error(`Pricing fetch exceeded ${MAX_REDIRECT_HOPS} redirects`);
}

async function readBoundedResponseText(response, maxBytes) {
  const contentLength = response.headers?.get?.("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel?.();
      } catch {}
      throw new Error(`Pricing response exceeds ${maxBytes} byte limit`);
    }
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Pricing response exceeds ${maxBytes} byte limit`);
    }
    return text;
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk =
        typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new Error(`Pricing response exceeds ${maxBytes} byte limit`);
      }
      chunks.push(chunk);
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch {}
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Local compact catalog manager with lazy disk reads, mtime/size-keyed memory
 * caching, single-flight background refresh, atomic writes, ETag/304 handling,
 * bounded responses, safe redirects, and offline-safe error fallback.
 */
export function createPricingManager({
  cacheFile = null,
  defaultUrl = DEFAULT_MODELS_DEV_URL,
  env = process.env,
  maxResponseBytes = MAX_PRICING_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch,
} = {}) {
  let memoryCache = null;
  let lastError = null;
  let lastSyncOutcome = null;
  let syncing = false;
  let inFlightPromise = null;
  let inFlightUrl = null;
  const numericMaxBytes = Number(maxResponseBytes);
  const responseByteLimit =
    Number.isFinite(numericMaxBytes) && numericMaxBytes > 0
      ? Math.floor(numericMaxBytes)
      : MAX_PRICING_RESPONSE_BYTES;
  const fetchFn = typeof fetchImpl === "function" ? fetchImpl : null;

  const readCache = () => {
    if (!cacheFile) return null;
    let stat;
    try {
      stat = fs.statSync(cacheFile);
    } catch {
      memoryCache = null;
      return null;
    }
    if (memoryCache && memoryCache.mtimeMs === stat.mtimeMs && memoryCache.size === stat.size) {
      return memoryCache.catalog;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (
        !isPlainObject(parsed) ||
        parsed.schemaVersion !== PRICING_SCHEMA_VERSION ||
        !isPlainObject(parsed.entries)
      ) {
        memoryCache = null;
        return null;
      }
      getCatalogIndex(parsed);
      memoryCache = { mtimeMs: stat.mtimeMs, size: stat.size, catalog: parsed };
      return parsed;
    } catch {
      memoryCache = null;
      return null;
    }
  };

  const writeCatalog = (catalog) => {
    if (!cacheFile) return false;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const tmpFile = `${cacheFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(catalog), "utf8");
      fs.renameSync(tmpFile, cacheFile);
      memoryCache = null;
      return true;
    } catch (err) {
      lastError = err?.message ? String(err.message) : String(err);
      return false;
    }
  };

  const getStatus = (profilePricing = {}, now = Date.now()) => {
    const pricing = isPlainObject(profilePricing) ? profilePricing : {};
    const catalog = readCache();
    const models = isPlainObject(pricing.models) ? pricing.models : {};
    const sourceUrl = resolveSourceUrl(pricing, defaultUrl, env);
    return {
      source: "models.dev",
      sourceUrl,
      cacheFile: cacheFile || null,
      autoSync: pricing.autoSync !== false,
      ttlHours: resolveTtlHours(pricing),
      fetchedAt: typeof catalog?.fetchedAt === "string" ? catalog.fetchedAt : null,
      stale: isCatalogStale(catalog, pricing, now, sourceUrl),
      syncing: syncing === true,
      modelCount: Number(catalog?.modelCount) || 0,
      providerCount: Number(catalog?.providerCount) || 0,
      lastError: lastError || null,
      lastSyncOutcome,
      customOverrideCount: Object.keys(models).length,
    };
  };

  const performFetch = async (pricing, timeoutMs, sourceUrl, isCurrent = () => true) => {
    if (!fetchFn) throw new Error("Global fetch is unavailable for pricing sync");
    const cached = readCache();
    const headers = { Accept: "application/json" };
    const canUseConditional = Boolean(
      cached && cached.etag && cached.sourceUrl === sourceUrl
    );
    if (canUseConditional) {
      headers["If-None-Match"] = cached.etag;
    }
    const response = await fetchPricingResponse(sourceUrl, {
      headers,
      timeoutMs,
      fetchImpl: fetchFn,
    });
    if (response.status === 304) {
      if (!canUseConditional || !cached || cached.sourceUrl !== sourceUrl) {
        throw new Error("Pricing source returned unexpected HTTP 304");
      }
      const respEtag = response.headers?.get?.("etag");
      if (respEtag) {
        const stripWeak = (tag) => String(tag).trim().replace(/^W\//i, "");
        if (stripWeak(respEtag) !== stripWeak(cached.etag)) {
          throw new Error("Pricing source returned HTTP 304 with mismatched ETag");
        }
      }
      if (!isCurrent()) return null;
      const refreshed = {
        ...cached,
        sourceUrl,
        fetchedAt: new Date().toISOString(),
      };
      if (!writeCatalog(refreshed)) throw new Error(lastError || "Failed to write pricing cache");
      return { catalog: refreshed, outcome: "not_modified" };
    }
    if (!response.ok) {
      try {
        await response.body?.cancel?.();
      } catch {}
      throw new Error(
        `Pricing fetch failed: HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`
      );
    }
    const text = await readBoundedResponseText(response, responseByteLimit);
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(
        `Pricing fetch returned invalid JSON: ${err?.message ? String(err.message) : String(err)}`
      );
    }
    const etag = response.headers?.get?.("etag") || null;
    const compact = compactModelsDevCatalog(raw, {
      sourceUrl,
      fetchedAt: new Date().toISOString(),
      etag,
    });
    if (compact.providerCount === 0 || compact.modelCount === 0) {
      throw new Error("Pricing fetch returned no models");
    }
    if (!isCurrent()) return null;
    if (!writeCatalog(compact)) {
      throw new Error(lastError || "Failed to write pricing cache");
    }
    return { catalog: compact, outcome: "synced" };
  };

  const ensureFresh = async (profilePricing = {}, options = {}) => {
    const {
      force = false,
      wait = false,
      allowDisabledFetch = false,
      timeoutMs = 15_000,
    } = options || {};
    const pricing = isPlainObject(profilePricing) ? profilePricing : {};
    const disableFetch = String(env?.TRIHELM_PRICING_DISABLE_FETCH || "").trim() === "1";
    const autoSync = pricing.autoSync !== false;
    const now = Date.now();
    const sourceUrl = resolveSourceUrl(pricing, defaultUrl, env);
    // Invalidate any pending fetch for a superseded sourceUrl BEFORE early
    // returns so an A -> B -> A switch cannot let stale B overwrite cache A.
    if (inFlightPromise && inFlightUrl !== sourceUrl) {
      inFlightPromise = null;
      inFlightUrl = null;
      syncing = false;
    }
    const cached = readCache();
    const stale = isCatalogStale(cached, pricing, now, sourceUrl);

    if (disableFetch && !allowDisabledFetch) {
      lastSyncOutcome = "skipped_disabled";
      return getStatus(pricing, now);
    }
    if (!force && !autoSync) return getStatus(pricing, now);
    if (!force && !stale && cached) return getStatus(pricing, now);

    if (!inFlightPromise || inFlightUrl !== sourceUrl) {
      syncing = true;
      inFlightUrl = sourceUrl;
      const fetchPromise = performFetch(pricing, timeoutMs, sourceUrl, () => {
        return inFlightPromise === fetchPromise;
      })
        .then((result) => {
          if (!result) return;
          if (inFlightPromise === fetchPromise) {
            lastError = null;
            lastSyncOutcome = result.outcome;
          }
        })
        .catch((err) => {
          if (inFlightPromise === fetchPromise) {
            lastError = err?.message ? String(err.message) : String(err || "pricing fetch failed");
            lastSyncOutcome = "failed";
          }
        })
        .finally(() => {
          if (inFlightPromise === fetchPromise) {
            syncing = false;
            inFlightPromise = null;
            inFlightUrl = null;
          }
        });
      inFlightPromise = fetchPromise;
    }
    if (wait) {
      try {
        await inFlightPromise;
      } catch {}
    }
    return getStatus(pricing, Date.now());
  };

  return {
    cacheFile,
    getStatus,
    getCatalog: () => readCache(),
    ensureFresh,
    readCache,
    invalidate: () => {
      memoryCache = null;
    },
  };
}
