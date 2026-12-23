// Trihelm Live Monitor — Entry point & state loop.
import { createBridge } from "./bridge.js";
import { arr, fileUri, fmtAgo, fmtDuration, hash } from "./format.js";
import { detectInitialLang, t } from "./i18n.js";
import { emblem, icon } from "./icons.js";
import {
  buildMarkdownSummary,
  filterJobs,
  isRunningStatus,
  liveCooldownMs,
  liveElapsed,
  renderBanners,
  renderInspector,
  renderJobFilters,
  renderJobList,
  renderKpis,
  renderModelTelemetry,
  renderNavTabs,
  renderPools,
  renderProfile,
  renderRoutingMatrix,
  renderSendModalShell,
  renderTopbar,
  renderWorktrees,
} from "./render.js";

const POLL_MS = 2500;
const TICK_MS = 1000;
const CONFIRM_RESET_MS = 4000;

const state = {
  snapshot: null,
  receivedAt: null,
  connected: false,
  canCallTools: true,
  canMessage: false,
  paused: false,
  polling: false,
  pollError: null,

  narrowTab: "jobs", // "jobs" | "telemetry" | "infra"
  narrowInspect: false,
  jobFilter: "all", // "all" | "running" | "completed" | "failed"
  modelOriginFilter: "all", // "all" | "orchestrated" | "external"
  jobQuery: "",
  selectedJobId: null,
  inspectorTab: "overview", // "overview" | "metrics" | "scope" | "output"

  confirmCancelId: null,
  cancellingIds: new Set(),

  sendModalOpen: false,
  sendDraft: "",
  sendDraftDirty: false,
  sendingChat: false,
  syncingPricing: false,

  lang: detectInitialLang(null), // "zh" | "en"
  langManual: false,
};

let bridge = null;
let pollTimer = null;
let tickTimer = null;
let confirmTimer = null;
let toastTimer = null;
let snapshotSeq = 0;
let appliedSnapshotSeq = 0;
const activePolls = new Set();

const hashes = new WeakMap();
const dom = {};

function patch(el, html, { preserveScroll = false } = {}) {
  if (!el) return;
  const h = hash(html);
  if (hashes.get(el) === h) return;
  const top = preserveScroll ? el.scrollTop : 0;
  hashes.set(el, h);
  el.innerHTML = html;
  if (preserveScroll) el.scrollTop = top;
}

