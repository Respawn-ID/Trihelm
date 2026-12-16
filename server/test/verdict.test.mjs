// Verdict preparation/parsing, evidence auditing, and ACCEPTED/REJECTED
// consistency guarantees.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  MAX_AUDIT_TOTAL_BYTES,
  VERDICT_OUTPUT_SCHEMA,
  auditVerdictEvidence,
  parseVerdictResponse,
  prepareVerdictArgs,
  validateVerdictObject,
} from "../lib/verdict.mjs";
import { classifyBackendError, formatMcpErrorText, inferBackendFromTool } from "../lib/errors.mjs";
import { compactDshToolCalls, compactToolCalls } from "../lib/output.mjs";
import { resolveModelKey, TelemetryStore } from "../lib/telemetry.mjs";
import { evaluatePathsAgainstScope, resolveScopeConfig } from "../lib/scope.mjs";

import { makeTempDir } from "./helpers.mjs";

function makeTempRepo() {
  const root = makeTempDir("trihelm-verdict-");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "orders.js"),
    ["export function total(amount) {", "  return amount * 2;", "}", "", "export const marker = true;"].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "src", "empty.js"), "", "utf8");
  return { root, repoDir };
}

function finding(overrides = {}) {
  return {
    severity: "high",
    file: "src/orders.js",
    line_start: 1,
    line_end: 2,
    evidence: "amount is doubled without validating it is a number",
    fix: "Validate the amount before computing the total",
    confidence: "high",
    trigger_path: "POST /orders -> total(req.body.amount) -> amount * 2",
    ...overrides,
  };
}

function verdictWith(findings, overrides = {}) {
  return {
    verdict: "REJECTED",
    summary: "Evidence audit fixture",
    commands_run: [{ command: "npm test", exit_code: 1, output_tail: "FAIL" }],
    findings,
    unverified: [],
    ...overrides,
  };
}

function parseVerdict(verdict, options) {
  return parseVerdictResponse(JSON.stringify(verdict), options);
}

test("verdict.mjs enforces fresh read-only context and parses structured verdicts", () => {
  const codexPrep = prepareVerdictArgs("codex", { prompt: "Verify orders.js", verdictMode: true });
  assert.equal(codexPrep.active, true);
  assert.equal(codexPrep.sandboxMode, "read-only");
  assert.deepEqual(codexPrep.outputSchema, VERDICT_OUTPUT_SCHEMA);
  assert.match(codexPrep.prompt, /VERIFIER PROTOCOL/);

  assert.throws(
    () => prepareVerdictArgs("codex", { prompt: "x", verdictMode: true, threadId: "th-1" }),
    /fresh verifier context/
  );
  assert.throws(
    () =>
      prepareVerdictArgs("codex", {
        prompt: "x",
        verdictMode: true,
        sandboxMode: "workspace-write",
      }),
    /read-only verification/
  );
  assert.throws(
    () => prepareVerdictArgs("dsh", { prompt: "x", verdictMode: true, sessionId: "s-1" }),
    /fresh verifier context/
  );
  assert.throws(
    () =>
      prepareVerdictArgs("dsh", {
        prompt: "x",
        verdictMode: true,
        permissionPolicy: "allow_all",
      }),
    /read-only verification/
  );

  const sample = {
    verdict: "REJECTED",
    summary: "Found 1 bug",
    commands_run: [{ command: "npm test", exit_code: 1, output_tail: "FAIL" }],
    findings: [
      {
        severity: "high",
        file: "src/api/orders.js",
        line_start: 1,
        line_end: 1,
        evidence: "Missing validation",
        fix: "Validate amount > 0",
      },
    ],
    unverified: ["not measured: load test"],
  };

  const fenced = `Here is the verdict:\n\`\`\`json\n${JSON.stringify(sample)}\n\`\`\``;
  const parsed = parseVerdictResponse(fenced);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict.verdict, "REJECTED");
  assert.equal(parsed.verdict.findings[0].file, "src/api/orders.js");

  const bad = parseVerdictResponse("looks good to me!");
  assert.equal(bad.ok, false);
  assert.match(bad.warning, /Failed to parse/);
});

