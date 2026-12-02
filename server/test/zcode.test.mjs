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
import {
  evaluatePathsAgainstScope,
  normalizeRelPath,
  resolveScopeConfig,
} from "../lib/scope.mjs";
import { resolveModelKey, TelemetryStore } from "../lib/telemetry.mjs";
import { prepareVerdictArgs } from "../lib/verdict.mjs";
import {
  extractSnapshotMode,
  extractSnapshotWorkspacePath,
  isInvalidSessionError,
  resolveZcodeModelOption,
  ZCODE_MUTATING_DENYLIST,
  ZCODE_READ_ONLY_ALLOWLIST,
  ZcodeAppServerClient,
  ZcodeAppServerPool,
} from "../lib/zcode-pool.mjs";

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
    const cmdSpec = resolveZcodeSpawnSpec("C:\\Tools\\zcode.cmd", {
      platform: "win32",
    });
    assert.equal(cmdSpec.command, process.env.ComSpec || "cmd.exe");
    assert.deepEqual(cmdSpec.args, [
      "/d",
      "/s",
      "/c",
      '"C:\\Tools\\zcode.cmd" app-server --stdio',
    ]);
    assert.equal(cmdSpec.windowsVerbatimArguments, true);
    assert.deepEqual(
      resolveZcodeSpawnSpec("C:\\Tools\\zcode.cjs", {
        nodeBin: "/node",
        platform: "win32",
      }),
      {
        command: "/node",
        args: ["C:\\Tools\\zcode.cjs", "app-server", "--stdio"],
      }
    );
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

  // 10. Literal catalog model IDs containing "/" are matched before provider
  // splitting, including providerId/modelId full keys.
  const slashCatalog = [
    {
      ref: { providerId: "group", modelId: "group/glm" },
      label: "Group GLM",
      providerLabel: "Group",
    },
    {
      ref: { providerId: "custom-cn", modelId: "zai_glm-5" },
      label: "Custom CN GLM",
      providerLabel: "Custom CN",
    },
  ];
  const literalModel = resolveZcodeModelOption(slashCatalog, null, "group/glm");
  assert.equal(literalModel.matched, true);
  assert.deepEqual(literalModel.ref, { providerId: "group", modelId: "group/glm" });
  const literalFull = resolveZcodeModelOption(
    slashCatalog,
    null,
    "custom-cn/zai_glm-5"
  );
  assert.equal(literalFull.matched, true);
  assert.deepEqual(literalFull.ref, {
    providerId: "custom-cn",
    modelId: "zai_glm-5",
  });

  // 11. An explicit provider with no model cannot match an unrelated default
  // when the live catalog is empty.
  const providerOnly = resolveZcodeModelOption([], "zcode", null, "other", "default-model");
  assert.equal(providerOnly.matched, false);
  assert.equal(providerOnly.needsSwitch, false);
  assert.match(providerOnly.note, /without a model/i);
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
      assert.match(followUp.response, /mode=build/);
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
    assert.deepEqual(payload.lang, { language: null });
    assert.deepEqual(payload.auth, { ok: false, reason: "official_auth_unavailable" });

    assert.deepEqual(payload.read, { decision: "allow" });
    assert.equal(payload.write.decision, "deny");
    assert.match(payload.write.reason, /mock backend enforced toolDenylist/i);
    assert.equal(payload.bash.decision, "deny");
    assert.match(payload.bash.reason, /mock backend enforced toolDenylist/i);

    assert.equal(payload.unknownError.code, -32601);
    assert.match(payload.unknownError.message, /Unsupported headless client callback/);

    // session/create carries the strict read-only allowlist + mutating
    // denylist. session/send must only carry toolDenylist because real
    // zcode.cjs rejects toolAllowlist on that method.
    assert.deepEqual(payload.createDenylist, ZCODE_MUTATING_DENYLIST);
    assert.deepEqual(payload.createAllowlist, ZCODE_READ_ONLY_ALLOWLIST);
    assert.deepEqual(payload.sendDenylist, ZCODE_MUTATING_DENYLIST);
    assert.equal(payload.sendAllowlist, null);
    assert.equal(payload.createMode, "build");
    assert.deepEqual(payload.protocolViolations, []);
    assert.equal(res.deniedActions.length, 0);
    assert.equal(res.mode, "build");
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
    assert.deepEqual(payload.targetedEdit, { decision: "allow" });
    assert.equal(payload.noPath.decision, "deny");
    assert.match(payload.noPath.reason, /no_target_paths/);
    assert.equal(payload.mode, "build");
    assert.equal(payload.sendDenylist, null);
    assert.equal(payload.sendAllowlist, null);

    assert.equal(res.deniedActions.length, 2);
    assert.deepEqual(
      res.deniedActions.map((entry) => entry.toolName).sort(),
      ["Bash", "Write"]
    );
    const writeDenial = res.deniedActions.find((entry) => entry.toolName === "Write");
    assert.match(writeDenial.reason, /secret\/secret\.txt/);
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

    // The abandoned turn never confirmed stop, so the worker is tainted and
    // unbound. The persisted sessionId remains resumable on a clean process.
    assert.equal(pool.getPoolStats().boundSessions, 0);
    assert.equal(pool.getPoolStats().runningWorkers, 0);
    const resumed = await pool.runPrompt({
      prompt: "AFTER_TIMEOUT",
      cwd: tmpDir,
      sessionId: failedSessionId,
    });
    assert.match(resumed.response, /ECHO:AFTER_TIMEOUT/);
    assert.doesNotMatch(resumed.response, /SLOW_DONE/);
    assert.equal(resumed.createdNew, false);
    assert.equal(pool.getPoolStats().boundSessions, 1);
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
    assert.equal(EXPECTED_VERSION, "1.8.0");

    const listed = await call("tools/list", {});
    const toolNames = listed.result.tools.map((tool) => tool.name);
    assert.equal(toolNames.length, 15);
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
    assert.equal(status.version, "1.8.0");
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

