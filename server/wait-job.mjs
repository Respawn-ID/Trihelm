#!/usr/bin/env node
/**
 * Event-driven zero-token waiter for async codex-dsh-orchestrator jobs.
 *
 * Watches `<JOBS_DIR>/<jobId>.json` via fs.watch (plus a low-frequency fallback
 * check and MCP server PID liveness guard) and exits immediately once the
 * target job(s) enter a terminal state (`completed` | `failed` | `cancelled`).
 *
 * Run via Antigravity `run_command` in background mode so Antigravity receives
 * an instant Reactive Wakeup notification upon job completion—no schedule timers.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);
const DEFAULT_JOBS_DIR =
  process.env.JOBS_DIR ||
  path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "plugin_data",
    "codex-dsh-orchestrator",
    "jobs"
  );

function quoteShellArg(value) {
  const text = String(value);
  if (process.platform === "win32") return `"${text.replace(/"/g, '\\"')}"`;
  return `"${text.replace(/(["\\$`])/g, "\\$1")}"`;
}

function quoteShellArgIfNeeded(value) {
  const text = String(value);
  if (/^[A-Za-z0-9._@%+=:,/-]+$/.test(text)) return text;
  return quoteShellArg(text);
}

function parseCliArgs(argv) {
  let mode = "all";
  let timeoutMs = 1_860_000; // 31 min safety ceiling (slightly above 30 min async default)
  let timeoutMsExplicit = false;
  let jobsDir = DEFAULT_JOBS_DIR;
  let jobsDirExplicit = false;
  const jobIds = [];

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--any") {
      mode = "any";
    } else if (a === "--all") {
      mode = "all";
    } else if (a === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Math.max(500, Number(argv[i + 1]) || timeoutMs);
      timeoutMsExplicit = true;
      i += 1;
    } else if (a === "--jobs-dir" && argv[i + 1]) {
      jobsDir = path.resolve(argv[i + 1]);
      jobsDirExplicit = true;
      i += 1;
    } else if (a === "-h" || a === "--help") {
      process.stdout.write(
        "Usage: node wait-job.mjs [--all|--any] [--timeout-ms <ms>] [--jobs-dir <dir>] <jobId...>\n"
      );
      process.exit(0);
    } else if (!a.startsWith("-")) {
      jobIds.push(a);
    }
  }

  return { mode, timeoutMs, timeoutMsExplicit, jobsDir, jobsDirExplicit, jobIds };
}

/**
 * Owner-liveness rule, kept identical to `isPidAlive` in index.mjs: a missing,
 * non-integer, or non-positive pid is NEVER a live owner (`false`), and a pid
 * that fails `process.kill(pid, 0)` is dead unless the error is `EPERM` (the
 * process exists but belongs to another user).
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readJobRecord(jobsDir, jobId) {
  if (!/^job-[a-z0-9-]+$/i.test(jobId)) {
    return {
      jobId,
      status: "failed",
      error: `Invalid jobId format: ${jobId}`,
      errorInfo: { errorKind: "invalid_job_id", retryable: false, reportBeforeFallback: false },
    };
  }
  const filePath = path.join(jobsDir, `${jobId}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    // A non-terminal record whose owner is not provably alive (missing/invalid
    // pid, or ESRCH) is a dead owner. Settle it as `failed` exactly like the
    // MCP server's `loadFromDisk` so `wait-job` and `job_status` agree.
    if (
      (data.status === "running" || data.status === "cancelling") &&
      data.pid !== process.pid &&
      !isPidAlive(data.pid)
    ) {
      return {
        ...data,
        status: "failed",
        error: `MCP orchestrator process (pid=${data.pid}) exited before job completed.`,
        errorInfo: {
          errorKind: "mcp_server_exited",
          backend: "orchestrator",
          retryable: false,
          reportBeforeFallback: true,
        },
      };
    }
    return data;
  } catch {
    return null;
  }
}

function summarizeJob(data) {
  const end = data.finishedAt || Date.now();
  const res = data.result || null;
  const summary = {
    jobId: data.jobId,
    tool: data.tool || null,
    status: data.status,
    elapsedMs: data.startedAt ? Math.max(0, end - data.startedAt) : null,
    taskId: data.meta?.taskId || undefined,
    model: data.meta?.model || res?.model || null,
    verdict: res?.parsedVerdict?.verdict || null,
    verdictConsistencyWarning: res?.verdictConsistencyWarning || undefined,
    changedFiles: Array.isArray(res?.scopeAudit?.changedFiles)
      ? res.scopeAudit.changedFiles.length
      : undefined,
    scopeViolations: Array.isArray(res?.scopeAudit?.violations)
      ? res.scopeAudit.violations.length
      : undefined,
    outputFile: res?.outputFile || undefined,
    taskSummary: res?.taskSummary || undefined,
    loopWarning: res?.loopWarning || data.errorInfo?.loopWarning || undefined,
    error: data.error || undefined,
    errorInfo: data.errorInfo || undefined,
  };
  return summary;
}

function safeNonNeg(value, fallback = 0) {
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Live summary for a still-running sibling job in `--any` mode, exposing the
 * persisted progress fields so the caller can decide whether to keep waiting.
 */
