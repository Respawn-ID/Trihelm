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

import {
  DEFAULT_MODELS_DEV_URL,
  DEFAULT_PRICING_TTL_HOURS,
  inferCatalogModelFamily,
  inferModelFamilyRegex,
  sanitizeSecondaryUrl,
} from "./pricing.mjs";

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
  pricing: {
    sourceUrl: DEFAULT_MODELS_DEV_URL,
    autoSync: true,
    ttlHours: DEFAULT_PRICING_TTL_HOURS,
    fallbackToCliCost: true,
    secondaryUrls: [],
    autoDiscoverLocalGateway: true,
    models: {},
  },
  acpAgents: {},
  monitor: {
    scanLocalSessions: true,
    ingestFile: null,
    externalSources: [],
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
    pricing: {
      sourceUrl: DEFAULT_PROFILE.pricing.sourceUrl,
      autoSync: DEFAULT_PROFILE.pricing.autoSync,
      ttlHours: DEFAULT_PROFILE.pricing.ttlHours,
      fallbackToCliCost: DEFAULT_PROFILE.pricing.fallbackToCliCost,
      secondaryUrls: [],
      autoDiscoverLocalGateway: DEFAULT_PROFILE.pricing.autoDiscoverLocalGateway,
      models: {},
    },
    acpAgents: {},
    monitor: {
      scanLocalSessions: DEFAULT_PROFILE.monitor.scanLocalSessions,
      ingestFile: DEFAULT_PROFILE.monitor.ingestFile,
      externalSources: [],
    },
  };
}

export function inferModelFamily(modelName, catalog = null) {
  if (catalog) return inferCatalogModelFamily(modelName, catalog);
  return inferModelFamilyRegex(modelName);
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

const MAX_DETECTED_SCALAR_LENGTH = 128;
const FORBIDDEN_DETECTED_SCALAR_PATTERNS = [
  "token=",
  "key=",
  "secret=",
  "password=",
  "bearer ",
  "sk-",
];

function sanitizeDetectedScalar(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_DETECTED_SCALAR_LENGTH) return null;
  // Reject newlines, tabs/control characters, and DEL.
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  // Never surface URLs or credential-looking values through orchestrator_status.
  if (trimmed.includes("://")) return null;
  const lower = trimmed.toLowerCase();
  for (const pattern of FORBIDDEN_DETECTED_SCALAR_PATTERNS) {
    if (lower.includes(pattern)) return null;
  }
  return trimmed;
}

function decodeBasicTomlString(content) {
  let out = "";
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = content[i + 1];
    if (next === undefined) return null;
    if (next === '"') {
      out += '"';
      i++;
    } else if (next === "\\") {
      out += "\\";
      i++;
    } else if (next === "n") {
      out += "\n";
      i++;
    } else if (next === "r") {
      out += "\r";
      i++;
    } else if (next === "t") {
      out += "\t";
      i++;
    } else if (next === "b") {
      out += "\b";
      i++;
    } else if (next === "f") {
      out += "\f";
      i++;
    } else if (next === "u" || next === "U") {
      const width = next === "u" ? 4 : 8;
      const hex = content.slice(i + 2, i + 2 + width);
      if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex)) return null;
      const code = parseInt(hex, 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
      out += String.fromCodePoint(code);
      i += 1 + width;
    } else {
      return null;
    }
  }
  return out;
}

