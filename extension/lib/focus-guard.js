/**
 * extension/lib/focus-guard.js - Bounded Per-Window Tab & Standalone Popup Window Focus Guard.
 *
 * Prevents background agent sessions from stealing active tab focus OR OS window focus when
 * an agent-owned page triggers <a target="_blank"> or window.open(..., "width=...,height=..."),
 * while never fighting user-initiated tab or window switches.
 */

export class WindowFocusGuard {
  constructor({
    chromeApi,
    store,
    now = () => Date.now(),
    setTimeoutFn = globalThis.setTimeout,
    clearTimeoutFn = globalThis.clearTimeout,
  }) {
    this.chrome = chromeApi;
    this.store = store;
    this._now = now;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;

    // windowId -> number[] (MRU stack of user-facing active tabs, most recent last, max 8)
    this._mruByWindow = new Map();
    // popupTabId -> { restoreTabId, windowId, owner, expiresAt, restored, fallbackTimer }
    this._pending = new Map();
    // windowId -> { tabId, expiresAt } (recognizes our own synthetic tabs.update restores)
    this._expectedRestore = new Map();

    // Window-level focus MRU & popup-window guard
    // number[] (MRU stack of normal user windows, most recent last, max 8)
    this._windowMru = [];
    this._focusedWindowId = null;
    // windowId -> { type, prevWindowId, createdAt } (recently opened windows before tabs.onCreated fires)
    this._recentWindows = new Map();
    // windowIds confirmed to be background agent popup windows
    this._popupWindowIds = new Set();
    // popupWindowId -> { restoreWindowId, owner, expiresAt, restored, fallbackTimer }
    this._pendingPopupWindows = new Map();
    // { windowId, expiresAt } | null (recognizes our own synthetic windows.update focus restore)
    this._expectedWindowRestore = null;
  }

  dispose() {
    for (const g of this._pending.values()) {
      if (g.fallbackTimer) this._clearTimeout(g.fallbackTimer);
    }
    this._pending.clear();
    for (const g of this._pendingPopupWindows.values()) {
      if (g.fallbackTimer) this._clearTimeout(g.fallbackTimer);
    }
    this._pendingPopupWindows.clear();
  }

