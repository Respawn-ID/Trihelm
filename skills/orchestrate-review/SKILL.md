---
name: orchestrate-review
description: >-
  Universal, profile-driven multi-model orchestration playbook for Antigravity
  (v1.12.0): reads live `profile.json` / `orchestrator_status` to route across
  any configured combination of pooled Claude Code CLI (`cc_run`), universal ACP
  v1 agents (`acp_run`), DSH (`dsh_run`), ZCode (`zcode_run`), and Codex CLI
  role aliases (`model: "daily"` / `"heavy"` / `"image"`), with pre-flight
  complexity triage (L0/L1A/L1B/L2), parallel worktree fan-out, 2-failure
  escalation, brief contracts with path ownership guardrails, 30-min async job
  tracking, deterministic checks, adaptive multi-objective routing (`taskType`,
  `preference`), lightweight `dag_run` / `dag_resume` DAG orchestration with
  zero-LLM shell nodes and local re-planning, model-family-aware cross-family
  evidence-checked verdict review, live hot-reload profile tuning, zero-config
  local CLI session telemetry with multi-source pricing, and verify-before-rework
  triage.
---

# 主控自主路由、多模型协作与验收规范（Trihelm v1.12.0）

Antigravity 担任**唯一自主主控（前置分诊、路由决策、契约派单、Worktree 隔离与串行合并、失败升级、确定性检查与独立复查）**，按本机实时配置统筹任意可用后端组合：**L1A 并发编码池**（`cc_run` / `acp_run` / `dsh_run` / `zcode_run`，各自启用与可用状态以运行时为准）、**Codex CLI 角色别名**（`model: "daily"` 日常主力 / `"heavy"` 低频重型外脑 / `"image"` 生图）、以及 **Antigravity 本体模型**。不再假定任何个人模型名、禁用开关或固定主池。

> **自主触发原则**：无需等用户点名具体后端，收到任务后直接按下方路由决策树自主分派，并在外派前用**一句话简报路由理由**；若用户明确指定模型或要求“你自己直接写”，立即服从用户覆盖。

> **动态发现（每个会话首次外派前必做）**：在首次向外部后端派单前（或不确定本机配置了哪些后端/模型时），先调用一次 `orchestrator_status` 读取实时 `profile`（`profile.effective`、`profile.detected`、`profile.activeCodingPools`、`profile.availableBackends`、`profile.profilePath`）与 `routing` 概览。不要凭记忆猜测本机装了哪些 CLI、哪些池被软停用、或 Codex/CC 实际跑的是哪个模型。

> **v1.6.0 内部统一**：DSH 与 ZCode 共用 `server/lib/worker-pool.mjs` 并发池底座——stdio 管道断开不会带崩进程、同会话续接按序排队、等待中的任务交接不会丢失、结束时干净退出并释放资源。

> **v1.7.0 新增**：`orchestrator_status` 按任务类型给出路由建议（Thompson Sampling 探索/利用 + 14 天衰减），派单时带上 `taskType` 统计才准；复查结果新增 `confidence` 和 `trigger_path`，服务端会拿仓库真实文件和行号核对，对不上就在 `verdictEvidenceWarnings` 里提醒——返工前先核实。

> **v1.8.0 新增**：多目标加权推荐，`orchestrator_status` / `dag_run` / `dag_resume` 支持 `preference: "balanced" | "quality" | "fast" | "economy"`，给出每个候选的 `breakdown` 与 `metrics`；新增 `dag_run` / `dag_resume`，把“2～4 条并行实现 → 本地 `shell` 校验 → 跨家族只读 `review`”写成一张 DAG 一次跑完，失败或额度暂停时可就地改图续跑。

> **v1.9.0 更新**：新增零依赖 **Claude Code 3 路并发池（`cc_run` / `cc_close`，`server/lib/cc-pool.mjs`）**——写任务自动将 `forbiddenPaths` 注入临时 `permissions.deny` 做事前硬拦截，只读/复查模式强制 `--tools Read,Grep,Glob` + `--json-schema` 物理只读与结构化输出，精确 4 项 Token 账单写入遥测；新增对称的 `CC_DISABLED` / `DSH_DISABLED` / `ZCODE_DISABLED` 软停用开关（零子进程启动，自动退出路由与 DAG）。

