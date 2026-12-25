<p align="center">
  <img src="./assets/logo.png" width="128" height="128" alt="Trihelm logo" />
</p>

<h1 align="center">Trihelm</h1>

<p align="center">
  <strong>Antigravity 多模型自主编排中枢</strong><br/>
  <a href="./README.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://github.com/Respawn-ID/Trihelm/releases/tag/v1.12.0"><img src="https://img.shields.io/badge/version-v1.12.0-2563eb" alt="Version v1.12.0" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/MCP%20%E5%B7%A5%E5%85%B7-24-7c3aed" alt="24 个 MCP 工具" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-dc2626" alt="MITNC-1.0 协议" /></a>
</p>

<p align="center">
  以 <strong>Antigravity</strong> 作为总控，按<strong>任意组合</strong>的本地后端自动调度编码、大上下文重构、生图与跨家族独立复查——包括 <strong>Claude Code CLI</strong>（<code>cc_run</code>）、<strong>通用 ACP v1 CLI</strong>（<code>acp_run</code>）、<strong>DeepSeek Harness（DSH）</strong>、<strong>ZCode</strong>、<strong>Codex CLI</strong>（角色别名 <code>daily</code> / <code>heavy</code> / <code>image</code>）以及 Antigravity 内建模型。由实时热加载的 <code>profile.json</code> 驱动，集成 Git Worktree 并行隔离、多目标加权路由、轻量 DAG 编排、带证据核对的独立复查、零配置本地 CLI 记录自动扫描与多源计费、以及零轮询异步唤醒。
</p>

---

## 整体架构一览

```mermaid
flowchart TB
  User["你的需求"] --> Main["Antigravity 主控（L0）<br/>拆解规划 · 派单路由 · 看 Diff · 跑测试 · 合并"]

  Main -->|"首次外派前：<br/>orchestrator_status → 读取实时 profile"| Profile["profile.json（热加载）<br/>自动推断家族 · 角色别名"]
  Main -->|"问答 / 文档配置 / 30 行内单文件小改"| Direct["主控直接完成"]
  Main -->|"常规编码与测试（>=2 文件或 >30 行）<br/>多目标加权推荐 + 14 天衰减"| L1A["L1A 已启用编码池"]
  Main -->|"多阶段 / 2～4 条并行轨道<br/>dag_run · dag_resume"| DAG["轻量 DAG 执行器<br/>worker · shell · review"]
  Main -->|"初版前端视觉 / 重型架构重构<br/>profile.effective.controller.uiModel"| L1B["已配置的 UI 模型<br/>（切换前先询问；null 则主控直做）"]
  Main -->|"跨家族复查 / 生图修图"| Review["Codex model: daily / image<br/>verdictMode + 证据核验"]
  Main -->|"连卡 2 次 / 深层疑难死锁"| L2["Codex model: heavy<br/>低频只读诊断"]

  subgraph Pools["Git Worktree 隔离 · 并发工作池"]
    L1A --> CC["Claude Code 并发池（cc_run / cc_close）<br/>加固 CLI · 精确 Token"]
    L1A -.-> ACP["通用 ACP v1 并发池（acp_run / acp_close）<br/>自动发现或 profile.json acpAgents"]
    L1A -.-> DSH["DSH ACP 池（dsh_run / dsh_close）<br/>可选"]
    L1A -.-> ZCode["ZCode App-Server 池（zcode_run / zcode_close）<br/>可选"]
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
  CC & ACP & DSH & ZCode -->|"范围核查 + 本地实跑测试 + 证据复核"| Main
```

---

## 快速安装

### 方式一：一句话让 AI 帮你装（推荐）

本仓库自带给 AI 读的 [`AGENTS.md`](./AGENTS.md) 安装说明。把仓库链接发给 **Antigravity**（或 Claude Code / Codex / Cursor），直接说：

> **“读一下 `https://github.com/Respawn-ID/Trihelm` 里的 `AGENTS.md`，帮我安装 Trihelm 插件。”**

