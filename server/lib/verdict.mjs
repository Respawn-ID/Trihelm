import fs from "node:fs";
import path from "node:path";

export const VERDICT_OUTPUT_SCHEMA = {
  type: "object",
  required: ["verdict", "summary", "commands_run", "findings", "unverified"],
  additionalProperties: false,
  properties: {
    verdict: {
      type: "string",
      enum: ["ACCEPTED", "REJECTED"],
      description: "Final binary verdict. Use ACCEPTED only when all cited paths, line numbers, and verification commands hold.",
    },
    summary: {
      type: "string",
      description: "Concise, factual summary (max 15 lines, no fluff or 'looks good').",
    },
    commands_run: {
      type: "array",
      items: {
        type: "object",
        required: ["command", "exit_code", "output_tail"],
        additionalProperties: false,
        properties: {
          command: { type: "string" },
          exit_code: { type: "integer" },
          output_tail: { type: "string" },
        },
      },
      description: "Commands actually executed during verification with exit code and last 10-20 lines of output.",
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: [
          "severity",
          "file",
          "line_start",
          "line_end",
          "evidence",
          "fix",
          "confidence",
          "trigger_path",
        ],
        additionalProperties: false,
        properties: {
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          file: { type: "string", description: "Repository-relative file path." },
          line_start: { type: "integer", description: "1-based starting line number." },
          line_end: { type: "integer", description: "1-based ending line number." },
          evidence: { type: "string", description: "Concrete observed code or command output backing this finding." },
          fix: { type: "string", description: "Actionable remediation directive." },
          confidence: {
            type: "string",
            enum: ["high", "medium", "low"],
            description:
              "Evidence confidence level. Use 'high' only when directly verified from repo files or command output; 'low' for speculative concerns.",
          },
          trigger_path: {
            type: "string",
            description: "Concrete call path, condition, or reproduction trigger demonstrating how this issue occurs.",
          },
        },
      },
    },
    unverified: {
      type: "array",
      items: { type: "string" },
      description: "Anything that could not be executed or measured, explicitly marked 'not measured'.",
    },
  },
};

const VERDICT_RULES_CORE = [
  "--- VERIFIER PROTOCOL (STRICT READ-ONLY) ---",
  "1. You review only; never modify files.",
  "2. Verify BOTH requirement/acceptance coverage (every requested behavior and acceptance criterion is satisfied without missing cases or unintended scope drift) AND code quality (bugs, edge cases, regressions, security) in this single pass.",
  "3. Open every cited or modified file before making claims. Anchor every finding to a repo-relative file path and 1-based line_start/line_end.",
  "4. Re-run relevant verification commands (tests/typecheck/lint) when allowed in read-only mode and include exact exit_code + last 10-20 lines of output in commands_run.",
  "5. Never invent metrics or claims. Anything not directly executed or inspected must be listed in unverified as 'not measured'.",
  "6. Return verdict='ACCEPTED' only when no blocking (critical/high) issues exist and all acceptance criteria and evidence hold; otherwise return verdict='REJECTED' with concrete fixes. Never write vague praise like 'looks good'.",
  "7. Every finding MUST include a concrete trigger_path (the call path, condition, or minimal reproduction that shows how the issue occurs) and an honest confidence: 'high' only when directly verified from repository files or command output, 'medium' when strongly inferred from code you read, 'low' for speculative concerns.",
  "8. Pure style, naming, or personal-preference suggestions MUST use severity='low' and MUST NOT block ACCEPTED.",
  "9. Only use severity 'critical' or 'high' when the issue is directly verified against actual repository code or command output. Unverified suspicions belong in unverified as 'not measured: ...', not as blocking findings.",
].join("\n");

