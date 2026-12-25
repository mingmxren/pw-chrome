/**
 * PW Browser Bridge (v0.2.0) - Auditable MV3 Service Worker.
 *
 * Connects to the local pw-chrome Native Messaging host (stdin/stdout pipe, no listening ports)
 * to expose per-profile tab inspection/control, Tab Group session sandboxing, session provenance
 * visibility, alarm-backed TTL expiry cleanup, and on-demand single-tab chrome.debugger CDP relay
 * without remote-debugging confirmation dialogs.
 */

const HOST_NAME = "io.mingmxren.pw_chrome";
const STORAGE_KEY_INSTANCE = "pwChromeInstanceId";
const STORAGE_KEY_PROBE = "pwChromeProbe";
const STORAGE_KEY_PAUSED = "pwChromePaused";
const SESSION_KEY_OWNED = "pwChromeOwnedSessions";
const SESSION_KEY_STATE = "pwChromeSessionState";

const ALARM_SWEEP = "pw-chrome-ttl-sweep";
const ALARM_NEXT = "pw-chrome-next-expire";
const DEFAULT_TEMP_TTL_MS = 15 * 60 * 1000;
const DEFAULT_KEEP_TTL_MS = 30 * 60 * 1000;
const EXTEND_STEP_MS = 15 * 60 * 1000;

const NON_DEBUGGABLE_URL_PREFIXES = [
  "chrome:",
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "edge:",
  "devtools:",
  "view-source:",
  "https://chrome.google.com/webstore",
  "https://chromewebstore.google.com/",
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
const VALID_MODES = new Set(["temp-group", "keep-open", "existing-tab"]);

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

// tabId -> { targetInfo, attachedAt, session }
const attachedTabs = new Map();
// tabId -> sessionName (ONLY tabs created by pw-chrome sessions, never pre-existing user tabs)
const ownedTabSession = new Map();
// sessionName -> { groupId, color }
const sessionGroups = new Map();
// sessionName -> SessionRecord (single source of truth for provenance, mode & TTL)
const sessionMeta = new Map();
// windowId -> { currentTabId, prevTabId } (for restoring active tab when a background session pops up target=_blank)
const lastActiveTabByWindow = new Map();
// popupTabId -> { restoreTabId, windowId, owner, expiresAt } (handles onCreated firing before onActivated)
const pendingBgRestore = new Map();
// chunkId -> { total, received, parts }
const incomingChunks = new Map();
// sessionName -> Promise<void> (serializes group/lifecycle ops per session without cross-session blocking)
const sessionQueues = new Map();
// tabId currently being closed (lets chrome.debugger auto-accept beforeunload dialogs silently)
const closingTabs = new Set();

let persistTimer = null;
let expiryTimer = null;

function isDebuggableUrl(url) {
  if (!url) return true;
  const s = String(url).trim().toLowerCase();
  if (!s) return true;
  return !NON_DEBUGGABLE_URL_PREFIXES.some((prefix) => s.startsWith(prefix));
}

function normalizeMode(raw, fallback = "temp-group") {
  const s = String(raw || "").trim().toLowerCase();
  if (VALID_MODES.has(s)) return s;
  if (s === "bridge-tab") return "existing-tab";
  if (s === "bridge-session") return fallback;
  return fallback;
}

function defaultTtlForMode(mode) {
  return mode === "temp-group" ? DEFAULT_TEMP_TTL_MS : DEFAULT_KEEP_TTL_MS;
}

function findSessionByGroupId(groupId) {
  if (groupId === undefined || groupId === null || groupId < 0) return "";
  for (const [session, entry] of sessionGroups.entries()) {
    if (entry.groupId === groupId) return session;
  }
  return "";
}

function findSessionForTab(tabId) {
  const att = attachedTabs.get(tabId);
  if (att?.session) return att.session;
  const owned = ownedTabSession.get(tabId);
  if (owned) return owned;
  for (const [name, meta] of sessionMeta.entries()) {
    if (Array.isArray(meta.tabIds) && meta.tabIds.includes(tabId)) return name;
  }
  return "";
}

function enqueueSessionOp(session, fn) {
  const key = String(session || "__default__");
  const prev = sessionQueues.get(key) || Promise.resolve();
  const next = prev.then(() => retryOnTabDrag(fn));
  const settled = next.catch(() => {});
  sessionQueues.set(key, settled);
  settled.finally(() => {
    if (sessionQueues.get(key) === settled) sessionQueues.delete(key);
  });
  return next;
}

async function closeTabSafely(tabId, { forceBeforeUnloadMs = 450, timeoutMs = 2500 } = {}) {
  const id = Number(tabId);
  if (!Number.isFinite(id)) return false;
  closingTabs.add(id);
  const wasAttached = attachedTabs.has(id);
  try {
    // Keep chrome.debugger attached during the first chrome.tabs.remove() so any beforeunload
    // handler emits Page.javascriptDialogOpening -> auto-accepted with zero modal flash.
    const firstAttempt = retryOnTabDrag(() => chrome.tabs.remove(id));
    firstAttempt.catch(() => {});

    const firstOutcome = await Promise.race([
      firstAttempt.then(() => "closed").catch((err) => ({ err })),
      new Promise((r) => setTimeout(() => r("pending"), forceBeforeUnloadMs)),
    ]);

    if (firstOutcome === "closed") return true;
    if (typeof firstOutcome === "object" && firstOutcome.err) {
      if (/no tab with id/i.test(String(firstOutcome.err?.message || ""))) return true;
      throw firstOutcome.err;
    }

    // Still pending after forceBeforeUnloadMs: usually paused on a detached beforeunload modal.
    // Check whether the tab is already gone; if still present, issue a second chrome.tabs.remove()
    // which Chromium's UnloadController honors as a forced close cancelling the pending dialog.
    const stillOpen = await chrome.tabs
      .get(id)
      .then(() => true)
      .catch(() => false);
    if (!stillOpen) return true;

    const forceAttempt = retryOnTabDrag(() => chrome.tabs.remove(id));
    forceAttempt.catch(() => {});
    const remainingMs = Math.max(250, timeoutMs - forceBeforeUnloadMs);
    const forceOutcome = await Promise.race([
      forceAttempt.then(() => "closed").catch((err) => ({ err })),
      new Promise((r) => setTimeout(() => r("timeout"), remainingMs)),
    ]);
    if (forceOutcome === "closed") return true;
    if (typeof forceOutcome === "object" && forceOutcome.err) {
      return /no tab with id/i.test(String(forceOutcome.err?.message || ""));
    }
    return await chrome.tabs
      .get(id)
      .then(() => false)
      .catch(() => true);
  } finally {
    closingTabs.delete(id);
    if (wasAttached || attachedTabs.has(id)) {
      attachedTabs.delete(id);
      await chrome.debugger.detach({ tabId: id }).catch(() => {});
      setTabBadge(id, false);
    }
    ownedTabSession.delete(id);
  }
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

async function persistSessionState() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    const ownedTabs = [...ownedTabSession.entries()];
    const groups = [...sessionGroups.entries()];
    const sessions = [...sessionMeta.entries()];
    await chrome.storage.session.set({
      [SESSION_KEY_STATE]: { ownedTabs, groups, sessions },
    });
  } catch {}
}

function scheduleThrottledPersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistSessionState();
  }, 4000);
}

function syncExpirySchedule() {
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }

  let earliest = Infinity;
  for (const meta of sessionMeta.values()) {
    if (Number.isFinite(meta.expiresAt) && meta.expiresAt > 0 && meta.expiresAt < earliest) {
      earliest = meta.expiresAt;
    }
  }

  if (!Number.isFinite(earliest)) {
    chrome.alarms?.clear(ALARM_SWEEP).catch?.(() => {});
    chrome.alarms?.clear(ALARM_NEXT).catch?.(() => {});
    return;
  }

  const now = Date.now();
  const delayMs = Math.max(250, earliest - now);

  // In-memory timer gives exact expiry while the Service Worker is awake.
  if (delayMs <= 60 * 60 * 1000) {
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      void sweepExpiredSessions();
    }, delayMs);
  }

  // chrome.alarms guarantees sweep durability even if the Service Worker sleeps.
  try {
    chrome.alarms?.create(ALARM_NEXT, { when: Math.max(now + 1000, earliest) });
    chrome.alarms?.create(ALARM_SWEEP, { periodInMinutes: 1 });
  } catch {}
}

function upsertSessionMeta(params = {}) {
  const session = String(params.session || "").trim();
  if (!session) return null;

  const now = Date.now();
  const prev = sessionMeta.get(session) || null;
  const fallbackMode = prev?.mode || (params.closeOnDisconnect === false ? "keep-open" : "temp-group");
  // Existing-tab protection is immutable once established.
  const mode =
    prev?.mode === "existing-tab"
      ? "existing-tab"
      : normalizeMode(params.mode, fallbackMode);

  const isExisting = mode === "existing-tab";
  const closeOnDisconnect = isExisting
    ? false
    : typeof params.closeOnDisconnect === "boolean"
      ? params.closeOnDisconnect
      : prev
        ? Boolean(prev.closeOnDisconnect)
        : mode === "temp-group";
  const effectiveMode = isExisting ? "existing-tab" : closeOnDisconnect ? "temp-group" : "keep-open";
  const closeOnExpire = effectiveMode === "temp-group";

  const ttlMs =
    params.ttlMs !== undefined && params.ttlMs !== null && Number.isFinite(Number(params.ttlMs))
      ? Math.max(0, Number(params.ttlMs))
      : prev && Number.isFinite(prev.ttlMs)
        ? prev.ttlMs
        : defaultTtlForMode(effectiveMode);

  const tabIdSet = new Set(Array.isArray(prev?.tabIds) ? prev.tabIds.map(Number).filter(Number.isFinite) : []);
  if (params.tabId !== undefined && Number.isFinite(Number(params.tabId))) {
    tabIdSet.add(Number(params.tabId));
  }
  if (Array.isArray(params.tabIds)) {
    for (const t of params.tabIds) {
      if (Number.isFinite(Number(t))) tabIdSet.add(Number(t));
    }
  }

  let expiresAt = ttlMs > 0 ? now + ttlMs : null;
  const userExtendedUntil = Number(params.userExtendedUntil ?? prev?.userExtendedUntil ?? 0) || 0;
  if (expiresAt !== null && userExtendedUntil > expiresAt) {
    expiresAt = userExtendedUntil;
  }

  const colorRaw = String(params.color || prev?.color || (isExisting ? "" : "blue")).toLowerCase();
  const color = isExisting ? "" : GROUP_COLORS.has(colorRaw) ? colorRaw : "blue";

  const record = {
    session,
    mode: effectiveMode,
    color,
    tabGroup: isExisting ? false : params.tabGroup !== undefined ? Boolean(params.tabGroup) : prev?.tabGroup !== false,
    background: params.background !== undefined ? Boolean(params.background) : prev?.background !== false,
    closeOnExpire,
    closeOnDisconnect,
    agent: String(params.agent || prev?.agent || "cli"),
    subagent: params.subagent !== undefined ? Boolean(params.subagent) : Boolean(prev?.subagent),
    conversationId: String(params.conversationId || prev?.conversationId || ""),
    rootConversationId: String(params.rootConversationId || prev?.rootConversationId || ""),
    workspace: String(params.workspace || prev?.workspace || ""),
    cwd: String(params.cwd || prev?.cwd || ""),
    label: String(params.label || prev?.label || ""),
    ttlMs,
    createdAt: prev?.createdAt || now,
    lastActivityAt: now,
    lastMethod: String(params.lastMethod || prev?.lastMethod || ""),
    expiresAt,
    deferredClose: params.deferredClose !== undefined ? Boolean(params.deferredClose) : false,
    userExtendedUntil,
    tabIds: [...tabIdSet],
  };

  sessionMeta.set(session, record);
  syncExpirySchedule();
  return record;
}