AI 会自动检查 Node.js 和 Git、拉取仓库、先用 `--dry-run` 预览路径、执行 `node install.mjs`（不会覆盖你原有的其他 MCP 配置），完成后引导你验证 `orchestrator_status`，并花约 1 分钟帮你个性化 `profile.json`。

### 方式二：手动一键安装（macOS / Linux / Windows）

```bash
git clone https://github.com/Respawn-ID/Trihelm.git
cd Trihelm
node install.mjs
```

零依赖安装脚本会自动完成：
1. 将插件本体、图标（`assets/logo.png`）、自主路由规则和编排技能安装到 `~/.gemini/config/plugins/codex-dsh-orchestrator`；
2. 在 `server/` 中安装唯一运行依赖 `@openai/codex-sdk`；
3. 自动探测本机的 `node`、`claude`、`codex`、`dsh`、`zcode` 路径，将 `codex-dsh-orchestrator` 安全合并进 `~/.gemini/config/mcp_config.json`，完整保留你已有的其他 MCP 配置。

> **为什么注册在全局 `mcp_config.json`？** 这样可以绕开 Antigravity 插件内置 MCP 加载器偶尔丢失工具参数定义的问题，保证全部 24 个工具稳定可用。

重启 Antigravity（或重载 MCP Server）后，在对话里问一句 **“检查编排器状态”** 即可验活。

---

## 模型分工与自动路由

装好后你只需要正常提需求，Trihelm 会按规则自动分配并在外派前用一句话说明去向；你也可以随时手动指定想用的模型。每个会话首次外派前，主控会调用一次 `orchestrator_status` 读取**实时 profile**，再按角色与模型家族路由——不再假定任何固定模型或开关。

| 层级 | 角色 / 后端 | 负责场景 |
| :--- | :--- | :--- |
| **L0 · 主控** | **Antigravity 主模型**（当前会话模型） | 方案拆解、读代码、改文档配置、30 行以内的单文件微调、跑本地测试、审查 `git diff` 并依次合并代码。 |
| **L1A · 编码、重构与测试池** | **`profile.activeCodingPools` 中已启用的池 + 已注册通用 ACP 池**：Claude Code（`cc_run`）、通用 ACP v1（`acp_run`）、DSH（`dsh_run`）、ZCode（`zcode_run`） | 涉及 `≥ 2` 个文件或 `> 30` 行的功能、修 Bug、中重度重构、大上下文整仓修改、算法与单元测试。多个 L1A 池启用时可配合 Worktree 并行扇出；只有一个池时全部 L1A 工作走该池。各池沿用本机 CLI 模型配置，并遵守 `primaryCodingPool` 与 `routing.activeRecommendation`。 |
| **L1B · 初版前端与高危架构重构** | **已配置的 `controller.uiModel`**（为 `null` 时用当前主控模型） | 初版前端视觉设计与极高难度架构重构。若 `uiModel` 已配置且与当前会话模型不同，会先一句话询问是否切换；若为 `null`，直接由当前主控模型处理，不询问未配置的模型。 |
| **跨家族复查与生图主力** | **Codex `model: "daily"` / `model: "image"`** | 负责跨家族 `verdictMode` 复查、跨文件排错、兜底编码；当 `codex.imageGen` 为 `"codex"` 或 `"auto"` 时，优先调用内置 `image_gen` 生图/修图/抠图（支持本地参考图 `images`）。 |
| **L2 · 低频攻坚** | **Codex `model: "heavy"`** | 严格控频，仅用于极难算法、久攻不下的并发死锁或连卡 2 次后的单次只读诊断（`persistent` 档位严禁自动启用，仅用户点名并配 2–4 小时超时），落地实现和后续复查交回 L1A / `daily`。 |

