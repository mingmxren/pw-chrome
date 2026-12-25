/**
 * lib/session.mjs - Shared session naming, colors, and mode policy helpers for pw-chrome.
 *
 * Imported by both pw-chrome.mjs and native-host.mjs so naming and mode normalization
 * remain a single source of truth across CLI and daemon.
 */

export const SUPPORTED_COLORS = new Set([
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

export const VALID_SESSION_MODES = new Set(["temp-group", "keep-open", "existing-tab"]);

export function normalizeSessionMode(raw, fallback = "temp-group") {
  const s = String(raw || "").trim().toLowerCase();
  if (VALID_SESSION_MODES.has(s)) return s;
  if (s === "bridge-tab") return "existing-tab";
  return fallback;
}

export function isProtectedTabMode(mode) {
  return normalizeSessionMode(mode, "") === "existing-tab";
}

export function slugifySessionPart(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function profileSessionBase(profile) {
  return slugifySessionPart(profile?.name) || slugifySessionPart(profile?.dir) || "chrome";
}

export function defaultSessionName(profile, { conversationScope = "", sharedSession = false } = {}) {
  const base = profileSessionBase(profile);
  const scope = sharedSession ? "" : String(conversationScope || "");
  return scope ? `${base}-${scope}` : base;
}

export function defaultBridgeTabSessionName(
  profileOrBase,
  tabId,
  { conversationScope = "", sharedSession = false } = {}
) {
  const base =
    typeof profileOrBase === "string"
      ? slugifySessionPart(profileOrBase) || "chrome"
      : profileSessionBase(profileOrBase);
  const scope = sharedSession ? "" : String(conversationScope || "");
  const prefix = `bridge-tab-${base}-${tabId}`;
  return scope ? `${prefix}-${scope}` : prefix;
}
