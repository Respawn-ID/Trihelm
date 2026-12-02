<p align="center">
  <img src="./assets/logo.png" width="128" height="128" alt="Trihelm logo" />
</p>

<h1 align="center">Trihelm</h1>

<p align="center">
  <strong>Multi-Model Orchestration Hub for Antigravity</strong><br/>
  English | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  One central helm coordinating DeepSeek Harness (DSH), ZCode (<code>zcode app-server</code>), Codex (Sol / Astra &amp; ChatGPT <code>image_gen</code>), and Antigravity's built-in models with Git worktree isolation and independent Verdict verification.
</p>

---

## Install with Your AI Agent (Recommended)

This repository ships with a machine-readable [`AGENTS.md`](./AGENTS.md) install playbook. Just paste your GitHub URL to **Antigravity** (or Claude Code / Codex / Cursor) and say:

> **"Read `AGENTS.md` in `https://github.com/Respawn-ID/Trihelm` and install Trihelm for me."**

Your AI agent will automatically preflight Node.js/Git, clone the repo, preview paths with `--dry-run`, run `node install.mjs` (without touching your other MCP servers), and guide you to verify `orchestrator_status`.

---

## Manual Quick Install (macOS / Linux / Windows)

```bash
git clone https://github.com/Respawn-ID/Trihelm.git
cd Trihelm
node install.mjs
```

The zero-dependency installer automatically:
1. Installs the **Trihelm** plugin (`plugin.json`, `assets/logo.png`, `rules/`, `skills/`, `server/`) into `~/.gemini/config/plugins/codex-dsh-orchestrator`.
2. Installs `@openai/codex-sdk` in `server/` via `npm ci --omit=dev`.
3. Auto-detects `node` (preferring stable PATH symlinks), `codex`, `dsh`, and `zcode` on your machine and safely merges `codex-dsh-orchestrator` into `~/.gemini/config/mcp_config.json` while preserving all existing MCP servers.

> **Why global `mcp_config.json`?** Registering the MCP server in `~/.gemini/config/mcp_config.json` avoids an Antigravity plugin-bundled MCP loader issue where some tool parameter schemas drop to `null`, guaranteeing all 13 tools load cleanly.

Restart Antigravity (or reload MCP servers), then verify by asking:

> "Check orchestrator status" / "检查编排器状态"

---

## What Trihelm Provides

- **Autonomous 6-Model Routing (`rules/AGENTS.md` + `skills/orchestrate-review/SKILL.md`)**
  - **L0 · Direct Control (Gemini 4 Neon)**: Planning, repo mapping, docs/config tweaks, single-file edits `<30` lines, deterministic testing, sequential merging (strictly avoids silently hand-coding multi-file features or bulk tests).
  - **L1A · Mandatory Default Coding & Test Pool (`dsh_run` + `zcode_run`)**: Any standard feature, bugfix, or unit test touching `>= 2` files or `> 30` lines defaults to the pooled DeepSeek Harness ACP runtime and/or the pooled ZCode `app-server --stdio` runtime (3 concurrent workers each; ZCode supports 1M-context GLM models, preferring the GLM routing group such as `group/glm` when configured) with session affinity, real-time path scope enforcement, and speed tuning (`low` for straightforward fixes/unit tests, `high` (default) for complex multi-file features and refactors, `max` + `async` for deep or 1M-context repo-wide blocks). Split **2–4** independent tracks across worktrees and fan out across both pools. For a single L1A task: large-context / repo-wide work prefers **`zcode_run`** (1M-context GLM routing group); standard multi-file edits, bugfixes, and unit tests pick the **idle and healthy** pool (`dsh_run` when both are equally idle on focused edits, or `zcode_run` when the user prefers GLM or context is large).
  - **L1B · First-Pass Aesthetic Frontend & Heavy Refactors (Built-in Claude Opus 5.5)**: Asks in one line whether to switch to Opus 5.5 (preferred for visual taste) or let Gemini 4 Neon handle it when Opus quota is tight; routine follow-ups go back to DSH/ZCode.
  - **Codex Daily Workhorse (`codex_run` / `codex_review`, `gpt-6.2-sol`)**: Routine PR / `verdictMode` cross-reviews, cross-file debugging, fallback coding when DSH/ZCode are busy, and **ChatGPT built-in `image_gen`** (priority raster image generation/editing) with local `images: [...]` attachment support.
  - **Cross-Model Verification & Mutual Fallback**: Medium/high-risk `verdictMode: true` reviews cross model families — DSH code → ZCode or Codex Sol; ZCode code → DSH or Codex Sol; Neon/Opus code → Codex Sol, DSH, or ZCode. If DSH is depleted, recommend ZCode + Codex Sol first; if ZCode is depleted, recommend DSH + Codex Sol first — always report before switching, never silently.
  - **L2 · Throttled Heavy Specialist (`gpt-6.2-astra`)**: Reserved for frontier math/science, unresolved cross-service deadlocks, and 2-failure escalations; implementation and follow-up verification return to DSH/ZCode/Codex Sol.