function summarizeRunningJob(data, now = Date.now()) {
  const p = data?.progress && typeof data.progress === "object" ? data.progress : {};
  const elapsedMs = data?.startedAt ? Math.max(0, now - data.startedAt) : null;
  const progress = {
    stage: typeof p.stage === "string" && p.stage ? p.stage : data?.status || "running",
    workerId: p.workerId ?? null,
    toolCallCount: safeNonNeg(p.toolCallCount, 0),
    thoughtChars: safeNonNeg(p.thoughtChars, 0),
    latestTool: p.latestTool ?? null,
    lastActivity: p.lastActivity ?? null,
    elapsedMs,
  };
  return {
    jobId: data.jobId,
    tool: data.tool || null,
    status: data.status,
    elapsedMs,
    taskId: data.meta?.taskId || undefined,
    model: data.meta?.model || null,
    progress,
    ...progress,
  };
}

const { mode, timeoutMs, timeoutMsExplicit, jobsDir, jobsDirExplicit, jobIds } =
  parseCliArgs(process.argv.slice(2));

if (jobIds.length === 0) {
  process.stderr.write("Error: at least one <jobId> is required.\n");
  process.exit(2);
}

fs.mkdirSync(jobsDir, { recursive: true });

let finished = false;
let watcher = null;
let pollTimer = null;
let deadlineTimer = null;
const startedAt = Date.now();

function done(payload, code = 0) {
  if (finished) return;
  finished = true;
  try {
    if (watcher) watcher.close();
  } catch {}
  if (pollTimer) clearInterval(pollTimer);
  if (deadlineTimer) clearTimeout(deadlineTimer);
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(code);
}

function evaluate() {
  if (finished) return;
  const records = new Map();
  let terminalCount = 0;
  let missingCount = 0;

  for (const id of jobIds) {
    const rec = readJobRecord(jobsDir, id);
    if (!rec) {
      missingCount += 1;
      continue;
    }
    records.set(id, rec);
    if (TERMINAL_STATES.has(rec.status)) {
      terminalCount += 1;
    }
  }

  // If jobs never appeared on disk after 10s, bail out instead of hanging forever
  if (missingCount === jobIds.length && Date.now() - startedAt > 10_000) {
    done(
      {
        event: "missing",
        mode,
        waitedMs: Date.now() - startedAt,
        missingJobIds: jobIds,
        hint: "Job file(s) not found in JOBS_DIR; verify jobId with job_list.",
      },
      1
    );
    return;
  }

  const ready = mode === "any" ? terminalCount >= 1 : terminalCount === jobIds.length;
  if (ready) {
    const now = Date.now();
    const pendingJobIds = [];
    const jobs = jobIds.map((id) => {
      const rec = records.get(id);
      if (!rec) {
        if (mode === "any") pendingJobIds.push(id);
        return { jobId: id, status: "running" };
      }
      if (mode === "any" && !TERMINAL_STATES.has(rec.status)) {
        pendingJobIds.push(id);
        return summarizeRunningJob(rec, now);
      }
      return summarizeJob(rec);
    });
    const payload = {
      event: "completed",
      mode,
      waitedMs: now - startedAt,
      jobs,
      hint: "Fetch full output via job_status(jobId, waitSeconds: 0) or inspect outputFile via read_file.",
    };
    if (mode === "any" && pendingJobIds.length > 0) {
      const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : "wait-job.mjs";
      payload.pendingJobIds = pendingJobIds;
      const waitParts = [`node ${quoteShellArg(scriptPath)}`];
      if (jobsDirExplicit || path.resolve(jobsDir) !== path.resolve(DEFAULT_JOBS_DIR)) {
        waitParts.push(`--jobs-dir ${quoteShellArg(jobsDir)}`);
      }
      if (timeoutMsExplicit) waitParts.push(`--timeout-ms ${timeoutMs}`);
      waitParts.push("--any", ...pendingJobIds.map(quoteShellArgIfNeeded));
      payload.nextWaitCommand = waitParts.join(" ");
      payload.hint =
        "Handle finished job(s) now; resume watching the still-running tracks with nextWaitCommand (or poll each pendingJobId via job_status).";
    }
    done(payload);
  }
}

try {
  watcher = fs.watch(jobsDir, (_eventType, fileName) => {
    if (!fileName) {
      evaluate();
      return;
    }
    const base = String(fileName);
    if (jobIds.some((id) => base === `${id}.json` || base.startsWith(`${id}.json`))) {
      evaluate();
    }
  });
  watcher.on("error", () => {});
} catch {}

// Low-frequency fallback check (also catches MCP PID exit when no file event fires)
pollTimer = setInterval(evaluate, 1500);
deadlineTimer = setTimeout(() => {
  const jobs = jobIds.map((id) => {
    const rec = readJobRecord(jobsDir, id);
    return rec ? summarizeJob(rec) : { jobId: id, status: "unknown" };
  });
  done(
    {
      event: "wait_timeout",
      mode,
      waitedMs: Date.now() - startedAt,
      jobs,
      hint: "Wait ceiling reached while job(s) still running. Check job_status or cancel via job_cancel.",
    },
    0
  );
}, timeoutMs);

process.on("SIGINT", () => done({ event: "interrupted", waitedMs: Date.now() - startedAt }, 130));
process.on("SIGTERM", () => done({ event: "terminated", waitedMs: Date.now() - startedAt }, 143));

// Immediate check in case job already completed before watcher started
evaluate();
