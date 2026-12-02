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

  if (backend === "dsh" || backend === "zcode") {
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

  throw new Error(`Unsupported verdict backend: ${backend}`);
}

const BLOCKING_SEVERITY = /^(critical|high)$/i;

function isPositiveInteger(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function countFileLines(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (body.length === 0) return 1;
  return body.split("\n").length;
}

function cacheLineCount(cache, absFile) {
  if (cache.has(absFile)) return cache.get(absFile);
  let entry;
  try {
    entry = { lineCount: countFileLines(fs.readFileSync(absFile, "utf8")) };
  } catch (err) {
    entry = { error: err?.code || err?.message || "read failed" };
  }
  cache.set(absFile, entry);
  return entry;
}

/**
 * Audits verdict findings for likely hallucinations. Never mutates or drops
 * findings; returns human-readable warnings for the main controller.
 */
export function auditVerdictEvidence(findings, options = {}) {
  const { cwd } = options || {};
  const warnings = [];
  if (!Array.isArray(findings) || findings.length === 0) return warnings;

  const objects = findings.filter((f) => f && typeof f === "object" && !Array.isArray(f));
  // The evidence protocol is "in use" as soon as any finding reports
  // confidence/trigger_path; legacy payloads without those fields stay quiet.
  const protocolActive = objects.some(
    (f) =>
      Object.prototype.hasOwnProperty.call(f, "confidence") ||
      Object.prototype.hasOwnProperty.call(f, "trigger_path")
  );

  const rootDir =
    typeof cwd === "string" && cwd.trim() ? path.resolve(cwd) : null;
  let rootIsDir = false;
  if (rootDir) {
    try {
      rootIsDir = fs.statSync(rootDir).isDirectory();
    } catch {
      rootIsDir = false;
    }
  }
  const lineCountCache = new Map();

  findings.forEach((finding, index) => {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) return;

    const file = typeof finding.file === "string" ? finding.file.trim() : "";
    const severity = String(finding.severity || "").trim();
    const blocking = BLOCKING_SEVERITY.test(severity);
    const label = `finding[${index}] (${severity || "unknown"}${file ? `, ${file}` : ""})`;
    const confidence = String(finding.confidence || "").trim().toLowerCase();
    const hasTriggerKey = Object.prototype.hasOwnProperty.call(finding, "trigger_path");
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

    // 2. Blocking findings backed by "low" confidence are speculative.
    if (blocking && confidence === "low") {
      warnings.push(
        `${label} is blocking (${severity}) but reports confidence='low'; treat it as speculative and verify it against source or a minimal repro before dispatching rework.`
      );
    }

    // 3. Blocking findings need a concrete trigger/reproduction path.
    if (blocking && (hasTriggerKey ? !triggerPath : protocolActive)) {
      warnings.push(
        `${label} is blocking (${severity}) but has no trigger_path; ask the verifier for the concrete call path or reproduction trigger before dispatching rework.`
      );
    }

    // 4. Ground file/line claims against the real repository when cwd is known.
    if (!rootIsDir) return;
    if (!file) {
      warnings.push(`${label} has no file path, so it cannot be grounded against the repository.`);
      return;
    }

    const absFile = path.resolve(rootDir, file);
    const relative = path.relative(rootDir, absFile);
    const escapesCwd =
      relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    if (escapesCwd) {
      warnings.push(
        `${label} points outside the verification cwd (${JSON.stringify(
          file
        )}); path traversal rejected, likely file/line hallucination.`
      );
      return;
    }

    let stat;
    try {
      stat = fs.statSync(absFile);
    } catch {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, which does not exist under the verification cwd; likely file/line hallucination.`
      );
      return;
    }
    if (!stat.isFile()) {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, which is not a regular file (directory or special file); likely file/line hallucination.`
      );
      return;
    }

    const cached = cacheLineCount(lineCountCache, absFile);
    if (cached.error) {
      warnings.push(
        `${label} references ${JSON.stringify(
          file
        )}, which could not be read for evidence grounding (${cached.error}); treat the citation as unverified.`
      );
      return;
    }
    if (!rangeUsable) return;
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
