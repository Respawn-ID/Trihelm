#!/usr/bin/env node
import { execFile, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { Codex } from "@openai/codex-sdk";
import { ClaudeCodePool } from "./lib/cc-pool.mjs";
import { DshAcpPool } from "./lib/dsh-pool.mjs";
import { AcpPoolRegistry } from "./lib/acp-pool.mjs";
import {
  createExternalTelemetryScanner,
  parseKimiWireJsonl,
} from "./lib/external-telemetry.mjs";
import { ZcodeAppServerPool } from "./lib/zcode-pool.mjs";
import {
  classifyBackendError,
  createCooldownBlockedError,
  formatMcpErrorText,
} from "./lib/errors.mjs";
import {
  compactCodexItems,
  compactDshToolCalls,
  DEFAULT_INLINE_LIMIT,
  spillLargeOutput,
} from "./lib/output.mjs";
import {
  buildRuntimePath,
  findInPath,
  resolveClaudeBin,
  resolveCodexBin,
  resolveDshBin,
  resolveZcodeBin,
  resolveZcodeBuiltinConfig,
} from "./lib/paths.mjs";
import { auditScopeAfterRun, captureGitSnapshot, resolveScopeConfig } from "./lib/scope.mjs";
import {
  TelemetryStore,
  VALID_TASK_TYPES,
  evaluateCooldownEntry,
  resolveModelKey,
} from "./lib/telemetry.mjs";
import { parseVerdictResponse, prepareVerdictArgs, validateVerdictObject } from "./lib/verdict.mjs";
import {
  normalizePreference,
  recommendWorkerPool,
  resolveWorkerProfiles,
  VALID_PREFERENCES,
  WORKER_PROFILES,
  buildRoutingOverview,
} from "./lib/router.mjs";
import {
  DAG_LIMITS,
  DagExecutor,
  VALID_NODE_KINDS,
  validateDagSpec,
} from "./lib/dag.mjs";
import { normalizeConcurrency } from "./lib/worker-pool.mjs";
import {
  getPoolFamilyMap,
  loadTrihelmProfile,
  resolveCodexModelAlias,
} from "./lib/profile.mjs";
import * as profileLib from "./lib/profile.mjs";
import {
  calculateUsageCost,
  createPricingManager,
  discoverLocalGatewayPricingTargets,
  fetchSecondaryModelsPricing,
  normalizeTokenUsage,
  resolveModelPricing,
} from "./lib/pricing.mjs";
import {
  worktreeCheckpoint,
  worktreeCleanup,
  worktreeCreate,
  worktreeCreateAsync,
  worktreeList,
  worktreeMerge,
  worktreeRollback,
} from "./lib/worktree.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WAIT_JOB_SCRIPT = path.join(__dirname, "wait-job.mjs");

const SERVER_VERSION = "1.12.0";
const MONITOR_APP_URI = "ui://trihelm/monitor.html";
const MONITOR_APP_MIME = "text/html;profile=mcp-app";
const MONITOR_FALLBACK_HTML =
  "<!doctype html><html><body>Trihelm Monitor UI bundle not found.</body></html>";
const CODEX_BIN = resolveCodexBin();
const DSH_BIN = resolveDshBin();
const DSH_MAX_CONCURRENCY = normalizeConcurrency(process.env.DSH_MAX_CONCURRENCY);
const ZCODE_BIN = resolveZcodeBin();
const ZCODE_BUILTIN_CONFIG = resolveZcodeBuiltinConfig(ZCODE_BIN);
const ZCODE_MAX_CONCURRENCY = normalizeConcurrency(process.env.ZCODE_MAX_CONCURRENCY);
const CLAUDE_BIN = resolveClaudeBin({ env: process.env });
const CC_MAX_CONCURRENCY = normalizeConcurrency(process.env.CC_MAX_CONCURRENCY, {
  defaultValue: 3,
});
const RUNTIME_ENV = {
  ...process.env,
  PATH: buildRuntimePath({ env: process.env, claudeBin: CLAUDE_BIN }),
};
const DSH_DISABLED = /^(1|true|yes|on)$/i.test(
  String(process.env.DSH_DISABLED || process.env.TRIHELM_DISABLE_DSH || "").trim()
);
const CC_DISABLED = /^(1|true|yes|on)$/i.test(
  String(process.env.CC_DISABLED || process.env.TRIHELM_DISABLE_CC || "").trim()
);
const isWin32ClaudeShim = (p, platform = process.platform) =>
  platform === "win32" && typeof p === "string" && /\.(cmd|bat)$/i.test(p.trim());

function ccBinaryExists() {
  if (!CLAUDE_BIN || isWin32ClaudeShim(CLAUDE_BIN)) return false;
  if (CLAUDE_BIN === "claude") {
    return Boolean(
      findInPath(process.platform === "win32" ? ["claude.exe", "claude"] : ["claude"], {
        env: process.env,
        ...(process.platform === "win32" ? { exts: [".exe"] } : {}),
      })
    );
  }
  return fs.existsSync(CLAUDE_BIN);
}
// Soft-disable switch for the ZCode backend. `ZCODE_DISABLED=1` (or the
// alias `TRIHELM_DISABLE_ZCODE`) treats ZCode as entirely unavailable: no
// ZCode subprocess is ever spawned, ZCode tools fail fast with a clear error,
// and routing/DAG auto-selection skips the pool. This is a runtime opt-out for
// installs that keep ZCODE_BIN configured (e.g. for detection/status) but must
// not dispatch to it.
const ZCODE_DISABLED = /^(1|true|yes|on)$/i.test(
  String(process.env.ZCODE_DISABLED || process.env.TRIHELM_DISABLE_ZCODE || "").trim()
);
const JOBS_DIR =
  process.env.JOBS_DIR ||
  path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "plugin_data",
    "codex-dsh-orchestrator",
    "jobs"
  );
const METRICS_FILE =
  process.env.METRICS_FILE || path.join(path.dirname(JOBS_DIR), "metrics.json");
const DAGS_DIR = path.join(JOBS_DIR, "dags");
const PROFILE_FILE =
  process.env.TRIHELM_PROFILE_FILE || path.join(path.dirname(JOBS_DIR), "profile.json");
const DATA_DIR = path.dirname(JOBS_DIR);
const PLUGIN_DATA_DIR = DATA_DIR;

const kimiWireHighWater = new Map();
const KIMI_WIRE_HIGH_WATER_MAX_SESSIONS = 256;

async function readKimiPostTurnUsage({ sessionId, startedAt } = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const cleanId = sessionId.trim();
  if (cleanId.includes("/") || cleanId.includes("\\") || cleanId === "." || cleanId === "..") {
    return null;
  }
  const startedMs = Number(startedAt);
  const turnStartFloor = Number.isFinite(startedMs) && startedMs > 0 ? startedMs : 0;
  try {
    const root = path.join(os.homedir(), ".kimi-code", "sessions");
    const candidates = [];
    const direct = path.join(root, cleanId, "agents", "main", "wire.jsonl");
    candidates.push(direct);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      candidates.push(path.join(root, entry.name, cleanId, "agents", "main", "wire.jsonl"));
    }
    for (const wirePath of candidates) {
      try {
        if (!fs.existsSync(wirePath)) continue;
        const records = parseKimiWireJsonl(fs.readFileSync(wirePath, "utf8"), {
          sessionIdFallback: cleanId,
        });
        if (!records.length) continue;
        const hwm = kimiWireHighWater.get(cleanId) || { lastIndex: -1, lastTs: 0 };
        const total = {
          inputTokens: 0,
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          costUsd: 0,
        };
        let hasCost = false;
        let maxIndex = hwm.lastIndex;
        let maxTs = hwm.lastTs;
        let counted = 0;
        for (let i = 0; i < records.length; i += 1) {
          const rec = records[i];
          const ts = Number(rec.ts) || 0;
          if (ts < turnStartFloor) continue;
          if (i <= hwm.lastIndex) continue;
          // parseKimiWireJsonl reports rec.inputTokens as already cache-inclusive
          // (uncached + cacheRead + cacheWrite). Keep uncached in inputTokens here so
          // downstream normalizeAcpUsage sums inputTokens + cached + cacheCreation once.
          const cached = Number(rec.cachedInputTokens) || 0;
          const cacheWrite = Number(rec.cacheCreationInputTokens) || 0;
          const inputTotal = Number(rec.inputTokens) || 0;
          const uncached = Math.max(0, inputTotal - cached - cacheWrite);
          total.inputTokens += uncached;
          total.uncachedInputTokens += uncached;
          total.cachedInputTokens += cached;
          total.cacheCreationInputTokens += cacheWrite;
          total.outputTokens += Number(rec.outputTokens) || 0;
          total.thinkingTokens += Number(rec.thinkingTokens) || 0;
          if (typeof rec.cliCostUsd === "number" && Number.isFinite(rec.cliCostUsd)) {
            total.costUsd += rec.cliCostUsd;
            hasCost = true;
          }
          if (i > maxIndex) maxIndex = i;
          if (ts > maxTs) maxTs = ts;
          counted += 1;
        }
        if (counted > 0 || hwm.lastIndex < 0) {
          kimiWireHighWater.set(cleanId, { lastIndex: maxIndex, lastTs: maxTs });
          while (kimiWireHighWater.size > KIMI_WIRE_HIGH_WATER_MAX_SESSIONS) {
            const oldest = kimiWireHighWater.keys().next().value;
            kimiWireHighWater.delete(oldest);
          }
        }
        if (counted === 0) return null;
        if (!hasCost) delete total.costUsd;
        return total;
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

async function readAcpAgentPostTurnUsage(agentId, ctx = {}) {
  if (agentId !== "kimi") return null;
  try {
    return await readKimiPostTurnUsage(ctx);
  } catch {
    return null;
  }
}

const acpPoolRegistry = new AcpPoolRegistry({
  env: process.env,
  resolveCwd,
  resolveTimeoutMs,
  truncate,
  log,
  postTurnUsageReader: async ({ sessionId, startedAt, agentId } = {}) =>
    readAcpAgentPostTurnUsage(agentId, { sessionId, startedAt }),
});
const externalTelemetryScanner = createExternalTelemetryScanner({
  dataDir: PLUGIN_DATA_DIR,
});

function loadCurrentProfile() {
  const profile = loadTrihelmProfile({
    profilePath: PROFILE_FILE,
    env: process.env,
    catalog: pricingManager?.getCatalog?.() || null,
  });
  try {
    const rawAgents = profile.runtimeAcpAgents || profile.effective?.acpAgents || {};
    const agentsForRegistry = {};
    for (const [id, cfg] of Object.entries(rawAgents)) {
      agentsForRegistry[id] = {
        ...cfg,
        postTurnUsageReader: (ctx = {}) => readAcpAgentPostTurnUsage(id, ctx),
      };
    }
    acpPoolRegistry.syncAgents(agentsForRegistry);
  } catch (err) {
    log(`acpPoolRegistry.syncAgents warning: ${err?.message || err}`);
  }
  return profile;
}
function getRuntimeProfile() {
  return loadCurrentProfile();
}

const PRICING_CACHE_FILE =
  process.env.TRIHELM_PRICING_CACHE_FILE ||
  path.join(DATA_DIR, "models-dev-pricing.json");

const pricingManager = createPricingManager({
  cacheFile: PRICING_CACHE_FILE,
  env: process.env,
});

const SECONDARY_PRICING_TTL_MS = 300_000;
let secondaryPricingCache = {
  signature: null,
  fetchedAtMs: 0,
  catalog: null,
  inFlight: null,
  generation: 0,
};

function secondaryPricingTargetKey(target) {
  if (typeof target === "string") return target.trim();
  if (target && typeof target === "object") {
    return JSON.stringify({
      url: String(target.url || "").trim(),
      source: target.source || null,
      token: target.token || null,
    });
  }
  return String(target || "");
}

function stripUrlUserinfo(rawUrl) {
  if (typeof rawUrl !== "string") return rawUrl;
  try {
    if (!/^https?:\/\//i.test(rawUrl.trim())) return rawUrl;
    const parsed = new URL(rawUrl.trim());
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return rawUrl.replace(/^(https?:\/\/)[^@/\s]+@/i, "$1");
  }
}

function sanitizeAcpAgentPublic(agent, effectiveAcpAgent = null) {
  if (!agent || typeof agent !== "object") return agent;
  const id = agent.id;
  const cfg = effectiveAcpAgent || {};
  const command =
    typeof agent.command === "string"
      ? path.basename(agent.command)
      : typeof cfg.command === "string"
        ? path.basename(cfg.command)
        : agent.command ?? null;
  const maxConcurrency =
    agent.maxConcurrency ??
    agent.stats?.maxConcurrency ??
    cfg.maxConcurrency ??
    null;
  let publicStats = agent.stats || undefined;
  if (publicStats && typeof publicStats === "object") {
    const { args: _omitArgs, ...restStats } = publicStats;
    publicStats = restStats;
  }
  return {
    id,
    label: agent.label ?? cfg.label ?? id,
    command,
    enabled: agent.enabled !== false,
    available: agent.available === true,
    model: agent.model ?? cfg.model ?? null,
    defaultEffort: agent.defaultEffort ?? cfg.defaultEffort ?? null,
    family: agent.family ?? cfg.family ?? null,
    ...(maxConcurrency !== null ? { maxConcurrency } : {}),
    ...(agent.source || cfg.source ? { source: agent.source || cfg.source } : {}),
    ...(publicStats ? { stats: publicStats } : {}),
  };
}

function sanitizePublicPricing(profilePricing = null) {
  if (!profilePricing || typeof profilePricing !== "object") return profilePricing;
  const out = { ...profilePricing };
  if (Array.isArray(out.secondaryUrls)) {
    out.secondaryUrls = out.secondaryUrls.map(stripUrlUserinfo);
  }
  if (out.secondaryUrls && !Array.isArray(out.secondaryUrls)) delete out.secondaryUrls;
  return out;
}

function buildPublicRuntimeProfile(runtimeProfile, liveAcpById = null) {
  const upstreamSanitize =
    typeof profileLib.sanitizePublicProfile === "function"
      ? profileLib.sanitizePublicProfile
      : null;
  let base = runtimeProfile;
  if (upstreamSanitize) {
    try {
      const sanitized = upstreamSanitize(runtimeProfile);
      if (sanitized && typeof sanitized === "object") base = sanitized;
    } catch {}
  }
  const cloneShallow = (obj) => (obj && typeof obj === "object" ? { ...obj } : obj);
  const out = cloneShallow(base) || {};
  if (base.effective && typeof base.effective === "object") {
    out.effective = { ...base.effective };
    if (base.effective.acpAgents && typeof base.effective.acpAgents === "object") {
      out.effective.acpAgents = Object.fromEntries(
        Object.entries(base.effective.acpAgents).map(([id, cfg]) => {
          if (!cfg || typeof cfg !== "object") return [id, cfg];
          const live = liveAcpById && typeof liveAcpById.get === "function" ? liveAcpById.get(id) : null;
          const clean = sanitizeAcpAgentPublic(
            {
              ...cfg,
              ...(live ? { available: live.available === true } : {}),
              stats: undefined,
            },
            cfg
          );
          delete clean.stats;
          if (cfg.defaultEffort === undefined || cfg.defaultEffort === null) {
            delete clean.defaultEffort;
          }
          if (cfg.family === undefined || cfg.family === null) delete clean.family;
          if (cfg.label === undefined) delete clean.label;
          return [id, clean];
        })
      );
    }
    out.effective.pricing = sanitizePublicPricing(base.effective.pricing);
  }
  if (base.detected && typeof base.detected === "object" && base.detected.acpAgents) {
    out.detected = { ...base.detected };
    if (typeof base.detected.acpAgents === "object" && !Array.isArray(base.detected.acpAgents)) {
      out.detected.acpAgents = Object.fromEntries(
        Object.entries(base.detected.acpAgents).map(([id, cfg]) => {
          if (!cfg || typeof cfg !== "object") return [id, cfg];
          const clean = { ...cfg };
          delete clean.args;
          return [id, clean];
        })
      );
    }
  }
  if (base.resolved && typeof base.resolved === "object") {
    out.resolved = {
      ...base.resolved,
      ...(out.effective ? { effective: out.effective } : {}),
      ...(out.detected ? { detected: out.detected } : {}),
    };
  }
  return out;
}

async function getSecondaryPricingCatalog(
  profilePricing = null,
  { forceRefresh = false } = {}
) {
  if (String(process.env.TRIHELM_PRICING_DISABLE_FETCH || "").trim() === "1") {
    return null;
  }
  try {
    const autoDiscover = profilePricing?.autoDiscoverLocalGateway !== false;
    const discovered = autoDiscover ? discoverLocalGatewayPricingTargets() : [];
    const explicitUrls = Array.isArray(profilePricing?.secondaryUrls)
      ? profilePricing.secondaryUrls.filter((u) => typeof u === "string" && u.trim())
      : [];
    const targets = [...(Array.isArray(discovered) ? discovered : []), ...explicitUrls];
    const canonicalUrls = Array.from(
      new Set(targets.map(secondaryPricingTargetKey).filter(Boolean))
    ).sort();
    const signature = JSON.stringify({ targets: canonicalUrls, autoDiscoverLocalGateway: autoDiscover });
    const now = Date.now();
    const hasFreshCache =
      secondaryPricingCache.signature === signature &&
      secondaryPricingCache.catalog !== null &&
      now - secondaryPricingCache.fetchedAtMs < SECONDARY_PRICING_TTL_MS;
    if (!forceRefresh && hasFreshCache) return secondaryPricingCache.catalog;
    if (
      secondaryPricingCache.inFlight &&
      secondaryPricingCache.inFlight.signature === signature
    ) {
      return await secondaryPricingCache.inFlight.promise;
    }

    const myGeneration = (secondaryPricingCache.generation || 0) + 1;
    secondaryPricingCache.generation = myGeneration;

    const fetchPromise = (async () => {
      try {
        // Pass explicit secondaryUrls only once (via targets); omit them from
        // profilePricing so fetchSecondaryModelsPricing cannot queue them twice.
        const pricingOpts =
          profilePricing && typeof profilePricing === "object"
            ? { ...profilePricing, secondaryUrls: [] }
            : profilePricing;
        const catalog = await fetchSecondaryModelsPricing(targets, {
          timeoutMs: 3000,
          env: process.env,
          profilePricing: pricingOpts,
        });
        if (catalog && typeof catalog === "object") {
          if (secondaryPricingCache.generation === myGeneration) {
            secondaryPricingCache.signature = signature;
            secondaryPricingCache.fetchedAtMs = Date.now();
            secondaryPricingCache.catalog = catalog;
          }
          return catalog;
        }
        return secondaryPricingCache.signature === signature
          ? secondaryPricingCache.catalog
          : null;
      } catch (err) {
        log(`secondary pricing fetch warning: ${err?.message || err}`);
        return secondaryPricingCache.signature === signature
          ? secondaryPricingCache.catalog
          : null;
      } finally {
        if (
          secondaryPricingCache.inFlight?.promise === fetchPromise &&
          secondaryPricingCache.generation === myGeneration
        ) {
          secondaryPricingCache.inFlight = null;
        }
      }
    })();
    secondaryPricingCache.inFlight = {
      signature,
      generation: myGeneration,
      promise: fetchPromise,
    };
    return await fetchPromise;
  } catch {
    return null;
  }
}
try {
  loadCurrentProfile();
} catch {}const telemetry = new TelemetryStore(METRICS_FILE);
const workerProfiles = resolveWorkerProfiles(WORKER_PROFILES, process.env);
// `resolveWorkerProfiles` embeds each pool's soft budget on its profile; expose
// the flat `{ poolId: budget }` shape the router also accepts so callers can
// override or introspect budgets without duplicating the env parsing.
const softBudgets = Object.fromEntries(
  Object.entries(workerProfiles)
    .map(([id, profile]) => [id, profile.softBudget ?? profile.dailySoftCalls])
    .filter(([, budget]) => Number.isFinite(Number(budget)) && Number(budget) > 0)
);

const DEFAULT_SYNC_TIMEOUT_MS = 150_000; // 2.5 min (safely under 3 min MCP call limit)
const DEFAULT_ASYNC_TIMEOUT_MS = 1_800_000; // 30 min for deep reasoning / large tasks
const MAX_WAIT_SECONDS = 120; // cap long-poll at 2 min
const MAX_TEXT_CHARS = 120_000;
const MAX_PERSISTED_JOBS = 50;

function log(...args) {
  process.stderr.write(`[codex-dsh-orchestrator] ${args.join(" ")}\n`);
}

function truncate(str, max = MAX_TEXT_CHARS) {
  if (typeof str !== "string") return "";
  if (str.length <= max) return str;
  return `${str.slice(0, max)}\n\n...[truncated ${str.length - max} chars]`;
}

function resolveCwd(cwd) {
  const target = cwd ? path.resolve(cwd) : process.cwd();
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error(`Working directory does not exist: ${target}`);
  }
  return target;
}

function resolveTimeoutMs(args, isAsync) {
  const raw = Number(args?.timeoutMs);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return isAsync ? DEFAULT_ASYNC_TIMEOUT_MS : DEFAULT_SYNC_TIMEOUT_MS;
}

function createAbortError(message = "Aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Cross-process liveness probe used to decide whether an on-disk `running` /
 * `cancelling` job still has a live owner. `process.kill(pid, 0)` performs
 * permission and existence checks without signalling the process.
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function applyAcceptanceToPrompt(prompt, acceptance) {
  if (typeof acceptance !== "string" || !acceptance.trim()) return prompt;
  return `${prompt}\n\nAcceptance criteria: ${acceptance.trim()}`;
}

function enforceCooldownCheck(toolName, args) {
  if (args?.ignoreCooldown === true) return;
  const check = telemetry.checkCooldown(toolName, args);
  if (check.blocked) {
    throw createCooldownBlockedError(check);
  }
}

function attachTelemetryOutcome(payload, record) {
  if (!payload || typeof payload !== "object" || !record) return payload;
  if (record.taskSummary) {
    payload.taskSummary = record.taskSummary;
  }
  if (record.loopStatus) {
    payload.loopWarning = record.loopStatus;
  }
  return payload;
}

// ---------------------------------------------------------------------------
// 1. Codex Runner (@openai/codex-sdk streamed + official `codex review`)
// ---------------------------------------------------------------------------

function createCodexClient() {
  return new Codex({
    codexPathOverride: CODEX_BIN,
  });
}

function resolveInputImages(images, cwd) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const resolved = [];
  for (const raw of images) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const abs = path.isAbsolute(raw.trim()) ? raw.trim() : path.resolve(cwd, raw.trim());
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Input image file does not exist: ${abs}`);
    }
    resolved.push(abs);
  }
  return resolved;
}

const VALID_TASK_TYPE_SET = new Set(VALID_TASK_TYPES);

/**
 * Shared strict `taskType` validator for every backend. Omitted values stay
 * omitted so telemetry can apply its tool/verdict-aware default (`review` for
 * verifier turns, `general` otherwise); anything provided must be one of the
 * documented adaptive task categories.
 */
function validateTaskType(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error(
      `Invalid taskType ${JSON.stringify(raw)}; expected a string. Valid values: ${VALID_TASK_TYPES.join(
        ", "
      )}.`
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (!VALID_TASK_TYPE_SET.has(normalized)) {
    throw new Error(
      `Invalid taskType ${JSON.stringify(raw)}. Valid values: ${VALID_TASK_TYPES.join(", ")}.`
    );
  }
  return normalized;
}

function validateReasoningEffort(raw, toolLabel = "tool") {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(
      `Invalid reasoningEffort for ${toolLabel} ${JSON.stringify(
        raw
      )}: expected a non-empty string (for example "low", "medium", "high", "xhigh", "max").`
    );
  }
  return raw.trim();
}

function normalizeReasoningEffortArgs(args, toolLabel = "tool") {
  if (!args || typeof args !== "object") return args;
  if (!Object.prototype.hasOwnProperty.call(args, "reasoningEffort")) return args;
  const normalized = validateReasoningEffort(args.reasoningEffort, toolLabel);
  const next = { ...args };
  if (normalized === undefined) {
    delete next.reasoningEffort;
  } else {
    next.reasoningEffort = normalized;
  }
  return next;
}

function validateOptionalPositiveNumber(raw, label) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new Error(
      `Invalid ${label} ${JSON.stringify(raw)}: expected a positive number (omit for unlimited).`
    );
  }
  return raw;
}

function validateOptionalPositiveInteger(raw, label) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new Error(
      `Invalid ${label} ${JSON.stringify(raw)}: expected a positive integer (omit for unlimited).`
    );
  }
  return raw;
}

function validateOptionalBoolean(raw, label) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new Error(`Invalid ${label} ${JSON.stringify(raw)}: expected a boolean.`);
  }
  return raw;
}

function validateCheckpointControlArgs(args, toolLabel = "tool") {
  validateOptionalBoolean(args?.autoCheckpoint, `autoCheckpoint for ${toolLabel}`);
  validateOptionalBoolean(
    args?.rollbackOnScopeViolation,
    `rollbackOnScopeViolation for ${toolLabel}`
  );
}

function isGitRepositoryPath(cwd) {
  if (!cwd || typeof cwd !== "string") return false;
  try {
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return false;
    const res = spawnSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return !res.error && res.status === 0 && String(res.stdout || "").trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Attempts a pre-turn checkpoint and distinguishes a non-Git directory
 * (`eligible: false`) from a Git repo/worktree where checkpoint creation
 * failed (`eligible: true, error`).
 */
function createWorktreeCheckpointDetailed(cwd, label) {
  try {
    const cp = worktreeCheckpoint({ worktreePath: cwd, label });
    if (cp && typeof cp.checkpointId === "string") {
      return { eligible: true, checkpointId: cp.checkpointId, error: null };
    }
    const eligible = isGitRepositoryPath(cwd);
    return {
      eligible,
      checkpointId: null,
      error: eligible ? "worktreeCheckpoint returned no checkpointId" : null,
    };
  } catch (err) {
    const message = err?.stderr?.toString()?.trim() || err?.message || String(err);
    const eligible = isGitRepositoryPath(cwd);
    return {
      eligible,
      checkpointId: null,
      error: eligible ? message : null,
      reason: message,
    };
  }
}

function createPreTurnCheckpoint(
  cwd,
  label,
  { rollbackOnScopeViolation = false, toolLabel = "tool" } = {}
) {
  const res = createWorktreeCheckpointDetailed(cwd, label);
  if (res.checkpointId) {
    return { checkpointId: res.checkpointId, checkpointError: null };
  }
  if (res.eligible && rollbackOnScopeViolation) {
    const err = new Error(
      `Pre-turn checkpoint creation failed in git repository ${cwd} for ${toolLabel}: ${res.error}. Refusing to proceed with rollbackOnScopeViolation enabled because writes would be unprotected.`
    );
    err.checkpointError = res.error;
    err.code = "CHECKPOINT_CREATE_FAILED";
    throw err;
  }
  return {
    checkpointId: null,
    checkpointError: res.eligible ? res.error : null,
  };
}

function scopeAuditHasViolations(scopeAudit) {
  const violations = scopeAudit?.violations;
  if (Array.isArray(violations)) return violations.length > 0;
  if (typeof violations === "number") return violations > 0;
  if (typeof violations === "string") return violations.trim().length > 0;
  return false;
}

function maybeRollbackAfterScopeViolation({
  cwd,
  checkpointId,
  rollbackOnScopeViolation,
  scopeAudit,
}) {
  if (!rollbackOnScopeViolation || !checkpointId) return null;
  if (!scopeAuditHasViolations(scopeAudit)) return null;
  try {
    const rollbackInfo = worktreeRollback({ worktreePath: cwd, checkpointId });
    return rollbackInfo && typeof rollbackInfo === "object"
      ? rollbackInfo
      : { rolledBack: false, checkpointId };
  } catch (err) {
    return {
      rolledBack: false,
      checkpointId,
      error: err?.message || String(err),
    };
  }
}

/**
 * Lightweight execution diagnostics surfaced on async job progress snapshots
 * and terminal results (CC scope-hook blocks, assistant turn counts, and
 * pre-turn checkpoint/rollback markers).
 */
function pickExecutionDiagnostics(source) {
  if (!source || typeof source !== "object") return null;
  const out = {};
  const hookBlocks = Array.isArray(source.hookBlocks) ? source.hookBlocks : null;
  if (hookBlocks) out.hookBlocks = hookBlocks;
  if (Number.isFinite(source.hookBlocksCount)) out.hookBlocksCount = source.hookBlocksCount;
  const assistantTurns = Number.isFinite(source.assistantTurns)
    ? source.assistantTurns
    : Number.isFinite(source.completedTurns)
      ? source.completedTurns
      : null;
  if (assistantTurns !== null) out.assistantTurns = assistantTurns;
  if (typeof source.checkpointId === "string" && source.checkpointId) {
    out.checkpointId = source.checkpointId;
  }
  if (typeof source.rolledBack === "boolean") out.rolledBack = source.rolledBack;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Resolve the concrete Codex model identity used for cooldown keys, job
 * metadata, and telemetry. Unlike the CLI invocation, this falls back to the
 * auto-detected ~/.codex/config.toml model so inherited defaults and explicit
 * slugs share the exact same cooldown/telemetry key.
 */
function resolveCodexTelemetryModel(requestedModel, effectiveProfile) {
  const codex =
    (effectiveProfile && effectiveProfile.effective && effectiveProfile.effective.codex) ||
    effectiveProfile?.codex ||
    {};
  if (requestedModel === undefined || requestedModel === null) {
    return codex.resolvedDailyModel || null;
  }
  if (typeof requestedModel !== "string") return null;
  const trimmed = requestedModel.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === "daily") return codex.resolvedDailyModel || null;
  if (lower === "heavy") return codex.resolvedHeavyModel || codex.resolvedDailyModel || null;
  if (lower === "image") return codex.resolvedImageModel || codex.resolvedDailyModel || null;
  return trimmed;
}

function resolveCodexDefaultEffort(requestedModel, effectiveProfile) {
  const codex =
    (effectiveProfile && effectiveProfile.effective && effectiveProfile.effective.codex) ||
    effectiveProfile?.codex ||
    {};
  const daily = typeof codex.dailyEffort === "string" && codex.dailyEffort.trim() ? codex.dailyEffort.trim() : null;
  const heavy = typeof codex.heavyEffort === "string" && codex.heavyEffort.trim() ? codex.heavyEffort.trim() : null;
  if (requestedModel === undefined || requestedModel === null) return daily;
  if (typeof requestedModel !== "string") return daily;
  const trimmed = requestedModel.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === "daily" || lower === "image") return daily;
  if (lower === "heavy") return heavy || daily;
  if (
    codex.resolvedHeavyModel &&
    trimmed === codex.resolvedHeavyModel &&
    codex.resolvedHeavyModel !== codex.resolvedDailyModel
  ) {
    return heavy || daily;
  }
  return daily;
}

/**
 * Resolve Codex role aliases ("daily" / "heavy" / "image" / omitted) against
 * the live profile before cooldown checks, job metadata, and telemetry, so
 * those always record the actual concrete model slug. When no model resolves,
 * `model` is omitted entirely so Codex CLI inherits ~/.codex/config.toml.
 * When `reasoningEffort` is omitted, inherit the role-matched effort from
 * `profile.effective.codex` so `~/.codex/config.toml` cannot silently override
 * the profile's daily/heavy effort setting.
 */
function resolveCodexArgsWithTelemetry(args) {
  const effectiveProfile = getRuntimeProfile().effective;
  const requestedModel = args?.model;
  const resolvedModel = resolveCodexModelAlias(requestedModel, effectiveProfile);
  const effectiveArgs = { ...(args || {}) };
  if (typeof resolvedModel === "string" && resolvedModel.trim()) {
    effectiveArgs.model = resolvedModel.trim();
  } else {
    delete effectiveArgs.model;
  }
  const hasExplicitEffort =
    args &&
    Object.prototype.hasOwnProperty.call(args, "reasoningEffort") &&
    args.reasoningEffort !== undefined;
  if (!hasExplicitEffort) {
    const defaultEffort = resolveCodexDefaultEffort(requestedModel, effectiveProfile);
    if (defaultEffort) effectiveArgs.reasoningEffort = defaultEffort;
  }
  const telemetryModel = resolveCodexTelemetryModel(requestedModel, effectiveProfile);
  const telemetryArgs = { ...(args || {}) };
  if (telemetryModel) telemetryArgs.model = telemetryModel;
  else delete telemetryArgs.model;
  return { effectiveArgs, telemetryArgs };
}

function resolveEffectiveCodexArgs(args) {
  return resolveCodexArgsWithTelemetry(args).effectiveArgs;
}

function validateCodexArgs(args) {
  if (!args?.prompt || typeof args.prompt !== "string") {
    throw new Error("`prompt` (string) is required.");
  }
  validateTaskType(args.taskType);
  validateCheckpointControlArgs(args, "codex_run");
  const reasoningEffort = validateReasoningEffort(args.reasoningEffort, "codex_run");
  const cwd = resolveCwd(args.cwd);
  resolveInputImages(args.images, cwd);
  const effectiveArgs = {
    ...args,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    prompt: applyAcceptanceToPrompt(args.prompt, args.acceptance),
  };
  return { ...prepareVerdictArgs("codex", effectiveArgs), reasoningEffort };
}

function validateCodexReviewArgs(args) {
  validateTaskType(args?.taskType);
  const reasoningEffort = validateReasoningEffort(args?.reasoningEffort, "codex_review");
  resolveCwd(args?.cwd);
  const effectiveArgs = { ...(args || {}) };
  if (reasoningEffort !== undefined) effectiveArgs.reasoningEffort = reasoningEffort;
  else delete effectiveArgs.reasoningEffort;
  return effectiveArgs;
}

async function runCodex(args, { signal, onProgress, isAsync = false, deadlineAt = null } = {}) {
  const verdictPrep = validateCodexArgs(args);
  const cwd = resolveCwd(args.cwd);
  const sandboxMode = verdictPrep.active
    ? verdictPrep.sandboxMode
    : args.sandboxMode || "read-only";
  const approvalPolicy = args.approvalPolicy || "never";
  const timeoutMs = resolveTimeoutMs(args, isAsync);
  // The caller's admission deadline caps the turn: an already-expired deadline
  // fails fast instead of launching one more Codex thread, and the remaining
  // budget (never more than `timeoutMs`) bounds the streamed turn.
  let effectiveTimeoutMs = timeoutMs;
  if (Number.isFinite(deadlineAt)) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      const err = new Error(
        `Codex timed out after ${timeoutMs}ms (deadline exhausted before the backend prompt could start)`
      );
      err.timedOut = true;
      throw err;
    }
    effectiveTimeoutMs = Math.min(timeoutMs, remaining);
  }
  const scopeConfig = resolveScopeConfig(args);
  const shouldAuditScope = sandboxMode !== "read-only" || scopeConfig.hasExplicitScope;
  const beforeSnapshot = shouldAuditScope ? captureGitSnapshot(cwd) : null;
  const autoCheckpointRequested =
    args.autoCheckpoint === true || args.rollbackOnScopeViolation === true;
  const rollbackOnScopeViolation = args.rollbackOnScopeViolation === true;
  let preTurnCheckpointId = null;
  let checkpointError = null;
  if (autoCheckpointRequested) {
    const cp = createPreTurnCheckpoint(cwd, "codex_run pre-turn", {
      rollbackOnScopeViolation,
      toolLabel: "codex_run",
    });
    preTurnCheckpointId = cp.checkpointId;
    checkpointError = cp.checkpointError;
  }

  const threadOptions = {
    workingDirectory: cwd,
    sandboxMode,
    approvalPolicy,
    skipGitRepoCheck: args.skipGitRepoCheck ?? true,
  };
  if (args.model) threadOptions.model = String(args.model);
  if (verdictPrep.reasoningEffort) {
    threadOptions.modelReasoningEffort = String(verdictPrep.reasoningEffort);
  }
  if (Array.isArray(args.additionalDirectories) && args.additionalDirectories.length > 0) {
    threadOptions.additionalDirectories = args.additionalDirectories.map(String);
  }

  const codex = createCodexClient();
  const thread = args.threadId
    ? codex.resumeThread(String(args.threadId), threadOptions)
    : codex.startThread(threadOptions);

  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;

  const onExternalAbort = () => {
    externallyAborted = true;
    controller.abort(createAbortError("Cancelled by caller"));
  };
  if (signal) {
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, effectiveTimeoutMs);

  const progress = {
    stage: "starting",
    threadId: args.threadId ? String(args.threadId) : null,
    model: args.model ? String(args.model) : "default",
    reasoningEffort: verdictPrep.reasoningEffort ? String(verdictPrep.reasoningEffort) : null,
    verdictMode: verdictPrep.active,
    commandsRun: 0,
    filesChanged: 0,
    reasoningSteps: 0,
    lastActivity: "Launching Codex CLI",
    checkpointId: preTurnCheckpointId,
    rolledBack: false,
  };
  const emitProgress = () => {
    if (onProgress) onProgress({ ...progress });
  };
  emitProgress();

  try {
    const turnOptions = { signal: controller.signal };
    if (verdictPrep.outputSchema && typeof verdictPrep.outputSchema === "object") {
      turnOptions.outputSchema = verdictPrep.outputSchema;
    }

    const inputImages = resolveInputImages(args.images, cwd);
    const turnInput =
      inputImages.length > 0
        ? [
            { type: "text", text: verdictPrep.prompt },
            ...inputImages.map((imgPath) => ({ type: "local_image", path: imgPath })),
          ]
        : verdictPrep.prompt;

    const { events } = await thread.runStreamed(turnInput, turnOptions);
    const items = [];
    let finalResponse = "";
    let usage = null;
    let turnFailure = null;

    for await (const event of events) {
      if (event.type === "thread.started") {
        progress.threadId = event.thread_id;
        progress.stage = "running";
        progress.lastActivity = "Thread started";
        emitProgress();
      } else if (event.type === "turn.started") {
        progress.stage = "reasoning";
        progress.lastActivity = "Turn started";
        emitProgress();
      } else if (event.type === "item.started") {
        const item = event.item;
        if (item?.type === "command_execution") {
          progress.lastActivity = `Running command: ${truncate(item.command || "", 120)}`;
          emitProgress();
        } else if (item?.type === "web_search") {
          progress.lastActivity = `Web search: ${truncate(item.query || "", 120)}`;
          emitProgress();
        }
      } else if (event.type === "item.completed") {
        const item = event.item;
        if (item) items.push(item);
        if (item?.type === "agent_message" && typeof item.text === "string") {
          finalResponse = item.text;
          progress.lastActivity = `Message generated (${finalResponse.length} chars)`;
        } else if (item?.type === "reasoning") {
          progress.reasoningSteps += 1;
          progress.lastActivity = `Reasoning step #${progress.reasoningSteps}`;
        } else if (item?.type === "command_execution") {
          progress.commandsRun += 1;
          progress.lastActivity = `Command #${progress.commandsRun} exited (${item.exit_code ?? "?"})`;
        } else if (item?.type === "file_change") {
          progress.filesChanged += Array.isArray(item.changes) ? item.changes.length : 1;
          progress.lastActivity = `Updated ${progress.filesChanged} file(s)`;
        }
        emitProgress();
      } else if (event.type === "turn.completed") {
        usage = event.usage || null;
        progress.stage = "completed";
        progress.lastActivity = "Turn completed";
        emitProgress();
      } else if (event.type === "turn.failed") {
        turnFailure = event.error?.message || "Codex turn failed";
        break;
      } else if (event.type === "error") {
        turnFailure = event.message || "Codex stream error";
        break;
      }
    }

    if (externallyAborted) {
      throw createAbortError("Job cancelled");
    }
    if (timedOut) {
      throw new Error(
        `Codex timed out after ${timeoutMs}ms${isAsync ? "" : " (use async: true for long-running reasoning tasks)"}`
      );
    }
    if (turnFailure) {
      throw new Error(turnFailure);
    }

    const fileChanges = [];
    const commands = [];
    const errors = [];

    for (const item of items) {
      if (item.type === "file_change") {
        fileChanges.push({ status: item.status, changes: item.changes });
      } else if (item.type === "command_execution") {
        commands.push({
          command: item.command,
          status: item.status,
          exitCode: item.exit_code ?? null,
        });
      } else if (item.type === "error") {
        errors.push(item.message);
      }
    }

    const spilled = spillLargeOutput(finalResponse, {
      jobsDir: JOBS_DIR,
      prefix: "codex-run",
      inlineLimit: args.maxResponseChars || DEFAULT_INLINE_LIMIT,
    });
    const compacted = compactCodexItems(fileChanges, commands, { jobsDir: JOBS_DIR });

    const payload = {
      backend: "codex-sdk",
      threadId: thread.id || progress.threadId,
      cwd,
      sandboxMode,
      model: args.model ? String(args.model) : undefined,
      verdictMode: verdictPrep.active || undefined,
      finalResponse: spilled.text,
      ...(spilled.truncated
        ? {
            outputTruncated: true,
            outputTotalChars: spilled.totalChars,
            outputTotalLines: spilled.totalLines,
            ...(spilled.extractedErrorLines > 0
              ? { extractedErrorLines: spilled.extractedErrorLines }
              : {}),
            outputFile: spilled.outputFile,
          }
        : {}),
      fileChanges: compacted.fileChanges,
      ...(compacted.fileChangesSummary ? { fileChangesSummary: compacted.fileChangesSummary } : {}),
      ...(compacted.fileChangesLogFile ? { fileChangesLogFile: compacted.fileChangesLogFile } : {}),
      commands: compacted.commands,
      ...(compacted.commandsSummary ? { commandsSummary: compacted.commandsSummary } : {}),
      ...(compacted.commandsLogFile ? { commandsLogFile: compacted.commandsLogFile } : {}),
      errors,
      usage,
    };

    if (verdictPrep.active) {
      const parsed = parseVerdictResponse(finalResponse, { cwd, strictEvidence: true });
      if (parsed.ok) {
        payload.parsedVerdict = parsed.verdict;
        if (parsed.consistencyWarning) {
          payload.verdictConsistencyWarning = parsed.consistencyWarning;
        }
        if (parsed.evidenceWarnings?.length > 0) {
          payload.verdictEvidenceWarnings = parsed.evidenceWarnings;
        }
      } else {
        payload.verdictParseWarning = parsed.warning;
      }
    }

    if (beforeSnapshot) {
      payload.scopeAudit = auditScopeAfterRun(cwd, beforeSnapshot, scopeConfig);
    }
    payload.checkpointId = preTurnCheckpointId;
    payload.rolledBack = false;
    if (checkpointError) payload.checkpointError = checkpointError;
    const rollbackInfo = maybeRollbackAfterScopeViolation({
      cwd,
      checkpointId: preTurnCheckpointId,
      rollbackOnScopeViolation,
      scopeAudit: payload.scopeAudit,
    });
    if (rollbackInfo) {
      payload.rolledBack = rollbackInfo.rolledBack === true;
      payload.rollbackInfo = rollbackInfo;
    }

    return payload;
  } catch (err) {
    const activeThreadId = thread.id || progress.threadId || null;
    let outErr = err;
    if (externallyAborted) {
      outErr = createAbortError("Job cancelled");
    } else if (timedOut) {
      outErr = new Error(
        `Codex timed out after ${timeoutMs}ms${isAsync ? "" : " (use async: true for long-running reasoning tasks)"}`
      );
    }
    if (beforeSnapshot && outErr && typeof outErr === "object") {
      try {
        const partialScopeAudit = auditScopeAfterRun(cwd, beforeSnapshot, scopeConfig);
        if (partialScopeAudit) outErr.scopeAudit = partialScopeAudit;
      } catch {}
    }
    if (preTurnCheckpointId && outErr && typeof outErr === "object") {
      outErr.checkpointId = preTurnCheckpointId;
    }
    if (checkpointError && outErr && typeof outErr === "object" && !outErr.checkpointError) {
      outErr.checkpointError = checkpointError;
    }
    const rollbackInfo = maybeRollbackAfterScopeViolation({
      cwd,
      checkpointId: preTurnCheckpointId,
      rollbackOnScopeViolation,
      scopeAudit: outErr && typeof outErr === "object" ? outErr.scopeAudit : null,
    });
    if (rollbackInfo && outErr && typeof outErr === "object") {
      outErr.rolledBack = rollbackInfo.rolledBack === true;
      outErr.rollbackInfo = rollbackInfo;
    }
    if (activeThreadId && outErr && typeof outErr === "object" && !outErr.threadId) {
      outErr.threadId = activeThreadId;
    }
    throw outErr;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  }
}