**跨家族复查与额度透明保护：**
- 中高风险改动必须换**不同模型家族**的后端开全新只读会话复查。家族读取 `profile.effective.pools[pool].family`（为 `"auto"` 时由本机 CLI 配置自动推断；Codex 固定为 `"openai"`）。
- **绝不静默切通道**：限流（冷却 3 分钟）、额度耗尽（冷却 30 分钟）、登录失效（仅提示不锁死）均自动拦截，并第一时间一句话说明报错与备选方案，等你确认后再切。

---

## 个性化配置（`profile.json`）与实时热加载

Trihelm v1.12.0 在任何机器上零配置即可工作：自动从 `~/.claude/settings.json` 推断 Claude Code 的模型家族、自动探测本机 `PATH` 上的 ACP v1 CLI（如 `kimi`、`opencode`、`gemini`、`goose`），当 profile 模型字段为 `null` 时继承 `~/.codex/config.toml` 默认模型（未传 `reasoningEffort` 时自动按角色应用 `profile.json` 里的 `dailyEffort` / `heavyEffort`），自动扫描本机独立终端的 CLI 调用记录并去重合并到监控面板，并结合 `models.dev` 与本地回环 `/v1/models` 为多段网关前缀模型准确计费。同时内置 `cc_run` 实时 `PreToolUse` 路径守卫与可选上限、工作树快照/回滚/原子合并、`wait-job.mjs --any` 多任务唤醒，以及中英双语（`中/EN`）的 `trihelm_monitor` MCP App 实时监控面板。

如需自定义，直接编辑归用户所有的配置文件 **`profile.profilePath`**（`~/.gemini/antigravity/plugin_data/codex-dsh-orchestrator/profile.json`）。它**按需热加载**——改完下一次工具调用立即生效，**无需重启 MCP**——并且**在所有后续 `node install.mjs` 升级中都会保留**。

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

- **`codex.dailyModel` / `heavyModel` / `imageModel`**：固定具体 Codex 模型，或留 `null` 继承 `~/.codex/config.toml` / 角色回退链（`imageModel` → `dailyModel` → 默认，`heavyModel` → `dailyModel` → 默认）。在 `codex_run` / `codex_review` 上传 `model: "daily"` / `"heavy"` / `"image"` 即可。
- **`codex.dailyEffort` / `heavyEffort`**：各 Codex 角色的默认推理档位（`daily` 默认 `"medium"`；`heavy` 默认 `"high"`，支持自由档位如 `"xhigh"`，罕见 `"max"` / `"ultra"`）。调用 `codex_run` / `codex_review` 未显式传 `reasoningEffort` 时自动按角色应用。
- **`codex.imageGen`**：`"codex"` 优先用 Codex 内置 `image_gen`，`"builtin"` 用 Antigravity 内建 `image-generator`，`"auto"` 在已安装 Codex 时选 Codex。
- **`primaryCodingPool`**：`"auto"` 由自适应路由决定，也可固定为 `"cc"` / `"dsh"` / `"zcode"`。
- **`pools[pool].family`**：`"auto"` 自动从本机 CLI 配置推断模型家族；也可显式指定（如 `"anthropic"`、`"openai"`、`"deepseek"`、`"google"`）以精确控制跨家族复查匹配。
- **`pools[pool].defaultEffort`**：该编码池的甜点默认推理档位。
- **`acpAgents`**：本机常见 ACP v1 CLI 会自动发现并注册；也可以在这里补充或覆盖任意自定义 ACP v1 CLI（`{ "command", "args", "model", "defaultEffort", "family", "maxConcurrency", "enabled" }`），免改代码、热加载生效。
- **`pricing`**：默认自动从 `https://models.dev/api.json` 拉取并精简缓存价格表（24 小时刷新、支持 ETag `304` 校验），支持剥离多段本地网关前缀、区分付费与免费套餐条目、穿透中转商识别真实模型家族，并自动探测本机回环地址 `/v1/models` 补充报价（`autoDiscoverLocalGateway: true` 或自定义 `secondaryUrls`）。还可在 `pricing.models` 下映射模型别名、自定义每百万 Token 单价或标记 `{ "free": true }`。
- **`monitor`**：`scanLocalSessions: true` 自动扫描当天 Claude Code、Kimi Code、DSH、Codex 的独立终端会话日志，与 MCP 编排调用自动去重后在面板里统一展示；还支持往 `<dataDir>/telemetry-events.jsonl` 投递外部记录，或在 `monitor.externalSources` 中声明自定义日志源。
- **`controller.uiModel`**：初版 UI 任务（L1B）可选的模型；`null` 表示直接由当前主控模型处理、不弹询问。
- **`controller.notes`**：自定义规则（如回复语言/风格），与内置规则一并遵守。