function showToast(msg) {
  if (!dom.toast) return;
  dom.toast.textContent = msg;
  dom.toast.classList.add("is-show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => dom.toast.classList.remove("is-show"), 2400);
}

function mountShell() {
  const root = document.getElementById("root");
  root.innerHTML = `
    <div class="app" id="app" data-tab="jobs">
      <header class="topbar" id="topbar"></header>
      <div class="banners" id="banners"></div>
      <main class="content" id="content">
        <div class="skeleton-wrap" id="loading">
          ${emblem({ size: 32 })}
          <div id="loading-title" style="font-weight:600;font-size:13px">Connecting to Trihelm…</div>
          <div id="loading-sub" style="font-size:11.5px;color:var(--tx-3)">Waiting for initial orchestrator snapshot</div>
        </div>
        <div id="dash" style="display:none;flex-direction:column;gap:10px;min-width:0;width:100%">
          <section class="kpi-grid" id="kpis" aria-label="Summary KPIs"></section>
          <nav class="nav-tabs" id="nav-tabs" aria-label="View sections"></nav>
          <section class="pools-grid" id="pools" data-section="pools" aria-label="Concurrency Pools"></section>
          <div class="workspace">
            <div class="main-col">
              <section class="panel" id="jobs-panel" data-section="jobs" aria-label="Job Stream">
                <div class="panel-hd">
                  <div class="panel-title">${icon("layers", "ic-sm")} <span id="jobs-title-label">Live Job Stream</span> <span class="panel-sub" id="jobs-sub"></span></div>
                </div>
                <div class="jobs-toolbar">
                  <div class="filter-pills" id="job-filters"></div>
                  <div class="search-wrap">
                    ${icon("search", "ic-sm")}
                    <input class="search-input" id="job-search" type="text" placeholder="Filter job, task, model, tool…" autocomplete="off" spellcheck="false" />
                    <button class="search-clear" id="job-search-clear" data-act="clear-search" title="Clear search" style="display:none">${icon("x", "ic-sm")}</button>
                  </div>
                </div>
                <div class="job-list" id="job-list"></div>
              </section>
              <section class="panel" id="models" data-section="telemetry" aria-label="Model Telemetry"></section>
              <section class="panel" id="routing" data-section="telemetry" aria-label="Adaptive Routing Matrix"></section>
              <div class="infra-grid" data-section="infra">
                <section class="panel" id="worktrees" aria-label="Worktrees and Checkpoints"></section>
                <section class="panel" id="profile" aria-label="Active Profile"></section>
              </div>
            </div>
            <aside class="inspector" id="inspector" aria-label="Job Inspector"></aside>
          </div>
        </div>
      </main>
      <div class="toast" id="toast" role="status" aria-live="polite"></div>
      ${renderSendModalShell()}
    </div>
  `;

  dom.app = document.getElementById("app");
  dom.topbar = document.getElementById("topbar");
  dom.banners = document.getElementById("banners");
  dom.loading = document.getElementById("loading");
  dom.loadingTitle = document.getElementById("loading-title");
  dom.loadingSub = document.getElementById("loading-sub");
  dom.dash = document.getElementById("dash");
  dom.kpis = document.getElementById("kpis");
  dom.navTabs = document.getElementById("nav-tabs");
  dom.pools = document.getElementById("pools");
  dom.jobsPanel = document.getElementById("jobs-panel");
  dom.jobsTitleLabel = document.getElementById("jobs-title-label");
  dom.jobsSub = document.getElementById("jobs-sub");
  dom.jobFilters = document.getElementById("job-filters");
  dom.jobSearch = document.getElementById("job-search");
  dom.jobSearchClear = document.getElementById("job-search-clear");
  dom.jobList = document.getElementById("job-list");
  dom.models = document.getElementById("models");
  dom.routing = document.getElementById("routing");
  dom.worktrees = document.getElementById("worktrees");
  dom.profile = document.getElementById("profile");
  dom.inspector = document.getElementById("inspector");
  dom.toast = document.getElementById("toast");
  dom.sendBackdrop = document.getElementById("send-modal-backdrop");
  dom.sendTitleText = document.getElementById("send-modal-title-text");
  dom.sendHint = document.getElementById("send-modal-hint");
  dom.sendClose = document.getElementById("send-modal-close");
  dom.sendTextarea = document.getElementById("send-draft-input");
  dom.sendCancel = document.getElementById("send-modal-cancel");
  dom.sendCopy = document.getElementById("send-modal-copy");
  dom.sendCopyLabel = document.getElementById("send-modal-copy-label");
  dom.sendConfirm = document.getElementById("send-modal-confirm");
  dom.sendConfirmLabel = document.getElementById("send-modal-confirm-label");

  bindEvents();
}

function updateSendModalState() {
  if (!dom.sendConfirm) return;
  const sending = state.sendingChat;
  const empty = !String(state.sendDraft || "").trim();
  dom.sendConfirm.disabled = sending || empty;
  dom.sendConfirmLabel.textContent = sending
    ? t(state.lang, "sendModal.sending")
    : t(state.lang, "sendModal.confirm");
}

/** Update modal labels in place without touching the textarea value or focus. */
function applySendModalTexts() {
  if (!dom.sendBackdrop) return;
  const lang = state.lang;
  dom.sendTitleText.textContent = t(lang, "sendModal.title");
  dom.sendHint.textContent = t(lang, "sendModal.hint");
  dom.sendClose.title = t(lang, "sendModal.close");
  dom.sendClose.setAttribute("aria-label", t(lang, "sendModal.close"));
  dom.sendCancel.textContent = t(lang, "sendModal.cancel");
  dom.sendCopyLabel.textContent = t(lang, "sendModal.copyOnly");
  dom.sendTextarea.setAttribute("aria-label", t(lang, "sendModal.inputLabel"));
  updateSendModalState();
}

/** Reflect modal open state and draft into the persistent shell without stealing focus. */
function syncSendModal() {
  if (!dom.sendBackdrop) return;
  dom.sendBackdrop.hidden = !state.sendModalOpen;
  if (state.sendModalOpen && dom.sendTextarea.value !== state.sendDraft) {
    dom.sendTextarea.value = state.sendDraft;
  }
  applySendModalTexts();
}

function regenerateSendDraftIfClean() {
  if (!state.sendModalOpen || state.sendDraftDirty) return;
  state.sendDraft = buildMarkdownSummary(state.snapshot, Date.now(), state.receivedAt, state.lang);
  syncSendModal();
}

function openSendModal() {
  if (!state.canMessage) return;
  if (state.sendModalOpen) {
    if (dom.sendTextarea) dom.sendTextarea.focus();
    return;
  }
  state.sendDraft = buildMarkdownSummary(state.snapshot, Date.now(), state.receivedAt, state.lang);
  state.sendDraftDirty = false;
  state.sendModalOpen = true;
  syncSendModal();
  if (dom.sendTextarea) dom.sendTextarea.focus();
}

function closeSendModal() {
  if (state.sendingChat) return;
  if (!state.sendModalOpen) return;
  state.sendModalOpen = false;
  state.sendDraftDirty = false;
  syncSendModal();
}

function applyDocumentLang() {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
  }
}

