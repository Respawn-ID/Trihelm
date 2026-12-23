/**
 * Trihelm v1.12.0 — Zero-config automatic local CLI session telemetry scanner.
 *
 * Pure Node.js, zero external dependencies. Scans local session JSONL logs of
 * common coding CLIs, ingests drop-in telemetry events, and supports declarative
 * user-defined external scanners with bounded file counts/sizes, mtime/size
 * parse caching, same-day filtering, and orchestrated-session deduplication.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { normalizeTokenUsage } from "./pricing.mjs";

const DEFAULT_MAX_FILES_PER_SOURCE = 150;
const DEFAULT_MAX_FILE_SIZE_BYTES = 16 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export function localDateKey(ts = Date.now()) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function safeGetPath(obj, dotPath) {
  if (typeof dotPath !== "string" || !dotPath.trim()) return undefined;
  let current = obj;
  for (const rawSegment of dotPath.split(".")) {
    const segment = rawSegment.trim();
    if (!segment || FORBIDDEN_PATH_SEGMENTS.has(segment)) return undefined;
    if (current === null || typeof current !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function nonNeg(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return null;
    // Heuristic: values < 1e11 are seconds rather than milliseconds.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && /^\d+(\.\d+)?$/.test(value.trim())) {
      return numeric < 1e11 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toNonNegOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function buildRecord({
  ts,
  model,
  norm,
  durationMs = 0,
  ok = true,
  cliCostUsd = null,
  sessionId = null,
}) {
  if (!model || typeof model !== "string") model = "unknown";
  model = model.trim() || "unknown";
  return {
    ts,
    model,
    inputTokens: norm?.inputTokens ?? 0,
    cachedInputTokens: norm?.cachedInputTokens ?? 0,
    cacheCreationInputTokens: norm?.cacheCreationInputTokens ?? 0,
    outputTokens: norm?.outputTokens ?? 0,
    thinkingTokens: norm?.thinkingTokens ?? 0,
    durationMs: nonNeg(durationMs),
    ok: ok !== false,
    cliCostUsd: toNonNegOrNull(cliCostUsd),
    sessionId: sessionId ? String(sessionId) : null,
  };
}

function totalTokensFromNorm(norm) {
  return nonNeg(norm?.inputTokens) + nonNeg(norm?.outputTokens);
}

/**
 * Parse Claude Code session JSONL text. Deduplicates streaming partial chunks
 * sharing the same `message.id` by keeping the chunk with the largest output /
 * total token count.
 */
export function parseClaudeSessionJsonl(text, { sessionIdFallback = null } = {}) {
  if (typeof text !== "string" || !text) return [];
  const byMessageId = new Map();
  const anonymous = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.type && entry.type !== "assistant" && entry.message?.role !== "assistant") continue;
    const message = entry.message;
    if (!message || typeof message !== "object" || message.role !== "assistant") continue;
    const usage = message.usage;
    if (!usage || typeof usage !== "object") continue;
    const ts = parseTimestampMs(entry.timestamp) ?? parseTimestampMs(entry.time);
    if (ts === null) continue;
    const rawInput = nonNeg(usage.input_tokens ?? usage.inputTokens);
    const cacheRead = nonNeg(usage.cache_read_input_tokens ?? usage.cached_input_tokens);
    const cacheWrite = nonNeg(usage.cache_creation_input_tokens ?? usage.cache_creation_tokens);
    const norm = normalizeTokenUsage({
      uncachedInputTokens: rawInput,
      inputTokens: rawInput + cacheRead + cacheWrite,
      cachedInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      outputTokens: nonNeg(usage.output_tokens ?? usage.outputTokens),
      thinkingTokens: nonNeg(usage.thinking_tokens ?? usage.reasoning_tokens),
    });
    const durationMs = nonNeg(
      entry.durationMs ?? entry.duration_ms ?? entry.requestDurationMs ?? usage.duration_ms
    );
    const record = buildRecord({
      ts,
      model: typeof message.model === "string" ? message.model : "unknown",
      norm,
      durationMs,
      ok: !entry.isApiErrorMessage && !entry.error,
      cliCostUsd: entry.costUSD ?? entry.costUsd ?? entry.total_cost_usd ?? null,
      sessionId: entry.sessionId || entry.session_id || sessionIdFallback,
    });
    const messageId = typeof message.id === "string" && message.id ? message.id : null;
    if (messageId) {
      const existing = byMessageId.get(messageId);
      if (
        !existing ||
        record.outputTokens > existing.outputTokens ||
        (record.outputTokens === existing.outputTokens &&
          totalTokensFromNorm(norm) > totalTokensFromNorm(existing))
      ) {
        byMessageId.set(messageId, record);
      }
    } else {
      anonymous.push(record);
    }
  }
  return [...byMessageId.values(), ...anonymous];
}

