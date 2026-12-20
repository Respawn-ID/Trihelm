# AGENTS.md — Automated Installation & Maintenance Guide for AI Agents

This file is written for **AI coding agents** (Antigravity, Claude Code, Codex, Cursor, etc.) asked by a user to install, upgrade, verify, or uninstall **Trihelm** directly from GitHub.

> **Repository role**: Trihelm is a portable multi-model orchestration plugin + MCP server (`codex-dsh-orchestrator`) for **Antigravity**. It installs into `~/.gemini/config/plugins/codex-dsh-orchestrator` and registers its MCP server cleanly in `~/.gemini/config/mcp_config.json`.

## What's New in v1.11.0

- **`cc_run` live `PreToolUse` scope guard + opt-in caps**: write-capable `cc_run` turns install a live `PreToolUse` hook that blocks out-of-scope Write/Edit paths during the turn and surfaces `hookBlocks`; optional `maxBudgetUsd` / `maxTurns` / `maxConsecutiveToolErrors` caps stay unlimited unless explicitly supplied (cap stops preserve partial work + `sessionId` for resume), and `enableScopeHook: false` disables the hook.
- **Worktree checkpoints, rollback & atomic merge**: new MCP tools `worktree_checkpoint`, `worktree_rollback`, and `worktree_merge` plus `autoCheckpoint` / `rollbackOnScopeViolation` on write-capable workers (`cc_run`, `codex_run`, `dsh_run`, `zcode_run`, and DAG worker nodes).
- **MCP Apps live monitor**: new `trihelm_monitor` / `trihelm_monitor_snapshot` tools plus the `ui://trihelm/monitor.html` resource (`text/html;profile=mcp-app`) showing jobs, pools, cooldowns, model telemetry, routing stats, worktrees, and the live profile.
- **Multi-job waits**: `wait-job.mjs --any <jobIds...>` wakes on the first completion; job hints recommend it for parallel jobs.
- **Universal `profile.json` hot-reload & auto-detection (since v1.10.0)**: one user-owned profile at `profile.profilePath` (`~/.gemini/antigravity/plugin_data/codex-dsh-orchestrator/profile.json`) hot-reloads on the next tool call with no MCP restart, survives upgrades, and inherits local CLI defaults when fields are `null`.
- **Role aliases & installer flags**: `codex_run` / `codex_review` accept `model: "daily"` / `"heavy"` / `"image"` and configurable efforts; `--claude-bin`, `--cc-concurrency`, `--disable` / `--enable` configure backends in one command.
- **AI-guided 1-minute onboarding**: Step 6 below personalizes `profile.json` after reload with 2–3 optional questions.
- **Role-based universal rules & playbook**: `rules/AGENTS.md` and `skills/orchestrate-review/SKILL.md` discover live backends via `orchestrator_status` and route by role (L0 / L1A / L1B / Codex daily & heavy / image) and model family without assuming any fixed model lineup.

---

## Non-Negotiable Safety Guardrails

1. **NEVER hand-edit `~/.gemini/config/config.json`** (Antigravity owns that file and stores user settings/permissions there).
2. **NEVER overwrite existing entries in `~/.gemini/config/mcp_config.json`**. Always use `node install.mjs`, which atomically merges only the `codex-dsh-orchestrator` key and preserves every other MCP server.
3. **NEVER move `mcp_config.json` inside `~/.gemini/config/plugins/codex-dsh-orchestrator/`**. Keeping the server registered in global `~/.gemini/config/mcp_config.json` is intentional—it avoids an Antigravity plugin-bundled MCP loader issue where some tool parameter schemas drop to `null`.
4. **Do NOT require Codex, Claude Code, DSH, or ZCode to proceed**. Missing optional backends degrade gracefully; install anyway and clearly report which backends were detected.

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
Run the installer in preview mode first to inspect auto-detected binary paths (`node`, `claude`, `codex`, `dsh`, `zcode`) and target paths:
```bash
node install.mjs --dry-run
```
- Verify `Node.js`, `Plugin dir`, and `MCP config` paths look sane.
- If the user provided custom binary paths or pool sizes, pass `--claude-bin <path>`, `--cc-concurrency <1-6>`, `--codex-bin <path>`, `--dsh-bin <path>`, `--dsh-concurrency <1-6>`, `--zcode-bin <path>`, or `--zcode-concurrency <1-6>`.
- To soft-disable redundant pools up front, pass `--disable <cc,dsh,zcode>` (comma-separated); re-enable later with `--enable <cc,dsh,zcode>`.

