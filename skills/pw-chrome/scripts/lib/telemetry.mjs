/**
 * lib/telemetry.mjs - Per-tab redacted console & network telemetry ring buffer
 * with automatic cross-origin isolation for pw-chrome.
 */

import { redactHeaders, redactUrlSecrets } from "./cdp-policy.mjs";

const DEFAULT_MAX_ENTRIES_PER_TAB = 500;
const MAX_CONSOLE_TEXT_CHARS = 2000;

function extractOrigin(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin.toLowerCase() : "";
  } catch {
    return "";
  }
}

function formatRemoteObject(arg) {
  if (!arg || typeof arg !== "object") return String(arg ?? "");
  if (arg.value !== undefined) {
    if (typeof arg.value === "string") return arg.value;
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue);
  if (arg.description !== undefined) return String(arg.description);
  if (arg.subtype) return `[${arg.subtype}]`;
  if (arg.type) return `[${arg.type}]`;
  return "";
}

function formatConsoleArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return "";
  const joined = args.map(formatRemoteObject).join(" ");
  return joined.length > MAX_CONSOLE_TEXT_CHARS ? joined.slice(0, MAX_CONSOLE_TEXT_CHARS) : joined;
}

function formatExceptionText(details) {
  if (!details || typeof details !== "object") return "Uncaught exception";
  const desc = details.exception?.description;
  const val = details.exception?.value;
  const base = String(details.text || "").trim();
  let text = "";
  if (typeof desc === "string" && desc.trim()) {
    text = desc.trim();
  } else if (val !== undefined) {
    text = typeof val === "string" ? val : String(val);
  } else if (base) {
    text = base;
  } else {
    text = "Uncaught exception";
  }
  return text.length > MAX_CONSOLE_TEXT_CHARS ? text.slice(0, MAX_CONSOLE_TEXT_CHARS) : text;
}

function compileOptionalRegex(pattern, label) {
  const raw = String(pattern || "");
  if (!raw) return null;
  try {
    return new RegExp(raw, "i");
  } catch (err) {
    throw new Error(`invalid ${label} regex '${raw}': ${err?.message || err}`);
  }
}