/**
 * Parse Kimi Code `wire.jsonl` lines (`context.append_loop_event` / `step.end`).
 */
export function parseKimiWireJsonl(text, { sessionIdFallback = null } = {}) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || entry.type !== "context.append_loop_event") continue;
    const event = entry.event;
    if (!event || event.type !== "step.end" || !event.usage || typeof event.usage !== "object") {
      continue;
    }
    const ts = parseTimestampMs(entry.time ?? entry.ts ?? event.time);
    if (ts === null) continue;
    const u = event.usage;
    const uncached = nonNeg(u.inputOther ?? u.inputUncached ?? u.input);
    const cacheRead = nonNeg(u.inputCacheRead ?? u.cachedInput);
    const cacheWrite = nonNeg(u.inputCacheCreation ?? u.cacheCreation);
    const norm = normalizeTokenUsage({
      uncachedInputTokens: uncached,
      inputTokens: uncached + cacheRead + cacheWrite,
      cachedInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      outputTokens: nonNeg(u.output),
      thinkingTokens: nonNeg(u.reasoning ?? u.thinking ?? u.outputReasoning),
    });
    const durationMs =
      nonNeg(event.llmFirstTokenLatencyMs) + nonNeg(event.llmStreamDurationMs);
    out.push(
      buildRecord({
        ts,
        model: event.model || entry.model || "unknown",
        norm,
        durationMs,
        ok: event.ok !== false && !event.error,
        cliCostUsd: event.costUsd ?? u.costUsd ?? null,
        sessionId: entry.sessionId || sessionIdFallback,
      })
    );
  }
  return out;
}

/**
 * Parse DeepSeek Harness session JSONL lines (`assistant/message` usage).
 */
export function parseDshSessionJsonl(text, { sessionIdFallback = null } = {}) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  let latestModel = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const data = entry.data && typeof entry.data === "object" ? entry.data : {};
    const candidateModel =
      data.model ||
      data.message?.model ||
      data.modelId ||
      (entry.type === "model/selection" ? entry.model : null);
    if (typeof candidateModel === "string" && candidateModel.trim()) {
      latestModel = candidateModel.trim();
    }
    if (entry.type !== "assistant/message" && !(data.message?.role === "assistant" && (data.usage || data.message?.usage))) {
      continue;
    }
    const usage = data.usage || data.message?.usage;
    if (!usage || typeof usage !== "object") continue;
    const ts = parseTimestampMs(entry.time ?? entry.timestamp);
    if (ts === null) continue;
    let norm;
    if (
      usage.inputTokens === undefined &&
      usage.input_tokens === undefined &&
      (usage.input !== undefined || usage.cacheRead !== undefined)
    ) {
      const uncached = nonNeg(usage.input);
      const cacheRead = nonNeg(usage.cacheRead ?? usage.cachedInput);
      const cacheWrite = nonNeg(usage.cacheWrite ?? usage.cacheCreation);
      norm = normalizeTokenUsage({
        uncachedInputTokens: uncached,
        inputTokens: uncached + cacheRead + cacheWrite,
        cachedInputTokens: cacheRead,
        cacheCreationInputTokens: cacheWrite,
        outputTokens: nonNeg(usage.output ?? usage.outputTokens),
        thinkingTokens: nonNeg(usage.reasoning ?? usage.reasoningTokens),
      });
    } else {
      norm = normalizeTokenUsage(usage);
    }
    out.push(
      buildRecord({
        ts,
        model:
          data.model ||
          data.message?.model ||
          latestModel ||
          entry.model ||
          "unknown",
        norm,
        durationMs: nonNeg(data.durationMs ?? data.duration_ms ?? entry.durationMs),
        ok: data.ok !== false && !data.error && !entry.error,
        cliCostUsd: data.costUsd ?? usage.costUsd ?? null,
        sessionId:
          entry.sessionId || entry.session_id || data.sessionId || sessionIdFallback,
      })
    );
  }
  return out;
}

