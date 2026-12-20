// Claude Code CLI pool: stream-json parsing, concurrency queueing, read-only
// and write-mode argument construction, forbidden-path deny overlays, resume,
// timeout/abort cancellation, and error handling. Uses temporary fake Node CLI
// scripts only — never spawns a real `claude` binary or touches the network.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  ClaudeCodePool,
  buildForbiddenDenyRules,
  extractClaudeUsage,
  parseClaudeStreamLine,
} from "../lib/cc-pool.mjs";
import {
  classifyBackendError,
  formatMcpErrorText,
  inferBackendFromTool,
} from "../lib/errors.mjs";

import { delay, makeTempDir } from "./helpers.mjs";

function writeFakeClaude(tmpDir, logFile, { name = "fake-claude.mjs" } = {}) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import { execFileSync, spawn as spawnChild } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const LOG_FILE = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);

function log(entry) {
  if (!LOG_FILE) return;
  fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + "\\n", "utf8");
}

if (args.includes("--version")) {
  log({ kind: "version", args });
  if (process.env.FAKE_CC_VERSION_FAIL === "1") {
    process.stderr.write("fake claude version failure\\n");
    process.exit(3);
  }
  process.stdout.write("1.2.3 (Claude Code)\\n");
  process.exit(0);
}

const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? String(args[pIdx + 1] ?? "") : "";
const settingsIdx = args.indexOf("--settings");
const settingsPath = settingsIdx !== -1 ? args[settingsIdx + 1] : null;
let settingsContent = null;
let settingsExisted = false;
if (settingsPath) {
  try {
    settingsExisted = fs.existsSync(settingsPath);
    settingsContent = settingsExisted ? fs.readFileSync(settingsPath, "utf8") : null;
  } catch {
    settingsExisted = false;
  }
}
let policyContent = null;
let policyExisted = false;
const policyPath = settingsPath ? path.join(path.dirname(settingsPath), "policy.json") : null;
if (policyPath) {
  try {
    policyExisted = fs.existsSync(policyPath);
    policyContent = policyExisted ? fs.readFileSync(policyPath, "utf8") : null;
  } catch {
    policyExisted = false;
  }
}
log({
  kind: "run",
  args,
  prompt,
  settingsPath,
  settingsExisted,
  settingsContent,
  policyPath,
  policyExisted,
  policyContent,
});

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (prompt.includes("HOOK_DENY")) {
  const settings = settingsContent ? JSON.parse(settingsContent) : {};
  const command = settings?.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command || null;
  const hookResult = { command, status: null, stderr: "", stdout: "" };
  if (command) {
    try {
      const payload = JSON.stringify({
        tool_name: "Write",
        tool_input: { file_path: "forbidden.js" },
        cwd: process.cwd(),
      });
      hookResult.stdout = execFileSync("/bin/sh", ["-c", command], {
        input: payload,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      hookResult.status = 0;
    } catch (err) {
      hookResult.status = typeof err.status === "number" ? err.status : 1;
      hookResult.stderr = String(err.stderr || "");
      hookResult.stdout = String(err.stdout || "");
    }
  }
  log({ kind: "hook-exec", ...hookResult });
}

if (prompt.includes("UTF8_SPLIT")) {
  const sessionId = "sess-utf8";
  const line =
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: "FINAL:中文回复完成",
      usage: { input_tokens: 3, output_tokens: 4 },
    }) + "\\n";
  const buf = Buffer.from(line, "utf8");
  const marker = Buffer.from("中", "utf8");
  const idx = buf.indexOf(marker);
  const splitAt = idx >= 0 ? idx + 1 : Math.floor(buf.length / 2);
  process.stdout.write(buf.subarray(0, splitAt));
  setTimeout(() => {
    process.stdout.write(buf.subarray(splitAt));
    process.exit(0);
  }, 20);
} else if (prompt.includes("ERRORS_ARRAY")) {
  emit({ type: "system", subtype: "init", session_id: "sess-errors", model: "claude-test-model" });
  emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: ["rate limit reached", 123, "   "],
    result: "",
    session_id: "sess-errors",
  });
  process.exit(0);
} else if (prompt.includes("NO_RESULT")) {
  emit({ type: "system", subtype: "init", session_id: "sess-noresult", model: "claude-test-model" });
  emit({
    type: "assistant",
    session_id: "sess-noresult",
    message: { model: "claude-test-model", content: [{ type: "text", text: "partial output" }] },
  });
  process.exit(0);
} else if (prompt.includes("ERROR_RESULT")) {
  emit({ type: "system", subtype: "init", session_id: "sess-error", model: "claude-test-model" });
  emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: "fake claude reported an error",
    session_id: "sess-error",
  });
  process.exit(0);
} else if (prompt.includes("EXIT_NONZERO")) {
  process.stderr.write("fake claude crashed hard\\n");
  process.exit(2);
} else if (prompt.includes("STUBBORN")) {
  process.on("SIGTERM", () => {
    log({ kind: "stubborn-sigterm-ignored", prompt });
  });
  log({ kind: "stubborn", prompt });
  setTimeout(() => process.exit(0), 600);
} else if (prompt.includes("HANG")) {
  log({ kind: "hang", prompt });
  setInterval(() => {}, 1000);
} else if (prompt.includes("GRANDCHILD_HOLD")) {
  // Keep stdout/stderr pipes open via a grandchild while the direct child exits.
  const gc = spawnChild(
    process.execPath,
    ["-e", "setTimeout(() => process.exit(0), 4000)"],
    { stdio: ["ignore", "inherit", "inherit"] }
  );
  log({ kind: "grandchild", pid: gc.pid });
  process.exit(0);
} else if (prompt.includes("_QUOTA_ERROR")) {
  const sessionId = "sess-account-quota";
  const message = prompt.includes("BILLING_QUOTA_ERROR")
    ? "billing hard limit reached"
    : prompt.includes("INSUFFICIENT_QUOTA_ERROR")
      ? "insufficient_quota"
      : "Account monthly budget exceeded";
  emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test-model" });
  emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    session_id: sessionId,
    result: message,
  });
  process.exit(0);
} else if (prompt.includes("BUDGET_TEXT_ERROR")) {
  const sessionId = "sess-budget-text";
  emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test-model" });
  emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    session_id: sessionId,
    result: "Reached maximum budget ($0.50)",
  });
  process.exit(0);
} else if (prompt.includes("CLI_BUDGET_ERROR")) {
  const sessionId = "sess-budget-cli";
  emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test-model" });
  emit({
    type: "result",
    subtype: "error_max_budget_usd",
    is_error: true,
    session_id: sessionId,
    result: "Reached maximum budget ($0.50)",
  });
  process.exit(0);
} else if (prompt.includes("EXPENSIVE_RESULT")) {
  const sessionId = "sess-expensive";
  emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test-model" });
  emit({
    type: "assistant",
    session_id: sessionId,
    message: {
      model: "claude-test-model",
      id: "msg-expensive-1",
      content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "src/app.js" } }],
    },
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: "EXPENSIVE DONE",
    usage: { input_tokens: 1, output_tokens: 1 },
    total_cost_usd: 0.42,
  });
  process.exit(0);
} else if (prompt.includes("MULTI_TURN")) {
  const sessionId = "sess-multi";
  emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test-model" });
  for (let n = 1; n <= 3; n += 1) {
    emit({
      type: "assistant",
      session_id: sessionId,
      message: {
        model: "claude-test-model",
        id: "msg-" + n,
        content: [{ type: "tool_use", id: "tool-" + n, name: "Read", input: { file_path: "src/app.js" } }],
      },
    });
    emit({
      type: "user",
      session_id: sessionId,
      message: {
        content: [{ type: "tool_result", tool_use_id: "tool-" + n, is_error: false, content: "ok" }],
      },
    });
  }
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: "MULTI DONE",
  });
  process.exit(0);
} else if (prompt.includes("TOOL_ERRORS_RESET")) {
  const sessionId = "sess-toolerr-reset";
  emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test-model" });
  const results = [true, false, true];
  for (let n = 0; n < results.length; n += 1) {
    emit({
      type: "assistant",
      session_id: sessionId,
      message: {
        model: "claude-test-model",
        content: [{ type: "tool_use", id: "tool-" + n, name: "Read", input: { file_path: "src/app.js" } }],
      },
    });
    emit({
      type: "user",
      session_id: sessionId,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool-" + n,
            is_error: results[n],
            content: results[n] ? "failed" : "ok",
          },
        ],
      },
    });
  }
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: "RESET DONE",
  });
  process.exit(0);
} else if (prompt.includes("TOOL_ERRORS")) {
  const sessionId = "sess-toolerr";
  emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test-model" });
  for (let n = 0; n < 3; n += 1) {
    emit({
      type: "assistant",
      session_id: sessionId,
      message: {
        model: "claude-test-model",
        content: [{ type: "tool_use", id: "tool-" + n, name: "Read", input: { file_path: "src/app.js" } }],
      },
    });
    emit({
      type: "user",
      session_id: sessionId,
      message: {
        content: [{ type: "tool_result", tool_use_id: "tool-" + n, is_error: true, content: "failed" }],
      },
    });
  }
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: "TOOL ERRORS DONE",
  });
  process.exit(0);
} else {
  const sleepMatch = /SLEEP:(\\d+)/.exec(prompt);
  const sleepMs = sleepMatch ? Number(sleepMatch[1]) : 0;
  const finish = () => {
    const sessionId = "sess-1";
    emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test-model" });
    emit({
      type: "assistant",
      session_id: sessionId,
      message: {
        model: "claude-test-model",
        content: prompt.includes("STRUCTURED_ONLY") ? [
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "src/app.js" } },
        ] : [
          { type: "thinking", thinking: "deliberating" },
          { type: "text", text: "Working on it. " },
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "src/app.js" } },
        ],
      },
    });
    emit({
      type: "user",
      session_id: sessionId,
      message: {
        content: [{ type: "tool_result", tool_use_id: "tool-1", is_error: false, content: "ok" }],
      },
    });
    emit({
      type: "assistant",
      session_id: sessionId,
      message: {
        model: "claude-test-model",
        content: prompt.includes("STRUCTURED_ONLY") ? [] : [{ type: "text", text: "Done." }],
      },
    });
    const resultEvent = {
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: "FINAL:" + prompt,
      usage: {
        input_tokens: 11,
        cache_read_input_tokens: 7,
        output_tokens: 23,
        output_tokens_details: { thinking_tokens: 5 },
      },
      modelUsage: { "claude-test-model": { thinkingTokens: 99 } },
      total_cost_usd: 0.0123,
    };
    if (prompt.includes("STRUCTURED_ONLY")) {
      resultEvent.result = "";
      resultEvent.structured_output = { verdict: "ACCEPTED", summary: "structured only" };
    }
    emit(resultEvent);
    process.exit(0);
  };
  if (sleepMs > 0) setTimeout(finish, sleepMs);
  else finish();
}
`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function makePool(tmpDir, script, options = {}) {
  const { env, ...rest } = options;
  return new ClaudeCodePool({
    claudeBin: script,
    spawnImpl: (bin, args, spawnOptions) =>
      spawn(process.execPath, [script, ...args], spawnOptions),
    env: { ...process.env, ...(env || {}) },
    ...rest,
  });
}

function readLog(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test("buildForbiddenDenyRules normalizes, dedupes, skips empties, and emits Edit/Write rules", () => {
  assert.deepEqual(buildForbiddenDenyRules(), []);
  assert.deepEqual(buildForbiddenDenyRules([]), []);
  assert.deepEqual(
    buildForbiddenDenyRules([
      "tests/**",
      "  tests\\**  ",
      ".env",
      "",
      "   ",
      null,
      undefined,
      42,
      "tests/**",
      "secrets\\keys.txt",
    ]),
    [
      "Edit(tests/**)",
      "Write(tests/**)",
      "Edit(.env)",
      "Write(.env)",
      "Edit(secrets/keys.txt)",
      "Write(secrets/keys.txt)",
    ]
  );
  // Single string input is supported and normalized.
  assert.deepEqual(buildForbiddenDenyRules("a\\b"), ["Edit(a/b)", "Write(a/b)"]);
});

test("parseClaudeStreamLine accepts JSON objects and rejects blank, garbage, and arrays", () => {
  assert.deepEqual(parseClaudeStreamLine('{"type":"result","ok":true}'), {
    type: "result",
    ok: true,
  });
  assert.deepEqual(parseClaudeStreamLine('  {"a":1}  '), { a: 1 });
  assert.equal(parseClaudeStreamLine(""), null);
  assert.equal(parseClaudeStreamLine("   \t "), null);
  assert.equal(parseClaudeStreamLine("not json at all"), null);
  assert.equal(parseClaudeStreamLine('{"truncated":'), null);
  assert.equal(parseClaudeStreamLine("[1,2,3]"), null);
  assert.equal(parseClaudeStreamLine('"just a string"'), null);
  assert.equal(parseClaudeStreamLine("null"), null);
  assert.equal(parseClaudeStreamLine(undefined), null);
});

test("extractClaudeUsage extracts token metrics, thinking fallbacks, and total cost", () => {
  const full = extractClaudeUsage({
    usage: {
      input_tokens: 100,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 25,
      output_tokens: 55,
      output_tokens_details: { thinking_tokens: 12 },
    },
    total_cost_usd: 0.25,
  });
  assert.deepEqual(full, {
    inputTokens: 165,
    uncachedInputTokens: 100,
    cachedInputTokens: 40,
    cacheCreationInputTokens: 25,
    outputTokens: 55,
    thinkingTokens: 12,
    costUsd: 0.25,
  });

  // modelUsage[].thinkingTokens fallback when output_tokens_details is absent.
  const modelFallback = extractClaudeUsage({
    usage: {
      input_tokens: 5,
      cached_input_tokens: 2,
      cacheCreationInputTokens: 3,
      output_tokens: 9,
    },
    modelUsage: {
      "model-a": { thinkingTokens: 7 },
      "model-b": { thinkingTokens: 3 },
      broken: null,
    },
    total_cost_usd: 0.5,
  });
  assert.equal(modelFallback.thinkingTokens, 10);
  assert.equal(modelFallback.inputTokens, 10);
  assert.equal(modelFallback.uncachedInputTokens, 5);
  assert.equal(modelFallback.cachedInputTokens, 2);
  assert.equal(modelFallback.cacheCreationInputTokens, 3);
  assert.equal(modelFallback.outputTokens, 9);
  assert.equal(modelFallback.costUsd, 0.5);

  // Missing / malformed inputs degrade to zeros and null cost.
  assert.deepEqual(extractClaudeUsage(null), {
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    costUsd: null,
  });
  assert.deepEqual(extractClaudeUsage({ usage: { input_tokens: -3, output_tokens: "abc" } }), {
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    costUsd: null,
  });
});

test("ClaudeCodePool.probeVersion succeeds and reports clean errors for non-zero exit and missing binary", async () => {
  const tmp = makeTempDir("trihelm-cc-probe-");
  try {
    const logFile = path.join(tmp, "probe.log");
    const script = writeFakeClaude(tmp, logFile);

    const okPool = makePool(tmp, script);
    const ok = await okPool.probeVersion();
    assert.equal(ok.ok, true);
    assert.equal(ok.version, "1.2.3 (Claude Code)");
    assert.equal(ok.error, null);

    const failPool = makePool(tmp, script, { env: { FAKE_CC_VERSION_FAIL: "1" } });
    const failed = await failPool.probeVersion();
    assert.equal(failed.ok, false);
    assert.match(failed.error, /exited with code 3/);
    assert.match(failed.error, /fake claude version failure/);

    // Missing binary uses the real spawn path with a nonexistent executable.
    const missingPool = new ClaudeCodePool({
      claudeBin: path.join(tmp, "definitely-missing-claude-bin"),
    });
    const missing = await missingPool.probeVersion({ timeoutMs: 5_000 });
    assert.equal(missing.ok, false);
    assert.ok(missing.error && missing.error.length > 0);
    assert.match(missing.error, /ENOENT|no such file/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool enforces maxConcurrency 2 with FIFO completion and queueWaitMs >= 0", async () => {
  const tmp = makeTempDir("trihelm-cc-queue-");
  try {
    const logFile = path.join(tmp, "queue.log");
    const script = writeFakeClaude(tmp, logFile);
    let active = 0;
    let maxActive = 0;
    const startOrder = [];
    const endOrder = [];
    const pool = new ClaudeCodePool({
      claudeBin: script,
      maxConcurrency: 2,
      spawnImpl: (bin, args, spawnOptions) => {
        const prompt = args[args.indexOf("-p") + 1];
        const tag = /TAG:(\w+)/.exec(prompt)?.[1] || prompt;
        const child = spawn(process.execPath, [script, ...args], spawnOptions);
        active += 1;
        maxActive = Math.max(maxActive, active);
        startOrder.push(tag);
        child.on("close", () => {
          active -= 1;
          endOrder.push(tag);
        });
        return child;
      },
    });

    const results = await Promise.all([
      pool.runTurn({ prompt: "TAG:A SLEEP:180" }),
      pool.runTurn({ prompt: "TAG:B SLEEP:180" }),
      pool.runTurn({ prompt: "TAG:C SLEEP:20" }),
    ]);

    assert.equal(maxActive, 2, "never more than 2 children run simultaneously");
    assert.equal(active, 0);
    assert.equal(startOrder[0], "A");
    assert.equal(startOrder[1], "B");
    assert.equal(startOrder[2], "C", "queued third turn starts only after a slot frees");
    assert.equal(endOrder[2], "C");
    // FIFO completion: C was queued and must complete after at least one of A/B.
    assert.ok(results[2].queueWaitMs >= 0);
    assert.ok(results[0].queueWaitMs >= 0);
    assert.ok(results[1].queueWaitMs >= 0);
    assert.ok(
      results[2].queueWaitMs > 0 || endOrder.indexOf("C") >= 2,
      "queued turn reports a non-negative wait and completes last"
    );
    assert.match(results[0].response, /TAG:A/);
    assert.match(results[1].response, /TAG:B/);
    assert.match(results[2].response, /TAG:C/);

    const stats = pool.getPoolStats();
    assert.equal(stats.maxConcurrency, 2);
    assert.equal(stats.busyWorkers, 0);
    assert.equal(stats.queuedWaiters, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool parses stream-json, emits onProgress, forwards --resume, and extracts exact usage", async () => {
  const tmp = makeTempDir("trihelm-cc-stream-");
  try {
    const logFile = path.join(tmp, "stream.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    const progress = [];
    const first = await pool.runTurn({
      prompt: "TAG:first",
      onProgress: (event) => progress.push(event),
    });

    assert.equal(first.backend, "cc-cli");
    assert.equal(first.sessionId, "sess-1");
    assert.equal(first.createdNew, true);
    assert.equal(first.activeModel, "claude-test-model");
    assert.equal(first.permissionPolicy, "read_only");
    assert.equal(first.response, "FINAL:TAG:first");
    assert.equal(first.toolCalls.length, 1);
    assert.equal(first.toolCalls[0].name, "Read");
    assert.equal(first.toolCalls[0].status, "completed");
    assert.deepEqual(first.usage, {
      inputTokens: 18,
      uncachedInputTokens: 11,
      cachedInputTokens: 7,
      cacheCreationInputTokens: 0,
      outputTokens: 23,
      thinkingTokens: 5,
      costUsd: 0.0123,
    });

    assert.ok(progress.length > 0, "onProgress was invoked");
    const last = progress[progress.length - 1];
    assert.equal(last.sessionId, "sess-1");
    assert.equal(last.activeModel, "claude-test-model");
    assert.equal(last.toolCallCount, 1);
    assert.equal(last.latestTool, "Read");
    assert.ok(last.thoughtChars > 0, "thinking block chars are counted");
    assert.ok(progress.some((event) => event.stage === "starting"));
    assert.ok(progress.some((event) => event.stage === "running"));

    const second = await pool.runTurn({ prompt: "TAG:second", sessionId: "sess-1" });
    assert.equal(second.createdNew, false);
    assert.equal(second.sessionId, "sess-1");

    const runLogs = readLog(logFile).filter((entry) => entry.kind === "run");
    assert.equal(runLogs.length, 2);
    assert.ok(runLogs[0].args.includes("--output-format"));
    assert.ok(runLogs[0].args.includes("stream-json"));
    assert.ok(!runLogs[0].args.includes("--resume"));
    const resumeIdx = runLogs[1].args.indexOf("--resume");
    assert.ok(resumeIdx !== -1, "--resume forwarded on follow-up turn");
    assert.equal(runLogs[1].args[resumeIdx + 1], "sess-1");
    assert.equal(pool.getPoolStats().boundSessions, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool read-only mode, outputSchema, structured_output fallback, and isolateMcp args", async () => {
  const tmp = makeTempDir("trihelm-cc-args-");
  try {
    const logFile = path.join(tmp, "args.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    const schema = {
      type: "object",
      properties: { verdict: { type: "string" } },
      required: ["verdict"],
      additionalProperties: false,
    };

    const readOnly = await pool.runTurn({
      prompt: "TAG:readonly",
      outputSchema: schema,
    });
    assert.deepEqual(readOnly.structuredOutput, null);
    assert.equal(readOnly.response, "FINAL:TAG:readonly");

    const structured = await pool.runTurn({
      prompt: "TAG:STRUCTURED_ONLY",
      outputSchema: schema,
    });
    assert.deepEqual(structured.structuredOutput, {
      verdict: "ACCEPTED",
      summary: "structured only",
    });
    assert.equal(structured.response, JSON.stringify(structured.structuredOutput));

    const explicitNoIsolate = await pool.runTurn({
      prompt: "TAG:no-mcp-isolation",
      isolateMcp: false,
      forbiddenPaths: ["secret/**"],
    });
    assert.equal(explicitNoIsolate.response, "FINAL:TAG:no-mcp-isolation");

    const logs = readLog(logFile).filter((entry) => entry.kind === "run");
    assert.equal(logs.length, 3);

    const args = logs[0].args;
    const toolsIdx = args.indexOf("--tools");
    assert.ok(toolsIdx !== -1, "--tools passed in read-only mode");
    assert.equal(args[toolsIdx + 1], "Read,Grep,Glob");
    const settingsIdx = args.indexOf("--settings");
    assert.ok(settingsIdx !== -1, "read-only mode always passes --settings to disable hooks");
    assert.equal(logs[0].settingsExisted, true, "read-only settings file exists during execution");
    assert.deepEqual(JSON.parse(logs[0].settingsContent), { disableAllHooks: true });
    assert.equal(fs.existsSync(logs[0].settingsPath), false, "read-only settings file removed");
    const schemaIdx = args.indexOf("--json-schema");
    assert.ok(schemaIdx !== -1, "--json-schema passed");
    assert.deepEqual(JSON.parse(args[schemaIdx + 1]), schema);
    const mcpIdx = args.indexOf("--mcp-config");
    assert.ok(args.includes("--strict-mcp-config"), "read-only isolates MCP by default");
    assert.equal(args[mcpIdx + 1], '{"mcpServers":{}}');
    const permIdx = args.indexOf("--permission-mode");
    assert.equal(args[permIdx + 1], "bypassPermissions");

    // Second read-only turn without isolateMcp also isolates MCP by default
    // and disables hooks.
    const args2 = logs[1].args;
    assert.ok(args2.includes("--strict-mcp-config"));
    assert.ok(args2.includes("--mcp-config"));
    assert.ok(args2.includes("--settings"));
    assert.deepEqual(JSON.parse(logs[1].settingsContent), { disableAllHooks: true });
    assert.ok(args2.includes("--tools"));

    // Explicit isolateMcp: false opts out of MCP isolation, while hooks stay
    // disabled and forbiddenPaths still produce deny rules.
    const args3 = logs[2].args;
    assert.ok(!args3.includes("--strict-mcp-config"));
    assert.ok(!args3.includes("--mcp-config"));
    assert.ok(args3.includes("--settings"));
    assert.deepEqual(JSON.parse(logs[2].settingsContent), {
      disableAllHooks: true,
      permissions: { deny: ["Edit(secret/**)", "Write(secret/**)"] },
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool write mode with forbiddenPaths writes a temporary deny settings file and cleans it up", async () => {
  const tmp = makeTempDir("trihelm-cc-deny-");
  try {
    const logFile = path.join(tmp, "deny.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    const result = await pool.runTurn({
      prompt: "TAG:write",
      permissionPolicy: "allow_all",
      forbiddenPaths: ["tests/**", ".env"],
    });
    assert.equal(result.permissionPolicy, "allow_all");

    const logs = readLog(logFile).filter((entry) => entry.kind === "run");
    assert.equal(logs.length, 1);
    const entry = logs[0];
    const settingsIdx = entry.args.indexOf("--settings");
    assert.ok(settingsIdx !== -1, "write mode with forbidden paths passes --settings");
    assert.ok(!entry.args.includes("--tools"), "write mode does not restrict tools");
    const permIdx = entry.args.indexOf("--permission-mode");
    assert.equal(entry.args[permIdx + 1], "bypassPermissions");

    // The fake CLI observed the settings file while running.
    assert.equal(entry.settingsExisted, true, "settings file exists during execution");
    assert.ok(entry.settingsPath);
    const settings = JSON.parse(entry.settingsContent);
    assert.deepEqual(settings.permissions, {
      deny: [
        "Edit(tests/**)",
        "Write(tests/**)",
        "Edit(.env)",
        "Write(.env)",
        "Read(.env)",
        "Read(.env.*)",
        "Read(**/.env)",
        "Read(**/.env.*)",
      ],
    });
    assert.equal(settings.hooks?.PreToolUse?.length, 1, "write mode injects the PreToolUse scope hook");

    // Temporary directory is deleted after completion.
    assert.equal(fs.existsSync(entry.settingsPath), false, "settings file removed");
    assert.equal(fs.existsSync(path.dirname(entry.settingsPath)), false, "temp dir removed");

    // allow_all without forbiddenPaths still denies reading sensitive files
    // by default.
    const noForbidden = await pool.runTurn({
      prompt: "TAG:write-nodeny",
      permissionPolicy: "allow_all",
      forbiddenPaths: [],
    });
    assert.equal(noForbidden.permissionPolicy, "allow_all");
    const logs2 = readLog(logFile).filter((entry) => entry.kind === "run");
    assert.equal(logs2.length, 2);
    const settingsIdx2 = logs2[1].args.indexOf("--settings");
    assert.ok(settingsIdx2 !== -1);
    assert.deepEqual(JSON.parse(logs2[1].settingsContent).permissions, {
      deny: ["Read(.env)", "Read(.env.*)", "Read(**/.env)", "Read(**/.env.*)"],
    });
    assert.equal(
      JSON.parse(logs2[1].settingsContent).hooks?.PreToolUse?.length,
      1,
      "sensitive-read deny rules still pair with the scope hook"
    );
    assert.equal(fs.existsSync(logs2[1].settingsPath), false);

    // allowSensitiveFiles: true with no forbiddenPaths needs no settings file.
    const sensitiveAllowed = await pool.runTurn({
      prompt: "TAG:write-sensitive",
      permissionPolicy: "allow_all",
      forbiddenPaths: [],
      allowSensitiveFiles: true,
    });
    assert.equal(sensitiveAllowed.permissionPolicy, "allow_all");
    const logs3 = readLog(logFile).filter((entry) => entry.kind === "run");
    assert.equal(logs3.length, 3);
    assert.ok(!logs3[2].args.includes("--settings"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool timeout and external AbortController reject cleanly and release slots", async () => {
  const tmp = makeTempDir("trihelm-cc-cancel-");
  try {
    const logFile = path.join(tmp, "cancel.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script, { maxConcurrency: 2 });

    await assert.rejects(
      () => pool.runTurn({ prompt: "HANG timeout", timeoutMs: 150 }),
      (err) => {
        assert.match(err.message, /timed out after 150ms/);
        assert.equal(err.code, "CC_TIMEOUT");
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0, "timeout releases the worker slot");

    const controller = new AbortController();
    const pending = pool.runTurn({
      prompt: "HANG abort",
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 80);
    await assert.rejects(
      () => pending,
      (err) => {
        assert.equal(err.name, "AbortError");
        assert.match(err.message, /aborted/i);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0, "abort releases the worker slot");

    // Already-aborted signal rejects without spawning.
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:never", signal: preAborted.signal }),
      (err) => {
        assert.equal(err.name, "AbortError");
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0);

    // Slot is reusable after cancellations.
    const healthy = await pool.runTurn({ prompt: "TAG:healthy" });
    assert.match(healthy.response, /FINAL:TAG:healthy/);
    assert.equal(pool.getPoolStats().busyWorkers, 0);
    await delay(50);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool rejects is_error result events and non-zero exits with descriptive errors", async () => {
  const tmp = makeTempDir("trihelm-cc-errors-");
  try {
    const logFile = path.join(tmp, "errors.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:ERROR_RESULT" }),
      (err) => {
        assert.match(err.message, /Claude Code reported an error/);
        assert.match(err.message, /fake claude reported an error/);
        assert.match(err.message, /error_during_execution/);
        assert.match(err.result, /fake claude reported an error/);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0);

    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:EXIT_NONZERO" }),
      (err) => {
        assert.match(err.message, /exited with code 2/);
        assert.match(err.message, /fake claude crashed hard/);
        assert.match(err.stderr, /fake claude crashed hard/);
        assert.equal(err.exitCode, 2);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool closeSession and dispose work cleanly", async () => {
  const tmp = makeTempDir("trihelm-cc-lifecycle-");
  try {
    const logFile = path.join(tmp, "lifecycle.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script, { maxConcurrency: 1 });

    const turn = await pool.runTurn({ prompt: "TAG:life" });
    assert.equal(turn.sessionId, "sess-1");
    assert.equal(pool.getPoolStats().boundSessions, 1);

    const closed = await pool.closeSession("sess-1");
    assert.deepEqual(closed, { closed: true, sessionId: "sess-1" });
    assert.deepEqual(await pool.closeSession("sess-1"), { closed: false, sessionId: "sess-1" });
    assert.deepEqual(await pool.closeSession(null), { closed: false, sessionId: null });
    assert.equal(pool.getPoolStats().boundSessions, 0);

    // Dispose with an active child kills it and rejects queued waiters.
    const hanging = pool.runTurn({ prompt: "HANG dispose", timeoutMs: 30_000 });
    const queuedController = new AbortController();
    const queued = pool.runTurn({
      prompt: "TAG:queued",
      signal: queuedController.signal,
      timeoutMs: 30_000,
    });
    const hangingRejection = assert.rejects(() => hanging, (err) => {
      assert.ok(err, "active turn rejects on dispose");
      return true;
    });
    const queuedRejection = assert.rejects(
      () => queued,
      (err) => {
        assert.equal(err.code, "CC_POOL_DISPOSED");
        return true;
      }
    );
    await delay(80);
    assert.equal(pool.getPoolStats().busyWorkers, 1);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);

    const disposeDone = pool.dispose();
    assert.equal(typeof disposeDone?.then, "function", "dispose returns a promise");
    await Promise.all([hangingRejection, queuedRejection, disposeDone]);
    assert.equal(pool.getPoolStats().busyWorkers, 0);
    assert.equal(pool.getPoolStats().queuedWaiters, 0);
    assert.equal(pool.getPoolStats().boundSessions, 0);

    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:after-dispose" }),
      (err) => {
        assert.equal(err.code, "CC_POOL_DISPOSED");
        return true;
      }
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool waits for child exit before releasing slot and deleting temp settings dir", async () => {
  const tmp = makeTempDir("trihelm-cc-wait-exit-");
  try {
    const logFile = path.join(tmp, "wait.log");
    const script = writeFakeClaude(tmp, logFile);
    const events = [];
    const settingsByPrompt = new Map();
    const closeAtByPrompt = new Map();
    let active = 0;
    let maxActive = 0;
    const pool = new ClaudeCodePool({
      claudeBin: script,
      maxConcurrency: 1,
      killGraceMs: 2_000,
      env: { ...process.env },
      spawnImpl: (bin, args, spawnOptions) => {
        const prompt = args[args.indexOf("-p") + 1];
        const settingsIdx = args.indexOf("--settings");
        if (settingsIdx !== -1) settingsByPrompt.set(prompt, args[settingsIdx + 1]);
        const child = spawn(process.execPath, [script, ...args], spawnOptions);
        events.push({ kind: "spawn", prompt, at: Date.now() });
        active += 1;
        maxActive = Math.max(maxActive, active);
        child.on("close", () => {
          active -= 1;
          const at = Date.now();
          closeAtByPrompt.set(prompt, at);
          events.push({ kind: "close", prompt, at });
        });
        return child;
      },
    });

    // Timeout: STUBBORN ignores SIGTERM and self-exits at ~600ms, so the
    // turn must not reject or free its slot before the child actually closes.
    const first = pool.runTurn({ prompt: "STUBBORN timeout", timeoutMs: 300 });
    const second = pool.runTurn({ prompt: "TAG:second", timeoutMs: 5_000 });
    let rejectAt = null;
    const firstRejection = assert.rejects(
      () => first,
      (err) => {
        rejectAt = Date.now();
        assert.equal(err.code, "CC_TIMEOUT");
        assert.match(err.message, /timed out after 300ms/);
        return true;
      }
    );
    await delay(450);
    assert.equal(
      events.filter((event) => event.kind === "spawn").length,
      1,
      "second turn does not spawn while the first child is still alive"
    );
    const settingsPath = settingsByPrompt.get("STUBBORN timeout");
    assert.ok(settingsPath, "read-only turn wrote a temp settings file");
    assert.equal(
      fs.existsSync(path.dirname(settingsPath)),
      true,
      "temp settings dir survives until the child exits"
    );
    await firstRejection;
    const firstCloseAt = closeAtByPrompt.get("STUBBORN timeout");
    assert.ok(firstCloseAt !== null && firstCloseAt !== undefined);
    assert.ok(rejectAt >= firstCloseAt, "timeout rejects only after the child closes");
    assert.equal(
      fs.existsSync(path.dirname(settingsPath)),
      false,
      "temp settings dir removed after child exit"
    );
    const secondResult = await second;
    assert.match(secondResult.response, /TAG:second/);
    assert.equal(maxActive, 1, "never more than one child at a time");
    const secondSpawn = events.find(
      (event) => event.kind === "spawn" && event.prompt.includes("TAG:second")
    );
    assert.ok(secondSpawn && secondSpawn.at >= firstCloseAt, "second spawn happens after first child exit");

    // Abort follows the same wait-for-exit contract.
    const controller = new AbortController();
    const abortTurn = pool.runTurn({
      prompt: "STUBBORN abort",
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    let abortRejectAt = null;
    const abortRejection = assert.rejects(
      () => abortTurn,
      (err) => {
        abortRejectAt = Date.now();
        assert.equal(err.name, "AbortError");
        return true;
      }
    );
    // Wait until the stubborn child has installed its SIGTERM handler before
    // aborting, so the kill signal is actually ignored rather than racing startup.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (readLog(logFile).some((entry) => entry.kind === "stubborn" && entry.prompt === "STUBBORN abort")) break;
      await delay(10);
    }
    controller.abort();
    await delay(200);
    const abortSettingsPath = settingsByPrompt.get("STUBBORN abort");
    assert.ok(abortSettingsPath);
    assert.equal(
      fs.existsSync(path.dirname(abortSettingsPath)),
      true,
      "aborted turn keeps temp dir while child is still alive"
    );
    await abortRejection;
    const abortCloseAt = closeAtByPrompt.get("STUBBORN abort");
    assert.ok(abortCloseAt !== null && abortCloseAt !== undefined);
    assert.ok(abortRejectAt >= abortCloseAt, "abort rejects only after the child closes");
    assert.equal(fs.existsSync(path.dirname(abortSettingsPath)), false);
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool enforces deadlineAt while queued and skips onBeforeExecute for expired/aborted turns", async () => {
  const tmp = makeTempDir("trihelm-cc-deadline-");
  try {
    const logFile = path.join(tmp, "deadline.log");
    const script = writeFakeClaude(tmp, logFile);
    const spawnedPrompts = [];
    const hookCalls = [];
    const pool = new ClaudeCodePool({
      claudeBin: script,
      maxConcurrency: 1,
      env: { ...process.env },
      spawnImpl: (bin, args, spawnOptions) => {
        const prompt = args[args.indexOf("-p") + 1];
        spawnedPrompts.push(prompt);
        return spawn(process.execPath, [script, ...args], spawnOptions);
      },
    });

    const blocker = pool.runTurn({ prompt: "SLEEP:300", timeoutMs: 5_000 });
    const expired = pool.runTurn({
      prompt: "TAG:expired",
      deadlineAt: Date.now() + 60,
      timeoutMs: 5_000,
      onBeforeExecute: () => hookCalls.push("expired"),
    });
    const queuedController = new AbortController();
    const aborted = pool.runTurn({
      prompt: "TAG:aborted",
      timeoutMs: 5_000,
      signal: queuedController.signal,
      onBeforeExecute: () => hookCalls.push("aborted"),
    });
    const expiredRejection = assert.rejects(
      () => expired,
      (err) => {
        assert.equal(err.code, "CC_TIMEOUT");
        assert.match(err.message, /timed out/i);
        return true;
      }
    );
    const abortedRejection = assert.rejects(
      () => aborted,
      (err) => {
        assert.equal(err.name, "AbortError");
        return true;
      }
    );
    setTimeout(() => queuedController.abort(), 40);
    await expiredRejection;
    await abortedRejection;
    await assert.rejects(
      () =>
        pool.runTurn({
          prompt: "TAG:past-deadline",
          deadlineAt: Date.now() - 10,
          onBeforeExecute: () => hookCalls.push("past"),
        }),
      (err) => {
        assert.equal(err.code, "CC_TIMEOUT");
        return true;
      }
    );
    assert.deepEqual(hookCalls, [], "onBeforeExecute never runs for queue-expired/aborted turns");

    const blockerResult = await blocker;
    assert.match(blockerResult.response, /SLEEP:300/);
    assert.deepEqual(spawnedPrompts, ["SLEEP:300"], "expired/aborted queued turns never spawn");
    assert.equal(pool.getPoolStats().busyWorkers, 0);
    assert.equal(pool.getPoolStats().queuedWaiters, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool runs onBeforeExecute after admission and before spawn; hook failures clean up", async () => {
  const tmp = makeTempDir("trihelm-cc-hook-");
  try {
    const logFile = path.join(tmp, "hook.log");
    const script = writeFakeClaude(tmp, logFile);
    const events = [];
    let spawnCount = 0;
    const pool = new ClaudeCodePool({
      claudeBin: script,
      maxConcurrency: 1,
      env: { ...process.env },
      spawnImpl: (bin, args, spawnOptions) => {
        const prompt = args[args.indexOf("-p") + 1];
        events.push(`spawn:${prompt}`);
        spawnCount += 1;
        return spawn(process.execPath, [script, ...args], spawnOptions);
      },
    });

    const first = pool.runTurn({ prompt: "SLEEP:120" });
    const second = pool.runTurn({
      prompt: "TAG:hooked",
      onBeforeExecute: () => {
        events.push("hook");
      },
    });
    await Promise.all([first, second]);
    assert.deepEqual(events, ["spawn:SLEEP:120", "hook", "spawn:TAG:hooked"]);

    const before = spawnCount;
    await assert.rejects(
      () =>
        pool.runTurn({
          prompt: "TAG:hook-throws",
          onBeforeExecute: () => {
            throw new Error("snapshot failed");
          },
        }),
      /snapshot failed/
    );
    assert.equal(spawnCount, before, "hook failure does not spawn a child");
    assert.equal(pool.getPoolStats().busyWorkers, 0);
    assert.equal(pool.getPoolStats().queuedWaiters, 0);
    const healthy = await pool.runTurn({ prompt: "TAG:after-hook-error" });
    assert.match(healthy.response, /TAG:after-hook-error/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool decodes split multibyte UTF-8 chunks and rejects clean exits without a result event", async () => {
  const tmp = makeTempDir("trihelm-cc-utf8-");
  try {
    const logFile = path.join(tmp, "utf8.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    const split = await pool.runTurn({ prompt: "TAG:UTF8_SPLIT" });
    assert.equal(split.response, "FINAL:中文回复完成");
    assert.ok(!split.response.includes("\uFFFD"), "no replacement characters from split UTF-8");

    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:NO_RESULT" }),
      (err) => {
        assert.match(err.message, /Claude Code exited cleanly without a terminal result event/);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool preserves result.errors[] diagnostics on is_error results", async () => {
  const tmp = makeTempDir("trihelm-cc-errors-array-");
  try {
    const logFile = path.join(tmp, "errors-array.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:ERRORS_ARRAY" }),
      (err) => {
        assert.match(err.message, /Claude Code reported an error/);
        assert.match(err.message, /rate limit reached/);
        assert.match(err.result, /rate limit reached/);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function parseQuotedShellArgs(command) {
  const parts = [];
  const re = /"((?:\\.|[^"])*)"/g;
  let match;
  while ((match = re.exec(command)) !== null) {
    parts.push(match[1].replace(/\\(["\\$`])/g, "$1"));
  }
  return parts;
}

