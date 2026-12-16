<p align="center">
  <img src="./assets/logo.png" width="128" height="128" alt="Trihelm logo" />
</p>

<h1 align="center">Trihelm</h1>

<p align="center">
  <strong>Autonomous Multi-Model Orchestration Hub for Antigravity</strong><br/>
  English | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/Respawn-ID/Trihelm/releases/tag/v1.9.0"><img src="https://img.shields.io/badge/version-v1.9.0-2563eb" alt="Version v1.9.0" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/MCP%20tools-17-7c3aed" alt="17 MCP Tools" />
  <img src="https://img.shields.io/badge/license-MIT-64748b" alt="MIT License" />
</p>

<p align="center">
  Turn <strong>Antigravity</strong> into a single controller that routes coding, large-context refactors, image generation, and independent cross-family code reviews across local <strong>Claude Code CLI</strong> (<code>cc_run</code> 3-worker pool), optional <strong>DeepSeek Harness (DSH)</strong> &amp; <strong>ZCode</strong> (soft-disableable via <code>DSH_DISABLED=1</code> / <code>ZCODE_DISABLED=1</code>), <strong>Codex CLI</strong> (Sol / Astra), and Antigravity's built-in models — with isolated Git worktrees, adaptive multi-objective routing, lightweight DAG orchestration, evidence-checked verdicts, and zero-polling async wakeups.
</p>

---

## Architecture at a Glance

```mermaid
flowchart TB
  User["User Request"] --> Main["Antigravity Controller (L0)<br/>Plan · Route · Inspect Diff · Run Tests · Merge"]

  Main -->|"Q&A / Docs / <30-line single file"| Direct["Direct Execution"]
  Main -->|"Standard Coding & Tests (>=2 files or >30 lines)<br/>Multi-Objective Weighted Routing + 14d Decay"| L1A["L1A Dual Worker Pools"]
  Main -->|"Multi-Stage / 2–4 Track Graph<br/>dag_run · dag_resume"| DAG["Lightweight DAG Executor<br/>worker · shell · review"]
  Main -->|"First-Pass UI Design / Heavy Refactor"| L1B["Built-in Claude Opus 5.5<br/>(Asks Before Switching)"]
  Main -->|"Independent Cross-Family Review / Image Gen"| Review["Codex Sol (gpt-6.2-sol)<br/>verdictMode + Evidence Audit"]
  Main -->|"2-Failure Escalation / Hard Deadlocks"| L2["Codex Astra (gpt-6.3-astra)<br/>Read-Only Diagnosis"]

  subgraph Pools["Isolated Git Worktrees · Pooled Worker Runtimes"]
    L1A --> CC["Claude Code Pool (3 workers)<br/>cc_run / cc_close (Hardened CLI · Stream JSON · Exact Tokens)"]
    L1A -.->|"Optional / DSH_DISABLED=1 to pause"| DSH["DSH ACP Pool (3 workers)<br/>dsh_run / dsh_close (Soft-Disabled)"]
    L1A -.->|"Optional / ZCODE_DISABLED=1 to pause"| ZCode["ZCode App-Server Pool (3 workers)<br/>zcode_run / zcode_close (Soft-Disabled)"]
    DAG --> CC
    DAG -.-> DSH
    DAG -.-> ZCode
    DAG --> Review
  end

  CC & DSH & ZCode -->|"Scope Audit + Local Tests + Grounded Verdict"| Main
```

---

## Quick Start

### Option 1 · Let Your AI Install It (Recommended)

This repository includes a machine-readable [`AGENTS.md`](./AGENTS.md) install playbook. Paste the repo URL into **Antigravity** (or Claude Code / Codex / Cursor) and ask:

> **"Read `AGENTS.md` in `https://github.com/Respawn-ID/Trihelm` and install Trihelm for me."**

Your agent will check Node.js & Git, clone the repo, preview paths with `--dry-run`, run `node install.mjs` without touching other MCP servers, and guide you to verify `orchestrator_status`.

### Option 2 · Manual Install (macOS / Linux / Windows)

```bash
git clone https://github.com/Respawn-ID/Trihelm.git
cd Trihelm
node install.mjs
```

