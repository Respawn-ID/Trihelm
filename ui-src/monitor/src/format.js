// Formatting helpers — pure, defensive, no DOM.

const HTML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** HTML-escape any value (null/undefined → ""). */
export function esc(v) {
  if (v === null || v === undefined) return "";
  return String(v).replace(/[&<>"']/g, (c) => HTML_ESC[c]);
}

export const isNum = (v) => typeof v === "number" && Number.isFinite(v);
export const num = (v, d = 0) => (isNum(v) ? v : d);
export const arr = (v) => (Array.isArray(v) ? v : []);

/** 2m 14s · 1h 03m · 850ms · 12s · 3d 4h */
export function fmtDuration(ms, { precise = false } = {}) {
  if (!isNum(ms) || ms < 0) return "—";
  if (ms < 1000) return precise ? `${Math.round(ms)}ms` : ms < 50 ? "0s" : `${(ms / 1000).toFixed(1)}s`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

/** 980 · 12.4k · 1.2M · 3.4B */
export function fmtTokens(n) {
  if (!isNum(n)) return "—";
  const a = Math.abs(n);
  if (a < 1000) return String(Math.round(n));
  if (a < 1e6) return `${trim(n / 1e3, a < 1e4 ? 2 : 1)}k`;
  if (a < 1e9) return `${trim(n / 1e6, a < 1e7 ? 2 : 1)}M`;
  return `${trim(n / 1e9, 2)}B`;
}

function trim(v, digits) {
  return v.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
}

/** $0.42 · $12.30 · <$0.01 · $1.2k · — */
export function fmtUsd(n) {
  if (!isNum(n)) return "—";
  if (n === 0) return "$0.00";
  if (n > 0 && n < 0.01) return "<$0.01";
  if (n >= 10000) return `$${trim(n / 1000, 1)}k`;
  if (n >= 100) return `$${n.toFixed(0)}`;
  return `$${n.toFixed(2)}`;
}

export function fmtPct(n, digits = 0) {
  if (!isNum(n)) return "—";
  return `${n.toFixed(digits)}%`;
}

export function fmtInt(n) {
  if (!isNum(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}

export function fmtChars(n) {
  if (!isNum(n)) return "—";
  return fmtTokens(n);
}

/** Parse ISO string or epoch number to ms (or null). */
export function toMs(v) {
  if (isNum(v)) return v < 1e12 ? v * 1000 : v; // tolerate epoch seconds
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** "just now" · "12s ago" · "4m ago" · "3h ago" · "2d ago" (or 刚刚 / 12秒前 / 4分钟前 / 3小时前 / 2天前) */
export function fmtAgo(ms, now = Date.now(), lang = "en") {
  if (!isNum(ms)) return "—";
  const zh = lang === "zh";
  const d = Math.max(0, now - ms);
  if (d < 2000) return zh ? "刚刚" : "just now";
  if (d < 60_000) {
    const s = Math.floor(d / 1000);
    return zh ? `${s}秒前` : `${s}s ago`;
  }
  if (d < 3_600_000) {
    const m = Math.floor(d / 60_000);
    return zh ? `${m}分钟前` : `${m}m ago`;
  }
  if (d < 86_400_000) {
    const h = Math.floor(d / 3_600_000);
    return zh ? `${h}小时前` : `${h}h ago`;
  }
  const days = Math.floor(d / 86_400_000);
  return zh ? `${days}天前` : `${days}d ago`;
}

/** 14:32:05 (local) — with date prefix when not today. */
export function fmtClock(ms) {
  if (!isNum(ms)) return "—";
  const d = new Date(ms);
  const pad = (x) => String(x).padStart(2, "0");
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return time;
  return `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

export function shortId(id, n = 8) {
  if (!id) return "—";
  const s = String(id);
  return s.length <= n + 2 ? s : s.slice(0, n);
}

export function basename(p) {
  if (!p) return "";
  const s = String(p).replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) : s;
}

export function dirname(p) {
  if (!p) return "";
  const s = String(p).replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i > 0 ? s.slice(0, i) : "";
}

/** Abbreviate $HOME-style paths for display. */
export function prettyPath(p) {
  if (!p) return "";
  return String(p).replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

/**
 * Structured telemetry key → { backend, model, origin }:
 * - "local:<source>:<model>" → { backend: source, model, origin: "external" }
 * - "acp:<agent>:<model>"    → { backend: "acp:" + agent, model, origin: "orchestrated" }
 * - "<backend>:<model>"      → { backend, model, origin: "orchestrated" }
 */
export function splitKey(key) {
  const s = String(key ?? "");
  if (s.startsWith("local:")) {
    const rest = s.slice(6);
    const j = rest.indexOf(":");
    if (j > 0) return { backend: rest.slice(0, j), model: rest.slice(j + 1), origin: "external" };
  }
  if (s.startsWith("acp:")) {
    const rest = s.slice(4);
    const j = rest.indexOf(":");
    if (j > 0) return { backend: `acp:${rest.slice(0, j)}`, model: rest.slice(j + 1), origin: "orchestrated" };
  }
  const i = s.indexOf(":");
  if (i <= 0) return { backend: "", model: s, origin: "orchestrated" };
  return { backend: s.slice(0, i), model: s.slice(i + 1), origin: "orchestrated" };
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** Convert a local file path to a file:// URI. */
export function fileUri(p) {
  if (!p) return "";
  const s = String(p);
  if (/^file:\/\//i.test(s)) return s;
  const norm = s.replace(/\\/g, "/");
  const withSlash = norm.startsWith("/") ? norm : `/${norm}`;
  return `file://${encodeURI(withSlash).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}

/** Tiny non-cryptographic string hash (for DOM diffing). */
export function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
