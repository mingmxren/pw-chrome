/**
 * lib/cdp-proxy.mjs - Per-tab chrome.debugger attachment state machine and
 * single-tab filtered CDP WebSocket proxy with virtual sessionId multiplexing.
 */

import { isDebuggableUrl } from "./ipc.mjs";
import { isProtectedTabMode, normalizeSessionMode } from "./session.mjs";
import {
  CdpSessionPipeline,
  checkCdpMethodPolicy,
  checkDomainPolicy,
  enrichSessionCdpError,
  normalizeDomainPolicy,
  redactUrlSecrets,
} from "./cdp-policy.mjs";
import { DownloadStager, resolveProfileDownloadDir } from "./download-stager.mjs";

function parseOptionalFiniteNumber(val) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// TabAttachmentRegistry (Per-Tab State Machine & Leak-Free Refcounting)
// ---------------------------------------------------------------------------

export class TabAttachmentRegistry {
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

  isAttached(tabId) {
    const rec = this._tabs.get(Number(tabId));
    return Boolean(rec && rec.state === "attached");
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
        if (this._tabs.get(id) === entry && entry.state === "attaching") {
          entry.targetInfo = targetInfo;
          entry.state = "attached";
          entry.inflight = null;
        }
        return { tabId: id, targetInfo };
      } catch (err) {
        if (this._tabs.get(id) === entry && entry.state === "attaching") {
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

    const wasAttaching = rec.state === "attaching";
    const wasAttached = rec.state === "attached";
    const pendingAttach = wasAttaching ? rec.inflight : null;
    rec.state = "detaching";

    const detachJob = (async () => {
      let attachSucceeded = wasAttached;
      if (wasAttaching && pendingAttach) {
        try {
          await pendingAttach;
          attachSucceeded = true;
        } catch {
          // Attach itself failed and never attached remotely -> skip remote cdp.detach.
          attachSucceeded = false;
        }
      }
      if (attachSucceeded && !skipRemoteDetach && this._tabs.get(id) === rec) {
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
// Single-Tab Filtered CDP Proxy (with Virtual Session Multiplexing)
// ---------------------------------------------------------------------------

export class BridgeSingleTabProxy {
  constructor(
    server,
    ws,
    initialTabId,
    {
      allowedTabIds = null,
      sessionName = "",
      mode = "",
      closeOnDisconnect = false,
      userExtendedUntil = 0,
      background = true,
      color = "",
      tabGroup = true,
      downloadPath = "",
      allowBrowserStateMutation = false,
      followPopups = false,
      domainPolicy = null,
      ephemeral = false,
    } = {}
  ) {
    this.server = server;
    this.ws = ws;
    this.sessionName = sessionName;
    this.mode = normalizeSessionMode(
      mode,
      closeOnDisconnect ? "temp-group" : sessionName ? "keep-open" : "existing-tab"
    );
    this.closeOnDisconnect = isProtectedTabMode(this.mode) ? false : closeOnDisconnect;
    this.userExtendedUntil = Number(userExtendedUntil || 0);
    this.background = background;
    this.color = color;
    this.tabGroup = tabGroup;
    this.allowBrowserStateMutation = Boolean(allowBrowserStateMutation);
    this.followPopups = Boolean(followPopups);
    this.domainPolicy = normalizeDomainPolicy(domainPolicy);
    this.ephemeral = Boolean(ephemeral);
    this.closedByExtension = false;

    const seedTabs =
      Array.isArray(allowedTabIds) && allowedTabIds.length > 0
        ? [Number(initialTabId), ...allowedTabIds.map(Number)]
        : [Number(initialTabId)];
    this.allowedTabIds = new Set(seedTabs.filter((n) => Number.isFinite(n)));
    // Primary root session projection (kept synced for backward compat & default target lookup)
    this.rootSessionToTab = new Map();
    this.tabToRootSession = new Map();
    // Virtual session multiplexing for Target.attachToTarget / context.newCDPSession(page)
    this.virtualSessions = new Map(); // sessionId -> { tabId, isPrimary }
    this.tabVirtualSessions = new Map(); // tabId -> Set<sessionId>
    this._nextVirtualSeq = 1;

    this.targetIdToTab = new Map();
    this.childSessionToTab = new Map();
    this._attachingTabs = new Map();
    this._activeDialogs = new Map(); // tabId -> { type, message, url, openedAt }
    this._tabCurrentUrl = new Map(); // tabId -> latest top-level URL
    this._tabDomainBlocked = new Map(); // tabId -> { url, reason, matchedRule }
    this._pipeline = new CdpSessionPipeline();
    this._downloads = new DownloadStager({
      getDownloadDir: () => resolveProfileDownloadDir(this.server.userDataDir, this.server.binding?.profileDir),
      log: (line) => this.server.log(line),
      defaultDownloadPath: downloadPath,
      claimedPaths: this.server._claimedDownloadPaths,
      hasDownloadsPermission: () => Boolean(this.server._downloadsPermission),
      getChromeDownloads: () => [...this.server._chromeDownloads.values()],
      cancelChromeDownload: (downloadId) =>
        this.server.requestExtension("downloads.cancel", { downloadId }),
      denyOnTab: (tabId) =>
        this.server.requestExtension("cdp.send", {
          tabId: Number(tabId),
          cdpSessionId: "",
          method: "Page.setDownloadBehavior",
          params: { behavior: "deny" },
        }),
    });

    this.autoAttached = false;
    this.disposed = false;

    this.ws.on("message", (raw) => void this._onClientMessage(raw));
  }

  _registerTabVirtualSession(tabId, sessionId) {
    const id = Number(tabId);
    let set = this.tabVirtualSessions.get(id);
    if (!set) {
      set = new Set();
      this.tabVirtualSessions.set(id, set);
    }
    set.add(sessionId);
  }

  syncPolicyFromProjection(meta) {
    if (!meta) return;
    if (meta.mode) this.mode = normalizeSessionMode(meta.mode, this.mode);
    if (isProtectedTabMode(this.mode)) {
      this.closeOnDisconnect = false;
    } else if (typeof meta.closeOnDisconnect === "boolean") {
      this.closeOnDisconnect = meta.closeOnDisconnect;
    }
    if (typeof meta.background === "boolean") {
      this.background = meta.background;
    }
    if (typeof meta.followPopups === "boolean") {
      this.followPopups = meta.followPopups;
    }
    const ext = parseOptionalFiniteNumber(meta.userExtendedUntil);
    if (ext !== null) this.userExtendedUntil = ext;
  }

  _makeDomainBlockedError(message) {
    const err = new Error(message);
    err.cdpError = { code: -32601, message };
    return err;
  }

  _updateTabUrlState(tabId, url) {
    const id = Number(tabId);
    if (!Number.isFinite(id) || !url) return;
    const nextUrl = String(url);
    const safeUrl = redactUrlSecrets(nextUrl);
    this._tabCurrentUrl.set(id, safeUrl);
    const verdict = checkDomainPolicy(nextUrl, this.domainPolicy);
    if (!verdict.allowed) {
      this._tabDomainBlocked.set(id, {
        url: safeUrl,
        reason: verdict.reason || `domain blocked: ${safeUrl}`,
        matchedRule: verdict.matchedRule ?? null,
      });
    } else {
      this._tabDomainBlocked.delete(id);
    }
  }

  _assertCommandAllowedOnTab(tabId, method, params) {
    const blocked = this._tabDomainBlocked.get(Number(tabId));
    if (method === "Page.navigate") {
      const targetUrl = String(params?.url ?? "").trim();
      if (blocked) {
        // On a blocked tab, only permit navigating away to an explicit http(s) or about:blank URL;
        // refuse javascript: / fragment / non-navigating URLs that would execute in the blocked origin.
        const isSafeEscapeScheme =
          /^https?:\/\//i.test(targetUrl) ||
          targetUrl.toLowerCase() === "about:blank" ||
          targetUrl.toLowerCase().startsWith("about:blank#");
        if (!isSafeEscapeScheme) {
          throw this._makeDomainBlockedError(
            `Navigation blocked by pw-chrome domain policy: tab ${tabId} is on blocked domain (${blocked.reason})`
          );
        }
      }
      const verdict = checkDomainPolicy(targetUrl, this.domainPolicy);
      if (!verdict.allowed) {
        throw this._makeDomainBlockedError(
          `Navigation blocked by pw-chrome domain policy: ${verdict.reason}`
        );
      }
      return;
    }
    if (method === "Target.detachFromTarget" || method === "Target.closeTarget") {
      return;
    }
    if (blocked) {
      throw this._makeDomainBlockedError(
        `CDP method ${method} blocked by pw-chrome domain policy: tab ${tabId} is on blocked domain (${blocked.reason})`
      );
    }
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
    this._activeDialogs.delete(id);
    this._tabCurrentUrl.delete(id);
    this._tabDomainBlocked.delete(id);
    const root = this.tabToRootSession.get(id);
    const virtualSet = this.tabVirtualSessions.get(id);
    const virtualIds = virtualSet ? [...virtualSet] : root ? [root.sessionId] : [];
    this.tabVirtualSessions.delete(id);
    for (const vsid of virtualIds) {
      this.virtualSessions.delete(vsid);
      this.rootSessionToTab.delete(vsid);
      this._pipeline.clearSession(vsid);
    }
    if (!root) return null;
    this.tabToRootSession.delete(id);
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
      this._downloads.onWillBegin(params, { tabId });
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
      if (state === "canceled") void this._downloads.cancel(guid);
      this._send({ method: "Browser.downloadProgress", params });
      return;
    }

    const activeVirtualIds = this.tabVirtualSessions.get(tabId);
    const fanoutIds = activeVirtualIds && activeVirtualIds.size > 0 ? [...activeVirtualIds] : [root.sessionId];

    // Track top-level tab URL updates for runtime domain-policy enforcement after redirects.
    if (!cdpSessionId && method === "Page.frameNavigated" && !params?.frame?.parentId && params?.frame?.url) {
      this._updateTabUrlState(tabId, params.frame.url);
    } else if (!cdpSessionId && method === "Page.navigatedWithinDocument" && params?.url) {
      this._updateTabUrlState(tabId, params.url);
    }

    // Track active non-beforeunload JS dialogs per tab for actionable CDP error enrichment.
    if (method === "Page.javascriptDialogOpening") {
      const dialogType = String(params?.type || "alert");
      if (dialogType !== "beforeunload") {
        this._activeDialogs.set(Number(tabId), {
          type: dialogType,
          message: String(params?.message || ""),
          url: String(params?.url || ""),
          openedAt: Date.now(),
        });
      }
    } else if (method === "Page.javascriptDialogClosed") {
      this._activeDialogs.delete(Number(tabId));
    } else if (method === "Inspector.targetCrashed") {
      if (cdpSessionId) {
        this._pipeline.clearSession(cdpSessionId);
      } else {
        this._activeDialogs.delete(Number(tabId));
        for (const vsid of fanoutIds) this._pipeline.clearSession(vsid);
        for (const [csid, tid] of this.childSessionToTab.entries()) {
          if (tid === tabId) this._pipeline.clearSession(csid);
        }
      }
    }

    if (method === "Target.attachedToTarget" && params?.sessionId) {
      this.childSessionToTab.set(params.sessionId, tabId);
    } else if (method === "Target.detachedFromTarget" && params?.sessionId) {
      this.childSessionToTab.delete(params.sessionId);
      this._pipeline.clearSession(params.sessionId);
    }

    if (cdpSessionId) {
      this._send({
        sessionId: cdpSessionId,
        method,
        params,
      });
      return;
    }

    // Fan out tab-level CDP events to every active virtual session registered for this tab.
    for (const vsid of fanoutIds) {
      this._send({
        sessionId: vsid,
        method,
        params,
      });
    }
  }

  handleExtensionDetached(tabId, reason) {
    if (this.disposed) return;
    if (reason === "target_closed") {
      this.allowedTabIds.delete(tabId);
    }
    const activeVirtualIds = this.tabVirtualSessions.get(tabId);
    const sids = activeVirtualIds ? [...activeVirtualIds] : [];
    const root = this._forgetTab(tabId);
    if (!root) return;
    const targetId = root.targetInfo?.targetId || `tab-${tabId}`;
    const emitSids = sids.length > 0 ? sids : [root.sessionId];
    for (const sid of emitSids) {
      this._send({
        method: "Target.detachedFromTarget",
        params: { sessionId: sid, targetId },
      });
    }
  }

  async handleSessionTabCreated(tabId, { isPopup = false } = {}) {
    const id = Number(tabId);
    if (this.disposed) return;
    if (isProtectedTabMode(this.mode) && !this.followPopups) return;
    void isPopup;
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

  async handleSessionChildTabCreated(tabId, opts = {}) {
    return this.handleSessionTabCreated(tabId, opts);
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
      this.virtualSessions.set(sessionId, { tabId: id, isPrimary: true });
      this._registerTabVirtualSession(id, sessionId);
      if (targetInfo.targetId) this.targetIdToTab.set(targetInfo.targetId, id);
      if (targetInfo.url) this._updateTabUrlState(id, targetInfo.url);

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
      const policy = checkCdpMethodPolicy(method, {
        allowBrowserStateMutation: Boolean(
          this.allowBrowserStateMutation || this.server.allowBrowserStateMutation
        ),
        isRootSession: !sessionId,
      });
      if (!policy.allowed) {
        const err = new Error(policy.cdpError.message);
        err.cdpError = policy.cdpError;
        throw err;
      }

      if (sessionId) {
        if (this.background && (method === "Page.bringToFront" || method === "Target.activateTarget")) {
          replyOk({});
          return;
        }
        const vsess = this.virtualSessions.get(sessionId);
        if (vsess !== undefined) {
          await this._forwardSessionCdpCommand(vsess.tabId, "", sessionId, method, params, replyOk);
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
          replyOk(this.server._browserVersionInfo());
          return;
        case "Browser.setDownloadBehavior":
          this._downloads.configure({
            behavior: params?.behavior,
            downloadPath: params?.downloadPath,
          });
          if (String(params?.behavior || "") === "deny") {
            await this._applyDenyDownloadBehaviorToTabs();
          }
          replyOk({});
          return;
        case "Browser.cancelDownload":
          await this._downloads.cancel(params?.guid);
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
          const existing = this.tabToRootSession.get(tid);
          if (!existing && !this._attachingTabs.has(tid)) {
            const rec = await this._attachAllowedTab(tid);
            replyOk({ sessionId: rec.sessionId });
            return;
          }
          // Tab is already attached or another attach is in-flight: wait for primary attach to
          // complete, then allocate a distinct virtual sessionId so concurrent callers or
          // context.newCDPSession(page) never collide with or tear down the main page session.
          const primaryRec = existing || (await this._attachAllowedTab(tid));
          const virtualSid = `pw-tab-${tid}-s${this._nextVirtualSeq++}`;
          this.virtualSessions.set(virtualSid, { tabId: tid, isPrimary: false });
          this._registerTabVirtualSession(tid, virtualSid);
          this._send({
            method: "Target.attachedToTarget",
            params: { sessionId: virtualSid, targetInfo: primaryRec.targetInfo, waitingForDebugger: false },
          });
          replyOk({ sessionId: virtualSid });
          return;
        }
        case "Target.detachFromTarget": {
          const sid = params?.sessionId;
          const vsess = sid ? this.virtualSessions.get(sid) : undefined;
          if (vsess !== undefined) {
            const tid = vsess.tabId;
            const root = this.tabToRootSession.get(tid);
            const targetId = root?.targetInfo?.targetId || `tab-${tid}`;
            this.virtualSessions.delete(sid);
            this.rootSessionToTab.delete(sid);
            this._pipeline.clearSession(sid);
            const tabSet = this.tabVirtualSessions.get(tid);
            if (tabSet) tabSet.delete(sid);

            if (!vsess.isPrimary && tabSet && tabSet.size > 0) {
              // Secondary virtual session: detach ONLY this virtual session; keep primary & debugger alive.
              this._send({
                method: "Target.detachedFromTarget",
                params: { sessionId: sid, targetId },
              });
            } else if (tabSet && tabSet.size > 0) {
              // Primary detached while another virtual session remains open: promote remaining
              // session to primary and keep debugger alive until the last virtual session detaches.
              const [nextSid] = tabSet;
              const nextRec = this.virtualSessions.get(nextSid);
              if (nextRec) nextRec.isPrimary = true;
              if (root) {
                this.tabToRootSession.set(tid, { sessionId: nextSid, targetInfo: root.targetInfo });
                this.rootSessionToTab.set(nextSid, tid);
              }
              this._send({
                method: "Target.detachedFromTarget",
                params: { sessionId: sid, targetId },
              });
            } else {
              // Last session for this tab: clean up tab state and release chrome.debugger.
              this._forgetTab(tid);
              await this.server.releaseTabAttach(tid, this);
            }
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
          const navPolicy = checkDomainPolicy(requestedUrl, this.domainPolicy);
          if (!navPolicy.allowed) {
            throw this._makeDomainBlockedError(
              `Navigation blocked by pw-chrome domain policy: ${navPolicy.reason}`
            );
          }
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
          if (this.disposed) {
            await this.server.requestExtension("tabs.close", { tabIds: [newTabId] }).catch(() => {});
            throw new Error("bridge proxy disposed during Target.createTarget");
          }
          this.allowedTabIds.add(newTabId);
          try {
            const rec = await this._attachAllowedTab(newTabId);
            replyOk({ targetId: rec.targetInfo.targetId });
          } catch (err) {
            if (this.disposed) {
              this.allowedTabIds.delete(newTabId);
              await this.server.requestExtension("tabs.close", { tabIds: [newTabId] }).catch(() => {});
            }
            throw err;
          }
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
            const err = new Error(`No attached tab to forward browser-level command: ${method}`);
            err.cdpError = { code: -32000, message: err.message };
            throw err;
          }
          this._assertCommandAllowedOnTab(firstTabId, method, params);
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

  async _applyDenyDownloadBehaviorToTabs() {
    const tabIds = [...this.tabToRootSession.keys()];
    await Promise.all(
      tabIds.map((tid) =>
        this.server
          .requestExtension("cdp.send", {
            tabId: tid,
            cdpSessionId: "",
            method: "Page.setDownloadBehavior",
            params: { behavior: "deny" },
          })
          .catch(() => {})
      )
    );
  }

  async _forwardSessionCdpCommand(tabId, cdpSessionId, sessionId, method, params, replyOk) {
    this._assertCommandAllowedOnTab(tabId, method, params);
    await this._pipeline.run(sessionId, method, async () => {
      if (this.disposed) return;
      this._assertCommandAllowedOnTab(tabId, method, params);
      try {
        const res = await this.server.requestExtension("cdp.send", {
          tabId,
          cdpSessionId,
          method,
          params: params || {},
        });
        replyOk(res);
      } catch (err) {
        throw enrichSessionCdpError(tabId, method, err, this._activeDialogs.get(Number(tabId)) || null);
      }
    });
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.tabToRootSession.clear();
    this.rootSessionToTab.clear();
    this.virtualSessions.clear();
    this.tabVirtualSessions.clear();
    this.targetIdToTab.clear();
    this.childSessionToTab.clear();
    this._activeDialogs.clear();
    this._tabCurrentUrl.clear();
    this._tabDomainBlocked.clear();
    this._pipeline.clearAll();
    this._downloads.clear();

    // Only run session-level teardown if this was the last active OWNING proxy for this sessionName.
    // Ephemeral non-owning proxies (e.g. direct-CDP snapshot/text/screenshot/batch) MUST NEVER tear down sessions.
    const isLastProxyForSession =
      !this.ephemeral &&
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
