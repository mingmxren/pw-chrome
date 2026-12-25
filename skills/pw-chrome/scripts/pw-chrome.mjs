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
 *   - Colored Tab Group session sandboxing (`--session`) with 0-orphan auto-cleanup on detach
 *     and turn-end Stop Hooks.
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DEFAULT_IDLE_TIMEOUT_MS } from "./lib/ipc.mjs";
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

  const idleTimeoutMs =
    process.env.PW_CHROME_IDLE_TIMEOUT_MS !== undefined
      ? parseNonNegInt(process.env.PW_CHROME_IDLE_TIMEOUT_MS, "PW_CHROME_IDLE_TIMEOUT_MS")
      : merged.idle_timeout_ms !== undefined && merged.idle_timeout_ms !== null
        ? parseNonNegInt(merged.idle_timeout_ms, "idle_timeout_ms")
        : DEFAULT_IDLE_TIMEOUT_MS;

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
    launchTimeoutMs,
    sessionColors: merged.session_colors || {},
  };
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
  return mode === "bridge-tab";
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
// Conversation Session Registry & Cold-Start Lock
// ---------------------------------------------------------------------------

function convDirFor(stateDir, convId) {
  return path.join(stateDir, "conversations", sanitizeKey(convId));
}

function convRecordPath(stateDir, convId, session, cwd) {
  return path.join(convDirFor(stateDir, convId), `${sanitizeKey(session)}__${shortHash(cwd, 8)}.json`);
}

function recordConversationSession(
  cfg,
  { session, mode = "bridge-session", profileDir = "", profileName = "", bridgeSocket = "", keepOpenOverride = null }
) {
  const convId = conversationRawId();
  if (!convId) return;
  const cwd = process.cwd();
  const dir = convDirFor(cfg.paths.stateDir, convId);
  const recPath = convRecordPath(cfg.paths.stateDir, convId, session, cwd);

  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(recPath, "utf8"));
  } catch {}

  const keepOpen = isProtectedTabMode(mode)
    ? true
    : keepOpenOverride !== null
      ? Boolean(keepOpenOverride)
      : existing?.keep_open === true;

  if (
    existing &&
    existing.mode === mode &&
    existing.keep_open === keepOpen &&
    (existing.bridge_socket || "") === (bridgeSocket || existing.bridge_socket || "")
  ) {
    return;
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const payload = {
    conversation_id: convId,
    session,
    mode,
    profile_dir: profileDir,
    profile_name: profileName,
    bridge_socket: bridgeSocket || existing?.bridge_socket || "",
    cwd,
    keep_open: keepOpen,
    created_at: existing?.created_at || now,
    updated_at: now,
  };
  writeFileAtomic(recPath, JSON.stringify(payload) + "\n", 0o600);
}

function removeConversationSession(cfg, session, cwd = process.cwd(), convId = conversationRawId()) {
  if (!convId) return;
  const dir = convDirFor(cfg.paths.stateDir, convId);
  const recPath = convRecordPath(cfg.paths.stateDir, convId, session, cwd);
  try {
    fs.unlinkSync(recPath);
  } catch {}
  try {
    const remaining = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    if (remaining.length === 0) {
      try {
        fs.unlinkSync(path.join(dir, ".hook-hinted"));
      } catch {}
    }
    fs.rmdirSync(dir);
  } catch {}
}

function findRecordedSession(cfg, session, cwd = process.cwd()) {
  const convId = conversationRawId();
  if (convId) {
    try {
      const rec = JSON.parse(fs.readFileSync(convRecordPath(cfg.paths.stateDir, convId, session, cwd), "utf8"));
      if (rec?.mode) return rec;
    } catch {}
  }
  const convRoot = path.join(cfg.paths.stateDir, "conversations");
  if (fs.existsSync(convRoot)) {
    try {
      for (const cdir of fs.readdirSync(convRoot)) {
        const candidate = path.join(convRoot, cdir, `${sanitizeKey(session)}__${shortHash(cwd, 8)}.json`);
        if (!fs.existsSync(candidate)) continue;
        const rec = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (rec?.mode) return rec;
      }
    } catch {}
  }
  return null;
}

