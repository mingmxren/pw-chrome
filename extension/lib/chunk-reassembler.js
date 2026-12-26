/**
 * extension/lib/chunk-reassembler.js - Bounded TTL + Total-Byte-Cap Native Messaging Reassembly.
 */

import {
  CHUNK_TTL_MS,
  MAX_CHUNKS_PER_MESSAGE,
  MAX_INCOMING_CHUNK_BYTES,
  decodeBase64Utf8,
} from "./constants.js";

export class ChunkReassembler {
  constructor({
    ttlMs = CHUNK_TTL_MS,
    maxTotalBytes = MAX_INCOMING_CHUNK_BYTES,
    now = () => Date.now(),
  } = {}) {
    this.ttlMs = ttlMs;
    this.maxTotalBytes = maxTotalBytes;
    this._now = now;
    // chunkId -> { total, received, parts, encoding, bytes, updatedAt } (Map order = LRU)
    this.entries = new Map();
    this.totalBytes = 0;
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }

  _delete(chunkId) {
    const entry = this.entries.get(chunkId);
    if (!entry) return;
    this.entries.delete(chunkId);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  evictExpired(nowTs = this._now()) {
    for (const [cid, entry] of [...this.entries.entries()]) {
      if (nowTs - entry.updatedAt > this.ttlMs) {
        this._delete(cid);
      }
    }
  }

  push(msg, nowTs = this._now()) {
    const { chunkId, index, total, data, encoding } = msg;
    if (
      !chunkId ||
      !Number.isInteger(total) ||
      total <= 0 ||
      total > MAX_CHUNKS_PER_MESSAGE ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= total ||
      typeof data !== "string"
    ) {
      return null;
    }

    this.evictExpired(nowTs);

    const enc = encoding || "utf16";
    const chunkBytes = enc === "base64" ? data.length : data.length * 2;
    if (chunkBytes > this.maxTotalBytes) {
      this._delete(chunkId);
      return null;
    }

    let entry = this.entries.get(chunkId);
    if (entry && (entry.total !== total || entry.encoding !== enc)) {
      this._delete(chunkId);
      entry = null;
    }
    if (!entry) {
      entry = { total, received: 0, parts: new Array(total), encoding: enc, bytes: 0, updatedAt: nowTs };
      this.entries.set(chunkId, entry);
    }

    if (entry.parts[index] === undefined) {
      if (entry.bytes + chunkBytes > this.maxTotalBytes) {
        this._delete(chunkId);
        return null;
      }
      // Evict oldest incomplete transfers until adding this chunk stays within maxTotalBytes.
      while (this.totalBytes + chunkBytes > this.maxTotalBytes) {
        let evicted = false;
        for (const oldId of this.entries.keys()) {
          if (oldId !== chunkId) {
            this._delete(oldId);
            evicted = true;
            break;
          }
        }
        if (!evicted) {
          this._delete(chunkId);
          return null;
        }
      }
      entry.parts[index] = data;
      entry.received += 1;
      entry.bytes += chunkBytes;
      this.totalBytes += chunkBytes;
    }

    entry.updatedAt = nowTs;
    // Refresh LRU order.
    this.entries.delete(chunkId);
    this.entries.set(chunkId, entry);

    if (entry.received < entry.total) return null;

    this._delete(chunkId);
    try {
      const text =
        entry.encoding === "base64"
          ? decodeBase64Utf8(entry.parts.join(""))
          : entry.parts.join("");
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
}