test("verdict.mjs checks acceptance coverage in single pass and downgrades contradictory ACCEPTED with blocking findings", () => {
  const prep = prepareVerdictArgs("codex", {
    prompt: "Review diff",
    verdictMode: true,
  });
  assert.match(prep.prompt, /acceptance coverage/i);

  const contradictory = JSON.stringify({
    verdict: "ACCEPTED",
    summary: "Found a high-severity SQL injection bug.",
    commands_run: [{ command: "npm test", exit_code: 0, output_tail: "ok" }],
    findings: [
      {
        severity: "high",
        file: "src/db.js",
        line_start: 10,
        line_end: 14,
        evidence: "Unsanitized user input interpolated into SQL query",
        fix: "Use parameterized queries",
      },
    ],
    unverified: [],
  });
  const parsed = parseVerdictResponse(contradictory);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict.verdict, "REJECTED");
  assert.equal(parsed.verdict.originalVerdict, "ACCEPTED");
  assert.match(parsed.consistencyWarning, /downgraded to REJECTED/i);

  // Medium/low findings with ACCEPTED remain ACCEPTED without warning
  const acceptable = JSON.stringify({
    verdict: "ACCEPTED",
    summary: "Minor style nit only.",
    commands_run: [],
    findings: [
      {
        severity: "low",
        file: "src/app.js",
        line_start: 1,
        line_end: 1,
        evidence: "Unused comment",
        fix: "Optional cleanup",
      },
    ],
    unverified: [],
  });
  const parsedOk = parseVerdictResponse(acceptable);
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.verdict.verdict, "ACCEPTED");
  assert.equal(parsedOk.consistencyWarning, undefined);
});
test("validateVerdictObject rejects malformed nested items even for ACCEPTED verdicts", () => {
  const base = {
    verdict: "ACCEPTED",
    summary: "All checks passed",
    commands_run: [],
    findings: [],
    unverified: [],
  };
  const strict = { strictEvidence: true };

  const cases = [
    { commands_run: [{}], pattern: /Malformed commands_run\[0\]/ },
    {
      commands_run: [{ command: "npm test", exit_code: 0 }],
      pattern: /Malformed commands_run\[0\].*output_tail/,
    },
    {
      commands_run: [{ command: "   ", exit_code: 0, output_tail: "" }],
      pattern: /Malformed commands_run\[0\].*command/,
    },
    {
      commands_run: [{ command: "npm test", exit_code: 0.5, output_tail: "" }],
      pattern: /Malformed commands_run\[0\].*exit_code/,
    },
    { findings: [null], pattern: /Malformed findings\[0\]/ },
    { findings: [{}], pattern: /Malformed findings\[0\]/ },
    {
      findings: [
        {
          severity: "bogus",
          file: "src/a.js",
          line_start: 1,
          line_end: 1,
          evidence: "x",
          fix: "y",
        },
      ],
      pattern: /Malformed findings\[0\].*severity/,
    },
    {
      findings: [
        { severity: "low", line_start: 1, line_end: 1, evidence: "x", fix: "y" },
      ],
      pattern: /Malformed findings\[0\].*file/,
    },
    {
      findings: [
        { severity: "low", file: "src/a.js", line_start: 1, line_end: 1, fix: "y" },
      ],
      pattern: /Malformed findings\[0\].*evidence/,
    },
    {
      findings: [
        { severity: "low", file: "src/a.js", line_start: 1, line_end: 1, evidence: "x" },
      ],
      pattern: /Malformed findings\[0\].*fix/,
    },
    {
      findings: [
        {
          severity: "low",
          file: "src/a.js",
          line_start: 1.5,
          line_end: 2,
          evidence: "x",
          fix: "y",
        },
      ],
      pattern: /Malformed findings\[0\].*line_start/,
    },
    {
      findings: [
        {
          severity: "low",
          file: "src/a.js",
          line_start: 1,
          line_end: "2",
          evidence: "x",
          fix: "y",
        },
      ],
      pattern: /Malformed findings\[0\].*line_end/,
    },
    { unverified: [123], pattern: /Malformed unverified\[0\]/ },
  ];

  for (const { pattern, ...override } of cases) {
    const payload = { ...base, ...override };

    const direct = validateVerdictObject(payload, strict);
    assert.equal(direct.ok, false, `direct validation must reject ${JSON.stringify(override)}`);
    assert.match(direct.warning, pattern);

    const parsed = parseVerdictResponse(JSON.stringify(payload), strict);
    assert.equal(parsed.ok, false, `parseVerdictResponse must reject ${JSON.stringify(override)}`);
    assert.match(parsed.warning, /Failed to parse structured verdict JSON/);
    assert.match(parsed.warning, pattern);
  }
});

test("validateVerdictObject rejects non-string confidence and trigger_path types", () => {
  const base = {
    verdict: "ACCEPTED",
    summary: "All checks passed",
    commands_run: [],
    unverified: [],
  };

  const numericConfidence = validateVerdictObject({
    ...base,
    findings: [finding({ confidence: 123 })],
  });
  assert.equal(numericConfidence.ok, false);
  assert.match(numericConfidence.warning, /Malformed findings\[0\].*confidence/);

  const bogusConfidence = validateVerdictObject({
    ...base,
    findings: [finding({ confidence: "certain" })],
  });
  assert.equal(bogusConfidence.ok, false);
  assert.match(bogusConfidence.warning, /Malformed findings\[0\].*confidence/);

  const objectTriggerPath = validateVerdictObject({
    ...base,
    findings: [finding({ trigger_path: {} })],
  });
  assert.equal(objectTriggerPath.ok, false);
  assert.match(objectTriggerPath.warning, /Malformed findings\[0\].*trigger_path/);

  // Legacy verdicts that omit both fields stay structurally valid; the
  // evidence audit keeps emitting the missing-field warnings separately.
  const legacy = validateVerdictObject({
    ...base,
    findings: [finding({ severity: "low", confidence: undefined, trigger_path: undefined })],
  });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.verdict.verdict, "ACCEPTED");

  const legacyParsed = parseVerdictResponse(
    JSON.stringify({
      ...base,
      findings: [finding({ severity: "low", confidence: undefined, trigger_path: undefined })],
    })
  );
  assert.equal(legacyParsed.ok, true);
});

