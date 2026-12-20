import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const WORKTREES_DIR_NAME = ".codex-dsh-worktrees";
const MANIFEST_FILE_NAME = ".manifest.json";
const ENV_FILE_RE = /^\.env(\..+)?$/;
const ENV_TEMPLATE_RE = /^\.env\.(example|sample|template|dist)$/i;

let cachedMergeTreeSupport = null;
const MAX_CHECKPOINTS_PER_WORKTREE = 20;

function git(args, cwd, envExtra = null) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 10 * 1024 * 1024,
    ...(envExtra ? { env: { ...process.env, ...envExtra } } : {}),
  });
}

function tryGit(args, cwd, envExtra = null) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 10 * 1024 * 1024,
    ...(envExtra ? { env: { ...process.env, ...envExtra } } : {}),
  });
  return {
    ok: !res.error && res.status === 0,
    status: typeof res.status === "number" ? res.status : null,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    error: res.error || null,
  };
}

function makeWorktreeAbortError() {
  const err = new Error("Worktree creation aborted");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function makeWorktreeTimeoutError(timeoutMs) {
  const err = new Error(`git command timed out after ${timeoutMs}ms`);
  err.name = "TimeoutError";
  err.code = "ETIMEDOUT";
  return err;
}

/**
 * Async, abortable git runner used by DAG worktree preparation. The synchronous
 * `worktreeCreate` path stays untouched for backwards compatibility.
 */
function gitAsync(args, cwd, { signal, timeoutMs } = {}) {
  if (signal?.aborted) return Promise.reject(makeWorktreeAbortError());
  if (timeoutMs !== undefined && !(Number(timeoutMs) > 0)) {
    return Promise.reject(makeWorktreeTimeoutError(timeoutMs));
  }
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    let child;
    try {
      child = spawn("git", args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: useProcessGroup,
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let timeoutTimer = null;
    let killTimer = null;
    const MAX_BUFFER = 10 * 1024 * 1024;

    const signalChild = (signalName) => {
      if (!child?.pid) return;
      if (useProcessGroup) {
        try {
          process.kill(-child.pid, signalName);
          return;
        } catch {
          // Fall through to a direct kill.
        }
      }
      try {
        child.kill(signalName);
      } catch {
        // Already exited.
      }
    };

    const terminate = () => {
      signalChild("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null;
          signalChild("SIGKILL");
        }, 250);
      }
    };

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    function onAbort() {
      if (settled) return;
      aborted = true;
      terminate();
    }

    if (timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        terminate();
      }, Math.floor(Number(timeoutMs)));
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }

    child.stdout.on("data", (chunk) => {
      if (stdout.length >= MAX_BUFFER) return;
      stdout += chunk.toString();
      if (stdout.length > MAX_BUFFER) stdout = stdout.slice(0, MAX_BUFFER);
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length >= MAX_BUFFER) return;
      stderr += chunk.toString();
      if (stderr.length > MAX_BUFFER) stderr = stderr.slice(0, MAX_BUFFER);
    });
    child.on("error", (err) => {
      settle(reject, err);
    });
    child.on("close", (code) => {
      if (aborted) {
        settle(reject, makeWorktreeAbortError());
        return;
      }
      if (timedOut) {
        settle(reject, makeWorktreeTimeoutError(timeoutMs));
        return;
      }
      if (code !== 0) {
        const detail = (stderr || stdout || "").trim();
        settle(
          reject,
          new Error(
            `git ${args.join(" ")} failed (exit ${code})${detail ? `: ${detail}` : ""}`
          )
        );
        return;
      }
      settle(resolve, stdout);
    });
  });
}

export function supportsGitMergeTree(cwd = process.cwd()) {
  if (cachedMergeTreeSupport !== null) return cachedMergeTreeSupport;
  try {
    const out = git(["--version"], cwd).trim();
    const m = out.match(/git version (\d+)\.(\d+)/i);
    if (!m) {
      cachedMergeTreeSupport = false;
      return false;
    }
    const major = Number(m[1]);
    const minor = Number(m[2]);
    cachedMergeTreeSupport = major > 2 || (major === 2 && minor >= 38);
    return cachedMergeTreeSupport;
  } catch {
    cachedMergeTreeSupport = false;
    return false;
  }
}

export function runGitMergeTree(repoRoot, refA, refB) {
  const res = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "-z", refA, refB], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 10 * 1024 * 1024,
  });

  if (res.error) {
    return { ok: false, error: res.error.message };
  }
  if (res.status === 0) {
    return { ok: true, clean: true, conflictFiles: [] };
  }
  if (res.status === 1) {
    const stdout = res.stdout || "";
    const files = new Set();
    // With -z: token 0 is resulting tree OID, followed by NUL-delimited unquoted conflicted
    // file paths until the first empty token separating paths from informational messages.
    const tokens = stdout.split("\0");
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === "") break;
      files.add(token);
    }
    return {
      ok: true,
      clean: false,
      conflictFiles: Array.from(files).sort(),
    };
  }
  return {
    ok: false,
    error: (res.stderr || res.stdout || `git merge-tree exited with code ${res.status}`).trim(),
  };
}

function resolveGitRepoRoot(repoCwd) {
  const target = repoCwd ? path.resolve(repoCwd) : process.cwd();
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error(`Repository directory does not exist: ${target}`);
  }
  let topLevel;
  try {
    topLevel = git(["rev-parse", "--show-toplevel"], target).trim();
  } catch (err) {
    throw new Error(
      `Not a git repository: ${target} (${err?.stderr?.toString()?.trim() || err.message})`
    );
  }
  return fs.realpathSync(topLevel);
}

