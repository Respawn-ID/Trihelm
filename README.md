<p align="center">
  <img src="./assets/logo.png" width="128" height="128" alt="Trihelm logo" />
</p>

<h1 align="center">Trihelm</h1>

<p align="center">
  <strong>Autonomous Multi-Model Orchestration Hub for Antigravity</strong><br/>
  English | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/Respawn-ID/Trihelm/releases/tag/v1.12.0"><img src="https://img.shields.io/badge/version-v1.12.0-2563eb" alt="Version v1.12.0" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/MCP%20tools-24-7c3aed" alt="24 MCP Tools" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-dc2626" alt="MITNC-1.0 License" /></a>
</p>

<p align="center">
  Turn <strong>Antigravity</strong> into a single controller that routes coding, large-context refactors, image generation, and independent cross-family code reviews across <strong>any combination</strong> of local <strong>Claude Code CLI</strong> (<code>cc_run</code>), <strong>universal ACP v1 CLIs</strong> (<code>acp_run</code>), <strong>DeepSeek Harness (DSH)</strong>, <strong>ZCode</strong>, <strong>Codex CLI</strong> (role aliases <code>daily</code> / <code>heavy</code> / <code>image</code>), and Antigravity's built-in models — driven by a live hot-reload <code>profile.json</code>, with isolated Git worktrees, adaptive multi-objective routing, lightweight DAG orchestration, evidence-checked verdicts, zero-config local session telemetry + multi-source pricing, and zero-polling async wakeups.
</p>

---

## Architecture at a Glance

```mermaid
flowchart TB
  User["User Request"] --> Main["Antigravity Controller (L0)<br/>Plan · Route · Inspect Diff · Run Tests · Merge"]

  Main -->|"First external delegation:<br/>orchestrator_status → live profile"| Profile["profile.json (hot-reload)<br/>auto-detected families · role aliases"]
  Main -->|"Q&A / Docs / <30-line single file"| Direct["Direct Execution"]
  Main -->|"Coding & Tests (>=2 files or >30 lines)<br/>Multi-Objective Weighted Routing + 14d Decay"| L1A["L1A Active Coding Pools"]
  Main -->|"Multi-Stage / 2–4 Track Graph<br/>dag_run · dag_resume"| DAG["Lightweight DAG Executor<br/>worker · shell · review"]
  Main -->|"First-Pass UI / Heavy Refactor<br/>profile.effective.controller.uiModel"| L1B["Configured UI Model<br/>(asks before switching; null = stay)"]
  Main -->|"Cross-Family Review / Image Gen"| Review["Codex model: daily / image<br/>verdictMode + Evidence Audit"]
  Main -->|"2-Failure Escalation / Hard Deadlocks"| L2["Codex model: heavy<br/>Read-Only Diagnosis"]

  subgraph Pools["Isolated Git Worktrees · Pooled Worker Runtimes"]
    L1A --> CC["Claude Code Pool (cc_run / cc_close)<br/>Hardened CLI · Stream JSON · Exact Tokens"]
    L1A -.-> ACP["Universal ACP v1 Pools (acp_run / acp_close)<br/>auto-discovered or profile.json acpAgents"]
    L1A -.-> DSH["DSH ACP Pool (dsh_run / dsh_close)<br/>optional"]
    L1A -.-> ZCode["ZCode App-Server Pool (zcode_run / zcode_close)<br/>optional"]
    DAG --> CC
    DAG -.-> ACP
    DAG -.-> DSH
    DAG -.-> ZCode
    DAG --> Review
  end

  Profile -.-> L1A
  Profile -.-> L1B
  Profile -.-> Review
  Profile -.-> L2
  CC & ACP & DSH & ZCode -->|"Scope Audit + Local Tests + Grounded Verdict"| Main
```

---

## Quick Start

### Option 1 · Let Your AI Install It (Recommended)

