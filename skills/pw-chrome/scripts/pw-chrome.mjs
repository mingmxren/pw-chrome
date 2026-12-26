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
import { fileURLToPath } from "node:url";

import {
  SUPPORTED_BROWSERS,
  browserExecutableFor,
  defaultDataDir,
  defaultStateDir,
  defaultUserDataDirForBrowser,
  expandTilde,
  findInPath,
  formatTable,
  isExecutedDirectly,
  sanitizeKey,
  shellQuote,
  writeFileAtomic,
} from "./lib/browsers.mjs";
import { checkExpectedTarget } from "./lib/cdp-policy.mjs";
import { DEFAULT_KEEP_TTL_MS, DEFAULT_TEMP_TTL_MS, parseDurationMs } from "./lib/ipc.mjs";
import {
  SUPPORTED_COLORS,
  defaultBridgeTabSessionName as buildBridgeTabSessionName,
  defaultSessionName as buildDefaultSessionName,
  isProtectedTabMode,
  normalizeSessionMode,
  profileSessionBase,
} from "./lib/session.mjs";
import * as nativeHost from "./native-host.mjs";
import {
  BRIDGE_CWS_EXT_ID,
  BRIDGE_CWS_STORE_URL,
  BRIDGE_EXT_ID,
  BRIDGE_GITHUB_URL,
  BRIDGE_HOST_NAME,
  BRIDGE_RELEASES_URL,
  bridgeInstallStatus,
  bridgeRpc,
  findBridgeForProfile,
  formatBridgeTabTable,
  installBridge,
  installedAllowedExtIds,
  knownBridgeExtIds,
  listLiveBridges,
  readChromeProfileInfos,
  resolveBridgeTarget,
  uninstallBridge,
} from "./native-host.mjs";

const SCRIPT_PATH = fs.realpathSync(fileURLToPath(import.meta.url));
const LAUNCHER_MARKER = "# pw-chrome-launcher-v1";
const WIN_LAUNCHER_MARKER = "rem pw-chrome-launcher-v1";
const DEFAULT_LAUNCH_TIMEOUT_MS = 12000;
const DEFAULT_EXTEND_BY_MS = 15 * 60 * 1000;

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

function parseBool(raw, label = "boolean") {
  if (typeof raw === "boolean") return raw;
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

function parsePositiveInt(raw, label = "integer") {
  const n = parseNonNegInt(raw, label);
  if (n <= 0) die(`${label} must be greater than 0`);
  return n;
}

function parseRangeInt(raw, min, max, label = "integer") {
  const n = parseNonNegInt(raw, label);
  if (n < min || n > max) die(`${label} must be between ${min} and ${max} (got: ${raw})`);
  return n;
}

function parsePositiveFloat(raw, label = "number", max = Infinity) {
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n <= 0 || n > max) {
    die(`invalid ${label} value: ${raw}${Number.isFinite(max) ? ` (expected 0 < n <= ${max})` : ""}`);
  }
  return n;
}

function parseScreenshotFormat(raw) {
  const fmt = String(raw || "").trim().toLowerCase();
  if (fmt === "jpg") return "jpeg";
  if (fmt === "png" || fmt === "jpeg" || fmt === "webp") return fmt;
  die(`invalid --format value: ${raw} (supported: png, jpeg, webp)`);
}

function normalizeDomainRuleList(raw) {
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,\s]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of parts) {
    const clean = String(item || "").trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function parseDurationOpt(raw, label) {
  try {
    return parseDurationMs(raw, label);
  } catch (err) {
    die(err.message);
  }
}

function formatDurationShort(ms) {
  if (ms <= 0) return "off";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    if (m === 0 && s === 0) return `${h}h`;
    if (s === 0) return `${h}h${m}m`;
    return `${h}h${m}m${s}s`;
  }
  if (s === 0) return `${m}m`;
  return `${m}m${s}s`;
}

function shortHash(raw, len = 10) {
  return crypto.createHash("sha256").update(String(raw || "")).digest("hex").slice(0, len);
}

