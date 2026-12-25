#!/usr/bin/env node
/**
 * native-host.mjs - Chrome Native Messaging Host & Per-Profile Single-Tab CDP Relay for pw-chrome.
 *
 * Spawned directly by Chrome via Native Messaging (stdin/stdout length-prefixed JSON pipe).
 * IMPORTANT: stdout is strictly reserved for the Native Messaging binary framing protocol.
 * Never write logs to process.stdout in daemon mode.
 *
 * Exposes two local interfaces per connected Chrome profile:
 *   1. Private 0600 Unix domain socket (control plane): /status, /sessions, /tabs, /focus, /close,
 *      /new, /proxy-url, /session-policy, /session-close, /bind.
 *   2. Loopback token-authenticated single-tab CDP WebSocket proxy (127.0.0.1:<port>) that
 *      translates standard CDP for `@playwright/cli --cdp=...` into per-tab extension
 *      `chrome.debugger` commands without waking other tabs or prompting Chrome dialogs.
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  SUPPORTED_BROWSERS,
  defaultDataDir,
  defaultStateDir,
  expandTilde,
  formatTable,
  isExecutedDirectly,
  nativeMessagingManifestPath as resolveManifestPath,
  sanitizeKey,
  shellQuote,
  writeFileAtomic,
} from "./lib/browsers.mjs";
import {
  ChunkBuffer,
  filterPages,
  isDebuggableUrl,
  resolveSingleTarget,
  stripUrlQuery,
  unixRequest,
  wsAcceptUpgrade,
} from "./lib/ipc.mjs";
import {
  defaultBridgeTabSessionName,
  isProtectedTabMode,
  normalizeSessionMode,
} from "./lib/session.mjs";

export { defaultDataDir, defaultStateDir };

export const BRIDGE_HOST_NAME = "io.mingmxren.pw_chrome";
export const BRIDGE_EXT_ID = "fenjhgogkgnknjekldebkpnfigceebkf";
// Official Chrome Web Store Extension ID for PW Browser Bridge (authorized alongside unpacked dev ID).
export const BRIDGE_CWS_EXT_ID = "pnodennfpmfbcaehhnahdhaclfbpngpi";
export const BRIDGE_CWS_STORE_URL = `https://chromewebstore.google.com/detail/${BRIDGE_CWS_EXT_ID}`;
export const BRIDGE_GITHUB_URL = "https://github.com/mingmxren/pw-chrome";
export const BRIDGE_RELEASES_URL = "https://github.com/mingmxren/pw-chrome/releases";
const NATIVE_LAUNCHER_MARKER = "# pw-chrome-native-host-v1";

// Chrome Native Messaging caps Host -> Extension messages at 1 MiB (1,048,576 bytes).
// Slice raw UTF-8 bytes at 450,000 bytes (exact multiple of 3 -> 600,000 pure-ASCII base64 chars,
// zero padding on intermediate chunks, zero JSON-escaping bloat, always strictly under 1 MiB).
const HOST_CHUNK_THRESHOLD_BYTES = 850_000;
const HOST_RAW_CHUNK_BYTES = 450_000;
const MAX_NATIVE_MESSAGE_BYTES = 64 * 1024 * 1024;
const MAX_CONTROL_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WAL_PROBE_FILE_BYTES = 4 * 1024 * 1024;

const GRANT_TOKEN_RE = /^[0-9a-f]{64}$/;
const GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_GRANTS = 512;
const CLAIMED_DOWNLOAD_TTL_MS = 5 * 60 * 1000;
const DOWNLOAD_IPC_SLACK_MS = 250;
const MAX_CHROME_DOWNLOADS = 256;
const DEFAULT_SOCKET_WATCH_INTERVAL_MS = 15_000;

export const ALWAYS_BLOCKED_CDP_METHODS = new Set([
  "Target.exposeDevToolsProtocol",
]);

export const BROWSER_STATE_MUTATION_CDP_METHODS = new Set([
  "Storage.clearCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  "Browser.resetPermissions",
]);

export const UNSUPPORTED_BROWSER_CDP_METHODS = new Set([
  "Target.createBrowserContext",
  "Target.attachToBrowserTarget",
]);

export const PIPELINE_BARRIER_BYPASS_METHODS = new Set([
  "Page.handleJavaScriptDialog",
  "Fetch.continueRequest",
  "Fetch.fulfillRequest",
  "Fetch.failRequest",
  "Fetch.continueWithAuth",
  "Fetch.continueResponse",
  "Debugger.resume",
  "Debugger.stepOver",
  "Debugger.stepInto",
  "Debugger.stepOut",
  "Network.continueInterceptedRequest",
]);

export function checkCdpMethodPolicy(method, { allowBrowserStateMutation = false, isRootSession = false } = {}) {
  const m = String(method || "");
  if (ALWAYS_BLOCKED_CDP_METHODS.has(m)) {
    return {
      allowed: false,
      cdpError: {
        code: -32601,
        message: `CDP method ${m} is blocked by pw-chrome security policy`,
      },
    };
  }
  if (BROWSER_STATE_MUTATION_CDP_METHODS.has(m) && !allowBrowserStateMutation) {
    return {
      allowed: false,
      cdpError: {
        code: -32601,
        message: `CDP method ${m} is blocked by pw-chrome profile-safety policy (pass --allow-browser-state-mutation to override)`,
      },
    };
  }
  if (UNSUPPORTED_BROWSER_CDP_METHODS.has(m)) {
    return {
      allowed: false,
      cdpError: {
        code: -32601,
        message: `${m} is not supported in single-tab bridge proxy`,
      },
    };
  }
  return { allowed: true };
}

function defaultFallbackUserAgent() {
  if (process.platform === "darwin") {
    return "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
  }
  if (process.platform === "win32") {
    return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
  }
  return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
}

export function parseBrowserVersionInfo(rawUserAgent = "") {
  const ua = String(rawUserAgent || "").trim();
  const edgeMatch = /\bEdg\/(\d+(?:\.\d+)*)/.exec(ua);
  const chromeMatch = edgeMatch ? null : /\bChrome\/(\d+(?:\.\d+)*)/.exec(ua);
  const product = edgeMatch
    ? `Edg/${edgeMatch[1]}`
    : chromeMatch
      ? `Chrome/${chromeMatch[1]}`
      : "Chrome/130.0.0.0";
  return {
    protocolVersion: "1.3",
    product,
    userAgent: ua || defaultFallbackUserAgent(),
  };
}

function hasNonEmptyOriginHeader(req) {
  const raw = req?.headers?.origin;
  if (Array.isArray(raw)) return raw.some((v) => String(v || "").trim() !== "");
  return typeof raw === "string" && raw.trim() !== "";
}

function ensurePrivateDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`refusing unsafe bridge directory (symlink or non-directory): ${dirPath}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`refusing bridge directory owned by uid ${st.uid}: ${dirPath}`);
  }
  if ((st.mode & 0o077) !== 0) {
    fs.chmodSync(dirPath, 0o700);
  }
}

const SCRIPT_PATH = fs.realpathSync(fileURLToPath(import.meta.url));
// Only exists inside a full git clone of mingmxren/pw-chrome (not bundled inside skills/pw-chrome/).
const EXTENSION_REPO_DIR = path.resolve(path.dirname(SCRIPT_PATH), "..", "..", "..", "extension");

export function knownBridgeExtIds(extraIds = [], env = process.env) {
  const fromEnv = String(env.PW_CHROME_EXTRA_EXT_IDS || "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const all = [
    BRIDGE_CWS_EXT_ID,
    BRIDGE_EXT_ID,
    ...fromEnv,
    ...(Array.isArray(extraIds) ? extraIds : []),
  ]
    .map((s) => String(s || "").trim())
    .filter(Boolean);
  return [...new Set(all)];
}

export function nativeMessagingManifestPath(browser = "chrome", env = process.env) {
  return resolveManifestPath(browser, BRIDGE_HOST_NAME, env);
}

function parseOptionalFiniteNumber(val) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Chrome Native Messaging Binary Framing (4-byte LE uint32 + UTF-8 JSON)
// ---------------------------------------------------------------------------

export function encodeNativeMessage(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const out = Buffer.allocUnsafe(4 + payload.length);
  out.writeUInt32LE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

export class NativeMessageDecoder extends EventEmitter {
  constructor() {
    super();
    this._buf = new ChunkBuffer();
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this._buf.push(chunk);
    while (this._buf.length >= 4) {
      const len = this._buf.peekBytes(4).readUInt32LE(0);
      if (len === 0 || len > MAX_NATIVE_MESSAGE_BYTES) {
        this._buf.clear();
        const err = new Error(`invalid native message length: ${len}`);
        err.code = "ERR_NATIVE_FRAMING";
        err.fatal = true;
        this.emit("error", err);
        return;
      }
      if (this._buf.length < 4 + len) return;
      const frame = this._buf.consume(4 + len);
      const body = frame.subarray(4).toString("utf8");
      try {
        this.emit("message", JSON.parse(body));
      } catch (err) {
        this.emit("error", err);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Path, Bridge Socket & Chrome Profile Discovery
// ---------------------------------------------------------------------------

function windowsRegistryKeyForBrowser(browser = "chrome") {
  const b = String(browser || "chrome").toLowerCase();
  if (b.startsWith("msedge")) {
    return `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${BRIDGE_HOST_NAME}`;
  }
  return `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${BRIDGE_HOST_NAME}`;
}

export function bridgePaths(stateDir, key) {
  const dir = path.join(stateDir, "bridges");
  const safe = sanitizeKey(key, "default");
  let socketPath = path.join(dir, `${safe}.sock`);
  if (process.platform !== "win32" && Buffer.byteLength(socketPath, "utf8") >= 96) {
    const uid = typeof process.getuid === "function" ? process.getuid() : "u";
    const hash = crypto
      .createHash("sha256")
      .update(`bridge\0${stateDir}\0${safe}`)
      .digest("hex")
      .slice(0, 16);
    const shortDir = path.join(os.tmpdir(), `pwcb-${uid}`);
    ensurePrivateDirSync(shortDir);
    socketPath = path.join(shortDir, `${hash}.sock`);
  }
  return {
    dir,
    socketPath,
    metaPath: path.join(dir, `${safe}.json`),
    logPath: path.join(dir, "native-host.log"),
  };
}

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function isBridgeExtInstalledInProfile(profilePath, extIds = knownBridgeExtIds()) {
  const ids = Array.isArray(extIds) && extIds.length > 0 ? extIds : knownBridgeExtIds();
  const prefState = new Map();
  // Inspect Preferences / Secure Preferences FIRST so explicitly disabled extensions (state === 0)
  // are never mistaken for installed-and-active simply because Extensions/<id> remains on disk.
  for (const prefName of ["Preferences", "Secure Preferences"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(profilePath, prefName), "utf8"));
      const settings = parsed?.extensions?.settings;
      if (!settings || typeof settings !== "object") continue;
      for (const id of ids) {
        const rec = settings[id];
        if (rec && typeof rec === "object" && Object.keys(rec).length > 0) {
          prefState.set(id, rec.state === 0 ? "disabled" : "enabled");
        }
      }
    } catch {}
  }
  for (const id of ids) {
    if (prefState.get(id) === "enabled") return true;
  }
  for (const id of ids) {
    if (prefState.get(id) === "disabled") continue;
    if (fs.existsSync(path.join(profilePath, "Extensions", id))) return true;
  }
  return false;
}

function readLocalStateInfoCache(userDataDir) {
  try {
    const localState = JSON.parse(fs.readFileSync(path.join(userDataDir, "Local State"), "utf8"));
    const cache = localState?.profile?.info_cache;
    return cache && typeof cache === "object" ? cache : {};
  } catch {
    return {};
  }
}

function listCandidateProfileDirs(userDataDir, infoCache = null, onError = null) {
  const cache = infoCache || readLocalStateInfoCache(userDataDir);
  let entries = [];
  try {
    entries = fs.readdirSync(userDataDir);
  } catch (err) {
    onError?.(`readdir(${userDataDir}): ${err.code || err.message}`);
    return [];
  }
  const entrySet = new Set(entries);
  const dirSet = new Set();
  for (const key of Object.keys(cache)) {
    if (entrySet.has(key)) dirSet.add(key);
  }
  for (const e of entries) {
    if (e === "Default" || /^Profile \d+$/.test(e)) dirSet.add(e);
  }
  const dirs = [...dirSet];
  dirs.sort((a, b) => {
    if (a === "Default") return -1;
    if (b === "Default") return 1;
    const aProf = /^Profile (\d+)$/.exec(a);
    const bProf = /^Profile (\d+)$/.exec(b);
    if (aProf && bProf) return Number.parseInt(aProf[1], 10) - Number.parseInt(bProf[1], 10);
    if (aProf) return -1;
    if (bProf) return 1;
    return a.localeCompare(b);
  });
  return dirs;
}

export function findProfileDirByStorageProbe(userDataDir, extIds, needles, onError = null) {
  const validNeedles = (Array.isArray(needles) ? needles : [needles])
    .map((s) => String(s || "").trim())
    .filter((s) => s.length >= 8)
    .map((s) => Buffer.from(s, "utf8"));
  if (!userDataDir || validNeedles.length === 0) return "";

  const dirs = listCandidateProfileDirs(userDataDir, null, onError);
  const ids = Array.isArray(extIds) && extIds.length > 0 ? extIds : knownBridgeExtIds();

  for (const dir of dirs) {
    for (const extId of ids) {
      const storageDir = path.join(userDataDir, dir, "Local Extension Settings", extId);
      let files = [];
      try {
        files = fs.readdirSync(storageDir);
      } catch {
        continue;
      }
      // Prefer uncompressed LevelDB WAL (.log) first, then .ldb tables.
      files.sort((a, b) => {
        const aLog = a.endsWith(".log") ? 0 : 1;
        const bLog = b.endsWith(".log") ? 0 : 1;
        return aLog - bLog || b.localeCompare(a);
      });
      for (const file of files) {
        if (!file.endsWith(".log") && !file.endsWith(".ldb")) continue;
        const full = path.join(storageDir, file);
        try {
          const st = fs.statSync(full);
          if (!st.isFile() || st.size > MAX_WAL_PROBE_FILE_BYTES) continue;
          const buf = fs.readFileSync(full);
          for (const needle of validNeedles) {
            if (buf.includes(needle)) return dir;
          }
        } catch (err) {
          onError?.(`readFile(${file}): ${err.code || err.message}`);
        }
      }
    }
  }
  return "";
}

export function readChromeProfileInfos(userDataDir, extIds = knownBridgeExtIds(), onError = null) {
  if (!userDataDir || !fs.existsSync(userDataDir)) return [];
  const infoCache = readLocalStateInfoCache(userDataDir);
  const dirs = listCandidateProfileDirs(userDataDir, infoCache, onError);
  return dirs.map((dir) => {
    const info = infoCache[dir] || {};
    const name = String(info.name || info.gaia_name || dir).trim() || dir;
    return {
      dir,
      name,
      bridgeInstalled: isBridgeExtInstalledInProfile(path.join(userDataDir, dir), extIds),
    };
  });
}

function resolveProfileBindingFromDisk({ userDataDir, extIds, needles, onError = null }) {
  if (!userDataDir) return null;
  const probedDir = findProfileDirByStorageProbe(userDataDir, extIds, needles, onError);
  if (!probedDir) return null;
  const profiles = readChromeProfileInfos(userDataDir, extIds, onError);
  const match = profiles.find((p) => p.dir.toLowerCase() === probedDir.toLowerCase());
  return {
    profileDir: match ? match.dir : probedDir,
    profileName: match ? match.name : probedDir,
  };
}

export function installedAllowedExtIds(dataDir = defaultDataDir()) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dataDir, "bridge-install.json"), "utf8"));
    return (meta?.allowedOrigins || [])
      .map((o) => {
        const m = String(o).match(/^chrome-extension:\/\/([a-p]{32})\/?$/i);
        return m ? m[1] : "";
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Tab Normalization & Table Formatting
// ---------------------------------------------------------------------------

function normalizeExtensionTab(raw, index, keepQuery = false) {
  const tabId = Number(raw.tabId);
  const rawUrl = String(raw.url || "");
  const contextId =
    raw.groupTitle ? String(raw.groupTitle) : raw.windowId != null ? String(raw.windowId) : "default";
  return {
    index,
    tabId,
    targetId: String(tabId),
    shortId: String(tabId),
    windowId: raw.windowId ?? null,
    active: Boolean(raw.active),
    discarded: Boolean(raw.discarded),
    groupId: raw.groupId ?? null,
    groupTitle: String(raw.groupTitle || ""),
    groupColor: String(raw.groupColor || ""),
    contextId,
    title: String(raw.title || "").trim(),
    url: stripUrlQuery(rawUrl, keepQuery),
    rawUrl,
    attached: Boolean(raw.attached),
    ownedBySession: String(raw.ownedBySession || ""),
  };
}

export function formatBridgeTabTable(tabs) {
  const rows = [
    ["IDX", "TAB", "GROUP", "STATE", "TITLE", "URL"],
    ...tabs.map((t) => {
      const flags = [];
      if (t.active) flags.push("active");
      if (t.attached) flags.push("dbg");
      if (t.discarded) flags.push("sleep");
      return [
        String(t.index),
        String(t.tabId),
        t.groupTitle ? String(t.groupTitle).slice(0, 16) : "-",
        flags.join(",") || "-",
        String(t.title || "").replace(/[\r\n\t]+/g, " ").slice(0, 44) || "(untitled)",
        String(t.url || "").replace(/[\r\n\t]+/g, " "),
      ];
    }),
  ];
  return formatTable(rows);
}

// ---------------------------------------------------------------------------
// TabAttachmentRegistry (Per-Tab State Machine & Leak-Free Refcounting)
// ---------------------------------------------------------------------------

export class TabAttachmentRegistry {
  constructor({ requestExtension }) {
    this._requestExtension = requestExtension;
    // tabId -> { state: "attaching"|"attached"|"detaching", clients: Set, targetInfo, inflight }
    this._tabs = new Map();
  }

  get attachedCount() {
    let n = 0;
    for (const rec of this._tabs.values()) {
      if (rec.state === "attached") n++;
    }
    return n;
  }

  clientsForTab(tabId) {
    const rec = this._tabs.get(Number(tabId));
    return rec ? [...rec.clients] : [];
  }

  async acquire(tabId, client, { session = "", waitForCommit = false } = {}) {
    const id = Number(tabId);
    let rec = this._tabs.get(id);

    // If a prior detach is still in-flight, wait for it to finish before re-attaching.
    while (rec && rec.state === "detaching") {
      await rec.inflight?.catch(() => {});
      rec = this._tabs.get(id);
    }

    if (rec && rec.state === "attached") {
      rec.clients.add(client);
      return { tabId: id, targetInfo: rec.targetInfo };
    }

    if (rec && rec.state === "attaching") {
      rec.clients.add(client);
      try {
        return await rec.inflight;
      } catch (err) {
        rec.clients.delete(client);
        throw err;
      }
    }

    const entry = {
      state: "attaching",
      clients: new Set([client]),
      targetInfo: null,
      inflight: null,
    };
    this._tabs.set(id, entry);

    entry.inflight = (async () => {
      try {
        const res = await this._requestExtension("cdp.attach", {
          tabId: id,
          session: session || "",
          waitForCommit: Boolean(waitForCommit),
        });
        const targetInfo = res?.targetInfo || {
          targetId: `tab-${id}`,
          type: "page",
          title: "",
          url: "",
          attached: true,
          browserContextId: "default",
        };
        if (this._tabs.get(id) === entry && entry.state === "attaching") {
          entry.targetInfo = targetInfo;
          entry.state = "attached";
          entry.inflight = null;
        }
        return { tabId: id, targetInfo };
      } catch (err) {
        if (this._tabs.get(id) === entry && entry.state === "attaching") {
          this._tabs.delete(id);
        }
        throw err;
      }
    })();

    return await entry.inflight;
  }

  async release(tabId, client, { skipRemoteDetach = false } = {}) {
    const id = Number(tabId);
    const rec = this._tabs.get(id);
    if (!rec) return;
    rec.clients.delete(client);
    if (rec.clients.size > 0) return;

    if (rec.state === "detaching") {
      await rec.inflight?.catch(() => {});
      return;
    }

    const wasAttaching = rec.state === "attaching";
    const wasAttached = rec.state === "attached";
    const pendingAttach = wasAttaching ? rec.inflight : null;
    rec.state = "detaching";

    const detachJob = (async () => {
      let attachSucceeded = wasAttached;
      if (wasAttaching && pendingAttach) {
        try {
          await pendingAttach;
          attachSucceeded = true;
        } catch {
          // Attach itself failed and never attached remotely -> skip remote cdp.detach.
          attachSucceeded = false;
        }
      }
      if (attachSucceeded && !skipRemoteDetach && this._tabs.get(id) === rec) {
        await this._requestExtension("cdp.detach", { tabId: id }).catch(() => {});
      }
    })().finally(() => {
      if (this._tabs.get(id) === rec) this._tabs.delete(id);
    });
    rec.inflight = detachJob;
    await detachJob;
  }

  async releaseAllForClient(client, { skipRemoteDetachIds = new Set() } = {}) {
    const owned = [];
    for (const [tid, rec] of this._tabs.entries()) {
      if (rec.clients.has(client)) owned.push(tid);
    }
    for (const tid of owned) {
      await this.release(tid, client, { skipRemoteDetach: skipRemoteDetachIds.has(tid) }).catch(() => {});
    }
  }

  handleExternalDetach(tabId, reason) {
    const id = Number(tabId);
    const rec = this._tabs.get(id);
    if (!rec) return [];
    const clients = [...rec.clients];
    this._tabs.delete(id);
    for (const client of clients) {
      client.handleExtensionDetached(id, reason);
    }
    return clients;
  }
}

// ---------------------------------------------------------------------------
// CdpSessionPipeline (Per-Session Barrier Ordering Without Blocking Re-Entrancy)
// ---------------------------------------------------------------------------

/**
 * Coordinates CDP command ordering per sessionId:
 *   - Page.getFrameTree acts as a chainable barrier so concurrent CRPage._initialize commands
 *     (Log.enable, Page.setLifecycleEventsEnabled, Runtime.enable, Target.setAutoAttach, etc.)
 *     execute strictly AFTER Page.getFrameTree's reply has been written and yielded.
 *   - Regular commands (Runtime.evaluate, Page.handleJavaScriptDialog, Fetch.*, Debugger.*)
 *     remain fully re-entrant once no barrier is in-flight, avoiding CDP deadlocks.
 */
