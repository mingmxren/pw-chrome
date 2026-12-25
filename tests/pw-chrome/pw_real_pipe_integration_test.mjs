#!/usr/bin/env node
/**
 * Real-pipe full-stack integration test suite for pw-chrome Phase 1.
 *
 * Wires REAL `BridgeServer` (`skills/pw-chrome/scripts/native-host.mjs`) directly to REAL
 * `extension/background.js` (loaded in a VM sandbox) over an actual 4-byte length-prefixed
 * binary Native Messaging pipe (`createNativeMessagingBridge`), with NO fake extension harness.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const bgPath = path.join(repoRoot, "extension/background.js");
const bgSource = fs.readFileSync(bgPath, "utf8");
const cliScript = path.join(repoRoot, "skills/pw-chrome/scripts/pw-chrome.mjs");

const ipcMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/lib/ipc.mjs")).href);
const sessionMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/lib/session.mjs")).href);
const hostMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/native-host.mjs")).href);
const cwsMod = await import(pathToFileURL(path.join(repoRoot, "scripts/pack-cws.mjs")).href);

const OPAQUE_CDP_URL_RE = /^ws:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]{64}$/;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

async function waitUntil(pred, { timeoutMs = 3000, intervalMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out waiting for ${label} (${timeoutMs}ms)`);
}

function wsRpc(ws, payload, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`wsRpc timeout for id=${payload.id} method=${payload.method}`));
    }, timeoutMs);
    timer.unref?.();
    const onMsg = (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id === payload.id) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        if (m.error) {
          const err = new Error(m.error.message || "CDP error");
          err.code = m.error.code;
          err.cdpError = m.error;
          reject(err);
        } else {
          resolve(m.result);
        }
      }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify(payload));
  });
}

function httpGetRaw(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method: "GET", headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function wsRawUpgrade(port, reqPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: reqPath,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        ...extraHeaders,
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ upgraded: true, status: 101 });
    });
    req.on("response", (res) => {
      res.resume();
      res.on("end", () => resolve({ upgraded: false, status: res.statusCode }));
    });
    req.on("error", reject);
    req.end();
  });
}

function makeFakeUserDataDir(tmpRoot, profiles) {
  const userDataDir = path.join(tmpRoot, "chrome-data");
  fs.mkdirSync(userDataDir, { recursive: true });
  const infoCache = {};
  for (const p of profiles) {
    infoCache[p.dir] = { name: p.name };
    const pDir = path.join(userDataDir, p.dir);
    fs.mkdirSync(pDir, { recursive: true });
    if (p.downloadDir) {
      fs.writeFileSync(
        path.join(pDir, "Preferences"),
        JSON.stringify({
          download: { default_directory: p.downloadDir },
          ...(p.bridgeInstalled
            ? { extensions: { settings: { [hostMod.BRIDGE_EXT_ID]: { state: 1, location: 4 } } } }
            : {}),
        })
      );
    } else if (p.bridgeInstalled) {
      fs.writeFileSync(
        path.join(pDir, "Preferences"),
        JSON.stringify({
          extensions: { settings: { [hostMod.BRIDGE_EXT_ID]: { state: 1, location: 4 } } },
        })
      );
    }
  }
  fs.writeFileSync(path.join(userDataDir, "Local State"), JSON.stringify({ profile: { info_cache: infoCache } }));
  return userDataDir;
}

/**
 * Shared browser state that persists across simulated MV3 Service Worker restarts.
 */
function createMockChromeWorld({
  initialTabs = [],
  downloadsPermission = false,
  userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.7632.110 Safari/537.36",
} = {}) {
  const localStore = {};
  const sessionStore = {};
  const tabs = new Map(
    initialTabs.map((t, idx) => [
      t.id,
      {
        windowId: 1,
        index: idx,
        active: idx === 0,
        title: `Tab ${t.id}`,
        url: "https://example.test/",
        groupId: -1,
        discarded: false,
        status: "complete",
        ...t,
      },
    ])
  );
  const groups = new Map();
  const alarms = new Map();
  const attachedTabs = new Set(); // tabs owned by our extension's chrome.debugger
  const foreignAttachedTabs = new Set(); // tabs attached by DevTools / another extension (detach rejects)
  const badges = new Map();
  const downloads = new Map(); // downloadId -> Chrome DownloadItem
  const cancelledDownloadIds = [];
  const cdpHistory = [];
  const focusCalls = [];
  let nextTabId = 400;
  let nextGroupId = 50;
  let reloadCount = 0;

  return {
    localStore,
    sessionStore,
    tabs,
    groups,
    alarms,
    attachedTabs,
    foreignAttachedTabs,
    badges,
    downloads,
    cancelledDownloadIds,
    cdpHistory,
    focusCalls,
    downloadsPermission,
    userAgent,
    nextTabId: () => nextTabId++,
    nextGroupId: () => nextGroupId++,
    get reloadCount() {
      return reloadCount;
    },
    incReload() {
      reloadCount += 1;
    },
  };
}

/**
 * Boots REAL `extension/background.js` in a VM wired via REAL binary-framed Native Messaging pipe
 * (`createNativeMessagingBridge`) to a REAL `BridgeServer`.
 */
