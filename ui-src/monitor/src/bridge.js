// Real host bridge — built on the official MCP Apps SDK (SEP-1865).
// No hand-written postMessage plumbing: the SDK owns handshake, ping,
// auto-resize and message validation.
import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

const APP_INFO = { name: "Trihelm Monitor", version: "1.11.0" };

// Minimal Standard Schema (v1) passthrough used to type the result of the
// Antigravity-specific `toggle-aux-pane` request (not part of the SDK schema).
const PASSTHROUGH = {
  "~standard": {
    version: 1,
    vendor: "trihelm",
    validate: (value) => ({ value: value && typeof value === "object" ? value : {} }),
  },
};

function applyContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

/**
 * @param {{
 *   onSnapshot: (data: unknown, source: "result") => void,
 *   onInput?: (args: unknown) => void,
 *   onCancelled?: (reason?: string) => void,
 *   onContext?: (ctx: unknown) => void,
 * }} h
 */
export async function createBridge(h) {
  const app = new App(APP_INFO, {});

  // Register every handler BEFORE connect() so no notification is missed.
  app.ontoolinput = (params) => h.onInput?.(params?.arguments ?? {});
  app.ontoolresult = (result) => {
    if (result?.isError) return;
    h.onSnapshot(extractSnapshot(result), "result");
  };
  app.ontoolcancelled = (params) => h.onCancelled?.(params?.reason);
  app.onhostcontextchanged = (ctx) => {
    applyContext(ctx);
    h.onContext?.(ctx);
  };

  await app.connect();
  applyContext(app.getHostContext());
  h.onContext?.(app.getHostContext());

  return {
    mock: false,
    canCallTools: () => {
      const caps = app.getHostCapabilities();
      return !caps || Boolean(caps.serverTools);
    },
    canMessage: () => Boolean(app.getHostCapabilities()?.message),
    hostContext: () => app.getHostContext(),

    async callTool(name, args = {}) {
      const result = await app.callServerTool({ name, arguments: args });
      if (result?.isError) {
        const text = textOf(result) || `${name} failed`;
        throw new Error(text);
      }
      return result;
    },

    async snapshot(args = {}) {
      const result = await this.callTool("trihelm_monitor_snapshot", args || {});
      const snap = extractSnapshot(result);
      if (!snap) throw new Error("Snapshot payload missing");
      return snap;
    },

    async sendMessage(text) {
      const r = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      if (r?.isError) throw new Error("Host rejected the message");
    },

    /** Open a workspace file in an Antigravity side-pane tab. Returns true on success. */
    async openFile(uri) {
      try {
        const r = await app.request(
          { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri } },
          PASSTHROUGH,
        );
        return !r?.isError;
      } catch {
        // -32601 (method not found) on non-Antigravity hosts, or transport error.
        return false;
      }
    },
  };
}

function textOf(result) {
  const c = Array.isArray(result?.content) ? result.content : [];
  return c
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/** Accept structuredContent (preferred), a nested `snapshot`, or JSON text content. */
export function extractSnapshot(result) {
  if (!result) return null;
  let sc = result.structuredContent;
  if (sc && typeof sc === "object") {
    if (sc.snapshot && typeof sc.snapshot === "object") sc = sc.snapshot;
    if (looksLikeSnapshot(sc)) return sc;
  }
  const text = textOf(result);
  if (text && /^[{[]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      const cand = parsed?.snapshot ?? parsed;
      if (looksLikeSnapshot(cand)) return cand;
    } catch {
      /* not JSON */
    }
  }
  return null;
}

function looksLikeSnapshot(o) {
  return Boolean(o && typeof o === "object" && (o.summary || o.jobs || o.pools || o.generatedAt));
}
