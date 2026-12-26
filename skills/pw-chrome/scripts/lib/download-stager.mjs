/**
 * lib/download-stager.mjs - Safe out-of-process Chrome download staging for pw-chrome.
 *
 * Uses exact `chrome.downloads` correlation when optional `downloads` permission is granted,
 * and falls back to pre-click baseline fingerprinting + IPC-slack delta snapshots + `.crdownload`
 * deferral in hard-timeout subprocesses so macOS TCC prompts never block native-host's event loop
 * and pre-existing user files in ~/Downloads are never stolen.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const CLAIMED_DOWNLOAD_TTL_MS = 5 * 60 * 1000;
const DOWNLOAD_IPC_SLACK_MS = 250;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_HOST_SELF_PATH = path.resolve(__dirname, "../native-host.mjs");

export function resolveProfileDownloadDir(userDataDir, profileDir) {
  const fallback = path.join(os.homedir(), "Downloads");
  if (!userDataDir || !profileDir) return fallback;
  try {
    const prefsPath = path.join(userDataDir, profileDir, "Preferences");
    const prefs = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
    const configured = prefs?.download?.default_directory;
    if (typeof configured === "string" && configured.trim()) {
      return configured.trim();
    }
  } catch {}
  return fallback;
}

function isTempDownloadName(name) {
  const low = String(name || "").toLowerCase();
  return low.endsWith(".crdownload") || low.endsWith(".tmp") || low.endsWith(".part") || low.startsWith(".");
}

function matchesSuggestedOrDedup(name, suggestedFilename) {
  if (!suggestedFilename) return false;
  const target = path.basename(String(suggestedFilename));
  if (name === target) return true;
  // Chrome deduplicates collisions by inserting " (N)" before the extension (e.g. "a (1).txt", "a (1).tar.gz").
  const m = String(name).match(/^(.*) \(\d+\)(.*)$/);
  return Boolean(m && `${m[1]}${m[2]}` === target);
}

function chromeDedupIndex(name, suggestedFilename) {
  if (!suggestedFilename) return 0;
  const target = path.basename(String(suggestedFilename));
  if (name === target) return 0;
  const m = String(name).match(/^(.*) \((\d+)\)(.*)$/);
  if (m && `${m[1]}${m[3]}` === target) return Number.parseInt(m[2], 10);
  return -1;
}

function hasActiveTempDownloadFor(dir, entries, suggestedFilename, minMtimeMs = 0) {
  const recencyCutoff = minMtimeMs > 0 ? minMtimeMs : Date.now() - 60_000;
  for (const name of entries) {
    const low = String(name || "").toLowerCase();
    let isMatchingTemp = false;

    if (low.endsWith(".crdownload")) {
      const stripped = name.slice(0, -".crdownload".length);
      if (
        !suggestedFilename ||
        matchesSuggestedOrDedup(stripped, suggestedFilename) ||
        /^unconfirmed \d+$/i.test(stripped)
      ) {
        isMatchingTemp = true;
      }
    } else if (
      low.startsWith(".com.google.chrome.") ||
      low.startsWith(".org.chromium.chromium.") ||
      low.startsWith(".com.microsoft.edge")
    ) {
      isMatchingTemp = true;
    }

    if (!isMatchingTemp) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (st.isSymbolicLink() || !st.isFile()) continue;
      // Require recency on ALL matching temp files (including exact-stem .crdownload) so an
      // abandoned .crdownload from an earlier failed download can never permanently block staging.
      if (st.mtimeMs >= recencyCutoff) return true;
    } catch {}
  }
  return false;
}

function isMatchedPreExisting(info, preExisting) {
  if (!preExisting) return false;
  if (preExisting instanceof Set) return preExisting.has(info.name);
  if (preExisting instanceof Map) {
    const base = preExisting.get(info.name);
    if (!base) return false;
    if (typeof base !== "object") return true;
    return (
      base.ino === info.ino &&
      base.size === info.size &&
      Math.abs(Number(base.mtimeMs) - info.mtimeMs) < 1
    );
  }
  return false;
}

export function findCompletedDownloadFile(
  dir,
  {
    preExisting = new Set(),
    claimedPaths = new Set(),
    suggestedFilename = "",
    expectedBytes = 0,
    minMtimeMs = 0,
    throwOnReadError = false,
  } = {}
) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (throwOnReadError) throw err;
    return null;
  }

  // Defer while Chrome still has an in-progress .crdownload or intermediate staging file for this
  // download so we wait for Chrome's atomic rename instead of grabbing an older sibling file.
  if (hasActiveTempDownloadFor(dir, entries, suggestedFilename, minMtimeMs)) {
    return null;
  }

  const statOf = (name) => {
    try {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      return !st.isSymbolicLink() && st.isFile()
        ? { name, full, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs }
        : null;
    } catch {
      return null;
    }
  };

  const candidates = [];
  for (const name of entries) {
    if (isTempDownloadName(name)) continue;
    if (preExisting instanceof Set && preExisting.has(name)) continue;
    if (claimedPaths.has(path.join(dir, name))) continue;
    const info = statOf(name);
    if (!info) continue;
    if (isMatchedPreExisting(info, preExisting)) continue;
    candidates.push(info);
  }
  if (candidates.length === 0) return null;

  // Priority 1: exact suggestedFilename or Chrome's "stem (N).ext" dedup variant within window.
  // Rank by exact expectedBytes match first, then newest mtimeMs, then highest Chrome dedup counter (N).
  const named = candidates.filter(
    (info) => matchesSuggestedOrDedup(info.name, suggestedFilename) && (!minMtimeMs || info.mtimeMs >= minMtimeMs)
  );
  if (named.length > 0) {
    named.sort((a, b) => {
      if (expectedBytes > 0) {
        const aExact = a.size === expectedBytes ? 1 : 0;
        const bExact = b.size === expectedBytes ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
      }
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return chromeDedupIndex(b.name, suggestedFilename) - chromeDedupIndex(a.name, suggestedFilename);
    });
    return named[0].full;
  }

  // Priority 2: when Chrome sanitized characters in suggestedFilename, match a unique file written
  // within the download window with positive exact byte-size match (never touches older or zero-byte files).
  if (expectedBytes > 0) {
    const sized = candidates.filter(
      (info) => info.size === expectedBytes && (!minMtimeMs || info.mtimeMs >= minMtimeMs)
    );
    if (sized.length === 1) {
      return sized[0].full;
    }
  }
  return null;
}

function moveFileSync(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    fs.copyFileSync(src, dst);
    fs.unlinkSync(src);
  }
}

function isSafeArtifactLeaf(name) {
  const s = String(name || "");
  return Boolean(s) && s !== "." && s !== ".." && !s.includes("/") && !s.includes("\\");
}

function runDownloadWorkerOutOfProcess(subcommand, spec, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [NATIVE_HOST_SELF_PATH, subcommand], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish({ ok: false, timedOut: true, error: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => finish({ ok: false, error: err?.message || String(err) }));
    child.on("close", (code) => {
      if (code === 0 && stdout.trim()) {
        try {
          finish(JSON.parse(stdout.trim()));
          return;
        } catch {}
      }
      finish({ ok: false, error: (stderr || stdout || `exit ${code}`).trim() });
    });
    try {
      child.stdin.end(JSON.stringify(spec));
    } catch (err) {
      finish({ ok: false, error: err?.message || String(err) });
    }
  });
}

export function runStageWorkerOutOfProcess(spec, timeoutMs = 3000) {
  return runDownloadWorkerOutOfProcess("stage-download", spec, timeoutMs);
}

export async function runSnapshotDownloadsWorker() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const spec = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const { chromeDlDir, beforeMs = 0 } = spec;
  if (!chromeDlDir) {
    process.stdout.write(JSON.stringify({ ok: false, entries: [], error: "missing chromeDlDir" }) + "\n");
    return;
  }
  let names;
  try {
    names = fs.readdirSync(chromeDlDir);
  } catch (err) {
    const msg = String(err?.message || err);
    const code = String(err?.code || "");
    process.stdout.write(
      JSON.stringify({
        ok: false,
        entries: [],
        code,
        error: code && !msg.startsWith(code) ? `${code}: ${msg}` : msg,
      }) + "\n"
    );
    return;
  }
  const cutoff = Number(beforeMs || 0);
  const entries = [];
  for (const name of names) {
    if (isTempDownloadName(name)) continue;
    try {
      const st = fs.lstatSync(path.join(chromeDlDir, name));
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (cutoff > 0) {
        const isOlderThanCutoff =
          st.mtimeMs < cutoff && !(Number.isInteger(st.mtimeMs) && st.mtimeMs === Math.floor(cutoff));
        if (!isOlderThanCutoff) continue;
      }
      entries.push({ name, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  process.stdout.write(JSON.stringify({ ok: true, entries }) + "\n");
}

export async function runStageDownloadWorker() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const spec = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const {
    chromeDlDir = "",
    exactSourcePath = "",
    downloadPath = "",
    behavior = "",
    guid = "",
    suggestedFilename = "",
    expectedBytes = 0,
    minMtimeMs = 0,
    preExisting = [],
    preExistingEntries = [],
    claimedPaths = [],
  } = spec;

  if (!downloadPath || !isSafeArtifactLeaf(guid) || (!exactSourcePath && !chromeDlDir)) {
    process.stdout.write(JSON.stringify({ ok: false, error: "invalid stage spec" }) + "\n");
    return;
  }

  const claimed = new Set(Array.isArray(claimedPaths) ? claimedPaths : []);
  let found = null;

  if (exactSourcePath) {
    // Exact source path supplied by extension chrome.downloads correlation: zero directory scanning!
    for (const delayMs of [0, 30, 70, 150, 300]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (claimed.has(exactSourcePath)) break;
      try {
        const st = fs.lstatSync(exactSourcePath);
        if (!st.isSymbolicLink() && st.isFile()) {
          found = exactSourcePath;
          break;
        }
      } catch {}
    }
  } else {
    const preMap = new Map();
    if (Array.isArray(preExisting)) {
      for (const name of preExisting) {
        if (typeof name === "string" && name) preMap.set(name, true);
      }
    }
    if (Array.isArray(preExistingEntries)) {
      for (const item of preExistingEntries) {
        if (item && typeof item === "object" && item.name) {
          preMap.set(String(item.name), {
            ino: item.ino,
            size: item.size,
            mtimeMs: item.mtimeMs,
          });
        }
      }
    }
    for (const delayMs of [0, 30, 70, 150, 300, 500, 700]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      try {
        found = findCompletedDownloadFile(chromeDlDir, {
          preExisting: preMap,
          claimedPaths: claimed,
          suggestedFilename,
          expectedBytes: Number(expectedBytes || 0),
          minMtimeMs: Number(minMtimeMs || 0),
          throwOnReadError: true,
        });
      } catch (err) {
        const msg = String(err?.message || err);
        const code = String(err?.code || "");
        process.stdout.write(
          JSON.stringify({
            ok: false,
            code,
            error: `readdir(${chromeDlDir}): ${code && !msg.startsWith(code) ? `${code}: ${msg}` : msg}`,
          }) + "\n"
        );
        return;
      }
      if (found) break;
    }
  }

  if (!found) {
    process.stdout.write(JSON.stringify({ ok: false, missed: true }) + "\n");
    return;
  }

  const leaf =
    behavior === "allowAndName" ? guid : path.basename(suggestedFilename || path.basename(found));
  if (!isSafeArtifactLeaf(leaf)) {
    process.stdout.write(JSON.stringify({ ok: false, error: "unsafe artifact filename" }) + "\n");
    return;
  }
  const dst = path.join(downloadPath, leaf);
  moveFileSync(found, dst);
  process.stdout.write(JSON.stringify({ ok: true, src: found, dst, exact: Boolean(exactSourcePath) }) + "\n");
}

export class DownloadStager {
  constructor({
    getDownloadDir,
    log = () => {},
    defaultDownloadPath = "",
    claimedPaths = null,
    hasDownloadsPermission = () => false,
    getChromeDownloads = () => [],
    cancelChromeDownload = async () => ({ ok: false, supported: false }),
    denyOnTab = async () => {},
  }) {
    this._getDownloadDir = getDownloadDir;
    this._log = log;
    this._claimedPaths = claimedPaths || new Map(); // path -> claimedAtMs (pruned after 5m)
    this._hasDownloadsPermission = hasDownloadsPermission;
    this._getChromeDownloads = getChromeDownloads;
    this._cancelChromeDownload = cancelChromeDownload;
    this._denyOnTab = denyOnTab;
    this.behavior = defaultDownloadPath
      ? { behavior: "allowAndName", downloadPath: String(defaultDownloadPath) }
      : null;
    this._active = new Map(); // guid -> record
    this._claimedDownloadIds = new Set();
    this._cancelledGuids = new Map(); // guid -> timestamp
    this._pendingCancels = new Map(); // guid -> { rec, timer }
    this._completionWaiters = new Map(); // guid -> { rec, resolve, timer }
    this._baselineByDir = new Map(); // dir -> Map<name, { name, ino, size, mtimeMs }>
    this._baselinePromises = new Map(); // dir -> Promise<Map | null>
    this._stageChain = Promise.resolve();
    this._tccCooldownUntil = 0;

    if (this._shouldStageCurrentBehavior() && !this._hasDownloadsPermission()) {
      this._scheduleBaselineRefresh();
    }
  }

  get claimedPaths() {
    this._pruneClaimedPaths();
    return new Set(this._claimedPaths.keys());
  }

  isDenied() {
    return this.behavior?.behavior === "deny";
  }

  _pruneClaimedPaths(now = Date.now()) {
    for (const [p, ts] of this._claimedPaths.entries()) {
      if (now - ts > CLAIMED_DOWNLOAD_TTL_MS) this._claimedPaths.delete(p);
    }
    for (const [g, ts] of this._cancelledGuids.entries()) {
      if (now - ts > CLAIMED_DOWNLOAD_TTL_MS) this._cancelledGuids.delete(g);
    }
  }

  _claimPath(filePath) {
    if (!filePath) return;
    const now = Date.now();
    this._pruneClaimedPaths(now);
    this._claimedPaths.set(String(filePath), now);
  }

  _activeClaimedPathsList() {
    this._pruneClaimedPaths();
    return [...this._claimedPaths.keys()];
  }

  _shouldStageCurrentBehavior() {
    const behavior = this.behavior?.behavior || "";
    const downloadPath = this.behavior?.downloadPath || "";
    return Boolean(downloadPath && (behavior === "allowAndName" || behavior === "allow"));
  }

  _scoreChromeDownloadCandidate(rec, item) {
    if (!item || !Number.isFinite(Number(item.id))) return -1;
    const id = Number(item.id);
    if (rec.chromeDownloadId !== null && rec.chromeDownloadId === id) return 1000;
    if (this._claimedDownloadIds.has(id)) return -1;
    const refTime = Number(item.startTimeMs || item.updatedAt || 0);
    if (refTime > 0 && Math.abs(refTime - rec.startedAt) > 15_000) return -1;

    let score = 0;
    const urlMatch = Boolean(rec.url && (item.url === rec.url || item.finalUrl === rec.url));
    if (urlMatch) score += 10;
    const fileMatch = Boolean(
      rec.suggestedFilename &&
        item.filename &&
        matchesSuggestedOrDedup(path.basename(item.filename), rec.suggestedFilename)
    );
    if (fileMatch) score += 8;
    if (score === 0) return -1;
    return score;
  }

  _correlateChromeDownload(rec) {
    if (!this._hasDownloadsPermission()) return null;
    const list = this._getChromeDownloads();
    if (!Array.isArray(list) || list.length === 0) return null;

    let best = null;
    let bestScore = -1;
    let bestDelta = Infinity;
    for (const item of list) {
      const score = this._scoreChromeDownloadCandidate(rec, item);
      if (score < 0) continue;
      const delta = Math.abs(Number(item.startTimeMs || item.updatedAt || rec.startedAt) - rec.startedAt);
      if (score > bestScore || (score === bestScore && delta < bestDelta)) {
        best = item;
        bestScore = score;
        bestDelta = delta;
      }
    }
    if (best) {
      rec.chromeDownloadId = Number(best.id);
      this._claimedDownloadIds.add(rec.chromeDownloadId);
      if (best.filename) rec.exactSourcePath = String(best.filename);
      if (best.state) rec.chromeDownloadState = String(best.state);
    }
    return best;
  }

  _armPendingCancel(rec) {
    if (!rec?.guid || !this._hasDownloadsPermission()) return;
    if (this._pendingCancels.has(rec.guid)) return;
    const timer = setTimeout(() => {
      this._pendingCancels.delete(rec.guid);
    }, 5000);
    timer.unref?.();
    this._pendingCancels.set(rec.guid, { rec, timer });
  }

  _clearPendingCancel(guid) {
    const entry = this._pendingCancels.get(guid);
    if (!entry) return;
    clearTimeout(entry.timer);
    this._pendingCancels.delete(guid);
  }

  _scheduleBaselineRefresh(dirOverride = "") {
    if (this._hasDownloadsPermission() || this._tccCooldownUntil > Date.now()) return null;
    const chromeDlDir = String(dirOverride || this._getDownloadDir() || "");
    if (!chromeDlDir) return null;
    // Capture high-res cutoff synchronously BEFORE spawning child so files written after
    // baseline scheduling (e.g. a fast download starting 2ms later) are never falsely marked pre-existing.
    const baselineCutoff = performance.timeOrigin + performance.now();
    const job = runDownloadWorkerOutOfProcess(
      "snapshot-downloads",
      { chromeDlDir, beforeMs: baselineCutoff },
      600
    )
      .then((res) => {
        if (res?.timedOut) {
          this._tccCooldownUntil = Date.now() + 60_000;
          return null;
        }
        if (res?.ok && Array.isArray(res.entries)) {
          const map = new Map();
          for (const item of res.entries) {
            if (item && typeof item === "object" && item.name) {
              map.set(String(item.name), item);
            }
          }
          this._baselineByDir.set(chromeDlDir, map);
          return map;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        if (this._baselinePromises.get(chromeDlDir) === job) {
          this._baselinePromises.delete(chromeDlDir);
        }
      });
    this._baselinePromises.set(chromeDlDir, job);
    return job;
  }

  configure({ behavior = "default", downloadPath = "" } = {}) {
    // Pure in-memory state update + non-blocking out-of-process baseline refresh (NEVER sync fs I/O
    // on main thread, which on macOS would freeze the Native Messaging host on a TCC prompt).
    this.behavior = {
      behavior: String(behavior || "default"),
      downloadPath: String(downloadPath || ""),
    };
    if (this._shouldStageCurrentBehavior() && !this._hasDownloadsPermission()) {
      this._scheduleBaselineRefresh();
    }
  }

  onWillBegin(params, { tabId = null } = {}) {
    const guid = String(params?.guid || "");
    if (!guid) return;
    const now = Date.now();
    this._pruneClaimedPaths(now);
    const chromeDlDir = this._getDownloadDir();
    const rec = {
      guid,
      tabId,
      url: String(params?.url || ""),
      suggestedFilename: String(params?.suggestedFilename || ""),
      chromeDlDir,
      startedAt: now,
      denied: false,
      cancelled: this._cancelledGuids.has(guid),
      chromeDownloadId: null,
      chromeDownloadState: "",
      exactSourcePath: "",
      baselineSnapshot: new Map(this._baselineByDir.get(chromeDlDir) || []),
      baselinePromise: this._baselinePromises.get(chromeDlDir) || null,
      deltaPreExisting: new Map(),
      snapshotPromise: null,
    };

    if (this._hasDownloadsPermission()) {
      this._correlateChromeDownload(rec);
    }

    if (this.isDenied() || rec.cancelled) {
      rec.denied = true;
      this._active.set(guid, rec);
      if (this.isDenied() && tabId !== null && tabId !== undefined) {
        void this._denyOnTab(tabId).catch(() => {});
      }
      if (this._hasDownloadsPermission()) {
        if (rec.chromeDownloadId !== null) {
          void this._cancelChromeDownload(rec.chromeDownloadId).catch(() => {});
        } else {
          this._armPendingCancel(rec);
        }
      }
      return;
    }

    // Pure in-memory registration so Browser.downloadWillBegin is forwarded immediately with 0 sync fs I/O.
    this._active.set(guid, rec);

    // When chrome.downloads permission is NOT granted, capture a per-download delta snapshot of any
    // files created AFTER baseline and strictly BEFORE the IPC hop window (startedAt - 250ms), so
    // files written by Chrome 1-20ms before Page.downloadWillBegin crosses IPC are NEVER marked pre-existing.
    if (!this._hasDownloadsPermission() && this._shouldStageCurrentBehavior() && this._tccCooldownUntil <= now) {
      rec.snapshotPromise = runDownloadWorkerOutOfProcess(
        "snapshot-downloads",
        {
          chromeDlDir: rec.chromeDlDir,
          suggestedFilename: rec.suggestedFilename,
          beforeMs: rec.startedAt - DOWNLOAD_IPC_SLACK_MS,
        },
        600
      )
        .then((res) => {
          if (res?.timedOut) {
            this._tccCooldownUntil = Date.now() + 60_000;
            return;
          }
          if (res?.ok && Array.isArray(res.entries)) {
            for (const item of res.entries) {
              if (item && typeof item === "object" && item.name) {
                rec.deltaPreExisting.set(String(item.name), item);
              }
            }
          }
        })
        .catch(() => {});
    }
  }

  onChromeDownloadEvent(item, _eventType = "") {
    if (!item || !Number.isFinite(Number(item.id))) return;
    const id = Number(item.id);

    // 1. Check denied / cancelled downloads awaiting chrome.downloads correlation.
    for (const [guid, pending] of [...this._pendingCancels.entries()]) {
      if (this._scoreChromeDownloadCandidate(pending.rec, item) >= 0) {
        pending.rec.chromeDownloadId = id;
        this._claimedDownloadIds.add(id);
        this._clearPendingCancel(guid);
        void this._cancelChromeDownload(id).catch(() => {});
        return;
      }
    }

    // 2. Correlate with active downloads or active completion waiters.
    const recordsToCheck = [...this._active.values()];
    for (const waiter of this._completionWaiters.values()) {
      if (!this._active.has(waiter.rec.guid)) recordsToCheck.push(waiter.rec);
    }
    for (const rec of recordsToCheck) {
      if (rec.chromeDownloadId === id || (rec.chromeDownloadId === null && this._scoreChromeDownloadCandidate(rec, item) >= 0)) {
        rec.chromeDownloadId = id;
        this._claimedDownloadIds.add(id);
        if (item.filename) rec.exactSourcePath = String(item.filename);
        if (item.state) rec.chromeDownloadState = String(item.state);

        if (rec.denied || rec.cancelled) {
          void this._cancelChromeDownload(id).catch(() => {});
          return;
        }

        const waiter = this._completionWaiters.get(rec.guid);
        if (
          waiter &&
          ((item.state === "complete" && item.filename) || item.state === "interrupted")
        ) {
          clearTimeout(waiter.timer);
          this._completionWaiters.delete(rec.guid);
          waiter.resolve(item);
        }
        return;
      }
    }
  }

  async cancel(guid) {
    const g = String(guid || "");
    if (!g) return;
    this._cancelledGuids.set(g, Date.now());
    const rec = this._active.get(g) || null;
    this._active.delete(g);

    const waiter = this._completionWaiters.get(g);
    if (waiter) {
      clearTimeout(waiter.timer);
      this._completionWaiters.delete(g);
      waiter.resolve(null);
    }

    if (rec) {
      rec.cancelled = true;
      if (this._hasDownloadsPermission()) {
        const matched = rec.chromeDownloadId !== null ? { id: rec.chromeDownloadId } : this._correlateChromeDownload(rec);
        if (matched && Number.isFinite(Number(matched.id))) {
          await this._cancelChromeDownload(Number(matched.id)).catch(() => {});
        } else {
          this._armPendingCancel(rec);
        }
      }
    }
  }

  clear() {
    this._active.clear();
    for (const entry of this._pendingCancels.values()) clearTimeout(entry.timer);
    this._pendingCancels.clear();
    for (const waiter of this._completionWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this._completionWaiters.clear();
  }

  finalizeCompleted(guid, params, isDisposed) {
    const g = String(guid || "");
    const rec = this._active.get(g) || null;
    if (g) this._active.delete(g);
    if (!rec || rec.denied || rec.cancelled || this._cancelledGuids.has(g) || this.isDenied()) {
      return Promise.resolve();
    }

    const job = this._stageChain.then(() => this._runStage(rec, params, isDisposed));
    this._stageChain = job.catch(() => {});
    return job;
  }

  _waitForChromeDownloadComplete(rec, timeoutMs = 1000) {
    const existing = this._correlateChromeDownload(rec);
    if (existing && ((existing.state === "complete" && existing.filename) || existing.state === "interrupted")) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._completionWaiters.delete(rec.guid);
        resolve(this._correlateChromeDownload(rec));
      }, timeoutMs);
      timer.unref?.();
      this._completionWaiters.set(rec.guid, { rec, resolve, timer });
    });
  }

  async _runStage(rec, params, isDisposed) {
    if (isDisposed() || rec.denied || rec.cancelled || this._cancelledGuids.has(rec.guid) || this.isDenied()) return;

    const behavior = this.behavior?.behavior || "";
    const downloadPath = this.behavior?.downloadPath || "";
    const shouldStage =
      downloadPath &&
      (behavior === "allowAndName" || behavior === "allow") &&
      isSafeArtifactLeaf(rec.guid);
    if (!shouldStage) return;

    // Path 1: Exact file staging via extension optional `downloads` permission (zero directory scan!).
    if (this._hasDownloadsPermission()) {
      const dlItem = await this._waitForChromeDownloadComplete(rec, 1000);
      if (isDisposed() || rec.denied || rec.cancelled || this._cancelledGuids.has(rec.guid)) return;
      if (dlItem?.state === "interrupted") {
        this._log(`download stage skipped interrupted chrome download id=${dlItem.id} guid=${rec.guid}`);
        return;
      }
      const exactPath = String(dlItem?.filename || rec.exactSourcePath || "");
      if (exactPath) {
        if (this._tccCooldownUntil > Date.now()) return;
        const res = await runStageWorkerOutOfProcess(
          {
            exactSourcePath: exactPath,
            downloadPath,
            behavior,
            guid: rec.guid,
            suggestedFilename: rec.suggestedFilename,
            claimedPaths: this._activeClaimedPathsList(),
          },
          3000
        );
        if (res.timedOut) {
          this._tccCooldownUntil = Date.now() + 60_000;
          this._log(`download stage (exact) timed out for guid=${rec.guid}`);
          return;
        }
        if (res.ok) {
          this._claimPath(res.src || exactPath);
          return;
        }
        this._log(`download stage (exact) error guid=${rec.guid}: ${res.error || "missed exact source"}`);
        return;
      }
    }

    // Path 2: Hardened out-of-process directory scan with pre-click baseline fingerprints,
    // per-download delta snapshot (with IPC slack), .crdownload deferral, and claimedPaths.
    if (this._tccCooldownUntil > Date.now()) return;
    if (rec.baselinePromise) {
      // Consume the exact snapshot resolved by rec.baselinePromise (captured before this download began),
      // never this._baselineByDir (which a concurrent download finishing earlier may have refreshed).
      const resolvedBase = await rec.baselinePromise.catch(() => null);
      if (resolvedBase instanceof Map) {
        for (const [k, v] of resolvedBase.entries()) {
          if (!rec.baselineSnapshot.has(k)) rec.baselineSnapshot.set(k, v);
        }
      }
    }
    if (rec.snapshotPromise) {
      await rec.snapshotPromise.catch(() => {});
    }
    if (isDisposed() || rec.denied || rec.cancelled || this._cancelledGuids.has(rec.guid)) return;
    if (this._tccCooldownUntil > Date.now()) return;

    const mergedPreExisting = new Map(rec.baselineSnapshot);
    for (const [k, v] of rec.deltaPreExisting.entries()) {
      mergedPreExisting.set(k, v);
    }

    // Run directory scan + move in a hard-timeout subprocess so macOS TCC Downloads prompts or
    // slow/hung mounts can NEVER block native-host's main event loop.
    const res = await runStageWorkerOutOfProcess(
      {
        chromeDlDir: rec.chromeDlDir,
        downloadPath,
        behavior,
        guid: rec.guid,
        suggestedFilename: rec.suggestedFilename,
        expectedBytes: Number(params?.totalBytes || params?.receivedBytes || 0),
        minMtimeMs: rec.startedAt - DOWNLOAD_IPC_SLACK_MS,
        preExistingEntries: [...mergedPreExisting.values()],
        claimedPaths: this._activeClaimedPathsList(),
      },
      3000
    );
    if (res.timedOut) {
      this._tccCooldownUntil = Date.now() + 60_000;
      this._log(
        `download stage timed out for guid=${rec.guid} (on macOS grant Google Chrome access to ~/Downloads in System Settings -> Privacy & Security -> Files and Folders, or read directly from ${rec.chromeDlDir})`
      );
      return;
    }
    if (res.ok) {
      this._claimPath(res.src);
      if (this._active.size === 0) {
        this._scheduleBaselineRefresh(rec.chromeDlDir);
      }
    } else if (res.missed) {
      this._log(`download stage missed file for guid=${rec.guid} suggested=${rec.suggestedFilename}`);
    } else {
      const tccHint =
        res.code === "EPERM" || res.code === "EACCES"
          ? " (on macOS grant Google Chrome access to ~/Downloads in System Settings -> Privacy & Security -> Files and Folders)"
          : "";
      this._log(`download stage error guid=${rec.guid}: ${res.error || "unknown error"}${tccHint}`);
    }
  }
}
