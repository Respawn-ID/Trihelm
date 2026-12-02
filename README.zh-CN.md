<p align="center">
  <img src="./assets/logo.png" width="128" height="128" alt="Trihelm logo" />
</p>

<h1 align="center">Trihelm</h1>

<p align="center">
  <strong>Antigravity 多模型自主编排中枢</strong><br/>
  <a href="./README.md">English</a> | 简体中文
</p>

<p align="center">
  以 Antigravity 为总控，自动按任务难度和模型特长调度本地 DeepSeek Harness（3 路并发池）、ZCode（`app-server` 3 路并发池，支持 1M 上下文）、Codex CLI（GPT-6.2 Sol / Astra 与 ChatGPT 内置生图）以及 Antigravity 内建模型，自带 Git Worktree 并行隔离、独立只读复查与零轮询事件唤醒。
</p>

---

## 一句话让你的 AI 自动安装（推荐）

本仓库根目录自带专门给 AI 读的 [`AGENTS.md`](./AGENTS.md) 安装剧本。你不需要手动折腾配置，直接把仓库链接发给你的 **Antigravity**（或 Claude Code / Codex / Cursor），说一句：

> **“读一下 `https://github.com/Respawn-ID/Trihelm` 里的 `AGENTS.md`，帮我安装 Trihelm 插件。”**

AI 会自动检查 Node.js 和 Git、拉取仓库、先用 `--dry-run` 预览路径、运行 `node install.mjs`（绝不覆盖你原有的其他 MCP 配置），并在最后引导你重启验证。

---

## 手动一键安装（macOS / Linux / Windows）

```bash
git clone https://github.com/Respawn-ID/Trihelm.git
cd Trihelm
node install.mjs
```

零依赖安装脚本会自动完成三件事：
1. 把插件本体、图标（`assets/logo.png`）、自主路由规则和技能手册安装到 `~/.gemini/config/plugins/codex-dsh-orchestrator`；
2. 在 `server/` 里自动安装唯一运行依赖 `@openai/codex-sdk`；
3. 自动探测你电脑上的 `node`、`codex`、`dsh`、`zcode` 路径，把 `codex-dsh-orchestrator` 安全合并进 `~/.gemini/config/mcp_config.json`（保留你原有的所有其他 MCP 配置）。ZCode 装在 PATH 里就能找到，macOS 上也会自动查 `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`。

> **为什么注册在全局 `mcp_config.json`？** 这样可以绕开 Antigravity 插件内置 MCP 加载器偶尔丢工具参数的问题，确保全部 13 个工具稳定加载。

安装完成后重启 Antigravity（或重载 MCP Server），在聊天框里问一句 **“检查编排器状态”** 即可验活。

---

## 它帮你自动做什么

装好后，平时像正常聊天一样提需求就行，不用每次手动挑模型，Trihelm 会自动分流并在外派前一句话告诉你：

