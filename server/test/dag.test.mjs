// DAG validation, scheduling, pause/resume, worktree safety, leases, and shell
// execution.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DAG_LIMITS,
  DagExecutor,
  VALID_NODE_KINDS,
  interpolateNodeTemplate,
  runShellNode,
  selectCrossFamilyReviewBackend,
  validateDagSpec,
} from "../lib/dag.mjs";
import { worktreeCreateAsync } from "../lib/worktree.mjs";

import { makeTempDir, delay } from "./helpers.mjs";

const DAG_MODULE_URL = new URL("../lib/dag.mjs", import.meta.url).href;

function makeTempRoot(prefix = "trihelm-dag-") {
  return makeTempDir(prefix);
}

function worker(id, overrides = {}) {
  return {
    id,
    kind: "worker",
    prompt: `Implement ${id}`,
    cwd: undefined,
    ...overrides,
  };
}

function shell(id, overrides = {}) {
  return {
    id,
    kind: "shell",
    argv: [process.execPath, "-e", "console.log('ok')"],
    ...overrides,
  };
}

function review(id, overrides = {}) {
  return {
    id,
    kind: "review",
    prompt: `Review ${id}`,
    backend: "codex",
    ...overrides,
  };
}

function acceptedVerdict(summary = "accepted") {
  return {
    verdict: "ACCEPTED",
    summary,
    commands_run: [],
    findings: [],
    unverified: [],
  };
}

function rejectedVerdict(findings = []) {
  return {
    verdict: "REJECTED",
    summary: "The implementation has a blocking defect.",
    commands_run: [{ command: "npm test", exit_code: 1, output_tail: "FAIL" }],
    findings,
    unverified: [],
  };
}

function quotaError(kind = "quota_exhausted", message = "quota exhausted") {
  const err = new Error(message);
  err.errorInfo = {
    errorKind: kind,
    backend: "dsh",
    retryable: false,
    reportBeforeFallback: true,
    message,
  };
  return err;
}

async function withTempRoot(fn, prefix) {
  const root = makeTempRoot(prefix);
  try {
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delay(intervalMs);
  }
  return false;
}

