import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "install.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("install.mjs wires --zcode-bin and --zcode-concurrency into mcp_config.json env", () => {
  const sandbox = makeTempDir("trihelm-zcode-install-");
  try {
    const pluginDir = path.join(sandbox, "plugins", "codex-dsh-orchestrator");
    const mcpConfig = path.join(sandbox, "mcp_config.json");
    const fakeCodex = path.join(sandbox, "fake-codex");
    const fakeZcode = path.join(sandbox, "bin", "zcode.cjs");
    const builtinConfig = path.join(sandbox, "bin", "provider", "zcode-builtin.json");
    fs.mkdirSync(path.dirname(fakeZcode), { recursive: true });
    fs.mkdirSync(path.dirname(builtinConfig), { recursive: true });
    fs.writeFileSync(fakeCodex, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeZcode, "// fake zcode bundle\n", "utf8");
    fs.writeFileSync(builtinConfig, "{}\n", "utf8");

    fs.writeFileSync(
      mcpConfig,
      JSON.stringify({ mcpServers: { "existing-server": { command: "echo", args: ["hi"] } } }, null, 2),
      "utf8"
    );

    // Dry-run surfaces ZCode detection without touching disk
    const dryOut = execFileSync(
      process.execPath,
      [
        INSTALL_SCRIPT,
        "--dry-run",
        "--skip-npm",
        "--plugin-dir",
        pluginDir,
        "--mcp-config",
        mcpConfig,
        "--zcode-bin",
        fakeZcode,
        "--zcode-concurrency",
        "5",
      ],
      { encoding: "utf8" }
    );
    assert.match(dryOut, /ZCode CLI\s+:\s+FOUND/);
    assert.match(dryOut, /ZCODE_MAX_CONCURRENCY": "5"/);
    assert.equal(fs.existsSync(pluginDir), false);

    execFileSync(
      process.execPath,
      [
        INSTALL_SCRIPT,
        "--skip-npm",
        "--plugin-dir",
        pluginDir,
        "--mcp-config",
        mcpConfig,
        "--codex-bin",
        fakeCodex,
        "--dsh-concurrency",
        "4",
        "--zcode-bin",
        fakeZcode,
        "--zcode-concurrency",
        "5",
      ],
      { encoding: "utf8" }
    );

    const merged = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    assert.deepEqual(merged.mcpServers["existing-server"], { command: "echo", args: ["hi"] });
    const entry = merged.mcpServers["codex-dsh-orchestrator"];
    assert.ok(entry);
    assert.equal(entry.args[0], path.join(pluginDir, "server", "index.mjs"));
    assert.equal(entry.env.CODEX_BIN, fakeCodex);
    assert.equal(entry.env.DSH_MAX_CONCURRENCY, "4");
    assert.equal(entry.env.ZCODE_BIN, fakeZcode);
    assert.equal(entry.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, builtinConfig);
    assert.equal(entry.env.ZCODE_MAX_CONCURRENCY, "5");

    // Uninstall still preserves unrelated MCP servers
    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "--uninstall", "--plugin-dir", pluginDir, "--mcp-config", mcpConfig],
      { encoding: "utf8" }
    );
    const afterUninstall = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    assert.deepEqual(afterUninstall.mcpServers["existing-server"], { command: "echo", args: ["hi"] });
    assert.equal(afterUninstall.mcpServers["codex-dsh-orchestrator"], undefined);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install.mjs auto-detects ZCode from ZCODE_BIN and omits builtin config when absent", () => {
  const sandbox = makeTempDir("trihelm-zcode-install-env-");
  try {
    const pluginDir = path.join(sandbox, "plugins", "codex-dsh-orchestrator");
    const mcpConfig = path.join(sandbox, "mcp_config.json");
    const fakeZcode = path.join(sandbox, "zcode-native");
    fs.writeFileSync(fakeZcode, "#!/bin/sh\n", { mode: 0o755 });

    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "--skip-npm", "--plugin-dir", pluginDir, "--mcp-config", mcpConfig],
      {
        encoding: "utf8",
        env: { ...process.env, ZCODE_BIN: fakeZcode },
      }
    );

    const merged = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    const entry = merged.mcpServers["codex-dsh-orchestrator"];
    assert.equal(entry.env.ZCODE_BIN, fakeZcode);
    assert.equal(entry.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, undefined);
    assert.equal(entry.env.ZCODE_MAX_CONCURRENCY, undefined);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install.mjs rejects non-integer or out-of-range concurrency flags", () => {
  const sandbox = makeTempDir("trihelm-concurrency-validation-");
  try {
    const baseArgs = [
      INSTALL_SCRIPT,
      "--dry-run",
      "--skip-npm",
      "--plugin-dir",
      path.join(sandbox, "plugin"),
      "--mcp-config",
      path.join(sandbox, "mcp.json"),
    ];
    for (const flag of ["--zcode-concurrency", "--dsh-concurrency"]) {
      for (const value of ["garbage", "0", "7", "2.5"]) {
        const res = spawnSync(process.execPath, [...baseArgs, flag, value], {
          encoding: "utf8",
        });
        assert.notEqual(res.status, 0, `${flag} ${value} must fail`);
        assert.match(
          res.stderr,
          new RegExp(`${flag.replace(/-/g, "\\-")} must be an integer from 1 to 6`)
        );
      }
    }
    for (const value of ["1", "6"]) {
      const res = spawnSync(process.execPath, [...baseArgs, "--zcode-concurrency", value], {
        encoding: "utf8",
      });
      assert.equal(res.status, 0, `valid concurrency ${value} must be accepted`);
      assert.match(res.stdout, new RegExp(`ZCODE_MAX_CONCURRENCY": "${value}"`));
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install.mjs preserves user disable/cost/routing env flags across dry-run and real reinstall", () => {
  const sandbox = makeTempDir("trihelm-env-preserve-");
  try {
    const pluginDir = path.join(sandbox, "plugins", "codex-dsh-orchestrator");
    const mcpConfig = path.join(sandbox, "mcp_config.json");
    const fakeCodex = path.join(sandbox, "fake-codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(
      mcpConfig,
      JSON.stringify(
        {
          mcpServers: {
            "existing-server": { command: "echo", args: ["hi"] },
            "codex-dsh-orchestrator": {
              command: "node",
              args: ["old/index.mjs"],
              env: {
                DSH_DISABLED: "1",
                ZCODE_DISABLED: "1",
                CC_COST_WEIGHT: "0.25",
                DSH_DAILY_SOFT_CALLS: "40",
                ZCODE_DEFAULT_MODEL: "glm-4.6",
              },
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const cleanEnv = { ...process.env };
    for (const key of [
      "DSH_DISABLED",
      "TRIHELM_DISABLE_DSH",
      "ZCODE_DISABLED",
      "TRIHELM_DISABLE_ZCODE",
      "CC_DISABLED",
      "TRIHELM_DISABLE_CC",
      "CC_COST_WEIGHT",
      "DSH_DAILY_SOFT_CALLS",
      "ZCODE_DEFAULT_MODEL",
    ]) {
      delete cleanEnv[key];
    }

    const dryOut = execFileSync(
      process.execPath,
      [
        INSTALL_SCRIPT,
        "--dry-run",
        "--skip-npm",
        "--plugin-dir",
        pluginDir,
        "--mcp-config",
        mcpConfig,
        "--codex-bin",
        fakeCodex,
      ],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.match(dryOut, /"DSH_DISABLED": "1"/);
    assert.match(dryOut, /"ZCODE_DISABLED": "1"/);
    assert.match(dryOut, /"CC_COST_WEIGHT": "0\.25"/);
    assert.match(dryOut, /"DSH_DAILY_SOFT_CALLS": "40"/);
    assert.match(dryOut, /"ZCODE_DEFAULT_MODEL": "glm-4\.6"/);
    assert.equal(fs.existsSync(pluginDir), false);

    execFileSync(
      process.execPath,
      [
        INSTALL_SCRIPT,
        "--skip-npm",
        "--plugin-dir",
        pluginDir,
        "--mcp-config",
        mcpConfig,
        "--codex-bin",
        fakeCodex,
      ],
      { encoding: "utf8", env: cleanEnv }
    );
    const merged = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    assert.deepEqual(merged.mcpServers["existing-server"], { command: "echo", args: ["hi"] });
    const env = merged.mcpServers["codex-dsh-orchestrator"].env;
    assert.equal(env.DSH_DISABLED, "1");
    assert.equal(env.ZCODE_DISABLED, "1");
    assert.equal(env.CC_COST_WEIGHT, "0.25");
    assert.equal(env.DSH_DAILY_SOFT_CALLS, "40");
    assert.equal(env.ZCODE_DEFAULT_MODEL, "glm-4.6");
    assert.equal(env.CODEX_BIN, fakeCodex);

    // Parent env overrides preserved config value on subsequent reinstall.
    execFileSync(
      process.execPath,
      [
        INSTALL_SCRIPT,
        "--skip-npm",
        "--plugin-dir",
        pluginDir,
        "--mcp-config",
        mcpConfig,
        "--codex-bin",
        fakeCodex,
      ],
      { encoding: "utf8", env: { ...cleanEnv, CC_COST_WEIGHT: "0.75" } }
    );
    const mergedOverride = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    assert.equal(mergedOverride.mcpServers["codex-dsh-orchestrator"].env.CC_COST_WEIGHT, "0.75");
    assert.equal(mergedOverride.mcpServers["codex-dsh-orchestrator"].env.DSH_DISABLED, "1");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install.mjs wires --claude-bin, --cc-concurrency, --disable/--enable and preserves profile env", () => {
  const sandbox = makeTempDir("trihelm-v110-install-flags-");
  try {
    const pluginDir = path.join(sandbox, "plugins", "codex-dsh-orchestrator");
    const mcpConfig = path.join(sandbox, "mcp_config.json");
    const dataDir = path.join(sandbox, "plugin_data");
    const fakeCodex = path.join(sandbox, "fake-codex");
    const fakeClaude = path.join(sandbox, "bin", "claude");
    fs.mkdirSync(path.dirname(fakeClaude), { recursive: true });
    fs.writeFileSync(fakeCodex, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeClaude, "#!/bin/sh\n", { mode: 0o755 });

    fs.writeFileSync(
      mcpConfig,
      JSON.stringify(
        {
          mcpServers: {
            "existing-server": { command: "echo", args: ["hi"] },
            "codex-dsh-orchestrator": {
              command: "node",
              args: ["old/index.mjs"],
              env: {
                DSH_DISABLED: "1",
                TRIHELM_DISABLE_DSH: "1",
                ZCODE_DISABLED: "1",
                CODEX_DAILY_MODEL: "gpt-daily-env",
                CODEX_HEAVY_MODEL: "gpt-heavy-env",
                CODEX_IMAGE_MODEL: "gpt-image-env",
                CODEX_DAILY_EFFORT: "low",
                CODEX_HEAVY_EFFORT: "xhigh",
                TRIHELM_IMAGE_GEN: "codex",
                TRIHELM_PRIMARY_POOL: "cc",
                CC_MODEL_FAMILY: "claude",
                TRIHELM_UI_MODEL: "ui-env-model",
                TRIHELM_PROFILE_FILE: "/tmp/trihelm-custom-profile.json",
              },
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const cleanEnv = { ...process.env };
    for (const key of [
      "DSH_DISABLED",
      "TRIHELM_DISABLE_DSH",
      "ZCODE_DISABLED",
      "TRIHELM_DISABLE_ZCODE",
      "CC_DISABLED",
      "TRIHELM_DISABLE_CC",
      "CODEX_DAILY_MODEL",
      "CODEX_HEAVY_MODEL",
      "CODEX_IMAGE_MODEL",
      "CODEX_DAILY_EFFORT",
      "CODEX_HEAVY_EFFORT",
      "TRIHELM_IMAGE_GEN",
      "TRIHELM_PRIMARY_POOL",
      "CC_MODEL_FAMILY",
      "TRIHELM_UI_MODEL",
      "TRIHELM_PROFILE_FILE",
      "CC_MAX_CONCURRENCY",
      "CLAUDE_BIN",
    ]) {
      delete cleanEnv[key];
    }

    const out1 = execFileSync(
      process.execPath,
      [
        INSTALL_SCRIPT,
        "--skip-npm",
        "--plugin-dir",
        pluginDir,
        "--mcp-config",
        mcpConfig,
        "--data-dir",
        dataDir,
        "--codex-bin",
        fakeCodex,
        "--claude-bin",
        fakeClaude,
        "--cc-concurrency",
        "4",
        "--disable",
        "dsh,zcode",
      ],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.match(out1, /Claude CLI\s+:\s+FOUND/);
    assert.match(out1, /Trihelm v1\.12\.0/);

    const merged = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    assert.deepEqual(merged.mcpServers["existing-server"], { command: "echo", args: ["hi"] });
    const env = merged.mcpServers["codex-dsh-orchestrator"].env;
    assert.equal(env.CLAUDE_BIN, fakeClaude);
    assert.ok(env.PATH.split(path.delimiter).includes(path.dirname(fakeClaude)));
    assert.equal(env.CC_MAX_CONCURRENCY, "4");
    assert.equal(env.DSH_DISABLED, "1");
    assert.equal(env.ZCODE_DISABLED, "1");
    assert.equal(env.CODEX_DAILY_MODEL, "gpt-daily-env");
    assert.equal(env.CODEX_HEAVY_MODEL, "gpt-heavy-env");
    assert.equal(env.CODEX_IMAGE_MODEL, "gpt-image-env");
    assert.equal(env.CODEX_DAILY_EFFORT, "low");
    assert.equal(env.CODEX_HEAVY_EFFORT, "xhigh");
    assert.equal(env.TRIHELM_IMAGE_GEN, "codex");
    assert.equal(env.TRIHELM_PRIMARY_POOL, "cc");
    assert.equal(env.CC_MODEL_FAMILY, "claude");
    assert.equal(env.TRIHELM_UI_MODEL, "ui-env-model");
    assert.equal(env.TRIHELM_PROFILE_FILE, "/tmp/trihelm-custom-profile.json");

    // --enable dsh clears both DSH_DISABLED and TRIHELM_DISABLE_DSH from the
    // existing entry AND from the parent env; ZCODE stays disabled and other
    // preserved profile env keys survive.
    execFileSync(
      process.execPath,
      [
        INSTALL_SCRIPT,
        "--skip-npm",
        "--plugin-dir",
        pluginDir,
        "--mcp-config",
        mcpConfig,
        "--data-dir",
        dataDir,
        "--codex-bin",
        fakeCodex,
        "--enable",
        "dsh",
      ],
      {
        encoding: "utf8",
        env: {
          ...cleanEnv,
          DSH_DISABLED: "1",
          TRIHELM_DISABLE_DSH: "1",
        },
      }
    );
    const enabled = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    const enabledEnv = enabled.mcpServers["codex-dsh-orchestrator"].env;
    assert.equal(enabledEnv.DSH_DISABLED, undefined);
    assert.equal(enabledEnv.TRIHELM_DISABLE_DSH, undefined);
    assert.equal(enabledEnv.ZCODE_DISABLED, "1");
    assert.equal(enabledEnv.CC_MAX_CONCURRENCY, "4");
    assert.equal(enabledEnv.CODEX_DAILY_MODEL, "gpt-daily-env");
    assert.equal(enabledEnv.TRIHELM_UI_MODEL, "ui-env-model");
    assert.equal(enabledEnv.TRIHELM_PROFILE_FILE, "/tmp/trihelm-custom-profile.json");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install.mjs validates --disable/--enable backends and --cc-concurrency", () => {
  const sandbox = makeTempDir("trihelm-v110-install-validate-");
  try {
    const baseArgs = [
      INSTALL_SCRIPT,
      "--dry-run",
      "--skip-npm",
      "--plugin-dir",
      path.join(sandbox, "plugin"),
      "--mcp-config",
      path.join(sandbox, "mcp.json"),
      "--data-dir",
      path.join(sandbox, "data"),
    ];

    for (const badArgs of [
      ["--disable", "bogus"],
      ["--disable", "codex"],
      ["--disable", "cc,bogus"],
      ["--enable", "bogus"],
      ["--enable", "dsh,bogus"],
      ["--enable", "codex"],
    ]) {
      const res = spawnSync(process.execPath, [...baseArgs, ...badArgs], { encoding: "utf8" });
      assert.notEqual(res.status, 0, `${badArgs.join(" ")} must fail`);
      assert.match(res.stderr, /Unknown backend/);
    }

    for (const conflictArgs of [
      ["--disable", "cc", "--enable", "cc"],
      ["--disable", "dsh,zcode", "--enable", "zcode"],
      ["--enable", "dsh", "--disable", "dsh"],
    ]) {
      const res = spawnSync(process.execPath, [...baseArgs, ...conflictArgs], {
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `${conflictArgs.join(" ")} must fail`);
      assert.match(res.stderr, /Conflicting flags/);
    }

    for (const value of ["garbage", "0", "7", "2.5"]) {
      const res = spawnSync(process.execPath, [...baseArgs, "--cc-concurrency", value], {
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `--cc-concurrency ${value} must fail`);
      assert.match(res.stderr, /--cc-concurrency must be an integer from 1 to 6/);
    }
    for (const value of ["1", "6"]) {
      const res = spawnSync(process.execPath, [...baseArgs, "--cc-concurrency", value], {
        encoding: "utf8",
      });
      assert.equal(res.status, 0, `valid --cc-concurrency ${value} must be accepted`);
      assert.match(res.stdout, new RegExp(`CC_MAX_CONCURRENCY": "${value}"`));
    }

    // Repeated --disable flags accumulate and reject repeated --enable overlap.
    const repeatOut = execFileSync(
      process.execPath,
      [...baseArgs, "--disable", "cc", "--disable", "dsh,zcode"],
      { encoding: "utf8" }
    );
    assert.match(repeatOut, /"CC_DISABLED": "1"/);
    assert.match(repeatOut, /"DSH_DISABLED": "1"/);
    assert.match(repeatOut, /"ZCODE_DISABLED": "1"/);

    const repeatConflict = spawnSync(
      process.execPath,
      [...baseArgs, "--disable", "cc", "--enable", "dsh", "--enable", "cc"],
      { encoding: "utf8" }
    );
    assert.notEqual(repeatConflict.status, 0);
    assert.match(repeatConflict.stderr, /Conflicting flags/);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install.mjs reports profile.json state and never overwrites an existing profile", () => {
  const sandbox = makeTempDir("trihelm-v110-install-profile-");
  try {
    const pluginDir = path.join(sandbox, "plugins", "codex-dsh-orchestrator");
    const mcpConfig = path.join(sandbox, "mcp_config.json");
    const dataDir = path.join(sandbox, "plugin_data");
    const profilePath = path.join(dataDir, "profile.json");
    const baseArgs = [
      INSTALL_SCRIPT,
      "--skip-npm",
      "--plugin-dir",
      pluginDir,
      "--mcp-config",
      mcpConfig,
      "--data-dir",
      dataDir,
    ];

    const freshOut = execFileSync(process.execPath, baseArgs, { encoding: "utf8" });
    assert.match(
      freshOut,
      /Profile file:\s+not created yet \(auto-detected on first run\)/
    );
    assert.equal(fs.existsSync(profilePath), false, "installer must not create profile.json");

    fs.mkdirSync(dataDir, { recursive: true });
    const originalProfile = JSON.stringify(
      {
        codex: { dailyModel: "user-owned-daily-model" },
        controller: { notes: ["keep me"] },
        customField: { preserved: true },
      },
      null,
      2
    );
    fs.writeFileSync(profilePath, originalProfile, "utf8");

    const preservedOut = execFileSync(process.execPath, [...baseArgs, "--dry-run"], {
      encoding: "utf8",
    });
    assert.match(preservedOut, /Profile file:\s+FOUND \(preserved\)/);

    const reinstallOut = execFileSync(process.execPath, baseArgs, { encoding: "utf8" });
    assert.match(reinstallOut, /Profile file:\s+FOUND \(preserved\)/);
    assert.equal(
      fs.readFileSync(profilePath, "utf8"),
      originalProfile,
      "existing profile.json must be preserved byte-for-byte"
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install.mjs preserves explicit binary overrides across upgrades without repeating flags", () => {
  const sandbox = makeTempDir("trihelm-v110-install-preserve-bins-");
  try {
    const pluginDir = path.join(sandbox, "plugins", "codex-dsh-orchestrator");
    const mcpConfig = path.join(sandbox, "mcp_config.json");
    const dataDir = path.join(sandbox, "plugin_data");
    const fakeCodex = path.join(sandbox, "custom", "codex");
    const fakeDsh = path.join(sandbox, "custom", "dsh");
    const fakeZcode = path.join(sandbox, "custom", "zcode.cjs");
    const fakeClaude = path.join(sandbox, "custom", "claude");
    for (const file of [fakeCodex, fakeDsh, fakeZcode, fakeClaude]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
    }
    const cleanEnv = { ...process.env };
    for (const key of ["CLAUDE_BIN", "CODEX_BIN", "DSH_BIN", "ZCODE_BIN", "TRIHELM_PROFILE_FILE"]) {
      delete cleanEnv[key];
    }
    const baseArgs = [
      INSTALL_SCRIPT,
      "--skip-npm",
      "--plugin-dir",
      pluginDir,
      "--mcp-config",
      mcpConfig,
      "--data-dir",
      dataDir,
    ];

    execFileSync(
      process.execPath,
      [
        ...baseArgs,
        "--codex-bin",
        fakeCodex,
        "--dsh-bin",
        fakeDsh,
        "--zcode-bin",
        fakeZcode,
        "--claude-bin",
        fakeClaude,
      ],
      { encoding: "utf8", env: cleanEnv }
    );
    let env = JSON.parse(fs.readFileSync(mcpConfig, "utf8")).mcpServers[
      "codex-dsh-orchestrator"
    ].env;
    assert.equal(env.CODEX_BIN, fakeCodex);
    assert.equal(env.DSH_BIN, fakeDsh);
    assert.equal(env.ZCODE_BIN, fakeZcode);
    assert.equal(env.CLAUDE_BIN, fakeClaude);

    // Upgrade without repeating binary flags (e.g. only toggling --disable dsh)
    // must keep the previously saved explicit paths.
    execFileSync(process.execPath, [...baseArgs, "--disable", "dsh"], {
      encoding: "utf8",
      env: cleanEnv,
    });
    env = JSON.parse(fs.readFileSync(mcpConfig, "utf8")).mcpServers["codex-dsh-orchestrator"].env;
    assert.equal(env.CODEX_BIN, fakeCodex);
    assert.equal(env.DSH_BIN, fakeDsh);
    assert.equal(env.ZCODE_BIN, fakeZcode);
    assert.equal(env.CLAUDE_BIN, fakeClaude);
    assert.equal(env.DSH_DISABLED, "1");
    assert.ok(env.PATH.split(path.delimiter).includes(path.dirname(fakeClaude)));
    assert.ok(env.PATH.split(path.delimiter).includes(path.dirname(fakeCodex)));

    // If a saved path disappears from disk, fall back to fresh auto-detection.
    fs.rmSync(fakeClaude);
    execFileSync(process.execPath, [...baseArgs, "--disable", "dsh"], {
      encoding: "utf8",
      env: cleanEnv,
    });
    env = JSON.parse(fs.readFileSync(mcpConfig, "utf8")).mcpServers["codex-dsh-orchestrator"].env;
    assert.notEqual(env.CLAUDE_BIN, fakeClaude);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("install.mjs --dry-run displays the effective TRIHELM_PROFILE_FILE path from env and preserved config", () => {
  const sandbox = makeTempDir("trihelm-v110-install-profile-path-");
  try {
    const pluginDir = path.join(sandbox, "plugin");
    const mcpConfig = path.join(sandbox, "mcp.json");
    const dataDir = path.join(sandbox, "data");
    const envProfile = path.join(sandbox, "env-profile.json");
    const savedProfile = path.join(sandbox, "saved-profile.json");
    fs.writeFileSync(envProfile, JSON.stringify({ controller: { notes: ["env"] } }), "utf8");
    fs.writeFileSync(savedProfile, JSON.stringify({ controller: { notes: ["saved"] } }), "utf8");
    const cleanEnv = { ...process.env };
    for (const key of ["TRIHELM_PROFILE_FILE", "CLAUDE_BIN", "CODEX_BIN", "DSH_BIN", "ZCODE_BIN"]) {
      delete cleanEnv[key];
    }
    const baseArgs = [
      INSTALL_SCRIPT,
      "--dry-run",
      "--skip-npm",
      "--plugin-dir",
      pluginDir,
      "--mcp-config",
      mcpConfig,
      "--data-dir",
      dataDir,
    ];

    const envOut = execFileSync(process.execPath, baseArgs, {
      encoding: "utf8",
      env: { ...cleanEnv, TRIHELM_PROFILE_FILE: envProfile },
    });
    assert.ok(envOut.includes(`Profile file: FOUND (preserved) (${envProfile})`));
    assert.ok(!envOut.includes(path.join(dataDir, "profile.json")));

    fs.writeFileSync(
      mcpConfig,
      JSON.stringify(
        {
          mcpServers: {
            "codex-dsh-orchestrator": {
              command: "node",
              args: ["old/index.mjs"],
              env: { TRIHELM_PROFILE_FILE: savedProfile },
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );
    const savedOut = execFileSync(process.execPath, baseArgs, {
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.ok(savedOut.includes(`Profile file: FOUND (preserved) (${savedProfile})`));
    assert.ok(!savedOut.includes(path.join(dataDir, "profile.json")));
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
