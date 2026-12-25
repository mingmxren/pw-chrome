#!/usr/bin/env node
/**
 * pw-chrome.mjs (v3) - Pure Node.js CLI for real Chrome/Edge automation via PW Browser Bridge.
 *
 * Connects to Chrome/Edge profiles exclusively through the built-in MV3 Native Messaging Bridge
 * (`extension/` + `native-host.mjs`), providing:
 *   - Per-profile hard isolation with zero tokens.env and zero remote-debugging dialogs.
 *   - Automatic profile identification via Local Extension Settings storage probe.
 *   - On-demand auto-launch of installed profiles when their Chrome window is closed.
 *   - Instant tab listing/focus/close/new (0 tabs attached) and silent single-tab existing-tab
 *     Playwright control (`--tab` / `--tab-match`) that never auto-closes user tabs.
 *   - Colored Tab Group session sandboxing (`--session`) with extension-managed TTL expiry,
 *     live provenance visibility in the popup, and 0-orphan auto-cleanup on detach/expiry.
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DEFAULT_KEEP_TTL_MS, DEFAULT_TEMP_TTL_MS, parseDurationMs } from "./lib/ipc.mjs";
import {
  BRIDGE_CWS_EXT_ID,
  BRIDGE_CWS_STORE_URL,
  BRIDGE_EXT_ID,
  BRIDGE_GITHUB_URL,
  BRIDGE_HOST_NAME,
  BRIDGE_RELEASES_URL,
  bridgeInstallStatus,
  bridgeRpc,
  defaultDataDir,
  findBridgeForProfile,
  formatBridgeTabTable,
  installBridge,
  isBridgeExtInstalledInProfile,
  listLiveBridges,
  uninstallBridge,
} from "./native-host.mjs";

const SCRIPT_PATH = fs.realpathSync(fileURLToPath(import.meta.url));
const LAUNCHER_MARKER = "# pw-chrome-launcher-v1";
const DEFAULT_LAUNCH_TIMEOUT_MS = 12000;

const SUPPORTED_BROWSERS = new Set([
  "chrome",
  "chrome-beta",
  "chrome-dev",
  "chrome-canary",
  "msedge",
  "msedge-beta",
  "msedge-dev",
  "msedge-canary",
]);
const SUPPORTED_COLORS = new Set([
  "blue",
  "green",
  "orange",
  "purple",
  "cyan",
  "pink",
  "yellow",
  "red",
  "grey",
]);

// ---------------------------------------------------------------------------
// Basic Helpers & Runtime Environment
// ---------------------------------------------------------------------------

class CliError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.exitCode = code;
  }
}

function die(msg, code = 1) {
  throw new CliError(msg, code);
}

function ensureRuntimePath() {
  if (process.platform === "win32") return;
  const extras = [path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const cur = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const d of extras) {
    if (!cur.includes(d) && fs.existsSync(d)) cur.push(d);
  }
  process.env.PATH = cur.join(path.delimiter);
}

function expandTilde(p) {
  if (!p) return "";
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseBool(raw, label = "boolean") {
  const s = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  die(`invalid ${label} value: ${raw}`);
}

function parseNonNegInt(raw, label = "integer") {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) die(`invalid non-negative ${label} value: ${raw}`);
  return Number.parseInt(s, 10);
}

function sanitizeKey(raw) {
  const clean = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return clean || "unknown";
}

function shortHash(raw, len = 10) {
  return crypto.createHash("sha256").update(String(raw || "")).digest("hex").slice(0, len);
}

function findInPath(cmd) {
  if (!cmd) return null;
  if (cmd.includes("/") || (process.platform === "win32" && cmd.includes("\\"))) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
      return cmd;
    } catch {
      return null;
    }
  }
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".cmd", ".exe", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

function formatTable(rows) {
  if (rows.length === 0) return "";
  const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const widths = Array.from({ length: colCount }, (_, c) =>
    rows.reduce((m, r) => Math.max(m, String(r[c] ?? "").length), 0)
  );
  return rows
    .map((r) =>
      r
        .map((v, i) => (i < r.length - 1 ? String(v ?? "").padEnd(widths[i], " ") : String(v ?? "")))
        .join("  ")
    )
    .join("\n");
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {}
  fs.renameSync(tmp, filePath);
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\"'\"'")}'`;
}

// ---------------------------------------------------------------------------
// Paths, Browser Binary Discovery & Configuration
// ---------------------------------------------------------------------------

function runtimePaths(env = process.env) {
  const cfgRoot = env.XDG_CONFIG_HOME
    ? expandTilde(env.XDG_CONFIG_HOME)
    : path.join(os.homedir(), ".config");
  const stateRoot = env.XDG_STATE_HOME
    ? expandTilde(env.XDG_STATE_HOME)
    : path.join(os.homedir(), ".local", "state");
  const cacheRoot = env.XDG_CACHE_HOME
    ? expandTilde(env.XDG_CACHE_HOME)
    : path.join(os.homedir(), ".cache");
  const configDir = path.join(cfgRoot, "playwright-chrome");
  return {
    configDir,
    configFile: env.PW_CHROME_CONFIG_FILE ? expandTilde(env.PW_CHROME_CONFIG_FILE) : path.join(configDir, "config.json"),
    localConfigFile: env.PW_CHROME_LOCAL_CONFIG_FILE
      ? expandTilde(env.PW_CHROME_LOCAL_CONFIG_FILE)
      : path.join(configDir, "config.local.json"),
    stateDir: env.PW_CHROME_STATE_DIR ? expandTilde(env.PW_CHROME_STATE_DIR) : path.join(stateRoot, "pw-chrome"),
    dataDir: defaultDataDir(env),
    outputDir: env.PLAYWRIGHT_MCP_OUTPUT_DIR ? expandTilde(env.PLAYWRIGHT_MCP_OUTPUT_DIR) : path.join(cacheRoot, "pw-chrome"),
    binDir: env.PW_CHROME_BIN_DIR ? expandTilde(env.PW_CHROME_BIN_DIR) : path.join(os.homedir(), ".local", "bin"),
    pwCliBin: env.PW_CHROME_BIN || "playwright-cli",
  };
}

function defaultUserDataDirForBrowser(browser) {
  const home = os.homedir();
  if (process.platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    const map = {
      chrome: path.join(base, "Google", "Chrome"),
      "chrome-beta": path.join(base, "Google", "Chrome Beta"),
      "chrome-dev": path.join(base, "Google", "Chrome Dev"),
      "chrome-canary": path.join(base, "Google", "Chrome Canary"),
      msedge: path.join(base, "Microsoft Edge"),
      "msedge-beta": path.join(base, "Microsoft Edge Beta"),
      "msedge-dev": path.join(base, "Microsoft Edge Dev"),
      "msedge-canary": path.join(base, "Microsoft Edge Canary"),
    };
    return map[browser] || "";
  }
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const map = {
      chrome: path.join(localApp, "Google", "Chrome", "User Data"),
      "chrome-beta": path.join(localApp, "Google", "Chrome Beta", "User Data"),
      "chrome-dev": path.join(localApp, "Google", "Chrome Dev", "User Data"),
      "chrome-canary": path.join(localApp, "Google", "Chrome SxS", "User Data"),
      msedge: path.join(localApp, "Microsoft", "Edge", "User Data"),
      "msedge-beta": path.join(localApp, "Microsoft", "Edge Beta", "User Data"),
      "msedge-dev": path.join(localApp, "Microsoft", "Edge Dev", "User Data"),
      "msedge-canary": path.join(localApp, "Microsoft", "Edge SxS", "User Data"),
    };
    return map[browser] || "";
  }
  const cfgHome = process.env.CHROME_CONFIG_HOME || process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const map = {
    chrome: path.join(cfgHome, "google-chrome"),
    "chrome-beta": path.join(cfgHome, "google-chrome-beta"),
    "chrome-dev": path.join(cfgHome, "google-chrome-unstable"),
    "chrome-canary": path.join(cfgHome, "google-chrome-canary"),
    msedge: path.join(cfgHome, "microsoft-edge"),
    "msedge-beta": path.join(cfgHome, "microsoft-edge-beta"),
    "msedge-dev": path.join(cfgHome, "microsoft-edge-dev"),
    "msedge-canary": path.join(cfgHome, "microsoft-edge-canary"),
  };
  return map[browser] || "";
}

function browserExecutableFor(browser, env = process.env) {
  if (env.PW_CHROME_BROWSER_BIN) {
    const explicit = expandTilde(env.PW_CHROME_BROWSER_BIN);
    return fs.existsSync(explicit) ? explicit : findInPath(explicit);
  }
  if (process.platform === "darwin") {
    const map = {
      chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "chrome-beta": "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
      "chrome-dev": "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
      "chrome-canary": "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      msedge: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "msedge-beta": "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
      "msedge-dev": "/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev",
      "msedge-canary": "/Applications/Microsoft Edge Canary.app/Contents/MacOS/Microsoft Edge Canary",
    };
    const p = map[browser];
    return p && fs.existsSync(p) ? p : null;
  }
  if (process.platform === "win32") {
    const pf = env["ProgramFiles"] || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localApp = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const relMap = {
      chrome: ["Google\\Chrome\\Application\\chrome.exe"],
      "chrome-beta": ["Google\\Chrome Beta\\Application\\chrome.exe"],
      "chrome-dev": ["Google\\Chrome Dev\\Application\\chrome.exe"],
      "chrome-canary": ["Google\\Chrome SxS\\Application\\chrome.exe"],
      msedge: ["Microsoft\\Edge\\Application\\msedge.exe"],
      "msedge-beta": ["Microsoft\\Edge Beta\\Application\\msedge.exe"],
      "msedge-dev": ["Microsoft\\Edge Dev\\Application\\msedge.exe"],
      "msedge-canary": ["Microsoft\\Edge SxS\\Application\\msedge.exe"],
    };
    for (const rel of relMap[browser] || []) {
      for (const root of [pf, pf86, localApp]) {
        const p = path.join(root, rel);
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  }
  const cmdMap = {
    chrome: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"],
    "chrome-beta": ["google-chrome-beta"],
    "chrome-dev": ["google-chrome-unstable"],
    "chrome-canary": ["google-chrome-canary"],
    msedge: ["microsoft-edge", "microsoft-edge-stable"],
    "msedge-beta": ["microsoft-edge-beta"],
    "msedge-dev": ["microsoft-edge-dev"],
    "msedge-canary": ["microsoft-edge-canary"],
  };
  for (const cmd of cmdMap[browser] || []) {
    const hit = findInPath(cmd);
    if (hit) return hit;
  }
  return null;
}

function readJsonObject(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    die(`cannot read config file ${filePath}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    die(`invalid JSON in config file ${filePath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    die(`config file must contain a JSON object: ${filePath}`);
  }
  return parsed;
}

function loadConfig({ browserOverride = "", userDataDirOverride = "" } = {}) {
  const paths = runtimePaths();
  const baseObj = readJsonObject(paths.configFile) || {};
  const localObj = readJsonObject(paths.localConfigFile) || {};
  const merged = {
    ...baseObj,
    ...localObj,
    session_colors: {
      ...(baseObj.session_colors && typeof baseObj.session_colors === "object" ? baseObj.session_colors : {}),
      ...(localObj.session_colors && typeof localObj.session_colors === "object" ? localObj.session_colors : {}),
    },
  };

  const browser = String(browserOverride || process.env.PW_CHROME_BROWSER || merged.browser || "chrome")
    .trim()
    .toLowerCase();
  if (!SUPPORTED_BROWSERS.has(browser)) {
    die(`unsupported browser '${browser}' (supported: ${[...SUPPORTED_BROWSERS].join(", ")})`);
  }

  let userDataDir = expandTilde(
    userDataDirOverride || process.env.PW_CHROME_USER_DATA_DIR || merged.user_data_dir || ""
  );
  const customUserDataDir = Boolean(userDataDir);
  if (!userDataDir) {
    userDataDir = defaultUserDataDirForBrowser(browser);
  }

  const protectedProfiles =
    process.env.PW_CHROME_PROTECTED_PROFILES !== undefined
      ? process.env.PW_CHROME_PROTECTED_PROFILES.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : Array.isArray(merged.protected_profiles)
        ? merged.protected_profiles.map((s) => String(s).trim()).filter(Boolean)
        : [];

  const background =
    process.env.PW_CHROME_BACKGROUND !== undefined
      ? parseBool(process.env.PW_CHROME_BACKGROUND, "PW_CHROME_BACKGROUND")
      : merged.background !== false;

  const rawTtlEnv = String(process.env.PW_CHROME_TTL ?? "").trim();
  const rawIdleEnv = String(process.env.PW_CHROME_IDLE_TIMEOUT_MS ?? "").trim();
  const idleTimeoutMs =
    rawTtlEnv !== ""
      ? parseDurationMs(rawTtlEnv, "PW_CHROME_TTL")
      : rawIdleEnv !== ""
        ? parseDurationMs(rawIdleEnv, "PW_CHROME_IDLE_TIMEOUT_MS")
        : merged.idle_timeout_ms !== undefined && merged.idle_timeout_ms !== null
          ? parseDurationMs(merged.idle_timeout_ms, "idle_timeout_ms")
          : null;

  const tempTtlMs =
    merged.temp_ttl_ms !== undefined && merged.temp_ttl_ms !== null
      ? parseDurationMs(merged.temp_ttl_ms, "temp_ttl_ms")
      : null;

  const keepTtlMs =
    merged.keep_ttl_ms !== undefined && merged.keep_ttl_ms !== null
      ? parseDurationMs(merged.keep_ttl_ms, "keep_ttl_ms")
      : null;

  const launchTimeoutMs =
    process.env.PW_CHROME_LAUNCH_TIMEOUT_MS !== undefined
      ? parseNonNegInt(process.env.PW_CHROME_LAUNCH_TIMEOUT_MS, "PW_CHROME_LAUNCH_TIMEOUT_MS")
      : DEFAULT_LAUNCH_TIMEOUT_MS;

  return {
    paths,
    browser,
    userDataDir,
    customUserDataDir,
    defaultProfile: String(process.env.PW_CHROME_DEFAULT_PROFILE || merged.default_profile || "").trim(),
    protectedProfiles,
    background,
    idleTimeoutMs,
    tempTtlMs,
    keepTtlMs,
    launchTimeoutMs,
    sessionColors: merged.session_colors || {},
  };
}

function resolveSessionTtlMs(cfg, opts, mode) {
  if (opts?.idleTimeoutMs !== null && opts?.idleTimeoutMs !== undefined) {
    return opts.idleTimeoutMs;
  }
  if (cfg.idleTimeoutMs !== null && cfg.idleTimeoutMs !== undefined) {
    return cfg.idleTimeoutMs;
  }
  if (mode === "temp-group") {
    return cfg.tempTtlMs !== null && cfg.tempTtlMs !== undefined ? cfg.tempTtlMs : DEFAULT_TEMP_TTL_MS;
  }
  return cfg.keepTtlMs !== null && cfg.keepTtlMs !== undefined ? cfg.keepTtlMs : DEFAULT_KEEP_TTL_MS;
}

// ---------------------------------------------------------------------------
// Chrome Profiles & Session Naming
// ---------------------------------------------------------------------------

function readChromeProfiles(cfg) {
  const lsFile = path.join(cfg.userDataDir, "Local State");
  if (!fs.existsSync(lsFile)) {
    die(`Chrome Local State not found: ${lsFile}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lsFile, "utf8"));
  } catch (err) {
    die(`failed to parse ${lsFile}: ${err.message}`);
  }
  const cache = parsed?.profile?.info_cache || {};
  return Object.entries(cache)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dir, info]) => ({
      dir,
      name: String(info?.name || dir),
      bridgeInstalled: isBridgeExtInstalledInProfile(path.join(cfg.userDataDir, dir)),
    }));
}

function isProtectedProfile(profile, cfg) {
  const prot = new Set(cfg.protectedProfiles.map((s) => s.toLowerCase()));
  return prot.has(profile.dir.toLowerCase()) || prot.has(profile.name.toLowerCase());
}

function assertProfileAllowed(profile, cfg, allowProtected) {
  if (isProtectedProfile(profile, cfg) && !allowProtected) {
    die(
      `refusing to access protected profile '${profile.name}' (${profile.dir}); pass --allow-protected (or --allow-personal) if explicitly requested`
    );
  }
}

function resolveProfile(query, cfg, profiles) {
  let target = String(query || "").trim();
  if (target === "@default") {
    if (!cfg.defaultProfile) {
      die("no default_profile configured (run 'pw-chrome configure --default-profile NAME --write')");
    }
    target = cfg.defaultProfile;
  }
  const qLow = target.toLowerCase();
  const byDir = profiles.filter((p) => p.dir.toLowerCase() === qLow);
  if (byDir.length === 1) return byDir[0];
  const byName = profiles.filter((p) => p.name.toLowerCase() === qLow);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    die(
      `ambiguous Chrome profile name '${target}' matches: ${byName.map((p) => p.dir).join(", ")} (pass the directory name instead)`
    );
  }
  die(`Chrome profile not found: ${target} (run 'pw-chrome profiles' to list)`);
}

async function resolveTargetProfile(query, cfg, { allowProtected = false } = {}) {
  const profiles = readChromeProfiles(cfg);
  if (query) {
    const profile = resolveProfile(query, cfg, profiles);
    assertProfileAllowed(profile, cfg, allowProtected);
    return profile;
  }
  if (cfg.defaultProfile) {
    const profile = resolveProfile(cfg.defaultProfile, cfg, profiles);
    assertProfileAllowed(profile, cfg, allowProtected);
    return profile;
  }
  const live = await listLiveBridges(cfg.paths.stateDir, { userDataDir: cfg.userDataDir });
  const allowedOnline = live.filter((b) => {
    if (!b.profileDir) return false;
    const p = profiles.find((x) => x.dir.toLowerCase() === b.profileDir.toLowerCase());
    return p && (allowProtected || !isProtectedProfile(p, cfg));
  });
  if (allowedOnline.length === 1) {
    return profiles.find((x) => x.dir.toLowerCase() === allowedOnline[0].profileDir.toLowerCase());
  }
  die(
    "specify a Chrome profile (e.g. 'pw-chrome tabs Work') or set a default via 'pw-chrome configure --default-profile NAME --write'"
  );
}

function lookupSessionColor(profile, cfg) {
  for (const key of [profile.name, profile.dir]) {
    if (!key) continue;
    const val = cfg.sessionColors[key];
    if (val && SUPPORTED_COLORS.has(String(val).toLowerCase())) {
      return String(val).toLowerCase();
    }
  }
  return "blue";
}

function conversationRawId() {
  return process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.CLAUDE_SESSION_ID || process.env.CODEX_THREAD_ID || "";
}

function conversationScopeId() {
  const raw = conversationRawId();
  if (!raw) return "";
  return shortHash(raw, 6);
}

function slugifySessionPart(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function defaultSessionName(profile, { sharedSession = false } = {}) {
  const base = slugifySessionPart(profile.name) || slugifySessionPart(profile.dir) || "chrome";
  if (sharedSession) return base;
  const scope = conversationScopeId();
  return scope ? `${base}-${scope}` : base;
}

function defaultBridgeTabSessionName(profile, tabId, { sharedSession = false } = {}) {
  const base = slugifySessionPart(profile.name) || slugifySessionPart(profile.dir) || "chrome";
  const prefix = `bridge-tab-${base}-${tabId}`;
  if (sharedSession) return prefix;
  const scope = conversationScopeId();
  return scope ? `${prefix}-${scope}` : prefix;
}

function isProtectedTabMode(mode) {
  return mode === "existing-tab" || mode === "bridge-tab";
}

function profileSessionBase(profile) {
  return slugifySessionPart(profile.name) || slugifySessionPart(profile.dir) || "chrome";
}

function shouldCloseTabsOnDisconnect(opts) {
  if (opts.keepOpen === true) return false;
  if (opts.keepOpen === false) return true;
  if (opts.background === false) return false;
  return true;
}

// ---------------------------------------------------------------------------
// On-Demand Bridge Discovery & Profile Auto-Launch
// ---------------------------------------------------------------------------

async function ensureProfileBridge(cfg, profile, { allowLaunch = true } = {}) {
  const existing = await findBridgeForProfile(cfg.paths.stateDir, profile, { userDataDir: cfg.userDataDir });
  if (existing) return existing;

  const st = bridgeInstallStatus({ browser: cfg.browser, dataDir: cfg.paths.dataDir });
  if (!st.installed) {
    die(
      `pw-chrome Native Messaging host is not registered. Run 'pw-chrome bridge install', then install PW Browser Bridge in profile '${profile.name}' (Chrome Web Store: ${BRIDGE_CWS_STORE_URL} or GitHub: ${BRIDGE_GITHUB_URL})`
    );
  }

  if (!profile.bridgeInstalled) {
    die(
      `PW Browser Bridge extension is not installed in profile '${profile.name}' (${profile.dir}). Install from Chrome Web Store (${BRIDGE_CWS_STORE_URL}) or download the unpacked extension from ${BRIDGE_RELEASES_URL} (${BRIDGE_GITHUB_URL}), then verify with 'pw-chrome bridge status'`
    );
  }

  if (!allowLaunch) {
    die(
      `profile '${profile.name}' (${profile.dir}) has PW Browser Bridge installed, but no Chrome window is open for it (remove --no-launch to auto-launch, or open that Chrome profile manually)`
    );
  }

  const exe = browserExecutableFor(cfg.browser);
  if (!exe) {
    die(
      `cannot locate '${cfg.browser}' executable to auto-launch profile '${profile.name}' (${profile.dir}); open that Chrome profile manually or set PW_CHROME_BROWSER_BIN`
    );
  }

  const t0 = Date.now();
  const args = [`--profile-directory=${profile.dir}`, "--no-first-run"];
  if (cfg.customUserDataDir) args.push(`--user-data-dir=${cfg.userDataDir}`);

  const child = spawn(exe, args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const deadline = t0 + cfg.launchTimeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const live = await findBridgeForProfile(cfg.paths.stateDir, profile, { userDataDir: cfg.userDataDir });
    if (live) {
      const elapsed = Date.now() - t0;
      console.error(`pw-chrome: launched '${profile.name}' (${profile.dir}) and connected bridge (${elapsed}ms)`);
      return live;
    }
  }

  die(
    `launched '${profile.name}' (${profile.dir}) but bridge did not connect within ${cfg.launchTimeoutMs}ms; check 'pw-chrome bridge status' or click Reconnect in the PW Browser Bridge popup`
  );
}

// ---------------------------------------------------------------------------
// Caller Provenance, Live Bridge Sessions & Cold-Start Lock
// ---------------------------------------------------------------------------

function detectActiveAgentRuntime(env = process.env) {
  if (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_AGENT) return "antigravity";
  if (env.CODEX_THREAD_ID || env.CODEX_CI || env.CODEX_SANDBOX_NETWORK_DISABLED) return "codex";
  if (env.CLAUDE_SESSION_ID || env.CLAUDECODE) return "claude";
  return "";
}

function buildCallerMeta({ label = "", mode = "temp-group", ttlMs = DEFAULT_TEMP_TTL_MS } = {}) {
  const runtime = detectActiveAgentRuntime() || "cli";
  const convId = conversationRawId();
  const rootConvId = process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID || "";
  const subagent = Boolean(runtime === "antigravity" && convId && rootConvId && rootConvId !== convId);
  const cwd = process.cwd();
  const workspace = path.basename(cwd) || cwd;
  const effectiveLabel = String(label || process.env.PW_CHROME_LABEL || "").trim();
  return {
    mode,
    agent: runtime,
    subagent,
    conversationId: convId,
    rootConversationId: subagent ? rootConvId : "",
    workspace,
    cwd,
    label: effectiveLabel,
    ttlMs,
  };
}

async function listAllLiveSessions(cfg, { profile = null } = {}) {
  const bridges = await listLiveBridges(cfg.paths.stateDir, { userDataDir: cfg.userDataDir });
  const targetBridges = profile
    ? bridges.filter(
        (b) =>
          (b.profileDir && b.profileDir.toLowerCase() === profile.dir.toLowerCase()) ||
          (b.profileName && b.profileName.toLowerCase() === profile.name.toLowerCase())
      )
    : bridges;
  const out = [];
  for (const bridge of targetBridges) {
    try {
      const res = await bridgeRpc(bridge, "GET", "/sessions", null, 3000);
      for (const s of res?.sessions || []) {
        out.push({ bridge, session: s });
      }
    } catch {}
  }
  return out;
}

async function withAttachLock(stateDir, session, cwd, fn) {
  const locksDir = path.join(stateDir, "locks");
  fs.mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const lockDir = path.join(locksDir, `${sanitizeKey(session)}__${shortHash(cwd, 8)}.lock`);

  let acquired = false;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, "pid"), `${process.pid}\n`, { mode: 0o600 });
      acquired = true;
      break;
    } catch {
      try {
        const pid = Number.parseInt(fs.readFileSync(path.join(lockDir, "pid"), "utf8"), 10);
        if (Number.isFinite(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
          } catch {
            fs.rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Playwright CLI Execution (CDP Transport Only)
// ---------------------------------------------------------------------------

function requirePlaywrightCli(cfg) {
  if (!findInPath(cfg.paths.pwCliBin)) {
    die(`missing required command: ${cfg.paths.pwCliBin} (install with: npm install -g @playwright/cli@latest)`);
  }
}

function runPwCli(cfg, args, { env = process.env, cwd = process.cwd(), inherit = false } = {}) {
  const res = spawnSync(cfg.paths.pwCliBin, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (res.error) die(`failed to execute ${cfg.paths.pwCliBin}: ${res.error.message}`);
  return {
    status: res.status ?? 1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

function listOpenSessions(cfg, { all = false, cwd = process.cwd() } = {}) {
  if (!findInPath(cfg.paths.pwCliBin)) return { browsers: [], servers: [] };
  const args = all ? ["list", "--all", "--json"] : ["list", "--json"];
  const res = runPwCli(cfg, args, { cwd });
  if (res.status !== 0 || !res.stdout.trim()) return { browsers: [], servers: [] };
  try {
    return JSON.parse(res.stdout);
  } catch {
    return { browsers: [], servers: [] };
  }
}

function sessionIsOpen(cfg, session, cwd = process.cwd()) {
  const data = listOpenSessions(cfg, { cwd });
  return Boolean((data.browsers || []).some((b) => b.name === session && b.status === "open"));
}

function attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl }) {
  fs.mkdirSync(cfg.paths.outputDir, { recursive: true, mode: 0o700 });
  const env = { ...process.env, PLAYWRIGHT_MCP_OUTPUT_DIR: cfg.paths.outputDir };
  const args = ["attach", `--cdp=${cdpUrl}`, `--session=${session}`];
  if (idleTimeoutMs > 0) args.push(`--idle-timeout=${idleTimeoutMs}`);

  const res = runPwCli(cfg, args, { env });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    die(`failed to attach bridge CDP session '${session}': ${detail}`);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Argument Parsing
// ---------------------------------------------------------------------------

function takeValue(argv, i, flag) {
  const a = argv[i];
  const eq = a.indexOf("=");
  if (eq !== -1) return { val: a.slice(eq + 1), next: i };
  if (i + 1 >= argv.length) die(`missing value for ${flag}`);
  return { val: argv[i + 1], next: i + 1 };
}

function parseSessionArgs(argv, { stopAtCommand = false } = {}) {
  const opts = {
    target: "",
    profileFlag: "",
    browser: "",
    userDataDir: "",
    session: "",
    sharedSession: false,
    color: "",
    label: "",
    background: null,
    keepOpen: null,
    allowProtected: false,
    allowLaunch: true,
    noTabGroup: false,
    idleTimeoutMs: null,
    tab: "",
    tabMatch: "",
    closeTabs: false,
    json: false,
    keepQuery: false,
    match: "",
    url: "",
    title: "",
    group: "",
    context: "",
    limit: 0,
    positionals: [],
    commandArgs: [],
  };

  let i = 0;
  if (i < argv.length && !argv[i].startsWith("-")) {
    opts.target = argv[i];
    i++;
  }

  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      opts.commandArgs.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("-")) {
      if (stopAtCommand) {
        opts.commandArgs.push(...argv.slice(i));
        break;
      }
      opts.positionals.push(a);
      continue;
    }
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    switch (name) {
      case "--profile":
      case "-p": {
        const r = takeValue(argv, i, name);
        opts.profileFlag = r.val;
        i = r.next;
        break;
      }
      case "--browser": {
        const r = takeValue(argv, i, name);
        opts.browser = r.val;
        i = r.next;
        break;
      }
      case "--user-data-dir": {
        const r = takeValue(argv, i, name);
        opts.userDataDir = r.val;
        i = r.next;
        break;
      }
      case "--session":
      case "-s": {
        const r = takeValue(argv, i, name);
        opts.session = r.val;
        i = r.next;
        break;
      }
      case "--shared-session":
        opts.sharedSession = true;
        break;
      case "--color": {
        const r = takeValue(argv, i, name);
        const color = r.val.trim().toLowerCase();
        if (!SUPPORTED_COLORS.has(color)) {
          die(`invalid --color value: ${r.val} (supported: ${[...SUPPORTED_COLORS].join(", ")})`);
        }
        opts.color = color;
        i = r.next;
        break;
      }
      case "--label":
      case "--note": {
        const r = takeValue(argv, i, name);
        opts.label = r.val.trim();
        i = r.next;
        break;
      }
      case "--foreground":
        opts.background = false;
        if (opts.keepOpen === null) opts.keepOpen = true;
        break;
      case "--background":
        opts.background = true;
        break;
      case "--keep-open":
        opts.keepOpen = true;
        break;
      case "--handoff":
        opts.background = false;
        opts.keepOpen = true;
        break;
      case "--close-on-stop":
      case "--no-keep-open":
        opts.keepOpen = false;
        break;
      case "--allow-protected":
      case "--allow-personal":
        opts.allowProtected = true;
        break;
      case "--no-launch":
        opts.allowLaunch = false;
        break;
      case "--no-tab-group":
        opts.noTabGroup = true;
        break;
      case "--ttl":
      case "--idle-timeout": {
        const r = takeValue(argv, i, name);
        try {
          opts.idleTimeoutMs = parseDurationMs(r.val, name);
        } catch (err) {
          die(err.message);
        }
        i = r.next;
        break;
      }
      case "--tab": {
        const r = takeValue(argv, i, name);
        opts.tab = r.val;
        i = r.next;
        break;
      }
      case "--tab-match": {
        const r = takeValue(argv, i, name);
        opts.tabMatch = r.val;
        i = r.next;
        break;
      }
      case "--close-tabs":
        opts.closeTabs = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--keep-query":
        opts.keepQuery = true;
        break;
      case "--match": {
        const r = takeValue(argv, i, name);
        opts.match = r.val;
        i = r.next;
        break;
      }
      case "--url": {
        const r = takeValue(argv, i, name);
        opts.url = r.val;
        i = r.next;
        break;
      }
      case "--title": {
        const r = takeValue(argv, i, name);
        opts.title = r.val;
        i = r.next;
        break;
      }
      case "--group": {
        const r = takeValue(argv, i, name);
        opts.group = r.val;
        i = r.next;
        break;
      }
      case "--context": {
        const r = takeValue(argv, i, name);
        opts.context = r.val;
        i = r.next;
        break;
      }
      case "--limit": {
        const r = takeValue(argv, i, name);
        opts.limit = parseNonNegInt(r.val, "--limit");
        i = r.next;
        break;
      }
      default:
        die(`unknown option: ${a}`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Commands: Core Browser Operations
// ---------------------------------------------------------------------------

async function cmdProfiles(argv) {
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profiles = readChromeProfiles(cfg);
  const liveBridges = await listLiveBridges(cfg.paths.stateDir, { userDataDir: cfg.userDataDir });
  const bridgeByDir = new Map(
    liveBridges.filter((b) => b.profileDir).map((b) => [b.profileDir.toLowerCase(), b])
  );
  const openNames = new Set(
    (listOpenSessions(cfg).browsers || []).filter((b) => b.status === "open").map((b) => b.name)
  );
  let defaultDir = "";
  if (cfg.defaultProfile) {
    try {
      defaultDir = resolveProfile(cfg.defaultProfile, cfg, profiles).dir;
    } catch {}
  }

  const items = profiles.map((p) => {
    const sess = defaultSessionName(p, { sharedSession: opts.sharedSession });
    const liveB = bridgeByDir.get(p.dir.toLowerCase()) || null;
    return {
      dir: p.dir,
      name: p.name,
      bridge_installed: p.bridgeInstalled,
      bridge_online: Boolean(liveB),
      protected: isProtectedProfile(p, cfg),
      session: sess,
      color: lookupSessionColor(p, cfg),
      status: openNames.has(sess) ? "open" : "closed",
      is_default: Boolean(defaultDir && p.dir === defaultDir),
    };
  });

  if (opts.json) {
    console.log(JSON.stringify(items, null, 2));
    return;
  }
  const rows = [
    ["DIR", "NAME", "BRIDGE", "GUARD", "SESSION", "STATUS"],
    ...items.map((x) => [
      x.dir,
      x.name,
      x.bridge_online ? "online" : x.bridge_installed ? "installed" : "no",
      x.protected ? "protected" : "-",
      x.session,
      x.status === "open" ? "open" : "-",
    ]),
  ];
  console.log(formatTable(rows));
}

async function cmdAttach(argv) {
  if (argv.length === 0) die("usage: pw-chrome attach <profile|@default> [options]");
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);

  const profile = await resolveTargetProfile(opts.profileFlag || opts.target, cfg, {
    allowProtected: opts.allowProtected,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const color = opts.color || lookupSessionColor(profile, cfg);

  if (opts.tab || opts.tabMatch) {
    if (opts.keepOpen === false) {
      die("refusing --no-keep-open/--close-on-stop when attaching an existing tab (existing user tabs are never auto-closed)");
    }
    const ttlMs = resolveSessionTtlMs(cfg, opts, "existing-tab");
    const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
      tab: opts.tab,
      match: opts.tabMatch,
      session: opts.session || "",
      sessionBase: profileSessionBase(profile),
      conversationScope: opts.sharedSession ? "" : conversationScopeId(),
      background: opts.background ?? cfg.background,
      meta: buildCallerMeta({ label: opts.label, mode: "existing-tab", ttlMs }),
    });
    const session =
      proxy.session ||
      opts.session ||
      defaultBridgeTabSessionName(profile, proxy.target.tabId, { sharedSession: opts.sharedSession });
    let res;
    try {
      res = attachCdpSession(cfg, { session, idleTimeoutMs: ttlMs, cdpUrl: proxy.wsUrl });
    } catch (err) {
      await bridgeRpc(bridge, "POST", "/session-close", {
        session,
        closeTabs: false,
        mode: "existing-tab",
      }).catch(() => {});
      throw err;
    }
    if (res.stdout) process.stdout.write(res.stdout);
    return;
  }

  const session = opts.session || defaultSessionName(profile, { sharedSession: opts.sharedSession });
  const closeOnDisconnect = shouldCloseTabsOnDisconnect(opts);
  const mode = closeOnDisconnect ? "temp-group" : "keep-open";
  const ttlMs = resolveSessionTtlMs(cfg, opts, mode);
  const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
    create: true,
    url: "about:blank",
    session,
    color,
    tabGroup: !opts.noTabGroup,
    background: opts.background ?? cfg.background,
    closeOnDisconnect,
    meta: buildCallerMeta({ label: opts.label, mode, ttlMs }),
  });
  let res;
  try {
    res = attachCdpSession(cfg, { session, idleTimeoutMs: ttlMs, cdpUrl: proxy.wsUrl });
  } catch (err) {
    await bridgeRpc(bridge, "POST", "/session-close", { session, closeTabs: true }).catch(() => {});
    throw err;
  }
  if (res.stdout) process.stdout.write(res.stdout);
}

async function cmdRun(argv) {
  if (argv.length === 0) die("usage: pw-chrome run <profile|@default> [options] [--] <playwright-cli cmd...>");
  const opts = parseSessionArgs(argv, { stopAtCommand: true });
  if (opts.commandArgs.length === 0) {
    die("usage: pw-chrome run <profile|@default> [options] [--] <playwright-cli cmd...>");
  }

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);

  const profile = await resolveTargetProfile(opts.profileFlag || opts.target, cfg, {
    allowProtected: opts.allowProtected,
  });
  const wantsExistingTab = Boolean(opts.tab || opts.tabMatch);
  const color = opts.color || lookupSessionColor(profile, cfg);

  if (wantsExistingTab) {
    if (opts.keepOpen === false) {
      die("refusing --no-keep-open/--close-on-stop when attaching an existing tab (existing user tabs are never auto-closed)");
    }
    // Optimistic warm fast-path when exact numeric tabId or explicit --session is provided without updating --label.
    const canFastPathExisting =
      !opts.label && (Boolean(opts.session) || (Boolean(opts.tab) && /^\d+$/.test(String(opts.tab).trim()) && Number(opts.tab) >= 100));
    if (canFastPathExisting) {
      const fastSession =
        opts.session ||
        defaultBridgeTabSessionName(profile, Number(opts.tab), { sharedSession: opts.sharedSession });
      const fast = runPwCli(cfg, [`-s=${fastSession}`, ...opts.commandArgs]);
      if (fast.status === 0 || !/is not open|not running/i.test(fast.stdout + fast.stderr)) {
        if (fast.stdout) process.stdout.write(fast.stdout);
        if (fast.stderr) process.stderr.write(fast.stderr);
        process.exitCode = fast.status;
        return;
      }
    }
    const ttlMs = resolveSessionTtlMs(cfg, opts, "existing-tab");
    const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
    const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
      tab: opts.tab,
      match: opts.tabMatch,
      session: opts.session || "",
      sessionBase: profileSessionBase(profile),
      conversationScope: opts.sharedSession ? "" : conversationScopeId(),
      background: opts.background ?? cfg.background,
      meta: buildCallerMeta({ label: opts.label, mode: "existing-tab", ttlMs }),
    });
    const session =
      proxy.session ||
      opts.session ||
      defaultBridgeTabSessionName(profile, proxy.target.tabId, { sharedSession: opts.sharedSession });

    const first = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs]);
    if (first.status === 0 || !/is not open|not running/i.test(first.stdout + first.stderr)) {
      if (first.stdout) process.stdout.write(first.stdout);
      if (first.stderr) process.stderr.write(first.stderr);
      process.exitCode = first.status;
      return;
    }

    await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
      if (!sessionIsOpen(cfg, session)) {
        try {
          attachCdpSession(cfg, { session, idleTimeoutMs: ttlMs, cdpUrl: proxy.wsUrl });
        } catch (err) {
          await bridgeRpc(bridge, "POST", "/session-close", {
            session,
            closeTabs: false,
            mode: "existing-tab",
          }).catch(() => {});
          throw err;
        }
        console.error(
          `pw-chrome: attached single-tab '${session}' -> '${profile.name}' tab ${proxy.target.tabId} (${proxy.target.title || "(untitled)"}; will NOT auto-close)`
        );
      }
    });
    const second = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs], { inherit: true });
    process.exitCode = second.status;
    return;
  }

  const session = opts.session || defaultSessionName(profile, { sharedSession: opts.sharedSession });

  // Optimistic fast-path: skip bridge RPC if Playwright session daemon is already open.
  const first = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs]);
  if (first.status === 0 || !/is not open|not running/i.test(first.stdout + first.stderr)) {
    if (first.stdout) process.stdout.write(first.stdout);
    if (first.stderr) process.stderr.write(first.stderr);
    process.exitCode = first.status;
    return;
  }

  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const closeOnDisconnect = shouldCloseTabsOnDisconnect(opts);
  const mode = closeOnDisconnect ? "temp-group" : "keep-open";
  const ttlMs = resolveSessionTtlMs(cfg, opts, mode);
  await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
    if (!sessionIsOpen(cfg, session)) {
      const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
        create: true,
        url: "about:blank",
        session,
        color,
        tabGroup: !opts.noTabGroup,
        background: opts.background ?? cfg.background,
        closeOnDisconnect,
        meta: buildCallerMeta({ label: opts.label, mode, ttlMs }),
      });
      try {
        attachCdpSession(cfg, { session, idleTimeoutMs: ttlMs, cdpUrl: proxy.wsUrl });
      } catch (err) {
        await bridgeRpc(bridge, "POST", "/session-close", { session, closeTabs: true }).catch(() => {});
        throw err;
      }
      console.error(`pw-chrome: attached session '${session}' -> Chrome '${profile.name}' (${profile.dir})`);
    }
  });
  const second = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs], { inherit: true });
  process.exitCode = second.status;
}

async function cmdTabs(argv) {
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profile = await resolveTargetProfile(opts.profileFlag || opts.target, cfg, {
    allowProtected: opts.allowProtected,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });

  const qs = new URLSearchParams();
  if (opts.match) qs.set("match", opts.match);
  if (opts.url) qs.set("url", opts.url);
  if (opts.title) qs.set("title", opts.title);
  if (opts.context) qs.set("context", opts.context);
  if (opts.group) qs.set("group", opts.group);
  if (opts.limit > 0) qs.set("limit", String(opts.limit));
  if (opts.keepQuery) qs.set("keepQuery", "1");

  const res = await bridgeRpc(bridge, "GET", `/tabs?${qs.toString()}`);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(formatBridgeTabTable(res.tabs || []));
    if (res.total !== res.count) {
      console.error(`(showing ${res.count} of ${res.total} open tab(s) in '${profile.name}')`);
    }
  }
}

async function cmdTabFocus(argv) {
  const opts = parseSessionArgs(argv);
  const tabSel = opts.tab || opts.target || opts.positionals[0] || "";
  if (!tabSel && !opts.match && !opts.url && !opts.title) {
    die("usage: pw-chrome tab-focus <tabId|index> [--profile P] [--match STR] [--json]");
  }
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profile = await resolveTargetProfile(opts.profileFlag, cfg, {
    allowProtected: opts.allowProtected,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const res = await bridgeRpc(bridge, "POST", "/focus", {
    tab: tabSel,
    match: opts.match,
    url: opts.url,
    title: opts.title,
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const t = res.target;
    console.log(`focused [${t.index}] tab=${t.tabId} ${t.title || "(untitled)"} (${t.url})`);
  }
}

async function cmdTabClose(argv) {
  const opts = parseSessionArgs(argv);
  const targets = [];
  if (opts.target) targets.push(opts.target);
  targets.push(...opts.positionals);
  if (opts.tab) targets.push(opts.tab);
  if (targets.length === 0) {
    die("usage: pw-chrome tab-close <tabId|index>... [--profile P] [--json]");
  }
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profile = await resolveTargetProfile(opts.profileFlag, cfg, {
    allowProtected: opts.allowProtected,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const res = await bridgeRpc(bridge, "POST", "/close", { tabs: targets });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const item of res.closed || []) {
      console.log(`closed [${item.index}] tab=${item.tabId} ${item.title || "(untitled)"} (${item.url})`);
    }
  }
}

async function cmdTabNew(argv) {
  const opts = parseSessionArgs(argv);
  const targetUrl = opts.url || opts.target || opts.positionals[0] || "about:blank";
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profile = await resolveTargetProfile(opts.profileFlag, cfg, {
    allowProtected: opts.allowProtected,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const res = await bridgeRpc(bridge, "POST", "/new", {
    url: targetUrl,
    active: opts.background === false,
    session: opts.session || "",
    color: opts.color || lookupSessionColor(profile, cfg),
    tabGroup: !opts.noTabGroup,
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`opened tab=${res.tabId} ${res.url}`);
  }
}

async function cmdSessions(argv) {
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  let profile = null;
  if (opts.profileFlag || opts.target) {
    profile = await resolveTargetProfile(opts.profileFlag || opts.target, cfg, {
      allowProtected: opts.allowProtected,
    });
  }
  const entries = await listAllLiveSessions(cfg, { profile });
  const now = Date.now();
  const items = entries.map(({ bridge, session: s }) => ({
    profile_dir: bridge.profileDir || "",
    profile_name: bridge.profileName || bridge.profileDir || "",
    ...s,
    remaining_ms:
      Number.isFinite(s.expiresAt) && s.expiresAt > 0 ? Math.max(0, s.expiresAt - now) : null,
  }));

  if (opts.json) {
    console.log(JSON.stringify({ count: items.length, sessions: items }, null, 2));
    return;
  }
  if (items.length === 0) {
    console.log("(no active controlled sessions)");
    return;
  }
  const fmtRem = (ms, mode) => {
    if (ms === null) return "none";
    const sec = Math.ceil(ms / 1000);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    const verb = mode === "temp-group" ? "close" : "detach";
    return `${m}m${String(s).padStart(2, "0")}s (${verb})`;
  };
  const rows = [
    ["SESSION", "PROFILE", "MODE", "AGENT", "CONV", "EXPIRES", "TABS", "LABEL"],
    ...items.map((x) => [
      x.session,
      x.profile_name || "-",
      x.mode,
      x.subagent ? `${x.agent}:sub` : x.agent || "cli",
      x.conversationId ? x.conversationId.slice(0, 8) : "-",
      fmtRem(x.remaining_ms, x.mode),
      String(Array.isArray(x.tabIds) ? x.tabIds.length : x.tabs?.length || 0),
      x.label || x.workspace || "-",
    ]),
  ];
  console.log(formatTable(rows));
}

async function cmdEndpoint(argv) {
  if (argv.length === 0) die("usage: pw-chrome endpoint <profile|@default> [options] [--json]");
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);

  const profile = await resolveTargetProfile(opts.profileFlag || opts.target, cfg, {
    allowProtected: opts.allowProtected,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const color = opts.color || lookupSessionColor(profile, cfg);

  let session = opts.session;
  let mode = "temp-group";
  let cdpUrl = "";
  let target = null;

  if (opts.tab || opts.tabMatch) {
    if (opts.keepOpen === false) {
      die("refusing --no-keep-open/--close-on-stop when attaching an existing tab (existing user tabs are never auto-closed)");
    }
    mode = "existing-tab";
    const ttlMs = resolveSessionTtlMs(cfg, opts, "existing-tab");
    const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
      tab: opts.tab,
      match: opts.tabMatch,
      session: opts.session || "",
      sessionBase: profileSessionBase(profile),
      conversationScope: opts.sharedSession ? "" : conversationScopeId(),
      background: opts.background ?? cfg.background,
      meta: buildCallerMeta({ label: opts.label, mode: "existing-tab", ttlMs }),
    });
    cdpUrl = proxy.wsUrl;
    target = proxy.target;
    session =
      proxy.session ||
      session ||
      defaultBridgeTabSessionName(profile, proxy.target.tabId, { sharedSession: opts.sharedSession });
    if (!sessionIsOpen(cfg, session)) {
      await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
        if (!sessionIsOpen(cfg, session)) {
          attachCdpSession(cfg, { session, idleTimeoutMs: ttlMs, cdpUrl });
        }
      });
    }
  } else {
    const closeOnDisconnect = shouldCloseTabsOnDisconnect(opts);
    mode = closeOnDisconnect ? "temp-group" : "keep-open";
    const ttlMs = resolveSessionTtlMs(cfg, opts, mode);
    session = session || defaultSessionName(profile, { sharedSession: opts.sharedSession });
    let reusedExisting = true;
    if (!sessionIsOpen(cfg, session)) {
      await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
        if (!sessionIsOpen(cfg, session)) {
          reusedExisting = false;
          const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
            create: true,
            url: "about:blank",
            session,
            color,
            tabGroup: !opts.noTabGroup,
            background: opts.background ?? cfg.background,
            closeOnDisconnect,
            meta: buildCallerMeta({ label: opts.label, mode, ttlMs }),
          });
          cdpUrl = proxy.wsUrl;
          target = proxy.target;
          try {
            attachCdpSession(cfg, { session, idleTimeoutMs: ttlMs, cdpUrl });
          } catch (err) {
            await bridgeRpc(bridge, "POST", "/session-close", { session, closeTabs: true }).catch(() => {});
            throw err;
          }
        }
      });
    }
    if (reusedExisting && opts.json) {
      const liveRes = await bridgeRpc(bridge, "GET", "/sessions").catch(() => null);
      const liveRec = Array.isArray(liveRes?.sessions)
        ? liveRes.sessions.find((s) => s.session === session)
        : null;
      if (liveRec?.mode) {
        mode = liveRec.mode;
      } else if (session.startsWith("bridge-tab-")) {
        mode = "existing-tab";
      }
    }
  }

  const all = listOpenSessions(cfg, { all: true });
  const servers = Array.isArray(all.servers) ? all.servers : [];
  const cwd = process.cwd();
  const match =
    servers.filter((s) => s.title === session && s.workspaceDir === cwd).at(-1) ||
    servers.filter((s) => s.title === session).at(-1);
  if (!match?.endpoint) {
    die(`no bound Playwright browser server endpoint found for session '${session}'`);
  }
  if (opts.json) {
    const out = {
      session,
      mode,
      endpoint: match.endpoint,
      playwright_lib: match.playwrightLib || "",
      profile_dir: profile.dir,
      profile_name: profile.name,
    };
    if (cdpUrl) out.cdp_url = cdpUrl;
    if (target) out.target = target;
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(match.endpoint);
  }
}

async function cmdDetach(argv) {
  if (argv.length === 0) die("usage: pw-chrome detach <profile|@default> [--session NAME] [--close-tabs | --keep-open]");
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });

  let profile = null;
  let session = opts.session;
  const target = opts.profileFlag || opts.target;
  if (target) {
    const profiles = readChromeProfiles(cfg);
    profile = resolveProfile(target, cfg, profiles);
  }
  if (!session) {
    if (!profile) die("usage: pw-chrome detach <profile|@default> [options] (or pass --session NAME)");
    session = defaultSessionName(profile, { sharedSession: opts.sharedSession });
  }

  const liveEntries = await listAllLiveSessions(cfg, { profile });
  const found = liveEntries.find((e) => e.session.session === session) || null;
  const liveRec = found?.session || null;
  const liveBridge = found?.bridge || (profile ? await findBridgeForProfile(cfg.paths.stateDir, profile, { userDataDir: cfg.userDataDir }) : null);
  const mode = liveRec?.mode || (session.startsWith("bridge-tab-") ? "existing-tab" : "temp-group");

  if (isProtectedTabMode(mode) && opts.closeTabs) {
    die(
      `refusing --close-tabs on ${mode} session '${session}' (would risk closing user tabs); detach without --close-tabs or close specific tabs via 'pw-chrome tab-close <tabId>'`
    );
  }

  requirePlaywrightCli(cfg);
  const shouldCloseBridge = isProtectedTabMode(mode)
    ? false
    : opts.closeTabs
      ? true
      : opts.keepOpen === true
        ? false
        : liveRec
          ? Boolean(liveRec.closeOnDisconnect)
          : true;

  if (liveBridge && !isProtectedTabMode(mode)) {
    await bridgeRpc(liveBridge, "POST", "/session-policy", {
      session,
      closeOnDisconnect: shouldCloseBridge,
      forceClose: Boolean(opts.closeTabs),
    }).catch(() => {});
  }
  const res = runPwCli(cfg, [`-s=${session}`, "detach"], { inherit: true });
  if (liveBridge) {
    await bridgeRpc(liveBridge, "POST", "/session-close", {
      session,
      closeTabs: shouldCloseBridge,
      mode,
    }).catch(() => {});
  }
  process.exitCode = res.status;
}

async function cmdCleanup(argv) {
  let convId = "";
  let cleanAll = false;
  let closeOverride = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") cleanAll = true;
    else if (a === "--close-tabs") closeOverride = true;
    else if (a === "--keep-tabs") closeOverride = false;
    else if (a === "--conversation" || a.startsWith("--conversation=")) {
      const r = takeValue(argv, i, "--conversation");
      convId = r.val;
      i = r.next;
    } else {
      die(`unknown cleanup option: ${a}`);
    }
  }

  const cfg = loadConfig();
  const targetConv = cleanAll ? "" : convId || conversationRawId();
  if (!cleanAll && !targetConv) die("no active conversation ID; pass --conversation ID or --all");

  const hasPwCli = Boolean(findInPath(cfg.paths.pwCliBin));
  const liveEntries = await listAllLiveSessions(cfg);
  const matched = cleanAll
    ? liveEntries
    : liveEntries.filter((e) => e.session.conversationId && e.session.conversationId === targetConv);

  for (const { bridge, session: rec } of matched) {
    const protectedTab = isProtectedTabMode(rec.mode);
    const shouldClose = protectedTab
      ? false
      : closeOverride !== null
        ? closeOverride
        : Boolean(rec.closeOnDisconnect);
    const cwd = rec.cwd && fs.existsSync(rec.cwd) ? rec.cwd : process.cwd();

    console.error(
      shouldClose
        ? `pw-chrome: closing tabs and detaching '${rec.session}'`
        : `pw-chrome: detaching '${rec.session}' (keeping tabs open)`
    );
    if (!protectedTab) {
      await bridgeRpc(bridge, "POST", "/session-policy", {
        session: rec.session,
        closeOnDisconnect: shouldClose,
        forceClose: shouldClose,
      }).catch(() => {});
    }
    if (hasPwCli && sessionIsOpen(cfg, rec.session, cwd)) {
      runPwCli(cfg, [`-s=${rec.session}`, "detach"], { cwd });
    }
    await bridgeRpc(bridge, "POST", "/session-close", {
      session: rec.session,
      closeTabs: shouldClose,
      mode: rec.mode,
    }).catch(() => {});
  }

  if (cleanAll) {
    if (hasPwCli) {
      const open = (listOpenSessions(cfg).browsers || []).filter((b) => b.status === "open");
      for (const b of open) {
        console.error(`pw-chrome: detaching current-workspace session '${b.name}'`);
        runPwCli(cfg, [`-s=${b.name}`, "detach"]);
      }
    }
    // Remove legacy v2/v3.0 disk conversation registry if left behind.
    const legacyConvRoot = path.join(cfg.paths.stateDir, "conversations");
    if (fs.existsSync(legacyConvRoot)) {
      fs.rmSync(legacyConvRoot, { recursive: true, force: true });
    }
  }
}

// Hidden backwards-compatible no-op for older machines that still have a legacy Stop hook registered.
// Tab expiry & cleanup are now owned directly by the PW Browser Bridge extension (chrome.alarms).
async function cmdStopHookLegacyNoop(argv) {
  let runtime = (process.env.PW_CHROME_STOP_HOOK_RUNTIME || "auto").toLowerCase();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runtime" || a.startsWith("--runtime=")) {
      const r = takeValue(argv, i, "--runtime");
      runtime = r.val.toLowerCase();
      i = r.next;
    }
  }
  let outRuntime = runtime === "auto" ? "antigravity" : runtime;
  if (!process.stdin.isTTY) {
    try {
      const raw = fs.readFileSync(0, "utf8");
      if (raw.trim()) {
        const payload = JSON.parse(raw);
        if (
          runtime === "auto" &&
          "hook_event_name" in payload &&
          !("conversationId" in payload) &&
          !("fullyIdle" in payload)
        ) {
          outRuntime = "generic";
        }
      }
    } catch {}
  }
  if (outRuntime === "claude" || outRuntime === "codex" || outRuntime === "generic") {
    process.stdout.write("{}\n");
  } else {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

// ---------------------------------------------------------------------------
// Commands: Setup, Bridge, Configure, Doctor, Launcher Install/Uninstall
// ---------------------------------------------------------------------------

function launcherContent(scriptPath) {
  return `#!/bin/sh\n${LAUNCHER_MARKER}\nexec node ${shellQuote(scriptPath)} "$@"\n`;
}

function launcherState(targetPath, scriptPath) {
  let lstat;
  try {
    lstat = fs.lstatSync(targetPath);
  } catch {
    return "missing";
  }
  if (lstat.isSymbolicLink()) {
    try {
      const resolved = fs.realpathSync(targetPath);
      if (resolved === scriptPath || resolved === path.join(path.dirname(scriptPath), "pw-chrome")) {
        return "legacy-symlink";
      }
    } catch {}
    return "foreign";
  }
  if (!lstat.isFile()) return "foreign";
  try {
    const head = fs.readFileSync(targetPath, "utf8").slice(0, 256);
    if (head.startsWith(`#!/bin/sh\n${LAUNCHER_MARKER}\n`)) return "owned";
  } catch {}
  return "foreign";
}

async function cmdInstall(argv) {
  const paths = runtimePaths();
  let binDir = paths.binDir;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--bin-dir" || a.startsWith("--bin-dir=")) {
      const r = takeValue(argv, i, "--bin-dir");
      binDir = expandTilde(r.val);
      i = r.next;
    } else {
      die(`unknown install option: ${a}`);
    }
  }
  const target = path.join(binDir, "pw-chrome");
  const state = launcherState(target, SCRIPT_PATH);
  if (state === "foreign") die(`refusing to overwrite foreign file at ${target}`);

  const desired = launcherContent(SCRIPT_PATH);
  if (state === "owned") {
    try {
      if (fs.readFileSync(target, "utf8") === desired && (fs.statSync(target).mode & 0o111) !== 0) {
        console.log(`unchanged: ${target}`);
        return;
      }
    } catch {}
  }
  if (state === "legacy-symlink") fs.unlinkSync(target);
  writeFileAtomic(target, desired, 0o755);
  console.log(`installed: ${target} -> ${SCRIPT_PATH}`);
}

async function cmdUninstall(argv) {
  const paths = runtimePaths();
  let binDir = paths.binDir;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--bin-dir" || a.startsWith("--bin-dir=")) {
      const r = takeValue(argv, i, "--bin-dir");
      binDir = expandTilde(r.val);
      i = r.next;
    } else {
      die(`unknown uninstall option: ${a}`);
    }
  }
  const target = path.join(binDir, "pw-chrome");
  const state = launcherState(target, SCRIPT_PATH);
  if (state === "missing") {
    console.log(`absent: ${target}`);
    return;
  }
  if (state === "foreign") die(`refusing to remove foreign file at ${target}`);
  fs.unlinkSync(target);
  console.log(`removed: ${target}`);
}

async function cmdConfigure(argv) {
  const paths = runtimePaths();
  let write = false;
  let explicitConfigPath = "";
  const updates = {};
  const protect = [];
  const unprotect = [];

  const ensureSingleLine = (flag, value) => {
    if (/[\r\n]/.test(value)) die(`${flag} must not contain newlines`);
    return value.trim();
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--write") {
      write = true;
      continue;
    }
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    switch (name) {
      case "--config": {
        const r = takeValue(argv, i, name);
        explicitConfigPath = expandTilde(ensureSingleLine(name, r.val));
        i = r.next;
        break;
      }
      case "--browser": {
        const r = takeValue(argv, i, name);
        const b = ensureSingleLine(name, r.val).toLowerCase();
        if (!SUPPORTED_BROWSERS.has(b)) die(`unsupported browser: ${b}`);
        updates.browser = b;
        i = r.next;
        break;
      }
      case "--user-data-dir": {
        const r = takeValue(argv, i, name);
        updates.user_data_dir = ensureSingleLine(name, r.val);
        i = r.next;
        break;
      }
      case "--default-profile": {
        const r = takeValue(argv, i, name);
        updates.default_profile = ensureSingleLine(name, r.val);
        i = r.next;
        break;
      }
      case "--protect": {
        const r = takeValue(argv, i, name);
        protect.push(ensureSingleLine(name, r.val));
        i = r.next;
        break;
      }
      case "--unprotect": {
        const r = takeValue(argv, i, name);
        unprotect.push(ensureSingleLine(name, r.val));
        i = r.next;
        break;
      }
      case "--background": {
        const r = takeValue(argv, i, name);
        updates.background = parseBool(r.val, "--background");
        i = r.next;
        break;
      }
      case "--idle-timeout": {
        const r = takeValue(argv, i, name);
        try {
          updates.idle_timeout_ms = parseDurationMs(r.val, "--idle-timeout");
        } catch (err) {
          die(err.message);
        }
        i = r.next;
        break;
      }
      case "--temp-ttl": {
        const r = takeValue(argv, i, name);
        try {
          updates.temp_ttl_ms = parseDurationMs(r.val, "--temp-ttl");
        } catch (err) {
          die(err.message);
        }
        i = r.next;
        break;
      }
      case "--keep-ttl": {
        const r = takeValue(argv, i, name);
        try {
          updates.keep_ttl_ms = parseDurationMs(r.val, "--keep-ttl");
        } catch (err) {
          die(err.message);
        }
        i = r.next;
        break;
      }
      default:
        die(`unknown configure option: ${a}`);
    }
  }

  const targetPath =
    explicitConfigPath ||
    (fs.existsSync(paths.configFile) ? paths.localConfigFile : paths.configFile);

  let targetLstat = null;
  try {
    targetLstat = fs.lstatSync(targetPath);
  } catch {}
  if (targetLstat?.isSymbolicLink()) {
    die(`refusing to write symlink config path: ${targetPath}`);
  }

  const current = readJsonObject(targetPath) || {};
  const managed = targetPath !== paths.configFile ? readJsonObject(paths.configFile) || {} : {};
  const next = { ...current, ...updates };

  if (protect.length > 0 || unprotect.length > 0) {
    const seed = Array.isArray(current.protected_profiles)
      ? current.protected_profiles
      : Array.isArray(managed.protected_profiles)
        ? managed.protected_profiles
        : [];
    const dropSet = new Set(unprotect.map((s) => s.toLowerCase()));
    const result = [];
    const seen = new Set();
    for (const item of [...seed, ...protect]) {
      const clean = String(item).trim();
      if (!clean) continue;
      const low = clean.toLowerCase();
      if (dropSet.has(low) || seen.has(low)) continue;
      seen.add(low);
      result.push(clean);
    }
    next.protected_profiles = result;
  }

  const serialized = JSON.stringify(next, null, 2) + "\n";
  if (write) {
    writeFileAtomic(targetPath, serialized, 0o600);
    console.log(`wrote: ${targetPath}`);
  } else {
    console.log(`dry-run target: ${targetPath} (pass --write to apply)`);
  }
  process.stdout.write(serialized);
}

async function cmdBridge(argv) {
  const [action, ...rest] = argv;
  if (!action || action === "-h" || action === "--help") {
    console.log(`Usage: pw-chrome bridge <install|status|path|bind|uninstall> [options]

Subcommands:
  install   [--browser CH] [--user-data-dir DIR] [--extra-extension-id ID] [--json]
            Register Chrome Native Messaging host and copy bundled MV3 extension locally.
  status    [--browser CH] [--json]
            Show bridge install status and all currently online Chrome profile bridges.
  path      Print the unpacked extension directory path for chrome://extensions Load unpacked.
  bind      <profile> [--bridge-id ID] [--browser CH] [--user-data-dir DIR]
            Explicitly bind an online bridge instance to a Chrome profile.
  uninstall [--browser CH]
            Remove Native Messaging host manifest, launcher, and copied extension dir.`);
    return;
  }

  let browser = "";
  let userDataDir = "";
  let jsonOut = false;
  let bridgeId = "";
  const extraIds = [];
  const positionals = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--json") {
      jsonOut = true;
      continue;
    }
    if (!a.startsWith("-")) {
      positionals.push(a);
      continue;
    }
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    switch (name) {
      case "--browser": {
        const r = takeValue(rest, i, name);
        browser = r.val;
        i = r.next;
        break;
      }
      case "--user-data-dir": {
        const r = takeValue(rest, i, name);
        userDataDir = r.val;
        i = r.next;
        break;
      }
      case "--extra-extension-id": {
        const r = takeValue(rest, i, name);
        extraIds.push(r.val.trim());
        i = r.next;
        break;
      }
      case "--bridge-id": {
        const r = takeValue(rest, i, name);
        bridgeId = r.val.trim();
        i = r.next;
        break;
      }
      default:
        die(`unknown bridge option: ${a}`);
    }
  }

  const cfg = loadConfig({ browserOverride: browser, userDataDirOverride: userDataDir });

  if (action === "path") {
    console.log(path.join(cfg.paths.dataDir, "extension"));
    return;
  }

  if (action === "install") {
    const meta = installBridge({
      browser: cfg.browser,
      userDataDir: cfg.userDataDir,
      stateDir: cfg.paths.stateDir,
      dataDir: cfg.paths.dataDir,
      extraExtensionIds: extraIds,
    });
    if (jsonOut) {
      console.log(JSON.stringify(meta, null, 2));
      return;
    }
    console.log(`installed pw-chrome Native Messaging host (${meta.hostName})`);
    console.log(`  manifest:      ${meta.manifestPath}`);
    console.log(`  native_host:   ${meta.launcherPath}`);
    if (BRIDGE_CWS_EXT_ID) console.log(`  cws_extension: ${BRIDGE_CWS_EXT_ID}`);
    console.log(`  dev_extension: ${meta.extensionId}`);
    if (meta.extensionDir) console.log(`  unpacked_dir:  ${meta.extensionDir}`);
    console.log("");
    console.log("Next step — install PW Browser Bridge (once per Chrome profile):");
    if (BRIDGE_CWS_EXT_ID) {
      console.log(`  - Chrome Web Store (recommended): ${BRIDGE_CWS_STORE_URL}`);
    }
    console.log(`  - GitHub / Releases (unpacked):   ${BRIDGE_RELEASES_URL} (${BRIDGE_GITHUB_URL})`);
    if (meta.extensionDir) {
      console.log(`  - Local unpacked directory:       ${meta.extensionDir}`);
    }
    console.log("  - Verify connection with:         pw-chrome bridge status");
    return;
  }

  if (action === "uninstall") {
    const out = uninstallBridge({ browser: cfg.browser, dataDir: cfg.paths.dataDir });
    if (jsonOut) {
      console.log(JSON.stringify(out, null, 2));
    } else if (out.removed.length === 0) {
      console.log("pw-chrome Native Bridge is already absent.");
    } else {
      for (const p of out.removed) console.log(`removed: ${p}`);
    }
    return;
  }

  if (action === "status") {
    const st = bridgeInstallStatus({ browser: cfg.browser, dataDir: cfg.paths.dataDir });
    const online = await listLiveBridges(cfg.paths.stateDir, { userDataDir: cfg.userDataDir });
    const payload = { ...st, cwsExtensionId: BRIDGE_CWS_EXT_ID, online };
    if (jsonOut) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`pw-chrome Native Bridge: ${st.installed ? "installed" : "not installed"}`);
    console.log(`  host_name:     ${st.hostName}`);
    if (BRIDGE_CWS_EXT_ID) console.log(`  cws_ext_id:    ${BRIDGE_CWS_EXT_ID}`);
    console.log(`  dev_ext_id:    ${st.extensionId}`);
    console.log(`  extension_dir: ${st.extensionDir} (${st.extensionExists ? "present" : "missing"})`);
    console.log(`  manifest:      ${st.manifestPath} (${st.manifestExists ? "present" : "missing"})`);
    console.log(`  online:        ${online.length} profile bridge(s)`);
    for (const b of online) {
      const label = b.profileDir ? `${b.profileName} (${b.profileDir})` : "(unbound)";
      console.log(
        `    - ${label} | pid=${b.pid} | id=${String(b.instanceId || "").slice(0, 8)} | attached=${b.attachedTabs || 0}${b.paused ? " [PAUSED]" : ""}`
      );
    }
    return;
  }

  if (action === "bind") {
    const targetQuery = positionals[0];
    if (!targetQuery) die("usage: pw-chrome bridge bind <profile> [--bridge-id ID]");
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(targetQuery, cfg, profiles);
    const online = await listLiveBridges(cfg.paths.stateDir, { userDataDir: cfg.userDataDir });
    if (online.length === 0) die("no online pw-chrome bridge instances found");
    let chosen = null;
    if (bridgeId) {
      chosen = online.find((b) => String(b.instanceId || "").startsWith(bridgeId));
      if (!chosen) die(`no online bridge matching --bridge-id '${bridgeId}'`);
    } else if (online.length === 1) {
      chosen = online[0];
    } else {
      const unbound = online.filter((b) => !b.profileDir);
      if (unbound.length === 1) chosen = unbound[0];
      else die("multiple online bridges found; pass --bridge-id (<id> from 'pw-chrome bridge status')");
    }
    const res = await bridgeRpc(chosen, "POST", "/bind", {
      profileDir: profile.dir,
      profileName: profile.name,
    });
    if (jsonOut) console.log(JSON.stringify(res, null, 2));
    else console.log(`bound bridge ${String(chosen.instanceId).slice(0, 8)} -> ${profile.name} (${profile.dir})`);
    return;
  }

  die(`unknown bridge subcommand: ${action} (expected: install, status, path, bind, uninstall)`);
}

async function cmdDoctor(argv) {
  let jsonOut = false;
  let browser = "";
  let userDataDir = "";
  let binDir = runtimePaths().binDir;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") jsonOut = true;
    else if (a === "--browser" || a.startsWith("--browser=")) {
      const r = takeValue(argv, i, "--browser");
      browser = r.val;
      i = r.next;
    } else if (a === "--user-data-dir" || a.startsWith("--user-data-dir=")) {
      const r = takeValue(argv, i, "--user-data-dir");
      userDataDir = r.val;
      i = r.next;
    } else if (a === "--bin-dir" || a.startsWith("--bin-dir=")) {
      const r = takeValue(argv, i, "--bin-dir");
      binDir = expandTilde(r.val);
      i = r.next;
    } else {
      die(`unknown doctor option: ${a}`);
    }
  }

  const cfg = loadConfig({ browserOverride: browser, userDataDirOverride: userDataDir });
  const pwCliPath = findInPath(cfg.paths.pwCliBin);
  const launcherPath = path.join(binDir, "pw-chrome");
  const lState = launcherState(launcherPath, SCRIPT_PATH);
  const liveBridges = await listLiveBridges(cfg.paths.stateDir, { userDataDir: cfg.userDataDir });
  const bridgeByDir = new Map(
    liveBridges.filter((b) => b.profileDir).map((b) => [b.profileDir.toLowerCase(), b])
  );
  const bridgeSt = bridgeInstallStatus({ browser: cfg.browser, dataDir: cfg.paths.dataDir });

  let profiles = [];
  let profileError = "";
  try {
    profiles = readChromeProfiles(cfg).map((p) => ({
      dir: p.dir,
      name: p.name,
      bridge_installed: p.bridgeInstalled,
      bridge_online: bridgeByDir.has(p.dir.toLowerCase()),
      protected: isProtectedProfile(p, cfg),
      is_default:
        Boolean(cfg.defaultProfile) &&
        (p.dir.toLowerCase() === cfg.defaultProfile.toLowerCase() ||
          p.name.toLowerCase() === cfg.defaultProfile.toLowerCase()),
    }));
  } catch (err) {
    profileError = err.message;
  }

  const readyProfiles = profiles.filter((p) => !p.protected && (p.bridge_online || p.bridge_installed));
  const ready = Boolean(pwCliPath) && bridgeSt.installed && (readyProfiles.length > 0 || liveBridges.length > 0);

  const report = {
    readiness: ready ? "READY" : "NOT_READY",
    dependencies: {
      node: process.version,
      playwright_cli: pwCliPath ? "ok" : "missing",
    },
    launcher: { path: launcherPath, state: lState },
    browser: cfg.browser,
    browser_executable: browserExecutableFor(cfg.browser) || "",
    user_data_dir: cfg.userDataDir,
    default_profile: cfg.defaultProfile,
    protected_profiles: cfg.protectedProfiles,
    ttl_defaults_ms: {
      temp_group: resolveSessionTtlMs(cfg, null, "temp-group"),
      keep_open: resolveSessionTtlMs(cfg, null, "keep-open"),
    },
    config_file: { path: cfg.paths.configFile, exists: fs.existsSync(cfg.paths.configFile) },
    local_config_file: { path: cfg.paths.localConfigFile, exists: fs.existsSync(cfg.paths.localConfigFile) },
    native_bridge: {
      installed: bridgeSt.installed,
      host_name: BRIDGE_HOST_NAME,
      cws_extension_id: BRIDGE_CWS_EXT_ID,
      dev_extension_id: BRIDGE_EXT_ID,
      extension_dir: bridgeSt.extensionDir,
      manifest_path: bridgeSt.manifestPath,
      online_count: liveBridges.length,
      online: liveBridges.map((b) => ({
        pid: b.pid,
        instance_id: b.instanceId,
        profile_dir: b.profileDir,
        profile_name: b.profileName,
        attached_tabs: b.attachedTabs || 0,
        paused: Boolean(b.paused),
      })),
    },
    profiles,
    profile_error: profileError || undefined,
  };

  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`pw-chrome readiness: ${report.readiness}`);
  console.log(`dependencies: node=${process.version}, playwright-cli=${report.dependencies.playwright_cli}`);
  console.log(`launcher: ${launcherPath} (${lState})`);
  console.log(`browser: ${cfg.browser} | user_data_dir: ${cfg.userDataDir}`);
  console.log(
    `default_profile: ${cfg.defaultProfile || "(unset)"} | protected_profiles: [${cfg.protectedProfiles.join(", ")}]`
  );
  const fmtTtl = (ms) => (ms <= 0 ? "off" : `${Math.round(ms / 60000)}m`);
  console.log(
    `ttl_defaults: temp-group=${fmtTtl(report.ttl_defaults_ms.temp_group)}, keep-open/existing-tab=${fmtTtl(report.ttl_defaults_ms.keep_open)} (managed by extension)`
  );
  console.log(
    `native-bridge: ${bridgeSt.installed ? "installed" : "not installed"} (online=${liveBridges.length}, cws=${BRIDGE_CWS_EXT_ID || "-"}, dev=${BRIDGE_EXT_ID})`
  );
  if (profileError) {
    console.log(`profiles: error (${profileError})`);
  } else {
    const onlineCount = profiles.filter((p) => p.bridge_online).length;
    const instCount = profiles.filter((p) => p.bridge_installed).length;
    const protCount = profiles.filter((p) => p.protected).length;
    console.log(
      `profiles: total=${profiles.length}, online=${onlineCount}, installed=${instCount}, ready=${readyProfiles.length} (${readyProfiles.map((p) => p.name).join(", ") || "none"}), protected=${protCount}`
    );
    for (const p of profiles) {
      const tags = [];
      if (p.protected) tags.push("PROTECTED");
      if (p.is_default) tags.push("DEFAULT");
      const bLabel = p.bridge_online ? "online" : p.bridge_installed ? "installed" : "no";
      console.log(`  - ${p.dir} (${p.name}): bridge=${bLabel}${tags.length ? `, ${tags.join(", ")}` : ""}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Usage & Entrypoint
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`pw-chrome (v3, pure Node.js) — Real Chrome/Edge automation via PW Browser Bridge

Commands:
  doctor      [--json] [--browser CH] [--user-data-dir DIR]
  profiles    [--json] [--browser CH] [--user-data-dir DIR]
  sessions    [profile] [--json]
  bridge      <install|status|path|bind|uninstall> [options]
  configure   [--default-profile P] [--protect P] [--unprotect P] [--temp-ttl DUR] [--keep-ttl DUR] [--write]
  install     [--bin-dir DIR]
  uninstall   [--bin-dir DIR]
  tabs        [profile] [--match STR] [--url STR] [--title STR] [--group STR] [--limit N] [--keep-query] [--json]
  tab-focus   <tabId|idx> [--profile P] [--match STR] [--json]
  tab-close   <tabId|idx>... [--profile P] [--json]
  tab-new     [url] [--profile P] [--foreground] [--session NAME] [--json]
  attach      <profile|@default> [--tab ID|IDX | --tab-match STR | --session NAME] [options]
  run         <profile|@default> [options] [--] <playwright-cli cmd...>
  endpoint    <profile|@default> [options] [--json]
  detach      <profile|@default> [--session NAME] [--close-tabs | --keep-open]
  cleanup     [--conversation ID] [--all] [--close-tabs | --keep-tabs]

Common Options:
  --profile/-p NAME     Target Chrome profile (display name, dir name, or @default)
  --session/-s NAME     Tab Group / Playwright session name (auto-scoped per agent conversation)
  --shared-session      Reuse profile-level session name across conversations
  --color COLOR         Tab Group color (blue|green|orange|purple|cyan|pink|yellow|red|grey)
  --label TEXT          Short task description displayed in the PW Browser Bridge popup
  --tab ID|IDX          Attach silently to a single existing tab (never auto-closed)
  --tab-match STR       Attach silently to the first existing tab matching title/URL substring
  --foreground          Bring tab to foreground (implies --keep-open)
  --background          Silent background attach (default)
  --keep-open           Keep temporary session tabs open on detach/expiry (turns group grey)
  --allow-protected     Allow protected profile access (alias: --allow-personal)
  --no-launch           Fail instead of auto-launching Chrome when an installed profile is closed
  --no-tab-group        Create temporary session tabs without a Tab Group
  --ttl DUR             Idle expiry duration (e.g. 15m, 30m, 1h, 0; default: 15m temp, 30m keep/existing)
  --idle-timeout DUR    Alias for --ttl (ms or duration string)
  --browser CH          chrome | chrome-beta | chrome-dev | chrome-canary | msedge*
  --user-data-dir DIR   Custom browser user data directory`);
}

export async function main(argv = process.argv.slice(2)) {
  ensureRuntimePath();
  const [sub, ...rest] = argv;
  switch (sub) {
    case "doctor":
      return cmdDoctor(rest);
    case "profiles":
    case "list":
      return cmdProfiles(rest);
    case "sessions":
      return cmdSessions(rest);
    case "bridge":
      return cmdBridge(rest);
    case "configure":
      return cmdConfigure(rest);
    case "install":
      return cmdInstall(rest);
    case "uninstall":
      return cmdUninstall(rest);
    case "tabs":
      return cmdTabs(rest);
    case "tab-focus":
      return cmdTabFocus(rest);
    case "tab-close":
      return cmdTabClose(rest);
    case "tab-new":
      return cmdTabNew(rest);
    case "attach":
      return cmdAttach(rest);
    case "run":
      return cmdRun(rest);
    case "endpoint":
      return cmdEndpoint(rest);
    case "detach":
      return cmdDetach(rest);
    case "cleanup":
      return cmdCleanup(rest);
    case "stop-hook":
      return cmdStopHookLegacyNoop(rest);
    case "-h":
    case "--help":
    case "help":
      printUsage();
      return;
    case undefined:
      printUsage();
      process.exitCode = 1;
      return;
    default:
      die(
        `unknown subcommand: ${sub} (try: doctor, profiles, sessions, bridge, configure, install, tabs, tab-focus, tab-close, tab-new, attach, run, endpoint, detach, cleanup)`
      );
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(fs.realpathSync(process.argv[1])).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    if (err instanceof CliError) {
      process.stderr.write(`pw-chrome: ${err.message}\n`);
      process.exit(err.exitCode);
    }
    process.stderr.write(`pw-chrome: ${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
