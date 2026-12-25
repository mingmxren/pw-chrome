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
    linuxDir: "google-chrome",
    linuxBins: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"],
  },
  "chrome-beta": {
    darwinApp: "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
    darwinDir: ["Google", "Chrome Beta"],
    winDir: ["Google", "Chrome Beta"],
    winExe: "chrome.exe",
    linuxDir: "google-chrome-beta",
    linuxBins: ["google-chrome-beta"],
  },
  "chrome-dev": {
    darwinApp: "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
    darwinDir: ["Google", "Chrome Dev"],
    winDir: ["Google", "Chrome Dev"],
    winExe: "chrome.exe",
    linuxDir: "google-chrome-unstable",
    linuxBins: ["google-chrome-unstable"],
  },
  "chrome-canary": {
    darwinApp: "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    darwinDir: ["Google", "Chrome Canary"],
    winDir: ["Google", "Chrome SxS"],
    winExe: "chrome.exe",
    linuxDir: "google-chrome-canary",
    linuxBins: ["google-chrome-canary"],
  },
  msedge: {
    darwinApp: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    darwinDir: ["Microsoft Edge"],
    winDir: ["Microsoft", "Edge"],
    winExe: "msedge.exe",
    linuxDir: "microsoft-edge",
    linuxBins: ["microsoft-edge", "microsoft-edge-stable"],
  },
  "msedge-beta": {
    darwinApp: "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
    darwinDir: ["Microsoft Edge Beta"],
    winDir: ["Microsoft", "Edge Beta"],
    winExe: "msedge.exe",
    linuxDir: "microsoft-edge-beta",
    linuxBins: ["microsoft-edge-beta"],
  },
  "msedge-dev": {
    darwinApp: "/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev",
    darwinDir: ["Microsoft Edge Dev"],
    winDir: ["Microsoft", "Edge Dev"],
    winExe: "msedge.exe",
    linuxDir: "microsoft-edge-dev",
    linuxBins: ["microsoft-edge-dev"],
  },
  "msedge-canary": {
    darwinApp: "/Applications/Microsoft Edge Canary.app/Contents/MacOS/Microsoft Edge Canary",
    darwinDir: ["Microsoft Edge Canary"],
    winDir: ["Microsoft", "Edge SxS"],
    winExe: "msedge.exe",
    linuxDir: "microsoft-edge-canary",
    linuxBins: ["microsoft-edge-canary"],
  },
};

export const SUPPORTED_BROWSERS = new Set(Object.keys(BROWSER_CHANNELS));

export function expandTilde(p, env = process.env) {
  if (!p) return "";
  const home = env.HOME || os.homedir();
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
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

export function findInPath(cmd, env = process.env) {
  if (!cmd) return null;
  if (cmd.includes("/") || (process.platform === "win32" && cmd.includes("\\"))) {
    try {
      const st = fs.statSync(cmd);
      if (!st.isFile()) return null;
      if (process.platform !== "win32") fs.accessSync(cmd, fs.constants.X_OK);
      return cmd;
    } catch {
      return null;
    }
  }
  const dirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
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

export function defaultDataDir(env = process.env) {
  if (env.PW_CHROME_DATA_DIR) return expandTilde(env.PW_CHROME_DATA_DIR, env);
  const home = env.HOME ? expandTilde(env.HOME, env) : os.homedir();
  if (process.platform === "win32") {
    const localApp = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localApp, "pw-chrome");
  }
  const base = env.XDG_DATA_HOME ? expandTilde(env.XDG_DATA_HOME, env) : path.join(home, ".local", "share");
  return path.join(base, "pw-chrome");
}

export function defaultStateDir(env = process.env) {
  if (env.PW_CHROME_STATE_DIR) return expandTilde(env.PW_CHROME_STATE_DIR, env);
  const home = env.HOME ? expandTilde(env.HOME, env) : os.homedir();
  const base = env.XDG_STATE_HOME ? expandTilde(env.XDG_STATE_HOME, env) : path.join(home, ".local", "state");
  return path.join(base, "pw-chrome");
}

export function defaultUserDataDirForBrowser(browser, env = process.env) {
  const ch = BROWSER_CHANNELS[String(browser || "chrome").toLowerCase()];
  if (!ch) return "";
  const home = env.HOME ? expandTilde(env.HOME, env) : os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", ...ch.darwinDir);
  }
  if (process.platform === "win32") {
    const localApp = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localApp, ...ch.winDir, "User Data");
  }
  const cfgHome = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(cfgHome, ch.linuxDir);
}

export function browserExecutableFor(browser, env = process.env) {
  if (env.PW_CHROME_BROWSER_BIN) {
    const explicit = expandTilde(env.PW_CHROME_BROWSER_BIN, env);
    return findInPath(explicit, env);
  }
  const ch = BROWSER_CHANNELS[String(browser || "chrome").toLowerCase()];
  if (!ch) return null;
  if (process.platform === "darwin") {
    return fs.existsSync(ch.darwinApp) ? ch.darwinApp : null;
  }
  if (process.platform === "win32") {
    const home = env.HOME ? expandTilde(env.HOME, env) : os.homedir();
    const roots = [
      env["ProgramFiles"] || "C:\\Program Files",
      env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
    ];
    for (const root of roots) {
      const p = path.join(root, ...ch.winDir, "Application", ch.winExe);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }
  for (const cmd of ch.linuxBins) {
    const hit = findInPath(cmd, env);
    if (hit) return hit;
  }
  return null;
}

export function nativeMessagingManifestPath(browser = "chrome", hostName = "io.mingmxren.pw_chrome", env = process.env) {
  if (process.platform === "win32") {
    return path.join(defaultDataDir(env), `${hostName}.json`);
  }
  const key = String(browser || "chrome").toLowerCase();
  const ch = BROWSER_CHANNELS[key] || BROWSER_CHANNELS.chrome;
  const home = env.HOME ? expandTilde(env.HOME, env) : os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", ...ch.darwinDir, "NativeMessagingHosts", `${hostName}.json`);
  }
  const cfgHome = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(cfgHome, ch.linuxDir, "NativeMessagingHosts", `${hostName}.json`);
}
