#!/usr/bin/env node
/**
 * native-host.mjs - Chrome Native Messaging Host & Per-Profile Single-Tab CDP Relay for pw-chrome.
 *
 * Slim CLI entrypoint (`serve`, `stage-download`, `snapshot-downloads`, `install`, `uninstall`,
 * `status`, `discover`) + complete backward-compatible re-export facade over `lib/*.mjs`.
 *
 * IMPORTANT: stdout is strictly reserved for the Native Messaging binary framing protocol
 * when running `serve`. Never write logs to process.stdout in daemon mode.
 */

import fs from "node:fs";
import path from "node:path";

import {
  defaultDataDir,
  defaultStateDir,
  expandTilde,
  isExecutedDirectly,
} from "./lib/browsers.mjs";
import {
  ALWAYS_BLOCKED_CDP_METHODS,
  BROWSER_STATE_MUTATION_CDP_METHODS,
  CdpSessionPipeline,
  PIPELINE_BARRIER_BYPASS_METHODS,
  UNSUPPORTED_BROWSER_CDP_METHODS,
  checkCdpMethodPolicy,
  checkDomainPolicy,
  checkExpectedTarget,
  enrichSessionCdpError,
  normalizeDomainPolicy,
  parseBrowserVersionInfo,
  redactHeaders,
  redactUrlSecrets,
} from "./lib/cdp-policy.mjs";
import { TelemetryBuffer } from "./lib/telemetry.mjs";
import {
  DownloadStager,
  findCompletedDownloadFile,
  resolveProfileDownloadDir,
  runSnapshotDownloadsWorker,
  runStageDownloadWorker,
  runStageWorkerOutOfProcess,
} from "./lib/download-stager.mjs";
import {
  BridgeSingleTabProxy,
  TabAttachmentRegistry,
} from "./lib/cdp-proxy.mjs";
import {
  BRIDGE_CWS_EXT_ID,
  BRIDGE_CWS_STORE_URL,
  BRIDGE_EXT_ID,
  BRIDGE_GITHUB_URL,
  BRIDGE_HOST_NAME,
  BRIDGE_RELEASES_URL,
  BridgeServer,
  DEFAULT_MAX_LOG_BYTES,
  NativeMessageDecoder,
  bridgeInstallStatus,
  bridgePaths,
  bridgeRpc,
  createBridgeServer,
  createNativeMessagingBridge,
  encodeNativeMessage,
  ensurePrivateDirSync,
  findBridgeForProfile,
  findProfileDirByStorageProbe,
  formatBridgeTabTable,
  installAllBridges,
  installBridge,
  installedAllowedExtIds,
  isBridgeExtInstalledInProfile,
  knownBridgeExtIds,
  listLiveBridges,
  nativeHostLauncherPath,
  nativeMessagingManifestPath,
  readChromeProfileInfos,
  resolveBridgeTarget,
  rotateLogIfNeeded,
  uninstallBridge,
} from "./lib/bridge-server.mjs";

export {
  ALWAYS_BLOCKED_CDP_METHODS,
  BRIDGE_CWS_EXT_ID,
  BRIDGE_CWS_STORE_URL,
  BRIDGE_EXT_ID,
  BRIDGE_GITHUB_URL,
  BRIDGE_HOST_NAME,
  BRIDGE_RELEASES_URL,
  BROWSER_STATE_MUTATION_CDP_METHODS,
  BridgeServer,
  BridgeSingleTabProxy,
  CdpSessionPipeline,
  DEFAULT_MAX_LOG_BYTES,
  DownloadStager,
  NativeMessageDecoder,
  PIPELINE_BARRIER_BYPASS_METHODS,
  TabAttachmentRegistry,
  TelemetryBuffer,
  UNSUPPORTED_BROWSER_CDP_METHODS,
  bridgeInstallStatus,
  bridgePaths,
  bridgeRpc,
  checkCdpMethodPolicy,
  checkDomainPolicy,
  checkExpectedTarget,
  createBridgeServer,
  createNativeMessagingBridge,
  defaultDataDir,
  defaultStateDir,
  encodeNativeMessage,
  enrichSessionCdpError,
  findBridgeForProfile,
  findCompletedDownloadFile,
  findProfileDirByStorageProbe,
  formatBridgeTabTable,
  installAllBridges,
  installBridge,
  installedAllowedExtIds,
  isBridgeExtInstalledInProfile,
  knownBridgeExtIds,
  listLiveBridges,
  nativeHostLauncherPath,
  nativeMessagingManifestPath,
  normalizeDomainPolicy,
  parseBrowserVersionInfo,
  readChromeProfileInfos,
  redactHeaders,
  redactUrlSecrets,
  resolveBridgeTarget,
  resolveProfileDownloadDir,
  rotateLogIfNeeded,
  runSnapshotDownloadsWorker,
  runStageDownloadWorker,
  runStageWorkerOutOfProcess,
  uninstallBridge,
};