function runProcess(
  bin,
  procArgs,
  { cwd, stdinText, timeoutMs = DEFAULT_SYNC_TIMEOUT_MS, signal, onProgress } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError("Job cancelled"));
      return;
    }

    const child = spawn(bin, procArgs, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let lastEmit = 0;

    const killChild = () => {
      if (!child.killed) child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, 3000);
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const maybeEmit = () => {
      if (!onProgress) return;
      const now = Date.now();
      if (now - lastEmit < 1000) return;
      lastEmit = now;
      const lines = (stdout || stderr).trim().split("\n");
      onProgress({
        stage: "running",
        stdoutChars: stdout.length,
        stderrChars: stderr.length,
        lastLine: truncate(lines[lines.length - 1] || "", 160),
      });
    };

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      maybeEmit();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      maybeEmit();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (cancelled) {
        reject(createAbortError("Job cancelled"));
        return;
      }
      resolve({ code, signal: sig, timedOut, stdout, stderr });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

async function runCodexReview(args, { signal, onProgress, isAsync = false } = {}) {
  const cwd = resolveCwd(args?.cwd);
  const timeoutMs = resolveTimeoutMs(args, isAsync);

  const cliArgs = ["review"];
  if (args?.model) {
    cliArgs.push("-c", `model=${JSON.stringify(String(args.model))}`);
  }
  if (args?.reasoningEffort) {
    cliArgs.push("-c", `model_reasoning_effort=${JSON.stringify(String(args.reasoningEffort))}`);
  }
  if (args?.base) {
    cliArgs.push("--base", String(args.base));
  } else if (args?.commit) {
    cliArgs.push("--commit", String(args.commit));
  } else if (args?.uncommitted !== false) {
    cliArgs.push("--uncommitted");
  }

  if (args?.title) {
    cliArgs.push("--title", String(args.title));
  }

  let stdinText;
  if (args?.prompt && typeof args.prompt === "string" && args.prompt.trim()) {
    cliArgs.push("-");
    stdinText = args.prompt;
  }

  if (onProgress) {
    onProgress({ stage: "starting", args: cliArgs, lastActivity: "Starting codex review" });
  }

  const res = await runProcess(CODEX_BIN, cliArgs, {
    cwd,
    stdinText,
    timeoutMs,
    signal,
    onProgress,
  });
  if (res.timedOut) {
    throw new Error(
      `codex review timed out after ${timeoutMs}ms${isAsync ? "" : " (use async: true for long reviews)"}`
    );
  }

  const combined = (res.stdout || "").trim() || (res.stderr || "").trim();
  if (res.code !== 0) {
    throw new Error(
      `codex review exited with code ${res.code}: ${truncate(res.stderr || res.stdout || "", 8000)}`
    );
  }

  const spilled = spillLargeOutput(combined, {
    jobsDir: JOBS_DIR,
    prefix: "codex-review",
    inlineLimit: args?.maxResponseChars || DEFAULT_INLINE_LIMIT,
  });

  return {
    backend: "codex-review",
    cwd,
    model: args?.model ? String(args.model) : undefined,
    args: cliArgs,
    review: spilled.text,
    ...(spilled.truncated
      ? {
          outputTruncated: true,
          outputTotalChars: spilled.totalChars,
          outputTotalLines: spilled.totalLines,
          ...(spilled.extractedErrorLines > 0
            ? { extractedErrorLines: spilled.extractedErrorLines }
            : {}),
          outputFile: spilled.outputFile,
        }
      : {}),
    stderr: res.stderr && res.stdout ? truncate(res.stderr, 4000) : undefined,
  };
}

// ---------------------------------------------------------------------------
// 2. DeepSeek Harness ACP Pool (`dsh --profile acp`)
// ---------------------------------------------------------------------------

const dshPool = new DshAcpPool({
  dshBin: DSH_BIN,
  maxConcurrency: DSH_MAX_CONCURRENCY,
  defaultSyncTimeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
  resolveCwd,
  resolveTimeoutMs,
  truncate,
  log,
});

function validateDshArgs(args) {
  if (DSH_DISABLED) {
    throw new Error(
      "DSH backend is disabled (DSH_DISABLED=1). Remove DSH_DISABLED from mcp_config.json env to re-enable."
    );
  }
  if (!args?.prompt || typeof args.prompt !== "string") {
    throw new Error("`prompt` (string) is required.");
  }
  validateTaskType(args.taskType);
  validateCheckpointControlArgs(args, "dsh_run");
  const reasoningEffort = validateReasoningEffort(args.reasoningEffort, "dsh_run");
  resolveCwd(args.cwd);
  const effectiveArgs = {
    ...args,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    prompt: applyAcceptanceToPrompt(args.prompt, args.acceptance),
  };
  return { ...prepareVerdictArgs("dsh", effectiveArgs), reasoningEffort };
}

function isDshAvailable() {
  return !DSH_DISABLED && fs.existsSync(DSH_BIN);
}

async function runDsh(args, hooks = {}) {
  return runPooledBackend({
    backend: "dsh",
    pool: dshPool,
    args,
    hooks,
    toolCallsPrefix: null,
    spillPrefix: "dsh-run",
  });
}

function validateAcpArgs(args = {}) {
  const agent =
    typeof args?.agent === "string" && args.agent.trim() ? args.agent.trim() : null;
  if (!agent || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(agent)) {
    throw new Error("`agent` (non-empty string id, e.g. 'kimi') is required for acp_run.");
  }
  if (!args?.prompt || typeof args.prompt !== "string") {
    throw new Error("`prompt` (string) is required.");
  }
  validateTaskType(args.taskType);
  validateCheckpointControlArgs(args, "acp_run");
  validateOptionalBoolean(args.verdictMode, "verdictMode for acp_run");
  if (args.sessionId !== undefined && typeof args.sessionId !== "string") {
    throw new Error("`sessionId` must be a string when provided.");
  }
  const reasoningEffort = validateReasoningEffort(args.reasoningEffort, "acp_run");
  resolveCwd(args.cwd);
  // Confirm the agent is configured before consuming a turn; throws with the
  // list of available agents when unknown/disabled.
  acpPoolRegistry.getPool(agent);
  const effectiveArgs = {
    ...args,
    agent,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    prompt: applyAcceptanceToPrompt(args.prompt, args.acceptance),
  };
  return {
    ...prepareVerdictArgs("acp", effectiveArgs),
    reasoningEffort,
  };
}

async function runAcp(args, hooks = {}) {
  const agent = String(args?.agent || "").trim();
  const pool = acpPoolRegistry.getPool(agent);
  return runPooledBackend({
    backend: `acp:${agent}`,
    pool,
    args: { ...args, agent },
    hooks,
    toolCallsPrefix: `acp-${agent}-tool-calls`,
    spillPrefix: `acp-${agent}-run`,
    toolLabel: "acp_run",
    validate: validateAcpArgs,
  });
}

async function handleAcpRun(args = {}, onProgress = null) {
  try {
    loadCurrentProfile();
  } catch (err) {
    log(`acp_run profile reload warning: ${err?.message || err}`);
  }
  return dispatchBackendTool({
    toolName: "acp_run",
    toolArgs: args,
    validate: validateAcpArgs,
    runner: runAcp,
    onProgress,
    includeUsage: true,
  });
}

async function handleAcpClose(args = {}) {
  try {
    loadCurrentProfile();
  } catch (err) {
    log(`acp_close profile reload warning: ${err?.message || err}`);
  }
  const agent = typeof args?.agent === "string" ? args.agent.trim() : "";
  if (!agent) throw new Error("`agent` (string) is required for acp_close.");
  const sessionId = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
  if (sessionId) {
    return acpPoolRegistry.closeSession(agent, sessionId);
  }
  const pool = acpPoolRegistry.pools.get(agent);
  if (!pool) {
    return {
      closed: false,
      agent,
      closedCount: 0,
      reason: `No active ACP pool for agent '${agent}'.`,
    };
  }
  const sids = new Set();
  for (const slot of pool.slots?.values?.() || []) {
    if (slot.activeSessionId) sids.add(slot.activeSessionId);
    for (const sid of slot.boundSessions || []) sids.add(sid);
  }
  if (sids.size === 0) {
    return {
      closed: false,
      agent,
      closedCount: 0,
      reason: `No bound ACP sessions for agent '${agent}'.`,
    };
  }
  const results = [];
  for (const sid of sids) {
    try {
      results.push(await acpPoolRegistry.closeSession(agent, sid));
    } catch (err) {
      results.push({ closed: false, sessionId: sid, error: err?.message || String(err) });
    }
  }
  const closedCount = results.filter((r) => r?.closed === true).length;
  return { closed: closedCount > 0, agent, closedCount, results };
}


// ---------------------------------------------------------------------------
// 3. ZCode App-Server Pool (`zcode app-server --stdio`, NDJSON without jsonrpc)
// ---------------------------------------------------------------------------

const zcodePool = new ZcodeAppServerPool({
  zcodeBin: ZCODE_BIN,
  zcodeBuiltinConfig: ZCODE_BUILTIN_CONFIG,
  maxConcurrency: ZCODE_MAX_CONCURRENCY,
  defaultSyncTimeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
  resolveCwd,
  resolveTimeoutMs,
  truncate,
  log,
});

function isZcodeAvailable() {
  return !ZCODE_DISABLED && fs.existsSync(ZCODE_BIN);
}

function validateZcodeArgs(args) {
  if (ZCODE_DISABLED) {
    throw new Error(
      "ZCode backend is disabled (ZCODE_DISABLED=1). Remove ZCODE_DISABLED from mcp_config.json env to re-enable."
    );
  }
  if (!args?.prompt || typeof args.prompt !== "string") {
    throw new Error("`prompt` (string) is required.");
  }
  validateTaskType(args.taskType);
  validateCheckpointControlArgs(args, "zcode_run");
  const reasoningEffort = validateReasoningEffort(args.reasoningEffort, "zcode_run");
  resolveCwd(args.cwd);
  const effectiveArgs = {
    ...args,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    prompt: applyAcceptanceToPrompt(args.prompt, args.acceptance),
  };
  return { ...prepareVerdictArgs("zcode", effectiveArgs), reasoningEffort };
}

async function runZcode(args, hooks = {}) {
  return runPooledBackend({
    backend: "zcode",
    pool: zcodePool,
    args,
    hooks,
    toolCallsPrefix: "zcode-tool-calls",
    spillPrefix: "zcode-run",
  });
}

// ---------------------------------------------------------------------------
// 4. Claude Code CLI Pool (`claude -p --output-format stream-json`)
// ---------------------------------------------------------------------------

const ccPool = new ClaudeCodePool({
  claudeBin: CLAUDE_BIN,
  maxConcurrency: CC_MAX_CONCURRENCY,
  env: RUNTIME_ENV,
});

// Track R1 adds pool-side `onBeforeExecute` admission hook support to
// ClaudeCodePool. Detect it so older pool builds still get a pre-run snapshot
// for scope auditing instead of silently dropping scopeAudit.
function ccPoolSupportsPreExecuteHook(pool) {
  try {
    let proto = pool;
    while (proto && proto !== Object.prototype) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === "constructor") continue;
        const desc = Object.getOwnPropertyDescriptor(proto, key);
        if (
          typeof desc?.value === "function" &&
          /\bonBeforeExecute\b/.test(Function.prototype.toString.call(desc.value))
        ) {
          return true;
        }
      }
      proto = Object.getPrototypeOf(proto);
    }
    return false;
  } catch {
    return false;
  }
}
const CC_POOL_SUPPORTS_PRE_EXECUTE_HOOK = ccPoolSupportsPreExecuteHook(ccPool);

