---
name: orchestrate-review
description: >-
  Autonomous multi-model orchestration playbook for Antigravity (Gemini 4 Neon /
  built-in Claude Opus 5.5), pooled DeepSeek Harness (dsh via ACP, DeepSeek
  1214), pooled ZCode (`zcode app-server --stdio`, 1M context), and local Codex
  CLI (GPT-6.3 Astra / GPT-6.2 Sol): pre-flight complexity triage
  (L0/L1A/L1B/L2), dual-pool parallel fan-out, 2-failure escalation, brief
  contracts with path ownership guardrails, Git worktree parallelization, 30-min
  async job tracking, deterministic checks, adaptive routing telemetry
  (`taskType`), multi-objective weighting (`preference`), lightweight `dag_run`
  / `dag_resume` DAG orchestration with zero-LLM shell nodes and local
  re-planning, evidence-checked fresh-context structured Verdict
  cross-verification, and verify-before-rework triage.
---

# 主控自主路由、多模型协作与验收规范（Trihelm v1.8.2）

Antigravity 担任**唯一自主主控（前置分诊、路由决策、契约派单、Worktree 隔离与串行合并、失败升级、确定性检查与独立复查）**，统筹本机 **DeepSeek Harness（`dsh` 3 槽并发池，DeepSeek 1214 增强）**、**ZCode（`zcode_run`，`zcode app-server --stdio` 3 槽并发池，优先使用 GLM 路由组如 `group/glm` / 1M 上下文 GLM 模型）**、**Codex CLI（`GPT-6.3 Astra` / `GPT-6.2 Sol`）** 以及 **Antigravity 本体模型（Gemini 4 Neon / 内建 Claude Opus 5.5）**。

> **自主触发原则**：无需等用户点名具体后端，收到任务后直接按下方路由决策树自主分派，并在外派前用**一句话简报路由理由**；若用户明确指定模型或要求“你自己直接写”，立即服从用户覆盖。

> **v1.6.0 内部统一**：DSH 与 ZCode 现在共用 `server/lib/worker-pool.mjs` 这一套并发池底座——stdio 管道断开时不会把进程带崩、同一会话的续接会排队执行、等待中的任务交接不会丢失、结束时能干净退出并释放资源。`orchestrator_status` 会同时检查 Codex CLI、DSH ACP 和 ZCode app-server 的连通状态，启动排查更快。

> **v1.7.0 新增**：`orchestrator_status` 会按任务类型给出路由建议（Thompson Sampling 探索/利用 + 14 天衰减），派单时带上 `taskType` 统计才准；复查结果新增 `confidence` 和 `trigger_path`，服务端还会拿仓库里的真实文件和行号核对，对不上就在 `verdictEvidenceWarnings` 里提醒——返工前先核实，别为复查方看错的问题白改一轮。

> **v1.8.0 新增**：池子推荐改为多目标加权，可在 `orchestrator_status` / `dag_run` / `dag_resume` 传 `preference: "balanced" | "quality" | "fast" | "economy"`，服务端会把成功率、返工后的端到端耗时和相对成本放在一起比较，并给出每个候选的 `breakdown` 与 `metrics`。新增 `dag_run` / `dag_resume`：把“2～4 条并行实现 → 本地 `shell` 校验 → 跨家族只读 `review`”写成一张 DAG 一次跑完；中途失败或额度暂停时用 `dag_resume` 就地改节点、加节点或跳过误报，已完成的节点不会重跑。

> **v1.8.2 更新**：**Codex Astra** 升级为 `gpt-6.3-astra`（支持 `persistent` 逃生舱档位，`gpt-6.2-sol` 保持日常主力）；**DSH** 适配升级后的 **DeepSeek 1214**（支持 `xhigh` 推理档与 `1214` 快照名跨机器自动降级映射），因能力增强进一步承接中重度重构、算法与跨家族复查以省 Sol / Opus 额度，同时保留 ZCode 在 1M 大上下文与双池并行上的协同优势；另修复 ZCode 默认 `allow_all` 拦截无路径 Bash 命令（如 `java`/`javac`）的问题。

---

## 一、五模型核实定位与路由矩阵

