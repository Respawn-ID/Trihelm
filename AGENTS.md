# AGENTS.md — Automated Installation & Maintenance Guide for AI Agents

This file is written for **AI coding agents** (Antigravity, Claude Code, Codex, Cursor, etc.) asked by a user to install, upgrade, verify, or uninstall **Trihelm** directly from GitHub.

> **Repository role**: Trihelm is a portable multi-model orchestration plugin + MCP server (`codex-dsh-orchestrator`) for **Antigravity**. It installs into `~/.gemini/config/plugins/codex-dsh-orchestrator` and registers its MCP server cleanly in `~/.gemini/config/mcp_config.json`.

## What's New in v1.9.0

- **Zero-dependency Claude Code 3-worker parallel pool (`cc_run` / `cc_close`)**: Added `server/lib/cc-pool.mjs` driving local `claude -p --output-format stream-json --verbose` across up to 3 concurrent workers (`CC_MAX_CONCURRENCY`), with `--resume` session continuity, pre-execution `forbiddenPaths` deny overlays (`--settings`), physical read-only `--tools Read,Grep,Glob` + `--json-schema` structured verdicts (`verdictMode: true`), real-time progress streaming, exact 4-metric token accounting (`input`, `cacheRead`, `output`, `thinking`), first-class adaptive router & DAG integration (`backend: "cc"`), and `CLAUDE_BIN` auto-detection in `install.mjs`.
- **Symmetric soft-disable switches (`DSH_DISABLED=1`, `CC_DISABLED=1`, `ZCODE_DISABLED=1`)**: Added `DSH_DISABLED=1` (alias `TRIHELM_DISABLE_DSH`) and `CC_DISABLED=1` (alias `TRIHELM_DISABLE_CC`) mirroring `ZCODE_DISABLED=1` — skipping subprocess spawning completely and automatically excluding disabled pools from routing and DAG execution while keeping code ready for one-line re-enable.
- **GPT-6.3 Astra & DeepSeek 1214 support (`v1.8.2`–`v1.8.3`)**: Codex specialist routing uses `gpt-6.3-astra` (with `persistent` strictly user-opt-in only and `gpt-6.2-sol` as daily workhorse), and all L1A pools (`cc`, `dsh`, `zcode`) support 1M-context routing.
- **Multi-objective weighted routing (`preference`)**: `orchestrator_status` accepts `preference` = `balanced` (default) / `quality` / `fast` / `economy` and now scores pool candidates on expected success, end-to-end effective duration (including rework), direct-rework evidence, and relative cost. Each candidate exposes its `breakdown` + `metrics`. Tune cost pressure with `DSH_COST_WEIGHT` / `ZCODE_COST_WEIGHT`; set optional soft daily call budgets with `DSH_DAILY_SOFT_CALLS` / `ZCODE_DAILY_SOFT_CALLS` (budgets bias scoring only, never hard-block dispatch). Invalid preferences fail fast with a clear error.
- **Lightweight DAG orchestration (`dag_run` / `dag_resume`)**: Describe a multi-stage or 2–4-track graph once and let Trihelm schedule it with real dependency/parallelism limits. Nodes are `worker` (pooled DSH/ZCode/Codex turns with normal cooldown + telemetry), `shell` (zero-LLM local commands for tests/builds), and `review` (fresh read-only cross-family verdict). Results are compact and checkpointed; `dag_resume` supports local re-planning via `patchNodes`, `addNodes`, `rewireDependencies`, and `skipNodes` without re-running completed nodes. A quota/cooldown hit pauses as `paused_quota` with `reportBeforeFallback: true` (report to the user before patching backends).
- **Evidence-checked verdicts (`verdictMode: true`)**: Every finding carries `confidence` (`high` / `medium` / `low`) and `trigger_path` (call path, condition, or minimal reproduction). Verdict parsing grounds cited files and 1-based line ranges against the repository `cwd` and reports `evidenceWarnings` (surfaced as `verdictEvidenceWarnings` on job payloads) for missing files, directories, paths escaping `cwd`, out-of-range or inverted line ranges, and blocking findings that are low-confidence or missing a trigger path—without deleting the original findings.
- **Verify-before-rework**: Inspect `verdictEvidenceWarnings` and each blocking finding's `trigger_path` before dispatching rework; confirm disputed concurrency/logic findings in source or with a minimal repro, ignore proven reviewer false positives, and never let pure style/naming suggestions (always `low`) block `ACCEPTED`.

---

## Non-Negotiable Safety Guardrails

1. **NEVER hand-edit `~/.gemini/config/config.json`** (Antigravity owns that file and stores user settings/permissions there).
2. **NEVER overwrite existing entries in `~/.gemini/config/mcp_config.json`**. Always use `node install.mjs`, which atomically merges only the `codex-dsh-orchestrator` key and preserves every other MCP server.
3. **NEVER move `mcp_config.json` inside `~/.gemini/config/plugins/codex-dsh-orchestrator/`**. Keeping the server registered in global `~/.gemini/config/mcp_config.json` is intentional—it avoids an Antigravity plugin-bundled MCP loader issue where some tool parameter schemas drop to `null`.
4. **Do NOT require Codex, DSH, or ZCode to proceed**. Missing optional backends degrade gracefully; install anyway and clearly report which backends were detected.

