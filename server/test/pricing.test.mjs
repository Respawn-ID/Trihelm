import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import {
  CANONICAL_PROVIDERS,
  DEFAULT_MODELS_DEV_URL,
  DEFAULT_PRICING_TTL_HOURS,
  calculateUsageCost,
  compactModelsDevCatalog,
  compactOpenAiModelsPricing,
  createPricingManager,
  discoverLocalGatewayPricingTargets,
  fetchSecondaryModelsPricing,
  inferCatalogModelFamily,
  matchCatalogEntry,
  cleanModelIdentifier,
  normalizeTokenUsage,
  resolveModelPricing,
  resolveSafeRedirect,
  sanitizeSecondaryUrl,
  splitModelKey,
} from "../lib/pricing.mjs";
import {
  baseEnv,
  makeTempDir,
  makeTempGitRepo,
  readPayload,
  startMcpServer,
} from "./helpers.mjs";

function makeRawApi() {
  return {
    deepseek: {
      id: "deepseek",
      name: "DeepSeek",
      models: {
        "deepseek-flash": {
          id: "deepseek-flash",
          name: "DeepSeek V4.1 Flash 1214",
          canonical_model_id: "deepseek-flash",
          cost: { input: 0.15, output: 0.6, cache_read: 0.003, reasoning: 0.6 },
        },
        "deepseek-v4-flash": {
          id: "deepseek-v4-flash",
          name: "DeepSeek V4 Flash",
          canonical_model_id: "deepseek-flash",
          cost: { input: 0.2, output: 0.8 },
        },
        "deepseek-chat": {
          id: "deepseek-chat",
          name: "DeepSeek Chat",
          cost: { input: 0.27, output: 1.1, cache_write: 0.4 },
        },
        "deepseek-negative-cache": {
          id: "deepseek-negative-cache",
          name: "DeepSeek Negative Cache",
          cost: { input: 1, output: 2, cache_read: -1, reasoning: 2 },
        },
        "deepseek-invalid": {
          id: "deepseek-invalid",
          name: "DeepSeek Missing Output",
          cost: { input: 1, output: -5 },
        },
      },
    },
    openai: {
      id: "openai",
      name: "OpenAI",
      models: {
        "gpt-6.3-astra": {
          id: "gpt-6.3-astra",
          name: "GPT-6.3 Astra",
          cost: { input: 2.5, output: 10, cache_read: 0.25, reasoning: 15 },
        },
        "gpt-6.3-astra-healthcare": {
          id: "gpt-6.3-astra-healthcare",
          name: "GPT-6.3 Astra Healthcare",
          cost: { input: 5, output: 20 },
        },
        "gpt-6.3-sol": {
          id: "gpt-6.3-sol",
          name: "GPT-6.3 Sol",
          cost: { input: 3, output: 12 },
        },
      },
    },
    anthropic: {
      id: "anthropic",
      name: "Anthropic",
      models: {
        "claude-opus-5-5": {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          canonical_model_id: "claude-opus-5-5",
          cost: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
        },
      },
    },
    openrouter: {
      id: "openrouter",
      name: "OpenRouter",
      models: {
        "claude-opus-5-5": {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5 (reseller)",
          cost: { input: 99, output: 99 },
        },
      },
    },
    zhipuai: {
      id: "zhipuai",
      name: "Zhipu AI",
      models: {
        "glm-5.3": {
          id: "glm-5.3",
          name: "GLM-5.3",
          cost: { input: 0.6, output: 2.2 },
        },
      },
    },
  };
}