test("VERDICT_OUTPUT_SCHEMA exposes confidence/trigger_path and stays strict-schema valid", () => {
  const itemSchema = VERDICT_OUTPUT_SCHEMA.properties.findings.items;
  assert.equal(itemSchema.additionalProperties, false);

  assert.deepEqual(itemSchema.properties.confidence.enum, ["high", "medium", "low"]);
  assert.equal(itemSchema.properties.confidence.type, "string");
  assert.match(itemSchema.properties.confidence.description, /directly verified/i);
  assert.equal(itemSchema.properties.trigger_path.type, "string");
  assert.match(itemSchema.properties.trigger_path.description, /call path|reproduction/i);

  // OpenAI structured outputs require every property to appear in `required`
  // whenever additionalProperties is false.
  assert.deepEqual(
    [...itemSchema.required].sort(),
    Object.keys(itemSchema.properties).sort()
  );
  assert.ok(itemSchema.required.includes("confidence"));
  assert.ok(itemSchema.required.includes("trigger_path"));

  assert.deepEqual(
    [...VERDICT_OUTPUT_SCHEMA.required].sort(),
    Object.keys(VERDICT_OUTPUT_SCHEMA.properties).sort()
  );
  assert.equal(VERDICT_OUTPUT_SCHEMA.additionalProperties, false);
});
test("verify-before-rework rules demand evidence and keep style nits non-blocking", () => {
  // prepareVerdictArgs embeds the rules; assert the protocol text keeps the
  // evidence requirements without importing private constants.
  const prep = prepareVerdictArgs("codex", { prompt: "Review", verdictMode: true });
  assert.match(prep.prompt, /trigger_path/);
  assert.match(prep.prompt, /confidence/);
  assert.match(prep.prompt, /style, naming, or personal-preference/i);
  assert.match(prep.prompt, /MUST NOT block ACCEPTED/i);
  assert.match(prep.prompt, /directly verified against actual repository code or command output/i);

  const dshPrep = prepareVerdictArgs("dsh", { prompt: "Review", verdictMode: true });
  assert.match(dshPrep.prompt, /trigger_path/);
  assert.match(dshPrep.prompt, /"confidence": "high \| medium \| low"/);
});
test("valid grounded finding with high confidence and trigger_path emits no evidenceWarnings", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const payload = verdictWith([finding()]);
    const parsed = parseVerdict(payload, { cwd: repoDir });

    assert.equal(parsed.ok, true);
    assert.equal(parsed.evidenceWarnings, undefined);
    assert.equal(parsed.consistencyWarning, undefined);
    assert.deepEqual(parsed.verdict.findings, payload.findings);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("non-existent file emits evidenceWarnings while preserving ok and the original verdict", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const payload = verdictWith([
      finding({ severity: "medium", file: "src/does-not-exist.js", confidence: "medium" }),
    ]);
    const parsed = parseVerdict(payload, { cwd: repoDir });

    assert.equal(parsed.ok, true);
    assert.equal(parsed.verdict.verdict, "REJECTED");
    assert.deepEqual(parsed.verdict.findings, payload.findings);
    assert.ok(Array.isArray(parsed.evidenceWarnings));
    assert.equal(parsed.evidenceWarnings.length, 1);
    assert.match(parsed.evidenceWarnings[0], /does not exist/);
    assert.match(parsed.evidenceWarnings[0], /hallucination/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("directory path instead of a file emits evidenceWarnings", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const parsed = parseVerdict(verdictWith([finding({ file: "src" })]), { cwd: repoDir });

    assert.equal(parsed.ok, true);
    assert.ok(parsed.evidenceWarnings?.length);
    assert.match(parsed.evidenceWarnings[0], /not a regular file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("path traversal is rejected with a warning instead of reading outside cwd", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const parsed = parseVerdict(verdictWith([finding({ file: "../../etc/passwd" })]), {
      cwd: repoDir,
    });

    assert.equal(parsed.ok, true);
    assert.ok(parsed.evidenceWarnings?.length);
    assert.match(parsed.evidenceWarnings[0], /outside the verification cwd|path traversal/i);
    assert.doesNotMatch(parsed.evidenceWarnings.join("\n"), /line\(s\)/);

    // A filename that merely starts with dots is not a traversal escape.
    fs.writeFileSync(path.join(repoDir, "..notes.js"), "export const ok = true;\n", "utf8");
    const dotted = parseVerdict(verdictWith([finding({ file: "..notes.js", line_start: 1, line_end: 1 })]), {
      cwd: repoDir,
    });
    assert.equal(dotted.ok, true);
    assert.equal(dotted.evidenceWarnings, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("out-of-bounds, inverted, and non-positive line ranges emit evidenceWarnings", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const beyondEnd = parseVerdict(
      verdictWith([finding({ line_start: 3, line_end: 99 })]),
      { cwd: repoDir }
    );
    assert.equal(beyondEnd.ok, true);
    assert.match(beyondEnd.evidenceWarnings.join("\n"), /only has 5 line\(s\)/);

    const inverted = parseVerdict(
      verdictWith([finding({ line_start: 4, line_end: 2 })]),
      { cwd: repoDir }
    );
    assert.equal(inverted.ok, true);
    assert.match(inverted.evidenceWarnings.join("\n"), /inverted line range/);

    const nonPositive = parseVerdict(
      verdictWith([finding({ line_start: 0, line_end: 2 })]),
      { cwd: repoDir }
    );
    assert.equal(nonPositive.ok, true);
    assert.match(nonPositive.evidenceWarnings.join("\n"), /invalid 1-based line range/);

    const emptyFile = parseVerdict(
      verdictWith([finding({ file: "src/empty.js", line_start: 1, line_end: 1 })]),
      { cwd: repoDir }
    );
    assert.equal(emptyFile.ok, true);
    assert.match(emptyFile.evidenceWarnings.join("\n"), /only has 0 line\(s\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("blocking findings with low confidence warn that they are speculative", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const low = parseVerdict(
      verdictWith([finding({ severity: "critical", confidence: "low" })]),
      { cwd: repoDir }
    );
    assert.equal(low.ok, true);
    assert.match(low.evidenceWarnings.join("\n"), /speculative/);
    assert.match(low.evidenceWarnings.join("\n"), /before dispatching rework/);

    // Medium-severity low-confidence findings are explicitly allowed.
    const nit = parseVerdict(
      verdictWith([finding({ severity: "low", confidence: "low" })])
    );
    assert.equal(nit.ok, true);
    assert.equal(nit.evidenceWarnings, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("blocking findings without trigger_path warn once the evidence protocol is in use", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const omitted = parseVerdict(
      verdictWith([finding({ trigger_path: undefined })], {}),
      { cwd: repoDir }
    );
    assert.equal(omitted.ok, true);
    assert.match(omitted.evidenceWarnings.join("\n"), /no trigger_path/);

    const explicitlyEmpty = parseVerdict(
      verdictWith([finding({ trigger_path: "   " })]),
      { cwd: repoDir }
    );
    assert.equal(explicitlyEmpty.ok, true);
    assert.match(explicitlyEmpty.evidenceWarnings.join("\n"), /no trigger_path/);

    // Legacy payloads (no confidence/trigger_path anywhere) stay quiet.
    const legacy = verdictWith(
      [
        {
          severity: "high",
          file: "src/orders.js",
          line_start: 1,
          line_end: 1,
          evidence: "legacy payload",
          fix: "legacy fix",
        },
      ]
    );
    const legacyParsed = validateVerdictObject(legacy, { cwd: repoDir });
    assert.equal(legacyParsed.ok, true);
    assert.equal(legacyParsed.evidenceWarnings, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("downgraded ACCEPTED keeps consistencyWarning, evidenceWarnings, and findings intact", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const payload = verdictWith([finding({ severity: "high", confidence: "low" })], {
      verdict: "ACCEPTED",
    });
    const parsed = parseVerdict(payload, { cwd: repoDir });

    assert.equal(parsed.ok, true);
    assert.equal(parsed.verdict.verdict, "REJECTED");
    assert.equal(parsed.verdict.originalVerdict, "ACCEPTED");
    assert.match(parsed.consistencyWarning, /downgraded to REJECTED/);
    assert.match(parsed.evidenceWarnings.join("\n"), /speculative/);
    assert.deepEqual(parsed.verdict.findings, payload.findings);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("backwards compatible 1-arg parseVerdictResponse works without cwd", () => {
  const payload = verdictWith([finding({ file: "src/orders.js" })]);
  const parsed = parseVerdictResponse(JSON.stringify(payload));

  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict.verdict, "REJECTED");
  assert.equal(parsed.evidenceWarnings, undefined);
  assert.equal(parsed.consistencyWarning, undefined);

  const legacy = verdictWith([
    {
      severity: "medium",
      file: "src/order-service.ts",
      line_start: 10,
      line_end: 12,
      evidence: "legacy finding",
      fix: "legacy fix",
    },
  ]);
  const legacyParsed = parseVerdictResponse(`Here you go:\n\`\`\`json\n${JSON.stringify(legacy)}\n\`\`\``);

  assert.equal(legacyParsed.ok, true);
  assert.equal(legacyParsed.verdict.verdict, "REJECTED");
  assert.equal(legacyParsed.evidenceWarnings, undefined);
});
test("auditVerdictEvidence is exported and returns plain warning strings", () => {
  const warnings = auditVerdictEvidence([finding({ line_start: 9, line_end: 2 })]);
  assert.ok(Array.isArray(warnings));
  assert.ok(warnings.every((warning) => typeof warning === "string"));
  assert.match(warnings.join("\n"), /inverted line range/);
  assert.deepEqual(auditVerdictEvidence([], {}), []);
  assert.deepEqual(auditVerdictEvidence(undefined, {}), []);
});
test("symlinked file and symlinked parent directory escaping cwd are rejected", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const outsideFile = path.join(root, "outside-secret.js");
    fs.writeFileSync(outsideFile, "export const secret = true;\n", "utf8");
    const outsideDir = path.join(root, "outside-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.js"), "export const secret = 1;\n", "utf8");

    fs.symlinkSync(outsideFile, path.join(repoDir, "src", "linked-file.js"), "file");
    fs.symlinkSync(outsideDir, path.join(repoDir, "linked-dir"), "dir");

    const fileLink = parseVerdict(
      verdictWith([finding({ file: "src/linked-file.js", line_start: 1, line_end: 1 })]),
      { cwd: repoDir }
    );
    assert.equal(fileLink.ok, true);
    assert.match(fileLink.evidenceWarnings.join("\n"), /symbolic link|outside the verification cwd/i);
    assert.doesNotMatch(fileLink.evidenceWarnings.join("\n"), /only has \d+ line\(s\)/);

    const dirLink = parseVerdict(
      verdictWith([finding({ file: "linked-dir/secret.js", line_start: 1, line_end: 1 })]),
      { cwd: repoDir }
    );
    assert.equal(dirLink.ok, true);
    assert.match(dirLink.evidenceWarnings.join("\n"), /symbolic link|outside the verification cwd/i);
    assert.doesNotMatch(dirLink.evidenceWarnings.join("\n"), /only has \d+ line\(s\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("per-file read budget emits a budget warning instead of trusting a partial line count", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const bigFile = path.join(repoDir, "src", "big.js");
    fs.writeFileSync(bigFile, "const value = 1;\n".repeat(80_000), "utf8");
    assert.ok(fs.statSync(bigFile).size > 512 * 1024);

    const parsed = parseVerdict(
      verdictWith([finding({ file: "src/big.js", line_start: 1, line_end: 2 })]),
      { cwd: repoDir }
    );
    assert.equal(parsed.ok, true);
    assert.match(parsed.evidenceWarnings.join("\n"), /budget/i);
    assert.match(parsed.evidenceWarnings.join("\n"), /line-range grounding was skipped/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("per-verdict aggregate read budget stops reading additional files", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const findings = [];
    // Each file is below the per-file budget but four already consume ~2MB.
    for (let i = 0; i < 5; i += 1) {
      const file = `src/chunk-${i}.js`;
      fs.writeFileSync(
        path.join(repoDir, file),
        "line\n" + "a".repeat(500 * 1024),
        "utf8"
      );
      findings.push(finding({ file, line_start: 1, line_end: 1 }));
    }

    const parsed = parseVerdict(verdictWith(findings), { cwd: repoDir });
    assert.equal(parsed.ok, true);
    const budgetWarnings = parsed.evidenceWarnings.filter((warning) =>
      /budget/i.test(warning)
    );
    assert.equal(budgetWarnings.length, 1, "only the file crossing the aggregate budget warns");
    assert.match(budgetWarnings[0], /chunk-4|per-verdict/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("binary files emit a NUL warning and never fake source line counts", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(repoDir, "src", "image.bin"),
      Buffer.from([0x00, 0x01, 0x0a, 0x02, 0x00, 0x0a])
    );
    const parsed = parseVerdict(
      verdictWith([finding({ file: "src/image.bin", line_start: 1, line_end: 1 })]),
      { cwd: repoDir }
    );
    assert.equal(parsed.ok, true);
    assert.match(parsed.evidenceWarnings.join("\n"), /binary/i);
    assert.match(parsed.evidenceWarnings.join("\n"), /NUL bytes/i);
    assert.doesNotMatch(parsed.evidenceWarnings.join("\n"), /only has \d+ line\(s\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("invalid line ranges skip file contents but still enforce existence and containment", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    // A binary file with an invalid range must not be read, so the binary
    // warning must not appear; the range warning still does.
    fs.writeFileSync(path.join(repoDir, "src", "image.bin"), Buffer.from([0x00, 0x0a]));
    const invalid = parseVerdict(
      verdictWith([finding({ file: "src/image.bin", line_start: 0, line_end: 2 })]),
      { cwd: repoDir }
    );
    assert.equal(invalid.ok, true);
    assert.match(invalid.evidenceWarnings.join("\n"), /invalid 1-based line range/);
    assert.doesNotMatch(invalid.evidenceWarnings.join("\n"), /binary|NUL bytes/i);

    // Containment still applies even when the range is invalid.
    const outsideFile = path.join(root, "outside.js");
    fs.writeFileSync(outsideFile, "export const nope = 1;\n", "utf8");
    fs.symlinkSync(outsideFile, path.join(repoDir, "src", "escape-invalid.js"), "file");
    const escaped = parseVerdict(
      verdictWith([
        finding({ file: "src/escape-invalid.js", line_start: -1, line_end: 2 }),
      ]),
      { cwd: repoDir }
    );
    assert.equal(escaped.ok, true);
    assert.match(escaped.evidenceWarnings.join("\n"), /symbolic link|outside the verification cwd/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("strictEvidence requires confidence and trigger_path on blocking findings", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    const legacyFinding = {
      severity: "high",
      file: "src/orders.js",
      line_start: 1,
      line_end: 1,
      evidence: "legacy payload without the new protocol fields",
      fix: "add the protocol fields",
    };
    const legacyPayload = verdictWith([legacyFinding]);

    // 1-arg/tolerant legacy calls stay quiet.
    const tolerantLegacy = validateVerdictObject(legacyPayload, { cwd: repoDir });
    assert.equal(tolerantLegacy.ok, true);
    assert.equal(tolerantLegacy.evidenceWarnings, undefined);

    // Live strict mode warns about both omissions.
    const strictLegacy = validateVerdictObject(legacyPayload, {
      cwd: repoDir,
      strictEvidence: true,
    });
    assert.equal(strictLegacy.ok, true);
    assert.match(strictLegacy.evidenceWarnings.join("\n"), /omits confidence/);
    assert.match(strictLegacy.evidenceWarnings.join("\n"), /no trigger_path/);

    // parseVerdictResponse forwards strictEvidence through its options.
    const parsedStrict = parseVerdictResponse(JSON.stringify(legacyPayload), {
      cwd: repoDir,
      strictEvidence: true,
    });
    assert.equal(parsedStrict.ok, true);
    assert.match(parsedStrict.evidenceWarnings.join("\n"), /omits confidence/);
    assert.match(parsedStrict.evidenceWarnings.join("\n"), /no trigger_path/);

    // Explicit empty trigger_path is also treated as missing.
    const emptyTrigger = parseVerdict(
      verdictWith([finding({ trigger_path: "   " })]),
      { cwd: repoDir, strictEvidence: true }
    );
    assert.match(emptyTrigger.evidenceWarnings.join("\n"), /no trigger_path/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("invalid confidence values are rejected structurally and still warned by the evidence audit", () => {
  const { root, repoDir } = makeTempRepo();
  try {
    // The structural validator now rejects a supplied-but-invalid confidence
    // instead of letting it through as ACCEPTED.
    const invalidString = parseVerdict(
      verdictWith([finding({ severity: "low", confidence: "invalid" })]),
      { cwd: repoDir }
    );
    assert.equal(invalidString.ok, false);
    assert.match(invalidString.warning, /Malformed findings\[0\].*confidence/);

    const invalidNumber = parseVerdict(
      verdictWith([finding({ severity: "low", confidence: 5 })]),
      { cwd: repoDir }
    );
    assert.equal(invalidNumber.ok, false);
    assert.match(invalidNumber.warning, /Malformed findings\[0\].*confidence/);

    // The evidence audit still warns on invalid values when called directly.
    const warnings = auditVerdictEvidence(
      [finding({ severity: "low", confidence: "invalid" })],
      { cwd: repoDir }
    );
    assert.match(warnings.join("\n"), /invalid confidence/i);

    // Legacy tolerant callers also reject the malformed payload.
    const tolerant = parseVerdictResponse(
      JSON.stringify(verdictWith([finding({ severity: "low", confidence: "nope" })]))
    );
    assert.equal(tolerant.ok, false);
    assert.match(tolerant.warning, /Malformed findings\[0\].*confidence/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("partial-read EIO faults still debit the aggregate audit budget", () => {
  const { root, repoDir } = makeTempRepo();
  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  try {
    const findings = [];
    for (let i = 0; i < 40; i += 1) {
      const file = `src/eio-${i}.js`;
      fs.writeFileSync(path.join(repoDir, file), "line\n" + "a".repeat(100 * 1024), "utf8");
      findings.push(finding({ file, line_start: 1, line_end: 1 }));
    }

    const fdPaths = new Map();
    const readCounts = new Map();
    let faultedBytesRead = 0;

    fs.openSync = function patchedOpenSync(target, flags, mode) {
      const fd =
        mode === undefined
          ? originalOpen.call(fs, target, flags)
          : originalOpen.call(fs, target, flags, mode);
      const resolved = path.resolve(String(target));
      fdPaths.set(fd, resolved);
      if (path.basename(resolved).startsWith("eio-")) {
        // File descriptors are reused after close; reset the counter per open.
        readCounts.set(fd, 0);
      }
      return fd;
    };

    fs.readSync = function patchedReadSync(fd, buffer, offset, length, position) {
      const target = fdPaths.get(fd);
      const isFaultFixture =
        target && path.basename(target).startsWith("eio-");
      if (isFaultFixture) {
        const count = (readCounts.get(fd) || 0) + 1;
        readCounts.set(fd, count);
        if (count > 1) {
          const err = new Error("simulated EIO");
          err.code = "EIO";
          throw err;
        }
        const n = originalRead.call(fs, fd, buffer, offset, length, position);
        faultedBytesRead += n;
        return n;
      }
      return originalRead.call(fs, fd, buffer, offset, length, position);
    };

    const parsed = parseVerdict(verdictWith(findings), { cwd: repoDir });
    assert.equal(parsed.ok, true);
    const joined = parsed.evidenceWarnings.join("\n");
    assert.match(joined, /EIO/);
    assert.match(joined, /budget/i);
    assert.ok(
      faultedBytesRead <= MAX_AUDIT_TOTAL_BYTES,
      `partial EIO reads must never exceed the aggregate budget (read ${faultedBytesRead} bytes)`
    );
    assert.ok(
      faultedBytesRead > MAX_AUDIT_TOTAL_BYTES - 200 * 1024,
      "the budget should be consumed before additional files are opened"
    );
  } finally {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("post-open canonical verification rejects a concurrent file or symlink swap", () => {
  const { root, repoDir } = makeTempRepo();
  const originalOpen = fs.openSync;
  try {
    const swappedFile = path.join(repoDir, "src", "orders.js");
    const symlinkedFile = path.join(repoDir, "src", "symlink-swap.js");
    fs.writeFileSync(symlinkedFile, "export const before = true;\n", "utf8");
    const outsideFile = path.join(root, "outside.js");
    fs.writeFileSync(outsideFile, "export const outside = true;\n", "utf8");

    const pending = new Map([
      [fs.realpathSync(swappedFile), "replace"],
      [fs.realpathSync(symlinkedFile), "symlink"],
    ]);

    fs.openSync = function patchedOpenSync(target, flags, mode) {
      const fd =
        mode === undefined
          ? originalOpen.call(fs, target, flags)
          : originalOpen.call(fs, target, flags, mode);
      const resolved = path.resolve(String(target));
      const action = pending.get(resolved);
      if (action) {
        pending.delete(resolved);
        if (action === "replace") {
          // Keep the validated inode open while swapping the directory entry.
          const replacement = path.join(repoDir, "src", "replacement.js");
          fs.writeFileSync(replacement, "export const replacement = true;\n", "utf8");
          fs.renameSync(replacement, resolved);
        } else {
          fs.unlinkSync(resolved);
          fs.symlinkSync(outsideFile, resolved, "file");
        }
      }
      return fd;
    };

    const parsed = parseVerdict(
      verdictWith([
        finding({ file: "src/orders.js", line_start: 1, line_end: 1 }),
        finding({ file: "src/symlink-swap.js", line_start: 1, line_end: 1 }),
      ]),
      { cwd: repoDir }
    );
    assert.equal(parsed.ok, true);
    const containmentWarnings = parsed.evidenceWarnings.filter((warning) =>
      /canonical target changed|concurrent symlink\/file swap|containment/i.test(warning)
    );
    assert.equal(
      containmentWarnings.length,
      2,
      `both dev/ino and realpath swaps must warn: ${parsed.evidenceWarnings.join(" | ")}`
    );
  } finally {
    fs.openSync = originalOpen;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verdict.mjs, errors.mjs, output.mjs, and telemetry.mjs support zcode_run semantics", () => {
  // verdict: same fresh read-only contract as DSH, with JSON suffix
  const prep = prepareVerdictArgs("zcode", { prompt: "Review the diff", verdictMode: true });
  assert.equal(prep.active, true);
  assert.equal(prep.permissionPolicy, "read_only");
  assert.match(prep.prompt, /VERIFIER PROTOCOL/);
  assert.match(prep.prompt, /verdict='ACCEPTED'/);
  assert.throws(
    () => prepareVerdictArgs("zcode", { prompt: "x", verdictMode: true, sessionId: "s1" }),
    /fresh verifier context/
  );
  assert.throws(
    () =>
      prepareVerdictArgs("zcode", {
        prompt: "x",
        verdictMode: true,
        permissionPolicy: "allow_all",
      }),
    /read-only verification/
  );

  // errors: backend inference, classification, and resumable metadata
  assert.equal(inferBackendFromTool("zcode_run"), "zcode");
  assert.equal(inferBackendFromTool("zcode_close"), "zcode");
  const quota = classifyBackendError("insufficient quota for this account", "zcode_run");
  assert.equal(quota.backend, "zcode");
  assert.equal(quota.errorKind, "quota_exhausted");
  const resumable = new Error("zcode app-server prompt timed out after 150000ms");
  resumable.sessionId = "zc-sess-1";
  resumable.workerId = "zcode-1";
  const info = classifyBackendError(resumable, "zcode_run");
  assert.equal(info.backend, "zcode");
  assert.equal(info.sessionId, "zc-sess-1");
  assert.match(formatMcpErrorText(info), /zc-sess-1/);

  // scope: shared evaluation helper supports both argument orders
  const evalScope = resolveScopeConfig({
    allowedPaths: ["src/"],
    forbiddenPaths: ["secret/"],
  });
  assert.equal(evaluatePathsAgainstScope(evalScope, ["src/a.js"]).allowed, true);
  const scopeViolation = evaluatePathsAgainstScope(evalScope, ["secret/keys.txt"]);
  assert.equal(scopeViolation.allowed, false);
  assert.equal(scopeViolation.reason, "forbidden_path");
  assert.equal(evaluatePathsAgainstScope(["src/a.js"], evalScope).allowed, true);

  // output: compactToolCalls alias + backend-specific spill prefix
  const jobsDir = makeTempDir("trihelm-zcode-tools-");
  try {
    assert.equal(compactToolCalls, compactDshToolCalls);
    const calls = Array.from({ length: 16 }, (_, i) => ({
      toolCallId: `t-${i}`,
      title: `tool ${i}`,
      kind: "read",
      status: i === 2 ? "failed" : "completed",
    }));
    const compacted = compactToolCalls(calls, {
      jobsDir,
      prefix: "zcode-tool-calls",
    });
    assert.equal(compacted.toolCallsSummary.total, 16);
    assert.equal(compacted.toolCallsSummary.failed, 1);
    assert.ok(compacted.toolCallsLogFile);
    assert.match(path.basename(compacted.toolCallsLogFile), /^zcode-tool-calls-/);
  } finally {
    fs.rmSync(jobsDir, { recursive: true, force: true });
  }

  // telemetry: provider/model cooldown keys are isolated per backend
  const metricsDir = makeTempDir("trihelm-zcode-metrics-");
  const savedModel = process.env.ZCODE_DEFAULT_MODEL;
  const savedProvider = process.env.ZCODE_DEFAULT_PROVIDER;
  try {
    delete process.env.ZCODE_DEFAULT_MODEL;
    delete process.env.ZCODE_DEFAULT_PROVIDER;
    const store = new TelemetryStore(path.join(metricsDir, "metrics.json"));
    const t0 = Date.now();
    const rate = classifyBackendError("429 too many requests (rate limit exceeded)", "zcode_run");
    store.recordCall({
      tool: "zcode_run",
      args: { provider: "prov-a", model: "glm-5" },
      ok: false,
      errorInfo: rate,
      durationMs: 25,
      now: t0,
    });
    assert.equal(
      resolveModelKey("zcode_run", { provider: "prov-a", model: "glm-5" }),
      "zcode:prov-a/glm-5"
    );
    assert.equal(
      store.checkCooldown(
        "zcode_run",
        { provider: "prov-a", model: "glm-5" },
        t0 + 1_000
      ).blocked,
      true
    );
    assert.equal(
      store.checkCooldown(
        "zcode_run",
        { provider: "prov-b", model: "glm-5" },
        t0 + 1_000
      ).blocked,
      false,
      "different provider must not share the zcode cooldown key"
    );
    assert.equal(
      store.checkCooldown(
        "dsh_run",
        { provider: "prov-a", model: "glm-5" },
        t0 + 1_000
      ).blocked,
      false,
      "DSH cooldowns must remain isolated from ZCode"
    );

    store.recordCall({
      tool: "zcode_run",
      args: { provider: "prov-a", model: "glm-5" },
      ok: true,
      now: t0 + 2_000,
      result: { parsedVerdict: { verdict: "ACCEPTED" } },
    });
    assert.equal(
      store.checkCooldown(
        "zcode_run",
        { provider: "prov-a", model: "glm-5" },
        t0 + 2_000
      ).blocked,
      false,
      "a successful ZCode run clears the cooldown"
    );

    // Recovery for a default dispatch whose response reports a different
    // concrete provider/model must clear the dispatch-key cooldown as well.
    store.recordCall({
      tool: "zcode_run",
      args: {},
      ok: false,
      errorInfo: classifyBackendError("429 rate limit exceeded", "zcode_run"),
      now: t0 + 3_000,
    });
    assert.equal(store.checkCooldown("zcode_run", {}, t0 + 3_001).blocked, true);
    store.recordCall({
      tool: "zcode_run",
      args: {},
      ok: true,
      now: t0 + 4_000,
      result: { provider: "custom-router", model: "group/glm" },
    });
    assert.equal(
      store.checkCooldown("zcode_run", {}, t0 + 4_001).blocked,
      false,
      "successful default dispatch clears zcode:default-zcode cooldown"
    );
    assert.equal(
      store.checkCooldown(
        "zcode_run",
        { provider: "custom-router", model: "group/glm" },
        t0 + 4_001
      ).blocked,
      false,
      "successful result-reported model key is also cleared"
    );

    assert.equal(resolveModelKey("zcode_close", {}), "zcode:default-zcode");
    process.env.ZCODE_DEFAULT_MODEL = "glm-env";
    process.env.ZCODE_DEFAULT_PROVIDER = "prov-env";
    assert.equal(resolveModelKey("zcode_run", {}), "zcode:prov-env/glm-env");
    assert.equal(resolveModelKey("zcode_close", {}), "zcode:prov-env/glm-env");
  } finally {
    if (savedModel === undefined) delete process.env.ZCODE_DEFAULT_MODEL;
    else process.env.ZCODE_DEFAULT_MODEL = savedModel;
    if (savedProvider === undefined) delete process.env.ZCODE_DEFAULT_PROVIDER;
    else process.env.ZCODE_DEFAULT_PROVIDER = savedProvider;
    fs.rmSync(metricsDir, { recursive: true, force: true });
  }
});

test("verdict.mjs prepareVerdictArgs supports cc with fresh read-only context and output schema", () => {
  const prep = prepareVerdictArgs("cc", { prompt: "Review the diff", verdictMode: true });
  assert.equal(prep.active, true);
  assert.equal(prep.permissionPolicy, "read_only");
  assert.deepEqual(prep.outputSchema, VERDICT_OUTPUT_SCHEMA);
  assert.match(prep.prompt, /Review the diff/);
  assert.match(prep.prompt, /VERIFIER PROTOCOL/);
  assert.match(prep.prompt, /verdict='ACCEPTED'/);
  assert.match(prep.prompt, /trigger_path/);
  assert.match(prep.prompt, /confidence/);

  // Explicit read_only permission policy is accepted.
  const explicitReadOnly = prepareVerdictArgs("cc", {
    prompt: "Review",
    verdictMode: true,
    permissionPolicy: "read_only",
  });
  assert.equal(explicitReadOnly.active, true);
  assert.equal(explicitReadOnly.permissionPolicy, "read_only");

  // Caller-supplied output schema overrides the default.
  const customSchema = {
    type: "object",
    properties: { verdict: { type: "string" } },
    required: ["verdict"],
    additionalProperties: false,
  };
  const withCustomSchema = prepareVerdictArgs("cc", {
    prompt: "Review",
    verdictMode: true,
    outputSchema: customSchema,
  });
  assert.deepEqual(withCustomSchema.outputSchema, customSchema);

  // Verdict mode requires a fresh verifier context (no session resume).
  assert.throws(
    () => prepareVerdictArgs("cc", { prompt: "x", verdictMode: true, sessionId: "s-1" }),
    /fresh verifier context/
  );
  assert.throws(
    () => prepareVerdictArgs("cc", { prompt: "x", verdictMode: true, sessionId: "   " }),
    /fresh verifier context/
  );

  // Verdict mode enforces read-only verification.
  assert.throws(
    () =>
      prepareVerdictArgs("cc", {
        prompt: "x",
        verdictMode: true,
        permissionPolicy: "allow_all",
      }),
    /read-only verification/
  );
  assert.throws(
    () =>
      prepareVerdictArgs("cc", {
        prompt: "x",
        verdictMode: true,
        permissionPolicy: "workspace_write",
      }),
    /read-only verification/
  );

  // Non-verdict cc calls pass through untouched.
  const passthrough = prepareVerdictArgs("cc", {
    prompt: "Implement the fix",
    permissionPolicy: "allow_all",
  });
  assert.equal(passthrough.active, false);
  assert.equal(passthrough.prompt, "Implement the fix");
  assert.equal(passthrough.permissionPolicy, "allow_all");
});