export class CdpSessionPipeline {
  constructor() {
    // sessionId -> { promise: Promise<void>, release: () => void, prev: object | null }
    this._barriers = new Map();
  }

  async run(sessionId, method, executeAndReply) {
    // Unblock commands (JS dialogs, Fetch interception, Debugger resume) MUST bypass any active
    // Page.getFrameTree barrier to avoid deadlocking a paused renderer.
    if (PIPELINE_BARRIER_BYPASS_METHODS.has(method)) {
      return await executeAndReply();
    }

    if (method !== "Page.getFrameTree") {
      const barrier = this._barriers.get(sessionId);
      if (barrier) {
        await barrier.promise.catch(() => {});
        await new Promise((r) => setImmediate(r));
      }
      return await executeAndReply();
    }

    const prevBarrier = this._barriers.get(sessionId) || null;
    let released = false;
    let resolveBarrier;
    const promise = new Promise((r) => {
      resolveBarrier = r;
    });
    const release = () => {
      if (released) return;
      released = true;
      resolveBarrier();
    };
    const myBarrier = { promise, release, prev: prevBarrier };
    this._barriers.set(sessionId, myBarrier);

    try {
      if (prevBarrier) {
        await prevBarrier.promise.catch(() => {});
      }
      return await executeAndReply();
    } finally {
      release();
      if (this._barriers.get(sessionId) === myBarrier) {
        this._barriers.delete(sessionId);
      }
    }
  }

  clearSession(sessionId) {
    const tail = this._barriers.get(sessionId);
    if (!tail) return;
    this._barriers.delete(sessionId);
    for (let cur = tail; cur; cur = cur.prev) {
      cur.release();
    }
  }

  clearAll() {
    for (const tail of this._barriers.values()) {
      for (let cur = tail; cur; cur = cur.prev) {
        cur.release();
      }
    }
    this._barriers.clear();
  }
}

// ---------------------------------------------------------------------------
// Download Helpers & Safe DownloadStager
// ---------------------------------------------------------------------------

export function resolveProfileDownloadDir(userDataDir, profileDir) {
  const fallback = path.join(os.homedir(), "Downloads");
  if (!userDataDir || !profileDir) return fallback;
  try {
    const prefsPath = path.join(userDataDir, profileDir, "Preferences");
    const prefs = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
    const configured = prefs?.download?.default_directory;
    if (typeof configured === "string" && configured.trim()) {
      return configured.trim();
    }
  } catch {}
  return fallback;
}

function isTempDownloadName(name) {
  const low = String(name || "").toLowerCase();
  return low.endsWith(".crdownload") || low.endsWith(".tmp") || low.endsWith(".part") || low.startsWith(".");
}

function matchesSuggestedOrDedup(name, suggestedFilename) {
  if (!suggestedFilename) return false;
  const target = path.basename(String(suggestedFilename));
  if (name === target) return true;
  // Chrome deduplicates collisions by inserting " (N)" before the extension (e.g. "a (1).txt", "a (1).tar.gz").
  const m = String(name).match(/^(.*) \(\d+\)(.*)$/);
  return Boolean(m && `${m[1]}${m[2]}` === target);
}

function chromeDedupIndex(name, suggestedFilename) {
  if (!suggestedFilename) return 0;
  const target = path.basename(String(suggestedFilename));
  if (name === target) return 0;
  const m = String(name).match(/^(.*) \((\d+)\)(.*)$/);
  if (m && `${m[1]}${m[3]}` === target) return Number.parseInt(m[2], 10);
  return -1;
}

function hasActiveTempDownloadFor(dir, entries, suggestedFilename, minMtimeMs = 0) {
  const recencyCutoff = minMtimeMs > 0 ? minMtimeMs : Date.now() - 60_000;
  for (const name of entries) {
    const low = String(name || "").toLowerCase();
    let isMatchingTemp = false;

    if (low.endsWith(".crdownload")) {
      const stripped = name.slice(0, -".crdownload".length);
      if (
        !suggestedFilename ||
        matchesSuggestedOrDedup(stripped, suggestedFilename) ||
        /^unconfirmed \d+$/i.test(stripped)
      ) {
        isMatchingTemp = true;
      }
    } else if (
      low.startsWith(".com.google.chrome.") ||
      low.startsWith(".org.chromium.chromium.") ||
      low.startsWith(".com.microsoft.edge")
    ) {
      isMatchingTemp = true;
    }

    if (!isMatchingTemp) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (st.isSymbolicLink() || !st.isFile()) continue;
      // Require recency on ALL matching temp files (including exact-stem .crdownload) so an
      // abandoned .crdownload from an earlier failed download can never permanently block staging.
      if (st.mtimeMs >= recencyCutoff) return true;
    } catch {}
  }
  return false;
}

function isMatchedPreExisting(info, preExisting) {
  if (!preExisting) return false;
  if (preExisting instanceof Set) return preExisting.has(info.name);
  if (preExisting instanceof Map) {
    const base = preExisting.get(info.name);
    if (!base) return false;
    if (typeof base !== "object") return true;
    return (
      base.ino === info.ino &&
      base.size === info.size &&
      Math.abs(Number(base.mtimeMs) - info.mtimeMs) < 1
    );
  }
  return false;
}

export function findCompletedDownloadFile(
  dir,
  {
    preExisting = new Set(),
    claimedPaths = new Set(),
    suggestedFilename = "",
    expectedBytes = 0,
    minMtimeMs = 0,
    throwOnReadError = false,
  } = {}
) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (throwOnReadError) throw err;
    return null;
  }

  // Defer while Chrome still has an in-progress .crdownload or intermediate staging file for this
  // download so we wait for Chrome's atomic rename instead of grabbing an older sibling file.
  if (hasActiveTempDownloadFor(dir, entries, suggestedFilename, minMtimeMs)) {
    return null;
  }

  const statOf = (name) => {
    try {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      return !st.isSymbolicLink() && st.isFile()
        ? { name, full, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs }
        : null;
    } catch {
      return null;
    }
  };

  const candidates = [];
  for (const name of entries) {
    if (isTempDownloadName(name)) continue;
    if (preExisting instanceof Set && preExisting.has(name)) continue;
    if (claimedPaths.has(path.join(dir, name))) continue;
    const info = statOf(name);
    if (!info) continue;
    if (isMatchedPreExisting(info, preExisting)) continue;
    candidates.push(info);
  }
  if (candidates.length === 0) return null;

  // Priority 1: exact suggestedFilename or Chrome's "stem (N).ext" dedup variant within window.
  // Rank by exact expectedBytes match first, then newest mtimeMs, then highest Chrome dedup counter (N).
  const named = candidates.filter(
    (info) => matchesSuggestedOrDedup(info.name, suggestedFilename) && (!minMtimeMs || info.mtimeMs >= minMtimeMs)
  );
  if (named.length > 0) {
    named.sort((a, b) => {
      if (expectedBytes > 0) {
        const aExact = a.size === expectedBytes ? 1 : 0;
        const bExact = b.size === expectedBytes ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
      }
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return chromeDedupIndex(b.name, suggestedFilename) - chromeDedupIndex(a.name, suggestedFilename);
    });
    return named[0].full;
  }

  // Priority 2: when Chrome sanitized characters in suggestedFilename, match a unique file written
  // within the download window with positive exact byte-size match (never touches older or zero-byte files).
  if (expectedBytes > 0) {
    const sized = candidates.filter(
      (info) => info.size === expectedBytes && (!minMtimeMs || info.mtimeMs >= minMtimeMs)
    );
    if (sized.length === 1) {
      return sized[0].full;
    }
  }
  return null;
}

function moveFileSync(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    fs.copyFileSync(src, dst);
    fs.unlinkSync(src);
  }
}

function isSafeArtifactLeaf(name) {
  const s = String(name || "");
  return Boolean(s) && s !== "." && s !== ".." && !s.includes("/") && !s.includes("\\");
}

const NATIVE_HOST_SELF_PATH = fileURLToPath(import.meta.url);

function runDownloadWorkerOutOfProcess(subcommand, spec, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [NATIVE_HOST_SELF_PATH, subcommand], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish({ ok: false, timedOut: true, error: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => finish({ ok: false, error: err?.message || String(err) }));
    child.on("close", (code) => {
      if (code === 0 && stdout.trim()) {
        try {
          finish(JSON.parse(stdout.trim()));
          return;
        } catch {}
      }
      finish({ ok: false, error: (stderr || stdout || `exit ${code}`).trim() });
    });
    try {
      child.stdin.end(JSON.stringify(spec));
    } catch (err) {
      finish({ ok: false, error: err?.message || String(err) });
    }
  });
}

function runStageWorkerOutOfProcess(spec, timeoutMs = 3000) {
  return runDownloadWorkerOutOfProcess("stage-download", spec, timeoutMs);
}

