/**
 * Trihelm Claude Code PreToolUse scope guard hook.
 *
 * Dual-purpose module:
 *  - Importable pure helpers (`extractBashWriteTargets`, `evaluatePreToolUse`,
 *    `recordHookBlock`, `readHookBlocks`) for unit tests and pool telemetry.
 *  - Executable CLI entrypoint used by Claude Code's `PreToolUse` hook:
 *      node server/lib/cc-hook.mjs <policy.json>
 *    Reads the hook payload JSON from stdin. Exits 0 to allow the tool call,
 *    or exits 2 (Claude Code's official hard-block code) with a concise
 *    denial message on stderr so Claude can self-correct without ending the
 *    turn. Missing/unreadable/malformed policy or payload JSON, or an
 *    evaluation exception, fails closed (exit 2 + stderr diagnostic) so a
 *    broken guard can never silently permit unscoped writes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compilePathPattern,
  extractPathsFromToolCall,
  normalizeRelPath,
  resolveScopeConfig as createScopeConfig,
  toPosixPath,
} from "./scope.mjs";

const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "notebookedit"]);
const READ_TOOLS = new Set(["read", "grep", "glob"]);
const MAX_SHELL_RECURSION_DEPTH = 3;

const PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "target_file",
  "targetFile",
  "targetPath",
  "destination",
  "source",
  "old_path",
  "new_path",
  "notebook_path",
  "notebookPath",
];

// ---------------------------------------------------------------------------
// Shell command tokenizer (best-effort POSIX shell lexer)
// ---------------------------------------------------------------------------

function tokenizeShell(command) {
  const tokens = [];
  const n = command.length;
  let i = 0;
  let word = "";
  let inWord = false;

  const flushWord = () => {
    if (inWord) {
      tokens.push({ type: "word", value: word });
      word = "";
      inWord = false;
    }
  };

  while (i < n) {
    const ch = command[i];

    if (ch === "\\" && i + 1 < n) {
      if (command[i + 1] === "\n") {
        i += 2;
        continue;
      }
      word += command[i + 1];
      inWord = true;
      i += 2;
      continue;
    }

    if (ch === "'") {
      inWord = true;
      i += 1;
      while (i < n && command[i] !== "'") {
        word += command[i];
        i += 1;
      }
      i += 1; // closing quote
      continue;
    }

    if (ch === '"') {
      inWord = true;
      i += 1;
      while (i < n && command[i] !== '"') {
        if (
          command[i] === "\\" &&
          i + 1 < n &&
          ['"', "\\", "$", "`", "\n"].includes(command[i + 1])
        ) {
          if (command[i + 1] !== "\n") word += command[i + 1];
          i += 2;
        } else {
          word += command[i];
          i += 1;
        }
      }
      i += 1; // closing quote
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r") {
      flushWord();
      i += 1;
      continue;
    }

    if (ch === "\n" || ch === ";") {
      flushWord();
      tokens.push({ type: "op", value: ";" });
      i += 1;
      continue;
    }

    if (ch === "&") {
      if (command[i + 1] === ">") {
        flushWord();
        if (command[i + 2] === ">") {
          tokens.push({ type: "redirect", op: "&>>" });
          i += 3;
        } else {
          tokens.push({ type: "redirect", op: "&>" });
          i += 2;
        }
        continue;
      }
      flushWord();
      if (command[i + 1] === "&") {
        tokens.push({ type: "op", value: "&&" });
        i += 2;
      } else {
        tokens.push({ type: "op", value: "&" });
        i += 1;
      }
      continue;
    }

    if (ch === "|") {
      flushWord();
      if (command[i + 1] === "|") {
        tokens.push({ type: "op", value: "||" });
        i += 2;
      } else if (command[i + 1] === "&") {
        tokens.push({ type: "op", value: "|&" });
        i += 2;
      } else {
        tokens.push({ type: "op", value: "|" });
        i += 1;
      }
      continue;
    }

    if (ch === ">" || ch === "<") {
      let fd;
      if (inWord && /^\d+$/.test(word)) {
        fd = word;
        word = "";
        inWord = false;
      } else {
        flushWord();
      }
      if (ch === "<") {
        if (command[i + 1] === "<" && command[i + 2] === "<") {
          tokens.push({ type: "redirect", op: "<<<" });
          i += 3;
        } else if (command[i + 1] === "<") {
          tokens.push({ type: "redirect", op: "<<" });
          i += 2;
        } else if (command[i + 1] === "&") {
          tokens.push({ type: "redirect", op: "<&" });
          i += 2;
        } else {
          tokens.push({ type: "redirect", op: "<" });
          i += 1;
        }
        continue;
      }
      if (command[i + 1] === ">") {
        tokens.push({ type: "redirect", op: ">>", fd });
        i += 2;
      } else if (command[i + 1] === "|") {
        tokens.push({ type: "redirect", op: ">|", fd });
        i += 2;
      } else if (command[i + 1] === "&") {
        tokens.push({ type: "redirect", op: ">&", fd });
        i += 2;
      } else {
        tokens.push({ type: "redirect", op: ">", fd });
        i += 1;
      }
      continue;
    }

    if (ch === "(" || ch === ")") {
      flushWord();
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }

    word += ch;
    inWord = true;
    i += 1;
  }

  flushWord();
  return tokens;
}

function isIgnoreableOutputTarget(target) {
  if (typeof target !== "string") return true;
  const t = target.trim();
  if (!t) return true;
  if (t === "-") return true;
  if (t === "/dev" || t.startsWith("/dev/")) return true;
  // fd duplication targets like `2>&1`, `>&2`, `>&-`
  if (/^&?\d+$/.test(t)) return true;
  if (t === "&-") return true;
  return false;
}

function isExistingDirectory(candidate) {
  if (typeof candidate !== "string" || !candidate) return false;
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

const INSTALL_VALUE_SHORT_FLAGS = new Set(["m", "o", "g", "S", "t"]);
const INSTALL_VALUE_LONG_FLAGS = new Set([
  "--mode",
  "--owner",
  "--group",
  "--suffix",
  "--target-directory",
]);

function installHasDirectoryMode(args) {
  let endOfFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (endOfFlags) continue;
    if (arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (arg === "--directory") return true;
    if (typeof arg !== "string") continue;
    if (arg.startsWith("--")) {
      if (INSTALL_VALUE_LONG_FLAGS.has(arg)) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j];
        if (ch === "d") return true;
        if (INSTALL_VALUE_SHORT_FLAGS.has(ch)) {
          if (j === arg.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return false;
}

function extractInstallDirectoryOperands(args) {
  const out = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (endOfFlags) {
      out.push(arg);
      continue;
    }
    if (typeof arg !== "string") continue;
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && INSTALL_VALUE_LONG_FLAGS.has(arg)) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      for (let j = 1; j < arg.length; j += 1) {
        const ch = arg[j];
        if (INSTALL_VALUE_SHORT_FLAGS.has(ch)) {
          if (j === arg.length - 1) i += 1;
          break;
        }
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

function isFlagToken(value) {
  return typeof value === "string" && value.startsWith("-") && value !== "-";
}

function extractOperands(args, valueFlags = new Set()) {
  const out = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && isFlagToken(arg)) {
      if (valueFlags.has(arg)) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function collectOptionValues(args, flags) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (flags.includes(arg)) {
      if (typeof args[i + 1] === "string") {
        out.push(args[i + 1]);
        i += 1;
      }
      continue;
    }
    for (const flag of flags) {
      if (flag.startsWith("--") && arg.startsWith(`${flag}=`)) {
        out.push(arg.slice(flag.length + 1));
      }
    }
  }
  return out;
}

function stripCommandPrefixes(words) {
  let idx = 0;
  while (idx < words.length) {
    const word = words[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      idx += 1;
      continue;
    }
    if (word === "sudo") {
      idx += 1;
      while (idx < words.length && words[idx].startsWith("-")) {
        const flag = words[idx];
        idx += 1;
        if (/^-(u|g|C|p|h|r|t|T|U)$/.test(flag) && idx < words.length) idx += 1;
      }
      continue;
    }
    if (word === "env") {
      idx += 1;
      while (
        idx < words.length &&
        (words[idx].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx]))
      ) {
        idx += 1;
      }
      continue;
    }
    if (["command", "nohup", "time", "builtin", "exec", "nice"].includes(word)) {
      idx += 1;
      while (idx < words.length && words[idx].startsWith("-")) {
        const flag = words[idx];
        idx += 1;
        if (flag === "-n" && idx < words.length && /^\d+$/.test(words[idx])) idx += 1;
      }
      continue;
    }
    break;
  }
  if (idx >= words.length) return null;
  const rawCommand = words[idx];
  const commandName = rawCommand.split(/[\\/]/).pop().toLowerCase();
  return { commandName, args: words.slice(idx + 1) };
}

const FILE_MUTATORS = new Set([
  "rm", "mv", "cp", "touch", "mkdir", "truncate", "chmod", "chown",
  "install", "ln", "unlink", "rmdir", "mkfifo",
]);

const FILE_MUTATOR_VALUE_FLAGS = {
  touch: new Set(["-d", "--date", "-r", "--reference", "-t"]),
  mkdir: new Set(["-m", "--mode"]),
  truncate: new Set(["-s", "--size", "-r", "--reference"]),
  chmod: new Set(["--reference"]),
  chown: new Set(["--reference", "--from"]),
  install: new Set([
    "-m", "-o", "-g", "-t", "--target-directory", "-S", "--suffix",
    "--mode", "--owner", "--group",
  ]),
  cp: new Set(["-t", "--target-directory", "-S", "--suffix"]),
  mv: new Set(["-t", "--target-directory", "-S", "--suffix"]),
  ln: new Set(["-t", "--target-directory", "-S", "--suffix"]),
};

function extractSedTargets(args) {
  let inPlace = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--in-place" || arg.startsWith("--in-place=")) {
      inPlace = true;
      break;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      const cluster = arg.slice(1);
      if (/^[ef]/.test(cluster)) continue;
      if (/^[a-zA-Z0-9]*i/.test(cluster)) {
        inPlace = true;
        break;
      }
    }
  }
  if (!inPlace) return [];

  const out = [];
  let endOfFlags = false;
  let hasScriptFlag = false;
  let scriptConsumed = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith("-") && arg !== "-") {
      if (arg === "-e" || arg === "--expression" || arg === "-f" || arg === "--file") {
        hasScriptFlag = true;
        i += 1;
        continue;
      }
      if (arg.startsWith("--expression=") || arg.startsWith("--file=")) {
        hasScriptFlag = true;
        continue;
      }
      if ((arg.startsWith("-e") || arg.startsWith("-f")) && arg.length > 2) {
        hasScriptFlag = true;
        continue;
      }
      if (arg === "-i") {
        const next = args[i + 1];
        if (next !== undefined && (next === "" || next.startsWith(".") || next.startsWith("~"))) {
          i += 1;
        }
        continue;
      }
      if (arg === "-l" || arg === "--line-length") {
        i += 1;
        continue;
      }
      continue;
    }
    if (!hasScriptFlag && !scriptConsumed) {
      scriptConsumed = true;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function extractPerlTargets(args) {
  let inPlace = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--in-place" || arg.startsWith("--in-place=")) {
      inPlace = true;
      break;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      const cluster = arg.slice(1);
      if (/^[eE]/.test(cluster)) continue;
      if (/^[a-zA-Z0-9]*i/.test(cluster)) {
        inPlace = true;
        break;
      }
    }
  }
  if (!inPlace) return [];

  const out = [];
  let endOfFlags = false;
  let hasEvalFlag = false;
  let scriptConsumed = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith("-") && arg !== "-") {
      if (arg === "-e" || arg === "-E" || arg === "-I" || arg === "-M" || arg === "-m") {
        if (arg === "-e" || arg === "-E") hasEvalFlag = true;
        i += 1;
        continue;
      }
      if (/^-[eEIMm].+/.test(arg)) {
        if (arg.startsWith("-e") || arg.startsWith("-E")) hasEvalFlag = true;
        continue;
      }
      continue;
    }
    if (!hasEvalFlag && !scriptConsumed) {
      scriptConsumed = true;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function isGitRefLike(value) {
  if (typeof value !== "string") return false;
  if (/^(?:HEAD|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|@)(?:[~^]\d*)*$/i.test(value)) {
    return true;
  }
  if (/^[0-9a-f]{4,40}$/i.test(value)) return true;
  return false;
}

function extractGitTargets(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const flag = args[i];
    i += 1;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(flag)) i += 1;
  }
  const subcommand = (args[i] || "").toLowerCase();
  const rest = args.slice(i + 1);

  if (subcommand === "checkout") {
    const dashIdx = rest.indexOf("--");
    if (dashIdx === -1) return [];
    return rest.slice(dashIdx + 1).filter((arg) => arg && !isFlagToken(arg));
  }

  if (subcommand === "restore") {
    const out = [];
    let endOfFlags = false;
    const valueFlags = new Set(["-s", "--source"]);
    for (let j = 0; j < rest.length; j += 1) {
      const arg = rest[j];
      if (!endOfFlags && arg === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && isFlagToken(arg)) {
        if (valueFlags.has(arg)) j += 1;
        continue;
      }
      out.push(arg);
    }
    return out;
  }

  if (subcommand === "reset") {
    const dashIdx = rest.indexOf("--");
    if (dashIdx !== -1) {
      const explicit = rest.slice(dashIdx + 1).filter((arg) => arg && !isFlagToken(arg));
      return explicit.length > 0 ? explicit : ["."];
    }
    let positionals = [];
    let endOfFlags = false;
    for (let j = 0; j < rest.length; j += 1) {
      const arg = rest[j];
      if (!endOfFlags && arg === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && isFlagToken(arg)) {
        if (arg === "--pathspec-from-file") j += 1;
        continue;
      }
      positionals.push(arg);
    }
    if (positionals.length > 0 && isGitRefLike(positionals[0])) {
      positionals = positionals.slice(1);
    }
    return positionals.length > 0 ? positionals : ["."];
  }

  return [];
}

const INLINE_MUTATION_RE =
  /(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|unlinkSync|unlink|rmSync|rmdirSync|renameSync|copyFileSync|mkdirSync|truncateSync|chmodSync|chownSync|rmtree|shutil\.|FileUtils\.|File\.(?:write|open|delete|unlink|rename)|os\.(?:remove|unlink|rename|mkdir|makedirs|rmdir|truncate|chmod|chown)|write_text|write_bytes|open\s*\(|Path\s*\(|Path\.open|\.write\s*\(|\.unlink\s*\(|\.rename\s*\()/;

const NON_PATH_LITERALS =
  /^(?:r|w|a|rb|wb|ab|rt|wt|at|r\+|w\+|a\+|utf-?8|utf-?16|ascii|latin-?1|binary)$/i;

function extractQuotedLiterals(code) {
  const values = [];
  const re = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let match;
  while ((match = re.exec(code)) !== null) {
    values.push(match[2]);
  }
  return values;
}

function looksLikeInlinePath(value) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) return false;
  if (/\s/.test(s)) return false;
  if (NON_PATH_LITERALS.test(s)) return false;
  if (s === "." || s === "..") return false;
  if (s.includes("://")) return false;
  if (s.startsWith("#")) return false;
  if (s === "/dev" || s.startsWith("/dev/")) return false;
  if (s.includes("/") || s.includes("\\")) return true;
  if (s.startsWith(".") && s.length > 1) return true;
  if (/^[A-Za-z0-9_@~-]+\.[A-Za-z0-9_-]+$/.test(s)) return true;
  return false;
}

const DIRECT_INLINE_CALL_RE =
  /\b(?:open|writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|rmSync|renameSync|copyFileSync|mkdirSync|truncateSync|chmodSync|Path|os\.remove|os\.unlink|os\.rename|File\.write|File\.open|File\.delete|File\.unlink)\s*\(\s*(["'`])([^"'`\n]+)\1/g;

function extractInlineScriptTargets(code) {
  if (typeof code !== "string" || !code) return [];
  if (!INLINE_MUTATION_RE.test(code)) return [];
  const out = [];
  const directRe = new RegExp(DIRECT_INLINE_CALL_RE.source, "g");
  let match;
  while ((match = directRe.exec(code)) !== null) {
    const candidate = match[2].trim();
    if (!candidate || /\s/.test(candidate)) continue;
    if (NON_PATH_LITERALS.test(candidate)) continue;
    if (candidate.includes("://") || candidate.startsWith("#")) continue;
    if (candidate === "/dev" || candidate.startsWith("/dev/")) continue;
    out.push(candidate);
  }
  for (const literal of extractQuotedLiterals(code)) {
    if (looksLikeInlinePath(literal)) out.push(literal.trim());
  }
  return out;
}

function findInlineCode(commandName, args) {
  const flagList =
    ["node", "nodejs", "bun", "deno"].includes(commandName)
      ? ["-e", "--eval", "-p", "--print"]
      : ["-c", "-e", "--eval"];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (flagList.includes(arg) && typeof args[i + 1] === "string") return args[i + 1];
    for (const flag of flagList) {
      if (flag.length === 2 && arg.startsWith(flag) && arg.length > 2) return arg.slice(2);
    }
  }
  return null;
}

function splitShellUnits(tokens) {
  const units = [];
  let current = [];
  const flush = () => {
    if (current.length > 0) {
      units.push({ type: "segment", tokens: current });
      current = [];
    }
  };
  for (const token of tokens) {
    if (token.type === "op") {
      flush();
      units.push({ type: "op", value: token.value });
    } else {
      current.push(token);
    }
  }
  flush();
  return units;
}

function parseCdTarget(args) {
  let endOfFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg === "-") return { dynamic: true };
    if (!endOfFlags && arg.startsWith("-") && arg.length > 1) continue;
    return { target: arg };
  }
  return { target: null };
}

function isDynamicDirectoryTarget(target) {
  if (typeof target !== "string" || !target) return true;
  if (target === "-") return true;
  if (target.startsWith("~")) return true;
  if (/[$`*?[\]{}]/.test(target)) return true;
  return false;
}

function analyzeBashCommandInternal(command, baseCwd, startCwds, startUnresolved, depth) {
  const result = {
    targets: [],
    readTargets: [],
    unresolvedWrite: false,
    unresolvedWritePath: null,
    endCwd: null,
    endUnresolved: startUnresolved,
  };
  if (typeof command !== "string" || !command.trim()) return result;

  const tokens = tokenizeShell(command);
  const units = splitShellUnits(tokens);
  const seenWrites = new Set();
  const seenReads = new Set();
  const dirStack = [];
  const subshellStack = [];

  const cloneState = (state) => ({
    cwds: new Set(state.cwds),
    unresolved: state.unresolved,
  });
  const emptyState = () => ({ cwds: new Set(), unresolved: false });
  const mergeStates = (...states) => {
    const cwds = new Set();
    let unresolved = false;
    for (const state of states) {
      if (!state) continue;
      if (state.unresolved) unresolved = true;
      for (const dir of state.cwds) cwds.add(dir);
    }
    return { cwds, unresolved };
  };
  const initialState = {
    cwds: new Set(startCwds),
    unresolved: startUnresolved,
  };
  // Shell `&&`/`||` chains carry two abstract states: paths where the chain
  // so far succeeded (`chainOk`) and paths where it failed (`chainFail`).
  // `pendingOp` is the operator that connects the previous command to the
  // next one.
  let chainOk = initialState;
  let chainFail = emptyState();
  let pendingOp = null;

  const inputForPendingOp = () => {
    if (pendingOp === "&&") return chainOk;
    if (pendingOp === "||") return chainFail;
    return mergeStates(chainOk, chainFail);
  };
  const combineChain = (ok, fail, op, success, failure) => {
    if (op === "&&") {
      return { ok: success, fail: mergeStates(fail, failure) };
    }
    if (op === "||") {
      return { ok: mergeStates(ok, success), fail: failure };
    }
    return { ok: success, fail: failure };
  };

  const normalizeTargets = (raw, state) => {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) return [];
    const isAbs = path.isAbsolute(value);
    if (state.unresolved && !isAbs) {
      return [{ value: toPosixPath(value) || value, unresolved: true }];
    }
    if (!baseCwd) {
      return [{ value: toPosixPath(value) || value, unresolved: false }];
    }
    if (isAbs) {
      return [{ value: normalizeRelPath(value, baseCwd) || value, unresolved: false }];
    }
    const out = [];
    for (const dir of state.cwds) {
      const anchor = dir || baseCwd;
      const resolved = path.resolve(anchor, value);
      out.push({
        value: normalizeRelPath(resolved, baseCwd) || value,
        unresolved: false,
      });
    }
    if (out.length === 0) {
      const resolved = path.resolve(baseCwd, value);
      out.push({
        value: normalizeRelPath(resolved, baseCwd) || value,
        unresolved: false,
      });
    }
    return out;
  };

  const addWriteValue = (value) => {
    if (!value || seenWrites.has(value)) return;
    seenWrites.add(value);
    result.targets.push(value);
  };
  const addReadValue = (value) => {
    if (!value || seenReads.has(value)) return;
    seenReads.add(value);
    result.readTargets.push(value);
  };

  const recordWrite = (raw, state) => {
    if (typeof raw !== "string" || isIgnoreableOutputTarget(raw)) return;
    for (const normalized of normalizeTargets(raw, state)) {
      if (!normalized || !normalized.value) continue;
      if (normalized.unresolved && !result.unresolvedWrite) {
        result.unresolvedWrite = true;
        result.unresolvedWritePath = normalized.value;
      }
      addWriteValue(normalized.value);
    }
  };

  const recordRead = (raw, state) => {
    if (typeof raw !== "string" || isIgnoreableOutputTarget(raw)) return;
    for (const normalized of normalizeTargets(raw, state)) {
      if (!normalized || !normalized.value) continue;
      addReadValue(normalized.value);
    }
  };

  const transitionDirectoryChange = (commandName, args, input) => {
    const failure = input;
    if (commandName === "popd") {
      if (dirStack.length > 0) {
        const frame = dirStack.pop();
        return { success: frame, failure };
      }
      return {
        success: { cwds: new Set(input.cwds), unresolved: true },
        failure,
      };
    }
    if (commandName === "pushd") {
      dirStack.push(cloneState(input));
    }
    const parsedTarget = parseCdTarget(args);
    const target = parsedTarget.target;
    if (parsedTarget.dynamic || target === null || isDynamicDirectoryTarget(target)) {
      return {
        success: { cwds: new Set(input.cwds), unresolved: true },
        failure,
      };
    }
    let resolvedCwds = new Set();
    let unresolved = false;
    if (path.isAbsolute(target)) {
      resolvedCwds.add(path.normalize(target));
    } else if (input.unresolved) {
      unresolved = true;
      for (const dir of input.cwds) resolvedCwds.add(dir);
    } else if (!baseCwd) {
      unresolved = true;
    } else {
      for (const dir of input.cwds) {
        if (typeof dir !== "string" || !dir) {
          unresolved = true;
          continue;
        }
        resolvedCwds.add(path.resolve(dir, target));
      }
      if (resolvedCwds.size === 0) unresolved = true;
    }
    let success;
    if (unresolved) {
      success = {
        cwds: new Set([...input.cwds, ...resolvedCwds]),
        unresolved: true,
      };
    } else {
      const allExist =
        resolvedCwds.size > 0 &&
        Array.from(resolvedCwds).every((dir) => isExistingDirectory(dir));
      if (allExist) {
        success = { cwds: resolvedCwds, unresolved: false };
      } else {
        // If any resolved directory is missing, `cd` may fail and leave the
        // prior working directories in effect; keep both possibilities.
        success = {
          cwds: new Set([...input.cwds, ...resolvedCwds]),
          unresolved: false,
        };
      }
    }
    return { success, failure };
  };

  for (const unit of units) {
    if (unit.type === "op") {
      const op = unit.value;
      if (op === "(") {
        const subshellInput = inputForPendingOp();
        subshellStack.push({
          chainOk,
          chainFail,
          pendingOp,
          subshellInput,
        });
        chainOk = cloneState(subshellInput);
        chainFail = emptyState();
        pendingOp = null;
        continue;
      }
      if (op === ")") {
        const frame = subshellStack.pop();
        if (frame) {
          const combined = combineChain(
            frame.chainOk,
            frame.chainFail,
            frame.pendingOp,
            frame.subshellInput,
            frame.subshellInput
          );
          chainOk = combined.ok;
          chainFail = combined.fail;
        } else {
          chainOk = { cwds: new Set([baseCwd]), unresolved: false };
          chainFail = emptyState();
        }
        pendingOp = null;
        continue;
      }
      if (op === "&&" || op === "||") {
        pendingOp = op;
        continue;
      }
      // `;`, newline, `&`, and pipeline boundaries resume a fresh list with
      // every path that reached this point.
      chainOk = mergeStates(chainOk, chainFail);
      chainFail = emptyState();
      pendingOp = ";";
      continue;
    }
    const segment = unit.tokens;
    const words = [];
    const redirectTargets = [];
    for (let i = 0; i < segment.length; i += 1) {
      const token = segment[i];
      if (token.type === "redirect") {
        const op = token.op;
        const next = segment[i + 1];
        if (op === "<" || op === "<&" || op === "<<" || op === "<<<") {
          if (next && next.type === "word") i += 1;
          continue;
        }
        if (next && next.type === "word") {
          i += 1;
          const target = next.value;
          // `2>&1` / `>&-` are fd duplications, not file writes.
          if (op === ">&" && (/^&?\d+$/.test(target) || target === "-")) continue;
          if (token.fd !== undefined && target.startsWith("&")) continue;
          if (!isIgnoreableOutputTarget(target)) redirectTargets.push(target);
        }
        continue;
      }
      if (token.type === "word") words.push(token.value);
    }

    const input = inputForPendingOp();
    // Redirections on a simple command run in the directory in effect before
    // `cd`/`pushd` executes.
    for (const target of redirectTargets) recordWrite(target, input);

    const parsed = stripCommandPrefixes(words);
    if (!parsed) {
      const combined = combineChain(chainOk, chainFail, pendingOp, input, input);
      chainOk = combined.ok;
      chainFail = combined.fail;
      pendingOp = null;
      continue;
    }
    const { commandName, args } = parsed;

    if (commandName === "cd" || commandName === "pushd" || commandName === "popd") {
      const transition = transitionDirectoryChange(commandName, args, input);
      const combined = combineChain(
        chainOk,
        chainFail,
        pendingOp,
        transition.success,
        transition.failure
      );
      chainOk = combined.ok;
      chainFail = combined.fail;
      pendingOp = null;
      continue;
    }

    const writeRaw = [];
    const readRaw = [];

    if (FILE_MUTATORS.has(commandName)) {
      const valueFlags = FILE_MUTATOR_VALUE_FLAGS[commandName] || new Set();
      const isCopyLike = commandName === "cp" || commandName === "install";
      const targetDirValues = ["cp", "mv", "ln", "install"].includes(commandName)
        ? collectOptionValues(args, ["-t", "--target-directory"])
        : [];
      writeRaw.push(...targetDirValues);
      let operands = extractOperands(args, valueFlags);
      if (commandName === "chmod" || commandName === "chown") {
        const hasReference = args.some(
          (arg) => arg === "--reference" || arg.startsWith("--reference=")
        );
        if (!hasReference && operands.length > 0) operands = operands.slice(1);
      }
      if (commandName === "install" && installHasDirectoryMode(args)) {
        writeRaw.push(...extractInstallDirectoryOperands(args));
        for (const raw of writeRaw) recordWrite(raw, input);
        const combined = combineChain(chainOk, chainFail, pendingOp, input, input);
        chainOk = combined.ok;
        chainFail = combined.fail;
        pendingOp = null;
        continue;
      }
      if (isCopyLike) {
        if (targetDirValues.length > 0) {
          // `-t <dir>` / `--target-directory=<dir>`: option values are the
          // write destinations; ordinary operands are sources (read targets).
          readRaw.push(...operands);
        } else if (operands.length > 1) {
          // Ordinary cp/install: sources are reads; only the final operand is
          // the write destination.
          readRaw.push(...operands.slice(0, -1));
          writeRaw.push(operands[operands.length - 1]);
        } else {
          writeRaw.push(...operands);
        }
      } else {
        writeRaw.push(...operands);
      }
      for (const raw of writeRaw) recordWrite(raw, input);
      for (const raw of readRaw) recordRead(raw, input);
      const combined = combineChain(chainOk, chainFail, pendingOp, input, input);
      chainOk = combined.ok;
      chainFail = combined.fail;
      pendingOp = null;
      continue;
    }

    if (commandName === "tee") {
      writeRaw.push(...extractOperands(args));
    } else if (commandName === "dd") {
      for (const arg of args) {
        if (arg.startsWith("of=")) {
          const target = arg.slice(3);
          if (!isIgnoreableOutputTarget(target)) writeRaw.push(target);
        }
      }
    } else if (commandName === "sed") {
      writeRaw.push(...extractSedTargets(args));
    } else if (commandName === "perl") {
      writeRaw.push(...extractPerlTargets(args));
    } else if (commandName === "git") {
      writeRaw.push(...extractGitTargets(args));
    } else if (["sh", "bash", "zsh", "dash", "ksh"].includes(commandName)) {
      if (depth < MAX_SHELL_RECURSION_DEPTH) {
        const cIdx = args.indexOf("-c");
        if (cIdx !== -1 && typeof args[cIdx + 1] === "string") {
          const nested = analyzeBashCommandInternal(
            args[cIdx + 1],
            baseCwd,
            new Set(input.cwds),
            input.unresolved,
            depth + 1
          );
          for (const target of nested.targets) addWriteValue(target);
          for (const target of nested.readTargets) addReadValue(target);
          if (nested.unresolvedWrite && !result.unresolvedWrite) {
            result.unresolvedWrite = true;
            result.unresolvedWritePath = nested.unresolvedWritePath;
          }
        }
      }
    } else if (
      ["python", "python3", "python2", "node", "nodejs", "bun", "deno", "ruby"].includes(
        commandName
      )
    ) {
      const code = findInlineCode(commandName, args);
      if (code) writeRaw.push(...extractInlineScriptTargets(code));
    }

    for (const raw of writeRaw) recordWrite(raw, input);
    for (const raw of readRaw) recordRead(raw, input);
    const combined = combineChain(chainOk, chainFail, pendingOp, input, input);
    chainOk = combined.ok;
    chainFail = combined.fail;
    pendingOp = null;
  }

  const endState = mergeStates(chainOk, chainFail);
  result.endUnresolved = endState.unresolved;
  result.endCwd = null;
  for (const dir of endState.cwds) {
    if (typeof dir === "string" && dir) {
      result.endCwd = dir;
      break;
    }
  }
  return result;
}

function analyzeBashWriteTargets(command, cwd = null) {
  const baseCwd = cwd || null;
  return analyzeBashCommandInternal(command, baseCwd, new Set([baseCwd]), false, 0);
}

/**
 * Extract explicit mutating file targets from a shell command string.
 * Pathless validation/build/test commands (npm test, node --test, tsc
 * --noEmit, git status, git diff, pytest, cargo test, ...) return [].
 * Relative targets resolve against the effective working directory after any
 * preceding `cd`/`pushd`/`popd` within the same command.
 */