- **Adaptive Routing & Evidence-Checked Verdicts (`v1.7.0`)**
  - **Adaptive Routing Telemetry (`orchestrator_status.routing`)**: Recommendations are tracked per `taskType` with Thompson Sampling explore/exploit and a 14-day decay, so recent outcomes matter more than stale ones. Each bucket reports a `cold_start` / `warming` / `confident` stage and falls back to a healthy idle pool when the recommendation is unavailable. Pass `taskType` (`feature`, `bugfix`, `test`, `refactor`, `large_context`, `review`) on `dsh_run` / `zcode_run` / `codex_run` calls so outcomes accumulate in the right bucket. `review` is a telemetry tag that follows cross-family verification rules; adaptive worker-pool recommendations cover implementation `taskType`s, and requesting `review` returns an explicit `not_applicable` advisory.
  - **Clean Attribution Across `taskId`s**: Outcomes are grouped per `taskId`, so a quota/rate-limit error only feeds cooldown and quota stats instead of making a pool look unreliable, and reviewer findings only count after the main controller confirms them—unconfirmed false positives never lower a worker's score.
  - **Evidence-Checked Verdicts (`verdictMode: true`)**: Every finding now carries `confidence` (`high` / `medium` / `low`) and `trigger_path` (the call path, condition, or minimal repro). The server grounds cited files and 1-based line ranges against the repository `cwd` and returns `evidenceWarnings` for missing files, directories, path traversal, line ranges past end-of-file or inverted, and blocking findings that are low-confidence or missing a trigger path—while keeping the original findings intact.
  - **Verify Before Rework**: Inspect `verdictEvidenceWarnings` and each blocking finding's `trigger_path` before sending work back. Confirm disputed concurrency/logic findings in source or with a minimal repro, ignore proven reviewer false positives instead of reworking correct code, and remember that pure style/naming suggestions are always `low` and never block `ACCEPTED`.
