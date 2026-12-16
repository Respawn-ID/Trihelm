import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildRuntimePath,
  resolveClaudeBin,
  resolveZcodeBin,
  resolveZcodeBuiltinConfig,
  resolveZcodeSpawnSpec,
} from "../lib/paths.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("paths.mjs resolves ZCode via env override, PATH, macOS bundle, home/local fallbacks, and safe default", () => {
  const tmp = makeTempDir("trihelm-zcode-paths-");
  try {
    const binDir = path.join(tmp, "bin");
    const fakeHome = path.join(tmp, "home");
    const appBin = path.join(
      fakeHome,
      "Applications",
      "ZCode.app",
      "Contents",
      "Resources",
      "glm",
      "zcode.cjs"
    );
    const homeLocalBin = path.join(fakeHome, ".local", "bin", "zcode");
    const pathZcode = path.join(binDir, "zcode");
    for (const file of [appBin, homeLocalBin, pathZcode]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
    }

    // 1. Explicit env wins over everything
    assert.equal(
      resolveZcodeBin({
        env: { ZCODE_BIN: "/custom/zcode", PATH: binDir },
        platform: "darwin",
        homeDir: fakeHome,
      }),
      "/custom/zcode"
    );

    // 2. PATH lookup wins before bundle fallbacks
    assert.equal(
      resolveZcodeBin({ env: { PATH: binDir }, platform: "darwin", homeDir: fakeHome }),
      pathZcode
    );

    // 3. macOS app bundle fallback (system bundle wins over the fake home bundle
    // when ZCode is actually installed on the host running the tests)
    const systemAppBundle = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
    const systemBundleExists = fs.existsSync(systemAppBundle);
    assert.equal(
      resolveZcodeBin({ env: { PATH: "" }, platform: "darwin", homeDir: fakeHome }),
      systemBundleExists ? systemAppBundle : appBin
    );

    // 4. ~/.local/bin fallback (Linux path list does not probe system app bundles)
    fs.rmSync(appBin);
    assert.equal(
      resolveZcodeBin({ env: { PATH: "" }, platform: "linux", homeDir: fakeHome }),
      homeLocalBin
    );

    // 5. Windows LOCALAPPDATA fallback
    const localAppData = path.join(tmp, "AppData", "Local");
    const winZcode = path.join(
      localAppData,
      "Programs",
      "ZCode",
      "resources",
      "glm",
      "zcode.cjs"
    );
    fs.mkdirSync(path.dirname(winZcode), { recursive: true });
    fs.writeFileSync(winZcode, "#!/bin/sh\n", { mode: 0o755 });
    assert.equal(
      resolveZcodeBin({
        env: { PATH: "", LOCALAPPDATA: localAppData },
        platform: "win32",
        homeDir: path.join(tmp, "win-home"),
      }),
      winZcode
    );

    // 6. Safe bare default when nothing exists
    const emptyHome = path.join(tmp, "empty-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    assert.equal(
      resolveZcodeBin({ env: { PATH: "" }, platform: "linux", homeDir: emptyHome }),
      "zcode"
    );
    assert.equal(
      resolveZcodeBin({ env: { PATH: "" }, platform: "win32", homeDir: emptyHome }),
      "zcode"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("paths.mjs resolves ZCode builtin provider config from env or sibling provider config", () => {
  const tmp = makeTempDir("trihelm-zcode-cfg-");
  try {
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const binFile = path.join(binDir, "zcode.cjs");
    fs.writeFileSync(binFile, "// mock\n", "utf8");

    // Explicit env override wins even if the file does not exist on disk yet
    assert.equal(
      resolveZcodeBuiltinConfig(binFile, {
        env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/explicit/zcode-builtin.json" },
      }),
      "/explicit/zcode-builtin.json"
    );

    // No config + no env -> null
    assert.equal(resolveZcodeBuiltinConfig(binFile, { env: {} }), null);

    // ../config/provider/zcode-builtin.json (app bundle layout)
    const appStyleConfig = path.join(tmp, "config", "provider", "zcode-builtin.json");
    fs.mkdirSync(path.dirname(appStyleConfig), { recursive: true });
    fs.writeFileSync(appStyleConfig, "{}\n", "utf8");
    assert.equal(
      resolveZcodeBuiltinConfig(binFile, { env: {} }),
      appStyleConfig
    );

    // ./provider/zcode-builtin.json sibling layout
    const siblingConfig = path.join(binDir, "provider", "zcode-builtin.json");
    fs.mkdirSync(path.dirname(siblingConfig), { recursive: true });
    fs.writeFileSync(siblingConfig, "{}\n", "utf8");
    fs.rmSync(appStyleConfig);
    assert.equal(resolveZcodeBuiltinConfig(binFile, { env: {} }), siblingConfig);

    assert.equal(resolveZcodeBuiltinConfig(null, { env: {} }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("paths.mjs builds ZCode app-server spawn specs for JS bundles and native binaries", () => {
  assert.deepEqual(resolveZcodeSpawnSpec("/opt/zcode/zcode.cjs", { nodeBin: "/custom/node" }), {
    command: "/custom/node",
    args: ["/opt/zcode/zcode.cjs", "app-server", "--stdio"],
  });
  assert.deepEqual(resolveZcodeSpawnSpec("/opt/zcode/zcode.js"), {
    command: process.execPath,
    args: ["/opt/zcode/zcode.js", "app-server", "--stdio"],
  });
  assert.deepEqual(resolveZcodeSpawnSpec("/opt/zcode/zcode.mjs", { nodeBin: "/node" }), {
    command: "/node",
    args: ["/opt/zcode/zcode.mjs", "app-server", "--stdio"],
  });
  assert.deepEqual(resolveZcodeSpawnSpec("/usr/local/bin/zcode"), {
    command: "/usr/local/bin/zcode",
    args: ["app-server", "--stdio"],
  });
  assert.equal(
    resolveZcodeSpawnSpec("C:\\Tools\\zcode.cmd", {
      platform: "win32",
      nodeBin: "/node",
    }).command,
    process.env.ComSpec || "cmd.exe"
  );
  const quotedBat = resolveZcodeSpawnSpec("C:\\Tools\\zcode.bat", {
    platform: "win32",
    nodeBin: "/node",
  });
  assert.deepEqual(quotedBat.args, [
    "/d",
    "/s",
    "/c",
    '"C:\\Tools\\zcode.bat" app-server --stdio',
  ]);
  assert.equal(quotedBat.windowsVerbatimArguments, true);

  const spacedCmd = resolveZcodeSpawnSpec("C:\\Program Files\\Z Code\\zcode.cmd", {
    platform: "win32",
  });
  assert.equal(spacedCmd.command, process.env.ComSpec || "cmd.exe");
  assert.deepEqual(spacedCmd.args, [
    "/d",
    "/s",
    "/c",
    '"C:\\Program Files\\Z Code\\zcode.cmd" app-server --stdio',
  ]);
  assert.equal(spacedCmd.windowsVerbatimArguments, true);
  assert.deepEqual(resolveZcodeSpawnSpec(null, { nodeBin: "/node" }), {
    command: "zcode",
    args: ["app-server", "--stdio"],
  });
});

test("paths.mjs prefers Windows .cjs/.js/.exe over .cmd during ZCode discovery", () => {
  const tmp = makeTempDir("trihelm-zcode-win-priority-");
  try {
    const winBin = path.join(tmp, "win-bin");
    fs.mkdirSync(winBin, { recursive: true });
    const files = ["zcode.cmd", "zcode.cjs", "zcode.js", "zcode.exe"];
    for (const file of files) fs.writeFileSync(path.join(winBin, file), "mock", "utf8");
    const env = { PATH: winBin };
    assert.equal(
      resolveZcodeBin({ env, platform: "win32", homeDir: path.join(tmp, "home") }),
      path.join(winBin, "zcode.cjs")
    );

    fs.rmSync(path.join(winBin, "zcode.cjs"));
    assert.equal(
      resolveZcodeBin({ env, platform: "win32", homeDir: path.join(tmp, "home") }),
      path.join(winBin, "zcode.js")
    );

    fs.rmSync(path.join(winBin, "zcode.js"));
    assert.equal(
      resolveZcodeBin({ env, platform: "win32", homeDir: path.join(tmp, "home") }),
      path.join(winBin, "zcode.exe")
    );

    fs.rmSync(path.join(winBin, "zcode.exe"));
    assert.equal(
      resolveZcodeBin({ env, platform: "win32", homeDir: path.join(tmp, "home") }),
      path.join(winBin, "zcode.cmd")
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("paths.mjs resolves Claude bin via env override, PATH lookup, platform fallbacks, and safe default", () => {
  const tmp = makeTempDir("trihelm-claude-paths-");
  try {
    const binDir = path.join(tmp, "bin");
    const fakeHome = path.join(tmp, "home");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    const pathClaude = path.join(binDir, "claude");
    fs.writeFileSync(pathClaude, "#!/bin/sh\n", { mode: 0o755 });

    // 1. Explicit CLAUDE_BIN wins over everything, even if it does not exist.
    assert.equal(
      resolveClaudeBin({
        env: { CLAUDE_BIN: "  /custom/claude  ", PATH: binDir },
        platform: "darwin",
        homeDir: fakeHome,
      }),
      "/custom/claude"
    );
    assert.equal(
      resolveClaudeBin({
        env: { CLAUDE_BIN: "/custom/win-claude.exe", PATH: "" },
        platform: "win32",
        homeDir: fakeHome,
      }),
      "/custom/win-claude.exe"
    );

    // 2. PATH lookup wins before any fallback candidates.
    assert.equal(
      resolveClaudeBin({ env: { PATH: binDir }, platform: "darwin", homeDir: fakeHome }),
      pathClaude
    );
    assert.equal(
      resolveClaudeBin({ env: { PATH: binDir }, platform: "linux", homeDir: fakeHome }),
      pathClaude
    );

    // 3. Platform fallback candidates (custom existsSync keeps this deterministic
    // regardless of what is installed on the host machine).
    const onlyExists = (...allowed) => (p) => allowed.includes(p);

    const homeLocal = path.join(fakeHome, ".local", "bin", "claude");
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "" },
        platform: "darwin",
        homeDir: fakeHome,
        existsSync: onlyExists(homeLocal, "/opt/homebrew/bin/claude"),
      }),
      homeLocal
    );

    const brewClaude = "/opt/homebrew/bin/claude";
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "" },
        platform: "darwin",
        homeDir: fakeHome,
        existsSync: onlyExists(brewClaude, "/usr/local/bin/claude"),
      }),
      brewClaude
    );

    const usrLocalClaude = "/usr/local/bin/claude";
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "" },
        platform: "linux",
        homeDir: fakeHome,
        existsSync: onlyExists(usrLocalClaude),
      }),
      usrLocalClaude
    );

    const claudeLocal = path.join(fakeHome, ".claude", "local", "claude");
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "" },
        platform: "darwin",
        homeDir: fakeHome,
        existsSync: onlyExists(claudeLocal),
      }),
      claudeLocal
    );

    // Windows fallbacks use LOCALAPPDATA (or home-derived defaults) and only
    // native executables; .cmd shims are not spawnable with shell:false.
    const localAppData = path.join(tmp, "AppData", "Local");
    const winPrograms = path.join(localAppData, "Programs", "claude", "claude.exe");
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "", LOCALAPPDATA: localAppData },
        platform: "win32",
        homeDir: fakeHome,
        existsSync: onlyExists(winPrograms),
      }),
      winPrograms
    );
    const appData = path.join(tmp, "AppData", "Roaming");
    const winNpm = path.join(appData, "npm", "claude.cmd");
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "", LOCALAPPDATA: localAppData, APPDATA: appData },
        platform: "win32",
        homeDir: fakeHome,
        existsSync: onlyExists(winNpm),
      }),
      "claude"
    );

    // Windows PATH discovery honors env.Path and skips .cmd shims.
    const winBin = path.join(tmp, "win-bin");
    fs.mkdirSync(winBin, { recursive: true });
    const winClaudeExe = path.join(winBin, "claude.exe");
    fs.writeFileSync(winClaudeExe, "mock", "utf8");
    fs.writeFileSync(path.join(winBin, "claude.cmd"), "mock", "utf8");
    assert.equal(
      resolveClaudeBin({
        env: { Path: winBin },
        platform: "win32",
        homeDir: fakeHome,
        existsSync: () => false,
      }),
      winClaudeExe
    );
    const cmdOnlyDir = path.join(tmp, "win-cmd-only");
    fs.mkdirSync(cmdOnlyDir, { recursive: true });
    fs.writeFileSync(path.join(cmdOnlyDir, "claude.cmd"), "mock", "utf8");
    assert.equal(
      resolveClaudeBin({
        env: { PATH: cmdOnlyDir },
        platform: "win32",
        homeDir: fakeHome,
        existsSync: () => false,
      }),
      "claude"
    );

    // 4. Safe bare default when nothing exists.
    const emptyHome = path.join(tmp, "empty-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "" },
        platform: "darwin",
        homeDir: emptyHome,
        existsSync: () => false,
      }),
      "claude"
    );
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "" },
        platform: "win32",
        homeDir: emptyHome,
        existsSync: () => false,
      }),
      "claude"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("paths.mjs buildRuntimePath prepends the resolved Claude bin directory", () => {
  const tmp = makeTempDir("trihelm-runtime-path-");
  try {
    const fakeHome = path.join(tmp, "home");
    const claudeDir = path.join(tmp, "custom-tools");
    const claudeBin = path.join(claudeDir, "claude");

    const withClaude = buildRuntimePath({
      env: { PATH: "/usr/bin:/bin" },
      platform: "darwin",
      homeDir: fakeHome,
      extraDirs: ["/custom/bin", "/usr/bin"],
      claudeBin,
    });
    const parts = withClaude.split(":");
    assert.equal(parts[0], claudeDir, "Claude bin directory is prepended first");
    assert.equal(parts[1], "/custom/bin");
    assert.equal(parts.filter((p) => p === "/usr/bin").length, 1);
    assert.ok(parts.includes("/bin"));
    assert.ok(parts.includes(path.join(fakeHome, ".local", "bin")));
    assert.equal(new Set(parts).size, parts.length, "no duplicate PATH entries");

    // A bare command name (no path separator) does not contribute a directory.
    const bare = buildRuntimePath({
      env: { PATH: "/usr/bin" },
      platform: "darwin",
      homeDir: fakeHome,
      claudeBin: "claude",
    });
    const bareParts = bare.split(":");
    assert.equal(bareParts[0], "/usr/bin");
    assert.ok(!bareParts.includes("."));

    // Windows uses ";" separators and adds the claude dir first.
    const winClaudeDir = path.join(tmp, "win-tools");
    const winClaude = path.join(winClaudeDir, "claude.cmd");
    const winBuilt = buildRuntimePath({
      env: { PATH: "C:\\Windows\\System32" },
      platform: "win32",
      homeDir: fakeHome,
      claudeBin: winClaude,
    });
    const winParts = winBuilt.split(";");
    assert.equal(winParts[0], winClaudeDir);
    assert.ok(winParts.includes("C:\\Windows\\System32"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