function getWorktreesRoot(repoRoot) {
  return path.join(path.dirname(repoRoot), WORKTREES_DIR_NAME);
}

function getManifestPath(worktreesRoot) {
  return path.join(worktreesRoot, MANIFEST_FILE_NAME);
}

function readManifest(worktreesRoot) {
  const p = getManifestPath(worktreesRoot);
  if (!fs.existsSync(p)) return { entries: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return parsed && typeof parsed.entries === "object" ? parsed : { entries: {} };
  } catch {
    return { entries: {} };
  }
}

function writeManifest(worktreesRoot, manifest) {
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const target = getManifestPath(worktreesRoot);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), "utf8");
  fs.renameSync(tmp, target);
}

function sanitizeSlug(name) {
  const slug = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug) {
    throw new Error("`name` must contain at least one alphanumeric character.");
  }
  return slug;
}

function countDirtyFiles(wtPath) {
  if (!fs.existsSync(wtPath)) return 0;
  try {
    const out = git(["status", "--porcelain=v1", "-uall"], wtPath).trim();
    if (!out) return 0;
    return out.split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function parsePorcelainWorktrees(raw) {
  const blocks = raw.trim().split(/\n\n+/).filter(Boolean);
  const items = [];
  for (const block of blocks) {
    const item = {
      path: null,
      head: null,
      branch: null,
      detached: false,
      bare: false,
      prunable: false,
    };
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        item.path = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        item.head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        item.branch = ref.replace(/^refs\/heads\//, "");
      } else if (line === "detached") {
        item.detached = true;
      } else if (line === "bare") {
        item.bare = true;
      } else if (line.startsWith("prunable")) {
        item.prunable = true;
      }
    }
    if (item.path) items.push(item);
  }
  return items;
}

export function worktreeCreate(args) {
  const repoRoot = resolveGitRepoRoot(args?.repoCwd);
  const slug = sanitizeSlug(args?.name);
  const baseRef = args?.baseRef ? String(args.baseRef).trim() : "HEAD";
  // Opt-in: isolated worktrees must not duplicate `.env` secrets unless the
  // caller explicitly asks for it.
  const copyEnv = args?.copyEnv === true;
  const symlinkDirs = Array.isArray(args?.symlinkDirs)
    ? args.symlinkDirs.map((d) => String(d).trim()).filter(Boolean)
    : [];

  const shortId = crypto.randomBytes(2).toString("hex");
  const repoName = path.basename(repoRoot);
  const worktreesRoot = getWorktreesRoot(repoRoot);
  fs.mkdirSync(worktreesRoot, { recursive: true });

  const worktreePath = path.join(worktreesRoot, `${repoName}-${slug}-${shortId}`);
  const branch = `orch/${slug}-${shortId}`;

  git(["worktree", "add", "-b", branch, worktreePath, baseRef], repoRoot);
  const realWorktreePath = fs.realpathSync(worktreePath);

  const copiedEnvFiles = [];
  if (copyEnv) {
    for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!ENV_FILE_RE.test(entry.name) || ENV_TEMPLATE_RE.test(entry.name)) continue;
      const src = path.join(repoRoot, entry.name);
      const dst = path.join(realWorktreePath, entry.name);
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
        copiedEnvFiles.push(entry.name);
      }
    }
  }

  const symlinkedDirs = [];
  const skippedSymlinks = [];
  for (const relDir of symlinkDirs) {
    const cleanRel = relDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!cleanRel || cleanRel.includes("..")) {
      skippedSymlinks.push({ dir: relDir, reason: "Invalid relative directory path" });
      continue;
    }
    const src = path.join(repoRoot, cleanRel);
    const dst = path.join(realWorktreePath, cleanRel);
    if (!fs.existsSync(src)) {
      skippedSymlinks.push({ dir: cleanRel, reason: "Source directory does not exist in main repo" });
      continue;
    }
    if (fs.existsSync(dst)) {
      skippedSymlinks.push({ dir: cleanRel, reason: "Destination already exists in worktree" });
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(src, dst, "dir");
    symlinkedDirs.push(cleanRel);
  }

  const manifest = readManifest(worktreesRoot);
  manifest.entries[realWorktreePath] = {
    repoRoot,
    name: slug,
    branch,
    baseRef,
    createdAt: new Date().toISOString(),
    copiedEnvFiles,
    symlinkedDirs,
  };
  writeManifest(worktreesRoot, manifest);

  return {
    repoRoot,
    worktreePath: realWorktreePath,
    branch,
    baseRef,
    copiedEnvFiles,
    symlinkedDirs,
    skippedSymlinks: skippedSymlinks.length > 0 ? skippedSymlinks : undefined,
    hint: "Pass `worktreePath` as `cwd` to codex_run/dsh_run. Merge changes from the main repo after verification, then call worktree_cleanup.",
  };
}

/**
 * Async variant of `worktreeCreate` for DAG preparation. Runs every git command
 * through an abortable child process, honours an overall deadline, and kills
 * git cleanly (SIGTERM then SIGKILL) on abort/timeout.
 */
