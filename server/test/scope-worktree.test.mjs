// Scope auditing, worktree lifecycle/conflicts, output compaction, and backend
// error classification.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { classifyBackendError, formatMcpErrorText } from "../lib/errors.mjs";
import {
  compactCodexItems,
  compactDshToolCalls,
  spillLargeOutput,
} from "../lib/output.mjs";
import {
  auditScopeAfterRun,
  captureGitSnapshot,
  evaluatePathsAgainstScope,
  extractPathsFromToolCall,
  normalizeRelPath,
  resolveScopeConfig,
} from "../lib/scope.mjs";
import {
  supportsGitMergeTree,
  worktreeCheckpoint,
  worktreeCleanup,
  worktreeCreate,
  worktreeCreateAsync,
  worktreeList,
  worktreeListCheckpoints,
  worktreeMerge,
  worktreeRollback,
} from "../lib/worktree.mjs";

import {
  TEST_DIR,
  makeTempDir,
  makeTempGitRepo,
  delay,
} from "./helpers.mjs";

// Git fixture shapes are kept next to the tests that depend on them so the
// shared helper only owns the boilerplate (init, identity, commit).
function makeApiRepo(prefix = "trihelm-scope-api-") {
  return makeTempGitRepo({
    prefix,
    files: {
      "README.md": "# Demo\n",
      "src/api/orders.js": "export const v = 1;\n",
      "lib/billing/pay.js": "export const p = 1;\n",
    },
  });
}

function makeSharedRepo(prefix = "trihelm-scope-shared-") {
  return makeTempGitRepo({
    prefix,
    files: {
      "src/shared.js": "export const x = 1;\n",
      "src/a.js": "export const a = 1;\n",
      "src/b.js": "export const b = 1;\n",
    },
  });
}

function makeMultiRepo(prefix = "trihelm-worktree-multi-") {
  return makeTempGitRepo({
    prefix,
    files: {
      "src/multi.js": [
        "export function top() {",
        "  return 1;",
        "}",
        "",
        "// spacer 1",
        "// spacer 2",
        "// spacer 3",
        "// spacer 4",
        "// spacer 5",
        "",
        "export function bottom() {",
        "  return 2;",
        "}",
        "",
      ].join("\n"),
    },
  });
}

function makeAppRepo(prefix = "trihelm-scope-app-") {
  return makeTempGitRepo({
    prefix,
    repoName: "repo",
    files: {
      "src/app.js": "export const v = 1;\n",
      "secret.config.js": "export const secret = true;\n",
    },
  });
}

