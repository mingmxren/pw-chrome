/**
 * lib/cdp-policy.mjs - Browser version parsing, CDP security policy enforcement,
 * domain allow/deny policy, expected-target guards, URL/header secret redaction,
 * per-session CDP barrier pipeline, and actionable CDP error enrichment for pw-chrome.
 */

const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|[_-])(token|access_token|id_token|refresh_token|api[_-]?key|secret|client_secret|password|passwd|pwd|auth|authorization|sig|signature|session(?:[_-]?id)?|sessionid|jwt|code|key|credential|cookie)$/i;

const SENSITIVE_HEADER_NAME_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-access-token|x-session-token|api-key)$/i;

const NETWORK_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

function defaultPortForProtocol(protocol) {
  if (protocol === "http:" || protocol === "ws:") return "80";
  if (protocol === "https:" || protocol === "wss:") return "443";
  return "";
}

function normalizeRuleList(input) {
  if (input === undefined || input === null) return [];
  const rawItems = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\s,]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of rawItems) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function normalizeDomainPolicy(raw) {
  if (!raw || typeof raw !== "object") {
    return { allowedDomains: [], deniedDomains: [] };
  }
  const allowedDomains = normalizeRuleList([
    ...(Array.isArray(raw.allowedDomains)
      ? raw.allowedDomains
      : typeof raw.allowedDomains === "string"
        ? raw.allowedDomains.split(/[\s,]+/)
        : []),
    ...(Array.isArray(raw.allowed_domains)
      ? raw.allowed_domains
      : typeof raw.allowed_domains === "string"
        ? raw.allowed_domains.split(/[\s,]+/)
        : []),
  ]);
  const deniedDomains = normalizeRuleList([
    ...(Array.isArray(raw.deniedDomains)
      ? raw.deniedDomains
      : typeof raw.deniedDomains === "string"
        ? raw.deniedDomains.split(/[\s,]+/)
        : []),
    ...(Array.isArray(raw.denied_domains)
      ? raw.denied_domains
      : typeof raw.denied_domains === "string"
        ? raw.denied_domains.split(/[\s,]+/)
        : []),
  ]);
  return { allowedDomains, deniedDomains };
}

function isAboutBlankUrl(rawUrl) {
  const s = String(rawUrl || "").trim().toLowerCase();
  if (!s) return true;
  return s === "about:blank" || s.startsWith("about:blank#") || s.startsWith("about:blank?");
}

function parseUrlForDomainPolicy(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  // Unwrap blob:https://host/... so blob URLs cannot sidestep domain policies.
  if (parsed.protocol === "blob:" && parsed.pathname) {
    try {
      const inner = new URL(parsed.pathname);
      if (NETWORK_PROTOCOLS.has(inner.protocol)) {
        parsed = inner;
      }
    } catch {}
  }
  const protocol = String(parsed.protocol || "").toLowerCase();
  const isNetwork = NETWORK_PROTOCOLS.has(protocol);
  const hostname = isNetwork ? String(parsed.hostname || "").toLowerCase().replace(/\.+$/, "") : "";
  const port = isNetwork ? String(parsed.port || defaultPortForProtocol(protocol)) : "";
  const origin =
    isNetwork && parsed.origin && parsed.origin !== "null"
      ? String(parsed.origin).toLowerCase().replace(/\.+(?=:\d+$|$)/, "")
      : "";
  return {
    rawUrl,
    protocol,
    isNetwork,
    hostname,
    port,
    origin,
  };
}

function matchesHostPattern(hostname, pattern) {
  const cleanHost = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const cleanPattern = String(pattern || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!cleanHost || !cleanPattern) return false;
  if (cleanPattern.startsWith("*.")) {
    const base = cleanPattern.slice(2);
    if (!base) return false;
    return cleanHost === base || cleanHost.endsWith(`.${base}`);
  }
  return cleanHost === cleanPattern;
}

