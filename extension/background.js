/**
 * PW Browser Bridge (v0.2.0) - Auditable MV3 Service Worker.
 *
 * Connects to the local pw-chrome Native Messaging host (stdin/stdout pipe, no listening ports)
 * to expose per-profile tab inspection/control, Tab Group session sandboxing, session provenance
 * visibility, alarm-backed TTL expiry cleanup, and on-demand single-tab chrome.debugger CDP relay
 * without remote-debugging confirmation dialogs.
 *
 * Internal architecture (single-file MV3 Service Worker):
 *   1. SessionStore      - Single normalized session/tab/group store + per-session mutex + provenance/TTL rules.
 *   2. DebuggerManager   - Single owner of chrome.debugger attach/detach, in-flight coalescing, badges, host notifications.
 *   3. TabCloser         - Unified beforeunload-safe tab removal primitive (CDP auto-accept + bounded force fallback).
 *   4. ExpiryScheduler   - Coalesced chrome.alarms + in-memory timer scheduler with single-flight sweep.
 *   5. WindowFocusGuard  - Bounded per-window MRU focus stack preventing background popups from stealing active tab.
 *   6. HostTransport     - Native Messaging connection FSM, validated Base64/text chunk reassembly, backoff reconnect.
 *   7. PopupHub          - Push port hub for instant popup UI updates without aggressive polling.
 */

const HOST_NAME = "io.mingmxren.pw_chrome";
const STORAGE_KEY_INSTANCE = "pwChromeInstanceId";
const STORAGE_KEY_PROBE = "pwChromeProbe";
const STORAGE_KEY_PAUSED = "pwChromePaused";
const SESSION_KEY_STATE = "pwChromeSessionState";

const ALARM_SWEEP = "pw-chrome-ttl-sweep";
const ALARM_NEXT = "pw-chrome-next-expire";
const DEFAULT_TEMP_TTL_MS = 15 * 60 * 1000;
const DEFAULT_KEEP_TTL_MS = 30 * 60 * 1000;
const EXTEND_STEP_MS = 15 * 60 * 1000;
const MAX_TRANSIENT_RECONNECTS = 6;
const ALARM_COALESCE_WINDOW_MS = 5000;

