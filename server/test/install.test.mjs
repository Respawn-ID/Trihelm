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