export async function worktreeCreateAsync(args, { signal, timeoutMs } = {}) {
  const deadline =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Date.now() + Math.floor(Number(timeoutMs))
      : null;
  const checkAbort = () => {
    if (signal?.aborted) throw makeWorktreeAbortError();
  };
  const runGit = async (gitArgs, cwd) => {
    checkAbort();
    const remaining = deadline === null ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) {
      throw makeWorktreeTimeoutError(timeoutMs);
    }
    return gitAsync(gitArgs, cwd, { signal, timeoutMs: remaining });
  };

  checkAbort();
  const target = args?.repoCwd ? path.resolve(args.repoCwd) : process.cwd();
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error(`Repository directory does not exist: ${target}`);
  }
  let topLevel;
  try {
    topLevel = (await runGit(["rev-parse", "--show-toplevel"], target)).trim();
  } catch (err) {
    if (err?.name === "AbortError" || err?.code === "ABORT_ERR" || err?.code === "ETIMEDOUT") {
      throw err;
    }
    throw new Error(`Not a git repository: ${target} (${err.message})`);
  }
  const repoRoot = fs.realpathSync(topLevel);
  const slug = sanitizeSlug(args?.name);
  const baseRef = args?.baseRef ? String(args.baseRef).trim() : "HEAD";
  // Opt-in: isolated worktrees must not duplicate `.env` secrets unless the
  // caller explicitly asks for it.
  const copyEnv = args?.copyEnv === true;
  const symlinkDirs = Array.isArray(args?.symlinkDirs)
    ? args.symlinkDirs.map((d) => String(d).trim()).filter(Boolean)
    : [];

  const shortId = crypto.randomBytes(2).toString("hex");
  const repoName = path.basename(repoRoot);
  const worktreesRoot = getWorktreesRoot(repoRoot);
  fs.mkdirSync(worktreesRoot, { recursive: true });

  const worktreePath = path.join(worktreesRoot, `${repoName}-${slug}-${shortId}`);
  const branch = `orch/${slug}-${shortId}`;

  await runGit(["worktree", "add", "-b", branch, worktreePath, baseRef], repoRoot);
  checkAbort();
  const realWorktreePath = fs.realpathSync(worktreePath);

  const copiedEnvFiles = [];
  if (copyEnv) {
    for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!ENV_FILE_RE.test(entry.name) || ENV_TEMPLATE_RE.test(entry.name)) continue;
      const src = path.join(repoRoot, entry.name);
      const dst = path.join(realWorktreePath, entry.name);
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
        copiedEnvFiles.push(entry.name);
      }
    }
  }

  const symlinkedDirs = [];
  const skippedSymlinks = [];
  for (const relDir of symlinkDirs) {
    checkAbort();
    const cleanRel = relDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!cleanRel || cleanRel.includes("..")) {
      skippedSymlinks.push({ dir: relDir, reason: "Invalid relative directory path" });
      continue;
    }
    const src = path.join(repoRoot, cleanRel);
    const dst = path.join(realWorktreePath, cleanRel);
    if (!fs.existsSync(src)) {
      skippedSymlinks.push({ dir: cleanRel, reason: "Source directory does not exist in main repo" });
      continue;
    }
    if (fs.existsSync(dst)) {
      skippedSymlinks.push({ dir: cleanRel, reason: "Destination already exists in worktree" });
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(src, dst, "dir");
    symlinkedDirs.push(cleanRel);
  }

  const manifest = readManifest(worktreesRoot);
  manifest.entries[realWorktreePath] = {
    repoRoot,
    name: slug,
    branch,
    baseRef,
    createdAt: new Date().toISOString(),
    copiedEnvFiles,
    symlinkedDirs,
  };
  writeManifest(worktreesRoot, manifest);

  return {
    repoRoot,
    worktreePath: realWorktreePath,
    branch,
    baseRef,
    copiedEnvFiles,
    symlinkedDirs,
    skippedSymlinks: skippedSymlinks.length > 0 ? skippedSymlinks : undefined,
    hint: "Pass `worktreePath` as `cwd` to codex_run/dsh_run. Merge changes from the main repo after verification, then call worktree_cleanup.",
  };
}

function getWorktreeChangedFiles(wtPath, baseRef = "HEAD", mainHead = null) {
  if (!fs.existsSync(wtPath)) return [];
  const files = new Set();

  const compareBase = mainHead || baseRef || "HEAD";
  try {
    const committed = git(["diff", "--name-only", `${compareBase}...HEAD`], wtPath).trim();
    if (committed) {
      for (const line of committed.split("\n")) {
        if (line.trim()) files.add(line.trim());
      }
    }
  } catch {}

  try {
    const raw = git(["status", "--porcelain=v1", "-z", "-uall"], wtPath);
    const entries = raw.split("\0");
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const rel = entry.slice(3).trim();
      if (rel) files.add(rel);
      if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
        i += 1;
      }
    }
  } catch {}

  return Array.from(files).sort();
}

