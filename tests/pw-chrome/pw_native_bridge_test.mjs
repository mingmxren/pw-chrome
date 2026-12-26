#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const brokerMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/lib/ipc.mjs")).href);
const browsersMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/lib/browsers.mjs")).href);
const hostMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/native-host.mjs")).href);
const cdpToolsMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/lib/cdp-tools.mjs")).href);
const mcpMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/lib/mcp-server.mjs")).href);
const extBgMod = await import(pathToFileURL(path.join(repoRoot, "extension/background.js")).href);
const cwsMod = await import(pathToFileURL(path.join(repoRoot, "scripts/pack-cws.mjs")).href);
const cliScript = path.join(repoRoot, "skills/pw-chrome/scripts/pw-chrome.mjs");

function makeFakeUserDataDir(tmpRoot, profiles) {
  const userDataDir = path.join(tmpRoot, "chrome-data");
  fs.mkdirSync(userDataDir, { recursive: true });
  const infoCache = {};
  for (const p of profiles) {
    infoCache[p.dir] = { name: p.name };
    const pDir = path.join(userDataDir, p.dir);
    fs.mkdirSync(pDir, { recursive: true });
    if (p.bridgeInstalled) {
      fs.writeFileSync(
        path.join(pDir, "Preferences"),
        JSON.stringify({
          extensions: {
            settings: {
              [hostMod.BRIDGE_EXT_ID]: { state: 1, location: 4 },
            },
          },
        })
      );
    }
  }
  fs.writeFileSync(path.join(userDataDir, "Local State"), JSON.stringify({ profile: { info_cache: infoCache } }));
  return userDataDir;
}

function createFakeExtensionHarness(server, initialTabs) {
  const tabs = new Map(initialTabs.map((t) => [t.tabId, { ...t }]));
  const attached = new Set();
  const ownedBySession = new Map();
  const sessions = new Map();
  const cdpCalls = [];
  const hostMessages = [];
  let nextTabId = 5000;
  let nextGroupId = 10;

  async function handleFromHost(msg) {
    hostMessages.push(msg);
    if (msg.type === "host.hello") return;
    if (msg.type !== "req") return;

    const { id, method, params = {} } = msg;
    const replyOk = (result) => void server.handleExtensionMessage({ type: "res", id, ok: true, result });
    const replyErr = (message) => void server.handleExtensionMessage({ type: "res", id, ok: false, error: { message } });

    try {
      switch (method) {
        case "session.upsert": {
          const prev = sessions.get(params.session) || {};
          const next = { ...prev, ...params };
          sessions.set(params.session, next);
          replyOk({ ok: true, session: next });
          return;
        }
        case "session.setPolicy": {
          const rec = sessions.get(params.session);
          if (rec && rec.mode !== "existing-tab" && typeof params.closeOnDisconnect === "boolean") {
            rec.closeOnDisconnect = params.closeOnDisconnect;
            rec.mode = params.closeOnDisconnect ? "temp-group" : "keep-open";
          }
          replyOk({ ok: true, updated: Boolean(rec) });
          return;
        }
        case "session.markDetached": {
          const rec = sessions.get(params.session);
          if (rec) rec.deferredClose = true;
          replyOk({ ok: true });
          return;
        }
        case "session.clearMeta": {
          sessions.delete(params.session);
          replyOk({ ok: true });
          return;
        }
        case "session.list": {
          replyOk({ sessions: [...sessions.values()] });
          return;
        }
        case "tabs.list":
          replyOk({
            tabs: [...tabs.values()].map((t) => ({
              ...t,
              attached: attached.has(t.tabId),
              ownedBySession: ownedBySession.get(t.tabId) || "",
            })),
          });
          return;
        case "tabs.focus": {
          const t = tabs.get(Number(params.tabId));
          if (!t) throw new Error("tab not found");
          for (const x of tabs.values()) x.active = x.tabId === t.tabId;
          replyOk({ tabId: t.tabId, windowId: t.windowId });
          return;
        }
        case "tabs.close": {
          const closed = [];
          for (const tid of params.tabIds || []) {
            attached.delete(Number(tid));
            ownedBySession.delete(Number(tid));
            const existed = tabs.delete(Number(tid));
            closed.push({ tabId: Number(tid), success: existed });
          }
          replyOk({ closed });
          return;
        }
        case "tabs.create": {
          const tabId = nextTabId++;
          const groupId = params.session && params.tabGroup !== false ? nextGroupId++ : null;
          const tab = {
            tabId,
            windowId: 1,
            windowIndex: tabs.size,
            active: Boolean(params.active),
            title: "Created Tab",
            url: params.url || "about:blank",
            discarded: false,
            groupId,
            groupTitle: params.session && params.tabGroup !== false ? params.session : "",
            groupColor: params.color || "blue",
          };
          tabs.set(tabId, tab);
          if (params.session) ownedBySession.set(tabId, params.session);
          replyOk({
            tabId,
            windowId: 1,
            title: tab.title,
            url: tab.url,
            groupId,
            ownedBySession: params.session || "",
          });
          return;
        }
        case "session.closeTabs": {
          const closed = [];
          for (const [tid, owner] of [...ownedBySession.entries()]) {
            if (owner === params.session) {
              attached.delete(tid);
              ownedBySession.delete(tid);
              tabs.delete(tid);
              closed.push(tid);
            }
          }
          sessions.delete(params.session);
          replyOk({ closed });
          return;
        }
        case "session.orphanGroup": {
          for (const [tid, owner] of [...ownedBySession.entries()]) {
            if (owner === params.session) {
              ownedBySession.delete(tid);
              const t = tabs.get(tid);
              if (t) t.groupColor = "grey";
            }
          }
          sessions.delete(params.session);
          replyOk({ ok: true });
          return;
        }
        case "cdp.attach": {
          const tid = Number(params.tabId);
          const t = tabs.get(tid);
          if (!t) throw new Error(`no tab ${tid}`);
          attached.add(tid);
          replyOk({
            tabId: tid,
            targetInfo: {
              targetId: `TGT_${tid}`,
              type: "page",
              title: t.title,
              url: t.url,
              attached: true,
            },
          });
          return;
        }
        case "cdp.detach":
          attached.delete(Number(params.tabId));
          replyOk({ ok: true });
          return;
        case "cdp.send":
          cdpCalls.push({ ...params });
          if (params.method === "Page.getFrameTree") {
            setTimeout(() => {
              replyOk({ frameTree: { frame: { id: `F-${params.tabId}`, url: tabs.get(Number(params.tabId))?.url || "" } } });
            }, 25);
            return;
          }
          if (params.method === "Page.setLifecycleEventsEnabled") {
            void server.handleExtensionMessage({
              type: "cdp.event",
              tabId: Number(params.tabId),
              cdpSessionId: params.cdpSessionId || "",
              method: "Page.lifecycleEvent",
              params: { frameId: `F-${params.tabId}`, name: "DOMContentLoaded" },
            });
            replyOk({});
            return;
          }
          if (params.method === "Runtime.enable") {
            void server.handleExtensionMessage({
              type: "cdp.event",
              tabId: Number(params.tabId),
              cdpSessionId: params.cdpSessionId || "",
              method: "Runtime.executionContextCreated",
              params: {
                context: {
                  id: 1,
                  origin: "https://example.com",
                  name: "",
                  auxData: { isDefault: true, frameId: `F-${params.tabId}`, type: "default" },
                },
              },
            });
            replyOk({});
            return;
          }
          if (params.method === "Runtime.evaluate") {
            replyOk({
              result: {
                type: "string",
                value: `tab=${params.tabId};sid=${params.cdpSessionId || "root"};expr=${params.params?.expression}`,
              },
            });
            return;
          }
          replyOk({});
          return;
        case "binding.set":
          replyOk({ binding: params });
          return;
        default:
          replyErr(`unknown method ${method}`);
      }
    } catch (err) {
      replyErr(err.message);
    }
  }

  return { tabs, attached, ownedBySession, sessions, cdpCalls, hostMessages, handleFromHost };
}

async function wsRpc(ws, payload) {
  return new Promise((resolve, reject) => {
    const onMsg = (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id === payload.id) {
        ws.off("message", onMsg);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result);
      }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify(payload));
  });
}

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`PASS: ${name}`);
    });
}

// 1. Native Messaging framing & decoder tests
await test("Native Messaging binary framing handles split chunks and UTF-8", async () => {
  const m1 = { type: "hello", name: "中文测试-🚀", n: 1 };
  const m2 = { type: "req", id: 2, params: { ok: true } };
  const combined = Buffer.concat([hostMod.encodeNativeMessage(m1), hostMod.encodeNativeMessage(m2)]);

  const received = [];
  const dec = new hostMod.NativeMessageDecoder();
  dec.on("message", (m) => received.push(m));
  // Feed in awkward 3-byte slices to test partial length headers and bodies.
  for (let i = 0; i < combined.length; i += 3) {
    dec.push(combined.subarray(i, i + 3));
  }
  assert.deepEqual(received, [m1, m2]);
});

// 2. stripUrlQuery & parseDurationMs
await test("stripUrlQuery and parseDurationMs handle edge cases cleanly", async () => {
  assert.equal(brokerMod.stripUrlQuery("https://example.com/a/b?token=secret#frag"), "https://example.com/a/b");
  assert.equal(brokerMod.stripUrlQuery("https://user:pass@example.com/a/b?k=v#h"), "https://example.com/a/b");
  assert.equal(brokerMod.stripUrlQuery("chrome://newtab/"), "chrome://newtab/");
  assert.equal(brokerMod.stripUrlQuery("chrome://inspect/#remote-debugging"), "chrome://inspect/");
  assert.equal(brokerMod.stripUrlQuery("file:///Users/ming/demo.html?token=abc#sec"), "file:///Users/ming/demo.html");
  assert.equal(brokerMod.stripUrlQuery("file:///C:/Users/demo/index.html?x=1"), "file:///C:/Users/demo/index.html");
  assert.equal(brokerMod.stripUrlQuery("file://fileserver/share/doc.html?k=v"), "file://fileserver/share/doc.html");
  assert.equal(brokerMod.stripUrlQuery("blob:https://example.com/550e8400-e29b-41d4-a716-446655440000#frag"), "blob:https://example.com/550e8400-e29b-41d4-a716-446655440000");
  assert.equal(brokerMod.stripUrlQuery("about:blank"), "about:blank");
  assert.equal(brokerMod.stripUrlQuery("about:blank#frag"), "about:blank");
  assert.equal(brokerMod.stripUrlQuery("data:text/html,<h1>hi</h1>"), "data:text/html,<h1>hi</h1>");

  assert.equal(brokerMod.isDebuggableUrl("https://example.com/"), true);
  assert.equal(brokerMod.isDebuggableUrl("https://chrome.google.com/webstore2"), true);
  assert.equal(brokerMod.isDebuggableUrl("file:///Users/ming/demo.html"), true);
  assert.equal(brokerMod.isDebuggableUrl("about:blank"), true);
  assert.equal(brokerMod.isDebuggableUrl(""), true);
  assert.equal(brokerMod.isDebuggableUrl("chrome://newtab/"), false);
  assert.equal(brokerMod.isDebuggableUrl("chrome-extension://abcdef/popup.html"), false);
  assert.equal(brokerMod.isDebuggableUrl("devtools://devtools/bundled/inspector.html"), false);
  assert.equal(brokerMod.isDebuggableUrl("https://chromewebstore.google.com"), false);
  assert.equal(brokerMod.isDebuggableUrl("https://chromewebstore.google.com/detail/abc"), false);
  assert.equal(brokerMod.isDebuggableUrl("http://chromewebstore.google.com/"), false);
  assert.equal(brokerMod.isDebuggableUrl("https://chrome.google.com/webstore"), false);
  assert.equal(brokerMod.isDebuggableUrl("https://chrome.google.com/webstore/detail/abc"), false);
  assert.equal(brokerMod.isDebuggableUrl("https://microsoftedge.microsoft.com/addons/detail/abc"), false);

  // ChunkBuffer O(N) multi-chunk peek/consume
  const cb = new brokerMod.ChunkBuffer();
  cb.push(Buffer.from("ab"));
  cb.push(Buffer.from("cdef"));
  cb.push(Buffer.from("gh"));
  assert.equal(cb.length, 8);
  assert.equal(cb.peekBytes(4).toString("utf8"), "abcd");
  assert.equal(cb.consume(3).toString("utf8"), "abc");
  assert.equal(cb.consume(5).toString("utf8"), "defgh");
  assert.equal(cb.length, 0);

  // RawWebSocket deferred head + stop draining after close + safe UTF-8 close truncation
  const { EventEmitter } = await import("node:events");
  const fakeSock = Object.assign(new EventEmitter(), {
    destroyed: false,
    writes: [],
    setNoDelay() {},
    write(b) { this.writes.push(b); },
    end() {},
    destroy() { this.destroyed = true; },
  });
  const mkTextFrame = (s) => {
    const p = Buffer.from(s, "utf8");
    const out = Buffer.allocUnsafe(2 + p.length);
    out[0] = 0x81;
    out[1] = p.length;
    p.copy(out, 2);
    return out;
  };
  const wsDrainTest = new brokerMod.RawWebSocket(fakeSock, { isClient: false });
  const got = [];
  wsDrainTest.on("message", (m) => {
    got.push(m);
    if (m === "first") wsDrainTest.close(1000, "中".repeat(60)); // >123 UTF-8 bytes
  });
  wsDrainTest.feed(Buffer.concat([mkTextFrame("first"), mkTextFrame("second-must-not-emit")]));
  assert.deepEqual(got, ["first"], "RawWebSocket must stop draining remaining frames after close()");
  const closePayload = fakeSock.writes[0].subarray(2);
  assert.ok(closePayload.length <= 125, "close frame payload must stay <= 125 bytes");
  assert.equal(closePayload.subarray(2).toString("utf8").includes("\uFFFD"), false, "UTF-8 close reason must not split multibyte chars");

  assert.equal(brokerMod.parseDurationMs("0"), 0);
  assert.equal(brokerMod.parseDurationMs("900000"), 900000);
  assert.equal(brokerMod.parseDurationMs("15m"), 900000);
  assert.equal(brokerMod.parseDurationMs("30m"), 1800000);
  assert.equal(brokerMod.parseDurationMs("1h30m"), 5400000);
  assert.equal(brokerMod.parseDurationMs("90s"), 90000);
  assert.throws(() => brokerMod.parseDurationMs("abc"), /invalid duration/i);
});