const RESTRICTED_PROTOCOLS = new Set([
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

// ---------------------------------------------------------------------------
// Pure Helpers
// ---------------------------------------------------------------------------

function isDebuggableUrl(url) {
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

function normalizeMode(raw, fallback = "temp-group") {
  const s = String(raw || "").trim().toLowerCase();
  if (VALID_MODES.has(s)) return s;
  if (s === "bridge-tab") return "existing-tab";
  return fallback;
}

function defaultTtlForMode(mode) {
  return mode === "temp-group" ? DEFAULT_TEMP_TTL_MS : DEFAULT_KEEP_TTL_MS;
}

function parseOptionalFiniteNumber(val) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function isHostMissingError(msg) {
  return /not found|forbidden|not specified/i.test(String(msg || ""));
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

function decodeBase64Utf8(b64) {
  if (typeof atob === "function" && typeof Uint8Array === "function" && typeof TextDecoder === "function") {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  }
  // Minimal fallback for environments without TextDecoder (e.g., restricted VM sandboxes).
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

// ---------------------------------------------------------------------------
// 1. SessionStore (Normalized Session/Tab/Group State & Per-Session Mutex)
// ---------------------------------------------------------------------------

class SessionStore {
  constructor({ onMutated, onScheduleSync }) {
    // sessionName -> SessionRecord (single policy truth: mode derives closeOnDisconnect & closeOnExpire)
    this.sessions = new Map();
    // tabId -> sessionName (ONLY tabs created/owned by pw-chrome sessions; never pre-existing user tabs)
    this.tabToOwnedSession = new Map();
    // groupId -> sessionName (supports multi-window sessions via session.groupIdsByWindow)
    this.groupToSession = new Map();
    // sessionName -> Promise<void> (per-session serializer; never blocks unrelated sessions)
    this._queues = new Map();
    this._persistTimer = null;
    this._onMutated = onMutated;
    this._onScheduleSync = onScheduleSync;
  }

  enqueue(session, fn) {
    const key = String(session || "__default__");
    const prev = this._queues.get(key) || Promise.resolve();
    const next = prev.then(() => fn());
    const settled = next.catch(() => {});
    this._queues.set(key, settled);
    settled.finally(() => {
      if (this._queues.get(key) === settled) this._queues.delete(key);
    });
    return next;
  }

  get(session) {
    return this.sessions.get(session) || null;
  }

  ownerOfTab(tabId) {
    return this.tabToOwnedSession.get(Number(tabId)) || "";
  }

  sessionOfGroup(groupId) {
    if (groupId === undefined || groupId === null || groupId < 0) return "";
    return this.groupToSession.get(groupId) || "";
  }

  findSessionForTab(tabId, attachedSession = "") {
    if (attachedSession) return attachedSession;
    const owned = this.ownerOfTab(tabId);
    if (owned) return owned;
    const id = Number(tabId);
    for (const [name, s] of this.sessions.entries()) {
      if (s.tabIds.has(id)) return name;
    }
    return "";
  }

  recomputeExpiry(s, now = Date.now(), { resetFromNow = false } = {}) {
    if (s.ttlMs <= 0) {
      s.expiresAt = s.userExtendedUntil > now ? s.userExtendedUntil : null;
      return;
    }
    const candidate = now + s.ttlMs;
    const base = resetFromNow ? candidate : Math.max(s.expiresAt || 0, candidate);
    s.expiresAt = s.userExtendedUntil > base ? s.userExtendedUntil : base;
  }

  upsert(params = {}) {
    const session = String(params.session || "").trim();
    if (!session) return null;

    const now = Date.now();
    const prev = this.sessions.get(session) || null;
    const fallbackMode = prev?.mode || (params.closeOnDisconnect === false ? "keep-open" : "temp-group");

    // Existing-tab protection is immutable once established; user-confirmed keep-open is sticky
    // against lower-priority default upserts (only explicit session.setPolicy may flip it back).
    let mode;
    if (prev?.mode === "existing-tab") {
      mode = "existing-tab";
    } else if (prev?.userKept && params.mode !== "keep-open") {
      mode = "keep-open";
    } else {
      const requested = normalizeMode(params.mode, fallbackMode);
      if (requested === "existing-tab") {
        mode = "existing-tab";
      } else if (typeof params.closeOnDisconnect === "boolean") {
        mode = params.closeOnDisconnect ? "temp-group" : "keep-open";
      } else {
        mode = requested;
      }
    }

    const isExisting = mode === "existing-tab";
    const incomingTtl = parseOptionalFiniteNumber(params.ttlMs);
    const ttlMs =
      incomingTtl !== null
        ? Math.max(0, incomingTtl)
        : prev && Number.isFinite(prev.ttlMs)
          ? prev.ttlMs
          : defaultTtlForMode(mode);

    const tabIds = new Set(prev ? prev.tabIds : []);
    const oneTab = parseOptionalFiniteNumber(params.tabId);
    if (oneTab !== null) tabIds.add(oneTab);
    if (Array.isArray(params.tabIds)) {
      for (const raw of params.tabIds) {
        const tid = parseOptionalFiniteNumber(raw);
        if (tid !== null) tabIds.add(tid);
      }
    }

    const colorRaw = String(params.color || prev?.color || (isExisting ? "" : "blue")).toLowerCase();
    const color = isExisting ? "" : GROUP_COLORS.has(colorRaw) ? colorRaw : "blue";

    // Merge provenance cleanly: named agent never gets clobbered by default "cli";
    // empty incoming strings never erase previously recorded metadata.
    const incomingAgent = String(params.agent || "").trim();
    const agent =
      incomingAgent && (incomingAgent !== "cli" || !prev?.agent)
        ? incomingAgent
        : prev?.agent || incomingAgent || "cli";

    const incomingExt = parseOptionalFiniteNumber(params.userExtendedUntil);
    const userExtendedUntil = incomingExt !== null ? incomingExt : prev?.userExtendedUntil || 0;

    const record = {
      session,
      mode,
      color,
      tabGroup: isExisting ? false : params.tabGroup !== undefined ? Boolean(params.tabGroup) : prev ? prev.tabGroup : true,
      background: params.background !== undefined ? Boolean(params.background) : prev ? prev.background : true,
      userKept: prev ? prev.userKept : false,
      agent,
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
      expiresAt: prev?.expiresAt ?? null,
      deferredClose: params.deferredClose !== undefined ? Boolean(params.deferredClose) : false,
      userExtendedUntil,
      tabIds,
      groupIdsByWindow: prev ? prev.groupIdsByWindow : new Map(),
    };
    this.recomputeExpiry(record, now, { resetFromNow: incomingTtl !== null || !prev });
    this.sessions.set(session, record);
    this._onScheduleSync();
    this._onMutated();
    return this.toWireRecord(record);
  }

  setPolicy(session, { closeOnDisconnect, ttlMs, forceClose = false } = {}) {
    const s = this.sessions.get(session);
    if (!s) return null;
    const now = Date.now();
    if (s.mode !== "existing-tab") {
      if (typeof closeOnDisconnect === "boolean") {
        s.mode = closeOnDisconnect ? "temp-group" : "keep-open";
        if (closeOnDisconnect) s.userKept = false;
      }
      if (forceClose) {
        s.userExtendedUntil = 0;
      }
    }
    const parsedTtl = parseOptionalFiniteNumber(ttlMs);
    if (parsedTtl !== null) {
      s.ttlMs = Math.max(0, parsedTtl);
      this.recomputeExpiry(s, now, { resetFromNow: true });
    }
    this._onScheduleSync();
    this._onMutated();
    return this.toWireRecord(s);
  }

  markOwnedTab(tabId, session) {
    const id = Number(tabId);
    if (!Number.isFinite(id) || !session) return;
    this.tabToOwnedSession.set(id, session);
    const s = this.sessions.get(session);
    if (s) {
      s.tabIds.add(id);
      s.lastActivityAt = Date.now();
    }
  }

  registerGroup(session, windowId, groupId, color) {
    let s = this.sessions.get(session);
    if (!s) {
      // Allow grouping even if tabs.create ran just before session.upsert.
      this.upsert({ session, color, tabGroup: true });
      s = this.sessions.get(session);
    }
    if (s) {
      const prevGid = s.groupIdsByWindow.get(windowId);
      if (prevGid !== undefined && prevGid !== groupId) {
        this.groupToSession.delete(prevGid);
      }
      s.groupIdsByWindow.set(windowId, groupId);
      if (GROUP_COLORS.has(color)) s.color = color;
    }
    this.groupToSession.set(groupId, session);
  }

  unregisterGroup(groupId) {
    const session = this.groupToSession.get(groupId);
    if (!session) return false;
    this.groupToSession.delete(groupId);
    const s = this.sessions.get(session);
    if (s) {
      for (const [wid, gid] of [...s.groupIdsByWindow.entries()]) {
        if (gid === groupId) s.groupIdsByWindow.delete(wid);
      }
    }
    return true;
  }

  getGroupForWindow(session, windowId) {
    const s = this.sessions.get(session);
    return s ? s.groupIdsByWindow.get(windowId) : undefined;
  }

  getAllGroupIds(session) {
    const s = this.sessions.get(session);
    return s ? [...s.groupIdsByWindow.values()] : [];
  }

  touchActivity(tabId, methodName = "", attachedSession = "") {
    const name = this.findSessionForTab(tabId, attachedSession);
    if (!name) return;
    const s = this.sessions.get(name);
    if (!s) return;
    const now = Date.now();
    s.lastActivityAt = now;
    if (methodName) s.lastMethod = String(methodName);
    s.deferredClose = false;
    this.recomputeExpiry(s, now);
    this.schedulePersist();
    this._onScheduleSync({ coalesced: true });
  }

  collectOwnedTabs(session) {
    const ids = new Set();
    for (const [tid, owner] of this.tabToOwnedSession.entries()) {
      if (owner === session) ids.add(tid);
    }
    return ids;
  }

  deleteSession(session) {
    const s = this.sessions.get(session);
    if (s) {
      for (const gid of s.groupIdsByWindow.values()) {
        this.groupToSession.delete(gid);
      }
      this.sessions.delete(session);
    }
    for (const [tid, owner] of [...this.tabToOwnedSession.entries()]) {
      if (owner === session) this.tabToOwnedSession.delete(tid);
    }
    this._onScheduleSync();
    this._onMutated();
  }

  removeTab(tabId) {
    const id = Number(tabId);
    const ownedOwner = this.tabToOwnedSession.get(id) || "";
    let dirty = this.tabToOwnedSession.delete(id);
    const emptiedSessions = [];

    for (const [sname, s] of [...this.sessions.entries()]) {
      if (s.tabIds.delete(id)) {
        dirty = true;
      }
      if (sname === ownedOwner || dirty) {
        const stillOwned = this.collectOwnedTabs(sname).size > 0;
        if (s.tabIds.size === 0 && !stillOwned) {
          this.deleteSession(sname);
          emptiedSessions.push(sname);
        }
      }
    }
    if (dirty || ownedOwner) {
      this.schedulePersist();
      this._onScheduleSync();
      this._onMutated();
    }
    return emptiedSessions;
  }

  toWireRecord(s) {
    const isTemp = s.mode === "temp-group";
    return {
      session: s.session,
      mode: s.mode,
      color: s.color,
      tabGroup: s.tabGroup,
      background: s.background,
      closeOnExpire: isTemp,
      closeOnDisconnect: isTemp,
      agent: s.agent,
      subagent: s.subagent,
      conversationId: s.conversationId,
      rootConversationId: s.rootConversationId,
      workspace: s.workspace,
      cwd: s.cwd,
      label: s.label,
      ttlMs: s.ttlMs,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      lastMethod: s.lastMethod,
      expiresAt: s.expiresAt,
      deferredClose: s.deferredClose,
      userExtendedUntil: s.userExtendedUntil,
      tabIds: [...s.tabIds],
    };
  }

  async persist() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    try {
      const ownedTabs = [...this.tabToOwnedSession.entries()];
      const sessions = [...this.sessions.values()].map((s) => ({
        ...this.toWireRecord(s),
        userKept: s.userKept,
        groupIdsByWindow: [...s.groupIdsByWindow.entries()],
      }));
      await chrome.storage.session.set({
        [SESSION_KEY_STATE]: { version: 2, ownedTabs, sessions },
      });
    } catch {}
  }

  schedulePersist() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      void this.persist();
    }, 3000);
  }

  async restore(openTabs) {
    const openIds = new Set(openTabs.map((t) => t.id));
    const liveGroupIds = new Set(openTabs.map((t) => t.groupId).filter((g) => g !== undefined && g >= 0));
    try {
      const sessData = await chrome.storage.session.get([SESSION_KEY_STATE]);
      const st = sessData[SESSION_KEY_STATE];
      if (st && typeof st === "object") {
        if (Array.isArray(st.ownedTabs)) {
          for (const [tid, sname] of st.ownedTabs) {
            const id = Number(tid);
            if (Number.isFinite(id) && sname && openIds.has(id)) {
              this.tabToOwnedSession.set(id, String(sname));
            }
          }
        }
        if (Array.isArray(st.sessions)) {
          for (const item of st.sessions) {
            const raw = Array.isArray(item) ? item[1] : item;
            if (!raw || !raw.session) continue;
            // After SW restart debuggers are detached; existing-tab sessions should not linger as zombies.
            if (normalizeMode(raw.mode) === "existing-tab") continue;
            this.upsert(raw);
            const rec = this.sessions.get(raw.session);
            if (!rec) continue;
            if (raw.userKept) rec.userKept = true;
            if (Array.isArray(raw.groupIdsByWindow)) {
              for (const [wid, gid] of raw.groupIdsByWindow) {
                if (liveGroupIds.has(gid)) {
                  rec.groupIdsByWindow.set(Number(wid), Number(gid));
                  this.groupToSession.set(Number(gid), rec.session);
                }
              }
            }
          }
        }
        // Backward compatibility with v1 persisted group tuples.
        if (Array.isArray(st.groups)) {
          for (const [sname, entry] of st.groups) {
            if (sname && entry && liveGroupIds.has(entry.groupId)) {
              const ownerTab = openTabs.find((t) => t.groupId === entry.groupId);
              if (ownerTab) {
                this.registerGroup(String(sname), ownerTab.windowId, entry.groupId, entry.color || "blue");
              }
            }
          }
        }
      }
    } catch {}

    // Prune closed tabs and empty sessions after restore.
    let dirty = false;
    for (const [sname, s] of [...this.sessions.entries()]) {
      for (const tid of [...s.tabIds]) {
        if (!openIds.has(tid)) {
          s.tabIds.delete(tid);
          dirty = true;
        }
      }
      for (const tid of this.collectOwnedTabs(sname)) {
        if (!s.tabIds.has(tid)) {
          s.tabIds.add(tid);
          dirty = true;
        }
      }
      if (s.tabIds.size === 0) {
        this.deleteSession(sname);
        dirty = true;
      }
    }
    if (dirty) await this.persist();
  }

  async buildSnapshot(allTabsInput, attachedMap) {
    const allTabs = allTabsInput || (await chrome.tabs.query({}).catch(() => []));
    const tabById = new Map(allTabs.map((t) => [t.id, t]));
    const result = [];
    const seenSessions = new Set();

    for (const [name, s] of this.sessions.entries()) {
      seenSessions.add(name);
      const idSet = new Set(s.tabIds);
      for (const tid of this.collectOwnedTabs(name)) idSet.add(tid);
      for (const [tid, att] of attachedMap.entries()) {
        if (att.session === name) idSet.add(tid);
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
          attached: attachedMap.has(tid),
        });
      }
      tabs.sort((a, b) => a.windowId - b.windowId || a.windowIndex - b.windowIndex || a.tabId - b.tabId);
      if (tabs.length === 0) continue;

      const attachedCount = tabs.filter((t) => t.attached).length;
      result.push({
        ...this.toWireRecord(s),
        attachedCount,
        tabIds: tabs.map((t) => t.tabId),
        tabs,
      });
    }

    // Fallback grouping for raw cdp.attach tabs that have no explicit sessionMeta.
    const fallbackGroups = new Map();
    for (const [tid, att] of attachedMap.entries()) {
      const sname = att.session || this.ownerOfTab(tid) || `tab-${tid}`;
      if (seenSessions.has(sname)) continue;
      const t = tabById.get(tid);
      if (!t) continue;
      let grp = fallbackGroups.get(sname);
      if (!grp) {
        const isOwned = Boolean(this.ownerOfTab(tid));
        const mode = isOwned ? "temp-group" : "existing-tab";
        grp = {
          session: sname,
          mode,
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
          ttlMs: defaultTtlForMode(mode),
          createdAt: att.attachedAt || Date.now(),
          lastActivityAt: att.attachedAt || Date.now(),
          lastMethod: "",
          expiresAt: null,
          deferredClose: false,
          userExtendedUntil: 0,
          tabs: [],
        };
        fallbackGroups.set(sname, grp);
      }
      grp.tabs.push({
        tabId: tid,
        windowId: Number(t.windowId ?? 0),
        windowIndex: Number(t.index ?? 0),
        title: String(t.title || `Tab ${tid}`),
        url: String(t.url || t.pendingUrl || ""),
        active: Boolean(t.active),
        attached: true,
      });
    }
    for (const grp of fallbackGroups.values()) {
      grp.tabs.sort((a, b) => a.windowId - b.windowId || a.windowIndex - b.windowIndex || a.tabId - b.tabId);
      result.push({
        ...grp,
        attachedCount: grp.tabs.length,
        tabIds: grp.tabs.map((t) => t.tabId),
      });
    }

    // Stable deterministic order: earliest created first.
    result.sort((a, b) => {
      const ca = Number(a.createdAt || 0);
      const cb = Number(b.createdAt || 0);
      if (ca !== cb) return ca - cb;
      return String(a.session || "").localeCompare(String(b.session || ""));
    });
    return result;
  }
}

