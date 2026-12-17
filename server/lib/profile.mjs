/**
 * Trihelm v1.10.0 — Universal machine-local profile engine.
 *
 * Pure Node.js, zero external dependencies. Resolves per-machine preferences
 * (primary coding pool, Codex role models, pool families, controller notes)
 * without ever reading or exposing secrets.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROFILE_SCHEMA_VERSION = 1;

export const DEFAULT_PROFILE = {
  schemaVersion: PROFILE_SCHEMA_VERSION,
  primaryCodingPool: "auto",
  codex: {
    dailyModel: null,
    heavyModel: null,
    imageModel: null,
    dailyEffort: "medium",
    heavyEffort: "high",
    imageGen: "auto",
  },
  pools: {
    cc: { family: "auto", defaultEffort: "high" },
    dsh: { family: "deepseek", defaultEffort: "high" },
    zcode: { family: "glm", defaultEffort: "high" },
  },
  controller: {
    uiModel: null,
    notes: [],
  },
};

const VALID_PRIMARY_POOLS = new Set(["auto", "cc", "dsh", "zcode", "codex"]);
const VALID_IMAGE_GEN = new Set(["auto", "codex", "builtin"]);
const NULLABLE_MODEL_ENVS = new Set([
  "CODEX_DAILY_MODEL",
  "CODEX_HEAVY_MODEL",
  "CODEX_IMAGE_MODEL",
  "TRIHELM_UI_MODEL",
]);

function cloneDefaultProfile() {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    primaryCodingPool: DEFAULT_PROFILE.primaryCodingPool,
    codex: { ...DEFAULT_PROFILE.codex },
    pools: {
      cc: { ...DEFAULT_PROFILE.pools.cc },
      dsh: { ...DEFAULT_PROFILE.pools.dsh },
      zcode: { ...DEFAULT_PROFILE.pools.zcode },
    },
    controller: {
      uiModel: DEFAULT_PROFILE.controller.uiModel,
      notes: [],
    },
  };
}

export function inferModelFamily(modelName) {
  if (typeof modelName !== "string") return "unknown";
  const name = modelName.trim();
  if (!name) return "unknown";
  if (/deepseek/i.test(name)) return "deepseek";
  if (/claude|sonnet|opus|haiku/i.test(name)) return "claude";
  if (/glm|zhipu/i.test(name)) return "glm";
  if (/qwen/i.test(name)) return "qwen";
  if (/kimi|moonshot/i.test(name)) return "kimi";
  if (/gemini/i.test(name)) return "gemini";
  if (/gpt|o1|o3|o4|codex|astra|sol/i.test(name)) return "openai";
  return "unknown";
}

function readJsonSafe(filePath) {
  try {
    if (!filePath) return { ok: false };
    if (!fs.existsSync(filePath)) return { ok: false };
    const raw = fs.readFileSync(filePath, "utf8");
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function detectClaudeModel(settingsPath) {
  const parsed = readJsonSafe(settingsPath);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return null;
  }
  const settings = parsed.value;
  const env =
    settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
      ? settings.env
      : {};
  return firstNonEmptyString(
    settings.model,
    env.ANTHROPIC_MODEL,
    env.ANTHROPIC_DEFAULT_SONNET_MODEL,
    env.ANTHROPIC_DEFAULT_OPUS_MODEL
  );
}

function parseTomlScalar(rawValue) {
  const value = rawValue.trim();
  if (!value) return null;
  const doubleQuoted = value.match(/^"((?:[^"\\]|\\.)*)"/);
  if (doubleQuoted) return doubleQuoted[1].trim() || null;
  const singleQuoted = value.match(/^'([^']*)'/);
  if (singleQuoted) return singleQuoted[1].trim() || null;
  return null;
}

function detectCodexConfig(configPath) {
  const result = { model: null, effort: null };
  try {
    if (!configPath || !fs.existsSync(configPath)) return result;
    const raw = fs.readFileSync(configPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      // Stop at the first [section] header: only top-level keys apply.
      if (trimmed.startsWith("[")) break;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (key !== "model" && key !== "model_reasoning_effort") continue;
      const value = parseTomlScalar(trimmed.slice(eq + 1));
      if (!value) continue;
      if (key === "model" && !result.model) result.model = value;
      if (key === "model_reasoning_effort" && !result.effort) result.effort = value;
    }
  } catch {
    // Read-only and failure-tolerant: ignore unreadable/corrupt config.
  }
  return result;
}

export function detectLocalCliModels({ claudeSettingsPath, codexConfigPath, homeDir } = {}) {
  let detectedModel = null;
  let codexModel = null;
  let codexEffort = null;
  try {
    const home = homeDir || os.homedir();
    const claudePath = claudeSettingsPath || path.join(home, ".claude", "settings.json");
    const codexPath = codexConfigPath || path.join(home, ".codex", "config.toml");
    detectedModel = detectClaudeModel(claudePath);
    const codex = detectCodexConfig(codexPath);
    codexModel = codex.model;
    codexEffort = codex.effort;
  } catch {
    // Never throw on detection; degrade to empty detection.
  }
  return {
    cc: {
      model: detectedModel || null,
      family: inferModelFamily(detectedModel || ""),
    },
    codex: {
      model: codexModel || null,
      effort: codexEffort || null,
    },
  };
}

function sanitizeNullableString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function sanitizeNonEmptyString(value, fallback) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed : fallback;
}

function mergeProfileFromObject(base, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  if (typeof raw.primaryCodingPool === "string") {
    const pool = raw.primaryCodingPool.trim().toLowerCase();
    if (VALID_PRIMARY_POOLS.has(pool)) base.primaryCodingPool = pool;
  }
  if (raw.codex && typeof raw.codex === "object" && !Array.isArray(raw.codex)) {
    const codex = raw.codex;
    if ("dailyModel" in codex) base.codex.dailyModel = sanitizeNullableString(codex.dailyModel);
    if ("heavyModel" in codex) base.codex.heavyModel = sanitizeNullableString(codex.heavyModel);
    if ("imageModel" in codex) base.codex.imageModel = sanitizeNullableString(codex.imageModel);
    if ("dailyEffort" in codex) {
      base.codex.dailyEffort = sanitizeNonEmptyString(codex.dailyEffort, base.codex.dailyEffort);
    }
    if ("heavyEffort" in codex) {
      base.codex.heavyEffort = sanitizeNonEmptyString(codex.heavyEffort, base.codex.heavyEffort);
    }
    if (typeof codex.imageGen === "string") {
      const imageGen = codex.imageGen.trim().toLowerCase();
      if (VALID_IMAGE_GEN.has(imageGen)) base.codex.imageGen = imageGen;
    }
  }
  if (raw.pools && typeof raw.pools === "object" && !Array.isArray(raw.pools)) {
    for (const poolName of ["cc", "dsh", "zcode"]) {
      const poolRaw = raw.pools[poolName];
      if (!poolRaw || typeof poolRaw !== "object" || Array.isArray(poolRaw)) continue;
      if ("family" in poolRaw) {
        base.pools[poolName].family = sanitizeNonEmptyString(
          poolRaw.family,
          base.pools[poolName].family
        );
      }
      if ("defaultEffort" in poolRaw) {
        base.pools[poolName].defaultEffort = sanitizeNonEmptyString(
          poolRaw.defaultEffort,
          base.pools[poolName].defaultEffort
        );
      }
    }
  }
  if (raw.controller && typeof raw.controller === "object" && !Array.isArray(raw.controller)) {
    if ("uiModel" in raw.controller) {
      base.controller.uiModel = sanitizeNullableString(raw.controller.uiModel);
    }
    if (Array.isArray(raw.controller.notes)) {
      base.controller.notes = raw.controller.notes
        .filter((note) => typeof note === "string")
        .map((note) => note.trim())
        .filter(Boolean);
    }
  }
  return base;
}

function envValue(env, key) {
  if (!env || typeof env !== "object") return "";
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

function applyEnvOverrides(profile, env) {
  const primary = envValue(env, "TRIHELM_PRIMARY_POOL").toLowerCase();
  if (primary && VALID_PRIMARY_POOLS.has(primary)) profile.primaryCodingPool = primary;

  for (const [envKey, field] of [
    ["CODEX_DAILY_MODEL", "dailyModel"],
    ["CODEX_HEAVY_MODEL", "heavyModel"],
    ["CODEX_IMAGE_MODEL", "imageModel"],
  ]) {
    const value = envValue(env, envKey);
    if (!value) continue;
    const lower = value.toLowerCase();
    if (NULLABLE_MODEL_ENVS.has(envKey) && (lower === "none" || lower === "default")) {
      profile.codex[field] = null;
    } else {
      profile.codex[field] = value;
    }
  }

  const dailyEffort = envValue(env, "CODEX_DAILY_EFFORT");
  if (dailyEffort) profile.codex.dailyEffort = dailyEffort;
  const heavyEffort = envValue(env, "CODEX_HEAVY_EFFORT");
  if (heavyEffort) profile.codex.heavyEffort = heavyEffort;

  const imageGen = envValue(env, "TRIHELM_IMAGE_GEN").toLowerCase();
  if (imageGen && VALID_IMAGE_GEN.has(imageGen)) profile.codex.imageGen = imageGen;

  const ccFamily = envValue(env, "CC_MODEL_FAMILY");
  if (ccFamily) profile.pools.cc.family = ccFamily;

  const uiModel = envValue(env, "TRIHELM_UI_MODEL");
  if (uiModel) {
    const lower = uiModel.toLowerCase();
    profile.controller.uiModel = lower === "none" || lower === "default" ? null : uiModel;
  }

  return profile;
}

export function loadTrihelmProfile({
  profilePath,
  env = process.env,
  claudeSettingsPath,
  codexConfigPath,
  homeDir,
} = {}) {
  let exists = false;
  let parseError = null;
  const profile = cloneDefaultProfile();

  if (profilePath) {
    try {
      exists = fs.existsSync(profilePath);
    } catch {
      exists = false;
    }
    if (exists) {
      try {
        const parsed = JSON.parse(fs.readFileSync(profilePath, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          parseError = "Profile file must contain a JSON object.";
        } else {
          mergeProfileFromObject(profile, parsed);
        }
      } catch (err) {
        parseError = err && err.message ? String(err.message) : "Failed to parse profile JSON.";
      }
    }
  }

  applyEnvOverrides(profile, env);

  const detected = detectLocalCliModels({ claudeSettingsPath, codexConfigPath, homeDir });

  const ccFamilyConfigured = profile.pools.cc.family;
  const resolvedCcFamily =
    !ccFamilyConfigured || ccFamilyConfigured.toLowerCase() === "auto"
      ? detected.cc.family
      : ccFamilyConfigured;

  const resolvedDailyModel = profile.codex.dailyModel || detected.codex.model || null;
  const resolvedHeavyModel =
    profile.codex.heavyModel || profile.codex.dailyModel || detected.codex.model || null;
  const resolvedImageModel =
    profile.codex.imageModel || profile.codex.dailyModel || detected.codex.model || null;

  const effective = {
    schemaVersion: profile.schemaVersion,
    primaryCodingPool: profile.primaryCodingPool,
    codex: {
      ...profile.codex,
      resolvedDailyModel,
      resolvedHeavyModel,
      resolvedImageModel,
    },
    pools: {
      cc: { ...profile.pools.cc, family: resolvedCcFamily },
      dsh: { ...profile.pools.dsh },
      zcode: { ...profile.pools.zcode },
    },
    controller: {
      uiModel: profile.controller.uiModel,
      notes: [...profile.controller.notes],
    },
  };

  return {
    profilePath: profilePath || null,
    exists,
    parseError: parseError || null,
    detected,
    effective,
  };
}

export function resolveCodexModelAlias(requestedModel, effectiveProfile) {
  const codex =
    (effectiveProfile && effectiveProfile.effective && effectiveProfile.effective.codex) ||
    effectiveProfile?.codex ||
    {};
  if (requestedModel === undefined || requestedModel === null) {
    return codex.dailyModel || undefined;
  }
  if (typeof requestedModel !== "string") return undefined;
  const trimmed = requestedModel.trim();
  if (!trimmed) return codex.dailyModel || undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "daily") return codex.dailyModel || undefined;
  if (lower === "heavy") return codex.heavyModel || codex.dailyModel || undefined;
  if (lower === "image") return codex.imageModel || codex.dailyModel || undefined;
  return trimmed;
}

export function getPoolFamilyMap(effectiveProfile) {
  const pools = effectiveProfile?.pools || {};
  const ccConfigured = pools.cc?.family;
  const ccFamily =
    ccConfigured && String(ccConfigured).toLowerCase() !== "auto"
      ? String(ccConfigured)
      : effectiveProfile?.detected?.cc?.family || "unknown";
  return {
    cc: ccFamily,
    dsh: pools.dsh?.family || "deepseek",
    zcode: pools.zcode?.family || "glm",
    codex: "openai",
  };
}