> **v1.10.0 通用化**：新增 **`profile.json` 实时配置**（默认路径 `~/.gemini/antigravity/plugin_data/codex-dsh-orchestrator/profile.json`，即 `profile.profilePath`），按需热加载、无需重启 MCP。零配置自动探测 `~/.claude/settings.json` 的模型与家族、`~/.codex/config.toml` 的默认模型；Codex 支持角色别名 `"daily"` / `"heavy"` / `"image"` 与自由档位 `reasoningEffort`；跨家族复查改为读取 `profile.effective.pools[pool].family` 自动判断，任何后端组合都能正确工作。

> **v1.11.0 安全护栏与观测**：`cc_run` 写任务默认启用实时 `PreToolUse` 路径守卫（越界写操作当场拦截，返回 `hookBlocks`），并支持可选 `maxBudgetUsd` / `maxTurns` / `maxConsecutiveToolErrors` 上限（默认不限制；触发上限时保留部分改动与 `sessionId` 便于续跑）；新增 `worktree_checkpoint` / `worktree_rollback`（及 `autoCheckpoint` / `rollbackOnScopeViolation` 自动快照回滚）与原子串行合并 `worktree_merge`；多任务等待推荐 `wait-job.mjs --any <jobIds...>`；新增 `trihelm_monitor` / `trihelm_monitor_snapshot`（MCP App 实时监控面板）查看任务、池、冷却、遥测与工作树。

> **v1.12.0 通用 ACP 池、本地会话扫描与多源计费**：新增通用 ACP v1 并发池（`acp_run` / `acp_close`，`server/lib/acp-pool.mjs`，DAG 支持 `backend: "acp:<id>"`），自动发现本机 ACP CLI 并支持 `profile.json` `acpAgents` 热加载；新增零配置本地 CLI 会话扫描（`server/lib/external-telemetry.mjs`），自动合并当天独立终端的 Claude Code / Kimi Code / DSH / Codex 记录并与 MCP 编排会话去重；新增多段网关前缀计费与本机回环 `/v1/models` 补充报价；Codex 调用省略 `reasoningEffort` 时按角色自动应用 `profile.json` 的 `dailyEffort` / `heavyEffort`；`trihelm_monitor` 支持动态展示 `acp:*` 池与“全部 / 编排 / 本地”来源筛选。

---

## 一、角色分层与路由矩阵（Profile 驱动）

| 层级 | 执行方 / 工具 | 模型 / 通道解析方式 | 核心甜点场景 | 避坑边界 |
| :--- | :--- | :--- | :--- | :--- |
| **L0 · 总控/直通（严守边界）** | **Antigravity 主控** | 当前会话模型 | 仓库全局测绘、拆单排兵、深度 Code Audit、文档/配置微调、**单文件小改（<30 行）**、终审与串行合并 | **严禁主控顺手接管多文件编码**：涉及 ≥2 个文件或 >30 行常规代码/单测时，只要存在可用 L1A 池，默认先派 L1A，不要主控硬写 |
| **L1A · 编码、重构与测试池** | `cc_run` / `acp_run` / `dsh_run` / `zcode_run` | 仅使用 `orchestrator_status` 中**已启用且可用**的 L1A 池或 `acp.agents`；`cc_run` 默认省略 `model` 沿用本机 `~/.claude/settings.json` | **L1A 默认主力**：覆盖 ≥2 个文件或 >30 行的功能、Bug 修复、中重度重构、大上下文整仓修改、较难算法、跨模块排错、批量单测与只读复查；多池可用时 2～3 条独立轨道配合 Worktree 并行扇出 | 遵守 `profile.effective.primaryCodingPool`（非 `"auto"` 时）与 `routing.activeRecommendation`；仅当属于 L1B、用户明确要求主控自己写、或所有 L1A 池不可用/额度空时绕过（无 L1A 池时回退 Codex `daily` 或主控直做） |
| **L1B · 初版美学前端 & 极高危架构重构** | **Antigravity 本体** | `profile.effective.controller.uiModel`（未配置时为 `null`） | **初版美学前端/UI 视觉与交互设计**、极高难度跨包架构级重构、复杂组件状态工程、要求一次 merge-ready 的核心主干 | 若 `uiModel` 已配置且与当前会话模型不同，**先一句话询问用户**：切到该模型（或在 `/swarm` 中固定它，绝不主动开启 `/swarm`），还是由当前模型直接接手；若 `uiModel` 为 `null`，直接由当前模型处理，不询问未配置的模型 |
| **Codex 日常主力 & 跨家族复查** | `codex_review` / `codex_run` | `model: "daily"`（解析 `profile.effective.codex.dailyModel`，为 `null` 时省略 `model` 继承 `~/.codex/config.toml`），档位取 `profile.effective.codex.dailyEffort`（默认 `medium`） | 日常高频 Codex 工作：L1A 改动的跨家族独立复查、常规跨文件排错、设计复核、轻量/中等编码及 L1A 不可用时的兜底 | 日常审查与排障优先用 `daily`，疑难死锁再考虑升 `heavy` |
| **图像生成/编辑** | `codex_run`（内置 `$imagegen` / `image_gen`） | `model: "image"`（解析 `profile.effective.codex.imageModel` → `dailyModel` → 默认），`low`/`medium` 档；当 `profile.effective.codex.imageGen` 为 `"codex"`，或为 `"auto"` 且本机已安装 Codex 时优先 | **所有位图生成与编辑首选**（照片、插画、UI 概念图、产品图、透明背景抠图、风格迁移），优先于 Antigravity 内建 `image-generator` | 传参考图/待修图用 `images: [...]`；项目素材用 `workspace-write` + `allowedPaths` 落盘（或由主控从 `~/.codex/generated_images/` 复制）；若 `imageGen` 为 `"builtin"`、Codex 不可用、或该通道失败/配额空（先一句话汇报），改用内建 `image-generator` |
| **L2 · 低频重型外脑（严格控频）** | `codex_run`（`async: true`） | `model: "heavy"`（解析 `profile.effective.codex.heavyModel` → `dailyModel` → 默认），档位取 `profile.effective.codex.heavyEffort`（`high` / `xhigh`，罕见 `max` / `ultra`；`persistent` 严禁自动启用） | **低频高门槛触发**：仅限前沿科研/数学/极难算法、久攻不下的跨服务并发/性能死锁、或连续失败 ≥ 2 次后的升级 | **严控调用频次**：把精简上下文攒齐一次 `read-only` 问透，落地与复核交回 L1A / `daily`；**绝不自动开 `persistent`**（仅用户明确点名且同步设置 2～4 小时 `timeoutMs`） |

