#!/usr/bin/env node
/**
 * pw-cdp-broker.mjs - Zero-dependency on-demand Chrome CDP Broker & Single-Tab Filtered Proxy.
 *
 * Solves two fundamental problems of Chrome remote-debugging:// all-tabs control:
 *   1. Keeps ONE browser-level CDP WebSocket alive (reused across CLI calls via a private 0600
 *      Unix domain socket) so Chrome's remote-debugging confirmation only appears once per session.
 *   2. NEVER sends browser-level `Target.setAutoAttach` to Chrome. Listing, searching, focusing,
 *      opening, and closing tabs use raw browser-level CDP (`Target.getTargets`, etc.) in <50ms
 *      without waking sleeping tabs or attaching DevTools to hundreds of renderers.
 *   3. For full Playwright / `playwright-cli` automation on a specific existing tab, exposes a
 *      loopback token-authenticated single-tab CDP proxy (`ws://127.0.0.1:<port>/cdp/<token>/<targetId>`)
 *      that intercepts Playwright's `Target.setAutoAttach` and attaches ONLY that one chosen tab,
 *      leaving all other open Chrome tabs untouched and asleep.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_IDLE_TIMEOUT_MS = 3600000;
const DEFAULT_CONNECT_TIMEOUT_MS = 45000;

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency RFC 6455 WebSocket Implementation (Client & Server)
// ---------------------------------------------------------------------------

function makeAcceptKey(secKey) {
  return crypto.createHash("sha1").update(String(secKey) + WS_GUID).digest("base64");
}

function encodeWsFrame(opcode, payloadBuf, maskPayload) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  if (maskPayload) headerLen += 4;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  const maskBit = maskPayload ? 0x80 : 0x00;
  let offset = 2;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len < 65536) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (maskPayload) {
    const mask = crypto.randomBytes(4);
    mask.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      out[offset + i] = payload[i] ^ mask[i & 3];
    }
  } else if (len > 0) {
    payload.copy(out, offset);
  }
  return out;
}

export class RawWebSocket extends EventEmitter {
  constructor(socket, { isClient = false } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.closed = false;
    this._chunks = [];
    this._bufferedBytes = 0;
    this._fragOpcode = 0;
    this._fragParts = [];

    socket.setNoDelay(true);
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => {
      if (!this.closed) this.emit("error", err);
    });
    socket.on("close", () => this._markClosed(1006, ""));
    socket.on("end", () => {
      if (!this.socket.destroyed) {
        this.socket.end();
        const t = setTimeout(() => {
          if (!this.socket.destroyed) this.socket.destroy();
        }, 100);
        t.unref?.();
      }
      this._markClosed(1000, "");
    });
  }

  destroy() {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
    this._markClosed(1006, "destroyed");
  }

  feed(head) {
    if (head && head.length > 0) {
      this._onData(head);
    }
  }

  send(text) {
    if (this.closed || this.socket.destroyed) return;
    const frame = encodeWsFrame(0x1, Buffer.from(String(text), "utf8"), this.isClient);
    this.socket.write(frame);
  }

  ping(data = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeWsFrame(0x9, data, this.isClient));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 123);
    const body = Buffer.allocUnsafe(2 + reasonBuf.length);
    body.writeUInt16BE(code, 0);
    reasonBuf.copy(body, 2);
    if (!this.socket.destroyed) {
      try {
        this.socket.write(encodeWsFrame(0x8, body, this.isClient));
      } catch {
        // Ignore write-after-end errors during shutdown.
      }
      this.socket.end();
      const t = setTimeout(() => {
        if (!this.socket.destroyed) this.socket.destroy();
      }, 150);
      t.unref?.();
    }
    this._markClosed(code, reason);
  }

  _markClosed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, reason);
  }

  _onData(chunk) {
    if (!chunk || chunk.length === 0) return;
    this._chunks.push(chunk);
    this._bufferedBytes += chunk.length;
    this._drain();
  }

  _consumeBuffer() {
    if (this._chunks.length === 1) return this._chunks[0];
    const merged = Buffer.concat(this._chunks, this._bufferedBytes);
    this._chunks = [merged];
    return merged;
  }

  _drain() {
    while (this._bufferedBytes >= 2) {
      const buf = this._consumeBuffer();
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        const bigLen = buf.readBigUInt64BE(2);
        if (bigLen > BigInt(256 * 1024 * 1024)) {
          this.close(1009, "frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (buf.length < frameLen) return;

      let payload;
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        payload = Buffer.allocUnsafe(payloadLen);
        const dataStart = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = buf[dataStart + i] ^ mask[i & 3];
        }
      } else {
        payload = Buffer.from(buf.subarray(offset, frameLen));
      }

      const remaining = buf.subarray(frameLen);
      this._chunks = remaining.length > 0 ? [remaining] : [];
      this._bufferedBytes = remaining.length;

      // Control frames (close, ping, pong) may appear mid-fragmentation.
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        if (!this.closed && !this.socket.destroyed) {
          try {
            this.socket.write(encodeWsFrame(0x8, payload.subarray(0, 2), this.isClient));
          } catch {}
          this.socket.end();
          const t = setTimeout(() => {
            if (!this.socket.destroyed) this.socket.destroy();
          }, 150);
          t.unref?.();
        }
        this._markClosed(code, reason);
        return;
      }
      if (opcode === 0x9) {
        if (!this.closed && !this.socket.destroyed) {
          try {
            this.socket.write(encodeWsFrame(0xa, payload, this.isClient));
          } catch {}
        }
        continue;
      }
      if (opcode === 0xa) {
        this.emit("pong", payload);
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.emit("message", opcode === 0x1 ? payload.toString("utf8") : payload);
        } else {
          this._fragOpcode = opcode;
          this._fragParts = [payload];
        }
      } else if (opcode === 0x0) {
        if (this._fragOpcode === 0) continue;
        this._fragParts.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragParts);
          const origOp = this._fragOpcode;
          this._fragOpcode = 0;
          this._fragParts = [];
          this.emit("message", origOp === 0x1 ? full.toString("utf8") : full);
        }
      }
    }
  }
}

export function wsConnect(wsUrl, { timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(wsUrl);
    } catch (err) {
      reject(new Error(`invalid WebSocket URL '${wsUrl}': ${err.message}`));
      return;
    }
    if (parsed.protocol !== "ws:") {
      reject(new Error(`unsupported WebSocket protocol '${parsed.protocol}' (expected ws://)`));
      return;
    }
    const key = crypto.randomBytes(16).toString("base64");
    const expectedAccept = makeAcceptKey(key);
    let settled = false;
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 80,
      path: `${parsed.pathname || "/"}${parsed.search || ""}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(
        new Error(
          `timed out connecting to Chrome CDP (${timeoutMs}ms); if Chrome showed a remote debugging permission dialog, click Allow and retry`
        )
      );
    }, timeoutMs);

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    req.on("upgrade", (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      const accept = res.headers["sec-websocket-accept"];
      if (accept !== expectedAccept) {
        socket.destroy();
        finishErr(new Error("WebSocket handshake failed: invalid Sec-WebSocket-Accept"));
        return;
      }
      settled = true;
      clearTimeout(timer);
      const ws = new RawWebSocket(socket, { isClient: true });
      ws.feed(head);
      resolve(ws);
    });

    req.on("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => {
        if (body.length < 512) body += d;
      });
      res.on("end", () => {
        finishErr(
          new Error(
            `Chrome CDP upgrade rejected (HTTP ${res.statusCode}): ${body.trim() || "unexpected response"}`
          )
        );
      });
    });

    req.on("error", (err) => finishErr(new Error(`Chrome CDP connection error: ${err.message}`)));
    req.end();
  });
}

export function wsAcceptUpgrade(req, socket, head) {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return null;
  }
  const accept = makeAcceptKey(key);
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n")
  );
  const ws = new RawWebSocket(socket, { isClient: false });
  ws.feed(head);
  return ws;
}

// ---------------------------------------------------------------------------
// Upstream Chrome CDP Resolution & Multiplexing (Zero Global Auto-Attach)
// ---------------------------------------------------------------------------

function httpGetJson(urlStr, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode} fetching ${urlStr}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(new Error(`invalid JSON from ${urlStr}: ${err.message}`));
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`timeout fetching ${urlStr}`));
    });
    req.on("error", reject);
  });
}

export async function resolveUpstreamWsUrl({ userDataDir, cdpUrl, browser = "chrome" }) {
  if (cdpUrl) {
    if (cdpUrl.startsWith("ws://") || cdpUrl.startsWith("wss://")) {
      return cdpUrl;
    }
    if (cdpUrl.startsWith("http://") || cdpUrl.startsWith("https://")) {
      const base = cdpUrl.replace(/\/+$/, "");
      const info = await httpGetJson(`${base}/json/version`);
      if (!info?.webSocketDebuggerUrl) {
        throw new Error(`${base}/json/version did not return webSocketDebuggerUrl`);
      }
      return info.webSocketDebuggerUrl;
    }
    throw new Error(`unsupported --cdp-url '${cdpUrl}' (expected ws:// or http://)`);
  }

  if (!userDataDir) {
    throw new Error("missing --user-data-dir for DevToolsActivePort lookup");
  }
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  let contents;
  try {
    contents = fs.readFileSync(portFile, "utf8");
  } catch {
    const inspectUrl = String(browser).toLowerCase().startsWith("msedge")
      ? "edge://inspect/#remote-debugging"
      : "chrome://inspect/#remote-debugging";
    throw new Error(
      `remote debugging is not enabled for '${browser}' (missing ${portFile}). Open ${inspectUrl} and enable "Allow remote debugging for this browser instance", or pass --cdp-url <url>`
    );
  }
  const lines = contents.trim().split(/\r?\n/);
  const port = Number.parseInt(lines[0] || "", 10);
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`invalid DevToolsActivePort file: ${portFile}`);
  }
  const wsPath = (lines[1] || "").trim() || "/devtools/browser";
  return `ws://127.0.0.1:${port}${wsPath}`;
}

export function stripUrlQuery(rawUrl, keepQuery = false) {
  if (!rawUrl || keepQuery) return rawUrl || "";
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(rawUrl).split("?")[0].split("#")[0];
  }
}

function shortHexId(raw, len = 8) {
  const s = String(raw || "");
  if (!s) return "-";
  return s.slice(0, len);
}

function formatTabTable(tabs) {
  const header = ["IDX", "CTX", "ID", "TITLE", "URL"];
  const rows = [
    header,
    ...tabs.map((t) => [
      String(t.index),
      t.shortContext,
      t.shortId,
      String(t.title || "").replace(/[\r\n\t]+/g, " ").slice(0, 48) || "(untitled)",
      String(t.url || "").replace(/[\r\n\t]+/g, " "),
    ]),
  ];
  const widths = header.map((_, col) =>
    rows.reduce((max, row) => Math.max(max, row[col].length), 0)
  );
  return rows
    .map((row) =>
      row
        .map((val, i) => (i < row.length - 1 ? val.padEnd(widths[i], " ") : val))
        .join("  ")
    )
    .join("\n");
}

function resolveSingleTarget(pages, { tab, match, url, title }) {
  if (tab !== undefined && tab !== null && String(tab) !== "") {
    const query = String(tab).trim();
    if (/^\d+$/.test(query)) {
      const idx = Number.parseInt(query, 10);
      const byIdx = pages.find((p) => p.index === idx);
      if (!byIdx) {
        throw new Error(`tab index ${idx} out of range (found ${pages.length} page tab(s))`);
      }
      return byIdx;
    }
    const qLow = query.toLowerCase();
    const exact = pages.filter((p) => p.targetId.toLowerCase() === qLow);
    if (exact.length === 1) return exact[0];
    const prefix = pages.filter((p) => p.targetId.toLowerCase().startsWith(qLow));
    if (prefix.length === 1) return prefix[0];
    if (prefix.length > 1) {
      throw new Error(
        `ambiguous tab ID prefix '${query}' matched ${prefix.length} tabs (${prefix.map((p) => p.shortId).join(", ")}); pass a longer ID prefix`
      );
    }
    throw new Error(`tab not found for selector '${query}' (run 'pw-chrome tabs' to list)`);
  }

  const matches = filterPages(pages, { match, url, title });
  if (matches.length === 0) {
    throw new Error(
      `no open tab matched filter (match=${match || ""}, url=${url || ""}, title=${title || ""}; inspected ${pages.length} page tab(s))`
    );
  }
  return matches[0];
}

function filterPages(pages, { match, url, title, context } = {}) {
  const mLow = match ? String(match).toLowerCase() : "";
  const uLow = url ? String(url).toLowerCase() : "";
  const tLow = title ? String(title).toLowerCase() : "";
  const cLow = context ? String(context).toLowerCase() : "";
  return pages.filter((p) => {
    if (cLow) {
      const ctx = String(p.contextId || "").toLowerCase();
      if (!ctx.startsWith(cLow) && ctx !== cLow) return false;
    }
    if (uLow && !String(p.rawUrl || p.url || "").toLowerCase().includes(uLow)) return false;
    if (tLow && !String(p.title || "").toLowerCase().includes(tLow)) return false;
    if (mLow) {
      const hayUrl = String(p.rawUrl || p.url || "").toLowerCase();
      const hayTitle = String(p.title || "").toLowerCase();
      if (!hayUrl.includes(mLow) && !hayTitle.includes(mLow)) return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Core Broker Server (Test-Embeddable + Standalone Daemon)
// ---------------------------------------------------------------------------

export class CdpBroker extends EventEmitter {
  constructor({
    upstreamWs,
    upstreamUrl,
    socketPath,
    browser = "chrome",
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  }) {
    super();
    this.upstreamWs = upstreamWs;
    this.upstreamUrl = upstreamUrl;
    this.socketPath = socketPath;
    this.browser = browser;
    this.idleTimeoutMs = idleTimeoutMs;
    this.startedAt = Date.now();
    this.lastActivityAt = Date.now();
    this.proxyToken = crypto.randomBytes(24).toString("hex");

    this._nextUpstreamId = 1;
    this._pending = new Map();
    this._proxyClients = new Set();
    this._proxyBySession = new Map();
    this._controlServer = null;
    this._proxyServer = null;
    this._proxyPort = 0;
    this._idleTimer = null;
    this._closed = false;

    this.upstreamWs.on("message", (raw) => this._onUpstreamMessage(raw));
    this.upstreamWs.on("close", () => {
      this._rejectAllPending(new Error("upstream Chrome CDP connection closed"));
      void this.close();
    });
    this.upstreamWs.on("error", () => {
      this._rejectAllPending(new Error("upstream Chrome CDP connection error"));
      void this.close();
    });
  }

  get proxyPort() {
    return this._proxyPort;
  }

  touch() {
    this.lastActivityAt = Date.now();
    this._resetIdleTimer();
  }

  _resetIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    if (this._closed || !this.idleTimeoutMs || this.idleTimeoutMs <= 0) return;
    this._idleTimer = setTimeout(() => {
      if (this._proxyClients.size > 0) {
        this._resetIdleTimer();
        return;
      }
      void this.close();
    }, this.idleTimeoutMs);
    this._idleTimer.unref?.();
  }

  sendUpstream(method, params = {}, sessionId = undefined, timeoutMs = 30000) {
    if (this._closed || this.upstreamWs.closed) {
      return Promise.reject(new Error("upstream Chrome CDP connection is closed"));
    }
    const id = this._nextUpstreamId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`Chrome CDP timeout calling ${method}`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this.upstreamWs.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  _rejectAllPending(err) {
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this._pending.clear();
  }

  _onUpstreamMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || "CDP error");
        err.code = msg.error.code;
        err.cdpError = msg.error;
        pending.reject(err);
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    // Event from Chrome: route strictly to the owning ProxyClient (never leak unrelated tabs).
    const { method, params, sessionId } = msg;
    if (sessionId) {
      const owner = this._proxyBySession.get(sessionId);
      if (!owner) return;
      owner.handleUpstreamSessionEvent(sessionId, method, params);
      return;
    }

    // Browser-level events: only deliver Target.detachedFromTarget / attachedToTarget for owned sessions.
    if (method === "Target.detachedFromTarget" && params?.sessionId) {
      const owner = this._proxyBySession.get(params.sessionId);
      if (owner) {
        this._proxyBySession.delete(params.sessionId);
        owner.handleUpstreamDetached(params);
      }
    } else if (method === "Target.attachedToTarget" && params?.sessionId) {
      const owner = this._proxyBySession.get(params.sessionId);
      if (owner) {
        owner.handleUpstreamAttached(params);
      }
    }
  }

  async getPageTargets({ keepQuery = false } = {}) {
    const res = await this.sendUpstream("Target.getTargets", {});
    const rawInfos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    const pages = rawInfos.filter((t) => t && t.type === "page");
    return pages.map((t, index) => ({
      index,
      targetId: String(t.targetId || ""),
      shortId: shortHexId(t.targetId, 8),
      contextId: String(t.browserContextId || ""),
      shortContext: shortHexId(t.browserContextId || "default", 6),
      title: String(t.title || "").trim(),
      url: stripUrlQuery(t.url || "", keepQuery),
      rawUrl: String(t.url || ""),
      attached: Boolean(t.attached),
    }));
  }

  proxyWsUrlForTarget(targetId) {
    return `ws://127.0.0.1:${this._proxyPort}/cdp/${this.proxyToken}/${encodeURIComponent(targetId)}`;
  }

  async start() {
    // 1. Start loopback single-tab CDP proxy server on ephemeral port.
    this._proxyServer = http.createServer((req, res) => {
      this._handleProxyHttp(req, res);
    });
    this._proxyServer.on("upgrade", (req, socket, head) => {
      this._handleProxyUpgrade(req, socket, head);
    });
    await new Promise((resolve, reject) => {
      this._proxyServer.once("error", reject);
      this._proxyServer.listen(0, "127.0.0.1", () => {
        this._proxyPort = this._proxyServer.address().port;
        resolve();
      });
    });

    // 2. Start private 0600 Unix domain socket control server.
    if (this.socketPath) {
      fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
      try {
        fs.unlinkSync(this.socketPath);
      } catch {}
      this._controlServer = http.createServer((req, res) => {
        void this._handleControlHttp(req, res);
      });
      await new Promise((resolve, reject) => {
        this._controlServer.once("error", reject);
        this._controlServer.listen(this.socketPath, () => {
          try {
            fs.chmodSync(this.socketPath, 0o600);
          } catch {}
          resolve();
        });
      });
    }

    this._resetIdleTimer();
  }

  _verifyToken(candidate) {
    const a = Buffer.from(String(candidate || ""), "utf8");
    const b = Buffer.from(this.proxyToken, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  _handleProxyHttp(req, res) {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    const parts = parsed.pathname.split("/").filter(Boolean);
    // Support /cdp/<token>/<targetId>/json/version for HTTP CDP discovery if ever requested.
    if (
      parts.length === 5 &&
      parts[0] === "cdp" &&
      this._verifyToken(parts[1]) &&
      parts[3] === "json" &&
      parts[4] === "version"
    ) {
      const targetId = decodeURIComponent(parts[2]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "Chrome/pw-cdp-broker",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: this.proxyWsUrlForTarget(targetId),
        })
      );
      return;
    }
    res.writeHead(404);
    res.end("not found");
  }

  _handleProxyUpgrade(req, socket, head) {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length !== 3 || parts[0] !== "cdp" || !this._verifyToken(parts[1])) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const targetId = decodeURIComponent(parts[2]);
    if (!targetId) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const ws = wsAcceptUpgrade(req, socket, head);
    if (!ws) return;
    this.touch();
    const client = new SingleTabProxyClient(this, ws, targetId);
    this._proxyClients.add(client);
    ws.on("close", () => {
      this._proxyClients.delete(client);
      void client.dispose();
      this.touch();
    });
  }

  async _handleControlHttp(req, res) {
    this.touch();
    const reply = (status, body) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        Connection: "close",
      });
      res.end(JSON.stringify(body));
    };

    try {
      const parsed = new URL(req.url || "/", "http://localhost");
      let jsonBody = {};
      if (req.method === "POST") {
        const raw = await new Promise((resolve, reject) => {
          let buf = "";
          req.setEncoding("utf8");
          req.on("data", (d) => {
            buf += d;
          });
          req.on("end", () => resolve(buf));
          req.on("error", reject);
        });
        if (raw.trim()) jsonBody = JSON.parse(raw);
      }

      if (req.method === "GET" && parsed.pathname === "/status") {
        reply(200, {
          ok: true,
          pid: process.pid,
          browser: this.browser,
          proxyPort: this._proxyPort,
          idleTimeoutMs: this.idleTimeoutMs,
          activeProxies: this._proxyClients.size,
          uptimeMs: Date.now() - this.startedAt,
        });
        return;
      }

      if (req.method === "GET" && parsed.pathname === "/tabs") {
        const keepQuery = parsed.searchParams.get("keepQuery") === "1";
        const allPages = await this.getPageTargets({ keepQuery });
        const filtered = filterPages(allPages, {
          match: parsed.searchParams.get("match") || "",
          url: parsed.searchParams.get("url") || "",
          title: parsed.searchParams.get("title") || "",
          context: parsed.searchParams.get("context") || "",
        });
        const limitRaw = parsed.searchParams.get("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 0;
        const limited = Number.isFinite(limit) && limit > 0 ? filtered.slice(0, limit) : filtered;
        const cleanTabs = limited.map(({ rawUrl: _r, ...meta }) => meta);
        reply(200, {
          ok: true,
          total: allPages.length,
          matched: filtered.length,
          count: cleanTabs.length,
          tabs: cleanTabs,
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/focus") {
        const pages = await this.getPageTargets({ keepQuery: false });
        const target = resolveSingleTarget(pages, {
          tab: jsonBody.tab,
          match: jsonBody.match,
          url: jsonBody.url,
          title: jsonBody.title,
        });
        await this.sendUpstream("Target.activateTarget", { targetId: target.targetId });
        const { rawUrl: _r, ...clean } = target;
        reply(200, { ok: true, target: clean });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/close") {
        const selectors = Array.isArray(jsonBody.tabs) ? jsonBody.tabs : [];
        if (selectors.length === 0) {
          reply(400, { ok: false, error: "close requires at least one tab ID or index" });
          return;
        }
        const pages = await this.getPageTargets({ keepQuery: false });
        const targets = [];
        const seen = new Set();
        for (const sel of selectors) {
          const t = resolveSingleTarget(pages, { tab: sel });
          if (!seen.has(t.targetId)) {
            seen.add(t.targetId);
            targets.push(t);
          }
        }
        const closed = [];
        for (const t of targets) {
          const r = await this.sendUpstream("Target.closeTarget", { targetId: t.targetId });
          const { rawUrl: _r, ...clean } = t;
          closed.push({ ...clean, success: r?.success !== false });
        }
        reply(200, { ok: true, count: closed.length, closed });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/new") {
        const targetUrl = String(jsonBody.url || "about:blank");
        const created = await this.sendUpstream("Target.createTarget", { url: targetUrl });
        reply(200, {
          ok: true,
          targetId: created?.targetId || "",
          shortId: shortHexId(created?.targetId || "", 8),
          url: stripUrlQuery(targetUrl, false),
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/proxy-url") {
        const pages = await this.getPageTargets({ keepQuery: false });
        const target = resolveSingleTarget(pages, {
          tab: jsonBody.tab,
          match: jsonBody.match,
          url: jsonBody.url,
          title: jsonBody.title,
        });
        const { rawUrl: _r, ...clean } = target;
        reply(200, {
          ok: true,
          target: clean,
          wsUrl: this.proxyWsUrlForTarget(target.targetId),
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/shutdown") {
        reply(200, { ok: true });
        setImmediate(() => void this.close());
        return;
      }

      reply(404, { ok: false, error: `unknown endpoint: ${req.method} ${parsed.pathname}` });
    } catch (err) {
      reply(400, { ok: false, error: err?.message || String(err) });
    }
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }

    const clients = [...this._proxyClients];
    this._proxyClients.clear();
    await Promise.all(clients.map((c) => c.dispose().catch(() => {})));

    if (!this.upstreamWs.closed) {
      this.upstreamWs.close(1000, "broker shutdown");
    }
    this.upstreamWs.destroy();

    const closeHttpServer = (srv) => {
      if (!srv) return Promise.resolve();
      return Promise.race([
        new Promise((resolve) => {
          try {
            srv.close(() => resolve());
            srv.closeIdleConnections?.();
            srv.closeAllConnections?.();
          } catch {
            resolve();
          }
        }),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 300);
          t.unref?.();
        }),
      ]);
    };

    if (this._proxyServer) {
      const srv = this._proxyServer;
      this._proxyServer = null;
      await closeHttpServer(srv);
    }
    if (this._controlServer) {
      const srv = this._controlServer;
      this._controlServer = null;
      await closeHttpServer(srv);
    }
    if (this.socketPath) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {}
    }
    this.emit("closed");
  }
}

class SingleTabProxyClient {
  constructor(broker, ws, initialTargetId) {
    this.broker = broker;
    this.ws = ws;
    this.allowedTargets = new Set([initialTargetId]);
    this.ownedSessions = new Map(); // upstreamSessionId -> targetId
    this.announcedSessions = new Set();
    this.autoAttached = false;
    this.disposed = false;

    this.ws.on("message", (raw) => void this._onClientMessage(raw));
  }

  _send(obj) {
    if (this.disposed || this.ws.closed) return;
    this.ws.send(JSON.stringify(obj));
  }

  handleUpstreamAttached(params) {
    if (this.disposed || !params?.sessionId) return;
    if (this.announcedSessions.has(params.sessionId)) return;
    this.announcedSessions.add(params.sessionId);
    const info = params.targetInfo || {};
    this._send({
      method: "Target.attachedToTarget",
      params: {
        ...params,
        targetInfo: {
          ...info,
          browserContextId: info.browserContextId || "default",
          attached: true,
        },
        waitingForDebugger: Boolean(params.waitingForDebugger),
      },
    });
  }

  handleUpstreamDetached(params) {
    if (this.disposed || !params?.sessionId) return;
    this.ownedSessions.delete(params.sessionId);
    this.announcedSessions.delete(params.sessionId);
    this._send({ method: "Target.detachedFromTarget", params });
  }

  handleUpstreamSessionEvent(sessionId, method, params) {
    if (this.disposed) return;
    if (method === "Target.attachedToTarget" && params?.sessionId) {
      this.ownedSessions.set(params.sessionId, params.targetInfo?.targetId || "");
      this.broker._proxyBySession.set(params.sessionId, this);
    } else if (method === "Target.detachedFromTarget" && params?.sessionId) {
      this.ownedSessions.delete(params.sessionId);
      this.broker._proxyBySession.delete(params.sessionId);
    }
    this._send({ sessionId, method, params });
  }

  async _attachAllowedTarget(targetId) {
    for (const [sid, tid] of this.ownedSessions.entries()) {
      if (tid === targetId) return sid;
    }
    const attachRes = await this.broker.sendUpstream("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const sessionId = attachRes?.sessionId;
    if (!sessionId) {
      throw new Error(`failed to attach target ${targetId}`);
    }
    this.ownedSessions.set(sessionId, targetId);
    this.broker._proxyBySession.set(sessionId, this);

    let targetInfo = {
      targetId,
      type: "page",
      title: "",
      url: "",
      attached: true,
      browserContextId: "default",
    };
    try {
      const infoRes = await this.broker.sendUpstream("Target.getTargetInfo", { targetId });
      if (infoRes?.targetInfo) {
        targetInfo = {
          ...infoRes.targetInfo,
          browserContextId: infoRes.targetInfo.browserContextId || "default",
          attached: true,
        };
      }
    } catch {}

    this.handleUpstreamAttached({
      sessionId,
      targetInfo,
      waitingForDebugger: false,
    });
    return sessionId;
  }

  async _onClientMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }
    const { id, method, params, sessionId } = msg;
    this.broker.touch();

    const replyOk = (result = {}) => {
      if (id === undefined) return;
      const out = { id, result };
      if (sessionId) out.sessionId = sessionId;
      this._send(out);
    };
    const replyErr = (err) => {
      if (id === undefined) return;
      const errorObj = err?.cdpError || { message: err?.message || String(err) };
      const out = { id, error: errorObj };
      if (sessionId) out.sessionId = sessionId;
      this._send(out);
    };

    try {
      // Session-scoped command (for our attached target or its child OOPIF/worker).
      if (sessionId) {
        if (!this.ownedSessions.has(sessionId)) {
          throw new Error(`sessionId ${sessionId} is not owned by this single-tab proxy`);
        }
        const res = await this.broker.sendUpstream(method, params || {}, sessionId);
        replyOk(res);
        return;
      }

      // Browser-level command intercepted / filtered strictly to allowedTargets.
      switch (method) {
        case "Target.setAutoAttach": {
          // NEVER forward browser-level setAutoAttach to Chrome!
          // Attach ONLY our explicitly selected allowedTargets.
          this.autoAttached = Boolean(params?.autoAttach !== false);
          if (this.autoAttached) {
            for (const tid of this.allowedTargets) {
              await this._attachAllowedTarget(tid);
            }
          }
          replyOk({});
          return;
        }
        case "Target.setDiscoverTargets": {
          replyOk({});
          return;
        }
        case "Target.getTargets": {
          const all = await this.broker.sendUpstream("Target.getTargets", {});
          const filtered = (all?.targetInfos || []).filter(
            (t) => t && this.allowedTargets.has(t.targetId)
          );
          replyOk({ targetInfos: filtered });
          return;
        }
        case "Target.getTargetInfo": {
          if (params?.targetId) {
            if (!this.allowedTargets.has(params.targetId)) {
              throw new Error(`target ${params.targetId} is outside single-tab proxy scope`);
            }
            replyOk(await this.broker.sendUpstream("Target.getTargetInfo", params));
            return;
          }
          try {
            replyOk(await this.broker.sendUpstream("Target.getTargetInfo", {}));
          } catch {
            replyOk({
              targetInfo: {
                targetId: "browser",
                type: "browser",
                title: "",
                url: "",
                attached: true,
              },
            });
          }
          return;
        }
        case "Target.attachToTarget": {
          const tid = params?.targetId;
          if (!tid || !this.allowedTargets.has(tid)) {
            throw new Error(`target ${tid || ""} is outside single-tab proxy scope`);
          }
          const sid = await this._attachAllowedTarget(tid);
          replyOk({ sessionId: sid });
          return;
        }
        case "Target.detachFromTarget": {
          const sid = params?.sessionId;
          if (sid && this.ownedSessions.has(sid)) {
            this.ownedSessions.delete(sid);
            this.announcedSessions.delete(sid);
            this.broker._proxyBySession.delete(sid);
            await this.broker.sendUpstream("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
          }
          replyOk({});
          return;
        }
        case "Target.createTarget": {
          const created = await this.broker.sendUpstream("Target.createTarget", params || {});
          if (created?.targetId) {
            this.allowedTargets.add(created.targetId);
            if (this.autoAttached) {
              await this._attachAllowedTarget(created.targetId);
            }
          }
          replyOk(created);
          return;
        }
        case "Target.closeTarget": {
          const tid = params?.targetId;
          if (!tid || !this.allowedTargets.has(tid)) {
            replyOk({ success: false });
            return;
          }
          this.allowedTargets.delete(tid);
          replyOk(await this.broker.sendUpstream("Target.closeTarget", { targetId: tid }));
          return;
        }
        case "Target.activateTarget": {
          const tid = params?.targetId;
          if (!tid || !this.allowedTargets.has(tid)) {
            throw new Error(`target ${tid || ""} is outside single-tab proxy scope`);
          }
          replyOk(await this.broker.sendUpstream("Target.activateTarget", { targetId: tid }));
          return;
        }
        case "Browser.close": {
          // Never close the user's real Chrome browser!
          replyOk({});
          setImmediate(() => this.ws.close(1000, "client requested close"));
          return;
        }
        case "Target.disposeBrowserContext": {
          replyOk({});
          return;
        }
        default: {
          const res = await this.broker.sendUpstream(method, params || {});
          replyOk(res);
          return;
        }
      }
    } catch (err) {
      replyErr(err);
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const sessions = [...this.ownedSessions.keys()];
    this.ownedSessions.clear();
    this.announcedSessions.clear();
    for (const sid of sessions) {
      this.broker._proxyBySession.delete(sid);
      await this.broker.sendUpstream("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
    }
    if (!this.ws.closed) {
      this.ws.close(1000, "proxy disposed");
    }
  }
}

// ---------------------------------------------------------------------------
// Local Unix Socket RPC Client & Detached Daemon Bootstrap
// ---------------------------------------------------------------------------

function sanitizeKey(raw) {
  const clean = String(raw || "default")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return clean || "default";
}

function brokerPaths(stateDir, key) {
  const dir = path.join(stateDir, "cdp-brokers");
  const safe = sanitizeKey(key);
  let socketPath = path.join(dir, `${safe}.sock`);
  // macOS sockaddr_un.sun_path limit is 104 bytes; keep socket path safely below 96 bytes.
  if (Buffer.byteLength(socketPath, "utf8") >= 96) {
    const uid = typeof process.getuid === "function" ? process.getuid() : "u";
    const hash = crypto
      .createHash("sha256")
      .update(`${stateDir}\0${safe}`)
      .digest("hex")
      .slice(0, 16);
    const shortDir = path.join("/tmp", `pwc-${uid}`);
    fs.mkdirSync(shortDir, { recursive: true, mode: 0o700 });
    socketPath = path.join(shortDir, `${hash}.sock`);
  }
  return {
    dir,
    socketPath,
    metaPath: path.join(dir, `${safe}.json`),
    logPath: path.join(dir, `${safe}.log`),
    lockDir: path.join(dir, `${safe}.lock`),
  };
}

function unixRequest(socketPath, method, reqPath, body = null, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        timeout: timeoutMs,
        headers:
          payload !== null
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {},
      },
      (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          out += d;
        });
        res.on("end", () => {
          let parsed;
          try {
            parsed = out ? JSON.parse(out) : {};
          } catch {
            parsed = { ok: false, error: out || `HTTP ${res.statusCode}` };
          }
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(parsed.error || `broker HTTP ${res.statusCode}`));
          } else {
            resolve(parsed);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`broker request timeout (${method} ${reqPath})`));
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function isBrokerHealthy(socketPath) {
  if (!fs.existsSync(socketPath)) return null;
  try {
    const st = await unixRequest(socketPath, "GET", "/status", null, 2000);
    return st?.ok ? st : null;
  } catch {
    return null;
  }
}

async function acquireLock(lockDir, timeoutMs = 15000) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, "pid"), `${process.pid}\n`, { mode: 0o600 });
      return () => {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {}
      };
    } catch {
      try {
        const pid = Number.parseInt(fs.readFileSync(path.join(lockDir, "pid"), "utf8"), 10);
        if (Number.isFinite(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
          } catch {
            fs.rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return () => {};
}

async function ensureDaemon({
  stateDir,
  key,
  browser = "chrome",
  userDataDir = "",
  cdpUrl = "",
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
}) {
  const paths = brokerPaths(stateDir, key);
  const existing = await isBrokerHealthy(paths.socketPath);
  if (existing) return { paths, status: existing, started: false };

  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const release = await acquireLock(paths.lockDir, connectTimeoutMs);
  try {
    const recheck = await isBrokerHealthy(paths.socketPath);
    if (recheck) return { paths, status: recheck, started: false };

    try {
      fs.unlinkSync(paths.socketPath);
    } catch {}
    try {
      fs.unlinkSync(paths.metaPath);
    } catch {}

    const errLogFd = fs.openSync(paths.logPath, "w", 0o600);
    const args = [
      fileURLToPath(import.meta.url),
      "daemon",
      `--state-dir=${stateDir}`,
      `--key=${key}`,
      `--browser=${browser}`,
      `--idle-timeout=${idleTimeoutMs}`,
      `--connect-timeout=${connectTimeoutMs}`,
    ];
    if (userDataDir) args.push(`--user-data-dir=${userDataDir}`);
    if (cdpUrl) args.push(`--cdp-url=${cdpUrl}`);

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", "ignore", errLogFd],
      env: process.env,
    });
    fs.closeSync(errLogFd);
    child.unref();

    const deadline = Date.now() + connectTimeoutMs + 2000;
    while (Date.now() < deadline) {
      const st = await isBrokerHealthy(paths.socketPath);
      if (st) return { paths, status: st, started: true };
      // Check if daemon exited early with an error.
      let alive = true;
      try {
        process.kill(child.pid, 0);
      } catch {
        alive = false;
      }
      if (!alive) {
        let logMsg = "";
        try {
          logMsg = fs.readFileSync(paths.logPath, "utf8").trim();
        } catch {}
        throw new Error(logMsg || "pw-cdp-broker daemon exited before becoming ready");
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(
      `timed out waiting for pw-cdp-broker (${connectTimeoutMs}ms); if Chrome displayed a remote-debugging confirmation dialog, click Allow and retry`
    );
  } finally {
    release();
  }
}

async function runDaemon(opts) {
  const paths = brokerPaths(opts.stateDir, opts.key);
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });

  const wsUrl = await resolveUpstreamWsUrl({
    userDataDir: opts.userDataDir,
    cdpUrl: opts.cdpUrl,
    browser: opts.browser,
  });
  const upstreamWs = await wsConnect(wsUrl, { timeoutMs: opts.connectTimeoutMs });
  const broker = new CdpBroker({
    upstreamWs,
    upstreamUrl: wsUrl,
    socketPath: paths.socketPath,
    browser: opts.browser,
    idleTimeoutMs: opts.idleTimeoutMs,
  });

  // Verify upstream connection is accepted by Chrome (if Chrome shows an Allow dialog on first
  // command, wait for approval BEFORE opening the local control socket so clients wait cleanly).
  await broker.sendUpstream("Browser.getVersion", {}, undefined, opts.connectTimeoutMs);
  await broker.start();

  const metaTmp = `${paths.metaPath}.tmp.${process.pid}`;
  fs.writeFileSync(
    metaTmp,
    JSON.stringify(
      {
        pid: process.pid,
        browser: opts.browser,
        socketPath: paths.socketPath,
        proxyPort: broker.proxyPort,
        startedAt: new Date().toISOString(),
      },
      null,
      2
    ) + "\n",
    { mode: 0o600 }
  );
  fs.renameSync(metaTmp, paths.metaPath);

  const shutdown = async () => {
    await broker.close();
    try {
      fs.unlinkSync(paths.metaPath);
    } catch {}
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  broker.on("closed", () => {
    try {
      fs.unlinkSync(paths.metaPath);
    } catch {}
    process.exit(0);
  });
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const positional = [];
  const flags = {
    stateDir:
      process.env.PW_CHROME_STATE_DIR ||
      path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "pw-chrome"),
    key: "chrome-all",
    browser: "chrome",
    userDataDir: "",
    cdpUrl: "",
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
    json: false,
    keepQuery: false,
    match: "",
    url: "",
    title: "",
    context: "",
    tab: "",
    limit: 0,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a === "--keep-query") flags.keepQuery = true;
    else if (a.startsWith("--state-dir=")) flags.stateDir = a.slice("--state-dir=".length);
    else if (a === "--state-dir" && argv[i + 1]) flags.stateDir = argv[++i];
    else if (a.startsWith("--key=")) flags.key = a.slice("--key=".length);
    else if (a === "--key" && argv[i + 1]) flags.key = argv[++i];
    else if (a.startsWith("--browser=")) flags.browser = a.slice("--browser=".length);
    else if (a === "--browser" && argv[i + 1]) flags.browser = argv[++i];
    else if (a.startsWith("--user-data-dir=")) flags.userDataDir = a.slice("--user-data-dir=".length);
    else if (a === "--user-data-dir" && argv[i + 1]) flags.userDataDir = argv[++i];
    else if (a.startsWith("--cdp-url=")) flags.cdpUrl = a.slice("--cdp-url=".length);
    else if (a === "--cdp-url" && argv[i + 1]) flags.cdpUrl = argv[++i];
    else if (a.startsWith("--idle-timeout=")) flags.idleTimeoutMs = Number(a.slice("--idle-timeout=".length));
    else if (a === "--idle-timeout" && argv[i + 1]) flags.idleTimeoutMs = Number(argv[++i]);
    else if (a.startsWith("--connect-timeout=")) flags.connectTimeoutMs = Number(a.slice("--connect-timeout=".length));
    else if (a === "--connect-timeout" && argv[i + 1]) flags.connectTimeoutMs = Number(argv[++i]);
    else if (a.startsWith("--match=")) flags.match = a.slice("--match=".length);
    else if (a === "--match" && argv[i + 1]) flags.match = argv[++i];
    else if (a.startsWith("--url=")) flags.url = a.slice("--url=".length);
    else if (a === "--url" && argv[i + 1]) flags.url = argv[++i];
    else if (a.startsWith("--title=")) flags.title = a.slice("--title=".length);
    else if (a === "--title" && argv[i + 1]) flags.title = argv[++i];
    else if (a.startsWith("--context=")) flags.context = a.slice("--context=".length);
    else if (a === "--context" && argv[i + 1]) flags.context = argv[++i];
    else if (a.startsWith("--tab=")) flags.tab = a.slice("--tab=".length);
    else if (a === "--tab" && argv[i + 1]) flags.tab = argv[++i];
    else if (a.startsWith("--limit=")) flags.limit = Number(a.slice("--limit=".length));
    else if (a === "--limit" && argv[i + 1]) flags.limit = Number(argv[++i]);
    else if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function runCli(argv) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  const rest = positional.slice(1);

  if (cmd === "daemon") {
    await runDaemon(flags);
    return;
  }

  if (cmd === "status") {
    const paths = brokerPaths(flags.stateDir, flags.key);
    const st = await isBrokerHealthy(paths.socketPath);
    if (!st) {
      if (flags.json) console.log(JSON.stringify({ ok: false, running: false }));
      else console.log("stopped");
      process.exit(1);
    }
    if (flags.json) console.log(JSON.stringify({ ...st, running: true }, null, 2));
    else console.log(`running pid=${st.pid} proxyPort=${st.proxyPort} activeProxies=${st.activeProxies}`);
    return;
  }

  if (cmd === "stop") {
    const paths = brokerPaths(flags.stateDir, flags.key);
    let pid = 0;
    try {
      const meta = JSON.parse(fs.readFileSync(paths.metaPath, "utf8"));
      if (Number.isFinite(meta?.pid) && meta.pid > 0) pid = meta.pid;
    } catch {}
    const st = await isBrokerHealthy(paths.socketPath);
    if (st?.pid) pid = st.pid;
    if (st) {
      await unixRequest(paths.socketPath, "POST", "/shutdown", {}, 3000).catch(() => {});
    }
    // Wait briefly for graceful daemon exit; fall back to SIGTERM if still alive.
    if (pid > 0) {
      const deadline = Date.now() + 1500;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      if (alive) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
        const termDeadline = Date.now() + 1000;
        while (Date.now() < termDeadline) {
          try {
            process.kill(pid, 0);
          } catch {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    }
    try {
      fs.unlinkSync(paths.socketPath);
    } catch {}
    try {
      fs.unlinkSync(paths.metaPath);
    } catch {}
    if (flags.json) console.log(JSON.stringify({ ok: true, stopped: Boolean(st || pid > 0) }));
    return;
  }

  if (cmd === "ensure") {
    const { status, started } = await ensureDaemon(flags);
    console.log(JSON.stringify({ ...status, started }));
    return;
  }

  if (cmd === "tabs") {
    const { paths } = await ensureDaemon(flags);
    const qs = new URLSearchParams();
    if (flags.match) qs.set("match", flags.match);
    if (flags.url) qs.set("url", flags.url);
    if (flags.title) qs.set("title", flags.title);
    if (flags.context) qs.set("context", flags.context);
    if (flags.limit > 0) qs.set("limit", String(flags.limit));
    if (flags.keepQuery) qs.set("keepQuery", "1");
    const res = await unixRequest(paths.socketPath, "GET", `/tabs?${qs.toString()}`);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(formatTabTable(res.tabs || []));
      if (res.total !== res.count) {
        console.error(`(showing ${res.count} of ${res.total} open page tab(s))`);
      }
    }
    return;
  }

  if (cmd === "focus" || cmd === "activate") {
    const tabArg = flags.tab || rest[0] || "";
    if (!tabArg && !flags.match && !flags.url && !flags.title) {
      throw new Error("usage: pw-cdp-broker.mjs focus <tab-id|index> [--match=...]");
    }
    const { paths } = await ensureDaemon(flags);
    const res = await unixRequest(paths.socketPath, "POST", "/focus", {
      tab: tabArg,
      match: flags.match,
      url: flags.url,
      title: flags.title,
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`focused [${res.target.index}] ${res.target.shortId} ${res.target.title || "(untitled)"} (${res.target.url})`);
    return;
  }

  if (cmd === "close") {
    const targets = rest.length > 0 ? rest : flags.tab ? [flags.tab] : [];
    if (targets.length === 0) {
      throw new Error("usage: pw-cdp-broker.mjs close <tab-id|index>...");
    }
    const { paths } = await ensureDaemon(flags);
    const res = await unixRequest(paths.socketPath, "POST", "/close", { tabs: targets });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else {
      for (const item of res.closed || []) {
        console.log(`closed [${item.index}] ${item.shortId} ${item.title || "(untitled)"} (${item.url})`);
      }
    }
    return;
  }

  if (cmd === "new") {
    const targetUrl = rest[0] || flags.url || "about:blank";
    const { paths } = await ensureDaemon(flags);
    const res = await unixRequest(paths.socketPath, "POST", "/new", { url: targetUrl });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`opened ${res.shortId} (${res.targetId}) ${res.url}`);
    return;
  }

  if (cmd === "proxy-url") {
    const tabArg = flags.tab || rest[0] || "";
    if (!tabArg && !flags.match && !flags.url && !flags.title) {
      throw new Error("usage: pw-cdp-broker.mjs proxy-url --tab=<id|index> | --match=<substr>");
    }
    const { paths } = await ensureDaemon(flags);
    const res = await unixRequest(paths.socketPath, "POST", "/proxy-url", {
      tab: tabArg,
      match: flags.match,
      url: flags.url,
      title: flags.title,
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(res.wsUrl);
    return;
  }

  throw new Error(`unknown broker command: ${cmd || "(empty)"}`);
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(fs.realpathSync(process.argv[1])).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`pw-cdp-broker: ${err?.message || err}`);
    process.exit(1);
  });
}