function extractCodexTotals(info) {
  if (!info || typeof info !== "object") return null;
  const input = nonNeg(info.input_tokens ?? info.inputTokens);
  const cached = Math.min(input, nonNeg(info.cached_input_tokens ?? info.cachedInputTokens));
  const output = nonNeg(info.output_tokens ?? info.outputTokens);
  const thinking = nonNeg(info.reasoning_output_tokens ?? info.reasoning_tokens);
  return { input, cached, output, thinking };
}

/**
 * Parse Codex session JSONL lines without double-counting cumulative
 * `total_token_usage` snapshots (prefers `last_token_usage` or delta between
 * consecutive cumulative snapshots).
 */
export function parseCodexSessionJsonl(text, { sessionIdFallback = null } = {}) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  let currentModel = null;
  let sessionId = sessionIdFallback;
  let prevTotals = null;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const payload = entry.payload && typeof entry.payload === "object" ? entry.payload : entry;
    const entryType = entry.type || payload.type;

    if (entryType === "session_meta") {
      sessionId = payload.id || payload.session_id || payload.sessionId || sessionId;
      if (typeof payload.model === "string" && payload.model) currentModel = payload.model;
      continue;
    }
    if (entryType === "turn_context") {
      if (typeof payload.model === "string" && payload.model) currentModel = payload.model;
      if (payload.session_id || payload.id) {
        sessionId = payload.session_id || sessionId;
      }
      continue;
    }
    if (typeof payload.model === "string" && payload.model) currentModel = payload.model;
    if (entry.session_id && !sessionId) sessionId = entry.session_id;

    const isTokenEvent =
      entryType === "token_count" ||
      payload.type === "token_count" ||
      entry.type === "token_count" ||
      Boolean(payload.info?.total_token_usage || payload.info?.last_token_usage);
    const usageObj = payload.usage || (entryType === "token_count" ? payload.usage : null);

    if (isTokenEvent || (entryType === "usage" && usageObj)) {
      const ts = parseTimestampMs(entry.timestamp ?? entry.time ?? payload.timestamp);
      if (ts === null) continue;
      const info = payload.info && typeof payload.info === "object" ? payload.info : payload;
      const hasTotal = Boolean(info.total_token_usage);
      const total = hasTotal ? extractCodexTotals(info.total_token_usage) : extractCodexTotals(usageObj?.total_token_usage);
      const last = extractCodexTotals(info.last_token_usage);
      const hasLastUsage = Boolean(last && (last.input > 0 || last.output > 0 || last.cached > 0));
      let delta = null;
      if (total) {
        if (prevTotals) {
          const noAdvance =
            total.input <= prevTotals.input &&
            total.output <= prevTotals.output &&
            total.cached <= prevTotals.cached &&
            total.thinking <= prevTotals.thinking;
          const hasReset =
            total.input < prevTotals.input || total.output < prevTotals.output;
          if (noAdvance && !hasReset) {
            // Duplicate / replayed cumulative snapshot: never re-emit even if
            // a stale nonzero last_token_usage accompanies it.
            prevTotals = total;
            continue;
          }
          if (hasReset) {
            delta = total;
          } else if (hasLastUsage) {
            delta = last;
          } else {
            delta = {
              input: Math.max(0, total.input - prevTotals.input),
              cached: Math.max(0, total.cached - prevTotals.cached),
              output: Math.max(0, total.output - prevTotals.output),
              thinking: Math.max(0, total.thinking - prevTotals.thinking),
            };
          }
        } else {
          delta = total;
        }
        prevTotals = total;
      } else if (hasLastUsage) {
        delta = last;
      }
      if (!delta) continue;
      if (delta.input === 0 && delta.output === 0 && delta.cached === 0) continue;
      const uncached = Math.max(0, delta.input - delta.cached);
      const norm = normalizeTokenUsage({
        uncachedInputTokens: uncached,
        inputTokens: delta.input,
        cachedInputTokens: delta.cached,
        outputTokens: delta.output,
        thinkingTokens: delta.thinking,
      });
      out.push(
        buildRecord({
          ts,
          model: currentModel || payload.model || entry.model || "unknown",
          norm,
          durationMs: nonNeg(payload.duration_ms ?? payload.durationMs ?? info.last_token_usage?.duration_ms),
          ok: payload.ok !== false,
          cliCostUsd: payload.cost_usd ?? payload.costUsd ?? null,
          sessionId: payload.session_id || sessionId,
        })
      );
      continue;
    }
  }
  return out;
}