### L1A 派单与并发规则

1. **先看实时状态**：派单前查 `orchestrator_status` 确认目标池未冷却且未满载（`busyWorkers >= maxConcurrency` 表示池内 worker 全忙；各池并发上限 1–6，默认 3）。
2. **主池选择**：`profile.effective.primaryCodingPool` 非 `"auto"` 时优先该池；为 `"auto"` 时结合 `routing.activeRecommendation`、池子可用性与任务类型选择。
3. **多池并行**：同时有多个 L1A 池启用且可用时，可将独立轨道扇出到不同池 + 各自 `worktree_create`；只有单一 L1A 池时全部 L1A 工作走该池，在池内按并发槽并行。
4. **无 L1A 池**：回退到 Codex `model: "daily"`，或由主控直接完成并向用户一句话说明。

### 自适应路由统计与 `taskType`（v1.7.0+）

`orchestrator_status` 的 `routing` 概览按任务类型记录各池最近表现，用 Thompson Sampling 在探索与利用之间权衡，并按 14 天衰减。每个任务类型会标出阶段：`cold_start`（样本少，按任务形态规则自选）、`warming`（可参考建议，仍要结合空闲与健康状态）、`confident`（按建议走）；建议池不可用时**回退**到其他健康且空闲的池子，不要硬等。

派单时带上 `taskType`：`feature` / `bugfix` / `test` / `refactor` / `large_context` / `review`。其中 `review` 只是遥测标签，复查走下方模型家族规则，因此 `routing.activeRecommendation` 对 `review` 返回 `mode: "not_applicable"`。同一任务线复用同一个 `taskId`；额度/限流事件只进冷却和配额统计，不会拉低池子评分；复查问题经主控核实后才计数。

### 多目标加权与 `preference`（v1.8.0+）

`orchestrator_status({ taskType, preference })` 与 `dag_run` / `dag_resume` 支持：`balanced`（默认）、`quality`（稳定成功少返工）、`fast`（端到端速度）、`economy`（相对成本与每日软预算）。速度按返工后的端到端有效耗时计算，成本按各池相对 `costWeight` 与当天软预算压力计算，仅影响排序、不硬拦派单。可用 `CC_COST_WEIGHT` / `DSH_COST_WEIGHT` / `ZCODE_COST_WEIGHT` 与 `CC_DAILY_SOFT_CALLS` / `DSH_DAILY_SOFT_CALLS` / `ZCODE_DAILY_SOFT_CALLS` 调优；非法偏好值会在 MCP 入口直接报 `Invalid preference`。

### DAG 编排：`dag_run` / `dag_resume`（v1.8.0+）