test("ZcodeAppServerPool uses build for mediated writes and yolo only for unscoped allowSensitiveFiles", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-mode-mediation-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const defaultProtected = await pool.runPrompt({
      prompt: "MODE_DEFAULT_PROTECTED",
      cwd: tmpDir,
      permissionPolicy: "allow_all",
    });
    assert.equal(defaultProtected.mode, "build");
    assert.match(defaultProtected.response, /mode=build/);

    const explicitScope = resolveScopeConfig({ allowedPaths: ["src/"] });
    const scoped = await pool.runPrompt(
      {
        prompt: "MODE_EXPLICIT_SCOPE",
        cwd: tmpDir,
        permissionPolicy: "allow_all",
        allowSensitiveFiles: true,
      },
      { scopeConfig: explicitScope }
    );
    assert.equal(scoped.mode, "build");
    assert.match(scoped.response, /mode=build/);

    const yolo = await pool.runPrompt({
      prompt: "MODE_YOLO",
      cwd: tmpDir,
      permissionPolicy: "allow_all",
      allowSensitiveFiles: true,
    });
    assert.equal(yolo.mode, "yolo");
    assert.match(yolo.response, /mode=yolo/);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool binds permission callbacks to the active turn and scopes reads", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-permission-binding-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const res = await pool.runPrompt({
      prompt: "PERMISSION_BINDING",
      cwd: tmpDir,
      permissionPolicy: "read_only",
    });
    const payload = JSON.parse(res.response.slice("PERMISSION_BINDING_RESULT:".length));
    assert.equal(payload.wrongSession.decision, "deny");
    assert.match(payload.wrongSession.reason, /sessionId does not match/i);
    assert.equal(payload.wrongTurn.decision, "deny");
    assert.match(payload.wrongTurn.reason, /turnId does not match/i);
    assert.deepEqual(payload.missingTurn, { decision: "allow" });
    assert.equal(payload.sensitiveRead.decision, "deny");
    assert.match(payload.sensitiveRead.reason, /scope policy/i);
    assert.match(payload.sensitiveRead.reason, /forbidden_path/);
    assert.deepEqual(payload.safeRead, { decision: "allow" });
    assert.equal(payload.writeAttempt.decision, "deny");
    assert.match(payload.writeAttempt.reason, /read_only permission policy/i);
    assert.ok(res.deniedActions.some((entry) => entry.toolName === "Read"));
    assert.ok(res.deniedActions.some((entry) => entry.toolName === "Write"));
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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

