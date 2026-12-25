/**
 * lib/ipc.mjs - Zero-dependency local IPC, RFC 6455 WebSocket, and tab-matching helpers for pw-chrome.
 */

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const DEFAULT_TEMP_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_KEEP_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_IDLE_TIMEOUT_MS = DEFAULT_TEMP_TTL_MS;

export function parseDurationMs(raw, label = "duration") {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) throw new Error(`invalid ${label} value: empty`);
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10);
  const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/g;
  let total = 0;
  let consumed = 0;
  for (const m of s.matchAll(tokenRe)) {
    if (m.index !== consumed) {
      const gap = s.slice(consumed, m.index).trim();
      if (gap) throw new Error(`invalid ${label} value: ${raw}`);
    }
    const val = Number.parseFloat(m[1]);
    const unit = m[2];
    const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
    total += val * mult;
    consumed = m.index + m[0].length;
  }
  if (consumed === 0 || s.slice(consumed).trim() !== "" || !Number.isFinite(total)) {
    throw new Error(`invalid ${label} value: ${raw} (use ms or e.g. 15m, 30m, 1h, 90s, 0)`);
  }
  return Math.round(total);
}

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

function scheduleSocketDestroy(socket, delayMs = 150) {
  if (!socket || socket.destroyed) return;
  const t = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, delayMs);
  t.unref?.();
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
        scheduleSocketDestroy(this.socket, 100);
      }
      this._markClosed(1000, "");
    });
  }

  destroy() {
    if (!this.socket.destroyed) this.socket.destroy();
    this._markClosed(1006, "destroyed");
  }

  feed(head) {
    if (head && head.length > 0) this._onData(head);
  }

  send(text) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeWsFrame(0x1, Buffer.from(String(text), "utf8"), this.isClient));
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
      } catch {}
      this.socket.end();
      scheduleSocketDestroy(this.socket, 150);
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

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        if (!this.closed && !this.socket.destroyed) {
          try {
            this.socket.write(encodeWsFrame(0x8, payload.subarray(0, 2), this.isClient));
          } catch {}
          this.socket.end();
          scheduleSocketDestroy(this.socket, 150);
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
      } else if (opcode === 0x0 && this._fragOpcode !== 0) {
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

export function wsConnect(wsUrl, { timeoutMs = 15000 } = {}) {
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
      reject(new Error(`timed out connecting to bridge proxy (${timeoutMs}ms)`));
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
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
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
        finishErr(new Error(`bridge proxy upgrade rejected (HTTP ${res.statusCode}): ${body.trim()}`));
      });
    });

    req.on("error", (err) => finishErr(new Error(`bridge proxy connection error: ${err.message}`)));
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
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${makeAcceptKey(key)}`,
      "",
      "",
    ].join("\r\n")
  );
  const ws = new RawWebSocket(socket, { isClient: false });
  ws.feed(head);
  return ws;
}

// ---------------------------------------------------------------------------
// HTTP-over-Unix-Socket RPC & Tab Filtering Helpers
// ---------------------------------------------------------------------------

export function unixRequest(socketPath, method, reqPath, body = null, timeoutMs = 15000) {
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
            reject(new Error(parsed.error || `bridge HTTP ${res.statusCode}`));
          } else {
            resolve(parsed);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`bridge request timeout (${method} ${reqPath})`));
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export const NON_DEBUGGABLE_URL_PREFIXES = [
  "chrome:",
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "edge:",
  "devtools:",
  "view-source:",
  "https://chrome.google.com/webstore",
  "https://chromewebstore.google.com/",
];

export function isDebuggableUrl(url) {
  if (!url) return true;
  const s = String(url).trim().toLowerCase();
  if (!s) return true;
  return !NON_DEBUGGABLE_URL_PREFIXES.some((prefix) => s.startsWith(prefix));
}

export function stripUrlQuery(rawUrl, keepQuery = false) {
  if (!rawUrl || keepQuery) return rawUrl || "";
  try {
    const u = new URL(rawUrl);
    if (u.origin && u.origin !== "null") return `${u.origin}${u.pathname}`;
    if (u.protocol && (u.host || u.protocol === "file:")) return `${u.protocol}//${u.host}${u.pathname}`;
    return `${u.protocol}${u.pathname}`;
  } catch {
    return String(rawUrl).split("?")[0].split("#")[0];
  }
}

export function filterPages(pages, { match, url, title, context } = {}) {
  const mLow = match ? String(match).toLowerCase() : "";
  const uLow = url ? String(url).toLowerCase() : "";
  const tLow = title ? String(title).toLowerCase() : "";
  const cLow = context ? String(context).toLowerCase() : "";
  return pages.filter((p) => {
    if (cLow && !String(p.contextId || "").toLowerCase().startsWith(cLow)) return false;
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

export function resolveSingleTarget(pages, { tab, match, url, title }) {
  if (tab !== undefined && tab !== null && String(tab) !== "") {
    const query = String(tab).trim();
    if (/^\d+$/.test(query)) {
      const idx = Number.parseInt(query, 10);
      const byIdx = pages.find((p) => p.index === idx);
      if (!byIdx) {
        throw new Error(`tab index ${idx} out of range (found ${pages.length} tab(s))`);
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
    throw new Error(`tab not found for selector '${query}' (run 'pw-chrome tabs <profile>' to list)`);
  }

  const matches = filterPages(pages, { match, url, title });
  if (matches.length === 0) {
    throw new Error(
      `no open tab matched filter (match=${match || ""}, url=${url || ""}, title=${title || ""}; inspected ${pages.length} tab(s))`
    );
  }
  return matches[0];
}
