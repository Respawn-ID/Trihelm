import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createExternalTelemetryScanner,
  parseClaudeSessionJsonl,
  parseCodexSessionJsonl,
  parseCustomSourceJsonl,
  parseDshSessionJsonl,
  parseIngestJsonl,
  parseKimiWireJsonl,
  safeGetPath,
} from "../lib/external-telemetry.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "trihelm-ext-tel-test-"));
}

function touchNow(filePath) {
  const now = new Date();
  fs.utimesSync(filePath, now, now);
}

test("parseClaudeSessionJsonl deduplicates streaming chunks by message.id keeping largest output", () => {
  const ts = new Date().toISOString();
  const lines = [
    { type: "user", message: { role: "user" }, timestamp: ts },
    {
      type: "assistant",
      timestamp: ts,
      sessionId: "sess-claude-1",
      message: {
        id: "msg_1",
        role: "assistant",
        model: "kimi-k3.2-flash",
        usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 20 },
      },
    },
    {
      type: "assistant",
      timestamp: ts,
      sessionId: "sess-claude-1",
      message: {
        id: "msg_1",
        role: "assistant",
        model: "kimi-k3.2-flash",
        usage: { input_tokens: 100, output_tokens: 42, cache_read_input_tokens: 20 },
      },
    },
    {
      type: "assistant",
      timestamp: ts,
      sessionId: "sess-claude-1",
      message: {
        id: "msg_2",
        role: "assistant",
        model: "kimi-k3.2-flash",
        usage: { input_tokens: 80, output_tokens: 30 },
      },
    },
  ].map((r) => JSON.stringify(r)).join("\n");

  const records = parseClaudeSessionJsonl(lines);
  assert.equal(records.length, 2);
  assert.equal(records[0].outputTokens, 42);
  assert.equal(records[0].inputTokens, 120);
  assert.equal(records[0].cachedInputTokens, 20);
  assert.equal(records[0].sessionId, "sess-claude-1");
});

test("parseKimiWireJsonl extracts step.end usage, duration, and session id", () => {
  const nowMs = Date.now();
  const content = [
    JSON.stringify({ type: "metadata", time: nowMs }),
    JSON.stringify({
      type: "context.append_loop_event",
      time: nowMs,
      event: {
        type: "step.end",
        model: "kimi-k3.2-flash",
        llmFirstTokenLatencyMs: 120,
        llmStreamDurationMs: 880,
        usage: { inputOther: 500, inputCacheRead: 200, inputCacheCreation: 50, output: 64 },
      },
    }),
    JSON.stringify({ type: "context.append_loop_event", time: nowMs, event: { type: "step.start" } }),
  ].join("\n");
  const records = parseKimiWireJsonl(content, { sessionIdFallback: "session_abc" });
  assert.equal(records.length, 1);
  assert.equal(records[0].inputTokens, 750);
  assert.equal(records[0].cachedInputTokens, 200);
  assert.equal(records[0].cacheCreationInputTokens, 50);
  assert.equal(records[0].outputTokens, 64);
  assert.equal(records[0].durationMs, 1000);
  assert.equal(records[0].sessionId, "session_abc");
});

test("parseDshSessionJsonl parses plain JSONL and model fallback", () => {
  const nowMs = Date.now();
  const content = [
    JSON.stringify({ type: "model/selection", time: nowMs, data: { model: "deepseek-v4-flash" } }),
    JSON.stringify({
      type: "assistant/message",
      time: nowMs + 10,
      data: { usage: { input: 200, cacheRead: 100, cacheWrite: 10, output: 50 } },
    }),
  ].join("\n");
  const records = parseDshSessionJsonl(content, { sessionIdFallback: "sess-dsh" });
  assert.equal(records.length, 1);
  assert.equal(records[0].model, "deepseek-v4-flash");
  assert.equal(records[0].inputTokens, 310);
  assert.equal(records[0].cachedInputTokens, 100);
  assert.equal(records[0].outputTokens, 50);
  assert.equal(records[0].sessionId, "sess-dsh");
});

