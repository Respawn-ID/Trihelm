<p align="center">
  <img src="./assets/logo.png" width="128" height="128" alt="Trihelm logo" />
</p>

<h1 align="center">Trihelm</h1>

<p align="center">
  <strong>Antigravity 多模型自主编排中枢</strong><br/>
  <a href="./README.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://github.com/Respawn-ID/Trihelm/releases/tag/v1.9.0"><img src="https://img.shields.io/badge/version-v1.9.0-2563eb" alt="Version v1.9.0" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/MCP%20%E5%B7%A5%E5%85%B7-17-7c3aed" alt="17 个 MCP 工具" />
  <img src="https://img.shields.io/badge/license-MIT-64748b" alt="MIT 协议" />
</p>

<p align="center">
  以 <strong>Antigravity</strong> 作为总控，按任务难度与模型特长自动调度本地 <strong>Claude Code CLI</strong>（<code>cc_run</code> 3 路并发池）、可选的 <strong>DeepSeek Harness（DSH）</strong> 与 <strong>ZCode</strong>（支持 <code>DSH_DISABLED=1</code> / <code>ZCODE_DISABLED=1</code> 软停用）、<strong>Codex CLI</strong>（Sol / Astra 与 ChatGPT 内置生图）以及 Antigravity 内建模型——集成 Git Worktree 并行隔离、多目标加权路由、轻量 DAG 编排、带证据核对的独立复查与零轮询异步唤醒。
</p>

---

## 整体架构一览

```mermaid
flowchart TB
  User["你的需求"] --> Main["Antigravity 主控（L0）<br/>拆解规划 · 派单路由 · 看 Diff · 跑测试 · 合并"]

  Main -->|"问答 / 文档配置 / 30 行内单文件小改"| Direct["主控直接完成"]
  Main -->|"常规编码与测试（>=2 文件或 >30 行）<br/>多目标加权推荐 + 14 天衰减"| L1A["L1A 双并发工作池"]
  Main -->|"多阶段 / 2～4 条并行轨道<br/>dag_run · dag_resume"| DAG["轻量 DAG 执行器<br/>worker · shell · review"]
  Main -->|"初版前端视觉设计 / 重型架构重构"| L1B["内建 Claude Opus 5.5<br/>（切换前先询问）"]
  Main -->|"跨家族独立复查 / 生图修图"| Review["Codex Sol（gpt-6.2-sol）<br/>verdictMode + 证据核验"]
  Main -->|"连卡 2 次 / 深层疑难死锁"| L2["Codex Astra（gpt-6.3-astra）<br/>低频只读诊断"]

  subgraph Pools["Git Worktree 隔离 · 并发工作池"]
    L1A --> CC["Claude Code 并发池（3 路）<br/>cc_run / cc_close（加固 CLI · 精确 Token）"]
    L1A -.->|"可选 / DSH_DISABLED=1 软停用"| DSH["DSH ACP 池（软停用）<br/>dsh_run / dsh_close"]
    L1A -.->|"可选 / ZCODE_DISABLED=1 软停用"| ZCode["ZCode App-Server 池（软停用）<br/>zcode_run / zcode_close"]
    DAG --> CC
    DAG -.-> DSH
    DAG -.-> ZCode
    DAG --> Review
  end

  CC & DSH & ZCode -->|"范围核查 + 本地实跑测试 + 证据复核"| Main
```

---

## 快速安装

### 方式一：一句话让 AI 帮你装（推荐）

本仓库自带给 AI 读的 [`AGENTS.md`](./AGENTS.md) 安装说明。把仓库链接发给 **Antigravity**（或 Claude Code / Codex / Cursor），直接说：

> **“读一下 `https://github.com/Respawn-ID/Trihelm` 里的 `AGENTS.md`，帮我安装 Trihelm 插件。”**

AI 会自动检查 Node.js 和 Git、拉取仓库、先用 `--dry-run` 预览路径、执行 `node install.mjs`（不会覆盖你原有的其他 MCP 配置），并在完成后引导你重启验证。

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

> **为什么注册在全局 `mcp_config.json`？** 这样可以绕开 Antigravity 插件内置 MCP 加载器偶尔丢失工具参数定义的问题，保证全部 17 个工具稳定可用。

