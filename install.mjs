#!/usr/bin/env node
/**
 * Trihelm (codex-dsh-orchestrator) portable installer / uninstaller for Antigravity.
 *
 * Zero external dependencies — runs with Node.js >= 18 on macOS, Linux, and Windows.
 *
 * Usage:
 *   node install.mjs                  # Install or upgrade Trihelm plugin + global MCP registration
 *   node install.mjs --dry-run        # Preview actions without modifying files
 *   node install.mjs --uninstall      # Remove plugin & MCP registration (preserves other MCP servers)
 *   node install.mjs --help           # Show all options
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildRuntimePath,
  findInPath,
  resolveClaudeBin,
  resolveCodexBin,
  resolveDshBin,
  resolveZcodeBin,
  resolveZcodeBuiltinConfig,
} from "./server/lib/paths.mjs";
import { normalizeConcurrency } from "./server/lib/worker-pool.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ID = "codex-dsh-orchestrator";
const COPY_ITEMS = ["plugin.json", "assets", "rules", "skills", "server"];
const SKIP_NAMES = new Set(["node_modules", ".git", ".DS_Store", "test"]);
const PRESERVED_ENV_KEYS = [
  "DSH_DISABLED",
  "TRIHELM_DISABLE_DSH",
  "CC_DISABLED",
  "TRIHELM_DISABLE_CC",
  "ZCODE_DISABLED",
  "TRIHELM_DISABLE_ZCODE",
  "CC_COST_WEIGHT",
  "CC_DAILY_SOFT_CALLS",
  "DSH_COST_WEIGHT",
  "DSH_DAILY_SOFT_CALLS",
  "ZCODE_COST_WEIGHT",
  "ZCODE_DAILY_SOFT_CALLS",
  "CC_MAX_CONCURRENCY",
  "DSH_DEFAULT_PROVIDER",
  "DSH_DEFAULT_MODEL",
  "ZCODE_DEFAULT_PROVIDER",
  "ZCODE_DEFAULT_MODEL",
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
  "TRIHELM_MONITOR_HTML",
];
const DISABLEABLE_BACKENDS = ["cc", "dsh", "zcode"];
const BACKEND_ENV_PREFIX = { cc: "CC", dsh: "DSH", zcode: "ZCODE" };

function parseConcurrency(value, flag) {
  try {
    return normalizeConcurrency(value, { strict: true });
  } catch (err) {
    throw new Error(`${flag} ${err.message}`);
  }
}

function parseBackends(value, flag) {
  const parts = String(value ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(
      `${flag} requires a comma-separated list of backends (${DISABLEABLE_BACKENDS.join(", ")})`
    );
  }
  for (const backend of parts) {
    if (!DISABLEABLE_BACKENDS.includes(backend)) {
      throw new Error(
        `Unknown backend ${JSON.stringify(backend)} for ${flag}; valid backends: ${DISABLEABLE_BACKENDS.join(", ")}`
      );
    }
  }
  return parts;
}

function parseArgs(argv) {
  const home = os.homedir();
  const opts = {
    uninstall: false,
    purgeData: false,
    dryRun: false,
    skipNpm: false,
    pluginDir: path.join(home, ".gemini", "config", "plugins", PLUGIN_ID),
    mcpConfig: path.join(home, ".gemini", "config", "mcp_config.json"),
    dataDir: path.join(home, ".gemini", "antigravity", "plugin_data", PLUGIN_ID),
    codexBin: null,
    dshBin: null,
    dshConcurrency: null,
    zcodeBin: null,
    zcodeConcurrency: null,
    claudeBin: null,
    ccConcurrency: null,
    disable: [],
    enable: [],
    nodeBin:
      findInPath(process.platform === "win32" ? ["node.exe", "node"] : ["node"]) ||
      process.execPath,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--uninstall") opts.uninstall = true;
    else if (a === "--purge-data") opts.purgeData = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--skip-npm") opts.skipNpm = true;
    else if (a === "--plugin-dir" && argv[i + 1]) opts.pluginDir = path.resolve(argv[++i]);
    else if (a === "--mcp-config" && argv[i + 1]) opts.mcpConfig = path.resolve(argv[++i]);
    else if (a === "--data-dir" && argv[i + 1]) opts.dataDir = path.resolve(argv[++i]);
    else if (a === "--codex-bin" && argv[i + 1]) opts.codexBin = argv[++i];
    else if (a === "--dsh-bin" && argv[i + 1]) opts.dshBin = argv[++i];
    else if (a === "--dsh-concurrency" && argv[i + 1]) {
      opts.dshConcurrency = parseConcurrency(argv[++i], "--dsh-concurrency");
    } else if (a === "--zcode-bin" && argv[i + 1]) opts.zcodeBin = argv[++i];
    else if (a === "--zcode-concurrency" && argv[i + 1]) {
      opts.zcodeConcurrency = parseConcurrency(argv[++i], "--zcode-concurrency");
    } else if (a === "--claude-bin" && argv[i + 1]) opts.claudeBin = argv[++i];
    else if (a === "--cc-concurrency" && argv[i + 1]) {
      opts.ccConcurrency = parseConcurrency(argv[++i], "--cc-concurrency");
    } else if (a === "--disable" && argv[i + 1]) {
      opts.disable.push(...parseBackends(argv[++i], "--disable"));
    } else if (a === "--enable" && argv[i + 1]) {
      opts.enable.push(...parseBackends(argv[++i], "--enable"));
    }
    else if (a === "--node-bin" && argv[i + 1]) opts.nodeBin = argv[++i];
    else if (a === "-h" || a === "--help") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a} (use --help for usage)`);
    }
  }
  const disableSet = new Set(opts.disable);
  const enableSet = new Set(opts.enable);
  for (const backend of disableSet) {
    if (enableSet.has(backend)) {
      throw new Error(
        `Conflicting flags: backend "${backend}" cannot be both disabled (--disable) and enabled (--enable).`
      );
    }
  }
  opts.disable = Array.from(disableSet);
  opts.enable = Array.from(enableSet);
  return opts;
}

function printHelp() {
  process.stdout.write(`Trihelm (codex-dsh-orchestrator) Installer for Antigravity

Usage:
  node install.mjs [options]

Options:
  --uninstall              Remove Trihelm plugin and its global mcp_config.json entry
  --purge-data             With --uninstall, also remove saved jobs/metrics in plugin_data
  --dry-run                Print planned operations without writing to disk
  --skip-npm               Skip installing server/node_modules dependencies
  --plugin-dir <path>      Override plugin install directory (default: ~/.gemini/config/plugins/codex-dsh-orchestrator)
  --mcp-config <path>      Override global mcp_config.json path (default: ~/.gemini/config/mcp_config.json)
  --codex-bin <path>       Explicit path to local Codex CLI binary
  --dsh-bin <path>         Explicit path to local DeepSeek Harness (dsh) CLI binary
  --dsh-concurrency <1-6>  Override DSH_MAX_CONCURRENCY (default: 3)
  --zcode-bin <path>       Explicit path to local ZCode CLI/app-server binary (e.g. zcode.cjs)
  --zcode-concurrency <1-6> Override ZCODE_MAX_CONCURRENCY (default: 3)
  --claude-bin <path>      Explicit path to local Claude Code CLI binary
  --cc-concurrency <1-6>   Override CC_MAX_CONCURRENCY (default: 3)
  --disable <backends>     Comma-separated backends to soft-disable: cc, dsh, zcode (repeatable)
  --enable <backends>      Comma-separated backends to re-enable: cc, dsh, zcode (repeatable)
  --node-bin <path>        Override Node.js executable path written into mcp_config.json
  -h, --help               Show this help message
`);
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < 18) {
    throw new Error(`Node.js >= 18 is required (found v${process.versions.node}).`);
  }
}

function copyTree(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (SKIP_NAMES.has(entry)) continue;
      copyTree(path.join(src, entry), path.join(dst, entry));
    }
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dst, stat.mode);
    } catch {}
  }
}

function readJsonFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

function isFile(p) {
  try {
    return Boolean(p && fs.statSync(p).isFile());
  } catch {
    return false;
  }
}

/**
 * Resolves the builtin provider config for the ZCode binary being installed.
 * The shared path helper only accepts a bundled macOS config when the selected
 * binary lives inside that same app bundle; otherwise an ambient
 * ZCODE_BUILTIN_PROVIDER_CONFIG_FILE from the host must not leak into an
 * install that targets a different (or fake) binary.
 */