- 任务本身是有依赖的图，尤其“**2～4 条并行实现 → 本地确定性校验 → 跨家族只读复查**” → 用 `dag_run` 一次描述，服务端按依赖调度、自动开 worktree、统一落 checkpoint。
- 只有一两个互不依赖的普通调用，或需要边看结果边决定下一步 → 继续逐个调 `cc_run` / `dsh_run` / `zcode_run` / `codex_run` / `worktree_*`。
- 节点类型：`worker`（真正的模型实现，复用各并发池的冷却与统计）、`shell`（**不调模型**的本地命令，适合跑测试、构建、格式化）、`review`（强制全新只读上下文 + `verdictMode`，自动优先选不同模型家族）。

示例（`backend` 取本机已启用的池；Codex 角色别名同样适用）：

```js
const run = await dag_run({
  cwd: repoPath,
  preference: "fast",
  autoWorktree: true,
  async: true,
  nodes: [
    { id: "api", kind: "worker", backend: "cc", taskType: "feature",
      prompt: "实现 API 幂等修复", allowedPaths: ["src/api/**"] },
    { id: "api-test", kind: "shell", dependsOn: ["api"], argv: ["npm", "test"] },
    { id: "api-review", kind: "review", backend: "codex", dependsOn: ["api-test"],
      prompt: "只读复查 API 轨道，确认测试与 allowedPaths" },
    { id: "ui", kind: "worker", backend: "dsh", taskType: "feature",
      prompt: "实现设置页交互", allowedPaths: ["src/ui/**"] },
    { id: "ui-test", kind: "shell", dependsOn: ["ui"], argv: ["npm", "test"] },
    { id: "ui-review", kind: "review", backend: "codex", dependsOn: ["ui-test"],
      prompt: "只读复查 UI 轨道，确认测试与 allowedPaths" }
  ]
});
// 长任务默认 async: true，用返回的 waitCommand / job_status 等完成。
```

> 不要把两个独立 worktree 直接扇入同一个未合并的 base checkout `shell` / `review`。各 worktree 的验证节点留在各自链路里；确需先合并再集成验证时必须给扇入节点显式 `cwd`。`worker -> shell -> review` 的单 workspace 链路会自动继承同一个 `effectiveWorkspace`。

**失败后就地重规划**：`patchNodes` 改未完成节点（提示词、后端、命令、依赖）；`addNodes` + `rewireDependencies` 插入修复/复验节点；`skipNodes` 跳过确认的误报；`retryFailed` 重排失败/暂停/阻塞节点，已完成与已跳过节点不会重跑。

**`paused_quota` 必须先汇报再切换**：结果带 `status: "paused_quota"`、`pausedQuotaNodeIds`、`reportBeforeFallback: true`、`resumeHint`。先一句话告诉用户哪个后端、哪条轨道停了、已完成什么、建议接棒谁，等用户确认后再用 `dag_resume` 打补丁切后端。`dag_run` / `dag_resume` 自身不重复记顶层调用。

---

## 二、推理强度自适应矩阵（Reasoning Effort）

遵循**「按池默认档位起步 + 按任务阶段选档 + 极限档仅作逃生舱」**原则，派单时显式传入 `reasoningEffort`，并读取 `profile.effective.pools[pool].defaultEffort` / `codex.dailyEffort` / `codex.heavyEffort` 作为各池甜点默认值：

| 模型 / 工具 | 轻量 / 查代码 / 标准单测 | 日常主力（默认甜点） | 复杂排障 / 高危验收 | 极限逃生舱（必配 `async: true`） |
| :--- | :--- | :--- | :--- | :--- |
| **L1A 编码池 (`cc_run` / `dsh_run` / `zcode_run`)** | `low`（只读查代码、机械样板、小改文档配置、简单单测） | 池 `defaultEffort`（通常 `high`：多文件功能、非平凡修 Bug、大上下文与重构） | `xhigh`（复杂重构/算法/高危复查）或 `high`（常规复杂排障），视池支持而定 | `max`（并发/安全关键逻辑或长程复杂模块攻坚，自动异步） |
| **Codex `daily`（日常首选）** | `low`（快速扫查） | `dailyEffort`（默认 `medium`：日常 PR / `verdictMode` 验收、轻量编码） | `high`（常规复杂排障、跨文件设计复核、高风险验收） | 确实攻不下再升 `heavy` |
| **Codex `heavy`（低频控频）** | 严禁用于日常轻活/常规审查 | `heavyEffort` 中的 `high`（仅高门槛算法/重型架构，攒齐上下文单次调用） | `heavyEffort` 中的 `xhigh`（未解决的跨服务死锁、2 次失败级联诊断） | `max` / `ultra`（罕见逃生舱，必配 `read-only` + `async: true`）；**`persistent` 严禁自动启用**（仅用户点名且同步设置 2–4 小时 `timeoutMs`） |
| **Antigravity 主控** | `medium` / `low` | `high`（会话模型甜点） | `high` → `xhigh` | `xhigh`（慎用，防跑成超长任务） |