test("ClaudeCodePool maxBudgetUsd forwards CLI flag and maps budget cap stops with preserved sessionId", async () => {
  const tmp = makeTempDir("trihelm-cc-budget-");
  try {
    const logFile = path.join(tmp, "budget.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    // CLI-side error_max_budget_usd result maps to a resumable budget cap.
    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:CLI_BUDGET_ERROR", maxBudgetUsd: 0.5 }),
      (err) => {
        assert.equal(err.code, "CC_CAP_EXCEEDED");
        assert.equal(err.sessionId, "sess-budget-cli");
        assert.ok(err.workerId);
        assert.equal(err.errorInfo.errorKind, "budget_exceeded");
        assert.equal(err.errorInfo.reason, "max_budget_usd_exceeded");
        assert.equal(err.errorInfo.backend, "cc");
        assert.equal(err.errorInfo.retryable, false);
        assert.equal(err.errorInfo.reportBeforeFallback, false);
        assert.equal(err.errorInfo.sessionId, "sess-budget-cli");
        assert.equal(err.errorInfo.workerId, err.workerId);
        assert.equal(err.errorInfo.cap, 0.5);
        assert.equal(err.errorInfo.costUsd, null);
        assert.equal(typeof err.errorInfo.completedTurns, "number");
        assert.equal(typeof err.errorInfo.toolCallCount, "number");
        assert.match(err.errorInfo.hint, /resume/i);
        assert.deepEqual(err.hookBlocks, []);
        const info = classifyBackendError(err, "cc_run");
        assert.equal(info.errorKind, "budget_exceeded");
        assert.equal(info.reportBeforeFallback, false);
        const text = formatMcpErrorText(info);
        assert.match(text, /budget_exceeded/);
        assert.match(text, /max_budget_usd_exceeded/);
        assert.match(text, /sess-budget-cli/);
        return true;
      }
    );

    // CLI-side budget error maps even when no local cap was supplied.
    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:CLI_BUDGET_ERROR" }),
      (err) => {
        assert.equal(err.code, "CC_CAP_EXCEEDED");
        assert.equal(err.errorInfo.errorKind, "budget_exceeded");
        assert.equal(err.errorInfo.reason, "max_budget_usd_exceeded");
        assert.equal(err.sessionId, "sess-budget-cli");
        return true;
      }
    );

    // In-stream enforcement when a successful result exceeds maxBudgetUsd.
    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:EXPENSIVE_RESULT", maxBudgetUsd: 0.01 }),
      (err) => {
        assert.equal(err.code, "CC_CAP_EXCEEDED");
        assert.equal(err.sessionId, "sess-expensive");
        assert.equal(err.errorInfo.errorKind, "budget_exceeded");
        assert.equal(err.errorInfo.reason, "max_budget_usd_exceeded");
        assert.equal(err.errorInfo.cap, 0.01);
        assert.equal(err.errorInfo.costUsd, 0.42);
        assert.equal(err.errorInfo.reportBeforeFallback, false);
        return true;
      }
    );

    const runs = readLog(logFile).filter((entry) => entry.kind === "run");
    assert.equal(runs.length, 3);
    const cappedIdx = runs[0].args.indexOf("--max-budget-usd");
    assert.ok(cappedIdx !== -1, "--max-budget-usd forwarded when maxBudgetUsd is set");
    assert.equal(runs[0].args[cappedIdx + 1], "0.5");
    assert.ok(!runs[1].args.includes("--max-budget-usd"), "no flag when omitted");
    const expensiveIdx = runs[2].args.indexOf("--max-budget-usd");
    assert.equal(runs[2].args[expensiveIdx + 1], "0.01");
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool maxTurns stops multi-turn runs with resumable CC_CAP_EXCEEDED error", async () => {
  const tmp = makeTempDir("trihelm-cc-maxturns-");
  try {
    const logFile = path.join(tmp, "maxturns.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:MULTI_TURN", maxTurns: 2 }),
      (err) => {
        assert.equal(err.code, "CC_CAP_EXCEEDED");
        assert.equal(err.sessionId, "sess-multi");
        assert.equal(err.workerId, "cc-worker-1");
        assert.equal(err.errorInfo.errorKind, "budget_exceeded");
        assert.equal(err.errorInfo.reason, "max_turns_exceeded");
        assert.equal(err.errorInfo.backend, "cc");
        assert.equal(err.errorInfo.retryable, false);
        assert.equal(err.errorInfo.reportBeforeFallback, false);
        assert.equal(err.errorInfo.sessionId, "sess-multi");
        assert.equal(err.errorInfo.workerId, "cc-worker-1");
        assert.equal(err.errorInfo.cap, 2);
        assert.equal(err.errorInfo.completedTurns, 3);
        assert.equal(err.errorInfo.toolCallCount, 3);
        assert.equal(err.errorInfo.costUsd, null);
        assert.match(err.message, /max_turns_exceeded/);
        assert.deepEqual(err.hookBlocks, []);
        const info = classifyBackendError(err, "cc_run");
        assert.equal(info.errorKind, "budget_exceeded");
        assert.equal(info.reportBeforeFallback, false);
        assert.equal(info.sessionId, "sess-multi");
        assert.match(formatMcpErrorText(info), /max_turns_exceeded/);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0, "maxTurns cap releases the worker slot");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool maxConsecutiveToolErrors stops after N consecutive failures and resets on success", async () => {
  const tmp = makeTempDir("trihelm-cc-toolerrors-");
  try {
    const logFile = path.join(tmp, "toolerrors.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:TOOL_ERRORS", maxConsecutiveToolErrors: 2 }),
      (err) => {
        assert.equal(err.code, "CC_CAP_EXCEEDED");
        assert.equal(err.sessionId, "sess-toolerr");
        assert.equal(err.errorInfo.errorKind, "budget_exceeded");
        assert.equal(err.errorInfo.reason, "consecutive_tool_errors");
        assert.equal(err.errorInfo.cap, 2);
        assert.equal(err.errorInfo.reportBeforeFallback, false);
        assert.equal(err.errorInfo.completedTurns, 2);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0);

    // A successful tool_result resets the consecutive error counter.
    const reset = await pool.runTurn({
      prompt: "TAG:TOOL_ERRORS_RESET",
      maxConsecutiveToolErrors: 2,
    });
    assert.equal(reset.response, "RESET DONE");
    assert.equal(reset.sessionId, "sess-toolerr-reset");
    assert.equal(reset.assistantTurns, 3);
    assert.equal(reset.toolCalls.length, 3);
    assert.equal(reset.toolCalls[0].status, "error");
    assert.equal(reset.toolCalls[1].status, "completed");
    assert.equal(reset.toolCalls[2].status, "error");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool cap parameters default to unlimited and do not add budget flags", async () => {
  const tmp = makeTempDir("trihelm-cc-defaults-");
  try {
    const logFile = path.join(tmp, "defaults.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    const result = await pool.runTurn({ prompt: "TAG:MULTI_TURN" });
    assert.equal(result.response, "MULTI DONE");
    assert.equal(result.assistantTurns, 3);
    assert.equal(result.toolCalls.length, 3);
    assert.deepEqual(result.hookBlocks, []);

    const explicitNull = await pool.runTurn({
      prompt: "TAG:MULTI_TURN",
      maxTurns: null,
      maxBudgetUsd: null,
      maxConsecutiveToolErrors: null,
    });
    assert.equal(explicitNull.response, "MULTI DONE");

    const errors = await pool.runTurn({ prompt: "TAG:TOOL_ERRORS" });
    assert.equal(errors.response, "TOOL ERRORS DONE");

    const runs = readLog(logFile).filter((entry) => entry.kind === "run");
    assert.equal(runs.length, 3);
    for (const run of runs) {
      assert.ok(
        !run.args.includes("--max-budget-usd"),
        "default turns never add --max-budget-usd"
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool injects PreToolUse scope hook with policy file, quoting, and cleanup", async () => {
  const tmp = makeTempDir("trihelm-cc-scopehook-");
  try {
    const logFile = path.join(tmp, "scopehook.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    const result = await pool.runTurn({
      prompt: "TAG:write-scope",
      cwd: tmp,
      permissionPolicy: "allow_all",
      allowedPaths: ["src/"],
      forbiddenPaths: ["tests/**"],
    });
    assert.equal(result.permissionPolicy, "allow_all");
    assert.deepEqual(result.hookBlocks, []);

    const run = readLog(logFile).find((entry) => entry.kind === "run");
    const settings = JSON.parse(run.settingsContent);
    assert.equal(settings.hooks.PreToolUse.length, 1);
    const hookGroup = settings.hooks.PreToolUse[0];
    assert.equal(hookGroup.matcher, "Edit|Write|MultiEdit|NotebookEdit|Bash|Read|Grep|Glob");
    const hook = hookGroup.hooks[0];
    assert.equal(hook.type, "command");
    // Every path is individually double-quoted so spaces survive the shell.
    const quotedParts = parseQuotedShellArgs(hook.command);
    assert.equal(quotedParts.length, 3);
    assert.equal(quotedParts[0], process.execPath);
    assert.match(quotedParts[1], /cc-hook\.mjs$/);
    assert.equal(quotedParts[2], path.join(path.dirname(run.settingsPath), "policy.json"));
    assert.equal(run.policyExisted, true, "policy.json is written inside the per-turn temp dir");
    assert.deepEqual(JSON.parse(run.policyContent), {
      cwd: tmp,
      allowedPaths: ["src/"],
      forbiddenPaths: ["tests/**"],
      allowSensitiveFiles: false,
      auditLogPath: path.join(path.dirname(run.settingsPath), "hook-audit.ndjson"),
    });
    assert.equal(fs.existsSync(path.dirname(run.settingsPath)), false, "temp dir with policy removed");

    // enableScopeHook: false keeps deny rules but omits hooks and policy file.
    const disabled = await pool.runTurn({
      prompt: "TAG:write-nohook",
      cwd: tmp,
      permissionPolicy: "allow_all",
      forbiddenPaths: ["tests/**"],
      enableScopeHook: false,
    });
    assert.equal(disabled.permissionPolicy, "allow_all");
    const runs = readLog(logFile).filter((entry) => entry.kind === "run");
    const disabledSettings = JSON.parse(runs[1].settingsContent);
    assert.equal(disabledSettings.hooks, undefined, "enableScopeHook=false omits hooks");
    assert.deepEqual(disabledSettings.permissions.deny.slice(0, 2), [
      "Edit(tests/**)",
      "Write(tests/**)",
    ]);
    assert.equal(runs[1].policyExisted, false);
    assert.equal(fs.existsSync(path.dirname(runs[1].settingsPath)), false);

    // read_only keeps disableAllHooks: true and never injects a scope hook.
    const readOnly = await pool.runTurn({
      prompt: "TAG:readonly-nohook",
      cwd: tmp,
      allowedPaths: ["src/"],
      forbiddenPaths: ["tests/**"],
    });
    assert.equal(readOnly.permissionPolicy, "read_only");
    const runs2 = readLog(logFile).filter((entry) => entry.kind === "run");
    const roSettings = JSON.parse(runs2[2].settingsContent);
    assert.equal(roSettings.disableAllHooks, true);
    assert.equal(roSettings.hooks, undefined);
    assert.equal(runs2[2].policyExisted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "ClaudeCodePool PreToolUse hook executes end-to-end with spaces in paths and reports hookBlocks",
  { skip: process.platform === "win32" },
  async () => {
    const tmp = makeTempDir("trihelm-cc-hookexec-");
    const spacedBase = makeTempDir("trihelm cc space ");
    const spacedTmp = path.join(spacedBase, "tmp dir");
    fs.mkdirSync(spacedTmp, { recursive: true });
    const savedTmpdir = process.env.TMPDIR;
    try {
      const logFile = path.join(tmp, "hookexec.log");
      const script = writeFakeClaude(tmp, logFile);
      const pool = makePool(tmp, script);
      process.env.TMPDIR = spacedTmp;

      const result = await pool.runTurn({
        prompt: "TAG:HOOK_DENY write",
        cwd: tmp,
        permissionPolicy: "allow_all",
        allowedPaths: ["src/"],
        forbiddenPaths: ["tests/**"],
      });
      assert.equal(result.response, "FINAL:TAG:HOOK_DENY write");
      assert.equal(result.hookBlocks.length, 1);
      const block = result.hookBlocks[0];
      assert.equal(block.toolName, "Write");
      assert.deepEqual(block.paths, ["forbidden.js"]);
      assert.match(block.reason, /outside allowed paths/i);
      assert.equal(block.matchedRule, "src/");
      assert.equal(typeof block.ts, "string");

      const entries = readLog(logFile);
      const run = entries.find((entry) => entry.kind === "run");
      assert.ok(run.settingsPath.includes("tmp dir"), "temp settings path contains spaces");
      assert.equal(run.args[run.args.indexOf("--settings") + 1], run.settingsPath);
      const hookExec = entries.find((entry) => entry.kind === "hook-exec");
      assert.equal(hookExec.status, 2, "hook exits with Claude Code hard-block code 2");
      assert.match(hookExec.stderr, /\[Trihelm Scope Guard\] Blocked Write:/);
      assert.equal(fs.existsSync(path.dirname(run.settingsPath)), false, "temp dir cleaned after turn");

      // A cap stop also attaches hookBlocks to the thrown error.
      await assert.rejects(
        () =>
          pool.runTurn({
            prompt: "TAG:MULTI_TURN HOOK_DENY",
            cwd: tmp,
            permissionPolicy: "allow_all",
            allowedPaths: ["src/"],
            maxTurns: 2,
          }),
        (err) => {
          assert.equal(err.code, "CC_CAP_EXCEEDED");
          assert.equal(err.errorInfo.reason, "max_turns_exceeded");
          assert.equal(err.hookBlocks.length, 1);
          assert.equal(err.hookBlocks[0].toolName, "Write");
          return true;
        }
      );
      assert.equal(pool.getPoolStats().busyWorkers, 0);
    } finally {
      if (savedTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmpdir;
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(spacedBase, { recursive: true, force: true });
    }
  }
);

test("errors.mjs infers cc backend and classifies opt-in budget caps without quota cooldown semantics", () => {
  assert.equal(inferBackendFromTool("cc_run"), "cc");
  assert.equal(inferBackendFromTool("cc_close"), "cc");
  assert.equal(inferBackendFromTool("cc_other"), "cc");

  for (const message of [
    "error_max_budget_usd",
    "Claude Code stopped: max_budget_usd_exceeded",
    "max_turns_exceeded",
    "consecutive_tool_errors",
  ]) {
    const info = classifyBackendError(message, "cc_run");
    assert.equal(info.errorKind, "budget_exceeded", `expected budget_exceeded for: ${message}`);
    assert.equal(info.backend, "cc");
    assert.equal(info.retryable, false);
    assert.equal(info.reportBeforeFallback, false);
  }

  const capError = Object.assign(new Error("max_turns_exceeded"), {
    code: "CC_CAP_EXCEEDED",
    sessionId: "sess-x",
  });
  const capInfo = classifyBackendError(capError, "cc_run");
  assert.equal(capInfo.errorKind, "budget_exceeded");
  assert.equal(capInfo.sessionId, "sess-x");
  assert.equal(capInfo.reportBeforeFallback, false);

  const text = formatMcpErrorText({
    errorKind: "budget_exceeded",
    backend: "cc",
    retryable: false,
    reportBeforeFallback: false,
    reason: "max_budget_usd_exceeded",
    cap: 0.5,
    sessionId: "sess-budget",
    message: "Claude Code stopped: max_budget_usd_exceeded",
  });
  assert.match(text, /"reason": "max_budget_usd_exceeded"/);
  assert.match(text, /"cap": 0.5/);
  assert.match(text, /"reportBeforeFallback": false/);
  assert.match(text, /"sessionId": "sess-budget"/);

  // Budget caps are never classified as account-wide quota exhaustion.
  const quota = classifyBackendError("insufficient quota for this account", "cc_run");
  assert.equal(quota.errorKind, "quota_exhausted");
  assert.equal(quota.reportBeforeFallback, true);
  assert.equal(quota.backend, "cc");

  // Free-text account/billing budget errors stay quota_exhausted.
  for (const message of [
    "Account monthly budget exceeded",
    "spending limit reached",
    "billing hard limit reached",
  ]) {
    const info = classifyBackendError(message, "cc_run");
    assert.equal(info.errorKind, "quota_exhausted", `expected quota_exhausted for: ${message}`);
    assert.equal(info.reportBeforeFallback, true, message);
  }

  // Explicit Trihelm opt-in cap markers still classify as local budget caps.
  const optIn = classifyBackendError("Task stopped by opt-in per-task cap", "cc_run");
  assert.equal(optIn.errorKind, "budget_exceeded");
  assert.equal(optIn.reportBeforeFallback, false);
});

test("ClaudeCodePool only treats CLI budget stops as local caps when subtype matches or maxBudgetUsd is configured", async () => {
  const tmp = makeTempDir("trihelm-cc-budget-text-");
  try {
    const logFile = path.join(tmp, "budget-text.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    // Without maxBudgetUsd, a free-text budget-looking error is a normal error.
    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:BUDGET_TEXT_ERROR" }),
      (err) => {
        assert.notEqual(err.code, "CC_CAP_EXCEEDED");
        assert.match(err.message, /Claude Code reported an error/);
        return true;
      }
    );

    // With an explicit maxBudgetUsd cap configured, the same error is a cap stop.
    await assert.rejects(
      () => pool.runTurn({ prompt: "TAG:BUDGET_TEXT_ERROR", maxBudgetUsd: 0.5 }),
      (err) => {
        assert.equal(err.code, "CC_CAP_EXCEEDED");
        assert.equal(err.errorInfo.reason, "max_budget_usd_exceeded");
        assert.equal(err.errorInfo.cap, 0.5);
        assert.equal(err.errorInfo.reportBeforeFallback, false);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool account quota messages take strict precedence over configured maxBudgetUsd", async () => {
  const tmp = makeTempDir("trihelm-cc-account-quota-");
  try {
    const logFile = path.join(tmp, "account-quota.log");
    const script = writeFakeClaude(tmp, logFile);
    const pool = makePool(tmp, script);

    for (const [prompt, label] of [
      ["TAG:ACCOUNT_QUOTA_ERROR", "Account monthly budget exceeded"],
      ["TAG:BILLING_QUOTA_ERROR", "billing hard limit reached"],
      ["TAG:INSUFFICIENT_QUOTA_ERROR", "insufficient_quota"],
    ]) {
      await assert.rejects(
        () => pool.runTurn({ prompt, maxBudgetUsd: 5 }),
        (err) => {
          assert.notEqual(err.code, "CC_CAP_EXCEEDED", `${label} must not be classified as a local cap stop`);
          const info = classifyBackendError(err, "cc_run");
          assert.equal(info.errorKind, "quota_exhausted", label);
          assert.equal(info.reportBeforeFallback, true, label);
          return true;
        }
      );
    }
    assert.equal(pool.getPoolStats().busyWorkers, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodePool deferred cleanup removes activeChildren on exit and releases slot once on close", async () => {
  const tmp = makeTempDir("trihelm-cc-defer-");
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  class FakeChild extends EventEmitter {
    constructor() {
      super();
      this.stdout = new PassThrough();
      this.stderr = new PassThrough();
      this.killed = [];
    }
    kill(signal) {
      this.killed.push(signal);
      return true;
    }
  }
  const child = new FakeChild();
  try {
    let settingsPath = null;
    const pool = new ClaudeCodePool({
      claudeBin: "fake-claude",
      maxConcurrency: 1,
      killGraceMs: 10,
      env: { ...process.env },
      spawnImpl: (bin, args) => {
        const idx = args.indexOf("--settings");
        if (idx !== -1) settingsPath = args[idx + 1];
        return child;
      },
    });
    await assert.rejects(
      () => pool.runTurn({ prompt: "defer", timeoutMs: 20 }),
      (err) => {
        assert.equal(err.code, "CC_TIMEOUT");
        return true;
      }
    );
    // Safety fuse deferred cleanup until child exit/close.
    assert.ok(settingsPath, "settings path captured");
    assert.equal(
      fs.existsSync(path.dirname(settingsPath)),
      true,
      "temp dir kept while child is still alive"
    );
    assert.equal(pool.activeChildren.size, 1);
    assert.equal(pool.getPoolStats().busyWorkers, 1);

    child.emit("exit", null, "SIGKILL");
    assert.equal(pool.activeChildren.size, 0, "activeChildren removed immediately on exit");
    assert.equal(pool.getPoolStats().busyWorkers, 1, "slot held until close/grace");

    child.emit("close", null, "SIGKILL");
    assert.equal(pool.getPoolStats().busyWorkers, 0, "slot released on close");
    assert.equal(fs.existsSync(path.dirname(settingsPath)), false, "temp dir removed");

    // Waiting past the close grace must not double-release the slot.
    await delay(1100);
    assert.equal(pool.getPoolStats().busyWorkers, 0);
    assert.equal(pool.getPoolStats().queuedWaiters, 0);
  } finally {
    try { child.stdout.destroy(); } catch {}
    try { child.stderr.destroy(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "ClaudeCodePool finalizes cleanup after child exit grace when a grandchild holds stdio open",
  { skip: process.platform === "win32" },
  async () => {
    const tmp = makeTempDir("trihelm-cc-grandchild-");
    const logFile = path.join(tmp, "grandchild.log");
    try {
      const script = writeFakeClaude(tmp, logFile);
      const pool = makePool(tmp, script, { maxConcurrency: 1 });
      const origSpawnImpl = pool.spawnImpl;
      let settingsPath = null;
      let childObj = null;
      pool.spawnImpl = (bin, args, spawnOptions) => {
        const idx = args.indexOf("--settings");
        if (idx !== -1) settingsPath = args[idx + 1];
        childObj = origSpawnImpl(bin, args, spawnOptions);
        return childObj;
      };
      const startedAt = Date.now();
      const rejection = assert.rejects(
        () => pool.runTurn({ prompt: "GRANDCHILD_HOLD", timeoutMs: 10_000 }),
        (err) => {
          assert.match(err.message, /without a terminal result event|exited with code/);
          return true;
        }
      );
      // Wait until the direct child has exited; the grandchild still holds pipes.
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (readLog(logFile).some((entry) => entry.kind === "grandchild")) break;
        await delay(10);
      }
      await rejection;
      const elapsed = Date.now() - startedAt;
      assert.ok(
        elapsed >= 900 && elapsed < 5000,
        `expected bounded close-grace cleanup, got ${elapsed}ms`
      );
      assert.equal(pool.getPoolStats().busyWorkers, 0, "slot released after close grace");
      assert.equal(pool.activeChildren.size, 0, "activeChildren cleaned up");
      assert.ok(settingsPath, "settings path captured");
      assert.equal(fs.existsSync(path.dirname(settingsPath)), false, "temp dir removed");
      assert.equal(childObj?.stdout?.destroyed, true, "child stdout destroyed on grace");
    } finally {
      for (const entry of readLog(logFile)) {
        if (entry.kind === "grandchild" && Number.isInteger(entry.pid)) {
          try { process.kill(entry.pid, "SIGKILL"); } catch {}
        }
      }
      await delay(50);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);