function canonicalDir(dir) {
  if (!dir) return "";
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

// ---------------------------------------------------------------------------
// Paths & Configuration
// ---------------------------------------------------------------------------

function runtimePaths(env = process.env) {
  const home = env.HOME ? expandTilde(env.HOME, env) : os.homedir();
  const cfgRoot = env.XDG_CONFIG_HOME ? expandTilde(env.XDG_CONFIG_HOME, env) : path.join(home, ".config");
  const cacheRoot = env.XDG_CACHE_HOME ? expandTilde(env.XDG_CACHE_HOME, env) : path.join(home, ".cache");
  const configDir = path.join(cfgRoot, "playwright-chrome");
  return {
    configDir,
    configFile: env.PW_CHROME_CONFIG_FILE ? expandTilde(env.PW_CHROME_CONFIG_FILE, env) : path.join(configDir, "config.json"),
    localConfigFile: env.PW_CHROME_LOCAL_CONFIG_FILE
      ? expandTilde(env.PW_CHROME_LOCAL_CONFIG_FILE, env)
      : path.join(configDir, "config.local.json"),
    stateDir: defaultStateDir(env),
    dataDir: defaultDataDir(env),
    outputDir: env.PLAYWRIGHT_MCP_OUTPUT_DIR ? expandTilde(env.PLAYWRIGHT_MCP_OUTPUT_DIR, env) : path.join(cacheRoot, "pw-chrome"),
    binDir: env.PW_CHROME_BIN_DIR ? expandTilde(env.PW_CHROME_BIN_DIR, env) : path.join(home, ".local", "bin"),
    pwCliBin: env.PW_CHROME_BIN || "playwright-cli",
  };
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

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function loadConfig({ browserOverride = "", userDataDirOverride = "" } = {}, env = process.env) {
  const paths = runtimePaths(env);
  const baseObj = readJsonObject(paths.configFile) || {};
  const localObj = readJsonObject(paths.localConfigFile) || {};
  const mergedProfilePolicies = {};
  for (const src of [baseObj.profile_policies, localObj.profile_policies]) {
    if (!isPlainObject(src)) continue;
    for (const [k, v] of Object.entries(src)) {
      if (!isPlainObject(v)) continue;
      mergedProfilePolicies[k] = {
        ...(mergedProfilePolicies[k] || {}),
        ...v,
      };
    }
  }
  const merged = {
    ...baseObj,
    ...localObj,
    session_colors: {
      ...(isPlainObject(baseObj.session_colors) ? baseObj.session_colors : {}),
      ...(isPlainObject(localObj.session_colors) ? localObj.session_colors : {}),
    },
    profile_policies: mergedProfilePolicies,
  };

  const browser = String(browserOverride || env.PW_CHROME_BROWSER || merged.browser || "chrome")
    .trim()
    .toLowerCase();
  if (!SUPPORTED_BROWSERS.has(browser)) {
    die(`unsupported browser '${browser}' (supported: ${[...SUPPORTED_BROWSERS].join(", ")})`);
  }

  let userDataDir = expandTilde(userDataDirOverride || env.PW_CHROME_USER_DATA_DIR || merged.user_data_dir || "", env);
  const customUserDataDir = Boolean(userDataDir);
  if (!userDataDir) {
    userDataDir = defaultUserDataDirForBrowser(browser, env);
  }

  const protectedProfiles =
    env.PW_CHROME_PROTECTED_PROFILES !== undefined
      ? env.PW_CHROME_PROTECTED_PROFILES.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : Array.isArray(merged.protected_profiles)
        ? merged.protected_profiles.map((s) => String(s).trim()).filter(Boolean)
        : [];

  const background =
    env.PW_CHROME_BACKGROUND !== undefined
      ? parseBool(env.PW_CHROME_BACKGROUND, "PW_CHROME_BACKGROUND")
      : merged.background !== undefined && merged.background !== null
        ? parseBool(merged.background, "background")
        : true;

  const rawTtlEnv = String(env.PW_CHROME_TTL ?? "").trim();
  const rawIdleEnv = String(env.PW_CHROME_IDLE_TIMEOUT_MS ?? "").trim();
  const idleTimeoutMs =
    rawTtlEnv !== ""
      ? parseDurationOpt(rawTtlEnv, "PW_CHROME_TTL")
      : rawIdleEnv !== ""
        ? parseDurationOpt(rawIdleEnv, "PW_CHROME_IDLE_TIMEOUT_MS")
        : merged.idle_timeout_ms !== undefined && merged.idle_timeout_ms !== null
          ? parseDurationOpt(merged.idle_timeout_ms, "idle_timeout_ms")
          : null;

  const tempTtlMs =
    merged.temp_ttl_ms !== undefined && merged.temp_ttl_ms !== null
      ? parseDurationOpt(merged.temp_ttl_ms, "temp_ttl_ms")
      : null;

  const keepTtlMs =
    merged.keep_ttl_ms !== undefined && merged.keep_ttl_ms !== null
      ? parseDurationOpt(merged.keep_ttl_ms, "keep_ttl_ms")
      : null;

  const launchTimeoutMs =
    env.PW_CHROME_LAUNCH_TIMEOUT_MS !== undefined
      ? parseNonNegInt(env.PW_CHROME_LAUNCH_TIMEOUT_MS, "PW_CHROME_LAUNCH_TIMEOUT_MS")
      : DEFAULT_LAUNCH_TIMEOUT_MS;

  const allowBrowserStateMutation =
    env.PW_CHROME_ALLOW_BROWSER_STATE_MUTATION !== undefined
      ? parseBool(env.PW_CHROME_ALLOW_BROWSER_STATE_MUTATION, "PW_CHROME_ALLOW_BROWSER_STATE_MUTATION")
      : merged.allow_browser_state_mutation !== undefined && merged.allow_browser_state_mutation !== null
        ? parseBool(merged.allow_browser_state_mutation, "allow_browser_state_mutation")
        : false;

  const deniedDomains =
    env.PW_CHROME_DENIED_DOMAINS !== undefined
      ? normalizeDomainRuleList(env.PW_CHROME_DENIED_DOMAINS)
      : normalizeDomainRuleList(merged.denied_domains);

  const allowedDomains =
    env.PW_CHROME_ALLOWED_DOMAINS !== undefined
      ? normalizeDomainRuleList(env.PW_CHROME_ALLOWED_DOMAINS)
      : normalizeDomainRuleList(merged.allowed_domains);

  return {
    paths,
    browser,
    userDataDir,
    customUserDataDir,
    defaultProfile: String(env.PW_CHROME_DEFAULT_PROFILE || merged.default_profile || "").trim(),
    protectedProfiles,
    background,
    idleTimeoutMs,
    tempTtlMs,
    keepTtlMs,
    launchTimeoutMs,
    allowBrowserStateMutation,
    deniedDomains,
    allowedDomains,
    profilePolicies: merged.profile_policies || {},
    sessionColors: merged.session_colors || {},
  };
}

export function resolveEffectiveDomainPolicy(cfg, profile, opts = {}) {
  const denied = [...normalizeDomainRuleList(cfg?.deniedDomains)];
  let allowed = normalizeDomainRuleList(cfg?.allowedDomains);

  const profilePolicies = isPlainObject(cfg?.profilePolicies) ? cfg.profilePolicies : {};
  const matchKeys = new Set(
    [profile?.dir, profile?.name]
      .map((s) => String(s || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const profAllowed = [];
  for (const [k, pol] of Object.entries(profilePolicies)) {
    if (!isPlainObject(pol) || !matchKeys.has(String(k).trim().toLowerCase())) continue;
    denied.push(...normalizeDomainRuleList(pol.denied_domains ?? pol.deniedDomains));
    profAllowed.push(...normalizeDomainRuleList(pol.allowed_domains ?? pol.allowedDomains));
  }
  if (profAllowed.length > 0) {
    allowed = normalizeDomainRuleList(profAllowed);
  }

  const cliDenied = normalizeDomainRuleList(opts?.denyDomains ?? opts?.deniedDomains);
  const cliAllowed = normalizeDomainRuleList(opts?.allowDomains ?? opts?.allowedDomains);
  denied.push(...cliDenied);
  if (cliAllowed.length > 0) {
    allowed = cliAllowed;
  }

  return {
    allowedDomains: normalizeDomainRuleList(allowed),
    deniedDomains: normalizeDomainRuleList(denied),
  };
}

function hasDomainPolicy(policy) {
  return Boolean(
    policy &&
      ((Array.isArray(policy.allowedDomains) && policy.allowedDomains.length > 0) ||
        (Array.isArray(policy.deniedDomains) && policy.deniedDomains.length > 0))
  );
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
// Declarative Composable Flag Parser
// ---------------------------------------------------------------------------

function takeFlagValue(argv, i, flag) {
  const a = argv[i];
  const eq = a.indexOf("=");
  if (eq !== -1) return { val: a.slice(eq + 1), next: i };
  if (i + 1 >= argv.length) die(`missing value for ${flag}`);
  return { val: argv[i + 1], next: i + 1 };
}

function parseColorOpt(raw) {
  const color = String(raw || "").trim().toLowerCase();
  if (!SUPPORTED_COLORS.has(color)) {
    die(`invalid --color value: ${raw} (supported: ${[...SUPPORTED_COLORS].join(", ")})`);
  }
  return color;
}

const FLAG_DEFS = {
  browser: { names: ["--browser"], value: true, apply: (o, v) => (o.browser = v) },
  userDataDir: { names: ["--user-data-dir"], value: true, apply: (o, v) => (o.userDataDir = v) },
  profile: { names: ["--profile", "-p"], value: true, apply: (o, v) => (o.profileFlag = v) },
  allowProtected: { names: ["--allow-protected", "--allow-personal"], apply: (o) => (o.allowProtected = true) },
  noLaunch: { names: ["--no-launch"], apply: (o) => (o.allowLaunch = false) },
  sharedSession: { names: ["--shared-session"], apply: (o) => (o.sharedSession = true) },
  json: { names: ["--json"], apply: (o) => (o.json = true) },
  session: { names: ["--session", "-s"], value: true, apply: (o, v) => (o.session = v) },
  color: { names: ["--color"], value: true, apply: (o, v) => (o.color = parseColorOpt(v)) },
  label: {
    names: ["--label", "--note"],
    value: true,
    apply: (o, v) => {
      o.label = v.trim();
      o.hasExplicitLabel = true;
    },
  },
  foreground: {
    names: ["--foreground"],
    apply: (o) => {
      o.background = false;
      o.handoff = false;
    },
  },
  background: {
    names: ["--background"],
    apply: (o) => {
      o.background = true;
      o.handoff = false;
    },
  },
  keepOpen: { names: ["--keep-open"], apply: (o) => (o.keepOpen = true) },
  handoff: {
    names: ["--handoff"],
    apply: (o) => {
      o.handoff = true;
      o.background = false;
      o.keepOpen = true;
    },
  },
  closeOnStop: { names: ["--close-on-stop", "--no-keep-open"], apply: (o) => (o.keepOpen = false) },
  noTabGroup: { names: ["--no-tab-group"], apply: (o) => (o.noTabGroup = true) },
  allowBrowserStateMutation: {
    names: ["--allow-browser-state-mutation"],
    apply: (o) => (o.allowBrowserStateMutation = true),
  },
  followPopups: { names: ["--follow-popups"], apply: (o) => (o.followPopups = true) },
  noFollowPopups: { names: ["--no-follow-popups"], apply: (o) => (o.followPopups = false) },
  denyDomain: {
    names: ["--deny-domain"],
    value: true,
    apply: (o, v) => o.denyDomains.push(...normalizeDomainRuleList(v)),
  },
  allowDomain: {
    names: ["--allow-domain"],
    value: true,
    apply: (o, v) => o.allowDomains.push(...normalizeDomainRuleList(v)),
  },
  expectOrigin: { names: ["--expect-origin"], value: true, apply: (o, v) => (o.expectOrigin = v.trim()) },
  expectUrl: { names: ["--expect-url"], value: true, apply: (o, v) => (o.expectUrl = v.trim()) },
  interactive: { names: ["--interactive"], apply: (o) => (o.interactive = true) },
  diff: { names: ["--diff"], apply: (o) => (o.diff = true) },
  full: { names: ["--full"], apply: (o) => (o.full = true) },
  depth: { names: ["--depth"], value: true, apply: (o, v) => (o.depth = parsePositiveInt(v, "--depth")) },
  maxChars: { names: ["--max-chars"], value: true, apply: (o, v) => (o.maxChars = parsePositiveInt(v, "--max-chars")) },
  output: { names: ["--output", "-o"], value: true, apply: (o, v) => (o.output = expandTilde(v)) },
  jpeg: { names: ["--jpeg"], apply: (o) => (o.format = "jpeg") },
  format: { names: ["--format"], value: true, apply: (o, v) => (o.format = parseScreenshotFormat(v)) },
  quality: { names: ["--quality"], value: true, apply: (o, v) => (o.quality = parseRangeInt(v, 1, 100, "--quality")) },
  scale: { names: ["--scale"], value: true, apply: (o, v) => (o.scale = parsePositiveFloat(v, "--scale", 1)) },
  maxWidth: { names: ["--max-width"], value: true, apply: (o, v) => (o.maxWidth = parsePositiveInt(v, "--max-width")) },
  region: { names: ["--region"], value: true, apply: (o, v) => (o.region = v.trim()) },
  onlyErrors: { names: ["--only-errors"], apply: (o) => (o.onlyErrors = true) },
  pattern: { names: ["--pattern"], value: true, apply: (o, v) => (o.pattern = v) },
  clear: { names: ["--clear"], apply: (o) => (o.clear = true) },
  urlPattern: { names: ["--url-pattern"], value: true, apply: (o, v) => (o.urlPattern = v) },
  statusMin: { names: ["--status-min"], value: true, apply: (o, v) => (o.statusMin = parseNonNegInt(v, "--status-min")) },
  failedOnly: { names: ["--failed-only"], apply: (o) => (o.failedOnly = true) },
  steps: { names: ["--steps"], value: true, apply: (o, v) => (o.steps = v) },
  file: { names: ["--file", "-f"], value: true, apply: (o, v) => (o.file = expandTilde(v)) },
  resume: { names: ["--resume"], apply: (o) => (o.resume = true) },
  deliverable: { names: ["--deliverable"], apply: (o) => (o.deliverable = true) },
  by: { names: ["--by"], value: true, apply: (o, v, n) => (o.extendByMs = parseDurationOpt(v, n)) },
  allBrowsers: { names: ["--all-browsers"], apply: (o) => (o.allBrowsers = true) },
  ttl: { names: ["--ttl", "--idle-timeout"], value: true, apply: (o, v, n) => (o.idleTimeoutMs = parseDurationOpt(v, n)) },
  tab: { names: ["--tab"], value: true, apply: (o, v) => (o.tab = v) },
  tabMatch: { names: ["--tab-match"], value: true, apply: (o, v) => (o.tabMatch = v) },
  closeTabs: { names: ["--close-tabs"], apply: (o) => (o.closeTabs = true) },
  keepTabs: { names: ["--keep-tabs"], apply: (o) => (o.keepTabs = true) },
  keepQuery: { names: ["--keep-query"], apply: (o) => (o.keepQuery = true) },
  match: { names: ["--match"], value: true, apply: (o, v) => (o.match = v) },
  url: { names: ["--url"], value: true, apply: (o, v) => (o.url = v) },
  title: { names: ["--title"], value: true, apply: (o, v) => (o.title = v) },
  group: { names: ["--group"], value: true, apply: (o, v) => (o.group = v) },
  context: { names: ["--context"], value: true, apply: (o, v) => (o.context = v) },
  limit: { names: ["--limit"], value: true, apply: (o, v) => (o.limit = parseNonNegInt(v, "--limit")) },
  binDir: { names: ["--bin-dir"], value: true, apply: (o, v) => (o.binDir = expandTilde(v)) },
  conversation: { names: ["--conversation"], value: true, apply: (o, v) => (o.conversation = v) },
  all: { names: ["--all"], apply: (o) => (o.all = true) },
  extraExtId: { names: ["--extra-extension-id"], value: true, apply: (o, v) => o.extraIds.push(v.trim()) },
  bridgeId: { names: ["--bridge-id"], value: true, apply: (o, v) => (o.bridgeId = v.trim()) },
};

const OPT_GROUPS = {
  browser: ["browser", "userDataDir"],
  profile: ["profile", "allowProtected", "noLaunch"],
  guard: ["denyDomain", "allowDomain", "expectOrigin", "expectUrl"],
  session: [
    "session",
    "sharedSession",
    "color",
    "label",
    "foreground",
    "background",
    "keepOpen",
    "handoff",
    "closeOnStop",
    "noTabGroup",
    "allowBrowserStateMutation",
    "followPopups",
    "noFollowPopups",
    "resume",
    "ttl",
    "tab",
    "tabMatch",
  ],
  tabFilter: ["match", "url", "title", "group", "context", "limit", "keepQuery"],
};

function parseFlags(argv, allowedKeys, { runMode = false, usage = "" } = {}) {
  const byName = new Map();
  for (const key of allowedKeys) {
    const def = FLAG_DEFS[key];
    if (!def) continue;
    for (const n of def.names) byName.set(n, def);
  }

  const opts = {
    browser: "",
    userDataDir: "",
    profileFlag: "",
    allowProtected: false,
    allowLaunch: true,
    sharedSession: false,
    json: false,
    session: "",
    color: "",
    label: "",
    hasExplicitLabel: false,
    handoff: false,
    background: null,
    keepOpen: null,
    noTabGroup: false,
    allowBrowserStateMutation: null,
    followPopups: null,
    denyDomains: [],
    allowDomains: [],
    expectOrigin: "",
    expectUrl: "",
    interactive: false,
    diff: false,
    full: false,
    depth: 0,
    maxChars: 0,
    output: "",
    format: "",
    quality: 0,
    scale: null,
    maxWidth: null,
    region: "",
    onlyErrors: false,
    pattern: "",
    clear: false,
    urlPattern: "",
    statusMin: null,
    failedOnly: false,
    steps: "",
    file: "",
    resume: false,
    deliverable: false,
    extendByMs: null,
    allBrowsers: false,
    idleTimeoutMs: null,
    tab: "",
    tabMatch: "",
    closeTabs: false,
    keepTabs: false,
    keepQuery: false,
    match: "",
    url: "",
    title: "",
    group: "",
    context: "",
    limit: 0,
    binDir: "",
    conversation: "",
    all: false,
    extraIds: [],
    bridgeId: "",
    help: false,
    positionals: [],
    commandArgs: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      opts.commandArgs.push(...argv.slice(i + 1));
      break;
    }
    if ((a === "-h" || a === "--help") && (!runMode || opts.commandArgs.length === 0)) {
      opts.help = true;
      if (usage) {
        console.log(usage);
      } else {
        printUsage();
      }
      return opts;
    }
    if (!a.startsWith("-")) {
      if (runMode) {
        if (!opts.profileFlag && opts.positionals.length === 0) {
          opts.positionals.push(a);
          continue;
        }
        opts.commandArgs.push(...argv.slice(i));
        break;
      }
      opts.positionals.push(a);
      continue;
    }
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    const def = byName.get(name);
    if (!def) die(`unknown option: ${a}`);
    if (def.value) {
      const r = takeFlagValue(argv, i, name);
      def.apply(opts, r.val, name);
      i = r.next;
    } else {
      if (a.includes("=")) die(`option ${name} does not take a value`);
      def.apply(opts, true, name);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Chrome Profiles & Unified Summary Builder
// ---------------------------------------------------------------------------

function readChromeProfiles(cfg) {
  const lsFile = path.join(cfg.userDataDir, "Local State");
  if (!fs.existsSync(lsFile)) {
    die(`Chrome Local State not found: ${lsFile}`);
  }
  try {
    JSON.parse(fs.readFileSync(lsFile, "utf8"));
  } catch (err) {
    die(`failed to parse ${lsFile}: ${err.message}`);
  }
  const extIds = knownBridgeExtIds(installedAllowedExtIds(cfg.paths.dataDir));
  return readChromeProfileInfos(cfg.userDataDir, extIds);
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

function bridgeFilterOpts(cfg) {
  return {
    browser: cfg.browser,
    userDataDir: cfg.userDataDir,
    dataDir: cfg.paths.dataDir,
  };
}

async function resolveTargetProfile(query, cfg, { allowProtected = false, commandHint = "pw-chrome tabs Work" } = {}) {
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
  const live = await listLiveBridges(cfg.paths.stateDir, bridgeFilterOpts(cfg));
  const allowedOnline = live.filter((b) => {
    if (!b.profileDir) return false;
    const p = profiles.find((x) => x.dir.toLowerCase() === b.profileDir.toLowerCase());
    return p && (allowProtected || !isProtectedProfile(p, cfg));
  });
  if (allowedOnline.length === 1) {
    return profiles.find((x) => x.dir.toLowerCase() === allowedOnline[0].profileDir.toLowerCase());
  }
  die(
    `specify a Chrome profile (e.g. '${commandHint}') or set a default via 'pw-chrome configure --default-profile NAME --write'`
  );
}

function lookupSessionColor(profile, cfg) {
  const lowerMap = new Map();
  for (const [k, v] of Object.entries(cfg.sessionColors || {})) {
    lowerMap.set(k.toLowerCase(), v);
  }
  for (const key of [profile.name, profile.dir]) {
    if (!key) continue;
    const val = lowerMap.get(key.toLowerCase());
    if (val && SUPPORTED_COLORS.has(String(val).toLowerCase())) {
      return String(val).toLowerCase();
    }
  }
  return "blue";
}

function conversationRawId(env = process.env) {
  return env.ANTIGRAVITY_CONVERSATION_ID || env.CLAUDE_SESSION_ID || env.CODEX_THREAD_ID || "";
}

function conversationScopeId(env = process.env) {
  const raw = conversationRawId(env);
  return raw ? shortHash(raw, 6) : "";
}

function defaultSessionName(profile, { sharedSession = false } = {}) {
  return buildDefaultSessionName(profile, { conversationScope: conversationScopeId(), sharedSession });
}

function defaultBridgeTabSessionName(profile, tabId, { sharedSession = false } = {}) {
  return buildBridgeTabSessionName(profile, tabId, { conversationScope: conversationScopeId(), sharedSession });
}

function shouldCloseTabsOnDisconnect(opts) {
  if (opts.keepOpen === true) return false;
  if (opts.keepOpen === false) return true;
  if (opts.resume === true) return false;
  if (opts.background === false) return false;
  return true;
}

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function inspectProfileBridgeDiskState(userDataDir, profileDir, extIds) {
  const profilePath = path.join(userDataDir, profileDir);
  const ids = Array.isArray(extIds) && extIds.length > 0 ? extIds : knownBridgeExtIds();
  const prefState = new Map();
  for (const prefName of ["Preferences", "Secure Preferences"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(profilePath, prefName), "utf8"));
      const settings = parsed?.extensions?.settings;
      if (!settings || typeof settings !== "object") continue;
      for (const id of ids) {
        const rec = settings[id];
        if (rec && typeof rec === "object" && Object.keys(rec).length > 0) {
          prefState.set(id, rec.state === 0 ? "disabled" : "enabled");
        }
      }
    } catch {}
  }
  for (const id of ids) {
    if (prefState.get(id) === "enabled") return { installed: true, disabled: false };
  }
  for (const id of ids) {
    if (prefState.get(id) === "disabled") continue;
    if (fs.existsSync(path.join(profilePath, "Extensions", id))) {
      return { installed: true, disabled: false };
    }
  }
  for (const state of prefState.values()) {
    if (state === "disabled") return { installed: false, disabled: true };
  }
  return { installed: false, disabled: false };
}

function detectChromeRunningState(userDataDir, liveBridges = []) {
  if (process.platform !== "win32" && userDataDir) {
    try {
      const target = fs.readlinkSync(path.join(userDataDir, "SingletonLock"));
      const match = /-(\d+)$/.exec(String(target || ""));
      if (match) {
        const pid = Number.parseInt(match[1], 10);
        if (pidAlive(pid)) return { running: true, pid, source: "singleton_lock" };
      }
    } catch {}
  }
  if (Array.isArray(liveBridges) && liveBridges.length > 0) {
    return { running: true, pid: Number(liveBridges[0].pid) || 0, source: "live_bridge" };
  }
  return { running: false, pid: 0, source: "" };
}

function tryReadChromeProfiles(cfg) {
  try {
    return readChromeProfiles(cfg);
  } catch {
    return [];
  }
}

function isBridgeProtected(bridge, cfg, profiles = []) {
  if (!cfg.protectedProfiles.length || !bridge) return false;
  const dir = String(bridge.profileDir || "");
  const name = String(bridge.profileName || "");
  if (dir) {
    const matched = profiles.find((p) => p.dir.toLowerCase() === dir.toLowerCase());
    if (matched) return isProtectedProfile(matched, cfg);
  }
  return isProtectedProfile({ dir, name }, cfg);
}

function buildProfileSummaries(cfg, profiles, liveBridges, { sharedSession = false, openNames = new Set() } = {}) {
  const bridgeByDir = new Map(
    liveBridges.filter((b) => b.profileDir).map((b) => [b.profileDir.toLowerCase(), b])
  );
  const extIds = knownBridgeExtIds(installedAllowedExtIds(cfg.paths.dataDir));
  let defaultDir = "";
  if (cfg.defaultProfile) {
    try {
      defaultDir = resolveProfile(cfg.defaultProfile, cfg, profiles).dir;
    } catch {}
  }
  return profiles.map((p) => {
    const sess = defaultSessionName(p, { sharedSession });
    const liveBridge = bridgeByDir.get(p.dir.toLowerCase()) || null;
    const online = Boolean(liveBridge);
    const paused = Boolean(liveBridge?.paused);
    const diskState = inspectProfileBridgeDiskState(cfg.userDataDir, p.dir, extIds);
    const disabled = !online && diskState.disabled;
    const installed = online || (p.bridgeInstalled && !disabled);
    return {
      dir: p.dir,
      name: p.name,
      bridge_installed: installed,
      bridge_online: online,
      bridge_disabled: disabled,
      bridge_paused: paused,
      protected: isProtectedProfile(p, cfg),
      session: sess,
      color: lookupSessionColor(p, cfg),
      status: openNames.has(sess) ? "open" : "closed",
      is_default: Boolean(defaultDir && p.dir === defaultDir),
    };
  });
}

// ---------------------------------------------------------------------------
// Hardened File Lock & On-Demand Profile Auto-Launch
// ---------------------------------------------------------------------------

async function withDirLock(stateDir, lockName, fn, { timeoutMs = 15000 } = {}) {
  const locksDir = path.join(stateDir, "locks");
  fs.mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const lockDir = path.join(locksDir, `${lockName}.lock`);
  const pidFile = path.join(lockDir, "pid");

  let acquired = false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      // Check if existing lock belongs to a dead process or an orphaned empty dir (>2s old).
      let stale = false;
      try {
        const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8"), 10);
        if (Number.isFinite(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
          } catch (killErr) {
            if (killErr?.code === "ESRCH") stale = true;
          }
        } else {
          stale = true;
        }
      } catch (readErr) {
        if (readErr?.code === "ENOENT") {
          try {
            const st = fs.statSync(lockDir);
            if (Date.now() - st.mtimeMs > 2000) stale = true;
          } catch {}
        }
      }
      if (stale) {
        // Atomic rename before rmSync prevents TOCTOU deletion of another waiter's fresh lock.
        const trash = `${lockDir}.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
        try {
          fs.renameSync(lockDir, trash);
          fs.rmSync(trash, { recursive: true, force: true });
          continue;
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  if (!acquired) {
    die(`timed out after ${timeoutMs}ms waiting for lock '${lockName}'`);
  }

  try {
    return await fn();
  } finally {
    try {
      const ownerPid = Number.parseInt(fs.readFileSync(pidFile, "utf8"), 10);
      if (ownerPid === process.pid) {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

export function attachLockKey({ browser = "chrome", profileDir = "", session = "session" } = {}) {
  const b = sanitizeKey(browser, "chrome");
  const p = sanitizeKey(profileDir, "profile");
  const s = sanitizeKey(session, "session");
  return `attach-${b}__${p}__${s}__${shortHash(`${browser}\0${profileDir}\0${session}`, 8)}`;
}

function withAttachLock(stateDir, target, fn) {
  return withDirLock(stateDir, attachLockKey(target), fn);
}

async function ensureProfileBridge(cfg, profile, { allowLaunch = true } = {}) {
  const existing = await findBridgeForProfile(cfg.paths.stateDir, profile, bridgeFilterOpts(cfg));
  if (existing) {
    if (existing.paused) {
      die(
        `PW Browser Bridge is paused in profile '${profile.name}' (${profile.dir}); click Resume in the PW Browser Bridge popup`
      );
    }
    return existing;
  }

  const st = bridgeInstallStatus({ browser: cfg.browser, dataDir: cfg.paths.dataDir });
  if (!st.installed) {
    die(
      `pw-chrome Native Messaging host is not registered. Run 'pw-chrome bridge install', then install PW Browser Bridge in profile '${profile.name}' (Chrome Web Store: ${BRIDGE_CWS_STORE_URL} or GitHub: ${BRIDGE_GITHUB_URL})`
    );
  }
  const extIds = knownBridgeExtIds(installedAllowedExtIds(cfg.paths.dataDir));
  const diskState = inspectProfileBridgeDiskState(cfg.userDataDir, profile.dir, extIds);
  if (diskState.disabled) {
    die(
      `PW Browser Bridge extension is disabled in profile '${profile.name}' (${profile.dir}); re-enable it in chrome://extensions for that profile, then verify with 'pw-chrome doctor'`
    );
  }
  if (!profile.bridgeInstalled || !diskState.installed) {
    die(
      `PW Browser Bridge extension is not installed in profile '${profile.name}' (${profile.dir}). Install from Chrome Web Store (${BRIDGE_CWS_STORE_URL}) or download the unpacked extension from ${BRIDGE_RELEASES_URL} (${BRIDGE_GITHUB_URL}), then verify with 'pw-chrome bridge status'`
    );
  }
  if (!allowLaunch) {
    const chromeRunning = detectChromeRunningState(cfg.userDataDir);
    const hint = chromeRunning.running
      ? " (Chrome is running, so either no window is open for this profile or PW Browser Bridge is paused/disabled; remove --no-launch or check the PW Browser Bridge popup)"
      : " (remove --no-launch to auto-launch, or open that Chrome profile manually)";
    die(
      `profile '${profile.name}' (${profile.dir}) has PW Browser Bridge installed, but no Chrome window is open for it${hint}`
    );
  }

  const exe = browserExecutableFor(cfg.browser);
  if (!exe) {
    die(
      `cannot locate '${cfg.browser}' executable to auto-launch profile '${profile.name}' (${profile.dir}); open that Chrome profile manually or set PW_CHROME_BROWSER_BIN`
    );
  }

  // Serialize concurrent auto-launches for the same profile to avoid launch stampedes.
  const launchLockKey = `launch-${sanitizeKey(cfg.browser)}-${sanitizeKey(profile.dir)}`;
  return await withDirLock(
    cfg.paths.stateDir,
    launchLockKey,
    async () => {
      const raced = await findBridgeForProfile(cfg.paths.stateDir, profile, bridgeFilterOpts(cfg));
      if (raced) {
        if (raced.paused) {
          die(
            `PW Browser Bridge is paused in profile '${profile.name}' (${profile.dir}); click Resume in the PW Browser Bridge popup`
          );
        }
        return raced;
      }

      const chromeRunningBefore = detectChromeRunningState(cfg.userDataDir).running;
      const t0 = Date.now();
      const args = [`--profile-directory=${profile.dir}`, "--no-first-run"];
      if (cfg.customUserDataDir) args.push(`--user-data-dir=${cfg.userDataDir}`);

      let spawnErr = null;
      const child = spawn(exe, args, { detached: true, stdio: "ignore" });
      child.on("error", (err) => {
        spawnErr = err;
      });
      child.unref();

      const deadline = t0 + cfg.launchTimeoutMs;
      while (Date.now() < deadline) {
        if (spawnErr) die(`failed to launch '${exe}': ${spawnErr.message}`);
        await new Promise((r) => setTimeout(r, 250));
        const live = await findBridgeForProfile(cfg.paths.stateDir, profile, bridgeFilterOpts(cfg));
        if (live) {
          if (live.paused) {
            die(
              `PW Browser Bridge is paused in profile '${profile.name}' (${profile.dir}); click Resume in the PW Browser Bridge popup`
            );
          }
          console.error(
            `pw-chrome: launched '${profile.name}' (${profile.dir}) and connected bridge (${Date.now() - t0}ms)`
          );
          return live;
        }
      }
      if (spawnErr) die(`failed to launch '${exe}': ${spawnErr.message}`);
      const postDiskState = inspectProfileBridgeDiskState(cfg.userDataDir, profile.dir, extIds);
      if (postDiskState.disabled) {
        die(
          `PW Browser Bridge extension is disabled in profile '${profile.name}' (${profile.dir}); re-enable it in chrome://extensions, then retry`
        );
      }
      const chromeRunningNow = detectChromeRunningState(cfg.userDataDir).running;
      if (chromeRunningBefore || chromeRunningNow) {
        die(
          `Chrome is running for '${profile.name}' (${profile.dir}) but PW Browser Bridge did not connect within ${cfg.launchTimeoutMs}ms; the extension may be paused (click Resume/Reconnect in the PW Browser Bridge popup) or disabled in chrome://extensions — check 'pw-chrome doctor'`
        );
      }
      die(
        `launched '${profile.name}' (${profile.dir}) but bridge did not connect within ${cfg.launchTimeoutMs}ms; the extension may be paused or disabled — check 'pw-chrome doctor', 'pw-chrome bridge status', or click Reconnect in the PW Browser Bridge popup`
      );
    },
    { timeoutMs: Math.max(15000, cfg.launchTimeoutMs + 3000) }
  );
}

// ---------------------------------------------------------------------------
// Caller Provenance, Live Sessions & Playwright CLI Transport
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
  const bridges = await listLiveBridges(cfg.paths.stateDir, bridgeFilterOpts(cfg));
  let targetBridges = bridges;
  if (profile) {
    const dirLow = profile.dir.toLowerCase();
    const nameLow = profile.name.toLowerCase();
    const byDir = bridges.filter((b) => b.profileDir && b.profileDir.toLowerCase() === dirLow);
    targetBridges =
      byDir.length > 0
        ? byDir
        : bridges.filter((b) => b.profileName && b.profileName.toLowerCase() === nameLow);
  }
  const perBridge = await Promise.all(
    targetBridges.map(async (bridge) => {
      try {
        const res = await bridgeRpc(bridge, "GET", "/sessions", null, 3000);
        return (res?.sessions || []).map((session) => ({ bridge, session }));
      } catch {
        return [];
      }
    })
  );
  return perBridge.flat();
}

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
// Unified Session Acquisition & Teardown Pipeline
// ---------------------------------------------------------------------------

function buildLivePolicyPatch(opts, { isExisting = false } = {}) {
  const patch = {};
  let changed = false;

  const explicitBackground = opts.background !== null && opts.background !== undefined;
  const explicitKeepOpen = opts.keepOpen !== null && opts.keepOpen !== undefined;
  const explicitTtl = opts.idleTimeoutMs !== null && opts.idleTimeoutMs !== undefined;
  const explicitLabel = Boolean(opts.hasExplicitLabel);
  const explicitFocus = Boolean(opts.handoff || opts.background === false);
  const explicitFollowPopups = opts.followPopups !== null && opts.followPopups !== undefined;

  if (explicitBackground) {
    patch.background = Boolean(opts.background);
    changed = true;
  }
  if (explicitFocus) {
    patch.focus = true;
    changed = true;
  }
  if (!isExisting) {
    if (explicitKeepOpen) {
      patch.closeOnDisconnect = !opts.keepOpen;
      changed = true;
    } else if (opts.background === false) {
      // --foreground implies --keep-open on managed Tab Group sessions.
      patch.closeOnDisconnect = false;
      changed = true;
    }
  }
  if (explicitFollowPopups) {
    patch.followPopups = Boolean(opts.followPopups);
    changed = true;
  }
  if (explicitTtl) {
    patch.ttlMs = opts.idleTimeoutMs;
    changed = true;
  }
  if (explicitLabel) {
    patch.label = opts.label;
    changed = true;
  }
  return changed ? patch : null;
}

function buildSessionIntent(cfg, profile, opts) {
  const isExisting = Boolean(opts.tab || opts.tabMatch);
  if (isExisting && opts.keepOpen === false) {
    die(
      "refusing --no-keep-open/--close-on-stop when attaching an existing tab (existing user tabs are never auto-closed)"
    );
  }
  if (isExisting && opts.resume) {
    die("cannot combine --resume with --tab / --tab-match");
  }

  const closeOnDisconnect = isExisting ? false : shouldCloseTabsOnDisconnect(opts);
  const mode = isExisting ? "existing-tab" : closeOnDisconnect ? "temp-group" : "keep-open";
  const ttlMs = resolveSessionTtlMs(cfg, opts, mode);
  const background = opts.background ?? cfg.background;
  const color = opts.color || lookupSessionColor(profile, cfg);
  const livePolicyPatch = buildLivePolicyPatch(opts, { isExisting });
  const hasExplicitPolicyChange = livePolicyPatch !== null;
  const allowBrowserStateMutation = Boolean(opts.allowBrowserStateMutation ?? cfg.allowBrowserStateMutation);
  const followPopups = opts.followPopups !== null && opts.followPopups !== undefined ? Boolean(opts.followPopups) : null;
  const domainPolicy = resolveEffectiveDomainPolicy(cfg, profile, opts);
  const hasExplicitDomainOverride = Boolean(
    (Array.isArray(opts.denyDomains) && opts.denyDomains.length > 0) ||
      (Array.isArray(opts.allowDomains) && opts.allowDomains.length > 0)
  );
  const expectOrigin = String(opts.expectOrigin || "").trim();
  const expectUrl = String(opts.expectUrl || "").trim();
  const resume = Boolean(opts.resume);

  // Optimistic session name allows a 1-subprocess, 0-bridge-RPC warm path in `pw-chrome run`
  // when no explicit policy/focus/TTL/label mutation or target guard was requested.
  let optimisticSession = "";
  if (!isExisting) {
    optimisticSession = opts.session || defaultSessionName(profile, { sharedSession: opts.sharedSession });
  } else if (opts.session) {
    optimisticSession = opts.session;
  } else if (opts.tab && /^\d+$/.test(String(opts.tab).trim()) && Number(opts.tab) > 0) {
    optimisticSession = defaultBridgeTabSessionName(profile, Number(opts.tab), {
      sharedSession: opts.sharedSession,
    });
  }

  return {
    isExisting,
    mode,
    closeOnDisconnect,
    ttlMs,
    background,
    color,
    tabGroup: isExisting ? false : !opts.noTabGroup,
    tab: opts.tab || "",
    tabMatch: opts.tabMatch || "",
    explicitSession: opts.session || "",
    sharedSession: Boolean(opts.sharedSession),
    label: opts.label || "",
    allowLaunch: opts.allowLaunch !== false,
    allowBrowserStateMutation,
    followPopups,
    domainPolicy,
    hasExplicitDomainOverride,
    expectOrigin,
    expectUrl,
    resume,
    livePolicyPatch,
    hasExplicitPolicyChange,
    optimisticSession,
  };
}

function proxyCdpUrl(proxy) {
  return String(proxy?.cdpUrl || proxy?.wsUrl || "");
}

async function syncLiveSessionPolicy(bridge, session, patch) {
  if (!bridge || !session || !patch) return null;
  return await bridgeRpc(bridge, "POST", "/session-policy", {
    session,
    ...patch,
  });
}

async function fetchLiveSessionRecord(bridge, session) {
  const liveRes = await bridgeRpc(bridge, "GET", "/sessions").catch(() => null);
  return Array.isArray(liveRes?.sessions)
    ? liveRes.sessions.find((s) => s.session === session) || null
    : null;
}

async function resolveLiveSessionTabId(bridge, session, liveRec) {
  if (Array.isArray(liveRec?.tabs) && liveRec.tabs.length > 0) {
    const active = liveRec.tabs.find((t) => t.active && Number.isFinite(Number(t.tabId)));
    if (active) return Number(active.tabId);
    const first = liveRec.tabs.find((t) => Number.isFinite(Number(t.tabId)));
    if (first) return Number(first.tabId);
  }
  if (Array.isArray(liveRec?.tabIds) && liveRec.tabIds.length > 0) {
    const tid = Number(liveRec.tabIds[0]);
    if (Number.isFinite(tid)) return tid;
  }
  if (Number.isFinite(Number(liveRec?.tabId))) {
    return Number(liveRec.tabId);
  }
  const tabsRes = await bridgeRpc(bridge, "GET", "/tabs").catch(() => null);
  const owned = (tabsRes?.tabs || []).filter(
    (t) => t.ownedBySession === session || (t.groupTitle && t.groupTitle === session)
  );
  if (owned.length > 0) {
    const chosen = owned.find((t) => t.active) || owned[0];
    if (Number.isFinite(Number(chosen.tabId))) return Number(chosen.tabId);
  }
  return null;
}

/**
 * Canonical session acquisition used by `attach`, `run`, and `endpoint`:
 *   - Serialized via withAttachLock (eliminates concurrent attach races & duplicate tabs).
 *   - Atomic rollback on attachCdpSession failure (never destroys a previously running session).
 *   - Propagates explicit policy/focus/TTL/label updates to live running sessions via `/session-policy`.
 *   - Authoritative live mode resolution & fresh capability `cdpUrl` minting for warm `endpoint --json`.
 */
async function ensureSession(
  cfg,
  profile,
  intent,
  { queryLiveMode = false, needCdpUrl = false, announce = false } = {}
) {
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: intent.allowLaunch });

  if (intent.isExisting) {
    const proxyPayload = {
      tab: intent.tab,
      match: intent.tabMatch,
      session: intent.explicitSession,
      sessionBase: profileSessionBase(profile),
      conversationScope: intent.sharedSession ? "" : conversationScopeId(),
      background: intent.background,
      preserveExistingPolicy: true,
      downloadPath: path.join(cfg.paths.outputDir, "traces"),
      allowBrowserStateMutation: Boolean(intent.allowBrowserStateMutation),
      meta: buildCallerMeta({ label: intent.label, mode: "existing-tab", ttlMs: intent.ttlMs }),
    };
    if (intent.followPopups !== null) proxyPayload.followPopups = intent.followPopups;
    if (hasDomainPolicy(intent.domainPolicy)) proxyPayload.domainPolicy = intent.domainPolicy;
    if (intent.expectOrigin) proxyPayload.expectOrigin = intent.expectOrigin;
    if (intent.expectUrl) proxyPayload.expectUrl = intent.expectUrl;
    const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", proxyPayload);
    const cdpUrl = proxyCdpUrl(proxy);
    const session =
      proxy.session ||
      intent.explicitSession ||
      defaultBridgeTabSessionName(profile, proxy.target.tabId, { sharedSession: intent.sharedSession });

    let attachedNow = false;
    let attachRes = null;
    if (!sessionIsOpen(cfg, session)) {
      await withAttachLock(cfg.paths.stateDir, { browser: cfg.browser, profileDir: profile.dir, session }, async () => {
        if (!sessionIsOpen(cfg, session)) {
          try {
            attachRes = attachCdpSession(cfg, { session, idleTimeoutMs: intent.ttlMs, cdpUrl });
            attachedNow = true;
          } catch (err) {
            await bridgeRpc(bridge, "POST", "/session-close", {
              session,
              closeTabs: false,
              mode: "existing-tab",
            }).catch(() => {});
            throw err;
          }
          if (announce) {
            console.error(
              `pw-chrome: attached single-tab '${session}' -> '${profile.name}' tab ${proxy.target.tabId} (${proxy.target.title || "(untitled)"}; will NOT auto-close)`
            );
          }
        }
      });
    }
    if (!attachedNow && intent.hasExplicitPolicyChange) {
      await syncLiveSessionPolicy(bridge, session, intent.livePolicyPatch);
    } else if (attachedNow && intent.livePolicyPatch?.focus) {
      await syncLiveSessionPolicy(bridge, session, { focus: true });
    }
    return {
      session,
      mode: "existing-tab",
      cdpUrl,
      target: proxy.target,
      attachedNow,
      resumed: false,
      attachStdout: attachRes?.stdout || "",
    };
  }

  const session = intent.explicitSession || defaultSessionName(profile, { sharedSession: intent.sharedSession });
  let attachedNow = false;
  let attachRes = null;
  let cdpUrl = "";
  let target = null;
  let resumed = false;
  let mode = intent.mode;

  if (!sessionIsOpen(cfg, session)) {
    await withAttachLock(cfg.paths.stateDir, { browser: cfg.browser, profileDir: profile.dir, session }, async () => {
      if (!sessionIsOpen(cfg, session)) {
        const proxyPayload = {
          create: true,
          resume: Boolean(intent.resume),
          url: "about:blank",
          session,
          color: intent.color,
          tabGroup: intent.tabGroup,
          background: intent.background,
          closeOnDisconnect: intent.closeOnDisconnect,
          downloadPath: path.join(cfg.paths.outputDir, "traces"),
          allowBrowserStateMutation: Boolean(intent.allowBrowserStateMutation),
          meta: buildCallerMeta({ label: intent.label, mode: intent.mode, ttlMs: intent.ttlMs }),
        };
        if (intent.followPopups !== null) proxyPayload.followPopups = intent.followPopups;
        if (hasDomainPolicy(intent.domainPolicy)) proxyPayload.domainPolicy = intent.domainPolicy;
        if (intent.expectOrigin) proxyPayload.expectOrigin = intent.expectOrigin;
        if (intent.expectUrl) proxyPayload.expectUrl = intent.expectUrl;
        const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", proxyPayload);
        cdpUrl = proxyCdpUrl(proxy);
        target = proxy.target;
        resumed = Boolean(proxy.resumed);
        if (proxy?.mode) mode = normalizeSessionMode(proxy.mode, mode);
        try {
          attachRes = attachCdpSession(cfg, { session, idleTimeoutMs: intent.ttlMs, cdpUrl });
          attachedNow = true;
        } catch (err) {
          await bridgeRpc(bridge, "POST", "/session-close", {
            session,
            closeTabs: !resumed,
          }).catch(() => {});
          throw err;
        }
        if (announce) {
          const verb = resumed ? "resumed" : "attached";
          console.error(`pw-chrome: ${verb} session '${session}' -> Chrome '${profile.name}' (${profile.dir})`);
        }
      }
    });
  }

  const needsWarmTargetCheck = Boolean(
    intent.expectOrigin || intent.expectUrl || intent.hasExplicitDomainOverride
  );
  if (!attachedNow && (queryLiveMode || needCdpUrl || needsWarmTargetCheck)) {
    const liveRec = await fetchLiveSessionRecord(bridge, session);
    if (liveRec?.mode) {
      mode = normalizeSessionMode(liveRec.mode, intent.mode);
    } else if (session.startsWith("bridge-tab-")) {
      mode = "existing-tab";
    }
    if ((needCdpUrl || needsWarmTargetCheck) && !cdpUrl) {
      const tabId = await resolveLiveSessionTabId(bridge, session, liveRec);
      if (Number.isFinite(tabId)) {
        const isExistingLive = isProtectedTabMode(mode);
        const warmPayload = {
          tabId,
          session,
          mode,
          closeOnDisconnect: isExistingLive
            ? false
            : typeof liveRec?.closeOnDisconnect === "boolean"
              ? liveRec.closeOnDisconnect
              : mode === "temp-group",
          background: typeof liveRec?.background === "boolean" ? liveRec.background : intent.background,
          color: liveRec?.color || intent.color,
          tabGroup: isExistingLive
            ? false
            : typeof liveRec?.tabGroup === "boolean"
              ? liveRec.tabGroup
              : intent.tabGroup,
          downloadPath: path.join(cfg.paths.outputDir, "traces"),
          allowBrowserStateMutation: Boolean(intent.allowBrowserStateMutation),
        };
        if (intent.followPopups !== null) warmPayload.followPopups = intent.followPopups;
        if (hasDomainPolicy(intent.domainPolicy)) warmPayload.domainPolicy = intent.domainPolicy;
        if (intent.expectOrigin) warmPayload.expectOrigin = intent.expectOrigin;
        if (intent.expectUrl) warmPayload.expectUrl = intent.expectUrl;
        const proxy = await bridgeRpc(bridge, "POST", "/proxy-url", warmPayload);
        cdpUrl = proxyCdpUrl(proxy);
        if (proxy?.target) target = proxy.target;
        if (proxy?.mode) mode = normalizeSessionMode(proxy.mode, mode);
      } else if (needsWarmTargetCheck) {
        die(`cannot verify target/domain guard for warm session '${session}': no open tab found`);
      }
    }
  }

  if (!attachedNow && intent.hasExplicitPolicyChange) {
    await syncLiveSessionPolicy(bridge, session, intent.livePolicyPatch);
  }
  return {
    session,
    mode,
    cdpUrl,
    target,
    attachedNow,
    resumed,
    attachStdout: attachRes?.stdout || "",
  };
}

/**
 * Unified session teardown used by both `detach` and `cleanup`.
 * Respects existing-tab immutability, Popup Keep (`closeOnDisconnect: false`),
 * and Popup `+15m` (`userExtendedUntil > Date.now()`) unless overridden by explicit `--close-tabs`.
 */
async function teardownSession(
  cfg,
  {
    bridge = null,
    session,
    liveRec = null,
    explicitClose = false,
    explicitKeep = false,
    deliverable = false,
    cwd = process.cwd(),
    inherit = false,
    requireCli = true,
    strictProtectedClose = true,
  }
) {
  const mode = normalizeSessionMode(
    liveRec?.mode,
    session.startsWith("bridge-tab-") ? "existing-tab" : "temp-group"
  );
  const protectedTab = isProtectedTabMode(mode);

  if (deliverable && explicitClose) {
    die("cannot combine --deliverable with --close-tabs / --close-on-stop");
  }

  if (deliverable) {
    let ungroupedTabs = [];
    if (bridge) {
      const deliv = await bridgeRpc(bridge, "POST", "/session-deliverable", {
        session,
        reason: "cli_deliverable",
      });
      if (Array.isArray(deliv?.ungroupedTabs)) ungroupedTabs = deliv.ungroupedTabs;
    }
    let res = { status: 0, stdout: "", stderr: "" };
    const hasPwCli = Boolean(findInPath(cfg.paths.pwCliBin));
    if (requireCli || (hasPwCli && sessionIsOpen(cfg, session, cwd))) {
      if (requireCli) requirePlaywrightCli(cfg);
      res = runPwCli(cfg, [`-s=${session}`, "detach"], { cwd, inherit });
    }
    return { status: res.status, mode, shouldClose: false, deferred: false, deliverable: true, ungroupedTabs };
  }

  if (protectedTab && explicitClose && strictProtectedClose) {
    die(
      `refusing --close-tabs on ${mode} session '${session}' (would risk closing user tabs); detach without --close-tabs or close specific tabs via 'pw-chrome tab-close <tabId>'`
    );
  }

  const userExtended = !protectedTab && !explicitClose && !explicitKeep && Number(liveRec?.userExtendedUntil || 0) > Date.now();
  const shouldClose = protectedTab
    ? false
    : explicitClose
      ? true
      : explicitKeep
        ? false
        : userExtended
          ? false
          : liveRec
            ? Boolean(liveRec.closeOnDisconnect)
            : true;

  if (bridge && !protectedTab && !userExtended) {
    await bridgeRpc(bridge, "POST", "/session-policy", {
      session,
      closeOnDisconnect: shouldClose,
      forceClose: explicitClose,
    }).catch(() => {});
  }

  // When closing tabs, close them BEFORE `playwright-cli detach` sends Target.detachFromTarget so
  // chrome.debugger stays attached during chrome.tabs.remove() (intercepting any beforeunload dialog
  // cleanly without re-attaching or popping native OS modals).
  if (bridge && shouldClose && !protectedTab && !userExtended) {
    await bridgeRpc(bridge, "POST", "/session-close", {
      session,
      closeTabs: true,
      mode,
    }).catch(() => {});
  }

  let res = { status: 0, stdout: "", stderr: "" };
  const hasPwCli = Boolean(findInPath(cfg.paths.pwCliBin));
  if (requireCli || (hasPwCli && sessionIsOpen(cfg, session, cwd))) {
    if (requireCli) requirePlaywrightCli(cfg);
    res = runPwCli(cfg, [`-s=${session}`, "detach"], { cwd, inherit });
  }

  if (bridge && !shouldClose && !userExtended) {
    await bridgeRpc(bridge, "POST", "/session-close", {
      session,
      closeTabs: false,
      mode,
    }).catch(() => {});
  }
  return { status: res.status, mode, shouldClose, deferred: userExtended };
}

// ---------------------------------------------------------------------------
// Commands: Core Browser Operations
// ---------------------------------------------------------------------------

async function cmdProfiles(argv) {
  const opts = parseFlags(argv, [...OPT_GROUPS.browser, "sharedSession", "json"], {
    usage: "usage: pw-chrome profiles [--json] [--shared-session] [--browser CH] [--user-data-dir DIR]",
  });
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profiles = readChromeProfiles(cfg);
  const liveBridges = await listLiveBridges(cfg.paths.stateDir, bridgeFilterOpts(cfg));
  const openNames = new Set(
    (listOpenSessions(cfg).browsers || []).filter((b) => b.status === "open").map((b) => b.name)
  );
  const items = buildProfileSummaries(cfg, profiles, liveBridges, {
    sharedSession: opts.sharedSession,
    openNames,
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
      x.bridge_paused
        ? "paused"
        : x.bridge_online
          ? "online"
          : x.bridge_disabled
            ? "disabled"
            : x.bridge_installed
              ? "installed"
              : "no",
      x.protected ? "protected" : "-",
      x.session,
      x.status === "open" ? "open" : "-",
    ]),
  ];
  console.log(formatTable(rows));
}

async function cmdAttach(argv) {
  if (argv.length === 0) die("usage: pw-chrome attach <profile|@default> [options]");
  const opts = parseFlags(
    argv,
    [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, ...OPT_GROUPS.session, ...OPT_GROUPS.guard],
    {
      usage: "usage: pw-chrome attach <profile|@default> [--tab ID|IDX | --tab-match STR | --session NAME] [options]",
    }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);

  const profile = await resolveTargetProfile(opts.profileFlag || opts.positionals[0], cfg, {
    allowProtected: opts.allowProtected,
    commandHint: "pw-chrome attach Work",
  });
  const intent = buildSessionIntent(cfg, profile, opts);
  const res = await ensureSession(cfg, profile, intent);
  if (res.attachStdout) process.stdout.write(res.attachStdout);
}

async function cmdRun(argv) {
  if (argv.length === 0) die("usage: pw-chrome run <profile|@default> [options] [--] <playwright-cli cmd...>");
  const opts = parseFlags(
    argv,
    [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, ...OPT_GROUPS.session, ...OPT_GROUPS.guard],
    {
      runMode: true,
      usage: "usage: pw-chrome run <profile|@default> [options] [--] <playwright-cli cmd...>",
    }
  );
  if (opts.help) return;
  if (opts.commandArgs.length === 0) {
    die("usage: pw-chrome run <profile|@default> [options] [--] <playwright-cli cmd...>");
  }

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);

  const profile = await resolveTargetProfile(opts.profileFlag || opts.positionals[0], cfg, {
    allowProtected: opts.allowProtected,
    commandHint: "pw-chrome run Work snapshot",
  });
  const intent = buildSessionIntent(cfg, profile, opts);

  // Optimistic warm fast-path: 1 playwright-cli subprocess & 0 bridge RPCs when session is open
  // and no explicit policy/focus/TTL/label mutation or target guard was supplied.
  // On non-zero exit, verify sessionIsOpen() cleanly (no fragile error-string regex & zero double execution!).
  if (
    intent.optimisticSession &&
    !intent.hasExplicitPolicyChange &&
    !intent.expectOrigin &&
    !intent.expectUrl &&
    !intent.hasExplicitDomainOverride
  ) {
    const first = runPwCli(cfg, [`-s=${intent.optimisticSession}`, ...opts.commandArgs]);
    if (first.status === 0 || sessionIsOpen(cfg, intent.optimisticSession)) {
      if (first.stdout) process.stdout.write(first.stdout);
      if (first.stderr) process.stderr.write(first.stderr);
      process.exitCode = first.status;
      return;
    }
  }

  const { session } = await ensureSession(cfg, profile, intent, { announce: true });
  const result = runPwCli(cfg, [`-s=${session}`, ...opts.commandArgs], { inherit: true });
  process.exitCode = result.status;
}

async function cmdEndpoint(argv) {
  if (argv.length === 0) die("usage: pw-chrome endpoint <profile|@default> [options] [--json]");
  const opts = parseFlags(
    argv,
    [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, ...OPT_GROUPS.session, ...OPT_GROUPS.guard, "json"],
    {
      usage: "usage: pw-chrome endpoint <profile|@default> [options] [--json]",
    }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  requirePlaywrightCli(cfg);

  const profile = await resolveTargetProfile(opts.profileFlag || opts.positionals[0], cfg, {
    allowProtected: opts.allowProtected,
    commandHint: "pw-chrome endpoint Work --json",
  });
  const intent = buildSessionIntent(cfg, profile, opts);
  const { session, mode, cdpUrl, target, resumed } = await ensureSession(cfg, profile, intent, {
    queryLiveMode: opts.json,
    needCdpUrl: opts.json,
  });

  const all = listOpenSessions(cfg, { all: true });
  const servers = Array.isArray(all.servers) ? all.servers : [];
  const cwdReal = canonicalDir(process.cwd());
  const match =
    servers.filter((s) => s.title === session && canonicalDir(s.workspaceDir) === cwdReal).at(-1) ||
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
    if (resumed) out.resumed = true;
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(match.endpoint);
  }
}

async function cmdTabs(argv) {
  const opts = parseFlags(argv, [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, ...OPT_GROUPS.tabFilter, "json"], {
    usage: "usage: pw-chrome tabs [profile] [--match STR] [--url STR] [--title STR] [--group STR] [--limit N] [--keep-query] [--json]",
  });
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profile = await resolveTargetProfile(opts.profileFlag || opts.positionals[0], cfg, {
    allowProtected: opts.allowProtected,
    commandHint: "pw-chrome tabs Work",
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
  const opts = parseFlags(
    argv,
    [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, "tab", "match", "url", "title", "json"],
    { usage: "usage: pw-chrome tab-focus <tabId|index> [--profile P] [--match STR] [--json]" }
  );
  if (opts.help) return;
  const tabSel = opts.tab || opts.positionals[0] || "";
  if (!tabSel && !opts.match && !opts.url && !opts.title) {
    die("usage: pw-chrome tab-focus <tabId|index> [--profile P] [--match STR] [--json]");
  }
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profile = await resolveTargetProfile(opts.profileFlag, cfg, {
    allowProtected: opts.allowProtected,
    commandHint: "pw-chrome tab-focus <tabId> --profile Work",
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
  const opts = parseFlags(argv, [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, "tab", "json"], {
    usage: "usage: pw-chrome tab-close <tabId|index>... [--profile P] [--json]",
  });
  if (opts.help) return;
  const targets = [...opts.positionals];
  if (opts.tab) targets.push(opts.tab);
  if (targets.length === 0) {
    die("usage: pw-chrome tab-close <tabId|index>... [--profile P] [--json]");
  }
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profile = await resolveTargetProfile(opts.profileFlag, cfg, {
    allowProtected: opts.allowProtected,
    commandHint: "pw-chrome tab-close <tabId> --profile Work",
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const res = await bridgeRpc(bridge, "POST", "/close", { tabs: targets });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const item of res.closed || []) {
      const verb = item.success === false ? "failed to close" : "closed";
      console.log(`${verb} [${item.index}] tab=${item.tabId} ${item.title || "(untitled)"} (${item.url})`);
    }
  }
}

async function cmdTabNew(argv) {
  const opts = parseFlags(
    argv,
    [
      ...OPT_GROUPS.browser,
      ...OPT_GROUPS.profile,
      ...OPT_GROUPS.guard,
      "url",
      "foreground",
      "background",
      "session",
      "color",
      "label",
      "ttl",
      "keepOpen",
      "closeOnStop",
      "noTabGroup",
      "json",
    ],
    {
      usage:
        "usage: pw-chrome tab-new [url] [--profile P] [--foreground] [--session NAME] [--keep-open | --close-on-stop] [--deny-domain RULE] [--allow-domain RULE] [--expect-origin URL] [--expect-url PAT] [--label TEXT] [--ttl DUR] [--json]",
    }
  );
  if (opts.help) return;
  const targetUrl = opts.url || opts.positionals[0] || "about:blank";
  if (opts.expectOrigin || opts.expectUrl) {
    const check = checkExpectedTarget(targetUrl, {
      expectOrigin: opts.expectOrigin,
      expectUrl: opts.expectUrl,
    });
    if (!check.ok) die(`TARGET_MISMATCH: ${check.reason}`);
  }
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const profile = await resolveTargetProfile(opts.profileFlag, cfg, {
    allowProtected: opts.allowProtected,
    commandHint: "pw-chrome tab-new https://example.com --profile Work",
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
  const domainPolicy = resolveEffectiveDomainPolicy(cfg, profile, opts);
  const session = opts.session || "";
  const background = opts.background ?? cfg.background;
  const closeOnDisconnect = session ? opts.keepOpen === false : false;
  const mode = session ? (closeOnDisconnect ? "temp-group" : "keep-open") : "";
  const ttlMs = session ? resolveSessionTtlMs(cfg, opts, mode) : null;
  const body = {
    url: targetUrl,
    active: background === false,
    session,
    color: opts.color || lookupSessionColor(profile, cfg),
    tabGroup: !opts.noTabGroup,
  };
  if (hasDomainPolicy(domainPolicy)) body.domainPolicy = domainPolicy;
  if (session) {
    body.mode = mode;
    body.closeOnDisconnect = closeOnDisconnect;
    body.background = background;
    body.ttlMs = ttlMs;
    body.meta = buildCallerMeta({ label: opts.label, mode, ttlMs });
    if (opts.hasExplicitLabel) body.label = opts.label;
  }
  const res = await bridgeRpc(bridge, "POST", "/new", body);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`opened tab=${res.tabId} ${res.url}`);
  }
}

// ---------------------------------------------------------------------------
// Direct-CDP Perception, Telemetry, Batch & Thin Local MCP Server (Phase 3)
// ---------------------------------------------------------------------------

async function mintDirectCdpTarget(cfg, opts, { allowCreate = true, commandHint = "pw-chrome snapshot Work" } = {}) {
  const profile = await resolveTargetProfile(opts.profileFlag || opts.positionals?.[0], cfg, {
    allowProtected: Boolean(opts.allowProtected),
    commandHint,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch !== false });
  const intent = buildSessionIntent(cfg, profile, opts);
  const domainPolicy = intent.domainPolicy;

  const commonExtras = { ephemeral: true };
  if (hasDomainPolicy(domainPolicy)) commonExtras.domainPolicy = domainPolicy;
  if (intent.expectOrigin) commonExtras.expectOrigin = intent.expectOrigin;
  if (intent.expectUrl) commonExtras.expectUrl = intent.expectUrl;
  if (intent.followPopups !== null) commonExtras.followPopups = intent.followPopups;

  let proxy;
  if (intent.isExisting || opts.explicitMode === "existing-tab") {
    let tabSelector = intent.tab;
    let tabMatchSelector = intent.tabMatch;
    if (!tabSelector && !tabMatchSelector) {
      const tabsRes = await bridgeRpc(bridge, "GET", "/tabs");
      const tabs = Array.isArray(tabsRes?.tabs) ? tabsRes.tabs : [];
      const activeTab = tabs.find((t) => t.active) || tabs[0] || null;
      if (!activeTab) {
        die(`no open tabs found in profile '${profile.name}' (${profile.dir})`);
      }
      tabSelector = String(activeTab.tabId);
    }
    proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
      tab: tabSelector,
      match: tabMatchSelector,
      session: intent.explicitSession,
      sessionBase: profileSessionBase(profile),
      conversationScope: intent.sharedSession ? "" : conversationScopeId(),
      background: intent.background,
      preserveExistingPolicy: true,
      downloadPath: path.join(cfg.paths.outputDir, "traces"),
      allowBrowserStateMutation: Boolean(intent.allowBrowserStateMutation),
      meta: buildCallerMeta({ label: intent.label, mode: "existing-tab", ttlMs: intent.ttlMs }),
      ...commonExtras,
    });
  } else {
    const requestedSession = intent.explicitSession || "";
    const candidateSession = requestedSession || defaultSessionName(profile, { sharedSession: intent.sharedSession });
    const liveRec = await fetchLiveSessionRecord(bridge, candidateSession);
    const liveTabId = liveRec ? await resolveLiveSessionTabId(bridge, candidateSession, liveRec) : null;

    if (liveRec && Number.isFinite(liveTabId)) {
      const liveMode = normalizeSessionMode(liveRec.mode, intent.mode);
      const isExistingLive = isProtectedTabMode(liveMode);
      proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
        tabId: liveTabId,
        session: candidateSession,
        mode: liveMode,
        closeOnDisconnect: isExistingLive
          ? false
          : typeof liveRec.closeOnDisconnect === "boolean"
            ? liveRec.closeOnDisconnect
            : liveMode === "temp-group",
        background: typeof liveRec.background === "boolean" ? liveRec.background : intent.background,
        color: liveRec.color || intent.color,
        tabGroup: isExistingLive
          ? false
          : typeof liveRec.tabGroup === "boolean"
            ? liveRec.tabGroup
            : intent.tabGroup,
        downloadPath: path.join(cfg.paths.outputDir, "traces"),
        allowBrowserStateMutation: Boolean(intent.allowBrowserStateMutation),
        ...commonExtras,
      });
    } else if (allowCreate && (requestedSession || opts.url || intent.resume)) {
      proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
        create: true,
        resume: Boolean(intent.resume),
        url: opts.url || "about:blank",
        session: candidateSession,
        color: intent.color,
        tabGroup: intent.tabGroup,
        background: intent.background,
        closeOnDisconnect: intent.closeOnDisconnect,
        downloadPath: path.join(cfg.paths.outputDir, "traces"),
        allowBrowserStateMutation: Boolean(intent.allowBrowserStateMutation),
        meta: buildCallerMeta({ label: intent.label, mode: intent.mode, ttlMs: intent.ttlMs }),
        ...commonExtras,
      });
    } else if (requestedSession) {
      die(`live session '${requestedSession}' not found (pass --url or open the session first, or omit --session to target the active tab)`);
    } else {
      const tabsRes = await bridgeRpc(bridge, "GET", "/tabs");
      const tabs = Array.isArray(tabsRes?.tabs) ? tabsRes.tabs : [];
      const activeTab = tabs.find((t) => t.active) || tabs[0] || null;
      if (!activeTab) {
        die(`no open tabs found in profile '${profile.name}' (${profile.dir})`);
      }
      proxy = await bridgeRpc(bridge, "POST", "/proxy-url", {
        tab: String(activeTab.tabId),
        session: "",
        background: intent.background,
        preserveExistingPolicy: true,
        downloadPath: path.join(cfg.paths.outputDir, "traces"),
        allowBrowserStateMutation: Boolean(intent.allowBrowserStateMutation),
        ...commonExtras,
      });
    }
  }

  const cdpUrl = proxyCdpUrl(proxy);
  const tabId = Number(proxy?.tabId ?? proxy?.target?.tabId);
  const session = String(proxy?.session || "");
  const cacheKey = `${cfg.browser}:${profile.dir}:${session || `tab-${tabId}`}:${tabId}`;
  return {
    bridge,
    profile,
    tabId,
    session,
    mode: normalizeSessionMode(proxy?.mode, intent.mode),
    cdpUrl,
    target: proxy?.target || null,
    created: Boolean(proxy?.created),
    resumed: Boolean(proxy?.resumed),
    cacheKey,
    domainPolicy,
  };
}