function recordedSessionMode(cfg, session, cwd = process.cwd()) {
  const rec = findRecordedSession(cfg, session, cwd);
  if (rec?.mode) return rec.mode;
  if (session.startsWith("bridge-tab-")) return "bridge-tab";
  return "bridge-session";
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
// Active-Agent-Only Stop Hook Detection (Read-Only)
// ---------------------------------------------------------------------------

function detectActiveAgentRuntime(env = process.env) {
  if (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_AGENT) return "antigravity";
  if (env.CODEX_THREAD_ID || env.CODEX_CI || env.CODEX_SANDBOX_NETWORK_DISABLED) return "codex";
  if (env.CLAUDE_SESSION_ID || env.CLAUDECODE) return "claude";
  return "";
}

function hasPwChromeStopHookCmd(cmd) {
  return /pw-chrome[^\r\n]*stop-hook|PW_CHROME_HOOK_ID\s*=\s*pw-chrome-stop-v1/i.test(String(cmd || ""));
}

function hookListHasPwChromeStop(list) {
  if (!Array.isArray(list)) return false;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.command === "string" && hasPwChromeStopHookCmd(item.command)) return true;
    if (Array.isArray(item.hooks) && hookListHasPwChromeStop(item.hooks)) return true;
  }
  return false;
}

function checkAgentStopHook(runtime, env = process.env) {
  if (!runtime) return null;
  const home = env.HOME ? expandTilde(env.HOME) : os.homedir();

  if (runtime === "antigravity") {
    const configPath = path.join(home, ".gemini", "config", "hooks.json");
    let installed = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const entry of Object.values(parsed)) {
          if (!entry || typeof entry !== "object" || entry.enabled === false) continue;
          if (hookListHasPwChromeStop(entry.Stop)) {
            installed = true;
            break;
          }
        }
      }
    } catch {}
    return { runtime, installed, config_path: configPath };
  }

  if (runtime === "claude") {
    const primary = path.join(home, ".claude", "settings.json");
    const candidates = [primary, path.join(home, ".claude", "settings.local.json")];
    let installed = false;
    let foundPath = primary;
    for (const p of candidates) {
      try {
        const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
        if (hookListHasPwChromeStop(parsed?.hooks?.Stop)) {
          installed = true;
          foundPath = p;
          break;
        }
      } catch {}
    }
    return { runtime, installed, config_path: foundPath };
  }

  if (runtime === "codex") {
    const codexHome = env.CODEX_HOME ? expandTilde(env.CODEX_HOME) : path.join(home, ".codex");
    const hooksJson = path.join(codexHome, "hooks.json");
    const configToml = path.join(codexHome, "config.toml");
    let installed = false;
    let foundPath = hooksJson;
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksJson, "utf8"));
      if (hookListHasPwChromeStop(parsed?.hooks?.Stop)) installed = true;
    } catch {}
    if (!installed) {
      try {
        const lines = fs.readFileSync(configToml, "utf8").split(/\r?\n/);
        let inStopHook = false;
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#")) continue;
          if (line.startsWith("[")) {
            inStopHook = /^\[\[hooks\.Stop(?:\.hooks)?\]\]$/i.test(line);
            continue;
          }
          if (inStopHook && /^command\s*=/.test(line) && hasPwChromeStopHookCmd(line)) {
            installed = true;
            foundPath = configToml;
            break;
          }
        }
      } catch {}
    }
    return { runtime, installed, config_path: foundPath };
  }

  return null;
}

