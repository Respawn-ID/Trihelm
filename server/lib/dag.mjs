/**
 * Trihelm v1.8.0 — Lightweight Dynamic DAG Orchestration Engine.
 *
 * Pure Node.js, zero external dependencies. The module deliberately accepts its
 * worker/review/worktree/routing collaborators through dependency injection so
 * `index.mjs` can compose it without any circular imports:
 *
 *   - static validation (Kahn cycle check, depth/node/concurrency limits,
 *     parallel same-cwd write safety),
 *   - worker / shell / review execution with safe template interpolation,
 *   - cross-family review backend selection,
 *   - quota/cooldown pause without silent switching,
 *   - atomic checkpoint persistence and local `dag_resume` re-planning.
 */

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { classifyBackendError } from "./errors.mjs";
import { DEFAULT_INLINE_LIMIT, spillLargeOutput } from "./output.mjs";

export const DAG_LIMITS = {
  maxNodes: 20,
  maxDepth: 8,
  maxConcurrency: 4,
  defaultConcurrency: 3,
  maxNodeRetries: 1,
  maxShellTailLines: 30,
};

export const VALID_NODE_KINDS = ["worker", "shell", "review"];

const NODE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DANGEROUS_NODE_IDS = new Set(["__proto__", "prototype", "constructor"]);
const VALID_BACKENDS = new Set(["auto", "dsh", "zcode", "codex"]);
const WORKER_BACKENDS = new Set(["auto", "dsh", "zcode", "codex"]);
const REVIEW_BACKENDS = new Set(["auto", "codex", "dsh", "zcode"]);
const VALID_PERMISSION_POLICIES = new Set(["allow_all", "read_only"]);
const VALID_NODE_STATUSES = new Set([
  "pending",
  "running",
  "completed",
  "failed",
  "paused_quota",
  "blocked",
  "skipped",
  "cancelled",
]);
const TERMINAL_FAILURE_STATUSES = new Set(["failed", "paused_quota", "blocked", "cancelled"]);
const QUOTA_ERROR_KINDS = new Set(["quota_exhausted", "rate_limited", "auth_error"]);
const SUMMARY_LIMIT = 2000;
const ERROR_TAIL_LIMIT = 2000;
const INTERPOLATION_FIELDS = new Set([
  "summary",
  "worktreePath",
  "branch",
  "cwd",
  "status",
  "backend",
  "outputFile",
  "verdict",
  "exitCode",
]);
const RESUME_PATCH_FIELDS = [
  "prompt",
  "backend",
  "model",
  "reasoningEffort",
  "command",
  "argv",
  "allowedPaths",
  "forbiddenPaths",
  "cwd",
  "worktree",
  "dependsOn",
  "taskType",
  "preference",
  "retries",
  "permissionPolicy",
  "timeoutMs",
  "symlinkDirs",
  "copyEnv",
];

const MAX_CAPTURE_CHARS = 1_000_000;
const OUTPUT_TAIL_LINE_CHARS = 2000;

// ---------------------------------------------------------------------------
// Small shared utilities
// ---------------------------------------------------------------------------

function validationError(message) {
  const err = new Error(`Invalid DAG spec: ${message}`);
  err.name = "DagValidationError";
  err.code = "DAG_VALIDATION_ERROR";
  return err;
}

function makeAbortError(message = "DAG execution cancelled") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function isAbortError(value, signal) {
  if (signal?.aborted) return true;
  if (!value || typeof value !== "object") return false;
  if (value.name === "AbortError" || value.code === "ABORT_ERR") return true;
  if (value.errorInfo?.errorKind === "cancelled") return true;
  return false;
}

function truncateText(value, limit) {
  if (typeof value !== "string") return undefined;
  if (value.length <= limit) return value;
  if (limit <= 0) return "";
  if (limit === 1) return "…";
  return `${value.slice(0, limit - 1)}…`;
}

function firstNonEmptyString(values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function asError(value, fallbackMessage = "Node execution failed") {
  if (value instanceof Error) return value;
  if (value && typeof value === "object") {
    const message =
      typeof value.message === "string" && value.message
        ? value.message
        : typeof value.error === "string" && value.error
          ? value.error
          : fallbackMessage;
    const err = new Error(message);
    if (value.errorInfo && typeof value.errorInfo === "object") {
      err.errorInfo = value.errorInfo;
    }
    if (value.cooldownBlocked === true) err.cooldownBlocked = true;
    if (value.reportBeforeFallback === true) err.reportBeforeFallback = true;
    return err;
  }
  return new Error(value == null ? fallbackMessage : String(value));
}

function normalizeBackendName(value) {
  if (typeof value !== "string") return undefined;
  const clean = value.trim().toLowerCase();
  if (!clean) return undefined;
  if (clean === "codex" || clean.startsWith("codex-") || clean.startsWith("codex_")) {
    return "codex";
  }
  if (clean === "dsh" || clean.startsWith("dsh-") || clean.startsWith("dsh_")) return "dsh";
  if (clean === "zcode" || clean.startsWith("zcode-") || clean.startsWith("zcode_")) {
    return "zcode";
  }
  return clean;
}

function backendToolName(backend) {
  const normalized = normalizeBackendName(backend);
  if (normalized === "codex") return "codex_run";
  if (normalized === "dsh") return "dsh_run";
  if (normalized === "zcode") return "zcode_run";
  return "worker_run";
}

function isQuotaLikeInfo(info, extra = {}) {
  if (!info || typeof info !== "object") {
    return Boolean(extra.cooldownBlocked === true || extra.reportBeforeFallback === true);
  }
  if (info.reportBeforeFallback === true) return true;
  if (info.cooldownBlocked === true) return true;
  if (extra.cooldownBlocked === true || extra.reportBeforeFallback === true) return true;
  const kind = String(info.errorKind || "").toLowerCase();
  return QUOTA_ERROR_KINDS.has(kind);
}

function toErrorInfo(err, backend) {
  let info;
  if (err && typeof err === "object" && err.errorInfo && typeof err.errorInfo === "object") {
    info = { ...err.errorInfo };
  } else {
    info = classifyBackendError(err, backendToolName(backend));
  }
  if (err && typeof err === "object") {
    if (err.cooldownBlocked === true) {
      info.cooldownBlocked = true;
      // A cooldown-blocked dispatch is always report-before-fallback, even if
      // the upstream error object only carried the boolean flag.
      info.reportBeforeFallback = true;
      if (!info.errorKind || info.errorKind === "backend_error") {
        info.errorKind = "quota_exhausted";
      }
    }
    if (err.reportBeforeFallback === true) info.reportBeforeFallback = true;
  }
  if (!info.message) {
    info.message = err?.message || String(err || "Unknown error");
  }
  return info;
}

function tailLines(text, maxLines = DAG_LIMITS.maxShellTailLines) {
  if (typeof text !== "string" || text.length === 0) return "";
  const limit =
    Number.isInteger(maxLines) && maxLines > 0
      ? Math.min(maxLines, 500)
      : DAG_LIMITS.maxShellTailLines;
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const selected = lines.slice(-limit).map((line) =>
    line.length > OUTPUT_TAIL_LINE_CHARS
      ? `${line.slice(0, OUTPUT_TAIL_LINE_CHARS - 1)}…`
      : line
  );
  return selected.join("\n");
}

function createBoundedBuffer(limit = MAX_CAPTURE_CHARS) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : MAX_CAPTURE_CHARS;
  let text = "";
  let droppedChars = 0;
  let totalChars = 0;
  return {
    push(chunk) {
      if (typeof chunk !== "string" || chunk.length === 0) return;
      totalChars += chunk.length;
      text += chunk;
      if (text.length > cap) {
        const excess = text.length - cap;
        droppedChars += excess;
        text = text.slice(-cap);
      }
    },
    flush() {
      return { text, droppedChars, totalChars };
    },
  };
}

function extractSpillOutput(result) {
  if (!result) return {};
  if (typeof result === "string") return { outputFile: result };
  if (typeof result !== "object") return {};
  const outputFile =
    typeof result.outputFile === "string"
      ? result.outputFile
      : typeof result.filePath === "string"
        ? result.filePath
        : typeof result.path === "string"
          ? result.path
          : typeof result.file === "string"
            ? result.file
            : null;
  return {
    ...(outputFile ? { outputFile } : {}),
    ...(typeof result.text === "string" ? { text: result.text } : {}),
    ...(result.truncated === true ? { truncated: true } : {}),
  };
}

function compactFindings(findings, maxFindings = 12) {
  if (!Array.isArray(findings) || findings.length === 0) return undefined;
  return findings.slice(0, maxFindings).map((finding) => {
    const safe = finding && typeof finding === "object" ? finding : {};
    return {
      severity: typeof safe.severity === "string" ? safe.severity : "unknown",
      file: typeof safe.file === "string" ? truncateText(safe.file, 500) : "",
      line_start: Number.isInteger(safe.line_start) ? safe.line_start : null,
      line_end: Number.isInteger(safe.line_end) ? safe.line_end : null,
      evidence: typeof safe.evidence === "string" ? truncateText(safe.evidence, 600) : "",
      fix: typeof safe.fix === "string" ? truncateText(safe.fix, 600) : "",
      confidence: typeof safe.confidence === "string" ? safe.confidence : undefined,
      trigger_path:
        typeof safe.trigger_path === "string" ? truncateText(safe.trigger_path, 600) : "",
    };
  });
}