---

## 三、标准 4 段派单契约（写代码任务必带）

向 `cc_run`、`dsh_run`、`zcode_run` 或 `codex_run` 派发修改任务时，Prompt 必须明确以下 4 段，并同步通过工具参数传入 `allowedPaths` / `forbiddenPaths` 做硬校验：

```text
Owns (allowed paths): <明确可改的相对路径列表>
Must not touch: <禁止触碰的文件/目录，及共享核心文件>
Task: <一句话清晰目标>
Done when: <必须通过的验证命令> passes and <可观测结果>.
Report: 列出改动文件、实际执行命令的最后 10-20 行输出；凡未实测项必须标 "not measured"。同一障碍尝试超 2 次立即停止并向主控汇报。
```

**L1A 派发示例**（`cc_run` 默认不传 `model`，自动沿用本机 `~/.claude/settings.json` 配置；`dsh_run` / `zcode_run` 同理沿用各自本机配置）：

```js
const job = await cc_run({
  cwd: worktreePath,
  taskId: "api-idempotency-fix",
  taskType: "bugfix",            // feature / bugfix / test / refactor / large_context / review
  acceptance: "重复请求返回同一结果，原有单测全绿",
  prompt: "按上面四段契约修复幂等键冲突，并补 3 条单测。",
  allowedPaths: ["src/api/**", "test/api/**"],
  forbiddenPaths: [".env*", ".git/"],
  permissionPolicy: "allow_all", // 写任务必须显式允许编辑，服务端自动注入 forbiddenPaths deny 并默认 async (30min)
  reasoningEffort: "high",
  async: true
});

const completed = await job_status({ jobId: job.jobId, waitSeconds: 30 });
if (completed.status !== "completed") {
  throw new Error(`CC job ${job.jobId} did not complete: ${completed.status}`);
}
const sessionId = completed.result.sessionId;

// 收尾：释放追踪会话
await cc_close({ sessionId });
```

**Codex 角色别名派发示例**：

```js
// 日常结构化复查：用 codex_run + verdictMode 获取 JSON verdict（解析 profile.effective.codex.dailyModel；null 时继承 ~/.codex/config.toml）
await codex_run({
  cwd,
  model: "daily",
  reasoningEffort: "medium",
  sandboxMode: "read-only",
  verdictMode: true,
  taskType: "review",
  prompt,
});
// 生图：解析 imageModel -> dailyModel -> 默认
await codex_run({ cwd, model: "image", reasoningEffort: "low", images: [refPath], prompt: "使用 $imagegen ..." });
// 重型升级：解析 heavyModel -> dailyModel -> 默认
await codex_run({ cwd, model: "heavy", reasoningEffort: "xhigh", sandboxMode: "read-only", async: true, prompt });

// codex_review 是原生 CLI diff 复查（不支持结构化 verdictMode），仅支持 cwd / uncommitted / base / commit / model / reasoningEffort / prompt
await codex_review({ cwd, model: "daily", reasoningEffort: "medium", uncommitted: true, prompt });
```

---

## 四、外派出错通知、失败升级与重试刹车（Always-Notify + Escalation）

> **统一透明原则**：**无论外派模型（L1A 任一池 / Codex `daily` / `heavy`）发生普通执行/代码/超时出错，还是额度空/限流，都必须第一时间用一句话通知用户**（说明“谁出了什么错 + 下一步动作”），绝不静默吞错。

防止“过早升级烧钱”与“廉价模型死循环”（**仅适用于代码/测试/逻辑/普通执行报错；配额耗尽走第五节，绝不重试**）：