export function worktreeList(args) {
  const repoRoot = resolveGitRepoRoot(args?.repoCwd);
  const worktreesRoot = getWorktreesRoot(repoRoot);
  const manifest = readManifest(worktreesRoot);
  const canMergeTree = supportsGitMergeTree(repoRoot);

  let mainHead = null;
  try {
    mainHead = git(["rev-parse", "HEAD"], repoRoot).trim();
  } catch {}

  const raw = git(["worktree", "list", "--porcelain"], repoRoot);
  const parsed = parsePorcelainWorktrees(raw);

  const worktrees = parsed.map((wt) => {
    const realPath = fs.existsSync(wt.path) ? fs.realpathSync(wt.path) : wt.path;
    const meta = manifest.entries[realPath] || manifest.entries[wt.path] || null;
    const isMain = realPath === repoRoot;
    const isOrchestratorWt =
      !isMain && !wt.bare && (Boolean(meta) || (wt.branch && wt.branch.startsWith("orch/")));
    const dirtyFiles = wt.bare ? 0 : countDirtyFiles(realPath);
    const changedFiles = isOrchestratorWt
      ? getWorktreeChangedFiles(realPath, meta?.baseRef || "HEAD", mainHead)
      : undefined;

    let mergeWithMain;
    if (isOrchestratorWt) {
      if (dirtyFiles > 0) {
        mergeWithMain = { method: "skipped", reason: "worktree_dirty" };
      } else if (!mainHead || !wt.head || wt.head === mainHead) {
        mergeWithMain = { method: "skipped", reason: "no_commits_ahead" };
      } else if (!canMergeTree) {
        mergeWithMain = { method: "skipped", reason: "git_version_unsupported" };
      } else {
        const res = runGitMergeTree(repoRoot, mainHead, wt.head);
        mergeWithMain = res.ok
          ? { method: "git-merge-tree", clean: res.clean, conflictFiles: res.conflictFiles }
          : { method: "skipped", reason: "merge_tree_error", error: res.error };
      }
    }

    return {
      path: realPath,
      branch: wt.branch,
      head: wt.head,
      detached: wt.detached,
      bare: wt.bare,
      prunable: wt.prunable,
      isMain,
      managedByPlugin: Boolean(meta),
      createdAt: meta?.createdAt || null,
      dirtyFiles,
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      ...(mergeWithMain !== undefined ? { mergeWithMain } : {}),
    };
  });

  // Pairwise conflict pre-check across non-main orchestrator worktrees:
  // Mutually exclusive per pair (never runs both checks on the same pair):
  // - Both clean & committed -> git merge-tree (true three-way conflict check)
  // - Either side dirty (or older Git) -> filename overlap check
  const orchWorktrees = worktrees.filter(
    (wt) => !wt.isMain && !wt.bare && Array.isArray(wt.changedFiles)
  );
  const conflictMap = new Map();

  const recordConflict = (file, wtA, wtB, method, reason = null) => {
    // Key by file + method + reason so confirmed git-merge-tree conflicts between clean pairs
    // are never merged with unverified filename-overlap pairs involving dirty worktrees.
    const key = `${file}\0${method}\0${reason || ""}`;
    let entry = conflictMap.get(key);
    if (!entry) {
      entry = {
        file,
        method,
        ...(reason ? { reason } : {}),
        worktrees: new Map(),
      };
      conflictMap.set(key, entry);
    }
    entry.worktrees.set(wtA.path, { branch: wtA.branch, path: wtA.path });
    entry.worktrees.set(wtB.path, { branch: wtB.branch, path: wtB.path });
  };

  for (let i = 0; i < orchWorktrees.length; i += 1) {
    for (let j = i + 1; j < orchWorktrees.length; j += 1) {
      const wtA = orchWorktrees[i];
      const wtB = orchWorktrees[j];

      if (wtA.dirtyFiles === 0 && wtB.dirtyFiles === 0 && wtA.head && wtB.head && canMergeTree) {
        const res = runGitMergeTree(repoRoot, wtA.head, wtB.head);
        if (res.ok) {
          if (!res.clean) {
            for (const file of res.conflictFiles) {
              recordConflict(file, wtA, wtB, "git-merge-tree");
            }
          }
          continue;
        }
      }

      const filesB = new Set(wtB.changedFiles);
      const reason =
        wtA.dirtyFiles > 0 || wtB.dirtyFiles > 0 ? "uncommitted_changes" : "git_version_unsupported";
      for (const file of wtA.changedFiles) {
        if (filesB.has(file)) {
          recordConflict(file, wtA, wtB, "file-overlap", reason);
        }
      }
    }
  }

  const potentialConflicts = Array.from(conflictMap.values())
    .map((entry) => ({
      file: entry.file,
      method: entry.method,
      ...(entry.reason ? { reason: entry.reason } : {}),
      worktrees: Array.from(entry.worktrees.values()),
    }))
    .sort((a, b) => a.file.localeCompare(b.file));

  return {
    repoRoot,
    worktreesRoot,
    worktrees,
    potentialConflicts,
  };
}