function touchSessionActivity(tabId, methodName = "") {
  const session = findSessionForTab(tabId);
  if (!session) return;
  const meta = sessionMeta.get(session);
  if (!meta) return;

  const now = Date.now();
  meta.lastActivityAt = now;
  if (methodName) meta.lastMethod = String(methodName);
  meta.deferredClose = false;
  if (meta.ttlMs > 0) {
    const nextExpiry = now + meta.ttlMs;
    meta.expiresAt = Math.max(meta.expiresAt || 0, nextExpiry);
  }
  scheduleThrottledPersist();
  syncExpirySchedule();
}

function sendSessionUpdated(meta) {
  if (!meta) return;
  sendToHost({
    type: "session.updated",
    session: meta.session,
    mode: meta.mode,
    closeOnDisconnect: meta.closeOnDisconnect,
    closeOnExpire: meta.closeOnExpire,
    expiresAt: meta.expiresAt,
    userExtendedUntil: meta.userExtendedUntil,
  });
}

async function closeSessionTabs(session, reason = "closed") {
  if (!session) return { closed: [] };
  return await enqueueSessionOp(session, async () => {
    const meta = sessionMeta.get(session);
    if (meta?.mode === "existing-tab") {
      throw new Error(`refusing to close existing-tab session '${session}'`);
    }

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
    if (meta && Array.isArray(meta.tabIds)) {
      for (const tid of meta.tabIds) {
        if (ownedTabSession.get(tid) === session) toClose.add(tid);
      }
    }

    const closed = [];
    for (const tabId of toClose) {
      try {
        if (await closeTabSafely(tabId)) closed.push(tabId);
      } catch {}
    }
    sessionGroups.delete(session);
    sessionMeta.delete(session);
    await persistSessionState();
    syncExpirySchedule();
    sendToHost({ type: "session.closed", session, reason, closedTabs: closed });
    return { closed };
  });
}

async function orphanSessionGroup(session, reason = "orphaned") {
  if (!session) return { ok: true };
  return await enqueueSessionOp(session, async () => {
    const meta = sessionMeta.get(session);
    const grp = sessionGroups.get(session);
    if (grp?.groupId !== undefined) {
      await chrome.tabGroups.update(grp.groupId, { color: "grey" }).catch(() => {});
    }
    const tabIdsToDetach = new Set();
    for (const [tabId, owner] of ownedTabSession.entries()) {
      if (owner === session) {
        ownedTabSession.delete(tabId);
        if (attachedTabs.has(tabId)) tabIdsToDetach.add(tabId);
      }
    }
    if (meta && Array.isArray(meta.tabIds)) {
      for (const tid of meta.tabIds) {
        if (attachedTabs.has(tid)) tabIdsToDetach.add(tid);
      }
    }
    for (const tabId of tabIdsToDetach) {
      attachedTabs.delete(tabId);
      await chrome.debugger.detach({ tabId }).catch(() => {});
      setTabBadge(tabId, false);
    }
    sessionGroups.delete(session);
    sessionMeta.delete(session);
    await persistSessionState();
    syncExpirySchedule();
    sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
    return { ok: true };
  });
}

