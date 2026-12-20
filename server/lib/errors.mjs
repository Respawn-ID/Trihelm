const QUOTA_PATTERNS = [
  /insufficient[_\s-]*quota/i,
  /quota[_\s-]*(exceeded|exhausted|limit|depleted|reached)/i,
  /exceeded\s+(your\s+)?(current\s+)?quota/i,
  /usage[_\s-]*limit/i,
  /credit[s]?\s*(exhausted|depleted|insufficient|limit|balance\s*(is\s*)?(too\s*low|zero|0))/i,
  /out\s+of\s+(credits|quota|usage)/i,
  /billing\s*(hard\s*)?limit/i,
  /plan\s*limit/i,
  /spending\s*limit/i,
  /budget[_\s-]*(?:limit|cap|exceeded|reached)/i,
  /(?:account|monthly|organization|org)[_\s-]*budget/i,
  /额度(已用尽|不足|耗尽|用完|受限)/,
  /配额(已用尽|不足|耗尽|用完|受限)/,
  /余额不足/,
];

const RATE_LIMIT_PATTERNS = [
  /\b429\b/,
  /rate[_\s-]*limit/i,
  /too\s+many\s+requests/i,
  /server[_\s-]*is[_\s-]*overloaded/i,
  /\boverloaded\b/i,
  /\bcapacity\b/i,
  /temporarily\s+unavailable/i,
  /限流/,
];

const AUTH_PATTERNS = [
  /\b401\b/,
  /\b403\b/,
  /unauthorized/i,
  /invalid[_\s-]*api[_\s-]*key/i,
  /authentication\s*(failed|required|error)/i,
  /not\s+logged\s+in/i,
  /login\s+required/i,
  /token\s*(expired|invalid)/i,
];

const TIMEOUT_PATTERNS = [/timed?\s*out/i, /\betimedout\b/i];

// Only explicit structured local-cap markers count as a Trihelm opt-in cap.
// Free-text account/billing budget errors ("Account monthly budget exceeded",
// "spending limit", "billing hard limit") stay classified as quota_exhausted.
const BUDGET_PATTERNS = [
  /\berror_max_budget_usd\b/i,
  /\bmax_budget_usd_exceeded\b/i,
  /\bmax_turns_exceeded\b/i,
  /\bmax_consecutive_tool_errors\b/i,
  /\bconsecutive_tool_errors\b/i,
  /\bCC_CAP_EXCEEDED\b/,
  /\bmaxBudgetUsd\b/,
  /\bmaxTurns\b/,
  /\bmaxConsecutiveToolErrors\b/,
  /\bopt-in\b[^.\n]*[_\s-]*\bcap\b/i,
];

export function inferBackendFromTool(toolName) {
  if (!toolName || typeof toolName !== "string") return "unknown";
  if (toolName.startsWith("cc_")) return "cc";
  if (toolName.startsWith("codex_")) return "codex";
  if (toolName.startsWith("dsh_")) return "dsh";
  if (toolName.startsWith("zcode_")) return "zcode";
  return "orchestrator";
}

export function createCooldownBlockedError(check) {
  const remainingSeconds = Math.max(1, Math.ceil((check?.remainingMs || 0) / 1000));
  const kind = check?.entry?.errorKind || "quota_exhausted";
  const backend = check?.entry?.backend || String(check?.key || "unknown").split(":")[0];
  const message = `Model '${check.key}' is in active ${kind} cooldown (${remainingSeconds}s remaining; last error: ${check?.entry?.message || kind}). Pass ignoreCooldown: true to force a retry.`;
  const err = new Error(message);
  err.cooldownBlocked = true;
  err.errorInfo = {
    errorKind: kind,
    backend,
    retryable: false,
    reportBeforeFallback: true,
    cooldownBlocked: true,
    cooldownKey: check.key,
    remainingSeconds,
    expiresAt: check?.entry?.expiresAt || null,
    message,
    hint: "Model is in active cooldown from a recent quota/rate-limit error. Do NOT silently switch models; report to the user in one line and ask whether to switch to a fallback or retry with ignoreCooldown: true.",
  };
  return err;
}