function normalizeLimit(limit, fallback = 100) {
  if (limit === undefined || limit === null || limit === "") return fallback;
  const n = Number.parseInt(String(limit), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

export class TelemetryBuffer {
  constructor(opts = {}) {
    const rawMax =
      typeof opts === "number" ? opts : Number(opts?.maxEntriesPerTab ?? DEFAULT_MAX_ENTRIES_PER_TAB);
    this.maxEntriesPerTab = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : DEFAULT_MAX_ENTRIES_PER_TAB;
    // tabId -> { lastOrigin: string, console: Array<object>, network: Array<object>, networkByReqId: Map<string, object> }
    this._tabs = new Map();
  }

  _getOrCreateTab(tabId) {
    const id = Number(tabId);
    let state = this._tabs.get(id);
    if (!state) {
      state = {
        lastOrigin: "",
        console: [],
        network: [],
        networkByReqId: new Map(),
      };
      this._tabs.set(id, state);
    }
    return state;
  }

  _pushConsole(state, entry) {
    state.console.push(entry);
    while (state.console.length > this.maxEntriesPerTab) {
      state.console.shift();
    }
  }

  _pushNetwork(state, entry) {
    state.network.push(entry);
    if (entry.requestId) {
      state.networkByReqId.set(entry.requestId, entry);
    }
    while (state.network.length > this.maxEntriesPerTab) {
      const evicted = state.network.shift();
      if (evicted?.requestId && state.networkByReqId.get(evicted.requestId) === evicted) {
        state.networkByReqId.delete(evicted.requestId);
      }
    }
  }

  recordCdpEvent(tabId, method, params = {}, { cdpSessionId = "" } = {}) {
    const id = Number(tabId);
    if (!Number.isFinite(id) || !method) return;

    if (method === "Page.frameNavigated") {
      // Only top-level main-target navigations define the tab's origin boundary.
      if (!cdpSessionId && !params?.frame?.parentId) {
        const nextOrigin = extractOrigin(params?.frame?.url);
        if (nextOrigin) {
          const state = this._getOrCreateTab(id);
          if (state.lastOrigin && state.lastOrigin !== nextOrigin) {
            state.console = [];
            state.network = [];
            state.networkByReqId.clear();
          }
          state.lastOrigin = nextOrigin;
        }
      }
      return;
    }

    if (method === "Runtime.consoleAPICalled") {
      const state = this._getOrCreateTab(id);
      const topFrame = params?.stackTrace?.callFrames?.[0] || null;
      const lineRaw = Number(topFrame?.lineNumber);
      this._pushConsole(state, {
        ts: Date.now(),
        level: String(params?.type || "log"),
        text: formatConsoleArgs(params?.args),
        url: redactUrlSecrets(topFrame?.url || ""),
        lineNumber: Number.isFinite(lineRaw) ? lineRaw : 0,
        origin: state.lastOrigin,
      });
      return;
    }

    if (method === "Runtime.exceptionThrown") {
      const state = this._getOrCreateTab(id);
      const details = params?.exceptionDetails || {};
      const topFrame = details?.stackTrace?.callFrames?.[0] || null;
      const lineRaw =
        details.lineNumber !== undefined ? Number(details.lineNumber) : Number(topFrame?.lineNumber);
      this._pushConsole(state, {
        ts: Date.now(),
        level: "error",
        text: formatExceptionText(details),
        url: redactUrlSecrets(details.url || topFrame?.url || ""),
        lineNumber: Number.isFinite(lineRaw) ? lineRaw : 0,
        origin: state.lastOrigin,
      });
      return;
    }

    if (method === "Log.entryAdded") {
      const state = this._getOrCreateTab(id);
      const entry = params?.entry || {};
      const rawText = String(entry.text || "");
      const lineRaw = Number(entry.lineNumber);
      this._pushConsole(state, {
        ts: Date.now(),
        level: String(entry.level || "info"),
        text: rawText.length > MAX_CONSOLE_TEXT_CHARS ? rawText.slice(0, MAX_CONSOLE_TEXT_CHARS) : rawText,
        url: redactUrlSecrets(entry.url || ""),
        lineNumber: Number.isFinite(lineRaw) ? lineRaw : 0,
        origin: state.lastOrigin,
      });
      return;
    }

    if (method === "Network.requestWillBeSent") {
      const state = this._getOrCreateTab(id);
      const requestId = String(params?.requestId || "");
      const req = params?.request || {};
      const redactedUrl = redactUrlSecrets(req.url || "");
      const reqOrigin = extractOrigin(req.url) || state.lastOrigin;
      const existing = requestId ? state.networkByReqId.get(requestId) : null;
      if (existing) {
        existing.ts = Date.now();
        existing.method = String(req.method || existing.method || "GET");
        existing.url = redactedUrl || existing.url;
        existing.origin = reqOrigin || existing.origin;
        existing.resourceType = String(params?.type || existing.resourceType || "");
        existing.requestHeaders = redactHeaders(req.headers);
      } else {
        this._pushNetwork(state, {
          requestId,
          ts: Date.now(),
          method: String(req.method || "GET"),
          url: redactedUrl,
          origin: reqOrigin,
          resourceType: String(params?.type || ""),
          requestHeaders: redactHeaders(req.headers),
          status: null,
          statusText: "",
          mimeType: "",
          failed: false,
          errorText: "",
        });
      }
      return;
    }

    if (method === "Network.responseReceived") {
      const state = this._getOrCreateTab(id);
      const requestId = String(params?.requestId || "");
      const res = params?.response || {};
      let entry = requestId ? state.networkByReqId.get(requestId) : null;
      if (!entry) {
        entry = {
          requestId,
          ts: Date.now(),
          method: "",
          url: redactUrlSecrets(res.url || ""),
          origin: extractOrigin(res.url) || state.lastOrigin,
          resourceType: String(params?.type || ""),
          requestHeaders: {},
          status: null,
          statusText: "",
          mimeType: "",
          failed: false,
          errorText: "",
        };
        this._pushNetwork(state, entry);
      }
      const statusNum = Number(res.status);
      if (Number.isFinite(statusNum)) entry.status = statusNum;
      if (res.statusText !== undefined) entry.statusText = String(res.statusText || "");
      if (res.mimeType !== undefined) entry.mimeType = String(res.mimeType || "");
      entry.responseHeaders = redactHeaders(res.headers);
      if (!entry.url && res.url) entry.url = redactUrlSecrets(res.url);
      return;
    }

    if (method === "Network.loadingFailed") {
      const state = this._getOrCreateTab(id);
      const requestId = String(params?.requestId || "");
      let entry = requestId ? state.networkByReqId.get(requestId) : null;
      if (!entry) {
        entry = {
          requestId,
          ts: Date.now(),
          method: "",
          url: "",
          origin: state.lastOrigin,
          resourceType: String(params?.type || ""),
          requestHeaders: {},
          status: null,
          statusText: "",
          mimeType: "",
          failed: true,
          errorText: String(params?.errorText || "failed"),
        };
        this._pushNetwork(state, entry);
      } else {
        entry.failed = true;
        entry.errorText = String(params?.errorText || "failed");
      }
    }
  }

  queryConsole(tabId, { onlyErrors = false, pattern = "", clear = false, limit = 100 } = {}) {
    const re = compileOptionalRegex(pattern, "pattern");
    const effectiveLimit = normalizeLimit(limit, 100);
    const id = Number(tabId);
    const state = this._tabs.get(id);
    if (!state) {
      return { entries: [], total: 0, truncated: false };
    }

    const filtered = state.console.filter((e) => {
      if (onlyErrors && e.level !== "error" && e.level !== "assert") return false;
      if (re && !re.test(e.text) && !re.test(e.url || "")) return false;
      return true;
    });

    const total = filtered.length;
    const sliced =
      effectiveLimit > 0 && filtered.length > effectiveLimit
        ? filtered.slice(-effectiveLimit)
        : effectiveLimit === 0
          ? []
          : filtered;
    const entries = sliced.map((e) => ({ ...e }));
    const truncated = total > entries.length;

    if (clear) {
      state.console = [];
    }

    return { entries, total, truncated };
  }

  queryNetwork(
    tabId,
    { urlPattern = "", statusMin = null, failedOnly = false, clear = false, limit = 100 } = {}
  ) {
    const re = compileOptionalRegex(urlPattern, "urlPattern");
    const minStatus =
      statusMin !== null && statusMin !== undefined && statusMin !== "" ? Number(statusMin) : null;
    if (minStatus !== null && !Number.isFinite(minStatus)) {
      throw new Error(`invalid statusMin: ${statusMin}`);
    }
    const effectiveLimit = normalizeLimit(limit, 100);
    const id = Number(tabId);
    const state = this._tabs.get(id);
    if (!state) {
      return { entries: [], total: 0, truncated: false };
    }

    const filtered = state.network.filter((e) => {
      if (re && !re.test(e.url || "")) return false;
      if (minStatus !== null && (e.status === null || e.status < minStatus)) return false;
      if (failedOnly && !e.failed && !(e.status !== null && e.status >= 400)) return false;
      return true;
    });

    const total = filtered.length;
    const sliced =
      effectiveLimit > 0 && filtered.length > effectiveLimit
        ? filtered.slice(-effectiveLimit)
        : effectiveLimit === 0
          ? []
          : filtered;
    const entries = sliced.map((e) => ({
      ...e,
      requestHeaders: { ...(e.requestHeaders || {}) },
      ...(e.responseHeaders ? { responseHeaders: { ...e.responseHeaders } } : {}),
    }));
    const truncated = total > entries.length;

    if (clear) {
      state.network = [];
      state.networkByReqId.clear();
    }

    return { entries, total, truncated };
  }

  clearTab(tabId) {
    const state = this._tabs.get(Number(tabId));
    if (!state) return;
    state.console = [];
    state.network = [];
    state.networkByReqId.clear();
  }

  deleteTab(tabId) {
    this._tabs.delete(Number(tabId));
  }

  clearAll() {
    this._tabs.clear();
  }
}
