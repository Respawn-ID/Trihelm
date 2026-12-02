import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  VERDICT_OUTPUT_SCHEMA,
  auditVerdictEvidence,
  parseVerdictResponse,
  prepareVerdictArgs,
  validateVerdictObject,
} from "../lib/verdict.mjs";

function makeTempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trihelm-v170-verdict-"));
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
