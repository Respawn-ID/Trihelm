// Bilingual (zh / en) UI copy for Trihelm Live Monitor.
// Pure data + helpers — no DOM side effects, no browser storage APIs.

export const en = {
  /* Topbar */
  "topbar.live": "Live",
  "topbar.paused": "Paused",
  "topbar.error": "Error",
  "topbar.connecting": "connecting…",
  "topbar.liveTitle": "Auto-refresh every 2.5s",
  "topbar.errorTitle": "{msg}",
  "topbar.pauseTitle": "Pause live polling",
  "topbar.resumeTitle": "Resume live polling",
  "topbar.pause": "Pause",
  "topbar.resume": "Resume",
  "topbar.refreshTitle": "Refresh snapshot now",
  "topbar.sendTitle": "Preview & send telemetry summary",
  "topbar.send": "Send",
  "topbar.langTitle": "Switch language",

  /* Loading */
  "loading.title": "Connecting to Trihelm…",
  "loading.sub": "Waiting for initial orchestrator snapshot",
  "loading.bridgeFailed": "Bridge init failed: {msg}",

  /* Banners */
  "banner.refreshFailed": "Refresh failed: {msg}",
  "banner.retry": "Retry",
  "banner.dismiss": "Dismiss",
  "banner.block": " · BLOCK",
  "banner.cooldowns": "Cooldowns ({n})",

  /* KPI strip */
  "kpi.running": "Running",
  "kpi.doneFail": "{done} done · {fail} fail",
  "kpi.doneFailCxl": "{done} done · {fail} fail · {cxl} cxl",
  "kpi.callsToday": "Calls Today",
  "kpi.rework": "{n} rework",
  "kpi.reject": "{n} reject",
  "kpi.cleanToday": "clean today",
  "kpi.costToday": "Cost Today",
  "kpi.inOut": "{inTok} in · {outTok} out",
  "kpi.cacheHit": "Cache Hit",
  "kpi.cached": "{tok} cached",
  "kpi.cooldowns": "Cooldowns",
  "kpi.clear": "Clear",
  "kpi.throttledRoutes": "throttled routes",
  "kpi.allNominal": "all routes nominal",

  /* Pools */
  "pools.empty": "No pools reported",
  "pools.disabled": "Disabled",
  "pools.unavailable": "Unavailable",
  "pools.busyQ": "Busy +{q}q",
  "pools.active": "Active",
  "pools.ready": "Ready",
  "pools.q": "Q",
  "pools.sess": "Sess",
  "pools.today": "Today",

  /* Narrow nav */
  "nav.jobs": "Jobs",
  "nav.telemetry": "Telemetry",
  "nav.infra": "Pools & Config",

  /* Jobs stream */
  "jobs.title": "Live Job Stream",
  "jobs.total": "{n} total",
  "jobs.ofTotal": "{shown} of {total}",
  "jobs.searchPlaceholder": "Filter job, task, model, tool…",
  "jobs.clearSearch": "Clear search",
  "jobs.emptyMatch": "No matching jobs",
  "jobs.emptyNone": "No jobs recorded yet",
  "jobs.emptyMatchSub": "Try clearing the search query or switching status filter.",
  "jobs.emptyNoneSub": "Dispatched Trihelm jobs will stream here live.",
  "jobs.badgeVerdict": "Verdict",
  "jobs.rolledBack": "Rolled Back",
  "jobs.badgeScope": "{n} scope",
  "jobs.badgeGuard": "{n} guard",
  "jobs.tokens": "{v} tok",
  "jobs.cancel": "Cancel",
  "jobs.confirm": "Confirm?",
  "jobs.stopping": "Stopping…",
  "jobs.cancelConfirmTitle": "Click again to confirm cancellation",
  "jobs.cancelTitle": "Cancel running job",
  "jobs.activityTool": "tool:{name}",

  /* Statuses */
  "status.running": "Running",
  "status.cancelling": "Cancelling",
  "status.completed": "Completed",
  "status.failed": "Failed",
  "status.cancelled": "Cancelled",
  "status.unknown": "Unknown",

  /* Job filters */
  "filter.all": "All",
  "filter.running": "Running",
  "filter.done": "Done",
  "filter.failed": "Failed",

  /* Common */
  "common.accepted": "ACCEPTED",
  "common.rejected": "REJECTED",
  "common.default": "default",
  "common.rolledBack": "Rolled Back",

  /* Inspector */
  "insp.backToJobs": "Back to Jobs",
  "insp.noJobTitle": "No job selected",
  "insp.noJobSub": "Select any job from the stream to inspect telemetry, scope audits, guard blocks, and output.",
  "insp.tabOverview": "Overview",
  "insp.tabMetrics": "Metrics",
  "insp.tabScope": "Scope & Guards",
  "insp.tabOutput": "Output",
  "insp.backJobs": "Jobs",
  "insp.copyJobId": "Copy full Job ID",
  "insp.worker": "worker:{id}",
  "insp.liveActivity": "Live Activity",
  "insp.latestTool": "Latest Tool",
  "insp.turnsTools": "Turns / Tools",
  "insp.turnsCalls": "{turns} turns · {calls} calls",
  "insp.lastActivity": "Last Activity",
  "insp.verdictMode": "Verdict Mode",
  "insp.standard": "Standard",
  "insp.modelReasoning": "Model & Reasoning",
  "insp.verdict": "Verdict",
  "insp.checkpoint": "Checkpoint",
  "insp.acceptance": "Acceptance Criteria",
  "insp.cwd": "Working Directory",
  "insp.sessionId": "Session ID",
  "insp.copySessionId": "Copy Session ID",
  "insp.threadId": "Thread ID",
  "insp.copyThreadId": "Copy Thread ID",
  "insp.started": "Started",
  "insp.finished": "Finished",
  "insp.updated": "Updated",
  "insp.timeoutBudget": "Timeout Budget",

  /* Metrics tab */
  "metrics.tokenComposition": "Token Composition",
  "metrics.total": "{total} total",
  "metrics.tokenBreakdown": "Token breakdown",
  "metrics.uncached": "Uncached",
  "metrics.cached": "Cached",
  "metrics.output": "Output",
  "metrics.think": "Think",
  "metrics.cacheHitRate": "Prompt Cache Hit Rate",
  "metrics.cost": "Cost",
  "metrics.inputTok": "Input Tok",
  "metrics.outputTok": "Output Tok",
  "metrics.turns": "Turns",
  "metrics.toolCalls": "Tool Calls",
  "metrics.commands": "Commands",
  "metrics.filesChg": "Files Chg",
  "metrics.thoughtCh": "Thought Ch",
  "metrics.responseCh": "Response Ch",

  /* Scope tab */
  "scope.audit": "Scope Audit",
  "scope.enforced": "Enforced",
  "scope.advisory": "Advisory",
  "scope.filesModified": "{n} files modified",
  "scope.changedRecorded": "{n} changed files recorded",
  "scope.noAudit": "No scope audit data for this job.",
  "scope.violations": "Scope Violations ({n})",
  "scope.ruleLabel": "rule",
  "scope.guardBlocks": "PreToolUse Guard Blocks ({n})",
  "scope.noBlocks": "No blocked tool calls.",
  "scope.time": "Time",
  "scope.tool": "Tool",
  "scope.pathsReason": "Paths / Reason",

  /* Output tab */
  "output.error": "Error",
  "output.errorKind": "Error · {kind}",
  "output.cap": "cap {cap}",
  "output.hint": "Hint: {hint}",
  "output.copyOutputPath": "Copy output path",
  "output.openFileTitle": "Open output file in Antigravity side pane",
  "output.openFile": "Open File",
  "output.responsePreview": "Response Preview",
  "output.copy": "Copy",
  "output.emptyTitle": "No output yet",
  "output.emptyRunning": "Waiting for response output from running worker.",
  "output.emptyNone": "No response preview or output file captured.",

  /* Model telemetry */
  "telemetry.title": "Model Telemetry",
  "telemetry.today": "Today",
  "telemetry.emptyTitle": "No model calls recorded today",
  "telemetry.emptySub": "Per-model latency, cache hit rate, and cost metrics will appear here.",
  "telemetry.activeToday": "{n} active today",
  "telemetry.model": "Model",
  "telemetry.calls": "Calls",
  "telemetry.okErrSuffix": " (Ok/Err)",
  "telemetry.success": "Success",
  "telemetry.cache": "Cache",
  "telemetry.hitSuffix": " Hit",
  "telemetry.inOut": "In / Out",
  "telemetry.avgLat": "Avg Lat",
  "telemetry.cost": "Cost",

  /* Pricing */
  "pricing.sync": "Sync Prices",
  "pricing.syncing": "Syncing…",
  "pricing.syncTitle": "Download latest pricing JSON from models.dev",
  "pricing.catalog": "Pricing Catalog",
  "pricing.modelsCount": "{n} models",
  "pricing.customCount": "{n} custom",
  "pricing.stale": "stale",
  "pricing.notSynced": "not synced",
  "pricing.srcModelsDev": "models.dev",
  "pricing.srcCustom": "custom",
  "pricing.srcCli": "CLI est.",
  "pricing.costTip": "Source: {src} ({match})",
  "pricing.costTipSimple": "Source: {src}",

  /* Adaptive routing matrix */
  "routing.title": "Adaptive Routing Matrix",
  "routing.subtitle": "taskType × pool clean-rate & latency",
  "routing.emptyTitle": "No routing samples yet",
  "routing.emptySub": "Clean run rates and latency per taskType × pool accumulate as jobs finish.",
  "routing.taskType": "Task Type",

  /* Worktrees */
  "worktrees.title": "Worktrees & Checkpoints",
  "worktrees.emptyTitle": "No isolated worktrees",
  "worktrees.emptySub": "Active Git worktrees and rollback checkpoints appear here.",
  "worktrees.dirty": "{n} dirty",
  "worktrees.clean": "clean",
  "worktrees.ckpt": "{n} ckpt",
  "worktrees.ckpts": "{n} ckpts",

  /* Profile */
  "profile.title": "Active Profile",
  "profile.primary": "Primary: {pool}",
  "profile.empty": "No profile loaded",
  "profile.activePools": "Active Coding Pools",
  "profile.availableBackends": "Available Backends",
  "profile.codexDaily": "Codex Daily",
  "profile.codexHeavy": "Codex Heavy",
  "profile.imageModel": "Image Model",
  "profile.uiModel": "UI Model",
  "profile.profilePath": "Profile Path",

  /* Send review modal */
  "sendModal.title": "Review Summary Before Sending",
  "sendModal.hint": "Confirming posts this as a chat message and triggers a reply. You can edit it first or copy it instead.",
  "sendModal.inputLabel": "Editable summary draft",
  "sendModal.close": "Close",
  "sendModal.cancel": "Cancel",
  "sendModal.copyOnly": "Copy Only",
  "sendModal.confirm": "Confirm Send",
  "sendModal.sending": "Sending…",

  /* Toasts */
  "toast.cancelRequested": "Cancel requested for {id}",
  "toast.cancelFailed": "Cancel failed: {msg}",
  "toast.copied": "Copied to clipboard",
  "toast.copyUnavailable": "Copy unavailable in this frame",
  "toast.openedFile": "Opened file in side pane",
  "toast.sidePaneUnavailable": "Side pane unavailable here — path copied",
  "toast.sent": "Snapshot sent to conversation",
  "toast.sendFailed": "Send failed: {msg}",
  "toast.paused": "Auto-refresh paused",
  "toast.resumed": "Auto-refresh resumed",
  "toast.toolCancelled": "Tool cancelled: {reason}",
  "toast.langSwitched": "Switched to English",
  "toast.pricingSynced": "Synced models.dev pricing ({n} models)",
  "toast.pricingSyncFailed": "Pricing sync failed: {msg}",
  "toast.pricingSyncDisabled": "Pricing auto-fetch is disabled by environment",

  /* Markdown chat summary */
  "summary.noSnapshot": "Trihelm Live Monitor: no snapshot loaded yet.",
  "summary.title": "### Trihelm Monitor Snapshot (`v{ver}`)",
  "summary.jobs": "- **Jobs**: {running} running · {completed} completed · {failed} failed · {cancelled} cancelled",
  "summary.today": "- **Today**: {calls} calls · {cost} · {inTok} in / {outTok} out · Cache Hit {pct}",
  "summary.pools": "- **Pools**: {list}",
  "summary.cooldowns": "- **Active Cooldowns ({n})**: {list}",
  "summary.cooldownItem": "`{key}` ({kind}, {dur} left)",
  "summary.running": "**Running Jobs:**",
  "summary.runningJob": "- `{id}` **{tool}**{task} — `{model}` · {el}{stage}",
};