function detectCodexConfig(configPath) {
  const result = { model: null, effort: null };
  try {
    if (!configPath || !fs.existsSync(configPath)) return result;
    const raw = fs.readFileSync(configPath, "utf8");
    const len = raw.length;
    let i = 0;

    const isNewline = (idx) => raw[idx] === "\n" || raw[idx] === "\r";
    const isHorizontalWs = (idx) => raw[idx] === " " || raw[idx] === "\t";
    const skipComment = () => {
      while (i < len && raw[i] !== "\n" && raw[i] !== "\r") i++;
    };
    const skipToLineEnd = () => {
      while (i < len && raw[i] !== "\n" && raw[i] !== "\r") i++;
    };
    const skipTrivia = () => {
      for (;;) {
        while (i < len && /\s/.test(raw[i])) i++;
        if (i < len && raw[i] === "#") {
          skipComment();
          continue;
        }
        break;
      }
    };
    const skipMultilineBasic = () => {
      // Assumes raw starts with `"""` at i.
      i += 3;
      while (i < len) {
        if (raw[i] === "\\") {
          i += 2;
          continue;
        }
        if (raw.startsWith('"""', i)) {
          i += 3;
          // Consume any extra consecutive quotes (they are content or closing).
          while (i < len && raw[i] === '"') i++;
          return true;
        }
        i++;
      }
      return false;
    };
    const skipMultilineLiteral = () => {
      // Assumes raw starts with `'''` at i.
      i += 3;
      while (i < len) {
        if (raw.startsWith("'''", i)) {
          i += 3;
          while (i < len && raw[i] === "'") i++;
          return true;
        }
        i++;
      }
      return false;
    };
    const skipBasicString = () => {
      // Assumes raw starts with `"` at i. Returns raw inner content or null.
      i += 1;
      const start = i;
      while (i < len) {
        const ch = raw[i];
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === '"') {
          const content = raw.slice(start, i);
          i += 1;
          return content;
        }
        if (ch === "\n" || ch === "\r") return null;
        i++;
      }
      return null;
    };
    const skipLiteralString = () => {
      // Assumes raw starts with `'` at i. Returns raw inner content or null.
      i += 1;
      const start = i;
      while (i < len) {
        const ch = raw[i];
        if (ch === "'") {
          const content = raw.slice(start, i);
          i += 1;
          return content;
        }
        if (ch === "\n" || ch === "\r") return null;
        i++;
      }
      return null;
    };
    const skipDelimited = (open, close) => {
      // Skips an array `[...]` or inline table `{...}` with nesting and strings.
      let depth = 0;
      while (i < len) {
        const ch = raw[i];
        if (ch === '"') {
          if (raw.startsWith('"""', i)) {
            if (!skipMultilineBasic()) return;
            continue;
          }
          if (skipBasicString() === null) return;
          continue;
        }
        if (ch === "'") {
          if (raw.startsWith("'''", i)) {
            if (!skipMultilineLiteral()) return;
            continue;
          }
          if (skipLiteralString() === null) return;
          continue;
        }
        if (ch === "#") {
          skipComment();
          continue;
        }
        if (ch === open) depth++;
        else if (ch === close) {
          depth--;
          i++;
          if (depth <= 0) return;
          continue;
        }
        i++;
      }
    };
    const remainderIsClean = () => {
      // After a value, only whitespace and an optional # comment may remain on the line.
      while (i < len && isHorizontalWs(i)) i++;
      if (i >= len || isNewline(i)) return true;
      if (raw[i] === "#") {
        skipComment();
        return true;
      }
      return false;
    };

    while (i < len) {
      skipTrivia();
      if (i >= len) break;
      // A top-level [table] or [[array_of_tables]] header ends the root table.
      if (raw[i] === "[") break;
      // Parse a full TOML key expression (bare, basic-quoted, literal-quoted,
      // and dotted keys) before `=` so quoted/dotted keys with multiline
      // string values never leave their embedded lines in root scope.
      const keySegments = [];
      let keyValid = true;
      for (;;) {
        while (i < len && isHorizontalWs(i)) i++;
        if (i >= len) {
          keyValid = false;
          break;
        }
        let segment = null;
        if (/[A-Za-z0-9_-]/.test(raw[i])) {
          const segmentStart = i;
          while (i < len && /[A-Za-z0-9_-]/.test(raw[i])) i++;
          segment = raw.slice(segmentStart, i);
        } else if (raw[i] === '"') {
          if (raw.startsWith('"""', i)) {
            keyValid = false;
            break;
          }
          const content = skipBasicString();
          if (content === null) {
            keyValid = false;
            break;
          }
          segment = decodeBasicTomlString(content);
          if (segment === null) {
            keyValid = false;
            break;
          }
        } else if (raw[i] === "'") {
          if (raw.startsWith("'''", i)) {
            keyValid = false;
            break;
          }
          const content = skipLiteralString();
          if (content === null) {
            keyValid = false;
            break;
          }
          segment = content;
        } else {
          keyValid = false;
          break;
        }
        keySegments.push(segment);
        while (i < len && isHorizontalWs(i)) i++;
        if (i < len && raw[i] === ".") {
          i++;
          continue;
        }
        break;
      }
      if (!keyValid || i >= len || raw[i] !== "=") {
        skipToLineEnd();
        continue;
      }
      const key = keySegments.length === 1 ? keySegments[0] : null;
      i++;
      while (i < len && isHorizontalWs(i)) i++;
      let scalar = null;
      let validValue = false;
      if (raw.startsWith('"""', i)) {
        if (!skipMultilineBasic()) break;
        validValue = remainderIsClean();
      } else if (raw.startsWith("'''", i)) {
        if (!skipMultilineLiteral()) break;
        validValue = remainderIsClean();
      } else if (raw[i] === '"') {
        const content = skipBasicString();
        if (content !== null) {
          const decoded = decodeBasicTomlString(content);
          if (decoded !== null && remainderIsClean()) {
            scalar = decoded;
            validValue = true;
          }
        }
      } else if (raw[i] === "'") {
        const content = skipLiteralString();
        if (content !== null && remainderIsClean()) {
          scalar = content;
          validValue = true;
        }
      } else if (raw[i] === "[") {
        skipDelimited("[", "]");
        validValue = remainderIsClean();
      } else if (raw[i] === "{") {
        skipDelimited("{", "}");
        validValue = remainderIsClean();
      } else {
        // Non-string scalar (number, bool, date, etc.): not a model value.
        skipToLineEnd();
        validValue = true;
      }
      if (!validValue) {
        if (i < len && !isNewline(i)) skipToLineEnd();
        continue;
      }
      if (key === "model" && !result.model && typeof scalar === "string") {
        const clean = sanitizeDetectedScalar(scalar);
        if (clean) result.model = clean;
      }
      if (key === "model_reasoning_effort" && !result.effort && typeof scalar === "string") {
        const clean = sanitizeDetectedScalar(scalar);
        if (clean) result.effort = clean;
      }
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

const ACP_AUTO_DEFINITIONS = [
  {
    id: "kimi",
    label: "Kimi Code",
    binary: "kimi",
    extraPaths: (home) => [
      path.join(home, ".kimi-code", "bin", "kimi"),
      path.join(home, ".local", "bin", "kimi"),
      "/opt/homebrew/bin/kimi",
      "/usr/local/bin/kimi",
    ],
    args: ["acp"],
    familyHint: "kimi",
  },
  {
    id: "opencode",
    label: "OpenCode",
    binary: "opencode",
    extraPaths: (home) => [
      path.join(home, ".opencode", "bin", "opencode"),
      path.join(home, ".local", "bin", "opencode"),
      "/opt/homebrew/bin/opencode",
      "/usr/local/bin/opencode",
    ],
    args: ["acp"],
    familyHint: "openai",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    binary: "gemini",
    extraPaths: (home) => [
      path.join(home, ".local", "bin", "gemini"),
      "/opt/homebrew/bin/gemini",
      "/usr/local/bin/gemini",
    ],
    args: ["--acp"],
    familyHint: "gemini",
  },
  {
    id: "goose",
    label: "Goose",
    binary: "goose",
    extraPaths: (home) => [
      path.join(home, ".local", "bin", "goose"),
      "/opt/homebrew/bin/goose",
      "/usr/local/bin/goose",
    ],
    args: ["acp"],
    familyHint: null,
  },
];

function readKimiDefaultModel(configPath) {
  try {
    if (!fs.existsSync(configPath)) return null;
    const content = fs.readFileSync(configPath, "utf8");
    // Prefer a root-level default_model assignment (before any [section] table).
    const rootPart = content.split(/^\s*\[/m)[0];
    const re = /(?:^|\n)\s*default_model\s*=\s*["']([^"']+)["']/m;
    const match = re.exec(rootPart) || re.exec(content);
    if (!match) return null;
    return sanitizeDetectedScalar(match[1]);
  } catch {
    return null;
  }
}

/**
 * Auto-discover installed ACP-capable CLIs from PATH and standard install paths.
 * Pure with respect to `env`, `platform`, and `homeDir` (no system fallbacks when
 * PATH is empty), returning `{}` cleanly when nothing is installed.
 */
export function discoverAcpAgents({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
  catalog = null,
} = {}) {
  const discovered = {};
  const home = homeDir || os.homedir();

  const checkExists = (candidate) => {
    try {
      return Boolean(existsSync(candidate)) && fs.statSync(candidate).isFile();
    } catch {
      try {
        return Boolean(existsSync(candidate));
      } catch {
        return false;
      }
    }
  };

  for (const def of ACP_AUTO_DEFINITIONS) {
    const pathValue = typeof env?.PATH === "string" ? env.PATH : "";
    const delimiter = platform === "win32" ? ";" : ":";
    const exts = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
    const dirs = pathValue
      .split(delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean);
    const candidates = [];
    for (const dir of dirs) {
      for (const ext of exts) candidates.push(path.join(dir, `${def.binary}${ext}`));
    }
    for (const base of def.extraPaths(home)) {
      for (const ext of exts) candidates.push(`${base}${ext}`);
    }
    let command = null;
    for (const candidate of candidates) {
      if (checkExists(candidate)) {
        command = candidate;
        break;
      }
    }
    if (!command) continue;

    let detectedModel = null;
    if (def.id === "kimi") {
      detectedModel = readKimiDefaultModel(path.join(home, ".kimi-code", "config.toml"));
    }
    const family =
      (detectedModel && inferModelFamily(detectedModel, catalog) !== "unknown"
        ? inferModelFamily(detectedModel, catalog)
        : null) || def.familyHint || "unknown";
    discovered[def.id] = {
      id: def.id,
      label: def.label,
      command,
      args: [...def.args],
      detectedModel: detectedModel || null,
      family,
      source: "auto",
    };
  }
  return discovered;
}

function sanitizeAcpAgentId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(trimmed) ? trimmed : null;
}

const SENSITIVE_FLAG_RE = /^(--?(?:key|api[-_]?key|token|auth[-_]?token|access[-_]?token|secret|password|passwd|credential|private[-_]?key))(?:=(.*))?$/i;

function redactAcpArgs(args) {
  if (!Array.isArray(args)) return [];
  const out = [];
  let redactNext = false;
  for (const raw of args) {
    const arg = String(raw ?? "");
    if (redactNext) {
      out.push("[REDACTED]");
      redactNext = false;
      continue;
    }
    // Inline key=value / token=value forms (also embedded inside headers/flags).
    if (/(?:^|[\s,;:=])(?:key|api[-_]?key|token|secret|password|passwd)\s*=\s*\S+/i.test(arg)) {
      out.push(arg.replace(/((?:key|api[-_]?key|token|secret|password|passwd)\s*=\s*)([^\s,;]+)/gi, "$1[REDACTED]"));
      continue;
    }
    // Authorization / Proxy-Authorization headers and Bearer/Basic tokens.
    if (/^\s*(?:proxy-)?authorization\s*:/i.test(arg)) {
      out.push(arg.replace(/^(\s*(?:proxy-)?authorization\s*:\s*)(.*)$/i, "$1[REDACTED]"));
      continue;
    }
    if (/\b(?:bearer|basic)\s+\S+/i.test(arg)) {
      out.push(arg.replace(/(\b(?:bearer|basic)\s+)(\S+)/gi, "$1[REDACTED]"));
      continue;
    }
    // Credential-bearing URLs (userinfo or query parameters).
    if (/^https?:\/\/[^/\s]+@/i.test(arg) || /^https?:\/\/\S+\?\S*(?:key|token|secret|auth|password)/i.test(arg)) {
      out.push(sanitizeSecondaryUrl(arg) || "[REDACTED]");
      continue;
    }
    const flagMatch = SENSITIVE_FLAG_RE.exec(arg);
    if (flagMatch) {
      if (flagMatch[2] !== undefined) {
        out.push(`${arg.slice(0, arg.length - flagMatch[2].length)}[REDACTED]`);
      } else {
        out.push(arg);
        redactNext = true;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

function sanitizeAcpArgs(args, fallback = []) {
  if (!Array.isArray(args)) return redactAcpArgs(fallback);
  const out = [];
  for (const arg of args) {
    if (typeof arg !== "string" || !arg || arg.length > 512) continue;
    if (/[\r\n\0]/.test(arg)) continue;
    out.push(arg);
    if (out.length >= 32) break;
  }
  return redactAcpArgs(out);
}

/**
 * Merge auto-discovered ACP agents with user `profile.json` `acpAgents`
 * overrides/additions. Only non-secret scalar fields are retained (never URLs
 * or credential strings), and any entry with `enabled: false` is omitted.
 */
export const RUNTIME_ACP_ARGS = Symbol.for("trihelm.runtimeAcpArgs");

export function resolveAcpAgents(autoDiscovered = {}, profileAcpAgents = {}, catalog = null) {
  const merged = {};
  const existingArgsById = new Map();
  for (const [rawId, raw] of Object.entries(autoDiscovered || {})) {
    const id = sanitizeAcpAgentId(rawId);
    if (!id || !raw || typeof raw !== "object") continue;
    const autoArgs = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [];
    existingArgsById.set(id, autoArgs);
    merged[id] = {
      id,
      label: raw.label || id,
      command: raw.command,
      args: redactAcpArgs(autoArgs),
      detectedModel: raw.detectedModel || null,
      model: null,
      defaultEffort: null,
      family: raw.family || "unknown",
      maxConcurrency: null,
      enabled: true,
      source: raw.source || "auto",
    };
    Object.defineProperty(merged[id], RUNTIME_ACP_ARGS, {
      value: autoArgs,
      enumerable: false,
      configurable: true,
    });
  }

  if (profileAcpAgents && typeof profileAcpAgents === "object" && !Array.isArray(profileAcpAgents)) {
    for (const [rawId, rawCfg] of Object.entries(profileAcpAgents)) {
      const id = sanitizeAcpAgentId(rawId);
      if (!id || !rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
      if (rawCfg.enabled === false) {
        delete merged[id];
        continue;
      }
      const existing = merged[id];
      const cleanLabel =
        typeof rawCfg.label === "string" ? sanitizeDetectedScalar(rawCfg.label) : null;
      const cleanCommand =
        typeof rawCfg.command === "string" ? sanitizeDetectedScalar(rawCfg.command) : null;
      const command = cleanCommand || existing?.command || null;
      if (!command) continue;
      const cleanModel =
        (typeof rawCfg.model === "string" ? sanitizeDetectedScalar(rawCfg.model) : null) ||
        existing?.model ||
        existing?.detectedModel ||
        null;
      const cleanEffort =
        (typeof rawCfg.defaultEffort === "string"
          ? sanitizeDetectedScalar(rawCfg.defaultEffort)
          : null) || null;
      const explicitFamily =
        typeof rawCfg.family === "string" ? sanitizeDetectedScalar(rawCfg.family) : null;
      const catalogFamily =
        cleanModel && catalog && inferModelFamily(cleanModel, catalog) !== "unknown"
          ? inferModelFamily(cleanModel, catalog)
          : null;
      const cleanFamily =
        explicitFamily ||
        catalogFamily ||
        (cleanModel ? inferModelFamily(cleanModel, catalog) : null) ||
        existing?.family ||
        "unknown";
      const maxConcRaw = Number(rawCfg.maxConcurrency);
      const maxConcurrency =
        Number.isFinite(maxConcRaw) && maxConcRaw >= 1
          ? Math.min(16, Math.floor(maxConcRaw))
          : null;
      const rawArgSource = Array.isArray(rawCfg.args)
        ? rawCfg.args.filter((a) => typeof a === "string" && a && !/[\r\n\0]/.test(a)).slice(0, 32)
        : existing ? (existingArgsById.get(id) || []) : [];
      const runtimeArgs = rawArgSource.map((a) => String(a));
      merged[id] = {
        id,
        label: cleanLabel || existing?.label || id,
        command,
        args: sanitizeAcpArgs(rawCfg.args, existing?.args || []),
        detectedModel: existing?.detectedModel || null,
        model: cleanModel,
        defaultEffort: cleanEffort,
        family: cleanFamily === "unknown" ? existing?.family || "unknown" : cleanFamily,
        maxConcurrency,
        enabled: true,
        source: existing ? existing.source : "custom",
      };
      Object.defineProperty(merged[id], RUNTIME_ACP_ARGS, {
        value: runtimeArgs,
        enumerable: false,
        configurable: true,
      });
    }
  }

  // Drop `null` optional placeholders for cleaner compact snapshots.
  for (const agent of Object.values(merged)) {
    for (const key of ["model", "defaultEffort", "maxConcurrency", "detectedModel"]) {
      if (agent[key] === null || agent[key] === undefined) delete agent[key];
    }
  }
  return merged;
}

function sanitizeMonitorExternalSource(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = typeof raw.id === "string" ? sanitizeAcpAgentId(raw.id) : null;
  const dir = typeof raw.dir === "string" && raw.dir.trim() ? raw.dir.trim() : null;
  if (!id || !dir) return null;
  const entry = { id, dir };
  const strFields = [
    "label",
    "filePattern",
    "modelPath",
    "usagePath",
    "timestampPath",
    "sessionIdPath",
    "filterPath",
  ];
  for (const field of strFields) {
    if (typeof raw[field] === "string" && raw[field].trim()) {
      entry[field] = raw[field].trim().slice(0, 256);
    }
  }
  if ("filterValue" in raw && (typeof raw.filterValue === "string" || typeof raw.filterValue === "number")) {
    entry.filterValue = raw.filterValue;
  }
  if (typeof raw.enabled === "boolean") entry.enabled = raw.enabled;
  return entry;
}

function mergeMonitorConfig(raw) {
  const out = {
    scanLocalSessions: true,
    ingestFile: null,
    externalSources: [],
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  if (typeof raw.scanLocalSessions === "boolean") out.scanLocalSessions = raw.scanLocalSessions;
  if ("ingestFile" in raw) out.ingestFile = sanitizeNullableString(raw.ingestFile);
  if (Array.isArray(raw.externalSources)) {
    out.externalSources = raw.externalSources
      .slice(0, 64)
      .map(sanitizeMonitorExternalSource)
      .filter(Boolean);
  }
  return out;
}

function sanitizePricingOverride(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (raw.free === true) out.free = true;
  const pickNumber = (keys) => {
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
      const value = raw[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
    }
    return null;
  };
  const input = pickNumber(["input"]);
  const output = pickNumber(["output"]);
  const cacheRead = pickNumber(["cache_read", "cacheRead"]);
  const cacheWrite = pickNumber(["cache_write", "cacheWrite"]);
  const reasoning = pickNumber(["reasoning"]);
  if (input !== null) out.input = input;
  if (output !== null) out.output = output;
  if (cacheRead !== null) out.cache_read = cacheRead;
  if (cacheWrite !== null) out.cache_write = cacheWrite;
  if (reasoning !== null) out.reasoning = reasoning;
  const hasRate =
    input !== null ||
    output !== null ||
    cacheRead !== null ||
    cacheWrite !== null ||
    reasoning !== null;
  if (!out.free && !hasRate) return null;
  return out;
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
      if ("family" in poolRaw && typeof poolRaw.family === "string") {
        // Preserve empty/blank as "auto" so loadTrihelmProfile can resolve it
        // from env/detection; non-empty values are trimmed and normalized.
        base.pools[poolName].family = poolRaw.family.trim();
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
    } else if (typeof raw.controller.notes === "string") {
      const trimmed = raw.controller.notes.trim();
      base.controller.notes = trimmed ? [trimmed] : [];
    }
  }
  if (raw.pricing && typeof raw.pricing === "object" && !Array.isArray(raw.pricing)) {
    const pricing = raw.pricing;
    if (typeof pricing.sourceUrl === "string") {
      const url = pricing.sourceUrl.trim();
      if (/^https?:\/\/\S+$/i.test(url)) base.pricing.sourceUrl = url;
    }
    if (typeof pricing.autoSync === "boolean") base.pricing.autoSync = pricing.autoSync;
    if (pricing.ttlHours !== undefined && pricing.ttlHours !== null) {
      const numeric =
        typeof pricing.ttlHours === "number"
          ? pricing.ttlHours
          : typeof pricing.ttlHours === "string" && pricing.ttlHours.trim() !== ""
            ? Number(pricing.ttlHours)
            : NaN;
      if (Number.isFinite(numeric)) {
        base.pricing.ttlHours = Math.min(720, Math.max(1, numeric));
      }
    }
    if (typeof pricing.fallbackToCliCost === "boolean") {
      base.pricing.fallbackToCliCost = pricing.fallbackToCliCost;
    }
    if (typeof pricing.autoDiscoverLocalGateway === "boolean") {
      base.pricing.autoDiscoverLocalGateway = pricing.autoDiscoverLocalGateway;
    }
    if (Array.isArray(pricing.secondaryUrls)) {
      base.pricing.secondaryUrls = [
        ...new Set(
          pricing.secondaryUrls
            .filter((u) => typeof u === "string")
            .map((u) => u.trim())
            .filter((u) => /^https?:\/\/\S+$/i.test(u))
        ),
      ].slice(0, 32);
    }
    if (pricing.models && typeof pricing.models === "object" && !Array.isArray(pricing.models)) {
      for (const [rawKey, rawValue] of Object.entries(pricing.models)) {
        if (typeof rawKey !== "string") continue;
        const key = rawKey.trim();
        if (!key) continue;
        if (typeof rawValue === "string") {
          const alias = rawValue.trim();
          if (alias) base.pricing.models[key] = alias;
        } else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
          const sanitized = sanitizePricingOverride(rawValue);
          if (sanitized) base.pricing.models[key] = sanitized;
        }
      }
    }
  }
  if (raw.acpAgents && typeof raw.acpAgents === "object" && !Array.isArray(raw.acpAgents)) {
    const clean = {};
    for (const [rawKey, rawVal] of Object.entries(raw.acpAgents)) {
      const id = sanitizeAcpAgentId(rawKey);
      if (!id || !rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
      const entry = {};
      if (rawVal.enabled === false) {
        clean[id] = { enabled: false };
        continue;
      }
      if (typeof rawVal.label === "string" && rawVal.label.trim()) {
        entry.label = rawVal.label.trim().slice(0, 128);
      }
      if (typeof rawVal.command === "string" && rawVal.command.trim()) {
        entry.command = rawVal.command.trim().slice(0, 256);
      }
      if (Array.isArray(rawVal.args)) {
        entry.args = rawVal.args
          .filter((a) => typeof a === "string" && a && !/[\r\n\0]/.test(a))
          .slice(0, 32);
      }
      if (typeof rawVal.model === "string" && rawVal.model.trim()) {
        entry.model = rawVal.model.trim();
      }
      if (typeof rawVal.defaultEffort === "string" && rawVal.defaultEffort.trim()) {
        entry.defaultEffort = rawVal.defaultEffort.trim();
      }
      if (typeof rawVal.family === "string" && rawVal.family.trim()) {
        entry.family = rawVal.family.trim();
      }
      const maxConc = Number(rawVal.maxConcurrency);
      if (Number.isFinite(maxConc) && maxConc >= 1) {
        entry.maxConcurrency = Math.min(16, Math.floor(maxConc));
      }
      entry.enabled = rawVal.enabled !== false;
      clean[id] = entry;
    }
    base.acpAgents = clean;
  }
  if (raw.monitor && typeof raw.monitor === "object" && !Array.isArray(raw.monitor)) {
    base.monitor = mergeMonitorConfig(raw.monitor);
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

  const pricingUrl = envValue(env, "TRIHELM_PRICING_URL");
  if (pricingUrl && /^https?:\/\/\S+$/i.test(pricingUrl)) {
    profile.pricing.sourceUrl = pricingUrl;
  }
  const pricingAutoSync = envValue(env, "TRIHELM_PRICING_AUTO_SYNC").toLowerCase();
  if (pricingAutoSync === "1" || pricingAutoSync === "true") {
    profile.pricing.autoSync = true;
  } else if (pricingAutoSync === "0" || pricingAutoSync === "false") {
    profile.pricing.autoSync = false;
  }

  return profile;
}

export function loadTrihelmProfile({
  profilePath,
  env = process.env,
  claudeSettingsPath,
  codexConfigPath,
  homeDir,
  catalog = null,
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
  const autoAcpAgents = discoverAcpAgents({
    env,
    homeDir: homeDir || os.homedir(),
    catalog,
  });
  detected.acpAgents = autoAcpAgents;

  const ccFamilyConfigured = profile.pools.cc.family;
  const ccCatalogModel = detected.cc?.model || null;
  const resolvedCcFamily = normalizePoolFamily(
    ccFamilyConfigured,
    (catalog && ccCatalogModel ? inferModelFamily(ccCatalogModel, catalog) : null) || detected.cc.family,
    "unknown"
  );
  const resolvedDshFamily = normalizePoolFamily(
    profile.pools.dsh.family,
    inferModelFamily(envValue(env, "DSH_DEFAULT_MODEL"), catalog),
    "deepseek"
  );
  const resolvedZcodeFamily = normalizePoolFamily(
    profile.pools.zcode.family,
    inferModelFamily(envValue(env, "ZCODE_DEFAULT_MODEL"), catalog),
    "glm"
  );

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
      dsh: { ...profile.pools.dsh, family: resolvedDshFamily },
      zcode: { ...profile.pools.zcode, family: resolvedZcodeFamily },
    },
    controller: {
      uiModel: profile.controller.uiModel,
      notes: [...profile.controller.notes],
    },
    pricing: {
      ...profile.pricing,
      secondaryUrls: [...profile.pricing.secondaryUrls],
      models: { ...profile.pricing.models },
    },
    acpAgents: resolveAcpAgents(autoAcpAgents, profile.acpAgents, catalog),
    monitor: mergeMonitorConfig(profile.monitor),
  };
  detected.acpAgents = { ...autoAcpAgents };

  const runtimeAcpAgents = {};
  for (const [id, agent] of Object.entries(effective.acpAgents)) {
    runtimeAcpAgents[id] = {
      ...agent,
      args: Array.isArray(agent[RUNTIME_ACP_ARGS]) ? [...agent[RUNTIME_ACP_ARGS]] : [...(agent.args || [])],
    };
  }

  return {
    profilePath: profilePath || null,
    exists,
    parseError: parseError || null,
    detected,
    effective,
    resolved: { effective, detected, runtimeAcpAgents },
  };
}

/**
 * Return a public-safe deep copy of a resolved profile (or bare effective
 * profile) for MCP responses such as `orchestrator_status`: omits raw
 * `acpAgents[].args` (credential-bearing CLI flags) and strips userinfo/query/
 * hash from `pricing.secondaryUrls`. Never mutates the input.
 */
export function sanitizePublicProfile(input) {
  if (!input || typeof input !== "object") return input ?? null;
  const isWrapper =
    input.effective && typeof input.effective === "object" && !Array.isArray(input.effective);
  const stripArgsFromAgents = (agentsMap) => {
    if (!agentsMap || typeof agentsMap !== "object") return;
    for (const agent of Object.values(agentsMap)) {
      if (agent && typeof agent === "object") delete agent.args;
    }
  };
  const cleanEffective = (eff) => {
    if (!eff || typeof eff !== "object") return eff;
    const copy = JSON.parse(JSON.stringify(eff));
    stripArgsFromAgents(copy.acpAgents);
    if (copy.pricing && typeof copy.pricing === "object") {
      if (typeof copy.pricing.sourceUrl === "string") {
        copy.pricing.sourceUrl = sanitizeSecondaryUrl(copy.pricing.sourceUrl);
      }
      if (Array.isArray(copy.pricing.secondaryUrls)) {
        copy.pricing.secondaryUrls = copy.pricing.secondaryUrls
          .map((u) => (typeof u === "string" ? sanitizeSecondaryUrl(u) : null))
          .filter((u) => typeof u === "string" && u.length > 0);
      }
    }
    return copy;
  };
  const cleanDetected = (det) => {
    if (!det || typeof det !== "object") return det;
    const copy = JSON.parse(JSON.stringify(det));
    stripArgsFromAgents(copy.acpAgents);
    return copy;
  };
  if (!isWrapper) return cleanEffective(input);
  const out = JSON.parse(
    JSON.stringify({ ...input, effective: undefined, resolved: undefined, detected: undefined, runtimeAcpAgents: undefined })
  );
  out.effective = cleanEffective(input.effective);
  if (input.detected && typeof input.detected === "object") {
    out.detected = cleanDetected(input.detected);
  }
  if (input.resolved && typeof input.resolved === "object") {
    const res = { ...input.resolved };
    if (res.effective) res.effective = cleanEffective(res.effective);
    if (res.detected) res.detected = cleanDetected(res.detected);
    delete res.runtimeAcpAgents;
    out.resolved = JSON.parse(JSON.stringify(res));
  }
  return out;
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

function normalizePoolFamily(configured, detectedFamily, fallback) {
  const raw = typeof configured === "string" ? configured.trim().toLowerCase() : "";
  if (!raw || raw === "auto") {
    const inferred =
      typeof detectedFamily === "string" ? detectedFamily.trim().toLowerCase() : "";
    return inferred && inferred !== "unknown" ? inferred : fallback;
  }
  return raw;
}

export function getPoolFamilyMap(effectiveProfile) {
  const pools = effectiveProfile?.pools || {};
  const ccConfigured =
    typeof pools.cc?.family === "string" ? pools.cc.family.trim().toLowerCase() : "";
  const ccFamily =
    ccConfigured && ccConfigured !== "auto"
      ? ccConfigured
      : String(effectiveProfile?.detected?.cc?.family || "unknown")
          .trim()
          .toLowerCase() || "unknown";
  const dshRaw = typeof pools.dsh?.family === "string" ? pools.dsh.family.trim().toLowerCase() : "";
  const zcodeRaw =
    typeof pools.zcode?.family === "string" ? pools.zcode.family.trim().toLowerCase() : "";
  const out = {
    cc: ccFamily,
    dsh: dshRaw && dshRaw !== "auto" ? dshRaw : "deepseek",
    zcode: zcodeRaw && zcodeRaw !== "auto" ? zcodeRaw : "glm",
    codex: "openai",
  };
  const acpAgents = effectiveProfile?.acpAgents;
  if (acpAgents && typeof acpAgents === "object" && !Array.isArray(acpAgents)) {
    for (const [id, agent] of Object.entries(acpAgents)) {
      if (!id || !agent || typeof agent !== "object") continue;
      if (agent.enabled === false || agent.disabled === true) continue;
      out[`acp:${id}`] = agent.family || "unknown";
    }
  }
  return out;
}
