import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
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

function sleepSync(ms) {
  try {
    const arr = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(arr, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function isProcessProvablyDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

const RECLAIM_MUTEX_STALE_MS = 30_000;
const WORKTREE_LOCK_STALE_MS = 5000;

/**
 * Serializes stale-lock reclamation/release with a companion exclusive mutex
 * (`<lock>.reclaim`). The companion mutex itself is auto-reclaimed only when
 * its owner PID is provably dead (`ESRCH`) or it is older than 30s, and the
 * acquirer always unlinks it in `finally` (verifying dev/ino + token).
 */
function acquireReclaimMutex(lockPath, { timeoutMs = 250, pollMs = 10 } = {}) {
  const reclaimPath = `${lockPath}.reclaim`;
  const token = `${process.pid}-${crypto.randomUUID()}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(reclaimPath, "wx", 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }),
          "utf8"
        );
      } catch (err) {
        try {
          fs.unlinkSync(reclaimPath);
        } catch {}
        throw err;
      } finally {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      fd = null;
      let stat = null;
      try {
        stat = fs.statSync(reclaimPath);
      } catch {}
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (stat) {
            const cur = fs.statSync(reclaimPath);
            if (cur.dev !== stat.dev || cur.ino !== stat.ino) return;
          }
          let parsed = null;
          try {
            parsed = JSON.parse(fs.readFileSync(reclaimPath, "utf8"));
          } catch {}
          if (parsed && typeof parsed === "object" && parsed.token !== token) return;
          fs.unlinkSync(reclaimPath);
        } catch {}
      };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (err?.code !== "EEXIST") return null;
      let reclaimable = false;
      try {
        const st = fs.statSync(reclaimPath);
        let parsed = null;
        try {
          parsed = JSON.parse(fs.readFileSync(reclaimPath, "utf8"));
        } catch {}
        if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          reclaimable =
            isProcessProvablyDead(parsed.pid) ||
            Date.now() - st.mtimeMs > RECLAIM_MUTEX_STALE_MS;
        } else {
          reclaimable = Date.now() - st.mtimeMs > RECLAIM_MUTEX_STALE_MS;
        }
      } catch (e) {
        if (e?.code === "ENOENT") continue;
      }
      if (reclaimable) {
        try {
          fs.unlinkSync(reclaimPath);
        } catch {}
        continue;
      }
      if (Date.now() >= deadline) return null;
      sleepSync(pollMs);
    }
  }
}

function inspectWorktreeLock(lockPath) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (err) {
    return { status: err?.code === "ENOENT" ? "gone" : "active" };
  }
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    return { status: err?.code === "ENOENT" ? "gone" : "active" };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {}
  const hasPid =
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Number.isInteger(parsed.pid) &&
    parsed.pid > 0;
  const stale = hasPid
    ? isProcessProvablyDead(parsed.pid)
    : Date.now() - stat.mtimeMs > WORKTREE_LOCK_STALE_MS;
  return {
    status: stale ? "stale" : "active",
    dev: stat.dev,
    ino: stat.ino,
  };
}

function tryReclaimWorktreeLock(lockPath) {
  const quick = inspectWorktreeLock(lockPath);
  if (quick.status === "gone") return "gone";
  if (quick.status !== "stale") return "active";
  const releaseMutex = acquireReclaimMutex(lockPath);
  if (!releaseMutex) return "active";
  try {
    const current = inspectWorktreeLock(lockPath);
    if (current.status === "gone") return "gone";
    if (current.status !== "stale") return "active";
    if (current.dev !== quick.dev || current.ino !== quick.ino) return "active";
    try {
      const latest = fs.statSync(lockPath);
      if (latest.dev !== current.dev || latest.ino !== current.ino) return "active";
      fs.unlinkSync(lockPath);
      return "removed";
    } catch (err) {
      return err?.code === "ENOENT" ? "gone" : "active";
    }
  } finally {
    releaseMutex();
  }
}

/**
 * Ownership-safe cross-process lockfile: created with O_EXCL ("wx"), records
 * PID + unique token, never reclaims a lock whose PID is still alive, and
 * verifies dev/ino + token before unlinking on release.
 */
function acquireFileLock(lockPath, { timeoutMs = 5000, pollMs = 25 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = `${process.pid}-${crypto.randomUUID()}`;
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    createdAt: new Date().toISOString(),
  });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, payload, "utf8");
      fs.closeSync(fd);
      fd = null;
      let dev = null;
      let ino = null;
      try {
        const st = fs.statSync(lockPath);
        dev = st.dev;
        ino = st.ino;
      } catch {}
      return {
        lockPath,
        token,
        dev,
        ino,
        release() {
          const releaseMutex = acquireReclaimMutex(lockPath);
          try {
            try {
              const st = fs.statSync(lockPath);
              if (dev !== null && st.dev !== dev) return;
              if (ino !== null && st.ino !== ino) return;
              const raw = fs.readFileSync(lockPath, "utf8");
              const parsed = JSON.parse(raw);
              if (parsed?.token !== token) return;
              fs.unlinkSync(lockPath);
            } catch {}
          } finally {
            if (releaseMutex) releaseMutex();
          }
        },
      };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (err?.code !== "EEXIST") throw err;
      const reclaimed = tryReclaimWorktreeLock(lockPath);
      if (reclaimed === "removed" || reclaimed === "gone") continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock: ${lockPath}`);
      }
      sleepSync(pollMs);
    }
  }
}

