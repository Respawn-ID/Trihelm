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
import { t } from "./i18n.js";

const POOL_ORDER = ["cc", "codex", "dsh", "zcode"];

function poolBadgeClass(pool) {
  const raw = String(pool || "").toLowerCase();
  if (raw === "cc" || raw === "codex" || raw === "dsh" || raw === "zcode") return `badge-pool-${raw}`;
  if (raw === "acp" || raw.startsWith("acp:")) return "badge-pool-acp";
  if (raw === "kimi" || raw.includes("kimi")) return "badge-pool-kimi";
  if (raw === "claude" || raw === "claude-code") return "badge-pool-claude";
  return raw ? "badge-pool-custom" : "";
}

function statusMeta(status, lang = "en") {
  switch (status) {
    case "running":
      return { cls: "badge-info", dot: "s-running", label: t(lang, "status.running") };
    case "cancelling":
      return { cls: "badge-warn", dot: "s-cancelling", label: t(lang, "status.cancelling") };
    case "completed":
      return { cls: "badge-ok", dot: "s-completed", label: t(lang, "status.completed") };
    case "failed":
      return { cls: "badge-err", dot: "s-failed", label: t(lang, "status.failed") };
    case "cancelled":
      return { cls: "", dot: "s-cancelled", label: t(lang, "status.cancelled") };
    default:
      return { cls: "", dot: "s-cancelled", label: status ? String(status) : t(lang, "status.unknown") };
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
  const lang = state.lang || "en";
  const ver = state.snapshot?.version ? `v${state.snapshot.version}` : "v1.12.0";
  const pillCls = state.pollError ? "is-err" : state.paused ? "is-paused" : "is-live";
  const pillLabel = state.pollError
    ? t(lang, "topbar.error")
    : state.paused
      ? t(lang, "topbar.paused")
      : t(lang, "topbar.live");
  const ago = state.receivedAt ? fmtAgo(state.receivedAt, Date.now(), lang) : t(lang, "topbar.connecting");

  return `
    <div class="brand">
      <div class="brand-mark">${emblem({ size: 20 })}</div>
      <div class="brand-title">
        <span class="brand-name">Trihelm</span>
        <span class="ver-pill">${esc(ver)}</span>
      </div>
      <span class="live-pill ${pillCls}" title="${
        state.pollError ? esc(t(lang, "topbar.errorTitle", { msg: state.pollError })) : esc(t(lang, "topbar.liveTitle"))
      }">
        <span class="dot${!state.paused && !state.pollError ? " dot-pulse" : ""}"></span>
        <span>${pillLabel}</span>
      </span>
      <span class="updated-ago" data-tick-updated>${esc(ago)}</span>
    </div>
    <div class="actions">
      <button class="btn btn-lang" data-act="toggle-lang" title="${esc(t(lang, "topbar.langTitle"))}" aria-label="${esc(t(lang, "topbar.langTitle"))}">
        <span class="lang-opt${lang === "zh" ? " is-active" : ""}">中</span><span class="lang-sep">/</span><span class="lang-opt${lang === "en" ? " is-active" : ""}">EN</span>
      </button>
      <button class="btn" data-act="toggle-pause" title="${state.paused ? esc(t(lang, "topbar.resumeTitle")) : esc(t(lang, "topbar.pauseTitle"))}">
        ${icon(state.paused ? "play" : "pause", "ic-sm")}
        <span class="btn-label-hide-sm">${state.paused ? t(lang, "topbar.resume") : t(lang, "topbar.pause")}</span>
      </button>
      <button class="btn btn-icon" data-act="refresh" title="${esc(t(lang, "topbar.refreshTitle"))}" ${state.polling ? "disabled" : ""}>
        ${icon("refresh", state.polling ? "ic-sm spin" : "ic-sm")}
      </button>
      ${
        state.canMessage
          ? `<button class="btn btn-primary" data-act="send-chat" aria-haspopup="dialog" title="${esc(t(lang, "topbar.sendTitle"))}">
              ${icon("send", "ic-sm")}
              <span class="btn-label-hide-sm">${t(lang, "topbar.send")}</span>
            </button>`
          : ""
      }
    </div>
  `;
}

/* ==================== SEND REVIEW MODAL ==================== */
/**
 * Static modal shell mounted once by main.js (sibling to #toast).
 * Labels and textarea value are managed in place so auto-refresh never
 * recreates or resets the user's editable draft.
 */
export function renderSendModalShell() {
  return `
    <div class="modal-backdrop" id="send-modal-backdrop" hidden>
      <div class="modal-card" id="send-modal-card" role="dialog" aria-modal="true" aria-labelledby="send-modal-title">
        <div class="modal-hd">
          <div class="modal-title" id="send-modal-title">${icon("send", "ic-sm")} <span id="send-modal-title-text"></span></div>
          <button class="btn btn-sm btn-icon" data-act="close-send-modal" id="send-modal-close" title="" aria-label="">${icon("x", "ic-sm")}</button>
        </div>
        <div class="modal-body">
          <p class="modal-hint" id="send-modal-hint"></p>
          <textarea id="send-draft-input" class="modal-textarea" spellcheck="false" autocomplete="off"></textarea>
        </div>
        <div class="modal-ft">
          <button class="btn" data-act="close-send-modal" id="send-modal-cancel"></button>
          <div class="modal-ft-right">
            <button class="btn" data-act="copy-send-draft" id="send-modal-copy">${icon("copy", "ic-sm")} <span id="send-modal-copy-label"></span></button>
            <button class="btn btn-primary" data-act="confirm-send-chat" id="send-modal-confirm">${icon("send", "ic-sm")} <span id="send-modal-confirm-label"></span></button>
          </div>
        </div>
      </div>
    </div>
  `;
}

/* ==================== BANNERS (ERROR + COOLDOWNS) ==================== */
export function renderBanners(state, now = Date.now()) {
  const lang = state.lang || "en";
  const parts = [];
  if (state.pollError) {
    parts.push(`
      <div class="banner banner-err" role="alert">
        ${icon("alert", "ic-sm")}
        <span class="trunc" style="flex:1">${esc(t(lang, "banner.refreshFailed", { msg: state.pollError }))}</span>
        <button class="btn btn-sm btn-danger" data-act="refresh">${t(lang, "banner.retry")}</button>
        <button class="btn btn-sm btn-icon" data-act="dismiss-error" title="${esc(t(lang, "banner.dismiss"))}">${icon("x", "ic-sm")}</button>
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
            <span class="cd-tag">${esc(cd.errorKind || "cooldown")}${blocking ? esc(t(lang, "banner.block")) : ""}</span>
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
        <span style="font-weight:650;white-space:nowrap">${esc(t(lang, "banner.cooldowns", { n: cds.length }))}</span>
        <div class="cd-list">${chips}</div>
      </div>
    `);
  }
  return parts.join("");
}

/* ==================== KPI TICKER STRIP ==================== */
export function renderKpis(snap, lang = "en") {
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

  const externalCalls = num(s.externalCallsToday, 0);
  const callSubParts = [];
  if (externalCalls > 0) {
    const mcpCalls = num(s.orchestratedCallsToday, Math.max(0, calls - externalCalls));
    callSubParts.push(t(lang, "kpi.originSplit", { mcp: fmtInt(mcpCalls), ext: fmtInt(externalCalls) }));
  }
  if (rework > 0) callSubParts.push(t(lang, "kpi.rework", { n: rework }));
  if (rejects > 0) callSubParts.push(t(lang, "kpi.reject", { n: rejects }));
  const callSub = callSubParts.length ? callSubParts.join(" · ") : t(lang, "kpi.cleanToday");

  const doneSub = cancelled
    ? t(lang, "kpi.doneFailCxl", { done: fmtInt(completed), fail: fmtInt(failed), cxl: fmtInt(cancelled) })
    : t(lang, "kpi.doneFail", { done: fmtInt(completed), fail: fmtInt(failed) });

  return `
    <div class="kpi">
      <div class="kpi-head"><span>${t(lang, "kpi.running")}</span>${icon("activity", "ic-sm")}</div>
      <div class="kpi-val${running > 0 ? " is-info" : ""}">
        ${running > 0 ? `<span class="dot dot-pulse" style="margin-right:1px"></span>` : ""}
        <span>${fmtInt(running)}</span>
      </div>
      <div class="kpi-sub trunc">
        <span>${esc(doneSub)}</span>
      </div>
    </div>
    <div class="kpi">
      <div class="kpi-head"><span>${t(lang, "kpi.callsToday")}</span>${icon("zap", "ic-sm")}</div>
      <div class="kpi-val">${fmtInt(calls)}</div>
      <div class="kpi-sub trunc">${esc(callSub)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-head"><span>${t(lang, "kpi.costToday")}</span>${icon("coin", "ic-sm")}</div>
      <div class="kpi-val">${esc(fmtUsd(cost))}</div>
      <div class="kpi-sub mono trunc">${esc(t(lang, "kpi.inOut", { inTok: fmtTokens(inTok), outTok: fmtTokens(outTok) }))}</div>
    </div>
    <div class="kpi">
      <div class="kpi-head"><span>${t(lang, "kpi.cacheHit")}</span>${icon("cache", "ic-sm")}</div>
      <div class="kpi-val${cachePct !== null && cachePct >= 50 ? " is-ok" : ""}">${esc(fmtPct(cachePct, 0))}</div>
      <div class="kpi-sub">
        ${cachePct !== null ? `<span class="kpi-bar"><i style="width:${cachePct.toFixed(1)}%"></i></span>` : ""}
        <span class="mono trunc">${esc(t(lang, "kpi.cached", { tok: fmtTokens(cachedTok) }))}</span>
      </div>
    </div>
    <div class="kpi">
      <div class="kpi-head"><span>${t(lang, "kpi.cooldowns")}</span>${icon("shield", "ic-sm")}</div>
      <div class="kpi-val${cooldowns > 0 ? " is-warn" : " is-ok"}">${cooldowns > 0 ? fmtInt(cooldowns) : esc(t(lang, "kpi.clear"))}</div>
      <div class="kpi-sub trunc">${esc(cooldowns > 0 ? t(lang, "kpi.throttledRoutes") : t(lang, "kpi.allNominal"))}</div>
    </div>
  `;
}

/* ==================== POOLS CONCURRENCY STRIP ==================== */
export function renderPools(snap, lang = "en") {
  const pools = arr(snap?.pools);
  if (pools.length === 0) {
    return `<div class="panel"><div class="empty"><div class="empty-title">${esc(t(lang, "pools.empty"))}</div></div></div>`;
  }
  const sorted = [...pools].sort((a, b) => {
    const ia = POOL_ORDER.indexOf(a.id);
    const ib = POOL_ORDER.indexOf(b.id);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    const la = String(a.label || a.id || "");
    const lb = String(b.label || b.id || "");
    return la.localeCompare(lb) || String(a.id || "").localeCompare(String(b.id || ""));
  });

  return sorted
    .map((p) => {
      const enabled = Boolean(p.enabled);
      const avail = Boolean(p.available);
      const isAcp = p.kind === "acp" || String(p.id || "").startsWith("acp:");
      const max = Math.max(0, num(p.maxConcurrency, 0));
      const busy = Math.max(0, num(p.busyWorkers, 0));
      const queued = Math.max(0, num(p.queuedWaiters, 0));
      const sessions = Math.max(0, num(p.boundSessions, 0));
      const calls = Math.max(0, num(p.todayCalls, 0));

      let stCls = "";
      let stLabel = t(lang, "pools.disabled");
      if (!enabled) {
        stCls = "";
        stLabel = t(lang, "pools.disabled");
      } else if (!avail) {
        stCls = "is-err";
        stLabel = t(lang, "pools.unavailable");
      } else if (busy > 0) {
        stCls = "is-busy";
        stLabel = queued > 0 ? t(lang, "pools.busyQ", { q: queued }) : t(lang, "pools.active");
      } else {
        stCls = "is-ok";
        stLabel = t(lang, "pools.ready");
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
        <div class="pool-card${!enabled || !avail ? " is-off" : ""}${isAcp ? " is-acp" : ""}" data-pool="${esc(p.id)}">
          <div class="pool-top">
            <div class="pool-name">
              <span class="pool-id trunc" title="${esc(p.label && p.label !== p.id ? `${p.label} (${p.id})` : p.id)}">${esc(p.label || p.id)}</span>
              ${isAcp ? `<span class="badge badge-acp-kind">ACP</span>` : ""}
              ${p.family ? `<span class="badge ${poolBadgeClass(p.family)}">${esc(p.family)}</span>` : ""}
            </div>
            <span class="pool-status ${stCls}">${esc(stLabel)}</span>
          </div>
          <div class="slot-row">
            ${segHtml}
            <span class="slot-ratio">${busy}/${max}</span>
          </div>
          <div class="pool-meta">
            <div class="pool-meta-vals">
              <span>${esc(t(lang, "pools.q"))} <b>${queued}</b></span>
              <span>${esc(t(lang, "pools.sess"))} <b>${sessions}</b></span>
              <span>${esc(t(lang, "pools.today"))} <b>${fmtInt(calls)}</b></span>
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
  const lang = state.lang || "en";
  const counts = jobCounts(state.snapshot?.jobs);
  const modelsCount = arr(state.snapshot?.todayByModel).length;
  const poolsCount = arr(state.snapshot?.pools).length;
  const tabs = [
    { id: "jobs", label: t(lang, "nav.jobs"), count: counts.running > 0 ? counts.running : counts.all, live: counts.running > 0 },
    { id: "telemetry", label: t(lang, "nav.telemetry"), count: modelsCount, live: false },
    { id: "infra", label: t(lang, "nav.infra"), count: poolsCount, live: false },
  ];
  return tabs
    .map(
      (tab) => `
      <button class="nav-tab${state.narrowTab === tab.id ? " is-active" : ""}" data-act="nav-tab" data-tab="${tab.id}">
        <span>${esc(tab.label)}</span>
        <span class="tab-count${tab.live ? " is-live" : ""}">${fmtInt(tab.count)}</span>
      </button>
    `,
    )
    .join("");
}

/* ==================== JOB STREAM ==================== */
export function renderJobFilters(state) {
  const lang = state.lang || "en";
  const c = jobCounts(state.snapshot?.jobs);
  const pills = [
    { id: "all", label: t(lang, "filter.all"), n: c.all },
    { id: "running", label: t(lang, "filter.running"), n: c.running },
    { id: "completed", label: t(lang, "filter.done"), n: c.completed },
    { id: "failed", label: t(lang, "filter.failed"), n: c.failed },
  ];
  return pills
    .map(
      (p) => `
      <button class="pill-btn${state.jobFilter === p.id ? " is-active" : ""}" data-act="job-filter" data-filter="${p.id}">
        <span>${esc(p.label)}</span>
        <span class="pill-cnt">${p.n}</span>
      </button>
    `,
    )
    .join("");
}

export function renderJobList(state, now = Date.now()) {
  const lang = state.lang || "en";
  const filtered = filterJobs(state.snapshot?.jobs, { filter: state.jobFilter, query: state.jobQuery });
  if (filtered.length === 0) {
    const hasAny = arr(state.snapshot?.jobs).length > 0;
    return `
      <div class="empty">
        ${icon(hasAny ? "search" : "layers", "ic-lg")}
        <div class="empty-title">${esc(t(lang, hasAny ? "jobs.emptyMatch" : "jobs.emptyNone"))}</div>
        <div class="empty-sub">${esc(t(lang, hasAny ? "jobs.emptyMatchSub" : "jobs.emptyNoneSub"))}</div>
      </div>
    `;
  }

  return filtered
    .map((j) => {
      const sm = statusMeta(j.status, lang);
      const selected = state.selectedJobId === j.jobId;
      const elapsed = liveElapsed(j, now, state.receivedAt);
      const isRun = isRunningStatus(j.status);
      const confirming = state.confirmCancelId === j.jobId;
      const cancellingNow = state.cancellingIds.has(j.jobId) || j.status === "cancelling";
      const violCount = arr(j.scopeAudit?.violations).length;
      const hookCount = Math.max(arr(j.hookBlocks).length, num(j.progress?.hookBlocksCount, 0));

      const badges = [];
      if (j.reasoningEffort) badges.push(`<span class="badge">${esc(j.reasoningEffort)}</span>`);
      if (j.verdict === "ACCEPTED") badges.push(`<span class="badge badge-ok">${esc(t(lang, "common.accepted"))}</span>`);
      else if (j.verdict === "REJECTED") badges.push(`<span class="badge badge-err">${esc(t(lang, "common.rejected"))}</span>`);
      else if (j.verdictMode) badges.push(`<span class="badge badge-info">${esc(t(lang, "jobs.badgeVerdict"))}</span>`);
      if (j.rolledBack) badges.push(`<span class="badge badge-warn">${esc(t(lang, "jobs.rolledBack"))}</span>`);
      if (violCount > 0) badges.push(`<span class="badge badge-err">${esc(t(lang, "jobs.badgeScope", { n: violCount }))}</span>`);
      if (hookCount > 0) badges.push(`<span class="badge badge-warn">${esc(t(lang, "jobs.badgeGuard", { n: hookCount }))}</span>`);

      const tokTotal = isNum(j.usage?.inputTokens) || isNum(j.usage?.outputTokens)
        ? t(lang, "jobs.tokens", { v: fmtTokens(num(j.usage?.inputTokens, 0) + num(j.usage?.outputTokens, 0)) })
        : "";
      const costStr = isNum(j.usage?.costUsd) ? fmtUsd(j.usage.costUsd) : "";
      const usageMini = [tokTotal, costStr].filter(Boolean).join(" · ");

      let activity = "";
      if (isRun && j.progress) {
        const bits = [];
        if (j.progress.stage) bits.push(j.progress.stage);
        if (j.progress.latestTool) bits.push(t(lang, "jobs.activityTool", { name: j.progress.latestTool }));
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
             title="${confirming ? esc(t(lang, "jobs.cancelConfirmTitle")) : esc(t(lang, "jobs.cancelTitle"))}">
             ${cancellingNow ? t(lang, "jobs.stopping") : confirming ? t(lang, "jobs.confirm") : t(lang, "jobs.cancel")}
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
  const lang = state.lang || "en";
  const jobs = arr(state.snapshot?.jobs);
  const job = jobs.find((j) => j.jobId === state.selectedJobId) || null;

  if (!job) {
    return `
      <div class="insp-back">
        <button class="btn btn-sm" data-act="close-inspector">${icon("back", "ic-sm")} ${esc(t(lang, "insp.backToJobs"))}</button>
      </div>
      <div class="empty" style="padding:48px 18px">
        ${icon("terminal", "ic-lg")}
        <div class="empty-title">${esc(t(lang, "insp.noJobTitle"))}</div>
        <div class="empty-sub">${esc(t(lang, "insp.noJobSub"))}</div>
      </div>
    `;
  }

  const sm = statusMeta(job.status, lang);
  const elapsed = liveElapsed(job, now, state.receivedAt);
  const isRun = isRunningStatus(job.status);
  const confirming = state.confirmCancelId === job.jobId;
  const cancellingNow = state.cancellingIds.has(job.jobId) || job.status === "cancelling";
  const scopeAlerts = arr(job.scopeAudit?.violations).length + arr(job.hookBlocks).length;
  const hasErr = Boolean(job.error || job.errorInfo);

  const tabs = [
    { id: "overview", label: t(lang, "insp.tabOverview") },
    { id: "metrics", label: t(lang, "insp.tabMetrics") },
    { id: "scope", label: t(lang, "insp.tabScope"), badge: scopeAlerts > 0 ? scopeAlerts : null, warn: true },
    { id: "output", label: t(lang, "insp.tabOutput"), dot: hasErr },
  ];

  const tabHtml = tabs
    .map(
      (tab) => `
      <button class="insp-tab${state.inspectorTab === tab.id ? " is-active" : ""}" data-act="insp-tab" data-tab="${tab.id}">
        <span>${esc(tab.label)}</span>
        ${tab.badge ? `<span class="badge badge-err" style="height:15px;padding:0 4px">${tab.badge}</span>` : ""}
        ${tab.dot ? `<span class="dot" style="color:var(--err-tx)"></span>` : ""}
      </button>
    `,
    )
    .join("");

  let bodyHtml = "";
  if (state.inspectorTab === "overview") bodyHtml = renderInspOverview(job, elapsed, lang);
  else if (state.inspectorTab === "metrics") bodyHtml = renderInspMetrics(job, lang);
  else if (state.inspectorTab === "scope") bodyHtml = renderInspScope(job, lang);
  else bodyHtml = renderInspOutput(job, lang);

  return `
    <div class="insp-back">
      <button class="btn btn-sm" data-act="close-inspector">${icon("back", "ic-sm")} ${esc(t(lang, "insp.backJobs"))}</button>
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
                   title="${confirming ? esc(t(lang, "jobs.cancelConfirmTitle")) : esc(t(lang, "jobs.cancelTitle"))}"
                   ${cancellingNow ? "disabled" : ""}>
                   ${cancellingNow ? t(lang, "jobs.stopping") : confirming ? t(lang, "jobs.confirm") : t(lang, "jobs.cancel")}
                 </button>`
              : ""
          }
        </div>
      </div>
      <div class="insp-id-row">
        <button class="copy-chip" data-act="copy" data-copy="${esc(job.jobId)}" title="${esc(t(lang, "insp.copyJobId"))}">
          <span class="trunc">${esc(job.jobId)}</span>
          ${icon("copy", "ic-sm")}
        </button>
        ${job.workerId ? `<span class="mono">${esc(t(lang, "insp.worker", { id: job.workerId }))}</span>` : ""}
      </div>
    </div>
    <div class="insp-tabs">${tabHtml}</div>
    <div class="insp-body">${bodyHtml}</div>
  `;
}

function renderInspOverview(job, elapsed, lang = "en") {
  const timeoutPct = isNum(job.timeoutMs) && job.timeoutMs > 0 ? clamp((elapsed / job.timeoutMs) * 100, 0, 100) : null;
  const p = job.progress;

  const progressCard = p
    ? `
      <div class="sub-card">
        <div class="sub-card-title">
          <span>${esc(t(lang, "insp.liveActivity"))}</span>
          ${p.stage ? `<span class="badge badge-info">${esc(p.stage)}</span>` : ""}
        </div>
        <div class="kv-grid">
          ${p.latestTool ? `<div class="kv"><span class="kv-k">${esc(t(lang, "insp.latestTool"))}</span><span class="kv-v mono">${esc(p.latestTool)}</span></div>` : ""}
          ${isNum(p.assistantTurns) ? `<div class="kv"><span class="kv-k">${esc(t(lang, "insp.turnsTools"))}</span><span class="kv-v mono">${esc(t(lang, "insp.turnsCalls", { turns: p.assistantTurns, calls: num(p.toolCallCount, 0) }))}</span></div>` : ""}
          ${p.lastActivity ? `<div class="kv span-2"><span class="kv-k">${esc(t(lang, "insp.lastActivity"))}</span><span class="kv-v">${esc(p.lastActivity)}</span></div>` : ""}
        </div>
      </div>
    `
    : "";

  const verdictBadge =
    job.verdict === "ACCEPTED"
      ? `<span class="badge badge-ok">${esc(t(lang, "common.accepted"))}</span>`
      : job.verdict === "REJECTED"
        ? `<span class="badge badge-err">${esc(t(lang, "common.rejected"))}</span>`
        : job.verdictMode
          ? `<span class="badge badge-info">${esc(t(lang, "insp.verdictMode"))}</span>`
          : `<span style="color:var(--tx-3)">${esc(t(lang, "insp.standard"))}</span>`;

  return `
    ${progressCard}
    <div class="kv-grid">
      <div class="kv span-2">
        <span class="kv-k">${esc(t(lang, "insp.modelReasoning"))}</span>
        <span class="kv-v">
          <span class="mono">${esc(job.model || t(lang, "common.default"))}</span>
          ${job.reasoningEffort ? `<span class="badge">${esc(job.reasoningEffort)}</span>` : ""}
        </span>
      </div>
      <div class="kv">
        <span class="kv-k">${esc(t(lang, "insp.verdict"))}</span>
        <span class="kv-v">${verdictBadge}</span>
      </div>
      <div class="kv">
        <span class="kv-k">${esc(t(lang, "insp.checkpoint"))}</span>
        <span class="kv-v">
          ${job.checkpointId ? `<span class="mono">${esc(shortId(job.checkpointId, 10))}</span>` : `<span style="color:var(--tx-3)">—</span>`}
          ${job.rolledBack ? `<span class="badge badge-warn">${icon("rollback", "ic-sm")} ${esc(t(lang, "common.rolledBack"))}</span>` : ""}
        </span>
      </div>
      ${
        job.acceptance
          ? `<div class="kv span-2"><span class="kv-k">${esc(t(lang, "insp.acceptance"))}</span><span class="kv-v">${esc(job.acceptance)}</span></div>`
          : ""
      }
      <div class="kv span-2">
        <span class="kv-k">${esc(t(lang, "insp.cwd"))}</span>
        <span class="kv-v mono">${esc(job.cwd ? prettyPath(job.cwd) : "—")}</span>
      </div>
      ${
        job.sessionId
          ? `<div class="kv span-2">
              <span class="kv-k">${esc(t(lang, "insp.sessionId"))}</span>
              <span class="kv-v">
                <button class="copy-chip" data-act="copy" data-copy="${esc(job.sessionId)}" title="${esc(t(lang, "insp.copySessionId"))}">
                  <span class="trunc">${esc(job.sessionId)}</span>${icon("copy", "ic-sm")}
                </button>
              </span>
            </div>`
          : ""
      }
      ${
        job.threadId
          ? `<div class="kv span-2">
              <span class="kv-k">${esc(t(lang, "insp.threadId"))}</span>
              <span class="kv-v">
                <button class="copy-chip" data-act="copy" data-copy="${esc(job.threadId)}" title="${esc(t(lang, "insp.copyThreadId"))}">
                  <span class="trunc">${esc(job.threadId)}</span>${icon("copy", "ic-sm")}
                </button>
              </span>
            </div>`
          : ""
      }
      <div class="kv">
        <span class="kv-k">${esc(t(lang, "insp.started"))}</span>
        <span class="kv-v mono">${esc(fmtClock(toMs(job.startedAt)))}</span>
      </div>
      <div class="kv">
        <span class="kv-k">${esc(t(lang, job.finishedAt ? "insp.finished" : "insp.updated"))}</span>
        <span class="kv-v mono">${esc(fmtClock(toMs(job.finishedAt || job.updatedAt)))}</span>
      </div>
    </div>
    ${
      timeoutPct !== null
        ? `<div class="sub-card">
            <div class="sub-card-title">
              <span>${esc(t(lang, "insp.timeoutBudget"))}</span>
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

function renderInspMetrics(job, lang = "en") {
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
        <span>${esc(t(lang, "metrics.tokenComposition"))}</span>
        <span class="mono">${esc(t(lang, "metrics.total", { total: fmtTokens(totalTok) }))}</span>
      </div>
      <div class="tok-bar" title="${esc(t(lang, "metrics.tokenBreakdown"))}">
        ${uncached > 0 ? `<span class="tok-seg-uncached" style="width:${pct(uncached)}%"></span>` : ""}
        ${cached > 0 ? `<span class="tok-seg-cached" style="width:${pct(cached)}%"></span>` : ""}
        ${output > 0 ? `<span class="tok-seg-out" style="width:${pct(output)}%"></span>` : ""}
        ${thinking > 0 ? `<span class="tok-seg-think" style="width:${pct(thinking)}%"></span>` : ""}
      </div>
      <div class="tok-legend mono">
        <span class="legend-item"><i class="legend-sw tok-seg-uncached"></i>${esc(t(lang, "metrics.uncached"))} ${esc(fmtTokens(uncached))}</span>
        <span class="legend-item"><i class="legend-sw tok-seg-cached"></i>${esc(t(lang, "metrics.cached"))} ${esc(fmtTokens(cached))}</span>
        <span class="legend-item"><i class="legend-sw tok-seg-out"></i>${esc(t(lang, "metrics.output"))} ${esc(fmtTokens(output))}</span>
        ${thinking > 0 ? `<span class="legend-item"><i class="legend-sw tok-seg-think"></i>${esc(t(lang, "metrics.think"))} ${esc(fmtTokens(thinking))}</span>` : ""}
      </div>
    </div>

    ${
      cachePct !== null
        ? `<div class="sub-card">
            <div class="sub-card-title">
              <span>${esc(t(lang, "metrics.cacheHitRate"))}</span>
              <span class="mono" style="color:var(--ok-tx)">${esc(fmtPct(cachePct, 1))}</span>
            </div>
            <div class="prog-bar bar-ok">
              <i style="width:${cachePct.toFixed(1)}%"></i>
            </div>
          </div>`
        : ""
    }

    <div class="stat-tiles">
      ${(() => {
        const src = costSourceMeta(u.costSource, u.pricingMatch, lang);
        return `<div class="stat-tile"${src ? ` title="${esc(src.tip)}"` : ""}>
          <div class="stat-tile-k">${esc(t(lang, "metrics.cost"))}</div>
          <div class="stat-tile-v">${esc(fmtUsd(u.costUsd))}</div>
          ${src ? `<div class="stat-tile-sub cost-src cost-src-${src.kind}" title="${esc(src.tip)}">${esc(src.label)}</div>` : ""}
        </div>`;
      })()}
      <div class="stat-tile"><div class="stat-tile-k">${esc(t(lang, "metrics.inputTok"))}</div><div class="stat-tile-v">${esc(fmtTokens(u.inputTokens))}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">${esc(t(lang, "metrics.outputTok"))}</div><div class="stat-tile-v">${esc(fmtTokens(u.outputTokens))}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">${esc(t(lang, "metrics.turns"))}</div><div class="stat-tile-v">${isNum(p.assistantTurns) ? fmtInt(p.assistantTurns) : "—"}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">${esc(t(lang, "metrics.toolCalls"))}</div><div class="stat-tile-v">${isNum(p.toolCallCount) ? fmtInt(p.toolCallCount) : "—"}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">${esc(t(lang, "metrics.commands"))}</div><div class="stat-tile-v">${isNum(p.commandsRun) ? fmtInt(p.commandsRun) : "—"}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">${esc(t(lang, "metrics.filesChg"))}</div><div class="stat-tile-v">${isNum(p.filesChanged) ? fmtInt(p.filesChanged) : "—"}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">${esc(t(lang, "metrics.thoughtCh"))}</div><div class="stat-tile-v">${esc(fmtChars(p.thoughtChars))}</div></div>
      <div class="stat-tile"><div class="stat-tile-k">${esc(t(lang, "metrics.responseCh"))}</div><div class="stat-tile-v">${esc(fmtChars(p.responseChars))}</div></div>
    </div>
  `;
}

function renderInspScope(job, lang = "en") {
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
          <span>${esc(t(lang, "scope.audit"))}</span>
          <span class="badge ${sa.enforced ? "badge-info" : ""}">${esc(t(lang, sa.enforced ? "scope.enforced" : "scope.advisory"))}</span>
        </div>
        ${
          diff
            ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px">
                <span>${esc(t(lang, "scope.filesModified", { n: diffFiles.length || changed.length }))}</span>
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
            : `<div style="font-size:11.5px;color:var(--tx-3)">${esc(t(lang, "scope.changedRecorded", { n: changed.length }))}</div>`
        }
        ${fileRows ? `<div class="file-list">${fileRows}</div>` : ""}
      </div>
    `;
  } else {
    diffHtml = `
      <div class="sub-card">
        <div class="sub-card-title"><span>${esc(t(lang, "scope.audit"))}</span></div>
        <div style="font-size:11.5px;color:var(--tx-3)">${esc(t(lang, "scope.noAudit"))}</div>
      </div>
    `;
  }

  const violHtml =
    violations.length > 0
      ? `
        <div class="sub-card is-err">
          <div class="sub-card-title" style="color:var(--err-tx)">
            <span>${esc(t(lang, "scope.violations", { n: violations.length }))}</span>
            ${icon("alert", "ic-sm")}
          </div>
          ${violations
            .map(
              (v) => `
              <div style="padding:5px 7px;border-radius:4px;background:var(--bg-1);border:1px solid var(--err-bd);font-size:11px">
                <div class="mono" style="font-weight:600;color:var(--err-tx)">${esc(v.path)}</div>
                <div style="color:var(--tx-2);margin-top:2px">${esc(v.reason)}${
                  v.matchedRule
                    ? ` · ${esc(t(lang, "scope.ruleLabel"))} <span class="mono">${esc(v.matchedRule)}</span>`
                    : ""
                }</div>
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
        <span>${esc(t(lang, "scope.guardBlocks", { n: hooks.length }))}</span>
        ${icon("shield", "ic-sm")}
      </div>
      ${
        hooks.length === 0
          ? `<div style="font-size:11.5px;color:var(--tx-3)">${esc(t(lang, "scope.noBlocks"))}</div>`
          : `<div class="tbl-wrap" style="background:var(--bg-1);border-radius:4px;border:1px solid var(--bd-2)">
              <table class="tbl">
                <thead><tr><th>${esc(t(lang, "scope.time"))}</th><th>${esc(t(lang, "scope.tool"))}</th><th>${esc(t(lang, "scope.pathsReason"))}</th></tr></thead>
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

function renderInspOutput(job, lang = "en") {
  const parts = [];

  if (job.error || job.errorInfo) {
    const ei = job.errorInfo || {};
    parts.push(`
      <div class="sub-card is-err">
        <div class="sub-card-title" style="color:var(--err-tx)">
          <span>${esc(ei.errorKind ? t(lang, "output.errorKind", { kind: ei.errorKind }) : t(lang, "output.error"))}</span>
          ${isNum(ei.cap) ? `<span class="badge badge-err">${esc(t(lang, "output.cap", { cap: ei.cap }))}</span>` : ""}
        </div>
        ${ei.reason ? `<div style="font-size:11.5px;font-weight:600;color:var(--tx-1)">${esc(ei.reason)}</div>` : ""}
        ${job.error ? `<pre class="code-pre" style="border-color:var(--err-bd)">${esc(job.error)}</pre>` : ""}
        ${ei.hint ? `<div style="font-size:11px;color:var(--tx-2)">${esc(t(lang, "output.hint", { hint: ei.hint }))}</div>` : ""}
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
          <button class="btn btn-sm btn-icon" data-act="copy" data-copy="${esc(job.outputFile)}" title="${esc(t(lang, "output.copyOutputPath"))}">${icon("copy", "ic-sm")}</button>
          <button class="btn btn-sm btn-primary" data-act="open-file" data-path="${esc(job.outputFile)}" title="${esc(t(lang, "output.openFileTitle"))}">
            ${icon("external", "ic-sm")} ${esc(t(lang, "output.openFile"))}
          </button>
        </div>
      </div>
    `);
  }

  if (job.responsePreview) {
    parts.push(`
      <div class="sub-card">
        <div class="sub-card-title">
          <span>${esc(t(lang, "output.responsePreview"))}</span>
          <button class="btn btn-sm" data-act="copy" data-copy="${esc(job.responsePreview)}">${icon("copy", "ic-sm")} ${esc(t(lang, "output.copy"))}</button>
        </div>
        <pre class="code-pre">${esc(job.responsePreview)}</pre>
      </div>
    `);
  }

  if (parts.length === 0) {
    return `
      <div class="empty">
        ${icon("file", "ic-lg")}
        <div class="empty-title">${esc(t(lang, "output.emptyTitle"))}</div>
        <div class="empty-sub">${esc(t(lang, isRunningStatus(job.status) ? "output.emptyRunning" : "output.emptyNone"))}</div>
      </div>
    `;
  }
  return parts.join("");
}

/* ==================== MODEL TELEMETRY TABLE ==================== */
function costSourceMeta(source, match, lang) {
  const raw = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (!raw) return null;
  let kind = "modelsdev";
  let key = "pricing.srcModelsDev";
  if (raw === "cli") {
    kind = "cli";
    key = "pricing.srcCli";
  } else if (raw === "gateway") {
    kind = "gateway";
    key = "pricing.srcGateway";
  } else if (raw !== "models.dev") {
    kind = "custom";
    key = "pricing.srcCustom";
  }
  const label = t(lang, key);
  const matched = typeof match === "string" && match.trim() ? match.trim() : "";
  const tip = matched
    ? t(lang, "pricing.costTip", { src: label, match: matched })
    : t(lang, "pricing.costTipSimple", { src: label });
  return { kind, label, tip };
}

export function renderModelTelemetry(snap, lang = "en", state = null) {
  const rows = arr(snap?.todayByModel);
  const syncing = Boolean(state?.syncingPricing || snap?.pricing?.syncing);
  const syncDisabled = syncing || (state ? !state.canCallTools : false);
  const originFilter = state?.modelOriginFilter || "all";

  const originOf = (m) => {
    if (m.origin === "external" || m.origin === "orchestrated") return m.origin;
    return splitKey(m.key).origin === "external" ? "external" : "orchestrated";
  };
  let extCount = 0;
  let mcpCount = 0;
  for (const m of rows) {
    if (originOf(m) === "external") extCount++;
    else mcpCount++;
  }
  const hasBoth = extCount > 0 && mcpCount > 0;
  const showOriginBadges = originFilter === "all" && extCount > 0;

  const segBtn = (id, labelKey, n) => {
    const active = originFilter === id;
    return `<button class="seg-btn${active ? " is-active" : ""}" data-act="set-model-origin" data-origin="${id}" aria-pressed="${active}">
        <span>${esc(t(lang, labelKey))}</span><span class="seg-cnt">${n}</span>
      </button>`;
  };
  const originFilterHtml =
    rows.length > 0
      ? `<div class="seg-control" role="group" title="${esc(t(lang, "telemetry.filterOriginTitle"))}" aria-label="${esc(t(lang, "telemetry.filterOriginTitle"))}">
          ${segBtn("all", "telemetry.filterAll", rows.length)}
          ${segBtn("orchestrated", "telemetry.filterMcp", mcpCount)}
          ${segBtn("external", "telemetry.filterLocal", extCount)}
        </div>`
      : "";
  const syncBtn = `<button class="btn btn-sm btn-sync-pricing" data-act="sync-pricing" title="${esc(t(lang, "pricing.syncTitle"))}" ${syncDisabled ? "disabled" : ""}>
      ${icon("refresh", syncing ? "ic-sm spin" : "ic-sm")}
      <span>${esc(t(lang, syncing ? "pricing.syncing" : "pricing.sync"))}</span>
    </button>`;
  const hdActions = `<div class="telemetry-hd-actions">${originFilterHtml}${syncBtn}</div>`;

  if (rows.length === 0) {
    return `
      <div class="panel-hd">
        <div class="panel-title">${icon("gauge", "ic-sm")} ${esc(t(lang, "telemetry.title"))} <span class="panel-sub">${esc(t(lang, "telemetry.today"))}</span></div>
        ${hdActions}
      </div>
      <div class="empty">
        <div class="empty-title">${esc(t(lang, "telemetry.emptyTitle"))}</div>
        <div class="empty-sub">${esc(t(lang, "telemetry.emptySub"))}</div>
      </div>
    `;
  }

  const visibleRows = rows.filter((m) => originFilter === "all" || originOf(m) === originFilter);
  const sorted = [...visibleRows].sort((a, b) => num(b.calls, 0) - num(a.calls, 0));
  const body = sorted
    .map((m) => {
      const parsed = splitKey(m.key);
      const origin = originOf(m);
      const rawSource = m.source ? String(m.source) : "";
      const backend = rawSource || parsed.backend;
      const sourceLabel = m.sourceLabel || backend || parsed.backend;
      const model = m.model || parsed.model || m.key;
      const sr = clamp(num(m.successRatePct, 0), 0, 100);
      const srBar = sr >= 90 ? "bar-ok" : sr >= 70 ? "bar-warn" : "bar-err";
      const ch = isNum(m.cacheHitRatePct) ? clamp(m.cacheHitRatePct, 0, 100) : null;
      const src = costSourceMeta(m.costSource, m.pricingMatch, lang);

      const flags = [];
      if (num(m.reworkCalls, 0) > 0) flags.push(`<span class="badge badge-warn">rw:${m.reworkCalls}</span>`);
      if (num(m.verdictRejections, 0) > 0) flags.push(`<span class="badge badge-err">rej:${m.verdictRejections}</span>`);
      if (num(m.rateLimitErrors, 0) > 0) flags.push(`<span class="badge badge-warn">429:${m.rateLimitErrors}</span>`);
      if (num(m.quotaErrors, 0) > 0) flags.push(`<span class="badge badge-err">quota:${m.quotaErrors}</span>`);

      return `
        <tr>
          <td>
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0">
              ${sourceLabel ? `<span class="badge ${poolBadgeClass(backend || sourceLabel)}" title="${esc(backend)}">${esc(sourceLabel)}</span>` : ""}
              ${
                origin === "external" && (showOriginBadges || hasBoth)
                  ? `<span class="badge badge-origin-ext">${esc(t(lang, "telemetry.originLocal"))}</span>`
                  : origin !== "external" && showOriginBadges
                    ? `<span class="badge">${esc(t(lang, "telemetry.originMcp"))}</span>`
                    : ""
              }
              <span class="mono trunc model-name-cell" title="${esc(m.key || model)}">${esc(model)}</span>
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
          <td class="mono r cost-cell" style="white-space:nowrap;font-weight:600"${
            src ? ` title="${esc(src.tip)}"` : ""
          }>
            <span>${esc(fmtUsd(m.costUsd))}</span>
            ${src ? `<span class="cost-src cost-src-${src.kind}" title="${esc(src.tip)}">${esc(src.label)}</span>` : ""}
          </td>
        </tr>
      `;
    })
    .join("");

  const tableHtml = `
    <div class="tbl-wrap">
      <table class="tbl">
        <thead>
          <tr>
            <th>${esc(t(lang, "telemetry.model"))}</th>
            <th class="r">${esc(t(lang, "telemetry.calls"))}<span class="hide-sm">${esc(t(lang, "telemetry.okErrSuffix"))}</span></th>
            <th>${esc(t(lang, "telemetry.success"))}</th>
            <th>${esc(t(lang, "telemetry.cache"))}<span class="hide-sm">${esc(t(lang, "telemetry.hitSuffix"))}</span></th>
            <th class="r hide-sm">${esc(t(lang, "telemetry.inOut"))}</th>
            <th class="r hide-sm">${esc(t(lang, "telemetry.avgLat"))}</th>
            <th class="r">${esc(t(lang, "telemetry.cost"))}</th>
          </tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
    </div>
  `;

  return `
    <div class="panel-hd">
      <div class="panel-title">${icon("gauge", "ic-sm")} ${esc(t(lang, "telemetry.title"))} <span class="panel-sub">${esc(t(lang, "telemetry.activeToday", { n: sorted.length }))}</span></div>
      ${hdActions}
    </div>
    ${
      sorted.length > 0
        ? tableHtml
        : `<div class="empty">
            <div class="empty-title">${esc(t(lang, "telemetry.emptyFilter"))}</div>
            <button class="btn btn-sm" data-act="set-model-origin" data-origin="all">${esc(t(lang, "telemetry.resetFilter"))}</button>
          </div>`
    }
  `;
}

/* ==================== ADAPTIVE ROUTING MATRIX ==================== */
export function renderRoutingMatrix(snap, lang = "en") {
  const stats = arr(snap?.routingStats);
  if (stats.length === 0) {
    return `
      <div class="panel-hd">
        <div class="panel-title">${icon("grid", "ic-sm")} ${esc(t(lang, "routing.title"))}</div>
      </div>
      <div class="empty">
        <div class="empty-title">${esc(t(lang, "routing.emptyTitle"))}</div>
        <div class="empty-sub">${esc(t(lang, "routing.emptySub"))}</div>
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
      <div class="panel-title">${icon("grid", "ic-sm")} ${esc(t(lang, "routing.title"))} <span class="panel-sub">${esc(t(lang, "routing.subtitle"))}</span></div>
    </div>
    <div class="tbl-wrap">
      <table class="tbl">
        <thead><tr><th>${esc(t(lang, "routing.taskType"))}</th>${headerCells}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
  `;
}

/* ==================== WORKTREES & PROFILE ==================== */
export function renderWorktrees(snap, lang = "en") {
  const wts = arr(snap?.worktrees);
  if (wts.length === 0) {
    return `
      <div class="panel-hd">
        <div class="panel-title">${icon("branch", "ic-sm")} ${esc(t(lang, "worktrees.title"))}</div>
      </div>
      <div class="empty">
        <div class="empty-title">${esc(t(lang, "worktrees.emptyTitle"))}</div>
        <div class="empty-sub">${esc(t(lang, "worktrees.emptySub"))}</div>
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
                  ? `<span class="badge badge-warn">${esc(t(lang, "worktrees.dirty", { n: dirty }))}</span>`
                  : `<span class="badge badge-ok">${esc(t(lang, "worktrees.clean"))}</span>`
            }
          </div>
          <div class="wt-meta">
            <span class="mono trunc" style="max-width:210px" title="${esc(w.path)}">${esc(prettyPath(w.path))}</span>
            <span>·</span>
            <span class="mono">${esc(t(lang, ckpts === 1 ? "worktrees.ckpt" : "worktrees.ckpts", { n: ckpts }))}</span>
            ${w.latestCheckpointId ? `<span class="mono" style="color:var(--tx-2)">#${esc(shortId(w.latestCheckpointId, 8))}</span>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="panel-hd">
      <div class="panel-title">${icon("branch", "ic-sm")} ${esc(t(lang, "worktrees.title"))} <span class="panel-sub">${wts.length}</span></div>
    </div>
    <div class="wt-list">${rows}</div>
  `;
}

export function renderProfile(snap, lang = "en", state = null) {
  const p = snap?.profile;
  if (!p) {
    return `
      <div class="panel-hd">
        <div class="panel-title">${icon("sparkle", "ic-sm")} ${esc(t(lang, "profile.title"))}</div>
      </div>
      <div class="empty">
        <div class="empty-title">${esc(t(lang, "profile.empty"))}</div>
      </div>
    `;
  }

  const activePools = arr(p.activeCodingPools);
  const availBackends = arr(p.availableBackends);
  const pr = snap?.pricing || {};
  const syncing = Boolean(state?.syncingPricing || pr.syncing);
  const syncDisabled = syncing || (state ? !state.canCallTools : false);
  const modelCount = num(pr.modelCount, 0);
  const customCount = num(pr.customOverrideCount, 0);
  const secondaryCount = num(pr.secondaryModelCount, 0);
  const acpAgents = arr(p.acpAgents);
  const extTel = snap?.externalTelemetry;
  const scanOn = Boolean(extTel?.scanLocalSessions);
  const extSources = arr(extTel?.sources);
  const activeSources = extSources.filter((s) => s && s.active !== false).length;
  const scanSourceCount = activeSources > 0 || scanOn ? activeSources || extSources.length : extSources.length;
  const syncedMs = toMs(pr.fetchedAt);
  const syncedLabel = syncedMs !== null ? fmtAgo(syncedMs, Date.now(), lang) : t(lang, "pricing.notSynced");

  return `
    <div class="panel-hd">
      <div class="panel-title">${icon("sparkle", "ic-sm")} ${esc(t(lang, "profile.title"))}</div>
      ${p.primaryCodingPool ? `<span class="badge ${poolBadgeClass(p.primaryCodingPool)}">${esc(t(lang, "profile.primary", { pool: p.primaryCodingPool }))}</span>` : ""}
    </div>
    <div class="profile-body">
      <div class="kv-grid">
        <div class="kv span-2">
          <span class="kv-k">${esc(t(lang, "pricing.catalog"))}</span>
          <div class="pricing-row">
            <span class="badge">${esc(t(lang, "pricing.srcModelsDev"))}</span>
            <span class="mono pricing-meta">${esc(t(lang, "pricing.modelsCount", { n: modelCount }))}</span>
            ${customCount > 0 ? `<span class="badge">${esc(t(lang, "pricing.customCount", { n: customCount }))}</span>` : ""}
            ${secondaryCount > 0 ? `<span class="badge badge-info">${esc(t(lang, "pricing.gatewayCount", { n: secondaryCount }))}</span>` : ""}
            <span class="pricing-meta">· ${esc(syncedLabel)}</span>
            ${pr.stale ? `<span class="badge badge-warn">${esc(t(lang, "pricing.stale"))}</span>` : ""}
            ${pr.lastError ? `<span class="badge badge-err trunc" title="${esc(pr.lastError)}">${esc(pr.lastError)}</span>` : ""}
            <button class="btn btn-sm btn-sync-pricing" data-act="sync-pricing" title="${esc(t(lang, "pricing.syncTitle"))}" ${syncDisabled ? "disabled" : ""}>
              ${icon("refresh", syncing ? "ic-sm spin" : "ic-sm")}
              <span>${esc(t(lang, syncing ? "pricing.syncing" : "pricing.sync"))}</span>
            </button>
          </div>
        </div>
        <div class="kv">
          <span class="kv-k">${esc(t(lang, "profile.activePools"))}</span>
          <div class="pill-list">
            ${activePools.length ? activePools.map((x) => `<span class="badge ${poolBadgeClass(x)}">${esc(x)}</span>`).join("") : `<span style="color:var(--tx-3)">—</span>`}
          </div>
        </div>
        <div class="kv">
          <span class="kv-k">${esc(t(lang, "profile.availableBackends"))}</span>
          <div class="pill-list">
            ${availBackends.length ? availBackends.map((x) => `<span class="badge">${esc(x)}</span>`).join("") : `<span style="color:var(--tx-3)">—</span>`}
          </div>
        </div>
        <div class="kv">
          <span class="kv-k">${esc(t(lang, "profile.codexDaily"))}</span>
          <span class="kv-v mono">${esc(p.codexDailyModel || "—")}${p.codexDailyEffort ? ` <span class="badge">${esc(p.codexDailyEffort)}</span>` : ""}</span>
        </div>
        <div class="kv">
          <span class="kv-k">${esc(t(lang, "profile.codexHeavy"))}</span>
          <span class="kv-v mono">${esc(p.codexHeavyModel || "—")}${p.codexHeavyEffort ? ` <span class="badge">${esc(p.codexHeavyEffort)}</span>` : ""}</span>
        </div>
        <div class="kv">
          <span class="kv-k">${esc(t(lang, "profile.imageModel"))}</span>
          <span class="kv-v mono">${esc(p.codexImageModel || "—")}</span>
        </div>
        <div class="kv">
          <span class="kv-k">${esc(t(lang, "profile.uiModel"))}</span>
          <span class="kv-v mono">${esc(p.uiModel || "—")}</span>
        </div>
        ${
          acpAgents.length > 0 || extTel
            ? `<div class="kv${acpAgents.length > 0 && extTel ? "" : " span-2"}">
                <span class="kv-k">${esc(t(lang, "profile.acpAgents"))}</span>
                <div class="pill-list">${
                  acpAgents.length
                    ? acpAgents
                        .map((a) => {
                          const name = a.label || a.id || "agent";
                          const label = a.id && a.label && a.label !== a.id ? `${name} (${a.id})` : name;
                          const off = a.enabled === false || a.available === false;
                          const tip = [a.id ? `id: ${a.id}` : "", a.model ? `model: ${a.model}` : "", a.family ? `family: ${a.family}` : "", a.source ? `source: ${a.source}` : ""]
                            .filter(Boolean)
                            .join(" · ");
                          return `<span class="badge ${off ? "" : "badge-pool-acp"}"${off ? ' style="opacity:0.6"' : ""} title="${esc(tip)}">${esc(label)}</span>`;
                        })
                        .join("")
                    : `<span style="color:var(--tx-3)">${esc(t(lang, "profile.none"))}</span>`
                }</div>
              </div>`
            : ""
        }
        ${
          extTel
            ? `<div class="kv${acpAgents.length > 0 ? "" : " span-2"}">
                <span class="kv-k">${esc(t(lang, "profile.localScan"))}</span>
                <span class="kv-v">
                  ${extTel.scanLocalSessions ? `<span class="badge badge-ok">${esc(t(lang, "profile.scanOn", { n: scanSourceCount }))}</span>` : `<span class="badge">${esc(t(lang, "profile.scanOff"))}</span>`}
                </span>
              </div>`
            : ""
        }
        ${
          p.profilePath
            ? `<div class="kv span-2">
                <span class="kv-k">${esc(t(lang, "profile.profilePath"))}</span>
                <span class="kv-v mono trunc" title="${esc(p.profilePath)}">${esc(prettyPath(p.profilePath))}</span>
              </div>`
            : ""
        }
      </div>
    </div>
  `;
}

/* ==================== MARKDOWN SNAPSHOT FOR CHAT ==================== */
export function buildMarkdownSummary(snap, now = Date.now(), receivedAt = now, lang = "en") {
  if (!snap) return t(lang, "summary.noSnapshot");
  const s = snap.summary || {};
  const lines = [
    t(lang, "summary.title", { ver: snap.version || "1.12.0" }),
    t(lang, "summary.jobs", {
      running: num(s.runningJobs, 0),
      completed: num(s.completedJobs, 0),
      failed: num(s.failedJobs, 0),
      cancelled: num(s.cancelledJobs, 0),
    }),
    t(lang, "summary.today", {
      calls: fmtInt(num(s.totalCallsToday, 0)),
      cost: fmtUsd(s.totalCostUsdToday),
      inTok: fmtTokens(s.totalInputTokensToday),
      outTok: fmtTokens(s.totalOutputTokensToday),
      pct: fmtPct(s.cacheHitRatePct, 0),
    }),
  ];

  const externalCalls = num(s.externalCallsToday, 0);
  if (externalCalls > 0) {
    lines.push(
      t(lang, "summary.origins", {
        mcp: fmtInt(num(s.orchestratedCallsToday, Math.max(0, num(s.totalCallsToday, 0) - externalCalls))),
        ext: fmtInt(externalCalls),
      }),
    );
  }

  const pools = arr(snap.pools)
    .filter((p) => p.enabled)
    .map((p) => {
      const tag = p.label && p.label !== p.id ? `${p.label} [${p.id}]` : p.id;
      return `${tag} ${num(p.busyWorkers, 0)}/${num(p.maxConcurrency, 0)}${p.queuedWaiters ? ` (+${p.queuedWaiters}q)` : ""}`;
    });
  if (pools.length) lines.push(t(lang, "summary.pools", { list: pools.join(" | ") }));

  const cds = arr(snap.cooldowns).filter((c) => liveCooldownMs(c, now, receivedAt) > 0);
  if (cds.length) {
    lines.push(
      t(lang, "summary.cooldowns", {
        n: cds.length,
        list: cds
          .map((c) =>
            t(lang, "summary.cooldownItem", {
              key: c.key,
              kind: c.errorKind,
              dur: fmtDuration(liveCooldownMs(c, now, receivedAt)),
            }),
          )
          .join(lang === "zh" ? "，" : ", "),
      }),
    );
  }

  const running = arr(snap.jobs).filter((j) => isRunningStatus(j.status));
  if (running.length) {
    lines.push("", t(lang, "summary.running"));
    for (const j of running.slice(0, 8)) {
      const el = fmtDuration(liveElapsed(j, now, receivedAt));
      const stage = j.progress?.stage ? ` · ${j.progress.stage}` : "";
      lines.push(
        t(lang, "summary.runningJob", {
          id: shortId(j.jobId, 10),
          tool: j.tool,
          task: j.taskId ? ` (${j.taskId})` : "",
          model: j.model || t(lang, "common.default"),
          el,
          stage,
        }),
      );
    }
  }
  return lines.join("\n");
}