function isCcAvailable() {
  return !CC_DISABLED && Boolean(CLAUDE_BIN) && ccBinaryExists();
}

function validateCcArgs(args) {
  if (CC_DISABLED) {
    throw new Error(
      "Claude Code backend is disabled (CC_DISABLED=1). Remove CC_DISABLED from mcp_config.json env to re-enable."
    );
  }
  if (isWin32ClaudeShim(CLAUDE_BIN)) {
    throw new Error(
      `Unsupported Windows Claude Code shim (${CLAUDE_BIN}): configure CLAUDE_BIN to a native executable (e.g. claude.exe).`
    );
  }
  if (!args?.prompt || typeof args.prompt !== "string") {
    throw new Error("`prompt` (string) is required.");
  }
  validateTaskType(args.taskType);
  validateCheckpointControlArgs(args, "cc_run");
  validateOptionalPositiveNumber(args.maxBudgetUsd, "maxBudgetUsd for cc_run");
  validateOptionalPositiveInteger(args.maxTurns, "maxTurns for cc_run");
  validateOptionalPositiveInteger(
    args.maxConsecutiveToolErrors,
    "maxConsecutiveToolErrors for cc_run"
  );
  validateOptionalBoolean(args.enableScopeHook, "enableScopeHook for cc_run");
  const reasoningEffort = validateReasoningEffort(args.reasoningEffort, "cc_run");
  resolveCwd(args.cwd);
  const effectiveArgs = {
    ...args,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    prompt: applyAcceptanceToPrompt(args.prompt, args.acceptance),
  };
  return { ...prepareVerdictArgs("cc", effectiveArgs), reasoningEffort };
}

async function runCcTurn(
  args,
  { signal, onProgress, isAsync = false, deadlineAt = null } = {}
) {
  const verdictPrep = validateCcArgs(args);
  const cooldownCheck = telemetry.checkCooldown("cc_run", args);
  if (cooldownCheck.blocked && args?.ignoreCooldown !== true) {
    throw createCooldownBlockedError(cooldownCheck);
  }
  const cwd = resolveCwd(args.cwd);
  const permissionPolicy = verdictPrep.active
    ? verdictPrep.permissionPolicy
    : args.permissionPolicy === "allow_all"
      ? "allow_all"
      : "read_only";
  const scopeConfig = resolveScopeConfig(args);
  const shouldAuditScope =
    permissionPolicy === "allow_all" || scopeConfig.hasExplicitScope;
  const autoCheckpointRequested =
    args.autoCheckpoint === true || args.rollbackOnScopeViolation === true;
  const rollbackOnScopeViolation = args.rollbackOnScopeViolation === true;
  let preTurnCheckpointId = null;
  let checkpointError = null;
  let checkpointAttempted = false;
  const ensurePreTurnCheckpoint = () => {
    if (preTurnCheckpointId || !autoCheckpointRequested || checkpointAttempted) return;
    checkpointAttempted = true;
    const cp = createPreTurnCheckpoint(cwd, "cc_run pre-turn", {
      rollbackOnScopeViolation,
      toolLabel: "cc_run",
    });
    preTurnCheckpointId = cp.checkpointId;
    checkpointError = cp.checkpointError;
  };
  let beforeSnapshot = null;
  if (shouldAuditScope && !CC_POOL_SUPPORTS_PRE_EXECUTE_HOOK) {
    beforeSnapshot = captureGitSnapshot(cwd);
  }

  const timeoutMs = resolveTimeoutMs(args, isAsync);
  let effectiveTimeoutMs = timeoutMs;
  const effectiveDeadlineAt =
    deadlineAt !== null && deadlineAt !== undefined && Number.isFinite(Number(deadlineAt))
      ? Number(deadlineAt)
      : Date.now() + timeoutMs;
  if (deadlineAt !== null && deadlineAt !== undefined && Number.isFinite(Number(deadlineAt))) {
    const remaining = effectiveDeadlineAt - Date.now();
    if (remaining <= 0) {
      const err = new Error(
        `Claude Code timed out after ${timeoutMs}ms (deadline exhausted before the backend prompt could start)`
      );
      err.timedOut = true;
      throw err;
    }
    effectiveTimeoutMs = Math.min(timeoutMs, remaining);
  }
  if (!CC_POOL_SUPPORTS_PRE_EXECUTE_HOOK) ensurePreTurnCheckpoint();

  const emitProgress =
    typeof onProgress === "function"
      ? (snap) => {
          try {
            onProgress({
              ...(snap && typeof snap === "object" ? snap : {}),
              checkpointId: preTurnCheckpointId,
              rolledBack: false,
            });
          } catch {}
        }
      : null;

  let result;
  try {
    result = await ccPool.runTurn({
      prompt: verdictPrep.prompt,
      cwd,
      sessionId: verdictPrep.active ? null : args.sessionId ? String(args.sessionId) : null,
      model: args.model ? String(args.model) : null,
      reasoningEffort: verdictPrep.reasoningEffort
        ? String(verdictPrep.reasoningEffort)
        : null,
      permissionPolicy,
      outputSchema:
        verdictPrep.outputSchema && typeof verdictPrep.outputSchema === "object"
          ? verdictPrep.outputSchema
          : null,
      allowedPaths: scopeConfig.allowedPaths,
      forbiddenPaths: scopeConfig.forbiddenPaths,
      isolateMcp: verdictPrep.active ? true : args.isolateMcp,
      allowSensitiveFiles: args.allowSensitiveFiles === true,
      maxBudgetUsd: args.maxBudgetUsd !== undefined ? args.maxBudgetUsd : null,
      maxTurns: args.maxTurns !== undefined ? args.maxTurns : null,
      maxConsecutiveToolErrors:
        args.maxConsecutiveToolErrors !== undefined ? args.maxConsecutiveToolErrors : null,
      enableScopeHook: args.enableScopeHook !== false,
      deadlineAt: effectiveDeadlineAt,
      onBeforeExecute: () => {
        if (shouldAuditScope) beforeSnapshot = captureGitSnapshot(cwd);
        ensurePreTurnCheckpoint();
      },
      timeoutMs: effectiveTimeoutMs,
      signal,
      onProgress: emitProgress,
    });
  } catch (err) {
    if (beforeSnapshot !== null && err && typeof err === "object" && err.preSpawn !== true) {
      try {
        const partialScopeAudit = auditScopeAfterRun(cwd, beforeSnapshot, scopeConfig);
        if (partialScopeAudit) err.scopeAudit = partialScopeAudit;
      } catch {}
    }
    if (preTurnCheckpointId && err && typeof err === "object") {
      err.checkpointId = preTurnCheckpointId;
    }
    if (checkpointError && err && typeof err === "object" && !err.checkpointError) {
      err.checkpointError = checkpointError;
    }
    const rollbackInfo = maybeRollbackAfterScopeViolation({
      cwd,
      checkpointId: preTurnCheckpointId,
      rollbackOnScopeViolation,
      scopeAudit: err && typeof err === "object" ? err.scopeAudit : null,
    });
    if (rollbackInfo && err && typeof err === "object") {
      err.rolledBack = rollbackInfo.rolledBack === true;
      err.rollbackInfo = rollbackInfo;
    }
    if (err && typeof err === "object" && !err.errorInfo) {
      const errorInfo = classifyBackendError(err, "cc_run");
      if (errorInfo && errorInfo.backend === "orchestrator") {
        errorInfo.backend = "cc";
      }
      err.errorInfo = errorInfo;
    }
    throw err;
  }

  const rawResponse = typeof result.response === "string" ? result.response : "";
  const payload = {
    ...result,
    model: result.activeModel || (args.model ? String(args.model) : null),
    hookBlocks: Array.isArray(result.hookBlocks) ? result.hookBlocks : [],
    assistantTurns: Number.isFinite(result.assistantTurns) ? result.assistantTurns : 0,
    checkpointId: preTurnCheckpointId,
    rolledBack: false,
  };
  if (checkpointError) payload.checkpointError = checkpointError;
  if (verdictPrep.active) {
    payload.verdictMode = true;
    const hasPlainStructured =
      result.structuredOutput &&
      typeof result.structuredOutput === "object" &&
      !Array.isArray(result.structuredOutput);
    let parsed = null;
    let structuredWarning = null;
    if (hasPlainStructured) {
      const structuredParsed = validateVerdictObject(result.structuredOutput, {
        cwd,
        strictEvidence: true,
      });
      if (structuredParsed.ok) {
        parsed = structuredParsed;
      } else {
        structuredWarning = structuredParsed.warning;
      }
    }
    if (!parsed) {
      const proseParsed = parseVerdictResponse(rawResponse, { cwd, strictEvidence: true });
      if (proseParsed.ok) {
        parsed = proseParsed;
      } else {
        parsed = {
          ok: false,
          warning: structuredWarning || proseParsed.warning,
        };
      }
    }
    if (parsed.ok) {
      payload.parsedVerdict = parsed.verdict;
      if (parsed.consistencyWarning) {
        payload.verdictConsistencyWarning = parsed.consistencyWarning;
      }
      if (parsed.evidenceWarnings?.length > 0) {
        payload.verdictEvidenceWarnings = parsed.evidenceWarnings;
      }
    } else {
      payload.verdictParseWarning = parsed.warning;
    }
  }

  const compactedTools = compactDshToolCalls(payload.toolCalls, {
    jobsDir: JOBS_DIR,
    prefix: "cc-tool-calls",
  });
  payload.toolCalls = compactedTools.toolCalls;
  if (compactedTools.toolCallsSummary) {
    payload.toolCallsSummary = compactedTools.toolCallsSummary;
  }
  if (compactedTools.toolCallsLogFile) {
    payload.toolCallsLogFile = compactedTools.toolCallsLogFile;
  }
  if (compactedTools.toolCallsSpillWarning) {
    payload.toolCallsSpillWarning = compactedTools.toolCallsSpillWarning;
  }

  const spilled = spillLargeOutput(rawResponse, {
    jobsDir: JOBS_DIR,
    prefix: "cc-run",
    inlineLimit: args.maxResponseChars || DEFAULT_INLINE_LIMIT,
  });
  payload.response = spilled.text;
  if (spilled.truncated) {
    payload.outputTruncated = true;
    payload.outputTotalChars = spilled.totalChars;
    payload.outputTotalLines = spilled.totalLines;
    if (spilled.extractedErrorLines > 0) {
      payload.extractedErrorLines = spilled.extractedErrorLines;
    }
    payload.outputFile = spilled.outputFile;
  }

  if (beforeSnapshot !== null) {
    payload.scopeAudit = auditScopeAfterRun(cwd, beforeSnapshot, scopeConfig);
  }
  const rollbackInfo = maybeRollbackAfterScopeViolation({
    cwd,
    checkpointId: preTurnCheckpointId,
    rollbackOnScopeViolation,
    scopeAudit: payload.scopeAudit,
  });
  if (rollbackInfo) {
    payload.rolledBack = rollbackInfo.rolledBack === true;
    payload.rollbackInfo = rollbackInfo;
  }
  return payload;
}

/**
 * Shared execution pipeline for pooled DSH ACP and ZCode backends. Verdict
 * parsing, tool-call compaction, large-output spilling, and scope auditing are
 * identical for both; only the validation entry point and spill prefix differ.
 */
async function runPooledBackend({
  backend,
  pool,
  args,
  hooks = {},
  toolCallsPrefix = null,
  spillPrefix,
  toolLabel = null,
  validate = null,
}) {
  const verdictPrep = validate
    ? validate(args)
    : backend === "zcode"
      ? validateZcodeArgs(args)
      : validateDshArgs(args);
  const runToolLabel = toolLabel || `${backend}_run`;
  const cwd = resolveCwd(args.cwd);
  const permissionPolicy = verdictPrep.active
    ? verdictPrep.permissionPolicy
    : args.permissionPolicy === "allow_all"
      ? "allow_all"
      : "read_only";
  const scopeConfig = resolveScopeConfig(args);
  const shouldAuditScope =
    permissionPolicy === "allow_all" || scopeConfig.hasExplicitScope;
  const autoCheckpointRequested =
    args.autoCheckpoint === true || args.rollbackOnScopeViolation === true;
  const rollbackOnScopeViolation = args.rollbackOnScopeViolation === true;
  let preTurnCheckpointId = null;
  let checkpointError = null;
  let checkpointAttempted = false;
  // Captured only AFTER pool admission (see `onBeforeExecute` below). A turn
  // that expires while queued never snapshots, so it can never report another
  // turn's edits as its own `scopeAudit`.
  let beforeSnapshot = null;

  const effectiveArgs = {
    ...args,
    ...(verdictPrep.reasoningEffort !== undefined
      ? { reasoningEffort: verdictPrep.reasoningEffort }
      : {}),
    cwd,
    prompt: verdictPrep.prompt,
    permissionPolicy,
  };

  const baseProgress = hooks?.onProgress;
  const emitProgress =
    typeof baseProgress === "function"
      ? (snap) => {
          try {
            baseProgress({
              ...(snap && typeof snap === "object" ? snap : {}),
              checkpointId: preTurnCheckpointId,
              rolledBack: false,
            });
          } catch {}
        }
      : undefined;

  let payload;
  try {
    payload = await pool.runPrompt(effectiveArgs, {
      ...hooks,
      ...(emitProgress ? { onProgress: emitProgress } : {}),
      scopeConfig,
      ...(shouldAuditScope || autoCheckpointRequested
        ? {
            onBeforeExecute: () => {
              if (shouldAuditScope) beforeSnapshot = captureGitSnapshot(cwd);
              if (autoCheckpointRequested && !preTurnCheckpointId && !checkpointAttempted) {
                checkpointAttempted = true;
                const cp = createPreTurnCheckpoint(cwd, `${runToolLabel} pre-turn`, {
                  rollbackOnScopeViolation,
                  toolLabel: runToolLabel,
                });
                preTurnCheckpointId = cp.checkpointId;
                checkpointError = cp.checkpointError;
              }
            },
          }
        : {}),
    });
  } catch (err) {
    if (beforeSnapshot && err && typeof err === "object") {
      try {
        const partialScopeAudit = auditScopeAfterRun(cwd, beforeSnapshot, scopeConfig);
        if (partialScopeAudit) err.scopeAudit = partialScopeAudit;
      } catch {}
    }
    if (preTurnCheckpointId && err && typeof err === "object") {
      err.checkpointId = preTurnCheckpointId;
    }
    if (checkpointError && err && typeof err === "object" && !err.checkpointError) {
      err.checkpointError = checkpointError;
    }
    const rollbackInfo = maybeRollbackAfterScopeViolation({
      cwd,
      checkpointId: preTurnCheckpointId,
      rollbackOnScopeViolation,
      scopeAudit: err && typeof err === "object" ? err.scopeAudit : null,
    });
    if (rollbackInfo && err && typeof err === "object") {
      err.rolledBack = rollbackInfo.rolledBack === true;
      err.rollbackInfo = rollbackInfo;
    }
    throw err;
  }

  const rawResponse =
    backend === "zcode" ? payload.response || "" : payload.response;
  if (verdictPrep.active) {
    payload.verdictMode = true;
    const parsed = parseVerdictResponse(rawResponse, { cwd, strictEvidence: true });
    if (parsed.ok) {
      payload.parsedVerdict = parsed.verdict;
      if (parsed.consistencyWarning) {
        payload.verdictConsistencyWarning = parsed.consistencyWarning;
      }
      if (parsed.evidenceWarnings?.length > 0) {
        payload.verdictEvidenceWarnings = parsed.evidenceWarnings;
      }
    } else {
      payload.verdictParseWarning = parsed.warning;
    }
  }

  const compactedTools = compactDshToolCalls(payload.toolCalls, {
    jobsDir: JOBS_DIR,
    ...(toolCallsPrefix ? { prefix: toolCallsPrefix } : {}),
  });
  payload.toolCalls = compactedTools.toolCalls;
  if (compactedTools.toolCallsSummary) {
    payload.toolCallsSummary = compactedTools.toolCallsSummary;
  }
  if (compactedTools.toolCallsLogFile) {
    payload.toolCallsLogFile = compactedTools.toolCallsLogFile;
  }
  if (compactedTools.toolCallsSpillWarning) {
    payload.toolCallsSpillWarning = compactedTools.toolCallsSpillWarning;
  }

  const spilled = spillLargeOutput(rawResponse, {
    jobsDir: JOBS_DIR,
    prefix: spillPrefix,
    inlineLimit: args.maxResponseChars || DEFAULT_INLINE_LIMIT,
  });
  payload.response = spilled.text;
  if (spilled.truncated) {
    payload.outputTruncated = true;
    payload.outputTotalChars = spilled.totalChars;
    payload.outputTotalLines = spilled.totalLines;
    if (spilled.extractedErrorLines > 0) {
      payload.extractedErrorLines = spilled.extractedErrorLines;
    }
    payload.outputFile = spilled.outputFile;
  }

  if (beforeSnapshot) {
    payload.scopeAudit = auditScopeAfterRun(cwd, beforeSnapshot, scopeConfig);
  }
  payload.checkpointId = preTurnCheckpointId;
  payload.rolledBack = false;
  if (checkpointError) payload.checkpointError = checkpointError;
  const rollbackInfo = maybeRollbackAfterScopeViolation({
    cwd,
    checkpointId: preTurnCheckpointId,
    rollbackOnScopeViolation,
    scopeAudit: payload.scopeAudit,
  });
  if (rollbackInfo) {
    payload.rolledBack = rollbackInfo.rolledBack === true;
    payload.rollbackInfo = rollbackInfo;
  }

  return payload;
}

// ---------------------------------------------------------------------------
// 3b. Lightweight dynamic DAG orchestration (v1.8)
// ---------------------------------------------------------------------------

function normalizeDagBackend(raw, agent = null) {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "dsh" || value === "zcode" || value === "codex" || value === "cc") return value;
  if (value === "acp") {
    const cleanAgent = typeof agent === "string" ? agent.trim() : "";
    return cleanAgent ? `acp:${cleanAgent}` : "acp";
  }
  if (/^acp:[a-z0-9][a-z0-9_-]{0,63}$/i.test(value)) return `acp:${value.slice(4)}`;
  return null;
}

function dagToolForBackend(backend) {
  if (backend === "codex") return "codex_run";
  if (backend === "dsh") return "dsh_run";
  if (backend === "zcode") return "zcode_run";
  if (backend === "cc") return "cc_run";
  if (backend === "acp" || backend?.startsWith("acp:")) return "acp_run";
  return null;
}

function acpAgentForDagBackend(backend, node = {}) {
  if (typeof backend === "string" && backend.startsWith("acp:")) return backend.slice(4);
  return typeof node?.agent === "string" && node.agent.trim() ? node.agent.trim() : "";
}

function buildDagCallArgs(node, ctx, backend, { verdictMode = false } = {}) {
  const cwd = ctx?.cwd || node?.cwd || node?.resolvedCwd;
  const permissionPolicy = verdictMode
    ? "read_only"
    : node?.permissionPolicy === "read_only"
      ? "read_only"
      : "allow_all";
  const taskId = node?.taskId || `${ctx?.dagId}:${node?.id}`;
  const callArgs = {
    prompt: node?.prompt,
    cwd,
    taskId,
    permissionPolicy,
    ...(node?.model ? { model: String(node.model) } : {}),
    ...(node?.taskType ? { taskType: node.taskType } : {}),
    ...(node?.acceptance ? { acceptance: String(node.acceptance) } : {}),
    ...(Array.isArray(node?.allowedPaths) ? { allowedPaths: [...node.allowedPaths] } : {}),
    ...(Array.isArray(node?.forbiddenPaths) ? { forbiddenPaths: [...node.forbiddenPaths] } : {}),
    ...(node?.ignoreCooldown === true ? { ignoreCooldown: true } : {}),
    ...(node?.allowSensitiveFiles === true ? { allowSensitiveFiles: true } : {}),
    ...(node?.autoCheckpoint === true ? { autoCheckpoint: true } : {}),
    ...(node?.rollbackOnScopeViolation === true ? { rollbackOnScopeViolation: true } : {}),
    ...(Number.isFinite(node?.maxBudgetUsd) && node.maxBudgetUsd > 0
      ? { maxBudgetUsd: node.maxBudgetUsd }
      : {}),
    ...(Number.isFinite(node?.maxTurns) && node.maxTurns > 0 ? { maxTurns: node.maxTurns } : {}),
    ...(Number.isFinite(node?.maxConsecutiveToolErrors) && node.maxConsecutiveToolErrors > 0
      ? { maxConsecutiveToolErrors: node.maxConsecutiveToolErrors }
      : {}),
    ...(typeof node?.enableScopeHook === "boolean"
      ? { enableScopeHook: node.enableScopeHook }
      : {}),
    ...(Number.isFinite(Number(node?.timeoutMs)) && Number(node.timeoutMs) > 0
      ? { timeoutMs: Math.floor(Number(node.timeoutMs)) }
      : {}),
  };
  if (
    node &&
    Object.prototype.hasOwnProperty.call(node, "reasoningEffort") &&
    node.reasoningEffort !== undefined
  ) {
    callArgs.reasoningEffort = validateReasoningEffort(node.reasoningEffort, "dag");
  }
  if (verdictMode) callArgs.verdictMode = true;
  if (backend === "acp" || backend?.startsWith("acp:")) {
    callArgs.agent = acpAgentForDagBackend(backend, node);
  }
  if (backend === "codex") {
    callArgs.sandboxMode = verdictMode
      ? "read-only"
      : permissionPolicy === "allow_all"
        ? "workspace-write"
        : "read-only";
    const resolved = resolveCodexArgsWithTelemetry(callArgs);
    return { callArgs: resolved.effectiveArgs, telemetryArgs: resolved.telemetryArgs };
  }
  return { callArgs, telemetryArgs: callArgs };
}

function validateDagCallArgs(backend, callArgs) {
  if (backend === "codex") validateCodexArgs(callArgs);
  else if (backend === "dsh") validateDshArgs(callArgs);
  else if (backend === "zcode") validateZcodeArgs(callArgs);
  else if (backend === "cc") validateCcArgs(callArgs);
  else if (backend === "acp" || backend?.startsWith("acp:")) validateAcpArgs(callArgs);
  else throw new Error(`Unsupported DAG backend: ${backend}`);
}

async function runDagBackend({ backend, callArgs, ctx, toolName, telemetryArgs = null }) {
  const startedAt = Date.now();
  const effectiveCallArgs =
    backend === "codex" ? resolveEffectiveCodexArgs(callArgs) : callArgs;
  const telemetryCallArgs =
    telemetryArgs ||
    (backend === "codex"
      ? resolveCodexArgsWithTelemetry(callArgs).telemetryArgs
      : effectiveCallArgs);
  // Per-attempt admission deadline: a node that expires while waiting for a
  // pool slot must fail without ever launching its backend prompt, and the
  // same budget bounds cold DSH startup. `timeoutMs` is the node's own budget
  // (or the sync/async default when the node did not pin one).
  const attemptTimeoutMs = resolveTimeoutMs(effectiveCallArgs, ctx?.isAsync === true);
  const attemptDeadlineAt =
    Number.isFinite(ctx?.deadlineAt) && ctx.deadlineAt > 0
      ? Math.min(ctx.deadlineAt, startedAt + attemptTimeoutMs)
      : startedAt + attemptTimeoutMs;
  const hooks = {
    signal: ctx?.signal,
    isAsync: ctx?.isAsync === true,
    onProgress: ctx?.onProgress,
    deadlineAt: attemptDeadlineAt,
  };
  try {
    const result =
      backend === "codex"
        ? await runCodex(effectiveCallArgs, hooks)
        : backend === "cc"
          ? await runCcTurn(effectiveCallArgs, hooks)
          : backend === "acp" || backend?.startsWith("acp:")
            ? await runAcp(effectiveCallArgs, hooks)
            : await runPooledBackend({
              backend,
              pool: backend === "dsh" ? dshPool : zcodePool,
              args: effectiveCallArgs,
              hooks,
              toolCallsPrefix: backend === "zcode" ? "zcode-tool-calls" : null,
              spillPrefix: backend === "zcode" ? "zcode-run" : "dsh-run",
            });
    // A backend may resolve with a structured failure payload instead of
    // throwing; record that as a failure so routing/cooldown evidence stays
    // truthful instead of counting it as a clean turn.
    const resultFailed =
      result &&
      typeof result === "object" &&
      (result.ok === false ||
        result.status === "failed" ||
        (result.errorInfo && typeof result.errorInfo === "object"));
    const errorInfo = resultFailed
      ? classifyBackendError(
          result.errorInfo || result.error || result.message || "DAG node failed",
          toolName
        )
      : null;
    telemetry.recordCall({
      tool: toolName,
      args: telemetryCallArgs,
      ok: !resultFailed,
      durationMs: Date.now() - startedAt,
      usage: result?.usage || null,
      ...(errorInfo ? { errorInfo } : {}),
      result,
    });
    return result;
  } catch (err) {
    const errorInfo = classifyBackendError(err, toolName);
    telemetry.recordCall({
      tool: toolName,
      args: telemetryCallArgs,
      ok: false,
      durationMs: Date.now() - startedAt,
      errorInfo,
    });
    if (err && typeof err === "object" && !err.errorInfo) {
      err.errorInfo = errorInfo;
    }
    throw err;
  }
}

async function executeDagWorker(node, ctx = {}) {
  const backend = normalizeDagBackend(node?.backend || ctx.backend, node?.agent);
  if (!backend) {
    throw new Error(
      `DAG worker node "${node?.id}" has no resolved backend (expected dsh, zcode, codex, cc, or acp).`
    );
  }
  if (backend === "acp" || backend.startsWith("acp:")) {
    try {
      loadCurrentProfile();
    } catch {}
  }
  const toolName = dagToolForBackend(backend);
  const { callArgs, telemetryArgs } = buildDagCallArgs(node, ctx, backend);
  // Validate and cooldown-check before consuming a backend turn. A blocked
  // cooldown throws with `reportBeforeFallback: true`, so DagExecutor pauses
  // the node as `paused_quota` instead of silently switching families.
  validateDagCallArgs(backend, callArgs);
  enforceCooldownCheck(toolName, telemetryArgs);
  return runDagBackend({ backend, callArgs, ctx, toolName, telemetryArgs });
}