async function resolveTelemetryTarget(cfg, opts, { commandHint = "pw-chrome console Work" } = {}) {
  const profile = await resolveTargetProfile(opts.profileFlag || opts.positionals?.[0], cfg, {
    allowProtected: Boolean(opts.allowProtected),
    commandHint,
  });
  const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch !== false });

  if (opts.tab || opts.tabMatch) {
    const tabsRes = await bridgeRpc(bridge, "GET", "/tabs");
    const tabs = Array.isArray(tabsRes?.tabs) ? tabsRes.tabs : [];
    const target = resolveBridgeTarget(tabs, { tab: opts.tab, match: opts.tabMatch });
    return {
      bridge,
      profile,
      tabId: Number(target.tabId),
      session: opts.session || target.ownedBySession || "",
      attached: Boolean(target.attached),
    };
  }

  const candidateSession = opts.session || defaultSessionName(profile, { sharedSession: Boolean(opts.sharedSession) });
  const liveRec = await fetchLiveSessionRecord(bridge, candidateSession);
  if (liveRec) {
    const tabId = await resolveLiveSessionTabId(bridge, candidateSession, liveRec);
    if (Number.isFinite(tabId)) {
      const attached = Array.isArray(liveRec.tabs)
        ? liveRec.tabs.some((t) => Number(t.tabId) === tabId && t.attached)
        : Number(liveRec.attachedCount || 0) > 0;
      return { bridge, profile, tabId, session: candidateSession, attached };
    }
  }
  if (opts.session) {
    die(`live session '${opts.session}' not found (run 'pw-chrome sessions' to list active sessions)`);
  }

  const tabsRes = await bridgeRpc(bridge, "GET", "/tabs");
  const tabs = Array.isArray(tabsRes?.tabs) ? tabsRes.tabs : [];
  const chosen = tabs.find((t) => t.attached) || tabs.find((t) => t.active) || tabs[0] || null;
  if (!chosen) {
    die(`no open tabs found in profile '${profile.name}' (${profile.dir})`);
  }
  return {
    bridge,
    profile,
    tabId: Number(chosen.tabId),
    session: chosen.ownedBySession || "",
    attached: Boolean(chosen.attached),
  };
}

