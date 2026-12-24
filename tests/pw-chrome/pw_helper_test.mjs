#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const helperPath = path.join(repoRoot, "skills/pw-chrome/scripts/pw-helper.mjs");
const bundledPwChrome = path.join(repoRoot, "skills/pw-chrome/scripts/pw-chrome");
const mod = await import(pathToFileURL(helperPath).href);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-helper-test-"));
try {
  // 1. resolvePwChromeInvocation: explicit -> PATH -> bundled bash fallback
  const explicit = mod.resolvePwChromeInvocation("/custom/pw-chrome", { env: { PATH: "" } });
  assert.deepEqual(explicit, { command: "/custom/pw-chrome", prefixArgs: [] });

  const envExplicit = mod.resolvePwChromeInvocation(undefined, {
    env: { PW_CHROME_CMD: "/env/pw-chrome", PATH: "" },
  });
  assert.deepEqual(envExplicit, { command: "/env/pw-chrome", prefixArgs: [] });

  const fakePathDir = path.join(tmpDir, "fake-bin");
  fs.mkdirSync(fakePathDir, { recursive: true });
  const fakePwChrome = path.join(fakePathDir, "pw-chrome");
  fs.writeFileSync(fakePwChrome, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const fromPath = mod.resolvePwChromeInvocation(undefined, {
    env: { PATH: fakePathDir },
    bundledPath: bundledPwChrome,
  });
  assert.deepEqual(fromPath, { command: fakePwChrome, prefixArgs: [] });

  const nonExecBundled = path.join(tmpDir, "pw-chrome-0644");
  fs.writeFileSync(nonExecBundled, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o644 });
  const fallbackBundled = mod.resolvePwChromeInvocation(undefined, {
    env: { PATH: path.join(tmpDir, "empty-bin") },
    bundledPath: nonExecBundled,
  });
  assert.deepEqual(fallbackBundled, { command: "bash", prefixArgs: [nonExecBundled] });

  // 2. runSteps checkpoint skip + fromStep resume + 0600 perms + failure diag redaction
  const workDir = path.join(tmpDir, "helper-work");
  const ckpt = path.join(workDir, "ckpt.json");
  const diagDir = path.join(workDir, "diag");
  const calls = [];
  const steps = [
    { name: "s1", run: async ({ state }) => { calls.push("s1"); state.v = 10; return "r1"; } },
    { name: "s2", run: async ({ state }) => { calls.push("s2"); state.v += 5; return state.v; } },
  ];
  const res1 = await mod.runSteps(steps, { checkpointFile: ckpt });
  assert.equal(res1.ok, true);
  assert.deepEqual(calls, ["s1", "s2"]);
  assert.equal(res1.state.v, 15);
  assert.equal(fs.statSync(ckpt).mode & 0o777, 0o600);

  calls.length = 0;
  const res2 = await mod.runSteps(steps, { checkpointFile: ckpt });
  assert.deepEqual(calls, []);
  assert.deepEqual(res2.steps.map((s) => s.status), ["skipped", "skipped"]);

  calls.length = 0;
  const res3 = await mod.runSteps(steps, { checkpointFile: ckpt, fromStep: "s2" });
  assert.deepEqual(calls, ["s2"]);
  assert.equal(res3.steps[0].status, "skipped");
  assert.equal(res3.steps[1].status, "passed");

  const fakePage = {
    url: () => "https://example.test/pay?token=secret123",
    title: async () => "Pay Page",
    frames: () => [],
    mainFrame: () => null,
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("innerText")) return "Failed state body text";
      return {
        url: "https://example.test/pay",
        title: "Pay Page",
        headings: [],
        buttons: [{ text: "Retry" }],
        inputs: [],
        links: [],
        modals: [],
      };
    },
  };
  let failedErr = null;
  try {
    await mod.runSteps(
      [{ name: "boom", run: async () => { throw new Error("kaboom"); } }],
      {
        checkpointFile: path.join(workDir, "fail-ckpt.json"),
        page: fakePage,
        diagDir,
        networkErrors: [{ kind: "http_error", status: 500, url: "https://example.test/api" }],
      }
    );
  } catch (e) {
    failedErr = e;
  }
  assert.ok(failedErr && failedErr.step === "boom");
  assert.equal(failedErr.diag.url, "https://example.test/pay");
  assert.ok(!JSON.stringify(failedErr.diag).includes("secret123"));
  assert.ok(fs.existsSync(path.join(diagDir, "fail_boom.json")));

  // 3. safeClick hidden-tab direct DOM click + visible-tab fallback
  let bgCdpCalls = 0;
  let bgDomClicks = 0;
  const fakeHiddenLocator = {
    waitFor: async () => {},
    click: async () => { bgCdpCalls += 1; },
    evaluate: async (fn, arg) => {
      const fakeEl = { ownerDocument: { hidden: true }, scrollIntoView() {}, click() { bgDomClicks += 1; } };
      return fn(fakeEl, arg);
    },
  };
  await mod.safeClick(fakeHiddenLocator);
  assert.equal(bgCdpCalls, 0);
  assert.equal(bgDomClicks, 1);

  let visDomClicks = 0;
  const fakeVisibleLocator = {
    waitFor: async () => {},
    click: async () => { throw new Error("rAF timeout"); },
    evaluate: async (fn, arg) => {
      const fakeEl = { ownerDocument: { hidden: false }, scrollIntoView() {}, click() { visDomClicks += 1; } };
      return fn(fakeEl, arg);
    },
  };
  await mod.safeClick(fakeVisibleLocator);
  assert.equal(visDomClicks, 1);

  // 4. diffProbe & createProbeTracker
  const snapA = {
    url: "https://example.test/form",
    title: "Form",
    headings: ["Step 1"],
    buttons: [{ id: "next", text: "Next", disabled: true }],
    inputs: [{ id: "amt", tag: "input", type: "text", hasValue: false }],
    modals: [],
    frames: [],
  };
  const snapB = {
    url: "https://example.test/form",
    title: "Form",
    headings: ["Step 1"],
    buttons: [{ id: "next", text: "Next" }, { id: "cancel", text: "Cancel" }],
    inputs: [{ id: "amt", tag: "input", type: "text", hasValue: true }],
    modals: [{ title: "Confirm", buttons: ["OK"] }],
    frames: [],
  };
  assert.deepEqual(mod.diffProbe(snapA, snapA), { changed: false, url: "https://example.test/form" });
  const dAB = mod.diffProbe(snapA, snapB);
  assert.equal(dAB.changed, true);
  assert.equal(dAB.addedButtons.length, 1);
  assert.equal(dAB.changedButtons.length, 1);
  assert.equal(dAB.changedInputs.length, 1);
  assert.equal(dAB.modalsChanged.to.length, 1);

  const snaps = [snapA, snapA, snapB];
  let snapIdx = 0;
  const fakeTrackerPage = {
    frames: () => [],
    mainFrame: () => null,
    evaluate: async () => snaps[snapIdx++],
  };
  const tracker = mod.createProbeTracker(fakeTrackerPage, { includeFrames: false });
  assert.equal((await tracker.snapshot()).full, true);
  assert.equal((await tracker.snapshot()).changed, false);
  const t3 = await tracker.snapshot();
  assert.equal(t3.changed, true);
  assert.equal(t3.addedButtons[0].id, "cancel");

  // 5. createEventCollector & drainEvents + step-scoped events in runSteps
  const handlers = {};
  const fakeEventPage = { on: (evt, fn) => { handlers[evt] = fn; } };
  const collector = mod.createEventCollector(fakeEventPage, { maxEvents: 10 });
  handlers.response({
    status: () => 200,
    url: () => "https://api.test/wallet?sig=SECRET",
    request: () => ({ method: () => "GET", resourceType: () => "fetch" }),
  });
  handlers.console({ type: () => "error", text: () => "old console error" });
  assert.equal(collector.getCursor(), 2);

  const okOnly = collector.drainEvents({ afterSeq: 0, urlPattern: "/wallet", onlyErrors: false, clear: true });
  assert.equal(okOnly.events.length, 1);
  assert.equal(okOnly.events[0].kind, "http_ok");
  assert.ok(!okOnly.events[0].url.includes("SECRET"));
  assert.equal(collector.drainEvents({ onlyErrors: false }).events.length, 0);

  let stepErr = null;
  try {
    await mod.runSteps(
      [
        {
          name: "fail_with_events",
          run: async () => {
            handlers.response({
              status: () => 502,
              url: () => "https://api.test/submit?tok=XYZ",
              request: () => ({ method: () => "POST", resourceType: () => "fetch" }),
            });
            throw new Error("submit failed");
          },
        },
      ],
      {
        checkpointFile: path.join(workDir, "ev-ckpt.json"),
        getEventCursor: collector.getCursor,
        drainEvents: collector.drainEvents,
      }
    );
  } catch (e) {
    stepErr = e;
  }
  assert.ok(stepErr && stepErr.diag && Array.isArray(stepErr.diag.stepEvents));
  assert.equal(stepErr.diag.stepEvents.length, 1);
  assert.equal(stepErr.diag.stepEvents[0].status, 502);
  assert.ok(!stepErr.diag.stepEvents[0].url.includes("XYZ"));

  // 8. listTabs / findTabs across multi-context browser + URL query redaction.
  const fakeBrowser = {
    contexts: () => [
      {
        pages: () => [
          {
            url: () => "https://github.com/mingmxren/pw-chrome?token=secret123",
            title: async () => "mingmxren/pw-chrome",
            isClosed: () => false,
          },
          {
            url: () => "https://docs.example.com/guide?tab=2",
            title: async () => "Guide Docs",
            isClosed: () => false,
          },
        ],
      },
      {
        pages: () => [
          {
            url: () => "https://console.internal.test/orders?auth=xyz",
            title: async () => "Orders Console",
            isClosed: () => false,
          },
        ],
      },
    ],
  };

  const tabsDefault = await mod.listTabs(fakeBrowser);
  assert.equal(tabsDefault.length, 3);
  assert.equal(tabsDefault[0].index, 0);
  assert.equal(tabsDefault[0].contextIndex, 0);
  assert.equal(tabsDefault[0].url, "https://github.com/mingmxren/pw-chrome");
  assert.ok(!tabsDefault[0].url.includes("secret123"));
  assert.equal(tabsDefault[2].index, 2);
  assert.equal(tabsDefault[2].contextIndex, 1);
  assert.equal(tabsDefault[2].url, "https://console.internal.test/orders");

  const tabsWithQuery = await mod.listTabs(fakeBrowser, { keepQuery: true });
  assert.ok(tabsWithQuery[0].url.includes("token=secret123"));

  const foundBySub = await mod.findTabs(fakeBrowser, { match: "pw-chrome" });
  assert.equal(foundBySub.length, 1);
  assert.equal(foundBySub[0].index, 0);
  assert.equal(typeof foundBySub[0].page.url, "function");

  const foundByRegex = await mod.findTabs(fakeBrowser, { title: /orders/i });
  assert.equal(foundByRegex.length, 1);
  assert.equal(foundByRegex[0].index, 2);

  // 9. getEndpointInfo + connectSession allTabs/resume arg wiring & safe detach.
  const fakePwChromeCli = path.join(workDir, "fake-pw-chrome-dual.sh");
  const fakePwLibPath = path.join(workDir, "fake-pw-lib-dual.cjs");
  const argLogPath = path.join(workDir, "pw-chrome-args.log");

  fs.writeFileSync(
    fakePwLibPath,
    `module.exports = {
      chromium: {
        connect: async () => ({
          contexts: () => [{
            pages: () => [
              { url: () => "https://a.test/home", title: async () => "Home", isClosed: () => false, on: () => {} },
              { url: () => "https://github.com/mingmxren/pw-chrome", title: async () => "PW Repo", isClosed: () => false, on: () => {} },
            ],
            newPage: async () => ({ url: () => "about:blank", title: async () => "", isClosed: () => false, on: () => {} }),
          }],
          close: async () => {},
        }),
      },
    };\n`
  );
  fs.writeFileSync(
    fakePwChromeCli,
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(argLogPath)}
if [ "$1" = "endpoint" ]; then
  if [ "$2" = "@all" ]; then
    printf '{"session":"all-s","mode":"all-tabs","endpoint":"ws://fake","playwright_lib":"%s","profile_dir":"","profile_name":"@all","cdp_url":"remote-debugging://chrome"}\\n' ${JSON.stringify(fakePwLibPath)}
  else
    printf '{"session":"work-s","mode":"session","endpoint":"ws://fake","playwright_lib":"%s","profile_dir":"Profile 1","profile_name":"Work"}\\n' ${JSON.stringify(fakePwLibPath)}
  fi