function maybeEmitHookNotice(cfg) {
  if (process.env.PW_CHROME_NO_HOOK_HINT === "1") return;
  const runtime = detectActiveAgentRuntime();
  if (!runtime) return;

  const convId = conversationRawId();
  let hintMarker = "";
  if (convId) {
    const convDir = convDirFor(cfg.paths.stateDir, convId);
    hintMarker = path.join(convDir, ".hook-hinted");
    if (fs.existsSync(hintMarker)) return;
  }

  const st = checkAgentStopHook(runtime);
  if (!st || st.installed) return;

  if (hintMarker) {
    try {
      fs.mkdirSync(path.dirname(hintMarker), { recursive: true, mode: 0o700 });
      fs.writeFileSync(hintMarker, `${runtime}\n`, { mode: 0o600 });
    } catch {}
  }

  console.error(
    `pw-chrome: notice: Stop hook not configured for ${runtime} (${st.config_path}); temporary tabs still auto-close on disconnect/idle — ask user if they want to configure ${runtime}'s Stop hook (see references/setup.md; suppress: PW_CHROME_NO_HOOK_HINT=1)`
  );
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
        opts.color = r.val.toLowerCase();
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
      case "--idle-timeout": {
        const r = takeValue(argv, i, name);
        opts.idleTimeoutMs = parseNonNegInt(r.val, "--idle-timeout");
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
  const idleTimeoutMs = opts.idleTimeoutMs ?? cfg.idleTimeoutMs;

  const profile = await resolveTargetProfile(opts.profileFlag || opts.target, cfg, {
    allowProtected: opts.allowProtected,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const color = opts.color || lookupSessionColor(profile, cfg);

  if (opts.tab || opts.tabMatch) {
    if (opts.keepOpen === false) {
      die("refusing --close-on-stop when attaching an existing tab (existing user tabs are never auto-closed)");
    }
    const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
      tab: opts.tab,
      match: opts.tabMatch,
      background: opts.background ?? cfg.background,
    });
    const session =
      opts.session || defaultBridgeTabSessionName(profile, proxy.target.tabId, { sharedSession: opts.sharedSession });
    let res;
  try {
    res = attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
  } catch (err) {
    await bridgeRpc(bridge, "POST", "/session-close", { session, closeTabs: true }).catch(() => {});
    throw err;
  }
    recordConversationSession(cfg, {
      session,
      mode: "bridge-tab",
      profileDir: profile.dir,
      profileName: profile.name,
      bridgeSocket: bridge.socketPath,
      keepOpenOverride: true,
    });
    if (res.stdout) process.stdout.write(res.stdout);
    return;
  }

  const session = opts.session || defaultSessionName(profile, { sharedSession: opts.sharedSession });
  const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
    create: true,
    url: "about:blank",
    session,
    color,
    tabGroup: !opts.noTabGroup,
    background: opts.background ?? cfg.background,
    closeOnDisconnect: shouldCloseTabsOnDisconnect(opts),
  });
  let res;
  try {
    res = attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
  } catch (err) {
    await bridgeRpc(bridge, "POST", "/session-close", { session, closeTabs: true }).catch(() => {});
    throw err;
  }
  recordConversationSession(cfg, {
    session,
    mode: "bridge-session",
    profileDir: profile.dir,
    profileName: profile.name,
    bridgeSocket: bridge.socketPath,
    keepOpenOverride: opts.keepOpen,
  });
  maybeEmitHookNotice(cfg);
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
  const idleTimeoutMs = opts.idleTimeoutMs ?? cfg.idleTimeoutMs;

  const profile = await resolveTargetProfile(opts.profileFlag || opts.target, cfg, {
    allowProtected: opts.allowProtected,
  });
  const wantsExistingTab = Boolean(opts.tab || opts.tabMatch);
  const color = opts.color || lookupSessionColor(profile, cfg);

  if (wantsExistingTab) {
    if (opts.keepOpen === false) {
      die("refusing --close-on-stop when attaching an existing tab (existing user tabs are never auto-closed)");
    }
    const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
    const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
      tab: opts.tab,
      match: opts.tabMatch,
      background: opts.background ?? cfg.background,
    });
    const session =
      opts.session || defaultBridgeTabSessionName(profile, proxy.target.tabId, { sharedSession: opts.sharedSession });

    const first = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs]);
    if (first.status === 0 || !/is not open|not running/i.test(first.stdout + first.stderr)) {
      if (first.stdout) process.stdout.write(first.stdout);
      if (first.stderr) process.stderr.write(first.stderr);
      if (first.status === 0) {
        recordConversationSession(cfg, {
          session,
          mode: "bridge-tab",
          profileDir: profile.dir,
          profileName: profile.name,
          bridgeSocket: bridge.socketPath,
          keepOpenOverride: true,
        });
      }
      process.exitCode = first.status;
      return;
    }

    await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
      if (!sessionIsOpen(cfg, session)) {
        attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
        console.error(
          `pw-chrome: attached single-tab '${session}' -> '${profile.name}' tab ${proxy.target.tabId} (${proxy.target.title || "(untitled)"}; will NOT auto-close)`
        );
      }
    });
    recordConversationSession(cfg, {
      session,
      mode: "bridge-tab",
      profileDir: profile.dir,
      profileName: profile.name,
      bridgeSocket: bridge.socketPath,
      keepOpenOverride: true,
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
    if (first.status === 0) {
      recordConversationSession(cfg, {
        session,
        mode: "bridge-session",
        profileDir: profile.dir,
        profileName: profile.name,
        keepOpenOverride: opts.keepOpen,
      });
    }
    process.exitCode = first.status;
    return;
  }

  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  let didAttach = false;
  await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
    if (!sessionIsOpen(cfg, session)) {
      const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
        create: true,
        url: "about:blank",
        session,
        color,
        tabGroup: !opts.noTabGroup,
        background: opts.background ?? cfg.background,
        closeOnDisconnect: shouldCloseTabsOnDisconnect(opts),
      });
      try {
        attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
      } catch (err) {
        await bridgeRpc(bridge, "POST", "/session-close", { session, closeTabs: true }).catch(() => {});
        throw err;
      }
      didAttach = true;
      console.error(`pw-chrome: attached session '${session}' -> Chrome '${profile.name}' (${profile.dir})`);
    }
  });
  recordConversationSession(cfg, {
    session,
    mode: "bridge-session",
    profileDir: profile.dir,
    profileName: profile.name,
    bridgeSocket: bridge.socketPath,
    keepOpenOverride: opts.keepOpen,
  });
  if (didAttach) maybeEmitHookNotice(cfg);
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

