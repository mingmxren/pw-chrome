/**
 * extension/lib/session-store.js - Normalized Session/Tab/Group State & Per-Session Mutex.
 */

import {
  GROUP_COLORS,
  SESSION_KEY_STATE,
  defaultTtlForMode,
  normalizeMode,
  parseOptionalFiniteNumber,
} from "./constants.js";

export class SessionStore {
  constructor({
    chromeApi,
    onMutated = () => {},
    onScheduleSync = () => {},
    now = () => Date.now(),
    setTimeoutFn = globalThis.setTimeout,
    clearTimeoutFn = globalThis.clearTimeout,
  }) {
    this.chrome = chromeApi;
    this._now = now;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;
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

  dispose() {
    if (this._persistTimer) {
      this._clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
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

  recomputeExpiry(s, nowTs = this._now(), { resetFromNow = false } = {}) {
    if (s.ttlMs <= 0) {
      s.expiresAt = s.userExtendedUntil > nowTs ? s.userExtendedUntil : null;
      return;
    }
    const candidate = nowTs + s.ttlMs;
    const base = resetFromNow ? candidate : Math.max(s.expiresAt || 0, candidate);
    s.expiresAt = s.userExtendedUntil > base ? s.userExtendedUntil : base;
  }

  isProtectedTab(tabId) {
    const id = Number(tabId);
    if (!Number.isFinite(id)) return false;
    for (const s of this.sessions.values()) {
      if (s.protectedTabIds?.has(id)) return true;
    }
    return false;
  }

  addSpawnedPopupTab(session, tabId) {
    const id = Number(tabId);
    if (!Number.isFinite(id) || !session) return false;
    const s = this.sessions.get(session);
    if (!s) return false;
    s.tabIds.add(id);
    if (!s.protectedTabIds.has(id)) {
      s.spawnedPopupTabIds.add(id);
    }
    s.lastActivityAt = this._now();
    this._onMutated();
    return true;
  }

  upsert(params = {}) {
    const session = String(params.session || "").trim();
    if (!session) return null;

    const nowTs = this._now();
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
    const protectedTabIds = new Set(prev?.protectedTabIds || []);
    const spawnedPopupTabIds = new Set(prev?.spawnedPopupTabIds || []);

    if (Array.isArray(params.spawnedPopupTabIds)) {
      for (const raw of params.spawnedPopupTabIds) {
        const tid = parseOptionalFiniteNumber(raw);
        if (tid !== null && !protectedTabIds.has(tid)) {
          spawnedPopupTabIds.add(tid);
          tabIds.add(tid);
        }
      }
    }
    if (Array.isArray(params.protectedTabIds)) {
      for (const raw of params.protectedTabIds) {
        const tid = parseOptionalFiniteNumber(raw);
        if (tid !== null) {
          protectedTabIds.add(tid);
          spawnedPopupTabIds.delete(tid);
          tabIds.add(tid);
        }
      }
    }

    const oneTab = parseOptionalFiniteNumber(params.tabId);
    if (oneTab !== null) {
      tabIds.add(oneTab);
      if (isExisting && !params.isPopup && !spawnedPopupTabIds.has(oneTab)) {
        protectedTabIds.add(oneTab);
      }
    }
    if (Array.isArray(params.tabIds)) {
      for (const raw of params.tabIds) {
        const tid = parseOptionalFiniteNumber(raw);
        if (tid !== null) {
          tabIds.add(tid);
          if (isExisting && !params.isPopup && !spawnedPopupTabIds.has(tid)) {
            protectedTabIds.add(tid);
          }
        }
      }
    }

    const followPopups =
      typeof params.followPopups === "boolean"
        ? params.followPopups
        : prev && typeof prev.followPopups === "boolean"
          ? prev.followPopups
          : !isExisting;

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
      followPopups,
      userKept: prev ? prev.userKept : false,
      agent,
      subagent: params.subagent !== undefined ? Boolean(params.subagent) : Boolean(prev?.subagent),
      conversationId: String(params.conversationId || prev?.conversationId || ""),
      rootConversationId: String(params.rootConversationId || prev?.rootConversationId || ""),
      workspace: String(params.workspace || prev?.workspace || ""),
      cwd: String(params.cwd || prev?.cwd || ""),
      label: String(params.label || prev?.label || ""),
      ttlMs,
      createdAt: prev?.createdAt || nowTs,
      lastActivityAt: nowTs,
      lastMethod: String(params.lastMethod || prev?.lastMethod || ""),
      expiresAt: prev?.expiresAt ?? null,
      deferredClose: params.deferredClose !== undefined ? Boolean(params.deferredClose) : false,
      userExtendedUntil,
      tabIds,
      protectedTabIds,
      spawnedPopupTabIds,
      groupIdsByWindow: prev ? prev.groupIdsByWindow : new Map(),
    };
    this.recomputeExpiry(record, nowTs, { resetFromNow: incomingTtl !== null || !prev });
    this.sessions.set(session, record);
    this._onScheduleSync();
    this._onMutated();
    return this.toWireRecord(record);
  }

  setPolicy(session, { closeOnDisconnect, ttlMs, forceClose = false, label, background, followPopups } = {}) {
    const s = this.sessions.get(session);
    if (!s) return null;
    const nowTs = this._now();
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
      this.recomputeExpiry(s, nowTs, { resetFromNow: true });
    }
    if (typeof label === "string") {
      s.label = label;
    }
    if (typeof background === "boolean") {
      s.background = background;
    }
    if (typeof followPopups === "boolean") {
      s.followPopups = followPopups;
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
      s.lastActivityAt = this._now();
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
      // Refresh insertion order so most recently updated window is last.
      s.groupIdsByWindow.delete(windowId);
      s.groupIdsByWindow.set(windowId, groupId);
      if (GROUP_COLORS.has(color)) s.color = color;
    }
    this.groupToSession.set(groupId, session);
  }

  updateGroupWindow(groupId, newWindowId) {
    const gid = Number(groupId);
    const wid = Number(newWindowId);
    if (!Number.isFinite(gid) || !Number.isFinite(wid)) return false;
    const session = this.groupToSession.get(gid);
    if (!session) return false;
    const s = this.sessions.get(session);
    if (!s) return false;

    let changed = false;
    for (const [oldWid, oldGid] of [...s.groupIdsByWindow.entries()]) {
      if (oldGid === gid && oldWid !== wid) {
        s.groupIdsByWindow.delete(oldWid);
        changed = true;
      }
    }
    const existingAtTarget = s.groupIdsByWindow.get(wid);
    if (existingAtTarget !== undefined && existingAtTarget !== gid) {
      this.groupToSession.delete(existingAtTarget);
      changed = true;
    }
    if (existingAtTarget !== gid) {
      s.groupIdsByWindow.delete(wid);
      s.groupIdsByWindow.set(wid, gid);
      changed = true;
    }
    return changed;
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

  getPreferredWindowId(session) {
    const s = this.sessions.get(session);
    if (!s || s.groupIdsByWindow.size === 0) return undefined;
    let lastWid;
    for (const wid of s.groupIdsByWindow.keys()) {
      lastWid = wid;
    }
    return lastWid;
  }

  touchActivity(tabId, methodName = "", attachedSession = "") {
    const name = this.findSessionForTab(tabId, attachedSession);
    if (!name) return;
    const s = this.sessions.get(name);
    if (!s) return;
    const nowTs = this._now();
    s.lastActivityAt = nowTs;
    if (methodName) s.lastMethod = String(methodName);
    s.deferredClose = false;
    this.recomputeExpiry(s, nowTs);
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
      const removedTab = s.tabIds.delete(id);
      const removedProtected = s.protectedTabIds ? s.protectedTabIds.delete(id) : false;
      const removedPopup = s.spawnedPopupTabIds ? s.spawnedPopupTabIds.delete(id) : false;
      const removedHere = removedTab || removedProtected || removedPopup;
      if (removedHere) {
        dirty = true;
      }
      if (sname === ownedOwner || removedHere) {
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
      followPopups: Boolean(s.followPopups),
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
      protectedTabIds: [...(s.protectedTabIds || [])],
      spawnedPopupTabIds: [...(s.spawnedPopupTabIds || [])],
    };
  }

  async persist() {
    if (this._persistTimer) {
      this._clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    try {
      const ownedTabs = [...this.tabToOwnedSession.entries()];
      const sessions = [...this.sessions.values()].map((s) => ({
        ...this.toWireRecord(s),
        userKept: s.userKept,
        groupIdsByWindow: [...s.groupIdsByWindow.entries()],
      }));
      await this.chrome.storage.session.set({
        [SESSION_KEY_STATE]: { version: 2, ownedTabs, sessions },
      });
    } catch {}
  }

  schedulePersist() {
    if (this._persistTimer) return;
    this._persistTimer = this._setTimeout(() => {
      this._persistTimer = null;
      void this.persist();
    }, 3000);
  }

  hydrate(raw, liveGroupIds = null) {
    if (!raw || typeof raw !== "object") return null;
    const session = String(raw.session || "").trim();
    if (!session) return null;

    const nowTs = this._now();
    const fallbackMode = raw.closeOnDisconnect === false ? "keep-open" : "temp-group";
    const mode = normalizeMode(raw.mode, fallbackMode);
    const isExisting = mode === "existing-tab";

    const rawTtl = parseOptionalFiniteNumber(raw.ttlMs);
    const ttlMs = rawTtl !== null ? Math.max(0, rawTtl) : defaultTtlForMode(mode);

    const rawCreated = parseOptionalFiniteNumber(raw.createdAt);
    const createdAt = rawCreated !== null ? rawCreated : nowTs;
    const rawLastAct = parseOptionalFiniteNumber(raw.lastActivityAt);
    const lastActivityAt = rawLastAct !== null ? rawLastAct : createdAt;

    // Restore persisted expiresAt verbatim (never call recomputeExpiry with resetFromNow: true)
    // so already-expired sessions remain expired across MV3 Service Worker restarts.
    let expiresAt;
    if (raw.expiresAt === null) {
      expiresAt = null;
    } else {
      const parsedExp = parseOptionalFiniteNumber(raw.expiresAt);
      expiresAt = parsedExp !== null ? parsedExp : ttlMs > 0 ? lastActivityAt + ttlMs : null;
    }

    const colorRaw = String(raw.color || (isExisting ? "" : "blue")).toLowerCase();
    const color = isExisting ? "" : GROUP_COLORS.has(colorRaw) ? colorRaw : "blue";

    const tabIds = new Set();
    if (Array.isArray(raw.tabIds)) {
      for (const item of raw.tabIds) {
        const tid = parseOptionalFiniteNumber(item);
        if (tid !== null) tabIds.add(tid);
      }
    }

    const protectedTabIds = new Set();
    if (Array.isArray(raw.protectedTabIds)) {
      for (const item of raw.protectedTabIds) {
        const tid = parseOptionalFiniteNumber(item);
        if (tid !== null) {
          protectedTabIds.add(tid);
          tabIds.add(tid);
        }
      }
    }

    const spawnedPopupTabIds = new Set();
    if (Array.isArray(raw.spawnedPopupTabIds)) {
      for (const item of raw.spawnedPopupTabIds) {
        const tid = parseOptionalFiniteNumber(item);
        if (tid !== null && !protectedTabIds.has(tid)) {
          spawnedPopupTabIds.add(tid);
          tabIds.add(tid);
        }
      }
    }

    if (isExisting && protectedTabIds.size === 0) {
      for (const tid of tabIds) {
        if (!spawnedPopupTabIds.has(tid)) protectedTabIds.add(tid);
      }
    }

    const groupIdsByWindow = new Map();
    if (Array.isArray(raw.groupIdsByWindow)) {
      for (const pair of raw.groupIdsByWindow) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const wid = parseOptionalFiniteNumber(pair[0]);
        const gid = parseOptionalFiniteNumber(pair[1]);
        if (wid === null || gid === null || gid < 0) continue;
        if (liveGroupIds && !liveGroupIds.has(gid)) continue;
        groupIdsByWindow.set(wid, gid);
        this.groupToSession.set(gid, session);
      }
    }

    const userExtendedUntil = parseOptionalFiniteNumber(raw.userExtendedUntil) ?? 0;
    const followPopups = typeof raw.followPopups === "boolean" ? raw.followPopups : !isExisting;

    const record = {
      session,
      mode,
      color,
      tabGroup: isExisting ? false : raw.tabGroup !== undefined ? Boolean(raw.tabGroup) : true,
      background: raw.background !== undefined ? Boolean(raw.background) : true,
      followPopups,
      userKept: Boolean(raw.userKept),
      agent: String(raw.agent || "").trim() || "cli",
      subagent: Boolean(raw.subagent),
      conversationId: String(raw.conversationId || ""),
      rootConversationId: String(raw.rootConversationId || ""),
      workspace: String(raw.workspace || ""),
      cwd: String(raw.cwd || ""),
      label: String(raw.label || ""),
      ttlMs,
      createdAt,
      lastActivityAt,
      lastMethod: String(raw.lastMethod || ""),
      expiresAt,
      deferredClose: Boolean(raw.deferredClose),
      userExtendedUntil,
      tabIds,
      protectedTabIds,
      spawnedPopupTabIds,
      groupIdsByWindow,
    };

    this.sessions.set(session, record);
    return record;
  }

  async restore(openTabs) {
    const openIds = new Set(openTabs.map((t) => t.id));
    const liveGroupIds = new Set(openTabs.map((t) => t.groupId).filter((g) => g !== undefined && g >= 0));
    try {
      const sessData = await this.chrome.storage.session.get([SESSION_KEY_STATE]);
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
            this.hydrate(raw, liveGroupIds);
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
      for (const tid of [...(s.protectedTabIds || [])]) {
        if (!openIds.has(tid)) {
          s.protectedTabIds.delete(tid);
          dirty = true;
        }
      }
      for (const tid of [...(s.spawnedPopupTabIds || [])]) {
        if (!openIds.has(tid)) {
          s.spawnedPopupTabIds.delete(tid);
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
    const allTabs = allTabsInput || (await this.chrome.tabs.query({}).catch(() => []));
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
        const nowTs = this._now();
        grp = {
          session: sname,
          mode,
          color: isOwned ? "blue" : "",
          tabGroup: isOwned,
          followPopups: isOwned,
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
          createdAt: att.attachedAt || nowTs,
          lastActivityAt: att.attachedAt || nowTs,
          lastMethod: "",
          expiresAt: null,
          deferredClose: false,
          userExtendedUntil: 0,
          protectedTabIds: isOwned ? [] : [tid],
          spawnedPopupTabIds: [],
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