test("DAG constants and validateDagSpec normalize defaults, topo order, and depth", () => {
  assert.deepEqual(DAG_LIMITS, {
    maxNodes: 20,
    maxDepth: 8,
    maxConcurrency: 4,
    defaultConcurrency: 3,
    maxNodeRetries: 1,
    maxShellTailLines: 30,
  });
  assert.deepEqual(VALID_NODE_KINDS, ["worker", "shell", "review"]);

  const root = makeTempRoot();
  try {
    const validated = validateDagSpec(
      {
        maxConcurrency: 2,
        nodes: [
          worker("A", { permissionPolicy: "read_only", cwd: root }),
          worker("B", { backend: "codex", worktree: true, cwd: root, dependsOn: ["A"] }),
          shell("C", { cwd: root, dependsOn: ["B"], retries: 1 }),
          review("D", { backend: "auto", cwd: root, dependsOn: ["C"] }),
        ],
      },
      { defaultCwd: root }
    );

    assert.deepEqual(validated.topoOrder, ["A", "B", "C", "D"]);
    assert.equal(validated.depth, 4);
    assert.deepEqual(validated.concurrentWriteNodeIds, []);
    assert.equal(validated.nodeMap.A.backend, "auto");
    assert.equal(validated.nodeMap.A.permissionPolicy, "read_only");
    assert.equal(validated.nodeMap.A.retries, 0);
    assert.equal(validated.nodeMap.B.backend, "codex");
    assert.equal(validated.nodeMap.B.worktree, true);
    assert.equal(validated.nodeMap.C.retries, 1);
    assert.equal(validated.nodeMap.D.backend, "auto");
    assert.equal(validated.nodeMap.A.resolvedCwd, path.resolve(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("validateDagSpec rejects cycles, excessive depth, node overflow, and unsafe ids", () => {
  assert.throws(
    () =>
      validateDagSpec({
        nodes: [
          shell("A", { dependsOn: ["B"] }),
          shell("B", { dependsOn: ["A"] }),
        ],
      }),
    (err) => /cycle/i.test(err.message) && /\bA\b/.test(err.message) && /\bB\b/.test(err.message)
  );

  const tooDeep = [];
  for (let i = 0; i < 9; i += 1) {
    tooDeep.push(
      shell(`N${i}`, i === 0 ? {} : { dependsOn: [`N${i - 1}`] })
    );
  }
  assert.throws(() => validateDagSpec({ nodes: tooDeep }), /depth|maximum/i);

  const tooMany = [];
  for (let i = 0; i < DAG_LIMITS.maxNodes + 1; i += 1) {
    tooMany.push(shell(`S${i}`));
  }
  assert.throws(() => validateDagSpec({ nodes: tooMany }), /maximum|20/i);

  for (const badId of ["__proto__", "prototype", "constructor", "bad id", "", "a".repeat(65)]) {
    assert.throws(
      () => validateDagSpec({ nodes: [shell(badId)] }),
      /invalid id|reserved/i,
      `Expected id ${JSON.stringify(badId)} to be rejected`
    );
  }

  assert.throws(
    () => validateDagSpec({ nodes: [shell("A"), shell("A")] }),
    /Duplicate node id/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [shell("A", { dependsOn: ["MISSING"] })] }),
    /unknown node/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [shell("A", { dependsOn: ["A"] })] }),
    /itself/i
  );
});
test("validateDagSpec enforces per-kind required fields and retry bounds", () => {
  assert.throws(
    () => validateDagSpec({ nodes: [{ id: "A", kind: "worker", prompt: "  " }] }),
    /prompt/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [{ id: "A", kind: "shell" }] }),
    /requires either/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [{ id: "A", kind: "shell", argv: [] }] }),
    /requires either/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [worker("A", { backend: "unknown" })] }),
    /backend/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [worker("A", { permissionPolicy: "write_everything" })] }),
    /permissionPolicy/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [worker("A", { retries: 2 })] }),
    /retries/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [shell("A", { retries: -1 })] }),
    /retries/i
  );
  assert.throws(
    () => validateDagSpec({ nodes: [review("A", { backend: "unknown" })] }),
    /backend/i
  );
});
test("parallel same-cwd write safety requires serialization, worktree isolation, or read-only", () => {
  const cwd = path.resolve("/tmp/trihelm-dag-safety");
  const twoWriters = (extraA = {}, extraB = {}, specExtra = {}) => ({
    ...specExtra,
    nodes: [
      worker("A", { cwd, ...extraA }),
      worker("B", { cwd, ...extraB }),
    ],
  });

  assert.throws(
    () => validateDagSpec(twoWriters()),
    (err) =>
      /concurrent write nodes/i.test(err.message) &&
      /worktree: true/i.test(err.message) &&
      /dependsOn/i.test(err.message)
  );

  assert.doesNotThrow(() =>
    validateDagSpec({
      nodes: [
        worker("A", { cwd }),
        worker("B", { cwd, dependsOn: ["A"] }),
      ],
    })
  );
  assert.doesNotThrow(() => validateDagSpec(twoWriters({}, { worktree: true })));
  assert.doesNotThrow(() =>
    validateDagSpec(twoWriters({}, {}, { autoWorktree: true }))
  );
  assert.doesNotThrow(() =>
    validateDagSpec(
      twoWriters({ permissionPolicy: "read_only" }, { permissionPolicy: "read_only" })
    )
  );
  assert.doesNotThrow(() =>
    validateDagSpec(twoWriters({}, { permissionPolicy: "read_only" }))
  );

  const validated = validateDagSpec(twoWriters({}, {}, { autoWorktree: true }));
  assert.deepEqual(validated.concurrentWriteNodeIds, ["A", "B"]);
});
test("interpolateNodeTemplate safely caps summaries and preserves unknowns", () => {
  const huge = "H".repeat(5000);
  const completed = {
    B: {
      status: "completed",
      summary: huge,
      worktreePath: "/tmp/worktree-b",
      branch: "orch/b",
      cwd: "/tmp/worktree-b",
      backend: "codex",
      outputFile: "/tmp/out.txt",
      verdict: "ACCEPTED",
      exitCode: 0,
    },
    F: { status: "failed", summary: "should-not-appear" },
  };

  const summary = interpolateNodeTemplate("{{nodes.B.summary}}", completed);
  assert.ok(summary.length <= 2000);
  assert.equal(summary.length, 2000);
  assert.ok(summary.endsWith("…"));

  const rendered = interpolateNodeTemplate(
    [
      "summary={{nodes.B.summary}}",
      "worktree={{nodes.B.worktreePath}}",
      "branch={{nodes.B.branch}}",
      "cwd={{nodes.B.cwd}}",
      "backend={{nodes.B.backend}}",
      "file={{nodes.B.outputFile}}",
      "verdict={{nodes.B.verdict}}",
      "exit={{nodes.B.exitCode}}",
      "unknown={{nodes.MISSING.summary}}",
      "failed={{nodes.F.summary}}",
      "field={{nodes.B.notAField}}",
    ].join("\n"),
    completed
  );

  assert.match(rendered, /worktree=\/tmp\/worktree-b/);
  assert.match(rendered, /branch=orch\/b/);
  assert.match(rendered, /cwd=\/tmp\/worktree-b/);
  assert.match(rendered, /backend=codex/);
  assert.match(rendered, /file=\/tmp\/out.txt/);
  assert.match(rendered, /verdict=ACCEPTED/);
  assert.match(rendered, /exit=0/);
  assert.match(rendered, /unknown=\{\{nodes\.MISSING\.summary\}\}/);
  assert.match(rendered, /failed=\{\{nodes\.F\.summary\}\}/);
  assert.match(rendered, /field=\{\{nodes\.B\.notAField\}\}/);

  const map = new Map([["N", { status: "completed", summary: "from-map" }]]);
  assert.equal(interpolateNodeTemplate("{{nodes.N.summary}}", map), "from-map");
});
test("cross-family review selection prefers a different model family", () => {
  const codex = selectCrossFamilyReviewBackend({ upstreamBackends: ["dsh"] });
  assert.equal(codex.backend, "codex");
  assert.equal(codex.model, null);
  assert.equal(codex.reasoningEffort, "medium");

  const configuredCodex = selectCrossFamilyReviewBackend({
    upstreamBackends: ["dsh"],
    codexReviewModel: "  gpt-6.3-astra  ",
  });
  assert.equal(configuredCodex.backend, "codex");
  assert.equal(configuredCodex.model, "gpt-6.3-astra");

  const familyAware = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: true, dsh: true, zcode: true, cc: true },
    poolFamilies: { cc: "openai", dsh: "deepseek", zcode: "glm", codex: "openai" },
    preferredFallback: "codex",
  });
  assert.notEqual(familyAware.backend, "codex");
  assert.notEqual(familyAware.backend, "cc");

  const familyAwarePreferred = selectCrossFamilyReviewBackend({
    upstreamBackends: ["dsh"],
    availableBackends: { codex: true, dsh: true, zcode: true, cc: true },
    poolFamilies: { cc: "claude", dsh: "deepseek", zcode: "glm", codex: "openai" },
  });
  assert.equal(familyAwarePreferred.backend, "codex");

  const unknownFamily = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: true, dsh: false, zcode: false, cc: false },
    poolFamilies: { cc: "unknown", dsh: "deepseek", zcode: "glm", codex: "openai" },
  });
  assert.equal(unknownFamily.backend, "codex");

  assert.equal(
    selectCrossFamilyReviewBackend({ upstreamBackends: ["zcode"] }).backend,
    "codex"
  );
  assert.notEqual(
    selectCrossFamilyReviewBackend({ upstreamBackends: ["codex"] }).backend,
    "codex"
  );

  assert.equal(
    selectCrossFamilyReviewBackend({
      upstreamBackends: ["dsh"],
      availableBackends: { codex: false, dsh: true, zcode: true },
    }).backend,
    "zcode"
  );
  assert.equal(
    selectCrossFamilyReviewBackend({
      upstreamBackends: ["zcode"],
      availableBackends: { codex: false, dsh: true, zcode: true },
    }).backend,
    "dsh"
  );

  const sameFamily = selectCrossFamilyReviewBackend({
    upstreamBackends: ["dsh"],
    availableBackends: { codex: false, dsh: true, zcode: false },
  });
  assert.equal(sameFamily.backend, "dsh");
  assert.equal(sameFamily.sameFamilyFallback, true);
  assert.equal(sameFamily.metadata.sameFamilyFallback, true);

  const none = selectCrossFamilyReviewBackend({
    upstreamBackends: ["dsh"],
    availableBackends: { codex: false, dsh: false, zcode: false },
  });
  assert.equal(none.backend, null);
  assert.equal(none.unavailable, true);

  assert.equal(
    selectCrossFamilyReviewBackend({ upstreamBackends: [] }).backend,
    "codex"
  );
});
test("runShellNode executes argv directly and command strings through a shell", async () => {
  const root = makeTempRoot();
  try {
    const direct = await runShellNode({
      argv: [
        process.execPath,
        "-e",
        "process.stdout.write(process.cwd() + '\\n'); process.stderr.write('stderr-line\\n');",
      ],
      cwd: root,
      maxTailLines: 5,
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.exitCode, 0);
    assert.equal(direct.outputTail, `${fs.realpathSync(root)}\nstderr-line`);
    assert.equal(direct.stdoutTail, fs.realpathSync(root));
    assert.equal(direct.stderrTail, "stderr-line");
    assert.equal(direct.truncated, false);
    assert.ok(direct.durationMs >= 0);

    const failed = await runShellNode({
      command: `"${process.execPath}" -e "process.exit(5)"`,
      cwd: root,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.exitCode, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("runShellNode spills oversized output and enforces timeouts", async () => {
  const root = makeTempRoot();
  try {
    const spillFile = path.join(root, "shell-output.txt");
    const result = await runShellNode({
      argv: [process.execPath, "-e", "process.stdout.write('Z'.repeat(30000))"],
      cwd: root,
      spillOutput: (text) => {
        fs.writeFileSync(spillFile, text, "utf8");
        return { outputFile: spillFile, truncated: true };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.truncated, true);
    assert.equal(result.outputFile, spillFile);
    assert.equal(fs.statSync(spillFile).size, 30000);
    assert.ok(result.outputTail.length <= 30 * 2000);

    const timedOut = await runShellNode({
      argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
      cwd: root,
      timeoutMs: 100,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.exitCode, 124);
    assert.ok(timedOut.durationMs < 3000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("diamond DAG runs B and C concurrently and interpolates completed results", async () => {
  await withTempRoot(async (root) => {
    const dagsDir = path.join(root, "dags");
    const worktreePath = path.join(root, "worktree-c");
    let active = 0;
    let maxActive = 0;
    let reviewPrompt = "";
    const worktreeCalls = [];
    const workerCalls = [];

    const executor = new DagExecutor({
      dagsDir,
      recommendPool: () => ({ recommendedPool: "dsh", mode: "exploit", reason: "test" }),
      createWorktree: async ({ repoCwd, name, symlinkDirs, copyEnv }) => {
        worktreeCalls.push({ repoCwd, name, symlinkDirs, copyEnv });
        await fs.promises.mkdir(worktreePath, { recursive: true });
        return { worktreePath, branch: "orch/worktree-c" };
      },
      executeWorker: async (node) => {
        workerCalls.push(node.id);
        if (node.id === "A") {
          return { summary: "plan-A", backend: node.backend };
        }
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 120));
        active -= 1;
        return {
          summary: `${node.id}-result`,
          backend: node.backend,
          diffStat: { filesChanged: 1, insertions: 2, deletions: 0 },
          scopeViolations: [],
        };
      },
      executeReview: async (node) => {
        reviewPrompt = node.prompt;
        return {
          summary: "review accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("review accepted"),
        };
      },
    });

    const result = await executor.run({
      nodes: [
        worker("A", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        worker("B", { backend: "codex", cwd: root, dependsOn: ["A"] }),
        worker("C", {
          backend: "dsh",
          cwd: root,
          worktree: true,
          dependsOn: ["A"],
        }),
        review("D", {
          backend: "auto",
          cwd: root,
          dependsOn: ["B", "C"],
          prompt: "Use {{nodes.B.summary}} from {{nodes.C.worktreePath}}",
        }),
      ],
    });

    assert.equal(result.status, "completed");
    assert.ok(maxActive >= 2, "B and C should overlap in time");
    assert.deepEqual(new Set(workerCalls), new Set(["A", "B", "C"]));
    assert.equal(worktreeCalls.length, 1);
    assert.equal(worktreeCalls[0].name, "C");

    assert.ok(fs.existsSync(worktreePath));

    assert.match(reviewPrompt, /B-result/);
    assert.match(reviewPrompt, new RegExp(worktreePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const nodeC = result.nodes.find((node) => node.id === "C");
    assert.equal(nodeC.status, "completed");
    assert.equal(nodeC.worktreePath, worktreePath);
    assert.equal(fs.realpathSync(nodeC.worktreePath), fs.realpathSync(worktreePath));
    assert.equal(nodeC.branch, "orch/worktree-c");

    assert.equal(result.createdWorktrees.length, 1);
    assert.equal(result.createdWorktrees[0].nodeId, "C");
    assert.equal(result.createdWorktrees[0].worktreePath, worktreePath);

    const checkpoint = executor.loadCheckpoint(result.dagId);
    assert.equal(checkpoint.status, "completed");
    assert.equal(checkpoint.createdWorktrees[0].nodeId, "C");
    assert.equal(checkpoint.nodes.A.status, "completed");
  });
});
test("shell node inherits an upstream worktree and spills oversized output", async () => {
  await withTempRoot(async (root) => {
    const worktreePath = path.join(root, "wt-upstream");
    fs.mkdirSync(worktreePath, { recursive: true });
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => ({ summary: "worker done" }),
      createWorktree: async () => ({ worktreePath, branch: "orch/upstream" }),
    });

    const result = await executor.run({
      nodes: [
        worker("A", { worktree: true, cwd: root }),
        shell("S", {
          dependsOn: ["A"],
          argv: [
            process.execPath,
            "-e",
            "console.log(process.cwd()); console.log('X'.repeat(60000));",
          ],
        }),
      ],
    });

    assert.equal(result.status, "completed");
    const shellNode = result.nodes.find((node) => node.id === "S");
    assert.equal(shellNode.exitCode, 0);
    assert.equal(shellNode.cwd, worktreePath);
    assert.equal(shellNode.status, "completed");
    assert.ok(shellNode.outputFile);
    assert.equal(fs.existsSync(shellNode.outputFile), true);
    const spilled = fs.readFileSync(shellNode.outputFile, "utf8");
    assert.ok(spilled.startsWith(fs.realpathSync(worktreePath)));
    assert.ok(spilled.length >= 60000);
    assert.ok(shellNode.outputTail.includes("X".repeat(100)));
  });
});
test("non-zero shell exit fails the node and freezes downstream nodes", async () => {
  await withTempRoot(async (root) => {
    const executor = new DagExecutor({ dagsDir: path.join(root, "dags") });
    const result = await executor.run({
      nodes: [
        shell("FAIL", {
          argv: [process.execPath, "-e", "process.exit(3)"],
          cwd: root,
        }),
        shell("DOWNSTREAM", {
          argv: [process.execPath, "-e", "console.log('must not run')"],
          cwd: root,
          dependsOn: ["FAIL"],
        }),
      ],
    });

    assert.equal(result.status, "failed");
    const failed = result.nodes.find((node) => node.id === "FAIL");
    const downstream = result.nodes.find((node) => node.id === "DOWNSTREAM");
    assert.equal(failed.status, "failed");
    assert.equal(failed.exitCode, 3);
    assert.equal(failed.attempts, 1);
    assert.equal(downstream.status, "blocked");
    assert.match(downstream.errorInfo.message, /FAIL/);
  });
});
test("auto review selects Codex Sol after DSH/ZCode workers", async () => {
  await withTempRoot(async (root) => {
    let reviewBackend;
    let reviewModel;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      recommendPool: () => ({ recommendedPool: "dsh", mode: "exploit" }),
      executeWorker: async (node) => ({ summary: `${node.id} done`, backend: node.backend }),
      executeReview: async (node) => {
        reviewBackend = node.backend;
        reviewModel = node.model;
        return {
          summary: "accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });

    const result = await executor.run({
      nodes: [
        worker("W", { backend: "auto", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    });

    assert.equal(result.status, "completed");
    assert.equal(reviewBackend, "codex");
    assert.ok(reviewModel == null, "unconfigured Codex review model is left to CLI default");
    assert.equal(result.nodes.find((node) => node.id === "R").backend, "codex");
  });
});
test("auto review after Codex workers avoids the Codex family", async () => {
  await withTempRoot(async (root) => {
    let reviewBackend;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node) => ({ summary: `${node.id} done`, backend: node.backend }),
      executeReview: async (node) => {
        reviewBackend = node.backend;
        return {
          summary: "accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });

    const result = await executor.run({
      nodes: [
        worker("W", { backend: "codex", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    });

    assert.equal(result.status, "completed");
    assert.ok(["dsh", "zcode"].includes(reviewBackend));
    assert.notEqual(reviewBackend, "codex");
  });
});
test("REJECTED review fails, freezes dependents, and surfaces compact findings", async () => {
  await withTempRoot(async (root) => {
    const hugeEvidence = "E".repeat(5000);
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      recommendPool: () => ({ recommendedPool: "dsh", mode: "exploit" }),
      executeWorker: async (node) => ({ summary: `${node.id} done`, backend: node.backend }),
      executeReview: async (node) => ({
        summary: "review rejected",
        backend: node.backend,
        parsedVerdict: rejectedVerdict([
          {
            severity: "high",
            file: "src/bug.js",
            line_start: 1,
            line_end: 2,
            evidence: hugeEvidence,
            fix: "Fix the bug",
            confidence: "high",
            trigger_path: "POST /x -> bug()",
          },
        ]),
        verdictEvidenceWarnings: ["src/bug.js citation is grounded"],
        verdictConsistencyWarning: "downgraded for test",
      }),
    });

    const result = await executor.run({
      nodes: [
        worker("W", { backend: "auto", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
        shell("D", { cwd: root, dependsOn: ["R"] }),
      ],
    });

    assert.equal(result.status, "failed");
    const reviewNode = result.nodes.find((node) => node.id === "R");
    const downstream = result.nodes.find((node) => node.id === "D");
    assert.equal(reviewNode.status, "failed");
    assert.equal(reviewNode.verdict, "REJECTED");
    assert.equal(reviewNode.verdictEvidenceWarnings.length, 1);
    assert.equal(reviewNode.verdictConsistencyWarning, "downgraded for test");
    assert.equal(reviewNode.findings.length, 1);
    assert.equal(reviewNode.findings[0].severity, "high");
    assert.ok(reviewNode.findings[0].evidence.length <= 600);
    assert.equal(reviewNode.errorInfo.errorKind, "review_rejected");
    assert.equal(downstream.status, "blocked");
    assert.equal(result.summaryCounts.failed, 1);
    assert.equal(result.summaryCounts.blocked, 1);
  });
});
test("quota/rate-limit errors pause without retries or silent switching", async () => {
  for (const kind of ["quota_exhausted", "rate_limited"]) {
    await withTempRoot(async (root) => {
      const calls = new Map();
      let independentFinished = false;
      const executor = new DagExecutor({
        dagsDir: path.join(root, "dags"),
        recommendPool: () => ({ recommendedPool: "dsh", mode: "exploit" }),
        executeWorker: async (node) => {
          calls.set(node.id, (calls.get(node.id) || 0) + 1);
          if (node.id === "PAUSED") {
            throw quotaError(kind, `${kind} from test`);
          }
          await new Promise((resolve) => setTimeout(resolve, 80));
          independentFinished = true;
          return { summary: "independent done", backend: node.backend };
        },
      });

      const result = await executor.run({
        nodes: [
          worker("PAUSED", {
            backend: "auto",
            permissionPolicy: "read_only",
            cwd: root,
            retries: 1,
          }),
          worker("INDEPENDENT", {
            backend: "zcode",
            permissionPolicy: "read_only",
            cwd: root,
          }),
          worker("BLOCKED", {
            backend: "dsh",
            permissionPolicy: "read_only",
            cwd: root,
            dependsOn: ["PAUSED"],
          }),
        ],
      });

      assert.equal(result.status, "paused_quota");
      assert.equal(result.reportBeforeFallback, true);
      assert.ok(result.pausedQuotaNodeIds.includes("PAUSED"));
      assert.equal(independentFinished, true);

      const paused = result.nodes.find((node) => node.id === "PAUSED");
      const blocked = result.nodes.find((node) => node.id === "BLOCKED");
      assert.equal(paused.status, "paused_quota");
      assert.equal(paused.attempts, 1);
      assert.equal(calls.get("PAUSED"), 1, "quota errors must never be retried");
      assert.equal(paused.backend, "dsh", "must not silently switch backend");
      assert.equal(paused.reportBeforeFallback, true);
      assert.equal(paused.errorInfo.errorKind, kind);
      assert.equal(paused.errorInfo.reportBeforeFallback, true);
      assert.equal(blocked.status, "blocked");

      const checkpoint = executor.loadCheckpoint(result.dagId);
      assert.equal(checkpoint.status, "paused_quota");
      assert.equal(checkpoint.nodes.PAUSED.status, "paused_quota");
    });
  }
});
test("cooldownBlocked errors are treated as quota safety pauses with zero retries", async () => {
  await withTempRoot(async (root) => {
    let calls = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => {
        calls += 1;
        const err = new Error("Model is in active cooldown");
        err.cooldownBlocked = true;
        err.errorInfo = {
          errorKind: "quota_exhausted",
          backend: "dsh",
          retryable: false,
          reportBeforeFallback: true,
          cooldownBlocked: true,
          message: "Model is in active cooldown",
        };
        throw err;
      },
    });

    const result = await executor.run({
      nodes: [
        worker("A", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
          retries: 1,
        }),
      ],
    });

    assert.equal(result.status, "paused_quota");
    assert.equal(calls, 1);
    assert.equal(result.nodes[0].attempts, 1);
    assert.equal(result.nodes[0].reportBeforeFallback, true);
    assert.equal(result.nodes[0].errorInfo.cooldownBlocked, true);
  });
});
test("failFast stops new dispatch and aborts in-flight independent branches", async () => {
  await withTempRoot(async (root) => {
    let independentFinished = false;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node) => {
        if (node.id === "A") throw new Error("boom");
        await new Promise((resolve) => setTimeout(resolve, 500));
        independentFinished = true;
        return { summary: "should not finish" };
      },
    });

    const startedAt = Date.now();
    const result = await executor.run(
      {
        failFast: true,
        nodes: [
          worker("A", {
            backend: "dsh",
            permissionPolicy: "read_only",
            cwd: root,
          }),
          worker("B", {
            backend: "dsh",
            permissionPolicy: "read_only",
            cwd: root,
          }),
          worker("C", {
            backend: "dsh",
            permissionPolicy: "read_only",
            cwd: root,
            dependsOn: ["A"],
          }),
        ],
      }
    );

    assert.equal(result.status, "failed");
    assert.equal(
      independentFinished,
      true,
      "failFast must wait for bounded in-flight sibling cleanup before finalizing"
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 450, `returned before sibling cleanup settled (${elapsed}ms)`);
    assert.ok(elapsed < 3000, `cleanup grace exceeded (${elapsed}ms)`);
    assert.equal(result.nodes.find((node) => node.id === "A").status, "failed");
    assert.equal(result.nodes.find((node) => node.id === "B").status, "cancelled");
    assert.equal(result.nodes.find((node) => node.id === "C").status, "blocked");
  });
});
test("patchNodes switches a paused backend without re-running completed nodes", async () => {
  await withTempRoot(async (root) => {
    const calls = new Map();
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      recommendPool: () => ({ recommendedPool: "dsh", mode: "exploit" }),
      executeWorker: async (node) => {
        calls.set(node.id, (calls.get(node.id) || 0) + 1);
        if (node.id === "B" && node.backend !== "zcode") {
          throw quotaError("quota_exhausted", "DSH quota exhausted");
        }
        return { summary: `${node.id} done`, backend: node.backend };
      },
    });

    const first = await executor.run({
      nodes: [
        worker("A", { permissionPolicy: "read_only", cwd: root }),
        worker("B", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["A"],
        }),
        worker("C", {
          backend: "zcode",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["B"],
        }),
      ],
    });

    assert.equal(first.status, "paused_quota");
    assert.equal(calls.get("A"), 1);
    assert.equal(calls.get("B"), 1);
    assert.equal(first.nodes.find((node) => node.id === "C").status, "blocked");

    const resumed = await executor.resume(first.dagId, {
      patchNodes: [{ id: "B", backend: "zcode" }],
    });

    assert.equal(resumed.status, "completed");
    assert.equal(calls.get("A"), 1, "completed A must never be re-executed");
    assert.equal(calls.get("B"), 2);
    assert.equal(resumed.nodes.find((node) => node.id === "A").status, "completed");
    assert.equal(resumed.nodes.find((node) => node.id === "A").attempts, 1);
    assert.equal(resumed.nodes.find((node) => node.id === "B").status, "completed");
    assert.equal(resumed.nodes.find((node) => node.id === "B").backend, "zcode");

    const checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(checkpoint.status, "completed");
    assert.equal(checkpoint.nodes.B.backend, "zcode");
  });
});
test("addNodes + rewireDependencies inserts a fix node after a rejected review", async () => {
  await withTempRoot(async (root) => {
    const workerCalls = [];
    let reviewCalls = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node) => {
        workerCalls.push(node.id);
        return { summary: `${node.id} done` };
      },
      executeReview: async () => {
        reviewCalls += 1;
        return {
          summary: "rejected",
          backend: "codex",
          parsedVerdict: rejectedVerdict([]),
        };
      },
    });

    const first = await executor.run({
      nodes: [
        worker("A", { permissionPolicy: "read_only", cwd: root }),
        review("R", { permissionPolicy: "read_only", cwd: root, dependsOn: ["A"] }),
        worker("C", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["R"],
        }),
      ],
    });
    assert.equal(first.status, "failed");
    assert.equal(first.nodes.find((node) => node.id === "C").status, "blocked");

    const resumed = await executor.resume(first.dagId, {
      addNodes: [
        worker("FIX", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["A"],
        }),
      ],
      rewireDependencies: [{ nodeId: "C", dependsOn: ["FIX"] }],
      skipNodes: ["R"],
    });

    assert.equal(resumed.status, "completed");
    assert.equal(reviewCalls, 1, "the skipped rejected review must not re-run");
    assert.ok(workerCalls.includes("FIX"));
    assert.equal(resumed.nodes.find((node) => node.id === "R").status, "skipped");
    assert.equal(resumed.nodes.find((node) => node.id === "FIX").status, "completed");
    const c = resumed.nodes.find((node) => node.id === "C");
    assert.equal(c.status, "completed");
    assert.deepEqual(c.dependsOn, ["FIX"]);
    assert.equal(resumed.summaryCounts.skipped, 1);
  });
});
test("skipNodes bypasses a false-positive review and unlocks downstream nodes", async () => {
  await withTempRoot(async (root) => {
    let reviewCalls = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node) => ({ summary: `${node.id} done` }),
      executeReview: async () => {
        reviewCalls += 1;
        return {
          summary: "false positive",
          backend: "codex",
          parsedVerdict: rejectedVerdict([]),
        };
      },
    });

    const first = await executor.run({
      nodes: [
        worker("A", { permissionPolicy: "read_only", cwd: root }),
        review("R", { permissionPolicy: "read_only", cwd: root, dependsOn: ["A"] }),
        worker("C", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["R"],
        }),
      ],
    });

    assert.equal(first.status, "failed");
    const resumed = await executor.resume(first.dagId, { skipNodes: ["R"] });

    assert.equal(resumed.status, "completed");
    assert.equal(reviewCalls, 1);
    assert.equal(resumed.nodes.find((node) => node.id === "R").status, "skipped");
    assert.equal(resumed.nodes.find((node) => node.id === "C").status, "completed");
    assert.equal(resumed.summaryCounts.completed, 2);
    assert.equal(resumed.summaryCounts.skipped, 1);
  });
});
test("edge-reduced payload spills huge worker/shell outputs and stays compact", async () => {
  await withTempRoot(async (root) => {
    const hugeWorkerOutput = `worker-${"W".repeat(120_000)}`;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node) => ({
        summary: hugeWorkerOutput,
        finalResponse: hugeWorkerOutput,
        backend: node.backend,
      }),
    });

    const result = await executor.run({
      nodes: [
        worker("W", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
        }),
        shell("S", {
          argv: [process.execPath, "-e", "console.log('S'.repeat(80000))"],
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    });

    assert.equal(result.status, "completed");
    const workerNode = result.nodes.find((node) => node.id === "W");
    const shellNode = result.nodes.find((node) => node.id === "S");

    assert.ok(workerNode.summary.length <= 2000);
    assert.ok(shellNode.summary.length <= 2000);
    assert.ok(workerNode.outputFile);
    assert.ok(shellNode.outputFile);
    assert.equal(fs.existsSync(workerNode.outputFile), true);
    assert.equal(fs.existsSync(shellNode.outputFile), true);
    assert.ok(fs.statSync(workerNode.outputFile).size > 100_000);
    assert.ok(fs.statSync(shellNode.outputFile).size > 70_000);
    assert.equal(workerNode.finalResponse, undefined);
    assert.equal(shellNode.truncated, true);

    const serialized = JSON.stringify(result);
    assert.ok(serialized.length < 60_000, `DAG payload should stay compact (${serialized.length} chars)`);
  });
});
test("signal cancellation aborts active nodes and persists cancelled state", async () => {
  await withTempRoot(async (root) => {
    const executor = new DagExecutor({ dagsDir: path.join(root, "dags") });
    const controller = new AbortController();
    const startedAt = Date.now();
    const timer = setTimeout(() => controller.abort(), 120);

    try {
      const result = await executor.run(
        {
          nodes: [
            shell("A", {
              argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
              cwd: root,
            }),
            shell("B", {
              argv: [process.execPath, "-e", "console.log('later')"],
              cwd: root,
              dependsOn: ["A"],
            }),
          ],
        },
        { signal: controller.signal }
      );

      assert.equal(result.status, "cancelled");
      assert.ok(Date.now() - startedAt < 3000);
      assert.equal(result.summaryCounts.cancelled, 2);
      assert.ok(result.nodes.every((node) => node.status === "cancelled"));

      const checkpoint = executor.loadCheckpoint(result.dagId);
      assert.equal(checkpoint.status, "cancelled");
      assert.equal(checkpoint.nodes.A.status, "cancelled");
      assert.equal(checkpoint.nodes.B.status, "cancelled");
    } finally {
      clearTimeout(timer);
    }
  });
});
test("rejects shell command and argv[0] interpolation but interpolates argv[1..]", async () => {
  assert.throws(
    () =>
      validateDagSpec({
        nodes: [shell("S", { command: "echo {{nodes.A.summary}}", argv: undefined })],
      }),
    (err) => /command/i.test(err.message) && /interpolat/i.test(err.message)
  );
  assert.throws(
    () =>
      validateDagSpec({
        nodes: [shell("S", { argv: ["{{nodes.A.summary}}", "arg"] })],
      }),
    (err) => /argv\[0\]/i.test(err.message) && /interpolat/i.test(err.message)
  );

  await withTempRoot(async (root) => {
    let shellCwd = null;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => ({ summary: "DATA_FROM_A" }),
      executeShell: async (args) => {
        shellCwd = args.cwd;
        return { summary: "ok", exitCode: 0 };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("A", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        shell("S", {
          cwd: root,
          dependsOn: ["A"],
          argv: [process.execPath, "-e", "console.log('ARG={{nodes.A.summary}}')"],
        }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.equal(shellCwd, root);
  });
});
test("exclusive DAG lease rejects concurrent resume and leaves no fixed tmp files", async () => {
  await withTempRoot(async (root) => {
    const dagsDir = path.join(root, "dags");
    let releaseGate;
    let resumeStartedResolve;
    const resumeStarted = new Promise((resolve) => {
      resumeStartedResolve = resolve;
    });
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    let calls = 0;
    const executor = new DagExecutor({
      dagsDir,
      executeWorker: async (node) => {
        calls += 1;
        if (node.prompt.includes("QUOTA_NOW")) {
          throw quotaError("quota_exhausted", "quota for lease test");
        }
        resumeStartedResolve();
        await gate;
        return { summary: "resumed", backend: node.backend };
      },
    });

    const first = await executor.run({
      nodes: [
        worker("A", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
          prompt: "QUOTA_NOW",
        }),
      ],
    });
    assert.equal(first.status, "paused_quota");

    const running = executor.resume(first.dagId, {
      patchNodes: [{ id: "A", prompt: "SLOW_RESUME" }],
    });
    await resumeStarted;
    await assert.rejects(
      executor.resume(first.dagId, { patchNodes: [{ id: "A", prompt: "SHOULD_NOT_RUN" }] }),
      /DAG .* is already running/
    );
    assert.equal(executor.activeOwner.size, 1);
    releaseGate();
    const resumed = await running;
    assert.equal(resumed.status, "completed");
    assert.equal(calls, 2);
    assert.equal(executor.activeOwner.size, 0);

    const leftovers = fs.readdirSync(dagsDir).filter((name) => name.includes(".tmp"));
    assert.deepEqual(leftovers, []);
  });
});
test("quota-paused auto node stays pinned to resolved backend/model on skipNodes resume", async () => {
  await withTempRoot(async (root) => {
    let recommendCalls = 0;
    const seen = [];
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      recommendPool: () => {
        recommendCalls += 1;
        return { recommendedPool: "dsh", model: "pinned-model", mode: "exploit" };
      },
      executeWorker: async (node) => {
        seen.push({ id: node.id, backend: node.backend, model: node.model });
        if (node.id === "A" && seen.filter((entry) => entry.id === "A").length === 1) {
          throw quotaError("quota_exhausted", "pin me");
        }
        return { summary: `${node.id} done`, backend: node.backend, model: node.model };
      },
    });

    const first = await executor.run({
      nodes: [
        worker("A", { backend: "auto", permissionPolicy: "read_only", cwd: root }),
        worker("SKIP", { backend: "codex", permissionPolicy: "read_only", cwd: root }),
      ],
    });
    assert.equal(first.status, "paused_quota");
    assert.equal(first.nodes.find((node) => node.id === "A").backend, "dsh");
    assert.equal(recommendCalls, 1);

    const resumed = await executor.resume(first.dagId, {
      skipNodes: ["SKIP"],
      retryFailed: true,
    });
    assert.equal(resumed.status, "completed");
    assert.equal(recommendCalls, 1, "pinned resume must not re-run auto routing");
    const secondA = seen.filter((entry) => entry.id === "A")[1];
    assert.deepEqual(secondA, { id: "A", backend: "dsh", model: "pinned-model" });
    assert.equal(resumed.nodes.find((node) => node.id === "A").backend, "dsh");
    assert.equal(resumed.nodes.find((node) => node.id === "A").model, "pinned-model");
  });
});
test("review nodes require a parsed ACCEPTED verdict and surface parse warnings", async () => {
  await withTempRoot(async (root) => {
    const runReview = async (reviewResult) => {
      const executor = new DagExecutor({
        dagsDir: path.join(root, `dags-${Math.random().toString(16).slice(2)}`),
        executeWorker: async () => ({ summary: "worker", backend: "dsh" }),
        executeReview: async () => reviewResult,
      });
      return executor.run({
        nodes: [
          worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
          review("R", {
            backend: "codex",
            permissionPolicy: "read_only",
            cwd: root,
            dependsOn: ["W"],
          }),
          shell("D", { cwd: root, dependsOn: ["R"] }),
        ],
      });
    };

    const missing = await runReview({ summary: "looks fine to me", backend: "codex" });
    assert.equal(missing.status, "failed");
    const missingReview = missing.nodes.find((node) => node.id === "R");
    assert.equal(missingReview.status, "failed");
    assert.equal(missingReview.verdict, undefined);
    assert.equal(missingReview.errorInfo.errorKind, "review_verdict_invalid");
    assert.ok(missingReview.errorTail);
    assert.equal(missing.nodes.find((node) => node.id === "D").status, "blocked");

    const warned = await runReview({
      summary: "parser was unhappy",
      backend: "codex",
      parsedVerdict: acceptedVerdict("parser was unhappy"),
      verdictParseWarning: "verdict JSON was not parseable",
    });
    assert.equal(warned.status, "failed");
    const warnedReview = warned.nodes.find((node) => node.id === "R");
    assert.equal(warnedReview.status, "failed");
    assert.equal(warnedReview.verdictParseWarning, "verdict JSON was not parseable");
    assert.match(warnedReview.errorTail, /not parseable/);
    assert.equal(warned.nodes.find((node) => node.id === "D").status, "blocked");
  });
});
test("review nodes reject a structurally malformed parsed verdict even when ACCEPTED", async () => {
  await withTempRoot(async (root) => {
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => ({ summary: "worker", backend: "dsh" }),
      executeReview: async () => ({
        summary: "looks accepted",
        backend: "codex",
        parsedVerdict: {
          verdict: "ACCEPTED",
          summary: "all good",
          commands_run: [{}],
          findings: [null],
          unverified: [123],
        },
      }),
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "codex",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
        shell("D", { cwd: root, dependsOn: ["R"] }),
      ],
    });

    assert.equal(result.status, "failed");
    const reviewNode = result.nodes.find((node) => node.id === "R");
    assert.equal(reviewNode.status, "failed");
    assert.equal(reviewNode.errorInfo.errorKind, "review_verdict_invalid");
    assert.match(reviewNode.errorTail, /Malformed parsed verdict/);
    assert.equal(result.nodes.find((node) => node.id === "D").status, "blocked");
  });
});
test("any worker scope violations fail the node and block dependents", async () => {
  await withTempRoot(async (root) => {
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => ({
        summary: "edited outside scope",
        backend: "dsh",
        scopeAudit: {
          violations: [{ path: "src/outside.js", reason: "outside allowedPaths" }],
        },
      }),
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "allow_all", cwd: root }),
        shell("D", { cwd: root, dependsOn: ["W"] }),
      ],
    });

    assert.equal(result.status, "failed");
    const failed = result.nodes.find((node) => node.id === "W");
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorInfo.errorKind, "scope_violation");
    assert.equal(failed.scopeViolations.length, 1);
    assert.match(failed.errorTail, /outside its allowed scope/);
    assert.equal(result.nodes.find((node) => node.id === "D").status, "blocked");
  });
});
test("worker -> shell -> review propagates one effective workspace and rejects multi-worktree fan-in", async () => {
  await withTempRoot(async (root) => {
    const worktreePath = path.join(root, "shared-worktree");
    fs.mkdirSync(worktreePath, { recursive: true });
    const captured = {};
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      createWorktree: async () => {
        return { worktreePath, branch: "orch/shared" };
      },
      executeWorker: async () => ({ summary: "worker", backend: "dsh" }),
      executeShell: async (args) => {
        captured.shellCwd = args.cwd;
        return { summary: "shell ok", exitCode: 0 };
      },
      executeReview: async (node) => {
        captured.reviewCwd = node.cwd;
        return {
          summary: "accepted",
          backend: "codex",
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("A", { backend: "dsh", worktree: true, cwd: root }),
        shell("S", { dependsOn: ["A"], argv: [process.execPath, "-e", "process.exit(0)"] }),
        review("R", { backend: "codex", dependsOn: ["S"] }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.equal(captured.shellCwd, worktreePath);
    assert.equal(captured.reviewCwd, worktreePath);
    for (const id of ["A", "S", "R"]) {
      const node = result.nodes.find((entry) => entry.id === id);
      assert.equal(node.effectiveWorkspace, worktreePath);
    }

    // A same-origin fan-in (worker + its own verification shell) is valid and
    // must also inherit the shared worktree at runtime.
    captured.reviewCwd = null;
    const sharedFanIn = await executor.run({
      nodes: [
        worker("A", { backend: "dsh", worktree: true, cwd: root }),
        shell("S", { dependsOn: ["A"], argv: [process.execPath, "-e", "process.exit(0)"] }),
        review("R", { backend: "codex", dependsOn: ["A", "S"] }),
      ],
    });
    assert.equal(sharedFanIn.status, "completed");
    assert.equal(captured.reviewCwd, worktreePath);
    assert.equal(sharedFanIn.nodes.find((node) => node.id === "R").effectiveWorkspace, worktreePath);

    assert.throws(
      () =>
        validateDagSpec({
          nodes: [
            worker("A", { backend: "dsh", worktree: true, cwd: path.join(root, "a") }),
            worker("B", { backend: "zcode", worktree: true, cwd: path.join(root, "b") }),
            shell("FANIN", { dependsOn: ["A", "B"] }),
          ],
        }),
      (err) =>
        /fans in dependencies from distinct workspaces/i.test(err.message) &&
        /explicit .*cwd/i.test(err.message)
    );
  });
});
test("canonical path aliases, parent/child overlap, writable shells, and worktree:false conflict parity", async () => {
  const root = makeTempRoot();
  try {
    const real = path.join(root, "real");
    const nested = path.join(real, "nested");
    const alias = path.join(root, "alias");
    fs.mkdirSync(nested, { recursive: true });
    fs.symlinkSync(real, alias, "dir");

    assert.throws(
      () =>
        validateDagSpec({
          nodes: [
            worker("A", { backend: "dsh", cwd: real }),
            worker("B", { backend: "zcode", cwd: alias }),
          ],
        }),
      /overlapping workspace/i
    );
    assert.throws(
      () =>
        validateDagSpec({
          nodes: [
            worker("A", { backend: "dsh", cwd: real }),
            worker("B", { backend: "zcode", cwd: nested }),
          ],
        }),
      /overlapping workspace/i
    );
    assert.throws(
      () =>
        validateDagSpec({
          autoWorktree: true,
          nodes: [
            worker("A", { backend: "dsh", cwd: real, worktree: false }),
            worker("B", { backend: "zcode", cwd: real, worktree: false }),
          ],
        }),
      /overlapping workspace|share/i
    );
    assert.throws(
      () =>
        validateDagSpec({
          nodes: [
            shell("A", { cwd: real, argv: [process.execPath, "-e", "1"] }),
            shell("B", { cwd: real, argv: [process.execPath, "-e", "1"] }),
          ],
        }),
      /overlapping workspace|share/i
    );
    assert.doesNotThrow(() =>
      validateDagSpec({
        nodes: [
          shell("A", { cwd: real, readOnly: true, argv: [process.execPath, "-e", "1"] }),
          shell("B", { cwd: real, readOnly: true, argv: [process.execPath, "-e", "1"] }),
        ],
      })
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  await withTempRoot(async (root) => {
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    const worktreeB = path.join(root, "wt-b");
    fs.mkdirSync(worktreeB, { recursive: true });
    const createCalls = [];
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      createWorktree: async ({ repoCwd, name }) => {
        createCalls.push({ repoCwd, name });
        return { worktreePath: worktreeB, branch: "orch/b" };
      },
      executeWorker: async (node) => ({ summary: node.id, backend: node.backend }),
    });
    const result = await executor.run({
      autoWorktree: true,
      nodes: [
        worker("A", { backend: "dsh", cwd: repoA, worktree: false }),
        worker("B", { backend: "zcode", cwd: repoB }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].name, "B");
    assert.equal(result.nodes.find((node) => node.id === "A").worktreePath, undefined);
    assert.equal(result.nodes.find((node) => node.id === "B").worktreePath, worktreeB);
  });
});
test("skipping a bridge still waits for its non-skipped ancestor before running downstream", async () => {
  await withTempRoot(async (root) => {
    const events = [];
    let aCalls = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node) => {
        if (node.id === "A") {
          aCalls += 1;
          events.push(["A-start", Date.now()]);
          if (aCalls > 1) await delay(150);
          events.push(["A-end", Date.now()]);
          return { summary: "A", backend: node.backend };
        }
        throw new Error("bridge failed");
      },
      executeShell: async () => {
        events.push(["B-start", Date.now()]);
        return { summary: "B", exitCode: 0 };
      },
    });
    const first = await executor.run({
      nodes: [
        worker("A", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        worker("BRIDGE", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["A"],
        }),
        shell("B", { cwd: root, dependsOn: ["BRIDGE"] }),
      ],
    });
    assert.equal(first.status, "failed");
    assert.equal(first.nodes.find((node) => node.id === "B").status, "blocked");

    const checkpoint = executor.loadCheckpoint(first.dagId);
    checkpoint.status = "failed";
    checkpoint.nodes.A.status = "pending";
    checkpoint.nodes.A.startedAt = undefined;
    checkpoint.nodes.A.finishedAt = undefined;
    checkpoint.nodes.B.status = "pending";
    checkpoint.nodes.B.startedAt = undefined;
    checkpoint.nodes.B.finishedAt = undefined;
    executor._persist(checkpoint);

    const resumed = await executor.resume(first.dagId, {
      skipNodes: ["BRIDGE"],
      retryFailed: false,
    });
    assert.equal(resumed.status, "completed");
    const aEnd = events.find(([name]) => name === "A-end")[1];
    const bStart = events.find(([name]) => name === "B-start")[1];
    assert.ok(bStart >= aEnd, `B started at ${bStart}, before A ended at ${aEnd}`);
    assert.equal(resumed.nodes.find((node) => node.id === "BRIDGE").status, "skipped");
  });
});
test("abort waits for in-flight cleanup with a bounded grace and releases the lease", async () => {
  await withTempRoot(async (root) => {
    let finished = false;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      cleanupGraceMs: 2000,
      executeWorker: async () => {
        await delay(160);
        finished = true;
        return { summary: "late", backend: "dsh" };
      },
    });
    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 20);
    const result = await executor.run(
      {
        nodes: [worker("A", { backend: "dsh", permissionPolicy: "read_only", cwd: root })],
      },
      { signal: controller.signal }
    );
    const elapsed = Date.now() - startedAt;
    assert.equal(result.status, "cancelled");
    assert.equal(finished, true, "abort must wait for in-flight cleanup to settle");
    assert.ok(elapsed >= 120, `returned too early (${elapsed}ms)`);
    assert.ok(elapsed < 2000, `cleanup grace exceeded (${elapsed}ms)`);
    assert.equal(executor.activeOwner.size, 0);
  });

  await withTempRoot(async (root) => {
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      cleanupGraceMs: 100,
      executeWorker: async () => new Promise(() => {}),
    });
    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 10);
    const result = await executor.run(
      {
        nodes: [worker("A", { backend: "dsh", permissionPolicy: "read_only", cwd: root })],
      },
      { signal: controller.signal }
    );
    assert.equal(result.status, "cancelled");
    assert.ok(Date.now() - startedAt < 1200, "cleanup grace must be bounded");
    assert.equal(executor.activeOwner.size, 0);
  });

  await withTempRoot(async (root) => {
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      cleanupGraceMs: 100,
      createWorktree: async () => new Promise(() => {}),
      executeWorker: async () => ({ summary: "never reached", backend: "dsh" }),
    });
    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 10);
    const result = await executor.run(
      {
        nodes: [worker("W", { backend: "dsh", worktree: true, cwd: root })],
      },
      { signal: controller.signal }
    );
    assert.equal(result.status, "cancelled");
    assert.ok(
      Date.now() - startedAt < 1200,
      "a hanging worktree preparation must not bypass the cleanup grace"
    );
    assert.equal(executor.activeOwner.size, 0);
    assert.equal(executor.loadCheckpoint(result.dagId).status, "cancelled");
  });

  await withTempRoot(async (root) => {
    const lateWorktree = path.join(root, "late-worktree");
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      cleanupGraceMs: 100,
      createWorktree: async () => {
        await delay(300);
        fs.mkdirSync(lateWorktree, { recursive: true });
        return { worktreePath: lateWorktree, branch: "orch/late" };
      },
      executeWorker: async () => ({ summary: "never reached", backend: "dsh" }),
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    const result = await executor.run(
      {
        nodes: [worker("W", { backend: "dsh", worktree: true, cwd: root })],
      },
      { signal: controller.signal }
    );
    assert.equal(result.status, "cancelled");
    await delay(350);
    const checkpoint = executor.loadCheckpoint(result.dagId);
    assert.equal(checkpoint.status, "cancelled");
    assert.equal(checkpoint.createdWorktrees.length, 0);
  });
});
test("shell abort kills the whole detached process group, including descendants", async () => {
  if (process.platform === "win32") return;
  await withTempRoot(async (root) => {
    const pidFile = path.join(root, "grandchild.pid");
    const script = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const child = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
        { stdio: "ignore" }
      );
      setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      }, 150);
      setInterval(() => {}, 1000);
    `;
    const controller = new AbortController();
    const running = runShellNode({
      argv: [process.execPath, "-e", script],
      cwd: root,
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    assert.equal(
      await waitFor(() => fs.existsSync(pidFile)),
      true,
      "grandchild did not start"
    );
    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8"));
    controller.abort();
    const result = await running;
    assert.equal(result.aborted, true);
    const dead = await waitFor(() => {
      try {
        process.kill(grandchildPid, 0);
        return false;
      } catch (err) {
        return err.code === "ESRCH";
      }
    }, { timeoutMs: 2500 });
    assert.equal(dead, true, `grandchild ${grandchildPid} survived process-group SIGKILL`);
  });
});
test("patching cwd creates a fresh worktree and worktree:false clears stale node workspace", async () => {
  await withTempRoot(async (root) => {
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    const worktrees = [path.join(root, "wt-1"), path.join(root, "wt-2")];
    worktrees.forEach((dir) => fs.mkdirSync(dir, { recursive: true }));
    let creates = 0;
    const createdRepos = [];
    let calls = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      createWorktree: async ({ repoCwd }) => {
        createdRepos.push(repoCwd);
        const worktreePath = worktrees[creates];
        creates += 1;
        fs.mkdirSync(worktreePath, { recursive: true });
        return { worktreePath, branch: `orch/wt-${creates}` };
      },
      executeWorker: async (node) => {
        calls += 1;
        if (calls === 1) throw new Error("first attempt fails");
        return { summary: "fresh", backend: node.backend };
      },
    });
    const first = await executor.run({
      nodes: [worker("W", { backend: "dsh", worktree: true, cwd: repoA })],
    });
    assert.equal(first.status, "failed");
    const stale = first.nodes.find((node) => node.id === "W");
    assert.equal(stale.worktreePath, worktrees[0]);
    assert.equal(stale.branch, "orch/wt-1");

    const resumed = await executor.resume(first.dagId, {
      patchNodes: [{ id: "W", cwd: repoB }],
    });
    assert.equal(resumed.status, "completed");
    const fresh = resumed.nodes.find((node) => node.id === "W");
    assert.equal(fresh.worktreePath, worktrees[1]);
    assert.equal(fresh.branch, "orch/wt-2");
    assert.deepEqual(createdRepos, [fs.realpathSync(repoA), fs.realpathSync(repoB)]);
    assert.equal(resumed.createdWorktrees.length, 2, "historical worktree entry must be preserved");
  });

  await withTempRoot(async (root) => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const wt = path.join(root, "wt");
    fs.mkdirSync(wt, { recursive: true });
    let calls = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      createWorktree: async () => ({ worktreePath: wt, branch: "orch/wt" }),
      executeWorker: async (node, ctx) => {
        calls += 1;
        if (calls === 1) throw new Error("fail once");
        return { summary: ctx.cwd, backend: node.backend };
      },
    });
    const first = await executor.run({
      nodes: [worker("W", { backend: "dsh", worktree: true, cwd: repo })],
    });
    assert.equal(first.nodes.find((node) => node.id === "W").worktreePath, wt);
    const resumed = await executor.resume(first.dagId, {
      patchNodes: [{ id: "W", worktree: false }],
    });
    assert.equal(resumed.status, "completed");
    const node = resumed.nodes.find((entry) => entry.id === "W");
    assert.equal(node.worktreePath, undefined);
    assert.equal(node.cwd, repo);
    assert.equal(resumed.createdWorktrees.length, 1, "historical entry is preserved");
  });
});
test("review selector filters the full upstream author set and surfaces sameFamilyFallback", async () => {
  assert.equal(
    selectCrossFamilyReviewBackend({ upstreamBackends: ["codex", "dsh"] }).backend,
    "zcode"
  );
  assert.equal(
    selectCrossFamilyReviewBackend({
      upstreamBackends: ["codex", "dsh"],
      preferredFallback: "zcode",
    }).backend,
    "zcode"
  );

  await withTempRoot(async (root) => {
    let reviewedBackend = null;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node) => ({ summary: node.id, backend: node.backend }),
      executeReview: async (node) => {
        reviewedBackend = node.backend;
        return {
          summary: "accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("A", { backend: "codex", permissionPolicy: "read_only", cwd: root }),
        worker("B", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["A", "B"],
        }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.equal(reviewedBackend, "zcode");
  });

  await withTempRoot(async (root) => {
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      isBackendAvailable: (backend) => backend === "dsh",
      executeWorker: async (node) => ({ summary: node.id, backend: node.backend }),
      executeReview: async (node) => ({
        summary: "accepted",
        backend: node.backend,
        parsedVerdict: acceptedVerdict("accepted"),
      }),
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.equal(result.nodes.find((node) => node.id === "R").sameFamilyFallback, true);
  });
});
test("command and argv are mutually exclusive for nodes and resume patches", async () => {
  assert.throws(
    () =>
      validateDagSpec({
        nodes: [shell("S", { command: "echo hi", argv: ["echo", "hi"] })],
      }),
    /both .*command.*argv|exactly one execution mode/i
  );

  await withTempRoot(async (root) => {
    const executor = new DagExecutor({ dagsDir: path.join(root, "dags") });
    const first = await executor.run({
      nodes: [shell("S", { cwd: root, argv: [process.execPath, "-e", "console.log('ARGV')"] })],
    });
    assert.equal(first.status, "completed");
    await assert.rejects(
      executor.resume(first.dagId, {
        patchNodes: [
          {
            id: "S",
            forceRerun: true,
            command: `${JSON.stringify(process.execPath)} -e "console.log('CMD')"`,
            argv: [process.execPath, "-e", "console.log('ARGV')"],
          },
        ],
      }),
      /both .*command.*argv|exactly one execution mode/i
    );

    const patched = await executor.resume(first.dagId, {
      patchNodes: [
        {
          id: "S",
          forceRerun: true,
          command: `${JSON.stringify(process.execPath)} -e "console.log('CMD_ONLY')"`,
        },
      ],
    });
    assert.equal(patched.status, "completed");
    assert.match(patched.nodes.find((node) => node.id === "S").summary, /CMD_ONLY/);
    const checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(checkpoint.spec.nodes.find((node) => node.id === "S").argv, undefined);
  });
});
test("shell output streams the complete capture to disk without silent loss", async () => {
  await withTempRoot(async (root) => {
    const jobsDir = path.join(root, "jobs");
    const payload = "Q".repeat(2_000_000);
    const result = await runShellNode({
      argv: [
        process.execPath,
        "-e",
        `process.stdout.write("${payload.slice(0, 8)}"); process.stdout.write("Q".repeat(1999992));`,
      ],
      cwd: root,
      jobsDir,
      spillThreshold: 100,
      maxTailLines: 5,
    });
    assert.equal(result.ok, true);
    assert.ok(result.outputFile);
    assert.equal(result.outputPartial, undefined);
    assert.equal(result.droppedChars, undefined);
    assert.equal(fs.statSync(result.outputFile).size, 2_000_000);
    const spilled = fs.readFileSync(result.outputFile, "utf8");
    assert.equal(spilled.length, 2_000_000);
    assert.ok(spilled.startsWith("QQQQQQQQ"));
    assert.ok(spilled.endsWith("Q".repeat(100)));
    assert.ok(result.outputTail.length <= 5 * 2000);

    const partial = await runShellNode({
      argv: [process.execPath, "-e", "process.stdout.write('R'.repeat(5000))"],
      cwd: root,
      maxCaptureChars: 100,
      spillOutput: (text) => ({ text }),
    });
    assert.equal(partial.outputPartial, true);
    assert.ok(partial.droppedChars > 0);
    assert.equal(partial.outputFile, undefined);
  });
});
test("DAG executor forwards isAsync and validates node.timeoutMs", async () => {
  await withTempRoot(async (root) => {
    let observedIsAsync;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node, ctx) => {
        observedIsAsync = ctx.isAsync;
        return { summary: node.id, backend: node.backend };
      },
    });
    const result = await executor.run(
      { nodes: [worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root })] },
      { isAsync: true }
    );
    assert.equal(result.status, "completed");
    assert.equal(observedIsAsync, true);

    assert.throws(
      () => validateDagSpec({ nodes: [worker("W", { timeoutMs: 0 })] }),
      /timeoutMs/i
    );

    const timed = await new DagExecutor({ dagsDir: path.join(root, "dags-2") }).run({
      nodes: [
        shell("SLOW", {
          cwd: root,
          timeoutMs: 100,
          argv: [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
        }),
      ],
    });
    assert.equal(timed.status, "failed");
    assert.equal(timed.nodes[0].exitCode, 124);
  });
});
test("effective workspaces resolve before conflicts, distinguish worktrees, inherit directories, and handle ..notes", () => {
  const root = makeTempRoot("trihelm-v18-effective-workspace-");
  try {
    // The documented per-worktree shape must validate cleanly: two isolated
    // autoWorktree tracks never conflict with each other or their own tests.
    assert.doesNotThrow(() =>
      validateDagSpec({
        defaultCwd: root,
        autoWorktree: true,
        nodes: [
          worker("api", { backend: "dsh" }),
          shell("api-test", { dependsOn: ["api"] }),
          worker("ui", { backend: "zcode" }),
          shell("ui-test", { dependsOn: ["ui"] }),
        ],
      })
    );

    // A writable shell that inherits a real directory from a read-only worker
    // must conflict with another writer declaring that same directory.
    const sharedDir = path.join(root, "server", "test");
    fs.mkdirSync(sharedDir, { recursive: true });
    assert.throws(
      () =>
        validateDagSpec({
          defaultCwd: root,
          nodes: [
            worker("LOOK", {
              backend: "dsh",
              permissionPolicy: "read_only",
              cwd: sharedDir,
            }),
            shell("B", { dependsOn: ["LOOK"] }),
            shell("C", { cwd: sharedDir }),
          ],
        }),
      /overlapping workspace/i
    );

    // `..notes` is a normal child directory; a naive startsWith("..") check
    // would incorrectly treat it as outside the parent.
    fs.mkdirSync(path.join(root, "..notes"), { recursive: true });
    assert.throws(
      () =>
        validateDagSpec({
          defaultCwd: root,
          nodes: [
            shell("ROOT", { cwd: root }),
            shell("NOTES", { cwd: path.join(root, "..notes") }),
          ],
        }),
      /overlapping workspace/i
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("documented parallel worktree DAG with per-track test and review validates", () => {
  const root = makeTempRoot("trihelm-v18-skill-dag-");
  try {
    const validation = validateDagSpec(
      {
        cwd: root,
        defaultCwd: root,
        preference: "fast",
        autoWorktree: true,
        nodes: [
          { id: "api", kind: "worker", backend: "dsh", taskType: "feature",
            prompt: "Implement API idempotency fix", allowedPaths: ["src/api/**"] },
          { id: "api-test", kind: "shell", dependsOn: ["api"], argv: ["npm", "test"] },
          { id: "api-review", kind: "review", backend: "codex", dependsOn: ["api-test"],
            prompt: "Read-only review of the API track" },
          { id: "ui", kind: "worker", backend: "zcode", taskType: "feature",
            prompt: "Implement settings interaction", allowedPaths: ["src/ui/**"] },
          { id: "ui-test", kind: "shell", dependsOn: ["ui"], argv: ["npm", "test"] },
          { id: "ui-review", kind: "review", backend: "codex", dependsOn: ["ui-test"],
            prompt: "Read-only review of the UI track" },
        ],
      },
      { defaultCwd: root }
    );
    assert.equal(validation.topoOrder.length, 6);
    assert.ok(validation.concurrentWriteNodeIds.includes("api"));
    assert.ok(validation.concurrentWriteNodeIds.includes("ui"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("OS lockfile rejects a second process contending for the same DAG lease", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-liveness semantics only");
    return;
  }
  await withTempRoot(async (root) => {
    const dagsDir = path.join(root, "dags");
    const dagId = "dag-cross-process-lock";
    const holderScript = path.join(root, "holder.mjs");
    const contenderScript = path.join(root, "contender.mjs");
    fs.writeFileSync(
      holderScript,
      `import { DagExecutor } from ${JSON.stringify(DAG_MODULE_URL)};
const [dagsDir, dagId] = process.argv.slice(2);
const executor = new DagExecutor({ dagsDir });
const lease = executor.reserveDagLease(dagId);
process.stdout.write("HELD\\n");
setTimeout(() => {
  executor.releaseDagLease(lease);
  process.stdout.write("RELEASED\\n");
}, 1500);
`,
      "utf8"
    );
    fs.writeFileSync(
      contenderScript,
      `import { DagExecutor } from ${JSON.stringify(DAG_MODULE_URL)};
const [dagsDir, dagId] = process.argv.slice(2);
const executor = new DagExecutor({ dagsDir });
try {
  const lease = executor.reserveDagLease(dagId);
  executor.releaseDagLease(lease);
  process.stdout.write("ACQUIRED\\n");
  process.exit(3);
} catch (err) {
  process.stdout.write("BLOCKED:" + err.message + "\\n");
  process.exit(0);
}
`,
      "utf8"
    );

    const holder = spawn(process.execPath, [holderScript, dagsDir, dagId], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(
          () => reject(new Error(`holder did not acquire the lease: ${buffer}`)),
          5000
        );
        holder.stdout.on("data", (chunk) => {
          buffer += chunk.toString();
          if (buffer.includes("HELD")) {
            clearTimeout(timer);
            resolve();
          }
        });
        holder.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`holder exited early (${code}): ${buffer}`));
        });
      });

      const lockFile = path.join(dagsDir, `${dagId}.lock`);
      assert.equal(fs.existsSync(lockFile), true, "the OS lockfile must exist while held");

      const contender = spawn(process.execPath, [contenderScript, dagsDir, dagId], {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let contenderOut = "";
      contender.stdout.on("data", (chunk) => {
        contenderOut += chunk.toString();
      });
      const contenderCode = await new Promise((resolve) =>
        contender.on("exit", resolve)
      );
      assert.equal(contenderCode, 0, contenderOut);
      assert.match(contenderOut, /BLOCKED:DAG .* is already running/);

      const holderOut = await new Promise((resolve) => {
        let buffer = "";
        holder.stdout.on("data", (chunk) => {
          buffer += chunk.toString();
        });
        holder.on("exit", () => resolve(buffer));
      });
      assert.match(holderOut, /RELEASED/);
      assert.equal(fs.existsSync(lockFile), false, "the lease owner must unlink its lockfile");
    } finally {
      if (holder.exitCode === null) holder.kill("SIGKILL");
    }
  });
});
test("fresh unreadable lockfile is treated as occupied and never unlinked", async () => {
  await withTempRoot(async (root) => {
    const dagsDir = path.join(root, "dags");
    fs.mkdirSync(dagsDir, { recursive: true });
    const dagId = "dag-fresh-unreadable-lock";
    const lockFile = path.join(dagsDir, `${dagId}.lock`);
    // Simulate the old publication window: the visible lock exists but is
    // still empty, so its owner record cannot be parsed.
    fs.writeFileSync(lockFile, "", "utf8");

    const executor = new DagExecutor({ dagsDir });
    assert.throws(
      () => executor.reserveDagLease(dagId),
      /DAG .* is already running/,
      "a fresh unreadable lock must be treated as occupied"
    );
    assert.equal(
      fs.existsSync(lockFile),
      true,
      "a fresh unreadable lock must never be unlinked"
    );
    assert.equal(fs.readFileSync(lockFile, "utf8"), "");
    assert.equal(executor.activeOwner.size, 0);
    assert.deepEqual(
      fs.readdirSync(dagsDir).filter((name) => name.endsWith(".tmp")),
      []
    );
  });
});
test("disk lease publishes a complete token record and release is token-verified", async () => {
  await withTempRoot(async (root) => {
    const dagsDir = path.join(root, "dags");
    const dagId = "dag-token-release";
    const lockFile = path.join(dagsDir, `${dagId}.lock`);
    const executor = new DagExecutor({ dagsDir });

    const leaseKey = executor.reserveDagLease(dagId);
    const owner = executor.activeOwner.get(leaseKey);
    assert.match(owner.token, /^[0-9a-f]{16}$/);
    const record = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    assert.deepEqual(
      { pid: record.pid, dagId: record.dagId, token: record.token },
      { pid: process.pid, dagId, token: owner.token }
    );
    assert.equal(typeof record.acquiredAt, "string");
    assert.deepEqual(
      fs.readdirSync(dagsDir).filter((name) => name.endsWith(".tmp")),
      [],
      "the temp publication file must be cleaned up immediately"
    );

    // A stale/replaced token must never unlink the live lock.
    executor._releaseDiskLease({ dagId, lockPath: lockFile, token: "deadbeefdeadbeef" });
    assert.equal(fs.existsSync(lockFile), true, "token mismatch must not unlink");

    // The real owner token is allowed to release it.
    executor.releaseDagLease(leaseKey);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(executor.activeOwner.size, 0);
  });
});
test("two processes racing for the same DAG lease: exactly one wins and no tmp files remain", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX hard-link/process-liveness semantics only");
    return;
  }
  await withTempRoot(async (root) => {
    const dagsDir = path.join(root, "dags");
    const dagId = "dag-two-process-race";
    const racerScript = path.join(root, "racer.mjs");
    fs.writeFileSync(
      racerScript,
      `import { DagExecutor } from ${JSON.stringify(DAG_MODULE_URL)};
const [dagsDir, dagId] = process.argv.slice(2);
const executor = new DagExecutor({ dagsDir });
try {
  const lease = executor.reserveDagLease(dagId);
  process.stdout.write("ACQUIRED\\n");
  setTimeout(() => {
    executor.releaseDagLease(lease);
    process.stdout.write("RELEASED\\n");
  }, 1500);
} catch (err) {
  process.stdout.write("BLOCKED:" + err.message + "\\n");
  process.exit(0);
}
`,
      "utf8"
    );

    const spawnRacer = () => {
      const child = spawn(process.execPath, [racerScript, dagsDir, dagId], {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const output = { stdout: "", stderr: "" };
      child.stdout.on("data", (chunk) => {
        output.stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        output.stderr += chunk.toString();
      });
      return { child, output };
    };

    const racers = [spawnRacer(), spawnRacer()];
    const codes = await Promise.all(
      racers.map(
        ({ child }) => new Promise((resolve) => child.on("exit", resolve))
      )
    );
    assert.deepEqual(codes, [0, 0], racers.map(({ output }) => output.stderr).join("\n"));

    const acquired = racers.filter(({ output }) => /^ACQUIRED$/m.test(output.stdout));
    const blocked = racers.filter(({ output }) =>
      /BLOCKED:DAG .* is already running/.test(output.stdout)
    );
    assert.equal(acquired.length, 1, racers.map(({ output }) => output.stdout).join("\n"));
    assert.equal(blocked.length, 1, racers.map(({ output }) => output.stdout).join("\n"));
    assert.match(acquired[0].output.stdout, /RELEASED/);

    assert.deepEqual(
      fs.readdirSync(dagsDir).filter((name) => name.endsWith(".tmp")),
      [],
      "no .tmp publication files may remain after release"
    );
    assert.equal(fs.existsSync(path.join(dagsDir, `${dagId}.lock`)), false);
  });
});
test("simultaneous reclaim of the same dead-owner stale lock is serialized", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX hard-link/process-liveness semantics only");
    return;
  }
  await withTempRoot(async (root) => {
    const dagsDir = path.join(root, "dags");
    fs.mkdirSync(dagsDir, { recursive: true });
    const dagId = "dag-stale-reclaim-race";
    const lockFile = path.join(dagsDir, `${dagId}.lock`);

    // Plant a real, confirmed-dead owner record as the stale lock both
    // contenders will try to reclaim.
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
    });
    const deadPid = deadChild.pid;
    await new Promise((resolve) => deadChild.on("exit", resolve));
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: deadPid,
        dagId,
        token: "deadbeefdeadbeef",
        acquiredAt: new Date(0).toISOString(),
      }),
      "utf8"
    );

    const racerScript = path.join(root, "stale-racer.mjs");
    fs.writeFileSync(
      racerScript,
      `import { DagExecutor } from ${JSON.stringify(DAG_MODULE_URL)};
const [dagsDir, dagId] = process.argv.slice(2);
const executor = new DagExecutor({ dagsDir });
try {
  const lease = executor.reserveDagLease(dagId);
  process.stdout.write("ACQUIRED\\n");
  setTimeout(() => {
    executor.releaseDagLease(lease);
    process.stdout.write("RELEASED\\n");
  }, 1200);
} catch (err) {
  process.stdout.write("BLOCKED:" + err.message + "\\n");
  process.exit(0);
}
`,
      "utf8"
    );

    const spawnRacer = () => {
      const child = spawn(process.execPath, [racerScript, dagsDir, dagId], {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const output = { stdout: "", stderr: "" };
      child.stdout.on("data", (chunk) => {
        output.stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        output.stderr += chunk.toString();
      });
      return { child, output };
    };

    const racers = [spawnRacer(), spawnRacer()];
    const codes = await Promise.all(
      racers.map(({ child }) => new Promise((resolve) => child.on("exit", resolve)))
    );
    const combined = racers
      .map(({ output }) => `${output.stdout}\n${output.stderr}`)
      .join("\n---\n");
    assert.deepEqual(codes, [0, 0], combined);

    const acquired = racers.filter(({ output }) => /^ACQUIRED$/m.test(output.stdout));
    const blocked = racers.filter(({ output }) =>
      /BLOCKED:DAG .* is already running/.test(output.stdout)
    );
    assert.equal(acquired.length, 1, combined);
    assert.equal(blocked.length, 1, combined);
    assert.match(acquired[0].output.stdout, /RELEASED/);

    assert.deepEqual(
      fs.readdirSync(dagsDir).filter((name) => name.endsWith(".tmp")),
      [],
      "no .tmp publication files may remain after release"
    );
    assert.deepEqual(
      fs.readdirSync(dagsDir).filter((name) => name.endsWith(".reclaim")),
      [],
      "the reclaim mutex must be released in finally"
    );
    assert.equal(fs.existsSync(lockFile), false);
  });
});
test("kernel flock reclaim ignores abandoned .reclaim/.flock state: exactly one contender wins", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX hard-link/flock/process-liveness semantics only");
    return;
  }
  await withTempRoot(async (root) => {
    const dagsDir = path.join(root, "dags");
    fs.mkdirSync(dagsDir, { recursive: true });
    const dagId = "dag-flock-stale-reclaim-race";
    const lockFile = path.join(dagsDir, `${dagId}.lock`);
    const reclaimFile = `${lockFile}.reclaim`;
    const flockFile = `${lockFile}.flock`;

    // Both files are left behind by dead processes: a confirmed-dead lock
    // owner, an abandoned reclaim mutex from the old file protocol, and a
    // `.flock` inode whose kernel lock was already released on process exit.
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
    });
    const deadPid = deadChild.pid;
    await new Promise((resolve) => deadChild.on("exit", resolve));
    const deadRecord = JSON.stringify({
      pid: deadPid,
      dagId,
      token: "deadbeefdeadbeef",
      acquiredAt: new Date(0).toISOString(),
    });
    fs.writeFileSync(lockFile, deadRecord, "utf8");
    fs.writeFileSync(reclaimFile, deadRecord, "utf8");
    fs.writeFileSync(flockFile, "", "utf8");

    const racerScript = path.join(root, "flock-racer.mjs");
    fs.writeFileSync(
      racerScript,
      `import { DagExecutor } from ${JSON.stringify(DAG_MODULE_URL)};
const [dagsDir, dagId] = process.argv.slice(2);
const executor = new DagExecutor({ dagsDir });
try {
  const lease = executor.reserveDagLease(dagId);
  process.stdout.write("ACQUIRED\\n");
  setTimeout(() => {
    executor.releaseDagLease(lease);
    process.stdout.write("RELEASED\\n");
  }, 1200);
} catch (err) {
  process.stdout.write("BLOCKED:" + err.message + "\\n");
  process.exit(0);
}
`,
      "utf8"
    );

    const spawnRacer = () => {
      const child = spawn(process.execPath, [racerScript, dagsDir, dagId], {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const output = { stdout: "", stderr: "" };
      child.stdout.on("data", (chunk) => {
        output.stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        output.stderr += chunk.toString();
      });
      return { child, output };
    };

    const racers = [spawnRacer(), spawnRacer()];
    const codes = await Promise.all(
      racers.map(({ child }) => new Promise((resolve) => child.on("exit", resolve)))
    );
    const combined = racers
      .map(({ output }) => `${output.stdout}\n${output.stderr}`)
      .join("\n---\n");
    assert.deepEqual(codes, [0, 0], combined);

    const acquired = racers.filter(({ output }) => /^ACQUIRED$/m.test(output.stdout));
    const blocked = racers.filter(({ output }) =>
      /BLOCKED:DAG .* is already running/.test(output.stdout)
    );
    assert.equal(acquired.length, 1, combined);
    assert.equal(blocked.length, 1, combined);
    assert.match(acquired[0].output.stdout, /RELEASED/);

    assert.deepEqual(
      fs.readdirSync(dagsDir).filter((name) => name.endsWith(".tmp")),
      [],
      "no .tmp publication files may remain after release"
    );
    assert.equal(fs.existsSync(lockFile), false);
    // The kernel mutex inode is intentionally kept so its identity is stable.
    assert.equal(fs.existsSync(flockFile), true);
  });
});
test("review scopeAudit violations fail the node and block dependents even when ACCEPTED", async () => {
  await withTempRoot(async (root) => {
    let reviewCalls = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => ({ summary: "worker", backend: "dsh" }),
      executeReview: async () => {
        reviewCalls += 1;
        return {
          summary: "looks accepted",
          backend: "codex",
          parsedVerdict: acceptedVerdict("accepted"),
          scopeAudit: {
            violations: [{ path: "src/outside.js", reason: "outside allowedPaths" }],
          },
        };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        review("R", { backend: "codex", permissionPolicy: "read_only", cwd: root, dependsOn: ["W"] }),
        shell("D", { cwd: root, dependsOn: ["R"] }),
      ],
    });
    assert.equal(result.status, "failed");
    const failedReview = result.nodes.find((node) => node.id === "R");
    assert.equal(failedReview.status, "failed");
    assert.equal(failedReview.verdict, "ACCEPTED");
    assert.equal(failedReview.errorInfo.errorKind, "scope_violation");
    assert.equal(failedReview.scopeViolations.length, 1);
    assert.match(failedReview.errorTail, /outside its allowed scope/);
    assert.equal(result.nodes.find((node) => node.id === "D").status, "blocked");
    assert.equal(reviewCalls, 1, "a scope-violating review must not be retried");
  });
});
test("review gate honors validateVerdictObject downgrade of ACCEPTED with blocking findings", async () => {
  await withTempRoot(async (root) => {
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => ({ summary: "worker done", backend: "dsh" }),
      executeReview: async () => ({
        summary: "looks accepted to me",
        backend: "codex",
        // Directly injected verdict (no parse warning): the gate must still
        // validate it and honor the ACCEPTED -> REJECTED downgrade.
        parsedVerdict: {
          verdict: "ACCEPTED",
          summary: "looks accepted to me",
          commands_run: [],
          findings: [
            {
              severity: "high",
              file: "src/orders.js",
              line_start: 1,
              line_end: 2,
              evidence: "amount is doubled without validating it is a number",
              fix: "Validate the amount before computing the total",
              confidence: "high",
              trigger_path: "POST /orders -> total(req.body.amount) -> amount * 2",
            },
          ],
          unverified: [],
        },
      }),
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "codex",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
        shell("D", { cwd: root, dependsOn: ["R"] }),
      ],
    });

    assert.equal(result.status, "failed");
    const failedReview = result.nodes.find((node) => node.id === "R");
    assert.equal(failedReview.status, "failed");
    assert.equal(failedReview.verdict, "REJECTED");
    assert.equal(failedReview.errorInfo.errorKind, "review_rejected");
    assert.match(failedReview.verdictConsistencyWarning, /downgraded to REJECTED/);
    assert.equal(failedReview.findings.length, 1);
    assert.equal(result.nodes.find((node) => node.id === "D").status, "blocked");

    const checkpoint = executor.loadCheckpoint(result.dagId);
    assert.equal(checkpoint.nodes.R.status, "failed");
    assert.equal(checkpoint.nodes.R.verdict, "REJECTED");
    assert.match(checkpoint.nodes.R.verdictConsistencyWarning, /downgraded to REJECTED/);
  });
});
test("failed worker nodes preserve partial scopeAudit on the result and checkpoint", async () => {
  await withTempRoot(async (root) => {
    const scopeAudit = {
      diffStat: { filesChanged: 1, insertions: 3, deletions: 0 },
      violations: [{ path: "src/outside.js", reason: "outside allowedPaths" }],
    };
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => {
        const err = new Error("worker failed after writing out of scope");
        err.errorInfo = {
          errorKind: "backend_error",
          backend: "dsh",
          retryable: false,
          reportBeforeFallback: false,
          message: "worker failed after writing out of scope",
        };
        err.scopeAudit = scopeAudit;
        throw err;
      },
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        shell("D", { cwd: root, dependsOn: ["W"] }),
      ],
    });

    assert.equal(result.status, "failed");
    const failed = result.nodes.find((node) => node.id === "W");
    assert.equal(failed.status, "failed");
    assert.deepEqual(failed.scopeAudit, scopeAudit);
    assert.equal(failed.scopeViolations.length, 1);
    assert.equal(failed.scopeViolationCount, 1);
    assert.equal(result.nodes.find((node) => node.id === "D").status, "blocked");

    const checkpoint = executor.loadCheckpoint(result.dagId);
    assert.equal(checkpoint.nodes.W.status, "failed");
    assert.deepEqual(checkpoint.nodes.W.scopeAudit, scopeAudit);
    assert.equal(checkpoint.nodes.W.scopeViolationCount, 1);
  });
});
test("directly returned cancelled node result preserves scopeAudit on result and checkpoint", async () => {
  await withTempRoot(async (root) => {
    const scopeAudit = {
      changedFiles: ["src/partial.js"],
      violations: [],
    };
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => ({
        status: "cancelled",
        summary: "backend cancelled after producing an audit",
        backend: "dsh",
        scopeAudit,
      }),
    });
    const result = await executor.run({
      nodes: [worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root })],
    });

    assert.equal(result.status, "cancelled");
    const cancelled = result.nodes.find((node) => node.id === "W");
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(cancelled.scopeAudit, scopeAudit);
    assert.deepEqual(cancelled.scopeViolations, []);
    assert.equal(cancelled.scopeViolationCount, 0);

    const checkpoint = executor.loadCheckpoint(result.dagId);
    assert.equal(checkpoint.nodes.W.status, "cancelled");
    assert.deepEqual(checkpoint.nodes.W.scopeAudit, scopeAudit);
    assert.equal(checkpoint.nodes.W.scopeViolationCount, 0);
  });
});
test("late-fulfilling abort cleanup preserves scopeAudit on the cancelled node", async () => {
  await withTempRoot(async (root) => {
    const scopeAudit = {
      changedFiles: ["src/late.js"],
      violations: [{ path: "src/outside.js", reason: "outside allowedPaths" }],
    };
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      cleanupGraceMs: 2000,
      executeWorker: async () => {
        await delay(160);
        return {
          status: "cancelled",
          summary: "late structured cancellation",
          backend: "dsh",
          scopeAudit,
        };
      },
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const result = await executor.run(
      {
        nodes: [worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root })],
      },
      { signal: controller.signal }
    );

    assert.equal(result.status, "cancelled");
    const cancelled = result.nodes.find((node) => node.id === "W");
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(cancelled.scopeAudit, scopeAudit);
    assert.equal(cancelled.scopeViolations.length, 1);
    assert.equal(cancelled.scopeViolationCount, 1);

    const checkpoint = executor.loadCheckpoint(result.dagId);
    assert.equal(checkpoint.nodes.W.status, "cancelled");
    assert.deepEqual(checkpoint.nodes.W.scopeAudit, scopeAudit);
    assert.equal(checkpoint.nodes.W.scopeViolationCount, 1);
  });
});
test("a clean retry clears scopeViolations and scopeViolationCount from the failed attempt", async () => {
  await withTempRoot(async (root) => {
    let calls = 0;
    const cleanAudit = {
      changedFiles: ["src/clean.js"],
      violations: [],
    };
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => {
        calls += 1;
        if (calls === 1) {
          const err = new Error("transient backend failure after a scope violation");
          err.errorInfo = {
            errorKind: "backend_error",
            backend: "dsh",
            retryable: true,
            reportBeforeFallback: false,
            message: "transient backend failure after a scope violation",
          };
          err.scopeAudit = {
            changedFiles: ["src/dirty.js"],
            violations: [{ path: "src/dirty.js", reason: "outside allowedPaths" }],
          };
          throw err;
        }
        return {
          summary: "clean retry",
          backend: "dsh",
          scopeAudit: cleanAudit,
        };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("W", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
          retries: 1,
        }),
      ],
    });

    assert.equal(result.status, "completed");
    const node = result.nodes.find((entry) => entry.id === "W");
    assert.equal(node.status, "completed");
    assert.equal(node.attempts, 2);
    assert.deepEqual(node.scopeViolations, []);
    assert.equal(node.scopeViolationCount, 0);
    assert.deepEqual(node.scopeAudit, cleanAudit);

    const checkpoint = executor.loadCheckpoint(result.dagId);
    assert.equal(checkpoint.nodes.W.status, "completed");
    assert.deepEqual(checkpoint.nodes.W.scopeViolations, []);
    assert.equal(checkpoint.nodes.W.scopeViolationCount, 0);
    assert.deepEqual(checkpoint.nodes.W.scopeAudit, cleanAudit);
  });
});
test("resolved backend/model pins survive paused_quota -> backend_error -> prompt-only resumes", async () => {
  await withTempRoot(async (root) => {
    const seen = [];
    let phase = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      recommendPool: () => ({ recommendedPool: "dsh", model: "pinned-model", mode: "exploit" }),
      executeWorker: async (node) => {
        seen.push({ backend: node.backend, model: node.model });
        phase += 1;
        if (phase === 1) throw quotaError("quota_exhausted", "pin test quota");
        if (phase === 2) {
          const err = new Error("backend exploded");
          err.errorInfo = {
            errorKind: "backend_error",
            backend: "dsh",
            retryable: false,
            reportBeforeFallback: false,
            message: "backend exploded",
          };
          throw err;
        }
        return { summary: "done", backend: "dsh", model: "runtime-model" };
      },
    });

    const first = await executor.run({
      nodes: [worker("W", { backend: "auto", permissionPolicy: "read_only", cwd: root })],
    });
    assert.equal(first.status, "paused_quota");
    let checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(checkpoint.nodes.W.resolvedBackend, "dsh");
    assert.equal(checkpoint.nodes.W.resolvedModel, "pinned-model");

    const second = await executor.resume(first.dagId, {
      patchNodes: [{ id: "W", prompt: "prompt-only retry after quota" }],
    });
    assert.equal(second.status, "failed");
    checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(checkpoint.nodes.W.resolvedBackend, "dsh");
    assert.equal(checkpoint.nodes.W.resolvedModel, "pinned-model");

    const third = await executor.resume(first.dagId, {
      patchNodes: [{ id: "W", prompt: "prompt-only recovery" }],
    });
    assert.equal(third.status, "completed");
    checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(checkpoint.nodes.W.resolvedBackend, "dsh");
    assert.equal(
      checkpoint.nodes.W.resolvedModel,
      "runtime-model",
      "the production backend's actual model is persisted"
    );
    assert.deepEqual(
      seen,
      [
        { backend: "dsh", model: "pinned-model" },
        { backend: "dsh", model: "pinned-model" },
        { backend: "dsh", model: "pinned-model" },
      ],
      "auto routing must not re-run and the pin must survive every resume"
    );
  });
});
test("pinned review preserves sameFamilyFallback across repeated prompt-only resumes", async () => {
  await withTempRoot(async (root) => {
    let reviewPhase = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      isBackendAvailable: (backend) => backend === "dsh",
      executeWorker: async (node) => ({ summary: node.id, backend: node.backend }),
      executeReview: async (node) => {
        reviewPhase += 1;
        if (reviewPhase === 1) throw quotaError("quota_exhausted", "review quota");
        if (reviewPhase === 2) {
          const err = new Error("review backend exploded");
          err.errorInfo = {
            errorKind: "backend_error",
            backend: "dsh",
            retryable: false,
            reportBeforeFallback: false,
            message: "review backend exploded",
          };
          throw err;
        }
        return {
          summary: "accepted",
          backend: "dsh",
          model: node.model,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });
    const spec = {
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "dsh",
          model: "review-model",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    };

    const first = await executor.run(spec);
    assert.equal(first.status, "paused_quota");
    let checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(checkpoint.nodes.R.resolvedBackend, "dsh");
    assert.equal(checkpoint.nodes.R.resolvedModel, "review-model");
    assert.equal(checkpoint.nodes.R.sameFamilyFallback, true);

    const second = await executor.resume(first.dagId, {
      patchNodes: [{ id: "R", prompt: "review retry one" }],
    });
    assert.equal(second.status, "failed");
    checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(checkpoint.nodes.R.resolvedBackend, "dsh");
    assert.equal(checkpoint.nodes.R.resolvedModel, "review-model");
    assert.equal(checkpoint.nodes.R.sameFamilyFallback, true);

    const third = await executor.resume(first.dagId, {
      patchNodes: [{ id: "R", prompt: "review retry two" }],
    });
    assert.equal(third.status, "completed");
    checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(checkpoint.nodes.R.resolvedBackend, "dsh");
    assert.equal(checkpoint.nodes.R.resolvedModel, "review-model");
    assert.equal(
      checkpoint.nodes.R.sameFamilyFallback,
      true,
      "sameFamilyFallback is never silently dropped on resume"
    );
    assert.equal(third.nodes.find((node) => node.id === "R").sameFamilyFallback, true);
  });
});
test("DagExecutor streams a full >1MB shell capture to disk via jobsDir", async () => {
  await withTempRoot(async (root) => {
    const payloadLength = 1_500_000;
    const executor = new DagExecutor({ dagsDir: path.join(root, "dags") });
    const result = await executor.run({
      nodes: [
        shell("BIG", {
          cwd: root,
          argv: [
            process.execPath,
            "-e",
            `process.stdout.write("Q".repeat(${payloadLength}))`,
          ],
        }),
      ],
    });
    assert.equal(result.status, "completed");
    const node = result.nodes.find((entry) => entry.id === "BIG");
    assert.ok(node.outputFile, "a >1MB shell capture must spill to disk");
    assert.ok(
      path.resolve(node.outputFile).startsWith(path.join(root, "outputs") + path.sep),
      `unexpected spill path ${node.outputFile}`
    );
    assert.equal(fs.statSync(node.outputFile).size, payloadLength);
    assert.equal(node.outputPartial, undefined);
    assert.equal(node.droppedChars, undefined);
  });
});
test("worktreeCreateAsync aborts a running git worktree add and kills it cleanly", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group semantics only");
    return;
  }
  await withTempRoot(async (root) => {
    const repo = path.join(root, "repo");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const pidFile = path.join(root, "git.pid");
    const fakeGit = path.join(binDir, "git");
    fs.writeFileSync(
      fakeGit,
      `#!/bin/sh
if [ "$1" = "rev-parse" ]; then
  echo "$FAKE_REPO_ROOT"
  exit 0
fi
if [ "$1" = "worktree" ]; then
  echo $$ > "$FAKE_GIT_PID"
  sleep 30
  exit 1
fi
exit 0
`,
      "utf8"
    );
    fs.chmodSync(fakeGit, 0o755);

    const originalPath = process.env.PATH;
    const originalRepo = process.env.FAKE_REPO_ROOT;
    const originalPidFile = process.env.FAKE_GIT_PID;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath || ""}`;
    process.env.FAKE_REPO_ROOT = repo;
    process.env.FAKE_GIT_PID = pidFile;
    try {
      const controller = new AbortController();
      const startedAt = Date.now();
      const pending = worktreeCreateAsync(
        { repoCwd: repo, name: "abort-me" },
        { signal: controller.signal, timeoutMs: 10_000 }
      );
      assert.equal(
        await waitFor(() => fs.existsSync(pidFile), { timeoutMs: 3000 }),
        true,
        "fake git worktree add did not start"
      );
      const gitPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      controller.abort();
      await assert.rejects(
        pending,
        (err) => err?.name === "AbortError" || err?.code === "ABORT_ERR"
      );
      assert.ok(Date.now() - startedAt < 3000, "abort must not wait for the 30s git sleep");
      const dead = await waitFor(
        () => {
          try {
            process.kill(gitPid, 0);
            return false;
          } catch (err) {
            return err.code === "ESRCH";
          }
        },
        { timeoutMs: 2500 }
      );
      assert.equal(dead, true, `git pid ${gitPid} survived abort`);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalRepo === undefined) delete process.env.FAKE_REPO_ROOT;
      else process.env.FAKE_REPO_ROOT = originalRepo;
      if (originalPidFile === undefined) delete process.env.FAKE_GIT_PID;
      else process.env.FAKE_GIT_PID = originalPidFile;
    }
  });
});
test("cc is a valid worker backend and DagExecutor dispatches cc worker nodes", async () => {
  await withTempRoot(async (root) => {
    const validated = validateDagSpec(
      {
        defaultCwd: root,
        nodes: [worker("W", { backend: "cc", permissionPolicy: "read_only" })],
      },
      { defaultCwd: root }
    );
    assert.equal(validated.nodeMap.W.backend, "cc");

    const calls = [];
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node, ctx) => {
        calls.push({ backend: node.backend, ctxBackend: ctx.backend });
        return { summary: "cc worker done", backend: node.backend };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "cc", permissionPolicy: "read_only", cwd: root }),
        shell("S", { cwd: root, dependsOn: ["W"] }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(calls, [{ backend: "cc", ctxBackend: "cc" }]);
    const workerNode = result.nodes.find((node) => node.id === "W");
    assert.equal(workerNode.status, "completed");
    assert.equal(workerNode.backend, "cc");
  });

  await withTempRoot(async (root) => {
    let seenBackend;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      recommendPool: () => ({
        recommendedPool: "cc",
        recommendedTool: "cc_run",
        mode: "exploit",
      }),
      isBackendAvailable: (backend) => backend === "cc",
      executeWorker: async (node) => {
        seenBackend = node.backend;
        return { summary: "auto cc", backend: node.backend };
      },
    });
    const result = await executor.run({
      nodes: [worker("A", { backend: "auto", permissionPolicy: "read_only", cwd: root })],
    });
    assert.equal(result.status, "completed");
    assert.equal(seenBackend, "cc");
    assert.equal(result.nodes.find((node) => node.id === "A").backend, "cc");
  });
});
test("cc is a valid review backend and DagExecutor dispatches cc review nodes", async () => {
  await withTempRoot(async (root) => {
    const validated = validateDagSpec(
      {
        defaultCwd: root,
        nodes: [review("R", { backend: "cc", permissionPolicy: "read_only" })],
      },
      { defaultCwd: root }
    );
    assert.equal(validated.nodeMap.R.backend, "cc");

    const seen = [];
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (node) => ({ summary: "work", backend: node.backend }),
      executeReview: async (node, ctx) => {
        seen.push({ backend: node.backend, ctxBackend: ctx.backend });
        return {
          summary: "accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "cc",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(seen, [{ backend: "cc", ctxBackend: "cc" }]);
    const reviewNode = result.nodes.find((node) => node.id === "R");
    assert.equal(reviewNode.backend, "cc");
    assert.equal(reviewNode.verdict, "ACCEPTED");
  });

  await withTempRoot(async (root) => {
    let reviewBackend;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      isBackendAvailable: (backend) => backend === "cc",
      executeWorker: async (node) => ({ summary: "codex work", backend: node.backend }),
      executeReview: async (node) => {
        reviewBackend = node.backend;
        return {
          summary: "accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "codex", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.equal(reviewBackend, "cc");
    assert.equal(result.nodes.find((node) => node.id === "R").backend, "cc");
  });
});
test("selectCrossFamilyReviewBackend marks same-family fallback when no cross-family pool exists", () => {
  const bothDeepseek = { cc: "deepseek", dsh: "deepseek", zcode: "glm", codex: "openai" };

  // CC and DSH both deepseek; only CC and DSH available => must fall back and flag it.
  const fallback = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: false, dsh: true, zcode: false, cc: true },
    poolFamilies: bothDeepseek,
    preferredFallback: "codex",
  });
  assert.equal(fallback.backend, "dsh");
  assert.equal(fallback.sameFamilyFallback, true);
  assert.equal(fallback.metadata.sameFamilyFallback, true);
  assert.match(fallback.metadata.reason, /same-family/i);
  assert.match(fallback.metadata.reason, /dsh/);

  // Same when the upstream backend is dsh and cc is the fallback.
  const reverse = selectCrossFamilyReviewBackend({
    upstreamBackends: ["dsh"],
    availableBackends: { codex: false, dsh: true, zcode: false, cc: true },
    poolFamilies: bothDeepseek,
  });
  assert.equal(reverse.backend, "cc");
  assert.equal(reverse.sameFamilyFallback, true);

  // A real cross-family candidate is preferred without the fallback flag.
  const cross = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: false, dsh: true, zcode: true, cc: true },
    poolFamilies: bothDeepseek,
  });
  assert.equal(cross.backend, "zcode");
  assert.equal(cross.sameFamilyFallback, undefined);

  // Family comparison is case-insensitive and treats "auto"/""/null as unknown.
  const mixedCase = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: false, dsh: true, zcode: false, cc: true },
    poolFamilies: { cc: "DeepSeek", dsh: " deepseek ", zcode: "AUTO", codex: "openai" },
  });
  assert.equal(mixedCase.backend, "dsh");
  assert.equal(mixedCase.sameFamilyFallback, true);

  // Unknown families are treated as the same family as each other, but distinct from openai.
  const unknownPair = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: false, dsh: true, zcode: false, cc: true },
    poolFamilies: { cc: "unknown", dsh: "auto", zcode: null, codex: "openai" },
  });
  assert.equal(unknownPair.backend, "dsh");
  assert.equal(unknownPair.sameFamilyFallback, true);

  const unknownVsOpenai = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: true, dsh: false, zcode: false, cc: false },
    poolFamilies: { cc: "auto", dsh: "deepseek", zcode: "glm", codex: "openai" },
  });
  assert.equal(unknownVsOpenai.backend, "codex");
  assert.equal(unknownVsOpenai.sameFamilyFallback, undefined);
});