**环境变量覆盖**（写在 `mcp_config.json` 的 `codex-dsh-orchestrator.env` 中；profile 字段未设置时作为默认值）：
`CODEX_DAILY_MODEL`、`CODEX_HEAVY_MODEL`、`CODEX_IMAGE_MODEL`、`TRIHELM_PRIMARY_POOL`、`CC_MODEL_FAMILY`、`TRIHELM_UI_MODEL`、`TRIHELM_IMAGE_GEN`。

---

## 核心能力

### 1. 自适应与多目标加权推荐（`v1.7.0` → `v1.8.0`）
- **带 14 天衰减的汤普森采样（`server/lib/router.mjs`）**：按任务类型（`feature` / `bugfix` / `test` / `refactor` / `large_context` / `general`）持续统计各工作池的实际表现，在“优先用表现稳的池子”和“给新池子/低样本池子试活机会”之间自动平衡；在 `orchestrator_status.routing` 中透明展示成熟度（`cold_start` / `warming` / `confident`）、推荐模式（`explore` / `exploit` / `fallback`）与池子饱和状态。
- **四种偏好（`v1.8.0`）**：`orchestrator_status`、`dag_run`、`dag_resume` 都可以传 `preference`：`balanced`（默认）、`quality`、`fast`、`economy`。服务端会把成功率、返工后的端到端耗时、返工记录和相对成本放在一起比较，并在每个候选里给出 `breakdown` 与 `metrics`，方便你判断为什么推荐这个池子。
- **成本与每日软预算**：`CC_COST_WEIGHT` / `DSH_COST_WEIGHT` / `ZCODE_COST_WEIGHT` 调整相对成本，`CC_DAILY_SOFT_CALLS` / `DSH_DAILY_SOFT_CALLS` / `ZCODE_DAILY_SOFT_CALLS` 设置可选的每日软预算。它们只影响排序，不会硬拦调用。
- **按 `taskId` 干净归因（`server/lib/telemetry.mjs`）**：额度耗尽、限流、登录失效、取消等环境故障绝不扣模型能力分；复查返回 `REJECTED` 后，只有主控核实并完成合规返工才计入原写代码池的返工扣分，避免审查误判或越界重试污染统计。
- **易于接入新模型**：未来新增工作池只需在 `WORKER_PROFILES` 中登记能力画像，即可自动获得冷启动探索名额与独立统计。

### 2. 轻量 DAG 编排（`v1.8.0`）
- **`dag_run` / `dag_resume`**：把“2～4 条并行实现 → 本地确定性校验 → 跨家族只读复查”这类有依赖关系的活写成一张图，一次跑完。执行器会按依赖顺序调度，限制最多 20 个节点、8 层深度、4 路并发。
- **三种节点（`server/lib/dag.mjs`）**：`worker` 是真正的模型实现（复用 `cc` / `acp:<id>` / `dsh` / `zcode` / `codex` 的并发池、冷却和统计）；`shell` 是**不花模型额度**的本地命令，适合跑测试、构建、格式化；`review` 强制全新只读会话，并优先挑与上游不同家族的模型来复查。
- **断点续跑与就地改图**：每次运行都会把检查点写到 `jobs/dags/`。失败或暂停后，用 `dag_resume` 的 `patchNodes` 改节点、`addNodes` + `rewireDependencies` 插入修复节点、`skipNodes` 跳过确认的误报；已完成的节点不会重跑。
- **额度暂停先汇报**：节点碰到额度/限流/冷却会停在 `paused_quota`，结果里带 `reportBeforeFallback: true` 和 `pausedQuotaNodeIds`。这时先跟用户说清楚哪条轨道停了、做完了什么、建议换谁，确认后再用 `dag_resume` 改后端，不要悄悄换模型。
- **不重复计数**：`dag_run` / `dag_resume` 本身只是协调任务，不会额外记一次每日调用；只有真正跑模型的子节点会进入调用统计和路由统计。

