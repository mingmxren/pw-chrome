/**
 * extension/lib/runtime.js - Isolated MV3 Service Worker Runtime Factory.
 *
 * Encapsulates ALL mutable runtime state inside `createExtensionRuntime(chromeApi, env)`
 * (zero module-level mutable state) so MV3 Service Worker restarts can be simulated cleanly
 * in Node tests by instantiating a fresh runtime against shared mock Chrome state.
 */

import { ChunkReassembler } from "./chunk-reassembler.js";
import {
  ALARM_COALESCE_WINDOW_MS,
  ALARM_NEXT,
  ALARM_RECONNECT,
  ALARM_SWEEP,
  DEFAULT_KEEP_TTL_MS,
  EXTEND_STEP_MS,
  GROUP_COLORS,
  HOST_NAME,
  MAX_TRANSIENT_RECONNECTS,
  REMOVED_TAB_TTL_MS,
  STORAGE_KEY_INSTANCE,
  STORAGE_KEY_PAUSED,
  STORAGE_KEY_PROBE,
  WINDOW_OPEN_CORRELATION_TTL_MS,
  defaultTtlForMode,
  isHostMissingError,
  isNewTabOrRestrictedUrl,
  normalizeMode,
  parseCdpError,
  parseOptionalFiniteNumber,
  retryOnTabDrag,
  setTabBadge,
} from "./constants.js";
import { DebuggerManager } from "./debugger-manager.js";
import { WindowFocusGuard } from "./focus-guard.js";
import { SessionStore } from "./session-store.js";
import { TabCloser } from "./tab-closer.js";

export class ExpiryScheduler {
  constructor({
    chromeApi,
    store,
    onSweepSession,
    onSweepOrphans = null,
    onSweepDone = null,
    now = () => Date.now(),
    setTimeoutFn = globalThis.setTimeout,
    clearTimeoutFn = globalThis.clearTimeout,
  }) {
    this.chrome = chromeApi;
    this.store = store;
    this.onSweepSession = onSweepSession;
    this.onSweepOrphans = onSweepOrphans;
    this.onSweepDone = onSweepDone;
    this._now = now;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;
    this._timer = null;
    this._scheduledAlarmWhen = 0;
    this._sweepActive = false;
    this._sweepPromise = null;
    this._sweepAgain = false;
    this._disposed = false;
  }

  dispose() {
    this._disposed = true;
    if (this._timer) {
      this._clearTimeout(this._timer);
      this._timer = null;
    }
  }

  sync({ coalesced = false } = {}) {
    if (this._disposed) return;
    let earliest = Infinity;
    for (const s of this.store.sessions.values()) {
      if (Number.isFinite(s.expiresAt) && s.expiresAt > 0 && s.expiresAt < earliest) {
        earliest = s.expiresAt;
      }
    }

    if (!Number.isFinite(earliest)) {
      if (this._timer) {
        this._clearTimeout(this._timer);
        this._timer = null;
      }
      if (this._scheduledAlarmWhen !== 0 || this._sweepActive) {
        this._scheduledAlarmWhen = 0;
        this._sweepActive = false;
        this.chrome.alarms?.clear(ALARM_SWEEP)?.catch?.(() => {});
        this.chrome.alarms?.clear(ALARM_NEXT)?.catch?.(() => {});
      }
      return;
    }

    const nowTs = this._now();
    const targetWhen = Math.max(nowTs + 1000, earliest);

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
        this._clearTimeout(this._timer);
        this._timer = null;
      }
      // Cascade in 30m chunks so sessions extended beyond 1h still fire accurately if SW stays awake.
      const delayMs = Math.min(Math.max(250, earliest - nowTs), 30 * 60 * 1000);
      this._timer = this._setTimeout(() => {
        this._timer = null;
        if (!this._disposed) void this.sweep();
      }, delayMs);

      try {
        this.chrome.alarms?.create(ALARM_NEXT, { when: targetWhen });
        if (!this._sweepActive) {
          this.chrome.alarms?.create(ALARM_SWEEP, { periodInMinutes: 1 });
          this._sweepActive = true;
        }
        this._scheduledAlarmWhen = targetWhen;
      } catch {}
    }
  }

  async sweep() {
    if (this._disposed) return;
    if (this._sweepPromise) {
      this._sweepAgain = true;
      return this._sweepPromise;
    }
    this._sweepPromise = (async () => {
      do {
        this._sweepAgain = false;
        if (this._disposed) break;
        const nowTs = this._now();
        const expired = [];
        for (const [name, s] of this.store.sessions.entries()) {
          if (Number.isFinite(s.expiresAt) && s.expiresAt > 0 && nowTs >= s.expiresAt) {
            expired.push({ name, mode: s.mode });
          }
        }
        for (const item of expired) {
          if (this._disposed) break;
          await this.onSweepSession(item.name, item.mode).catch(() => {});
        }
        if (!this._disposed && typeof this.onSweepOrphans === "function") {
          await this.onSweepOrphans().catch(() => {});
        }
      } while (this._sweepAgain && !this._disposed);
    })().finally(() => {
      this._sweepPromise = null;
      if (!this._disposed) {
        this.sync();
        this.onSweepDone?.();
      }
    });
    return this._sweepPromise;
  }
}