function resolveInstallerZcodeBuiltin(zcodeBin) {
  return resolveZcodeBuiltinConfig(zcodeBin, { env: process.env });
}

function runNpmInstall(serverDir) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const hasLock = fs.existsSync(path.join(serverDir, "package-lock.json"));
  const args = hasLock
    ? ["ci", "--omit=dev", "--no-audit", "--no-fund"]
    : ["install", "--omit=dev", "--no-audit", "--no-fund"];
  execFileSync(npmCmd, args, { cwd: serverDir, stdio: "inherit" });
}

function install(opts) {
  checkNodeVersion();

  const existingMcpDoc = readJsonFileSafe(opts.mcpConfig);
  const existingEntryEnv =
    existingMcpDoc?.mcpServers?.[PLUGIN_ID]?.env &&
    typeof existingMcpDoc.mcpServers[PLUGIN_ID].env === "object"
      ? existingMcpDoc.mcpServers[PLUGIN_ID].env
      : {};

  const hasAmbientBinEnv = (envKey) => {
    const value = process.env[envKey];
    return typeof value === "string" && value.trim() !== "";
  };
  const preservedBinFrom = (entryEnv, envKey) => {
    const raw = entryEnv?.[envKey];
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed && isFile(trimmed) ? trimmed : null;
  };
  const resolveInstallerBin = ({ flagValue, envKey, entryEnv, fallback }) => {
    if (flagValue) return flagValue;
    if (hasAmbientBinEnv(envKey)) return fallback();
    const preserved = preservedBinFrom(entryEnv, envKey);
    if (preserved) return preserved;
    return fallback();
  };

  const resolvedCodex = resolveInstallerBin({
    flagValue: opts.codexBin,
    envKey: "CODEX_BIN",
    entryEnv: existingEntryEnv,
    fallback: resolveCodexBin,
  });
  const resolvedDsh = resolveInstallerBin({
    flagValue: opts.dshBin,
    envKey: "DSH_BIN",
    entryEnv: existingEntryEnv,
    fallback: resolveDshBin,
  });
  const resolvedZcode = resolveInstallerBin({
    flagValue: opts.zcodeBin,
    envKey: "ZCODE_BIN",
    entryEnv: existingEntryEnv,
    fallback: resolveZcodeBin,
  });
  const resolvedClaude = resolveInstallerBin({
    flagValue: opts.claudeBin,
    envKey: "CLAUDE_BIN",
    entryEnv: existingEntryEnv,
    fallback: resolveClaudeBin,
  });
  const codexFound = isFile(resolvedCodex);
  const dshFound = isFile(resolvedDsh);
  const zcodeFound = isFile(resolvedZcode);
  const claudeFound = isFile(resolvedClaude);
  const resolvedZcodeBuiltin = zcodeFound
    ? resolveInstallerZcodeBuiltin(resolvedZcode)
    : opts.zcodeBin
      ? resolveInstallerZcodeBuiltin(opts.zcodeBin)
      : null;
  const zcodeBuiltinFound = isFile(resolvedZcodeBuiltin);

  const serverEntry = path.join(opts.pluginDir, "server", "index.mjs");
  const buildEnvBlock = (entryEnv) => {
    const effectiveCodexBin =
      !opts.codexBin && !hasAmbientBinEnv("CODEX_BIN")
        ? preservedBinFrom(entryEnv, "CODEX_BIN") || resolvedCodex
        : resolvedCodex;
    const effectiveDshBin =
      !opts.dshBin && !hasAmbientBinEnv("DSH_BIN")
        ? preservedBinFrom(entryEnv, "DSH_BIN") || resolvedDsh
        : resolvedDsh;
    const effectiveZcodeBin =
      !opts.zcodeBin && !hasAmbientBinEnv("ZCODE_BIN")
        ? preservedBinFrom(entryEnv, "ZCODE_BIN") || resolvedZcode
        : resolvedZcode;
    const effectiveClaudeBin =
      !opts.claudeBin && !hasAmbientBinEnv("CLAUDE_BIN")
        ? preservedBinFrom(entryEnv, "CLAUDE_BIN") || resolvedClaude
        : resolvedClaude;
    const effectiveCodexFound = isFile(effectiveCodexBin);
    const effectiveDshFound = isFile(effectiveDshBin);
    const effectiveZcodeFound = isFile(effectiveZcodeBin);
    const effectiveClaudeFound = isFile(effectiveClaudeBin);
    const block = {
      PATH: buildRuntimePath({
        extraDirs: [
          path.dirname(opts.nodeBin),
          effectiveCodexFound ? path.dirname(effectiveCodexBin) : null,
          effectiveDshFound ? path.dirname(effectiveDshBin) : null,
          effectiveZcodeFound ? path.dirname(effectiveZcodeBin) : null,
          effectiveClaudeFound ? path.dirname(effectiveClaudeBin) : null,
        ].filter(Boolean),
        claudeBin: effectiveClaudeFound ? effectiveClaudeBin : null,
      }),
    };
    if (effectiveCodexFound || opts.codexBin) block.CODEX_BIN = effectiveCodexBin;
    if (effectiveDshFound || opts.dshBin) block.DSH_BIN = effectiveDshBin;
    if (opts.dshConcurrency) block.DSH_MAX_CONCURRENCY = String(opts.dshConcurrency);
    if (effectiveZcodeFound || opts.zcodeBin) block.ZCODE_BIN = effectiveZcodeBin;
    if (effectiveClaudeFound || opts.claudeBin) block.CLAUDE_BIN = effectiveClaudeBin;
    if (opts.ccConcurrency) block.CC_MAX_CONCURRENCY = String(opts.ccConcurrency);
    if (zcodeBuiltinFound) {
      block.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = resolvedZcodeBuiltin;
    }
    if (opts.zcodeConcurrency) block.ZCODE_MAX_CONCURRENCY = String(opts.zcodeConcurrency);
    for (const backend of opts.disable) {
      const prefix = BACKEND_ENV_PREFIX[backend];
      block[`${prefix}_DISABLED`] = "1";
    }
    // --enable must clear both the canonical and legacy alias disable keys,
    // whether they came from the existing MCP entry or the parent process env.
    const excludedKeys = new Set();
    for (const backend of opts.enable) {
      const prefix = BACKEND_ENV_PREFIX[backend];
      excludedKeys.add(`${prefix}_DISABLED`);
      excludedKeys.add(`TRIHELM_DISABLE_${prefix}`);
    }
    for (const key of PRESERVED_ENV_KEYS) {
      if (Object.prototype.hasOwnProperty.call(block, key)) continue;
      if (excludedKeys.has(key)) continue;
      const parentValue = process.env[key];
      if (typeof parentValue === "string" && parentValue.trim() !== "") {
        block[key] = parentValue;
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(entryEnv, key)) continue;
      const existingValue = entryEnv[key];
      if (typeof existingValue === "string" && existingValue.trim() !== "") {
        block[key] = existingValue;
      } else if (typeof existingValue === "number" || typeof existingValue === "boolean") {
        block[key] = String(existingValue);
      }
    }
    return block;
  };
  const envBlock = buildEnvBlock(existingEntryEnv);

  const mcpEntry = {
    command: opts.nodeBin,
    args: [serverEntry],
    env: envBlock,
  };

  console.log(`\nTrihelm v1.12.0 (Antigravity Multi-Model Orchestrator) — Installer`);
  console.log(`  Source repo : ${__dirname}`);
  console.log(`  Plugin dir  : ${opts.pluginDir}`);
  console.log(`  MCP config  : ${opts.mcpConfig}`);
  console.log(`  Node.js     : ${opts.nodeBin} (v${process.versions.node})`);
  console.log(`  Codex CLI   : ${codexFound ? `FOUND (${resolvedCodex})` : `not found (${resolvedCodex}) — optional, install Codex CLI for Sol/Astra/image_gen`}`);
  console.log(`  DSH CLI     : ${dshFound ? `FOUND (${resolvedDsh})` : `not found (${resolvedDsh}) — optional, install DeepSeek Harness for pooled DSH`}`);
  console.log(`  ZCode CLI   : ${zcodeFound ? `FOUND (${resolvedZcode})` : `not found (${resolvedZcode}) — optional, install ZCode for pooled app-server`}`);
  console.log(`  Claude CLI  : ${claudeFound ? `FOUND (${resolvedClaude})` : `not found (${resolvedClaude}) — optional, install Claude Code for pooled cc_run`}`);
  const profilePath = envBlock.TRIHELM_PROFILE_FILE || path.join(opts.dataDir, "profile.json");
  console.log(
    `  Profile file: ${
      fs.existsSync(profilePath)
        ? `FOUND (preserved) (${profilePath})`
        : `not created yet (auto-detected on first run) (${profilePath})`
    }`
  );
  if (zcodeBuiltinFound) {
    console.log(`  ZCode cfg   : FOUND (${resolvedZcodeBuiltin})`);
  }

  if (opts.dryRun) {
    console.log(`\n[dry-run] Planned mcpServers["${PLUGIN_ID}"]:`);
    console.log(JSON.stringify(mcpEntry, null, 2));
    return;
  }

  // 1. Copy plugin files (preserve existing server/node_modules if upgrading in place)
  const sameDir = path.resolve(__dirname) === path.resolve(opts.pluginDir);
  if (!sameDir) {
    fs.mkdirSync(opts.pluginDir, { recursive: true });
    for (const item of COPY_ITEMS) {
      const src = path.join(__dirname, item);
      if (!fs.existsSync(src)) continue;
      copyTree(src, path.join(opts.pluginDir, item));
    }
    console.log(`\n[1/3] Installed plugin files to ${opts.pluginDir}`);
  } else {
    console.log(`\n[1/3] Source and target plugin directory are identical; skipping file copy.`);
  }

  // 2. Install MCP server dependencies
  const serverDir = path.join(opts.pluginDir, "server");
  if (opts.skipNpm) {
    console.log(`[2/3] Skipped npm install (--skip-npm)`);
  } else {
    console.log(`[2/3] Installing server dependencies in ${serverDir}...`);
    runNpmInstall(serverDir);
  }

  // 3. Re-read global ~/.gemini/config/mcp_config.json immediately before writing
  // so any MCP changes made while copying files or running npm are preserved.
  const mcpDoc = readJsonFileSafe(opts.mcpConfig);
  if (!mcpDoc.mcpServers || typeof mcpDoc.mcpServers !== "object") {
    mcpDoc.mcpServers = {};
  }
  const latestEntryEnv =
    mcpDoc.mcpServers[PLUGIN_ID]?.env && typeof mcpDoc.mcpServers[PLUGIN_ID].env === "object"
      ? mcpDoc.mcpServers[PLUGIN_ID].env
      : {};
  mcpDoc.mcpServers[PLUGIN_ID] = {
    command: opts.nodeBin,
    args: [serverEntry],
    env: buildEnvBlock(latestEntryEnv),
  };
  writeJsonAtomic(opts.mcpConfig, mcpDoc);
  console.log(`[3/3] Registered "${PLUGIN_ID}" in ${opts.mcpConfig}`);

  console.log(`\nDone! Next steps:`);
  console.log(`  1. Restart Antigravity (or reload MCP servers) to activate Trihelm v1.12.0.`);
  console.log(`  2. Verify inside Antigravity by asking: "检查编排器状态" (runs orchestrator_status).`);
  if (!codexFound) {
    console.log(`  - Optional: install Codex CLI and sign in to enable GPT-6.2 Sol / GPT-6.3 Astra & ChatGPT image_gen.`);
  }
  if (!dshFound) {
    console.log(`  - Optional: install DeepSeek Harness to enable the 3-worker DSH ACP coding pool.`);
  }
  if (!zcodeFound) {
    console.log(`  - Optional: install ZCode to enable the 3-worker ZCode app-server coding pool.`);
  }
}

