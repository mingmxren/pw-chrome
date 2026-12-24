#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { wsAcceptUpgrade } from "../../skills/pw-chrome/scripts/cdp-broker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PW_CHROME = path.resolve(__dirname, "../../skills/pw-chrome/scripts/pw-chrome.mjs");

// Minimal in-process mock Chrome CDP server for All-Tabs tests.
async function startMockChrome(initialTabs = 25) {
  const targets = [];
  for (let i = 0; i < initialTabs; i++) {
    targets.push({
      targetId: `T${String(i).padStart(6, "0")}ABCDEF`,
      type: "page",
      title: i === 7 ? "GitHub PR #7" : `Page ${i}`,
      url: i === 7 ? "https://github.com/org/repo/pull/7?token=secret" : `https://example.com/${i}`,
      attached: false,
      browserContextId: "CTX_MAIN",
    });
  }
  const commands = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req, socket, head) => {
    const ws = wsAcceptUpgrade(req, socket, head);
    if (!ws) return;
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      commands.push(msg);
      const reply = (result) => ws.send(JSON.stringify({ id: msg.id, result }));
      if (msg.method === "Browser.getVersion") {
        reply({ product: "Chrome/138.0", protocolVersion: "1.3" });
      } else if (msg.method === "Target.getTargets") {
        reply({ targetInfos: targets });
      } else if (msg.method === "Target.activateTarget") {
        reply({});
      } else if (msg.method === "Target.createTarget") {
        const tid = `TNEW${targets.length}ABCDEF`;
        targets.push({
          targetId: tid,
          type: "page",
          title: "New Tab",
          url: msg.params?.url || "about:blank",
          attached: false,
          browserContextId: "CTX_MAIN",
        });
        reply({ targetId: tid });
      } else if (msg.method === "Target.closeTarget") {
        const idx = targets.findIndex((t) => t.targetId === msg.params?.targetId);
        if (idx >= 0) targets.splice(idx, 1);
        reply({ success: idx >= 0 });
      } else {
        reply({});
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    port,
    wsPath: "/devtools/browser/mock",
    targets,
    commands,
    async close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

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

log({
  args,
  session,
  env: {
    PLAYWRIGHT_MCP_BACKGROUND: process.env.PLAYWRIGHT_MCP_BACKGROUND || "",
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN || "",
    PLAYWRIGHT_MCP_PROFILE_DIR_NAME: process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME || "",
    PLAYWRIGHT_MCP_RESUME_SESSION: process.env.PLAYWRIGHT_MCP_RESUME_SESSION || "",
    PLAYWRIGHT_MCP_INIT_SCRIPT: process.env.PLAYWRIGHT_MCP_INIT_SCRIPT || "",
    PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT: process.env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT || "",
  },
});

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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-chrome-v2-test-"));
const homeDir = path.join(tmpDir, "home");
const fakeBin = path.join(tmpDir, "bin");
const userDataDir = path.join(tmpDir, "chrome-data");
const stateDir = path.join(tmpDir, "state");
const cfgDir = path.join(homeDir, ".config", "playwright-chrome");
const logFile = path.join(tmpDir, "pwcli.log");
const cliStateFile = path.join(tmpDir, "pwcli-state.json");
const mockChrome = await startMockChrome(25);

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  PASS: ${name}`);
}

try {
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(path.join(userDataDir, "Profile 1", "Extensions", "mmlmfjhmonkocbjadbfplnigmagldckm"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  fs.mkdirSync(path.join(userDataDir, "Profile 2", "Extensions", "mmlmfjhmonkocbjadbfplnigmagldckm"), {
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

  const baseEnv = {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
    PW_CHROME_BIN: fakeCli,
    PW_CHROME_STATE_DIR: stateDir,
    PW_CHROME_USER_DATA_DIR: userDataDir,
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

  // 1. init creates 0600 tokens.env, includes Chrome Web Store URL when an ext is missing, preserves existing tokens
  let r = await runCli(["init"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /chromewebstore\.google\.com/);
  const tokensPath = path.join(cfgDir, "tokens.env");
  assert.equal(fs.statSync(tokensPath).mode & 0o777, 0o600);
  fs.writeFileSync(tokensPath, "Work=tok-work-secret\nPersonal=tok-personal-secret\nProfile 2=tok-zh-secret\n", {
    mode: 0o600,
  });
  r = await runCli(["init"]);
  assert.equal(r.code, 0);
  assert.match(fs.readFileSync(tokensPath, "utf8"), /Work=tok-work-secret/);
  ok("init creates 0600 tokens.env, shows store link, and preserves existing tokens");

  // 2. configure dry-run + write + symlink/newline rejection + managed protected preservation
  r = await runCli(["configure", "--default-profile", "Work", "--protect", "Default"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /dry-run target:/);
  assert.ok(!fs.existsSync(path.join(cfgDir, "config.json")));

  r = await runCli(["configure", "--default-profile", "Work", "--protect", "Default", "--write"]);
  assert.equal(r.code, 0, r.stderr);
  const cfgWritten = JSON.parse(fs.readFileSync(path.join(cfgDir, "config.json"), "utf8"));
  assert.equal(cfgWritten.default_profile, "Work");
  assert.deepEqual(cfgWritten.protected_profiles, ["Default"]);

  // Second configure writes to config.local.json (preserving managed config.json & seeding protected_profiles)
  r = await runCli(["configure", "--protect", "Personal", "--write"]);
  assert.equal(r.code, 0, r.stderr);
  const localWritten = JSON.parse(fs.readFileSync(path.join(cfgDir, "config.local.json"), "utf8"));
  assert.deepEqual(localWritten.protected_profiles, ["Default", "Personal"]);

  // Reject symlink & newline
  const symCfg = path.join(tmpDir, "sym.json");
  fs.symlinkSync(path.join(cfgDir, "config.json"), symCfg);
  r = await runCli(["configure", "--config", symCfg, "--default-profile", "Work", "--write"]);
  assert.notEqual(r.code, 0);
  r = await runCli(["configure", "--default-profile", "bad\nname"]);
  assert.notEqual(r.code, 0);
  ok("configure supports dry-run/write, preserves managed protected_profiles, and rejects symlinks/newlines");

  // 3. install / uninstall launcher ownership & fail-closed on foreign file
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

  // Foreign file fail-closed
  fs.writeFileSync(launcherPath, "#!/bin/sh\n# foreign-tool\n", { mode: 0o755 });
  r = await runCli(["install", "--bin-dir", customBin]);
  assert.notEqual(r.code, 0);
  r = await runCli(["uninstall", "--bin-dir", customBin]);
  assert.notEqual(r.code, 0);
  fs.unlinkSync(launcherPath);
  r = await runCli(["install", "--bin-dir", customBin]);
  assert.equal(r.code, 0);
  ok("install/uninstall manages owned launcher and fails closed on foreign files");

  // 4. profiles & doctor never leak tokens and handle non-ASCII display names
  r = await runCli(["profiles", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes("tok-work-secret"));
  const profJson = JSON.parse(r.stdout);
  const zhProf = profJson.find((p) => p.dir === "Profile 2");
  assert.equal(zhProf.session, "profile-2");

  r = await runCli(["doctor", "--json", "--bin-dir", customBin]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes("tok-work-secret"));
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.readiness, "READY");
  assert.equal(doc.launcher.state, "owned");
  assert.equal(doc.all_tabs.available, false);
  ok("profiles and doctor report readiness without token leakage and handle non-ASCII names");

  // 5. Protected profile guardrail & @default resolution & optimistic fast-path + beforeunload-only init script
  r = await runCli(["run", "Default", "tab-list"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /protected profile/i);

  clearCliLogs();
  r = await runCli(["run", "@default", "--session=work-task", "goto", "https://example.com"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /RAN:work-task:goto https:\/\/example\.com/);
  const logs1 = readCliLogs();
  const attachEntry = logs1.find((l) => l.args[0] === "attach");
  assert.ok(attachEntry);
  assert.equal(attachEntry.env.PLAYWRIGHT_MCP_BACKGROUND, "1");
  assert.equal(attachEntry.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN, "tok-work-secret");
  assert.equal(attachEntry.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME, "Profile 1");
  assert.equal(
    attachEntry.env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT,
    "1",
    "default temporary session must set PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT=1"
  );
  assert.ok(attachEntry.env.PLAYWRIGHT_MCP_INIT_SCRIPT.endsWith("suppress-beforeunload.js"));
  const initScriptText = fs.readFileSync(attachEntry.env.PLAYWRIGHT_MCP_INIT_SCRIPT, "utf8");
  assert.match(initScriptText, /beforeunload/);
  assert.ok(!initScriptText.includes("noopener"), "must not strip noopener/noreferrer");

  // Warm optimistic hit: ZERO list --json, ZERO attach!
  clearCliLogs();
  r = await runCli(["run", "@default", "--session=work-task", "snapshot"]);
  assert.equal(r.code, 0, r.stderr);
  const logs2 = readCliLogs();
  assert.equal(logs2.length, 1, "warm optimistic run must invoke playwright-cli exactly once");
  assert.equal(logs2[0].args[1], "snapshot");
  ok("protected guardrail, @default, beforeunload-only init script, and zero-overhead optimistic fast-path work");

  // 6. --allow-beforeunload, --resume, --interactive
  clearCliLogs();
  r = await runCli(["attach", "Work", "--session=no-init", "--allow-beforeunload", "--idle-timeout=0"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_INIT_SCRIPT, "");

  r = await runCli(["attach", "Work", "--session=bad", "--resume", "--no-tab-group"]);
  assert.notEqual(r.code, 0);

  clearCliLogs();
  r = await runCli(["attach", "Work", "--session=resumed", "--resume"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_RESUME_SESSION, "1");
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_EXTENSION_TOKEN, "tok-work-secret");
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT, "", "--resume must not auto-close tabs on disconnect");

  clearCliLogs();
  r = await runCli(["attach", "Work", "--session=picked", "--interactive"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_EXTENSION_TOKEN, "");
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_BACKGROUND, "");
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT, "", "--interactive must not auto-close user-picked tabs");

  clearCliLogs();
  r = await runCli(["attach", "Work", "--session=kept", "--keep-open"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT, "", "--keep-open must not auto-close tabs on disconnect");

  clearCliLogs();
  r = await runCli(["attach", "Work", "--session=fg", "--foreground"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readCliLogs()[0].env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT, "", "--foreground must not auto-close tabs on disconnect");
  ok("--allow-beforeunload, --resume, --interactive, --keep-open, and --foreground set closeTabsOnDisconnect safely");

  // 7. Conversation isolation & 2-state stop-hook (temp closes, --foreground/--keep-open preserves, --close-on-stop clears)
  clearCliLogs();
  r = await runCli(["run", "Work", "goto", "https://a.test"], { env: { ANTIGRAVITY_CONVERSATION_ID: "convA111" } });
  assert.equal(r.code, 0);
  r = await runCli(["run", "Work", "--session=keep-me", "--foreground", "goto", "https://b.test"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convA111" },
  });
  assert.equal(r.code, 0);

  // fullyIdle: false defers cleanup
  clearCliLogs();
  r = await runCli(["stop-hook"], {
    stdin: JSON.stringify({ conversationId: "convA111", fullyIdle: false }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '{"decision":"allow"}');
  assert.equal(readCliLogs().length, 0);

  // fullyIdle: true closes temp session, keeps --foreground session open
  clearCliLogs();
  r = await runCli(["stop-hook"], {
    stdin: JSON.stringify({ conversationId: "convA111", fullyIdle: true }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '{"decision":"allow"}');
  const hookLogs = readCliLogs().filter((l) => l.args.includes("detach"));
  const tempDetach = hookLogs.find((l) => l.session === "work-conva1");
  const keepDetach = hookLogs.find((l) => l.session === "keep-me");
  assert.ok(tempDetach && tempDetach.args.includes("--close-tabs"), "temp session must close tabs");
  assert.ok(keepDetach && !keepDetach.args.includes("--close-tabs"), "--foreground session must keep tabs");

  // Claude Code payload auto-detects and outputs {}
  r = await runCli(["stop-hook"], {
    stdin: JSON.stringify({ session_id: "claude-none", hook_event_name: "Stop" }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "{}");
  ok("conversation auto-isolation and clean 2-state stop-hook work across Antigravity and Claude Code");

  // 7b. Active-agent-only Stop hook detection & one-time reminder (plain shell / Codex / Claude / Antigravity)
  {
    const docPlain = JSON.parse((await runCli(["doctor", "--json"])).stdout);
    assert.equal(docPlain.active_agent_hook, null, "plain shell must not report agent hook status");

    // Codex without hook -> doctor reports missing, first attach prints 1-time notice, second attach in same thread stays silent.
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

    // Second cold attach in same Codex conversation does NOT spam notice again.
    r = await runCli(["run", "Work", "--session=codex-s2", "goto", "https://c2.test"], {
      env: { CODEX_THREAD_ID: "codex-thr-1" },
    });
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.stderr, /Stop hook not configured/i);

    // PW_CHROME_NO_HOOK_HINT=1 suppresses notice even in a fresh conversation.
    r = await runCli(["run", "Work", "--session=codex-s3", "goto", "https://c3.test"], {
      env: { CODEX_THREAD_ID: "codex-thr-muted", PW_CHROME_NO_HOOK_HINT: "1" },
    });
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.stderr, /Stop hook not configured/i);

    // Install Codex Stop hook in ~/.codex/hooks.json -> doctor reports installed, new thread prints ZERO notice.
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".codex", "hooks.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "pw-chrome stop-hook --runtime codex" }] }],
        },
      })
    );
    const docCodexOk = JSON.parse(
      (await runCli(["doctor", "--json"], { env: { CODEX_THREAD_ID: "codex-thr-2" } })).stdout
    );
    assert.equal(docCodexOk.active_agent_hook.runtime, "codex");
    assert.equal(docCodexOk.active_agent_hook.installed, true);
    r = await runCli(["run", "Work", "--session=codex-s4", "goto", "https://c4.test"], {
      env: { CODEX_THREAD_ID: "codex-thr-2" },
    });
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.stderr, /Stop hook not configured/i);

    // Claude Code detection (~/.claude/settings.json)
    const docClaudeMissing = JSON.parse(
      (await runCli(["doctor", "--json"], { env: { CLAUDE_SESSION_ID: "cl-1" } })).stdout
    );
    assert.equal(docClaudeMissing.active_agent_hook.runtime, "claude");
    assert.equal(docClaudeMissing.active_agent_hook.installed, false);
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "PW_CHROME_HOOK_ID=pw-chrome-stop-v1 node pw-chrome.mjs stop-hook --runtime claude" }] }],
        },
      })
    );
    const docClaudeOk = JSON.parse(
      (await runCli(["doctor", "--json"], { env: { CLAUDE_SESSION_ID: "cl-1" } })).stdout
    );
    assert.equal(docClaudeOk.active_agent_hook.installed, true);

    // Antigravity detection respects enabled: false vs enabled: true
    fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "hooks.json"),
      JSON.stringify({
        "pw-chrome-cleanup": {
          enabled: false,
          Stop: [{ type: "command", command: "pw-chrome stop-hook" }],
        },
      })
    );
    const docAgyDisabled = JSON.parse(
      (await runCli(["doctor", "--json"], { env: { ANTIGRAVITY_CONVERSATION_ID: "agy-1" } })).stdout
    );
    assert.equal(docAgyDisabled.active_agent_hook.runtime, "antigravity");
    assert.equal(docAgyDisabled.active_agent_hook.installed, false);

    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "hooks.json"),
      JSON.stringify({
        "pw-chrome-cleanup": {
          enabled: true,
          Stop: [{ type: "command", command: "pw-chrome stop-hook" }],
        },
      })
    );
    const docAgyEnabled = JSON.parse(
      (await runCli(["doctor", "--json"], { env: { ANTIGRAVITY_CONVERSATION_ID: "agy-1" } })).stdout
    );
    assert.equal(docAgyEnabled.active_agent_hook.installed, true);
    ok("active-agent-only Stop hook detection and one-time reminder work for Codex, Claude, and Antigravity");
  }

  // 8. All-Tabs CDP mode (@all) end-to-end against real mock Chrome CDP server!
  fs.writeFileSync(path.join(userDataDir, "DevToolsActivePort"), `${mockChrome.port}\n${mockChrome.wsPath}\n`);

  // Blocked while protected_profiles configured
  r = await runCli(["tabs"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /protected_profiles/i);

  // Allowed with --allow-protected; ZERO playwright-cli invocations and ZERO global setAutoAttach!
  clearCliLogs();
  r = await runCli(["tabs", "--allow-protected", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const tabsRes = JSON.parse(r.stdout);
  assert.equal(tabsRes.total, 25);
  assert.equal(readCliLogs().length, 0, "pw-chrome tabs must not invoke playwright-cli");
  assert.equal(
    mockChrome.commands.filter((c) => c.method === "Target.setAutoAttach").length,
    0,
    "broker must never send global Target.setAutoAttach"
  );
  // Query strings redacted by default
  const ghTab = tabsRes.tabs.find((t) => t.index === 7);
  assert.equal(ghTab.url, "https://github.com/org/repo/pull/7");

  // tab-new, tab-focus, tab-close directly via broker
  r = await runCli(["tab-new", "https://new.example.com", "--allow-protected", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const createdId = JSON.parse(r.stdout).targetId;
  r = await runCli(["tab-focus", createdId, "--allow-protected", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(["tab-close", createdId, "--allow-protected", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readCliLogs().length, 0, "tab-new/focus/close must not invoke playwright-cli");

  // Guardrail: run @all without --tab or --tab-match refuses raw full-browser attach
  r = await runCli(["run", "@all", "--allow-protected", "snapshot"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--tab/);

  // Guardrail: --close-on-stop refused in @all mode
  r = await runCli(["run", "@all", "--tab=7", "--allow-protected", "--close-on-stop", "snapshot"]);
  assert.notEqual(r.code, 0);

  // Single-tab proxy attach via --tab-match
  clearCliLogs();
  r = await runCli(["run", "@all", "--tab-match=GitHub PR #7", "--allow-protected", "eval", "document.title"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convAll1" },
  });
  assert.equal(r.code, 0, r.stderr);
  const allAttach = readCliLogs().find((l) => l.args[0] === "attach");
  assert.ok(allAttach);
  const cdpFlag = allAttach.args.find((a) => a.startsWith("--cdp="));
  assert.match(cdpFlag, /^--cdp=ws:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]+\/T000007ABCDEF$/);
  assert.equal(allAttach.env.PLAYWRIGHT_MCP_INIT_SCRIPT, "");
  assert.equal(allAttach.env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT, "", "@all must never set closeTabsOnDisconnect");

  // endpoint @all --tab-match --json
  r = await runCli(["endpoint", "@all", "--tab-match=GitHub PR #7", "--allow-protected", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const ep = JSON.parse(r.stdout);
  assert.equal(ep.mode, "all-tabs");
  assert.equal(ep.target.targetId, "T000007ABCDEF");
  assert.match(ep.cdp_url, /^ws:\/\/127\.0\.0\.1:/);

  // detach --close-tabs strictly refused on @all and on recorded all-tabs session name
  r = await runCli(["detach", "@all", "--close-tabs"]);
  assert.notEqual(r.code, 0);
  r = await runCli(["detach", "--session=chrome-tab-t000007a-conval", "--close-tabs"], {
    env: { ANTIGRAVITY_CONVERSATION_ID: "convAll1" },
  });
  assert.notEqual(r.code, 0);

  // cleanup --close-tabs must NEVER pass --close-tabs for all-tabs sessions
  clearCliLogs();
  r = await runCli(["cleanup", "--conversation=convAll1", "--close-tabs"]);
  assert.equal(r.code, 0, r.stderr);
  const allDetaches = readCliLogs().filter((l) => l.args.includes("detach"));
  assert.ok(allDetaches.length >= 1);
  assert.ok(allDetaches.every((l) => !l.args.includes("--close-tabs")));

  // detach @all stops the broker cleanly
  const doctorRunning = JSON.parse((await runCli(["doctor", "--json"])).stdout);
  assert.equal(doctorRunning.all_tabs.broker_running, true);
  const brokerPid = doctorRunning.all_tabs.broker_pid;
  r = await runCli(["detach", "@all"]);
  assert.equal(r.code, 0, r.stderr);
  const doctorStopped = JSON.parse((await runCli(["doctor", "--json"])).stdout);
  assert.equal(doctorStopped.all_tabs.broker_running, false);
  assert.throws(() => process.kill(brokerPid, 0), "broker PID must exit after detach @all");
  ok("All-Tabs CDP broker, single-tab proxy, endpoint, guardrails, and clean broker shutdown verified");

  console.log(`\nPASS: pw_chrome_test.mjs (${passed} test groups passed)`);
} finally {
  await mockChrome.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