test("ZCode snapshot parsing, workspace validation, and restrictive setMode failures are enforced", async () => {
  assert.equal(
    extractSnapshotMode({ settings: { mode: { current: "build" } } }),
    "build"
  );
  assert.equal(
    extractSnapshotMode({ settings: { permission: { mode: "yolo" } } }),
    "yolo"
  );
  assert.equal(extractSnapshotMode({ session: { mode: "plan" } }), "plan");
  assert.equal(extractSnapshotMode({ settings: { mode: "guarded" } }), "guarded");
  assert.equal(extractSnapshotMode({ settings: { mode: null } }), null);
  assert.equal(
    extractSnapshotWorkspacePath({
      session: { workspace: { workspacePath: "/tmp/a" } },
    }),
    "/tmp/a"
  );
  assert.equal(
    extractSnapshotWorkspacePath({ workspace: { workspacePath: "/tmp/b" } }),
    "/tmp/b"
  );

  const tmpDir = makeTempDir("trihelm-zcode-workspace-");
  const otherDir = makeTempDir("trihelm-zcode-workspace-other-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const created = await pool.runPrompt({
      prompt: "WORKSPACE_ORIGIN",
      cwd: tmpDir,
      permissionPolicy: "allow_all",
      allowSensitiveFiles: true,
    });
    assert.equal(created.mode, "yolo");

    await assert.rejects(
      () =>
        pool.runPrompt({
          prompt: "WRONG_CACHED_CWD",
          cwd: otherDir,
          sessionId: created.sessionId,
        }),
      /workspace mismatch/i
    );

    const workerId = pool.sessionToWorker.get(created.sessionId);
    const slot = pool.slots.get(workerId);
    assert.ok(slot);
    // Force the resume path: the backend still reports the original workspace.
    slot.client.sessionSnapshots.delete(created.sessionId);
    await assert.rejects(
      () =>
        pool.runPrompt({
          prompt: "WRONG_RESUMED_CWD",
          cwd: otherDir,
          sessionId: created.sessionId,
        }),
      /workspace mismatch/i
    );

    // A restrictive mode switch must fail loudly instead of sending a prompt
    // under the previous yolo mode.
    const originalRequest = slot.client.request.bind(slot.client);
    slot.client.request = (method, params, timeoutMs, signal) => {
      if (method === "session/setMode") {
        return Promise.reject(new Error("mock setMode denied"));
      }
      return originalRequest(method, params, timeoutMs, signal);
    };
    try {
      await assert.rejects(
        () =>
          pool.runPrompt({
            prompt: "MUST_NOT_RUN_UNDER_YOLO",
            cwd: tmpDir,
            sessionId: created.sessionId,
            permissionPolicy: "read_only",
          }),
        /Could not enforce required zcode session mode 'build'/i
      );
    } finally {
      slot.client.request = originalRequest;
    }
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool serializes concurrent unbound session resumes on one worker", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-unbound-race-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  const sessionId = "slow-resume-shared-1";
  try {
    const first = pool.runPrompt({ prompt: "FIRST_UNBOUND", cwd: tmpDir, sessionId });
    await delay(30);
    const second = pool.runPrompt({ prompt: "SECOND_UNBOUND", cwd: tmpDir, sessionId });
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.workerId, r2.workerId);
    assert.equal(pool.getPoolStats().activeWorkers, 1);
    assert.equal(pool.getPoolStats().boundSessions, 1);
    assert.match(r1.response, /ECHO:FIRST_UNBOUND/);
    assert.match(r2.response, /ECHO:SECOND_UNBOUND/);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode turn correlation rejects stale revisions/turnIds and tainted timeouts cannot leak SLOW_DONE", async () => {
  const client = new ZcodeAppServerClient({
    zcodeBin: MOCK_ZCODE,
    resolveCwd: (cwd) => cwd,
    resolveTimeoutMs: () => 1_000,
    truncate: (s) => s,
    log: () => {},
  });
  let resolved = false;
  client.activeTurn = {
    sessionId: "session-new",
    turnId: "turn-new",
    acceptedRevision: 10,
    terminal: false,
    completion: {
      settled: false,
      resolve: () => {
        resolved = true;
        client.activeTurn.completion.settled = true;
      },
      reject: () => {},
    },
  };
  client.handleStateUpdated({
    sessionId: "session-new",
    turnId: "turn-old",
    revision: 11,
    reason: "prompt_completed",
  });
  assert.equal(resolved, false, "old turnId must not complete the new turn");
  client.handleStateUpdated({
    sessionId: "session-new",
    turnId: "turn-new",
    revision: 10,
    reason: "prompt_completed",
  });
  assert.equal(resolved, false, "stale revision must not complete the new turn");
  client.handleStateUpdated({
    sessionId: "session-new",
    turnId: "turn-new",
    revision: 11,
    reason: "prompt_completed",
  });
  assert.equal(resolved, true);

  const tmpDir = makeTempDir("trihelm-zcode-stale-timeout-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const seed = await pool.runPrompt({ prompt: "SEED_STALE_SESSION", cwd: tmpDir });
    await assert.rejects(
      () =>
        pool.runPrompt({
          prompt: "STALE_SLOW_TURN",
          cwd: tmpDir,
          sessionId: seed.sessionId,
          timeoutMs: 100,
        }),
      /timed out after 100ms/i
    );
    assert.equal(pool.getPoolStats().boundSessions, 0);
    assert.equal(pool.getPoolStats().runningWorkers, 0);
    const taintedSlot = pool.slots.get("zcode-1");
    assert.equal(taintedSlot.client.tainted, true);
    assert.equal(taintedSlot.client.proc, null);
    assert.equal(taintedSlot.client.sessionSnapshots.size, 0);

    const followUp = await pool.runPrompt({
      prompt: "AFTER_STALE_TIMEOUT",
      cwd: tmpDir,
      sessionId: seed.sessionId,
    });
    assert.match(followUp.response, /ECHO:AFTER_STALE_TIMEOUT/);
    assert.doesNotMatch(followUp.response, /SLOW_DONE/);
    await delay(1_600);
    assert.doesNotMatch(followUp.response, /SLOW_DONE/);
    assert.equal(pool.getPoolStats().boundSessions, 1);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZcodeAppServerPool dispose rejects queued waiters and does not revive slots", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-dispose-queue-");
  const pool = createPool(MOCK_ZCODE, tmpDir, { maxConcurrency: 1 });
  try {
    const first = pool.runPrompt({ prompt: "SLOW_TURN", cwd: tmpDir });
    await delay(30);
    const second = pool.runPrompt({ prompt: "MUST_NEVER_RUN", cwd: tmpDir });
    await delay(30);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);
    const firstRejected = assert.rejects(first, /disposed|exited/i);
    const secondRejected = assert.rejects(second, /disposed/i);
    pool.dispose();
    assert.equal(pool.disposed, true);
    assert.equal(pool.getPoolStats().queuedWaiters, 0);
    assert.equal(pool.getPoolStats().activeWorkers, 0);
    await firstRejected;
    await secondRejected;
    await assert.rejects(
      () => pool.runPrompt({ prompt: "AFTER_DISPOSE", cwd: tmpDir }),
      /disposed/i
    );
    await assert.rejects(() => pool.closeSession("anything"), /disposed/i);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode worker stdin write errors reject RPCs and late EPIPE never crashes the parent", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-epipe-");
  const pool = createPool(MOCK_ZCODE, tmpDir, { maxConcurrency: 1 });
  try {
    const slot = pool.createSlot();
    await slot.client.ensureStarted();
    const proc = slot.client.proc;
    const stdin = proc.stdin;
    const originalWrite = stdin.write.bind(stdin);
    stdin.write = (payload, callback) => {
      process.nextTick(() => callback?.(new Error("mock EPIPE")));
      return true;
    };
    await assert.rejects(
      () => slot.client.request("debug/hang", {}, 1_000),
      /mock EPIPE/
    );
    stdin.write = originalWrite;
    assert.equal(slot.client.proc, null);

    // Restart, kill the child, then write after dispose. The retained stream
    // error listener must swallow the late EPIPE instead of crashing Node.
    await slot.client.ensureStarted();
    const deadProc = slot.client.proc;
    const deadStdin = deadProc.stdin;
    deadProc.kill("SIGKILL");
    await delay(75);
    pool.dispose();
    try {
      deadStdin.write(`${JSON.stringify({ id: "late", method: "debug/hang" })}\n`, () => {});
    } catch {}
    await delay(150);
    assert.equal(pool.disposed, true);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode decodes real session/event envelopes, filters pre-turn history, and normalizes structured errors/tokens", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-events-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const envelope = await pool.runPrompt({ prompt: "EVENT_ENVELOPE", cwd: tmpDir });
    assert.match(envelope.response, /ENVELOPE_DONE/);
    assert.equal(envelope.toolCalls.length, 1);
    assert.equal(envelope.toolCalls[0].toolCallId, "real-call-1");
    assert.equal(envelope.toolCalls[0].title, "Read");
    assert.equal(envelope.toolCalls[0].status, "completed");

    const streamOnly = await pool.runPrompt({ prompt: "EVENT_TEXT_ONLY", cwd: tmpDir });
    assert.match(streamOnly.response, /EVENT_STREAM_TEXT/);

    const seeded = await pool.runPrompt({ prompt: "SEED_HISTORY", cwd: tmpDir });
    const follow = await pool.runPrompt({
      prompt: "AFTER_HISTORY",
      cwd: tmpDir,
      sessionId: seeded.sessionId,
    });
    assert.match(follow.response, /ECHO:AFTER_HISTORY/);
    assert.doesNotMatch(follow.response, /HIDDEN_OLD_SECRET/);
    assert.doesNotMatch(follow.response, /VISIBLE_OLD_HISTORY/);

    await assert.rejects(
      () => pool.runPrompt({ prompt: "STRUCTURED_ERROR", cwd: tmpDir }),
      (err) => {
        assert.match(err.message, /insufficient quota/i);
        assert.match(err.message, /status=429/);
        assert.equal(
          classifyBackendError(err, "zcode_run").errorKind,
          "quota_exhausted"
        );
        return true;
      }
    );

    const cached = await pool.runPrompt({ prompt: "CACHE_TOKENS", cwd: tmpDir });
    assert.equal(cached.usage.cached_input_tokens, 7);
    assert.equal(cached.usage.cache_read_tokens, 7);
    assert.equal(cached.usage.cache_write_tokens, 3);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode switches back to the initial model on the same session", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-model-roundtrip-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const down = await pool.runPrompt({
      prompt: "MODEL_DOWN",
      cwd: tmpDir,
      model: "glm-4.6",
    });
    assert.equal(down.model, "glm-4.6");
    const back = await pool.runPrompt({
      prompt: "MODEL_BACK",
      cwd: tmpDir,
      sessionId: down.sessionId,
      model: "glm-5",
    });
    assert.equal(back.model, "glm-5");
    assert.equal(back.provider, "zcode");
    assert.match(back.response, /model=zcode\/glm-5/);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("isInvalidSessionError distinguishes transient runtimeNotReady from definitive missing sessions", () => {
  const transient = new Error("zcode app-server error (-32004): runtime not ready");
  transient.code = -32004;
  transient.data = { code: "runtimeNotReady", message: "runtime not ready" };
  assert.equal(isInvalidSessionError(transient), false);
  assert.equal(
    isInvalidSessionError(new Error("temporarily unavailable; runtime not ready")),
    false
  );
  const missing = new Error("zcode app-server error (-32004): unknown session 's-1'");
  missing.code = -32004;
  assert.equal(isInvalidSessionError(missing), true);
  assert.equal(isInvalidSessionError(new Error("session expired")), true);
});

