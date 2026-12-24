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

  console.log("PASS: pw_helper_test.mjs (all assertions passed)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
