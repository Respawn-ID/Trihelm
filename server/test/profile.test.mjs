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