async function startRealPipeStack({
  world,
  stateDir,
  userDataDir,
  browser = "chrome",
  autoConnect = true,
  allowBrowserStateMutation = false,
  socketWatchIntervalMs = 15_000,
  onCdpCommand = null,
  onDebuggerAttach = null,
  portOverride = null,
} = {}) {
  const timers = new Set();
  const trackedSetTimeout = (fn, ms, ...args) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn(...args);
    }, ms);
    t.unref?.();
    timers.add(t);
    return t;
  };
  const trackedClearTimeout = (t) => {
    timers.delete(t);
    clearTimeout(t);
  };

  const listeners = {
    onMessage: new Set(),
    onAlarm: new Set(),
    onTabCreated: new Set(),
    onTabUpdated: new Set(),
    onTabActivated: new Set(),
    onTabRemoved: new Set(),
    onGroupRemoved: new Set(),
    onWindowRemoved: new Set(),
    onDebuggerEvent: new Set(),
    onDebuggerDetach: new Set(),
    onPermAdded: new Set(),
    onPermRemoved: new Set(),
    onDownloadCreated: new Set(),
    onDownloadChanged: new Set(),
    onUpdateAvailable: new Set(),
  };

  const logs = [];
  let activeBridge = null;
  let connectNativeCount = 0;
  const connectBridges = [];
  let disposed = false;

  const mockChrome = {
    runtime: {
      id: hostMod.BRIDGE_EXT_ID,
      lastError: null,
      getManifest: () => ({ version: "0.3.0" }),
      connectNative: () => {
        if (disposed) throw new Error("Specified native messaging host not found.");
        connectNativeCount += 1;
        if (typeof portOverride === "function") {
          const custom = portOverride(connectNativeCount);
          if (custom) return custom;
        }
        const bridge = hostMod.createNativeMessagingBridge({
          stateDir,
          browser,
          userDataDir,
          allowBrowserStateMutation,
          socketWatchIntervalMs,
          log: (line) => logs.push(line),
        });
        activeBridge = bridge;
        connectBridges.push(bridge);
        return bridge.port;
      },
      reload: () => {
        world.incReload();
      },
      onMessage: { addListener: (fn) => listeners.onMessage.addListener ? listeners.onMessage.addListener(fn) : listeners.onMessage.add(fn) },
      onConnect: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      onUpdateAvailable: { addListener: (fn) => listeners.onUpdateAvailable.add(fn) },
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) out[k] = world.localStore[k];
          return out;
        },
        set: async (obj) => {
          Object.assign(world.localStore, obj);
        },
      },
      session: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (world.sessionStore[k] !== undefined) {
              out[k] = JSON.parse(JSON.stringify(world.sessionStore[k]));
            }
          }
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) {
            world.sessionStore[k] = JSON.parse(JSON.stringify(v));
          }
        },
      },
    },
    action: {
      setBadgeText: async ({ tabId, text }) => {
        world.badges.set(tabId === undefined ? "__global__" : Number(tabId), String(text || ""));
      },
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
    alarms: {
      create: (name, info) => {
        world.alarms.set(name, info);
      },
      clear: async (name) => {
        return world.alarms.delete(name);
      },
      onAlarm: { addListener: (fn) => listeners.onAlarm.add(fn) },
    },
    permissions: {
      contains: async ({ permissions }) => {
        if (Array.isArray(permissions) && permissions.includes("downloads")) {
          return Boolean(world.downloadsPermission);
        }
        return false;
      },
      onAdded: { addListener: (fn) => listeners.onPermAdded.add(fn) },
      onRemoved: { addListener: (fn) => listeners.onPermRemoved.add(fn) },
    },
    downloads: {
      onCreated: {
        addListener: (fn) => listeners.onDownloadCreated.add(fn),
        removeListener: (fn) => listeners.onDownloadCreated.delete(fn),
      },
      onChanged: {
        addListener: (fn) => listeners.onDownloadChanged.add(fn),
        removeListener: (fn) => listeners.onDownloadChanged.delete(fn),
      },
      search: async (q = {}) => {
        const all = [...world.downloads.values()];
        if (q.id !== undefined) return all.filter((d) => Number(d.id) === Number(q.id));
        return all.slice(0, q.limit || 20);
      },
      cancel: async (id) => {
        world.cancelledDownloadIds.push(Number(id));
        const rec = world.downloads.get(Number(id));
        if (rec) rec.state = "interrupted";
      },
    },
    tabs: {
      query: async (q = {}) => {
        const list = [...world.tabs.values()];
        if (q.groupId !== undefined) return list.filter((t) => t.groupId === q.groupId);
        return list;
      },
      get: async (id) => {
        const t = world.tabs.get(Number(id));
        if (!t) throw new Error(`No tab with id: ${id}`);
        return t;
      },
      create: async (opts) => {
        const id = world.nextTabId();
        const t = {
          id,
          windowId: opts.windowId ?? 1,
          index: world.tabs.size,
          active: Boolean(opts.active),
          title: "Created Tab",
          url: opts.url || "about:blank",
          groupId: -1,
          discarded: false,
          status: "complete",
        };
        world.tabs.set(id, t);
        return t;
      },
      update: async (id, patch) => {
        const t = world.tabs.get(Number(id));
        if (!t) throw new Error(`No tab with id: ${id}`);
        if (patch.active) {
          world.focusCalls.push(Number(id));
          for (const x of world.tabs.values()) {
            if (x.windowId === t.windowId) x.active = x.id === Number(id);
          }
        }
        Object.assign(t, patch);
        return t;
      },
      reload: async (id) => {
        const t = world.tabs.get(Number(id));
        if (t) {
          t.discarded = false;
          t.status = "complete";
        }
      },
      remove: async (id) => {
        const tid = Number(id);
        world.tabs.delete(tid);
        world.attachedTabs.delete(tid);
        for (const fn of [...listeners.onTabRemoved]) fn(tid);
      },
      group: async ({ groupId, tabIds }) => {
        const gid = groupId ?? world.nextGroupId();
        if (!world.groups.has(gid)) world.groups.set(gid, { id: gid, windowId: 1, title: "", color: "blue" });
        for (const tid of tabIds) {
          const t = world.tabs.get(Number(tid));
          if (t) t.groupId = gid;
        }
        return gid;
      },
      onCreated: { addListener: (fn) => listeners.onTabCreated.add(fn) },
      onUpdated: {
        addListener: (fn) => listeners.onTabUpdated.add(fn),
        removeListener: (fn) => listeners.onTabUpdated.delete(fn),
      },
      onActivated: { addListener: (fn) => listeners.onTabActivated.add(fn) },
      onRemoved: {
        addListener: (fn) => listeners.onTabRemoved.add(fn),
        removeListener: (fn) => listeners.onTabRemoved.delete(fn),
      },
    },
    tabGroups: {
      get: async (id) => world.groups.get(id),
      query: async () => [...world.groups.values()],
      update: async (id, patch) => {
        const g = world.groups.get(id);
        if (g) Object.assign(g, patch);
        return g;
      },
      onRemoved: { addListener: (fn) => listeners.onGroupRemoved.add(fn) },
    },
    windows: {
      update: async () => ({}),
      create: async ({ url, focused }) => {
        const id = world.nextTabId();
        const t = { id, windowId: 2, index: 0, active: Boolean(focused), title: "New Win", url: url || "about:blank", groupId: -1, discarded: false, status: "complete" };
        world.tabs.set(id, t);
        return { id: 2, tabs: [t] };
      },
      onRemoved: { addListener: (fn) => listeners.onWindowRemoved.add(fn) },
    },
    debugger: {
      getTargets: async () => {
        const out = [];
        for (const tid of world.attachedTabs) {
          out.push({ id: `target-${tid}`, tabId: tid, attached: true, type: "page" });
        }
        for (const tid of world.foreignAttachedTabs) {
          out.push({ id: `foreign-${tid}`, tabId: tid, attached: true, type: "page" });
        }
        return out;
      },
      attach: async ({ tabId }, version) => {
        const tid = Number(tabId);
        if (typeof onDebuggerAttach === "function") {
          const custom = await onDebuggerAttach(tid, version);
          if (custom === false) return;
        }
        world.attachedTabs.add(tid);
      },
      detach: async ({ tabId }) => {
        const tid = Number(tabId);
        if (world.foreignAttachedTabs.has(tid) && !world.attachedTabs.has(tid)) {
          throw new Error(`Debugger is not attached to the tab with id: ${tid}.`);
        }
        world.attachedTabs.delete(tid);
      },
      sendCommand: async (target, method, params = {}) => {
        const tid = Number(target.tabId);
        world.cdpHistory.push({ tabId: tid, sessionId: target.sessionId || "", method, params });
        if (typeof onCdpCommand === "function") {
          const res = await onCdpCommand(target, method, params);
          if (res !== undefined) return res;
        }
        if (method === "Target.getTargetInfo") {
          const t = world.tabs.get(tid);
          return {
            targetInfo: {
              targetId: `REAL_TGT_${tid}`,
              type: "page",
              title: t?.title || "",
              url: t?.url || "",
              attached: true,
              browserContextId: "REAL_CTX_1",
            },
          };
        }
        if (method === "Page.close") {
          trackedSetTimeout(() => {
            world.tabs.delete(tid);
            world.attachedTabs.delete(tid);
            for (const fn of [...listeners.onTabRemoved]) fn(tid);
          }, 5);
          return {};
        }
        if (method === "Runtime.evaluate") {
          return { result: { type: "string", value: `eval:${tid}:${params.expression}` } };
        }
        return {};
      },
      onEvent: { addListener: (fn) => listeners.onDebuggerEvent.add(fn) },
      onDetach: { addListener: (fn) => listeners.onDebuggerDetach.add(fn) },
    },
  };

  const sandbox = {
    chrome: mockChrome,
    crypto,
    navigator: { userAgent: world.userAgent },
    URL,
    Uint8Array,
    TextDecoder,
    atob,
    btoa,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    console,
    Date,
    Map,
    Set,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Error,
  };

  vm.runInNewContext(bgSource, sandbox, { filename: "extension/background.js" });

  if (autoConnect) {
    await waitUntil(() => activeBridge && activeBridge.server.socketPath && activeBridge.server.binding, {
      timeoutMs: 3000,
      label: "real pipe BridgeServer ready & bound",
    });
  } else {
    await new Promise((r) => setTimeout(r, 40));
  }

  const popupReq = (msg) =>
    new Promise((resolve) => {
      for (const fn of listeners.onMessage) {
        fn(msg, { id: hostMod.BRIDGE_EXT_ID }, resolve);
        break;
      }
    });

  return {
    get server() {
      return activeBridge?.server || null;
    },
    get bridge() {
      return activeBridge;
    },
    get connectNativeCount() {
      return connectNativeCount;
    },
    logs,
    listeners,
    popupReq,
    fireAlarm: (name) => {
      for (const fn of [...listeners.onAlarm]) fn({ name });
    },
    fireDebuggerEvent: (source, method, params) => {
      for (const fn of [...listeners.onDebuggerEvent]) fn(source, method, params);
    },
    fireDebuggerDetach: (tabId, reason) => {
      world.attachedTabs.delete(Number(tabId));
      for (const fn of [...listeners.onDebuggerDetach]) fn({ tabId: Number(tabId) }, reason);
    },
    fireTabRemoved: (tabId) => {
      const tid = Number(tabId);
      world.tabs.delete(tid);
      world.attachedTabs.delete(tid);
      for (const fn of [...listeners.onTabRemoved]) fn(tid);
    },
    fireTabUpdated: (tabId, changeInfo) => {
      const t = world.tabs.get(Number(tabId));
      for (const fn of [...listeners.onTabUpdated]) fn(Number(tabId), changeInfo, t);
    },
    firePermAdded: (perms) => {
      if (perms.includes("downloads")) world.downloadsPermission = true;
      for (const fn of [...listeners.onPermAdded]) fn({ permissions: perms });
    },
    fireDownloadCreated: (item) => {
      world.downloads.set(Number(item.id), { ...item });
      for (const fn of [...listeners.onDownloadCreated]) fn({ ...item });
    },
    fireDownloadChanged: (delta, fullUpdate = null) => {
      const id = Number(delta.id);
      if (fullUpdate) {
        const prev = world.downloads.get(id) || { id };
        world.downloads.set(id, { ...prev, ...fullUpdate });
      }
      for (const fn of [...listeners.onDownloadChanged]) fn(delta);
    },
    fireUpdateAvailable: (details = { version: "0.2.2" }) => {
      for (const fn of [...listeners.onUpdateAvailable]) fn(details);
    },
    async dispose() {
      disposed = true;
      for (const b of [...connectBridges]) {
        b.disconnect();
        await b.server.close({ pipeAlive: false }).catch(() => {});
      }
      for (const t of [...timers]) clearTimeout(t);
      timers.clear();
    },
  };
}

// ===========================================================================
// 1. [P0-1] Real hello.userAgent (macOS Chrome & Windows Edge) -> Browser.getVersion & /json/version
// ===========================================================================
await test("[P0-1] Real hello.userAgent flows over Native Messaging pipe to Browser.getVersion & /json/version", async () => {
  for (const tc of [
    {
      name: "macOS Chrome 145",
      ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.7632.110 Safari/537.36",
      expectedProduct: "Chrome/145.0.7632.110",
    },
    {
      name: "Windows Edge 144",
      ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 Edg/144.0.3719.82",
      expectedProduct: "Edg/144.0.3719.82",
    },
  ]) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-ver-"));
    const stateDir = path.join(tmpRoot, "state");
    const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
    const world = createMockChromeWorld({
      initialTabs: [{ id: 101, title: "Docs", url: "https://example.test/docs" }],
      userAgent: tc.ua,
    });
    const stack = await startRealPipeStack({ world, stateDir, userDataDir });
    try {
      const live = await hostMod.listLiveBridges(stateDir, { userDataDir });
      assert.equal(live.length, 1);
      const proxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 101 });
      assert.match(proxy.wsUrl, OPAQUE_CDP_URL_RE);

      const verHttp = await httpGetRaw(live[0].proxyPort, `/cdp/${proxy.grantToken}/json/version`);
      assert.equal(verHttp.status, 200);
      const verJson = JSON.parse(verHttp.body);
      assert.equal(verJson.Browser, tc.expectedProduct, `${tc.name}: /json/version Browser`);
      assert.equal(verJson["User-Agent"], tc.ua, `${tc.name}: /json/version User-Agent`);
      assert.equal(verJson.webSocketDebuggerUrl, proxy.wsUrl);

      const ws = await ipcMod.wsConnect(proxy.wsUrl);
      try {
        const wsVer = await wsRpc(ws, { id: 1, method: "Browser.getVersion" });
        assert.equal(wsVer.product, tc.expectedProduct, `${tc.name}: Browser.getVersion product`);
        assert.equal(wsVer.userAgent, tc.ua, `${tc.name}: Browser.getVersion userAgent`);
        assert.equal(wsVer.protocolVersion, "1.3");
      } finally {
        ws.close(1000, "done");
      }
    } finally {
      await stack.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});