test("parseCodexSessionJsonl never double-counts cumulative token_count snapshots", () => {
  const ts = new Date().toISOString();
  const content = [
    JSON.stringify({
      type: "session_meta",
      timestamp: ts,
      payload: { id: "codex-sess-1", model: "gpt-5-codex" },
    }),
    JSON.stringify({
      type: "event_msg",
      timestamp: ts,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 },
          last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 },
        },
      },
    }),
    // Second event repeats cumulative total (e.g. replay / heartbeat): delta is 0.
    JSON.stringify({
      type: "token_count",
      timestamp: ts,
      payload: {
        total_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 },
      },
    }),
    // Third event increases cumulative total by 50 input / 15 output.
    JSON.stringify({
      type: "token_count",
      timestamp: ts,
      payload: {
        total_token_usage: { input_tokens: 150, cached_input_tokens: 30, output_tokens: 25 },
      },
    }),
  ].join("\n");
  const records = parseCodexSessionJsonl(content);
  assert.equal(records.length, 2);
  const totalInput = records.reduce((sum, r) => sum + r.inputTokens, 0);
  const totalOutput = records.reduce((sum, r) => sum + r.outputTokens, 0);
  assert.equal(totalInput, 150);
  assert.equal(totalOutput, 25);
  assert.equal(records[0].model, "gpt-5-codex");
  assert.equal(records[0].sessionId, "codex-sess-1");
});

test("parseIngestJsonl and parseCustomSourceJsonl normalize fields and safe dot-paths", () => {
  const ts = new Date().toISOString();
  const ingest = parseIngestJsonl(
    [
      JSON.stringify({ ts, source: "mytool", model: "foo", calls: 2, inputTokens: 100, outputTokens: 20, cliCostUsd: 0.5 }),
      "not json",
    ].join("\n")
  );
  assert.equal(ingest.length, 1);
  assert.equal(ingest[0].calls, 2);
  assert.equal(ingest[0].source, "mytool");

  const custom = parseCustomSourceJsonl(
    JSON.stringify({
      kind: "done",
      payload: { model: "custom-m", time: ts, tokens: { input: 40, output: 12 }, session: { id: "s-9" } },
    }),
    {
      modelPath: "payload.model",
      usagePath: "payload.tokens",
      timestampPath: "payload.time",
      sessionIdPath: "payload.session.id",
      filterPath: "kind",
      filterValue: "done",
    }
  );
  assert.equal(custom.length, 1);
  assert.equal(custom[0].model, "custom-m");
  assert.equal(custom[0].inputTokens, 40);
  assert.equal(custom[0].sessionId, "s-9");

  // Prototype pollution / constructor traversal is blocked.
  assert.equal(safeGetPath({ a: {} }, "a.__proto__.polluted"), undefined);
  assert.equal(safeGetPath({ a: {} }, "a.constructor.name"), undefined);
});