function withFileLock(lockPath, fn, opts = {}) {
  const lock = acquireFileLock(lockPath, opts);
  try {
    return fn(lock);
  } finally {
    lock.release();
  }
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
  const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), "utf8");
    fs.renameSync(tmp, target);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
}

function updateManifest(worktreesRoot, mutator) {
  const lockPath = `${getManifestPath(worktreesRoot)}.lock`;
  return withFileLock(lockPath, () => {
    const manifest = readManifest(worktreesRoot);
    const result = mutator(manifest);
    writeManifest(worktreesRoot, manifest);
    return result;
  });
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

/**
 * Strict cleanliness check for destructive operations. Any git failure,
 * buffer overflow, or inaccessible path throws instead of silently reporting
 * a clean tree.
 */
function assertWorktreeCleanStrict(cwd, label) {
  if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    const err = new Error(`${label}: directory does not exist or is inaccessible: ${cwd}`);
    err.strictCheckFailed = true;
    throw err;
  }
  const res = tryGit(["status", "--porcelain=v1", "-z", "-uall"], cwd);
  if (!res.ok) {
    const detail = (
      res.stderr ||
      res.stdout ||
      res.error?.message ||
      `git exited with status ${res.status}`
    ).trim();
    const err = new Error(
      `Failed to verify working tree cleanliness for ${label} (${cwd}): ${detail || "git status failed"}`
    );
    err.strictCheckFailed = true;
    throw err;
  }
  const tokens = res.stdout.split("\0").filter((t) => t.length > 0);
  let dirtyCount = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    dirtyCount += 1;
    const status = entry.slice(0, 2);
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      i += 1;
    }
  }
  if (dirtyCount > 0) {
    const err = new Error(`${label} has ${dirtyCount} uncommitted/untracked file(s): ${cwd}`);
    err.dirtyCount = dirtyCount;
    throw err;
  }
  return 0;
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

  updateManifest(worktreesRoot, (manifest) => {
    manifest.entries[realWorktreePath] = {
      repoRoot,
      name: slug,
      branch,
      baseRef,
      createdAt: new Date().toISOString(),
      copiedEnvFiles,
      symlinkedDirs,
    };
  });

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

  updateManifest(worktreesRoot, (manifest) => {
    manifest.entries[realWorktreePath] = {
      repoRoot,
      name: slug,
      branch,
      baseRef,
      createdAt: new Date().toISOString(),
      copiedEnvFiles,
      symlinkedDirs,
    };
  });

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

  updateManifest(worktreesRoot, (manifest) => {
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
      const slug = sanitizeRefSlug(
        removedEntry.name || path.basename(targetResolved)
      );
      try {
        const recoveryRefs = git(
          ["for-each-ref", "--format=%(refname)", `refs/trihelm/recovery/${slug}`],
          repoRoot
        )
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        for (const ref of recoveryRefs) {
          try {
            git(["update-ref", "-d", ref], repoRoot);
          } catch {}
        }
      } catch {}
      delete manifest.entries[targetResolved];
    }
  });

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

function resolveCurrentBranchState(worktreePath) {
  try {
    const branch = git(["symbolic-ref", "--short", "HEAD"], worktreePath).trim();
    if (branch) return { branch, detached: false };
  } catch {}
  return { branch: null, detached: true };
}

/**
 * Captures two trees from a worktree without mutating its real index:
 * - `stagedTreeSha`: the live staged index tree (what `git commit` would record)
 * - `workTreeSha`: staged + unstaged + untracked non-ignored files (using a
 *   private temporary index directory outside the worktree).
 */