### 3. 防幻觉与证据核验复查（`v1.7.0`）
- **独立只读双检（`verdictMode: true`）**：强制全新只读会话，一次同时检查“需求/验收条件是否做全”和“代码有没有真问题”；若复查模型一边列出严重/高危问题一边又给 `ACCEPTED`，服务端会自动改判为 `REJECTED`。
- **仓库实证硬核验（`server/lib/verdict.mjs`）**：每条问题都要求写明 `confidence`（`high` / `medium` / `low`）和具体 `trigger_path`（触发路径/条件）。服务端自动核对每条引用的真实文件与行号——拦截符号链接越界读取（规范路径 + `O_NOFOLLOW` + 打开后复验 `dev`/`ino`）、识别二进制文件、限制读取字节预算（单文件 `512 KiB` / 单次复查 `2 MiB`），通过 `verdictEvidenceWarnings` 高亮提示可疑幻觉，同时完整保留原始结论。
- **先核实再返工**：主控收到 `REJECTED` 后会先检查 `verdictEvidenceWarnings` 与 `trigger_path`，对有争议的并发或逻辑问题先查源码或跑最小复现；确认是复查方误判就直接忽略，纯风格建议固定为 `low` 不卡主流程。

### 4. 工程级并发与护栏保障
- **零依赖 Claude Code 并发池（`server/lib/cc-pool.mjs`）**：驱动本地 `claude -p --output-format stream-json --verbose` 多 worker 并发（`CC_MAX_CONCURRENCY`，默认 3），支持 `--resume` 续聊、事前 `forbiddenPaths` deny 拦截（`--settings`）、物理只读 `--tools Read,Grep,Glob` + `--json-schema` 复查，以及精确 4 项 Token 统计（`input`、`cacheRead`、`output`、`thinking`）。
- **统一加固的并发池底座（`server/lib/worker-pool.mjs`）**：DSH 和 ZCode 共用同一套槽位与会话交接逻辑，支持独立租约追踪、同会话严格按顺序交接、`EPIPE` 管道断开防护、取消/结束瞬间同步吊销权限，以及 `SIGTERM` 超时后强制 `SIGKILL` 清理。
- **严格路径护栏（`server/lib/scope.mjs`）**：`allowedPaths` / `forbiddenPaths`（默认保护 `.env*` 和 `.git/`）实时限制写入并全量核查未提交改动、回合内提交、符号链接和 `git mv` 重命名，附带精确 `diffStat`。
- **Git Worktree 并行与冲突预检（`server/lib/worktree.mjs`）**：`worktree_create` / `worktree_cleanup` 隔离并行开发；`worktree_list` 对已提交分支走只读 `git merge-tree` 查真冲突，对未提交改动走文件名重合检查，避免重复报错。
- **零轮询异步唤醒与防死循环（`server/wait-job.mjs`）**：长任务走后台异步（默认 30 分钟超时），跑完后通过文件监听立即唤醒 Antigravity，等待期间零 token 消耗；大输出（超 `16,000` 字）自动落盘并提炼关键报错行，同一非额度错误或复查打回连续 2 次自动触发 `loopWarning` 停下求助。
- **写模式默认异步**：单工具写操作（`cc_run` / `dsh_run` / `zcode_run` 使用 `permissionPolicy: "allow_all"`，`codex_run` 使用 `sandboxMode: "workspace-write"` 或 `"danger-full-access"`）默认 `async: true`，按 30 分钟超时执行并直接返回任务句柄；需要同步执行时显式传 `async: false`。`worktree_create` 的 `copyEnv` 为可选项，默认 `false`（不复制环境文件）。