async function cmdEndpoint(argv) {
  if (argv.length === 0) die("usage: pw-chrome endpoint <profile|@default> [options] [--json]");
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);
  const idleTimeoutMs = opts.idleTimeoutMs ?? cfg.idleTimeoutMs;

  const profile = await resolveTargetProfile(opts.profileFlag || opts.target, cfg, {
    allowProtected: opts.allowProtected,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const color = opts.color || lookupSessionColor(profile, cfg);

  let session = opts.session;
  let mode = "bridge-session";
  let cdpUrl = "";
  let target = null;

  if (opts.tab || opts.tabMatch) {
    if (opts.keepOpen === false) {
      die("refusing --close-on-stop when attaching an existing tab (existing user tabs are never auto-closed)");
    }
    mode = "bridge-tab";
    const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
      tab: opts.tab,
      match: opts.tabMatch,
      background: opts.background ?? cfg.background,
    });
    cdpUrl = proxy.wsUrl;
    target = proxy.target;
    session = session || defaultBridgeTabSessionName(profile, proxy.target.tabId, { sharedSession: opts.sharedSession });
    if (!sessionIsOpen(cfg, session)) {
      await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
        if (!sessionIsOpen(cfg, session)) {
          attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl });
        }
      });
    }
    recordConversationSession(cfg, {
      session,
      mode: "bridge-tab",
      profileDir: profile.dir,
      profileName: profile.name,
      bridgeSocket: bridge.socketPath,
      keepOpenOverride: true,
    });
  } else {
    session = session || defaultSessionName(profile, { sharedSession: opts.sharedSession });
    let didAttach = false;
    if (!sessionIsOpen(cfg, session)) {
      await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
        if (!sessionIsOpen(cfg, session)) {
          const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
            create: true,
            url: "about:blank",
            session,
            color,
            tabGroup: !opts.noTabGroup,
            background: opts.background ?? cfg.background,
            closeOnDisconnect: shouldCloseTabsOnDisconnect(opts),
          });
          cdpUrl = proxy.wsUrl;
          target = proxy.target;
          attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl });
          didAttach = true;
        }
      });
    }
    recordConversationSession(cfg, {
      session,
      mode: "bridge-session",
      profileDir: profile.dir,
      profileName: profile.name,
      bridgeSocket: bridge.socketPath,
      keepOpenOverride: opts.keepOpen,
    });
    if (didAttach) maybeEmitHookNotice(cfg);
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

  let session = opts.session;
  if (!session) {
    const target = opts.profileFlag || opts.target;
    if (!target) die("usage: pw-chrome detach <profile|@default> [options] (or pass --session NAME)");
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(target, cfg, profiles);
    session = defaultSessionName(profile, { sharedSession: opts.sharedSession });
  }

  const rec = findRecordedSession(cfg, session, process.cwd());
  const mode = rec?.mode || recordedSessionMode(cfg, session, process.cwd());
  if (isProtectedTabMode(mode) && opts.closeTabs) {
    die(
      `refusing --close-tabs on ${mode} session '${session}' (would risk closing user tabs); detach without --close-tabs or close specific tabs via 'pw-chrome tab-close <tabId>'`
    );
  }

  requirePlaywrightCli(cfg);
  const shouldCloseBridge =
    mode === "bridge-session"
      ? opts.closeTabs
        ? true
        : opts.keepOpen === true
          ? false
          : !rec?.keep_open
      : false;

  if (mode === "bridge-session" && rec?.bridge_socket) {
    await bridgeRpc({ socketPath: rec.bridge_socket }, "POST", "/session-policy", {
      session,
      closeOnDisconnect: shouldCloseBridge,
    }).catch(() => {});
  }
  const res = runPwCli(cfg, [`-s=${session}`, "detach"], { inherit: true });
  if (mode === "bridge-session" && rec?.bridge_socket) {
    await bridgeRpc({ socketPath: rec.bridge_socket }, "POST", "/session-close", {
      session,
      closeTabs: shouldCloseBridge,
    }).catch(() => {});
  }
  removeConversationSession(cfg, session);
  process.exitCode = res.status;
}