export function worktreeCleanup(args) {
  if (!args?.worktreePath || typeof args.worktreePath !== "string") {
    throw new Error("`worktreePath` (string) is required.");
  }

  const repoRoot = resolveGitRepoRoot(args?.repoCwd);
  const worktreesRoot = getWorktreesRoot(repoRoot);
  const deleteBranch = args?.deleteBranch === true;
  const force = args?.force === true;

  const targetResolved = fs.existsSync(args.worktreePath)
    ? fs.realpathSync(args.worktreePath)
    : path.resolve(args.worktreePath);

  if (targetResolved === repoRoot) {
    throw new Error("Refusing to remove the main repository worktree.");
  }

  const raw = git(["worktree", "list", "--porcelain"], repoRoot);
  const listed = parsePorcelainWorktrees(raw);
  const matched = listed.find((wt) => {
    const wtReal = fs.existsSync(wt.path) ? fs.realpathSync(wt.path) : path.resolve(wt.path);
    return wtReal === targetResolved;
  });

  if (!matched) {
    throw new Error(`Worktree is not registered in this repository: ${targetResolved}`);
  }

  const dirtyFiles = countDirtyFiles(targetResolved);
  if (dirtyFiles > 0 && !force) {
    throw new Error(
      `Worktree has ${dirtyFiles} uncommitted/untracked file(s): ${targetResolved}. Commit/stash first or pass force: true.`
    );
  }

  const removeArgs = ["worktree", "remove"];
  if (force) removeArgs.push("--force");
  removeArgs.push(targetResolved);
  git(removeArgs, repoRoot);
  git(["worktree", "prune"], repoRoot);

  let branchDeleted = false;
  let branchWarning = null;
  const branchName = matched.branch;
  if (deleteBranch && branchName) {
    if (!branchName.startsWith("orch/")) {
      branchWarning = `Skipped deleting non-orchestrator branch '${branchName}' (only 'orch/*' branches can be auto-deleted).`;
    } else {
      try {
        git(["branch", force ? "-D" : "-d", branchName], repoRoot);
        branchDeleted = true;
      } catch (err) {
        branchWarning = `Could not delete branch '${branchName}': ${err?.stderr?.toString()?.trim() || err.message}`;
      }
    }
  }

  const manifest = readManifest(worktreesRoot);
  const removedEntry = manifest.entries[targetResolved];
  if (removedEntry && Array.isArray(removedEntry.checkpoints)) {
    // Delete every checkpoint ref recorded for this worktree so no orphan
    // refs/trihelm/checkpoints/... refs leak into the shared repository.
    for (const cp of removedEntry.checkpoints) {
      if (!cp?.ref) continue;
      try {
        git(["update-ref", "-d", cp.ref], repoRoot);
      } catch {}
    }
  }
  if (removedEntry) {
    delete manifest.entries[targetResolved];
    writeManifest(worktreesRoot, manifest);
  }

  return {
    removed: true,
    repoRoot,
    worktreePath: targetResolved,
    branchName,
    branchDeleted,
    branchWarning: branchWarning || undefined,
  };
}

// ---------------------------------------------------------------------------
// Non-polluting git checkpoints, atomic sequential merge, and rollback.
// Checkpoints live under `refs/trihelm/checkpoints/<slug>/<checkpointId>`, so
// they never touch the worktree's index, branch history, or `git stash list`.
// ---------------------------------------------------------------------------

function sanitizeRefSlug(raw, fallback = "worktree") {
  const slug = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 48)
    .replace(/\.lock$/, "");
  return slug || fallback;
}

function resolveRepoRootForWorktree(repoCwd, wtReal) {
  if (repoCwd) return resolveGitRepoRoot(repoCwd);
  const parsed = parsePorcelainWorktrees(git(["worktree", "list", "--porcelain"], wtReal));
  const main = parsed.find((wt) => !wt.bare && wt.path) || parsed.find((wt) => wt.path);
  if (!main?.path) {
    throw new Error(`Unable to resolve repository root from worktree: ${wtReal}`);
  }
  return fs.realpathSync(main.path);
}

function resolveWorktreeContext(args) {
  if (!args?.worktreePath || typeof args.worktreePath !== "string") {
    throw new Error("`worktreePath` (string) is required.");
  }
  if (!fs.existsSync(args.worktreePath)) {
    throw new Error(`Worktree path does not exist: ${args.worktreePath}`);
  }
  const wtReal = fs.realpathSync(args.worktreePath);
  if (!fs.statSync(wtReal).isDirectory()) {
    throw new Error(`Worktree path is not a directory: ${wtReal}`);
  }
  const repoRoot = resolveRepoRootForWorktree(args.repoCwd, wtReal);
  if (wtReal === repoRoot) {
    throw new Error("Refusing to use the main repository worktree; provide a linked worktree path.");
  }
  const listed = parsePorcelainWorktrees(git(["worktree", "list", "--porcelain"], repoRoot));
  const matched = listed.find((wt) => {
    if (!wt.path) return false;
    const p = fs.existsSync(wt.path) ? fs.realpathSync(wt.path) : path.resolve(wt.path);
    return p === wtReal;
  });
  if (!matched) {
    throw new Error(`Worktree is not registered in this repository: ${wtReal}`);
  }
  if (matched.bare) {
    throw new Error(`Worktree is bare and cannot be used: ${wtReal}`);
  }
  return {
    repoRoot,
    worktreePath: wtReal,
    matched,
    worktreesRoot: getWorktreesRoot(repoRoot),
  };
}

/**
 * Captures the FULL working-tree state (HEAD + staged + unstaged + untracked
 * non-ignored files) into a commit object reachable only from
 * `refs/trihelm/checkpoints/...`. The worktree's real index, branch history,
 * and `git stash list` are never mutated.
 */