This repository includes a machine-readable [`AGENTS.md`](./AGENTS.md) install playbook. Paste the repo URL into **Antigravity** (or Claude Code / Codex / Cursor) and ask:

> **"Read `AGENTS.md` in `https://github.com/Respawn-ID/Trihelm` and install Trihelm for me."**

Your agent will check Node.js & Git, clone the repo, preview paths with `--dry-run`, run `node install.mjs` without touching other MCP servers, verify `orchestrator_status`, and walk you through a 1-minute `profile.json` personalization.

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

> **Why `~/.gemini/config/mcp_config.json`?** Registering globally avoids an Antigravity plugin-bundled MCP loader issue where tool parameter schemas can drop to `null`, ensuring all 24 MCP tools load cleanly.

Restart Antigravity (or reload MCP servers), then run a quick check:

> *"Check orchestrator status"*

---

## Model Roles & Routing Policy

Trihelm applies routing automatically (`rules/AGENTS.md` + `skills/orchestrate-review/SKILL.md`) and states its routing choice in one line before delegating externally. Explicit user instructions always take precedence. Before the first external delegation, the controller calls `orchestrator_status` once and routes from the **live profile** — never from hardcoded assumptions.

| Tier | Role / Backend | Best Used For |
| :--- | :--- | :--- |
| **L0 · Controller** | **Antigravity Main Model** (current session model) | Planning, codebase reading, docs/config edits, single-file tweaks `< 30` lines, local test execution, `git diff` review, and sequential merges. |
| **L1A · Coding, Refactor & Test Pools** | **Active pools from `profile.activeCodingPools` + registered ACP pools**: Claude Code (`cc_run`), universal ACP v1 (`acp_run`), DSH (`dsh_run`), ZCode (`zcode_run`) | Features, bugfixes, mid-to-heavy refactors, large-context repo-wide edits, algorithms, and unit tests (`>= 2` files or `> 30` lines). Multiple active pools can fan out parallel tracks across worktrees; a single active pool handles all L1A work. Each pool inherits your local CLI model config and honors `primaryCodingPool` + `routing.activeRecommendation`. |
| **L1B · Aesthetic UI & High-Stakes Refactors** | **Configured `controller.uiModel`** (or current model when `null`) | First-pass frontend visual design and high-stakes architectural refactors. If `uiModel` is configured and differs from the current session model, Trihelm asks in one line before switching; if `null`, the current controller model handles it directly. |
| **Cross-Family Review & Image Gen** | **Codex `model: "daily"` / `model: "image"`** | Daily cross-family `verdictMode` reviews, cross-file debugging, fallback coding, and priority raster image generation/editing via built-in `image_gen` (`images: [...]`) when `codex.imageGen` is `"codex"` or `"auto"`. |
| **L2 · Escalation Only** | **Codex `model: "heavy"`** | Throttled specialist for frontier algorithms, deep unresolved deadlocks, or 2-failure escalations (single `read-only` diagnosis; `persistent` is strictly user-opt-in with extended `timeoutMs`; implementation returns to L1A/`daily`). |

**Cross-Family Verification & Quota Safety:**
- Medium/high-risk changes are verified by a backend whose resolved **model family** (`profile.effective.pools[pool].family`, auto-inferred when `"auto"`; Codex is `"openai"`) differs from the authoring backend, in a fresh read-only `verdictMode: true` context.
- **Never silent-switch on quota errors:** rate limits (`3m`), quota exhaustion (`30m`), and auth errors (`advisory`) are tracked in cooldowns, reported in one line with ranked fallback options, and paused for your confirmation.

---

## Personalization (`profile.json`) & Live Hot-Reload