export function extractBashWriteTargets(command, cwd = null) {
  return analyzeBashWriteTargets(command, cwd).targets;
}

// ---------------------------------------------------------------------------
// Policy evaluation
// ---------------------------------------------------------------------------

function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== "string" || !value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function collectToolPaths(toolInput) {
  const found = [];
  const add = (value) => {
    if (typeof value === "string" && value.trim()) found.push(value.trim());
  };
  const extracted = extractPathsFromToolCall({ input: toolInput }, null);
  for (const value of extracted) add(value);
  for (const key of PATH_KEYS) add(toolInput?.[key]);
  if (Array.isArray(toolInput?.edits)) {
    for (const edit of toolInput.edits) {
      if (!edit || typeof edit !== "object") continue;
      for (const key of PATH_KEYS) add(edit[key]);
    }
  }
  return uniqueStrings(found.map((value) => toPosixPath(value) || value));
}

function checkForbiddenReadPath(rawPath, cwd, scopeConfig) {
  const rel = normalizeRelPath(rawPath, cwd);
  if (!rel) return { allowed: true, path: rel };

  const direct = scopeConfig.checkPath(rawPath, cwd);
  if (!direct.allowed && direct.reason === "forbidden_path") return direct;

  const posixRaw = toPosixPath(rawPath);
  const candidates = uniqueStrings([
    rel,
    posixRaw,
    rel.endsWith("/") ? rel : `${rel}/`,
  ]);
  for (const rule of scopeConfig.forbiddenPaths) {
    const regex = compilePathPattern(rule);
    if (!regex) continue;
    if (candidates.some((candidate) => regex.test(candidate))) {
      return {
        allowed: false,
        path: rel,
        reason: "forbidden_path",
        matchedRule: rule,
      };
    }
  }
  return { allowed: true, path: rel };
}