export const zh = {
  /* Topbar */
  "topbar.live": "实时",
  "topbar.paused": "已暂停",
  "topbar.error": "出错",
  "topbar.connecting": "连接中…",
  "topbar.liveTitle": "每 2.5 秒自动刷新",
  "topbar.errorTitle": "{msg}",
  "topbar.pauseTitle": "暂停自动刷新",
  "topbar.resumeTitle": "恢复自动刷新",
  "topbar.pause": "暂停",
  "topbar.resume": "继续",
  "topbar.refreshTitle": "立即刷新快照",
  "topbar.sendTitle": "预览并发送状态摘要",
  "topbar.send": "发送",
  "topbar.langTitle": "切换语言",

  /* Loading */
  "loading.title": "正在连接 Trihelm…",
  "loading.sub": "正在等待初始状态快照",
  "loading.bridgeFailed": "初始化失败：{msg}",

  /* Banners */
  "banner.refreshFailed": "刷新失败：{msg}",
  "banner.retry": "重试",
  "banner.dismiss": "关闭",
  "banner.block": " · 拦截",
  "banner.cooldowns": "冷却中（{n}）",

  /* KPI strip */
  "kpi.running": "运行中",
  "kpi.doneFail": "{done} 完成 · {fail} 失败",
  "kpi.doneFailCxl": "{done} 完成 · {fail} 失败 · {cxl} 已取消",
  "kpi.callsToday": "今日调用",
  "kpi.rework": "{n} 次返工",
  "kpi.reject": "{n} 次退回",
  "kpi.cleanToday": "今日全部顺利",
  "kpi.costToday": "今日花费",
  "kpi.inOut": "输入 {inTok} · 输出 {outTok}",
  "kpi.cacheHit": "缓存命中",
  "kpi.cached": "已缓存 {tok}",
  "kpi.cooldowns": "冷却",
  "kpi.clear": "正常",
  "kpi.throttledRoutes": "部分路由受限",
  "kpi.allNominal": "所有路由正常",

  /* Pools */
  "pools.empty": "暂无池信息",
  "pools.disabled": "已停用",
  "pools.unavailable": "不可用",
  "pools.busyQ": "忙碌 +{q} 排队",
  "pools.active": "活跃",
  "pools.ready": "就绪",
  "pools.q": "排队",
  "pools.sess": "会话",
  "pools.today": "今日",

  /* Narrow nav */
  "nav.jobs": "任务",
  "nav.telemetry": "统计",
  "nav.infra": "池与配置",

  /* Jobs stream */
  "jobs.title": "实时任务流",
  "jobs.total": "共 {n} 个",
  "jobs.ofTotal": "{shown} / {total} 个",
  "jobs.searchPlaceholder": "按任务、模型、工具筛选…",
  "jobs.clearSearch": "清空搜索",
  "jobs.emptyMatch": "没有匹配的任务",
  "jobs.emptyNone": "还没有任务记录",
  "jobs.emptyMatchSub": "可以清空搜索词，或换个状态筛选。",
  "jobs.emptyNoneSub": "派发到 Trihelm 的任务会实时显示在这里。",
  "jobs.badgeVerdict": "评审",
  "jobs.rolledBack": "已回滚",
  "jobs.badgeScope": "{n} 处越界",
  "jobs.badgeGuard": "{n} 次拦截",
  "jobs.tokens": "{v} Token",
  "jobs.cancel": "取消",
  "jobs.confirm": "确认？",
  "jobs.stopping": "停止中…",
  "jobs.cancelConfirmTitle": "再点一次确认取消",
  "jobs.cancelTitle": "取消运行中的任务",
  "jobs.activityTool": "工具:{name}",

  /* Statuses */
  "status.running": "运行中",
  "status.cancelling": "正在取消",
  "status.completed": "已完成",
  "status.failed": "失败",
  "status.cancelled": "已取消",
  "status.unknown": "未知",

  /* Job filters */
  "filter.all": "全部",
  "filter.running": "运行中",
  "filter.done": "已完成",
  "filter.failed": "失败",

  /* Common */
  "common.accepted": "已通过",
  "common.rejected": "已拒绝",
  "common.default": "默认",
  "common.rolledBack": "已回滚",

  /* Inspector */
  "insp.backToJobs": "返回任务列表",
  "insp.noJobTitle": "未选择任务",
  "insp.noJobSub": "从任务流中选择一个任务，查看统计、范围检查、拦截记录和输出。",
  "insp.tabOverview": "概览",
  "insp.tabMetrics": "统计",
  "insp.tabScope": "范围与拦截",
  "insp.tabOutput": "输出",
  "insp.backJobs": "任务",
  "insp.copyJobId": "复制完整任务 ID",
  "insp.worker": "worker:{id}",
  "insp.liveActivity": "实时动态",
  "insp.latestTool": "最近工具",
  "insp.turnsTools": "轮次 / 工具",
  "insp.turnsCalls": "{turns} 轮 · {calls} 次调用",
  "insp.lastActivity": "最近活动",
  "insp.verdictMode": "评审模式",
  "insp.standard": "默认",
  "insp.modelReasoning": "模型与推理",
  "insp.verdict": "评审结果",
  "insp.checkpoint": "检查点",
  "insp.acceptance": "验收条件",
  "insp.cwd": "工作目录",
  "insp.sessionId": "会话 ID",
  "insp.copySessionId": "复制会话 ID",
  "insp.threadId": "线程 ID",
  "insp.copyThreadId": "复制线程 ID",
  "insp.started": "开始时间",
  "insp.finished": "结束时间",
  "insp.updated": "更新时间",
  "insp.timeoutBudget": "超时预算",

  /* Metrics tab */
  "metrics.tokenComposition": "Token 构成",
  "metrics.total": "共 {total}",
  "metrics.tokenBreakdown": "Token 明细",
  "metrics.uncached": "未缓存",
  "metrics.cached": "已缓存",
  "metrics.output": "输出",
  "metrics.think": "思考",
  "metrics.cacheHitRate": "提示词缓存命中率",
  "metrics.cost": "花费",
  "metrics.inputTok": "输入 Token",
  "metrics.outputTok": "输出 Token",
  "metrics.turns": "轮次",
  "metrics.toolCalls": "工具调用",
  "metrics.commands": "命令数",
  "metrics.filesChg": "改动文件",
  "metrics.thoughtCh": "思考字符",
  "metrics.responseCh": "回复字符",

  /* Scope tab */
  "scope.audit": "范围检查",
  "scope.enforced": "强制执行",
  "scope.advisory": "仅提示",
  "scope.filesModified": "修改了 {n} 个文件",
  "scope.changedRecorded": "记录了 {n} 个改动文件",
  "scope.noAudit": "该任务没有范围检查数据。",
  "scope.violations": "范围越界（{n}）",
  "scope.ruleLabel": "规则",
  "scope.guardBlocks": "PreToolUse 拦截记录（{n}）",
  "scope.noBlocks": "没有被拦截的工具调用。",
  "scope.time": "时间",
  "scope.tool": "工具",
  "scope.pathsReason": "路径 / 原因",

  /* Output tab */
  "output.error": "错误",
  "output.errorKind": "错误 · {kind}",
  "output.cap": "上限 {cap}",
  "output.hint": "提示：{hint}",
  "output.copyOutputPath": "复制输出路径",
  "output.openFileTitle": "在 Antigravity 侧边栏打开输出文件",
  "output.openFile": "打开文件",
  "output.responsePreview": "回复预览",
  "output.copy": "复制",
  "output.emptyTitle": "暂无输出",
  "output.emptyRunning": "任务仍在运行，正在等待回复输出。",
  "output.emptyNone": "没有捕获到回复预览或输出文件。",

  /* Model telemetry */
  "telemetry.title": "模型统计",
  "telemetry.today": "今日",
  "telemetry.emptyTitle": "今日还没有模型调用",
  "telemetry.emptySub": "每个模型的延迟、缓存命中和花费会显示在这里。",
  "telemetry.activeToday": "今日活跃 {n} 个",
  "telemetry.model": "模型",
  "telemetry.calls": "调用",
  "telemetry.okErrSuffix": "（成功/失败）",
  "telemetry.success": "成功率",
  "telemetry.cache": "缓存",
  "telemetry.hitSuffix": "命中",
  "telemetry.inOut": "输入 / 输出",
  "telemetry.avgLat": "平均延迟",
  "telemetry.cost": "花费",

  /* Pricing */
  "pricing.sync": "同步价格",
  "pricing.syncing": "同步中…",
  "pricing.syncTitle": "从 models.dev 拉取最新价格表",
  "pricing.catalog": "计费价格表",
  "pricing.modelsCount": "{n} 个模型",
  "pricing.customCount": "{n} 项自定义",
  "pricing.stale": "待更新",
  "pricing.notSynced": "未同步",
  "pricing.srcModelsDev": "models.dev",
  "pricing.srcCustom": "自定义",
  "pricing.srcCli": "CLI 估算",
  "pricing.costTip": "计费来源：{src}（{match}）",
  "pricing.costTipSimple": "计费来源：{src}",

  /* Adaptive routing matrix */
  "routing.title": "自适应路由矩阵",
  "routing.subtitle": "按任务类型 × 池统计顺利率与延迟",
  "routing.emptyTitle": "还没有路由样本",
  "routing.emptySub": "任务完成后，这里会累计各任务类型 × 池的顺利率和延迟。",
  "routing.taskType": "任务类型",

  /* Worktrees */
  "worktrees.title": "Worktree 与检查点",
  "worktrees.emptyTitle": "暂无独立的 Worktree",
  "worktrees.emptySub": "活跃的 Git Worktree 和回滚检查点会显示在这里。",
  "worktrees.dirty": "{n} 处改动",
  "worktrees.clean": "干净",
  "worktrees.ckpt": "{n} 个检查点",
  "worktrees.ckpts": "{n} 个检查点",

  /* Profile */
  "profile.title": "当前配置",
  "profile.primary": "主池：{pool}",
  "profile.empty": "尚未加载配置",
  "profile.activePools": "启用的编码池",
  "profile.availableBackends": "可用后端",
  "profile.codexDaily": "Codex 日常",
  "profile.codexHeavy": "Codex 重型",
  "profile.imageModel": "图像模型",
  "profile.uiModel": "UI 模型",
  "profile.profilePath": "配置文件路径",

  /* Send review modal */
  "sendModal.title": "预览并发送摘要",
  "sendModal.hint": "确认后会作为消息发送到当前对话并触发回复；你可以先修改内容，或仅复制到剪贴板。",
  "sendModal.inputLabel": "可编辑的摘要草稿",
  "sendModal.close": "关闭",
  "sendModal.cancel": "取消",
  "sendModal.copyOnly": "仅复制",
  "sendModal.confirm": "确认发送",
  "sendModal.sending": "发送中…",

  /* Toasts */
  "toast.cancelRequested": "已请求取消 {id}",
  "toast.cancelFailed": "取消失败：{msg}",
  "toast.copied": "已复制到剪贴板",
  "toast.copyUnavailable": "当前环境无法复制",
  "toast.openedFile": "已在侧边栏打开文件",
  "toast.sidePaneUnavailable": "当前环境无法打开侧边栏，已复制路径",
  "toast.sent": "已把快照发送到对话",
  "toast.sendFailed": "发送失败：{msg}",
  "toast.paused": "已暂停自动刷新",
  "toast.resumed": "已恢复自动刷新",
  "toast.toolCancelled": "工具已取消：{reason}",
  "toast.langSwitched": "已切换为中文",
  "toast.pricingSynced": "已同步 models.dev 价格表（{n} 个模型）",
  "toast.pricingSyncFailed": "价格同步失败：{msg}",
  "toast.pricingSyncDisabled": "已禁用在线拉取价格表（离线模式）",

  /* Markdown chat summary */
  "summary.noSnapshot": "Trihelm 实时监控：尚未加载快照。",
  "summary.title": "### Trihelm 监控快照（`v{ver}`）",
  "summary.jobs": "- **任务**：{running} 运行中 · {completed} 已完成 · {failed} 失败 · {cancelled} 已取消",
  "summary.today": "- **今日**：{calls} 次调用 · {cost} · 输入 {inTok} / 输出 {outTok} · 缓存命中 {pct}",
  "summary.pools": "- **池**：{list}",
  "summary.cooldowns": "- **冷却中（{n}）**：{list}",
  "summary.cooldownItem": "`{key}`（{kind}，还剩 {dur}）",
  "summary.running": "**运行中的任务：**",
  "summary.runningJob": "- `{id}` **{tool}**{task} — `{model}` · {el}{stage}",
};

/** Pick "zh" or "en" from host locale, falling back to browser languages. */
export function detectInitialLang(hostContext) {
  let loc = "";
  if (hostContext && typeof hostContext.locale === "string" && hostContext.locale.trim()) {
    loc = hostContext.locale.trim();
  } else if (typeof navigator !== "undefined") {
    const langs = navigator.languages;
    const first = Array.isArray(langs) && typeof langs[0] === "string" ? langs[0] : "";
    const fallback = typeof navigator.language === "string" ? navigator.language : "";
    loc = first || fallback;
  }
  return /^zh/i.test(loc) ? "zh" : "en";
}

export function normalizeLang(lang) {
  return lang === "zh" ? "zh" : "en";
}

/** Translate `key` for `lang`, interpolating `{name}` placeholders from `vars`. */
export function t(lang, key, vars) {
  const table = normalizeLang(lang) === "zh" ? zh : en;
  let s = table[key];
  if (s === undefined) s = en[key];
  if (s === undefined) s = key;
  if (vars) {
    s = s.replace(/\{(\w+)\}/g, (_, k) =>
      vars[k] === undefined || vars[k] === null ? "" : String(vars[k]),
    );
  }
  return s;
}