| 层级 | 执行方 / 工具 | 默认模型 / 通道 | 核心甜点场景 | 避坑边界 |
| :--- | :--- | :--- | :--- | :--- |
| **L0 · 总控/直通（严守边界）** | **Antigravity 主控** | **Gemini 4 Neon (High)**（日常默认）或内建 **Opus 5.5** | 仓库全局测绘、拆单排兵、深度 Code Audit、文档/配置微调、**单文件小改（<30 行）**、终审与串行合并 | **严禁主控顺手接管多文件编码**：只要涉及 ≥2 个文件或 >30 行常规代码/单测，即使代码已读在上下文里，也默认先派给 DSH 或 ZCode（L1A），不要主控硬写白烧额度 |
| **L1A · 默认编码、重构与单测主力（DSH 侧，能力增强）** | `dsh_run` / `dsh_close` | **DeepSeek Harness 默认模型（DeepSeek 1214）**（3 路 ACP 并发池；默认不硬写 `provider`/`model`，自动沿用本机 DSH 默认模型，兼容 `deepseek-flash` / `deepseek-v4.1-flash-1214` / `deepseek-v4-pro` 与 `auto/*` 路由名自动映射） | **默认硬触发 + 承接面扩大**：覆盖 ≥2 个文件或 >30 行的功能、Bug 修复、**中重度多文件重构、较难算法实现、跨模块排错、批量单测与跨家族只读复查**；**保质量默认 `high`**（更难重构/算法/高危复查可用 `xhigh`，不支持时平滑跳过；只读查代码/样板/小改文档/简单单测用 `low`），进一步少烧 Sol / Opus | 仅当属于 L1B（初版美学前端/极高危架构级重构）、用户明确要求主控自己写、或 DSH 和 ZCode 都额度空/不可用时才绕过 |
| **L1A · 默认编码与大上下文主力（ZCode 侧，双池协同）** | `zcode_run` / `zcode_close` | **GLM 路由组（优先 `group/glm`）或本机配置的 ZCode 默认模型**（`zcode app-server --stdio` 3 路并发池；1M 上下文 GLM 模型；默认不写 `provider`/`model`，自动沿用本机默认或 `ZCODE_DEFAULT_MODEL`） | **与 DSH 协同的 1M 大上下文与并行主力**：覆盖整仓/跨大量文件的 1M 上下文任务，以及 ≥2 文件或 >30 行的常规功能、修 Bug、批量单测；**保质量默认 `high`**（仅机械样板/小改文档/简单单测用 `low`），整仓 1M 攻坚用 `max`；2～4 条独立轨道与 DSH 双池并行分派 | 仅当属于 L1B、用户明确要求主控自己写、或 ZCode 额度空/不可用时改走 DSH / Codex Sol |
| **L1B · 初版美学前端 & 极高危架构重构（额度较紧）** | **Antigravity 本体**（不调独立本地 `claude` CLI） | **内建 Claude Opus 5.5**（**初版前端美学通常优先**，无额度时由 **Gemini 4 Neon** 接手；默认 `medium` 档） | **初版美学前端/UI 视觉与交互设计（Opus 审美好）**、极高难度跨包架构级重构、复杂组件状态工程、要求一次 merge-ready 的核心主干 | 当前会话为 Gemini 4 Neon 遇到初版美学前端时，**先一句话通知并询问用户：切内建 Opus 5.5 负责（优先），还是直接由 Neon（本体）接手（Opus 没额度时直接由 Neon 扛，不交给 DSH 画初版视觉）**；常规及中重度重构、视觉定型后的常规增补和单测交给 DSH (1214) / ZCode 省额度；不把默认配额兜底甩给 Opus |
| **L1C · Codex 日常高频主力** | `codex_review` / `codex_run` | **GPT-6.2 Sol**（日常默认 `medium`；复杂排障/高危验收 `high`） | **Codex 侧默认首选**：高风险 PR/Diff 独立交叉复查（高检出、低误报）、常规跨文件 Bug 排查、常规设计复核、轻量/中等编码及 DSH/ZCode 兜底 | 常规跨家族复查可由升级后的 DSH (1214) 分担以省 Sol 额度；疑难排障先让 Sol (`high`) 或 Neon 攻关，确实解不动再升 Astra 6.3 |
| **图像生成/编辑（优先）** | `codex_run`（内置 `$imagegen` / `image_gen`） | **ChatGPT 图像模型**（经 **GPT-6.2 Sol**, `low`/`medium` 调度，无需 `OPENAI_API_KEY`） | **所有位图生成与编辑首选**（照片、插画、UI 概念图、产品图、透明背景抠图、风格迁移），优先于 Antigravity 内建 `image-generator` | 绝不为此消耗 Astra 6.3 额度；传参考图/待修图用 `images: [...]`；项目素材通过 `workspace-write` + `allowedPaths` 落盘到工作区（或由主控从 `~/.codex/generated_images/` 复制）；仅当 ChatGPT 图像通道出错/配额空（先一句话汇报）或用户点名时再降级至内建 `image-generator` |
| **L2 · 低频重型外脑（严格控频）** | `codex_run`（`async: true`） | **GPT-6.3 Astra**（`high` / `xhigh` / `max` / `ultra` / `persistent`） | **低频高门槛触发**：仅限前沿科研/数学/极难算法、Neon + Sol (`high`) 仍无法定位的跨服务并发/性能死锁、或连续失败 ≥ 2 次后的升级 | **严控调用频次**：日常审查/常规排障一律先用 DSH (1214) / Sol；确需调用时把精简上下文攒齐一次 `read-only` 问透，落地与复核交回 DSH/ZCode/Sol，禁止零碎反复调 Astra 或做大段重写 |

