#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const brokerScript = path.join(repoRoot, "skills/pw-chrome/scripts/pw-cdp-broker.mjs");
const mod = await import(pathToFileURL(brokerScript).href);

/**
 * Spin up an in-process fake Chrome CDP browser server with N open page tabs.
 * Tracks every CDP command received so tests can prove `Target.setAutoAttach`
 * is NEVER sent at the browser level and ONLY explicitly selected targets are attached.
 */
async function startFakeChromeCdp(tabCount = 500) {
  const targets = [];
  for (let i = 0; i < tabCount; i++) {
    targets.push({
      targetId: `T${String(i).padStart(7, "0")}ABCDEF`,
      type: "page",
      title: i === 42 ? "Target PR #42 - GitHub" : `Tab Title ${i}`,
      url:
        i === 42
          ? "https://github.com/mingmxren/pw-chrome/pull/42?secret=tok123"
          : `https://example.test/page/${i}?q=${i}`,
      attached: false,
      browserContextId: i % 2 === 0 ? "CTX_PERSONAL_01" : "CTX_WORK_02",
    });
  }
  // Include non-page targets to verify filtering.
  targets.push({
    targetId: "SW_0001",
    type: "service_worker",
    title: "SW",
    url: "https://example.test/sw.js",
    attached: false,
    browserContextId: "CTX_WORK_02",
  });

  const receivedCommands = [];
  const attachedSessions = new Map(); // sessionId -> targetId
  let nextSid = 1;
  let upstreamSocket = null;

  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket, head) => {
    const ws = mod.wsAcceptUpgrade(req, socket, head);
    if (!ws) return;
    upstreamSocket = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      receivedCommands.push(msg);
      const { id, method, params = {}, sessionId } = msg;

      const reply = (result) => {
        const out = { id, result };
        if (sessionId) out.sessionId = sessionId;
        ws.send(JSON.stringify(out));
      };

      if (sessionId) {
        const tid = attachedSessions.get(sessionId);
        if (!tid) {
          ws.send(JSON.stringify({ id, sessionId, error: { message: "unknown session" } }));
          return;
        }
        if (method === "Runtime.evaluate") {
          reply({ result: { type: "string", value: `eval-on-${tid}:${params.expression}` } });
          return;
        }
        reply({});
        return;
      }

      switch (method) {
        case "Browser.getVersion":
          reply({
            protocolVersion: "1.3",
            product: "Chrome/136.0.0.0",
            revision: "@fake",
            userAgent: "Mozilla/5.0 Chrome/136.0.0.0",
          });
          return;
        case "Target.getTargets":
          reply({ targetInfos: targets });
          return;
        case "Target.getTargetInfo": {
          const info = targets.find((t) => t.targetId === params.targetId) || {
            targetId: "browser",
            type: "browser",
            title: "",
            url: "",
            attached: true,
          };
          reply({ targetInfo: info });
          return;
        }
        case "Target.attachToTarget": {
          const t = targets.find((x) => x.targetId === params.targetId);
          if (!t) {
            ws.send(JSON.stringify({ id, error: { message: "target not found" } }));
            return;
          }
          const sid = `chrome-sid-${nextSid++}`;
          attachedSessions.set(sid, t.targetId);
          t.attached = true;
          // Emit Chrome's real attached event right before response (tests dedup!).
          ws.send(
            JSON.stringify({
              method: "Target.attachedToTarget",
              params: { sessionId: sid, targetInfo: { ...t }, waitingForDebugger: false },
            })
          );
          reply({ sessionId: sid });
          return;
        }
        case "Target.detachFromTarget": {
          const tid = attachedSessions.get(params.sessionId);
          attachedSessions.delete(params.sessionId);
          const t = targets.find((x) => x.targetId === tid);
          if (t) t.attached = false;
          reply({});
          return;
        }
        case "Target.activateTarget":
          reply({});
          return;
        case "Target.closeTarget": {
          const idx = targets.findIndex((x) => x.targetId === params.targetId);
          if (idx >= 0) {
            targets.splice(idx, 1);
            reply({ success: true });
          } else {
            reply({ success: false });
          }
          return;
        }
        case "Target.createTarget": {
          const tid = `TNEW_${nextSid++}`;
          targets.push({
            targetId: tid,
            type: "page",
            title: "New Tab",
            url: params.url || "about:blank",
            attached: false,
            browserContextId: "CTX_WORK_02",
          });
          reply({ targetId: tid });
          return;
        }
        default:
          reply({});
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    wsPath: "/devtools/browser/fake-test",
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake-test`,
    targets,
    receivedCommands,
    attachedSessions,
    getUpstreamSocket: () => upstreamSocket,
    close: async () => {
      if (upstreamSocket && !upstreamSocket.closed) upstreamSocket.close();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-cdp-broker-test-"));
const chromeUd = path.join(tmpDir, "chrome-ud");
const stateDir = path.join(tmpDir, "state");
fs.mkdirSync(chromeUd, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const fakeChrome = await startFakeChromeCdp(500);
fs.writeFileSync(
  path.join(chromeUd, "DevToolsActivePort"),
  `${fakeChrome.port}\n${fakeChrome.wsPath}\n`,
  "utf8"
);

async function runBrokerCli(args) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      brokerScript,
      ...args,
      `--state-dir=${stateDir}`,
      "--key=test-broker",
      "--browser=chrome",
      `--user-data-dir=${chromeUd}`,
      "--idle-timeout=60000",
    ],
    { encoding: "utf8", timeout: 15000 }
  );
  return stdout;
}

try {
  // 1. Large WebSocket payload (>128KB, 64-bit/16-bit frame lengths) & fragmented frames.
  {
    const echoSrv = http.createServer();
    echoSrv.on("upgrade", (req, sock, head) => {
      const sws = mod.wsAcceptUpgrade(req, sock, head);
      sws.on("message", (m) => sws.send(m));
    });
    await new Promise((r) => echoSrv.listen(0, "127.0.0.1", r));
    const cws = await mod.wsConnect(`ws://127.0.0.1:${echoSrv.address().port}/echo`);
    const bigMsg = "X".repeat(140_000);
    const echoed = await new Promise((resolve) => {
      cws.once("message", resolve);
      cws.send(bigMsg);
    });
    assert.equal(echoed.length, bigMsg.length);
    assert.equal(echoed, bigMsg);
    cws.close();
    await new Promise((r) => echoSrv.close(() => r()));
  }

  // 2. Listing 500 tabs via detached broker daemon is instant and NEVER sends Target.setAutoAttach.
  const t0 = Date.now();
  const listJson = JSON.parse(await runBrokerCli(["tabs", "--json"]));
  const elapsedMs = Date.now() - t0;
  assert.equal(listJson.total, 500);
  assert.equal(listJson.count, 500);
  assert.ok(elapsedMs < 5000, `expected fast list for 500 tabs, took ${elapsedMs}ms`);
  assert.ok(!listJson.tabs[42].url.includes("tok123"), "URL query stripped by default");

  const filtered = JSON.parse(await runBrokerCli(["tabs", "--match=PR #42", "--keep-query", "--json"]));
  assert.equal(filtered.count, 1);
  assert.equal(filtered.tabs[0].index, 42);
  assert.ok(filtered.tabs[0].url.includes("secret=tok123"));

  // 3. Focus, create, and close specific tabs directly via raw CDP (0 attached tabs!).
  const focusRes = JSON.parse(await runBrokerCli(["focus", "T0000042", "--json"]));
  assert.equal(focusRes.target.index, 42);

  const newRes = JSON.parse(await runBrokerCli(["new", "https://new.example/path?k=v", "--json"]));
  assert.ok(newRes.targetId.startsWith("TNEW_"));
  assert.equal(newRes.url, "https://new.example/path");

  const closeRes = JSON.parse(await runBrokerCli(["close", newRes.targetId, "--json"]));
  assert.equal(closeRes.count, 1);
  assert.equal(closeRes.closed[0].targetId, newRes.targetId);

  // Confirm zero browser-level Target.setAutoAttach and zero tabs attached so far.
  assert.equal(
    fakeChrome.receivedCommands.filter((c) => !c.sessionId && c.method === "Target.setAutoAttach")
      .length,
    0,
    "broker must NEVER send browser-level Target.setAutoAttach to Chrome"
  );
  assert.equal(fakeChrome.attachedSessions.size, 0, "listing/focus/close must attach 0 tabs");

  // 4. Single-tab filtered CDP proxy attaches ONLY Tab #42 out of 500!
  const proxyInfo = JSON.parse(await runBrokerCli(["proxy-url", "--match=PR #42", "--json"]));
  assert.equal(proxyInfo.target.index, 42);
  assert.ok(proxyInfo.wsUrl.startsWith("ws://127.0.0.1:"));

  const pwClient = await mod.wsConnect(proxyInfo.wsUrl);
  const events = [];
  const responses = new Map();
  let nextClientId = 1;

  pwClient.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.id !== undefined) {
      const resFn = responses.get(msg.id);
      if (resFn) {
        responses.delete(msg.id);
        resFn(msg);
      }
    } else {
      events.push(msg);
    }
  });

  const sendProxy = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve) => {
      const id = nextClientId++;
      responses.set(id, resolve);
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      pwClient.send(JSON.stringify(msg));
    });

  const verResp = await sendProxy("Browser.getVersion");
  assert.ok(verResp.result.product.startsWith("Chrome/"));

  // Playwright's standard connectOverCDP call:
  const autoResp = await sendProxy("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
  assert.ok(!autoResp.error);

  const attachedEvents = events.filter((e) => e.method === "Target.attachedToTarget");
  assert.equal(attachedEvents.length, 1, "must announce EXACTLY 1 target (no duplicates, no other 499 tabs)");
  assert.equal(attachedEvents[0].params.targetInfo.targetId, "T0000042ABCDEF");
  assert.equal(attachedEvents[0].params.targetInfo.browserContextId, "CTX_PERSONAL_01");
  const tabSessionId = attachedEvents[0].params.sessionId;

  // Verify Chrome STILL never received browser-level Target.setAutoAttach, and attached ONLY 1 tab!
  assert.equal(
    fakeChrome.receivedCommands.filter((c) => !c.sessionId && c.method === "Target.setAutoAttach")
      .length,
    0
  );
  assert.equal(fakeChrome.attachedSessions.size, 1);

  // Session-scoped command routes cleanly to Tab #42.
  const evalResp = await sendProxy("Runtime.evaluate", { expression: "document.title" }, tabSessionId);
  assert.equal(evalResp.result.result.value, "eval-on-T0000042ABCDEF:document.title");

  // Unrelated tab cannot be closed through this single-tab proxy.
  const closeOther = await sendProxy("Target.closeTarget", { targetId: "T0000001ABCDEF" });
  assert.equal(closeOther.result.success, false);
  assert.ok(fakeChrome.targets.some((t) => t.targetId === "T0000001ABCDEF"));

  // Browser.close is intercepted (does NOT close fake Chrome or tab #42).
  const bClose = await sendProxy("Browser.close");
  assert.ok(!bClose.error);
  await new Promise((r) => setTimeout(r, 150));

  // Proxy disconnect detached Tab #42 from Chrome without closing Tab #42, and broker stays alive.
  assert.equal(fakeChrome.attachedSessions.size, 0, "proxy disconnect must detach Tab #42");
  assert.ok(fakeChrome.targets.some((t) => t.targetId === "T0000042ABCDEF"), "Tab #42 stays open");

  // Also test abrupt client disconnect (without Browser.close) followed by clean daemon shutdown.
  const pwClient2 = await mod.wsConnect(proxyInfo.wsUrl);
  pwClient2.send(
    JSON.stringify({
      id: 1,
      method: "Target.setAutoAttach",
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    })
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fakeChrome.attachedSessions.size, 1);
  pwClient2.close(1000, "abrupt client detach");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fakeChrome.attachedSessions.size, 0, "abrupt proxy close must detach Tab #42");

  // 5. Broker status & clean stop (verify daemon process actually exits, not stuck on closed sockets).
  const st = JSON.parse(await runBrokerCli(["status", "--json"]));
  assert.equal(st.running, true);
  assert.ok(Number.isFinite(st.pid) && st.pid > 0);
  assert.equal(st.activeProxies, 0);

  const stopRes = JSON.parse(await runBrokerCli(["stop", "--json"]));
  assert.equal(stopRes.stopped, true);
  assert.ok(!fs.existsSync(path.join(stateDir, "cdp-brokers", "test-broker.json")));
  assert.throws(
    () => process.kill(st.pid, 0),
    "broker daemon PID must exit cleanly after stop"
  );

  console.log("PASS: pw_cdp_broker_test.mjs (all assertions passed, 500-tab zero-freeze verified)");
} finally {
  try {
    await runBrokerCli(["stop"]);
  } catch {}
  await fakeChrome.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