async function runSnapshotDownloadsWorker() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const spec = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const { chromeDlDir, beforeMs = 0 } = spec;
  if (!chromeDlDir) {
    process.stdout.write(JSON.stringify({ ok: false, entries: [], error: "missing chromeDlDir" }) + "\n");
    return;
  }
  let names;
  try {
    names = fs.readdirSync(chromeDlDir);
  } catch (err) {
    const msg = String(err?.message || err);
    const code = String(err?.code || "");
    process.stdout.write(
      JSON.stringify({
        ok: false,
        entries: [],
        code,
        error: code && !msg.startsWith(code) ? `${code}: ${msg}` : msg,
      }) + "\n"
    );
    return;
  }
  const cutoff = Number(beforeMs || 0);
  const entries = [];
  for (const name of names) {
    if (isTempDownloadName(name)) continue;
    try {
      const st = fs.lstatSync(path.join(chromeDlDir, name));
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (cutoff > 0) {
        const isOlderThanCutoff =
          st.mtimeMs < cutoff && !(Number.isInteger(st.mtimeMs) && st.mtimeMs === Math.floor(cutoff));
        if (!isOlderThanCutoff) continue;
      }
      entries.push({ name, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  process.stdout.write(JSON.stringify({ ok: true, entries }) + "\n");
}

async function runStageDownloadWorker() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const spec = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const {
    chromeDlDir = "",
    exactSourcePath = "",
    downloadPath = "",
    behavior = "",
    guid = "",
    suggestedFilename = "",
    expectedBytes = 0,
    minMtimeMs = 0,
    preExisting = [],
    preExistingEntries = [],
    claimedPaths = [],
  } = spec;

  if (!downloadPath || !isSafeArtifactLeaf(guid) || (!exactSourcePath && !chromeDlDir)) {
    process.stdout.write(JSON.stringify({ ok: false, error: "invalid stage spec" }) + "\n");
    return;
  }

  const claimed = new Set(Array.isArray(claimedPaths) ? claimedPaths : []);
  let found = null;

  if (exactSourcePath) {
    // Exact source path supplied by extension chrome.downloads correlation: zero directory scanning!
    for (const delayMs of [0, 30, 70, 150, 300]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (claimed.has(exactSourcePath)) break;
      try {
        const st = fs.lstatSync(exactSourcePath);
        if (!st.isSymbolicLink() && st.isFile()) {
          found = exactSourcePath;
          break;
        }
      } catch {}
    }
  } else {
    const preMap = new Map();
    if (Array.isArray(preExisting)) {
      for (const name of preExisting) {
        if (typeof name === "string" && name) preMap.set(name, true);
      }
    }
    if (Array.isArray(preExistingEntries)) {
      for (const item of preExistingEntries) {
        if (item && typeof item === "object" && item.name) {
          preMap.set(String(item.name), {
            ino: item.ino,
            size: item.size,
            mtimeMs: item.mtimeMs,
          });
        }
      }
    }
    for (const delayMs of [0, 30, 70, 150, 300, 500, 700]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      try {
        found = findCompletedDownloadFile(chromeDlDir, {
          preExisting: preMap,
          claimedPaths: claimed,
          suggestedFilename,
          expectedBytes: Number(expectedBytes || 0),
          minMtimeMs: Number(minMtimeMs || 0),
          throwOnReadError: true,
        });
      } catch (err) {
        const msg = String(err?.message || err);
        const code = String(err?.code || "");
        process.stdout.write(
          JSON.stringify({
            ok: false,
            code,
            error: `readdir(${chromeDlDir}): ${code && !msg.startsWith(code) ? `${code}: ${msg}` : msg}`,
          }) + "\n"
        );
        return;
      }
      if (found) break;
    }
  }

  if (!found) {
    process.stdout.write(JSON.stringify({ ok: false, missed: true }) + "\n");
    return;
  }

  const leaf =
    behavior === "allowAndName" ? guid : path.basename(suggestedFilename || path.basename(found));
  if (!isSafeArtifactLeaf(leaf)) {
    process.stdout.write(JSON.stringify({ ok: false, error: "unsafe artifact filename" }) + "\n");
    return;
  }
  const dst = path.join(downloadPath, leaf);
  moveFileSync(found, dst);
  process.stdout.write(JSON.stringify({ ok: true, src: found, dst, exact: Boolean(exactSourcePath) }) + "\n");
}

export class DownloadStager {
  constructor({
    getDownloadDir,
    log = () => {},
    defaultDownloadPath = "",
    claimedPaths = null,
    hasDownloadsPermission = () => false,
    getChromeDownloads = () => [],
    cancelChromeDownload = async () => ({ ok: false, supported: false }),
    denyOnTab = async () => {},
  }) {
    this._getDownloadDir = getDownloadDir;
    this._log = log;
    this._claimedPaths = claimedPaths || new Map(); // path -> claimedAtMs (pruned after 5m)
    this._hasDownloadsPermission = hasDownloadsPermission;
    this._getChromeDownloads = getChromeDownloads;
    this._cancelChromeDownload = cancelChromeDownload;
    this._denyOnTab = denyOnTab;
    this.behavior = defaultDownloadPath
      ? { behavior: "allowAndName", downloadPath: String(defaultDownloadPath) }
      : null;
    this._active = new Map(); // guid -> record
    this._claimedDownloadIds = new Set();
    this._cancelledGuids = new Map(); // guid -> timestamp
    this._pendingCancels = new Map(); // guid -> { rec, timer }
    this._completionWaiters = new Map(); // guid -> { rec, resolve, timer }
    this._baselineByDir = new Map(); // dir -> Map<name, { name, ino, size, mtimeMs }>
    this._baselinePromises = new Map(); // dir -> Promise<void>
    this._stageChain = Promise.resolve();
    this._tccCooldownUntil = 0;

    if (this._shouldStageCurrentBehavior() && !this._hasDownloadsPermission()) {
      this._scheduleBaselineRefresh();
    }
  }

  get claimedPaths() {
    this._pruneClaimedPaths();
    return new Set(this._claimedPaths.keys());
  }

  isDenied() {
    return this.behavior?.behavior === "deny";
  }

  _pruneClaimedPaths(now = Date.now()) {
    for (const [p, ts] of this._claimedPaths.entries()) {
      if (now - ts > CLAIMED_DOWNLOAD_TTL_MS) this._claimedPaths.delete(p);
    }
    for (const [g, ts] of this._cancelledGuids.entries()) {
      if (now - ts > CLAIMED_DOWNLOAD_TTL_MS) this._cancelledGuids.delete(g);
    }
  }

  _claimPath(filePath) {
    if (!filePath) return;
    const now = Date.now();
    this._pruneClaimedPaths(now);
    this._claimedPaths.set(String(filePath), now);
  }

  _activeClaimedPathsList() {
    this._pruneClaimedPaths();
    return [...this._claimedPaths.keys()];
  }

  _shouldStageCurrentBehavior() {
    const behavior = this.behavior?.behavior || "";
    const downloadPath = this.behavior?.downloadPath || "";
    return Boolean(downloadPath && (behavior === "allowAndName" || behavior === "allow"));
  }

  _scoreChromeDownloadCandidate(rec, item) {
    if (!item || !Number.isFinite(Number(item.id))) return -1;
    const id = Number(item.id);
    if (rec.chromeDownloadId !== null && rec.chromeDownloadId === id) return 1000;
    if (this._claimedDownloadIds.has(id)) return -1;
    const refTime = Number(item.startTimeMs || item.updatedAt || 0);
    if (refTime > 0 && Math.abs(refTime - rec.startedAt) > 15_000) return -1;

    let score = 0;
    const urlMatch = Boolean(rec.url && (item.url === rec.url || item.finalUrl === rec.url));
    if (urlMatch) score += 10;
    const fileMatch = Boolean(
      rec.suggestedFilename &&
        item.filename &&
        matchesSuggestedOrDedup(path.basename(item.filename), rec.suggestedFilename)
    );
    if (fileMatch) score += 8;
    if (score === 0) return -1;
    return score;
  }

  _correlateChromeDownload(rec) {
    if (!this._hasDownloadsPermission()) return null;
    const list = this._getChromeDownloads();
    if (!Array.isArray(list) || list.length === 0) return null;

    let best = null;
    let bestScore = -1;
    let bestDelta = Infinity;
    for (const item of list) {
      const score = this._scoreChromeDownloadCandidate(rec, item);
      if (score < 0) continue;
      const delta = Math.abs(Number(item.startTimeMs || item.updatedAt || rec.startedAt) - rec.startedAt);
      if (score > bestScore || (score === bestScore && delta < bestDelta)) {
        best = item;
        bestScore = score;
        bestDelta = delta;
      }
    }
    if (best) {
      rec.chromeDownloadId = Number(best.id);
      this._claimedDownloadIds.add(rec.chromeDownloadId);
      if (best.filename) rec.exactSourcePath = String(best.filename);
      if (best.state) rec.chromeDownloadState = String(best.state);
    }
    return best;
  }

  _armPendingCancel(rec) {
    if (!rec?.guid || !this._hasDownloadsPermission()) return;
    if (this._pendingCancels.has(rec.guid)) return;
    const timer = setTimeout(() => {
      this._pendingCancels.delete(rec.guid);
    }, 5000);
    timer.unref?.();
    this._pendingCancels.set(rec.guid, { rec, timer });
  }

  _clearPendingCancel(guid) {
    const entry = this._pendingCancels.get(guid);
    if (!entry) return;
    clearTimeout(entry.timer);
    this._pendingCancels.delete(guid);
  }

  _scheduleBaselineRefresh(dirOverride = "") {
    if (this._hasDownloadsPermission() || this._tccCooldownUntil > Date.now()) return null;
    const chromeDlDir = String(dirOverride || this._getDownloadDir() || "");
    if (!chromeDlDir) return null;
    // Capture high-res cutoff synchronously BEFORE spawning child so files written after
    // baseline scheduling (e.g. a fast download starting 2ms later) are never falsely marked pre-existing.
    const baselineCutoff = performance.timeOrigin + performance.now();
    const job = runDownloadWorkerOutOfProcess(
      "snapshot-downloads",
      { chromeDlDir, beforeMs: baselineCutoff },
      600
    )
      .then((res) => {
        if (res?.timedOut) {
          this._tccCooldownUntil = Date.now() + 60_000;
          return null;
        }
        if (res?.ok && Array.isArray(res.entries)) {
          const map = new Map();
          for (const item of res.entries) {
            if (item && typeof item === "object" && item.name) {
              map.set(String(item.name), item);
            }
          }
          this._baselineByDir.set(chromeDlDir, map);
          return map;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        if (this._baselinePromises.get(chromeDlDir) === job) {
          this._baselinePromises.delete(chromeDlDir);
        }
      });
    this._baselinePromises.set(chromeDlDir, job);
    return job;
  }

  configure({ behavior = "default", downloadPath = "" } = {}) {
    // Pure in-memory state update + non-blocking out-of-process baseline refresh (NEVER sync fs I/O
    // on main thread, which on macOS would freeze the Native Messaging host on a TCC prompt).
    this.behavior = {
      behavior: String(behavior || "default"),
      downloadPath: String(downloadPath || ""),
    };
    if (this._shouldStageCurrentBehavior() && !this._hasDownloadsPermission()) {
      this._scheduleBaselineRefresh();
    }
  }

  onWillBegin(params, { tabId = null } = {}) {
    const guid = String(params?.guid || "");
    if (!guid) return;
    const now = Date.now();
    this._pruneClaimedPaths(now);
    const chromeDlDir = this._getDownloadDir();
    const rec = {
      guid,
      tabId,
      url: String(params?.url || ""),
      suggestedFilename: String(params?.suggestedFilename || ""),
      chromeDlDir,
      startedAt: now,
      denied: false,
      cancelled: this._cancelledGuids.has(guid),
      chromeDownloadId: null,
      chromeDownloadState: "",
      exactSourcePath: "",
      baselineSnapshot: new Map(this._baselineByDir.get(chromeDlDir) || []),
      baselinePromise: this._baselinePromises.get(chromeDlDir) || null,
      deltaPreExisting: new Map(),
      snapshotPromise: null,
    };

    if (this._hasDownloadsPermission()) {
      this._correlateChromeDownload(rec);
    }

    if (this.isDenied() || rec.cancelled) {
      rec.denied = true;
      this._active.set(guid, rec);
      if (this.isDenied() && tabId !== null && tabId !== undefined) {
        void this._denyOnTab(tabId).catch(() => {});
      }
      if (this._hasDownloadsPermission()) {
        if (rec.chromeDownloadId !== null) {
          void this._cancelChromeDownload(rec.chromeDownloadId).catch(() => {});
        } else {
          this._armPendingCancel(rec);
        }
      }
      return;
    }

    // Pure in-memory registration so Browser.downloadWillBegin is forwarded immediately with 0 sync fs I/O.
    this._active.set(guid, rec);

    // When chrome.downloads permission is NOT granted, capture a per-download delta snapshot of any
    // files created AFTER baseline and strictly BEFORE the IPC hop window (startedAt - 250ms), so
    // files written by Chrome 1-20ms before Page.downloadWillBegin crosses IPC are NEVER marked pre-existing.
    if (!this._hasDownloadsPermission() && this._shouldStageCurrentBehavior() && this._tccCooldownUntil <= now) {
      rec.snapshotPromise = runDownloadWorkerOutOfProcess(
        "snapshot-downloads",
        {
          chromeDlDir: rec.chromeDlDir,
          suggestedFilename: rec.suggestedFilename,
          beforeMs: rec.startedAt - DOWNLOAD_IPC_SLACK_MS,
        },
        600
      )
        .then((res) => {
          if (res?.timedOut) {
            this._tccCooldownUntil = Date.now() + 60_000;
            return;
          }
          if (res?.ok && Array.isArray(res.entries)) {
            for (const item of res.entries) {
              if (item && typeof item === "object" && item.name) {
                rec.deltaPreExisting.set(String(item.name), item);
              }
            }
          }
        })
        .catch(() => {});
    }
  }

  onChromeDownloadEvent(item, _eventType = "") {
    if (!item || !Number.isFinite(Number(item.id))) return;
    const id = Number(item.id);

    // 1. Check denied / cancelled downloads awaiting chrome.downloads correlation.
    for (const [guid, pending] of [...this._pendingCancels.entries()]) {
      if (this._scoreChromeDownloadCandidate(pending.rec, item) >= 0) {
        pending.rec.chromeDownloadId = id;
        this._claimedDownloadIds.add(id);
        this._clearPendingCancel(guid);
        void this._cancelChromeDownload(id).catch(() => {});
        return;
      }
    }

    // 2. Correlate with active downloads or active completion waiters.
    const recordsToCheck = [...this._active.values()];
    for (const waiter of this._completionWaiters.values()) {
      if (!this._active.has(waiter.rec.guid)) recordsToCheck.push(waiter.rec);
    }
    for (const rec of recordsToCheck) {
      if (rec.chromeDownloadId === id || (rec.chromeDownloadId === null && this._scoreChromeDownloadCandidate(rec, item) >= 0)) {
        rec.chromeDownloadId = id;
        this._claimedDownloadIds.add(id);
        if (item.filename) rec.exactSourcePath = String(item.filename);
        if (item.state) rec.chromeDownloadState = String(item.state);

        if (rec.denied || rec.cancelled) {
          void this._cancelChromeDownload(id).catch(() => {});
          return;
        }

        const waiter = this._completionWaiters.get(rec.guid);
        if (
          waiter &&
          ((item.state === "complete" && item.filename) || item.state === "interrupted")
        ) {
          clearTimeout(waiter.timer);
          this._completionWaiters.delete(rec.guid);
          waiter.resolve(item);
        }
        return;
      }
    }
  }

  async cancel(guid) {
    const g = String(guid || "");
    if (!g) return;
    this._cancelledGuids.set(g, Date.now());
    const rec = this._active.get(g) || null;
    this._active.delete(g);

    const waiter = this._completionWaiters.get(g);
    if (waiter) {
      clearTimeout(waiter.timer);
      this._completionWaiters.delete(g);
      waiter.resolve(null);
    }

    if (rec) {
      rec.cancelled = true;
      if (this._hasDownloadsPermission()) {
        const matched = rec.chromeDownloadId !== null ? { id: rec.chromeDownloadId } : this._correlateChromeDownload(rec);
        if (matched && Number.isFinite(Number(matched.id))) {
          await this._cancelChromeDownload(Number(matched.id)).catch(() => {});
        } else {
          this._armPendingCancel(rec);
        }
      }
    }
  }

  clear() {
    this._active.clear();
    for (const entry of this._pendingCancels.values()) clearTimeout(entry.timer);
    this._pendingCancels.clear();
    for (const waiter of this._completionWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this._completionWaiters.clear();
  }

  finalizeCompleted(guid, params, isDisposed) {
    const g = String(guid || "");
    const rec = this._active.get(g) || null;
    if (g) this._active.delete(g);
    if (!rec || rec.denied || rec.cancelled || this._cancelledGuids.has(g) || this.isDenied()) {
      return Promise.resolve();
    }

    const job = this._stageChain.then(() => this._runStage(rec, params, isDisposed));
    this._stageChain = job.catch(() => {});
    return job;
  }

  _waitForChromeDownloadComplete(rec, timeoutMs = 1000) {
    const existing = this._correlateChromeDownload(rec);
    if (existing && ((existing.state === "complete" && existing.filename) || existing.state === "interrupted")) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._completionWaiters.delete(rec.guid);
        resolve(this._correlateChromeDownload(rec));
      }, timeoutMs);
      timer.unref?.();
      this._completionWaiters.set(rec.guid, { rec, resolve, timer });
    });
  }

  async _runStage(rec, params, isDisposed) {
    if (isDisposed() || rec.denied || rec.cancelled || this._cancelledGuids.has(rec.guid) || this.isDenied()) return;

    const behavior = this.behavior?.behavior || "";
    const downloadPath = this.behavior?.downloadPath || "";
    const shouldStage =
      downloadPath &&
      (behavior === "allowAndName" || behavior === "allow") &&
      isSafeArtifactLeaf(rec.guid);
    if (!shouldStage) return;

    // Path 1: Exact file staging via extension optional `downloads` permission (zero directory scan!).
    if (this._hasDownloadsPermission()) {
      const dlItem = await this._waitForChromeDownloadComplete(rec, 1000);
      if (isDisposed() || rec.denied || rec.cancelled || this._cancelledGuids.has(rec.guid)) return;
      if (dlItem?.state === "interrupted") {
        this._log(`download stage skipped interrupted chrome download id=${dlItem.id} guid=${rec.guid}`);
        return;
      }
      const exactPath = String(dlItem?.filename || rec.exactSourcePath || "");
      if (exactPath) {
        if (this._tccCooldownUntil > Date.now()) return;
        const res = await runStageWorkerOutOfProcess(
          {
            exactSourcePath: exactPath,
            downloadPath,
            behavior,
            guid: rec.guid,
            suggestedFilename: rec.suggestedFilename,
            claimedPaths: this._activeClaimedPathsList(),
          },
          3000
        );
        if (res.timedOut) {
          this._tccCooldownUntil = Date.now() + 60_000;
          this._log(`download stage (exact) timed out for guid=${rec.guid}`);
          return;
        }
        if (res.ok) {
          this._claimPath(res.src || exactPath);
          return;
        }
        this._log(`download stage (exact) error guid=${rec.guid}: ${res.error || "missed exact source"}`);
        return;
      }
    }

    // Path 2: Hardened out-of-process directory scan with pre-click baseline fingerprints,
    // per-download delta snapshot (with IPC slack), .crdownload deferral, and claimedPaths.
    if (this._tccCooldownUntil > Date.now()) return;
    if (rec.baselinePromise) {
      // Consume the exact snapshot resolved by rec.baselinePromise (captured before this download began),
      // never this._baselineByDir (which a concurrent download finishing earlier may have refreshed).
      const resolvedBase = await rec.baselinePromise.catch(() => null);
      if (resolvedBase instanceof Map) {
        for (const [k, v] of resolvedBase.entries()) {
          if (!rec.baselineSnapshot.has(k)) rec.baselineSnapshot.set(k, v);
        }
      }
    }
    if (rec.snapshotPromise) {
      await rec.snapshotPromise.catch(() => {});
    }
    if (isDisposed() || rec.denied || rec.cancelled || this._cancelledGuids.has(rec.guid)) return;
    if (this._tccCooldownUntil > Date.now()) return;

    const mergedPreExisting = new Map(rec.baselineSnapshot);
    for (const [k, v] of rec.deltaPreExisting.entries()) {
      mergedPreExisting.set(k, v);
    }

    // Run directory scan + move in a hard-timeout subprocess so macOS TCC Downloads prompts or
    // slow/hung mounts can NEVER block native-host's main event loop.
    const res = await runStageWorkerOutOfProcess(
      {
        chromeDlDir: rec.chromeDlDir,
        downloadPath,
        behavior,
        guid: rec.guid,
        suggestedFilename: rec.suggestedFilename,
        expectedBytes: Number(params?.totalBytes || params?.receivedBytes || 0),
        minMtimeMs: rec.startedAt - DOWNLOAD_IPC_SLACK_MS,
        preExistingEntries: [...mergedPreExisting.values()],
        claimedPaths: this._activeClaimedPathsList(),
      },
      3000
    );
    if (res.timedOut) {
      this._tccCooldownUntil = Date.now() + 60_000;
      this._log(
        `download stage timed out for guid=${rec.guid} (on macOS grant Google Chrome access to ~/Downloads in System Settings -> Privacy & Security -> Files and Folders, or read directly from ${rec.chromeDlDir})`
      );
      return;
    }
    if (res.ok) {
      this._claimPath(res.src);
      if (this._active.size === 0) {
        this._scheduleBaselineRefresh(rec.chromeDlDir);
      }
    } else if (res.missed) {
      this._log(`download stage missed file for guid=${rec.guid} suggested=${rec.suggestedFilename}`);
    } else {
      const tccHint =
        res.code === "EPERM" || res.code === "EACCES"
          ? " (on macOS grant Google Chrome access to ~/Downloads in System Settings -> Privacy & Security -> Files and Folders)"
          : "";
      this._log(`download stage error guid=${rec.guid}: ${res.error || "unknown error"}${tccHint}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Bridge Server (In-Memory Core + Control Plane + Single-Tab CDP Proxy)
// ---------------------------------------------------------------------------

export class BridgeServer extends EventEmitter {
  constructor({
    sendExtensionMessage,
    stateDir = defaultStateDir(),
    browser = "chrome",
    userDataDir = "",
    extraExtensionIds = [],
    allowBrowserStateMutation = false,
    socketWatchIntervalMs = DEFAULT_SOCKET_WATCH_INTERVAL_MS,
    log = () => {},
  }) {
    super();
    this._sendRaw = sendExtensionMessage;
    this.stateDir = stateDir;
    this.browser = browser;
    this.userDataDir = userDataDir;
    this.extIds = knownBridgeExtIds(extraExtensionIds);
    this.allowBrowserStateMutation = Boolean(allowBrowserStateMutation);
    this._socketWatchIntervalMs = Number(socketWatchIntervalMs) > 0 ? Number(socketWatchIntervalMs) : DEFAULT_SOCKET_WATCH_INTERVAL_MS;
    this.log = log;

    this.startedAt = Date.now();
    this.instanceId = "";
    this.probeNonce = "";
    this.extVersion = "";
    this._userAgent = "";
    this._downloadsPermission = false;
    this.binding = null; // { profileDir, profileName }
    this.paused = false;

    this._nextReqId = 1;
    this._pending = new Map();
    this._proxyServer = null;
    this._proxyPort = 0;
    this._controlServer = null;
    this._paths = null;
    this._ownSocketIno = null;
    this._socketWatchTimer = null;
    this._socketReplaced = false;
    this._closed = false;
    this._closePromise = null;

    // Map<grantToken, Readonly<GrantSpec>> — opaque per-grant capability tokens (capped & TTL-pruned)
    this._grants = new Map();
    // Bounded cache of Chrome downloads pushed from extension when optional `downloads` permission is granted
    this._chromeDownloads = new Map();
    // Shared claimed file paths across proxies so concurrent downloads never claim the same file
    this._claimedDownloadPaths = new Map();

    this._proxyClients = new Set();
    this.attachments = new TabAttachmentRegistry({
      requestExtension: (method, params, timeoutMs) => this.requestExtension(method, params, timeoutMs),
    });
    // Read-only projection of extension sessions (synced from hello, session.upsert, session.updated, session.closed)
    this._sessionMeta = new Map();
    this._autoBindTimers = [];
  }

  _browserVersionInfo() {
    return parseBrowserVersionInfo(this._userAgent);
  }

  _pruneGrants(now = Date.now()) {
    for (const [token, grant] of this._grants.entries()) {
      if (now - grant.createdAt > GRANT_TTL_MS) {
        this._grants.delete(token);
      }
    }
    while (this._grants.size >= MAX_GRANTS) {
      const oldest = this._grants.keys().next().value;
      if (oldest === undefined) break;
      this._grants.delete(oldest);
    }
  }

  _issueGrant(spec) {
    const now = Date.now();
    this._pruneGrants(now);
    const token = crypto.randomBytes(32).toString("hex");
    const mode = normalizeSessionMode(
      spec.mode,
      spec.closeOnDisconnect ? "temp-group" : spec.sessionName ? "keep-open" : "existing-tab"
    );
    const grant = Object.freeze({
      token,
      tabId: Number(spec.tabId),
      sessionName: String(spec.sessionName || ""),
      mode,
      closeOnDisconnect: isProtectedTabMode(mode) ? false : Boolean(spec.closeOnDisconnect),
      background: spec.background !== false,
      color: String(spec.color || ""),
      tabGroup: spec.tabGroup !== false,
      downloadPath: String(spec.downloadPath || ""),
      allowBrowserStateMutation: Boolean(spec.allowBrowserStateMutation),
      createdAt: now,
    });
    this._grants.set(token, grant);
    return grant;
  }

  _lookupGrant(candidate) {
    const raw = String(candidate || "");
    if (!GRANT_TOKEN_RE.test(raw)) return null;
    const grant = this._grants.get(raw);
    if (!grant) return null;
    const a = Buffer.from(raw, "utf8");
    const b = Buffer.from(grant.token, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (Date.now() - grant.createdAt > GRANT_TTL_MS) {
      this._grants.delete(raw);
      return null;
    }
    return grant;
  }

  _revokeGrantsForSession(sessionName) {
    if (!sessionName) return;
    for (const [token, grant] of this._grants.entries()) {
      if (grant.sessionName === sessionName) {
        this._grants.delete(token);
      }
    }
  }

  proxyWsUrlForGrant(grantToken) {
    return `ws://127.0.0.1:${this._proxyPort}/cdp/${grantToken}`;
  }

  proxyHttpBaseForGrant(grantToken) {
    return `http://127.0.0.1:${this._proxyPort}/cdp/${grantToken}`;
  }

  _recordChromeDownload(item, eventType = "") {
    if (!item || !Number.isFinite(Number(item.id))) return;
    const id = Number(item.id);
    const prev = this._chromeDownloads.get(id) || {};
    const parsedStart =
      typeof item.startTime === "number"
        ? item.startTime
        : item.startTime
          ? Date.parse(String(item.startTime))
          : NaN;
    const next = {
      ...prev,
      ...item,
      id,
      url: String(item.url || prev.url || ""),
      finalUrl: String(item.finalUrl || prev.finalUrl || ""),
      filename: String(item.filename || prev.filename || ""),
      state: String(item.state || prev.state || "in_progress"),
      totalBytes: Number(item.totalBytes ?? prev.totalBytes ?? 0),
      bytesReceived: Number(item.bytesReceived ?? prev.bytesReceived ?? 0),
      startTimeMs: Number.isFinite(parsedStart) ? parsedStart : prev.startTimeMs || Date.now(),
      updatedAt: Date.now(),
    };
    this._chromeDownloads.delete(id);
    this._chromeDownloads.set(id, next);
    while (this._chromeDownloads.size > MAX_CHROME_DOWNLOADS) {
      const oldest = this._chromeDownloads.keys().next().value;
      if (oldest === undefined) break;
      this._chromeDownloads.delete(oldest);
    }
    for (const p of this._proxyClients) {
      if (!p.disposed) p._downloads.onChromeDownloadEvent(next, eventType);
    }
  }

  _checkOwnSocketInode() {
    if (this._closed || this._ownSocketIno === null || !this._paths?.socketPath) return;
    try {
      const st = fs.lstatSync(this._paths.socketPath);
      if (st.isSocket() && st.ino === this._ownSocketIno) return;
      this.log(`control socket replaced (expected ino=${this._ownSocketIno}, got ino=${st.ino}); shutting down`);
    } catch (err) {
      this.log(`control socket disappeared (${err?.code || err?.message}); shutting down`);
    }
    this._socketReplaced = true;
    this.emit("socket-lost");
    void this.close({ pipeAlive: false });
  }

  get socketPath() {
    return this._paths?.socketPath || "";
  }

  activeProxiesForSession(sessionName) {
    if (!sessionName) return 0;
    let count = 0;
    for (const p of this._proxyClients) {
      if (!p.disposed && p.sessionName === sessionName) count++;
    }
    return count;
  }

  _sendToExtension(msg) {
    if (this._closed) return;
    const rawBuf = Buffer.from(JSON.stringify(msg), "utf8");
    if (rawBuf.length <= HOST_CHUNK_THRESHOLD_BYTES) {
      this._sendRaw(msg);
      return;
    }
    const chunkId = crypto.randomBytes(8).toString("hex");
    const total = Math.ceil(rawBuf.length / HOST_RAW_CHUNK_BYTES);
    for (let index = 0; index < total; index++) {
      const slice = rawBuf.subarray(index * HOST_RAW_CHUNK_BYTES, (index + 1) * HOST_RAW_CHUNK_BYTES);
      this._sendRaw({
        type: "chunk",
        chunkId,
        index,
        total,
        encoding: "base64",
        data: slice.toString("base64"),
      });
    }
  }

  requestExtension(method, params = {}, timeoutMs = 30000) {
    if (this._closed) return Promise.reject(new Error("bridge server is closed"));
    const id = this._nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`pw-chrome bridge timeout calling ${method}`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._sendToExtension({ type: "req", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  _applySessionProjection(rec) {
    if (!rec || !rec.session) return;
    const sname = String(rec.session);
    const prev = this._sessionMeta.get(sname) || { session: sname };
    const extUntil = parseOptionalFiniteNumber(rec.userExtendedUntil);
    const next = {
      ...prev,
      ...rec,
      session: sname,
      mode: normalizeSessionMode(rec.mode, prev.mode || "temp-group"),
      ...(extUntil !== null ? { userExtendedUntil: extUntil } : {}),
    };
    this._sessionMeta.set(sname, next);
    for (const p of this._proxyClients) {
      if (p.sessionName === sname) {
        p.syncPolicyFromProjection(next);
      }
    }
  }

  async handleExtensionMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "hello") {
      this.instanceId = String(msg.instanceId || crypto.randomUUID());
      this.probeNonce = String(msg.probeNonce || "");
      this.extVersion = String(msg.extVersion || "");
      this._userAgent = String(msg.userAgent || "");
      this._downloadsPermission = Boolean(msg.downloadsPermission);
      this.paused = Boolean(msg.paused);
      if (Array.isArray(msg.sessions)) {
        this._sessionMeta.clear();
        for (const s of msg.sessions) this._applySessionProjection(s);
      }
      const initialBinding =
        msg.binding && msg.binding.profileDir
          ? {
              profileDir: String(msg.binding.profileDir),
              profileName: String(msg.binding.profileName || msg.binding.profileDir),
            }
          : null;
      this.binding = this._resolveBinding(initialBinding);
      this._sendToExtension({ type: "host.hello", binding: this.binding });
      await this._ensureServersStarted();
      this._writeMeta();
      if (!this.binding && this.userDataDir) this._scheduleAutoBindRetry();
      this.emit("ready", this.statusSummary());
      return;
    }

    if (msg.type === "permissions.changed") {
      this._downloadsPermission = Boolean(msg.downloadsPermission);
      this._writeMeta();
      return;
    }

    if (msg.type === "download.created" || msg.type === "download.changed") {
      this._recordChromeDownload(msg.download, msg.type);
      return;
    }

    if (msg.type === "binding.updated") {
      if (msg.binding && msg.binding.profileDir) {
        this.binding = {
          profileDir: String(msg.binding.profileDir),
          profileName: String(msg.binding.profileName || msg.binding.profileDir),
        };
        this._writeMeta();
      }
      return;
    }

    if (msg.type === "res") {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.result ?? {});
      } else {
        const err = new Error(msg.error?.message || "extension bridge error");
        if (msg.error?.code !== undefined) err.code = msg.error.code;
        err.cdpError = msg.error || { message: err.message };
        pending.reject(err);
      }
      return;
    }

    if (msg.type === "cdp.event") {
      const tabId = Number(msg.tabId);
      for (const p of this.attachments.clientsForTab(tabId)) {
        p.handleExtensionCdpEvent(tabId, msg.cdpSessionId || "", msg.method, msg.params);
      }
      return;
    }

    if (msg.type === "cdp.reattached") {
      const tabId = Number(msg.tabId);
      const reason = String(msg.reason || "reattached");
      this.log(`cdp.reattached tabId=${tabId} reason=${reason}`);
      // Intentionally preserve TabAttachmentRegistry and BridgeSingleTabProxy.allowedTabIds.
      return;
    }

    if (msg.type === "cdp.detached") {
      const tabId = Number(msg.tabId);
      const reason = msg.reason || "canceled_by_user";
      if (msg.hint) {
        this.log(`cdp.detached tabId=${tabId} reason=${reason} hint=${String(msg.hint)}`);
      }
      this.attachments.handleExternalDetach(tabId, reason);
      return;
    }

    if (msg.type === "tab.removed") {
      this.attachments.handleExternalDetach(Number(msg.tabId), "target_closed");
      return;
    }

    if (msg.type === "session.updated") {
      const sname = String(msg.session || "");
      if (!sname) return;
      const patch = { session: sname };
      if (msg.mode) patch.mode = String(msg.mode);
      if (typeof msg.closeOnDisconnect === "boolean") patch.closeOnDisconnect = msg.closeOnDisconnect;
      if (typeof msg.closeOnExpire === "boolean") patch.closeOnExpire = msg.closeOnExpire;
      if (typeof msg.background === "boolean") patch.background = msg.background;
      if (typeof msg.label === "string") patch.label = msg.label;
      if (msg.expiresAt !== undefined) patch.expiresAt = msg.expiresAt;
      const extUntil = parseOptionalFiniteNumber(msg.userExtendedUntil);
      if (extUntil !== null) patch.userExtendedUntil = extUntil;
      this._applySessionProjection(patch);
      return;
    }

    if (msg.type === "session.closed") {
      const sname = String(msg.session || "");
      if (!sname) return;
      this._sessionMeta.delete(sname);
      this._revokeGrantsForSession(sname);
      for (const p of [...this._proxyClients]) {
        if (p.sessionName === sname) {
          p.closedByExtension = true;
          if (!p.ws.closed) p.ws.close(1000, String(msg.reason || "closed by extension"));
        }
      }
      return;
    }

    if (msg.type === "session.tabCreated") {
      const sname = String(msg.session || "");
      const tabId = Number(msg.tabId);
      if (!sname || !Number.isFinite(tabId)) return;
      const meta = this._sessionMeta.get(sname);
      if (meta && !isProtectedTabMode(meta.mode)) {
        const ids = new Set(Array.isArray(meta.tabIds) ? meta.tabIds : []);
        ids.add(tabId);
        meta.tabIds = [...ids];
        meta.lastActivityAt = Date.now();
      }
      for (const p of [...this._proxyClients]) {
        if (p.sessionName === sname && !isProtectedTabMode(p.mode)) {
          void p.handleSessionChildTabCreated(tabId);
        }
      }
      return;
    }
  }

  _resolveBinding(existing) {
    if (!this.userDataDir) return existing || null;
    const probed = resolveProfileBindingFromDisk({
      userDataDir: this.userDataDir,
      extIds: this.extIds,
      needles: [this.probeNonce, this.instanceId],
      onError: (msg) => this.log(`storage probe: ${msg}`),
    });
    if (probed) return probed;

    const profiles = readChromeProfileInfos(this.userDataDir, this.extIds, (msg) => this.log(`profiles: ${msg}`));
    if (existing?.profileDir) {
      const match = profiles.find((p) => p.dir.toLowerCase() === existing.profileDir.toLowerCase());
      return {
        profileDir: match ? match.dir : existing.profileDir,
        profileName: match ? match.name : existing.profileName || existing.profileDir,
      };
    }
    if (profiles.length === 0) return null;

    const claimedDirs = new Set();
    const bridgeDir = path.join(this.stateDir, "bridges");
    try {
      for (const file of fs.readdirSync(bridgeDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(bridgeDir, file), "utf8"));
          if (!meta || meta.instanceId === this.instanceId) continue;
          if (!pidAlive(Number(meta.pid))) continue;
          if (meta.profileDir) claimedDirs.add(String(meta.profileDir).toLowerCase());
        } catch {}
      }
    } catch {}

    const installed = profiles.filter((p) => p.bridgeInstalled);
    const unclaimedInstalled = installed.filter((p) => !claimedDirs.has(p.dir.toLowerCase()));
    if (unclaimedInstalled.length === 1) {
      return { profileDir: unclaimedInstalled[0].dir, profileName: unclaimedInstalled[0].name };
    }
    if (profiles.length === 1 && !claimedDirs.has(profiles[0].dir.toLowerCase())) {
      return { profileDir: profiles[0].dir, profileName: profiles[0].name };
    }
    return null;
  }

  _scheduleAutoBindRetry() {
    for (const delayMs of [300, 1200, 3500]) {
      const t = setTimeout(() => {
        if (this._closed || this.binding) return;
        const resolved = this._resolveBinding(null);
        if (!resolved) return;
        this.binding = resolved;
        this._writeMeta();
        this._sendToExtension({ type: "host.hello", binding: this.binding });
        this.log(`auto-bound profile=${resolved.profileDir} (${resolved.profileName})`);
      }, delayMs);
      t.unref?.();
      this._autoBindTimers.push(t);
    }
  }

  statusSummary() {
    return {
      ok: true,
      pid: process.pid,
      instanceId: this.instanceId,
      probeNonce: this.probeNonce,
      extVersion: this.extVersion,
      browser: this.browser,
      userDataDir: this.userDataDir,
      profileDir: this.binding?.profileDir || "",
      profileName: this.binding?.profileName || "",
      socketPath: this.socketPath,
      proxyPort: this._proxyPort,
      activeProxies: this._proxyClients.size,
      attachedTabs: this.attachments.attachedCount,
      downloadsPermission: this._downloadsPermission,
      paused: this.paused,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeMs: Date.now() - this.startedAt,
    };
  }

  _writeMeta() {
    if (!this._paths) return;
    writeFileAtomic(this._paths.metaPath, JSON.stringify(this.statusSummary(), null, 2) + "\n", 0o600);
  }

  async _ensureServersStarted() {
    if (this._proxyServer && this._controlServer) return;

    this._proxyServer = http.createServer((req, res) => this._handleProxyHttp(req, res));
    this._proxyServer.on("upgrade", (req, socket, head) => this._handleProxyUpgrade(req, socket, head));
    await new Promise((resolve, reject) => {
      this._proxyServer.once("error", reject);
      this._proxyServer.listen(0, "127.0.0.1", () => {
        this._proxyPort = this._proxyServer.address().port;
        resolve();
      });
    });

    const key = `${this.browser}-${this.instanceId.slice(0, 12)}`;
    this._paths = bridgePaths(this.stateDir, key);
    ensurePrivateDirSync(this._paths.dir);
    ensurePrivateDirSync(path.dirname(this._paths.socketPath));
    try {
      fs.unlinkSync(this._paths.socketPath);
    } catch {}

    this._controlServer = http.createServer((req, res) => void this._handleControlHttp(req, res));
    await new Promise((resolve, reject) => {
      this._controlServer.once("error", reject);
      this._controlServer.listen(this._paths.socketPath, () => {
        if (process.platform !== "win32") {
          try {
            fs.chmodSync(this._paths.socketPath, 0o600);
          } catch {}
          try {
            this._ownSocketIno = fs.lstatSync(this._paths.socketPath).ino;
          } catch {
            this._ownSocketIno = null;
          }
          if (this._ownSocketIno !== null && !this._socketWatchTimer) {
            this._socketWatchTimer = setInterval(() => this._checkOwnSocketInode(), this._socketWatchIntervalMs);
            this._socketWatchTimer.unref?.();
          }
        }
        resolve();
      });
    });
  }

  proxyWsUrlForTab(tabId, opts = {}) {
    const grant = this._issueGrant({
      tabId,
      sessionName: opts.session || "",
      mode: opts.mode,
      closeOnDisconnect: Boolean(opts.closeOnDisconnect),
      background: opts.background !== false,
      color: opts.color || "",
      tabGroup: opts.tabGroup !== false,
      downloadPath: opts.downloadPath || "",
      allowBrowserStateMutation: Boolean(opts.allowBrowserStateMutation),
    });
    return this.proxyWsUrlForGrant(grant.token);
  }

  async ensureTabAttached(tabId, proxy, { waitForCommit = false } = {}) {
    return await this.attachments.acquire(tabId, proxy, {
      session: proxy?.sessionName || "",
      waitForCommit,
    });
  }

  async releaseTabAttach(tabId, proxy, { skipRemoteDetach = false } = {}) {
    return await this.attachments.release(tabId, proxy, { skipRemoteDetach });
  }

  async listNormalizedTabs({ keepQuery = false } = {}) {
    const res = await this.requestExtension("tabs.list", {});
    const rawTabs = Array.isArray(res?.tabs) ? res.tabs : [];
    return rawTabs.map((t, index) => normalizeExtensionTab(t, index, keepQuery));
  }

  _handleProxyHttp(req, res) {
    if (hasNonEmptyOriginHeader(req)) {
      res.writeHead(403, { Connection: "close" });
      res.end("forbidden");
      return;
    }
    let parsed;
    let token;
    try {
      parsed = new URL(req.url || "/", "http://127.0.0.1");
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length === 4 && parts[0] === "cdp" && parts[2] === "json" && parts[3] === "version") {
        token = decodeURIComponent(parts[1]);
        const grant = this._lookupGrant(token);
        if (!grant) {
          res.writeHead(403, { Connection: "close" });
          res.end("forbidden");
          return;
        }
        const ver = this._browserVersionInfo();
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(
          JSON.stringify({
            Browser: ver.product,
            "Protocol-Version": ver.protocolVersion,
            "User-Agent": ver.userAgent,
            webSocketDebuggerUrl: this.proxyWsUrlForGrant(grant.token),
          })
        );
        return;
      }
    } catch {
      res.writeHead(400, { Connection: "close" });
      res.end("bad request");
      return;
    }
    res.writeHead(404, { Connection: "close" });
    res.end("not found");
  }

  _handleProxyUpgrade(req, socket, head) {
    if (hasNonEmptyOriginHeader(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    let grant = null;
    try {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length !== 2 || parts[0] !== "cdp") {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const token = decodeURIComponent(parts[1]);
      grant = this._lookupGrant(token);
      if (!grant) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!Number.isFinite(grant.tabId)) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const ws = wsAcceptUpgrade(req, socket, head);
    if (!ws) return;

    // Construct proxy strictly from immutable server-side GrantSpec merged with authoritative _sessionMeta.
    const sessionName = grant.sessionName;
    const knownMeta = sessionName ? this._sessionMeta.get(sessionName) : null;
    const mode = knownMeta?.mode ? normalizeSessionMode(knownMeta.mode, grant.mode) : grant.mode;
    const closeOnDisconnect = isProtectedTabMode(mode)
      ? false
      : typeof knownMeta?.closeOnDisconnect === "boolean"
        ? knownMeta.closeOnDisconnect
        : grant.closeOnDisconnect;
    const background =
      typeof knownMeta?.background === "boolean" ? knownMeta.background : grant.background;

    const proxy = new BridgeSingleTabProxy(this, ws, grant.tabId, {
      sessionName,
      mode,
      closeOnDisconnect,
      userExtendedUntil: Number(knownMeta?.userExtendedUntil || 0),
      background,
      color: grant.color,
      tabGroup: grant.tabGroup,
      downloadPath: grant.downloadPath,
      allowBrowserStateMutation: grant.allowBrowserStateMutation,
    });
    this._proxyClients.add(proxy);

    ws.on("error", (err) => {
      this.log(`proxy ws error session=${sessionName || grant.tabId}: ${err?.message || err}`);
    });
    ws.on("close", () => {
      this._proxyClients.delete(proxy);
      void proxy.dispose();
    });
  }

  async _upsertAndProjectSession(session, payload) {
    if (!session) return null;
    const prev = this._sessionMeta.get(session) || null;
    const ttlMs = parseOptionalFiniteNumber(payload.ttlMs);
    const now = Date.now();
    // Preserve previously recorded provenance when caller omits optional metadata (e.g. empty --label).
    const wire = { ...payload, session };
    for (const field of ["agent", "conversationId", "rootConversationId", "workspace", "cwd", "label"]) {
      const incoming = String(payload[field] || "").trim();
      const kept = String(prev?.[field] || "").trim();
      if (incoming && (field !== "agent" || incoming !== "cli" || !kept)) {
        wire[field] = incoming;
      } else if (kept) {
        wire[field] = kept;
      } else if (field === "agent") {
        wire[field] = "cli";
      } else {
        delete wire[field];
      }
    }
    if (ttlMs !== null) {
      wire.ttlMs = Math.max(0, ttlMs);
    } else {
      delete wire.ttlMs;
    }
    const res = await this.requestExtension("session.upsert", wire);
    if (res?.session) {
      this._applySessionProjection(res.session);
      return this._sessionMeta.get(session);
    }
    this._applySessionProjection({
      ...prev,
      ...wire,
      createdAt: prev?.createdAt || now,
      lastActivityAt: now,
    });
    return this._sessionMeta.get(session);
  }

  async _handleProxyUrlRequest(jsonBody) {
    const callerMeta = jsonBody.meta && typeof jsonBody.meta === "object" ? jsonBody.meta : {};
    const allowBrowserStateMutation = Boolean(jsonBody.allowBrowserStateMutation);
    const hasExplicitTabId =
      jsonBody.tabId !== undefined && jsonBody.tabId !== null && String(jsonBody.tabId).trim() !== "";
    const hasTabSelector =
      hasExplicitTabId ||
      (jsonBody.tab !== undefined && jsonBody.tab !== null && String(jsonBody.tab).trim() !== "") ||
      Boolean(jsonBody.match || jsonBody.url || jsonBody.title);

    let background = jsonBody.background !== false;
    let created = false;
    let target;
    let session = String(jsonBody.session || "");
    let mode;
    let closeOnDisconnect;
    let color = "";
    let tabGroup = false;
    let syncedMeta = null;

    if (jsonBody.create && !hasExplicitTabId) {
      const requestedUrl = String(jsonBody.url || "about:blank");
      if (!isDebuggableUrl(requestedUrl)) {
        throw new Error(`cannot attach debugger to restricted browser page: ${requestedUrl}`);
      }
      const existingMeta = session ? this._sessionMeta.get(session) : null;
      if (existingMeta && isProtectedTabMode(existingMeta.mode)) {
        throw new Error(`refusing to create temporary tab under existing-tab session '${session}'`);
      }
      closeOnDisconnect = Boolean(jsonBody.closeOnDisconnect);
      mode = closeOnDisconnect ? "temp-group" : "keep-open";
      color = String(jsonBody.color || "");
      tabGroup = jsonBody.tabGroup !== false;
      const createdTab = await this.requestExtension("tabs.create", {
        url: requestedUrl,
        active: !background,
        session,
        color,
        tabGroup,
      });
      created = true;
      target = {
        index: -1,
        tabId: createdTab.tabId,
        targetId: String(createdTab.tabId),
        shortId: String(createdTab.tabId),
        title: createdTab.title || "",
        url: stripUrlQuery(createdTab.url || requestedUrl, false),
        ownedBySession: createdTab.ownedBySession || "",
      };
    } else {
      const allTabs = await this.listNormalizedTabs({ keepQuery: false });
      let existingMeta = session ? this._sessionMeta.get(session) || null : null;
      if (session && (hasExplicitTabId || !hasTabSelector)) {
        try {
          const out = await this.requestExtension("session.list", {});
          if (Array.isArray(out?.sessions)) {
            for (const s of out.sessions) this._applySessionProjection(s);
            existingMeta = this._sessionMeta.get(session) || existingMeta;
          }
        } catch {}
      }

      let resolved;
      if (hasExplicitTabId) {
        const wantedTabId = Number(jsonBody.tabId);
        if (!Number.isFinite(wantedTabId)) {
          throw new Error(`invalid tabId '${jsonBody.tabId}'`);
        }
        resolved = allTabs.find((t) => t.tabId === wantedTabId) || null;
        if (!resolved) {
          throw new Error(`tabId '${wantedTabId}' not found (found ${allTabs.length} tab(s) in profile)`);
        }
      } else if (hasTabSelector) {
        resolved = resolveBridgeTarget(allTabs, jsonBody);
      } else if (session) {
        const candidateIds = new Set();
        if (Array.isArray(existingMeta?.tabIds)) {
          for (const tid of existingMeta.tabIds) {
            const n = Number(tid);
            if (Number.isFinite(n)) candidateIds.add(n);
          }
        }
        if (Number.isFinite(Number(existingMeta?.tabId))) {
          candidateIds.add(Number(existingMeta.tabId));
        }
        for (const p of this._proxyClients) {
          if (!p.disposed && p.sessionName === session) {
            for (const tid of p.allowedTabIds) candidateIds.add(tid);
          }
        }
        const sessionTabs = allTabs.filter(
          (t) => t.ownedBySession === session || candidateIds.has(t.tabId)
        );
        resolved = sessionTabs.find((t) => t.active) || sessionTabs[0] || null;
        if (!resolved) {
          throw new Error(`no open tab found for session '${session}'`);
        }
      } else {
        resolved = resolveBridgeTarget(allTabs, jsonBody);
      }

      const targetRawUrl = resolved.rawUrl || resolved.url || "";
      if (!isDebuggableUrl(targetRawUrl)) {
        throw new Error(`cannot attach debugger to restricted browser page: ${resolved.url || targetRawUrl}`);
      }
      const { rawUrl: _r, ...clean } = resolved;
      target = clean;

      const reusingManagedSession = Boolean(existingMeta && !isProtectedTabMode(existingMeta.mode));
      if (reusingManagedSession) {
        mode = normalizeSessionMode(existingMeta.mode, "temp-group");
        closeOnDisconnect = Boolean(existingMeta.closeOnDisconnect);
        background =
          typeof existingMeta.background === "boolean"
            ? existingMeta.background
            : jsonBody.background !== false;
        color = String(existingMeta.color || jsonBody.color || "");
        tabGroup = existingMeta.tabGroup !== false;
      } else {
        mode = "existing-tab";
        closeOnDisconnect = false;
        tabGroup = false;
        if (existingMeta && typeof existingMeta.background === "boolean" && jsonBody.background === undefined) {
          background = existingMeta.background;
        }
        if (!session && jsonBody.sessionBase) {
          session = defaultBridgeTabSessionName(String(jsonBody.sessionBase), target.tabId, {
            conversationScope: String(jsonBody.conversationScope || ""),
            sharedSession: !jsonBody.conversationScope,
          });
        }
      }
    }

    if (session) {
      const prev = this._sessionMeta.get(session) || null;
      const tabIds = new Set(Array.isArray(prev?.tabIds) ? prev.tabIds : []);
      const alreadyTracked = Boolean(
        prev && (tabIds.has(target.tabId) || Number(prev.tabId) === target.tabId)
      );
      const preserveExisting = Boolean(!created && alreadyTracked && jsonBody.preserveExistingPolicy === true);
      if (preserveExisting) {
        if (typeof prev.background === "boolean") background = prev.background;
        if (!isProtectedTabMode(prev.mode)) {
          mode = normalizeSessionMode(prev.mode, mode);
          closeOnDisconnect = Boolean(prev.closeOnDisconnect);
        }
      }
      const hasCallerMeta = Object.keys(callerMeta).length > 0;
      const hasNewProvenance =
        hasCallerMeta &&
        ["agent", "conversationId", "rootConversationId", "workspace", "cwd", "label"].some((field) => {
          const incoming = String(callerMeta[field] || "").trim();
          if (!incoming) return false;
          const kept = String(prev?.[field] || "").trim();
          if (field === "agent" && incoming === "cli" && kept) return false;
          return incoming !== kept;
        });

      if (!created && alreadyTracked && (!hasCallerMeta || (preserveExisting && !hasNewProvenance))) {
        syncedMeta = prev;
      } else {
        tabIds.add(target.tabId);
        const upsertCallerMeta = preserveExisting
          ? (({ ttlMs: _omitTtl, ...rest }) => rest)(callerMeta)
          : callerMeta;
        syncedMeta = await this._upsertAndProjectSession(session, {
          ...upsertCallerMeta,
          mode,
          color: color || prev?.color || "",
          tabGroup,
          background,
          closeOnDisconnect,
          tabId: target.tabId,
          tabIds: [...tabIds],
        });
      }
      if (syncedMeta?.mode) {
        mode = normalizeSessionMode(syncedMeta.mode, mode);
        closeOnDisconnect = isProtectedTabMode(mode) ? false : Boolean(syncedMeta.closeOnDisconnect);
      }
    }

    const downloadPath = typeof jsonBody.downloadPath === "string" ? jsonBody.downloadPath : "";
    const grant = this._issueGrant({
      tabId: target.tabId,
      sessionName: session,
      mode,
      closeOnDisconnect,
      background,
      color,
      tabGroup,
      downloadPath,
      allowBrowserStateMutation,
    });
    const cdpUrl = this.proxyWsUrlForGrant(grant.token);
    const httpBase = this.proxyHttpBaseForGrant(grant.token);

    return {
      ok: true,
      created,
      session,
      tabId: target.tabId,
      mode,
      closeOnDisconnect,
      ttlMs: syncedMeta?.ttlMs ?? null,
      expiresAt: syncedMeta?.expiresAt ?? null,
      target,
      grantToken: grant.token,
      wsUrl: cdpUrl,
      cdpUrl,
      httpBase,
    };
  }

  async _focusSessionTab(session) {
    const meta = this._sessionMeta.get(session) || null;
    const candidateIds = new Set();
    if (Array.isArray(meta?.tabIds)) {
      for (const tid of meta.tabIds) {
        const n = Number(tid);
        if (Number.isFinite(n)) candidateIds.add(n);
      }
    }
    if (Number.isFinite(Number(meta?.tabId))) {
      candidateIds.add(Number(meta.tabId));
    }
    for (const proxy of this._proxyClients) {
      if (!proxy.disposed && proxy.sessionName === session) {
        for (const tid of proxy.allowedTabIds) candidateIds.add(tid);
      }
    }

    if (candidateIds.size === 1) {
      const [onlyTabId] = candidateIds;
      try {
        await this.requestExtension("tabs.focus", { tabId: onlyTabId });
        return onlyTabId;
      } catch {}
    }

    const allTabs = await this.listNormalizedTabs({ keepQuery: false });
    const sessionTabs = allTabs.filter(
      (t) => t.ownedBySession === session || candidateIds.has(t.tabId)
    );
    const chosen = sessionTabs.find((t) => t.active) || sessionTabs[0] || null;
    if (!chosen) return null;
    await this.requestExtension("tabs.focus", { tabId: chosen.tabId });
    return chosen.tabId;
  }

  async _handleControlHttp(req, res) {
    const reply = (status, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify(body));
    };

    try {
      const parsed = new URL(req.url || "/", "http://localhost");
      let jsonBody = {};
      if (req.method === "POST") {
        const raw = await new Promise((resolve, reject) => {
          let buf = "";
          let bytes = 0;
          req.setEncoding("utf8");
          req.on("data", (d) => {
            bytes += Buffer.byteLength(d, "utf8");
            if (bytes > MAX_CONTROL_BODY_BYTES) {
              reject(new Error("control request body too large"));
              req.destroy();
              return;
            }
            buf += d;
          });
          req.on("aborted", () => reject(new Error("control request aborted")));
          req.on("end", () => resolve(buf));
          req.on("error", reject);
        });
        if (raw.trim()) jsonBody = JSON.parse(raw);
      }

      if (req.method === "GET" && parsed.pathname === "/status") {
        reply(200, this.statusSummary());
        return;
      }

      if (req.method === "GET" && parsed.pathname === "/sessions") {
        let sessions = [];
        try {
          const out = await this.requestExtension("session.list", {});
          if (Array.isArray(out?.sessions)) {
            sessions = out.sessions;
            for (const s of sessions) this._applySessionProjection(s);
          }
        } catch {
          sessions = [...this._sessionMeta.values()];
        }
        reply(200, {
          ok: true,
          profileDir: this.binding?.profileDir || "",
          profileName: this.binding?.profileName || "",
          sessions,
        });
        return;
      }

      if (req.method === "GET" && parsed.pathname === "/tabs") {
        const keepQuery = parsed.searchParams.get("keepQuery") === "1";
        const allTabs = await this.listNormalizedTabs({ keepQuery });
        let filtered = filterPages(allTabs, {
          match: parsed.searchParams.get("match") || "",
          url: parsed.searchParams.get("url") || "",
          title: parsed.searchParams.get("title") || "",
          context: parsed.searchParams.get("context") || "",
        });
        const groupFilter = (parsed.searchParams.get("group") || "").toLowerCase();
        if (groupFilter) {
          filtered = filtered.filter((t) => t.groupTitle.toLowerCase().includes(groupFilter));
        }
        const limitRaw = parsed.searchParams.get("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 0;
        const limited = Number.isFinite(limit) && limit > 0 ? filtered.slice(0, limit) : filtered;
        const cleanTabs = limited.map(({ rawUrl: _r, ...meta }) => meta);
        reply(200, {
          ok: true,
          profileDir: this.binding?.profileDir || "",
          profileName: this.binding?.profileName || "",
          total: allTabs.length,
          matched: filtered.length,
          count: cleanTabs.length,
          tabs: cleanTabs,
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/focus") {
        const allTabs = await this.listNormalizedTabs({ keepQuery: false });
        const target = resolveBridgeTarget(allTabs, jsonBody);
        await this.requestExtension("tabs.focus", { tabId: target.tabId });
        const { rawUrl: _r, ...clean } = target;
        reply(200, { ok: true, target: clean });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/close") {
        const selectors = Array.isArray(jsonBody.tabs) ? jsonBody.tabs : [jsonBody.tab].filter(Boolean);
        if (selectors.length === 0) {
          reply(400, { ok: false, error: "at least one tab selector is required" });
          return;
        }
        const allTabs = await this.listNormalizedTabs({ keepQuery: false });
        const targets = [];
        const seen = new Set();
        for (const sel of selectors) {
          const t = resolveBridgeTarget(allTabs, { tab: sel });
          if (!seen.has(t.tabId)) {
            seen.add(t.tabId);
            targets.push(t);
          }
        }
        const closeRes = await this.requestExtension("tabs.close", { tabIds: targets.map((t) => t.tabId) });
        const byId = new Map((closeRes.closed || []).map((c) => [Number(c.tabId), c]));
        reply(200, {
          ok: true,
          closed: targets.map(({ rawUrl: _r, ...clean }) => ({
            ...clean,
            success: Boolean(byId.get(clean.tabId)?.success ?? true),
            error: byId.get(clean.tabId)?.error,
          })),
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/new") {
        const requestedUrl = String(jsonBody.url || "about:blank");
        const created = await this.requestExtension("tabs.create", {
          url: requestedUrl,
          active: Boolean(jsonBody.active),
          session: jsonBody.session || "",
          color: jsonBody.color || "",
          tabGroup: jsonBody.tabGroup !== false,
        });
        const grant = this._issueGrant({
          tabId: created.tabId,
          sessionName: jsonBody.session || "",
          mode: jsonBody.closeOnDisconnect ? "temp-group" : jsonBody.session ? "keep-open" : "existing-tab",
          closeOnDisconnect: Boolean(jsonBody.closeOnDisconnect),
          background: jsonBody.background !== false,
          color: jsonBody.color || "",
          tabGroup: jsonBody.tabGroup !== false,
          allowBrowserStateMutation: Boolean(jsonBody.allowBrowserStateMutation),
        });
        const cdpUrl = this.proxyWsUrlForGrant(grant.token);
        reply(200, {
          ok: true,
          tabId: created.tabId,
          targetId: String(created.tabId),
          shortId: String(created.tabId),
          url: stripUrlQuery(created.url || requestedUrl, false),
          groupId: created.groupId ?? null,
          grantToken: grant.token,
          wsUrl: cdpUrl,
          cdpUrl,
          httpBase: this.proxyHttpBaseForGrant(grant.token),
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/proxy-url") {
        const result = await this._handleProxyUrlRequest(jsonBody);
        reply(200, result);
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/session-policy") {
        const session = String(jsonBody.session || "");
        if (!session) {
          reply(400, { ok: false, error: "session name required" });
          return;
        }
        const known = this._sessionMeta.get(session);
        if (known && isProtectedTabMode(known.mode) && jsonBody.closeOnDisconnect === true) {
          reply(400, { ok: false, error: `refusing closeOnDisconnect=true on existing-tab session '${session}'` });
          return;
        }
        const extParams = {
          session,
          closeOnDisconnect: jsonBody.closeOnDisconnect,
          ttlMs: jsonBody.ttlMs,
          forceClose: Boolean(jsonBody.forceClose),
        };
        if (typeof jsonBody.label === "string") extParams.label = jsonBody.label;
        if (typeof jsonBody.background === "boolean") extParams.background = jsonBody.background;

        const extRes = await this.requestExtension("session.setPolicy", extParams);
        const patch = {
          ...(extRes?.session && typeof extRes.session === "object" ? extRes.session : {}),
          session,
        };
        const isProtected =
          isProtectedTabMode(patch.mode) || Boolean(known && isProtectedTabMode(known.mode));
        if (typeof jsonBody.closeOnDisconnect === "boolean" && !isProtected) {
          patch.closeOnDisconnect = jsonBody.closeOnDisconnect;
          patch.mode = jsonBody.closeOnDisconnect ? "temp-group" : "keep-open";
        }
        if (typeof jsonBody.label === "string") patch.label = jsonBody.label;
        if (typeof jsonBody.background === "boolean") patch.background = jsonBody.background;
        if (jsonBody.forceClose) patch.userExtendedUntil = 0;
        this._applySessionProjection(patch);

        let updated = 0;
        for (const proxy of this._proxyClients) {
          if (proxy.sessionName === session) {
            if (jsonBody.forceClose) proxy.userExtendedUntil = 0;
            updated++;
          }
        }

        let focusedTabId = null;
        if (jsonBody.focus === true) {
          focusedTabId = await this._focusSessionTab(session);
        }

        reply(200, {
          ok: true,
          updated,
          focusedTabId,
          session: this._sessionMeta.get(session) || null,
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/session-close") {
        const session = String(jsonBody.session || "");
        if (!session) {
          reply(400, { ok: false, error: "session name required" });
          return;
        }
        const known = this._sessionMeta.get(session);
        const isExisting = isProtectedTabMode(jsonBody.mode) || (known && isProtectedTabMode(known.mode));
        if (isExisting) {
          if (jsonBody.closeTabs === true) {
            reply(400, { ok: false, error: `refusing closeTabs on existing-tab session '${session}'` });
            return;
          }
          this._sessionMeta.delete(session);
          this._revokeGrantsForSession(session);
          await this.requestExtension("session.clearMeta", { session }).catch(() => {});
          reply(200, { ok: true, closed: [] });
          return;
        }
        for (const proxy of this._proxyClients) {
          if (proxy.sessionName === session) proxy.userExtendedUntil = 0;
        }
        this._sessionMeta.delete(session);
        this._revokeGrantsForSession(session);
        if (jsonBody.closeTabs !== false) {
          const out = await this.requestExtension("session.closeTabs", { session });
          reply(200, { ok: true, closed: out.closed || [] });
        } else {
          await this.requestExtension("session.orphanGroup", { session });
          reply(200, { ok: true, closed: [] });
        }
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/bind") {
        const profileDir = String(jsonBody.profileDir || "").trim();
        const profileName = String(jsonBody.profileName || profileDir).trim();
        if (!profileDir) {
          reply(400, { ok: false, error: "profileDir required" });
          return;
        }
        await this.requestExtension("binding.set", { profileDir, profileName });
        this.binding = { profileDir, profileName };
        this._writeMeta();
        reply(200, { ok: true, binding: this.binding });
        return;
      }

      reply(404, { ok: false, error: `unknown bridge endpoint: ${req.method} ${parsed.pathname}` });
    } catch (err) {
      reply(400, { ok: false, error: err?.message || String(err) });
    }
  }

  close({ pipeAlive = true } = {}) {
    if (this._closePromise) return this._closePromise;
    this._closePromise = this._doClose({ pipeAlive });
    return this._closePromise;
  }

  async _doClose({ pipeAlive = true } = {}) {
    for (const t of this._autoBindTimers) clearTimeout(t);
    this._autoBindTimers = [];
    if (this._socketWatchTimer) {
      clearInterval(this._socketWatchTimer);
      this._socketWatchTimer = null;
    }

    const clients = [...this._proxyClients];
    this._proxyClients.clear();

    if (!pipeAlive) {
      // Pipe already EOF: prevent proxies from waiting on extension RPCs before marking closed.
      this._closed = true;
      for (const entry of this._pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("bridge closed"));
      }
      this._pending.clear();
    }

    await Promise.all(clients.map((c) => c.dispose().catch(() => {})));

    this._closed = true;
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("bridge closed"));
    }
    this._pending.clear();

    const closeHttp = (srv) => {
      if (!srv) return Promise.resolve();
      return Promise.race([
        new Promise((resolve) => {
          try {
            srv.close(() => resolve());
            srv.closeIdleConnections?.();
            srv.closeAllConnections?.();
          } catch {
            resolve();
          }
        }),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 250);
          t.unref?.();
        }),
      ]);
    };

    if (this._proxyServer) {
      const srv = this._proxyServer;
      this._proxyServer = null;
      await closeHttp(srv);
    }
    if (this._controlServer) {
      const srv = this._controlServer;
      this._controlServer = null;
      if (this._socketReplaced) {
        // libuv uv_pipe_close() unconditionally unlinks the bound Unix socket path; when another
        // process replaced our socket, drop connections and unref instead of calling srv.close().
        try {
          srv.closeIdleConnections?.();
          srv.closeAllConnections?.();
          srv.unref?.();
        } catch {}
      } else {
        await closeHttp(srv);
      }
    }
    if (this._paths) {
      if (!this._socketReplaced) {
        try {
          if (process.platform === "win32" || this._ownSocketIno === null) {
            fs.unlinkSync(this._paths.socketPath);
          } else {
            const st = fs.lstatSync(this._paths.socketPath);
            if (st.ino === this._ownSocketIno) {
              fs.unlinkSync(this._paths.socketPath);
            }
          }
        } catch {}
      }
      if (!this._socketReplaced) {
        try {
          fs.unlinkSync(this._paths.metaPath);
        } catch {}
      }
    }
    this._grants.clear();
    this.emit("closed");
  }
}

/**
 * Resolve a single tab from extension tabs. Supports:
 *   - exact Chrome numeric tabId (e.g., 1425891023)
 *   - 0-based list index (when small integer not matching a tabId)
 *   - match / url / title substrings
 */
export function resolveBridgeTarget(tabs, { tab, match, url, title }) {
  if (tab !== undefined && tab !== null && String(tab) !== "") {
    const query = String(tab).trim();
    if (/^\d+$/.test(query)) {
      const num = Number.parseInt(query, 10);
      const byTabId = tabs.find((t) => t.tabId === num);
      if (byTabId) return byTabId;
      const byIdx = tabs.find((t) => t.index === num);
      if (byIdx) return byIdx;
      throw new Error(`tab '${query}' not found (found ${tabs.length} tab(s) in profile)`);
    }
  }
  return resolveSingleTarget(tabs, { tab, match, url, title });
}

// ---------------------------------------------------------------------------
// Single-Tab Filtered CDP Proxy
// ---------------------------------------------------------------------------

export class BridgeSingleTabProxy {
  constructor(
    server,
    ws,
    initialTabId,
    {
      sessionName = "",
      mode = "",
      closeOnDisconnect = false,
      userExtendedUntil = 0,
      background = true,
      color = "",
      tabGroup = true,
      downloadPath = "",
      allowBrowserStateMutation = false,
    } = {}
  ) {
    this.server = server;
    this.ws = ws;
    this.sessionName = sessionName;
    this.mode = normalizeSessionMode(mode, closeOnDisconnect ? "temp-group" : sessionName ? "keep-open" : "existing-tab");
    this.closeOnDisconnect = isProtectedTabMode(this.mode) ? false : closeOnDisconnect;
    this.userExtendedUntil = Number(userExtendedUntil || 0);
    this.background = background;
    this.color = color;
    this.tabGroup = tabGroup;
    this.allowBrowserStateMutation = Boolean(allowBrowserStateMutation);
    this.closedByExtension = false;

    this.allowedTabIds = new Set([Number(initialTabId)]);
    this.rootSessionToTab = new Map();
    this.tabToRootSession = new Map();
    this.targetIdToTab = new Map();
    this.childSessionToTab = new Map();
    this._attachingTabs = new Map();
    this._activeDialogs = new Map(); // tabId -> { type, message, url, openedAt }
    this._pipeline = new CdpSessionPipeline();
    this._downloads = new DownloadStager({
      getDownloadDir: () => resolveProfileDownloadDir(this.server.userDataDir, this.server.binding?.profileDir),
      log: (line) => this.server.log(line),
      defaultDownloadPath: downloadPath,
      claimedPaths: this.server._claimedDownloadPaths,
      hasDownloadsPermission: () => Boolean(this.server._downloadsPermission),
      getChromeDownloads: () => [...this.server._chromeDownloads.values()],
      cancelChromeDownload: (downloadId) =>
        this.server.requestExtension("downloads.cancel", { downloadId }),
      denyOnTab: (tabId) =>
        this.server.requestExtension("cdp.send", {
          tabId: Number(tabId),
          cdpSessionId: "",
          method: "Page.setDownloadBehavior",
          params: { behavior: "deny" },
        }),
    });

    this.autoAttached = false;
    this.disposed = false;

    this.ws.on("message", (raw) => void this._onClientMessage(raw));
  }

  syncPolicyFromProjection(meta) {
    if (!meta) return;
    if (meta.mode) this.mode = normalizeSessionMode(meta.mode, this.mode);
    if (isProtectedTabMode(this.mode)) {
      this.closeOnDisconnect = false;
    } else if (typeof meta.closeOnDisconnect === "boolean") {
      this.closeOnDisconnect = meta.closeOnDisconnect;
    }
    if (typeof meta.background === "boolean") {
      this.background = meta.background;
    }
    const ext = parseOptionalFiniteNumber(meta.userExtendedUntil);
    if (ext !== null) this.userExtendedUntil = ext;
  }

  _send(obj) {
    if (this.disposed || this.ws.closed) return;
    this.ws.send(JSON.stringify(obj));
  }

  _resolveAllowedTabByTargetId(targetId) {
    if (!targetId) return undefined;
    const mapped = this.targetIdToTab.get(targetId);
    if (mapped !== undefined && this.allowedTabIds.has(mapped)) return mapped;
    // Support synthetic targetIds ("tab-<id>") returned by Target.getTargets before attachment.
    const m = /^tab-(\d+)$/.exec(String(targetId));
    if (m) {
      const tid = Number.parseInt(m[1], 10);
      if (this.allowedTabIds.has(tid)) return tid;
    }
    return undefined;
  }

  _forgetTab(tabId) {
    const id = Number(tabId);
    this._activeDialogs.delete(id);
    const root = this.tabToRootSession.get(id);
    if (!root) return null;
    this.tabToRootSession.delete(id);
    this.rootSessionToTab.delete(root.sessionId);
    this._pipeline.clearSession(root.sessionId);
    if (root.targetInfo?.targetId) this.targetIdToTab.delete(root.targetInfo.targetId);
    for (const [csid, tid] of [...this.childSessionToTab.entries()]) {
      if (tid === id) {
        this.childSessionToTab.delete(csid);
        this._pipeline.clearSession(csid);
      }
    }
    return root;
  }

  handleExtensionCdpEvent(tabId, cdpSessionId, method, params) {
    if (this.disposed) return;
    const root = this.tabToRootSession.get(tabId);
    if (!root) return;

    // Chrome's tab-scoped chrome.debugger emits Page.downloadWillBegin / Page.downloadProgress,
    // whereas Playwright's CRBrowser listens on the root session (no sessionId) for Browser.download*.
    if (method === "Page.downloadWillBegin") {
      this._downloads.onWillBegin(params, { tabId });
      this._send({ method: "Browser.downloadWillBegin", params });
      return;
    }
    if (method === "Page.downloadProgress") {
      const guid = String(params?.guid || "");
      const state = String(params?.state || "");
      if (state === "completed") {
        void this._downloads
          .finalizeCompleted(guid, params, () => this.disposed)
          .then(() => {
            if (!this.disposed) this._send({ method: "Browser.downloadProgress", params });
          });
        return;
      }
      if (state === "canceled") void this._downloads.cancel(guid);
      this._send({ method: "Browser.downloadProgress", params });
      return;
    }

    // Track active non-beforeunload JS dialogs per tab for actionable CDP error enrichment.
    if (method === "Page.javascriptDialogOpening") {
      const dialogType = String(params?.type || "alert");
      if (dialogType !== "beforeunload") {
        this._activeDialogs.set(Number(tabId), {
          type: dialogType,
          message: String(params?.message || ""),
          url: String(params?.url || ""),
          openedAt: Date.now(),
        });
      }
    } else if (method === "Page.javascriptDialogClosed") {
      this._activeDialogs.delete(Number(tabId));
    } else if (method === "Inspector.targetCrashed") {
      const targetSid = cdpSessionId || root.sessionId;
      this._pipeline.clearSession(targetSid);
      if (!cdpSessionId) {
        this._activeDialogs.delete(Number(tabId));
        for (const [csid, tid] of this.childSessionToTab.entries()) {
          if (tid === tabId) this._pipeline.clearSession(csid);
        }
      }
    }

    if (method === "Target.attachedToTarget" && params?.sessionId) {
      this.childSessionToTab.set(params.sessionId, tabId);
    } else if (method === "Target.detachedFromTarget" && params?.sessionId) {
      this.childSessionToTab.delete(params.sessionId);
      this._pipeline.clearSession(params.sessionId);
    }

    this._send({
      sessionId: cdpSessionId || root.sessionId,
      method,
      params,
    });
  }

  handleExtensionDetached(tabId, reason) {
    if (this.disposed) return;
    if (reason === "target_closed") {
      this.allowedTabIds.delete(tabId);
    }
    const root = this._forgetTab(tabId);
    if (!root) return;
    this._send({
      method: "Target.detachedFromTarget",
      params: {
        sessionId: root.sessionId,
        targetId: root.targetInfo?.targetId || `tab-${tabId}`,
      },
    });
  }

  async handleSessionChildTabCreated(tabId) {
    const id = Number(tabId);
    if (this.disposed || isProtectedTabMode(this.mode)) return;
    if (!Number.isFinite(id) || this.allowedTabIds.has(id) || this.tabToRootSession.has(id)) return;
    this.allowedTabIds.add(id);
    if (!this.autoAttached) return;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this._attachAllowedTab(id, { waitForCommit: true });
        return;
      } catch (err) {
        const msg = String(err?.message || "");
        const nonRetryable = /restricted browser page|no tab with id|disposed/i.test(msg);
        if (!nonRetryable && attempt === 0 && !this.disposed) {
          await new Promise((r) => setTimeout(r, 120));
          continue;
        }
        this.allowedTabIds.delete(id);
        return;
      }
    }
  }

  async _attachAllowedTab(tabId, { waitForCommit = false } = {}) {
    const id = Number(tabId);
    const existing = this.tabToRootSession.get(id);
    if (existing) return existing;
    const inflight = this._attachingTabs.get(id);
    if (inflight) return inflight;

    const promise = (async () => {
      const entry = await this.server.ensureTabAttached(id, this, { waitForCommit });
      if (this.disposed) {
        await this.server.releaseTabAttach(id, this).catch(() => {});
        throw new Error("bridge proxy disposed during attach");
      }
      const sessionId = `pw-tab-${id}`;
      const targetInfo = {
        ...entry.targetInfo,
        browserContextId: entry.targetInfo?.browserContextId || "default",
        attached: true,
      };
      const rec = { sessionId, targetInfo };
      this.tabToRootSession.set(id, rec);
      this.rootSessionToTab.set(sessionId, id);
      if (targetInfo.targetId) this.targetIdToTab.set(targetInfo.targetId, id);

      this._send({
        method: "Target.attachedToTarget",
        params: { sessionId, targetInfo, waitingForDebugger: false },
      });
      return rec;
    })();

    this._attachingTabs.set(id, promise);
    try {
      return await promise;
    } finally {
      this._attachingTabs.delete(id);
    }
  }

  async _onClientMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }
    const { id, method, params, sessionId } = msg;

    const replyOk = (result = {}) => {
      if (id === undefined) return;
      const out = { id, result };
      if (sessionId) out.sessionId = sessionId;
      this._send(out);
    };
    const replyErr = (err) => {
      if (id === undefined) return;
      const out = { id, error: err?.cdpError || { message: err?.message || String(err) } };
      if (sessionId) out.sessionId = sessionId;
      this._send(out);
    };

    try {
      const policy = checkCdpMethodPolicy(method, {
        allowBrowserStateMutation: Boolean(
          this.allowBrowserStateMutation || this.server.allowBrowserStateMutation
        ),
        isRootSession: !sessionId,
      });
      if (!policy.allowed) {
        const err = new Error(policy.cdpError.message);
        err.cdpError = policy.cdpError;
        throw err;
      }

      if (sessionId) {
        if (this.background && (method === "Page.bringToFront" || method === "Target.activateTarget")) {
          replyOk({});
          return;
        }
        const rootTabId = this.rootSessionToTab.get(sessionId);
        if (rootTabId !== undefined) {
          await this._forwardSessionCdpCommand(rootTabId, "", sessionId, method, params, replyOk);
          return;
        }
        const childTabId = this.childSessionToTab.get(sessionId);
        if (childTabId !== undefined) {
          await this._forwardSessionCdpCommand(childTabId, sessionId, sessionId, method, params, replyOk);
          return;
        }
        throw new Error(`sessionId ${sessionId} is not owned by this single-tab bridge proxy`);
      }

      switch (method) {
        case "Browser.getVersion":
          replyOk(this.server._browserVersionInfo());
          return;
        case "Browser.setDownloadBehavior":
          this._downloads.configure({
            behavior: params?.behavior,
            downloadPath: params?.downloadPath,
          });
          if (String(params?.behavior || "") === "deny") {
            await this._applyDenyDownloadBehaviorToTabs();
          }
          replyOk({});
          return;
        case "Browser.cancelDownload":
          await this._downloads.cancel(params?.guid);
          replyOk({});
          return;
        case "Target.setDiscoverTargets":
        case "Target.disposeBrowserContext":
          replyOk({});
          return;
        case "Target.setAutoAttach": {
          this.autoAttached = Boolean(params?.autoAttach !== false);
          if (this.autoAttached) {
            for (const tid of [...this.allowedTabIds]) {
              await this._attachAllowedTab(tid);
            }
          }
          replyOk({});
          return;
        }
        case "Target.getTargets": {
          const targetInfos = [];
          for (const tid of this.allowedTabIds) {
            const rec = this.tabToRootSession.get(tid);
            targetInfos.push(
              rec?.targetInfo || {
                targetId: `tab-${tid}`,
                type: "page",
                title: "",
                url: "",
                attached: false,
                browserContextId: "default",
              }
            );
          }
          replyOk({ targetInfos });
          return;
        }
        case "Target.getTargetInfo": {
          if (params?.targetId) {
            const tid = this._resolveAllowedTabByTargetId(params.targetId);
            if (tid === undefined) {
              throw new Error(`target ${params.targetId} is outside bridge proxy scope`);
            }
            const rec = this.tabToRootSession.get(tid);
            replyOk({ targetInfo: rec?.targetInfo || { targetId: params.targetId, type: "page" } });
            return;
          }
          replyOk({
            targetInfo: { targetId: "browser", type: "browser", title: "", url: "", attached: true },
          });
          return;
        }
        case "Target.attachToTarget": {
          const tid = this._resolveAllowedTabByTargetId(params?.targetId);
          if (tid === undefined) {
            throw new Error(`target ${params?.targetId || ""} is outside bridge proxy scope`);
          }
          const rec = await this._attachAllowedTab(tid);
          replyOk({ sessionId: rec.sessionId });
          return;
        }
        case "Target.detachFromTarget": {
          const sid = params?.sessionId;
          const rootTid = this.rootSessionToTab.get(sid);
          if (rootTid !== undefined) {
            this._forgetTab(rootTid);
            await this.server.releaseTabAttach(rootTid, this);
          } else if (this.childSessionToTab.has(sid)) {
            const childTid = this.childSessionToTab.get(sid);
            this.childSessionToTab.delete(sid);
            this._pipeline.clearSession(sid);
            await this.server
              .requestExtension("cdp.send", {
                tabId: childTid,
                cdpSessionId: "",
                method: "Target.detachFromTarget",
                params: { sessionId: sid },
              })
              .catch(() => {});
          }
          replyOk({});
          return;
        }
        case "Target.createTarget": {
          const requestedUrl = String(params?.url || "about:blank");
          if (!isDebuggableUrl(requestedUrl)) {
            throw new Error(`cannot create restricted browser page: ${requestedUrl}`);
          }
          const isExisting = isProtectedTabMode(this.mode);
          const created = await this.server.requestExtension("tabs.create", {
            url: requestedUrl,
            active: !this.background && !params?.background,
            session: isExisting ? "" : this.sessionName,
            color: isExisting ? "" : this.color,
            tabGroup: isExisting ? false : this.tabGroup,
          });
          const newTabId = Number(created.tabId);
          this.allowedTabIds.add(newTabId);
          const rec = await this._attachAllowedTab(newTabId);
          replyOk({ targetId: rec.targetInfo.targetId });
          return;
        }
        case "Target.closeTarget": {
          const tid = this._resolveAllowedTabByTargetId(params?.targetId);
          if (tid === undefined) {
            replyOk({ success: false });
            return;
          }
          this.allowedTabIds.delete(tid);
          this._forgetTab(tid);
          const closeRes = await this.server.requestExtension("tabs.close", { tabIds: [tid] });
          const closedOk = Boolean(closeRes?.closed?.some((c) => Number(c.tabId) === tid && c.success));
          await this.server.releaseTabAttach(tid, this, { skipRemoteDetach: closedOk });
          replyOk({ success: closedOk });
          return;
        }
        case "Target.activateTarget": {
          if (this.background) {
            replyOk({});
            return;
          }
          const tid = this._resolveAllowedTabByTargetId(params?.targetId);
          if (tid === undefined) {
            throw new Error(`target ${params?.targetId || ""} is outside bridge proxy scope`);
          }
          await this.server.requestExtension("tabs.focus", { tabId: tid });
          replyOk({});
          return;
        }
        case "Browser.close": {
          replyOk({});
          setImmediate(() => this.ws.close(1000, "client requested close"));
          return;
        }
        default: {
          const [firstTabId] = this.tabToRootSession.keys();
          if (firstTabId === undefined) {
            const err = new Error(`No attached tab to forward browser-level command: ${method}`);
            err.cdpError = { code: -32000, message: err.message };
            throw err;
          }
          const res = await this.server.requestExtension("cdp.send", {
            tabId: firstTabId,
            cdpSessionId: "",
            method,
            params: params || {},
          });
          replyOk(res);
          return;
        }
      }
    } catch (err) {
      replyErr(err);
    }
  }

  async _applyDenyDownloadBehaviorToTabs() {
    const tabIds = [...this.tabToRootSession.keys()];
    await Promise.all(
      tabIds.map((tid) =>
        this.server
          .requestExtension("cdp.send", {
            tabId: tid,
            cdpSessionId: "",
            method: "Page.setDownloadBehavior",
            params: { behavior: "deny" },
          })
          .catch(() => {})
      )
    );
  }

  _enrichSessionCdpError(tabId, method, err) {
    let message = String(err?.cdpError?.message || err?.message || err || "CDP command failed");
    let enriched = false;
    if (method === "DOM.setFileInputFiles" && /Not allowed/i.test(message)) {
      message += ' (Hint: enable "Allow access to file URLs" in chrome://extensions -> PW Browser Bridge -> Details)';
      enriched = true;
    }
    const activeDialog = this._activeDialogs.get(Number(tabId));
    if (activeDialog && method !== "Page.handleJavaScriptDialog") {
      const preview = activeDialog.message ? `: ${JSON.stringify(activeDialog.message.slice(0, 120))}` : "";
      message += ` (Active JS ${activeDialog.type} dialog on tab ${tabId}${preview} may be blocking CDP)`;
      enriched = true;
    }
    if (!enriched) return err;
    const wrapped = new Error(message);
    if (err?.code !== undefined) wrapped.code = err.code;
    wrapped.cdpError = {
      ...(err?.cdpError && typeof err.cdpError === "object" ? err.cdpError : {}),
      message,
    };
    return wrapped;
  }

  async _forwardSessionCdpCommand(tabId, cdpSessionId, sessionId, method, params, replyOk) {
    await this._pipeline.run(sessionId, method, async () => {
      if (this.disposed) return;
      try {
        const res = await this.server.requestExtension("cdp.send", {
          tabId,
          cdpSessionId,
          method,
          params: params || {},
        });
        replyOk(res);
      } catch (err) {
        throw this._enrichSessionCdpError(tabId, method, err);
      }
    });
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.tabToRootSession.clear();
    this.rootSessionToTab.clear();
    this.targetIdToTab.clear();
    this.childSessionToTab.clear();
    this._activeDialogs.clear();
    this._pipeline.clearAll();
    this._downloads.clear();

    // Only run session-level teardown if this was the last active proxy for this sessionName.
    const isLastProxyForSession =
      !this.closedByExtension &&
      Boolean(this.sessionName) &&
      this.server.activeProxiesForSession(this.sessionName) === 0;

    if (isLastProxyForSession) {
      const now = Date.now();
      const willCloseTabs =
        !isProtectedTabMode(this.mode) &&
        this.closeOnDisconnect &&
        !(this.userExtendedUntil > now);
      const willDeferTabs =
        !isProtectedTabMode(this.mode) &&
        this.closeOnDisconnect &&
        this.userExtendedUntil > now;

      let closedSet = new Set();
      let handledAtomically = false;
      try {
        const res = await this.server.requestExtension("session.onClientDisconnected", {
          session: this.sessionName,
          forceClose: false,
        });
        if (res && typeof res.action === "string") {
          handledAtomically = true;
          if (res.action === "closed" && Array.isArray(res.closed)) {
            closedSet = new Set(res.closed.map(Number));
          }
          if (res.action !== "deferred") {
            this.server._sessionMeta.delete(this.sessionName);
          }
        }
      } catch (err) {
        if (!/unknown.*method/i.test(String(err?.message || ""))) {
          this.server.log(`session.onClientDisconnected(${this.sessionName}): ${err?.message || err}`);
        }
      }

      if (!handledAtomically) {
        // Fallback for older extensions / minimal mock harnesses without session.onClientDisconnected.
        if (willCloseTabs) {
          this.server._sessionMeta.delete(this.sessionName);
          const closeRes = await this.server
            .requestExtension("session.closeTabs", { session: this.sessionName })
            .catch(() => null);
          closedSet = new Set(Array.isArray(closeRes?.closed) ? closeRes.closed.map(Number) : []);
        } else {
          await this.server.attachments.releaseAllForClient(this);
          if (isProtectedTabMode(this.mode)) {
            this.server._sessionMeta.delete(this.sessionName);
            await this.server.requestExtension("session.clearMeta", { session: this.sessionName }).catch(() => {});
          } else if (willDeferTabs) {
            await this.server.requestExtension("session.markDetached", { session: this.sessionName }).catch(() => {});
          } else {
            this.server._sessionMeta.delete(this.sessionName);
            await this.server.requestExtension("session.orphanGroup", { session: this.sessionName }).catch(() => {});
          }
          if (!this.ws.closed) this.ws.close(1000, "bridge proxy disposed");
          return;
        }
      }

      await this.server.attachments.releaseAllForClient(this, { skipRemoteDetachIds: closedSet });
    } else {
      await this.server.attachments.releaseAllForClient(this, {
        skipRemoteDetachIds: this.closedByExtension ? new Set(this.allowedTabIds) : new Set(),
      });
    }

    if (!this.ws.closed) this.ws.close(1000, "bridge proxy disposed");
  }
}

