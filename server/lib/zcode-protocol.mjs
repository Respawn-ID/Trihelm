import fs from "node:fs";
import path from "node:path";

import { evaluatePathsAgainstScope, extractPathsFromToolCall } from "./scope.mjs";

export const ZCODE_READ_ONLY_ALLOWLIST = Object.freeze([
  "Read",
  "Glob",
  "Grep",
  "TodoRead",
]);

export const ZCODE_MUTATING_DENYLIST = Object.freeze([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "bash",
  "js",
  "Agent",
  "CreateWorkflow",
  "AmendWorkflow",
  "FillWorkflowHole",
  "OffPeakCreate",
  "CronPauseSelf",
  "TodoWrite",
]);

export const READ_ONLY_TOOL_NAMES = new Set(
  ZCODE_READ_ONLY_ALLOWLIST.map((name) => name.toLowerCase())
);
export const MUTATING_TOOL_NAMES = new Set(
  ZCODE_MUTATING_DENYLIST.map((name) => name.toLowerCase())
);

export const INVALID_SESSION_RE =
  /session\s*(?:id\s*)?(?:not\s*found|unknown|invalid|expired|closed|does\s*not\s*exist)|(?:unknown|invalid|expired|missing|closed)\s+session/i;
const TRANSIENT_RUNTIME_RE = /runtime\s*not\s*ready|runtimeNotReady|temporarily\s*unavailable/i;

const INVALID_SESSION_CODES = new Set([-32004, "-32004"]);

// Stop settlement is intentionally bounded independently of the prompt
// deadline: a caller timeout must still leave enough time to acknowledge the
// stop and observe the correlated terminal state event (or taint the worker).
export const ZCODE_STOP_GRACE_MS = 1_000;

export function isInvalidSessionError(err) {
  if (!err) return false;
  const dataCode = String(err?.data?.code || "");
  const detail = `${err.message || ""} ${err?.data?.message || ""} ${err?.data?.error || ""}`;
  if (TRANSIENT_RUNTIME_RE.test(dataCode) || TRANSIENT_RUNTIME_RE.test(detail)) {
    return false;
  }
  if (INVALID_SESSION_CODES.has(err.code)) return true;
  return INVALID_SESSION_RE.test(String(err.message || ""));
}

export function extractSnapshotMode(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const nested = [
    snapshot?.settings?.mode?.current,
    snapshot?.settings?.permission?.mode,
    snapshot?.session?.mode,
  ];
  for (const value of nested) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  if (typeof snapshot?.settings?.mode === "string" && snapshot.settings.mode.trim()) {
    return snapshot.settings.mode.trim();
  }
  if (typeof snapshot?.mode === "string" && snapshot.mode.trim()) return snapshot.mode.trim();
  return null;
}