function uninstall(opts) {
  console.log(`\nTrihelm — Uninstaller`);
  console.log(`  Plugin dir : ${opts.pluginDir}`);
  console.log(`  MCP config : ${opts.mcpConfig}`);

  if (opts.dryRun) {
    console.log(`[dry-run] Would remove ${opts.pluginDir} and delete mcpServers["${PLUGIN_ID}"] from ${opts.mcpConfig}.`);
    if (opts.purgeData) console.log(`[dry-run] Would also remove ${opts.dataDir}.`);
    return;
  }

  if (fs.existsSync(opts.pluginDir)) {
    fs.rmSync(opts.pluginDir, { recursive: true, force: true });
    console.log(`[1/2] Removed plugin directory: ${opts.pluginDir}`);
  } else {
    console.log(`[1/2] Plugin directory not present (already removed).`);
  }

  if (fs.existsSync(opts.mcpConfig)) {
    const mcpDoc = readJsonFileSafe(opts.mcpConfig);
    if (mcpDoc.mcpServers && Object.prototype.hasOwnProperty.call(mcpDoc.mcpServers, PLUGIN_ID)) {
      delete mcpDoc.mcpServers[PLUGIN_ID];
      writeJsonAtomic(opts.mcpConfig, mcpDoc);
      console.log(`[2/2] Removed "${PLUGIN_ID}" entry from ${opts.mcpConfig} (other servers preserved).`);
    } else {
      console.log(`[2/2] No "${PLUGIN_ID}" entry found in ${opts.mcpConfig}.`);
    }
  } else {
    console.log(`[2/2] MCP config not present.`);
  }

  if (opts.purgeData && fs.existsSync(opts.dataDir)) {
    fs.rmSync(opts.dataDir, { recursive: true, force: true });
    console.log(`[extra] Purged plugin data directory: ${opts.dataDir}`);
  }

  console.log(`\nUninstalled. Restart Antigravity to finish unloading MCP tools.`);
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.uninstall) {
    uninstall(opts);
  } else {
    install(opts);
  }
} catch (err) {
  process.stderr.write(`Error: ${err?.message || String(err)}\n`);
  process.exit(1);
}