/** Update static shell labels in place without recreating the search input. */
function applyShellTexts() {
  const lang = state.lang;
  if (dom.loadingTitle) dom.loadingTitle.textContent = t(lang, "loading.title");
  if (dom.loadingSub) dom.loadingSub.textContent = t(lang, "loading.sub");
  if (dom.jobsTitleLabel) dom.jobsTitleLabel.textContent = t(lang, "jobs.title");
  if (dom.jobsPanel) dom.jobsPanel.setAttribute("aria-label", t(lang, "jobs.title"));
  if (dom.jobSearch) {
    const ph = t(lang, "jobs.searchPlaceholder");
    if (dom.jobSearch.placeholder !== ph) dom.jobSearch.placeholder = ph;
  }
  if (dom.jobSearchClear) {
    const title = t(lang, "jobs.clearSearch");
    if (dom.jobSearchClear.title !== title) dom.jobSearchClear.title = title;
  }
}

function ensureSelection() {
  const jobs = arr(state.snapshot?.jobs);
  if (jobs.length === 0) {
    state.selectedJobId = null;
    state.narrowInspect = false;
    return;
  }
  const exists = state.selectedJobId && jobs.some((j) => j.jobId === state.selectedJobId);
  if (!exists) {
    // Prefer first running job, otherwise most recent job (for wide master-detail view)
    const firstRun = jobs.find((j) => isRunningStatus(j.status));
    state.selectedJobId = (firstRun || jobs[0]).jobId;
  }
}

function render() {
  const now = Date.now();
  applyDocumentLang();
  applyShellTexts();
  dom.app.dataset.tab = state.narrowTab;
  dom.app.classList.toggle("is-narrow-inspect", Boolean(state.narrowInspect && state.selectedJobId));

  patch(dom.topbar, renderTopbar(state));
  patch(dom.banners, renderBanners(state, now));

  if (!state.snapshot) {
    dom.loading.style.display = "flex";
    dom.dash.style.display = "none";
    return;
  }

  dom.loading.style.display = "none";
  dom.dash.style.display = "flex";

  ensureSelection();

  patch(dom.kpis, renderKpis(state.snapshot, state.lang));
  patch(dom.navTabs, renderNavTabs(state));
  patch(dom.pools, renderPools(state.snapshot, state.lang));
  patch(dom.jobFilters, renderJobFilters(state));

  const filtered = filterJobs(state.snapshot.jobs, { filter: state.jobFilter, query: state.jobQuery });
  const totalJobs = arr(state.snapshot.jobs).length;
  dom.jobsSub.textContent =
    filtered.length === totalJobs
      ? t(state.lang, "jobs.total", { n: totalJobs })
      : t(state.lang, "jobs.ofTotal", { shown: filtered.length, total: totalJobs });
  dom.jobSearchClear.style.display = state.jobQuery ? "inline-flex" : "none";

  patch(dom.jobList, renderJobList(state, now), { preserveScroll: true });
  patch(dom.models, renderModelTelemetry(state.snapshot, state.lang, state));
  patch(dom.routing, renderRoutingMatrix(state.snapshot, state.lang));
  patch(dom.worktrees, renderWorktrees(state.snapshot, state.lang));
  patch(dom.profile, renderProfile(state.snapshot, state.lang, state));

  // Preserve inspector body scroll across refreshes
  const inspBody = dom.inspector.querySelector(".insp-body");
  const prevInspScroll = inspBody ? inspBody.scrollTop : 0;
  patch(dom.inspector, renderInspector(state, now));
  const nextInspBody = dom.inspector.querySelector(".insp-body");
  if (nextInspBody && prevInspScroll) nextInspBody.scrollTop = prevInspScroll;

  // Never rebuild or reset the modal's editable textarea during auto-refresh.
  syncSendModal();
}