Trihelm v1.12.0 works out of the box on any machine with zero manual configuration: it auto-detects Claude Code's model family from `~/.claude/settings.json`, discovers local ACP v1 CLIs (such as `kimi`, `opencode`, `gemini`, `goose`) on `PATH`, inherits the Codex default model from `~/.codex/config.toml` when profile fields are `null` (while enforcing `profile.json`'s `dailyEffort` / `heavyEffort` defaults when `reasoningEffort` is omitted), scans standalone local CLI sessions into the live monitor without double-counting MCP runs, and prices arbitrary multi-segment gateway models using `models.dev` plus auto-discovered loopback `/v1/models` endpoints. On top of that, Trihelm includes live `PreToolUse` scope enforcement and opt-in caps for `cc_run`, worktree checkpoints/rollback/atomic merge, multi-job `wait-job.mjs --any` wakeups, and the bilingual (`中/EN`) `trihelm_monitor` MCP App live monitor.

To customize, edit the user-owned profile at **`profile.profilePath`** (`~/.gemini/antigravity/plugin_data/codex-dsh-orchestrator/profile.json`). It is **reloaded on demand** — changes take effect on the very next tool call with **no MCP restart** — and **survives all future `node install.mjs` upgrades**.

```json
{
  "primaryCodingPool": "auto",
  "codex": {
    "dailyModel": null,
    "heavyModel": null,
    "imageModel": null,
    "dailyEffort": "medium",
    "heavyEffort": "high",
    "imageGen": "auto"
  },
  "controller": {
    "uiModel": null,
    "notes": []
  },
  "pools": {
    "cc": { "family": "auto", "defaultEffort": "high" },
    "dsh": { "family": "deepseek", "defaultEffort": "high" },
    "zcode": { "family": "glm", "defaultEffort": "high" }
  },
  "acpAgents": {},
  "pricing": {
    "sourceUrl": "https://models.dev/api.json",
    "autoSync": true,
    "ttlHours": 24,
    "autoDiscoverLocalGateway": true,
    "secondaryUrls": [],
    "models": {}
  },
  "monitor": {
    "scanLocalSessions": true,
    "externalSources": []
  }
}
```

- **`codex.dailyModel` / `heavyModel` / `imageModel`**: Pin explicit Codex models, or leave `null` to inherit `~/.codex/config.toml` / the role fallback chain (`imageModel` → `dailyModel` → default, `heavyModel` → `dailyModel` → default). Pass `model: "daily"` / `"heavy"` / `"image"` on `codex_run` / `codex_review`.
- **`codex.dailyEffort` / `heavyEffort`**: Default reasoning effort for each Codex role (`daily` defaults to `"medium"`; `heavy` defaults to `"high"` and accepts freeform values such as `"xhigh"` or rarely `"max"`/`"ultra"`). Applied automatically whenever `reasoningEffort` is omitted on `codex_run` / `codex_review`.
- **`codex.imageGen`**: `"codex"` prefers Codex built-in `image_gen`, `"builtin"` uses Antigravity's `image-generator`, `"auto"` chooses Codex when installed.
- **`primaryCodingPool`**: `"auto"` lets adaptive routing decide, or pin `"cc"` / `"dsh"` / `"zcode"`.
- **`pools[pool].family`**: `"auto"` infers the model family from local CLI config; set explicitly (e.g., `"anthropic"`, `"openai"`, `"deepseek"`, `"google"`) to override cross-family review matching.
- **`pools[pool].defaultEffort`**: Sweet-spot default reasoning effort for that coding pool.
- **`acpAgents`**: Auto-discovered ACP v1 CLIs appear automatically; add or override entries here (`{ "command", "args", "model", "defaultEffort", "family", "maxConcurrency", "enabled" }`) to connect any custom ACP v1 CLI with zero code changes and live hot-reload.
- **`pricing`**: Automatically downloads and caches a compact pricing index from `https://models.dev/api.json` (24h TTL, ETag `304` aware) with multi-segment gateway prefix normalization and reseller-aware family inference, and can automatically supplement pricing from loopback-only `/v1/models` endpoints (`autoDiscoverLocalGateway: true` or explicit `secondaryUrls`). Add entries under `pricing.models` to map a local model to a `models.dev` ID (e.g. `"my-alias": "deepseek/deepseek-flash"`), specify custom USD-per-1M-token rates (`{ "input": 0.15, "output": 0.6, "cache_read": 0.003 }`), or mark flat-rate plans `{ "free": true }`.
- **`monitor`**: `scanLocalSessions: true` automatically scans today's standalone terminal session logs (Claude Code, Kimi Code, DSH, Codex) and merges them into `trihelm_monitor` with automatic deduplication against MCP orchestrated runs. Drop custom JSONL events into `<dataDir>/telemetry-events.jsonl` or declare custom log scanners under `monitor.externalSources`.
- **`controller.uiModel`**: Optional model for first-pass UI work (L1B); `null` means handle in the current controller model without prompting.
- **`controller.notes`**: Freeform custom rules (e.g., reply language/style) honored alongside built-in rules.