function matchesDomainRule(info, rawRule) {
  const rule = String(rawRule || "").trim().toLowerCase();
  if (!rule) return false;
  if (rule === "*") return true;

  // Full origin rule (e.g. "https://admin.example.com:8443" or "https://*.bank.com:8443")
  if (rule.includes("://")) {
    if (!info.isNetwork) return false;
    const schemeWildcard = /^(https?|wss?):\/\/(\*\.[^/:]+)(?::(\d+))?\/?$/i.exec(rule);
    if (schemeWildcard) {
      const ruleProto = `${schemeWildcard[1].toLowerCase()}:`;
      const ruleHostPattern = schemeWildcard[2].toLowerCase();
      const rulePort = schemeWildcard[3] || defaultPortForProtocol(ruleProto);
      return (
        info.protocol === ruleProto &&
        info.port === rulePort &&
        matchesHostPattern(info.hostname, ruleHostPattern)
      );
    }
    try {
      const parsedRule = new URL(rule);
      if (!NETWORK_PROTOCOLS.has(parsedRule.protocol)) return false;
      const ruleOrigin = parsedRule.origin.toLowerCase().replace(/\.+(?=:\d+$|$)/, "");
      return info.origin === ruleOrigin;
    } catch {
      return false;
    }
  }

  // Non-network scheme rules (e.g. "about:blank", "file:*", "data:*", "file:")
  if (!info.isNetwork) {
    const loweredUrl = info.rawUrl.toLowerCase();
    if (rule === loweredUrl) return true;
    if (rule === info.protocol || rule === `${info.protocol}*`) return true;
    return false;
  }

  // Optional host:port rule (non-IPv6)
  const hostPort = /^([^:[\]]+):(\d+)$/.exec(rule);
  if (hostPort) {
    return matchesHostPattern(info.hostname, hostPort[1]) && info.port === hostPort[2];
  }

  // Wildcard suffix ("*.bank.com") or exact host ("bank.com")
  return matchesHostPattern(info.hostname, rule);
}

export function checkDomainPolicy(url, policy) {
  const { allowedDomains, deniedDomains } = normalizeDomainPolicy(policy);
  if (allowedDomains.length === 0 && deniedDomains.length === 0) {
    return { allowed: true };
  }

  const rawUrl = String(url ?? "").trim();
  const safeUrl = redactUrlSecrets(rawUrl);
  if (isAboutBlankUrl(rawUrl)) {
    const explicitBlankRule = deniedDomains.find(
      (r) => r === "about:blank" || r === "about:*" || r === "about:" || r === "*"
    );
    if (explicitBlankRule) {
      return {
        allowed: false,
        reason: `URL "${safeUrl || "about:blank"}" matched denied domain rule "${explicitBlankRule}"`,
        matchedRule: explicitBlankRule,
      };
    }
    return { allowed: true };
  }

  const info = parseUrlForDomainPolicy(rawUrl);
  if (!info) {
    if (allowedDomains.length > 0) {
      return {
        allowed: false,
        reason: `invalid URL "${safeUrl}" is not allowed by domain policy`,
        matchedRule: null,
      };
    }
    return { allowed: true };
  }

  for (const rule of deniedDomains) {
    if (matchesDomainRule(info, rule)) {
      return {
        allowed: false,
        reason: `URL "${safeUrl}" matched denied domain rule "${rule}"`,
        matchedRule: rule,
      };
    }
  }

  if (allowedDomains.length > 0) {
    for (const rule of allowedDomains) {
      if (matchesDomainRule(info, rule)) {
        return { allowed: true, matchedRule: rule };
      }
    }
    return {
      allowed: false,
      reason: `URL "${safeUrl}" is not permitted by allowedDomains (${allowedDomains.join(", ")})`,
      matchedRule: null,
    };
  }

  return { allowed: true };
}

