/**
 * extension/lib/debugger-manager.js - Single Owner of chrome.debugger Lifecycle,
 * Generation Cancellation, Bounded Attach Timeouts, Orphan Sweeping & Spurious Detach Recovery.
 */

import {
  DEFAULT_ATTACH_TIMEOUT_MS,
  SPURIOUS_DETACH_DELAY_MS,
  SPURIOUS_DETACH_HINT,
  SPURIOUS_DETACH_RATE_LIMIT_MS,
  isDebuggableUrl,
  setTabBadge,
} from "./constants.js";

export async function waitForTabState(
  chromeApi,
  tabId,
  evaluate,
  {
    timeoutMs = 5000,
    pollMs = 45,
    onRegisterCancel = null,
    now = () => Date.now(),
    setTimeoutFn = globalThis.setTimeout,
    clearTimeoutFn = globalThis.clearTimeout,
  } = {}
) {
  const id = Number(tabId);
  const deadline = now() + timeoutMs;

  const current = await chromeApi.tabs.get(id);
  const initialVerdict = evaluate(current, now());
  if (initialVerdict.done) return current;

  const hasEvents = Boolean(chromeApi.tabs.onUpdated?.addListener);
  const pollIntervalMs = hasEvents ? Math.max(120, pollMs) : pollMs;
  return await new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let idleTimer = null;
    let deadlineTimer = null;
    let unregisterCancel = null;

    const cleanup = () => {
      if (pollTimer) clearTimeoutFn(pollTimer);
      if (idleTimer) clearTimeoutFn(idleTimer);
      if (deadlineTimer) clearTimeoutFn(deadlineTimer);
      if (unregisterCancel) {
        unregisterCancel();
        unregisterCancel = null;
      }
      if (hasEvents) chromeApi.tabs.onUpdated?.removeListener?.(onUpdated);
      chromeApi.tabs.onRemoved?.removeListener?.(onRemoved);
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
      if (pollTimer) clearTimeoutFn(pollTimer);
      pollTimer = setTimeoutFn(() => {
        pollTimer = null;
        void check();
      }, pollIntervalMs);
    };

    const check = async () => {
      if (settled) return;
      let tab;
      try {
        tab = await chromeApi.tabs.get(id);
      } catch (err) {
        finish(err);
        return;
      }
      const nowTs = now();
      const verdict = evaluate(tab, nowTs);
      if (verdict.done || nowTs >= deadline) {
        finish(null, tab);
        return;
      }
      if (verdict.recheckInMs && verdict.recheckInMs > 0) {
        if (idleTimer) clearTimeoutFn(idleTimer);
        idleTimer = setTimeoutFn(() => void check(), verdict.recheckInMs);
      }
      schedulePoll();
    };

    const onUpdated = (updatedId) => {
      if (updatedId === id) void check();
    };
    const onRemoved = (removedId) => {
      if (removedId === id) finish(new Error(`tab ${id} closed while waiting`));
    };

    if (hasEvents) chromeApi.tabs.onUpdated.addListener(onUpdated);
    chromeApi.tabs.onRemoved?.addListener?.(onRemoved);
    if (typeof onRegisterCancel === "function") {
      unregisterCancel = onRegisterCancel(() => finish(new Error(`debugger attach cancelled for tab ${id}`)));
    }

    schedulePoll();
    deadlineTimer = setTimeoutFn(() => {
      chromeApi.tabs
        .get(id)
        .then((t) => finish(null, t))
        .catch((err) => finish(err));
    }, Math.max(50, deadline - now()));

    if (initialVerdict.recheckInMs) {
      idleTimer = setTimeoutFn(() => void check(), initialVerdict.recheckInMs);
    }
  });
}