async function detachSessionOnly(session, reason = "detached") {
  if (!session) return { ok: true };
  const meta = sessionMeta.get(session);
  const tabIds = new Set();
  for (const [tid, att] of attachedTabs.entries()) {
    if (att.session === session) tabIds.add(tid);
  }
  if (meta && Array.isArray(meta.tabIds)) {
    for (const tid of meta.tabIds) tabIds.add(tid);
  }
  for (const tid of tabIds) {
    if (attachedTabs.has(tid)) {
      attachedTabs.delete(tid);
      await chrome.debugger.detach({ tabId: tid }).catch(() => {});
      setTabBadge(tid, false);
    }
  }
  if (meta?.mode === "keep-open") {
    await orphanSessionGroup(session, reason);
  } else {
    sessionMeta.delete(session);
    await persistSessionState();
    syncExpirySchedule();
    sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
  }
  return { ok: true };
}

async function sweepExpiredSessions() {
  if (bootPromise) await bootPromise;
  const now = Date.now();
  const expired = [];
  for (const [name, meta] of sessionMeta.entries()) {
    if (Number.isFinite(meta.expiresAt) && meta.expiresAt > 0 && now >= meta.expiresAt) {
      expired.push({ name, meta });
    }
  }
  for (const { name, meta } of expired) {
    if (meta.mode === "temp-group" && meta.closeOnExpire) {
      await closeSessionTabs(name, "expired").catch(() => {});
    } else if (meta.mode === "keep-open") {
      await orphanSessionGroup(name, "expired").catch(() => {});
    } else {
      // existing-tab: ONLY detach debugger, NEVER close user's tab.
      await detachSessionOnly(name, "expired").catch(() => {});
    }
  }
  syncExpirySchedule();
}