The zero-dependency installer automatically:
1. Installs the **Trihelm** plugin (`plugin.json`, `assets/logo.png`, `rules/`, `skills/`, `server/`) to `~/.gemini/config/plugins/codex-dsh-orchestrator`.
2. Installs the single runtime dependency (`@openai/codex-sdk`) inside `server/`.
3. Auto-detects `node`, `claude`, `codex`, `dsh`, and `zcode` on your system and merges `codex-dsh-orchestrator` into `~/.gemini/config/mcp_config.json` while preserving all existing MCP servers.

> **Why `~/.gemini/config/mcp_config.json`?** Registering globally avoids an Antigravity plugin-bundled MCP loader issue where tool parameter schemas can drop to `null`, ensuring all 17 MCP tools load cleanly.

Restart Antigravity (or reload MCP servers), then run a quick check:

> *"Check orchestrator status"*

---

## Model Roles & Routing Policy

Trihelm applies routing automatically (`rules/AGENTS.md` + `skills/orchestrate-review/SKILL.md`) and states its routing choice in one line before delegating externally. Explicit user instructions always take precedence.

| Tier | Model / Backend | Best Used For |
| :--- | :--- | :--- |
| **L0 · Controller** | **Antigravity Main Model** (e.g., Gemini 4 Neon) | Planning, codebase reading, docs/config edits, single-file tweaks `< 30` lines, local test execution, `git diff` review, and sequential merges. |
| **L1A · Coding, 1M Context & Refactors** | **Claude Code (`cc_run`, 3-worker CLI pool)** *(DSH & ZCode soft-disabled via `DSH_DISABLED=1` / `ZCODE_DISABLED=1`)* | Default 3-worker hardened CLI pool for features, bugfixes, mid-to-heavy refactors, algorithms, 1M repo-wide edits, and unit tests (`>= 2` files or `> 30` lines). Inherits your configured model (e.g., DeepSeek 1214), LSPs, and Context7; enforces pre-execution `forbiddenPaths` deny overlays, physical read-only `--tools Read,Grep,Glob` + `--json-schema` verdicts, and exact 4-metric token telemetry. DSH & ZCode remain built-in behind one-line soft switches. |
| **L1B · Aesthetic UI & High-Stakes Refactors** | **Built-in Claude Opus 5.5** | First-pass frontend visual design and high-stakes architectural refactors. In non-Opus sessions, asks in one line before switching; routine and mid-heavy follow-ups return to CC (`cc_run`). |
| **Review & Image Gen** | **Codex Sol (`gpt-6.2-sol`)** | Daily cross-family `verdictMode` reviews for CC changes, cross-file debugging, fallback coding when CC is depleted, and priority raster image generation/editing via ChatGPT built-in `image_gen` (`images: [...]`). |
| **L2 · Escalation Only** | **Codex Astra (`gpt-6.3-astra`)** | Throttled specialist for frontier algorithms, deep unresolved deadlocks, or 2-failure escalations (single `read-only` diagnosis; `persistent` is strictly user-opt-in with extended `timeoutMs`; implementation returns to CC/Sol). |

**Cross-Family Verification & Quota Safety:**
- Medium/high-risk changes are verified by a **different model family** in a fresh read-only context (CC → Codex Sol; Neon / Opus / Codex Sol → CC `read_only` + `verdictMode` or Codex Sol).
- **Never silent-switch on quota errors:** rate limits (`3m`), quota exhaustion (`30m`), and auth errors (`advisory`) are tracked in cooldowns, reported in one line with ranked fallback options, and paused for your confirmation.

---

## Core Capabilities