| 场景 | 自动交给谁 | 说明 |
| :--- | :--- | :--- |
| **问答 / 读代码 / 文档配置微调 / 30 行内单文件小改** | **Antigravity 主控（Gemini 4 Neon）** | 严格限定小改动直接完成，不再顺手把多文件需求或大段测试留在主控里自己硬写 |
| **常规功能开发 / 修 Bug / 写单元测试（≥ 2 个文件或 > 30 行）** | **DeepSeek Harness + ZCode 双主力（`dsh_run` / `zcode_run`）** | 两个都是默认主力，可以任选一个，也可以拆开并行：DSH 走 3 路 ACP 并发池，ZCode 走 3 路 `app-server` 并发池（1M 上下文 GLM 模型，优先走 GLM 路由组如 `group/glm` 或本机默认模型）。简单修 Bug、样板代码和单测用 `low` 提速，默认 `high` 处理多文件复杂功能，整仓大改再用 `max`；拆成 2～4 条独立轨道时，直接分到两个池子里跑。只有一个任务时按任务形态选：文件多、跨模块读得多或整仓大改优先 **ZCode**（1M 上下文 GLM）；常规多文件改动、修 Bug 和单测挑当前空闲且健康的池子，两边都空闲就默认 DSH，你更想用 GLM 或上下文偏大就走 ZCode。 |
| **初版前端美学设计 / 复杂多文件重构** | **Antigravity 内建 Claude Opus 5.5** | 遇到初版视觉设计会先一句话问你要不要切 Opus 5.5（审美更好）；如果 Opus 没额度就由 Gemini 4 Neon 接手，视觉定型后的常规增补交给 DSH 或 ZCode 省额度 |
| **日常代码复查 / 跨文件排错 / 生图修图** | **Codex Sol（`gpt-6.2-sol`）** | 日常主力；生图/修图/透明背景抠图优先走 **ChatGPT 内置 `image_gen`**（无需额外 `OPENAI_API_KEY`），支持传本地参考图 `images`；DSH / ZCode 都忙或没额度时也能兜底编码 |
| **极难算法 / 深层并发死锁 / 连卡 2 次** | **Codex Astra（`gpt-6.2-astra`）** | 严格控频，只在真正攻不下的硬骨头上单次只读诊断，不浪费在日常小活上；落地和后续复查交回 DSH / ZCode / Sol |

重要改动需要换模型复查时，尽量找不同模型：DSH 写的代码交给 **ZCode** 或 **Codex Sol**；ZCode 写的代码交给 **DSH** 或 **Codex Sol**；Neon / Opus 写的代码交给 **Codex Sol**、**DSH** 或 **ZCode**。哪边没额度就换另一边：DSH 空了先推荐 **ZCode 和 Codex Sol**，ZCode 空了先推荐 **DSH 和 Codex Sol**。换之前一定先说明情况、等你确认，绝不悄悄切走。

### 自适应路由与复查证据核对（`v1.7.0`）
- **按任务类型积累路由表现（`orchestrator_status.routing`）**：服务端会按任务类型分别记录各池子最近的表现，用 Thompson Sampling 在“继续用表现更好的那个”和“换一个试试”之间做平衡，并按 14 天衰减让旧结果慢慢变轻。每个类型会标出当前处在 `cold_start`（样本太少）、`warming`（开始有倾向）还是 `confident`（样本足够）阶段；建议的池子不可用时会回退到其他健康且空闲的池子。派单时请带上 `taskType`（`feature` / `bugfix` / `test` / `refactor` / `large_context` / `review`），统计才会记到正确的类别里。`review` 只是遥测标签，复查遵循跨模型家族的验证规则；自适应池推荐只覆盖实现类 `taskType`，请求 `review` 时会明确返回 `not_applicable` 提示。
- **按 `taskId` 分开记账**：同一条任务线复用同一个 `taskId`，不同任务互不影响。遇到额度不足或限流，只会记进冷却和配额，不会让这个池子显得“能力不行”；复查方提出的问题要等主控核实后才计数，没被证实的误报不会拉低任何池子的评分。
- **复查结论要带证据（`verdictMode: true`）**：每条问题现在都要写 `confidence`（`high` / `medium` / `low`）和 `trigger_path`（具体调用路径、触发条件或最小复现）。服务端会拿它和仓库里的真实文件、行号核对：文件不存在、指向目录、路径越出工作目录、行号超过文件长度或行范围倒着写时，会在 `evidenceWarnings` 里给出提醒（任务结果里是 `verdictEvidenceWarnings`），同时完整保留原始复查结论，不会偷偷删掉。
- **返工前先核实**：收到 `REJECTED` 后，先看 `verdictEvidenceWarnings` 和每条阻断问题的 `trigger_path`；并发、状态机、逻辑类的争议，先在源码里确认或跑一个最小复现，确认是复查方看错了就直接忽略，别让 worker 去改本来没问题的代码。纯风格、命名、个人偏好类建议只算 `low`，不会挡住 `ACCEPTED`。