async function buildSessionsSnapshot(allTabsInput = null) {
  const allTabs = allTabsInput || (await chrome.tabs.query({}).catch(() => []));
  const tabById = new Map(allTabs.map((t) => [t.id, t]));
  const result = [];
  const seenSessions = new Set();

  for (const [name, meta] of sessionMeta.entries()) {
    seenSessions.add(name);
    const idSet = new Set(Array.isArray(meta.tabIds) ? meta.tabIds : []);
    for (const [tid, owner] of ownedTabSession.entries()) {
      if (owner === name) idSet.add(tid);
    }
    for (const [tid, att] of attachedTabs.entries()) {
      if (att.session === name) idSet.add(tid);
    }
    const grp = sessionGroups.get(name);
    if (grp?.groupId !== undefined) {
      for (const t of allTabs) {
        if (t.groupId === grp.groupId && t.id !== undefined) idSet.add(t.id);
      }
    }

    const tabs = [];
    for (const tid of idSet) {
      const t = tabById.get(tid);
      if (!t) continue;
      tabs.push({
        tabId: tid,
        windowId: Number(t.windowId ?? 0),
        windowIndex: Number(t.index ?? 0),
        title: String(t.title || `Tab ${tid}`),
        url: String(t.url || t.pendingUrl || ""),
        active: Boolean(t.active),
        attached: attachedTabs.has(tid),
      });
    }
    tabs.sort(
      (a, b) => a.windowId - b.windowId || a.windowIndex - b.windowIndex || a.tabId - b.tabId
    );

    if (tabs.length === 0) continue;

    const attachedCount = tabs.filter((t) => t.attached).length;
    result.push({
      session: meta.session,
      mode: meta.mode,
      color: meta.color || grp?.color || "",
      tabGroup: Boolean(meta.tabGroup),
      closeOnExpire: Boolean(meta.closeOnExpire),
      closeOnDisconnect: Boolean(meta.closeOnDisconnect),
      agent: meta.agent || "cli",
      subagent: Boolean(meta.subagent),
      conversationId: meta.conversationId || "",
      rootConversationId: meta.rootConversationId || "",
      workspace: meta.workspace || "",
      cwd: meta.cwd || "",
      label: meta.label || "",
      ttlMs: meta.ttlMs,
      createdAt: meta.createdAt,
      lastActivityAt: meta.lastActivityAt,
      lastMethod: meta.lastMethod || "",
      expiresAt: meta.expiresAt,
      deferredClose: Boolean(meta.deferredClose),
      userExtendedUntil: meta.userExtendedUntil || 0,
      attachedCount,
      tabIds: tabs.map((t) => t.tabId),
      tabs,
    });
  }

  // Fallback for any attached tab that has no explicit sessionMeta (e.g., raw cdp.attach)
  for (const [tid, att] of attachedTabs.entries()) {
    const sname = att.session || ownedTabSession.get(tid) || `tab-${tid}`;
    if (seenSessions.has(sname)) continue;
    const t = tabById.get(tid);
    if (!t) continue;
    const isOwned = ownedTabSession.has(tid);
    result.push({
      session: sname,
      mode: isOwned ? "temp-group" : "existing-tab",
      color: isOwned ? "blue" : "",
      tabGroup: isOwned,
      closeOnExpire: isOwned,
      closeOnDisconnect: isOwned,
      agent: "cli",
      subagent: false,
      conversationId: "",
      rootConversationId: "",
      workspace: "",
      cwd: "",
      label: "",
      ttlMs: defaultTtlForMode(isOwned ? "temp-group" : "existing-tab"),
      createdAt: att.attachedAt || Date.now(),
      lastActivityAt: att.attachedAt || Date.now(),
      lastMethod: "",
      expiresAt: null,
      deferredClose: false,
      userExtendedUntil: 0,
      attachedCount: 1,
      tabIds: [tid],
      tabs: [
        {
          tabId: tid,
          title: String(t.title || `Tab ${tid}`),
          url: String(t.url || t.pendingUrl || ""),
          active: Boolean(t.active),
          attached: true,
        },
      ],
    });
  }

  // Stable deterministic order: earliest created first (matches Chrome tab strip; never jumps on activity/detach).
  result.sort((a, b) => {
    const ca = Number(a.createdAt || 0);
    const cb = Number(b.createdAt || 0);
    if (ca !== cb) return ca - cb;
    return String(a.session || "").localeCompare(String(b.session || ""));
  });
  return result;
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
    const sess = await chrome.storage.session.get([SESSION_KEY_STATE, SESSION_KEY_OWNED]);
    const saved = sess[SESSION_KEY_STATE] || sess[SESSION_KEY_OWNED];
    if (saved && Array.isArray(saved.ownedTabs)) {
      for (const [tid, sname] of saved.ownedTabs) ownedTabSession.set(Number(tid), String(sname));
    }
    if (saved && Array.isArray(saved.groups)) {
      for (const [sname, g] of saved.groups) sessionGroups.set(String(sname), g);
    }
    if (saved && Array.isArray(saved.sessions)) {
      for (const [sname, meta] of saved.sessions) {
        if (meta && typeof meta === "object") sessionMeta.set(String(sname), meta);
      }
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

  // Reconcile persisted sessionMeta with currently open tabs and sweep any expired ones.
  try {
    const openTabs = await chrome.tabs.query({});
    for (const t of openTabs) {
      if (t.active && t.windowId !== undefined && t.id !== undefined) {
        lastActiveTabByWindow.set(t.windowId, { currentTabId: t.id, prevTabId: null });
      }
    }
    const openIds = new Set(openTabs.map((t) => t.id));
    let dirty = false;
    for (const [tid] of [...ownedTabSession.entries()]) {
      if (!openIds.has(tid)) {
        ownedTabSession.delete(tid);
        dirty = true;
      }
    }
    for (const [sname, meta] of [...sessionMeta.entries()]) {
      const alive = (Array.isArray(meta.tabIds) ? meta.tabIds : []).filter((id) => openIds.has(id));
      for (const [tid, owner] of ownedTabSession.entries()) {
        if (owner === sname && !alive.includes(tid)) alive.push(tid);
      }
      if (alive.length === 0) {
        sessionMeta.delete(sname);
        dirty = true;
      } else if (alive.length !== (meta.tabIds || []).length) {
        meta.tabIds = alive;
        dirty = true;
      }
    }
    if (dirty) await persistSessionState();
  } catch {}

  syncExpirySchedule();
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

async function detachAllDebuggers(reason = "detached_all") {
  const tabIds = [...attachedTabs.keys()];
  attachedTabs.clear();
  await Promise.all(
    tabIds.map(async (tabId) => {
      await chrome.debugger.detach({ tabId }).catch(() => {});
      setTabBadge(tabId, false);
    })
  );
  // Existing-tab & keep-open sessions finish cleanly on detach; temp-group keeps its expiry countdown.
  let changed = false;
  const keepOpenSessions = [];
  for (const [name, meta] of [...sessionMeta.entries()]) {
    if (meta.mode === "existing-tab") {
      sessionMeta.delete(name);
      sendToHost({ type: "session.closed", session: name, reason, closedTabs: [] });
      changed = true;
    } else if (meta.mode === "keep-open") {
      keepOpenSessions.push(name);
    } else if (meta.mode === "temp-group") {
      meta.deferredClose = true;
      changed = true;
    }
  }
  for (const name of keepOpenSessions) {
    await orphanSessionGroup(name, reason).catch(() => {});
  }
  if (changed) {
    await persistSessionState();
    syncExpirySchedule();
  }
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
  return await enqueueSessionOp(sessionName, async () => {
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
    await persistSessionState();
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

    case "session.upsert": {
      const record = upsertSessionMeta(params);
      await persistSessionState();
      return { ok: true, session: record };
    }

    case "session.setPolicy": {
      const session = String(params.session || "").trim();
      if (!session) return { ok: false, error: "session required" };
      const prev = sessionMeta.get(session);
      if (!prev) return { ok: true, updated: false };
      if (prev.mode === "existing-tab") {
        // Existing-tab sessions can never be converted to auto-close.
        if (params.ttlMs !== undefined && Number.isFinite(Number(params.ttlMs))) {
          prev.ttlMs = Math.max(0, Number(params.ttlMs));
          prev.expiresAt = prev.ttlMs > 0 ? Date.now() + prev.ttlMs : null;
          await persistSessionState();
          syncExpirySchedule();
        }
        return { ok: true, updated: true, session: prev };
      }
      if (typeof params.closeOnDisconnect === "boolean") {
        prev.closeOnDisconnect = params.closeOnDisconnect;
        prev.closeOnExpire = params.closeOnDisconnect;
        prev.mode = params.closeOnDisconnect ? "temp-group" : "keep-open";
      }
      if (params.ttlMs !== undefined && Number.isFinite(Number(params.ttlMs))) {
        prev.ttlMs = Math.max(0, Number(params.ttlMs));
        prev.expiresAt = prev.ttlMs > 0 ? Date.now() + prev.ttlMs : null;
      }
      await persistSessionState();
      syncExpirySchedule();
      return { ok: true, updated: true, session: prev };
    }

    case "session.markDetached": {
      const session = String(params.session || "").trim();
      const meta = sessionMeta.get(session);
      if (meta) {
        meta.deferredClose = true;
        await persistSessionState();
        syncExpirySchedule();
      }
      return { ok: true };
    }

    case "session.clearMeta": {
      const session = String(params.session || "").trim();
      if (session) {
        await detachSessionOnly(session, "cleared");
      }
      return { ok: true };
    }

    case "session.list": {
      const sessions = await buildSessionsSnapshot();
      return { sessions };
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
          const ok = await closeTabSafely(tabId);
          closed.push({ tabId, success: ok });
        } catch (err) {
          closed.push({ tabId, success: false, error: err?.message || String(err) });
        }
      }
      await persistSessionState();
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
        const existing = sessionMeta.get(session);
        if (existing) {
          if (!existing.tabIds.includes(tab.id)) existing.tabIds.push(tab.id);
          existing.lastActivityAt = Date.now();
        }
        await persistSessionState();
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

    case "session.closeTabs":
      return await closeSessionTabs(String(params.session || ""), "cli_close");

    case "session.orphanGroup":
      return await orphanSessionGroup(String(params.session || ""), "cli_orphan");

    case "cdp.attach": {
      const tabId = Number(params.tabId);
      let tab = await chrome.tabs.get(tabId);
      // For newly popped-up child tabs (target="_blank"/window.open), wait briefly for the initial
      // navigation to commit a non-empty URL before attaching chrome.debugger. Attaching while
      // tab.url === "" on a cross-site popup can miss Page.frameNavigated across the RFH swap.
      if (params.waitForCommit && !tab.url) {
        const deadline = Date.now() + 5000;
        let idleSince = 0;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40));
          tab = await chrome.tabs.get(tabId);
          if (tab.url) break;
          if (!tab.pendingUrl && tab.status === "complete") {
            if (!idleSince) idleSince = Date.now();
            // Chrome briefly reports url=""/pendingUrl=""/status="complete" right after onCreated
            // before kicking off a cross-origin navigation; allow a short grace window.
            if (Date.now() - idleSince >= 600) break;
          } else {
            idleSince = 0;
          }
        }
      }
      if (!isDebuggableUrl(tab.url || tab.pendingUrl || "")) {
        throw new Error(`cannot attach debugger to restricted browser page: ${tab.url || tab.pendingUrl}`);
      }
      // If the user explicitly targeted a discarded/sleeping tab, wake ONLY that single tab
      // in the background before attaching chrome.debugger so Playwright sees a live renderer
      // instead of falling back to a blank page.
      if (tab.discarded && typeof chrome.tabs.reload === "function") {
        await chrome.tabs.reload(tabId).catch(() => {});
        const wakeDeadline = Date.now() + 5000;
        let sawUndiscardedAt = 0;
        while (Date.now() < wakeDeadline) {
          await new Promise((r) => setTimeout(r, 100));
          tab = await chrome.tabs.get(tabId);
          if (!tab.discarded) {
            if (!sawUndiscardedAt) sawUndiscardedAt = Date.now();
            if (tab.status === "complete" || Date.now() - sawUndiscardedAt >= 1200) break;
          }
        }
      }
      if (!attachedTabs.has(tabId)) {
        await chrome.debugger.attach({ tabId }, "1.3");
      }
      const { targetInfo } = await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo", {});
      const session = String(params.session || ownedTabSession.get(tabId) || "");
      attachedTabs.set(tabId, { targetInfo, attachedAt: Date.now(), session });
      if (session) {
        const meta = sessionMeta.get(session);
        if (meta) {
          if (!meta.tabIds.includes(tabId)) meta.tabIds.push(tabId);
          meta.deferredClose = false;
          meta.lastActivityAt = Date.now();
          if (meta.ttlMs > 0) {
            meta.expiresAt = Math.max(meta.expiresAt || 0, Date.now() + meta.ttlMs);
          }
          await persistSessionState();
          syncExpirySchedule();
        }
      }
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
      touchSessionActivity(tabId, params.method || "");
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
  // Auto-accept beforeunload dialogs triggered while closeTabSafely() is closing this tab.
  if (
    closingTabs.has(source.tabId) &&
    method === "Page.javascriptDialogOpening" &&
    params?.type === "beforeunload"
  ) {
    void chrome.debugger
      .sendCommand({ tabId: source.tabId }, "Page.handleJavaScriptDialog", { accept: true })
      .catch(() => {});
    return;
  }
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
  const prev = attachedTabs.get(source.tabId);
  attachedTabs.delete(source.tabId);
  setTabBadge(source.tabId, false);
  if (prev?.session) {
    const meta = sessionMeta.get(prev.session);
    if (meta?.mode === "existing-tab") {
      const anyStillAttached = meta.tabIds.some((tid) => attachedTabs.has(tid));
      if (!anyStillAttached) {
        sessionMeta.delete(prev.session);
        void persistSessionState();
        syncExpirySchedule();
      }
    }
  }
  sendToHost({
    type: "cdp.detached",
    tabId: source.tabId,
    reason,
  });
});