function isEnvLikePathToken(value) {
  const normalized = String(value || "").replace(/\\/g, "/");
  return /^(?:.*\/)?\.env(?:\.[^/]*)?$/i.test(normalized);
}

function collectEnvReadCandidates(command) {
  if (typeof command !== "string" || !command.trim()) return [];
  const tokens = tokenizeShell(command);
  const found = [];
  for (const token of tokens) {
    if (token.type !== "word") continue;
    const value = token.value.trim();
    if (value && isEnvLikePathToken(value)) found.push(value);
  }
  return uniqueStrings(found);
}

function formatViolationReason(violation) {
  const violationPath = violation?.path || "";
  switch (violation?.reason) {
    case "forbidden_path":
      return `path "${violationPath}" matches forbidden path rule "${violation.matchedRule}" (forbidden_path)`;
    case "outside_allowed_paths":
      return `path "${violationPath}" is outside allowed paths "${violation.matchedRule || ""}" (outside_allowed_paths)`;
    case "outside_workspace":
      return `path "${violationPath}" is outside the workspace (outside_workspace)`;
    case "unresolved_working_directory":
      return `path "${violationPath}" blocked: unresolved working directory before write (unresolved_working_directory)`;
    default:
      return `path "${violationPath}" blocked (${violation?.reason || "disallowed"})`;
  }
}

