#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BRIDGE_CWS_EXT_ID, BRIDGE_EXT_ID, BridgeServer } from "../../skills/pw-chrome/scripts/native-host.mjs";
import {
  attachLockKey,
  installLauncher,
  resolveEffectiveDomainPolicy,
  uninstallLauncher,
} from "../../skills/pw-chrome/scripts/pw-chrome.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PW_CHROME = path.resolve(__dirname, "../../skills/pw-chrome/scripts/pw-chrome.mjs");

// Create fake playwright-cli executable that records invocations and tracks open sessions.
function writeFakePlaywrightCli(binDir, logFile, stateFile) {
  const cliPath = path.join(binDir, "playwright-cli");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const logFile = ${JSON.stringify(logFile)};
const stateFile = ${JSON.stringify(stateFile)};

function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); }
  catch { return { open: {} }; }
}
function saveState(st) {
  fs.writeFileSync(stateFile, JSON.stringify(st));
}
function log(obj) {
  fs.appendFileSync(logFile, JSON.stringify(obj) + "\\n");
}

const args = process.argv.slice(2);
let session = "default";
const rest = [];
for (const a of args) {
  if (a.startsWith("-s=")) session = a.slice(3);
  else if (a.startsWith("--session=")) { session = a.slice(10); rest.push(a); }
  else rest.push(a);
}

log({ args, session });

const cmd = rest[0] || "";
const st = loadState();