function captureCheckpointTrees(worktreePath, headSha) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trihelm-cp-"));
  const tmpIndex = path.join(tmpDir, "index");
  try {
    let liveIndexPath = null;
    try {
      const rawIndexPath = git(["rev-parse", "--git-path", "index"], worktreePath).trim();
      liveIndexPath = path.isAbsolute(rawIndexPath)
        ? rawIndexPath
        : path.resolve(worktreePath, rawIndexPath);
    } catch {}
    const hasLiveIndex = Boolean(liveIndexPath && fs.existsSync(liveIndexPath));
    let stagedTreeSha;
    if (hasLiveIndex) {
      try {
        stagedTreeSha = git(["write-tree"], worktreePath).trim();
      } catch (err) {
        const detail =
          err?.stderr?.toString()?.trim() || err?.message || String(err);
        throw new Error(
          `Unable to capture staged index tree in worktree ${worktreePath}: git write-tree failed (${detail}). Resolve unmerged index entries first.`
        );
      }
      // Populate the temporary index from the exact staged tree rather than
      // copying the live index file: copyFileSync gives tmpIndex a newer mtime
      // than recently edited files, which can defeat Git's racy-git stat check
      // for same-size, same-second edits.
      git(["read-tree", stagedTreeSha], worktreePath, { GIT_INDEX_FILE: tmpIndex });
    } else {
      stagedTreeSha = git(["rev-parse", `${headSha}^{tree}`], worktreePath).trim();
      git(["read-tree", "HEAD"], worktreePath, { GIT_INDEX_FILE: tmpIndex });
    }
    git(["add", "-A"], worktreePath, { GIT_INDEX_FILE: tmpIndex });
    const workTreeSha = git(["write-tree"], worktreePath, { GIT_INDEX_FILE: tmpIndex }).trim();
    return { stagedTreeSha, workTreeSha };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

function createRecoverySnapshot({ repoRoot, worktreePath, slug, label }) {
  let headSha = null;
  try {
    headSha = git(["rev-parse", "HEAD"], worktreePath).trim();
  } catch {
    return null;
  }
  let trees;
  try {
    trees = captureCheckpointTrees(worktreePath, headSha);
  } catch {
    return null;
  }
  const { branch, detached } = resolveCurrentBranchState(worktreePath);
  const recoveryId = `rec-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const meta = {
    recoveryId,
    headSha,
    stagedTreeSha: trees.stagedTreeSha,
    workTreeSha: trees.workTreeSha,
    branch,
    detached,
    label,
  };
  const stagedCommitSha = git(
    [
      "commit-tree",
      trees.stagedTreeSha,
      "-p",
      headSha,
      "-m",
      `trihelm recovery staged: ${label}`,
    ],
    worktreePath
  ).trim();
  const commitSha = git(
    [
      "commit-tree",
      trees.workTreeSha,
      "-p",
      headSha,
      "-p",
      stagedCommitSha,
      "-m",
      `trihelm recovery: ${label}\n\nTrihelm-Recovery: ${JSON.stringify(meta)}`,
    ],
    worktreePath
  ).trim();
  const ref = `refs/trihelm/recovery/${slug}/${recoveryId}`;
  git(["update-ref", ref, commitSha], repoRoot);
  return { ref, commitSha, headSha };
}

/**
 * Captures the FULL working-tree state (HEAD + staged + unstaged + untracked
 * non-ignored files) into a commit object reachable only from
 * `refs/trihelm/checkpoints/...`. The worktree's real index, branch history,
 * and `git stash list` are never mutated. The staged index tree is preserved
 * separately (as the checkpoint commit's second parent) so rollback restores
 * both the staged index and the working tree exactly.
 */
export function worktreeCheckpoint(args) {
  const { repoRoot, worktreePath, matched, worktreesRoot } = resolveWorktreeContext(args);
  const label = args?.label === undefined || args?.label === null ? "" : String(args.label);
  const headSha = git(["rev-parse", "HEAD"], worktreePath).trim();
  const branchState = resolveCurrentBranchState(worktreePath);
  const branch = branchState.branch ?? (matched.branch || null);
  const detached = branchState.detached;
  const { stagedTreeSha, workTreeSha } = captureCheckpointTrees(worktreePath, headSha);

  const createdAt = new Date().toISOString();
  const checkpointId = `cp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const meta = {
    checkpointId,
    headSha,
    stagedTreeSha,
    workTreeSha,
    branch,
    detached,
    label,
  };
  // Pin the staged tree as a second parent commit so git GC never prunes it.
  const stagedCommitSha = git(
    [
      "commit-tree",
      stagedTreeSha,
      "-p",
      headSha,
      "-m",
      `trihelm checkpoint staged: ${label}`,
    ],
    worktreePath
  ).trim();
  const commitSha = git(
    [
      "commit-tree",
      workTreeSha,
      "-p",
      headSha,
      "-p",
      stagedCommitSha,
      "-m",
      `trihelm checkpoint: ${label}\n\nTrihelm-Checkpoint: ${JSON.stringify(meta)}`,
    ],
    worktreePath
  ).trim();

  fs.mkdirSync(worktreesRoot, { recursive: true });
  const stored = updateManifest(worktreesRoot, (manifest) => {
    let entry = manifest.entries[worktreePath];
    if (!entry) {
      entry = {
        repoRoot,
        name: sanitizeRefSlug(path.basename(worktreePath)),
        branch,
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

    const record = {
      checkpointId,
      ref,
      commitSha,
      stagedCommitSha,
      headSha,
      treeSha: workTreeSha,
      workTreeSha,
      stagedTreeSha,
      branch,
      detached,
      label,
      createdAt,
    };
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
    return { ref };
  });

  return {
    checkpointId,
    ref: stored.ref,
    commitSha,
    headSha,
    treeSha: workTreeSha,
    stagedTreeSha,
    branch,
    detached,
    worktreePath,
    label,
    createdAt,
  };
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
      workTreeSha: cp.workTreeSha ?? cp.treeSha,
      stagedTreeSha: cp.stagedTreeSha ?? null,
      branch: cp.branch ?? null,
      detached: cp.detached === true,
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
  const wtLockHash = crypto
    .createHash("sha256")
    .update(worktreePath)
    .digest("hex")
    .slice(0, 16);
  const lockPath = path.join(worktreesRoot, `.wt-${wtLockHash}.lock`);

  return withFileLock(lockPath, () => {
    const manifest = readManifest(worktreesRoot);
    const entry = manifest.entries[worktreePath];
    const stored = entry?.checkpoints;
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

    // Verify branch / detached identity BEFORE any destructive git operation.
    if (cp.branch !== undefined || cp.detached !== undefined) {
      const current = resolveCurrentBranchState(worktreePath);
      const recordedDetached = cp.detached === true;
      if (recordedDetached) {
        if (!current.detached) {
          throw new Error(
            `Branch mismatch: checkpoint was created on detached HEAD but worktree is currently on '${current.branch}'`
          );
        }
      } else if (cp.branch !== null && cp.branch !== undefined) {
        if (current.detached) {
          throw new Error(
            `Branch mismatch: checkpoint was created on '${cp.branch}' but worktree is currently detached`
          );
        }
        if (current.branch !== cp.branch) {
          throw new Error(
            `Branch mismatch: checkpoint was created on '${cp.branch}' but worktree is currently on '${current.branch}'`
          );
        }
      }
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
    const workTreeSha = cp.workTreeSha || cp.treeSha;
    try {
      git(["rev-parse", "--verify", `${workTreeSha}^{tree}`], repoRoot);
    } catch (err) {
      throw new Error(
        `Checkpoint tree object is missing (${workTreeSha}): ${
          err?.stderr?.toString()?.trim() || err.message
        }`
      );
    }
    let stagedTreeSha = cp.stagedTreeSha || null;
    if (stagedTreeSha) {
      try {
        git(["rev-parse", "--verify", `${stagedTreeSha}^{tree}`], repoRoot);
      } catch (err) {
        throw new Error(
          `Checkpoint staged tree object is missing (${stagedTreeSha}): ${
            err?.stderr?.toString()?.trim() || err.message
          }`
        );
      }
    } else {
      // Legacy checkpoints restored index to HEAD tree via `reset --mixed`.
      try {
        stagedTreeSha = git(["rev-parse", `${cp.headSha}^{tree}`], repoRoot).trim();
      } catch {
        stagedTreeSha = workTreeSha;
      }
    }

    // Capture a recovery snapshot ref before destructive reset so nothing is
    // ever irrecoverably destroyed.
    let recovery = null;
    try {
      const slug = sanitizeRefSlug(entry?.name || path.basename(worktreePath));
      recovery = createRecoverySnapshot({
        repoRoot,
        worktreePath,
        slug,
        label: `pre-rollback ${cp.checkpointId}`,
      });
    } catch {}

    // 1) Restore HEAD commit, 2) remove files created after the checkpoint,
    // 3) restore the exact recorded worktree snapshot (working tree + index),
    // 4) restore the recorded staged index without touching the working tree.
    git(["reset", "--hard", cp.headSha], worktreePath);
    git(["clean", "-fd"], worktreePath);
    git(["read-tree", "--reset", "-u", workTreeSha], worktreePath);
    git(["read-tree", stagedTreeSha], worktreePath);

    return {
      rolledBack: true,
      worktreePath,
      checkpointId: cp.checkpointId,
      headSha: cp.headSha,
      restoredTreeSha: cp.treeSha,
      stagedTreeSha,
      ...(recovery ? { recoveryRef: recovery.ref } : {}),
    };
  });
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

function removeGitPath(repoRoot, gitRelPath) {
  try {
    const raw = git(["rev-parse", "--git-path", gitRelPath], repoRoot).trim();
    const abs = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
  } catch {}
}

function inspectWorkingTreeStatus(cwd) {
  const raw = git(["status", "--porcelain=v1", "-z"], cwd);
  if (!raw) return { ok: true, dirtyCount: 0, untrackedCount: 0 };
  const tokens = raw.split("\0").filter((token) => token.length > 0);
  let untrackedCount = 0;
  for (const token of tokens) {
    if (token.startsWith("??")) untrackedCount += 1;
  }
  return { ok: true, dirtyCount: tokens.length, untrackedCount };
}

function validateTargetBranchArg(repoRoot, targetBranchArg) {
  if (targetBranchArg === null) {
    let current = null;
    try {
      current = git(["symbolic-ref", "--short", "HEAD"], repoRoot).trim();
    } catch {}
    if (!current) {
      throw new Error(
        "Refusing to merge: target repository is on a detached HEAD. Check out a branch or pass `targetBranch`."
      );
    }
    return current;
  }
  const branch = targetBranchArg;
  if (typeof branch !== "string" || !branch.trim()) {
    throw new Error("Invalid `targetBranch`: expected a non-empty local branch name.");
  }
  if (branch.startsWith("-")) {
    throw new Error(`Invalid targetBranch '${branch}': branch names must not start with '-'.`);
  }
  const fmt = tryGit(["check-ref-format", "--branch", branch], repoRoot);
  if (!fmt.ok) {
    throw new Error(
      `Invalid targetBranch '${branch}': ${
        (fmt.stderr || fmt.stdout || "not a valid branch name").trim()
      }`
    );
  }
  const exists = tryGit(
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    repoRoot
  );
  if (!exists.ok) {
    throw new Error(
      `targetBranch '${branch}' does not exist as a local branch (tags, SHAs, and remote refs are rejected).`
    );
  }
  return branch;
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
  const targetBranchSupplied =
    args?.targetBranch !== undefined && args?.targetBranch !== null;
  if (targetBranchSupplied && typeof args?.targetBranch !== "string") {
    throw new Error("Invalid `targetBranch`: expected a non-empty local branch name.");
  }
  const targetBranchArg = targetBranchSupplied ? args.targetBranch.trim() : null;
  if (targetBranchSupplied && !targetBranchArg) {
    throw new Error("Invalid `targetBranch`: expected a non-empty local branch name.");
  }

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
  const worktreesRoot = getWorktreesRoot(repoRoot);
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const mergeLockPath = path.join(worktreesRoot, ".merge.lock");

  return withFileLock(mergeLockPath, () => {
    const resolvedTargetBranch = validateTargetBranchArg(repoRoot, targetBranchArg);

    try {
      assertWorktreeCleanStrict(repoRoot, "main repository");
    } catch (err) {
      if (err?.strictCheckFailed) {
        throw new Error(`Refusing to merge: ${err.message}`);
      }
      throw new Error(
        `Refusing to merge into a dirty working tree: main repository has ${err.dirtyCount} uncommitted/untracked file(s): ${repoRoot}. Commit or stash them first.`
      );
    }

    if (targetBranchArg !== null) {
      let currentBranch = null;
      try {
        currentBranch = git(["symbolic-ref", "--short", "HEAD"], repoRoot).trim();
      } catch {}
      if (currentBranch !== targetBranchArg) {
        git(["checkout", targetBranchArg], repoRoot);
        let after = null;
        try {
          after = git(["symbolic-ref", "--short", "HEAD"], repoRoot).trim();
        } catch {}
        if (after !== targetBranchArg) {
          throw new Error(
            `Failed to switch target repository to branch '${targetBranchArg}' (currently ${
              after || "detached HEAD"
            }).`
          );
        }
        try {
          assertWorktreeCleanStrict(repoRoot, "main repository");
        } catch (err) {
          if (err?.strictCheckFailed) {
            throw new Error(`Refusing to merge: ${err.message}`);
          }
          throw new Error(
            `Refusing to merge into a dirty working tree after checkout: ${err.dirtyCount} uncommitted/untracked file(s): ${repoRoot}`
          );
        }
      }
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
      try {
        assertWorktreeCleanStrict(wtReal, `worktree (${matched.branch})`);
      } catch (err) {
        if (err?.strictCheckFailed) {
          throw new Error(`Refusing to merge: ${err.message}`);
        }
        throw new Error(
          `Worktree has ${err.dirtyCount} uncommitted/untracked file(s) (${matched.branch}): ${wtReal}. Commit changes in the worktree first so uncommitted edits are not silently lost.`
        );
      }
      let sourceSha;
      try {
        sourceSha = git(["rev-parse", "HEAD"], wtReal).trim();
      } catch (err) {
        throw new Error(
          `Unable to resolve source worktree HEAD (${matched.branch}): ${
            err?.stderr?.toString()?.trim() || err.message
          }`
        );
      }
      if (!sourceSha) {
        throw new Error(
          `Unable to resolve source worktree HEAD (${matched.branch}): ${wtReal}`
        );
      }
      worktrees.push({
        worktreePath: wtReal,
        branch: matched.branch,
        head: matched.head,
        sourceSha,
      });
    }

    // Order clean branches first, conflicting branches last, preserving caller
    // order within each group.
    const canMergeTree = supportsGitMergeTree(repoRoot);
    const cleanGroup = [];
    const conflictGroup = [];
    for (const wt of worktrees) {
      let conflicting = false;
      if (canMergeTree) {
        const res = runGitMergeTree(repoRoot, baseHead, wt.sourceSha);
        if (res.ok && res.clean === false) conflicting = true;
      }
      (conflicting ? conflictGroup : cleanGroup).push(wt);
    }
    const ordered = [...cleanGroup, ...conflictGroup];

    const merged = [];
    const skipped = [];
    const verifyRuns = [];
    let finalVerifyResult = null;
    let expectedHead = baseHead;

    const verifyExpectedState = (headToVerify, { requireClean = false, allowTrackedDirty = false } = {}) => {
      let currentHead = null;
      let currentBranch = null;
      try {
        currentHead = git(["rev-parse", "HEAD"], repoRoot).trim();
      } catch {}
      try {
        currentBranch = git(["symbolic-ref", "--short", "HEAD"], repoRoot).trim();
      } catch {}
      if (currentBranch !== resolvedTargetBranch) {
        return {
          ok: false,
          detail: `target branch changed from '${resolvedTargetBranch}' to '${
            currentBranch || "detached HEAD"
          }'`,
        };
      }
      if (headToVerify && currentHead !== headToVerify) {
        return {
          ok: false,
          detail: `HEAD changed from ${headToVerify} to ${currentHead}`,
        };
      }
      if (requireClean || allowTrackedDirty) {
        let status;
        try {
          status = inspectWorkingTreeStatus(repoRoot);
        } catch (err) {
          return {
            ok: false,
            detail: `unable to verify working tree status: ${
              err?.stderr?.toString()?.trim() || err?.message || "git status failed"
            }`,
          };
        }
        if (requireClean && status.dirtyCount > 0) {
          return {
            ok: false,
            detail: `working tree has ${status.dirtyCount} unexpected uncommitted/untracked file(s)`,
          };
        }
        if (!requireClean && status.untrackedCount > 0) {
          return {
            ok: false,
            detail: `working tree has ${status.untrackedCount} unexpected untracked file(s)`,
          };
        }
      }
      return { ok: true, detail: null };
    };

    const verifySourceWorktree = (wt) => {
      let currentHead = null;
      let currentBranch = null;
      try {
        currentHead = git(["rev-parse", "HEAD"], wt.worktreePath).trim();
      } catch {}
      try {
        currentBranch = git(["symbolic-ref", "--short", "HEAD"], wt.worktreePath).trim();
      } catch {}
      if (currentBranch !== wt.branch) {
        return {
          ok: false,
          detail: `source worktree ${wt.worktreePath} branch changed from '${wt.branch}' to '${
            currentBranch || "detached HEAD"
          }'`,
        };
      }
      if (currentHead !== wt.sourceSha) {
        return {
          ok: false,
          detail: `source worktree ${wt.worktreePath} HEAD changed from ${wt.sourceSha} to ${currentHead}`,
        };
      }
      try {
        const status = inspectWorkingTreeStatus(wt.worktreePath);
        if (status.dirtyCount > 0) {
          return {
            ok: false,
            detail: `source worktree ${wt.worktreePath} has ${status.dirtyCount} unexpected uncommitted/untracked file(s)`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          detail: `unable to verify source worktree status (${wt.worktreePath}): ${
            err?.stderr?.toString()?.trim() || err?.message || "git status failed"
          }`,
        };
      }
      return { ok: true, detail: null };
    };

    const describeRemaining = (fromIndex) =>
      ordered.slice(fromIndex).map((w) => ({
        worktreePath: w.worktreePath,
        branch: w.branch,
      }));

    const concurrentMutationResult = (
      detail,
      { failedAt = null, remaining = [], verifyResult = null } = {}
    ) => ({
      ok: false,
      failedAt,
      reason: "concurrent_mutation",
      concurrentMutationDetected: true,
      detail,
      error: detail,
      rolledBack: false,
      baseHead,
      merged,
      skipped,
      remaining,
      verifyResult,
    });

    const rollbackToBase = (headToVerify, { allowTrackedDirty = false } = {}) => {
      const state = verifyExpectedState(headToVerify);
      if (!state.ok) {
        return {
          rolledBack: false,
          concurrentMutationDetected: true,
          detail: state.detail,
        };
      }
      try {
        git(["merge", "--abort"], repoRoot);
      } catch {}
      const cleanState = verifyExpectedState(headToVerify, {
        requireClean: !allowTrackedDirty,
        allowTrackedDirty,
      });
      if (!cleanState.ok) {
        return {
          rolledBack: false,
          concurrentMutationDetected: true,
          detail: cleanState.detail,
        };
      }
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
      removeGitPath(repoRoot, "SQUASH_MSG");
      return { rolledBack, concurrentMutationDetected: false, detail: null };
    };

    const restoreFailedSquashStep = (headToVerify) => {
      const state = verifyExpectedState(headToVerify);
      if (!state.ok) {
        return {
          restored: false,
          concurrentMutationDetected: true,
          detail: state.detail,
        };
      }
      try {
        git(["reset", "--hard", headToVerify], repoRoot);
      } catch {
        return { restored: false, concurrentMutationDetected: false, detail: null };
      }
      removeGitPath(repoRoot, "SQUASH_MSG");
      return { restored: true, concurrentMutationDetected: false, detail: null };
    };

    for (let i = 0; i < ordered.length; i += 1) {
      const wt = ordered[i];
      const preStepHead = expectedHead;
      const preState = verifyExpectedState(expectedHead, { requireClean: true });
      if (!preState.ok) {
        return concurrentMutationResult(preState.detail, {
          failedAt: wt.worktreePath,
          remaining: describeRemaining(i),
        });
      }
      const preSourceState = verifySourceWorktree(wt);
      if (!preSourceState.ok) {
        return concurrentMutationResult(preSourceState.detail, {
          failedAt: wt.worktreePath,
          remaining: describeRemaining(i),
        });
      }
      let aheadCount = null;
      try {
        aheadCount = Number(
          git(["rev-list", "--count", `HEAD..${wt.sourceSha}`], repoRoot).trim()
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
          git(["merge", "--no-ff", "--no-edit", wt.sourceSha], repoRoot);
        } catch (err) {
          mergeErrorMessage = err?.stderr?.toString()?.trim() || err.message;
        }
      } else {
        try {
          git(["merge", "--squash", wt.sourceSha], repoRoot);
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
        let rollbackOutcome = {
          rolledBack: false,
          concurrentMutationDetected: false,
          detail: null,
        };
        let squashStepRestored = null;
        if (strategy === "merge") {
          try {
            git(["merge", "--abort"], repoRoot);
          } catch {}
          if (autoRollbackOnFailure) {
            rollbackOutcome = rollbackToBase(preStepHead);
          }
        } else if (autoRollbackOnFailure) {
          rollbackOutcome = rollbackToBase(preStepHead, { allowTrackedDirty: true });
        } else {
          const restored = restoreFailedSquashStep(preStepHead);
          squashStepRestored = restored.restored === true;
          rollbackOutcome = {
            rolledBack: false,
            concurrentMutationDetected: restored.concurrentMutationDetected === true,
            detail: restored.detail || null,
          };
        }
        const result = {
          ok: false,
          failedAt: wt.worktreePath,
          failedBranch: wt.branch,
          reason: "merge_conflict",
          conflictFiles,
          error: mergeErrorMessage.slice(0, 2000),
          rolledBack: rollbackOutcome.rolledBack,
          baseHead,
          merged,
          skipped,
          remaining,
          verifyResult: null,
        };
        if (rollbackOutcome.concurrentMutationDetected) {
          result.concurrentMutationDetected = true;
          if (rollbackOutcome.detail) result.rollbackError = rollbackOutcome.detail;
        }
        if (squashStepRestored !== null) {
          result.restoredFailedStep = squashStepRestored;
        }
        return result;
      }

      const commitSha = git(["rev-parse", "HEAD"], repoRoot).trim();
      const postMergeState = verifyExpectedState(commitSha, { requireClean: true });
      if (!postMergeState.ok) {
        return concurrentMutationResult(postMergeState.detail, {
          failedAt: wt.worktreePath,
          remaining,
        });
      }
      const postMergeSource = verifySourceWorktree(wt);
      if (!postMergeSource.ok) {
        return concurrentMutationResult(postMergeSource.detail, {
          failedAt: wt.worktreePath,
          remaining,
        });
      }
      expectedHead = commitSha;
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
        const postVerify = verifyExpectedState(commitSha, { requireClean: true });
        const postVerifySource = verifySourceWorktree(wt);
        const postVerifyIssue = !postVerify.ok
          ? postVerify
          : !postVerifySource.ok
            ? postVerifySource
            : null;
        if (!v.ok) {
          const rollbackOutcome = postVerifyIssue
            ? {
                rolledBack: false,
                concurrentMutationDetected: true,
                detail: postVerifyIssue.detail,
              }
            : autoRollbackOnFailure
              ? rollbackToBase(commitSha)
              : { rolledBack: false, concurrentMutationDetected: false, detail: null };
          const result = {
            ok: false,
            failedAt: wt.worktreePath,
            failedBranch: wt.branch,
            reason: "verify_failed",
            verifyExitCode: v.exitCode,
            verifyTimedOut: v.timedOut,
            verifyOutputTail: v.outputTail,
            rolledBack: rollbackOutcome.rolledBack,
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
          if (rollbackOutcome.concurrentMutationDetected) {
            result.concurrentMutationDetected = true;
            if (rollbackOutcome.detail) result.rollbackError = rollbackOutcome.detail;
          }
          return result;
        }
        if (postVerifyIssue) {
          return concurrentMutationResult(postVerifyIssue.detail, {
            failedAt: wt.worktreePath,
            remaining,
            verifyResult: {
              mode: "each",
              ok: true,
              runs: verifyRuns.map((r) => ({ ...r })),
            },
          });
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
      const postFinal = verifyExpectedState(expectedHead, { requireClean: true });
      let postFinalSourceIssue = null;
      for (const wt of worktrees) {
        const sourceState = verifySourceWorktree(wt);
        if (!sourceState.ok) {
          postFinalSourceIssue = sourceState;
          break;
        }
      }
      const postFinalIssue = !postFinal.ok ? postFinal : postFinalSourceIssue;
      if (!v.ok) {
        const rollbackOutcome = postFinalIssue
          ? {
              rolledBack: false,
              concurrentMutationDetected: true,
              detail: postFinalIssue.detail,
            }
          : autoRollbackOnFailure
            ? rollbackToBase(expectedHead)
            : { rolledBack: false, concurrentMutationDetected: false, detail: null };
        const result = {
          ok: false,
          failedAt: null,
          reason: "verify_failed",
          verifyExitCode: v.exitCode,
          verifyTimedOut: v.timedOut,
          verifyOutputTail: v.outputTail,
          rolledBack: rollbackOutcome.rolledBack,
          baseHead,
          merged,
          skipped,
          remaining: [],
          verifyResult: finalVerifyResult,
        };
        if (rollbackOutcome.concurrentMutationDetected) {
          result.concurrentMutationDetected = true;
          if (rollbackOutcome.detail) result.rollbackError = rollbackOutcome.detail;
        }
        return result;
      }
      if (postFinalIssue) {
        return concurrentMutationResult(postFinalIssue.detail, {
          failedAt: null,
          remaining: [],
          verifyResult: finalVerifyResult,
        });
      }
    }

    const preCleanup = verifyExpectedState(expectedHead, { requireClean: true });
    if (!preCleanup.ok) {
      return concurrentMutationResult(preCleanup.detail, { remaining: [] });
    }
    for (const wt of worktrees) {
      const sourceState = verifySourceWorktree(wt);
      if (!sourceState.ok) {
        return concurrentMutationResult(sourceState.detail, { remaining: [] });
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
  });
}