chrome.tabs.onActivated?.addListener((activeInfo) => {
  if (!activeInfo || activeInfo.windowId === undefined || activeInfo.tabId === undefined) return;
  const { tabId, windowId } = activeInfo;
  const guard = pendingBgRestore.get(tabId);
  if (guard) {
    pendingBgRestore.delete(tabId);
    if (guard.windowId === windowId && Date.now() <= guard.expiresAt && guard.restoreTabId !== tabId) {
      void chrome.tabs.update(guard.restoreTabId, { active: true }).catch(() => {});
      return;
    }
  }
  // If the user manually switched to another tab in the same window while a background popup
  // restore guard is still pending, track the user's new choice (or cancel if they clicked into
  // the automation session itself) so we never revert a manual click.
  for (const [popupId, g] of [...pendingBgRestore.entries()]) {
    if (g.windowId !== windowId) continue;
    if (g.owner && ownedTabSession.get(tabId) === g.owner) {
      pendingBgRestore.delete(popupId);
    } else if (g.restoreTabId !== tabId) {
      g.restoreTabId = tabId;
    }
  }
  const prev = lastActiveTabByWindow.get(windowId);
  const prevTabId = prev && prev.currentTabId !== tabId ? prev.currentTabId : prev?.prevTabId ?? null;
  lastActiveTabByWindow.set(windowId, { currentTabId: tabId, prevTabId });
});