if (cmd === "list") {
  const showAll = rest.includes("--all");
  const cwd = process.cwd();
  const browsers = Object.entries(st.open)
    .filter(([, info]) => showAll || info.cwd === cwd)
    .map(([name]) => ({ name, status: "open" }));
  const servers = Object.entries(st.open)
    .filter(([, info]) => showAll || info.cwd === cwd)
    .map(([name, info]) => ({
      title: name,
      workspaceDir: info.cwd,
      endpoint: "/tmp/fake-pw-" + name + ".sock",
      playwrightLib: "/fake/playwright-core/index.js",
    }));
  process.stdout.write(JSON.stringify({ browsers, servers }) + "\\n");
  process.exit(0);
}
if (cmd === "attach") {
  if (process.env.PW_FAKE_ATTACH_FAIL === "1") {
    process.stderr.write("simulated playwright-cli attach failure\\n");
    process.exit(1);
  }
  st.open[session] = { cwd: process.cwd(), args: rest };
  saveState(st);
  process.stdout.write("attached " + session + "\\n");
  process.exit(0);
}
if (cmd === "detach") {
  const rec = st.open[session];
  if (rec && rec.cwd === process.cwd()) {
    delete st.open[session];
    saveState(st);
  } else if (!rec) {
    delete st.open[session];
    saveState(st);
  }
  process.stdout.write("detached " + session + " cwd=" + process.cwd() + "\\n");
  process.exit(0);
}
if (!st.open[session]) {
  process.stderr.write("The browser '" + session + "' is not open, please run open first\\n");
  process.exit(1);
}
if (cmd === "fail-with-not-open") {
  process.stderr.write("Page error: WebSocket is not open\\n");
  process.exit(1);
}
process.stdout.write("RAN:" + session + ":" + rest.join(" ") + "\\n");
process.exit(0);
`;
  fs.writeFileSync(cliPath, script, { mode: 0o755 });
  return cliPath;
}

function createFakeBridgeHarness(server, initialTabs) {
  const tabs = new Map(initialTabs.map((t) => [t.tabId, { ...t }]));
  const ownedBySession = new Map();
  const sessions = new Map();
  const greyGroups = []; // { groupId, title, tabIds: number[], color: "grey" }
  const events = [];
  let nextTabId = 9000;

  async function handleFromHost(msg) {
    if (msg.type !== "req") return;
    const { id, method, params = {} } = msg;
    const ok = (result) => void server.handleExtensionMessage({ type: "res", id, ok: true, result });
    const err = (message) => void server.handleExtensionMessage({ type: "res", id, ok: false, error: { message } });
    try {
      events.push({ method, params });
      switch (method) {
        case "session.upsert": {
          const now = Date.now();
          const prev = sessions.get(params.session) || {};
          const ttlMs = Number.isFinite(Number(params.ttlMs)) ? Number(params.ttlMs) : 900000;
          const tabIds = new Set(prev.tabIds || []);
          if (Number.isFinite(Number(params.tabId))) tabIds.add(Number(params.tabId));
          if (Array.isArray(params.tabIds)) {
            for (const tid of params.tabIds) if (Number.isFinite(Number(tid))) tabIds.add(Number(tid));
          }
          const rec = {
            ...prev,
            ...params,
            ttlMs,
            expiresAt: ttlMs > 0 ? now + ttlMs : null,
            tabIds: [...tabIds],
          };
          sessions.set(params.session, rec);
          ok({ ok: true, session: rec });
          return;
        }
        case "session.setPolicy": {
          const rec = sessions.get(params.session);
          if (rec) {
            if (rec.mode !== "existing-tab" && typeof params.closeOnDisconnect === "boolean") {
              rec.closeOnDisconnect = params.closeOnDisconnect;
              rec.mode = params.closeOnDisconnect ? "temp-group" : "keep-open";
            }
            if (typeof params.label === "string") rec.label = params.label;
            if (typeof params.background === "boolean") rec.background = params.background;
            if (typeof params.followPopups === "boolean") rec.followPopups = params.followPopups;
            if (Number.isFinite(Number(params.ttlMs))) {
              rec.ttlMs = Number(params.ttlMs);
              rec.expiresAt = rec.ttlMs > 0 ? Date.now() + rec.ttlMs : null;
            }
          }
          ok({ ok: true, updated: Boolean(rec), session: rec || null });
          return;
        }
        case "cdp.attach": {
          const tid = Number(params.tabId);
          const t = tabs.get(tid);
          if (!t) throw new Error(`no tab ${tid}`);
          t.attached = true;
          ok({
            targetInfo: {
              targetId: `TGT_${tid}`,
              type: "page",
              title: t.title || "",
              url: t.url || "about:blank",
              attached: true,
              browserContextId: "default",
            },
          });
          return;
        }
        case "cdp.detach": {
          const tid = Number(params.tabId);
          const t = tabs.get(tid);
          if (t) t.attached = false;
          ok({ ok: true });
          return;
        }
        case "cdp.send": {
          const tid = Number(params.tabId);
          const t = tabs.get(tid);
          const m = params.method;
          const p = params.params || {};
          if (m === "Accessibility.getFullAXTree") {
            ok({
              nodes: [
                { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3"] },
                { nodeId: "2", role: { value: "heading" }, name: { value: t?.title || "Page" }, properties: [{ name: "level", value: { value: 1 } }], childIds: [] },
                { nodeId: "3", role: { value: "button" }, name: { value: "Run Action" }, childIds: [] },
              ],
            });
            return;
          }
          if (m === "Page.getLayoutMetrics") {
            ok({ cssVisualViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 } });
            return;
          }
          if (m === "Page.captureScreenshot") {
            ok({ data: Buffer.from("FAKE_PNG_DATA").toString("base64") });
            return;
          }
          if (m === "Page.navigate") {
            if (t && p.url) t.url = String(p.url);
            ok({ frameId: "F1", loaderId: "" });
            return;
          }
          if (m === "Runtime.evaluate") {
            const expr = String(p.expression || "");
            const curUrl = t?.url || "about:blank";
            let curOrigin = "";
            try { curOrigin = new URL(curUrl).origin; } catch {}
            if (expr.includes("location.href")) {
              ok({ result: { type: "object", value: { url: curUrl, title: t?.title || "Page", origin: curOrigin } } });
              return;
            }
            if (expr.includes("querySelectorAll('article, main")) {
              ok({ result: { type: "string", value: `Visible text for ${t?.title || "Page"}` } });
              return;
            }
            if (expr.includes("getBoundingClientRect")) {
              if (expr.includes("#missing")) ok({ result: { type: "object", value: { found: false } } });
              else ok({ result: { type: "object", value: { found: true, width: 60, height: 24, x: 50, y: 80 } } });
              return;
            }
            ok({ result: { type: "string", value: `eval:${expr}` } });
            return;
          }
          ok({});
          return;
        }
        case "session.onClientDisconnected": {
          const sname = String(params.session || "");
          const rec = sessions.get(sname);
          if (!rec) {
            ok({ ok: true, action: "noop" });
            return;
          }
          if (rec.mode === "existing-tab") {
            sessions.delete(sname);
            ok({ ok: true, action: "detached" });
            return;
          }
          if (rec.closeOnDisconnect) {
            const closed = [];
            for (const [tid, owner] of [...ownedBySession.entries()]) {
              if (owner === sname) {
                ownedBySession.delete(tid);
                tabs.delete(tid);
                closed.push(tid);
              }
            }
            sessions.delete(sname);
            ok({ ok: true, action: "closed", closed });
            return;
          }
          for (const [tid, owner] of [...ownedBySession.entries()]) {
            if (owner === sname) {
              ownedBySession.delete(tid);
              const t = tabs.get(tid);
              if (t) t.groupColor = "grey";
            }
          }
          sessions.delete(sname);
          ok({ ok: true, action: "orphaned" });
          return;
        }
        case "session.keep": {
          const rec = sessions.get(params.session);
          if (!rec) throw new Error(`session not found: ${params.session}`);
          if (rec.mode !== "existing-tab") {
            rec.mode = "keep-open";
            rec.closeOnDisconnect = false;
            rec.userKept = true;
          }
          if (Number.isFinite(Number(params.ttlMs))) {
            rec.ttlMs = Number(params.ttlMs);
            rec.expiresAt = rec.ttlMs > 0 ? Date.now() + rec.ttlMs : null;
          }
          ok({ ok: true, session: rec });
          return;
        }
        case "session.extend": {
          const rec = sessions.get(params.session);
          if (!rec) throw new Error(`session not found: ${params.session}`);
          const delta = Number.isFinite(Number(params.deltaMs)) ? Number(params.deltaMs) : 900000;
          const base = Number.isFinite(rec.expiresAt) && rec.expiresAt > Date.now() ? rec.expiresAt : Date.now();
          rec.expiresAt = base + delta;
          rec.userExtendedUntil = rec.expiresAt;
          ok({ ok: true, expiresAt: rec.expiresAt, session: rec });
          return;
        }
        case "session.deliverable": {
          const sname = String(params.session || "");
          const rec = sessions.get(sname);
          const ungroupedTabs = [];
          for (const [tid, owner] of [...ownedBySession.entries()]) {
            if (owner === sname) {
              ownedBySession.delete(tid);
              const t = tabs.get(tid);
              if (t && rec?.mode !== "existing-tab" && t.groupId !== null && t.groupId !== undefined) {
                t.groupId = null;
                t.groupTitle = "";
                t.groupColor = "";
                ungroupedTabs.push(tid);
              }
            }
          }
          sessions.delete(sname);
          ok({ ok: true, ungroupedTabs });
          return;
        }
        case "session.resume": {
          const sname = String(params.session || "");
          const matches = greyGroups.filter((g) => g.title === sname && g.color === "grey");
          if (matches.length !== 1) {
            ok({ ok: true, resumed: false, matchCount: matches.length });
            return;
          }
          const grp = matches[0];
          const color = params.color && params.color !== "grey" ? params.color : "blue";
          grp.color = color;
          const mode = params.mode === "temp-group" ? "temp-group" : "keep-open";
          const closeOnDisconnect = mode === "temp-group";
          const ttlMs = Number.isFinite(Number(params.ttlMs)) ? Number(params.ttlMs) : 1800000;
          for (const tid of grp.tabIds) {
            ownedBySession.set(tid, sname);
            const t = tabs.get(tid);
            if (t) t.groupColor = color;
          }
          const rec = {
            session: sname,
            mode,
            color,
            closeOnDisconnect,
            background: params.background !== false,
            ttlMs,
            expiresAt: ttlMs > 0 ? Date.now() + ttlMs : null,
            tabId: grp.tabIds[0],
            tabIds: [...grp.tabIds],
          };
          sessions.set(sname, rec);
          ok({ ok: true, resumed: true, groupId: grp.groupId, tabId: grp.tabIds[0], tabIds: [...grp.tabIds], session: rec });
          return;
        }
        case "session.clearMeta": {
          sessions.delete(params.session);
          ok({ ok: true });
          return;
        }
        case "session.list": {
          ok({ sessions: [...sessions.values()] });
          return;
        }
        case "tabs.list":
          ok({
            tabs: [...tabs.values()].map((t) => ({
              ...t,
              attached: false,
              ownedBySession: ownedBySession.get(t.tabId) || "",
            })),
          });
          return;
        case "tabs.focus": {
          const t = tabs.get(Number(params.tabId));
          if (!t) throw new Error("tab not found");
          ok({ tabId: t.tabId, windowId: t.windowId });
          return;
        }
        case "tabs.close": {
          const closed = [];
          for (const tid of params.tabIds || []) {
            ownedBySession.delete(Number(tid));
            closed.push({ tabId: Number(tid), success: tabs.delete(Number(tid)) });
          }
          ok({ closed });
          return;
        }
        case "tabs.create": {
          const tabId = nextTabId++;
          const tab = {
            tabId,
            windowId: 1,
            windowIndex: tabs.size,
            active: Boolean(params.active),
            title: "Created Tab",
            url: params.url || "about:blank",
            discarded: false,
            groupId: params.session && params.tabGroup !== false ? 77 : null,
            groupTitle: params.session && params.tabGroup !== false ? params.session : "",
            groupColor: params.color || "blue",
          };
          tabs.set(tabId, tab);
          let rec = null;
          if (params.session) {
            ownedBySession.set(tabId, params.session);
            if (params.mode !== undefined || typeof params.closeOnDisconnect === "boolean") {
              const prev = sessions.get(params.session) || {};
              const tabIds = new Set(prev.tabIds || []);
              tabIds.add(tabId);
              const mode = params.mode || (params.closeOnDisconnect ? "temp-group" : "keep-open");
              const ttlMs = Number.isFinite(Number(params.ttlMs)) ? Number(params.ttlMs) : mode === "temp-group" ? 900000 : 1800000;
              rec = {
                ...prev,
                session: params.session,
                mode,
                closeOnDisconnect: typeof params.closeOnDisconnect === "boolean" ? params.closeOnDisconnect : mode === "temp-group",
                background: typeof params.background === "boolean" ? params.background : true,
                color: params.color || prev.color || "blue",
                label: typeof params.label === "string" ? params.label : prev.label || "",
                ttlMs,
                expiresAt: ttlMs > 0 ? Date.now() + ttlMs : null,
                tabId,
                tabIds: [...tabIds],
              };
              sessions.set(params.session, rec);
            }
          }
          ok({ tabId, windowId: 1, title: tab.title, url: tab.url, groupId: tab.groupId, ownedBySession: params.session || "", ...(rec ? { session: rec } : {}) });
          return;
        }
        case "session.closeTabs": {
          const closed = [];
          for (const [tid, owner] of [...ownedBySession.entries()]) {
            if (owner === params.session) {
              ownedBySession.delete(tid);
              tabs.delete(tid);
              closed.push(tid);
            }
          }
          sessions.delete(params.session);
          ok({ closed });
          return;
        }
        case "session.orphanGroup": {
          const orphanTabIds = [];
          for (const [tid, owner] of [...ownedBySession.entries()]) {
            if (owner === params.session) {
              ownedBySession.delete(tid);
              const t = tabs.get(tid);
              if (t) {
                t.groupColor = "grey";
                orphanTabIds.push(tid);
              }
            }
          }
          if (orphanTabIds.length > 0) {
            greyGroups.push({ groupId: 77, title: params.session, tabIds: orphanTabIds, color: "grey" });
          }
          sessions.delete(params.session);
          ok({ ok: true });
          return;
        }
        case "binding.set":
          ok({ binding: params });
          return;
        default:
          ok({});
      }
    } catch (e) {
      err(e.message);
    }
  }

  return { tabs, ownedBySession, sessions, greyGroups, events, handleFromHost };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-chrome-v3-test-"));
const homeDir = path.join(tmpDir, "home");
const fakeBin = path.join(tmpDir, "bin");
const userDataDir = path.join(tmpDir, "chrome-data");
const stateDir = path.join(tmpDir, "state");
const dataDir = path.join(tmpDir, "data");
const cfgDir = path.join(homeDir, ".config", "playwright-chrome");
const logFile = path.join(tmpDir, "pwcli.log");
const cliStateFile = path.join(tmpDir, "pwcli-state.json");
const launchLogFile = path.join(tmpDir, "browser-launch.log");

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  PASS: ${name}`);
}

let workServer = null;
let zhServer = null;
let edgeServer = null;

