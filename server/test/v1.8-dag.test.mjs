import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeTempRoot(prefix = "trihelm-v180-dag-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

// ---------------------------------------------------------------------------
// 1. Static validation
// ---------------------------------------------------------------------------

test("v1.8 DAG constants and validateDagSpec normalize defaults, topo order, and depth", () => {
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

test("v1.8 validateDagSpec rejects cycles, excessive depth, node overflow, and unsafe ids", () => {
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

test("v1.8 validateDagSpec enforces per-kind required fields and retry bounds", () => {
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

test("v1.8 parallel same-cwd write safety requires serialization, worktree isolation, or read-only", () => {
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

// ---------------------------------------------------------------------------
// 2. Interpolation and cross-family review selection
// ---------------------------------------------------------------------------

test("v1.8 interpolateNodeTemplate safely caps summaries and preserves unknowns", () => {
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

test("v1.8 cross-family review selection prefers a different model family", () => {
  const codex = selectCrossFamilyReviewBackend({ upstreamBackends: ["dsh"] });
  assert.equal(codex.backend, "codex");
  assert.equal(codex.model, "gpt-6.2-sol");
  assert.equal(codex.reasoningEffort, "medium");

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

// ---------------------------------------------------------------------------
// 3. Deterministic shell execution
// ---------------------------------------------------------------------------

test("v1.8 runShellNode executes argv directly and command strings through a shell", async () => {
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

test("v1.8 runShellNode spills oversized output and enforces timeouts", async () => {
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

// ---------------------------------------------------------------------------
// 4. Parallel DAG execution (diamond)
// ---------------------------------------------------------------------------

test("v1.8 diamond DAG runs B and C concurrently and interpolates completed results", async () => {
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

// ---------------------------------------------------------------------------
// 5. Deterministic shell nodes inside the DAG
// ---------------------------------------------------------------------------

test("v1.8 shell node inherits an upstream worktree and spills oversized output", async () => {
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

test("v1.8 non-zero shell exit fails the node and freezes downstream nodes", async () => {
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

// ---------------------------------------------------------------------------
// 6. Auto cross-family review nodes
// ---------------------------------------------------------------------------

test("v1.8 auto review selects Codex Sol after DSH/ZCode workers", async () => {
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
    assert.equal(reviewModel, "gpt-6.2-sol");
    assert.equal(result.nodes.find((node) => node.id === "R").backend, "codex");
  });
});

test("v1.8 auto review after Codex workers avoids the Codex family", async () => {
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

test("v1.8 REJECTED review fails, freezes dependents, and surfaces compact findings", async () => {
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

// ---------------------------------------------------------------------------
// 7. Quota / rate-limit / cooldown safety
// ---------------------------------------------------------------------------

test("v1.8 quota/rate-limit errors pause without retries or silent switching", async () => {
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

test("v1.8 cooldownBlocked errors are treated as quota safety pauses with zero retries", async () => {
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

test("v1.8 failFast stops new dispatch and aborts in-flight independent branches", async () => {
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
    assert.equal(independentFinished, false);
    assert.ok(Date.now() - startedAt < 3000);
    assert.equal(result.nodes.find((node) => node.id === "A").status, "failed");
    assert.equal(result.nodes.find((node) => node.id === "B").status, "cancelled");
    assert.equal(result.nodes.find((node) => node.id === "C").status, "blocked");
  });
});

// ---------------------------------------------------------------------------
// 8. Dynamic dag_resume re-planning
// ---------------------------------------------------------------------------

test("v1.8 patchNodes switches a paused backend without re-running completed nodes", async () => {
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

test("v1.8 addNodes + rewireDependencies inserts a fix node after a rejected review", async () => {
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

test("v1.8 skipNodes bypasses a false-positive review and unlocks downstream nodes", async () => {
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

// ---------------------------------------------------------------------------
// 9. Edge-reduced payloads
// ---------------------------------------------------------------------------

test("v1.8 edge-reduced payload spills huge worker/shell outputs and stays compact", async () => {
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

// ---------------------------------------------------------------------------
// 10. Cancellation
// ---------------------------------------------------------------------------

test("v1.8 signal cancellation aborts active nodes and persists cancelled state", async () => {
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
