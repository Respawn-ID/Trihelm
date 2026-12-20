// v1.11.0 — wait-job.mjs: --any sibling progress summary with resume command,
// --all backward compatibility, and dead owner PID detection.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { delay, makeTempDir, runWaitJob } from "./helpers.mjs";

function writeJob(jobsDir, jobId, record) {
  fs.writeFileSync(
    path.join(jobsDir, `${jobId}.json`),
    JSON.stringify({
      jobId,
      tool: "dsh_run",
      timeoutMs: 1_800_000,
      meta: {},
      result: null,
      error: null,
      errorInfo: null,
      ...record,
    }),
    "utf8"
  );
}

test("wait-job.mjs --any wakes when one job finishes and reports live sibling progress + resume command", async () => {
  const jobsDir = makeTempDir("trihelm-wait-any-");
  try {
    const now = Date.now();
    writeJob(jobsDir, "job-alpha", {
      tool: "dsh_run",
      status: "running",
      pid: process.pid,
      startedAt: now - 8_000,
      updatedAt: now - 500,
      progress: { stage: "running", workerId: "dsh-1", lastActivity: "Working on alpha" },
    });
    writeJob(jobsDir, "job-beta", {
      tool: "dsh_run",
      status: "running",
      pid: process.pid,
      startedAt: now - 5_000,
      updatedAt: now - 200,
      meta: { taskId: "task-beta", model: "auto/deepseek-v4.1-flash" },
      progress: {
        stage: "running",
        workerId: "dsh-1",
        toolCallCount: 4,
        thoughtChars: 321,
        latestTool: "read_file",
        lastActivity: "Reading files",
      },
    });

    const waiterPromise = runWaitJob([
      "--any",
      "--jobs-dir",
      jobsDir,
      "--timeout-ms",
      "10000",
      "job-alpha",
      "job-beta",
    ]);
    await delay(150);
    writeJob(jobsDir, "job-alpha", {
      tool: "dsh_run",
      status: "completed",
      startedAt: now - 8_000,
      finishedAt: Date.now(),
      result: { model: "auto/deepseek-v4.1-flash" },
    });
    const res = await waiterPromise;
    assert.equal(res.code, 0, res.stderr);
    const payload = JSON.parse(res.stdout);

    assert.equal(payload.event, "completed");
    assert.equal(payload.mode, "any");
    assert.deepEqual(payload.pendingJobIds, ["job-beta"]);
    assert.match(payload.nextWaitCommand, /^node /);
    assert.match(payload.nextWaitCommand, /wait-job\.mjs/);
    assert.match(payload.nextWaitCommand, /--any job-beta$/);
    assert.ok(
      payload.nextWaitCommand.includes(`--jobs-dir "${jobsDir}"`),
      `expected --jobs-dir in nextWaitCommand: ${payload.nextWaitCommand}`
    );
    assert.match(payload.nextWaitCommand, /--timeout-ms 10000/);

    const byId = Object.fromEntries(payload.jobs.map((job) => [job.jobId, job]));
    assert.equal(byId["job-alpha"].status, "completed");

    const beta = byId["job-beta"];
    assert.equal(beta.status, "running");
    assert.equal(beta.progress.stage, "running");
    assert.equal(beta.progress.workerId, "dsh-1");
    assert.equal(beta.progress.toolCallCount, 4);
    assert.equal(beta.progress.thoughtChars, 321);
    assert.equal(beta.progress.latestTool, "read_file");
    assert.equal(beta.progress.lastActivity, "Reading files");
    assert.ok(
      typeof beta.progress.elapsedMs === "number" && beta.progress.elapsedMs >= 4_000,
      `expected live elapsedMs, got ${beta.progress.elapsedMs}`
    );
    // Top-level convenience mirrors of the progress fields.
    assert.equal(beta.stage, "running");
    assert.equal(beta.workerId, "dsh-1");
    assert.equal(beta.toolCallCount, 4);
    assert.equal(beta.thoughtChars, 321);
    assert.equal(beta.latestTool, "read_file");
    assert.equal(beta.lastActivity, "Reading files");

    // Once all watched jobs are terminal, --any omits pending/resume fields.
    writeJob(jobsDir, "job-beta", {
      tool: "dsh_run",
      status: "completed",
      startedAt: now - 5_000,
      finishedAt: Date.now(),
      result: { model: "auto/deepseek-v4.1-flash" },
    });
    const doneRes = await runWaitJob([
      "--any",
      "--jobs-dir",
      jobsDir,
      "--timeout-ms",
      "5000",
      "job-alpha",
      "job-beta",
    ]);
    assert.equal(doneRes.code, 0, doneRes.stderr);
    const donePayload = JSON.parse(doneRes.stdout);
    assert.equal(donePayload.event, "completed");
    assert.equal("pendingJobIds" in donePayload, false);
    assert.equal("nextWaitCommand" in donePayload, false);
    assert.ok(donePayload.jobs.every((job) => job.status === "completed"));
  } finally {
    fs.rmSync(jobsDir, { recursive: true, force: true });
  }
});