重启 Antigravity（或重载 MCP Server）后，在对话里问一句 **“检查编排器状态”** 即可验活。

---

## 模型分工与自动路由

装好后你只需要正常提需求，Trihelm 会按规则自动分配并在外派前用一句话说明去向；你也可以随时手动指定想用的模型。

| 层级 | 使用模型 / 工具 | 负责场景 |
| :--- | :--- | :--- |
| **L0 · 主控** | **Antigravity 主模型**（如 Gemini 4 Neon） | 方案拆解、读代码、改文档配置、30 行以内的单文件微调、跑本地测试、审查 `git diff` 并依次合并代码。 |
| **L1A · 编码、1M 大上下文与重构主力** | **Claude Code（`cc_run`，3 路并发池）** *（DSH / ZCode 暂通过 `DSH_DISABLED=1` / `ZCODE_DISABLED=1` 软停用）* | 涉及 `≥ 2` 个文件或 `> 30` 行的功能、修 Bug、中重度重构、1M 整仓大上下文、算法与单元测试统一走 CC 3 路并发池。自动沿用你本机配置（如 DeepSeek 1214、LSP、Context7），写任务事前将 `forbiddenPaths` 注入临时 `permissions.deny`，只读审查物理限制 `--tools Read,Grep,Glob` + `--json-schema`，并回传精确的 4 项 Token 账单。DSH 与 ZCode 保留底层代码，删掉开关即可随时恢复。 |
| **L1B · 初版前端与高危架构重构** | **内建 Claude Opus 5.5** | 初版前端视觉设计与极高难度架构重构。在非 Opus 会话里会先一句话询问是否切换；常规及中重度重构与视觉定型后的增改交给 CC（`cc_run`）省额度。 |
| **复查与生图主力** | **Codex Sol（`gpt-6.2-sol`）** | 负责 CC 改动的跨家族代码复查（`verdictMode`）、跨文件排错、CC 缺额时的兜底编码，以及优先调用 **ChatGPT 内置 `image_gen`** 生图/修图/抠图（支持本地参考图 `images`）。 |
| **L2 · 低频攻坚** | **Codex Astra（`gpt-6.3-astra`）** | 严格控频，仅用于极难算法、久攻不下的并发死锁或连卡 2 次后的单次只读诊断（`persistent` 档位严禁自动启用，仅用户点名并配 2–4 小时超时），落地实现和后续复查交回 CC / Sol。 |

**跨家族复查与额度透明保护：**
- 中高风险改动必须换**不同家族模型**开全新只读会话复查（CC 写 → Codex Sol 审；Neon / Opus / Codex Sol 写 → CC `read_only` + `verdictMode` 或 Codex Sol 审）。
- **绝不静默切通道**：限流（冷却 3 分钟）、额度耗尽（冷却 30 分钟）、登录失效（仅提示不锁死）均自动拦截，并第一时间一句话说明报错与备选方案，等你确认后再切。

---

## 核心能力

### 1. 自适应与多目标加权推荐（`v1.7.0` → `v1.8.0`）
- **带 14 天衰减的汤普森采样（`server/lib/router.mjs`）**：按任务类型（`feature` / `bugfix` / `test` / `refactor` / `large_context` / `general`）持续统计各工作池的实际表现，在“优先用表现稳的池子”和“给新池子/低样本池子试活机会”之间自动平衡；在 `orchestrator_status.routing` 中透明展示成熟度（`cold_start` / `warming` / `confident`）、推荐模式（`explore` / `exploit` / `fallback`）与池子饱和状态。
- **四种偏好（`v1.8.0`）**：`orchestrator_status`、`dag_run`、`dag_resume` 都可以传 `preference`：`balanced`（默认）、`quality`、`fast`、`economy`。服务端会把成功率、返工后的端到端耗时、返工记录和相对成本放在一起比较，并在每个候选里给出 `breakdown` 与 `metrics`，方便你判断为什么推荐这个池子。
- **成本与每日软预算**：`DSH_COST_WEIGHT` / `ZCODE_COST_WEIGHT` 调整相对成本，`DSH_DAILY_SOFT_CALLS` / `ZCODE_DAILY_SOFT_CALLS` 设置可选的每日软预算。它们只影响排序，不会硬拦调用。
- **按 `taskId` 干净归因（`server/lib/telemetry.mjs`）**：额度耗尽、限流、登录失效、取消等环境故障绝不扣模型能力分；复查返回 `REJECTED` 后，只有主控核实并完成合规返工才计入原写代码池的返工扣分，避免审查误判或越界重试污染统计。
- **易于接入新模型**：未来新增工作池只需在 `WORKER_PROFILES` 中登记能力画像，即可自动获得冷启动探索名额与独立统计。