**Environment overrides** (set in `codex-dsh-orchestrator.env` inside `mcp_config.json`; used as defaults when profile fields are unset):
`CODEX_DAILY_MODEL`, `CODEX_HEAVY_MODEL`, `CODEX_IMAGE_MODEL`, `TRIHELM_PRIMARY_POOL`, `CC_MODEL_FAMILY`, `TRIHELM_UI_MODEL`, `TRIHELM_IMAGE_GEN`.

---

## Core Capabilities

### 1. Adaptive & Multi-Objective Routing (`v1.7.0` → `v1.8.0`)
- **Thompson Sampling with 14-Day Decay (`server/lib/router.mjs`)**: Tracks clean completion rates per `taskType` (`feature`, `bugfix`, `test`, `refactor`, `large_context`, `general`) using exact log-space Beta/Gamma sampling and reports each bucket's maturity (`cold_start` / `warming` / `confident`), mode (`explore` / `exploit` / `fallback`), and saturation state inside `orchestrator_status.routing`.
- **Weighted Preferences (`v1.8.0`)**: Pass `preference` = `balanced` (default), `quality`, `fast`, or `economy` to `orchestrator_status`, `dag_run`, or `dag_resume`. Candidates are scored on expected success, end-to-end effective duration (including rework), direct-rework evidence, and relative cost, then exposed as `breakdown` + `metrics`.
- **Cost & Soft Budgets**: `CC_COST_WEIGHT` / `DSH_COST_WEIGHT` / `ZCODE_COST_WEIGHT` tune relative cost; `CC_DAILY_SOFT_CALLS` / `DSH_DAILY_SOFT_CALLS` / `ZCODE_DAILY_SOFT_CALLS` add optional daily budget pressure. These only bias ranking—they never hard-block dispatch.
- **Clean Cross-`taskId` Attribution (`server/lib/telemetry.mjs`)**: Quota, rate-limit, auth, and cancellation events never reduce a pool's quality score. Review `REJECTED` verdicts only penalize the original authoring pool after a confirmed, scope-compliant rework—preventing reviewer false positives or failed retries from skewing routing stats.
- **Extensible Worker Registry**: Adding future worker pools only requires registering a profile in `WORKER_PROFILES` (`server/lib/router.mjs`); cold-start exploration and scoring work automatically.

### 2. Lightweight DAG Orchestration (`v1.8.0`)
- **`dag_run` / `dag_resume`**: Describe multi-stage work once—typically 2–4 parallel implementation tracks → deterministic verification → cross-family review—and let the executor schedule nodes by dependency with bounded concurrency (max 4), depth (8), and node count (20).
- **Three Node Kinds (`server/lib/dag.mjs`)**: `worker` nodes reuse pooled backends (`cc` / `acp:<id>` / `dsh` / `zcode` / `codex`) with normal cooldowns and telemetry; `shell` nodes run local commands with **zero LLM cost** (tests, builds, formatting); `review` nodes force fresh read-only `verdictMode` and prefer a different model family from their upstream workers.
- **Checkpointed Local Re-Planning**: Every run persists an atomic checkpoint under `jobs/dags/`. Use `dag_resume` with `patchNodes`, `addNodes`, `rewireDependencies`, or `skipNodes` to fix a failed/paused branch; completed nodes are never re-run.
- **Quota-Safe Pauses**: A quota/rate-limit/cooldown hit pauses the node as `paused_quota` with `reportBeforeFallback: true` and `pausedQuotaNodeIds`, so the controller reports to the user before patching to another backend instead of silently switching.
- **No Double Counting**: Parent `dag_run` / `dag_resume` calls are coordinator jobs; only child backend turns feed daily call counts and `routingStats`.

