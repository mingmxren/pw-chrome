#!/usr/bin/env node
/**
 * pw-chrome.mjs - Unified zero-dependency CLI for Chrome / Edge automation via @playwright/cli.
 *
 * Two orthogonal modes:
 *   1. Session Tab Group mode (default, pass <profile> or @default):
 *      Playwright Extension per-profile isolation, auto-attach, protected-profile guardrails,
 *      --resume grey-group reattachment, --interactive picker, and turn-end tab cleanup.
 *   2. All-Tabs CDP mode (pass @all):
 *      Zero-freeze local CDP broker (cdp-broker.mjs) for instant tab listing/focus/close/new,
 *      plus single-tab filtered CDP proxy (--tab / --tab-match) so Playwright attaches ONLY
 *      one chosen tab without waking hundreds of tabs or ever auto-closing user tabs.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_IDLE_TIMEOUT_MS,
  brokerKey,
  brokerRpc,
  brokerStatus,
  formatTabTable,
  stopAllBrokers,
  stopBroker,
} from "./cdp-broker.mjs";
import {
  BRIDGE_EXT_ID,
  BRIDGE_HOST_NAME,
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
const EXT_ID_DEFAULT = "mmlmfjhmonkocbjadbfplnigmagldckm";
const EXT_STORE_URL = `https://chromewebstore.google.com/detail/playwright-extension/${EXT_ID_DEFAULT}`;
const LAUNCHER_MARKER = "# pw-chrome-launcher-v1";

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
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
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

// ---------------------------------------------------------------------------
// Paths & Configuration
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
    tokensFile: env.PW_CHROME_TOKENS_FILE ? expandTilde(env.PW_CHROME_TOKENS_FILE) : path.join(configDir, "tokens.env"),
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

  let browser = String(browserOverride || process.env.PW_CHROME_BROWSER || merged.browser || "chrome")
    .trim()
    .toLowerCase();
  if (!SUPPORTED_BROWSERS.has(browser)) {
    die(`unsupported browser '${browser}' (supported: ${[...SUPPORTED_BROWSERS].join(", ")})`);
  }

  let userDataDir = expandTilde(
    userDataDirOverride || process.env.PW_CHROME_USER_DATA_DIR || merged.user_data_dir || ""
  );
  let customUserDataDir = Boolean(userDataDir);
  if (!userDataDir) {
    userDataDir = defaultUserDataDirForBrowser(browser);
    customUserDataDir = false;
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

  const suppressBeforeunload =
    process.env.PW_CHROME_SUPPRESS_BEFOREUNLOAD !== undefined
      ? parseBool(process.env.PW_CHROME_SUPPRESS_BEFOREUNLOAD, "PW_CHROME_SUPPRESS_BEFOREUNLOAD")
      : merged.suppress_beforeunload !== false;

  const idleTimeoutMs =
    process.env.PW_CHROME_IDLE_TIMEOUT_MS !== undefined
      ? parseNonNegInt(process.env.PW_CHROME_IDLE_TIMEOUT_MS, "PW_CHROME_IDLE_TIMEOUT_MS")
      : merged.idle_timeout_ms !== undefined && merged.idle_timeout_ms !== null
        ? parseNonNegInt(merged.idle_timeout_ms, "idle_timeout_ms")
        : DEFAULT_IDLE_TIMEOUT_MS;

  const allowAllTabs =
    process.env.PW_CHROME_ALLOW_ALL_TABS !== undefined
      ? parseBool(process.env.PW_CHROME_ALLOW_ALL_TABS, "PW_CHROME_ALLOW_ALL_TABS")
      : merged.allow_all_tabs === true;

  return {
    paths,
    browser,
    userDataDir,
    customUserDataDir,
    extensionId: String(process.env.PW_CHROME_EXTENSION_ID || merged.extension_id || EXT_ID_DEFAULT).trim(),
    defaultProfile: String(process.env.PW_CHROME_DEFAULT_PROFILE || merged.default_profile || "").trim(),
    protectedProfiles,
    background,
    suppressBeforeunload,
    idleTimeoutMs,
    allowAllTabs,
    sessionColors: merged.session_colors || {},
  };
}

// ---------------------------------------------------------------------------
// Chrome Profiles & Tokens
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
      extensionInstalled: extensionInstalledInDir(cfg.userDataDir, dir, cfg.extensionId),
      bridgeInstalled: isBridgeExtInstalledInProfile(path.join(cfg.userDataDir, dir)),
    }));
}

function extensionInstalledInDir(userDataDir, dir, extId) {
  const profilePath = path.join(userDataDir, dir);
  if (fs.existsSync(path.join(profilePath, "Extensions", extId))) return true;
  const needle = `"${extId}"`;
  for (const pref of ["Preferences", "Secure Preferences"]) {
    const prefPath = path.join(profilePath, pref);
    if (!fs.existsSync(prefPath)) continue;
    try {
      const raw = fs.readFileSync(prefPath, "utf8");
      if (!raw.includes(needle)) continue;
      const obj = JSON.parse(raw);
      const entry = obj?.extensions?.settings?.[extId];
      if (entry && typeof entry === "object" && Object.keys(entry).length > 0) return true;
    } catch {}
  }
  return false;
}

function isProtectedProfile(profile, cfg) {
  const prot = new Set(cfg.protectedProfiles.map((s) => s.toLowerCase()));
  return prot.has(profile.dir.toLowerCase()) || prot.has(profile.name.toLowerCase());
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

function readTokensMap(tokensFile, { warnPerms = true } = {}) {
  const map = new Map();
  if (!fs.existsSync(tokensFile)) return map;
  if (warnPerms && process.platform !== "win32") {
    try {
      const mode = fs.statSync(tokensFile).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        console.error(
          `pw-chrome: warning: ${tokensFile} has mode ${mode.toString(8).padStart(3, "0")}; run 'chmod 600 ${tokensFile}'`
        );
      }
    } catch {}
  }
  const lines = fs.readFileSync(tokensFile, "utf8").split(/\r?\n/);
  for (let line of lines) {
    line = line.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && val) map.set(key, val);
  }
  return map;
}

function lookupToken(tokensMap, profile) {
  return tokensMap.get(profile.name.toLowerCase()) || tokensMap.get(profile.dir.toLowerCase()) || "";
}

function lookupSessionColor(profile, cfg) {
  const nl = profile.name.toLowerCase();
  const dl = profile.dir.toLowerCase();
  for (const [k, v] of Object.entries(cfg.sessionColors || {})) {
    const kl = k.toLowerCase();
    if ((kl === nl || kl === dl) && SUPPORTED_COLORS.has(String(v).toLowerCase())) {
      return String(v).toLowerCase();
    }
  }
  if (isProtectedProfile(profile, cfg)) return "red";
  return "";
}

function conversationRawId() {
  return process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.CODEX_THREAD_ID || process.env.CLAUDE_SESSION_ID || "";
}

function conversationScopeId() {
  const raw = conversationRawId();
  if (!raw) return "";
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6);
}

function defaultSessionName(profile, { sharedSession = false } = {}) {
  let slug = profile.name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    slug = profile.dir.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "chrome";
  }
  const conv = sharedSession ? "" : conversationScopeId();
  return conv ? `${slug}-${conv}` : slug;
}

function defaultAllTabsSessionName(shortId = "", { sharedSession = false } = {}) {
  const base = shortId ? `chrome-tab-${String(shortId).toLowerCase()}` : "chrome-all";
  const conv = sharedSession ? "" : conversationScopeId();
  return conv ? `${base}-${conv}` : base;
}

function defaultBridgeTabSessionName(profile, tabId, { sharedSession = false } = {}) {
  const pSlug = String(profile?.name || profile?.dir || "chrome")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "chrome";
  const base = `bridge-tab-${pSlug}-${tabId}`;
  const conv = sharedSession ? "" : conversationScopeId();
  return conv ? `${base}-${conv}` : base;
}

function isProtectedTabMode(mode) {
  return mode === "all-tabs" || mode === "bridge-tab";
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
  { session, mode = "session", profileDir = "", profileName = "", bridgeSocket = "", keepOpenOverride = null }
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
      if (hookListHasPwChromeStop(parsed?.hooks?.Stop)) {
        installed = true;
      }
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
  if (session.startsWith("chrome-tab-") || session === "chrome-all" || session.startsWith("chrome-all-")) {
    return "all-tabs";
  }
  return "session";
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
// Playwright CLI Execution & Init Script
// ---------------------------------------------------------------------------

function requirePlaywrightCli(cfg) {
  if (!findInPath(cfg.paths.pwCliBin)) {
    die(
      `missing required command: ${cfg.paths.pwCliBin} (install with: npm install -g @playwright/cli@latest)`
    );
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
  return Array.isArray(data.browsers) && data.browsers.some((b) => b.name === session && b.status === "open");
}

function ensureBeforeunloadInitScript(outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const scriptPath = path.join(outputDir, "suppress-beforeunload.js");
  const content = `(() => {
  const origAdd = EventTarget.prototype.addEventListener;
  try {
    EventTarget.prototype.addEventListener = function(type, listener, options) {
      if (typeof type === 'string' && type.toLowerCase() === 'beforeunload') return;
      return origAdd.call(this, type, listener, options);
    };
    origAdd.call(window, 'beforeunload', (event) => {
      try { Object.defineProperty(event, 'returnValue', { configurable: true, get() { return ''; }, set() {} }); } catch {}
      try { event.preventDefault = () => {}; } catch {}
      event.stopImmediatePropagation();
    }, { capture: true });
  } catch {}
  try {
    Object.defineProperty(window, 'onbeforeunload', { configurable: true, enumerable: true, get() { return null; }, set() {} });
  } catch {}
})();
`;
  try {
    if (fs.existsSync(scriptPath) && fs.readFileSync(scriptPath, "utf8") === content) {
      return scriptPath;
    }
  } catch {}
  writeFileAtomic(scriptPath, content, 0o644);
  return scriptPath;
}

function shouldCloseTabsOnDisconnect(opts) {
  return opts.keepOpen !== true && !opts.interactive && !opts.resume;
}

function attachExtensionSession(
  cfg,
  profile,
  {
    session,
    color,
    background,
    interactive,
    resume,
    noTabGroup,
    idleTimeoutMs,
    suppressBeforeunload,
    closeTabsOnDisconnect = false,
  }
) {
  if (resume && noTabGroup) {
    die("cannot combine --resume with --no-tab-group (resuming requires a named Tab Group)");
  }
  const tokens = readTokensMap(cfg.paths.tokensFile);
  let token = "";
  let effectiveBg = background;
  if (interactive) {
    token = "";
    effectiveBg = false;
  } else {
    token = lookupToken(tokens, profile);
    if (!token) {
      die(
        `missing token for profile '${profile.name}' (${profile.dir}) in ${cfg.paths.tokensFile} (run 'pw-chrome init', add '${profile.name}=<token>', or pass --interactive)`
      );
    }
  }

  const args = ["attach", `--extension=${cfg.browser}`, `--session=${session}`];
  if (noTabGroup) args.push("--no-tab-group");
  else if (color) args.push(`--session-color=${color}`);
  if (idleTimeoutMs > 0) args.push(`--idle-timeout=${idleTimeoutMs}`);

  fs.mkdirSync(cfg.paths.outputDir, { recursive: true });
  const env = { ...process.env };
  delete env.PLAYWRIGHT_MCP_BACKGROUND;
  delete env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  delete env.PLAYWRIGHT_MCP_RESUME_SESSION;
  delete env.PLAYWRIGHT_MCP_USER_DATA_DIR;
  delete env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT;
  env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME = profile.dir;
  env.PLAYWRIGHT_MCP_OUTPUT_DIR = cfg.paths.outputDir;
  if (cfg.customUserDataDir) env.PLAYWRIGHT_MCP_USER_DATA_DIR = cfg.userDataDir;
  if (effectiveBg) env.PLAYWRIGHT_MCP_BACKGROUND = "1";
  if (token) env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token;
  if (resume) env.PLAYWRIGHT_MCP_RESUME_SESSION = "1";
  if (closeTabsOnDisconnect && !interactive && !resume) {
    env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT = "1";
  }
  if (suppressBeforeunload && !env.PLAYWRIGHT_MCP_INIT_SCRIPT) {
    env.PLAYWRIGHT_MCP_INIT_SCRIPT = ensureBeforeunloadInitScript(cfg.paths.outputDir);
  }

  const res = runPwCli(cfg, args, { env });
  if (res.status !== 0) {
    die((res.stderr || res.stdout || `failed to attach session '${session}'`).trim(), res.status);
  }
  return res;
}

function attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl }) {
  const args = ["attach", `--cdp=${cdpUrl}`, `--session=${session}`];
  if (idleTimeoutMs > 0) args.push(`--idle-timeout=${idleTimeoutMs}`);

  fs.mkdirSync(cfg.paths.outputDir, { recursive: true });
  const env = { ...process.env };
  delete env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  delete env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME;
  delete env.PLAYWRIGHT_MCP_BACKGROUND;
  delete env.PLAYWRIGHT_MCP_RESUME_SESSION;
  delete env.PLAYWRIGHT_MCP_INIT_SCRIPT;
  delete env.PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT;
  env.PLAYWRIGHT_MCP_OUTPUT_DIR = cfg.paths.outputDir;

  const res = runPwCli(cfg, args, { env });
  if (res.status !== 0) {
    die((res.stderr || res.stdout || `failed to attach CDP session '${session}'`).trim(), res.status);
  }
  return res;
}

// ---------------------------------------------------------------------------
// All-Tabs CDP Broker Guard & Helpers
// ---------------------------------------------------------------------------

function checkAllTabsGuard(cfg, allowProtected) {
  if (cfg.protectedProfiles.length > 0 && !cfg.allowAllTabs && !allowProtected) {
    die(
      `refusing all-tabs CDP access while protected_profiles (${cfg.protectedProfiles.join(", ")}) are configured; remote debugging exposes all open Chrome profiles. Pass --allow-protected (or --allow-all-profiles) if explicitly requested, or set allow_all_tabs=true`
    );
  }
}

function brokerOptsFor(cfg, { cdpUrl = "", idleTimeoutMs = cfg.idleTimeoutMs } = {}) {
  const basis = cdpUrl || cfg.userDataDir;
  return {
    stateDir: cfg.paths.stateDir,
    key: brokerKey(cfg.browser, basis),
    browser: cfg.browser,
    userDataDir: cfg.userDataDir,
    cdpUrl,
    idleTimeoutMs,
  };
}

function remoteDebuggingAvailable(cfg) {
  return fs.existsSync(path.join(cfg.userDataDir, "DevToolsActivePort"));
}

function buildRemoteDebuggingUrl(cfg) {
  const base = `remote-debugging://${cfg.browser}`;
  return cfg.customUserDataDir ? `${base}?userDataDir=${encodeURIComponent(cfg.userDataDir)}` : base;
}

// ---------------------------------------------------------------------------
// Unified Flag Parser
// ---------------------------------------------------------------------------

function takeValue(argv, i, flag) {
  const eq = argv[i].indexOf("=");
  if (eq !== -1) return { val: argv[i].slice(eq + 1), next: i };
  if (i + 1 >= argv.length) die(`${flag} requires a value`);
  return { val: argv[i + 1], next: i + 1 };
}

function parseSessionArgs(argv, { stopAtCommand = false } = {}) {
  const opts = {
    target: "",
    profileFlag: "",
    driver: "auto",
    allTabs: false,
    browser: "",
    userDataDir: "",
    cdpUrl: "",
    session: "",
    sharedSession: false,
    color: "",
    background: null,
    keepOpen: null,
    suppressBeforeunload: null,
    allowProtected: false,
    interactive: false,
    resume: false,
    noTabGroup: false,
    idleTimeoutMs: null,
    tab: "",
    tabMatch: "",
    unsafeAttachAll: false,
    closeTabs: false,
    keepBroker: false,
    stopBroker: false,
    json: false,
    keepQuery: false,
    match: "",
    url: "",
    title: "",
    context: "",
    group: "",
    limit: 0,
    positionals: [],
    commandArgs: [],
  };

  let i = 0;
  if (argv[0] === "@all") {
    opts.allTabs = true;
    i = 1;
  } else if (argv[0] && !argv[0].startsWith("-")) {
    opts.target = argv[0];
    i = 1;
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
      case "--driver": {
        const r = takeValue(argv, i, name);
        const drv = r.val.toLowerCase();
        if (!["auto", "bridge", "playwright-ext"].includes(drv)) {
          die(`invalid --driver '${r.val}' (expected: auto, bridge, playwright-ext)`);
        }
        opts.driver = drv;
        i = r.next;
        break;
      }
      case "--group": {
        const r = takeValue(argv, i, name);
        opts.group = r.val;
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
      case "--cdp-url": {
        const r = takeValue(argv, i, name);
        opts.cdpUrl = r.val;
        opts.allTabs = true;
        i = r.next;
        break;
      }
      case "--all-tabs":
        opts.allTabs = true;
        break;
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
      case "--allow-beforeunload":
        opts.suppressBeforeunload = false;
        break;
      case "--suppress-beforeunload":
        opts.suppressBeforeunload = true;
        break;
      case "--allow-protected":
      case "--allow-personal":
      case "--allow-all-profiles":
        opts.allowProtected = true;
        break;
      case "--interactive":
        opts.interactive = true;
        break;
      case "--resume":
        opts.resume = true;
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
      case "--unsafe-attach-all-tabs":
        opts.unsafeAttachAll = true;
        break;
      case "--close-tabs":
        opts.closeTabs = true;
        break;
      case "--keep-broker":
        opts.keepBroker = true;
        break;
      case "--stop-broker":
        opts.stopBroker = true;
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

  if (opts.allTabs && opts.target) {
    die(`cannot combine profile '${opts.target}' with --all-tabs (use '@all')`);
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
  const tokens = readTokensMap(cfg.paths.tokensFile, { warnPerms: false });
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
    const prot = isProtectedProfile(p, cfg);
    const liveB = bridgeByDir.get(p.dir.toLowerCase()) || null;
    return {
      dir: p.dir,
      name: p.name,
      bridge_installed: p.bridgeInstalled,
      bridge_online: Boolean(liveB),
      extension_installed: p.extensionInstalled,
      token_set: Boolean(lookupToken(tokens, p)),
      protected: prot,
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
    ["DIR", "NAME", "BRIDGE", "EXT", "TOKEN", "GUARD", "SESSION", "STATUS"],
    ...items.map((x) => [
      x.dir,
      x.name,
      x.bridge_online ? "online" : x.bridge_installed ? "installed" : "no",
      x.extension_installed ? "yes" : "no",
      x.token_set ? "set" : "missing",
      x.protected ? "protected" : "-",
      x.session,
      x.status === "open" ? "open" : "-",
    ]),
  ];
  console.log(formatTable(rows));
}

async function cmdInit(argv) {
  let includeAll = false;
  let browser = "";
  let userDataDir = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") includeAll = true;
    else if (a === "--browser" || a.startsWith("--browser=")) {
      const r = takeValue(argv, i, "--browser");
      browser = r.val;
      i = r.next;
    } else if (a === "--user-data-dir" || a.startsWith("--user-data-dir=")) {
      const r = takeValue(argv, i, "--user-data-dir");
      userDataDir = r.val;
      i = r.next;
    } else {
      die(`unknown init option: ${a}`);
    }
  }

  const cfg = loadConfig({ browserOverride: browser, userDataDirOverride: userDataDir });
  const profiles = readChromeProfiles(cfg);
  const tokensFile = cfg.paths.tokensFile;
  fs.mkdirSync(path.dirname(tokensFile), { recursive: true, mode: 0o700 });

  const existing = readTokensMap(tokensFile, { warnPerms: false });
  let created = false;
  if (!fs.existsSync(tokensFile)) {
    const header = [
      "# Playwright Extension tokens per Chrome profile (chmod 600, never commit).",
      "# Format: <Profile Name or Directory>=<PLAYWRIGHT_MCP_EXTENSION_TOKEN>",
      `# Extension: ${EXT_STORE_URL}`,
      "",
    ].join("\n");
    writeFileAtomic(tokensFile, header, 0o600);
    created = true;
  } else if (process.platform !== "win32") {
    try {
      fs.chmodSync(tokensFile, 0o600);
    } catch {}
  }

  const toAppend = [];
  let missingExtCount = 0;
  for (const p of profiles) {
    if (!p.extensionInstalled) missingExtCount++;
    if (!includeAll && !p.extensionInstalled) continue;
    if (lookupToken(existing, p)) continue;
    const tag = isProtectedProfile(p, cfg) ? " (protected)" : "";
    toAppend.push(`# ${p.dir}${tag}${p.extensionInstalled ? "" : " [extension not detected]"}`);
    toAppend.push(`${p.name}=`);
  }

  if (toAppend.length > 0) {
    fs.appendFileSync(tokensFile, `${toAppend.join("\n")}\n`, { mode: 0o600 });
  }

  console.log(`${created ? "Created" : "Updated"} ${tokensFile} (mode 600)`);
  console.log(`Added ${toAppend.length / 2} token placeholder(s); existing tokens preserved.`);
  if (missingExtCount > 0) {
    console.log(`Install Playwright Extension in target profiles: ${EXT_STORE_URL}`);
  }
  console.log("Paste each profile's token locally, then verify with: pw-chrome profiles");
}

async function resolveAllTabsProxy(cfg, opts, idleTimeoutMs) {
  if (opts.tab || opts.tabMatch) {
    const res = await brokerRpc(brokerOptsFor(cfg, { cdpUrl: opts.cdpUrl, idleTimeoutMs }), "POST", "/proxy-url", {
      tab: opts.tab,
      match: opts.tabMatch,
    });
    if (!res?.wsUrl) die("CDP broker did not return a single-tab proxy URL");
    return {
      wsUrl: res.wsUrl,
      target: res.target || null,
      shortId: res.target?.shortId || "",
      label: res.target
        ? `${res.target.shortId} [${res.target.index}] ${res.target.title || "(untitled)"}`
        : res.wsUrl,
    };
  }
  if (opts.unsafeAttachAll) {
    const wsUrl = opts.cdpUrl || buildRemoteDebuggingUrl(cfg);
    if (!opts.cdpUrl && !remoteDebuggingAvailable(cfg)) {
      const inspectUrl = cfg.browser.startsWith("msedge")
        ? "edge://inspect/#remote-debugging"
        : "chrome://inspect/#remote-debugging";
      die(
        `remote debugging is not enabled for '${cfg.browser}' (missing ${path.join(cfg.userDataDir, "DevToolsActivePort")}). Open ${inspectUrl} and enable remote debugging, or pass --cdp-url <url>`
      );
    }
    return { wsUrl, target: null, shortId: "", label: wsUrl };
  }
  die(
    "all-tabs Playwright commands require --tab <id|index> or --tab-match <substr> so ONLY one tab is attached (prevents freezing Chrome). Run 'pw-chrome tabs --allow-protected' to list tabs first"
  );
}

async function resolveProfileBridge(cfg, profile, opts, { requireOnline = false } = {}) {
  if (opts.driver === "playwright-ext" || opts.interactive || opts.resume) {
    if (requireOnline) {
      die("--tab/--tab-match on a profile requires the pw-chrome Native Bridge (remove --driver=playwright-ext/--interactive/--resume)");
    }
    return null;
  }
  const bridge = await findBridgeForProfile(cfg.paths.stateDir, profile, { userDataDir: cfg.userDataDir });
  if (!bridge && (requireOnline || opts.driver === "bridge")) {
    die(
      `pw-chrome Native Bridge is not online for profile '${profile.name}' (${profile.dir}). Run 'pw-chrome bridge install' and load unpacked extension (${path.join(cfg.paths.dataDir, "extension")}) in that Chrome profile, then verify with 'pw-chrome bridge status'`
    );
  }
  return bridge;
}

async function cmdAttach(argv) {
  if (argv.length === 0) die("usage: pw-chrome attach <profile|@all> [options]");
  const opts = parseSessionArgs(argv);
  if (!opts.allTabs && !opts.target) die("usage: pw-chrome attach <profile|@all> [options]");

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);
  const idleTimeoutMs = opts.idleTimeoutMs ?? cfg.idleTimeoutMs;

  if (opts.allTabs) {
    if (opts.keepOpen === false) {
      die("refusing --close-on-stop on all-tabs CDP session (all-tabs mode never auto-closes browser tabs)");
    }
    checkAllTabsGuard(cfg, opts.allowProtected);
    const proxy = await resolveAllTabsProxy(cfg, opts, idleTimeoutMs);
    const session = opts.session || defaultAllTabsSessionName(proxy.shortId, { sharedSession: opts.sharedSession });
    const res = attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
    recordConversationSession(cfg, { session, mode: "all-tabs", profileName: "@all", keepOpenOverride: true });
    if (res.stdout) process.stdout.write(res.stdout);
    return;
  }

  const profiles = readChromeProfiles(cfg);
  const profile = resolveProfile(opts.target, cfg, profiles);
  if (isProtectedProfile(profile, cfg) && !opts.allowProtected) {
    die(`refusing to access protected profile '${profile.name}' (${profile.dir}); pass --allow-protected if explicitly requested`);
  }

  const wantsExistingTab = Boolean(opts.tab || opts.tabMatch);
  const bridge = await resolveProfileBridge(cfg, profile, opts, { requireOnline: wantsExistingTab });
  const color = opts.color || lookupSessionColor(profile, cfg);

  if (bridge && wantsExistingTab) {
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
    const res = attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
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

  if (bridge) {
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
    const res = attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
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
    return;
  }

  const session = opts.session || defaultSessionName(profile, { sharedSession: opts.sharedSession });
  const res = attachExtensionSession(cfg, profile, {
    session,
    color,
    background: opts.background ?? cfg.background,
    interactive: opts.interactive,
    resume: opts.resume,
    noTabGroup: opts.noTabGroup,
    idleTimeoutMs,
    suppressBeforeunload: opts.suppressBeforeunload ?? cfg.suppressBeforeunload,
    closeTabsOnDisconnect: shouldCloseTabsOnDisconnect(opts),
  });
  recordConversationSession(cfg, {
    session,
    mode: "session",
    profileDir: profile.dir,
    profileName: profile.name,
    keepOpenOverride: opts.keepOpen,
  });
  maybeEmitHookNotice(cfg);
  if (res.stdout) process.stdout.write(res.stdout);
}

async function cmdRun(argv) {
  if (argv.length === 0) die("usage: pw-chrome run <profile|@all> [options] [--] <playwright-cli subcommand...>");
  const opts = parseSessionArgs(argv, { stopAtCommand: true });
  if (!opts.allTabs && !opts.target) {
    die("usage: pw-chrome run <profile|@all> [options] [--] <playwright-cli subcommand...>");
  }
  if (opts.commandArgs.length === 0) {
    die("usage: pw-chrome run <profile|@all> [options] [--] <playwright-cli subcommand...>");
  }

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const idleTimeoutMs = opts.idleTimeoutMs ?? cfg.idleTimeoutMs;

  // Route lightweight all-tabs tab operations straight to the zero-freeze CDP broker.
  if (opts.allTabs && !opts.unsafeAttachAll) {
    const sub = opts.commandArgs[0];
    const subRest = opts.commandArgs.slice(1);
    const passthrough = [];
    if (opts.browser) passthrough.push(`--browser=${opts.browser}`);
    if (opts.userDataDir) passthrough.push(`--user-data-dir=${opts.userDataDir}`);
    if (opts.cdpUrl) passthrough.push(`--cdp-url=${opts.cdpUrl}`);
    if (opts.allowProtected) passthrough.push("--allow-protected");
    if (opts.json) passthrough.push("--json");
    if (opts.keepQuery) passthrough.push("--keep-query");
    if (sub === "tab-list") return cmdTabs([...passthrough, ...subRest]);
    if (sub === "tab-select" && subRest.length > 0) return cmdTabFocus([...subRest, ...passthrough]);
    if (sub === "tab-close" && subRest.length > 0) return cmdTabClose([...subRest, ...passthrough]);
    if (sub === "tab-new") return cmdTabNew([...subRest, ...passthrough]);
  }

  requirePlaywrightCli(cfg);

  if (opts.allTabs) {
    if (opts.keepOpen === false) {
      die("refusing --close-on-stop on all-tabs CDP session (all-tabs mode never auto-closes browser tabs)");
    }
    checkAllTabsGuard(cfg, opts.allowProtected);
    const proxy = await resolveAllTabsProxy(cfg, opts, idleTimeoutMs);
    const session = opts.session || defaultAllTabsSessionName(proxy.shortId, { sharedSession: opts.sharedSession });

    // Optimistic execution: try running directly if session is already attached.
    const first = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs]);
    if (first.status === 0 || !/is not open|not running/i.test(first.stdout + first.stderr)) {
      if (first.stdout) process.stdout.write(first.stdout);
      if (first.stderr) process.stderr.write(first.stderr);
      if (first.status === 0) {
        recordConversationSession(cfg, { session, mode: "all-tabs", profileName: "@all", keepOpenOverride: true });
      }
      process.exitCode = first.status;
      return;
    }

    await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
      if (!sessionIsOpen(cfg, session)) {
        attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
        console.error(
          `pw-chrome: attached single-tab CDP session '${session}' -> ${proxy.label} (tabs will NOT be auto-closed)`
        );
      }
    });
    recordConversationSession(cfg, { session, mode: "all-tabs", profileName: "@all", keepOpenOverride: true });
    const second = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs], { inherit: true });
    process.exitCode = second.status;
    return;
  }

  // Mode 1: Per-Profile (Native Bridge if online, otherwise Microsoft Playwright Extension)
  const profiles = readChromeProfiles(cfg);
  const profile = resolveProfile(opts.target, cfg, profiles);
  if (isProtectedProfile(profile, cfg) && !opts.allowProtected) {
    die(`refusing to access protected profile '${profile.name}' (${profile.dir}); pass --allow-protected if explicitly requested`);
  }

  const wantsExistingTab = Boolean(opts.tab || opts.tabMatch);
  const bridge = await resolveProfileBridge(cfg, profile, opts, { requireOnline: wantsExistingTab });
  const color = opts.color || lookupSessionColor(profile, cfg);

  if (bridge && wantsExistingTab) {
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
          `pw-chrome: attached bridge single-tab '${session}' -> '${profile.name}' tab ${proxy.target.tabId} (${proxy.target.title || "(untitled)"}; will NOT auto-close)`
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

  if (bridge) {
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
          bridgeSocket: bridge.socketPath,
          keepOpenOverride: opts.keepOpen,
        });
      }
      process.exitCode = first.status;
      return;
    }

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
        attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl: proxy.wsUrl });
        didAttach = true;
        console.error(
          `pw-chrome: attached bridge session '${session}' -> Chrome '${profile.name}' (${profile.dir})`
        );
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
    return;
  }

  if (!opts.resume && !opts.interactive) {
    const first = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs]);
    if (first.status === 0 || !/is not open|not running/i.test(first.stdout + first.stderr)) {
      if (first.stdout) process.stdout.write(first.stdout);
      if (first.stderr) process.stderr.write(first.stderr);
      if (first.status === 0) {
        recordConversationSession(cfg, {
          session,
          mode: "session",
          profileDir: profile.dir,
          profileName: profile.name,
          keepOpenOverride: opts.keepOpen,
        });
      }
      process.exitCode = first.status;
      return;
    }
  }

  let didAttach = false;
  await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
    if (!sessionIsOpen(cfg, session)) {
      attachExtensionSession(cfg, profile, {
        session,
        color,
        background: opts.background ?? cfg.background,
        interactive: opts.interactive,
        resume: opts.resume,
        noTabGroup: opts.noTabGroup,
        idleTimeoutMs,
        suppressBeforeunload: opts.suppressBeforeunload ?? cfg.suppressBeforeunload,
        closeTabsOnDisconnect: shouldCloseTabsOnDisconnect(opts),
      });
      didAttach = true;
      console.error(`pw-chrome: attached session '${session}' -> Chrome '${profile.name}' (${profile.dir})`);
    }
  });
  recordConversationSession(cfg, {
    session,
    mode: "session",
    profileDir: profile.dir,
    profileName: profile.name,
    keepOpenOverride: opts.keepOpen,
  });
  if (didAttach) maybeEmitHookNotice(cfg);
  const second = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs], { inherit: true });
  process.exitCode = second.status;
}

async function cmdTabs(argv) {
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profileQuery = opts.profileFlag || (opts.target && !opts.allTabs ? opts.target : "");

  // Per-profile tab listing: prefer Native Bridge (instant, all existing tabs in that profile),
  // falling back to Microsoft Playwright Extension session tab-list if bridge is offline.
  if (profileQuery) {
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(profileQuery, cfg, profiles);
    if (isProtectedProfile(profile, cfg) && !opts.allowProtected) {
      die(`refusing to access protected profile '${profile.name}' (${profile.dir}); pass --allow-protected if explicitly requested`);
    }
    const bridge = await resolveProfileBridge(cfg, profile, opts, { requireOnline: opts.driver === "bridge" });
    if (bridge) {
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
      return;
    }

    const fwd = [profileQuery];
    if (opts.browser) fwd.push(`--browser=${opts.browser}`);
    if (opts.userDataDir) fwd.push(`--user-data-dir=${opts.userDataDir}`);
    if (opts.session) fwd.push(`--session=${opts.session}`);
    if (opts.sharedSession) fwd.push("--shared-session");
    if (opts.allowProtected) fwd.push("--allow-protected");
    return cmdRun([...fwd, "tab-list"]);
  }

  checkAllTabsGuard(cfg, opts.allowProtected);
  const qs = new URLSearchParams();
  if (opts.match) qs.set("match", opts.match);
  if (opts.url) qs.set("url", opts.url);
  if (opts.title) qs.set("title", opts.title);
  if (opts.context) qs.set("context", opts.context);
  if (opts.limit > 0) qs.set("limit", String(opts.limit));
  if (opts.keepQuery) qs.set("keepQuery", "1");

  const res = await brokerRpc(
    brokerOptsFor(cfg, { cdpUrl: opts.cdpUrl, idleTimeoutMs: opts.idleTimeoutMs ?? cfg.idleTimeoutMs }),
    "GET",
    `/tabs?${qs.toString()}`
  );
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(formatTabTable(res.tabs || []));
    if (res.total !== res.count) {
      console.error(`(showing ${res.count} of ${res.total} open page tab(s))`);
    }
  }
}

async function cmdTabFocus(argv) {
  const opts = parseSessionArgs(argv);
  const tabSel = opts.tab || opts.target || opts.positionals[0] || "";
  if (!tabSel && !opts.match && !opts.url && !opts.title) {
    die("usage: pw-chrome tab-focus <id|index> [--profile P] [--match STR] [--allow-protected] [--json]");
  }
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  if (opts.profileFlag) {
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(opts.profileFlag, cfg, profiles);
    if (isProtectedProfile(profile, cfg) && !opts.allowProtected) {
      die(`refusing to access protected profile '${profile.name}' (${profile.dir}); pass --allow-protected if explicitly requested`);
    }
    const bridge = await resolveProfileBridge(cfg, profile, opts, { requireOnline: true });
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
    return;
  }

  checkAllTabsGuard(cfg, opts.allowProtected);
  const res = await brokerRpc(
    brokerOptsFor(cfg, { cdpUrl: opts.cdpUrl, idleTimeoutMs: opts.idleTimeoutMs ?? cfg.idleTimeoutMs }),
    "POST",
    "/focus",
    { tab: tabSel, match: opts.match, url: opts.url, title: opts.title }
  );
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const t = res.target;
    console.log(`focused [${t.index}] ${t.shortId} ${t.title || "(untitled)"} (${t.url})`);
  }
}

async function cmdTabClose(argv) {
  const opts = parseSessionArgs(argv);
  const targets = [];
  if (opts.target) targets.push(opts.target);
  targets.push(...opts.positionals);
  if (opts.tab) targets.push(opts.tab);
  if (targets.length === 0) {
    die("usage: pw-chrome tab-close <id|index>... [--profile P] [--allow-protected] [--json]");
  }
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  if (opts.profileFlag) {
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(opts.profileFlag, cfg, profiles);
    if (isProtectedProfile(profile, cfg) && !opts.allowProtected) {
      die(`refusing to access protected profile '${profile.name}' (${profile.dir}); pass --allow-protected if explicitly requested`);
    }
    const bridge = await resolveProfileBridge(cfg, profile, opts, { requireOnline: true });
    const res = await bridgeRpc(bridge, "POST", "/close", { tabs: targets });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      for (const item of res.closed || []) {
        console.log(`closed [${item.index}] tab=${item.tabId} ${item.title || "(untitled)"} (${item.url})`);
      }
    }
    return;
  }

  checkAllTabsGuard(cfg, opts.allowProtected);
  const res = await brokerRpc(
    brokerOptsFor(cfg, { cdpUrl: opts.cdpUrl, idleTimeoutMs: opts.idleTimeoutMs ?? cfg.idleTimeoutMs }),
    "POST",
    "/close",
    { tabs: targets }
  );
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const item of res.closed || []) {
      console.log(`closed [${item.index}] ${item.shortId} ${item.title || "(untitled)"} (${item.url})`);
    }
  }
}

async function cmdTabNew(argv) {
  const opts = parseSessionArgs(argv);
  const targetUrl = opts.url || opts.target || opts.positionals[0] || "about:blank";
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  if (opts.profileFlag) {
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(opts.profileFlag, cfg, profiles);
    if (isProtectedProfile(profile, cfg) && !opts.allowProtected) {
      die(`refusing to access protected profile '${profile.name}' (${profile.dir}); pass --allow-protected if explicitly requested`);
    }
    const bridge = await resolveProfileBridge(cfg, profile, opts, { requireOnline: true });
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
    return;
  }

  checkAllTabsGuard(cfg, opts.allowProtected);
  const res = await brokerRpc(
    brokerOptsFor(cfg, { cdpUrl: opts.cdpUrl, idleTimeoutMs: opts.idleTimeoutMs ?? cfg.idleTimeoutMs }),
    "POST",
    "/new",
    { url: targetUrl }
  );
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`opened ${res.shortId} (${res.targetId}) ${res.url}`);
  }
}

async function cmdEndpoint(argv) {
  if (argv.length === 0) die("usage: pw-chrome endpoint <profile|@all> [options] [--json]");
  const opts = parseSessionArgs(argv);
  if (!opts.allTabs && !opts.target) die("usage: pw-chrome endpoint <profile|@all> [options] [--json]");

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);
  const idleTimeoutMs = opts.idleTimeoutMs ?? cfg.idleTimeoutMs;

  let session = opts.session;
  let mode = "session";
  let profileDir = "";
  let profileName = "";
  let cdpUrl = "";
  let target = null;

  if (opts.allTabs) {
    if (opts.keepOpen === false) {
      die("refusing --close-on-stop on all-tabs CDP session (all-tabs mode never auto-closes browser tabs)");
    }
    checkAllTabsGuard(cfg, opts.allowProtected);
    mode = "all-tabs";
    profileName = "@all";
    const proxy = await resolveAllTabsProxy(cfg, opts, idleTimeoutMs);
    cdpUrl = proxy.wsUrl;
    target = proxy.target;
    session = session || defaultAllTabsSessionName(proxy.shortId, { sharedSession: opts.sharedSession });
    if (!sessionIsOpen(cfg, session)) {
      await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
        if (!sessionIsOpen(cfg, session)) {
          attachCdpSession(cfg, { session, idleTimeoutMs, cdpUrl });
        }
      });
    }
    recordConversationSession(cfg, { session, mode: "all-tabs", profileName: "@all", keepOpenOverride: true });
  } else {
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(opts.target, cfg, profiles);
    if (isProtectedProfile(profile, cfg) && !opts.allowProtected) {
      die(`refusing to access protected profile '${profile.name}' (${profile.dir}); pass --allow-protected if explicitly requested`);
    }
    profileDir = profile.dir;
    profileName = profile.name;
    const wantsExistingTab = Boolean(opts.tab || opts.tabMatch);
    const bridge = await resolveProfileBridge(cfg, profile, opts, { requireOnline: wantsExistingTab });
    const color = opts.color || lookupSessionColor(profile, cfg);

    if (bridge && wantsExistingTab) {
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
      session = opts.session || defaultBridgeTabSessionName(profile, proxy.target.tabId, { sharedSession: opts.sharedSession });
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
        profileDir,
        profileName,
        bridgeSocket: bridge.socketPath,
        keepOpenOverride: true,
      });
    } else if (bridge) {
      mode = "bridge-session";
      session = opts.session || defaultSessionName(profile, { sharedSession: opts.sharedSession });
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
        profileDir,
        profileName,
        bridgeSocket: bridge.socketPath,
        keepOpenOverride: opts.keepOpen,
      });
      if (didAttach) maybeEmitHookNotice(cfg);
    } else {
      session = opts.session || defaultSessionName(profile, { sharedSession: opts.sharedSession });
      let didAttach = false;
      if (!sessionIsOpen(cfg, session)) {
        await withAttachLock(cfg.paths.stateDir, session, process.cwd(), async () => {
          if (!sessionIsOpen(cfg, session)) {
            attachExtensionSession(cfg, profile, {
              session,
              color,
              background: opts.background ?? cfg.background,
              interactive: opts.interactive,
              resume: opts.resume,
              noTabGroup: opts.noTabGroup,
              idleTimeoutMs,
              suppressBeforeunload: opts.suppressBeforeunload ?? cfg.suppressBeforeunload,
              closeTabsOnDisconnect: shouldCloseTabsOnDisconnect(opts),
            });
            didAttach = true;
          }
        });
      }
      recordConversationSession(cfg, {
        session,
        mode: "session",
        profileDir,
        profileName,
        keepOpenOverride: opts.keepOpen,
      });
      if (didAttach) maybeEmitHookNotice(cfg);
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
      profile_dir: profileDir,
      profile_name: profileName,
    };
    if (cdpUrl) out.cdp_url = cdpUrl;
    if (target) out.target = target;
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(match.endpoint);
  }
}

async function cmdDetach(argv) {
  if (argv.length === 0) die("usage: pw-chrome detach <profile|@all> [--session NAME] [--close-tabs]");
  const opts = parseSessionArgs(argv);
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });

  if (opts.allTabs && !opts.session) {
    if (opts.closeTabs) {
      die(
        "refusing --close-tabs on all-tabs CDP session (would risk closing user tabs); detach without --close-tabs or close specific tabs via 'pw-chrome tab-close <id>'"
      );
    }
    const open = (listOpenSessions(cfg).browsers || []).filter((b) => b.status === "open");
    for (const b of open) {
      if (recordedSessionMode(cfg, b.name, process.cwd()) === "all-tabs") {
        runPwCli(cfg, [`-s=${b.name}`, "detach"]);
        removeConversationSession(cfg, b.name);
      }
    }
    if (!opts.keepBroker) {
      const bOpts = brokerOptsFor(cfg, { cdpUrl: opts.cdpUrl });
      await stopBroker(bOpts.stateDir, bOpts.key);
    }
    return;
  }

  let session = opts.session;
  if (!session) {
    if (!opts.target) die("usage: pw-chrome detach <profile|@all> [options] (or pass --session NAME)");
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(opts.target, cfg, profiles);
    session = defaultSessionName(profile, { sharedSession: opts.sharedSession });
  }

  const rec = findRecordedSession(cfg, session, process.cwd());
  const mode = opts.allTabs ? "all-tabs" : rec?.mode || recordedSessionMode(cfg, session, process.cwd());
  if (isProtectedTabMode(mode) && opts.closeTabs) {
    die(
      `refusing --close-tabs on ${mode} session '${session}' (would risk closing user tabs); detach without --close-tabs or close specific tabs via 'pw-chrome tab-close <id>'`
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
  const args = [`-s=${session}`, "detach"];
  if (opts.closeTabs && mode === "session") args.push("--close-tabs");
  const res = runPwCli(cfg, args, { inherit: true });
  if (mode === "bridge-session" && rec?.bridge_socket) {
    await bridgeRpc({ socketPath: rec.bridge_socket }, "POST", "/session-close", {
      session,
      closeTabs: shouldCloseBridge,
    }).catch(() => {});
  }
  removeConversationSession(cfg, session);
  if (opts.stopBroker) {
    const bOpts = brokerOptsFor(cfg, { cdpUrl: opts.cdpUrl });
    await stopBroker(bOpts.stateDir, bOpts.key);
  }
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
        const args = [`-s=${rec.session}`, "detach"];
        if (shouldClose && rec.mode === "session") args.push("--close-tabs");
        runPwCli(cfg, args, { cwd: rec.cwd });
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
      const mode = recordedSessionMode(cfg, b.name, process.cwd());
      const shouldClose = isProtectedTabMode(mode) ? false : closeOverride !== null ? closeOverride : true;
      console.error(`pw-chrome: detaching current-workspace session '${b.name}'`);
      const args = [`-s=${b.name}`, "detach"];
      if (shouldClose && mode === "session") args.push("--close-tabs");
      runPwCli(cfg, args);
    }
    await stopAllBrokers(cfg.paths.stateDir);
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
// Commands: Setup, Doctor, Configure, Launcher Install/Uninstall
// ---------------------------------------------------------------------------

function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\"'\"'")}'`;
}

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
  if (state === "foreign") {
    die(`refusing to overwrite foreign file at ${target}`);
  }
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
  if (state === "foreign") {
    die(`refusing to remove foreign file at ${target}`);
  }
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
      case "--profile":
      case "-p": {
        const r = takeValue(argv, i, name);
        opts.profileFlag = r.val;
        i = r.next;
        break;
      }
      case "--driver": {
        const r = takeValue(argv, i, name);
        const drv = r.val.toLowerCase();
        if (!["auto", "bridge", "playwright-ext"].includes(drv)) {
          die(`invalid --driver '${r.val}' (expected: auto, bridge, playwright-ext)`);
        }
        opts.driver = drv;
        i = r.next;
        break;
      }
      case "--group": {
        const r = takeValue(argv, i, name);
        opts.group = r.val;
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
      case "--suppress-beforeunload": {
        const r = takeValue(argv, i, name);
        updates.suppress_beforeunload = parseBool(r.val, "--suppress-beforeunload");
        i = r.next;
        break;
      }
      case "--allow-all-tabs": {
        const r = takeValue(argv, i, name);
        updates.allow_all_tabs = parseBool(r.val, "--allow-all-tabs");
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

  // Standalone users get a single config.json; if config.json already exists (e.g. managed dotfiles),
  // write overrides to config.local.json unless --config is explicitly passed.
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
            Copy bundled MV3 extension to stable local path and register Chrome Native Messaging host.
  status    [--browser CH] [--json]
            Show bridge install status and all currently online Chrome profile bridges.
  path      Print the unpacked extension directory path for chrome://extensions Load unpacked.
  bind      <profile> [--bridge-id ID] [--browser CH] [--user-data-dir DIR]
            Explicitly bind an online bridge instance to a Chrome profile.
  uninstall [--browser CH]
            Remove pw-chrome Native Messaging host manifest, launcher, and copied extension dir.`);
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
    console.log(`installed pw-chrome Native Messaging bridge (${meta.hostName})`);
    console.log(`  extension_id:  ${meta.extensionId}`);
    console.log(`  extension_dir: ${meta.extensionDir}`);
    console.log(`  manifest:      ${meta.manifestPath}`);
    console.log(`  native_host:   ${meta.launcherPath}`);
    console.log("");
    console.log("Next step (once per Chrome profile):");
    console.log("  1. Open chrome://extensions in the target Chrome profile");
    console.log("  2. Enable 'Developer mode' (top-right)");
    console.log(`  3. Click 'Load unpacked' and select: ${meta.extensionDir}`);
    console.log("  4. Verify connection with: pw-chrome bridge status");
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
    const payload = { ...st, online };
    if (jsonOut) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`pw-chrome Native Bridge: ${st.installed ? "installed" : "not installed"}`);
    console.log(`  host_name:     ${st.hostName}`);
    console.log(`  extension_id:  ${st.extensionId}`);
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
      else die(`multiple online bridges found; pass --bridge-id (<id> from 'pw-chrome bridge status')`);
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
  const tokensExists = fs.existsSync(cfg.paths.tokensFile);
  let tokensMode = null;
  if (tokensExists && process.platform !== "win32") {
    try {
      tokensMode = (fs.statSync(cfg.paths.tokensFile).mode & 0o777).toString(8).padStart(3, "0");
    } catch {}
  }

  let profiles = [];
  let profileError = "";
  const liveBridges = await listLiveBridges(cfg.paths.stateDir, { userDataDir: cfg.userDataDir });
  const bridgeByDir = new Map(
    liveBridges.filter((b) => b.profileDir).map((b) => [b.profileDir.toLowerCase(), b])
  );
  const bridgeSt = bridgeInstallStatus({ browser: cfg.browser, dataDir: cfg.paths.dataDir });
  try {
    const tokens = readTokensMap(cfg.paths.tokensFile, { warnPerms: false });
    profiles = readChromeProfiles(cfg).map((p) => ({
      dir: p.dir,
      name: p.name,
      bridge_installed: p.bridgeInstalled,
      bridge_online: bridgeByDir.has(p.dir.toLowerCase()),
      extension_installed: p.extensionInstalled,
      token_set: Boolean(lookupToken(tokens, p)),
      protected: isProtectedProfile(p, cfg),
      is_default:
        Boolean(cfg.defaultProfile) &&
        (p.dir.toLowerCase() === cfg.defaultProfile.toLowerCase() ||
          p.name.toLowerCase() === cfg.defaultProfile.toLowerCase()),
    }));
  } catch (err) {
    profileError = err.message;
  }

  const rdAvail = remoteDebuggingAvailable(cfg);
  const bOpts = brokerOptsFor(cfg);
  const bStat = await brokerStatus(bOpts.stateDir, bOpts.key);
  const activeRuntime = detectActiveAgentRuntime();
  const activeAgentHook = activeRuntime ? checkAgentStopHook(activeRuntime) : null;

  const readyProfiles = profiles.filter(
    (p) => !p.protected && (p.bridge_online || (p.extension_installed && p.token_set))
  );
  const ready = Boolean(pwCliPath) && (readyProfiles.length > 0 || liveBridges.length > 0 || rdAvail);

  const report = {
    readiness: ready ? "READY" : "NOT_READY",
    dependencies: {
      node: process.version,
      playwright_cli: pwCliPath ? "ok" : "missing",
    },
    launcher: {
      path: launcherPath,
      state: lState,
    },
    browser: cfg.browser,
    user_data_dir: cfg.userDataDir,
    default_profile: cfg.defaultProfile,
    protected_profiles: cfg.protectedProfiles,
    config_file: { path: cfg.paths.configFile, exists: fs.existsSync(cfg.paths.configFile) },
    local_config_file: { path: cfg.paths.localConfigFile, exists: fs.existsSync(cfg.paths.localConfigFile) },
    tokens_file: { path: cfg.paths.tokensFile, exists: tokensExists, mode: tokensMode },
    active_agent_hook: activeAgentHook,
    native_bridge: {
      installed: bridgeSt.installed,
      host_name: BRIDGE_HOST_NAME,
      extension_id: BRIDGE_EXT_ID,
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
    all_tabs: {
      available: rdAvail,
      allow_all_tabs: cfg.allowAllTabs,
      broker_running: Boolean(bStat),
      broker_pid: bStat?.pid || null,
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
  console.log(
    `tokens.env: ${tokensExists ? `present${tokensMode ? ` (mode=${tokensMode})` : ""}` : "missing"} (${cfg.paths.tokensFile})`
  );
  if (activeAgentHook) {
    console.log(
      `stop_hook (${activeAgentHook.runtime}): ${activeAgentHook.installed ? "installed" : "missing"} (${activeAgentHook.config_path})`
    );
  }
  console.log(
    `native-bridge: ${bridgeSt.installed ? "installed" : "not installed"} (online=${liveBridges.length}, ext_id=${BRIDGE_EXT_ID})`
  );
  console.log(
    `all-tabs (CDP): ${rdAvail ? "available" : "unavailable"} (allow_all_tabs=${cfg.allowAllTabs}, broker=${bStat ? `running pid=${bStat.pid}` : "stopped"})`
  );
  if (profileError) {
    console.log(`profiles: error (${profileError})`);
  } else {
    const extCount = profiles.filter((p) => p.extension_installed).length;
    const bridgeCount = profiles.filter((p) => p.bridge_online).length;
    const protCount = profiles.filter((p) => p.protected).length;
    console.log(
      `profiles: total=${profiles.length}, bridge_online=${bridgeCount}, ext=${extCount}, ready=${readyProfiles.length} (${readyProfiles.map((p) => p.name).join(", ") || "none"}), protected=${protCount}`
    );
    for (const p of profiles) {
      const tags = [];
      if (p.protected) tags.push("PROTECTED");
      if (p.is_default) tags.push("DEFAULT");
      const bLabel = p.bridge_online ? "online" : p.bridge_installed ? "installed" : "no";
      console.log(
        `  - ${p.dir} (${p.name}): bridge=${bLabel}, ext=${p.extension_installed ? "yes" : "no"}, token=${p.token_set ? "set" : "missing"}${tags.length ? `, ${tags.join(", ")}` : ""}`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Usage & Entrypoint
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`pw-chrome (pure Node.js v2) — Chrome/Edge automation via @playwright/cli

Modes:
  1. Session Tab Group (default): pw-chrome run <profile|@default> [options] <playwright-cli cmd...>
  2. All-Tabs CDP (@all):         pw-chrome tabs | tab-focus | tab-close | tab-new | run @all --tab=<id|idx> ...

Commands:
  doctor      [--json] [--browser CH] [--user-data-dir DIR]
  profiles    [--json] [--browser CH] [--user-data-dir DIR]
  init        [--all]  [--browser CH] [--user-data-dir DIR]
  configure   [--default-profile P] [--protect P] [--unprotect P] [--allow-all-tabs BOOL] [--write]
  install     [--bin-dir DIR]
  uninstall   [--bin-dir DIR]
  bridge      <install|status|path|bind|uninstall> [options]
  attach      <profile|@all> [options]
  run         <profile|@all> [options] [--] <playwright-cli subcommand...>
  tabs        [--match STR] [--url STR] [--title STR] [--limit N] [--keep-query] [--json]
  tab-focus   <id|index> [--match STR] [--json]
  tab-close   <id|index>... [--json]
  tab-new     [url] [--json]
  endpoint    <profile|@all> [options] [--json]
  detach      <profile|@all> [--session NAME] [--close-tabs] [--keep-broker]
  cleanup     [--conversation ID] [--all] [--close-tabs | --keep-tabs]
  stop-hook   [--runtime auto|antigravity|claude|codex|generic]

Common Options:
  --session/-s NAME     Tab Group / Playwright session name (auto-scoped per agent conversation)
  --shared-session      Reuse profile-level session name across conversations
  --foreground          Bring tab to foreground (implies --keep-open)
  --background          Silent background attach (default)
  --keep-open           Keep Session tabs open across turn-end stop-hook
  --close-on-stop       Close Session tabs on stop-hook (default for temp sessions; refused on @all)
  --allow-protected     Allow protected profile or @all access (aliases: --allow-personal, --allow-all-profiles)
  --driver DRV          auto (default: prefer online Native Bridge) | bridge | playwright-ext
  --profile/-p NAME     Target profile for tab-focus / tab-close / tab-new via Native Bridge
  --tab ID|IDX          Select single existing tab (works on <profile> via Native Bridge or @all)
  --tab-match STR       Select single existing tab matching title/URL substring
  --resume              Resume existing grey Tab Group in Session mode
  --interactive         Open Playwright Extension picker UI (skips tokens.env)
  --no-tab-group        Attach without creating a Tab Group
  --allow-beforeunload  Do not suppress beforeunload dialogs in Session mode
  --idle-timeout MS     Idle detach timeout in ms (default: 3600000; 0 disables)
  --cdp-url URL         Explicit CDP URL for @all mode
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
    case "init":
      return cmdInit(rest);
    case "configure":
      return cmdConfigure(rest);
    case "install":
      return cmdInstall(rest);
    case "uninstall":
      return cmdUninstall(rest);
    case "bridge":
      return cmdBridge(rest);
    case "attach":
      return cmdAttach(rest);
    case "run":
      return cmdRun(rest);
    case "tabs":
      return cmdTabs(rest);
    case "tab-focus":
      return cmdTabFocus(rest);
    case "tab-close":
      return cmdTabClose(rest);
    case "tab-new":
      return cmdTabNew(rest);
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
        `unknown subcommand: ${sub} (try: doctor, profiles, init, configure, install, attach, run, tabs, tab-focus, tab-close, tab-new, endpoint, detach, cleanup, stop-hook)`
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
    console.error(`pw-chrome: ${err?.message || err}`);
    process.exit(err instanceof CliError ? err.exitCode : 1);
  });
}