const VERDICT_DSH_JSON_SUFFIX = [
  VERDICT_RULES_CORE,
  "10. Your FINAL response MUST be a single valid JSON object (no surrounding prose) matching this exact shape:",
  JSON.stringify(
    {
      verdict: "ACCEPTED | REJECTED",
      summary: "string",
      commands_run: [{ command: "string", exit_code: 0, output_tail: "string" }],
      findings: [
        {
          severity: "critical | high | medium | low",
          file: "relative/path.ext",
          line_start: 1,
          line_end: 1,
          evidence: "string",
          fix: "string",
          confidence: "high | medium | low",
          trigger_path: "string",
        },
      ],
      unverified: ["not measured: ..."],
    },
    null,
    2
  ),
].join("\n");

export function prepareVerdictArgs(backend, args) {
  if (!args?.verdictMode) {
    return {
      active: false,
      prompt: args?.prompt,
      outputSchema: args?.outputSchema,
      sandboxMode: args?.sandboxMode,
      permissionPolicy: args?.permissionPolicy,
    };
  }

  if (backend === "codex") {
    if (args.threadId) {
      throw new Error(
        "verdictMode requires a fresh verifier context: do not pass `threadId` when `verdictMode: true`."
      );
    }
    if (args.sandboxMode && args.sandboxMode !== "read-only") {
      throw new Error(
        `verdictMode enforces read-only verification: sandboxMode='${args.sandboxMode}' is not allowed.`
      );
    }
    return {
      active: true,
      sandboxMode: "read-only",
      prompt: `${args.prompt}\n\n${VERDICT_RULES_CORE}`,
      outputSchema:
        args.outputSchema && typeof args.outputSchema === "object"
          ? args.outputSchema
          : VERDICT_OUTPUT_SCHEMA,
    };
  }

  if (
    backend === "dsh" ||
    backend === "zcode" ||
    backend === "acp" ||
    (typeof backend === "string" && backend.startsWith("acp:") && backend.length > 4)
  ) {
    if (args.sessionId) {
      throw new Error(
        "verdictMode requires a fresh verifier context: do not pass `sessionId` when `verdictMode: true`."
      );
    }
    if (args.permissionPolicy && args.permissionPolicy !== "read_only") {
      throw new Error(
        `verdictMode enforces read-only verification: permissionPolicy='${args.permissionPolicy}' is not allowed.`
      );
    }
    return {
      active: true,
      permissionPolicy: "read_only",
      prompt: `${args.prompt}\n\n${VERDICT_DSH_JSON_SUFFIX}`,
    };
  }

  if (backend === "cc") {
    if (args.sessionId) {
      throw new Error(
        "verdictMode requires a fresh verifier context: do not pass `sessionId` when `verdictMode: true`."
      );
    }
    if (args.permissionPolicy && args.permissionPolicy !== "read_only") {
      throw new Error(
        `verdictMode enforces read-only verification: permissionPolicy='${args.permissionPolicy}' is not allowed.`
      );
    }
    return {
      active: true,
      permissionPolicy: "read_only",
      prompt: `${args.prompt}\n\n${VERDICT_RULES_CORE}`,
      outputSchema:
        args.outputSchema && typeof args.outputSchema === "object"
          ? args.outputSchema
          : VERDICT_OUTPUT_SCHEMA,
    };
  }

  throw new Error(`Unsupported verdict backend: ${backend}`);
}

const BLOCKING_SEVERITY = /^(critical|high)$/i;
const CONFIDENCE_VALUES = new Set(["high", "medium", "low"]);

// Evidence grounding budgets. A verdict can cite an arbitrary number of files;
// without caps a single pathological response could read gigabytes or a FIFO
// could block the server forever.
export const MAX_AUDIT_FILE_BYTES = 512 * 1024;
export const MAX_AUDIT_TOTAL_BYTES = 2 * 1024 * 1024;
const AUDIT_CHUNK_BYTES = 64 * 1024;