/** 1-second smooth client-side ticker — updates durations & cooldown countdowns in place. */
function tickInPlace() {
  if (!state.snapshot) return;
  const now = Date.now();

  // Header "updated Xs ago"
  const updEl = dom.topbar?.querySelector("[data-tick-updated]");
  if (updEl && state.receivedAt) {
    updEl.textContent = fmtAgo(state.receivedAt, now, state.lang);
  }

  // Running job elapsed durations
  const jobs = arr(state.snapshot.jobs);
  if (jobs.length) {
    const byId = new Map();
    for (const j of jobs) {
      if (isRunningStatus(j.status)) byId.set(j.jobId, j);
    }
    if (byId.size > 0) {
      document.querySelectorAll("[data-tick-job]").forEach((el) => {
        const j = byId.get(el.getAttribute("data-tick-job"));
        if (j) el.textContent = fmtDuration(liveElapsed(j, now, state.receivedAt));
      });
    }
  }

  // Cooldown countdowns
  const cds = arr(state.snapshot.cooldowns);
  if (cds.length) {
    document.querySelectorAll("[data-tick-cd]").forEach((el) => {
      const idx = Number(el.getAttribute("data-tick-cd"));
      const cd = cds[idx];
      if (cd) el.textContent = fmtDuration(liveCooldownMs(cd, now, state.receivedAt));
    });
  }
}

function receiveSnapshot(snap, seq = snapshotSeq) {
  if (!snap || typeof snap !== "object") return false;
  // Ignore a snapshot from a request older than one already applied so a slow
  // poll cannot overwrite a newer sync/manual refresh result.
  if (seq < appliedSnapshotSeq) return false;
  appliedSnapshotSeq = seq;
  state.snapshot = snap;
  state.receivedAt = Date.now();
  state.pollError = null;
  // Clear cancellingIds for jobs that have reached terminal state
  const jobs = arr(snap.jobs);
  for (const id of [...state.cancellingIds]) {
    const j = jobs.find((x) => x.jobId === id);
    if (!j || !isRunningStatus(j.status)) state.cancellingIds.delete(id);
  }
  regenerateSendDraftIfClean();
  render();
  return true;
}

async function pollSnapshot({ manual = false } = {}) {
  if (!bridge || !state.canCallTools) return;
  if (state.syncingPricing) return;
  if (state.polling && !manual) return;
  const seq = ++snapshotSeq;
  activePolls.add(seq);
  state.polling = true;
  if (manual) patch(dom.topbar, renderTopbar(state));
  try {
    const snap = await bridge.snapshot();
    receiveSnapshot(snap, seq);
  } catch (err) {
    if (seq >= appliedSnapshotSeq) {
      state.pollError = err?.message || String(err);
      render();
    }
  } finally {
    activePolls.delete(seq);
    state.polling = activePolls.size > 0;
    patch(dom.topbar, renderTopbar(state));
  }
}

function startTimers() {
  clearInterval(pollTimer);
  clearInterval(tickTimer);
  pollTimer = setInterval(() => {
    if (!state.paused) pollSnapshot();
  }, POLL_MS);
  tickTimer = setInterval(tickInPlace, TICK_MS);
}

function clearCancelConfirm() {
  clearTimeout(confirmTimer);
  if (state.confirmCancelId) {
    state.confirmCancelId = null;
    render();
  }
}