async function executeDagReview(node, ctx = {}) {
  const backend = normalizeDagBackend(node?.backend || ctx.backend, node?.agent);
  if (!backend) {
    throw new Error(
      `DAG review node "${node?.id}" has no resolved backend (expected dsh, zcode, codex, cc, or acp).`
    );
  }
  if (backend === "acp" || backend.startsWith("acp:")) {
    try {
      loadCurrentProfile();
    } catch {}
  }
  const toolName = dagToolForBackend(backend);
  // Reviews always use a fresh read-only context: no sessionId/threadId is
  // copied from the node, and verdictMode forces read-only/read-only sandbox.
  const { callArgs, telemetryArgs } = buildDagCallArgs(node, ctx, backend, {
    verdictMode: true,
  });
  validateDagCallArgs(backend, callArgs);
  enforceCooldownCheck(toolName, telemetryArgs);
  return runDagBackend({ backend, callArgs, ctx, toolName, telemetryArgs });
}

function recommendDagPool({ taskType = "general", preference = "balanced", cwd } = {}) {
  void cwd;
  const dshStats = dshPool.getPoolStats();
  const zcodeStats = zcodePool.getPoolStats();
  const ccStats = ccPool.getPoolStats();
  return recommendWorkerPool({
    taskType,
    preference,
    routingStats: telemetry.getRoutingStatsSnapshot(),
    poolStates: {
      dsh: {
        available: isDshAvailable(),
        busyWorkers: dshStats.busyWorkers,
        maxConcurrency: dshStats.maxConcurrency,
      },
      zcode: {
        available: isZcodeAvailable(),
        busyWorkers: zcodeStats.busyWorkers,
        maxConcurrency: zcodeStats.maxConcurrency,
      },
      cc: {
        available: isCcAvailable(),
        busyWorkers: ccStats.busyWorkers,
        maxConcurrency: ccStats.maxConcurrency,
      },
    },
    activeCooldowns: telemetry.getSummary().activeCooldowns,
    todayCallsByPool: telemetry.getTodayCallsByPool(),
    profiles: workerProfiles,
    softBudgets,
  });
}

function createDagWorktree({ repoCwd, name, symlinkDirs, copyEnv }, ctx = {}) {
  return worktreeCreateAsync(
    { repoCwd, name, symlinkDirs, copyEnv: Boolean(copyEnv) },
    { signal: ctx?.signal, timeoutMs: ctx?.timeoutMs }
  );
}

function isDagBackendAvailable(backend, agent = null) {
  const normalized = normalizeDagBackend(backend, agent);
  if (normalized === "codex") return fs.existsSync(CODEX_BIN);
  if (normalized === "dsh") return isDshAvailable();
  if (normalized === "zcode") return isZcodeAvailable();
  if (normalized === "cc") return isCcAvailable();
  if (normalized?.startsWith("acp:")) {
    try {
      acpPoolRegistry.getPool(normalized.slice(4));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

const dagExecutor = new DagExecutor({
  dagsDir: DAGS_DIR,
  executeWorker: executeDagWorker,
  executeReview: executeDagReview,
  recommendPool: recommendDagPool,
  createWorktree: createDagWorktree,
  isBackendAvailable: isDagBackendAvailable,
  getCodexReviewModel: () => getRuntimeProfile().effective.codex.dailyModel,
  getPoolFamilies: () => {
    const effective = getRuntimeProfile().effective;
    const map = { ...getPoolFamilyMap(effective) };
    for (const [id, cfg] of Object.entries(effective?.acpAgents || {})) {
      if (cfg && typeof cfg.family === "string" && cfg.family.trim()) {
        map[`acp:${id}`] = cfg.family.trim().toLowerCase();
      }
    }
    return map;
  },
  spillOutput: spillLargeOutput,
});

function assertExplicitPreferenceNotInvalid(args, toolName) {
  if (
    args &&
    typeof args === "object" &&
    Object.prototype.hasOwnProperty.call(args, "preference") &&
    args.preference === null
  ) {
    throw new Error(
      `Invalid preference for ${toolName}: null is not a preference. Omit \`preference\` for balanced or pass one of ${VALID_PREFERENCES.join(", ")}.`
    );
  }
}

function validateDagConcurrencyValue(value) {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("`maxConcurrency` must be a positive integer.");
  }
  if (value > DAG_LIMITS.maxConcurrency) {
    throw new Error(
      `\`maxConcurrency\` is ${value} but the maximum is ${DAG_LIMITS.maxConcurrency}.`
    );
  }
}

function validateDagMutationShapes(args = {}) {
  for (const field of ["patchNodes", "addNodes", "rewireDependencies", "skipNodes"]) {
    if (args[field] !== undefined && !Array.isArray(args[field])) {
      throw new Error(`\`${field}\` must be an array when provided.`);
    }
  }
  for (const patch of args.patchNodes || []) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || typeof patch.id !== "string") {
      throw new Error("`patchNodes` entries must be objects with a string `id`.");
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "command") &&
      Object.prototype.hasOwnProperty.call(patch, "argv") &&
      patch.command !== undefined &&
      patch.argv !== undefined
    ) {
      throw new Error(
        `Cannot patch both \`command\` and \`argv\` on node "${patch.id}"; use exactly one execution mode.`
      );
    }
  }
  for (const add of args.addNodes || []) {
    if (!add || typeof add !== "object" || Array.isArray(add) || typeof add.id !== "string") {
      throw new Error("`addNodes` entries must be node objects with a string `id`.");
    }
  }
  for (const rewire of args.rewireDependencies || []) {
    if (
      !rewire ||
      typeof rewire !== "object" ||
      Array.isArray(rewire) ||
      typeof rewire.nodeId !== "string" ||
      !Array.isArray(rewire.dependsOn) ||
      rewire.dependsOn.some((id) => typeof id !== "string" || !id.trim())
    ) {
      throw new Error(
        "`rewireDependencies` entries must be objects with a string `nodeId` and a string `dependsOn` array."
      );
    }
  }
  if (
    args.skipNodes !== undefined &&
    args.skipNodes.some((id) => typeof id !== "string" || !id.trim())
  ) {
    throw new Error("`skipNodes` entries must be non-empty node id strings.");
  }
}

function runDagWithTimeout(run, args, hooks, isAsync) {
  const timeoutMs = resolveTimeoutMs(args, isAsync);
  const controller = new AbortController();
  let timer = null;
  const outerSignal = hooks?.signal;
  const abortFromOuter = () => {
    try {
      controller.abort(outerSignal?.reason || createAbortError("DAG execution cancelled"));
    } catch {}
  };
  if (outerSignal) {
    if (outerSignal.aborted) abortFromOuter();
    else outerSignal.addEventListener("abort", abortFromOuter, { once: true });
  }
  timer = setTimeout(() => {
    try {
      controller.abort(createAbortError(`DAG execution timed out after ${timeoutMs}ms`));
    } catch {}
  }, timeoutMs);
  return Promise.resolve()
    .then(() => run({ ...(hooks || {}), signal: controller.signal, isAsync }))
    .finally(() => {
      if (timer) clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener("abort", abortFromOuter);
    });
}

function buildDagResumeOptions(args = {}) {
  return {
    ...(args?.patchNodes !== undefined ? { patchNodes: args.patchNodes } : {}),
    ...(args?.addNodes !== undefined ? { addNodes: args.addNodes } : {}),
    ...(args?.rewireDependencies !== undefined
      ? { rewireDependencies: args.rewireDependencies }
      : {}),
    ...(args?.skipNodes !== undefined ? { skipNodes: args.skipNodes } : {}),
    ...(args?.retryFailed !== undefined ? { retryFailed: args.retryFailed } : {}),
    ...(args?.failFast !== undefined ? { failFast: args.failFast } : {}),
    ...(args?.maxConcurrency !== undefined ? { maxConcurrency: args.maxConcurrency } : {}),
    ...(args?.preference !== undefined ? { preference: args.preference } : {}),
  };
}

function prepareDagRunArgs(args = {}) {
  // Validate the whole spec (cycles, ids, depth, concurrency safety) before a
  // job starts, so bad plans never consume a job slot or a backend turn.
  assertExplicitPreferenceNotInvalid(args, "dag_run");
  validateDagConcurrencyValue(args?.maxConcurrency);
  const preference = normalizePreference(args?.preference, { strict: true });
  const defaultCwd = resolveCwd(args?.cwd);
  const spec = {
    nodes: args?.nodes,
    defaultCwd,
    preference,
    ...(args?.autoWorktree !== undefined ? { autoWorktree: args.autoWorktree } : {}),
    ...(args?.maxConcurrency !== undefined ? { maxConcurrency: args.maxConcurrency } : {}),
    ...(args?.failFast !== undefined ? { failFast: args.failFast } : {}),
    ...(args?.symlinkDirs !== undefined ? { symlinkDirs: args.symlinkDirs } : {}),
  };
  validateDagSpec(spec, { defaultCwd });
  return { spec, preference, defaultCwd };
}

function prepareDagResumeArgs(args = {}) {
  if (typeof args?.dagId !== "string" || !args.dagId.trim()) {
    throw new Error("`dagId` (string) is required.");
  }
  assertExplicitPreferenceNotInvalid(args, "dag_resume");
  validateDagConcurrencyValue(args?.maxConcurrency);
  validateDagMutationShapes(args);
  const preference =
    args?.preference === undefined
      ? undefined
      : normalizePreference(args.preference, { strict: true });
  const checkpointFile = dagExecutor.checkpointPath(args.dagId);
  if (!fs.existsSync(checkpointFile)) {
    throw new Error(`DAG checkpoint not found: ${checkpointFile}`);
  }
  const resumeOptions = buildDagResumeOptions(args);
  // Dry-run every mutation and revalidate the mutated graph now. This happens
  // before jobManager.start(), so invalid async resumes fail synchronously.
  dagExecutor.validateResume(args.dagId, resumeOptions);
  return { dagId: args.dagId, resumeOptions, preference };
}

async function handleDagRun(args = {}, onProgress = null) {
  const prepared = prepareDagRunArgs(args);
  const isAsync = args?.async !== false;
  const run = (hooks = {}) =>
    runDagWithTimeout(
      ({ signal, onProgress: progress, isAsync: hookIsAsync }) =>
        dagExecutor.run(prepared.spec, {
          signal,
          onProgress: progress || onProgress,
          isAsync: hookIsAsync === true || isAsync,
          failFast: prepared.spec.failFast,
        }),
      args,
      hooks,
      isAsync
    );
  if (isAsync) {
    return jobManager.start("dag_run", args, run);
  }
  return run({ onProgress });
}