1. **本地自修窗口与任务串联**：派单可传稳定的 `taskId` 与一句话 `acceptance`，服务端自动统计返工次数并在同类非额度报错或复核连续退回 ≥ 2 次时返回 `loopWarning`（`loopDetected: true`）。外派模型报常规语法、类型、单测或临时执行错误时，**先一句话通知用户**，再允许原执行方复用原 `sessionId`/`threadId` 自行修复 **1～2 轮**。
2. **连续失败 ≥ 2 次触发升级（含程序刹车信号）**：
   - 若收到 `loopWarning.loopDetected: true`、同一障碍连续失败 ≥ 2 次，或被 Verifier 连续 `REJECTED` 2 次，**立刻一句话通知用户并停止原 Worker 死磕**；
   - 主控提炼精简失败包（当前 `git diff` + 关键报错尾部 + 已尝试失败路径），按根因类型升级：
     - **底层根因 / 并发死锁 / 算法逻辑死胡同** → 先用 Codex `model: "daily"`（`high`, `read-only`）快速核查；若仍未定位或确属硬核根因，再单次升级给 `model: "heavy"`（`read-only`, `async: true`）产出修正计划（严控 `heavy` 调用频次）；
     - **复杂多文件重构 / 前端状态缠绕** → 若 `profile.effective.controller.uiModel` 已配置且适合，按 L1B 规则询问是否切换；否则升级给当前可用 L1A 池的 `xhigh` 档位，或在主控会话内处理。
3. **HITL 人工暂停**：升级后仍无法收敛、需求存在根本歧义、或出现严重 `scopeAudit.violations` 时，立刻暂停自动循环，给出 ≤15 行阻塞报告交由用户拍板。

---

## 五、额度耗尽与限流处理规范（派发前冷却拦截 + 一句话先汇报）

服务端按错误类型分时长管理冷却：**临时限流（429）冷 3 分钟、额度耗尽冷 30 分钟、登录失效仅提示不锁死**；派发前自动拦截处于冷却期的模型并返回 `cooldownBlocked: true`（用户要求强行重试时可传 `ignoreCooldown: true`）。

当任意后端返回 `errorKind: "quota_exhausted" | "rate_limited" | "auth_error"` 或 `cooldownBlocked: true`（含 `reportBeforeFallback: true`，或报错出现 `429` / `insufficient_quota` / `usage limit` / `capacity` / 额度不足）时：

1. **零重试**：绝不计入代码自修次数，绝不反复重撞已空额度的通道。
2. **先一句话向用户汇报并等待拍板（严禁静默切走）**：立即暂停当前受影响轨道，简明告知：
   - 哪个后端/模型额度空或限流（附原因摘要）+ 当前进度；
   - 建议的接棒选项（按 `profile.activeCodingPools` / `profile.availableBackends` 中可用且健康者排序），等用户确认后再切通道继续。
3. **推荐接棒原则（按实时 profile 选择，不硬编码模型）**：
   - **某 L1A 池额度空** → 优先推荐其他已启用的 L1A 池（`profile.activeCodingPools`）；若无其他 L1A 池，推荐 Codex `model: "daily"` 接手编码/单测；若 Codex 也不可用，再列出内建模型选项并说明其可用性。
   - **Codex `daily` 额度空** → 交叉复查改用不同模型家族的可用 L1A 池（`read_only` + `verdictMode: true`）或主控模型亲自复核；编码工作回到可用 L1A 池。
   - **Codex `heavy` 额度空** → 诊断/架构优先用主控模型或 Codex `daily` `high` 档；实现交回 L1A 池。
   - **Antigravity 主控当前模型额度空** → 提示用户在顶部切换可用内置模型（保留上下文），或在活跃 `/swarm` 中获用户批准后调用 `swarm(action: "model")` 切换。

---

## 六、长耗时任务与事件驱动无感唤醒（彻底告别定时轮询与 3 分钟硬超时）