function compactErrorInfo(info) {
  if (!info || typeof info !== "object") return undefined;
  const out = {};
  for (const key of [
    "errorKind",
    "backend",
    "retryable",
    "reportBeforeFallback",
    "cooldownBlocked",
    "cooldownKey",
    "remainingSeconds",
    "expiresAt",
    "upstreamNodeId",
    "pool",
    "model",
  ]) {
    if (info[key] !== undefined) out[key] = info[key];
  }
  if (info.message !== undefined) out.message = truncateText(String(info.message), 2000);
  if (info.hint !== undefined) out.hint = truncateText(String(info.hint), 1000);
  if (info.recommendation && typeof info.recommendation === "object") {
    out.recommendation = {
      ...(info.recommendation.mode !== undefined ? { mode: info.recommendation.mode } : {}),
      ...(info.recommendation.recommendedPool !== undefined
        ? { recommendedPool: info.recommendation.recommendedPool }
        : {}),
      ...(info.recommendation.reason !== undefined
        ? { reason: truncateText(String(info.recommendation.reason), 600) }
        : {}),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Static validation
// ---------------------------------------------------------------------------

function assertNonEmptyPrompt(node, fieldLabel) {
  if (typeof node.prompt !== "string" || !node.prompt.trim()) {
    throw validationError(`${fieldLabel} requires a non-empty string \`prompt\`.`);
  }
}

function validateRetries(node, id) {
  if (node.retries === undefined) return 0;
  if (
    !Number.isInteger(node.retries) ||
    node.retries < 0 ||
    node.retries > DAG_LIMITS.maxNodeRetries
  ) {
    throw validationError(
      `Node "${id}" has invalid \`retries\`; expected an integer between 0 and ${DAG_LIMITS.maxNodeRetries}.`
    );
  }
  return node.retries;
}

function validateOptionalStringArray(value, fieldLabel, id) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw validationError(`Node "${id}" has invalid \`${fieldLabel}\`; expected a non-empty string array.`);
  }
  return [...value];
}

function normalizeNode(rawNode, index, baseCwd) {
  if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) {
    throw validationError(`nodes[${index}] must be an object.`);
  }
  const id = rawNode.id;
  if (typeof id !== "string" || !NODE_ID_RE.test(id)) {
    throw validationError(
      `nodes[${index}] has an invalid id ${JSON.stringify(id)}; expected /^[a-zA-Z0-9._-]{1,64}$/.`
    );
  }
  if (DANGEROUS_NODE_IDS.has(id.toLowerCase())) {
    throw validationError(
      `Node id ${JSON.stringify(id)} is reserved and cannot be used (prototype-pollution guard).`
    );
  }

  const kind = rawNode.kind;
  if (!VALID_NODE_KINDS.includes(kind)) {
    throw validationError(
      `Node "${id}" has invalid kind ${JSON.stringify(kind)}; expected one of ${VALID_NODE_KINDS.join(", ")}.`
    );
  }

  let dependsOn = rawNode.dependsOn;
  if (dependsOn === undefined) {
    dependsOn = [];
  } else if (!Array.isArray(dependsOn)) {
    throw validationError(`Node "${id}" has invalid \`dependsOn\`; expected an array of node ids.`);
  } else {
    for (const dep of dependsOn) {
      if (typeof dep !== "string" || !NODE_ID_RE.test(dep)) {
        throw validationError(`Node "${id}" has invalid dependsOn entry ${JSON.stringify(dep)}.`);
      }
    }
    if (dependsOn.includes(id)) {
      throw validationError(`Node "${id}" cannot depend on itself.`);
    }
    dependsOn = Array.from(new Set(dependsOn));
  }

  if (rawNode.cwd !== undefined) {
    if (typeof rawNode.cwd !== "string" || !rawNode.cwd.trim()) {
      throw validationError(`Node "${id}" has invalid \`cwd\`; expected a non-empty string.`);
    }
  }
  if (rawNode.worktree !== undefined && typeof rawNode.worktree !== "boolean") {
    throw validationError(`Node "${id}" has invalid \`worktree\`; expected a boolean.`);
  }
  if (
    rawNode.permissionPolicy !== undefined &&
    !VALID_PERMISSION_POLICIES.has(rawNode.permissionPolicy)
  ) {
    throw validationError(
      `Node "${id}" has invalid \`permissionPolicy\` ${JSON.stringify(
        rawNode.permissionPolicy
      )}; expected "allow_all" or "read_only".`
    );
  }

  const retries = validateRetries(rawNode, id);
  const normalized = {
    ...rawNode,
    id,
    kind,
    dependsOn,
    resolvedCwd: path.resolve(baseCwd, typeof rawNode.cwd === "string" ? rawNode.cwd : "."),
  };
  // Preserve whether the caller supplied cwd so shell/review can inherit an
  // upstream worktree; `resolvedCwd` is only the fallback effective cwd.
  if (rawNode.cwd === undefined) delete normalized.cwd;

  if (kind === "worker") {
    assertNonEmptyPrompt(rawNode, `Worker node "${id}"`);
    const backend = rawNode.backend === undefined ? "auto" : rawNode.backend;
    if (typeof backend !== "string" || !WORKER_BACKENDS.has(backend)) {
      throw validationError(
        `Worker node "${id}" has invalid \`backend\` ${JSON.stringify(backend)}; expected auto, dsh, zcode, or codex.`
      );
    }
    const permissionPolicy =
      rawNode.permissionPolicy === undefined ? "allow_all" : rawNode.permissionPolicy;
    normalized.backend = backend;
    normalized.permissionPolicy = permissionPolicy;
    normalized.retries = retries;
  } else if (kind === "shell") {
    const hasCommand =
      typeof rawNode.command === "string" && rawNode.command.trim().length > 0;
    if (rawNode.command !== undefined && typeof rawNode.command !== "string") {
      throw validationError(`Shell node "${id}" has invalid \`command\`; expected a string.`);
    }
    if (rawNode.argv !== undefined && !Array.isArray(rawNode.argv)) {
      throw validationError(`Shell node "${id}" has invalid \`argv\`; expected a string array.`);
    }
    if (Array.isArray(rawNode.argv)) {
      if (rawNode.argv.some((item) => typeof item !== "string" || !item.trim())) {
        throw validationError(
          `Shell node "${id}" has invalid \`argv\`; expected non-empty strings.`
        );
      }
    }
    const hasArgv = Array.isArray(rawNode.argv) && rawNode.argv.length > 0;
    if (!hasCommand && !hasArgv) {
      throw validationError(`Shell node "${id}" requires either a non-empty \`command\` or \`argv\`.`);
    }
    if (Array.isArray(rawNode.argv)) normalized.argv = [...rawNode.argv];
    if (rawNode.timeoutMs !== undefined) {
      if (!Number.isInteger(rawNode.timeoutMs) || rawNode.timeoutMs <= 0) {
        throw validationError(`Shell node "${id}" has invalid \`timeoutMs\`; expected a positive integer.`);
      }
    }
    normalized.retries = retries;
  } else if (kind === "review") {
    assertNonEmptyPrompt(rawNode, `Review node "${id}"`);
    const backend = rawNode.backend === undefined ? "auto" : rawNode.backend;
    if (typeof backend !== "string" || !REVIEW_BACKENDS.has(backend)) {
      throw validationError(
        `Review node "${id}" has invalid \`backend\` ${JSON.stringify(backend)}; expected auto, codex, dsh, or zcode.`
      );
    }
    normalized.backend = backend;
    normalized.retries = retries;
  }

  // Preserve array fields without sharing the caller's mutable arrays.
  for (const field of ["allowedPaths", "forbiddenPaths", "symlinkDirs"]) {
    if (Array.isArray(normalized[field])) normalized[field] = [...normalized[field]];
  }
  return normalized;
}

function findCycleNodes(nodes) {
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const state = new Map();
  const stack = [];
  const cycleNodes = new Set();

  const visit = (id) => {
    const current = state.get(id) || 0;
    if (current === 1) {
      const start = stack.indexOf(id);
      if (start !== -1) {
        for (let i = start; i < stack.length; i += 1) cycleNodes.add(stack[i]);
      }
      return;
    }
    if (current === 2) return;
    state.set(id, 1);
    stack.push(id);
    const node = nodeMap.get(id);
    for (const dep of node?.dependsOn || []) {
      if (nodeMap.has(dep)) visit(dep);
    }
    stack.pop();
    state.set(id, 2);
  };

  for (const node of nodes) {
    if (!state.get(node.id)) visit(node.id);
  }
  return Array.from(cycleNodes);
}

/**
 * Validate and normalize a DAG spec.
 *
 * Returns `{ nodes, nodeMap, topoOrder, depth, concurrentWriteNodeIds }`.
 */
export function validateDagSpec(spec, { defaultCwd } = {}) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw validationError("spec must be an object with a `nodes` array.");
  }
  if (!Array.isArray(spec.nodes) || spec.nodes.length === 0) {
    throw validationError("`nodes` must be a non-empty array.");
  }
  if (spec.nodes.length > DAG_LIMITS.maxNodes) {
    throw validationError(
      `DAG has ${spec.nodes.length} nodes but the maximum is ${DAG_LIMITS.maxNodes}.`
    );
  }
  if (spec.autoWorktree !== undefined && typeof spec.autoWorktree !== "boolean") {
    throw validationError("`autoWorktree` must be a boolean.");
  }
  if (spec.maxConcurrency !== undefined) {
    if (!Number.isInteger(spec.maxConcurrency) || spec.maxConcurrency < 1) {
      throw validationError("`maxConcurrency` must be a positive integer.");
    }
  }
  if (spec.defaultCwd !== undefined) {
    if (typeof spec.defaultCwd !== "string" || !spec.defaultCwd.trim()) {
      throw validationError("`defaultCwd` must be a non-empty string.");
    }
  }

  const baseCwd = path.resolve(
    typeof defaultCwd === "string" && defaultCwd.trim()
      ? defaultCwd
      : typeof spec.defaultCwd === "string" && spec.defaultCwd.trim()
        ? spec.defaultCwd
        : process.cwd()
  );

  const nodes = Array.from(spec.nodes, (node, index) => normalizeNode(node, index, baseCwd));

  const nodeMap = {};
  for (const node of nodes) {
    if (Object.prototype.hasOwnProperty.call(nodeMap, node.id)) {
      throw validationError(`Duplicate node id "${node.id}".`);
    }
    nodeMap[node.id] = node;
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!Object.prototype.hasOwnProperty.call(nodeMap, dep)) {
        throw validationError(`Node "${node.id}" depends on unknown node "${dep}".`);
      }
    }
  }

  // Kahn's algorithm with a stable original-order ready queue.
  const indexById = new Map(nodes.map((node, index) => [node.id, index]));
  const indegree = new Map(nodes.map((node) => [node.id, node.dependsOn.length]));
  const dependents = new Map(nodes.map((node) => [node.id, []]));
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      dependents.get(dep).push(node.id);
    }
  }

  const ready = nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
  const topoOrder = [];
  while (ready.length > 0) {
    ready.sort((a, b) => indexById.get(a) - indexById.get(b));
    const id = ready.shift();
    topoOrder.push(id);
    for (const dependent of dependents.get(id)) {
      const next = indegree.get(dependent) - 1;
      indegree.set(dependent, next);
      if (next === 0) ready.push(dependent);
    }
  }

  if (topoOrder.length !== nodes.length) {
    const cycleNodes = findCycleNodes(nodes);
    const involved = cycleNodes.length > 0 ? cycleNodes : nodes.map((node) => node.id);
    throw validationError(
      `DAG contains a cycle involving node(s): ${involved.join(", ")}. Remove the circular dependsOn edge(s).`
    );
  }

  const depthById = new Map();
  let depth = 0;
  for (const id of topoOrder) {
    const node = nodeMap[id];
    let nodeDepth = 1;
    for (const dep of node.dependsOn) {
      nodeDepth = Math.max(nodeDepth, (depthById.get(dep) || 0) + 1);
    }
    depthById.set(id, nodeDepth);
    depth = Math.max(depth, nodeDepth);
  }
  if (depth > DAG_LIMITS.maxDepth) {
    throw validationError(
      `DAG dependency depth is ${depth} nodes, exceeding the maximum of ${DAG_LIMITS.maxDepth}.`
    );
  }

  // Reachability: ancestors.get(id) contains every transitive dependency of id.
  const ancestors = new Map();
  for (const id of topoOrder) {
    const node = nodeMap[id];
    const set = new Set();
    for (const dep of node.dependsOn) {
      set.add(dep);
      const transitive = ancestors.get(dep);
      if (transitive) for (const ancestor of transitive) set.add(ancestor);
    }
    ancestors.set(id, set);
  }
  const isAncestor = (ancestorId, nodeId) => {
    const set = ancestors.get(nodeId);
    return Boolean(set && set.has(ancestorId));
  };

  const writers = nodes.filter(
    (node) => node.kind === "worker" && node.permissionPolicy !== "read_only"
  );
  const concurrentWriteNodeIds = new Set();
  for (let i = 0; i < writers.length; i += 1) {
    for (let j = i + 1; j < writers.length; j += 1) {
      const a = writers[i];
      const b = writers[j];
      if (isAncestor(a.id, b.id) || isAncestor(b.id, a.id)) continue;
      concurrentWriteNodeIds.add(a.id);
      concurrentWriteNodeIds.add(b.id);
      if (spec.autoWorktree === true) continue;
      if (a.resolvedCwd !== b.resolvedCwd) continue;
      if (a.worktree === true || b.worktree === true) continue;
      throw validationError(
        `Concurrent write nodes "${a.id}" and "${b.id}" share cwd "${a.resolvedCwd}" without an ordering edge. ` +
          `Add a dependsOn edge to serialize them, set worktree: true on one or both nodes, or enable ` +
          `spec.autoWorktree: true so each concurrent writer runs in its own worktree.`
      );
    }
  }

  return {
    nodes,
    nodeMap,
    topoOrder,
    depth,
    concurrentWriteNodeIds: topoOrder.filter((id) => concurrentWriteNodeIds.has(id)),
  };
}

// ---------------------------------------------------------------------------
// Template interpolation
// ---------------------------------------------------------------------------

function lookupResult(results, id) {
  if (!results) return undefined;
  if (results instanceof Map) return results.get(id);
  if (Array.isArray(results)) {
    return results.find((entry) => entry && typeof entry === "object" && entry.id === id);
  }
  if (typeof results !== "object") return undefined;
  if (!Object.prototype.hasOwnProperty.call(results, id)) return undefined;
  return results[id];
}

