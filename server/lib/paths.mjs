import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function isExistingFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findInPath(
  names,
  { env = process.env, platform = process.platform, exts: extsOverride = null } = {}
) {
  const pathVar = env?.PATH || env?.Path || "";
  if (!pathVar) return null;

  const sep = platform === "win32" ? ";" : ":";
  const dirs = pathVar
    .split(sep)
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  const candidates = Array.isArray(names) ? names : [names];
  const exts =
    Array.isArray(extsOverride)
      ? extsOverride
      : platform === "win32"
      ? (env?.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""];

  for (const dir of dirs) {
    for (const name of candidates) {
      if (platform === "win32") {
        const direct = path.join(dir, name);
        if (isExistingFile(direct)) return direct;
        for (const ext of exts) {
          const withExt = path.join(dir, `${name}${ext.toLowerCase()}`);
          if (isExistingFile(withExt)) return withExt;
          const withUpper = path.join(dir, `${name}${ext.toUpperCase()}`);
          if (isExistingFile(withUpper)) return withUpper;
        }
      } else {
        const full = path.join(dir, name);
        if (isExistingFile(full)) return full;
      }
    }
  }
  return null;
}

function firstExisting(paths) {
  for (const p of paths) {
    if (isExistingFile(p)) return p;
  }
  return null;
}