### L1A 单任务分流规则（DSH vs ZCode，照此判断即可）

同一时刻只有一个编码/测试任务时，按任务形态选池子，不要凭习惯随手点一个。派单前先看 `orchestrator_status` 里的池状态：

1. **大上下文 / 整仓任务**（涉及文件多、跨模块阅读量大，或需要 1M 上下文做汇总、统一重构）→ 优先 **`zcode_run`**，走 1M 上下文 GLM 路由组（如 `group/glm`）或本机已配置的 ZCode 默认模型。
2. **常规多文件改动 / 修 Bug / 重构 / 算法 / 补单测** → 挑当前**空闲且健康**的那个 L1A 池；正在冷却、或 `busyWorkers >= maxConcurrency`（该池 worker 全在忙，两个池均支持 1–6 路并发）的池直接跳过。两边都空闲时，常规聚焦改动、中重度重构和算法实现**默认优先 `dsh_run`（DeepSeek 1214）**；用户偏好 GLM 或上下文偏大时改走 **`zcode_run`**。
3. **2～4 条独立轨道** → 每条轨道单独 `worktree_create`，然后**同时**分给 `dsh_run` 和 `zcode_run` 并行跑，不要把所有活堆在同一个池子里。

### 自适应路由统计与 `taskType`（v1.7.0+）

`orchestrator_status` 新增 `routing` 概览：按任务类型分别记录各池子最近的表现，用 Thompson Sampling 在**探索（explore，换个池子试试）**和**利用（exploit，继续用表现更好的那个）**之间做权衡，并按 14 天衰减让旧结果逐渐变轻。每个任务类型会标出当前处在哪个阶段：

- `cold_start`：样本太少，先按上面的任务形态规则自己选；
- `warming`：已经有倾向，可以参考建议，但仍要结合池子是否空闲、是否健康来判断；
- `confident`：样本足够，直接按建议走；
- 建议的池子不可用时**回退（fallback）**到其他健康且空闲的池子，不要硬等。

派单时请带上 `taskType`：`feature`（新功能）、`bugfix`（修 Bug）、`test`（补测试）、`refactor`（重构）、`large_context`（整仓/大上下文）、`review`（只读复查）。其中 `review` 只是遥测标签，复查仍走跨模型家族的验证规则，因此 `routing.activeRecommendation` 对 `review` 返回 `mode: "not_applicable"`，不会伪造 worker-pool 建议；自适应建议只覆盖实现类 `taskType`。同一任务线复用同一个 `taskId`，不同 `taskId` 分开记账——这样某个任务碰到额度不足/限流，只会进冷却和配额统计，不会被算成这个池子“能力不行”；复查方提出的问题也要等主控核实后才计数，没被证实的误报不会拉低任何池子的评分。

### 多目标加权与 `preference`（v1.8.0）

`orchestrator_status({ taskType, preference })` 和 `dag_run` / `dag_resume` 都支持同四个偏好：

- `balanced`（默认）：成功率、速度、成本比较均衡；
- `quality`：更看重稳定成功和少返工；
- `fast`：更看重端到端完成速度；
- `economy`：更看重相对成本和每日软预算。

速度依据的是**返工后的端到端有效耗时**，成本依据池子的相对 `costWeight` 和当天的软预算压力；这些只是排序权重，不会硬性拦住派单。用 `DSH_COST_WEIGHT` / `ZCODE_COST_WEIGHT` 调整相对成本，用 `DSH_DAILY_SOFT_CALLS` / `ZCODE_DAILY_SOFT_CALLS` 设每日软预算。偏好值写错会在 MCP 入口直接报 `Invalid preference`，不会带着错误参数去探测后端。

### DAG 编排：`dag_run` / `dag_resume`（v1.8.0）