- **只读短任务（预计 < 2 分钟）**：常规只读 Review、小范围查代码 → 默认同步调用（支持 `notifications/progress` 实时推送）。
- **写代码任务与长耗时任务**：`cc_run` / `dsh_run` / `zcode_run` 开启 `permissionPolicy: "allow_all"` 以及 `codex_run` 开启 `workspace-write`/`danger-full-access` 时，**服务端已自动默认 `async: true`（30 分钟超时）**，避免忘传 `async` 撞上 150 秒同步硬超时（确需同步可显式传 `async: false`）；只读深度推理或大型 Review 也请显式传 `async: true`：
  1. **事件驱动即时唤醒（默认首选，零 token、不用 `schedule` 计时器）**：
     - 异步启动后直接拿到返回的 `waitCommand`（即 `node .../server/wait-job.mjs <jobId>`），若同时跑多个并行任务可传 `--all <id1> <id2>` 或 `--any <id1> <id2>`；
     - 用后台 `run_command` 启动该命令（`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 600`）然后直接结束本轮挂起等待；
     - 任务落盘进入终态后 `wait-job.mjs` 在 **100ms 内退出**，Antigravity 自动收到完成唤醒通知，再调用 `job_status(jobId, waitSeconds: 0)` 取完整结果（自带 MCP 进程存活保护，不会死等）。
  2. **大输出自动瘦身与报错优先摘录**：超长响应（默认 >16,000 字符）会自动落盘到 `outputFile` 并附上总行数 `outputTotalLines`，同时从省略段落中优先摘出关键报错行；`codex_run` 冗长的成功命令轨迹也会自动合并统计（失败命令原样保留）。主控按需用自带 `read_file(outputFile, StartLine, EndLine)` 分段查看细节。
  3. **运维与观测**：方向跑偏或用户喊停时调用 `job_cancel(jobId)` 精准中止；`job_list()` 查看任务；`trihelm_monitor()` 打开 MCP App 实时侧栏/侧边面板（任务、池状态、冷却、模型遥测、路由统计与工作树）；`orchestrator_status()` 查看实时 `profile`、连通性、并发池、**自适应路由建议 `routing`**、**跨窗口共享的 `telemetry.activeCooldowns`**、返工统计、活跃循环警告及当日各模型调用频次/token 统计。

---

## 七、核心协作与验收流程

### 1. 单轨道开发 + 先跑本地检查 + 分级独立复查
1. **带护栏派单**：写任务必传 `allowedPaths` / `forbiddenPaths`；`cc_run` 写任务可用实时 `PreToolUse` 守卫（默认开启）与可选上限 `maxTurns` / `maxBudgetUsd` / `maxConsecutiveToolErrors`（默认不限；命中上限保留部分改动与 `sessionId`，提高上限后续跑）；未开 Worktree 时严禁两方同时写同一 `cwd`。
2. **先跑本地检查 + 防止乱改原有测试**：
   - 主控先核对 `scopeAudit.violations`、`scopeAudit.diffStat`（各文件增删行数，及 DSH `deniedActions`）和 `git diff`；
   - **禁止偷懒改坏原有测试**：修 Bug 或重构时，不能让外派模型通过删减或放宽原有测试来勉强跑通；需要时把已有测试目录放进 `forbiddenPaths`，并在结束后检查 `scopeAudit.changedFiles`；
   - 主控亲自运行本地测试 / 类型检查 / lint；没跑通就直接复用原 `sessionId`/`threadId` 打回返工，不浪费第二个模型去审没跑通的代码。
3. **按改动影响大小决定要不要额外找别的模型复查**：
   - **普通低风险改动（日常大多数）**：常规功能增改、界面样式微调、文档和非核心小改 → 本地测试和构建通过、主控看完 `diff` 没问题就**直接交付**；
   - **重要 / 高风险改动或发 PR 前**：涉及核心架构重构、并发/状态逻辑、登录安全、支付/数据库迁移，或用户明确要求严格复查 → 找**不同模型家族**的另一个后端开新会话跑 **`verdictMode: true`** 只读复查（高风险改动最后由用户确认）。

     **模型家族自动判定（v1.10.0）**：读取 `profile.effective.pools[pool].family`（配置为 `"auto"` 时由本机 CLI 配置自动推断；Codex 固定为 `"openai"`）。复查方必须与写代码方的模型家族不同：

     | 代码由谁写 | 复查方选择规则 | 示例（按实际 profile 家族） |
     | :--- | :--- | :--- |
     | **L1A 池（`cc` / `dsh` / `zcode`）** | 选一个 `family` 与作者池不同的可用后端：优先 Codex `daily`，或另一家族 L1A 池，或主控模型 | CC 跑 Claude → 用 Codex / 另一家族 L1A 池复查，不要用另一个 Claude 模型；CC 跑 DeepSeek/GLM → 用 Codex 或主控复查 |
     | **主控模型（Antigravity 本体）** | 选一个 `family` 与主控模型不同的 L1A 池（`read_only` + `verdictMode: true`）或 Codex `daily` | 主控为 Gemini/Claude → 由 Codex `daily` 或不同家族 L1A 池复查 |
     | **Codex `daily`** | 选一个 `family !== "openai"` 的 L1A 池（`read_only` + `verdictMode: true`）或主控模型 | 仅极端安全/并发核心才动用 `model: "heavy"`（`read-only`） |