async function cleanupConversationDir(cfg, convDir, { closeOverride = null, quiet = false } = {}) {
  if (!fs.existsSync(convDir)) return;
  let files = [];
  try {
    files = fs.readdirSync(convDir).filter((f) => f.endsWith(".json"));
  } catch {
    return;
  }
  const hasPwCli = Boolean(findInPath(cfg.paths.pwCliBin));

  for (const file of files) {
    const recPath = path.join(convDir, file);
    let rec = null;
    try {
      rec = JSON.parse(fs.readFileSync(recPath, "utf8"));
    } catch {}
    if (rec?.session && rec?.cwd && fs.existsSync(rec.cwd) && hasPwCli) {
      const protectedTab = isProtectedTabMode(rec.mode);
      const shouldClose = protectedTab
        ? false
        : closeOverride !== null
          ? closeOverride
          : !rec.keep_open;
      if (sessionIsOpen(cfg, rec.session, rec.cwd)) {
        if (!quiet) {
          console.error(
            shouldClose
              ? `pw-chrome: closing tabs and detaching '${rec.session}' (cwd: ${rec.cwd})`
              : `pw-chrome: detaching '${rec.session}' (keeping tabs open; cwd: ${rec.cwd})`
          );
        }
        if (rec.mode === "bridge-session" && rec.bridge_socket) {
          await bridgeRpc({ socketPath: rec.bridge_socket }, "POST", "/session-policy", {
            session: rec.session,
            closeOnDisconnect: shouldClose,
          }).catch(() => {});
        }
        runPwCli(cfg, [`-s=${rec.session}`, "detach"], { cwd: rec.cwd });
      }
      if (rec.mode === "bridge-session" && rec.bridge_socket) {
        await bridgeRpc({ socketPath: rec.bridge_socket }, "POST", "/session-close", {
          session: rec.session,
          closeTabs: shouldClose,
        }).catch(() => {});
      }
    }
    try {
      fs.unlinkSync(recPath);
    } catch {}
  }
  try {
    fs.unlinkSync(path.join(convDir, ".hook-hinted"));
  } catch {}
  try {
    fs.rmdirSync(convDir);
  } catch {}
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
  if (cleanAll) {
    const convRoot = path.join(cfg.paths.stateDir, "conversations");
    if (fs.existsSync(convRoot)) {
      for (const name of fs.readdirSync(convRoot)) {
        await cleanupConversationDir(cfg, path.join(convRoot, name), { closeOverride });
      }
    }
    const open = (listOpenSessions(cfg).browsers || []).filter((b) => b.status === "open");
    for (const b of open) {
      console.error(`pw-chrome: detaching current-workspace session '${b.name}'`);
      runPwCli(cfg, [`-s=${b.name}`, "detach"]);
    }
    return;
  }

  const targetConv = convId || conversationRawId();
  if (!targetConv) die("no active conversation ID; pass --conversation ID or --all");
  await cleanupConversationDir(cfg, convDirFor(cfg.paths.stateDir, targetConv), { closeOverride });
}

