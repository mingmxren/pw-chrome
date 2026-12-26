/**
 * lib/bridge-server.mjs - Per-profile Native Messaging BridgeServer, control-plane HTTP API,
 * opaque capability grant registry, multi-browser discovery/installation, Windows named-pipe
 * support, profile probing, and log rotation for pw-chrome.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BROWSER_CHANNELS,
  SUPPORTED_BROWSERS,
  canonicalPath,
  defaultDataDir,
  defaultStateDir,
  defaultUserDataDirForBrowser,
  detectInstalledBrowsers,
  formatTable,
  nativeMessagingManifestPath as resolveManifestPath,
  sanitizeKey,
  shellQuote,
  windowsRegistryKeyForBrowser,
  writeFileAtomic,
} from "./browsers.mjs";
import {
  ChunkBuffer,
  filterPages,
  isDebuggableUrl,
  resolveSingleTarget,
  stripUrlQuery,
  unixRequest,
  wsAcceptUpgrade,
} from "./ipc.mjs";
import {
  defaultBridgeTabSessionName,
  isProtectedTabMode,
  normalizeSessionMode,
} from "./session.mjs";
import {
  checkDomainPolicy,
  checkExpectedTarget,
  normalizeDomainPolicy,
  parseBrowserVersionInfo,
  redactUrlSecrets,
} from "./cdp-policy.mjs";
import { BridgeSingleTabProxy, TabAttachmentRegistry } from "./cdp-proxy.mjs";
import { TelemetryBuffer } from "./telemetry.mjs";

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
const MAX_CHROME_DOWNLOADS = 256;
const DEFAULT_SOCKET_WATCH_INTERVAL_MS = 15_000;
export const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_HOST_SCRIPT_PATH = (() => {
  const p = path.resolve(__dirname, "../native-host.mjs");
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
})();
// Only exists inside a full git clone of mingmxren/pw-chrome (not bundled inside skills/pw-chrome/).
const EXTENSION_REPO_DIR = path.resolve(path.dirname(NATIVE_HOST_SCRIPT_PATH), "..", "..", "..", "extension");

function hasNonEmptyOriginHeader(req) {
  const raw = req?.headers?.origin;
  if (Array.isArray(raw)) return raw.some((v) => String(v || "").trim() !== "");
  return typeof raw === "string" && raw.trim() !== "";
}

export function ensurePrivateDirSync(dirPath) {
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

export function rotateLogIfNeeded(logPath, maxBytes = DEFAULT_MAX_LOG_BYTES) {
  if (!logPath || !(maxBytes > 0)) return false;
  try {
    const st = fs.lstatSync(logPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= maxBytes) return false;
    fs.renameSync(logPath, `${logPath}.1`);
    return true;
  } catch {
    return false;
  }
}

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

export function nativeMessagingManifestPath(browser = "chrome", envOrOpts = process.env) {
  return resolveManifestPath(browser, BRIDGE_HOST_NAME, envOrOpts);
}

export function nativeHostLauncherPath({
  dataDir = defaultDataDir(),
  browser = "chrome",
  platform = process.platform,
} = {}) {
  const safeBrowser = sanitizeKey(browser, "chrome");
  const ext = platform === "win32" ? ".cmd" : "";
  const join = platform === "win32" ? path.win32.join : path.join;
  return join(dataDir, `pw-chrome-native-host-${safeBrowser}${ext}`);
}

function legacyNativeHostLauncherPath({ dataDir = defaultDataDir(), platform = process.platform } = {}) {
  const join = platform === "win32" ? path.win32.join : path.join;
  return join(dataDir, platform === "win32" ? "pw-chrome-native-host.cmd" : "pw-chrome-native-host");
}

function parseOptionalFiniteNumber(val) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function safeUsername(env = process.env) {
  if (env.USERNAME) return env.USERNAME;
  if (env.USER) return env.USER;
  try {
    return os.userInfo().username || "user";
  } catch {
    return "user";
  }
}

function isNamedPipePath(p) {
  return String(p || "").startsWith("\\\\.\\pipe\\");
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

export function bridgePaths(stateDir, key, { platform = process.platform, env = process.env } = {}) {
  const join = platform === "win32" ? path.win32.join : path.join;
  const dir = join(stateDir, "bridges");
  const safe = sanitizeKey(key, "default");
  let socketPath;

  if (platform === "win32") {
    const user = sanitizeKey(safeUsername(env), "user");
    const hash = crypto
      .createHash("sha256")
      .update(`bridge\0${stateDir}\0${safe}`)
      .digest("hex")
      .slice(0, 16);
    socketPath = `\\\\.\\pipe\\pw-chrome-${user}-${hash}`;
  } else {
    socketPath = path.join(dir, `${safe}.sock`);
    if (Buffer.byteLength(socketPath, "utf8") >= 96) {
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
  }

  return {
    dir,
    socketPath,
    metaPath: join(dir, `${safe}.json`),
    logPath: join(dir, "native-host.log"),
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
    this.browser = String(browser || "chrome").toLowerCase();
    this.userDataDir = userDataDir;
    this.extIds = knownBridgeExtIds(extraExtensionIds);
    this.allowBrowserStateMutation = Boolean(allowBrowserStateMutation);
    this._socketWatchIntervalMs =
      Number(socketWatchIntervalMs) > 0 ? Number(socketWatchIntervalMs) : DEFAULT_SOCKET_WATCH_INTERVAL_MS;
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
    this._telemetry = new TelemetryBuffer();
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
    const primaryTabId = Number(spec.tabId);
    const rawTabIds = Array.isArray(spec.tabIds) ? spec.tabIds : [primaryTabId];
    const tabIds = Object.freeze(
      [...new Set([primaryTabId, ...rawTabIds.map(Number)].filter((n) => Number.isFinite(n)))]
    );
    const rawDomainPolicy = normalizeDomainPolicy(spec.domainPolicy);
    const domainPolicy = Object.freeze({
      allowedDomains: Object.freeze([...rawDomainPolicy.allowedDomains]),
      deniedDomains: Object.freeze([...rawDomainPolicy.deniedDomains]),
    });
    const grant = Object.freeze({
      token,
      tabId: primaryTabId,
      tabIds,
      sessionName: String(spec.sessionName || ""),
      mode,
      closeOnDisconnect: isProtectedTabMode(mode) ? false : Boolean(spec.closeOnDisconnect),
      background: spec.background !== false,
      color: String(spec.color || ""),
      tabGroup: spec.tabGroup !== false,
      downloadPath: String(spec.downloadPath || ""),
      allowBrowserStateMutation: Boolean(spec.allowBrowserStateMutation),
      followPopups: Boolean(spec.followPopups),
      ephemeral: Boolean(spec.ephemeral),
      domainPolicy,
      createdAt: now,
    });
    this._grants.set(token, grant);
    return grant;
  }

  _assertDomainAllowed(url, domainPolicy) {
    const verdict = checkDomainPolicy(url, domainPolicy);
    if (!verdict.allowed) {
      const rawUrl = String(url ?? "");
      const safeUrl = redactUrlSecrets(rawUrl);
      const rawReason = verdict.reason || `domain blocked by pw-chrome policy: ${safeUrl}`;
      const safeReason = rawUrl && safeUrl !== rawUrl ? rawReason.replaceAll(rawUrl, safeUrl) : rawReason;
      const err = new Error(safeReason);
      err.statusCode = 403;
      err.extra = {
        code: "DOMAIN_BLOCKED",
        matchedRule: verdict.matchedRule ?? null,
      };
      throw err;
    }
  }

  _assertExpectedTarget(url, { expectOrigin = "", expectUrl = "" } = {}) {
    const check = checkExpectedTarget(url, { expectOrigin, expectUrl });
    if (!check.ok) {
      const rawActual = String(check.actualUrl ?? "");
      const safeActualUrl = redactUrlSecrets(rawActual);
      const rawReason = check.reason || "target mismatch";
      const safeReason =
        rawActual && safeActualUrl !== rawActual ? rawReason.replaceAll(rawActual, safeActualUrl) : rawReason;
      const err = new Error(safeReason);
      err.statusCode = 409;
      err.extra = {
        code: "TARGET_MISMATCH",
        actualUrl: safeActualUrl,
        actualOrigin: check.actualOrigin ?? "",
        expectedOrigin: check.expectedOrigin ?? (expectOrigin || ""),
        expectedUrl: check.expectedUrl ?? (expectUrl || ""),
      };
      throw err;
    }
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
      if (!p.disposed && !p.ephemeral && p.sessionName === sessionName) count++;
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
      const cdpSessionId = msg.cdpSessionId || "";
      this._telemetry.recordCdpEvent(tabId, msg.method, msg.params, { cdpSessionId });
      for (const p of this.attachments.clientsForTab(tabId)) {
        p.handleExtensionCdpEvent(tabId, cdpSessionId, msg.method, msg.params);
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
      this._telemetry.deleteTab(tabId);
      this.attachments.handleExternalDetach(tabId, reason);
      return;
    }

    if (msg.type === "tab.removed") {
      const tabId = Number(msg.tabId);
      this._telemetry.deleteTab(tabId);
      this.attachments.handleExternalDetach(tabId, "target_closed");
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
      if (typeof msg.followPopups === "boolean") patch.followPopups = msg.followPopups;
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
      const isPopup = Boolean(msg.isPopup);
      if (!sname || !Number.isFinite(tabId)) return;
      const meta = this._sessionMeta.get(sname);
      if (meta && (!isProtectedTabMode(meta.mode) || meta.followPopups || isPopup)) {
        const ids = new Set(Array.isArray(meta.tabIds) ? meta.tabIds : []);
        ids.add(tabId);
        meta.tabIds = [...ids];
        if (isPopup) {
          const popups = new Set(Array.isArray(meta.spawnedPopupTabIds) ? meta.spawnedPopupTabIds : []);
          popups.add(tabId);
          meta.spawnedPopupTabIds = [...popups];
        }
        meta.lastActivityAt = Date.now();
      }
      for (const p of [...this._proxyClients]) {
        if (p.sessionName === sname && (!isProtectedTabMode(p.mode) || p.followPopups)) {
          void p.handleSessionTabCreated(tabId, { isPopup });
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

    // Only treat profiles claimed by bridges of the SAME (browser, canonicalUserDataDir) as taken.
    const myBrowser = String(this.browser || "chrome").toLowerCase();
    const myUdd = canonicalPath(this.userDataDir);
    const claimedDirs = new Set();
    const bridgeDir = path.join(this.stateDir, "bridges");
    try {
      for (const file of fs.readdirSync(bridgeDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(bridgeDir, file), "utf8"));
          if (!meta || meta.instanceId === this.instanceId) continue;
          if (!pidAlive(Number(meta.pid))) continue;
          const metaBrowser = String(meta.browser || "chrome").toLowerCase();
          if (metaBrowser !== myBrowser) continue;
          const metaUdd = meta.userDataDir ? canonicalPath(meta.userDataDir) : "";
          if (myUdd && metaUdd && metaUdd !== myUdd) continue;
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
    const isPipe = process.platform === "win32" || isNamedPipePath(this._paths.socketPath);
    if (!isPipe) {
      ensurePrivateDirSync(path.dirname(this._paths.socketPath));
      try {
        fs.unlinkSync(this._paths.socketPath);
      } catch {}
    }

    this._controlServer = http.createServer((req, res) => void this._handleControlHttp(req, res));
    await new Promise((resolve, reject) => {
      this._controlServer.once("error", reject);
      this._controlServer.listen(this._paths.socketPath, () => {
        if (!isPipe) {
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
      followPopups: Boolean(opts.followPopups),
      ephemeral: Boolean(opts.ephemeral),
      domainPolicy: opts.domainPolicy,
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
    const followPopups =
      typeof knownMeta?.followPopups === "boolean" ? knownMeta.followPopups : grant.followPopups;

    const proxy = new BridgeSingleTabProxy(this, ws, grant.tabId, {
      allowedTabIds: grant.tabIds,
      sessionName,
      mode,
      closeOnDisconnect,
      userExtendedUntil: Number(knownMeta?.userExtendedUntil || 0),
      background,
      color: grant.color,
      tabGroup: grant.tabGroup,
      downloadPath: grant.downloadPath,
      allowBrowserStateMutation: grant.allowBrowserStateMutation,
      followPopups,
      ephemeral: Boolean(grant.ephemeral),
      domainPolicy: grant.domainPolicy,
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
    const ephemeral = Boolean(jsonBody.ephemeral);
    const domainPolicy = normalizeDomainPolicy(jsonBody.domainPolicy);
    const expectOrigin = String(jsonBody.expectOrigin || "").trim();
    const expectUrl = String(jsonBody.expectUrl || "").trim();
    const hasFollowPopups = typeof jsonBody.followPopups === "boolean";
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

    // Attempt unique grey-group re-adoption via session.resume before creating a new tab when requested.
    if (jsonBody.resume === true && session && !hasExplicitTabId && !this._sessionMeta.has(session)) {
      const resumeMode = normalizeSessionMode(
        jsonBody.mode,
        jsonBody.closeOnDisconnect ? "temp-group" : "keep-open"
      );
      const resumePayload = {
        ...callerMeta,
        session,
        color: String(jsonBody.color || ""),
        mode: resumeMode,
        background,
      };
      if (jsonBody.ttlMs !== undefined) resumePayload.ttlMs = jsonBody.ttlMs;
      if (typeof jsonBody.label === "string") resumePayload.label = jsonBody.label;
      if (hasFollowPopups) resumePayload.followPopups = jsonBody.followPopups;
      const resumeRes = await this.requestExtension("session.resume", resumePayload);
      if (resumeRes?.resumed === true && Number.isFinite(Number(resumeRes.tabId))) {
        if (resumeRes.session) this._applySessionProjection(resumeRes.session);
        syncedMeta = this._sessionMeta.get(session) || resumeRes.session || null;
        const resumedTabId = Number(resumeRes.tabId);
        const resumedTabIds = Array.isArray(resumeRes.tabIds)
          ? resumeRes.tabIds.map(Number).filter(Number.isFinite)
          : [resumedTabId];
        mode = normalizeSessionMode(syncedMeta?.mode, resumeMode);
        closeOnDisconnect = isProtectedTabMode(mode)
          ? false
          : typeof syncedMeta?.closeOnDisconnect === "boolean"
            ? syncedMeta.closeOnDisconnect
            : Boolean(jsonBody.closeOnDisconnect);
        background =
          typeof syncedMeta?.background === "boolean" ? syncedMeta.background : background;
        const followPopups = hasFollowPopups
          ? jsonBody.followPopups
          : typeof syncedMeta?.followPopups === "boolean"
            ? syncedMeta.followPopups
            : !isProtectedTabMode(mode);
        color = String(syncedMeta?.color || jsonBody.color || "");
        tabGroup = syncedMeta?.tabGroup !== false;

        let resumedRawUrl = "";
        let resumedTarget = {
          index: -1,
          tabId: resumedTabId,
          targetId: String(resumedTabId),
          shortId: String(resumedTabId),
          title: "",
          url: "",
          ownedBySession: session,
        };
        try {
          const allTabs = await this.listNormalizedTabs({ keepQuery: false });
          const matched = allTabs.find((t) => t.tabId === resumedTabId);
          if (matched) {
            resumedRawUrl = matched.rawUrl || matched.url || "";
            const { rawUrl: _r, ...clean } = matched;
            resumedTarget = clean;
          }
        } catch {}

        try {
          this._assertDomainAllowed(resumedRawUrl, domainPolicy);
          this._assertExpectedTarget(resumedRawUrl, { expectOrigin, expectUrl });
        } catch (policyErr) {
          this._sessionMeta.delete(session);
          await this.requestExtension("session.orphanGroup", { session }).catch(() => {});
          throw policyErr;
        }

        const downloadPath = typeof jsonBody.downloadPath === "string" ? jsonBody.downloadPath : "";
        const grant = this._issueGrant({
          tabId: resumedTabId,
          tabIds: resumedTabIds,
          sessionName: session,
          mode,
          closeOnDisconnect,
          background,
          color,
          tabGroup,
          downloadPath,
          allowBrowserStateMutation,
          followPopups,
          ephemeral,
          domainPolicy,
        });
        const cdpUrl = this.proxyWsUrlForGrant(grant.token);
        const httpBase = this.proxyHttpBaseForGrant(grant.token);
        return {
          ok: true,
          resumed: true,
          created: false,
          session,
          tabId: resumedTabId,
          tabIds: resumedTabIds,
          groupId: resumeRes.groupId ?? null,
          mode,
          closeOnDisconnect,
          followPopups,
          ephemeral,
          ttlMs: syncedMeta?.ttlMs ?? null,
          expiresAt: syncedMeta?.expiresAt ?? null,
          target: resumedTarget,
          grantToken: grant.token,
          wsUrl: cdpUrl,
          cdpUrl,
          httpBase,
        };
      }
      const matchCount = Number(resumeRes?.matchCount || 0);
      if (matchCount > 1) {
        const err = new Error(
          `ambiguous grey tab groups matching session '${session}' (${matchCount} matches); close or rename duplicates before resuming`
        );
        err.statusCode = 409;
        err.extra = { matchCount };
        throw err;
      }
      if (jsonBody.requireResume === true) {
        const err = new Error(`no free grey tab group found to resume session '${session}'`);
        err.statusCode = 404;
        err.extra = { matchCount };
        throw err;
      }
    }

    if (jsonBody.create && !hasExplicitTabId) {
      const requestedUrl = String(jsonBody.createUrl || jsonBody.url || "about:blank");
      this._assertDomainAllowed(requestedUrl, domainPolicy);
      const trimmedRequested = requestedUrl.trim().toLowerCase();
      const isBlankCreate =
        !trimmedRequested ||
        trimmedRequested === "about:blank" ||
        trimmedRequested.startsWith("about:blank#") ||
        trimmedRequested.startsWith("about:blank?");
      if ((expectOrigin || expectUrl) && !isBlankCreate) {
        this._assertExpectedTarget(requestedUrl, { expectOrigin, expectUrl });
      }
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
      this._assertDomainAllowed(targetRawUrl, domainPolicy);
      this._assertExpectedTarget(targetRawUrl, { expectOrigin, expectUrl });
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

    const prevForFollow = session ? this._sessionMeta.get(session) || null : null;
    let followPopups = hasFollowPopups
      ? jsonBody.followPopups
      : typeof prevForFollow?.followPopups === "boolean"
        ? prevForFollow.followPopups
        : !isProtectedTabMode(mode);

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
      const followPopupsChanged = hasFollowPopups && Boolean(prev?.followPopups) !== jsonBody.followPopups;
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

      if (
        !created &&
        alreadyTracked &&
        !followPopupsChanged &&
        (!hasCallerMeta || (preserveExisting && !hasNewProvenance))
      ) {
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
          followPopups,
          tabId: target.tabId,
          tabIds: [...tabIds],
        });
      }
      if (syncedMeta?.mode) {
        mode = normalizeSessionMode(syncedMeta.mode, mode);
        closeOnDisconnect = isProtectedTabMode(mode) ? false : Boolean(syncedMeta.closeOnDisconnect);
      }
      if (typeof syncedMeta?.followPopups === "boolean") {
        followPopups = syncedMeta.followPopups;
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
      followPopups,
      ephemeral,
      domainPolicy,
    });
    const cdpUrl = this.proxyWsUrlForGrant(grant.token);
    const httpBase = this.proxyHttpBaseForGrant(grant.token);

    return {
      ok: true,
      created,
      ...(jsonBody.resume === true ? { resumed: false } : {}),
      session,
      tabId: target.tabId,
      mode,
      closeOnDisconnect,
      followPopups,
      ephemeral,
      ttlMs: syncedMeta?.ttlMs ?? null,
      expiresAt: syncedMeta?.expiresAt ?? null,
      target,
      grantToken: grant.token,
      wsUrl: cdpUrl,
      cdpUrl,
      httpBase,
    };
  }

  async _resolveTelemetryTabId(jsonBody) {
    const hasExplicitTabId =
      jsonBody?.tabId !== undefined && jsonBody?.tabId !== null && String(jsonBody.tabId).trim() !== "";
    if (hasExplicitTabId) {
      const tid = Number(jsonBody.tabId);
      if (!Number.isFinite(tid)) {
        throw new Error(`invalid tabId '${jsonBody.tabId}'`);
      }
      return tid;
    }

    const session = String(jsonBody?.session || "").trim();
    if (!session) {
      throw new Error("tabId or session is required");
    }

    const collectCandidates = (meta) => {
      const ids = [];
      const seen = new Set();
      const pushId = (val) => {
        const n = Number(val);
        if (Number.isFinite(n) && !seen.has(n)) {
          seen.add(n);
          ids.push(n);
        }
      };
      if (Array.isArray(meta?.tabIds)) {
        for (const tid of meta.tabIds) pushId(tid);
      }
      if (meta?.tabId !== undefined) pushId(meta.tabId);
      for (const p of this._proxyClients) {
        if (!p.disposed && p.sessionName === session) {
          for (const tid of p.allowedTabIds) pushId(tid);
        }
      }
      return ids;
    };

    let meta = this._sessionMeta.get(session) || null;
    let candidates = collectCandidates(meta);
    if (candidates.length === 0) {
      try {
        const out = await this.requestExtension("session.list", {});
        if (Array.isArray(out?.sessions)) {
          for (const s of out.sessions) this._applySessionProjection(s);
          meta = this._sessionMeta.get(session) || meta;
          candidates = collectCandidates(meta);
        }
      } catch {}
    }
    if (candidates.length > 0) return candidates[0];

    try {
      const allTabs = await this.listNormalizedTabs({ keepQuery: false });
      const owned = allTabs.filter((t) => t.ownedBySession === session);
      const chosen = owned.find((t) => t.active) || owned[0] || null;
      if (chosen) return chosen.tabId;
    } catch {}

    const err = new Error(`no open tab found for session '${session}'`);
    err.statusCode = 404;
    throw err;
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
        const domainPolicy = normalizeDomainPolicy(jsonBody.domainPolicy);
        this._assertDomainAllowed(requestedUrl, domainPolicy);
        const session = String(jsonBody.session || "");
        const mode = session
          ? normalizeSessionMode(jsonBody.mode, jsonBody.closeOnDisconnect === true ? "temp-group" : "keep-open")
          : "";
        const closeOnDisconnect = session
          ? isProtectedTabMode(mode)
            ? false
            : typeof jsonBody.closeOnDisconnect === "boolean"
              ? jsonBody.closeOnDisconnect
              : mode === "temp-group"
          : false;
        const background =
          typeof jsonBody.background === "boolean"
            ? jsonBody.background
            : jsonBody.active !== undefined
              ? !Boolean(jsonBody.active)
              : true;

        const createParams = {
          url: requestedUrl,
          active: Boolean(jsonBody.active),
          session,
          color: jsonBody.color || "",
          tabGroup: jsonBody.tabGroup !== false,
        };
        if (session) {
          createParams.mode = mode;
          createParams.closeOnDisconnect = closeOnDisconnect;
          createParams.background = background;
          if (jsonBody.ttlMs !== undefined) createParams.ttlMs = jsonBody.ttlMs;
          if (typeof jsonBody.label === "string") createParams.label = jsonBody.label;
          if (jsonBody.meta && typeof jsonBody.meta === "object") {
            for (const f of ["agent", "subagent", "conversationId", "rootConversationId", "workspace", "cwd", "label", "ttlMs"]) {
              if (createParams[f] === undefined && jsonBody.meta[f] !== undefined) {
                createParams[f] = jsonBody.meta[f];
              }
            }
          }
        }

        const created = await this.requestExtension("tabs.create", createParams);
        if (session && created?.session) {
          this._applySessionProjection(created.session);
        }

        const grant = this._issueGrant({
          tabId: created.tabId,
          sessionName: session,
          mode: mode || "existing-tab",
          closeOnDisconnect,
          background,
          color: jsonBody.color || "",
          tabGroup: jsonBody.tabGroup !== false,
          allowBrowserStateMutation: Boolean(jsonBody.allowBrowserStateMutation),
          ephemeral: Boolean(jsonBody.ephemeral),
          domainPolicy,
        });
        const cdpUrl = this.proxyWsUrlForGrant(grant.token);
        reply(200, {
          ok: true,
          tabId: created.tabId,
          targetId: String(created.tabId),
          shortId: String(created.tabId),
          url: stripUrlQuery(created.url || requestedUrl, false),
          groupId: created.groupId ?? null,
          mode: mode || "existing-tab",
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
        if (typeof jsonBody.followPopups === "boolean") extParams.followPopups = jsonBody.followPopups;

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
        if (typeof jsonBody.followPopups === "boolean") patch.followPopups = jsonBody.followPopups;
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

      if (req.method === "POST" && parsed.pathname === "/session-deliverable") {
        const session = String(jsonBody.session || "");
        if (!session) {
          reply(400, { ok: false, error: "session name required" });
          return;
        }
        const out = await this.requestExtension("session.deliverable", {
          session,
          reason: String(jsonBody.reason || "deliverable"),
        });
        if (out?.ok === false) {
          reply(404, { ok: false, error: out.error || `session '${session}' not found` });
          return;
        }
        this._sessionMeta.delete(session);
        this._revokeGrantsForSession(session);
        for (const proxy of [...this._proxyClients]) {
          if (proxy.sessionName === session) {
            proxy.closedByExtension = true;
          }
        }
        reply(200, {
          ok: true,
          ungroupedTabs: Array.isArray(out?.ungroupedTabs) ? out.ungroupedTabs : [],
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/session-keep") {
        const session = String(jsonBody.session || "");
        if (!session) {
          reply(400, { ok: false, error: "session name required" });
          return;
        }
        const extParams = { session };
        if (jsonBody.ttlMs !== undefined) extParams.ttlMs = jsonBody.ttlMs;
        const extRes = await this.requestExtension("session.keep", extParams);
        if (extRes?.ok === false) {
          reply(404, { ok: false, error: extRes.error || `session '${session}' not found` });
          return;
        }
        const patch = {
          ...(extRes?.session && typeof extRes.session === "object" ? extRes.session : {}),
          session,
        };
        if (!isProtectedTabMode(patch.mode)) {
          patch.mode = "keep-open";
          patch.closeOnDisconnect = false;
        }
        this._applySessionProjection(patch);
        reply(200, { ok: true, session: this._sessionMeta.get(session) || extRes?.session || null });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/session-extend") {
        const session = String(jsonBody.session || "");
        if (!session) {
          reply(400, { ok: false, error: "session name required" });
          return;
        }
        const extParams = { session };
        if (jsonBody.deltaMs !== undefined) extParams.deltaMs = Number(jsonBody.deltaMs);
        const extRes = await this.requestExtension("session.extend", extParams);
        if (extRes?.ok === false) {
          reply(404, { ok: false, error: extRes.error || `session '${session}' not found` });
          return;
        }
        if (extRes?.session && typeof extRes.session === "object") {
          this._applySessionProjection({ ...extRes.session, session });
        }
        reply(200, { ok: true, session: this._sessionMeta.get(session) || extRes?.session || null });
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

      if (req.method === "POST" && parsed.pathname === "/telemetry/console") {
        const tabId = await this._resolveTelemetryTabId(jsonBody);
        const attached = this.attachments.isAttached(tabId);
        if (jsonBody.enableCapture === true && attached) {
          await Promise.all([
            this.requestExtension("cdp.send", {
              tabId,
              cdpSessionId: "",
              method: "Runtime.enable",
              params: {},
            }).catch(() => {}),
            this.requestExtension("cdp.send", {
              tabId,
              cdpSessionId: "",
              method: "Log.enable",
              params: {},
            }).catch(() => {}),
          ]);
        }
        const out = this._telemetry.queryConsole(tabId, {
          onlyErrors: Boolean(jsonBody.onlyErrors),
          pattern: jsonBody.pattern || "",
          clear: Boolean(jsonBody.clear),
          limit: jsonBody.limit,
        });
        reply(200, { ok: true, tabId, attached, ...out });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/telemetry/network") {
        const tabId = await this._resolveTelemetryTabId(jsonBody);
        const attached = this.attachments.isAttached(tabId);
        if (jsonBody.enableCapture === true && attached) {
          await this.requestExtension("cdp.send", {
            tabId,
            cdpSessionId: "",
            method: "Network.enable",
            params: {},
          }).catch(() => {});
        }
        const out = this._telemetry.queryNetwork(tabId, {
          urlPattern: jsonBody.urlPattern || "",
          statusMin: jsonBody.statusMin,
          failedOnly: Boolean(jsonBody.failedOnly),
          clear: Boolean(jsonBody.clear),
          limit: jsonBody.limit,
        });
        reply(200, { ok: true, tabId, attached, ...out });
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
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
      reply(status, {
        ok: false,
        error: err?.message || String(err),
        ...(err?.extra && typeof err.extra === "object" ? err.extra : {}),
      });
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
      const isPipe = process.platform === "win32" || isNamedPipePath(this._paths.socketPath);
      if (!this._socketReplaced && !isPipe) {
        try {
          if (this._ownSocketIno === null) {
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
    this._telemetry.clearAll();
    this.emit("closed");
  }
}

// ---------------------------------------------------------------------------
// CLI Client Discovery & Multi-Browser Installation Helpers
// ---------------------------------------------------------------------------

function normalizeListBridgesArgs(stateDirOrOpts, opts) {
  if (stateDirOrOpts && typeof stateDirOrOpts === "object") {
    return {
      stateDir: stateDirOrOpts.stateDir || defaultStateDir(),
      browser: String(stateDirOrOpts.browser || "").trim().toLowerCase(),
      userDataDir: String(stateDirOrOpts.userDataDir || "").trim(),
      dataDir: stateDirOrOpts.dataDir || defaultDataDir(),
    };
  }
  return {
    stateDir: stateDirOrOpts || defaultStateDir(),
    browser: String(opts?.browser || "").trim().toLowerCase(),
    userDataDir: String(opts?.userDataDir || "").trim(),
    dataDir: opts?.dataDir || defaultDataDir(),
  };
}

export async function listLiveBridges(stateDirOrOpts = defaultStateDir(), opts = {}) {
  const { stateDir, browser: wantBrowser, userDataDir, dataDir } = normalizeListBridgesArgs(
    stateDirOrOpts,
    opts
  );
  const wantUdd = userDataDir ? canonicalPath(userDataDir) : "";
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
      if (meta?.socketPath && !isNamedPipePath(meta.socketPath)) {
        try {
          fs.unlinkSync(meta.socketPath);
        } catch {}
      }
      return null;
    }

    // Early filter by (browser, canonicalUserDataDir) before dialing unrelated browser sockets.
    const metaBrowser = String(meta.browser || "chrome").toLowerCase();
    if (wantBrowser && metaBrowser !== wantBrowser) return null;
    if (wantUdd && meta.userDataDir && canonicalPath(meta.userDataDir) !== wantUdd) return null;

    try {
      const live = await unixRequest(meta.socketPath, "GET", "/status", null, 1500);
      if (!live?.ok) return null;
      const merged = { ...meta, ...live };

      const liveBrowser = String(merged.browser || "chrome").toLowerCase();
      if (wantBrowser && liveBrowser !== wantBrowser) return null;
      const liveUdd = merged.userDataDir ? canonicalPath(merged.userDataDir) : "";
      if (wantUdd && liveUdd && liveUdd !== wantUdd) return null;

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

export async function findBridgeForProfile(stateDirOrOpts, profile, opts = {}) {
  let stateDir;
  let targetProfile;
  let browser;
  let userDataDir;
  let dataDir;

  if (stateDirOrOpts && typeof stateDirOrOpts === "object") {
    stateDir = stateDirOrOpts.stateDir || defaultStateDir();
    targetProfile = stateDirOrOpts.profile || {
      dir: stateDirOrOpts.profileDir || "",
      name: stateDirOrOpts.profileName || "",
    };
    browser = stateDirOrOpts.browser || "";
    userDataDir = stateDirOrOpts.userDataDir || "";
    dataDir = stateDirOrOpts.dataDir || defaultDataDir();
  } else {
    stateDir = stateDirOrOpts || defaultStateDir();
    targetProfile = profile || {};
    browser = opts?.browser || "";
    userDataDir = opts?.userDataDir || "";
    dataDir = opts?.dataDir || defaultDataDir();
  }

  const bridges = await listLiveBridges(stateDir, { browser, userDataDir, dataDir });
  if (bridges.length === 0) return null;
  const targetDir = String(targetProfile?.dir || "").toLowerCase();
  const targetName = String(targetProfile?.name || "").toLowerCase();
  if (targetDir) {
    const byDir = bridges.find((b) => b.profileDir && b.profileDir.toLowerCase() === targetDir);
    if (byDir) return byDir;
  }
  if (targetName) {
    const byName = bridges.find((b) => b.profileName && b.profileName.toLowerCase() === targetName);
    if (byName) return byName;
  }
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
  platform = process.platform,
  env = process.env,
} = {}) {
  const normalizedBrowser = String(browser || "chrome").toLowerCase();
  if (!SUPPORTED_BROWSERS.has(normalizedBrowser)) {
    throw new Error(`unsupported browser channel: ${browser}`);
  }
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

  const effectiveUserDataDir =
    userDataDir || defaultUserDataDirForBrowser(normalizedBrowser, { platform, env });
  const launcherPath = nativeHostLauncherPath({ dataDir, browser: normalizedBrowser, platform });

  const args = [
    "serve",
    `--browser=${normalizedBrowser}`,
    `--state-dir=${stateDir}`,
    ...(effectiveUserDataDir ? [`--user-data-dir=${effectiveUserDataDir}`] : []),
    ...extraExtensionIds.filter(Boolean).map((id) => `--extra-ext-id=${id}`),
  ];

  if (platform === "win32") {
    const quoteCmd = (a) => `"${String(a).replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
    const quotedArgs = args.map(quoteCmd).join(" ");
    const bat = `@echo off\r\nrem ${NATIVE_LAUNCHER_MARKER}\r\n"${process.execPath}" "${NATIVE_HOST_SCRIPT_PATH}" ${quotedArgs} %*\r\n`;
    writeFileAtomic(launcherPath, bat, 0o755);
  } else {
    const quotedArgs = args.map(shellQuote).join(" ");
    const sh = `#!/bin/sh\n${NATIVE_LAUNCHER_MARKER}\nexec ${shellQuote(process.execPath)} ${shellQuote(NATIVE_HOST_SCRIPT_PATH)} ${quotedArgs} "$@"\n`;
    writeFileAtomic(launcherPath, sh, 0o755);
  }

  const allowedOrigins = knownBridgeExtIds(extraExtensionIds, env).map((id) => `chrome-extension://${id}/`);
  const manifestPath = nativeMessagingManifestPath(normalizedBrowser, { platform, env, dataDir });
  const manifestObj = {
    name: BRIDGE_HOST_NAME,
    description: "pw-chrome Native Messaging Bridge",
    path: launcherPath,
    type: "stdio",
    allowed_origins: allowedOrigins,
  };
  writeFileAtomic(manifestPath, JSON.stringify(manifestObj, null, 2) + "\n", 0o644);

  if (platform === "win32" && process.platform === "win32") {
    const regKey = windowsRegistryKeyForBrowser(normalizedBrowser, BRIDGE_HOST_NAME);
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
    browser: normalizedBrowser,
    userDataDir: effectiveUserDataDir,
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

export function installAllBridges({
  stateDir = defaultStateDir(),
  dataDir = defaultDataDir(),
  extraExtensionIds = [],
  extensionSourceDir = "",
  platform = process.platform,
  env = process.env,
  browsers = null,
} = {}) {
  const detectedList = Array.isArray(browsers)
    ? browsers.map((b) => ({
        browser: String(b).toLowerCase(),
        userDataDir: defaultUserDataDirForBrowser(b, { platform, env }),
      }))
    : detectInstalledBrowsers({ platform, env });

  const detectedMap = new Map(detectedList.map((d) => [d.browser, d]));
  const installed = [];
  const skipped = [];

  for (const ch of Object.keys(BROWSER_CHANNELS)) {
    const hit = detectedMap.get(ch);
    if (!hit) {
      skipped.push({ browser: ch, reason: "not installed" });
      continue;
    }
    const meta = installBridge({
      browser: ch,
      userDataDir: hit.userDataDir || "",
      stateDir,
      dataDir,
      extraExtensionIds,
      extensionSourceDir,
      platform,
      env,
    });
    installed.push(meta);
  }

  return {
    ok: true,
    installed,
    skipped,
    dataDir,
    stateDir,
  };
}

export function bridgeInstallStatus({
  browser = "chrome",
  dataDir = defaultDataDir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const normalizedBrowser = String(browser || "chrome").toLowerCase();
  const manifestPath = nativeMessagingManifestPath(normalizedBrowser, { platform, env, dataDir });
  const extensionDir = path.join(dataDir, "extension");
  let launcherPath = nativeHostLauncherPath({ dataDir, browser: normalizedBrowser, platform });
  const manifestExists = fs.existsSync(manifestPath);

  // Support pre-Phase-2 legacy shared launcher if the existing manifest still points to it.
  if (manifestExists && !fs.existsSync(launcherPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (m?.path && fs.existsSync(m.path)) launcherPath = m.path;
    } catch {}
  }

  const launcherExists = fs.existsSync(launcherPath);
  const extensionExists = fs.existsSync(path.join(extensionDir, "manifest.json"));
  let installedMeta = null;
  try {
    installedMeta = JSON.parse(fs.readFileSync(path.join(dataDir, "bridge-install.json"), "utf8"));
  } catch {}
  return {
    installed: manifestExists && launcherExists,
    browser: normalizedBrowser,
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

function hasOtherInstalledBrowserManifest(excludingBrowser, { dataDir = defaultDataDir(), platform = process.platform, env = process.env } = {}) {
  const skip = String(excludingBrowser || "chrome").toLowerCase();
  for (const ch of SUPPORTED_BROWSERS) {
    if (ch === skip) continue;
    const p = nativeMessagingManifestPath(ch, { platform, env, dataDir });
    if (fs.existsSync(p)) return true;
    if (platform === "win32" && process.platform === "win32") {
      const regKey = windowsRegistryKeyForBrowser(ch, BRIDGE_HOST_NAME);
      const q = spawnSync("reg", ["query", regKey], { encoding: "utf8" });
      if (q.status === 0) return true;
    }
  }
  return false;
}

export function uninstallBridge({
  browser = "chrome",
  dataDir = defaultDataDir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const normalizedBrowser = String(browser || "chrome").toLowerCase();
  const manifestPath = nativeMessagingManifestPath(normalizedBrowser, { platform, env, dataDir });
  const extensionDir = path.join(dataDir, "extension");
  const perBrowserLauncher = nativeHostLauncherPath({ dataDir, browser: normalizedBrowser, platform });
  const legacyLauncher = legacyNativeHostLauncherPath({ dataDir, platform });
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

  if (platform === "win32" && process.platform === "win32") {
    spawnSync("reg", ["delete", windowsRegistryKeyForBrowser(normalizedBrowser, BRIDGE_HOST_NAME), "/f"], {
      encoding: "utf8",
    });
  }

  const removeOwnedLauncher = (p) => {
    if (!fs.existsSync(p)) return;
    try {
      const head = fs.readFileSync(p, "utf8").slice(0, 256);
      if (head.includes(NATIVE_LAUNCHER_MARKER)) {
        fs.unlinkSync(p);
        removed.push(p);
      }
    } catch {}
  };

  // Always remove THIS browser's dedicated per-browser launcher.
  removeOwnedLauncher(perBrowserLauncher);

  // Only remove shared legacy launcher / extension / install meta when no other browser remains installed.
  if (!hasOtherInstalledBrowserManifest(normalizedBrowser, { dataDir, platform, env })) {
    removeOwnedLauncher(legacyLauncher);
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