function startPricingHttpServer(getState) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const state = getState();
      state.requests.push({
        url: req.url,
        ifNoneMatch: req.headers["if-none-match"] || null,
      });
      const respond = () => {
        if (state.mode === "error") {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("server error");
          return;
        }
        if (state.mode === "invalid-json") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{ not json");
          return;
        }
        if (state.mode === "error-payload") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "bad" } }));
          return;
        }
        if (state.mode === "always-304") {
          res.writeHead(304, { ETag: state.etag || '"forced"' });
          res.end();
          return;
        }
        if (
          state.mode === "auto" &&
          state.etag &&
          (req.headers["if-none-match"] || "") === state.etag
        ) {
          res.writeHead(304, { ETag: state.etag });
          res.end();
          return;
        }
        const body = JSON.stringify(state.payload);
        res.writeHead(200, {
          "Content-Type": "application/json",
          ...(state.etag ? { ETag: state.etag } : {}),
        });
        res.end(body);
      };
      if (state.delayMs > 0) setTimeout(respond, state.delayMs);
      else respond();
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/api.json` });
    });
  });
}

function closeHttpServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("compactModelsDevCatalog keeps only valid numeric cost entries and metadata", () => {
  assert.equal(DEFAULT_MODELS_DEV_URL, "https://models.dev/api.json");
  assert.equal(DEFAULT_PRICING_TTL_HOURS, 24);
  assert.ok(CANONICAL_PROVIDERS.includes("deepseek"));
  assert.ok(CANONICAL_PROVIDERS.includes("zhipuai"));

  const catalog = compactModelsDevCatalog(makeRawApi(), {
    sourceUrl: "https://example.test/api.json",
    fetchedAt: "2026-12-20T08:30:00.000Z",
    etag: '"abc"',
  });

  assert.equal(catalog.schemaVersion, 1);
  assert.equal(catalog.sourceUrl, "https://example.test/api.json");
  assert.equal(catalog.fetchedAt, "2026-12-20T08:30:00.000Z");
  assert.equal(catalog.etag, '"abc"');
  assert.equal(catalog.providerCount, 5);
  // deepseek: 4 valid (invalid output skipped); openai 3; anthropic 1; openrouter 1; zhipuai 1
  assert.equal(catalog.modelCount, 10);
  assert.deepEqual(catalog.entries["deepseek/deepseek-flash"], {
    provider: "deepseek",
    id: "deepseek-flash",
    name: "DeepSeek V4.1 Flash 1214",
    canonicalId: "deepseek-flash",
    cost: { input: 0.15, output: 0.6, cache_read: 0.003, reasoning: 0.6 },
  });
  assert.equal(catalog.entries["deepseek/deepseek-invalid"], undefined);
  assert.deepEqual(catalog.entries["deepseek/deepseek-negative-cache"].cost, {
    input: 1,
    output: 2,
    reasoning: 2,
  });
  assert.equal(catalog.entries["deepseek/deepseek-chat"].cost.cache_write, 0.4);
});

test("automatic models.dev matching resolves backends, resellers, variants, and tags", () => {
  const catalog = compactModelsDevCatalog(makeRawApi());

  // Gateway-prefixed bare names -> canonical provider via name token matching.
  const deepseekHit = matchCatalogEntry("group/auto-deepseek-v4-1-flash", catalog);
  assert.equal(deepseekHit.entryKey, "deepseek/deepseek-flash");
  assert.deepEqual(
    resolveModelPricing("group/auto-deepseek-v4-1-flash", { catalog }),
    {
      source: "models.dev",
      matchedId: "deepseek/deepseek-flash",
      matchedName: "DeepSeek V4.1 Flash 1214",
      rate: { input: 0.15, output: 0.6, cache_read: 0.003, reasoning: 0.6 },
    }
  );

  // Codex backend prefix does not confuse matching; specialized variants are avoided.
  const codexHit = resolveModelPricing("codex:gpt-6.3-astra", { catalog });
  assert.equal(codexHit.source, "models.dev");
  assert.equal(codexHit.matchedId, "openai/gpt-6.3-astra");
  assert.equal(codexHit.rate.input, 2.5);

  // Dated version fallback strips the trailing date and matches the base model.
  const datedHit = resolveModelPricing("gpt-6.3-astra-20260401", { catalog });
  assert.equal(datedHit.matchedId, "openai/gpt-6.3-astra");

  // Explicitly asking for a specialized variant matches that variant.
  const variantHit = resolveModelPricing("gpt-6.3-astra-healthcare", { catalog });
  assert.equal(variantHit.matchedId, "openai/gpt-6.3-astra-healthcare");

  // Dots/hyphens are normalized and canonical providers beat resellers.
  const opusHit = resolveModelPricing("claude-opus-5.5", { catalog });
  assert.equal(opusHit.matchedId, "anthropic/claude-opus-5-5");
  assert.equal(opusHit.rate.input, 15);

  // Context-window tags such as [1m] are stripped.
  const taggedHit = resolveModelPricing("claude-opus-5-5[1m]", { catalog });
  assert.equal(taggedHit.matchedId, "anthropic/claude-opus-5-5");

  // Exact dotted ids and bare names resolve cleanly.
  const glmHit = resolveModelPricing("glm-5.3", { catalog });
  assert.equal(glmHit.matchedId, "zhipuai/glm-5.3");
  assert.equal(glmHit.rate.output, 2.2);

  // Never confuse tiers (astra vs sol) or unrelated models.
  assert.equal(
    resolveModelPricing("gpt-6.3-astra", { catalog }).matchedId,
    "openai/gpt-6.3-astra"
  );
  assert.equal(resolveModelPricing("totally-unknown-model", { catalog }), null);
});

test("strict compound tier modifiers never match a different tier variant", () => {
  const flashLiteOnly = compactModelsDevCatalog({
    google: {
      id: "google",
      models: {
        "gemini-2.5-flash-lite": {
          id: "gemini-2.5-flash-lite",
          name: "Gemini 2.5 Flash Lite",
          cost: { input: 0.1, output: 0.4 },
        },
      },
    },
  });

  // Querying plain flash must never resolve to flash-lite.
  assert.equal(resolveModelPricing("gemini-2.5-flash", { catalog: flashLiteOnly }), null);
  // Explicitly asking for flash-lite still matches.
  assert.equal(
    resolveModelPricing("gemini-2.5-flash-lite", { catalog: flashLiteOnly }).matchedId,
    "google/gemini-2.5-flash-lite"
  );

  const proVariantsOnly = compactModelsDevCatalog({
    openai: {
      id: "openai",
      models: {
        "gpt-7-pro-mini": {
          id: "gpt-7-pro-mini",
          name: "GPT-7 Pro Mini",
          cost: { input: 1, output: 2 },
        },
        "gpt-7-pro-max": {
          id: "gpt-7-pro-max",
          name: "GPT-7 Pro Max",
          cost: { input: 3, output: 4 },
        },
      },
    },
  });
  assert.equal(resolveModelPricing("gpt-7-pro", { catalog: proVariantsOnly }), null);
  assert.equal(
    resolveModelPricing("gpt-7-pro-mini", { catalog: proVariantsOnly }).matchedId,
    "openai/gpt-7-pro-mini"
  );
});

test("first-party home provider beats canonical reseller for the same model", () => {
  const catalog = compactModelsDevCatalog({
    deepseek: {
      id: "deepseek",
      name: "DeepSeek",
      models: {
        "deepseek-flash": {
          id: "deepseek-flash",
          name: "DeepSeek V4.1 Flash 1214",
          cost: { input: 0.15, output: 0.6 },
        },
      },
    },
    alibaba: {
      id: "alibaba",
      name: "Alibaba",
      models: {
        "deepseek-v4.1-flash-1214": {
          id: "deepseek-v4.1-flash-1214",
          name: "DeepSeek V4.1 Flash 1214 (Alibaba)",
          cost: { input: 9.9, output: 9.9 },
        },
      },
    },
  });

  assert.ok(catalog.entries["deepseek/deepseek-flash"]);
  assert.ok(catalog.entries["alibaba/deepseek-v4.1-flash-1214"]);

  const resolved = resolveModelPricing("cc:group/auto-deepseek-v4-1-flash", { catalog });
  assert.ok(resolved, "expected a models.dev match");
  assert.equal(resolved.source, "models.dev");
  assert.equal(resolved.matchedId, "deepseek/deepseek-flash");
  assert.equal(resolved.rate.input, 0.15);
  assert.equal(resolved.rate.output, 0.6);
});

test("user overrides and aliases take precedence over automatic models.dev matching", () => {
  const catalog = compactModelsDevCatalog(makeRawApi());
  const profilePricing = {
    sourceUrl: "https://models.dev/api.json",
    autoSync: true,
    ttlHours: 24,
    fallbackToCliCost: true,
    models: {
      "codex:gpt-6.3-astra": {
        input: 1,
        output: 2,
        cache_read: 0.5,
        cache_write: 0.25,
        reasoning: 3,
      },
      "gpt-6.3-sol": { input: 9, output: 9 },
      "deepseek-v4-1-flash": "deepseek/deepseek-flash",
      "claude-opus-5-5": { free: true },
      "custom-model": { input: 4, output: 8, cacheRead: 1, cacheWrite: 2 },
    },
  };

  // 1) backend:model exact override wins over model-level and catalog.
  const backendOverride = resolveModelPricing("codex:gpt-6.3-astra", {
    catalog,
    profilePricing,
  });
  assert.equal(backendOverride.source, "custom");
  assert.equal(backendOverride.matchedId, "codex:gpt-6.3-astra");
  assert.deepEqual(backendOverride.rate, {
    input: 1,
    output: 2,
    cache_read: 0.5,
    cache_write: 0.25,
    reasoning: 3,
  });

  // 2) model-level override beats catalog when no backend-specific key exists.
  const modelOverride = resolveModelPricing("codex:gpt-6.3-sol", {
    catalog,
    profilePricing,
  });
  assert.equal(modelOverride.source, "custom");
  assert.equal(modelOverride.matchedId, "gpt-6.3-sol");
  assert.deepEqual(modelOverride.rate, { input: 9, output: 9 });

  // 3) String aliases resolve through models.dev after normalization.
  const aliasHit = resolveModelPricing("group/auto-deepseek-v4-1-flash", {
    catalog,
    profilePricing,
  });
  assert.equal(aliasHit.source, "custom-alias");
  assert.equal(aliasHit.matchedId, "deepseek/deepseek-flash");
  assert.equal(aliasHit.aliasTarget, "deepseek/deepseek-flash");
  assert.deepEqual(aliasHit.rate, { input: 0.15, output: 0.6, cache_read: 0.003, reasoning: 0.6 });

  const normalizedAliasHit = resolveModelPricing("dsh:auto/deepseek-v4.1-flash", {
    catalog,
    profilePricing,
  });
  assert.equal(normalizedAliasHit.source, "custom-alias");
  assert.equal(normalizedAliasHit.matchedId, "deepseek/deepseek-flash");

  // 4) { free: true } yields a zero-cost custom match.
  const freeHit = resolveModelPricing("claude-opus-5-5", { catalog, profilePricing });
  assert.equal(freeHit.source, "custom");
  assert.equal(freeHit.matchedId, "custom:free");
  assert.deepEqual(freeHit.rate, {
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
  });

  // 5) camelCase cacheRead/cacheWrite keys are tolerated.
  const camelHit = resolveModelPricing("custom-model", { catalog, profilePricing });
  assert.equal(camelHit.source, "custom");
  assert.deepEqual(camelHit.rate, { input: 4, output: 8, cache_read: 1, cache_write: 2 });

  // 6) Unmatched model returns null (caller may fall back to CLI cost).
  assert.equal(
    resolveModelPricing("totally-unknown-model", { catalog, profilePricing }),
    null
  );
});

test("normalizeTokenUsage and calculateUsageCost handle camelCase and snake_case without double counting", () => {
  // camelCase cc_run payload with explicit uncached input + cache creation.
  const ccUsage = normalizeTokenUsage({
    inputTokens: 150,
    uncachedInputTokens: 120,
    cachedInputTokens: 30,
    cacheCreationInputTokens: 0,
    outputTokens: 45,
    thinkingTokens: 10,
    costUsd: 0.0123,
  });
  assert.deepEqual(ccUsage, {
    inputTokens: 150,
    uncachedInputTokens: 120,
    cachedInputTokens: 30,
    cacheCreationInputTokens: 0,
    outputTokens: 45,
    thinkingTokens: 10,
    costUsd: 0.0123,
  });
  const ccRate = { input: 2, output: 10, cache_read: 0.5, cache_write: 2.5, reasoning: 10 };
  // thinking tokens are included in outputTokens: 35 plain * 10 + 10 reasoning * 10.
  assert.equal(calculateUsageCost(ccUsage, ccRate), 0.000705);

  // snake_case codex_run payload with total-inclusive input_tokens.
  const codexRaw = {
    input_tokens: 100,
    cached_input_tokens: 20,
    cache_write_input_tokens: 5,
    output_tokens: 50,
    reasoning_output_tokens: 10,
    total_cost_usd: 0.02,
  };
  const codexUsage = normalizeTokenUsage(codexRaw);
  assert.deepEqual(codexUsage, {
    inputTokens: 100,
    uncachedInputTokens: 75,
    cachedInputTokens: 20,
    cacheCreationInputTokens: 5,
    outputTokens: 50,
    thinkingTokens: 10,
    costUsd: 0.02,
  });
  const codexRate = { input: 2, output: 10, cache_read: 0.5, cache_write: 2.5, reasoning: 12 };
  // uncached 75*2 + cached 20*0.5 + cacheWrite 5*2.5 + plain 40*10 + reasoning 10*12 = 692.5/1M,
  // rounded to 6 decimal places -> 0.000693.
  assert.equal(calculateUsageCost(codexRaw, codexRate), 0.000693);

  // Missing cache_read/reasoning rates fall back to input/output rates:
  // (80*2 + 20*2 + 10*10) / 1M = 0.0003.
  assert.equal(
    calculateUsageCost(
      { inputTokens: 100, uncachedInputTokens: 80, cachedInputTokens: 20, outputTokens: 10 },
      { input: 2, output: 10 }
    ),
    0.0003
  );

  // Explicit uncached input with omitted inputTokens derives the total.
  assert.equal(
    normalizeTokenUsage({
      uncachedInputTokens: 10,
      cachedInputTokens: 5,
      cacheCreationInputTokens: 2,
      outputTokens: 3,
    }).inputTokens,
    17
  );

  // Reasoning cannot exceed output tokens (no negative plain output).
  assert.equal(calculateUsageCost({ outputTokens: 5, thinkingTokens: 9 }, { output: 10 }), 0.00005);

  // Absent usage returns null; zero-token usage with a rate returns 0.
  assert.equal(normalizeTokenUsage(null), null);
  assert.equal(calculateUsageCost(null, { input: 1, output: 1 }), null);
  assert.equal(calculateUsageCost({ inputTokens: 0, outputTokens: 0 }, { input: 1, output: 1 }), 0);
});

test("normalizeTokenUsage clamps overlapping inclusive input counters", () => {
  const clamped = normalizeTokenUsage({
    input_tokens: 100,
    cached_input_tokens: 90,
    cache_write_input_tokens: 30,
  });
  assert.equal(clamped.inputTokens, 100);
  assert.equal(clamped.cachedInputTokens, 90);
  assert.equal(clamped.cacheCreationInputTokens, 10);
  assert.equal(clamped.uncachedInputTokens, 0);

  // A malicious/overlapping payload cannot bill more than the total input.
  const rate = { input: 1, output: 1, cache_read: 0.5, cache_write: 2 };
  assert.equal(calculateUsageCost(clamped, rate), 0.000065);

  // Explicit disjoint Claude Code buckets are preserved untouched.
  const explicit = normalizeTokenUsage({
    inputTokens: 17,
    uncachedInputTokens: 10,
    cachedInputTokens: 5,
    cacheCreationInputTokens: 2,
  });
  assert.equal(explicit.uncachedInputTokens, 10);
  assert.equal(explicit.cachedInputTokens, 5);
  assert.equal(explicit.cacheCreationInputTokens, 2);
});

test("pricing manager downloads, caches atomically, handles ETag 304, single-flight, and offline errors", async () => {
  const tmpDir = makeTempDir("trihelm-pricing-manager-");
  const cacheFile = path.join(tmpDir, "nested", "models-dev-pricing.json");
  const state = {
    mode: "ok",
    etag: '"v1"',
    delayMs: 0,
    payload: makeRawApi(),
    requests: [],
  };
  const { server, url } = await startPricingHttpServer(() => state);
  let manager;
  try {
    manager = createPricingManager({ cacheFile, defaultUrl: url, env: {} });

    const initial = manager.getStatus({});
    assert.equal(initial.source, "models.dev");
    assert.equal(initial.sourceUrl, url);
    assert.equal(initial.cacheFile, cacheFile);
    assert.equal(initial.fetchedAt, null);
    assert.equal(initial.stale, true);
    assert.equal(initial.modelCount, 0);
    assert.equal(initial.lastError, null);

    // Initial fetch (200) writes compact cache atomically.
    const afterFirst = await manager.ensureFresh({}, { wait: true });
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0].ifNoneMatch, null);
    assert.equal(afterFirst.stale, false);
    assert.equal(afterFirst.lastError, null);
    assert.equal(afterFirst.modelCount, 10);
    assert.equal(afterFirst.providerCount, 5);
    assert.equal(afterFirst.syncing, false);
    assert.ok(afterFirst.fetchedAt);
    assert.ok(fs.existsSync(cacheFile));
    const onDisk = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.equal(onDisk.schemaVersion, 1);
    assert.equal(onDisk.sourceUrl, url);
    assert.equal(onDisk.etag, '"v1"');
    assert.equal(onDisk.modelCount, 10);
    assert.equal(onDisk.entries["openai/gpt-6.3-astra"].cost.output, 10);
    assert.deepEqual(
      fs.readdirSync(path.dirname(cacheFile)).filter((f) => f.endsWith(".tmp")),
      []
    );

    // Fresh cached catalog within TTL is served without a network request.
    const fresh = await manager.ensureFresh({ ttlHours: 24 }, { wait: true });
    assert.equal(state.requests.length, 1);
    assert.equal(fresh.stale, false);
    assert.equal(fresh.modelCount, 10);

    // Force refresh sends If-None-Match and handles 304 while preserving entries.
    state.mode = "auto";
    const before304 = Date.parse(afterFirst.fetchedAt);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const after304 = await manager.ensureFresh({}, { force: true, wait: true });
    assert.equal(state.requests.length, 2);
    assert.equal(state.requests[1].ifNoneMatch, '"v1"');
    assert.equal(after304.lastError, null);
    assert.equal(after304.modelCount, 10);
    assert.ok(Date.parse(after304.fetchedAt) >= before304);
    const preserved = manager.getCatalog();
    assert.equal(preserved.entries["deepseek/deepseek-flash"].cost.input, 0.15);

    // Single-flight: concurrent forced refreshes share one HTTP request.
    state.mode = "ok";
    state.delayMs = 60;
    const requestCountBefore = state.requests.length;
    const [first, second] = await Promise.all([
      manager.ensureFresh({}, { force: true, wait: true }),
      manager.ensureFresh({}, { force: true, wait: true }),
    ]);
    assert.equal(state.requests.length, requestCountBefore + 1);
    assert.equal(first.modelCount, 10);
    assert.equal(second.modelCount, 10);
    assert.equal(first.lastError, null);
    state.delayMs = 0;

    // Network/HTTP error preserves last known good cache and records lastError.
    state.mode = "error";
    const errored = await manager.ensureFresh({}, { force: true, wait: true });
    assert.match(errored.lastError || "", /HTTP 500/);
    assert.equal(errored.modelCount, 10);
    assert.ok(manager.getCatalog());
    assert.equal(
      JSON.parse(fs.readFileSync(cacheFile, "utf8")).entries["openai/gpt-6.3-astra"].cost.output,
      10
    );

    // Invalid JSON also degrades without throwing or clobbering the cache.
    state.mode = "invalid-json";
    const badJson = await manager.ensureFresh({}, { force: true, wait: true });
    assert.match(badJson.lastError || "", /invalid JSON/i);
    assert.ok(manager.getCatalog());

    // TRIHELM_PRICING_DISABLE_FETCH blocks outbound fetches unless explicitly allowed.
    state.mode = "ok";
    const disabledManager = createPricingManager({
      cacheFile,
      defaultUrl: url,
      env: { TRIHELM_PRICING_DISABLE_FETCH: "1" },
    });
    const reqBefore = state.requests.length;
    const disabledStatus = await disabledManager.ensureFresh({}, { force: true, wait: true });
    assert.equal(state.requests.length, reqBefore);
    assert.equal(disabledStatus.modelCount, 10);
    const allowed = await disabledManager.ensureFresh(
      {},
      { force: true, wait: true, allowDisabledFetch: true }
    );
    assert.equal(state.requests.length, reqBefore + 1);
    assert.equal(allowed.lastError, null);

    // autoSync:false skips background/regular refresh but explicit force still works.
    const freshCache = path.join(tmpDir, "autosync-off.json");
    const autoSyncOff = createPricingManager({
      cacheFile: freshCache,
      defaultUrl: url,
      env: {},
    });
    const skipReq = state.requests.length;
    await autoSyncOff.ensureFresh({ autoSync: false }, { wait: true });
    assert.equal(state.requests.length, skipReq);
    await autoSyncOff.ensureFresh({ autoSync: false }, { force: true, wait: true });
    assert.equal(state.requests.length, skipReq + 1);
    assert.ok(fs.existsSync(freshCache));

    // customOverrideCount reflects profile.pricing.models entries.
    const withOverrides = autoSyncOff.getStatus({
      models: { a: { input: 1, output: 1 }, b: "deepseek/deepseek-flash" },
    });
    assert.equal(withOverrides.customOverrideCount, 2);
  } finally {
    await closeHttpServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("pricing manager rejects empty HTTP 200 payloads without clobbering cache", async () => {
  const tmpDir = makeTempDir("trihelm-pricing-empty-payload-");
  const cacheFile = path.join(tmpDir, "pricing.json");
  const state = {
    mode: "ok",
    etag: '"v1"',
    delayMs: 0,
    payload: makeRawApi(),
    requests: [],
  };
  const { server, url } = await startPricingHttpServer(() => state);
  try {
    const manager = createPricingManager({ cacheFile, defaultUrl: url, env: {} });
    const first = await manager.ensureFresh({}, { wait: true });
    assert.equal(first.modelCount, 10);
    assert.equal(first.lastSyncOutcome, "synced");

    state.mode = "error-payload";
    const rejected = await manager.ensureFresh({}, { force: true, wait: true });
    assert.match(rejected.lastError || "", /no models/i);
    assert.equal(rejected.lastSyncOutcome, "failed");
    assert.equal(rejected.modelCount, 10);
    assert.ok(manager.getCatalog(), "previous in-memory catalog must be preserved");
    const onDisk = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.equal(onDisk.modelCount, 10);
    assert.equal(onDisk.entries["openai/gpt-6.3-astra"].cost.output, 10);
  } finally {
    await closeHttpServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("pricing manager is sourceUrl-aware, clears obsolete ETags, and rejects unexpected 304", async () => {
  const tmpDir = makeTempDir("trihelm-pricing-source-swap-");
  const cacheFile = path.join(tmpDir, "pricing.json");
  const stateA = {
    mode: "auto",
    etag: '"a-v1"',
    delayMs: 0,
    payload: makeRawApi(),
    requests: [],
  };
  const stateB = {
    mode: "auto",
    etag: null,
    delayMs: 0,
    payload: makeRawApi(),
    requests: [],
  };
  const a = await startPricingHttpServer(() => stateA);
  const b = await startPricingHttpServer(() => stateB);
  try {
    const manager = createPricingManager({ cacheFile, defaultUrl: a.url, env: {} });
    const first = await manager.ensureFresh({}, { wait: true });
    assert.equal(first.sourceUrl, a.url);
    assert.equal(first.modelCount, 10);
    assert.equal(manager.getCatalog().etag, '"a-v1"');
    assert.equal(stateA.requests.length, 1);

    // Hot-swapping profile.pricing.sourceUrl must refetch within the TTL and
    // must not send the old URL's ETag to the new source.
    const swapped = await manager.ensureFresh({ sourceUrl: b.url }, { wait: true });
    assert.equal(stateB.requests.length, 1);
    assert.equal(stateB.requests[0].ifNoneMatch, null);
    assert.equal(swapped.sourceUrl, b.url);
    assert.equal(swapped.stale, false);
    assert.equal(swapped.modelCount, 10);
    assert.equal(swapped.lastError, null);
    assert.equal(swapped.lastSyncOutcome, "synced");
    assert.equal(manager.getCatalog().sourceUrl, b.url);
    // Server B's untagged 200 must clear the obsolete ETag (never retained).
    assert.equal(manager.getCatalog().etag, null);

    // A later forced refresh against untagged B sends no If-None-Match.
    await manager.ensureFresh({ sourceUrl: b.url }, { force: true, wait: true });
    assert.equal(stateB.requests.length, 2);
    assert.equal(stateB.requests[1].ifNoneMatch, null);

    // An unexpected 304 (no conditional request was sent) is treated as error
    // and preserves the cached catalog.
    stateB.mode = "always-304";
    const unexpected = await manager.ensureFresh({ sourceUrl: b.url }, { force: true, wait: true });
    assert.match(unexpected.lastError || "", /unexpected HTTP 304/i);
    assert.equal(unexpected.lastSyncOutcome, "failed");
    assert.equal(unexpected.modelCount, 10);
    assert.equal(manager.getCatalog().sourceUrl, b.url);
  } finally {
    await closeHttpServer(a.server);
    await closeHttpServer(b.server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("pricing manager rejects oversized responses and unsafe redirects", async () => {
  const tmpDir = makeTempDir("trihelm-pricing-guards-");
  const cacheFile = path.join(tmpDir, "pricing.json");
  const state = {
    mode: "ok",
    etag: '"v1"',
    delayMs: 0,
    payload: makeRawApi(),
    requests: [],
  };
  const { server, url } = await startPricingHttpServer(() => state);
  try {
    const seed = createPricingManager({ cacheFile, defaultUrl: url, env: {} });
    await seed.ensureFresh({}, { wait: true });
    assert.equal(seed.getStatus({}).modelCount, 10);

    const bounded = createPricingManager({
      cacheFile,
      defaultUrl: url,
      env: {},
      maxResponseBytes: 64,
    });
    const oversized = await bounded.ensureFresh({}, { force: true, wait: true });
    assert.match(oversized.lastError || "", /exceeds 64 byte limit/i);
    assert.equal(oversized.lastSyncOutcome, "failed");
    assert.equal(oversized.modelCount, 10);
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, "utf8")).modelCount, 10);

    // Redirect validation: relative resolution, unsupported scheme rejection,
    // and strict HTTPS -> HTTP downgrade rejection (including loopback targets).
    assert.equal(
      resolveSafeRedirect("https://models.dev/api.json", "/v2/api.json"),
      "https://models.dev/v2/api.json"
    );
    assert.throws(
      () => resolveSafeRedirect("https://models.dev/api.json", "http://127.0.0.1:9999/api.json"),
      /HTTPS to HTTP redirect downgrade/i
    );
    assert.throws(
      () => resolveSafeRedirect("https://models.dev/api.json", "http://models.dev/api.json"),
      /HTTPS to HTTP redirect downgrade/i
    );
    assert.throws(
      () => resolveSafeRedirect("https://models.dev/api.json", "ftp://models.dev/api.json"),
      /unsupported protocol/i
    );

    const downgrade = createPricingManager({
      cacheFile: path.join(tmpDir, "downgrade.json"),
      defaultUrl: "https://models.dev/api.json",
      env: {},
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://models.dev/api.json" },
        }),
    });
    const downgraded = await downgrade.ensureFresh({}, { force: true, wait: true });
    assert.match(downgraded.lastError || "", /HTTPS to HTTP redirect downgrade/i);
    assert.equal(downgraded.lastSyncOutcome, "failed");

    // At most 3 redirect hops are followed.
    let hops = 0;
    const looping = createPricingManager({
      cacheFile: path.join(tmpDir, "loop.json"),
      defaultUrl: "https://example.test/api.json",
      env: {},
      fetchImpl: async () => {
        hops += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.test/next.json" },
        });
      },
    });
    const looped = await looping.ensureFresh({}, { force: true, wait: true });
    assert.match(looped.lastError || "", /exceeded 3 redirects/i);
    assert.equal(hops, 4);
  } finally {
    await closeHttpServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function writePricingMockCodex(tmpDir) {
  const file = path.join(tmpDir, "pricing-mock-codex.mjs");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mock-codex 1.11.0\\n");
  process.exit(0);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const events = [
    { type: "thread.started", thread_id: "mock-thread-pricing" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "mock pricing ok" } },
    {
      type: "turn.completed",
      usage: {
        input_tokens: 100,
        cached_input_tokens: 20,
        cache_write_input_tokens: 5,
        output_tokens: 50,
        reasoning_output_tokens: 10,
        total_cost_usd: 9.99,
      },
    },
  ];
  for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");
});
`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function writePricingMockClaude(tmpDir) {
  const file = path.join(tmpDir, "pricing-mock-claude.mjs");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.0 (Claude Code pricing mock)\\n");
  process.exit(0);
}
const modelIdx = args.indexOf("--model");
const model = modelIdx !== -1 ? String(args[modelIdx + 1]) : "default-claude";
const sessionId = "pricing-session-1";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "system", subtype: "init", session_id: sessionId, model });
emit({
  type: "assistant",
  session_id: sessionId,
  message: { id: "msg-pricing-1", model, content: [{ type: "text", text: "pricing mock response" }] },
});
emit({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: sessionId,
  model,
  result: "pricing mock response",
  stop_reason: "end_turn",
  usage: {
    input_tokens: 100,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 10,
    output_tokens: 20,
  },
  total_cost_usd: 9.99,
});
`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
  return file;
}

async function waitForJob(call, jobId) {
  let jobView = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    jobView = readPayload(
      await call("tools/call", {
        name: "job_status",
        arguments: { jobId, waitSeconds: 5 },
      })
    );
    if (jobView.status === "completed" || jobView.status === "failed") break;
  }
  return jobView;
}

test("MCP E2E: pricing refresh computes models.dev costs for cc_run (camelCase) and codex_run (snake_case)", async () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-pricing-e2e-",
    files: { "README.md": "# Pricing\n", "src/app.js": "export const v = 1;\n" },
  });
  const state = {
    mode: "ok",
    etag: '"e2e-v1"',
    delayMs: 0,
    payload: makeRawApi(),
    requests: [],
  };
  const { server: pricingHttp, url: pricingUrl } = await startPricingHttpServer(() => state);
  const mockCodex = writePricingMockCodex(root);
  const mockClaude = writePricingMockClaude(root);
  const pricingCacheFile = path.join(root, "pricing-cache.json");
  const mcpServer = startMcpServer({
    ...baseEnv(root, {
      dshBin: path.join(root, "absent-dsh"),
      zcodeBin: path.join(root, "absent-zcode"),
      codexBin: mockCodex,
    }),
    CLAUDE_BIN: mockClaude,
    TRIHELM_PRICING_CACHE_FILE: pricingCacheFile,
    TRIHELM_PRICING_DISABLE_FETCH: "",
    TRIHELM_PRICING_URL: pricingUrl,
  });
  const call = mcpServer.call;

  try {
    await call("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(state.requests.length, 0, "status/jobs must not fetch before refresh");

    // Run one CC job (camelCase usage with cache creation) and one Codex job (snake_case usage).
    const ccStart = readPayload(
      await call("tools/call", {
        name: "cc_run",
        arguments: {
          prompt: "PRICING_CC_TURN",
          cwd: repoDir,
          model: "claude-opus-5.5",
          async: true,
        },
      })
    );
    assert.match(ccStart.jobId, /^job-/);
    const ccDone = await waitForJob(call, ccStart.jobId);
    assert.equal(ccDone.status, "completed");

    const codexStart = readPayload(
      await call("tools/call", {
        name: "codex_run",
        arguments: {
          prompt: "PRICING_CODEX_TURN",
          cwd: repoDir,
          sandboxMode: "read-only",
          model: "gpt-6.3-astra",
          async: true,
        },
      })
    );
    assert.match(codexStart.jobId, /^job-/);
    const codexDone = await waitForJob(call, codexStart.jobId);
    assert.equal(codexDone.status, "completed");

    const snapRes = await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { repoCwd: repoDir, jobLimit: 20, refreshPricing: true },
    });
    assert.notEqual(snapRes.result.isError, true, snapRes.result.content?.[0]?.text);
    const snapshot = snapRes.result.structuredContent;

    // refreshPricing:true forced a download into the local compact cache.
    assert.ok(state.requests.length >= 1, "refreshPricing must trigger a pricing fetch");
    assert.ok(fs.existsSync(pricingCacheFile), "pricing cache must be written");
    assert.equal(snapshot.pricing.source, "models.dev");
    assert.equal(snapshot.pricing.modelCount, 10);
    assert.equal(snapshot.pricing.stale, false);
    assert.equal(snapshot.pricing.lastError, null);
    assert.equal(snapshot.pricing.customOverrideCount, 0);
    assert.ok(snapshot.pricing.fetchedAt);

    const anthropicRate = { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 };
    const expectedCcCost = calculateUsageCost(
      normalizeTokenUsage({
        inputTokens: 150,
        uncachedInputTokens: 100,
        cachedInputTokens: 40,
        cacheCreationInputTokens: 10,
        outputTokens: 20,
        thinkingTokens: 0,
      }),
      anthropicRate
    );
    const openaiRate = { input: 2.5, output: 10, cache_read: 0.25, reasoning: 15 };
    const expectedCodexCost = calculateUsageCost(
      normalizeTokenUsage({
        input_tokens: 100,
        cached_input_tokens: 20,
        cache_write_input_tokens: 5,
        output_tokens: 50,
        reasoning_output_tokens: 10,
      }),
      openaiRate
    );

    // Per-job usage is normalized and priced from models.dev, overriding CLI-reported cost.
    const ccJob = snapshot.jobs.find((job) => job.jobId === ccStart.jobId);
    assert.ok(ccJob, "cc job must be present in snapshot jobs");
    assert.equal(ccJob.usage.inputTokens, 150);
    assert.equal(ccJob.usage.uncachedInputTokens, 100);
    assert.equal(ccJob.usage.cachedInputTokens, 40);
    assert.equal(ccJob.usage.cacheCreationInputTokens, 10);
    assert.equal(ccJob.usage.costSource, "models.dev");
    assert.equal(ccJob.usage.pricingMatch, "anthropic/claude-opus-5-5");
    assert.equal(ccJob.usage.costUsd, expectedCcCost);
    assert.notEqual(ccJob.usage.costUsd, 9.99);

    const codexJob = snapshot.jobs.find((job) => job.jobId === codexStart.jobId);
    assert.ok(codexJob, "codex job must be present in snapshot jobs");
    assert.equal(codexJob.usage.inputTokens, 100);
    assert.equal(codexJob.usage.uncachedInputTokens, 75);
    assert.equal(codexJob.usage.cachedInputTokens, 20);
    assert.equal(codexJob.usage.cacheCreationInputTokens, 5);
    assert.equal(codexJob.usage.outputTokens, 50);
    assert.equal(codexJob.usage.thinkingTokens, 10);
    assert.equal(codexJob.usage.costSource, "models.dev");
    assert.equal(codexJob.usage.pricingMatch, "openai/gpt-6.3-astra");
    assert.equal(codexJob.usage.costUsd, expectedCodexCost);
    assert.notEqual(codexJob.usage.costUsd, 9.99);

    // todayByModel rows expose computed cost, costSource, and pricingMatch.
    const ccBucket = snapshot.todayByModel.find((row) => row.key === "cc:claude-opus-5.5");
    assert.ok(ccBucket, "expected cc telemetry bucket");
    assert.equal(ccBucket.costSource, "models.dev");
    assert.equal(ccBucket.pricingMatch, "anthropic/claude-opus-5-5");
    assert.equal(ccBucket.costUsd, expectedCcCost);

    const codexBucket = snapshot.todayByModel.find(
      (row) => row.key === "codex:gpt-6.3-astra"
    );
    assert.ok(codexBucket, "expected codex telemetry bucket");
    assert.equal(codexBucket.costSource, "models.dev");
    assert.equal(codexBucket.pricingMatch, "openai/gpt-6.3-astra");
    assert.equal(codexBucket.costUsd, expectedCodexCost);

    assert.equal(
      snapshot.summary.totalCostUsdToday,
      Math.round((ccBucket.costUsd + codexBucket.costUsd) * 1e6) / 1e6
    );
    assert.equal(ccBucket.costUsd, ccJob.usage.costUsd);
    assert.equal(codexBucket.costUsd, codexJob.usage.costUsd);

    // orchestrator_status exposes pricing status.
    const status = readPayload(
      await call("tools/call", { name: "orchestrator_status", arguments: {} })
    );
    assert.equal(status.pricing.source, "models.dev");
    assert.equal(status.pricing.sourceUrl, pricingUrl);
    assert.equal(status.pricing.modelCount, 10);
    assert.equal(status.pricing.customOverrideCount, 0);
    assert.equal(status.pricing.autoSync, true);
    assert.equal(status.pricing.ttlHours, 24);
    assert.equal(status.pricing.lastError, null);
    assert.equal(status.pricing.lastSyncOutcome, "synced");
    assert.equal(status.profile.effective.pricing.sourceUrl, pricingUrl);

    // Second snapshot within TTL does not refetch unless refreshPricing is set.
    const before = state.requests.length;
    await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { repoCwd: repoDir, jobLimit: 20 },
    });
    assert.equal(state.requests.length, before);
  } finally {
    await mcpServer.close();
    await closeHttpServer(pricingHttp);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP E2E: daily telemetry pricing parity with distinct output and reasoning rates", async () => {
  const { root, repoDir } = makeTempGitRepo({
    prefix: "trihelm-pricing-parity-e2e-",
    files: { "README.md": "# Pricing Parity\n", "src/app.js": "export const v = 2;\n" },
  });
  const state = {
    mode: "ok",
    etag: '"parity-v1"',
    delayMs: 0,
    payload: makeRawApi(),
    requests: [],
  };
  const { server: pricingHttp, url: pricingUrl } = await startPricingHttpServer(() => state);
  const mockCodex = writePricingMockCodex(root);
  const pricingCacheFile = path.join(root, "pricing-cache.json");
  const mcpServer = startMcpServer({
    ...baseEnv(root, {
      dshBin: path.join(root, "absent-dsh"),
      zcodeBin: path.join(root, "absent-zcode"),
      codexBin: mockCodex,
    }),
    CLAUDE_BIN: path.join(root, "absent-claude"),
    TRIHELM_PRICING_CACHE_FILE: pricingCacheFile,
    TRIHELM_PRICING_DISABLE_FETCH: "",
    TRIHELM_PRICING_URL: pricingUrl,
  });
  const call = mcpServer.call;
  try {
    await call("initialize", { protocolVersion: "2025-03-26" });
    const started = readPayload(
      await call("tools/call", {
        name: "codex_run",
        arguments: {
          prompt: "PRICING_PARITY_TURN",
          cwd: repoDir,
          sandboxMode: "read-only",
          model: "gpt-6.3-astra",
          async: true,
        },
      })
    );
    assert.match(started.jobId, /^job-/);
    const done = await waitForJob(call, started.jobId);
    assert.equal(done.status, "completed");

    const snapRes = await call("tools/call", {
      name: "trihelm_monitor_snapshot",
      arguments: { repoCwd: repoDir, jobLimit: 20, refreshPricing: true },
    });
    assert.notEqual(snapRes.result.isError, true, snapRes.result.content?.[0]?.text);
    const snapshot = snapRes.result.structuredContent;
    assert.equal(snapshot.pricing.lastSyncOutcome, "synced");

    const job = snapshot.jobs.find((item) => item.jobId === started.jobId);
    const row = snapshot.todayByModel.find((item) => item.key === "codex:gpt-6.3-astra");
    assert.ok(job, "codex job must be present in snapshot");
    assert.ok(row, "codex daily telemetry row must be present");
    assert.equal(job.usage.thinkingTokens, 10);

    // OpenAI gpt-6.3-astra in makeRawApi has output=10 and reasoning=15, so a
    // daily calculation that drops reasoning tokens diverges from the per-job cost.
    const rate = { input: 2.5, output: 10, cache_read: 0.25, reasoning: 15 };
    const rawUsage = {
      input_tokens: 100,
      cached_input_tokens: 20,
      cache_write_input_tokens: 5,
      output_tokens: 50,
      reasoning_output_tokens: 10,
    };
    const expected = calculateUsageCost(normalizeTokenUsage(rawUsage), rate);
    const withoutReasoningPremium = calculateUsageCost(normalizeTokenUsage(rawUsage), {
      ...rate,
      reasoning: rate.output,
    });
    assert.notEqual(expected, withoutReasoningPremium);
    assert.equal(job.usage.costUsd, expected);
    assert.equal(row.costUsd, expected);
    assert.equal(row.costUsd, job.usage.costUsd);
    assert.equal(snapshot.summary.totalCostUsdToday, expected);

    // Persisted daily bucket carries the new parity fields and backward-compatible defaults.
    const metrics = JSON.parse(fs.readFileSync(path.join(root, "metrics.json"), "utf8"));
    const buckets = Object.values(metrics.daily || {});
    const bucket = buckets
      .map((byModel) => byModel?.["codex:gpt-6.3-astra"])
      .find(Boolean);
    assert.ok(bucket, "expected persisted codex daily bucket");
    assert.equal(bucket.inputTokens, 100);
    assert.equal(bucket.cachedInputTokens, 20);
    assert.equal(bucket.cacheCreationInputTokens, 5);
    assert.equal(bucket.outputTokens, 50);
    assert.equal(bucket.thinkingTokens, 10);
    assert.equal(bucket.cliCostUsd, 9.99);
  } finally {
    await mcpServer.close();
    await closeHttpServer(pricingHttp);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("multi-segment unknown gateway prefixes and tags are stripped in catalog and profile lookups", () => {
  const catalog = compactModelsDevCatalog({
    moonshotai: {
      id: "moonshotai",
      models: {
        "kimi-k3.2-flash": {
          id: "kimi-k3.2-flash",
          name: "Kimi K3.2 Flash",
          cost: { input: 0.3, output: 1.2 },
        },
      },
    },
  });
  const hit = matchCatalogEntry("proxy-a/sub-b/kimi-k3.2-flash[1m]", catalog);
  assert.ok(hit);
  assert.equal(hit.entryKey, "moonshotai/kimi-k3.2-flash");
  assert.equal(
    matchCatalogEntry("x/y/z/claude-sonnet-4-5:latest", compactModelsDevCatalog({
      anthropic: {
        id: "anthropic",
        models: { "claude-sonnet-4-5": { id: "claude-sonnet-4-5", cost: { input: 3, output: 15 } } },
      },
    }))?.entryKey,
    "anthropic/claude-sonnet-4-5"
  );

  const profileHit = resolveModelPricing("proxy-a/sub-b/kimi-k3.2-flash[1m]", {
    catalog,
    profilePricing: { models: { "kimi-k3.2-flash": { input: 1, output: 2 } } },
  });
  assert.equal(profileHit.source, "custom");
  assert.equal(profileHit.rate.input, 1);
});

test("non-zero paid reseller rates are preferred over $0 plan rows unless query asks for plan/free", () => {
  const catalog = compactModelsDevCatalog({
    "kimi-code-plan-cn": {
      id: "kimi-code-plan-cn",
      models: {
        "k3.2-flash": { id: "k3.2-flash", name: "k3.2-flash", cost: { input: 0, output: 0 } },
      },
    },
    "opencode-go": {
      id: "opencode-go",
      models: {
        "kimi-k3.2-flash": { id: "kimi-k3.2-flash", name: "Kimi K3.2 Flash", cost: { input: 0.3, output: 1.2 } },
      },
    },
  });
  const normal = matchCatalogEntry("kimi-k3.2-flash", catalog);
  assert.equal(normal.entryKey, "opencode-go/kimi-k3.2-flash");
  assert.deepEqual(normal.entry.cost, { input: 0.3, output: 1.2 });

  // Exact provider/id match still wins (step 1).
  const exact = matchCatalogEntry("kimi-code-plan-cn/k3.2-flash", catalog);
  assert.equal(exact.entryKey, "kimi-code-plan-cn/k3.2-flash");

  // Explicit plan query still resolves plan rows.
  const planCatalog = compactModelsDevCatalog({
    resellerx: {
      id: "resellerx",
      models: {
        "k3.2-flash-plan": { id: "k3.2-flash-plan", name: "k3.2-flash-plan", cost: { input: 0, output: 0 } },
        "k3.2-flash-paid": { id: "k3.2-flash-paid", name: "k3.2-flash-paid", cost: { input: 0.3, output: 1.2 } },
      },
    },
  });
  assert.equal(matchCatalogEntry("k3.2-flash-plan", planCatalog).entryKey, "resellerx/k3.2-flash-plan");
});

test("splitModelKey handles built-in, structured acp/local/ext, pool keys, and URL/tag exclusions", () => {
  assert.deepEqual(splitModelKey("cc:claude-sonnet-4-5"), { backend: "cc", model: "claude-sonnet-4-5" });
  assert.deepEqual(splitModelKey("acp:my-agent:model-x"), { backend: "acp:my-agent", model: "model-x" });
  assert.deepEqual(splitModelKey("local:kimi:kimi-k3"), { backend: "local:kimi", model: "kimi-k3" });
  assert.deepEqual(splitModelKey("ext:custom:foo"), { backend: "ext:custom", model: "foo" });
  assert.deepEqual(splitModelKey("pool9:model-a"), { backend: "pool9", model: "model-a" });
  assert.deepEqual(splitModelKey("claude-3:free"), { backend: null, model: "claude-3:free" });
  assert.deepEqual(splitModelKey("http://127.0.0.1:8080/v1"), { backend: null, model: "http://127.0.0.1:8080/v1" });
  assert.deepEqual(splitModelKey("plain-model", "custompool"), { backend: "custompool", model: "plain-model" });

  const secondary = compactOpenAiModelsPricing(
    { data: [{ id: "kimi-k3.2-flash", pricing: { prompt: "0.0000003", completion: "0.0000012" } }] },
    { sourceUrl: "http://127.0.0.1:8080/v1/models" }
  );
  const priced = resolveModelPricing("local:kimi:kimi-k3.2-flash", { secondaryCatalog: secondary });
  assert.equal(priced.source, "gateway");
  assert.equal(priced.rate.input, 0.3);
  assert.equal(priced.rate.output, 1.2);
});

test("inferCatalogModelFamily maps canonical providers to clean families and falls back safely", () => {
  const catalog = compactModelsDevCatalog({
    moonshotai: {
      id: "moonshotai",
      models: { "some-id-123": { id: "some-id-123", cost: { input: 1, output: 2 } } },
    },
    zhipuai: {
      id: "zhipuai",
      models: { "z-code-900": { id: "z-code-900", cost: { input: 1, output: 2 } } },
    },
    acmeprov: {
      id: "acmeprov",
      models: { "acme-bot": { id: "acme-bot", cost: { input: 1, output: 2 } } },
    },
  });
  assert.equal(inferCatalogModelFamily("some-id-123", catalog), "kimi");
  assert.equal(inferCatalogModelFamily("z-code-900", catalog), "glm");
  assert.equal(inferCatalogModelFamily("acme-bot", catalog), "acmeprov");
  // Regex fallback when nothing matches catalog.
  assert.equal(inferCatalogModelFamily("unmatched-claude-thing", catalog), "claude");
  assert.equal(inferCatalogModelFamily("unmatched-thing", null), "unknown");
});

test("compactOpenAiModelsPricing handles per-token strings and per-1M numbers", () => {
  const compact = compactOpenAiModelsPricing(
    {
      data: [
        {
          id: "model-a",
          name: "Model A",
          owned_by: "moonshotai",
          pricing: {
            prompt: "0.0000003",
            completion: "0.0000012",
            input_cache_read: "0.00000003",
            reasoning: 0.000002,
          },
        },
        {
          id: "model-b",
          owned_by: "gateway",
          pricing: { prompt: 0.5, completion: 1.5, input_cache_write: 0.625 },
        },
        { id: "unpriced" },
      ],
    },
    { sourceUrl: "http://127.0.0.1:3000/v1/models" }
  );
  assert.equal(compact.modelCount, 2);
  assert.equal(compact.sourceUrl, "http://127.0.0.1:3000/v1/models");
  assert.deepEqual(compact.entries["moonshotai/model-a"].cost, {
    input: 0.3,
    output: 1.2,
    cache_read: 0.03,
    reasoning: 2,
  });
  assert.deepEqual(compact.entries["gateway/model-b"].cost, {
    input: 0.5,
    output: 1.5,
    cache_write: 0.625,
  });
  assert.equal(
    matchCatalogEntry("gateway/model-b", compact)?.entryKey,
    "gateway/model-b"
  );
});

test("discoverLocalGatewayPricingTargets enforces loopback-only guard and keeps tokens in memory", () => {
  const home = makeTempDir("trihelm-pricing-gw-");
  try {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "http://127.0.0.1:8787/anthropic",
          ANTHROPIC_AUTH_TOKEN: "local-secret-token-abc",
        },
      })
    );
    fs.mkdirSync(path.join(home, ".dsh"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".dsh", "settings.yaml"),
      [
        "llm:",
        "  baseURL: http://localhost:9999/v1",
        "  other: https://remote.external.example.com/v1",
        "  bad: http://192.168.1.50:8000/v1",
      ].join("\n")
    );
    fs.mkdirSync(path.join(home, ".kimi-code"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".kimi-code", "config.toml"),
      ['base_url = "http://[::1]:7777"', 'api_key = "kimi-local-key-xyz"'].join("\n")
    );
    fs.appendFileSync(
      path.join(home, ".claude", "settings.json"),
      ""
    );
    const targets = discoverLocalGatewayPricingTargets({ homeDir: home, env: {} });
    const urls = targets.map((t) => t.url);
    assert.ok(urls.includes("http://127.0.0.1:8787/anthropic/v1/models"), `got ${urls.join(", ")}`);
    assert.ok(urls.includes("http://localhost:9999/v1/models"));
    assert.ok(urls.some((u) => u.includes("7777") && u.endsWith("/v1/models")));
    // Never auto-probe remote or LAN hosts.
    assert.ok(!urls.some((u) => u.includes("remote.external") || u.includes("192.168.")));
    const claudeTarget = targets.find((t) => t.url.includes("8787"));
    assert.equal(claudeTarget.token, "local-secret-token-abc");

    // Remote hosts in Claude settings are rejected too.
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.remote-gateway.example.com" } })
    );
    const noneTargets = discoverLocalGatewayPricingTargets({ homeDir: home, env: {} });
    assert.ok(!noneTargets.some((t) => t.url.includes("remote-gateway")));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchSecondaryModelsPricing honors disable env, merges targets + secondaryUrls, and fails gracefully", async () => {
  const disabledCalls = [];
  const disabled = await fetchSecondaryModelsPricing(
    [{ url: "http://127.0.0.1:8080/v1/models" }],
    {
      env: { TRIHELM_PRICING_DISABLE_FETCH: "1" },
      fetchImpl: async (...args) => {
        disabledCalls.push(args);
        throw new Error("should not fetch");
      },
    }
  );
  assert.equal(disabled.modelCount, 0);
  assert.equal(disabledCalls.length, 0);

  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts?.headers });
    if (String(url).includes("9999")) throw new Error("ECONNREFUSED");
    if (String(url).includes("8888")) {
      return {
        status: 200,
        ok: true,
        headers: { get: () => null },
        text: async () => JSON.stringify({ data: [{ id: "paid-model", owned_by: "gatewayb", pricing: { prompt: "0.000001", completion: "0.000003" } }] }),
      };
    }
    return {
      status: 200,
      ok: true,
      headers: { get: () => null },
      text: async () => JSON.stringify({ data: [{ id: "flash-1", owned_by: "moonshotai", pricing: { prompt: "0.0000003", completion: "0.0000012" } }] }),
    };
  };
  const merged = await fetchSecondaryModelsPricing(
    [
      { url: "http://127.0.0.1:8080/v1/models", token: "in-memory-token" },
      { url: "http://127.0.0.1:9999/v1/models" },
    ],
    {
      env: {},
      fetchImpl,
      profilePricing: { secondaryUrls: ["http://localhost:8888", "not-a-url"] },
    }
  );
  assert.equal(merged.modelCount, 2);
  assert.ok(merged.entries["moonshotai/flash-1"]);
  assert.ok(merged.entries["gatewayb/paid-model"]);
  assert.equal(merged.entries["moonshotai/flash-1"].cost.input, 0.3);
  // Token only sent as Authorization header, never in catalog or URLs.
  assert.ok(!JSON.stringify(merged).includes("in-memory-token"));
  const authCall = calls.find((c) => c.url.includes("8080"));
  assert.equal(authCall.headers.Authorization, "Bearer in-memory-token");

  // Secondary catalog priority: models.dev wins over secondaryCatalog; secondary wins over null.
  const mainCatalog = compactModelsDevCatalog({
    moonshotai: {
      id: "moonshotai",
      models: { "flash-1": { id: "flash-1", cost: { input: 0.2, output: 0.8 } } },
    },
  });
  const both = resolveModelPricing("flash-1", { catalog: mainCatalog, secondaryCatalog: merged });
  assert.equal(both.source, "models.dev");
  assert.equal(both.rate.input, 0.2);
  const onlySecondary = resolveModelPricing("paid-model", { catalog: mainCatalog, secondaryCatalog: merged });
  assert.equal(onlySecondary.source, "gateway");
  assert.equal(onlySecondary.rate.input, 1);
});

test("discoverLocalGatewayPricingTargets never pairs Kimi api_key across different providers tables", () => {
  const home = makeTempDir("trihelm-kimi-toml-test-");
  try {
    fs.mkdirSync(path.join(home, ".kimi-code"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".kimi-code", "config.toml"),
      [
        '[providers.keyed]',
        'base_url = "http://127.0.0.1:18101/v1"',
        'api_key = "key-only-for-provider-one"',
        '',
        '[providers.keyless]',
        'base_url = "http://localhost:18102/v1"',
        '# no api_key in this table!',
        '',
        '[other]',
        'api_key = "unrelated-table-secret"',
      ].join("\n")
    );
    const targets = discoverLocalGatewayPricingTargets({ homeDir: home, env: {} });
    const t1 = targets.find((t) => t.url.includes("18101"));
    const t2 = targets.find((t) => t.url.includes("18102"));
    assert.ok(t1, "keyed provider URL discovered");
    assert.equal(t1.token, "key-only-for-provider-one");
    assert.ok(t2, "keyless provider URL still discovered");
    assert.equal(t2.token, undefined, "keyless provider must NOT inherit another table's api_key");

    // A nested [providers.keyed.extra] section key must also not leak.
    fs.appendFileSync(
      path.join(home, ".kimi-code", "config.toml"),
      ['', '[providers.keyless.extra]', 'api_key = "nested-other-secret"'].join("\n")
    );
    const t2Again = discoverLocalGatewayPricingTargets({ homeDir: home, env: {} }).find((t) =>
      t.url.includes("18102")
    );
    assert.equal(t2Again.token, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchSecondaryModelsPricing enforces loopback-only, canonicalizes once, dedupes, and caps after combining", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts?.headers });
    return {
      status: 200,
      ok: true,
      headers: { get: () => null },
      text: async () => JSON.stringify({ data: [] }),
    };
  };

  const longSecondary = [];
  for (let i = 0; i < 25; i += 1) longSecondary.push(`http://127.0.0.1:${19000 + i}/v1`);

  await fetchSecondaryModelsPricing(
    [
      "http://127.0.0.1:18180",
      "http://127.0.0.1:18180/v1/",
      "http://127.0.0.1:18180/v1/models?foo=bar",
      "https://evil.remote.example.com/v1",
      "http://192.168.1.99:8080/v1",
      "http://user:pass@localhost:18181",
      "ftp://127.0.0.1:18182/v1",
    ],
    {
      env: {},
      fetchImpl,
      profilePricing: {
        secondaryUrls: [
          "http://localhost:18180/v1/models",
          "https://public.example.com/api/v1",
          ...longSecondary,
        ],
      },
    }
  );

  assert.ok(calls.length > 0, "some loopback targets fetched");
  assert.ok(calls.length <= 16, `combined URL cap of 16 enforced (got ${calls.length})`);
  for (const c of calls) {
    const u = new URL(c.url);
    assert.ok(["127.0.0.1", "localhost", "::1"].includes(u.hostname), `loopback only: ${c.url}`);
    assert.ok(u.pathname.endsWith("/models"), `normalized to /models: ${c.url}`);
    assert.equal(u.search, "", "query stripped");
    assert.equal(u.username, "");
    assert.equal(u.password, "");
  }
  const urls = calls.map((c) => c.url);
  assert.equal(new Set(urls).size, urls.length, "canonical URLs deduplicated");
  assert.ok(urls.includes("http://127.0.0.1:18180/v1/models"), "equivalent 18180 URLs deduplicated to one");
  assert.ok(!urls.some((u) => u.includes("remote.example") || u.includes("192.168.1.99")));

  assert.equal(sanitizeSecondaryUrl("http://user:secret@localhost:8080/v1/models?token=abc#frag"), "http://localhost:8080/v1/models");
  assert.equal(sanitizeSecondaryUrl("not a url"), null);
});