test("pinned review uses pool families to record sameFamilyFallback across resumes", async () => {
  await withTempRoot(async (root) => {
    let reviewCalls = 0;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      poolFamilies: { cc: "deepseek", dsh: "deepseek", zcode: "glm", codex: "openai" },
      executeWorker: async (node) => ({ summary: node.id, backend: node.backend }),
      executeReview: async (node) => {
        reviewCalls += 1;
        if (reviewCalls === 1) throw quotaError("quota_exhausted", "review quota");
        return {
          summary: "accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });
    const spec = {
      nodes: [
        worker("W", { backend: "cc", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "dsh",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    };

    const first = await executor.run(spec);
    assert.equal(first.status, "paused_quota");
    let checkpoint = executor.loadCheckpoint(first.dagId);
    assert.equal(
      checkpoint.nodes.R.sameFamilyFallback,
      true,
      "pinned review on a different backend but same family must record sameFamilyFallback"
    );

    const second = await executor.resume(first.dagId, {
      patchNodes: [{ id: "R", prompt: "review retry" }],
    });
    assert.equal(second.status, "completed");
    checkpoint = executor.loadCheckpoint(second.dagId);
    assert.equal(checkpoint.nodes.R.sameFamilyFallback, true);
    assert.equal(second.nodes.find((node) => node.id === "R").sameFamilyFallback, true);
  });
});

test("DagExecutor marks sameFamilyFallback when all available pools share upstream family", async () => {
  await withTempRoot(async (root) => {
    let reviewedBackend = null;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      isBackendAvailable: (backend) => backend === "cc" || backend === "dsh",
      poolFamilies: { cc: "deepseek", dsh: "deepseek", zcode: "glm", codex: "openai" },
      executeWorker: async (node) => ({ summary: node.id, backend: node.backend }),
      executeReview: async (node) => {
        reviewedBackend = node.backend;
        return {
          summary: "accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "cc", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
        }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.equal(reviewedBackend, "dsh");
    assert.equal(result.nodes.find((node) => node.id === "R").sameFamilyFallback, true);
  });
});

test("selectCrossFamilyReviewBackend supports cc <-> codex cross-family review", () => {
  const onlyCodexAndCc = { codex: true, cc: true, dsh: false, zcode: false };

  const afterCc = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: onlyCodexAndCc,
  });
  assert.equal(afterCc.backend, "codex");
  assert.equal(afterCc.model, null);
  assert.equal(afterCc.reasoningEffort, "medium");

  const afterCodex = selectCrossFamilyReviewBackend({
    upstreamBackends: ["codex"],
    availableBackends: onlyCodexAndCc,
  });
  assert.equal(afterCodex.backend, "cc");
  assert.equal(afterCodex.sameFamilyFallback, undefined);

  const afterMixed = selectCrossFamilyReviewBackend({
    upstreamBackends: ["codex", "dsh"],
    availableBackends: { codex: true, dsh: true, zcode: false, cc: true },
  });
  assert.equal(afterMixed.backend, "cc");

  const sameFamily = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: false, dsh: false, zcode: false, cc: true },
  });
  assert.equal(sameFamily.backend, "cc");
  assert.equal(sameFamily.sameFamilyFallback, true);
  assert.equal(sameFamily.metadata.sameFamilyFallback, true);

  // An explicit availableBackends object that omits cc keeps cc disabled.
  const omittedCc = selectCrossFamilyReviewBackend({
    upstreamBackends: ["cc"],
    availableBackends: { codex: true, dsh: false, zcode: false },
  });
  assert.equal(omittedCc.backend, "codex");

  // Omitted availableBackends defaults cc to available alongside the others.
  const defaults = selectCrossFamilyReviewBackend({
    upstreamBackends: ["codex", "dsh", "zcode"],
  });
  assert.equal(defaults.backend, "cc");
});

test("auto-selected Codex review preserves explicit reasoningEffort and model", async () => {
  await withTempRoot(async (root) => {
    let reviewedNode = null;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      isBackendAvailable: (backend) => backend === "codex" || backend === "dsh",
      poolFamilies: { cc: "deepseek", dsh: "deepseek", zcode: "glm", codex: "openai" },
      executeWorker: async (node) => ({ summary: node.id, backend: node.backend }),
      executeReview: async (node) => {
        reviewedNode = node;
        return {
          summary: "accepted",
          backend: node.backend,
          parsedVerdict: acceptedVerdict("accepted"),
        };
      },
    });
    const result = await executor.run({
      nodes: [
        worker("W", { backend: "dsh", permissionPolicy: "read_only", cwd: root }),
        review("R", {
          backend: "auto",
          permissionPolicy: "read_only",
          cwd: root,
          dependsOn: ["W"],
          reasoningEffort: "  high  ",
          model: "custom-review-model",
        }),
      ],
    });
    assert.equal(result.status, "completed");
    assert.ok(reviewedNode, "review should run");
    assert.equal(reviewedNode.backend, "codex");
    assert.equal(reviewedNode.reasoningEffort, "high");
    assert.equal(reviewedNode.model, "custom-review-model");
  });
});