// ---------------------------------------------------------------------------
// 2. Event-Driven Tab State Waiter (Replaces Busy-Polling Loops in cdp.attach)
// ---------------------------------------------------------------------------

async function waitForTabState(tabId, evaluate, { timeoutMs = 5000, pollMs = 45 } = {}) {
  const id = Number(tabId);
  const deadline = Date.now() + timeoutMs;

  const current = await chrome.tabs.get(id);
  const initialVerdict = evaluate(current, Date.now());
  if (initialVerdict.done) return current;

  const hasEvents = Boolean(chrome.tabs.onUpdated?.addListener);
  const pollIntervalMs = hasEvents ? Math.max(120, pollMs) : pollMs;
  return await new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let idleTimer = null;
    let deadlineTimer = null;

    const cleanup = () => {
      if (pollTimer) clearTimeout(pollTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (hasEvents) chrome.tabs.onUpdated?.removeListener?.(onUpdated);
      chrome.tabs.onRemoved?.removeListener?.(onRemoved);
    };

    const finish = (err, tab) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(tab);
    };

    const schedulePoll = () => {
      if (settled) return;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = setTimeout(() => {
        pollTimer = null;
        void check();
      }, pollIntervalMs);
    };

    const check = async () => {
      if (settled) return;
      let tab;
      try {
        tab = await chrome.tabs.get(id);
      } catch (err) {
        finish(err);
        return;
      }
      const now = Date.now();
      const verdict = evaluate(tab, now);
      if (verdict.done || now >= deadline) {
        finish(null, tab);
        return;
      }
      if (verdict.recheckInMs && verdict.recheckInMs > 0) {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => void check(), verdict.recheckInMs);
      }
      schedulePoll();
    };

    const onUpdated = (updatedId) => {
      if (updatedId === id) void check();
    };
    const onRemoved = (removedId) => {
      if (removedId === id) finish(new Error(`tab ${id} closed while waiting`));
    };

    if (hasEvents) chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved?.addListener?.(onRemoved);

    schedulePoll();
    deadlineTimer = setTimeout(() => {
      chrome.tabs
        .get(id)
        .then((t) => finish(null, t))
        .catch((err) => finish(err));
    }, Math.max(50, deadline - Date.now()));

    if (initialVerdict.recheckInMs) {
      idleTimer = setTimeout(() => void check(), initialVerdict.recheckInMs);
    }
  });
}

// ---------------------------------------------------------------------------
// 3. DebuggerManager (Single Owner of chrome.debugger Lifecycle)
// ---------------------------------------------------------------------------

class DebuggerManager {
  constructor({ store, sendToHost, onMutated, onTabDetachedSessionSync }) {
    this.store = store;
    this.sendToHost = sendToHost;
    this.onMutated = onMutated;
    this.onTabDetachedSessionSync = onTabDetachedSessionSync;
    // tabId -> { targetInfo, attachedAt, session }
    this.attached = new Map();
    // tabId -> Promise<{ tabId, targetInfo }> (coalesces concurrent cdp.attach calls)
    this._inflight = new Map();
  }

  has(tabId) {
    return this.attached.has(Number(tabId));
  }

  get(tabId) {
    return this.attached.get(Number(tabId)) || null;
  }

  get size() {
    return this.attached.size;
  }

  async attach(tabId, { session = "", waitForCommit = false } = {}) {
    const id = Number(tabId);
    const inflight = this._inflight.get(id);
    if (inflight) return inflight;

    const job = this._doAttach(id, { session, waitForCommit }).finally(() => {
      this._inflight.delete(id);
    });
    this._inflight.set(id, job);
    return job;
  }

  async _doAttach(tabId, { session, waitForCommit }) {
    let tab = await chrome.tabs.get(tabId);

    // For newly popped-up child tabs, wait for initial cross-origin navigation to commit
    // before attaching chrome.debugger so we don't miss Page.frameNavigated across RFH swap.
    const needsCommit = (t) => !t.url || (t.url === "about:blank" && Boolean(t.pendingUrl));
    if (waitForCommit && needsCommit(tab)) {
      let idleSince = 0;
      tab = await waitForTabState(
        tabId,
        (t, now) => {
          if (!needsCommit(t)) return { done: true };
          if (!t.pendingUrl && t.status === "complete") {
            if (!idleSince) idleSince = now;
            const rem = 600 - (now - idleSince);
            return rem <= 0 ? { done: true } : { done: false, recheckInMs: rem };
          }
          idleSince = 0;
          return { done: false };
        },
        { timeoutMs: 5000, pollMs: 40 }
      );
    }

    const preUrl = tab.url || tab.pendingUrl || "";
    if (!isDebuggableUrl(preUrl)) {
      throw new Error(`cannot attach debugger to restricted browser page: ${preUrl}`);
    }

    // Wake ONLY this explicitly targeted discarded/sleeping tab before attaching debugger.
    if (tab.discarded && typeof chrome.tabs.reload === "function") {
      await chrome.tabs.reload(tabId);
      let sawUndiscardedAt = 0;
      tab = await waitForTabState(
        tabId,
        (t, now) => {
          if (!t.discarded) {
            if (!sawUndiscardedAt) sawUndiscardedAt = now;
            if (t.status === "complete" || now - sawUndiscardedAt >= 1200) return { done: true };
            return { done: false, recheckInMs: 1200 - (now - sawUndiscardedAt) };
          }
          return { done: false };
        },
        { timeoutMs: 5000, pollMs: 100 }
      );
      const postUrl = tab.url || tab.pendingUrl || "";
      if (!isDebuggableUrl(postUrl)) {
        throw new Error(`cannot attach debugger to restricted browser page: ${postUrl}`);
      }
    }

    const newlyAttached = !this.attached.has(tabId);
    if (newlyAttached) {
      await chrome.debugger.attach({ tabId }, "1.3");
    }

    let targetInfo;
    try {
      const res = await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo", {});
      targetInfo = res?.targetInfo;
    } catch (err) {
      // Roll back debugger attachment so Chrome does not keep a dangling yellow infobar.
      if (newlyAttached) {
        await chrome.debugger.detach({ tabId }).catch(() => {});
      }
      throw err;
    }

    const effectiveSession = String(session || this.store.ownerOfTab(tabId) || "");
    this.attached.set(tabId, { targetInfo, attachedAt: Date.now(), session: effectiveSession });
    if (effectiveSession) {
      const s = this.store.get(effectiveSession);
      if (s) {
        s.tabIds.add(tabId);
        s.deferredClose = false;
        s.lastActivityAt = Date.now();
        this.store.recomputeExpiry(s);
        await this.store.persist();
      }
    }
    setTabBadge(tabId, true);
    this.onMutated();
    return { tabId, targetInfo };
  }

  async detach(tabId, reason = "detached", { notifyHost = false, syncSession = false } = {}) {
    const id = Number(tabId);
    const prev = this.attached.get(id);
    if (!prev) return false;
    this.attached.delete(id);
    await chrome.debugger.detach({ tabId: id }).catch(() => {});
    setTabBadge(id, false);
    if (notifyHost) {
      this.sendToHost({ type: "cdp.detached", tabId: id, reason });
    }
    if (syncSession && prev.session) {
      await this.onTabDetachedSessionSync(prev.session, reason);
    }
    this.onMutated();
    return true;
  }

