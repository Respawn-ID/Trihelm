// Pure HTML view builders for Trihelm Live Monitor.
// Every field from TrihelmMonitorSnapshot is read defensively.

import {
  arr,
  basename,
  clamp,
  esc,
  fmtAgo,
  fmtChars,
  fmtClock,
  fmtDuration,
  fmtInt,
  fmtPct,
  fmtTokens,
  fmtUsd,
  isNum,
  num,
  prettyPath,
  shortId,
  splitKey,
  toMs,
} from "./format.js";
import { emblem, icon } from "./icons.js";

const POOL_ORDER = ["cc", "codex", "dsh", "zcode"];

function poolBadgeClass(pool) {
  const p = String(pool || "").toLowerCase();
  if (p === "cc" || p === "codex" || p === "dsh" || p === "zcode") return `badge-pool-${p}`;
  return "";
}

function statusMeta(status) {
  switch (status) {
    case "running":
      return { cls: "badge-info", dot: "s-running", label: "Running" };
    case "cancelling":
      return { cls: "badge-warn", dot: "s-cancelling", label: "Cancelling" };
    case "completed":
      return { cls: "badge-ok", dot: "s-completed", label: "Completed" };
    case "failed":
      return { cls: "badge-err", dot: "s-failed", label: "Failed" };
    case "cancelled":
      return { cls: "", dot: "s-cancelled", label: "Cancelled" };
    default:
      return { cls: "", dot: "s-cancelled", label: status || "Unknown" };
  }
}

export function isRunningStatus(status) {
  return status === "running" || status === "cancelling";
}

/** Live elapsed ms for a job, accounting for client-side ticks since snapshot receipt. */
export function liveElapsed(job, now, receivedAt) {
  const base = num(job?.elapsedMs, 0);
  if (isRunningStatus(job?.status) && isNum(receivedAt)) {
    return base + Math.max(0, now - receivedAt);
  }
  return base;
}

/** Live remaining ms for a cooldown, accounting for client-side ticks. */
export function liveCooldownMs(cd, now, receivedAt) {
  if (cd?.expiresAt) {
    const exp = toMs(cd.expiresAt);
    if (isNum(exp)) return Math.max(0, exp - now);
  }
  const base = num(cd?.remainingMs, 0);
  if (isNum(receivedAt)) return Math.max(0, base - Math.max(0, now - receivedAt));
  return base;
}

