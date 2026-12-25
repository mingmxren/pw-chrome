/**
 * lib/ipc.mjs - Zero-dependency local IPC, chunked framing, RFC 6455 WebSocket,
 * URL safety guards, and tab-matching helpers for pw-chrome.
 */

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_PAYLOAD_BYTES = 256 * 1024 * 1024;
const SLAB_COPY_THRESHOLD = 64 * 1024;

export const DEFAULT_TEMP_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_KEEP_TTL_MS = 30 * 60 * 1000;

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
// O(N) Chunked Byte Buffer (Shared by RawWebSocket & NativeMessageDecoder)
// ---------------------------------------------------------------------------

/**
 * Avoids O(N^2) repeated Buffer.concat() while waiting for large multi-chunk frames
 * and prevents small trailing remainders from pinning multi-megabyte ArrayBuffers.
 */
export class ChunkBuffer {
  constructor() {
    this._chunks = [];
    this._offset = 0; // byte offset into _chunks[0]
    this.length = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;
    this._chunks.push(buf);
    this.length += buf.length;
  }

  clear() {
    this._chunks = [];
    this._offset = 0;
    this.length = 0;
  }

  peekBytes(count) {
    if (count <= 0) return Buffer.alloc(0);
    if (this.length < count) return null;
    const first = this._chunks[0];
    if (first.length - this._offset >= count) {
      return first.subarray(this._offset, this._offset + count);
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    let chunkIdx = 0;
    let off = this._offset;
    while (written < count) {
      const c = this._chunks[chunkIdx];
      const avail = c.length - off;
      const take = Math.min(avail, count - written);
      c.copy(out, written, off, off + take);
      written += take;
      chunkIdx++;
      off = 0;
    }
    return out;
  }

  consume(count) {
    if (count <= 0) return Buffer.alloc(0);
    if (this.length < count) return null;
    const first = this._chunks[0];
    const firstAvail = first.length - this._offset;
    let out;
    if (firstAvail >= count) {
      out = Buffer.from(first.subarray(this._offset, this._offset + count));
      this._offset += count;
      if (this._offset >= first.length) {
        this._chunks.shift();
        this._offset = 0;
      } else if (first.length >= SLAB_COPY_THRESHOLD && first.length - this._offset < SLAB_COPY_THRESHOLD / 4) {
        this._chunks[0] = Buffer.from(first.subarray(this._offset));
        this._offset = 0;
      }
    } else {
      out = Buffer.allocUnsafe(count);
      let written = 0;
      while (written < count) {
        const c = this._chunks[0];
        const avail = c.length - this._offset;
        const take = Math.min(avail, count - written);
        c.copy(out, written, this._offset, this._offset + take);
        written += take;
        this._offset += take;
        if (this._offset >= c.length) {
          this._chunks.shift();
          this._offset = 0;
        } else if (c.length >= SLAB_COPY_THRESHOLD && c.length - this._offset < SLAB_COPY_THRESHOLD / 4) {
          this._chunks[0] = Buffer.from(c.subarray(this._offset));
          this._offset = 0;
        }
      }
    }
    this.length -= count;
    return out;
  }
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency RFC 6455 WebSocket Implementation (Client & Server)
// ---------------------------------------------------------------------------

function makeAcceptKey(secKey) {
  return crypto.createHash("sha1").update(String(secKey) + WS_GUID).digest("base64");
}

function truncateUtf8Bytes(str, maxBytes) {
  const buf = Buffer.from(String(str || ""), "utf8");
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  // Back up over any UTF-8 continuation bytes (10xxxxxx) and incomplete lead byte.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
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
  socket.once("close", () => clearTimeout(t));
}

export class RawWebSocket extends EventEmitter {
  constructor(socket, { isClient = false } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.closed = false;
    this._buf = new ChunkBuffer();
    this._fragOpcode = 0;
    this._fragParts = [];
    this._fragBytes = 0;

    socket.setNoDelay(true);
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => {
      if (!this.closed && this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
      this._markClosed(1006, err?.message || "");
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

  feed(head) {
    if (!this.closed && head && head.length > 0) this._onData(head);
  }

  send(text) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeWsFrame(0x1, Buffer.from(String(text), "utf8"), this.isClient));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const reasonBuf = truncateUtf8Bytes(reason, 123);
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
    this._buf.clear();
    this._fragOpcode = 0;
    this._fragParts = [];
    this._fragBytes = 0;
    this.emit("close", code, reason);
  }

  _onData(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return;
    this._buf.push(chunk);
    this._drain();
  }

  _drain() {
    while (!this.closed && this._buf.length >= 2) {
      const hdr2 = this._buf.peekBytes(2);
      const b0 = hdr2[0];
      const b1 = hdr2[1];
      if ((b0 & 0x70) !== 0) {
        this.close(1002, "unexpected reserved bits");
        return;
      }
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.peekBytes(4).readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.peekBytes(10).readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          this.close(1009, "frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      // RFC 6455 section 5.5: control frames MUST NOT be fragmented and MUST have payload <= 125 bytes.
      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        this.close(1002, "invalid control frame");
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (this._buf.length < frameLen) return;

      const rawFrame = this._buf.consume(frameLen);
      let payload;
      if (masked) {
        const mask = rawFrame.subarray(offset, offset + 4);
        payload = Buffer.allocUnsafe(payloadLen);
        const dataStart = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rawFrame[dataStart + i] ^ mask[i & 3];
        }
      } else {
        payload = rawFrame.subarray(offset, frameLen);
      }

      if (opcode === 0x8) {
        const validCode = payload.length >= 2;
        const code = validCode ? payload.readUInt16BE(0) : payload.length === 1 ? 1002 : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        if (!this.closed && !this.socket.destroyed) {
          const replyBody = validCode ? payload.subarray(0, 2) : Buffer.alloc(0);
          try {
            this.socket.write(encodeWsFrame(0x8, replyBody, this.isClient));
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
        if (this._fragOpcode !== 0) {
          this.close(1002, "interleaved data frame during fragmentation");
          return;
        }
        if (fin) {
          this.emit("message", opcode === 0x1 ? payload.toString("utf8") : payload);
        } else {
          this._fragOpcode = opcode;
          this._fragParts = [payload];
          this._fragBytes = payload.length;
        }
      } else if (opcode === 0x0) {
        if (this._fragOpcode === 0) {
          this.close(1002, "unexpected continuation frame");
          return;
        }
        this._fragBytes += payload.length;
        if (this._fragBytes > MAX_WS_PAYLOAD_BYTES) {
          this.close(1009, "message too large");
          return;
        }
        this._fragParts.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragParts, this._fragBytes);
          const origOp = this._fragOpcode;
          this._fragOpcode = 0;
          this._fragParts = [];
          this._fragBytes = 0;
          this.emit("message", origOp === 0x1 ? full.toString("utf8") : full);
        }
      } else {
        this.close(1002, `unsupported opcode 0x${opcode.toString(16)}`);
        return;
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
      if (head && head.length > 0) {
        // Defer pipelined head frame until caller synchronously attaches listeners.
        queueMicrotask(() => ws.feed(head));
      }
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
  if (head && head.length > 0) {
    // Defer pipelined head frame until caller registers message/close/error listeners.
    queueMicrotask(() => ws.feed(head));
  }
  return ws;
}

// ---------------------------------------------------------------------------
// HTTP-over-Unix-Socket RPC & URL / Tab Helpers
// ---------------------------------------------------------------------------

export function validateSocketSecurity(socketPath) {
  if (process.platform === "win32") return;
  const sockPath = String(socketPath || "");
  if (!sockPath || sockPath.startsWith("\\\\.\\pipe\\")) return;

  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
  const parentDir = path.dirname(sockPath);

  let dirStat;
  try {
    dirStat = fs.lstatSync(parentDir);
  } catch (err) {
    throw new Error(`socket security check failed: cannot lstat parent directory '${parentDir}': ${err.message}`);
  }
  if (dirStat.isSymbolicLink()) {
    throw new Error(`socket security check failed: parent directory '${parentDir}' must not be a symlink`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`socket security check failed: parent path '${parentDir}' is not a directory`);
  }
  if (expectedUid !== null && dirStat.uid !== expectedUid) {
    throw new Error(
      `socket security check failed: parent directory '${parentDir}' is owned by uid ${dirStat.uid} (expected ${expectedUid})`
    );
  }
  if ((dirStat.mode & 0o077) !== 0) {
    throw new Error(
      `socket security check failed: parent directory '${parentDir}' has insecure permissions 0${(dirStat.mode & 0o777).toString(8)} (expected 0700)`
    );
  }

  let sockStat;
  try {
    sockStat = fs.lstatSync(sockPath);
  } catch (err) {
    throw new Error(`socket security check failed: cannot lstat socket '${sockPath}': ${err.message}`);
  }
  if (sockStat.isSymbolicLink()) {
    throw new Error(`socket security check failed: socket '${sockPath}' must not be a symlink`);
  }
  if (!sockStat.isSocket()) {
    throw new Error(`socket security check failed: '${sockPath}' is not a Unix domain socket`);
  }
  if (expectedUid !== null && sockStat.uid !== expectedUid) {
    throw new Error(
      `socket security check failed: socket '${sockPath}' is owned by uid ${sockStat.uid} (expected ${expectedUid})`
    );
  }
  if ((sockStat.mode & 0o077) !== 0) {
    throw new Error(
      `socket security check failed: socket '${sockPath}' has insecure permissions 0${(sockStat.mode & 0o777).toString(8)} (expected 0600)`
    );
  }
}

export function unixRequest(socketPath, method, reqPath, body = null, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    try {
      validateSocketSecurity(socketPath);
    } catch (err) {
      reject(err);
      return;
    }
    const payload = body !== null ? JSON.stringify(body) : null;
    let settled = false;
    let req = null;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (err) reject(err);
      else resolve(val);
    };

    const deadline = setTimeout(() => {
      req?.destroy();
      finish(new Error(`bridge request timeout (${method} ${reqPath})`));
    }, timeoutMs);
    deadline.unref?.();

    req = http.request(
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
        res.on("aborted", () => {
          finish(new Error(`bridge response aborted (${method} ${reqPath})`));
        });
        res.on("error", (err) => finish(err));
        res.on("end", () => {
          let parsed;
          try {
            parsed = out ? JSON.parse(out) : {};
          } catch {
            parsed = { ok: false, error: out || `HTTP ${res.statusCode}` };
          }
          if (res.statusCode && res.statusCode >= 400) {
            finish(new Error(parsed.error || `bridge HTTP ${res.statusCode}`));
          } else {
            finish(null, parsed);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      finish(new Error(`bridge request timeout (${method} ${reqPath})`));
    });
    req.on("error", (err) => finish(err));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export const RESTRICTED_PROTOCOLS = new Set([
  "chrome:",
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "chrome-native:",
  "chrome-error:",
  "chrome-distiller:",
  "edge:",
  "devtools:",
  "view-source:",
  "isolated-app:",
]);

export function isDebuggableUrl(url) {
  if (!url) return true;
  const s = String(url).trim();
  if (!s) return true;
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    const low = s.toLowerCase();
    for (const proto of RESTRICTED_PROTOCOLS) {
      if (low.startsWith(proto)) return false;
    }
    return true;
  }
  const proto = parsed.protocol.toLowerCase();
  if (RESTRICTED_PROTOCOLS.has(proto)) return false;
  if (proto === "http:" || proto === "https:") {
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host === "chromewebstore.google.com") return false;
    if (host === "chrome.google.com" && (pathname === "/webstore" || pathname.startsWith("/webstore/"))) {
      return false;
    }
    if (host === "microsoftedge.microsoft.com" && (pathname === "/addons" || pathname.startsWith("/addons/"))) {
      return false;
    }
  }
  return true;
}

export function stripUrlQuery(rawUrl, keepQuery = false) {
  if (!rawUrl || keepQuery) return rawUrl || "";
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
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