### 3. Anti-Hallucination & Evidence-Checked Verdicts (`v1.7.0`)
- **Fresh Read-Only Context (`verdictMode: true`)**: Enforces read-only permissions, blocks session/thread reuse, checks acceptance criteria and code quality in a single pass, and auto-downgrades contradictory `ACCEPTED` verdicts that still contain `critical`/`high` findings.
- **Repository-Grounded Evidence Audit (`server/lib/verdict.mjs`)**: Every finding requires `confidence` (`high` / `medium` / `low`) and a concrete `trigger_path`. The server verifies every cited file and 1-based line range against `cwd` — blocking symlink escapes (`realpath` + `O_NOFOLLOW` + post-open `dev`/`ino` checks), detecting binary files, enforcing read byte budgets (`512 KiB` per file / `2 MiB` per verdict), and surfacing `verdictEvidenceWarnings` without discarding original findings.
- **Verify Before Rework**: The controller inspects `verdictEvidenceWarnings` and `trigger_path` (running minimal repros for disputed concurrency/logic claims) before sending work back, ignoring proven reviewer false positives and keeping pure style nits non-blocking (`low`).

### 4. Production Concurrency & Guardrails
- **Zero-Dependency Claude Code Pool (`server/lib/cc-pool.mjs`)**: Drives local `claude -p --output-format stream-json --verbose` across concurrent workers (`CC_MAX_CONCURRENCY`, default 3), with `--resume` session continuity, pre-execution `forbiddenPaths` deny overlays (`--settings`), physical read-only `--tools Read,Grep,Glob` + `--json-schema` verdicts, and exact 4-metric token telemetry (`input`, `cacheRead`, `output`, `thinking`).
- **Unified `WorkerPool` Runtime (`server/lib/worker-pool.mjs`)**: Shared by DSH ACP and ZCode `app-server` pools with independent active leases, strict FIFO same-session waiter handoff, EPIPE-safe stdio, synchronous permission revocation on cancel/settlement, and `SIGTERM` → `SIGKILL` cleanup.
- **Strict Scope Guardrails (`server/lib/scope.mjs`)**: Enforces `allowedPaths` / `forbiddenPaths` (protecting `.env*` and `.git/` by default) across working-tree edits, mid-turn git commits, symlinks, and `git mv` renames, plus accurate `diffStat` summaries.
- **Git Worktree Parallelism (`server/lib/worktree.mjs`)**: `worktree_create`, `worktree_list` (read-only `git merge-tree` true conflict preview for clean branches; file-overlap fallback for dirty edits), and `worktree_cleanup`.
- **Zero-Token Async Wakeup & Loop Brake (`server/wait-job.mjs`)**: Background jobs (`async: true`, 30 min default timeout) wake Antigravity immediately via `fs.watch` without polling loops, spill large responses (`> 16k` chars) to disk with extracted error highlights, and raise `loopWarning` after 2 consecutive identical failures or rejections.
- **Write-Mode Default Async**: Single-tool write delegations (`cc_run` / `dsh_run` / `zcode_run` with `permissionPolicy: "allow_all"`, or `codex_run` with `sandboxMode: "workspace-write"` / `"danger-full-access"`) default to `async: true` with a 30-minute timeout and return a job handle; pass `async: false` to run synchronously. `worktree_create` `copyEnv` is opt-in and defaults to `false`.