test("ZcodeAppServerPool validates fractional concurrency and keeps slot counts integral", () => {
  const tmpDir = makeTempDir("trihelm-zcode-concurrency-");
  const pool = new ZcodeAppServerPool({
    zcodeBin: MOCK_ZCODE,
    maxConcurrency: 2.5,
    resolveCwd: (cwd) => cwd || tmpDir,
    resolveTimeoutMs: () => 1_000,
    truncate: (s) => s,
    log: () => {},
  });
  try {
    assert.equal(pool.maxConcurrency, 2);
    assert.equal(Number.isInteger(pool.maxConcurrency), true);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mock ZCode fixture rejects jsonrpc fields and validates callback response shapes", async () => {
  const child = spawn(process.execPath, [MOCK_ZCODE], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const notifications = [];
  let completeResolve;
  const completed = new Promise((resolve) => {
    completeResolve = resolve;
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      }
      return;
    }
    if (msg.method === "state.updated" && msg.params?.reason === "prompt_completed") {
      completeResolve(msg.params);
      return;
    }
    if (msg.method) {
      notifications.push(msg);
      if (msg.method === "session/requestRuntimePreferences") {
        child.stdin.write(
          `${JSON.stringify({
            id: msg.id,
            result: { nativeSearchEnhancementsEnabled: "yes" },
          })}\n`
        );
        return;
      }
      if (msg.method === "session/readReplyLanguage") {
        child.stdin.write(
          `${JSON.stringify({
            id: msg.id,
            result: { replyLanguage: "auto", extra: true },
          })}\n`
        );
        return;
      }
      if (msg.method === "interaction/requestOfficialMcpAuthHeaders") {
        child.stdin.write(
          `${JSON.stringify({
            id: msg.id,
            result: { ok: false, reason: "mock" },
          })}\n`
        );
        return;
      }
      if (msg.method === "interaction/requestPermission") {
        child.stdin.write(
          `${JSON.stringify({ id: msg.id, result: { decision: "allow" } })}\n`
        );
        return;
      }
      child.stdin.write(
        `${JSON.stringify({ id: msg.id, error: { code: -32601, message: "mock" } })}\n`
      );
    }
  });
  const rpc = (id, method, params) =>
    new Promise((resolve) => {
      pending.set(id, { resolve });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  try {
    const invalid = await new Promise((resolve) => {
      pending.set("bad-jsonrpc", { resolve });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: "bad-jsonrpc",
          method: "runtime/capabilities",
          params: {},
        })}\n`
      );
    });
    assert.equal(invalid.error.code, -32600);
    assert.match(invalid.error.message, /jsonrpc/i);

    const create = await rpc("create-1", "session/create", {
      workspace: { workspacePath: process.cwd() },
      mode: "build",
      toolDenylist: ["Write"],
      toolAllowlist: ["Read", "Write", "Bash"],
    });
    assert.ok(create.result?.session?.sessionId);

    const rejected = await rpc("send-invalid-allowlist", "session/send", {
      sessionId: create.result.session.sessionId,
      content: "CALLBACKS",
      toolAllowlist: ["Read", "Write", "Bash"],
    });
    assert.equal(rejected.error.code, -32602);
    assert.match(rejected.error.message, /toolAllowlist/i);

    const send = await rpc("send-1", "session/send", {
      sessionId: create.result.session.sessionId,
      content: "CALLBACKS",
      toolDenylist: ["Bash"],
    });
    assert.equal(send.result.accepted, true);
    await completed;
    await delay(25);
    const violations = notifications.filter((msg) => msg.method === "mock/protocolViolation");
    assert.equal(violations.length, 2);
    assert.ok(violations.some((msg) => msg.params.method === "session/requestRuntimePreferences"));
    assert.ok(violations.some((msg) => msg.params.method === "session/readReplyLanguage"));

    const messages = await rpc("messages-1", "session/messages", {
      sessionId: create.result.session.sessionId,
      direction: "forward",
    });
    const callbacksText = messages.result.messages
      .flatMap((message) => message.parts || [])
      .find((part) => typeof part.text === "string" && part.text.startsWith("CALLBACKS_RESULT:"))
      ?.text;
    assert.ok(callbacksText);
    const callbacks = JSON.parse(callbacksText.slice("CALLBACKS_RESULT:".length));
    assert.deepEqual(callbacks.createDenylist, ["Write"]);
    assert.deepEqual(callbacks.sendDenylist, ["Bash"]);
    assert.deepEqual(callbacks.createAllowlist, ["Read", "Write", "Bash"]);
    assert.equal(callbacks.sendAllowlist, null);
    assert.equal(callbacks.write.decision, "deny");
    assert.match(callbacks.write.reason, /mock backend enforced toolDenylist/i);
    assert.equal(callbacks.bash.decision, "deny");
    assert.match(callbacks.bash.reason, /mock backend enforced toolDenylist/i);
  } finally {
    child.kill("SIGTERM");
  }
});

test("a cleanly confirmed session/stop preserves the worker and its session affinity", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-clean-stop-");
  const pool = createPool(MOCK_ZCODE, tmpDir);
  try {
    const seed = await pool.runPrompt({ prompt: "SEED_CLEAN_STOP", cwd: tmpDir });
    await assert.rejects(
      () =>
        pool.runPrompt({
          prompt: "CLEAN_STOP_TURN",
          cwd: tmpDir,
          sessionId: seed.sessionId,
          timeoutMs: 100,
        }),
      /timed out after 100ms/i
    );
    assert.equal(pool.getPoolStats().boundSessions, 1);
    assert.equal(pool.getPoolStats().runningWorkers, 1);
    const follow = await pool.runPrompt({
      prompt: "AFTER_CLEAN_STOP",
      cwd: tmpDir,
      sessionId: seed.sessionId,
    });
    assert.equal(follow.workerId, seed.workerId);
    assert.match(follow.response, /ECHO:AFTER_CLEAN_STOP/);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode synthetic stdout/readline EPIPE errors are handled without crashing", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-synthetic-epipe-");
  const pool = createPool(MOCK_ZCODE, tmpDir, { maxConcurrency: 1 });
  try {
    const slot = pool.createSlot();
    await slot.client.ensureStarted();
    const proc = slot.client.proc;
    assert.doesNotThrow(() => {
      proc.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    });
    assert.equal(slot.client.proc, null);

    await slot.client.ensureStarted();
    const reader = slot.client.rl;
    assert.doesNotThrow(() => {
      reader.emit("error", Object.assign(new Error("readline EPIPE"), { code: "EPIPE" }));
    });
    assert.equal(slot.client.proc, null);
    // Give any stray uncaught EventEmitter error a chance to fail the runner.
    await delay(50);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode buffers pre-ack state.updated and never resolves runPrompt before session/send is accepted", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-preack-buffer-");
  const pool = createPool(MOCK_ZCODE, tmpDir, { maxConcurrency: 1 });
  try {
    const started = Date.now();
    const res = await pool.runPrompt({ prompt: "PREACK_STALE_TURN", cwd: tmpDir });
    assert.match(res.response, /PREACK_DONE/);
    assert.ok(
      Date.now() - started >= 60,
      "the stale pre-ack terminal event must not settle the turn early"
    );
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode waiter handoff restores session ownership before resolving a third acquireSlot", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-waiter-owner-");
  const pool = createPool(MOCK_ZCODE, tmpDir, { maxConcurrency: 2 });
  const sessionId = "session-single-owner";
  try {
    const first = await pool.acquireSlot(sessionId);
    assert.equal(pool.pendingSessions.get(sessionId), first.id);

    const secondPromise = pool.acquireSlot(sessionId);
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);

    // Simulate the bound worker failing while the second caller is queued.
    pool.handleWorkerExit(first.id);
    // The active lease survives until releaseSlot; the queued caller must not
    // let a third acquire bind the same session to a second worker.
    assert.equal(pool.pendingSessions.get(sessionId), first.id);
    assert.equal(pool.sessionToWorker.has(sessionId), false);

    pool.releaseSlot(first);
    const second = await secondPromise;
    assert.equal(second.id, first.id);
    assert.equal(pool.pendingSessions.get(sessionId), first.id);

    const thirdPromise = pool.acquireSlot(sessionId);
    await delay(0);
    assert.equal(pool.getPoolStats().queuedWaiters, 1);
    assert.equal(pool.slots.size, 1, "the third caller must not bind a second slot");

    pool.releaseSlot(second);
    const third = await thirdPromise;
    assert.equal(third.id, first.id);
    pool.releaseSlot(third);
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode reloads a cached allow_all session with the read_only allowlist on session/resume", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-policy-reload-");
  const pool = createPool(MOCK_ZCODE, tmpDir, { maxConcurrency: 1 });
  try {
    const allowed = await pool.runPrompt({
      prompt: "CALLBACKS",
      cwd: tmpDir,
      permissionPolicy: "allow_all",
      allowSensitiveFiles: true,
    });
    const allowedPayload = JSON.parse(allowed.response.slice("CALLBACKS_RESULT:".length));
    assert.equal(allowedPayload.createAllowlist, null);

    const restricted = await pool.runPrompt({
      prompt: "CALLBACKS",
      cwd: tmpDir,
      sessionId: allowed.sessionId,
      permissionPolicy: "read_only",
    });
    const restrictedPayload = JSON.parse(
      restricted.response.slice("CALLBACKS_RESULT:".length)
    );
    assert.equal(restricted.mode, "build");
    assert.deepEqual(restrictedPayload.createAllowlist, ZCODE_READ_ONLY_ALLOWLIST);
    assert.deepEqual(restrictedPayload.createDenylist, ZCODE_MUTATING_DENYLIST);
    assert.equal(restrictedPayload.sendAllowlist, null);
    assert.deepEqual(restrictedPayload.sendDenylist, ZCODE_MUTATING_DENYLIST);
    assert.equal(restrictedPayload.write.decision, "deny");
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZCode reads back session mode when setMode omits it before a restrictive turn", async () => {
  const tmpDir = makeTempDir("trihelm-zcode-mode-readback-");
  const pool = createPool(MOCK_ZCODE, tmpDir, { maxConcurrency: 1 });
  try {
    const seed = await pool.runPrompt({
      prompt: "MODE_SEED_YOLO",
      cwd: tmpDir,
      permissionPolicy: "allow_all",
      allowSensitiveFiles: true,
    });
    const workerId = pool.sessionToWorker.get(seed.sessionId);
    const slot = pool.slots.get(workerId);
    assert.ok(slot);
    const originalRequest = slot.client.request.bind(slot.client);
    let readBackCalled = false;
    slot.client.request = (method, params, timeoutMs, signal) => {
      if (method === "session/setMode") {
        // Apply the mode in the backend, but acknowledge without echoing it.
        return originalRequest(method, params, timeoutMs, signal).then(() => ({}));
      }
      if (method === "session/read") {
        readBackCalled = true;
      }
      return originalRequest(method, params, timeoutMs, signal);
    };
    try {
      const restricted = await pool.runPrompt({
        prompt: "MODE_READBACK_TURN",
        cwd: tmpDir,
        sessionId: seed.sessionId,
        permissionPolicy: "read_only",
      });
      assert.equal(readBackCalled, true);
      assert.equal(restricted.mode, "build");
      assert.match(restricted.response, /mode=build/);
    } finally {
      slot.client.request = originalRequest;
    }
  } finally {
    pool.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
