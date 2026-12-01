import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { classifyBackendError, formatMcpErrorText, inferBackendFromTool } from "../lib/errors.mjs";
import { compactDshToolCalls, compactToolCalls } from "../lib/output.mjs";
import {
  resolveZcodeBin,
  resolveZcodeBuiltinConfig,
  resolveZcodeSpawnSpec,
} from "../lib/paths.mjs";
import { evaluatePathsAgainstScope, resolveScopeConfig } from "../lib/scope.mjs";
import { resolveModelKey, TelemetryStore } from "../lib/telemetry.mjs";
import { prepareVerdictArgs } from "../lib/verdict.mjs";
import { resolveZcodeModelOption, ZcodeAppServerPool } from "../lib/zcode-pool.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "../index.mjs");
const MOCK_ZCODE = path.resolve(__dirname, "fixtures", "mock-zcode-app-server.mjs");
const EXPECTED_VERSION = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")
).version;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createPool(mockZcode, tmpDir, options = {}) {
  const { env, ...rest } = options;
  return new ZcodeAppServerPool({
    zcodeBin: mockZcode,
    maxConcurrency: 2,
    idleTimeoutMs: 10_000,
    boundSessionIdleTimeoutMs: 20_000,
    resolveCwd: (cwd) => cwd || tmpDir,
    resolveTimeoutMs: (args, isAsync) =>
      Number(args?.timeoutMs) > 0 ? Number(args.timeoutMs) : isAsync ? 20_000 : 10_000,
    truncate: (s) => s,
    log: () => {},
    env: {
      ...process.env,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
      ...(env || {}),
    },
    ...rest,
  });
}