chrome.windows.onRemoved?.addListener((windowId) => {
  lastActiveTabByWindow.delete(windowId);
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
    const meta = sessionMeta.get(owner);
    if (meta?.mode === "existing-tab") return;

    // For background sessions, Chrome's native target="_blank"/window.open activates the new tab
    // inside its window (and often sets tab.openerTabId to the window's active tab rather than
    // the background opener). Restore the user's previous active tab without touching OS window
    // focus, unless the user was actively viewing a tab owned by this session or --foreground.
    if (meta?.background !== false && tab.windowId !== undefined) {
      const winState = lastActiveTabByWindow.get(tab.windowId);
      const alreadyActivatedPopup = winState?.currentTabId === tab.id;
      const restoreTabId = alreadyActivatedPopup ? winState?.prevTabId : winState?.currentTabId;
      const shouldRestore =
        Number.isFinite(restoreTabId) &&
        restoreTabId !== tab.id &&
        ownedTabSession.get(restoreTabId) !== owner;
      if (shouldRestore) {
        if (alreadyActivatedPopup) {
          void chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
        } else {
          pendingBgRestore.set(tab.id, {
            restoreTabId,
            windowId: tab.windowId,
            owner,
            expiresAt: Date.now() + 500,
          });
          if (tab.active) {
            // Fallback in case Chrome already marked tab.active without firing a subsequent onActivated.
            setTimeout(() => {
              const g = pendingBgRestore.get(tab.id);
              if (!g) return;
              pendingBgRestore.delete(tab.id);
              if (Date.now() <= g.expiresAt) {
                void chrome.tabs.update(g.restoreTabId, { active: true }).catch(() => {});
              }
            }, 30);
          }
        }
      }
    }

    ownedTabSession.set(tab.id, owner);
    if (meta && !meta.tabIds.includes(tab.id)) {
      meta.tabIds.push(tab.id);
      meta.lastActivityAt = Date.now();
    }
    void persistSessionState();
    const grp = sessionGroups.get(owner);
    if (grp && tab.groupId !== grp.groupId) {
      void moveTabIntoSessionGroup(tab.id, owner, grp.color).catch(() => {});
    }
    // Notify local host so active temp-group/keep-open CDP proxies auto-attach popup/target=_blank child tabs.
    sendToHost({
      type: "session.tabCreated",
      session: owner,
      tabId: tab.id,
      openerTabId: tab.openerTabId ?? null,
    });
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    if (bootPromise) await bootPromise;
    attachedTabs.delete(tabId);
    pendingBgRestore.delete(tabId);
    for (const st of lastActiveTabByWindow.values()) {
      if (st.prevTabId === tabId) st.prevTabId = null;
      if (st.currentTabId === tabId) {
        st.currentTabId = st.prevTabId;
        st.prevTabId = null;
      }
    }
    const owned = ownedTabSession.get(tabId);
    let dirty = ownedTabSession.delete(tabId);
    for (const [sname, meta] of [...sessionMeta.entries()]) {
      if (Array.isArray(meta.tabIds) && meta.tabIds.includes(tabId)) {
        meta.tabIds = meta.tabIds.filter((id) => id !== tabId);
        dirty = true;
        const hasOwned = [...ownedTabSession.values()].some((o) => o === sname);
        if (meta.tabIds.length === 0 && !hasOwned) {
          sessionMeta.delete(sname);
          sessionGroups.delete(sname);
        }
      }
    }
    if (dirty || owned) {
      void persistSessionState();
      syncExpirySchedule();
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
        void persistSessionState();
      }
    }
  })();
});

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM_SWEEP || alarm?.name === ALARM_NEXT) {
    void sweepExpiredSessions();
  }
});

