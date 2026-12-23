import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveDshModelOption } from "../lib/dsh-pool.mjs";
import { buildRuntimePath, resolveCodexBin, resolveDshBin } from "../lib/paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "install.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("paths.mjs resolves binaries via env override, PATH lookup, home fallback, and safe defaults", () => {
  const tmp = makeTempDir("trihelm-paths-");
  try {
    const binDir = path.join(tmp, "bin");
    const fakeHome = path.join(tmp, "home");
    const homeLocalBin = path.join(fakeHome, ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeLocalBin, { recursive: true });

    const fakeCodexInPath = path.join(binDir, "codex");
    const fakeCodexInHome = path.join(homeLocalBin, "codex");
    const fakeDshInPath = path.join(binDir, "dsh");
    fs.writeFileSync(fakeCodexInPath, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeCodexInHome, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeDshInPath, "#!/bin/sh\n", { mode: 0o755 });

    // 1. Explicit env wins
    assert.equal(
      resolveCodexBin({ env: { CODEX_BIN: "/custom/codex", PATH: binDir }, platform: "darwin", homeDir: fakeHome }),
      "/custom/codex"
    );
    assert.equal(
      resolveDshBin({ env: { DSH_BIN: "/custom/dsh", PATH: binDir }, platform: "darwin", homeDir: fakeHome }),
      "/custom/dsh"
    );

    // 2. PATH lookup works before home fallback
    assert.equal(
      resolveCodexBin({ env: { PATH: binDir }, platform: "darwin", homeDir: fakeHome }),
      fakeCodexInPath
    );
    assert.equal(
      resolveDshBin({ env: { PATH: binDir }, platform: "linux", homeDir: fakeHome }),
      fakeDshInPath
    );

    // 3. Home ~/.local/bin fallback works when PATH is empty
    assert.equal(
      resolveCodexBin({ env: { PATH: "" }, platform: "linux", homeDir: fakeHome }),
      fakeCodexInHome
    );

    // 4. Bare binary name returned when nothing exists on disk
    const emptyHome = path.join(tmp, "empty-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    assert.equal(
      resolveCodexBin({ env: { PATH: "" }, platform: "win32", homeDir: emptyHome }),
      "codex"
    );
    assert.equal(
      resolveDshBin({ env: { PATH: "" }, platform: "win32", homeDir: emptyHome }),
      "dsh"
    );

    // 5. buildRuntimePath deduplicates entries
    const built = buildRuntimePath({
      env: { PATH: "/usr/bin:/bin" },
      platform: "darwin",
      homeDir: fakeHome,
      extraDirs: ["/custom/bin", "/usr/bin"],
    });
    const parts = built.split(":");
    assert.equal(parts[0], "/custom/bin");
    assert.equal(parts.filter((p) => p === "/usr/bin").length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("install.mjs installs, preserves existing MCP servers, and cleanly uninstalls in an isolated sandbox", () => {
  const sandbox = makeTempDir("trihelm-install-");
  try {
    const pluginDir = path.join(sandbox, "plugins", "codex-dsh-orchestrator");
    const mcpConfig = path.join(sandbox, "mcp_config.json");
    const fakeCodex = path.join(sandbox, "fake-codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\n", { mode: 0o755 });

    // Pre-existing MCP config with another server
    fs.writeFileSync(
      mcpConfig,
      JSON.stringify({ mcpServers: { "existing-server": { command: "echo", args: ["hi"] } } }, null, 2),
      "utf8"
    );

    // Dry-run must not modify files
    const dryOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "--dry-run", "--skip-npm", "--plugin-dir", pluginDir, "--mcp-config", mcpConfig],
      { encoding: "utf8" }
    );
    assert.match(dryOut, /\[dry-run\]/);
    assert.equal(fs.existsSync(pluginDir), false);

    // Real sandbox install (--skip-npm)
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
      ],
      { encoding: "utf8" }
    );

    // Verify plugin files & branding copied
    for (const rel of [
      "plugin.json",
      "assets/logo.png",
      "rules/AGENTS.md",
      "skills/orchestrate-review/SKILL.md",
      "server/index.mjs",
      "server/wait-job.mjs",
      "server/lib/paths.mjs",
    ]) {
      assert.ok(fs.existsSync(path.join(pluginDir, rel)), `Missing installed file: ${rel}`);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    assert.equal(manifest.displayName, "Trihelm");
    assert.equal(manifest.logo, "assets/logo.png");
    assert.equal(fs.existsSync(path.join(pluginDir, "server", "test")), false);

    // Verify mcp_config.json merged without clobbering existing-server
    const merged = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    assert.deepEqual(merged.mcpServers["existing-server"], { command: "echo", args: ["hi"] });
    const entry = merged.mcpServers["codex-dsh-orchestrator"];
    assert.ok(entry);
    assert.equal(entry.args[0], path.join(pluginDir, "server", "index.mjs"));
    assert.equal(entry.env.CODEX_BIN, fakeCodex);
    assert.equal(entry.env.DSH_MAX_CONCURRENCY, "4");

    // Uninstall cleanly removes only Trihelm
    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "--uninstall", "--plugin-dir", pluginDir, "--mcp-config", mcpConfig],
      { encoding: "utf8" }
    );
    assert.equal(fs.existsSync(pluginDir), false);
    const afterUninstall = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    assert.deepEqual(afterUninstall.mcpServers["existing-server"], { command: "echo", args: ["hi"] });
    assert.equal(afterUninstall.mcpServers["codex-dsh-orchestrator"], undefined);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("dsh-pool.mjs resolveDshModelOption adapts across official model names and auto/* routing groups", () => {
  const officialOnlyOpt = {
    id: "model",
    currentValue: '["deepseek-account","deepseek-flash"]',
    options: [
      {
        group: "deepseek-account",
        name: "DeepSeek Account",
        options: [
          { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
          { value: '["deepseek-account","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
        ],
      },
    ],
  };

  // 1. Omitting model/provider inherits current user default with zero switch calls
  const inherited = resolveDshModelOption(officialOnlyOpt, {});
  assert.equal(inherited.value, '["deepseek-account","deepseek-flash"]');
  assert.equal(inherited.needsSwitch, false);

  // 2. Passing magpie + auto/deepseek-v4.1-flash on an official-only DSH auto-maps to DeepSeek-V4.1-Flash
  const mappedFlash = resolveDshModelOption(officialOnlyOpt, {
    provider: "magpie",
    model: "auto/deepseek-v4.1-flash",
  });
  assert.equal(mappedFlash.value, '["deepseek-account","deepseek-flash"]');
  assert.equal(mappedFlash.matched, true);
  assert.equal(mappedFlash.needsSwitch, false);
  assert.match(mappedFlash.note, /auto-mapped/);

  // 3. Passing bare deepseek-v4-pro switches cleanly to official pro option
  const mappedPro = resolveDshModelOption(officialOnlyOpt, { model: "deepseek-v4-pro" });
  assert.equal(mappedPro.value, '["deepseek-account","deepseek-v4-pro"]');
  assert.equal(mappedPro.needsSwitch, true);

  // 4. Passing deepseek-flash on a magpie-routed DSH maps to auto/deepseek-v4.1-flash
  const routedOpt = {
    id: "model",
    currentValue: '["magpie","auto/deepseek-v4.1-flash"]',
    options: [
      {
        group: "magpie",
        name: "Magpie",
        options: [
          { value: '["magpie","auto/deepseek-v4.1-flash"]', name: "DeepSeek V4.1 Flash · routing group" },
        ],
      },
    ],
  };
  const reverseMapped = resolveDshModelOption(routedOpt, { model: "deepseek-flash" });
  assert.equal(reverseMapped.value, '["magpie","auto/deepseek-v4.1-flash"]');
  assert.equal(reverseMapped.matched, true);

  // 5. Completely unknown model degrades gracefully to currentValue instead of throwing
  const unknown = resolveDshModelOption(officialOnlyOpt, { model: "nonexistent-model-xyz" });
  assert.equal(unknown.matched, false);
  assert.equal(unknown.needsSwitch, false);
  assert.equal(unknown.value, '["deepseek-account","deepseek-flash"]');
});

test("dsh-pool.mjs resolveDshModelOption prefers explicit 1214 snapshots and degrades gracefully when absent", () => {
  // Machine WITH explicit 1214 / 1214-max options: exact snapshot picks win.
  const snapshotOpt = {
    id: "model",
    currentValue: '["deepseek-account","deepseek-v4.1-flash-1214"]',
    options: [
      {
        group: "deepseek-account",
        name: "DeepSeek Account",
        options: [
          { value: '["deepseek-account","deepseek-v4.1-flash-1214"]', name: "DeepSeek-V4.1-Flash-1214" },
          { value: '["deepseek-account","deepseek-v4.1-flash-1214-max"]', name: "DeepSeek-V4.1-Flash-1214-Max" },
          { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
          { value: '["deepseek-account","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
        ],
      },
    ],
  };

  // (a) Exact match for explicit 1214 and 1214-max options when present.
  const exact1214 = resolveDshModelOption(snapshotOpt, { model: "deepseek-v4.1-flash-1214" });
  assert.equal(exact1214.value, '["deepseek-account","deepseek-v4.1-flash-1214"]');
  assert.equal(exact1214.matched, true);

  const exact1214Max = resolveDshModelOption(snapshotOpt, { model: "deepseek-v4.1-flash-1214-max" });
  assert.equal(exact1214Max.value, '["deepseek-account","deepseek-v4.1-flash-1214-max"]');
  assert.equal(exact1214Max.matched, true);

  // Machine WITHOUT explicit 1214 options (official flash only): snapshot
  // requests degrade to the official DeepSeek-V4.1-Flash option.
  const officialOnlyOpt = {
    id: "model",
    currentValue: '["deepseek-account","deepseek-flash"]',
    options: [
      {
        group: "deepseek-account",
        name: "DeepSeek Account",
        options: [
          { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
        ],
      },
    ],
  };

  // (b) Graceful degradation to official "deepseek-flash" when 1214 is absent.
  const degradedOfficial = resolveDshModelOption(officialOnlyOpt, { model: "deepseek-v4.1-flash-1214" });
  assert.equal(degradedOfficial.value, '["deepseek-account","deepseek-flash"]');
  assert.equal(degradedOfficial.matched, true);

  const degradedOfficialMax = resolveDshModelOption(officialOnlyOpt, { model: "deepseek-v4.1-flash-1214-max" });
  assert.equal(degradedOfficialMax.value, '["deepseek-account","deepseek-flash"]');
  assert.equal(degradedOfficialMax.matched, true);

  // (b) Graceful degradation to routed "auto/deepseek-v4.1-flash" when 1214 is absent.
  const routedFlashOpt = {
    id: "model",
    currentValue: '["magpie","auto/deepseek-v4.1-flash"]',
    options: [
      {
        group: "magpie",
        name: "Magpie",
        options: [
          { value: '["magpie","auto/deepseek-v4.1-flash"]', name: "DeepSeek V4.1 Flash · routing group" },
        ],
      },
    ],
  };
  const degradedRouted = resolveDshModelOption(routedFlashOpt, { model: "deepseek-v4.1-flash-1214" });
  assert.equal(degradedRouted.value, '["magpie","auto/deepseek-v4.1-flash"]');
  assert.equal(degradedRouted.matched, true);

  // (c) "deepseek-v4-pro" must never fold into "deepseek-flash": on a
  // flash-only machine it stays unmatched instead of being auto-mapped.
  const proOnFlashOnly = resolveDshModelOption(officialOnlyOpt, { model: "deepseek-v4-pro" });
  assert.equal(proOnFlashOnly.matched, false);
  assert.equal(proOnFlashOnly.needsSwitch, false);
  assert.equal(proOnFlashOnly.value, '["deepseek-account","deepseek-flash"]');
});

test("shipped runtime sources contain no private provider or personal environment names", () => {
  // Private/work-only routing groups must never leak into the portable
  // distribution. `magpie` is the historical internal provider alias.
  const FORBIDDEN_PRIVATE_NAMES = [
    /magpie/i,
    /\/Users\/[A-Za-z0-9._-]+/,
    /[A-Za-z]:\\Users\\[^\\\s"']+/i,
  ];
  const roots = [
    path.join(REPO_ROOT, "install.mjs"),
    path.join(REPO_ROOT, "plugin.json"),
    path.join(REPO_ROOT, "server", "index.mjs"),
    path.join(REPO_ROOT, "server", "package.json"),
    path.join(REPO_ROOT, "server", "wait-job.mjs"),
    path.join(REPO_ROOT, "server", "lib"),
  ];

  const files = [];
  const walk = (target) => {
    const stat = fs.statSync(target);
    if (stat.isFile()) {
      if (target.endsWith(".mjs") || target.endsWith(".json")) files.push(target);
      return;
    }
    for (const entry of fs.readdirSync(target)) {
      walk(path.join(target, entry));
    }
  };
  for (const root of roots) walk(root);
  assert.ok(
    files.some((file) => file.endsWith(`${path.sep}cc-pool.mjs`)),
    "cc-pool.mjs must be included in the runtime portability scan"
  );
  for (const libName of ["acp-pool.mjs", "external-telemetry.mjs"]) {
    assert.ok(
      files.some((file) => file.endsWith(`${path.sep}${libName}`)),
      `${libName} must be included in the runtime portability scan`
    );
  }

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    for (const pattern of FORBIDDEN_PRIVATE_NAMES) {
      assert.doesNotMatch(content, pattern, `private name ${pattern} leaked into ${file}`);
    }
  }
});

test("shipped runtime manifests and entrypoints report version 1.12.0", () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "server", "package.json"), "utf8")
  );
  assert.equal(plugin.version, "1.12.0");
  assert.equal(pkg.version, "1.12.0");

  const indexSource = fs.readFileSync(path.join(REPO_ROOT, "server", "index.mjs"), "utf8");
  assert.match(indexSource, /const SERVER_VERSION = "1\.12\.0";/);
  const installSource = fs.readFileSync(INSTALL_SCRIPT, "utf8");
  assert.match(installSource, /Trihelm v1\.12\.0/);
});

test("shipped rules and skill are universal and profile-driven without personal model lock-ins", () => {
  const files = [
    path.join(REPO_ROOT, "rules", "AGENTS.md"),
    path.join(REPO_ROOT, "skills", "orchestrate-review", "SKILL.md"),
  ];
  // Personal/author-specific model lock-ins and default-disable assumptions
  // must never be hardcoded into the rules loaded for every user.
  const FORBIDDEN_MODEL_LOCKINS = [
    /DeepSeek 1214/i,
    /Gemini 4 Neon/i,
    /Opus 5\.5/i,
    /gpt-6\.2-sol/i,
    /gpt-6\.3-astra/i,
    /DSH_DISABLED=1/,
    /ZCODE_DISABLED=1/,
  ];

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    for (const pattern of FORBIDDEN_MODEL_LOCKINS) {
      assert.doesNotMatch(content, pattern, `hardcoded personal assumption ${pattern} leaked into ${file}`);
    }
    assert.match(content, /orchestrator_status/, `${file} must instruct live discovery via orchestrator_status`);
    assert.match(content, /profile\.json/, `${file} must reference profile.json`);
    assert.match(content, /profile\.effective/, `${file} must reference profile.effective`);
    assert.match(content, /"daily"/, `${file} must document the Codex "daily" role alias`);
    assert.match(content, /"heavy"/, `${file} must document the Codex "heavy" role alias`);
    assert.match(content, /"image"/, `${file} must document the Codex "image" role alias`);
  }
});

test("all shipped docs and manifests contain no private paths or private provider names", () => {
  const shipped = [
    "plugin.json",
    "server/package.json",
    "rules/AGENTS.md",
    "skills/orchestrate-review/SKILL.md",
    "AGENTS.md",
    "README.md",
    "README.zh-CN.md",
  ];
  const FORBIDDEN = [
    /magpie/i,
    /\/Users\/[A-Za-z0-9._-]+/,
    /[A-Za-z]:\\Users\\[^\\\s"']+/i,
  ];
  for (const rel of shipped) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    for (const pattern of FORBIDDEN) {
      assert.doesNotMatch(content, pattern, `private name ${pattern} leaked into ${rel}`);
    }
  }
});

test("install.mjs detects Claude via CLAUDE_BIN and writes it into the MCP env", () => {
  const sandbox = makeTempDir("trihelm-claude-install-");
  try {
    const pluginDir = path.join(sandbox, "plugins", "codex-dsh-orchestrator");
    const mcpConfig = path.join(sandbox, "mcp_config.json");
    const fakeClaude = path.join(sandbox, "bin", "claude");
    fs.mkdirSync(path.dirname(fakeClaude), { recursive: true });
    fs.writeFileSync(fakeClaude, "#!/bin/sh\n", { mode: 0o755 });

    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "--skip-npm", "--plugin-dir", pluginDir, "--mcp-config", mcpConfig],
      {
        encoding: "utf8",
        env: { ...process.env, CLAUDE_BIN: fakeClaude },
      }
    );

    const merged = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    const entry = merged.mcpServers["codex-dsh-orchestrator"];
    assert.equal(entry.env.CLAUDE_BIN, fakeClaude);
    assert.ok(
      entry.env.PATH.split(path.delimiter).includes(path.dirname(fakeClaude)),
      "CLAUDE_BIN directory must be present on the runtime PATH"
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