export class DebuggerManager {
  constructor({
    chromeApi,
    store,
    sendToHost,
    onMutated = () => {},
    onTabDetachedSessionSync = () => {},
    isPaused = () => false,
    isClosingTab = () => false,
    wasRecentlyRemoved = () => false,
    onIdleCheck = () => {},
    attachTimeoutMs = DEFAULT_ATTACH_TIMEOUT_MS,
    recoveryDelayMs = SPURIOUS_DETACH_DELAY_MS,
    recoveryRateLimitMs = SPURIOUS_DETACH_RATE_LIMIT_MS,
    now = () => Date.now(),
    setTimeoutFn = globalThis.setTimeout,
    clearTimeoutFn = globalThis.clearTimeout,
  }) {
    this.chrome = chromeApi;
    this.store = store;
    this.sendToHost = sendToHost;
    this.onMutated = onMutated;
    this.onTabDetachedSessionSync = onTabDetachedSessionSync;
    this.isPaused = isPaused;
    this.isClosingTab = isClosingTab;
    this.wasRecentlyRemoved = wasRecentlyRemoved;
    this.onIdleCheck = onIdleCheck;
    this.attachTimeoutMs = attachTimeoutMs;
    this.recoveryDelayMs = recoveryDelayMs;
    this.recoveryRateLimitMs = recoveryRateLimitMs;
    this._now = now;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;

    // tabId -> { targetInfo, attachedAt, session }
    this.attached = new Map();
    // tabId -> Promise<{ tabId, targetInfo }> (coalesces concurrent cdp.attach calls)
    this._inflight = new Map();
    // tabId -> number (generation token of the active _inflight promise)
    this._inflightGen = new Map();
    // tabId -> number (monotonic attach/cancel generation counter)
    this._attachGen = new Map();
    // tabId -> Set<() => void> (immediate abort hooks for waiting attaches)
    this._cancelHooks = new Map();
    // tabId -> { cancelled: boolean, timer: any, resolve: (() => void) | null }
    this._recovering = new Map();
    // tabId -> number (last recovery attempt timestamp for 1/3000ms rate limit)
    this._lastRecoveryAt = new Map();
  }

  dispose() {
    for (const id of [...this._recovering.keys()]) {
      this.cancelRecovery(id);
    }
    for (const id of [...this._cancelHooks.keys()]) {
      this._bumpGen(id);
    }
  }

  has(tabId) {
    return this.attached.has(Number(tabId));
  }

  isAttached(tabId) {
    return this.attached.has(Number(tabId));
  }

  isInflight(tabId) {
    return this._inflight.has(Number(tabId));
  }

  isRecovering(tabId) {
    return this._recovering.has(Number(tabId));
  }

  get(tabId) {
    return this.attached.get(Number(tabId)) || null;
  }

  get size() {
    return this.attached.size;
  }