// 3. Extension lives at repo root `extension/` (NOT bundled inside `skills/pw-chrome/`) & matches BRIDGE_EXT_ID
await test("extension lives at repo root (not inside skill), has v0.2.0 alarms + deterministic BRIDGE_EXT_ID and no <all_urls>", async () => {
  assert.equal(fs.existsSync(path.join(repoRoot, "skills/pw-chrome/extension")), false, "extension must not be bundled inside skills/pw-chrome/");
  const manifestPath = path.join(repoRoot, "extension/manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, "0.5.0");
  assert.ok(!manifest.host_permissions, "should not request host_permissions / <all_urls>");
  assert.ok(manifest.permissions.includes("debugger"));
  assert.ok(manifest.permissions.includes("nativeMessaging"));
  assert.ok(manifest.permissions.includes("tabs"));
  assert.ok(manifest.permissions.includes("tabGroups"));
  assert.ok(manifest.permissions.includes("storage"));
  assert.ok(manifest.permissions.includes("alarms"));

  const der = Buffer.from(manifest.key, "base64");
  const hex = crypto.createHash("sha256").update(der).digest("hex").slice(0, 32);
  const derivedId = [...hex].map((c) => String.fromCharCode("a".charCodeAt(0) + parseInt(c, 16))).join("");
  assert.equal(derivedId, hostMod.BRIDGE_EXT_ID);
  for (const sz of ["16", "32", "48", "128"]) {
    const iconFile = path.join(repoRoot, "extension", manifest.icons[sz]);
    assert.ok(fs.existsSync(iconFile), `missing icon ${sz}`);
  }
});

// 3b. Storage WAL probe deterministically identifies exact profile even with multiple profiles installed
await test("findProfileDirByStorageProbe distinguishes multiple simultaneously installed profiles", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-probe-test-"));
  try {
    const userDataDir = makeFakeUserDataDir(tmpRoot, [
      { dir: "Default", name: "Ming", bridgeInstalled: true },
      { dir: "Profile 1", name: "P1", bridgeInstalled: true },
      { dir: "Profile 14", name: "Test", bridgeInstalled: true },
      { dir: "CustomTest", name: "CustomTest", bridgeInstalled: true },
    ]);
    const p1WalDir = path.join(userDataDir, "Profile 1", "Local Extension Settings", hostMod.BRIDGE_EXT_ID);
    const p14WalDir = path.join(userDataDir, "Profile 14", "Local Extension Settings", hostMod.BRIDGE_EXT_ID);
    const customWalDir = path.join(userDataDir, "CustomTest", "Local Extension Settings", hostMod.BRIDGE_EXT_ID);
    fs.mkdirSync(p1WalDir, { recursive: true });
    fs.mkdirSync(p14WalDir, { recursive: true });
    fs.mkdirSync(customWalDir, { recursive: true });
    fs.writeFileSync(path.join(p1WalDir, "000003.log"), Buffer.from('pwChromeProbe"nonce-profile-one-1111"'));
    fs.writeFileSync(path.join(p14WalDir, "000003.log"), Buffer.from('pwChromeProbe"nonce-profile-fourteen-2222"'));
    fs.writeFileSync(path.join(customWalDir, "000003.log"), Buffer.from('pwChromeProbe"nonce-custom-dir-3333"'));

    assert.equal(
      hostMod.findProfileDirByStorageProbe(userDataDir, [hostMod.BRIDGE_EXT_ID], ["nonce-profile-one-1111"]),
      "Profile 1"
    );
    assert.equal(
      hostMod.findProfileDirByStorageProbe(userDataDir, [hostMod.BRIDGE_EXT_ID], ["nonce-profile-fourteen-2222"]),
      "Profile 14"
    );
    assert.equal(
      hostMod.findProfileDirByStorageProbe(userDataDir, [hostMod.BRIDGE_EXT_ID], ["nonce-custom-dir-3333"]),
      "CustomTest"
    );
    const infos = hostMod.readChromeProfileInfos(userDataDir, [hostMod.BRIDGE_EXT_ID]);
    assert.ok(infos.some((p) => p.dir === "CustomTest" && p.bridgeInstalled === true));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 3c. Chrome Web Store preflight validator & ZIP packager (strips key, checks padding/trademark/no-innerHTML)
await test("CWS preflight check passes and pack-cws produces a key-stripped ZIP", async () => {
  const check = cwsMod.validateExtensionForCws();
  assert.equal(check.ok, true, `CWS preflight errors: ${check.errors.join("; ")}`);
  assert.equal(check.icon128.width, 128);
  assert.equal(check.icon128.height, 128);
  assert.ok(check.icon128.padLeft >= 14 && check.icon128.padTop >= 14, `expected >=14px padding, got ${JSON.stringify(check.icon128)}`);

  const tmpZip = path.join(os.tmpdir(), `pw-cws-test-${Date.now()}.zip`);
  try {
    const packed = cwsMod.packCws({ outPath: tmpZip });
    assert.equal(packed.strippedKey, true);
    assert.ok(fs.existsSync(tmpZip) && packed.bytes > 1000);
    // Verify manifest.json inside ZIP has NO "key" field
    const { spawnSync } = await import("node:child_process");
    const unzipped = spawnSync("unzip", ["-p", tmpZip, "manifest.json"], { encoding: "utf8" });
    assert.equal(unzipped.status, 0, unzipped.stderr);
    const zManifest = JSON.parse(unzipped.stdout);
    assert.equal("key" in zManifest, false, "CWS upload manifest must not contain 'key'");
    assert.equal(zManifest.name, "PW Browser Bridge");
    assert.ok(zManifest.minimum_chrome_version);
    assert.ok(zManifest.homepage_url);
  } finally {
    try {
      fs.unlinkSync(tmpZip);
    } catch {}
  }
});

// 4. BridgeServer end-to-end: auto-bind, 200 tabs list, single-tab existing attach, temp session cleanup
await test("BridgeServer auto-binds profile, lists 200 tabs with 0 attach, and isolates single-tab CDP proxy", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-bridge-test-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [
    { dir: "Default", name: "Ming", bridgeInstalled: false },
    { dir: "Profile 14", name: "Test", bridgeInstalled: true },
  ]);

  const seedTabs = [];
  for (let i = 0; i < 200; i++) {
    seedTabs.push({
      tabId: 1000 + i,
      windowId: 1,
      windowIndex: i,
      active: i === 0,
      title: i === 77 ? "RocketMQ Topic Dashboard" : `Page ${i}`,
      url:
        i === 77
          ? "https://cloud.tiktok-row.net/rocketmq/topics?secret=xyz"
          : `https://example.test/p/${i}?k=v`,
      discarded: i > 5,
      groupId: null,
      groupTitle: "",
      groupColor: "",
    });
  }

  let harness = null;
  const server = new hostMod.BridgeServer({
    sendExtensionMessage: (msg) => void harness.handleFromHost(msg),
    stateDir,
    browser: "chrome",
    userDataDir,
  });
  harness = createFakeExtensionHarness(server, seedTabs);

  try {
    await server.handleExtensionMessage({
      type: "hello",
      extVersion: "0.1.0",
      instanceId: "inst-test-001",
      binding: null,
      paused: false,
    });

    // Should auto-bind to Profile 14 (Test) since it is the sole installed profile!
    assert.deepEqual(server.binding, { profileDir: "Profile 14", profileName: "Test" });
    const live = await hostMod.listLiveBridges(stateDir);
    assert.equal(live.length, 1);
    assert.equal(live[0].profileDir, "Profile 14");

    // List tabs via Unix socket: 200 tabs returned, 0 attached, query stripped
    const listed = await hostMod.bridgeRpc(live[0], "GET", "/tabs?match=rocketmq");
    assert.equal(listed.total, 200);
    assert.equal(listed.matched, 1);
    assert.equal(listed.tabs[0].tabId, 1077);
    assert.equal(listed.tabs[0].url, "https://cloud.tiktok-row.net/rocketmq/topics");
    assert.equal(harness.attached.size, 0, "listing tabs must attach 0 tabs");

    // Attach ONLY existing tab 1077 via single-tab CDP proxy
    const proxyRes = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      match: "rocketmq",
      background: true,
    });
    assert.equal(proxyRes.created, false);
    assert.equal(proxyRes.target.tabId, 1077);

    // Opaque capability grant URL (64-hex token, no query params leaking policy/tabId)
    assert.match(proxyRes.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]{64}$/);
    assert.equal(proxyRes.cdpUrl, proxyRes.wsUrl);
    // Bad token must be rejected
    await assert.rejects(
      brokerMod.wsConnect(proxyRes.wsUrl.replace(/\/cdp\/[^/?]+/, "/cdp/wrongtoken")),
      /403/
    );
    await assert.rejects(
      brokerMod.wsConnect(proxyRes.wsUrl.replace(/\/cdp\/[^/?]+/, `/cdp/${"0".repeat(64)}`)),
      /403/
    );

    const ws = await brokerMod.wsConnect(proxyRes.wsUrl);
    const events = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (!m.id) events.push(m);
    });

    await wsRpc(ws, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    assert.equal(harness.attached.size, 1, "only the 1 selected tab should be attached");
    assert.ok(harness.attached.has(1077));

    const attachEv = events.find((e) => e.method === "Target.attachedToTarget");
    assert.ok(attachEv, "must emit Target.attachedToTarget");
    const rootSid = attachEv.params.sessionId;
    assert.equal(attachEv.params.targetInfo.browserContextId, "default");

    // Root evaluation routes to tab 1077
    const evalRes = await wsRpc(ws, {
      id: 2,
      sessionId: rootSid,
      method: "Runtime.evaluate",
      params: { expression: "document.title" },
    });
    assert.equal(evalRes.result.value, "tab=1077;sid=root;expr=document.title");

    // Page.bringToFront is swallowed in background mode
    const beforeCalls = harness.cdpCalls.length;
    await wsRpc(ws, { id: 3, sessionId: rootSid, method: "Page.bringToFront" });
    assert.equal(harness.cdpCalls.length, beforeCalls, "background mode must suppress Page.bringToFront");

    // Child OOPIF event & command forwarding
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 1077,
      cdpSessionId: "",
      method: "Target.attachedToTarget",
      params: { sessionId: "oopif-child-1", targetInfo: { targetId: "IFRAME_1", type: "iframe" } },
    });
    const childEval = await wsRpc(ws, {
      id: 4,
      sessionId: "oopif-child-1",
      method: "Runtime.evaluate",
      params: { expression: "1+1" },
    });
    assert.equal(childEval.result.value, "tab=1077;sid=oopif-child-1;expr=1+1");

    // Download protocol translation & snapshot-diffed artifact staging:
    // Page.downloadWillBegin / Page.downloadProgress on tab -> root-level Browser.download* (no sessionId),
    // staging only the newly-created file to downloadPath/<guid> without touching pre-existing user files.
    const fakeChromeDl = path.join(tmpRoot, "chrome-downloads");
    const fakePwDl = path.join(tmpRoot, "pw-downloads");
    fs.mkdirSync(fakeChromeDl, { recursive: true });
    fs.mkdirSync(fakePwDl, { recursive: true });
    fs.writeFileSync(path.join(fakeChromeDl, "report.txt"), "PRE_EXISTING_USER_FILE");
    const p14PrefsPath = path.join(userDataDir, "Profile 14", "Preferences");
    const p14Prefs = JSON.parse(fs.readFileSync(p14PrefsPath, "utf8"));
    p14Prefs.download = { default_directory: fakeChromeDl };
    fs.writeFileSync(p14PrefsPath, JSON.stringify(p14Prefs));

    await wsRpc(ws, {
      id: 5,
      method: "Browser.setDownloadBehavior",
      params: { behavior: "allowAndName", downloadPath: fakePwDl, eventsEnabled: true },
    });
    const dlEventsBefore = events.length;
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 1077,
      cdpSessionId: "",
      method: "Page.downloadWillBegin",
      params: { frameId: "F-1077", guid: "dl-guid-777", url: "https://example.test/report.txt", suggestedFilename: "report.txt" },
    });
    await new Promise((r) => setTimeout(r, 20));
    const dlBeginEv = events.slice(dlEventsBefore).find((e) => e.method === "Browser.downloadWillBegin");
    assert.ok(dlBeginEv, "Page.downloadWillBegin must translate to root Browser.downloadWillBegin");
    assert.equal(dlBeginEv.sessionId, undefined, "Browser.downloadWillBegin must be emitted on root session (no sessionId)");
    assert.equal(dlBeginEv.params.guid, "dl-guid-777");

    // Chrome writes deduplicated "report (1).txt" alongside pre-existing "report.txt"
    fs.writeFileSync(path.join(fakeChromeDl, "report (1).txt"), "FRESH_DOWNLOAD_PAYLOAD");
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 1077,
      cdpSessionId: "",
      method: "Page.downloadProgress",
      params: { guid: "dl-guid-777", totalBytes: 22, receivedBytes: 22, state: "completed" },
    });
    let dlDoneEv = null;
    for (let i = 0; i < 60; i++) {
      dlDoneEv = events.slice(dlEventsBefore).find((e) => e.method === "Browser.downloadProgress" && e.params?.state === "completed");
      if (dlDoneEv) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(dlDoneEv, "Page.downloadProgress(completed) must translate to root Browser.downloadProgress");
    assert.equal(dlDoneEv.sessionId, undefined, "Browser.downloadProgress must be emitted on root session (no sessionId)");
    assert.equal(fs.readFileSync(path.join(fakePwDl, "dl-guid-777"), "utf8"), "FRESH_DOWNLOAD_PAYLOAD");
    assert.equal(fs.existsSync(path.join(fakeChromeDl, "report (1).txt")), false, "staged download must be moved out of Chrome Downloads");
    assert.equal(fs.readFileSync(path.join(fakeChromeDl, "report.txt"), "utf8"), "PRE_EXISTING_USER_FILE", "pre-existing user file must stay untouched");

    // Restricted URL fail-fast guard in /proxy-url: rejects chrome:// tabs before creating any session metadata!
    harness.tabs.set(1999, {
      tabId: 1999,
      windowId: 1,
      windowIndex: 200,
      active: false,
      title: "Settings",
      url: "chrome://settings/",
      discarded: false,
      groupId: null,
      groupTitle: "",
      groupColor: "",
    });
    await assert.rejects(
      hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 1999, session: "restricted-fail-fast" }),
      /restricted browser page/i
    );
    const sessionsAfterRestricted = await hostMod.bridgeRpc(live[0], "GET", "/sessions");
    assert.equal(
      sessionsAfterRestricted.sessions.some((s) => s.session === "restricted-fail-fast"),
      false,
      "restricted /proxy-url refusal must not register stale session metadata"
    );
    harness.tabs.delete(1999);

    // DownloadStager safety: must NEVER claim an unrelated user file when expectedBytes === 0
    const dlSafetyDir = path.join(tmpRoot, "dl-safety");
    fs.mkdirSync(dlSafetyDir, { recursive: true });
    fs.writeFileSync(path.join(dlSafetyDir, "personal-photo.jpg"), "USER_DATA");
    assert.equal(
      hostMod.findCompletedDownloadFile(dlSafetyDir, {
        preExisting: new Set(),
        suggestedFilename: "report.csv",
        expectedBytes: 0,
      }),
      null,
      "must never blindly move an unrelated file when filename doesn't match and expectedBytes === 0"
    );

    // DownloadStager .crdownload deferral, stale abandoned .crdownload immunity, ranking, and throwOnReadError
    const dlRankDir = path.join(tmpRoot, "dl-rank");
    fs.mkdirSync(dlRankDir, { recursive: true });
    const nowSec = Date.now() / 1000;
    const f1 = path.join(dlRankDir, "foo (1).txt");
    const f2 = path.join(dlRankDir, "foo (2).txt");
    fs.writeFileSync(f1, "12345");
    fs.writeFileSync(f2, "1234567890");
    fs.utimesSync(f1, nowSec, nowSec);
    fs.utimesSync(f2, nowSec, nowSec);
    // Active recent .crdownload defers matching stem
    const activeCr = path.join(dlRankDir, "foo (2).txt.crdownload");
    fs.writeFileSync(activeCr, "part");
    assert.equal(
      hostMod.findCompletedDownloadFile(dlRankDir, {
        suggestedFilename: "foo.txt",
        expectedBytes: 10,
        minMtimeMs: Date.now() - 250,
      }),
      null,
      "active recent .crdownload must defer staging"
    );
    // Stale abandoned .crdownload from 1 hour ago must NOT permanently block future downloads
    fs.utimesSync(activeCr, nowSec - 3600, nowSec - 3600);
    assert.equal(
      hostMod.findCompletedDownloadFile(dlRankDir, {
        suggestedFilename: "foo.txt",
        expectedBytes: 5,
        minMtimeMs: Date.now() - 250,
      }),
      f1,
      "exact expectedBytes match must outrank larger sibling and ignore stale abandoned .crdownload"
    );
    assert.equal(
      hostMod.findCompletedDownloadFile(dlRankDir, {
        suggestedFilename: "foo.txt",
        expectedBytes: 0,
        minMtimeMs: Date.now() - 250,
      }),
      f2,
      "when mtimeMs ties and expectedBytes=0, higher Chrome dedup counter (2) must win over (1)"
    );
    assert.throws(
      () =>
        hostMod.findCompletedDownloadFile(path.join(tmpRoot, "does-not-exist-dl"), {
          suggestedFilename: "foo.txt",
          throwOnReadError: true,
        }),
      /ENOENT/
    );

    // DownloadStager IPC-hop regression: real file written -5ms BEFORE onWillBegin alongside -1500ms decoy foo.txt
    const dlHopDir = path.join(tmpRoot, "dl-ipc-hop");
    const dlHopOut = path.join(tmpRoot, "dl-ipc-hop-out");
    fs.mkdirSync(dlHopDir, { recursive: true });
    fs.mkdirSync(dlHopOut, { recursive: true });
    const hopDecoy = path.join(dlHopDir, "foo.txt");
    const hopReal = path.join(dlHopDir, "foo (1).txt");
    const hopNowSec = Date.now() / 1000;
    fs.writeFileSync(hopDecoy, "DECOY_1500MS_OLD");
    fs.utimesSync(hopDecoy, hopNowSec - 1.5, hopNowSec - 1.5);
    const hopStager = new hostMod.DownloadStager({
      getDownloadDir: () => dlHopDir,
      defaultDownloadPath: dlHopOut,
    });
    // Wait briefly past proxy/baseline init (T0), then simulate Chrome writing real download
    // 5ms BEFORE Page.downloadWillBegin crosses IPC (mtime > T0, mtime = onWillBegin - 5ms).
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(hopReal, "REAL_5MS_BEFORE_IPC");
    fs.utimesSync(hopReal, Date.now() / 1000 - 0.005, Date.now() / 1000 - 0.005);
    hopStager.onWillBegin({ guid: "guid-ipc-hop-unit", url: "https://example.test/foo.txt", suggestedFilename: "foo.txt" });
    await hopStager.finalizeCompleted(
      "guid-ipc-hop-unit",
      { guid: "guid-ipc-hop-unit", totalBytes: 19, receivedBytes: 19, state: "completed" },
      () => false
    );
    assert.equal(fs.readFileSync(path.join(dlHopOut, "guid-ipc-hop-unit"), "utf8"), "REAL_5MS_BEFORE_IPC");
    assert.equal(fs.readFileSync(hopDecoy, "utf8"), "DECOY_1500MS_OLD", "pre-existing -1500ms decoy must stay untouched");
    assert.equal(fs.existsSync(hopReal), false, "real -5ms IPC-hop file must be staged out of downloads dir");

    // Base64 UTF-8 chunking: 400k CJK chars (~1.2 MiB UTF-8) splits into < 1 MiB ASCII chunks cleanly
    const chunksBefore = harness.hostMessages.length;
    const bigCjk = "汉".repeat(400_000);
    server._sendToExtension({ type: "req", id: 999999, method: "ping", params: { bigCjk } });
    const emittedChunks = harness.hostMessages.slice(chunksBefore).filter((m) => m.type === "chunk");
    assert.ok(emittedChunks.length >= 2, "large CJK payload must be chunked");
    for (const c of emittedChunks) {
      assert.equal(c.encoding, "base64");
      assert.ok(
        Buffer.byteLength(JSON.stringify(c), "utf8") < 1048576,
        "every Native Messaging chunk must stay strictly under Chrome 1 MiB limit"
      );
    }
    const reassembled = JSON.parse(Buffer.from(emittedChunks.map((c) => c.data).join(""), "base64").toString("utf8"));
    assert.equal(reassembled.params.bigCjk, bigCjk);

    // TabAttachmentRegistry P0 leak regression: external cdp.detached must clear prior proxy so next proxy detaches cleanly!
    const leakP1 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 1077, background: true });
    const wsLeak1 = await brokerMod.wsConnect(leakP1.wsUrl);
    await wsRpc(wsLeak1, { id: 301, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    assert.ok(harness.attached.has(1077));
    // Simulate user clicking Cancel on Chrome debugger infobar -> cdp.detached
    harness.attached.delete(1077);
    await server.handleExtensionMessage({ type: "cdp.detached", tabId: 1077, reason: "canceled_by_user" });
    wsLeak1.close(1000, "p1 gone");
    await new Promise((r) => setTimeout(r, 30));

    // Second proxy attaches to tab 1077 and disconnects -> MUST cleanly detach debugger (not blocked by dead wsLeak1)!
    const leakP2 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 1077, background: true });
    const wsLeak2 = await brokerMod.wsConnect(leakP2.wsUrl);
    await wsRpc(wsLeak2, { id: 302, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    assert.ok(harness.attached.has(1077));
    wsLeak2.close(1000, "p2 done");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(harness.attached.has(1077), false, "second proxy disconnect must detach debugger cleanly after prior external detach");

    // Malformed percent-encoding in proxy HTTP URL must return HTTP 400 (never throw uncaught URIError)
    const httpMod = await import("node:http");
    const badUrlStatus = await new Promise((resolve, reject) => {
      const req = httpMod.request(
        { hostname: "127.0.0.1", port: live[0].proxyPort, path: `/cdp/%E0%A4%A/json/version`, method: "GET" },
        (res) => { res.resume(); resolve(res.statusCode); }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(badUrlStatus, 400, "malformed percent-encoding must return HTTP 400 without crashing daemon");

    // Disconnect WS -> detaches debugger, NEVER closes existing user tab 1077!
    ws.close(1000, "done");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(harness.attached.size, 0, "debugger must detach on WS close");
    assert.ok(harness.tabs.has(1077), "existing user tab MUST NOT be closed on disconnect");

    // Now test temp session creation + closeOnDisconnect=1 -> closes ONLY session-created tabs!
    const sessProxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      create: true,
      url: "about:blank",
      session: "temp-check",
      color: "blue",
      tabGroup: true,
      background: true,
      closeOnDisconnect: true,
    });
    assert.equal(sessProxy.created, true);
    const createdTabId = sessProxy.target.tabId;
    assert.ok(harness.tabs.has(createdTabId));
    assert.equal(harness.tabs.get(createdTabId).groupTitle, "temp-check");

    const ws2 = await brokerMod.wsConnect(sessProxy.wsUrl);
    const ws2Events = [];
    ws2.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (!m.id) ws2Events.push(m);
    });
    await wsRpc(ws2, { id: 10, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    // Create a second tab inside the same session via Target.createTarget
    await wsRpc(ws2, { id: 11, method: "Target.createTarget", params: { url: "https://example.com" } });
    assert.equal(harness.tabs.size, 202);

    // Simulate a <a target="_blank"> / window.open popup child tab reported by extension (session.tabCreated):
    // BridgeSingleTabProxy must auto-attach it and emit Target.attachedToTarget so Playwright waitForEvent('page') resolves!
    const popupTabId = 5099;
    harness.tabs.set(popupTabId, {
      tabId: popupTabId,
      windowId: 1,
      windowIndex: harness.tabs.size,
      active: true,
      title: "Popup Child",
      url: "https://example.com/popup",
      discarded: false,
      groupId: harness.tabs.get(createdTabId).groupId,
      groupTitle: "temp-check",
      groupColor: "blue",
    });
    harness.ownedBySession.set(popupTabId, "temp-check");
    await server.handleExtensionMessage({
      type: "session.tabCreated",
      session: "temp-check",
      tabId: popupTabId,
      openerTabId: createdTabId,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(harness.attached.has(popupTabId), "popup/target=_blank child tab must auto-attach via debugger");
    assert.ok(
      harness.hostMessages.some((m) => m.type === "req" && m.method === "cdp.attach" && m.params?.tabId === popupTabId && m.params?.waitForCommit === true),
      "popup child tab attach must request waitForCommit=true"
    );
    const popupAttachEv = ws2Events.find(
      (e) => e.method === "Target.attachedToTarget" && e.params?.targetInfo?.targetId === `TGT_${popupTabId}`
    );
    assert.ok(popupAttachEv, "WS proxy must push Target.attachedToTarget for popup child tab");

    // Verify concurrent CRPage._initialize() burst ordering:
    // Page.getFrameTree reply MUST arrive at the WS client strictly BEFORE Log.enable,
    // Page.setLifecycleEventsEnabled (replaying DOMContentLoaded), and Runtime.enable
    // (replaying main-world Runtime.executionContextCreated) run on the same CDP session.
    const seqLog = [];
    const cdpStartIdx = harness.cdpCalls.length;
    const onSeq = (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id === 101) seqLog.push("res:Page.getFrameTree");
      else if (m.id === 102) seqLog.push("res:Log.enable");
      else if (m.id === 103) seqLog.push("res:Page.setLifecycleEventsEnabled");
      else if (m.id === 104) seqLog.push("res:Runtime.enable");
      else if (m.method === "Page.lifecycleEvent" && m.params?.name === "DOMContentLoaded") seqLog.push("ev:DOMContentLoaded");
      else if (m.method === "Runtime.executionContextCreated" && m.params?.context?.auxData?.isDefault) {
        seqLog.push("ev:executionContextCreated");
      }
    };
    ws2.on("message", onSeq);
    ws2.send(JSON.stringify({ id: 101, sessionId: popupAttachEv.params.sessionId, method: "Page.getFrameTree", params: {} }));
    ws2.send(JSON.stringify({ id: 102, sessionId: popupAttachEv.params.sessionId, method: "Log.enable", params: {} }));
    ws2.send(JSON.stringify({ id: 103, sessionId: popupAttachEv.params.sessionId, method: "Page.setLifecycleEventsEnabled", params: { enabled: true } }));
    ws2.send(JSON.stringify({ id: 104, sessionId: popupAttachEv.params.sessionId, method: "Runtime.enable", params: {} }));
    await new Promise((r) => setTimeout(r, 80));
    ws2.off("message", onSeq);
    assert.equal(seqLog[0], "res:Page.getFrameTree", `Page.getFrameTree must reply strictly first, got: ${JSON.stringify(seqLog)}`);
    assert.ok(seqLog.includes("ev:DOMContentLoaded"), "must receive replayed DOMContentLoaded");
    assert.ok(seqLog.includes("ev:executionContextCreated"), "must receive replayed main-world executionContextCreated");
    assert.ok(
      seqLog.indexOf("res:Page.getFrameTree") < seqLog.indexOf("ev:executionContextCreated"),
      `Page.getFrameTree must reply before Runtime.executionContextCreated, got: ${JSON.stringify(seqLog)}`
    );
    assert.ok(
      seqLog.indexOf("res:Page.getFrameTree") < seqLog.indexOf("ev:DOMContentLoaded"),
      `Page.getFrameTree must reply before Page.lifecycleEvent(DOMContentLoaded), got: ${JSON.stringify(seqLog)}`
    );
    assert.ok(
      seqLog.includes("res:Log.enable") && seqLog.includes("res:Page.setLifecycleEventsEnabled") && seqLog.includes("res:Runtime.enable"),
      `all concurrent init commands must resolve after Page.getFrameTree, got: ${JSON.stringify(seqLog)}`
    );
    const burstMethods = harness.cdpCalls.slice(cdpStartIdx).map((c) => c.method);
    assert.equal(burstMethods[0], "Page.getFrameTree", `Page.getFrameTree must dispatch first, got: ${JSON.stringify(burstMethods)}`);

    const popupEval = await wsRpc(ws2, {
      id: 12,
      sessionId: popupAttachEv.params.sessionId,
      method: "Runtime.evaluate",
      params: { expression: "location.href" },
    });
    assert.equal(popupEval.result.value, `tab=${popupTabId};sid=root;expr=location.href`);

    ws2.close(1000, "session done");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(harness.tabs.size, 200, "all session-created tabs (including popup child) must auto-close on disconnect");
    assert.ok(!harness.tabs.has(createdTabId));
    assert.ok(!harness.tabs.has(popupTabId));
    assert.ok(harness.tabs.has(1077), "pre-existing tabs remain untouched");

    // Verify /session-policy override: attach with closeOnDisconnect=true, flip to false -> preserves tab as grey
    const sessProxy3 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      create: true,
      url: "https://example.test/keep",
      session: "temp-flip-keep",
      color: "blue",
      tabGroup: true,
      background: true,
      closeOnDisconnect: true,
      meta: { agent: "antigravity", conversationId: "conv-flip-1", workspace: "pw-chrome", label: "Keep sync", ttlMs: 900000 },
    });
    assert.ok(!sessProxy3.wsUrl.includes("conv-flip-1"), "provenance must never leak into WS URL query string");
    const ws3 = await brokerMod.wsConnect(sessProxy3.wsUrl);
    await wsRpc(ws3, { id: 20, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });

    // Simulate user clicking "Keep" in Extension Popup -> session.updated syncs proxy.closeOnDisconnect=false!
    await server.handleExtensionMessage({
      type: "session.updated",
      session: "temp-flip-keep",
      mode: "keep-open",
      closeOnDisconnect: false,
      closeOnExpire: false,
    });
    ws3.close(1000, "keep open via popup");
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(harness.tabs.has(sessProxy3.target.tabId), "Popup Keep (session.updated) must preserve tab on disconnect");
    assert.equal(harness.tabs.get(sessProxy3.target.tabId).groupColor, "grey");

    // Simulate user clicking "+15m" in Extension Popup -> WS idle disconnect calls session.markDetached instead of closing!
    const sessProxy4 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      create: true,
      url: "https://example.test/extend",
      session: "temp-extended",
      color: "green",
      tabGroup: true,
      background: true,
      closeOnDisconnect: true,
      meta: { agent: "claude", conversationId: "conv-ext-1", workspace: "repo", ttlMs: 900000 },
    });
    const ws4 = await brokerMod.wsConnect(sessProxy4.wsUrl);
    await wsRpc(ws4, { id: 21, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    await server.handleExtensionMessage({
      type: "session.updated",
      session: "temp-extended",
      mode: "temp-group",
      closeOnDisconnect: true,
      closeOnExpire: true,
      expiresAt: Date.now() + 900000,
      userExtendedUntil: Date.now() + 900000,
    });
    ws4.close(1000, "playwright idle");
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(harness.tabs.has(sessProxy4.target.tabId), "+15m extension must defer tab close on WS idle disconnect");
    assert.equal(harness.sessions.get("temp-extended")?.deferredClose, true);

    // Explicit /session-close still closes the deferred session cleanly
    await hostMod.bridgeRpc(live[0], "POST", "/session-close", { session: "temp-extended", closeTabs: true });
    assert.ok(!harness.tabs.has(sessProxy4.target.tabId));

    // Existing-tab protection, tabGroup=0, and label preservation across subsequent /proxy-url calls without --label
    const existProxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      tab: 1077,
      session: "bridge-tab-test-1077",
      background: true,
      meta: { agent: "codex", conversationId: "conv-ex-1", workspace: "myconfig", label: "单Tab静默接管测试", ttlMs: 1800000 },
    });
    assert.equal(existProxy.mode, "existing-tab");
    assert.match(existProxy.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]{64}$/, "existing-tab WS URL must be an opaque capability token");
    assert.equal(existProxy.wsUrl.includes("?"), false, "opaque capability URL must not leak policy in query params");
    const existGrant = server._lookupGrant(existProxy.grantToken);
    assert.equal(existGrant?.tabGroup, false, "existing-tab server-side grant must disable tabGroup");
    assert.equal(existGrant?.mode, "existing-tab");

    // Second call with empty label must preserve previous label
    await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      tab: 1077,
      session: "bridge-tab-test-1077",
      background: true,
      meta: { agent: "codex", conversationId: "conv-ex-1", workspace: "myconfig", label: "", ttlMs: 1800000 },
    });
    const sessSnap = await hostMod.bridgeRpc(live[0], "GET", "/sessions");
    assert.ok(
      sessSnap.sessions.some(
        (s) => s.session === "bridge-tab-test-1077" && s.agent === "codex" && s.label === "单Tab静默接管测试"
      ),
      "subsequent /proxy-url without label must preserve original label"
    );
    await assert.rejects(
      hostMod.bridgeRpc(live[0], "POST", "/session-policy", { session: "bridge-tab-test-1077", closeOnDisconnect: true }),
      /refusing closeOnDisconnect=true/i
    );
    await assert.rejects(
      hostMod.bridgeRpc(live[0], "POST", "/session-close", { session: "bridge-tab-test-1077", closeTabs: true }),
      /refusing closeTabs/i
    );
    await hostMod.bridgeRpc(live[0], "POST", "/session-close", { session: "bridge-tab-test-1077", closeTabs: false });
    assert.ok(harness.tabs.has(1077), "existing tab 1077 must remain untouched");

    // Default downloadPath via /proxy-url (playwright-cli --cdp noDefaults:true never sends Browser.setDownloadBehavior):
    // out-of-process stage worker must still stage completed download to <downloadPath>/<guid> without touching decoy files!
    const defaultDlTarget = fs.mkdtempSync(path.join(tmpRoot, "pw-default-dl-"));
    const chromeDlDir = path.join(tmpRoot, "chrome-downloads");
    fs.mkdirSync(chromeDlDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, "Profile 14", "Preferences"),
      JSON.stringify({ download: { default_directory: chromeDlDir } })
    );
    const oldDecoy = path.join(chromeDlDir, "old-user-file.txt");
    fs.writeFileSync(oldDecoy, "keep me");
    const dlDefProxy = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", {
      create: true,
      url: "https://example.test/dl",
      session: "dl-default-path",
      closeOnDisconnect: true,
      downloadPath: defaultDlTarget,
    });
    const wsDlDef = await brokerMod.wsConnect(dlDefProxy.wsUrl);
    const dlDefEvents = [];
    wsDlDef.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (!m.id) dlDefEvents.push(m);
    });
    await wsRpc(wsDlDef, { id: 401, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    // Intentionally DO NOT send Browser.setDownloadBehavior!
    const dlGuid = "guid-default-path-1";
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: dlDefProxy.target.tabId,
      cdpSessionId: "",
      method: "Page.downloadWillBegin",
      params: { frameId: "F1", guid: dlGuid, url: "https://example.test/r.bin", suggestedFilename: "report.bin" },
    });
    fs.writeFileSync(path.join(chromeDlDir, "report.bin"), "DEFAULT-PATH-STAGE-OK");
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: dlDefProxy.target.tabId,
      cdpSessionId: "",
      method: "Page.downloadProgress",
      params: { guid: dlGuid, totalBytes: 21, receivedBytes: 21, state: "completed" },
    });
    for (let i = 0; i < 60 && !dlDefEvents.some((e) => e.method === "Browser.downloadProgress" && e.params?.state === "completed"); i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(dlDefEvents.some((e) => e.method === "Browser.downloadWillBegin" && e.params?.guid === dlGuid));
    assert.ok(dlDefEvents.some((e) => e.method === "Browser.downloadProgress" && e.params?.state === "completed"));
    assert.equal(fs.readFileSync(path.join(defaultDlTarget, dlGuid), "utf8"), "DEFAULT-PATH-STAGE-OK");
    assert.ok(fs.existsSync(oldDecoy), "decoy user file in chrome downloads dir must stay untouched");
    wsDlDef.close(1000, "done");
    await new Promise((r) => setTimeout(r, 80));
  } finally {
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 4b. Extension Service Worker (extension/background.js) direct ESM runtime lifecycle, provenance, Keep/+15m/Close, and chrome.alarms TTL sweep
await test("extension/background.js tracks provenance, handles Keep/+15m/Close, refuses closing existing-tab, and sweeps expired TTLs via chrome.alarms", async () => {

  const localStore = {};
  const sessionStore = {};
  const tabs = new Map([
    [101, { id: 101, windowId: 1, index: 0, active: true, title: "User Inbox", url: "https://mail.example.test/", groupId: -1, discarded: false, status: "complete" }],
    [102, { id: 102, windowId: 1, index: 1, active: false, title: "Sleeping Tab", url: "https://sleep.example.test/", groupId: -1, discarded: true, status: "unloaded" }],
  ]);
  const groups = new Map();
  const alarms = new Map();
  const attached = new Set();
  const reloadedTabs = [];
  const hostOutbox = [];
  let nextTabId = 200;
  let nextGroupId = 50;

  let onMessageHandler = null;
  let onAlarmHandler = null;
  let onTabCreatedHandler = null;
  let onTabActivatedHandler = null;
  const onTabRemovedListeners = new Set();
  const fireTabRemoved = (id) => {
    attached.delete(id);
    for (const fn of [...onTabRemovedListeners]) fn(id);
  };
  let onDebuggerEventHandler = null;
  let portMessageHandler = null;
  const tabUpdateCalls = [];
  const beforeUnloadAttachedTabs = new Map(); // tabId -> { resolveRemove }
  const beforeUnloadDetachedTabs = new Map(); // tabId -> removeAttempts
  const debuggerAttachBlockedTabs = new Set();
  const dialogAcceptCalls = [];
  const pageCloseCalls = [];
  const alarmCreateCalls = [];

  const mockChrome = {
    runtime: {
      id: hostMod.BRIDGE_EXT_ID,
      lastError: null,
      getManifest: () => ({ version: "0.5.0" }),
      connectNative: () => ({
        postMessage: (m) => hostOutbox.push(m),
        disconnect: () => {},
        onMessage: { addListener: (fn) => { portMessageHandler = fn; } },
        onDisconnect: { addListener: () => {} },
      }),
      onMessage: { addListener: (fn) => { onMessageHandler = fn; } },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) out[k] = localStore[k];
          return out;
        },
        set: async (obj) => { Object.assign(localStore, obj); },
      },
      session: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) out[k] = sessionStore[k];
          return out;
        },
        set: async (obj) => { Object.assign(sessionStore, obj); },
      },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
    alarms: {
      create: (name, info) => {
        alarmCreateCalls.push({ name, info });
        alarms.set(name, info);
      },
      clear: async (name) => { alarms.delete(name); },
      onAlarm: { addListener: (fn) => { onAlarmHandler = fn; } },
    },
    tabs: {
      query: async (q = {}) => {
        const list = [...tabs.values()];
        if (q.groupId !== undefined) return list.filter((t) => t.groupId === q.groupId);
        return list;
      },
      get: async (id) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`no tab ${id}`);
        return t;
      },
      create: async (opts) => {
        const id = nextTabId++;
        const t = { id, windowId: 1, index: tabs.size, active: Boolean(opts.active), title: "New Tab", url: opts.url || "about:blank", groupId: -1 };
        tabs.set(id, t);
        return t;
      },
      update: async (id, patch) => {
        tabUpdateCalls.push({ id, patch });
        const t = tabs.get(id);
        if (!t) throw new Error(`no tab ${id}`);
        if (patch.active) {
          for (const x of tabs.values()) {
            if (x.windowId === t.windowId) x.active = x.id === id;
          }
        }
        Object.assign(t, patch);
        return t;
      },
      reload: async (id) => {
        reloadedTabs.push(id);
        const t = tabs.get(id);
        if (t) {
          t.discarded = false;
          t.status = "complete";
        }
      },
      remove: async (id) => {
        if (beforeUnloadAttachedTabs.has(id) && attached.has(id)) {
          await new Promise((resolve) => {
            beforeUnloadAttachedTabs.get(id).resolveRemove = resolve;
            onDebuggerEventHandler?.({ tabId: id }, "Page.javascriptDialogOpening", { type: "beforeunload", message: "unsaved" });
          });
          tabs.delete(id);
          fireTabRemoved(id);
          return;
        }
        if (beforeUnloadDetachedTabs.has(id)) {
          const attempts = beforeUnloadDetachedTabs.get(id) + 1;
          beforeUnloadDetachedTabs.set(id, attempts);
          if (attempts === 1) {
            // Simulate Chrome's first chrome.tabs.remove() hanging on the "Leave site?" modal.
            await new Promise(() => {});
          }
          // Second chrome.tabs.remove() force-closes the tab cleanly.
          beforeUnloadDetachedTabs.delete(id);
          tabs.delete(id);
          fireTabRemoved(id);
          return;
        }
        tabs.delete(id);
        fireTabRemoved(id);
      },
      group: async ({ groupId, tabIds }) => {
        const gid = groupId ?? nextGroupId++;
        if (!groups.has(gid)) groups.set(gid, { id: gid, windowId: 1, title: "", color: "blue" });
        for (const tid of tabIds) {
          const t = tabs.get(tid);
          if (t) t.groupId = gid;
        }
        return gid;
      },
      onCreated: { addListener: (fn) => { onTabCreatedHandler = fn; } },
      onActivated: { addListener: (fn) => { onTabActivatedHandler = fn; } },
      onRemoved: {
        addListener: (fn) => { onTabRemovedListeners.add(fn); },
        removeListener: (fn) => { onTabRemovedListeners.delete(fn); },
      },
    },
    tabGroups: {
      get: async (id) => groups.get(id),
      query: async () => [...groups.values()],
      update: async (id, patch) => {
        const g = groups.get(id);
        if (g) Object.assign(g, patch);
        return g;
      },
      onRemoved: { addListener: () => {} },
    },
    windows: {
      update: async () => ({}),
      onRemoved: { addListener: () => {} },
    },
    debugger: {
      getTargets: async () => [],
      attach: async ({ tabId }) => {
        if (debuggerAttachBlockedTabs.has(tabId)) throw new Error("Another debugger is already attached");
        attached.add(tabId);
      },
      detach: async ({ tabId }) => { attached.delete(tabId); },
      sendCommand: async ({ tabId }, method, params) => {
        if (method === "Target.getTargetInfo") return { targetInfo: { targetId: `T-${tabId}`, type: "page" } };
        if (method === "Page.close") {
          pageCloseCalls.push(tabId);
          if (beforeUnloadAttachedTabs.has(tabId)) {
            setTimeout(() => {
              onDebuggerEventHandler?.({ tabId }, "Page.javascriptDialogOpening", { type: "beforeunload", message: "unsaved" });
            }, 5);
            return {};
          }
          setTimeout(() => {
            tabs.delete(tabId);
            fireTabRemoved(tabId);
          }, 5);
          return {};
        }
        if (method === "Page.handleJavaScriptDialog" && params?.accept) {
          dialogAcceptCalls.push(tabId);
          const pending = beforeUnloadAttachedTabs.get(tabId);
          if (pending) {
            beforeUnloadAttachedTabs.delete(tabId);
            if (pending.resolveRemove) pending.resolveRemove();
            tabs.delete(tabId);
            fireTabRemoved(tabId);
          }
          return {};
        }
        return {};
      },
      onEvent: { addListener: (fn) => { onDebuggerEventHandler = fn; } },
      onDetach: { addListener: () => {} },
    },
  };

  const runtime = extBgMod.createExtensionRuntime(mockChrome, {
    crypto,
    navigator: { userAgent: "TestChrome/130" },
  });
  runtime.start();
  try {
  await new Promise((r) => setTimeout(r, 30));

  let reqId = 1;
  const hostReq = async (method, params) => {
    const id = reqId++;
    const before = hostOutbox.length;
    portMessageHandler({ type: "req", id, method, params });
    for (let i = 0; i < 300; i++) {
      const hit = hostOutbox.slice(before).find((m) => m.type === "res" && m.id === id);
      if (hit) {
        if (!hit.ok) throw new Error(hit.error?.message || "err");
        return hit.result;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timeout waiting for ${method}`);
  };
  const popupReq = (msg) =>
    new Promise((resolve) => onMessageHandler(msg, { id: hostMod.BRIDGE_EXT_ID }, resolve));

  // 1. Create temp-group session + upsert provenance + attach + send CDP command
  const created = await hostReq("tabs.create", { url: "https://example.com", session: "temp-ui", color: "purple" });
  await hostReq("session.upsert", {
    session: "temp-ui",
    mode: "temp-group",
    color: "purple",
    closeOnDisconnect: true,
    agent: "antigravity",
    subagent: true,
    conversationId: "9deea060-1234",
    workspace: "myconfig",
    label: "Check popup",
    ttlMs: 900000,
    tabId: created.tabId,
  });
  await hostReq("cdp.attach", { tabId: created.tabId, session: "temp-ui" });
  await hostReq("cdp.send", { tabId: created.tabId, method: "Page.navigate", params: { url: "https://example.com" } });

  // 2. Register existing-tab session on tab 101 slightly after temp-ui, then upsert again with empty label (must preserve!)
  await new Promise((r) => setTimeout(r, 15));
  await hostReq("session.upsert", {
    session: "bridge-tab-test-101",
    mode: "existing-tab",
    closeOnDisconnect: false,
    agent: "claude",
    conversationId: "claude-abc123",
    workspace: "wallet",
    label: "Preserve Me",
    ttlMs: 1800000,
    tabId: 101,
  });
  await hostReq("session.upsert", {
    session: "bridge-tab-test-101",
    mode: "existing-tab",
    closeOnDisconnect: false,
    agent: "claude",
    conversationId: "",
    workspace: "",
    label: "",
    ttlMs: 1800000,
    tabId: 101,
  });
  await hostReq("cdp.attach", { tabId: 101, session: "bridge-tab-test-101" });
  await hostReq("cdp.send", { tabId: 101, method: "Runtime.evaluate", params: { expression: "1+1" } });

  // 2b. Simulate window.open / <a target="_blank"> child tab created from background temp-ui:
  // Order A: Chrome fires onActivated(popup) BEFORE onCreated(popup) while user is on tab 101 -> restores tab 101!
  tabUpdateCalls.length = 0;
  const popupChild = { id: 301, windowId: 1, index: 3, active: true, title: "Popup", url: "https://example.com/child", openerTabId: created.tabId, groupId: -1, discarded: false, status: "complete" };
  tabs.set(301, popupChild);
  onTabActivatedHandler({ tabId: 301, windowId: 1 });
  onTabCreatedHandler(popupChild);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    hostOutbox.some((m) => m.type === "session.tabCreated" && m.session === "temp-ui" && m.tabId === 301),
    "tabs.onCreated for popup child must emit session.tabCreated to host"
  );
  assert.ok(
    tabUpdateCalls.some((c) => c.id === 101 && c.patch.active === true),
    "background popup child must restore user's previous active tab 101 (Order A: onActivated before onCreated)"
  );
  assert.equal(tabs.get(101).active, true);

  // Order B: Chrome fires onCreated(popup2) BEFORE onActivated(popup2) -> pendingBgRestore catches onActivated and restores tab 101!
  onTabActivatedHandler({ tabId: 101, windowId: 1 });
  tabUpdateCalls.length = 0;
  const popupChild2 = { id: 302, windowId: 1, index: 4, active: false, title: "Popup 2", url: "https://example.com/child2", openerTabId: created.tabId, groupId: -1, discarded: false, status: "complete" };
  tabs.set(302, popupChild2);
  onTabCreatedHandler(popupChild2);
  await new Promise((r) => setTimeout(r, 20));
  onTabActivatedHandler({ tabId: 302, windowId: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    tabUpdateCalls.some((c) => c.id === 101 && c.patch.active === true),
    "background popup child must restore user's active tab 101 (Order B: onCreated before onActivated)"
  );

  // Order C (real Chrome quirk!): Chrome sets tab.openerTabId to the user's active tab (101)
  // rather than the background opener (created.tabId), while tab.groupId inherits created.groupId
  // and tab.active=true before onActivated fires -> MUST restore 101 in a SINGLE tabs.update call!
  onTabActivatedHandler({ tabId: 101, windowId: 1 });
  tabUpdateCalls.length = 0;
  const popupChromeQuirk = {
    id: 305,
    windowId: 1,
    index: 4,
    active: true,
    title: "",
    url: "",
    pendingUrl: "",
    openerTabId: 101,
    groupId: created.groupId,
    discarded: false,
    status: "complete",
  };
  tabs.set(305, popupChromeQuirk);
  onTabCreatedHandler(popupChromeQuirk);
  await new Promise((r) => setTimeout(r, 5));
  onTabActivatedHandler({ tabId: 305, windowId: 1 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(tabUpdateCalls.length, 1, "must restore user's active tab in a single tabs.update call");
  assert.equal(tabUpdateCalls[0].id, 101);
  assert.equal(tabUpdateCalls[0].patch.active, true);
  assert.equal(tabs.get(101).active, true);

  // Order D: If user manually switches from 101 to 102 after onCreated armed pendingBgRestore
  // but before onActivated(popup) fires, restore 102 (never revert user's manual switch back to 101!).
  onTabActivatedHandler({ tabId: 101, windowId: 1 });
  tabUpdateCalls.length = 0;
  const popupRace = {
    id: 306,
    windowId: 1,
    index: 5,
    active: false,
    title: "Popup Race",
    url: "https://example.com/race",
    openerTabId: created.tabId,
    groupId: created.groupId,
    discarded: false,
    status: "complete",
  };
  tabs.set(306, popupRace);
  onTabCreatedHandler(popupRace);
  await new Promise((r) => setTimeout(r, 10));
  onTabActivatedHandler({ tabId: 102, windowId: 1 });
  onTabActivatedHandler({ tabId: 306, windowId: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tabUpdateCalls.length, 1);
  assert.equal(tabUpdateCalls[0].id, 102);
  assert.equal(tabUpdateCalls[0].patch.active, true);
  onTabActivatedHandler({ tabId: 101, windowId: 1 });

  // 2b-wait: cdp.attach with waitForCommit=true waits until an empty popup tab commits its URL before attaching debugger
  const uncommittedPopup = {
    id: 307,
    windowId: 1,
    index: 6,
    active: false,
    title: "",
    url: "",
    pendingUrl: "https://cross-origin.example/page",
    groupId: created.groupId,
    discarded: false,
    status: "loading",
  };
  tabs.set(307, uncommittedPopup);
  let attachedUrlAtAttachTime = null;
  const origAttach = mockChrome.debugger.attach;
  mockChrome.debugger.attach = async (target, ver) => {
    if (target.tabId === 307) attachedUrlAtAttachTime = tabs.get(307)?.url || "";
    return origAttach(target, ver);
  };
  setTimeout(() => {
    uncommittedPopup.url = "https://cross-origin.example/page";
    uncommittedPopup.status = "complete";
  }, 70);
  await hostReq("cdp.attach", { tabId: 307, session: "temp-ui", waitForCommit: true });
  mockChrome.debugger.attach = origAttach;
  assert.equal(
    attachedUrlAtAttachTime,
    "https://cross-origin.example/page",
    "cdp.attach(waitForCommit=true) must wait until popup commits non-empty URL before chrome.debugger.attach"
  );
  await hostReq("cdp.detach", { tabId: 307 });
  tabs.delete(307);

  // Guard 1: If user was actively viewing the opener tab itself, NEVER snap them back away from the popup!
  onTabActivatedHandler({ tabId: created.tabId, windowId: 1 });
  tabUpdateCalls.length = 0;
  const popupChild3 = { id: 303, windowId: 1, index: 5, active: true, title: "User Click Popup", url: "https://example.com/child3", openerTabId: created.tabId, groupId: -1, discarded: false, status: "complete" };
  tabs.set(303, popupChild3);
  onTabActivatedHandler({ tabId: 303, windowId: 1 });
  onTabCreatedHandler(popupChild3);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tabUpdateCalls.length, 0, "must NOT restore opener tab when user was actively viewing opener tab");

  // Guard 2: --foreground session (background: false) must NEVER steal focus back from its popup!
  onTabActivatedHandler({ tabId: 101, windowId: 1 });
  const fgTab = await hostReq("tabs.create", { url: "https://fg.test", session: "fg-sess", color: "green", active: true });
  await hostReq("session.upsert", { session: "fg-sess", mode: "keep-open", background: false, closeOnDisconnect: false, tabId: fgTab.tabId });
  tabUpdateCalls.length = 0;
  const fgPopup = { id: 304, windowId: 1, index: 6, active: true, title: "FG Popup", url: "https://fg.test/p", openerTabId: fgTab.tabId, groupId: -1, discarded: false, status: "complete" };
  tabs.set(304, fgPopup);
  onTabActivatedHandler({ tabId: 304, windowId: 1 });
  onTabCreatedHandler(fgPopup);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tabUpdateCalls.length, 0, "foreground session popup must stay active");
  await hostReq("session.closeTabs", { session: "fg-sess" });
  onTabActivatedHandler({ tabId: 101, windowId: 1 });

  // 2c. cdp.attach on discarded/sleeping tab 102 wakes ONLY that tab via chrome.tabs.reload before attaching
  await hostReq("cdp.attach", { tabId: 102, session: "bridge-tab-test-102" });
  assert.ok(reloadedTabs.includes(102), "discarded tab must be reloaded in background before debugger attach");
  assert.equal(tabs.get(102).discarded, false);
  assert.ok(attached.has(102));
  await hostReq("cdp.detach", { tabId: 102 });

  // 3. Popup state contains both sessions in stable createdAt ascending order (temp-ui stays first despite later activity on bridge-tab-test-101!)
  let state = await popupReq({ type: "popup.getState" });
  assert.equal(state.ok, true);
  assert.equal(state.sessions.length, 2);
  assert.equal(state.sessions[0].session, "temp-ui", "sessions must stay in stable createdAt ascending order");
  assert.equal(state.sessions[1].session, "bridge-tab-test-101");
  const sTemp = state.sessions[0];
  const sExist = state.sessions[1];
  assert.equal(sExist.label, "Preserve Me", "empty subsequent label must not clobber existing label");
  assert.equal(sExist.conversationId, "claude-abc123");
  assert.ok(sTemp.tabIds.includes(301), "popup child tab must be tracked in parent session");
  assert.equal(sTemp.agent, "antigravity");
  assert.equal(sTemp.subagent, true);
  assert.equal(sTemp.conversationId, "9deea060-1234");
  assert.equal(sTemp.label, "Check popup");
  assert.equal(sTemp.lastMethod, "Page.navigate");
  assert.equal(sTemp.mode, "temp-group");
  assert.ok(alarms.has("pw-chrome-ttl-sweep"), "chrome.alarms must schedule TTL sweep");
  assert.equal(sExist.mode, "existing-tab");

  // 4. Popup refuses Close Session on existing-tab!
  const closeExistRes = await popupReq({ type: "popup.closeSession", session: "bridge-tab-test-101" });
  assert.equal(closeExistRes.ok, false);
  assert.ok(tabs.has(101), "existing user tab must NEVER be closed");

  // 5. Popup +15m extends expiresAt and notifies host via session.updated
  const beforeExp = sTemp.expiresAt;
  const extRes = await popupReq({ type: "popup.extendSession", session: "temp-ui", deltaMs: 900000 });
  assert.equal(extRes.ok, true);
  assert.ok(extRes.expiresAt >= beforeExp + 899000);
  assert.ok(hostOutbox.some((m) => m.type === "session.updated" && m.session === "temp-ui" && m.userExtendedUntil >= extRes.expiresAt));

  // 6. Popup Keep flips temp-ui -> keep-open and notifies host closeOnDisconnect=false
  const keepRes = await popupReq({ type: "popup.keepSession", session: "temp-ui" });
  assert.equal(keepRes.ok, true);
  assert.ok(hostOutbox.some((m) => m.type === "session.updated" && m.session === "temp-ui" && m.mode === "keep-open" && m.closeOnDisconnect === false));

  // 7. Create a short-TTL temp session and verify chrome.alarms sweeps & closes ONLY it (preserving tab 101 & kept temp-ui!)
  const expTab = await hostReq("tabs.create", { url: "https://expire.test", session: "temp-expiring", color: "red" });
  await hostReq("session.upsert", {
    session: "temp-expiring",
    mode: "temp-group",
    closeOnDisconnect: true,
    agent: "codex",
    ttlMs: 10,
    tabId: expTab.tabId,
  });
  await hostReq("cdp.attach", { tabId: expTab.tabId, session: "temp-expiring" });
  await new Promise((r) => setTimeout(r, 30));
  onAlarmHandler({ name: "pw-chrome-ttl-sweep" });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(!tabs.has(expTab.tabId), "expired temp-group tab must be closed automatically by alarm sweep");
  assert.ok(tabs.has(created.tabId), "kept session tab must NOT be closed");
  assert.ok(tabs.has(101), "existing user tab must NOT be closed");

  // 8. Existing-tab expiry detaches debugger ONLY, never closes tab 101!
  await hostReq("session.setPolicy", { session: "bridge-tab-test-101", ttlMs: 10 });
  await new Promise((r) => setTimeout(r, 30));
  onAlarmHandler({ name: "pw-chrome-ttl-sweep" });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(!attached.has(101), "expired existing-tab must detach debugger");
  assert.ok(tabs.has(101), "expired existing-tab must NEVER close user tab");

  // 9. P1: Attached beforeunload tab auto-accepts via Page.handleJavaScriptDialog with zero force-wait!
  const buAttachedTab = await hostReq("tabs.create", { url: "https://bu-attached.test", session: "bu-attached", color: "orange" });
  await hostReq("session.upsert", { session: "bu-attached", mode: "temp-group", closeOnDisconnect: true, tabId: buAttachedTab.tabId });
  await hostReq("cdp.attach", { tabId: buAttachedTab.tabId, session: "bu-attached" });
  beforeUnloadAttachedTabs.set(buAttachedTab.tabId, {});
  const tBu0 = Date.now();
  await hostReq("session.closeTabs", { session: "bu-attached" });
  const tBuMs = Date.now() - tBu0;
  assert.ok(!tabs.has(buAttachedTab.tabId), "attached beforeunload tab must close cleanly");
  assert.ok(dialogAcceptCalls.includes(buAttachedTab.tabId), "closeTabSafely must auto-accept beforeunload via Page.handleJavaScriptDialog");
  assert.ok(tBuMs < 300, `attached beforeunload close should complete immediately via CDP dialog accept, took ${tBuMs}ms`);
  assert.ok(!attached.has(buAttachedTab.tabId), "debugger must be detached/cleaned up after close");

  // 9b. P1: Detached debuggable beforeunload tab pre-attaches debugger BEFORE tabs.remove() so beforeunload auto-accepts cleanly!
  const buPreAttachTab = await hostReq("tabs.create", { url: "https://bu-preattach.test" });
  assert.equal(attached.has(buPreAttachTab.tabId), false, "tab starts detached");
  beforeUnloadAttachedTabs.set(buPreAttachTab.tabId, {});
  const tPre0 = Date.now();
  await hostReq("tabs.close", { tabIds: [buPreAttachTab.tabId] });
  const tPreMs = Date.now() - tPre0;
  assert.ok(!tabs.has(buPreAttachTab.tabId), "detached debuggable beforeunload tab must close via pre-attach dialog accept");
  assert.ok(dialogAcceptCalls.includes(buPreAttachTab.tabId), "TabCloser must pre-attach and auto-accept beforeunload");
  assert.ok(pageCloseCalls.includes(buPreAttachTab.tabId), "TabCloser must invoke CDP Page.close() on debuggable tabs");
  assert.ok(tPreMs < 300, `pre-attached beforeunload close should complete quickly, took ${tPreMs}ms`);
  assert.ok(!attached.has(buPreAttachTab.tabId), "temporary debugger attach must be cleaned up after close");

  // 10. P1: Detached beforeunload tab where debugger attach is blocked must NOT block unrelated sessions AND must self-force-close!
  const buDetachedTab = await hostReq("tabs.create", { url: "https://bu-detached.test", session: "bu-detached", color: "red" });
  await hostReq("session.upsert", { session: "bu-detached", mode: "temp-group", closeOnDisconnect: true, tabId: buDetachedTab.tabId });
  debuggerAttachBlockedTabs.add(buDetachedTab.tabId);
  beforeUnloadDetachedTabs.set(buDetachedTab.tabId, 0);

  // Start closing bu-detached (its 1st chrome.tabs.remove hangs on the modal for ~450ms)
  const slowClosePromise = hostReq("session.closeTabs", { session: "bu-detached" });
  await new Promise((r) => setTimeout(r, 30));
  // Meanwhile, an unrelated session MUST NOT be blocked by bu-detached!
  const tUnrel0 = Date.now();
  const unrelTab = await hostReq("tabs.create", { url: "https://unrelated.test", session: "unrel-fast", color: "green" });
  const tUnrelMs = Date.now() - tUnrel0;
  assert.ok(tUnrelMs < 250, `unrelated session tabs.create must NOT block behind another session's beforeunload close (took ${tUnrelMs}ms)`);
  assert.ok(tabs.has(unrelTab.tabId));
  await hostReq("session.closeTabs", { session: "unrel-fast" });

  // bu-detached's closeTabSafely triggers the 2nd force chrome.tabs.remove and completes cleanly!
  await slowClosePromise;
  assert.ok(!tabs.has(buDetachedTab.tabId), "detached beforeunload tab must close via force fallback");

  // 11. Alarm coalescing: rapid cdp.send calls must NOT spam chrome.alarms.create!
  const burstTab = await hostReq("tabs.create", { url: "https://burst.test", session: "alarm-burst", color: "cyan" });
  await hostReq("session.upsert", { session: "alarm-burst", mode: "temp-group", closeOnDisconnect: true, ttlMs: 900000, tabId: burstTab.tabId });
  await hostReq("cdp.attach", { tabId: burstTab.tabId, session: "alarm-burst" });
  const alarmCallsBefore = alarmCreateCalls.length;
  for (let i = 0; i < 10; i++) {
    await hostReq("cdp.send", { tabId: burstTab.tabId, method: "Runtime.evaluate", params: { expression: String(i) } });
  }
  assert.equal(alarmCreateCalls.length, alarmCallsBefore, "rapid cdp.send must coalesce chrome.alarms updates");

  // 12. popup.detachTab MUST emit cdp.detached to host (so native-host never keeps stale _attachedTabs)!
  const outboxBeforePopupDetach = hostOutbox.length;
  await popupReq({ type: "popup.detachTab", tabId: burstTab.tabId });
  assert.ok(
    hostOutbox.slice(outboxBeforePopupDetach).some((m) => m.type === "cdp.detached" && m.tabId === burstTab.tabId),
    "popup.detachTab must notify host via cdp.detached"
  );

  // 13. closeSessionTabs must NEVER close an unowned user tab that happens to sit in the same Tab Group!
  const draggedUserTab = { id: 999, windowId: 1, index: 9, active: false, title: "User Tab", url: "https://user.test/", groupId: burstTab.groupId, discarded: false, status: "complete" };
  tabs.set(999, draggedUserTab);
  await hostReq("session.closeTabs", { session: "alarm-burst" });
  assert.ok(!tabs.has(burstTab.tabId), "owned session tab must close");
  assert.ok(tabs.has(999), "unowned user tab in same group must NEVER be closed");
  tabs.delete(999);

  // 14. Base64 UTF-8 chunk reassembly (CJK + emoji) decodes cleanly!
  const b64Payload = JSON.stringify({ type: "req", id: 99999, method: "ping", params: { note: "中文🚀分片" } });
  const b64Full = Buffer.from(b64Payload, "utf8").toString("base64");
  const mid = Math.floor(b64Full.length / 2);
  // Align slice to multiple of 4 so each chunk is valid standalone base64 (matches host encoder)
  const cut = mid - (mid % 4);
  const outboxBeforeB64 = hostOutbox.length;
  portMessageHandler({ type: "chunk", chunkId: "b64-1", index: 0, total: 2, encoding: "base64", data: b64Full.slice(0, cut) });
  portMessageHandler({ type: "chunk", chunkId: "b64-1", index: 1, total: 2, encoding: "base64", data: b64Full.slice(cut) });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    hostOutbox.slice(outboxBeforeB64).some((m) => m.type === "res" && m.id === 99999 && m.ok === true),
    "base64 UTF-8 chunks must reassemble and dispatch cleanly"
  );

  // 15. Atomic session.onClientDisconnected honors userExtendedUntil defer vs immediate close!
  const discTab = await hostReq("tabs.create", { url: "https://disc.test", session: "disc-ext", color: "blue" });
  await hostReq("session.upsert", { session: "disc-ext", mode: "temp-group", closeOnDisconnect: true, ttlMs: 900000, tabId: discTab.tabId });
  await hostReq("cdp.attach", { tabId: discTab.tabId, session: "disc-ext" });
  await popupReq({ type: "popup.extendSession", session: "disc-ext", deltaMs: 900000 });
  const discRes1 = await hostReq("session.onClientDisconnected", { session: "disc-ext", forceClose: false });
  assert.equal(discRes1.action, "deferred", "extended temp-group must defer close on non-forced disconnect");
  assert.ok(tabs.has(discTab.tabId), "extended temp-group tab must remain open");
  assert.ok(!attached.has(discTab.tabId), "extended temp-group debugger must detach");
  const discRes2 = await hostReq("session.onClientDisconnected", { session: "disc-ext", forceClose: true });
  assert.equal(discRes2.action, "closed", "forced disconnect must close extended temp-group");
  assert.ok(!tabs.has(discTab.tabId), "forced disconnect must close tab");

  // Clean up remaining timer
  await popupReq({ type: "popup.closeSession", session: "temp-ui" });
  assert.ok(!tabs.has(created.tabId));
  assert.equal(alarms.size, 0, "alarms must be cleared when no active sessions remain");
  } finally {
    runtime.dispose();
  }
});