async function handleDagResume(args = {}, onProgress = null) {
  const prepared = prepareDagResumeArgs(args);
  const isAsync = args?.async !== false;
  // Reserve before returning a jobId so a second concurrent async resume is
  // rejected synchronously instead of queuing a doomed background job.
  const leaseKey = dagExecutor.reserveDagLease(prepared.dagId);
  let runStarted = false;
  const run = async (hooks = {}) => {
    runStarted = true;
    try {
      return await runDagWithTimeout(
        ({ signal, onProgress: progress, isAsync: hookIsAsync }) =>
          dagExecutor.resume(prepared.dagId, prepared.resumeOptions, {
            signal,
            onProgress: progress || onProgress,
            isAsync: hookIsAsync === true || isAsync,
            leaseKey,
          }),
        args,
        hooks,
        isAsync
      );
    } finally {
      dagExecutor.releaseDagLease(leaseKey);
    }
  };
  try {
    if (isAsync) {
      return jobManager.start("dag_resume", args, run);
    }
    return await run({ onProgress });
  } catch (err) {
    if (!runStarted) dagExecutor.releaseDagLease(leaseKey);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 4. Async Job Manager (Immune to 3-minute MCP call ceiling, durable on disk)
// ---------------------------------------------------------------------------

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);
// DAG child nodes record their own per-backend telemetry. Recording the parent
// job as well would double-count daily calls and pollute orchestrator buckets.
const DAG_JOB_TOOLS = new Set(["dag_run", "dag_resume"]);

class JobManager {
  constructor(jobsDir) {
    this.jobsDir = jobsDir;
    this.jobs = new Map(); // jobId -> runtime record
    this.dirReady = false;
  }

  ensureDir() {
    if (this.dirReady) return true;
    try {
      fs.mkdirSync(this.jobsDir, { recursive: true });
      this.dirReady = true;
      return true;
    } catch (err) {
      log(`Could not create jobs dir (${this.jobsDir}): ${err.message}`);
      return false;
    }
  }

  jobPath(jobId) {
    return path.join(this.jobsDir, `${jobId}.json`);
  }

  serializeJob(job) {
    return {
      jobId: job.jobId,
      tool: job.tool,
      pid: process.pid,
      status: job.status,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
      timeoutMs: job.timeoutMs,
      deadlineAt: job.deadlineAt || null,
      meta: job.meta,
      progress: job.progress,
      result: job.result,
      error: job.error,
      errorInfo: job.errorInfo || null,
      scopeAudit: job.scopeAudit || null,
    };
  }

  persist(job) {
    if (!this.ensureDir()) return;
    const target = this.jobPath(job.jobId);
    const tmp = `${target}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.serializeJob(job), null, 2), "utf8");
      fs.renameSync(tmp, target);
    } catch (err) {
      log(`Failed to persist job ${job.jobId}: ${err.message}`);
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }

  pruneOldJobs() {
    if (this.jobs.size > MAX_PERSISTED_JOBS) {
      const sorted = Array.from(this.jobs.values())
        .filter((j) => TERMINAL_STATES.has(j.status))
        .sort((a, b) => (a.finishedAt || a.startedAt) - (b.finishedAt || b.startedAt));
      while (this.jobs.size > MAX_PERSISTED_JOBS && sorted.length > 0) {
        const old = sorted.shift();
        this.jobs.delete(old.jobId);
      }
    }

    if (!this.ensureDir()) return;
    try {
      // Deletion candidates are ONLY successfully parsed `job-*.json` records
      // in a terminal state. Unreadable/corrupt files, unknown statuses, and
      // non-terminal (`running` / `cancelling`) records are never deleted here,
      // even when their owner PID is dead: orphan settlement belongs to
      // `loadFromDisk`, and a live foreign server may still own the record.
      const files = fs
        .readdirSync(this.jobsDir)
        .filter((f) => f.startsWith("job-") && f.endsWith(".json"))
        .map((f) => {
          const full = path.join(this.jobsDir, f);
          let data = null;
          try {
            data = JSON.parse(fs.readFileSync(full, "utf8"));
          } catch {
            data = null;
          }
          return { full, data };
        })
        .filter((entry) => entry.data && TERMINAL_STATES.has(entry.data.status))
        .map((entry) => {
          const stat = fs.statSync(entry.full);
          return { full: entry.full, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      // Keep the newest MAX_PERSISTED_JOBS terminal records; prune older ones.
      for (const stale of files.slice(MAX_PERSISTED_JOBS)) {
        try {
          fs.unlinkSync(stale.full);
        } catch {}
      }
    } catch {}
  }

  loadFromDisk(jobId) {
    if (!/^job-[a-z0-9-]+$/i.test(jobId)) return null;
    const target = this.jobPath(jobId);
    if (!fs.existsSync(target)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(target, "utf8"));
      if (
        (data.status === "running" || data.status === "cancelling") &&
        data.pid !== process.pid
      ) {
        // Shared owner-liveness rule (identical to wait-job.mjs): a missing,
        // non-integer, or non-positive pid is never a live owner.
        if (!isPidAlive(data.pid)) {
          data.status = "failed";
          data.finishedAt = data.finishedAt || Date.now();
          data.updatedAt = data.finishedAt;
          data.error = "MCP server process exited before this background job completed.";
          data.errorInfo =
            data.errorInfo || {
              errorKind: "mcp_server_exited",
              backend: "orchestrator",
              retryable: false,
              reportBeforeFallback: true,
            };
        } else {
          // A different live MCP server owns this job. Preserve its real state
          // instead of failing a perfectly healthy background turn.
          data.foreignOwner = true;
        }
      }
      return data;
    } catch {
      return null;
    }
  }

  notifyWaiters(job) {
    if (!job.waiters || job.waiters.length === 0) return;
    const waiters = job.waiters.splice(0, job.waiters.length);
    for (const resolve of waiters) {
      try {
        resolve();
      } catch {}
    }
  }

  broadcastProgress(job, snapshot) {
    if (!job.progressSubscribers || job.progressSubscribers.size === 0) return;
    for (const listener of job.progressSubscribers) {
      try {
        listener(snapshot);
      } catch {}
    }
  }

  start(tool, args, runnerFn) {
    const jobId = `job-${Date.now().toString(36)}-${crypto.randomBytes(8).toString("hex")}`;
    const timeoutMs = resolveTimeoutMs(args, true);
    const controller = new AbortController();
    const now = Date.now();
    const deadlineAt = now + timeoutMs;

    const job = {
      jobId,
      tool,
      status: "running",
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      timeoutMs,
      deadlineAt,
      timedOut: false,
      cancelRequested: false,
      meta: {
        cwd: args?.cwd || process.cwd(),
        agent: args?.agent || null,
        taskId: args?.taskId || null,
        acceptance: typeof args?.acceptance === "string" ? truncate(args.acceptance, 200) : null,
        model: args?.model || null,
        provider: args?.provider || null,
        reasoningEffort: args?.reasoningEffort || null,
        verdictMode: Boolean(args?.verdictMode),
        promptPreview: typeof args?.prompt === "string" ? truncate(args.prompt, 160) : null,
      },
      progress: { stage: "starting" },
      result: null,
      error: null,
      errorInfo: null,
      scopeAudit: null,
      controller,
      waiters: [],
      progressSubscribers: new Set(),
      lastPersistMs: 0,
    };

    this.jobs.set(jobId, job);
    this.persist(job);

    const onProgress = (snapshot) => {
      if (TERMINAL_STATES.has(job.status)) return;
      job.progress = snapshot;
      job.updatedAt = Date.now();
      this.broadcastProgress(job, snapshot);
      if (job.updatedAt - job.lastPersistMs >= 5000) {
        job.lastPersistMs = job.updatedAt;
        this.persist(job);
      }
    };

    // Single admission deadline for the whole job. The runner may also enforce
    // its own backend timeout, but this timer guarantees the job is aborted
    // even if a runner forgets to arm one.
    const admissionTimer = setTimeout(() => {
      if (job.status !== "running") return;
      job.timedOut = true;
      job.updatedAt = Date.now();
      const timeoutErr = new Error(`${tool} timed out after ${timeoutMs}ms`);
      timeoutErr.timedOut = true;
      try {
        controller.abort(timeoutErr);
      } catch {}
    }, timeoutMs);
    admissionTimer.unref?.();

    const settle = (status, { error = null, errorInfo = null, result = null, scopeAudit = null, diagnostics = null } = {}) => {
      if (TERMINAL_STATES.has(job.status)) return false;
      job.status = status;
      job.error = error;
      job.errorInfo = errorInfo;
      if (result !== null) job.result = result;
      // Any scope audit captured while the runner unwound (e.g. during
      // cancellation) is recorded on the job BEFORE the record is persisted
      // and waiters are woken, so every observer sees the same final payload.
      if (scopeAudit) job.scopeAudit = scopeAudit;
      job.finishedAt = Date.now();
      job.updatedAt = job.finishedAt;
      const resultDiagnostics =
        diagnostics ||
        (result && typeof result === "object" ? pickExecutionDiagnostics(result) : null);
      job.progress = {
        ...(job.progress || {}),
        stage: status,
        ...(resultDiagnostics || {}),
      };
      this.broadcastProgress(job, job.progress);
      this.persist(job);
      this.notifyWaiters(job);
      this.pruneOldJobs();
      return true;
    };

    Promise.resolve()
      .then(() =>
        runnerFn({ signal: controller.signal, onProgress, isAsync: true, deadlineAt })
      )
      .then((res) => {
        if (TERMINAL_STATES.has(job.status)) return;
        if (job.cancelRequested || job.status === "cancelling") {
          // A cancelled runner may still resolve with structured diagnostics
          // (for example a DAG result whose nodes carry `scopeAudit`). Preserve
          // both the full result and the top-level audit before persisting and
          // waking waiters, so job_status never loses cancellation evidence.
          settle("cancelled", {
            error: job.error || "Cancelled by orchestrator",
            errorInfo: classifyBackendError(createAbortError("Cancelled by orchestrator"), tool),
            result: res && typeof res === "object" ? res : null,
            scopeAudit: res?.scopeAudit || null,
          });
          return;
        }
        // DAG jobs own their graph-level timeout and return a structured
        // result after bounded child cleanup; honor that result instead of
        // overriding it with the admission deadline.
        if (job.timedOut && !DAG_JOB_TOOLS.has(tool)) {
          const timeoutMessage = `${tool} timed out after ${timeoutMs}ms`;
          const timeoutErr = new Error(timeoutMessage);
          timeoutErr.timedOut = true;
          const errInfo = classifyBackendError(timeoutErr, tool);
          const rec = DAG_JOB_TOOLS.has(tool)
            ? null
            : telemetry.recordCall({
                tool,
                args,
                ok: false,
                durationMs: Date.now() - job.startedAt,
                errorInfo: errInfo,
              });
          settle("failed", {
            error: timeoutMessage,
            errorInfo: rec?.loopStatus ? { ...errInfo, loopWarning: rec.loopStatus } : errInfo,
          });
          return;
        }
        const rec = DAG_JOB_TOOLS.has(tool)
          ? null
          : telemetry.recordCall({
              tool,
              args,
              ok: true,
              durationMs: Date.now() - job.startedAt,
              usage: res?.usage || null,
              result: res,
            });
        settle("completed", { result: attachTelemetryOutcome(res, rec) });
      })
      .catch((err) => {
        if (TERMINAL_STATES.has(job.status)) return;
        // Persisted by `settle` before waiters are notified (see `settle`).
        const scopeAudit = err?.scopeAudit || null;
        if (job.timedOut || err?.timedOut) {
          const timeoutMessage = `${tool} timed out after ${timeoutMs}ms`;
          const preserve = /timed?\s*out/i.test(err?.message || "");
          const finalMessage = preserve ? err.message : timeoutMessage;
          const errInfo = classifyBackendError(finalMessage, tool);
          const rec = DAG_JOB_TOOLS.has(tool)
            ? null
            : telemetry.recordCall({
                tool,
                args,
                ok: false,
                durationMs: Date.now() - job.startedAt,
                errorInfo: errInfo,
              });
          settle("failed", {
            error: finalMessage,
            errorInfo: rec?.loopStatus ? { ...errInfo, loopWarning: rec.loopStatus } : errInfo,
            scopeAudit,
            diagnostics: pickExecutionDiagnostics(err),
          });
          return;
        }
        if (job.cancelRequested || job.status === "cancelling" || err?.name === "AbortError") {
          settle("cancelled", {
            error: job.error || "Cancelled by orchestrator",
            errorInfo: classifyBackendError(err, tool),
            scopeAudit,
            diagnostics: pickExecutionDiagnostics(err),
          });
          return;
        }
        const errInfo = classifyBackendError(err, tool);
        const rec = DAG_JOB_TOOLS.has(tool)
          ? null
          : telemetry.recordCall({
              tool,
              args,
              ok: false,
              durationMs: Date.now() - job.startedAt,
              errorInfo: errInfo,
            });
        settle("failed", {
          error: err?.message || String(err),
          errorInfo: rec?.loopStatus ? { ...errInfo, loopWarning: rec.loopStatus } : errInfo,
          scopeAudit,
          diagnostics: pickExecutionDiagnostics(err),
        });
      })
      .finally(() => {
        clearTimeout(admissionTimer);
      });

    return {
      jobId,
      tool,
      status: "running",
      startedAt: new Date(now).toISOString(),
      timeoutMs,
      deadlineAt,
      waitCommand: `node ${JSON.stringify(WAIT_JOB_SCRIPT)} ${jobId}`,
      hint: "For zero-token reactive wakeup, launch `waitCommand` via background run_command (WaitMsBeforeAsync: 500, NotificationTimeoutSeconds: 600); or poll with job_status(jobId, waitSeconds). Cancel anytime with job_cancel(jobId). For multiple jobs, use `node wait-job.mjs --any <job1> <job2>` to wake on the first completion.",
    };
  }

  formatView(data, includeResult = true) {
    const end = data.finishedAt || Date.now();
    const out = {
      jobId: data.jobId,
      tool: data.tool,
      status: data.status,
      elapsedMs: Math.max(0, end - data.startedAt),
      startedAt: new Date(data.startedAt).toISOString(),
      updatedAt: new Date(data.updatedAt || data.startedAt).toISOString(),
      finishedAt: data.finishedAt ? new Date(data.finishedAt).toISOString() : null,
      meta: data.meta,
      progress: data.progress,
      ...(data.deadlineAt ? { deadlineAt: data.deadlineAt } : {}),
      ...(data.scopeAudit ? { scopeAudit: data.scopeAudit } : {}),
      ...(data.foreignOwner ? { foreignOwner: true } : {}),
    };
    if (includeResult) {
      if (
        data.status === "completed" ||
        (data.result !== null && data.result !== undefined)
      ) {
        out.result = data.result;
      }
      if (data.error) out.error = data.error;
      if (data.errorInfo) out.errorInfo = data.errorInfo;
    } else if (data.error) {
      out.error = truncate(data.error, 300);
      if (data.errorInfo?.errorKind) out.errorKind = data.errorInfo.errorKind;
    }
    return out;
  }

  async getStatus(jobId, waitSeconds = 0, { onProgress = null } = {}) {
    if (!jobId || typeof jobId !== "string") {
      throw new Error("`jobId` (string) is required.");
    }

    const job = this.jobs.get(jobId);
    if (!job) {
      const disk = this.loadFromDisk(jobId);
      if (!disk) {
        throw new Error(`Unknown jobId: ${jobId}`);
      }
      return this.formatView(disk, true);
    }

    const clampedWait = Math.min(Math.max(Number(waitSeconds) || 0, 0), MAX_WAIT_SECONDS);
    if (!TERMINAL_STATES.has(job.status) && clampedWait > 0) {
      if (onProgress && job.progress) {
        onProgress(job.progress);
      }
      if (onProgress) {
        job.progressSubscribers.add(onProgress);
      }
      try {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            const idx = job.waiters.indexOf(onDone);
            if (idx !== -1) job.waiters.splice(idx, 1);
            resolve();
          }, clampedWait * 1000);
          const onDone = () => {
            clearTimeout(timer);
            resolve();
          };
          job.waiters.push(onDone);
        });
      } finally {
        if (onProgress) {
          job.progressSubscribers.delete(onProgress);
        }
      }
    }

    return this.formatView(job, true);
  }

  cancel(jobId) {
    if (!jobId || typeof jobId !== "string") {
      throw new Error("`jobId` (string) is required.");
    }
    const job = this.jobs.get(jobId);
    if (!job) {
      const disk = this.loadFromDisk(jobId);
      if (!disk) throw new Error(`Unknown jobId: ${jobId}`);
      if (
        disk.foreignOwner &&
        (disk.status === "running" || disk.status === "cancelling")
      ) {
        return {
          jobId,
          cancelled: false,
          status: disk.status,
          reason: `Job is still active in another MCP process (pid=${disk.pid}).`,
        };
      }
      return {
        jobId,
        cancelled: false,
        status: disk.status,
        reason: "Job is already finished or from a previous session.",
      };
    }
    if (TERMINAL_STATES.has(job.status)) {
      return {
        jobId,
        cancelled: false,
        status: job.status,
        reason: `Job is already ${job.status}.`,
      };
    }
    if (job.status === "cancelling") {
      return {
        jobId,
        cancelled: true,
        status: "cancelling",
        reason: "Cancellation already in progress; waiting for runner to settle.",
      };
    }

    // Signal cancellation, but keep the job non-terminal until the runner
    // actually unwinds. This prevents waiters from waking while work is still
    // mutating files. Cold backend startup is abortable, so a runner settles
    // promptly on abort and no synthetic terminal fallback is needed.
    job.cancelRequested = true;
    job.status = "cancelling";
    job.error = "Cancelled by orchestrator";
    job.updatedAt = Date.now();
    this.persist(job);
    try {
      job.controller.abort(createAbortError("Cancelled by orchestrator"));
    } catch {}

    return { jobId, cancelled: true, status: "cancelling" };
  }

  list({ status, limit = 20 } = {}) {
    const merged = new Map();
    if (this.ensureDir()) {
      try {
        for (const f of fs.readdirSync(this.jobsDir)) {
          if (!f.startsWith("job-") || !f.endsWith(".json")) continue;
          const id = f.slice(0, -5);
          const disk = this.loadFromDisk(id);
          if (disk) merged.set(id, disk);
        }
      } catch {}
    }
    for (const [id, job] of this.jobs.entries()) {
      merged.set(id, job);
    }

    let items = Array.from(merged.values());
    if (status && typeof status === "string") {
      items = items.filter((j) => j.status === status);
    }
    items.sort((a, b) => {
      const aActive = a.status === "running" || a.status === "cancelling" ? 1 : 0;
      const bActive = b.status === "running" || b.status === "cancelling" ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return (b.startedAt || 0) - (a.startedAt || 0);
    });

    const max = Math.min(Math.max(Number(limit) || 20, 1), 50);
    return {
      jobs: items.slice(0, max).map((j) => this.formatView(j, false)),
      total: items.length,
    };
  }

  cancelAll() {
    for (const job of this.jobs.values()) {
      if (!TERMINAL_STATES.has(job.status)) {
        try {
          job.controller.abort(createAbortError("Server shutting down"));
        } catch {}
      }
    }
  }
}

const jobManager = new JobManager(JOBS_DIR);

async function checkStatus(args = {}) {
  // Fail fast on invalid routing inputs before probing three backend processes.
  assertExplicitPreferenceNotInvalid(args, "orchestrator_status");
  const requestedPreference = normalizePreference(args?.preference, { strict: true });
  validateTaskType(args?.taskType);
  const result = {
    version: SERVER_VERSION,
    codex: {
      bin: CODEX_BIN,
      exists: fs.existsSync(CODEX_BIN),
      version: null,
      probeOk: false,
      sdkLoaded: typeof Codex === "function",
    },
    dsh: {
      bin: DSH_BIN,
      exists: fs.existsSync(DSH_BIN),
      disabled: DSH_DISABLED,
      acpHandshake: null,
      pool: dshPool.getPoolStats(),
    },
    zcode: {
      bin: ZCODE_BIN,
      exists: fs.existsSync(ZCODE_BIN),
      disabled: ZCODE_DISABLED,
      builtinConfig: ZCODE_BUILTIN_CONFIG,
      builtinConfigExists: Boolean(ZCODE_BUILTIN_CONFIG && fs.existsSync(ZCODE_BUILTIN_CONFIG)),
      appServerHandshake: null,
      pool: zcodePool.getPoolStats(),
    },
    cc: {
      bin: CLAUDE_BIN,
      exists: ccBinaryExists(),
      disabled: CC_DISABLED,
      versionProbe: null,
      pool: ccPool.getPoolStats(),
    },
    acp: { agents: [] },
    externalTelemetry: {
      scanLocalSessions: getRuntimeProfile().effective?.monitor?.scanLocalSessions !== false,
      sources: ["claude", "kimi", "dsh", "codex"],
    },
    jobs: {
      dir: JOBS_DIR,
      waitScript: WAIT_JOB_SCRIPT,
      running: Array.from(jobManager.jobs.values()).filter((j) => j.status === "running").length,
      syncDefaultTimeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
      asyncDefaultTimeoutMs: DEFAULT_ASYNC_TIMEOUT_MS,
      defaultInlineOutputLimit: DEFAULT_INLINE_LIMIT,
    },
    telemetry: telemetry.getSummary(),
  };

  // Run all three backend probes concurrently. Each probe owns its error
  // handling so one backend's failure cannot mask or reject the others.
  const codexCheck = result.codex.exists
    ? (async () => {
        try {
          const ver = await runProcess(CODEX_BIN, ["--version"], {
            timeoutMs: 10_000,
          });
          const versionText = (ver.stdout || ver.stderr || "").trim();
          if (ver.timedOut || ver.signal || ver.code !== 0 || !versionText) {
            const reasons = [];
            if (ver.timedOut) reasons.push("timed out");
            if (ver.signal) reasons.push(`signal ${ver.signal}`);
            if (ver.code !== 0) reasons.push(`exit code ${ver.code}`);
            if (!versionText) reasons.push("empty version output");
            const stderrTail = truncate((ver.stderr || "").trim(), 200);
            result.codex.version = null;
            result.codex.error = `codex --version failed (${reasons.join(", ")})${
              stderrTail ? `: ${stderrTail}` : ""
            }`;
            result.codex.probeOk = false;
          } else {
            result.codex.version = versionText;
            result.codex.probeOk = true;
          }
        } catch (err) {
          result.codex.version = null;
          result.codex.error = err?.message || String(err);
          result.codex.probeOk = false;
        }
      })()
    : Promise.resolve();

  const dshCheck = !DSH_DISABLED && result.dsh.exists
    ? (async () => {
        try {
          const init = await dshPool.ensurePrimaryHandshake();
          result.dsh.acpHandshake = {
            ok: true,
            protocolVersion: init?.protocolVersion ?? null,
            agentInfo: init?.agentInfo ?? null,
            sessionCapabilities: init?.agentCapabilities?.sessionCapabilities ?? null,
          };
          result.dsh.pool = dshPool.getPoolStats();
        } catch (err) {
          result.dsh.acpHandshake = { ok: false, error: err.message };
        }
      })()
    : Promise.resolve();

  const zcodeCheck =
    !ZCODE_DISABLED && result.zcode.exists
      ? (async () => {
        try {
          const capabilities = await zcodePool.ensurePrimaryHandshake();
          result.zcode.appServerHandshake = {
            ok: true,
            capabilities: capabilities ?? null,
          };
          result.zcode.pool = zcodePool.getPoolStats();
        } catch (err) {
          result.zcode.appServerHandshake = { ok: false, error: err.message };
        }
      })()
    : Promise.resolve();

  const ccCheck =
    !CC_DISABLED && result.cc.exists
      ? (async () => {
          try {
            result.cc.versionProbe = await ccPool.probeVersion();
            result.cc.pool = ccPool.getPoolStats();
          } catch (err) {
            result.cc.versionProbe = { ok: false, version: null, error: err.message };
          }
        })()
      : Promise.resolve();

  await Promise.all([codexCheck, dshCheck, zcodeCheck, ccCheck]);

  const dshPoolStats = dshPool.getPoolStats();
  const zcodePoolStats = zcodePool.getPoolStats();
  const ccPoolStats = ccPool.getPoolStats();
  result.dsh.pool = dshPoolStats;
  result.zcode.pool = zcodePoolStats;
  result.cc.pool = ccPoolStats;

  const requestedTaskType = validateTaskType(args?.taskType) ?? null;
  result.routing = buildRoutingOverview({
    routingStats: telemetry.getRoutingStatsSnapshot(),
    poolStates: {
      dsh: {
        available:
          !DSH_DISABLED &&
          result.dsh.exists &&
          result.dsh.acpHandshake?.ok !== false,
        busyWorkers: dshPoolStats.busyWorkers,
        maxConcurrency: dshPoolStats.maxConcurrency,
      },
      zcode: {
        available:
          !ZCODE_DISABLED &&
          result.zcode.exists &&
          result.zcode.appServerHandshake?.ok !== false,
        busyWorkers: zcodePoolStats.busyWorkers,
        maxConcurrency: zcodePoolStats.maxConcurrency,
      },
      cc: {
        available:
          !CC_DISABLED &&
          result.cc.exists &&
          Boolean(result.cc.versionProbe?.ok),
        busyWorkers: ccPoolStats.busyWorkers,
        maxConcurrency: ccPoolStats.maxConcurrency,
      },
    },
    activeCooldowns: result.telemetry.activeCooldowns,
    taskType: requestedTaskType,
    preference: requestedPreference,
    profiles: workerProfiles,
    todayCallsByPool: telemetry.getTodayCallsByPool(),
    softBudgets,
  });

  const runtimeProfile = getRuntimeProfile();
  const availableBackends = ["cc", "dsh", "zcode", "codex"].filter((backend) => {
    if (backend === "cc") {
      return (
        !CC_DISABLED &&
        result.cc.exists &&
        Boolean(result.cc.versionProbe?.ok)
      );
    }
    if (backend === "dsh") {
      return (
        !DSH_DISABLED &&
        result.dsh.exists &&
        result.dsh.acpHandshake?.ok !== false
      );
    }
    if (backend === "zcode") {
      return (
        !ZCODE_DISABLED &&
        result.zcode.exists &&
        result.zcode.appServerHandshake?.ok !== false
      );
    }
    if (backend === "codex") {
      return result.codex.exists && result.codex.probeOk === true;
    }
    return false;
  });
  const activeCodingPools = availableBackends.filter(
    (backend) => backend === "cc" || backend === "dsh" || backend === "zcode"
  );
  const liveAcpAgents = acpPoolRegistry.listAgents();
  const liveAcpById = new Map(liveAcpAgents.map((a) => [a.id, a]));
  result.profile = {
    ...buildPublicRuntimeProfile(runtimeProfile, liveAcpById),
    availableBackends,
    activeCodingPools,
  };
  result.acp = {
    agents: liveAcpAgents.map((a) =>
      sanitizeAcpAgentPublic(a, runtimeProfile.effective?.acpAgents?.[a.id])
    ),
  };

  const profilePricing = runtimeProfile.effective?.pricing || {};
  try {
    await pricingManager.ensureFresh(profilePricing, { force: false, wait: false });
  } catch {}
  result.pricing = pricingManager.getStatus(profilePricing);
  try {
    const now = Date.now();
    const knownIds = collectKnownOrchestratedSessionIds(now);
    const scan = externalTelemetryScanner.scan({
      now,
      monitorConfig: runtimeProfile.effective?.monitor || {},
      knownOrchestratedSessionIds: knownIds,
    });
    result.externalTelemetry = {
      scanLocalSessions: runtimeProfile.effective?.monitor?.scanLocalSessions !== false,
      sources: scan.sources,
      totalCallsToday: Object.values(scan.todayByModel || {}).reduce(
        (sum, row) => sum + (Number(row?.calls) || 0),
        0
      ),
    };
  } catch {}

  return result;
}

/**
 * Write-mode single-tool delegations can easily exceed the 150s synchronous
 * timeout, so they default to async when the caller omits `async`. Explicit
 * `async: false` always wins, and verdictMode is read-only so it stays sync.
 */
function shouldRunAsync(toolName, toolArgs) {
  if (toolArgs?.async === true) return true;
  if (toolArgs?.async === false) return false;
  if (toolArgs?.verdictMode === true) return false;

  if (toolArgs?.async === undefined) {
    if (
      toolName === "dsh_run" ||
      toolName === "zcode_run" ||
      toolName === "cc_run" ||
      toolName === "acp_run"
    ) {
      return toolArgs?.permissionPolicy === "allow_all";
    }
    if (toolName === "codex_run") {
      return (
        toolArgs?.sandboxMode === "workspace-write" ||
        toolArgs?.sandboxMode === "danger-full-access"
      );
    }
    return false;
  }

  return false;
}

/**
 * Compact a partial scope audit for error payloads: only surface it when the
 * failed turn actually changed files or violated the configured scope.
 */
function truncateHard(str, max) {
  if (typeof str !== "string") return "";
  if (str.length <= max) return str;
  if (max <= 3) return str.slice(0, max);
  return `${str.slice(0, max - 3)}...`;
}

function compactErrorHookBlocks(blocks, limit = 10) {
  if (!Array.isArray(blocks)) return [];
  return blocks
    .slice(0, limit)
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const out = {};
      if (typeof entry.toolName === "string" && entry.toolName) {
        out.toolName = truncateHard(entry.toolName, 80);
      }
      if (Array.isArray(entry.paths)) {
        out.paths = entry.paths
          .slice(0, 3)
          .map((p) => truncateHard(String(p), 160));
      }
      if (typeof entry.reason === "string" && entry.reason) {
        out.reason = truncateHard(entry.reason, 160);
      }
      if (typeof entry.matchedRule === "string" && entry.matchedRule) {
        out.matchedRule = truncateHard(entry.matchedRule, 80);
      }
      if (typeof entry.ts === "string" && entry.ts) {
        out.ts = truncateHard(entry.ts, 40);
      }
      return Object.keys(out).length > 0 ? out : null;
    })
    .filter(Boolean);
}

function compactErrorRollbackInfo(info) {
  if (!info || typeof info !== "object") return null;
  const out = {};
  for (const key of [
    "rolledBack",
    "checkpointId",
    "worktreePath",
    "headSha",
    "restoredTreeSha",
    "stagedTreeSha",
    "recoveryRef",
    "concurrentMutationDetected",
    "restoredFailedStep",
  ]) {
    if (info[key] !== undefined) {
      out[key] = typeof info[key] === "string" ? truncate(info[key], 300) : info[key];
    }
  }
  if (typeof info.error === "string" && info.error) {
    out.error = truncate(info.error, 300);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function attachErrorExecutionFields(errInfo, source) {
  if (!errInfo || !source || typeof source !== "object") return errInfo;
  const candidates = [source, source.errorInfo].filter(
    (v) => v && typeof v === "object"
  );
  for (const src of candidates) {
    if (typeof src.checkpointId === "string" && src.checkpointId && !errInfo.checkpointId) {
      errInfo.checkpointId = truncate(src.checkpointId, 200);
    }
    if (typeof src.rolledBack === "boolean" && errInfo.rolledBack === undefined) {
      errInfo.rolledBack = src.rolledBack;
    }
    if (src.rollbackInfo && typeof src.rollbackInfo === "object" && !errInfo.rollbackInfo) {
      const compact = compactErrorRollbackInfo(src.rollbackInfo);
      if (compact) errInfo.rollbackInfo = compact;
    }
    if (Array.isArray(src.hookBlocks) && !errInfo.hookBlocks) {
      errInfo.hookBlocks = compactErrorHookBlocks(src.hookBlocks, 10);
    }
    if (
      typeof src.checkpointError === "string" &&
      src.checkpointError &&
      !errInfo.checkpointError
    ) {
      errInfo.checkpointError = truncate(src.checkpointError, 300);
    }
  }
  return errInfo;
}

function formatExecutionErrorExtras(errInfo) {
  if (!errInfo || typeof errInfo !== "object") return "";
  const lines = [];
  if (errInfo.checkpointId) lines.push(`checkpointId: ${errInfo.checkpointId}`);
  if (typeof errInfo.rolledBack === "boolean") {
    lines.push(`rolledBack: ${errInfo.rolledBack}`);
  }
  if (errInfo.rollbackInfo) {
    lines.push(`rollbackInfo: ${JSON.stringify(errInfo.rollbackInfo)}`);
  }
  if (Array.isArray(errInfo.hookBlocks) && errInfo.hookBlocks.length > 0) {
    lines.push(`hookBlocks: ${JSON.stringify(errInfo.hookBlocks)}`);
  }
  if (errInfo.checkpointError) {
    lines.push(`checkpointError: ${errInfo.checkpointError}`);
  }
  return lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
}

function summarizeScopeAudit(scopeAudit) {
  if (!scopeAudit || typeof scopeAudit !== "object") return null;
  const changedFiles = Array.isArray(scopeAudit.changedFiles) ? scopeAudit.changedFiles : [];
  const violations = Array.isArray(scopeAudit.violations) ? scopeAudit.violations : [];
  if (changedFiles.length === 0 && violations.length === 0) return null;
  return { changedFiles, violations };
}

/**
 * Shared dispatch path for the four model backends. Validates first (so bad
 * arguments never consume a cooldown), then either starts a durable async job
 * or executes synchronously with telemetry and loop detection.
 */
async function dispatchBackendTool({
  toolName,
  toolArgs,
  telemetryArgs = toolArgs,
  validate,
  runner,
  onProgress,
  includeUsage = false,
}) {
  const effectiveArgs = normalizeReasoningEffortArgs(toolArgs, toolName);
  const effectiveTelemetryArgs =
    telemetryArgs === toolArgs
      ? effectiveArgs
      : normalizeReasoningEffortArgs(telemetryArgs, toolName);
  validate(effectiveArgs);
  enforceCooldownCheck(toolName, effectiveTelemetryArgs);

  if (shouldRunAsync(toolName, effectiveArgs)) {
    return jobManager.start(
      toolName,
      effectiveTelemetryArgs,
      (hooks) => runner(effectiveArgs, hooks)
    );
  }

  const syncTimeoutMs = resolveTimeoutMs(effectiveArgs, false);
  const deadlineAt = Date.now() + syncTimeoutMs;
  const controller = new AbortController();
  const timeoutErr = new Error(`${toolName} timed out after ${syncTimeoutMs}ms`);
  timeoutErr.timedOut = true;
  const admissionTimer = setTimeout(() => {
    try {
      controller.abort(timeoutErr);
    } catch {}
  }, syncTimeoutMs);
  admissionTimer.unref?.();

  const t0 = Date.now();
  try {
    const payload = await runner(effectiveArgs, {
      signal: controller.signal,
      onProgress,
      isAsync: false,
      deadlineAt,
    });
    const rec = telemetry.recordCall({
      tool: toolName,
      args: effectiveTelemetryArgs,
      ok: true,
      durationMs: Date.now() - t0,
      ...(includeUsage ? { usage: payload?.usage || null } : {}),
      result: payload,
    });
    attachTelemetryOutcome(payload, rec);
    return payload;
  } catch (err) {
    // If the admission deadline fired, surface the timeout rather than a
    // generic abort produced by a runner reacting to the signal.
    let outErr = err;
    const priorScopeAudit =
      outErr && typeof outErr === "object" ? outErr.scopeAudit : null;
    const admissionReason = controller.signal.aborted ? controller.signal.reason : null;
    if (
      admissionReason?.timedOut &&
      (!outErr || outErr.name === "AbortError" || !/timed?\s*out/i.test(outErr.message || ""))
    ) {
      outErr = admissionReason;
      if (priorScopeAudit && !outErr.scopeAudit) outErr.scopeAudit = priorScopeAudit;
      if (err && typeof err === "object") {
        for (const key of [
          "checkpointId",
          "rolledBack",
          "rollbackInfo",
          "hookBlocks",
          "checkpointError",
        ]) {
          if (err[key] !== undefined && outErr[key] === undefined) {
            outErr[key] = err[key];
          }
        }
      }
    }
    const errInfo = classifyBackendError(outErr, toolName);
    const scopeAudit = summarizeScopeAudit(
      outErr && typeof outErr === "object" ? outErr.scopeAudit : null
    );
    if (scopeAudit) errInfo.scopeAudit = scopeAudit;
    attachErrorExecutionFields(errInfo, outErr);
    const rec = telemetry.recordCall({
      tool: toolName,
      args: effectiveTelemetryArgs,
      ok: false,
      durationMs: Date.now() - t0,
      errorInfo: errInfo,
    });
    if (rec?.loopStatus) {
      errInfo.loopWarning = rec.loopStatus;
    }
    if (outErr && typeof outErr === "object") {
      outErr.errorInfo = errInfo;
    }
    throw outErr;
  } finally {
    clearTimeout(admissionTimer);
  }
}

// ---------------------------------------------------------------------------
// 5. MCP Tool Definitions & JSON-RPC 2.0 Stdio Server (with Progress Notices)
// ---------------------------------------------------------------------------

const SCOPE_PROPERTIES = {
  allowedPaths: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional repo/cwd-relative allowed path prefixes or globs (e.g. ['src/api/', 'tests/']). Violations are audited via git diff and blocked in DSH ACP and ZCode.",
  },
  forbiddenPaths: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional forbidden path prefixes or globs (e.g. ['lib/billing/']). Sensitive files (.env*, .git/) are protected by default.",
  },
  allowSensitiveFiles: {
    type: "boolean",
    description:
      "If true, disables the default .env*/.git/ protection in scopeAudit (default false).",
  },
};

const CHECKPOINT_CONTROL_PROPERTIES = {
  autoCheckpoint: {
    type: "boolean",
    description:
      "If true, create a git worktree checkpoint before the turn and return its checkpointId (best-effort; no-op when cwd is not an eligible linked worktree). Default false.",
  },
  rollbackOnScopeViolation: {
    type: "boolean",
    description:
      "Implies autoCheckpoint: true. If the post-turn scopeAudit reports violations, automatically roll back to the pre-turn checkpoint and report rolledBack/rollbackInfo. Default false.",
  },
};

const CC_CAP_PROPERTIES = {
  maxBudgetUsd: {
    type: "number",
    exclusiveMinimum: 0,
    description: "Optional opt-in positive USD budget cap; omit for unlimited.",
  },
  maxTurns: {
    type: "integer",
    minimum: 1,
    description: "Optional opt-in positive assistant-turn cap; omit for unlimited.",
  },
  maxConsecutiveToolErrors: {
    type: "integer",
    minimum: 1,
    description: "Optional opt-in positive consecutive tool-error cap; omit for unlimited.",
  },
  enableScopeHook: {
    type: "boolean",
    description:
      "If true (default in allow_all), install the live PreToolUse scope guard hook that blocks out-of-scope Write/Edit paths during the turn.",
  },
};

const TASK_CONTROL_PROPERTIES = {
  taskId: {
    type: "string",
    description:
      "Optional stable task identifier to group retries/rework attempts, track rework metrics, and detect repeated failure loops.",
  },
  taskType: {
    type: "string",
    enum: VALID_TASK_TYPES,
    description:
      "Optional task category for adaptive worker-pool routing telemetry (feature, bugfix, test, refactor, large_context, review, general).",
  },
  acceptance: {
    type: "string",
    description:
      "Optional concise acceptance criteria (one sentence) appended to the prompt and saved in job metadata for consistent verification.",
  },
  ignoreCooldown: {
    type: "boolean",
    description:
      "If true, bypasses active quota/rate-limit cooldown pre-check for this model (default false).",
  },
};

const DAG_NODE_PROPERTIES = {
  id: {
    type: "string",
    description: "Unique node id (letters, digits, dot, underscore, hyphen; max 64 chars).",
  },
  kind: {
    type: "string",
    enum: VALID_NODE_KINDS,
    description:
      "worker = LLM worker turn, shell = zero-LLM local command, review = fresh read-only cross-family verdict.",
  },
  dependsOn: {
    type: "array",
    items: { type: "string" },
    description: "Node ids that must complete (or be skipped) before this node becomes ready.",
  },
  prompt: { type: "string", description: "Worker/review prompt. Supports {{nodes.<id>.<field>}} interpolation." },
  backend: {
    oneOf: [
      { type: "string", enum: ["auto", "dsh", "zcode", "codex", "cc", "acp"] },
      { type: "string", pattern: "^acp:[a-z0-9][a-z0-9._-]{0,63}$" },
    ],
    description:
      "Worker backend (auto routes through weighted pool scoring; worker defaults to auto). Review backend accepts auto/codex/dsh/zcode/cc/acp. Also accepts 'acp:<agentId>' or 'acp' with `agent`.",
  },
  agent: {
    type: "string",
    description: "ACP agent id when backend is 'acp' (for example 'kimi').",
  },
  command: { type: "string", description: "Shell command to run through the platform shell (shell nodes)." },
  argv: {
    type: "array",
    items: { type: "string" },
    description: "Shell argv array executed without a shell (shell nodes; alternative to command).",
  },
  readOnly: {
    type: "boolean",
    description:
      "Shell nodes only: mark a local command (test/lint/build) as read-only so parallel shell nodes may share a cwd without a write-conflict error.",
  },
  cwd: { type: "string", description: "Optional repo-relative or absolute working directory override." },
  worktree: {
    type: "boolean",
    description: "Run this worker in an isolated git worktree/branch.",
  },
  permissionPolicy: {
    type: "string",
    enum: ["read_only", "allow_all"],
    description: "Worker permission policy (default allow_all; review nodes always run read-only).",
  },
  model: { type: "string", description: "Optional model override for the resolved backend." },
  reasoningEffort: {
    type: "string",
    description: "Optional reasoning effort for the resolved backend.",
  },
  taskType: {
    type: "string",
    enum: VALID_TASK_TYPES,
    description: "Adaptive routing task category used for worker pool scoring and telemetry.",
  },
  taskId: {
    type: "string",
    description: "Optional stable taskId shared across nodes for rework attribution.",
  },
  acceptance: { type: "string", description: "Optional acceptance criteria appended to the prompt." },
  allowedPaths: { type: "array", items: { type: "string" }, description: "Optional allowed path prefixes/globs." },
  forbiddenPaths: { type: "array", items: { type: "string" }, description: "Optional forbidden path prefixes/globs." },
  retries: {
    type: "integer",
    minimum: 0,
    maximum: DAG_LIMITS.maxNodeRetries,
    description: `Automatic retries for retryable failures (0-${DAG_LIMITS.maxNodeRetries}).`,
  },
  timeoutMs: { type: "number", description: "Optional per-node timeout in milliseconds." },
  maxBudgetUsd: {
    type: "number",
    description: "CC worker nodes only: opt-in positive USD budget cap for the turn (omit for unlimited).",
  },
  maxTurns: {
    type: "integer",
    minimum: 1,
    description: "CC worker nodes only: opt-in positive assistant-turn cap (omit for unlimited).",
  },
  maxConsecutiveToolErrors: {
    type: "integer",
    minimum: 1,
    description: "CC worker nodes only: opt-in positive consecutive tool-error cap (omit for unlimited).",
  },
  enableScopeHook: {
    type: "boolean",
    description: "CC worker nodes only: enable the live PreToolUse scope guard hook (default true).",
  },
  autoCheckpoint: {
    type: "boolean",
    description: "Create a pre-turn git worktree checkpoint when the node cwd is an eligible linked worktree (default false).",
  },
  rollbackOnScopeViolation: {
    type: "boolean",
    description: "Implies autoCheckpoint: automatically roll back to the pre-turn checkpoint when scopeAudit reports violations (default false).",
  },
};

const DAG_NODE_SCHEMA = {
  type: "object",
  properties: DAG_NODE_PROPERTIES,
  required: ["id", "kind"],
  additionalProperties: true,
};

const DAG_RUN_PROPERTIES = {
  nodes: {
    type: "array",
    items: DAG_NODE_SCHEMA,
    minItems: 1,
    maxItems: DAG_LIMITS.maxNodes,
    description:
      "DAG nodes (max 20, depth 8). Parallel worker tracks are auto-worktree-isolated when they share a cwd.",
  },
  cwd: { type: "string", description: "Absolute default repository cwd for nodes." },
  preference: {
    type: "string",
    enum: VALID_PREFERENCES,
    description: "Multi-objective routing preference for auto worker nodes (default balanced).",
  },
  autoWorktree: {
    type: "boolean",
    description: "Automatically give concurrent writers isolated git worktrees (recommended).",
  },
  maxConcurrency: {
    type: "number",
    minimum: 1,
    maximum: DAG_LIMITS.maxConcurrency,
    description: `Maximum parallel nodes (1-${DAG_LIMITS.maxConcurrency}, default ${DAG_LIMITS.defaultConcurrency}).`,
  },
  failFast: {
    type: "boolean",
    description: "Stop scheduling and abort in-flight branches after the first terminal failure.",
  },
  async: {
    type: "boolean",
    description: "If true (default), return a jobId immediately; poll with job_status or wait-job.mjs.",
  },
  timeoutMs: {
    type: "number",
    description: "Job timeout in milliseconds (default 150000 sync, 1800000 async).",
  },
};

const DAG_RESUME_PROPERTIES = {
  dagId: { type: "string", description: "DAG checkpoint id returned by dag_run." },
  patchNodes: {
    type: "array",
    items: {
      type: "object",
      properties: {
        id: { type: "string" },
        forceRerun: { type: "boolean" },
        ...DAG_NODE_PROPERTIES,
      },
      required: ["id"],
      additionalProperties: true,
    },
    description: "Patch existing non-completed nodes (prompt/backend/command/argv/dependsOn/etc.).",
  },
  addNodes: {
    type: "array",
    items: DAG_NODE_SCHEMA,
    description: "Append new fix/verification nodes during local re-planning.",
  },
  rewireDependencies: {
    type: "array",
    items: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        dependsOn: { type: "array", items: { type: "string" } },
      },
      required: ["nodeId", "dependsOn"],
      additionalProperties: false,
    },
    description: "Rewrite dependsOn edges to insert a fix node between existing nodes.",
  },
  skipNodes: {
    type: "array",
    items: { type: "string" },
    description: "Mark confirmed false-positive nodes skipped so dependents can continue.",
  },
  retryFailed: {
    type: "boolean",
    description: "Reset failed/paused/blocked/cancelled nodes before resuming (default true).",
  },
  preference: {
    type: "string",
    enum: VALID_PREFERENCES,
    description: "Optional preference override for auto worker nodes rescheduled by this resume.",
  },
  maxConcurrency: {
    type: "number",
    minimum: 1,
    maximum: DAG_LIMITS.maxConcurrency,
    description: `Maximum parallel nodes (1-${DAG_LIMITS.maxConcurrency}).`,
  },
  failFast: {
    type: "boolean",
    description: "Stop after the first terminal failure during this resume.",
  },
  async: {
    type: "boolean",
    description: "If true (default), return a jobId immediately; poll with job_status or wait-job.mjs.",
  },
  timeoutMs: {
    type: "number",
    description: "Job timeout in milliseconds (default 1800000 for async).",
  },
};

const TOOLS = [
  {
    name: "orchestrator_status",
    description:
      "Check health and connectivity of local Codex CLI, DeepSeek Harness ACP pool, ZCode app-server pool, Claude Code pool, and background async job stats.",
    inputSchema: {
      type: "object",
      properties: {
        includePoolDetails: {
          type: "boolean",
          description: "Include detailed DSH ACP pool stats (default true).",
        },
        taskType: {
          type: "string",
          enum: VALID_TASK_TYPES,
          description:
            "Optional task category to include a focused `routing.activeRecommendation` for that task type.",
        },
        preference: {
          type: "string",
          enum: VALID_PREFERENCES,
          description:
            "Optional multi-objective routing preference: balanced (default), quality, fast, or economy. Applies to the whole `routing` overview and its breakdown/metrics.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "codex_run",
    description:
      "Run a task or follow-up turn on local Codex CLI via @openai/codex-sdk. Defaults to read-only sandbox; set sandboxMode='workspace-write' only when delegating code edits. Set verdictMode=true for strict fresh-context read-only verification with structured JSON Verdict output. Supports allowedPaths/forbiddenPaths scope auditing and async=true (30+ min background jobs).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Clear task or review instructions for Codex." },
        cwd: { type: "string", description: "Absolute working directory path (defaults to current workspace)." },
        threadId: { type: "string", description: "Optional Codex threadId from a previous call to continue the same conversation (forbidden when verdictMode=true)." },
        sandboxMode: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Sandbox policy. Default: 'read-only'.",
        },
        model: {
          type: "string",
          description:
            "Optional Codex model override. Accepts role aliases 'daily', 'heavy', 'image' (resolved via profile.json / profile.effective.codex) or a concrete model slug; omit to inherit the profile daily model or Codex CLI's native config.toml default.",
        },
        reasoningEffort: {
          type: "string",
          description:
            "Optional freeform reasoning effort level (typical values: 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'). 'persistent' is user-opt-in only (high quota usage; requires a larger timeoutMs).",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional local image file paths (absolute or cwd-relative) to attach for visual inspection or ChatGPT built-in image_gen editing/reference.",
        },
        verdictMode: {
          type: "boolean",
          description:
            "If true, enforces read-only sandbox + fresh thread (no threadId) + structured Verdict JSON outputSchema with path/line/command evidence.",
        },
        outputSchema: {
          type: "object",
          description: "Optional JSON Schema to constrain Codex's finalResponse into structured JSON.",
        },
        ...SCOPE_PROPERTIES,
        ...CHECKPOINT_CONTROL_PROPERTIES,
        ...TASK_CONTROL_PROPERTIES,
        async: {
          type: "boolean",
          description: "If true, launch in background and immediately return a jobId (30 min timeout). Defaults to true for write turns (sandboxMode='workspace-write' or 'danger-full-access') and false for read-only/verdictMode turns; set false to force synchronous execution (150s timeout). Poll via job_status.",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default 150000 for sync, 1800000 for async).",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_review",
    description:
      "Run OpenAI Codex's native non-interactive read-only code review (`codex review`) on uncommitted changes, a base branch diff, or a specific commit. Set async=true for deep/large reviews.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute git repository working directory." },
        uncommitted: {
          type: "boolean",
          description: "Review staged, unstaged, and untracked changes (default true if base and commit are omitted).",
        },
        base: { type: "string", description: "Review changes against this base branch (e.g. 'main')." },
        commit: { type: "string", description: "Review changes introduced by a specific commit SHA." },
        title: { type: "string", description: "Optional title for the review summary." },
        model: {
          type: "string",
          description:
            "Optional Codex model override. Accepts role aliases 'daily', 'heavy', 'image' (resolved via profile.json / profile.effective.codex) or a concrete model slug; omit to inherit the profile daily model or Codex CLI's native config.toml default.",
        },
        reasoningEffort: {
          type: "string",
          description:
            "Optional freeform reasoning effort level for the review (typical values: 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'). 'persistent' is user-opt-in only (high quota usage; requires a larger timeoutMs).",
        },
        prompt: { type: "string", description: "Optional custom review focus / instructions." },
        taskId: TASK_CONTROL_PROPERTIES.taskId,
        taskType: TASK_CONTROL_PROPERTIES.taskType,
        ignoreCooldown: TASK_CONTROL_PROPERTIES.ignoreCooldown,
        async: {
          type: "boolean",
          description: "If true, launch in background and immediately return a jobId (default 30 min timeout). Poll via job_status.",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default 150000 for sync, 1800000 for async).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "dsh_run",
    description:
      "Send a prompt to local DeepSeek Harness via a pooled ACP server (`dsh --profile acp`, up to 3 concurrent workers with sessionId affinity). Defaults to permissionPolicy='read_only'; set 'allow_all' only when delegating edits. Supports verdictMode=true (fresh read-only JSON verdict), allowedPaths/forbiddenPaths scope enforcement, and async=true.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Task or review prompt for DeepSeek Harness." },
        cwd: { type: "string", description: "Absolute working directory path." },
        sessionId: { type: "string", description: "Optional ACP sessionId to continue an existing conversation (forbidden when verdictMode=true)." },
        permissionPolicy: {
          type: "string",
          enum: ["read_only", "allow_all"],
          description: "Tool permission policy during this turn. Default: 'read_only'.",
        },
        provider: {
          type: "string",
          description: "Optional DSH model provider override (e.g. 'deepseek-official', 'custom-router').",
        },
        model: {
          type: "string",
          description: "Optional DSH model id override (e.g. 'auto/deepseek-v4.1-flash' or 'deepseek-v4.1-flash-1214').",
        },
        reasoningEffort: {
          type: "string",
          description:
            "Optional freeform DeepSeek reasoning effort (typical values: 'off', 'low', 'medium', 'high', 'xhigh', 'max').",
        },
        verdictMode: {
          type: "boolean",
          description:
            "If true, enforces read_only permission + fresh session (no sessionId) + structured Verdict JSON response parsing.",
        },
        ...SCOPE_PROPERTIES,
        ...CHECKPOINT_CONTROL_PROPERTIES,
        ...TASK_CONTROL_PROPERTIES,
        async: {
          type: "boolean",
          description: "If true, launch in background and immediately return a jobId (30 min timeout). Defaults to true for write turns (permissionPolicy='allow_all') and false for read-only/verdictMode turns; set false to force synchronous execution (150s timeout). Poll via job_status.",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default 150000 for sync, 1800000 for async).",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "dsh_close",
    description: "Close an existing DeepSeek Harness ACP session when done.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "ACP sessionId to close." },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "acp_run",
    description:
      "Send a prompt to any registered universal ACP v1 agent (e.g. 'kimi' or custom profile acpAgents) through a pooled ACP server. Defaults to permissionPolicy='read_only'; supports verdictMode=true (fresh read-only JSON verdict), allowedPaths/forbiddenPaths scope enforcement, and async=true.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "ACP agent id from profile acpAgents (e.g. 'kimi'). Required.",
        },
        prompt: { type: "string", description: "Task or review prompt for the ACP agent." },
        cwd: { type: "string", description: "Absolute working directory path." },
        sessionId: { type: "string", description: "Optional ACP sessionId to continue an existing conversation (forbidden when verdictMode=true)." },
        permissionPolicy: {
          type: "string",
          enum: ["read_only", "allow_all"],
          description: "Tool permission policy during this turn. Default: 'read_only'.",
        },
        model: { type: "string", description: "Optional model id override." },
        reasoningEffort: {
          type: "string",
          description: "Optional reasoning effort hint (e.g. 'low', 'medium', 'high', 'xhigh', 'max').",
        },
        verdictMode: {
          type: "boolean",
          description:
            "If true, enforces read_only permission + fresh session (no sessionId) + structured Verdict JSON response parsing.",
        },
        ...SCOPE_PROPERTIES,
        ...CHECKPOINT_CONTROL_PROPERTIES,
        ...TASK_CONTROL_PROPERTIES,
        async: {
          type: "boolean",
          description: "If true, launch in background and immediately return a jobId (30 min timeout). Defaults to true for write turns and false for read-only/verdictMode turns. Poll via job_status.",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default 150000 for sync, 1800000 for async).",
        },
      },
      required: ["agent", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "acp_close",
    description: "Close an ACP agent session. Omit sessionId to close active sessions for that agent.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "ACP agent id (e.g. 'kimi')." },
        sessionId: { type: "string", description: "Optional ACP sessionId to close." },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "zcode_run",
    description:
      "Send a prompt to local ZCode via a pooled `zcode app-server --stdio` backend (up to 3 concurrent workers with sessionId affinity). Defaults to permissionPolicy='read_only'; set 'allow_all' only when delegating edits. Supports verdictMode=true (fresh read-only JSON verdict), allowedPaths/forbiddenPaths scope enforcement, and async=true.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Task or review prompt for ZCode." },
        cwd: { type: "string", description: "Absolute working directory path." },
        sessionId: { type: "string", description: "Optional ZCode sessionId to continue an existing conversation (forbidden when verdictMode=true)." },
        permissionPolicy: {
          type: "string",
          enum: ["read_only", "allow_all"],
          description: "Tool permission policy during this turn. Default: 'read_only'.",
        },
        provider: {
          type: "string",
          description: "Optional ZCode provider override (e.g. 'zcode').",
        },
        model: {
          type: "string",
          description: "Optional ZCode model id override (e.g. 'auto/glm-5').",
        },
        reasoningEffort: {
          type: "string",
          description:
            "Optional freeform ZCode thoughtLevel override (typical values: 'off', 'low', 'medium', 'high', 'max'; unsupported levels are skipped cleanly).",
        },
        verdictMode: {
          type: "boolean",
          description:
            "If true, enforces read_only permission + fresh session (no sessionId) + structured Verdict JSON response parsing.",
        },
        ...SCOPE_PROPERTIES,
        ...CHECKPOINT_CONTROL_PROPERTIES,
        ...TASK_CONTROL_PROPERTIES,
        async: {
          type: "boolean",
          description: "If true, launch in background and immediately return a jobId (30 min timeout). Defaults to true for write turns (permissionPolicy='allow_all') and false for read-only/verdictMode turns; set false to force synchronous execution (150s timeout). Poll via job_status.",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default 150000 for sync, 1800000 for async).",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "zcode_close",
    description: "Close an existing ZCode app-server session when done.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "ZCode sessionId to close." },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "cc_run",
    description:
      "Send a prompt to local Claude Code CLI via a pooled `claude -p --output-format stream-json` backend (up to 3 concurrent workers with sessionId affinity). Defaults to permissionPolicy='read_only'; set 'allow_all' only when delegating edits. Write turns enforce forbiddenPaths on Edit/Write via temporary --settings permissions.deny, install a live PreToolUse scope guard hook (enableScopeHook, default true, reports hookBlocks), and audit all workspace/shell/commit changes post-run via scopeAudit; optional opt-in maxBudgetUsd/maxTurns/maxConsecutiveToolErrors caps stay unlimited unless supplied (cap stops preserve partial work + sessionId for resume), and autoCheckpoint/rollbackOnScopeViolation snapshot and restore linked worktrees on scope violations. Read-only and verdictMode turns enforce physical --tools Read,Grep,Glob, isolated MCP, and disabled hooks. Supports verdictMode=true (fresh read-only JSON verdict), allowedPaths/forbiddenPaths scope enforcement, and async=true.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Task or review prompt for Claude Code." },
        cwd: { type: "string", description: "Absolute working directory path." },
        sessionId: { type: "string", description: "Optional Claude Code sessionId to continue an existing conversation (forbidden when verdictMode=true)." },
        permissionPolicy: {
          type: "string",
          enum: ["read_only", "allow_all"],
          description: "Tool permission policy during this turn. Default: 'read_only'.",
        },
        model: {
          type: "string",
          description: "Optional Claude Code model override (e.g. 'sonnet', 'opus', 'haiku').",
        },
        reasoningEffort: {
          type: "string",
          description:
            "Optional freeform Claude Code reasoning effort level (typical values: 'low', 'medium', 'high', 'xhigh', 'max').",
        },
        verdictMode: {
          type: "boolean",
          description:
            "If true, enforces read_only permission + fresh session (no sessionId) + structured Verdict JSON response parsing.",
        },
        isolateMcp: {
          type: "boolean",
          description:
            "If true, passes --strict-mcp-config with an empty MCP config so Claude Code does not load user/project MCP servers (forced true in verdictMode).",
        },
        ...SCOPE_PROPERTIES,
        ...CHECKPOINT_CONTROL_PROPERTIES,
        ...CC_CAP_PROPERTIES,
        ...TASK_CONTROL_PROPERTIES,
        async: {
          type: "boolean",
          description: "If true, launch in background and immediately return a jobId (30 min timeout). Defaults to true for write turns (permissionPolicy='allow_all') and false for read-only/verdictMode turns; set false to force synchronous execution (150s timeout). Poll via job_status.",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default 150000 for sync, 1800000 for async).",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "cc_close",
    description: "Close an existing Claude Code session when done.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Claude Code sessionId to close." },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "worktree_create",
    description:
      "Create an isolated git worktree and branch for parallel multi-agent edits. Optionally copies local environment files and symlinks dependency directories.",
    inputSchema: {
      type: "object",
      properties: {
        repoCwd: { type: "string", description: "Absolute path inside the main git repository." },
        name: { type: "string", description: "Short descriptive track name, for example api-validation or ui-refactor." },
        baseRef: { type: "string", description: "Git ref to branch from (default HEAD)." },
        copyEnv: { type: "boolean", description: "Copy non-template environment files from main repo root (default false)." },
        symlinkDirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional repo-relative directory names to symlink into the worktree.",
        },
      },
      required: ["repoCwd", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "worktree_list",
    description:
      "List all git worktrees for a repository along with branch names, dirty file counts, and non-redundant merge conflict pre-checks (read-only git merge-tree for clean committed branches, or filename overlap for uncommitted edits).",
    inputSchema: {
      type: "object",
      properties: {
        repoCwd: { type: "string", description: "Absolute path inside the git repository." },
      },
      required: ["repoCwd"],
      additionalProperties: false,
    },
  },
  {
    name: "worktree_cleanup",
    description:
      "Safely remove a git worktree created for isolated edits. Refuses the main repository and dirty worktrees unless force is true, and can optionally delete the orchestrator branch.",
    inputSchema: {
      type: "object",
      properties: {
        repoCwd: { type: "string", description: "Absolute path inside the main git repository." },
        worktreePath: { type: "string", description: "Absolute path of the worktree to remove." },
        deleteBranch: { type: "boolean", description: "Also delete the worktree orchestrator branch (default false)." },
        force: { type: "boolean", description: "Force removal even if the worktree has uncommitted changes (default false)." },
      },
      required: ["repoCwd", "worktreePath"],
      additionalProperties: false,
    },
  },
  {
    name: "worktree_checkpoint",
    description:
      "Capture the full working-tree state (HEAD + staged + unstaged + untracked files) of a linked git worktree into a non-polluting checkpoint ref (refs/trihelm/checkpoints/...). Never mutates the worktree index, branch history, or stash list.",
    inputSchema: {
      type: "object",
      properties: {
        repoCwd: { type: "string", description: "Optional absolute path inside the main git repository (inferred from worktreePath when omitted)." },
        worktreePath: { type: "string", description: "Absolute path of the linked worktree to checkpoint." },
        label: { type: "string", description: "Optional human-readable checkpoint label." },
      },
      required: ["worktreePath"],
      additionalProperties: false,
    },
  },
  {
    name: "worktree_rollback",
    description:
      "Restore a linked git worktree to a previously captured checkpoint (latest when checkpointId is omitted): resets HEAD, removes post-checkpoint files, and restores the exact recorded snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        repoCwd: { type: "string", description: "Optional absolute path inside the main git repository (inferred from worktreePath when omitted)." },
        worktreePath: { type: "string", description: "Absolute path of the linked worktree to roll back." },
        checkpointId: { type: "string", description: "Optional checkpointId to restore (defaults to the latest checkpoint for the worktree)." },
      },
      required: ["worktreePath"],
      additionalProperties: false,
    },
  },
  {
    name: "worktree_merge",
    description:
      "Atomically merge one or more registered linked worktrees into a target branch, with optional squash strategy, verification command (mode 'each' or 'final'), auto-rollback on failure, and post-merge worktree cleanup. Returns a structured outcome including per-worktree results and conflicts.",
    inputSchema: {
      type: "object",
      properties: {
        repoCwd: { type: "string", description: "Absolute path inside the main git repository." },
        worktreePaths: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Absolute paths of registered linked worktrees to merge in order (clean branches merge first).",
        },
        targetBranch: { type: "string", description: "Optional target branch to check out/merge into (defaults to current branch)." },
        strategy: {
          type: "string",
          enum: ["merge", "squash"],
          description: "Merge strategy (default 'merge').",
        },
        verifyCommand: { type: "string", description: "Optional shell command run to verify the merged result." },
        verifyMode: {
          type: "string",
          enum: ["each", "final"],
          description: "Run verifyCommand after each worktree merge ('each', default) or once at the end ('final').",
        },
        autoRollbackOnFailure: {
          type: "boolean",
          description: "Automatically reset the target branch to the pre-merge state on conflict/verify failure (default true).",
        },
        cleanupAfterMerge: {
          type: "boolean",
          description: "Remove merged worktrees and their orchestrator branches after a successful merge (default false).",
        },
        verifyTimeoutMs: {
          type: "number",
          description: "Per-verification timeout in milliseconds (default 300000).",
        },
      },
      required: ["repoCwd", "worktreePaths"],
      additionalProperties: false,
    },
  },
  {
    name: "trihelm_monitor",
    description:
      "Open the interactive Trihelm Monitor MCP App panel: live summary of jobs, pools, cooldowns, telemetry by model, routing stats, worktrees, and active profile. Also returns a compact text summary.",
    inputSchema: {
      type: "object",
      properties: {
        repoCwd: { type: "string", description: "Optional absolute path inside a git repository to scope worktree stats." },
        jobLimit: { type: "number", description: "Maximum recent jobs to include (1 to 60, default 40)." },
        refreshPricing: {
          type: "boolean",
          description: "Force re-downloading the models.dev pricing JSON catalog before building the snapshot.",
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: MONITOR_APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Trihelm Monitor" },
          { type: "global", title: "Trihelm Monitor" },
        ],
      },
    },
  },
  {
    name: "trihelm_monitor_snapshot",
    description:
      "Return the raw structured Trihelm Monitor snapshot (jobs, pools, cooldowns, telemetry by model, routing stats, worktrees, profile) for MCP App UI rendering or programmatic polling.",
    inputSchema: {
      type: "object",
      properties: {
        repoCwd: { type: "string", description: "Optional absolute path inside a git repository to scope worktree stats." },
        jobLimit: { type: "number", description: "Maximum recent jobs to include (1 to 60, default 40)." },
        refreshPricing: {
          type: "boolean",
          description: "Force re-downloading the models.dev pricing JSON catalog before building the snapshot.",
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "dag_run",
    description:
      "Run a lightweight multi-stage/multi-track DAG (worker, zero-LLM shell, and fresh read-only review nodes) with persist/resume checkpoints. Worker/review backends support auto/dsh/zcode/codex/cc; auto worker nodes use multi-objective pool scoring with `preference`. Defaults to async=true; poll via job_status or wait-job.mjs. Nodes that hit quota/cooldown pause as `paused_quota` (report before fallback).",
    inputSchema: {
      type: "object",
      properties: DAG_RUN_PROPERTIES,
      required: ["nodes"],
      additionalProperties: false,
    },
  },
  {
    name: "dag_resume",
    description:
      "Resume a paused/failed/cancelled DAG from its checkpoint with local re-planning: patch nodes (backend auto/dsh/zcode/codex/cc), add fix nodes, rewire dependencies, skip confirmed false positives, and retry failed nodes. Completed nodes are never re-run. Defaults to async=true.",
    inputSchema: {
      type: "object",
      properties: DAG_RESUME_PROPERTIES,
      required: ["dagId"],
      additionalProperties: false,
    },
  },
  {
    name: "job_status",
    description:
      "Check live progress or retrieve the final result of a background async job started with codex_run/codex_review/dsh_run/zcode_run/cc_run (async=true). Optionally long-poll up to 120 seconds via waitSeconds (wakes up immediately on completion and forwards MCP progress notifications).",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Job ID returned by an async tool call." },
        waitSeconds: {
          type: "number",
          description: "Optional seconds to wait for completion before returning current progress (0 to 120, default 0).",
        },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
  },
  {
    name: "job_cancel",
    description: "Cancel a running or queued background job cleanly (aborts Codex CLI, sends ACP session/cancel to DSH, sends session/stop to ZCode, or aborts Claude Code).",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Job ID to cancel." },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
  },
  {
    name: "job_list",
    description: "List running and recent background async jobs (summary without full output payloads).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["running", "cancelling", "completed", "failed", "cancelled"],
          description: "Optional status filter.",
        },
        limit: {
          type: "number",
          description: "Maximum number of jobs to return (1 to 50, default 20).",
        },
      },
      additionalProperties: false,
    },
  },
];

function writeMcpMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

// ---------------------------------------------------------------------------
// 5b. MCP Apps live monitor snapshot + monitor resource loading
// ---------------------------------------------------------------------------

const MONITOR_MAX_JOB_LIMIT = 60;
const MONITOR_DEFAULT_JOB_LIMIT = 40;
const MONITOR_SNAPSHOT_MAX_BYTES = 256 * 1024;
const MONITOR_WORKTREE_TTL_MS = 10_000;
const MONITOR_REPO_ROOT_TTL_MS = 10_000;

const MONITOR_DISK_JOB_CACHE = new Map();
let cachedMonitorPoolProbes = null;
let cachedMonitorPoolProbesPromise = null;

function monitorLocalDateKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function monitorRound(value, digits = 1) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseMonitorTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function collectMonitorRawJobs() {
  const merged = new Map();
  if (jobManager.ensureDir()) {
    try {
      const dir = jobManager.jobsDir;
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith("job-") || !f.endsWith(".json")) continue;
        const id = f.slice(0, -5);
        const full = path.join(dir, f);
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        const cached = MONITOR_DISK_JOB_CACHE.get(id);
        let data = null;
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          data = cached.data;
        } else {
          try {
            data = JSON.parse(fs.readFileSync(full, "utf8"));
          } catch {
            continue;
          }
          MONITOR_DISK_JOB_CACHE.set(id, { mtimeMs: st.mtimeMs, size: st.size, data });
        }
        if (data && typeof data === "object" && data.jobId) merged.set(id, data);
      }
    } catch {}
  }
  for (const [id, job] of jobManager.jobs.entries()) {
    merged.set(id, job);
  }
  return Array.from(merged.values());
}

function collectKnownOrchestratedSessionIds(now = Date.now()) {
  const knownIds = new Set();
  try {
    const fromTelemetry = telemetry.getTodayOrchestratedSessionIds(now);
    if (fromTelemetry && typeof fromTelemetry[Symbol.iterator] === "function") {
      for (const id of fromTelemetry) {
        if (typeof id === "string" && id) knownIds.add(id);
      }
    }
  } catch (err) {
    log(`telemetry orchestrated session lookup warning: ${err?.message || err}`);
  }
  let rawJobs = [];
  try {
    rawJobs = collectMonitorRawJobs();
  } catch {}
  for (const j of rawJobs) {
    for (const id of [
      j?.result?.sessionId,
      j?.result?.threadId,
      j?.progress?.sessionId,
      j?.progress?.threadId,
      j?.meta?.sessionId,
      j?.meta?.threadId,
    ]) {
      if (typeof id === "string" && id) knownIds.add(id);
    }
  }
  return knownIds;
}

function compactMonitorUsage(usage) {
  const normalized = normalizeTokenUsage(usage);
  if (!normalized) return null;
  const out = {};
  for (const key of [
    "inputTokens",
    "uncachedInputTokens",
    "cachedInputTokens",
    "cacheCreationInputTokens",
    "outputTokens",
    "thinkingTokens",
  ]) {
    const value = normalized[key];
    if (Number.isFinite(value)) out[key] = value;
  }
  if (Number.isFinite(normalized.costUsd)) out.costUsd = normalized.costUsd;
  if (usage && typeof usage === "object") {
    if (typeof usage.costSource === "string" && usage.costSource) {
      out.costSource = usage.costSource;
    }
    if (typeof usage.pricingMatch === "string" && usage.pricingMatch) {
      out.pricingMatch = usage.pricingMatch;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function monitorBackendForTool(tool) {
  if (typeof tool !== "string") return null;
  if (tool === "acp_run") return "acp";
  if (tool.startsWith("acp:")) return tool;
  if (tool === "cc" || tool.startsWith("cc_")) return "cc";
  if (tool.startsWith("codex_")) return "codex";
  if (tool.startsWith("dsh_")) return "dsh";
  if (tool.startsWith("zcode_")) return "zcode";
  return null;
}

function normalizeCostSource(source) {
  if (source === "models.dev") return "models.dev";
  if (source === "gateway") return "gateway";
  if (source === "cli") return "cli";
  if (source === "custom" || source === "custom-alias" || source === "custom-free") return "custom";
  return source ? String(source) : null;
}

function applyUsagePricing(usage, modelKey, backend, pricingContext) {
  if (!usage || typeof usage !== "object") return usage;
  const profilePricing = pricingContext?.profilePricing || null;
  const cliCost = Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? usage.costUsd : null;
  const hasTokens =
    (Number(usage.inputTokens) || 0) +
      (Number(usage.outputTokens) || 0) +
      (Number(usage.uncachedInputTokens) || 0) +
      (Number(usage.cachedInputTokens) || 0) +
      (Number(usage.cacheCreationInputTokens) || 0) >
    0;
  const resolved = modelKey
    ? resolveModelPricing(modelKey, {
        catalog: pricingContext?.catalog || null,
        secondaryCatalog: pricingContext?.secondaryCatalog || null,
        profilePricing,
        backend,
      })
    : null;
  if (resolved && hasTokens) {
    const cost = calculateUsageCost(usage, resolved.rate);
    if (cost !== null) {
      usage.costUsd = cost;
      usage.costSource = normalizeCostSource(resolved.source);
      usage.pricingMatch = resolved.matchedId || null;
      return usage;
    }
  }
  if (profilePricing?.fallbackToCliCost !== false && cliCost !== null) {
    usage.costUsd = cliCost;
    usage.costSource = "cli";
    usage.pricingMatch = null;
  } else {
    usage.costUsd = null;
    usage.costSource = null;
    usage.pricingMatch = null;
  }
  return usage;
}

function compactMonitorScopeAudit(audit) {
  if (!audit || typeof audit !== "object") return null;
  const out = {
    enforced: audit.enforced === true,
    changedFiles: Array.isArray(audit.changedFiles)
      ? audit.changedFiles.slice(0, 30).map((f) => truncate(String(f), 300))
      : [],
    violations: Array.isArray(audit.violations)
      ? audit.violations
          .slice(0, 10)
          .map((v) => {
            if (!v || typeof v !== "object") return null;
            const item = {};
            if (typeof v.path === "string") item.path = truncate(v.path, 300);
            if (typeof v.reason === "string") item.reason = truncate(v.reason, 160);
            if (typeof v.matchedRule === "string") {
              item.matchedRule = truncate(v.matchedRule, 160);
            }
            return Object.keys(item).length > 0 ? item : null;
          })
          .filter(Boolean)
      : [],
  };
  if (Array.isArray(audit.allowedPaths)) {
    out.allowedPaths = audit.allowedPaths.slice(0, 20).map((p) => truncate(String(p), 200));
  }
  if (Array.isArray(audit.forbiddenPaths)) {
    out.forbiddenPaths = audit.forbiddenPaths.slice(0, 20).map((p) => truncate(String(p), 200));
  }
  if (typeof audit.reason === "string" && audit.reason) out.reason = truncate(audit.reason, 200);
  if (audit.diffStat && typeof audit.diffStat === "object") {
    out.diffStat = {
      totalAdded: Number(audit.diffStat.totalAdded) || 0,
      totalDeleted: Number(audit.diffStat.totalDeleted) || 0,
      files: Array.isArray(audit.diffStat.files)
        ? audit.diffStat.files.slice(0, 20).map((f) => {
            if (!f || typeof f !== "object") return null;
            const item = {};
            if (typeof f.path === "string") item.path = truncate(f.path, 300);
            if (f.added !== undefined) item.added = Number(f.added) || 0;
            if (f.deleted !== undefined) item.deleted = Number(f.deleted) || 0;
            return Object.keys(item).length > 0 ? item : null;
          }).filter(Boolean)
        : [],
    };
  }
  return out;
}

function compactMonitorErrorInfo(info) {
  if (!info || typeof info !== "object") return null;
  const out = {};
  if (typeof info.errorKind === "string" && info.errorKind) {
    out.errorKind = truncateHard(info.errorKind, 80);
  }
  if (typeof info.reason === "string" && info.reason) {
    out.reason = truncateHard(info.reason, 120);
  }
  if (info.cap !== undefined && info.cap !== null) {
    out.cap = typeof info.cap === "string" ? truncateHard(info.cap, 80) : info.cap;
  }
  if (typeof info.hint === "string" && info.hint) {
    out.hint = truncateHard(info.hint, 200);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeMonitorVerdict(value) {
  const pick = (v) => {
    if (typeof v !== "string") return null;
    const up = v.trim().toUpperCase();
    return up === "ACCEPTED" || up === "REJECTED" ? up : null;
  };
  if (typeof value === "string") return pick(value);
  if (value && typeof value === "object") {
    return (
      pick(value.verdict) ||
      pick(value.decision) ||
      pick(value.result) ||
      pick(value.status) ||
      null
    );
  }
  return null;
}

function compactMonitorProgress(progress) {
  if (!progress || typeof progress !== "object") return null;
  const out = {};
  for (const key of [
    "stage",
    "workerId",
    "lastActivity",
    "latestTool",
    "lastLine",
    "reasoningSteps",
    "commandsRun",
    "filesChanged",
    "responseChars",
    "assistantTurns",
    "hookBlocksCount",
    "checkpointId",
    "rolledBack",
    "queuedMs",
    "elapsedMs",
    "turn",
  ]) {
    const value = progress[key];
    if (value === undefined) continue;
    out[key] = typeof value === "string" ? truncate(value, 240) : value;
  }
  if (Array.isArray(progress.hookBlocks)) {
    out.hookBlocks = compactErrorHookBlocks(progress.hookBlocks, 10);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function enforceMonitorSnapshotByteBudget(
  snapshot,
  maxBytes = MONITOR_SNAPSHOT_MAX_BYTES
) {
  let size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  if (size <= maxBytes) return snapshot;
  snapshot.truncated = true;
  const jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
  // 1) Trim responsePreview from oldest terminal jobs first (jobs are newest-first).
  for (let i = jobs.length - 1; i >= 0 && size > maxBytes; i -= 1) {
    const job = jobs[i];
    if (!job || !job.responsePreview) continue;
    if (job.status === "running" || job.status === "cancelling") continue;
    job.responsePreview = "";
    size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  }
  // 2) Drop oldest terminal jobs while preserving active jobs.
  while (size > maxBytes) {
    let dropIdx = -1;
    for (let i = jobs.length - 1; i >= 0; i -= 1) {
      const status = jobs[i]?.status;
      if (status === "running" || status === "cancelling") continue;
      dropIdx = i;
      break;
    }
    if (dropIdx === -1) break;
    jobs.splice(dropIdx, 1);
    snapshot.truncatedJobs = (Number(snapshot.truncatedJobs) || 0) + 1;
    size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  }
  // 3) Last resort trims for very large telemetry/routing/worktree sections.
  if (size > maxBytes && Array.isArray(snapshot.routingStats) && snapshot.routingStats.length > 10) {
    snapshot.routingStats = snapshot.routingStats.slice(0, 10);
    size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  }
  if (size > maxBytes && Array.isArray(snapshot.todayByModel) && snapshot.todayByModel.length > 10) {
    snapshot.todayByModel = snapshot.todayByModel.slice(0, 10);
    size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  }
  if (size > maxBytes && Array.isArray(snapshot.worktrees) && snapshot.worktrees.length > 20) {
    snapshot.worktrees = snapshot.worktrees.slice(0, 20);
    size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  }
  // 4) Strip optional sections entirely if the snapshot is still oversized.
  if (size > maxBytes) {
    for (const key of ["worktrees", "routingStats", "todayByModel", "profile"]) {
      if (size <= maxBytes) break;
      if (Object.prototype.hasOwnProperty.call(snapshot, key)) {
        delete snapshot[key];
        size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
      }
    }
  }
  // 5) Compact any remaining (active) jobs to a minimal shape and re-measure.
  if (size > maxBytes && Array.isArray(snapshot.jobs)) {
    snapshot.jobs = snapshot.jobs.map((job) => {
      if (!job || typeof job !== "object") return job;
      return {
        jobId: job.jobId ?? null,
        tool: job.tool ?? null,
        status: typeof job.status === "string" ? job.status : "unknown",
        elapsedMs: Number.isFinite(Number(job.elapsedMs)) ? Number(job.elapsedMs) : 0,
        taskId:
          typeof job.taskId === "string" ? truncateHard(job.taskId, 64) : job.taskId ?? null,
        model:
          typeof job.model === "string" ? truncateHard(job.model, 64) : job.model ?? null,
      };
    });
    size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  }
  // 6) Final strict measured fallback: drop oldest jobs until the byte budget
  // is guaranteed, recording how many were omitted.
  if (size > maxBytes && Array.isArray(snapshot.jobs)) {
    while (size > maxBytes && snapshot.jobs.length > 0) {
      snapshot.jobs.pop();
      snapshot.truncated = true;
      snapshot.omittedJobsCount = (Number(snapshot.omittedJobsCount) || 0) + 1;
      size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    }
    if (size > maxBytes) {
      snapshot.jobs = [];
      size = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    }
  }
  return snapshot;
}

function normalizeMonitorJob(raw, now = Date.now(), pricingContext = null) {
  const meta = raw.meta && typeof raw.meta === "object" ? raw.meta : {};
  const result = raw.result && typeof raw.result === "object" ? raw.result : null;
  const progress = raw.progress && typeof raw.progress === "object" ? raw.progress : null;
  const startedAtMs = parseMonitorTime(raw.startedAt) ?? now;
  const finishedAtMs = parseMonitorTime(raw.finishedAt);
  const updatedAtMs = parseMonitorTime(raw.updatedAt) ?? finishedAtMs ?? startedAtMs;
  const endMs = finishedAtMs ?? now;
  let activeModel = null;
  if (typeof result?.activeModel === "string") activeModel = result.activeModel;
  else if (result?.activeModel && typeof result.activeModel === "object") {
    activeModel =
      typeof result.activeModel.modelId === "string"
        ? result.activeModel.modelId
        : typeof result.activeModel.model === "string"
          ? result.activeModel.model
          : null;
  }
  const responseText =
    typeof result?.response === "string"
      ? result.response
      : typeof result?.message === "string"
        ? result.message
        : "";
  const errorText =
    typeof raw.error === "string" && raw.error
      ? raw.error
      : typeof result?.error === "string" && result.error
        ? result.error
        : null;
  const hookBlocks = Array.isArray(result?.hookBlocks)
    ? result.hookBlocks
    : Array.isArray(progress?.hookBlocks)
      ? progress.hookBlocks
      : [];
  const boundJobString = (value, max) =>
    typeof value === "string" ? truncateHard(value, max) : value ?? null;
  const usage = compactMonitorUsage(result?.usage);
  if (usage) {
    const isAcpJob = raw.tool === "acp_run" || String(raw.tool || "").startsWith("acp:");
    const confirmedAcpModel =
      isAcpJob && typeof activeModel === "string" && activeModel
        ? activeModel
        : isAcpJob && typeof result?.selectedModel === "string" && result.selectedModel
          ? result.selectedModel
          : null;
    const pricingModelKey =
      confirmedAcpModel || meta.model || result?.model || activeModel || null;
    applyUsagePricing(
      usage,
      pricingModelKey,
      monitorBackendForTool(raw.tool),
      pricingContext || { catalog: null, profilePricing: null }
    );
  }
  return {
    jobId: raw.jobId || null,
    tool: raw.tool || null,
    status: typeof raw.status === "string" ? raw.status : "unknown",
    startedAt: new Date(startedAtMs).toISOString(),
    updatedAt: new Date(updatedAtMs).toISOString(),
    finishedAt: finishedAtMs ? new Date(finishedAtMs).toISOString() : null,
    elapsedMs: Math.max(0, endMs - startedAtMs),
    timeoutMs: Number.isFinite(Number(raw.timeoutMs)) ? Number(raw.timeoutMs) : null,
    taskId: boundJobString(meta.taskId || result?.taskId || null, 160),
    cwd: boundJobString(meta.cwd || result?.cwd || null, 300),
    model: boundJobString(meta.model || result?.model || activeModel || null, 120),
    reasoningEffort: meta.reasoningEffort || result?.reasoningEffort || null,
    verdictMode: Boolean(meta.verdictMode) || result?.verdictMode === true,
    acceptance: boundJobString(meta.acceptance || result?.acceptance || null, 300),
    sessionId: boundJobString(result?.sessionId || progress?.sessionId || null, 128),
    threadId: boundJobString(result?.threadId || progress?.threadId || null, 128),
    workerId: boundJobString(result?.workerId || progress?.workerId || null, 128),
    progress: compactMonitorProgress(progress),
    usage,
    verdict: normalizeMonitorVerdict(result?.parsedVerdict ?? result?.verdict ?? null),
    scopeAudit: compactMonitorScopeAudit(raw.scopeAudit || result?.scopeAudit),
    hookBlocks: compactErrorHookBlocks(hookBlocks, 10),
    checkpointId: result?.checkpointId || progress?.checkpointId || null,
    rolledBack: result?.rolledBack === true || progress?.rolledBack === true,
    outputFile: result?.outputFile || null,
    responsePreview: responseText ? responseText.slice(0, 800) : "",
    error: errorText ? truncateHard(errorText, 400) : null,
    errorInfo: compactMonitorErrorInfo(raw.errorInfo || result?.errorInfo || null),
  };
}

async function getMonitorPoolProbes() {
  if (cachedMonitorPoolProbes) return cachedMonitorPoolProbes;
  if (!cachedMonitorPoolProbesPromise) {
    cachedMonitorPoolProbesPromise = (async () => {
      let ccExists = false;
      try {
        ccExists = ccBinaryExists();
      } catch {}
      let ccProbe = null;
      if (!CC_DISABLED && ccExists) {
        try {
          ccProbe = await ccPool.probeVersion({ timeoutMs: 5000 });
        } catch (err) {
          ccProbe = { ok: false, version: null, error: err?.message || String(err) };
        }
      }
      let codexExists = false;
      let codexVersion = null;
      let codexOk = false;
      try {
        codexExists = fs.existsSync(CODEX_BIN);
      } catch {}
      if (codexExists) {
        try {
          const res = await runProcess(CODEX_BIN, ["--version"], { timeoutMs: 5000 });
          const text =
            String(res.stdout || res.stderr || "")
              .trim()
              .split(/\r?\n/)[0]
              ?.trim() || "";
          if (!res.timedOut && !res.signal && res.code === 0 && text) {
            codexVersion = text;
            codexOk = true;
          }
        } catch {}
      }
      let dshExists = false;
      try {
        dshExists = Boolean(DSH_BIN) && fs.existsSync(DSH_BIN);
      } catch {}
      let zcodeExists = false;
      try {
        zcodeExists = Boolean(ZCODE_BIN) && fs.existsSync(ZCODE_BIN);
      } catch {}
      return {
        cc: {
          enabled: !CC_DISABLED,
          exists: ccExists,
          available: !CC_DISABLED && ccExists && ccProbe?.ok === true,
          version: typeof ccProbe?.version === "string" ? ccProbe.version : null,
        },
        codex: {
          enabled: true,
          exists: codexExists,
          available: codexExists && codexOk,
          version: codexVersion,
        },
        dsh: {
          enabled: !DSH_DISABLED,
          exists: dshExists,
          available: !DSH_DISABLED && dshExists,
          version: null,
        },
        zcode: {
          enabled: !ZCODE_DISABLED,
          exists: zcodeExists,
          available: !ZCODE_DISABLED && zcodeExists,
          version: null,
        },
      };
    })();
    try {
      cachedMonitorPoolProbes = await cachedMonitorPoolProbesPromise;
    } catch {
      cachedMonitorPoolProbesPromise = null;
      return {
        cc: { enabled: !CC_DISABLED, exists: false, available: false, version: null },
        codex: { enabled: true, exists: false, available: false, version: null },
        dsh: { enabled: !DSH_DISABLED, exists: false, available: false, version: null },
        zcode: { enabled: !ZCODE_DISABLED, exists: false, available: false, version: null },
      };
    }
  }
  return cachedMonitorPoolProbes;
}

function safePoolStats(pool) {
  try {
    const stats = pool.getPoolStats();
    return {
      maxConcurrency: Number(stats?.maxConcurrency) || 0,
      busyWorkers: Number(stats?.busyWorkers) || 0,
      queuedWaiters: Number(stats?.queuedWaiters) || 0,
      boundSessions: Number(stats?.boundSessions) || 0,
    };
  } catch {
    return { maxConcurrency: 0, busyWorkers: 0, queuedWaiters: 0, boundSessions: 0 };
  }
}

function gitExecFileAsync(args, { cwd, timeoutMs = 1500, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        "git",
        args,
        { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer },
        (error, stdout, stderr) => {
          if (error) {
            resolve({
              ok: false,
              error,
              stdout: String(stdout || ""),
              stderr: String(stderr || ""),
            });
            return;
          }
          resolve({ ok: true, error: null, stdout: String(stdout || ""), stderr: String(stderr || "") });
        }
      );
    } catch (error) {
      resolve({ ok: false, error, stdout: "", stderr: "" });
    }
  });
}

const monitorRepoRootCache = new Map();

async function resolveMonitorRepoRoot(repoCwd, rawJobs = []) {
  const candidates = [];
  if (typeof repoCwd === "string" && repoCwd.trim()) candidates.push(path.resolve(repoCwd.trim()));
  const seen = new Set(candidates);
  const sortedJobs = rawJobs
    .slice()
    .sort(
      (a, b) =>
        (parseMonitorTime(b?.startedAt) || 0) - (parseMonitorTime(a?.startedAt) || 0)
    );
  for (const job of sortedJobs) {
    const cwd = job?.meta?.cwd || job?.result?.cwd || null;
    if (typeof cwd !== "string" || !cwd.trim()) continue;
    const resolved = path.resolve(cwd);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    candidates.push(resolved);
    if (candidates.length >= 5) break;
  }
  const now = Date.now();
  for (const candidate of candidates) {
    const cached = monitorRepoRootCache.get(candidate);
    if (cached && now - cached.fetchedAt < MONITOR_REPO_ROOT_TTL_MS) {
      if (fs.existsSync(cached.root)) return cached.root;
    }
    try {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) continue;
      const res = await gitExecFileAsync(["-C", candidate, "rev-parse", "--show-toplevel"], {
        timeoutMs: 1200,
        maxBuffer: 1024 * 1024,
      });
      if (!res.ok) continue;
      const top = res.stdout.trim();
      if (!top) continue;
      const root = fs.existsSync(top) ? fs.realpathSync(top) : top;
      monitorRepoRootCache.set(candidate, { root, fetchedAt: Date.now() });
      return root;
    } catch {}
  }
  return null;
}

const monitorWorktreeCache = new Map();

function readMonitorManifestEntries(repoRoot) {
  const worktreesRoot = path.join(path.dirname(repoRoot), ".codex-dsh-worktrees");
  try {
    const manifestPath = path.join(worktreesRoot, ".manifest.json");
    if (fs.existsSync(manifestPath)) {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (parsed?.entries && typeof parsed.entries === "object") return parsed.entries;
    }
  } catch {}
  return {};
}

function buildMonitorManifestWorktreeEntries(repoRoot, probeStatus = "stale") {
  if (!repoRoot) return [];
  const entries = readMonitorManifestEntries(repoRoot);
  const out = [];
  for (const [entryPath, entry] of Object.entries(entries)) {
    try {
      if (!fs.existsSync(entryPath)) continue;
      const realPath = fs.realpathSync(entryPath);
      if (realPath === repoRoot) continue;
      if (!fs.statSync(realPath).isDirectory()) continue;
      const checkpoints = Array.isArray(entry?.checkpoints) ? entry.checkpoints : [];
      const latest = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
      out.push({
        path: realPath,
        branch: entry?.branch || null,
        dirtyFiles: null,
        checkpointsCount: checkpoints.length,
        latestCheckpointId: latest?.checkpointId || null,
        conflictStatus: "unknown",
        probeStatus,
      });
    } catch {}
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

async function collectMonitorWorktrees(repoRoot) {
  if (!repoRoot) return [];
  const entries = readMonitorManifestEntries(repoRoot);
  const listRes = await gitExecFileAsync(["-C", repoRoot, "worktree", "list", "--porcelain"], {
    timeoutMs: 1500,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (!listRes.ok) {
    throw new Error(
      listRes.stderr.trim() || listRes.error?.message || "git worktree list failed"
    );
  }
  const listed = new Map();
  let cur = null;
  for (const line of listRes.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice("worktree ".length).trim(), branch: null, bare: false };
    } else if (cur && line.startsWith("branch ")) {
      const branch = line.slice("branch ".length).trim();
      cur.branch = branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch;
    } else if (cur && line === "bare") {
      cur.bare = true;
    } else if (cur && line === "") {
      if (cur.path && !listed.has(cur.path)) listed.set(cur.path, cur);
      cur = null;
    }
  }
  if (cur?.path && !listed.has(cur.path)) listed.set(cur.path, cur);
  for (const entryPath of Object.keys(entries)) {
    if (!listed.has(entryPath)) {
      listed.set(entryPath, {
        path: entryPath,
        branch: entries[entryPath]?.branch || null,
        bare: false,
      });
    }
  }
  const targets = [];
  for (const info of listed.values()) {
    if (!info.path || info.bare) continue;
    let realPath = path.resolve(info.path);
    try {
      realPath = fs.existsSync(info.path) ? fs.realpathSync(info.path) : realPath;
    } catch {}
    if (realPath === repoRoot) continue;
    try {
      if (!fs.existsSync(realPath) || !fs.statSync(realPath).isDirectory()) continue;
    } catch {
      continue;
    }
    const entry = entries[realPath] || entries[info.path] || null;
    targets.push({ info, realPath, entry });
  }
  const results = await Promise.all(
    targets.map(async ({ info, realPath, entry }) => {
      let dirtyFiles = 0;
      let probeStatus = "ok";
      const st = await gitExecFileAsync(
        ["-C", realPath, "status", "--porcelain=v1", "-uall"],
        { timeoutMs: 1500, maxBuffer: 4 * 1024 * 1024 }
      );
      if (st.ok) {
        const text = st.stdout.trim();
        dirtyFiles = text ? text.split(/\r?\n/).filter(Boolean).length : 0;
      } else {
        probeStatus = "error";
        dirtyFiles = null;
      }
      const checkpoints = Array.isArray(entry?.checkpoints) ? entry.checkpoints : [];
      const latest = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
      return {
        path: realPath,
        branch: info.branch || entry?.branch || null,
        dirtyFiles,
        checkpointsCount: checkpoints.length,
        latestCheckpointId: latest?.checkpointId || null,
        conflictStatus:
          probeStatus === "ok" ? (dirtyFiles > 0 ? "dirty" : "clean") : "unknown",
        probeStatus,
      };
    })
  );
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

/**
 * TTL-cached, non-blocking worktree collector. Never runs synchronous git on a
 * monitor poll: fresh cache entries are returned immediately, stale entries are
 * served while a coalesced async refresh runs in the background, and first-call
 * cache misses await the async refresh (with manifest fallback on error).
 */
async function getMonitorWorktrees(repoRoot) {
  if (!repoRoot) return [];
  const now = Date.now();
  let state = monitorWorktreeCache.get(repoRoot);
  if (!state) {
    state = { entries: [], fetchedAt: 0, probeStatus: "stale", error: null, inFlight: null };
    monitorWorktreeCache.set(repoRoot, state);
  }
  const fresh = state.probeStatus === "ok" && now - state.fetchedAt < MONITOR_WORKTREE_TTL_MS;
  if (fresh) {
    return state.entries.map((e) => ({ ...e, probeStatus: e.probeStatus || "ok" }));
  }
  if (!state.inFlight) {
    const p = collectMonitorWorktrees(repoRoot)
      .then((entries) => {
        const cur = monitorWorktreeCache.get(repoRoot) || state;
        cur.entries = entries;
        cur.fetchedAt = Date.now();
        cur.probeStatus = "ok";
        cur.error = null;
        cur.inFlight = null;
        return cur.entries;
      })
      .catch((err) => {
        const cur = monitorWorktreeCache.get(repoRoot) || state;
        cur.error = err?.message || String(err);
        cur.inFlight = null;
        if (!cur.entries || cur.entries.length === 0) {
          cur.entries = buildMonitorManifestWorktreeEntries(repoRoot, "error");
        }
        cur.probeStatus = "error";
        return cur.entries;
      });
    state.inFlight = p;
  }
  if (state.fetchedAt === 0 && state.probeStatus !== "ok" && state.entries.length === 0) {
    const entries = await state.inFlight;
    const cur = monitorWorktreeCache.get(repoRoot) || state;
    const status = cur.probeStatus === "ok" ? "ok" : "error";
    return entries.map((e) => ({ ...e, probeStatus: e.probeStatus || status }));
  }
  const status = state.probeStatus === "error" ? "error" : "stale";
  const entries =
    state.entries.length > 0
      ? state.entries
      : buildMonitorManifestWorktreeEntries(repoRoot, status);
  return entries.map((e) => ({
    ...e,
    probeStatus: e.probeStatus === "ok" ? status : e.probeStatus,
  }));
}

async function buildMonitorSnapshot({
  repoCwd,
  jobLimit = MONITOR_DEFAULT_JOB_LIMIT,
  refreshPricing = false,
} = {}) {
  const now = Date.now();
  const numericLimit = Number(jobLimit);
  const limit = Math.min(
    Math.max(
      Number.isFinite(numericLimit) ? Math.floor(numericLimit) : MONITOR_DEFAULT_JOB_LIMIT,
      1
    ),
    MONITOR_MAX_JOB_LIMIT
  );
  const probes = await getMonitorPoolProbes();
  const telemetrySummary = telemetry.getSummary(now);
  const runtimeProfile = getRuntimeProfile();
  const effectiveProfile = runtimeProfile.effective;
  const profilePricing = effectiveProfile?.pricing || {};
  const refreshPricingRequested = refreshPricing === true;
  try {
    await pricingManager.ensureFresh(profilePricing, {
      force: refreshPricingRequested,
      wait: refreshPricingRequested,
    });
  } catch {}
  const secondaryCatalog = await getSecondaryPricingCatalog(profilePricing, {
    forceRefresh: refreshPricingRequested,
  });
  const pricingContext = {
    catalog: pricingManager.getCatalog() || null,
    secondaryCatalog,
    profilePricing,
  };
  const pricingStatus = pricingManager.getStatus(profilePricing);
  const pricingSnapshot = {
    source: "models.dev",
    autoSync: pricingStatus.autoSync,
    fetchedAt: pricingStatus.fetchedAt,
    stale: pricingStatus.stale,
    syncing: pricingStatus.syncing,
    modelCount: pricingStatus.modelCount,
    secondaryModelCount: Number(secondaryCatalog?.modelCount) || 0,
    customOverrideCount: pricingStatus.customOverrideCount,
    lastError: pricingStatus.lastError,
    lastSyncOutcome: pricingStatus.lastSyncOutcome,
  };

  const rawJobs = collectMonitorRawJobs();
  const knownOrchestratedSessionIds = collectKnownOrchestratedSessionIds(now);
  let externalScan = { todayByModel: {}, todayCallsBySource: {}, sources: [] };
  try {
    externalScan =
      externalTelemetryScanner.scan({
        now,
        monitorConfig: effectiveProfile.monitor || {},
        knownOrchestratedSessionIds,
      }) || externalScan;
  } catch (err) {
    log(`external telemetry scan warning: ${err?.message || err}`);
  }
  const sortedRawJobs = rawJobs.slice().sort((a, b) => {
    const aStart = parseMonitorTime(a?.startedAt) || 0;
    const bStart = parseMonitorTime(b?.startedAt) || 0;
    if (bStart !== aStart) return bStart - aStart;
    return String(b?.jobId || "").localeCompare(String(a?.jobId || ""));
  });

  let runningJobs = 0;
  let completedJobs = 0;
  let failedJobs = 0;
  let cancelledJobs = 0;
  for (const job of rawJobs) {
    const status = job?.status;
    if (status === "running" || status === "cancelling") runningJobs += 1;
    else if (status === "completed") completedJobs += 1;
    else if (status === "failed") failedJobs += 1;
    else if (status === "cancelled") cancelledJobs += 1;
  }

  const todayKey = monitorLocalDateKey(now);
  // Historical metrics.json buckets written before v1.11.0 stored daily token
  // totals without cacheCreationInputTokens / cliCostUsd. Recover those two
  // fields from today's completed jobs ONLY when the daily bucket has no
  // recorded value for them.
  const legacyCliCostByModelKey = new Map();
  const legacyCacheCreationByModelKey = new Map();
  for (const job of rawJobs) {
    const completedAtMs =
      parseMonitorTime(job?.finishedAt) ??
      parseMonitorTime(job?.updatedAt) ??
      parseMonitorTime(job?.startedAt);
    if (completedAtMs === null || monitorLocalDateKey(completedAtMs) !== todayKey) continue;
    const normalizedUsage = normalizeTokenUsage(job?.result?.usage);
    if (!normalizedUsage) continue;
    const key = resolveModelKey(job.tool, job.meta || {}, job.result || null);
    if (normalizedUsage.costUsd !== null) {
      const previous = legacyCliCostByModelKey.get(key);
      legacyCliCostByModelKey.set(key, (previous || 0) + normalizedUsage.costUsd);
    }
    if (normalizedUsage.cacheCreationInputTokens > 0) {
      legacyCacheCreationByModelKey.set(
        key,
        (legacyCacheCreationByModelKey.get(key) || 0) + normalizedUsage.cacheCreationInputTokens
      );
    }
  }

  const fallbackToCliCost = profilePricing?.fallbackToCliCost !== false;
  const todayByModel = Object.entries(telemetrySummary.todayByModel || {}).map(
    ([key, bucket]) => {
      const calls = Number(bucket?.calls) || 0;
      const succeeded = Number(bucket?.succeeded) || 0;
      const inputTokens = Number(bucket?.inputTokens) || 0;
      const cachedInputTokens = Number(bucket?.cachedInputTokens) || 0;
      const outputTokens = Number(bucket?.outputTokens) || 0;
      const thinkingTokens = Number(bucket?.thinkingTokens) || 0;
      const avgDurationMs = Number.isFinite(bucket?.avgDurationMs)
        ? bucket.avgDurationMs
        : calls > 0
          ? Math.round((Number(bucket?.totalDurationMs) || 0) / calls)
          : 0;
      const bucketCacheCreation = Number(bucket?.cacheCreationInputTokens) || 0;
      const cacheCreationInputTokens =
        bucketCacheCreation > 0
          ? bucketCacheCreation
          : legacyCacheCreationByModelKey.get(key) || 0;
      const bucketCliCost = Number(bucket?.cliCostUsd) || 0;
      const resolved = resolveModelPricing(key, {
        catalog: pricingContext.catalog,
        secondaryCatalog,
        profilePricing,
      });
      let costUsd = null;
      let costSource = null;
      let pricingMatch = null;
      if (resolved) {
        const computed = calculateUsageCost(
          {
            inputTokens,
            cachedInputTokens,
            cacheCreationInputTokens,
            outputTokens,
            thinkingTokens,
          },
          resolved.rate
        );
        if (computed !== null) {
          costUsd = computed;
          costSource = normalizeCostSource(resolved.source);
          pricingMatch = resolved.matchedId || null;
        }
      }
      if (costUsd === null && fallbackToCliCost) {
        let cliCost = null;
        if (bucketCliCost > 0) {
          cliCost = bucketCliCost;
        } else {
          const legacyCliCost = legacyCliCostByModelKey.get(key);
          if (Number.isFinite(legacyCliCost) && legacyCliCost >= 0) cliCost = legacyCliCost;
        }
        if (cliCost !== null) {
          costUsd = cliCost;
          costSource = "cli";
          pricingMatch = null;
        }
      }
      return {
        key,
        origin: "orchestrated",
        source: key.startsWith("acp:")
          ? key.split(":").slice(0, 2).join(":")
          : key.includes(":")
            ? key.split(":")[0]
            : "unknown",
        sourceLabel: null,
        model: bucket?.model || null,
        calls,
        succeeded,
        failed: Number(bucket?.failed) || 0,
        successRatePct: calls > 0 ? monitorRound((succeeded / calls) * 100, 1) : 0,
        avgDurationMs,
        inputTokens,
        cachedInputTokens,
        cacheHitRatePct:
          inputTokens > 0 ? monitorRound((cachedInputTokens / inputTokens) * 100, 1) : 0,
        outputTokens,
        costUsd: costUsd !== null ? monitorRound(costUsd, 6) : null,
        costSource,
        pricingMatch,
        reworkCalls: Number(bucket?.reworkCalls) || 0,
        verdictRejections: Number(bucket?.verdictRejections) || 0,
        quotaErrors: Number(bucket?.quotaErrors) || 0,
        rateLimitErrors: Number(bucket?.rateLimitErrors) || 0,
        lastUsedAt: bucket?.lastUsedAt || null,
      };
    }
  );

  let orchestratedCallsToday = 0;
  for (const row of todayByModel) orchestratedCallsToday += row.calls;

  for (const [extKey, row] of Object.entries(externalScan.todayByModel || {})) {
    if (!row || typeof row !== "object") continue;
    const calls = Number(row.calls) || 0;
    const succeeded = Number(row.succeeded) || 0;
    const failed = Number(row.failed) || 0;
    const inputTokens = Number(row.inputTokens) || 0;
    const cachedInputTokens = Number(row.cachedInputTokens) || 0;
    const cacheCreationInputTokens = Number(row.cacheCreationInputTokens) || 0;
    const outputTokens = Number(row.outputTokens) || 0;
    const thinkingTokens = Number(row.thinkingTokens) || 0;
    let costUsd = null;
    let costSource = null;
    let pricingMatch = null;
    const resolved = resolveModelPricing(row.model, {
      catalog: pricingContext.catalog,
      secondaryCatalog,
      profilePricing,
      backend: row.source,
    });
    if (resolved) {
      const computed = calculateUsageCost(
        {
          inputTokens,
          cachedInputTokens,
          cacheCreationInputTokens,
          outputTokens,
          thinkingTokens,
        },
        resolved.rate
      );
      if (computed !== null) {
        costUsd = computed;
        costSource = normalizeCostSource(resolved.source);
        pricingMatch = resolved.matchedId || null;
      }
    }
    if (costUsd === null && fallbackToCliCost) {
      const cliCost = row.cliCostUsd;
      const hasValidCliCost =
        typeof cliCost === "number" &&
        Number.isFinite(cliCost) &&
        (cliCost > 0 || (row.hasCliCost === true && cliCost === 0));
      if (hasValidCliCost) {
        costUsd = cliCost;
        costSource = "cli";
      }
    }
    todayByModel.push({
      key: extKey || row.key || `local:${row.source}:${row.model}`,
      model: row.model || null,
      origin: "external",
      source: row.source,
      sourceLabel: row.sourceLabel || row.source,
      calls,
      succeeded,
      failed,
      successRatePct: calls > 0 ? monitorRound((succeeded / calls) * 100, 1) : 0,
      avgDurationMs: Number(row.avgDurationMs) || 0,
      inputTokens,
      cachedInputTokens,
      cacheHitRatePct:
        inputTokens > 0 ? monitorRound((cachedInputTokens / inputTokens) * 100, 1) : 0,
      outputTokens,
      costUsd: costUsd !== null ? monitorRound(costUsd, 6) : null,
      costSource,
      pricingMatch,
      reworkCalls: 0,
      verdictRejections: 0,
      quotaErrors: 0,
      rateLimitErrors: 0,
      lastUsedAt: row.lastUsedAt || null,
    });
  }

  todayByModel.sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key));

  let externalCallsToday = 0;
  let totalInputTokensToday = 0;
  let totalCachedTokensToday = 0;
  let totalOutputTokensToday = 0;
  let totalCostUsdToday = 0;
  for (const bucket of todayByModel) {
    if (bucket.origin === "external") externalCallsToday += bucket.calls;
    totalInputTokensToday += bucket.inputTokens;
    totalCachedTokensToday += bucket.cachedInputTokens;
    totalOutputTokensToday += bucket.outputTokens;
    if (typeof bucket.costUsd === "number" && Number.isFinite(bucket.costUsd)) {
      totalCostUsdToday += bucket.costUsd;
    }
  }

  const cooldowns = [];
  for (const [key, rawEntry] of Object.entries(telemetrySummary.activeCooldowns || {})) {
    const evaluated = evaluateCooldownEntry(rawEntry, now);
    if (!evaluated.active) continue;
    const entry = evaluated.entry || rawEntry || {};
    const expiresMs =
      parseMonitorTime(entry.expiresAt) ?? now + Math.max(0, evaluated.remainingMs);
    const backend =
      typeof entry.backend === "string" && entry.backend
        ? entry.backend
        : String(key).split(":")[0];
    cooldowns.push({
      key,
      backend,
      errorKind: typeof entry.errorKind === "string" ? entry.errorKind : "unknown",
      blocksDispatch: evaluated.blocksDispatch === true,
      remainingMs: Math.max(0, Math.round(evaluated.remainingMs)),
      expiresAt: new Date(expiresMs).toISOString(),
      message: typeof entry.message === "string" ? entry.message : "",
    });
  }
  cooldowns.sort((a, b) => a.key.localeCompare(b.key));

  const familyMap = getPoolFamilyMap(effectiveProfile);
  const todayCallsByPool = telemetrySummary.todayCallsByPool || {};
  const codexBusy = rawJobs.filter(
    (j) =>
      typeof j?.tool === "string" &&
      j.tool.startsWith("codex_") &&
      (j.status === "running" || j.status === "cancelling")
  ).length;
  const dshStats = safePoolStats(dshPool);
  const zcodeStats = safePoolStats(zcodePool);
  const ccStats = safePoolStats(ccPool);
  const pools = [
    {
      id: "cc",
      kind: "builtin",
      label: "Claude Code",
      enabled: probes.cc.enabled,
      available: probes.cc.available,
      family: familyMap.cc || "unknown",
      version: probes.cc.version,
      maxConcurrency: ccStats.maxConcurrency,
      busyWorkers: ccStats.busyWorkers,
      queuedWaiters: ccStats.queuedWaiters,
      boundSessions: ccStats.boundSessions,
      todayCalls: Number(todayCallsByPool.cc) || 0,
    },
    {
      id: "codex",
      kind: "builtin",
      label: "Codex",
      enabled: probes.codex.enabled,
      available: probes.codex.available,
      family: familyMap.codex || "openai",
      version: probes.codex.version,
      maxConcurrency: 1,
      busyWorkers: codexBusy,
      queuedWaiters: 0,
      boundSessions: 0,
      todayCalls: Number(todayCallsByPool.codex) || 0,
    },
    {
      id: "dsh",
      kind: "builtin",
      label: "DeepSeek Harness",
      enabled: probes.dsh.enabled,
      available: probes.dsh.available,
      family: familyMap.dsh || "deepseek",
      version: probes.dsh.version,
      maxConcurrency: dshStats.maxConcurrency,
      busyWorkers: dshStats.busyWorkers,
      queuedWaiters: dshStats.queuedWaiters,
      boundSessions: dshStats.boundSessions,
      todayCalls: Number(todayCallsByPool.dsh) || 0,
    },
    {
      id: "zcode",
      kind: "builtin",
      label: "ZCode",
      enabled: probes.zcode.enabled,
      available: probes.zcode.available,
      family: familyMap.zcode || "glm",
      version: probes.zcode.version,
      maxConcurrency: zcodeStats.maxConcurrency,
      busyWorkers: zcodeStats.busyWorkers,
      queuedWaiters: zcodeStats.queuedWaiters,
      boundSessions: zcodeStats.boundSessions,
      todayCalls: Number(todayCallsByPool.zcode) || 0,
    },
  ];
  const acpAgentsList = acpPoolRegistry.listAgents();
  for (const a of acpAgentsList) {
    pools.push({
      id: "acp:" + a.id,
      kind: "acp",
      label: a.label,
      enabled: a.enabled,
      available: a.available,
      family: a.family || "unknown",
      version: null,
      maxConcurrency:
        a.maxConcurrency ??
        a.stats?.maxConcurrency ??
        effectiveProfile.acpAgents?.[a.id]?.maxConcurrency ??
        3,
      busyWorkers: a.stats?.busyWorkers ?? 0,
      queuedWaiters: a.stats?.queuedWaiters ?? 0,
      boundSessions: a.stats?.boundSessions ?? 0,
      todayCalls:
        (Number(todayCallsByPool["acp:" + a.id]) || 0) +
        (Number(externalScan.todayCallsBySource?.[a.id]) || 0),
    });
  }

  const routingStats = [];
  for (const [taskType, poolMap] of Object.entries(telemetrySummary.routingStats || {})) {
    for (const [pool, entry] of Object.entries(poolMap || {})) {
      const samples = Number(entry?.samples) || 0;
      const cleanRuns = Number(entry?.cleanRuns) || 0;
      routingStats.push({
        taskType,
        pool,
        samples,
        cleanRuns,
        cleanRatePct: samples > 0 ? monitorRound((cleanRuns / samples) * 100, 1) : 0,
        scopeViolations: Number(entry?.scopeViolations) || 0,
        confirmedReworks: Number(entry?.confirmedReworks) || 0,
        avgDurationMs: Math.round(Number(entry?.avgDurationMs) || 0),
      });
    }
  }
  routingStats.sort(
    (a, b) => a.taskType.localeCompare(b.taskType) || a.pool.localeCompare(b.pool)
  );

  const repoRoot = await resolveMonitorRepoRoot(repoCwd, sortedRawJobs);
  const worktrees = await getMonitorWorktrees(repoRoot);
  const worktreesProbeStatus =
    !repoRoot && typeof repoCwd === "string" && repoCwd.trim()
      ? "error"
      : worktrees.some((w) => w.probeStatus === "error")
        ? "error"
        : worktrees.some((w) => w.probeStatus === "stale")
          ? "stale"
          : "ok";

  const availableBackends = ["cc", "dsh", "zcode", "codex"].filter(
    (backend) => probes[backend]?.available === true
  );
  const activeCodingPools = availableBackends.filter(
    (backend) => backend === "cc" || backend === "dsh" || backend === "zcode"
  );
  const codexProfile = effectiveProfile.codex || {};

  const jobs = sortedRawJobs
    .slice(0, limit)
    .map((job) => normalizeMonitorJob(job, now, pricingContext));

  const snapshot = {
    generatedAt: new Date(now).toISOString(),
    version: SERVER_VERSION,
    summary: {
      runningJobs,
      completedJobs,
      failedJobs,
      cancelledJobs,
      totalJobs: rawJobs.length,
      totalCallsToday: orchestratedCallsToday + externalCallsToday,
      orchestratedCallsToday,
      externalCallsToday,
      reworkCallsToday: Number(telemetrySummary.reworkCallsToday) || 0,
      verdictRejectionsToday: Number(telemetrySummary.verdictRejectionsToday) || 0,
      totalCostUsdToday: monitorRound(totalCostUsdToday, 6),
      totalInputTokensToday,
      totalCachedTokensToday,
      totalOutputTokensToday,
      cacheHitRatePct:
        totalInputTokensToday > 0
          ? monitorRound((totalCachedTokensToday / totalInputTokensToday) * 100, 1)
          : 0,
      activeCooldownCount: cooldowns.length,
    },
    pools,
    cooldowns,
    jobs,
    todayByModel,
    routingStats,
    worktrees,
    worktreesProbeStatus,
    pricing: pricingSnapshot,
    externalTelemetry: {
      scanLocalSessions: effectiveProfile.monitor?.scanLocalSessions !== false,
      sources: externalScan.sources || [],
      totalCallsToday: externalCallsToday,
    },
    profile: {
      primaryCodingPool: effectiveProfile.primaryCodingPool ?? null,
      availableBackends,
      activeCodingPools,
      acpAgents: acpAgentsList.map((a) => ({
        id: a.id,
        label: a.label,
        enabled: a.enabled,
        available: a.available,
        model: a.model || null,
        family: a.family || "unknown",
        source: a.source || effectiveProfile.acpAgents?.[a.id]?.source || "auto",
      })),
      codexDailyModel: codexProfile.resolvedDailyModel ?? codexProfile.dailyModel ?? null,
      codexDailyEffort: codexProfile.dailyEffort ?? null,
      codexHeavyModel: codexProfile.resolvedHeavyModel ?? codexProfile.heavyModel ?? null,
      codexHeavyEffort: codexProfile.heavyEffort ?? null,
      codexImageModel: codexProfile.resolvedImageModel ?? codexProfile.imageModel ?? null,
      uiModel: effectiveProfile.controller?.uiModel ?? null,
      profilePath: runtimeProfile.profilePath || PROFILE_FILE,
    },
  };
  return enforceMonitorSnapshotByteBudget(snapshot);
}

function loadMonitorHtml() {
  const override = process.env.TRIHELM_MONITOR_HTML;
  if (typeof override === "string" && override.trim()) {
    const trimmed = override.trim();
    if (trimmed.startsWith("<")) return override;
    try {
      if (fs.existsSync(trimmed)) return fs.readFileSync(trimmed, "utf8");
    } catch {}
    return MONITOR_FALLBACK_HTML;
  }
  const bundled = path.join(__dirname, "ui", "monitor.html");
  try {
    if (fs.existsSync(bundled)) return fs.readFileSync(bundled, "utf8");
  } catch {}
  return MONITOR_FALLBACK_HTML;
}

function formatMonitorSummaryText(snapshot) {
  const s = snapshot.summary;
  const lines = [
    `Trihelm Monitor v${snapshot.version} — ${snapshot.generatedAt}`,
    `Jobs: ${s.runningJobs} running, ${s.completedJobs} completed, ${s.failedJobs} failed, ${s.cancelledJobs} cancelled (${s.totalJobs} total)`,
    `Today: ${s.totalCallsToday} calls, ${s.reworkCallsToday} rework, ${s.verdictRejectionsToday} verdict rejections, $${s.totalCostUsdToday}`,
    `Tokens: in=${s.totalInputTokensToday} cached=${s.totalCachedTokensToday} out=${s.totalOutputTokensToday} cacheHit=${s.cacheHitRatePct}%`,
    `Cooldowns: ${s.activeCooldownCount}`,
    `Pools: ${snapshot.pools
      .map(
        (p) =>
          `${p.id}=${p.available ? "ready" : "off"}(${p.busyWorkers}/${p.maxConcurrency})`
      )
      .join(", ")}`,
  ];
  if (snapshot.jobs.length > 0) {
    lines.push(
      `Recent jobs: ${snapshot.jobs
        .slice(0, 5)
        .map((j) => `${j.jobId}[${j.status}]`)
        .join(", ")}`
    );
  }
  if (snapshot.worktrees.length > 0) {
    lines.push(`Worktrees: ${snapshot.worktrees.length}`);
  }
  return lines.join("\n");
}

function sendResult(id, result) {
  writeMcpMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  writeMcpMessage({ jsonrpc: "2.0", id, error });
}

function formatProgressMessage(toolName, snapshot) {
  if (!snapshot || typeof snapshot !== "object") return `[${toolName}] working`;
  const parts = [`[${toolName}]`, snapshot.stage || "running"];
  if (snapshot.workerId) parts.push(`(${snapshot.workerId})`);
  if (snapshot.lastActivity) parts.push(snapshot.lastActivity);
  else if (snapshot.latestTool) parts.push(`tool: ${snapshot.latestTool}`);
  else if (snapshot.lastLine) parts.push(snapshot.lastLine);
  if (typeof snapshot.reasoningSteps === "number" && snapshot.reasoningSteps > 0) {
    parts.push(`reasoning=${snapshot.reasoningSteps}`);
  }
  if (typeof snapshot.commandsRun === "number" && snapshot.commandsRun > 0) {
    parts.push(`cmds=${snapshot.commandsRun}`);
  }
  if (typeof snapshot.filesChanged === "number" && snapshot.filesChanged > 0) {
    parts.push(`files=${snapshot.filesChanged}`);
  }
  if (typeof snapshot.responseChars === "number" && snapshot.responseChars > 0) {
    parts.push(`chars=${snapshot.responseChars}`);
  }
  return parts.join(" | ").slice(0, 240);
}

function createMcpProgressForwarder(toolName, progressToken) {
  if (progressToken === undefined || progressToken === null) return null;
  let seq = 0;
  let lastSentAt = 0;
  let lastStage = null;

  return (snapshot) => {
    const now = Date.now();
    const stage = snapshot?.stage || null;
    const stageChanged = stage !== lastStage;
    if (!stageChanged && now - lastSentAt < 1000) return;
    lastSentAt = now;
    lastStage = stage;
    seq += 1;
    try {
      writeMcpMessage({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken,
          progress: seq,
          message: formatProgressMessage(toolName, snapshot),
        },
      });
    } catch {}
  };
}

async function handleMcpRequest(msg) {
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: "codex-dsh-orchestrator",
          version: SERVER_VERSION,
        },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "resources/list") {
      sendResult(id, {
        resources: [
          {
            uri: MONITOR_APP_URI,
            name: "Trihelm Monitor",
            description:
              "Interactive live monitor panel for Trihelm jobs, pools, telemetry, cooldowns, and worktrees.",
            mimeType: MONITOR_APP_MIME,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (method === "resources/read") {
      const uri = params?.uri;
      if (uri !== MONITOR_APP_URI) {
        sendError(id, -32602, `Resource not found: ${uri}`);
        return;
      }
      sendResult(id, {
        contents: [
          {
            uri: MONITOR_APP_URI,
            mimeType: MONITOR_APP_MIME,
            text: loadMonitorHtml(),
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const name = params?.name;
      const toolArgs = params?.arguments || {};
      const progressToken = params?._meta?.progressToken;
      const onProgress = createMcpProgressForwarder(name || "tool", progressToken);
      let payload;

      if (name === "orchestrator_status") {
        payload = await checkStatus(toolArgs);
      } else if (name === "codex_run") {
        const resolvedCodexArgs = resolveCodexArgsWithTelemetry(toolArgs);
        payload = await dispatchBackendTool({
          toolName: name,
          toolArgs: resolvedCodexArgs.effectiveArgs,
          telemetryArgs: resolvedCodexArgs.telemetryArgs,
          validate: validateCodexArgs,
          runner: runCodex,
          onProgress,
          includeUsage: true,
        });
      } else if (name === "codex_review") {
        const resolvedCodexArgs = resolveCodexArgsWithTelemetry(toolArgs);
        payload = await dispatchBackendTool({
          toolName: name,
          toolArgs: resolvedCodexArgs.effectiveArgs,
          telemetryArgs: resolvedCodexArgs.telemetryArgs,
          validate: validateCodexReviewArgs,
          runner: runCodexReview,
          onProgress,
        });
      } else if (name === "dsh_run") {
        payload = await dispatchBackendTool({
          toolName: name,
          toolArgs,
          validate: validateDshArgs,
          runner: runDsh,
          onProgress,
        });
      } else if (name === "zcode_run") {
        payload = await dispatchBackendTool({
          toolName: name,
          toolArgs,
          validate: validateZcodeArgs,
          runner: runZcode,
          onProgress,
          includeUsage: true,
        });
      } else if (name === "cc_run") {
        payload = await dispatchBackendTool({
          toolName: name,
          toolArgs,
          validate: validateCcArgs,
          runner: runCcTurn,
          onProgress,
          includeUsage: true,
        });
      } else if (name === "dsh_close") {
        if (DSH_DISABLED) {
          payload = { closed: false, disabled: true, sessionId: toolArgs.sessionId };
        } else {
          payload = await dshPool.closeSession(toolArgs.sessionId);
        }
      } else if (name === "acp_run") {
        payload = await handleAcpRun(toolArgs, onProgress);
      } else if (name === "acp_close") {
        payload = await handleAcpClose(toolArgs);
      } else if (name === "zcode_close") {
        if (ZCODE_DISABLED) {
          payload = { closed: false, disabled: true, sessionId: toolArgs.sessionId };
        } else {
          payload = await zcodePool.closeSession(toolArgs.sessionId);
        }
      } else if (name === "cc_close") {
        if (CC_DISABLED) {
          payload = { closed: false, disabled: true, sessionId: toolArgs.sessionId };
        } else {
          payload = await ccPool.closeSession(toolArgs.sessionId);
        }
      } else if (name === "worktree_create") {
        payload = worktreeCreate({ ...toolArgs, copyEnv: toolArgs?.copyEnv === true });
      } else if (name === "worktree_list") {
        payload = worktreeList(toolArgs);
      } else if (name === "worktree_cleanup") {
        payload = worktreeCleanup(toolArgs);
      } else if (name === "worktree_checkpoint") {
        payload = worktreeCheckpoint(toolArgs);
      } else if (name === "worktree_rollback") {
        payload = worktreeRollback(toolArgs);
      } else if (name === "worktree_merge") {
        payload = worktreeMerge(toolArgs);
      } else if (name === "trihelm_monitor") {
        const snapshot = await buildMonitorSnapshot(toolArgs);
        payload = {
          __mcpRawResult: true,
          content: [{ type: "text", text: formatMonitorSummaryText(snapshot) }],
          structuredContent: snapshot,
        };
      } else if (name === "trihelm_monitor_snapshot") {
        const snapshot = await buildMonitorSnapshot(toolArgs);
        payload = {
          __mcpRawResult: true,
          content: [
            {
              type: "text",
              text: `Trihelm monitor snapshot (${snapshot.jobs.length} jobs, ${snapshot.summary.runningJobs} running)`,
            },
          ],
          structuredContent: snapshot,
        };
      } else if (name === "dag_run") {
        payload = await handleDagRun(toolArgs, onProgress);
      } else if (name === "dag_resume") {
        payload = await handleDagResume(toolArgs, onProgress);
      } else if (name === "job_status") {
        payload = await jobManager.getStatus(toolArgs.jobId, toolArgs.waitSeconds, { onProgress });
      } else if (name === "job_cancel") {
        payload = jobManager.cancel(toolArgs.jobId);
      } else if (name === "job_list") {
        payload = jobManager.list(toolArgs);
      } else {
        sendError(id, -32601, `Unknown tool: ${name}`);
        return;
      }

      if (payload && typeof payload === "object" && payload.__mcpRawResult === true) {
        const rawResult = {
          content: Array.isArray(payload.content) ? payload.content : [],
        };
        if (payload.structuredContent !== undefined) {
          rawResult.structuredContent = payload.structuredContent;
        }
        if (payload.isError === true) rawResult.isError = true;
        sendResult(id, rawResult);
        return;
      }

      sendResult(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === "tools/call") {
      const errInfo = classifyBackendError(err, params?.name || "");
      attachErrorExecutionFields(errInfo, err);
      let text = formatMcpErrorText(errInfo);
      text += formatExecutionErrorExtras(errInfo);
      if (errInfo.scopeAudit) {
        text += `\n\nscopeAudit: ${JSON.stringify(errInfo.scopeAudit, null, 2)}`;
      }
      sendResult(id, {
        content: [
          {
            type: "text",
            text,
          },
        ],
        isError: true,
      });
    } else {
      sendError(id, -32603, err?.message || String(err));
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    log(`Invalid JSON on stdin: ${err.message}`);
    return;
  }
  void handleMcpRequest(msg);
});

let cleanupPromise = null;
function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    try {
      jobManager.cancelAll();
    } catch {}
    try {
      dshPool.dispose();
    } catch {}
    try {
      zcodePool.dispose();
    } catch {}
    try {
      acpPoolRegistry.disposeAll();
    } catch {}
    try {
      await Promise.resolve(ccPool.dispose());
    } catch {}
    process.exit(0);
  })();
  return cleanupPromise;
}

rl.on("close", cleanup);
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