// ---------------------------------------------------------------------------
// CLI Client Discovery & Installation Helpers
// ---------------------------------------------------------------------------

export async function listLiveBridges(
  stateDir = defaultStateDir(),
  { userDataDir = "", dataDir = defaultDataDir() } = {}
) {
  const dir = path.join(stateDir, "bridges");
  if (!fs.existsSync(dir)) return [];

  const metaFiles = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const probeOne = async (file) => {
    const metaPath = path.join(dir, file);
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {
      return null;
    }
    if (!meta?.socketPath || !pidAlive(Number(meta.pid))) {
      try {
        fs.unlinkSync(metaPath);
      } catch {}
      if (meta?.socketPath) {
        try {
          fs.unlinkSync(meta.socketPath);
        } catch {}
      }
      return null;
    }
    try {
      const live = await unixRequest(meta.socketPath, "GET", "/status", null, 1500);
      if (!live?.ok) return null;
      const merged = { ...meta, ...live };
      const effectiveUserDataDir = userDataDir || merged.userDataDir || "";
      if (!merged.profileDir && effectiveUserDataDir && (merged.probeNonce || merged.instanceId)) {
        const probeExtIds = knownBridgeExtIds(installedAllowedExtIds(dataDir));
        const resolved = resolveProfileBindingFromDisk({
          userDataDir: effectiveUserDataDir,
          extIds: probeExtIds,
          needles: [merged.probeNonce, merged.instanceId],
        });
        if (resolved) {
          merged.profileDir = resolved.profileDir;
          merged.profileName = resolved.profileName;
          await unixRequest(meta.socketPath, "POST", "/bind", resolved, 1500).catch(() => {});
        }
      }
      return merged;
    } catch {
      return null;
    }
  };

  const settled = await Promise.all(metaFiles.map(probeOne));
  return settled.filter(Boolean);
}

