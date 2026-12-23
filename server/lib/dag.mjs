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
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { classifyBackendError } from "./errors.mjs";
import { DEFAULT_INLINE_LIMIT, spillLargeOutput } from "./output.mjs";
import { inferModelFamily } from "./profile.mjs";
import { validateVerdictObject } from "./verdict.mjs";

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
const VALID_BACKENDS = new Set(["auto", "dsh", "zcode", "codex", "cc", "acp"]);
const WORKER_BACKENDS = new Set(["auto", "dsh", "zcode", "codex", "cc", "acp"]);
const REVIEW_BACKENDS = new Set(["auto", "codex", "dsh", "zcode", "cc", "acp"]);
const ACP_AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function isAcpBackendSpec(value) {
  if (typeof value !== "string") return false;
  const clean = value.trim();
  if (clean.toLowerCase() === "acp") return true;
  const match = /^acp:([^:]+)$/i.exec(clean);
  return Boolean(match && ACP_AGENT_ID_RE.test(match[1]));
}

function isAllowedBackend(value, allowedSet) {
  if (typeof value !== "string") return false;
  if (allowedSet.has(value)) return true;
  return isAcpBackendSpec(value);
}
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
// A lock file younger than this may be in the middle of being published by a
// live owner; an unreadable/malformed record inside the window is treated as
// occupied instead of being unlinked.
const LOCK_UNREADABLE_GRACE_MS = 5000;
const ERROR_TAIL_LIMIT = 2000;

// POSIX stale-lock reclamation. The kernel owns the mutex (`flock`) and releases
// it automatically when this short-lived process exits, including SIGKILL, so
// there is no abandoned `.reclaim` file that a contender could mistake for a
// live owner. `flockPath` is deliberately never unlinked: keeping the same
// inode means every contender locks the exact same file.
const FLOCK_RECLAIM_SCRIPT = String.raw`
import errno
import fcntl
import json
import os
import sys
import time

flock_path, lock_path, tmp_path, grace_ms = sys.argv[1:5]
grace_ms = int(grace_ms)

fd = os.open(flock_path, os.O_CREAT | os.O_RDWR, 0o600)
try:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        if exc.errno in (errno.EACCES, errno.EAGAIN):
            sys.exit(2)
        raise

    try:
        st = os.stat(lock_path)
    except FileNotFoundError:
        try:
            os.link(tmp_path, lock_path)
        except FileExistsError:
            sys.exit(2)
        sys.exit(0)

    try:
        with open(lock_path, "rb") as fh:
            raw = fh.read()
    except FileNotFoundError:
        try:
            os.link(tmp_path, lock_path)
        except FileExistsError:
            sys.exit(2)
        sys.exit(0)
    except OSError:
        raw = None

    owner = None
    if raw is not None:
        try:
            parsed = json.loads(raw.decode("utf-8"))
            if isinstance(parsed, dict):
                owner = parsed
        except Exception:
            owner = None

    pid = owner.get("pid") if isinstance(owner, dict) else None
    usable = isinstance(pid, int) and not isinstance(pid, bool) and pid > 0
    if usable:
        try:
            os.kill(pid, 0)
        except PermissionError:
            sys.exit(2)
        except ProcessLookupError:
            pass
        except OSError:
            sys.exit(2)
        else:
            sys.exit(2)

    if not usable:
        age_ms = (time.time() - st.st_mtime) * 1000.0
        if age_ms < grace_ms:
            sys.exit(2)

    try:
        os.unlink(lock_path)
    except FileNotFoundError:
        pass
    try:
        os.link(tmp_path, lock_path)
    except FileExistsError:
        sys.exit(2)
    sys.exit(0)
finally:
    try:
        os.close(fd)
    except Exception:
        pass
`;

function scopeViolationCountOf(violations) {
  if (Array.isArray(violations)) return violations.length;
  if (typeof violations === "string") return violations.trim() ? 1 : 0;
  if (violations && typeof violations === "object") return Object.keys(violations).length;
  return 0;
}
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
  "agent",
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
  "maxBudgetUsd",
  "maxTurns",
  "maxConsecutiveToolErrors",
  "enableScopeHook",
  "autoCheckpoint",
  "rollbackOnScopeViolation",
  "symlinkDirs",
  "copyEnv",
  "readOnly",
];