**什么时候用 `dag_run`，什么时候逐个调工具**：

- 任务本身就是有依赖的图，尤其“**2～4 条并行实现 → 本地确定性校验 → 跨家族只读复查**” → 用 `dag_run` 一次描述清楚，让服务端按依赖调度、自动开 worktree、统一落 checkpoint。
- 只有一两个互不依赖的普通调用，或需要边看结果边决定下一步 → 继续逐个调 `dsh_run` / `zcode_run` / `codex_run` / `worktree_*`，不要把简单任务硬塞进 DAG。
- 节点类型只有三种：`worker`（真正的模型实现）、`shell`（**不调模型**的本地命令，适合跑测试、构建、格式化、确定性检查）、`review`（强制全新只读上下文 + `verdictMode`，自动优先选不同模型家族）。

示例：

```js
const run = await dag_run({
  cwd: repoPath,
  preference: "fast",
  autoWorktree: true,
  async: true,
  nodes: [
    { id: "api", kind: "worker", backend: "dsh", taskType: "feature",
      prompt: "实现 API 幂等修复", allowedPaths: ["src/api/**"] },
    // 每条并行 worktree 都在自己的 workspace 内做确定性校验和只读复查。
    { id: "api-test", kind: "shell", dependsOn: ["api"], argv: ["npm", "test"] },
    { id: "api-review", kind: "review", backend: "codex", dependsOn: ["api-test"],
      prompt: "只读复查 API 轨道，确认测试与 allowedPaths" },
    { id: "ui", kind: "worker", backend: "zcode", taskType: "feature",
      prompt: "实现设置页交互", allowedPaths: ["src/ui/**"] },
    { id: "ui-test", kind: "shell", dependsOn: ["ui"], argv: ["npm", "test"] },
    { id: "ui-review", kind: "review", backend: "codex", dependsOn: ["ui-test"],
      prompt: "只读复查 UI 轨道，确认测试与 allowedPaths" }
  ]
});
// 长任务默认 async: true，用返回的 waitCommand / job_status 等完成。
```

> 不要把两个独立 worktree 直接扇入同一个未合并的 base checkout `shell` / `review`。各 worktree 的验证节点要留在各自链路里；如果确实要先合并再集成验证，必须给扇入节点显式 `cwd`，否则 `validateDagSpec` 会直接拒绝。`worker -> shell -> review` 的单 workspace 链路会自动继承同一个 `effectiveWorkspace`。

**失败后就地重规划，不要从头再跑**：

- `patchNodes`：改某个还没完成的节点（提示词、后端、命令、依赖等）；例如 DSH 额度暂停后，经用户同意改成 `{ id: "api", backend: "zcode" }` 再续跑。
- `addNodes` + `rewireDependencies`：插入一个修复/复验节点，把原来的依赖边重新接上。
- `skipNodes`：确认是复查误报或不需要的节点，直接跳过并放行下游。
- `retryFailed`：默认会把失败/暂停/阻塞的节点重新排队；已完成和已跳过的节点不会重跑。

**`paused_quota` 必须先汇报再切换**：节点因额度/限流/冷却暂停时，结果会带 `status: "paused_quota"`、`pausedQuotaNodeIds`、`reportBeforeFallback: true` 和 `resumeHint`。这时先一句话告诉用户哪个后端、哪条轨道停了、已完成什么、建议接棒谁，等用户确认后再用 `dag_resume` 打补丁切后端；不要静默换模型，也不要对已经冷却的后端反复重试。`dag_run` / `dag_resume` 自身不重复记一次顶层调用，只有真正跑模型的子节点会进入每日统计和路由统计。

---

## 二、推理强度自适应矩阵（Reasoning Effort）

遵循**「各家官方甜点起步 + 按任务阶段粗粒度选档 + 极限档仅作逃生舱」**原则，派单时显式传入对应的 `reasoningEffort`（避免全局拉满导致过度思考、延迟暴涨和配额浪费）：