// ---------------------------------------------------------------------------
// Native Messaging Daemon & Management CLI Entrypoints
// ---------------------------------------------------------------------------

function parseCliOpts(argv) {
  const opts = {
    browser: "chrome",
    stateDir: defaultStateDir(),
    dataDir: defaultDataDir(),
    userDataDir: "",
    extensionSourceDir: "",
    extraExtensionIds: [],
    allBrowsers: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--all-browsers") opts.allBrowsers = true;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--browser=")) opts.browser = arg.slice("--browser=".length);
    else if (arg === "--browser" && argv[i + 1]) opts.browser = argv[++i];
    else if (arg.startsWith("--state-dir=")) opts.stateDir = expandTilde(arg.slice("--state-dir=".length));
    else if (arg === "--state-dir" && argv[i + 1]) opts.stateDir = expandTilde(argv[++i]);
    else if (arg.startsWith("--data-dir=")) opts.dataDir = expandTilde(arg.slice("--data-dir=".length));
    else if (arg === "--data-dir" && argv[i + 1]) opts.dataDir = expandTilde(argv[++i]);
    else if (arg.startsWith("--user-data-dir=")) opts.userDataDir = expandTilde(arg.slice("--user-data-dir=".length));
    else if (arg === "--user-data-dir" && argv[i + 1]) opts.userDataDir = expandTilde(argv[++i]);
    else if (arg.startsWith("--extension-dir=")) opts.extensionSourceDir = expandTilde(arg.slice("--extension-dir=".length));
    else if (arg === "--extension-dir" && argv[i + 1]) opts.extensionSourceDir = expandTilde(argv[++i]);
    else if (arg.startsWith("--extra-ext-id=")) opts.extraExtensionIds.push(arg.slice("--extra-ext-id=".length));
    else if (arg === "--extra-ext-id" && argv[i + 1]) opts.extraExtensionIds.push(argv[++i]);
    else if (arg.startsWith("--extra-extension-id=")) opts.extraExtensionIds.push(arg.slice("--extra-extension-id=".length));
    else if (arg === "--extra-extension-id" && argv[i + 1]) opts.extraExtensionIds.push(argv[++i]);
  }
  return opts;
}