function isPositiveInteger(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function hasOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function isEscape(relative) {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/**
 * Reads a regular file in bounded chunks, counting newlines incrementally and
 * refusing to treat NUL-containing binary data as a text source. Returns
 * `not_file` for directories/special files and `budget` metadata whenever the
 * per-file or aggregate audit budget prevented a complete read.
 */
function readFileEvidence(realTarget, remainingAggregate, absPath = realTarget) {
  // O_NOFOLLOW closes the realpath->open swap race; O_NONBLOCK keeps a FIFO
  // from hanging the server before fstat can reject it as non-regular.
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(realTarget, openFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: "not_file", bytesRead: 0 };
    // Re-verify containment AFTER the descriptor is open. A concurrent
    // symlink/directory swap between realpath and open must not let the
    // audit read a different inode than the one that was validated.
    try {
      const canonicalNow = fs.realpathSync(absPath);
      const currentStat = fs.statSync(realTarget);
      if (
        canonicalNow !== realTarget ||
        currentStat.dev !== stat.dev ||
        currentStat.ino !== stat.ino
      ) {
        return { error: "containment_changed", bytesRead: 0 };
      }
    } catch {
      return { error: "containment_changed", bytesRead: 0 };
    }
    const size = Number(stat.size);
    const readableBudget = Math.max(
      0,
      Math.min(MAX_AUDIT_FILE_BYTES, Math.max(0, remainingAggregate))
    );
    const bytesToRead =
      Number.isFinite(size) && size >= 0 ? Math.min(size, readableBudget) : readableBudget;
    const budgetExceeded = Number.isFinite(size) && size > readableBudget;
    const chunk = Buffer.alloc(Math.min(AUDIT_CHUNK_BYTES, Math.max(1, bytesToRead)));
    let bytesRead = 0;
    let newlines = 0;
    let lastByte = -1;
    let binary = false;
    let readError = null;

    try {
      while (bytesRead < bytesToRead) {
        const want = Math.min(chunk.length, bytesToRead - bytesRead);
        const n = fs.readSync(fd, chunk, 0, want, bytesRead);
        if (!n) break;
        for (let i = 0; i < n; i += 1) {
          const byte = chunk[i];
          if (byte === 0) {
            binary = true;
            break;
          }
          if (byte === 10) {
            newlines += 1;
            lastByte = 10;
          } else {
            lastByte = byte;
          }
        }
        bytesRead += n;
        if (binary) break;
      }
    } catch (err) {
      // A partial read fault must still debit the aggregate budget: returning
      // bytesRead=0 here would let repeated EIO faults read past
      // MAX_AUDIT_TOTAL_BYTES.
      readError = err;
    }

    const lineCount =
      binary || bytesRead === 0 ? 0 : lastByte === 10 ? newlines : newlines + 1;
    if (readError) {
      return {
        error: readError?.code || readError?.message || "read failed",
        bytesRead,
        lineCount,
        binary,
        budgetExceeded,
      };
    }
    return { bytesRead, lineCount, binary, budgetExceeded };
  } finally {
    // Always release the descriptor, including directory/symlink-race errors.
    fs.closeSync(fd);
  }
}

/**
 * Audits verdict findings for likely hallucinations. Never mutates or drops
 * findings; returns human-readable warnings for the main controller.
 *
 * `strictEvidence` is enabled for live verifier turns. Legacy 1-arg callers
 * keep the tolerant behaviour: missing confidence/trigger_path only warns once
 * the evidence protocol is visibly in use.
 */
export function auditVerdictEvidence(findings, options = {}) {
  const { cwd, strictEvidence = false } = options || {};
  const warnings = [];
  if (!Array.isArray(findings) || findings.length === 0) return warnings;

  const objects = findings.filter((f) => f && typeof f === "object" && !Array.isArray(f));
  // The evidence protocol is "in use" as soon as any finding reports
  // confidence/trigger_path; legacy payloads without those fields stay quiet.
  const protocolActive = objects.some(
    (f) => hasOwn(f, "confidence") || hasOwn(f, "trigger_path")
  );

  const requestedRoot = typeof cwd === "string" && cwd.trim() ? path.resolve(cwd) : null;
  let realRoot = null;
  let rootIsDir = false;
  if (requestedRoot) {
    try {
      realRoot = fs.realpathSync(requestedRoot);
      rootIsDir = fs.statSync(realRoot).isDirectory();
    } catch {
      realRoot = null;
      rootIsDir = false;
    }
  }
  const fileCache = new Map();
  let aggregateBytesRead = 0;

  findings.forEach((finding, index) => {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) return;

    const file = typeof finding.file === "string" ? finding.file.trim() : "";
    const severity = String(finding.severity || "").trim();
    const blocking = BLOCKING_SEVERITY.test(severity);
    const label = `finding[${index}] (${severity || "unknown"}${file ? `, ${file}` : ""})`;
    const hasConfidenceKey = hasOwn(finding, "confidence");
    const confidence =
      typeof finding.confidence === "string"
        ? finding.confidence.trim().toLowerCase()
        : "";
    const hasTriggerKey = hasOwn(finding, "trigger_path");
    const triggerPath =
      typeof finding.trigger_path === "string" ? finding.trigger_path.trim() : "";

    // 1. Range must be a valid 1-based, non-inverted interval.
    let rangeUsable = true;
    if (!isPositiveInteger(finding.line_start) || !isPositiveInteger(finding.line_end)) {
      warnings.push(
        `${label} has an invalid 1-based line range (line_start=${JSON.stringify(
          finding.line_start
        )}, line_end=${JSON.stringify(finding.line_end)}).`
      );
      rangeUsable = false;
    } else if (finding.line_end < finding.line_start) {
      warnings.push(
        `${label} has an inverted line range (line_start=${finding.line_start} > line_end=${finding.line_end}).`
      );
      rangeUsable = false;
    }

    // 2. A present-but-invalid confidence is always suspicious, even for
    // non-blocking findings and legacy callers.
    if (hasConfidenceKey && !CONFIDENCE_VALUES.has(confidence)) {
      warnings.push(
        `${label} has invalid confidence=${JSON.stringify(
          finding.confidence
        )}; expected one of high, medium, or low.`
      );
    }

    // 3. Blocking findings backed by "low" confidence are speculative.
    if (blocking && confidence === "low") {
      warnings.push(
        `${label} is blocking (${severity}) but reports confidence='low'; treat it as speculative and verify it against source or a minimal repro before dispatching rework.`
      );
    }

    // 4. Blocking findings need a concrete trigger/reproduction path, and in
    // live strict mode they must also carry an explicit confidence.
    if (strictEvidence) {
      if (blocking && !hasConfidenceKey) {
        warnings.push(
          `${label} is blocking (${severity}) but omits confidence; ask the verifier for an explicit high/medium/low confidence before dispatching rework.`
        );
      }
      if (blocking && !triggerPath) {
        warnings.push(
          `${label} is blocking (${severity}) but has no trigger_path; ask the verifier for the concrete call path or reproduction trigger before dispatching rework.`
        );
      }
    } else if (blocking && (hasTriggerKey ? !triggerPath : protocolActive)) {
      warnings.push(
        `${label} is blocking (${severity}) but has no trigger_path; ask the verifier for the concrete call path or reproduction trigger before dispatching rework.`
      );
    }

    // 5. Ground file/line claims against the real repository when cwd is known.
    if (!rootIsDir || !realRoot) return;
    if (!file) {
      warnings.push(`${label} has no file path, so it cannot be grounded against the repository.`);
      return;
    }

    const absFile = path.resolve(requestedRoot, file);
    if (isEscape(path.relative(requestedRoot, absFile))) {
      warnings.push(
        `${label} points outside the verification cwd (${JSON.stringify(
          file
        )}); path traversal rejected, likely file/line hallucination.`
      );
      return;
    }

    // Resolve symlinks before reading so a repo-local link can never smuggle
    // in a target outside the canonical verification root.
    let realTarget;
    try {
      realTarget = fs.realpathSync(absFile);
    } catch {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, which does not exist under the verification cwd; likely file/line hallucination.`
      );
      return;
    }
    const realRelative = path.relative(realRoot, realTarget);
    if (isEscape(realRelative)) {
      warnings.push(
        `${label} points outside the verification cwd via a symbolic link (${JSON.stringify(
          file
        )}); path traversal rejected, likely file/line hallucination.`
      );
      return;
    }

    // Invalid/inverted ranges never need file contents, but existence and
    // containment above still apply.
    if (!rangeUsable) {
      try {
        if (!fs.statSync(realTarget).isFile()) {
          warnings.push(
            `${label} references ${JSON.stringify(
              file
            )}, which is not a regular file (directory or special file); likely file/line hallucination.`
          );
        }
      } catch {
        warnings.push(
          `${label} references ${JSON.stringify(
            file
          )}, which could not be read for evidence grounding; treat the citation as unverified.`
        );
      }
      return;
    }

    let cached = fileCache.get(realTarget);
    if (!cached) {
      try {
        cached = readFileEvidence(
          realTarget,
          Math.max(0, MAX_AUDIT_TOTAL_BYTES - aggregateBytesRead),
          absFile
        );
      } catch (err) {
        cached = { error: err?.code || err?.message || "read failed", bytesRead: 0 };
      }
      aggregateBytesRead += cached.bytesRead || 0;
      fileCache.set(realTarget, cached);
    }

    if (cached.error === "not_file") {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, which is not a regular file (directory or special file); likely file/line hallucination.`
      );
      return;
    }
    if (cached.error === "containment_changed") {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, whose canonical target changed while evidence was being read (concurrent symlink/file swap detected); path containment was re-verified and the citation is unverified.`
      );
      return;
    }
    if (cached.error) {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, which could not be read for evidence grounding (${cached.error}); treat the citation as unverified.`
      );
      return;
    }
    if (cached.binary) {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, which appears to be binary (NUL bytes found); line-range grounding was skipped instead of treating binary newlines as source lines.`
      );
      return;
    }
    if (cached.budgetExceeded) {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, whose evidence audit exceeded the ${MAX_AUDIT_FILE_BYTES}-byte per-file or ${MAX_AUDIT_TOTAL_BYTES}-byte per-verdict budget; line-range grounding was skipped.`
      );
      return;
    }
    if (finding.line_start > cached.lineCount || finding.line_end > cached.lineCount) {
      warnings.push(
        `${label} cites line range ${finding.line_start}-${finding.line_end} but ${JSON.stringify(
          file
        )} only has ${cached.lineCount} line(s); likely file/line hallucination.`
      );
    }
  });

  return warnings;
}