### 5. 通用 ACP v1 并发池、本地记录自动扫描与多源计费（`v1.12.0`）
- **通用 ACP v1 工作池（`server/lib/acp-pool.mjs`）**：通过 `acp_run` / `acp_close` 以及 DAG `backend: "acp:<id>"` 接入任意支持 ACP v1 的 CLI（自动探测或由 `profile.json` `acpAgents` 配置），支持并发池、动态 `configOptions` 协商（模型、思考模式、权限模式）、`verdictMode` 复查与范围校验。
- **零配置本地 CLI 记录扫描（`server/lib/external-telemetry.mjs`）**：自动读取当天 Claude Code、Kimi Code、DSH、Codex 的本地会话日志，同时支持 `<dataDir>/telemetry-events.jsonl` 与自定义 `monitor.externalSources`，并与 MCP 编排记录自动去重，面板里可按“全部 / 编排 / 本地”切换查看。
- **多段网关前缀匹配与本地回环 `/v1/models` 补充计费（`server/lib/pricing.mjs`）**：自动剥离任意多层网关前缀，优先匹配付费标准价（仅在显式 `:free`/`plan` 时走免费行），识别中转商背后的真实模型家族，并自动发现本机回环 `/v1/models` 接口作为补充价格源。

---

## 环境要求与配置

- **必需**：Antigravity、**Node.js ≥ 18**、**Git**。
- **外部后端按需安装（只装其中任意几个也能正常运行，`orchestrator_status` 会并行探测各后端状态）**：
  - **Claude Code CLI（`claude`）**：零依赖并发 CLI 池（`cc_run` / `cc_close`，`server/lib/cc-pool.mjs`），沿用 `~/.claude/settings.json`，支持事前 `forbiddenPaths` 拦截、物理只读 `--tools` + `--json-schema` 审查与精确 4 项 Token 统计。
  - **通用 ACP v1 CLI（`kimi`、`opencode`、`gemini`、`goose` 或自定义 `profile.json` `acpAgents`）**：自动探测或配置的通用 ACP v1 并发池（`acp_run` / `acp_close`，`server/lib/acp-pool.mjs`）。
  - **Codex CLI（`codex`）**：登录 ChatGPT 账号，启用 `codex_review`、基于角色的 `codex_run`（`model: "daily"` / `"heavy"` / `"image"`）以及内置生图。
  - **DeepSeek Harness（`dsh`）**：可选 3 路 ACP 并发池（`dsh_run`）。
  - **ZCode（`zcode`）**：可选 3 路 `app-server` 并发池（`zcode_run`）。

### 安装脚本常用参数

```bash
node install.mjs --dry-run                       # 仅预览改动，不写入文件
node install.mjs --claude-bin /自定义路径/claude   # 指定 claude 路径
node install.mjs --cc-concurrency 4              # 设置 Claude Code 并发数（1～6，默认 3）
node install.mjs --dsh-concurrency 4             # 设置 DSH 并发数（1～6，默认 3）
node install.mjs --zcode-concurrency 4           # 设置 ZCode 并发数（1～6，默认 3）
node install.mjs --codex-bin /自定义路径/codex     # 指定 codex 路径
node install.mjs --dsh-bin /自定义路径/dsh         # 指定 dsh 路径
node install.mjs --zcode-bin /自定义路径/zcode     # 指定 zcode 入口路径
node install.mjs --disable dsh,zcode             # 软停用指定池（零子进程启动）
node install.mjs --enable dsh,zcode              # 重新启用已停用的池
node install.mjs --uninstall                     # 干净卸载（保留其他 MCP 配置）
node install.mjs --uninstall --purge-data        # 卸载并清理本地任务与统计数据
```