export function createExtensionRuntime(chromeApi = globalThis.chrome, env = {}) {
  const nav = env.navigator || globalThis.navigator || { userAgent: "" };
  const cryptoApi = env.crypto || globalThis.crypto;
  const setTimeoutFn = env.setTimeout || globalThis.setTimeout.bind(globalThis);
  const clearTimeoutFn = env.clearTimeout || globalThis.clearTimeout.bind(globalThis);
  const now = env.now || (() => Date.now());

  let started = false;
  let disposed = false;

  let port = null;
  let connectionState = "disconnected"; // "paused" | "disconnected" | "connecting" | "connected" | "host_missing"
  let lastError = "";
  let reconnectDelayMs = 1000;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let reconnectAlarmActive = false;
  let _connectPromise = null;

  let instanceId = "";
  let probeNonce = "";
  let binding = null;
  let paused = false;
  let booted = false;
  let bootPromise = null;
  let pendingUpdate = false;
  let downloadsPermission = false;
  let downloadListenersRegistered = false;

  const incomingChunks = new ChunkReassembler({ now });
  // tabId -> expiresAt (synchronously populated on chrome.tabs.onRemoved for spurious target_closed detection)
  const _removedTabIds = new Map();
  // Extension-initiated tabs.create / windows.create guards so bridge-created tabs never consume Page.windowOpen.
  const _internalCreatedTabIds = new Map();
  const _inflightInternalCreates = [];
  // Consumed-once queue of recent CDP Page.windowOpen events from `existing-tab` sessions with followPopups=true.
  // Correlates background window.open() popups when Chrome omits/rewrites tab.openerTabId on ungrouped tabs.
  const pendingWindowOpens = [];
  const popupPorts = new Set();
  let popupPushTimer = null;

  function randomUuid() {
    if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
    return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
  }

  function recordRemovedTab(tabId) {
    const id = Number(tabId);
    if (!Number.isFinite(id)) return;
    const nowTs = now();
    if (_removedTabIds.size > 64) {
      for (const [tid, exp] of [..._removedTabIds.entries()]) {
        if (nowTs > exp) _removedTabIds.delete(tid);
      }
    }
    _removedTabIds.set(id, nowTs + REMOVED_TAB_TTL_MS);
  }

  function wasRecentlyRemovedTab(tabId) {
    const id = Number(tabId);
    const exp = _removedTabIds.get(id);
    if (!exp) return false;
    if (now() > exp) {
      _removedTabIds.delete(id);
      return false;
    }
    return true;
  }

  function parseUrlForCorrelation(rawUrl) {
    const raw = String(rawUrl || "").trim();
    if (!raw || raw.toLowerCase() === "about:blank") {
      return { raw, href: raw.toLowerCase() || "", origin: "", hostname: "", pathname: "", isBlank: true };
    }
    if (typeof URL === "function") {
      try {
        const parsed = new URL(raw);
        const origin = parsed.origin && parsed.origin !== "null" ? parsed.origin.toLowerCase() : "";
        return {
          raw,
          href: parsed.href,
          origin,
          hostname: parsed.hostname ? parsed.hostname.toLowerCase() : "",
          pathname: parsed.pathname || "",
          isBlank: false,
        };
      } catch {}
    }
    return {
      raw,
      href: raw,
      origin: "",
      hostname: "",
      pathname: raw.startsWith("/") ? raw.split(/[?#]/)[0] : "",
      isBlank: false,
    };
  }

  function prunePendingWindowOpens(nowTs = now()) {
    for (let i = pendingWindowOpens.length - 1; i >= 0; i--) {
      const entry = pendingWindowOpens[i];
      const s = store.get(entry.session);
      if (
        nowTs - entry.ts > WINDOW_OPEN_CORRELATION_TTL_MS ||
        !s ||
        s.mode !== "existing-tab" ||
        s.followPopups !== true
      ) {
        pendingWindowOpens.splice(i, 1);
      }
    }
  }

  function clearPendingWindowOpensForSession(session) {
    if (!session) return;
    for (let i = pendingWindowOpens.length - 1; i >= 0; i--) {
      if (pendingWindowOpens[i].session === session) {
        pendingWindowOpens.splice(i, 1);
      }
    }
  }

  function recordPendingWindowOpen(openerTabId, params) {
    if (disposed || paused) return;
    const id = Number(openerTabId);
    if (!Number.isFinite(id)) return;
    const sname = store.findSessionForTab(id);
    const s = sname ? store.get(sname) : null;
    if (!s || s.mode !== "existing-tab" || s.followPopups !== true) return;
    const nowTs = now();
    prunePendingWindowOpens(nowTs);
    if (pendingWindowOpens.length >= 32) {
      pendingWindowOpens.shift();
    }
    pendingWindowOpens.push({
      openerTabId: id,
      session: s.session,
      url: String(params?.url || ""),
      ts: nowTs,
    });
  }

  function recordInternalCreatedTab(tabId) {
    const id = Number(tabId);
    if (!Number.isFinite(id)) return;
    const nowTs = now();
    if (_internalCreatedTabIds.size > 64) {
      for (const [tid, exp] of [..._internalCreatedTabIds.entries()]) {
        if (nowTs > exp) _internalCreatedTabIds.delete(tid);
      }
    }
    _internalCreatedTabIds.set(id, nowTs + REMOVED_TAB_TTL_MS);
  }

  function wasInternallyCreatedTab(tabId) {
    const id = Number(tabId);
    const exp = _internalCreatedTabIds.get(id);
    if (!exp) return false;
    if (now() > exp) {
      _internalCreatedTabIds.delete(id);
      return false;
    }
    return true;
  }

  function matchesInflightInternalCreate(tabInfo) {
    for (const req of _inflightInternalCreates) {
      const reqInfo = parseUrlForCorrelation(req.url);
      if (tabInfo.isBlank && reqInfo.isBlank) return true;
      if (!tabInfo.isBlank && !reqInfo.isBlank && (tabInfo.raw === reqInfo.raw || tabInfo.href === reqInfo.href)) {
        return true;
      }
    }
    return false;
  }

  function consumePendingWindowOpen(tab, { openerTabId = null } = {}) {
    if (disposed || paused || pendingWindowOpens.length === 0) return null;
    const nowTs = now();
    prunePendingWindowOpens(nowTs);
    if (pendingWindowOpens.length === 0) return null;

    // Never match restricted or browser-internal new-tab URLs (e.g. user pressing Cmd+T).
    if (isNewTabOrRestrictedUrl(tab?.pendingUrl) || isNewTabOrRestrictedUrl(tab?.url)) {
      return null;
    }

    const tabRawUrl = String(tab?.pendingUrl || tab?.url || "").trim();
    const tabInfo = parseUrlForCorrelation(tabRawUrl);
    if (openerTabId === null) {
      if (tab?.id !== undefined && wasInternallyCreatedTab(tab.id)) return null;
      if (_inflightInternalCreates.length > 0 && matchesInflightInternalCreate(tabInfo)) return null;
    }

    const matchesOpener = (entry) => openerTabId === null || entry.openerTabId === Number(openerTabId);

    // Pass 1: exact URL match (raw or normalized href), oldest first.
    if (!tabInfo.isBlank) {
      for (let i = 0; i < pendingWindowOpens.length; i++) {
        const entry = pendingWindowOpens[i];
        if (!matchesOpener(entry)) continue;
        const entryInfo = parseUrlForCorrelation(entry.url);
        if (!entryInfo.isBlank && (tabInfo.raw === entryInfo.raw || tabInfo.href === entryInfo.href)) {
          return pendingWindowOpens.splice(i, 1)[0];
        }
      }
    }

    // Pass 2: oldest entry when either URL is empty/about:blank, or shares origin/hostname/relative path.
    for (let i = 0; i < pendingWindowOpens.length; i++) {
      const entry = pendingWindowOpens[i];
      if (!matchesOpener(entry)) continue;
      const entryInfo = parseUrlForCorrelation(entry.url);
      const sameOrigin = Boolean(tabInfo.origin && entryInfo.origin && tabInfo.origin === entryInfo.origin);
      const sameHostname = Boolean(
        tabInfo.hostname && entryInfo.hostname && tabInfo.hostname === entryInfo.hostname
      );
      const relativePathMatch = Boolean(
        (!tabInfo.origin || !entryInfo.origin) &&
          tabInfo.pathname &&
          entryInfo.pathname &&
          tabInfo.pathname !== "/" &&
          tabInfo.pathname === entryInfo.pathname
      );
      if (tabInfo.isBlank || entryInfo.isBlank || sameOrigin || sameHostname || relativePathMatch) {
        return pendingWindowOpens.splice(i, 1)[0];
      }
    }

    // Pass 3 (explicit openerTabId cleanup only): if Chrome already gave us the exact openerTabId,
    // consume the oldest pending entry for that opener so it cannot linger for 2s on redirect.
    if (openerTabId !== null) {
      for (let i = 0; i < pendingWindowOpens.length; i++) {
        if (pendingWindowOpens[i].openerTabId === Number(openerTabId)) {
          return pendingWindowOpens.splice(i, 1)[0];
        }
      }
    }

    return null;
  }

  async function enablePageForAttachedSessionTabs(session) {
    const s = store.get(session);
    if (!s) return;
    const tabIds = new Set([...s.tabIds, ...(s.protectedTabIds || []), ...(s.spawnedPopupTabIds || [])]);
    const attachedIds = [...tabIds].filter((tid) => debuggerMgr.isAttached(tid));
    if (attachedIds.length === 0) return;
    await Promise.all(attachedIds.map((tid) => debuggerMgr.enablePageBestEffort(tid)));
  }

  function handleExistingTabPopup(candidate, tab, openerTabId) {
    if (candidate.background !== false) {
      focusGuard.onBackgroundPopupCreated(tab, candidate.session);
    }
    store.addSpawnedPopupTab(candidate.session, tab.id);
    store.schedulePersist();
    sendToHost({
      type: "session.tabCreated",
      session: candidate.session,
      tabId: tab.id,
      openerTabId: openerTabId ?? null,
      isPopup: true,
    });
  }

  function isConnected() {
    return connectionState === "connected";
  }

  function isHostMissing() {
    return connectionState === "host_missing";
  }

  function setGlobalBadge() {
    if (disposed || !chromeApi?.action) return;
    if (paused || connectionState === "paused") {
      chromeApi.action.setBadgeText({ text: "OFF" }).catch(() => {});
      chromeApi.action.setBadgeBackgroundColor?.({ color: "#64748B" }).catch(() => {});
      chromeApi.action.setBadgeTextColor?.({ color: "#FFFFFF" }).catch(() => {});
    } else if (isConnected() || connectionState === "connecting" || isHostMissing()) {
      chromeApi.action.setBadgeText({ text: "" }).catch(() => {});
    } else {
      chromeApi.action.setBadgeText({ text: "!" }).catch(() => {});
      chromeApi.action.setBadgeBackgroundColor?.({ color: "#DC2626" }).catch(() => {});
      chromeApi.action.setBadgeTextColor?.({ color: "#FFFFFF" }).catch(() => {});
    }
  }

  function sendToHost(msg) {
    if (disposed || !port) return false;
    try {
      port.postMessage(msg);
      return true;
    } catch (err) {
      lastError = err?.message || String(err);
      return false;
    }
  }

  function schedulePopupPush() {
    if (disposed || popupPorts.size === 0 || popupPushTimer) return;
    popupPushTimer = setTimeoutFn(() => {
      popupPushTimer = null;
      if (!disposed) void pushPopupState();
    }, 80);
  }

  function isBridgeIdle() {
    return (
      debuggerMgr.size === 0 &&
      debuggerMgr._inflight.size === 0 &&
      debuggerMgr._recovering.size === 0 &&
      store.sessions.size === 0
    );
  }

  function maybeApplyPendingUpdate() {
    if (disposed || !pendingUpdate) return false;
    if (!isBridgeIdle()) return false;
    if (typeof chromeApi.runtime?.reload === "function") {
      pendingUpdate = false;
      try {
        chromeApi.runtime.reload();
        return true;
      } catch {}
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Optional `downloads` Permission Helpers & Event Forwarding
  // -------------------------------------------------------------------------

  function serializeDownloadItem(item) {
    if (!item || typeof item !== "object") return null;
    return {
      id: Number(item.id),
      url: String(item.url || ""),
      finalUrl: String(item.finalUrl || ""),
      referrer: String(item.referrer || ""),
      filename: String(item.filename || ""),
      mime: String(item.mime || ""),
      state: String(item.state || ""),
      paused: Boolean(item.paused),
      danger: String(item.danger || ""),
      error: item.error ? String(item.error) : "",
      bytesReceived: Number(item.bytesReceived || 0),
      totalBytes: Number(item.totalBytes ?? -1),
      fileSize: Number(item.fileSize ?? -1),
      startTime: String(item.startTime || ""),
      endTime: String(item.endTime || ""),
      ...(item.exists !== undefined ? { exists: Boolean(item.exists) } : {}),
    };
  }

  function handleDownloadCreated(item) {
    if (disposed || !downloadsPermission || !item) return;
    const download = serializeDownloadItem(item);
    if (download) {
      sendToHost({ type: "download.created", download });
    }
  }

  function handleDownloadChanged(delta) {
    if (disposed || !downloadsPermission || !delta || delta.id === undefined) return;
    const id = Number(delta.id);
    if (!Number.isFinite(id)) return;
    const needsFullItem = Boolean(
      delta.state?.current === "complete" ||
        delta.state?.current === "interrupted" ||
        delta.filename?.current ||
        delta.error?.current
    );
    const buildFallbackPatch = () => {
      const patch = { id };
      if (delta.filename?.current !== undefined) patch.filename = String(delta.filename.current || "");
      if (delta.url?.current !== undefined) patch.url = String(delta.url.current || "");
      if (delta.finalUrl?.current !== undefined) patch.finalUrl = String(delta.finalUrl.current || "");
      if (delta.state?.current !== undefined) patch.state = String(delta.state.current || "");
      if (delta.error?.current !== undefined) patch.error = String(delta.error.current || "");
      if (delta.paused?.current !== undefined) patch.paused = Boolean(delta.paused.current);
      return patch;
    };
    if (needsFullItem && typeof chromeApi.downloads?.search === "function") {
      Promise.resolve(chromeApi.downloads.search({ id }))
        .then((items) => {
          if (disposed) return;
          const full = Array.isArray(items) && items.length > 0 ? serializeDownloadItem(items[0]) : null;
          sendToHost({ type: "download.changed", download: full || buildFallbackPatch() });
        })
        .catch(() => {
          if (!disposed) sendToHost({ type: "download.changed", download: buildFallbackPatch() });
        });
    } else {
      sendToHost({ type: "download.changed", download: buildFallbackPatch() });
    }
  }

  function syncDownloadListeners() {
    if (
      !disposed &&
      downloadsPermission &&
      chromeApi.downloads?.onCreated?.addListener &&
      chromeApi.downloads?.onChanged?.addListener
    ) {
      if (!downloadListenersRegistered) {
        chromeApi.downloads.onCreated.addListener(handleDownloadCreated);
        chromeApi.downloads.onChanged.addListener(handleDownloadChanged);
        downloadListenersRegistered = true;
      }
    } else if (downloadListenersRegistered) {
      try {
        chromeApi.downloads?.onCreated?.removeListener?.(handleDownloadCreated);
        chromeApi.downloads?.onChanged?.removeListener?.(handleDownloadChanged);
      } catch {}
      downloadListenersRegistered = false;
    }
  }

  async function checkDownloadsPermission() {
    if (typeof chromeApi.permissions?.contains !== "function") return false;
    try {
      return Boolean(await chromeApi.permissions.contains({ permissions: ["downloads"] }));
    } catch {
      return false;
    }
  }

  function applyDownloadsPermission(granted, { notifyHost = true } = {}) {
    const next = Boolean(granted);
    const changed = next !== downloadsPermission;
    downloadsPermission = next;
    syncDownloadListeners();
    if (changed) {
      if (notifyHost) {
        sendToHost({ type: "permissions.changed", downloadsPermission });
      }
      schedulePopupPush();
    }
  }

  // -------------------------------------------------------------------------
  // Core Subsystems
  // -------------------------------------------------------------------------

  const store = new SessionStore({
    chromeApi,
    onMutated: () => schedulePopupPush(),
    onScheduleSync: (opts) => scheduler.sync(opts),
    now,
    setTimeoutFn,
    clearTimeoutFn,
  });

  const debuggerMgr = new DebuggerManager({
    chromeApi,
    store,
    sendToHost,
    onMutated: () => schedulePopupPush(),
    onTabDetachedSessionSync: (session, reason) => onSessionTabDetached(session, reason),
    isPaused: () => paused,
    isClosingTab: (tabId) => tabCloser.closingTabs.has(Number(tabId)),
    wasRecentlyRemoved: (tabId) => wasRecentlyRemovedTab(tabId),
    onIdleCheck: () => maybeApplyPendingUpdate(),
    now,
    setTimeoutFn,
    clearTimeoutFn,
  });

  const tabCloser = new TabCloser({
    chromeApi,
    debuggerMgr,
    store,
    setTimeoutFn,
    clearTimeoutFn,
  });

  const focusGuard = new WindowFocusGuard({
    chromeApi,
    store,
    now,
    setTimeoutFn,
    clearTimeoutFn,
  });

  async function sweepOrphanDebuggers() {
    return await debuggerMgr.sweepOrphans();
  }

  const scheduler = new ExpiryScheduler({
    chromeApi,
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
    onSweepOrphans: () => sweepOrphanDebuggers(),
    onSweepDone: () => {
      incomingChunks.evictExpired();
      maybeApplyPendingUpdate();
    },
    now,
    setTimeoutFn,
    clearTimeoutFn,
  });

  // -------------------------------------------------------------------------
  // Session Lifecycle Orchestration (Single Source of Truth for Popup & CLI)
  // -------------------------------------------------------------------------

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
      followPopups: wire.followPopups,
    });
  }

  async function onSessionTabDetached(session, reason) {
    const s = store.get(session);
    if (!s) return;
    if (debuggerMgr.hasAnyAttached(s.tabIds)) return;

    if (s.mode === "existing-tab") {
      clearPendingWindowOpensForSession(session);
      store.deleteSession(session);
      await store.persist();
      sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
      maybeApplyPendingUpdate();
    } else if (s.mode === "keep-open") {
      await orphanSessionGroup(session, reason).catch(() => {});
    } else if (s.mode === "temp-group") {
      s.deferredClose = true;
      await store.persist();
      scheduler.sync();
      schedulePopupPush();
    }
  }

  async function resolveTargetWindowId(session, explicitWindowId) {
    const parsedExplicit = parseOptionalFiniteNumber(explicitWindowId);
    if (parsedExplicit !== null) return parsedExplicit;

    if (session) {
      const s = store.get(session);
      if (s) {
        // 1. Prefer existing live group window for this session (supports cross-window drag).
        const preferredWid = store.getPreferredWindowId(session);
        if (preferredWid !== undefined) {
          const gid = s.groupIdsByWindow.get(preferredWid);
          if (gid !== undefined && typeof chromeApi.tabGroups?.get === "function") {
            try {
              const g = await chromeApi.tabGroups.get(gid);
              if (g && Number.isFinite(g.windowId)) {
                if (g.windowId !== preferredWid) {
                  store.updateGroupWindow(gid, g.windowId);
                }
                return g.windowId;
              }
            } catch {}
          } else {
            return preferredWid;
          }
        }
        // 2. Fallback to the last live tab belonging to this session.
        const candidateTabs = [...new Set([...s.tabIds, ...store.collectOwnedTabs(session)])];
        for (let i = candidateTabs.length - 1; i >= 0; i--) {
          try {
            const t = await chromeApi.tabs.get(candidateTabs[i]);
            if (t && Number.isFinite(t.windowId)) return t.windowId;
          } catch {}
        }
      }
    }

    // 3. Fallback to a normal browser window (never a popup/PWA window).
    if (typeof chromeApi.windows?.getLastFocused === "function") {
      try {
        const win = await chromeApi.windows.getLastFocused({ windowTypes: ["normal"] });
        if (win && Number.isFinite(win.id) && (!win.type || win.type === "normal")) {
          return win.id;
        }
      } catch {}
    }
    if (typeof chromeApi.windows?.getAll === "function") {
      try {
        const wins = await chromeApi.windows.getAll({ windowTypes: ["normal"] });
        if (Array.isArray(wins) && wins.length > 0) {
          const normalWins = wins.filter((w) => w && Number.isFinite(w.id) && (!w.type || w.type === "normal"));
          const focused = normalWins.find((w) => w.focused);
          if (focused) return focused.id;
          if (normalWins.length > 0) return normalWins[0].id;
        }
      } catch {}
    }
    return undefined;
  }

  async function moveTabIntoSessionGroup(tabId, sessionName, color) {
    if (!sessionName) return null;
    const s = store.get(sessionName);
    const safeColor = GROUP_COLORS.has(color) ? color : GROUP_COLORS.has(s?.color) ? s.color : "blue";
    return await store.enqueue(sessionName, async () => {
      const tab = await chromeApi.tabs.get(tabId);
      let groupId = store.getGroupForWindow(sessionName, tab.windowId);

      if (groupId !== undefined) {
        try {
          const g = await chromeApi.tabGroups.get(groupId);
          if (!g || g.windowId !== tab.windowId) groupId = undefined;
        } catch {
          groupId = undefined;
        }
      }

      if (groupId === undefined) {
        groupId = await retryOnTabDrag(
          () => chromeApi.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } }),
          setTimeoutFn
        );
        await retryOnTabDrag(
          () => chromeApi.tabGroups.update(groupId, { title: sessionName, color: safeColor }),
          setTimeoutFn
        );
      } else {
        await retryOnTabDrag(() => chromeApi.tabs.group({ groupId, tabIds: [tabId] }), setTimeoutFn);
        await retryOnTabDrag(
          () => chromeApi.tabGroups.update(groupId, { title: sessionName, color: safeColor }),
          setTimeoutFn
        );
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

      // Close ONLY tabs owned by this session (never personal user tabs manually dragged into the group
      // and never any tab marked immutable in protectedTabIds).
      const toClose = [...store.collectOwnedTabs(session)].filter(
        (tid) => !s?.protectedTabIds?.has(tid) && !store.isProtectedTab(tid)
      );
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
        clearPendingWindowOpensForSession(session);
        store.deleteSession(session);
      }
      await store.persist();
      sendToHost({ type: "session.closed", session, reason, closedTabs: closed });
      maybeApplyPendingUpdate();
      return { closed };
    });
  }

  async function orphanSessionGroup(session, reason = "orphaned") {
    if (!session) return { ok: true };
    return await store.enqueue(session, async () => {
      const s = store.get(session);
      for (const gid of store.getAllGroupIds(session)) {
        await retryOnTabDrag(() => chromeApi.tabGroups.update(gid, { color: "grey" }), setTimeoutFn).catch(() => {});
      }
      const tabIds = new Set([...store.collectOwnedTabs(session), ...(s ? s.tabIds : [])]);
      for (const tid of tabIds) {
        if (debuggerMgr.has(tid) || debuggerMgr.isInflight(tid) || debuggerMgr.isRecovering(tid)) {
          await debuggerMgr.detach(tid, reason, { notifyHost: true, syncSession: false });
        }
      }
      clearPendingWindowOpensForSession(session);
      store.deleteSession(session);
      await store.persist();
      sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
      maybeApplyPendingUpdate();
      return { ok: true };
    });
  }

  async function deliverSessionTabs(session, reason = "deliverable") {
    const sname = String(session || "").trim();
    if (!sname) throw new Error("session required");
    return await store.enqueue(sname, async () => {
      const s = store.get(sname);
      const tabIds = new Set([
        ...store.collectOwnedTabs(sname),
        ...(s ? s.tabIds : []),
        ...(s?.protectedTabIds || []),
        ...(s?.spawnedPopupTabIds || []),
      ]);
      for (const [tid, att] of debuggerMgr.attached.entries()) {
        if (att.session === sname || `tab-${tid}` === sname) tabIds.add(tid);
      }

      for (const tid of tabIds) {
        if (debuggerMgr.has(tid) || debuggerMgr.isInflight(tid) || debuggerMgr.isRecovering(tid)) {
          await debuggerMgr.detach(tid, reason, { notifyHost: true, syncSession: false });
        }
      }

      // Ungroup only session-owned tabs (never ungroup a user's personal tab group on existing-tab sessions).
      const groupedIds = [];
      if (s?.mode !== "existing-tab") {
        for (const tid of tabIds) {
          try {
            const t = await chromeApi.tabs.get(tid);
            if (
              t &&
              t.groupId !== undefined &&
              t.groupId >= 0 &&
              (store.ownerOfTab(tid) === sname || store.sessionOfGroup(t.groupId) === sname)
            ) {
              groupedIds.push(tid);
            }
          } catch {}
        }
      }

      const ungroupedTabs = [];
      if (groupedIds.length > 0 && typeof chromeApi.tabs?.ungroup === "function") {
        try {
          await retryOnTabDrag(() => chromeApi.tabs.ungroup(groupedIds), setTimeoutFn);
          ungroupedTabs.push(...groupedIds);
        } catch {
          for (const tid of groupedIds) {
            try {
              await retryOnTabDrag(() => chromeApi.tabs.ungroup([tid]), setTimeoutFn);
              ungroupedTabs.push(tid);
            } catch {}
          }
        }
      }

      clearPendingWindowOpensForSession(sname);
      store.deleteSession(sname);
      await store.persist();
      schedulePopupPush();
      sendToHost({ type: "session.closed", session: sname, reason, closedTabs: [] });
      maybeApplyPendingUpdate();
      return { ok: true, ungroupedTabs };
    });
  }

  async function keepSession(session, { ttlMs, reason = "user_keep", orphanIfDetached = false } = {}) {
    const sname = String(session || "").trim();
    if (!sname) return null;
    const s = store.get(sname);
    if (!s) return null;

    if (s.mode === "existing-tab") {
      const parsedTtl = parseOptionalFiniteNumber(ttlMs);
      if (parsedTtl !== null) {
        s.ttlMs = Math.max(0, parsedTtl);
        store.recomputeExpiry(s, now(), { resetFromNow: true });
        await store.persist();
        scheduler.sync();
        schedulePopupPush();
        sendSessionUpdated(store.toWireRecord(s));
      }
      return { ok: true, session: store.toWireRecord(s) };
    }

    if (orphanIfDetached && (!debuggerMgr.hasAnyAttached(s.tabIds) || s.deferredClose)) {
      await orphanSessionGroup(sname, reason);
      return { ok: true, preserved: true };
    }

    const nowTs = now();
    s.mode = "keep-open";
    s.userKept = true;
    s.deferredClose = false;
    const parsedTtl = parseOptionalFiniteNumber(ttlMs);
    if (parsedTtl !== null) {
      s.ttlMs = Math.max(0, parsedTtl);
      store.recomputeExpiry(s, nowTs, { resetFromNow: true });
    } else if (s.ttlMs > 0) {
      s.ttlMs = Math.max(s.ttlMs, DEFAULT_KEEP_TTL_MS);
      store.recomputeExpiry(s, nowTs);
    }
    await store.persist();
    scheduler.sync();
    schedulePopupPush();
    const wire = store.toWireRecord(s);
    sendSessionUpdated(wire);
    return { ok: true, session: wire };
  }

  async function extendSession(session, { deltaMs } = {}) {
    const sname = String(session || "").trim();
    if (!sname) return null;
    const s = store.get(sname);
    if (!s) return null;
    const deltaRaw = parseOptionalFiniteNumber(deltaMs);
    const effDelta = deltaRaw !== null ? deltaRaw : EXTEND_STEP_MS;
    const nowTs = now();
    const base = Number.isFinite(s.expiresAt) && s.expiresAt > nowTs ? s.expiresAt : nowTs;
    s.expiresAt = base + Math.max(60_000, effDelta);
    s.userExtendedUntil = s.expiresAt;
    if (s.ttlMs <= 0) s.ttlMs = defaultTtlForMode(s.mode);
    await store.persist();
    scheduler.sync();
    schedulePopupPush();
    const wire = store.toWireRecord(s);
    sendSessionUpdated(wire);
    return { ok: true, expiresAt: s.expiresAt, session: wire };
  }

  async function resumeSessionGroup(params = {}) {
    const sname = String(params.session || "").trim();
    if (!sname) throw new Error("session required");
    return await store.enqueue(sname, async () => {
      if (typeof chromeApi.tabGroups?.query !== "function") {
        return { ok: true, resumed: false, matchCount: 0 };
      }
      const queried = await chromeApi.tabGroups.query({ title: sname, color: "grey" }).catch(() => []);
      const candidates = (Array.isArray(queried) ? queried : []).filter(
        (g) => g && g.title === sname && g.color === "grey" && !store.sessionOfGroup(g.id)
      );
      if (candidates.length !== 1) {
        return { ok: true, resumed: false, matchCount: candidates.length };
      }

      const grp = candidates[0];
      const groupId = grp.id;
      const queriedTabs = await chromeApi.tabs.query({ groupId }).catch(() => []);
      const groupTabs = (Array.isArray(queriedTabs) ? queriedTabs : [])
        .filter((t) => t && t.groupId === groupId && Number.isFinite(t.id))
        .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0) || a.id - b.id);
      if (groupTabs.length === 0) {
        return { ok: true, resumed: false, matchCount: 0 };
      }

      const requestedColor = String(params.color || "").trim().toLowerCase();
      const safeColor = GROUP_COLORS.has(requestedColor) && requestedColor !== "grey" ? requestedColor : "blue";
      const requestedMode = normalizeMode(params.mode, params.closeOnDisconnect === true ? "temp-group" : "keep-open");
      const effMode = requestedMode === "existing-tab" ? "keep-open" : requestedMode;

      await retryOnTabDrag(
        () => chromeApi.tabGroups.update(groupId, { color: safeColor, title: sname }),
        setTimeoutFn
      );

      const tabIds = groupTabs.map((t) => t.id);
      store.upsert({
        session: sname,
        mode: effMode,
        color: safeColor,
        tabGroup: true,
        background: params.background,
        ttlMs: params.ttlMs,
        label: params.label,
        agent: params.agent,
        subagent: params.subagent,
        conversationId: params.conversationId,
        rootConversationId: params.rootConversationId,
        workspace: params.workspace,
        cwd: params.cwd,
        tabIds,
      });
      for (const tid of tabIds) {
        store.markOwnedTab(tid, sname);
      }
      const winId = Number.isFinite(grp.windowId) ? grp.windowId : groupTabs[0].windowId;
      store.registerGroup(sname, winId, groupId, safeColor);
      await store.persist();
      schedulePopupPush();
      const wire = store.toWireRecord(store.get(sname));
      return {
        ok: true,
        resumed: true,
        groupId,
        tabId: tabIds[0],
        tabIds,
        session: wire,
      };
    });
  }

  async function detachSessionOnly(session, reason = "detached") {
    if (!session) return { ok: true };
    return await store.enqueue(session, async () => {
      const s = store.get(session);
      const tabIds = new Set([
        ...(s ? s.tabIds : []),
        ...(s?.protectedTabIds || []),
        ...(s?.spawnedPopupTabIds || []),
      ]);
      for (const [tid, att] of debuggerMgr.attached.entries()) {
        if (att.session === session || `tab-${tid}` === session) tabIds.add(tid);
      }
      if (s?.mode === "temp-group") {
        // Mark deferred before detaching so any concurrent onClientDisconnected honors deferral.
        s.deferredClose = true;
      }
      for (const tid of tabIds) {
        if (debuggerMgr.has(tid) || debuggerMgr.isInflight(tid) || debuggerMgr.isRecovering(tid)) {
          await debuggerMgr.detach(tid, reason, { notifyHost: true, syncSession: false });
        }
      }
      if (s?.mode === "keep-open") {
        // Turn group grey and drop ownership without re-entering session queue.
        for (const gid of store.getAllGroupIds(session)) {
          await retryOnTabDrag(() => chromeApi.tabGroups.update(gid, { color: "grey" }), setTimeoutFn).catch(() => {});
        }
        clearPendingWindowOpensForSession(session);
        store.deleteSession(session);
        await store.persist();
        sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
        maybeApplyPendingUpdate();
      } else if (s?.mode === "temp-group") {
        s.deferredClose = true;
        await store.persist();
        scheduler.sync();
        schedulePopupPush();
      } else {
        clearPendingWindowOpensForSession(session);
        store.deleteSession(session);
        await store.persist();
        sendToHost({ type: "session.closed", session, reason, closedTabs: [] });
        maybeApplyPendingUpdate();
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
    if (!forceClose && (s.deferredClose || s.userExtendedUntil > now())) {
      await detachSessionOnly(session, "deferred_ttl");
      return { action: "deferred", closed: [] };
    }
    const res = await closeSessionTabs(session, "client_disconnected");
    return { action: "closed", closed: res.closed || [] };
  }

  async function detachAllDebuggers(reason = "detached_all", { preserveKeepOpen = false } = {}) {
    pendingWindowOpens.length = 0;
    // Pre-mark deferredClose BEFORE notifying host of cdp.detached so any immediate
    // session.onClientDisconnected callback defers closing temp-group tabs instead of racing.
    let changed = false;
    for (const s of store.sessions.values()) {
      if (s.mode === "temp-group" || (s.mode === "keep-open" && preserveKeepOpen)) {
        if (!s.deferredClose) {
          s.deferredClose = true;
          changed = true;
        }
      }
    }

    const tabIdSet = new Set([
      ...debuggerMgr.attached.keys(),
      ...debuggerMgr._inflight.keys(),
      ...debuggerMgr._recovering.keys(),
    ]);
    const tabIds = [...tabIdSet];
    await Promise.all(
      tabIds.map((tid) => debuggerMgr.detach(tid, reason, { notifyHost: true, syncSession: false }))
    );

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
    maybeApplyPendingUpdate();
  }

  async function focusTabAndWindow(tabId) {
    const id = Number(tabId);
    if (!Number.isFinite(id)) throw new Error("invalid tabId");
    const tab = await chromeApi.tabs.update(id, { active: true });
    if (tab?.windowId !== undefined) {
      await chromeApi.windows?.update?.(tab.windowId, { focused: true }).catch(() => {});
    }
    return { tabId: id, windowId: tab?.windowId };
  }

  // -------------------------------------------------------------------------
  // Native Messaging Transport
  // -------------------------------------------------------------------------

  function ensureReconnectAlarm() {
    if (disposed || reconnectAlarmActive || paused || isHostMissing()) return;
    try {
      chromeApi.alarms?.create(ALARM_RECONNECT, { periodInMinutes: 0.5 });
      reconnectAlarmActive = true;
    } catch {}
  }

  function clearReconnectAlarm() {
    reconnectAlarmActive = false;
    chromeApi.alarms?.clear(ALARM_RECONNECT)?.catch?.(() => {});
  }

  function scheduleReconnect() {
    if (disposed) return;
    if (paused || isHostMissing()) {
      clearReconnectAlarm();
      return;
    }
    // Always keep a persistent 30s MV3 alarm fallback so SW suspension or fast-backoff exhaustion
    // never permanently stops reconnecting to the local host.
    ensureReconnectAlarm();
    if (reconnectTimer) return;
    if (reconnectAttempts >= MAX_TRANSIENT_RECONNECTS) return;
    const delay = reconnectDelayMs;
    reconnectAttempts += 1;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15000);
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      if (!disposed) void connectHost();
    }, delay);
  }

  function disconnectHost() {
    if (reconnectTimer) {
      clearTimeoutFn(reconnectTimer);
      reconnectTimer = null;
    }
    if (paused) {
      clearReconnectAlarm();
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

  function connectHost() {
    if (disposed || paused || port) return Promise.resolve();
    if (_connectPromise) return _connectPromise;
    _connectPromise = _doConnectHost().finally(() => {
      _connectPromise = null;
    });
    return _connectPromise;
  }

  async function _doConnectHost() {
    if (disposed || paused || port) return;
    let p = null;
    try {
      if (!probeNonce) {
        probeNonce = randomUuid();
        await chromeApi.storage.local.set({ [STORAGE_KEY_PROBE]: probeNonce }).catch(() => {});
      }
      if (disposed || paused || port) return;

      p = chromeApi.runtime.connectNative(HOST_NAME);
      port = p;
      connectionState = "connecting";
      lastError = "";
      setGlobalBadge();
      schedulePopupPush();

      p.onMessage.addListener((msg) => {
        if (disposed || port !== p) return;
        reconnectDelayMs = 1000;
        reconnectAttempts = 0;
        if (connectionState !== "connected") {
          connectionState = "connected";
          clearReconnectAlarm();
          setGlobalBadge();
          schedulePopupPush();
        }
        void handleHostMessage(msg);
      });

      p.onDisconnect.addListener(() => {
        if (disposed) return;
        const errMsg = chromeApi.runtime.lastError?.message || "";
        if (port === p) {
          port = null;
          incomingChunks.clear();
          if (errMsg) lastError = errMsg;
          const missing = isHostMissingError(errMsg);
          connectionState = paused ? "paused" : missing ? "host_missing" : "disconnected";
          setGlobalBadge();
          schedulePopupPush();
          if (missing || paused) clearReconnectAlarm();
          // Transient host disconnect preserves keep-open tab groups so reconnect doesn't destroy them.
          void detachAllDebuggers("host_disconnected", { preserveKeepOpen: !missing && !paused });
          if (!missing && !paused) scheduleReconnect();
        }
      });

      const sessions = await store.buildSnapshot(null, debuggerMgr.attached);
      // Guard against port disconnect/replacement while awaiting buildSnapshot().
      if (disposed || port !== p || paused) return;
      sendToHost({
        type: "hello",
        extVersion: chromeApi.runtime.getManifest().version,
        instanceId,
        probeNonce,
        binding,
        paused,
        downloadsPermission,
        sessions,
        userAgent: nav.userAgent || "",
      });
    } catch (err) {
      if (!p || port === p) {
        port = null;
      }
      incomingChunks.clear();
      lastError = err?.message || String(err);
      connectionState = isHostMissingError(lastError) ? "host_missing" : "disconnected";
      setGlobalBadge();
      schedulePopupPush();
      if (isHostMissing() || paused) clearReconnectAlarm();
      else scheduleReconnect();
    }
  }

  async function handleHostMessage(rawMsg) {
    if (disposed || !rawMsg || typeof rawMsg !== "object") return;
    if (!booted) await ensureBooted();
    if (disposed) return;

    let msg = rawMsg;
    if (msg.type === "chunk") {
      msg = incomingChunks.push(msg);
      if (!msg) return;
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
      if (!sendToHost({ type: "res", id, ok: true, result: result ?? {} }) && port) {
        const detail = lastError ? `: ${lastError}` : "";
        sendToHost({
          type: "res",
          id,
          ok: false,
          error: { message: `response exceeded Native Messaging size limit${detail}` },
        });
      }
    } catch (err) {
      if (!sendToHost({ type: "res", id, ok: false, error: parseCdpError(err) }) && port) {
        sendToHost({
          type: "res",
          id,
          ok: false,
          error: { message: "response exceeded Native Messaging size limit" },
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Host RPC Dispatcher
  // -------------------------------------------------------------------------

  async function dispatchRequest(method, params) {
    switch (method) {
      case "ping":
        return { ok: true, instanceId, binding, paused, downloadsPermission };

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
        if (record.mode !== "existing-tab" || !record.followPopups) {
          clearPendingWindowOpensForSession(record.session);
        }
        await store.persist();
        if (record.mode === "existing-tab" && record.followPopups === true) {
          await enablePageForAttachedSessionTabs(record.session);
        }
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
          label: typeof params.label === "string" ? params.label : undefined,
          background: typeof params.background === "boolean" ? params.background : undefined,
          followPopups: typeof params.followPopups === "boolean" ? params.followPopups : undefined,
        });
        if (!updated || updated.mode !== "existing-tab" || !updated.followPopups) {
          clearPendingWindowOpensForSession(session);
        }
        await store.persist();
        if (updated?.mode === "existing-tab" && updated.followPopups === true) {
          await enablePageForAttachedSessionTabs(session);
        }
        return { ok: true, updated: true, session: updated };
      }

      case "session.keep": {
        const session = String(params.session || "").trim();
        if (!session) throw new Error("session required");
        const res = await keepSession(session, { ttlMs: params.ttlMs, reason: "cli_keep", orphanIfDetached: false });
        if (!res) throw new Error(`session not found: ${session}`);
        return res;
      }

      case "session.extend": {
        const session = String(params.session || "").trim();
        if (!session) throw new Error("session required");
        const res = await extendSession(session, { deltaMs: params.deltaMs });
        if (!res) throw new Error(`session not found: ${session}`);
        return res;
      }

      case "session.deliverable": {
        return await deliverSessionTabs(params.session, params.reason || "deliverable");
      }

      case "session.resume": {
        return await resumeSessionGroup(params);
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
          chromeApi.tabs.query({}),
          chromeApi.tabGroups.query({}).catch(() => []),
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
        const session = params.session ? String(params.session).trim() : "";
        const hasAtomicMeta = Boolean(
          session &&
            (params.mode !== undefined ||
              typeof params.closeOnDisconnect === "boolean" ||
              params.ttlMs !== undefined ||
              params.label !== undefined ||
              params.background !== undefined ||
              params.agent !== undefined ||
              params.subagent !== undefined ||
              params.conversationId !== undefined ||
              params.rootConversationId !== undefined ||
              params.workspace !== undefined ||
              params.cwd !== undefined)
        );

        const createAndGroup = async () => {
          const createOpts = {
            url: params.url || "about:blank",
            active: Boolean(params.active),
          };
          const targetWindowId = await resolveTargetWindowId(session, params.windowId);
          if (targetWindowId !== undefined) {
            createOpts.windowId = targetWindowId;
          }

          let tab;
          const createMarker = { url: createOpts.url };
          _inflightInternalCreates.push(createMarker);
          try {
            tab = await chromeApi.tabs.create(createOpts);
          } catch (err) {
            const msg = String(err?.message || "");
            if (createOpts.windowId !== undefined && /no window with id/i.test(msg)) {
              const retryOpts = { url: createOpts.url, active: createOpts.active };
              try {
                tab = await chromeApi.tabs.create(retryOpts);
              } catch (err2) {
                if (!/no current window/i.test(String(err2?.message || ""))) throw err2;
                const win = await chromeApi.windows.create({ url: createOpts.url, focused: createOpts.active });
                tab = win?.tabs?.[0];
                if (!tab) throw err2;
              }
            } else if (/no current window/i.test(msg)) {
              const win = await chromeApi.windows.create({ url: createOpts.url, focused: createOpts.active });
              tab = win?.tabs?.[0];
              if (!tab) throw err;
            } else {
              throw err;
            }
          } finally {
            if (tab?.id !== undefined) recordInternalCreatedTab(tab.id);
            const idx = _inflightInternalCreates.indexOf(createMarker);
            if (idx >= 0) _inflightInternalCreates.splice(idx, 1);
          }

          let groupId = null;
          let sessionRecord = null;
          if (session) {
            if (hasAtomicMeta) {
              sessionRecord = store.upsert({
                session,
                tabId: tab.id,
                color: params.color,
                tabGroup: params.tabGroup,
                mode: params.mode,
                closeOnDisconnect: params.closeOnDisconnect,
                ttlMs: params.ttlMs,
                label: params.label,
                background: params.background,
                agent: params.agent,
                subagent: params.subagent,
                conversationId: params.conversationId,
                rootConversationId: params.rootConversationId,
                workspace: params.workspace,
                cwd: params.cwd,
              });
            }
            store.markOwnedTab(tab.id, session);
            await store.persist();
            if (params.tabGroup !== false) {
              const safeColor = GROUP_COLORS.has(params.color)
                ? params.color
                : store.get(session)?.color || "blue";
              let existingGid = store.getGroupForWindow(session, tab.windowId);
              if (existingGid !== undefined) {
                try {
                  const g = await chromeApi.tabGroups.get(existingGid);
                  if (!g || g.windowId !== tab.windowId) existingGid = undefined;
                } catch {
                  existingGid = undefined;
                }
              }
              try {
                if (existingGid === undefined) {
                  groupId = await retryOnTabDrag(
                    () => chromeApi.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } }),
                    setTimeoutFn
                  );
                  await retryOnTabDrag(
                    () => chromeApi.tabGroups.update(groupId, { title: session, color: safeColor }),
                    setTimeoutFn
                  );
                } else {
                  await retryOnTabDrag(
                    () => chromeApi.tabs.group({ groupId: existingGid, tabIds: [tab.id] }),
                    setTimeoutFn
                  );
                  await retryOnTabDrag(
                    () => chromeApi.tabGroups.update(existingGid, { title: session, color: safeColor }),
                    setTimeoutFn
                  );
                  groupId = existingGid;
                }
                store.registerGroup(session, tab.windowId, groupId, safeColor);
                await store.persist();
                if (hasAtomicMeta && store.get(session)) {
                  sessionRecord = store.toWireRecord(store.get(session));
                }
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
            ...(sessionRecord ? { session: sessionRecord } : {}),
          };
        };
        return session ? await store.enqueue(session, createAndGroup) : await createAndGroup();
      }

      case "cdp.attach":
        return await debuggerMgr.attach(params.tabId, {
          session: params.session || "",
          waitForCommit: Boolean(params.waitForCommit),
          attachTimeoutMs: parseOptionalFiniteNumber(params.attachTimeoutMs) ?? undefined,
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
        return await chromeApi.debugger.sendCommand(target, params.method, params.params || {});
      }

      case "downloads.cancel": {
        if (!downloadsPermission || typeof chromeApi.downloads?.cancel !== "function") {
          return {
            ok: false,
            supported: false,
            error: "optional 'downloads' permission not granted",
          };
        }
        const downloadId = Number(params.downloadId);
        if (!Number.isFinite(downloadId)) {
          throw new Error("valid downloadId required");
        }
        await chromeApi.downloads.cancel(downloadId);
        return { ok: true, supported: true };
      }

      case "downloads.query": {
        if (!downloadsPermission || typeof chromeApi.downloads?.search !== "function") {
          return {
            supported: false,
            downloads: [],
          };
        }
        const query = {};
        const parsedId = parseOptionalFiniteNumber(params.id);
        if (parsedId !== null) {
          query.id = parsedId;
        } else {
          query.orderBy = ["-startTime"];
          const parsedLimit = parseOptionalFiniteNumber(params.limit);
          query.limit = parsedLimit !== null ? Math.max(1, Math.min(200, Math.floor(parsedLimit))) : 20;
        }
        const items = await chromeApi.downloads.search(query);
        const downloads = (Array.isArray(items) ? items : []).map(serializeDownloadItem).filter(Boolean);
        return { supported: true, downloads };
      }

      default:
        throw new Error(`unknown bridge method: ${method}`);
    }
  }

  // -------------------------------------------------------------------------
  // Popup State Snapshot, Push Port & Action Channel
  // -------------------------------------------------------------------------

  async function buildPopupState() {
    const allTabs = await chromeApi.tabs.query({}).catch(() => []);
    const sessions = await store.buildSnapshot(allTabs, debuggerMgr.attached);
    const managedTabIds = new Set();
    for (const s of sessions) {
      for (const tid of s.tabIds) managedTabIds.add(tid);
    }
    return {
      ok: true,
      version: chromeApi.runtime.getManifest().version,
      connectionState,
      connected: isConnected(),
      hostMissing: isHostMissing(),
      paused,
      downloadsPermission,
      lastError,
      instanceId,
      binding,
      openTabCount: allTabs.length,
      attachedCount: debuggerMgr.size,
      managedTabCount: managedTabIds.size,
      sessions,
      extensionId: chromeApi.runtime.id,
    };
  }

  async function pushPopupState() {
    if (disposed || popupPorts.size === 0) return;
    const state = await buildPopupState().catch((err) => ({ ok: false, error: err?.message || String(err) }));
    for (const p of [...popupPorts]) {
      try {
        p.postMessage({ type: "popup.state", state });
      } catch {
        popupPorts.delete(p);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Chrome Event Listeners (Bound cleanly on start(), removed on dispose())
  // -------------------------------------------------------------------------

  const onDebuggerEvent = (source, method, params) => {
    if (disposed || source.tabId === undefined) return;
    if (tabCloser.handleDebuggerEvent(source, method, params)) return;
    if (method === "Page.windowOpen") {
      recordPendingWindowOpen(source.tabId, params);
    }
    sendToHost({
      type: "cdp.event",
      tabId: source.tabId,
      cdpSessionId: source.sessionId || "",
      method,
      params,
    });
  };

  const onDebuggerDetach = (source, reason) => {
    if (disposed || source?.tabId === undefined) return;
    // Suppress side effects while TabCloser owns a tab teardown (prevents tempAttached spurious cdp.detached).
    if (tabCloser.closingTabs.has(Number(source.tabId))) return;
    debuggerMgr.handleExternalDetach(source.tabId, reason);
  };

  const onTabUpdated = (tabId, changeInfo) => {
    if (disposed || !changeInfo) return;
    if (changeInfo.url || changeInfo.status === "complete") {
      if (debuggerMgr.isAttached(tabId)) {
        setTabBadge(chromeApi, tabId, true);
      }
    }
  };

  const onTabActivated = (activeInfo) => {
    if (disposed || !activeInfo || activeInfo.windowId === undefined || activeInfo.tabId === undefined) return;
    focusGuard.onTabActivated(activeInfo.windowId, activeInfo.tabId);
  };

  const onWindowCreated = (win) => {
    if (disposed) return;
    focusGuard.onWindowCreated(win);
  };

  const onWindowFocusChanged = (windowId) => {
    if (disposed) return;
    focusGuard.onWindowFocusChanged(windowId);
  };

  const onWindowRemoved = (windowId) => {
    if (disposed) return;
    focusGuard.onWindowRemoved(windowId);
  };

  const onTabCreated = (tab) => {
    if (disposed) return;
    if (tab?.id !== undefined) {
      _removedTabIds.delete(Number(tab.id));
    }
    const handleCreated = () => {
      if (disposed) return;
      let owner = "";
      if (tab.openerTabId !== undefined) {
        owner = store.ownerOfTab(tab.openerTabId);
      }
      if (!owner && tab.groupId !== undefined && tab.groupId >= 0) {
        owner = store.sessionOfGroup(tab.groupId);
      }

      // Opt-in popup following for `existing-tab` sessions:
      // never group the popup tab and never add it to tabToOwnedSession or protectedTabIds.
      if (!owner && tab.openerTabId !== undefined) {
        const candidateName = store.findSessionForTab(tab.openerTabId);
        const candidate = candidateName ? store.get(candidateName) : null;
        if (candidate?.mode === "existing-tab" && candidate.followPopups === true) {
          consumePendingWindowOpen(tab, { openerTabId: tab.openerTabId });
          handleExistingTabPopup(candidate, tab, tab.openerTabId);
          return;
        }
      }

      // Chrome 159+ fallback: background `existing-tab` `window.open()` creates an ungrouped tab
      // without setting `tab.openerTabId` to the opener, while CDP `Page.windowOpen` fires on the opener.
      if (!owner && (tab.groupId === undefined || tab.groupId === -1) && pendingWindowOpens.length > 0) {
        const matched = consumePendingWindowOpen(tab);
        if (matched) {
          const candidate = store.get(matched.session);
          if (candidate?.mode === "existing-tab" && candidate.followPopups === true) {
            handleExistingTabPopup(candidate, tab, matched.openerTabId);
            return;
          }
        }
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
  };

  const onTabRemoved = (tabId) => {
    if (disposed) return;
    // Record synchronously before any async boot so spurious target_closed recovery never races a real close.
    recordRemovedTab(tabId);
    debuggerMgr.cancelRecovery(tabId);
    const handleRemoved = () => {
      if (disposed) return;
      tabCloser.notifyTabRemoved(tabId);
      debuggerMgr.clearTabSilently(tabId);
      focusGuard.onTabRemoved(tabId);
      const emptied = store.removeTab(tabId);
      for (const sname of emptied) {
        clearPendingWindowOpensForSession(sname);
        sendToHost({ type: "session.closed", session: sname, reason: "tab_removed", closedTabs: [] });
      }
      sendToHost({ type: "tab.removed", tabId });
      maybeApplyPendingUpdate();
    };

    if (booted) {
      handleRemoved();
    } else {
      void ensureBooted().then(handleRemoved).catch(() => {});
    }
  };

  const onTabGroupRemoved = (group) => {
    if (disposed || !group || group.id === undefined) return;
    const groupId = Number(group.id);
    const handleGroupRemoved = () => {
      if (disposed) return;
      const sname = store.sessionOfGroup(groupId);
      if (!sname) return;
      void store
        .enqueue(sname, async () => {
          if (disposed) return;
          // Chrome emits tabGroups.onRemoved during cross-window group drag while the group
          // actually remains alive in its new window. Preserve it if chrome.tabGroups.get finds it.
          let liveGroup = null;
          if (typeof chromeApi.tabGroups?.get === "function") {
            try {
              liveGroup = await chromeApi.tabGroups.get(groupId);
            } catch {
              liveGroup = null;
            }
          }
          if (liveGroup && liveGroup.id === groupId && Number.isFinite(liveGroup.windowId)) {
            if (store.updateGroupWindow(groupId, liveGroup.windowId)) {
              await store.persist();
            }
            return;
          }
          if (store.unregisterGroup(groupId)) {
            store.schedulePersist();
          }
        })
        .catch(() => {});
    };
    if (booted) handleGroupRemoved();
    else void ensureBooted().then(handleGroupRemoved).catch(() => {});
  };

  const onAlarm = (alarm) => {
    if (disposed) return;
    if (alarm?.name === ALARM_SWEEP || alarm?.name === ALARM_NEXT) {
      void ensureBooted().then(() => {
        if (!disposed) return scheduler.sweep();
      });
    } else if (alarm?.name === ALARM_RECONNECT) {
      void ensureBooted().then(() => {
        if (disposed) return;
        if (paused || isHostMissing() || connectionState === "connected") {
          clearReconnectAlarm();
          return;
        }
        if (!port) {
          void connectHost();
        }
      });
    }
  };

  const onPermAdded = (perms) => {
    if (disposed) return;
    if (Array.isArray(perms?.permissions) && perms.permissions.includes("downloads")) {
      applyDownloadsPermission(true, { notifyHost: true });
    }
  };

  const onPermRemoved = (perms) => {
    if (disposed) return;
    if (Array.isArray(perms?.permissions) && perms.permissions.includes("downloads")) {
      applyDownloadsPermission(false, { notifyHost: true });
    }
  };

  const onUpdateAvailable = () => {
    if (disposed) return;
    pendingUpdate = true;
    maybeApplyPendingUpdate();
  };

  const onRuntimeConnect = (p) => {
    if (disposed || p?.name !== "popup") return;
    popupPorts.add(p);
    p.onDisconnect.addListener(() => popupPorts.delete(p));
    void ensureBooted().then(() => {
      if (!disposed) return pushPopupState();
    });
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (disposed) return false;
    if (sender?.id && sender.id !== chromeApi.runtime.id) return false;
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
          const res = await keepSession(msg.session, { reason: "user_keep", orphanIfDetached: true });
          return res || { ok: false, error: "session not found" };
        }

        case "popup.extendSession": {
          const res = await extendSession(msg.session, { deltaMs: msg.deltaMs });
          return res || { ok: false, error: "session not found" };
        }

        case "popup.detachSession": {
          const session = String(msg.session || "");
          if (!session) return { ok: false, error: "session required" };
          await detachSessionOnly(session, "user_detach");
          return { ok: true };
        }

        case "popup.dismissSession": {
          const session = String(msg.session || "");
          if (!session) return { ok: false, error: "session required" };
          return await deliverSessionTabs(session, "user_dismiss");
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
          clearReconnectAlarm();
          await chromeApi.storage.local.set({ [STORAGE_KEY_PAUSED]: false }).catch(() => {});
          disconnectHost();
          if (_connectPromise) await _connectPromise.catch(() => {});
          await connectHost();
          return { ok: true, connected: isConnected(), connectionState, hostMissing: isHostMissing() };
        }

        case "popup.setPaused":
          paused = Boolean(msg.paused);
          await chromeApi.storage.local.set({ [STORAGE_KEY_PAUSED]: paused });
          if (paused) {
            clearReconnectAlarm();
            await detachAllDebuggers("user_pause");
            disconnectHost();
          } else {
            lastError = "";
            reconnectDelayMs = 1000;
            reconnectAttempts = 0;
            await connectHost();
          }
          return { ok: true, paused, connected: isConnected(), connectionState, hostMissing: isHostMissing() };

        case "popup.detachAll":
          await detachAllDebuggers("user_detach_all");
          return { ok: true };

        case "popup.syncPermissions": {
          const granted = await checkDownloadsPermission();
          applyDownloadsPermission(granted, { notifyHost: true });
          return { ok: true, downloadsPermission };
        }

        default:
          return { ok: false, error: "unknown popup message" };
      }
    })().then(sendResponse, (err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  };

  const onStartup = () => {
    if (!disposed) void ensureBooted();
  };

  const onInstalled = () => {
    if (!disposed) void ensureBooted();
  };

  // -------------------------------------------------------------------------
  // Idempotent Boot & Lifecycle Control
  // -------------------------------------------------------------------------

  async function restoreState() {
    try {
      const local = await chromeApi.storage.local.get([STORAGE_KEY_INSTANCE, STORAGE_KEY_PAUSED]);
      instanceId = local[STORAGE_KEY_INSTANCE] || randomUuid();
      paused = Boolean(local[STORAGE_KEY_PAUSED]);
    } catch {
      instanceId = instanceId || randomUuid();
    }
    probeNonce = randomUuid();
    await chromeApi.storage.local
      .set({
        [STORAGE_KEY_INSTANCE]: instanceId,
        [STORAGE_KEY_PROBE]: probeNonce,
      })
      .catch(() => {});

    if (paused) {
      clearReconnectAlarm();
    }
    const hasDownloads = await checkDownloadsPermission();
    applyDownloadsPermission(hasDownloads, { notifyHost: false });

    const [openTabs, openWindows] = await Promise.all([
      chromeApi.tabs.query({}).catch(() => []),
      typeof chromeApi.windows?.getAll === "function" ? chromeApi.windows.getAll({}).catch(() => []) : [],
    ]);
    focusGuard.seedFromTabs(openTabs, openWindows);
    await store.restore(openTabs);
    await sweepOrphanDebuggers();
    scheduler.sync();
    booted = true;
  }

  function ensureBooted() {
    if (disposed) return Promise.resolve();
    if (booted) return Promise.resolve();
    if (!bootPromise) {
      bootPromise = (async () => {
        await restoreState();
        if (disposed) return;
        await scheduler.sweep();
        if (disposed) return;
        if (!paused) await connectHost();
        setGlobalBadge();
        maybeApplyPendingUpdate();
      })().catch((err) => {
        bootPromise = null;
        throw err;
      });
    }
    return bootPromise;
  }

  function start() {
    if (started || disposed) return runtime;
    started = true;
    // Register all Chrome event listeners synchronously in the first turn (MV3 requirement).
    chromeApi.debugger?.onEvent?.addListener?.(onDebuggerEvent);
    chromeApi.debugger?.onDetach?.addListener?.(onDebuggerDetach);
    chromeApi.tabs?.onUpdated?.addListener?.(onTabUpdated);
    chromeApi.tabs?.onActivated?.addListener?.(onTabActivated);
    chromeApi.tabs?.onCreated?.addListener?.(onTabCreated);
    chromeApi.tabs?.onRemoved?.addListener?.(onTabRemoved);
    chromeApi.tabGroups?.onRemoved?.addListener?.(onTabGroupRemoved);
    chromeApi.windows?.onCreated?.addListener?.(onWindowCreated);
    chromeApi.windows?.onFocusChanged?.addListener?.(onWindowFocusChanged);
    chromeApi.windows?.onRemoved?.addListener?.(onWindowRemoved);
    chromeApi.alarms?.onAlarm?.addListener?.(onAlarm);
    chromeApi.permissions?.onAdded?.addListener?.(onPermAdded);
    chromeApi.permissions?.onRemoved?.addListener?.(onPermRemoved);
    chromeApi.runtime?.onUpdateAvailable?.addListener?.(onUpdateAvailable);
    chromeApi.runtime?.onConnect?.addListener?.(onRuntimeConnect);
    chromeApi.runtime?.onMessage?.addListener?.(onRuntimeMessage);
    chromeApi.runtime?.onStartup?.addListener?.(onStartup);
    chromeApi.runtime?.onInstalled?.addListener?.(onInstalled);

    void ensureBooted();
    return runtime;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;

    chromeApi.debugger?.onEvent?.removeListener?.(onDebuggerEvent);
    chromeApi.debugger?.onDetach?.removeListener?.(onDebuggerDetach);
    chromeApi.tabs?.onUpdated?.removeListener?.(onTabUpdated);
    chromeApi.tabs?.onActivated?.removeListener?.(onTabActivated);
    chromeApi.tabs?.onCreated?.removeListener?.(onTabCreated);
    chromeApi.tabs?.onRemoved?.removeListener?.(onTabRemoved);
    chromeApi.tabGroups?.onRemoved?.removeListener?.(onTabGroupRemoved);
    chromeApi.windows?.onCreated?.removeListener?.(onWindowCreated);
    chromeApi.windows?.onFocusChanged?.removeListener?.(onWindowFocusChanged);
    chromeApi.windows?.onRemoved?.removeListener?.(onWindowRemoved);
    chromeApi.alarms?.onAlarm?.removeListener?.(onAlarm);
    chromeApi.permissions?.onAdded?.removeListener?.(onPermAdded);
    chromeApi.permissions?.onRemoved?.removeListener?.(onPermRemoved);
    chromeApi.runtime?.onUpdateAvailable?.removeListener?.(onUpdateAvailable);
    chromeApi.runtime?.onConnect?.removeListener?.(onRuntimeConnect);
    chromeApi.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    chromeApi.runtime?.onStartup?.removeListener?.(onStartup);
    chromeApi.runtime?.onInstalled?.removeListener?.(onInstalled);

    syncDownloadListeners();

    if (reconnectTimer) {
      clearTimeoutFn(reconnectTimer);
      reconnectTimer = null;
    }
    if (popupPushTimer) {
      clearTimeoutFn(popupPushTimer);
      popupPushTimer = null;
    }
    incomingChunks.clear();
    pendingWindowOpens.length = 0;
    _internalCreatedTabIds.clear();
    _inflightInternalCreates.length = 0;
    popupPorts.clear();

    if (port) {
      const p = port;
      port = null;
      try {
        p.disconnect();
      } catch {}
    }

    scheduler.dispose();
    store.dispose();
    debuggerMgr.dispose();
    tabCloser.dispose();
    focusGuard.dispose();
  }

  const runtime = {
    start,
    stop: dispose,
    dispose,
    ensureBooted,
    connectHost,
    disconnectHost,
    sweepOrphanDebuggers,
    dispatchRequest,
    handleHostMessage,
    buildPopupState,
    store,
    debuggerMgr,
    tabCloser,
    focusGuard,
    scheduler,
    incomingChunks,
    getState: () => ({
      booted,
      disposed,
      paused,
      connectionState,
      connected: isConnected(),
      hostMissing: isHostMissing(),
      downloadsPermission,
      pendingUpdate,
      binding,
      instanceId,
      probeNonce,
      lastError,
    }),
  };

  return runtime;
}