| 模型 / 工具 | 轻量 / 查代码 / 标准单测 | 日常主力（默认甜点） | 复杂排障 / 高危验收 | 极限逃生舱（必配 `async: true`） |
| :--- | :--- | :--- | :--- | :--- |
| **DSH (`dsh_run`)**<br>*DeepSeek 1214 / 默认路由* | `low`（只读查代码、机械样板、小改文档配置、简单单测） | **`high`**（多文件功能、非平凡修 Bug 与重构默认档，保完工质量；防发散靠逐文件落盘约束与默认异步，不降档伤质量） | **`xhigh`**（支持该档位的 1214 复杂重构/算法/高危复查；不支持时自动跳过）<br>**`high`**（常规复杂排障） | **`max`**（并发/安全关键逻辑或长程复杂模块攻坚，自动异步） |
| **ZCode (`zcode_run`)**<br>*优先 `group/glm` · 1M 上下文 GLM* | `low`（机械样板、小改文档配置、极简单测） | **`high`**（多文件功能、非平凡修 Bug、常规重构默认档，保完工质量） | **`high`**（复杂跨文件排障） | **`max`**（整仓 1M 上下文攻坚，必配 `async: true`） |
| **Codex Sol（日常首选）**<br>*`gpt-6.2-sol` · `codex_review` / `codex_run`* | `low`（快速扫查） | **`medium`**（日常 PR / `verdictMode` 验收、轻量常规编码） | **`high`**（常规复杂排障、跨文件设计复核、高风险验收——先于 Astra 6.3 使用） | 确实攻不下再升 Astra 6.3 |
| **Codex Astra（低频控频）**<br>*`gpt-6.3-astra` · `codex_run` (`async: true`)* | 严禁用于日常轻活/常规审查 | **`high`**（仅高门槛算法/重型架构，攒齐上下文单次调用） | **`xhigh`**（Neon + Sol 仍未解决的跨服务死锁、2 次失败级联诊断） | **`max` / `ultra` / `persistent`**（罕见逃生舱：前沿科研数学、内核级长程攻坚，必配 `read-only` + `async: true`） |
| **Antigravity 主控**<br>*Gemini 4 Neon / 内建 Opus 5.5* | Neon `medium` / `low`<br>Opus 5.5 `low` | **Neon `high`**<br>**Opus 5.5 `medium`** | Neon `high`→`xhigh`<br>Opus 5.5 `high`（Debug）/ `xhigh`（跨包大重构） | Neon `xhigh`<br>Opus 5.5 `max`（慎用，防跑成超长任务） |

---

## 三、标准 4 段派单契约（写代码任务必带）

向 `dsh_run`、`zcode_run` 或 `codex_run` 派发修改任务时，Prompt 必须明确以下 4 段，并同步通过工具参数传入 `allowedPaths` / `forbiddenPaths` 做硬校验：

```text
Owns (allowed paths): <明确可改的相对路径列表>
Must not touch: <禁止触碰的文件/目录，及共享核心文件>
Task: <一句话清晰目标>
Done when: <必须通过的验证命令> passes and <可观测结果>.
Report: 列出改动文件、实际执行命令的最后 10-20 行输出；凡未实测项必须标 "not measured"。同一障碍尝试超 2 次立即停止并向主控汇报。
```

**ZCode 派发示例**（默认不传 `provider` / `model`，自动沿用本机已配置的 ZCode 默认模型）：

```js
const job = await zcode_run({
  cwd: worktreePath,
  taskId: "api-idempotency-fix",
  taskType: "bugfix",            // feature / bugfix / test / refactor / large_context / review
  acceptance: "重复请求返回同一结果，原有单测全绿",
  prompt: "按上面四段契约修复幂等键冲突，并补 3 条单测。",
  allowedPaths: ["src/api/**", "test/api/**"],
  forbiddenPaths: [".env*", ".git/"],
  permissionPolicy: "allow_all", // 写任务必须显式允许编辑，且服务端会自动默认走 async (30min)
  reasoningEffort: "high",       // 真实编码/修 Bug 默认 high 保质量；仅机械样板/极简单测用 low；整仓 1M 用 max
  async: true
});

// 异步任务不会直接返回 sessionId：先等待并确认任务真正完成，再从结果里取 sessionId。
const completed = await job_status({ jobId: job.jobId, waitSeconds: 30 });
if (completed.status !== "completed") {
  throw new Error(`ZCode job ${job.jobId} did not complete: ${completed.status}`);
}
const sessionId = completed.result.sessionId;

// 收尾：必须以对象参数释放该 ZCode 会话
await zcode_close({ sessionId });
```

---

## 四、外派出错通知、失败升级与重试刹车（Always-Notify + Escalation）

> **统一透明原则**：**无论外派模型（DSH / ZCode / Codex Astra / Codex Sol）发生普通执行/代码/超时出错，还是额度空/限流，都必须第一时间用一句话通知用户**（说明“谁出了什么错 + 下一步动作”），绝不静默吞错。

防止“过早升级烧钱”与“廉价模型死循环”（**仅适用于代码/测试/逻辑/普通执行报错；配额耗尽走下方第五节，绝不重试**）：