  handleExternalDetach(tabId, reason) {
    const id = Number(tabId);
    const prev = this.attached.get(id);
    this.attached.delete(id);
    setTabBadge(id, false);
    this.sendToHost({ type: "cdp.detached", tabId: id, reason });
    if (prev?.session) {
      void this.onTabDetachedSessionSync(prev.session, reason);
    }
    this.onMutated();
  }

  clearTabSilently(tabId) {
    const id = Number(tabId);
    if (this.attached.delete(id)) {
      setTabBadge(id, false);
      this.onMutated();
    }
  }

  hasAnyAttached(tabIds) {
    for (const tid of tabIds) {
      if (this.attached.has(tid)) return true;
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// 4. TabCloser (Unified beforeunload-Safe Tab Closure Primitive)
// ---------------------------------------------------------------------------

class TabCloser {
  constructor({ debuggerMgr, store }) {
    this.debuggerMgr = debuggerMgr;
    this.store = store;
    this.closingTabs = new Set();
    // tabId -> Set<() => void> (notified immediately when chrome.tabs.onRemoved fires)
    this._removedWaiters = new Map();
  }

  notifyTabRemoved(tabId) {
    const id = Number(tabId);
    const set = this._removedWaiters.get(id);
    if (!set) return;
    this._removedWaiters.delete(id);
    for (const fn of set) fn();
  }

  handleDebuggerEvent(source, method, params) {
    if (
      source?.tabId !== undefined &&
      this.closingTabs.has(source.tabId) &&
      method === "Page.javascriptDialogOpening" &&
      params?.type === "beforeunload"
    ) {
      const target = source.sessionId
        ? { tabId: source.tabId, sessionId: source.sessionId }
        : { tabId: source.tabId };
      void chrome.debugger
        .sendCommand(target, "Page.handleJavaScriptDialog", { accept: true })
        .catch(() => {});
      return true;
    }
    return false;
  }

  _waitUntilRemoved(tabId, maxMs) {
    const id = Number(tabId);
    return new Promise((resolve) => {
      let timer = null;
      const done = (removed) => {
        if (timer) clearTimeout(timer);
        const set = this._removedWaiters.get(id);
        if (set) {
          set.delete(onRemoved);
          if (set.size === 0) this._removedWaiters.delete(id);
        }
        resolve(removed);
      };
      const onRemoved = () => done(true);
      let set = this._removedWaiters.get(id);
      if (!set) {
        set = new Set();
        this._removedWaiters.set(id, set);
      }
      set.add(onRemoved);
      timer = setTimeout(() => done(false), maxMs);
    });
  }

  async _tabExists(tabId) {
    return await chrome.tabs
      .get(tabId)
      .then(() => true)
      .catch(() => false);
  }

  async close(tabId, { forceBeforeUnloadMs = 450, timeoutMs = 2500 } = {}) {
    const id = Number(tabId);
    if (!Number.isFinite(id)) return false;
    this.closingTabs.add(id);
    const wasAttached = this.debuggerMgr.has(id);
    let tempAttached = false;
    let closed = false;

    try {
      let tab = null;
      try {
        tab = await chrome.tabs.get(id);
      } catch {
        closed = true;
        return true;
      }

      // Attach chrome.debugger BEFORE chrome.tabs.remove() on active debuggable tabs so any armed
      // beforeunload handler emits Page.javascriptDialogOpening (intercepted cleanly with 0 native OS modal,
      // which on Linux Chrome otherwise blocks chrome.tabs.remove indefinitely). Skip discarded & restricted tabs.
      const tabUrl = tab?.url || tab?.pendingUrl || "";
      if (!wasAttached && tab && !tab.discarded && isDebuggableUrl(tabUrl)) {
        try {
          await chrome.debugger.attach({ tabId: id }, "1.3");
          tempAttached = true;
        } catch {}
      }

      if (wasAttached || tempAttached) {
        // Bounded Page.enable ensures beforeunload fires Page.javascriptDialogOpening without ever stalling
        // for 30s if the renderer is already unresponsive.
        let pageEnableTimer = null;
        await Promise.race([
          chrome.debugger.sendCommand({ tabId: id }, "Page.enable", {}).catch(() => {}),
          new Promise((r) => {
            pageEnableTimer = setTimeout(r, 500);
          }),
        ]);
        if (pageEnableTimer) clearTimeout(pageEnableTimer);

        // Prefer CDP Page.close() over chrome.tabs.remove() on attached debuggable tabs:
        // Chromium's PageHandler::Close() ALWAYS routes beforeunload through Page.javascriptDialogOpening
        // (auto-accepted by handleDebuggerEvent with 0 native OS modal on Linux, macOS, and Windows),
        // whereas chrome.tabs.remove() can trigger a blocking native OS modal on Linux Chrome.
        const pageCloseWait = this._waitUntilRemoved(id, forceBeforeUnloadMs);
        let pageCloseTimer = null;
        let pageCloseOk = false;
        try {
          const res = await Promise.race([
            chrome.debugger
              .sendCommand({ tabId: id }, "Page.close", {})
              .then(() => "ok")
              .catch(() => "err"),
            new Promise((r) => {
              pageCloseTimer = setTimeout(() => r("timeout"), 500);
            }),
          ]);
          pageCloseOk = res === "ok";
        } finally {
          if (pageCloseTimer) clearTimeout(pageCloseTimer);
        }

        if (pageCloseOk) {
          if (await pageCloseWait) {
            closed = true;
          } else {
            closed = !(await this._tabExists(id));
          }
        }
      }

      if (!closed) {
        // Fallback for non-debuggable/discarded tabs, failed debugger attach, or crashed renderers:
        // remove tab via chrome.tabs.remove (retrying transient tab-drag errors).
        let firstTimer = null;
        const firstRemove = retryOnTabDrag(() => chrome.tabs.remove(id));
        firstRemove.catch(() => {});

        const firstOutcome = await Promise.race([
          firstRemove.then(() => "resolved").catch((err) => ({ err })),
          this._waitUntilRemoved(id, forceBeforeUnloadMs).then((removed) => (removed ? "removed" : "pending")),
          new Promise((r) => {
            firstTimer = setTimeout(() => r("pending"), forceBeforeUnloadMs);
          }),
        ]);
        if (firstTimer) clearTimeout(firstTimer);

        if (firstOutcome === "removed") {
          closed = true;
        } else if (firstOutcome === "resolved") {
          // Confirm removal (in Chromium chrome.tabs.remove can resolve while beforeunload is still open).
          closed = !(await this._tabExists(id));
        } else if (typeof firstOutcome === "object" && firstOutcome.err) {
          if (/no tab with id/i.test(String(firstOutcome.err?.message || ""))) {
            closed = true;
          } else {
            throw firstOutcome.err;
          }
        }
      }

      if (!closed) {
        // Still open after forceBeforeUnloadMs: issue a second chrome.tabs.remove(), which Chromium's
        // UnloadController treats as a forced close cancelling any pending beforeunload dialog.
        const remainingMs = Math.max(250, timeoutMs - forceBeforeUnloadMs);
        let forceTimer = null;
        const forceRemove = retryOnTabDrag(() => chrome.tabs.remove(id));
        forceRemove.catch(() => {});

        const forceOutcome = await Promise.race([
          forceRemove.then(() => "resolved").catch((err) => ({ err })),
          this._waitUntilRemoved(id, remainingMs).then((removed) => (removed ? "removed" : "timeout")),
          new Promise((r) => {
            forceTimer = setTimeout(() => r("timeout"), remainingMs);
          }),
        ]);
        if (forceTimer) clearTimeout(forceTimer);

        if (forceOutcome === "removed") {
          closed = true;
        } else if (forceOutcome === "resolved") {
          closed = !(await this._tabExists(id));
        } else if (typeof forceOutcome === "object" && forceOutcome.err) {
          closed = /no tab with id/i.test(String(forceOutcome.err?.message || ""));
        } else {
          closed = !(await this._tabExists(id));
        }
      }

      return closed;
    } finally {
      this.closingTabs.delete(id);
      if (closed) {
        if (wasAttached || this.debuggerMgr.has(id)) {
          await this.debuggerMgr.detach(id, "target_closed", { notifyHost: false, syncSession: false });
        } else if (tempAttached) {
          await chrome.debugger.detach({ tabId: id }).catch(() => {});
        }
        this.store.tabToOwnedSession.delete(id);
      } else if (tempAttached) {
        await chrome.debugger.detach({ tabId: id }).catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 5. ExpiryScheduler (Coalesced Alarms + Single-Flight Sweep)
// ---------------------------------------------------------------------------

class ExpiryScheduler {
  constructor({ store, onSweepSession }) {
    this.store = store;
    this.onSweepSession = onSweepSession;
    this._timer = null;
    this._scheduledAlarmWhen = 0;
    this._sweepActive = false;
    this._sweepPromise = null;
    this._sweepAgain = false;
  }

  sync({ coalesced = false } = {}) {
    let earliest = Infinity;
    for (const s of this.store.sessions.values()) {
      if (Number.isFinite(s.expiresAt) && s.expiresAt > 0 && s.expiresAt < earliest) {
        earliest = s.expiresAt;
      }
    }

    if (!Number.isFinite(earliest)) {
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
      if (this._scheduledAlarmWhen !== 0 || this._sweepActive) {
        this._scheduledAlarmWhen = 0;
        this._sweepActive = false;
        chrome.alarms?.clear(ALARM_SWEEP).catch?.(() => {});
        chrome.alarms?.clear(ALARM_NEXT).catch?.(() => {});
      }
      return;
    }

    const now = Date.now();
    const targetWhen = Math.max(now + 1000, earliest);

    // Avoid chrome.alarms IPC storm on every cdp.send: only re-program when unset, moved earlier,
    // or drifted beyond ALARM_COALESCE_WINDOW_MS.
    const shouldUpdateAlarm =
      !this._sweepActive ||
      this._scheduledAlarmWhen === 0 ||
      targetWhen < this._scheduledAlarmWhen ||
      !coalesced ||
      Math.abs(targetWhen - this._scheduledAlarmWhen) >= ALARM_COALESCE_WINDOW_MS;

    if (shouldUpdateAlarm) {
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
      // Cascade in 30m chunks so sessions extended beyond 1h still fire accurately if SW stays awake.
      const delayMs = Math.min(Math.max(250, earliest - now), 30 * 60 * 1000);
      this._timer = setTimeout(() => {
        this._timer = null;
        void this.sweep();
      }, delayMs);

      try {
        chrome.alarms?.create(ALARM_NEXT, { when: targetWhen });
        if (!this._sweepActive) {
          chrome.alarms?.create(ALARM_SWEEP, { periodInMinutes: 1 });
          this._sweepActive = true;
        }
        this._scheduledAlarmWhen = targetWhen;
      } catch {}
    }
  }

  async sweep() {
    if (this._sweepPromise) {
      this._sweepAgain = true;
      return this._sweepPromise;
    }
    this._sweepPromise = (async () => {
      do {
        this._sweepAgain = false;
        const now = Date.now();
        const expired = [];
        for (const [name, s] of this.store.sessions.entries()) {
          if (Number.isFinite(s.expiresAt) && s.expiresAt > 0 && now >= s.expiresAt) {
            expired.push({ name, mode: s.mode });
          }
        }
        for (const item of expired) {
          await this.onSweepSession(item.name, item.mode).catch(() => {});
        }
      } while (this._sweepAgain);
    })().finally(() => {
      this._sweepPromise = null;
      this.sync();
    });
    return this._sweepPromise;
  }
}

// ---------------------------------------------------------------------------
// 6. WindowFocusGuard (Bounded Per-Window Focus MRU Stack)
// ---------------------------------------------------------------------------

class WindowFocusGuard {
  constructor({ store }) {
    this.store = store;
    // windowId -> number[] (MRU stack of user-facing active tabs, most recent last, max 8)
    this._mruByWindow = new Map();
    // popupTabId -> { restoreTabId, windowId, owner, expiresAt, restored, fallbackTimer }
    this._pending = new Map();
    // windowId -> { tabId, expiresAt } (recognizes our own synthetic tabs.update restores)
    this._expectedRestore = new Map();
  }

  seedFromTabs(openTabs) {
    for (const t of openTabs) {
      if (t.active && t.windowId !== undefined && t.id !== undefined) {
        this._pushMru(t.windowId, t.id);
      }
    }
  }

  _pushMru(windowId, tabId) {
    let stack = this._mruByWindow.get(windowId);
    if (!stack) {
      stack = [];
      this._mruByWindow.set(windowId, stack);
    }
    const idx = stack.indexOf(tabId);
    if (idx >= 0) stack.splice(idx, 1);
    stack.push(tabId);
    if (stack.length > 8) stack.shift();
  }

  _pruneExpired(now = Date.now()) {
    for (const [pid, g] of [...this._pending.entries()]) {
      if (now > g.expiresAt) {
        if (g.fallbackTimer) clearTimeout(g.fallbackTimer);
        this._pending.delete(pid);
      }
    }
    for (const [wid, exp] of [...this._expectedRestore.entries()]) {
      if (now > exp.expiresAt) this._expectedRestore.delete(wid);
    }
  }

  _restoreFocusOnce(windowId, restoreTabId) {
    this._expectedRestore.set(windowId, { tabId: restoreTabId, expiresAt: Date.now() + 500 });
    void chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
  }

  onTabActivated(windowId, tabId) {
    const now = Date.now();
    this._pruneExpired(now);

    const expected = this._expectedRestore.get(windowId);
    if (expected && expected.tabId === tabId && now <= expected.expiresAt) {
      this._expectedRestore.delete(windowId);
      this._pushMru(windowId, tabId);
      return;
    }

    const guard = this._pending.get(tabId);
    if (guard) {
      if (guard.fallbackTimer) clearTimeout(guard.fallbackTimer);
      this._pending.delete(tabId);
      if (
        !guard.restored &&
        guard.windowId === windowId &&
        now <= guard.expiresAt &&
        guard.restoreTabId !== tabId
      ) {
        guard.restored = true;
        this._restoreFocusOnce(windowId, guard.restoreTabId);
        return;
      }
    }

    // Track manual user tab switches while a popup guard is pending (never revert a manual click).
    const tabOwner = this.store.ownerOfTab(tabId);
    for (const [popupId, g] of [...this._pending.entries()]) {
      if (g.windowId !== windowId) continue;
      if (g.owner && tabOwner === g.owner) {
        if (g.fallbackTimer) clearTimeout(g.fallbackTimer);
        this._pending.delete(popupId);
      } else if (!tabOwner && g.restoreTabId !== tabId) {
        g.restoreTabId = tabId;
      }
    }

    this._pushMru(windowId, tabId);
  }

  onBackgroundPopupCreated(tab, owner) {
    if (tab.windowId === undefined) return;
    const now = Date.now();
    this._pruneExpired(now);

    const stack = this._mruByWindow.get(tab.windowId) || [];
    const topTabId = stack.length > 0 ? stack[stack.length - 1] : null;
    const alreadyActivatedPopup = topTabId === tab.id;

    // If the user was actively viewing a tab owned by this session, never snap them away from its popup.
    if (!alreadyActivatedPopup && topTabId !== null && this.store.ownerOfTab(topTabId) === owner) {
      return;
    }

    // Find topmost tab in MRU stack that is not this popup, not pending, and not owned by this session.
    let restoreTabId = null;
    for (let i = stack.length - 1; i >= 0; i--) {
      const candidate = stack[i];
      if (candidate === tab.id) continue;
      if (this._pending.has(candidate)) continue;
      if (this.store.ownerOfTab(candidate) === owner) {
        // User's immediate previous tab before the popup activated was the opener itself -> do not steal back.
        if (alreadyActivatedPopup && i === stack.length - 2) return;
        continue;
      }
      restoreTabId = candidate;
      break;
    }

    if (!Number.isFinite(restoreTabId) || restoreTabId === tab.id) return;

    if (alreadyActivatedPopup) {
      this._restoreFocusOnce(tab.windowId, restoreTabId);
      return;
    }

    const guard = {
      restoreTabId,
      windowId: tab.windowId,
      owner,
      expiresAt: now + 500,
      restored: false,
      fallbackTimer: null,
    };
    if (tab.active) {
      // Fallback if Chrome already marked tab.active without emitting a subsequent onActivated.
      guard.fallbackTimer = setTimeout(() => {
        const cur = this._pending.get(tab.id);
        if (!cur || cur.restored) return;
        cur.restored = true;
        this._pending.delete(tab.id);
        if (Date.now() <= cur.expiresAt) {
          this._restoreFocusOnce(cur.windowId, cur.restoreTabId);
        }
      }, 40);
    }
    this._pending.set(tab.id, guard);
  }

  onTabRemoved(tabId) {
    const g = this._pending.get(tabId);
    if (g) {
      if (g.fallbackTimer) clearTimeout(g.fallbackTimer);
      this._pending.delete(tabId);
    }
    for (const stack of this._mruByWindow.values()) {
      const idx = stack.indexOf(tabId);
      if (idx >= 0) stack.splice(idx, 1);
    }
  }

  onWindowRemoved(windowId) {
    this._mruByWindow.delete(windowId);
    this._expectedRestore.delete(windowId);
    for (const [pid, g] of [...this._pending.entries()]) {
      if (g.windowId === windowId) {
        if (g.fallbackTimer) clearTimeout(g.fallbackTimer);
        this._pending.delete(pid);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 7. Global Runtime Wiring, HostTransport & PopupHub
// ---------------------------------------------------------------------------

let port = null;
let connectionState = "disconnected"; // "paused" | "disconnected" | "connecting" | "connected" | "host_missing"
let lastError = "";
let reconnectDelayMs = 1000;
let reconnectAttempts = 0;
let reconnectTimer = null;

let instanceId = "";
let probeNonce = "";
let binding = null;
let paused = false;
let booted = false;
let bootPromise = null;

// chunkId -> { total, received, parts, encoding }
const incomingChunks = new Map();
const popupPorts = new Set();
let popupPushTimer = null;

function isConnected() {
  return connectionState === "connected" || connectionState === "connecting";
}

function isHostMissing() {
  return connectionState === "host_missing";
}

function setGlobalBadge() {
  if (paused || connectionState === "paused") {
    chrome.action.setBadgeText({ text: "OFF" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#64748B" }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ color: "#FFFFFF" }).catch(() => {});
  } else if (isConnected() || isHostMissing()) {
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ text: "!" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#DC2626" }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ color: "#FFFFFF" }).catch(() => {});
  }
}

function sendToHost(msg) {
  if (!port) return false;
  try {
    port.postMessage(msg);
    return true;
  } catch (err) {
    lastError = err?.message || String(err);
    return false;
  }
}

function schedulePopupPush() {
  if (popupPorts.size === 0 || popupPushTimer) return;
  popupPushTimer = setTimeout(() => {
    popupPushTimer = null;
    void pushPopupState();
  }, 80);
}

const store = new SessionStore({
  onMutated: () => schedulePopupPush(),
  onScheduleSync: (opts) => scheduler.sync(opts),
});

const debuggerMgr = new DebuggerManager({
  store,
  sendToHost,
  onMutated: () => schedulePopupPush(),
  onTabDetachedSessionSync: (session, reason) => onSessionTabDetached(session, reason),
});

const tabCloser = new TabCloser({ debuggerMgr, store });
const focusGuard = new WindowFocusGuard({ store });

const scheduler = new ExpiryScheduler({
  store,
  onSweepSession: async (name, mode) => {
    if (mode === "temp-group") {
      await closeSessionTabs(name, "expired");
    } else if (mode === "keep-open") {
      await orphanSessionGroup(name, "expired");
    } else {
      await detachSessionOnly(name, "expired");
    }
  },
});

function sendSessionUpdated(wire) {
  if (!wire) return;
  sendToHost({
    type: "session.updated",
    session: wire.session,
    mode: wire.mode,
    closeOnDisconnect: wire.closeOnDisconnect,
    closeOnExpire: wire.closeOnExpire,
    expiresAt: wire.expiresAt,
    userExtendedUntil: wire.userExtendedUntil,
  });
}

async function onSessionTabDetached(session, reason) {
  const s = store.get(session);
  if (!s) return;
  if (debuggerMgr.hasAnyAttached(s.tabIds)) return;

  if (s.mode === "existing-tab") {
    store.deleteSession(session);
    await store.persist();
    sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
  } else if (s.mode === "keep-open") {
    await orphanSessionGroup(session, reason).catch(() => {});
  } else if (s.mode === "temp-group") {
    s.deferredClose = true;
    await store.persist();
    scheduler.sync();
    schedulePopupPush();
  }
}

async function moveTabIntoSessionGroup(tabId, sessionName, color) {
  if (!sessionName) return null;
  const s = store.get(sessionName);
  const safeColor = GROUP_COLORS.has(color) ? color : GROUP_COLORS.has(s?.color) ? s.color : "blue";
  return await store.enqueue(sessionName, async () => {
    const tab = await chrome.tabs.get(tabId);
    let groupId = store.getGroupForWindow(sessionName, tab.windowId);

    if (groupId !== undefined) {
      try {
        const g = await chrome.tabGroups.get(groupId);
        if (!g || g.windowId !== tab.windowId) groupId = undefined;
      } catch {
        groupId = undefined;
      }
    }

    if (groupId === undefined) {
      groupId = await retryOnTabDrag(() =>
        chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } })
      );
      await retryOnTabDrag(() => chrome.tabGroups.update(groupId, { title: sessionName, color: safeColor }));
    } else {
      await retryOnTabDrag(() => chrome.tabs.group({ groupId, tabIds: [tabId] }));
      await retryOnTabDrag(() => chrome.tabGroups.update(groupId, { title: sessionName, color: safeColor }));
    }
    store.registerGroup(sessionName, tab.windowId, groupId, safeColor);
    await store.persist();
    return groupId;
  });
}

async function closeSessionTabs(session, reason = "closed") {
  if (!session) return { closed: [] };
  return await store.enqueue(session, async () => {
    const s = store.get(session);
    if (s?.mode === "existing-tab") {
      throw new Error(`refusing to close existing-tab session '${session}'`);
    }

    // Close ONLY tabs owned by this session (never personal user tabs manually dragged into the group).
    const toClose = store.collectOwnedTabs(session);
    const closed = [];
    let allClosed = true;
    for (const tabId of toClose) {
      try {
        if (await tabCloser.close(tabId)) {
          closed.push(tabId);
        } else {
          allClosed = false;
        }
      } catch {
        allClosed = false;
      }
    }

    if (allClosed || store.collectOwnedTabs(session).size === 0) {
      store.deleteSession(session);
    }
    await store.persist();
    sendToHost({ type: "session.closed", session, reason, closedTabs: closed });
    return { closed };
  });
}

async function orphanSessionGroup(session, reason = "orphaned") {
  if (!session) return { ok: true };
  return await store.enqueue(session, async () => {
    const s = store.get(session);
    for (const gid of store.getAllGroupIds(session)) {
      await retryOnTabDrag(() => chrome.tabGroups.update(gid, { color: "grey" })).catch(() => {});
    }
    const tabIds = new Set([...store.collectOwnedTabs(session), ...(s ? s.tabIds : [])]);
    for (const tid of tabIds) {
      if (debuggerMgr.has(tid)) {
        await debuggerMgr.detach(tid, reason, { notifyHost: true, syncSession: false });
      }
    }
    store.deleteSession(session);
    await store.persist();
    sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
    return { ok: true };
  });
}

async function detachSessionOnly(session, reason = "detached") {
  if (!session) return { ok: true };
  return await store.enqueue(session, async () => {
    const s = store.get(session);
    const tabIds = new Set(s ? s.tabIds : []);
    for (const [tid, att] of debuggerMgr.attached.entries()) {
      if (att.session === session || `tab-${tid}` === session) tabIds.add(tid);
    }
    for (const tid of tabIds) {
      if (debuggerMgr.has(tid)) {
        await debuggerMgr.detach(tid, reason, { notifyHost: true, syncSession: false });
      }
    }
    if (s?.mode === "keep-open") {
      // Turn group grey and drop ownership without re-entering session queue.
      for (const gid of store.getAllGroupIds(session)) {
        await retryOnTabDrag(() => chrome.tabGroups.update(gid, { color: "grey" })).catch(() => {});
      }
      store.deleteSession(session);
      await store.persist();
      sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
    } else if (s?.mode === "temp-group") {
      s.deferredClose = true;
      await store.persist();
      scheduler.sync();
      schedulePopupPush();
    } else {
      store.deleteSession(session);
      await store.persist();
      sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
    }
    return { ok: true };
  });
}

async function handleClientDisconnected(session, { forceClose = false } = {}) {
  if (!session) return { action: "none", closed: [] };
  const s = store.get(session);
  if (!s) return { action: "none", closed: [] };

  if (s.mode === "existing-tab") {
    await detachSessionOnly(session, "client_disconnected");
    return { action: "cleared", closed: [] };
  }
  if (s.mode === "keep-open") {
    await orphanSessionGroup(session, "client_disconnected");
    return { action: "orphaned", closed: [] };
  }
  if (!forceClose && s.userExtendedUntil > Date.now()) {
    await detachSessionOnly(session, "deferred_ttl");
    return { action: "deferred", closed: [] };
  }
  const res = await closeSessionTabs(session, "client_disconnected");
  return { action: "closed", closed: res.closed || [] };
}

async function detachAllDebuggers(reason = "detached_all", { preserveKeepOpen = false } = {}) {
  const tabIds = [...debuggerMgr.attached.keys()];
  await Promise.all(
    tabIds.map((tid) => debuggerMgr.detach(tid, reason, { notifyHost: true, syncSession: false }))
  );

  let changed = false;
  const keepOpenToOrphan = [];
  for (const [name, s] of [...store.sessions.entries()]) {
    if (s.mode === "existing-tab") {
      store.deleteSession(name);
      sendToHost({ type: "session.closed", session: name, reason, closedTabs: [] });
      changed = true;
    } else if (s.mode === "keep-open") {
      if (preserveKeepOpen) {
        s.deferredClose = true;
        changed = true;
      } else {
        keepOpenToOrphan.push(name);
      }
    } else if (s.mode === "temp-group") {
      s.deferredClose = true;
      changed = true;
    }
  }
  for (const name of keepOpenToOrphan) {
    await orphanSessionGroup(name, reason).catch(() => {});
  }
  if (changed) {
    await store.persist();
    scheduler.sync();
  }
  schedulePopupPush();
}

async function focusTabAndWindow(tabId) {
  const id = Number(tabId);
  if (!Number.isFinite(id)) throw new Error("invalid tabId");
  const tab = await chrome.tabs.update(id, { active: true });
  if (tab?.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
  return { tabId: id, windowId: tab?.windowId };
}

// ---------------------------------------------------------------------------
// Native Messaging Transport
// ---------------------------------------------------------------------------

function scheduleReconnect() {
  if (paused || isHostMissing() || reconnectTimer) return;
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
  incomingChunks.clear();
  if (port) {
    const p = port;
    port = null;
    try {
      p.disconnect();
    } catch {}
  }
  connectionState = paused ? "paused" : "disconnected";
  setGlobalBadge();
  schedulePopupPush();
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
    connectionState = "connecting";
    lastError = "";
    setGlobalBadge();

    p.onMessage.addListener((msg) => {
      reconnectDelayMs = 1000;
      reconnectAttempts = 0;
      if (connectionState !== "connected") {
        connectionState = "connected";
        setGlobalBadge();
        schedulePopupPush();
      }
      void handleHostMessage(msg);
    });

    p.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message || "";
      if (port === p) {
        port = null;
        incomingChunks.clear();
        if (errMsg) lastError = errMsg;
        const missing = isHostMissingError(errMsg);
        connectionState = paused ? "paused" : missing ? "host_missing" : "disconnected";
        setGlobalBadge();
        schedulePopupPush();
        // Transient host disconnect preserves keep-open tab groups so reconnect doesn't destroy them.
        void detachAllDebuggers("host_disconnected", { preserveKeepOpen: !missing && !paused });
        if (!missing && !paused) scheduleReconnect();
      }
    });

    const sessions = await store.buildSnapshot(null, debuggerMgr.attached);
    sendToHost({
      type: "hello",
      extVersion: chrome.runtime.getManifest().version,
      instanceId,
      probeNonce,
      binding,
      paused,
      sessions,
      userAgent: navigator.userAgent,
    });
  } catch (err) {
    port = null;
    incomingChunks.clear();
    lastError = err?.message || String(err);
    connectionState = isHostMissingError(lastError) ? "host_missing" : "disconnected";
    setGlobalBadge();
    schedulePopupPush();
    if (!isHostMissing()) scheduleReconnect();
  }
}

async function handleHostMessage(rawMsg) {
  if (!rawMsg || typeof rawMsg !== "object") return;
  if (!booted) await ensureBooted();

  let msg = rawMsg;
  if (msg.type === "chunk") {
    const { chunkId, index, total, data, encoding } = msg;
    if (
      !chunkId ||
      !Number.isInteger(total) ||
      total <= 0 ||
      total > 4096 ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= total ||
      typeof data !== "string"
    ) {
      return;
    }
    let entry = incomingChunks.get(chunkId);
    if (!entry) {
      entry = { total, received: 0, parts: new Array(total), encoding: encoding || "utf16" };
      incomingChunks.set(chunkId, entry);
    }
    if (entry.parts[index] === undefined) {
      entry.parts[index] = data;
      entry.received += 1;
    }
    if (entry.received < entry.total) return;
    incomingChunks.delete(chunkId);
    try {
      const text =
        entry.encoding === "base64"
          ? decodeBase64Utf8(entry.parts.join(""))
          : entry.parts.join("");
      msg = JSON.parse(text);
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
      schedulePopupPush();
    }
    return;
  }

  if (msg.type !== "req") return;
  const { id, method, params } = msg;
  try {
    const result = await dispatchRequest(method, params || {});
    sendToHost({ type: "res", id, ok: true, result: result ?? {} });
  } catch (err) {
    sendToHost({ type: "res", id, ok: false, error: parseCdpError(err) });
  }
}

// ---------------------------------------------------------------------------
// Host RPC Dispatcher
// ---------------------------------------------------------------------------

async function dispatchRequest(method, params) {
  switch (method) {
    case "ping":
      return { ok: true, instanceId, binding, paused };

    case "binding.set": {
      binding = {
        profileDir: String(params.profileDir || ""),
        profileName: String(params.profileName || params.profileDir || ""),
      };
      schedulePopupPush();
      return { binding };
    }

    case "session.upsert": {
      const record = store.upsert(params);
      await store.persist();
      return { ok: true, session: record };
    }

    case "session.setPolicy": {
      const session = String(params.session || "").trim();
      if (!session) throw new Error("session required");
      const existing = store.get(session);
      if (!existing) return { ok: true, updated: false };
      if (existing.mode === "existing-tab" && params.closeOnDisconnect === true) {
        throw new Error(`refusing closeOnDisconnect=true on existing-tab session '${session}'`);
      }
      const updated = store.setPolicy(session, {
        closeOnDisconnect: params.closeOnDisconnect,
        ttlMs: params.ttlMs,
        forceClose: Boolean(params.forceClose),
      });
      await store.persist();
      return { ok: true, updated: true, session: updated };
    }

    case "session.markDetached": {
      const session = String(params.session || "").trim();
      const s = store.get(session);
      if (s) {
        s.deferredClose = true;
        await store.persist();
        scheduler.sync();
        schedulePopupPush();
      }
      return { ok: true };
    }

    case "session.clearMeta": {
      const session = String(params.session || "").trim();
      if (session) await detachSessionOnly(session, "cleared");
      return { ok: true };
    }

    case "session.onClientDisconnected": {
      const session = String(params.session || "").trim();
      return await handleClientDisconnected(session, { forceClose: Boolean(params.forceClose) });
    }

    case "session.list": {
      const sessions = await store.buildSnapshot(null, debuggerMgr.attached);
      return { sessions };
    }

    case "session.closeTabs":
      return await closeSessionTabs(String(params.session || ""), "cli_close");

    case "session.orphanGroup":
      return await orphanSessionGroup(String(params.session || ""), "cli_orphan");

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
            attached: debuggerMgr.has(t.id),
            ownedBySession: store.ownerOfTab(t.id),
          };
        }),
      };
    }

    case "tabs.focus":
      return await focusTabAndWindow(params.tabId);

    case "tabs.close": {
      const ids = (Array.isArray(params.tabIds) ? params.tabIds : [params.tabId])
        .map(Number)
        .filter(Number.isFinite);
      const closed = [];
      for (const tabId of ids) {
        try {
          const ok = await tabCloser.close(tabId);
          closed.push({ tabId, success: ok });
        } catch (err) {
          closed.push({ tabId, success: false, error: err?.message || String(err) });
        }
      }
      await store.persist();
      schedulePopupPush();
      return { closed };
    }

    case "tabs.create": {
      const createOpts = {
        url: params.url || "about:blank",
        active: Boolean(params.active),
      };
      const session = params.session ? String(params.session) : "";
      const createAndGroup = async () => {
        let tab;
        try {
          tab = await chrome.tabs.create(createOpts);
        } catch (err) {
          if (!/no current window/i.test(String(err?.message || ""))) throw err;
          const win = await chrome.windows.create({ url: createOpts.url, focused: createOpts.active });
          tab = win?.tabs?.[0];
          if (!tab) throw err;
        }
        let groupId = null;
        if (session) {
          store.markOwnedTab(tab.id, session);
          await store.persist();
          if (params.tabGroup !== false) {
            const safeColor = GROUP_COLORS.has(params.color)
              ? params.color
              : store.get(session)?.color || "blue";
            let existingGid = store.getGroupForWindow(session, tab.windowId);
            if (existingGid !== undefined) {
              try {
                const g = await chrome.tabGroups.get(existingGid);
                if (!g || g.windowId !== tab.windowId) existingGid = undefined;
              } catch {
                existingGid = undefined;
              }
            }
            try {
              if (existingGid === undefined) {
                groupId = await retryOnTabDrag(() =>
                  chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } })
                );
                await retryOnTabDrag(() =>
                  chrome.tabGroups.update(groupId, { title: session, color: safeColor })
                );
              } else {
                await retryOnTabDrag(() => chrome.tabs.group({ groupId: existingGid, tabIds: [tab.id] }));
                await retryOnTabDrag(() =>
                  chrome.tabGroups.update(existingGid, { title: session, color: safeColor })
                );
                groupId = existingGid;
              }
              store.registerGroup(session, tab.windowId, groupId, safeColor);
              await store.persist();
            } catch {
              groupId = null;
            }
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
      };
      return session ? await store.enqueue(session, createAndGroup) : await createAndGroup();
    }

    case "cdp.attach":
      return await debuggerMgr.attach(params.tabId, {
        session: params.session || "",
        waitForCommit: Boolean(params.waitForCommit),
      });

    case "cdp.detach": {
      await debuggerMgr.detach(params.tabId, "cli_detach", { notifyHost: false, syncSession: false });
      return { ok: true };
    }

    case "cdp.send": {
      const tabId = Number(params.tabId);
      const att = debuggerMgr.get(tabId);
      store.touchActivity(tabId, params.method || "", att?.session || "");
      const target = params.cdpSessionId ? { tabId, sessionId: params.cdpSessionId } : { tabId };
      return await chrome.debugger.sendCommand(target, params.method, params.params || {});
    }

    default:
      throw new Error(`unknown bridge method: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Chrome Event Listeners
// ---------------------------------------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return;
  if (tabCloser.handleDebuggerEvent(source, method, params)) return;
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
  debuggerMgr.handleExternalDetach(source.tabId, reason);
});

chrome.tabs.onActivated?.addListener((activeInfo) => {
  if (!activeInfo || activeInfo.windowId === undefined || activeInfo.tabId === undefined) return;
  focusGuard.onTabActivated(activeInfo.windowId, activeInfo.tabId);
});

chrome.windows.onRemoved?.addListener((windowId) => {
  focusGuard.onWindowRemoved(windowId);
});

chrome.tabs.onCreated.addListener((tab) => {
  const handleCreated = () => {
    let owner = "";
    if (tab.openerTabId !== undefined) {
      owner = store.ownerOfTab(tab.openerTabId);
    }
    if (!owner && tab.groupId !== undefined && tab.groupId >= 0) {
      owner = store.sessionOfGroup(tab.groupId);
    }
    if (!owner) return;
    const s = store.get(owner);
    if (s?.mode === "existing-tab") return;

    if (s?.background !== false) {
      focusGuard.onBackgroundPopupCreated(tab, owner);
    }

    store.markOwnedTab(tab.id, owner);
    store.schedulePersist();

    const expectedGid = store.getGroupForWindow(owner, tab.windowId);
    if (s?.tabGroup !== false && tab.groupId !== expectedGid) {
      void moveTabIntoSessionGroup(tab.id, owner, s?.color || "blue").catch(() => {});
    }

    sendToHost({
      type: "session.tabCreated",
      session: owner,
      tabId: tab.id,
      openerTabId: tab.openerTabId ?? null,
    });
  };

  if (booted) {
    handleCreated();
  } else {
    void ensureBooted().then(handleCreated).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const handleRemoved = () => {
    tabCloser.notifyTabRemoved(tabId);
    debuggerMgr.clearTabSilently(tabId);
    focusGuard.onTabRemoved(tabId);
    const emptied = store.removeTab(tabId);
    for (const sname of emptied) {
      sendToHost({ type: "session.closed", session: sname, reason: "tab_removed", closedTabs: [] });
    }
    sendToHost({ type: "tab.removed", tabId });
  };

  if (booted) {
    handleRemoved();
  } else {
    void ensureBooted().then(handleRemoved).catch(() => {});
  }
});

chrome.tabGroups.onRemoved.addListener((group) => {
  const handleGroupRemoved = () => {
    if (store.unregisterGroup(group.id)) {
      store.schedulePersist();
    }
  };
  if (booted) handleGroupRemoved();
  else void ensureBooted().then(handleGroupRemoved).catch(() => {});
});

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM_SWEEP || alarm?.name === ALARM_NEXT) {
    void ensureBooted().then(() => scheduler.sweep());
  }
});

// ---------------------------------------------------------------------------
// Popup State Snapshot, Push Port & Action Channel
// ---------------------------------------------------------------------------

async function buildPopupState() {
  const allTabs = await chrome.tabs.query({}).catch(() => []);
  const sessions = await store.buildSnapshot(allTabs, debuggerMgr.attached);
  const managedTabIds = new Set();
  for (const s of sessions) {
    for (const tid of s.tabIds) managedTabIds.add(tid);
  }
  return {
    ok: true,
    version: chrome.runtime.getManifest().version,
    connectionState,
    connected: isConnected(),
    hostMissing: isHostMissing(),
    paused,
    lastError,
    instanceId,
    binding,
    openTabCount: allTabs.length,
    attachedCount: debuggerMgr.size,
    managedTabCount: managedTabIds.size,
    sessions,
    extensionId: chrome.runtime.id,
  };
}

async function pushPopupState() {
  if (popupPorts.size === 0) return;
  const state = await buildPopupState().catch((err) => ({ ok: false, error: err?.message || String(err) }));
  for (const p of [...popupPorts]) {
    try {
      p.postMessage({ type: "popup.state", state });
    } catch {
      popupPorts.delete(p);
    }
  }
}

chrome.runtime.onConnect?.addListener((p) => {
  if (p?.name !== "popup") return;
  popupPorts.add(p);
  p.onDisconnect.addListener(() => popupPorts.delete(p));
  void ensureBooted().then(() => pushPopupState());
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id && sender.id !== chrome.runtime.id) return false;
  (async () => {
    await ensureBooted();
    switch (msg?.type) {
      case "popup.getState":
        return await buildPopupState();

      case "popup.focusTab": {
        await focusTabAndWindow(msg.tabId);
        return { ok: true };
      }

      case "popup.keepSession": {
        const session = String(msg.session || "");
        const s = store.get(session);
        if (!s) return { ok: false, error: "session not found" };
        if (s.mode === "existing-tab") return { ok: true };
        if (!debuggerMgr.hasAnyAttached(s.tabIds) || s.deferredClose) {
          await orphanSessionGroup(session, "user_keep");
          return { ok: true, preserved: true };
        }
        const now = Date.now();
        s.mode = "keep-open";
        s.userKept = true;
        s.deferredClose = false;
        if (s.ttlMs > 0) {
          s.ttlMs = Math.max(s.ttlMs, DEFAULT_KEEP_TTL_MS);
          store.recomputeExpiry(s, now);
        }
        await store.persist();
        scheduler.sync();
        schedulePopupPush();
        const wire = store.toWireRecord(s);
        sendSessionUpdated(wire);
        return { ok: true, session: wire };
      }

      case "popup.extendSession": {
        const session = String(msg.session || "");
        const deltaRaw = parseOptionalFiniteNumber(msg.deltaMs);
        const deltaMs = deltaRaw !== null ? deltaRaw : EXTEND_STEP_MS;
        const s = store.get(session);
        if (!s) return { ok: false, error: "session not found" };
        const now = Date.now();
        const base = Number.isFinite(s.expiresAt) && s.expiresAt > now ? s.expiresAt : now;
        s.expiresAt = base + Math.max(60_000, deltaMs);
        s.userExtendedUntil = s.expiresAt;
        if (s.ttlMs <= 0) s.ttlMs = defaultTtlForMode(s.mode);
        await store.persist();
        scheduler.sync();
        schedulePopupPush();
        sendSessionUpdated(store.toWireRecord(s));
        return { ok: true, expiresAt: s.expiresAt };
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
        try {
          await closeSessionTabs(session, "user_close");
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err?.message || String(err) };
        }
      }

      case "popup.detachTab": {
        const tabId = Number(msg.tabId);
        if (Number.isFinite(tabId)) {
          await debuggerMgr.detach(tabId, "user_detach", { notifyHost: true, syncSession: true });
        }
        return { ok: true };
      }

      case "popup.reconnect": {
        paused = false;
        lastError = "";
        reconnectDelayMs = 1000;
        reconnectAttempts = 0;
        await chrome.storage.local.set({ [STORAGE_KEY_PAUSED]: false }).catch(() => {});
        disconnectHost();
        await connectHost();
        return { ok: true, connected: isConnected(), hostMissing: isHostMissing() };
      }

      case "popup.setPaused":
        paused = Boolean(msg.paused);
        await chrome.storage.local.set({ [STORAGE_KEY_PAUSED]: paused });
        if (paused) {
          await detachAllDebuggers("user_pause");
          disconnectHost();
        } else {
          lastError = "";
          reconnectDelayMs = 1000;
          reconnectAttempts = 0;
          await connectHost();
        }
        return { ok: true, paused, connected: isConnected(), hostMissing: isHostMissing() };

      case "popup.detachAll":
        await detachAllDebuggers("user_detach_all");
        return { ok: true };

      default:
        return { ok: false, error: "unknown popup message" };
    }
  })().then(sendResponse, (err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

// ---------------------------------------------------------------------------
// Idempotent Boot
// ---------------------------------------------------------------------------

async function restoreState() {
  try {
    const local = await chrome.storage.local.get([STORAGE_KEY_INSTANCE, STORAGE_KEY_PAUSED]);
    instanceId = local[STORAGE_KEY_INSTANCE] || crypto.randomUUID();
    paused = Boolean(local[STORAGE_KEY_PAUSED]);
  } catch {
    instanceId = instanceId || crypto.randomUUID();
  }
  probeNonce = crypto.randomUUID();
  await chrome.storage.local
    .set({
      [STORAGE_KEY_INSTANCE]: instanceId,
      [STORAGE_KEY_PROBE]: probeNonce,
    })
    .catch(() => {});

  const openTabs = await chrome.tabs.query({}).catch(() => []);
  focusGuard.seedFromTabs(openTabs);
  await store.restore(openTabs);
  scheduler.sync();
  booted = true;
}

function ensureBooted() {
  if (booted) return Promise.resolve();
  if (!bootPromise) {
    bootPromise = (async () => {
      await restoreState();
      await scheduler.sweep();
      if (!paused) await connectHost();
      setGlobalBadge();
    })().catch((err) => {
      bootPromise = null;
      throw err;
    });
  }
  return bootPromise;
}

chrome.runtime.onStartup.addListener(() => {
  void ensureBooted();
});
chrome.runtime.onInstalled.addListener(() => {
  void ensureBooted();
});

void ensureBooted();