export function extractSnapshotWorkspacePath(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const value =
    snapshot?.session?.workspace?.workspacePath || snapshot?.workspace?.workspacePath || null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function canonicalWorkspacePath(value) {
  if (!value || typeof value !== "string") return null;
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

export function assertWorkspaceMatches(snapshot, requestedCwd, context) {
  const backendWorkspace = extractSnapshotWorkspacePath(snapshot);
  if (!backendWorkspace || !requestedCwd) return;
  const backendCanonical = canonicalWorkspacePath(backendWorkspace);
  const requestedCanonical = canonicalWorkspacePath(requestedCwd);
  if (backendCanonical !== requestedCanonical) {
    throw new Error(
      `${context} workspace mismatch: ZCode session is bound to '${backendWorkspace}' (${backendCanonical}) but requested cwd is '${requestedCwd}' (${requestedCanonical}). Refusing to send a prompt or audit a mismatched directory.`
    );
  }
}

export function errorDetailText(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (typeof error !== "object") return String(error);
  const data = error.data && typeof error.data === "object" ? error.data : null;
  const nested =
    data?.error && typeof data.error === "object" ? data.error : null;
  const pieces = [
    error.name,
    data?.message,
    data?.error,
    nested?.message,
    error.message,
    error.error,
  ];
  const meta = [];
  if (data?.statusCode !== undefined) meta.push(`status=${data.statusCode}`);
  else if (error.statusCode !== undefined) meta.push(`status=${error.statusCode}`);
  if (data?.code !== undefined) meta.push(`code=${data.code}`);
  else if (error.code !== undefined) meta.push(`code=${error.code}`);
  const text = pieces
    .filter((part) => typeof part === "string" && part.trim())
    .map((part) => part.trim())
    .filter((part, idx, arr) => arr.indexOf(part) === idx)
    .join(": ");
  const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
  return `${text || "zcode assistant error"}${suffix}`;
}

export function toAssistantError(error) {
  const detail = errorDetailText(error);
  const err = new Error(detail);
  if (error && typeof error === "object") {
    if (error.name) err.zcodeErrorName = error.name;
    if (error.code !== undefined) err.code = error.code;
    if (error.data !== undefined) err.data = error.data;
  }
  return err;
}

export function stripRoutingPrefix(str) {
  return String(str || "")
    .trim()
    .replace(/^(auto|routing|default)\//i, "");
}

export function foldModelToken(str) {
  return stripRoutingPrefix(str)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

export function foldModelWithoutVersion(str) {
  return stripRoutingPrefix(str)
    .toLowerCase()
    .replace(/v\d+(?:\.\d+)*/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

export function modelEntryKey(entry) {
  const providerId = entry?.ref?.providerId ? String(entry.ref.providerId) : "";
  const modelId = entry?.ref?.modelId ? String(entry.ref.modelId) : "";
  if (!modelId) return null;
  return providerId ? `${providerId}/${modelId}` : modelId;
}

export function scoreModelId(reqModel, entry) {
  const modelId = String(entry?.ref?.modelId || "");
  const label = String(entry?.label || "");
  const reqRaw = String(reqModel || "").trim().toLowerCase();
  const reqStripped = stripRoutingPrefix(reqRaw).toLowerCase();
  const reqFold = foldModelToken(reqModel);

  const modelIdRaw = modelId.toLowerCase();
  const modelIdStripped = stripRoutingPrefix(modelIdRaw).toLowerCase();
  const modelIdFold = foldModelToken(modelId);
  const labelFold = foldModelToken(label);

  if (reqRaw && reqRaw === modelIdRaw) return 4;
  if (reqStripped && (reqStripped === modelIdStripped || reqStripped === modelIdRaw)) return 3;
  if (reqFold && (reqFold === modelIdFold || reqFold === labelFold)) return 3;
  if (reqFold && (modelIdFold.includes(reqFold) || labelFold.includes(reqFold))) return 2;

  const reqNoVer = foldModelWithoutVersion(reqModel);
  const modelNoVer = foldModelWithoutVersion(modelId);
  const labelNoVer = foldModelWithoutVersion(label);
  if (
    reqNoVer &&
    reqNoVer.length >= 5 &&
    (reqNoVer === modelNoVer || reqNoVer === labelNoVer)
  ) {
    return 1;
  }
  return 0;
}

export function providerMatches(reqProvider, entry) {
  if (!reqProvider) return true;
  const target = String(reqProvider).trim().toLowerCase();
  if (!target) return true;
  const providerId = String(entry?.ref?.providerId || "").toLowerCase();
  const providerLabel = String(entry?.providerLabel || "").toLowerCase();
  return providerId === target || providerLabel === target;
}

/**
 * Resolves a requested ZCode provider/model against the live `session/create`
 * (or `session/resume`) `settings.model.available` entries. Omitting both
 * provider and model inherits the current ZCode default; exact names, routing
 * prefixes (e.g. `auto/glm-5`) and folded fuzzy names all resolve.
 */
export function resolveZcodeModelOption(
  availableModels,
  provider,
  model,
  defaultProvider,
  defaultModel
) {
  const reqProvider = provider ? String(provider).trim() : "";
  let reqModel = model ? String(model).trim() : "";
  const curProvider = defaultProvider ? String(defaultProvider).trim() : "";
  const curModel = defaultModel ? String(defaultModel).trim() : "";
  const currentKey = curProvider && curModel ? `${curProvider}/${curModel}` : null;

  if (!reqProvider && !reqModel) {
    if (currentKey) {
      return {
        value: currentKey,
        ref: { providerId: curProvider, modelId: curModel },
        needsSwitch: false,
        matched: true,
        note: null,
      };
    }
    return { value: null, ref: null, needsSwitch: false, matched: true, note: null };
  }

  const entries = (Array.isArray(availableModels) ? availableModels : []).filter(
    (entry) => entry && entry.ref && entry.ref.modelId
  );

  // Literal catalog model IDs may themselves contain "/" (for example
  // "group/glm" or "vendor/glm-model"). Resolve exact catalog
  // modelId / providerId+modelId matches before treating the first slash as a
  // provider separator.
  if (reqModel.includes("/") && entries.length > 0) {
    const exactMatches = entries.filter((entry) => {
      const providerId = String(entry.ref.providerId || "");
      const modelId = String(entry.ref.modelId || "");
      const fullKey = providerId ? `${providerId}/${modelId}` : modelId;
      const exactModel = reqModel.toLowerCase() === modelId.toLowerCase();
      const exactFull = reqModel.toLowerCase() === fullKey.toLowerCase();
      if (!exactModel && !exactFull) return false;
      return !reqProvider || providerMatches(reqProvider, entry);
    });
    if (exactMatches.length > 0) {
      const exactCurrent = exactMatches.find((entry) => modelEntryKey(entry) === currentKey);
      const best = exactCurrent || exactMatches[0];
      return {
        value: modelEntryKey(best),
        ref: {
          providerId: best.ref.providerId ? String(best.ref.providerId) : null,
          modelId: String(best.ref.modelId),
        },
        needsSwitch: modelEntryKey(best) !== currentKey,
        matched: true,
        note: null,
      };
    }
  }

  // Accept a combined `provider/model` request when provider is omitted.
  let impliedProvider = reqProvider;
  if (
    !impliedProvider &&
    reqModel.includes("/") &&
    !/^(auto|routing|default)\//i.test(reqModel)
  ) {
    const slash = reqModel.indexOf("/");
    impliedProvider = reqModel.slice(0, slash).trim();
    reqModel = reqModel.slice(slash + 1).trim();
  }

  if (entries.length === 0) {
    if (!reqModel && impliedProvider) {
      return {
        value: null,
        ref: null,
        needsSwitch: false,
        matched: false,
        note: `Provider '${impliedProvider}' was requested without a model, but ZCode exposed no model catalog to resolve it against.`,
      };
    }
    if (impliedProvider && reqModel) {
      const ref = { providerId: impliedProvider, modelId: reqModel };
      return {
        value: `${impliedProvider}/${reqModel}`,
        ref,
        needsSwitch: `${impliedProvider}/${reqModel}` !== currentKey,
        matched: true,
        note: null,
      };
    }
    if (reqModel) {
      const ref = { providerId: curProvider || null, modelId: reqModel };
      return {
        value: curProvider ? `${curProvider}/${reqModel}` : reqModel,
        ref,
        needsSwitch: (curProvider ? `${curProvider}/${reqModel}` : reqModel) !== currentKey,
        matched: true,
        note: null,
      };
    }
    if (currentKey) {
      return {
        value: currentKey,
        ref: { providerId: curProvider, modelId: curModel },
        needsSwitch: false,
        matched: true,
        note: null,
      };
    }
    return { value: null, ref: null, needsSwitch: false, matched: false, note: null };
  }

  const candidates = [];
  for (const entry of entries) {
    const modelScore = reqModel ? scoreModelId(reqModel, entry) : 2;
    if (reqModel && modelScore <= 0) continue;
    const pMatch = providerMatches(impliedProvider, entry);
    if (!reqModel && !pMatch) continue;
    const key = modelEntryKey(entry);
    candidates.push({
      entry,
      key,
      modelScore,
      providerMatch: pMatch,
      isCurrent: key === currentKey,
    });
  }

  if (candidates.length === 0) {
    if (currentKey) {
      return {
        value: currentKey,
        ref: { providerId: curProvider, modelId: curModel },
        needsSwitch: false,
        matched: false,
        note: `Requested model '${impliedProvider ? `${impliedProvider}/` : ""}${reqModel}' was not found in ZCode options; kept current default ${currentKey}.`,
      };
    }
    return {
      value: null,
      ref: null,
      needsSwitch: false,
      matched: false,
      note: `Requested model '${impliedProvider ? `${impliedProvider}/` : ""}${reqModel}' was not found in ZCode options.`,
    };
  }

  candidates.sort((a, b) => {
    if (a.providerMatch !== b.providerMatch) return a.providerMatch ? -1 : 1;
    if (a.modelScore !== b.modelScore) return b.modelScore - a.modelScore;
    if (a.isCurrent !== b.isCurrent) return b.isCurrent - a.isCurrent;
    return 0;
  });

  const best = candidates[0];
  const note =
    impliedProvider && !best.providerMatch
      ? `Provider '${impliedProvider}' unavailable on this ZCode; auto-mapped to ${best.key}.`
      : null;

  return {
    value: best.key,
    ref: {
      providerId: best.entry.ref.providerId ? String(best.entry.ref.providerId) : null,
      modelId: String(best.entry.ref.modelId),
    },
    needsSwitch: best.key !== currentKey,
    matched: true,
    note,
  };
}

export function pickTextPart(parts) {
  const texts = (Array.isArray(parts) ? parts : []).filter(
    (part) => part && part.type === "text" && typeof part.text === "string"
  );
  const real = texts.filter((part) => !part.ignored && !part.synthetic);
  const chosen = real.length > 0 ? real : texts;
  return chosen.map((part) => part.text).join("");
}

export function extractMessageArray(result) {
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== "object") return [];
  for (const key of ["messages", "items", "data"]) {
    if (Array.isArray(result[key])) return result[key];
  }
  return [];
}

export function messageIdOf(message) {
  if (!message || typeof message !== "object") return null;
  return (
    message.messageId ||
    message.id ||
    message.info?.messageId ||
    message.info?.id ||
    null
  );
}

export function normalizeUsage(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  const input = Number(
    tokens.input_tokens ?? tokens.inputTokens ?? tokens.input ?? tokens.prompt_tokens ?? 0
  );
  const cached = Number(
    tokens.cached_input_tokens ??
      tokens.cachedInputTokens ??
      tokens.cachedInput ??
      tokens.cached_tokens ??
      cache.read ??
      cache.read_tokens ??
      cache.readTokens ??
      0
  );
  const cacheWrite = Number(
    tokens.cache_write_tokens ??
      tokens.cacheWriteTokens ??
      tokens.cache_write ??
      cache.write ??
      cache.write_tokens ??
      cache.writeTokens ??
      0
  );
  const output = Number(
    tokens.output_tokens ?? tokens.outputTokens ?? tokens.output ?? tokens.completion_tokens ?? 0
  );
  const total = Number(tokens.total_tokens ?? tokens.totalTokens ?? tokens.total ?? 0);
  if (
    ![input, cached, cacheWrite, output, total].some(
      (n) => Number.isFinite(n) && n > 0
    )
  ) {
    return null;
  }
  return {
    input_tokens: Number.isFinite(input) ? input : 0,
    cached_input_tokens: Number.isFinite(cached) ? cached : 0,
    cache_read_tokens: Number.isFinite(cached) ? cached : 0,
    cache_write_tokens: Number.isFinite(cacheWrite) ? cacheWrite : 0,
    output_tokens: Number.isFinite(output) ? output : 0,
    ...(Number.isFinite(total) && total > 0 ? { total_tokens: total } : {}),
  };
}

export function normalizeCompletionReason(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return null;
  if (text === "prompt_completed" || text === "prompt_failed") return text;
  if (text === "prompt_cancelled" || text === "prompt_canceled" || text === "prompt_stopped") {
    return "prompt_stopped";
  }
  return null;
}

/**
 * Pure permission evaluation for a ZCode interaction/requestPermission
 * callback. The caller owns logging and progress emission; any denial detail is
 * returned in `deniedAction` so it can be recorded on the active turn.
 */
export function evaluateZcodePermission(params, turn) {
  if (!turn || turn.turnActive === false) {
    return {
      allow: false,
      reason: "No active ZCode turn matches this permission request",
    };
  }

  const requestSessionId = params?.sessionId;
  if (!requestSessionId || requestSessionId !== turn.sessionId) {
    return {
      allow: false,
      reason: "Permission request sessionId does not match the active ZCode turn",
    };
  }
  if (params?.turnId && turn.turnId && String(params.turnId) !== String(turn.turnId)) {
    return {
      allow: false,
      reason: "Permission request turnId does not match the active ZCode turn",
    };
  }

  const toolName = String(params.toolName || params.tool || "unknown");
  const toolKey = toolName.trim().toLowerCase();
  const input = params.input || params.toolInput || params.arguments || null;
  const policy = turn.permissionPolicy || "read_only";
  const scopeConfig = turn.scopeConfig;
  const paths = extractPathsFromToolCall(
    { name: toolName, title: toolName, input },
    turn.cwd
  );
  const explicitScope = Boolean(scopeConfig?.hasExplicitScope);
  const sensitiveProtectionActive = Boolean(
    scopeConfig && scopeConfig.enforced !== false
  );
  const scopeMustApply = explicitScope || sensitiveProtectionActive;

  const denial = (reason) => ({
    allow: false,
    reason,
    deniedAction: {
      toolName,
      title: toolName,
      kind: params?.riskLevel || "unknown",
      reason,
      riskLevel: params?.riskLevel || null,
      requestId: params?.requestId || null,
      input: input || undefined,
    },
  });

  const denyForScope = () => {
    const evaluation = evaluatePathsAgainstScope(scopeConfig, paths, turn.cwd);
    if (evaluation.allowed) return null;
    return denial(
      `Blocked by scope policy (${evaluation.reason}: ${evaluation.path} vs ${evaluation.matchedRule})`
    );
  };

  if (policy !== "allow_all") {
    if (!READ_ONLY_TOOL_NAMES.has(toolKey)) {
      return denial(
        `Blocked by read_only permission policy: ${toolName} is not a read-only tool`
      );
    }
    // Read-only tools can still read sensitive or out-of-scope files. Apply
    // explicit allowedPaths and sensitive-file forbiddenPaths to reads too.
    if (scopeMustApply) {
      const denied = denyForScope();
      if (denied) return denied;
    }
    return { allow: true };
  }

  if (scopeMustApply) {
    const mutatingOrShell = MUTATING_TOOL_NAMES.has(toolKey);
    // Only explicit allowedPaths/forbiddenPaths make pathless shell/mutating
    // commands (e.g. `java Main`, `npm test`) unverifiable; default `allow_all`
    // turns with only sensitive-file protection must keep working.
    if (mutatingOrShell && paths.length === 0 && explicitScope) {
      return denial(
        `Blocked by scope policy (no_target_paths: ${toolName} is mutating/shell and exposed no determinable target paths under explicit scope restrictions)`
      );
    }
    const denied = denyForScope();
    if (denied) return denied;
  }

  return { allow: true };
}