  seedFromTabs(openTabs, openWindows = []) {
    if (Array.isArray(openWindows)) {
      for (const w of openWindows) {
        if (!w || !Number.isFinite(w.id)) continue;
        if (!w.type || w.type === "normal") {
          this._pushWindowMru(w.id);
          if (w.focused) {
            this._focusedWindowId = w.id;
          }
        }
      }
      if (Number.isFinite(this._focusedWindowId)) {
        this._pushWindowMru(this._focusedWindowId);
      }
    }
    for (const t of openTabs) {
      if (t.active && t.windowId !== undefined && t.id !== undefined) {
        this._pushMru(t.windowId, t.id);
        if (!this._windowMru.includes(t.windowId) && !this._popupWindowIds.has(t.windowId)) {
          this._pushWindowMru(t.windowId);
        }
      }
    }
    if (this._focusedWindowId === null && this._windowMru.length > 0) {
      this._focusedWindowId = this._windowMru[this._windowMru.length - 1];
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

  _pushWindowMru(windowId) {
    if (!Number.isFinite(windowId) || windowId < 0) return;
    const idx = this._windowMru.indexOf(windowId);
    if (idx >= 0) this._windowMru.splice(idx, 1);
    this._windowMru.push(windowId);
    if (this._windowMru.length > 8) this._windowMru.shift();
  }

  _pruneExpired(nowTs = this._now()) {
    for (const [pid, g] of [...this._pending.entries()]) {
      if (nowTs > g.expiresAt) {
        if (g.fallbackTimer) this._clearTimeout(g.fallbackTimer);
        this._pending.delete(pid);
      }
    }
    for (const [wid, exp] of [...this._expectedRestore.entries()]) {
      if (nowTs > exp.expiresAt) this._expectedRestore.delete(wid);
    }
    for (const [wid, info] of [...this._recentWindows.entries()]) {
      if (nowTs - info.createdAt > 1500) this._recentWindows.delete(wid);
    }
    for (const [wid, g] of [...this._pendingPopupWindows.entries()]) {
      if (nowTs > g.expiresAt) {
        if (g.fallbackTimer) this._clearTimeout(g.fallbackTimer);
        this._pendingPopupWindows.delete(wid);
      }
    }
    if (this._expectedWindowRestore && nowTs > this._expectedWindowRestore.expiresAt) {
      this._expectedWindowRestore = null;
    }
  }

  _restoreFocusOnce(windowId, restoreTabId) {
    this._expectedRestore.set(windowId, { tabId: restoreTabId, expiresAt: this._now() + 500 });
    void this.chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
  }

  _restoreWindowFocusOnce(restoreWindowId) {
    if (!Number.isFinite(restoreWindowId)) return;
    if (typeof this.chrome.windows?.update !== "function") return;
    this._expectedWindowRestore = { windowId: restoreWindowId, expiresAt: this._now() + 500 };
    this._focusedWindowId = restoreWindowId;
    this._pushWindowMru(restoreWindowId);
    void this.chrome.windows.update(restoreWindowId, { focused: true }).catch(() => {});
  }

  onWindowCreated(win) {
    if (!win || !Number.isFinite(win.id)) return;
    const nowTs = this._now();
    this._pruneExpired(nowTs);
    const prevWindowId =
      Number.isFinite(this._focusedWindowId) &&
      this._focusedWindowId !== win.id &&
      !this._popupWindowIds.has(this._focusedWindowId)
        ? this._focusedWindowId
        : this._pickLastNormalWindow(win.id);
    this._recentWindows.set(win.id, {
      type: String(win.type || "normal"),
      prevWindowId,
      createdAt: nowTs,
    });
    if (win.type === "popup") {
      this._popupWindowIds.add(win.id);
    }
  }

  onWindowFocusChanged(windowId) {
    const wid = Number(windowId);
    if (!Number.isFinite(wid) || wid < 0) return;
    const nowTs = this._now();
    this._pruneExpired(nowTs);

    // Ignore our own synthetic focus restore bounce.
    if (
      this._expectedWindowRestore &&
      this._expectedWindowRestore.windowId === wid &&
      nowTs <= this._expectedWindowRestore.expiresAt
    ) {
      this._expectedWindowRestore = null;
      this._focusedWindowId = wid;
      this._pushWindowMru(wid);
      return;
    }

    const guard = this._pendingPopupWindows.get(wid);
    if (guard) {
      if (guard.fallbackTimer) this._clearTimeout(guard.fallbackTimer);
      this._pendingPopupWindows.delete(wid);
      if (!guard.restored && nowTs <= guard.expiresAt && guard.restoreWindowId !== wid) {
        guard.restored = true;
        this._restoreWindowFocusOnce(guard.restoreWindowId);
        return;
      }
    }

    // Track user-initiated window switch while a popup-window guard is pending (never revert manual click).
    if (!this._popupWindowIds.has(wid)) {
      const stack = this._mruByWindow.get(wid) || [];
      const activeTabInWin = stack.length > 0 ? stack[stack.length - 1] : null;
      const activeOwner = activeTabInWin !== null ? this._sessionOfTab(activeTabInWin) : "";
      for (const [pwid, g] of [...this._pendingPopupWindows.entries()]) {
        if (g.owner && activeOwner === g.owner) {
          if (g.fallbackTimer) this._clearTimeout(g.fallbackTimer);
          this._pendingPopupWindows.delete(pwid);
        } else if (g.restoreWindowId !== wid) {
          g.restoreWindowId = wid;
        }
      }
      this._pushWindowMru(wid);
    }

    this._focusedWindowId = wid;
  }

  _sessionOfTab(tabId) {
    if (typeof this.store.findSessionForTab === "function") {
      return this.store.findSessionForTab(tabId);
    }
    return this.store.ownerOfTab(tabId);
  }

  _pickLastNormalWindow(excludeWindowId) {
    for (let i = this._windowMru.length - 1; i >= 0; i--) {
      const wid = this._windowMru[i];
      if (wid === excludeWindowId) continue;
      if (this._popupWindowIds.has(wid)) continue;
      if (this._pendingPopupWindows.has(wid)) continue;
      return wid;
    }
    return null;
  }

  onTabActivated(windowId, tabId) {
    const nowTs = this._now();
    this._pruneExpired(nowTs);

    const expected = this._expectedRestore.get(windowId);
    if (expected && expected.tabId === tabId && nowTs <= expected.expiresAt) {
      this._expectedRestore.delete(windowId);
      this._pushMru(windowId, tabId);
      return;
    }

    const guard = this._pending.get(tabId);
    if (guard) {
      if (guard.fallbackTimer) this._clearTimeout(guard.fallbackTimer);
      this._pending.delete(tabId);
      if (
        !guard.restored &&
        guard.windowId === windowId &&
        nowTs <= guard.expiresAt &&
        guard.restoreTabId !== tabId
      ) {
        guard.restored = true;
        this._restoreFocusOnce(windowId, guard.restoreTabId);
        return;
      }
    }

    // Track manual user tab switches while a popup guard is pending (never revert a manual click),
    // including switches to a tab owned by a DIFFERENT session.
    const tabOwner = this._sessionOfTab(tabId);
    for (const [popupId, g] of [...this._pending.entries()]) {
      if (g.windowId !== windowId) continue;
      if (g.owner && tabOwner === g.owner) {
        if (g.fallbackTimer) this._clearTimeout(g.fallbackTimer);
        this._pending.delete(popupId);
      } else if (g.restoreTabId !== tabId) {
        g.restoreTabId = tabId;
      }
    }

    this._pushMru(windowId, tabId);
    if (!this._popupWindowIds.has(windowId)) {
      this._pushWindowMru(windowId);
      if (this._focusedWindowId === null) this._focusedWindowId = windowId;
    }
  }

  onBackgroundPopupCreated(tab, owner) {
    if (tab.windowId === undefined) return;
    const nowTs = this._now();
    this._pruneExpired(nowTs);

    const stack = this._mruByWindow.get(tab.windowId) || [];
    const topTabId = stack.length > 0 ? stack[stack.length - 1] : null;
    const alreadyActivatedPopup = topTabId === tab.id;

    // Standalone popup window case (e.g. window.open(url, "", "width=500,height=500")):
    // target window has no prior user tabs in _mruByWindow (or was just created as a new window).
    const recentWin = this._recentWindows.get(tab.windowId);
    const hasOtherTabsInWindow = stack.some((tid) => tid !== tab.id && !this._pending.has(tid));
    if (!hasOtherTabsInWindow) {
      this._handleBackgroundPopupWindow(tab, owner, recentWin, nowTs);
      return;
    }

    // If the user was actively viewing a tab owned by this session, never snap them away from its popup.
    if (!alreadyActivatedPopup && topTabId !== null && this._sessionOfTab(topTabId) === owner) {
      return;
    }

    // Find topmost tab in MRU stack that is not this popup, not pending, and not owned by this session.
    let restoreTabId = null;
    for (let i = stack.length - 1; i >= 0; i--) {
      const candidate = stack[i];
      if (candidate === tab.id) continue;
      if (this._pending.has(candidate)) continue;
      if (this._sessionOfTab(candidate) === owner) {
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
      expiresAt: nowTs + 500,
      restored: false,
      fallbackTimer: null,
    };
    if (tab.active) {
      // Fallback if Chrome already marked tab.active without emitting a subsequent onActivated.
      guard.fallbackTimer = this._setTimeout(() => {
        const cur = this._pending.get(tab.id);
        if (!cur || cur.restored) return;
        cur.restored = true;
        this._pending.delete(tab.id);
        if (this._now() <= cur.expiresAt) {
          this._restoreFocusOnce(cur.windowId, cur.restoreTabId);
        }
      }, 40);
    }
    this._pending.set(tab.id, guard);
  }

  _handleBackgroundPopupWindow(tab, owner, recentWin, nowTs) {
    const popupWindowId = tab.windowId;
    this._popupWindowIds.add(popupWindowId);

    const restoreWindowId =
      recentWin &&
      Number.isFinite(recentWin.prevWindowId) &&
      recentWin.prevWindowId !== popupWindowId &&
      !this._popupWindowIds.has(recentWin.prevWindowId)
        ? recentWin.prevWindowId
        : this._pickLastNormalWindow(popupWindowId);

    if (!Number.isFinite(restoreWindowId) || restoreWindowId === popupWindowId) return;

    // If the user was actively viewing a tab owned by this same session in the previous window,
    // do not snap OS window focus away from the popup they triggered.
    const prevStack = this._mruByWindow.get(restoreWindowId) || [];
    const prevActiveTab = prevStack.length > 0 ? prevStack[prevStack.length - 1] : null;
    if (prevActiveTab !== null && this._sessionOfTab(prevActiveTab) === owner) {
      return;
    }

    if (this._focusedWindowId === popupWindowId) {
      this._restoreWindowFocusOnce(restoreWindowId);
      return;
    }

    const guard = {
      restoreWindowId,
      owner,
      expiresAt: nowTs + 500,
      restored: false,
      fallbackTimer: null,
    };
    if (tab.active || recentWin?.type === "popup") {
      guard.fallbackTimer = this._setTimeout(() => {
        const cur = this._pendingPopupWindows.get(popupWindowId);
        if (!cur || cur.restored) return;
        cur.restored = true;
        this._pendingPopupWindows.delete(popupWindowId);
        if (this._now() <= cur.expiresAt) {
          this._restoreWindowFocusOnce(cur.restoreWindowId);
        }
      }, 40);
    }
    this._pendingPopupWindows.set(popupWindowId, guard);
  }

  onTabRemoved(tabId) {
    const g = this._pending.get(tabId);
    if (g) {
      if (g.fallbackTimer) this._clearTimeout(g.fallbackTimer);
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
    this._recentWindows.delete(windowId);
    this._popupWindowIds.delete(windowId);
    const wg = this._pendingPopupWindows.get(windowId);
    if (wg) {
      if (wg.fallbackTimer) this._clearTimeout(wg.fallbackTimer);
      this._pendingPopupWindows.delete(windowId);
    }
    const wIdx = this._windowMru.indexOf(windowId);
    if (wIdx >= 0) this._windowMru.splice(wIdx, 1);
    if (this._focusedWindowId === windowId) {
      this._focusedWindowId = this._windowMru.length > 0 ? this._windowMru[this._windowMru.length - 1] : null;
    }
    for (const [pid, g] of [...this._pending.entries()]) {
      if (g.windowId === windowId) {
        if (g.fallbackTimer) this._clearTimeout(g.fallbackTimer);
        this._pending.delete(pid);
      }
    }
  }
}