### 1. Adaptive & Multi-Objective Routing (`v1.7.0` → `v1.8.0`)
- **Thompson Sampling with 14-Day Decay (`server/lib/router.mjs`)**: Tracks clean completion rates per `taskType` (`feature`, `bugfix`, `test`, `refactor`, `large_context`, `general`) using exact log-space Beta/Gamma sampling and reports each bucket's maturity (`cold_start` / `warming` / `confident`), mode (`explore` / `exploit` / `fallback`), and saturation state inside `orchestrator_status.routing`.
- **Weighted Preferences (`v1.8.0`)**: Pass `preference` = `balanced` (default), `quality`, `fast`, or `economy` to `orchestrator_status`, `dag_run`, or `dag_resume`. Candidates are scored on expected success, end-to-end effective duration (including rework), direct-rework evidence, and relative cost, then exposed as `breakdown` + `metrics`.
- **Cost & Soft Budgets**: `DSH_COST_WEIGHT` / `ZCODE_COST_WEIGHT` tune relative cost; `DSH_DAILY_SOFT_CALLS` / `ZCODE_DAILY_SOFT_CALLS` add optional daily budget pressure. These only bias ranking—they never hard-block dispatch.
- **Clean Cross-`taskId` Attribution (`server/lib/telemetry.mjs`)**: Quota, rate-limit, auth, and cancellation events never reduce a pool's quality score. Review `REJECTED` verdicts only penalize the original authoring pool after a confirmed, scope-compliant rework—preventing reviewer false positives or failed retries from skewing routing stats.
- **Extensible Worker Registry**: Adding future worker pools only requires registering a profile in `WORKER_PROFILES` (`server/lib/router.mjs`); cold-start exploration and scoring work automatically.

### 2. Lightweight DAG Orchestration (`v1.8.0`)
- **`dag_run` / `dag_resume`**: Describe multi-stage work once—typically 2–4 parallel implementation tracks → deterministic verification → cross-family review—and let the executor schedule nodes by dependency with bounded concurrency (max 4), depth (8), and node count (20).
- **Three Node Kinds (`server/lib/dag.mjs`)**: `worker` nodes reuse pooled DSH/ZCode/Codex turns with normal cooldowns and telemetry; `shell` nodes run local commands with **zero LLM cost** (tests, builds, formatting); `review` nodes force fresh read-only `verdictMode` and prefer a different model family from their upstream workers.
- **Checkpointed Local Re-Planning**: Every run persists an atomic checkpoint under `jobs/dags/`. Use `dag_resume` with `patchNodes`, `addNodes`, `rewireDependencies`, or `skipNodes` to fix a failed/paused branch; completed nodes are never re-run.
- **Quota-Safe Pauses**: A quota/rate-limit/cooldown hit pauses the node as `paused_quota` with `reportBeforeFallback: true` and `pausedQuotaNodeIds`, so the controller reports to the user before patching to another backend instead of silently switching.
- **No Double Counting**: Parent `dag_run` / `dag_resume` calls are coordinator jobs; only child backend turns feed daily call counts and `routingStats`.

### 3. Anti-Hallucination & Evidence-Checked Verdicts (`v1.7.0`)
- **Fresh Read-Only Context (`verdictMode: true`)**: Enforces read-only permissions, blocks session/thread reuse, checks acceptance criteria and code quality in a single pass, and auto-downgrades contradictory `ACCEPTED` verdicts that still contain `critical`/`high` findings.
- **Repository-Grounded Evidence Audit (`server/lib/verdict.mjs`)**: Every finding requires `confidence` (`high` / `medium` / `low`) and a concrete `trigger_path`. The server verifies every cited file and 1-based line range against `cwd` — blocking symlink escapes (`realpath` + `O_NOFOLLOW` + post-open `dev`/`ino` checks), detecting binary files, enforcing read byte budgets (`512 KiB` per file / `2 MiB` per verdict), and surfacing `verdictEvidenceWarnings` without discarding original findings.
- **Verify Before Rework**: The controller inspects `verdictEvidenceWarnings` and `trigger_path` (running minimal repros for disputed concurrency/logic claims) before sending work back, ignoring proven reviewer false positives and keeping pure style nits non-blocking (`low`).