// Popup UI message channel (restricted strictly to this extension).
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id && sender.id !== chrome.runtime.id) return false;
  (async () => {
    if (bootPromise) await bootPromise;
    switch (msg?.type) {
      case "popup.getState": {
        const allTabs = await chrome.tabs.query({}).catch(() => []);
        const sessions = await buildSessionsSnapshot(allTabs);
        const attachedTabInfos = [];
        for (const [tabId, att] of attachedTabs.entries()) {
          const t = allTabs.find((x) => x.id === tabId);
          attachedTabInfos.push({
            tabId,
            title: String(t?.title || `Tab ${tabId}`),
            url: String(t?.url || ""),
            session: att.session || ownedTabSession.get(tabId) || "",
          });
        }
        const managedTabIds = new Set();
        for (const s of sessions) {
          for (const tid of s.tabIds) managedTabIds.add(tid);
        }
        return {
          ok: true,
          now: Date.now(),
          version: chrome.runtime.getManifest().version,
          connected,
          hostMissing,
          paused,
          lastError,
          instanceId,
          binding,
          openTabCount: allTabs.length,
          attachedCount: attachedTabs.size,
          managedTabCount: managedTabIds.size,
          sessions,
          attachedTabInfos,
          ownedSessions: [...new Set(ownedTabSession.values())],
          extensionId: chrome.runtime.id,
        };
      }
      case "popup.focusTab": {
        const tabId = Number(msg.tabId);
        if (!Number.isFinite(tabId)) return { ok: false, error: "invalid tabId" };
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (tab?.windowId !== undefined) {
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }
        return { ok: true };
      }
      case "popup.keepSession": {
        const session = String(msg.session || "");
        const meta = sessionMeta.get(session);
        if (!meta) return { ok: false, error: "session not found" };
        if (meta.mode === "existing-tab") return { ok: true };
        const anyAttached = meta.tabIds.some((tid) => attachedTabs.has(tid));
        if (!anyAttached || meta.deferredClose) {
          // Debugger already detached (e.g. waiting in deferredClose): preserve tabs & turn group grey now.
          await orphanSessionGroup(session, "user_keep");
          return { ok: true, preserved: true };
        }
        const now = Date.now();
        meta.mode = "keep-open";
        meta.closeOnExpire = false;
        meta.closeOnDisconnect = false;
        meta.deferredClose = false;
        if (meta.ttlMs > 0) {
          meta.ttlMs = Math.max(meta.ttlMs, DEFAULT_KEEP_TTL_MS);
          meta.expiresAt = Math.max(meta.expiresAt || 0, now + meta.ttlMs);
        }
        await persistSessionState();
        syncExpirySchedule();
        sendSessionUpdated(meta);
        return { ok: true, session: meta };
      }
      case "popup.extendSession": {
        const session = String(msg.session || "");
        const deltaMs = Number.isFinite(Number(msg.deltaMs)) ? Number(msg.deltaMs) : EXTEND_STEP_MS;
        const meta = sessionMeta.get(session);
        if (!meta) return { ok: false, error: "session not found" };
        const now = Date.now();
        const base = Number.isFinite(meta.expiresAt) && meta.expiresAt > now ? meta.expiresAt : now;
        meta.expiresAt = base + Math.max(60_000, deltaMs);
        meta.userExtendedUntil = meta.expiresAt;
        if (meta.ttlMs <= 0) meta.ttlMs = defaultTtlForMode(meta.mode);
        await persistSessionState();
        syncExpirySchedule();
        sendSessionUpdated(meta);
        return { ok: true, expiresAt: meta.expiresAt };
      }
      case "popup.detachSession": {
        const session = String(msg.session || "");
        if (!session) return { ok: false, error: "session required" };
        await detachSessionOnly(session, "user_detach");
        return { ok: true };
      }
      case "popup.closeSession": {
        const session = String(msg.session || "");
        if (!session) return { ok: false, error: "session required" };
        const meta = sessionMeta.get(session);
        if (meta?.mode === "existing-tab") {
          return { ok: false, error: "existing user tabs cannot be closed via Close Session" };
        }
        await closeSessionTabs(session, "user_close");
        return { ok: true };
      }
      case "popup.detachTab": {
        const tabId = Number(msg.tabId);
        if (Number.isFinite(tabId) && attachedTabs.has(tabId)) {
          const prev = attachedTabs.get(tabId);
          attachedTabs.delete(tabId);
          await chrome.debugger.detach({ tabId }).catch(() => {});
          setTabBadge(tabId, false);
          if (prev?.session) {
            const meta = sessionMeta.get(prev.session);
            if (meta?.mode === "existing-tab") {
              const anyStill = meta.tabIds.some((tid) => attachedTabs.has(tid));
              if (!anyStill) {
                sessionMeta.delete(prev.session);
                await persistSessionState();
                syncExpirySchedule();
              }
            }
          }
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
  await sweepExpiredSessions();
  if (!paused) await connectHost();
  setGlobalBadge();
}

void boot();