### Step 4 · Run Installer
```bash
node install.mjs
```
This automatically:
1. Copies `plugin.json`, `assets/logo.png`, `rules/AGENTS.md`, `skills/orchestrate-review/SKILL.md`, and `server/` into `~/.gemini/config/plugins/codex-dsh-orchestrator`.
2. Installs `@openai/codex-sdk` inside `~/.gemini/config/plugins/codex-dsh-orchestrator/server` via `npm ci --omit=dev`.
3. Auto-detects `node`, `claude`, `codex`, `dsh`, and `zcode` and merges `mcpServers["codex-dsh-orchestrator"]` into `~/.gemini/config/mcp_config.json`.
   - Claude Code is found on `PATH` or via `CLAUDE_BIN`; `--claude-bin <path>` writes `CLAUDE_BIN` explicitly, and `--cc-concurrency <1-6>` sets `CC_MAX_CONCURRENCY` (default 3).
   - ZCode is found on `PATH` or (on macOS) at `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`; the installer writes `ZCODE_BIN` and auto-sets `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` when the app bundle is used.
   - `--zcode-concurrency <1-6>` overrides `ZCODE_MAX_CONCURRENCY` (default 3). Optional `ZCODE_DEFAULT_PROVIDER` / `ZCODE_DEFAULT_MODEL` can pin the ZCode default model in the MCP `env` block.
   - `--disable <cc,dsh,zcode>` / `--enable <cc,dsh,zcode>` toggle `CC_DISABLED` / `DSH_DISABLED` / `ZCODE_DISABLED` in the MCP `env` block (zero subprocess spawning and automatic router/DAG exclusion when disabled). Changing these requires an MCP reload.

*(Optional cleanup: if you cloned into `${TMPDIR:-/tmp}/trihelm-install`, you may remove that temporary clone after `node install.mjs` succeeds, since all runtime files are now copied into `~/.gemini/config/plugins/codex-dsh-orchestrator`.)*

### Step 5 · Handoff & Post-Install Verification
1. Tell the user to **restart Antigravity (or reload MCP servers)** so the `codex-dsh-orchestrator` MCP server starts with all 22 tools.
2. In Antigravity, link the plugin page directly as:
   `[Trihelm](customization://codex-dsh-orchestrator)`
   *(Important: always key `customization://` on the directory name `codex-dsh-orchestrator`, never `Trihelm`.)*
3. Summarize which optional backends were detected:
   - **Claude Code CLI (`claude`)**: ready if `FOUND`; powers the 3-worker `cc_run` / `cc_close` pool (default L1A coding pool with physical read-only `--tools` + `--json-schema` verdicts and exact token telemetry).
   - **Codex CLI (`codex`)**: ready if `FOUND`; otherwise tell the user they can install Codex CLI and sign in to enable `codex_review`, role-based `codex_run` (`daily` / `heavy` / `image`), and built-in `image_gen`.
   - **DeepSeek Harness (`dsh`)**: ready if `FOUND`; optional 3-worker DSH ACP coding pool.
   - **ZCode (`zcode`)**: ready if `FOUND`; optional 3-worker `app-server` coding pool.
4. Once Antigravity reloads, verify live health by calling the MCP tool `orchestrator_status` and confirming `version: "1.11.0"` (the response also exposes `profile` — with `profile.effective`, `profile.detected`, `profile.activeCodingPools`, `profile.availableBackends`, `profile.profilePath` — plus `cc`, `dsh`, `zcode`, `codex`, and `routing` recommendations). Optionally call `trihelm_monitor` to open the live MCP App monitor panel.

### Step 6 · Post-Install Personalization (`profile.json`, ~1 minute)
After `orchestrator_status` succeeds, read the `profile` block and summarize for the user:
- Which backends were detected and which coding pools are active (and why any are soft-disabled).
- The inferred Claude Code model/family (auto-detected from `~/.claude/settings.json`) and any other pool families.
- The Codex default model inherited from `~/.codex/config.toml` (or the profile override, if any).

Then ask **2–3 short optional questions, ONLY where relevant** (skip anything already clear or not applicable):
1. **Redundant coding pools**: If multiple L1A coding pools share the same base model family (or the user wants a cleaner setup), ask whether to soft-disable redundant pools via `node install.mjs --disable <list>` (e.g. `--disable dsh,zcode`). Mention that `--enable <list>` restores them anytime.
2. **Codex models & image generation**: Ask whether to pin specific Codex `dailyModel` / `heavyModel` / `imageModel` in `profile.json` (or leave them `null` to inherit `~/.codex/config.toml`), and whether to prefer Codex built-in `image_gen` (`codex.imageGen: "codex"`, or `"auto"` / `"builtin"`).
3. **Controller preferences**: Ask whether they want a dedicated `controller.uiModel` for first-pass UI design (leave `null` if unset) and any custom `controller.notes` (e.g. reply language or style rules).

Write the user's answers to **`profile.profilePath`** (default `~/.gemini/antigravity/plugin_data/codex-dsh-orchestrator/profile.json`), merging into any existing file rather than discarding unknown fields. Emphasize that:
- `profile.json` **hot-reloads immediately** — changes apply on the very next tool call with **no MCP restart**.
- It is **user-owned and survives all future `node install.mjs` upgrades**.
- Only binary paths and `*_DISABLED` switches live in `mcp_config.json` and require `node install.mjs --disable/--enable` + an MCP reload.

Example `profile.json`:
```json
{
  "primaryCodingPool": "auto",
  "codex": {
    "dailyModel": null,
    "heavyModel": null,
    "imageModel": null,
    "dailyEffort": "medium",
    "heavyEffort": "xhigh",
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
  }
}
```

---

## Upgrade & Uninstall

- **Upgrade**: `git pull` (or fresh clone) and re-run `node install.mjs`. It is idempotent and preserves existing `mcp_config.json` entries plus historical `jobs/`, `metrics.json`, and your `profile.json`.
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
All tests (`portable.test.mjs` and the server unit/integration/E2E suites) must pass with zero personal paths or secrets committed.