export function evaluatePreToolUse(payload, policy = {}) {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const safePolicy = policy && typeof policy === "object" ? policy : {};
  const toolName = typeof safePayload.tool_name === "string" ? safePayload.tool_name : "";
  const toolInput =
    safePayload.tool_input && typeof safePayload.tool_input === "object"
      ? safePayload.tool_input
      : {};
  const cwd = safePolicy.cwd || safePayload.cwd || null;
  const normalizedTool = toolName.toLowerCase();

  const scopeConfig = createScopeConfig({
    allowedPaths: safePolicy.allowedPaths,
    forbiddenPaths: safePolicy.forbiddenPaths,
    allowSensitiveFiles: safePolicy.allowSensitiveFiles,
  });

  const allowResult = (paths) => ({
    allow: true,
    toolName,
    paths,
    violation: null,
    reason: null,
  });
  const denyResult = (paths, violation) => ({
    allow: false,
    toolName,
    paths,
    violation,
    reason: formatViolationReason(violation),
    matchedRule: violation?.matchedRule ?? null,
  });

  if (WRITE_TOOLS.has(normalizedTool)) {
    const rawPaths = collectToolPaths(toolInput);
    const checks = rawPaths.map((raw) => scopeConfig.checkPath(raw, cwd));
    const paths = uniqueStrings(checks.map((check) => check.path).filter(Boolean));
    const violation = checks.find((check) => !check.allowed);
    if (violation) return denyResult(paths, violation);
    return allowResult(paths);
  }

  if (READ_TOOLS.has(normalizedTool)) {
    const rawPaths = collectToolPaths(toolInput);
    const checks = rawPaths.map((raw) => checkForbiddenReadPath(raw, cwd, scopeConfig));
    const paths = uniqueStrings(checks.map((check) => check.path).filter(Boolean));
    const violation = checks.find((check) => !check.allowed);
    if (violation) return denyResult(paths, violation);
    return allowResult(paths);
  }

  if (normalizedTool === "bash") {
    const command = typeof toolInput.command === "string" ? toolInput.command : "";
    const analysis = analyzeBashWriteTargets(command, cwd);
    if (analysis.unresolvedWrite && scopeConfig.enforced) {
      return denyResult(uniqueStrings(analysis.targets), {
        allowed: false,
        path: analysis.unresolvedWritePath || "",
        reason: "unresolved_working_directory",
        matchedRule: "cd",
      });
    }
    const writeTargets = analysis.targets;
    const writeChecks = writeTargets.map((target) => scopeConfig.checkPath(target, cwd));
    const paths = writeChecks.map((check) => check.path).filter(Boolean);
    const writeViolation = writeChecks.find((check) => !check.allowed);
    if (writeViolation) return denyResult(uniqueStrings(paths), writeViolation);

    // cp/install source operands are read targets: they are only blocked by
    // forbidden/sensitive path rules, never by allowedPaths.
    for (const rawTarget of analysis.readTargets || []) {
      const readCheck = checkForbiddenReadPath(rawTarget, cwd, scopeConfig);
      if (!readCheck.allowed) {
        return denyResult(uniqueStrings([...paths, readCheck.path]), readCheck);
      }
    }

    for (const candidate of collectEnvReadCandidates(command)) {
      const readCheck = checkForbiddenReadPath(candidate, cwd, scopeConfig);
      if (!readCheck.allowed) {
        return denyResult(uniqueStrings([...paths, readCheck.path]), readCheck);
      }
    }
    return allowResult(uniqueStrings(paths));
  }

  return allowResult([]);
}