test("wait-job.mjs --all waits for every job and keeps its output backward compatible", async () => {
  const jobsDir = makeTempDir("trihelm-wait-all-");
  try {
    const now = Date.now();
    const baseRecord = (id) => ({
      tool: "dsh_run",
      status: "running",
      pid: process.pid,
      startedAt: now,
      updatedAt: now,
      progress: { stage: "running", workerId: "dsh-1" },
    });
    writeJob(jobsDir, "job-one", baseRecord("job-one"));
    writeJob(jobsDir, "job-two", baseRecord("job-two"));

    const startedAt = Date.now();
    const waiterPromise = runWaitJob([
      "--all",
      "--jobs-dir",
      jobsDir,
      "--timeout-ms",
      "10000",
      "job-one",
      "job-two",
    ]);
    await delay(150);
    writeJob(jobsDir, "job-one", {
      tool: "dsh_run",
      status: "completed",
      startedAt: now,
      finishedAt: Date.now(),
      result: { model: "m" },
    });
    await delay(150);
    writeJob(jobsDir, "job-two", {
      tool: "dsh_run",
      status: "failed",
      startedAt: now,
      finishedAt: Date.now(),
      error: "boom",
    });

    const res = await waiterPromise;
    const elapsed = Date.now() - startedAt;
    assert.equal(res.code, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.event, "completed");
    assert.equal(payload.mode, "all");
    assert.ok(elapsed >= 200, `--all must wait for the last job (elapsed ${elapsed}ms)`);
    assert.equal("pendingJobIds" in payload, false);
    assert.equal("nextWaitCommand" in payload, false);
    const byId = Object.fromEntries(payload.jobs.map((job) => [job.jobId, job]));
    assert.equal(byId["job-one"].status, "completed");
    assert.equal(byId["job-two"].status, "failed");
    assert.equal(byId["job-two"].error, "boom");
    for (const job of payload.jobs) {
      assert.equal("progress" in job, false, "--all output must stay backward compatible");
      assert.equal("workerId" in job, false);
    }
  } finally {
    fs.rmSync(jobsDir, { recursive: true, force: true });
  }
});

test("wait-job.mjs nextWaitCommand quotes --jobs-dir with spaces and omits defaults", async () => {
  const base = makeTempDir("trihelm-wait-quote-");
  try {
    const now = Date.now();
    const jobsDir = path.join(base, "jobs with space");
    fs.mkdirSync(jobsDir, { recursive: true });
    writeJob(jobsDir, "job-one", {
      tool: "dsh_run",
      status: "completed",
      pid: process.pid,
      startedAt: now - 1_000,
      finishedAt: now,
      result: {},
    });
    writeJob(jobsDir, "job-two", {
      tool: "dsh_run",
      status: "running",
      pid: process.pid,
      startedAt: now - 1_000,
      updatedAt: now,
      progress: { stage: "running" },
    });
    const res = await runWaitJob([
      "--any",
      "--jobs-dir",
      jobsDir,
      "--timeout-ms",
      "5000",
      "job-one",
      "job-two",
    ]);
    assert.equal(res.code, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.match(payload.nextWaitCommand, /--jobs-dir ".*jobs with space"/);
    assert.match(payload.nextWaitCommand, /--timeout-ms 5000/);
    assert.match(payload.nextWaitCommand, /--any job-two$/);

    // Default jobs dir + default timeout are omitted from nextWaitCommand.
    const defaultDir = path.join(base, "default-jobs");
    fs.mkdirSync(defaultDir, { recursive: true });
    writeJob(defaultDir, "job-one", {
      tool: "dsh_run",
      status: "completed",
      pid: process.pid,
      startedAt: now - 1_000,
      finishedAt: now,
      result: {},
    });
    writeJob(defaultDir, "job-two", {
      tool: "dsh_run",
      status: "running",
      pid: process.pid,
      startedAt: now - 1_000,
      updatedAt: now,
      progress: { stage: "running" },
    });
    const resDefault = await runWaitJob(
      ["--any", "job-one", "job-two"],
      { JOBS_DIR: defaultDir }
    );
    assert.equal(resDefault.code, 0, resDefault.stderr);
    const payloadDefault = JSON.parse(resDefault.stdout);
    assert.equal(payloadDefault.nextWaitCommand.includes("--jobs-dir"), false);
    assert.equal(payloadDefault.nextWaitCommand.includes("--timeout-ms"), false);
    assert.match(payloadDefault.nextWaitCommand, /--any job-two$/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("wait-job.mjs reports a dead owner PID as failed with mcp_server_exited", async () => {
  const jobsDir = makeTempDir("trihelm-wait-dead-owner-");
  try {
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = dead.pid;
    assert.ok(Number.isInteger(deadPid) && deadPid > 0);

    writeJob(jobsDir, "job-dead-owner", {
      tool: "dsh_run",
      status: "running",
      pid: deadPid,
      startedAt: Date.now() - 1_000,
      updatedAt: Date.now() - 500,
      progress: { stage: "running" },
    });

    const res = await runWaitJob([
      "--jobs-dir",
      jobsDir,
      "--timeout-ms",
      "5000",
      "job-dead-owner",
    ]);
    assert.equal(res.code, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.event, "completed");
    assert.equal(payload.jobs.length, 1);
    const job = payload.jobs[0];
    assert.equal(job.status, "failed");
    assert.match(job.error, /exited before job completed/);
    assert.equal(job.errorInfo.errorKind, "mcp_server_exited");
    assert.equal(job.errorInfo.reportBeforeFallback, true);
  } finally {
    fs.rmSync(jobsDir, { recursive: true, force: true });
  }
});