1. **本地自修窗口与任务串联**：派单可传稳定的 `taskId` 与一句话 `acceptance`（验收条件），服务端自动统计返工次数并在同类非额度报错或复核连续退回 ≥ 2 次时返回 `loopWarning`（`loopDetected: true`）。外派模型报常规语法、类型、单测或临时执行错误时，**先一句话通知用户**，再允许原执行方（如 DSH 或 ZCode）复用原 `sessionId`/`threadId` 自行修复 **1～2 轮**。
2. **连续失败 ≥ 2 次触发升级（含程序刹车信号）**：
   - 若收到 `loopWarning.loopDetected: true`、同一障碍连续失败 ≥ 2 次，或被 Verifier 连续 `REJECTED` 2 次，**立刻一句话通知用户并停止原 Worker 死磕**；
   - 主控提炼精简失败包（当前 `git diff` + 关键报错尾部 + 已尝试失败路径），按根因类型升级：
     - **底层根因 / 并发死锁 / 算法逻辑死胡同** → 若尚未用过 Sol 深度排查，可先用 **Codex Sol（`high`, `read-only`）** 快速核查；若 Sol/Neon 仍未定位或确属硬核根因，再单次升级给 **Codex Astra 6.3（`gpt-6.3-astra`, `read-only`, `async: true`）** 产出修正计划（严控 Astra 调用频次）；
     - **复杂多文件重构 / 前端状态缠绕** → 该用就用，升级给 **Antigravity 内建 Claude Opus 5.5**（主控已是 Opus 5.5 直接接管，否则提示切模型或 `/swarm` 并说明其额度较紧）。
3. **HITL 人工暂停**：升级后仍无法收敛、发现需求存在根本歧义、或出现严重 `scopeAudit.violations` 时，立刻暂停自动循环，给出 ≤15 行阻塞报告交由用户拍板。

---

## 五、额度耗尽与限流处理规范（派发前冷却拦截 + 一句话先汇报）

服务端对冷却期按错误类型分时长管理：**临时限流（429）冷 3 分钟、额度耗尽冷 30 分钟、登录失效仅提示不锁死**；派发前会自动拦截处于冷却期的模型并返回 `cooldownBlocked: true`（用户要求强行重试时可传 `ignoreCooldown: true`）。

当任意后端返回 `errorKind: "quota_exhausted" | "rate_limited" | "auth_error"` 或 `cooldownBlocked: true`（含 `reportBeforeFallback: true`，或报错出现 `429` / `insufficient_quota` / `usage limit` / `capacity` / 额度不足）时：

1. **零重试**：绝不计入代码自修次数，绝不反复重撞已空额度的通道。
2. **先一句话向用户汇报并等待拍板（严禁静默切走）**：立即暂停当前受影响轨道，简明告知：
   - 哪个后端/模型额度空或限流（附原因摘要）+ 当前进度；
   - 建议的接棒选项（按高配额优先排序），等用户确认后再切通道继续。
3. **推荐接棒顺序（不把较紧的内建 Opus 5.5 作为常规默认第一兜底，需要时再选项列出）**：
   - **DSH (`DeepSeek 1214`) 额度空** → 首选推荐 **ZCode (`zcode_run`)** 和 **Codex Sol (`gpt-6.2-sol`, `medium`)** 接手编码/单测（排在 Gemini 4 Neon / 较紧的 Opus 5.5 前面）。
   - **ZCode (`zcode_run`) 额度空** → 首选推荐 **DSH (`dsh_run`, DeepSeek 1214)** 和 **Codex Sol (`gpt-6.2-sol`, `medium`)** 接手编码/单测（排在 Gemini 4 Neon / 较紧的 Opus 5.5 前面）。
   - **Codex Astra (`gpt-6.3-astra`) 额度空** → 诊断/架构首选推荐 **Gemini 4 Neon (`high`/`xhigh`)**；偏实现推荐 **DSH (DeepSeek 1214, `xhigh`/`max`) 或 ZCode (`max`)**；若涉及复杂重构/架构也一并列出 **内建 Opus 5.5** 供选择（备注额度较紧）。
   - **Codex Sol (`gpt-6.2-sol`) 额度空** → 换不同模型交叉复查：DSH 写的代码推荐 **ZCode** 审；ZCode 写的代码推荐 **DSH** 审；主控写的代码推荐 **DSH 或 ZCode (`read_only` + `verdictMode: true`)** 审。
   - **Antigravity 主控当前模型额度空** → 提示用户在顶部切换可用内置模型（Neon ↔ Opus 5.5，保留上下文），或在活跃 `/swarm` 中获用户批准后调用 `swarm(action: "model")` 切换。