async function handleCancelClick(jobId) {
  if (!jobId || !bridge) return;
  if (state.confirmCancelId !== jobId) {
    state.confirmCancelId = jobId;
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(clearCancelConfirm, CONFIRM_RESET_MS);
    render();
    return;
  }

  // Confirmed!
  clearTimeout(confirmTimer);
  state.confirmCancelId = null;
  state.cancellingIds.add(jobId);
  render();

  try {
    await bridge.callTool("job_cancel", { jobId });
    showToast(t(state.lang, "toast.cancelRequested", { id: jobId.slice(0, 10) }));
    await pollSnapshot({ manual: true });
  } catch (err) {
    state.cancellingIds.delete(jobId);
    showToast(t(state.lang, "toast.cancelFailed", { msg: err?.message || err }));
    render();
  }
}

async function handleSyncPricing() {
  if (!bridge || !state.canCallTools || state.syncingPricing) return;
  state.syncingPricing = true;
  render();
  try {
    const snap = await bridge.snapshot({ refreshPricing: true });
    state.syncingPricing = false;
    const seq = ++snapshotSeq;
    const applied = receiveSnapshot(snap, seq);
    if (!applied) render();
    const outcome = snap?.pricing?.lastSyncOutcome;
    if (outcome === "skipped_disabled") {
      showToast(t(state.lang, "toast.pricingSyncDisabled"));
    } else if (outcome === "failed" || snap?.pricing?.lastError) {
      showToast(
        t(state.lang, "toast.pricingSyncFailed", {
          msg: snap?.pricing?.lastError || outcome || "unknown",
        })
      );
    } else {
      showToast(t(state.lang, "toast.pricingSynced", { n: numOrZero(snap?.pricing?.modelCount) }));
    }
  } catch (err) {
    state.syncingPricing = false;
    render();
    showToast(t(state.lang, "toast.pricingSyncFailed", { msg: err?.message || err }));
  }
}

function numOrZero(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(t(state.lang, "toast.copied"));
      return;
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0;pointer-events:none";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(t(state.lang, "toast.copied"));
  } catch {
    showToast(t(state.lang, "toast.copyUnavailable"));
  }
}

async function handleOpenFile(filePath) {
  if (!filePath || !bridge) return;
  const ok = await bridge.openFile(fileUri(filePath));
  if (ok) {
    showToast(t(state.lang, "toast.openedFile"));
  } else {
    showToast(t(state.lang, "toast.sidePaneUnavailable"));
    copyText(filePath);
  }
}

async function handleConfirmSendChat() {
  if (!bridge || !state.canMessage || state.sendingChat) return;
  const text = String(state.sendDraft || "");
  if (!text.trim()) return;
  state.sendingChat = true;
  syncSendModal();
  try {
    await bridge.sendMessage(text);
    state.sendingChat = false;
    state.sendModalOpen = false;
    state.sendDraftDirty = false;
    syncSendModal();
    showToast(t(state.lang, "toast.sent"));
  } catch (err) {
    state.sendingChat = false;
    syncSendModal();
    showToast(t(state.lang, "toast.sendFailed", { msg: err?.message || err }));
  }
}

