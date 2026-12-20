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
 *    turn. Missing/unreadable policy or malformed stdin fails open (exit 0)
 *    so a transient temp-file issue can never wedge Claude.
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

function extractBashWriteTargetsInternal(command, cwd, depth) {
  if (typeof command !== "string" || !command.trim()) return [];
  const tokens = tokenizeShell(command);

  const segments = [];
  let current = [];
  const flushSegment = () => {
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };
  for (const token of tokens) {
    if (token.type === "op") flushSegment();
    else current.push(token);
  }
  flushSegment();

  const targets = [];

  for (const segment of segments) {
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

    targets.push(...redirectTargets);

    const parsed = stripCommandPrefixes(words);
    if (!parsed) continue;
    const { commandName, args } = parsed;

    if (FILE_MUTATORS.has(commandName)) {
      const valueFlags = FILE_MUTATOR_VALUE_FLAGS[commandName] || new Set();
      if (["cp", "mv", "ln", "install"].includes(commandName)) {
        targets.push(...collectOptionValues(args, ["-t", "--target-directory"]));
      }
      let operands = extractOperands(args, valueFlags);
      if (commandName === "chmod" || commandName === "chown") {
        const hasReference = args.some(
          (arg) => arg === "--reference" || arg.startsWith("--reference=")
        );
        if (!hasReference && operands.length > 0) operands = operands.slice(1);
      }
      if (commandName === "install" && args.includes("-d")) {
        operands = extractOperands(args, new Set(["-m", "-o", "-g"]));
      }
      targets.push(...operands);
      continue;
    }

    if (commandName === "tee") {
      targets.push(...extractOperands(args));
      continue;
    }

    if (commandName === "dd") {
      for (const arg of args) {
        if (arg.startsWith("of=")) {
          const target = arg.slice(3);
          if (!isIgnoreableOutputTarget(target)) targets.push(target);
        }
      }
      continue;
    }

    if (commandName === "sed") {
      targets.push(...extractSedTargets(args));
      continue;
    }

    if (commandName === "perl") {
      targets.push(...extractPerlTargets(args));
      continue;
    }

    if (commandName === "git") {
      targets.push(...extractGitTargets(args));
      continue;
    }

    if (["sh", "bash", "zsh", "dash", "ksh"].includes(commandName)) {
      if (depth < MAX_SHELL_RECURSION_DEPTH) {
        const cIdx = args.indexOf("-c");
        if (cIdx !== -1 && typeof args[cIdx + 1] === "string") {
          targets.push(...extractBashWriteTargetsInternal(args[cIdx + 1], cwd, depth + 1));
        }
      }
      continue;
    }

    if (
      ["python", "python3", "python2", "node", "nodejs", "bun", "deno", "ruby"].includes(
        commandName
      )
    ) {
      const code = findInlineCode(commandName, args);
      if (code) targets.push(...extractInlineScriptTargets(code));
      continue;
    }
  }

  const unique = [];
  const seen = new Set();
  for (const raw of targets) {
    if (isIgnoreableOutputTarget(raw)) continue;
    const value = raw.trim();
    if (!value) continue;
    const normalized = cwd ? normalizeRelPath(value, cwd) || value : toPosixPath(value) || value;
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  return unique;
}

/**
 * Extract explicit mutating file targets from a shell command string.
 * Pathless validation/build/test commands (npm test, node --test, tsc
 * --noEmit, git status, git diff, pytest, cargo test, ...) return [].
 */
export function extractBashWriteTargets(command, cwd = null) {
  return extractBashWriteTargetsInternal(command, cwd, 0);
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
    const writeTargets = extractBashWriteTargets(command, cwd);
    const writeChecks = writeTargets.map((target) => scopeConfig.checkPath(target, cwd));
    const paths = writeChecks.map((check) => check.path).filter(Boolean);
    const writeViolation = writeChecks.find((check) => !check.allowed);
    if (writeViolation) return denyResult(uniqueStrings(paths), writeViolation);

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

function runCli() {
  const policyPath = process.argv[2] || process.env.TRIHELM_CC_HOOK_POLICY || "";
  if (!policyPath) process.exit(0);

  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  } catch {
    // Fail open: a missing/unreadable temp policy file must never wedge Claude.
    process.exit(0);
  }

  let rawInput = "";
  try {
    rawInput = fs.readFileSync(0, "utf8");
  } catch {
    process.exit(0);
  }

  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    process.exit(0);
  }

  let result;
  try {
    result = evaluatePreToolUse(payload, policy);
  } catch {
    process.exit(0);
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
