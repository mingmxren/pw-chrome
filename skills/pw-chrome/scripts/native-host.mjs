#!/usr/bin/env node
/**
 * native-host.mjs - Chrome Native Messaging Host & Per-Profile Single-Tab CDP Relay for pw-chrome.
 *
 * Spawned directly by Chrome via Native Messaging (stdin/stdout length-prefixed JSON pipe).
 * IMPORTANT: stdout is strictly reserved for the Native Messaging binary framing protocol.
 * Never write logs to process.stdout in daemon mode.
 *
 * Exposes two local interfaces per connected Chrome profile:
 *   1. Private 0600 Unix domain socket (control plane): /status, /tabs, /focus, /close, /new,
 *      /proxy-url, /session-close, /bind.
 *   2. Loopback token-authenticated single-tab CDP WebSocket proxy (127.0.0.1:<port>) that
 *      translates standard CDP for `@playwright/cli --cdp=...` into per-tab extension
 *      `chrome.debugger` commands without waking other tabs or prompting Chrome dialogs.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  filterPages,
  isDebuggableUrl,
  resolveSingleTarget,
  stripUrlQuery,
  unixRequest,
  wsAcceptUpgrade,
} from "./lib/ipc.mjs";

export const BRIDGE_HOST_NAME = "io.mingmxren.pw_chrome";
export const BRIDGE_EXT_ID = "fenjhgogkgnknjekldebkpnfigceebkf";
// Official Chrome Web Store Extension ID for PW Browser Bridge (authorized alongside unpacked dev ID).
export const BRIDGE_CWS_EXT_ID = "pnodennfpmfbcaehhnahdhaclfbpngpi";
export const BRIDGE_CWS_STORE_URL = `https://chromewebstore.google.com/detail/${BRIDGE_CWS_EXT_ID}`;
export const BRIDGE_GITHUB_URL = "https://github.com/mingmxren/pw-chrome";
export const BRIDGE_RELEASES_URL = "https://github.com/mingmxren/pw-chrome/releases";
const NATIVE_LAUNCHER_MARKER = "# pw-chrome-native-host-v1";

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
const HOST_CHUNK_THRESHOLD = 850_000; // Chrome host->extension limit is 1 MiB
const HOST_CHUNK_SIZE = 700_000;

const SCRIPT_PATH = fs.realpathSync(fileURLToPath(import.meta.url));
// Only exists inside a full git clone of mingmxren/pw-chrome (not bundled inside skills/pw-chrome/).
const EXTENSION_REPO_DIR = path.resolve(path.dirname(SCRIPT_PATH), "..", "..", "..", "extension");

// ---------------------------------------------------------------------------
// Chrome Native Messaging Binary Framing (4-byte LE uint32 + UTF-8 JSON)
// ---------------------------------------------------------------------------

export function encodeNativeMessage(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export class NativeMessageDecoder extends EventEmitter {
  constructor() {
    super();
    this._chunks = [];
    this._buffered = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    this._buffered += chunk.length;
    this._drain();
  }

  _consume() {
    if (this._chunks.length === 1) return this._chunks[0];
    const merged = Buffer.concat(this._chunks, this._buffered);
    this._chunks = [merged];
    return merged;
  }

  _drain() {
    while (this._buffered >= 4) {
      const buf = this._consume();
      const len = buf.readUInt32LE(0);
      if (len > 64 * 1024 * 1024) {
        this.emit("error", new Error(`Native Messaging frame too large: ${len} bytes`));
        this._chunks = [];
        this._buffered = 0;
        return;
      }
      if (buf.length < 4 + len) return;
      const bodyBuf = buf.subarray(4, 4 + len);
      const rest = buf.subarray(4 + len);
      this._chunks = rest.length > 0 ? [rest] : [];
      this._buffered = rest.length;
      try {
        const msg = JSON.parse(bodyBuf.toString("utf8"));
        this.emit("message", msg);
      } catch (err) {
        this.emit("error", new Error(`invalid JSON in Native Messaging frame: ${err.message}`));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Path, Browser & Profile Discovery Helpers
// ---------------------------------------------------------------------------

function expandTilde(p) {
  if (!p) return "";
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function sanitizeKey(raw) {
  const clean = String(raw || "default")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return clean || "default";
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {}
  fs.renameSync(tmp, filePath);
}

export function defaultDataDir(env = process.env) {
  if (env.PW_CHROME_DATA_DIR) return expandTilde(env.PW_CHROME_DATA_DIR);
  if (process.platform === "win32") {
    const localApp = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localApp, "pw-chrome");
  }
  const base = env.XDG_DATA_HOME ? expandTilde(env.XDG_DATA_HOME) : path.join(os.homedir(), ".local", "share");
  return path.join(base, "pw-chrome");
}

export function defaultStateDir(env = process.env) {
  if (env.PW_CHROME_STATE_DIR) return expandTilde(env.PW_CHROME_STATE_DIR);
  const base = env.XDG_STATE_HOME ? expandTilde(env.XDG_STATE_HOME) : path.join(os.homedir(), ".local", "state");
  return path.join(base, "pw-chrome");
}

export function nativeMessagingManifestPath(browser = "chrome", env = process.env) {
  const home = env.HOME ? expandTilde(env.HOME) : os.homedir();
  const b = String(browser || "chrome").toLowerCase();
  if (process.platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    const dirMap = {
      chrome: path.join(base, "Google", "Chrome", "NativeMessagingHosts"),
      "chrome-beta": path.join(base, "Google", "Chrome Beta", "NativeMessagingHosts"),
      "chrome-dev": path.join(base, "Google", "Chrome Dev", "NativeMessagingHosts"),
      "chrome-canary": path.join(base, "Google", "Chrome Canary", "NativeMessagingHosts"),
      msedge: path.join(base, "Microsoft Edge", "NativeMessagingHosts"),
      "msedge-beta": path.join(base, "Microsoft Edge Beta", "NativeMessagingHosts"),
      "msedge-dev": path.join(base, "Microsoft Edge Dev", "NativeMessagingHosts"),
      "msedge-canary": path.join(base, "Microsoft Edge Canary", "NativeMessagingHosts"),
    };
    const dir = dirMap[b] || dirMap.chrome;
    return path.join(dir, `${BRIDGE_HOST_NAME}.json`);
  }
  if (process.platform === "win32") {
    return path.join(defaultDataDir(env), `${BRIDGE_HOST_NAME}.json`);
  }
  const cfgHome = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || path.join(home, ".config");
  const dirMap = {
    chrome: path.join(cfgHome, "google-chrome", "NativeMessagingHosts"),
    "chrome-beta": path.join(cfgHome, "google-chrome-beta", "NativeMessagingHosts"),
    "chrome-dev": path.join(cfgHome, "google-chrome-unstable", "NativeMessagingHosts"),
    "chrome-canary": path.join(cfgHome, "google-chrome-canary", "NativeMessagingHosts"),
    msedge: path.join(cfgHome, "microsoft-edge", "NativeMessagingHosts"),
    "msedge-beta": path.join(cfgHome, "microsoft-edge-beta", "NativeMessagingHosts"),
    "msedge-dev": path.join(cfgHome, "microsoft-edge-dev", "NativeMessagingHosts"),
    "msedge-canary": path.join(cfgHome, "microsoft-edge-canary", "NativeMessagingHosts"),
  };
  const dir = dirMap[b] || dirMap.chrome;
  return path.join(dir, `${BRIDGE_HOST_NAME}.json`);
}

function windowsRegistryKeyForBrowser(browser = "chrome") {
  const b = String(browser || "chrome").toLowerCase();
  if (b.startsWith("msedge")) {
    return `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${BRIDGE_HOST_NAME}`;
  }
  return `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${BRIDGE_HOST_NAME}`;
}

export function bridgePaths(stateDir, key) {
  const dir = path.join(stateDir, "bridges");
  const safe = sanitizeKey(key);
  let socketPath = path.join(dir, `${safe}.sock`);
  if (process.platform !== "win32" && Buffer.byteLength(socketPath, "utf8") >= 96) {
    const uid = typeof process.getuid === "function" ? process.getuid() : "u";
    const hash = crypto
      .createHash("sha256")
      .update(`bridge\0${stateDir}\0${safe}`)
      .digest("hex")
      .slice(0, 16);
    const shortDir = path.join(os.tmpdir(), `pwcb-${uid}`);
    fs.mkdirSync(shortDir, { recursive: true, mode: 0o700 });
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
  } catch {
    return false;
  }
}

export function isBridgeExtInstalledInProfile(profilePath, extIds = knownBridgeExtIds()) {
  const ids = Array.isArray(extIds) && extIds.length > 0 ? extIds : knownBridgeExtIds();
  for (const id of ids) {
    if (fs.existsSync(path.join(profilePath, "Extensions", id))) return true;
  }
  for (const prefName of ["Preferences", "Secure Preferences"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(profilePath, prefName), "utf8"));
      const settings = parsed?.extensions?.settings;
      if (!settings || typeof settings !== "object") continue;
      for (const id of ids) {
        const rec = settings[id];
        if (rec && typeof rec === "object" && Object.keys(rec).length > 0 && rec.state !== 0) {
          return true;
        }
      }
    } catch {}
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
  // Include all profile directories registered in Chrome Local State (handles custom --profile-directory=Test, etc.)
  for (const key of Object.keys(cache)) {
    if (entrySet.has(key)) dirSet.add(key);
  }
  // Always include standard Default / Profile N directories even if Local State is absent or delayed.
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
        try {
          const buf = fs.readFileSync(path.join(storageDir, file));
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

export function readChromeProfileInfos(userDataDir, extIds = knownBridgeExtIds()) {
  if (!userDataDir || !fs.existsSync(userDataDir)) return [];
  const infoCache = readLocalStateInfoCache(userDataDir);
  const dirs = listCandidateProfileDirs(userDataDir, infoCache);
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

// ---------------------------------------------------------------------------
// Bridge Server (In-Memory Core + Single-Tab Filtered CDP Proxy)
// ---------------------------------------------------------------------------

function normalizeExtensionTab(raw, index, keepQuery = false) {
  const tabId = Number(raw.tabId);
  const rawUrl = String(raw.url || "");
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
    contextId: String(raw.groupTitle || raw.windowId || "default"),
    shortContext: raw.groupTitle
      ? String(raw.groupTitle).slice(0, 12)
      : raw.windowId != null
        ? `w${raw.windowId}`
        : "-",
    title: String(raw.title || "").trim(),
    url: stripUrlQuery(rawUrl, keepQuery),
    rawUrl,
    attached: Boolean(raw.attached),
    ownedBySession: String(raw.ownedBySession || ""),
  };
}

export function formatBridgeTabTable(tabs) {
  const header = ["IDX", "TAB", "GROUP", "STATE", "TITLE", "URL"];
  const rows = [
    header,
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
  const widths = header.map((_, col) =>
    rows.reduce((max, row) => Math.max(max, row[col].length), 0)
  );
  return rows
    .map((row) =>
      row
        .map((val, i) => (i < row.length - 1 ? val.padEnd(widths[i], " ") : val))
        .join("  ")
    )
    .join("\n");
}

export class BridgeServer extends EventEmitter {
  /**
   * @param {object} opts
   * @param {(msg: object) => void} opts.sendExtensionMessage
   * @param {string} [opts.stateDir]
   * @param {string} [opts.browser]
   * @param {string} [opts.userDataDir]
   * @param {string[]} [opts.extraExtensionIds]
   * @param {(line: string) => void} [opts.log]
   */
  constructor({
    sendExtensionMessage,
    stateDir = defaultStateDir(),
    browser = "chrome",
    userDataDir = "",
    extraExtensionIds = [],
    log = () => {},
  }) {
    super();
    this._sendRaw = sendExtensionMessage;
    this.stateDir = stateDir;
    this.browser = browser;
    this.userDataDir = userDataDir;
    this.extIds = knownBridgeExtIds(extraExtensionIds);
    this.log = log;

    this.startedAt = Date.now();
    this.proxyToken = crypto.randomBytes(24).toString("hex");
    this.instanceId = "";
    this.probeNonce = "";
    this.extVersion = "";
    this.binding = null; // { profileDir, profileName }
    this.paused = false;

    this._nextReqId = 1;
    this._pending = new Map();
    this._proxyServer = null;
    this._proxyPort = 0;
    this._controlServer = null;
    this._paths = null;
    this._closed = false;

    // Track proxy clients and per-tab attach refcounts
    this._proxyClients = new Set();
    // tabId -> Set<BridgeSingleTabProxy>
    this._proxiesByTab = new Map();
    // tabId -> { targetInfo }
    this._attachedTabs = new Map();
    // sessionName -> SessionRecord mirror (kept in sync with extension)
    this._sessionMeta = new Map();
    this._autoBindTimers = [];
  }

  get proxyPort() {
    return this._proxyPort;
  }

  get socketPath() {
    return this._paths?.socketPath || "";
  }

  get metaPath() {
    return this._paths?.metaPath || "";
  }

  _sendToExtension(msg) {
    if (this._closed) return;
    const serialized = JSON.stringify(msg);
    if (Buffer.byteLength(serialized, "utf8") <= HOST_CHUNK_THRESHOLD) {
      this._sendRaw(msg);
      return;
    }
    const chunkId = crypto.randomBytes(8).toString("hex");
    const total = Math.ceil(serialized.length / HOST_CHUNK_SIZE);
    for (let index = 0; index < total; index++) {
      this._sendRaw({
        type: "chunk",
        chunkId,
        index,
        total,
        data: serialized.slice(index * HOST_CHUNK_SIZE, (index + 1) * HOST_CHUNK_SIZE),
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

  async handleExtensionMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "hello") {
      this.instanceId = String(msg.instanceId || crypto.randomUUID());
      this.probeNonce = String(msg.probeNonce || "");
      this.extVersion = String(msg.extVersion || "");
      this.paused = Boolean(msg.paused);
      const initialBinding =
        msg.binding && msg.binding.profileDir
          ? {
              profileDir: String(msg.binding.profileDir),
              profileName: String(msg.binding.profileName || msg.binding.profileDir),
            }
          : null;
      this.binding = this._resolveBinding(initialBinding);
      this._sendToExtension({
        type: "host.hello",
        binding: this.binding,
      });
      await this._ensureServersStarted();
      this._writeMeta();
      if (!this.binding) this._scheduleAutoBindRetry();
      this.emit("ready", this.statusSummary());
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
      const proxies = this._proxiesByTab.get(tabId);
      if (proxies) {
        for (const p of proxies) {
          p.handleExtensionCdpEvent(tabId, msg.cdpSessionId || "", msg.method, msg.params);
        }
      }
      return;
    }

    if (msg.type === "cdp.detached") {
      const tabId = Number(msg.tabId);
      this._attachedTabs.delete(tabId);
      const proxies = this._proxiesByTab.get(tabId);
      if (proxies) {
        for (const p of [...proxies]) {
          p.handleExtensionDetached(tabId, msg.reason || "canceled_by_user");
        }
      }
      return;
    }

    if (msg.type === "tab.removed") {
      const tabId = Number(msg.tabId);
      this._attachedTabs.delete(tabId);
      const proxies = this._proxiesByTab.get(tabId);
      if (proxies) {
        for (const p of [...proxies]) {
          p.handleExtensionDetached(tabId, "target_closed");
        }
      }
      return;
    }

    if (msg.type === "session.updated") {
      const sname = String(msg.session || "");
      if (!sname) return;
      const prev = this._sessionMeta.get(sname) || { session: sname };
      const next = {
        ...prev,
        ...(msg.mode ? { mode: String(msg.mode) } : {}),
        ...(typeof msg.closeOnDisconnect === "boolean" ? { closeOnDisconnect: msg.closeOnDisconnect } : {}),
        ...(typeof msg.closeOnExpire === "boolean" ? { closeOnExpire: msg.closeOnExpire } : {}),
        ...(msg.expiresAt !== undefined ? { expiresAt: msg.expiresAt } : {}),
        ...(Number.isFinite(Number(msg.userExtendedUntil))
          ? { userExtendedUntil: Number(msg.userExtendedUntil) }
          : {}),
      };
      this._sessionMeta.set(sname, next);
      for (const p of this._proxyClients) {
        if (p.sessionName === sname) {
          if (msg.mode) p.mode = String(msg.mode);
          if (typeof msg.closeOnDisconnect === "boolean") p.closeOnDisconnect = msg.closeOnDisconnect;
          if (Number.isFinite(Number(msg.userExtendedUntil))) {
            p.userExtendedUntil = Number(msg.userExtendedUntil);
          }
        }
      }
      return;
    }

    if (msg.type === "session.closed") {
      const sname = String(msg.session || "");
      if (!sname) return;
      this._sessionMeta.delete(sname);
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
      if (meta && meta.mode !== "existing-tab") {
        const ids = new Set(Array.isArray(meta.tabIds) ? meta.tabIds : []);
        ids.add(tabId);
        meta.tabIds = [...ids];
        meta.lastActivityAt = Date.now();
      }
      for (const p of [...this._proxyClients]) {
        if (p.sessionName === sname && p.mode !== "existing-tab") {
          void p.handleSessionChildTabCreated(tabId);
        }
      }
      return;
    }
  }

  _resolveBinding(existing) {
    const profiles = readChromeProfileInfos(this.userDataDir, this.extIds);

    // 1. Primary deterministic identification: match our probeNonce / instanceId directly inside
    //    <userDataDir>/<profileDir>/Local Extension Settings/<extId>/*.log (works with N profiles!).
    const probedDir = findProfileDirByStorageProbe(
      this.userDataDir,
      this.extIds,
      [this.probeNonce, this.instanceId]
    );
    if (probedDir) {
      const match = profiles.find((p) => p.dir.toLowerCase() === probedDir.toLowerCase());
      return {
        profileDir: match ? match.dir : probedDir,
        profileName: match ? match.name : probedDir,
      };
    }

    if (existing?.profileDir) {
      const match = profiles.find((p) => p.dir.toLowerCase() === existing.profileDir.toLowerCase());
      return {
        profileDir: match ? match.dir : existing.profileDir,
        profileName: match ? match.name : existing.profileName || existing.profileDir,
      };
    }
    if (profiles.length === 0) return null;

    // Collect profileDirs already bound by OTHER live native-host processes.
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
    // Chrome flushes newly loaded unpacked extension entries to Preferences asynchronously.
    // Retry auto-binding briefly so first-time installs bind without manual intervention.
    for (const delayMs of [300, 1200, 3500]) {
      const t = setTimeout(() => {
        if (this._closed || this.binding) return;
        const resolved = this._resolveBinding(null);
        if (!resolved) return;
        this.binding = resolved;
        this._writeMeta();
        this._sendToExtension({
          type: "host.hello",
          binding: this.binding,
        });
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
      attachedTabs: this._attachedTabs.size,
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
    fs.mkdirSync(this._paths.dir, { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(this._paths.socketPath);
    } catch {}

    this._controlServer = http.createServer((req, res) => void this._handleControlHttp(req, res));
    await new Promise((resolve, reject) => {
      this._controlServer.once("error", reject);
      this._controlServer.listen(this._paths.socketPath, () => {
        try {
          fs.chmodSync(this._paths.socketPath, 0o600);
        } catch {}
        resolve();
      });
    });
  }

  _verifyToken(candidate) {
    const a = Buffer.from(String(candidate || ""), "utf8");
    const b = Buffer.from(this.proxyToken, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  proxyWsUrlForTab(tabId, opts = {}) {
    const qs = new URLSearchParams();
    if (opts.session) qs.set("session", String(opts.session));
    if (opts.mode) qs.set("mode", String(opts.mode));
    if (opts.closeOnDisconnect) qs.set("closeOnDisconnect", "1");
    if (opts.background) qs.set("background", "1");
    if (opts.color) qs.set("color", String(opts.color));
    if (opts.tabGroup === false) qs.set("tabGroup", "0");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return `ws://127.0.0.1:${this._proxyPort}/cdp/${this.proxyToken}/${encodeURIComponent(String(tabId))}${suffix}`;
  }

  async ensureTabAttached(tabId, proxy, { waitForCommit = false } = {}) {
    const id = Number(tabId);
    let set = this._proxiesByTab.get(id);
    if (!set) {
      set = new Set();
      this._proxiesByTab.set(id, set);
    }
    set.add(proxy);

    const existing = this._attachedTabs.get(id);
    if (existing) return existing;

    const res = await this.requestExtension("cdp.attach", {
      tabId: id,
      session: proxy?.sessionName || "",
      waitForCommit: Boolean(waitForCommit),
    });
    const entry = {
      tabId: id,
      targetInfo: res.targetInfo || {
        targetId: `tab-${id}`,
        type: "page",
        title: "",
        url: "",
        attached: true,
        browserContextId: "default",
      },
    };
    this._attachedTabs.set(id, entry);
    return entry;
  }

  async releaseTabAttach(tabId, proxy, { skipRemoteDetach = false } = {}) {
    const id = Number(tabId);
    const set = this._proxiesByTab.get(id);
    if (set) {
      set.delete(proxy);
      if (set.size > 0) return;
      this._proxiesByTab.delete(id);
    }
    if (this._attachedTabs.has(id)) {
      this._attachedTabs.delete(id);
      if (!skipRemoteDetach) {
        await this.requestExtension("cdp.detach", { tabId: id }).catch(() => {});
      }
    }
  }

  async listNormalizedTabs({ keepQuery = false } = {}) {
    const res = await this.requestExtension("tabs.list", {});
    const rawTabs = Array.isArray(res?.tabs) ? res.tabs : [];
    return rawTabs.map((t, index) => normalizeExtensionTab(t, index, keepQuery));
  }

  _handleProxyHttp(req, res) {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (
      parts.length === 5 &&
      parts[0] === "cdp" &&
      this._verifyToken(parts[1]) &&
      parts[3] === "json" &&
      parts[4] === "version"
    ) {
      const tabId = decodeURIComponent(parts[2]);
      const qs = parsed.search || "";
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(
        JSON.stringify({
          Browser: "Chrome/pw-chrome-bridge",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: `ws://127.0.0.1:${this._proxyPort}/cdp/${this.proxyToken}/${encodeURIComponent(tabId)}${qs}`,
        })
      );
      return;
    }
    res.writeHead(404, { Connection: "close" });
    res.end("not found");
  }

  _handleProxyUpgrade(req, socket, head) {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length !== 3 || parts[0] !== "cdp" || !this._verifyToken(parts[1])) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const tabId = Number.parseInt(decodeURIComponent(parts[2]), 10);
    if (!Number.isFinite(tabId)) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const ws = wsAcceptUpgrade(req, socket, head);
    if (!ws) return;
    const sessionName = parsed.searchParams.get("session") || "";
    const qsClose = parsed.searchParams.get("closeOnDisconnect") === "1";
    const qsMode = parsed.searchParams.get("mode") || (qsClose ? "temp-group" : sessionName ? "keep-open" : "existing-tab");
    const knownMeta = sessionName ? this._sessionMeta.get(sessionName) : null;
    const mode = knownMeta?.mode || qsMode;
    const closeOnDisconnect =
      mode === "existing-tab"
        ? false
        : typeof knownMeta?.closeOnDisconnect === "boolean"
          ? knownMeta.closeOnDisconnect
          : qsClose;
    const proxy = new BridgeSingleTabProxy(this, ws, tabId, {
      sessionName,
      mode,
      closeOnDisconnect,
      userExtendedUntil: Number(knownMeta?.userExtendedUntil || 0),
      background: parsed.searchParams.get("background") === "1",
      color: parsed.searchParams.get("color") || "",
      tabGroup: parsed.searchParams.get("tabGroup") !== "0",
    });
    this._proxyClients.add(proxy);
    ws.on("close", () => {
      this._proxyClients.delete(proxy);
      void proxy.dispose();
    });
  }

  async _handleControlHttp(req, res) {
    const reply = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify(body));
    };

    try {
      const parsed = new URL(req.url || "/", "http://localhost");
      let jsonBody = {};
      if (req.method === "POST") {
        const raw = await new Promise((resolve, reject) => {
          let buf = "";
          req.setEncoding("utf8");
          req.on("data", (d) => {
            buf += d;
          });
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
          const res = await this.requestExtension("session.list", {});
          if (Array.isArray(res?.sessions)) sessions = res.sessions;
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
        const selectors = Array.isArray(jsonBody.tabs) ? jsonBody.tabs : [];
        if (selectors.length === 0) {
          reply(400, { ok: false, error: "close requires at least one tab ID or index" });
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
        const closeRes = await this.requestExtension("tabs.close", {
          tabIds: targets.map((t) => t.tabId),
        });
        const statusById = new Map((closeRes?.closed || []).map((c) => [c.tabId, c.success !== false]));
        const closed = targets.map(({ rawUrl: _r, ...clean }) => ({
          ...clean,
          success: statusById.get(clean.tabId) !== false,
        }));
        reply(200, { ok: true, count: closed.length, closed });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/new") {
        const created = await this.requestExtension("tabs.create", {
          url: jsonBody.url || "about:blank",
          active: Boolean(jsonBody.active),
          session: jsonBody.session || "",
          color: jsonBody.color || "",
          tabGroup: jsonBody.tabGroup !== false,
        });
        reply(200, {
          ok: true,
          tabId: created.tabId,
          targetId: String(created.tabId),
          shortId: String(created.tabId),
          url: stripUrlQuery(created.url || jsonBody.url || "about:blank", false),
          groupId: created.groupId ?? null,
          wsUrl: this.proxyWsUrlForTab(created.tabId, {
            session: jsonBody.session || "",
            closeOnDisconnect: Boolean(jsonBody.closeOnDisconnect),
            background: Boolean(jsonBody.background),
            color: jsonBody.color || "",
            tabGroup: jsonBody.tabGroup !== false,
          }),
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/proxy-url") {
        const callerMeta = jsonBody.meta && typeof jsonBody.meta === "object" ? jsonBody.meta : {};
        if (jsonBody.create) {
          const requestedUrl = String(jsonBody.url || "about:blank");
          if (!isDebuggableUrl(requestedUrl)) {
            reply(400, { ok: false, error: `cannot attach debugger to restricted browser page: ${requestedUrl}` });
            return;
          }
          const session = String(jsonBody.session || "");
          const closeOnDisconnect = Boolean(jsonBody.closeOnDisconnect);
          const mode = closeOnDisconnect ? "temp-group" : "keep-open";
          const created = await this.requestExtension("tabs.create", {
            url: jsonBody.url || "about:blank",
            active: jsonBody.background === false,
            session,
            color: jsonBody.color || "",
            tabGroup: jsonBody.tabGroup !== false,
          });
          if (session) {
            const now = Date.now();
            const prev = this._sessionMeta.get(session) || null;
            const ttlMs = Number.isFinite(Number(callerMeta.ttlMs)) ? Math.max(0, Number(callerMeta.ttlMs)) : 0;
            const tabIds = new Set(Array.isArray(prev?.tabIds) ? prev.tabIds : []);
            tabIds.add(created.tabId);
            const metaPayload = {
              ...prev,
              ...callerMeta,
              agent: String(callerMeta.agent || prev?.agent || "cli"),
              conversationId: String(callerMeta.conversationId || prev?.conversationId || ""),
              rootConversationId: String(callerMeta.rootConversationId || prev?.rootConversationId || ""),
              workspace: String(callerMeta.workspace || prev?.workspace || ""),
              cwd: String(callerMeta.cwd || prev?.cwd || ""),
              label: String(callerMeta.label || prev?.label || ""),
              session,
              mode,
              color: jsonBody.color || prev?.color || "",
              tabGroup: jsonBody.tabGroup !== false,
              background: jsonBody.background !== false,
              closeOnDisconnect,
              tabId: created.tabId,
              tabIds: [...tabIds],
              createdAt: prev?.createdAt || now,
              lastActivityAt: now,
              expiresAt: ttlMs > 0 ? now + ttlMs : null,
            };
            this._sessionMeta.set(session, metaPayload);
            await this.requestExtension("session.upsert", metaPayload).catch(() => {});
          }
          const target = {
            index: -1,
            tabId: created.tabId,
            targetId: String(created.tabId),
            shortId: String(created.tabId),
            title: created.title || "",
            url: stripUrlQuery(created.url || jsonBody.url || "about:blank", false),
            ownedBySession: created.ownedBySession || "",
          };
          reply(200, {
            ok: true,
            created: true,
            session,
            mode,
            target,
            wsUrl: this.proxyWsUrlForTab(created.tabId, {
              session,
              mode,
              closeOnDisconnect,
              background: jsonBody.background !== false,
              color: jsonBody.color || "",
              tabGroup: jsonBody.tabGroup !== false,
            }),
          });
          return;
        }
        const allTabs = await this.listNormalizedTabs({ keepQuery: false });
        const target = resolveBridgeTarget(allTabs, jsonBody);
        const targetRawUrl = target.rawUrl || target.url || "";
        if (!isDebuggableUrl(targetRawUrl)) {
          reply(400, {
            ok: false,
            error: `cannot attach debugger to restricted browser page: ${target.url || targetRawUrl}`,
          });
          return;
        }
        const { rawUrl: _r, ...clean } = target;
        let session = String(jsonBody.session || "");
        if (!session && jsonBody.sessionBase) {
          const scope = String(jsonBody.conversationScope || "");
          const prefix = `bridge-tab-${jsonBody.sessionBase}-${target.tabId}`;
          session = scope ? `${prefix}-${scope}` : prefix;
        }
        if (session) {
          const now = Date.now();
          const prev = this._sessionMeta.get(session) || null;
          const ttlMs = Number.isFinite(Number(callerMeta.ttlMs)) ? Math.max(0, Number(callerMeta.ttlMs)) : 0;
          const tabIds = new Set(Array.isArray(prev?.tabIds) ? prev.tabIds : []);
          tabIds.add(target.tabId);
          const metaPayload = {
            ...prev,
            ...callerMeta,
            agent: String(callerMeta.agent || prev?.agent || "cli"),
            conversationId: String(callerMeta.conversationId || prev?.conversationId || ""),
            rootConversationId: String(callerMeta.rootConversationId || prev?.rootConversationId || ""),
            workspace: String(callerMeta.workspace || prev?.workspace || ""),
            cwd: String(callerMeta.cwd || prev?.cwd || ""),
            label: String(callerMeta.label || prev?.label || ""),
            session,
            mode: "existing-tab",
            color: "",
            tabGroup: false,
            closeOnDisconnect: false,
            tabId: target.tabId,
            tabIds: [...tabIds],
            createdAt: prev?.createdAt || now,
            lastActivityAt: now,
            expiresAt: ttlMs > 0 ? now + ttlMs : null,
          };
          this._sessionMeta.set(session, metaPayload);
          await this.requestExtension("session.upsert", metaPayload).catch(() => {});
        }
        reply(200, {
          ok: true,
          created: false,
          session,
          mode: "existing-tab",
          target: clean,
          wsUrl: this.proxyWsUrlForTab(target.tabId, {
            session,
            mode: "existing-tab",
            closeOnDisconnect: false,
            background: jsonBody.background !== false,
            tabGroup: false,
          }),
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/session-policy") {
        const session = String(jsonBody.session || "");
        if (!session) {
          reply(400, { ok: false, error: "session name required" });
          return;
        }
        const known = this._sessionMeta.get(session);
        if (known?.mode === "existing-tab" && jsonBody.closeOnDisconnect === true) {
          reply(400, { ok: false, error: `refusing closeOnDisconnect=true on existing-tab session '${session}'` });
          return;
        }
        let updated = 0;
        for (const proxy of this._proxyClients) {
          if (proxy.sessionName === session) {
            if (proxy.mode === "existing-tab" && jsonBody.closeOnDisconnect === true) continue;
            if (typeof jsonBody.closeOnDisconnect === "boolean") {
              proxy.closeOnDisconnect = jsonBody.closeOnDisconnect;
              proxy.mode = jsonBody.closeOnDisconnect ? "temp-group" : "keep-open";
            }
            if (jsonBody.forceClose) proxy.userExtendedUntil = 0;
            updated++;
          }
        }
        if (known && known.mode !== "existing-tab" && typeof jsonBody.closeOnDisconnect === "boolean") {
          known.closeOnDisconnect = jsonBody.closeOnDisconnect;
          known.mode = jsonBody.closeOnDisconnect ? "temp-group" : "keep-open";
        }
        await this.requestExtension("session.setPolicy", {
          session,
          closeOnDisconnect: jsonBody.closeOnDisconnect,
          ttlMs: jsonBody.ttlMs,
        }).catch(() => {});
        reply(200, { ok: true, updated });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/session-close") {
        const session = String(jsonBody.session || "");
        if (!session) {
          reply(400, { ok: false, error: "session name required" });
          return;
        }
        const known = this._sessionMeta.get(session);
        const isExisting = jsonBody.mode === "existing-tab" || known?.mode === "existing-tab";
        if (isExisting) {
          if (jsonBody.closeTabs === true) {
            reply(400, { ok: false, error: `refusing closeTabs on existing-tab session '${session}'` });
            return;
          }
          this._sessionMeta.delete(session);
          await this.requestExtension("session.clearMeta", { session }).catch(() => {});
          reply(200, { ok: true, closed: [] });
          return;
        }
        for (const proxy of this._proxyClients) {
          if (proxy.sessionName === session) proxy.userExtendedUntil = 0;
        }
        this._sessionMeta.delete(session);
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

  async close() {
    if (this._closed) return;
    this._closed = true;
    for (const t of this._autoBindTimers) clearTimeout(t);
    this._autoBindTimers = [];
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("bridge closed"));
    }
    this._pending.clear();

    const clients = [...this._proxyClients];
    this._proxyClients.clear();
    await Promise.all(clients.map((c) => c.dispose().catch(() => {})));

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
      await closeHttp(srv);
    }
    if (this._paths) {
      try {
        fs.unlinkSync(this._paths.socketPath);
      } catch {}
      try {
        fs.unlinkSync(this._paths.metaPath);
      } catch {}
    }
    this.emit("closed");
  }
}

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

function snapshotDirEntries(dir) {
  try {
    return new Set(fs.readdirSync(dir));
  } catch {
    return new Set();
  }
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

export function findCompletedDownloadFile(
  dir,
  { preExisting = new Set(), suggestedFilename = "", expectedBytes = 0 } = {}
) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const fresh = entries.filter((name) => !preExisting.has(name) && !isTempDownloadName(name));
  if (fresh.length === 0) return null;

  const named = fresh.filter((name) => matchesSuggestedOrDedup(name, suggestedFilename));
  if (named.length > 0) {
    named.sort((a, b) => {
      const ma = (() => {
        try {
          return fs.statSync(path.join(dir, a)).mtimeMs;
        } catch {
          return 0;
        }
      })();
      const mb = (() => {
        try {
          return fs.statSync(path.join(dir, b)).mtimeMs;
        } catch {
          return 0;
        }
      })();
      return mb - ma;
    });
    return path.join(dir, named[0]);
  }

  if (fresh.length === 1) {
    const candidate = path.join(dir, fresh[0]);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && (expectedBytes <= 0 || st.size === expectedBytes)) {
        return candidate;
      }
    } catch {}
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

class BridgeSingleTabProxy {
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
    } = {}
  ) {
    this.server = server;
    this.ws = ws;
    this.sessionName = sessionName;
    this.mode = mode || (closeOnDisconnect ? "temp-group" : sessionName ? "keep-open" : "existing-tab");
    this.closeOnDisconnect = this.mode === "existing-tab" ? false : closeOnDisconnect;
    this.userExtendedUntil = Number(userExtendedUntil || 0);
    this.background = background;
    this.color = color;
    this.tabGroup = tabGroup;
    this.closedByExtension = false;

    this.allowedTabIds = new Set([Number(initialTabId)]);
    // rootSessionId -> tabId
    this.rootSessionToTab = new Map();
    // tabId -> { sessionId, targetInfo }
    this.tabToRootSession = new Map();
    // targetId -> tabId
    this.targetIdToTab = new Map();
    // childCdpSessionId -> tabId
    this.childSessionToTab = new Map();
    // tabId -> Promise<{ sessionId, targetInfo }> (deduplicates concurrent attaches)
    this._attachingTabs = new Map();
    // cdpSessionId -> Promise<void> (holds post-Page.getFrameTree init commands until Page.getFrameTree replies)
    this._pendingFrameTreeBySession = new Map();
    // Playwright Browser.setDownloadBehavior config & in-flight download snapshots (guid -> record)
    this.downloadBehavior = null;
    this._activeDownloads = new Map();

    this.autoAttached = false;
    this.disposed = false;

    this.ws.on("message", (raw) => void this._onClientMessage(raw));
  }

  _send(obj) {
    if (this.disposed || this.ws.closed) return;
    this.ws.send(JSON.stringify(obj));
  }

  async _finalizeCompletedDownload(rec, params) {
    try {
      const behavior = this.downloadBehavior?.behavior || "";
      const downloadPath = this.downloadBehavior?.downloadPath || "";
      const shouldStage =
        rec &&
        downloadPath &&
        (behavior === "allowAndName" || behavior === "allow") &&
        isSafeArtifactLeaf(rec.guid);
      if (shouldStage) {
        const expectedBytes = Number(params?.totalBytes || params?.receivedBytes || 0);
        let found = null;
        for (const delayMs of [0, 30, 70, 150, 250]) {
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          if (this.disposed) return;
          found = findCompletedDownloadFile(rec.chromeDlDir, {
            preExisting: rec.preExisting,
            suggestedFilename: rec.suggestedFilename,
            expectedBytes,
          });
          if (found) break;
        }
        if (found) {
          const leaf =
            behavior === "allowAndName"
              ? rec.guid
              : path.basename(rec.suggestedFilename || path.basename(found));
          if (isSafeArtifactLeaf(leaf)) {
            moveFileSync(found, path.join(downloadPath, leaf));
          }
        }
      }
    } catch {}
    if (!this.disposed) {
      this._send({ method: "Browser.downloadProgress", params });
    }
  }

  handleExtensionCdpEvent(tabId, cdpSessionId, method, params) {
    if (this.disposed) return;
    const root = this.tabToRootSession.get(tabId);
    if (!root) return;

    // Chrome's tab-scoped chrome.debugger emits Page.downloadWillBegin / Page.downloadProgress,
    // whereas Playwright's CRBrowser listens for Browser.downloadWillBegin / Browser.downloadProgress
    // on the root browser session (no sessionId) and reads staged files from downloadPath/<guid>.
    if (method === "Page.downloadWillBegin") {
      const guid = String(params?.guid || "");
      if (guid) {
        const chromeDlDir = resolveProfileDownloadDir(this.server.userDataDir, this.server.binding?.profileDir);
        this._activeDownloads.set(guid, {
          guid,
          url: String(params?.url || ""),
          suggestedFilename: String(params?.suggestedFilename || ""),
          chromeDlDir,
          preExisting: snapshotDirEntries(chromeDlDir),
          startedAt: Date.now(),
        });
      }
      this._send({ method: "Browser.downloadWillBegin", params });
      return;
    }
    if (method === "Page.downloadProgress") {
      const guid = String(params?.guid || "");
      const state = String(params?.state || "");
      if (state === "completed") {
        const rec = this._activeDownloads.get(guid) || null;
        if (guid) this._activeDownloads.delete(guid);
        void this._finalizeCompletedDownload(rec, params);
        return;
      }
      if (state === "canceled" && guid) {
        this._activeDownloads.delete(guid);
      }
      this._send({ method: "Browser.downloadProgress", params });
      return;
    }

    if (method === "Target.attachedToTarget" && params?.sessionId) {
      this.childSessionToTab.set(params.sessionId, tabId);
    } else if (method === "Target.detachedFromTarget" && params?.sessionId) {
      this.childSessionToTab.delete(params.sessionId);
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
    const root = this.tabToRootSession.get(tabId);
    if (!root) return;
    this.tabToRootSession.delete(tabId);
    this.rootSessionToTab.delete(root.sessionId);
    if (root.targetInfo?.targetId) this.targetIdToTab.delete(root.targetInfo.targetId);
    for (const [csid, tid] of this.childSessionToTab.entries()) {
      if (tid === tabId) this.childSessionToTab.delete(csid);
    }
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
    if (this.disposed || !this.autoAttached || this.mode === "existing-tab") return;
    if (!Number.isFinite(id) || this.allowedTabIds.has(id) || this.tabToRootSession.has(id)) return;
    this.allowedTabIds.add(id);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this._attachAllowedTab(id, { waitForCommit: true });
        return;
      } catch {
        if (attempt === 0 && !this.disposed) {
          await new Promise((r) => setTimeout(r, 120));
          continue;
        }
        this.allowedTabIds.delete(id);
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
        params: {
          sessionId,
          targetInfo,
          waitingForDebugger: false,
        },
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
          replyOk({
            protocolVersion: "1.3",
            product: "Chrome/pw-chrome-bridge",
            userAgent: "pw-chrome-bridge/1.0",
          });
          return;
        case "Browser.setDownloadBehavior": {
          this.downloadBehavior = {
            behavior: String(params?.behavior || "default"),
            downloadPath: String(params?.downloadPath || ""),
            eventsEnabled: Boolean(params?.eventsEnabled),
          };
          replyOk({});
          return;
        }
        case "Browser.cancelDownload": {
          if (params?.guid) this._activeDownloads.delete(String(params.guid));
          replyOk({});
          return;
        }
        case "Target.setDiscoverTargets":
        case "Target.disposeBrowserContext":
          replyOk({});
          return;
        case "Target.setAutoAttach": {
          this.autoAttached = Boolean(params?.autoAttach !== false);
          if (this.autoAttached) {
            for (const tid of this.allowedTabIds) {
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
            if (rec?.targetInfo) {
              targetInfos.push(rec.targetInfo);
            } else {
              targetInfos.push({
                targetId: `tab-${tid}`,
                type: "page",
                title: "",
                url: "",
                attached: false,
                browserContextId: "default",
              });
            }
          }
          replyOk({ targetInfos });
          return;
        }
        case "Target.getTargetInfo": {
          if (params?.targetId) {
            const tid = this.targetIdToTab.get(params.targetId);
            if (tid === undefined || !this.allowedTabIds.has(tid)) {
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
          const tid = this.targetIdToTab.get(params?.targetId);
          if (tid === undefined || !this.allowedTabIds.has(tid)) {
            throw new Error(`target ${params?.targetId || ""} is outside bridge proxy scope`);
          }
          const rec = await this._attachAllowedTab(tid);
          replyOk({ sessionId: rec.sessionId });
          return;
        }
        case "Target.detachFromTarget": {
          const sid = params?.sessionId;
          const tid = this.rootSessionToTab.get(sid);
          if (tid !== undefined) {
            this.rootSessionToTab.delete(sid);
            this.tabToRootSession.delete(tid);
            await this.server.releaseTabAttach(tid, this);
          }
          replyOk({});
          return;
        }
        case "Target.createTarget": {
          const isExisting = this.mode === "existing-tab";
          const created = await this.server.requestExtension("tabs.create", {
            url: params?.url || "about:blank",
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
          const tid = this.targetIdToTab.get(params?.targetId);
          if (tid === undefined || !this.allowedTabIds.has(tid)) {
            replyOk({ success: false });
            return;
          }
          this.allowedTabIds.delete(tid);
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
          const tid = this.targetIdToTab.get(params?.targetId);
          if (tid === undefined || !this.allowedTabIds.has(tid)) {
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
          // Forward any remaining browser-level command to the primary attached tab if present.
          const [firstTabId] = this.tabToRootSession.keys();
          if (firstTabId === undefined) {
            replyOk({});
            return;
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

  async _forwardSessionCdpCommand(tabId, cdpSessionId, sessionId, method, params, replyOk) {
    // Playwright's CRPage._initialize sends Page.getFrameTree concurrently with Log.enable,
    // Page.setLifecycleEventsEnabled, Runtime.enable, Target.setAutoAttach, etc., but only
    // registers renderer listeners (Runtime.executionContextCreated, Page.lifecycleEvent,
    // Log.entryAdded, ...) inside Page.getFrameTree.then(...). Hold every subsequent command
    // on the same CDP session until Page.getFrameTree has replied so Chrome's replayed main-world
    // execution contexts and DOMContentLoaded/load events are never dropped.
    if (method !== "Page.getFrameTree") {
      const pendingFt = this._pendingFrameTreeBySession.get(sessionId);
      if (pendingFt) {
        await pendingFt.catch(() => {});
        await new Promise((r) => setImmediate(r));
        if (this.disposed) return;
      }
    }
    let resolveFt = null;
    let ftDone = null;
    if (method === "Page.getFrameTree") {
      ftDone = new Promise((r) => {
        resolveFt = r;
      });
      this._pendingFrameTreeBySession.set(sessionId, ftDone);
    }
    try {
      const res = await this.server.requestExtension("cdp.send", {
        tabId,
        cdpSessionId,
        method,
        params: params || {},
      });
      replyOk(res);
    } finally {
      if (resolveFt) {
        resolveFt();
        if (this._pendingFrameTreeBySession.get(sessionId) === ftDone) {
          this._pendingFrameTreeBySession.delete(sessionId);
        }
      }
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const tabs = [...this.tabToRootSession.keys()];
    this.tabToRootSession.clear();
    this.rootSessionToTab.clear();
    this.childSessionToTab.clear();
    this._pendingFrameTreeBySession.clear();
    this._activeDownloads.clear();

    const willCloseSessionTabs =
      !this.closedByExtension &&
      Boolean(this.sessionName) &&
      this.mode !== "existing-tab" &&
      this.closeOnDisconnect &&
      !(this.userExtendedUntil > Date.now());

    if (willCloseSessionTabs) {
      // Close session tabs BEFORE detaching chrome.debugger so closeTabSafely() can auto-accept
      // any beforeunload dialogs via Page.handleJavaScriptDialog with zero native modal flash.
      this.server._sessionMeta.delete(this.sessionName);
      const closeRes = await this.server
        .requestExtension("session.closeTabs", { session: this.sessionName })
        .catch(() => null);
      const closedSet = new Set(Array.isArray(closeRes?.closed) ? closeRes.closed.map(Number) : []);
      for (const tid of tabs) {
        await this.server.releaseTabAttach(tid, this, { skipRemoteDetach: closedSet.has(tid) }).catch(() => {});
      }
    } else {
      for (const tid of tabs) {
        await this.server.releaseTabAttach(tid, this).catch(() => {});
      }

      if (!this.closedByExtension && this.sessionName) {
        if (this.mode === "existing-tab") {
          // Existing user tabs are NEVER auto-closed; clear transient session metadata only.
          this.server._sessionMeta.delete(this.sessionName);
          await this.server.requestExtension("session.clearMeta", { session: this.sessionName }).catch(() => {});
        } else if (this.closeOnDisconnect && this.userExtendedUntil > Date.now()) {
          // User extended TTL (+15m) in Popup: detach debugger now and let Extension's alarm close at expiresAt.
          await this.server.requestExtension("session.markDetached", { session: this.sessionName }).catch(() => {});
        } else {
          this.server._sessionMeta.delete(this.sessionName);
          await this.server.requestExtension("session.orphanGroup", { session: this.sessionName }).catch(() => {});
        }
      }
    }

    if (!this.ws.closed) this.ws.close(1000, "bridge proxy disposed");
  }
}

// ---------------------------------------------------------------------------
// CLI Client Discovery & Installation Helpers
// ---------------------------------------------------------------------------

function installedAllowedExtIds(dataDir = defaultDataDir()) {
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

export async function listLiveBridges(stateDir = defaultStateDir(), { userDataDir = "" } = {}) {
  const dir = path.join(stateDir, "bridges");
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const metaPath = path.join(dir, file);
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {
      continue;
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
      continue;
    }
    try {
      const live = await unixRequest(meta.socketPath, "GET", "/status", null, 1500);
      if (live?.ok) {
        const merged = { ...meta, ...live };
        // On macOS, Chrome's child native-host may lack TCC permission to scan Chrome's profile dir.
        // Resolve the profile deterministically from the CLI process via Local Extension Settings WAL
        // and push the binding back to the bridge & extension automatically.
        const effectiveUserDataDir = userDataDir || merged.userDataDir || "";
        if (!merged.profileDir && effectiveUserDataDir && (merged.probeNonce || merged.instanceId)) {
          const probeExtIds = knownBridgeExtIds(installedAllowedExtIds());
          const probedDir = findProfileDirByStorageProbe(effectiveUserDataDir, probeExtIds, [
            merged.probeNonce,
            merged.instanceId,
          ]);
          if (probedDir) {
            const profiles = readChromeProfileInfos(effectiveUserDataDir, probeExtIds);
            const match = profiles.find((p) => p.dir.toLowerCase() === probedDir.toLowerCase());
            const profileDir = match ? match.dir : probedDir;
            const profileName = match ? match.name : probedDir;
            merged.profileDir = profileDir;
            merged.profileName = profileName;
            await unixRequest(meta.socketPath, "POST", "/bind", { profileDir, profileName }, 1500).catch(
              () => {}
            );
          }
        }
        results.push(merged);
        continue;
      }
    } catch {}
  }
  return results;
}

export async function findBridgeForProfile(stateDir, profile, { userDataDir = "" } = {}) {
  const bridges = await listLiveBridges(stateDir, { userDataDir });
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

function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\"'\"'")}'`;
}

function copyDirClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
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
    const quotedArgs = args.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(" ");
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

  if (fs.existsSync(launcherPath)) {
    const head = fs.readFileSync(launcherPath, "utf8").slice(0, 256);
    if (head.includes(NATIVE_LAUNCHER_MARKER)) {
      fs.unlinkSync(launcherPath);
      removed.push(launcherPath);
    }
  }
  if (fs.existsSync(extensionDir)) {
    fs.rmSync(extensionDir, { recursive: true, force: true });
    removed.push(extensionDir);
  }
  const metaFile = path.join(dataDir, "bridge-install.json");
  if (fs.existsSync(metaFile)) {
    fs.unlinkSync(metaFile);
    removed.push(metaFile);
  }
  return { removed };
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
  fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const log = (line) => {
    try {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] pid=${process.pid} ${line}\n`, { mode: 0o600 });
    } catch {}
  };

  const server = new BridgeServer({
    sendExtensionMessage: (obj) => {
      try {
        process.stdout.write(encodeNativeMessage(obj));
      } catch (err) {
        log(`stdout write error: ${err.message}`);
      }
    },
    stateDir,
    browser,
    userDataDir,
    extraExtensionIds,
    log,
  });

  const decoder = new NativeMessageDecoder();
  decoder.on("message", (msg) => {
    void server.handleExtensionMessage(msg).catch((err) => {
      log(`handleExtensionMessage error: ${err?.message || err}`);
    });
  });
  decoder.on("error", (err) => {
    log(`decoder error: ${err.message}`);
  });

  const shutdown = async () => {
    await server.close().catch(() => {});
    process.exit(0);
  };

  process.stdin.on("data", (chunk) => decoder.push(chunk));
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.stdin.resume();

  log(`started browser=${browser} userDataDir=${userDataDir}`);
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(fs.realpathSync(process.argv[1])).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const [sub, ...rest] = process.argv.slice(2);
  if (sub === "serve") {
    runServe(rest).catch((err) => {
      process.stderr.write(`pw-chrome native-host error: ${err?.message || err}\n`);
      process.exit(1);
    });
  } else {
    process.stderr.write("usage: native-host.mjs serve [--browser=...] [--state-dir=...] [--user-data-dir=...]\n");
    process.exit(1);
  }
}
