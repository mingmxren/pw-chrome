/**
 * pw-chrome Bridge - Minimal auditable MV3 Service Worker.
 *
 * Connects to the local pw-chrome Native Messaging host (stdin/stdout pipe, no listening ports)
 * to expose per-profile tab inspection/control, Tab Group session sandboxing, and on-demand
 * single-tab chrome.debugger CDP relay without remote-debugging confirmation dialogs.
 */

const HOST_NAME = "io.mingmxren.pw_chrome";
const STORAGE_KEY_INSTANCE = "pwChromeInstanceId";
const STORAGE_KEY_PROBE = "pwChromeProbe";
const STORAGE_KEY_PAUSED = "pwChromePaused";
const SESSION_KEY_OWNED = "pwChromeOwnedSessions";

const NON_DEBUGGABLE_SCHEMES = [
  "chrome:",
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "edge:",
  "devtools:",
  "view-source:",
];
const MAX_TRANSIENT_RECONNECTS = 6;
const GROUP_COLORS = new Set([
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

let port = null;
let connected = false;
let hostMissing = false;
let lastError = "";
let reconnectDelayMs = 1000;
let reconnectAttempts = 0;
let reconnectTimer = null;

let instanceId = "";
let probeNonce = "";
let binding = null; // auto-detected by native-host: { profileDir, profileName }
let paused = false;

// tabId -> { targetInfo, attachedAt }
const attachedTabs = new Map();
// tabId -> sessionName (ONLY tabs created by pw-chrome sessions, never pre-existing user tabs)
const ownedTabSession = new Map();
// sessionName -> { groupId, color }
const sessionGroups = new Map();
// chunkId -> { total, received, parts }
const incomingChunks = new Map();

let groupQueue = Promise.resolve();

function isDebuggableUrl(url) {
  if (!url) return true;
  return !NON_DEBUGGABLE_SCHEMES.some((scheme) => String(url).startsWith(scheme));
}

function findSessionByGroupId(groupId) {
  if (groupId === undefined || groupId === null || groupId < 0) return "";
  for (const [session, entry] of sessionGroups.entries()) {
    if (entry.groupId === groupId) return session;
  }
  return "";
}

function enqueueGroupOp(fn) {
  const next = groupQueue.then(() => retryOnTabDrag(fn));
  groupQueue = next.catch(() => {});
  return next;
}

async function retryOnTabDrag(action) {
  for (const delay of [100, 200, 400, 800]) {
    try {
      return await action();
    } catch (err) {
      if (!String(err?.message || "").includes("user may be dragging a tab")) throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  return await action();
}

function setTabBadge(tabId, active) {
  const ops = active
    ? [
        chrome.action.setBadgeText({ tabId, text: "●" }),
        chrome.action.setBadgeBackgroundColor({ tabId, color: "#2563EB" }),
        chrome.action.setBadgeTextColor?.({ tabId, color: "#FFFFFF" }),
      ].filter(Boolean)
    : [chrome.action.setBadgeText({ tabId, text: "" })];
  Promise.all(ops).catch(() => {});
}

function isHostMissingError(msg) {
  return /not found|forbidden|not specified/i.test(String(msg || ""));
}

function setGlobalBadge() {
  if (paused) {
    chrome.action.setBadgeText({ text: "OFF" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#64748B" }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ color: "#FFFFFF" }).catch(() => {});
  } else if (connected || hostMissing) {
    // Keep icon clean when connected or awaiting initial CLI setup (avoid alarming red badge on fresh install).
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ text: "!" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#DC2626" }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ color: "#FFFFFF" }).catch(() => {});
  }
}

async function persistOwnedState() {
  try {
    const ownedTabs = [...ownedTabSession.entries()];
    const groups = [...sessionGroups.entries()];
    await chrome.storage.session.set({
      [SESSION_KEY_OWNED]: { ownedTabs, groups },
    });
  } catch {}
}

async function restoreState() {
  const local = await chrome.storage.local.get([
    STORAGE_KEY_INSTANCE,
    STORAGE_KEY_PAUSED,
  ]);
  instanceId = local[STORAGE_KEY_INSTANCE] || crypto.randomUUID();
  probeNonce = crypto.randomUUID();
  await chrome.storage.local
    .set({
      [STORAGE_KEY_INSTANCE]: instanceId,
      [STORAGE_KEY_PROBE]: probeNonce,
    })
    .catch(() => {});
  paused = Boolean(local[STORAGE_KEY_PAUSED]);

  try {
    const sess = await chrome.storage.session.get(SESSION_KEY_OWNED);
    const saved = sess[SESSION_KEY_OWNED];
    if (saved && Array.isArray(saved.ownedTabs)) {
      for (const [tid, sname] of saved.ownedTabs) ownedTabSession.set(tid, sname);
    }
    if (saved && Array.isArray(saved.groups)) {
      for (const [sname, g] of saved.groups) sessionGroups.set(sname, g);
    }
  } catch {}

  // Clean up any stale debugger attachments left over from a previous service worker run.
  try {
    const targets = await chrome.debugger.getTargets();
    await Promise.all(
      targets.map(async (t) => {
        if (t.tabId !== undefined && t.attached) {
          await chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
          setTabBadge(t.tabId, false);
        }
      })
    );
  } catch {}
}

function sendToHost(msg) {
  if (!port) return;
  try {
    port.postMessage(msg);
  } catch (err) {
    lastError = err?.message || String(err);
  }
}

function scheduleReconnect() {
  if (paused || hostMissing || reconnectTimer) return;
  if (reconnectAttempts >= MAX_TRANSIENT_RECONNECTS) return;
  const delay = reconnectDelayMs;
  reconnectAttempts += 1;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectHost();
  }, delay);
}

function disconnectHost() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (port) {
    const p = port;
    port = null;
    try {
      p.disconnect();
    } catch {}
  }
  connected = false;
  setGlobalBadge();
}

async function detachAllDebuggers() {
  const tabIds = [...attachedTabs.keys()];
  attachedTabs.clear();
  await Promise.all(
    tabIds.map(async (tabId) => {
      await chrome.debugger.detach({ tabId }).catch(() => {});
      setTabBadge(tabId, false);
    })
  );
}

async function connectHost() {
  if (paused || port) return;
  try {
    if (!probeNonce) {
      probeNonce = crypto.randomUUID();
      await chrome.storage.local.set({ [STORAGE_KEY_PROBE]: probeNonce }).catch(() => {});
    }
    if (paused || port) return;

    const p = chrome.runtime.connectNative(HOST_NAME);
    port = p;
    connected = true;
    hostMissing = false;
    lastError = "";
    setGlobalBadge();

    p.onMessage.addListener((msg) => {
      reconnectDelayMs = 1000;
      reconnectAttempts = 0;
      hostMissing = false;
      void handleHostMessage(msg);
    });

    p.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message || "";
      if (port === p) {
        port = null;
        connected = false;
        if (errMsg) lastError = errMsg;
        hostMissing = isHostMissingError(errMsg);
        setGlobalBadge();
        void detachAllDebuggers();
        if (!hostMissing) scheduleReconnect();
      }
    });

    sendToHost({
      type: "hello",
      extVersion: chrome.runtime.getManifest().version,
      instanceId,
      probeNonce,
      binding,
      paused,
      userAgent: navigator.userAgent,
    });
  } catch (err) {
    port = null;
    connected = false;
    lastError = err?.message || String(err);
    hostMissing = isHostMissingError(lastError);
    setGlobalBadge();
    if (!hostMissing) scheduleReconnect();
  }
}

async function handleHostMessage(rawMsg) {
  if (!rawMsg || typeof rawMsg !== "object") return;

  let msg = rawMsg;
  if (msg.type === "chunk") {
    const { chunkId, index, total, data } = msg;
    let entry = incomingChunks.get(chunkId);
    if (!entry) {
      entry = { total, received: 0, parts: new Array(total) };
      incomingChunks.set(chunkId, entry);
    }
    if (entry.parts[index] === undefined) {
      entry.parts[index] = data;
      entry.received += 1;
    }
    if (entry.received < entry.total) return;
    incomingChunks.delete(chunkId);
    try {
      msg = JSON.parse(entry.parts.join(""));
    } catch {
      return;
    }
  }

  if (msg.type === "host.hello") {
    if (msg.binding && msg.binding.profileDir) {
      binding = {
        profileDir: String(msg.binding.profileDir),
        profileName: String(msg.binding.profileName || msg.binding.profileDir),
      };
    }
    return;
  }

  if (msg.type !== "req") return;
  const { id, method, params } = msg;
  try {
    const result = await dispatchRequest(method, params || {});
    sendToHost({ type: "res", id, ok: true, result: result ?? {} });
  } catch (err) {
    sendToHost({
      type: "res",
      id,
      ok: false,
      error: parseCdpError(err),
    });
  }
}

function parseCdpError(err) {
  const raw = err?.message || String(err);
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.message === "string") {
      return { code: parsed.code, message: parsed.message };
    }
  } catch {}
  return { message: raw };
}

