/**
 * lib/cdp-policy.mjs - Browser version parsing, CDP security policy enforcement,
 * per-session CDP barrier pipeline, and actionable CDP error enrichment for pw-chrome.
 */

export const ALWAYS_BLOCKED_CDP_METHODS = new Set([
  "Target.exposeDevToolsProtocol",
]);

export const BROWSER_STATE_MUTATION_CDP_METHODS = new Set([
  "Storage.clearCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  "Browser.resetPermissions",
]);

export const UNSUPPORTED_BROWSER_CDP_METHODS = new Set([
  "Target.createBrowserContext",
  "Target.attachToBrowserTarget",
]);

export const PIPELINE_BARRIER_BYPASS_METHODS = new Set([
  "Page.handleJavaScriptDialog",
  "Fetch.continueRequest",
  "Fetch.fulfillRequest",
  "Fetch.failRequest",
  "Fetch.continueWithAuth",
  "Fetch.continueResponse",
  "Debugger.resume",
  "Debugger.stepOver",
  "Debugger.stepInto",
  "Debugger.stepOut",
  "Network.continueInterceptedRequest",
]);

export function checkCdpMethodPolicy(method, { allowBrowserStateMutation = false, isRootSession = false } = {}) {
  const m = String(method || "");
  if (ALWAYS_BLOCKED_CDP_METHODS.has(m)) {
    return {
      allowed: false,
      cdpError: {
        code: -32601,
        message: `CDP method ${m} is blocked by pw-chrome security policy`,
      },
    };
  }
  if (BROWSER_STATE_MUTATION_CDP_METHODS.has(m) && !allowBrowserStateMutation) {
    return {
      allowed: false,
      cdpError: {
        code: -32601,
        message: `CDP method ${m} is blocked by pw-chrome profile-safety policy (pass --allow-browser-state-mutation to override)`,
      },
    };
  }
  if (UNSUPPORTED_BROWSER_CDP_METHODS.has(m)) {
    return {
      allowed: false,
      cdpError: {
        code: -32601,
        message: `${m} is not supported in single-tab bridge proxy`,
      },
    };
  }
  // Keep isRootSession parameter accepted for policy extensions / callers.
  void isRootSession;
  return { allowed: true };
}

function defaultFallbackUserAgent() {
  if (process.platform === "darwin") {
    return "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
  }
  if (process.platform === "win32") {
    return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
  }
  return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
}

export function parseBrowserVersionInfo(rawUserAgent = "") {
  const ua = String(rawUserAgent || "").trim();
  const edgeMatch = /\bEdg\/(\d+(?:\.\d+)*)/.exec(ua);
  const chromeMatch = edgeMatch ? null : /\bChrome\/(\d+(?:\.\d+)*)/.exec(ua);
  const product = edgeMatch
    ? `Edg/${edgeMatch[1]}`
    : chromeMatch
      ? `Chrome/${chromeMatch[1]}`
      : "Chrome/130.0.0.0";
  return {
    protocolVersion: "1.3",
    product,
    userAgent: ua || defaultFallbackUserAgent(),
  };
}

export function enrichSessionCdpError(tabId, method, err, activeDialog = null) {
  let message = String(err?.cdpError?.message || err?.message || err || "CDP command failed");
  let enriched = false;
  if (method === "DOM.setFileInputFiles" && /Not allowed/i.test(message)) {
    message += ' (Hint: enable "Allow access to file URLs" in chrome://extensions -> PW Browser Bridge -> Details)';
    enriched = true;
  }
  if (activeDialog && method !== "Page.handleJavaScriptDialog") {
    const preview = activeDialog.message ? `: ${JSON.stringify(activeDialog.message.slice(0, 120))}` : "";
    message += ` (Active JS ${activeDialog.type} dialog on tab ${tabId}${preview} may be blocking CDP)`;
    enriched = true;
  }
  if (!enriched) return err;
  const wrapped = new Error(message);
  if (err?.code !== undefined) wrapped.code = err.code;
  wrapped.cdpError = {
    ...(err?.cdpError && typeof err.cdpError === "object" ? err.cdpError : {}),
    message,
  };
  return wrapped;
}

/**
 * Coordinates CDP command ordering per sessionId:
 *   - Page.getFrameTree acts as a chainable barrier so concurrent CRPage._initialize commands
 *     (Log.enable, Page.setLifecycleEventsEnabled, Runtime.enable, Target.setAutoAttach, etc.)
 *     execute strictly AFTER Page.getFrameTree's reply has been written and yielded.
 *   - Unblock commands (JS dialogs, Fetch interception, Debugger resume) bypass active barriers
 *     to avoid deadlocking a paused renderer.
 */
export class CdpSessionPipeline {
  constructor() {
    // sessionId -> { promise: Promise<void>, release: () => void, prev: object | null }
    this._barriers = new Map();
  }

  async run(sessionId, method, executeAndReply) {
    if (PIPELINE_BARRIER_BYPASS_METHODS.has(method)) {
      return await executeAndReply();
    }

    if (method !== "Page.getFrameTree") {
      const barrier = this._barriers.get(sessionId);
      if (barrier) {
        await barrier.promise.catch(() => {});
        await new Promise((r) => setImmediate(r));
      }
      return await executeAndReply();
    }

    const prevBarrier = this._barriers.get(sessionId) || null;
    let released = false;
    let resolveBarrier;
    const promise = new Promise((r) => {
      resolveBarrier = r;
    });
    const release = () => {
      if (released) return;
      released = true;
      resolveBarrier();
    };
    const myBarrier = { promise, release, prev: prevBarrier };
    this._barriers.set(sessionId, myBarrier);

    try {
      if (prevBarrier) {
        await prevBarrier.promise.catch(() => {});
      }
      return await executeAndReply();
    } finally {
      release();
      if (this._barriers.get(sessionId) === myBarrier) {
        this._barriers.delete(sessionId);
      }
    }
  }

  clearSession(sessionId) {
    const tail = this._barriers.get(sessionId);
    if (!tail) return;
    this._barriers.delete(sessionId);
    for (let cur = tail; cur; cur = cur.prev) {
      cur.release();
    }
  }

  clearAll() {
    for (const tail of this._barriers.values()) {
      for (let cur = tail; cur; cur = cur.prev) {
        cur.release();
      }
    }
    this._barriers.clear();
  }
}
