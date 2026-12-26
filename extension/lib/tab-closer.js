/**
 * extension/lib/tab-closer.js - Unified beforeunload-Safe Tab Closure Primitive.
 */

import { isDebuggableUrl, retryOnTabDrag } from "./constants.js";

export class TabCloser {
  constructor({
    chromeApi,
    debuggerMgr,
    store,
    setTimeoutFn = globalThis.setTimeout,
    clearTimeoutFn = globalThis.clearTimeout,
  }) {
    this.chrome = chromeApi;
    this.debuggerMgr = debuggerMgr;
    this.store = store;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;
    this.closingTabs = new Set();
    // tabId -> Set<() => void> (notified immediately when chrome.tabs.onRemoved fires)
    this._removedWaiters = new Map();
    this._activeTimers = new Set();
  }

  _trackTimer(fn, ms) {
    const t = this._setTimeout(() => {
      this._activeTimers.delete(t);
      fn();
    }, ms);
    this._activeTimers.add(t);
    return t;
  }

  _untrackTimer(t) {
    if (!t) return;
    this._activeTimers.delete(t);
    this._clearTimeout(t);
  }

  dispose() {
    for (const t of [...this._activeTimers]) {
      this._clearTimeout(t);
    }
    this._activeTimers.clear();
    for (const set of this._removedWaiters.values()) {
      for (const fn of [...set]) {
        try {
          fn(false);
        } catch {}
      }
    }
    this._removedWaiters.clear();
  }

  notifyTabRemoved(tabId) {
    const id = Number(tabId);
    const set = this._removedWaiters.get(id);
    if (!set) return;
    this._removedWaiters.delete(id);
    for (const fn of set) fn(true);
  }

  handleDebuggerEvent(source, method, params) {
    if (
      source?.tabId !== undefined &&
      this.closingTabs.has(Number(source.tabId)) &&
      method === "Page.javascriptDialogOpening"
    ) {
      const target = source.sessionId
        ? { tabId: source.tabId, sessionId: source.sessionId }
        : { tabId: source.tabId };
      // Accept beforeunload (leave page) & alert; dismiss confirm/prompt safely during tab close.
      const accept = params?.type === "beforeunload" || params?.type === "alert";
      void this.chrome.debugger
        .sendCommand(target, "Page.handleJavaScriptDialog", { accept })
        .catch(() => {});
      return true;
    }
    return false;
  }

  _waitUntilRemoved(tabId, maxMs) {
    const id = Number(tabId);
    return new Promise((resolve) => {
      let timer = null;
      let settled = false;
      const done = (removed) => {
        if (settled) return;
        settled = true;
        if (timer) {
          this._untrackTimer(timer);
          timer = null;
        }
        const set = this._removedWaiters.get(id);
        if (set) {
          set.delete(onRemoved);
          if (set.size === 0) this._removedWaiters.delete(id);
        }
        resolve(Boolean(removed));
      };
      const onRemoved = (removed) => done(removed !== false);
      let set = this._removedWaiters.get(id);
      if (!set) {
        set = new Set();
        this._removedWaiters.set(id, set);
      }
      set.add(onRemoved);
      timer = this._trackTimer(() => done(false), maxMs);
    });
  }

  async _tabExists(tabId) {
    return await this.chrome.tabs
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
        tab = await this.chrome.tabs.get(id);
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
          await this.chrome.debugger.attach({ tabId: id }, "1.3");
          tempAttached = true;
        } catch {}
      }

      if (wasAttached || tempAttached) {
        // Bounded Page.enable ensures beforeunload fires Page.javascriptDialogOpening without ever stalling
        // for 30s if the renderer is already unresponsive.
        let pageEnableTimer = null;
        await Promise.race([
          this.chrome.debugger.sendCommand({ tabId: id }, "Page.enable", {}).catch(() => {}),
          new Promise((r) => {
            pageEnableTimer = this._trackTimer(r, 500);
          }),
        ]);
        this._untrackTimer(pageEnableTimer);

        // Prefer CDP Page.close() over chrome.tabs.remove() on attached debuggable tabs:
        // Chromium's PageHandler::Close() ALWAYS routes beforeunload through Page.javascriptDialogOpening
        // (auto-accepted by handleDebuggerEvent with 0 native OS modal on Linux, macOS, and Windows),
        // whereas chrome.tabs.remove() can trigger a blocking native OS modal on Linux Chrome.
        const pageCloseWait = this._waitUntilRemoved(id, forceBeforeUnloadMs);
        let pageCloseTimer = null;
        let pageCloseOk = false;
        try {
          const res = await Promise.race([
            this.chrome.debugger
              .sendCommand({ tabId: id }, "Page.close", {})
              .then(() => "ok")
              .catch(() => "err"),
            new Promise((r) => {
              pageCloseTimer = this._trackTimer(() => r("timeout"), 500);
            }),
          ]);
          pageCloseOk = res === "ok";
        } finally {
          this._untrackTimer(pageCloseTimer);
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
        const firstRemove = retryOnTabDrag(() => this.chrome.tabs.remove(id), this._setTimeout);
        firstRemove.catch(() => {});

        const firstOutcome = await Promise.race([
          firstRemove.then(() => "resolved").catch((err) => ({ err })),
          this._waitUntilRemoved(id, forceBeforeUnloadMs).then((removed) => (removed ? "removed" : "pending")),
          new Promise((r) => {
            firstTimer = this._trackTimer(() => r("pending"), forceBeforeUnloadMs);
          }),
        ]);
        this._untrackTimer(firstTimer);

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
        const forceRemove = retryOnTabDrag(() => this.chrome.tabs.remove(id), this._setTimeout);
        forceRemove.catch(() => {});

        const forceOutcome = await Promise.race([
          forceRemove.then(() => "resolved").catch((err) => ({ err })),
          this._waitUntilRemoved(id, remainingMs).then((removed) => (removed ? "removed" : "timeout")),
          new Promise((r) => {
            forceTimer = this._trackTimer(() => r("timeout"), remainingMs);
          }),
        ]);
        this._untrackTimer(forceTimer);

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
          await this.chrome.debugger.detach({ tabId: id }).catch(() => {});
        }
        this.store.tabToOwnedSession.delete(id);
      } else if (tempAttached) {
        await this.chrome.debugger.detach({ tabId: id }).catch(() => {});
      }
    }
  }
}