export async function findBridgeForProfile(
  stateDir,
  profile,
  { userDataDir = "", dataDir = defaultDataDir() } = {}
) {
  const bridges = await listLiveBridges(stateDir, { userDataDir, dataDir });
  if (bridges.length === 0) return null;
  const targetDir = String(profile?.dir || "").toLowerCase();
  const targetName = String(profile?.name || "").toLowerCase();
  const byDir = bridges.find((b) => b.profileDir && b.profileDir.toLowerCase() === targetDir);
  if (byDir) return byDir;
  const byName = bridges.find((b) => b.profileName && b.profileName.toLowerCase() === targetName);
  if (byName) return byName;
  return null;
}

export async function bridgeRpc(bridge, method, reqPath, body = null, timeoutMs = 30000) {
  if (!bridge?.socketPath) throw new Error("bridge has no control socket");
  return unixRequest(bridge.socketPath, method, reqPath, body, timeoutMs);
}

function copyDirClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  const srcEntries = fs.readdirSync(src, { withFileTypes: true }).filter((e) => e.name !== ".DS_Store");
  const srcNames = new Set(srcEntries.map((e) => e.name));
  // Prune stale files/dirs that no longer exist in src.
  for (const existing of fs.readdirSync(dst, { withFileTypes: true })) {
    if (!srcNames.has(existing.name)) {
      fs.rmSync(path.join(dst, existing.name), { recursive: true, force: true });
    }
  }
  for (const entry of srcEntries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

export function installBridge({
  browser = "chrome",
  userDataDir = "",
  stateDir = defaultStateDir(),
  dataDir = defaultDataDir(),
  extraExtensionIds = [],
  extensionSourceDir = "",
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const extensionDir = path.join(dataDir, "extension");
  let extensionCopied = false;
  const candidateExtSrc = extensionSourceDir || EXTENSION_REPO_DIR;
  if (candidateExtSrc && fs.existsSync(path.join(candidateExtSrc, "manifest.json"))) {
    copyDirClean(candidateExtSrc, extensionDir);
    extensionCopied = true;
  } else if (extensionSourceDir) {
    throw new Error(`extension not found at ${extensionSourceDir}`);
  }

  const launcherPath = path.join(
    dataDir,
    process.platform === "win32" ? "pw-chrome-native-host.cmd" : "pw-chrome-native-host"
  );

  const args = [
    "serve",
    `--browser=${browser}`,
    `--state-dir=${stateDir}`,
    ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []),
    ...extraExtensionIds.filter(Boolean).map((id) => `--extra-ext-id=${id}`),
  ];

  if (process.platform === "win32") {
    const quoteCmd = (a) => `"${String(a).replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
    const quotedArgs = args.map(quoteCmd).join(" ");
    const bat = `@echo off\r\nrem ${NATIVE_LAUNCHER_MARKER}\r\n"${process.execPath}" "${SCRIPT_PATH}" ${quotedArgs} %*\r\n`;
    writeFileAtomic(launcherPath, bat, 0o755);
  } else {
    const quotedArgs = args.map(shellQuote).join(" ");
    const sh = `#!/bin/sh\n${NATIVE_LAUNCHER_MARKER}\nexec ${shellQuote(process.execPath)} ${shellQuote(SCRIPT_PATH)} ${quotedArgs} "$@"\n`;
    writeFileAtomic(launcherPath, sh, 0o755);
  }

  const allowedOrigins = knownBridgeExtIds(extraExtensionIds).map((id) => `chrome-extension://${id}/`);
  const manifestPath = nativeMessagingManifestPath(browser);
  const manifestObj = {
    name: BRIDGE_HOST_NAME,
    description: "pw-chrome Native Messaging Bridge",
    path: launcherPath,
    type: "stdio",
    allowed_origins: allowedOrigins,
  };
  writeFileAtomic(manifestPath, JSON.stringify(manifestObj, null, 2) + "\n", 0o644);

  if (process.platform === "win32") {
    const regKey = windowsRegistryKeyForBrowser(browser);
    const res = spawnSync("reg", ["add", regKey, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"], {
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`failed to register Native Messaging host in Windows registry: ${res.stderr || res.stdout}`);
    }
  }

  const meta = {
    hostName: BRIDGE_HOST_NAME,
    extensionId: BRIDGE_EXT_ID,
    cwsExtensionId: BRIDGE_CWS_EXT_ID,
    storeUrl: BRIDGE_CWS_STORE_URL,
    githubUrl: BRIDGE_GITHUB_URL,
    browser,
    userDataDir,
    stateDir,
    dataDir,
    extensionDir: extensionCopied || fs.existsSync(path.join(extensionDir, "manifest.json")) ? extensionDir : "",
    launcherPath,
    manifestPath,
    allowedOrigins,
    installedAt: new Date().toISOString(),
  };
  writeFileAtomic(path.join(dataDir, "bridge-install.json"), JSON.stringify(meta, null, 2) + "\n", 0o600);
  return meta;
}

export function bridgeInstallStatus({ browser = "chrome", dataDir = defaultDataDir() } = {}) {
  const manifestPath = nativeMessagingManifestPath(browser);
  const extensionDir = path.join(dataDir, "extension");
  const launcherPath = path.join(
    dataDir,
    process.platform === "win32" ? "pw-chrome-native-host.cmd" : "pw-chrome-native-host"
  );
  const manifestExists = fs.existsSync(manifestPath);
  const launcherExists = fs.existsSync(launcherPath);
  const extensionExists = fs.existsSync(path.join(extensionDir, "manifest.json"));
  let installedMeta = null;
  try {
    installedMeta = JSON.parse(fs.readFileSync(path.join(dataDir, "bridge-install.json"), "utf8"));
  } catch {}
  return {
    installed: manifestExists && launcherExists,
    hostName: BRIDGE_HOST_NAME,
    extensionId: BRIDGE_EXT_ID,
    cwsExtensionId: BRIDGE_CWS_EXT_ID,
    storeUrl: BRIDGE_CWS_STORE_URL,
    githubUrl: BRIDGE_GITHUB_URL,
    manifestPath,
    manifestExists,
    launcherPath,
    launcherExists,
    extensionDir,
    extensionExists,
    installedMeta,
  };
}

function hasOtherInstalledBrowserManifest(excludingBrowser) {
  if (process.platform === "win32") return false;
  const skip = String(excludingBrowser || "chrome").toLowerCase();
  for (const ch of SUPPORTED_BROWSERS) {
    if (ch === skip) continue;
    const p = nativeMessagingManifestPath(ch);
    if (fs.existsSync(p)) return true;
  }
  return false;
}

export function uninstallBridge({ browser = "chrome", dataDir = defaultDataDir() } = {}) {
  const manifestPath = nativeMessagingManifestPath(browser);
  const extensionDir = path.join(dataDir, "extension");
  const launcherPath = path.join(
    dataDir,
    process.platform === "win32" ? "pw-chrome-native-host.cmd" : "pw-chrome-native-host"
  );
  const removed = [];

  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (m?.name === BRIDGE_HOST_NAME) {
        fs.unlinkSync(manifestPath);
        removed.push(manifestPath);
      }
    } catch {}
  }

  if (process.platform === "win32") {
    spawnSync("reg", ["delete", windowsRegistryKeyForBrowser(browser), "/f"], { encoding: "utf8" });
  }

  // Only remove shared launcher/extension/meta when no other browser channel still references them.
  if (!hasOtherInstalledBrowserManifest(browser)) {
    if (fs.existsSync(launcherPath)) {
      try {
        const head = fs.readFileSync(launcherPath, "utf8").slice(0, 256);
        if (head.includes(NATIVE_LAUNCHER_MARKER)) {
          fs.unlinkSync(launcherPath);
          removed.push(launcherPath);
        }
      } catch {}
    }
    if (fs.existsSync(extensionDir)) {
      fs.rmSync(extensionDir, { recursive: true, force: true });
      removed.push(extensionDir);
    }
    const metaFile = path.join(dataDir, "bridge-install.json");
    if (fs.existsSync(metaFile)) {
      try {
        fs.unlinkSync(metaFile);
        removed.push(metaFile);
      } catch {}
    }
  }
  return { removed };
}

