#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BRIDGE_CWS_EXT_ID, BRIDGE_EXT_ID, BridgeServer } from "../../skills/pw-chrome/scripts/native-host.mjs";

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
  const browsers = Object.keys(st.open).map((name) => ({ name, status: "open" }));
  const servers = Object.entries(st.open).map(([name, info]) => ({
    title: name,
    workspaceDir: info.cwd,
    endpoint: "/tmp/fake-pw-" + name + ".sock",
    playwrightLib: "/fake/playwright-core/index.js",
  }));
  process.stdout.write(JSON.stringify({ browsers, servers }) + "\\n");
  process.exit(0);
}
if (cmd === "attach") {
  st.open[session] = { cwd: process.cwd(), args: rest };
  saveState(st);
  process.stdout.write("attached " + session + "\\n");
  process.exit(0);
}
if (cmd === "detach") {
  delete st.open[session];
  saveState(st);
  process.stdout.write("detached " + session + "\\n");
  process.exit(0);
}
if (!st.open[session]) {
  process.stderr.write("The browser '" + session + "' is not open, please run open first\\n");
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
          if (params.session) ownedBySession.set(tabId, params.session);
          ok({ tabId, windowId: 1, title: tab.title, url: tab.url, groupId: tab.groupId, ownedBySession: params.session || "" });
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
          ok({ closed });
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

  return { tabs, ownedBySession, events, handleFromHost };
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
    ANTIGRAVITY_AGENT: "",
    CODEX_THREAD_ID: "",
    CODEX_CI: "",
    CODEX_SANDBOX_NETWORK_DISABLED: "",
    CODEX_HOME: "",
    CLAUDE_SESSION_ID: "",
    CLAUDECODE: "",
    PW_CHROME_NO_HOOK_HINT: "",
  };

  function runCli(args, { env = {}, stdin = null } = {}) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [PW_CHROME, ...args], {
        env: { ...baseEnv, ...env },
        cwd: tmpDir,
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
  ok("profiles & doctor report v3 bridge readiness cleanly (dev + CWS IDs + non-ASCII names)");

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

  clearCliLogs();
  r = await runCli(["run", "@default", "--tab-match=GitHub PR #7", "eval", "document.title"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  });
  assert.equal(r.code, 0, r.stderr);
  const tabAttach = readCliLogs().find((l) => l.args.includes("attach"));
  assert.ok(tabAttach);
  const cdpArg = tabAttach.args.find((a) => a.startsWith("--cdp="));
  assert.match(cdpArg, /\/701\?background=1$/);

  const epTab = JSON.parse((await runCli(["endpoint", "Work", "--tab=701", "--json"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convTab1" },
  })).stdout);
  assert.equal(epTab.mode, "bridge-tab");
  assert.equal(epTab.target.tabId, 701);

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

  // 6. Temporary Session Tab Group, optimistic fast-path, and 2-state Stop Hook (close temp vs orphan --foreground)
  clearCliLogs();
  r = await runCli(["run", "@default", "--session=work-task", "goto", "https://a.test"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convA111" },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /RAN:work-task:goto https:\/\/a\.test/);
  const sessAttach = readCliLogs().find((l) => l.args.includes("attach"));
  assert.match(sessAttach.args.find((a) => a.startsWith("--cdp=")), /closeOnDisconnect=1/);

  // Warm optimistic hit: 1 playwright-cli call, zero extra bridge RPC!
  clearCliLogs();
  const evBefore = workHarness.events.length;
  r = await runCli(["run", "@default", "--session=work-task", "snapshot"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convA111" },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readCliLogs().length, 1, "warm optimistic run must invoke playwright-cli once");
  assert.equal(workHarness.events.length, evBefore, "warm optimistic run must skip bridge RPC");

  // Second session with --foreground (keep-open)
  r = await runCli(["run", "Work", "--session=keep-me", "--foreground", "goto", "https://b.test"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convA111" },
  });
  assert.equal(r.code, 0, r.stderr);

  // fullyIdle: false defers cleanup
  clearCliLogs();
  r = await runCli(["stop-hook"], {
    stdin: JSON.stringify({ conversationId: "convA111", fullyIdle: false }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '{"decision":"allow"}');
  assert.equal(readCliLogs().length, 0);

  // fullyIdle: true closes work-task tabs AND turns keep-me group grey (preserves keep-me tab!)
  workHarness.events.length = 0;
  r = await runCli(["stop-hook"], {
    stdin: JSON.stringify({ conversationId: "convA111", fullyIdle: true }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '{"decision":"allow"}');
  assert.ok(
    workHarness.events.some((e) => e.method === "session.closeTabs" && e.params.session === "work-task"),
    "temp session must close tabs on stop-hook"
  );
  assert.ok(
    workHarness.events.some((e) => e.method === "session.orphanGroup" && e.params.session === "keep-me"),
    "--foreground session must orphan group (keep tabs) on stop-hook"
  );

  // Claude Code payload auto-detects and outputs {}
  r = await runCli(["stop-hook"], {
    stdin: JSON.stringify({ session_id: "claude-none", hook_event_name: "Stop" }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "{}");
  ok("temp session Tab Group, warm optimistic fast-path, and 2-state stop-hook work cleanly");

  // 7. Active-agent-only Stop hook detection & one-time reminder (Codex / Claude / Antigravity)
  {
    const docPlain = JSON.parse((await runCli(["doctor", "--json"])).stdout);
    assert.equal(docPlain.active_agent_hook, null);

    const docCodexMissing = JSON.parse(
      (await runCli(["doctor", "--json"], { env: { CODEX_THREAD_ID: "codex-thr-1" } })).stdout
    );
    assert.equal(docCodexMissing.active_agent_hook.runtime, "codex");
    assert.equal(docCodexMissing.active_agent_hook.installed, false);

    r = await runCli(["run", "Work", "--session=codex-s1", "goto", "https://c1.test"], {
      env: { CODEX_THREAD_ID: "codex-thr-1" },
    });
    assert.equal(r.code, 0);
    assert.match(r.stderr, /Stop hook not configured for codex/i);

    // Second cold attach in same thread stays silent
    r = await runCli(["run", "Work", "--session=codex-s2", "goto", "https://c2.test"], {
      env: { CODEX_THREAD_ID: "codex-thr-1" },
    });
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.stderr, /Stop hook not configured/i);

    // Install Codex hook -> installed=true
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".codex", "hooks.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "pw-chrome stop-hook --runtime codex" }] }] } })
    );
    const docCodexOk = JSON.parse(
      (await runCli(["doctor", "--json"], { env: { CODEX_THREAD_ID: "codex-thr-2" } })).stdout
    );
    assert.equal(docCodexOk.active_agent_hook.installed, true);

    // Antigravity enabled=false vs enabled=true
    fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "hooks.json"),
      JSON.stringify({ "pw-chrome-cleanup": { enabled: false, Stop: [{ type: "command", command: "pw-chrome stop-hook" }] } })
    );
    assert.equal(
      JSON.parse((await runCli(["doctor", "--json"], { env: { ANTIGRAVITY_CONVERSATION_ID: "agy-1" } })).stdout)
        .active_agent_hook.installed,
      false
    );
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "hooks.json"),
      JSON.stringify({ "pw-chrome-cleanup": { enabled: true, Stop: [{ type: "command", command: "pw-chrome stop-hook" }] } })
    );
    assert.equal(
      JSON.parse((await runCli(["doctor", "--json"], { env: { ANTIGRAVITY_CONVERSATION_ID: "agy-1" } })).stdout)
        .active_agent_hook.installed,
      true
    );
    ok("active-agent-only Stop hook detection & one-time reminder work for Codex, Claude, and Antigravity");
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

  console.log(`\nPASS: pw_chrome_test.mjs (${passed} test groups passed)`);
} finally {
  if (workServer) await workServer.close();
  if (zhServer) await zhServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
