/**
 * lib/browsers.mjs - Single declarative browser channel registry and shared host utilities
 * imported by both pw-chrome.mjs and native-host.mjs.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BROWSER_CHANNELS = {
  chrome: {
    darwinApp: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    darwinDir: ["Google", "Chrome"],
    winDir: ["Google", "Chrome"],
    winExe: "chrome.exe",
    winRegRoot: "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
    linuxDir: "google-chrome",
    linuxOwnBins: ["google-chrome", "google-chrome-stable"],
    linuxBins: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"],
  },
  "chrome-beta": {
    darwinApp: "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
    darwinDir: ["Google", "Chrome Beta"],
    winDir: ["Google", "Chrome Beta"],
    winExe: "chrome.exe",
    winRegRoot: "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
    linuxDir: "google-chrome-beta",
    linuxBins: ["google-chrome-beta"],
  },
  "chrome-dev": {
    darwinApp: "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
    darwinDir: ["Google", "Chrome Dev"],
    winDir: ["Google", "Chrome Dev"],
    winExe: "chrome.exe",
    winRegRoot: "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
    linuxDir: "google-chrome-unstable",
    linuxBins: ["google-chrome-unstable"],
  },
  "chrome-canary": {
    darwinApp: "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    darwinDir: ["Google", "Chrome Canary"],
    winDir: ["Google", "Chrome SxS"],
    winExe: "chrome.exe",
    winRegRoot: "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
    linuxDir: "google-chrome-canary",
    linuxBins: ["google-chrome-canary"],
  },
  msedge: {
    darwinApp: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    darwinDir: ["Microsoft Edge"],
    winDir: ["Microsoft", "Edge"],
    winExe: "msedge.exe",
    winRegRoot: "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
    linuxDir: "microsoft-edge",
    linuxBins: ["microsoft-edge", "microsoft-edge-stable"],
  },
  "msedge-beta": {
    darwinApp: "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
    darwinDir: ["Microsoft Edge Beta"],
    winDir: ["Microsoft", "Edge Beta"],
    winExe: "msedge.exe",
    winRegRoot: "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
    linuxDir: "microsoft-edge-beta",
    linuxBins: ["microsoft-edge-beta"],
  },
  "msedge-dev": {
    darwinApp: "/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev",
    darwinDir: ["Microsoft Edge Dev"],
    winDir: ["Microsoft", "Edge Dev"],
    winExe: "msedge.exe",
    winRegRoot: "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
    linuxDir: "microsoft-edge-dev",
    linuxBins: ["microsoft-edge-dev"],
  },
  "msedge-canary": {
    darwinApp: "/Applications/Microsoft Edge Canary.app/Contents/MacOS/Microsoft Edge Canary",
    darwinDir: ["Microsoft Edge Canary"],
    winDir: ["Microsoft", "Edge SxS"],
    winExe: "msedge.exe",
    winRegRoot: "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
    linuxDir: "microsoft-edge-canary",
    linuxBins: ["microsoft-edge-canary"],
  },
  brave: {
    darwinApp: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    darwinDir: ["BraveSoftware", "Brave-Browser"],
    winDir: ["BraveSoftware", "Brave-Browser"],
    winExe: "brave.exe",
    winRegRoot: "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts",
    linuxDir: "BraveSoftware/Brave-Browser",
    linuxBins: ["brave-browser", "brave-browser-stable", "brave"],
  },
  arc: {
    darwinApp: "/Applications/Arc.app/Contents/MacOS/Arc",
    darwinDir: ["Arc", "User Data"],
    winDir: ["Arc"],
    winExe: "Arc.exe",
    winRegRoot: "HKCU\\Software\\Arc\\NativeMessagingHosts",
    linuxDir: "arc",
    linuxBins: ["arc"],
  },
  chromium: {
    darwinApp: "/Applications/Chromium.app/Contents/MacOS/Chromium",
    darwinDir: ["Chromium"],
    winDir: ["Chromium"],
    winExe: "chrome.exe",
    winRegRoot: "HKCU\\Software\\Chromium\\NativeMessagingHosts",
    linuxDir: "chromium",
    linuxBins: ["chromium", "chromium-browser"],
  },
  vivaldi: {
    darwinApp: "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
    darwinDir: ["Vivaldi"],
    winDir: ["Vivaldi"],
    winExe: "vivaldi.exe",
    winRegRoot: "HKCU\\Software\\Vivaldi\\NativeMessagingHosts",
    linuxDir: "vivaldi",
    linuxBins: ["vivaldi", "vivaldi-stable"],
  },
  opera: {
    darwinApp: "/Applications/Opera.app/Contents/MacOS/Opera",
    darwinDir: ["com.operasoftware.Opera"],
    winDir: ["Opera Software", "Opera Stable"],
    winUserDataDirect: true,
    winExe: "opera.exe",
    winRegRoot: "HKCU\\Software\\Opera Software\\Opera Stable\\NativeMessagingHosts",
    linuxDir: "opera",
    linuxBins: ["opera", "opera-stable"],
  },
};

export const SUPPORTED_BROWSERS = new Set(Object.keys(BROWSER_CHANNELS));

const KNOWN_PLATFORMS = new Set(["darwin", "linux", "win32", "freebsd", "openbsd", "sunos", "aix"]);

function unpackPlatformEnv(envOrOpts) {
  if (
    envOrOpts &&
    typeof envOrOpts === "object" &&
    ((typeof envOrOpts.env === "object" && envOrOpts.env !== null) ||
      (typeof envOrOpts.platform === "string" &&
        KNOWN_PLATFORMS.has(envOrOpts.platform) &&
        Object.keys(envOrOpts).every((k) => ["platform", "env", "dataDir", "strictOwnBins"].includes(k))))
  ) {
    return {
      platform: envOrOpts.platform || process.platform,
      env: envOrOpts.env || process.env,
      dataDir: envOrOpts.dataDir || "",
      strictOwnBins: Boolean(envOrOpts.strictOwnBins),
    };
  }
  return {
    platform: process.platform,
    env: envOrOpts || process.env,
    dataDir: "",
    strictOwnBins: false,
  };
}

export function expandTilde(p, env = process.env) {
  if (!p) return "";
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
}

export function canonicalPath(rawPath, envOrOpts = process.env) {
  const { platform, env } = unpackPlatformEnv(envOrOpts);
  const raw = String(rawPath || "").trim();
  if (!raw) return "";
  const expanded = expandTilde(raw, env);
  let resolved;
  try {
    resolved = fs.realpathSync(expanded);
  } catch {
    resolved = platform === "win32" ? path.win32.resolve(expanded) : path.resolve(expanded);
  }
  const trimmed =
    resolved.length > 1 ? resolved.replace(/[\\/]+$/, "") : resolved;
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function sanitizeKey(raw, fallback = "default") {
  const clean = String(raw || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return clean || fallback;
}

export function writeFileAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {}
  fs.renameSync(tmp, filePath);
}

export function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\"'\"'")}'`;
}

export function formatTable(rows) {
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

export function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(fs.realpathSync(process.argv[1])).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(metaUrl))).href
    );
  } catch {
    return false;
  }
}

export function findInPath(cmd, envOrOpts = process.env) {
  const { platform, env } = unpackPlatformEnv(envOrOpts);
  if (!cmd) return null;
  if (cmd.includes("/") || (platform === "win32" && cmd.includes("\\"))) {
    try {
      const st = fs.statSync(cmd);
      if (!st.isFile()) return null;
      if (platform !== "win32") fs.accessSync(cmd, fs.constants.X_OK);
      return cmd;
    } catch {
      return null;
    }
  }
  const delim = platform === "win32" ? ";" : path.delimiter;
  const dirs = (env.PATH || "").split(delim).filter(Boolean);
  const exts = platform === "win32" ? ["", ".cmd", ".exe", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

export function defaultDataDir(envOrOpts = process.env) {
  const { platform, env } = unpackPlatformEnv(envOrOpts);
  if (env.PW_CHROME_DATA_DIR) return expandTilde(env.PW_CHROME_DATA_DIR, env);
  const home = env.HOME || env.USERPROFILE ? expandTilde(env.HOME || env.USERPROFILE, env) : os.homedir();
  if (platform === "win32") {
    const localApp = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
    return path.win32.join(localApp, "pw-chrome");
  }
  const base = env.XDG_DATA_HOME ? expandTilde(env.XDG_DATA_HOME, env) : path.join(home, ".local", "share");
  return path.join(base, "pw-chrome");
}

export function defaultStateDir(envOrOpts = process.env) {
  const { platform, env } = unpackPlatformEnv(envOrOpts);
  if (env.PW_CHROME_STATE_DIR) return expandTilde(env.PW_CHROME_STATE_DIR, env);
  const home = env.HOME || env.USERPROFILE ? expandTilde(env.HOME || env.USERPROFILE, env) : os.homedir();
  if (platform === "win32") {
    const localApp = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
    return path.win32.join(localApp, "pw-chrome", "state");
  }
  const base = env.XDG_STATE_HOME ? expandTilde(env.XDG_STATE_HOME, env) : path.join(home, ".local", "state");
  return path.join(base, "pw-chrome");
}

export function defaultUserDataDirForBrowser(browser, envOrOpts = process.env) {
  const { platform, env } = unpackPlatformEnv(envOrOpts);
  const ch = BROWSER_CHANNELS[String(browser || "chrome").toLowerCase()];
  if (!ch) return "";
  const home = env.HOME || env.USERPROFILE ? expandTilde(env.HOME || env.USERPROFILE, env) : os.homedir();
  if (platform === "darwin") {
    return path.posix.join(home, "Library", "Application Support", ...ch.darwinDir);
  }
  if (platform === "win32") {
    const localApp = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
    if (ch.winUserDataDirect) {
      const appData = env.APPDATA || path.win32.join(home, "AppData", "Roaming");
      return path.win32.join(appData, ...ch.winDir);
    }
    return path.win32.join(localApp, ...ch.winDir, "User Data");
  }
  const cfgHome = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || path.posix.join(home, ".config");
  return path.posix.join(cfgHome, ch.linuxDir);
}

export function browserExecutableFor(browser, envOrOpts = process.env) {
  const { platform, env, strictOwnBins } = unpackPlatformEnv(envOrOpts);
  if (env.PW_CHROME_BROWSER_BIN && !strictOwnBins) {
    const explicit = expandTilde(env.PW_CHROME_BROWSER_BIN, env);
    return findInPath(explicit, { platform, env });
  }
  const ch = BROWSER_CHANNELS[String(browser || "chrome").toLowerCase()];
  if (!ch) return null;
  if (platform === "darwin") {
    return fs.existsSync(ch.darwinApp) ? ch.darwinApp : null;
  }
  if (platform === "win32") {
    const home = env.HOME || env.USERPROFILE ? expandTilde(env.HOME || env.USERPROFILE, env) : os.homedir();
    const roots = [
      env["ProgramFiles"] || "C:\\Program Files",
      env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local"),
    ];
    for (const root of roots) {
      const p = ch.winUserDataDirect
        ? path.win32.join(root, ...ch.winDir, ch.winExe)
        : path.win32.join(root, ...ch.winDir, "Application", ch.winExe);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }
  const bins = strictOwnBins && Array.isArray(ch.linuxOwnBins) ? ch.linuxOwnBins : ch.linuxBins;
  for (const cmd of bins) {
    const hit = findInPath(cmd, { platform, env });
    if (hit) return hit;
  }
  return null;
}

export function windowsRegistryKeyForBrowser(browser = "chrome", hostName = "io.mingmxren.pw_chrome") {
  const key = String(browser || "chrome").toLowerCase();
  const ch = BROWSER_CHANNELS[key] || BROWSER_CHANNELS.chrome;
  const root = ch.winRegRoot || "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts";
  return `${root}\\${hostName}`;
}

export function nativeMessagingManifestPath(
  browser = "chrome",
  hostName = "io.mingmxren.pw_chrome",
  envOrOpts = process.env
) {
  const { platform, env, dataDir } = unpackPlatformEnv(envOrOpts);
  const key = String(browser || "chrome").toLowerCase();
  const ch = BROWSER_CHANNELS[key] || BROWSER_CHANNELS.chrome;
  if (platform === "win32") {
    const baseDataDir = dataDir || defaultDataDir({ platform, env });
    const safeBrowser = sanitizeKey(key, "chrome");
    return path.win32.join(baseDataDir, `${hostName}-${safeBrowser}.json`);
  }
  const home = env.HOME ? expandTilde(env.HOME, env) : os.homedir();
  if (platform === "darwin") {
    return path.posix.join(
      home,
      "Library",
      "Application Support",
      ...ch.darwinDir,
      "NativeMessagingHosts",
      `${hostName}.json`
    );
  }
  const cfgHome = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || path.posix.join(home, ".config");
  return path.posix.join(cfgHome, ch.linuxDir, "NativeMessagingHosts", `${hostName}.json`);
}

export function detectInstalledBrowsers({ platform = process.platform, env = process.env } = {}) {
  const detected = [];
  for (const browser of Object.keys(BROWSER_CHANNELS)) {
    const executable = browserExecutableFor(browser, { platform, env, strictOwnBins: true });
    const userDataDir = defaultUserDataDirForBrowser(browser, { platform, env });
    const hasUserData = Boolean(userDataDir && fs.existsSync(userDataDir));
    if (executable || hasUserData) {
      detected.push({ browser, executable: executable || "", userDataDir, hasUserData });
    }
  }
  return detected;
}
