/**
 * lib/cdp-tools.mjs - Zero-dependency Phase 3 direct CDP tools for pw-chrome:
 *   - CdpToolsClient & withCdpClient (lightweight raw-CDP client over bridge WS)
 *   - Token-smart ARIA snapshot formatter + zero-WASM incremental line diff
 *   - Article-prioritized visible page text extractor
 *   - Native compositor-scaled / cropped / JPEG-WebP-PNG screenshot capture
 *   - Single-round-trip sequential batch runner (up to 50 steps)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { wsConnect } from "./ipc.mjs";
import * as cdpPolicy from "./cdp-policy.mjs";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BATCH_STEPS = 50;
const MAX_DIFF_MYERS_LINES = 2000;
const MAX_DIFF_MYERS_D = 512;
const MAX_CACHE_TREE_CHARS = 512_000;

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

const STRUCTURAL_CONTEXT_ROLES = new Set([
  "heading",
  "navigation",
  "main",
  "dialog",
  "alertdialog",
  "form",
  "region",
]);

const PROMOTE_WRAPPER_ROLES = new Set([
  "rootwebarea",
  "webarea",
  "generic",
  "none",
  "presentation",
  "layouttable",
  "layouttablerow",
  "layouttablecell",
  "section",
  "div",
  "paragraph",
  "group",
]);

const SKIP_NOISE_ROLES = new Set([
  "inlinetextbox",
  "linebreak",
]);

const VALUE_INPUT_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
  "slider",
  "textarea",
]);

const CONTAINER_LANDMARK_ROLES = new Set([
  "rootwebarea",
  "webarea",
  "document",
  "main",
  "navigation",
  "region",
  "dialog",
  "alertdialog",
  "form",
  "article",
  "banner",
  "contentinfo",
  "complementary",
  "list",
  "table",
  "grid",
  "tree",
  "menu",
  "menubar",
  "toolbar",
  "tablist",
]);

const NAMED_KEY_DEFS = Object.freeze({
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
});

// ---------------------------------------------------------------------------
// Policy & Target Guard Helpers (delegates to lib/cdp-policy.mjs when present)
// ---------------------------------------------------------------------------

function normalizeDomainList(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(",");
  const out = [];
  for (const item of arr) {
    const s = String(item || "").trim().toLowerCase();
    if (s) out.push(s);
  }
  return out;
}

function matchDomainRule(parsed, rule) {
  if (!rule) return false;
  if (rule.includes("://")) {
    try {
      return parsed.origin.toLowerCase() === new URL(rule).origin.toLowerCase();
    } catch {
      return false;
    }
  }
  const host = parsed.hostname.toLowerCase();
  if (rule.startsWith("*.")) {
    const suffix = rule.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === rule;
}

function redactUrl(rawUrl) {
  const s = String(rawUrl ?? "");
  if (!s) return "";
  if (typeof cdpPolicy.redactUrlSecrets === "function") {
    return cdpPolicy.redactUrlSecrets(s);
  }
  return s;
}

function sanitizeErrorReason(reason, rawUrl, safeUrl) {
  const msg = String(reason || "");
  if (!msg || !rawUrl || rawUrl === safeUrl) return msg;
  return msg.split(rawUrl).join(safeUrl);
}

function fallbackCheckDomainPolicy(url, policy) {
  const allowedDomains = normalizeDomainList(policy?.allowedDomains);
  const deniedDomains = normalizeDomainList(policy?.deniedDomains);
  if (allowedDomains.length === 0 && deniedDomains.length === 0) {
    return { allowed: true };
  }
  const raw = String(url || "").trim();
  const safeRaw = redactUrl(raw);
  if (!raw || raw.toLowerCase() === "about:blank") {
    if (deniedDomains.includes("about:blank")) {
      return {
        allowed: false,
        reason: `URL '${safeRaw || "about:blank"}' is denied by domain policy (about:blank)`,
        matchedRule: "about:blank",
      };
    }
    return { allowed: true };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      allowed: false,
      reason: `URL '${safeRaw}' is not a valid URL for domain policy evaluation`,
      matchedRule: null,
    };
  }
  for (const rule of deniedDomains) {
    if (matchDomainRule(parsed, rule)) {
      return {
        allowed: false,
        reason: `URL '${safeRaw}' matches denied domain rule '${rule}'`,
        matchedRule: rule,
      };
    }
  }
  if (allowedDomains.length > 0) {
    for (const rule of allowedDomains) {
      if (matchDomainRule(parsed, rule)) {
        return { allowed: true, matchedRule: rule };
      }
    }
    return {
      allowed: false,
      reason: `URL '${safeRaw}' is not in allowed domains (${allowedDomains.join(", ")})`,
      matchedRule: null,
    };
  }
  return { allowed: true };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function fallbackCheckExpectedTarget(url, { expectOrigin = "", expectUrl = "" } = {}) {
  const actualUrl = String(url || "");
  const safeActualUrl = redactUrl(actualUrl);
  let actualOrigin = "";
  try {
    actualOrigin = new URL(actualUrl).origin;
  } catch {
    actualOrigin = "";
  }
  const expOriginRaw = String(expectOrigin || "").trim();
  if (expOriginRaw) {
    let expectedOrigin = expOriginRaw;
    try {
      expectedOrigin = new URL(expOriginRaw).origin;
    } catch {
      expectedOrigin = expOriginRaw;
    }
    if (!actualOrigin || actualOrigin.toLowerCase() !== expectedOrigin.toLowerCase()) {
      return {
        ok: false,
        reason: `target origin mismatch: expected '${expectedOrigin}', got '${actualOrigin || safeActualUrl}'`,
        actualUrl: safeActualUrl,
        actualOrigin,
        expectedOrigin,
      };
    }
  }
  const expUrlRaw = String(expectUrl || "").trim();
  if (expUrlRaw) {
    let matched = false;
    if (expUrlRaw.includes("*")) {
      const reStr = `^${expUrlRaw.split("*").map(escapeRegExp).join(".*")}$`;
      matched = new RegExp(reStr).test(actualUrl);
    } else {
      matched = actualUrl === expUrlRaw || actualUrl.startsWith(expUrlRaw);
    }
    if (!matched) {
      return {
        ok: false,
        reason: `target URL mismatch: expected '${redactUrl(expUrlRaw)}', got '${safeActualUrl}'`,
        actualUrl: safeActualUrl,
        actualOrigin,
        expectedUrl: redactUrl(expUrlRaw),
      };
    }
  }
  return { ok: true, actualUrl: safeActualUrl, actualOrigin };
}

function evaluateDomainPolicy(url, policy) {
  if (!policy) return { allowed: true };
  if (typeof cdpPolicy.checkDomainPolicy === "function") {
    return cdpPolicy.checkDomainPolicy(url, policy);
  }
  return fallbackCheckDomainPolicy(url, policy);
}

function evaluateExpectedTarget(url, opts) {
  if (!opts?.expectOrigin && !opts?.expectUrl) {
    return { ok: true, actualUrl: redactUrl(url), actualOrigin: deriveOrigin(url) };
  }
  if (typeof cdpPolicy.checkExpectedTarget === "function") {
    return cdpPolicy.checkExpectedTarget(url, opts);
  }
  return fallbackCheckExpectedTarget(url, opts);
}

function assertExpectedTarget(url, { expectOrigin = "", expectUrl = "" } = {}) {
  if (!expectOrigin && !expectUrl) return;
  const rawUrl = String(url || "");
  const check = evaluateExpectedTarget(rawUrl, { expectOrigin, expectUrl });
  if (!check.ok) {
    const safeActualUrl = redactUrl(check.actualUrl !== undefined ? check.actualUrl : rawUrl);
    const reason = sanitizeErrorReason(check.reason || "target mismatch", rawUrl, safeActualUrl);
    const err = new Error(reason);
    err.code = "TARGET_MISMATCH";
    if (check.actualUrl !== undefined) err.actualUrl = safeActualUrl;
    if (check.actualOrigin !== undefined) err.actualOrigin = check.actualOrigin;
    if (check.expectedOrigin !== undefined) err.expectedOrigin = check.expectedOrigin;
    if (check.expectedUrl !== undefined) err.expectedUrl = redactUrl(check.expectedUrl);
    throw err;
  }
}

function assertDomainPolicy(url, domainPolicy) {
  if (!domainPolicy) return;
  const rawUrl = String(url || "");
  const check = evaluateDomainPolicy(rawUrl, domainPolicy);
  if (!check.allowed) {
    const safeUrl = redactUrl(rawUrl);
    const reason = sanitizeErrorReason(check.reason || `domain blocked: ${safeUrl}`, rawUrl, safeUrl);
    const err = new Error(reason);
    err.code = "DOMAIN_BLOCKED";
    err.url = safeUrl;
    err.matchedRule = check.matchedRule ?? null;
    throw err;
  }
}

function deriveOrigin(url) {
  try {
    const u = new URL(String(url || ""));
    return u.origin && u.origin !== "null" ? u.origin : "";
  } catch {
    return "";
  }
}

function hasActiveDomainPolicy(policy) {
  if (!policy || typeof policy !== "object") return false;
  if (typeof cdpPolicy.normalizeDomainPolicy === "function") {
    const norm = cdpPolicy.normalizeDomainPolicy(policy);
    return norm.allowedDomains.length > 0 || norm.deniedDomains.length > 0;
  }
  const a = normalizeDomainList(policy.allowedDomains ?? policy.allowed_domains);
  const d = normalizeDomainList(policy.deniedDomains ?? policy.denied_domains);
  return a.length > 0 || d.length > 0;
}

// ---------------------------------------------------------------------------
// 1. CdpToolsClient & withCdpClient
// ---------------------------------------------------------------------------

export class CdpToolsClient {
  constructor(cdpUrl, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.cdpUrl = String(cdpUrl || "");
    this.defaultTimeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.ws = null;
    this.sessionId = null;
    this.targetInfo = null;
    this.closed = false;
    this._secondarySession = false;
    this._nextId = 1;
    this._pending = new Map();
    this._eventHandlers = new Set();
    this._waiters = new Set();
  }

  async connect() {
    if (this.ws && !this.closed) return this;
    this.closed = false;
    const ws = await wsConnect(this.cdpUrl, { timeoutMs: this.defaultTimeoutMs });
    this.ws = ws;

    ws.on("message", (raw) => this._onMessage(raw));
    ws.on("close", (_code, reason) => {
      this._handleDisconnect(new Error(`CDP WebSocket closed${reason ? `: ${reason}` : ""}`));
    });
    ws.on("error", (err) => {
      this._handleDisconnect(err instanceof Error ? err : new Error(String(err)));
    });

    const unsubAuto = this.onEvent((evt) => {
      if (evt.method !== "Target.attachedToTarget") return;
      const sid = evt.params?.sessionId;
      const info = evt.params?.targetInfo || null;
      if (!sid) return;
      const isPage = info?.type === "page";
      if (!this.sessionId || (isPage && this.targetInfo?.type !== "page")) {
        this.sessionId = sid;
        this.targetInfo = info;
        this._secondarySession = false;
      }
    });

    try {
      try {
        await this.sendRoot(
          "Target.setAutoAttach",
          {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
          },
          { timeoutMs: this.defaultTimeoutMs }
        );
      } catch {
        // Direct page-level WS endpoints may not expose browser-level Target.setAutoAttach.
      } finally {
        unsubAuto();
      }

      if (!this.sessionId) {
        try {
          const targetsRes = await this.sendRoot("Target.getTargets", {}, { timeoutMs: this.defaultTimeoutMs });
          const infos = Array.isArray(targetsRes?.targetInfos) ? targetsRes.targetInfos : [];
          const picked = infos.find((t) => t?.type === "page") || infos[0];
          if (picked?.targetId && !this.sessionId) {
            const attached = await this.sendRoot(
              "Target.attachToTarget",
              { targetId: picked.targetId, flatten: true },
              { timeoutMs: this.defaultTimeoutMs }
            );
            if (attached?.sessionId) {
              this.sessionId = attached.sessionId;
              this.targetInfo = picked;
              this._secondarySession = true;
            }
          }
        } catch {
          // Allow direct page-level WS endpoints without Target domain multiplexing.
        }
      }
    } catch (err) {
      unsubAuto();
      await this.close().catch(() => {});
      throw err;
    }

    return this;
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }
    if (msg && msg.id !== undefined && msg.id !== null) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `CDP error on ${pending.method}`);
        if (msg.error.code !== undefined) err.code = msg.error.code;
        err.cdpError = msg.error;
        pending.reject(err);
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (msg && typeof msg.method === "string") {
      const evt = {
        method: msg.method,
        params: msg.params && typeof msg.params === "object" ? msg.params : {},
        sessionId: msg.sessionId || null,
      };
      if (evt.method === "Target.detachedFromTarget" && evt.params?.sessionId === this.sessionId) {
        this.sessionId = null;
      }
      for (const handler of [...this._eventHandlers]) {
        try {
          handler(evt);
        } catch {
          // Never let a listener exception break message dispatch.
        }
      }
      for (const waiter of [...this._waiters]) {
        if (waiter.method && waiter.method !== evt.method) continue;
        let matched = true;
        if (typeof waiter.pred === "function") {
          try {
            matched = Boolean(waiter.pred(evt.params, evt));
          } catch {
            matched = false;
          }
        }
        if (matched) {
          this._waiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve(evt);
        }
      }
    }
  }

  _handleDisconnect(err) {
    this.closed = true;
    for (const [, pending] of this._pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pending.clear();
    for (const waiter of this._waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this._waiters.clear();
  }

  send(method, params = {}, { sessionId = this.sessionId, timeoutMs = this.defaultTimeoutMs } = {}) {
    if (this.closed || !this.ws || this.ws.closed) {
      return Promise.reject(new Error(`CDP client is closed (cannot send ${method})`));
    }
    const id = this._nextId++;
    const payload = { id, method, params: params || {} };
    if (sessionId) payload.sessionId = sessionId;

    const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new Error(`CDP command timeout (${method}, ${effectiveTimeout}ms)`));
      }, effectiveTimeout);
      timer.unref?.();

      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  sendRoot(method, params = {}, { timeoutMs = this.defaultTimeoutMs } = {}) {
    return this.send(method, params, { sessionId: null, timeoutMs });
  }

  onEvent(handler) {
    if (typeof handler !== "function") {
      throw new TypeError("onEvent handler must be a function");
    }
    this._eventHandlers.add(handler);
    return () => {
      this._eventHandlers.delete(handler);
    };
  }

  _waitForEventCancellable(method, pred = null, timeoutMs = this.defaultTimeoutMs) {
    if (this.closed || !this.ws || this.ws.closed) {
      return {
        promise: Promise.reject(new Error(`CDP client is closed while waiting for ${method}`)),
        cancel: () => {},
      };
    }
    const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.defaultTimeoutMs;
    let waiter = null;
    const promise = new Promise((resolve, reject) => {
      waiter = {
        method,
        pred,
        resolve,
        reject,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        if (!this._waiters.has(waiter)) return;
        this._waiters.delete(waiter);
        reject(new Error(`timed out waiting for CDP event ${method} (${effectiveTimeout}ms)`));
      }, effectiveTimeout);
      waiter.timer.unref?.();
      this._waiters.add(waiter);
    });
    const cancel = () => {
      if (!waiter || !this._waiters.has(waiter)) return;
      this._waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    };
    return { promise, cancel };
  }

  waitForEvent(method, pred = null, timeoutMs = this.defaultTimeoutMs) {
    return this._waitForEventCancellable(method, pred, timeoutMs).promise;
  }

  async close() {
    if (this.closed) return;
    const ws = this.ws;
    const shouldDetach = Boolean(this._secondarySession && this.sessionId && ws && !ws.closed);
    const sidToDetach = this.sessionId;
    if (shouldDetach) {
      try {
        await this.sendRoot("Target.detachFromTarget", { sessionId: sidToDetach }, { timeoutMs: 1000 });
      } catch {
        // Best-effort detach before closing socket.
      }
    }
    this._handleDisconnect(new Error("CDP client closed"));
    this.sessionId = null;
    if (ws && !ws.closed) {
      try {
        ws.close(1000, "cdp-tools done");
      } catch {
        // Ignore socket teardown races.
      }
    }
  }
}

export async function withCdpClient(cdpUrl, fn, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const client = new CdpToolsClient(cdpUrl, { timeoutMs });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 2. Token-Smart ARIA Snapshot + Zero-WASM Incremental Diff
// ---------------------------------------------------------------------------

function cleanInlineText(raw) {
  if (raw === undefined || raw === null) return "";
  return String(raw).replace(/\s+/g, " ").trim();
}

function extractAxField(field) {
  if (field === undefined || field === null) return "";
  if (typeof field === "object" && "value" in field) {
    return field.value === undefined || field.value === null ? "" : String(field.value);
  }
  return String(field);
}

function extractAxProperties(props) {
  const map = new Map();
  if (!Array.isArray(props)) return map;
  for (const p of props) {
    if (!p || !p.name) continue;
    const val = p.value && typeof p.value === "object" && "value" in p.value ? p.value.value : p.value;
    map.set(String(p.name), val);
  }
  return map;
}

function formatNodeFlags(propMap) {
  const flags = [];
  const level = propMap.get("level");
  if (typeof level === "number" && Number.isFinite(level) && level > 0) {
    flags.push(`level=${level}`);
  }
  if (propMap.get("focused") === true) flags.push("focused");
  if (propMap.get("disabled") === true) flags.push("disabled");
  if (propMap.get("required") === true) flags.push("required");
  if (propMap.get("readonly") === true) flags.push("readonly");
  if (propMap.get("selected") === true) flags.push("selected");

  const checked = propMap.get("checked");
  if (checked === true || checked === "true") flags.push("checked");
  else if (checked === "mixed") flags.push("checked=mixed");

  const pressed = propMap.get("pressed");
  if (pressed === true || pressed === "true") flags.push("pressed");
  else if (pressed === "mixed") flags.push("pressed=mixed");

  const expanded = propMap.get("expanded");
  if (expanded === true) flags.push("expanded");
  else if (expanded === false) flags.push("expanded=false");

  const invalid = propMap.get("invalid");
  if (invalid && invalid !== "false") flags.push("invalid");

  return flags;
}

function truncateAtLineBoundary(text, maxChars) {
  const str = String(text ?? "");
  const total = str.length;
  if (!Number.isFinite(maxChars) || maxChars <= 0 || total <= maxChars) {
    return { text: str, totalChars: total, truncated: false };
  }
  const lines = str.split("\n");
  const kept = [];
  let len = 0;
  for (const line of lines) {
    const addLen = kept.length === 0 ? line.length : line.length + 1;
    if (len + addLen > maxChars) {
      if (kept.length === 0) {
        kept.push(line.slice(0, maxChars));
        len = kept[0].length;
      }
      break;
    }
    kept.push(line);
    len += addLen;
  }
  const body = kept.join("\n");
  const shown = body.length;
  return {
    text: `${body}\n... [truncated: showing ${shown}/${total} chars]`,
    totalChars: total,
    truncated: true,
  };
}

function buildAriaNodeGraph(nodes) {
  const byId = new Map();
  const childMap = new Map();
  const hasParent = new Set();

  for (const node of nodes) {
    if (!node || node.nodeId === undefined || node.nodeId === null) continue;
    const id = String(node.nodeId);
    byId.set(id, node);
    childMap.set(id, []);
  }

  for (const node of nodes) {
    if (!node || node.nodeId === undefined || node.nodeId === null) continue;
    const id = String(node.nodeId);
    const list = childMap.get(id);
    if (Array.isArray(node.childIds)) {
      for (const rawCid of node.childIds) {
        const cid = String(rawCid);
        if (!byId.has(cid) || cid === id) continue;
        if (!list.includes(cid)) list.push(cid);
        hasParent.add(cid);
      }
    }
  }

  // Also link parentId pointers if parent.childIds omitted them.
  for (const node of nodes) {
    if (!node || node.nodeId === undefined || node.nodeId === null) continue;
    if (node.parentId === undefined || node.parentId === null) continue;
    const id = String(node.nodeId);
    const pid = String(node.parentId);
    if (pid === id || !byId.has(pid)) continue;
    const pChildren = childMap.get(pid);
    if (!pChildren.includes(id)) pChildren.push(id);
    hasParent.add(id);
  }

  const roots = [];
  for (const id of byId.keys()) {
    if (!hasParent.has(id)) roots.push(id);
  }
  if (roots.length === 0 && byId.size > 0) {
    roots.push(byId.keys().next().value);
  }
  return { byId, childMap, roots };
}

function parseAxNode(node) {
  const roleRaw = cleanInlineText(extractAxField(node.role));
  const roleLow = roleRaw.toLowerCase();
  const name = cleanInlineText(extractAxField(node.name));
  const value = cleanInlineText(extractAxField(node.value));
  const props = extractAxProperties(node.properties);
  const url = cleanInlineText(props.get("url"));
  const placeholder = cleanInlineText(props.get("placeholder"));
  const flags = formatNodeFlags(props);
  return {
    ignored: Boolean(node.ignored),
    roleRaw,
    roleLow,
    name,
    value,
    url,
    placeholder,
    flags,
    focused: props.get("focused") === true,
  };
}

function formatSingleAriaLine(parsed, indentLevel) {
  const indent = "  ".repeat(indentLevel);
  const displayRole = parsed.roleLow === "statictext" ? "text" : parsed.roleRaw || "unknown";
  let line = `${indent}- ${displayRole}`;
  if (parsed.name) {
    line += ` ${JSON.stringify(parsed.name)}`;
  }
  if (parsed.value && (parsed.value !== parsed.name || VALUE_INPUT_ROLES.has(parsed.roleLow))) {
    line += ` value=${JSON.stringify(parsed.value)}`;
  }
  if (parsed.url) {
    line += ` url=${JSON.stringify(parsed.url)}`;
  }
  if (parsed.placeholder && parsed.placeholder !== parsed.name) {
    line += ` placeholder=${JSON.stringify(parsed.placeholder)}`;
  }
  if (parsed.flags.length > 0) {
    line += ` [${parsed.flags.join(", ")}]`;
  }
  return line;
}

function formatAriaTreeDetailed(nodes, { interactive = false, depth = 15, maxChars = 30000 } = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { text: "", totalChars: 0, truncated: false };
  }
  const maxDepth = Math.max(0, Number.isFinite(Number(depth)) ? Number(depth) : 15);
  if (maxDepth === 0) {
    return { text: "", totalChars: 0, truncated: false };
  }

  const { byId, childMap, roots } = buildAriaNodeGraph(nodes);
  const parsedMap = new Map();
  for (const [id, node] of byId.entries()) {
    parsedMap.set(id, parseAxNode(node));
  }

  const lines = [];

  if (interactive) {
    // Pass 1: determine which nodes contain interactive descendants.
    const hasInteractiveMemo = new Map();
    const visitingMemo = new Set();

    const subtreeHasInteractive = (id) => {
      if (hasInteractiveMemo.has(id)) return hasInteractiveMemo.get(id);
      if (visitingMemo.has(id)) return false;
      visitingMemo.add(id);
      const p = parsedMap.get(id);
      let found = Boolean(p && !p.ignored && (INTERACTIVE_ROLES.has(p.roleLow) || p.focused));
      if (!found) {
        for (const cid of childMap.get(id) || []) {
          if (subtreeHasInteractive(cid)) {
            found = true;
            break;
          }
        }
      }
      visitingMemo.delete(id);
      hasInteractiveMemo.set(id, found);
      return found;
    };

    const visited = new Set();
    const walkInteractive = (id, level) => {
      if (visited.has(id) || level >= maxDepth) return;
      visited.add(id);
      const p = parsedMap.get(id);
      if (!p || SKIP_NOISE_ROLES.has(p.roleLow)) return;

      const children = childMap.get(id) || [];
      const isInteractive = !p.ignored && (INTERACTIVE_ROLES.has(p.roleLow) || p.focused);
      const isHeading = !p.ignored && p.roleLow === "heading" && Boolean(p.name);
      const isLandmark =
        !p.ignored &&
        STRUCTURAL_CONTEXT_ROLES.has(p.roleLow) &&
        p.roleLow !== "heading" &&
        children.some((cid) => subtreeHasInteractive(cid));

      if (isInteractive) {
        lines.push(formatSingleAriaLine(p, level));
        for (const cid of children) {
          if (subtreeHasInteractive(cid)) {
            walkInteractive(cid, level + 1);
          }
        }
        return;
      }

      if (isHeading) {
        lines.push(formatSingleAriaLine(p, level));
        for (const cid of children) {
          if (subtreeHasInteractive(cid)) {
            walkInteractive(cid, level + 1);
          }
        }
        return;
      }

      if (isLandmark) {
        lines.push(formatSingleAriaLine(p, level));
        for (const cid of children) {
          walkInteractive(cid, level + 1);
        }
        return;
      }

      // Promote children through ignored/wrapper/non-interactive containers.
      for (const cid of children) {
        walkInteractive(cid, level);
      }
    };

    for (const rid of roots) {
      walkInteractive(rid, 0);
    }
  } else {
    const visited = new Set();
    const walkFull = (id, level, parentName) => {
      if (visited.has(id) || level >= maxDepth) return;
      visited.add(id);
      const p = parsedMap.get(id);
      if (!p || SKIP_NOISE_ROLES.has(p.roleLow)) return;

      const children = childMap.get(id) || [];

      if (p.ignored) {
        for (const cid of children) walkFull(cid, level, parentName);
        return;
      }

      if (p.roleLow === "rootwebarea" || p.roleLow === "webarea") {
        if (children.length > 0) {
          for (const cid of children) walkFull(cid, level, "");
          return;
        }
      }

      if (p.roleLow === "statictext") {
        if (!p.name) return;
        if (parentName && (parentName === p.name || parentName.includes(p.name))) return;
        lines.push(formatSingleAriaLine(p, level));
        return;
      }

      const hasNotableContent = Boolean(p.name || p.value || p.url || p.placeholder || p.flags.length > 0);
      if (PROMOTE_WRAPPER_ROLES.has(p.roleLow) && !hasNotableContent) {
        for (const cid of children) walkFull(cid, level, parentName);
        return;
      }

      if (!p.roleRaw && !hasNotableContent) {
        for (const cid of children) walkFull(cid, level, parentName);
        return;
      }

      lines.push(formatSingleAriaLine(p, level));
      const nextParentName = CONTAINER_LANDMARK_ROLES.has(p.roleLow) ? "" : p.name;
      for (const cid of children) {
        walkFull(cid, level + 1, nextParentName);
      }
    };

    for (const rid of roots) {
      walkFull(rid, 0, "");
    }
  }

  return truncateAtLineBoundary(lines.join("\n"), maxChars);
}

export function formatAriaTree(nodes, { interactive = false, depth = 15, maxChars = 30000 } = {}) {
  return formatAriaTreeDetailed(nodes, { interactive, depth, maxChars }).text;
}

// ---------------------------------------------------------------------------
// Pure JS Line-Based Myers + O(N) Anchor-Matched Diff
// ---------------------------------------------------------------------------

function splitLines(text) {
  const s = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (s === "") return [];
  return s.split("\n");
}

function myersDiffCore(a, b, maxD = MAX_DIFF_MYERS_D) {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        const ops = [];
        let bx = n;
        let by = m;
        for (let bd = d; bd > 0; bd--) {
          const prevV = trace[bd];
          const bk = bx - by;
          let prevK;
          if (bk === -bd || (bk !== bd && prevV[offset + bk - 1] < prevV[offset + bk + 1])) {
            prevK = bk + 1;
          } else {
            prevK = bk - 1;
          }
          const prevX = prevV[offset + prevK];
          const prevY = prevX - prevK;
          while (bx > prevX && by > prevY) {
            ops.push({ type: "equal", line: a[bx - 1] });
            bx--;
            by--;
          }
          if (bx === prevX) {
            ops.push({ type: "ins", line: b[by - 1] });
            by--;
          } else {
            ops.push({ type: "del", line: a[bx - 1] });
            bx--;
          }
        }
        while (bx > 0 && by > 0) {
          ops.push({ type: "equal", line: a[bx - 1] });
          bx--;
          by--;
        }
        ops.reverse();
        return ops;
      }
    }
  }
  return null;
}

function linearWindowDiff(a, b, windowSize = 48) {
  const ops = [];
  const n = a.length;
  const m = b.length;
  let i = 0;
  let j = 0;

  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: "equal", line: a[i] });
      i++;
      j++;
      continue;
    }

    let bestDa = -1;
    let bestDb = -1;
    let bestCost = Infinity;
    const maxDa = Math.min(windowSize, n - i);
    const maxDb = Math.min(windowSize, m - j);

    for (let da = 0; da < maxDa && da < bestCost; da++) {
      const target = a[i + da];
      for (let db = 0; db < maxDb && da + db < bestCost; db++) {
        if (target === b[j + db]) {
          bestDa = da;
          bestDb = db;
          bestCost = da + db;
          break;
        }
      }
    }

    if (bestDa >= 0) {
      for (let k = 0; k < bestDa; k++) ops.push({ type: "del", line: a[i + k] });
      for (let k = 0; k < bestDb; k++) ops.push({ type: "ins", line: b[j + k] });
      i += bestDa;
      j += bestDb;
    } else {
      ops.push({ type: "del", line: a[i] });
      ops.push({ type: "ins", line: b[j] });
      i++;
      j++;
    }
  }

  while (i < n) ops.push({ type: "del", line: a[i++] });
  while (j < m) ops.push({ type: "ins", line: b[j++] });
  return ops;
}

export function diffAriaSnapshots(prevText, nextText) {
  const prevLines = splitLines(prevText);
  const nextLines = splitLines(nextText);

  let prefix = 0;
  const minLen = Math.min(prevLines.length, nextLines.length);
  while (prefix < minLen && prevLines[prefix] === nextLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midPrev = prevLines.slice(prefix, prevLines.length - suffix);
  const midNext = nextLines.slice(prefix, nextLines.length - suffix);

  if (midPrev.length === 0 && midNext.length === 0) {
    return {
      diffText: "",
      changedLines: 0,
      addedLines: 0,
      removedLines: 0,
      ratio: 0,
    };
  }

  let midOps = null;
  if (
    prevLines.length <= MAX_DIFF_MYERS_LINES &&
    nextLines.length <= MAX_DIFF_MYERS_LINES &&
    midPrev.length <= MAX_DIFF_MYERS_LINES &&
    midNext.length <= MAX_DIFF_MYERS_LINES
  ) {
    midOps = myersDiffCore(midPrev, midNext, MAX_DIFF_MYERS_D);
  }
  if (!midOps) {
    midOps = linearWindowDiff(midPrev, midNext);
  }

  // Reconstruct full annotated ops with 1-based line numbers for hunk headers.
  const allOps = [];
  let oldLine = 1;
  let newLine = 1;
  for (let i = 0; i < prefix; i++) {
    allOps.push({ type: "equal", line: prevLines[i], oldLine: oldLine++, newLine: newLine++ });
  }
  for (const op of midOps) {
    if (op.type === "equal") {
      allOps.push({ type: "equal", line: op.line, oldLine: oldLine++, newLine: newLine++ });
    } else if (op.type === "del") {
      allOps.push({ type: "del", line: op.line, oldLine: oldLine++, newLine });
    } else {
      allOps.push({ type: "ins", line: op.line, oldLine, newLine: newLine++ });
    }
  }
  for (let i = prevLines.length - suffix; i < prevLines.length; i++) {
    allOps.push({ type: "equal", line: prevLines[i], oldLine: oldLine++, newLine: newLine++ });
  }

  let addedLines = 0;
  let removedLines = 0;
  const changeIndices = [];
  for (let idx = 0; idx < allOps.length; idx++) {
    const t = allOps[idx].type;
    if (t === "ins") {
      addedLines++;
      changeIndices.push(idx);
    } else if (t === "del") {
      removedLines++;
      changeIndices.push(idx);
    }
  }

  const changedLines = addedLines + removedLines;
  const totalLines = prevLines.length + nextLines.length;
  const ratio = totalLines === 0 ? 0 : Math.min(1, changedLines / totalLines);

  // Build unified hunks with 1 line of surrounding context.
  const context = 1;
  const hunks = [];
  let hStart = -1;
  let hEnd = -1;
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - context);
    const end = Math.min(allOps.length - 1, idx + context);
    if (hStart === -1) {
      hStart = start;
      hEnd = end;
    } else if (start <= hEnd + 1) {
      hEnd = Math.max(hEnd, end);
    } else {
      hunks.push([hStart, hEnd]);
      hStart = start;
      hEnd = end;
    }
  }
  if (hStart !== -1) hunks.push([hStart, hEnd]);

  const outLines = [];
  for (const [start, end] of hunks) {
    const slice = allOps.slice(start, end + 1);
    const oldStart = slice[0].oldLine;
    const newStart = slice[0].newLine;
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.type === "equal") {
        oldCount++;
        newCount++;
      } else if (op.type === "del") {
        oldCount++;
      } else {
        newCount++;
      }
    }
    outLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      if (op.type === "equal") outLines.push(`  ${op.line}`);
      else if (op.type === "del") outLines.push(`- ${op.line}`);
      else outLines.push(`+ ${op.line}`);
    }
  }

  return {
    diffText: outLines.join("\n"),
    changedLines,
    addedLines,
    removedLines,
    ratio,
  };
}

// ---------------------------------------------------------------------------
// Snapshot Cache Helpers & captureAriaSnapshot
// ---------------------------------------------------------------------------

function snapshotCachePath(stateDir, cacheKey) {
  if (!stateDir || !cacheKey) return "";
  const hash = crypto.createHash("sha256").update(String(cacheKey)).digest("hex").slice(0, 24);
  return path.join(stateDir, "snapshots", `${hash}.json`);
}

function readSnapshotCache(cacheFile) {
  if (!cacheFile) return null;
  try {
    const raw = fs.readFileSync(cacheFile, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeSnapshotCacheAtomic(cacheFile, payload) {
  if (!cacheFile) return;
  const dir = path.dirname(cacheFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpFile = `${cacheFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpFile, 0o600);
  } catch {
    // Ignore chmod failures on non-POSIX filesystems.
  }
  fs.renameSync(tmpFile, cacheFile);
}

async function evalJs(client, expression, { awaitPromise = false } = {}) {
  const res = await client.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (res?.exceptionDetails) {
    const msg =
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      "JavaScript evaluation error";
    throw new Error(msg);
  }
  return res?.result?.value;
}

async function getPageMeta(client) {
  const val = await evalJs(
    client,
    `(() => ({
      url: typeof location !== "undefined" ? String(location.href || "") : "",
      title: typeof document !== "undefined" ? String(document.title || "") : "",
      origin: typeof location !== "undefined" ? String(location.origin || "") : ""
    }))()`
  );
  const url = String(val?.url || "");
  const title = String(val?.title || "");
  const rawOrigin = String(val?.origin || "");
  const origin = rawOrigin && rawOrigin !== "null" ? rawOrigin : deriveOrigin(url);
  return { url, title, origin };
}

async function captureAriaSnapshotWithClient(
  client,
  {
    interactive = false,
    depth = 15,
    maxChars = 30000,
    diff = false,
    full = false,
    cacheKey = "",
    stateDir = "",
    expectOrigin = "",
    expectUrl = "",
  } = {}
) {
  const meta = await getPageMeta(client);
  assertExpectedTarget(meta.url, { expectOrigin, expectUrl });

  let axRes;
  try {
    axRes = await client.send("Accessibility.getFullAXTree", {});
  } catch {
    await client.send("Accessibility.enable", {}).catch(() => {});
    axRes = await client.send("Accessibility.getFullAXTree", {});
  }
  const nodes = Array.isArray(axRes?.nodes) ? axRes.nodes : [];

  const fullFormatted = formatAriaTreeDetailed(nodes, {
    interactive: Boolean(interactive),
    depth,
    maxChars: Infinity,
  });
  const rawTree = fullFormatted.text;
  const fullTruncated = truncateAtLineBoundary(rawTree, maxChars);

  const header = `URL: ${meta.url}\nTitle: ${meta.title}\n\n`;
  let mode = "full";
  let bodyText = fullTruncated.text;
  let truncated = fullTruncated.truncated;
  let changedLines = 0;
  let savedChars = 0;

  const cacheFile = snapshotCachePath(stateDir, cacheKey);
  const fullRenderedLen = header.length + fullTruncated.text.length;

  if (diff && !full && cacheFile) {
    const prev = readSnapshotCache(cacheFile);
    const sameOrigin = prev && typeof prev.tree === "string" && prev.origin === meta.origin;
    const sameInteractive =
      prev?.interactive === undefined || Boolean(prev.interactive) === Boolean(interactive);
    const sameDepth = prev?.depth === undefined || Number(prev.depth) === Number(depth);

    if (sameOrigin && sameInteractive && sameDepth) {
      const d = diffAriaSnapshots(prev.tree, rawTree);
      changedLines = d.changedLines;
      if (d.changedLines === 0) {
        mode = "diff";
        bodyText = "(no accessibility tree changes)";
        truncated = false;
        savedChars = Math.max(0, fullRenderedLen - (header.length + bodyText.length));
      } else if (d.ratio <= 0.75) {
        const diffTrunc = truncateAtLineBoundary(d.diffText, maxChars);
        mode = "diff";
        bodyText = diffTrunc.text;
        truncated = diffTrunc.truncated;
        savedChars = Math.max(0, fullRenderedLen - (header.length + bodyText.length));
      } else {
        mode = "full";
        bodyText = fullTruncated.text;
        truncated = fullTruncated.truncated;
        savedChars = 0;
      }
    }
  }

  if (cacheFile) {
    const cacheTree =
      rawTree.length > MAX_CACHE_TREE_CHARS ? rawTree.slice(0, MAX_CACHE_TREE_CHARS) : rawTree;
    writeSnapshotCacheAtomic(cacheFile, {
      origin: meta.origin,
      url: meta.url,
      interactive: Boolean(interactive),
      depth: Number(depth),
      tree: cacheTree,
      updatedAt: Date.now(),
    });
  }

  const text = `${header}${bodyText}`;
  return {
    ok: true,
    url: meta.url,
    title: meta.title,
    origin: meta.origin,
    mode,
    text,
    chars: text.length,
    totalChars: header.length + rawTree.length,
    truncated,
    changedLines,
    savedChars,
  };
}

export async function captureAriaSnapshot(
  cdpUrl,
  {
    interactive = false,
    depth = 15,
    maxChars = 30000,
    diff = false,
    full = false,
    cacheKey = "",
    stateDir = "",
    expectOrigin = "",
    expectUrl = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}
) {
  return await withCdpClient(
    cdpUrl,
    (client) =>
      captureAriaSnapshotWithClient(client, {
        interactive,
        depth,
        maxChars,
        diff,
        full,
        cacheKey,
        stateDir,
        expectOrigin,
        expectUrl,
      }),
    { timeoutMs }
  );
}

// ---------------------------------------------------------------------------
// 3. Article-Prioritized Page Text (extractPageText)
// ---------------------------------------------------------------------------

async function extractPageTextWithClient(
  client,
  { maxChars = 30000, expectOrigin = "", expectUrl = "" } = {}
) {
  const meta = await getPageMeta(client);
  assertExpectedTarget(meta.url, { expectOrigin, expectUrl });

  const rawText = await evalJs(
    client,
    `(() => {
      const candidates = Array.from(document.querySelectorAll('article, main, [role="main"]'));
      let best = "";
      for (const el of candidates) {
        const t = el && typeof el.innerText === "string" ? el.innerText.trim() : "";
        if (t.length > best.length) best = t;
      }
      if (best.length > 200) return best;
      return document.body && typeof document.body.innerText === "string"
        ? document.body.innerText.trim()
        : "";
    })()`
  );

  const normalized = String(rawText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const trunc = truncateAtLineBoundary(normalized, maxChars);
  return {
    ok: true,
    url: meta.url,
    title: meta.title,
    origin: meta.origin,
    text: trunc.text,
    chars: trunc.text.length,
    totalChars: trunc.totalChars,
    truncated: trunc.truncated,
  };
}

export async function extractPageText(
  cdpUrl,
  { maxChars = 30000, expectOrigin = "", expectUrl = "", timeoutMs = DEFAULT_TIMEOUT_MS } = {}
) {
  return await withCdpClient(
    cdpUrl,
    (client) => extractPageTextWithClient(client, { maxChars, expectOrigin, expectUrl }),
    { timeoutMs }
  );
}

// ---------------------------------------------------------------------------
// 4. Scaled / Cropped / Compact JPEG Screenshots (captureSmartScreenshot)
// ---------------------------------------------------------------------------

function parseScreenshotRegion(region) {
  if (region === null || region === undefined || region === "") return null;
  let x;
  let y;
  let width;
  let height;
  if (typeof region === "string") {
    const parts = region.split(",").map((s) => Number(s.trim()));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error(`invalid screenshot region '${region}' (expected 'x,y,w,h')`);
    }
    [x, y, width, height] = parts;
  } else if (typeof region === "object") {
    x = Number(region.x);
    y = Number(region.y);
    width = Number(region.width ?? region.w);
    height = Number(region.height ?? region.h);
  } else {
    throw new Error("invalid screenshot region (expected 'x,y,w,h' string or { x, y, width, height })");
  }

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error(
      `invalid screenshot region coordinates (x=${x}, y=${y}, width=${width}, height=${height}; x,y >= 0 and width,height > 0 required)`
    );
  }
  return { x, y, width, height };
}

function normalizeScreenshotFormat(format) {
  const f = String(format || "png").trim().toLowerCase();
  if (f === "jpg") return "jpeg";
  if (f === "png" || f === "jpeg" || f === "webp") return f;
  throw new Error(`unsupported screenshot format '${format}' (expected png, jpeg, or webp)`);
}

async function captureSmartScreenshotWithClient(
  client,
  {
    format = "png",
    quality = 80,
    scale = null,
    maxWidth = null,
    region = null,
    outputPath = "",
    expectOrigin = "",
    expectUrl = "",
  } = {}
) {
  const fmt = normalizeScreenshotFormat(format);
  const parsedRegion = parseScreenshotRegion(region);

  let parsedScale = null;
  if (scale !== null && scale !== undefined && scale !== "") {
    parsedScale = Number(scale);
    if (!Number.isFinite(parsedScale) || parsedScale <= 0 || parsedScale > 1) {
      throw new Error(`invalid screenshot scale '${scale}' (must be in (0, 1])`);
    }
  }

  let parsedMaxWidth = null;
  if (maxWidth !== null && maxWidth !== undefined && maxWidth !== "") {
    parsedMaxWidth = Number(maxWidth);
    if (!Number.isFinite(parsedMaxWidth) || parsedMaxWidth <= 0) {
      throw new Error(`invalid screenshot maxWidth '${maxWidth}' (must be > 0)`);
    }
  }

  const parsedQuality = Math.max(1, Math.min(100, Math.round(Number(quality ?? 80) || 80)));

  const meta = await getPageMeta(client);
  assertExpectedTarget(meta.url, { expectOrigin, expectUrl });

  const metrics = await client.send("Page.getLayoutMetrics", {});
  const vp =
    metrics?.cssVisualViewport ||
    metrics?.cssLayoutViewport ||
    metrics?.visualViewport ||
    metrics?.layoutViewport ||
    {};
  const vpWidth = Math.max(1, Number(vp.clientWidth || vp.width || 1280));
  const vpHeight = Math.max(1, Number(vp.clientHeight || vp.height || 720));
  const pageX = Number.isFinite(Number(vp.pageX)) ? Number(vp.pageX) : 0;
  const pageY = Number.isFinite(Number(vp.pageY)) ? Number(vp.pageY) : 0;

  const baseX = parsedRegion ? parsedRegion.x : 0;
  const baseY = parsedRegion ? parsedRegion.y : 0;
  const baseWidth = parsedRegion ? parsedRegion.width : vpWidth;
  const baseHeight = parsedRegion ? parsedRegion.height : vpHeight;

  const effectiveScale = Math.min(
    1,
    parsedScale !== null ? parsedScale : 1,
    parsedMaxWidth !== null ? parsedMaxWidth / baseWidth : 1
  );

  const cdpClip = {
    x: pageX + baseX,
    y: pageY + baseY,
    width: baseWidth,
    height: baseHeight,
    scale: effectiveScale,
  };

  const captureParams = {
    format: fmt,
    clip: cdpClip,
    fromSurface: true,
    // Force Chromium's offscreen clipped surface path so background tabs on Linux X11/Xwayland
    // don't hang waiting for a live SwapChain frame when clip matches the unscaled viewport.
    captureBeyondViewport: true,
  };
  if (fmt !== "png") {
    captureParams.quality = parsedQuality;
  }

  const shotRes = await client.send("Page.captureScreenshot", captureParams);
  const base64 = String(shotRes?.data || "");
  const buf = Buffer.from(base64, "base64");

  const outClip = { x: baseX, y: baseY, width: baseWidth, height: baseHeight };
  const baseResult = {
    ok: true,
    url: meta.url,
    title: meta.title,
    format: fmt,
    bytes: buf.length,
    viewport: { width: vpWidth, height: vpHeight },
    clip: outClip,
    scale: effectiveScale,
    coordinate_space: "css_viewport",
  };

  if (outputPath) {
    const resolved = path.resolve(String(outputPath));
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, buf);
    return { ...baseResult, path: String(outputPath) };
  }

  return { ...baseResult, base64 };
}

export async function captureSmartScreenshot(
  cdpUrl,
  {
    format = "png",
    quality = 80,
    scale = null,
    maxWidth = null,
    region = null,
    outputPath = "",
    expectOrigin = "",
    expectUrl = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}
) {
  return await withCdpClient(
    cdpUrl,
    (client) =>
      captureSmartScreenshotWithClient(client, {
        format,
        quality,
        scale,
        maxWidth,
        region,
        outputPath,
        expectOrigin,
        expectUrl,
      }),
    { timeoutMs }
  );
}

// ---------------------------------------------------------------------------
// 5. Single-Round-Trip Batch Runner (runCdpBatch)
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function parseKeyModifiers(modifiers) {
  if (!modifiers) return 0;
  if (typeof modifiers === "number" && Number.isFinite(modifiers)) return modifiers;
  let mask = 0;
  if (Array.isArray(modifiers)) {
    for (const raw of modifiers) {
      const m = String(raw || "").trim().toLowerCase();
      if (m === "alt" || m === "option") mask |= 1;
      else if (m === "control" || m === "ctrl") mask |= 2;
      else if (m === "meta" || m === "cmd" || m === "command") mask |= 4;
      else if (m === "shift") mask |= 8;
    }
    return mask;
  }
  if (typeof modifiers === "object") {
    if (modifiers.alt) mask |= 1;
    if (modifiers.ctrl || modifiers.control) mask |= 2;
    if (modifiers.meta || modifiers.command || modifiers.cmd) mask |= 4;
    if (modifiers.shift) mask |= 8;
  }
  return mask;
}

function resolveKeySpec(rawKey, modifiersMask) {
  const keyStr = String(rawKey || "");
  if (!keyStr) throw new Error("key step requires a non-empty 'key'");
  if (Object.prototype.hasOwnProperty.call(NAMED_KEY_DEFS, keyStr)) {
    const def = NAMED_KEY_DEFS[keyStr];
    return {
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      text: modifiersMask & (1 | 2 | 4) ? undefined : def.text,
    };
  }
  if (keyStr.length === 1) {
    const upper = keyStr.toUpperCase();
    const charCode = upper.charCodeAt(0);
    return {
      key: keyStr,
      text: modifiersMask & (1 | 2 | 4) ? undefined : keyStr,
      windowsVirtualKeyCode: charCode,
    };
  }
  return { key: keyStr };
}

async function resolveSelectorCenter(client, selector) {
  const res = await evalJs(
    client,
    `((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      if (typeof el.scrollIntoViewIfNeeded === "function") {
        el.scrollIntoViewIfNeeded(true);
      } else if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "center", inline: "center" });
      }
      const r = el.getBoundingClientRect();
      return {
        found: true,
        width: r.width,
        height: r.height,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
      };
    })(${JSON.stringify(String(selector))})`
  );
  if (!res?.found) {
    throw new Error(`selector not found: ${selector}`);
  }
  if (!Number.isFinite(res.x) || !Number.isFinite(res.y) || (res.width === 0 && res.height === 0)) {
    throw new Error(`selector is not visible or has zero bounding box: ${selector}`);
  }
  return { x: res.x, y: res.y };
}

async function waitForPageReady(client, loadPromise, navTimeoutMs) {
  const deadline = Date.now() + navTimeoutMs;
  let loadFired = false;
  const wrappedLoad = loadPromise
    ? loadPromise
        .then(() => {
          loadFired = true;
        })
        .catch(() => {})
    : Promise.resolve();

  // Give loadEventFired a brief window before polling readyState.
  await Promise.race([wrappedLoad, sleep(Math.min(200, navTimeoutMs))]);
  if (loadFired) return;

  while (Date.now() < deadline) {
    if (loadFired) return;
    try {
      const state = await evalJs(client, `document.readyState`);
      if (state === "complete") return;
    } catch {
      // Renderer may be mid-swap during navigation.
    }
    await Promise.race([wrappedLoad, sleep(150)]);
  }
}

export async function runCdpBatch(
  cdpUrl,
  {
    steps = [],
    expectOrigin = "",
    expectUrl = "",
    domainPolicy = null,
    stateDir = "",
    cacheKey = "",
    telemetryFetcher = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}
) {
  if (!Array.isArray(steps)) {
    throw new Error("batch 'steps' must be an array");
  }
  if (steps.length > MAX_BATCH_STEPS) {
    throw new Error(`batch exceeds maximum of ${MAX_BATCH_STEPS} steps (got ${steps.length})`);
  }

  return await withCdpClient(
    cdpUrl,
    async (client) => {
      let curMeta = await getPageMeta(client);
      assertExpectedTarget(curMeta.url, { expectOrigin, expectUrl });
      assertDomainPolicy(curMeta.url, domainPolicy);

      const policyActive = hasActiveDomainPolicy(domainPolicy);
      let pageEnabled = false;
      const results = [];

      const ensurePageEnabled = async () => {
        if (pageEnabled) return;
        await client.send("Page.enable", {}).catch(() => {});
        pageEnabled = true;
      };

      const checkPostActionPolicy = async () => {
        if (!policyActive) return;
        curMeta = await getPageMeta(client);
        assertDomainPolicy(curMeta.url, domainPolicy);
      };

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const op = String(step?.op || "").trim().toLowerCase();
        try {
          if (!step || typeof step !== "object" || !op) {
            throw new Error(`step ${i}: missing 'op'`);
          }

          let stepOut;
          switch (op) {
            case "navigate": {
              const targetUrl = String(step.url || "").trim();
              if (!targetUrl) throw new Error("navigate step requires 'url'");
              assertDomainPolicy(targetUrl, domainPolicy);
              await ensurePageEnabled();
              const navTimeout = Math.max(500, Math.min(15_000, Number(step.timeoutMs || 15_000)));
              const loadWait = client._waitForEventCancellable("Page.loadEventFired", null, navTimeout);
              loadWait.promise.catch(() => {});
              try {
                const navRes = await client.send("Page.navigate", { url: targetUrl });
                if (navRes?.errorText) {
                  throw new Error(`navigate failed: ${navRes.errorText}`);
                }
                if (navRes?.loaderId) {
                  await waitForPageReady(client, loadWait.promise, navTimeout);
                }
              } finally {
                loadWait.cancel();
              }
              if (Number(step.waitMs) > 0) {
                await sleep(Math.min(30_000, Number(step.waitMs)));
              }
              curMeta = await getPageMeta(client);
              assertDomainPolicy(curMeta.url, domainPolicy);
              stepOut = { index: i, op, ok: true, url: curMeta.url, title: curMeta.title };
              break;
            }

            case "click": {
              let cx;
              let cy;
              if (step.selector) {
                const pos = await resolveSelectorCenter(client, step.selector);
                cx = pos.x;
                cy = pos.y;
              } else if (Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))) {
                cx = Number(step.x);
                cy = Number(step.y);
              } else {
                throw new Error("click step requires 'selector' or numeric 'x' and 'y'");
              }
              const button = String(step.button || "left");
              const clickCount = Math.max(1, Math.min(3, Number(step.clickCount || 1)));
              const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1;

              await client.send("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: cx,
                y: cy,
                button: "none",
                buttons: 0,
              });
              for (let c = 1; c <= clickCount; c++) {
                await client.send("Input.dispatchMouseEvent", {
                  type: "mousePressed",
                  x: cx,
                  y: cy,
                  button,
                  buttons,
                  clickCount: c,
                });
                await client.send("Input.dispatchMouseEvent", {
                  type: "mouseReleased",
                  x: cx,
                  y: cy,
                  button,
                  buttons: 0,
                  clickCount: c,
                });
              }
              await checkPostActionPolicy();
              stepOut = { index: i, op, ok: true, x: cx, y: cy };
              break;
            }

            case "fill":
            case "type": {
              const text = String(step.text ?? "");
              const shouldClear = op === "fill" || Boolean(step.clear);
              let preValue = null;

              if (step.selector) {
                const focusRes = await evalJs(
                  client,
                  `((sel, clear) => {
                    const el = document.querySelector(sel);
                    if (!el) return { found: false };
                    if (typeof el.scrollIntoViewIfNeeded === "function") el.scrollIntoViewIfNeeded(true);
                    else if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
                    if (typeof el.focus === "function") el.focus();
                    const isInput = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
                    if (clear) {
                      if (isInput) {
                        const proto = el instanceof HTMLTextAreaElement
                          ? HTMLTextAreaElement.prototype
                          : HTMLInputElement.prototype;
                        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                        if (setter) setter.call(el, "");
                        else el.value = "";
                        el.dispatchEvent(new Event("input", { bubbles: true }));
                      } else if (el.isContentEditable) {
                        el.textContent = "";
                        el.dispatchEvent(new Event("input", { bubbles: true }));
                      }
                    }
                    return { found: true, isInput, value: isInput ? el.value : null };
                  })(${JSON.stringify(String(step.selector))}, ${JSON.stringify(shouldClear)})`
                );
                if (!focusRes?.found) {
                  throw new Error(`selector not found: ${step.selector}`);
                }
                if (focusRes.isInput) preValue = String(focusRes.value ?? "");
              } else if (shouldClear) {
                await evalJs(
                  client,
                  `(() => {
                    const el = document.activeElement;
                    if (!el) return;
                    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                      const proto = el instanceof HTMLTextAreaElement
                        ? HTMLTextAreaElement.prototype
                        : HTMLInputElement.prototype;
                      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                      if (setter) setter.call(el, "");
                      else el.value = "";
                      el.dispatchEvent(new Event("input", { bubbles: true }));
                    } else if (el.isContentEditable) {
                      el.textContent = "";
                      el.dispatchEvent(new Event("input", { bubbles: true }));
                    }
                  })()`
                );
              }

              let insertedViaCdp = false;
              if (text.length > 0) {
                try {
                  await client.send("Input.insertText", { text });
                  insertedViaCdp = true;
                } catch {
                  insertedViaCdp = false;
                }
              }

              // Verify input value updated if targeting an input/textarea; fallback to input/change dispatch if needed.
              if (text.length > 0 && (!insertedViaCdp || step.selector)) {
                const needsFallback =
                  !insertedViaCdp ||
                  (step.selector &&
                    preValue !== null &&
                    (await evalJs(
                      client,
                      `((sel) => {
                        const el = document.querySelector(sel);
                        return el && "value" in el ? String(el.value ?? "") : null;
                      })(${JSON.stringify(String(step.selector))})`
                    )) === preValue);

                if (needsFallback) {
                  await evalJs(
                    client,
                    `((sel, txt, replace) => {
                      const el = sel ? document.querySelector(sel) : document.activeElement;
                      if (!el) return;
                      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                        const proto = el instanceof HTMLTextAreaElement
                          ? HTMLTextAreaElement.prototype
                          : HTMLInputElement.prototype;
                        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                        const nextVal = replace ? txt : String(el.value ?? "") + txt;
                        if (setter) setter.call(el, nextVal);
                        else el.value = nextVal;
                        el.dispatchEvent(new Event("input", { bubbles: true }));
                        el.dispatchEvent(new Event("change", { bubbles: true }));
                      } else if (el.isContentEditable) {
                        el.textContent = replace ? txt : String(el.textContent ?? "") + txt;
                        el.dispatchEvent(new Event("input", { bubbles: true }));
                      }
                    })(${JSON.stringify(step.selector ? String(step.selector) : "")}, ${JSON.stringify(text)}, ${JSON.stringify(shouldClear)})`
                  );
                }
              }

              stepOut = { index: i, op, ok: true, chars: text.length };
              break;
            }

            case "key": {
              const modifiers = parseKeyModifiers(step.modifiers);
              const spec = resolveKeySpec(step.key, modifiers);
              const downParams = {
                type: "keyDown",
                key: spec.key,
                modifiers,
              };
              if (spec.code) downParams.code = spec.code;
              if (spec.windowsVirtualKeyCode !== undefined) {
                downParams.windowsVirtualKeyCode = spec.windowsVirtualKeyCode;
                downParams.nativeVirtualKeyCode = spec.windowsVirtualKeyCode;
              }
              if (spec.text !== undefined) {
                downParams.text = spec.text;
                downParams.unmodifiedText = spec.text;
              }
              await client.send("Input.dispatchKeyEvent", downParams);
              const upParams = {
                type: "keyUp",
                key: spec.key,
                modifiers,
              };
              if (spec.code) upParams.code = spec.code;
              if (spec.windowsVirtualKeyCode !== undefined) {
                upParams.windowsVirtualKeyCode = spec.windowsVirtualKeyCode;
                upParams.nativeVirtualKeyCode = spec.windowsVirtualKeyCode;
              }
              await client.send("Input.dispatchKeyEvent", upParams);
              await checkPostActionPolicy();
              stepOut = { index: i, op, ok: true, key: spec.key };
              break;
            }

            case "scroll": {
              const dx = Number(step.dx ?? 0);
              const dy = Number(step.dy ?? 0);
              const pos = await evalJs(
                client,
                `((sel, dx, dy) => {
                  if (sel) {
                    const el = document.querySelector(sel);
                    if (!el) return { found: false };
                    if (dx === 0 && dy === 0 && typeof el.scrollIntoView === "function") {
                      el.scrollIntoView({ block: "center", inline: "center" });
                    } else if (typeof el.scrollBy === "function") {
                      el.scrollBy(dx, dy);
                    } else {
                      el.scrollLeft += dx;
                      el.scrollTop += dy;
                    }
                    return { found: true, scrollLeft: el.scrollLeft, scrollTop: el.scrollTop };
                  }
                  window.scrollBy(dx, dy);
                  return { found: true, scrollX: window.scrollX, scrollY: window.scrollY };
                })(${JSON.stringify(step.selector ? String(step.selector) : "")}, ${JSON.stringify(dx)}, ${JSON.stringify(dy)})`
              );
              if (!pos?.found) {
                throw new Error(`selector not found: ${step.selector}`);
              }
              stepOut = { index: i, op, ok: true, ...pos };
              delete stepOut.found;
              break;
            }

            case "wait": {
              if (step.selector) {
                const waitTimeout = Math.max(50, Math.min(30_000, Number(step.timeoutMs || 5000)));
                const deadline = Date.now() + waitTimeout;
                let found = false;
                while (Date.now() <= deadline) {
                  found = Boolean(
                    await evalJs(
                      client,
                      `Boolean(document.querySelector(${JSON.stringify(String(step.selector))}))`
                    )
                  );
                  if (found) break;
                  await sleep(100);
                }
                if (!found) {
                  throw new Error(`timed out waiting for selector '${step.selector}' (${waitTimeout}ms)`);
                }
                if (Number(step.ms) > 0) {
                  await sleep(Math.min(30_000, Number(step.ms)));
                }
                stepOut = { index: i, op, ok: true, selector: String(step.selector) };
              } else {
                const ms = Math.max(0, Math.min(30_000, Number(step.ms ?? 250)));
                await sleep(ms);
                stepOut = { index: i, op, ok: true, ms };
              }
              break;
            }

            case "eval": {
              const expr = String(step.expression ?? "");
              if (!expr) throw new Error("eval step requires 'expression'");
              const value = await evalJs(client, expr, { awaitPromise: true });
              await checkPostActionPolicy();
              stepOut = { index: i, op, ok: true, value };
              break;
            }

            case "snapshot": {
              const snapRes = await captureAriaSnapshotWithClient(client, {
                interactive: Boolean(step.interactive),
                depth: step.depth ?? 15,
                maxChars: step.maxChars ?? 30000,
                diff: Boolean(step.diff),
                full: Boolean(step.full),
                cacheKey: step.cacheKey || cacheKey,
                stateDir,
              });
              stepOut = { index: i, op, ...snapRes };
              break;
            }

            case "text": {
              const textRes = await extractPageTextWithClient(client, {
                maxChars: step.maxChars ?? 30000,
              });
              stepOut = { index: i, op, ...textRes };
              break;
            }

            case "screenshot": {
              const shotRes = await captureSmartScreenshotWithClient(client, {
                format: step.format ?? "png",
                quality: step.quality ?? 80,
                scale: step.scale ?? null,
                maxWidth: step.maxWidth ?? null,
                region: step.region ?? null,
                outputPath: step.outputPath || "",
              });
              stepOut = { index: i, op, ...shotRes };
              break;
            }

            case "console":
            case "network": {
              const { op: _ignoredOp, ...telemetryParams } = step;
              let data;
              if (typeof telemetryFetcher === "function") {
                data = await telemetryFetcher(op, telemetryParams);
              } else if (telemetryFetcher && typeof telemetryFetcher[op] === "function") {
                data = await telemetryFetcher[op](telemetryParams);
              } else {
                throw new Error(`batch step '${op}' requires telemetryFetcher`);
              }
              stepOut = { index: i, op, ok: true, ...(data && typeof data === "object" ? data : { data }) };
              break;
            }

            default:
              throw new Error(`unsupported batch op '${op}'`);
          }

          results.push(stepOut);
        } catch (err) {
          const message = err?.message || String(err);
          const failedStep = { index: i, op: op || "unknown", ok: false, error: message };
          if (err?.code !== undefined) failedStep.code = err.code;
          results.push(failedStep);

          try {
            curMeta = await getPageMeta(client);
          } catch {
            // Keep last known metadata if renderer/socket closed.
          }

          const out = {
            ok: false,
            completed: i,
            total: steps.length,
            url: redactUrl(curMeta.url),
            title: curMeta.title,
            steps: results,
            error: message,
          };
          if (err?.code !== undefined) out.code = err.code;
          return out;
        }
      }

      try {
        curMeta = await getPageMeta(client);
      } catch {
        // Keep last known metadata.
      }

      return {
        ok: true,
        completed: steps.length,
        total: steps.length,
        url: curMeta.url,
        title: curMeta.title,
        steps: results,
      };
    },
    { timeoutMs }
  );
}