async function moveTabIntoSessionGroup(tabId, sessionName, color) {
  if (!sessionName) return null;
  const safeColor = GROUP_COLORS.has(color) ? color : "blue";
  return await enqueueGroupOp(async () => {
    const tab = await chrome.tabs.get(tabId);
    const existing = sessionGroups.get(sessionName);
    let groupId = existing?.groupId;

    if (groupId !== undefined) {
      try {
        const g = await chrome.tabGroups.get(groupId);
        if (!g || g.windowId !== tab.windowId) groupId = undefined;
      } catch {
        groupId = undefined;
      }
    }

    if (groupId === undefined) {
      groupId = await chrome.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId: tab.windowId },
      });
      await chrome.tabGroups.update(groupId, {
        title: sessionName,
        color: safeColor,
      });
    } else {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
      await chrome.tabGroups.update(groupId, { title: sessionName, color: safeColor });
    }
    sessionGroups.set(sessionName, { groupId, color: safeColor });
    await persistOwnedState();
    return groupId;
  });
}

async function dispatchRequest(method, params) {
  switch (method) {
    case "ping":
      return { ok: true, instanceId, binding, paused };

    case "binding.set": {
      binding = {
        profileDir: String(params.profileDir || ""),
        profileName: String(params.profileName || params.profileDir || ""),
      };
      return { binding };
    }

    case "tabs.list": {
      const [tabs, groups] = await Promise.all([
        chrome.tabs.query({}),
        chrome.tabGroups.query({}).catch(() => []),
      ]);
      const groupById = new Map(groups.map((g) => [g.id, g]));
      return {
        tabs: tabs.map((t) => {
          const grp = t.groupId >= 0 ? groupById.get(t.groupId) : null;
          return {
            tabId: t.id,
            windowId: t.windowId,
            windowIndex: t.index,
            active: Boolean(t.active),
            title: String(t.title || ""),
            url: String(t.url || t.pendingUrl || ""),
            discarded: Boolean(t.discarded),
            groupId: t.groupId >= 0 ? t.groupId : null,
            groupTitle: grp?.title || "",
            groupColor: grp?.color || "",
            attached: attachedTabs.has(t.id),
            ownedBySession: ownedTabSession.get(t.id) || "",
          };
        }),
      };
    }

    case "tabs.focus": {
      const tabId = Number(params.tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab?.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return { tabId, windowId: tab?.windowId };
    }

    case "tabs.close": {
      const ids = (Array.isArray(params.tabIds) ? params.tabIds : [params.tabId])
        .map(Number)
        .filter(Number.isFinite);
      const closed = [];
      for (const tabId of ids) {
        try {
          if (attachedTabs.has(tabId)) {
            await chrome.debugger.detach({ tabId }).catch(() => {});
            attachedTabs.delete(tabId);
            setTabBadge(tabId, false);
          }
          await chrome.tabs.remove(tabId);
          ownedTabSession.delete(tabId);
          closed.push({ tabId, success: true });
        } catch (err) {
          closed.push({ tabId, success: false, error: err?.message || String(err) });
        }
      }
      await persistOwnedState();
      return { closed };
    }

    case "tabs.create": {
      const createOpts = {
        url: params.url || "about:blank",
        active: Boolean(params.active),
      };
      let tab;
      try {
        tab = await chrome.tabs.create(createOpts);
      } catch (err) {
        if (!/no current window/i.test(String(err?.message || ""))) throw err;
        const win = await chrome.windows.create({
          url: createOpts.url,
          focused: createOpts.active,
        });
        tab = win?.tabs?.[0];
        if (!tab) throw err;
      }
      const session = params.session ? String(params.session) : "";
      let groupId = null;
      if (session) {
        ownedTabSession.set(tab.id, session);
        await persistOwnedState();
        if (params.tabGroup !== false) {
          groupId = await moveTabIntoSessionGroup(tab.id, session, params.color).catch(() => null);
        }
      }
      return {
        tabId: tab.id,
        windowId: tab.windowId,
        title: String(tab.title || ""),
        url: String(tab.url || tab.pendingUrl || createOpts.url),
        groupId,
        ownedBySession: session,
      };
    }

    case "session.closeTabs": {
      const session = String(params.session || "");
      if (!session) return { closed: [] };
      return await enqueueGroupOp(async () => {
        const toClose = new Set();
        for (const [tabId, owner] of ownedTabSession.entries()) {
          if (owner === session) toClose.add(tabId);
        }
        const grp = sessionGroups.get(session);
        if (grp?.groupId !== undefined) {
          const grpTabs = await chrome.tabs.query({ groupId: grp.groupId }).catch(() => []);
          for (const t of grpTabs) {
            if (t.id !== undefined) toClose.add(t.id);
          }
        }
        const closed = [];
        for (const tabId of toClose) {
          if (attachedTabs.has(tabId)) {
            await chrome.debugger.detach({ tabId }).catch(() => {});
            attachedTabs.delete(tabId);
            setTabBadge(tabId, false);
          }
          try {
            await retryOnTabDrag(() => chrome.tabs.remove(tabId));
            closed.push(tabId);
          } catch {}
          ownedTabSession.delete(tabId);
        }
        sessionGroups.delete(session);
        await persistOwnedState();
        return { closed };
      });
    }

    case "session.orphanGroup": {
      const session = String(params.session || "");
      return await enqueueGroupOp(async () => {
        const grp = sessionGroups.get(session);
        if (grp?.groupId !== undefined) {
          await chrome.tabGroups.update(grp.groupId, { color: "grey" }).catch(() => {});
        }
        sessionGroups.delete(session);
        for (const [tabId, owner] of ownedTabSession.entries()) {
          if (owner === session) ownedTabSession.delete(tabId);
        }
        await persistOwnedState();
        return { ok: true };
      });
    }

    case "cdp.attach": {
      const tabId = Number(params.tabId);
      const tab = await chrome.tabs.get(tabId);
      if (!isDebuggableUrl(tab.url || tab.pendingUrl || "")) {
        throw new Error(`cannot attach debugger to restricted browser page: ${tab.url || tab.pendingUrl}`);
      }
      if (!attachedTabs.has(tabId)) {
        await chrome.debugger.attach({ tabId }, "1.3");
      }
      const { targetInfo } = await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo", {});
      attachedTabs.set(tabId, { targetInfo, attachedAt: Date.now() });
      setTabBadge(tabId, true);
      return { tabId, targetInfo };
    }

    case "cdp.detach": {
      const tabId = Number(params.tabId);
      if (attachedTabs.has(tabId)) {
        attachedTabs.delete(tabId);
        await chrome.debugger.detach({ tabId }).catch(() => {});
        setTabBadge(tabId, false);
      }
      return { ok: true };
    }

    case "cdp.send": {
      const tabId = Number(params.tabId);
      const target = params.cdpSessionId ? { tabId, sessionId: params.cdpSessionId } : { tabId };
      return await chrome.debugger.sendCommand(target, params.method, params.params || {});
    }

    default:
      throw new Error(`unknown bridge method: ${method}`);
  }
}

// Forward debugger events and tab lifecycle events to the local native host.
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return;
  sendToHost({
    type: "cdp.event",
    tabId: source.tabId,
    cdpSessionId: source.sessionId || "",
    method,
    params,
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  attachedTabs.delete(source.tabId);
  setTabBadge(source.tabId, false);
  sendToHost({
    type: "cdp.detached",
    tabId: source.tabId,
    reason,
  });
});

// Inherit session Tab Group ownership for popup/window.open child tabs (including cross-origin
// or noopener popups that inherit groupId without openerTabId) so no grey orphans leak.
chrome.tabs.onCreated.addListener((tab) => {
  void (async () => {
    if (bootPromise) await bootPromise;
    let owner = "";
    if (tab.openerTabId !== undefined) {
      owner = ownedTabSession.get(tab.openerTabId) || "";
    }
    if (!owner && tab.groupId !== undefined && tab.groupId >= 0) {
      owner = findSessionByGroupId(tab.groupId);
    }
    if (!owner) return;
    ownedTabSession.set(tab.id, owner);
    void persistOwnedState();
    const grp = sessionGroups.get(owner);
    if (grp && tab.groupId !== grp.groupId) {
      void moveTabIntoSessionGroup(tab.id, owner, grp.color).catch(() => {});
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    if (bootPromise) await bootPromise;
    attachedTabs.delete(tabId);
    if (ownedTabSession.delete(tabId)) {
      void persistOwnedState();
    }
    sendToHost({ type: "tab.removed", tabId });
  })();
});

chrome.tabGroups.onRemoved.addListener((group) => {
  void (async () => {
    if (bootPromise) await bootPromise;
    for (const [session, entry] of sessionGroups.entries()) {
      if (entry.groupId === group.id) {
        sessionGroups.delete(session);
        void persistOwnedState();
      }
    }
  })();
});

// Popup UI message channel (restricted strictly to this extension).
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id && sender.id !== chrome.runtime.id) return false;
  (async () => {
    if (bootPromise) await bootPromise;
    switch (msg?.type) {
      case "popup.getState": {
        const allTabs = await chrome.tabs.query({}).catch(() => []);
        const attachedTabInfos = [];
        for (const tabId of attachedTabs.keys()) {
          const t = allTabs.find((x) => x.id === tabId);
          attachedTabInfos.push({
            tabId,
            title: String(t?.title || `Tab ${tabId}`),
            url: String(t?.url || ""),
            session: ownedTabSession.get(tabId) || "",
          });
        }
        return {
          ok: true,
          version: chrome.runtime.getManifest().version,
          connected,
          hostMissing,
          paused,
          lastError,
          instanceId,
          binding,
          openTabCount: allTabs.length,
          attachedCount: attachedTabs.size,
          attachedTabInfos,
          ownedSessions: [...new Set(ownedTabSession.values())],
          extensionId: chrome.runtime.id,
        };
      }
      case "popup.detachTab": {
        const tabId = Number(msg.tabId);
        if (Number.isFinite(tabId) && attachedTabs.has(tabId)) {
          attachedTabs.delete(tabId);
          await chrome.debugger.detach({ tabId }).catch(() => {});
          setTabBadge(tabId, false);
        }
        return { ok: true };
      }
      case "popup.reconnect": {
        paused = false;
        hostMissing = false;
        lastError = "";
        reconnectDelayMs = 1000;
        reconnectAttempts = 0;
        await chrome.storage.local.set({ [STORAGE_KEY_PAUSED]: false }).catch(() => {});
        disconnectHost();
        await connectHost();
        return { ok: true, connected, hostMissing };
      }
      case "popup.setPaused":
        paused = Boolean(msg.paused);
        await chrome.storage.local.set({ [STORAGE_KEY_PAUSED]: paused });
        if (paused) {
          await detachAllDebuggers();
          disconnectHost();
        } else {
          hostMissing = false;
          reconnectDelayMs = 1000;
          reconnectAttempts = 0;
          await connectHost();
        }
        return { ok: true, paused, connected, hostMissing };
      case "popup.detachAll":
        await detachAllDebuggers();
        return { ok: true };
      default:
        return { ok: false, error: "unknown popup message" };
    }
  })().then(sendResponse, (err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

chrome.runtime.onStartup.addListener(() => {
  void boot();
});
chrome.runtime.onInstalled.addListener(() => {
  void boot();
});

let bootPromise = null;
async function boot() {
  if (!bootPromise) {
    bootPromise = restoreState();
  }
  await bootPromise;
  if (!paused) await connectHost();
  setGlobalBadge();
}

void boot();