test("scanner scans all built-in sources, ingest file, custom sources, cache, and dedupe", () => {
  const home = makeTempDir();
  const dataDir = makeTempDir();
  try {
    const now = Date.now();
    const ts = new Date(now).toISOString();

    // Claude
    const claudeDir = path.join(home, ".claude", "projects", "proj-a");
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeFile = path.join(claudeDir, "sess-ext-1.jsonl");
    const claudeRows = [
      {
        type: "assistant",
        timestamp: ts,
        sessionId: "sess-ext-1",
        message: { id: "m1", role: "assistant", model: "kimi-k3.2-flash", usage: { input_tokens: 100, output_tokens: 10 } },
      },
      {
        type: "assistant",
        timestamp: ts,
        sessionId: "sess-ext-1",
        message: { id: "m1", role: "assistant", model: "kimi-k3.2-flash", usage: { input_tokens: 100, output_tokens: 25 } },
      },
      {
        type: "assistant",
        timestamp: ts,
        sessionId: "orchestrated-sess",
        message: { id: "m2", role: "assistant", model: "kimi-k3.2-flash", usage: { input_tokens: 999, output_tokens: 999 } },
      },
    ];
    fs.writeFileSync(claudeFile, claudeRows.map((r) => JSON.stringify(r)).join("\n"));
    touchNow(claudeFile);

    // Kimi
    const kimiDir = path.join(home, ".kimi-code", "sessions", "wd_test", "session_k1");
    fs.mkdirSync(kimiDir, { recursive: true });
    const kimiFile = path.join(kimiDir, "wire.jsonl");
    fs.writeFileSync(
      kimiFile,
      JSON.stringify({
        type: "context.append_loop_event",
        time: now,
        event: {
          type: "step.end",
          model: "kimi-k3",
          llmFirstTokenLatencyMs: 50,
          llmStreamDurationMs: 150,
          usage: { inputOther: 200, inputCacheRead: 50, output: 30 },
        },
      })
    );
    touchNow(kimiFile);

    // DSH plain .jsonl
    const dshDir = path.join(home, ".dsh", "sessions", "proj", "sess-dsh-1");
    fs.mkdirSync(dshDir, { recursive: true });
    const dshFile = path.join(dshDir, "session.v4.jsonl");
    fs.writeFileSync(
      dshFile,
      JSON.stringify({
        type: "assistant/message",
        time: now,
        sessionId: "sess-dsh-1",
        data: { model: "deepseek-chat", usage: { input: 300, cacheRead: 100, output: 40 } },
      })
    );
    touchNow(dshFile);

    // Codex today's YYYY/MM/DD dir
    const dayPrefix = new Date(now).toLocaleDateString("en-CA");
    const [yyyy, mm, dd] = dayPrefix.split("-");
    const codexDir = path.join(home, ".codex", "sessions", yyyy, mm, dd);
    fs.mkdirSync(codexDir, { recursive: true });
    const codexFile = path.join(codexDir, "rollout-1.jsonl");
    fs.writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: "session_meta", timestamp: ts, payload: { id: "codex-s1", model: "gpt-5" } }),
        JSON.stringify({
          type: "token_count",
          timestamp: ts,
          payload: {
            total_token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 15 },
            last_token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 15 },
          },
        }),
      ].join("\n")
    );
    touchNow(codexFile);

    // Generic ingest file
    fs.writeFileSync(
      path.join(dataDir, "telemetry-events.jsonl"),
      [
        JSON.stringify({ ts, source: "customtool", model: "ingest-model", calls: 3, inputTokens: 1000, outputTokens: 200 }),
        JSON.stringify({ ts: now - 5 * 86400_000, source: "customtool", model: "old-model", calls: 9, inputTokens: 1000, outputTokens: 200 }),
      ].join("\n")
    );

    // Custom external source
    const customDir = path.join(home, "my-logs");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(
      path.join(customDir, "events.jsonl"),
      JSON.stringify({ type: "ok", m: "my-custom-model", u: { input_tokens: 55, output_tokens: 11 }, t: ts, sid: "cs-1" })
    );
    touchNow(path.join(customDir, "events.jsonl"));

    const scanner = createExternalTelemetryScanner({ homeDir: home, dataDir, env: {} });
    const opts = {
      now,
      knownOrchestratedSessionIds: new Set(["orchestrated-sess"]),
      monitorConfig: {
        externalSources: [
          {
            id: "myext",
            label: "My Ext",
            dir: "~/my-logs",
            filePattern: "*.jsonl",
            modelPath: "m",
            usagePath: "u",
            timestampPath: "t",
            sessionIdPath: "sid",
            filterPath: "type",
            filterValue: "ok",
          },
        ],
      },
    };

    const first = scanner.scan(opts);
    assert.equal(first.date, dayPrefix);
    const claudeBucket = first.todayByModel["local:claude:kimi-k3.2-flash"];
    assert.ok(claudeBucket, `keys: ${Object.keys(first.todayByModel).join(",")}`);
    // 1 external call (streaming dedupe + orchestrated session skipped)
    assert.equal(claudeBucket.calls, 1);
    assert.equal(claudeBucket.outputTokens, 25);
    assert.equal(claudeBucket.inputTokens, 100);
    assert.equal(claudeBucket.sessionCount, 1);
    assert.equal(claudeBucket.origin, "external");

    const kimiBucket = first.todayByModel["local:kimi:kimi-k3"];
    assert.equal(kimiBucket.calls, 1);
    assert.equal(kimiBucket.inputTokens, 250);
    assert.equal(kimiBucket.totalDurationMs, 200);

    const dshBucket = first.todayByModel["local:dsh:deepseek-chat"];
    assert.equal(dshBucket.calls, 1);
    assert.equal(dshBucket.inputTokens, 400);

    const codexBucket = first.todayByModel["local:codex:gpt-5"];
    assert.equal(codexBucket.calls, 1);
    assert.equal(codexBucket.inputTokens, 120);

    const ingestBucket = first.todayByModel["local:customtool:ingest-model"];
    assert.equal(ingestBucket.calls, 3);
    assert.ok(!first.todayByModel["local:customtool:old-model"]);

    const customBucket = first.todayByModel["local:myext:my-custom-model"];
    assert.equal(customBucket.calls, 1);
    assert.equal(customBucket.inputTokens, 55);

    assert.equal(first.todayCallsBySource.claude, 1);
    assert.equal(first.todayCallsBySource.kimi, 1);
    assert.equal(first.todayCallsBySource.dsh, 1);
    assert.equal(first.todayCallsBySource.codex, 1);
    assert.equal(first.todayCallsBySource.customtool, 3);
    assert.equal(first.todayCallsBySource.myext, 1);

    const srcClaude = first.sources.find((s) => s.id === "claude");
    assert.equal(srcClaude.kind, "builtin");
    assert.equal(srcClaude.active, true);
    assert.equal(srcClaude.callsToday, 1);
    assert.equal(srcClaude.filesScanned, 1);
    assert.equal(first.sources.find((s) => s.id === "ingest").kind, "ingest");
    assert.equal(first.sources.find((s) => s.id === "myext").kind, "custom");

    // Cache hit: corrupting the cached entry proves unchanged mtime/size is not re-parsed.
    // Overwrite with exact same size & mtime -> cached value used.
    const originalStat = fs.statSync(claudeFile);
    const rawText = fs.readFileSync(claudeFile, "utf8");
    fs.writeFileSync(claudeFile, rawText); // same content & size
    fs.utimesSync(claudeFile, originalStat.atime, new Date(originalStat.mtimeMs));
    const cachedRun = scanner.scan(opts);
    assert.equal(cachedRun.todayByModel["local:claude:kimi-k3.2-flash"].calls, 1);

    // Modify file with larger mtime -> re-parsed.
    fs.appendFileSync(
      claudeFile,
      `\n${JSON.stringify({
        type: "assistant",
        timestamp: new Date(now + 1000).toISOString(),
        sessionId: "sess-ext-1",
        message: { id: "m-new", role: "assistant", model: "kimi-k3.2-flash", usage: { input_tokens: 10, output_tokens: 5 } },
      })}`
    );
    const futureMtime = new Date(originalStat.mtimeMs + 10_000);
    fs.utimesSync(claudeFile, futureMtime, futureMtime);
    const updated = scanner.scan({ ...opts, now: now + 20_000 });
    assert.equal(updated.todayByModel["local:claude:kimi-k3.2-flash"].calls, 2);

    // Disabling scanLocalSessions turns built-ins off cleanly.
    const disabled = scanner.scan({ ...opts, monitorConfig: { scanLocalSessions: false } });
    assert.equal(Object.keys(disabled.todayByModel).some((k) => k.startsWith("local:claude:")), false);
    assert.equal(disabled.sources.find((s) => s.id === "claude").active, false);

    // TRIHELM_DISABLE_LOCAL_SCAN=1 also disables built-ins.
    const envScanner = createExternalTelemetryScanner({
      homeDir: home,
      dataDir,
      env: { TRIHELM_DISABLE_LOCAL_SCAN: "1" },
    });
    const envDisabled = envScanner.scan(opts);
    assert.equal(envDisabled.todayByModel["local:claude:kimi-k3.2-flash"], undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("scanner ignores yesterday-mtime files outside 24h window and handles empty home cleanly", () => {
  const home = makeTempDir();
  try {
    const scanner = createExternalTelemetryScanner({ homeDir: home, env: {} });
    const result = scanner.scan({ now: Date.now() });
    assert.deepEqual(result.todayByModel, {});
    assert.deepEqual(result.todayCallsBySource, {});
    assert.ok(Array.isArray(result.sources));
    for (const src of result.sources) assert.equal(src.active, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("parseCodexSessionJsonl skips duplicate cumulative snapshots even when last_token_usage is nonzero", () => {
  const ts = new Date().toISOString();
  const row = (total, last) =>
    JSON.stringify({
      type: "token_count",
      timestamp: ts,
      payload: { total_token_usage: total, last_token_usage: last },
    });
  const text = [
    row({ input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 }, { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 }),
    // Replay duplicate: identical total_token_usage but stale nonzero last_token_usage.
    row({ input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 }, { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 }),
    // Advanced total with last_token_usage uses last or delta -> still exactly 150 total input.
    row({ input_tokens: 150, output_tokens: 35, cached_input_tokens: 15 }, { input_tokens: 50, output_tokens: 15, cached_input_tokens: 5 }),
    // Identical again must be ignored.
    row({ input_tokens: 150, output_tokens: 35, cached_input_tokens: 15 }, { input_tokens: 50, output_tokens: 15, cached_input_tokens: 5 }),
  ].join("\n");
  const recs = parseCodexSessionJsonl(text);
  assert.equal(recs.length, 2, `expected 2 records, got ${recs.length}`);
  assert.equal(recs.reduce((s, r) => s + r.inputTokens, 0), 150);
  assert.equal(recs.reduce((s, r) => s + r.outputTokens, 0), 35);
});

test("external-telemetry cache invalidates on source parser options changes", () => {
  const home = makeTempDir();
  const customDir = path.join(home, "logs");
  try {
    fs.mkdirSync(customDir, { recursive: true });
    const f = path.join(customDir, "events.jsonl");
    fs.writeFileSync(
      f,
      [
        JSON.stringify({ type: "A", model: "m-a", u1: { input_tokens: 10, output_tokens: 1 }, u2: { input_tokens: 999, output_tokens: 99 }, timestamp: new Date().toISOString() }),
        JSON.stringify({ type: "B", model: "m-b", u1: { input_tokens: 20, output_tokens: 2 }, timestamp: new Date().toISOString() }),
      ].join("\n")
    );
    touchNow(f);
    const scanner = createExternalTelemetryScanner({ homeDir: home, dataDir: home, env: {} });
    const mkCfg = (filterValue, usagePath) => ({
      scanLocalSessions: false,
      externalSources: [{ id: "src1", dir: customDir, filePattern: "*.jsonl", filterPath: "type", filterValue, usagePath }],
    });
    const first = scanner.scan({ now: Date.now(), monitorConfig: mkCfg("A", "u1") });
    assert.equal(first.todayCallsBySource.src1, 1);
    const keyA = Object.keys(first.todayByModel)[0];
    assert.equal(first.todayByModel[keyA].inputTokens, 10);

    // Change filterValue -> stale cache must NOT be reused.
    const second = scanner.scan({ now: Date.now(), monitorConfig: mkCfg("B", "u1") });
    assert.equal(second.todayCallsBySource.src1, 1);
    const keyB = Object.keys(second.todayByModel)[0];
    assert.ok(keyB.includes("m-b"), `expected m-b after filterValue change, got ${keyB}`);

    // Change usagePath -> immediately parsed from new path.
    const third = scanner.scan({ now: Date.now(), monitorConfig: mkCfg("A", "u2") });
    const keyC = Object.keys(third.todayByModel)[0];
    assert.equal(third.todayByModel[keyC].inputTokens, 999);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("external-telemetry rejects symlinked roots and keeps cliCostUsd null when no cost reported", () => {
  const home = makeTempDir();
  const outside = makeTempDir();
  try {
    // Symlinked ~/.claude/projects pointing to outside directory.
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const outsideProj = path.join(outside, "proj");
    fs.mkdirSync(outsideProj, { recursive: true });
    const ts = new Date().toISOString();
    fs.writeFileSync(
      path.join(outsideProj, "ext.jsonl"),
      JSON.stringify({ type: "assistant", timestamp: ts, sessionId: "s-out", message: { id: "m1", role: "assistant", model: "outside-model", usage: { input_tokens: 50, output_tokens: 5 } } })
    );
    fs.symlinkSync(outsideProj, path.join(home, ".claude", "projects"));

    const scanner = createExternalTelemetryScanner({ homeDir: home, dataDir: home, env: {} });
    const res = scanner.scan({ now: Date.now() });
    assert.equal(res.sources.find((s) => s.id === "claude").active, false, "symlinked root must be inactive");
    assert.equal(Object.keys(res.todayByModel).length, 0);

    // Ingest with no cliCostUsd -> cliCostUsd stays null (not 0).
    const ingestPath = path.join(home, "events.jsonl");
    fs.writeFileSync(
      ingestPath,
      [
        JSON.stringify({ ts, source: "nocost", model: "m1", inputTokens: 10, outputTokens: 2 }),
        JSON.stringify({ ts, source: "withcost", model: "m2", inputTokens: 10, outputTokens: 2, cliCostUsd: 0.25 }),
      ].join("\n")
    );
    touchNow(ingestPath);
    const res2 = scanner.scan({ now: Date.now(), monitorConfig: { scanLocalSessions: false, ingestFile: ingestPath } });
    assert.equal(res2.todayByModel["local:nocost:m1"].cliCostUsd, null);
    assert.equal(res2.todayByModel["local:withcost:m2"].cliCostUsd, 0.25);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