test("matchCatalogEntry honours :free intent after cleaning and decodes JSON-tuple model identifiers", () => {
  const catalog = compactModelsDevCatalog({
    canonicalfree: {
      id: "canonicalfree",
      models: {
        "xyz-free": { id: "xyz-free", name: "xyz-free", cost: { input: 0, output: 0 } },
      },
    },
    paidreseller: {
      id: "paidreseller",
      models: {
        xyz: { id: "xyz", name: "xyz", cost: { input: 1, output: 2 } },
        "model-tuple": { id: "model-tuple", name: "model-tuple", cost: { input: 3, output: 6 } },
      },
    },
  });
  // Use a non-home, non-canonical provider pair so reseller fallback runs.
  const resellerCatalog = {
    entries: {
      "res-a/xyz": { provider: "res-a", id: "xyz", name: "xyz", cost: { input: 1, output: 2 } },
      "res-b/xyz:free": { provider: "res-b", id: "xyz:free", name: "xyz free", cost: { input: 0, output: 0 } },
      "res-a/tuple-model": { provider: "res-a", id: "tuple-model", name: "tuple-model", cost: { input: 2, output: 4 } },
    },
  };
  const paid = matchCatalogEntry("xyz", resellerCatalog);
  assert.equal(paid.entryKey, "res-a/xyz");
  const free = matchCatalogEntry("xyz:free", resellerCatalog);
  assert.equal(free.entry.cost.input, 0, `expected $0 entry, got ${free?.entryKey}`);

  assert.equal(cleanModelIdentifier('["res-a","tuple-model"]'), "res-a/tuple-model");
  const tupleHit = matchCatalogEntry('["res-a","tuple-model"]', resellerCatalog);
  assert.ok(tupleHit, "JSON-tuple model string matches catalog entry");
  assert.equal(tupleHit.entryKey, "res-a/tuple-model");
});
