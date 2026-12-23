import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PROFILE_SCHEMA_VERSION,
  DEFAULT_PROFILE,
  inferModelFamily,
  detectLocalCliModels,
  loadTrihelmProfile,
  resolveCodexModelAlias,
  getPoolFamilyMap,
  discoverAcpAgents,
  sanitizePublicProfile,
} from "../lib/profile.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "trihelm-profile-test-"));
}

test("inferModelFamily classifies known model families", () => {
  assert.equal(inferModelFamily("deepseek-v3.2"), "deepseek");
  assert.equal(inferModelFamily("DeepSeek-R1"), "deepseek");
  assert.equal(inferModelFamily("claude-opus-5-5"), "claude");
  assert.equal(inferModelFamily("Sonnet 4.5"), "claude");
  assert.equal(inferModelFamily("glm-4.6"), "glm");
  assert.equal(inferModelFamily("zhipu-air"), "glm");
  assert.equal(inferModelFamily("qwen3-coder"), "qwen");
  assert.equal(inferModelFamily("kimi-k2"), "kimi");
  assert.equal(inferModelFamily("moonshot-v1"), "kimi");
  assert.equal(inferModelFamily("gemini-2.5-pro"), "gemini");
  assert.equal(inferModelFamily("gpt-6.3-astra"), "openai");
  assert.equal(inferModelFamily("o3-mini"), "openai");
  assert.equal(inferModelFamily("codex-mini"), "openai");
  assert.equal(inferModelFamily("sol-1"), "openai");
  assert.equal(inferModelFamily("unknown-local-model"), "unknown");
  assert.equal(inferModelFamily(""), "unknown");
  assert.equal(inferModelFamily(null), "unknown");
  assert.equal(inferModelFamily(undefined), "unknown");
  assert.equal(inferModelFamily(123), "unknown");
});