// ---------------------------------------------------------------------------
// Audit log + CLI entrypoint
// ---------------------------------------------------------------------------

export function recordHookBlock(auditLogPath, entry = {}) {
  if (typeof auditLogPath !== "string" || !auditLogPath.trim()) return false;
  try {
    const dir = path.dirname(auditLogPath);
    if (dir) fs.mkdirSync(dir, { recursive: true });
    const record = {
      ts: entry?.ts || new Date().toISOString(),
      toolName: entry?.toolName ?? null,
      paths: Array.isArray(entry?.paths)
        ? entry.paths.filter((value) => typeof value === "string")
        : [],
      reason: entry?.reason ?? null,
      matchedRule: entry?.matchedRule ?? null,
    };
    fs.appendFileSync(auditLogPath, `${JSON.stringify(record)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

export function readHookBlocks(auditLogPath) {
  if (typeof auditLogPath !== "string" || !auditLogPath.trim()) return [];
  try {
    if (!fs.existsSync(auditLogPath)) return [];
    const raw = fs.readFileSync(auditLogPath, "utf8");
    const blocks = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) blocks.push(parsed);
      } catch {
        // Ignore malformed trailing/partial lines.
      }
    }
    return blocks;
  } catch {
    return [];
  }
}

function isMainModule() {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    try {
      return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  }
}

function failClosed(detail) {
  try {
    process.stderr.write(
      `[Trihelm Scope Guard] Hook policy/evaluation error (fail-closed): ${detail}\n`
    );
  } catch {
    /* ignore stderr write errors */
  }
  process.exit(2);
}

function runCli() {
  const policyPath = process.argv[2] || process.env.TRIHELM_CC_HOOK_POLICY || "";
  if (!policyPath) failClosed("missing policy path");

  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  } catch (err) {
    failClosed(`unable to read policy "${policyPath}": ${err?.message || err}`);
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    failClosed(`malformed policy "${policyPath}": expected a JSON object`);
  }
  if (typeof policy.cwd !== "string" || policy.cwd.trim().length === 0) {
    failClosed(`malformed policy "${policyPath}": "cwd" must be a non-empty string`);
  }
  if (!Array.isArray(policy.allowedPaths)) {
    failClosed(`malformed policy "${policyPath}": "allowedPaths" must be an array`);
  }
  if (!Array.isArray(policy.forbiddenPaths)) {
    failClosed(`malformed policy "${policyPath}": "forbiddenPaths" must be an array`);
  }
  if (typeof policy.allowSensitiveFiles !== "boolean") {
    failClosed(
      `malformed policy "${policyPath}": "allowSensitiveFiles" must be a boolean`
    );
  }

  let rawInput = "";
  try {
    rawInput = fs.readFileSync(0, "utf8");
  } catch (err) {
    failClosed(`unable to read hook payload: ${err?.message || err}`);
  }

  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch (err) {
    failClosed(`malformed hook payload JSON: ${err?.message || err}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    failClosed("malformed hook payload: expected a JSON object");
  }

  let result;
  try {
    result = evaluatePreToolUse(payload, policy);
  } catch (err) {
    failClosed(`evaluation error: ${err?.message || err}`);
  }

  if (result.allow === true) process.exit(0);

  try {
    recordHookBlock(policy?.auditLogPath, {
      toolName: result.toolName,
      paths: result.paths,
      reason: result.reason,
      matchedRule: result.violation?.matchedRule ?? result.matchedRule ?? null,
    });
  } catch {
    /* audit logging is best-effort */
  }

  try {
    process.stderr.write(`[Trihelm Scope Guard] Blocked ${result.toolName}: ${result.reason}\n`);
  } catch {
    /* ignore stderr write errors */
  }
  // Exit code 2 is Claude Code's official PreToolUse hard-block code; stderr
  // is fed back to Claude so it can self-correct without ending the turn.
  process.exit(2);
}

if (isMainModule()) {
  runCli();
}