async function cmdSnapshot(argv) {
  const opts = parseFlags(
    argv,
    [
      ...OPT_GROUPS.browser,
      ...OPT_GROUPS.profile,
      ...OPT_GROUPS.session,
      ...OPT_GROUPS.guard,
      "url",
      "interactive",
      "diff",
      "full",
      "depth",
      "maxChars",
      "json",
    ],
    {
      usage:
        "usage: pw-chrome snapshot [profile] [--session NAME | --tab ID|IDX | --tab-match STR] [--interactive] [--diff] [--full] [--depth N] [--max-chars N] [--expect-origin URL] [--expect-url PAT] [--json]",
    }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const target = await mintDirectCdpTarget(cfg, opts, {
    allowCreate: Boolean(opts.url),
    commandHint: "pw-chrome snapshot Work",
  });
  const { captureAriaSnapshot } = await import("./lib/cdp-tools.mjs");
  const res = await captureAriaSnapshot(target.cdpUrl, {
    interactive: opts.interactive,
    depth: opts.depth || 15,
    maxChars: opts.maxChars || 30000,
    diff: opts.diff,
    full: opts.full,
    cacheKey: target.cacheKey,
    stateDir: cfg.paths.stateDir,
    expectOrigin: opts.expectOrigin,
    expectUrl: opts.expectUrl,
  });
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ...res,
          tab_id: target.tabId,
          session: target.session,
          profile_dir: target.profile.dir,
          profile_name: target.profile.name,
        },
        null,
        2
      )
    );
    return;
  }
  process.stdout.write(res.text.endsWith("\n") ? res.text : `${res.text}\n`);
}