  _registerCancelHook(tabId, fn) {
    const id = Number(tabId);
    let set = this._cancelHooks.get(id);
    if (!set) {
      set = new Set();
      this._cancelHooks.set(id, set);
    }
    set.add(fn);
    return () => {
      const s = this._cancelHooks.get(id);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) this._cancelHooks.delete(id);
    };
  }

  _bumpGen(tabId) {
    const id = Number(tabId);
    const next = (this._attachGen.get(id) || 0) + 1;
    this._attachGen.set(id, next);
    const hooks = this._cancelHooks.get(id);
    if (hooks) {
      this._cancelHooks.delete(id);
      for (const fn of [...hooks]) {
        try {
          fn();
        } catch {}
      }
    }
    return next;
  }

  cancelRecovery(tabId) {
    const id = Number(tabId);
    const rec = this._recovering.get(id);
    if (!rec) return;
    rec.cancelled = true;
    if (rec.timer) {
      this._clearTimeout(rec.timer);
      rec.timer = null;
    }
    const resolve = rec.resolve;
    rec.resolve = null;
    this._recovering.delete(id);
    resolve?.();
  }

  async _attachWithTimeout(tabId, timeoutMs) {
    const boundedMs = Math.max(10, Number(timeoutMs || this.attachTimeoutMs || DEFAULT_ATTACH_TIMEOUT_MS));
    const attachPromise = this.chrome.debugger.attach({ tabId }, "1.3");
    let timedOut = false;
    let timer = null;
    try {
      await Promise.race([
        attachPromise,
        new Promise((_, reject) => {
          timer = this._setTimeout(() => {
            timedOut = true;
            reject(new Error(`chrome.debugger.attach timed out after ${boundedMs}ms for tab ${tabId}`));
          }, boundedMs);
        }),
      ]);
    } catch (err) {
      if (timedOut) {
        // Detach immediately AND roll back again if the hung attachPromise resolves later.
        void this.chrome.debugger.detach({ tabId }).catch(() => {});
        attachPromise
          .then(() => this.chrome.debugger.detach({ tabId }).catch(() => {}))
          .catch(() => {});
      }
      throw err;
    } finally {
      if (timer) this._clearTimeout(timer);
    }
  }

  async _enableDomainsBestEffort(tabId, methods = ["Inspector.enable", "Page.enable"]) {
    if (typeof this.chrome.debugger?.sendCommand !== "function") return;
    let timer = null;
    try {
      await Promise.race([
        Promise.all(
          methods.map((method) =>
            Promise.resolve()
              .then(() => this.chrome.debugger.sendCommand({ tabId }, method, {}))
              .catch(() => {})
          )
        ),
        new Promise((r) => {
          timer = this._setTimeout(r, 1500);
        }),
      ]);
    } finally {
      if (timer) this._clearTimeout(timer);
    }
  }

  async enablePageBestEffort(tabId) {
    const id = Number(tabId);
    if (!this.attached.has(id)) return;
    await this._enableDomainsBestEffort(id, ["Page.enable"]);
  }

  async attach(tabId, { session = "", waitForCommit = false, attachTimeoutMs } = {}) {
    const id = Number(tabId);
    while (this._inflight.has(id)) {
      const existing = this._inflight.get(id);
      const inflightGen = this._inflightGen.get(id);
      if (inflightGen !== undefined && inflightGen === this._attachGen.get(id) && !this.isPaused()) {
        return existing;
      }
      // Prior attach was cancelled/paused and is rolling back; wait for clean teardown first.
      await existing.catch(() => {});
    }

    if (this.isPaused()) {
      throw new Error("bridge is paused");
    }

    const gen = this._bumpGen(id);
    const job = this._doAttach(id, gen, { session, waitForCommit, attachTimeoutMs }).finally(() => {
      if (this._inflight.get(id) === job) {
        this._inflight.delete(id);
        this._inflightGen.delete(id);
      }
    });
    this._inflight.set(id, job);
    this._inflightGen.set(id, gen);
    return job;
  }

  async _doAttach(tabId, gen, { session, waitForCommit, attachTimeoutMs }) {
    const isCancelled = () => this._attachGen.get(tabId) !== gen || this.isPaused();
    const cancelError = () => new Error(`debugger attach cancelled for tab ${tabId}`);

    if (isCancelled()) throw cancelError();

    let tab = await this.chrome.tabs.get(tabId);
    if (isCancelled()) throw cancelError();

    // For newly popped-up child tabs, wait for initial cross-origin navigation to commit
    // before attaching chrome.debugger so we don't miss Page.frameNavigated across RFH swap.
    const needsCommit = (t) => !t.url || (t.url === "about:blank" && Boolean(t.pendingUrl));
    if (waitForCommit && needsCommit(tab)) {
      let idleSince = 0;
      tab = await waitForTabState(
        this.chrome,
        tabId,
        (t, nowTs) => {
          if (!needsCommit(t)) return { done: true };
          if (!t.pendingUrl && t.status === "complete") {
            if (!idleSince) idleSince = nowTs;
            const rem = 600 - (nowTs - idleSince);
            return rem <= 0 ? { done: true } : { done: false, recheckInMs: rem };
          }
          idleSince = 0;
          return { done: false };
        },
        {
          timeoutMs: 5000,
          pollMs: 40,
          onRegisterCancel: (fn) => this._registerCancelHook(tabId, fn),
          now: this._now,
          setTimeoutFn: this._setTimeout,
          clearTimeoutFn: this._clearTimeout,
        }
      );
      if (isCancelled()) throw cancelError();
    }

    const preUrl = tab.url || tab.pendingUrl || "";
    if (!isDebuggableUrl(preUrl)) {
      throw new Error(`cannot attach debugger to restricted browser page: ${preUrl}`);
    }

    // Wake ONLY this explicitly targeted discarded/sleeping tab before attaching debugger.
    if (tab.discarded && typeof this.chrome.tabs.reload === "function") {
      await this.chrome.tabs.reload(tabId);
      if (isCancelled()) throw cancelError();
      let sawUndiscardedAt = 0;
      tab = await waitForTabState(
        this.chrome,
        tabId,
        (t, nowTs) => {
          if (!t.discarded) {
            if (!sawUndiscardedAt) sawUndiscardedAt = nowTs;
            if (t.status === "complete" || nowTs - sawUndiscardedAt >= 1200) return { done: true };
            return { done: false, recheckInMs: 1200 - (nowTs - sawUndiscardedAt) };
          }
          return { done: false };
        },
        {
          timeoutMs: 5000,
          pollMs: 100,
          onRegisterCancel: (fn) => this._registerCancelHook(tabId, fn),
          now: this._now,
          setTimeoutFn: this._setTimeout,
          clearTimeoutFn: this._clearTimeout,
        }
      );
      if (isCancelled()) throw cancelError();
      const postUrl = tab.url || tab.pendingUrl || "";
      if (!isDebuggableUrl(postUrl)) {
        throw new Error(`cannot attach debugger to restricted browser page: ${postUrl}`);
      }
    }

    if (isCancelled()) throw cancelError();

    const newlyAttached = !this.attached.has(tabId);
    let didChromeAttach = false;
    if (newlyAttached) {
      await this._attachWithTimeout(tabId, attachTimeoutMs);
      didChromeAttach = true;
    }

    if (isCancelled()) {
      if (didChromeAttach) {
        await this.chrome.debugger.detach({ tabId }).catch(() => {});
      }
      throw cancelError();
    }

    let targetInfo;
    try {
      const res = await this.chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo", {});
      targetInfo = res?.targetInfo;
    } catch (err) {
      // Roll back debugger attachment so Chrome does not keep a dangling yellow infobar.
      if (didChromeAttach) {
        await this.chrome.debugger.detach({ tabId }).catch(() => {});
      }
      throw err;
    }

    if (isCancelled()) {
      if (didChromeAttach) {
        await this.chrome.debugger.detach({ tabId }).catch(() => {});
      }
      throw cancelError();
    }

    // Enable Inspector + Page domains (best-effort) so Inspector.targetCrashed and
    // Page.windowOpen (used for background existing-tab --follow-popups correlation) flow to host.
    await this._enableDomainsBestEffort(tabId);

    if (isCancelled()) {
      if (didChromeAttach) {
        await this.chrome.debugger.detach({ tabId }).catch(() => {});
      }
      throw cancelError();
    }

    const effectiveSession = String(session || this.store.ownerOfTab(tabId) || "");
    const nowTs = this._now();
    this.attached.set(tabId, { targetInfo, attachedAt: nowTs, session: effectiveSession });
    setTabBadge(this.chrome, tabId, true);
    this.onMutated();
    if (effectiveSession) {
      const s = this.store.get(effectiveSession);
      if (s) {
        s.tabIds.add(tabId);
        s.deferredClose = false;
        s.lastActivityAt = nowTs;
        this.store.recomputeExpiry(s, nowTs);
        await this.store.persist();
      }
    }
    return { tabId, targetInfo };
  }

  async detach(tabId, reason = "detached", { notifyHost = false, syncSession = false } = {}) {
    const id = Number(tabId);
    const inflight = this._inflight.get(id);
    if (inflight) {
      this._bumpGen(id);
      await inflight.catch(() => {});
    }
    this.cancelRecovery(id);

    const prev = this.attached.get(id);
    if (!prev) {
      if (inflight) {
        await this.chrome.debugger.detach({ tabId: id }).catch(() => {});
        setTabBadge(this.chrome, id, false);
        if (notifyHost) {
          this.sendToHost({ type: "cdp.detached", tabId: id, reason });
        }
        this.onMutated();
        this.onIdleCheck();
        return true;
      }
      return false;
    }
    this.attached.delete(id);
    await this.chrome.debugger.detach({ tabId: id }).catch(() => {});
    setTabBadge(this.chrome, id, false);
    if (notifyHost) {
      this.sendToHost({ type: "cdp.detached", tabId: id, reason });
    }
    if (syncSession && prev.session) {
      await this.onTabDetachedSessionSync(prev.session, reason);
    }
    this.onMutated();
    this.onIdleCheck();
    return true;
  }

  async sweepOrphans() {
    if (typeof this.chrome.debugger?.getTargets !== "function") return 0;
    let targets;
    try {
      targets = await this.chrome.debugger.getTargets();
    } catch {
      return 0;
    }
    if (!Array.isArray(targets)) return 0;
    let detachedCount = 0;
    for (const target of targets) {
      if (!target || !target.attached) continue;
      const tid = Number(target.tabId);
      if (!Number.isFinite(tid)) continue;
      if (this.has(tid) || this.isInflight(tid) || this.isRecovering(tid) || this.isClosingTab(tid)) {
        continue;
      }
      try {
        await this.chrome.debugger.detach({ tabId: tid });
        setTabBadge(this.chrome, tid, false);
        detachedCount += 1;
      } catch {}
    }
    return detachedCount;
  }

  _finalizeExternalDetach(id, reason, { hint = "" } = {}) {
    const prev = this.attached.get(id);
    this.attached.delete(id);
    setTabBadge(this.chrome, id, false);
    const msg = { type: "cdp.detached", tabId: id, reason };
    if (hint) msg.hint = hint;
    this.sendToHost(msg);
    this.onMutated();
    if (prev?.session) {
      void Promise.resolve(this.onTabDetachedSessionSync(prev.session, reason))
        .catch(() => {})
        .finally(() => this.onIdleCheck());
    } else {
      this.onIdleCheck();
    }
  }

  handleExternalDetach(tabId, reason) {
    const id = Number(tabId);
    const prev = this.attached.get(id);

    // Playwright #42089: Chrome can emit spurious target_closed on custom-scheme iframes or
    // foreign-extension injected frames while the tab itself remains open and debuggable.
    if (
      reason === "target_closed" &&
      prev &&
      !this.wasRecentlyRemoved(id) &&
      !this.isClosingTab(id) &&
      !this.isPaused()
    ) {
      if (this._recovering.has(id)) return;
      const nowTs = this._now();
      const lastAttempt = this._lastRecoveryAt.get(id) || 0;
      if (nowTs - lastAttempt < this.recoveryRateLimitMs) {
        this._finalizeExternalDetach(id, reason, { hint: SPURIOUS_DETACH_HINT });
        return;
      }
      this._lastRecoveryAt.set(id, nowTs);
      void this._attemptSpuriousRecovery(id, reason);
      return;
    }

    this._finalizeExternalDetach(id, reason);
  }

  async _attemptSpuriousRecovery(id, reason) {
    const rec = { cancelled: false, timer: null, resolve: null };
    this._recovering.set(id, rec);
    try {
      await new Promise((resolve) => {
        rec.resolve = resolve;
        rec.timer = this._setTimeout(() => {
          rec.timer = null;
          rec.resolve = null;
          resolve();
        }, this.recoveryDelayMs);
      });

      if (rec.cancelled || !this.attached.has(id)) return;
      if (this.wasRecentlyRemoved(id) || this.isClosingTab(id) || this.isPaused()) {
        if (!this.wasRecentlyRemoved(id) && !this.isClosingTab(id)) {
          if (this._recovering.get(id) === rec) this._recovering.delete(id);
          this._finalizeExternalDetach(id, reason);
        }
        return;
      }

      let tab = null;
      try {
        tab = await this.chrome.tabs.get(id);
      } catch {
        tab = null;
      }

      if (rec.cancelled || !this.attached.has(id)) return;

      const tabUrl = tab?.url || tab?.pendingUrl || "";
      if (!tab || !isDebuggableUrl(tabUrl)) {
        if (this._recovering.get(id) === rec) this._recovering.delete(id);
        this._finalizeExternalDetach(id, reason);
        return;
      }

      let reattached = false;
      try {
        await this._attachWithTimeout(id, this.attachTimeoutMs);
        reattached = true;
      } catch {
        if (!rec.cancelled && this.attached.has(id)) {
          if (this._recovering.get(id) === rec) this._recovering.delete(id);
          this._finalizeExternalDetach(id, reason);
        }
        return;
      }

      if (
        rec.cancelled ||
        !this.attached.has(id) ||
        this.isPaused() ||
        this.wasRecentlyRemoved(id) ||
        this.isClosingTab(id)
      ) {
        if (reattached) {
          await this.chrome.debugger.detach({ tabId: id }).catch(() => {});
        }
        return;
      }

      await this._enableDomainsBestEffort(id);

      if (
        rec.cancelled ||
        !this.attached.has(id) ||
        this.isPaused() ||
        this.wasRecentlyRemoved(id) ||
        this.isClosingTab(id)
      ) {
        if (reattached) {
          await this.chrome.debugger.detach({ tabId: id }).catch(() => {});
        }
        return;
      }

      setTabBadge(this.chrome, id, true);
      this.sendToHost({ type: "cdp.reattached", tabId: id, reason: "spurious_target_closed" });
      this.onMutated();
    } finally {
      if (rec.timer) {
        this._clearTimeout(rec.timer);
        rec.timer = null;
      }
      rec.resolve = null;
      if (this._recovering.get(id) === rec) {
        this._recovering.delete(id);
      }
    }
  }

  clearTabSilently(tabId) {
    const id = Number(tabId);
    this.cancelRecovery(id);
    if (this._inflight.has(id)) {
      this._bumpGen(id);
    }
    this._lastRecoveryAt.delete(id);
    if (this.attached.delete(id)) {
      setTabBadge(this.chrome, id, false);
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