export function validateVerdictObject(obj, options = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, warning: "Verdict payload is not a JSON object." };
  }
  if (obj.verdict !== "ACCEPTED" && obj.verdict !== "REJECTED") {
    return { ok: false, warning: `Invalid verdict value: ${JSON.stringify(obj.verdict)}` };
  }
  if (typeof obj.summary !== "string") {
    return { ok: false, warning: "Missing string field `summary`." };
  }
  if (!Array.isArray(obj.commands_run) || !Array.isArray(obj.findings) || !Array.isArray(obj.unverified)) {
    return { ok: false, warning: "Fields `commands_run`, `findings`, and `unverified` must be arrays." };
  }
  const isPlainObject = (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value);

  // Nested item validation is structural: a malformed entry (empty object,
  // null, wrong scalar types) must never reach the DAG review gate as an
  // "ACCEPTED" verdict. Semantic checks (inverted/out-of-bounds ranges,
  // missing confidence/trigger_path, ungrounded files) stay in
  // auditVerdictEvidence so they surface as evidenceWarnings instead.
  for (let i = 0; i < obj.commands_run.length; i += 1) {
    const command = obj.commands_run[i];
    if (!isPlainObject(command)) {
      return { ok: false, warning: `Malformed commands_run[${i}]: expected an object.` };
    }
    if (typeof command.command !== "string" || command.command.trim().length === 0) {
      return {
        ok: false,
        warning: `Malformed commands_run[${i}]: \`command\` must be a non-empty string.`,
      };
    }
    if (!Number.isInteger(command.exit_code)) {
      return {
        ok: false,
        warning: `Malformed commands_run[${i}]: \`exit_code\` must be an integer.`,
      };
    }
    if (typeof command.output_tail !== "string") {
      return {
        ok: false,
        warning: `Malformed commands_run[${i}]: \`output_tail\` must be a string.`,
      };
    }
  }

  for (let i = 0; i < obj.findings.length; i += 1) {
    const finding = obj.findings[i];
    if (!isPlainObject(finding)) {
      return { ok: false, warning: `Malformed findings[${i}]: expected an object.` };
    }
    if (
      typeof finding.severity !== "string" ||
      !/^(critical|high|medium|low)$/i.test(finding.severity)
    ) {
      return {
        ok: false,
        warning: `Malformed findings[${i}]: \`severity\` must be one of critical, high, medium, low.`,
      };
    }
    if (typeof finding.file !== "string" || finding.file.trim().length === 0) {
      return {
        ok: false,
        warning: `Malformed findings[${i}]: \`file\` must be a non-empty string.`,
      };
    }
    if (!Number.isInteger(finding.line_start)) {
      return {
        ok: false,
        warning: `Malformed findings[${i}]: \`line_start\` must be an integer.`,
      };
    }
    if (!Number.isInteger(finding.line_end)) {
      return {
        ok: false,
        warning: `Malformed findings[${i}]: \`line_end\` must be an integer.`,
      };
    }
    if (typeof finding.evidence !== "string" || finding.evidence.trim().length === 0) {
      return {
        ok: false,
        warning: `Malformed findings[${i}]: \`evidence\` must be a non-empty string.`,
      };
    }
    if (typeof finding.fix !== "string" || finding.fix.trim().length === 0) {
      return {
        ok: false,
        warning: `Malformed findings[${i}]: \`fix\` must be a non-empty string.`,
      };
    }
    // Supplied evidence fields are type-checked here so a numeric confidence or
    // object trigger_path can never slip through as an ACCEPTED verdict.
    // Omitting them stays valid for legacy verdicts; auditVerdictEvidence keeps
    // emitting the missing-field warnings for those.
    if (finding.confidence !== undefined) {
      if (
        typeof finding.confidence !== "string" ||
        !/^(high|medium|low)$/i.test(finding.confidence.trim())
      ) {
        return {
          ok: false,
          warning: `Malformed findings[${i}]: \`confidence\` must be one of high, medium, low.`,
        };
      }
    }
    if (finding.trigger_path !== undefined && typeof finding.trigger_path !== "string") {
      return {
        ok: false,
        warning: `Malformed findings[${i}]: \`trigger_path\` must be a string.`,
      };
    }
  }

  for (let i = 0; i < obj.unverified.length; i += 1) {
    if (typeof obj.unverified[i] !== "string") {
      return {
        ok: false,
        warning: `Malformed unverified[${i}]: expected a string.`,
      };
    }
  }

  const evidenceWarnings = auditVerdictEvidence(obj.findings, options);
  const withEvidence = (result) =>
    evidenceWarnings.length > 0 ? { ...result, evidenceWarnings } : result;

  const blockingCount = obj.findings.filter(
    (f) => f && typeof f === "object" && /^(critical|high)$/i.test(String(f.severity || "").trim())
  ).length;
  if (obj.verdict === "ACCEPTED" && blockingCount > 0) {
    return withEvidence({
      ok: true,
      verdict: {
        ...obj,
        verdict: "REJECTED",
        originalVerdict: "ACCEPTED",
      },
      consistencyWarning: `Verifier returned ACCEPTED despite ${blockingCount} blocking (critical/high) finding(s); downgraded to REJECTED.`,
    });
  }
  return withEvidence({ ok: true, verdict: obj });
}

export function parseVerdictResponse(text, options = {}) {
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, warning: "Empty response text." };
  }

  const trimmed = text.trim();
  const candidates = [trimmed];

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let lastErr = "No JSON object found in response.";
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw);
      const checked = validateVerdictObject(parsed, options);
      if (checked.ok) return checked;
      lastErr = checked.warning;
    } catch (err) {
      lastErr = err.message;
    }
  }

  return { ok: false, warning: `Failed to parse structured verdict JSON: ${lastErr}` };
}