function extractInterpolationValue(result, field) {
  switch (field) {
    case "summary": {
      const value =
        result.summary ??
        result.parsedVerdict?.summary ??
        result.finalResponse ??
        result.response ??
        result.review ??
        result.text;
      return typeof value === "string" ? truncateText(value, SUMMARY_LIMIT) : undefined;
    }
    case "worktreePath":
      return typeof result.worktreePath === "string" ? result.worktreePath : undefined;
    case "branch":
      return typeof result.branch === "string" ? result.branch : undefined;
    case "cwd":
      return typeof result.cwd === "string" ? result.cwd : undefined;
    case "status":
      return typeof result.status === "string" ? result.status : undefined;
    case "backend":
      return typeof result.backend === "string" ? result.backend : undefined;
    case "outputFile":
      return typeof result.outputFile === "string" ? result.outputFile : undefined;
    case "verdict": {
      const value =
        typeof result.verdict === "string"
          ? result.verdict
          : result.parsedVerdict?.verdict || result.verdict?.verdict;
      return typeof value === "string" ? value : undefined;
    }
    case "exitCode":
      return Number.isInteger(result.exitCode) ? String(result.exitCode) : undefined;
    default:
      return undefined;
  }
}

/**
 * Replace `{{nodes.<id>.<field>}}` placeholders using only completed node
 * results. Unknown ids/fields and malformed placeholders are left untouched.
 * No eval, no unbounded regex, and summaries are capped at 2000 chars.
 */
export function interpolateNodeTemplate(text, completedNodeResults) {
  if (typeof text !== "string" || text.length === 0 || !text.includes("{{nodes.")) {
    return text;
  }

  let output = "";
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("{{nodes.", cursor);
    if (start === -1) {
      output += text.slice(cursor);
      break;
    }
    output += text.slice(cursor, start);
    // Bound the search window so hostile input like "{{nodes." repeated many
    // times can never force quadratic scanning.
    const searchFrom = start + "{{nodes.".length;
    const searchTo = Math.min(text.length, start + 244);
    const relativeEnd = text.slice(searchFrom, searchTo).indexOf("}}");
    const end = relativeEnd === -1 ? -1 : searchFrom + relativeEnd;
    if (end === -1) {
      output += text.slice(start, start + 2);
      cursor = start + 2;
      continue;
    }

    const token = text.slice(start + 2, end);
    const rest = token.startsWith("nodes.") ? token.slice("nodes.".length) : "";
    const lastDot = rest.lastIndexOf(".");
    const id = lastDot > 0 ? rest.slice(0, lastDot) : "";
    const field = lastDot > 0 ? rest.slice(lastDot + 1) : "";
    const result = lookupResult(completedNodeResults, id);

    if (
      !id ||
      !field ||
      !NODE_ID_RE.test(id) ||
      !INTERPOLATION_FIELDS.has(field) ||
      !result ||
      (result.status !== undefined && result.status !== "completed")
    ) {
      output += text.slice(start, end + 2);
      cursor = end + 2;
      continue;
    }

    const value = extractInterpolationValue(result, field);
    if (value === undefined || value === null) {
      output += text.slice(start, end + 2);
    } else {
      output += field === "summary" ? truncateText(String(value), SUMMARY_LIMIT) : String(value);
    }
    cursor = end + 2;
  }
  return output;
}

// ---------------------------------------------------------------------------
// Cross-family review selection
// ---------------------------------------------------------------------------

/**
 * Pick a review backend from a different model family than the upstream workers.
 * `sameFamilyFallback` is surfaced both at the top level and in `metadata`.
 */
export function selectCrossFamilyReviewBackend({
  upstreamBackends = [],
  availableBackends = { codex: true, dsh: true, zcode: true },
  preferredFallback = "codex",
} = {}) {
  const availableSource = availableBackends && typeof availableBackends === "object"
    ? availableBackends
    : { codex: true, dsh: true, zcode: true };
  const available = {
    codex: availableSource.codex === true,
    dsh: availableSource.dsh === true,
    zcode: availableSource.zcode === true,
  };
  const availableNames = ["codex", "dsh", "zcode"].filter((name) => available[name]);
  const used = new Set(
    (Array.isArray(upstreamBackends) ? upstreamBackends : [])
      .map((value) =>
        normalizeBackendName(
          typeof value === "string"
            ? value
            : value?.backend || value?.poolId || value?.pool || value?.model
        )
      )
      .filter(Boolean)
  );
  const usedCodex = used.has("codex");
  const usedDsh = used.has("dsh");
  const usedZcode = used.has("zcode");
  const preferred = normalizeBackendName(preferredFallback) || "codex";
  const codexChoice = () => ({
    backend: "codex",
    model: "gpt-6.2-sol",
    reasoningEffort: "medium",
  });
  const fallbackResult = (backend, reason) => ({
    backend,
    sameFamilyFallback: true,
    metadata: { sameFamilyFallback: true, reason },
  });
  const preferredNonCodex = () => {
    if (preferred === "dsh" && available.dsh) return "dsh";
    if (preferred === "zcode" && available.zcode) return "zcode";
    if (available.dsh) return "dsh";
    if (available.zcode) return "zcode";
    return null;
  };

  if (usedCodex) {
    const nonCodex = preferredNonCodex();
    if (nonCodex) return { backend: nonCodex };
    if (available.codex) {
      return fallbackResult(
        "codex",
        "Only the Codex family is available for the review; report this same-family fallback."
      );
    }
  } else if (usedDsh || usedZcode) {
    if (available.codex) return codexChoice();
    if (usedDsh && available.zcode) return { backend: "zcode" };
    if (usedZcode && available.dsh) return { backend: "dsh" };
  } else if (available[preferred]) {
    return { backend: preferred };
  } else if (preferred !== "codex" && available.codex) {
    return { backend: "codex" };
  } else if (preferred !== "dsh" && available.dsh) {
    return { backend: "dsh" };
  } else if (preferred !== "zcode" && available.zcode) {
    return { backend: "zcode" };
  }

  if (availableNames.length === 0) {
    return {
      backend: null,
      unavailable: true,
      reason: "No review backend is currently available (all pools unavailable or in cooldown).",
    };
  }

  const only = availableNames[0];
  return fallbackResult(
    only,
    `Only the ${only} family is available; the review cannot use a different model family.`
  );
}

// ---------------------------------------------------------------------------
// Deterministic shell execution
// ---------------------------------------------------------------------------

function resolveSpillFunction(spillOutput) {
  if (typeof spillOutput === "function") return spillOutput;
  if (spillOutput && typeof spillOutput.spill === "function") {
    return spillOutput.spill.bind(spillOutput);
  }
  return null;
}

/**
 * Run one local shell node.
 *
 * `argv` is spawned directly with `shell: false`; `command` is executed through
 * the platform shell. Output is captured in bounded memory; oversized output is
 * optionally spilled through `spillOutput`. On timeout/abort the child process
 * group receives SIGTERM followed by SIGKILL.
 *
 * Returns `{ ok, exitCode, durationMs, outputTail, ...(outputFile), truncated }`.
 */
export async function runShellNode({
  command,
  argv,
  cwd,
  timeoutMs = 120_000,
  signal,
  maxTailLines = DAG_LIMITS.maxShellTailLines,
  spillOutput,
  jobsDir,
  maxCaptureChars = MAX_CAPTURE_CHARS,
  spillThreshold = DEFAULT_INLINE_LIMIT,
} = {}) {
  const hasArgv = Array.isArray(argv) && argv.length > 0;
  const hasCommand = typeof command === "string" && command.trim().length > 0;
  if (!hasArgv && !hasCommand) {
    throw new Error("runShellNode requires a non-empty `command` string or `argv` array.");
  }
  if (hasArgv && argv.some((item) => typeof item !== "string")) {
    throw new Error("runShellNode `argv` entries must be strings.");
  }

  if (signal?.aborted) {
    return {
      ok: false,
      exitCode: 130,
      durationMs: 0,
      outputTail: "",
      stdoutTail: "",
      stderrTail: "",
      truncated: false,
      aborted: true,
    };
  }

  const startedAt = Date.now();
  const effectiveCwd = typeof cwd === "string" && cwd ? cwd : process.cwd();
  const effectiveTimeout =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.floor(Number(timeoutMs))
      : 120_000;
  const effectiveTailLines =
    Number.isInteger(maxTailLines) && maxTailLines > 0
      ? Math.min(maxTailLines, 500)
      : DAG_LIMITS.maxShellTailLines;
  const useProcessGroup = process.platform !== "win32";

  const spawnCommand = hasArgv ? argv[0] : command;
  const spawnArgs = hasArgv ? argv.slice(1) : [];
  const spawnOptions = {
    cwd: effectiveCwd,
    shell: hasArgv ? false : true,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: useProcessGroup,
    env: process.env,
  };

  const captured = createBoundedBuffer(maxCaptureChars);
  const stdoutCaptured = createBoundedBuffer(maxCaptureChars);
  const stderrCaptured = createBoundedBuffer(maxCaptureChars);
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");

  let child;
  try {
    child = spawn(spawnCommand, spawnArgs, spawnOptions);
  } catch (err) {
    return {
      ok: false,
      exitCode: 127,
      durationMs: Math.max(0, Date.now() - startedAt),
      outputTail: tailLines(err?.message || String(err), effectiveTailLines),
      stdoutTail: "",
      stderrTail: "",
      truncated: false,
      error: err?.message || String(err),
    };
  }

  const raw = await new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let spawnError = null;
    let killTimer = null;
    let timeoutTimer = null;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const flushDecoders = () => {
      const stdoutRest = stdoutDecoder.end();
      const stderrRest = stderrDecoder.end();
      if (stdoutRest) {
        stdoutCaptured.push(stdoutRest);
        captured.push(stdoutRest);
      }
      if (stderrRest) {
        stderrCaptured.push(stderrRest);
        captured.push(stderrRest);
      }
    };

    const signalChild = (signalName) => {
      if (!child) return;
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, signalName);
          return;
        } catch {
          // Fall through to child.kill below (process may not be a group leader).
        }
      }
      try {
        child.kill(signalName);
      } catch {
        // Already exited.
      }
    };

    const terminate = () => {
      signalChild("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null;
          signalChild("SIGKILL");
        }, 250);
        if (typeof killTimer.unref === "function") killTimer.unref();
      }
    };

    function onAbort() {
      if (settled) return;
      aborted = true;
      terminate();
    }

    const settle = (code, exitSignal, error) => {
      if (settled) return;
      settled = true;
      flushDecoders();
      cleanup();
      const snapshot = captured.flush();
      const stdoutSnapshot = stdoutCaptured.flush();
      const stderrSnapshot = stderrCaptured.flush();
      let exitCode = code;
      if (timedOut) exitCode = 124;
      else if (aborted) exitCode = 130;
      else if (error) exitCode = 127;
      resolve({
        ...snapshot,
        stdoutText: stdoutSnapshot.text,
        stderrText: stderrSnapshot.text,
        code: typeof code === "number" ? code : null,
        exitSignal: exitSignal || null,
        exitCode,
        timedOut,
        aborted,
        spawnError: error ? error.message || String(error) : null,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    };

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminate();
    }, effectiveTimeout);

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      // Close the tiny race between the pre-spawn check and listener install.
      if (signal.aborted) onAbort();
    }

    child.stdout.on("data", (chunk) => {
      const text = stdoutDecoder.write(chunk);
      if (text) {
        stdoutCaptured.push(text);
        captured.push(text);
      }
    });
    child.stderr.on("data", (chunk) => {
      const text = stderrDecoder.write(chunk);
      if (text) {
        stderrCaptured.push(text);
        captured.push(text);
      }
    });
    child.on("error", (err) => {
      spawnError = err;
      settle(null, null, err);
    });
    child.on("close", (code, exitSignal) => {
      if (spawnError) settle(null, null, spawnError);
      else settle(code, exitSignal, null);
    });
  });

  const spillFn =
    resolveSpillFunction(spillOutput) ||
    (typeof jobsDir === "string" && jobsDir
      ? (text, options = {}) =>
          spillLargeOutput(text, {
            jobsDir,
            prefix: options.prefix || "dag-shell",
            inlineLimit: options.inlineLimit || spillThreshold,
          })
      : null);
  let outputFile;
  let spillTruncated = false;
  if (spillFn && (raw.text.length > spillThreshold || raw.droppedChars > 0)) {
    try {
      const spillResult = await spillFn(raw.text, {
        cwd: effectiveCwd,
        jobsDir,
        prefix: "dag-shell",
        maxTailLines: effectiveTailLines,
        inlineLimit: spillThreshold,
      });
      const extracted = extractSpillOutput(spillResult);
      if (extracted.outputFile) outputFile = extracted.outputFile;
      if (extracted.truncated) spillTruncated = true;
    } catch {
      // A spill failure must never mask the command result.
    }
  }

  const outputTail = tailLines(
    raw.text || (raw.spawnError ? raw.spawnError : ""),
    effectiveTailLines
  );
  const result = {
    ok: raw.exitCode === 0 && !raw.timedOut && !raw.aborted && !raw.spawnError,
    exitCode: raw.exitCode,
    durationMs: raw.durationMs,
    outputTail,
    stdoutTail: tailLines(raw.stdoutText, effectiveTailLines),
    stderrTail: tailLines(raw.stderrText || (raw.spawnError ? raw.spawnError : ""), effectiveTailLines),
    truncated: raw.droppedChars > 0 || Boolean(outputFile) || spillTruncated,
    ...(outputFile ? { outputFile } : {}),
    ...(raw.timedOut ? { timedOut: true } : {}),
    ...(raw.aborted ? { aborted: true } : {}),
    ...(raw.spawnError ? { error: raw.spawnError } : {}),
    ...(raw.exitSignal ? { exitSignal: raw.exitSignal } : {}),
  };
  return result;
}