/**
 * Parse generic drop-in `telemetry-events.jsonl` lines.
 */
export function parseIngestJsonl(text) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!line || !trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const ts = parseTimestampMs(row.ts ?? row.timestamp ?? row.time);
    if (ts === null) continue;
    const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : "unknown";
    const inputTokens = nonNeg(row.inputTokens ?? row.input_tokens);
    const cached = Math.min(
      inputTokens,
      nonNeg(row.cachedInputTokens ?? row.cached_input_tokens)
    );
    const cacheWrite = nonNeg(
      row.cacheCreationInputTokens ?? row.cache_creation_input_tokens
    );
    out.push({
      ts,
      source: typeof row.source === "string" && row.source.trim() ? row.source.trim() : "ingest",
      sourceLabel:
        typeof row.sourceLabel === "string" && row.sourceLabel.trim()
          ? row.sourceLabel.trim()
          : null,
      model,
      inputTokens,
      cachedInputTokens: cached,
      cacheCreationInputTokens: cacheWrite,
      outputTokens: nonNeg(row.outputTokens ?? row.output_tokens),
      thinkingTokens: nonNeg(row.thinkingTokens ?? row.thinking_tokens),
      calls: Math.max(1, Math.floor(nonNeg(row.calls) || 1)),
      durationMs: nonNeg(row.durationMs),
      ok: row.ok !== false,
      cliCostUsd: toNonNegOrNull(row.cliCostUsd ?? row.costUsd),
      sessionId: row.sessionId ? String(row.sessionId) : null,
    });
  }
  return out;
}

/**
 * Parse rows for a declarative custom source config using safe dot-path lookup.
 */
export function parseCustomSourceJsonl(text, sourceConfig = {}) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  const {
    modelPath = "model",
    usagePath,
    timestampPath,
    sessionIdPath,
    filterPath,
    filterValue,
  } = sourceConfig;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;
    if (filterPath) {
      const actual = safeGetPath(row, filterPath);
      if (filterValue !== undefined) {
        if (actual !== filterValue) continue;
      } else if (!actual) {
        continue;
      }
    }
    const ts = parseTimestampMs(
      (timestampPath ? safeGetPath(row, timestampPath) : undefined) ??
        safeGetPath(row, "timestamp") ??
        safeGetPath(row, "ts") ??
        safeGetPath(row, "time")
    );
    if (ts === null) continue;
    const rawModel = modelPath ? safeGetPath(row, modelPath) : undefined;
    const model = typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : "unknown";
    const rawUsage = (usagePath ? safeGetPath(row, usagePath) : row.usage || row) || {};
    let norm;
    if (
      rawUsage &&
      typeof rawUsage === "object" &&
      rawUsage.inputTokens === undefined &&
      rawUsage.input_tokens === undefined &&
      rawUsage.input !== undefined
    ) {
      const uncached = nonNeg(rawUsage.input);
      const cacheRead = nonNeg(rawUsage.cachedInput ?? rawUsage.cacheRead ?? rawUsage.inputCacheRead);
      const cacheWrite = nonNeg(rawUsage.cacheWrite ?? rawUsage.cacheCreation);
      norm = normalizeTokenUsage({
        uncachedInputTokens: uncached,
        inputTokens: uncached + cacheRead + cacheWrite,
        cachedInputTokens: cacheRead,
        cacheCreationInputTokens: cacheWrite,
        outputTokens: nonNeg(rawUsage.output ?? rawUsage.outputTokens),
      });
    } else {
      norm = normalizeTokenUsage(rawUsage);
    }
    if (!norm) continue;
    out.push(
      buildRecord({
        ts,
        model,
        norm,
        durationMs: nonNeg(safeGetPath(row, "durationMs") ?? safeGetPath(row, "duration_ms")),
        ok: row.ok !== false,
        cliCostUsd: row.cliCostUsd ?? row.costUsd ?? row.cost_usd ?? null,
        sessionId: sessionIdPath ? safeGetPath(row, sessionIdPath) : row.sessionId || row.session_id,
      })
    );
  }
  return out;
}