function bindEvents() {
  // Editable summary draft — bound once to the persistent textarea
  dom.sendTextarea.addEventListener("input", (e) => {
    state.sendDraft = e.target.value;
    state.sendDraftDirty = true;
    updateSendModalState();
  });

  // Backdrop click closes modal when clicking outside the card
  dom.sendBackdrop.addEventListener("click", (e) => {
    if (e.target === dom.sendBackdrop) closeSendModal();
  });

  // Escape closes the review modal (unless a send is in flight)
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.sendModalOpen) {
      e.preventDefault();
      closeSendModal();
    }
  });

  // Search input — never replaced on re-render
  dom.jobSearch.addEventListener("input", (e) => {
    state.jobQuery = e.target.value;
    render();
  });

  // Global delegated click handler
  dom.app.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) {
      if (state.confirmCancelId) clearCancelConfirm();
      return;
    }

    const act = btn.getAttribute("data-act");

    // Cancel button stops row selection
    if (act === "cancel-job") {
      e.stopPropagation();
      handleCancelClick(btn.getAttribute("data-job"));
      return;
    }

    if (state.confirmCancelId && act !== "cancel-job") {
      clearCancelConfirm();
    }

    switch (act) {
      case "toggle-lang": {
        state.lang = state.lang === "zh" ? "en" : "zh";
        state.langManual = true;
        applyDocumentLang();
        if (state.sendModalOpen && !state.sendDraftDirty) {
          state.sendDraft = buildMarkdownSummary(state.snapshot, Date.now(), state.receivedAt, state.lang);
        }
        render();
        syncSendModal();
        showToast(t(state.lang, "toast.langSwitched"));
        break;
      }
      case "toggle-pause":
        state.paused = !state.paused;
        showToast(t(state.lang, state.paused ? "toast.paused" : "toast.resumed"));
        render();
        if (!state.paused) pollSnapshot({ manual: true });
        break;
      case "refresh":
        pollSnapshot({ manual: true });
        break;
      case "sync-pricing":
        handleSyncPricing();
        break;
      case "dismiss-error":
        state.pollError = null;
        render();
        break;
      case "send-chat":
        openSendModal();
        break;
      case "close-send-modal":
        closeSendModal();
        break;
      case "copy-send-draft":
        copyText(state.sendDraft);
        break;
      case "confirm-send-chat":
        handleConfirmSendChat();
        break;
      case "nav-tab":
        state.narrowTab = btn.getAttribute("data-tab") || "jobs";
        state.narrowInspect = false;
        render();
        break;
      case "job-filter":
        state.jobFilter = btn.getAttribute("data-filter") || "all";
        render();
        break;
      case "set-model-origin": {
        const origin = btn.getAttribute("data-origin");
        state.modelOriginFilter = origin === "orchestrated" || origin === "external" ? origin : "all";
        render();
        break;
      }
      case "clear-search":
        state.jobQuery = "";
        dom.jobSearch.value = "";
        dom.jobSearch.focus();
        render();
        break;
      case "select-job": {
        const jobId = btn.getAttribute("data-job");
        if (jobId) {
          state.selectedJobId = jobId;
          state.narrowInspect = true;
          render();
        }
        break;
      }
      case "close-inspector":
        state.narrowInspect = false;
        render();
        break;
      case "insp-tab":
        state.inspectorTab = btn.getAttribute("data-tab") || "overview";
        render();
        break;
      case "copy":
        e.stopPropagation();
        copyText(btn.getAttribute("data-copy") || "");
        break;
      case "open-file":
        e.stopPropagation();
        handleOpenFile(btn.getAttribute("data-path") || "");
        break;
    }
  });
}

async function boot() {
  mountShell();
  applyDocumentLang();
  render();

  const handlers = {
    onInput: () => {
      // Initial tool call started — loading shell is already visible.
    },
    onSnapshot: (snap) => {
      if (snap) receiveSnapshot(snap);
    },
    onCancelled: (reason) => {
      if (reason) showToast(t(state.lang, "toast.toolCancelled", { reason }));
    },
    onContext: (ctx) => {
      // Theme / host CSS vars already applied by bridge; sync locale when not manually chosen.
      if (!state.langManual && ctx?.locale) {
        state.lang = detectInitialLang(ctx);
        applyDocumentLang();
        if (state.sendModalOpen && !state.sendDraftDirty) {
          state.sendDraft = buildMarkdownSummary(state.snapshot, Date.now(), state.receivedAt, state.lang);
        }
        render();
        syncSendModal();
      }
    },
  };

  try {
    // Preview harness hook (only present when loaded via ui-src/monitor/preview.html)
    if (typeof window.__TRIHELM_MOCK_BRIDGE__ === "function") {
      bridge = await window.__TRIHELM_MOCK_BRIDGE__(handlers);
    } else {
      bridge = await createBridge(handlers);
    }
    state.connected = true;
    state.canCallTools = bridge.canCallTools();
    state.canMessage = bridge.canMessage();
    // Pick up a locale exposed by mock/custom bridges that don't emit onContext.
    if (!state.langManual && typeof bridge.hostContext === "function") {
      const ctx = bridge.hostContext();
      if (ctx?.locale) state.lang = detectInitialLang(ctx);
    }
    applyDocumentLang();
    render();
    startTimers();

    // If initial toolresult hasn't arrived within 400ms (e.g. direct entrypoint launch),
    // fetch snapshot eagerly so the frame never stays blank.
    setTimeout(() => {
      if (!state.snapshot && !state.polling && state.canCallTools) {
        pollSnapshot();
      }
    }, 400);
  } catch (err) {
    state.pollError = t(state.lang, "loading.bridgeFailed", { msg: err?.message || err });
    render();
  }
}

boot();