export function worktreeCheckpoint(args) {
  const { repoRoot, worktreePath, matched, worktreesRoot } = resolveWorktreeContext(args);
  const label = args?.label === undefined || args?.label === null ? "" : String(args.label);
  const headSha = git(["rev-parse", "HEAD"], worktreePath).trim();
  const tmpIndex = path.join(
    worktreesRoot,
    `.checkpoint-index-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  let treeSha;
  let commitSha;
  try {
    let liveIndexPath = null;
    try {
      const rawIndexPath = git(["rev-parse", "--git-path", "index"], worktreePath).trim();
      liveIndexPath = path.isAbsolute(rawIndexPath)
        ? rawIndexPath
        : path.resolve(worktreePath, rawIndexPath);
    } catch {}
    if (liveIndexPath && fs.existsSync(liveIndexPath)) {
      fs.copyFileSync(liveIndexPath, tmpIndex);
    } else {
      git(["read-tree", "HEAD"], worktreePath, { GIT_INDEX_FILE: tmpIndex });
    }
    git(["add", "-A"], worktreePath, { GIT_INDEX_FILE: tmpIndex });
    treeSha = git(["write-tree"], worktreePath, { GIT_INDEX_FILE: tmpIndex }).trim();
    commitSha = git(
      ["commit-tree", treeSha, "-p", headSha, "-m", `trihelm checkpoint: ${label}`],
      worktreePath
    ).trim();
  } finally {
    try {
      fs.rmSync(tmpIndex, { force: true });
    } catch {}
    try {
      fs.rmSync(`${tmpIndex}.lock`, { force: true });
    } catch {}
  }

  const createdAt = new Date().toISOString();
  const checkpointId = `cp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const manifest = readManifest(worktreesRoot);
  let entry = manifest.entries[worktreePath];
  if (!entry) {
    entry = {
      repoRoot,
      name: sanitizeRefSlug(path.basename(worktreePath)),
      branch: matched.branch || null,
      baseRef: "HEAD",
      createdAt,
      copiedEnvFiles: [],
      symlinkedDirs: [],
    };
    manifest.entries[worktreePath] = entry;
  }
  const slug = sanitizeRefSlug(entry.name || path.basename(worktreePath));
  const ref = `refs/trihelm/checkpoints/${slug}/${checkpointId}`;
  git(["update-ref", ref, commitSha], repoRoot);

  const record = { checkpointId, ref, commitSha, headSha, treeSha, label, createdAt };
  const checkpoints = Array.isArray(entry.checkpoints) ? entry.checkpoints.slice() : [];
  checkpoints.push(record);
  const overflow = checkpoints.length - MAX_CHECKPOINTS_PER_WORKTREE;
  if (overflow > 0) {
    const pruned = checkpoints.splice(0, overflow);
    for (const old of pruned) {
      if (!old?.ref) continue;
      try {
        git(["update-ref", "-d", old.ref], repoRoot);
      } catch {}
    }
  }
  entry.checkpoints = checkpoints;
  writeManifest(worktreesRoot, manifest);

  return { checkpointId, ref, commitSha, headSha, worktreePath, label, createdAt };
}

export function worktreeListCheckpoints(args) {
  const { repoRoot, worktreePath, worktreesRoot } = resolveWorktreeContext(args);
  const manifest = readManifest(worktreesRoot);
  const stored = manifest.entries[worktreePath]?.checkpoints;
  const checkpoints = (Array.isArray(stored) ? stored : [])
    .slice()
    .reverse()
    .map((cp) => ({
      checkpointId: cp.checkpointId,
      ref: cp.ref,
      commitSha: cp.commitSha,
      headSha: cp.headSha,
      treeSha: cp.treeSha,
      label: cp.label ?? "",
      createdAt: cp.createdAt,
    }));
  // Expose the metadata as non-enumerable aliases on the array so callers can
  // use either `list.length` or `list.checkpoints` interchangeably.
  Object.defineProperties(checkpoints, {
    checkpoints: { value: checkpoints, enumerable: false },
    worktreePath: { value: worktreePath, enumerable: false },
    repoRoot: { value: repoRoot, enumerable: false },
  });
  return checkpoints;
}

export function worktreeRollback(args) {
  const { repoRoot, worktreePath, worktreesRoot } = resolveWorktreeContext(args);
  const manifest = readManifest(worktreesRoot);
  const stored = manifest.entries[worktreePath]?.checkpoints;
  const all = (Array.isArray(stored) ? stored : []).slice().reverse();
  const requestedId =
    typeof args?.checkpointId === "string" && args.checkpointId.trim()
      ? args.checkpointId.trim()
      : null;
  const cp = requestedId ? all.find((c) => c.checkpointId === requestedId) : all[0];
  if (!cp) {
    throw new Error(
      requestedId
        ? `Checkpoint not found for worktree: ${requestedId}`
        : `No checkpoints recorded for worktree: ${worktreePath}`
    );
  }
  try {
    git(["rev-parse", "--verify", `${cp.ref}^{commit}`], repoRoot);
  } catch (err) {
    throw new Error(
      `Checkpoint ref is missing or invalid (${cp.ref}): ${
        err?.stderr?.toString()?.trim() || err.message
      }`
    );
  }
  try {
    git(["rev-parse", "--verify", `${cp.treeSha}^{tree}`], repoRoot);
  } catch (err) {
    throw new Error(
      `Checkpoint tree object is missing (${cp.treeSha}): ${
        err?.stderr?.toString()?.trim() || err.message
      }`
    );
  }

  // 1) Restore HEAD commit, 2) remove files created after the checkpoint,
  // 3) restore the exact recorded snapshot into the working tree while
  //    keeping HEAD at the checkpoint's original commit (no new commit).
  git(["reset", "--hard", cp.headSha], worktreePath);
  git(["clean", "-fd"], worktreePath);
  git(["read-tree", "--reset", "-u", cp.treeSha], worktreePath);
  git(["reset", "--mixed", cp.headSha], worktreePath);

  return {
    rolledBack: true,
    worktreePath,
    checkpointId: cp.checkpointId,
    headSha: cp.headSha,
    restoredTreeSha: cp.treeSha,
  };
}

function runVerifyCommand(command, cwd, timeoutMs) {
  const timeout =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.floor(Number(timeoutMs))
      : 300_000;
  const res = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout,
    maxBuffer: 10 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const combined = `${res.stdout || ""}${res.stderr || ""}`.trim();
  const outputTail = combined.length > 4000 ? combined.slice(-4000) : combined;
  const timedOut = Boolean(
    res.error && (res.error.code === "ETIMEDOUT" || (res.signal && res.status === null))
  );
  return {
    ok: !res.error && res.status === 0,
    exitCode: typeof res.status === "number" ? res.status : null,
    timedOut,
    outputTail,
  };
}

/**
 * Atomically merges registered worktrees into the target branch in sequence.
 * Clean branches (verified via git merge-tree against baseHead) are merged
 * first; conflicting branches are attempted last. Conflict/verify failures
 * return a structured `{ ok: false, ... }` outcome instead of throwing.
 */
export function worktreeMerge(args) {
  const worktreePaths = args?.worktreePaths;
  const strategy =
    args?.strategy === undefined || args?.strategy === null ? "merge" : String(args.strategy);
  const verifyMode =
    args?.verifyMode === undefined || args?.verifyMode === null
      ? "each"
      : String(args.verifyMode);
  const verifyCommand =
    typeof args?.verifyCommand === "string" && args.verifyCommand.trim()
      ? args.verifyCommand
      : null;
  const autoRollbackOnFailure = args?.autoRollbackOnFailure !== false;
  const cleanupAfterMerge = args?.cleanupAfterMerge === true;
  const verifyTimeoutMs = args?.verifyTimeoutMs ?? 300_000;
  const targetBranchArg =
    typeof args?.targetBranch === "string" && args.targetBranch.trim()
      ? args.targetBranch.trim()
      : null;

  if (!Array.isArray(worktreePaths) || worktreePaths.length === 0) {
    throw new Error("`worktreePaths` must be a non-empty array of registered worktree paths.");
  }
  if (strategy !== "merge" && strategy !== "squash") {
    throw new Error(`Invalid merge strategy: ${strategy} (expected "merge" or "squash").`);
  }
  if (verifyMode !== "each" && verifyMode !== "final") {
    throw new Error(`Invalid verifyMode: ${verifyMode} (expected "each" or "final").`);
  }

  const repoRoot = resolveGitRepoRoot(args?.repoCwd);
  const dirtyTarget = countDirtyFiles(repoRoot);
  if (dirtyTarget > 0) {
    throw new Error(
      `Refusing to merge into a dirty working tree: main repository has ${dirtyTarget} uncommitted/untracked file(s): ${repoRoot}. Commit or stash them first.`
    );
  }

  if (targetBranchArg) {
    let currentBranch = null;
    try {
      currentBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot).trim();
    } catch {}
    if (currentBranch !== targetBranchArg) {
      git(["checkout", targetBranchArg], repoRoot);
      const dirtyAfterCheckout = countDirtyFiles(repoRoot);
      if (dirtyAfterCheckout > 0) {
        throw new Error(
          `Refusing to merge into a dirty working tree after checkout: ${dirtyAfterCheckout} uncommitted/untracked file(s): ${repoRoot}`
        );
      }
    }
  }

  let resolvedTargetBranch = targetBranchArg;
  if (!resolvedTargetBranch) {
    try {
      const cur = git(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot).trim();
      if (cur && cur !== "HEAD") resolvedTargetBranch = cur;
    } catch {}
  }
  const baseHead = git(["rev-parse", "HEAD"], repoRoot).trim();
  const listed = parsePorcelainWorktrees(git(["worktree", "list", "--porcelain"], repoRoot));

  const worktrees = [];
  for (const rawPath of worktreePaths) {
    if (!rawPath || typeof rawPath !== "string") {
      throw new Error("Each entry in `worktreePaths` must be a non-empty string.");
    }
    if (!fs.existsSync(rawPath)) {
      throw new Error(`Worktree path does not exist: ${rawPath}`);
    }
    const wtReal = fs.realpathSync(rawPath);
    if (wtReal === repoRoot) {
      throw new Error(`Refusing to merge the main repository worktree: ${wtReal}`);
    }
    const matched = listed.find((wt) => {
      if (!wt.path) return false;
      const p = fs.existsSync(wt.path) ? fs.realpathSync(wt.path) : path.resolve(wt.path);
      return p === wtReal;
    });
    if (!matched || matched.bare) {
      throw new Error(`Worktree is not a registered linked worktree of this repository: ${wtReal}`);
    }
    if (!matched.branch || matched.detached) {
      throw new Error(`Worktree has no checked-out branch (detached HEAD): ${wtReal}`);
    }
    const dirtyFiles = countDirtyFiles(wtReal);
    if (dirtyFiles > 0) {
      throw new Error(
        `Worktree has ${dirtyFiles} uncommitted/untracked file(s) (${matched.branch}): ${wtReal}. Commit changes in the worktree first so uncommitted edits are not silently lost.`
      );
    }
    worktrees.push({ worktreePath: wtReal, branch: matched.branch, head: matched.head });
  }

  // Order clean branches first, conflicting branches last, preserving caller
  // order within each group.
  const canMergeTree = supportsGitMergeTree(repoRoot);
  const cleanGroup = [];
  const conflictGroup = [];
  for (const wt of worktrees) {
    let conflicting = false;
    if (canMergeTree) {
      const ref = wt.head || `refs/heads/${wt.branch}`;
      const res = runGitMergeTree(repoRoot, baseHead, ref);
      if (res.ok && res.clean === false) conflicting = true;
    }
    (conflicting ? conflictGroup : cleanGroup).push(wt);
  }
  const ordered = [...cleanGroup, ...conflictGroup];

  const merged = [];
  const skipped = [];
  const verifyRuns = [];
  let finalVerifyResult = null;

  const rollbackToBase = () => {
    try {
      git(["merge", "--abort"], repoRoot);
    } catch {}
    let rolledBack = true;
    try {
      git(["reset", "--hard", baseHead], repoRoot);
    } catch {
      rolledBack = false;
    }
    try {
      git(["clean", "-fd"], repoRoot);
    } catch {
      rolledBack = false;
    }
    return rolledBack;
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const wt = ordered[i];
    let aheadCount = null;
    try {
      aheadCount = Number(
        git(["rev-list", "--count", `HEAD..refs/heads/${wt.branch}`], repoRoot).trim()
      );
      if (!Number.isFinite(aheadCount)) aheadCount = null;
    } catch {}
    if (aheadCount === 0) {
      skipped.push({
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        status: "skipped_no_commits",
      });
      continue;
    }

    let mergeErrorMessage = null;
    if (strategy === "merge") {
      try {
        git(["merge", "--no-ff", "--no-edit", wt.branch], repoRoot);
      } catch (err) {
        mergeErrorMessage = err?.stderr?.toString()?.trim() || err.message;
      }
    } else {
      try {
        git(["merge", "--squash", wt.branch], repoRoot);
        git(["commit", "-m", `Merge ${wt.branch} (squash)`], repoRoot);
      } catch (err) {
        mergeErrorMessage = err?.stderr?.toString()?.trim() || err.message;
      }
    }

    const remaining = ordered.slice(i + 1).map((w) => ({
      worktreePath: w.worktreePath,
      branch: w.branch,
    }));

    if (mergeErrorMessage !== null) {
      let conflictFiles = [];
      try {
        conflictFiles = git(["diff", "--name-only", "--diff-filter=U"], repoRoot)
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
      } catch {}
      try {
        git(["merge", "--abort"], repoRoot);
      } catch {}
      const rolledBack = autoRollbackOnFailure ? rollbackToBase() : false;
      return {
        ok: false,
        failedAt: wt.worktreePath,
        failedBranch: wt.branch,
        reason: "merge_conflict",
        conflictFiles,
        error: mergeErrorMessage.slice(0, 2000),
        rolledBack,
        baseHead,
        merged,
        skipped,
        remaining,
        verifyResult: null,
      };
    }

    const commitSha = git(["rev-parse", "HEAD"], repoRoot).trim();
    merged.push({
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      status: "merged",
      strategy,
      commitSha,
    });

    if (verifyCommand && verifyMode === "each") {
      const v = runVerifyCommand(verifyCommand, repoRoot, verifyTimeoutMs);
      verifyRuns.push({
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        ok: v.ok,
        exitCode: v.exitCode,
        timedOut: v.timedOut,
        outputTail: v.outputTail,
      });
      if (!v.ok) {
        const rolledBack = autoRollbackOnFailure ? rollbackToBase() : false;
        return {
          ok: false,
          failedAt: wt.worktreePath,
          failedBranch: wt.branch,
          reason: "verify_failed",
          verifyExitCode: v.exitCode,
          verifyTimedOut: v.timedOut,
          verifyOutputTail: v.outputTail,
          rolledBack,
          baseHead,
          merged,
          skipped,
          remaining,
          verifyResult: {
            mode: "each",
            ok: false,
            runs: verifyRuns.map((r) => ({ ...r })),
          },
        };
      }
    }
  }

  if (verifyCommand && verifyMode === "final" && merged.length > 0) {
    const v = runVerifyCommand(verifyCommand, repoRoot, verifyTimeoutMs);
    finalVerifyResult = {
      mode: "final",
      ok: v.ok,
      exitCode: v.exitCode,
      timedOut: v.timedOut,
      outputTail: v.outputTail,
    };
    if (!v.ok) {
      const rolledBack = autoRollbackOnFailure ? rollbackToBase() : false;
      return {
        ok: false,
        failedAt: null,
        reason: "verify_failed",
        verifyExitCode: v.exitCode,
        verifyTimedOut: v.timedOut,
        verifyOutputTail: v.outputTail,
        rolledBack,
        baseHead,
        merged,
        skipped,
        remaining: [],
        verifyResult: finalVerifyResult,
      };
    }
  }

  const cleanedUp = [];
  if (cleanupAfterMerge) {
    for (const entry of merged) {
      cleanedUp.push(
        worktreeCleanup({
          repoCwd: repoRoot,
          worktreePath: entry.worktreePath,
          deleteBranch: true,
        })
      );
    }
  }

  const finalHead = git(["rev-parse", "HEAD"], repoRoot).trim();
  let verifyResult = null;
  if (verifyCommand) {
    if (verifyMode === "each") {
      verifyResult = { mode: "each", ok: true, runs: verifyRuns.map((r) => ({ ...r })) };
    } else if (finalVerifyResult) {
      verifyResult = finalVerifyResult;
    } else {
      verifyResult = {
        mode: "final",
        ok: true,
        skipped: true,
        exitCode: null,
        timedOut: false,
        outputTail: "",
      };
    }
  }

  return {
    ok: true,
    repoRoot,
    targetBranch: resolvedTargetBranch,
    baseHead,
    finalHead,
    strategy,
    merged,
    skipped,
    cleanedUp,
    verifyResult,
  };
}