const MAX_CAPTURE_CHARS = 1_000_000;
const OUTPUT_TAIL_LINE_CHARS = 2000;
const DEFAULT_CLEANUP_GRACE_MS = 2000;
const NODE_PLACEHOLDER_RE = /\{\{\s*nodes\./i;

// One process can host several MCP transports/job runners; this module-level
// set is the final authority that prevents two executions from mutating the
// same checkpoint concurrently.
const activeDags = new Set();

// ---------------------------------------------------------------------------
// Small shared utilities
// ---------------------------------------------------------------------------

function containsNodePlaceholder(value) {
  return typeof value === "string" && NODE_PLACEHOLDER_RE.test(value);
}

function canonicalPath(value) {
  const absolute = path.resolve(String(value || "."));
  try {
    return fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function workspaceContains(parent, child) {
  const relative = path.relative(parent, child);
  // `.startsWith("..")` is not enough: a directory literally named `..notes`
  // inside the parent returns a relative path of `..notes`, which is a child.
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function workspacesOverlap(a, b) {
  const left = canonicalPath(a);
  const right = canonicalPath(b);
  return workspaceContains(left, right) || workspaceContains(right, left);
}

/**
 * Single source of truth for worktree isolation decisions. Validation and
 * runtime preparation must call this exact helper so an explicit
 * `worktree: false` is never upgraded by `autoWorktree`.
 */
export function willNodeUseWorktree(node, spec, concurrentWriteIds) {
  if (!node || node.kind !== "worker") return false;
  if (node.worktree === false) return false;
  if (node.worktree === true) return true;
  if (spec?.autoWorktree !== true) return false;
  const ids =
    concurrentWriteIds instanceof Set
      ? concurrentWriteIds
      : new Set(Array.isArray(concurrentWriteIds) ? concurrentWriteIds : []);
  return ids.has(node.id);
}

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
  if (clean === "cc" || clean.startsWith("cc-") || clean.startsWith("cc_")) {
    return "cc";
  }
  if (clean === "codex" || clean.startsWith("codex-") || clean.startsWith("codex_")) {
    return "codex";
  }
  if (clean === "dsh" || clean.startsWith("dsh-") || clean.startsWith("dsh_")) return "dsh";
  if (clean === "zcode" || clean.startsWith("zcode-") || clean.startsWith("zcode_")) {
    return "zcode";
  }
  if (clean === "acp" || clean.startsWith("acp:")) return clean;
  return clean;
}

function backendToolName(backend) {
  const normalized = normalizeBackendName(backend);
  if (normalized === "codex") return "codex_run";
  if (normalized === "dsh") return "dsh_run";
  if (normalized === "zcode") return "zcode_run";
  if (normalized === "cc") return "cc_run";
  if (normalized === "acp" || normalized?.startsWith("acp:")) return "acp_run";
  return "worker_run";
}

const backendToToolName = backendToolName;
export { normalizeBackendName, backendToolName, backendToToolName };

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

async function waitForProcessGroupExit(pid, timeoutMs = 1000) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() <= deadline) {
    try {
      process.kill(-pid, 0);
    } catch (err) {
      if (err?.code === "ESRCH") return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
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
    text() {
      return text;
    },
    total() {
      return totalChars;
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

function normalizeNodeReasoningEffort(node, id) {
  if (!Object.prototype.hasOwnProperty.call(node, "reasoningEffort")) return undefined;
  const raw = node.reasoningEffort;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw validationError(
      `Invalid reasoningEffort for node "${id}" ${JSON.stringify(
        raw
      )}: expected a non-empty string (for example "low", "medium", "high", "xhigh", "max").`
    );
  }
  return raw.trim();
}

function validateOptionalStringArray(value, fieldLabel, id) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw validationError(`Node "${id}" has invalid \`${fieldLabel}\`; expected a non-empty string array.`);
  }
  return [...value];
}

function normalizeOptionalPositiveNumber(node, field, id) {
  if (!Object.prototype.hasOwnProperty.call(node, field) || node[field] === undefined) {
    return undefined;
  }
  const raw = node[field];
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw validationError(
      `Node "${id}" has invalid \`${field}\` ${JSON.stringify(raw)}; expected a positive number.`
    );
  }
  return raw;
}

function normalizeOptionalPositiveInteger(node, field, id) {
  if (!Object.prototype.hasOwnProperty.call(node, field) || node[field] === undefined) {
    return undefined;
  }
  const raw = node[field];
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw validationError(
      `Node "${id}" has invalid \`${field}\` ${JSON.stringify(raw)}; expected a positive integer.`
    );
  }
  return raw;
}

function normalizeOptionalBoolean(node, field, id) {
  if (!Object.prototype.hasOwnProperty.call(node, field) || node[field] === undefined) {
    return undefined;
  }
  const raw = node[field];
  if (typeof raw !== "boolean") {
    throw validationError(
      `Node "${id}" has invalid \`${field}\` ${JSON.stringify(raw)}; expected a boolean.`
    );
  }
  return raw;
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

  if (rawNode.readOnly !== undefined && typeof rawNode.readOnly !== "boolean") {
    throw validationError(`Node "${id}" has invalid \`readOnly\`; expected a boolean.`);
  }
  if (rawNode.timeoutMs !== undefined) {
    if (!Number.isInteger(rawNode.timeoutMs) || rawNode.timeoutMs <= 0) {
      throw validationError(
        `Node "${id}" has invalid \`timeoutMs\`; expected a positive integer.`
      );
    }
  }

  const retries = validateRetries(rawNode, id);
  const resolvedCwd = path.resolve(
    baseCwd,
    typeof rawNode.cwd === "string" ? rawNode.cwd : "."
  );
  const normalized = {
    ...rawNode,
    id,
    kind,
    dependsOn,
    resolvedCwd,
    canonicalCwd: canonicalPath(resolvedCwd),
  };
  // Preserve whether the caller supplied cwd so shell/review can inherit an
  // upstream worktree; `resolvedCwd` is only the fallback effective cwd.
  if (rawNode.cwd === undefined) delete normalized.cwd;

  if (kind === "worker") {
    assertNonEmptyPrompt(rawNode, `Worker node "${id}"`);
    const backend = rawNode.backend === undefined ? "auto" : rawNode.backend;
    if (
      !isAllowedBackend(backend, WORKER_BACKENDS) ||
      (backend === "acp" &&
        (typeof rawNode.agent !== "string" || !ACP_AGENT_ID_RE.test(rawNode.agent.trim())))
    ) {
      throw validationError(
        `Worker node "${id}" has invalid \`backend\` ${JSON.stringify(backend)}; expected auto, dsh, zcode, codex, cc, acp (with agent), or acp:<agentId>.`
      );
    }
    const permissionPolicy =
      rawNode.permissionPolicy === undefined ? "allow_all" : rawNode.permissionPolicy;
    normalized.backend = backend;
    normalized.permissionPolicy = permissionPolicy;
    normalized.retries = retries;
    const reasoningEffort = normalizeNodeReasoningEffort(rawNode, id);
    if (reasoningEffort !== undefined) normalized.reasoningEffort = reasoningEffort;
    else delete normalized.reasoningEffort;

    const maxBudgetUsd = normalizeOptionalPositiveNumber(rawNode, "maxBudgetUsd", id);
    if (maxBudgetUsd !== undefined) normalized.maxBudgetUsd = maxBudgetUsd;
    else delete normalized.maxBudgetUsd;
    const maxTurns = normalizeOptionalPositiveInteger(rawNode, "maxTurns", id);
    if (maxTurns !== undefined) normalized.maxTurns = maxTurns;
    else delete normalized.maxTurns;
    const maxConsecutiveToolErrors = normalizeOptionalPositiveInteger(
      rawNode,
      "maxConsecutiveToolErrors",
      id
    );
    if (maxConsecutiveToolErrors !== undefined) {
      normalized.maxConsecutiveToolErrors = maxConsecutiveToolErrors;
    } else {
      delete normalized.maxConsecutiveToolErrors;
    }
    const enableScopeHook = normalizeOptionalBoolean(rawNode, "enableScopeHook", id);
    if (enableScopeHook !== undefined) normalized.enableScopeHook = enableScopeHook;
    else delete normalized.enableScopeHook;
    const autoCheckpoint = normalizeOptionalBoolean(rawNode, "autoCheckpoint", id);
    if (autoCheckpoint !== undefined) normalized.autoCheckpoint = autoCheckpoint;
    else delete normalized.autoCheckpoint;
    const rollbackOnScopeViolation = normalizeOptionalBoolean(
      rawNode,
      "rollbackOnScopeViolation",
      id
    );
    if (rollbackOnScopeViolation !== undefined) {
      normalized.rollbackOnScopeViolation = rollbackOnScopeViolation;
    } else {
      delete normalized.rollbackOnScopeViolation;
    }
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
    if (rawNode.command !== undefined && rawNode.argv !== undefined) {
      throw validationError(
        `Shell node "${id}" cannot set both \`command\` and \`argv\`; use exactly one execution mode.`
      );
    }
    if (!hasCommand && !hasArgv) {
      throw validationError(`Shell node "${id}" requires either a non-empty \`command\` or \`argv\`.`);
    }
    if (hasCommand && containsNodePlaceholder(rawNode.command)) {
      throw validationError(
        `Shell node "${id}" cannot interpolate {{nodes.*}} inside \`command\`; interpolation is only allowed in \`argv\` data arguments (argv[1..]) and worker/review prompts.`
      );
    }
    if (Array.isArray(rawNode.argv)) {
      if (containsNodePlaceholder(rawNode.argv[0])) {
        throw validationError(
          `Shell node "${id}" cannot interpolate {{nodes.*}} inside \`argv[0]\` (the executable name); interpolation is only allowed in \`argv\` data arguments (argv[1..]).`
        );
      }
      normalized.argv = [...rawNode.argv];
    }
    normalized.readOnly = rawNode.readOnly === true;
    normalized.retries = retries;
  } else if (kind === "review") {
    assertNonEmptyPrompt(rawNode, `Review node "${id}"`);
    const backend = rawNode.backend === undefined ? "auto" : rawNode.backend;
    if (
      !isAllowedBackend(backend, REVIEW_BACKENDS) ||
      (backend === "acp" &&
        (typeof rawNode.agent !== "string" || !ACP_AGENT_ID_RE.test(rawNode.agent.trim())))
    ) {
      throw validationError(
        `Review node "${id}" has invalid \`backend\` ${JSON.stringify(backend)}; expected auto, codex, dsh, zcode, cc, acp (with agent), or acp:<agentId>.`
      );
    }
    normalized.backend = backend;
    normalized.retries = retries;
    const reasoningEffort = normalizeNodeReasoningEffort(rawNode, id);
    if (reasoningEffort !== undefined) normalized.reasoningEffort = reasoningEffort;
    else delete normalized.reasoningEffort;
  }

  if (typeof rawNode.agent === "string" && rawNode.agent.trim()) {
    normalized.agent = rawNode.agent.trim();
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
    if (spec.maxConcurrency > DAG_LIMITS.maxConcurrency) {
      throw validationError(
        `\`maxConcurrency\` is ${spec.maxConcurrency} but the maximum is ${DAG_LIMITS.maxConcurrency}.`
      );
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
    (node) =>
      node.kind === "shell"
        ? node.readOnly !== true
        : node.kind === "worker" && node.permissionPolicy !== "read_only"
  );
  const concurrentWriteNodeIds = new Set();
  for (let i = 0; i < writers.length; i += 1) {
    for (let j = i + 1; j < writers.length; j += 1) {
      const a = writers[i];
      const b = writers[j];
      if (isAncestor(a.id, b.id) || isAncestor(b.id, a.id)) continue;
      concurrentWriteNodeIds.add(a.id);
      concurrentWriteNodeIds.add(b.id);
    }
  }

  // Resolve each node's static effective workspace in topological order BEFORE
  // conflict checks. A shell/review with one shared upstream workspace inherits
  // that exact workspace at runtime, so validation must compare the same paths
  // (including a real directory inherited from a read-only upstream worker).
  const workspaceKey = (workspace) =>
    workspace.kind === "worktree"
      ? `worktree:${workspace.id}`
      : `cwd:${workspace.path}`;
  const workspaceLabel = (workspace) =>
    workspace.kind === "worktree" ? `worktree:${workspace.id}` : workspace.path;
  const effectiveWorkspaces = new Map();
  for (const id of topoOrder) {
    const node = nodeMap[id];
    let workspace;
    if (node.kind === "worker" && willNodeUseWorktree(node, spec, concurrentWriteNodeIds)) {
      workspace = { kind: "worktree", id: node.id };
    } else if (node.cwd !== undefined) {
      workspace = { kind: "path", path: canonicalPath(node.resolvedCwd) };
    } else if (
      (node.kind === "shell" || node.kind === "review") &&
      node.dependsOn.length > 0
    ) {
      const upstream = node.dependsOn
        .map((depId) => effectiveWorkspaces.get(depId))
        .filter(Boolean);
      if (
        upstream.length === node.dependsOn.length &&
        new Set(upstream.map(workspaceKey)).size === 1
      ) {
        workspace = upstream[0];
      }
    }
    if (!workspace) {
      workspace = { kind: "path", path: canonicalPath(baseCwd) };
    }
    effectiveWorkspaces.set(id, workspace);
  }

  // Conflict checks operate on the resolved effective workspaces. Two distinct
  // isolated worktrees never overlap, while two writers resolving to the same
  // inherited/declared directory do.
  for (let i = 0; i < writers.length; i += 1) {
    for (let j = i + 1; j < writers.length; j += 1) {
      const a = writers[i];
      const b = writers[j];
      if (isAncestor(a.id, b.id) || isAncestor(b.id, a.id)) continue;
      const aWorkspace = effectiveWorkspaces.get(a.id);
      const bWorkspace = effectiveWorkspaces.get(b.id);
      if (!aWorkspace || !bWorkspace) continue;
      // Distinct isolated worktrees never overlap. Two writers resolving to the
      // SAME worktree id (for example two writable shells inheriting one
      // upstream worker's worktree) are a real concurrent-write conflict.
      let overlap;
      if (aWorkspace.kind === "worktree" && bWorkspace.kind === "worktree") {
        if (aWorkspace.id !== bWorkspace.id) continue;
        overlap = true;
      } else if (aWorkspace.kind === "worktree" || bWorkspace.kind === "worktree") {
        continue;
      } else {
        overlap = workspacesOverlap(aWorkspace.path, bWorkspace.path);
      }
      if (!overlap) continue;
      throw validationError(
        `Concurrent write nodes "${a.id}" and "${b.id}" share an overlapping workspace ` +
          `("${workspaceLabel(aWorkspace)}" vs "${workspaceLabel(bWorkspace)}") without an ordering edge. ` +
          `Add a dependsOn edge to serialize them, set worktree: true on one or both nodes, ` +
          `mark local verification shell nodes readOnly: true, or enable spec.autoWorktree: true.`
      );
    }
  }

  // A shell/review fan-in that stitches together distinct workspaces without an
  // explicit integration cwd would silently verify an unmerged tree, so reject
  // it during validation. A single shared origin (worktree or real directory)
  // is inherited rather than rejected.
  for (const node of nodes) {
    if (node.kind !== "shell" && node.kind !== "review") continue;
    if (node.cwd !== undefined || node.dependsOn.length <= 1) continue;
    const origins = new Set();
    for (const dep of node.dependsOn) {
      const workspace = effectiveWorkspaces.get(dep);
      if (workspace) origins.add(workspaceKey(workspace));
    }
    if (origins.size <= 1) continue;
    throw validationError(
      `Node "${node.id}" fans in dependencies from distinct workspaces ` +
        `(${[...origins].map((origin) => origin.replace(/^(?:worktree|cwd):/, "")).join(", ")}) ` +
        `but omits an explicit \`cwd\`. Run per-worktree verification nodes, or set an explicit ` +
        `integration \`cwd\` for the merged/base checkout.`
    );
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

function normalizeFamilyValue(value) {
  if (typeof value !== "string") return "unknown";
  const clean = value.trim().toLowerCase();
  if (!clean || clean === "auto") return "unknown";
  return clean;
}

function familyForPool(families, backendName) {
  if (!families || typeof families !== "object") return null;
  const direct = families[backendName];
  if (typeof direct === "string" && direct.trim()) return normalizeFamilyValue(direct);
  if (typeof backendName === "string" && backendName.startsWith("acp:")) {
    const agentId = backendName.slice(4);
    const byShort = families[agentId];
    if (typeof byShort === "string" && byShort.trim()) return normalizeFamilyValue(byShort);
    return null;
  }
  return backendName === "codex" ? "openai" : "unknown";
}

/**
 * Pick a review backend from a different model family than the upstream workers.
 * `sameFamilyFallback` is surfaced both at the top level and in `metadata`.
 */
export function selectCrossFamilyReviewBackend({
  upstreamBackends = [],
  availableBackends = { codex: true, dsh: true, zcode: true, cc: true },
  preferredFallback = "codex",
  codexReviewModel = null,
  poolFamilies = null,
} = {}) {
  const availableSource = availableBackends && typeof availableBackends === "object"
    ? availableBackends
    : { codex: true, dsh: true, zcode: true, cc: true };
  const available = {
    codex: availableSource.codex === true,
    dsh: availableSource.dsh === true,
    zcode: availableSource.zcode === true,
    cc: availableSource.cc === true,
  };
  const availableNames = ["codex", "dsh", "zcode", "cc"].filter((name) => available[name]);
  const rawUpstream = Array.isArray(upstreamBackends) ? upstreamBackends : [];
  const used = new Set(
    rawUpstream
      .map((value) =>
        normalizeBackendName(
          typeof value === "string"
            ? value
            : value?.backend || value?.poolId || value?.pool || value?.model
        )
      )
      .filter(Boolean)
  );
  const preferred = normalizeBackendName(preferredFallback) || "codex";
  const normalizedCodexReviewModel =
    typeof codexReviewModel === "string" && codexReviewModel.trim()
      ? codexReviewModel.trim()
      : null;
  const codexChoice = () => ({
    backend: "codex",
    model: normalizedCodexReviewModel,
    reasoningEffort: "medium",
  });
  const fallbackResult = (backend, reason) => ({
    backend,
    sameFamilyFallback: true,
    metadata: { sameFamilyFallback: true, reason },
  });

  const order = [preferred, "codex", "dsh", "zcode", "cc"].filter(
    (name, index, values) => values.indexOf(name) === index
  );

  // When a pool -> family map is supplied, exclude any available backend whose
  // family matches an upstream worker's family (not just the same backend name).
  // "unknown" families are treated conservatively as distinct from "openai"
  // unless the exact backend was already used upstream.
  const families = poolFamilies && typeof poolFamilies === "object" ? poolFamilies : null;
  const unusedAvailable = availableNames.filter((name) => !used.has(name));
  if (families) {
    const upstreamFamilies = new Set();
    for (const value of rawUpstream) {
      const raw =
        typeof value === "string"
          ? value
          : value?.backend || value?.poolId || value?.pool || value?.model;
      const backend = normalizeBackendName(raw);
      if (!backend) continue;
      if (backend === "codex" || backend === "dsh" || backend === "zcode" || backend === "cc") {
        upstreamFamilies.add(familyForPool(families, backend) || "unknown");
      } else if (backend === "acp" || backend.startsWith("acp:")) {
        const configuredFamily = familyForPool(families, backend);
        upstreamFamilies.add(
          configuredFamily && configuredFamily !== "unknown"
            ? configuredFamily
            : normalizeFamilyValue(inferModelFamily(typeof raw === "string" ? raw : ""))
        );
      } else {
        upstreamFamilies.add(normalizeFamilyValue(inferModelFamily(typeof raw === "string" ? raw : "")));
      }
    }
    const crossFamilyAvailable = availableNames.filter((name) => {
      if (used.has(name)) return false;
      const family = familyForPool(families, name);
      // "unknown" is distinct from concrete families such as "openai" (same
      // backend name is already excluded via `used`), but two "unknown"
      // families are treated as the same family.
      return !upstreamFamilies.has(family);
    });
    if (crossFamilyAvailable.length > 0) {
      const choice =
        order.find((name) => crossFamilyAvailable.includes(name)) || crossFamilyAvailable[0];
      if (choice === "codex") return codexChoice();
      return { backend: choice };
    }
    if (availableNames.length === 0) {
      return {
        backend: null,
        unavailable: true,
        reason: "No review backend is currently available (all pools unavailable or in cooldown).",
      };
    }
    const candidatePool = unusedAvailable.length > 0 ? unusedAvailable : availableNames;
    const choice = order.find((name) => candidatePool.includes(name)) || candidatePool[0];
    const choiceFamily = familyForPool(families, choice);
    return fallbackResult(
      choice,
      `No cross-family review backend is available; falling back to same-family backend "${choice}" (family "${choiceFamily}") because every available pool shares an upstream worker's model family.`
    );
  }

  // Without a pool -> family map, fall back to backend-name matching. Filter
  // out every backend already used anywhere upstream BEFORE applying the
  // preference order. This catches multi-worker graphs such as upstream
  // ["codex", "dsh"] and selects the still-unused zcode.
  if (unusedAvailable.length > 0) {
    const choice = order.find((name) => unusedAvailable.includes(name)) || unusedAvailable[0];
    if (choice === "codex") return codexChoice();
    return { backend: choice };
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
  spillPrefix = "dag-shell",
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
  const effectiveSpillThreshold =
    Number.isFinite(Number(spillThreshold)) && Number(spillThreshold) > 0
      ? Math.floor(Number(spillThreshold))
      : DEFAULT_INLINE_LIMIT;
  const effectiveCaptureLimit =
    Number.isFinite(Number(maxCaptureChars)) && Number(maxCaptureChars) > 0
      ? Math.floor(Number(maxCaptureChars))
      : MAX_CAPTURE_CHARS;
  // Spill before the bounded in-memory capture starts dropping bytes, even if
  // a caller configured an unusually high inline spill threshold.
  const streamSpillTrigger = Math.min(effectiveSpillThreshold, effectiveCaptureLimit);
  const canStreamSpill = typeof jobsDir === "string" && jobsDir.length > 0;
  let spillFile = null;
  let spillFd = null;
  let spillActive = false;
  let spillFailed = false;

  const openSpillFile = () => {
    if (!canStreamSpill || spillActive || spillFailed) return;
    try {
      const outputsDir = path.join(jobsDir, "outputs");
      fs.mkdirSync(outputsDir, { recursive: true });
      const safePrefix = String(spillPrefix || "dag-shell")
        .replace(/[^a-z0-9_-]+/gi, "-")
        .slice(0, 32);
      const fileName = `${safePrefix}-${Date.now().toString(36)}-${crypto
        .randomBytes(6)
        .toString("hex")}.txt`;
      spillFile = path.join(outputsDir, fileName);
      spillFd = fs.openSync(spillFile, "w");
      const prefix = captured.text();
      if (prefix) fs.writeSync(spillFd, prefix);
      spillActive = true;
    } catch {
      spillFailed = true;
      spillActive = false;
      spillFile = null;
      try {
        if (spillFd !== null) fs.closeSync(spillFd);
      } catch {}
      spillFd = null;
    }
  };

  const appendCaptured = (text) => {
    if (typeof text !== "string" || text.length === 0) return;
    if (
      !spillActive &&
      !spillFailed &&
      canStreamSpill &&
      captured.total() + text.length > streamSpillTrigger
    ) {
      openSpillFile();
    }
    if (spillActive && spillFd !== null) {
      try {
        fs.writeSync(spillFd, text);
      } catch {
        spillFailed = true;
        spillActive = false;
        try {
          if (spillFd !== null) fs.closeSync(spillFd);
        } catch {}
        spillFd = null;
        if (spillFile) {
          try {
            fs.unlinkSync(spillFile);
          } catch {}
        }
        spillFile = null;
      }
    }
    captured.push(text);
  };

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
    let terminationRequested = false;

    const processGroupAlive = () => {
      if (!useProcessGroup || !child?.pid) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        return err?.code !== "ESRCH";
      }
    };

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      // Never disarm SIGKILL while the detached process group may still have
      // descendants alive after the direct shell exited.
      if (killTimer && (!terminationRequested || !processGroupAlive())) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const flushDecoders = () => {
      const stdoutRest = stdoutDecoder.end();
      const stderrRest = stderrDecoder.end();
      if (stdoutRest) {
        stdoutCaptured.push(stdoutRest);
        appendCaptured(stdoutRest);
      }
      if (stderrRest) {
        stderrCaptured.push(stderrRest);
        appendCaptured(stderrRest);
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
      terminationRequested = true;
      signalChild("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null;
          if (processGroupAlive() || !useProcessGroup) signalChild("SIGKILL");
        }, 250);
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
      const snapshot = captured.flush();
      const stdoutSnapshot = stdoutCaptured.flush();
      const stderrSnapshot = stderrCaptured.flush();
      if (spillFd !== null) {
        try {
          fs.closeSync(spillFd);
        } catch {}
        spillFd = null;
      }
      cleanup();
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
        spillFile: spillActive || spillFile ? spillFile : null,
        groupPid: child?.pid || null,
        terminationRequested,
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
        appendCaptured(text);
      }
    });
    child.stderr.on("data", (chunk) => {
      const text = stderrDecoder.write(chunk);
      if (text) {
        stderrCaptured.push(text);
        appendCaptured(text);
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

  if (useProcessGroup && raw.terminationRequested && raw.groupPid) {
    // Wait for descendants to leave the process group, bounded so a truly
    // unkillable process cannot wedge the DAG forever.
    await waitForProcessGroupExit(raw.groupPid, 1000);
  }

  const spillFn =
    resolveSpillFunction(spillOutput) ||
    (typeof jobsDir === "string" && jobsDir
      ? (text, options = {}) =>
          spillLargeOutput(text, {
            jobsDir,
            prefix: options.prefix || spillPrefix,
            inlineLimit: options.inlineLimit || effectiveSpillThreshold,
          })
      : null);
  let outputFile = raw.spillFile || undefined;
  let spillTruncated = false;
  // A streamed spill is complete by construction; the end-of-run callback is
  // only needed when no streaming destination was available.
  if (!outputFile && spillFn && (raw.totalChars > effectiveSpillThreshold || raw.droppedChars > 0)) {
    try {
      const spillResult = await spillFn(raw.text, {
        cwd: effectiveCwd,
        jobsDir,
        prefix: spillPrefix,
        maxTailLines: effectiveTailLines,
        inlineLimit: effectiveSpillThreshold,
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
  const captureIncomplete = raw.droppedChars > 0 && !raw.spillFile;
  const result = {
    ok: raw.exitCode === 0 && !raw.timedOut && !raw.aborted && !raw.spawnError,
    exitCode: raw.exitCode,
    durationMs: raw.durationMs,
    outputTail,
    stdoutTail: tailLines(raw.stdoutText, effectiveTailLines),
    stderrTail: tailLines(raw.stderrText || (raw.spawnError ? raw.spawnError : ""), effectiveTailLines),
    truncated: raw.droppedChars > 0 || Boolean(outputFile) || spillTruncated,
    totalChars: raw.totalChars,
    ...(captureIncomplete && raw.droppedChars > 0
      ? { outputPartial: true, droppedChars: raw.droppedChars }
      : {}),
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
    this.getCodexReviewModel =
      typeof options.getCodexReviewModel === "function" ? options.getCodexReviewModel : null;
    this.codexReviewModel =
      typeof options.codexReviewModel === "string" ? options.codexReviewModel : null;
    this.getPoolFamilies =
      typeof options.getPoolFamilies === "function" ? options.getPoolFamilies : null;
    this.poolFamilies =
      options.poolFamilies && typeof options.poolFamilies === "object"
        ? options.poolFamilies
        : null;
    this.now = typeof options.now === "function" ? options.now : Date.now;
    this.cleanupGraceMs =
      Number.isFinite(Number(options.cleanupGraceMs)) && Number(options.cleanupGraceMs) >= 0
        ? Math.floor(Number(options.cleanupGraceMs))
        : DEFAULT_CLEANUP_GRACE_MS;
    this.activeOwner = new Map();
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
    // Unique per-process/per-write temp names avoid cross-process collisions
    // on a fixed `<checkpoint>.tmp` path.
    const tmp = `${file}.${process.pid}.${Date.now()}.${crypto
      .randomBytes(6)
      .toString("hex")}.tmp`;
    state.updatedAt = isoFrom(this.now);
    try {
      fs.writeFileSync(
        tmp,
        JSON.stringify(state, (key, value) => (key.startsWith("__") ? undefined : value), 2),
        "utf8"
      );
      fs.renameSync(tmp, file);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw err;
    }
    return file;
  }

  _leaseKey(dagId) {
    return this.checkpointPath(dagId);
  }

  _lockPath(dagId, leaseKey = this._leaseKey(dagId)) {
    const checkpointFile =
      typeof leaseKey === "string" && leaseKey ? leaseKey : this.checkpointPath(dagId);
    return checkpointFile.replace(/\.json$/i, ".lock");
  }

  _readLockOwner(lockPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  _isProcessAlive(pid) {
    const numeric = Number(pid);
    if (!Number.isInteger(numeric) || numeric <= 0) return false;
    try {
      process.kill(numeric, 0);
      return true;
    } catch (err) {
      // EPERM means the process exists but belongs to another user; ESRCH is
      // the only reliable "dead/stale" signal. Unknown errors stay conservative.
      if (err?.code === "EPERM") return true;
      if (err?.code === "ESRCH") return false;
      return true;
    }
  }

  /**
   * Reclaim a confirmed-stale `lockPath` under a real kernel mutex on POSIX.
   * `fcntl.flock(LOCK_EX | LOCK_NB)` is released by the OS when the helper
   * process exits or is killed, so a crashed contender can never leave a
   * permanently-held `.reclaim` file behind. Returns `"ok"`, `"busy"`, or
   * `"unsupported"` (no python3 / flock unavailable); the caller falls back to
   * the file-based reclaim protocol for the unsupported case.
   */
  _reclaimStaleWithFlock(lockPath, payload) {
    if (process.platform === "win32") return "unsupported";
    const flockPath = `${lockPath}.flock`;
    const tmpPath = `${lockPath}.${process.pid}.${crypto
      .randomBytes(8)
      .toString("hex")}.tmp`;
    try {
      let fd = null;
      try {
        fd = fs.openSync(tmpPath, "wx", 0o600);
        fs.writeSync(fd, payload);
        try {
          fs.fsyncSync(fd);
        } catch {
          // fsync is best-effort on exotic filesystems.
        }
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      }
      const proc = spawnSync(
        "python3",
        [
          "-c",
          FLOCK_RECLAIM_SCRIPT,
          flockPath,
          lockPath,
          tmpPath,
          String(LOCK_UNREADABLE_GRACE_MS),
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15_000,
          windowsHide: true,
        }
      );
      if (proc.error) return "unsupported";
      if (proc.status === 0) return "ok";
      if (proc.status === 2) return "busy";
      return "unsupported";
    } catch {
      return "unsupported";
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  }

  /**
   * Short-lived cross-process mutex guarding stale-lease reclamation. Two
   * contenders that both observe the same dead-owner `lockPath` must not both
   * pass the identity check and unlink each other's freshly published live
   * lock, so inspection + unlink + re-publish happens only under
   * `${lockPath}.reclaim`. A stale reclaim file (dead PID, or unreadable for
   * longer than the grace window) is cleaned up; a live one fails fast.
   */
  _acquireReclaimLock(reclaimPath, payload, dagId) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let fd = null;
      let created = false;
      let writeError = null;
      try {
        fd = fs.openSync(reclaimPath, "wx", 0o600);
        created = true;
        fs.writeSync(fd, payload);
        try {
          fs.fsyncSync(fd);
        } catch {
          // fsync is best-effort on exotic filesystems.
        }
        return true;
      } catch (err) {
        if (err?.code !== "EEXIST") writeError = err;
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      }
      if (writeError) {
        if (created) {
          try {
            fs.unlinkSync(reclaimPath);
          } catch {}
        }
        throw new Error(`DAG ${dagId} is already running`);
      }

      let stat = null;
      try {
        stat = fs.statSync(reclaimPath);
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        throw new Error(`DAG ${dagId} is already running`);
      }
      const owner = this._readLockOwner(reclaimPath);
      const ownerPid = owner ? Number(owner.pid) : NaN;
      const ownerUsable = Number.isInteger(ownerPid) && ownerPid > 0;
      if (ownerUsable && this._isProcessAlive(ownerPid)) {
        throw new Error(`DAG ${dagId} is already running`);
      }
      if (!ownerUsable) {
        const age = Date.now() - stat.mtimeMs;
        if (!Number.isFinite(age) || age < LOCK_UNREADABLE_GRACE_MS) {
          throw new Error(`DAG ${dagId} is already running`);
        }
      }

      // Re-read and compare identity before unlinking so a reclaim lock
      // replaced by a live owner between the read and the unlink survives.
      let currentStat = null;
      try {
        currentStat = fs.statSync(reclaimPath);
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        throw new Error(`DAG ${dagId} is already running`);
      }
      const currentOwner = this._readLockOwner(reclaimPath);
      const sameInode =
        stat && currentStat.ino === stat.ino && currentStat.dev === stat.dev;
      const sameOwner =
        String(currentOwner?.pid ?? "") === String(owner?.pid ?? "") &&
        String(currentOwner?.token ?? "") === String(owner?.token ?? "");
      if (!sameInode || !sameOwner) continue;
      try {
        fs.unlinkSync(reclaimPath);
      } catch {
        // Another contender already cleaned it up; retry acquisition.
      }
    }
    throw new Error(`DAG ${dagId} is already running`);
  }

  _releaseReclaimLock(reclaimPath, token) {
    const current = this._readLockOwner(reclaimPath);
    if (!current) return;
    if (Number(current.pid) !== process.pid) return;
    if (token && current.token !== token) return;
    try {
      fs.unlinkSync(reclaimPath);
    } catch {
      // Already removed by cleanup.
    }
  }

  /**
   * Cross-process exclusive lease backed by an OS lockfile. The in-memory
   * `activeDags`/`activeOwner` guard remains authoritative inside one process;
   * the atomically published file extends that guarantee across separate
   * processes (for example two MCP transports or a CLI resume racing a running
   * job).
   *
   * Publication is a hard link from a fully written unique temp file, so the
   * visible `lockPath` is never empty or half-written: a contender either sees
   * no lock at all or a complete owner record.
   */
  _acquireDiskLease(dagId, leaseKey) {
    if (!this.dagsDir) return null;
    try {
      fs.mkdirSync(this.dagsDir, { recursive: true });
    } catch {
      return null;
    }
    const lockPath = this._lockPath(dagId, leaseKey);
    const token = crypto.randomBytes(8).toString("hex");
    const payload = JSON.stringify({
      pid: process.pid,
      dagId,
      token,
      acquiredAt: this._isoNow(),
    });

    const publish = () => {
      const tmpPath = `${lockPath}.${process.pid}.${token}.tmp`;
      try {
        let fd = null;
        try {
          fd = fs.openSync(tmpPath, "wx", 0o600);
          fs.writeSync(fd, payload);
          try {
            fs.fsyncSync(fd);
          } catch {
            // fsync is best-effort on exotic filesystems.
          }
        } finally {
          if (fd !== null) {
            try {
              fs.closeSync(fd);
            } catch {}
          }
        }
        try {
          // POSIX hard links are atomic and fail with EEXIST when lockPath is
          // already present, so the destination is never visible empty.
          fs.linkSync(tmpPath, lockPath);
          return { ok: true };
        } catch (err) {
          if (err?.code === "EEXIST") return { ok: false, code: "EEXIST" };
          if (err?.code === "EXDEV" || err?.code === "EPERM" || err?.code === "ENOSYS") {
            // Exotic filesystem without hard links: fall back to the previous
            // exclusive-create behavior only here, keeping O_EXCL semantics.
            let fallbackFd = null;
            try {
              fallbackFd = fs.openSync(lockPath, "wx", 0o600);
            } catch (fallbackErr) {
              if (fallbackErr?.code === "EEXIST") return { ok: false, code: "EEXIST" };
              throw fallbackErr;
            }
            try {
              fs.writeSync(fallbackFd, payload);
              try {
                fs.fsyncSync(fallbackFd);
              } catch {}
            } finally {
              try {
                fs.closeSync(fallbackFd);
              } catch {}
            }
            return { ok: true };
          }
          throw err;
        }
      } finally {
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = publish();
      if (result.ok) return { lockPath, token };

      let stat = null;
      let statError = null;
      try {
        stat = fs.statSync(lockPath);
      } catch (err) {
        statError = err;
      }

      // The lock vanished between EEXIST and stat: another contender cleaned
      // it up, so retrying publication is safe.
      if (statError?.code === "ENOENT") continue;

      const owner = this._readLockOwner(lockPath);
      const ownerPid = owner ? Number(owner.pid) : NaN;
      const ownerUsable = Number.isInteger(ownerPid) && ownerPid > 0;

      if (ownerUsable && this._isProcessAlive(ownerPid)) {
        throw new Error(`DAG ${dagId} is already running`);
      }

      if (!ownerUsable) {
        // Unreadable/malformed owner record. If we cannot even stat the file,
        // or it was just created, a live owner may still be publishing it, so
        // treat it as occupied and never unlink inside the grace window.
        if (statError) throw new Error(`DAG ${dagId} is already running`);
        const age = Date.now() - stat.mtimeMs;
        if (!Number.isFinite(age) || age < LOCK_UNREADABLE_GRACE_MS) {
          throw new Error(`DAG ${dagId} is already running`);
        }
      }

      // Stale: confirmed-dead PID, or an old unreadable/malformed record.
      // On POSIX prefer a real kernel mutex (`flock`): it cannot be abandoned
      // by a killed contender, so no `.reclaim` state can go stale. The fast
      // path above and live-owner rejection stay pure Node.js.
      const flockOutcome = this._reclaimStaleWithFlock(lockPath, payload);
      if (flockOutcome === "ok") return { lockPath, token };
      if (flockOutcome === "busy") throw new Error(`DAG ${dagId} is already running`);

      // Fallback (no python3 / flock unavailable): reclaiming is serialized
      // across processes by `${lockPath}.reclaim`: only its holder may
      // re-check lockPath, unlink a confirmed-stale lock, and immediately
      // publish its own temp file. Without this, two contenders both pass the
      // identity check and the slower one unlinks the winner's fresh live lock.
      const reclaimPath = `${lockPath}.reclaim`;
      const reclaimToken = crypto.randomBytes(8).toString("hex");
      this._acquireReclaimLock(
        reclaimPath,
        JSON.stringify({
          pid: process.pid,
          dagId,
          token: reclaimToken,
          acquiredAt: this._isoNow(),
        }),
        dagId
      );
      try {
        let currentStat = null;
        try {
          currentStat = fs.statSync(lockPath);
        } catch (err) {
          if (err?.code !== "ENOENT") {
            throw new Error(`DAG ${dagId} is already running`);
          }
        }
        if (currentStat) {
          const currentOwner = this._readLockOwner(lockPath);
          const currentPid = currentOwner ? Number(currentOwner.pid) : NaN;
          const currentUsable = Number.isInteger(currentPid) && currentPid > 0;
          if (currentUsable && this._isProcessAlive(currentPid)) {
            throw new Error(`DAG ${dagId} is already running`);
          }
          if (!currentUsable) {
            const age = Date.now() - currentStat.mtimeMs;
            if (!Number.isFinite(age) || age < LOCK_UNREADABLE_GRACE_MS) {
              throw new Error(`DAG ${dagId} is already running`);
            }
          }
          try {
            fs.unlinkSync(lockPath);
          } catch (err) {
            if (err?.code !== "ENOENT") {
              throw new Error(`DAG ${dagId} is already running`);
            }
          }
        }
        // Publish while still holding the reclaim lock so no contender can
        // observe the gap between the unlink and the new live lock.
        if (publish().ok) return { lockPath, token };
      } finally {
        this._releaseReclaimLock(reclaimPath, reclaimToken);
      }
    }
    throw new Error(`DAG ${dagId} is already running`);
  }

  _releaseDiskLease(owner) {
    if (!owner?.lockPath) return;
    const current = this._readLockOwner(owner.lockPath);
    if (!current) return;
    if (Number(current.pid) !== process.pid) return;
    if (current.dagId !== owner.dagId) return;
    if (owner.token && current.token !== owner.token) return;
    try {
      fs.unlinkSync(owner.lockPath);
    } catch {
      // Already removed by cleanup.
    }
  }

  _acquireLease(dagId, leaseKey = this._leaseKey(dagId)) {
    if (activeDags.has(leaseKey)) {
      throw new Error(`DAG ${dagId} is already running`);
    }
    const diskLease = this._acquireDiskLease(dagId, leaseKey);
    activeDags.add(leaseKey);
    this.activeOwner.set(leaseKey, {
      dagId,
      pid: process.pid,
      token: diskLease?.token,
      acquiredAt: this._isoNow(),
      lockPath: diskLease?.lockPath,
    });
    return leaseKey;
  }

  _releaseLease(leaseKey) {
    const owner = this.activeOwner.get(leaseKey);
    this._releaseDiskLease(owner);
    activeDags.delete(leaseKey);
    this.activeOwner.delete(leaseKey);
  }

  reserveDagLease(dagId) {
    const leaseKey = this._leaseKey(dagId);
    this._acquireLease(dagId, leaseKey);
    return leaseKey;
  }

  releaseDagLease(leaseKey) {
    this._releaseLease(leaseKey);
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

  async run(spec, { signal, onProgress, failFast, isAsync = false } = {}) {
    const dagId = `dag-${Math.floor(this.now())}-${crypto.randomBytes(4).toString("hex")}`;
    const leaseKey = this._leaseKey(dagId);
    this._acquireLease(dagId, leaseKey);
    try {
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
      return await this._executeState(state, {
        signal,
        onProgress,
        isAsync: isAsync === true,
        failFast: failFast === undefined ? spec?.failFast === true : Boolean(failFast),
        startedAt,
      });
    } finally {
      this._releaseLease(leaseKey);
    }
  }

  async resume(
    dagId,
    resumeOptions = {},
    { signal, onProgress, isAsync = false, leaseKey: reservedLeaseKey } = {}
  ) {
    let leaseKey = reservedLeaseKey;
    const ownsLease = !leaseKey;
    if (ownsLease) {
      leaseKey = this._leaseKey(dagId);
      // Acquire before loading even a byte of checkpoint state. Concurrent
      // runs/resumes then fail fast instead of racing each other's mutations.
      this._acquireLease(dagId, leaseKey);
    } else {
      const owner = this.activeOwner.get(leaseKey);
      if (!owner || owner.dagId !== dagId) {
        throw new Error(`DAG ${dagId} does not own the supplied execution lease.`);
      }
    }
    try {
      const state = this.loadCheckpoint(dagId);
      const plan = this._buildResumePlan(state, resumeOptions);
      state.status = "running";
      this._persist(state);
      if (plan.warnings.length > 0) state.resumeWarnings = plan.warnings;
      return await this._executeState(state, {
        signal,
        onProgress,
        isAsync: isAsync === true,
        failFast:
          resumeOptions.failFast === undefined ? plan.spec.failFast === true : Boolean(resumeOptions.failFast),
        startedAt: this.now(),
      });
    } finally {
      if (ownsLease) this._releaseLease(leaseKey);
    }
  }

  /**
   * Dry-run resume mutations against a checkpoint without persisting anything.
   * MCP uses this before queuing an async job so malformed mutations and cycles
   * fail synchronously, before a job id is created.
   */
  validateResume(dagId, resumeOptions = {}) {
    const state = this.loadCheckpoint(dagId);
    return this._buildResumePlan(state, resumeOptions);
  }

  _buildResumePlan(state, resumeOptions = {}) {
    if (!state.spec || !Array.isArray(state.spec.nodes)) {
      throw new Error(`DAG checkpoint ${state.dagId} has no node spec to resume.`);
    }
    if (!state.nodes || typeof state.nodes !== "object") state.nodes = {};

    const mutationArray = (name) => {
      const value = resumeOptions[name];
      if (value === undefined) return [];
      if (!Array.isArray(value)) throw new Error(`\`${name}\` must be an array.`);
      return value;
    };

    const spec = { ...state.spec, nodes: state.spec.nodes.map((node) => ({ ...node })) };
    if (typeof resumeOptions.preference === "string" && resumeOptions.preference.trim()) {
      spec.preference = resumeOptions.preference.trim().toLowerCase();
    }
    if (resumeOptions.maxConcurrency !== undefined) {
      if (!Number.isInteger(resumeOptions.maxConcurrency) || resumeOptions.maxConcurrency < 1) {
        throw new Error("`maxConcurrency` must be a positive integer.");
      }
      if (resumeOptions.maxConcurrency > DAG_LIMITS.maxConcurrency) {
        throw new Error(
          `\`maxConcurrency\` is ${resumeOptions.maxConcurrency} but the maximum is ${DAG_LIMITS.maxConcurrency}.`
        );
      }
      spec.maxConcurrency = resumeOptions.maxConcurrency;
    }
    const nodeById = new Map(spec.nodes.map((node) => [node.id, node]));
    const warnings = [];

    // 1) Patch existing nodes. Completed nodes are immutable unless forceRerun.
    const patchNodes = mutationArray("patchNodes");
    for (const patch of patchNodes) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch) || typeof patch.id !== "string") {
        throw new Error("`patchNodes` entries must be objects with a string `id`.");
      }
      const target = nodeById.get(patch.id);
      if (!target) throw new Error(`Cannot patch unknown node "${patch.id}".`);
      const nodeState = state.nodes[patch.id];
      const hasBackendPatch =
        Object.prototype.hasOwnProperty.call(patch, "backend") && patch.backend !== undefined;
      const hasModelPatch =
        Object.prototype.hasOwnProperty.call(patch, "model") && patch.model !== undefined;
      const hasCommandPatch =
        Object.prototype.hasOwnProperty.call(patch, "command") && patch.command !== undefined;
      const hasArgvPatch =
        Object.prototype.hasOwnProperty.call(patch, "argv") && patch.argv !== undefined;
      const hasReasoningEffortPatch =
        Object.prototype.hasOwnProperty.call(patch, "reasoningEffort") &&
        patch.reasoningEffort !== undefined;
      const patchedReasoningEffort = hasReasoningEffortPatch
        ? normalizeNodeReasoningEffort(patch, patch.id)
        : undefined;
      if (hasCommandPatch && hasArgvPatch) {
        throw new Error(
          `Cannot patch both \`command\` and \`argv\` on node "${patch.id}"; use exactly one execution mode.`
        );
      }
      const forceRerun = patch.forceRerun === true || resumeOptions.forceRerun === true;
      if (nodeState?.status === "completed" && !forceRerun) {
        warnings.push(
          `Ignored patch for completed node "${patch.id}" (pass forceRerun: true to rerun it).`
        );
        continue;
      }

      const oldResolvedCwd = target.resolvedCwd;
      for (const field of RESUME_PATCH_FIELDS) {
        if (field === "command" || field === "argv") continue;
        if (Object.prototype.hasOwnProperty.call(patch, field)) {
          if (patch[field] === undefined) continue;
          target[field] = Array.isArray(patch[field]) ? [...patch[field]] : patch[field];
        }
      }
      if (hasCommandPatch) {
        target.command = patch.command;
        delete target.argv;
      }
      if (hasArgvPatch) {
        target.argv = Array.isArray(patch.argv) ? [...patch.argv] : patch.argv;
        delete target.command;
      }
      if (hasReasoningEffortPatch) {
        target.reasoningEffort = patchedReasoningEffort;
      }
      if (Object.prototype.hasOwnProperty.call(patch, "cwd") && patch.cwd == null) {
        delete target.cwd;
      }
      target.id = patch.id;

      const newResolvedCwd =
        typeof target.cwd === "string"
          ? path.resolve(spec.defaultCwd || process.cwd(), target.cwd)
          : path.resolve(spec.defaultCwd || process.cwd(), ".");
      const cwdChanged =
        Object.prototype.hasOwnProperty.call(patch, "cwd") &&
        patch.cwd !== undefined &&
        canonicalPath(oldResolvedCwd || newResolvedCwd) !== canonicalPath(newResolvedCwd);
      const worktreeDisabled = target.worktree === false;
      if (cwdChanged || worktreeDisabled) {
        const existing = state.nodes[patch.id];
        if (existing) {
          existing.worktreePath = undefined;
          existing.worktreeRepoCwd = undefined;
          existing.branch = undefined;
          existing.effectiveWorkspace = undefined;
        }
      }

      this._resetNodeForRun(state, target, {
        resetAttempts: true,
        keepWorktree: !(cwdChanged || worktreeDisabled),
        preserveQuotaBackend: !hasBackendPatch,
        preserveQuotaModel: !hasModelPatch && !hasBackendPatch,
      });
    }

    // 2) Append new nodes. Full validation happens after re-planning mutations.
    const addNodes = mutationArray("addNodes");
    for (const added of addNodes) {
      if (!added || typeof added !== "object" || Array.isArray(added) || typeof added.id !== "string") {
        throw new Error("`addNodes` entries must be node objects with a string `id`.");
      }
      if (Object.prototype.hasOwnProperty.call(added, "command") &&
          Object.prototype.hasOwnProperty.call(added, "argv") &&
          added.command !== undefined &&
          added.argv !== undefined) {
        throw new Error(
          `Node "${added.id}" cannot set both \`command\` and \`argv\`; use exactly one execution mode.`
        );
      }
      if (nodeById.has(added.id)) {
        throw new Error(`Cannot add node "${added.id}"; the id already exists.`);
      }
      const addedReasoningEffort = normalizeNodeReasoningEffort(added, added.id);
      const copy = { ...added };
      if (Array.isArray(copy.dependsOn)) copy.dependsOn = [...copy.dependsOn];
      if (addedReasoningEffort !== undefined) copy.reasoningEffort = addedReasoningEffort;
      spec.nodes.push(copy);
      nodeById.set(copy.id, copy);
    }

    // 3) Rewire dependencies (supports inserting a fix node between nodes).
    const rewires = mutationArray("rewireDependencies");
    for (const rewire of rewires) {
      if (
        !rewire ||
        typeof rewire !== "object" ||
        Array.isArray(rewire) ||
        typeof rewire.nodeId !== "string"
      ) {
        throw new Error("`rewireDependencies` entries must be objects with a string `nodeId`.");
      }
      const target = nodeById.get(rewire.nodeId);
      if (!target) throw new Error(`Cannot rewire unknown node "${rewire.nodeId}".`);
      if (
        !Array.isArray(rewire.dependsOn) ||
        rewire.dependsOn.some((id) => typeof id !== "string" || !id.trim())
      ) {
        throw new Error(
          `rewireDependencies for "${rewire.nodeId}" requires a non-empty string \`dependsOn\` array.`
        );
      }
      target.dependsOn = [...rewire.dependsOn];
    }

    // 4) Skip confirmed false-positive nodes before retryFailed resets statuses.
    const skipNodes = mutationArray("skipNodes");
    const skipIds = new Set();
    for (const id of skipNodes) {
      if (typeof id !== "string" || !id.trim()) {
        throw new Error("`skipNodes` entries must be non-empty node id strings.");
      }
      skipIds.add(id);
    }
    for (const id of skipIds) {
      const nodeSpec = nodeById.get(id);
      if (!nodeSpec) throw new Error(`Cannot skip unknown node "${id}".`);
      const existing = state.nodes[id] || this._initStateNode(nodeSpec);
      existing.dependsOn = [...(nodeSpec.dependsOn || [])];
      existing.status = "skipped";
      existing.errorInfo = undefined;
      existing.errorTail = undefined;
      existing.reportBeforeFallback = false;
      // Resolved backend/model pins are intentionally preserved: only an
      // explicit backend/model patch may replace them.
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
        // A quota pause is pinned to the backend/model that was actually
        // attempted until a patch explicitly overrides it.
        if (nodeState.resolvedBackend) nodeState.backend = nodeState.resolvedBackend;
        else if (node.backend !== undefined) nodeState.backend = node.backend;
        if (nodeState.resolvedModel) nodeState.model = nodeState.resolvedModel;
        else if (node.model !== undefined) nodeState.model = node.model;
        nodeState.cwd = node.resolvedCwd;
        if (!willNodeUseWorktree(node, spec, new Set(state.concurrentWriteNodeIds))) {
          const currentRepo = canonicalPath(node.resolvedCwd);
          if (
            nodeState.worktreeRepoCwd &&
            canonicalPath(nodeState.worktreeRepoCwd) !== currentRepo
          ) {
            nodeState.worktreePath = undefined;
            nodeState.worktreeRepoCwd = undefined;
            nodeState.branch = undefined;
          }
        }
      }
    }
    // Drop checkpoint entries that no longer exist in the plan (defensive).
    for (const id of Object.keys(state.nodes)) {
      if (!nodeById.has(id)) delete state.nodes[id];
    }

    return { state, spec, validation, warnings };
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

  _resetNodeForRun(
    state,
    nodeSpec,
    {
      resetAttempts = false,
      keepWorktree = true,
      preserveQuotaBackend = true,
      preserveQuotaModel = true,
    } = {}
  ) {
    let nodeState = state.nodes[nodeSpec.id];
    if (!nodeState) nodeState = this._initStateNode(nodeSpec);
    const previousResolvedBackend =
      nodeState.resolvedBackend ||
      (nodeState.backend && nodeState.backend !== "auto" ? nodeState.backend : undefined);
    const previousResolvedModel = nodeState.resolvedModel || nodeState.model;
    const previousSameFamilyFallback = nodeState.sameFamilyFallback === true;
    // Carry the resolved pin across paused_quota, failed, cancelled, pending,
    // and repeated prompt-only resumes. Only an explicit backend/model patch
    // clears it.
    const pinBackend = preserveQuotaBackend !== false;
    const pinModel = preserveQuotaModel !== false;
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
    nodeState.scopeAudit = undefined;
    nodeState.scopeViolations = undefined;
    nodeState.scopeViolationCount = undefined;
    nodeState.outputPartial = undefined;
    nodeState.droppedChars = undefined;
    nodeState.sameFamilyFallback =
      pinBackend && pinModel && previousSameFamilyFallback ? true : undefined;
    nodeState.verdictParseWarning = undefined;
    nodeState.effectiveWorkspace = undefined;
    nodeState.resolvedBackend = pinBackend ? previousResolvedBackend : undefined;
    nodeState.resolvedModel = pinModel ? previousResolvedModel : undefined;
    nodeState.backend =
      pinBackend && previousResolvedBackend ? previousResolvedBackend : nodeSpec.backend;
    nodeState.model = pinModel && previousResolvedModel ? previousResolvedModel : nodeSpec.model;
    nodeState.poolId = undefined;
    nodeState.cwd = nodeSpec.resolvedCwd;
    if (!keepWorktree) {
      nodeState.worktreePath = undefined;
      nodeState.worktreeRepoCwd = undefined;
      nodeState.branch = undefined;
    }
    state.nodes[nodeSpec.id] = nodeState;
    return nodeState;
  }

  // -- scheduling -----------------------------------------------------------

  async _executeState(
    state,
    { signal, onProgress, failFast, startedAt, isAsync = false } = {}
  ) {
    const start = Number.isFinite(startedAt) ? startedAt : this.now();
    const activeInvocations = new Set();
    let cleanupWaitDone = false;
    const emit = (event) =>
      this._emit(onProgress, {
        dagId: state.dagId,
        ...event,
      });
    const controllers = new Set();
    let cancelled = false;
    let wakeScheduler = () => {};
    const abortWake = new Promise((resolve) => {
      wakeScheduler = resolve;
    });

    const abortAll = (reason) => {
      if (cancelled) return;
      cancelled = true;
      // Defer node-level cancelled checkpoint writes until child cleanup has
      // been awaited by the main scheduler.
      state.__cancelling = true;
      wakeScheduler();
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
          state.__cancelling = true;
          const cleanupDeadline = Date.now() + this.cleanupGraceMs;
          await this._waitForPromises(
            Array.from(running.values()).map((entry) => entry.promise),
            Math.max(0, cleanupDeadline - Date.now())
          );
          running.clear();
          // Let child processes/backends observe the abort and finish their own
          // cleanup before the terminal cancelled checkpoint is written. The
          // whole phase shares one bounded grace window.
          await this._waitForInvocationCleanup(
            activeInvocations,
            Math.max(0, cleanupDeadline - Date.now())
          );
          cleanupWaitDone = true;
          state.__cancelling = false;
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
                  isAsync,
                  activeInvocations,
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

        await Promise.race([
          ...Array.from(running.values()).map((entry) => entry.promise),
          abortWake,
        ]);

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

    // External AbortSignal cancellation already awaited cleanup in the loop;
    // this covers an abort that arrived between scheduler iterations. failFast
    // also aborts sibling in-flight branches, so wait the same bounded grace
    // window for their backend turns to settle before the terminal checkpoint
    // is written and the lease is released.
    if ((signal?.aborted || stopScheduling) && !cleanupWaitDone) {
      const cleanupDeadline = Date.now() + this.cleanupGraceMs;
      await this._waitForPromises(
        Array.from(running.values()).map((entry) => entry.promise),
        Math.max(0, cleanupDeadline - Date.now())
      );
      running.clear();
      await this._waitForInvocationCleanup(
        activeInvocations,
        Math.max(0, cleanupDeadline - Date.now())
      );
      cleanupWaitDone = true;
    }
    // Any node still pending/running after the loop is unfinished.
    if (!cancelled) {
      this._applyBlockedState(state);
    }
    const finalStatus = this._deriveStatus(state);
    state.status = finalStatus;
    state.cancelled = finalStatus === "cancelled";
    state.__finalized = true;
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

  _dependencySatisfied(state, depId, seen = new Set()) {
    if (seen.has(depId)) return true;
    const dep = state.nodes[depId];
    if (!dep) return false;
    if (dep.status === "completed") return true;
    if (dep.status !== "skipped") return false;
    // Skipping bridge must not bypass bridge's own non-skipped ancestors:
    // A -> bridge(skipped) -> B still waits for A.
    seen.add(depId);
    return (dep.dependsOn || []).every((ancestorId) =>
      this._dependencySatisfied(state, ancestorId, seen)
    );
  }

  _findBlockingDependency(state, depId, seen = new Set()) {
    if (seen.has(depId)) return null;
    const dep = state.nodes[depId];
    if (!dep) return null;
    if (TERMINAL_FAILURE_STATUSES.has(dep.status)) return depId;
    if (dep.status !== "skipped") return null;
    seen.add(depId);
    for (const ancestorId of dep.dependsOn || []) {
      const blocking = this._findBlockingDependency(state, ancestorId, seen);
      if (blocking) return blocking;
    }
    return null;
  }

  _readyNodeIds(state) {
    return (state.topoOrder || []).filter((id) => {
      const node = state.nodes[id];
      if (!node || node.status !== "pending") return false;
      return (node.dependsOn || []).every((depId) =>
        this._dependencySatisfied(state, depId)
      );
    });
  }

  _applyBlockedState(state) {
    let changed = false;
    for (const id of state.topoOrder || Object.keys(state.nodes)) {
      const node = state.nodes[id];
      if (!node || node.status !== "pending") continue;
      let failingDep = null;
      for (const depId of node.dependsOn || []) {
        failingDep = this._findBlockingDependency(state, depId);
        if (failingDep) break;
      }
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

  _upstreamWorkerBackends(state, nodeSpec) {
    const backends = [];
    for (const ancestorId of this._ancestorIds(state, nodeSpec.id)) {
      const ancestor = state.nodes[ancestorId];
      if (!ancestor || ancestor.kind !== "worker") continue;
      const specNode = state.spec?.nodes?.find((n) => n.id === ancestorId) || null;
      const rawResolved =
        typeof ancestor.resolvedBackend === "string" && ancestor.resolvedBackend.trim()
          ? ancestor.resolvedBackend.trim()
          : null;
      let candidate = rawResolved || ancestor.backend;
      if (candidate === "acp") {
        const agent =
          (typeof ancestor.agent === "string" && ancestor.agent.trim()) ||
          (typeof specNode?.agent === "string" && specNode.agent.trim()) ||
          "";
        if (agent) candidate = `acp:${agent}`;
      }
      if (candidate && candidate !== "auto") {
        backends.push(candidate);
      }
    }
    return backends;
  }

  async _prepareNode(state, nodeSpec, nodeState, { signal } = {}) {
    let worktreePath = nodeState.worktreePath;
    let branch = nodeState.branch;
    let cwd;

    const concurrentWriteIds = new Set(state.concurrentWriteNodeIds || []);
    const needsWorktree = willNodeUseWorktree(nodeSpec, state.spec, concurrentWriteIds);
    const targetRepoCwd = canonicalPath(nodeSpec.resolvedCwd);

    if (needsWorktree) {
      const existingCandidates = [
        {
          worktreePath: nodeState.worktreePath,
          worktreeRepoCwd: nodeState.worktreeRepoCwd,
          branch: nodeState.branch,
        },
        ...(state.createdWorktrees || [])
          .filter((entry) => entry.nodeId === nodeSpec.id)
          .reverse(),
      ];
      const reusable = existingCandidates.find(
        (entry) =>
          typeof entry?.worktreePath === "string" &&
          entry.worktreePath &&
          fs.existsSync(entry.worktreePath) &&
          entry.worktreeRepoCwd &&
          canonicalPath(entry.worktreeRepoCwd) === targetRepoCwd
      );
      if (reusable) {
        worktreePath = reusable.worktreePath;
        branch = reusable.branch;
        nodeState.worktreeRepoCwd = targetRepoCwd;
      } else {
        // A stale worktree from a previous cwd/config must never leak into a
        // fresh repository. Historical state.createdWorktrees entries remain.
        worktreePath = undefined;
        branch = undefined;
        nodeState.worktreePath = undefined;
        nodeState.worktreeRepoCwd = undefined;
        nodeState.branch = undefined;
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
        const created = await this.createWorktree(
          {
            repoCwd: targetRepoCwd,
            name: nodeSpec.worktreeName || nodeSpec.id,
            symlinkDirs: nodeSpec.symlinkDirs ?? state.spec.symlinkDirs,
            copyEnv: nodeSpec.copyEnv === true,
          },
          {
            signal,
            timeoutMs: Number.isInteger(nodeSpec.timeoutMs) ? nodeSpec.timeoutMs : undefined,
          }
        );
        if (state.__finalized || signal?.aborted) {
          // Never let a late worktree creation overwrite the terminal
          // cancelled checkpoint after the bounded cleanup grace expired.
          throw makeAbortError("DAG execution cancelled");
        }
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
            repoCwd: targetRepoCwd,
            worktreeRepoCwd: targetRepoCwd,
            worktreePath,
            branch,
            createdAt: this._isoNow(),
          },
        ];
        this._persist(state);
      }
      nodeState.worktreePath = worktreePath;
      nodeState.worktreeRepoCwd = targetRepoCwd;
      nodeState.branch = branch;
      cwd = worktreePath;
    } else {
      if (nodeSpec.kind === "worker") {
        worktreePath = undefined;
        branch = undefined;
        nodeState.worktreePath = undefined;
        nodeState.worktreeRepoCwd = undefined;
        nodeState.branch = undefined;
      }
      if (
        (nodeSpec.kind === "shell" || nodeSpec.kind === "review") &&
        nodeSpec.cwd === undefined &&
        (nodeSpec.dependsOn || []).length > 0
      ) {
        const workspaces = new Map();
        for (const depId of nodeSpec.dependsOn) {
          const upstream = state.nodes[depId];
          if (!upstream) continue;
          const workspace =
            upstream.effectiveWorkspace ||
            upstream.worktreePath ||
            (upstream.status === "skipped" ? undefined : upstream.cwd);
          if (workspace) workspaces.set(canonicalPath(workspace), workspace);
        }
        if (workspaces.size > 1) {
          throw new Error(
            `Node "${nodeSpec.id}" fans in dependencies from distinct workspaces (` +
              `${[...workspaces.values()].join(", ")}) but omits an explicit \`cwd\`. ` +
              `Run per-worktree verification nodes, or set an explicit integration \`cwd\`.`
          );
        }
        cwd = workspaces.values().next().value || nodeSpec.resolvedCwd;
      } else {
        cwd = nodeSpec.resolvedCwd;
      }
    }

    nodeState.cwd = cwd;
    nodeState.effectiveWorkspace =
      typeof worktreePath === "string" && worktreePath ? worktreePath : cwd;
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
      if (model === undefined && recommendation.model) model = recommendation.model;
      if (reasoningEffort === undefined && recommendation.reasoningEffort !== undefined) {
        reasoningEffort = recommendation.reasoningEffort;
      }
      poolId = recommendation.poolId || poolId;
    }

    if (nodeSpec.kind === "review" && backend === "auto") {
      const upstreamBackends = this._upstreamWorkerBackends(state, nodeSpec);
      const availableBackends = {
        codex: Boolean(this.isBackendAvailable("codex")),
        dsh: Boolean(this.isBackendAvailable("dsh")),
        zcode: Boolean(this.isBackendAvailable("zcode")),
        cc: Boolean(this.isBackendAvailable("cc")),
      };
      const selection = selectCrossFamilyReviewBackend({
        upstreamBackends,
        availableBackends,
        preferredFallback:
          nodeSpec.preferredFallback || state.spec.preferredFallback || "codex",
        codexReviewModel: this.getCodexReviewModel
          ? this.getCodexReviewModel()
          : this.codexReviewModel,
        poolFamilies: this.getPoolFamilies ? this.getPoolFamilies() : this.poolFamilies,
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
      if (model === undefined && selection.model) model = selection.model;
      if (reasoningEffort === undefined && selection.reasoningEffort !== undefined) {
        reasoningEffort = selection.reasoningEffort;
      }
      nodeState.sameFamilyFallback = selection.sameFamilyFallback === true ? true : undefined;
      recommendation = selection;
    } else if (nodeSpec.kind === "review" && backend !== "auto") {
      // A review resumed with a pinned backend skips auto-selection. Recompute
      // (or preserve) the same-family marker from the pinned reviewer and the
      // actual upstream authors so it is never silently dropped on resume.
      const upstreamBackends = this._upstreamWorkerBackends(state, nodeSpec);
      if (upstreamBackends.length > 0) {
        const pinnedBackend = normalizeBackendName(backend);
        const families = this.getPoolFamilies ? this.getPoolFamilies() : this.poolFamilies;
        const sameFamily = upstreamBackends.some((upstream) => {
          const upstreamBackend = normalizeBackendName(upstream);
          if (upstreamBackend === pinnedBackend) return true;
          if (!families || typeof families !== "object") return false;
          return (
            familyForPool(families, pinnedBackend) === familyForPool(families, upstreamBackend)
          );
        });
        nodeState.sameFamilyFallback = sameFamily ? true : undefined;
      }
    }

    nodeState.backend = backend;
    nodeState.model = model;
    nodeState.reasoningEffort = reasoningEffort;
    nodeState.poolId = poolId;
    if (backend && backend !== "auto") nodeState.resolvedBackend = backend;
    if (typeof model === "string" && model) nodeState.resolvedModel = model;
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
    // Runtime defense-in-depth: validation rejects these shapes, but a caller
    // can still hand a hand-built spec straight to _effectiveNodeSpec.
    if (containsNodePlaceholder(effective.command)) {
      throw new Error(
        `Shell node "${nodeSpec.id}" cannot interpolate {{nodes.*}} inside \`command\`.`
      );
    }
    if (Array.isArray(effective.argv)) {
      if (containsNodePlaceholder(effective.argv[0])) {
        throw new Error(
          `Shell node "${nodeSpec.id}" cannot interpolate {{nodes.*}} inside \`argv[0]\`.`
        );
      }
      effective.argv = effective.argv.map((arg, index) =>
        index > 0 && typeof arg === "string"
          ? interpolateNodeTemplate(arg, results)
          : arg
      );
    }
    return effective;
  }

  _invokeNode(state, nodeSpec, prep, { signal, onProgress, isAsync = false } = {}) {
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
      effectiveWorkspace: prep.worktreePath || prep.cwd,
      worktreePath: prep.worktreePath,
      branch: prep.branch,
      backend: prep.backend,
      model: prep.model,
      poolId: prep.poolId,
      reasoningEffort: prep.reasoningEffort,
      recommendation: prep.recommendation,
      permissionPolicy: nodeSpec.permissionPolicy,
      attempt: state.nodes[nodeSpec.id]?.attempts || 1,
      isAsync: isAsync === true,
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
      // Stream oversized shell output straight to disk in production so early
      // bytes are never dropped at the in-memory capture limit. `spillOutput`
      // remains the fallback when no jobs directory exists or disk streaming
      // itself fails.
      ...(this.dagsDir ? { jobsDir: path.dirname(this.dagsDir) } : {}),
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
    const verdictParseWarning =
      typeof raw.verdictParseWarning === "string"
        ? truncateText(raw.verdictParseWarning, 1000)
        : typeof raw.parseWarning === "string"
          ? truncateText(raw.parseWarning, 1000)
          : undefined;

    const diffStat = raw.diffStat ?? raw.scopeAudit?.diffStat;
    const auditViolations = raw.scopeAudit?.violations;
    const scopeAudit =
      raw.scopeAudit && typeof raw.scopeAudit === "object" && !Array.isArray(raw.scopeAudit)
        ? raw.scopeAudit
        : undefined;
    const scopeViolationsRaw =
      Array.isArray(auditViolations) && auditViolations.length > 0
        ? auditViolations
        : raw.scopeViolations ?? auditViolations;
    const scopeViolations = Array.isArray(scopeViolationsRaw)
      ? scopeViolationsRaw.slice(0, 40)
      : scopeViolationsRaw;
    const normalizedScopeViolations =
      scopeViolations === undefined || scopeViolations === null ? [] : scopeViolations;
    const scopeViolationCount = scopeViolationCountOf(normalizedScopeViolations);
    const hasScopeFields = Boolean(scopeAudit) || scopeViolations !== undefined;
    const rawBackend = normalizeBackendName(raw.backend);
    const resultBackend =
      rawBackend && rawBackend !== "auto" ? rawBackend : prep.backend;

    const effectiveWorkspace =
      prep.worktreePath ||
      prep.cwd ||
      (typeof raw.effectiveWorkspace === "string" && raw.effectiveWorkspace) ||
      (typeof raw.worktreePath === "string" && raw.worktreePath);

    return {
      summary: truncateText(summarySource, SUMMARY_LIMIT),
      ...(outputFile ? { outputFile } : {}),
      ...(effectiveWorkspace ? { effectiveWorkspace } : {}),
      ...(Number.isInteger(raw.exitCode) ? { exitCode: raw.exitCode } : {}),
      ...(resultBackend ? { backend: resultBackend } : {}),
      ...(raw.model || prep.model ? { model: raw.model || prep.model } : {}),
      ...(raw.poolId || prep.poolId ? { poolId: raw.poolId || prep.poolId } : {}),
      ...(typeof raw.worktreePath === "string" ? { worktreePath: raw.worktreePath } : {}),
      ...(typeof raw.branch === "string" ? { branch: raw.branch } : {}),
      ...(diffStat !== undefined ? { diffStat } : {}),
      ...(hasScopeFields
        ? {
            ...(scopeAudit ? { scopeAudit } : {}),
            scopeViolations: Array.isArray(normalizedScopeViolations)
              ? [...normalizedScopeViolations]
              : normalizedScopeViolations,
            scopeViolationCount,
          }
        : {}),
      ...(verdict ? { verdict } : {}),
      ...(findings ? { findings } : {}),
      ...(evidenceWarnings ? { verdictEvidenceWarnings: evidenceWarnings } : {}),
      ...(consistencyWarning ? { verdictConsistencyWarning: consistencyWarning } : {}),
      ...(verdictParseWarning ? { verdictParseWarning } : {}),
      ...(raw.outputPartial === true ? { outputPartial: true } : {}),
      ...(Number.isInteger(raw.droppedChars) && raw.droppedChars > 0
        ? { droppedChars: raw.droppedChars }
        : {}),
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

  /**
   * Extracts partial `scopeAudit` evidence from a thrown/aborted backend error
   * so failed and cancelled nodes keep the audit the backend already produced
   * (runCodex/runPooledBackend attach it before surfacing the failure).
   */
  _scopeAuditFields(err) {
    const audit =
      err?.scopeAudit && typeof err.scopeAudit === "object" && !Array.isArray(err.scopeAudit)
        ? err.scopeAudit
        : undefined;
    const violations = audit ? audit.violations ?? err?.scopeViolations : err?.scopeViolations;
    if (!audit && violations === undefined) return null;
    const fields = {};
    if (audit) fields.scopeAudit = audit;
    // scopeAudit, scopeViolations, and scopeViolationCount always move
    // together: a clean audit clears stale violation state instead of leaving
    // an old `scopeViolationCount` behind.
    const normalizedViolations =
      violations === undefined || violations === null
        ? []
        : Array.isArray(violations)
          ? violations.slice(0, 40)
          : violations;
    fields.scopeViolations = normalizedViolations;
    fields.scopeViolationCount = scopeViolationCountOf(normalizedViolations);
    return Object.keys(fields).length > 0 ? fields : null;
  }

  _finishTiming(nodeState) {
    nodeState.finishedAt = this._isoNow();
    nodeState.durationMs = this._durationSince(nodeState.startedAt);
  }

  _completeNode(state, nodeSpec, nodeState, normalized) {
    if (state.__finalized) return;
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
    if (state.__finalized) return;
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
    if (state.__finalized) return;
    this._applyNormalized(nodeState, normalized);
    nodeState.status = "paused_quota";
    nodeState.resolvedBackend =
      nodeState.backend && nodeState.backend !== "auto"
        ? nodeState.backend
        : info?.backend && info.backend !== "auto"
          ? info.backend
          : undefined;
    nodeState.resolvedModel = nodeState.model;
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
    // During an executor-level cancellation the terminal checkpoint is written
    // only after bounded child cleanup settles.
    if (!state.__cancelling && !state.__finalized) this._persist(state);
    this._emit(state.__onProgress, {
      dagId: state.dagId,
      type: "node_cancelled",
      nodeId: nodeSpec.id,
      kind: nodeSpec.kind,
      status: "cancelled",
    });
  }

  async _waitForPromises(promises, timeoutMs = this.cleanupGraceMs) {
    const pending = Array.from(promises || []).filter(
      (promise) => promise && typeof promise.then === "function"
    );
    if (pending.length === 0) return true;
    if (timeoutMs <= 0) return false;
    let timer = null;
    const allSettled = Promise.allSettled(pending).then(() => true);
    const bounded = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([allSettled, bounded]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _waitForInvocationCleanup(activeInvocations, timeoutMs = this.cleanupGraceMs) {
    if (!activeInvocations || activeInvocations.size === 0) return true;
    const settled = await this._waitForPromises(activeInvocations, timeoutMs);
    return settled && activeInvocations.size === 0;
  }

  async _invokeWithAbort(
    invoke,
    signal,
    activeInvocations = null,
    onLateError = null,
    onLateResult = null
  ) {
    const promise = Promise.resolve().then(invoke);
    // An aborted invocation may still settle later with partial diagnostics
    // (for example `err.scopeAudit` or a structured cancelled result carrying
    // `scopeAudit`); forward either outcome to the node so the terminal
    // checkpoint written after bounded cleanup keeps it.
    const captureLateError = (err) => {
      if (typeof onLateError !== "function") return;
      try {
        onLateError(err);
      } catch {
        // Diagnostics must never break cancellation.
      }
    };
    const captureLateResult = (value) => {
      if (typeof onLateResult !== "function") return;
      try {
        onLateResult(value);
      } catch {
        // Diagnostics must never break cancellation.
      }
    };
    const captureLateSettlement = () => {
      promise.then(captureLateResult, captureLateError);
    };
    if (activeInvocations) {
      activeInvocations.add(promise);
      const remove = () => activeInvocations.delete(promise);
      promise.then(remove, remove);
    }
    if (!signal) return promise;
    if (signal.aborted) {
      captureLateSettlement();
      return { __dagAborted: true };
    }
    return new Promise((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        captureLateSettlement();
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

  async _executeNode(
    state,
    nodeSpec,
    { signal, onProgress, isAsync = false, activeInvocations = null } = {}
  ) {
    const nodeState = state.nodes[nodeSpec.id];
    if (!nodeState || state.__finalized) return;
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
      // Each attempt starts with clean scope evidence so a retry that passes
      // can never inherit a previous attempt's `scopeViolationCount`.
      nodeState.scopeAudit = undefined;
      nodeState.scopeViolations = undefined;
      nodeState.scopeViolationCount = undefined;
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
              isAsync,
            }),
          signal,
          activeInvocations,
          (lateError) => {
            const lateAudit = this._scopeAuditFields(lateError);
            if (lateAudit) this._applyNormalized(nodeState, lateAudit);
          },
          (lateResult) => {
            const lateAudit = this._scopeAuditFields(lateResult);
            if (lateAudit) this._applyNormalized(nodeState, lateAudit);
          }
        );
      } catch (err) {
        const auditFields = this._scopeAuditFields(err);
        if (auditFields) this._applyNormalized(nodeState, auditFields);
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
        const abortAudit = this._scopeAuditFields(rawResult);
        if (abortAudit) this._applyNormalized(nodeState, abortAudit);
        this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
        return;
      }

      const normalized = this._normalizeNodeResult(rawResult, { nodeSpec, prep });
      const failure = detectResultFailure(rawResult, prep.backend);
      // Persist the production backend's actual model/backend so a later
      // prompt-only resume keeps the same resolved pin.
      if (normalized.backend && normalized.backend !== "auto") {
        nodeState.resolvedBackend = normalized.backend;
      }
      if (typeof normalized.model === "string" && normalized.model) {
        nodeState.resolvedModel = normalized.model;
      }
      const scopeViolations = normalized.scopeViolations;
      const scopeViolationCount = Array.isArray(scopeViolations)
        ? scopeViolations.length
        : typeof scopeViolations === "string"
          ? (scopeViolations.trim() ? 1 : 0)
          : scopeViolations && typeof scopeViolations === "object"
            ? Object.keys(scopeViolations).length
            : 0;

      if (failure?.aborted) {
        // A directly returned `{ status: "cancelled", scopeAudit }` must keep
        // the audit it already produced before the node becomes terminal.
        const directAudit = this._scopeAuditFields(rawResult);
        if (directAudit) this._applyNormalized(nodeState, directAudit);
        this._cancelNode(state, nodeSpec, nodeState, "DAG execution cancelled.");
        return;
      }
      // A review is read-only by design. Any scopeAudit violations mean the
      // reviewer (or its wrapper) wrote outside its allowed scope, so an
      // "ACCEPTED" verdict can never be trusted as completed.
      if (nodeSpec.kind === "review" && scopeViolationCount > 0) {
        const message =
          `Review node "${nodeSpec.id}" changed files outside its allowed scope ` +
          `(${scopeViolationCount} violation(s)).`;
        this._failNode(state, nodeSpec, nodeState, {
          info: {
            errorKind: "scope_violation",
            backend: normalized.backend || prep.backend,
            retryable: false,
            reportBeforeFallback: false,
            message,
          },
          errorTail: message,
          normalized,
          errorKind: "scope_violation",
        });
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
      if (nodeSpec.kind === "review") {
        let parsedVerdict =
          rawResult?.parsedVerdict && typeof rawResult.parsedVerdict === "object"
            ? rawResult.parsedVerdict
            : rawResult?.verdict && typeof rawResult.verdict === "object"
              ? rawResult.verdict
              : undefined;
        let parseWarning =
          typeof rawResult?.verdictParseWarning === "string"
            ? rawResult.verdictParseWarning
            : typeof rawResult?.parseWarning === "string"
              ? rawResult.parseWarning
              : undefined;
        let consistencyWarning;
        let evidenceWarnings;
        // Defense in depth: a caller that injects a parsedVerdict directly must
        // still pass the same strict nested-item validation as the parser.
        if (parsedVerdict && parseWarning === undefined) {
          const validation = validateVerdictObject(parsedVerdict);
          if (!validation.ok) {
            parseWarning = `Malformed parsed verdict: ${validation.warning}`;
            parsedVerdict = undefined;
          } else {
            // validateVerdictObject downgrades an ACCEPTED verdict carrying
            // critical/high findings to REJECTED. The gate must honor the
            // validated verdict, not the original object, or the downgrade is
            // silently discarded and downstream nodes run on bad work.
            if (validation.verdict && typeof validation.verdict === "object") {
              parsedVerdict = validation.verdict;
            }
            if (typeof validation.consistencyWarning === "string") {
              consistencyWarning = validation.consistencyWarning;
            }
            if (Array.isArray(validation.evidenceWarnings)) {
              evidenceWarnings = validation.evidenceWarnings
                .slice(0, 20)
                .map((warning) => truncateText(String(warning), 500));
            }
          }
        }
        // Persist the validated verdict and its diagnostics so a downgraded
        // rejection is visible in the DAG result/checkpoint.
        if (parsedVerdict?.verdict) normalized.verdict = parsedVerdict.verdict;
        if (consistencyWarning) {
          normalized.verdictConsistencyWarning = truncateText(consistencyWarning, 1000);
        }
        if (evidenceWarnings && evidenceWarnings.length > 0) {
          const merged = Array.isArray(normalized.verdictEvidenceWarnings)
            ? [...normalized.verdictEvidenceWarnings]
            : [];
          for (const warning of evidenceWarnings) {
            if (!merged.includes(warning)) merged.push(warning);
          }
          normalized.verdictEvidenceWarnings = merged.slice(0, 20);
        }
        if (parsedVerdict?.verdict !== "ACCEPTED" || parseWarning !== undefined) {
          const rejected = parsedVerdict?.verdict === "REJECTED";
          const message =
            parseWarning ||
            normalized.summary ||
            (rejected
              ? `Review node "${nodeSpec.id}" rejected the upstream work.`
              : `Review node "${nodeSpec.id}" did not return a parsed ACCEPTED verdict.`);
          this._failNode(state, nodeSpec, nodeState, {
            info: {
              errorKind: rejected ? "review_rejected" : "review_verdict_invalid",
              backend: normalized.backend || prep.backend,
              retryable: false,
              reportBeforeFallback: false,
              message,
            },
            errorTail: parseWarning || normalized.outputTail || normalized.summary || message,
            normalized: {
              ...normalized,
              ...(parseWarning ? { verdictParseWarning: truncateText(parseWarning, 1000) } : {}),
              findings: normalized.findings || [],
            },
            errorKind: rejected ? "review_rejected" : "review_verdict_invalid",
          });
          return;
        }
      }
      if (failure?.error) {
        const failureAudit = this._scopeAuditFields(failure.error);
        if (failureAudit) this._applyNormalized(nodeState, failureAudit);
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

      if (nodeSpec.kind === "worker" && scopeViolationCount > 0) {
        const message =
          `Worker node "${nodeSpec.id}" changed files outside its allowed scope ` +
          `(${scopeViolationCount} violation(s)).`;
        this._failNode(state, nodeSpec, nodeState, {
          info: {
            errorKind: "scope_violation",
            backend: normalized.backend || prep.backend,
            retryable: false,
            reportBeforeFallback: false,
            message,
          },
          errorTail: message,
          normalized,
          errorKind: "scope_violation",
        });
        return;
      }

      this._completeNode(state, nodeSpec, nodeState, normalized);
      return;
    }
  }

  _unexpectedNodeError(state, nodeSpec, err) {
    if (state.__finalized) return;
    const nodeState = state.nodes[nodeSpec.id];
    if (!nodeState) return;
    const auditFields = this._scopeAuditFields(err);
    if (auditFields) this._applyNormalized(nodeState, auditFields);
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
    if (nodeState.effectiveWorkspace !== undefined) {
      view.effectiveWorkspace = nodeState.effectiveWorkspace;
    }
    if (nodeState.sameFamilyFallback === true) view.sameFamilyFallback = true;
    if (nodeState.poolId !== undefined) view.poolId = nodeState.poolId;
    if (nodeState.worktreePath !== undefined) view.worktreePath = nodeState.worktreePath;
    if (nodeState.branch !== undefined) view.branch = nodeState.branch;
    if (nodeState.diffStat !== undefined) view.diffStat = nodeState.diffStat;
    if (nodeState.scopeViolations !== undefined) {
      view.scopeViolations = Array.isArray(nodeState.scopeViolations)
        ? [...nodeState.scopeViolations]
        : nodeState.scopeViolations;
    }
    if (nodeState.scopeViolationCount !== undefined) {
      view.scopeViolationCount = nodeState.scopeViolationCount;
    }
    if (nodeState.scopeAudit !== undefined) {
      view.scopeAudit = nodeState.scopeAudit;
    }
    if (nodeState.verdict !== undefined) view.verdict = nodeState.verdict;
    if (nodeState.verdictEvidenceWarnings !== undefined) {
      view.verdictEvidenceWarnings = nodeState.verdictEvidenceWarnings;
    }
    if (nodeState.verdictConsistencyWarning !== undefined) {
      view.verdictConsistencyWarning = nodeState.verdictConsistencyWarning;
    }
    if (nodeState.verdictParseWarning !== undefined) {
      view.verdictParseWarning = nodeState.verdictParseWarning;
    }
    if (nodeState.findings !== undefined) view.findings = nodeState.findings;
    if (nodeState.exitCode !== undefined) view.exitCode = nodeState.exitCode;
    if (nodeState.summary !== undefined) view.summary = nodeState.summary;
    if (nodeState.outputTail !== undefined) view.outputTail = nodeState.outputTail;
    if (nodeState.errorTail !== undefined) view.errorTail = nodeState.errorTail;
    if (nodeState.outputFile !== undefined) view.outputFile = nodeState.outputFile;
    if (nodeState.truncated !== undefined) view.truncated = nodeState.truncated;
    if (nodeState.outputPartial === true) view.outputPartial = true;
    if (nodeState.droppedChars !== undefined) view.droppedChars = nodeState.droppedChars;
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