// ---------------------------------------------------------------------------
// Programmatic & Testable Native Messaging Wiring Helpers
// ---------------------------------------------------------------------------

export function createBridgeServer(options) {
  return new BridgeServer(options);
}

/**
 * Wires a real `BridgeServer` to an in-memory `chrome.runtime.connectNative`-compatible `Port`
 * using the exact 4-byte length-prefixed binary framing (`encodeNativeMessage` / `NativeMessageDecoder`).
 * Enables full-stack integration tests directly connecting `native-host.mjs` <-> `extension/background.js`.
 */
export function createNativeMessagingBridge(serverOptions = {}) {
  const extMessageListeners = new Set();
  const extDisconnectListeners = new Set();
  let connected = true;

  const hostDecoder = new NativeMessageDecoder();
  const extDecoder = new NativeMessageDecoder();

  const server = new BridgeServer({
    ...serverOptions,
    sendExtensionMessage: (obj) => {
      if (!connected) return;
      const frame = encodeNativeMessage(obj);
      queueMicrotask(() => {
        if (connected) extDecoder.push(frame);
      });
    },
  });

  hostDecoder.on("message", (msg) => {
    void server.handleExtensionMessage(msg).catch((err) => {
      server.log(`handleExtensionMessage error: ${err?.message || err}`);
    });
  });

  extDecoder.on("message", (msg) => {
    for (const fn of [...extMessageListeners]) fn(msg);
  });

  const disconnect = () => {
    if (!connected) return;
    connected = false;
    for (const fn of [...extDisconnectListeners]) fn();
    void server.close({ pipeAlive: false });
  };

  const port = {
    postMessage: (msg) => {
      if (!connected) throw new Error("Attempting to use a disconnected port object");
      const frame = encodeNativeMessage(msg);
      queueMicrotask(() => {
        if (connected) hostDecoder.push(frame);
      });
    },
    disconnect,
    onMessage: {
      addListener: (fn) => extMessageListeners.add(fn),
      removeListener: (fn) => extMessageListeners.delete(fn),
    },
    onDisconnect: {
      addListener: (fn) => extDisconnectListeners.add(fn),
      removeListener: (fn) => extDisconnectListeners.delete(fn),
    },
  };

  return { server, port, disconnect };
}