4. **返工前先核实证据（verify-before-rework）**：复查结果里每条问题都带 `confidence`（`high`/`medium`/`low`）和 `trigger_path`（具体调用路径、触发条件或最小复现）。服务端会拿文件路径和行号去仓库里核对，对不上就在 `evidenceWarnings`（任务结果里的 `verdictEvidenceWarnings`）中列出原因，同时完整保留原始结论：
   - 文件不存在、指向目录、路径越出工作目录、行号超过文件长度、行范围倒着写；
   - 高危问题却标了 `confidence: "low"`，或者根本没有 `trigger_path`。

   收到 `REJECTED` 后按这个顺序处理：
   - 先看 `verdictEvidenceWarnings` 和每条阻断问题的 `trigger_path`，能对上真实代码再安排返工；
   - 并发、状态机、逻辑类的争议，主控先在源码里核实，或跑一个最小复现确认；确认是复查方误报就直接忽略，不要为了让不存在的 bug 消失而让 worker 改本来正确的代码；
   - 纯风格、命名、个人偏好类建议只会是 `low`，不阻断 `ACCEPTED`，不用为它返工；
   - `evidenceWarnings` 既不是“代码一定有问题”的结论，也不是可以随手丢掉的噪音：核实后要么带着证据返工，要么记录成误报。
5. **交付或返工（汇报一律说人话）**：向用户汇报进度、报错和最终结果时直接说人话，不堆黑话，讲清楚改了什么、跑没跑通、有没有问题即可；`REJECTED` 则复用原实现方 `sessionId`/`threadId` 附带核实过的问题清单返工。

### 2. 多模块真并行写模式（Git Worktree + 多 L1A 池并发）
当任务可清晰拆分为 2～3 个互不重叠的独立模块（如 `@api`、`@ui`、`@tests`）时：
1. **建隔离区**：调用 `worktree_create(repoCwd, name, symlinkDirs: [...])` 获取独立 `worktreePath` 与 `orch/*` 分支（默认不复制 `.env*`，仅在用户明确需要时再传 `copyEnv: true`）。
2. **真并行派发**：将各自 `worktreePath` 作为 `cwd`、各自模块路径作为 `allowedPaths`，并发派发多路 L1A worker（`cc_run` / `dsh_run` / `zcode_run`，`async: true`；需要时可辅以 `codex_run(..., async: true)`），互不抢同一个 `cwd`。多池可用时按池分散负载，单池可用时利用其并发槽。
3. **独立验收**：各轨道在对应 `worktreePath` 内先跑确定性测试，再按上方模型家族对照表换另一个家族的后端做 `verdictMode: true` 只读复查。
4. **冲突预检 + 主控串行合并与清理**：合并前先调用 `worktree_list(repoCwd)` 检查 `mergeWithMain` 和 `potentialConflicts`（已提交的干净分支走只读 `git merge-tree` 真冲突检查，有未提交改动时自动退回文件名重合检查，绝不重复报两套）；需要快照/回退时用 `worktree_checkpoint` / `worktree_rollback`（或派单时传 `autoCheckpoint: true` / `rollbackOnScopeViolation: true`）；**绝不让子 Agent 自动解合并冲突**；由主控在主仓库逐一审 diff 后用 `worktree_merge(repoCwd, worktreePaths, verifyCommand?, verifyMode?, autoRollbackOnFailure?, cleanupAfterMerge?)` 原子串行合并（失败自动回滚），最后用 `worktree_cleanup(repoCwd, worktreePath, deleteBranch: true)` 清理现场。

### 3. 实时配置自调（`profile.json` 热加载）
- `profile.json` 位于 `profile.profilePath`（默认 `~/.gemini/antigravity/plugin_data/codex-dsh-orchestrator/profile.json`），按需热加载，**改完下一次工具调用即生效，无需重启 MCP**。
- 用户要求调整 Codex `dailyModel` / `heavyModel` / `imageModel`、默认档位、首选编码池（`primaryCodingPool`）、`uiModel` 或自定义偏好时，直接修改 `profile.json` 即可。
- 修改二进制路径或 `mcp_config.json` 中的 `*_DISABLED` 开关需使用 `node install.mjs --disable/--enable` 并重载 MCP。
- 若 `profile.effective.controller.notes` 中有自定义规则（如回复语言/风格），一并遵守。

### 4. 会话卫生
- **返工**：复用原实现方的 `sessionId`（CC `--resume` / DSH / ZCode）或 `threadId`（Codex）。
- **验收**：永远开新会话（`verdictMode: true` 强制拒绝传 `sessionId`/`threadId`）。
- **收尾**：任务结束后调用 `cc_close({ sessionId })`（或 `acp_close` / `dsh_close` / `zcode_close`）释放会话；清理已合并的临时 Worktree。