### 4. Production Concurrency & Guardrails
- **Unified `WorkerPool` Runtime (`server/lib/worker-pool.mjs`)**: Shared by DSH ACP and ZCode `app-server` pools with independent active leases, strict FIFO same-session waiter handoff, EPIPE-safe stdio, synchronous permission revocation on cancel/settlement, and `SIGTERM` → `SIGKILL` cleanup.
- **Strict Scope Guardrails (`server/lib/scope.mjs`)**: Enforces `allowedPaths` / `forbiddenPaths` (protecting `.env*` and `.git/` by default) across working-tree edits, mid-turn git commits, symlinks, and `git mv` renames, plus accurate `diffStat` summaries.
- **Git Worktree Parallelism (`server/lib/worktree.mjs`)**: `worktree_create`, `worktree_list` (read-only `git merge-tree` true conflict preview for clean branches; file-overlap fallback for dirty edits), and `worktree_cleanup`.
- **Zero-Token Async Wakeup & Loop Brake (`server/wait-job.mjs`)**: Background jobs (`async: true`, 30 min default timeout) wake Antigravity immediately via `fs.watch` without polling loops, spill large responses (`> 16k` chars) to disk with extracted error highlights, and raise `loopWarning` after 2 consecutive identical failures or rejections.
- **Write-Mode Default Async**: Single-tool write delegations (`codex_run` with `sandboxMode: "workspace-write"` / `"danger-full-access"`, or `dsh_run` / `zcode_run` with `permissionPolicy: "allow_all"`) default to `async: true` with a 30-minute timeout and return a job handle; pass `async: false` to run synchronously. `worktree_create` `copyEnv` is opt-in and defaults to `false`.

---

## Prerequisites & Configuration

- **Required**: Antigravity, **Node.js ≥ 18**, **Git**.
- **Optional Backends** (install any subset; missing backends degrade gracefully and `orchestrator_status` probes all backends concurrently):
  - **Claude Code CLI (`claude`)** — zero-dependency 3-worker CLI pool (`cc_run` / `cc_close`, `server/lib/cc-pool.mjs`), inheriting `~/.claude/settings.json` with pre-execution `forbiddenPaths` deny overlays, physical read-only `--tools Read,Grep,Glob` + `--json-schema` verdicts, and exact 4-metric token telemetry.
  - **Codex CLI (`codex`)** — signed in with ChatGPT for `gpt-6.2-sol`, `gpt-6.3-astra`, `codex_review`, and ChatGPT `image_gen`.
  - **DeepSeek Harness (`dsh`)** — optional pooled ACP worker engine (`dsh_run`, default 3 workers; soft-disable with `DSH_DISABLED=1`).
  - **ZCode (`zcode`)** — optional pooled `app-server --stdio` engine (`zcode_run`, default 3 workers; soft-disable with `ZCODE_DISABLED=1`).

### Installer Options

```bash
node install.mjs --dry-run                       # Preview without writing files
node install.mjs --dsh-concurrency 4             # DSH worker pool size (1–6, default 3)
node install.mjs --zcode-concurrency 4           # ZCode worker pool size (1–6, default 3)
node install.mjs --codex-bin /custom/path/codex  # Explicit Codex CLI path
node install.mjs --dsh-bin /custom/path/dsh      # Explicit DSH CLI path
node install.mjs --zcode-bin /custom/path/zcode  # Explicit ZCode entry path
node install.mjs --uninstall                     # Clean uninstall (keeps other MCP servers)
node install.mjs --uninstall --purge-data        # Uninstall and delete saved jobs/metrics
```

Optional environment overrides inside `codex-dsh-orchestrator.env` in `~/.gemini/config/mcp_config.json`:
- **Claude Code (`cc`)**: `CLAUDE_BIN`, `CC_DISABLED` (set `"1"` to soft-disable CC), `CC_MAX_CONCURRENCY` (1–6, default 3), `CC_COST_WEIGHT`, `CC_DAILY_SOFT_CALLS`
- **DSH**: `DSH_DISABLED` (set `"1"` to soft-disable DSH with zero subprocess spawning and automatic router/DAG exclusion), `DSH_DEFAULT_PROVIDER`, `DSH_DEFAULT_MODEL`, `DSH_MAX_CONCURRENCY`, `DSH_COST_WEIGHT`, `DSH_DAILY_SOFT_CALLS`
- **ZCode**: `ZCODE_DISABLED` (set `"1"` to soft-disable ZCode with zero subprocess spawning and automatic router/DAG exclusion), `ZCODE_DEFAULT_PROVIDER`, `ZCODE_DEFAULT_MODEL`, `ZCODE_MAX_CONCURRENCY`, `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`, `ZCODE_COST_WEIGHT`, `ZCODE_DAILY_SOFT_CALLS`