export function resolveCodexBin({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const explicit = env?.CODEX_BIN?.trim();
  if (explicit) return explicit;

  const fromPath = findInPath(
    platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"],
    { env, platform }
  );
  if (fromPath) return fromPath;

  const fallbacks =
    platform === "win32"
      ? [
          path.join(env?.APPDATA || path.join(homeDir, "AppData", "Roaming"), "npm", "codex.cmd"),
          path.join(
            env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
            "Programs",
            "codex",
            "codex.exe"
          ),
          path.join(homeDir, ".local", "bin", "codex.exe"),
        ]
      : [
          path.join(homeDir, ".local", "bin", "codex"),
          "/opt/homebrew/bin/codex",
          "/usr/local/bin/codex",
          path.join(homeDir, ".npm-global", "bin", "codex"),
          path.join(homeDir, ".volta", "bin", "codex"),
          path.join(homeDir, ".asdf", "shims", "codex"),
        ];

  return firstExisting(fallbacks) || "codex";
}

export function resolveClaudeBin({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
  pathEnv = env?.PATH ?? env?.Path,
} = {}) {
  const explicit = env?.CLAUDE_BIN?.trim();
  if (explicit) return explicit;

  const findWithPath = (names) =>
    findInPath(names, {
      env: { ...env, PATH: pathEnv ?? "", Path: pathEnv ?? "" },
      platform,
      // cc-pool spawns with shell:false, so Windows .cmd/.bat shims are not
      // executable directly; only native executables are valid candidates.
      ...(platform === "win32" ? { exts: [".exe"] } : {}),
    });
  const fromPath = findWithPath(
    platform === "win32" ? ["claude.exe", "claude"] : ["claude"]
  );
  if (fromPath) return fromPath;

  const check = (p) => {
    try {
      return typeof existsSync === "function" && existsSync(p);
    } catch {
      return false;
    }
  };
  const first = (list) => list.find((p) => check(p)) || null;

  const fallbacks =
    platform === "win32"
      ? [
          path.join(
            env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
            "Programs",
            "claude",
            "claude.exe"
          ),
          path.join(
            env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
            "claude",
            "claude.exe"
          ),
          path.join(homeDir, ".local", "bin", "claude.exe"),
        ]
      : [
          path.join(homeDir, ".local", "bin", "claude"),
          "/opt/homebrew/bin/claude",
          "/usr/local/bin/claude",
          path.join(homeDir, ".claude", "local", "claude"),
        ];

  return first(fallbacks) || "claude";
}

export function resolveDshBin({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const explicit = env?.DSH_BIN?.trim();
  if (explicit) return explicit;

  const fromPath = findInPath(
    platform === "win32" ? ["dsh.exe", "dsh.cmd", "dsh"] : ["dsh"],
    { env, platform }
  );
  if (fromPath) return fromPath;

  const fallbacks =
    platform === "darwin"
      ? [
          "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
          path.join(
            homeDir,
            "Applications",
            "DeepSeek Harness.app",
            "Contents",
            "Resources",
            "runtime",
            "cli",
            "bin",
            "dsh"
          ),
          path.join(homeDir, ".local", "bin", "dsh"),
          "/opt/homebrew/bin/dsh",
          "/usr/local/bin/dsh",
        ]
      : platform === "win32"
        ? [
            path.join(
              env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
              "Programs",
              "DeepSeek Harness",
              "resources",
              "runtime",
              "cli",
              "bin",
              "dsh.exe"
            ),
            path.join(homeDir, ".local", "bin", "dsh.exe"),
          ]
        : [
            path.join(homeDir, ".local", "bin", "dsh"),
            "/usr/local/bin/dsh",
            "/opt/deepseek-harness/dsh",
          ];

  return firstExisting(fallbacks) || "dsh";
}

export function resolveZcodeBin({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const explicit = env?.ZCODE_BIN?.trim();
  if (explicit) return explicit;

  const fromPath = findInPath(
    platform === "win32"
      ? ["zcode.cjs", "zcode.js", "zcode.exe", "zcode.cmd", "zcode"]
      : ["zcode"],
    { env, platform }
  );
  if (fromPath) return fromPath;

  const macAppCandidates = (appRoot) => [
    path.join(appRoot, "Contents", "Resources", "glm", "zcode.cjs"),
    path.join(appRoot, "Contents", "Resources", "glm", "zcode.js"),
    path.join(appRoot, "Contents", "Resources", "glm", "zcode.mjs"),
    path.join(appRoot, "Contents", "MacOS", "zcode"),
  ];

  const fallbacks =
    platform === "darwin"
      ? [
          ...macAppCandidates("/Applications/ZCode.app"),
          ...macAppCandidates(path.join(homeDir, "Applications", "ZCode.app")),
          path.join(homeDir, ".local", "bin", "zcode"),
          "/opt/homebrew/bin/zcode",
          "/usr/local/bin/zcode",
        ]
      : platform === "win32"
        ? [
            path.join(
              env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
              "Programs",
              "ZCode",
              "resources",
              "glm",
              "zcode.cjs"
            ),
            path.join(
              env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
              "Programs",
              "ZCode",
              "zcode.exe"
            ),
            path.join(homeDir, ".local", "bin", "zcode.exe"),
            path.join(
              env?.APPDATA || path.join(homeDir, "AppData", "Roaming"),
              "npm",
              "zcode.cmd"
            ),
          ]
        : [
            path.join(homeDir, ".local", "bin", "zcode"),
            "/usr/local/bin/zcode",
            "/opt/zcode/zcode",
            "/opt/ZCode/zcode",
            path.join(homeDir, ".npm-global", "bin", "zcode"),
            path.join(homeDir, ".volta", "bin", "zcode"),
          ];

  return firstExisting(fallbacks) || "zcode";
}

function resolveRealPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function macAppBundleRoot(filePath) {
  if (!filePath || typeof filePath !== "string") return null;
  const resolved = resolveRealPath(filePath);
  const match = /^(.*?\.app)(?:[/\\])Contents(?:[/\\])/i.exec(resolved);
  if (!match) return null;
  return process.platform === "win32" ? match[1].toLowerCase() : match[1];
}

/**
 * A macOS `ZCode.app` bundle provider config is only valid for binaries that
 * live inside that same app bundle. Standalone config files (or explicitly
 * selected non-bundle paths) remain portable and are always accepted.
 */
export function isZcodeBuiltinConfigCompatible(zcodeBin, configPath) {
  if (!configPath || typeof configPath !== "string") return false;
  const configAppRoot = macAppBundleRoot(configPath);
  if (!configAppRoot) return true;
  if (!zcodeBin || typeof zcodeBin !== "string") return false;
  const binAppRoot = macAppBundleRoot(zcodeBin);
  return Boolean(binAppRoot && binAppRoot === configAppRoot);
}

export function resolveZcodeBuiltinConfig(
  zcodeBin,
  { env = process.env, explicitConfig = null } = {}
) {
  const explicit =
    typeof explicitConfig === "string" ? explicitConfig.trim() : "";
  if (explicit) {
    return isZcodeBuiltinConfigCompatible(zcodeBin, explicit) ? explicit : null;
  }

  const fromEnv = env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim();
  if (fromEnv) {
    if (isZcodeBuiltinConfigCompatible(zcodeBin, fromEnv)) return fromEnv;
    // Ambient bundle config for a different binary (or an unrelated standalone
    // binary) must not leak into this spawn; fall through to inference.
  }

  if (!zcodeBin || typeof zcodeBin !== "string") return null;
  const binDir = path.dirname(zcodeBin);
  const candidates = [
    path.join(binDir, "..", "config", "provider", "zcode-builtin.json"),
    path.join(binDir, "provider", "zcode-builtin.json"),
  ];
  const found = firstExisting(candidates) || null;
  return found && isZcodeBuiltinConfigCompatible(zcodeBin, found) ? found : null;
}

export function resolveZcodeSpawnSpec(
  zcodeBin,
  { nodeBin = process.execPath, platform = process.platform } = {}
) {
  const bin = zcodeBin || "zcode";
  const appServerArgs = ["app-server", "--stdio"];
  if (/\.(?:cjs|js|mjs)$/i.test(String(bin))) {
    return { command: nodeBin, args: [bin, ...appServerArgs] };
  }
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(String(bin))) {
    // cmd.exe needs the executable path quoted as part of a command string,
    // otherwise a .cmd/.bat living under a directory with spaces is split into
    // separate tokens. windowsVerbatimArguments prevents Node from applying an
    // additional round of Windows quoting that would break cmd /s /c.
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${bin}" app-server --stdio`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: bin, args: appServerArgs };
}

export function buildRuntimePath({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  extraDirs = [],
  claudeBin = null,
} = {}) {
  const sep = platform === "win32" ? ";" : ":";
  const binDir =
    typeof claudeBin === "string" && /[\\/]/.test(claudeBin.trim())
      ? path.dirname(claudeBin.trim())
      : null;
  const current = (env?.PATH || env?.Path || "")
    .split(sep)
    .map((d) => d.trim())
    .filter(Boolean);

  const defaults =
    platform === "win32"
      ? [path.join(homeDir, ".local", "bin")]
      : [
          path.join(homeDir, ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
          "/usr/sbin",
          "/sbin",
        ];

  const merged = [];
  const seen = new Set();
  const lead = binDir ? [binDir] : [];
  for (const dir of [...lead, ...extraDirs, ...current, ...defaults]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    merged.push(dir);
  }
  return merged.join(sep);
}