- **Production Engineering Safeguards (`v1.6.0`)**
  - **Shared Hardened `WorkerPool` Base (`server/lib/worker-pool.mjs`)**: Both DSH and ZCode now share one unified concurrency pool with EPIPE-safe stdio handling, serialized concurrent session resumes, atomic waiter handoffs, and clean terminal disposal.
  - **Parallel Health Checks (`orchestrator_status`)**: Codex CLI, the DSH ACP handshake, and the ZCode app-server handshake are checked concurrently via `Promise.all`, so startup diagnostics return faster.
  - **Clear L1A Tie-Breaker**: Large-context / repo-wide tasks prefer ZCode (1M-context GLM routing group such as `group/glm`); focused multi-file tasks pick an idle and healthy L1A pool; 2–4 independent tracks fan out across both pools.
  - **Event-Driven Zero-Token Wakeup (`server/wait-job.mjs`)**: Watches persisted async job files via `fs.watch` + MCP PID liveness guard and surfaces `taskId`, `taskSummary`, `verdictConsistencyWarning`, and `loopWarning` immediately when background jobs finish—no polling timers.
  - **Pre-Dispatch Cooldown Guard & Report-Before-Fallback**: Differentiates cooldown windows (`rate_limited`: 3m, `quota_exhausted`: 30m, `auth_error`: non-blocking advisory), intercepts calls during active cooldowns (`ignoreCooldown: true` override), notifies the user in one line on any worker error, and never silently switches backends.
  - **Task Tracking (`taskId` / `acceptance`) & Programmatic Loop Brake**: Groups rework attempts, tracks rework metrics in `telemetry`, appends one-sentence acceptance criteria, and flags `loopWarning` (`loopDetected: true`) after 2 consecutive identical non-quota failures or verdict rejections.
  - **Lean Responses, DSH `toolCalls` Compaction & Full Output Spillover**: Compacts verbose Codex command/file-change traces and DSH `toolCalls` (`> 12` calls) while keeping failed entries verbatim and spilling full logs/responses (> `16,000` chars, with no premature 120k truncation) to disk with `outputTotalLines` and extracted middle error lines for on-demand `read_file`. *(Tip: pair with native [`rtk`](https://github.com/rtk-ai/rtk) agent hooks if you also want shell output compression—keep system `git` unwrapped in `PATH`.)*
  - **Committed-Change & Rename Path Guardrails + `diffStat`**: `allowedPaths` / `forbiddenPaths` (protects `.env*` and `.git/` by default) are enforced in DSH ACP permissions and audited across working-tree edits, mid-turn commits (including unborn `HEAD` multi-commits), and `git mv` renames (`--no-renames`).
  - **Resumable Session/Thread Recovery & Stale Worker Reaping**: Propagates confirmed resumable `sessionId` / `threadId` on failures or timeouts (invalidating expired IDs) and automatically reaps stale bound DSH workers after idle timeout.
  - **Single-Pass Acceptance + Quality Verification (`verdictMode: true`)**: Forces fresh read-only context (forbids reusing `threadId` / `sessionId`), checks both acceptance coverage and code quality in one pass, and automatically downgrades contradictory `ACCEPTED` verdicts containing `critical`/`high` findings to `REJECTED`.
  - **Git Worktree Isolation + Non-Redundant Merge Pre-Check**: `worktree_create`, `worktree_list` (read-only `git merge-tree` true conflict check for clean committed branches, falling back cleanly to filename-overlap for dirty uncommitted edits—never duplicating both), and `worktree_cleanup`.

---

## Prerequisites

- **Required**: Antigravity, **Node.js ≥ 18**, **Git**.
- **Optional Backends (install any subset; missing backends degrade gracefully)**:
  - **Codex CLI** (`codex`, signed in with ChatGPT account) — enables `gpt-6.2-sol`, `gpt-6.2-astra`, `codex_review`, and ChatGPT built-in `image_gen`.
  - **DeepSeek Harness** (`dsh`) — enables the 3-worker pooled ACP coding engine (`dsh_run`).
  - **ZCode** (`zcode`) — enables the 3-worker pooled `app-server --stdio` coding engine (`zcode_run`) with 1M-context GLM models (preferring the GLM routing group such as `group/glm` when configured). Auto-detected on `PATH` or (on macOS) at `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`.

---

## Installer Options

```bash
node install.mjs --dry-run                       # Preview without writing files
node install.mjs --dsh-concurrency 4             # Customize DSH ACP worker pool size (1–6)
node install.mjs --zcode-concurrency 4           # Customize ZCode app-server worker pool size (1–6)
node install.mjs --codex-bin /custom/path/codex  # Explicit Codex CLI path
node install.mjs --dsh-bin /custom/path/dsh      # Explicit DSH CLI path
node install.mjs --zcode-bin /custom/path/zcode  # Explicit ZCode binary / app entry path
node install.mjs --uninstall                     # Clean uninstall (keeps other MCP servers)
node install.mjs --uninstall --purge-data        # Uninstall and remove saved jobs/metrics
```

`--zcode-concurrency` overrides `ZCODE_MAX_CONCURRENCY` (default `3`). The installer writes `ZCODE_BIN` on detection and auto-sets `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` when it uses the macOS `ZCode.app` bundle. To pin the ZCode model, set `ZCODE_DEFAULT_PROVIDER` / `ZCODE_DEFAULT_MODEL` in the `codex-dsh-orchestrator.env` block of `mcp_config.json`; omit them to inherit the machine's configured ZCode default.

## MCP Tools (13 Total)

| Category | Tools |
| :--- | :--- |
| **Diagnostics** | `orchestrator_status` |
| **Codex** | `codex_run` (`verdictMode`, `images`, `allowedPaths`, `async`), `codex_review` |
| **DeepSeek Harness** | `dsh_run` (pooled ACP, `verdictMode`, `allowedPaths`, `async`), `dsh_close` |
| **ZCode** | `zcode_run` (pooled `app-server`, `verdictMode`, `allowedPaths`, `forbiddenPaths`, `taskId`, `acceptance`, `async`, `provider`, `model`, `reasoningEffort`), `zcode_close` |
| **Git Worktrees** | `worktree_create`, `worktree_list` (`potentialConflicts`), `worktree_cleanup` |
| **Async Jobs** | `job_status`, `job_cancel`, `job_list` (+ `server/wait-job.mjs` reactive waiter) |

## Development & Tests

```bash
cd server
npm install
npm test
```

## License

MIT