try {
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  // Profile 1 (Work): dev unpacked extension installed; Profile 2 (测试账号): official CWS extension installed; Default (Personal): none.
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  fs.mkdirSync(path.join(userDataDir, "Profile 1"), { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, "Profile 1", "Preferences"),
    JSON.stringify({ extensions: { settings: { [BRIDGE_EXT_ID]: { state: 1, location: 4 } } } })
  );
  fs.mkdirSync(path.join(userDataDir, "Profile 2", "Extensions", BRIDGE_CWS_EXT_ID || BRIDGE_EXT_ID), {
    recursive: true,
  });

  fs.writeFileSync(
    path.join(userDataDir, "Local State"),
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: "Personal" },
          "Profile 1": { name: "Work" },
          "Profile 2": { name: "测试账号" },
        },
      },
    })
  );

  const fakeCli = writeFakePlaywrightCli(fakeBin, logFile, cliStateFile);

  // Fake Chrome executable for testing on-demand auto-launch of Profile 2 (when its window is closed).
  const fakeChromeBin = path.join(fakeBin, "fake-chrome");
  fs.writeFileSync(
    fakeChromeBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(launchLogFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.exit(0);
`,
    { mode: 0o755 }
  );

  const baseEnv = {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
    PW_CHROME_BIN: fakeCli,
    PW_CHROME_BROWSER_BIN: fakeChromeBin,
    PW_CHROME_STATE_DIR: stateDir,
    PW_CHROME_DATA_DIR: dataDir,
    PW_CHROME_USER_DATA_DIR: userDataDir,
    PW_CHROME_LAUNCH_TIMEOUT_MS: "2500",
    ANTIGRAVITY_CONVERSATION_ID: "",
    ANTIGRAVITY_ROOT_CONVERSATION_ID: "",
    ANTIGRAVITY_AGENT: "",
    CODEX_THREAD_ID: "",
    CODEX_CI: "",
    CODEX_SANDBOX_NETWORK_DISABLED: "",
    CODEX_HOME: "",
    CLAUDE_SESSION_ID: "",
    CLAUDECODE: "",
    PW_CHROME_LABEL: "",
    PW_CHROME_TTL: "",
    PW_CHROME_IDLE_TIMEOUT_MS: "",
  };

  function runCli(args, { env = {}, stdin = null, cwd = tmpDir } = {}) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [PW_CHROME, ...args], {
        env: { ...baseEnv, ...env },
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      if (stdin !== null) child.stdin.end(stdin);
      else child.stdin.end();
    });
  }

  function readCliLogs() {
    if (!fs.existsSync(logFile)) return [];
    return fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
  function clearCliLogs() {
    fs.writeFileSync(logFile, "");
  }

  // 1. bridge install + configure dry-run/write + symlink/newline rejection + managed protected preservation
  let r = await runCli(["bridge", "install", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const bMeta = JSON.parse(r.stdout);
  assert.ok(bMeta.allowedOrigins.includes(`chrome-extension://${BRIDGE_EXT_ID}/`));
  if (BRIDGE_CWS_EXT_ID) {
    assert.ok(bMeta.allowedOrigins.includes(`chrome-extension://${BRIDGE_CWS_EXT_ID}/`));
  }

  r = await runCli(["configure", "--default-profile", "Work", "--protect", "Default"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /dry-run target:/);
  assert.ok(!fs.existsSync(path.join(cfgDir, "config.json")));

  r = await runCli(["configure", "--default-profile", "Work", "--protect", "Default", "--write"]);
  assert.equal(r.code, 0, r.stderr);
  const cfgWritten = JSON.parse(fs.readFileSync(path.join(cfgDir, "config.json"), "utf8"));
  assert.equal(cfgWritten.default_profile, "Work");
  assert.deepEqual(cfgWritten.protected_profiles, ["Default"]);

  r = await runCli(["configure", "--protect", "Personal", "--write"]);
  assert.equal(r.code, 0, r.stderr);
  const localWritten = JSON.parse(fs.readFileSync(path.join(cfgDir, "config.local.json"), "utf8"));
  assert.deepEqual(localWritten.protected_profiles, ["Default", "Personal"]);

  const symCfg = path.join(tmpDir, "sym.json");
  fs.symlinkSync(path.join(cfgDir, "config.json"), symCfg);
  r = await runCli(["configure", "--config", symCfg, "--default-profile", "Work", "--write"]);
  assert.notEqual(r.code, 0);
  r = await runCli(["configure", "--default-profile", "bad\nname"]);
  assert.notEqual(r.code, 0);
  ok("bridge install & configure dry-run/write, managed protected_profiles, and symlink/newline rejection work");

  // 2. install / uninstall launcher ownership & fail-closed on foreign file
  const customBin = path.join(tmpDir, "local-bin");
  r = await runCli(["install", "--bin-dir", customBin]);
  assert.equal(r.code, 0, r.stderr);
  const launcherPath = path.join(customBin, "pw-chrome");
  assert.match(fs.readFileSync(launcherPath, "utf8"), /# pw-chrome-launcher-v1/);
  r = await runCli(["install", "--bin-dir", customBin]);
  assert.match(r.stdout, /unchanged:/);
  r = await runCli(["uninstall", "--bin-dir", customBin]);
  assert.equal(r.code, 0);
  assert.ok(!fs.existsSync(launcherPath));

  fs.writeFileSync(launcherPath, "#!/bin/sh\n# foreign-tool\n", { mode: 0o755 });
  r = await runCli(["install", "--bin-dir", customBin]);
  assert.notEqual(r.code, 0);
  r = await runCli(["uninstall", "--bin-dir", customBin]);
  assert.notEqual(r.code, 0);
  fs.unlinkSync(launcherPath);
  r = await runCli(["install", "--bin-dir", customBin]);
  assert.equal(r.code, 0);
  ok("install/uninstall manages owned launcher and fails closed on foreign files");

  // 3. Spin up live in-process BridgeServer for Work (Profile 1)
  let workHarness = null;
  workServer = new BridgeServer({
    sendExtensionMessage: (msg) => void workHarness.handleFromHost(msg),
    stateDir,
    browser: "chrome",
    userDataDir,
  });
  workHarness = createFakeBridgeHarness(workServer, [
    {
      tabId: 701,
      windowId: 1,
      windowIndex: 0,
      active: true,
      title: "GitHub PR #7",
      url: "https://github.com/org/repo/pull/7?token=secret",
      discarded: false,
      groupId: null,
      groupTitle: "",
      groupColor: "",
    },
    {
      tabId: 702,
      windowId: 1,
      windowIndex: 1,
      active: false,
      title: "RocketMQ Console",
      url: "https://mq.internal.test/topics?k=v",
      discarded: true,
      groupId: null,
      groupTitle: "",
      groupColor: "",
    },
  ]);
  await workServer.handleExtensionMessage({
    type: "hello",
    extVersion: "0.1.0",
    instanceId: "inst-work-001",
    binding: { profileDir: "Profile 1", profileName: "Work" },
    paused: false,
  });

  // 4. profiles & doctor report readiness cleanly (supporting both dev & CWS extension detection + non-ASCII names)
  r = await runCli(["profiles", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const profJson = JSON.parse(r.stdout);
  const workProf = profJson.find((p) => p.dir === "Profile 1");
  const zhProf = profJson.find((p) => p.dir === "Profile 2");
  assert.equal(workProf.bridge_online, true);
  assert.equal(zhProf.bridge_installed, true, "CWS extension dir must be recognized as bridge_installed");
  assert.equal(zhProf.session, "profile-2");

  r = await runCli(["doctor", "--json", "--bin-dir", customBin]);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.readiness, "READY");
  assert.equal(doc.launcher.state, "owned");
  assert.equal(doc.native_bridge.online_count, 1);
  assert.equal(doc.ttl_defaults_ms.temp_group, 900000);
  assert.equal(doc.ttl_defaults_ms.keep_open, 1800000);
  assert.equal("active_agent_hook" in doc, false, "doctor must no longer report Stop hooks");
  ok("profiles & doctor report v3 bridge readiness and extension TTL defaults (no Stop hook)");

  // 5. Protected guardrail, tabs default-profile ergonomics, tab ops, existing-tab single-tab proxy & --close-tabs refusal
  r = await runCli(["tabs", "Default"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /protected profile/i);

  clearCliLogs();
  r = await runCli(["tabs", "--json"]); // resolves @default = Work automatically!
  assert.equal(r.code, 0, r.stderr);
  const listed = JSON.parse(r.stdout);
  assert.equal(listed.total, 2);
  assert.equal(listed.tabs[0].url, "https://github.com/org/repo/pull/7");
  assert.equal(readCliLogs().length, 0, "tabs must not invoke playwright-cli");

  r = await runCli(["tab-new", "https://new.example.test/?x=1", "--profile", "Work", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const newTid = JSON.parse(r.stdout).tabId;
  r = await runCli(["tab-focus", String(newTid), "--profile", "Work", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(["tab-close", String(newTid), "--profile", "Work", "--json"]);
  assert.equal(r.code, 0, r.stderr);

  // Existing-tab attach via --tab-match refuses --close-on-stop & --close-tabs
  r = await runCli(["run", "Work", "--tab-match=GitHub PR #7", "--close-on-stop", "snapshot"]);
  assert.notEqual(r.code, 0);

  // Restricted chrome:// tab fails fast in /proxy-url without spawning playwright-cli attach!
  const restrictedCreated = JSON.parse(
    (await runCli(["tab-new", "chrome://settings/", "--profile", "Work", "--json"])).stdout
  );
  clearCliLogs();
  r = await runCli(["run", "Work", `--tab-match=chrome://settings/`, "eval", "1"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /restricted browser page/i);
  assert.equal(readCliLogs().length, 0, "restricted page must fail fast in /proxy-url before invoking playwright-cli");
  await runCli(["tab-close", String(restrictedCreated.tabId), "--profile", "Work", "--json"]);

  clearCliLogs();
  r = await runCli(["run", "@default", "--tab-match=GitHub PR #7", "--label=单Tab静默接管测试", "eval", "document.title"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  });
  assert.equal(r.code, 0, r.stderr);
  const tabAttach = readCliLogs().find((l) => l.args.includes("attach"));
  assert.ok(tabAttach);
  const cdpArg = tabAttach.args.find((a) => a.startsWith("--cdp="));
  assert.match(cdpArg, /^--cdp=ws:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]{64}$/, "existing-tab --cdp must use opaque capability URL");
  const tabGrant = workServer._lookupGrant(cdpArg.split("/cdp/")[1]);
  assert.equal(tabGrant?.tabId, 701);
  assert.equal(tabGrant?.mode, "existing-tab");
  assert.equal(tabGrant?.tabGroup, false);
  assert.equal(tabGrant?.closeOnDisconnect, false);
  assert.ok(tabAttach.args.includes("--idle-timeout=1800000"), "existing-tab defaults to 30m idle detach");

  // Subsequent run on same existing tab WITHOUT --label must preserve initial label (via both --tab fast-path and --tab-match)!
  const evBeforeExistingWarm = workHarness.events.length;
  r = await runCli(["run", "@default", "--tab=701", "snapshot"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(workHarness.events.length, evBeforeExistingWarm, "warm --tab=<tabId> without --label must hit fast-path");
  r = await runCli(["run", "@default", "--tab-match=GitHub PR #7", "snapshot"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  });
  assert.equal(r.code, 0, r.stderr);
  const existingSessions = JSON.parse((await runCli(["sessions", "--json"])).stdout).sessions;
  const exRec = existingSessions.find((s) => s.tabId === 701 || (s.tabIds || []).includes(701));
  assert.equal(exRec?.label, "单Tab静默接管测试", "existing-tab label must survive subsequent commands without --label");

  const epTab = JSON.parse((await runCli(["endpoint", "Work", "--tab=701", "--json"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  })).stdout);
  assert.equal(epTab.mode, "existing-tab");
  assert.equal(epTab.target.tabId, 701);

  // Querying the same live existing-tab session by --session alone must still report mode="existing-tab".
  const epTabBySession = JSON.parse((await runCli(["endpoint", "Work", `--session=${epTab.session}`, "--json"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  })).stdout);
  assert.equal(epTabBySession.mode, "existing-tab");

  r = await runCli(["detach", "Work", `--session=${epTab.session}`, "--close-tabs"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /refusing --close-tabs/i);

  r = await runCli(["detach", "Work", `--session=${epTab.session}`], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(workHarness.tabs.has(701), "existing user tab must never be closed on detach");
  ok("protected guardrail, default-profile tabs, single-tab existing attach, endpoint, and --close-tabs refusal work");

  // 6. Temporary Session Tab Group provenance, --label/--ttl, optimistic fast-path, sessions list, and live-bridge detach/cleanup (zero disk conversations/, zero Stop hook nag)
  clearCliLogs();
  r = await runCli(
    ["run", "@default", "--session=work-task", "--label=Check PR", "--ttl=20m", "goto", "https://a.test"],
    {
      env: {
        ANTIGRAVITY_CONVERSATION_ID: "convA111",
        ANTIGRAVITY_ROOT_CONVERSATION_ID: "convRoot000",
      },
    }
  );
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /RAN:work-task:goto https:\/\/a\.test/);
  assert.doesNotMatch(r.stderr, /Stop hook not configured/i, "must never nag about Stop hooks");
  assert.equal(fs.existsSync(path.join(stateDir, "conversations")), false, "must not write legacy disk conversations/");
  const sessAttach = readCliLogs().find((l) => l.args.includes("attach"));
  const sessCdpArg = sessAttach.args.find((a) => a.startsWith("--cdp="));
  assert.match(sessCdpArg, /^--cdp=ws:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]{64}$/, "temp-group --cdp must use opaque capability URL");
  const sessGrant = workServer._lookupGrant(sessCdpArg.split("/cdp/")[1]);
  assert.equal(sessGrant?.mode, "temp-group");
  assert.equal(sessGrant?.closeOnDisconnect, true);
  assert.ok(sessAttach.args.includes("--idle-timeout=1200000"), "--ttl=20m must map to 1200000ms");

  // Verify provenance reached extension via session.upsert & is visible via `pw-chrome sessions --json`
  const sessOut = JSON.parse((await runCli(["sessions", "--json"])).stdout);
  const workSess = sessOut.sessions.find((s) => s.session === "work-task");
  assert.ok(workSess, "sessions must list live temp-group session");
  assert.equal(workSess.agent, "antigravity");
  assert.equal(workSess.subagent, true);
  assert.equal(workSess.conversationId, "convA111");
  assert.equal(workSess.label, "Check PR");
  assert.equal(workSess.mode, "temp-group");
  assert.equal(workSess.ttlMs, 1200000);

  // Warm optimistic hit: 1 playwright-cli call, zero extra bridge RPC!
  clearCliLogs();
  const evBefore = workHarness.events.length;
  r = await runCli(["run", "@default", "--session=work-task", "snapshot"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convA111" },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readCliLogs().length, 1, "warm optimistic run must invoke playwright-cli once");
  assert.equal(workHarness.events.length, evBefore, "warm optimistic run must skip bridge RPC");

  // Second session with --foreground (keep-open, 30m default TTL)
  r = await runCli(["run", "Work", "--session=keep-me", "--foreground", "goto", "https://b.test"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convA111" },
  });
  assert.equal(r.code, 0, r.stderr);
  const keepSess = workHarness.sessions.get("keep-me");
  assert.equal(keepSess.mode, "keep-open");
  assert.equal(keepSess.ttlMs, 1800000);

  // `pw-chrome endpoint --json` on an existing keep-open session (without repeating --keep-open) must report live mode="keep-open"!
  r = await runCli(["endpoint", "Work", "--session=keep-me", "--json"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convA111" },
  });
  assert.equal(r.code, 0, r.stderr);
  const epKeep = JSON.parse(r.stdout);
  assert.equal(epKeep.mode, "keep-open", "endpoint --json must report live keep-open mode when reusing an existing session");

  // Third session attached as temp-group, then flipped to Keep Open in Popup (simulated via harness):
  // `pw-chrome endpoint --json` and `pw-chrome detach` without --close-tabs MUST respect Popup's Keep decision!
  r = await runCli(["run", "Work", "--session=popup-kept", "goto", "https://kept.test"], {
    env: { CODEX_THREAD_ID: "codex-thr-1" },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /Stop hook not configured/i);
  workHarness.sessions.get("popup-kept").closeOnDisconnect = false;
  workHarness.sessions.get("popup-kept").mode = "keep-open";
  r = await runCli(["endpoint", "Work", "--session=popup-kept", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).mode, "keep-open", "endpoint --json must reflect Popup Keep flip");
  workHarness.events.length = 0;
  r = await runCli(["detach", "Work", "--session=popup-kept"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(
    workHarness.events.some((e) => e.method === "session.orphanGroup" && e.params.session === "popup-kept"),
    "detach must honor Popup Keep (closeOnDisconnect=false) and orphan group instead of closing"
  );

  // Conversation-scoped cleanup queries live bridges directly: closes work-task, orphans keep-me!
  workHarness.events.length = 0;
  r = await runCli(["cleanup", "--conversation=convA111"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(
    workHarness.events.some((e) => e.method === "session.closeTabs" && e.params.session === "work-task"),
    "cleanup must close temp-group session"
  );
  assert.ok(
    workHarness.events.some((e) => e.method === "session.orphanGroup" && e.params.session === "keep-me"),
    "cleanup must orphan keep-open session (preserving tabs)"
  );
  ok("provenance (--label/--ttl/subagent), sessions listing, Popup Keep precedence, and live-bridge cleanup work cleanly");

  // 7. Hidden backwards-compatible stop-hook no-op (never errors on older configs, never closes tabs)
  {
    r = await runCli(["run", "Work", "--session=untouched-by-hook", "goto", "https://stay.test"], {
      env: { ANTIGRAVITY_CONVERSATION_ID: "convHookLegacy" },
    });
    assert.equal(r.code, 0, r.stderr);
    workHarness.events.length = 0;

    r = await runCli(["stop-hook"], {
      stdin: JSON.stringify({ conversationId: "convHookLegacy", fullyIdle: true }),
    });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), '{"decision":"allow"}');
    assert.equal(workHarness.events.length, 0, "legacy stop-hook no-op must not touch sessions");

    r = await runCli(["stop-hook"], {
      stdin: JSON.stringify({ session_id: "claude-none", hook_event_name: "Stop" }),
    });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), "{}");

    // Clean up untouched-by-hook cleanly via explicit detach
    r = await runCli(["detach", "Work", "--session=untouched-by-hook", "--close-tabs"]);
    assert.equal(r.code, 0, r.stderr);
    ok("hidden legacy stop-hook no-op stays compatible without closing tabs or nagging");
  }

  // 8. On-demand auto-launch for installed-but-closed Profile 2 (测试账号) + --no-launch refusal
  r = await runCli(["tabs", "Profile 2", "--no-launch"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /no Chrome window is open/i);

  // Trigger auto-launch in background while spinning up Profile 2's BridgeServer 350ms later!
  let zhHarness = null;
  zhServer = new BridgeServer({
    sendExtensionMessage: (msg) => void zhHarness.handleFromHost(msg),
    stateDir,
    browser: "chrome",
    userDataDir,
  });
  zhHarness = createFakeBridgeHarness(zhServer, [
    { tabId: 801, windowId: 2, windowIndex: 0, active: true, title: "Auto-Launched Tab", url: "https://zh.test/", discarded: false, groupId: null, groupTitle: "", groupColor: "" },
  ]);
  const tabsPromise = runCli(["tabs", "Profile 2", "--json"]);
  await new Promise((r) => setTimeout(r, 350));
  await zhServer.handleExtensionMessage({
    type: "hello",
    extVersion: "0.1.0",
    instanceId: "inst-zh-002",
    binding: { profileDir: "Profile 2", profileName: "测试账号" },
    paused: false,
  });
  r = await tabsPromise;
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /launched '测试账号' \(Profile 2\) and connected bridge/);
  const zhTabs = JSON.parse(r.stdout);
  assert.equal(zhTabs.tabs[0].tabId, 801);
  const launchedArgs = JSON.parse(fs.readFileSync(launchLogFile, "utf8").trim());
  assert.ok(launchedArgs.includes("--profile-directory=Profile 2"));
  ok("on-demand profile auto-launch connects installed closed profile & respects --no-launch");

  // Verify --help documents --color and invalid --color fails fast
  r = await runCli(["--help"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /--color COLOR/);
  r = await runCli(["tabs", "--help"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /usage: pw-chrome tabs/);
  r = await runCli(["run", "Work", "--color=neon", "snapshot"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /invalid --color/i);

  // 9. Unit 4 CLI refactor regressions: positional-after-flag, flag-order independence,
  //    no double-execution on already-open errors, Popup +15m preservation, batch cleanup safety,
  //    detach protected guard, and doctor NOT_READY when all bridges are protected.
  {
    // Positional profile after flags works cleanly; foreign flags fail fast
    r = await runCli(["tabs", "--json", "Work"]);
    assert.equal(r.code, 0, r.stderr);
    const tabsAfterFlag = JSON.parse(r.stdout);
    assert.equal(tabsAfterFlag.total, workHarness.tabs.size);
    assert.ok(tabsAfterFlag.tabs.some((t) => t.tabId === 701));

    r = await runCli(["sessions", "--json", "Work"]);
    assert.equal(r.code, 0, r.stderr);

    r = await runCli(["tabs", "--close-tabs", "Work"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /unknown option/i);

    // --foreground followed by --background must NOT leave keepOpen stuck on true
    r = await runCli(["run", "Work", "--session=fg-then-bg", "--foreground", "--background", "goto", "https://order.test"]);
    assert.equal(r.code, 0, r.stderr);
    const fgBgRec = workHarness.sessions.get("fg-then-bg");
    assert.equal(fgBgRec.mode, "temp-group", "--foreground --background must resolve to temp-group");
    assert.equal(fgBgRec.closeOnDisconnect, true);
    assert.equal(fgBgRec.ttlMs, 900000);

    // Already-open session error containing "is not open" must NOT execute command twice
    clearCliLogs();
    r = await runCli(["run", "Work", "--session=fg-then-bg", "fail-with-not-open"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Page error: WebSocket is not open/);
    const failCalls = readCliLogs().filter((l) => l.args.includes("fail-with-not-open"));
    assert.equal(failCalls.length, 1, "open session command error must execute once (never re-executed)");

    // Positional profile after flag on detach (--keep-open Work)
    workHarness.events.length = 0;
    r = await runCli(["detach", "--keep-open", "Work", "--session=fg-then-bg"]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(
      workHarness.events.some((e) => e.method === "session.orphanGroup" && e.params.session === "fg-then-bg"),
      "detach --keep-open Work must parse both flag and positional profile"
    );

    // Popup +15m (userExtendedUntil > now) must be preserved by detach and cleanup without --close-tabs,
    // while explicit cleanup --close-tabs overrides +15m and still preserves existing-tab sessions without aborting!
    r = await runCli(["run", "Work", "--session=ext-keep", "goto", "https://ext.test"], {
      env: { ANTIGRAVITY_CONVERSATION_ID: "convExt1" },
    });
    assert.equal(r.code, 0, r.stderr);
    r = await runCli(["run", "Work", "--tab=701", "snapshot"], {
      env: { ANTIGRAVITY_CONVERSATION_ID: "convExt1" },
    });
    assert.equal(r.code, 0, r.stderr);
    workHarness.sessions.get("ext-keep").userExtendedUntil = Date.now() + 900_000;

    workHarness.events.length = 0;
    r = await runCli(["detach", "Work", "--session=ext-keep"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      workHarness.events.some((e) => e.method === "session.closeTabs" || e.method === "session.orphanGroup"),
      false,
      "detach without --close-tabs must preserve Popup +15m extended session tabs"
    );

    workHarness.events.length = 0;
    r = await runCli(["cleanup", "--conversation=convExt1"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      workHarness.events.some((e) => e.method === "session.closeTabs" && e.params.session === "ext-keep"),
      false,
      "cleanup without --close-tabs must preserve Popup +15m extended session tabs"
    );

    workHarness.events.length = 0;
    r = await runCli(["cleanup", "--conversation=convExt1", "--close-tabs"]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(
      workHarness.events.some((e) => e.method === "session.closeTabs" && e.params.session === "ext-keep"),
      "cleanup --close-tabs must close temp-group session even if extended"
    );
    assert.ok(workHarness.tabs.has(701), "batch cleanup --close-tabs must never close existing user tab");

    // detach refuses protected profile without --allow-protected
    r = await runCli(["detach", "Default", "--session=any-sess"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /protected profile/i);

    // doctor reports NOT_READY when every installed/online profile is protected
    r = await runCli(["doctor", "--json", "--bin-dir", customBin], {
      env: { PW_CHROME_PROTECTED_PROFILES: "Default,Profile 1,Profile 2" },
    });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).readiness, "NOT_READY");

    ok("CLI positional-after-flag, flag-order, no double-exec, Popup +15m, protected detach, and doctor readiness work");
  }

  // 10. Phase 2 Live Session Verbs: handoff (incl. focused accuracy), keep, extend, detach --deliverable (cross-cwd & --close-tabs refusal)
  {
    const subCwd = path.join(tmpDir, "sub-workspace");
    fs.mkdirSync(subCwd, { recursive: true });

    // Create a live temp-group session from subCwd
    r = await runCli(["run", "Work", "--session=verb-sess", "goto", "https://verbs.test"], { cwd: subCwd });
    assert.equal(r.code, 0, r.stderr);

    // handoff -> keep-open & foreground & focuses tab
    r = await runCli(["handoff", "Work", "--session=verb-sess", "--label=For User", "--ttl=45m", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const ho = JSON.parse(r.stdout);
    assert.equal(ho.ok, true);
    assert.equal(ho.mode, "keep-open");
    assert.equal(ho.focused, true);
    assert.ok(Number.isFinite(ho.focused_tab_id));
    assert.equal(ho.label, "For User");
    assert.equal(ho.ttl_ms, 2700000);

    // handoff when session has NO open tabs -> focused MUST be false (never hardcoded true!)
    workHarness.sessions.set("ghost-sess", {
      session: "ghost-sess",
      mode: "temp-group",
      closeOnDisconnect: true,
      tabIds: [],
      ttlMs: 900000,
    });
    r = await runCli(["handoff", "Work", "--session=ghost-sess", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const hoGhost = JSON.parse(r.stdout);
    assert.equal(hoGhost.focused, false, "handoff --json must report focused: false when focusedTabId is null");
    assert.equal(hoGhost.focused_tab_id, null);
    workHarness.sessions.delete("ghost-sess");

    // Missing session errors cleanly on handoff / keep / extend
    for (const verb of ["handoff", "keep", "extend"]) {
      r = await runCli([verb, "Work", "--session=does-not-exist"]);
      assert.notEqual(r.code, 0, `${verb} must error on missing live session`);
      assert.match(r.stderr, /not found/i);
    }

    // keep -> promotes temp-group to keep-open with optional TTL
    r = await runCli(["run", "Work", "--session=keep-verb", "goto", "https://keep-verb.test"]);
    assert.equal(r.code, 0, r.stderr);
    r = await runCli(["keep", "Work", "--session=keep-verb", "--ttl=2h", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const kp = JSON.parse(r.stdout);
    assert.equal(kp.ok, true);
    assert.equal(kp.mode, "keep-open");
    assert.equal(kp.ttl_ms, 7200000);

    // extend -> default 15m, custom --by=30m, and --by=0 refusal
    r = await runCli(["extend", "Work", "--session=keep-verb", "--by=0"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /greater than 0/i);

    r = await runCli(["extend", "Work", "--session=keep-verb", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const exDef = JSON.parse(r.stdout);
    assert.equal(exDef.delta_ms, 900000);
    assert.ok(exDef.user_extended_until > Date.now());

    r = await runCli(["extend", "Work", "--session=keep-verb", "--by=30m", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).delta_ms, 1800000);

    // detach --deliverable forbids --close-tabs / --close-on-stop
    r = await runCli(["detach", "Work", "--session=verb-sess", "--deliverable", "--close-tabs"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /cannot combine --deliverable/i);

    // Cross-cwd detach --deliverable from tmpDir tears down daemon started in subCwd, calls /session-deliverable BEFORE detach, and leaves tab open & ungrouped!
    const verbTabId = workHarness.sessions.get("verb-sess").tabIds[0];
    clearCliLogs();
    workHarness.events.length = 0;
    r = await runCli(["detach", "Work", "--session=verb-sess", "--deliverable"], { cwd: tmpDir });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(workHarness.events.some((e) => e.method === "session.deliverable" && e.params.session === "verb-sess"));
    assert.ok(workHarness.tabs.has(verbTabId), "deliverable tab must remain open");
    assert.equal(workHarness.tabs.get(verbTabId).groupId, null, "deliverable tab must be ungrouped");
    const stAfterDeliver = JSON.parse(fs.readFileSync(cliStateFile, "utf8"));
    assert.equal(Boolean(stAfterDeliver.open["verb-sess"]), false, "cross-cwd playwright-cli daemon must be detached");

    await runCli(["detach", "Work", "--session=keep-verb", "--close-tabs"]);
    ok("Phase 2 live session verbs (handoff, keep, extend, cross-cwd detach --deliverable) work cleanly");
  }

  // 11. Phase 2 --resume (default keep-open, --close-on-stop override, --tab exclusion, safe rollback, ambiguous 409) & atomic tab-new --session
  {
    // Mutual exclusion with --tab / --tab-match
    r = await runCli(["run", "Work", "--tab=701", "--resume", "snapshot"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /cannot combine --resume with --tab/i);

    // Seed a free grey group with 2 tabs for resume
    const resTab1 = { tabId: 881, windowId: 1, windowIndex: 5, active: false, title: "Resumed 1", url: "https://res.test/1", discarded: false, groupId: 88, groupTitle: "resume-cli", groupColor: "grey" };
    const resTab2 = { tabId: 882, windowId: 1, windowIndex: 6, active: false, title: "Resumed 2", url: "https://res.test/2", discarded: false, groupId: 88, groupTitle: "resume-cli", groupColor: "grey" };
    workHarness.tabs.set(881, resTab1);
    workHarness.tabs.set(882, resTab2);
    workHarness.greyGroups.push({ groupId: 88, title: "resume-cli", tabIds: [881, 882], color: "grey" });

    // Failed playwright-cli attach on resumed session MUST roll back with closeTabs: false (preserving user tabs!)
    workHarness.events.length = 0;
    r = await runCli(["endpoint", "Work", "--session=resume-cli", "--resume", "--json"], {
      env: { PW_FAKE_ATTACH_FAIL: "1" },
    });
    assert.notEqual(r.code, 0);
    assert.ok(workHarness.tabs.has(881) && workHarness.tabs.has(882), "failed attach on resumed grey group must NEVER close resumed tabs");
    assert.ok(
      workHarness.events.some((e) => e.method === "session.orphanGroup" && e.params.session === "resume-cli"),
      "failed attach rollback on resumed session must orphan (closeTabs: false) instead of closeTabs"
    );

    // Successful endpoint --resume defaults to keep-open (does NOT convert resumed grey group into temp-group!)
    r = await runCli(["endpoint", "Work", "--session=resume-cli", "--resume", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const epRes = JSON.parse(r.stdout);
    assert.equal(epRes.resumed, true);
    assert.equal(epRes.mode, "keep-open", "--resume without --close-on-stop must stay keep-open");
    assert.equal(workHarness.sessions.get("resume-cli")?.closeOnDisconnect, false);
    await runCli(["detach", "Work", "--session=resume-cli"]);

    // Ambiguous (>1 matching grey groups) fails fast with 409 without calling playwright-cli attach!
    workHarness.greyGroups.push({ groupId: 91, title: "ambig-cli", tabIds: [881], color: "grey" });
    workHarness.greyGroups.push({ groupId: 92, title: "ambig-cli", tabIds: [882], color: "grey" });
    clearCliLogs();
    r = await runCli(["run", "Work", "--session=ambig-cli", "--resume", "snapshot"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /ambiguous grey tab groups/i);
    assert.equal(readCliLogs().filter((l) => l.args.includes("attach")).length, 0, "ambiguous resume must fail before playwright-cli attach");

    // Atomic tab-new --session defaults to keep-open (closeOnDisconnect: false) vs --close-on-stop (temp-group)
    r = await runCli(["tab-new", "https://atomic.test/keep", "--profile", "Work", "--session=tn-keep", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).mode, "keep-open");
    assert.equal(workHarness.sessions.get("tn-keep")?.mode, "keep-open");
    assert.equal(workHarness.sessions.get("tn-keep")?.closeOnDisconnect, false);

    r = await runCli(["tab-new", "https://atomic.test/temp", "--profile", "Work", "--session=tn-temp", "--close-on-stop", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).mode, "temp-group");
    assert.equal(workHarness.sessions.get("tn-temp")?.mode, "temp-group");
    assert.equal(workHarness.sessions.get("tn-temp")?.closeOnDisconnect, true);

    ok("Phase 2 --resume (keep-open default, safe rollback, ambiguous 409) and atomic tab-new --session work");
  }

  // 12. Multi-browser CLI isolation (chrome vs msedge Profile 1), --all-browsers, win32 .cmd launcher, attachLockKey, and doctor version_skew/downloads_permission
  {
    // Spin up msedge BridgeServer with identical "Profile 1" (Work) in separate edgeUserDataDir
    const edgeUserDataDir = path.join(tmpDir, "edge-data");
    fs.mkdirSync(path.join(edgeUserDataDir, "Profile 1"), { recursive: true });
    fs.writeFileSync(
      path.join(edgeUserDataDir, "Local State"),
      JSON.stringify({ profile: { info_cache: { "Profile 1": { name: "Work" } } } })
    );
    fs.writeFileSync(
      path.join(edgeUserDataDir, "Profile 1", "Preferences"),
      JSON.stringify({ extensions: { settings: { [BRIDGE_EXT_ID]: { state: 1, location: 4 } } } })
    );
    let edgeHarness = null;
    edgeServer = new BridgeServer({
      sendExtensionMessage: (msg) => void edgeHarness.handleFromHost(msg),
      stateDir,
      browser: "msedge",
      userDataDir: edgeUserDataDir,
    });
    edgeHarness = createFakeBridgeHarness(edgeServer, [
      { tabId: 3333, windowId: 1, windowIndex: 0, active: true, title: "Edge Exclusive Tab", url: "https://edge.exclusive.test/", discarded: false, groupId: null, groupTitle: "", groupColor: "" },
    ]);
    await edgeServer.handleExtensionMessage({
      type: "hello",
      extVersion: "0.5.0",
      instanceId: "inst-edge-work-1",
      binding: { profileDir: "Profile 1", profileName: "Work" },
      downloadsPermission: true,
      paused: false,
    });

    // Edge CLI sees ONLY Edge's tab 3333; Chrome CLI sees ONLY Chrome's tabs (never 3333)!
    r = await runCli(["tabs", "Work", "--browser=msedge", `--user-data-dir=${edgeUserDataDir}`, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const edgeTabs = JSON.parse(r.stdout);
    assert.equal(edgeTabs.total, 1);
    assert.equal(edgeTabs.tabs[0].tabId, 3333);

    r = await runCli(["tabs", "Work", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).tabs.some((t) => t.tabId === 3333), false, "Chrome tabs must not leak Edge Profile 1");

    // bridge install --all-browsers refuses combining with --browser, and --json returns { installed, skipped }
    r = await runCli(["bridge", "install", "--all-browsers", "--browser=chrome"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /cannot combine --all-browsers with --browser/i);

    r = await runCli(["bridge", "install", "--all-browsers", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const allBr = JSON.parse(r.stdout);
    assert.ok(Array.isArray(allBr.installed) && Array.isArray(allBr.skipped));
    assert.equal(allBr.installed.length + allBr.skipped.length, 13);

    // Windows .cmd launcher installLauncher / uninstallLauncher + foreign fail-closed
    const winBinDir = path.join(tmpDir, "win-bin");
    const winIns = installLauncher({ binDir: winBinDir, cliPath: PW_CHROME, platform: "win32" });
    assert.ok(winIns.target.endsWith("pw-chrome.cmd"));
    assert.equal(winIns.status, "installed");
    const cmdBody = fs.readFileSync(winIns.target, "utf8");
    assert.ok(cmdBody.startsWith("@echo off\r\nrem pw-chrome-launcher-v1\r\n"));
    assert.equal(installLauncher({ binDir: winBinDir, cliPath: PW_CHROME, platform: "win32" }).status, "unchanged");
    assert.equal(uninstallLauncher({ binDir: winBinDir, cliPath: PW_CHROME, platform: "win32" }).status, "removed");
    assert.equal(fs.existsSync(winIns.target), false);
    fs.writeFileSync(winIns.target, "@echo off\r\nrem foreign\r\n");
    assert.throws(() => installLauncher({ binDir: winBinDir, cliPath: PW_CHROME, platform: "win32" }), /refusing to overwrite foreign/i);
    assert.throws(() => uninstallLauncher({ binDir: winBinDir, cliPath: PW_CHROME, platform: "win32" }), /refusing to remove foreign/i);

    // attachLockKey is cwd-independent and browser-scoped
    const k1 = attachLockKey({ browser: "chrome", profileDir: "Profile 1", session: "work-task" });
    const k2 = attachLockKey({ browser: "chrome", profileDir: "Profile 1", session: "work-task" });
    const kEdge = attachLockKey({ browser: "msedge", profileDir: "Profile 1", session: "work-task" });
    assert.equal(k1, k2);
    assert.notEqual(k1, kEdge);

    // doctor reports version_skew (workServer sent extVersion 0.1.0 vs expected 0.5.0) and downloads_permission!
    r = await runCli(["doctor", "--json", "--bin-dir", customBin]);
    assert.equal(r.code, 0, r.stderr);
    const docSkew = JSON.parse(r.stdout);
    const workEntry = docSkew.native_bridge.online.find((b) => b.profile_dir === "Profile 1");
    assert.equal(workEntry?.ext_version, "0.1.0");
    assert.equal(workEntry?.version_skew, true);
    assert.equal(workEntry?.downloads_permission, false);
    assert.ok(
      docSkew.diagnostics.some((d) => d.startsWith("version_skew:") && d.includes("chrome://extensions/")),
      "doctor must emit actionable version_skew diagnostic"
    );

    // Edge doctor (extVersion 0.5.0 matches manifest, downloadsPermission: true) reports zero version_skew & precise downloads!
    r = await runCli(["doctor", "--json", "--browser=msedge", `--user-data-dir=${edgeUserDataDir}`, "--bin-dir", customBin]);
    assert.equal(r.code, 0, r.stderr);
    const docEdge = JSON.parse(r.stdout);
    const edgeEntry = docEdge.native_bridge.online.find((b) => b.profile_dir === "Profile 1");
    assert.equal(edgeEntry?.version_skew, false);
    assert.equal(edgeEntry?.downloads_permission, true);
    assert.equal(docEdge.diagnostics.some((d) => d.startsWith("version_skew:")), false);

    ok("multi-browser isolation, --all-browsers, win32 .cmd launcher, attachLockKey, and doctor version_skew/downloads_permission work");
  }

  // 13. Phase 3 Domain Policy Config Precedence, configure --deny-domains/--allow-domains, Guardrails (403/409/warm fast-path bypass), and --follow-popups
  {
    // Unit check: resolveEffectiveDomainPolicy unions global + profile_policies + CLI deny, narrows/overrides allow
    const pol1 = resolveEffectiveDomainPolicy(
      {
        deniedDomains: ["*.global-deny.test"],
        allowedDomains: ["*.global-allow.test"],
        profilePolicies: {
          Work: { denied_domains: ["prof-deny.test"], allowed_domains: ["*.prof-allow.test"] },
          Other: { denied_domains: ["ignored.test"] },
        },
      },
      { dir: "Profile 1", name: "Work" },
      { denyDomains: ["cli-deny.test"], allowDomains: ["exact.allow.test"] }
    );
    assert.deepEqual(pol1.deniedDomains, ["*.global-deny.test", "prof-deny.test", "cli-deny.test"]);
    assert.deepEqual(pol1.allowedDomains, ["exact.allow.test"]);

    // configure --deny-domains / --allow-domains (repeated + empty clear)
    const polCfgPath = path.join(tmpDir, "pol-config.json");
    r = await runCli([
      "configure",
      "--config",
      polCfgPath,
      "--deny-domains",
      "*.bank.com,mail.internal",
      "--deny-domain",
      "pay.test",
      "--allow-domains",
      "*.example.test",
      "--write",
    ]);
    assert.equal(r.code, 0, r.stderr);
    let polCfg = JSON.parse(fs.readFileSync(polCfgPath, "utf8"));
    assert.deepEqual(polCfg.denied_domains, ["*.bank.com", "mail.internal", "pay.test"]);
    assert.deepEqual(polCfg.allowed_domains, ["*.example.test"]);

    r = await runCli(["configure", "--config", polCfgPath, "--deny-domains", "", "--write"]);
    assert.equal(r.code, 0, r.stderr);
    polCfg = JSON.parse(fs.readFileSync(polCfgPath, "utf8"));
    assert.deepEqual(polCfg.denied_domains, []);

    // Guardrail enforcement on tab-new: 403 DOMAIN_BLOCKED & TARGET_MISMATCH
    r = await runCli(["tab-new", "https://sub.bank.com/pay", "--profile", "Work", "--deny-domain", "*.bank.com"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /denied domain rule/i);

    r = await runCli(["tab-new", "https://wrong.test/a", "--profile", "Work", "--expect-origin", "https://good.test"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /TARGET_MISMATCH/i);

    // Warm run --expect-origin MUST bypass optimistic fast-path and fail WITHOUT invoking playwright-cli or mutating live policy!
    r = await runCli(["run", "Work", "--session=guard-warm", "goto", "https://github.com"]);
    assert.equal(r.code, 0, r.stderr);
    clearCliLogs();
    r = await runCli(["run", "Work", "--session=guard-warm", "--expect-origin=https://different.test", "--label=NeverApply", "snapshot"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /mismatch/i);
    assert.equal(readCliLogs().filter((l) => l.args.includes("snapshot")).length, 0, "mismatched warm run must NOT execute playwright-cli");
    assert.notEqual(workHarness.sessions.get("guard-warm")?.label, "NeverApply", "failed warm guard must NOT mutate live session policy");
    await runCli(["detach", "Work", "--session=guard-warm", "--close-tabs"]);

    // attach --tab=701 --follow-popups & warm run --no-follow-popups
    r = await runCli(["attach", "Work", "--tab=701", "--session=fp-tab-sess", "--follow-popups"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(workHarness.sessions.get("fp-tab-sess")?.followPopups, true);
    r = await runCli(["run", "Work", "--tab=701", "--session=fp-tab-sess", "--no-follow-popups", "snapshot"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(workHarness.sessions.get("fp-tab-sess")?.followPopups, false);
    await runCli(["detach", "Work", "--session=fp-tab-sess"]);

    ok("Phase 3 domain policy config precedence, configure flags, guardrails, warm bypass, and --follow-popups work");
  }

  // 14. Phase 3 Direct-CDP CLI (snapshot, text, screenshot, console, network, batch) + Ephemeral Session Preservation
  {
    r = await runCli(["tab-new", "https://docs.example.test/guide", "--profile", "Work", "--session=cdp-cli", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const cdpTabId = JSON.parse(r.stdout).tabId;

    // 1st snapshot -> full; 2nd snapshot -> diff (unchanged); session MUST remain live (ephemeral: true)!
    r = await runCli(["snapshot", "Work", "--session=cdp-cli", "--interactive", "--diff", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const sn1 = JSON.parse(r.stdout);
    assert.equal(sn1.mode, "full");
    assert.match(sn1.text, /Run Action/);
    assert.ok(workHarness.sessions.has("cdp-cli"), "ephemeral CLI snapshot must NOT delete/orphan standalone session");

    r = await runCli(["snapshot", "Work", "--session=cdp-cli", "--interactive", "--diff", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const sn2 = JSON.parse(r.stdout);
    assert.equal(sn2.mode, "diff");
    assert.equal(sn2.changedLines, 0);

    // text
    r = await runCli(["text", "Work", "--session=cdp-cli", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(JSON.parse(r.stdout).text, /Visible text/);

    // screenshot to file vs inline base64 JSON
    const shotFile = path.join(tmpDir, "cli-shot.jpg");
    r = await runCli(["screenshot", "Work", "--session=cdp-cli", "--jpeg", "--max-width=640", "--region=0,0,400,300", "--output", shotFile, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).path, shotFile);
    assert.equal(fs.readFileSync(shotFile, "utf8"), "FAKE_PNG_DATA");

    r = await runCli(["screenshot", "Work", "--session=cdp-cli", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(JSON.parse(r.stdout).base64.length > 0);

    // console & network telemetry with secret redaction
    await workServer.handleExtensionMessage({
      type: "cdp.event",
      tabId: cdpTabId,
      cdpSessionId: "",
      method: "Runtime.consoleAPICalled",
      params: { type: "error", args: [{ value: "CLI Console Boom" }], stackTrace: { callFrames: [{ url: "https://docs.example.test/a.js?token=CLI_CON_SEC", lineNumber: 3 }] } },
    });
    await workServer.handleExtensionMessage({
      type: "cdp.event",
      tabId: cdpTabId,
      cdpSessionId: "",
      method: "Network.requestWillBeSent",
      params: { requestId: "nr-1", type: "Fetch", request: { method: "GET", url: "https://docs.example.test/api?api_key=CLI_NET_SEC", headers: { Authorization: "Bearer CLI_BEARER" } } },
    });
    await workServer.handleExtensionMessage({
      type: "cdp.event",
      tabId: cdpTabId,
      cdpSessionId: "",
      method: "Network.responseReceived",
      params: { requestId: "nr-1", response: { status: 502, statusText: "Bad Gateway", headers: {} } },
    });

    r = await runCli(["console", "Work", "--session=cdp-cli", "--only-errors", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const conOut = JSON.parse(r.stdout);
    assert.equal(conOut.entries.length, 1);
    assert.doesNotMatch(conOut.entries[0].url, /CLI_CON_SEC/);

    r = await runCli(["network", "Work", "--session=cdp-cli", "--status-min=500", "--failed-only", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const netOut = JSON.parse(r.stdout);
    assert.equal(netOut.entries.length, 1);
    assert.doesNotMatch(netOut.entries[0].url, /CLI_NET_SEC/);
    assert.equal(netOut.entries[0].requestHeaders.Authorization, "REDACTED");

    // batch (--steps happy path + --file stop-on-first-error exit 1)
    r = await runCli(["batch", "Work", "--session=cdp-cli", "--steps", JSON.stringify([{ op: "click", selector: "#ok" }, { op: "snapshot", interactive: true }]), "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).completed, 2);

    const failBatchFile = path.join(tmpDir, "fail-batch.json");
    fs.writeFileSync(failBatchFile, JSON.stringify([{ op: "click", selector: "#missing" }, { op: "text" }]));
    r = await runCli(["batch", "Work", "--session=cdp-cli", "--file", failBatchFile, "--json"]);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stdout).ok, false);
    assert.equal(JSON.parse(r.stdout).completed, 0);

    await runCli(["detach", "Work", "--session=cdp-cli", "--close-tabs"]);
    ok("Phase 3 direct-CDP CLI commands (snapshot, text, screenshot, console, network, batch) preserve sessions and redact secrets");
  }

  // 15. Phase 3 `pw-chrome mcp` Pure Stdio JSON-RPC 2.0 Subprocess End-to-End (All 10 Tools + Image Block + Error Resilience)
  {
    const mcpChild = spawn(process.execPath, [PW_CHROME, "mcp"], {
      env: baseEnv,
      cwd: tmpDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let mcpStdout = "";
    let mcpStderr = "";
    mcpChild.stdout.setEncoding("utf8");
    mcpChild.stderr.setEncoding("utf8");
    mcpChild.stdout.on("data", (d) => (mcpStdout += d));
    mcpChild.stderr.on("data", (d) => (mcpStderr += d));

    const sendFrame = (obj) => mcpChild.stdin.write(JSON.stringify(obj) + "\n");
    sendFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    sendFrame({ jsonrpc: "2.0", method: "notifications/initialized" });
    sendFrame({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    sendFrame({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pw_chrome_profiles", arguments: {} } });
    sendFrame({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "pw_chrome_tabs", arguments: { profile: "Work" } } });
    // Call pw_chrome_open with handoff + label WITHOUT explicit session (verifies wantsSession fix!)
    sendFrame({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "pw_chrome_open", arguments: { profile: "Work", url: "https://mcp.example.test/page", handoff: true, label: "MCP Review" } } });
    sendFrame({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "pw_chrome_open", arguments: { profile: "Work", session: "mcp-sess", url: "https://mcp.example.test/s1", mode: "temp-group" } } });
    sendFrame({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "pw_chrome_snapshot", arguments: { profile: "Work", session: "mcp-sess", interactive: true, diff: true } } });
    // Second snapshot on mcp-sess proves ephemeral WS close did NOT destroy temp-group session "mcp-sess"!
    sendFrame({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "pw_chrome_text", arguments: { profile: "Work", session: "mcp-sess" } } });
    sendFrame({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "pw_chrome_screenshot", arguments: { profile: "Work", session: "mcp-sess", format: "png" } } });
    sendFrame({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "pw_chrome_batch", arguments: { profile: "Work", session: "mcp-sess", steps: [{ op: "eval", expression: "1+1" }] } } });
    sendFrame({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "pw_chrome_console", arguments: { profile: "Work", session: "mcp-sess" } } });
    sendFrame({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "pw_chrome_network", arguments: { profile: "Work", session: "mcp-sess" } } });
    sendFrame({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "pw_chrome_session_control", arguments: { profile: "Work", action: "policy", session: "mcp-sess", label: "Updated" } } });
    sendFrame({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "pw_chrome_session_control", arguments: { profile: "Work", action: "extend", session: "mcp-sess", by: "10m" } } });
    sendFrame({ jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "pw_chrome_session_control", arguments: { profile: "Work", action: "close", session: "mcp-sess" } } });
    // Protected profile call returns isError: true without crashing MCP server
    sendFrame({ jsonrpc: "2.0", id: 16, method: "tools/call", params: { name: "pw_chrome_tabs", arguments: { profile: "Default" } } });
    sendFrame({ jsonrpc: "2.0", id: 17, method: "ping" });
    mcpChild.stdin.end();

    const mcpExit = await new Promise((resolve) => mcpChild.on("close", (code) => resolve(code ?? 1)));
    assert.equal(mcpExit, 0, `pw-chrome mcp exited ${mcpExit}: ${mcpStderr}`);

    const lines = mcpStdout.trim().split("\n");
    assert.equal(lines.length, 17, `expected 17 pure JSON-RPC replies, got ${lines.length}\nstdout=${mcpStdout}`);
    const byId = new Map(lines.map((l) => {
      const obj = JSON.parse(l);
      return [obj.id, obj];
    }));
    assert.equal(byId.get(1).result.serverInfo.name, "pw-chrome");
    assert.equal(byId.get(2).result.tools.length, 10);
    const openHandoffRes = JSON.parse(byId.get(5).result.content[0].text);
    assert.ok(openHandoffRes.session, "pw_chrome_open with handoff/label must create a tracked session");
    assert.equal(byId.get(7).result.isError, undefined);
    assert.equal(byId.get(8).result.isError, undefined, "temp-group session must survive ephemeral pw_chrome_snapshot");
    assert.equal(byId.get(9).result.content[0].type, "image", "inline screenshot must return image block");
    assert.equal(byId.get(9).result.content[0].mimeType, "image/png");
    assert.equal(byId.get(9).result.content[1].type, "text");
    assert.equal(JSON.parse(byId.get(10).result.content[0].text).ok, true);
    assert.equal(byId.get(11).result.isError, undefined);
    assert.equal(byId.get(12).result.isError, undefined);
    assert.equal(byId.get(13).result.isError, undefined);
    assert.equal(byId.get(14).result.isError, undefined);
    assert.equal(byId.get(15).result.isError, undefined);
    assert.equal(byId.get(16).result.isError, true, "protected profile must return MCP isError: true");
    assert.match(byId.get(16).result.content[0].text, /protected profile/i);
    assert.deepEqual(byId.get(17).result, {}, "MCP server must stay alive after tool error");

    ok("Phase 3 `pw-chrome mcp` pure JSON-RPC 2.0 stdio server handles all 10 tools, image blocks, ephemeral sessions, and errors cleanly");
  }

  console.log(`\nPASS: pw_chrome_test.mjs (${passed} test groups passed)`);
} finally {
  if (workServer) await workServer.close();
  if (zhServer) await zhServer.close();
  if (edgeServer) await edgeServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