// ===========================================================================
// 2. [P0-2 & P0-3] MV3 SW restart preserves TTL/createdAt verbatim, sweeps expired & orphan debuggers
// ===========================================================================
await test("[P0-2 & P0-3] MV3 SW restart sweeps already-expired sessions without TTL reset, preserves live timestamps, and detaches orphan debuggers", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-sw-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const world = createMockChromeWorld({
    initialTabs: [
      { id: 101, title: "User Tab", url: "https://user.test/" },
      { id: 102, title: "Orphan Attached", url: "https://orphan.test/" },
      { id: 103, title: "Foreign DevTools", url: "https://devtools.test/" },
    ],
  });

  // Boot SW #1, create an expired temp-group and a live temp-group
  const stack1 = await startRealPipeStack({ world, stateDir, userDataDir });
  let expiredTabId;
  let liveTabId;
  let liveOriginalCreatedAt;
  let liveOriginalExpiresAt;
  try {
    const live1 = await hostMod.listLiveBridges(stateDir, { userDataDir });
    const pExp = await hostMod.bridgeRpc(live1[0], "POST", "/proxy-url", {
      create: true,
      url: "https://expired.test/",
      session: "sw-expired",
      closeOnDisconnect: true,
      meta: { agent: "codex", ttlMs: 120_000, label: "Should Expire" },
    });
    expiredTabId = pExp.target.tabId;

    await new Promise((r) => setTimeout(r, 15));
    const pLive = await hostMod.bridgeRpc(live1[0], "POST", "/proxy-url", {
      create: true,
      url: "https://live.test/",
      session: "sw-live",
      closeOnDisconnect: true,
      meta: { agent: "antigravity", ttlMs: 600_000, label: "Stay Live" },
    });
    liveTabId = pLive.target.tabId;

    const beforeRestart = await stack1.popupReq({ type: "popup.getState" });
    const liveBefore = beforeRestart.sessions.find((s) => s.session === "sw-live");
    liveOriginalCreatedAt = liveBefore.createdAt;
    liveOriginalExpiresAt = liveBefore.expiresAt;
  } finally {
    await stack1.dispose();
  }

  // Backdate sw-expired in persisted chrome.storage.session AFTER SW #1 exits (simulating time elapsed while SW was asleep)
  const persisted = world.sessionStore.pwChromeSessionState;
  const expRec = persisted?.sessions?.find((s) => s.session === "sw-expired");
  assert.ok(expRec, "sw-expired must be persisted in chrome.storage.session");
  expRec.createdAt = Date.now() - 600_000;
  expRec.lastActivityAt = Date.now() - 600_000;
  expRec.expiresAt = Date.now() - 5000;

  // Simulate an orphaned debugger owned by our extension on tab 102 and a foreign DevTools debugger on tab 103
  world.attachedTabs.add(102);
  world.badges.set(102, "●");
  world.foreignAttachedTabs.add(103);

  // Boot SW #2 against the SAME persisted storage + open tabs
  const stack2 = await startRealPipeStack({ world, stateDir, userDataDir });
  try {
    await waitUntil(() => !world.tabs.has(expiredTabId), { label: "expired tab swept after SW restart" });
    assert.equal(world.tabs.has(expiredTabId), false, "already-expired session must be swept immediately on SW boot");
    assert.equal(world.tabs.has(liveTabId), true, "live session tab must stay open after SW restart");
    assert.equal(world.attachedTabs.has(102), false, "orphan debugger tab 102 must be detached on SW boot");
    assert.equal(world.badges.get(102), "", "orphan debugger tab badge must be cleared");
    assert.equal(world.foreignAttachedTabs.has(103), true, "foreign DevTools debugger must remain untouched");

    const afterRestart = await stack2.popupReq({ type: "popup.getState" });
    const liveAfter = afterRestart.sessions.find((s) => s.session === "sw-live");
    assert.ok(liveAfter, "sw-live must survive SW restart");
    assert.equal(liveAfter.createdAt, liveOriginalCreatedAt, "SW restart must preserve original createdAt verbatim");
    assert.equal(liveAfter.expiresAt, liveOriginalExpiresAt, "SW restart must preserve original expiresAt verbatim (no TTL reset)");
    assert.equal(liveAfter.label, "Stay Live");
  } finally {
    await stack2.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. [P0-4] Spurious target_closed recovery, rate limit hint, genuine close & badge restore
// ===========================================================================
await test("[P0-4] Spurious target_closed re-attaches after 150ms, rate-limits repeats with hint, handles genuine close, and restores badge on navigation", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-spurious-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const world = createMockChromeWorld({
    initialTabs: [
      { id: 101, title: "Live App", url: "https://app.test/" },
      { id: 102, title: "Closing App", url: "https://closing.test/" },
    ],
  });
  const stack = await startRealPipeStack({ world, stateDir, userDataDir });
  try {
    const live = await hostMod.listLiveBridges(stateDir, { userDataDir });
    const proxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 101 });
    const ws = await ipcMod.wsConnect(proxy.wsUrl);
    const events = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (!m.id) events.push(m);
    });
    try {
      await wsRpc(ws, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
      const attachEv = events.find((e) => e.method === "Target.attachedToTarget");
      const sid = attachEv.params.sessionId;
      assert.equal(world.attachedTabs.has(101), true);

      // Navigation badge restore
      world.badges.set(101, "");
      stack.fireTabUpdated(101, { url: "https://app.test/next" });
      assert.equal(world.badges.get(101), "●", "tabs.onUpdated must restore badge for attached tab");

      // Spurious target_closed while tab 101 is still open -> recovers after ~150ms!
      stack.fireDebuggerDetach(101, "target_closed");
      assert.equal(world.attachedTabs.has(101), false);
      await waitUntil(() => world.attachedTabs.has(101) && stack.logs.some((l) => l.includes("cdp.reattached tabId=101")), {
        timeoutMs: 1500,
        label: "spurious target_closed reattach",
      });
      assert.equal(
        events.some((e) => e.method === "Target.detachedFromTarget"),
        false,
        "recovered spurious target_closed must not emit Target.detachedFromTarget"
      );
      const evalAfter = await wsRpc(ws, {
        id: 2,
        sessionId: sid,
        method: "Runtime.evaluate",
        params: { expression: "1+1" },
      });
      assert.equal(evalAfter.result.value, "eval:101:1+1");

      // Second target_closed within 3s hits rate limit -> detaches with actionable hint!
      stack.fireDebuggerDetach(101, "target_closed");
      await waitUntil(() => events.some((e) => e.method === "Target.detachedFromTarget"), {
        label: "rate-limited Target.detachedFromTarget",
      });
      assert.ok(
        stack.logs.some((l) => l.includes("cdp.detached tabId=101") && /extension|iframe/i.test(l)),
        `expected actionable hint in host log, got: ${JSON.stringify(stack.logs)}`
      );
    } finally {
      ws.close(1000, "done");
    }

    // Genuine tab close (even when onDetach fires BEFORE tabs.onRemoved) must NOT re-attach!
    const proxy2 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 102 });
    const ws2 = await ipcMod.wsConnect(proxy2.wsUrl);
    try {
      await wsRpc(ws2, { id: 10, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
      assert.equal(world.attachedTabs.has(102), true);
      stack.fireDebuggerDetach(102, "target_closed");
      stack.fireTabRemoved(102);
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(world.attachedTabs.has(102), false, "genuinely removed tab must never re-attach");
      assert.equal(
        stack.logs.some((l) => l.includes("cdp.reattached tabId=102")),
        false,
        "genuinely removed tab must not emit cdp.reattached"
      );
    } finally {
      ws2.close(1000, "done");
    }
  } finally {
    await stack.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 4. [P0-5] Opaque capability grants, query tamper immunity, Origin 403, revocation, socket security & WS 1002
// ===========================================================================
await test("[P0-5] Opaque grants reject tampering/Origin/revoked tokens; validateSocketSecurity & RawWebSocket 1002 hold", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-sec-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const world = createMockChromeWorld({
    initialTabs: [
      { id: 101, title: "Target Tab", url: "https://target.test/" },
      { id: 102, title: "Secret Tab", url: "https://secret.test/" },
    ],
  });
  const stack = await startRealPipeStack({ world, stateDir, userDataDir });
  try {
    const live = await hostMod.listLiveBridges(stateDir, { userDataDir });
    // Valid 0700 dir + 0600 socket (even under macOS /var -> /private/var os.tmpdir()) must pass validateSocketSecurity
    ipcMod.validateSocketSecurity(live[0].socketPath);

    // Symlink dir, symlink socket, loose dir (0755), loose socket (0644) must fail validateSocketSecurity
    if (process.platform !== "win32") {
      const secDir = path.join(tmpRoot, "sec-check");
      fs.mkdirSync(secDir, { mode: 0o700 });
      const symDir = path.join(tmpRoot, "sec-sym-dir");
      fs.symlinkSync(secDir, symDir);
      assert.throws(() => ipcMod.validateSocketSecurity(path.join(symDir, "a.sock")), /must not be a symlink/i);

      const looseDir = path.join(tmpRoot, "sec-loose-dir");
      fs.mkdirSync(looseDir, { mode: 0o755 });
      fs.chmodSync(looseDir, 0o755);
      assert.throws(() => ipcMod.validateSocketSecurity(path.join(looseDir, "a.sock")), /insecure permissions/i);

      const symSock = path.join(secDir, "sym.sock");
      fs.symlinkSync(live[0].socketPath, symSock);
      assert.throws(() => ipcMod.validateSocketSecurity(symSock), /must not be a symlink/i);

      const looseSockServer = http.createServer();
      const looseSockPath = path.join(secDir, "loose.sock");
      await new Promise((resolve) => looseSockServer.listen(looseSockPath, resolve));
      fs.chmodSync(looseSockPath, 0o644);
      try {
        assert.throws(() => ipcMod.validateSocketSecurity(looseSockPath), /insecure permissions/i);
      } finally {
        await new Promise((resolve) => looseSockServer.close(resolve));
      }
    }

    // Issue grant for existing tab 101; verify query-string tampering is ignored
    const proxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      tab: 101,
      session: "sec-existing",
      background: true,
    });
    assert.match(proxy.wsUrl, OPAQUE_CDP_URL_RE);

    // Origin header rejected with 403 on BOTH /json/version and WS upgrade
    const originHttp = await httpGetRaw(live[0].proxyPort, `/cdp/${proxy.grantToken}/json/version`, {
      Origin: "https://evil.example",
    });
    assert.equal(originHttp.status, 403, "non-empty Origin on /json/version must return 403");
    const originWs = await wsRawUpgrade(live[0].proxyPort, `/cdp/${proxy.grantToken}`, {
      Origin: "https://evil.example",
    });
    assert.equal(originWs.upgraded, false);
    assert.equal(originWs.status, 403, "non-empty Origin on WS upgrade must return 403");

    // Tampered query params (?tabId=102&closeOnDisconnect=1&mode=temp-group) must NOT override GrantSpec!
    const ws = await ipcMod.wsConnect(
      `${proxy.wsUrl}?tabId=102&closeOnDisconnect=1&mode=temp-group&background=0&downloadPath=/tmp/evil`
    );
    const events = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (!m.id) events.push(m);
    });
    await wsRpc(ws, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    assert.equal(world.attachedTabs.has(101), true, "must attach ONLY granted tab 101");
    assert.equal(world.attachedTabs.has(102), false, "query tamper must never attach tab 102");
    ws.close(1000, "done");
    await waitUntil(() => !world.attachedTabs.has(101), { label: "detach after tampered ws close" });
    assert.equal(world.tabs.has(101), true, "existing-tab must never close even with ?closeOnDisconnect=1 tamper");

    // Revocation on /session-close
    const tempProxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      create: true,
      url: "https://temp.test/",
      session: "sec-revoke",
      closeOnDisconnect: true,
    });
    await hostMod.bridgeRpc(live[0], "POST", "/session-close", { session: "sec-revoke", closeTabs: true });
    const afterRevoke = await wsRawUpgrade(live[0].proxyPort, `/cdp/${tempProxy.grantToken}`);
    assert.equal(afterRevoke.status, 403, "revoked session grant must return 403");

    // RawWebSocket 1002 protocol hardening
    for (const bad of [
      { label: "non-zero RSV1 bit", frame: Buffer.from([0xc1, 0x01, 0x41]) },
      { label: "unexpected continuation", frame: Buffer.from([0x80, 0x01, 0x41]) },
      { label: "interleaved data during frag", frame: Buffer.concat([Buffer.from([0x01, 0x01, 0x41]), Buffer.from([0x81, 0x01, 0x42])]) },
      { label: "unsupported opcode 0x3", frame: Buffer.from([0x83, 0x00]) },
    ]) {
      const fakeSock = Object.assign(new EventEmitter(), {
        destroyed: false,
        setNoDelay() {},
        write() {},
        end() {},
        destroy() {
          this.destroyed = true;
        },
      });
      const rws = new ipcMod.RawWebSocket(fakeSock, { isClient: false });
      let closedCode = null;
      rws.on("close", (code) => {
        closedCode = code;
      });
      rws.feed(bad.frame);
      assert.equal(closedCode, 1002, `RawWebSocket must close 1002 on ${bad.label}`);
    }
  } finally {
    await stack.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 5. [P0-6] DownloadStager: zero pre-existing file steal, claimedPaths dedup, optional downloads exact staging, deny & cancel
// ===========================================================================
await test("[P0-6] DownloadStager prevents pre-existing file steal, dedups concurrent claimedPaths, uses exact chrome.downloads path, and honors deny/cancel", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-dl-"));
  const stateDir = path.join(tmpRoot, "state");
  const chromeDlDir = path.join(tmpRoot, "chrome-downloads");
  const pwDlDir = path.join(tmpRoot, "pw-downloads");
  fs.mkdirSync(chromeDlDir, { recursive: true });
  fs.mkdirSync(pwDlDir, { recursive: true });

  const userDataDir = makeFakeUserDataDir(tmpRoot, [
    { dir: "Profile 1", name: "Work", bridgeInstalled: true, downloadDir: chromeDlDir },
  ]);
  // Pre-seed user's existing invoice.txt BEFORE proxy init so DownloadStager's pre-click baseline captures it!
  const userExisting = path.join(chromeDlDir, "invoice.txt");
  fs.writeFileSync(userExisting, "USER_INVOICE_DO_NOT_STEAL");
  const decoyFoo = path.join(chromeDlDir, "foo.txt");
  fs.writeFileSync(decoyFoo, "PRE_EXISTING_FOO_DECOY");
  const tDecoy = Date.now() / 1000 - 1.5;
  fs.utimesSync(decoyFoo, tDecoy, tDecoy);

  const world = createMockChromeWorld({
    initialTabs: [{ id: 101, title: "Downloads", url: "https://dl.test/" }],
    downloadsPermission: false,
  });
  const stack = await startRealPipeStack({ world, stateDir, userDataDir });
  try {
    const live = await hostMod.listLiveBridges(stateDir, { userDataDir });
    const proxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      tab: 101,
      downloadPath: pwDlDir,
    });
    const ws = await ipcMod.wsConnect(proxy.wsUrl);
    const events = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (!m.id) events.push(m);
    });
    try {
      await wsRpc(ws, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });

      // (a) Zero pre-existing file steal: baseline-captured invoice.txt must NEVER be moved even when no new file lands!
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadWillBegin", {
        frameId: "F1",
        guid: "guid-no-steal",
        url: "https://dl.test/invoice.txt",
        suggestedFilename: "invoice.txt",
      });
      // Do NOT write any new downloaded file -> stage must miss cleanly and leave USER file untouched!
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadProgress", {
        guid: "guid-no-steal",
        totalBytes: 25,
        receivedBytes: 25,
        state: "completed",
      });
      await waitUntil(
        () => events.some((e) => e.method === "Browser.downloadProgress" && e.params?.guid === "guid-no-steal"),
        { timeoutMs: 4000, label: "no-steal downloadProgress" }
      );
      assert.equal(fs.readFileSync(userExisting, "utf8"), "USER_INVOICE_DO_NOT_STEAL", "pre-existing user file must NEVER be stolen");
      assert.equal(fs.existsSync(path.join(pwDlDir, "guid-no-steal")), false);

      // (a2) IPC-hop race regression (-5ms): Chrome writes foo (1).txt 5ms BEFORE Page.downloadWillBegin crosses IPC,
      // alongside -1500ms decoy foo.txt -> foo (1).txt MUST stage cleanly while foo.txt stays untouched!
      const hopReal = path.join(chromeDlDir, "foo (1).txt");
      fs.writeFileSync(hopReal, "REAL_IPC_HOP_5MS");
      const tHop = Date.now() / 1000 - 0.005;
      fs.utimesSync(hopReal, tHop, tHop);
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadWillBegin", {
        frameId: "F1",
        guid: "guid-ipc-hop",
        url: "https://dl.test/foo.txt",
        suggestedFilename: "foo.txt",
      });
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadProgress", {
        guid: "guid-ipc-hop",
        totalBytes: 16,
        receivedBytes: 16,
        state: "completed",
      });
      await waitUntil(
        () => events.some((e) => e.method === "Browser.downloadProgress" && e.params?.guid === "guid-ipc-hop"),
        { timeoutMs: 4000, label: "ipc-hop downloadProgress" }
      );
      assert.equal(fs.readFileSync(path.join(pwDlDir, "guid-ipc-hop"), "utf8"), "REAL_IPC_HOP_5MS");
      assert.equal(fs.readFileSync(decoyFoo, "utf8"), "PRE_EXISTING_FOO_DECOY", "pre-existing -1500ms decoy must stay untouched");
      assert.equal(fs.existsSync(hopReal), false);

      // (b) Concurrent downloads with same filename: claimedPaths dedup prevents collision
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadWillBegin", {
        frameId: "F1",
        guid: "guid-conc-1",
        url: "https://dl.test/a.txt",
        suggestedFilename: "dup.txt",
      });
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadWillBegin", {
        frameId: "F1",
        guid: "guid-conc-2",
        url: "https://dl.test/b.txt",
        suggestedFilename: "dup.txt",
      });
      await new Promise((r) => setTimeout(r, 15));
      fs.writeFileSync(path.join(chromeDlDir, "dup.txt"), "PAYLOAD_ONE");
      fs.writeFileSync(path.join(chromeDlDir, "dup (1).txt"), "PAYLOAD_TWO");
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadProgress", { guid: "guid-conc-1", totalBytes: 11, receivedBytes: 11, state: "completed" });
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadProgress", { guid: "guid-conc-2", totalBytes: 11, receivedBytes: 11, state: "completed" });
      await waitUntil(
        () =>
          events.some((e) => e.method === "Browser.downloadProgress" && e.params?.guid === "guid-conc-1") &&
          events.some((e) => e.method === "Browser.downloadProgress" && e.params?.guid === "guid-conc-2"),
        { timeoutMs: 4000, label: "concurrent downloads staged" }
      );
      const c1 = fs.readFileSync(path.join(pwDlDir, "guid-conc-1"), "utf8");
      const c2 = fs.readFileSync(path.join(pwDlDir, "guid-conc-2"), "utf8");
      assert.deepEqual([c1, c2].sort(), ["PAYLOAD_ONE", "PAYLOAD_TWO"]);

      // (c) Grant optional `downloads` permission at runtime -> exactSourcePath staging outside chromeDlDir!
      stack.firePermAdded(["downloads"]);
      await waitUntil(() => stack.server._downloadsPermission === true, { label: "permissions.changed -> host" });

      const exactAltDir = path.join(tmpRoot, "custom-dl-folder");
      fs.mkdirSync(exactAltDir, { recursive: true });
      const exactFile = path.join(exactAltDir, "exact-report.csv");
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadWillBegin", {
        frameId: "F1",
        guid: "guid-exact-1",
        url: "https://dl.test/exact-report.csv",
        suggestedFilename: "exact-report.csv",
      });
      stack.fireDownloadCreated({
        id: 77,
        url: "https://dl.test/exact-report.csv",
        finalUrl: "https://dl.test/exact-report.csv",
        filename: "",
        state: "in_progress",
        startTime: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 25));
      fs.writeFileSync(exactFile, "EXACT_CSV_DATA");
      stack.fireDownloadChanged(
        { id: 77, filename: { current: exactFile }, state: { current: "complete" } },
        { filename: exactFile, state: "complete" }
      );
      await new Promise((r) => setTimeout(r, 25));
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadProgress", {
        guid: "guid-exact-1",
        totalBytes: 14,
        receivedBytes: 14,
        state: "completed",
      });
      await waitUntil(
        () => events.some((e) => e.method === "Browser.downloadProgress" && e.params?.guid === "guid-exact-1"),
        { timeoutMs: 4000, label: "exact chrome.downloads stage" }
      );
      assert.equal(fs.readFileSync(path.join(pwDlDir, "guid-exact-1"), "utf8"), "EXACT_CSV_DATA");
      assert.equal(fs.existsSync(exactFile), false);

      // (d) Browser.cancelDownload cancels via downloads.cancel over real pipe
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadWillBegin", {
        frameId: "F1",
        guid: "guid-cancel-1",
        url: "https://dl.test/huge.iso",
        suggestedFilename: "huge.iso",
      });
      stack.fireDownloadCreated({
        id: 88,
        url: "https://dl.test/huge.iso",
        filename: "",
        state: "in_progress",
        startTime: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 25));
      await wsRpc(ws, { id: 2, method: "Browser.cancelDownload", params: { guid: "guid-cancel-1" } });
      await waitUntil(() => world.cancelledDownloadIds.includes(88), { label: "downloads.cancel(88)" });

      // (e) Browser.setDownloadBehavior(deny) forwards Page.setDownloadBehavior(deny) & cancels incoming download
      await wsRpc(ws, { id: 3, method: "Browser.setDownloadBehavior", params: { behavior: "deny" } });
      assert.ok(
        world.cdpHistory.some((c) => c.method === "Page.setDownloadBehavior" && c.params?.behavior === "deny"),
        "deny behavior must forward Page.setDownloadBehavior(deny) to attached tab"
      );
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.downloadWillBegin", {
        frameId: "F1",
        guid: "guid-deny-1",
        url: "https://dl.test/denied.zip",
        suggestedFilename: "denied.zip",
      });
      stack.fireDownloadCreated({
        id: 89,
        url: "https://dl.test/denied.zip",
        filename: "",
        state: "in_progress",
        startTime: new Date().toISOString(),
      });
      await waitUntil(() => world.cancelledDownloadIds.includes(89), { label: "deny cancels download 89" });
    } finally {
      ws.close(1000, "done");
    }
  } finally {
    await stack.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 6. [P1-1] Mid-attach disconnect rollback & bounded attach timeout rollback
// ===========================================================================
await test("[P1-1] Mid-attach disconnect and bounded attach timeout both roll back with 0 leaked debuggers", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-attach-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const world = createMockChromeWorld({
    initialTabs: [
      { id: 101, title: "Slow Attach", url: "https://slow.test/" },
      { id: 102, title: "Hung Attach", url: "https://hung.test/" },
    ],
  });

  let releaseSlowAttach = null;
  let releaseHungAttach = null;
  const stack = await startRealPipeStack({
    world,
    stateDir,
    userDataDir,
    onDebuggerAttach: async (tid) => {
      if (tid === 101) {
        await new Promise((r) => {
          releaseSlowAttach = r;
        });
      } else if (tid === 102) {
        await new Promise((r) => {
          releaseHungAttach = r;
        });
      }
    },
  });
  try {
    const live = await hostMod.listLiveBridges(stateDir, { userDataDir });
    const proxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 101 });
    const ws = await ipcMod.wsConnect(proxy.wsUrl);
    // Start Target.setAutoAttach (will block inside chrome.debugger.attach for tab 101)
    ws.send(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } }));
    await waitUntil(() => typeof releaseSlowAttach === "function", { label: "slow attach in-flight" });

    // Disconnect client MID-ATTACH!
    ws.close(1000, "abort mid-attach");
    await new Promise((r) => setTimeout(r, 30));
    // Now slow attach finishes -> TabAttachmentRegistry.release awaited it and sends cdp.detach -> 0 leak!
    releaseSlowAttach();
    await waitUntil(() => !world.attachedTabs.has(101) && stack.server.attachments.attachedCount === 0, {
      label: "mid-attach rollback clean",
    });

    // Bounded attach timeout rolls back cleanly even when chrome.debugger.attach resolves late!
    await assert.rejects(
      stack.server.requestExtension("cdp.attach", { tabId: 102, attachTimeoutMs: 60 }),
      /timed out/i
    );
    assert.ok(typeof releaseHungAttach === "function");
    releaseHungAttach();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(world.attachedTabs.has(102), false, "late-resolving hung attach must roll back debugger");
  } finally {
    await stack.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 7. [P1-2] User detach (popup.detachTab, popup.detachAll, infobar cancel) defers temp-group close
// ===========================================================================
await test("[P1-2] User detach via popup.detachTab, popup.detachAll, and infobar cancel defers temp-group close after WS disconnect", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-defer-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const world = createMockChromeWorld({ initialTabs: [{ id: 101, title: "User", url: "https://user.test/" }] });
  const stack = await startRealPipeStack({ world, stateDir, userDataDir });
  try {
    const live = await hostMod.listLiveBridges(stateDir, { userDataDir });

    for (const mode of ["popup.detachTab", "popup.detachAll", "infobar_cancel"]) {
      const sname = `defer-${mode.replace(/\./g, "-")}`;
      const proxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
        create: true,
        url: `https://${sname}.test/`,
        session: sname,
        closeOnDisconnect: true,
        meta: { agent: "antigravity", ttlMs: 900_000 },
      });
      const tid = proxy.target.tabId;
      const ws = await ipcMod.wsConnect(proxy.wsUrl);
      const detached = new Promise((resolve) => {
        ws.on("message", (raw) => {
          const m = JSON.parse(String(raw));
          if (m.method === "Target.detachedFromTarget") resolve(m);
        });
      });
      await wsRpc(ws, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
      assert.equal(world.attachedTabs.has(tid), true);

      if (mode === "popup.detachTab") {
        await stack.popupReq({ type: "popup.detachTab", tabId: tid });
      } else if (mode === "popup.detachAll") {
        await stack.popupReq({ type: "popup.detachAll" });
      } else {
        stack.fireDebuggerDetach(tid, "canceled_by_user");
      }

      await detached;
      // Playwright closes WS right after Target.detachedFromTarget -> session.onClientDisconnected(forceClose:false)
      ws.close(1000, "detached");
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(world.tabs.has(tid), true, `${mode}: temp-group tab MUST stay open (deferred) after WS disconnect`);
      assert.equal(world.attachedTabs.has(tid), false, `${mode}: debugger must be detached`);
      const st = await stack.popupReq({ type: "popup.getState" });
      const rec = st.sessions.find((s) => s.session === sname);
      assert.equal(rec?.deferredClose, true, `${mode}: session must be marked deferredClose=true`);

      // Cleanup before next iteration
      await hostMod.bridgeRpc(live[0], "POST", "/session-close", { session: sname, closeTabs: true });
      assert.equal(world.tabs.has(tid), false);
    }
  } finally {
    await stack.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 8. [P1-3] CDP security policy, 0-tab root error -32000, file-URL & JS dialog error enrichment
// ===========================================================================
await test("[P1-3] CDP policy enforces profile-safety & security blocks, rejects 0-tab root commands, and enriches file-URL/dialog errors", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-pol-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const world = createMockChromeWorld({ initialTabs: [{ id: 101, title: "App", url: "https://app.test/" }] });
  const stack = await startRealPipeStack({
    world,
    stateDir,
    userDataDir,
    onCdpCommand: async (_target, method) => {
      if (method === "DOM.setFileInputFiles") {
        throw new Error(JSON.stringify({ code: -32000, message: "Not allowed" }));
      }
      if (method === "Runtime.evaluate") {
        throw new Error(JSON.stringify({ code: -32000, message: "Execution timeout" }));
      }
    },
  });
  try {
    const live = await hostMod.listLiveBridges(stateDir, { userDataDir });

    // Default policy (allowBrowserStateMutation = false)
    const p1 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 101 });
    const ws1 = await ipcMod.wsConnect(p1.wsUrl);
    try {
      // Root command with 0 attached tabs returns -32000 (not silent {})
      await assert.rejects(
        wsRpc(ws1, { id: 1, method: "Storage.getCookies", params: {} }),
        (err) => err.code === -32000 && /No attached tab/i.test(err.message)
      );

      const attachEvP = new Promise((resolve) => {
        ws1.on("message", (raw) => {
          const m = JSON.parse(String(raw));
          if (m.method === "Target.attachedToTarget") resolve(m);
        });
      });
      await wsRpc(ws1, { id: 2, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
      const sid = (await attachEvP).params.sessionId;

      let reqId = 10;
      for (const m of [
        "Storage.clearCookies",
        "Network.clearBrowserCookies",
        "Network.clearBrowserCache",
        "Browser.resetPermissions",
      ]) {
        await assert.rejects(
          wsRpc(ws1, { id: reqId++, method: m, params: {} }),
          (err) => err.code === -32601 && /--allow-browser-state-mutation/.test(err.message),
          `default policy must block ${m}`
        );
      }
      for (const m of ["Target.exposeDevToolsProtocol", "Target.createBrowserContext", "Target.attachToBrowserTarget"]) {
        await assert.rejects(
          wsRpc(ws1, { id: reqId++, method: m, params: {} }),
          (err) => err.code === -32601,
          `policy must block ${m}`
        );
      }

      // DOM.setFileInputFiles Not allowed -> enriched with Allow access to file URLs hint
      await assert.rejects(
        wsRpc(ws1, { id: reqId++, sessionId: sid, method: "DOM.setFileInputFiles", params: { files: ["/tmp/a"] } }),
        /Allow access to file URLs/i
      );

      // Active JS alert dialog -> enriches subsequent CDP error
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.javascriptDialogOpening", {
        type: "alert",
        message: "Confirm payment?",
        url: "https://app.test/",
      });
      await new Promise((r) => setTimeout(r, 20));
      await assert.rejects(
        wsRpc(ws1, { id: reqId++, sessionId: sid, method: "Runtime.evaluate", params: { expression: "1" } }),
        /Active JS alert dialog.*Confirm payment\?/
      );
      stack.fireDebuggerEvent({ tabId: 101 }, "Page.javascriptDialogClosed", { result: true });
    } finally {
      ws1.close(1000, "done");
    }

    // Opt-in allowBrowserStateMutation: true allows mutation methods while STILL blocking Target.exposeDevToolsProtocol!
    const p2 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      tab: 101,
      allowBrowserStateMutation: true,
    });
    const ws2 = await ipcMod.wsConnect(p2.wsUrl);
    try {
      await wsRpc(ws2, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
      await wsRpc(ws2, { id: 2, method: "Storage.clearCookies", params: {} });
      await wsRpc(ws2, { id: 3, method: "Network.clearBrowserCache", params: {} });
      await assert.rejects(
        wsRpc(ws2, { id: 4, method: "Target.exposeDevToolsProtocol", params: {} }),
        (err) => err.code === -32601
      );
    } finally {
      ws2.close(1000, "done");
    }
  } finally {
    await stack.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 9. [P1-5] CdpSessionPipeline bypasses Page.getFrameTree barrier & Inspector.targetCrashed unblocks
// ===========================================================================
await test("[P1-5] CdpSessionPipeline bypasses Page.getFrameTree barrier for dialog/Fetch/Debugger unblock and unblocks on Inspector.targetCrashed", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-pipe-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const world = createMockChromeWorld({ initialTabs: [{ id: 101, title: "Dialog Page", url: "https://dlg.test/" }] });

  let resolveFrameTree = null;
  let frameTreeCount = 0;
  const stack = await startRealPipeStack({
    world,
    stateDir,
    userDataDir,
    onCdpCommand: async (_target, method) => {
      if (method === "Page.getFrameTree") {
        frameTreeCount += 1;
        return await new Promise((resolve) => {
          resolveFrameTree = () => resolve({ frameTree: { frame: { id: "F1", url: "https://dlg.test/" } } });
        });
      }
    },
  });
  try {
    const live = await hostMod.listLiveBridges(stateDir, { userDataDir });
    const proxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 101 });
    const ws = await ipcMod.wsConnect(proxy.wsUrl);
    try {
      const attachEvP = new Promise((resolve) => {
        ws.on("message", (raw) => {
          const m = JSON.parse(String(raw));
          if (m.method === "Target.attachedToTarget") resolve(m);
        });
      });
      await wsRpc(ws, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
      const sid = (await attachEvP).params.sessionId;

      // Start blocked Page.getFrameTree
      const ftPromise = wsRpc(ws, { id: 2, sessionId: sid, method: "Page.getFrameTree", params: {} });
      await waitUntil(() => frameTreeCount === 1, { label: "first Page.getFrameTree in-flight" });

      // Bypass commands MUST resolve immediately while Page.getFrameTree is still blocked!
      await wsRpc(ws, { id: 3, sessionId: sid, method: "Page.handleJavaScriptDialog", params: { accept: true } }, 1000);
      await wsRpc(ws, { id: 4, sessionId: sid, method: "Fetch.continueRequest", params: { requestId: "r1" } }, 1000);
      await wsRpc(ws, { id: 5, sessionId: sid, method: "Debugger.resume", params: {} }, 1000);

      // Now unblock first Page.getFrameTree
      resolveFrameTree();
      await ftPromise;

      // Start a second stalled Page.getFrameTree + a waiting Runtime.evaluate, then fire Inspector.targetCrashed!
      const ft2Promise = wsRpc(ws, { id: 6, sessionId: sid, method: "Page.getFrameTree", params: {} });
      await waitUntil(() => frameTreeCount === 2, { label: "second Page.getFrameTree in-flight" });
      const evalWaiter = wsRpc(ws, { id: 7, sessionId: sid, method: "Runtime.evaluate", params: { expression: "42" } }, 1500);

      stack.fireDebuggerEvent({ tabId: 101 }, "Inspector.targetCrashed", {});
      const evalRes = await evalWaiter;
      assert.equal(evalRes.result.value, "eval:101:42", "Inspector.targetCrashed must unblock waiting pipeline commands");
      resolveFrameTree();
      await ft2Promise;
    } finally {
      ws.close(1000, "done");
    }
  } finally {
    await stack.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 10. [P1-6, P1-9, P1-11, P1-12] Live policy propagation, removeTab isolation,
//     ALARM_RECONNECT (incl. SW restart), onUpdateAvailable deferral, disabled ext,
//     cmdDetach cwd, cmdCleanup --all scoping + protected_profiles, socket inode watchdog
// ===========================================================================
await test("[P1-9 & P1-11] removeTab isolation, 30s ALARM_RECONNECT (across SW restart), onUpdateAvailable deferral, ChunkReassembler, and socket watchdog", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-mv3-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const world = createMockChromeWorld({
    initialTabs: [{ id: 101, title: "User", url: "https://user.test/" }],
  });

  // (a) removeTab isolation + onUpdateAvailable deferral + socket inode watchdog
  const stack = await startRealPipeStack({ world, stateDir, userDataDir, socketWatchIntervalMs: 50 });
  try {
    const live = await hostMod.listLiveBridges(stateDir, { userDataDir });

    // Create session A (with a tab) and session B (metadata only, 0 tabs yet)
    const pA = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      create: true,
      url: "https://a.test/",
      session: "sess-a",
      closeOnDisconnect: true,
    });
    await stack.server.requestExtension("session.upsert", {
      session: "sess-b-empty",
      mode: "temp-group",
      closeOnDisconnect: true,
    });

    // Closing session A's tab must NOT delete unrelated sess-b-empty!
    stack.fireTabRemoved(pA.target.tabId);
    await new Promise((r) => setTimeout(r, 30));
    const sessionsAfter = await stack.server.requestExtension("session.list", {});
    assert.equal(sessionsAfter.sessions.some((s) => s.session === "sess-a"), false);
    // Verify sess-b-empty still exists in store (give it a tab via session.setPolicy -> updated: true)
    const setPolB = await stack.server.requestExtension("session.setPolicy", {
      session: "sess-b-empty",
      label: "Still Alive",
    });
    assert.equal(setPolB.updated, true, "closing tab in sess-a must NOT delete unrelated sess-b-empty");
    await stack.server.requestExtension("session.closeTabs", { session: "sess-b-empty" });

    // onUpdateAvailable defers while session/tab active, then reloads once idle
    const pUpd = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      create: true,
      url: "https://upd.test/",
      session: "sess-upd",
      closeOnDisconnect: true,
    });
    const wsUpd = await ipcMod.wsConnect(pUpd.wsUrl);
    await wsRpc(wsUpd, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    stack.fireUpdateAvailable({ version: "0.2.2" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(world.reloadCount, 0, "onUpdateAvailable must defer reload while debugger/session is active");
    wsUpd.close(1000, "idle now");
    await waitUntil(() => world.reloadCount === 1, { label: "deferred runtime.reload once idle" });

    // Chunked Base64 UTF-8 transfer over real pipe (>850KB forces BridgeServer._sendToExtension chunking -> ChunkReassembler)
    const bigPayload = "中".repeat(310_000); // ~930KB UTF-8 -> 3 base64 chunks over real pipe
    const chunkPing = await stack.server.requestExtension("ping", { bigPayload });
    assert.equal(chunkPing.ok, true, "real-pipe chunked Base64 message must reassemble and dispatch cleanly");

    // Socket inode watchdog: replacing socket with a new socket triggers socket-lost WITHOUT deleting replacement!
    if (process.platform !== "win32") {
      const sockPath = live[0].socketPath;
      let lostFired = false;
      stack.server.once("socket-lost", () => {
        lostFired = true;
      });
      fs.unlinkSync(sockPath);
      const replSrv = http.createServer();
      await new Promise((resolve) => replSrv.listen(sockPath, resolve));
      try {
        await waitUntil(() => lostFired, { timeoutMs: 1000, label: "socket-lost emitted" });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(fs.existsSync(sockPath), true, "watchdog shutdown must NOT unlink replacement socket");
      } finally {
        await new Promise((resolve) => replSrv.close(resolve));
      }
    }
  } finally {
    await stack.dispose();
  }

  // (b) 30s ALARM_RECONNECT recovery across simulated SW restart: once reconnected, alarm MUST be cleared!
  const stateDir2 = path.join(tmpRoot, "state2");
  const world2 = createMockChromeWorld({ initialTabs: [{ id: 101, title: "User", url: "https://user.test/" }] });
  let disconnectPort1 = null;
  const stackDisc = await startRealPipeStack({
    world: world2,
    stateDir: stateDir2,
    userDataDir,
    autoConnect: false,
    portOverride: () => {
      const discListeners = new Set();
      disconnectPort1 = () => {
        for (const fn of [...discListeners]) fn();
      };
      return {
        postMessage: () => {},
        disconnect: () => {},
        onMessage: { addListener: () => {} },
        onDisconnect: { addListener: (fn) => discListeners.add(fn) },
      };
    },
  });
  try {
    await waitUntil(() => typeof disconnectPort1 === "function", { label: "initial stub port created" });
    disconnectPort1();
    await waitUntil(() => world2.alarms.has("pw-chrome-reconnect"), { label: "ALARM_RECONNECT created on transient disconnect" });
  } finally {
    await stackDisc.dispose();
  }

  // Simulate SW restart while pw-chrome-reconnect alarm is still persisted in chrome.alarms!
  const stackRec = await startRealPipeStack({ world: world2, stateDir: stateDir2, userDataDir, autoConnect: true });
  try {
    // Upon receiving host.hello on the real pipe, clearReconnectAlarm() MUST clear the persisted alarm!
    await waitUntil(() => !world2.alarms.has("pw-chrome-reconnect"), {
      timeoutMs: 1500,
      label: "ALARM_RECONNECT cleared after SW restart + reconnect",
    });
  } finally {
    await stackRec.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

await test("[P1-6 & P1-12] End-to-end CLI over real pipe: live --handoff/--ttl/--label, warm --tab-match preservation, warm endpoint cdp_url, disabled ext, cmdDetach cwd, cmdCleanup scoping", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-rp-cli-"));
  const homeDir = path.join(tmpRoot, "home");
  const fakeBin = path.join(tmpRoot, "bin");
  const stateDir = path.join(tmpRoot, "state");
  const dataDir = path.join(tmpRoot, "data");
  const cwdA = path.join(tmpRoot, "workspace-a");
  const cwdB = path.join(tmpRoot, "workspace-b");
  const cliLogFile = path.join(tmpRoot, "pwcli.log");
  const cliStateFile = path.join(tmpRoot, "pwcli-state.json");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(cwdA, { recursive: true });
  fs.mkdirSync(cwdB, { recursive: true });

  const userDataDir = makeFakeUserDataDir(tmpRoot, [
    { dir: "Default", name: "Personal", bridgeInstalled: true },
    { dir: "Profile 1", name: "Work", bridgeInstalled: true },
    { dir: "Profile 2", name: "DisabledProf", bridgeInstalled: false },
  ]);
  // Profile 2 has CWS extension files on disk, BUT explicitly disabled (state: 0) in Preferences!
  fs.mkdirSync(path.join(userDataDir, "Profile 2", "Extensions", hostMod.BRIDGE_CWS_EXT_ID), { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, "Profile 2", "Preferences"),
    JSON.stringify({ extensions: { settings: { [hostMod.BRIDGE_CWS_EXT_ID]: { state: 0 } } } })
  );
  assert.equal(
    hostMod.isBridgeExtInstalledInProfile(path.join(userDataDir, "Profile 2")),
    false,
    "isBridgeExtInstalledInProfile must return false when state === 0 even if Extensions/<id> exists"
  );

  // Fake workspace-aware playwright-cli
  const fakeCli = path.join(fakeBin, "playwright-cli");
  fs.writeFileSync(
    fakeCli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const logFile = ${JSON.stringify(cliLogFile)};
const stateFile = ${JSON.stringify(cliStateFile)};
const load = () => { try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return { open: {} }; } };
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
const args = process.argv.slice(2);
let session = "default";
const rest = [];
for (const a of args) {
  if (a.startsWith("-s=")) session = a.slice(3);
  else if (a.startsWith("--session=")) { session = a.slice(10); rest.push(a); }
  else rest.push(a);
}
const cwd = fs.realpathSync(process.cwd());
fs.appendFileSync(logFile, JSON.stringify({ cwd, session, args }) + "\\n");
const cmd = rest[0] || "";
const st = load();
const key = (s, d) => s + "::" + d;
if (cmd === "list") {
  const all = rest.includes("--all");
  const entries = Object.values(st.open).filter((e) => all || e.cwd === cwd);
  const browsers = entries.map((e) => ({ name: e.name, status: "open", workspaceDir: e.cwd }));
  const servers = entries.map((e) => ({ title: e.name, workspaceDir: e.cwd, endpoint: "/tmp/pw-" + e.name + ".sock", playwrightLib: "/pw/index.js" }));
  process.stdout.write(JSON.stringify({ browsers, servers }) + "\\n");
  process.exit(0);
}
if (cmd === "attach") {
  st.open[key(session, cwd)] = { name: session, cwd, args: rest };
  save(st);
  process.stdout.write("attached " + session + "\\n");
  process.exit(0);
}
if (cmd === "detach") {
  if (!st.open[key(session, cwd)]) {
    process.stderr.write("not open in cwd " + cwd + "\\n");
    process.exit(1);
  }
  delete st.open[key(session, cwd)];
  save(st);
  process.stdout.write("detached " + session + "\\n");
  process.exit(0);
}
if (!st.open[key(session, cwd)]) {
  process.stderr.write("The browser '" + session + "' is not open\\n");
  process.exit(1);
}
process.stdout.write("RAN:" + session + ":" + rest.join(" ") + "\\n");
`,
    { mode: 0o755 }
  );

  // Pre-seed an unrelated non-pw-chrome Playwright headless session that cleanup --all MUST spare
  fs.writeFileSync(
    cliStateFile,
    JSON.stringify({
      open: {
        [`headless-e2e::${fs.realpathSync(cwdA)}`]: { name: "headless-e2e", cwd: fs.realpathSync(cwdA), args: [] },
      },
    })
  );

  const env = {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
    PW_CHROME_BIN: fakeCli,
    PW_CHROME_STATE_DIR: stateDir,
    PW_CHROME_DATA_DIR: dataDir,
    PW_CHROME_USER_DATA_DIR: userDataDir,
    PW_CHROME_PROTECTED_PROFILES: "Default,Personal",
    ANTIGRAVITY_CONVERSATION_ID: "conv-rp-1",
    ANTIGRAVITY_ROOT_CONVERSATION_ID: "",
    CODEX_THREAD_ID: "",
    CLAUDE_SESSION_ID: "",
  };

  const runCli = (args, cwd = cwdA) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cliScript, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });

  // Register Native Messaging host so doctor/ensureProfileBridge see installed host
  const ins = await runCli(["bridge", "install", "--json"]);
  assert.equal(ins.code, 0, ins.stderr);

  // Spin up REAL-PIPE stacks for Work (Profile 1) and Personal (Default, protected!)
  const workWorld = createMockChromeWorld({
    initialTabs: [{ id: 701, title: "GitHub Dashboard", url: "https://github.com/org/repo" }],
  });
  const protWorld = createMockChromeWorld({
    initialTabs: [{ id: 801, title: "Personal Bank", url: "https://bank.example/" }],
  });
  // Write storage probe needles manually? No — let's bind explicitly via /bind after boot so both profiles are online!
  const workStack = await startRealPipeStack({ world: workWorld, stateDir, userDataDir, autoConnect: false });
  const protStack = await startRealPipeStack({ world: protWorld, stateDir, userDataDir, autoConnect: false });
  try {
    await waitUntil(() => workStack.server?.socketPath && protStack.server?.socketPath, {
      label: "both real-pipe servers listening",
    });
    await hostMod.bridgeRpc({ socketPath: workStack.server.socketPath }, "POST", "/bind", {
      profileDir: "Profile 1",
      profileName: "Work",
    });
    await hostMod.bridgeRpc({ socketPath: protStack.server.socketPath }, "POST", "/bind", {
      profileDir: "Default",
      profileName: "Personal",
    });

    // 1. Disabled profile fails fast without launching Chrome, and doctor reports bridge_disabled
    const disRes = await runCli(["tabs", "Profile 2"]);
    assert.notEqual(disRes.code, 0);
    assert.match(disRes.stderr, /disabled/i);

    const docRes = await runCli(["doctor", "--json"]);
    assert.equal(docRes.code, 0, docRes.stderr);
    const doc = JSON.parse(docRes.stdout);
    const disProf = doc.profiles.find((p) => p.dir === "Profile 2");
    assert.equal(disProf.bridge_disabled, true);
    assert.equal(disProf.bridge_installed, false);

    // 2. Cold background temp-group -> warm --handoff --ttl=45m --label="2FA Login" updates live policy + focuses tab!
    let r = await runCli(["run", "Work", "--session=sso-flow", "--label=Initial", "goto", "https://sso.test/"]);
    assert.equal(r.code, 0, r.stderr);
    const createdTabCount = workWorld.tabs.size;
    workWorld.focusCalls.length = 0;

    r = await runCli(["run", "Work", "--session=sso-flow", "--handoff", "--ttl=45m", "--label=2FA Login", "snapshot"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(workWorld.tabs.size, createdTabCount, "warm --handoff must NOT create a duplicate tab");
    assert.ok(workWorld.focusCalls.length >= 1, "warm --handoff must focus the session tab");

    const stAfterHandoff = await workStack.popupReq({ type: "popup.getState" });
    const ssoRec = stAfterHandoff.sessions.find((s) => s.session === "sso-flow");
    assert.equal(ssoRec.mode, "keep-open", "warm --handoff must flip mode to keep-open");
    assert.equal(ssoRec.background, false, "warm --handoff must flip background to false");
    assert.equal(ssoRec.ttlMs, 45 * 60 * 1000, "warm --handoff --ttl=45m must update ttlMs");
    assert.equal(ssoRec.label, "2FA Login", "warm --handoff --label must update label");

    // 3. Warm `endpoint --json` returns a fresh opaque `cdp_url` without creating a duplicate tab!
    const epWarm = await runCli(["endpoint", "Work", "--session=sso-flow", "--json"]);
    assert.equal(epWarm.code, 0, epWarm.stderr);
    const epJson = JSON.parse(epWarm.stdout);
    assert.equal(epJson.mode, "keep-open");
    assert.match(epJson.cdp_url, OPAQUE_CDP_URL_RE, "warm endpoint --json must include opaque cdp_url");
    assert.equal(workWorld.tabs.size, createdTabCount, "warm endpoint --json must not create duplicate tabs");

    // 4. Warm `--tab-match` without policy flags must preserve prior `--foreground --ttl=1h`!
    r = await runCli(["run", "Work", "--tab-match=GitHub Dashboard", "--foreground", "--ttl=1h", "--label=PR Review", "snapshot"]);
    assert.equal(r.code, 0, r.stderr);
    r = await runCli(["run", "Work", "--tab-match=GitHub Dashboard", "snapshot"]);
    assert.equal(r.code, 0, r.stderr);
    const stTabMatch = await workStack.popupReq({ type: "popup.getState" });
    const ghRec = stTabMatch.sessions.find((s) => s.tabIds.includes(701));
    assert.equal(ghRec?.mode, "existing-tab");
    assert.equal(ghRec?.background, false, "warm --tab-match without flags must preserve background=false");
    assert.equal(ghRec?.ttlMs, 3_600_000, "warm --tab-match without flags must preserve custom ttlMs");
    assert.equal(ghRec?.label, "PR Review", "warm --tab-match without flags must preserve label");

    // 5. cmdDetach invoked from DIFFERENT cwd (cwdB) still detaches Playwright daemon in cwdA!
    r = await runCli(["detach", "Work", "--session=sso-flow"], cwdB);
    assert.equal(r.code, 0, `detach from different cwd failed: ${r.stderr}`);
    const cliStAfterDetach = JSON.parse(fs.readFileSync(cliStateFile, "utf8"));
    assert.equal(
      Object.values(cliStAfterDetach.open).some((e) => e.name === "sso-flow"),
      false,
      "cmdDetach from cwdB must detach sso-flow daemon opened in cwdA"
    );

    // 6. cmdCleanup --all respects protected_profiles AND spares unrelated non-pw-chrome Playwright session!
    r = await runCli(["run", "Personal", "--allow-protected", "--session=prot-sess", "goto", "https://bank.example/"]);
    assert.equal(r.code, 0, r.stderr);
    r = await runCli(["run", "Work", "--session=work-clean-me", "goto", "https://clean.test/"]);
    assert.equal(r.code, 0, r.stderr);

    r = await runCli(["cleanup", "--all"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /skipping protected profile/i);

    const protState = await protStack.popupReq({ type: "popup.getState" });
    assert.ok(
      protState.sessions.some((s) => s.session === "prot-sess"),
      "cleanup --all without --allow-protected must skip protected profile sessions"
    );
    const workState = await workStack.popupReq({ type: "popup.getState" });
    assert.equal(
      workState.sessions.some((s) => s.session === "work-clean-me"),
      false,
      "cleanup --all must clean unprotected profile sessions"
    );
    const cliStAfterCleanup = JSON.parse(fs.readFileSync(cliStateFile, "utf8"));
    assert.ok(
      Object.values(cliStAfterCleanup.open).some((e) => e.name === "headless-e2e"),
      "cleanup --all must spare unrelated non-pw-chrome Playwright sessions"
    );
    assert.ok(
      Object.values(cliStAfterCleanup.open).some((e) => e.name === "prot-sess"),
      "cleanup --all without --allow-protected must spare protected profile's Playwright daemon"
    );

    // With --allow-protected, protected session is cleaned too (while headless-e2e STILL spared!)
    r = await runCli(["cleanup", "--all", "--allow-protected"]);
    assert.equal(r.code, 0, r.stderr);
    const cliStFinal = JSON.parse(fs.readFileSync(cliStateFile, "utf8"));
    assert.equal(Object.values(cliStFinal.open).some((e) => e.name === "prot-sess"), false);
    assert.ok(Object.values(cliStFinal.open).some((e) => e.name === "headless-e2e"));
  } finally {
    await workStack.dispose();
    await protStack.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// 11. Constant & Guard Parity: extension/background.js <-> skills/pw-chrome/scripts/lib/*
// ===========================================================================
await test("[Parity] RESTRICTED_PROTOCOLS, VALID_MODES, GROUP_COLORS, isDebuggableUrl, and CWS preflight match across extension & lib", async () => {
  // Load background.js constants into a passive sandbox (no boot side effects needed beyond inspecting exports)
  const stubAdd = () => {};
  const passiveChrome = {
    runtime: {
      id: hostMod.BRIDGE_EXT_ID,
      getManifest: () => ({ version: "0.3.0" }),
      connectNative: () => ({ postMessage() {}, disconnect() {}, onMessage: { addListener: stubAdd }, onDisconnect: { addListener: stubAdd } }),
      onMessage: { addListener: stubAdd },
      onConnect: { addListener: stubAdd },
      onStartup: { addListener: stubAdd },
      onInstalled: { addListener: stubAdd },
      onUpdateAvailable: { addListener: stubAdd },
    },
    storage: { local: { get: async () => ({ pwChromePaused: true }), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {} },
    alarms: { create: stubAdd, clear: async () => {}, onAlarm: { addListener: stubAdd } },
    permissions: { contains: async () => false, onAdded: { addListener: stubAdd }, onRemoved: { addListener: stubAdd } },
    tabs: { query: async () => [], onCreated: { addListener: stubAdd }, onUpdated: { addListener: stubAdd }, onActivated: { addListener: stubAdd }, onRemoved: { addListener: stubAdd } },
    tabGroups: { onRemoved: { addListener: stubAdd } },
    windows: { onRemoved: { addListener: stubAdd } },
    debugger: { getTargets: async () => [], onEvent: { addListener: stubAdd }, onDetach: { addListener: stubAdd } },
  };
  const sandbox = {
    chrome: passiveChrome,
    crypto,
    navigator: { userAgent: "ParityTest" },
    URL,
    Uint8Array,
    TextDecoder,
    atob,
    btoa,
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
    Date,
    Map,
    Set,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Error,
  };
  vm.runInNewContext(
    `${bgSource}\nglobalThis.__EXPORTS__ = { RESTRICTED_PROTOCOLS, VALID_MODES, GROUP_COLORS, isDebuggableUrl };`,
    sandbox,
    { filename: "extension/background.js" }
  );
  const ext = sandbox.__EXPORTS__;

  assert.deepEqual(
    [...ext.RESTRICTED_PROTOCOLS].sort(),
    [...ipcMod.RESTRICTED_PROTOCOLS].sort(),
    "RESTRICTED_PROTOCOLS must match between extension/background.js and lib/ipc.mjs"
  );
  assert.deepEqual(
    [...ext.VALID_MODES].sort(),
    [...sessionMod.VALID_SESSION_MODES].sort(),
    "VALID_MODES must match between extension/background.js and lib/session.mjs"
  );
  assert.deepEqual(
    [...ext.GROUP_COLORS].sort(),
    [...sessionMod.SUPPORTED_COLORS].sort(),
    "GROUP_COLORS must match between extension/background.js and lib/session.mjs"
  );

  const testUrls = [
    "",
    "about:blank",
    "https://example.com/",
    "http://localhost:3000/app",
    "file:///Users/test/demo.html",
    "chrome://settings/",
    "chrome-extension://abcdef/popup.html",
    "chrome-search://local-ntp/",
    "chrome-untrusted://media-app/",
    "chrome-native://newtab/",
    "chrome-error://chromewebdata/",
    "chrome-distiller://abc/",
    "edge://settings/",
    "devtools://devtools/bundled/inspector.html",
    "view-source:https://example.com/",
    "isolated-app://abc/",
    "https://chromewebstore.google.com/detail/xyz",
    "https://chrome.google.com/webstore/detail/xyz",
    "https://chrome.google.com/webstore2",
    "https://microsoftedge.microsoft.com/addons/detail/xyz",
  ];
  for (const u of testUrls) {
    assert.equal(
      ext.isDebuggableUrl(u),
      ipcMod.isDebuggableUrl(u),
      `isDebuggableUrl parity mismatch for ${JSON.stringify(u)}`
    );
  }

  const cws = cwsMod.validateExtensionForCws(path.join(repoRoot, "extension"));
  assert.equal(cws.ok, true, `CWS preflight failed: ${cws.errors.join("; ")}`);
});

console.log(`\nAll ${passed} Real-Pipe Integration tests passed!`);