---

## 六、长耗时任务与事件驱动无感唤醒（彻底告别定时轮询与 3 分钟硬超时）

- **只读短任务（预计 < 2 分钟）**：常规只读 Review、小范围查代码 → 默认同步调用（支持 `notifications/progress` 实时推送）。
- **写代码任务与长耗时任务**：`dsh_run`/`zcode_run` 开启 `permissionPolicy: "allow_all"` 以及 `codex_run` 开启 `workspace-write`/`danger-full-access` 时，**服务端已自动默认 `async: true`（30 分钟超时）**，避免忘传 `async` 撞上 150 秒同步硬超时（确需同步可显式传 `async: false`）；只读深度推理或大型 Review 也请显式传 `async: true`：
  1. **事件驱动即时唤醒（默认首选，零 token、不用 `schedule` 计时器）**：
     - 异步启动后直接拿到返回的 `waitCommand`（即 `node .../server/wait-job.mjs <jobId>`），若同时跑多个并行任务可传 `--all <id1> <id2>` 或 `--any <id1> <id2>`；
     - 用后台 `run_command` 启动该命令（`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 600`）然后直接结束本轮挂起等待；
     - 任务落盘进入终态后 `wait-job.mjs` 在 **100ms 内退出**，Antigravity 自动收到完成唤醒通知，再调用 `job_status(jobId, waitSeconds: 0)` 取完整结果（自带 MCP 进程存活保护，不会死等）。
  2. **大输出自动瘦身与报错优先摘录**：超长响应（默认 >16,000 字符）会自动落盘到 `outputFile` 并附上总行数 `outputTotalLines`，同时从省略段落中优先摘出关键报错行；`codex_run` 冗长的成功命令轨迹也会自动合并统计（失败命令原样保留）。主控按需用自带 `read_file(outputFile, StartLine, EndLine)` 分段查看细节。
  3. **运维与观测**：方向跑偏或用户喊停时调用 `job_cancel(jobId)` 精准中止；`job_list()` 查看任务；`orchestrator_status()` 查看连通性、并发池、**自适应路由建议 `routing`（含各 `taskType` 的探索/利用阶段）**、**跨窗口共享的 `telemetry.activeCooldowns`（分时长冷却）、返工统计、活跃循环警告及当日各模型调用频次/token 统计**。

---

## 七、核心协作与验收流程

### 1. 单轨道开发 + 先跑本地检查 + 分级独立复查
1. **带护栏派单**：写任务必传 `allowedPaths` / `forbiddenPaths`；未开 Worktree 时严禁两方同时写同一 `cwd`。
2. **先跑本地检查 + 防止乱改原有测试**：
   - 主控先核对 `scopeAudit.violations`、`scopeAudit.diffStat`（各文件增删行数，及 DSH `deniedActions`）和 `git diff`；
   - **禁止偷懒改坏原有测试**：修 Bug 或重构时，不能让外派模型通过删减或放宽原有测试来勉强跑通；需要时把已有测试目录放进 `forbiddenPaths`，并在结束后检查 `scopeAudit.changedFiles`；
   - 主控亲自运行本地测试 / 类型检查 / lint；没跑通就直接复用原 `sessionId`/`threadId` 打回返工，不浪费第二个模型去审没跑通的代码。
3. **按改动影响大小决定要不要额外找别的模型复查**：
   - **普通低风险改动（日常大多数）**：常规功能增改、界面样式微调、文档和非核心小改 → 本地测试和构建通过、主控看完 `diff` 没问题就**直接交付**（不额外拉 Codex 再审一轮，也不为小改动硬补多余测试）；
   - **重要 / 高风险改动或发 PR 前**：涉及核心架构重构、并发/状态逻辑、登录安全、支付/数据库迁移，或用户明确要求严格复查 → 找**另一个模型**开新会话跑 **`verdictMode: true`** 只读复查（高风险改动最后由用户确认），尽量跨模型家族对照：

     | 代码由谁写 | 首选复查方 | 备选 |
     | :--- | :--- | :--- |
     | **DSH** (`dsh_run`, DeepSeek 1214) | **ZCode** (`zcode_run`, `verdictMode: true`) | **Codex Sol** (`high`) |
     | **ZCode** (`zcode_run`) | **DSH** (`dsh_run`, DeepSeek 1214, `read_only` + `verdictMode: true`) | **Codex Sol** (`high`) |
     | **内建 Neon / Opus 5.5** | **DSH** (DeepSeek 1214, `verdictMode: true`) 或 **Codex Sol** (`medium`/`high`) | **ZCode** (`verdictMode: true`) |
     | **Codex Sol** | **DSH** (DeepSeek 1214) 或 **ZCode** (`verdictMode: true`) | 仅极端安全/并发核心才动用 **Astra 6.3** (`gpt-6.3-astra`, `read-only`) |

     常规跨家族复查可优先让升级后的 **DSH (DeepSeek 1214)** 或 **Codex Sol**（`codex_run(model: "gpt-6.2-sol", verdictMode: true)`，日常 `medium` / 高风险 `high`，或 `codex_review`）交叉把关以节省 Sol 额度；极高风险核心改动再按上表换更强的另一个模型复查。