// ---------------------------------------------------------------------------
// Native Messaging Daemon Entrypoint (`native-host.mjs serve ...`)
// ---------------------------------------------------------------------------

async function runServe(argv) {
  let browser = "chrome";
  let stateDir = defaultStateDir();
  let userDataDir = "";
  const extraExtensionIds = [];

  for (const arg of argv) {
    if (arg.startsWith("--browser=")) browser = arg.slice("--browser=".length);
    else if (arg.startsWith("--state-dir=")) stateDir = expandTilde(arg.slice("--state-dir=".length));
    else if (arg.startsWith("--user-data-dir=")) userDataDir = expandTilde(arg.slice("--user-data-dir=".length));
    else if (arg.startsWith("--extra-ext-id=")) extraExtensionIds.push(arg.slice("--extra-ext-id=".length));
  }

  const logPath = path.join(stateDir, "bridges", "native-host.log");
  ensurePrivateDirSync(path.dirname(logPath));
  const log = (line) => {
    try {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] pid=${process.pid} ${line}\n`, { mode: 0o600 });
    } catch {}
  };

  let shuttingDown = false;
  let server = null;
  const shutdown = (pipeAlive) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const closeJob = server ? server.close({ pipeAlive }).catch(() => {}) : Promise.resolve();
    void closeJob.finally(() => process.exit(0));
  };

  server = new BridgeServer({
    sendExtensionMessage: (obj) => {
      try {
        process.stdout.write(encodeNativeMessage(obj));
      } catch (err) {
        log(`stdout write error: ${err?.message || err}`);
        shutdown(false);
      }
    },
    stateDir,
    browser,
    userDataDir,
    extraExtensionIds,
    log,
  });

  server.on("socket-lost", () => shutdown(false));

  const decoder = new NativeMessageDecoder();
  decoder.on("message", (msg) => {
    void server.handleExtensionMessage(msg).catch((err) => {
      log(`handleExtensionMessage error: ${err?.message || err}`);
    });
  });
  decoder.on("error", (err) => {
    log(`decoder error: ${err?.message || err}`);
    if (err?.fatal) shutdown(false);
  });

  process.stdout.on("error", (err) => {
    log(`stdout stream error: ${err?.message || err}`);
    shutdown(false);
  });
  process.stdin.on("data", (chunk) => decoder.push(chunk));
  process.stdin.on("end", () => shutdown(false));
  process.stdin.on("close", () => shutdown(false));
  process.on("SIGTERM", () => shutdown(true));
  process.on("SIGINT", () => shutdown(true));
  process.stdin.resume();

  log(`started browser=${browser} userDataDir=${userDataDir}`);
}

if (isExecutedDirectly(import.meta.url)) {
  const [sub, ...rest] = process.argv.slice(2);
  if (sub === "serve") {
    runServe(rest).catch((err) => {
      process.stderr.write(`pw-chrome native-host error: ${err?.message || err}\n`);
      process.exit(1);
    });
  } else if (sub === "stage-download") {
    runStageDownloadWorker().catch((err) => {
      process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n");
      process.exit(1);
    });
  } else if (sub === "snapshot-downloads") {
    runSnapshotDownloadsWorker().catch((err) => {
      process.stdout.write(JSON.stringify({ ok: false, entries: [], error: err?.message || String(err) }) + "\n");
      process.exit(1);
    });
  } else {
    process.stderr.write("usage: native-host.mjs serve [--browser=...] [--state-dir=...] [--user-data-dir=...]\n");
    process.exit(1);
  }
}