test("zcode-pool.mjs exposes ZCode path resolvers and app-server spawn specs", () => {
  const tmp = makeTempDir("trihelm-zcode-resolve-");
  try {
    const binDir = path.join(tmp, "bin");
    const fakeHome = path.join(tmp, "home");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".local", "bin"), { recursive: true });
    const pathBin = path.join(binDir, "zcode");
    const homeBin = path.join(fakeHome, ".local", "bin", "zcode");
    fs.writeFileSync(pathBin, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(homeBin, "#!/bin/sh\n", { mode: 0o755 });

    assert.equal(
      resolveZcodeBin({
        env: { ZCODE_BIN: "/explicit/zcode", PATH: binDir },
        platform: "darwin",
        homeDir: fakeHome,
      }),
      "/explicit/zcode"
    );
    assert.equal(
      resolveZcodeBin({ env: { PATH: binDir }, platform: "linux", homeDir: fakeHome }),
      pathBin
    );
    assert.equal(
      resolveZcodeBin({ env: { PATH: "" }, platform: "linux", homeDir: fakeHome }),
      homeBin
    );

    const configPath = path.join(binDir, "provider", "zcode-builtin.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "{}\n", "utf8");
    assert.equal(resolveZcodeBuiltinConfig(pathBin, { env: {} }), configPath);

    assert.deepEqual(resolveZcodeSpawnSpec("/x/zcode.cjs", { nodeBin: "/node" }), {
      command: "/node",
      args: ["/x/zcode.cjs", "app-server", "--stdio"],
    });
    assert.deepEqual(resolveZcodeSpawnSpec("/x/zcode"), {
      command: "/x/zcode",
      args: ["app-server", "--stdio"],
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveZcodeModelOption inherits defaults and matches exact, routing-prefixed, folded, and provider-specific models", () => {
  const available = [
    {
      ref: { providerId: "zcode", modelId: "glm-5" },
      label: "GLM-5",
      providerLabel: "ZCode",
      reasoning: { levels: [{ value: "low" }, { value: "high" }] },
    },
    {
      ref: { providerId: "zcode", modelId: "glm-4.6" },
      label: "GLM-4.6",
      providerLabel: "ZCode",
      reasoning: { levels: [{ value: "low" }] },
    },
    {
      ref: { providerId: "alt", modelId: "glm-5" },
      label: "Alt GLM-5",
      providerLabel: "Alt Provider",
      reasoning: { levels: [{ value: "low" }] },
    },
  ];

  // 1. Omit both -> inherit current ZCode default with zero switches
  const inherited = resolveZcodeModelOption(available, null, null, "zcode", "glm-5");
  assert.equal(inherited.value, "zcode/glm-5");
  assert.deepEqual(inherited.ref, { providerId: "zcode", modelId: "glm-5" });
  assert.equal(inherited.needsSwitch, false);
  assert.equal(inherited.matched, true);

  const noDefault = resolveZcodeModelOption(available, null, null);
  assert.equal(noDefault.value, null);
  assert.equal(noDefault.needsSwitch, false);

  // 2. Exact provider + model match
  const exact = resolveZcodeModelOption(available, "zcode", "glm-4.6", "zcode", "glm-5");
  assert.equal(exact.value, "zcode/glm-4.6");
  assert.equal(exact.needsSwitch, true);
  assert.equal(exact.note, null);

  // 3. Routing prefix stripped match
  const routed = resolveZcodeModelOption(available, null, "auto/glm-4.6", "zcode", "glm-5");
  assert.equal(routed.value, "zcode/glm-4.6");
  assert.equal(routed.matched, true);

  // 4. Folded fuzzy match ("GLM 5" -> glm5)
  const fuzzy = resolveZcodeModelOption(available, null, "GLM 5", "zcode", "glm-5");
  assert.equal(fuzzy.value, "zcode/glm-5");
  assert.equal(fuzzy.needsSwitch, false);

  // 5. Provider match selects the provider-specific duplicate
  const providerMatch = resolveZcodeModelOption(
    available,
    "alt",
    "glm-5",
    "zcode",
    "glm-5"
  );
  assert.equal(providerMatch.value, "alt/glm-5");
  assert.equal(providerMatch.ref.providerId, "alt");
  assert.equal(providerMatch.needsSwitch, true);

  // 6. Combined provider/model request also resolves
  const combined = resolveZcodeModelOption(available, null, "alt/glm-5");
  assert.equal(combined.value, "alt/glm-5");
  assert.equal(combined.ref.providerId, "alt");

  // 7. Unavailable provider auto-maps to the best model with a note
  const mapped = resolveZcodeModelOption(available, "missing", "glm-4.6");
  assert.equal(mapped.value, "zcode/glm-4.6");
  assert.match(mapped.note, /auto-mapped/i);

  // 8. Completely unknown model keeps the current default and reports a note
  const unknown = resolveZcodeModelOption(
    available,
    null,
    "nonexistent-xyz",
    "zcode",
    "glm-5"
  );
  assert.equal(unknown.matched, false);
  assert.equal(unknown.needsSwitch, false);
  assert.equal(unknown.value, "zcode/glm-5");
  assert.match(unknown.note, /not found/);

  // 9. Empty available list still honors an explicit provider/model request
  const fallback = resolveZcodeModelOption([], "zcode", "glm-5");
  assert.deepEqual(fallback.ref, { providerId: "zcode", modelId: "glm-5" });
  assert.equal(fallback.matched, true);
});

test("ZcodeAppServerPool runs parallel workers, preserves session affinity, and forwards builtin config env", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-pool-parallel-");
  try {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const mock = path.join(binDir, "zcode-mock.mjs");
    fs.copyFileSync(MOCK_ZCODE, mock);
    const builtinConfig = path.join(binDir, "provider", "zcode-builtin.json");
    fs.mkdirSync(path.dirname(builtinConfig), { recursive: true });
    fs.writeFileSync(builtinConfig, "{}\n", "utf8");

    const pool = createPool(mock, tmpDir, {
      zcodeBuiltinConfig: builtinConfig,
      env: { ...process.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "" },
    });
    try {
      const [first, second] = await Promise.all([
        pool.runPrompt({ prompt: "HELLO_A", cwd: tmpDir }),
        pool.runPrompt({ prompt: "HELLO_B", cwd: tmpDir }),
      ]);

      assert.equal(first.createdNew, true);
      assert.equal(second.createdNew, true);
      assert.equal(new Set([first.workerId, second.workerId]).size, 2);
      assert.equal(pool.getPoolStats().activeWorkers, 2);
      assert.equal(pool.getPoolStats().busyWorkers, 0);
      assert.match(first.response, /ECHO:HELLO_A/);
      assert.ok(
        first.response.includes(`builtin=${builtinConfig}`),
        "child env must include ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"
      );

      // Follow-up turn routes back to the same worker that owns the sessionId
      const followUp = await pool.runPrompt({
        prompt: "CONTINUE",
        cwd: tmpDir,
        sessionId: first.sessionId,
      });
      assert.equal(followUp.workerId, first.workerId);
      assert.match(followUp.response, /ECHO:CONTINUE/);
      assert.match(followUp.response, /mode=guarded/);
      assert.equal(pool.getPoolStats().boundSessions, 2);
    } finally {
      pool.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool applies resolved model switches and skips unsupported thought levels cleanly", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-switch-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const switched = await pool.runPrompt({
      prompt: "SWITCH_MODEL",
      cwd: tmpDir,
      provider: "zcode",
      model: "auto/glm-4.6",
      reasoningEffort: "low",
    });
    assert.match(switched.response, /model=zcode\/glm-4\.6/);
    assert.match(switched.response, /thought=low/);
    assert.equal(switched.model, "glm-4.6");
    assert.equal(switched.provider, "zcode");

    // glm-4.6 only supports the "low" level in the mock; "high" is skipped cleanly
    const unsupported = await pool.runPrompt({
      prompt: "UNSUPPORTED_THOUGHT",
      cwd: tmpDir,
      model: "glm-4.6",
      reasoningEffort: "high",
    });
    assert.match(unsupported.response, /model=zcode\/glm-4\.6/);
    assert.match(unsupported.response, /thought=low/);
    assert.equal(unsupported.modelSwitchWarning, undefined);

    // Provider-specific duplicate resolves and switches provider too
    const alt = await pool.runPrompt({
      prompt: "ALT_PROVIDER",
      cwd: tmpDir,
      provider: "alt",
      model: "glm-5",
    });
    assert.match(alt.response, /model=alt\/glm-5/);
    assert.equal(alt.provider, "alt");
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool answers server callbacks and enforces read_only permissions without hanging", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-callbacks-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const res = await pool.runPrompt({ prompt: "CALLBACKS", cwd: tmpDir });
    assert.match(res.response, /^CALLBACKS_RESULT:/);
    const payload = JSON.parse(res.response.slice("CALLBACKS_RESULT:".length));

    assert.deepEqual(payload.prefs, {
      nativeSearchEnhancementsEnabled: false,
      memoryEnabled: false,
    });
    assert.deepEqual(payload.lang, { replyLanguage: "auto" });
    assert.deepEqual(payload.auth, { ok: false, reason: "official_auth_unavailable" });

    assert.deepEqual(payload.read, { decision: "allow" });
    assert.equal(payload.write.decision, "deny");
    assert.match(payload.write.reason, /read_only permission policy/i);
    assert.equal(payload.bash.decision, "deny");
    assert.match(payload.bash.reason, /not a read-only tool/i);

    assert.equal(payload.unknownError.code, -32601);
    assert.match(payload.unknownError.message, /Unsupported headless client callback/);

    // session/create(and session/send) must carry the read-only tool denylist
    assert.deepEqual(payload.createDenylist, ["Edit", "Write", "MultiEdit", "NotebookEdit"]);
    assert.equal(payload.createMode, "guarded");
    assert.equal(res.deniedActions.length, 2);
    assert.deepEqual(
      res.deniedActions.map((entry) => entry.toolName).sort(),
      ["Bash", "Write"]
    );
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool enforces allowedPaths/forbiddenPaths for allow_all permission callbacks", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-scope-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const scopeConfig = resolveScopeConfig({
      allowedPaths: ["src/"],
      forbiddenPaths: ["secret/"],
    });
    const res = await pool.runPrompt({
      prompt: "PATH_DENY",
      cwd: tmpDir,
      permissionPolicy: "allow_all",
      scopeConfig,
    });

    const payload = JSON.parse(res.response.slice("PATH_RESULT:".length));
    assert.equal(payload.forbidden.decision, "deny");
    assert.match(payload.forbidden.reason, /scope policy/i);
    assert.match(payload.forbidden.reason, /forbidden_path/);
    assert.deepEqual(payload.allowed, { decision: "allow" });
    assert.deepEqual(payload.noPath, { decision: "allow" });

    assert.equal(res.deniedActions.length, 1);
    assert.equal(res.deniedActions[0].toolName, "Write");
    assert.match(res.deniedActions[0].reason, /secret\/secret\.txt/);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool keeps resumable sessionId/workerId on prompt failure and timeout", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-resume-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    let failedSessionId = null;
    await assert.rejects(
      () => pool.runPrompt({ prompt: "FAIL_TURN", cwd: tmpDir }),
      (err) => {
        assert.match(err.message, /simulated prompt failure/);
        assert.equal(err.workerId, "zcode-1");
        assert.equal(typeof err.sessionId, "string");
        failedSessionId = err.sessionId;
        return true;
      }
    );
    assert.equal(pool.getPoolStats().boundSessions, 1);

    await assert.rejects(
      () =>
        pool.runPrompt({
          prompt: "TIMEOUT_TURN",
          cwd: tmpDir,
          sessionId: failedSessionId,
          timeoutMs: 300,
        }),
      (err) => {
        assert.match(err.message, /timed out after 300ms/);
        assert.match(err.message, /async: true/);
        assert.equal(err.sessionId, failedSessionId);
        assert.equal(err.workerId, "zcode-1");
        return true;
      }
    );

    // Worker remains bound to the resumable session after the stopped turn
    assert.equal(pool.getPoolStats().boundSessions, 1);
    const resumed = await pool.runPrompt({
      prompt: "AFTER_TIMEOUT",
      cwd: tmpDir,
      sessionId: failedSessionId,
    });
    assert.equal(resumed.workerId, "zcode-1");
    assert.match(resumed.response, /ECHO:AFTER_TIMEOUT/);
    assert.equal(resumed.createdNew, false);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool clears invalid sessions defensively and dispose() rejects pending RPCs immediately", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-invalid-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    await assert.rejects(
      () =>
        pool.runPrompt({
          prompt: "SHOULD_NOT_RUN",
          cwd: tmpDir,
          sessionId: "expired-999",
        }),
      (err) => {
        assert.match(err.message, /unknown session/i);
        assert.equal(err.sessionId, undefined);
        return true;
      }
    );
    assert.equal(pool.getPoolStats().boundSessions, 0);

    const slot = pool.slots.values().next().value;
    assert.ok(slot);
    await slot.client.ensureStarted();
    const hangingRpc = slot.client.request("debug/hang", {}, 60_000);
    assert.equal(slot.client.pending.size, 1);

    slot.client.dispose();
    assert.equal(slot.client.pending.size, 0);
    assert.equal(slot.client.isRunning(), false);
    await assert.rejects(hangingRpc, /disposed/i);

    // A disposed client no longer spawns child processes on demand
    assert.equal(slot.client.proc, null);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool reaps idle/stale workers and serializes closeSession behind a busy slot", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-reap-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    pool.createSlot();
    pool.createSlot();
    assert.equal(pool.getPoolStats().activeWorkers, 2);
    pool.reapIdleWorkers(Date.now() + 11_000);
    assert.equal(pool.getPoolStats().activeWorkers, 1, "one idle unbound worker should be reaped");

    const first = await pool.runPrompt({ prompt: "HELLO_REAP", cwd: tmpDir });
    assert.equal(pool.getPoolStats().boundSessions, 1);

    pool.reapIdleWorkers(Date.now() + 25_000);
    assert.equal(pool.getPoolStats().boundSessions, 0);
    assert.equal(pool.getPoolStats().runningWorkers, 0);

    // Fresh worker after reaping, then exercise the closeSession slot guard
    const second = await pool.runPrompt({ prompt: "HELLO_CLOSE", cwd: tmpDir });
    const slow = pool.runPrompt({
      prompt: "SLOW_TURN",
      cwd: tmpDir,
      sessionId: second.sessionId,
    });
    await delay(75);
    assert.equal(pool.getPoolStats().busyWorkers, 1);
    const closePromise = pool.closeSession(second.sessionId);

    const slowResult = await slow;
    assert.match(slowResult.response, /SLOW_DONE/);
    const closed = await closePromise;
    assert.equal(closed.closed, true);
    assert.equal(closed.sessionId, second.sessionId);
    assert.equal(typeof closed.workerId, "string");
    assert.equal(pool.getPoolStats().boundSessions, 0);
    assert.equal(typeof first.sessionId, "string");
    assert.equal(typeof second.sessionId, "string");
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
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

    delete process.env.ZCODE_DEFAULT_MODEL;
    delete process.env.ZCODE_DEFAULT_PROVIDER;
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

test("MCP stdio E2E: zcode_run verdict/toolCalls/spill, zcode status handshake, async jobs, and zcode_close", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-e2e-");
  const jobsDir = path.join(tmpDir, "jobs");
  const metricsFile = path.join(tmpDir, "metrics.json");
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const mockZcode = path.join(binDir, "zcode-mock.mjs");
  fs.copyFileSync(MOCK_ZCODE, mockZcode);
  const builtinConfig = path.join(binDir, "provider", "zcode-builtin.json");
  fs.mkdirSync(path.dirname(builtinConfig), { recursive: true });
  fs.writeFileSync(builtinConfig, "{}\n", "utf8");

  const server = spawn(process.execPath, [SERVER_ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      ZCODE_BIN: mockZcode,
      ZCODE_MAX_CONCURRENCY: "2",
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "",
      JOBS_DIR: jobsDir,
      METRICS_FILE: metricsFile,
    },
  });

  const pending = new Map();
  const notifications = [];
  let nextId = 1;
  const rl = readline.createInterface({ input: server.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    } else if (msg.method) {
      notifications.push(msg);
    }
  });

  const call = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const init = await call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, EXPECTED_VERSION);
    assert.equal(EXPECTED_VERSION, "1.5.0");

    const listed = await call("tools/list", {});
    const toolNames = listed.result.tools.map((tool) => tool.name);
    assert.equal(toolNames.length, 13);
    for (const expected of [
      "zcode_run",
      "zcode_close",
      "dsh_run",
      "dsh_close",
      "codex_run",
      "orchestrator_status",
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool ${expected}`);
    }

    const statusRes = await call("tools/call", {
      name: "orchestrator_status",
      arguments: {},
    });
    const status = JSON.parse(statusRes.result.content[0].text);
    assert.equal(status.version, "1.5.0");
    assert.equal(status.zcode.bin, mockZcode);
    assert.equal(status.zcode.exists, true);
    assert.equal(status.zcode.builtinConfig, builtinConfig);
    assert.equal(status.zcode.builtinConfigExists, true);
    assert.equal(status.zcode.appServerHandshake.ok, true);
    assert.equal(status.zcode.appServerHandshake.capabilities.builtinConfigEnv, builtinConfig);
    assert.equal(status.zcode.appServerHandshake.capabilities.protocolVersion, "0.18.0");
    assert.equal(status.zcode.pool.maxConcurrency, 2);

    const runRes = await call("tools/call", {
      name: "zcode_run",
      arguments: {
        prompt: "HUGE_BAD_VERDICT",
        cwd: tmpDir,
        verdictMode: true,
        taskId: "task-zcode-verdict",
        timeoutMs: 20_000,
      },
      _meta: { progressToken: "zcode-tok" },
    });
    assert.notEqual(runRes.result.isError, true);
    const run = JSON.parse(runRes.result.content[0].text);
    assert.equal(run.backend, "zcode-app-server");
    assert.equal(run.verdictMode, true);
    assert.equal(run.parsedVerdict.verdict, "REJECTED");
    assert.equal(run.parsedVerdict.originalVerdict, "ACCEPTED");
    assert.match(run.verdictConsistencyWarning, /downgraded to REJECTED/);
    assert.equal(run.toolCallsSummary.total, 16);
    assert.equal(run.toolCallsSummary.failed, 1);
    assert.equal(run.toolCalls.length, 5);
    assert.ok(run.toolCallsLogFile && fs.existsSync(run.toolCallsLogFile));
    assert.equal(run.outputTruncated, true);
    assert.ok(run.outputTotalChars > 130_000);
    assert.ok(run.outputFile && fs.existsSync(run.outputFile));
    assert.match(fs.readFileSync(run.outputFile, "utf8"), /TAIL_SENTINEL_130K/);
    assert.match(run.response, /Edit/);
    assert.match(run.response, /NotebookEdit/);
    assert.equal(typeof run.sessionId, "string");
    assert.equal(run.usage.input_tokens, 100);
    assert.equal(run.usage.cached_input_tokens, 20);
    assert.equal(run.usage.output_tokens, 50);
    assert.equal(run.cost, 0.42);
    assert.equal(run.model, "glm-5");
    assert.equal(run.provider, "zcode");
    assert.equal(run.taskSummary.taskId, "task-zcode-verdict");

    // Verdict mode must reject a resumable sessionId
    const badVerdict = await call("tools/call", {
      name: "zcode_run",
      arguments: {
        prompt: "x",
        cwd: tmpDir,
        verdictMode: true,
        sessionId: run.sessionId,
      },
    });
    assert.equal(badVerdict.result.isError, true);
    assert.match(badVerdict.result.content[0].text, /fresh verifier context/);

    // Async path shares the same job manager
    const asyncRes = await call("tools/call", {
      name: "zcode_run",
      arguments: { prompt: "ASYNC_ZCODE", cwd: tmpDir, async: true },
    });
    const asyncBody = JSON.parse(asyncRes.result.content[0].text);
    assert.match(asyncBody.jobId, /^job-/);
    const polled = await call("tools/call", {
      name: "job_status",
      arguments: { jobId: asyncBody.jobId, waitSeconds: 5 },
    });
    const polledBody = JSON.parse(polled.result.content[0].text);
    assert.equal(polledBody.status, "completed");
    assert.match(polledBody.result.response, /ECHO:ASYNC_ZCODE/);

    const closeRes = await call("tools/call", {
      name: "zcode_close",
      arguments: { sessionId: run.sessionId },
    });
    const closed = JSON.parse(closeRes.result.content[0].text);
    assert.equal(closed.closed, true);
    assert.equal(closed.sessionId, run.sessionId);
    assert.equal(typeof closed.workerId, "string");
  } finally {
    server.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