function emitStopHookOk(runtime) {
  if (runtime === "claude" || runtime === "codex" || runtime === "generic") {
    process.stdout.write("{}\n");
  } else {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

async function cmdStopHook(argv) {
  let runtime = (process.env.PW_CHROME_STOP_HOOK_RUNTIME || "auto").toLowerCase();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runtime" || a.startsWith("--runtime=")) {
      const r = takeValue(argv, i, "--runtime");
      runtime = r.val.toLowerCase();
      i = r.next;
    } else {
      die(`unknown stop-hook option: ${a}`);
    }
  }
  if (!["auto", "antigravity", "claude", "codex", "generic"].includes(runtime)) {
    die(`invalid stop-hook runtime '${runtime}'`);
  }

  let raw = "";
  if (!process.stdin.isTTY) {
    try {
      raw = fs.readFileSync(0, "utf8");
    } catch {}
  }

  let outRuntime = runtime === "auto" ? "antigravity" : runtime;
  let convId = "";
  let fullyIdle = true;
  let termReason = "";

  if (raw.trim()) {
    try {
      const payload = JSON.parse(raw);
      convId = payload.conversationId || payload.session_id || payload.thread_id || "";
      if (payload.fullyIdle === false) fullyIdle = false;
      termReason = payload.terminationReason || "";
      if (
        runtime === "auto" &&
        "hook_event_name" in payload &&
        !("conversationId" in payload) &&
        !("fullyIdle" in payload)
      ) {
        outRuntime = "generic";
      }
    } catch {}
  }
  if (!convId) convId = conversationRawId();

  if (!convId || (!fullyIdle && termReason !== "USER_CANCELED")) {
    emitStopHookOk(outRuntime);
    return;
  }

  try {
    const cfg = loadConfig();
    const convDir = convDirFor(cfg.paths.stateDir, convId);
    if (fs.existsSync(convDir)) {
      await cleanupConversationDir(cfg, convDir, { quiet: true });
    }
  } catch {}

  emitStopHookOk(outRuntime);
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
        updates.idle_timeout_ms = parseNonNegInt(r.val, "--idle-timeout");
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

  const activeRuntime = detectActiveAgentRuntime();
  const activeAgentHook = activeRuntime ? checkAgentStopHook(activeRuntime) : null;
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
    config_file: { path: cfg.paths.configFile, exists: fs.existsSync(cfg.paths.configFile) },
    local_config_file: { path: cfg.paths.localConfigFile, exists: fs.existsSync(cfg.paths.localConfigFile) },
    active_agent_hook: activeAgentHook,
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
  if (activeAgentHook) {
    console.log(
      `stop_hook (${activeAgentHook.runtime}): ${activeAgentHook.installed ? "installed" : "missing"} (${activeAgentHook.config_path})`
    );
  }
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
  bridge      <install|status|path|bind|uninstall> [options]
  configure   [--default-profile P] [--protect P] [--unprotect P] [--idle-timeout MS] [--write]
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
  stop-hook   [--runtime auto|antigravity|claude|codex|generic]

Common Options:
  --profile/-p NAME     Target Chrome profile (display name, dir name, or @default)
  --session/-s NAME     Tab Group / Playwright session name (auto-scoped per agent conversation)
  --shared-session      Reuse profile-level session name across conversations
  --tab ID|IDX          Attach silently to a single existing tab (never auto-closed)
  --tab-match STR       Attach silently to the first existing tab matching title/URL substring
  --foreground          Bring tab to foreground (implies --keep-open)
  --background          Silent background attach (default)
  --keep-open           Keep temporary session tabs open on detach/stop-hook (turns group grey)
  --close-on-stop       Close temporary session tabs on stop-hook (default; refused on --tab)
  --allow-protected     Allow protected profile access (alias: --allow-personal)
  --no-launch           Fail instead of auto-launching Chrome when an installed profile is closed
  --no-tab-group        Create temporary session tabs without a Tab Group
  --idle-timeout MS     Idle detach timeout in ms (default: 3600000; 0 disables)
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
      return cmdStopHook(rest);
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
        `unknown subcommand: ${sub} (try: doctor, profiles, bridge, configure, install, tabs, tab-focus, tab-close, tab-new, attach, run, endpoint, detach, cleanup, stop-hook)`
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