可在 `~/.gemini/config/mcp_config.json` 的 `codex-dsh-orchestrator.env` 中设置环境变量：
- **Profile 默认值**：`CODEX_DAILY_MODEL`、`CODEX_HEAVY_MODEL`、`CODEX_IMAGE_MODEL`、`TRIHELM_PRIMARY_POOL`、`CC_MODEL_FAMILY`、`TRIHELM_UI_MODEL`、`TRIHELM_IMAGE_GEN`（设置后覆盖 `profile.json` 对应默认值）。
- **Claude Code（`cc`）**：`CLAUDE_BIN`、`CC_DISABLED`（设为 `"1"` 可软停用 CC）、`CC_MAX_CONCURRENCY`（1～6，默认 3）、`CC_COST_WEIGHT`、`CC_DAILY_SOFT_CALLS`
- **DSH**：`DSH_DISABLED`（设为 `"1"` 可软停用 DSH，零进程启动且自动退出路由与 DAG）、`DSH_DEFAULT_PROVIDER`、`DSH_DEFAULT_MODEL`、`DSH_MAX_CONCURRENCY`、`DSH_COST_WEIGHT`、`DSH_DAILY_SOFT_CALLS`
- **ZCode**：`ZCODE_DISABLED`（设为 `"1"` 可软停用 ZCode，零进程启动且自动退出路由与 DAG）、`ZCODE_DEFAULT_PROVIDER`、`ZCODE_DEFAULT_MODEL`、`ZCODE_MAX_CONCURRENCY`、`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`、`ZCODE_COST_WEIGHT`、`ZCODE_DAILY_SOFT_CALLS`

`*_COST_WEIGHT` 和 `*_DAILY_SOFT_CALLS` 只接受正数。软预算只用来影响 `preference` 的排序，不会阻止调用；填 0、负数或非数字会被安全忽略。修改 `mcp_config.json` 中的环境变量需要重载 MCP；修改 `profile.json` 则无需重启，立即生效。

---

## 提供的 24 个 MCP 工具

| 分类 | 工具 | 核心能力 |
| :--- | :--- | :--- |
| **状态与推荐** | `orchestrator_status` | 并行检查各后端（`cc`、`codex`、`dsh`、`zcode` 以及自动发现/配置的 `acp` 代理）连通性、实时 `profile`（`effective`、`detected`、`activeCodingPools`、`availableBackends`、`profilePath`）、并发池负载、本地会话扫描摘要、计费状态、冷却状态，以及按 `taskType` / `preference` 给出的自适应多目标推荐。 |
| **实时监控（MCP App）** | `trihelm_monitor`、`trihelm_monitor_snapshot` | 中英双语（`中/EN`）交互式实时监控面板（`ui://trihelm/monitor.html`，`text/html;profile=mcp-app`），动态展示 `acp:*` 池、支持“全部 / 编排 / 本地”筛选、发送前预览审核弹窗、一键同步 `models.dev` 与本地网关价格表，以及任务、池状态、冷却、模型遥测、路由统计、工作树、计费与实时 profile 的 JSON 快照。 |
| **DAG 编排** | `dag_run`、`dag_resume` | 多阶段/并行的 `worker`（`cc` / `acp:<id>` / `dsh` / `zcode` / `codex`）+ 零模型 `shell` + 只读 `review` 节点，自动隔离 Worktree，支持 `patchNodes` / `addNodes` / `rewireDependencies` / `skipNodes` 断点续跑。 |
| **Claude Code 池** | `cc_run`、`cc_close` | 零依赖并发 CLI 池、`--resume` 续聊、实时 `PreToolUse` 路径守卫（`hookBlocks`）、可选 `maxBudgetUsd`/`maxTurns`/`maxConsecutiveToolErrors` 上限、物理只读 `--tools` + `--json-schema` 复查、精确 4 项 Token 账单与异步后台。 |
| **通用 ACP v1 池** | `acp_run`、`acp_close` | 面向自动探测或 `profile.json` 配置的 `acpAgents` 的通用 ACP v1 并发池，支持动态 `configOptions` 协商、会话续接、`verdictMode`、路径范围核查与异步后台。 |
| **Codex / 复查 / 生图** | `codex_run`、`codex_review` | 角色别名 `model: "daily"` / `"heavy"` / `"image"`、按角色自动继承 `profile.json` 默认 `reasoningEffort` 并支持自由档位覆盖、`verdictMode`、`taskType`、`images`、路径护栏、`taskId`/`acceptance` 与异步后台。 |
| **DeepSeek Harness** | `dsh_run`、`dsh_close` | 可选 ACP 并发池、会话亲和、`verdictMode`、`taskType`、实时路径拦截与异步后台。 |
| **ZCode** | `zcode_run`、`zcode_close` | 可选 `app-server` 并发池、大上下文支持、`verdictMode`、`taskType`、实时路径拦截与异步后台。 |
| **Git 并行隔离** | `worktree_create`、`worktree_list`、`worktree_cleanup`、`worktree_checkpoint`、`worktree_rollback`、`worktree_merge` | 独立并行分支、`copyEnv`、`symlinkDirs`、无重复的合并冲突预检、完整工作树快照/回滚，以及带可选校验与失败自动回滚的原子串行合并。 |
| **异步后台任务** | `job_status`、`job_cancel`、`job_list` | 30 分钟长任务持久化管理，配合 `server/wait-job.mjs`（支持 `--any <jobIds...>`）实现零轮询自动唤醒；`dag_run` / `dag_resume` 也走这套。 |