// 5. CLI integration: bridge install/status/uninstall + pw-chrome tabs Test + guardrails
await test("CLI bridge install/status/uninstall and per-profile tabs routing work cleanly", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-bridge-cli-"));
  const homeDir = path.join(tmpRoot, "home");
  const stateDir = path.join(tmpRoot, "state");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(homeDir, { recursive: true });
  const userDataDir = makeFakeUserDataDir(tmpRoot, [
    { dir: "Default", name: "Ming", bridgeInstalled: true },
    { dir: "Profile 14", name: "Test", bridgeInstalled: true },
  ]);

  const env = {
    ...process.env,
    HOME: homeDir,
    PW_CHROME_STATE_DIR: stateDir,
    PW_CHROME_DATA_DIR: dataDir,
    PW_CHROME_USER_DATA_DIR: userDataDir,
    PW_CHROME_PROTECTED_PROFILES: "Default,Ming",
  };

  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliScript, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        stdout += d;
      });
      child.stderr.on("data", (d) => {
        stderr += d;
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

  try {
    // 1. bridge install
    const ins = await runCli(["bridge", "install", "--json"]);
    assert.equal(ins.status, 0, ins.stderr);
    const meta = JSON.parse(ins.stdout);
    assert.equal(meta.extensionId, hostMod.BRIDGE_EXT_ID);
    assert.ok(fs.existsSync(meta.manifestPath));
    assert.ok(fs.existsSync(meta.launcherPath));

    // Also verify bridgeInstallStatus reports installed=true even without a local unpacked extension/ dir (CWS users!)
    if (meta.extensionDir && fs.existsSync(meta.extensionDir)) {
      fs.rmSync(meta.extensionDir, { recursive: true, force: true });
    }
    const stNoUnpacked = await runCli(["bridge", "status", "--json"]);
    assert.equal(stNoUnpacked.status, 0, stNoUnpacked.stderr);
    assert.equal(JSON.parse(stNoUnpacked.stdout).installed, true);

    // 2. Spin up a live bridge bound to Test and query via `pw-chrome tabs Test --json`
    let harness = null;
    const server = new hostMod.BridgeServer({
      sendExtensionMessage: (msg) => void harness.handleFromHost(msg),
      stateDir,
      browser: "chrome",
      userDataDir,
    });
    harness = createFakeExtensionHarness(server, [
      {
        tabId: 42,
        windowId: 1,
        windowIndex: 0,
        active: true,
        title: "Bits Release",
        url: "https://bits.bytedance.net/release?foo=bar",
        discarded: false,
        groupId: null,
        groupTitle: "",
        groupColor: "",
      },
    ]);
    await server.handleExtensionMessage({
      type: "hello",
      extVersion: "0.1.0",
      instanceId: "cli-test-bridge",
      binding: { profileDir: "Profile 14", profileName: "Test" },
      paused: false,
    });

    try {
      const tabsOut = await runCli(["tabs", "Test", "--json"]);
      assert.equal(tabsOut.status, 0, tabsOut.stderr);
      const parsed = JSON.parse(tabsOut.stdout);
      assert.equal(parsed.total, 1);
      assert.equal(parsed.tabs[0].tabId, 42);
      assert.equal(parsed.tabs[0].url, "https://bits.bytedance.net/release");

      // Protected profile Ming must be refused without --allow-protected!
      const blocked = await runCli(["tabs", "Ming"]);
      assert.notEqual(blocked.status, 0);
      assert.match(blocked.stderr, /protected profile/i);

      // bridge status shows online bridge
      const st = await runCli(["bridge", "status", "--json"]);
      assert.equal(st.status, 0, st.stderr);
      const stJson = JSON.parse(st.stdout);
      assert.equal(stJson.installed, true);
      assert.equal(stJson.online.length, 1);
      assert.equal(stJson.online[0].profileName, "Test");
    } finally {
      await server.close();
    }

    // 3. bridge uninstall cleans all files
    const un = await runCli(["bridge", "uninstall", "--json"]);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(fs.existsSync(meta.manifestPath), false);
    assert.equal(fs.existsSync(meta.launcherPath), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 6. Virtual sessionId multiplexing & Target.createTarget mid-dispose orphan cleanup
await test("Virtual sessionId multiplexing routes commands, fans out tab events cleanly, preserves debugger on secondary/primary detach, and closes orphan tabs on mid-flight dispose", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-bridge-vsess-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);

  let attachDelayMs = 0;
  let createTabDeferred = null;
  const closedTabs = [];
  const detachedTabs = [];
  let harness = null;

  const server = new hostMod.BridgeServer({
    sendExtensionMessage: (msg) => {
      if (msg.type === "req" && msg.method === "cdp.attach" && attachDelayMs > 0) {
        const delay = attachDelayMs;
        setTimeout(() => void harness.handleFromHost(msg), delay);
        return;
      }
      if (msg.type === "req" && msg.method === "cdp.detach") {
        detachedTabs.push(Number(msg.params?.tabId));
      }
      if (msg.type === "req" && msg.method === "tabs.close") {
        for (const tid of msg.params?.tabIds || []) closedTabs.push(Number(tid));
      }
      if (msg.type === "req" && msg.method === "tabs.create" && createTabDeferred) {
        const d = createTabDeferred;
        createTabDeferred = null;
        d.onStart(msg);
        return;
      }
      void harness.handleFromHost(msg);
    },
    stateDir,
    browser: "chrome",
    userDataDir,
  });

  harness = createFakeExtensionHarness(server, [
    {
      tabId: 501,
      windowId: 1,
      windowIndex: 0,
      active: true,
      title: "Mux Page 1",
      url: "https://mux.example.test/1",
      discarded: false,
      groupId: null,
      groupTitle: "",
      groupColor: "",
    },
    {
      tabId: 502,
      windowId: 1,
      windowIndex: 1,
      active: false,
      title: "Mux Page 2",
      url: "https://mux.example.test/2",
      discarded: false,
      groupId: null,
      groupTitle: "",
      groupColor: "",
    },
  ]);

  await server.handleExtensionMessage({
    type: "hello",
    extVersion: "0.5.0",
    instanceId: "vsess-bridge-1",
    binding: { profileDir: "Profile 1", profileName: "Work" },
    paused: false,
  });

  try {
    const live = await hostMod.listLiveBridges(stateDir, { browser: "chrome", userDataDir });
    assert.equal(live.length, 1);

    // Part A: Already-attached secondary attach + fan-out + detach isolation + external detach fan-out
    const proxyRes = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 501 });
    const ws = await brokerMod.wsConnect(proxyRes.wsUrl);
    const events = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (!m.id) events.push(m);
    });

    await wsRpc(ws, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    const primaryAttached = events.find((e) => e.method === "Target.attachedToTarget" && e.params?.sessionId === "pw-tab-501");
    assert.ok(primaryAttached, "primary virtual session pw-tab-501 must attach");
    const targetId = primaryAttached.params.targetInfo.targetId;

    // Explicit Target.attachToTarget on already-attached tab creates a distinct secondary virtual sessionId
    const sec1 = await wsRpc(ws, { id: 2, method: "Target.attachToTarget", params: { targetId, flatten: true } });
    assert.match(sec1.sessionId, /^pw-tab-501-s\d+$/);
    assert.notEqual(sec1.sessionId, "pw-tab-501");
    assert.ok(events.some((e) => e.method === "Target.attachedToTarget" && e.params?.sessionId === sec1.sessionId));

    // Commands sent on primary and secondary both route cleanly and reply with their own sessionId
    const rPrimary = await wsRpc(ws, { id: 3, sessionId: "pw-tab-501", method: "Runtime.evaluate", params: { expression: "1" } });
    const rSec1 = await wsRpc(ws, { id: 4, sessionId: sec1.sessionId, method: "Runtime.evaluate", params: { expression: "2" } });
    assert.equal(rPrimary.result.value, "tab=501;sid=root;expr=1");
    assert.equal(rSec1.result.value, "tab=501;sid=root;expr=2");

    // Tab-level CDP event fans out to BOTH virtual sessions; child OOPIF event emits ONCE; root download emits ONCE
    events.length = 0;
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 501,
      cdpSessionId: "",
      method: "Page.frameNavigated",
      params: { frame: { id: "F1", url: "https://mux.example.test/1" } },
    });
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 501,
      cdpSessionId: "",
      method: "Target.attachedToTarget",
      params: { sessionId: "oopif-child-1", targetInfo: { targetId: "OOPIF_1", type: "iframe" }, waitingForDebugger: false },
    });
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 501,
      cdpSessionId: "oopif-child-1",
      method: "Runtime.consoleAPICalled",
      params: { type: "log", args: [{ value: "hi-iframe" }] },
    });
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 501,
      cdpSessionId: "",
      method: "Page.downloadWillBegin",
      params: { guid: "g-mux-1", url: "https://mux.example.test/a.bin", suggestedFilename: "a.bin" },
    });
    await new Promise((r) => setTimeout(r, 30));

    const navEvents = events.filter((e) => e.method === "Page.frameNavigated");
    assert.deepEqual(
      navEvents.map((e) => e.sessionId).sort(),
      ["pw-tab-501", sec1.sessionId].sort(),
      "tab-level CDP events must fan out to all active virtual sessions"
    );
    const childConsoleEvents = events.filter((e) => e.method === "Runtime.consoleAPICalled");
    assert.equal(childConsoleEvents.length, 1, "child OOPIF event must NOT duplicate across virtual sessions");
    assert.equal(childConsoleEvents[0].sessionId, "oopif-child-1");
    const dlEvents = events.filter((e) => e.method === "Browser.downloadWillBegin");
    assert.equal(dlEvents.length, 1, "root download event must NOT duplicate across virtual sessions");
    assert.equal(dlEvents[0].sessionId, undefined);

    // Detaching secondary virtual session leaves primary and chrome.debugger intact
    events.length = 0;
    const detachBefore = detachedTabs.length;
    await wsRpc(ws, { id: 5, method: "Target.detachFromTarget", params: { sessionId: sec1.sessionId } });
    assert.equal(detachedTabs.length, detachBefore, "detaching secondary virtual session must NOT detach chrome.debugger");
    assert.ok(events.some((e) => e.method === "Target.detachedFromTarget" && e.params?.sessionId === sec1.sessionId));
    assert.ok(!events.some((e) => e.method === "Target.detachedFromTarget" && e.params?.sessionId === "pw-tab-501"));
    const rAfterSecDetach = await wsRpc(ws, { id: 6, sessionId: "pw-tab-501", method: "Runtime.evaluate", params: { expression: "still-alive" } });
    assert.equal(rAfterSecDetach.result.value, "tab=501;sid=root;expr=still-alive");

    // Attach two more virtual sessions (sec2 & sec3), then detach primary: sec2 promoted to primary, debugger stays alive!
    const sec2 = await wsRpc(ws, { id: 7, method: "Target.attachToTarget", params: { targetId, flatten: true } });
    const sec3 = await wsRpc(ws, { id: 8, method: "Target.attachToTarget", params: { targetId, flatten: true } });
    await wsRpc(ws, { id: 9, method: "Target.detachFromTarget", params: { sessionId: "pw-tab-501" } });
    assert.equal(detachedTabs.length, detachBefore, "primary detach while secondaries remain must keep chrome.debugger alive");

    // Detach sec2 (promoted primary) while sec3 still exists -> sec3 promoted, debugger STILL alive!
    await wsRpc(ws, { id: 10, method: "Target.detachFromTarget", params: { sessionId: sec2.sessionId } });
    assert.equal(detachedTabs.length, detachBefore, "promoted primary detach while sec3 remains must keep debugger alive");
    const rSec3 = await wsRpc(ws, { id: 11, sessionId: sec3.sessionId, method: "Runtime.evaluate", params: { expression: "sec3-ok" } });
    assert.equal(rSec3.result.value, "tab=501;sid=root;expr=sec3-ok");

    // Attach sec4, then simulate external cdp.detached -> emits Target.detachedFromTarget for ALL remaining virtual sessions
    const sec4 = await wsRpc(ws, { id: 12, method: "Target.attachToTarget", params: { targetId, flatten: true } });
    events.length = 0;
    await server.handleExtensionMessage({ type: "cdp.detached", tabId: 501, reason: "canceled_by_user" });
    await new Promise((r) => setTimeout(r, 30));
    const extDetachedSids = events
      .filter((e) => e.method === "Target.detachedFromTarget")
      .map((e) => e.params.sessionId)
      .sort();
    assert.deepEqual(
      extDetachedSids,
      [sec3.sessionId, sec4.sessionId].sort(),
      "external cdp.detached must emit Target.detachedFromTarget for every active virtual session"
    );
    ws.close(1000, "done part A");
    await new Promise((r) => setTimeout(r, 50));

    // Part B: Concurrent Target.attachToTarget on unattached tab produces distinct virtual sessionIds & last detach releases debugger
    attachDelayMs = 40;
    const proxyRes2 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 502 });
    const ws2 = await brokerMod.wsConnect(proxyRes2.wsUrl);
    const [attA, attB] = await Promise.all([
      wsRpc(ws2, { id: 21, method: "Target.attachToTarget", params: { targetId: "tab-502", flatten: true } }),
      wsRpc(ws2, { id: 22, method: "Target.attachToTarget", params: { targetId: "tab-502", flatten: true } }),
    ]);
    attachDelayMs = 0;
    assert.notEqual(attA.sessionId, attB.sessionId, "concurrent Target.attachToTarget must yield distinct sessionIds");
    assert.equal(attA.sessionId, "pw-tab-502");
    assert.match(attB.sessionId, /^pw-tab-502-s\d+$/);

    const detachBeforeLast = detachedTabs.length;
    await wsRpc(ws2, { id: 23, method: "Target.detachFromTarget", params: { sessionId: attA.sessionId } });
    assert.equal(detachedTabs.length, detachBeforeLast, "debugger stays attached until last virtual session detaches");
    await wsRpc(ws2, { id: 24, method: "Target.detachFromTarget", params: { sessionId: attB.sessionId } });
    assert.equal(detachedTabs.length, detachBeforeLast + 1, "last virtual session detach must release chrome.debugger");
    assert.equal(detachedTabs.at(-1), 502);
    ws2.close(1000, "done part B");
    await new Promise((r) => setTimeout(r, 50));

    // Part C: Target.createTarget mid-flight WS dispose closes the newly created orphan tab cleanly
    const proxyRes3 = await hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 501 });
    const ws3 = await brokerMod.wsConnect(proxyRes3.wsUrl);
    let capturedCreateMsg = null;
    const createStarted = new Promise((resolve) => {
      createTabDeferred = {
        onStart: (m) => {
          capturedCreateMsg = m;
          resolve();
        },
      };
    });
    ws3.send(JSON.stringify({ id: 31, method: "Target.createTarget", params: { url: "https://orphan.example.test/" } }));
    await createStarted;
    // Close WS while tabs.create is still in-flight
    ws3.close(1000, "client crashed mid-create");
    await new Promise((r) => setTimeout(r, 50));
    // Now resolve the delayed tabs.create from extension
    const tabsBefore = new Set(harness.tabs.keys());
    await harness.handleFromHost(capturedCreateMsg);
    await new Promise((r) => setTimeout(r, 80));
    const newlyCreatedId = [...closedTabs].find((id) => !tabsBefore.has(id));
    assert.ok(newlyCreatedId, "Target.createTarget completing after WS dispose must immediately close orphan tab");
    assert.ok(!harness.tabs.has(newlyCreatedId), "orphan tab must be removed from browser");
  } finally {
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 7. Multi-browser channels (13), Chrome vs Edge Profile 1 isolation, win32 named pipes/manifests/.cmd, uninstall preservation, and log rotation
await test("Multi-browser channels, Chrome vs Edge Profile 1 isolation, win32 named pipes/manifests/launchers, uninstall preservation, and log rotation work", async () => {
  const expectedChannels = [
    "chrome",
    "chrome-beta",
    "chrome-dev",
    "chrome-canary",
    "msedge",
    "msedge-beta",
    "msedge-dev",
    "msedge-canary",
    "brave",
    "arc",
    "chromium",
    "vivaldi",
    "opera",
  ];
  assert.deepEqual(Object.keys(browsersMod.BROWSER_CHANNELS).sort(), [...expectedChannels].sort());
  for (const ch of expectedChannels) {
    for (const platform of ["darwin", "linux", "win32"]) {
      const env =
        platform === "win32"
          ? { USERPROFILE: "C:\\Users\\Alice", LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" }
          : { HOME: "/home/alice" };
      const ud = browsersMod.defaultUserDataDirForBrowser(ch, { platform, env });
      const mp = browsersMod.nativeMessagingManifestPath(ch, hostMod.BRIDGE_HOST_NAME, { platform, env, dataDir: "C:\\Users\\Alice\\AppData\\Local\\pw-chrome" });
      assert.ok(ud && ud.length > 5, `${ch}/${platform} userDataDir must be non-empty`);
      assert.ok(mp && mp.endsWith(".json"), `${ch}/${platform} manifestPath must end with .json`);
    }
  }

  // Windows named-pipe bridgePaths & per-browser manifest isolation
  const winPaths1 = hostMod.bridgePaths("C:\\state", "chrome-1234", { platform: "win32", env: { USERNAME: "Alice" } });
  const winPaths2 = hostMod.bridgePaths("C:\\state", "msedge-1234", { platform: "win32", env: { USERNAME: "Alice" } });
  assert.match(winPaths1.socketPath, /^\\\\\.\\pipe\\pw-chrome-alice-[0-9a-f]{16}$/);
  assert.match(winPaths2.socketPath, /^\\\\\.\\pipe\\pw-chrome-alice-[0-9a-f]{16}$/);
  assert.notEqual(winPaths1.socketPath, winPaths2.socketPath);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-bridge-multibrowser-"));
  const stateDir = path.join(tmpRoot, "state");
  const dataDirPosix = path.join(tmpRoot, "data-posix");
  const dataDirWin = path.join(tmpRoot, "data-win");
  const fakeHome = path.join(tmpRoot, "home");
  fs.mkdirSync(fakeHome, { recursive: true });

  // Windows installBridge + per-browser .cmd launchers & manifests + uninstallBridge preservation
  // Run inside cwd=tmpRoot so path.win32.join backslash paths on POSIX hosts stay strictly inside tmpRoot.
  const winSub = await new Promise((resolve, reject) => {
    const script = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import * as hostMod from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/native-host.mjs")).href)};
      const stateDir = ${JSON.stringify(stateDir)};
      const dataDirWin = ${JSON.stringify(dataDirWin)};
      const winEnv = { USERPROFILE: ${JSON.stringify(tmpRoot)}, LOCALAPPDATA: ${JSON.stringify(tmpRoot)}, APPDATA: ${JSON.stringify(tmpRoot)} };
      const winChrome = hostMod.installBridge({ browser: "chrome", stateDir, dataDir: dataDirWin, platform: "win32", env: winEnv });
      const winEdge = hostMod.installBridge({ browser: "msedge", stateDir, dataDir: dataDirWin, platform: "win32", env: winEnv });
      assert.ok(winChrome.launcherPath.endsWith("pw-chrome-native-host-chrome.cmd"));
      assert.ok(winEdge.launcherPath.endsWith("pw-chrome-native-host-msedge.cmd"));
      assert.notEqual(winChrome.manifestPath, winEdge.manifestPath, "win32 manifests must be per-browser");
      assert.ok(fs.readFileSync(winChrome.launcherPath, "utf8").includes("@echo off\\r\\n"));
      assert.ok(fs.readFileSync(winEdge.launcherPath, "utf8").includes("--browser=msedge"));
      const winUn = hostMod.uninstallBridge({ browser: "chrome", dataDir: dataDirWin, platform: "win32", env: winEnv });
      assert.ok(winUn.removed.includes(winChrome.manifestPath));
      assert.equal(fs.existsSync(winChrome.manifestPath), false);
      assert.equal(fs.existsSync(winChrome.launcherPath), false);
      assert.equal(fs.existsSync(winEdge.manifestPath), true, "Edge win32 manifest must survive Chrome uninstall");
      assert.equal(fs.existsSync(winEdge.launcherPath), true, "Edge win32 launcher must survive Chrome uninstall");
      assert.equal(fs.existsSync(path.join(dataDirWin, "extension", "manifest.json")), true, "shared extension must remain while Edge installed");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: tmpRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
  assert.equal(winSub.status, 0, `win32 installBridge sub-check failed: ${winSub.stderr}`);

  // POSIX per-browser installBridge + legacy fallback + uninstall preservation
  const posixEnv = { HOME: fakeHome, XDG_CONFIG_HOME: path.join(fakeHome, ".config") };
  const pxChrome = hostMod.installBridge({ browser: "chrome", stateDir, dataDir: dataDirPosix, env: posixEnv });
  const pxBrave = hostMod.installBridge({ browser: "brave", stateDir, dataDir: dataDirPosix, env: posixEnv });
  assert.ok(pxChrome.launcherPath.endsWith("pw-chrome-native-host-chrome"));
  assert.ok(pxBrave.launcherPath.endsWith("pw-chrome-native-host-brave"));
  assert.notEqual(pxChrome.manifestPath, pxBrave.manifestPath);
  const pxStatus = hostMod.bridgeInstallStatus({ browser: "brave", dataDir: dataDirPosix, env: posixEnv });
  assert.equal(pxStatus.installed, true);
  assert.equal(pxStatus.launcherPath, pxBrave.launcherPath);

  // Live Chrome vs Edge bridges with identical "Profile 1" must NEVER collide!
  const chromeUd = makeFakeUserDataDir(path.join(tmpRoot, "chrome-root"), [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  const edgeUd = makeFakeUserDataDir(path.join(tmpRoot, "edge-root"), [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  let chromeHarness = null;
  let edgeHarness = null;
  const chromeSrv = new hostMod.BridgeServer({
    sendExtensionMessage: (m) => void chromeHarness.handleFromHost(m),
    stateDir,
    browser: "chrome",
    userDataDir: chromeUd,
  });
  const edgeSrv = new hostMod.BridgeServer({
    sendExtensionMessage: (m) => void edgeHarness.handleFromHost(m),
    stateDir,
    browser: "msedge",
    userDataDir: edgeUd,
  });
  chromeHarness = createFakeExtensionHarness(chromeSrv, [
    { tabId: 111, windowId: 1, windowIndex: 0, active: true, title: "Chrome Tab", url: "https://chrome.only/", discarded: false, groupId: null, groupTitle: "", groupColor: "" },
  ]);
  edgeHarness = createFakeExtensionHarness(edgeSrv, [
    { tabId: 222, windowId: 1, windowIndex: 0, active: true, title: "Edge Tab", url: "https://edge.only/", discarded: false, groupId: null, groupTitle: "", groupColor: "" },
  ]);

  try {
    await chromeSrv.handleExtensionMessage({
      type: "hello",
      extVersion: "0.5.0",
      instanceId: "iso-chrome-1",
      binding: { profileDir: "Profile 1", profileName: "Work" },
      paused: false,
    });
    await edgeSrv.handleExtensionMessage({
      type: "hello",
      extVersion: "0.5.0",
      instanceId: "iso-edge-1",
      binding: { profileDir: "Profile 1", profileName: "Work" },
      paused: false,
    });

    const chromeOnly = await hostMod.listLiveBridges(stateDir, { browser: "chrome", userDataDir: chromeUd });
    const edgeOnly = await hostMod.listLiveBridges(stateDir, { browser: "msedge", userDataDir: edgeUd });
    assert.equal(chromeOnly.length, 1);
    assert.equal(chromeOnly[0].instanceId, "iso-chrome-1");
    assert.equal(edgeOnly.length, 1);
    assert.equal(edgeOnly[0].instanceId, "iso-edge-1");

    const foundChrome = await hostMod.findBridgeForProfile(stateDir, { dir: "Profile 1", name: "Work" }, { browser: "chrome", userDataDir: chromeUd });
    const foundEdge = await hostMod.findBridgeForProfile(stateDir, { dir: "Profile 1", name: "Work" }, { browser: "msedge", userDataDir: edgeUd });
    assert.equal(foundChrome?.instanceId, "iso-chrome-1");
    assert.equal(foundEdge?.instanceId, "iso-edge-1");

    // Log rotation (rotateLogIfNeeded): under limit no-op; over limit rotates .log -> .log.1
    const logPath = path.join(tmpRoot, "native-host.log");
    fs.writeFileSync(logPath, "small\n");
    assert.equal(hostMod.rotateLogIfNeeded(logPath, 64), false);
    assert.equal(fs.existsSync(`${logPath}.1`), false);
    fs.writeFileSync(logPath, "x".repeat(120));
    assert.equal(hostMod.rotateLogIfNeeded(logPath, 64), true);
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.readFileSync(`${logPath}.1`, "utf8").length, 120);
  } finally {
    await chromeSrv.close();
    await edgeSrv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 8. scripts/pack-cws.mjs recursive JS scan, PNG IHDR validation, and ZIP preserving extension/lib/*.js
await test("pack-cws.mjs recursively validates extension/lib/*.js, rejects non-8bit/non-RGBA/interlaced PNG IHDR, and packs lib/*.js into ZIP", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-cws-test-"));
  const extCopy = path.join(tmpRoot, "extension");
  fs.cpSync(path.join(repoRoot, "extension"), extCopy, { recursive: true });

  const makePng = ({ width = 128, height = 128, bitDepth = 8, colorType = 6, interlace = 0 }) => {
    const sig = Buffer.from("89504e470d0a1a0a", "hex");
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = bitDepth;
    ihdr[9] = colorType;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = interlace;
    const chunk = (type, body) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(body.length, 0);
      const t = Buffer.from(type, "ascii");
      const crc = Buffer.alloc(4);
      return Buffer.concat([len, t, body, crc]);
    };
    return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IEND", Buffer.alloc(0))]);
  };

  try {
    // Baseline real extension passes cleanly
    const clean = cwsMod.validateExtensionForCws(extCopy);
    assert.equal(clean.ok, true, `clean extension failed CWS preflight: ${clean.errors.join("; ")}`);

    // Forbidden patterns inside nested extension/lib/*.js MUST be caught!
    const badFile = path.join(extCopy, "lib", "nested-bad.js");
    fs.writeFileSync(badFile, 'export function bad(el) { el.innerHTML = "<b>x</b>"; }\n');
    const rInner = cwsMod.validateExtensionForCws(extCopy);
    assert.equal(rInner.ok, false);
    assert.ok(rInner.errors.some((e) => e.includes("nested-bad.js") && e.includes(".innerHTML")));

    fs.writeFileSync(badFile, 'export const fn = () => eval("1+1");\n');
    const rEval = cwsMod.validateExtensionForCws(extCopy);
    assert.equal(rEval.ok, false);
    assert.ok(rEval.errors.some((e) => e.includes("nested-bad.js") && e.includes("dynamic code eval")));

    fs.writeFileSync(badFile, 'export const remote = "https://cdn.evil.test/payload.js";\n');
    const rRemote = cwsMod.validateExtensionForCws(extCopy);
    assert.equal(rRemote.ok, false);
    assert.ok(rRemote.errors.some((e) => e.includes("nested-bad.js") && e.includes("remote JS URL")));
    fs.unlinkSync(badFile);

    // PNG IHDR validation rejects non-8bit, non-RGBA (colorType=2), and interlaced=1 PNGs
    for (const [label, opts] of [
      ["16-bit depth", { bitDepth: 16, colorType: 6, interlace: 0 }],
      ["non-RGBA RGB colorType=2", { bitDepth: 8, colorType: 2, interlace: 0 }],
      ["interlaced=1", { bitDepth: 8, colorType: 6, interlace: 1 }],
    ]) {
      const p = path.join(tmpRoot, `bad-${label.replace(/[^a-z0-9]+/gi, "-")}.png`);
      fs.writeFileSync(p, makePng(opts));
      assert.throws(() => cwsMod.inspectPngPadding(p), /unsupported PNG IHDR/i, `${label} must be rejected`);
    }

    // packCws ZIP preserves extension/lib/*.js directory structure
    const zipOut = path.join(tmpRoot, "out.zip");
    const packed = cwsMod.packCws({ outPath: zipOut });
    assert.ok(fs.existsSync(packed.zipPath) && packed.bytes > 0);
    const zipBuf = fs.readFileSync(packed.zipPath);
    for (const entry of [
      "manifest.json",
      "background.js",
      "lib/constants.js",
      "lib/runtime.js",
      "lib/session-store.js",
      "lib/debugger-manager.js",
      "lib/tab-closer.js",
      "lib/focus-guard.js",
      "lib/chunk-reassembler.js",
    ]) {
      assert.ok(zipBuf.includes(Buffer.from(entry, "utf8")), `CWS zip must contain ${entry}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 9. Phase 3 Domain Policy, Target Guards, Secret Redaction, TelemetryBuffer, HTTP 403/409, WS Redirect Lockout & /telemetry/*
await test("Phase 3 domain policy, expected-target guards, secret redaction, TelemetryBuffer, HTTP 403/409, WS redirect lockout, and /telemetry/* work", async () => {
  // 1. checkDomainPolicy unit checks (empty, about:blank, deny > allow, wildcards, blob unwrap, trailing dot, secret redaction)
  assert.equal(hostMod.checkDomainPolicy("https://anything.test/", {}).allowed, true);
  assert.equal(hostMod.checkDomainPolicy("about:blank", { allowedDomains: ["good.test"] }).allowed, true);
  assert.equal(hostMod.checkDomainPolicy("about:blank", { deniedDomains: ["about:blank"] }).allowed, false);

  const pol = { allowedDomains: ["*.bank.com", "good.test"], deniedDomains: ["admin.bank.com"] };
  assert.equal(hostMod.checkDomainPolicy("https://bank.com/", pol).allowed, true);
  assert.equal(hostMod.checkDomainPolicy("https://sub.bank.com./path", pol).allowed, true);
  assert.equal(hostMod.checkDomainPolicy("https://notbank.com/", pol).allowed, false);
  assert.equal(hostMod.checkDomainPolicy("https://admin.bank.com/pay", pol).allowed, false, "deniedDomains must override allowedDomains");
  assert.equal(hostMod.checkDomainPolicy("blob:https://admin.bank.com/uuid-1", pol).allowed, false, "blob: URLs must unwrap inner origin");
  assert.equal(hostMod.checkDomainPolicy("wss://good.test/ws", pol).allowed, true);

  // Secret tokens in blocked URLs must NEVER leak unredacted in reason!
  const secretBlock = hostMod.checkDomainPolicy(
    "https://user:superpass@admin.bank.com/cb?access_token=TOK_SECRET_999&safe=1#id_token=JWT_888",
    pol
  );
  assert.equal(secretBlock.allowed, false);
  assert.doesNotMatch(secretBlock.reason, /superpass|TOK_SECRET_999|JWT_888/, "checkDomainPolicy reason must redact URL secrets");

  // 2. checkExpectedTarget unit checks + secret redaction
  assert.equal(hostMod.checkExpectedTarget("https://APP.Example.Test/a/b", { expectOrigin: "https://app.example.test" }).ok, true);
  assert.equal(hostMod.checkExpectedTarget("https://app.example.test/v1/items/42", { expectUrl: "https://app.example.test/v1/*" }).ok, true);
  const tgtMismatch = hostMod.checkExpectedTarget(
    "https://evil.test/cb?access_token=LEAK_ME_123#refresh_token=REF_456",
    { expectOrigin: "https://app.example.test" }
  );
  assert.equal(tgtMismatch.ok, false);
  assert.doesNotMatch(tgtMismatch.reason, /LEAK_ME_123|REF_456/, "checkExpectedTarget reason must redact URL secrets");
  assert.doesNotMatch(String(tgtMismatch.actualUrl || ""), /LEAK_ME_123|REF_456/, "checkExpectedTarget actualUrl must redact URL secrets");

  // 3. redactUrlSecrets & redactHeaders
  const redUrl = hostMod.redactUrlSecrets("https://alice:pw123@api.test/v1?api_key=K1&token=T2&page=3#access_token=H3&tab=info");
  assert.doesNotMatch(redUrl, /pw123|K1|T2|H3/);
  assert.match(redUrl, /page=3/);
  assert.match(redUrl, /tab=info/);
  const redHdrs = hostMod.redactHeaders({
    Authorization: "Bearer secret-jwt",
    Cookie: "sid=abc",
    "Set-Cookie": "sid=xyz",
    "X-API-Key": "key123",
    "Content-Type": "application/json",
  });
  assert.equal(redHdrs.Authorization, "REDACTED");
  assert.equal(redHdrs.Cookie, "REDACTED");
  assert.equal(redHdrs["Set-Cookie"], "REDACTED");
  assert.equal(redHdrs["X-API-Key"], "REDACTED");
  assert.equal(redHdrs["Content-Type"], "application/json");

  // 4. TelemetryBuffer: recording, redaction, cross-origin auto-clear (ignoring subframes/OOPIFs), regex safety before clear
  const tb = new hostMod.TelemetryBuffer({ maxEntriesPerTab: 5 });
  tb.recordCdpEvent(10, "Page.frameNavigated", { frame: { id: "F1", url: "https://origin-a.test/home" } });
  tb.recordCdpEvent(10, "Runtime.consoleAPICalled", {
    type: "log",
    args: [{ value: "hello" }],
    stackTrace: { callFrames: [{ url: "https://origin-a.test/app.js?token=SECRET_CON", lineNumber: 7 }] },
  });
  tb.recordCdpEvent(10, "Runtime.exceptionThrown", {
    exceptionDetails: { text: "Boom", url: "https://origin-a.test/err.js?api_key=K9", lineNumber: 12 },
  });
  tb.recordCdpEvent(10, "Network.requestWillBeSent", {
    requestId: "r1",
    type: "XHR",
    request: {
      method: "POST",
      url: "https://origin-a.test/api?access_token=NET_SECRET&ok=1",
      headers: { Authorization: "Bearer secret", "X-Custom": "keep" },
    },
  });
  tb.recordCdpEvent(10, "Network.responseReceived", {
    requestId: "r1",
    response: { status: 500, statusText: "Server Error", mimeType: "application/json", headers: { "Set-Cookie": "s=1" } },
  });
  // Subframe & OOPIF navigations to other origins MUST NOT clear top-level buffer!
  tb.recordCdpEvent(10, "Page.frameNavigated", { frame: { id: "F2", parentId: "F1", url: "https://other.test/iframe" } });
  tb.recordCdpEvent(10, "Page.frameNavigated", { frame: { id: "F3", url: "https://oopif.test/" } }, { cdpSessionId: "oopif-1" });

  // Invalid regex MUST throw BEFORE clearing!
  assert.throws(() => tb.queryConsole(10, { pattern: "[unclosed", clear: true }), /invalid pattern regex/i);
  assert.throws(() => tb.queryNetwork(10, { urlPattern: "[unclosed", clear: true }), /invalid urlPattern regex/i);

  const qCon = tb.queryConsole(10, { onlyErrors: true });
  assert.equal(qCon.entries.length, 1);
  assert.equal(qCon.entries[0].text, "Boom");
  assert.doesNotMatch(qCon.entries[0].url, /K9/);

  const qNet = tb.queryNetwork(10, { statusMin: 500, failedOnly: true });
  assert.equal(qNet.entries.length, 1);
  assert.doesNotMatch(qNet.entries[0].url, /NET_SECRET/);
  assert.match(qNet.entries[0].url, /ok=1/);
  assert.equal(qNet.entries[0].requestHeaders.Authorization, "REDACTED");
  assert.equal(qNet.entries[0].requestHeaders["X-Custom"], "keep");
  assert.equal(qNet.entries[0].responseHeaders["Set-Cookie"], "REDACTED");

  // Cross-origin top-level navigation auto-clears console & network buffers!
  tb.recordCdpEvent(10, "Page.frameNavigated", { frame: { id: "F1", url: "https://origin-b.test/login" } });
  assert.equal(tb.queryConsole(10).entries.length, 0, "cross-origin top-level nav must auto-clear console");
  assert.equal(tb.queryNetwork(10).entries.length, 0, "cross-origin top-level nav must auto-clear network");

  // 5. Live BridgeServer: HTTP 403 DOMAIN_BLOCKED, HTTP 409 TARGET_MISMATCH (incl. create:true pre-check!), WS redirect lockout + recovery, /telemetry/*
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-bridge-p3-policy-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);
  let harness = null;
  const server = new hostMod.BridgeServer({
    sendExtensionMessage: (m) => void harness.handleFromHost(m),
    stateDir,
    browser: "chrome",
    userDataDir,
  });
  harness = createFakeExtensionHarness(server, [
    {
      tabId: 601,
      windowId: 1,
      windowIndex: 0,
      active: true,
      title: "Allowed App",
      url: "https://allowed.test/dashboard?access_token=TOPSECRET1",
      discarded: false,
      groupId: null,
      groupTitle: "",
      groupColor: "",
    },
    {
      tabId: 602,
      windowId: 1,
      windowIndex: 1,
      active: false,
      title: "Blocked Bank",
      url: "https://pay.bank.com/transfer?token=BANKTOK9",
      discarded: false,
      groupId: null,
      groupTitle: "",
      groupColor: "",
    },
  ]);

  await server.handleExtensionMessage({
    type: "hello",
    extVersion: "0.5.0",
    instanceId: "p3-pol-1",
    binding: { profileDir: "Profile 1", profileName: "Work" },
    paused: false,
  });

  try {
    const live = await hostMod.listLiveBridges(stateDir, { browser: "chrome", userDataDir });
    const bridge = live[0];

    // POST /new blocked by domainPolicy -> 403
    await assert.rejects(
      hostMod.bridgeRpc(bridge, "POST", "/new", {
        url: "https://pay.bank.com/a",
        domainPolicy: { deniedDomains: ["*.bank.com"] },
      }),
      /denied domain rule/i
    );

    // POST /proxy-url on existing blocked tab -> 403 (with token redacted)
    let err403 = null;
    try {
      await hostMod.bridgeRpc(bridge, "POST", "/proxy-url", {
        tab: 602,
        domainPolicy: { deniedDomains: ["*.bank.com"] },
      });
    } catch (e) {
      err403 = e;
    }
    assert.ok(err403, "blocked tab must reject");
    assert.doesNotMatch(err403.message, /BANKTOK9/);

    // POST /proxy-url target mismatch -> 409 (with token redacted)
    let err409 = null;
    try {
      await hostMod.bridgeRpc(bridge, "POST", "/proxy-url", {
        tab: 601,
        expectOrigin: "https://other.test",
      });
    } catch (e) {
      err409 = e;
    }
    assert.ok(err409, "origin mismatch must reject");
    assert.match(err409.message, /mismatch/i);
    assert.doesNotMatch(err409.message, /TOPSECRET1/);

    // POST /proxy-url with create: true + explicit mismatched url MUST fail BEFORE creating any tab!
    const tabCountBefore = harness.tabs.size;
    await assert.rejects(
      hostMod.bridgeRpc(bridge, "POST", "/proxy-url", {
        create: true,
        url: "https://wrong.test/page",
        expectOrigin: "https://allowed.test",
        session: "never-created",
      }),
      /mismatch/i
    );
    assert.equal(harness.tabs.size, tabCountBefore, "create:true with mismatched expectOrigin must NOT create a tab");

    // WS proxy redirect lockout + javascript: escape refusal + allowed navigation recovery + /telemetry/*
    const pAllowed = await hostMod.bridgeRpc(bridge, "POST", "/proxy-url", {
      tab: 601,
      session: "pol-sess",
      domainPolicy: { allowedDomains: ["allowed.test"], deniedDomains: ["*.bank.com"] },
    });
    const ws = await brokerMod.wsConnect(pAllowed.wsUrl);
    await wsRpc(ws, { id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });

    // Normal command succeeds on allowed.test
    const okEval = await wsRpc(ws, { id: 2, sessionId: "pw-tab-601", method: "Runtime.evaluate", params: { expression: "ok" } });
    assert.equal(okEval.result.value, "tab=601;sid=root;expr=ok");

    // Emit console & network events through BridgeServer -> query /telemetry/*
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 601,
      cdpSessionId: "",
      method: "Runtime.consoleAPICalled",
      params: { type: "error", args: [{ value: "App error" }], stackTrace: { callFrames: [{ url: "https://allowed.test/a.js?token=CONSEC", lineNumber: 4 }] } },
    });
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 601,
      cdpSessionId: "",
      method: "Network.requestWillBeSent",
      params: { requestId: "req-601", type: "Fetch", request: { method: "GET", url: "https://allowed.test/api?api_key=NETKEY", headers: { Authorization: "Bearer XYZ" } } },
    });
    const conRes = await hostMod.bridgeRpc(bridge, "POST", "/telemetry/console", { session: "pol-sess", onlyErrors: true });
    assert.equal(conRes.entries.length, 1);
    assert.doesNotMatch(conRes.entries[0].url, /CONSEC/);
    const netRes = await hostMod.bridgeRpc(bridge, "POST", "/telemetry/network", { tabId: 601 });
    assert.equal(netRes.entries.length, 1);
    assert.doesNotMatch(netRes.entries[0].url, /NETKEY/);
    assert.equal(netRes.entries[0].requestHeaders.Authorization, "REDACTED");

    // Simulate runtime top-level redirect to denied bank domain with secret query -> locks down CDP & refuses javascript: escape!
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 601,
      cdpSessionId: "",
      method: "Page.frameNavigated",
      params: { frame: { id: "F1", url: "https://pay.bank.com/auth?access_token=REDIR_SECRET_777" } },
    });
    let lockedErr = null;
    try {
      await wsRpc(ws, { id: 3, sessionId: "pw-tab-601", method: "Runtime.evaluate", params: { expression: "document.cookie" } });
    } catch (e) {
      lockedErr = e;
    }
    assert.ok(lockedErr, "commands on redirected blocked tab must fail");
    assert.match(lockedErr.message, /domain policy/i);
    assert.doesNotMatch(lockedErr.message, /REDIR_SECRET_777/, "redirect lockout error must redact URL secrets");

    await assert.rejects(
      wsRpc(ws, { id: 4, sessionId: "pw-tab-601", method: "Page.navigate", params: { url: "javascript:alert(1)" } }),
      /domain policy/i
    );

    // Navigating away to an allowed https URL succeeds and recovers!
    await wsRpc(ws, { id: 5, sessionId: "pw-tab-601", method: "Page.navigate", params: { url: "https://allowed.test/back" } });
    await server.handleExtensionMessage({
      type: "cdp.event",
      tabId: 601,
      cdpSessionId: "",
      method: "Page.frameNavigated",
      params: { frame: { id: "F1", url: "https://allowed.test/back" } },
    });
    const recEval = await wsRpc(ws, { id: 6, sessionId: "pw-tab-601", method: "Runtime.evaluate", params: { expression: "recovered" } });
    assert.equal(recEval.result.value, "tab=601;sid=root;expr=recovered");

    ws.close(1000, "done");
    await new Promise((r) => setTimeout(r, 60));
  } finally {
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 10. Phase 3 cdp-tools.mjs (ARIA snapshot/diff, text, screenshot, batch) & mcp-server.mjs (10-tool JSON-RPC 2.0 stdio)
await test("Phase 3 cdp-tools.mjs (ARIA tree/diff >2000-line fallback, snapshot cache 0o600, text, screenshot, batch) and mcp-server.mjs work cleanly", async () => {
  // 1. formatAriaTree (full vs interactive, ignored/generic promotion, depth, line-boundary truncation)
  const sampleAx = [
    { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "App" }, childIds: ["2", "3"] },
    { nodeId: "2", ignored: true, role: { value: "generic" }, childIds: ["4", "5"] },
    { nodeId: "4", role: { value: "heading" }, name: { value: "Dashboard" }, properties: [{ name: "level", value: { value: 1 } }], childIds: ["4t"] },
    { nodeId: "4t", role: { value: "StaticText" }, name: { value: "Dashboard" }, childIds: [] },
    { nodeId: "5", role: { value: "textbox" }, name: { value: "Email" }, value: { value: "a@b.com" }, properties: [{ name: "focused", value: { value: true } }], childIds: [] },
    { nodeId: "3", role: { value: "navigation" }, name: { value: "Nav" }, childIds: ["6", "7"] },
    { nodeId: "6", role: { value: "StaticText" }, name: { value: "Non-interactive info" }, childIds: [] },
    { nodeId: "7", role: { value: "button" }, name: { value: "Submit" }, childIds: [] },
  ];
  const fullTree = cdpToolsMod.formatAriaTree(sampleAx, { interactive: false, depth: 15 });
  assert.match(fullTree, /- heading "Dashboard" \[level=1\]/);
  assert.match(fullTree, /- textbox "Email" value="a@b\.com" \[focused\]/);
  assert.match(fullTree, /- text "Non-interactive info"/);
  assert.equal(fullTree.split("Dashboard").length - 1, 1, "redundant StaticText matching parent heading name must be deduplicated");

  const interTree = cdpToolsMod.formatAriaTree(sampleAx, { interactive: true, depth: 15 });
  assert.match(interTree, /- textbox "Email"/);
  assert.match(interTree, /- button "Submit"/);
  assert.doesNotMatch(interTree, /Non-interactive info/, "interactive mode must omit non-interactive static text");

  const truncTree = cdpToolsMod.formatAriaTree(sampleAx, { maxChars: 45 });
  assert.match(truncTree, /\.\.\. \[truncated: showing \d+\/\d+ chars\]$/);

  // 2. diffAriaSnapshots: identical, small diff, and >2000-line O(N) fallback
  const dSame = cdpToolsMod.diffAriaSnapshots("a\nb\nc", "a\nb\nc");
  assert.equal(dSame.changedLines, 0);
  const dSmall = cdpToolsMod.diffAriaSnapshots("line1\nline2\nline3\nline4", "line1\nline2-edit\nline3\nline4");
  assert.equal(dSmall.addedLines, 1);
  assert.equal(dSmall.removedLines, 1);
  assert.match(dSmall.diffText, /- line2/);
  assert.match(dSmall.diffText, /\+ line2-edit/);

  const bigPrev = Array.from({ length: 2400 }, (_, i) => `- item "Row ${i}"`).join("\n");
  const bigNext = bigPrev.replace('Row 1200', 'Row 1200 Updated');
  const tBig0 = Date.now();
  const dBig = cdpToolsMod.diffAriaSnapshots(bigPrev, bigNext);
  assert.ok(Date.now() - tBig0 < 1000, ">2000-line fallback diff must complete quickly");
  assert.equal(dBig.changedLines, 2);
  assert.match(dBig.diffText, /\+ - item "Row 1200 Updated"/);

  // 3. BridgeServer integration for captureAriaSnapshot, extractPageText, captureSmartScreenshot, runCdpBatch
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-bridge-cdptools-"));
  const stateDir = path.join(tmpRoot, "state");
  const userDataDir = makeFakeUserDataDir(tmpRoot, [{ dir: "Profile 1", name: "Work", bridgeInstalled: true }]);

  let pageUrl = "https://app.example.test/home";
  let pageTitle = "Home Page";
  let axNodes = sampleAx;
  const capturedShotParams = [];
  const cdpMethodsSeen = [];

  const server = new hostMod.BridgeServer({
    sendExtensionMessage: (msg) => {
      if (msg.type !== "req") return;
      const { id, method, params = {} } = msg;
      const ok = (result) => void server.handleExtensionMessage({ type: "res", id, ok: true, result });
      const err = (message) => void server.handleExtensionMessage({ type: "res", id, ok: false, error: { message } });
      try {
        if (method === "tabs.list") {
          ok({ tabs: [{ tabId: 701, windowId: 1, index: 0, active: true, title: pageTitle, url: pageUrl, discarded: false, groupId: null, groupTitle: "", groupColor: "", attached: false, ownedBySession: "" }] });
          return;
        }
        if (method === "cdp.attach") {
          ok({ targetInfo: { targetId: "TGT_701", type: "page", title: pageTitle, url: pageUrl, attached: true, browserContextId: "default" } });
          return;
        }
        if (method === "cdp.detach") {
          ok({ ok: true });
          return;
        }
        if (method === "cdp.send") {
          const m = params.method;
          cdpMethodsSeen.push(m);
          if (m === "Accessibility.getFullAXTree") {
            ok({ nodes: axNodes });
            return;
          }
          if (m === "Page.getLayoutMetrics") {
            ok({ cssVisualViewport: { clientWidth: 1440, clientHeight: 900, pageX: 0, pageY: 50 } });
            return;
          }
          if (m === "Page.captureScreenshot") {
            capturedShotParams.push(params.params);
            ok({ data: Buffer.from("FAKE_IMAGE_BYTES").toString("base64") });
            return;
          }
          if (m === "Page.navigate") {
            const next = String(params.params?.url || "");
            if (next.includes("redirect-to-bank")) {
              pageUrl = "https://pay.bank.com/cb?access_token=BATCH_SEC_99";
            } else {
              pageUrl = next;
            }
            ok({ frameId: "F1", loaderId: "" });
            return;
          }
          if (m === "Runtime.evaluate") {
            const expr = String(params.params?.expression || "");
            if (expr.includes("location.href")) {
              ok({ result: { type: "object", value: { url: pageUrl, title: pageTitle, origin: new URL(pageUrl).origin } } });
              return;
            }
            if (expr.includes("querySelectorAll('article, main")) {
              ok({ result: { type: "string", value: "Primary Article Headline\n\n\n\nBody paragraph with clean text.   " } });
              return;
            }
            if (expr.includes("getBoundingClientRect")) {
              if (expr.includes("#missing")) {
                ok({ result: { type: "object", value: { found: false } } });
              } else {
                ok({ result: { type: "object", value: { found: true, width: 80, height: 30, x: 100, y: 200 } } });
              }
              return;
            }
            if (expr.includes("document.querySelector") && expr.includes("focus")) {
              ok({ result: { type: "object", value: { found: true, isInput: true, value: "" } } });
              return;
            }
            if (expr.includes("scrollBy")) {
              ok({ result: { type: "object", value: { found: true, scrollX: 0, scrollY: 300 } } });
              return;
            }
            if (expr.includes("document.readyState")) {
              ok({ result: { type: "string", value: "complete" } });
              return;
            }
            ok({ result: { type: "string", value: `eval-ok:${expr}` } });
            return;
          }
          ok({});
          return;
        }
        ok({});
      } catch (e) {
        err(e.message);
      }
    },
    stateDir,
    browser: "chrome",
    userDataDir,
  });

  await server.handleExtensionMessage({
    type: "hello",
    extVersion: "0.5.0",
    instanceId: "cdptools-1",
    binding: { profileDir: "Profile 1", profileName: "Work" },
    paused: false,
  });

  try {
    const live = await hostMod.listLiveBridges(stateDir, { browser: "chrome", userDataDir });
    const mint = () =>
      hostMod.bridgeRpc(live[0], "POST", "/proxy-url", { tab: 701, ephemeral: true });

    // captureAriaSnapshot: full -> unchanged diff -> small diff -> origin reset -> 0o600 cache -> TARGET_MISMATCH redaction
    const s1 = await cdpToolsMod.captureAriaSnapshot((await mint()).wsUrl, {
      diff: true,
      cacheKey: "snap-k1",
      stateDir,
    });
    assert.equal(s1.mode, "full");
    const snapDir = path.join(stateDir, "snapshots");
    const snapFiles = fs.readdirSync(snapDir);
    assert.equal(snapFiles.length, 1);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(snapDir, snapFiles[0])).mode & 0o777, 0o600, "snapshot cache must be 0o600");
    }

    const s2 = await cdpToolsMod.captureAriaSnapshot((await mint()).wsUrl, {
      diff: true,
      cacheKey: "snap-k1",
      stateDir,
    });
    assert.equal(s2.mode, "diff");
    assert.equal(s2.changedLines, 0);
    assert.match(s2.text, /\(no accessibility tree changes\)/);

    axNodes = sampleAx.map((n) => (n.nodeId === "7" ? { ...n, name: { value: "Save Now" } } : n));
    const s3 = await cdpToolsMod.captureAriaSnapshot((await mint()).wsUrl, {
      diff: true,
      cacheKey: "snap-k1",
      stateDir,
    });
    assert.equal(s3.mode, "diff");
    assert.ok(s3.changedLines > 0);
    assert.match(s3.text, /\+   - button "Save Now"/);

    // Origin change forces full reset + TARGET_MISMATCH redacts secret tokens!
    pageUrl = "https://other.example.test/cb?access_token=SNAP_TOK_888";
    let snapMismatchErr = null;
    try {
      await cdpToolsMod.captureAriaSnapshot((await mint()).wsUrl, {
        expectOrigin: "https://app.example.test",
      });
    } catch (e) {
      snapMismatchErr = e;
    }
    assert.equal(snapMismatchErr?.code, "TARGET_MISMATCH");
    assert.doesNotMatch(snapMismatchErr.message, /SNAP_TOK_888/);
    assert.doesNotMatch(String(snapMismatchErr.actualUrl || ""), /SNAP_TOK_888/);

    const sOriginReset = await cdpToolsMod.captureAriaSnapshot((await mint()).wsUrl, {
      diff: true,
      cacheKey: "snap-k1",
      stateDir,
    });
    assert.equal(sOriginReset.mode, "full", "origin change must reset diff cache to full");
    pageUrl = "https://app.example.test/home";

    // extractPageText
    const txt = await cdpToolsMod.extractPageText((await mint()).wsUrl, { maxChars: 500 });
    assert.equal(txt.ok, true);
    assert.equal(txt.text, "Primary Article Headline\n\nBody paragraph with clean text.");

    // captureSmartScreenshot: JPEG (quality + maxWidth + region) vs PNG (no quality!) vs outputPath
    capturedShotParams.length = 0;
    const shotJpeg = await cdpToolsMod.captureSmartScreenshot((await mint()).wsUrl, {
      format: "jpeg",
      quality: 72,
      maxWidth: 400,
      region: "10,20,800,400",
    });
    assert.equal(shotJpeg.format, "jpeg");
    assert.equal(shotJpeg.scale, 0.5);
    assert.equal(shotJpeg.coordinate_space, "css_viewport");
    assert.ok(typeof shotJpeg.base64 === "string" && shotJpeg.base64.length > 0);
    assert.equal(capturedShotParams[0].quality, 72);
    assert.equal(capturedShotParams[0].captureBeyondViewport, true);
    assert.deepEqual(capturedShotParams[0].clip, { x: 10, y: 70, width: 800, height: 400, scale: 0.5 });

    const outPng = path.join(tmpRoot, "shot.png");
    const shotPng = await cdpToolsMod.captureSmartScreenshot((await mint()).wsUrl, {
      format: "png",
      outputPath: outPng,
    });
    assert.equal(shotPng.path, outPng);
    assert.equal("base64" in shotPng, false);
    assert.equal("quality" in capturedShotParams[1], false, "PNG captureScreenshot must omit quality");
    assert.equal(fs.readFileSync(outPng, "utf8"), "FAKE_IMAGE_BYTES");

    // runCdpBatch: sequential steps on single WS, stop-on-first-error, >50 step cap, post-redirect DOMAIN_BLOCKED
    const telemetryCalls = [];
    const batchOk = await cdpToolsMod.runCdpBatch((await mint()).wsUrl, {
      steps: [
        { op: "click", selector: "#btn" },
        { op: "fill", selector: "#email", text: "hi@test" },
        { op: "key", key: "Enter" },
        { op: "scroll", dy: 300 },
        { op: "wait", ms: 5 },
        { op: "eval", expression: "2+2" },
        { op: "snapshot", interactive: true },
        { op: "text" },
        { op: "screenshot", format: "jpeg", maxWidth: 720 },
        { op: "console", onlyErrors: true },
        { op: "network", failedOnly: true },
      ],
      telemetryFetcher: async (kind, p) => {
        telemetryCalls.push({ kind, p });
        return { entries: [], total: 0 };
      },
    });
    assert.equal(batchOk.ok, true);
    assert.equal(batchOk.completed, 11);
    assert.deepEqual(telemetryCalls.map((c) => c.kind), ["console", "network"]);
    assert.equal("op" in telemetryCalls[0].p, false, "batch must strip op before calling telemetryFetcher");

    const batchStop = await cdpToolsMod.runCdpBatch((await mint()).wsUrl, {
      steps: [
        { op: "eval", expression: "step0" },
        { op: "click", selector: "#missing" },
        { op: "eval", expression: "step2-never-runs" },
      ],
    });
    assert.equal(batchStop.ok, false);
    assert.equal(batchStop.completed, 1);
    assert.equal(batchStop.steps.length, 2);

    const batchRedirBlocked = await cdpToolsMod.runCdpBatch((await mint()).wsUrl, {
      domainPolicy: { deniedDomains: ["*.bank.com"] },
      steps: [{ op: "navigate", url: "https://app.example.test/redirect-to-bank" }],
    });
    assert.equal(batchRedirBlocked.ok, false);
    assert.equal(batchRedirBlocked.code, "DOMAIN_BLOCKED");
    assert.doesNotMatch(batchRedirBlocked.error, /BATCH_SEC_99/, "batch DOMAIN_BLOCKED error must redact URL secrets");

    await assert.rejects(
      cdpToolsMod.runCdpBatch((await mint()).wsUrl, {
        steps: Array.from({ length: 51 }, () => ({ op: "wait", ms: 1 })),
      }),
      /maximum of 50 steps/i
    );

    // 4. mcp-server.mjs: initialize, tools/list (10 tools, msedge desc), tools/call (text + image + isError), PassThrough stdio + EPIPE
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks = [];
    output.setEncoding("utf8");
    output.on("data", (d) => outChunks.push(d));

    const runPromise = mcpMod.runStdioMcpServer({
      version: "0.5.0",
      input,
      output,
      toolsImpl: {
        profiles: async () => ({ ok: true, profiles: [] }),
        screenshot: async (a) =>
          a.outputPath
            ? { ok: true, format: "png", path: a.outputPath, bytes: 10 }
            : { ok: true, format: "jpeg", base64: "QUJD", bytes: 3, viewport: { width: 800, height: 600 }, scale: 1, coordinate_space: "css_viewport" },
        tabs: async () => {
          throw new Error("protected profile denied");
        },
      },
    });

    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pw_chrome_screenshot", arguments: {} } }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "pw_chrome_screenshot", arguments: { outputPath: "/tmp/a.png" } } }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "pw_chrome_tabs", arguments: {} } }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 6, method: "unknown/method" }) + "\n");
    input.write("{not-valid-json\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }) + "\n");
    input.end();
    await runPromise;

    const frames = outChunks.join("").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(frames.length, 8, "notification must emit zero reply (8 replies for 9 lines)");
    assert.equal(frames[0].result.protocolVersion, "2025-03-26");
    assert.equal(frames[1].result.tools.length, 10);
    const profTool = frames[1].result.tools.find((t) => t.name === "pw_chrome_profiles");
    assert.match(profTool.inputSchema.properties.browser.description, /msedge/);
    assert.equal(frames[2].result.content[0].type, "image");
    assert.equal(frames[2].result.content[0].mimeType, "image/jpeg");
    assert.equal(frames[2].result.content[0].data, "QUJD");
    assert.equal(frames[2].result.content[1].type, "text");
    assert.equal(frames[3].result.content.length, 1);
    assert.equal(frames[3].result.content[0].type, "text");
    assert.equal(frames[4].result.isError, true);
    assert.match(frames[4].result.content[0].text, /protected profile denied/);
    assert.equal(frames[5].error.code, -32601);
    assert.equal(frames[6].error.code, -32700);
    assert.deepEqual(frames[7].result, {});
  } finally {
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

console.log(`\nAll ${passed} Native Bridge tests passed!`);