export function checkExpectedTarget(url, { expectOrigin = "", expectUrl = "" } = {}) {
  const rawActualUrl = String(url ?? "").trim();
  const safeActualUrl = redactUrlSecrets(rawActualUrl);
  let actualOrigin = "";
  try {
    const parsed = new URL(rawActualUrl);
    if (parsed.origin && parsed.origin !== "null") {
      actualOrigin = parsed.origin.toLowerCase();
    }
  } catch {
    actualOrigin = "";
  }

  const rawExpectOrigin = String(expectOrigin || "").trim();
  if (rawExpectOrigin) {
    let expectedOrigin = "";
    try {
      const parsedExp = new URL(rawExpectOrigin);
      expectedOrigin =
        parsedExp.origin && parsedExp.origin !== "null" ? parsedExp.origin.toLowerCase() : "";
    } catch {
      expectedOrigin = "";
    }
    if (!expectedOrigin) {
      return {
        ok: false,
        reason: `invalid expectOrigin "${rawExpectOrigin}"`,
        actualUrl: safeActualUrl,
        actualOrigin,
        expectedOrigin: rawExpectOrigin,
      };
    }
    if (actualOrigin !== expectedOrigin) {
      return {
        ok: false,
        reason: `target origin mismatch: expected "${expectedOrigin}", got "${actualOrigin || safeActualUrl || "(empty)"}"`,
        actualUrl: safeActualUrl,
        actualOrigin,
        expectedOrigin,
      };
    }
  }

  const rawExpectUrl = String(expectUrl || "").trim();
  if (rawExpectUrl) {
    let matched = false;
    if (rawExpectUrl.includes("*")) {
      const escaped = rawExpectUrl.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      matched = new RegExp(`^${escaped}$`).test(rawActualUrl);
    } else {
      matched = rawActualUrl === rawExpectUrl || rawActualUrl.startsWith(rawExpectUrl);
    }
    if (!matched) {
      return {
        ok: false,
        reason: `target URL mismatch: expected "${rawExpectUrl}", got "${safeActualUrl || "(empty)"}"`,
        actualUrl: safeActualUrl,
        actualOrigin,
        expectedUrl: rawExpectUrl,
      };
    }
  }

  return { ok: true, actualUrl: safeActualUrl, actualOrigin };
}

function redactParamString(rawParams) {
  if (!rawParams) return { changed: false, value: rawParams };
  const parts = rawParams.split("&");
  let changed = false;
  const out = parts.map((part) => {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) return part;
    const rawKey = part.slice(0, eqIdx);
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, " "));
    } catch {}
    if (SENSITIVE_QUERY_PARAM_RE.test(decodedKey.trim())) {
      changed = true;
      return `${rawKey}=REDACTED`;
    }
    return part;
  });
  return { changed, value: changed ? out.join("&") : rawParams };
}

export function redactUrlSecrets(rawUrl) {
  const input = String(rawUrl ?? "");
  if (!input) return "";

  let parsed;
  let isRelative = false;
  try {
    parsed = new URL(input);
  } catch {
    if (input.startsWith("/") || input.includes("?")) {
      try {
        parsed = new URL(input, "http://pw-chrome.invalid");
        isRelative = true;
      } catch {
        return input;
      }
    } else {
      return input;
    }
  }

  let changed = false;
  if (!isRelative && (parsed.username || parsed.password)) {
    parsed.username = "REDACTED";
    parsed.password = "";
    changed = true;
  }

  let nextSearch = parsed.search;
  if (parsed.search && parsed.search.length > 1) {
    const res = redactParamString(parsed.search.slice(1));
    if (res.changed) {
      nextSearch = `?${res.value}`;
      changed = true;
    }
  }

  let nextHash = parsed.hash;
  if (parsed.hash && parsed.hash.length > 1 && parsed.hash.includes("=")) {
    const res = redactParamString(parsed.hash.slice(1));
    if (res.changed) {
      nextHash = `#${res.value}`;
      changed = true;
    }
  }

  if (!changed) return input;

  if (isRelative) {
    return `${parsed.pathname}${nextSearch}${nextHash}`;
  }
  parsed.search = "";
  parsed.hash = "";
  return `${parsed.toString()}${nextSearch}${nextHash}`;
}

export function redactHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const out = {};
  for (const [key, val] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_NAME_RE.test(String(key).trim())) {
      out[key] = "REDACTED";
    } else {
      out[key] = val;
    }
  }
  return out;
}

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