### 5. Universal ACP v1 Pool, Local Session Telemetry & Multi-Source Pricing (`v1.12.0`)
- **Universal ACP v1 Worker Pool (`server/lib/acp-pool.mjs`)**: Connects any ACP v1 CLI (auto-discovered on `PATH` or declared in `profile.json` `acpAgents`) via `acp_run` / `acp_close` and DAG `backend: "acp:<id>"`, with pooled concurrency, dynamic `configOptions` negotiation (`model`, `thinking`, `mode`), `verdictMode`, and scope enforcement.
- **Zero-Config Local Session Scanner (`server/lib/external-telemetry.mjs`)**: Automatically discovers today's standalone CLI sessions across Claude Code, Kimi Code, DSH, and Codex, plus `<dataDir>/telemetry-events.jsonl` and custom `monitor.externalSources`, deduplicating against orchestrated MCP sessions so `trihelm_monitor` shows accurate `All / MCP / Local` usage and costs.
- **Multi-Segment & Loopback Gateway Pricing (`server/lib/pricing.mjs`)**: Strips arbitrary gateway prefixes, prefers paid catalog rows over `$0` subscription rows unless `:free`/`plan` is requested, infers true model families behind third-party resellers, and auto-discovers loopback `/v1/models` endpoints as a secondary pricing source.

---

## Prerequisites & Configuration

- **Required**: Antigravity, **Node.js ≥ 18**, **Git**.
- **Optional Backends** (install any subset; missing backends degrade gracefully and `orchestrator_status` probes all backends concurrently):
  - **Claude Code CLI (`claude`)** — zero-dependency concurrent CLI pool (`cc_run` / `cc_close`, `server/lib/cc-pool.mjs`), inheriting `~/.claude/settings.json` with pre-execution `forbiddenPaths` deny overlays, physical read-only `--tools Read,Grep,Glob` + `--json-schema` verdicts, and exact 4-metric token telemetry.
  - **Universal ACP v1 CLIs (`kimi`, `opencode`, `gemini`, `goose`, or custom `profile.json` `acpAgents`)** — auto-discovered or configured pooled ACP v1 workers (`acp_run` / `acp_close`, `server/lib/acp-pool.mjs`).
  - **Codex CLI (`codex`)** — signed in with ChatGPT for `codex_review`, role-based `codex_run` (`model: "daily"` / `"heavy"` / `"image"`), and built-in `image_gen`.
  - **DeepSeek Harness (`dsh`)** — optional pooled ACP worker engine (`dsh_run`, default 3 workers).
  - **ZCode (`zcode`)** — optional pooled `app-server --stdio` engine (`zcode_run`, default 3 workers).

### Installer Options

```bash
node install.mjs --dry-run                       # Preview without writing files
node install.mjs --claude-bin /custom/path/claude # Explicit Claude Code CLI path
node install.mjs --cc-concurrency 4              # Claude Code pool size (1–6, default 3)
node install.mjs --dsh-concurrency 4             # DSH worker pool size (1–6, default 3)
node install.mjs --zcode-concurrency 4           # ZCode worker pool size (1–6, default 3)
node install.mjs --codex-bin /custom/path/codex  # Explicit Codex CLI path
node install.mjs --dsh-bin /custom/path/dsh      # Explicit DSH CLI path
node install.mjs --zcode-bin /custom/path/zcode  # Explicit ZCode entry path
node install.mjs --disable dsh,zcode             # Soft-disable pools (zero subprocess spawning)
node install.mjs --enable dsh,zcode              # Re-enable previously disabled pools
node install.mjs --uninstall                     # Clean uninstall (keeps other MCP servers)
node install.mjs --uninstall --purge-data        # Uninstall and delete saved jobs/metrics
```