---

## Automated Install Procedure (From GitHub)

When a user says *"install Trihelm from `<github-repo-url>`"* or *"set up this repo for me"*, execute these exact steps:

### Step 1 · Preflight Environment Check
Run a single shell check:
```bash
node -v && git --version
```
- Require **Node.js ≥ 18** and **Git**. If Node.js < 18 or missing, stop and tell the user to install Node.js ≥ 18 first.

### Step 2 · Clone (or Pull) the Repository
If you are not already inside a local clone of this repo, clone it to a clean temporary directory (do **not** pollute the user's project repo):
```bash
git clone --depth 1 https://github.com/Respawn-ID/Trihelm.git "${TMPDIR:-/tmp}/trihelm-install"
cd "${TMPDIR:-/tmp}/trihelm-install"
```
*(If the user already cloned the repo locally, run `git pull --ff-only` inside their existing checkout instead.)*

### Step 3 · Dry-Run Preview
Run the installer in preview mode first to inspect auto-detected binary paths (`node`, `codex`, `dsh`, `zcode`) and target paths:
```bash
node install.mjs --dry-run
```
- Verify `Node.js`, `Plugin dir`, and `MCP config` paths look sane.
- If the user provided custom binary paths or pool size, pass `--codex-bin <path>`, `--dsh-bin <path>`, `--dsh-concurrency <1-6>`, `--zcode-bin <path>`, or `--zcode-concurrency <1-6>`.

### Step 4 · Run Installer
```bash
node install.mjs
```
This automatically:
1. Copies `plugin.json`, `assets/logo.png`, `rules/AGENTS.md`, `skills/orchestrate-review/SKILL.md`, and `server/` into `~/.gemini/config/plugins/codex-dsh-orchestrator`.
2. Installs `@openai/codex-sdk` inside `~/.gemini/config/plugins/codex-dsh-orchestrator/server` via `npm ci --omit=dev`.
3. Auto-detects `node`, `codex`, `dsh`, and `zcode` and merges `mcpServers["codex-dsh-orchestrator"]` into `~/.gemini/config/mcp_config.json`.
   - ZCode is found on `PATH` or (on macOS) at `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`; the installer writes `ZCODE_BIN` and auto-sets `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` when the app bundle is used.
   - `--zcode-concurrency <1-6>` overrides `ZCODE_MAX_CONCURRENCY` (default 3). Optional `ZCODE_DEFAULT_PROVIDER` / `ZCODE_DEFAULT_MODEL` can pin the ZCode default model in the MCP `env` block.

*(Optional cleanup: if you cloned into `${TMPDIR:-/tmp}/trihelm-install`, you may remove that temporary clone after `node install.mjs` succeeds, since all runtime files are now copied into `~/.gemini/config/plugins/codex-dsh-orchestrator`.)*

### Step 5 · Handoff & Post-Install Verification
1. Tell the user to **restart Antigravity (or reload MCP servers)** so the `codex-dsh-orchestrator` MCP server starts with all 17 tools.
2. In Antigravity, link the plugin page directly as:
   `[Trihelm](customization://codex-dsh-orchestrator)`
   *(Important: always key `customization://` on the directory name `codex-dsh-orchestrator`, never `Trihelm`.)*
3. Summarize which optional backends were detected:
   - **Claude Code CLI (`claude`)**: ready if `FOUND`; powers the 3-worker `cc_run` / `cc_close` pool (default L1A coding/1M-context pool with physical read-only `--tools` + `--json-schema` verdicts and exact token telemetry).
   - **Codex CLI**: ready if `FOUND`; otherwise tell the user they can install Codex CLI and sign in to enable `gpt-6.2-sol`, `gpt-6.3-astra`, `codex_review`, and ChatGPT built-in `image_gen`.
   - **DeepSeek Harness (`dsh`)**: ready if `FOUND`; optional 3-worker DSH ACP coding pool (soft-disable via `DSH_DISABLED=1`).
   - **ZCode (`zcode`)**: ready if `FOUND`; optional 3-worker `app-server` coding pool (soft-disable via `ZCODE_DISABLED=1`).
4. Once Antigravity reloads, verify live health by calling the MCP tool `orchestrator_status` and confirming `version: "1.9.0"` (the response also exposes `cc`, `dsh`, `zcode`, `codex`, and `routing` recommendations).

---

## Upgrade & Uninstall

- **Upgrade**: `git pull` (or fresh clone) and re-run `node install.mjs`. It is idempotent and preserves existing `mcp_config.json` entries plus historical `jobs/` and `metrics.json`.
- **Uninstall** (keep historical data):
  ```bash
  node install.mjs --uninstall
  ```
- **Full uninstall** (also delete saved `jobs/` and `metrics.json`):
  ```bash
  node install.mjs --uninstall --purge-data
  ```

---

## Development & Test Verification (For Repo Contributors)

When editing files inside this repository, always run the full test suite before committing:
```bash
cd server && npm install && npm test
```
All tests (`v1.2.test.mjs`, `v1.3.test.mjs`, `v1.7-verdict.test.mjs`, `v1.8-e2e.test.mjs`, `portable.test.mjs`, plus the v1.4–v1.6, v1.8 DAG/weighting, and zcode suites) must pass with zero personal paths or secrets committed.