fi
`,
    { mode: 0o755 }
  );

  const resEp = mod.getEndpointInfo({
    profile: "Work",
    session: "work-s",
    resume: true,
    pwChromeBin: fakePwChromeCli,
  });
  assert.equal(resEp.mode, "session");

  const allConn = await mod.connectSession({
    allTabs: true,
    allowAllProfiles: true,
    session: "all-s",
    tabMatch: "pw-chrome",
    pwChromeBin: fakePwChromeCli,
    trackEvents: false,
    trackNetworkErrors: false,
  });
  assert.equal(allConn.info.mode, "all-tabs");
  assert.equal(allConn.page.url(), "https://github.com/mingmxren/pw-chrome");
  assert.equal((await allConn.listTabs()).length, 2);

  let closeErr = null;
  try {
    await allConn.detach({ closeTabs: true });
  } catch (e) {
    closeErr = e;
  }
  assert.ok(closeErr && /refusing closeTabs=true/.test(closeErr.message));

  await allConn.detach();
  const loggedLines = fs.readFileSync(argLogPath, "utf8").trim().split("\n");
  assert.ok(loggedLines[0].includes("endpoint Work --session=work-s --resume --json"));
  assert.ok(loggedLines[1].includes("endpoint @all --session=all-s --tab-match=pw-chrome --allow-all-profiles --json"));
  assert.ok(loggedLines[2] === "detach @all --session=all-s");

  console.log("PASS: pw_helper_test.mjs (all assertions passed)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