async function cmdText(argv) {
  const opts = parseFlags(
    argv,
    [
      ...OPT_GROUPS.browser,
      ...OPT_GROUPS.profile,
      ...OPT_GROUPS.session,
      ...OPT_GROUPS.guard,
      "url",
      "maxChars",
      "json",
    ],
    {
      usage:
        "usage: pw-chrome text [profile] [--session NAME | --tab ID|IDX | --tab-match STR] [--max-chars N] [--expect-origin URL] [--expect-url PAT] [--json]",
    }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const target = await mintDirectCdpTarget(cfg, opts, {
    allowCreate: Boolean(opts.url),
    commandHint: "pw-chrome text Work",
  });
  const { extractPageText } = await import("./lib/cdp-tools.mjs");
  const res = await extractPageText(target.cdpUrl, {
    maxChars: opts.maxChars || 30000,
    expectOrigin: opts.expectOrigin,
    expectUrl: opts.expectUrl,
  });
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ...res,
          tab_id: target.tabId,
          session: target.session,
          profile_dir: target.profile.dir,
          profile_name: target.profile.name,
        },
        null,
        2
      )
    );
    return;
  }
  const out = `URL: ${res.url}\nTitle: ${res.title}\n\n${res.text}`;
  process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
}

async function cmdScreenshot(argv) {
  const opts = parseFlags(
    argv,
    [
      ...OPT_GROUPS.browser,
      ...OPT_GROUPS.profile,
      ...OPT_GROUPS.session,
      ...OPT_GROUPS.guard,
      "url",
      "output",
      "jpeg",
      "format",
      "quality",
      "scale",
      "maxWidth",
      "region",
      "json",
    ],
    {
      usage:
        "usage: pw-chrome screenshot [profile] [--session NAME | --tab ID|IDX | --tab-match STR] [--output PATH] [--jpeg | --format png|jpeg|webp] [--quality N] [--scale F] [--max-width N] [--region x,y,w,h] [--expect-origin URL] [--expect-url PAT] [--json]",
    }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const target = await mintDirectCdpTarget(cfg, opts, {
    allowCreate: Boolean(opts.url),
    commandHint: "pw-chrome screenshot Work --jpeg --max-width 1024",
  });
  const format = opts.format || "png";
  const ext = format === "jpeg" ? "jpg" : format;
  const outputPath =
    opts.output ||
    (!opts.json ? path.join(cfg.paths.outputDir, `screenshot-${target.tabId}-${Date.now()}.${ext}`) : "");
  const { captureSmartScreenshot } = await import("./lib/cdp-tools.mjs");
  const res = await captureSmartScreenshot(target.cdpUrl, {
    format,
    quality: opts.quality || 80,
    scale: opts.scale,
    maxWidth: opts.maxWidth,
    region: opts.region || null,
    outputPath,
    expectOrigin: opts.expectOrigin,
    expectUrl: opts.expectUrl,
  });
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ...res,
          tab_id: target.tabId,
          session: target.session,
          profile_dir: target.profile.dir,
          profile_name: target.profile.name,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(
    `saved screenshot (${res.format}, ${res.bytes} bytes, scale=${res.scale}, viewport=${res.viewport?.width || 0}x${res.viewport?.height || 0}) -> ${res.path}`
  );
}

async function cmdConsole(argv) {
  const opts = parseFlags(
    argv,
    [
      ...OPT_GROUPS.browser,
      ...OPT_GROUPS.profile,
      "session",
      "sharedSession",
      "tab",
      "tabMatch",
      "onlyErrors",
      "pattern",
      "clear",
      "limit",
      "json",
    ],
    {
      usage:
        "usage: pw-chrome console [profile] [--session NAME | --tab ID|IDX | --tab-match STR] [--only-errors] [--pattern RE] [--clear] [--limit N] [--json]",
    }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const target = await resolveTelemetryTarget(cfg, opts, { commandHint: "pw-chrome console Work" });
  const res = await bridgeRpc(target.bridge, "POST", "/telemetry/console", {
    tabId: target.tabId,
    session: target.session,
    onlyErrors: opts.onlyErrors,
    pattern: opts.pattern,
    clear: opts.clear,
    limit: opts.limit || 100,
    enableCapture: true,
  });
  const isAttached = typeof res.attached === "boolean" ? res.attached : target.attached;
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ...res,
          profile_dir: target.profile.dir,
          profile_name: target.profile.name,
          attached: isAttached,
        },
        null,
        2
      )
    );
    return;
  }
  const entries = Array.isArray(res.entries) ? res.entries : [];
  if (entries.length === 0) {
    console.log(
      isAttached
        ? `(no console entries for tab=${res.tabId}; capture enabled)`
        : `(no console entries for tab=${res.tabId}; tab is not currently attached — run/attach a session or batch to capture live events)`
    );
    return;
  }
  for (const e of entries) {
    const loc = e.url ? ` (${e.url}${e.lineNumber ? `:${e.lineNumber}` : ""})` : "";
    console.log(`[${String(e.level || "log").toUpperCase()}] ${e.text}${loc}`);
  }
  if (res.truncated) {
    console.error(`(showing ${entries.length} of ${res.total} console entries)`);
  }
}

async function cmdNetwork(argv) {
  const opts = parseFlags(
    argv,
    [
      ...OPT_GROUPS.browser,
      ...OPT_GROUPS.profile,
      "session",
      "sharedSession",
      "tab",
      "tabMatch",
      "urlPattern",
      "statusMin",
      "failedOnly",
      "clear",
      "limit",
      "json",
    ],
    {
      usage:
        "usage: pw-chrome network [profile] [--session NAME | --tab ID|IDX | --tab-match STR] [--url-pattern RE] [--status-min N] [--failed-only] [--clear] [--limit N] [--json]",
    }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const target = await resolveTelemetryTarget(cfg, opts, { commandHint: "pw-chrome network Work" });
  const res = await bridgeRpc(target.bridge, "POST", "/telemetry/network", {
    tabId: target.tabId,
    session: target.session,
    urlPattern: opts.urlPattern,
    statusMin: opts.statusMin,
    failedOnly: opts.failedOnly,
    clear: opts.clear,
    limit: opts.limit || 100,
    enableCapture: true,
  });
  const isAttached = typeof res.attached === "boolean" ? res.attached : target.attached;
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ...res,
          profile_dir: target.profile.dir,
          profile_name: target.profile.name,
          attached: isAttached,
        },
        null,
        2
      )
    );
    return;
  }
  const entries = Array.isArray(res.entries) ? res.entries : [];
  if (entries.length === 0) {
    console.log(
      isAttached
        ? `(no network entries for tab=${res.tabId}; capture enabled)`
        : `(no network entries for tab=${res.tabId}; tab is not currently attached — run/attach a session or batch to capture live events)`
    );
    return;
  }
  const rows = [
    ["STATUS", "METHOD", "TYPE", "URL"],
    ...entries.map((e) => [
      e.failed ? `ERR(${e.errorText || "failed"})` : e.status != null ? String(e.status) : "pending",
      String(e.method || "GET"),
      String(e.resourceType || "-"),
      String(e.url || ""),
    ]),
  ];
  console.log(formatTable(rows));
  if (res.truncated) {
    console.error(`(showing ${entries.length} of ${res.total} network entries)`);
  }
}

function makeBatchTelemetryFetcher(target) {
  return async (kind, params = {}) => {
    if (kind === "network") {
      const statusMinRaw = params.statusMin ?? params.status_min;
      return await bridgeRpc(target.bridge, "POST", "/telemetry/network", {
        tabId: target.tabId,
        session: target.session,
        urlPattern: String(params.urlPattern ?? params.url_pattern ?? ""),
        statusMin: statusMinRaw !== undefined && statusMinRaw !== null && statusMinRaw !== "" ? Number(statusMinRaw) : null,
        failedOnly: Boolean(params.failedOnly ?? params.failed_only),
        clear: Boolean(params.clear),
        limit: Number(params.limit) > 0 ? Number(params.limit) : 100,
        enableCapture: true,
      });
    }
    return await bridgeRpc(target.bridge, "POST", "/telemetry/console", {
      tabId: target.tabId,
      session: target.session,
      onlyErrors: Boolean(params.onlyErrors ?? params.only_errors),
      pattern: String(params.pattern || ""),
      clear: Boolean(params.clear),
      limit: Number(params.limit) > 0 ? Number(params.limit) : 100,
      enableCapture: true,
    });
  };
}

async function cmdBatch(argv) {
  const opts = parseFlags(
    argv,
    [
      ...OPT_GROUPS.browser,
      ...OPT_GROUPS.profile,
      ...OPT_GROUPS.session,
      ...OPT_GROUPS.guard,
      "url",
      "steps",
      "file",
      "json",
    ],
    {
      usage:
        "usage: pw-chrome batch [profile] [--session NAME | --tab ID|IDX | --tab-match STR] (--steps JSON | --file PATH) [--expect-origin URL] [--expect-url PAT] [--json]",
    }
  );
  if (opts.help) return;
  if (opts.steps && opts.file) die("cannot combine --steps and --file");
  if (!opts.steps && !opts.file) die("batch requires --steps JSON or --file PATH");

  let rawJson = opts.steps;
  if (opts.file) {
    try {
      rawJson = fs.readFileSync(opts.file, "utf8");
    } catch (err) {
      die(`cannot read batch file ${opts.file}: ${err.message}`);
    }
  }
  let steps;
  try {
    steps = JSON.parse(rawJson);
  } catch (err) {
    die(`invalid JSON in batch steps: ${err.message}`);
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    die("batch steps must be a non-empty JSON array");
  }

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const target = await mintDirectCdpTarget(cfg, opts, {
    allowCreate: Boolean(opts.session || opts.url || opts.resume),
    commandHint: "pw-chrome batch Work --steps '[{\"op\":\"snapshot\"}]'",
  });
  const telemetryFetcher = makeBatchTelemetryFetcher(target);
  const { runCdpBatch } = await import("./lib/cdp-tools.mjs");
  const res = await runCdpBatch(target.cdpUrl, {
    steps,
    expectOrigin: opts.expectOrigin,
    expectUrl: opts.expectUrl,
    domainPolicy: target.domainPolicy,
    stateDir: cfg.paths.stateDir,
    cacheKey: target.cacheKey,
    telemetryFetcher,
  });
  if (!res.ok) process.exitCode = 1;
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ...res,
          tab_id: target.tabId,
          session: target.session,
          profile_dir: target.profile.dir,
          profile_name: target.profile.name,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(`batch: ${res.completed}/${res.total} steps ${res.ok ? "ok" : "failed"} (${res.url || ""})`);
  for (const s of res.steps || []) {
    const status = s.ok === false ? `FAIL: ${s.error || "error"}` : "ok";
    console.log(`  [${s.index}] ${s.op}: ${status}`);
    if (s.text && (s.op === "snapshot" || s.op === "text")) {
      console.log(s.text);
    }
  }
  if (!res.ok && res.error) {
    console.error(`pw-chrome: batch stopped: ${res.error}`);
  }
}

function mcpNormalizeOpts(args = {}, defaults = {}) {
  const allowProtected =
    args.allowProtected !== undefined
      ? Boolean(args.allowProtected)
      : args.allow_protected !== undefined
        ? Boolean(args.allow_protected)
        : Boolean(defaults.allowProtected);
  let explicitMode = "";
  if (args.mode !== undefined && args.mode !== null && String(args.mode).trim() !== "") {
    const rawMode = String(args.mode).trim().toLowerCase();
    if (!["temp-group", "keep-open", "existing-tab"].includes(rawMode)) {
      die(`invalid mode '${args.mode}' (expected: temp-group, keep-open, existing-tab)`);
    }
    explicitMode = rawMode;
  }
  const foreground = args.foreground === true || args.focus === true;
  const handoff = args.handoff === true;
  const background =
    handoff || foreground
      ? false
      : args.background !== undefined
        ? Boolean(args.background)
        : null;
  let keepOpen =
    handoff
      ? true
      : args.keepOpen !== undefined
        ? Boolean(args.keepOpen)
        : args.keep_open !== undefined
          ? Boolean(args.keep_open)
          : args.closeOnStop === true || args.close_on_stop === true
            ? false
            : null;
  if (keepOpen === null) {
    if (explicitMode === "keep-open") keepOpen = true;
    else if (explicitMode === "temp-group") keepOpen = false;
  }
  const ttlRaw = args.ttl ?? args.ttlMs ?? args.ttl_ms;
  const idleTimeoutMs =
    ttlRaw !== undefined && ttlRaw !== null && ttlRaw !== "" ? parseDurationOpt(ttlRaw, "ttl") : null;
  const labelRaw = args.label;
  const hasExplicitLabel = typeof labelRaw === "string";
  const followPopupsRaw = args.followPopups ?? args.follow_popups;
  return {
    browser: String(args.browser || defaults.browser || ""),
    userDataDir: String(args.userDataDir || args.user_data_dir || defaults.userDataDir || ""),
    profileFlag: String(args.profile || ""),
    positionals: [],
    allowProtected,
    allowLaunch: args.noLaunch === true || args.no_launch === true || args.allowLaunch === false ? false : true,
    sharedSession: Boolean(args.sharedSession ?? args.shared_session),
    session: String(args.session || ""),
    explicitMode,
    color: args.color ? parseColorOpt(args.color) : "",
    label: hasExplicitLabel ? labelRaw.trim() : "",
    hasExplicitLabel,
    handoff,
    background,
    keepOpen,
    noTabGroup: Boolean(args.noTabGroup ?? args.no_tab_group),
    allowBrowserStateMutation:
      args.allowBrowserStateMutation !== undefined
        ? Boolean(args.allowBrowserStateMutation)
        : args.allow_browser_state_mutation !== undefined
          ? Boolean(args.allow_browser_state_mutation)
          : null,
    followPopups: followPopupsRaw !== undefined && followPopupsRaw !== null ? Boolean(followPopupsRaw) : null,
    denyDomains: normalizeDomainRuleList(args.denyDomains ?? args.deniedDomains ?? args.deny_domains ?? args.denied_domains),
    allowDomains: normalizeDomainRuleList(args.allowDomains ?? args.allowedDomains ?? args.allow_domains ?? args.allowed_domains),
    expectOrigin: String(args.expectOrigin ?? args.expect_origin ?? "").trim(),
    expectUrl: String(args.expectUrl ?? args.expect_url ?? "").trim(),
    resume: Boolean(args.resume),
    idleTimeoutMs,
    tab: args.tab !== undefined && args.tab !== null ? String(args.tab) : args.tabId !== undefined && args.tabId !== null ? String(args.tabId) : "",
    tabMatch: String(args.tabMatch ?? args.tab_match ?? ""),
    url: String(args.url || ""),
  };
}