4. **返工前先核实证据（verify-before-rework）**：复查结果里每条问题都带 `confidence`（`high`/`medium`/`low`）和 `trigger_path`（具体调用路径、触发条件或最小复现）。服务端会拿文件路径和行号去仓库里核对，对不上就在 `evidenceWarnings`（任务结果里的 `verdictEvidenceWarnings`）中列出原因，同时完整保留原始结论：
   - 文件不存在、指向目录、路径越出工作目录、行号超过文件长度、行范围倒着写；
   - 高危问题却标了 `confidence: "low"`，或者根本没有 `trigger_path`。

   收到 `REJECTED` 后按这个顺序处理：
   - 先看 `verdictEvidenceWarnings` 和每条阻断问题的 `trigger_path`，能对上真实代码再安排返工；
   - 并发、状态机、逻辑类的争议，主控先在源码里核实，或跑一个最小复现确认；确认是复查方误报就直接忽略，不要为了让不存在的 bug 消失而让 worker 改本来正确的代码；
   - 纯风格、命名、个人偏好类建议只会是 `low`，不阻断 `ACCEPTED`，不用为它返工；
   - `evidenceWarnings` 既不是“代码一定有问题”的结论，也不是可以随手丢掉的噪音：核实后要么带着证据返工，要么记录成误报。
5. **交付或返工（汇报一律说人话）**：向用户汇报进度、报错和最终结果时直接说人话，不堆“门控/门禁/断言/爆炸半径/异构裁决”这类黑话，讲清楚改了什么、跑没跑通、有没有问题即可；`REJECTED` 则复用原实现方 `sessionId`/`threadId` 附带核实过的问题清单返工。

### 2. 多模块真并行写模式（Git Worktree + DSH / ZCode 双并发池）
当任务可清晰拆分为 2～4 个互不重叠的独立模块（如 `@api`、`@ui`、`@tests`、`@docs`）时：
1. **建隔离区**：调用 `worktree_create(repoCwd, name, symlinkDirs: [...])` 获取独立 `worktreePath` 与 `orch/*` 分支（默认不复制 `.env*`，仅在用户明确需要时再传 `copyEnv: true`）。
2. **真并行派发**：将各自 `worktreePath` 作为 `cwd`、各自模块路径作为 `allowedPaths`，并发派发 `dsh_run(..., async: true)` / `zcode_run(..., async: true)` / `codex_run(..., async: true)`；优先把 2～4 条轨道分散到 **DSH 和 ZCode 两个池子**（也可以在同一池子里多开 worker），互不抢同一个 `cwd`。
3. **独立验收**：各轨道在对应 `worktreePath` 内先跑确定性测试，再按上方对照表换另一个模型做 `verdictMode: true` 只读复查。
4. **冲突预检 + 主控串行合并与清理**：合并前先调用 `worktree_list(repoCwd)` 检查 `mergeWithMain` 和 `potentialConflicts`（已提交的干净分支走只读 `git merge-tree` 真冲突检查，有未提交改动时自动退回文件名重合检查，绝不重复报两套）；**绝不让子 Agent 自动解合并冲突**；由主控在主仓库逐一审 diff 并串行合并/cherry-pick，最后调用 `worktree_cleanup(repoCwd, worktreePath, deleteBranch: true)` 清理现场。

### 3. 会话卫生
- **返工**：复用原实现方的 `sessionId`（DSH / ZCode 并发池按亲和路由回原进程）或 `threadId`（Codex）。
- **验收**：永远开新会话（`verdictMode: true` 强制拒绝传 `sessionId`/`threadId`）。
- **收尾**：任务结束后调用 `dsh_close({ sessionId })` 或 `zcode_close({ sessionId })` 释放会话；清理已合并的临时 Worktree。