// ---------------------------------------------------------------------------
// DAG executor
// ---------------------------------------------------------------------------

function isoFrom(nowFn) {
  return new Date(nowFn()).toISOString();
}

function normalizeRecommendation(raw) {
  if (typeof raw === "string") {
    return { backend: raw, unavailable: false };
  }
  if (!raw || typeof raw !== "object") {
    return { backend: null, unavailable: true, reason: "Worker pool recommender returned no recommendation." };
  }
  const nested =
    raw.recommendation && typeof raw.recommendation === "object" ? raw.recommendation : {};
  const merged = { ...raw, ...nested };
  const toolBackend =
    typeof merged.recommendedTool === "string"
      ? normalizeBackendName(merged.recommendedTool.replace(/_run$/i, ""))
      : undefined;
  const backend =
    merged.recommendedPool ??
    merged.recommendedBackend ??
    merged.backend ??
    merged.poolId ??
    merged.pool ??
    toolBackend ??
    null;
  const mode = merged.mode || (merged.unavailable === true ? "unavailable" : undefined);
  const unavailable =
    merged.unavailable === true ||
    merged.available === false ||
    mode === "unavailable" ||
    !backend;
  return {
    backend: backend ? normalizeBackendName(backend) || backend : null,
    model: merged.model || merged.recommendedModel || merged.selectedModel,
    reasoningEffort: merged.reasoningEffort || merged.effort,
    poolId: merged.poolId || merged.recommendedPool || backend || undefined,
    mode,
    reason: merged.reason || merged.message,
    unavailable,
    raw,
  };
}

function detectResultFailure(result, backend) {
  if (!result || typeof result !== "object") return null;
  if (result.__dagAborted === true) return { aborted: true };

  const info =
    result.errorInfo && typeof result.errorInfo === "object" ? result.errorInfo : undefined;
  const cooldownBlocked = result.cooldownBlocked === true || info?.cooldownBlocked === true;

  if (
    result.status === "cancelled" ||
    result.cancelled === true ||
    result.aborted === true ||
    String(result.errorKind || "").toLowerCase() === "cancelled"
  ) {
    return { aborted: true };
  }

  const resultKind = String(result.errorKind || "").toLowerCase();
  if (
    result.status === "paused_quota" ||
    result.pausedQuota === true ||
    result.reportBeforeFallback === true ||
    QUOTA_ERROR_KINDS.has(resultKind) ||
    cooldownBlocked ||
    isQuotaLikeInfo(info, { cooldownBlocked, reportBeforeFallback: result.reportBeforeFallback })
  ) {
    const pauseInfo = info
      ? { ...info }
      : toErrorInfo(result.error || result.message, backend);
    if (QUOTA_ERROR_KINDS.has(resultKind)) {
      pauseInfo.errorKind = resultKind;
      pauseInfo.reportBeforeFallback = true;
    }
    if (cooldownBlocked) {
      pauseInfo.cooldownBlocked = true;
      pauseInfo.reportBeforeFallback = true;
      if (!pauseInfo.errorKind || pauseInfo.errorKind === "backend_error") {
        pauseInfo.errorKind = "quota_exhausted";
      }
    }
    return { pause: true, info: pauseInfo };
  }

  if (
    result.ok === false ||
    result.status === "failed" ||
    (Number.isInteger(result.exitCode) && result.exitCode !== 0 && result.ok !== true)
  ) {
    return {
      error: asError(
        result.error || result.message,
        Number.isInteger(result.exitCode) && result.exitCode !== 0
          ? `Node exited with code ${result.exitCode}.`
          : `Node failed (${result.status || "ok:false"}).`
      ),
      info,
    };
  }

  if (info && result.ok !== true && result.status !== "completed") {
    return {
      error: asError(result.error || result.message || info.message, "Node returned an errorInfo."),
      info,
    };
  }

  if (
    result.error !== undefined &&
    result.error !== null &&
    !Array.isArray(result.error)
  ) {
    return { error: asError(result.error), info };
  }

  return null;
}

export class DagExecutor {
  constructor(options = {}) {
    this.dagsDir = options.dagsDir
      ? path.resolve(String(options.dagsDir))
      : path.resolve(process.cwd(), ".trihelm-dags");
    this.executeWorker =
      typeof options.executeWorker === "function" ? options.executeWorker : null;
    this.executeReview =
      typeof options.executeReview === "function" ? options.executeReview : null;
    this.executeShell =
      typeof options.executeShell === "function" ? options.executeShell : runShellNode;
    this.recommendPool =
      typeof options.recommendPool === "function" ? options.recommendPool : null;
    this.createWorktree =
      typeof options.createWorktree === "function" ? options.createWorktree : null;
    this.spillOutput =
      typeof options.spillOutput === "function" ? options.spillOutput : spillLargeOutput;
    this.isBackendAvailable =
      typeof options.isBackendAvailable === "function"
        ? options.isBackendAvailable
        : () => true;
    this.now = typeof options.now === "function" ? options.now : Date.now;
  }

  // -- checkpoint helpers ---------------------------------------------------

  checkpointPath(dagId) {
    const clean = typeof dagId === "string" ? dagId.trim() : "";
    if (
      !clean ||
      clean.length > 160 ||
      clean.includes("..") ||
      !/^[a-zA-Z0-9._-]+$/.test(clean)
    ) {
      throw new Error(`Invalid DAG id ${JSON.stringify(dagId)}.`);
    }
    const stem = clean.startsWith("dag-") ? clean : `dag-${clean}`;
    return path.join(this.dagsDir, `${stem}.json`);
  }

  loadCheckpoint(dagId) {
    const file = this.checkpointPath(dagId);
    if (!fs.existsSync(file)) {
      throw new Error(`DAG checkpoint not found: ${file}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      throw new Error(`DAG checkpoint is not valid JSON (${file}): ${err.message}`);
    }
    if (!parsed || typeof parsed !== "object" || !parsed.spec || !parsed.dagId) {
      throw new Error(`DAG checkpoint is missing required fields (${file}).`);
    }
    return parsed;
  }

  _persist(state) {
    fs.mkdirSync(this.dagsDir, { recursive: true });
    const file = this.checkpointPath(state.dagId);
    const tmp = `${file}.tmp`;
    state.updatedAt = isoFrom(this.now);
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmp, file);
    return file;
  }

  _isoNow() {
    return isoFrom(this.now);
  }

  _durationSince(isoTimestamp) {
    const started = Date.parse(isoTimestamp);
    if (!Number.isFinite(started)) return 0;
    return Math.max(0, this.now() - started);
  }

  _nodeSpec(state, id) {
    return (state.spec?.nodes || []).find((node) => node.id === id);
  }

  _emit(onProgress, event) {
    if (typeof onProgress !== "function") return;
    try {
      const maybePromise = onProgress(event);
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {});
      }
    } catch {
      // Progress observers must never break execution.
    }
  }

  _createState(dagId, spec, validation) {
    const timestamp = this._isoNow();
    const nodes = {};
    for (const node of validation.nodes) {
      nodes[node.id] = this._initStateNode(node);
    }
    return {
      version: 1,
      dagId,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: "pending",
      preference: spec.preference || "balanced",
      failFast: spec.failFast === true,
      maxConcurrency: this._effectiveConcurrency(spec),
      depth: validation.depth,
      topoOrder: [...validation.topoOrder],
      concurrentWriteNodeIds: [...validation.concurrentWriteNodeIds],
      createdWorktrees: [],
      cancelled: false,
      spec: { ...spec, nodes: validation.nodes },
      nodes,
    };
  }

  _initStateNode(node) {
    return {
      id: node.id,
      kind: node.kind,
      status: "pending",
      dependsOn: [...(node.dependsOn || [])],
      attempts: 0,
      durationMs: 0,
      ...(node.backend !== undefined ? { backend: node.backend } : {}),
      ...(node.model !== undefined ? { model: node.model } : {}),
      cwd: node.resolvedCwd,
      reportBeforeFallback: false,
    };
  }

  _effectiveConcurrency(spec) {
    const requested =
      Number.isInteger(spec?.maxConcurrency) && spec.maxConcurrency > 0
        ? spec.maxConcurrency
        : DAG_LIMITS.defaultConcurrency;
    return Math.max(1, Math.min(requested, DAG_LIMITS.maxConcurrency));
  }

  // -- main entry points ----------------------------------------------------

  async run(spec, { signal, onProgress, failFast } = {}) {
    const dagId = `dag-${Math.floor(this.now())}-${crypto.randomBytes(4).toString("hex")}`;
    const providedDefaultCwd = spec?.defaultCwd;
    const baseCwd =
      typeof providedDefaultCwd === "string" && providedDefaultCwd.trim()
        ? path.resolve(providedDefaultCwd)
        : process.cwd();
    const validation = validateDagSpec(spec, { defaultCwd: baseCwd });
    // Persist the resolved base cwd so a later dag_resume in another process
    // resolves relative node cwds exactly like the original run.
    const storedSpec = { ...spec, defaultCwd: baseCwd, nodes: validation.nodes };
    const state = this._createState(dagId, storedSpec, validation);
    state.status = "running";
    this._persist(state);
    const startedAt = this.now();
    return this._executeState(state, {
      signal,
      onProgress,
      failFast: failFast === undefined ? spec?.failFast === true : Boolean(failFast),
      startedAt,
    });
  }

  async resume(dagId, resumeOptions = {}, { signal, onProgress } = {}) {
    const state = this.loadCheckpoint(dagId);
    if (!state.spec || !Array.isArray(state.spec.nodes)) {
      throw new Error(`DAG checkpoint ${dagId} has no node spec to resume.`);
    }
    if (!state.nodes || typeof state.nodes !== "object") state.nodes = {};

    const spec = { ...state.spec, nodes: state.spec.nodes.map((node) => ({ ...node })) };
    // An explicit resume preference applies to every auto-routed node that is
    // still pending, without mutating completed-node history.
    if (typeof resumeOptions.preference === "string" && resumeOptions.preference.trim()) {
      spec.preference = resumeOptions.preference.trim().toLowerCase();
    }
    if (Number.isInteger(resumeOptions.maxConcurrency) && resumeOptions.maxConcurrency > 0) {
      spec.maxConcurrency = resumeOptions.maxConcurrency;
    }
    const nodeById = new Map(spec.nodes.map((node) => [node.id, node]));
    const warnings = [];

    // 1) Patch existing nodes. Completed nodes are immutable unless forceRerun.
    const patchNodes = Array.isArray(resumeOptions.patchNodes) ? resumeOptions.patchNodes : [];
    for (const patch of patchNodes) {
      if (!patch || typeof patch !== "object" || typeof patch.id !== "string") {
        throw new Error("`patchNodes` entries must be objects with a string `id`.");
      }
      const target = nodeById.get(patch.id);
      if (!target) throw new Error(`Cannot patch unknown node "${patch.id}".`);
      const nodeState = state.nodes[patch.id];
      const forceRerun = patch.forceRerun === true || resumeOptions.forceRerun === true;
      if (nodeState?.status === "completed" && !forceRerun) {
        warnings.push(
          `Ignored patch for completed node "${patch.id}" (pass forceRerun: true to rerun it).`
        );
        continue;
      }
      for (const field of RESUME_PATCH_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(patch, field)) {
          if (patch[field] === undefined) continue;
          target[field] = Array.isArray(patch[field]) ? [...patch[field]] : patch[field];
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, "cwd") && patch.cwd == null) {
        delete target.cwd;
      }
      target.id = patch.id;
      this._resetNodeForRun(state, target, { resetAttempts: true, keepWorktree: true });
    }

    // 2) Append new nodes. Full validation happens after re-planning mutations.
    const addNodes = Array.isArray(resumeOptions.addNodes) ? resumeOptions.addNodes : [];
    for (const added of addNodes) {
      if (!added || typeof added !== "object" || typeof added.id !== "string") {
        throw new Error("`addNodes` entries must be node objects with a string `id`.");
      }
      if (nodeById.has(added.id)) {
        throw new Error(`Cannot add node "${added.id}"; the id already exists.`);
      }
      const copy = { ...added };
      if (Array.isArray(copy.dependsOn)) copy.dependsOn = [...copy.dependsOn];
      spec.nodes.push(copy);
      nodeById.set(copy.id, copy);
    }

    // 3) Rewire dependencies (supports inserting a fix node between nodes).
    const rewires = Array.isArray(resumeOptions.rewireDependencies)
      ? resumeOptions.rewireDependencies
      : [];
    for (const rewire of rewires) {
      if (!rewire || typeof rewire !== "object" || typeof rewire.nodeId !== "string") {
        throw new Error("`rewireDependencies` entries must be objects with a string `nodeId`.");
      }
      const target = nodeById.get(rewire.nodeId);
      if (!target) throw new Error(`Cannot rewire unknown node "${rewire.nodeId}".`);
      if (!Array.isArray(rewire.dependsOn)) {
        throw new Error(`rewireDependencies for "${rewire.nodeId}" requires a \`dependsOn\` array.`);
      }
      target.dependsOn = [...rewire.dependsOn];
    }

