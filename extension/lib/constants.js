/**
 * extension/lib/constants.js - Shared constants and pure helper functions
 * for PW Browser Bridge MV3 Service Worker modules.
 */

export const HOST_NAME = "io.mingmxren.pw_chrome";
export const STORAGE_KEY_INSTANCE = "pwChromeInstanceId";
export const STORAGE_KEY_PROBE = "pwChromeProbe";
export const STORAGE_KEY_PAUSED = "pwChromePaused";
export const SESSION_KEY_STATE = "pwChromeSessionState";

export const ALARM_SWEEP = "pw-chrome-ttl-sweep";
export const ALARM_NEXT = "pw-chrome-next-expire";
export const ALARM_RECONNECT = "pw-chrome-reconnect";

export const DEFAULT_TEMP_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_KEEP_TTL_MS = 30 * 60 * 1000;
export const EXTEND_STEP_MS = 15 * 60 * 1000;
export const MAX_TRANSIENT_RECONNECTS = 6;
export const ALARM_COALESCE_WINDOW_MS = 5000;
export const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;
export const SPURIOUS_DETACH_DELAY_MS = 150;
export const SPURIOUS_DETACH_RATE_LIMIT_MS = 3000;
export const SPURIOUS_DETACH_HINT =
  "Tab debugger detached repeatedly — often caused by another Chrome extension injecting frames or custom-scheme iframes.";
export const REMOVED_TAB_TTL_MS = 5000;
export const WINDOW_OPEN_CORRELATION_TTL_MS = 2000;
export const CHUNK_TTL_MS = 60_000;
export const MAX_INCOMING_CHUNK_BYTES = 64 * 1024 * 1024;
export const MAX_CHUNKS_PER_MESSAGE = 4096;

export const RESTRICTED_PROTOCOLS = new Set([
  "chrome:",
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "chrome-native:",
  "chrome-error:",
  "chrome-distiller:",
  "edge:",
  "devtools:",
  "view-source:",
  "isolated-app:",
]);

export const GROUP_COLORS = new Set([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
]);

export const VALID_MODES = new Set(["temp-group", "keep-open", "existing-tab"]);

export function isDebuggableUrl(url) {
  if (!url) return true;
  const s = String(url).trim();
  if (!s) return true;
  const low = s.toLowerCase();
  for (const proto of RESTRICTED_PROTOCOLS) {
    if (low.startsWith(proto)) return false;
  }
  if (low.startsWith("http://") || low.startsWith("https://")) {
    let host = "";
    let pathname = "/";
    if (typeof URL === "function") {
      try {
        const parsed = new URL(s);
        host = parsed.hostname.toLowerCase();
        pathname = parsed.pathname.toLowerCase();
      } catch {}
    } else {
      const m = low.match(/^https?:\/\/([^/?#]+)(\/[^?#]*)?/);
      if (m) {
        host = m[1].replace(/:\d+$/, "");
        pathname = m[2] || "/";
      }
    }
    if (host === "chromewebstore.google.com") return false;
    if (host === "chrome.google.com" && (pathname === "/webstore" || pathname.startsWith("/webstore/"))) {
      return false;
    }
    if (host === "microsoftedge.microsoft.com" && (pathname === "/addons" || pathname.startsWith("/addons/"))) {
      return false;
    }
  }
  return true;
}

export function isNewTabOrRestrictedUrl(url) {
  const s = String(url || "").trim();
  if (!s) return false;
  const low = s.toLowerCase();
  if (!isDebuggableUrl(low)) return true;
  if (low.startsWith("about:")) {
    return low !== "about:blank" && low !== "about:srcdoc";
  }
  return (
    low.startsWith("brave:") ||
    low.startsWith("vivaldi:") ||
    low.startsWith("opera:") ||
    low.startsWith("arc:")
  );
}

export function normalizeMode(raw, fallback = "temp-group") {
  const s = String(raw || "").trim().toLowerCase();
  if (VALID_MODES.has(s)) return s;
  if (s === "bridge-tab") return "existing-tab";
  return fallback;
}

export function defaultTtlForMode(mode) {
  return mode === "temp-group" ? DEFAULT_TEMP_TTL_MS : DEFAULT_KEEP_TTL_MS;
}

export function parseOptionalFiniteNumber(val) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function isHostMissingError(msg) {
  return /not found|forbidden|not specified/i.test(String(msg || ""));
}

export function parseCdpError(err) {
  const raw = err?.message || String(err);
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.message === "string") {
      return { code: parsed.code, message: parsed.message };
    }
  } catch {}
  return { message: raw };
}

export function decodeBase64Utf8(b64) {
  if (typeof atob === "function" && typeof Uint8Array === "function" && typeof TextDecoder === "function") {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  }
  // Minimal fallback for environments without TextDecoder (e.g., restricted sandboxes).
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const bytes = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c1 = alphabet.indexOf(clean[i]);
    const c2 = alphabet.indexOf(clean[i + 1]);
    const c3 = clean[i + 2] === "=" ? -1 : alphabet.indexOf(clean[i + 2]);
    const c4 = clean[i + 3] === "=" ? -1 : alphabet.indexOf(clean[i + 3]);
    if (c1 < 0 || c2 < 0) break;
    bytes.push((c1 << 2) | (c2 >> 4));
    if (c3 >= 0) bytes.push(((c2 & 15) << 4) | (c3 >> 2));
    if (c4 >= 0) bytes.push(((c3 & 3) << 6) | c4);
  }
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if (b0 < 0xe0 && i < bytes.length) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
    } else if (b0 < 0xf0 && i + 1 < bytes.length) {
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
    } else if (i + 2 < bytes.length) {
      const cp =
        (((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)) -
        0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

export async function retryOnTabDrag(action, setTimeoutFn = globalThis.setTimeout) {
  for (const delay of [100, 200, 400, 800]) {
    try {
      return await action();
    } catch (err) {
      if (!String(err?.message || "").includes("user may be dragging a tab")) throw err;
      await new Promise((r) => setTimeoutFn(r, delay));
    }
  }
  return await action();
}

export function setTabBadge(chromeApi, tabId, active) {
  const action = chromeApi?.action;
  if (!action || typeof action.setBadgeText !== "function") return;
  const ops = active
    ? [
        action.setBadgeText({ tabId, text: "●" }),
        action.setBadgeBackgroundColor?.({ tabId, color: "#2563EB" }),
        action.setBadgeTextColor?.({ tabId, color: "#FFFFFF" }),
      ].filter(Boolean)
    : [action.setBadgeText({ tabId, text: "" })];
  Promise.all(ops).catch(() => {});
}