Optional environment overrides inside `codex-dsh-orchestrator.env` in `~/.gemini/config/mcp_config.json`:
- **Profile defaults**: `CODEX_DAILY_MODEL`, `CODEX_HEAVY_MODEL`, `CODEX_IMAGE_MODEL`, `TRIHELM_PRIMARY_POOL`, `CC_MODEL_FAMILY`, `TRIHELM_UI_MODEL`, `TRIHELM_IMAGE_GEN` (override `profile.json` defaults when set).
- **Claude Code (`cc`)**: `CLAUDE_BIN`, `CC_DISABLED` (set `"1"` to soft-disable CC), `CC_MAX_CONCURRENCY` (1–6, default 3), `CC_COST_WEIGHT`, `CC_DAILY_SOFT_CALLS`
- **DSH**: `DSH_DISABLED` (set `"1"` to soft-disable DSH with zero subprocess spawning and automatic router/DAG exclusion), `DSH_DEFAULT_PROVIDER`, `DSH_DEFAULT_MODEL`, `DSH_MAX_CONCURRENCY`, `DSH_COST_WEIGHT`, `DSH_DAILY_SOFT_CALLS`
- **ZCode**: `ZCODE_DISABLED` (set `"1"` to soft-disable ZCode with zero subprocess spawning and automatic router/DAG exclusion), `ZCODE_DEFAULT_PROVIDER`, `ZCODE_DEFAULT_MODEL`, `ZCODE_MAX_CONCURRENCY`, `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`, `ZCODE_COST_WEIGHT`, `ZCODE_DAILY_SOFT_CALLS`

`*_COST_WEIGHT` and `*_DAILY_SOFT_CALLS` accept positive numbers. Soft call budgets are a scoring signal for `preference` routing; they do not block calls. Invalid/zero/negative values are ignored safely. Changing `mcp_config.json` env values requires an MCP reload; changing `profile.json` does not.

---

## MCP Tools (24 Total)

| Category | Tools | Key Features |
| :--- | :--- | :--- |
| **Diagnostics & Routing** | `orchestrator_status` | Parallel backend health probes (`cc`, `codex`, `dsh`, `zcode`, plus auto-discovered/configured `acp` agents), live `profile` (`effective`, `detected`, `activeCodingPools`, `availableBackends`, `profilePath`), pool stats, external local session scan summary, pricing status, cooldowns, and adaptive `routing` recommendations (optional `taskType` + `preference`). |
| **Live Monitor (MCP App)** | `trihelm_monitor`, `trihelm_monitor_snapshot` | Bilingual (`中/EN`) interactive live monitor panel (`ui://trihelm/monitor.html`, `text/html;profile=mcp-app`) with dynamic `acp:*` pools, `All / MCP / Local` origin filter, review-before-send modal, one-click `models.dev` + loopback gateway pricing sync, plus raw JSON snapshots of jobs, pools, cooldowns, model telemetry, routing stats, worktrees, pricing, and live profile. |
| **DAG Orchestration** | `dag_run`, `dag_resume` | Multi-stage/parallel `worker` (`cc` / `acp:<id>` / `dsh` / `zcode` / `codex`) + zero-LLM `shell` + read-only `review` nodes, auto-worktree isolation, checkpointed resume with `patchNodes`/`addNodes`/`rewireDependencies`/`skipNodes`, `preference`, async jobs. |
| **Claude Code Pool** | `cc_run`, `cc_close` | Zero-dependency concurrent CLI pool, `--resume` session continuity, live `PreToolUse` scope guard (`hookBlocks`), opt-in `maxBudgetUsd`/`maxTurns`/`maxConsecutiveToolErrors` caps, physical read-only `--tools` + `--json-schema` `verdictMode`, exact 4-metric tokens, `async`. |
| **Universal ACP v1 Pool** | `acp_run`, `acp_close` | Pooled JSON-RPC ACP v1 workers for auto-discovered or `profile.json`-configured `acpAgents`, dynamic `configOptions` negotiation, session continuity, `verdictMode`, `allowedPaths`/`forbiddenPaths`, `async`. |
| **Codex / Review / Image** | `codex_run`, `codex_review` | Role aliases `model: "daily"` / `"heavy"` / `"image"`, role-matched default `reasoningEffort` from `profile.json` + freeform overrides, `verdictMode`, `taskType`, `images`, `allowedPaths`/`forbiddenPaths`, `taskId`/`acceptance`, `async`. |
| **DeepSeek Harness** | `dsh_run`, `dsh_close` | Optional pooled ACP workers, session affinity, `verdictMode`, `taskType`, real-time scope enforcement, `async`. |
| **ZCode** | `zcode_run`, `zcode_close` | Optional pooled `app-server` workers, large-context support, `verdictMode`, `taskType`, real-time scope enforcement, `async`. |
| **Git Worktrees** | `worktree_create`, `worktree_list`, `worktree_cleanup`, `worktree_checkpoint`, `worktree_rollback`, `worktree_merge` | Isolated parallel branches, `copyEnv`, `symlinkDirs`, non-redundant `potentialConflicts` check, full-tree checkpoints/rollback, atomic sequential merge with optional verification and auto-rollback. |
| **Async Jobs** | `job_status`, `job_cancel`, `job_list` | Durable 30-min background execution paired with `server/wait-job.mjs` (including `--any <jobIds...>`) event-driven wakeup; also covers `dag_run` / `dag_resume`. |