    // 4) Skip confirmed false-positive nodes before retryFailed resets statuses.
    const skipIds = new Set(
      (Array.isArray(resumeOptions.skipNodes) ? resumeOptions.skipNodes : []).filter(
        (id) => typeof id === "string"
      )
    );
    for (const id of skipIds) {
      const nodeSpec = nodeById.get(id);
      if (!nodeSpec) throw new Error(`Cannot skip unknown node "${id}".`);
      const existing = state.nodes[id] || this._initStateNode(nodeSpec);
      existing.dependsOn = [...(nodeSpec.dependsOn || [])];
      existing.status = "skipped";
      existing.errorInfo = undefined;
      existing.errorTail = undefined;
      existing.reportBeforeFallback = false;
      existing.finishedAt = this._isoNow();
      state.nodes[id] = existing;
    }

    // 5) A node left "running" by a crashed/interrupted process is always
    // re-queued, independent of retryFailed.
    for (const node of spec.nodes) {
      const nodeState = state.nodes[node.id];
      if (nodeState?.status === "running" && !skipIds.has(node.id)) {
        this._resetNodeForRun(state, node, { resetAttempts: false, keepWorktree: true });
      }
    }

    // 6) Reset retryable statuses. Skipped and completed nodes are never reset.
    if (resumeOptions.retryFailed !== false) {
      for (const node of spec.nodes) {
        const status = state.nodes[node.id]?.status;
        if (!status || skipIds.has(node.id)) continue;
        if (["failed", "paused_quota", "blocked", "cancelled", "running"].includes(status)) {
          this._resetNodeForRun(state, node, { resetAttempts: true, keepWorktree: true });
        }
      }
    } else if (skipIds.size > 0) {
      // Even with retryFailed:false, skipping a node must unblock dependents so
      // they are re-evaluated by the scheduler.
      for (const node of Object.values(state.nodes)) {
        if (node.status === "blocked") {
          this._turnPending(node);
          node.startedAt = undefined;
        }
      }
    }

    // 7) Revalidate the mutated DAG strictly before executing anything.
    const validation = validateDagSpec(spec, { defaultCwd: spec.defaultCwd || process.cwd() });
    state.spec = { ...spec, nodes: validation.nodes };
    state.depth = validation.depth;
    state.topoOrder = [...validation.topoOrder];
    state.concurrentWriteNodeIds = [...validation.concurrentWriteNodeIds];
    state.preference = spec.preference || state.preference || "balanced";
    state.failFast = spec.failFast === true;
    state.maxConcurrency = this._effectiveConcurrency(spec);
    state.cancelled = false;

    for (const node of validation.nodes) {
      if (!state.nodes[node.id]) state.nodes[node.id] = this._initStateNode(node);
      const nodeState = state.nodes[node.id];
      nodeState.dependsOn = [...(node.dependsOn || [])];
      if (nodeState.status === "pending") {
        if (node.backend !== undefined) nodeState.backend = node.backend;
        if (node.model !== undefined) nodeState.model = node.model;
        nodeState.cwd = node.resolvedCwd;
      }
    }
    // Drop checkpoint entries that no longer exist in the plan (defensive).
    for (const id of Object.keys(state.nodes)) {
      if (!nodeById.has(id)) delete state.nodes[id];
    }