---

## 目录结构与本地测试

```text
trihelm/
├── install.mjs                 # 零依赖跨平台安装 / 卸载脚本
├── plugin.json                 # Antigravity 插件清单
├── AGENTS.md                   # 给 AI 读的自动安装指南
├── rules/AGENTS.md             # 通用、profile 驱动的自主路由与复查规则
├── skills/orchestrate-review/  # 完整多模型编排技能手册
└── server/
    ├── index.mjs               # MCP 服务端与统一调度主流程
    ├── wait-job.mjs            # 零轮询事件唤醒脚本
    ├── ui/monitor.html         # 零外链中英双语 MCP App 监控面板
    ├── lib/
    │   ├── acp-pool.mjs        # 通用 ACP v1 客户端、并发池与代理注册表
    │   ├── cc-pool.mjs         # 零依赖 Claude Code CLI 并发池
    │   ├── cc-hook.mjs         # Claude Code 实时 PreToolUse 路径守卫
    │   ├── worker-pool.mjs     # 共用并发池底座
    │   ├── dsh-pool.mjs        # DeepSeek Harness ACP 客户端与池
    │   ├── zcode-pool.mjs      # ZCode app-server 客户端与池
    │   ├── zcode-protocol.mjs  # 纯协议解析与模型匹配
    │   ├── profile.mjs         # 热加载 profile、模型家族与 ACP 自动发现
    │   ├── pricing.mjs         # models.dev + 本地回环 /v1/models 多源计费
    │   ├── external-telemetry.mjs # 零配置本地 CLI 会话扫描与外部投递
    │   ├── router.mjs          # 多目标加权自适应推荐引擎
    │   ├── telemetry.mjs       # v4 统计、冷却、返工与编排会话去重
    │   ├── dag.mjs             # 轻量 DAG 校验、调度与断点续跑
    │   ├── verdict.mjs         # 结构化复查与仓库实证核验
    │   ├── scope.mjs           # 路径、提交与重命名范围护栏
    │   ├── worktree.mjs        # Git Worktree 管理、快照与原子合并
    │   ├── errors.mjs          # 报错与额度/限流分类
    │   ├── output.mjs          # 日志折叠与超长输出落盘
    │   └── paths.mjs           # 跨平台路径与配置探测
    └── test/                   # 自动化单元、集成、通用性与端到端测试
```

本地运行全套测试：

```bash
cd server
npm install
npm test
```

## 许可协议

[MIT + NO CLAUDE License（`MITNC-1.0`）](./LICENSE)（`LicenseRef-MITNC-1.0`）
