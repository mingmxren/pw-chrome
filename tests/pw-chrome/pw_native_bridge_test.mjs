#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const brokerMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/lib/ipc.mjs")).href);
const hostMod = await import(pathToFileURL(path.join(repoRoot, "skills/pw-chrome/scripts/native-host.mjs")).href);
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

  return { tabs, attached, ownedBySession, cdpCalls, hostMessages, handleFromHost };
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

// 2. stripUrlQuery handles chrome:// and about: URLs cleanly
await test("stripUrlQuery preserves chrome:// and about: URLs without null/", async () => {
  assert.equal(brokerMod.stripUrlQuery("https://example.com/a/b?token=secret#frag"), "https://example.com/a/b");
  assert.equal(brokerMod.stripUrlQuery("chrome://newtab/"), "chrome://newtab/");
  assert.equal(brokerMod.stripUrlQuery("chrome://inspect/#remote-debugging"), "chrome://inspect/");
  assert.equal(brokerMod.stripUrlQuery("about:blank"), "about:blank");
});

// 3. Extension lives at repo root `extension/` (NOT bundled inside `skills/pw-chrome/`) & matches BRIDGE_EXT_ID
await test("extension lives at repo root (not inside skill), has deterministic BRIDGE_EXT_ID and no <all_urls>", async () => {
  assert.equal(fs.existsSync(path.join(repoRoot, "skills/pw-chrome/extension")), false, "extension must not be bundled inside skills/pw-chrome/");
  const manifestPath = path.join(repoRoot, "extension/manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(!manifest.host_permissions, "should not request host_permissions / <all_urls>");
  assert.ok(manifest.permissions.includes("debugger"));
  assert.ok(manifest.permissions.includes("nativeMessaging"));
  assert.ok(manifest.permissions.includes("tabs"));
  assert.ok(manifest.permissions.includes("tabGroups"));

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
    ]);
    const p1WalDir = path.join(userDataDir, "Profile 1", "Local Extension Settings", hostMod.BRIDGE_EXT_ID);
    const p14WalDir = path.join(userDataDir, "Profile 14", "Local Extension Settings", hostMod.BRIDGE_EXT_ID);
    fs.mkdirSync(p1WalDir, { recursive: true });
    fs.mkdirSync(p14WalDir, { recursive: true });
    fs.writeFileSync(path.join(p1WalDir, "000003.log"), Buffer.from('pwChromeProbe"nonce-profile-one-1111"'));
    fs.writeFileSync(path.join(p14WalDir, "000003.log"), Buffer.from('pwChromeProbe"nonce-profile-fourteen-2222"'));

    assert.equal(
      hostMod.findProfileDirByStorageProbe(userDataDir, [hostMod.BRIDGE_EXT_ID], ["nonce-profile-one-1111"]),
      "Profile 1"
    );
    assert.equal(
      hostMod.findProfileDirByStorageProbe(userDataDir, [hostMod.BRIDGE_EXT_ID], ["nonce-profile-fourteen-2222"]),
      "Profile 14"
    );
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

    // Bad token must be rejected
    await assert.rejects(
      brokerMod.wsConnect(proxyRes.wsUrl.replace(/\/cdp\/[^/]+\//, "/cdp/wrongtoken/")),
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
    await wsRpc(ws2, { id: 10, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    // Create a second tab inside the same session via Target.createTarget
    await wsRpc(ws2, { id: 11, method: "Target.createTarget", params: { url: "https://example.com" } });
    assert.equal(harness.tabs.size, 202);

    ws2.close(1000, "session done");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(harness.tabs.size, 200, "both session-created tabs must auto-close on disconnect");
    assert.ok(!harness.tabs.has(createdTabId));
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
    });
    const ws3 = await brokerMod.wsConnect(sessProxy3.wsUrl);
    await wsRpc(ws3, { id: 20, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    const pol = await hostMod.bridgeRpc(live[0], "POST", "/session-policy", {
      session: "temp-flip-keep",
      closeOnDisconnect: false,
    });
    assert.equal(pol.updated, 1);
    ws3.close(1000, "keep open override");
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(harness.tabs.has(sessProxy3.target.tabId), "flipped session-policy must preserve tab");
    assert.equal(harness.tabs.get(sessProxy3.target.tabId).groupColor, "grey");
  } finally {
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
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

console.log(`\nAll ${passed} Native Bridge tests passed!`);