async function runServe(argv) {
  const opts = parseCliOpts(argv);
  const { browser, stateDir, userDataDir, extraExtensionIds } = opts;

  const logPath = path.join(stateDir, "bridges", "native-host.log");
  ensurePrivateDirSync(path.dirname(logPath));
  rotateLogIfNeeded(logPath);

  let logWrites = 0;
  const log = (line) => {
    try {
      if (++logWrites % 100 === 0) rotateLogIfNeeded(logPath);
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] pid=${process.pid} ${line}\n`, { mode: 0o600 });
    } catch {}
  };

  let shuttingDown = false;
  let server = null;
  const shutdown = (pipeAlive) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const closeJob = server ? server.close({ pipeAlive }).catch(() => {}) : Promise.resolve();
    void closeJob.finally(() => process.exit(0));
  };

  server = new BridgeServer({
    sendExtensionMessage: (obj) => {
      try {
        process.stdout.write(encodeNativeMessage(obj));
      } catch (err) {
        log(`stdout write error: ${err?.message || err}`);
        shutdown(false);
      }
    },
    stateDir,
    browser,
    userDataDir,
    extraExtensionIds,
    log,
  });

  server.on("socket-lost", () => shutdown(false));

  const decoder = new NativeMessageDecoder();
  decoder.on("message", (msg) => {
    void server.handleExtensionMessage(msg).catch((err) => {
      log(`handleExtensionMessage error: ${err?.message || err}`);
    });
  });
  decoder.on("error", (err) => {
    log(`decoder error: ${err?.message || err}`);
    if (err?.fatal) shutdown(false);
  });

  process.stdout.on("error", (err) => {
    log(`stdout stream error: ${err?.message || err}`);
    shutdown(false);
  });
  process.stdin.on("data", (chunk) => decoder.push(chunk));
  process.stdin.on("end", () => shutdown(false));
  process.stdin.on("close", () => shutdown(false));
  process.on("SIGTERM", () => shutdown(true));
  process.on("SIGINT", () => shutdown(true));
  process.stdin.resume();

  log(`started browser=${browser} userDataDir=${userDataDir}`);
}

async function runCliSubcommand(sub, rest) {
  if (sub === "serve") {
    await runServe(rest);
    return;
  }
  if (sub === "stage-download") {
    await runStageDownloadWorker();
    return;
  }
  if (sub === "snapshot-downloads") {
    await runSnapshotDownloadsWorker();
    return;
  }
  if (sub === "install") {
    const opts = parseCliOpts(rest);
    const out = opts.allBrowsers
      ? installAllBridges({
          stateDir: opts.stateDir,
          dataDir: opts.dataDir,
          extraExtensionIds: opts.extraExtensionIds,
          extensionSourceDir: opts.extensionSourceDir,
        })
      : installBridge({
          browser: opts.browser,
          userDataDir: opts.userDataDir,
          stateDir: opts.stateDir,
          dataDir: opts.dataDir,
          extraExtensionIds: opts.extraExtensionIds,
          extensionSourceDir: opts.extensionSourceDir,
        });
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return;
  }
  if (sub === "uninstall") {
    const opts = parseCliOpts(rest);
    const out = uninstallBridge({ browser: opts.browser, dataDir: opts.dataDir });
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return;
  }
  if (sub === "status") {
    const opts = parseCliOpts(rest);
    const st = bridgeInstallStatus({ browser: opts.browser, dataDir: opts.dataDir });
    const online = await listLiveBridges(opts.stateDir, {
      browser: opts.browser,
      userDataDir: opts.userDataDir,
      dataDir: opts.dataDir,
    });
    process.stdout.write(JSON.stringify({ ...st, online }, null, 2) + "\n");
    return;
  }
  if (sub === "discover") {
    const opts = parseCliOpts(rest);
    const online = await listLiveBridges(opts.stateDir, {
      browser: rest.some((a) => a.startsWith("--browser")) ? opts.browser : "",
      userDataDir: opts.userDataDir,
      dataDir: opts.dataDir,
    });
    process.stdout.write(JSON.stringify({ ok: true, count: online.length, bridges: online }, null, 2) + "\n");
    return;
  }

  process.stderr.write(
    "usage: native-host.mjs <serve|stage-download|snapshot-downloads|install|uninstall|status|discover> [options]\n"
  );
  process.exit(1);
}

if (isExecutedDirectly(import.meta.url)) {
  const [sub, ...rest] = process.argv.slice(2);
  runCliSubcommand(sub, rest).catch((err) => {
    if (sub === "stage-download") {
      process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n");
    } else if (sub === "snapshot-downloads") {
      process.stdout.write(JSON.stringify({ ok: false, entries: [], error: err?.message || String(err) }) + "\n");
    } else {
      process.stderr.write(`pw-chrome native-host error: ${err?.message || err}\n`);
    }
    process.exit(1);
  });
}