---

## Project Layout & Testing

```text
trihelm/
├── install.mjs                 # Zero-dependency cross-platform installer / uninstaller
├── plugin.json                 # Antigravity plugin manifest
├── AGENTS.md                   # AI-agent installation playbook
├── rules/AGENTS.md             # Universal profile-driven routing & verification rules
├── skills/orchestrate-review/  # Full orchestration playbook skill
└── server/
    ├── index.mjs               # MCP stdio server & unified dispatch pipeline
    ├── wait-job.mjs            # Zero-token event-driven async job waiter
    ├── ui/monitor.html         # Self-contained bilingual MCP App monitor UI
    ├── lib/
    │   ├── acp-pool.mjs        # Universal ACP v1 client, pool & agent registry
    │   ├── cc-pool.mjs         # Zero-dependency Claude Code CLI parallel pool
    │   ├── cc-hook.mjs         # Live PreToolUse scope guard for Claude Code
    │   ├── worker-pool.mjs     # Shared hardened concurrency pool base
    │   ├── dsh-pool.mjs        # DeepSeek Harness ACP client & pool
    │   ├── zcode-pool.mjs      # ZCode app-server client & pool
    │   ├── zcode-protocol.mjs  # Pure ZCode protocol & model normalizers
    │   ├── profile.mjs         # Live hot-reload profile, family & ACP discovery
    │   ├── pricing.mjs         # models.dev + loopback /v1/models multi-source pricing
    │   ├── external-telemetry.mjs # Zero-config local CLI session scanner & ingest
    │   ├── router.mjs          # Multi-objective adaptive pool recommender
    │   ├── telemetry.mjs       # v4 metrics, cooldowns, rework & session deduplication
    │   ├── dag.mjs             # Lightweight dynamic DAG validation, scheduling & resume
    │   ├── verdict.mjs         # Structured Verdict schema & grounded evidence audit
    │   ├── scope.mjs           # Path & commit/rename scope guardrails
    │   ├── worktree.mjs        # Git worktree lifecycle, checkpoints & atomic merge
    │   ├── errors.mjs          # Error & quota/rate-limit classifier
    │   ├── output.mjs          # Log compaction & oversized output spillover
    │   └── paths.mjs           # Cross-platform binary & config discovery
    └── test/                   # Automated unit, integration, portability & E2E tests
```

Run the full test suite locally:

```bash
cd server
npm install
npm test
```

## License

[MIT + NO CLAUDE License (`MITNC-1.0`)](./LICENSE) (`LicenseRef-MITNC-1.0`)