test("scope.mjs audits git diffs accurately without flagging pre-existing dirty files", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    // Pre-existing dirty file outside allowedPaths must NOT be flagged if untouched during run
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Dirty before run\n", "utf8");

    const scopeConfig = resolveScopeConfig({
      allowedPaths: ["src/api/"],
      forbiddenPaths: ["lib/billing/"],
    });
    const before = captureGitSnapshot(repoDir);

    // Allowed edit
    fs.writeFileSync(path.join(repoDir, "src", "api", "orders.js"), "export const v = 2;\n", "utf8");
    const okAudit = auditScopeAfterRun(repoDir, before, scopeConfig);
    assert.equal(okAudit.enforced, true);
    assert.deepEqual(okAudit.changedFiles, ["src/api/orders.js"]);
    assert.equal(okAudit.violations.length, 0);

    // Out-of-scope + sensitive edits
    fs.writeFileSync(path.join(repoDir, "lib", "billing", "pay.js"), "export const p = 99;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env.local"), "SECRET=123\n", "utf8");
    const badAudit = auditScopeAfterRun(repoDir, before, scopeConfig);
    assert.equal(badAudit.violations.length, 2);
    const byPath = Object.fromEntries(badAudit.violations.map((v) => [v.path, v]));
    assert.equal(byPath["lib/billing/pay.js"].reason, "forbidden_path");
    assert.equal(byPath[".env.local"].reason, "forbidden_path");

    // Extract paths helper
    const extracted = extractPathsFromToolCall(
      {
        locations: [{ path: path.join(repoDir, "lib/billing/pay.js") }],
        rawInput: { file_path: ".env.local" },
      },
      repoDir
    );
    assert.deepEqual(extracted.sort(), [".env.local", "lib/billing/pay.js"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("worktree.mjs handles create, copyEnv, symlinkDirs, list, dirty guard, and cleanup", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    fs.writeFileSync(path.join(repoDir, ".env.local"), "TOKEN=abc\n", "utf8");
    fs.mkdirSync(path.join(repoDir, "node_modules", "fake-pkg"), { recursive: true });

    const created = worktreeCreate({
      repoCwd: repoDir,
      name: "API Validation",
      copyEnv: true,
      symlinkDirs: ["node_modules"],
    });

    assert.match(created.branch, /^orch\/api-validation-[0-9a-f]{4}$/);
    assert.deepEqual(created.copiedEnvFiles, [".env.local"]);
    assert.deepEqual(created.symlinkedDirs, ["node_modules"]);
    assert.equal(fs.readFileSync(path.join(created.worktreePath, ".env.local"), "utf8"), "TOKEN=abc\n");
    assert.equal(fs.lstatSync(path.join(created.worktreePath, "node_modules")).isSymbolicLink(), true);

    const listed = worktreeList({ repoCwd: repoDir });
    const managed = listed.worktrees.find((w) => w.path === created.worktreePath);
    assert.ok(managed);
    assert.equal(managed.managedByPlugin, true);
    assert.equal(managed.branch, created.branch);

    // Dirty worktree refuses non-forced cleanup
    fs.writeFileSync(path.join(created.worktreePath, "src", "api", "new.js"), "export const n = 1;\n", "utf8");
    assert.throws(
      () => worktreeCleanup({ repoCwd: repoDir, worktreePath: created.worktreePath }),
      /uncommitted\/untracked/
    );

    // Refuses removing main repo
    assert.throws(
      () => worktreeCleanup({ repoCwd: repoDir, worktreePath: repoDir, force: true }),
      /Refusing to remove the main repository/
    );

    // Forced cleanup removes directory and orch/* branch
    const cleaned = worktreeCleanup({
      repoCwd: repoDir,
      worktreePath: created.worktreePath,
      deleteBranch: true,
      force: true,
    });
    assert.equal(cleaned.removed, true);
    assert.equal(cleaned.branchDeleted, true);
    assert.equal(fs.existsSync(created.worktreePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("worktree.mjs does NOT copy .env by default and only copies it when copyEnv: true is explicit", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    fs.writeFileSync(path.join(repoDir, ".env"), "ROOT_SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env.local"), "TOKEN=abc\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env.example"), "TOKEN=\n", "utf8");

    // Default (copyEnv omitted): secrets must NOT be duplicated into the worktree.
    const byDefault = worktreeCreate({ repoCwd: repoDir, name: "env-default" });
    assert.deepEqual(byDefault.copiedEnvFiles, []);
    assert.equal(fs.existsSync(path.join(byDefault.worktreePath, ".env")), false);
    assert.equal(fs.existsSync(path.join(byDefault.worktreePath, ".env.local")), false);

    // Explicit opt-in: non-template env files are copied, templates are not.
    const optedIn = worktreeCreate({ repoCwd: repoDir, name: "env-opt-in", copyEnv: true });
    assert.deepEqual(optedIn.copiedEnvFiles.sort(), [".env", ".env.local"]);
    assert.equal(
      fs.readFileSync(path.join(optedIn.worktreePath, ".env"), "utf8"),
      "ROOT_SECRET=1\n"
    );
    assert.equal(
      fs.readFileSync(path.join(optedIn.worktreePath, ".env.local"), "utf8"),
      "TOKEN=abc\n"
    );
    assert.equal(fs.existsSync(path.join(optedIn.worktreePath, ".env.example")), false);

    // An explicit false is equivalent to the default.
    const optedOut = worktreeCreate({ repoCwd: repoDir, name: "env-opt-out", copyEnv: false });
    assert.deepEqual(optedOut.copiedEnvFiles, []);
    assert.equal(fs.existsSync(path.join(optedOut.worktreePath, ".env")), false);

    worktreeCleanup({ repoCwd: repoDir, worktreePath: byDefault.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: optedIn.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: optedOut.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktree.mjs async create also treats copyEnv as opt-in", async () => {
  const { root, repoDir } = makeApiRepo();
  try {
    fs.writeFileSync(path.join(repoDir, ".env"), "ROOT_SECRET=1\n", "utf8");

    const byDefault = await worktreeCreateAsync({ repoCwd: repoDir, name: "env-async-default" });
    assert.deepEqual(byDefault.copiedEnvFiles, []);
    assert.equal(fs.existsSync(path.join(byDefault.worktreePath, ".env")), false);

    const optedIn = await worktreeCreateAsync({
      repoCwd: repoDir,
      name: "env-async-opt-in",
      copyEnv: true,
    });
    assert.deepEqual(optedIn.copiedEnvFiles, [".env"]);
    assert.equal(fs.readFileSync(path.join(optedIn.worktreePath, ".env"), "utf8"), "ROOT_SECRET=1\n");

    worktreeCleanup({ repoCwd: repoDir, worktreePath: byDefault.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: optedIn.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("errors.mjs classifies quota, rate-limit, auth, timeout, and generic errors accurately", () => {
  const q1 = classifyBackendError("You exceeded your current quota, please check billing", "codex_run");
  assert.equal(q1.errorKind, "quota_exhausted");
  assert.equal(q1.backend, "codex");
  assert.equal(q1.retryable, false);
  assert.equal(q1.reportBeforeFallback, true);
  assert.match(formatMcpErrorText(q1), /reportBeforeFallback/);

  const q2 = classifyBackendError("HTTP 429 Too Many Requests: rate limit exceeded", "dsh_run");
  assert.equal(q2.errorKind, "rate_limited");
  assert.equal(q2.backend, "dsh");
  assert.equal(q2.reportBeforeFallback, true);

  const auth = classifyBackendError("401 Unauthorized: invalid api key", "codex_review");
  assert.equal(auth.errorKind, "auth_error");
  assert.equal(auth.reportBeforeFallback, true);

  const normal = classifyBackendError("SyntaxError: unexpected token", "dsh_run");
  assert.equal(normal.errorKind, "backend_error");
  assert.equal(normal.retryable, true);
  assert.equal(normal.reportBeforeFallback, false);
  assert.equal(formatMcpErrorText(normal), "Error: SyntaxError: unexpected token");
});

test("output.mjs spills oversized responses to disk while preserving head and tail", () => {
  const tmpDir = makeTempDir("orch-output-");
  try {
    const shortRes = spillLargeOutput("hello world", { jobsDir: tmpDir, inlineLimit: 2000 });
    assert.equal(shortRes.truncated, false);
    assert.equal(shortRes.outputFile, null);
    assert.equal(shortRes.text, "hello world");

    const huge = `HEAD_MARKER_${"A".repeat(4000)}_MID_${"B".repeat(4000)}_TAIL_MARKER`;
    const bigRes = spillLargeOutput(huge, {
      jobsDir: tmpDir,
      prefix: "dsh-test",
      inlineLimit: 1500,
    });
    assert.equal(bigRes.truncated, true);
    assert.equal(bigRes.totalChars, huge.length);
    assert.ok(bigRes.outputFile && fs.existsSync(bigRes.outputFile));
    assert.equal(fs.readFileSync(bigRes.outputFile, "utf8"), huge);
    assert.match(bigRes.text, /^HEAD_MARKER_/);
    assert.match(bigRes.text, /_TAIL_MARKER$/);
    assert.match(bigRes.text, /full output saved to/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("scope.mjs diffStat reports added/deleted lines for tracked and untracked files", () => {
  const { root, repoDir } = makeSharedRepo();
  try {
    const scopeConfig = resolveScopeConfig({ allowedPaths: ["src/"] });
    const before = captureGitSnapshot(repoDir);

    fs.writeFileSync(path.join(repoDir, "src", "a.js"), "export const a = 2;\nexport const a2 = 3;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "new.js"), "line1\nline2\nline3\n", "utf8");

    const audit = auditScopeAfterRun(repoDir, before, scopeConfig);
    assert.equal(audit.violations.length, 0);
    assert.equal(audit.diffStat.totalAdded, 5);
    assert.equal(audit.diffStat.totalDeleted, 1);
    const byFile = Object.fromEntries(audit.diffStat.files.map((f) => [f.path, f]));
    assert.equal(byFile["src/a.js"].added, 2);
    assert.equal(byFile["src/a.js"].deleted, 1);
    assert.equal(byFile["src/new.js"].added, 3);
    assert.equal(byFile["src/new.js"].deleted, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("worktree.mjs detects overlapping changed files across parallel worktrees", () => {
  const { root, repoDir } = makeSharedRepo();
  try {
    const wt1 = worktreeCreate({ repoCwd: repoDir, name: "track-a" });
    const wt2 = worktreeCreate({ repoCwd: repoDir, name: "track-b" });

    // Non-overlapping edits first -> no conflicts
    fs.writeFileSync(path.join(wt1.worktreePath, "src", "a.js"), "export const a = 10;\n", "utf8");
    fs.writeFileSync(path.join(wt2.worktreePath, "src", "b.js"), "export const b = 20;\n", "utf8");
    const cleanList = worktreeList({ repoCwd: repoDir });
    assert.equal(cleanList.potentialConflicts.length, 0);

    // Overlapping edit on src/shared.js (one committed, one uncommitted) -> flagged
    fs.writeFileSync(path.join(wt1.worktreePath, "src", "shared.js"), "export const x = 100;\n", "utf8");
    execFileSync("git", ["add", "src/shared.js"], { cwd: wt1.worktreePath });
    execFileSync("git", ["commit", "-q", "-m", "edit shared"], { cwd: wt1.worktreePath });
    fs.writeFileSync(path.join(wt2.worktreePath, "src", "shared.js"), "export const x = 200;\n", "utf8");

    const conflictList = worktreeList({ repoCwd: repoDir });
    assert.equal(conflictList.potentialConflicts.length, 1);
    assert.equal(conflictList.potentialConflicts[0].file, "src/shared.js");
    assert.equal(conflictList.potentialConflicts[0].worktrees.length, 2);

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt1.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt2.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("output.mjs extracts key error lines from omitted middle and compacts verbose Codex command traces", () => {
  const tmpDir = makeTempDir("trihelm-v14-output-");
  try {
    const fillerLines = Array.from({ length: 120 }, (_, i) => `info log line ${i + 1}: ${"x".repeat(40)}`);
    fillerLines[55] = "TypeError: Cannot read properties of undefined (reading 'token')";
    fillerLines[58] = "✖ suite name failed";
    fillerLines[60] = "FAIL src/auth.test.mjs (2 failed)";
    const bigLog = fillerLines.join("\n");

    const spilled = spillLargeOutput(bigLog, {
      jobsDir: tmpDir,
      prefix: "test-err",
      inlineLimit: 1800,
    });
    assert.equal(spilled.truncated, true);
    assert.equal(spilled.totalLines, 120);
    assert.ok(spilled.extractedErrorLines >= 3);
    assert.match(spilled.text, /key error lines in omitted middle/);
    assert.match(spilled.text, /TypeError: Cannot read properties of undefined/);
    assert.match(spilled.text, /✖ suite name failed/);
    assert.match(spilled.text, /120 lines/);

    const commands = [
      ...Array.from({ length: 10 }, (_, i) => ({
        command: `echo ok-${i}`,
        status: "completed",
        exitCode: 0,
      })),
      { command: "npm test", status: "failed", exitCode: 1 },
      { command: "spawn failed", status: "failed", exitCode: null },
    ];
    const fileChanges = [
      ...Array.from({ length: 14 }, (_, i) => ({
        status: "completed",
        changes: [{ path: `src/f${i}.js`, kind: "update" }],
      })),
      { status: "failed", changes: [{ path: "src/broken.js", kind: "update" }] },
    ];

    const compacted = compactCodexItems(fileChanges, commands, { jobsDir: tmpDir });
    assert.equal(compacted.commandsSummary.total, 12);
    assert.equal(compacted.commandsSummary.failed, 2);
    assert.equal(compacted.commandsSummary.succeeded, 10);
    assert.equal(compacted.commandsSummary.omittedPassed, 7);
    assert.equal(compacted.commands.some((c) => c.command === "npm test" && c.exitCode === 1), true);
    assert.equal(compacted.commands.some((c) => c.command === "spawn failed" && c.status === "failed"), true);
    assert.ok(compacted.commandsLogFile && fs.existsSync(compacted.commandsLogFile));
    assert.equal(compacted.fileChanges.length, 12);
    assert.equal(compacted.fileChanges.some((fc) => fc.status === "failed"), true);
    assert.equal(compacted.fileChangesSummary.failedEvents, 1);
    assert.equal(compacted.fileChangesSummary.omittedEvents, 3);
    assert.ok(compacted.fileChangesLogFile && fs.existsSync(compacted.fileChangesLogFile));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("worktree.mjs uses mutually exclusive git merge-tree (clean committed) vs file-overlap (dirty)", () => {
  const { root, repoDir } = makeMultiRepo();
  try {
    const wt1 = worktreeCreate({ repoCwd: repoDir, name: "top-fn" });
    const wt2 = worktreeCreate({ repoCwd: repoDir, name: "bottom-fn" });

    // Edit non-overlapping regions of the SAME file in two clean committed branches
    const orig = fs.readFileSync(path.join(repoDir, "src", "multi.js"), "utf8");
    fs.writeFileSync(
      path.join(wt1.worktreePath, "src", "multi.js"),
      orig.replace("return 1;", "return 100;"),
      "utf8"
    );
    execFileSync("git", ["add", "src/multi.js"], { cwd: wt1.worktreePath });
    execFileSync("git", ["commit", "-q", "-m", "update top"], { cwd: wt1.worktreePath });

    fs.writeFileSync(
      path.join(wt2.worktreePath, "src", "multi.js"),
      orig.replace("return 2;", "return 200;"),
      "utf8"
    );
    execFileSync("git", ["add", "src/multi.js"], { cwd: wt2.worktreePath });
    execFileSync("git", ["commit", "-q", "-m", "update bottom"], { cwd: wt2.worktreePath });

    const nonConflicting = worktreeList({ repoCwd: repoDir });
    if (supportsGitMergeTree(repoDir)) {
      // Clean 3-way merge -> ZERO false-positive overlap noise
      assert.equal(nonConflicting.potentialConflicts.length, 0);
      const wt1Entry = nonConflicting.worktrees.find((w) => w.path === wt1.worktreePath);
      assert.equal(wt1Entry.mergeWithMain.method, "git-merge-tree");
      assert.equal(wt1Entry.mergeWithMain.clean, true);

      // Now introduce a REAL conflicting commit on the same line in wt2
      fs.writeFileSync(
        path.join(wt2.worktreePath, "src", "multi.js"),
        orig.replace("return 1;", "return 999;").replace("return 2;", "return 200;"),
        "utf8"
      );
      execFileSync("git", ["add", "src/multi.js"], { cwd: wt2.worktreePath });
      execFileSync("git", ["commit", "-q", "-m", "conflict top"], { cwd: wt2.worktreePath });

      const realConflict = worktreeList({ repoCwd: repoDir });
      assert.equal(realConflict.potentialConflicts.length, 1);
      assert.equal(realConflict.potentialConflicts[0].file, "src/multi.js");
      assert.equal(realConflict.potentialConflicts[0].method, "git-merge-tree");

      // Advance main with a conflicting edit on top() -> wt1 mergeWithMain flags conflict
      fs.writeFileSync(
        path.join(repoDir, "src", "multi.js"),
        orig.replace("return 1;", "return 777;"),
        "utf8"
      );
      execFileSync("git", ["add", "src/multi.js"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "main edit top"], { cwd: repoDir });

      const mainConflict = worktreeList({ repoCwd: repoDir });
      const wt1AfterMain = mainConflict.worktrees.find((w) => w.path === wt1.worktreePath);
      assert.equal(wt1AfterMain.mergeWithMain.clean, false);
      assert.deepEqual(wt1AfterMain.mergeWithMain.conflictFiles, ["src/multi.js"]);
    }

    // Dirty worktree skips merge-tree and falls back to file-overlap; mixed 3rd dirty worktree stays separated from clean merge-tree conflict
    const wt3 = worktreeCreate({ repoCwd: repoDir, name: "dirty-third" });
    fs.writeFileSync(path.join(wt3.worktreePath, "src", "multi.js"), "// dirty\n", "utf8");
    const mixedRes = worktreeList({ repoCwd: repoDir });
    const wt3Dirty = mixedRes.worktrees.find((w) => w.path === wt3.worktreePath);
    assert.equal(wt3Dirty.mergeWithMain.method, "skipped");
    assert.equal(wt3Dirty.mergeWithMain.reason, "worktree_dirty");
    if (supportsGitMergeTree(repoDir)) {
      const mergeEntry = mixedRes.potentialConflicts.find((c) => c.method === "git-merge-tree");
      const overlapEntry = mixedRes.potentialConflicts.find((c) => c.method === "file-overlap");
      assert.ok(mergeEntry, "Expected confirmed git-merge-tree conflict between wt1 and wt2");
      assert.equal(mergeEntry.worktrees.length, 2);
      assert.ok(overlapEntry, "Expected separate file-overlap entry for dirty wt3");
      assert.equal(overlapEntry.reason, "uncommitted_changes");
    }

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt1.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt2.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt3.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("output.mjs compactDshToolCalls retains all failed calls, compacts verbose turns, and spills full log", () => {
  const jobsDir = makeTempDir("trihelm-v141-dsh-tc-");
  try {
    const small = Array.from({ length: 6 }, (_, i) => ({
      id: `tc-${i}`,
      title: `read file ${i}`,
      kind: "read",
      status: "completed",
    }));
    const uncompacted = compactDshToolCalls(small, { jobsDir });
    assert.equal(uncompacted.toolCalls.length, 6);
    assert.equal(uncompacted.toolCallsSummary, undefined);

    const verbose = [];
    for (let i = 0; i < 18; i += 1) {
      verbose.push({
        id: `tc-${i}`,
        title: `step ${i}`,
        kind: i === 5 ? "execute" : "read",
        status: i === 5 ? "failed" : i === 9 ? "denied" : i === 12 ? "in_progress" : "completed",
      });
    }

    const res = compactDshToolCalls(verbose, { jobsDir });
    assert.equal(res.toolCallsSummary.total, 18);
    assert.equal(res.toolCallsSummary.failed, 2);
    assert.equal(res.toolCallsSummary.completed, 15);
    assert.equal(res.toolCallsSummary.other, 1);
    assert.equal(res.toolCalls.length, 6); // 2 failed + last 4 non-failed
    assert.ok(res.toolCalls.some((c) => c.id === "tc-5" && c.status === "failed"));
    assert.ok(res.toolCalls.some((c) => c.id === "tc-9" && c.status === "denied"));
    assert.ok(res.toolCalls.some((c) => c.id === "tc-17"));
    assert.ok(res.toolCallsLogFile && fs.existsSync(res.toolCallsLogFile));
    const full = JSON.parse(fs.readFileSync(res.toolCallsLogFile, "utf8"));
    assert.equal(full.length, 18);

    // Regression: when spill cannot be written (no jobsDir), keep all calls inline and emit warning
    const noSpill = compactDshToolCalls(verbose, {});
    assert.equal(noSpill.toolCalls.length, 18);
    assert.equal(noSpill.toolCallsSummary, undefined);
    assert.equal(noSpill.toolCallsLogFile, undefined);
    assert.match(noSpill.toolCallsSpillWarning, /kept all toolCalls inline/i);
  } finally {
    fs.rmSync(jobsDir, { recursive: true, force: true });
  }
});
test("scope.mjs auditScopeAfterRun catches files committed during a worker turn (including forbidden files)", () => {
  const { root, repoDir } = makeAppRepo();
  try {
    const scopeConfig = resolveScopeConfig({
      allowedPaths: ["src/"],
      forbiddenPaths: ["secret.config.js"],
    });
    const before = captureGitSnapshot(repoDir);
    assert.ok(before.headSha, "before snapshot should capture HEAD sha");

    // Worker edits an allowed file AND a forbidden file, then commits everything so working tree is clean
    fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const v = 2;\nexport const w = 3;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "secret.config.js"), "export const secret = false;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "worker commit"], { cwd: repoDir });

    const audit = auditScopeAfterRun(repoDir, before, scopeConfig);
    assert.equal(audit.enforced, true);
    assert.deepEqual(audit.changedFiles, ["secret.config.js", "src/app.js"]);
    assert.equal(audit.violations.length, 1);
    assert.equal(audit.violations[0].path, "secret.config.js");
    assert.equal(audit.violations[0].reason, "forbidden_path");
    assert.ok(audit.diffStat.totalAdded >= 3, "diffStat should count committed additions against pre-run HEAD");
    assert.ok(audit.diffStat.totalDeleted >= 2, "diffStat should count committed deletions against pre-run HEAD");

    // Regression: clean committed rename from forbidden source into allowed dir must still flag forbidden source
    const beforeRename = captureGitSnapshot(repoDir);
    execFileSync("git", ["mv", "secret.config.js", "src/moved-secret.js"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "rename forbidden into allowed"], { cwd: repoDir });
    const renameAudit = auditScopeAfterRun(repoDir, beforeRename, scopeConfig);
    assert.ok(renameAudit.changedFiles.includes("secret.config.js"));
    assert.ok(renameAudit.changedFiles.includes("src/moved-secret.js"));
    assert.ok(
      renameAudit.violations.some((v) => v.path === "secret.config.js" && v.reason === "forbidden_path"),
      "committed rename must still catch forbidden source path"
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("scope.mjs auditScopeAfterRun catches initial + multi-commit unborn HEAD and accurate diffStat with dirty edits", () => {
  const root = makeTempDir("trihelm-v141-unborn-");
  try {
    const repoDir = path.join(root, "fresh");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });

    const scopeConfig = resolveScopeConfig({ allowedPaths: ["src/"] });
    const before = captureGitSnapshot(repoDir);
    assert.equal(before.headSha, null);

    // Commit 1 introduces a forbidden file and an allowed file
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "ok.js"), "line1\nline2\nline3\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "outside.txt"), "nope\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "commit 1"], { cwd: repoDir });

    // Commit 2 touches only an allowed file (so HEAD~1..HEAD alone would miss outside.txt!)
    fs.writeFileSync(path.join(repoDir, "src", "second.js"), "a\nb\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "commit 2"], { cwd: repoDir });

    // Unstaged follow-up edit to commit 1's file to verify empty-tree numstat counts all 4 lines, not just +1
    fs.writeFileSync(path.join(repoDir, "src", "ok.js"), "line1\nline2\nline3\nline4\n", "utf8");

    const audit = auditScopeAfterRun(repoDir, before, scopeConfig);
    assert.deepEqual(audit.changedFiles, ["outside.txt", "src/ok.js", "src/second.js"]);
    assert.equal(audit.violations.length, 1);
    assert.equal(audit.violations[0].path, "outside.txt");
    const okStat = audit.diffStat.files.find((f) => f.path === "src/ok.js");
    assert.equal(okStat.added, 4);
    assert.equal(okStat.deleted, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("errors.mjs preserves resumable threadId/sessionId in classifyBackendError and formatMcpErrorText", () => {
  const err = new Error("Codex timed out after 150000ms");
  err.threadId = "thr-resume-123";
  const info = classifyBackendError(err, "codex_run");
  assert.equal(info.errorKind, "timeout");
  assert.equal(info.threadId, "thr-resume-123");
  const text = formatMcpErrorText(info);
  assert.match(text, /thr-resume-123/);

  const dshErr = new Error("dsh ACP request 'session/prompt' timed out after 150000ms");
  dshErr.sessionId = "sess-resume-456";
  dshErr.workerId = "dsh-1";
  const dshInfo = classifyBackendError(dshErr, "dsh_run");
  assert.equal(dshInfo.sessionId, "sess-resume-456");
  assert.equal(dshInfo.workerId, "dsh-1");
  const dshText = formatMcpErrorText(dshInfo);
  assert.match(dshText, /sess-resume-456/);
});

test("scope.mjs canonicalizes relative, absolute, and symlinked paths against cwd", () => {
  const tmp = makeTempDir("trihelm-scope-canonical-");
  try {
    const workspace = path.join(tmp, "workspace");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(workspace, "src", "a.js"), "export const a = 1;\n");
    fs.symlinkSync(outside, path.join(workspace, "link-out"), "dir");
    const workspaceLink = path.join(tmp, "workspace-link");
    fs.symlinkSync(workspace, workspaceLink, "dir");

    assert.equal(normalizeRelPath("src/a.js", workspace), "src/a.js");
    assert.equal(
      normalizeRelPath(path.join(workspace, "src", "a.js"), workspace),
      "src/a.js"
    );
    assert.equal(
      normalizeRelPath(path.join(workspace, "src", "new.js"), workspaceLink),
      "src/new.js"
    );
    assert.match(normalizeRelPath("../outside/escaped.js", workspace), /^\.\.\//);

    // New files below a symlinked parent must canonicalize to the real target,
    // not remain lexically inside the workspace.
    const symlinkedTarget = normalizeRelPath("link-out/new.js", workspace);
    assert.match(symlinkedTarget, /^\.\.\//);

    const scope = resolveScopeConfig({ allowedPaths: ["src/"] });
    assert.equal(evaluatePathsAgainstScope(scope, ["src/a.js"], workspace).allowed, true);
    assert.equal(evaluatePathsAgainstScope(scope, ["src/new.js"], workspace).allowed, true);
    const escaped = evaluatePathsAgainstScope(scope, ["link-out/new.js"], workspace);
    assert.equal(escaped.allowed, false);
    assert.equal(escaped.reason, "outside_workspace");
    const relativeEscape = evaluatePathsAgainstScope(scope, ["../outside/x.js"], workspace);
    assert.equal(relativeEscape.allowed, false);
    assert.equal(relativeEscape.reason, "outside_workspace");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("scope.mjs resolves dangling symlinks and flags outside-workspace escapes", () => {
  const tmp = makeTempDir("trihelm-scope-dangling-");
  try {
    const workspace = path.join(tmp, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const danglingTarget = path.join(tmp, "outside", "not-created");
    fs.symlinkSync(danglingTarget, path.join(workspace, "dangling-out"), "dir");

    const rel = normalizeRelPath("dangling-out/new.js", workspace);
    assert.match(rel, /^\.\.\//);

    const scope = resolveScopeConfig({ allowedPaths: ["src/"] });
    const result = evaluatePathsAgainstScope(scope, ["dangling-out/new.js"], workspace);
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "outside_workspace");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v1.11.0 — Non-polluting git checkpoints, rollback, and atomic sequential
// worktree merges.
// ---------------------------------------------------------------------------

function runGit(repoDir, args) {
  return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
}

function makeVerifyCommand(code) {
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
}

test("worktreeCheckpoint captures full working-tree state non-pollutively; rollback restores exact snapshot", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "cp-track" });
    const wtPath = wt.worktreePath;
    const headBefore = runGit(wtPath, ["rev-parse", "HEAD"]).trim();

    // Dirty state: modified tracked file, deleted tracked file, another modified
    // tracked file, and a new untracked non-ignored file.
    fs.writeFileSync(path.join(wtPath, "src/api/orders.js"), "export const v = 2;\n", "utf8");
    fs.rmSync(path.join(wtPath, "README.md"));
    fs.writeFileSync(path.join(wtPath, "lib/billing/pay.js"), "export const p = 9;\n", "utf8");
    fs.writeFileSync(path.join(wtPath, "src/api/new.js"), "export const n = 1;\n", "utf8");

    const statusBefore = runGit(wtPath, ["status", "--porcelain=v1", "-uall"]);
    const cachedBefore = runGit(wtPath, ["diff", "--cached", "--name-only"]);
    const stashBefore = runGit(wtPath, ["stash", "list"]);

    // repoCwd intentionally omitted: resolves the main repo root from the worktree.
    const cp = worktreeCheckpoint({ worktreePath: wtPath, label: "snapshot-1" });
    assert.match(cp.checkpointId, /^cp-/);
    assert.match(cp.ref, /^refs\/trihelm\/checkpoints\/cp-track\/cp-/);
    assert.match(cp.commitSha, /^[0-9a-f]{40}$/);
    assert.equal(cp.headSha, headBefore);
    assert.equal(cp.worktreePath, wtPath);
    assert.equal(cp.label, "snapshot-1");
    assert.ok(cp.createdAt);

    // The worktree itself must be completely untouched: no index mutation,
    // no branch history change, no stash entry, same dirty status.
    assert.equal(runGit(wtPath, ["rev-parse", "HEAD"]).trim(), headBefore);
    assert.equal(runGit(wtPath, ["status", "--porcelain=v1", "-uall"]), statusBefore);
    assert.equal(runGit(wtPath, ["diff", "--cached", "--name-only"]), cachedBefore);
    assert.equal(runGit(wtPath, ["stash", "list"]), stashBefore);

    // Snapshot commit contains every working-tree file including untracked ones.
    assert.equal(runGit(repoDir, ["rev-parse", "--verify", cp.ref]).trim(), cp.commitSha);
    assert.equal(
      runGit(repoDir, ["show", `${cp.commitSha}:src/api/new.js`]).trim(),
      "export const n = 1;"
    );
    assert.equal(
      runGit(repoDir, ["show", `${cp.commitSha}:src/api/orders.js`]).trim(),
      "export const v = 2;"
    );
    assert.equal(
      runGit(repoDir, ["show", `${cp.commitSha}:lib/billing/pay.js`]).trim(),
      "export const p = 9;"
    );

    const listed = worktreeListCheckpoints({ repoCwd: repoDir, worktreePath: wtPath });
    const expectedTreeSha = runGit(repoDir, ["rev-parse", `${cp.commitSha}^{tree}`]).trim();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].checkpointId, cp.checkpointId);
    assert.equal(listed[0].treeSha, expectedTreeSha);
    assert.equal(listed[0].ref, cp.ref);

    // Post-checkpoint changes: commit new work and leave an extra untracked file.
    fs.writeFileSync(path.join(wtPath, "src/api/orders.js"), "export const v = 99;\n", "utf8");
    fs.writeFileSync(path.join(wtPath, "src/api/post.js"), "export const post = true;\n", "utf8");
    runGit(wtPath, ["add", "-A"]);
    runGit(wtPath, ["commit", "-q", "-m", "post checkpoint commit"]);
    assert.notEqual(runGit(wtPath, ["rev-parse", "HEAD"]).trim(), headBefore);
    fs.writeFileSync(path.join(wtPath, "extra.txt"), "later\n", "utf8");

    const rolled = worktreeRollback({
      repoCwd: repoDir,
      worktreePath: wtPath,
      checkpointId: cp.checkpointId,
    });
    assert.equal(rolled.rolledBack, true);
    assert.equal(rolled.worktreePath, wtPath);
    assert.equal(rolled.checkpointId, cp.checkpointId);
    assert.equal(rolled.headSha, cp.headSha);
    assert.equal(rolled.restoredTreeSha, expectedTreeSha);
    assert.equal(rolled.stagedTreeSha, runGit(repoDir, ["rev-parse", `${headBefore}^{tree}`]).trim());
    assert.match(rolled.recoveryRef, /^refs\/trihelm\/recovery\//);
    assert.equal(runGit(repoDir, ["rev-parse", "--verify", rolled.recoveryRef]).trim().length, 40);

    // HEAD moved back to the checkpoint's original commit (no new commit created).
    assert.equal(runGit(wtPath, ["rev-parse", "HEAD"]).trim(), headBefore);
    assert.equal(fs.readFileSync(path.join(wtPath, "src/api/orders.js"), "utf8"), "export const v = 2;\n");
    assert.equal(fs.existsSync(path.join(wtPath, "README.md")), false);
    assert.equal(fs.readFileSync(path.join(wtPath, "lib/billing/pay.js"), "utf8"), "export const p = 9;\n");
    assert.equal(fs.readFileSync(path.join(wtPath, "src/api/new.js"), "utf8"), "export const n = 1;\n");
    assert.equal(fs.existsSync(path.join(wtPath, "src/api/post.js")), false);
    assert.equal(fs.existsSync(path.join(wtPath, "extra.txt")), false);
    assert.equal(runGit(wtPath, ["stash", "list"]), stashBefore);

    // Restored snapshot appears as uncommitted working-tree state against HEAD.
    const statusAfter = runGit(wtPath, ["status", "--porcelain=v1", "-uall"]);
    assert.match(statusAfter, /\?\? src\/api\/new\.js/);
    assert.match(statusAfter, / D README\.md/);
    assert.match(statusAfter, / M lib\/billing\/pay\.js/);
    assert.match(statusAfter, / M src\/api\/orders\.js/);

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtPath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeCheckpoint keeps newest 20, rolls back to latest by default, and cleanup removes refs", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "cp-prune" });
    const wtPath = wt.worktreePath;
    for (let i = 0; i < 21; i += 1) {
      fs.writeFileSync(
        path.join(wtPath, "src/api/orders.js"),
        `export const v = ${i + 2};\n`,
        "utf8"
      );
      worktreeCheckpoint({ repoCwd: repoDir, worktreePath: wtPath, label: `cp-${i}` });
    }

    const listed = worktreeListCheckpoints({ repoCwd: repoDir, worktreePath: wtPath });
    assert.equal(listed.length, 20);
    assert.equal(listed[0].label, "cp-20", "newest checkpoint must be listed first");
    assert.equal(listed[19].label, "cp-1", "oldest checkpoint beyond the cap must be pruned");
    const refs = runGit(repoDir, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/trihelm/checkpoints",
    ])
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.equal(refs.length, 20, "pruned checkpoints must also remove their refs");

    fs.writeFileSync(path.join(wtPath, "src/api/orders.js"), "export const v = 999;\n", "utf8");
    const rolled = worktreeRollback({ repoCwd: repoDir, worktreePath: wtPath });
    assert.equal(rolled.checkpointId, listed[0].checkpointId);
    assert.equal(
      fs.readFileSync(path.join(wtPath, "src/api/orders.js"), "utf8"),
      "export const v = 22;\n"
    );

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtPath, deleteBranch: true, force: true });
    const refsAfter = runGit(repoDir, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/trihelm/checkpoints",
    ]).trim();
    assert.equal(refsAfter, "", "worktreeCleanup must delete recorded checkpoint refs");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge sequentially merges clean worktrees, skips no-commit branches, and cleans up", () => {
  const { root, repoDir } = makeSharedRepo();
  try {
    const wt1 = worktreeCreate({ repoCwd: repoDir, name: "merge-a" });
    const wt2 = worktreeCreate({ repoCwd: repoDir, name: "merge-b" });
    const wt3 = worktreeCreate({ repoCwd: repoDir, name: "merge-empty" });

    fs.writeFileSync(path.join(wt1.worktreePath, "src/a.js"), "export const a = 10;\n", "utf8");
    runGit(wt1.worktreePath, ["add", "-A"]);
    runGit(wt1.worktreePath, ["commit", "-q", "-m", "edit a"]);

    fs.writeFileSync(path.join(wt2.worktreePath, "src/b.js"), "export const b = 20;\n", "utf8");
    runGit(wt2.worktreePath, ["add", "-A"]);
    runGit(wt2.worktreePath, ["commit", "-q", "-m", "edit b"]);

    const res = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wt3.worktreePath, wt2.worktreePath, wt1.worktreePath],
      cleanupAfterMerge: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.strategy, "merge");
    assert.equal(res.repoRoot, fs.realpathSync(repoDir));
    assert.match(res.baseHead, /^[0-9a-f]{40}$/);
    assert.match(res.finalHead, /^[0-9a-f]{40}$/);
    assert.notEqual(res.finalHead, res.baseHead);
    assert.equal(res.finalHead, runGit(repoDir, ["rev-parse", "HEAD"]).trim());
    assert.deepEqual(
      res.merged.map((m) => m.worktreePath),
      [wt2.worktreePath, wt1.worktreePath],
      "clean branches merge in caller order"
    );
    assert.ok(res.merged.every((m) => m.status === "merged" && m.strategy === "merge"));
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].worktreePath, wt3.worktreePath);
    assert.equal(res.skipped[0].status, "skipped_no_commits");
    assert.equal(res.cleanedUp.length, 2);
    assert.ok(res.cleanedUp.every((c) => c.removed === true && c.branchDeleted === true));
    assert.equal(fs.existsSync(wt1.worktreePath), false);
    assert.equal(fs.existsSync(wt2.worktreePath), false);
    assert.equal(fs.existsSync(wt3.worktreePath), true);
    assert.equal(fs.readFileSync(path.join(repoDir, "src/a.js"), "utf8"), "export const a = 10;\n");
    assert.equal(fs.readFileSync(path.join(repoDir, "src/b.js"), "utf8"), "export const b = 20;\n");

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt3.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge supports squash strategy and explicit targetBranch checkout", () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-worktree-squash-",
    files: { "src/x.js": "export const x = 1;\n" },
  });
  try {
    runGit(repoDir, ["branch", "release"]);
    const wt = worktreeCreate({ repoCwd: repoDir, name: "squash-track" });
    fs.writeFileSync(path.join(wt.worktreePath, "src/x.js"), "export const x = 42;\n", "utf8");
    runGit(wt.worktreePath, ["add", "-A"]);
    runGit(wt.worktreePath, ["commit", "-q", "-m", "edit x"]);

    const res = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wt.worktreePath],
      targetBranch: "release",
      strategy: "squash",
    });
    assert.equal(res.ok, true);
    assert.equal(res.strategy, "squash");
    assert.equal(res.targetBranch, "release");
    assert.equal(runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "release");
    assert.equal(fs.readFileSync(path.join(repoDir, "src/x.js"), "utf8"), "export const x = 42;\n");
    assert.equal(
      runGit(repoDir, ["rev-list", "--count", `${res.baseHead}..${res.finalHead}`]).trim(),
      "1",
      "squash strategy must create exactly one commit across the merged worktree"
    );
    assert.equal(res.merged.length, 1);
    assert.equal(res.merged[0].strategy, "squash");

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge verifyCommand: passes for each/final modes and rolls back to baseHead on failure", () => {
  const { root, repoDir } = makeSharedRepo();
  try {
    const passing = makeVerifyCommand("process.exit(0)");
    const failing = makeVerifyCommand("console.error('VERIFY_FAIL_MARKER'); process.exit(3)");

    // 1) verifyMode: each passing
    const wtEach1 = worktreeCreate({ repoCwd: repoDir, name: "verify-each-1" });
    const wtEach2 = worktreeCreate({ repoCwd: repoDir, name: "verify-each-2" });
    fs.writeFileSync(path.join(wtEach1.worktreePath, "src/a.js"), "export const a = 2;\n", "utf8");
    runGit(wtEach1.worktreePath, ["add", "-A"]);
    runGit(wtEach1.worktreePath, ["commit", "-q", "-m", "a"]);
    fs.writeFileSync(path.join(wtEach2.worktreePath, "src/b.js"), "export const b = 2;\n", "utf8");
    runGit(wtEach2.worktreePath, ["add", "-A"]);
    runGit(wtEach2.worktreePath, ["commit", "-q", "-m", "b"]);
    const eachRes = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wtEach1.worktreePath, wtEach2.worktreePath],
      verifyCommand: passing,
      verifyMode: "each",
    });
    assert.equal(eachRes.ok, true);
    assert.equal(eachRes.verifyResult.mode, "each");
    assert.equal(eachRes.verifyResult.ok, true);
    assert.equal(eachRes.verifyResult.runs.length, 2);
    assert.ok(eachRes.verifyResult.runs.every((r) => r.ok === true && r.exitCode === 0));
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtEach1.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtEach2.worktreePath, deleteBranch: true, force: true });

    // 2) verifyMode: each failing -> auto rollback to baseHead
    const wtFailEach = worktreeCreate({ repoCwd: repoDir, name: "verify-fail-each" });
    fs.writeFileSync(path.join(wtFailEach.worktreePath, "src/a.js"), "export const a = 77;\n", "utf8");
    runGit(wtFailEach.worktreePath, ["add", "-A"]);
    runGit(wtFailEach.worktreePath, ["commit", "-q", "-m", "a fail"]);
    const beforeFailEach = runGit(repoDir, ["rev-parse", "HEAD"]).trim();
    const contentBeforeFailEach = fs.readFileSync(path.join(repoDir, "src/a.js"), "utf8");
    const failEach = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wtFailEach.worktreePath],
      verifyCommand: failing,
      verifyMode: "each",
    });
    assert.equal(failEach.ok, false);
    assert.equal(failEach.reason, "verify_failed");
    assert.equal(failEach.failedAt, wtFailEach.worktreePath);
    assert.equal(failEach.verifyExitCode, 3);
    assert.match(failEach.verifyOutputTail, /VERIFY_FAIL_MARKER/);
    assert.equal(failEach.rolledBack, true);
    assert.equal(failEach.baseHead, beforeFailEach);
    assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]).trim(), beforeFailEach);
    assert.equal(fs.readFileSync(path.join(repoDir, "src/a.js"), "utf8"), contentBeforeFailEach);
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtFailEach.worktreePath, deleteBranch: true, force: true });

    // 3) verifyMode: final passing (single combined verification)
    const wtFinal1 = worktreeCreate({ repoCwd: repoDir, name: "verify-final-1" });
    const wtFinal2 = worktreeCreate({ repoCwd: repoDir, name: "verify-final-2" });
    fs.writeFileSync(path.join(wtFinal1.worktreePath, "src/a.js"), "export const a = 5;\n", "utf8");
    runGit(wtFinal1.worktreePath, ["add", "-A"]);
    runGit(wtFinal1.worktreePath, ["commit", "-q", "-m", "final a"]);
    fs.writeFileSync(path.join(wtFinal2.worktreePath, "src/b.js"), "export const b = 5;\n", "utf8");
    runGit(wtFinal2.worktreePath, ["add", "-A"]);
    runGit(wtFinal2.worktreePath, ["commit", "-q", "-m", "final b"]);
    const finalRes = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wtFinal1.worktreePath, wtFinal2.worktreePath],
      verifyCommand: passing,
      verifyMode: "final",
    });
    assert.equal(finalRes.ok, true);
    assert.equal(finalRes.verifyResult.mode, "final");
    assert.equal(finalRes.verifyResult.ok, true);
    assert.equal(finalRes.verifyResult.exitCode, 0);
    assert.equal(finalRes.verifyResult.runs, undefined);
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtFinal1.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtFinal2.worktreePath, deleteBranch: true, force: true });

    // 4) verifyMode: final failing -> rolls back ALL merged worktrees to baseHead
    const wtFinalFail = worktreeCreate({ repoCwd: repoDir, name: "verify-final-fail" });
    fs.writeFileSync(path.join(wtFinalFail.worktreePath, "src/a.js"), "export const a = 88;\n", "utf8");
    runGit(wtFinalFail.worktreePath, ["add", "-A"]);
    runGit(wtFinalFail.worktreePath, ["commit", "-q", "-m", "final fail"]);
    const beforeFinalFail = runGit(repoDir, ["rev-parse", "HEAD"]).trim();
    const contentBeforeFinalFail = fs.readFileSync(path.join(repoDir, "src/a.js"), "utf8");
    const finalFail = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wtFinalFail.worktreePath],
      verifyCommand: failing,
      verifyMode: "final",
    });
    assert.equal(finalFail.ok, false);
    assert.equal(finalFail.reason, "verify_failed");
    assert.equal(finalFail.rolledBack, true);
    assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]).trim(), beforeFinalFail);
    assert.equal(fs.readFileSync(path.join(repoDir, "src/a.js"), "utf8"), contentBeforeFinalFail);
    assert.equal(finalFail.verifyResult.mode, "final");
    assert.equal(finalFail.verifyResult.ok, false);
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtFinalFail.worktreePath, deleteBranch: true, force: true });

    // 5) autoRollbackOnFailure: false leaves verified state in place
    const wtNoRollback = worktreeCreate({ repoCwd: repoDir, name: "verify-no-rollback" });
    fs.writeFileSync(path.join(wtNoRollback.worktreePath, "src/b.js"), "export const b = 66;\n", "utf8");
    runGit(wtNoRollback.worktreePath, ["add", "-A"]);
    runGit(wtNoRollback.worktreePath, ["commit", "-q", "-m", "no rollback"]);
    const beforeNoRb = runGit(repoDir, ["rev-parse", "HEAD"]).trim();
    const noRb = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wtNoRollback.worktreePath],
      verifyCommand: failing,
      verifyMode: "each",
      autoRollbackOnFailure: false,
    });
    assert.equal(noRb.ok, false);
    assert.equal(noRb.reason, "verify_failed");
    assert.equal(noRb.rolledBack, false);
    assert.notEqual(runGit(repoDir, ["rev-parse", "HEAD"]).trim(), beforeNoRb);
    assert.equal(fs.readFileSync(path.join(repoDir, "src/b.js"), "utf8"), "export const b = 66;\n");
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtNoRollback.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge orders conflicting branches last, detects true conflicts, aborts, and rolls back atomically", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wtConflict = worktreeCreate({ repoCwd: repoDir, name: "conflict-track" });
    const wtClean = worktreeCreate({ repoCwd: repoDir, name: "clean-track" });

    // Advance main first so wtConflict's branch genuinely conflicts with baseHead.
    fs.writeFileSync(path.join(repoDir, "src/api/orders.js"), "export const v = 2;\n", "utf8");
    runGit(repoDir, ["add", "-A"]);
    runGit(repoDir, ["commit", "-q", "-m", "main advances orders"]);

    fs.writeFileSync(path.join(wtConflict.worktreePath, "src/api/orders.js"), "export const v = 3;\n", "utf8");
    runGit(wtConflict.worktreePath, ["add", "-A"]);
    runGit(wtConflict.worktreePath, ["commit", "-q", "-m", "wt conflict orders"]);

    fs.writeFileSync(path.join(wtClean.worktreePath, "lib/billing/pay.js"), "export const p = 5;\n", "utf8");
    runGit(wtClean.worktreePath, ["add", "-A"]);
    runGit(wtClean.worktreePath, ["commit", "-q", "-m", "wt clean pay"]);

    // Caller passes the conflicting branch FIRST; merge-tree pre-check must
    // reorder the clean branch ahead of it.
    const res = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wtConflict.worktreePath, wtClean.worktreePath],
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "merge_conflict");
    assert.equal(res.failedAt, wtConflict.worktreePath);
    assert.ok(res.conflictFiles.includes("src/api/orders.js"));
    assert.equal(res.rolledBack, true);
    assert.equal(res.baseHead, runGit(repoDir, ["rev-parse", "HEAD"]).trim());
    assert.equal(
      res.merged.length,
      1,
      "the clean branch must have been merged before the conflicting one was attempted"
    );
    assert.equal(res.merged[0].worktreePath, wtClean.worktreePath);
    assert.deepEqual(res.remaining, []);
    assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]).trim(), res.baseHead);
    assert.equal(fs.readFileSync(path.join(repoDir, "src/api/orders.js"), "utf8"), "export const v = 2;\n");
    assert.equal(fs.readFileSync(path.join(repoDir, "lib/billing/pay.js"), "utf8"), "export const p = 1;\n");

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtConflict.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtClean.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge rejects dirty target repo, dirty worktrees, and invalid arguments", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "guard-track" });
    fs.writeFileSync(path.join(wt.worktreePath, "src/api/orders.js"), "export const v = 2;\n", "utf8");

    // Dirty worktree must be rejected before anything is merged.
    assert.throws(
      () => worktreeMerge({ repoCwd: repoDir, worktreePaths: [wt.worktreePath] }),
      /Commit changes in the worktree first/
    );

    // Commit in worktree; now dirty the main repo target -> rejected.
    runGit(wt.worktreePath, ["add", "-A"]);
    runGit(wt.worktreePath, ["commit", "-q", "-m", "edit"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# dirty main\n", "utf8");
    assert.throws(
      () => worktreeMerge({ repoCwd: repoDir, worktreePaths: [wt.worktreePath] }),
      /Refusing to merge into a dirty working tree/
    );
    // Restore main repo cleanliness for validation checks.
    runGit(repoDir, ["checkout", "--", "README.md"]);

    assert.throws(
      () => worktreeMerge({ repoCwd: repoDir, worktreePaths: [] }),
      /non-empty array/
    );
    assert.throws(
      () =>
        worktreeMerge({
          repoCwd: repoDir,
          worktreePaths: [wt.worktreePath],
          strategy: "rebase",
        }),
      /Invalid merge strategy/
    );
    assert.throws(
      () =>
        worktreeMerge({
          repoCwd: repoDir,
          worktreePaths: [wt.worktreePath],
          verifyMode: "sometimes",
        }),
      /Invalid verifyMode/
    );
    assert.throws(
      () => worktreeMerge({ repoCwd: repoDir, worktreePaths: [repoDir] }),
      /Refusing to merge the main repository worktree/
    );

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v1.11.0 Pass-1 regression coverage: checkpoint robustness, staged index
// preservation, branch identity, strict cleanliness, target validation,
// squash conflict cleanup, concurrent mutation detection, and stale locks.
// ---------------------------------------------------------------------------

test("worktreeCheckpoint works in plain `git worktree add` repos without an existing .codex-dsh-worktrees dir", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const worktreesRoot = path.join(
      path.dirname(fs.realpathSync(repoDir)),
      ".codex-dsh-worktrees"
    );
    assert.equal(fs.existsSync(worktreesRoot), false);
    const plainWt = path.join(root, "plain-linked-wt");
    runGit(repoDir, ["worktree", "add", "-b", "plain-branch", plainWt, "HEAD"]);
    const wtReal = fs.realpathSync(plainWt);
    fs.writeFileSync(path.join(wtReal, "src/api/orders.js"), "export const v = 5;\n", "utf8");

    const cp = worktreeCheckpoint({ worktreePath: wtReal, label: "plain-wt" });
    assert.match(cp.checkpointId, /^cp-/);
    assert.equal(fs.existsSync(worktreesRoot), true);
    assert.equal(runGit(repoDir, ["rev-parse", "--verify", cp.ref]).trim(), cp.commitSha);
    assert.equal(
      runGit(repoDir, ["show", `${cp.commitSha}:src/api/orders.js`]).trim(),
      "export const v = 5;"
    );
    const manifest = JSON.parse(
      fs.readFileSync(path.join(worktreesRoot, ".manifest.json"), "utf8")
    );
    assert.ok(manifest.entries[wtReal], "manifest entry must be created for plain worktrees");

    const rolled = worktreeRollback({ worktreePath: wtReal, checkpointId: cp.checkpointId });
    assert.equal(rolled.rolledBack, true);
    assert.equal(
      fs.readFileSync(path.join(wtReal, "src/api/orders.js"), "utf8"),
      "export const v = 5;\n"
    );

    runGit(repoDir, ["worktree", "remove", "--force", wtReal]);
    runGit(repoDir, ["branch", "-D", "plain-branch"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeCheckpoint preserves staged index tree separately from working tree; rollback restores both", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "staged-sep" });
    const wtPath = wt.worktreePath;
    const headBefore = runGit(wtPath, ["rev-parse", "HEAD"]).trim();

    // Stage version A, then write unstaged version B plus an untracked file.
    fs.writeFileSync(
      path.join(wtPath, "src/api/orders.js"),
      "export const v = 'staged-A';\n",
      "utf8"
    );
    runGit(wtPath, ["add", "src/api/orders.js"]);
    fs.writeFileSync(
      path.join(wtPath, "src/api/orders.js"),
      "export const v = 'unstaged-B';\n",
      "utf8"
    );
    fs.writeFileSync(path.join(wtPath, "src/api/untracked.js"), "export const u = 1;\n", "utf8");

    const cp = worktreeCheckpoint({ repoCwd: repoDir, worktreePath: wtPath, label: "staged-sep" });
    assert.notEqual(cp.stagedTreeSha, cp.treeSha);
    assert.equal(
      runGit(repoDir, ["show", `${cp.stagedTreeSha}:src/api/orders.js`]).trim(),
      "export const v = 'staged-A';"
    );
    assert.equal(
      runGit(repoDir, ["show", `${cp.commitSha}:src/api/orders.js`]).trim(),
      "export const v = 'unstaged-B';"
    );

    // Checkpoint commit message carries a self-describing JSON trailer.
    const body = runGit(repoDir, ["log", "-1", "--format=%B", cp.commitSha]);
    assert.match(body, /Trihelm-Checkpoint: \{/);
    const trailerLine = body
      .split("\n")
      .find((line) => line.startsWith("Trihelm-Checkpoint:"));
    const trailer = JSON.parse(trailerLine.slice("Trihelm-Checkpoint:".length).trim());
    assert.equal(trailer.stagedTreeSha, cp.stagedTreeSha);
    assert.equal(trailer.workTreeSha, cp.treeSha);
    assert.equal(trailer.headSha, headBefore);
    assert.equal(trailer.branch, wt.branch);
    assert.equal(trailer.detached, false);

    // Mutate after checkpoint, then roll back.
    runGit(wtPath, ["add", "-A"]);
    runGit(wtPath, ["commit", "-q", "-m", "post checkpoint"]);
    fs.writeFileSync(path.join(wtPath, "extra.txt"), "later\n", "utf8");

    const rolled = worktreeRollback({
      repoCwd: repoDir,
      worktreePath: wtPath,
      checkpointId: cp.checkpointId,
    });
    assert.equal(rolled.rolledBack, true);
    assert.equal(rolled.stagedTreeSha, cp.stagedTreeSha);
    assert.equal(runGit(wtPath, ["rev-parse", "HEAD"]).trim(), headBefore);

    // Working tree = version B + untracked; index = version A staged.
    assert.equal(
      fs.readFileSync(path.join(wtPath, "src/api/orders.js"), "utf8"),
      "export const v = 'unstaged-B';\n"
    );
    assert.equal(fs.existsSync(path.join(wtPath, "src/api/untracked.js")), true);
    assert.equal(fs.existsSync(path.join(wtPath, "extra.txt")), false);
    assert.equal(
      runGit(wtPath, ["show", ":src/api/orders.js"]).trim(),
      "export const v = 'staged-A';"
    );
    assert.equal(runGit(wtPath, ["diff", "--cached", "--name-only"]).trim(), "src/api/orders.js");
    const status = runGit(wtPath, ["status", "--porcelain=v1", "-uall"]);
    assert.match(status, /MM src\/api\/orders\.js/);
    assert.match(status, /\?\? src\/api\/untracked\.js/);

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wtPath, deleteBranch: true, force: true });
    const recoveryRefs = runGit(repoDir, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/trihelm/recovery",
    ]).trim();
    assert.equal(recoveryRefs, "", "cleanup must remove recovery snapshot refs");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeRollback refuses rollback when the worktree branch changed or was detached", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "branch-guard" });
    const wtPath = wt.worktreePath;
    fs.writeFileSync(path.join(wtPath, "src/api/orders.js"), "export const v = 2;\n", "utf8");
    const cp = worktreeCheckpoint({ repoCwd: repoDir, worktreePath: wtPath, label: "on-orch" });

    runGit(wtPath, ["checkout", "-q", "-b", "other-branch"]);
    fs.writeFileSync(path.join(wtPath, "src/api/orders.js"), "export const v = 3;\n", "utf8");

    assert.throws(
      () =>
        worktreeRollback({ repoCwd: repoDir, worktreePath: wtPath, checkpointId: cp.checkpointId }),
      (err) => {
        assert.match(err.message, /^Branch mismatch: checkpoint was created on '/);
        assert.match(err.message, /but worktree is currently on 'other-branch'/);
        return true;
      }
    );
    // Nothing was reset by the refused rollback.
    assert.equal(runGit(wtPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "other-branch");
    assert.equal(
      fs.readFileSync(path.join(wtPath, "src/api/orders.js"), "utf8"),
      "export const v = 3;\n"
    );

    runGit(wtPath, ["checkout", "-q", "--detach"]);
    assert.throws(
      () =>
        worktreeRollback({ repoCwd: repoDir, worktreePath: wtPath, checkpointId: cp.checkpointId }),
      /Branch mismatch: checkpoint was created on .* but worktree is currently detached/
    );

    worktreeCleanup({
      repoCwd: repoDir,
      worktreePath: wtPath,
      deleteBranch: false,
      force: true,
    });
    runGit(repoDir, ["branch", "-D", "other-branch"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge strict cleanliness check fails loudly when git status cannot run", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "strict-clean" });
    const wtPath = wt.worktreePath;
    // Break the linked worktree's .git pointer so `git status` fails there.
    fs.rmSync(path.join(wtPath, ".git"), { force: true });
    assert.throws(
      () => worktreeMerge({ repoCwd: repoDir, worktreePaths: [wtPath] }),
      /Refusing to merge: Failed to verify working tree cleanliness/
    );
    fs.rmSync(wtPath, { recursive: true, force: true });
    runGit(repoDir, ["worktree", "prune"]);
    runGit(repoDir, ["branch", "-D", wt.branch]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge validates targetBranch strictly and rejects detached HEAD targets", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "target-validate" });
    fs.writeFileSync(path.join(wt.worktreePath, "src/api/orders.js"), "export const v = 2;\n", "utf8");
    runGit(wt.worktreePath, ["add", "-A"]);
    runGit(wt.worktreePath, ["commit", "-q", "-m", "edit"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]).trim();
    runGit(repoDir, ["tag", "v1-tag"]);

    for (const bad of ["-b", "--orphan", "does-not-exist", "v1-tag", headSha, "HEAD", "  "]) {
      assert.throws(
        () =>
          worktreeMerge({
            repoCwd: repoDir,
            worktreePaths: [wt.worktreePath],
            targetBranch: bad,
          }),
        /Invalid targetBranch|does not exist as a local branch|Invalid `targetBranch`/,
        `expected rejection for targetBranch ${JSON.stringify(bad)}`
      );
    }
    assert.throws(
      () =>
        worktreeMerge({
          repoCwd: repoDir,
          worktreePaths: [wt.worktreePath],
          targetBranch: 123,
        }),
      /Invalid `targetBranch`/
    );

    runGit(repoDir, ["checkout", "-q", "--detach", headSha]);
    assert.throws(
      () => worktreeMerge({ repoCwd: repoDir, worktreePaths: [wt.worktreePath] }),
      /detached HEAD/
    );

    worktreeCleanup({
      repoCwd: repoDir,
      worktreePath: wt.worktreePath,
      deleteBranch: true,
      force: true,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge squash conflict with autoRollbackOnFailure:false restores only the failed step", () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-worktree-squash-fail-",
    files: { "src/shared.js": "line1\nline2\nline3\n" },
  });
  try {
    const wt1 = worktreeCreate({ repoCwd: repoDir, name: "sq-1" });
    const wt2 = worktreeCreate({ repoCwd: repoDir, name: "sq-2" });

    fs.writeFileSync(
      path.join(wt1.worktreePath, "src/shared.js"),
      "line1\nLINE_ONE\nline3\n",
      "utf8"
    );
    runGit(wt1.worktreePath, ["add", "-A"]);
    runGit(wt1.worktreePath, ["commit", "-q", "-m", "wt1 edit"]);

    fs.writeFileSync(
      path.join(wt2.worktreePath, "src/shared.js"),
      "line1\nLINE_CONFLICT\nline3\n",
      "utf8"
    );
    runGit(wt2.worktreePath, ["add", "-A"]);
    runGit(wt2.worktreePath, ["commit", "-q", "-m", "wt2 edit"]);

    const res = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wt1.worktreePath, wt2.worktreePath],
      strategy: "squash",
      autoRollbackOnFailure: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "merge_conflict");
    assert.equal(res.failedAt, wt2.worktreePath);
    assert.equal(res.rolledBack, false);
    assert.equal(res.restoredFailedStep, true);
    assert.equal(res.merged.length, 1);
    assert.ok(res.conflictFiles.includes("src/shared.js"));

    // First squash commit is preserved; the failed second step left no
    // conflict markers, no staged squash state, and no SQUASH_MSG.
    assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]).trim(), res.merged[0].commitSha);
    assert.equal(
      fs.readFileSync(path.join(repoDir, "src/shared.js"), "utf8"),
      "line1\nLINE_ONE\nline3\n"
    );
    assert.equal(runGit(repoDir, ["status", "--porcelain=v1", "-uall"]).trim(), "");
    assert.equal(fs.existsSync(path.join(repoDir, ".git", "SQUASH_MSG")), false);

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt1.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt2.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge detects concurrent mutation before rollback and preserves the concurrent commit", () => {
  const { root, repoDir } = makeSharedRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "concurrent-verify" });
    fs.writeFileSync(path.join(wt.worktreePath, "src/a.js"), "export const a = 9;\n", "utf8");
    runGit(wt.worktreePath, ["add", "-A"]);
    runGit(wt.worktreePath, ["commit", "-q", "-m", "edit a"]);

    const concurrentVerify = makeVerifyCommand(
      `require("node:child_process").execFileSync("git", ["commit", "--allow-empty", "-m", "concurrent"], { cwd: process.cwd() }); process.exit(1)`
    );
    const res = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wt.worktreePath],
      verifyCommand: concurrentVerify,
      verifyMode: "each",
      autoRollbackOnFailure: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "verify_failed");
    assert.equal(res.rolledBack, false);
    assert.equal(res.concurrentMutationDetected, true);
    assert.match(res.rollbackError, /HEAD changed from/);

    const head = runGit(repoDir, ["rev-parse", "HEAD"]).trim();
    assert.notEqual(head, res.baseHead);
    assert.equal(runGit(repoDir, ["log", "-1", "--format=%s"]).trim(), "concurrent");
    assert.equal(runGit(repoDir, ["show", "HEAD:src/a.js"]).trim(), "export const a = 9;");

    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeCheckpoint aborts instead of substituting HEAD tree when git write-tree fails on unmerged index", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "unmerged-index" });
    const hashBlob = (content) =>
      execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: wt.worktreePath,
        input: content,
        encoding: "utf8",
      }).trim();
    const b1 = hashBlob("one\n");
    const b2 = hashBlob("two\n");
    const b3 = hashBlob("three\n");
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: wt.worktreePath,
      input: `100644 ${b1} 1\tsrc/a.js\n100644 ${b2} 2\tsrc/a.js\n100644 ${b3} 3\tsrc/a.js\n`,
      encoding: "utf8",
    });
    assert.match(
      execFileSync("git", ["ls-files", "-u"], { cwd: wt.worktreePath, encoding: "utf8" }),
      /src\/a\.js/
    );
    assert.throws(
      () =>
        worktreeCheckpoint({
          repoCwd: repoDir,
          worktreePath: wt.worktreePath,
          label: "unmerged",
        }),
      /Unable to capture staged index tree|git write-tree failed/
    );
    assert.equal(
      execFileSync("git", ["for-each-ref", "refs/trihelm/checkpoints"], {
        cwd: repoDir,
        encoding: "utf8",
      }).trim(),
      "",
      "no checkpoint ref may be created on write-tree failure"
    );
    worktreeCleanup({
      repoCwd: repoDir,
      worktreePath: wt.worktreePath,
      deleteBranch: true,
      force: true,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge success path refuses cleanup and reports concurrent_mutation when verify dirties the tree", () => {
  const { root, repoDir } = makeSharedRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "concurrent-success" });
    fs.writeFileSync(path.join(wt.worktreePath, "src/a.js"), "export const a = 31;\n", "utf8");
    runGit(wt.worktreePath, ["add", "-A"]);
    runGit(wt.worktreePath, ["commit", "-q", "-m", "edit a concurrent success"]);

    const mutatingVerify = makeVerifyCommand(
      `require("node:fs").writeFileSync("concurrent-note.txt", "dirty", "utf8"); process.exit(0)`
    );
    const res = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wt.worktreePath],
      verifyCommand: mutatingVerify,
      verifyMode: "each",
      cleanupAfterMerge: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "concurrent_mutation");
    assert.equal(res.concurrentMutationDetected, true);
    assert.equal(res.rolledBack, false);
    assert.equal(res.merged.length, 1);
    assert.equal(fs.existsSync(wt.worktreePath), true, "cleanup must be refused");
    assert.equal(
      fs.readFileSync(path.join(repoDir, "concurrent-note.txt"), "utf8"),
      "dirty",
      "concurrent untracked artifact must be preserved"
    );
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge verify failure with untracked concurrent edits refuses destructive rollback", () => {
  const { root, repoDir } = makeSharedRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "concurrent-fail-dirty" });
    fs.writeFileSync(path.join(wt.worktreePath, "src/b.js"), "export const b = 44;\n", "utf8");
    runGit(wt.worktreePath, ["add", "-A"]);
    runGit(wt.worktreePath, ["commit", "-q", "-m", "edit b concurrent fail"]);

    const mutatingFail = makeVerifyCommand(
      `require("node:fs").writeFileSync("concurrent-fail-note.txt", "keep", "utf8"); process.exit(1)`
    );
    const res = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wt.worktreePath],
      verifyCommand: mutatingFail,
      verifyMode: "each",
      autoRollbackOnFailure: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "verify_failed");
    assert.equal(res.rolledBack, false);
    assert.equal(res.concurrentMutationDetected, true);
    assert.match(res.rollbackError, /unexpected|untracked/);
    assert.notEqual(runGit(repoDir, ["rev-parse", "HEAD"]).trim(), res.baseHead);
    assert.equal(
      fs.readFileSync(path.join(repoDir, "concurrent-fail-note.txt"), "utf8"),
      "keep",
      "destructive clean must be refused to preserve concurrent edits"
    );
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeMerge detects source worktree mutation before a later merge step", () => {
  const { root, repoDir } = makeSharedRepo();
  try {
    const wt1 = worktreeCreate({ repoCwd: repoDir, name: "src-mut-1" });
    const wt2 = worktreeCreate({ repoCwd: repoDir, name: "src-mut-2" });
    fs.writeFileSync(path.join(wt1.worktreePath, "src/a.js"), "export const a = 51;\n", "utf8");
    runGit(wt1.worktreePath, ["add", "-A"]);
    runGit(wt1.worktreePath, ["commit", "-q", "-m", "wt1 commit"]);
    fs.writeFileSync(path.join(wt2.worktreePath, "src/b.js"), "export const b = 52;\n", "utf8");
    runGit(wt2.worktreePath, ["add", "-A"]);
    runGit(wt2.worktreePath, ["commit", "-q", "-m", "wt2 commit"]);

    const mutateSource = makeVerifyCommand(
      `require("node:child_process").execFileSync("git", ["commit", "--allow-empty", "-m", "source-mutated"], { cwd: ${JSON.stringify(wt2.worktreePath)} }); process.exit(0)`
    );
    const res = worktreeMerge({
      repoCwd: repoDir,
      worktreePaths: [wt1.worktreePath, wt2.worktreePath],
      verifyCommand: mutateSource,
      verifyMode: "each",
      cleanupAfterMerge: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "concurrent_mutation");
    assert.equal(res.concurrentMutationDetected, true);
    assert.equal(res.rolledBack, false);
    assert.equal(res.merged.length, 1);
    assert.equal(fs.existsSync(wt2.worktreePath), true, "cleanup skipped after source mutation");
    assert.equal(
      runGit(wt2.worktreePath, ["log", "-1", "--format=%s"]).trim(),
      "source-mutated",
      "concurrent source commit must be preserved"
    );
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt1.worktreePath, deleteBranch: true, force: true });
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt2.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("worktreeCheckpoint reclaims stale dead-PID manifest locks", () => {
  const { root, repoDir } = makeApiRepo();
  try {
    const wt = worktreeCreate({ repoCwd: repoDir, name: "lock-stale" });
    const worktreesRoot = path.join(
      path.dirname(fs.realpathSync(repoDir)),
      ".codex-dsh-worktrees"
    );
    const lockPath = path.join(worktreesRoot, ".manifest.json.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999999, token: "stale-token", createdAt: new Date().toISOString() }),
      "utf8"
    );
    const cp = worktreeCheckpoint({
      repoCwd: repoDir,
      worktreePath: wt.worktreePath,
      label: "after-stale-lock",
    });
    assert.match(cp.checkpointId, /^cp-/);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
    worktreeCleanup({ repoCwd: repoDir, worktreePath: wt.worktreePath, deleteBranch: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