test("DAG validation rejects blank, non-string, and null reasoningEffort on worker and review nodes", () => {
  const root = makeTempRoot();
  try {
    for (const bad of ["", "   ", 42, null]) {
      assert.throws(
        () =>
          validateDagSpec(
            { nodes: [worker("W", { backend: "dsh", cwd: root, reasoningEffort: bad })] },
            { defaultCwd: root }
          ),
        /Invalid reasoningEffort/
      );
      assert.throws(
        () =>
          validateDagSpec(
            { nodes: [review("R", { backend: "auto", cwd: root, reasoningEffort: bad })] },
            { defaultCwd: root }
          ),
        /Invalid reasoningEffort/
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dag_resume patchNodes and addNodes reject invalid reasoningEffort and trim valid values", async () => {
  await withTempRoot(async (root) => {
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async () => {
        throw new Error("boom");
      },
    });
    const first = await executor.run({
      nodes: [worker("W", { backend: "dsh", cwd: root, permissionPolicy: "read_only" })],
    });
    assert.equal(first.status, "failed");

    for (const bad of ["", 42, null]) {
      await assert.rejects(
        () => executor.resume(first.dagId, { patchNodes: [{ id: "W", reasoningEffort: bad }] }),
        /Invalid reasoningEffort/
      );
      await assert.rejects(
        () =>
          executor.resume(first.dagId, {
            addNodes: [
              worker("N", {
                backend: "dsh",
                cwd: root,
                permissionPolicy: "read_only",
                reasoningEffort: bad,
              }),
            ],
          }),
        /Invalid reasoningEffort/
      );
    }

    // Valid padded patch value is trimmed and applied.
    const resumed = await executor.resume(first.dagId, {
      patchNodes: [{ id: "W", reasoningEffort: "  high  " }],
      retryFailed: false,
    });
    const checkpoint = executor.loadCheckpoint(first.dagId);
    assert.ok(resumed);
    assert.equal(checkpoint.spec.nodes.find((node) => node.id === "W").reasoningEffort, "high");
  });
});

test("DAG worker nodes validate and forward CC caps, scope hook, and checkpoint controls", async () => {
  const root = makeTempRoot("trihelm-v111-dag-caps-");
  try {
    const options = {
      maxBudgetUsd: 0.5,
      maxTurns: 3,
      maxConsecutiveToolErrors: 2,
      enableScopeHook: false,
      autoCheckpoint: true,
      rollbackOnScopeViolation: true,
    };
    const validated = validateDagSpec(
      {
        defaultCwd: root,
        nodes: [worker("W", { backend: "cc", prompt: "do work", ...options })],
      },
      { defaultCwd: root }
    );
    const node = validated.nodeMap.W;
    assert.equal(node.maxBudgetUsd, 0.5);
    assert.equal(node.maxTurns, 3);
    assert.equal(node.maxConsecutiveToolErrors, 2);
    assert.equal(node.enableScopeHook, false);
    assert.equal(node.autoCheckpoint, true);
    assert.equal(node.rollbackOnScopeViolation, true);

    const invalid = [
      ["maxBudgetUsd", 0],
      ["maxBudgetUsd", -1],
      ["maxBudgetUsd", "0.5"],
      ["maxBudgetUsd", null],
      ["maxBudgetUsd", Number.NaN],
      ["maxTurns", 0],
      ["maxTurns", 1.5],
      ["maxTurns", "3"],
      ["maxTurns", null],
      ["maxConsecutiveToolErrors", 0],
      ["maxConsecutiveToolErrors", -2],
      ["maxConsecutiveToolErrors", 2.5],
      ["enableScopeHook", "yes"],
      ["enableScopeHook", 1],
      ["enableScopeHook", null],
      ["autoCheckpoint", "true"],
      ["autoCheckpoint", 1],
      ["autoCheckpoint", null],
      ["rollbackOnScopeViolation", "true"],
      ["rollbackOnScopeViolation", 0],
      ["rollbackOnScopeViolation", null],
    ];
    for (const [field, bad] of invalid) {
      assert.throws(
        () =>
          validateDagSpec(
            {
              defaultCwd: root,
              nodes: [worker("W", { backend: "cc", prompt: "bad", [field]: bad })],
            },
            { defaultCwd: root }
          ),
        new RegExp(field),
        `expected validation error for ${field}=${String(bad)}`
      );
    }

    let observed = null;
    const executor = new DagExecutor({
      dagsDir: path.join(root, "dags"),
      executeWorker: async (workerNode) => {
        observed = workerNode;
        return { summary: "worker done", backend: workerNode.backend };
      },
      executeReview: async () => ({
        summary: "review done",
        backend: "codex",
        parsedVerdict: acceptedVerdict("review done"),
      }),
    });
    const result = await executor.run({
      cwd: root,
      nodes: [worker("W", { backend: "cc", prompt: "do work", ...options })],
    });
    assert.equal(result.status, "completed");
    assert.ok(observed, "executeWorker should receive the normalized node");
    assert.equal(observed.backend, "cc");
    assert.equal(observed.maxBudgetUsd, 0.5);
    assert.equal(observed.maxTurns, 3);
    assert.equal(observed.maxConsecutiveToolErrors, 2);
    assert.equal(observed.enableScopeHook, false);
    assert.equal(observed.autoCheckpoint, true);
    assert.equal(observed.rollbackOnScopeViolation, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("selectCrossFamilyReviewBackend consults poolFamilies['acp:x'] before regex inference", () => {
  // Upstream acp:x is configured with family "openai" (which regex inference on
  // the bare id "x" would never guess). Codex must be avoided when another
  // family is available; with poolFamilies consulted it picks dsh.
  const withMap = selectCrossFamilyReviewBackend({
    upstreamBackends: ["acp:x"],
    availableBackends: { codex: true, dsh: true, zcode: false, cc: false },
    preferredFallback: "codex",
    poolFamilies: { "acp:x": "openai", codex: "openai", dsh: "deepseek" },
  });
  assert.equal(withMap.backend, "dsh");
  assert.notEqual(withMap.sameFamilyFallback, true);

  // Short key form poolFamilies["x"] must also resolve cleanly.
  const shortKey = selectCrossFamilyReviewBackend({
    upstreamBackends: ["acp:x"],
    availableBackends: { codex: true, dsh: true, zcode: false, cc: false },
    preferredFallback: "codex",
    poolFamilies: { x: "openai", codex: "openai", dsh: "deepseek" },
  });
  assert.equal(shortKey.backend, "dsh");

  // When every available pool shares family "openai", report same-family fallback.
  const fallback = selectCrossFamilyReviewBackend({
    upstreamBackends: ["acp:x"],
    availableBackends: { codex: true, dsh: false, zcode: false, cc: false },
    preferredFallback: "codex",
    poolFamilies: { "acp:x": "openai", codex: "openai" },
  });
  assert.equal(fallback.backend, "codex");
  assert.equal(fallback.sameFamilyFallback, true);
});
