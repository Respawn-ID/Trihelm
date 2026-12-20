// Claude Code PreToolUse scope guard hook: pure extraction/evaluation helpers
// and CLI exit-code contract (exit 2 + stderr + NDJSON audit on deny, exit 0
// on allow, exit 2 fail-closed on policy/payload/evaluation errors). Uses
// temp directories only.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  evaluatePreToolUse,
  extractBashWriteTargets,
  readHookBlocks,
  recordHookBlock,
} from "../lib/cc-hook.mjs";

const HOOK_SCRIPT = fileURLToPath(new URL("../lib/cc-hook.mjs", import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeProject() {
  const root = makeTempDir("trihelm-hook-proj-");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "allowed"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "tests"), { recursive: true });
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "outside-dir"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "src", "a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(cwd, "allowed", "out.txt"), "ok\n");
  fs.writeFileSync(path.join(cwd, "outside.js"), "export const x = 1;\n");
  fs.writeFileSync(path.join(cwd, "tests", "a.test.js"), "test();\n");
  fs.writeFileSync(path.join(cwd, "tests", "secret.txt"), "secret\n");
  fs.writeFileSync(path.join(cwd, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(cwd, ".env.local"), "SECRET=2\n");
  fs.writeFileSync(path.join(cwd, ".git", "config"), "[core]\n");
  fs.writeFileSync(path.join(cwd, "README.md"), "# demo\n");
  fs.writeFileSync(path.join(root, "outside-dir", "keep.txt"), "outside\n");
  // Symlinks: one escapes the workspace, one points at a forbidden directory.
  fs.symlinkSync(path.join("..", "..", "outside-dir"), path.join(cwd, "src", "link-out"));
  fs.symlinkSync(path.join("..", "tests"), path.join(cwd, "src", "link-tests"));
  return { root, cwd };
}

function runHookCli(policyPath, payload, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const nodeArgs =
      typeof policyPath === "string" ? [HOOK_SCRIPT, policyPath] : [HOOK_SCRIPT];
    const child = spawn(process.execPath, nodeArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
}

test("extractBashWriteTargets extracts redirects, tee, file mutators, sed/perl -i, git, and inline scripts", () => {
  const cwd = makeTempDir("trihelm-hook-targets-");
  try {
    assert.deepEqual(extractBashWriteTargets("echo x > forbidden.js", cwd), ["forbidden.js"]);
    assert.deepEqual(extractBashWriteTargets("echo x >> out.txt", cwd), ["out.txt"]);
    assert.deepEqual(extractBashWriteTargets("echo x 1> one.txt 2> two.txt", cwd), [
      "one.txt",
      "two.txt",
    ]);
    assert.deepEqual(extractBashWriteTargets("echo x &> both.txt", cwd), ["both.txt"]);
    assert.deepEqual(extractBashWriteTargets("echo x >| clobber.txt", cwd), ["clobber.txt"]);
    assert.deepEqual(extractBashWriteTargets("echo x > /dev/null 2>&1", cwd), []);
    assert.deepEqual(extractBashWriteTargets("echo x 2>&1 | tee -a outside.txt", cwd), [
      "outside.txt",
    ]);
    assert.deepEqual(extractBashWriteTargets("tee outside.txt", cwd), ["outside.txt"]);
    assert.deepEqual(extractBashWriteTargets("rm -f tests/a.test.js", cwd), ["tests/a.test.js"]);
    assert.deepEqual(extractBashWriteTargets("mv src/a.js src/b.js", cwd), [
      "src/a.js",
      "src/b.js",
    ]);
    assert.deepEqual(extractBashWriteTargets("cp -r src/a.js src/b.js", cwd), [
      "src/b.js",
    ]);
    assert.deepEqual(extractBashWriteTargets("touch src/a.js", cwd), ["src/a.js"]);
    assert.deepEqual(extractBashWriteTargets("mkdir -p src/new", cwd), ["src/new"]);
    assert.deepEqual(extractBashWriteTargets("truncate -s 0 src/a.js", cwd), ["src/a.js"]);
    assert.deepEqual(extractBashWriteTargets("chmod 755 src/a.js", cwd), ["src/a.js"]);
    assert.deepEqual(extractBashWriteTargets("chown user:group src/a.js", cwd), ["src/a.js"]);
    assert.deepEqual(extractBashWriteTargets("install -m 755 src/a.sh bin/a.sh", cwd), [
      "bin/a.sh",
    ]);
    assert.deepEqual(extractBashWriteTargets("dd if=/dev/zero of=outside.bin bs=1 count=1", cwd), [
      "outside.bin",
    ]);
    assert.deepEqual(extractBashWriteTargets("sed -i '' 's/a/b/' outside.js", cwd), [
      "outside.js",
    ]);
    assert.deepEqual(extractBashWriteTargets("sed -i.bak -e 's/a/b/' src/a.js", cwd), [
      "src/a.js",
    ]);
    assert.deepEqual(extractBashWriteTargets("perl -pi -e 's/a/b/' src/a.js", cwd), ["src/a.js"]);
    assert.deepEqual(extractBashWriteTargets("git checkout -- src/a.js", cwd), ["src/a.js"]);
    assert.deepEqual(extractBashWriteTargets("git restore src/a.js", cwd), ["src/a.js"]);
    assert.deepEqual(extractBashWriteTargets("git reset HEAD src/a.js", cwd), ["src/a.js"]);
    // Non-`-i` sed/perl invocations are read-only transforms.
    assert.deepEqual(extractBashWriteTargets("sed 's/a/b/' src/a.js", cwd), []);
    assert.deepEqual(extractBashWriteTargets("sed -n '1,5p' src/a.js", cwd), []);
    assert.deepEqual(extractBashWriteTargets("perl -ne 'print' src/a.js", cwd), []);
    // Inline interpreter scripts referencing paths.
    assert.deepEqual(
      extractBashWriteTargets("python3 -c \"open('src/a.js','w').write('x')\"", cwd),
      ["src/a.js"]
    );
    assert.deepEqual(
      extractBashWriteTargets("node -e \"require('fs').writeFileSync('outside.js','x')\"", cwd),
      ["outside.js"]
    );
    assert.deepEqual(
      extractBashWriteTargets("ruby -e \"File.write('src/b.js','x')\"", cwd),
      ["src/b.js"]
    );
    assert.deepEqual(
      extractBashWriteTargets(
        "python3 -c \"from pathlib import Path; Path('notes.md').write_text('x')\"",
        cwd
      ),
      ["notes.md"]
    );
    // Redirect with quoted content (no shell redirection operator).
    assert.deepEqual(extractBashWriteTargets('echo "a > b"', cwd), []);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("extractBashWriteTargets returns [] for pathless validation, build, and test commands", () => {
  const cwd = makeTempDir("trihelm-hook-pathless-");
  try {
    for (const command of [
      "npm test",
      "npm run build",
      "node --test",
      "node --test server/test/foo.test.mjs",
      "tsc --noEmit",
      "git status",
      "git diff",
      "git diff --stat",
      "git log --oneline -5",
      "pytest",
      "pytest -q tests/",
      "cargo test",
      "cargo build",
      "eslint src/",
      "cat README.md",
      'grep -rn "TODO" src/',
      "ls -la",
      "echo hello",
      'node -e "console.log(\'hello.txt\')"',
      "python3 -c \"print('foo.txt')\"",
      "git checkout -b feature/x",
    ]) {
      assert.deepEqual(
        extractBashWriteTargets(command, cwd),
        [],
        `expected no write targets for: ${command}`
      );
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("extractBashWriteTargets tracks cd/pushd effective cwd across shell segments", () => {
  const root = makeTempDir("trihelm-hook-cd-");
  try {
    const cwd = path.join(root, "server");
    fs.mkdirSync(path.join(cwd, "test", "sub"), { recursive: true });
    assert.deepEqual(extractBashWriteTargets("cd test && echo ok > lib/x", cwd), [
      "test/lib/x",
    ]);
    assert.deepEqual(extractBashWriteTargets("cd test && rm lib/x", cwd), ["test/lib/x"]);
    assert.deepEqual(extractBashWriteTargets("cd test; echo ok > a.txt", cwd), [
      "test/a.txt",
      "a.txt",
    ]);
    assert.deepEqual(extractBashWriteTargets("cd test\necho ok > a.txt", cwd), [
      "test/a.txt",
      "a.txt",
    ]);
    assert.deepEqual(
      extractBashWriteTargets("cd test && cd sub && echo ok > a.txt", cwd),
      ["test/sub/a.txt"]
    );
    assert.deepEqual(extractBashWriteTargets("pushd test && echo ok > a.txt", cwd), [
      "test/a.txt",
    ]);
    assert.deepEqual(
      extractBashWriteTargets("pushd test && popd && echo ok > a.txt", cwd),
      ["a.txt"]
    );
    // Subshell cwd changes do not leak past the closing paren.
    assert.deepEqual(
      extractBashWriteTargets("(cd test && echo ok > a.txt) && echo ok > b.txt", cwd),
      ["test/a.txt", "b.txt"]
    );
    // Parent directory resolution relative to base cwd.
    assert.deepEqual(extractBashWriteTargets("cd .. && echo ok > a.txt", cwd), [
      "../a.txt",
    ]);
    // Dynamic target stays unresolved but still reports the relative path.
    assert.deepEqual(extractBashWriteTargets('cd "$DIR" && echo ok > lib/x', cwd), [
      "lib/x",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluatePreToolUse Bash denies writes whose cd-resolved cwd escapes allowedPaths and denies unresolved cwd writes", () => {
  const { root, cwd } = makeProject();
  try {
    fs.mkdirSync(path.join(cwd, "lib"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "lib", "x"), "x\n");
    const policy = { cwd, allowedPaths: ["lib/**"], forbiddenPaths: [] };
    const evalBash = (command, overrides = {}) =>
      evaluatePreToolUse(
        { tool_name: "Bash", tool_input: { command }, cwd },
        { ...policy, ...overrides }
      );

    // `cd tests && echo ok > lib/x` resolves to tests/lib/x, outside lib/**.
    for (const command of ["cd tests && echo ok > lib/x", "cd tests && rm lib/x"]) {
      const escaped = evalBash(command);
      assert.equal(escaped.allow, false, `expected deny for: ${command}`);
      assert.equal(escaped.violation.reason, "outside_allowed_paths", command);
      assert.deepEqual(escaped.paths, ["tests/lib/x"], command);
    }

    // In-scope relative write after cd resolves to allowed/lib path.
    const inScope = evalBash("cd lib && echo ok > x2");
    assert.equal(inScope.allow, true);
    assert.deepEqual(inScope.paths, ["lib/x2"]);

    // Dynamic/unresolvable cd followed by a relative mutating write fails closed.
    for (const command of ['cd "$DIR" && echo ok > lib/x', "cd - && rm lib/x"]) {
      const unresolved = evalBash(command);
      assert.equal(unresolved.allow, false, `expected deny for: ${command}`);
      assert.equal(unresolved.violation.reason, "unresolved_working_directory", command);
      assert.match(unresolved.reason, /unresolved working directory before write/);
    }

    // Read-only/pathless commands after dynamic cd are not flagged as writes.
    assert.equal(evalBash('cd "$DIR" && npm test').allow, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluatePreToolUse Bash denies writes after conditional or failed cd that keeps prior cwd possible", () => {
  const { root, cwd } = makeProject();
  try {
    fs.mkdirSync(path.join(cwd, "lib"), { recursive: true });
    const policy = { cwd, allowedPaths: ["lib/**"], forbiddenPaths: [] };
    const evalBash = (command) =>
      evaluatePreToolUse(
        { tool_name: "Bash", tool_input: { command }, cwd },
        { ...policy, allowSensitiveFiles: false }
      );

    for (const command of ["false && cd lib; touch x", "cd lib/missing; touch x"]) {
      const denied = evalBash(command);
      assert.equal(denied.allow, false, `expected deny for: ${command}`);
      assert.equal(denied.violation.reason, "outside_allowed_paths", command);
      assert.ok(
        denied.paths.some((p) => p === "x" || p === "lib/missing/x"),
        `expected failed-cd fallback candidate for: ${command} (got ${denied.paths})`
      );
    }

    const allowed = evalBash("cd lib && touch x");
    assert.equal(allowed.allow, true);
    assert.deepEqual(allowed.paths, ["lib/x"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluatePreToolUse Bash treats install -d combined short options as directory writes", () => {
  const { root, cwd } = makeProject();
  try {
    fs.mkdirSync(path.join(cwd, "lib"), { recursive: true });
    const policy = { cwd, allowedPaths: ["lib/**"], forbiddenPaths: [] };
    const evalBash = (command) =>
      evaluatePreToolUse(
        { tool_name: "Bash", tool_input: { command }, cwd },
        policy
      );

    for (const command of [
      "install -dm755 x lib/y",
      "install -d -m 755 x lib/y",
      "install -vd x lib/y",
      "install -dv x lib/y",
      "install --directory x lib/y",
      "install -d --mode=755 x lib/y",
    ]) {
      const denied = evalBash(command);
      assert.equal(denied.allow, false, `expected deny for: ${command}`);
      assert.equal(denied.violation.reason, "outside_allowed_paths", command);
      assert.ok(denied.paths.includes("x"), command);
      assert.ok(denied.paths.includes("lib/y"), command);
    }

    const allowed = evaluatePreToolUse(
      {
        tool_name: "Bash",
        tool_input: { command: "install -dm755 x lib/y" },
        cwd,
      },
      { ...policy, allowedPaths: ["lib/**", "x"] }
    );
    assert.equal(allowed.allow, true);
    assert.deepEqual(allowed.paths, ["x", "lib/y"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluatePreToolUse Bash treats cp/install sources as reads and only destinations as writes", () => {
  const { root, cwd } = makeProject();
  try {
    fs.mkdirSync(path.join(cwd, "lib"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "other.txt"), "other\n");
    fs.writeFileSync(path.join(cwd, "lib", "x"), "x\n");
    const policy = {
      cwd,
      allowedPaths: ["lib", "lib/**"],
      forbiddenPaths: ["tests", "tests/**"],
    };
    const evalBash = (command) =>
      evaluatePreToolUse(
        { tool_name: "Bash", tool_input: { command }, cwd },
        policy
      );

    // Reading an ordinary source outside allowedPaths is fine when the write
    // destination is inside allowedPaths.
    assert.equal(evalBash("cp other.txt lib/x").allow, true);
    assert.equal(evalBash("install -m 755 other.txt lib/x").allow, true);
    assert.equal(evalBash("cp -t lib other.txt").allow, true);
    assert.equal(evalBash("cp --target-directory=lib other.txt").allow, true);

    // Sensitive / forbidden source reads are blocked.
    for (const command of [
      "cp .env lib/x",
      "cp tests/secret.txt lib/x",
      "cp -t lib .env",
      "install -m 755 tests/secret.txt lib/x",
    ]) {
      const denied = evalBash(command);
      assert.equal(denied.allow, false, `expected deny for: ${command}`);
      assert.equal(denied.violation.reason, "forbidden_path", command);
    }

    // Writing outside allowedPaths (or into forbidden) is blocked.
    const badDest = evalBash("cp lib/x other.txt");
    assert.equal(badDest.allow, false);
    assert.equal(badDest.violation.reason, "outside_allowed_paths");
    const badInstall = evalBash("install -m 755 lib/x other.txt");
    assert.equal(badInstall.allow, false);
    assert.equal(badInstall.violation.reason, "outside_allowed_paths");
    const badTarget = evalBash("cp -t tests lib/x");
    assert.equal(badTarget.allow, false);
    assert.equal(badTarget.violation.reason, "forbidden_path");

    // cd + cp resolves both source and destination against effective cwd.
    assert.equal(evalBash("cd lib && cp ../other.txt y").allow, true);
    const cdEscaped = evalBash("cd lib && cp y ../other.txt");
    assert.equal(cdEscaped.allow, false);
    assert.equal(cdEscaped.violation.reason, "outside_allowed_paths");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluatePreToolUse enforces write tool paths against forbiddenPaths and allowedPaths", () => {
  const { root, cwd } = makeProject();
  try {
    const policy = { cwd, allowedPaths: ["src/"], forbiddenPaths: ["tests/**"] };
    const evalWrite = (toolName, toolInput) =>
      evaluatePreToolUse(
        { tool_name: toolName, tool_input: toolInput, cwd, session_id: "s1", tool_use_id: "t1" },
        policy
      );

    const allowed = evalWrite("Write", { file_path: "src/a.js", content: "x" });
    assert.equal(allowed.allow, true);
    assert.equal(allowed.toolName, "Write");
    assert.deepEqual(allowed.paths, ["src/a.js"]);
    assert.equal(allowed.violation, null);

    // Case-insensitive write/edit tools.
    assert.equal(evalWrite("write", { file_path: "src/a.js" }).allow, true);
    assert.equal(evalWrite("EDIT", { file_path: "src/a.js" }).allow, true);
    assert.equal(
      evalWrite("write", { file_path: path.join(cwd, "src", "a.js") }).allow,
      true,
      "absolute path inside cwd is normalized and allowed"
    );

    const forbidden = evalWrite("Write", { file_path: "tests/a.test.js" });
    assert.equal(forbidden.allow, false);
    assert.equal(forbidden.violation.reason, "forbidden_path");
    assert.equal(forbidden.violation.matchedRule, "tests/**");
    assert.deepEqual(forbidden.paths, ["tests/a.test.js"]);
    assert.match(forbidden.reason, /forbidden_path/);
    assert.match(forbidden.reason, /tests\/a\.test\.js/);

    const outside = evalWrite("Edit", { file_path: "outside.js" });
    assert.equal(outside.allow, false);
    assert.equal(outside.violation.reason, "outside_allowed_paths");
    assert.equal(outside.violation.matchedRule, "src/");

    const normalizedOutside = evalWrite("Edit", { file_path: "src/../outside.js" });
    assert.equal(normalizedOutside.allow, false);
    assert.equal(normalizedOutside.violation.reason, "outside_allowed_paths");
    assert.deepEqual(normalizedOutside.paths, ["outside.js"]);

    const leadingDot = evalWrite("Edit", { file_path: "./src/a.js" });
    assert.equal(leadingDot.allow, true);
    assert.deepEqual(leadingDot.paths, ["src/a.js"]);

    // Symlink that escapes the workspace is denied.
    const symlinkEscape = evalWrite("Write", { file_path: "src/link-out/escape.js" });
    assert.equal(symlinkEscape.allow, false);
    assert.equal(symlinkEscape.violation.reason, "outside_workspace");

    // MultiEdit checks every file in file_path and edits[].
    const multiDenied = evalWrite("MultiEdit", {
      file_path: "src/a.js",
      edits: [{ file_path: "tests/a.test.js", old_string: "a", new_string: "b" }],
    });
    assert.equal(multiDenied.allow, false);
    assert.equal(multiDenied.violation.reason, "forbidden_path");
    assert.ok(multiDenied.paths.includes("src/a.js"));
    assert.ok(multiDenied.paths.includes("tests/a.test.js"));

    const multiAllowed = evalWrite("MultiEdit", {
      file_path: "src/a.js",
      edits: [
        { file_path: "src/b.js", old_string: "a", new_string: "b" },
        { path: "src/c.js", old_string: "a", new_string: "b" },
      ],
    });
    assert.equal(multiAllowed.allow, true);
    assert.ok(multiAllowed.paths.includes("src/b.js"));
    assert.ok(multiAllowed.paths.includes("src/c.js"));

    // NotebookEdit uses notebook_path.
    const notebookDenied = evalWrite("NotebookEdit", {
      notebook_path: "tests/nb.ipynb",
      new_source: "print(1)",
    });
    assert.equal(notebookDenied.allow, false);
    assert.equal(notebookDenied.violation.reason, "forbidden_path");
    const notebookAllowed = evalWrite("NotebookEdit", {
      notebook_path: "src/nb.ipynb",
      new_source: "print(1)",
    });
    assert.equal(notebookAllowed.allow, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluatePreToolUse read tools enforce forbiddenPaths and sensitive files but allow outside allowedPaths", () => {
  const { root, cwd } = makeProject();
  try {
    const policy = { cwd, allowedPaths: ["src/"], forbiddenPaths: ["tests/**"] };
    const evalRead = (toolName, toolInput, overrides = {}) =>
      evaluatePreToolUse(
        { tool_name: toolName, tool_input: toolInput, cwd },
        { ...policy, ...overrides }
      );

    assert.equal(evalRead("Read", { file_path: "src/a.js" }).allow, true);
    // Reading files outside allowedPaths is permitted (only forbidden rules apply).
    assert.equal(evalRead("Read", { file_path: "README.md" }).allow, true);
    assert.equal(evalRead("read", { file_path: "outside.js" }).allow, true);

    for (const target of ["tests/a.test.js", ".env", ".env.local", ".git/config"]) {
      const result = evalRead("Read", { file_path: target });
      assert.equal(result.allow, false, `expected Read ${target} to be blocked`);
      assert.equal(result.violation.reason, "forbidden_path");
    }
    const forbidden = evalRead("Read", { file_path: "tests/a.test.js" });
    assert.equal(forbidden.violation.matchedRule, "tests/**");
    const envBlocked = evalRead("Read", { file_path: ".env" });
    assert.equal(envBlocked.violation.matchedRule, ".env");

    // Symlink resolving into a forbidden directory is denied after normalization.
    const symlinkRead = evalRead("Read", { file_path: "src/link-tests/a.test.js" });
    assert.equal(symlinkRead.allow, false);
    assert.equal(symlinkRead.violation.reason, "forbidden_path");
    assert.deepEqual(symlinkRead.paths, ["tests/a.test.js"]);

    // allowSensitiveFiles lifts default .env/.git protection unless explicitly forbidden.
    assert.equal(evalRead("Read", { file_path: ".env" }, { allowSensitiveFiles: true }).allow, true);
    assert.equal(
      evalRead("Read", { file_path: ".env.local" }, { allowSensitiveFiles: true }).allow,
      true
    );
    assert.equal(
      evalRead("Read", { file_path: "tests/a.test.js" }, { allowSensitiveFiles: true }).allow,
      false,
      "user forbiddenPaths still apply with allowSensitiveFiles"
    );
    assert.equal(
      evalRead(
        "Read",
        { file_path: ".env" },
        { allowSensitiveFiles: true, forbiddenPaths: [".env"] }
      ).allow,
      false,
      "explicit user forbidden .env rule still applies"
    );

    // Grep / Glob path arguments are checked against forbidden rules.
    const grepBlocked = evalRead("Grep", { pattern: "secret", path: "tests" });
    assert.equal(grepBlocked.allow, false);
    assert.equal(grepBlocked.violation.reason, "forbidden_path");
    assert.equal(evalRead("Grep", { pattern: "a", path: "src" }).allow, true);
    assert.equal(evalRead("Grep", { pattern: "a" }).allow, true);
    assert.equal(evalRead("grep", { pattern: "x", path: "README.md" }).allow, true);
    assert.equal(evalRead("Glob", { pattern: "**/*", path: ".git" }).allow, false);
    assert.equal(evalRead("Glob", { pattern: "**/*.js", path: "src" }).allow, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluatePreToolUse Bash blocks scope-violating writes and .env reads while allowing pathless tests", () => {
  const { root, cwd } = makeProject();
  try {
    const policy = { cwd, allowedPaths: ["allowed/"], forbiddenPaths: ["tests/**"] };
    const evalBash = (command, overrides = {}) =>
      evaluatePreToolUse(
        { tool_name: "Bash", tool_input: { command }, cwd },
        { ...policy, ...overrides }
      );

    // Denied writes.
    for (const command of [
      "echo x > forbidden.js",
      "rm -f tests/a.test.js",
      "sed -i '' 's/a/b/' outside.js",
      "tee outside.txt",
    ]) {
      const result = evalBash(command);
      assert.equal(result.allow, false, `expected Bash write to be blocked: ${command}`);
      assert.ok(
        ["forbidden_path", "outside_allowed_paths", "outside_workspace"].includes(
          result.violation.reason
        ),
        `unexpected reason for ${command}: ${result.violation.reason}`
      );
    }
    const forbiddenWrite = evalBash("rm -f tests/a.test.js");
    assert.equal(forbiddenWrite.violation.reason, "forbidden_path");
    assert.equal(forbiddenWrite.violation.matchedRule, "tests/**");

    const sedOutside = evalBash("sed -i '' 's/a/b/' outside.js");
    assert.equal(sedOutside.violation.reason, "outside_allowed_paths");
    assert.deepEqual(sedOutside.paths, ["outside.js"]);

    const escapeWrite = evalBash("echo x > ../escape.txt");
    assert.equal(escapeWrite.allow, false);
    assert.equal(escapeWrite.violation.reason, "outside_workspace");

    // Denied explicit sensitive reads (even though allowedPaths doesn't cover them).
    const envRead = evalBash("cat .env");
    assert.equal(envRead.allow, false);
    assert.equal(envRead.violation.reason, "forbidden_path");
    assert.equal(envRead.violation.matchedRule, ".env");
    assert.equal(evalBash("head .env.local").allow, false);
    assert.equal(evalBash("source .env").allow, false);

    // Allowed pathless commands and in-scope writes.
    for (const command of [
      "npm test",
      "node --test",
      "node --test tests/a.test.js",
      "tsc --noEmit",
      "git status",
      "git diff",
      "pytest",
      "cargo test",
      "echo ok > allowed/out.txt",
      "sed -i '' 's/a/b/' allowed/out.txt",
      "cat README.md",
      "echo hi > /dev/null 2>&1",
      "git diff --stat",
    ]) {
      const result = evalBash(command);
      assert.equal(result.allow, true, `expected Bash command to be allowed: ${command}`);
    }

    // allowSensitiveFiles: true allows explicit .env reads and writes.
    const sensitivePolicy = { cwd, allowedPaths: [], allowSensitiveFiles: true };
    const sensitiveRead = evaluatePreToolUse(
      { tool_name: "Bash", tool_input: { command: "cat .env" }, cwd },
      sensitivePolicy
    );
    assert.equal(sensitiveRead.allow, true);
    const sensitiveWrite = evaluatePreToolUse(
      { tool_name: "Bash", tool_input: { command: "echo x > .env" }, cwd },
      sensitivePolicy
    );
    assert.equal(sensitiveWrite.allow, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evaluatePreToolUse allows unknown tools and read-only bash on forbidden non-.env files", () => {
  const { root, cwd } = makeProject();
  try {
    const policy = { cwd, allowedPaths: ["allowed/"], forbiddenPaths: ["tests/**"] };
    const unknown = evaluatePreToolUse(
      { tool_name: "WebFetch", tool_input: { url: "https://example.com" }, cwd },
      policy
    );
    assert.equal(unknown.allow, true);
    assert.deepEqual(unknown.paths, []);
    const empty = evaluatePreToolUse(null, policy);
    assert.equal(empty.allow, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recordHookBlock appends NDJSON safely, reads blocks, and never throws", () => {
  const dir = makeTempDir("trihelm-hook-audit-");
  try {
    const auditPath = path.join(dir, "nested", "audit.ndjson");
    assert.equal(recordHookBlock(null, { toolName: "Write" }), false);
    assert.equal(recordHookBlock("", { toolName: "Write" }), false);
    assert.equal(
      recordHookBlock(auditPath, {
        toolName: "Write",
        paths: ["tests/a.test.js"],
        reason: "blocked",
        matchedRule: "tests/**",
      }),
      true
    );
    assert.equal(
      recordHookBlock(auditPath, {
        toolName: "Bash",
        paths: ["outside.js"],
        reason: "blocked",
        matchedRule: "allowed/",
      }),
      true
    );
    fs.appendFileSync(auditPath, "not-json-at-all\n", "utf8");
    const blocks = readHookBlocks(auditPath);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].toolName, "Write");
    assert.deepEqual(blocks[0].paths, ["tests/a.test.js"]);
    assert.equal(blocks[0].reason, "blocked");
    assert.equal(blocks[0].matchedRule, "tests/**");
    assert.equal(typeof blocks[0].ts, "string");
    assert.equal(blocks[1].toolName, "Bash");
    assert.deepEqual(readHookBlocks(null), []);
    assert.deepEqual(readHookBlocks(path.join(dir, "missing.ndjson")), []);

    const blocker = path.join(dir, "plain-file");
    fs.writeFileSync(blocker, "x");
    assert.equal(recordHookBlock(path.join(blocker, "audit.ndjson"), { toolName: "X" }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cc-hook CLI exits 2 with stderr and NDJSON audit on deny, exit 0 on allow", async () => {
  const { root, cwd } = makeProject();
  try {
    const policyDir = path.join(root, "policy dir");
    fs.mkdirSync(policyDir, { recursive: true });
    const auditLogPath = path.join(root, "audit dir", "hook-audit.ndjson");
    const policyPath = path.join(policyDir, "policy.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        cwd,
        allowedPaths: ["src/"],
        forbiddenPaths: ["tests/**"],
        allowSensitiveFiles: false,
        auditLogPath,
      }),
      "utf8"
    );

    const denyPayload = {
      tool_name: "Write",
      tool_input: { file_path: "tests/a.test.js", content: "x" },
      cwd,
      session_id: "sess-hook",
      tool_use_id: "toolu-1",
    };
    const denied = await runHookCli(policyPath, denyPayload);
    assert.equal(denied.code, 2, "hard-block exit code must be 2");
    assert.match(denied.stderr, /\[Trihelm Scope Guard\] Blocked Write:/);
    assert.match(denied.stderr, /forbidden_path/);
    assert.equal(denied.stdout, "");

    const lines = fs
      .readFileSync(auditLogPath, "utf8")
      .split("\n")
      .filter((line) => line.trim());
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.toolName, "Write");
    assert.deepEqual(entry.paths, ["tests/a.test.js"]);
    assert.match(entry.reason, /forbidden_path/);
    assert.equal(entry.matchedRule, "tests/**");
    assert.equal(typeof entry.ts, "string");

    // Allow path exits 0 and writes nothing.
    const allowed = await runHookCli(policyPath, {
      tool_name: "Write",
      tool_input: { file_path: "src/a.js", content: "x" },
      cwd,
      session_id: "sess-hook",
      tool_use_id: "toolu-2",
    });
    assert.equal(allowed.code, 0);
    assert.equal(allowed.stderr, "");
    assert.equal(
      fs.readFileSync(auditLogPath, "utf8").split("\n").filter((line) => line.trim()).length,
      1
    );

    // A second deny appends a second NDJSON line.
    const bashDenied = await runHookCli(policyPath, {
      tool_name: "Bash",
      tool_input: { command: "cat .env" },
      cwd,
      session_id: "sess-hook",
      tool_use_id: "toolu-3",
    });
    assert.equal(bashDenied.code, 2);
    assert.match(bashDenied.stderr, /\[Trihelm Scope Guard\] Blocked Bash:/);
    const linesAfter = fs
      .readFileSync(auditLogPath, "utf8")
      .split("\n")
      .filter((line) => line.trim());
    assert.equal(linesAfter.length, 2);
    assert.equal(JSON.parse(linesAfter[1]).toolName, "Bash");

    // Pathless test commands pass through the CLI.
    const pathless = await runHookCli(policyPath, {
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      cwd,
    });
    assert.equal(pathless.code, 0);

    // Missing/unreadable policy file fails closed.
    const missing = await runHookCli(path.join(root, "does-not-exist.json"), denyPayload);
    assert.equal(missing.code, 2);
    assert.match(
      missing.stderr,
      /\[Trihelm Scope Guard\] Hook policy\/evaluation error \(fail-closed\):/
    );
    // Invalid policy JSON fails closed.
    const invalidPolicyPath = path.join(policyDir, "invalid.json");
    fs.writeFileSync(invalidPolicyPath, "{not json", "utf8");
    const invalidPolicy = await runHookCli(invalidPolicyPath, denyPayload);
    assert.equal(invalidPolicy.code, 2);
    assert.match(invalidPolicy.stderr, /fail-closed/);
    // Structurally invalid policy JSON (wrong shape like manifest data, blank
    // cwd, non-array path lists, non-boolean allowSensitiveFiles) is rejected
    // with exit code 2 and a schema diagnostic.
    for (const [name, body] of [
      ["array-policy.json", JSON.stringify([{ name: "plugin", version: "1.11.0" }])],
      [
        "blank-cwd.json",
        JSON.stringify({ cwd: "   ", allowedPaths: [], forbiddenPaths: [], allowSensitiveFiles: false }),
      ],
      [
        "bad-allowed.json",
        JSON.stringify({ cwd, allowedPaths: "src/**", forbiddenPaths: [], allowSensitiveFiles: false }),
      ],
      [
        "bad-forbidden.json",
        JSON.stringify({ cwd, allowedPaths: [], forbiddenPaths: {}, allowSensitiveFiles: false }),
      ],
      [
        "bad-sensitive.json",
        JSON.stringify({ cwd, allowedPaths: [], forbiddenPaths: [], allowSensitiveFiles: "no" }),
      ],
    ]) {
      const schemaPath = path.join(policyDir, name);
      fs.writeFileSync(schemaPath, body, "utf8");
      const schemaRes = await runHookCli(schemaPath, denyPayload);
      assert.equal(schemaRes.code, 2, `${name} must exit 2`);
      assert.match(schemaRes.stderr, /malformed policy/, `${name} must report schema error`);
    }
    // Invalid stdin JSON fails closed.
    const invalidStdin = await runHookCli(policyPath, "{not json");
    assert.equal(invalidStdin.code, 2);
    assert.match(invalidStdin.stderr, /fail-closed/);
    // Non-object hook payload fails closed.
    const nullPayload = await runHookCli(policyPath, "null");
    assert.equal(nullPayload.code, 2);
    assert.match(nullPayload.stderr, /fail-closed/);
    // Missing policy path entirely fails closed.
    const noPolicy = await runHookCli(null, denyPayload);
    assert.equal(noPolicy.code, 2);
    assert.match(noPolicy.stderr, /fail-closed/);

    // Env var fallback when argv[2] is omitted.
    const viaEnv = await runHookCli(null, denyPayload, {
      env: { TRIHELM_CC_HOOK_POLICY: policyPath },
    });
    assert.equal(viaEnv.code, 2);
    assert.match(viaEnv.stderr, /Blocked Write/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "cc-hook CLI handles policy paths with spaces through a quoted shell command",
  { skip: process.platform === "win32" },
  async () => {
    const { root, cwd } = makeProject();
    try {
      const policyDir = path.join(root, "dir with spaces");
      fs.mkdirSync(policyDir, { recursive: true });
      const policyPath = path.join(policyDir, "policy file.json");
      const auditLogPath = path.join(policyDir, "audit log.ndjson");
      fs.writeFileSync(
        policyPath,
        JSON.stringify({
          cwd,
          allowedPaths: ["src/"],
          forbiddenPaths: [],
          allowSensitiveFiles: false,
          auditLogPath,
        }),
        "utf8"
      );
      const command = [process.execPath, HOOK_SCRIPT, policyPath]
        .map((value) => `"${String(value).replace(/(["\\$`])/g, "\\$1")}"`)
        .join(" ");
      const result = await new Promise((resolve, reject) => {
        const child = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stderr }));
        child.stdin.end(
          JSON.stringify({
            tool_name: "Write",
            tool_input: { file_path: "outside.js", content: "x" },
            cwd,
          })
        );
      });
      assert.equal(result.code, 2);
      assert.match(result.stderr, /\[Trihelm Scope Guard\] Blocked Write:/);
      const blocks = readHookBlocks(auditLogPath);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].toolName, "Write");
      assert.deepEqual(blocks[0].paths, ["outside.js"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
);