test("detectLocalCliModels reads local Claude and Codex config without leaking secrets", () => {
  const home = makeTempDir();
  try {
    const claudeDir = path.join(home, ".claude");
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const secretToken = "sk-ant-SUPER-SECRET-TOKEN-123456";
    const secretBaseUrl = "https://secret.internal.example/anthropic";
    fs.writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({
        model: "claude-opus-5-5",
        env: {
          ANTHROPIC_AUTH_TOKEN: secretToken,
          ANTHROPIC_API_KEY: secretToken,
          ANTHROPIC_BASE_URL: secretBaseUrl,
          ANTHROPIC_MODEL: "deepseek-chat",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-5",
        },
      })
    );
    fs.writeFileSync(
      path.join(codexDir, "config.toml"),
      [
        '# top-level config',
        'model = "gpt-6.3-astra"',
        "model_reasoning_effort = 'high'",
        "",
        "[profiles.other]",
        'model = "should-not-win"',
        'model_reasoning_effort = "low"',
      ].join("\n")
    );

    const detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.cc.model, "claude-opus-5-5");
    assert.equal(detected.cc.family, "claude");
    assert.equal(detected.codex.model, "gpt-6.3-astra");
    assert.equal(detected.codex.effort, "high");

    const serialized = JSON.stringify(detected);
    assert.ok(!serialized.includes(secretToken), "must not expose auth tokens");
    assert.ok(!serialized.includes(secretBaseUrl), "must not expose base URLs");
    assert.ok(!serialized.includes("ANTHROPIC_"), "must not expose env keys");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("detectLocalCliModels falls back to env model fields and ignores section-only TOML model", () => {
  const home = makeTempDir();
  try {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "  claude-opus-4-5  " } })
    );
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      ['[profiles.work]', 'model = "deepseek-chat"', 'model_reasoning_effort = "low"'].join("\n")
    );

    const detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.cc.model, "claude-opus-4-5");
    assert.equal(detected.cc.family, "claude");
    assert.equal(detected.codex.model, null);
    assert.equal(detected.codex.effort, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("detectLocalCliModels tolerates missing and malformed files", () => {
  const home = makeTempDir();
  try {
    const missing = detectLocalCliModels({ homeDir: home });
    assert.deepEqual(missing, {
      cc: { model: null, family: "unknown" },
      codex: { model: null, effort: null },
    });

    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{ not valid json");
    const malformed = detectLocalCliModels({ homeDir: home });
    assert.equal(malformed.cc.model, null);
    assert.equal(malformed.cc.family, "unknown");

    // Explicit paths override homeDir and never throw.
    const explicit = detectLocalCliModels({
      claudeSettingsPath: path.join(home, "does-not-exist.json"),
      codexConfigPath: path.join(home, "does-not-exist.toml"),
      homeDir: home,
    });
    assert.equal(explicit.cc.model, null);
    assert.equal(explicit.codex.model, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile returns defaults when no profile exists", () => {
  const home = makeTempDir();
  try {
    const result = loadTrihelmProfile({
      profilePath: path.join(home, "missing-profile.json"),
      env: {},
      homeDir: home,
    });
    assert.equal(result.exists, false);
    assert.equal(result.parseError, null);
    assert.equal(result.profilePath, path.join(home, "missing-profile.json"));
    assert.equal(PROFILE_SCHEMA_VERSION, 1);
    assert.equal(result.effective.schemaVersion, 1);
    assert.equal(result.effective.primaryCodingPool, "auto");
    assert.equal(result.effective.codex.dailyModel, null);
    assert.equal(result.effective.codex.heavyModel, null);
    assert.equal(result.effective.codex.imageModel, null);
    assert.equal(result.effective.codex.dailyEffort, "medium");
    assert.equal(result.effective.codex.heavyEffort, "high");
    assert.equal(result.effective.codex.imageGen, "auto");
    assert.equal(result.effective.codex.resolvedDailyModel, null);
    assert.equal(result.effective.codex.resolvedHeavyModel, null);
    assert.equal(result.effective.codex.resolvedImageModel, null);
    assert.equal(result.effective.pools.cc.family, "unknown");
    assert.equal(result.effective.pools.dsh.family, "deepseek");
    assert.equal(result.effective.pools.zcode.family, "glm");
    assert.equal(result.effective.controller.uiModel, null);
    assert.deepEqual(result.effective.controller.notes, []);
    assert.equal(result.effective.pricing.sourceUrl, "https://models.dev/api.json");
    assert.equal(result.effective.pricing.autoSync, true);
    assert.equal(result.effective.pricing.ttlHours, 24);
    assert.equal(result.effective.pricing.fallbackToCliCost, true);
    assert.deepEqual(result.effective.pricing.models, {});
    assert.deepEqual(DEFAULT_PROFILE.controller.notes, []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile deep-merges file values and sanitizes invalid fields", () => {
  const home = makeTempDir();
  try {
    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(
      profilePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryCodingPool: "dsh",
        codex: {
          dailyModel: "  gpt-6.2-sol  ",
          heavyModel: "",
          imageModel: "  ",
          dailyEffort: "low",
          heavyEffort: "",
          imageGen: "bogus",
        },
        pools: {
          cc: { family: "claude", defaultEffort: "medium" },
          dsh: { family: "" },
        },
        controller: {
          uiModel: "  Claude Opus 5.5  ",
          notes: ["  keep me  ", "", 42, null, "also keep"],
        },
      })
    );

    const result = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.equal(result.exists, true);
    assert.equal(result.parseError, null);
    assert.equal(result.effective.primaryCodingPool, "dsh");
    assert.equal(result.effective.codex.dailyModel, "gpt-6.2-sol");
    assert.equal(result.effective.codex.heavyModel, null);
    assert.equal(result.effective.codex.imageModel, null);
    assert.equal(result.effective.codex.dailyEffort, "low");
    assert.equal(result.effective.codex.heavyEffort, "high");
    assert.equal(result.effective.codex.imageGen, "auto");
    assert.equal(result.effective.codex.resolvedDailyModel, "gpt-6.2-sol");
    assert.equal(result.effective.codex.resolvedHeavyModel, "gpt-6.2-sol");
    assert.equal(result.effective.codex.resolvedImageModel, "gpt-6.2-sol");
    assert.equal(result.effective.pools.cc.family, "claude");
    assert.equal(result.effective.pools.cc.defaultEffort, "medium");
    assert.equal(result.effective.pools.dsh.family, "deepseek");
    assert.equal(result.effective.controller.uiModel, "Claude Opus 5.5");
    assert.deepEqual(result.effective.controller.notes, ["keep me", "also keep"]);

    // Invalid enum values in file are ignored.
    fs.writeFileSync(
      profilePath,
      JSON.stringify({ primaryCodingPool: "nope", codex: { imageGen: "nope" } })
    );
    const invalid = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.equal(invalid.effective.primaryCodingPool, "auto");
    assert.equal(invalid.effective.codex.imageGen, "auto");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile handles corrupt JSON with parseError and default fallback", () => {
  const home = makeTempDir();
  try {
    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(profilePath, "{ broken json");

    const result = loadTrihelmProfile({
      profilePath,
      env: { TRIHELM_PRIMARY_POOL: "zcode" },
      homeDir: home,
    });
    assert.equal(result.exists, true);
    assert.equal(typeof result.parseError, "string");
    assert.ok(result.parseError.length > 0);
    assert.equal(result.effective.primaryCodingPool, "zcode");

    fs.writeFileSync(profilePath, JSON.stringify(["not", "an", "object"]));
    const nonObject = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.equal(typeof nonObject.parseError, "string");
    assert.equal(nonObject.effective.primaryCodingPool, "auto");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile applies env overrides with precedence and clearing", () => {
  const home = makeTempDir();
  try {
    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(
      profilePath,
      JSON.stringify({
        primaryCodingPool: "dsh",
        codex: {
          dailyModel: "file-daily",
          heavyModel: "file-heavy",
          imageModel: "file-image",
          dailyEffort: "low",
          heavyEffort: "medium",
          imageGen: "codex",
        },
        pools: { cc: { family: "glm" } },
        controller: { uiModel: "file-ui", notes: ["note"] },
      })
    );

    const overridden = loadTrihelmProfile({
      profilePath,
      env: {
        TRIHELM_PRIMARY_POOL: "cc",
        CODEX_DAILY_MODEL: "  env-daily  ",
        CODEX_HEAVY_MODEL: "env-heavy",
        CODEX_IMAGE_MODEL: "env-image",
        CODEX_DAILY_EFFORT: "high",
        CODEX_HEAVY_EFFORT: "low",
        TRIHELM_IMAGE_GEN: "builtin",
        CC_MODEL_FAMILY: "deepseek",
        TRIHELM_UI_MODEL: "env-ui",
      },
      homeDir: home,
    });
    assert.equal(overridden.effective.primaryCodingPool, "cc");
    assert.equal(overridden.effective.codex.dailyModel, "env-daily");
    assert.equal(overridden.effective.codex.heavyModel, "env-heavy");
    assert.equal(overridden.effective.codex.imageModel, "env-image");
    assert.equal(overridden.effective.codex.dailyEffort, "high");
    assert.equal(overridden.effective.codex.heavyEffort, "low");
    assert.equal(overridden.effective.codex.imageGen, "builtin");
    assert.equal(overridden.effective.pools.cc.family, "deepseek");
    assert.equal(overridden.effective.controller.uiModel, "env-ui");
    assert.deepEqual(overridden.effective.controller.notes, ["note"]);

    const cleared = loadTrihelmProfile({
      profilePath,
      env: {
        CODEX_DAILY_MODEL: "none",
        CODEX_HEAVY_MODEL: "DEFAULT",
        CODEX_IMAGE_MODEL: "default",
        TRIHELM_UI_MODEL: "none",
        TRIHELM_PRIMARY_POOL: "invalid",
        TRIHELM_IMAGE_GEN: "invalid",
        CC_MODEL_FAMILY: "   ",
      },
      homeDir: home,
    });
    assert.equal(cleared.effective.codex.dailyModel, null);
    assert.equal(cleared.effective.codex.heavyModel, null);
    assert.equal(cleared.effective.codex.imageModel, null);
    assert.equal(cleared.effective.codex.resolvedDailyModel, null);
    assert.equal(cleared.effective.codex.resolvedHeavyModel, null);
    assert.equal(cleared.effective.codex.resolvedImageModel, null);
    assert.equal(cleared.effective.controller.uiModel, null);
    // Invalid enum env values are ignored, file values remain.
    assert.equal(cleared.effective.primaryCodingPool, "dsh");
    assert.equal(cleared.effective.codex.imageGen, "codex");
    assert.equal(cleared.effective.pools.cc.family, "glm");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile resolves auto CC family from local Claude settings", () => {
  const home = makeTempDir();
  try {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ model: "deepseek-chat" })
    );
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      ['model = "gpt-6.3-astra"', 'model_reasoning_effort = "high"'].join("\n")
    );

    const auto = loadTrihelmProfile({ env: {}, homeDir: home });
    assert.equal(auto.effective.pools.cc.family, "deepseek");
    assert.equal(auto.detected.cc.model, "deepseek-chat");
    assert.equal(auto.detected.cc.family, "deepseek");
    assert.equal(auto.detected.codex.model, "gpt-6.3-astra");
    assert.equal(auto.detected.codex.effort, "high");
    assert.equal(auto.effective.codex.dailyModel, null);
    assert.equal(auto.effective.codex.resolvedDailyModel, "gpt-6.3-astra");
    assert.equal(auto.effective.codex.resolvedHeavyModel, "gpt-6.3-astra");
    assert.equal(auto.effective.codex.resolvedImageModel, "gpt-6.3-astra");

    const explicit = loadTrihelmProfile({
      env: { CC_MODEL_FAMILY: "claude" },
      homeDir: home,
    });
    assert.equal(explicit.effective.pools.cc.family, "claude");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("resolveCodexModelAlias resolves role aliases and explicit slugs", () => {
  const effective = {
    codex: {
      dailyModel: "gpt-6.2-sol",
      heavyModel: "gpt-6.3-astra",
      imageModel: "gpt-image-2",
    },
  };
  assert.equal(resolveCodexModelAlias(undefined, effective), "gpt-6.2-sol");
  assert.equal(resolveCodexModelAlias(null, effective), "gpt-6.2-sol");
  assert.equal(resolveCodexModelAlias("", effective), "gpt-6.2-sol");
  assert.equal(resolveCodexModelAlias("daily", effective), "gpt-6.2-sol");
  assert.equal(resolveCodexModelAlias(" DAILY ", effective), "gpt-6.2-sol");
  assert.equal(resolveCodexModelAlias("heavy", effective), "gpt-6.3-astra");
  assert.equal(resolveCodexModelAlias("image", effective), "gpt-image-2");
  assert.equal(resolveCodexModelAlias("  gpt-6.2-sol  ", effective), "gpt-6.2-sol");
  assert.equal(resolveCodexModelAlias("custom-model", effective), "custom-model");

  const partial = { codex: { dailyModel: null, heavyModel: "only-heavy", imageModel: null } };
  assert.equal(resolveCodexModelAlias(undefined, partial), undefined);
  assert.equal(resolveCodexModelAlias("daily", partial), undefined);
  assert.equal(resolveCodexModelAlias("heavy", partial), "only-heavy");
  assert.equal(resolveCodexModelAlias("image", partial), undefined);

  const dailyOnly = { codex: { dailyModel: "daily-slug", heavyModel: null, imageModel: null } };
  assert.equal(resolveCodexModelAlias("heavy", dailyOnly), "daily-slug");
  assert.equal(resolveCodexModelAlias("image", dailyOnly), "daily-slug");

  const empty = { codex: { dailyModel: null, heavyModel: null, imageModel: null } };
  assert.equal(resolveCodexModelAlias(undefined, empty), undefined);
  assert.equal(resolveCodexModelAlias("daily", empty), undefined);
  assert.equal(resolveCodexModelAlias("heavy", empty), undefined);
  assert.equal(resolveCodexModelAlias("image", empty), undefined);

  // Accepts the full loadTrihelmProfile result as well.
  const home = makeTempDir();
  try {
    const loaded = loadTrihelmProfile({ env: { CODEX_DAILY_MODEL: "gpt-6.2-sol" }, homeDir: home });
    assert.equal(resolveCodexModelAlias("daily", loaded), "gpt-6.2-sol");
    assert.equal(resolveCodexModelAlias(undefined, loaded.effective), "gpt-6.2-sol");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("detectLocalCliModels ignores model lines embedded in multiline TOML strings, arrays, and tables", () => {
  const home = makeTempDir();
  try {
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    const configPath = path.join(home, ".codex", "config.toml");
    fs.writeFileSync(
      configPath,
      [
        'instructions = """',
        'model = "https://example.invalid/?token=CANARY"',
        'model_reasoning_effort = "high"',
        '"""',
        "notes = '''",
        'model = "literal-canary"',
        "'''",
        'tags = [',
        '  "model = \\"array-canary\\"",',
        "]",
        "inline = { model = \"inline-canary\" }",
        'model = "gpt-6.3-astra" # trailing comment',
        "model_reasoning_effort = 'medium'",
        "[profiles.other]",
        'model = "should-not-win"',
      ].join("\n")
    );

    const detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.codex.model, "gpt-6.3-astra");
    assert.equal(detected.codex.effort, "medium");
    const serialized = JSON.stringify(detected);
    assert.ok(!serialized.includes("CANARY"), "multiline string content must not leak");
    assert.ok(!serialized.includes("canary"), "embedded lines must not leak");
    assert.ok(!serialized.includes("example.invalid"), "URLs must not leak");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("detectLocalCliModels decodes TOML escapes and rejects malformed trailing tokens and credentials", () => {
  const home = makeTempDir();
  try {
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    const configPath = path.join(home, ".codex", "config.toml");

    // Escaped quotes, backslashes, and Unicode escapes decode properly.
    fs.writeFileSync(
      configPath,
      [
        'model = "gpt-6.3-astra\\"v2\\\\beta\\u0041\\U00000042"',
        "model_reasoning_effort = 'h\\nigh' # literal keeps backslash",
      ].join("\n")
    );
    let detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.codex.model, 'gpt-6.3-astra"v2\\betaAB');
    assert.equal(detected.codex.effort, "h\\nigh");

    // Trailing garbage after the closing quote is rejected.
    fs.writeFileSync(
      configPath,
      [
        'model = "gpt-6.3-astra" trailing-token',
        'model_reasoning_effort = "high" extra',
      ].join("\n")
    );
    detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.codex.model, null);
    assert.equal(detected.codex.effort, null);

    // URL / credential-looking values are rejected by sanitizeDetectedScalar.
    for (const bad of [
      'model = "https://example.invalid/endpoint"',
      'model = "token=abc123"',
      'model = "sk-live-secret"',
      'model = "Bearer abc"',
      'model = "key=value"',
      'model = "secret=value"',
      'model = "password=hunter2"',
      `model = "${"a".repeat(129)}"`,
    ]) {
      fs.writeFileSync(configPath, bad);
      const result = detectLocalCliModels({ homeDir: home });
      assert.equal(result.codex.model, null, `must reject ${bad}`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile resolves auto family for dsh and zcode from env defaults", () => {
  const home = makeTempDir();
  try {
    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(
      profilePath,
      JSON.stringify({
        pools: {
          cc: { family: " AUTO " },
          dsh: { family: "auto" },
          zcode: { family: "AUTO" },
        },
      })
    );

    const withoutEnv = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.equal(withoutEnv.effective.pools.cc.family, "unknown");
    assert.equal(withoutEnv.effective.pools.dsh.family, "deepseek");
    assert.equal(withoutEnv.effective.pools.zcode.family, "glm");
    const mapWithoutEnv = getPoolFamilyMap(withoutEnv.effective);
    assert.equal(mapWithoutEnv.dsh, "deepseek");
    assert.equal(mapWithoutEnv.zcode, "glm");
    assert.ok(!Object.values(mapWithoutEnv).includes("auto"));

    const withEnv = loadTrihelmProfile({
      profilePath,
      env: {
        DSH_DEFAULT_MODEL: "qwen3-coder-plus",
        ZCODE_DEFAULT_MODEL: "claude-sonnet-4-5",
      },
      homeDir: home,
    });
    assert.equal(withEnv.effective.pools.dsh.family, "qwen");
    assert.equal(withEnv.effective.pools.zcode.family, "claude");
    const mapWithEnv = getPoolFamilyMap(withEnv.effective);
    assert.equal(mapWithEnv.dsh, "qwen");
    assert.equal(mapWithEnv.zcode, "claude");

    // Empty profile family resolves from env too.
    fs.writeFileSync(
      profilePath,
      JSON.stringify({ pools: { dsh: { family: "" }, zcode: { family: "" } } })
    );
    const emptyFamily = loadTrihelmProfile({
      profilePath,
      env: { DSH_DEFAULT_MODEL: "kimi-k2", ZCODE_DEFAULT_MODEL: "glm-4.6" },
      homeDir: home,
    });
    assert.equal(emptyFamily.effective.pools.dsh.family, "kimi");
    assert.equal(emptyFamily.effective.pools.zcode.family, "glm");

    // Explicit families are normalized to lowercase.
    const explicit = getPoolFamilyMap({
      pools: {
        cc: { family: " CLAUDE " },
        dsh: { family: " QWEN " },
        zcode: { family: " Auto " },
      },
    });
    assert.equal(explicit.cc, "claude");
    assert.equal(explicit.dsh, "qwen");
    assert.equal(explicit.zcode, "glm");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile accepts controller.notes as a single string or array", () => {
  const home = makeTempDir();
  try {
    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(
      profilePath,
      JSON.stringify({ controller: { notes: "  Reply in Chinese  " } })
    );
    const single = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.deepEqual(single.effective.controller.notes, ["Reply in Chinese"]);

    fs.writeFileSync(profilePath, JSON.stringify({ controller: { notes: "   " } }));
    const blank = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.deepEqual(blank.effective.controller.notes, []);

    fs.writeFileSync(profilePath, JSON.stringify({ controller: { notes: ["a", " b "] } }));
    const array = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.deepEqual(array.effective.controller.notes, ["a", "b"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile merges and sanitizes pricing config, aliases, and env overrides", () => {
  const home = makeTempDir();
  try {
    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(
      profilePath,
      JSON.stringify({
        pricing: {
          sourceUrl: "  https://pricing.example.test/api.json  ",
          autoSync: false,
          ttlHours: 9999,
          fallbackToCliCost: false,
          models: {
            "  codex:gpt-6.3-astra  ": {
              input: 1.5,
              output: 6,
              cacheRead: 0.15,
              cacheWrite: 1.25,
              reasoning: 7,
            },
            "deepseek-v4-1-flash": "  deepseek/deepseek-flash  ",
            "free-model": { free: true },
            "invalid-empty": {},
            "negative-only": { input: -1, output: "nope" },
            "": { input: 1, output: 1 },
            "": "ignored",
          },
        },
      })
    );

    const loaded = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.equal(loaded.effective.pricing.sourceUrl, "https://pricing.example.test/api.json");
    assert.equal(loaded.effective.pricing.autoSync, false);
    assert.equal(loaded.effective.pricing.ttlHours, 720);
    assert.equal(loaded.effective.pricing.fallbackToCliCost, false);
    assert.deepEqual(loaded.effective.pricing.models, {
      "codex:gpt-6.3-astra": {
        input: 1.5,
        output: 6,
        cache_read: 0.15,
        cache_write: 1.25,
        reasoning: 7,
      },
      "deepseek-v4-1-flash": "deepseek/deepseek-flash",
      "free-model": { free: true },
    });

    const overridden = loadTrihelmProfile({
      profilePath,
      env: {
        TRIHELM_PRICING_URL: "http://127.0.0.1:9999/api.json",
        TRIHELM_PRICING_AUTO_SYNC: "true",
      },
      homeDir: home,
    });
    assert.equal(overridden.effective.pricing.sourceUrl, "http://127.0.0.1:9999/api.json");
    assert.equal(overridden.effective.pricing.autoSync, true);

    const disabled = loadTrihelmProfile({
      profilePath,
      env: { TRIHELM_PRICING_AUTO_SYNC: "false", TRIHELM_PRICING_URL: "not-a-url" },
      homeDir: home,
    });
    assert.equal(disabled.effective.pricing.sourceUrl, "https://pricing.example.test/api.json");
    assert.equal(disabled.effective.pricing.autoSync, false);

    // ttlHours clamps to the lower bound too; invalid URL keeps default.
    fs.writeFileSync(
      profilePath,
      JSON.stringify({ pricing: { ttlHours: 0.1, sourceUrl: "javascript:alert(1)" } })
    );
    const clamped = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    assert.equal(clamped.effective.pricing.ttlHours, 1);
    assert.equal(clamped.effective.pricing.sourceUrl, "https://models.dev/api.json");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("getPoolFamilyMap returns effective family map with codex openai", () => {
  const home = makeTempDir();
  try {
    const loaded = loadTrihelmProfile({ env: {}, homeDir: home });
    const map = getPoolFamilyMap(loaded.effective);
    assert.equal(map.codex, "openai");
    assert.equal(map.dsh, "deepseek");
    assert.equal(map.zcode, "glm");
    assert.equal(map.cc, "unknown");

    const custom = getPoolFamilyMap({
      pools: { cc: { family: "claude" }, dsh: { family: "qwen" }, zcode: { family: "glm" } },
    });
    assert.deepEqual(custom, { cc: "claude", dsh: "qwen", zcode: "glm", codex: "openai" });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("detectLocalCliModels handles quoted, literal-quoted, and dotted TOML keys with multiline values", () => {
  const home = makeTempDir();
  try {
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    const configPath = path.join(home, ".codex", "config.toml");

    // Basic-quoted key with a multiline basic string value must not leak the
    // embedded `model = ...` line into root scope.
    fs.writeFileSync(
      configPath,
      ['"notes" = """', 'model = "embedded"', '"""', 'model = "real"'].join("\n")
    );
    let detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.codex.model, "real");
    assert.ok(!JSON.stringify(detected).includes("embedded"));

    // Literal-quoted key with a multiline literal string value.
    fs.writeFileSync(
      configPath,
      ["'notes' = '''", "model = 'embedded'", "'''", 'model = "real"'].join("\n")
    );
    detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.codex.model, "real");
    assert.ok(!JSON.stringify(detected).includes("embedded"));

    // Dotted key with a multiline basic string value.
    fs.writeFileSync(
      configPath,
      ['a.b = """', 'model = "embedded"', '"""', 'model = "real"'].join("\n")
    );
    detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.codex.model, "real");
    assert.ok(!JSON.stringify(detected).includes("embedded"));

    // Dotted key with whitespace around the dot.
    fs.writeFileSync(
      configPath,
      ['a . b = """', 'model_reasoning_effort = "embedded"', '"""', 'model_reasoning_effort = "high"'].join("\n")
    );
    detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.codex.effort, "high");

    // Quoted root keys still resolve normally.
    fs.writeFileSync(configPath, ['"model" = "real-quoted"', "'model_reasoning_effort' = 'low'"].join("\n"));
    detected = detectLocalCliModels({ homeDir: home });
    assert.equal(detected.codex.model, "real-quoted");
    assert.equal(detected.codex.effort, "low");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("discoverAcpAgents returns {} on an empty sandbox PATH and homeDir", () => {
  const home = makeTempDir();
  try {
    const found = discoverAcpAgents({
      env: { PATH: path.join(home, "empty-bin") },
      homeDir: home,
      existsSync: () => false,
    });
    assert.deepEqual(found, {});
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("discoverAcpAgents finds fake kimi binary and config.toml default model with family", () => {
  const home = makeTempDir();
  try {
    const binDir = path.join(home, "fake-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const kimiBin = path.join(binDir, "kimi");
    fs.writeFileSync(kimiBin, "#!/bin/sh\n", { mode: 0o755 });
    fs.mkdirSync(path.join(home, ".kimi-code"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".kimi-code", "config.toml"),
      'default_model = "kimi-k3.2-flash"\n\n[providers.local]\nbase_url = "http://127.0.0.1:8080"\n'
    );
    const found = discoverAcpAgents({
      env: { PATH: binDir },
      homeDir: home,
    });
    assert.ok(found.kimi, `expected kimi in ${JSON.stringify(found)}`);
    assert.equal(found.kimi.command, kimiBin);
    assert.deepEqual(found.kimi.args, ["acp"]);
    assert.equal(found.kimi.label, "Kimi Code");
    assert.equal(found.kimi.detectedModel, "kimi-k3.2-flash");
    assert.equal(found.kimi.family, "kimi");
    assert.equal(found.kimi.source, "auto");
    assert.equal(found.opencode, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile merges acpAgents overrides/additions and monitor & pricing.secondaryUrls config", () => {
  const home = makeTempDir();
  try {
    const binDir = path.join(home, "fake-bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "kimi"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "gemini"), "#!/bin/sh\n", { mode: 0o755 });

    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(
      profilePath,
      JSON.stringify({
        acpAgents: {
          // Disable auto-discovered gemini agent.
          gemini: { enabled: false },
          // Custom ACP agent with zero code changes.
          mycustom: {
            label: "Custom Agent",
            command: path.join(binDir, "my-custom-bin"),
            args: ["serve", "--acp"],
            model: "glm-5.0",
            defaultEffort: "medium",
            maxConcurrency: 2,
            env: { SECRET_TOKEN: "should-never-leak" },
          },
          // Override label on auto-discovered kimi without dropping command/args.
          kimi: { label: "My Kimi", command: path.join(binDir, "kimi") },
          // Secret-looking / URL command values are sanitized out.
          evil: { command: "https://evil.example/agent" },
        },
        monitor: {
          scanLocalSessions: false,
          ingestFile: "~/custom-events.jsonl",
          externalSources: [
            { id: "foo", dir: "~/logs", filePattern: "*.jsonl", modelPath: "m", usagePath: "u" },
            { dir: "" }, // invalid -> dropped
          ],
        },
        pricing: {
          secondaryUrls: ["http://127.0.0.1:8080/v1", "not-a-url", "https://example.com/api"],
          autoDiscoverLocalGateway: false,
        },
      })
    );

    const result = loadTrihelmProfile({
      profilePath,
      env: { PATH: binDir },
      homeDir: home,
    });
    const agents = result.effective.acpAgents;
    assert.equal(agents.gemini, undefined, "enabled:false must disable auto-discovered agent");
    assert.ok(agents.kimi);
    assert.equal(agents.kimi.label, "My Kimi");
    assert.deepEqual(agents.kimi.args, ["acp"]);
    assert.ok(agents.mycustom);
    assert.equal(agents.mycustom.family, "glm");
    assert.equal(agents.mycustom.maxConcurrency, 2);
    assert.equal(agents.evil, undefined);
    assert.ok(!JSON.stringify(agents).includes("should-never-leak"));
    assert.ok(!JSON.stringify(agents).includes("SECRET_TOKEN"));

    // detected.acpAgents keeps raw auto-discovery before user overrides.
    assert.ok(result.detected.acpAgents.gemini);
    assert.ok(result.resolved.effective.acpAgents.mycustom);
    assert.equal(result.resolved.effective.acpAgents.gemini, undefined);

    // monitor config validation.
    assert.deepEqual(result.effective.monitor, {
      scanLocalSessions: false,
      ingestFile: "~/custom-events.jsonl",
      externalSources: [
        { id: "foo", dir: "~/logs", filePattern: "*.jsonl", modelPath: "m", usagePath: "u" },
      ],
    });

    // pricing.secondaryUrls & autoDiscoverLocalGateway validation.
    assert.deepEqual(result.effective.pricing.secondaryUrls, [
      "http://127.0.0.1:8080/v1",
      "https://example.com/api",
    ]);
    assert.equal(result.effective.pricing.autoDiscoverLocalGateway, false);

    // Defaults preserved when omitted.
    const defaults = loadTrihelmProfile({ profilePath: path.join(home, "none.json"), env: {}, homeDir: path.join(home, "empty-home") });
    assert.deepEqual(defaults.effective.monitor, {
      scanLocalSessions: true,
      ingestFile: null,
      externalSources: [],
    });
    assert.deepEqual(defaults.effective.pricing.secondaryUrls, []);
    assert.equal(defaults.effective.pricing.autoDiscoverLocalGateway, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("inferModelFamily uses catalog when passed and keeps regex fallback without catalog", () => {
  const catalog = {
    entries: {
      "moonshotai/custom-xyz": {
        provider: "moonshotai",
        id: "custom-xyz",
        name: "custom-xyz",
        cost: { input: 1, output: 2 },
      },
    },
  };
  assert.equal(inferModelFamily("custom-xyz", catalog), "kimi");
  assert.equal(inferModelFamily("kimi-k2"), "kimi");
  assert.equal(inferModelFamily("deepseek-v3.2", catalog), "deepseek");
});

test("profile redacts credential-bearing acp args and sanitizePublicProfile strips args and URL credentials", () => {
  const home = makeTempDir();
  try {
    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(
      profilePath,
      JSON.stringify({
        acpAgents: {
          custom: {
            command: "/usr/local/bin/custom-acp",
            args: [
              "serve",
              "--token",
              "super-secret-token-value",
              "--api-key=sk-live-abcdef123456",
              "--key",
              "another-secret-key",
              "--secret=my-secret",
              "--password",
              "hunter2",
              "--header=token=header-tok-xyz",
              "key=inline-key-999",
            ],
          },
        },
        pricing: {
          secondaryUrls: ["http://user:pass@127.0.0.1:9999/v1/models"],
        },
      })
    );
    const resolved = loadTrihelmProfile({ profilePath, env: {}, homeDir: home });
    const args = resolved.effective.acpAgents.custom.args;
    assert.ok(!args.includes("super-secret-token-value"), "token value redacted");
    assert.ok(!JSON.stringify(args).includes("sk-live-abcdef123456"), "api-key inline value redacted");
    assert.ok(!JSON.stringify(args).includes("another-secret-key"), "key value redacted");
    assert.ok(!JSON.stringify(args).includes("my-secret"), "secret inline value redacted");
    assert.ok(!JSON.stringify(args).includes("hunter2"), "password value redacted");
    assert.ok(!JSON.stringify(args).includes("header-tok-xyz"), "embedded token= value redacted");
    assert.ok(!JSON.stringify(args).includes("inline-key-999"), "key= inline value redacted");

    // Non-enumerable runtime args keep original flags for internal spawning, but never leak in JSON.
    assert.ok(!JSON.stringify(resolved.effective).includes("super-secret-token-value"));
    assert.ok(resolved.resolved.runtimeAcpAgents.custom.args.includes("super-secret-token-value"));

    const pub = sanitizePublicProfile(resolved);
    assert.equal(pub.effective.acpAgents.custom.args, undefined, "public profile omits acp args");
    assert.ok(!("runtimeAcpAgents" in pub.resolved), "public profile omits runtimeAcpAgents");
    assert.ok(!JSON.stringify(pub).includes("super-secret-token-value"));
    assert.ok(!JSON.stringify(pub).includes("user:pass"));
    assert.deepEqual(pub.effective.pricing.secondaryUrls, ["http://127.0.0.1:9999/v1/models"]);

    // Bare effective profile also supported; original not mutated.
    const barePub = sanitizePublicProfile(resolved.effective);
    assert.equal(barePub.acpAgents.custom.args, undefined);
    assert.ok(resolved.effective.acpAgents.custom.args.length > 0, "original not mutated");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("loadTrihelmProfile accepts catalog for pool and ACP family inference and getPoolFamilyMap includes ACP agents", () => {
  const home = makeTempDir();
  try {
    const binDir = path.join(home, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "kimi"), "#!/bin/sh\n", { mode: 0o755 });
    // Kimi config default_model is an opaque slug that only the catalog can classify.
    fs.mkdirSync(path.join(home, ".kimi-code"), { recursive: true });
    fs.writeFileSync(path.join(home, ".kimi-code", "config.toml"), 'default_model = "mystery-k"\n');
    const profilePath = path.join(home, "profile.json");
    fs.writeFileSync(
      profilePath,
      JSON.stringify({
        pools: { dsh: { family: "auto" }, zcode: { family: "auto" } },
        acpAgents: {
          customacp: { command: path.join(binDir, "custom-bin"), model: "mystery-z" },
          familyacp: { command: path.join(binDir, "other-bin"), family: "explicit-fam" },
        },
      })
    );
    const catalog = {
      entries: {
        "moonshotai/mystery-k": { provider: "moonshotai", id: "mystery-k", name: "mystery-k", cost: { input: 1, output: 2 } },
        "zhipuai/mystery-z": { provider: "zhipuai", id: "mystery-z", name: "mystery-z", cost: { input: 1, output: 2 } },
      },
    };
    const loaded = loadTrihelmProfile({
      profilePath,
      env: { PATH: binDir, DSH_DEFAULT_MODEL: "mystery-k", ZCODE_DEFAULT_MODEL: "mystery-z" },
      homeDir: home,
      catalog,
    });
    assert.equal(loaded.effective.pools.dsh.family, "kimi", "catalog passed to dsh inferModelFamily");
    assert.equal(loaded.effective.pools.zcode.family, "glm", "catalog passed to zcode inferModelFamily");
    assert.equal(loaded.effective.acpAgents.customacp.family, "glm", "catalog passed to acpAgents family inference");
    assert.equal(loaded.effective.acpAgents.familyacp.family, "explicit-fam", "explicit family preserved");

    const map = getPoolFamilyMap(loaded.effective);
    assert.equal(map["acp:customacp"], "glm");
    assert.equal(map["acp:familyacp"], "explicit-fam");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