    state.status = "running";
    this._persist(state);
    if (warnings.length > 0) state.resumeWarnings = warnings;
    return this._executeState(state, {
      signal,
      onProgress,
      failFast:
        resumeOptions.failFast === undefined ? spec.failFast === true : Boolean(resumeOptions.failFast),
      startedAt: this.now(),
    });
  }

  _turnPending(nodeState) {
    nodeState.status = "pending";
    nodeState.errorInfo = undefined;
    nodeState.errorTail = undefined;
    nodeState.reportBeforeFallback = false;
    nodeState.findings = undefined;
    nodeState.verdictEvidenceWarnings = undefined;
    nodeState.verdictConsistencyWarning = undefined;
    nodeState.finishedAt = undefined;
  }

  _resetNodeForRun(state, nodeSpec, { resetAttempts = false, keepWorktree = true } = {}) {
    let nodeState = state.nodes[nodeSpec.id];
    if (!nodeState) nodeState = this._initStateNode(nodeSpec);
    nodeState.status = "pending";
    nodeState.dependsOn = [...(nodeSpec.dependsOn || [])];
    nodeState.attempts = resetAttempts ? 0 : nodeState.attempts || 0;
    nodeState.durationMs = 0;
    nodeState.startedAt = undefined;
    nodeState.finishedAt = undefined;
    nodeState.errorInfo = undefined;
    nodeState.errorTail = undefined;
    nodeState.reportBeforeFallback = false;
    nodeState.summary = undefined;
    nodeState.findings = undefined;
    nodeState.verdict = undefined;
    nodeState.verdictEvidenceWarnings = undefined;
    nodeState.verdictConsistencyWarning = undefined;
    nodeState.exitCode = undefined;
    nodeState.outputFile = undefined;
    nodeState.outputTail = undefined;
    nodeState.truncated = undefined;
    nodeState.diffStat = undefined;
    nodeState.scopeViolations = undefined;
    nodeState.backend = nodeSpec.backend;
    nodeState.model = nodeSpec.model;
    nodeState.poolId = undefined;
    nodeState.cwd = nodeSpec.resolvedCwd;
    if (!keepWorktree) {
      nodeState.worktreePath = undefined;
      nodeState.branch = undefined;
    }
    state.nodes[nodeSpec.id] = nodeState;
    return nodeState;
  }

  // -- scheduling -----------------------------------------------------------

  async _executeState(state, { signal, onProgress, failFast, startedAt } = {}) {
    const start = Number.isFinite(startedAt) ? startedAt : this.now();
    const emit = (event) =>
      this._emit(onProgress, {
        dagId: state.dagId,
        ...event,
      });
    const controllers = new Set();
    let cancelled = false;

    const abortAll = (reason) => {
      if (cancelled) return;
      cancelled = true;
      for (const controller of controllers) {
        try {
          controller.abort(reason);
        } catch {
          // Ignore duplicate aborts.
        }
      }
    };
    const onAbort = () => abortAll(makeAbortError("DAG execution cancelled"));
    if (signal?.aborted) abortAll(makeAbortError("DAG execution cancelled"));
    else if (signal) signal.addEventListener("abort", onAbort, { once: true });

    state.status = "running";
    state.cancelled = false;
    this._persist(state);
    emit({ type: "dag_started", status: "running", totalNodes: state.spec.nodes.length });

    const maxConcurrency = this._effectiveConcurrency(state.spec);
    const running = new Map();
    // failFast only stops *new* scheduling after a terminal failure; it must
    // never prevent the DAG from starting.
    let stopScheduling = false;
    let failFastMarked = false;

    try {
      while (true) {
        if (cancelled || signal?.aborted) {
          abortAll(makeAbortError("DAG execution cancelled"));
          await Promise.allSettled(Array.from(running.values()).map((entry) => entry.promise));
          running.clear();
          this._cancelUnfinished(state, "DAG execution cancelled");
          state.cancelled = true;
          this._persist(state);
          break;
        }

        if (stopScheduling) {
          if (!failFastMarked) {
            failFastMarked = true;
            this._markPendingBlocked(state, "failFast: execution stopped after a failed node.");
          }
        } else {
          this._applyBlockedState(state);
          const ready = this._readyNodeIds(state);
          for (const id of ready) {
            if (running.size >= maxConcurrency || cancelled) break;
            const nodeState = state.nodes[id];
            if (!nodeState || nodeState.status !== "pending") continue;
            const nodeSpec = this._nodeSpec(state, id);
            if (!nodeSpec) continue;

            const controller = new AbortController();
            controllers.add(controller);
            nodeState.status = "running";
            nodeState.startedAt = this._isoNow();
            this._persist(state);
            emit({
              type: "node_started",
              nodeId: id,
              kind: nodeSpec.kind,
              status: "running",
            });

            const promise = Promise.resolve()
              .then(() =>
                this._executeNode(state, nodeSpec, {
                  signal: controller.signal,
                  onProgress: emit,
                })
              )
              .catch((err) => this._unexpectedNodeError(state, nodeSpec, err))
              .finally(() => {
                controllers.delete(controller);
                running.delete(id);
              });
            running.set(id, { promise, controller });
          }
        }

        if (running.size === 0) {
          this._applyBlockedState(state);
          const pending = Object.values(state.nodes)
            .filter((node) => node.status === "pending")
            .map((node) => node.id);
          if (pending.length > 0) {
            this._markPendingBlocked(
              state,
              stopScheduling
                ? "failFast: execution stopped before this node became ready."
                : "Unreachable dependency state; resume with corrected dependencies."
            );
          }
          break;
        }

        await Promise.race(Array.from(running.values()).map((entry) => entry.promise));

        if (
          !stopScheduling &&
          (failFast || state.failFast) &&
          this._hasTerminalFailure(state)
        ) {
          stopScheduling = true;
          // failFast means stop in-flight independent branches too, not just
          // prevent new dispatch.
          for (const entry of running.values()) {
            try {
              entry.controller.abort(makeAbortError("DAG failFast: another node failed."));
            } catch {
              // Ignore duplicate aborts.
            }
          }
        }
      }
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
    }

    // Any node still pending/running after the loop is unfinished.
    if (!cancelled) {
      this._applyBlockedState(state);
    }
    const finalStatus = this._deriveStatus(state);
    state.status = finalStatus;
    state.cancelled = finalStatus === "cancelled";
    const checkpointFile = this._persist(state);
    const totalDurationMs = Math.max(0, this.now() - start);
    const result = this._buildResult(state, { totalDurationMs, checkpointFile });
    emit({
      type: "dag_finished",
      status: finalStatus,
      summaryCounts: result.summaryCounts,
      checkpointFile,
    });
    return result;
  }

  _readyNodeIds(state) {
    return (state.topoOrder || []).filter((id) => {
      const node = state.nodes[id];
      if (!node || node.status !== "pending") return false;
      return (node.dependsOn || []).every((depId) => {
        const dep = state.nodes[depId];
        return dep && (dep.status === "completed" || dep.status === "skipped");
      });
    });
  }

  _applyBlockedState(state) {
    let changed = false;
    for (const id of state.topoOrder || Object.keys(state.nodes)) {
      const node = state.nodes[id];
      if (!node || node.status !== "pending") continue;
      const failingDep = (node.dependsOn || []).find((depId) =>
        TERMINAL_FAILURE_STATUSES.has(state.nodes[depId]?.status)
      );
      if (!failingDep) continue;
      node.status = "blocked";
      node.reportBeforeFallback = false;
      node.errorInfo = {
        errorKind: "blocked_by_upstream",
        upstreamNodeId: failingDep,
        retryable: false,
        reportBeforeFallback: false,
        message: `Blocked by upstream node "${failingDep}" (${state.nodes[failingDep]?.status}).`,
      };
      node.finishedAt = this._isoNow();
      changed = true;
    }
    if (changed) this._persist(state);
  }

  _freezeDependents(state, nodeId, reason) {
    const reverse = new Map();
    for (const node of state.spec.nodes) {
      for (const dep of node.dependsOn || []) {
        if (!reverse.has(dep)) reverse.set(dep, []);
        reverse.get(dep).push(node.id);
      }
    }
    const queue = [...(reverse.get(nodeId) || [])];
    const seen = new Set();
    let changed = false;
    while (queue.length > 0) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      const nodeState = state.nodes[id];
      if (nodeState && (nodeState.status === "pending" || nodeState.status === "blocked")) {
        nodeState.status = "blocked";
        nodeState.reportBeforeFallback = false;
        nodeState.errorInfo = {
          errorKind: "blocked_by_upstream",
          upstreamNodeId: nodeId,
          retryable: false,
          reportBeforeFallback: false,
          message: reason || `Blocked by upstream node "${nodeId}".`,
        };
        nodeState.finishedAt = this._isoNow();
        changed = true;
      }
      for (const next of reverse.get(id) || []) {
        if (!seen.has(next)) queue.push(next);
      }
    }
    return changed;
  }

  _markPendingBlocked(state, reason) {
    let changed = false;
    for (const node of Object.values(state.nodes)) {
      if (node.status !== "pending") continue;
      node.status = "blocked";
      node.reportBeforeFallback = false;
      node.errorInfo = {
        errorKind: "blocked_by_upstream",
        retryable: false,
        reportBeforeFallback: false,
        message: reason,
      };
      node.finishedAt = this._isoNow();
      changed = true;
    }
    if (changed) this._persist(state);
  }

  _cancelUnfinished(state, reason) {
    let changed = false;
    for (const node of Object.values(state.nodes)) {
      if (!["pending", "running", "blocked"].includes(node.status)) continue;
      node.status = "cancelled";
      node.reportBeforeFallback = false;
      node.errorInfo = {
        errorKind: "cancelled",
        retryable: false,
        reportBeforeFallback: false,
        message: reason,
      };
      node.finishedAt = this._isoNow();
      node.durationMs = this._durationSince(node.startedAt);
      changed = true;
    }
    if (changed) this._persist(state);
  }

  _hasTerminalFailure(state) {
    return Object.values(state.nodes).some((node) =>
      ["failed", "paused_quota", "cancelled"].includes(node.status)
    );
  }

  _deriveStatus(state) {
    if (state.cancelled) return "cancelled";
    const statuses = Object.values(state.nodes).map((node) => node.status);
    if (statuses.includes("paused_quota")) return "paused_quota";
    if (statuses.includes("failed")) return "failed";
    if (statuses.includes("cancelled")) return "cancelled";
    if (statuses.includes("blocked")) return "failed";
    if (statuses.some((status) => status === "pending" || status === "running")) return "failed";
    return "completed";
  }

  // -- node execution -------------------------------------------------------

  _ancestorIds(state, nodeId) {
    const byId = new Map(state.spec.nodes.map((node) => [node.id, node]));
    const seen = new Set();
    const stack = [...(byId.get(nodeId)?.dependsOn || [])];
    while (stack.length > 0) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      for (const dep of byId.get(id)?.dependsOn || []) {
        if (!seen.has(dep)) stack.push(dep);
      }
    }
    return seen;
  }

  _completedResults(state) {
    const results = {};
    for (const node of Object.values(state.nodes)) {
      if (node.status !== "completed") continue;
      const spec = this._nodeSpec(state, node.id);
      if (spec) results[node.id] = this._compactNodeView(node, spec);
    }
    return results;
  }

  _spillText(text, prefix) {
    if (typeof text !== "string" || text.length === 0) return undefined;
    try {
      const result = this.spillOutput(text, {
        jobsDir: this.dagsDir,
        prefix,
        inlineLimit: DEFAULT_INLINE_LIMIT,
      });
      return extractSpillOutput(result);
    } catch {
      return undefined;
    }
  }

  async _prepareNode(state, nodeSpec, nodeState, { signal } = {}) {
    let worktreePath = nodeState.worktreePath;
    let branch = nodeState.branch;
    let cwd;

    const needsWorktree =
      nodeSpec.kind === "worker" &&
      (nodeSpec.worktree === true ||
        (state.spec.autoWorktree === true &&
          state.concurrentWriteNodeIds.includes(nodeSpec.id)));

    if (needsWorktree) {
      const existing = (state.createdWorktrees || []).find(
        (entry) => entry.nodeId === nodeSpec.id && typeof entry.worktreePath === "string"
      );
      if (existing) {
        worktreePath = existing.worktreePath;
        branch = existing.branch;
      } else {
        if (!this.createWorktree) {
          const err = new Error(
            `Node "${nodeSpec.id}" requires a worktree but no createWorktree helper was supplied.`
          );
          err.errorInfo = {
            errorKind: "worktree_error",
            backend: nodeState.backend,
            retryable: false,
            reportBeforeFallback: false,
            message: err.message,
          };
          throw err;
        }
        const created = await this.createWorktree({
          repoCwd: nodeSpec.resolvedCwd,
          name: nodeSpec.worktreeName || nodeSpec.id,
          symlinkDirs: nodeSpec.symlinkDirs ?? state.spec.symlinkDirs,
          copyEnv: nodeSpec.copyEnv !== false,
        });
        if (!created || typeof created.worktreePath !== "string" || !created.worktreePath) {
          const err = new Error(
            `createWorktree for node "${nodeSpec.id}" did not return a worktreePath.`
          );
          err.errorInfo = {
            errorKind: "worktree_error",
            backend: nodeState.backend,
            retryable: false,
            reportBeforeFallback: false,
            message: err.message,
          };
          throw err;
        }
        worktreePath = created.worktreePath;
        branch = created.branch;
        state.createdWorktrees = [
          ...(state.createdWorktrees || []),
          {
            nodeId: nodeSpec.id,
            repoCwd: nodeSpec.resolvedCwd,
            worktreePath,
            branch,
            createdAt: this._isoNow(),
          },
        ];
        this._persist(state);
      }
      cwd = worktreePath;
    } else if (
      (nodeSpec.kind === "shell" || nodeSpec.kind === "review") &&
      nodeSpec.cwd === undefined &&
      (nodeSpec.dependsOn || []).length === 1
    ) {
      const upstream = state.nodes[nodeSpec.dependsOn[0]];
      cwd = upstream?.worktreePath || nodeSpec.resolvedCwd;
    } else {
      cwd = nodeSpec.resolvedCwd;
    }

    nodeState.cwd = cwd;
    if (worktreePath !== undefined) nodeState.worktreePath = worktreePath;
    if (branch !== undefined) nodeState.branch = branch;

    let backend = nodeState.backend || nodeSpec.backend;
    let model = nodeState.model || nodeSpec.model;
    let reasoningEffort = nodeState.reasoningEffort || nodeSpec.reasoningEffort;
    let poolId = nodeState.poolId;
    let recommendation;

    if (nodeSpec.kind === "worker" && backend === "auto" && this.recommendPool) {
      const recommendationRaw = await this.recommendPool({
        taskType: nodeSpec.taskType || "general",
        preference: nodeSpec.preference || state.spec.preference || "balanced",
        cwd,
      });
      recommendation = normalizeRecommendation(recommendationRaw);
      if (recommendation.unavailable || !recommendation.backend) {
        return {
          paused: true,
          cwd,
          worktreePath,
          branch,
          backend: "auto",
          errorInfo: {
            errorKind: "pool_unavailable",
            backend: "auto",
            retryable: false,
            reportBeforeFallback: true,
            message:
              recommendation.reason ||
              `No worker pool is available for ${nodeSpec.taskType || "general"}.`,
            hint: "The worker recommendation is unavailable (all pools busy, unavailable, or in cooldown). Do NOT silently switch backends; report to the user and resume with an explicit backend patch after approval.",
            recommendation: {
              mode: recommendation.mode,
              recommendedPool: recommendation.poolId,
              reason: recommendation.reason,
            },
          },
        };
      }
      if (!this.isBackendAvailable(recommendation.backend)) {
        return {
          paused: true,
          cwd,
          worktreePath,
          branch,
          backend: recommendation.backend,
          errorInfo: {
            errorKind: "pool_unavailable",
            backend: recommendation.backend,
            retryable: false,
            reportBeforeFallback: true,
            message: `Recommended worker pool "${recommendation.backend}" is unavailable.`,
            hint: "Do NOT silently switch backends; report to the user and resume with an explicit backend patch after approval.",
            recommendation: {
              mode: recommendation.mode,
              recommendedPool: recommendation.poolId,
              reason: recommendation.reason,
            },
          },
        };
      }
      backend = recommendation.backend;
      model = recommendation.model || model;
      reasoningEffort = recommendation.reasoningEffort || reasoningEffort;
      poolId = recommendation.poolId || poolId;
    }

    if (nodeSpec.kind === "review" && backend === "auto") {
      const upstreamBackends = [];
      for (const ancestorId of this._ancestorIds(state, nodeSpec.id)) {
        const ancestor = state.nodes[ancestorId];
        if (
          ancestor &&
          ancestor.kind === "worker" &&
          ancestor.backend &&
          ancestor.backend !== "auto"
        ) {
          upstreamBackends.push(ancestor.backend);
        }
      }
      const availableBackends = {
        codex: Boolean(this.isBackendAvailable("codex")),
        dsh: Boolean(this.isBackendAvailable("dsh")),
        zcode: Boolean(this.isBackendAvailable("zcode")),
      };
      const selection = selectCrossFamilyReviewBackend({
        upstreamBackends,
        availableBackends,
        preferredFallback:
          nodeSpec.preferredFallback || state.spec.preferredFallback || "codex",
      });
      if (!selection.backend) {
        return {
          paused: true,
          cwd,
          worktreePath,
          branch,
          backend: "auto",
          errorInfo: {
            errorKind: "pool_unavailable",
            backend: "auto",
            retryable: false,
            reportBeforeFallback: true,
            message: selection.reason || "No cross-family review backend is available.",
            hint: "Do NOT silently switch review backends; report to the user and resume with an explicit backend patch after approval.",
          },
        };
      }
      backend = selection.backend;
      model = selection.model || model;
      reasoningEffort = selection.reasoningEffort || reasoningEffort;
      if (selection.sameFamilyFallback) nodeState.sameFamilyFallback = true;
      recommendation = selection;
    }

    nodeState.backend = backend;
    nodeState.model = model;
    nodeState.reasoningEffort = reasoningEffort;
    nodeState.poolId = poolId;
    if (signal?.aborted) return { aborted: true, cwd, worktreePath, branch, backend };
    return {
      cwd,
      worktreePath,
      branch,
      backend,
      model,
      reasoningEffort,
      poolId,
      recommendation,
    };
  }

  _effectiveNodeSpec(nodeSpec, prep, results) {
    const effective = {
      ...nodeSpec,
      dependsOn: [...(nodeSpec.dependsOn || [])],
      backend: prep.backend ?? nodeSpec.backend,
      model: prep.model ?? nodeSpec.model,
      reasoningEffort: prep.reasoningEffort ?? nodeSpec.reasoningEffort,
      cwd: prep.cwd,
      resolvedCwd: prep.cwd,
      ...(prep.worktreePath !== undefined ? { worktreePath: prep.worktreePath } : {}),
      ...(prep.branch !== undefined ? { branch: prep.branch } : {}),
    };
    if (typeof effective.prompt === "string") {
      effective.prompt = interpolateNodeTemplate(effective.prompt, results);
    }
    if (typeof effective.command === "string") {
      effective.command = interpolateNodeTemplate(effective.command, results);
    }
    if (Array.isArray(effective.argv)) {
      effective.argv = effective.argv.map((arg) =>
        typeof arg === "string" ? interpolateNodeTemplate(arg, results) : arg
      );
    }
    return effective;
  }

  _invokeNode(state, nodeSpec, prep, { signal, onProgress } = {}) {
    const completedResults = this._completedResults(state);
    const effectiveNode = this._effectiveNodeSpec(nodeSpec, prep, completedResults);
    const dependencies = (nodeSpec.dependsOn || [])
      .map((id) => completedResults[id])
      .filter(Boolean);
    const ctx = {
      dagId: state.dagId,
      spec: state.spec,
      node: effectiveNode,
      nodeSpec: effectiveNode,
      originalNode: nodeSpec,
      state,
      cwd: prep.cwd,
      worktreePath: prep.worktreePath,
      branch: prep.branch,
      backend: prep.backend,
      model: prep.model,
      poolId: prep.poolId,
      reasoningEffort: prep.reasoningEffort,
      recommendation: prep.recommendation,
      permissionPolicy: nodeSpec.permissionPolicy,
      attempt: state.nodes[nodeSpec.id]?.attempts || 1,
      signal,
      now: this.now,
      results: completedResults,
      completedNodeResults: completedResults,
      dependencyResults: completedResults,
      dependencies,
      interpolate: (text) => interpolateNodeTemplate(text, completedResults),
      recommendPool: this.recommendPool,
      isBackendAvailable: this.isBackendAvailable,
      onProgress: (event) =>
        this._emit(onProgress, {
          dagId: state.dagId,
          nodeId: nodeSpec.id,
          kind: nodeSpec.kind,
          ...event,
        }),
    };

    if (nodeSpec.kind === "worker") {
      if (!this.executeWorker) {
        throw new Error(`No executeWorker callback is configured for node "${nodeSpec.id}".`);
      }
      return this.executeWorker(effectiveNode, ctx);
    }
    if (nodeSpec.kind === "review") {
      if (!this.executeReview) {
        throw new Error(`No executeReview callback is configured for node "${nodeSpec.id}".`);
      }
      return this.executeReview(effectiveNode, ctx);
    }

    const shellArgs = {
      // Lightweight node identity so a custom executeShell override can either
      // consume runShellNode's options object or treat it like a node.
      id: nodeSpec.id,
      kind: "shell",
      node: effectiveNode,
      nodeSpec: effectiveNode,
      ...(effectiveNode.command !== undefined ? { command: effectiveNode.command } : {}),
      ...(Array.isArray(effectiveNode.argv) ? { argv: effectiveNode.argv } : {}),
      cwd: prep.cwd,
      ...(effectiveNode.timeoutMs !== undefined ? { timeoutMs: effectiveNode.timeoutMs } : {}),
      signal,
      maxTailLines: DAG_LIMITS.maxShellTailLines,
      spillOutput: (text) => this._spillText(text, `dag-${state.dagId}-${nodeSpec.id}-shell`),
    };
    return this.executeShell(shellArgs, ctx);
  }

  _normalizeNodeResult(result, { nodeSpec, prep }) {
    const raw =
      typeof result === "string"
        ? { summary: result }
        : result && typeof result === "object"
          ? result
          : {};
    const parsedVerdict =
      raw.parsedVerdict && typeof raw.parsedVerdict === "object"
        ? raw.parsedVerdict
        : raw.verdict && typeof raw.verdict === "object"
          ? raw.verdict
          : undefined;
    const verdictRaw =
      typeof raw.verdict === "string" ? raw.verdict : parsedVerdict?.verdict;
    const verdict = typeof verdictRaw === "string" ? verdictRaw.trim().toUpperCase() : undefined;

    const summarySource = firstNonEmptyString([
      raw.summary,
      parsedVerdict?.summary,
      raw.finalResponse,
      raw.response,
      raw.review,
      raw.text,
      raw.outputTail,
    ]);
    const largestOutput = [
      raw.finalResponse,
      raw.response,
      raw.review,
      raw.text,
      raw.summary,
      parsedVerdict?.summary,
    ]
      .filter((value) => typeof value === "string")
      .sort((a, b) => b.length - a.length)[0];

    let outputFile = typeof raw.outputFile === "string" ? raw.outputFile : undefined;
    if (!outputFile && typeof largestOutput === "string" && largestOutput.length > DEFAULT_INLINE_LIMIT) {
      const spilled = this._spillText(
        largestOutput,
        `dag-${nodeSpec.id}-${nodeSpec.kind}`
      );
      if (spilled?.outputFile) outputFile = spilled.outputFile;
    }

    const findings = compactFindings(
      raw.findings || parsedVerdict?.findings || raw.verdict?.findings
    );
    const evidenceWarningsRaw = Array.isArray(raw.verdictEvidenceWarnings)
      ? raw.verdictEvidenceWarnings
      : Array.isArray(parsedVerdict?.evidenceWarnings)
        ? parsedVerdict.evidenceWarnings
        : undefined;
    const evidenceWarnings = evidenceWarningsRaw
      ? evidenceWarningsRaw
          .slice(0, 20)
          .map((warning) => truncateText(String(warning), 500))
      : undefined;
    const consistencyWarning =
      typeof raw.verdictConsistencyWarning === "string"
        ? truncateText(raw.verdictConsistencyWarning, 1000)
        : typeof raw.consistencyWarning === "string"
          ? truncateText(raw.consistencyWarning, 1000)
          : undefined;

    const diffStat = raw.diffStat ?? raw.scopeAudit?.diffStat;
    const scopeViolationsRaw = raw.scopeViolations ?? raw.scopeAudit?.violations;
    const scopeViolations = Array.isArray(scopeViolationsRaw)
      ? scopeViolationsRaw.slice(0, 40)
      : scopeViolationsRaw;
    const rawBackend = normalizeBackendName(raw.backend);
    const resultBackend =
      rawBackend && rawBackend !== "auto" ? rawBackend : prep.backend;

    return {
      summary: truncateText(summarySource, SUMMARY_LIMIT),
      ...(outputFile ? { outputFile } : {}),
      ...(Number.isInteger(raw.exitCode) ? { exitCode: raw.exitCode } : {}),
      ...(resultBackend ? { backend: resultBackend } : {}),
      ...(raw.model || prep.model ? { model: raw.model || prep.model } : {}),
      ...(raw.poolId || prep.poolId ? { poolId: raw.poolId || prep.poolId } : {}),
      ...(typeof raw.worktreePath === "string" ? { worktreePath: raw.worktreePath } : {}),
      ...(typeof raw.branch === "string" ? { branch: raw.branch } : {}),
      ...(diffStat !== undefined ? { diffStat } : {}),
      ...(Array.isArray(scopeViolations) ? { scopeViolations: [...scopeViolations] } : {}),
      ...(verdict ? { verdict } : {}),
      ...(findings ? { findings } : {}),
      ...(evidenceWarnings ? { verdictEvidenceWarnings: evidenceWarnings } : {}),
      ...(consistencyWarning ? { verdictConsistencyWarning: consistencyWarning } : {}),
      ...(typeof raw.outputTail === "string"
        ? { outputTail: truncateText(raw.outputTail, 30 * OUTPUT_TAIL_LINE_CHARS) }
        : {}),
      ...(raw.truncated === true || (outputFile && !raw.outputFile) ? { truncated: true } : {}),
      ...(raw.errorInfo && typeof raw.errorInfo === "object"
        ? { errorInfo: compactErrorInfo(raw.errorInfo) }
        : {}),
    };
  }

  _applyNormalized(nodeState, normalized) {
    if (!normalized) return;
    for (const [key, value] of Object.entries(normalized)) {
      if (value !== undefined) nodeState[key] = value;
    }
  }

  _finishTiming(nodeState) {
    nodeState.finishedAt = this._isoNow();
    nodeState.durationMs = this._durationSince(nodeState.startedAt);
  }

  _completeNode(state, nodeSpec, nodeState, normalized) {
    this._applyNormalized(nodeState, normalized);
    nodeState.status = "completed";
    nodeState.reportBeforeFallback = false;
    nodeState.errorInfo = undefined;
    nodeState.errorTail = undefined;
    this._finishTiming(nodeState);
    this._persist(state);
    this._emit(state.__onProgress, {
      dagId: state.dagId,
      type: "node_completed",
      nodeId: nodeSpec.id,
      kind: nodeSpec.kind,
      status: "completed",
      durationMs: nodeState.durationMs,
    });
  }

  _failNode(state, nodeSpec, nodeState, { info, errorTail, normalized, errorKind } = {}) {
    this._applyNormalized(nodeState, normalized);
    nodeState.status = "failed";
    nodeState.reportBeforeFallback = false;
    const effectiveInfo =
      info && typeof info === "object"
        ? { ...info }
        : {
            errorKind: errorKind || "backend_error",
            backend: nodeState.backend,
            retryable: false,
            reportBeforeFallback: false,
            message: errorTail || `Node "${nodeSpec.id}" failed.`,
          };
    if (errorKind && !effectiveInfo.errorKind) effectiveInfo.errorKind = errorKind;
    if (!effectiveInfo.message) {
      effectiveInfo.message = errorTail || `Node "${nodeSpec.id}" failed.`;
    }
    nodeState.errorInfo = compactErrorInfo(effectiveInfo);
    nodeState.errorTail = truncateText(
      errorTail || effectiveInfo.message || nodeState.summary || "",
      ERROR_TAIL_LIMIT
    );
    this._finishTiming(nodeState);
    this._freezeDependents(
      state,
      nodeSpec.id,
      `Blocked because upstream node "${nodeSpec.id}" failed.`
    );
    this._persist(state);
    this._emit(state.__onProgress, {
      dagId: state.dagId,
      type: "node_failed",
      nodeId: nodeSpec.id,
      kind: nodeSpec.kind,
      status: "failed",
      errorKind: nodeState.errorInfo?.errorKind,
    });
  }

  _pauseNode(state, nodeSpec, nodeState, { info, errorTail, normalized } = {}) {
    this._applyNormalized(nodeState, normalized);
    nodeState.status = "paused_quota";
    const merged = {
      ...(info && typeof info === "object" ? info : {}),
      errorKind: info?.errorKind || "quota_exhausted",
      backend: info?.backend || nodeState.backend || nodeSpec.backend || "auto",
      retryable: false,
      reportBeforeFallback: true,
    };
    if (!merged.message) merged.message = errorTail || `Node "${nodeSpec.id}" paused on quota/cooldown.`;
    nodeState.errorInfo = compactErrorInfo(merged);
    nodeState.reportBeforeFallback = true;
    nodeState.errorTail = truncateText(
      errorTail || merged.message || nodeState.summary || "",
      ERROR_TAIL_LIMIT
    );
    this._finishTiming(nodeState);
    this._freezeDependents(
      state,
      nodeSpec.id,
      `Blocked because upstream node "${nodeSpec.id}" is paused on quota/cooldown.`
    );
    this._persist(state);
    this._emit(state.__onProgress, {
      dagId: state.dagId,
      type: "node_paused_quota",
      nodeId: nodeSpec.id,
      kind: nodeSpec.kind,
      status: "paused_quota",
      errorKind: nodeState.errorInfo?.errorKind,
    });
  }

  _cancelNode(state, nodeSpec, nodeState, reason) {
    nodeState.status = "cancelled";
    nodeState.reportBeforeFallback = false;
    nodeState.errorInfo = compactErrorInfo({
      errorKind: "cancelled",
      backend: nodeState.backend,
      retryable: false,
      reportBeforeFallback: false,
      message: reason || "DAG execution cancelled.",
    });
    this._finishTiming(nodeState);
    this._persist(state);
    this._emit(state.__onProgress, {
      dagId: state.dagId,
      type: "node_cancelled",
      nodeId: nodeSpec.id,
      kind: nodeSpec.kind,
      status: "cancelled",
    });
  }

  async _invokeWithAbort(invoke, signal) {
    const promise = Promise.resolve().then(invoke);
    if (!signal) return promise;
    if (signal.aborted) {
      promise.catch(() => {});
      return { __dagAborted: true };
    }
    return new Promise((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        promise.catch(() => {});
        resolve({ __dagAborted: true });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  }

  async _executeNode(state, nodeSpec, { signal, onProgress } = {}) {
    const nodeState = state.nodes[nodeSpec.id];
    if (!nodeState) return;
    // Keep a state-local progress reference for the completion/pause helpers.
    state.__onProgress = onProgress;

    if (signal?.aborted) {
      this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
      return;
    }

    let prep;
    try {
      prep = await this._prepareNode(state, nodeSpec, nodeState, { signal });
    } catch (err) {
      if (isAbortError(err, signal)) {
        this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
        return;
      }
      const info = toErrorInfo(err, nodeState.backend);
      if (isQuotaLikeInfo(info, { cooldownBlocked: err?.cooldownBlocked })) {
        this._pauseNode(state, nodeSpec, nodeState, {
          info,
          errorTail: err?.message || String(err),
        });
        return;
      }
      info.retryable = false;
      this._failNode(state, nodeSpec, nodeState, {
        info,
        errorTail: err?.message || String(err),
      });
      return;
    }

    if (prep?.aborted || signal?.aborted) {
      this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
      return;
    }
    if (prep?.paused) {
      this._pauseNode(state, nodeSpec, nodeState, {
        info: prep.errorInfo,
        errorTail: prep.errorInfo?.message,
      });
      return;
    }

    const maxAttempts =
      1 + Math.min(Number(nodeSpec.retries) || 0, DAG_LIMITS.maxNodeRetries);
    let attempt = 0;

    while (attempt < maxAttempts) {
      attempt += 1;
      if (signal?.aborted) {
        this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
        return;
      }
      nodeState.attempts = Number(nodeState.attempts || 0) + 1;
      nodeState.status = "running";
      if (!nodeState.startedAt) nodeState.startedAt = this._isoNow();
      nodeState.cwd = prep.cwd;
      if (prep.worktreePath !== undefined) nodeState.worktreePath = prep.worktreePath;
      if (prep.branch !== undefined) nodeState.branch = prep.branch;
      nodeState.backend = prep.backend;
      nodeState.model = prep.model;
      nodeState.poolId = prep.poolId;
      this._persist(state);
      this._emit(onProgress, {
        dagId: state.dagId,
        type: attempt === 1 ? "node_attempt" : "node_retry",
        nodeId: nodeSpec.id,
        kind: nodeSpec.kind,
        attempt: nodeState.attempts,
        status: "running",
      });

      let rawResult;
      try {
        rawResult = await this._invokeWithAbort(
          () =>
            this._invokeNode(state, nodeSpec, prep, {
              signal,
              onProgress,
            }),
          signal
        );
      } catch (err) {
        if (signal?.aborted || isAbortError(err, signal)) {
          this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
          return;
        }
        const info = toErrorInfo(err, prep.backend);
        if (isQuotaLikeInfo(info, { cooldownBlocked: err?.cooldownBlocked })) {
          this._pauseNode(state, nodeSpec, nodeState, {
            info,
            errorTail: err?.message || String(err),
          });
          return;
        }
        if (attempt < maxAttempts && info.retryable !== false) {
          nodeState.errorInfo = compactErrorInfo(info);
          nodeState.errorTail = truncateText(err?.message || String(err), ERROR_TAIL_LIMIT);
          this._persist(state);
          continue;
        }
        this._failNode(state, nodeSpec, nodeState, {
          info: { ...info, retryable: info.retryable === true ? false : info.retryable },
          errorTail: err?.message || String(err),
        });
        return;
      }

      if (rawResult?.__dagAborted || signal?.aborted) {
        this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
        return;
      }

      const normalized = this._normalizeNodeResult(rawResult, { nodeSpec, prep });
      const failure = detectResultFailure(rawResult, prep.backend);

      if (failure?.aborted) {
        this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
        return;
      }
      if (failure?.pause) {
        this._pauseNode(state, nodeSpec, nodeState, {
          info: failure.info,
          errorTail: failure.info?.message || normalized.errorTail,
          normalized,
        });
        return;
      }
      if (nodeSpec.kind === "review" && normalized.verdict === "REJECTED") {
        this._failNode(state, nodeSpec, nodeState, {
          info: {
            errorKind: "review_rejected",
            backend: normalized.backend || prep.backend,
            retryable: false,
            reportBeforeFallback: false,
            message:
              normalized.summary ||
              `Review node "${nodeSpec.id}" rejected the upstream work.`,
          },
          errorTail: normalized.summary,
          normalized: {
            ...normalized,
            findings: normalized.findings || [],
          },
          errorKind: "review_rejected",
        });
        return;
      }
      if (failure?.error) {
        const info =
          failure.info && typeof failure.info === "object"
            ? failure.info
            : toErrorInfo(failure.error, prep.backend);
        if (isQuotaLikeInfo(info, { cooldownBlocked: rawResult?.cooldownBlocked })) {
          this._pauseNode(state, nodeSpec, nodeState, {
            info,
            errorTail: failure.error.message,
            normalized,
          });
          return;
        }
        if (attempt < maxAttempts && info.retryable !== false) {
          nodeState.errorInfo = compactErrorInfo(info);
          nodeState.errorTail = truncateText(failure.error.message, ERROR_TAIL_LIMIT);
          this._persist(state);
          continue;
        }
        this._failNode(state, nodeSpec, nodeState, {
          info,
          errorTail:
            normalized.outputTail ||
            failure.error.message ||
            normalized.summary,
          normalized,
        });
        return;
      }

      this._completeNode(state, nodeSpec, nodeState, normalized);
      return;
    }
  }

  _unexpectedNodeError(state, nodeSpec, err) {
    const nodeState = state.nodes[nodeSpec.id];
    if (!nodeState) return;
    if (isAbortError(err, undefined)) {
      this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
      return;
    }
    const info = toErrorInfo(err, nodeState.backend);
    this._failNode(state, nodeSpec, nodeState, {
      info,
      errorTail: err?.message || String(err),
    });
  }

  // -- result shaping -------------------------------------------------------

  _compactNodeView(nodeState, nodeSpec) {
    const view = {
      id: nodeState.id,
      kind: nodeState.kind || nodeSpec.kind,
      status: nodeState.status,
      dependsOn: [...(nodeState.dependsOn || nodeSpec.dependsOn || [])],
      attempts: Number(nodeState.attempts) || 0,
      durationMs: Number.isFinite(nodeState.durationMs) ? nodeState.durationMs : 0,
      cwd: nodeState.cwd || nodeSpec.resolvedCwd,
    };
    if (nodeState.backend !== undefined) view.backend = nodeState.backend;
    if (nodeState.model !== undefined) view.model = nodeState.model;
    if (nodeState.poolId !== undefined) view.poolId = nodeState.poolId;
    if (nodeState.worktreePath !== undefined) view.worktreePath = nodeState.worktreePath;
    if (nodeState.branch !== undefined) view.branch = nodeState.branch;
    if (nodeState.diffStat !== undefined) view.diffStat = nodeState.diffStat;
    if (nodeState.scopeViolations !== undefined) {
      view.scopeViolations = Array.isArray(nodeState.scopeViolations)
        ? [...nodeState.scopeViolations]
        : nodeState.scopeViolations;
    }
    if (nodeState.verdict !== undefined) view.verdict = nodeState.verdict;
    if (nodeState.verdictEvidenceWarnings !== undefined) {
      view.verdictEvidenceWarnings = nodeState.verdictEvidenceWarnings;
    }
    if (nodeState.verdictConsistencyWarning !== undefined) {
      view.verdictConsistencyWarning = nodeState.verdictConsistencyWarning;
    }
    if (nodeState.findings !== undefined) view.findings = nodeState.findings;
    if (nodeState.exitCode !== undefined) view.exitCode = nodeState.exitCode;
    if (nodeState.summary !== undefined) view.summary = nodeState.summary;
    if (nodeState.outputTail !== undefined) view.outputTail = nodeState.outputTail;
    if (nodeState.errorTail !== undefined) view.errorTail = nodeState.errorTail;
    if (nodeState.outputFile !== undefined) view.outputFile = nodeState.outputFile;
    if (nodeState.truncated !== undefined) view.truncated = nodeState.truncated;
    if (nodeState.errorInfo !== undefined) view.errorInfo = nodeState.errorInfo;
    if (nodeState.reportBeforeFallback === true) view.reportBeforeFallback = true;
    return view;
  }

  _summaryCounts(state) {
    const counts = {
      completed: 0,
      failed: 0,
      paused_quota: 0,
      blocked: 0,
      skipped: 0,
      cancelled: 0,
    };
    for (const node of Object.values(state.nodes)) {
      if (Object.prototype.hasOwnProperty.call(counts, node.status)) {
        counts[node.status] += 1;
      }
    }
    return counts;
  }

  _resumeHint(status, state) {
    const paused = Object.values(state.nodes)
      .filter((node) => node.status === "paused_quota")
      .map((node) => node.id);
    if (status === "completed") {
      return `All DAG nodes completed. Worktrees in createdWorktrees are preserved (never auto-deleted); inspect them and call worktree_cleanup after verification.`;
    }
    if (status === "cancelled") {
      return `DAG was cancelled. Call dag_resume({ dagId: "${state.dagId}" }) to continue from the persisted checkpoint.`;
    }
    if (status === "paused_quota") {
      const target = paused[0] || "<node>";
      return `Quota/cooldown pause: report to the user before switching. After approval, call dag_resume({ dagId: "${state.dagId}", patchNodes: [{ id: "${target}", backend: "<approved-backend>" }] }) or wait for the cooldown to expire.`;
    }
    return `DAG failed. Inspect failed/blocked nodes, then call dag_resume({ dagId: "${state.dagId}", addNodes: [...], rewireDependencies: [...], retryFailed: true }) to insert a fix node, or skipNodes: [...] for a confirmed false positive.`;
  }

  _buildResult(state, { totalDurationMs, checkpointFile }) {
    const order = state.topoOrder || Object.keys(state.nodes);
    const nodes = [];
    const pausedViews = [];
    for (const id of order) {
      const nodeState = state.nodes[id];
      if (!nodeState) continue;
      const nodeSpec = this._nodeSpec(state, id);
      if (!nodeSpec) continue;
      const view = this._compactNodeView(nodeState, nodeSpec);
      nodes.push(view);
      if (nodeState.status === "paused_quota") pausedViews.push(view);
    }
    const summaryCounts = this._summaryCounts(state);
    const status = state.status;
    return {
      dagId: state.dagId,
      status,
      preference: state.preference || state.spec.preference || "balanced",
      totalDurationMs:
        Number.isFinite(totalDurationMs) && totalDurationMs >= 0 ? totalDurationMs : 0,
      checkpointFile,
      summaryCounts,
      createdWorktrees: (state.createdWorktrees || []).map((entry) => ({ ...entry })),
      nodes,
      ...(pausedViews.length > 0
        ? {
            reportBeforeFallback: true,
            pausedQuotaNodes: pausedViews,
            pausedQuotaNodeIds: pausedViews.map((node) => node.id),
          }
        : {}),
      resumeHint: this._resumeHint(status, state),
    };
  }
}