export function createMcpToolsImpl(defaults = {}) {
  const cfgFor = (args = {}) =>
    loadConfig({
      browserOverride: args.browser || defaults.browser || "",
      userDataDirOverride: args.userDataDir || args.user_data_dir || defaults.userDataDir || "",
    });

  return {
    async profiles(args = {}) {
      const cfg = cfgFor(args);
      const profiles = readChromeProfiles(cfg);
      const liveBridges = await listLiveBridges(cfg.paths.stateDir, bridgeFilterOpts(cfg));
      const openNames = new Set(
        (listOpenSessions(cfg).browsers || []).filter((b) => b.status === "open").map((b) => b.name)
      );
      return {
        ok: true,
        browser: cfg.browser,
        profiles: buildProfileSummaries(cfg, profiles, liveBridges, {
          sharedSession: Boolean(args.sharedSession ?? args.shared_session),
          openNames,
        }),
      };
    },

    async tabs(args = {}) {
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      const profile = await resolveTargetProfile(opts.profileFlag, cfg, {
        allowProtected: opts.allowProtected,
        commandHint: "pw_chrome_tabs",
      });
      const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
      const qs = new URLSearchParams();
      if (args.match) qs.set("match", String(args.match));
      if (args.url) qs.set("url", String(args.url));
      if (args.title) qs.set("title", String(args.title));
      if (args.context) qs.set("context", String(args.context));
      if (args.group) qs.set("group", String(args.group));
      if (Number(args.limit) > 0) qs.set("limit", String(Number(args.limit)));
      if (args.fullUrls || args.full_urls || args.keepQuery || args.keep_query) qs.set("keepQuery", "1");
      return await bridgeRpc(bridge, "GET", `/tabs?${qs.toString()}`);
    },

    async open(args = {}) {
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      if (opts.tab || opts.tabMatch || opts.resume || opts.explicitMode === "existing-tab") {
        const target = await mintDirectCdpTarget(cfg, opts, {
          allowCreate: opts.explicitMode !== "existing-tab",
          commandHint: "pw_chrome_open",
        });
        return {
          ok: true,
          profile_dir: target.profile.dir,
          profile_name: target.profile.name,
          session: target.session,
          tab_id: target.tabId,
          mode: target.mode,
          created: target.created,
          resumed: target.resumed,
          target: target.target,
        };
      }

      const profile = await resolveTargetProfile(opts.profileFlag, cfg, {
        allowProtected: opts.allowProtected,
        commandHint: "pw_chrome_open",
      });
      const intent = buildSessionIntent(cfg, profile, opts);
      const requestedUrl = opts.url || "about:blank";
      if ((intent.expectOrigin || intent.expectUrl) && opts.url) {
        const check = checkExpectedTarget(requestedUrl, {
          expectOrigin: intent.expectOrigin,
          expectUrl: intent.expectUrl,
        });
        if (!check.ok) die(`TARGET_MISMATCH: ${check.reason}`);
      }

      const wantsSession = Boolean(
        opts.session ||
          opts.explicitMode ||
          opts.handoff ||
          opts.hasExplicitLabel ||
          opts.idleTimeoutMs !== null ||
          opts.keepOpen !== null
      );
      if (wantsSession) {
        const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
        const candidateSession =
          intent.explicitSession || defaultSessionName(profile, { sharedSession: intent.sharedSession });
        const liveRec = await fetchLiveSessionRecord(bridge, candidateSession);
        if (liveRec && opts.url) {
          if (isProtectedTabMode(liveRec.mode)) {
            die(`refusing to create tab under existing-tab session '${candidateSession}'`);
          }
          const nextCloseOnDisconnect =
            opts.handoff || opts.keepOpen !== null
              ? intent.closeOnDisconnect
              : typeof liveRec.closeOnDisconnect === "boolean"
                ? liveRec.closeOnDisconnect
                : intent.closeOnDisconnect;
          const nextBackground =
            opts.handoff || opts.background !== null
              ? intent.background
              : typeof liveRec.background === "boolean"
                ? liveRec.background
                : intent.background;
          const body = {
            url: requestedUrl,
            active: nextBackground === false,
            session: candidateSession,
            mode: normalizeSessionMode(
              opts.handoff || opts.keepOpen !== null ? intent.mode : liveRec.mode,
              intent.mode
            ),
            closeOnDisconnect: nextCloseOnDisconnect,
            background: nextBackground,
            color: liveRec.color || intent.color,
            tabGroup: typeof liveRec.tabGroup === "boolean" ? liveRec.tabGroup : intent.tabGroup,
          };
          if (opts.hasExplicitLabel) body.label = opts.label;
          if (opts.idleTimeoutMs !== null) body.ttlMs = opts.idleTimeoutMs;
          if (hasDomainPolicy(intent.domainPolicy)) body.domainPolicy = intent.domainPolicy;
          const res = await bridgeRpc(bridge, "POST", "/new", body);
          if (intent.hasExplicitPolicyChange) {
            await syncLiveSessionPolicy(bridge, candidateSession, intent.livePolicyPatch).catch(() => {});
          }
          return {
            ok: true,
            profile_dir: profile.dir,
            profile_name: profile.name,
            session: candidateSession,
            tab_id: res.tabId,
            mode: res.mode || body.mode,
            url: res.url,
            group_id: res.groupId ?? null,
            created: true,
          };
        }
        const target = await mintDirectCdpTarget(
          cfg,
          { ...opts, session: candidateSession },
          { allowCreate: true, commandHint: "pw_chrome_open" }
        );
        return {
          ok: true,
          profile_dir: target.profile.dir,
          profile_name: target.profile.name,
          session: target.session,
          tab_id: target.tabId,
          mode: target.mode,
          created: target.created,
          resumed: target.resumed,
          target: target.target,
        };
      }

      const bridge = await ensureProfileBridge(cfg, profile, { allowLaunch: opts.allowLaunch });
      const body = {
        url: requestedUrl,
        active: intent.background === false,
        session: "",
        color: intent.color,
        tabGroup: intent.tabGroup,
      };
      if (hasDomainPolicy(intent.domainPolicy)) body.domainPolicy = intent.domainPolicy;
      const res = await bridgeRpc(bridge, "POST", "/new", body);
      return {
        ok: true,
        profile_dir: profile.dir,
        profile_name: profile.name,
        tab_id: res.tabId,
        url: res.url,
        group_id: res.groupId ?? null,
        created: true,
      };
    },

    async snapshot(args = {}) {
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      const target = await mintDirectCdpTarget(cfg, opts, {
        allowCreate: Boolean(opts.url),
        commandHint: "pw_chrome_snapshot",
      });
      const { captureAriaSnapshot } = await import("./lib/cdp-tools.mjs");
      const res = await captureAriaSnapshot(target.cdpUrl, {
        interactive: Boolean(args.interactive),
        depth: Number(args.depth) > 0 ? Number(args.depth) : 15,
        maxChars: Number(args.maxChars ?? args.max_chars) > 0 ? Number(args.maxChars ?? args.max_chars) : 30000,
        diff: Boolean(args.diff),
        full: Boolean(args.full),
        cacheKey: target.cacheKey,
        stateDir: cfg.paths.stateDir,
        expectOrigin: opts.expectOrigin,
        expectUrl: opts.expectUrl,
      });
      return {
        ...res,
        tab_id: target.tabId,
        session: target.session,
        profile_dir: target.profile.dir,
        profile_name: target.profile.name,
      };
    },

    async text(args = {}) {
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      const target = await mintDirectCdpTarget(cfg, opts, {
        allowCreate: Boolean(opts.url),
        commandHint: "pw_chrome_text",
      });
      const { extractPageText } = await import("./lib/cdp-tools.mjs");
      const res = await extractPageText(target.cdpUrl, {
        maxChars: Number(args.maxChars ?? args.max_chars) > 0 ? Number(args.maxChars ?? args.max_chars) : 30000,
        expectOrigin: opts.expectOrigin,
        expectUrl: opts.expectUrl,
      });
      return {
        ...res,
        tab_id: target.tabId,
        session: target.session,
        profile_dir: target.profile.dir,
        profile_name: target.profile.name,
      };
    },

    async screenshot(args = {}) {
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      const target = await mintDirectCdpTarget(cfg, opts, {
        allowCreate: Boolean(opts.url),
        commandHint: "pw_chrome_screenshot",
      });
      const format = args.jpeg ? "jpeg" : args.format ? parseScreenshotFormat(args.format) : "png";
      const outputRaw = args.outputPath ?? args.output_path ?? args.output ?? "";
      const { captureSmartScreenshot } = await import("./lib/cdp-tools.mjs");
      const res = await captureSmartScreenshot(target.cdpUrl, {
        format,
        quality: Number(args.quality) > 0 ? Number(args.quality) : 80,
        scale: args.scale !== undefined && args.scale !== null ? Number(args.scale) : null,
        maxWidth:
          args.maxWidth !== undefined && args.maxWidth !== null
            ? Number(args.maxWidth)
            : args.max_width !== undefined && args.max_width !== null
              ? Number(args.max_width)
              : null,
        region: args.region || null,
        outputPath: outputRaw ? expandTilde(String(outputRaw)) : "",
        expectOrigin: opts.expectOrigin,
        expectUrl: opts.expectUrl,
      });
      return {
        ...res,
        tab_id: target.tabId,
        session: target.session,
        profile_dir: target.profile.dir,
        profile_name: target.profile.name,
      };
    },

    async batch(args = {}) {
      if (!Array.isArray(args.steps) || args.steps.length === 0) {
        die("batch requires a non-empty 'steps' array");
      }
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      const target = await mintDirectCdpTarget(cfg, opts, {
        allowCreate: Boolean(opts.session || opts.url || opts.resume),
        commandHint: "pw_chrome_batch",
      });
      const telemetryFetcher = makeBatchTelemetryFetcher(target);
      const { runCdpBatch } = await import("./lib/cdp-tools.mjs");
      const res = await runCdpBatch(target.cdpUrl, {
        steps: args.steps,
        expectOrigin: opts.expectOrigin,
        expectUrl: opts.expectUrl,
        domainPolicy: target.domainPolicy,
        stateDir: cfg.paths.stateDir,
        cacheKey: target.cacheKey,
        telemetryFetcher,
      });
      return {
        ...res,
        tab_id: target.tabId,
        session: target.session,
        profile_dir: target.profile.dir,
        profile_name: target.profile.name,
      };
    },

    async console(args = {}) {
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      const target = await resolveTelemetryTarget(cfg, opts, { commandHint: "pw_chrome_console" });
      return await bridgeRpc(target.bridge, "POST", "/telemetry/console", {
        tabId: target.tabId,
        session: target.session,
        onlyErrors: Boolean(args.onlyErrors ?? args.only_errors),
        pattern: String(args.pattern || ""),
        clear: Boolean(args.clear),
        limit: Number(args.limit) > 0 ? Number(args.limit) : 100,
        enableCapture: true,
      });
    },

    async network(args = {}) {
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      const target = await resolveTelemetryTarget(cfg, opts, { commandHint: "pw_chrome_network" });
      const statusMinRaw = args.statusMin ?? args.status_min;
      return await bridgeRpc(target.bridge, "POST", "/telemetry/network", {
        tabId: target.tabId,
        session: target.session,
        urlPattern: String(args.urlPattern ?? args.url_pattern ?? ""),
        statusMin: statusMinRaw !== undefined && statusMinRaw !== null ? Number(statusMinRaw) : null,
        failedOnly: Boolean(args.failedOnly ?? args.failed_only),
        clear: Boolean(args.clear),
        limit: Number(args.limit) > 0 ? Number(args.limit) : 100,
        enableCapture: true,
      });
    },

    async sessionControl(args = {}) {
      const cfg = cfgFor(args);
      const opts = mcpNormalizeOpts(args, defaults);
      const action = String(args.action || "list").trim().toLowerCase();
      if (action === "list") {
        let profile = null;
        if (opts.profileFlag) {
          profile = await resolveTargetProfile(opts.profileFlag, cfg, {
            allowProtected: opts.allowProtected,
            commandHint: "pw_chrome_session_control",
          });
        }
        const entries = await listAllLiveSessions(cfg, { profile });
        return {
          ok: true,
          count: entries.length,
          sessions: entries.map(({ bridge, session: s }) => ({
            profile_dir: bridge.profileDir || "",
            profile_name: bridge.profileName || bridge.profileDir || "",
            ...s,
          })),
        };
      }

      const requireLive = ["handoff", "keep", "extend", "policy", "set-policy", "set_policy"].includes(action);
      const { profile, session, bridge, found } = await resolveSessionTarget(cfg, opts, {
        commandHint: "pw_chrome_session_control",
        requireLive,
      });

      if (action === "handoff") {
        const payload = { session, closeOnDisconnect: false, background: false, focus: true };
        if (opts.hasExplicitLabel) payload.label = opts.label;
        if (opts.idleTimeoutMs !== null) payload.ttlMs = opts.idleTimeoutMs;
        const res = await bridgeRpc(bridge, "POST", "/session-policy", payload);
        return {
          ok: true,
          action,
          session,
          focused: res?.focused !== undefined ? Boolean(res.focused) : res?.focusedTabId != null,
          focused_tab_id: res?.focusedTabId ?? null,
          profile_dir: bridge.profileDir || profile?.dir || "",
        };
      }
      if (action === "keep") {
        const payload = { session };
        if (opts.idleTimeoutMs !== null) payload.ttlMs = opts.idleTimeoutMs;
        return await bridgeRpc(bridge, "POST", "/session-keep", payload);
      }
      if (action === "extend") {
        const byRaw = args.by ?? args.deltaMs ?? args.delta_ms ?? args.ttl ?? args.ttlMs ?? args.ttl_ms;
        const deltaMs = byRaw !== undefined && byRaw !== null && byRaw !== "" ? parseDurationOpt(byRaw, "by") : DEFAULT_EXTEND_BY_MS;
        if (deltaMs <= 0) die("extend duration must be greater than 0");
        return await bridgeRpc(bridge, "POST", "/session-extend", { session, deltaMs });
      }
      if (action === "policy" || action === "set-policy" || action === "set_policy") {
        const patch = buildLivePolicyPatch(opts, { isExisting: isProtectedTabMode(found?.session?.mode) });
        if (!patch) die("set-policy action requires at least one policy field (keepOpen, background, focus, label, ttl, followPopups)");
        return await syncLiveSessionPolicy(bridge, session, patch);
      }
      if (action === "deliverable" || action === "detach" || action === "close") {
        const deliverable = action === "deliverable" || Boolean(args.deliverable);
        const explicitClose = action === "close" || Boolean(args.closeTabs ?? args.close_tabs) || opts.keepOpen === false;
        const explicitKeep = opts.keepOpen === true;
        const cwd = resolveSessionCwd(cfg, session, found?.session || null);
        const res = await teardownSession(cfg, {
          bridge,
          session,
          liveRec: found?.session || null,
          explicitClose,
          explicitKeep,
          deliverable,
          cwd,
          inherit: false,
          requireCli: false,
        });
        return { ok: true, action, session, ...res };
      }
      die(`unknown session_control action: ${action} (expected: list, handoff, keep, extend, set-policy, detach, deliverable, close)`);
    },
  };
}

async function cmdMcp(argv) {
  const opts = parseFlags(argv, [...OPT_GROUPS.browser, "allowProtected"], {
    usage: "usage: pw-chrome mcp [--browser CH] [--user-data-dir DIR] [--allow-protected]",
  });
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const bridgeSt = bridgeInstallStatus({ browser: cfg.browser, dataDir: cfg.paths.dataDir });
  const version = resolveExpectedExtVersion(bridgeSt) || "0.5.0";
  const { runStdioMcpServer } = await import("./lib/mcp-server.mjs");
  await runStdioMcpServer({
    version,
    toolsImpl: createMcpToolsImpl({
      browser: opts.browser,
      userDataDir: opts.userDataDir,
      allowProtected: opts.allowProtected,
    }),
  });
}