### 2. 轻量 DAG 编排（`v1.8.0`）
- **`dag_run` / `dag_resume`**：把“2～4 条并行实现 → 本地确定性校验 → 跨家族只读复查”这类有依赖关系的活写成一张图，一次跑完。执行器会按依赖顺序调度，限制最多 20 个节点、8 层深度、4 路并发。
- **三种节点（`server/lib/dag.mjs`）**：`worker` 是真正的模型实现（复用 DSH / ZCode / Codex 的并发池、冷却和统计）；`shell` 是**不花模型额度**的本地命令，适合跑测试、构建、格式化；`review` 强制全新只读会话，并优先挑与上游不同家族的模型来复查。
- **断点续跑与就地改图**：每次运行都会把检查点写到 `jobs/dags/`。失败或暂停后，用 `dag_resume` 的 `patchNodes` 改节点、`addNodes` + `rewireDependencies` 插入修复节点、`skipNodes` 跳过确认的误报；已完成的节点不会重跑。
- **额度暂停先汇报**：节点碰到额度/限流/冷却会停在 `paused_quota`，结果里带 `reportBeforeFallback: true` 和 `pausedQuotaNodeIds`。这时先跟用户说清楚哪条轨道停了、做完了什么、建议换谁，确认后再用 `dag_resume` 改后端，不要悄悄换模型。
- **不重复计数**：`dag_run` / `dag_resume` 本身只是协调任务，不会额外记一次每日调用；只有真正跑模型的子节点会进入调用统计和路由统计。

### 3. 防幻觉与证据核验复查（`v1.7.0`）
- **独立只读双检（`verdictMode: true`）**：强制全新只读会话，一次同时检查“需求/验收条件是否做全”和“代码有没有真问题”；若复查模型一边列出严重/高危问题一边又给 `ACCEPTED`，服务端会自动改判为 `REJECTED`。
- **仓库实证硬核验（`server/lib/verdict.mjs`）**：每条问题都要求写明 `confidence`（`high` / `medium` / `low`）和具体 `trigger_path`（触发路径/条件）。服务端自动核对每条引用的真实文件与行号——拦截符号链接越界读取（规范路径 + `O_NOFOLLOW` + 打开后复验 `dev`/`ino`）、识别二进制文件、限制读取字节预算（单文件 `512 KiB` / 单次复查 `2 MiB`），通过 `verdictEvidenceWarnings` 高亮提示可疑幻觉，同时完整保留原始结论。
- **先核实再返工**：主控收到 `REJECTED` 后会先检查 `verdictEvidenceWarnings` 与 `trigger_path`，对有争议的并发或逻辑问题先查源码或跑最小复现；确认是复查方误判就直接忽略，纯风格建议固定为 `low` 不卡主流程。