### 核心工程保障（`v1.6.0`）
- **DSH 和 ZCode 共用一套并发池底座（`server/lib/worker-pool.mjs`）**：两边现在用同一套并发池实现，stdio 管道断开时不会把进程带崩，同一会话的续接会排队执行，等待中的任务交接不会丢失，结束时能干净退出并释放资源。
- **状态检查并行执行（`orchestrator_status`）**：Codex CLI、DSH ACP 和 ZCode app-server 的连通检查会同时进行，启动排查更快。
- **L1A 单任务分流更明确**：大上下文 / 整仓任务优先 ZCode（1M 上下文 GLM 路由组如 `group/glm`）；常规多文件改动挑空闲且健康的池子；2～4 条独立轨道同时分到两个池子并行。
- **零计时器事件唤醒（`server/wait-job.mjs`）**：长任务走异步后台，跑完后 100ms 内自动唤醒 Antigravity，并在唤醒摘要中直接带上 `taskId`、返工统计、复查一致性提示和连续报错刹车标记，等待期间不消耗 token、不设轮询计时器。
- **ZCode 并发池与 1M 上下文**：`zcode_run` 走本机 `zcode app-server --stdio`，默认 3 路并发；默认沿用本机 ZCode 已选好的模型，支持 1M 上下文的整仓任务，收尾用 `zcode_close` 释放会话。简单活、样板代码和单测用 `low`，复杂多文件用 `high`，整仓大改再用 `max`。
- **派发前冷却拦截与透明额度保护**：按错误类型分时长冷却（临时限流 3 分钟、额度耗尽 30 分钟、登录失效仅提示不锁死），冷却期内自动提前拦截提醒（可传 `ignoreCooldown: true` 强行重试）；任何外派出错第一时间一句话通知，遇到额度空 **0 次重试、绝不静默偷切其他通道**。
- **任务串联与重复报错自动刹车**：支持传入 `taskId` 和一句话 `acceptance`（验收条件），自动统计返工次数；同一非额度报错或独立复核连续退回 ≥ 2 次时自动标出 `loopWarning`，防止廉价模型反复撞墙。
- **返回瘦身、DSH 工具调用折叠与完整落盘**：自动压缩 `codex_run` 冗长的通过命令记录和 `dsh_run` 超过 12 条的 `toolCalls`（所有失败调用和最近 4 条成功调用保留在返回里，完整记录落盘到 `toolCallsLogFile`）；去掉 DSH 120k 提前截断，超 `16,000` 字的外派回复完整落盘到 `outputFile` 并附上总行数和关键报错行，主控用自带 `read_file` 按行看即可。*(如需进一步压缩日常终端命令输出，可本机搭配原生 [`rtk`](https://github.com/rtk-ai/rtk) 的 Agent Hook 模式，注意不要替换系统 `PATH` 里的 `git` 命令。)*
- **单次双检与复查结论防自相矛盾**：重要/高风险改动或发 PR 前开全新只读会话找另一个模型独立复查，一次同时核对“需求/验收条件是否漏做”和“代码质量有没有问题”；如果模型一边报出严重/高危问题一边又给 `ACCEPTED`，服务端会自动改判为 `REJECTED` 并附带提醒（同时防止外派模型靠删改原有测试来蒙混过关）。
- **全量路径护栏（含已提交与重命名）& 断点续接**：`allowedPaths` / `forbiddenPaths`（默认保护 `.env*` 和 `.git/`）不仅检查未提交改动，还会把外派期间自己做的 `git commit`（含空仓库多次提交）以及 `git mv` 重命名绕过全部查出来并准确统计增删行数；外派中途报错或超时时，会透传可续接的 `sessionId` / `threadId`（已过期会话自动作废），并自动回收长时间闲置的旧 DSH 绑定进程。
- **Git 并行隔离 & 合并预检二选一**：`worktree_create` / `worktree_cleanup` 隔离并行改动；`worktree_list` 按状态二选一预检冲突——已提交的干净分支走只读 `git merge-tree` 查真冲突（含与主分支合并检查），有未提交改动时退回文件名重合检查，绝不重复报错。

---

## 环境要求

- **必需**：Antigravity、**Node.js ≥ 18**、**Git**。
- **外部后端按需安装（只装其中一个也能正常运行，不会报错卡死）**：
  - **Codex CLI**（登录 ChatGPT 账号）→ 解锁 `gpt-6.2-sol`、`gpt-6.2-astra`、`codex_review` 和 ChatGPT 生图/修图。
  - **DeepSeek Harness（`dsh`）** → 解锁 3 路并发编码池；**支持任意官方模型名（如 `deepseek-flash` / `deepseek-v4-pro`）或第三方路由组名（如 `auto/deepseek-v4.1-flash`）**，默认直接沿用你在 DSH 里选好的模型，也能自动做跨名称映射。
  - **ZCode（`zcode`）** → 解锁 3 路 `app-server` 并发编码池（`zcode_run`），支持 1M 上下文 GLM 模型（优先使用 GLM 路由组如 `group/glm` 或你本机配置的默认模型）；装在 PATH 里即可，macOS 上也会自动从 `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs` 找。

---

## 安装脚本常用参数

```bash
node install.mjs --dry-run                       # 只预览将改动什么，不落盘
node install.mjs --dsh-concurrency 4             # 修改 DSH 并发数（1～6，默认 3）
node install.mjs --zcode-concurrency 4           # 修改 ZCode 并发数（1～6，默认 3）
node install.mjs --codex-bin /自定义路径/codex     # 手动指定 codex 路径
node install.mjs --dsh-bin /自定义路径/dsh         # 手动指定 dsh 路径
node install.mjs --zcode-bin /自定义路径/zcode     # 手动指定 zcode 路径（也可指向 ZCode 应用里的入口）
node install.mjs --uninstall                     # 干净卸载（保留你其他 MCP 配置）
node install.mjs --uninstall --purge-data        # 卸载并清空历史任务记录与统计
```

需要固定默认模型时，可以在 `~/.gemini/config/mcp_config.json` 的 `codex-dsh-orchestrator.env` 里设置：
- DSH：`DSH_DEFAULT_PROVIDER`、`DSH_DEFAULT_MODEL`；
- ZCode：`ZCODE_DEFAULT_PROVIDER`、`ZCODE_DEFAULT_MODEL`、`ZCODE_MAX_CONCURRENCY`。

不设就自动沿用本机当前选中的模型。ZCode 从 macOS 应用包自动探测时，安装脚本还会自动写入 `ZCODE_BIN` 和 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`，一般不用手动管。

---

## 提供的 13 个 MCP 工具

| 分类 | 工具 |
| :--- | :--- |
| **状态与统计** | `orchestrator_status` |
| **Codex / 生图** | `codex_run`（支持 `verdictMode`、`images`、`allowedPaths`、`async`）、`codex_review` |
| **DeepSeek Harness** | `dsh_run`（并发池、自动模型名适配、`verdictMode`、`allowedPaths`、`async`）、`dsh_close` |
| **ZCode** | `zcode_run`（并发池、`verdictMode`、`allowedPaths`、`forbiddenPaths`、`taskId`、`acceptance`、`async`、`provider`、`model`、`reasoningEffort`）、`zcode_close` |
| **Git 并行隔离** | `worktree_create`、`worktree_list`（带冲突预检）、`worktree_cleanup` |
| **异步后台任务** | `job_status`、`job_cancel`、`job_list`（配合 `server/wait-job.mjs` 自动唤醒） |

---

## 本地开发与测试

```bash
cd server
npm install
npm test
```

## 开源协议

MIT