export function classifyBackendError(errOrMessage, toolName = "") {
  const resumable = {};
  if (errOrMessage && typeof errOrMessage === "object") {
    if (errOrMessage.threadId) resumable.threadId = String(errOrMessage.threadId);
    if (errOrMessage.sessionId) resumable.sessionId = String(errOrMessage.sessionId);
    if (errOrMessage.workerId) resumable.workerId = String(errOrMessage.workerId);
  }

  if (errOrMessage && typeof errOrMessage === "object" && errOrMessage.errorInfo) {
    return { ...resumable, ...errOrMessage.errorInfo };
  }

  const isAbort =
    errOrMessage &&
    typeof errOrMessage === "object" &&
    (errOrMessage.name === "AbortError" || errOrMessage.code === "ABORT_ERR");
  const message =
    typeof errOrMessage === "string"
      ? errOrMessage
      : errOrMessage?.message || String(errOrMessage || "Unknown error");
  const backend = inferBackendFromTool(toolName);

  if (isAbort || /\bcancell?ed\b/i.test(message)) {
    return {
      errorKind: "cancelled",
      backend,
      retryable: false,
      reportBeforeFallback: false,
      message,
      ...resumable,
    };
  }

  const isCapError = Boolean(
    errOrMessage &&
      typeof errOrMessage === "object" &&
      errOrMessage.code === "CC_CAP_EXCEEDED"
  );
  if (isCapError || BUDGET_PATTERNS.some((re) => re.test(message))) {
    let reason;
    if (/max_turns_exceeded|maxTurns|max[_\s-]*turns/i.test(message)) {
      reason = "max_turns_exceeded";
    } else if (/consecutive[_\s-]*tool[_\s-]*errors/i.test(message) || /\bmaxConsecutiveToolErrors\b/.test(message)) {
      reason = "consecutive_tool_errors";
    } else if (/budget|maxBudgetUsd/i.test(message)) {
      reason = "max_budget_usd_exceeded";
    }
    const rawCap =
      errOrMessage && typeof errOrMessage === "object"
        ? errOrMessage.cap ?? errOrMessage.errorInfo?.cap
        : undefined;
    return {
      errorKind: "budget_exceeded",
      backend,
      retryable: false,
      reportBeforeFallback: false,
      message,
      ...(reason ? { reason } : {}),
      ...(rawCap !== undefined && rawCap !== null ? { cap: rawCap } : {}),
      hint: "Opt-in per-task cap reached (budget/turns/consecutive tool errors), not an account quota. Inspect the partial diff and resume with sessionId and a higher cap; no model cooldown is needed.",
      ...resumable,
    };
  }

  if (QUOTA_PATTERNS.some((re) => re.test(message))) {
    return {
      errorKind: "quota_exhausted",
      backend,
      retryable: false,
      reportBeforeFallback: true,
      message,
      hint: "Backend quota exhausted. Notify the user in one line immediately; do NOT retry this backend and do NOT silently switch models—propose fallback options (avoid defaulting routine fallbacks to tighter-quota specialist or built-in models) and wait for confirmation.",
      ...resumable,
    };
  }

  if (RATE_LIMIT_PATTERNS.some((re) => re.test(message))) {
    return {
      errorKind: "rate_limited",
      backend,
      retryable: false,
      reportBeforeFallback: true,
      message,
      hint: "Backend rate-limited or at capacity. Do NOT loop retries and do NOT silently switch models; report to the user and ask whether to wait or switch to a recommended fallback backend.",
      ...resumable,
    };
  }

  if (AUTH_PATTERNS.some((re) => re.test(message))) {
    return {
      errorKind: "auth_error",
      backend,
      retryable: false,
      reportBeforeFallback: true,
      message,
      hint: "Backend authentication failed. Stop immediately and report to the user to re-authenticate or approve a fallback backend.",
      ...resumable,
    };
  }

  if (TIMEOUT_PATTERNS.some((re) => re.test(message))) {
    return {
      errorKind: "timeout",
      backend,
      retryable: true,
      reportBeforeFallback: false,
      message,
      ...resumable,
    };
  }

  return {
    errorKind: "backend_error",
    backend,
    retryable: true,
    reportBeforeFallback: false,
    message,
    ...resumable,
  };
}

export function formatMcpErrorText(errInfo) {
  const base = `Error: ${errInfo.message}`;
  const includeMeta = Boolean(
    errInfo.reportBeforeFallback ||
      errInfo.loopWarning ||
      errInfo.cooldownBlocked ||
      errInfo.threadId ||
      errInfo.sessionId ||
      errInfo.reason ||
      errInfo.errorKind === "budget_exceeded"
  );
  if (!includeMeta) {
    return base;
  }
  const meta = {
    errorKind: errInfo.errorKind,
    backend: errInfo.backend,
    retryable: errInfo.retryable,
    reportBeforeFallback: Boolean(errInfo.reportBeforeFallback),
    ...(errInfo.reason ? { reason: errInfo.reason } : {}),
    ...(errInfo.cap !== undefined && errInfo.cap !== null ? { cap: errInfo.cap } : {}),
    ...(errInfo.threadId ? { threadId: errInfo.threadId } : {}),
    ...(errInfo.sessionId ? { sessionId: errInfo.sessionId } : {}),
    ...(errInfo.workerId ? { workerId: errInfo.workerId } : {}),
    ...(errInfo.cooldownBlocked
      ? {
          cooldownBlocked: true,
          cooldownKey: errInfo.cooldownKey,
          remainingSeconds: errInfo.remainingSeconds,
          expiresAt: errInfo.expiresAt,
        }
      : {}),
    ...(errInfo.hint ? { hint: errInfo.hint } : {}),
    ...(errInfo.loopWarning ? { loopWarning: errInfo.loopWarning } : {}),
  };
  return `${base}\n\n${JSON.stringify(meta, null, 2)}`;
}
