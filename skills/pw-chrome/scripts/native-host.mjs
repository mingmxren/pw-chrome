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
        this.emit("error", new Error(`invalid native message length: ${len}`));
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
  } catch (err) {
    return err?.code === "EPERM";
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

class TabAttachmentRegistry {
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
        if (this._tabs.get(id) === entry) {
          entry.targetInfo = targetInfo;
          entry.state = "attached";
          entry.inflight = null;
        }
        return { tabId: id, targetInfo };
      } catch (err) {
        if (this._tabs.get(id) === entry) {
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

    const wasRemote = rec.state === "attached" || rec.state === "attaching";
    rec.state = "detaching";
    const detachJob = (async () => {
      if (wasRemote && !skipRemoteDetach) {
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
class CdpSessionPipeline {
  constructor() {
    // sessionId -> Promise<void> (tail of active Page.getFrameTree barrier chain)
    this._barriers = new Map();
  }

  async run(sessionId, method, executeAndReply) {
    if (method !== "Page.getFrameTree") {
      const barrier = this._barriers.get(sessionId);
      if (barrier) {
        await barrier.catch(() => {});
        await new Promise((r) => setImmediate(r));
      }
      return await executeAndReply();
    }

    const prevBarrier = this._barriers.get(sessionId) || null;
    let releaseBarrier;
    const myBarrier = new Promise((r) => {
      releaseBarrier = r;
    });
    this._barriers.set(sessionId, myBarrier);

    try {
      if (prevBarrier) {
        await prevBarrier.catch(() => {});
      }
      return await executeAndReply();
    } finally {
      releaseBarrier();
      if (this._barriers.get(sessionId) === myBarrier) {
        this._barriers.delete(sessionId);
      }
    }
  }

  clearSession(sessionId) {
    this._barriers.delete(sessionId);
  }

  clearAll() {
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

export function findCompletedDownloadFile(
  dir,
  { preExisting = new Set(), claimedPaths = new Set(), suggestedFilename = "", expectedBytes = 0, minMtimeMs = 0 } = {}
) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const fresh = entries.filter((name) => {
    if (preExisting.has(name) || isTempDownloadName(name)) return false;
    return !claimedPaths.has(path.join(dir, name));
  });
  if (fresh.length === 0) return null;

  const statOf = (name) => {
    try {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      return st.isFile() ? { name, full, size: st.size, mtimeMs: st.mtimeMs } : null;
    } catch {
      return null;
    }
  };

  // Priority 1: exact suggestedFilename or Chrome's "stem (N).ext" dedup variant.
  // Pick the most recently modified match within the download window so Chrome's newly written
  // "report (1).bin" is chosen over an older "report.bin" without needing a pre-download readdir().
  const named = fresh
    .filter((name) => matchesSuggestedOrDedup(name, suggestedFilename))
    .map(statOf)
    .filter((info) => info && (!minMtimeMs || info.mtimeMs >= minMtimeMs));
  if (named.length > 0) {
    named.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return named[0].full;
  }

  // Priority 2: when Chrome sanitized characters in suggestedFilename, match a unique file written
  // within the download window with positive exact byte-size match (never touches older or zero-byte files).
  if (expectedBytes > 0) {
    const sized = fresh
      .map(statOf)
      .filter((info) => info && info.size === expectedBytes && (!minMtimeMs || info.mtimeMs >= minMtimeMs));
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

function runStageWorkerOutOfProcess(spec, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [NATIVE_HOST_SELF_PATH, "stage-download"], {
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

async function runStageDownloadWorker() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const spec = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const {
    chromeDlDir,
    downloadPath,
    behavior,
    guid,
    suggestedFilename = "",
    expectedBytes = 0,
    minMtimeMs = 0,
    claimedPaths = [],
  } = spec;

  if (!chromeDlDir || !downloadPath || !isSafeArtifactLeaf(guid)) {
    process.stdout.write(JSON.stringify({ ok: false, error: "invalid stage spec" }) + "\n");
    return;
  }

  const claimed = new Set(Array.isArray(claimedPaths) ? claimedPaths : []);
  let found = null;
  for (const delayMs of [0, 30, 70, 150, 300, 500, 700]) {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    found = findCompletedDownloadFile(chromeDlDir, {
      claimedPaths: claimed,
      suggestedFilename,
      expectedBytes: Number(expectedBytes || 0),
      minMtimeMs: Number(minMtimeMs || 0),
    });
    if (found) break;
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
  process.stdout.write(JSON.stringify({ ok: true, src: found, dst }) + "\n");
}

class DownloadStager {
  constructor({ getDownloadDir, log, defaultDownloadPath = "" }) {
    this._getDownloadDir = getDownloadDir;
    this._log = log;
    this.behavior = defaultDownloadPath
      ? { behavior: "allowAndName", downloadPath: String(defaultDownloadPath) }
      : null;
    this._active = new Map(); // guid -> record
    this._stageChain = Promise.resolve();
    this._tccCooldownUntil = 0;
  }

  configure({ behavior = "default", downloadPath = "" } = {}) {
    // Pure in-memory state update: NEVER touch ~/Downloads synchronously on connect/configure,
    // which on macOS triggers a Chrome TCC permission prompt and freezes the Native Messaging host!
    this.behavior = {
      behavior: String(behavior || "default"),
      downloadPath: String(downloadPath || ""),
    };
  }

  onWillBegin(params) {
    const guid = String(params?.guid || "");
    if (!guid) return;
    // Pure in-memory registration so Browser.downloadWillBegin is forwarded immediately with 0 fs I/O.
    this._active.set(guid, {
      guid,
      suggestedFilename: String(params?.suggestedFilename || ""),
      chromeDlDir: this._getDownloadDir(),
      startedAt: Date.now(),
    });
  }

  cancel(guid) {
    if (guid) this._active.delete(String(guid));
  }

  clear() {
    this._active.clear();
  }

  finalizeCompleted(guid, params, isDisposed) {
    const rec = this._active.get(guid) || null;
    if (guid) this._active.delete(guid);
    if (!rec) return Promise.resolve();

    const job = this._stageChain.then(() => this._runStage(rec, params, isDisposed));
    this._stageChain = job.catch(() => {});
    return job;
  }

  async _runStage(rec, params, isDisposed) {
    if (isDisposed()) return;

    const behavior = this.behavior?.behavior || "";
    const downloadPath = this.behavior?.downloadPath || "";
    const shouldStage =
      downloadPath &&
      (behavior === "allowAndName" || behavior === "allow") &&
      isSafeArtifactLeaf(rec.guid);
    if (!shouldStage) return;

    if (this._tccCooldownUntil > Date.now()) return;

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
        minMtimeMs: rec.startedAt - 1500,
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
    if (!res.ok) {
      if (res.missed) {
        this._log(`download stage missed file for guid=${rec.guid} suggested=${rec.suggestedFilename}`);
      } else {
        this._log(`download stage error guid=${rec.guid}: ${res.error || "unknown error"}`);
      }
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
    this._closePromise = null;

    this._proxyClients = new Set();
    this.attachments = new TabAttachmentRegistry({
      requestExtension: (method, params, timeoutMs) => this.requestExtension(method, params, timeoutMs),
    });
    // Read-only projection of extension sessions (synced from hello, session.upsert, session.updated, session.closed)
    this._sessionMeta = new Map();
    this._autoBindTimers = [];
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

    if (msg.type === "cdp.detached") {
      this.attachments.handleExternalDetach(Number(msg.tabId), msg.reason || "canceled_by_user");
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
    if (opts.downloadPath) qs.set("downloadPath", String(opts.downloadPath));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return `ws://127.0.0.1:${this._proxyPort}/cdp/${this.proxyToken}/${encodeURIComponent(String(tabId))}${suffix}`;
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
    let parsed;
    let tabId;
    try {
      parsed = new URL(req.url || "/", "http://127.0.0.1");
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (
        parts.length === 5 &&
        parts[0] === "cdp" &&
        this._verifyToken(parts[1]) &&
        parts[3] === "json" &&
        parts[4] === "version"
      ) {
        tabId = decodeURIComponent(parts[2]);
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
    } catch {
      res.writeHead(400, { Connection: "close" });
      res.end("bad request");
      return;
    }
    res.writeHead(404, { Connection: "close" });
    res.end("not found");
  }

  _handleProxyUpgrade(req, socket, head) {
    let parsed;
    let tabId;
    try {
      parsed = new URL(req.url || "/", "http://127.0.0.1");
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length !== 3 || parts[0] !== "cdp" || !this._verifyToken(parts[1])) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      tabId = Number.parseInt(decodeURIComponent(parts[2]), 10);
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!Number.isFinite(tabId)) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const ws = wsAcceptUpgrade(req, socket, head);
    if (!ws) return;

    const sessionName = parsed.searchParams.get("session") || "";
    const qsClose = parsed.searchParams.get("closeOnDisconnect") === "1";
    const qsMode = normalizeSessionMode(
      parsed.searchParams.get("mode"),
      qsClose ? "temp-group" : sessionName ? "keep-open" : "existing-tab"
    );
    const knownMeta = sessionName ? this._sessionMeta.get(sessionName) : null;
    const mode = knownMeta?.mode || qsMode;
    const closeOnDisconnect = isProtectedTabMode(mode)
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
      downloadPath: parsed.searchParams.get("downloadPath") || "",
    });
    this._proxyClients.add(proxy);

    ws.on("error", (err) => {
      this.log(`proxy ws error session=${sessionName || tabId}: ${err?.message || err}`);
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
    const background = jsonBody.background !== false;
    let created = false;
    let target;
    let session = String(jsonBody.session || "");
    let mode;
    let closeOnDisconnect;
    let color = "";
    let tabGroup = false;

    if (jsonBody.create) {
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
      const resolved = resolveBridgeTarget(allTabs, jsonBody);
      const targetRawUrl = resolved.rawUrl || resolved.url || "";
      if (!isDebuggableUrl(targetRawUrl)) {
        throw new Error(`cannot attach debugger to restricted browser page: ${resolved.url || targetRawUrl}`);
      }
      const { rawUrl: _r, ...clean } = resolved;
      target = clean;
      mode = "existing-tab";
      closeOnDisconnect = false;
      if (!session && jsonBody.sessionBase) {
        session = defaultBridgeTabSessionName(String(jsonBody.sessionBase), target.tabId, {
          conversationScope: String(jsonBody.conversationScope || ""),
          sharedSession: !jsonBody.conversationScope,
        });
      }
    }

    if (session) {
      const prev = this._sessionMeta.get(session) || null;
      const tabIds = new Set(Array.isArray(prev?.tabIds) ? prev.tabIds : []);
      tabIds.add(target.tabId);
      const synced = await this._upsertAndProjectSession(session, {
        ...callerMeta,
        mode,
        color: color || prev?.color || "",
        tabGroup,
        background,
        closeOnDisconnect,
        tabId: target.tabId,
        tabIds: [...tabIds],
      });
      if (synced?.mode) {
        mode = synced.mode;
        closeOnDisconnect = isProtectedTabMode(mode) ? false : Boolean(synced.closeOnDisconnect);
      }
    }

    return {
      ok: true,
      created,
      session,
      mode,
      target,
      wsUrl: this.proxyWsUrlForTab(target.tabId, {
        session,
        mode,
        closeOnDisconnect,
        background,
        color,
        tabGroup,
        downloadPath: typeof jsonBody.downloadPath === "string" ? jsonBody.downloadPath : "",
      }),
    };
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
        reply(200, {
          ok: true,
          tabId: created.tabId,
          targetId: String(created.tabId),
          shortId: String(created.tabId),
          url: stripUrlQuery(created.url || requestedUrl, false),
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
        const extRes = await this.requestExtension("session.setPolicy", {
          session,
          closeOnDisconnect: jsonBody.closeOnDisconnect,
          ttlMs: jsonBody.ttlMs,
          forceClose: Boolean(jsonBody.forceClose),
        });
        if (extRes?.session) {
          this._applySessionProjection(extRes.session);
        } else {
          const patch = { session };
          if (typeof jsonBody.closeOnDisconnect === "boolean") {
            patch.closeOnDisconnect = jsonBody.closeOnDisconnect;
            patch.mode = jsonBody.closeOnDisconnect ? "temp-group" : "keep-open";
          }
          if (jsonBody.forceClose) patch.userExtendedUntil = 0;
          this._applySessionProjection(patch);
        }
        let updated = 0;
        for (const proxy of this._proxyClients) {
          if (proxy.sessionName === session) {
            if (jsonBody.forceClose) proxy.userExtendedUntil = 0;
            updated++;
          }
        }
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
        const isExisting = isProtectedTabMode(jsonBody.mode) || (known && isProtectedTabMode(known.mode));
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

  close({ pipeAlive = true } = {}) {
    if (this._closePromise) return this._closePromise;
    this._closePromise = this._doClose({ pipeAlive });
    return this._closePromise;
  }

  async _doClose({ pipeAlive = true } = {}) {
    for (const t of this._autoBindTimers) clearTimeout(t);
    this._autoBindTimers = [];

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
      downloadPath = "",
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
    this.closedByExtension = false;

    this.allowedTabIds = new Set([Number(initialTabId)]);
    this.rootSessionToTab = new Map();
    this.tabToRootSession = new Map();
    this.targetIdToTab = new Map();
    this.childSessionToTab = new Map();
    this._attachingTabs = new Map();
    this._pipeline = new CdpSessionPipeline();
    this._downloads = new DownloadStager({
      getDownloadDir: () => resolveProfileDownloadDir(this.server.userDataDir, this.server.binding?.profileDir),
      log: (line) => this.server.log(line),
      defaultDownloadPath: downloadPath,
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
      this._downloads.onWillBegin(params);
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
      if (state === "canceled") this._downloads.cancel(guid);
      this._send({ method: "Browser.downloadProgress", params });
      return;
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
        case "Browser.setDownloadBehavior":
          this._downloads.configure({
            behavior: params?.behavior,
            downloadPath: params?.downloadPath,
          });
          replyOk({});
          return;
        case "Browser.cancelDownload":
          this._downloads.cancel(params?.guid);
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
    await this._pipeline.run(sessionId, method, async () => {
      if (this.disposed) return;
      const res = await this.server.requestExtension("cdp.send", {
        tabId,
        cdpSessionId,
        method,
        params: params || {},
      });
      replyOk(res);
    });
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.tabToRootSession.clear();
    this.rootSessionToTab.clear();
    this.targetIdToTab.clear();
    this.childSessionToTab.clear();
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

  let shuttingDown = false;
  const shutdown = (pipeAlive) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server
      .close({ pipeAlive })
      .catch(() => {})
      .finally(() => process.exit(0));
  };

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
  } else {
    process.stderr.write("usage: native-host.mjs serve [--browser=...] [--state-dir=...] [--user-data-dir=...]\n");
    process.exit(1);
  }
}