`*_COST_WEIGHT` and `*_DAILY_SOFT_CALLS` accept positive numbers. Soft call budgets are a scoring signal for `preference` routing; they do not block calls. Invalid/zero/negative values are ignored safely.

---

## MCP Tools (17 Total)

| Category | Tools | Key Features |
| :--- | :--- | :--- |
| **Diagnostics & Routing** | `orchestrator_status` | Parallel backend health probes (`cc`, `codex`, `dsh`, `zcode`), pool stats, telemetry summary, cooldowns, and adaptive `routing` recommendations (optional `taskType` + `preference`). |
| **DAG Orchestration** | `dag_run`, `dag_resume` | Multi-stage/parallel `worker` + zero-LLM `shell` + read-only `review` nodes, auto-worktree isolation, checkpointed resume with `patchNodes`/`addNodes`/`rewireDependencies`/`skipNodes`, `preference`, async jobs. |
| **Claude Code Pool** | `cc_run`, `cc_close` | Zero-dependency 3-worker CLI pool, `--resume` session continuity, pre-execution `forbiddenPaths` deny overlays, physical read-only `--tools` + `--json-schema` `verdictMode`, exact 4-metric tokens, `async`. |
| **Codex / Review / Image** | `codex_run`, `codex_review` | `verdictMode`, `taskType`, `images`, `allowedPaths`/`forbiddenPaths`, `taskId`/`acceptance`, `async`. |
| **DeepSeek Harness** | `dsh_run`, `dsh_close` | Optional pooled ACP workers, session affinity, `verdictMode`, `taskType`, real-time scope enforcement, `async` (soft-disable via `DSH_DISABLED=1`). |
| **ZCode** | `zcode_run`, `zcode_close` | Optional pooled `app-server` workers, 1M-context GLM support, `verdictMode`, `taskType`, real-time scope enforcement, `async` (soft-disable via `ZCODE_DISABLED=1`). |
| **Git Worktrees** | `worktree_create`, `worktree_list`, `worktree_cleanup` | Isolated parallel branches, `copyEnv`, `symlinkDirs`, non-redundant `potentialConflicts` check. |
| **Async Jobs** | `job_status`, `job_cancel`, `job_list` | Durable 30-min background execution paired with `server/wait-job.mjs` event-driven wakeup; also covers `dag_run` / `dag_resume`. |

---

## Project Layout & Testing

```text
trihelm/
├── install.mjs                 # Zero-dependency cross-platform installer / uninstaller
├── plugin.json                 # Antigravity plugin manifest
├── AGENTS.md                   # AI-agent installation playbook
├── rules/AGENTS.md             # Autonomous routing & verification rules
├── skills/orchestrate-review/  # Full orchestration playbook skill
└── server/
    ├── index.mjs               # MCP stdio server & unified dispatch pipeline
    ├── wait-job.mjs            # Zero-token event-driven async job waiter
    ├── lib/
    │   ├── cc-pool.mjs         # Zero-dependency Claude Code CLI parallel pool
    │   ├── worker-pool.mjs     # Shared hardened concurrency pool base
    │   ├── dsh-pool.mjs        # DeepSeek Harness ACP client & pool
    │   ├── zcode-pool.mjs      # ZCode app-server client & pool
    │   ├── zcode-protocol.mjs  # Pure ZCode protocol & model normalizers
    │   ├── router.mjs          # Multi-objective adaptive pool recommender
    │   ├── telemetry.mjs       # v4 metrics, cooldowns, rework & effective-duration attribution
    │   ├── dag.mjs             # Lightweight dynamic DAG validation, scheduling & resume
    │   ├── verdict.mjs         # Structured Verdict schema & grounded evidence audit
    │   ├── scope.mjs           # Path & commit/rename scope guardrails
    │   ├── worktree.mjs        # Git worktree lifecycle & merge-tree pre-check
    │   ├── errors.mjs          # Error & quota/rate-limit classifier
    │   ├── output.mjs          # Log compaction & oversized output spillover
    │   └── paths.mjs           # Cross-platform binary & config discovery
    └── test/                   # 284 automated unit, integration, portability & E2E tests
```

Run the full test suite locally:

```bash
cd server
npm install
npm test
```

## License

MIT