/** Filter jobs by status pill and free-text query. */
export function filterJobs(jobs, { filter, query }) {
  const list = arr(jobs);
  const q = String(query || "").trim().toLowerCase();
  return list.filter((j) => {
    if (filter === "running" && !isRunningStatus(j.status)) return false;
    if (filter === "completed" && j.status !== "completed") return false;
    if (filter === "failed" && j.status !== "failed" && j.status !== "cancelled") return false;
    if (q) {
      const hay = [j.jobId, j.taskId, j.model, j.tool, j.workerId, j.cwd, j.status]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function jobCounts(jobs) {
  const list = arr(jobs);
  let running = 0;
  let completed = 0;
  let failed = 0;
  for (const j of list) {
    if (isRunningStatus(j.status)) running++;
    else if (j.status === "completed") completed++;
    else if (j.status === "failed" || j.status === "cancelled") failed++;
  }
  return { all: list.length, running, completed, failed };
}

/* ==================== TOP BAR ==================== */
export function renderTopbar(state) {
  const ver = state.snapshot?.version ? `v${state.snapshot.version}` : "v1.11.0";
  const pillCls = state.pollError ? "is-err" : state.paused ? "is-paused" : "is-live";
  const pillLabel = state.pollError ? "Error" : state.paused ? "Paused" : "Live";
  const ago = state.receivedAt ? fmtAgo(state.receivedAt) : "connecting…";

  return `
    <div class="brand">
      <div class="brand-mark">${emblem({ size: 20 })}</div>
      <div class="brand-title">
        <span class="brand-name">Trihelm</span>
        <span class="ver-pill">${esc(ver)}</span>
      </div>
      <span class="live-pill ${pillCls}" title="${state.pollError ? esc(state.pollError) : "Auto-refresh every 2.5s"}">
        <span class="dot${!state.paused && !state.pollError ? " dot-pulse" : ""}"></span>
        <span>${pillLabel}</span>
      </span>
      <span class="updated-ago" data-tick-updated>${esc(ago)}</span>
    </div>
    <div class="actions">
      <button class="btn" data-act="toggle-pause" title="${state.paused ? "Resume live polling" : "Pause live polling"}">
        ${icon(state.paused ? "play" : "pause", "ic-sm")}
        <span class="btn-label-hide-sm">${state.paused ? "Resume" : "Pause"}</span>
      </button>
      <button class="btn btn-icon" data-act="refresh" title="Refresh snapshot now" ${state.polling ? "disabled" : ""}>
        ${icon("refresh", state.polling ? "ic-sm spin" : "ic-sm")}
      </button>
      ${
        state.canMessage
          ? `<button class="btn btn-primary" data-act="send-chat" title="Send current telemetry summary to conversation">
              ${icon("send", "ic-sm")}
              <span class="btn-label-hide-sm">Send</span>
            </button>`
          : ""
      }
    </div>
  `;
}

/* ==================== BANNERS (ERROR + COOLDOWNS) ==================== */
export function renderBanners(state, now = Date.now()) {
  const parts = [];
  if (state.pollError) {
    parts.push(`
      <div class="banner banner-err" role="alert">
        ${icon("alert", "ic-sm")}
        <span class="trunc" style="flex:1">Refresh failed: ${esc(state.pollError)}</span>
        <button class="btn btn-sm btn-danger" data-act="refresh">Retry</button>
        <button class="btn btn-sm btn-icon" data-act="dismiss-error" title="Dismiss">${icon("x", "ic-sm")}</button>
      </div>
    `);
  }

  const cds = arr(state.snapshot?.cooldowns).filter((c) => liveCooldownMs(c, now, state.receivedAt) > 0 || c.remainingMs > 0);
  if (cds.length > 0) {
    const chips = cds
      .map((cd, i) => {
        const rem = liveCooldownMs(cd, now, state.receivedAt);
        const blocking = Boolean(cd.blocksDispatch);
        return `
          <span class="cd-chip${blocking ? " is-blocking" : ""}" title="${esc(cd.message || cd.errorKind || "")}">
            <span class="cd-tag">${esc(cd.errorKind || "cooldown")}${blocking ? " · BLOCK" : ""}</span>
            <span class="mono" style="font-weight:600">${esc(cd.key || cd.backend || "unknown")}</span>
            <span class="cd-timer" data-tick-cd="${i}">${esc(fmtDuration(rem))}</span>
            ${cd.message ? `<span class="trunc cd-msg">${esc(cd.message)}</span>` : ""}
          </span>
        `;
      })
      .join("");
    parts.push(`
      <div class="banner banner-cd" role="status">
        ${icon("hourglass", "ic-sm")}
        <span style="font-weight:650;white-space:nowrap">Cooldowns (${cds.length})</span>
        <div class="cd-list">${chips}</div>
      </div>
    `);
  }
  return parts.join("");
}

/* ==================== KPI TICKER STRIP ==================== */
export function renderKpis(snap) {
  const s = snap?.summary || {};
  const running = num(s.runningJobs, 0);
  const completed = num(s.completedJobs, 0);
  const failed = num(s.failedJobs, 0);
  const cancelled = num(s.cancelledJobs, 0);
  const calls = num(s.totalCallsToday, 0);
  const rework = num(s.reworkCallsToday, 0);
  const rejects = num(s.verdictRejectionsToday, 0);
  const cost = isNum(s.totalCostUsdToday) ? s.totalCostUsdToday : null;
  const inTok = num(s.totalInputTokensToday, 0);
  const cachedTok = num(s.totalCachedTokensToday, 0);
  const outTok = num(s.totalOutputTokensToday, 0);
  const cachePct = isNum(s.cacheHitRatePct) ? clamp(s.cacheHitRatePct, 0, 100) : null;
  const cooldowns = num(s.activeCooldownCount, arr(snap?.cooldowns).length);

  const callSubParts = [];
  if (rework > 0) callSubParts.push(`${rework} rework`);
  if (rejects > 0) callSubParts.push(`${rejects} reject`);
  const callSub = callSubParts.length ? callSubParts.join(" · ") : "clean today";

  return `
    <div class="kpi">
      <div class="kpi-head"><span>Running</span>${icon("activity", "ic-sm")}</div>
      <div class="kpi-val${running > 0 ? " is-info" : ""}">
        ${running > 0 ? `<span class="dot dot-pulse" style="margin-right:1px"></span>` : ""}
        <span>${fmtInt(running)}</span>
      </div>
      <div class="kpi-sub trunc">
        <span>${fmtInt(completed)} done · ${fmtInt(failed)} fail${cancelled ? ` · ${fmtInt(cancelled)} cxl` : ""}</span>
      </div>
    </div>
    <div class="kpi">
      <div class="kpi-head"><span>Calls Today</span>${icon("zap", "ic-sm")}</div>
      <div class="kpi-val">${fmtInt(calls)}</div>
      <div class="kpi-sub trunc">${esc(callSub)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-head"><span>Cost Today</span>${icon("coin", "ic-sm")}</div>
      <div class="kpi-val">${esc(fmtUsd(cost))}</div>
      <div class="kpi-sub mono trunc">${esc(fmtTokens(inTok))} in · ${esc(fmtTokens(outTok))} out</div>
    </div>
    <div class="kpi">
      <div class="kpi-head"><span>Cache Hit</span>${icon("cache", "ic-sm")}</div>
      <div class="kpi-val${cachePct !== null && cachePct >= 50 ? " is-ok" : ""}">${esc(fmtPct(cachePct, 0))}</div>
      <div class="kpi-sub">
        ${cachePct !== null ? `<span class="kpi-bar"><i style="width:${cachePct.toFixed(1)}%"></i></span>` : ""}
        <span class="mono trunc">${esc(fmtTokens(cachedTok))} cached</span>
      </div>
    </div>
    <div class="kpi">
      <div class="kpi-head"><span>Cooldowns</span>${icon("shield", "ic-sm")}</div>
      <div class="kpi-val${cooldowns > 0 ? " is-warn" : " is-ok"}">${cooldowns > 0 ? fmtInt(cooldowns) : "Clear"}</div>
      <div class="kpi-sub trunc">${cooldowns > 0 ? "throttled routes" : "all routes nominal"}</div>
    </div>
  `;
}

/* ==================== POOLS CONCURRENCY STRIP ==================== */
export function renderPools(snap) {
  const pools = arr(snap?.pools);
  if (pools.length === 0) {
    return `<div class="panel"><div class="empty"><div class="empty-title">No pools reported</div></div></div>`;
  }
  const sorted = [...pools].sort((a, b) => {
    const ia = POOL_ORDER.indexOf(a.id);
    const ib = POOL_ORDER.indexOf(b.id);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });

  return sorted
    .map((p) => {
      const enabled = Boolean(p.enabled);
      const avail = Boolean(p.available);
      const max = Math.max(0, num(p.maxConcurrency, 0));
      const busy = Math.max(0, num(p.busyWorkers, 0));
      const queued = Math.max(0, num(p.queuedWaiters, 0));
      const sessions = Math.max(0, num(p.boundSessions, 0));
      const calls = Math.max(0, num(p.todayCalls, 0));

      let stCls = "";
      let stLabel = "Disabled";
      if (!enabled) {
        stCls = "";
        stLabel = "Disabled";
      } else if (!avail) {
        stCls = "is-err";
        stLabel = "Unavailable";
      } else if (busy > 0) {
        stCls = "is-busy";
        stLabel = queued > 0 ? `Busy +${queued}q` : "Active";
      } else {
        stCls = "is-ok";
        stLabel = "Ready";
      }

      // Segmented slot bar (discrete segments up to 12; proportional fallback if > 12)
      let segHtml = "";
      if (max <= 0) {
        segHtml = `<div class="slot-segs"><span class="slot-seg"></span></div>`;
      } else if (max <= 12) {
        let s = "";
        for (let i = 0; i < max; i++) {
          s += `<span class="slot-seg${i < busy ? " is-busy" : ""}"></span>`;
        }
        segHtml = `<div class="slot-segs">${s}</div>`;
      } else {
        const pct = clamp((busy / max) * 100, 0, 100);
        segHtml = `<div class="micro-bar" style="height:7px"><i style="width:${pct.toFixed(1)}%;background:var(--pool-accent,var(--accent))"></i></div>`;
      }

      return `
        <div class="pool-card${!enabled || !avail ? " is-off" : ""}" data-pool="${esc(p.id)}">
          <div class="pool-top">
            <div class="pool-name">
              <span class="pool-id trunc">${esc(p.label || p.id)}</span>
              ${p.family ? `<span class="badge ${poolBadgeClass(p.id)}">${esc(p.family)}</span>` : ""}
            </div>
            <span class="pool-status ${stCls}">${esc(stLabel)}</span>
          </div>
          <div class="slot-row">
            ${segHtml}
            <span class="slot-ratio">${busy}/${max}</span>
          </div>
          <div class="pool-meta">
            <div class="pool-meta-vals">
              <span>Q <b>${queued}</b></span>
              <span>Sess <b>${sessions}</b></span>
              <span>Today <b>${fmtInt(calls)}</b></span>
            </div>
            ${p.version ? `<span class="pool-ver trunc" title="${esc(p.version)}">${esc(p.version)}</span>` : ""}
          </div>
        </div>
      `;
    })
    .join("");
}

/* ==================== NARROW NAV TABS ==================== */
export function renderNavTabs(state) {
  const counts = jobCounts(state.snapshot?.jobs);
  const modelsCount = arr(state.snapshot?.todayByModel).length;
  const poolsCount = arr(state.snapshot?.pools).length;
  const tabs = [
    { id: "jobs", label: "Jobs", count: counts.running > 0 ? counts.running : counts.all, live: counts.running > 0 },
    { id: "telemetry", label: "Telemetry", count: modelsCount, live: false },
    { id: "infra", label: "Pools & Config", count: poolsCount, live: false },
  ];
  return tabs
    .map(
      (t) => `
      <button class="nav-tab${state.narrowTab === t.id ? " is-active" : ""}" data-act="nav-tab" data-tab="${t.id}">
        <span>${t.label}</span>
        <span class="tab-count${t.live ? " is-live" : ""}">${fmtInt(t.count)}</span>
      </button>
    `,
    )
    .join("");
}

/* ==================== JOB STREAM ==================== */
export function renderJobFilters(state) {
  const c = jobCounts(state.snapshot?.jobs);
  const pills = [
    { id: "all", label: "All", n: c.all },
    { id: "running", label: "Running", n: c.running },
    { id: "completed", label: "Done", n: c.completed },
    { id: "failed", label: "Failed", n: c.failed },
  ];
  return pills
    .map(
      (p) => `
      <button class="pill-btn${state.jobFilter === p.id ? " is-active" : ""}" data-act="job-filter" data-filter="${p.id}">
        <span>${p.label}</span>
        <span class="pill-cnt">${p.n}</span>
      </button>
    `,
    )
    .join("");
}

export function renderJobList(state, now = Date.now()) {
  const filtered = filterJobs(state.snapshot?.jobs, { filter: state.jobFilter, query: state.jobQuery });
  if (filtered.length === 0) {
    const hasAny = arr(state.snapshot?.jobs).length > 0;
    return `
      <div class="empty">
        ${icon(hasAny ? "search" : "layers", "ic-lg")}
        <div class="empty-title">${hasAny ? "No matching jobs" : "No jobs recorded yet"}</div>
        <div class="empty-sub">${
          hasAny
            ? "Try clearing the search query or switching status filter."
            : "Dispatched Trihelm jobs will stream here live."
        }</div>
      </div>
    `;
  }

  return filtered
    .map((j) => {
      const sm = statusMeta(j.status);
      const selected = state.selectedJobId === j.jobId;
      const elapsed = liveElapsed(j, now, state.receivedAt);
      const isRun = isRunningStatus(j.status);
      const confirming = state.confirmCancelId === j.jobId;
      const cancellingNow = state.cancellingIds.has(j.jobId) || j.status === "cancelling";
      const violCount = arr(j.scopeAudit?.violations).length;
      const hookCount = Math.max(arr(j.hookBlocks).length, num(j.progress?.hookBlocksCount, 0));

      const badges = [];
      if (j.reasoningEffort) badges.push(`<span class="badge">${esc(j.reasoningEffort)}</span>`);
      if (j.verdict === "ACCEPTED") badges.push(`<span class="badge badge-ok">ACCEPTED</span>`);
      else if (j.verdict === "REJECTED") badges.push(`<span class="badge badge-err">REJECTED</span>`);
      else if (j.verdictMode) badges.push(`<span class="badge badge-info">Verdict</span>`);
      if (j.rolledBack) badges.push(`<span class="badge badge-warn">Rolled Back</span>`);
      if (violCount > 0) badges.push(`<span class="badge badge-err">${violCount} scope</span>`);
      if (hookCount > 0) badges.push(`<span class="badge badge-warn">${hookCount} guard</span>`);

      const tokTotal = isNum(j.usage?.inputTokens) || isNum(j.usage?.outputTokens)
        ? `${fmtTokens(num(j.usage?.inputTokens, 0) + num(j.usage?.outputTokens, 0))} tok`
        : "";
      const costStr = isNum(j.usage?.costUsd) ? fmtUsd(j.usage.costUsd) : "";
      const usageMini = [tokTotal, costStr].filter(Boolean).join(" · ");

      let activity = "";
      if (isRun && j.progress) {
        const bits = [];
        if (j.progress.stage) bits.push(j.progress.stage);
        if (j.progress.latestTool) bits.push(`tool:${j.progress.latestTool}`);
        if (j.progress.lastActivity) bits.push(j.progress.lastActivity);
        if (bits.length) {
          activity = `<div class="job-activity"><span class="trunc">${esc(bits.join(" · "))}</span></div>`;
        }
      } else if (j.error) {
        activity = `<div class="job-activity" style="color:var(--err-tx)"><span class="trunc">${esc(j.error)}</span></div>`;
      } else if (j.cwd) {
        activity = `<div class="job-activity"><span class="mono trunc">${esc(prettyPath(j.cwd))}</span></div>`;
      }

      const cancelBtn = isRun
        ? `<button class="btn btn-sm ${confirming ? "btn-danger-solid" : "btn-danger"}"
             data-act="cancel-job" data-job="${esc(j.jobId)}"
             ${cancellingNow ? "disabled" : ""}
             title="${confirming ? "Click again to confirm cancellation" : "Cancel running job"}">
             ${cancellingNow ? "Stopping…" : confirming ? "Confirm?" : "Cancel"}
           </button>`
        : "";

      return `
        <div class="job-row${selected ? " is-selected" : ""}" data-act="select-job" data-job="${esc(j.jobId)}">
          <div class="job-main">
            <span class="status-dot ${sm.dot}" title="${esc(sm.label)}"></span>
            <div class="job-body">
              <div class="job-line1">
                <span class="tool-tag">${esc(j.tool || "job")}</span>
                ${j.taskId ? `<span class="job-task trunc">${esc(j.taskId)}</span>` : ""}
                <span class="job-id-dim">${esc(shortId(j.jobId, 10))}</span>
              </div>
              <div class="job-line2">
                ${j.model ? `<span class="mono trunc" style="max-width:210px">${esc(j.model)}</span>` : ""}
                ${badges.join("")}
              </div>
              ${activity}
            </div>
          </div>
          <div class="job-right">
            <span class="job-dur" data-tick-job="${esc(j.jobId)}">${esc(fmtDuration(elapsed))}</span>
            ${usageMini ? `<span class="job-usage-mini">${esc(usageMini)}</span>` : ""}
            ${cancelBtn}
          </div>
        </div>
      `;
    })
    .join("");
}

/* ==================== JOB INSPECTOR ==================== */
export function renderInspector(state, now = Date.now()) {
  const jobs = arr(state.snapshot?.jobs);
  const job = jobs.find((j) => j.jobId === state.selectedJobId) || null;

  if (!job) {
    return `
      <div class="insp-back">
        <button class="btn btn-sm" data-act="close-inspector">${icon("back", "ic-sm")} Back to Jobs</button>
      </div>
      <div class="empty" style="padding:48px 18px">
        ${icon("terminal", "ic-lg")}
        <div class="empty-title">No job selected</div>
        <div class="empty-sub">Select any job from the stream to inspect telemetry, scope audits, guard blocks, and output.</div>
      </div>
    `;
  }

  const sm = statusMeta(job.status);
  const elapsed = liveElapsed(job, now, state.receivedAt);
  const isRun = isRunningStatus(job.status);
  const confirming = state.confirmCancelId === job.jobId;
  const cancellingNow = state.cancellingIds.has(job.jobId) || job.status === "cancelling";
  const scopeAlerts = arr(job.scopeAudit?.violations).length + arr(job.hookBlocks).length;
  const hasErr = Boolean(job.error || job.errorInfo);

  const tabs = [
    { id: "overview", label: "Overview" },
    { id: "metrics", label: "Metrics" },
    { id: "scope", label: "Scope & Guards", badge: scopeAlerts > 0 ? scopeAlerts : null, warn: true },
    { id: "output", label: "Output", dot: hasErr },
  ];

  const tabHtml = tabs
    .map(
      (t) => `
      <button class="insp-tab${state.inspectorTab === t.id ? " is-active" : ""}" data-act="insp-tab" data-tab="${t.id}">
        <span>${t.label}</span>
        ${t.badge ? `<span class="badge badge-err" style="height:15px;padding:0 4px">${t.badge}</span>` : ""}
        ${t.dot ? `<span class="dot" style="color:var(--err-tx)"></span>` : ""}
      </button>
    `,
    )
    .join("");

  let bodyHtml = "";
  if (state.inspectorTab === "overview") bodyHtml = renderInspOverview(job, elapsed);
  else if (state.inspectorTab === "metrics") bodyHtml = renderInspMetrics(job);
  else if (state.inspectorTab === "scope") bodyHtml = renderInspScope(job);
  else bodyHtml = renderInspOutput(job);

  return `
    <div class="insp-back">
      <button class="btn btn-sm" data-act="close-inspector">${icon("back", "ic-sm")} Jobs</button>
      <span class="trunc" style="flex:1;color:var(--tx-2)">${esc(job.taskId || shortId(job.jobId, 12))}</span>
    </div>
    <div class="insp-hd">
      <div class="insp-hd-top">
        <div class="insp-title">
          <span class="badge ${sm.cls}">${esc(sm.label)}</span>
          <span class="tool-tag">${esc(job.tool || "job")}</span>
          ${job.taskId ? `<span class="trunc">${esc(job.taskId)}</span>` : ""}
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
          <span class="mono" style="font-weight:650;font-size:12px" data-tick-job="${esc(job.jobId)}">${esc(fmtDuration(elapsed))}</span>
          ${
            isRun
              ? `<button class="btn btn-sm ${confirming ? "btn-danger-solid" : "btn-danger"}"
                   data-act="cancel-job" data-job="${esc(job.jobId)}"
                   ${cancellingNow ? "disabled" : ""}>
                   ${cancellingNow ? "Stopping…" : confirming ? "Confirm?" : "Cancel"}
                 </button>`
              : ""
          }
        </div>
      </div>
      <div class="insp-id-row">
        <button class="copy-chip" data-act="copy" data-copy="${esc(job.jobId)}" title="Copy full Job ID">
          <span class="trunc">${esc(job.jobId)}</span>
          ${icon("copy", "ic-sm")}
        </button>
        ${job.workerId ? `<span class="mono">worker:${esc(job.workerId)}</span>` : ""}
      </div>
    </div>
    <div class="insp-tabs">${tabHtml}</div>
    <div class="insp-body">${bodyHtml}</div>
  `;
}

function renderInspOverview(job, elapsed) {
  const timeoutPct = isNum(job.timeoutMs) && job.timeoutMs > 0 ? clamp((elapsed / job.timeoutMs) * 100, 0, 100) : null;
  const p = job.progress;

  const progressCard = p
    ? `
      <div class="sub-card">
        <div class="sub-card-title">
          <span>Live Activity</span>
          ${p.stage ? `<span class="badge badge-info">${esc(p.stage)}</span>` : ""}
        </div>
        <div class="kv-grid">
          ${p.latestTool ? `<div class="kv"><span class="kv-k">Latest Tool</span><span class="kv-v mono">${esc(p.latestTool)}</span></div>` : ""}
          ${isNum(p.assistantTurns) ? `<div class="kv"><span class="kv-k">Turns / Tools</span><span class="kv-v mono">${p.assistantTurns} turns · ${num(p.toolCallCount, 0)} calls</span></div>` : ""}
          ${p.lastActivity ? `<div class="kv span-2"><span class="kv-k">Last Activity</span><span class="kv-v">${esc(p.lastActivity)}</span></div>` : ""}
        </div>
      </div>
    `
    : "";

  const verdictBadge =
    job.verdict === "ACCEPTED"
      ? `<span class="badge badge-ok">ACCEPTED</span>`
      : job.verdict === "REJECTED"
        ? `<span class="badge badge-err">REJECTED</span>`
        : job.verdictMode
          ? `<span class="badge badge-info">Verdict Mode</span>`
          : `<span style="color:var(--tx-3)">Standard</span>`;

  return `
    ${progressCard}
    <div class="kv-grid">
      <div class="kv span-2">
        <span class="kv-k">Model & Reasoning</span>
        <span class="kv-v">
          <span class="mono">${esc(job.model || "default")}</span>
          ${job.reasoningEffort ? `<span class="badge">${esc(job.reasoningEffort)}</span>` : ""}
        </span>
      </div>
      <div class="kv">
        <span class="kv-k">Verdict</span>
        <span class="kv-v">${verdictBadge}</span>
      </div>
      <div class="kv">
        <span class="kv-k">Checkpoint</span>
        <span class="kv-v">
          ${job.checkpointId ? `<span class="mono">${esc(shortId(job.checkpointId, 10))}</span>` : `<span style="color:var(--tx-3)">—</span>`}
          ${job.rolledBack ? `<span class="badge badge-warn">${icon("rollback", "ic-sm")} Rolled Back</span>` : ""}
        </span>
      </div>
      ${
        job.acceptance
          ? `<div class="kv span-2"><span class="kv-k">Acceptance Criteria</span><span class="kv-v">${esc(job.acceptance)}</span></div>`
          : ""
      }
      <div class="kv span-2">
        <span class="kv-k">Working Directory</span>
        <span class="kv-v mono">${esc(job.cwd ? prettyPath(job.cwd) : "—")}</span>
      </div>
      ${
        job.sessionId
          ? `<div class="kv span-2">
              <span class="kv-k">Session ID</span>
              <span class="kv-v">
                <button class="copy-chip" data-act="copy" data-copy="${esc(job.sessionId)}" title="Copy Session ID">
                  <span class="trunc">${esc(job.sessionId)}</span>${icon("copy", "ic-sm")}
                </button>
              </span>
            </div>`
          : ""
      }
      ${
        job.threadId
          ? `<div class="kv span-2">
              <span class="kv-k">Thread ID</span>
              <span class="kv-v">
                <button class="copy-chip" data-act="copy" data-copy="${esc(job.threadId)}" title="Copy Thread ID">
                  <span class="trunc">${esc(job.threadId)}</span>${icon("copy", "ic-sm")}
                </button>
              </span>
            </div>`
          : ""
      }
      <div class="kv">
        <span class="kv-k">Started</span>
        <span class="kv-v mono">${esc(fmtClock(toMs(job.startedAt)))}</span>
      </div>
      <div class="kv">
        <span class="kv-k">${job.finishedAt ? "Finished" : "Updated"}</span>
        <span class="kv-v mono">${esc(fmtClock(toMs(job.finishedAt || job.updatedAt)))}</span>
      </div>
    </div>
    ${
      timeoutPct !== null
        ? `<div class="sub-card">
            <div class="sub-card-title">
              <span>Timeout Budget</span>
              <span class="mono">${esc(fmtDuration(elapsed))} / ${esc(fmtDuration(job.timeoutMs))}</span>
            </div>
            <div class="prog-bar ${timeoutPct > 85 ? "bar-err" : timeoutPct > 65 ? "bar-warn" : "bar-info"}">
              <i style="width:${timeoutPct.toFixed(1)}%"></i>
            </div>
          </div>`
        : ""
    }
  `;
}

function renderInspMetrics(job) {
  const u = job.usage || {};
  const p = job.progress || {};
  const input = num(u.inputTokens, 0);
  const cached = num(u.cachedInputTokens, 0);
  const uncached = isNum(u.uncachedInputTokens) ? u.uncachedInputTokens : Math.max(0, input - cached);
  const output = num(u.outputTokens, 0);
  const thinking = num(u.thinkingTokens, 0);
  const totalTok = uncached + cached + output + thinking;
  const cachePct = input > 0 ? clamp((cached / input) * 100, 0, 100) : null;

  const pct = (v) => (totalTok > 0 ? ((v / totalTok) * 100).toFixed(2) : "0");

  return `
    <div class="sub-card">
      <div class="sub-card-title">
        <span>Token Composition</span>
        <span class="mono">${esc(fmtTokens(totalTok))} total</span>
      </div>
      <div class="tok-bar" title="Token breakdown">
        ${uncached > 0 ? `<span class="tok-seg-uncached" style="width:${pct(uncached)}%"></span>` : ""}
        ${cached > 0 ? `<span class="tok-seg-cached" style="width:${pct(cached)}%"></span>` : ""}
        ${output > 0 ? `<span class="tok-seg-out" style="width:${pct(output)}%"></span>` : ""}
        ${thinking > 0 ? `<span class="tok-seg-think" style="width:${pct(thinking)}%"></span>` : ""}
      </div>
      <div class="tok-legend mono">
        <span class="legend-item"><i class="legend-sw tok-seg-uncached"></i>Uncached ${esc(fmtTokens(uncached))}</span>
        <span class="legend-item"><i class="legend-sw tok-seg-cached"></i>Cached ${esc(fmtTokens(cached))}</span>
        <span class="legend-item"><i class="legend-sw tok-seg-out"></i>Output ${esc(fmtTokens(output))}</span>
        ${thinking > 0 ? `<span class="legend-item"><i class="legend-sw tok-seg-think"></i>Think ${esc(fmtTokens(thinking))}</span>` : ""}
      </div>
    </div>

    ${
      cachePct !== null
        ? `<div class="sub-card">
            <div class="sub-card-title">
              <span>Prompt Cache Hit Rate</span>
              <span class="mono" style="color:var(--ok-tx)">${esc(fmtPct(cachePct, 1))}</span>
            </div>
            <div class="prog-bar bar-ok">
              <i style="width:${cachePct.toFixed(1)}%"></i>
            </div>
          </div>`
        : ""
    }

    <div class="stat-tiles">
      <div class="stat-tile"><div class="stat-tile-k">Cost</div><div class="stat-tile-v">${esc(fmtUsd(u.costUsd))}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">Input Tok</div><div class="stat-tile-v">${esc(fmtTokens(u.inputTokens))}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">Output Tok</div><div class="stat-tile-v">${esc(fmtTokens(u.outputTokens))}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">Turns</div><div class="stat-tile-v">${isNum(p.assistantTurns) ? fmtInt(p.assistantTurns) : "—"}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">Tool Calls</div><div class="stat-tile-v">${isNum(p.toolCallCount) ? fmtInt(p.toolCallCount) : "—"}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">Commands</div><div class="stat-tile-v">${isNum(p.commandsRun) ? fmtInt(p.commandsRun) : "—"}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">Files Chg</div><div class="stat-tile-v">${isNum(p.filesChanged) ? fmtInt(p.filesChanged) : "—"}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">Thought Ch</div><div class="stat-tile-v">${esc(fmtChars(p.thoughtChars))}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">Response Ch</div><div class="stat-tile-v">${esc(fmtChars(p.responseChars))}</div></div>
    </div>
  `;
}

function renderInspScope(job) {
  const sa = job.scopeAudit;
  const violations = arr(sa?.violations);
  const diff = sa?.diffStat;
  const diffFiles = arr(diff?.files);
  const changed = arr(sa?.changedFiles);
  const hooks = arr(job.hookBlocks);

  const added = num(diff?.totalAdded, 0);
  const deleted = num(diff?.totalDeleted, 0);
  const diffTotal = added + deleted;

  let diffHtml = "";
  if (sa) {
    const fileRows =
      diffFiles.length > 0
        ? diffFiles
            .map(
              (f) => `
              <div class="file-item">
                <span class="trunc" title="${esc(f.path)}">${esc(f.path)}</span>
                <span style="white-space:nowrap">
                  <span class="diff-add">+${num(f.added, 0)}</span>
                  <span class="diff-del" style="margin-left:5px">-${num(f.deleted, 0)}</span>
                </span>
              </div>
            `,
            )
            .join("")
        : changed
            .map((p) => `<div class="file-item"><span class="trunc" title="${esc(p)}">${esc(p)}</span></div>`)
            .join("");

    diffHtml = `
      <div class="sub-card">
        <div class="sub-card-title">
          <span>Scope Audit</span>
          <span class="badge ${sa.enforced ? "badge-info" : ""}">${sa.enforced ? "Enforced" : "Advisory"}</span>
        </div>
        ${
          diff
            ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px">
                <span>${diffFiles.length || changed.length} files modified</span>
                <span><span class="diff-add">+${fmtInt(added)}</span> <span class="diff-del">-${fmtInt(deleted)}</span></span>
              </div>
              ${
                diffTotal > 0
                  ? `<div class="tok-bar" style="height:5px">
                      <span style="background:var(--ok-tx);width:${((added / diffTotal) * 100).toFixed(1)}%"></span>
                      <span style="background:var(--err-tx);width:${((deleted / diffTotal) * 100).toFixed(1)}%"></span>
                    </div>`
                  : ""
              }`
            : `<div style="font-size:11.5px;color:var(--tx-3)">${changed.length} changed files recorded</div>`
        }
        ${fileRows ? `<div class="file-list">${fileRows}</div>` : ""}
      </div>
    `;
  } else {
    diffHtml = `
      <div class="sub-card">
        <div class="sub-card-title"><span>Scope Audit</span></div>
        <div style="font-size:11.5px;color:var(--tx-3)">No scope audit data for this job.</div>
      </div>
    `;
  }

  const violHtml =
    violations.length > 0
      ? `
        <div class="sub-card is-err">
          <div class="sub-card-title" style="color:var(--err-tx)">
            <span>Scope Violations (${violations.length})</span>
            ${icon("alert", "ic-sm")}
          </div>
          ${violations
            .map(
              (v) => `
              <div style="padding:5px 7px;border-radius:4px;background:var(--bg-1);border:1px solid var(--err-bd);font-size:11px">
                <div class="mono" style="font-weight:600;color:var(--err-tx)">${esc(v.path)}</div>
                <div style="color:var(--tx-2);margin-top:2px">${esc(v.reason)}${v.matchedRule ? ` · rule <span class="mono">${esc(v.matchedRule)}</span>` : ""}</div>
              </div>
            `,
            )
            .join("")}
        </div>
      `
      : "";

  const hookHtml = `
    <div class="sub-card${hooks.length > 0 ? " is-warn" : ""}">
      <div class="sub-card-title">
        <span>PreToolUse Guard Blocks (${hooks.length})</span>
        ${icon("shield", "ic-sm")}
      </div>
      ${
        hooks.length === 0
          ? `<div style="font-size:11.5px;color:var(--tx-3)">No blocked tool calls.</div>`
          : `<div class="tbl-wrap" style="background:var(--bg-1);border-radius:4px;border:1px solid var(--bd-2)">
              <table class="tbl">
                <thead><tr><th>Time</th><th>Tool</th><th>Paths / Reason</th></tr></thead>
                <tbody>
                  ${hooks
                    .map(
                      (hb) => `
                      <tr>
                        <td class="mono" style="white-space:nowrap;font-size:10.5px">${esc(hb.ts ? fmtClock(toMs(hb.ts)) : "—")}</td>
                        <td class="mono" style="white-space:nowrap;font-weight:600">${esc(hb.toolName || "—")}</td>
                        <td>
                          ${arr(hb.paths).length ? `<div class="mono" style="font-size:10.5px">${esc(arr(hb.paths).join(", "))}</div>` : ""}
                          ${hb.reason ? `<div style="font-size:11px;color:var(--tx-2)">${esc(hb.reason)}</div>` : ""}
                        </td>
                      </tr>
                    `,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
      }
    </div>
  `;

  return `${violHtml}${diffHtml}${hookHtml}`;
}

function renderInspOutput(job) {
  const parts = [];

  if (job.error || job.errorInfo) {
    const ei = job.errorInfo || {};
    parts.push(`
      <div class="sub-card is-err">
        <div class="sub-card-title" style="color:var(--err-tx)">
          <span>Error${ei.errorKind ? ` · ${esc(ei.errorKind)}` : ""}</span>
          ${isNum(ei.cap) ? `<span class="badge badge-err">cap ${ei.cap}</span>` : ""}
        </div>
        ${ei.reason ? `<div style="font-size:11.5px;font-weight:600;color:var(--tx-1)">${esc(ei.reason)}</div>` : ""}
        ${job.error ? `<pre class="code-pre" style="border-color:var(--err-bd)">${esc(job.error)}</pre>` : ""}
        ${ei.hint ? `<div style="font-size:11px;color:var(--tx-2)">Hint: ${esc(ei.hint)}</div>` : ""}
      </div>
    `);
  }

  if (job.outputFile) {
    parts.push(`
      <div class="output-file-bar">
        <div style="display:flex;align-items:center;gap:6px;min-width:0">
          ${icon("file", "ic-sm")}
          <div style="min-width:0">
            <div class="mono trunc" style="font-size:11.5px;font-weight:600" title="${esc(job.outputFile)}">${esc(basename(job.outputFile) || job.outputFile)}</div>
            <div class="mono trunc" style="font-size:10px;color:var(--tx-3)">${esc(prettyPath(job.outputFile))}</div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:4px;flex-shrink:0">
          <button class="btn btn-sm btn-icon" data-act="copy" data-copy="${esc(job.outputFile)}" title="Copy output path">${icon("copy", "ic-sm")}</button>
          <button class="btn btn-sm btn-primary" data-act="open-file" data-path="${esc(job.outputFile)}" title="Open output file in Antigravity side pane">
            ${icon("external", "ic-sm")} Open File
          </button>
        </div>
      </div>
    `);
  }

  if (job.responsePreview) {
    parts.push(`
      <div class="sub-card">
        <div class="sub-card-title">
          <span>Response Preview</span>
          <button class="btn btn-sm" data-act="copy" data-copy="${esc(job.responsePreview)}">${icon("copy", "ic-sm")} Copy</button>
        </div>
        <pre class="code-pre">${esc(job.responsePreview)}</pre>
      </div>
    `);
  }

  if (parts.length === 0) {
    return `
      <div class="empty">
        ${icon("file", "ic-lg")}
        <div class="empty-title">No output yet</div>
        <div class="empty-sub">${isRunningStatus(job.status) ? "Waiting for response output from running worker." : "No response preview or output file captured."}</div>
      </div>
    `;
  }
  return parts.join("");
}

/* ==================== MODEL TELEMETRY TABLE ==================== */
export function renderModelTelemetry(snap) {
  const rows = arr(snap?.todayByModel);
  if (rows.length === 0) {
    return `
      <div class="panel-hd">
        <div class="panel-title">${icon("gauge", "ic-sm")} Model Telemetry <span class="panel-sub">Today</span></div>
      </div>
      <div class="empty">
        <div class="empty-title">No model calls recorded today</div>
        <div class="empty-sub">Per-model latency, cache hit rate, and cost metrics will appear here.</div>
      </div>
    `;
  }

  const sorted = [...rows].sort((a, b) => num(b.calls, 0) - num(a.calls, 0));
  const body = sorted
    .map((m) => {
      const { backend, model } = splitKey(m.key);
      const sr = clamp(num(m.successRatePct, 0), 0, 100);
      const srBar = sr >= 90 ? "bar-ok" : sr >= 70 ? "bar-warn" : "bar-err";
      const ch = isNum(m.cacheHitRatePct) ? clamp(m.cacheHitRatePct, 0, 100) : null;

      const flags = [];
      if (num(m.reworkCalls, 0) > 0) flags.push(`<span class="badge badge-warn">rw:${m.reworkCalls}</span>`);
      if (num(m.verdictRejections, 0) > 0) flags.push(`<span class="badge badge-err">rej:${m.verdictRejections}</span>`);
      if (num(m.rateLimitErrors, 0) > 0) flags.push(`<span class="badge badge-warn">429:${m.rateLimitErrors}</span>`);
      if (num(m.quotaErrors, 0) > 0) flags.push(`<span class="badge badge-err">quota:${m.quotaErrors}</span>`);

      return `
        <tr>
          <td>
            <div style="display:flex;align-items:center;gap:5px;min-width:0">
              ${backend ? `<span class="badge ${poolBadgeClass(backend)}">${esc(backend)}</span>` : ""}
              <span class="mono trunc model-name-cell" title="${esc(m.key)}">${esc(model || m.key)}</span>
            </div>
            ${flags.length ? `<div style="display:flex;gap:3px;margin-top:3px;flex-wrap:wrap">${flags.join("")}</div>` : ""}
          </td>
          <td class="mono r" style="white-space:nowrap">
            <b>${fmtInt(m.calls)}</b>
            <span class="hide-sm" style="color:var(--tx-3);font-size:10.5px"> (${num(m.succeeded, 0)}/${num(m.failed, 0)})</span>
          </td>
          <td>
            <div class="micro-bar-cell">
              <div class="micro-bar ${srBar}"><i style="width:${sr.toFixed(1)}%"></i></div>
              <span class="mono" style="width:32px;text-align:right;font-size:11px">${fmtPct(sr, 0)}</span>
            </div>
          </td>
          <td>
            ${
              ch !== null
                ? `<div class="micro-bar-cell">
                    <div class="micro-bar bar-info"><i style="width:${ch.toFixed(1)}%"></i></div>
                    <span class="mono" style="width:32px;text-align:right;font-size:11px">${fmtPct(ch, 0)}</span>
                  </div>`
                : `<span style="color:var(--tx-3)">—</span>`
            }
          </td>
          <td class="mono r hide-sm" style="white-space:nowrap;font-size:11px;color:var(--tx-2)">
            ${esc(fmtTokens(m.inputTokens))} / ${esc(fmtTokens(m.outputTokens))}
          </td>
          <td class="mono r hide-sm" style="white-space:nowrap">${esc(fmtDuration(m.avgDurationMs))}</td>
          <td class="mono r" style="white-space:nowrap;font-weight:600">${esc(fmtUsd(m.costUsd))}</td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="panel-hd">
      <div class="panel-title">${icon("gauge", "ic-sm")} Model Telemetry <span class="panel-sub">${sorted.length} active today</span></div>
    </div>
    <div class="tbl-wrap">
      <table class="tbl">
        <thead>
          <tr>
            <th>Model</th>
            <th class="r">Calls<span class="hide-sm"> (Ok/Err)</span></th>
            <th>Success</th>
            <th>Cache<span class="hide-sm"> Hit</span></th>
            <th class="r hide-sm">In / Out</th>
            <th class="r hide-sm">Avg Lat</th>
            <th class="r">Cost</th>
          </tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
    </div>
  `;
}

/* ==================== ADAPTIVE ROUTING MATRIX ==================== */
export function renderRoutingMatrix(snap) {
  const stats = arr(snap?.routingStats);
  if (stats.length === 0) {
    return `
      <div class="panel-hd">
        <div class="panel-title">${icon("grid", "ic-sm")} Adaptive Routing Matrix</div>
      </div>
      <div class="empty">
        <div class="empty-title">No routing samples yet</div>
        <div class="empty-sub">Clean run rates and latency per taskType × pool accumulate as jobs finish.</div>
      </div>
    `;
  }

  const poolsSet = new Set();
  const tasksMap = new Map();
  for (const r of stats) {
    const pool = r.pool || "unknown";
    const tt = r.taskType || "general";
    poolsSet.add(pool);
    if (!tasksMap.has(tt)) tasksMap.set(tt, new Map());
    tasksMap.get(tt).set(pool, r);
  }
  const pools = [...poolsSet].sort((a, b) => {
    const ia = POOL_ORDER.indexOf(a);
    const ib = POOL_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const taskTypes = [...tasksMap.keys()].sort();

  const headerCells = pools
    .map((p) => `<th><span class="badge ${poolBadgeClass(p)}">${esc(p)}</span></th>`)
    .join("");

  const bodyRows = taskTypes
    .map((tt) => {
      const rowMap = tasksMap.get(tt);
      const cells = pools
        .map((p) => {
          const r = rowMap.get(p);
          if (!r) return `<td style="color:var(--tx-3);text-align:center">—</td>`;
          const rate = clamp(num(r.cleanRatePct, 0), 0, 100);
          const rateCls = rate >= 85 ? "is-hi" : rate >= 65 ? "is-mid" : "is-lo";
          const barCls = rate >= 85 ? "bar-ok" : rate >= 65 ? "bar-warn" : "bar-err";
          const warns = [];
          if (num(r.scopeViolations, 0) > 0) warns.push(`scope:${r.scopeViolations}`);
          if (num(r.confirmedReworks, 0) > 0) warns.push(`rw:${r.confirmedReworks}`);
          return `
            <td>
              <div class="route-cell">
                <div class="route-top">
                  <span class="route-rate ${rateCls}">${fmtPct(rate, 0)}</span>
                  <span class="route-lat">${esc(fmtDuration(r.avgDurationMs))}</span>
                </div>
                <div class="prog-bar ${barCls}" style="height:4px"><i style="width:${rate.toFixed(1)}%"></i></div>
                <div class="route-sub mono">
                  <span>${num(r.cleanRuns, 0)}/${num(r.samples, 0)}</span>
                  ${warns.length ? `<span style="color:var(--warn-tx)">${esc(warns.join(" "))}</span>` : ""}
                </div>
              </div>
            </td>
          `;
        })
        .join("");
      return `<tr><td class="mono" style="font-weight:600;white-space:nowrap">${esc(tt)}</td>${cells}</tr>`;
    })
    .join("");

  return `
    <div class="panel-hd">
      <div class="panel-title">${icon("grid", "ic-sm")} Adaptive Routing Matrix <span class="panel-sub">taskType × pool clean-rate & latency</span></div>
    </div>
    <div class="tbl-wrap">
      <table class="tbl">
        <thead><tr><th>Task Type</th>${headerCells}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
  `;
}

/* ==================== WORKTREES & PROFILE ==================== */
export function renderWorktrees(snap) {
  const wts = arr(snap?.worktrees);
  if (wts.length === 0) {
    return `
      <div class="panel-hd">
        <div class="panel-title">${icon("branch", "ic-sm")} Worktrees & Checkpoints</div>
      </div>
      <div class="empty">
        <div class="empty-title">No isolated worktrees</div>
        <div class="empty-sub">Active Git worktrees and rollback checkpoints appear here.</div>
      </div>
    `;
  }

  const rows = wts
    .map((w) => {
      const dirty = num(w.dirtyFiles, 0);
      const ckpts = num(w.checkpointsCount, 0);
      const conflict = w.conflictStatus && w.conflictStatus !== "clean" && w.conflictStatus !== "none";
      return `
        <div class="wt-row">
          <div class="wt-top">
            <div style="display:flex;align-items:center;gap:6px;min-width:0">
              <span class="mono trunc" style="font-weight:600" title="${esc(w.path)}">${esc(basename(w.path) || w.path)}</span>
              ${w.branch ? `<span class="badge">${esc(w.branch)}</span>` : ""}
            </div>
            ${
              conflict
                ? `<span class="badge badge-err">${esc(w.conflictStatus)}</span>`
                : dirty > 0
                  ? `<span class="badge badge-warn">${dirty} dirty</span>`
                  : `<span class="badge badge-ok">clean</span>`
            }
          </div>
          <div class="wt-meta">
            <span class="mono trunc" style="max-width:210px" title="${esc(w.path)}">${esc(prettyPath(w.path))}</span>
            <span>·</span>
            <span class="mono">${ckpts} ckpt${ckpts === 1 ? "" : "s"}</span>
            ${w.latestCheckpointId ? `<span class="mono" style="color:var(--tx-2)">#${esc(shortId(w.latestCheckpointId, 8))}</span>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="panel-hd">
      <div class="panel-title">${icon("branch", "ic-sm")} Worktrees & Checkpoints <span class="panel-sub">${wts.length}</span></div>
    </div>
    <div class="wt-list">${rows}</div>
  `;
}

export function renderProfile(snap) {
  const p = snap?.profile;
  if (!p) {
    return `
      <div class="panel-hd">
        <div class="panel-title">${icon("sparkle", "ic-sm")} Active Profile</div>
      </div>
      <div class="empty">
        <div class="empty-title">No profile loaded</div>
      </div>
    `;
  }

  const activePools = arr(p.activeCodingPools);
  const availBackends = arr(p.availableBackends);

  return `
    <div class="panel-hd">
      <div class="panel-title">${icon("sparkle", "ic-sm")} Active Profile</div>
      ${p.primaryCodingPool ? `<span class="badge ${poolBadgeClass(p.primaryCodingPool)}">Primary: ${esc(p.primaryCodingPool)}</span>` : ""}
    </div>
    <div class="profile-body">
      <div class="kv-grid">
        <div class="kv">
          <span class="kv-k">Active Coding Pools</span>
          <div class="pill-list">
            ${activePools.length ? activePools.map((x) => `<span class="badge ${poolBadgeClass(x)}">${esc(x)}</span>`).join("") : `<span style="color:var(--tx-3)">—</span>`}
          </div>
        </div>
        <div class="kv">
          <span class="kv-k">Available Backends</span>
          <div class="pill-list">
            ${availBackends.length ? availBackends.map((x) => `<span class="badge">${esc(x)}</span>`).join("") : `<span style="color:var(--tx-3)">—</span>`}
          </div>
        </div>
        <div class="kv">
          <span class="kv-k">Codex Daily</span>
          <span class="kv-v mono">${esc(p.codexDailyModel || "—")}${p.codexDailyEffort ? ` <span class="badge">${esc(p.codexDailyEffort)}</span>` : ""}</span>
        </div>
        <div class="kv">
          <span class="kv-k">Codex Heavy</span>
          <span class="kv-v mono">${esc(p.codexHeavyModel || "—")}${p.codexHeavyEffort ? ` <span class="badge">${esc(p.codexHeavyEffort)}</span>` : ""}</span>
        </div>
        <div class="kv">
          <span class="kv-k">Image Model</span>
          <span class="kv-v mono">${esc(p.codexImageModel || "—")}</span>
        </div>
        <div class="kv">
          <span class="kv-k">UI Model</span>
          <span class="kv-v mono">${esc(p.uiModel || "—")}</span>
        </div>
        ${
          p.profilePath
            ? `<div class="kv span-2">
                <span class="kv-k">Profile Path</span>
                <span class="kv-v mono trunc" title="${esc(p.profilePath)}">${esc(prettyPath(p.profilePath))}</span>
              </div>`
            : ""
        }
      </div>
    </div>
  `;
}

/* ==================== MARKDOWN SNAPSHOT FOR CHAT ==================== */
export function buildMarkdownSummary(snap, now = Date.now(), receivedAt = now) {
  if (!snap) return "Trihelm Live Monitor: no snapshot loaded yet.";
  const s = snap.summary || {};
  const lines = [
    `### Trihelm Monitor Snapshot (\`v${snap.version || "1.11.0"}\`)`,
    `- **Jobs**: ${num(s.runningJobs, 0)} running · ${num(s.completedJobs, 0)} completed · ${num(s.failedJobs, 0)} failed · ${num(s.cancelledJobs, 0)} cancelled`,
    `- **Today**: ${fmtInt(num(s.totalCallsToday, 0))} calls · ${fmtUsd(s.totalCostUsdToday)} · ${fmtTokens(s.totalInputTokensToday)} in / ${fmtTokens(s.totalOutputTokensToday)} out · Cache Hit ${fmtPct(s.cacheHitRatePct, 0)}`,
  ];

  const pools = arr(snap.pools)
    .filter((p) => p.enabled)
    .map((p) => `${p.id} ${num(p.busyWorkers, 0)}/${num(p.maxConcurrency, 0)}${p.queuedWaiters ? ` (+${p.queuedWaiters}q)` : ""}`);
  if (pools.length) lines.push(`- **Pools**: ${pools.join(" | ")}`);

  const cds = arr(snap.cooldowns).filter((c) => liveCooldownMs(c, now, receivedAt) > 0);
  if (cds.length) {
    lines.push(
      `- **Active Cooldowns (${cds.length})**: ${cds
        .map((c) => `\`${c.key}\` (${c.errorKind}, ${fmtDuration(liveCooldownMs(c, now, receivedAt))} left)`)
        .join(", ")}`,
    );
  }

  const running = arr(snap.jobs).filter((j) => isRunningStatus(j.status));
  if (running.length) {
    lines.push("", "**Running Jobs:**");
    for (const j of running.slice(0, 8)) {
      const el = fmtDuration(liveElapsed(j, now, receivedAt));
      const stage = j.progress?.stage ? ` · ${j.progress.stage}` : "";
      lines.push(`- \`${shortId(j.jobId, 10)}\` **${j.tool}**${j.taskId ? ` (${j.taskId})` : ""} — \`${j.model || "default"}\` · ${el}${stage}`);
    }
  }
  return lines.join("\n");
}