### 4. 工程级并发与护栏保障
- **统一加固的并发池底座（`server/lib/worker-pool.mjs`）**：DSH 和 ZCode 共用同一套槽位与会话交接逻辑，支持独立租约追踪、同会话严格按顺序交接、`EPIPE` 管道断开防护、取消/结束瞬间同步吊销权限，以及 `SIGTERM` 超时后强制 `SIGKILL` 清理。
- **严格路径护栏（`server/lib/scope.mjs`）**：`allowedPaths` / `forbiddenPaths`（默认保护 `.env*` 和 `.git/`）实时限制写入并全量核查未提交改动、回合内提交、符号链接和 `git mv` 重命名，附带精确 `diffStat`。
- **Git Worktree 并行与冲突预检（`server/lib/worktree.mjs`）**：`worktree_create` / `worktree_cleanup` 隔离并行开发；`worktree_list` 对已提交分支走只读 `git merge-tree` 查真冲突，对未提交改动走文件名重合检查，避免重复报错。
- **零轮询异步唤醒与防死循环（`server/wait-job.mjs`）**：长任务走后台异步（默认 30 分钟超时），跑完后通过文件监听立即唤醒 Antigravity，等待期间零 token 消耗；大输出（超 `16,000` 字）自动落盘并提炼关键报错行，同一非额度错误或复查打回连续 2 次自动触发 `loopWarning` 停下求助。
- **写模式默认异步**：单工具写操作（`codex_run` 使用 `sandboxMode: "workspace-write"` 或 `"danger-full-access"`，`dsh_run` / `zcode_run` 使用 `permissionPolicy: "allow_all"`）默认 `async: true`，按 30 分钟超时执行并直接返回任务句柄；需要同步执行时显式传 `async: false`。`worktree_create` 的 `copyEnv` 为可选项，默认 `false`（不复制环境文件）。

---

## 环境要求与配置

- **必需**：Antigravity、**Node.js ≥ 18**、**Git**。
- **外部后端按需安装（只装其中任意几个也能正常运行，`orchestrator_status` 会并行探测各后端状态）**：
  - **Claude Code CLI（`claude`）**：零依赖 3 路并发池（`cc_run` / `cc_close`，`server/lib/cc-pool.mjs`），沿用 `~/.claude/settings.json`，支持事前 `forbiddenPaths` 拦截、物理只读 `--tools` + `--json-schema` 审查与精确 4 项 Token 统计。
  - **Codex CLI（`codex`）**：登录 ChatGPT 账号，启用 `gpt-6.2-sol`、`gpt-6.3-astra`、`codex_review` 和 ChatGPT 生图/修图。
  - **DeepSeek Harness（`dsh`）**：可选 3 路 ACP 并发池（`dsh_run`，可通过 `DSH_DISABLED=1` 软停用）。
  - **ZCode（`zcode`）**：可选 3 路 `app-server` 并发池（`zcode_run`，可通过 `ZCODE_DISABLED=1` 软停用）。

### 安装脚本常用参数

```bash
node install.mjs --dry-run                       # 仅预览改动，不写入文件
node install.mjs --dsh-concurrency 4             # 设置 DSH 并发数（1～6，默认 3）
node install.mjs --zcode-concurrency 4           # 设置 ZCode 并发数（1～6，默认 3）
node install.mjs --codex-bin /自定义路径/codex     # 指定 codex 路径
node install.mjs --dsh-bin /自定义路径/dsh         # 指定 dsh 路径
node install.mjs --zcode-bin /自定义路径/zcode     # 指定 zcode 入口路径
node install.mjs --uninstall                     # 干净卸载（保留其他 MCP 配置）
node install.mjs --uninstall --purge-data        # 卸载并清理本地任务与统计数据
```

如需固定默认模型或开关后端，可在 `~/.gemini/config/mcp_config.json` 的 `codex-dsh-orchestrator.env` 中配置：
- **Claude Code（`cc`）**：`CLAUDE_BIN`、`CC_DISABLED`（设为 `"1"` 可软停用 CC）、`CC_MAX_CONCURRENCY`（1～6，默认 3）、`CC_COST_WEIGHT`、`CC_DAILY_SOFT_CALLS`
- **DSH**：`DSH_DISABLED`（设为 `"1"` 可软停用 DSH，零进程启动且自动退出路由与 DAG）、`DSH_DEFAULT_PROVIDER`、`DSH_DEFAULT_MODEL`、`DSH_MAX_CONCURRENCY`、`DSH_COST_WEIGHT`、`DSH_DAILY_SOFT_CALLS`
- **ZCode**：`ZCODE_DISABLED`（设为 `"1"` 可软停用 ZCode，零进程启动且自动退出路由与 DAG）、`ZCODE_DEFAULT_PROVIDER`、`ZCODE_DEFAULT_MODEL`、`ZCODE_MAX_CONCURRENCY`、`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`、`ZCODE_COST_WEIGHT`、`ZCODE_DAILY_SOFT_CALLS`