async function cmdSessions(argv) {
  const opts = parseFlags(argv, [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, "json"], {
    usage: "usage: pw-chrome sessions [profile] [--json]",
  });
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  let profile = null;
  const query = opts.profileFlag || opts.positionals[0];
  if (query) {
    profile = await resolveTargetProfile(query, cfg, {
      allowProtected: opts.allowProtected,
      commandHint: "pw-chrome sessions Work",
    });
  }
  const entries = await listAllLiveSessions(cfg, { profile });
  const now = Date.now();
  const items = entries.map(({ bridge, session: s }) => ({
    profile_dir: bridge.profileDir || "",
    profile_name: bridge.profileName || bridge.profileDir || "",
    ...s,
    remaining_ms: Number.isFinite(s.expiresAt) && s.expiresAt > 0 ? Math.max(0, s.expiresAt - now) : null,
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

function resolveSessionCwd(cfg, session, liveRec = null) {
  if (liveRec?.cwd && fs.existsSync(liveRec.cwd)) {
    return liveRec.cwd;
  }
  if (findInPath(cfg.paths.pwCliBin)) {
    const current = listOpenSessions(cfg, { cwd: process.cwd() });
    if ((current.browsers || []).some((b) => b.name === session && b.status === "open")) {
      return process.cwd();
    }
    const all = listOpenSessions(cfg, { all: true });
    const servers = Array.isArray(all.servers) ? all.servers : [];
    const matchedServer = servers.find(
      (s) => s.title === session && s.workspaceDir && fs.existsSync(s.workspaceDir)
    );
    if (matchedServer) return matchedServer.workspaceDir;
  }
  return process.cwd();
}

function classifyManagedPlaywrightSession(sessionName, { allowedLiveNames, protectedLiveNames, allowedBases, protectedBases, allowProtected }) {
  if (!allowProtected && protectedLiveNames.has(sessionName)) {
    return { managed: true, protected: true };
  }
  if (allowedLiveNames.has(sessionName)) {
    return { managed: true, protected: false };
  }
  const tabMatch = /^bridge-tab-(.+)-(\d+)(?:-[0-9a-f]{6})?$/.exec(sessionName);
  if (tabMatch) {
    const base = tabMatch[1];
    if (!allowProtected && protectedBases.has(base)) {
      return { managed: true, protected: true };
    }
    return { managed: true, protected: false };
  }
  const convMatch = /^(.+)-[0-9a-f]{6}$/.exec(sessionName);
  if (convMatch) {
    const base = convMatch[1];
    if (!allowProtected && protectedBases.has(base)) {
      return { managed: true, protected: true };
    }
    if (allowedBases.has(base)) {
      return { managed: true, protected: false };
    }
  }
  return { managed: false, protected: false };
}

async function resolveSessionTarget(cfg, opts, { commandHint, requireLive = false } = {}) {
  let profile = null;
  let session = opts.session;
  const target = opts.profileFlag || opts.positionals[0];
  if (target) {
    const profiles = readChromeProfiles(cfg);
    profile = resolveProfile(target, cfg, profiles);
    assertProfileAllowed(profile, cfg, opts.allowProtected);
  }
  if (!session) {
    if (!profile) {
      profile = await resolveTargetProfile("", cfg, {
        allowProtected: opts.allowProtected,
        commandHint,
      });
    }
    session = defaultSessionName(profile, { sharedSession: opts.sharedSession });
  }

  const liveEntries = await listAllLiveSessions(cfg, { profile });
  const found = liveEntries.find((e) => e.session.session === session) || null;
  if (!profile && found?.bridge?.profileDir) {
    assertProfileAllowed(
      { dir: found.bridge.profileDir, name: found.bridge.profileName || found.bridge.profileDir },
      cfg,
      opts.allowProtected
    );
  }
  const bridge =
    found?.bridge ||
    (profile ? await findBridgeForProfile(cfg.paths.stateDir, profile, bridgeFilterOpts(cfg)) : null);

  if (requireLive) {
    if (!bridge) {
      if (profile) {
        die(`no online bridge found for profile '${profile.name}' (${profile.dir})`);
      }
      die(`no online bridge found for session '${session}'`);
    }
    if (!found) {
      die(`live session '${session}' not found (run 'pw-chrome sessions' to list active sessions)`);
    }
  }
  return { profile, session, bridge, found };
}

async function cmdHandoff(argv) {
  if (argv.length === 0) die("usage: pw-chrome handoff <profile|@default> [--session NAME] [--label TEXT] [--ttl DUR] [--json]");
  const opts = parseFlags(
    argv,
    [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, "session", "sharedSession", "label", "ttl", "json"],
    { usage: "usage: pw-chrome handoff <profile|@default> [--session NAME] [--label TEXT] [--ttl DUR] [--json]" }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const { profile, session, bridge, found } = await resolveSessionTarget(cfg, opts, {
    commandHint: "pw-chrome handoff Work --session NAME",
    requireLive: true,
  });

  const payload = {
    session,
    closeOnDisconnect: false,
    background: false,
    focus: true,
  };
  if (opts.hasExplicitLabel) payload.label = opts.label;
  if (opts.idleTimeoutMs !== null) payload.ttlMs = opts.idleTimeoutMs;

  const res = await bridgeRpc(bridge, "POST", "/session-policy", payload);
  const liveRec = res?.session || (await fetchLiveSessionRecord(bridge, session)) || found.session;
  const mode = normalizeSessionMode(
    liveRec?.mode,
    isProtectedTabMode(found.session?.mode) ? "existing-tab" : "keep-open"
  );

  if (opts.json) {
    const focused = res?.focused !== undefined ? Boolean(res.focused) : res?.focusedTabId != null;
    console.log(
      JSON.stringify(
        {
          ok: true,
          session,
          mode,
          profile_dir: bridge.profileDir || profile?.dir || "",
          profile_name: bridge.profileName || profile?.name || "",
          focused,
          focused_tab_id: res?.focusedTabId ?? null,
          label: liveRec?.label || "",
          ttl_ms: liveRec?.ttlMs ?? null,
          expires_at: liveRec?.expiresAt ?? null,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(
    `handed off session '${session}' -> ${mode} & foreground${liveRec?.label ? ` (${liveRec.label})` : ""}`
  );
}

async function cmdKeep(argv) {
  if (argv.length === 0) die("usage: pw-chrome keep <profile|@default> [--session NAME] [--ttl DUR] [--json]");
  const opts = parseFlags(
    argv,
    [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, "session", "sharedSession", "ttl", "json"],
    { usage: "usage: pw-chrome keep <profile|@default> [--session NAME] [--ttl DUR] [--json]" }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const { profile, session, bridge, found } = await resolveSessionTarget(cfg, opts, {
    commandHint: "pw-chrome keep Work --session NAME",
    requireLive: true,
  });

  const payload = { session };
  if (opts.idleTimeoutMs !== null) payload.ttlMs = opts.idleTimeoutMs;
  const res = await bridgeRpc(bridge, "POST", "/session-keep", payload);
  const liveRec = res?.session || found.session;
  const mode = normalizeSessionMode(liveRec?.mode, "keep-open");

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          session,
          mode,
          profile_dir: bridge.profileDir || profile?.dir || "",
          profile_name: bridge.profileName || profile?.name || "",
          ttl_ms: liveRec?.ttlMs ?? null,
          expires_at: liveRec?.expiresAt ?? null,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(
    `keeping session '${session}' open (mode=${mode}${liveRec?.ttlMs ? `, ttl=${formatDurationShort(liveRec.ttlMs)}` : ""})`
  );
}

async function cmdExtend(argv) {
  if (argv.length === 0) die("usage: pw-chrome extend <profile|@default> [--session NAME] [--by DUR] [--json]");
  const opts = parseFlags(
    argv,
    [...OPT_GROUPS.browser, ...OPT_GROUPS.profile, "session", "sharedSession", "by", "json"],
    { usage: "usage: pw-chrome extend <profile|@default> [--session NAME] [--by DUR] [--json]" }
  );
  if (opts.help) return;
  const deltaMs = opts.extendByMs !== null ? opts.extendByMs : DEFAULT_EXTEND_BY_MS;
  if (deltaMs <= 0) die("--by duration must be greater than 0");

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const { profile, session, bridge, found } = await resolveSessionTarget(cfg, opts, {
    commandHint: "pw-chrome extend Work --session NAME --by 15m",
    requireLive: true,
  });

  const res = await bridgeRpc(bridge, "POST", "/session-extend", { session, deltaMs });
  const liveRec = res?.session || found.session;
  const mode = normalizeSessionMode(liveRec?.mode, found.session?.mode || "temp-group");

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          session,
          mode,
          delta_ms: deltaMs,
          profile_dir: bridge.profileDir || profile?.dir || "",
          profile_name: bridge.profileName || profile?.name || "",
          expires_at: liveRec?.expiresAt ?? null,
          user_extended_until: liveRec?.userExtendedUntil ?? null,
        },
        null,
        2
      )
    );
    return;
  }
  const rem =
    Number.isFinite(liveRec?.expiresAt) && liveRec.expiresAt > Date.now()
      ? ` (expires in ${formatDurationShort(liveRec.expiresAt - Date.now())})`
      : "";
  console.log(`extended session '${session}' by ${formatDurationShort(deltaMs)}${rem}`);
}

async function cmdDetach(argv) {
  if (argv.length === 0) {
    die("usage: pw-chrome detach <profile|@default> [--session NAME] [--close-tabs | --keep-open | --deliverable]");
  }
  const opts = parseFlags(
    argv,
    [
      ...OPT_GROUPS.browser,
      ...OPT_GROUPS.profile,
      "session",
      "sharedSession",
      "closeTabs",
      "keepOpen",
      "closeOnStop",
      "deliverable",
    ],
    {
      usage:
        "usage: pw-chrome detach <profile|@default> [--session NAME] [--close-tabs | --keep-open | --deliverable]",
    }
  );
  if (opts.help) return;
  const explicitClose = opts.closeTabs || opts.keepOpen === false;
  if (opts.deliverable && explicitClose) {
    die("cannot combine --deliverable with --close-tabs / --close-on-stop");
  }

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const { session, bridge: liveBridge, found } = await resolveSessionTarget(cfg, opts, {
    commandHint: "pw-chrome detach Work --session NAME",
    requireLive: false,
  });

  const explicitKeep = opts.keepOpen === true;
  const cwd = resolveSessionCwd(cfg, session, found?.session || null);
  const res = await teardownSession(cfg, {
    bridge: liveBridge,
    session,
    liveRec: found?.session || null,
    explicitClose,
    explicitKeep,
    deliverable: opts.deliverable,
    cwd,
    inherit: true,
    requireCli: true,
  });
  process.exitCode = res.status;
}

async function cmdCleanup(argv) {
  const opts = parseFlags(
    argv,
    [...OPT_GROUPS.browser, "allowProtected", "conversation", "all", "closeTabs", "keepTabs", "keepOpen"],
    {
      usage:
        "usage: pw-chrome cleanup [--conversation ID] [--all] [--close-tabs | --keep-tabs] [--allow-protected] [--browser CH] [--user-data-dir DIR]",
    }
  );
  if (opts.help) return;
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });

  const targetConv = opts.all ? "" : opts.conversation || conversationRawId();
  if (!opts.all && !targetConv) die("no active conversation ID; pass --conversation ID or --all");

  const explicitClose = opts.closeTabs;
  const explicitKeep = opts.keepTabs || opts.keepOpen === true;

  const profiles = tryReadChromeProfiles(cfg);
  const liveEntries = await listAllLiveSessions(cfg);
  const matched = opts.all
    ? liveEntries
    : liveEntries.filter((e) => e.session.conversationId && e.session.conversationId === targetConv);

  const allowedLiveNames = new Set();
  const protectedLiveNames = new Set();
  const liveCwdBySession = new Map();

  for (const { bridge, session: rec } of liveEntries) {
    if (rec.cwd && fs.existsSync(rec.cwd)) {
      liveCwdBySession.set(rec.session, rec.cwd);
    }
    if (!opts.allowProtected && isBridgeProtected(bridge, cfg, profiles)) {
      protectedLiveNames.add(rec.session);
    } else {
      allowedLiveNames.add(rec.session);
    }
  }

  for (const { bridge, session: rec } of matched) {
    if (!opts.allowProtected && isBridgeProtected(bridge, cfg, profiles)) {
      const profLabel = bridge.profileName || bridge.profileDir || "protected";
      console.error(
        `pw-chrome: skipping protected profile '${profLabel}' session '${rec.session}' (pass --allow-protected to include)`
      );
      continue;
    }
    const cwd = resolveSessionCwd(cfg, rec.session, rec);
    const res = await teardownSession(cfg, {
      bridge,
      session: rec.session,
      liveRec: rec,
      explicitClose,
      explicitKeep,
      cwd,
      inherit: false,
      requireCli: false,
      strictProtectedClose: false,
    });
    console.error(
      res.shouldClose
        ? `pw-chrome: closed tabs and detached '${rec.session}'`
        : res.deferred
          ? `pw-chrome: detached '${rec.session}' (keeping extended TTL tabs)`
          : `pw-chrome: detached '${rec.session}' (keeping tabs open)`
    );
  }

  if (opts.all) {
    const hasPwCli = Boolean(findInPath(cfg.paths.pwCliBin));
    if (hasPwCli) {
      const protectedBases = new Set(
        profiles.filter((p) => isProtectedProfile(p, cfg)).map((p) => profileSessionBase(p))
      );
      const allowedBases = new Set(
        profiles
          .filter((p) => opts.allowProtected || !isProtectedProfile(p, cfg))
          .map((p) => profileSessionBase(p))
      );

      const allOpen = listOpenSessions(cfg, { all: true });
      const serversByTitle = new Map();
      for (const s of Array.isArray(allOpen.servers) ? allOpen.servers : []) {
        if (!s?.title || !s.workspaceDir || !fs.existsSync(s.workspaceDir)) continue;
        let dirs = serversByTitle.get(s.title);
        if (!dirs) {
          dirs = new Set();
          serversByTitle.set(s.title, dirs);
        }
        dirs.add(s.workspaceDir);
      }

      const open = (allOpen.browsers || []).filter((b) => b.status === "open");
      for (const b of open) {
        const verdict = classifyManagedPlaywrightSession(b.name, {
          allowedLiveNames,
          protectedLiveNames,
          allowedBases,
          protectedBases,
          allowProtected: opts.allowProtected,
        });
        if (!verdict.managed) continue;
        if (verdict.protected) {
          console.error(
            `pw-chrome: skipping protected profile session '${b.name}' (pass --allow-protected to include)`
          );
          continue;
        }
        const cwds = new Set();
        if (b.workspaceDir && fs.existsSync(b.workspaceDir)) cwds.add(b.workspaceDir);
        const serverDirs = serversByTitle.get(b.name);
        if (serverDirs) {
          for (const d of serverDirs) cwds.add(d);
        }
        const liveCwd = liveCwdBySession.get(b.name);
        if (liveCwd) cwds.add(liveCwd);
        if (cwds.size === 0) cwds.add(process.cwd());

        for (const dir of cwds) {
          console.error(`pw-chrome: detaching session '${b.name}'`);
          runPwCli(cfg, [`-s=${b.name}`, "detach"], { cwd: dir });
        }
      }
    }
    const legacyConvRoot = path.join(cfg.paths.stateDir, "conversations");
    if (fs.existsSync(legacyConvRoot)) {
      fs.rmSync(legacyConvRoot, { recursive: true, force: true });
    }
  }
}

// Hidden backwards-compatible no-op for older machines that still have a legacy Stop hook registered.
async function cmdStopHookLegacyNoop(argv) {
  let runtime = (process.env.PW_CHROME_STOP_HOOK_RUNTIME || "auto").toLowerCase();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runtime" || a.startsWith("--runtime=")) {
      const r = takeFlagValue(argv, i, "--runtime");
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

export function launcherPathFor(binDir, platform = process.platform) {
  return path.join(binDir, platform === "win32" ? "pw-chrome.cmd" : "pw-chrome");
}

export function launcherContent(scriptPath, platform = process.platform) {
  if (platform === "win32") {
    const safeScript = String(scriptPath).replace(/"/g, '\\"').replace(/%/g, "%%");
    return `@echo off\r\n${WIN_LAUNCHER_MARKER}\r\nnode "${safeScript}" %*\r\n`;
  }
  return `#!/bin/sh\n${LAUNCHER_MARKER}\nexec node ${shellQuote(scriptPath)} "$@"\n`;
}

export function launcherState(targetPath, scriptPath, platform = process.platform) {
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
    if (platform === "win32") {
      if (
        head.startsWith(`@echo off\r\n${WIN_LAUNCHER_MARKER}\r\n`) ||
        head.startsWith(`@echo off\n${WIN_LAUNCHER_MARKER}\n`)
      ) {
        return "owned";
      }
    } else if (head.startsWith(`#!/bin/sh\n${LAUNCHER_MARKER}\n`)) {
      return "owned";
    }
  } catch {}
  return "foreign";
}

export function installLauncher({ binDir, cliPath = SCRIPT_PATH, platform = process.platform } = {}) {
  const target = launcherPathFor(binDir, platform);
  const state = launcherState(target, cliPath, platform);
  if (state === "foreign") die(`refusing to overwrite foreign file at ${target}`);

  const desired = launcherContent(cliPath, platform);
  if (state === "owned") {
    try {
      const sameContent = fs.readFileSync(target, "utf8") === desired;
      const executableOk = platform === "win32" || (fs.statSync(target).mode & 0o111) !== 0;
      if (sameContent && executableOk) {
        return { status: "unchanged", target, cliPath, platform };
      }
    } catch {}
  }
  if (state === "legacy-symlink") fs.unlinkSync(target);
  writeFileAtomic(target, desired, platform === "win32" ? 0o644 : 0o755);
  return { status: "installed", target, cliPath, platform };
}

export function uninstallLauncher({ binDir, cliPath = SCRIPT_PATH, platform = process.platform } = {}) {
  const target = launcherPathFor(binDir, platform);
  const state = launcherState(target, cliPath, platform);
  if (state === "missing") {
    return { status: "absent", target, platform };
  }
  if (state === "foreign") die(`refusing to remove foreign file at ${target}`);
  fs.unlinkSync(target);
  return { status: "removed", target, platform };
}

async function cmdInstall(argv) {
  const opts = parseFlags(argv, ["binDir"], { usage: "usage: pw-chrome install [--bin-dir DIR]" });
  if (opts.help) return;
  const binDir = opts.binDir || runtimePaths().binDir;
  const res = installLauncher({ binDir, cliPath: SCRIPT_PATH, platform: process.platform });
  if (res.status === "unchanged") {
    console.log(`unchanged: ${res.target}`);
  } else {
    console.log(`installed: ${res.target} -> ${SCRIPT_PATH}`);
  }
}

async function cmdUninstall(argv) {
  const opts = parseFlags(argv, ["binDir"], { usage: "usage: pw-chrome uninstall [--bin-dir DIR]" });
  if (opts.help) return;
  const binDir = opts.binDir || runtimePaths().binDir;
  const res = uninstallLauncher({ binDir, cliPath: SCRIPT_PATH, platform: process.platform });
  if (res.status === "absent") {
    console.log(`absent: ${res.target}`);
  } else {
    console.log(`removed: ${res.target}`);
  }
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
    if (a === "-h" || a === "--help") {
      console.log(
        "usage: pw-chrome configure [--default-profile P] [--protect P] [--unprotect P] [--deny-domains LIST] [--allow-domains LIST] [--temp-ttl DUR] [--keep-ttl DUR] [--ttl DUR] [--browser CH] [--user-data-dir DIR] [--background BOOL] [--allow-browser-state-mutation BOOL] [--config FILE] [--write]"
      );
      return;
    }
    if (a === "--write") {
      write = true;
      continue;
    }
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    switch (name) {
      case "--config": {
        const r = takeFlagValue(argv, i, name);
        const clean = ensureSingleLine(name, r.val);
        if (!clean) die("--config requires a non-empty file path");
        explicitConfigPath = expandTilde(clean);
        i = r.next;
        break;
      }
      case "--browser": {
        const r = takeFlagValue(argv, i, name);
        const b = ensureSingleLine(name, r.val).toLowerCase();
        if (!SUPPORTED_BROWSERS.has(b)) die(`unsupported browser: ${b}`);
        updates.browser = b;
        i = r.next;
        break;
      }
      case "--user-data-dir": {
        const r = takeFlagValue(argv, i, name);
        updates.user_data_dir = ensureSingleLine(name, r.val);
        i = r.next;
        break;
      }
      case "--default-profile": {
        const r = takeFlagValue(argv, i, name);
        updates.default_profile = ensureSingleLine(name, r.val);
        i = r.next;
        break;
      }
      case "--protect": {
        const r = takeFlagValue(argv, i, name);
        protect.push(ensureSingleLine(name, r.val));
        i = r.next;
        break;
      }
      case "--unprotect": {
        const r = takeFlagValue(argv, i, name);
        unprotect.push(ensureSingleLine(name, r.val));
        i = r.next;
        break;
      }
      case "--background": {
        const r = takeFlagValue(argv, i, name);
        updates.background = parseBool(r.val, "--background");
        i = r.next;
        break;
      }
      case "--allow-browser-state-mutation": {
        const r = takeFlagValue(argv, i, name);
        updates.allow_browser_state_mutation = parseBool(r.val, "--allow-browser-state-mutation");
        i = r.next;
        break;
      }
      case "--deny-domains":
      case "--deny-domain": {
        const r = takeFlagValue(argv, i, name);
        const clean = ensureSingleLine(name, r.val);
        const items = normalizeDomainRuleList(clean);
        updates.denied_domains =
          items.length === 0 && clean === ""
            ? []
            : normalizeDomainRuleList([...(updates.denied_domains || []), ...items]);
        i = r.next;
        break;
      }
      case "--allow-domains":
      case "--allow-domain": {
        const r = takeFlagValue(argv, i, name);
        const clean = ensureSingleLine(name, r.val);
        const items = normalizeDomainRuleList(clean);
        updates.allowed_domains =
          items.length === 0 && clean === ""
            ? []
            : normalizeDomainRuleList([...(updates.allowed_domains || []), ...items]);
        i = r.next;
        break;
      }
      case "--ttl":
      case "--idle-timeout": {
        const r = takeFlagValue(argv, i, name);
        updates.idle_timeout_ms = parseDurationOpt(r.val, name);
        i = r.next;
        break;
      }
      case "--temp-ttl": {
        const r = takeFlagValue(argv, i, name);
        updates.temp_ttl_ms = parseDurationOpt(r.val, "--temp-ttl");
        i = r.next;
        break;
      }
      case "--keep-ttl": {
        const r = takeFlagValue(argv, i, name);
        updates.keep_ttl_ms = parseDurationOpt(r.val, "--keep-ttl");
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
  const bridgeUsage = `Usage: pw-chrome bridge <install|status|path|bind|uninstall> [options]

Subcommands:
  install   [--browser CH | --all-browsers] [--user-data-dir DIR] [--extra-extension-id ID] [--json]
            Register Native Messaging host(s) and copy bundled MV3 extension locally.
  status    [--browser CH] [--json]
            Show bridge install status and all currently online profile bridges.
  path      Print the unpacked extension directory path for chrome://extensions Load unpacked.
  bind      <profile> [--bridge-id ID] [--browser CH] [--user-data-dir DIR]
            Explicitly bind an online bridge instance to a browser profile.
  uninstall [--browser CH]
            Remove Native Messaging host manifest, launcher, and copied extension dir.`;

  if (!action || action === "-h" || action === "--help") {
    console.log(bridgeUsage);
    return;
  }

  const allowedByAction = {
    install: [...OPT_GROUPS.browser, "allBrowsers", "extraExtId", "json"],
    status: [...OPT_GROUPS.browser, "json"],
    path: [...OPT_GROUPS.browser],
    bind: [...OPT_GROUPS.browser, "bridgeId", "json"],
    uninstall: [...OPT_GROUPS.browser, "json"],
  };
  const allowed = allowedByAction[action];
  if (!allowed) {
    die(`unknown bridge subcommand: ${action} (expected: install, status, path, bind, uninstall)`);
  }

  const opts = parseFlags(rest, allowed, { usage: bridgeUsage });
  if (opts.help) return;
  if (action === "install" && opts.allBrowsers && opts.browser) {
    die("cannot combine --all-browsers with --browser");
  }
  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });

  if (action === "path") {
    console.log(path.join(cfg.paths.dataDir, "extension"));
    return;
  }

  if (action === "install") {
    if (opts.allBrowsers) {
      let result;
      if (typeof nativeHost.installAllBridges === "function") {
        result = nativeHost.installAllBridges({
          stateDir: cfg.paths.stateDir,
          dataDir: cfg.paths.dataDir,
          extraExtensionIds: opts.extraIds,
        });
      } else {
        const installed = [];
        const skipped = [];
        for (const ch of SUPPORTED_BROWSERS) {
          if (!browserExecutableFor(ch)) {
            skipped.push(ch);
            continue;
          }
          installed.push(
            installBridge({
              browser: ch,
              userDataDir: defaultUserDataDirForBrowser(ch),
              stateDir: cfg.paths.stateDir,
              dataDir: cfg.paths.dataDir,
              extraExtensionIds: opts.extraIds,
            })
          );
        }
        result = { installed, skipped };
      }
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const installed = Array.isArray(result?.installed) ? result.installed : [];
      const skipped = Array.isArray(result?.skipped) ? result.skipped : [];
      if (installed.length === 0) {
        console.log("no supported Chromium browsers detected to install pw-chrome Native Messaging host");
        return;
      }
      console.log(`installed pw-chrome Native Messaging host for ${installed.length} browser(s):`);
      for (const meta of installed) {
        console.log(`  - ${meta.browser}: manifest=${meta.manifestPath} | launcher=${meta.launcherPath}`);
      }
      if (skipped.length > 0) {
        console.log(
          `skipped (not detected): ${skipped.map((s) => (typeof s === "string" ? s : s.browser)).join(", ")}`
        );
      }
      const first = installed[0];
      console.log("");
      console.log("Next step — install PW Browser Bridge (once per browser profile):");
      if (BRIDGE_CWS_EXT_ID) {
        console.log(`  - Chrome Web Store (recommended): ${BRIDGE_CWS_STORE_URL}`);
      }
      console.log(`  - GitHub / Releases (unpacked):   ${BRIDGE_RELEASES_URL} (${BRIDGE_GITHUB_URL})`);
      if (first?.extensionDir) {
        console.log(`  - Local unpacked directory:       ${first.extensionDir}`);
      }
      console.log("  - Verify connection with:         pw-chrome bridge status");
      return;
    }

    const meta = installBridge({
      browser: cfg.browser,
      userDataDir: cfg.userDataDir,
      stateDir: cfg.paths.stateDir,
      dataDir: cfg.paths.dataDir,
      extraExtensionIds: opts.extraIds,
    });
    if (opts.json) {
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
    if (opts.json) {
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
    const online = await listLiveBridges(cfg.paths.stateDir, bridgeFilterOpts(cfg));
    const payload = { ...st, online };
    if (opts.json) {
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
      const verTag = b.extVersion ? ` | v${b.extVersion}` : "";
      console.log(
        `    - ${label} | pid=${b.pid} | id=${String(b.instanceId || "").slice(0, 8)}${verTag} | attached=${b.attachedTabs || 0}${b.paused ? " [PAUSED]" : ""}`
      );
    }
    return;
  }

  if (action === "bind") {
    const targetQuery = opts.positionals[0];
    if (!targetQuery) die("usage: pw-chrome bridge bind <profile> [--bridge-id ID]");
    const profiles = readChromeProfiles(cfg);
    const profile = resolveProfile(targetQuery, cfg, profiles);
    const online = await listLiveBridges(cfg.paths.stateDir, bridgeFilterOpts(cfg));
    if (online.length === 0) die("no online pw-chrome bridge instances found");
    let chosen = null;
    if (opts.bridgeId) {
      const matches = online.filter((b) => String(b.instanceId || "").startsWith(opts.bridgeId));
      if (matches.length === 0) die(`no online bridge matching --bridge-id '${opts.bridgeId}'`);
      if (matches.length > 1) {
        die(`ambiguous --bridge-id '${opts.bridgeId}' matches ${matches.length} bridges; provide more characters`);
      }
      chosen = matches[0];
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
    if (opts.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`bound bridge ${String(chosen.instanceId).slice(0, 8)} -> ${profile.name} (${profile.dir})`);
  }
}

function readManifestVersion(manifestPath) {
  if (!manifestPath) return "";
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return typeof parsed?.version === "string" ? parsed.version.trim() : "";
  } catch {
    return "";
  }
}

function resolveExpectedExtVersion(bridgeSt) {
  const deployedPath = bridgeSt?.extensionDir ? path.join(bridgeSt.extensionDir, "manifest.json") : "";
  const deployedVer = readManifestVersion(deployedPath);
  if (deployedVer) return deployedVer;
  const repoPath = path.resolve(path.dirname(SCRIPT_PATH), "..", "..", "..", "extension", "manifest.json");
  return readManifestVersion(repoPath);
}

async function cmdDoctor(argv) {
  const opts = parseFlags(argv, [...OPT_GROUPS.browser, "binDir", "json"], {
    usage: "usage: pw-chrome doctor [--json] [--browser CH] [--user-data-dir DIR] [--bin-dir DIR]",
  });
  if (opts.help) return;

  const cfg = loadConfig({ browserOverride: opts.browser, userDataDirOverride: opts.userDataDir });
  const binDir = opts.binDir || cfg.paths.binDir;
  const pwCliPath = findInPath(cfg.paths.pwCliBin);
  const launcherPath = launcherPathFor(binDir, process.platform);
  const lState = launcherState(launcherPath, SCRIPT_PATH, process.platform);
  const bridgeSt = bridgeInstallStatus({ browser: cfg.browser, dataDir: cfg.paths.dataDir });
  const liveBridges = await listLiveBridges(cfg.paths.stateDir, bridgeFilterOpts(cfg));
  const expectedExtVersion = resolveExpectedExtVersion(bridgeSt);

  const onlineEntries = liveBridges.map((b) => {
    const extVersion = String(b.extVersion || "").trim();
    const versionSkew = Boolean(expectedExtVersion && extVersion && extVersion !== expectedExtVersion);
    return {
      pid: b.pid,
      instance_id: b.instanceId,
      profile_dir: b.profileDir,
      profile_name: b.profileName,
      browser: b.browser || cfg.browser,
      attached_tabs: b.attachedTabs || 0,
      paused: Boolean(b.paused),
      ext_version: extVersion,
      expected_ext_version: expectedExtVersion,
      version_skew: versionSkew,
      downloads_permission: Boolean(b.downloadsPermission),
    };
  });
  const onlineByDir = new Map(
    onlineEntries.filter((b) => b.profile_dir).map((b) => [b.profile_dir.toLowerCase(), b])
  );

  const chromeProc = detectChromeRunningState(cfg.userDataDir, liveBridges);
  let profiles = [];
  let profileError = "";
  try {
    const raw = readChromeProfiles(cfg);
    profiles = buildProfileSummaries(cfg, raw, liveBridges).map((p) => {
      const b = onlineByDir.get(p.dir.toLowerCase()) || null;
      return {
        dir: p.dir,
        name: p.name,
        bridge_installed: p.bridge_installed,
        bridge_online: p.bridge_online,
        bridge_disabled: p.bridge_disabled,
        bridge_paused: p.bridge_paused,
        ext_version: b ? b.ext_version : "",
        downloads_permission: b ? b.downloads_permission : false,
        version_skew: b ? b.version_skew : false,
        protected: p.protected,
        is_default: p.is_default,
      };
    });
  } catch (err) {
    profileError = err.message;
  }

  const readyProfiles = profiles.filter(
    (p) => !p.protected && !p.bridge_disabled && !p.bridge_paused && (p.bridge_online || p.bridge_installed)
  );
  const hasUnprotectedOnlineBridge = liveBridges.some((b) => {
    if (b.paused) return false;
    if (!b.profileDir) return true;
    const matched = profiles.find((p) => p.dir.toLowerCase() === b.profileDir.toLowerCase());
    return !matched || !matched.protected;
  });
  const ready = Boolean(pwCliPath) && bridgeSt.installed && (readyProfiles.length > 0 || hasUnprotectedOnlineBridge);

  const diagnostics = [];
  for (const p of profiles) {
    if (p.bridge_disabled) {
      diagnostics.push(
        `profile '${p.name}' (${p.dir}): PW Browser Bridge extension is disabled (re-enable in chrome://extensions)`
      );
    } else if (p.bridge_paused) {
      diagnostics.push(
        `profile '${p.name}' (${p.dir}): PW Browser Bridge is paused (click Resume in the extension popup)`
      );
    } else if (chromeProc.running && p.bridge_installed && !p.bridge_online && !p.protected) {
      diagnostics.push(
        `profile '${p.name}' (${p.dir}): Chrome is running, but bridge is offline (window closed or extension paused in popup)`
      );
    }
  }
  for (const b of onlineEntries) {
    if (b.version_skew) {
      const label = b.profile_dir
        ? `profile '${b.profile_name || b.profile_dir}' (${b.profile_dir})`
        : `bridge ${String(b.instance_id || "").slice(0, 8)}`;
      diagnostics.push(
        `version_skew: ${label} is running PW Browser Bridge v${b.ext_version} (expected v${b.expected_ext_version}); click Reload on chrome://extensions/`
      );
    }
  }

  const report = {
    readiness: ready ? "READY" : "NOT_READY",
    dependencies: {
      node: process.version,
      playwright_cli: pwCliPath ? "ok" : "missing",
    },
    launcher: { path: launcherPath, state: lState },
    browser: cfg.browser,
    browser_executable: browserExecutableFor(cfg.browser) || "",
    browser_running: chromeProc.running,
    user_data_dir: cfg.userDataDir,
    default_profile: cfg.defaultProfile,
    protected_profiles: cfg.protectedProfiles,
    allow_browser_state_mutation: cfg.allowBrowserStateMutation,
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
      expected_ext_version: expectedExtVersion,
      extension_dir: bridgeSt.extensionDir,
      manifest_path: bridgeSt.manifestPath,
      online_count: liveBridges.length,
      online: onlineEntries,
    },
    profiles,
    diagnostics,
    profile_error: profileError || undefined,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`pw-chrome readiness: ${report.readiness}`);
  console.log(`dependencies: node=${process.version}, playwright-cli=${report.dependencies.playwright_cli}`);
  console.log(`launcher: ${launcherPath} (${lState})`);
  console.log(`browser: ${cfg.browser} (${chromeProc.running ? "running" : "stopped"}) | user_data_dir: ${cfg.userDataDir}`);
  console.log(
    `default_profile: ${cfg.defaultProfile || "(unset)"} | protected_profiles: [${cfg.protectedProfiles.join(", ")}]`
  );
  console.log(
    `ttl_defaults: temp-group=${formatDurationShort(report.ttl_defaults_ms.temp_group)}, keep-open/existing-tab=${formatDurationShort(report.ttl_defaults_ms.keep_open)} (managed by extension)`
  );
  console.log(
    `native-bridge: ${bridgeSt.installed ? "installed" : "not installed"} (online=${liveBridges.length}, expected_ext=${expectedExtVersion || "-"}, cws=${BRIDGE_CWS_EXT_ID || "-"}, dev=${BRIDGE_EXT_ID})`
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
      if (p.bridge_online && p.ext_version) {
        tags.push(`v${p.ext_version}${p.version_skew ? " [SKEW]" : ""}`);
      }
      if (p.bridge_online) {
        tags.push(`downloads=${p.downloads_permission ? "precise" : "fallback"}`);
      }
      const bLabel = p.bridge_paused
        ? "paused"
        : p.bridge_online
          ? "online"
          : p.bridge_disabled
            ? "disabled"
            : p.bridge_installed
              ? chromeProc.running
                ? "installed (offline; window closed or paused)"
                : "installed"
              : "no";
      console.log(`  - ${p.dir} (${p.name}): bridge=${bLabel}${tags.length ? `, ${tags.join(", ")}` : ""}`);
    }
  }
  if (diagnostics.length > 0) {
    console.log("diagnostics:");
    for (const d of diagnostics) console.log(`  - ${d}`);
  }
}

// ---------------------------------------------------------------------------
// Usage & Entrypoint
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`pw-chrome (v3, pure Node.js) — Real Chromium browser automation via PW Browser Bridge

Commands:
  doctor      [--json] [--browser CH] [--user-data-dir DIR]
  profiles    [--json] [--browser CH] [--user-data-dir DIR]
  sessions    [profile] [--json]
  bridge      <install|status|path|bind|uninstall> [--all-browsers] [options]
  configure   [--default-profile P] [--protect P] [--unprotect P] [--deny-domains LIST] [--allow-domains LIST] [--temp-ttl DUR] [--keep-ttl DUR] [--write]
  install     [--bin-dir DIR]
  uninstall   [--bin-dir DIR]
  tabs        [profile] [--match STR] [--url STR] [--title STR] [--group STR] [--limit N] [--keep-query] [--json]
  tab-focus   <tabId|idx> [--profile P] [--match STR] [--json]
  tab-close   <tabId|idx>... [--profile P] [--json]
  tab-new     [url] [--profile P] [--foreground] [--session NAME] [--keep-open | --close-on-stop] [--json]
  attach      <profile|@default> [--tab ID|IDX | --tab-match STR | --session NAME] [--resume] [options]
  run         <profile|@default> [options] [--] <playwright-cli cmd...>
  endpoint    <profile|@default> [options] [--json]
  handoff     <profile|@default> [--session NAME] [--label TEXT] [--ttl DUR] [--json]
  keep        <profile|@default> [--session NAME] [--ttl DUR] [--json]
  extend      <profile|@default> [--session NAME] [--by DUR] [--json]
  detach      <profile|@default> [--session NAME] [--close-tabs | --keep-open | --deliverable]
  cleanup     [--conversation ID] [--all] [--close-tabs | --keep-tabs] [--allow-protected]
  snapshot    [profile] [--session|--tab|--tab-match] [--interactive] [--diff] [--full] [--depth N] [--max-chars N] [--json]
  text        [profile] [--session|--tab|--tab-match] [--max-chars N] [--json]
  screenshot  [profile] [--session|--tab|--tab-match] [--output PATH] [--jpeg] [--scale F] [--max-width N] [--region x,y,w,h] [--json]
  console     [profile] [--session|--tab|--tab-match] [--only-errors] [--pattern RE] [--clear] [--limit N] [--json]
  network     [profile] [--session|--tab|--tab-match] [--url-pattern RE] [--status-min N] [--failed-only] [--clear] [--limit N] [--json]
  batch       [profile] [--session|--tab|--tab-match] (--steps JSON | --file PATH) [--json]
  mcp         [--browser CH] [--user-data-dir DIR] [--allow-protected]

Common Options:
  --profile/-p NAME     Target browser profile (display name, dir name, or @default)
  --session/-s NAME     Tab Group / Playwright session name (auto-scoped per agent conversation)
  --shared-session      Reuse profile-level session name across conversations
  --color COLOR         Tab Group color (blue|green|orange|purple|cyan|pink|yellow|red|grey)
  --label TEXT          Short task description displayed in the PW Browser Bridge popup
  --tab ID|IDX          Attach silently to a single existing tab (never auto-closed)
  --tab-match STR       Attach silently to the first existing tab matching title/URL substring
  --follow-popups       Track popup/child tabs opened by an existing-tab session (never auto-closes user tabs)
  --resume              Re-adopt a unique grey orphaned Tab Group matching --session
  --foreground          Bring tab to foreground (implies --keep-open)
  --background          Silent background attach (default)
  --handoff             Bring tab to foreground and keep open (--foreground --keep-open)
  --keep-open           Keep temporary session tabs open on detach/expiry (turns group grey)
  --close-on-stop       Close temporary session tabs on detach/expiry (alias: --no-keep-open)
  --deliverable         (detach) Ungroup tabs and leave them open with zero grey orphan group
  --by DUR              (extend) Duration to extend live session TTL (default: 15m)
  --deny-domain RULE    Block matching domain/origin (repeatable; e.g. '*.bank.com')
  --allow-domain RULE   Restrict navigation to matching domain/origin (repeatable)
  --expect-origin URL   Fail closed (409) if target tab origin does not match
  --expect-url PAT      Fail closed (409) if target tab URL does not match prefix or glob
  --allow-protected     Allow protected profile access (alias: --allow-personal)
  --allow-browser-state-mutation
                        Allow destructive profile-wide CDP commands (clearCookies/clearCache/resetPermissions)
  --no-launch           Fail instead of auto-launching browser when an installed profile is closed
  --no-tab-group        Create temporary session tabs without a Tab Group
  --ttl DUR             Idle expiry duration (e.g. 15m, 30m, 1h, 0; default: 15m temp, 30m keep/existing)
  --idle-timeout DUR    Alias for --ttl (ms or duration string)
  --browser CH          chrome* | msedge* | brave | arc | chromium | vivaldi | opera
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
    case "handoff":
      return cmdHandoff(rest);
    case "keep":
      return cmdKeep(rest);
    case "extend":
      return cmdExtend(rest);
    case "detach":
      return cmdDetach(rest);
    case "cleanup":
      return cmdCleanup(rest);
    case "snapshot":
      return cmdSnapshot(rest);
    case "text":
      return cmdText(rest);
    case "screenshot":
      return cmdScreenshot(rest);
    case "console":
      return cmdConsole(rest);
    case "network":
      return cmdNetwork(rest);
    case "batch":
      return cmdBatch(rest);
    case "mcp":
      return cmdMcp(rest);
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
        `unknown subcommand: ${sub} (try: doctor, profiles, sessions, bridge, configure, install, tabs, tab-focus, tab-close, tab-new, attach, run, endpoint, handoff, keep, extend, detach, cleanup, snapshot, text, screenshot, console, network, batch, mcp)`
      );
  }
}

if (isExecutedDirectly(import.meta.url)) {
  main().catch((err) => {
    if (err instanceof CliError) {
      process.stderr.write(`pw-chrome: ${err.message}\n`);
      process.exit(err.exitCode);
    }
    process.stderr.write(`pw-chrome: ${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