function globToRegExp(pattern) {
  const src = String(pattern || "*.jsonl");
  let out = "^";
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "*") {
      if (src[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${out}$`, "i");
}

const DEFAULT_MAX_WALK_ENTRIES = 4000;
const DEFAULT_MAX_WALK_DEPTH = 5;
const OLD_DIR_SKIP_MS = 14 * DAY_MS;

function isInsideRoot(realRoot, realTarget) {
  return realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);
}

function isRealNonSymlinkDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function walkFiles(
  rootDir,
  predicate,
  maxDepth = DEFAULT_MAX_WALK_DEPTH,
  { maxVisitedEntries = DEFAULT_MAX_WALK_ENTRIES, now = Date.now() } = {}
) {
  const results = [];
  const visited = new Set();
  let realRoot;
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return [];
  }
  let visitedCount = 0;

  const walk = (dir, depth) => {
    if (depth > maxDepth || visitedCount >= maxVisitedEntries) return;
    let realDir;
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      realDir = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (!isInsideRoot(realRoot, realDir)) return;
    if (visited.has(realDir)) return;
    visited.add(realDir);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of entries) {
      if (visitedCount >= maxVisitedEntries) break;
      visitedCount += 1;
      if (dirent.isSymbolicLink()) continue;
      const fullPath = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        try {
          const dirStat = fs.lstatSync(fullPath);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
        } catch {
          continue;
        }
        walk(fullPath, depth + 1);
      } else if (dirent.isFile()) {
        try {
          const fileStat = fs.lstatSync(fullPath);
          if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;
          // Skip obviously old files early before predicate/realpath overhead.
          if (Number.isFinite(fileStat.mtimeMs) && now - fileStat.mtimeMs > OLD_DIR_SKIP_MS) continue;
          const realFile = fs.realpathSync(fullPath);
          if (!isInsideRoot(realRoot, realFile)) continue;
        } catch {
          continue;
        }
        if (predicate(fullPath, dirent.name, dir)) results.push(fullPath);
      }
    }
  };
  walk(rootDir, 0);
  return results;
}

function expandHome(dir, homeDir) {
  if (typeof dir !== "string") return "";
  const trimmed = dir.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function dirExists(dirPath) {
  return isRealNonSymlinkDir(dirPath);
}

function kimiSessionIdFromDir(filePath) {
  // Standard layout: <root>/.../sessions/<wd>/<sessionId>/agents/<agent>/wire.jsonl
  const agentDir = path.dirname(filePath);
  const agentsDir = path.dirname(agentDir);
  if (path.basename(agentsDir) === "agents") {
    const sessionDir = path.dirname(agentsDir);
    const sessionName = path.basename(sessionDir);
    if (sessionName && sessionName !== "." && sessionName !== path.sep) {
      return sessionName;
    }
  }
  let dir = agentDir;
  for (let i = 0; i < 6; i += 1) {
    const base = path.basename(dir);
    if (base.startsWith("session_")) return base;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.basename(agentDir);
}

function readFileContentSafe(filePath, maxBytes) {
  try {
    if (filePath.endsWith(".zstd") || filePath.endsWith(".zst")) {
      try {
        return execFileSync("zstd", ["-dc", filePath], {
          encoding: "utf8",
          maxBuffer: Math.max(maxBytes * 4, 64 * 1024 * 1024),
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch {
        return null;
      }
    }
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Create a stateful scanner with an mtime/size-keyed in-memory parse cache.
 */
export function createExternalTelemetryScanner({
  homeDir = os.homedir(),
  dataDir,
  env = process.env,
  maxFilesPerSource = DEFAULT_MAX_FILES_PER_SOURCE,
  maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES,
} = {}) {
  const home = homeDir || os.homedir();
  const fileCache = new Map(); // `${parserKind}:${fingerprint}:${filePath}` -> { mtimeMs, size, parsed }

  const buildCacheKey = (filePath, parserKind = "generic", sourceConfig = null) => {
    const opts = sourceConfig && typeof sourceConfig === "object" ? sourceConfig : {};
    const fingerprint = JSON.stringify([
      parserKind || "generic",
      opts.modelPath ?? null,
      opts.usagePath ?? null,
      opts.timestampPath ?? null,
      opts.sessionIdPath ?? null,
      opts.filterPath ?? null,
      opts.filterValue !== undefined ? opts.filterValue : null,
    ]);
    return `${fingerprint}:${filePath}`;
  };

  const scanBoundedFiles = (candidates, now, parseFn, parserKind = "generic", sourceConfig = null) => {
    const statRows = [];
    const boundedCandidates = Array.isArray(candidates) ? candidates.slice(0, DEFAULT_MAX_WALK_ENTRIES) : [];
    for (const filePath of boundedCandidates) {
      try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        if (stat.size > maxFileSizeBytes) continue;
        const mtimeMs = stat.mtimeMs;
        // Same local calendar day OR within 24h (timezone safety).
        if (localDateKey(mtimeMs) !== localDateKey(now) && Math.abs(now - mtimeMs) > DAY_MS) {
          continue;
        }
        if (mtimeMs > now + 10 * 60 * 1000) continue;
        statRows.push({ filePath, mtimeMs, size: stat.size });
      } catch {
        continue;
      }
    }
    statRows.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const selected = statRows.slice(0, maxFilesPerSource);
    const results = [];
    const activePaths = new Set();
    for (const row of selected) {
      const cacheKey = buildCacheKey(row.filePath, parserKind, sourceConfig);
      activePaths.add(cacheKey);
      const cached = fileCache.get(cacheKey);
      if (cached && cached.mtimeMs === row.mtimeMs && cached.size === row.size) {
        results.push(cached.parsed);
        continue;
      }
      const content = readFileContentSafe(row.filePath, maxFileSizeBytes);
      const parsed = content !== null ? parseFn(content, row.filePath) : [];
      fileCache.set(cacheKey, { mtimeMs: row.mtimeMs, size: row.size, parsed });
      results.push(parsed);
    }
    // Bound cache memory growth to recently relevant files (with generous cap).
    if (fileCache.size > Math.max(2000, maxFilesPerSource * 20)) {
      for (const key of fileCache.keys()) {
        if (!activePaths.has(key)) fileCache.delete(key);
      }
    }
    return { groups: results, filesScanned: selected.length };
  };

  const scan = ({
    now = Date.now(),
    monitorConfig = {},
    knownOrchestratedSessionIds = new Set(),
  } = {}) => {
    const cfg = monitorConfig && typeof monitorConfig === "object" ? monitorConfig : {};
    const disableEnv =
      String(env?.TRIHELM_DISABLE_LOCAL_SCAN || "").trim() === "1";
    const scanBuiltins = cfg.scanLocalSessions !== false && !disableEnv;
    const todayKey = localDateKey(now);
    const knownIds =
      knownOrchestratedSessionIds instanceof Set
        ? knownOrchestratedSessionIds
        : new Set(Array.isArray(knownOrchestratedSessionIds) ? knownOrchestratedSessionIds : []);
    const isKnownSession = (sessionId) =>
      Boolean(sessionId && (knownIds.has(sessionId) || knownIds.has(String(sessionId))));

    const todayByModel = {};
    const bucketSessions = new Map();
    const sources = [];

    const ensureBucket = (source, sourceLabel, model) => {
      const key = `local:${source}:${model}`;
      if (!Object.prototype.hasOwnProperty.call(todayByModel, key)) {
        todayByModel[key] = {
          key,
          source,
          sourceLabel: sourceLabel || source,
          model,
          origin: "external",
          calls: 0,
          succeeded: 0,
          failed: 0,
          totalDurationMs: 0,
          avgDurationMs: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          cliCostUsd: null,
          lastUsedAt: null,
          sessionCount: 0,
          _lastUsedMs: 0,
        };
        bucketSessions.set(key, new Set());
      }
      return todayByModel[key];
    };

    const aggregateRecord = (rec, source, sourceLabel, callsOverride = null) => {
      if (!rec || localDateKey(rec.ts) !== todayKey) return false;
      if (isKnownSession(rec.sessionId)) return false;
      const bucket = ensureBucket(source, sourceLabel, rec.model);
      const calls = callsOverride !== null ? callsOverride : rec.calls || 1;
      bucket.calls += calls;
      if (rec.ok !== false) bucket.succeeded += calls;
      else bucket.failed += calls;
      bucket.totalDurationMs += nonNeg(rec.durationMs);
      bucket.inputTokens += nonNeg(rec.inputTokens);
      bucket.cachedInputTokens += nonNeg(rec.cachedInputTokens);
      bucket.cacheCreationInputTokens += nonNeg(rec.cacheCreationInputTokens);
      bucket.outputTokens += nonNeg(rec.outputTokens);
      bucket.thinkingTokens += nonNeg(rec.thinkingTokens);
      if (rec.cliCostUsd !== null && rec.cliCostUsd !== undefined && rec.cliCostUsd !== "") {
        const cliCost = Number(rec.cliCostUsd);
        if (Number.isFinite(cliCost) && cliCost >= 0) {
          bucket.cliCostUsd = (bucket.cliCostUsd === null ? 0 : bucket.cliCostUsd) + cliCost;
        }
      }
      if (rec.ts > bucket._lastUsedMs) {
        bucket._lastUsedMs = rec.ts;
        bucket.lastUsedAt = new Date(rec.ts).toISOString();
      }
      if (rec.sessionId) bucketSessions.get(bucket.key).add(rec.sessionId);
      return true;
    };

    const sourceSummaries = new Map();
    const recordSourceSummary = (id, label, kind, active, filesScanned) => {
      sourceSummaries.set(id, {
        id,
        label,
        kind,
        active,
        filesScanned,
        sessionsFound: 0,
        callsToday: 0,
        _sessions: new Set(),
      });
    };

    const touchSourceSummary = (summary, rec, counted) => {
      if (!summary || !counted) return;
      summary.callsToday += rec.calls || 1;
      if (rec.sessionId) summary._sessions.add(rec.sessionId);
    };

    // 1. Built-in scanners.
    const builtins = [
      {
        id: "claude",
        label: "Claude Code",
        root: path.join(home, ".claude", "projects"),
        predicate: (_full, name) => name.endsWith(".jsonl"),
        parse: (content, filePath) => {
          const stem = path.basename(filePath, ".jsonl");
          const sessionDirId = path.basename(path.dirname(filePath));
          return parseClaudeSessionJsonl(content, {
            sessionIdFallback: stem || sessionDirId,
          });
        },
      },
      {
        id: "kimi",
        label: "Kimi Code",
        root: path.join(home, ".kimi-code", "sessions"),
        predicate: (_full, name) => name === "wire.jsonl",
        parse: (content, filePath) =>
          parseKimiWireJsonl(content, { sessionIdFallback: kimiSessionIdFromDir(filePath) }),
      },
      {
        id: "dsh",
        label: "DeepSeek Harness",
        root: path.join(home, ".dsh", "sessions"),
        predicate: (_full, name) => name.startsWith("session.v4.jsonl"),
        parse: (content, filePath) =>
          parseDshSessionJsonl(content, { sessionIdFallback: path.basename(path.dirname(filePath)) }),
      },
      {
        id: "codex",
        label: "Codex",
        root: path.join(home, ".codex", "sessions"),
        predicate: (_full, name) => name.endsWith(".jsonl"),
        parse: (content) => parseCodexSessionJsonl(content),
        candidates: () => {
          const root = path.join(home, ".codex", "sessions");
          if (!isRealNonSymlinkDir(root)) return [];
          const dateKeys = [todayKey, localDateKey(now - DAY_MS)];
          const found = [];
          for (const key of dateKeys) {
            if (!key) continue;
            const [y, m, d] = key.split("-");
            // Only traverse lstat-verified non-symlink date subdirectories.
            const yDir = path.join(root, y);
            const mDir = path.join(yDir, m);
            const dDir = path.join(mDir, d);
            if (!isRealNonSymlinkDir(yDir) || !isRealNonSymlinkDir(mDir) || !isRealNonSymlinkDir(dDir)) {
              continue;
            }
            found.push(
              ...walkFiles(dDir, (_f, name) => name.endsWith(".jsonl"), 2, { now })
            );
          }
          return found;
        },
      },
    ];

    for (const item of builtins) {
      const rootPresent = dirExists(item.root);
      const active = scanBuiltins && rootPresent;
      if (!active) {
        recordSourceSummary(item.id, item.label, "builtin", false, 0);
        continue;
      }
      const candidates = item.candidates
        ? item.candidates()
        : walkFiles(item.root, item.predicate, DEFAULT_MAX_WALK_DEPTH, { now });
      const { groups, filesScanned } = scanBoundedFiles(candidates, now, item.parse, item.id);
      recordSourceSummary(item.id, item.label, "builtin", true, filesScanned);
      const summary = sourceSummaries.get(item.id);
      for (const recs of groups) {
        for (const rec of recs) {
          if (localDateKey(rec.ts) !== todayKey) continue;
          const counted = aggregateRecord(rec, item.id, item.label);
          touchSourceSummary(summary, rec, counted);
        }
      }
    }

    // 2. Universal drop-in JSONL ingest.
    const ingestPath =
      typeof cfg.ingestFile === "string" && cfg.ingestFile.trim()
        ? expandHome(cfg.ingestFile, home)
        : dataDir
          ? path.join(dataDir, "telemetry-events.jsonl")
          : null;
    let ingestActive = false;
    let ingestFilesScanned = 0;
    const ingestSummaryDraft = {
      id: "ingest",
      label: "External Ingest",
      kind: "ingest",
      active: false,
      filesScanned: 0,
      sessionsFound: 0,
      callsToday: 0,
      _sessions: new Set(),
    };
    if (ingestPath) {
      try {
        ingestActive = fs.existsSync(ingestPath);
      } catch {
        ingestActive = false;
      }
      if (ingestActive) {
        const { groups, filesScanned } = scanBoundedFiles([ingestPath], now, (content) =>
          parseIngestJsonl(content)
        );
        ingestFilesScanned = filesScanned;
        for (const rows of groups) {
          for (const row of rows) {
            const counted = aggregateRecord(row, row.source, row.sourceLabel || row.source);
            touchSourceSummary(ingestSummaryDraft, row, counted);
          }
        }
      }
    }
    ingestSummaryDraft.active = ingestActive;
    ingestSummaryDraft.filesScanned = ingestFilesScanned;
    sourceSummaries.set("ingest", ingestSummaryDraft);

    // 3. Declarative user-defined external scanners.
    if (Array.isArray(cfg.externalSources)) {
      for (const rawSource of cfg.externalSources) {
        if (!rawSource || typeof rawSource !== "object") continue;
        const id = typeof rawSource.id === "string" && rawSource.id.trim() ? rawSource.id.trim() : null;
        if (!id) continue;
        const label = typeof rawSource.label === "string" && rawSource.label.trim() ? rawSource.label.trim() : id;
        if (rawSource.enabled === false) {
          recordSourceSummary(id, label, "custom", false, 0);
          continue;
        }
        const dir = expandHome(rawSource.dir, home);
        if (!dir || !dirExists(dir)) {
          recordSourceSummary(id, label, "custom", false, 0);
          continue;
        }
        const patternRe = globToRegExp(rawSource.filePattern || "*.jsonl");
        const candidates = walkFiles(
          dir,
          (fullPath, name) => {
            if (rawSource.filePattern && rawSource.filePattern.includes("/")) {
              const rel = path.relative(dir, fullPath).split(path.sep).join("/");
              return patternRe.test(rel);
            }
            return patternRe.test(name);
          },
          DEFAULT_MAX_WALK_DEPTH,
          { now }
        );
        const { groups, filesScanned } = scanBoundedFiles(
          candidates,
          now,
          (content) => parseCustomSourceJsonl(content, rawSource),
          `custom:${id}:${rawSource.filePattern || "*.jsonl"}`,
          rawSource
        );
        recordSourceSummary(id, label, "custom", true, filesScanned);
        const summary = sourceSummaries.get(id);
        for (const recs of groups) {
          for (const rec of recs) {
            if (localDateKey(rec.ts) !== todayKey) continue;
            const counted = aggregateRecord(rec, id, label);
            touchSourceSummary(summary, rec, counted);
          }
        }
      }
    }

    // Finalize summaries and buckets.
    const todayCallsBySource = {};
    for (const bucket of Object.values(todayByModel)) {
      bucket.avgDurationMs =
        bucket.calls > 0 ? Math.round(bucket.totalDurationMs / bucket.calls) : 0;
      bucket.sessionCount = bucketSessions.get(bucket.key)?.size || 0;
      delete bucket._lastUsedMs;
      todayCallsBySource[bucket.source] =
        (todayCallsBySource[bucket.source] || 0) + bucket.calls;
    }

    for (const summary of sourceSummaries.values()) {
      summary.sessionsFound = summary._sessions.size;
      delete summary._sessions;
      sources.push(summary);
    }

    return {
      date: todayKey,
      scannedAt: new Date(now).toISOString(),
      todayByModel,
      todayCallsBySource,
      sources,
    };
  };

  return {
    scan,
    clearCache: () => fileCache.clear(),
  };
}