`*_COST_WEIGHT` 和 `*_DAILY_SOFT_CALLS` 只接受正数。软预算只用来影响 `preference` 的排序，不会阻止调用；填 0、负数或非数字会被安全忽略。

---

## 提供的 17 个 MCP 工具

| 分类 | 工具 | 核心能力 |
| :--- | :--- | :--- |
| **状态与推荐** | `orchestrator_status` | 并行检查各后端（`cc`、`codex`、`dsh`、`zcode`）连通性、并发池负载、冷却状态，以及按 `taskType` / `preference` 给出的自适应多目标推荐。 |
| **DAG 编排** | `dag_run`、`dag_resume` | 多阶段/并行的 `worker` + 零模型 `shell` + 只读 `review` 节点，自动隔离 Worktree，支持 `patchNodes` / `addNodes` / `rewireDependencies` / `skipNodes` 断点续跑。 |
| **Claude Code 池** | `cc_run`、`cc_close` | 零依赖 3 路 CLI 并发池、`--resume` 续聊、事前 `forbiddenPaths` deny 拦截、物理只读 `--tools` + `--json-schema` 复查、精确 4 项 Token 账单与异步后台。 |
| **Codex / 复查 / 生图** | `codex_run`、`codex_review` | 支持 `verdictMode`、`taskType`、`images`、路径护栏、`taskId`/`acceptance` 与异步后台。 |
| **DeepSeek Harness** | `dsh_run`、`dsh_close` | 可选 3 路 ACP 并发池、会话亲和、`verdictMode`、`taskType`、实时路径拦截与异步后台（可用 `DSH_DISABLED=1` 软停用）。 |
| **ZCode** | `zcode_run`、`zcode_close` | 可选 3 路 `app-server` 并发池、1M 上下文 GLM、`verdictMode`、`taskType`、实时路径拦截与异步后台（可用 `ZCODE_DISABLED=1` 软停用）。 |
| **Git 并行隔离** | `worktree_create`、`worktree_list`、`worktree_cleanup` | 独立并行分支、`copyEnv`、`symlinkDirs` 与无重复的合并冲突预检。 |
| **异步后台任务** | `job_status`、`job_cancel`、`job_list` | 30 分钟长任务持久化管理，配合 `server/wait-job.mjs` 实现零轮询自动唤醒；`dag_run` / `dag_resume` 也走这套。 |

---

## 目录结构与本地测试

```text
trihelm/
├── install.mjs                 # 零依赖跨平台安装 / 卸载脚本
├── plugin.json                 # Antigravity 插件清单
├── AGENTS.md                   # 给 AI 读的自动安装指南
├── rules/AGENTS.md             # 自主路由与复查核验规则
├── skills/orchestrate-review/  # 完整多模型编排技能手册
└── server/
    ├── index.mjs               # MCP 服务端与统一调度主流程
    ├── wait-job.mjs            # 零轮询事件唤醒脚本
    ├── lib/
    │   ├── cc-pool.mjs         # 零依赖 Claude Code CLI 并发池
    │   ├── worker-pool.mjs     # 共用并发池底座
    │   ├── dsh-pool.mjs        # DeepSeek Harness ACP 客户端与池
    │   ├── zcode-pool.mjs      # ZCode app-server 客户端与池
    │   ├── zcode-protocol.mjs  # 纯协议解析与模型匹配
    │   ├── router.mjs          # 多目标加权自适应推荐引擎
    │   ├── telemetry.mjs       # v4 统计、冷却、返工与端到端耗时归因
    │   ├── dag.mjs             # 轻量 DAG 校验、调度与断点续跑
    │   ├── verdict.mjs         # 结构化复查与仓库实证核验
    │   ├── scope.mjs           # 路径、提交与重命名范围护栏
    │   ├── worktree.mjs        # Git Worktree 管理与冲突预检
    │   ├── errors.mjs          # 报错与额度/限流分类
    │   ├── output.mjs          # 日志折叠与超长输出落盘
    │   └── paths.mjs           # 跨平台路径与配置探测
    └── test/                   # 284 项单元、集成、通用性与端到端测试
```

本地运行全套测试：

```bash
cd server
npm install
npm test
```

## 开源协议

MIT
