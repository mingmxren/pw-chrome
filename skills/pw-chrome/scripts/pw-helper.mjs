#!/usr/bin/env node
/**
 * pw-helper.mjs - Zero-dependency Playwright helper for pw-chrome (session & all-tabs modes).
 *
 * Designed for fast, background-safe E2E scripts and browser-wide tab management via `pw-chrome endpoint`:
 *   - connectSession(): attach/reuse a session (Tab Group) or all-tabs (CDP) connection over direct pipe (~1ms/op)
 *                       with cursor-based event capture (`getEventCursor`, `drainEvents`)
 *   - listTabs() / findTabs(): secret-safe tab inventory & matching across open browser tabs
 *   - safeClick() / safeScroll(): background-safe click (auto DOM `.click()` when tab is hidden)
 *   - openPopupAsPage(): intercept window.open / target=_blank and open via context.newPage()
 *   - probePage() / diffProbe() / createProbeTracker(): scoped DOM summary & incremental state diff
 *   - runSteps() + captureFailureDiag(): resumable checkpoint runner with step-scoped failure diag
 *
 * CLI usage:
 *   node <skill-dir>/scripts/pw-helper.mjs probe <profile|@all> [--all-tabs] [--allow-all-profiles] [--resume] [--tab=<idx>] [--tab-match=<str>] [--session=<slug>] [--url=<url>] [--scope=<css>] [--no-frames] [--max=40]
 *   node <skill-dir>/scripts/pw-helper.mjs tabs [@all|<profile>] [--all-tabs] [--allow-all-profiles] [--session=<slug>] [--match=<str>] [--keep-query]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

function stripUrlQuery(rawUrl, keepQuery = false) {
  if (!rawUrl || keepQuery) return rawUrl || "";
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(rawUrl).split("?")[0].split("#")[0];
  }
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_PW_CHROME = path.join(SCRIPT_DIR, "pw-chrome");

function findExecutableInPath(cmdName, pathEnv = process.env.PATH || "") {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmdName);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Continue scanning PATH entries.
    }
  }
  return null;
}

/**
 * Resolve how to invoke `pw-chrome`:
 * 1. Explicit `pwChromeBin` argument or `PW_CHROME_CMD` env var
 * 2. Executable `pw-chrome` found in PATH
 * 3. Bundled sibling `scripts/pw-chrome` launched via `bash` (safe even when +x bit is stripped)
 */
export function resolvePwChromeInvocation(
  pwChromeBin,
  { env = process.env, bundledPath = BUNDLED_PW_CHROME } = {}
) {
  const explicit = pwChromeBin || env.PW_CHROME_CMD;
  if (explicit) {
    return { command: explicit, prefixArgs: [] };
  }
  const inPath = findExecutableInPath("pw-chrome", env.PATH || "");
  if (inPath) {
    return { command: inPath, prefixArgs: [] };
  }
  if (bundledPath && fs.existsSync(bundledPath)) {
    return { command: "bash", prefixArgs: [bundledPath] };
  }
  return { command: "pw-chrome", prefixArgs: [] };
}

/**
 * Resolve Playwright pipe endpoint metadata from `pw-chrome endpoint --json`.
 */
export function getEndpointInfo({
  profile,
  allTabs = false,
  allowAllProfiles = false,
  tab,
  tabMatch,
  cdpUrl,
  browser,
  userDataDir,
  session,
  foreground = false,
  keepOpen = false,
  handoff = false,
  resume = false,
  allowPersonal = false,
  extraArgs = [],
  pwChromeBin,
  cwd = process.cwd(),
  timeoutMs = 45000,
} = {}) {
  const isAllTabs = Boolean(allTabs || cdpUrl || profile === "@all");
  if (!isAllTabs && !profile) {
    throw new Error("getEndpointInfo: `profile` is required (or pass `allTabs: true` / `profile: '@all'`)");
  }
  const args = ["endpoint", isAllTabs ? "@all" : profile];
  if (browser) args.push(`--browser=${browser}`);
  if (userDataDir) args.push(`--user-data-dir=${userDataDir}`);
  if (session) args.push(`--session=${session}`);
  if (isAllTabs) {
    if (tab !== undefined && tab !== null && String(tab) !== "") args.push(`--tab=${tab}`);
    if (tabMatch) args.push(`--tab-match=${tabMatch instanceof RegExp ? tabMatch.source : tabMatch}`);
    if (cdpUrl) args.push(`--cdp-url=${cdpUrl}`);
    if (allowAllProfiles || allowPersonal) args.push("--allow-all-profiles");
  } else {
    if (handoff) {
      args.push("--handoff");
    } else {
      if (foreground) args.push("--foreground");
      if (keepOpen) args.push("--keep-open");
    }
    if (resume) args.push("--resume");
    if (allowPersonal) args.push("--allow-personal");
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs);
  }
  args.push("--json");

  const invocation = resolvePwChromeInvocation(pwChromeBin);
  let stdout;
  try {
    stdout = execFileSync(invocation.command, [...invocation.prefixArgs, ...args], {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : "";
    const out = err?.stdout ? String(err.stdout).trim() : "";
    throw new Error(
      `pw-chrome endpoint failed (status=${err?.status ?? "unknown"}): ${stderr || out || err.message}`
    );
  }

  let info;
  try {
    info = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`pw-chrome endpoint returned invalid JSON: ${err.message} (${stdout.slice(0, 200)})`);
  }
  if (!info.endpoint || !info.playwright_lib) {
    throw new Error(`pw-chrome endpoint missing endpoint/playwright_lib: ${stdout.slice(0, 200)}`);
  }
  if (!info.mode) {
    info.mode = isAllTabs ? "all-tabs" : "session";
  }
  return info;
}

function collectPagesFromTarget(browserOrContext) {
  if (!browserOrContext) return [];
  if (typeof browserOrContext.contexts === "function") {
    const out = [];
    const contexts = browserOrContext.contexts();
    for (let ci = 0; ci < contexts.length; ci++) {
      const ctxPages = contexts[ci].pages();
      for (const page of ctxPages) {
        out.push({ contextIndex: ci, page });
      }
    }
    return out;
  }
  if (typeof browserOrContext.pages === "function") {
    return browserOrContext.pages().map((page) => ({ contextIndex: 0, page }));
  }
  return [];
}

function matchesTabFilter(value, pattern) {
  if (!pattern) return true;
  const text = String(value || "");
  if (pattern instanceof RegExp) return pattern.test(text);
  return text.toLowerCase().includes(String(pattern).toLowerCase());
}

/**
 * List all open pages across a Browser or BrowserContext with secret-safe URL redaction.
 */
export async function listTabs(browserOrContext, { keepQuery = false } = {}) {
  const entries = collectPagesFromTarget(browserOrContext);
  const tabs = [];
  for (let i = 0; i < entries.length; i++) {
    const { contextIndex, page } = entries[i];
    const isClosed = typeof page.isClosed === "function" ? Boolean(page.isClosed()) : false;
    let rawUrl = "";
    try {
      rawUrl = typeof page.url === "function" ? page.url() : "";
    } catch {
      rawUrl = "";
    }
    let title = "";
    if (!isClosed && typeof page.title === "function") {
      try {
        title = await Promise.race([
          page.title(),
          new Promise((resolve) => setTimeout(() => resolve(""), 1500)),
        ]);
      } catch {
        title = "";
      }
    }
    tabs.push({
      index: i,
      contextIndex,
      title: String(title || "").trim(),
      url: stripUrlQuery(rawUrl, keepQuery),
      isClosed,
    });
  }
  return tabs;
}

/**
 * Find open tabs matching substring/RegExp against URL and/or title.
 * Returns matching tab metadata enriched with the live `page` handle.
 */
export async function findTabs(
  browserOrContext,
  { match, url, title, keepQuery = false } = {}
) {
  const entries = collectPagesFromTarget(browserOrContext);
  const tabs = await listTabs(browserOrContext, { keepQuery });
  const results = [];
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    const rawUrl = typeof entries[i]?.page?.url === "function" ? entries[i].page.url() : tab.url;
    if (url && !matchesTabFilter(rawUrl, url) && !matchesTabFilter(tab.url, url)) continue;
    if (title && !matchesTabFilter(tab.title, title)) continue;
    if (
      match &&
      !matchesTabFilter(rawUrl, match) &&
      !matchesTabFilter(tab.url, match) &&
      !matchesTabFilter(tab.title, match)
    ) {
      continue;
    }
    results.push({ ...tab, page: entries[i].page });
  }
  return results;
}

const ERROR_EVENT_KINDS = new Set(["console_error", "pageerror", "requestfailed", "http_error"]);

function redactUrlsInText(text, maxLen = 240) {
  return String(text || "")
    .replace(/\b(https?:\/\/[^\s?#"'<>]+)\?[^\s#"'<>]*/gi, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Attach a bounded, secret-safe, cursor-based diagnostic event collector to a Playwright Page.
 * Captures console errors/warnings, uncaught pageerrors, request failures, HTTP >= 400 responses,
 * and (optionally) XHR/fetch/document 2xx/3xx metadata without query strings or bodies.
 */
export function createEventCollector(
  page,
  { maxEvents = 200, maxNetworkErrors = 25, captureOkResponses = true, trackWarnings = true } = {}
) {
  let seq = 0;
  let consumedSeq = 0;
  let evictedBeforeSeq = 0;
  const buffer = [];
  const networkErrors = [];

  const pushEvent = (entry) => {
    seq += 1;
    const item = { seq, ...entry, at: new Date().toISOString() };
    buffer.push(item);
    if (buffer.length > maxEvents) {
      const removed = buffer.splice(0, buffer.length - maxEvents);
      if (removed.length > 0) {
        evictedBeforeSeq = removed[removed.length - 1].seq;
      }
    }
    if (entry.kind === "requestfailed" || entry.kind === "http_error") {
      networkErrors.push(item);
      if (networkErrors.length > maxNetworkErrors) {
        networkErrors.splice(0, networkErrors.length - maxNetworkErrors);
      }
    }
  };

  if (page && typeof page.on === "function") {
    page.on("console", (msg) => {
      const type = typeof msg.type === "function" ? msg.type() : "";
      if (type !== "error" && !(trackWarnings && type === "warning")) return;
      const text = redactUrlsInText(typeof msg.text === "function" ? msg.text() : msg);
      pushEvent({
        kind: type === "error" ? "console_error" : "console_warn",
        text,
      });
    });

    page.on("pageerror", (err) => {
      pushEvent({
        kind: "pageerror",
        text: redactUrlsInText(err?.message || err),
      });
    });

    page.on("requestfailed", (req) => {
      pushEvent({
        kind: "requestfailed",
        method: req.method(),
        url: stripUrlQuery(req.url()),
        error: req.failure()?.errorText || "unknown",
      });
    });

    page.on("response", (res) => {
      const status = res.status();
      const req = res.request();
      const method = req.method();
      const cleanUrl = stripUrlQuery(res.url());
      if (status >= 400) {
        pushEvent({
          kind: "http_error",
          status,
          method,
          url: cleanUrl,
        });
      } else if (captureOkResponses) {
        const resourceType = typeof req.resourceType === "function" ? req.resourceType() : "";
        if (resourceType === "xhr" || resourceType === "fetch" || resourceType === "document") {
          pushEvent({
            kind: "http_ok",
            status,
            method,
            resourceType,
            url: cleanUrl,
          });
        }
      }
    });
  }

  const getCursor = () => seq;

  const drainEvents = ({
    afterSeq,
    urlPattern,
    onlyErrors = true,
    clear = false,
    limit = 50,
  } = {}) => {
    const effectiveAfter = afterSeq !== undefined && afterSeq !== null ? Number(afterSeq) : consumedSeq;
    const matcher =
      urlPattern instanceof RegExp
        ? (s) => urlPattern.test(s)
        : urlPattern
          ? (s) => s.includes(String(urlPattern))
          : null;

    const matched = [];
    for (const ev of buffer) {
      if (ev.seq <= effectiveAfter) continue;
      if (onlyErrors && !ERROR_EVENT_KINDS.has(ev.kind)) continue;
      if (matcher && !matcher(ev.url || ev.text || "")) continue;
      matched.push(ev);
    }

    const cappedLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    const truncated = evictedBeforeSeq > effectiveAfter || matched.length > cappedLimit;
    const events = matched.length > cappedLimit ? matched.slice(-cappedLimit) : matched;
    if (clear) {
      consumedSeq = seq;
    }
    return { cursor: seq, events, truncated };
  };

  return { networkErrors, getCursor, drainEvents };
}

/**
 * Connect directly to a pw-chrome session (Tab Group) or all-tabs (CDP) connection via Playwright pipe (~1ms/op).
 *
 * `disconnect()` closes only the script-side pipe client (tabs stay open).
 * `detach()` disconnects and runs `pw-chrome detach`:
 *   - session mode: defaults to `closeTabs: true`
 *   - all-tabs mode: defaults to `closeTabs: false` and refuses `closeTabs: true`
 */
export async function connectSession({
  profile,
  allTabs = false,
  allowAllProfiles = false,
  tab,
  cdpUrl,
  browser: browserChannel,
  userDataDir,
  session,
  foreground = false,
  keepOpen = false,
  handoff = false,
  resume = false,
  allowPersonal = false,
  extraArgs = [],
  pwChromeBin,
  cwd = process.cwd(),
  url,
  waitUntil = "domcontentloaded",
  navTimeoutMs = 30000,
  pageIndex = 0,
  tabMatch,
  trackNetworkErrors = true,
  trackEvents = true,
  maxEvents = 200,
  maxNetworkErrors = 25,
  captureOkResponses = true,
} = {}) {
  const isAllTabsReq = Boolean(allTabs || cdpUrl || profile === "@all");
  const info = getEndpointInfo({
    profile,
    allTabs,
    allowAllProfiles,
    tab: isAllTabsReq ? (tab !== undefined ? tab : undefined) : undefined,
    tabMatch: isAllTabsReq ? tabMatch : undefined,
    cdpUrl,
    browser: browserChannel,
    userDataDir,
    session,
    foreground,
    keepOpen,
    handoff,
    resume,
    allowPersonal,
    extraArgs,
    pwChromeBin,
    cwd,
  });

  const isAllTabs = info.mode === "all-tabs";
  const pw = require(info.playwright_lib);
  const browser = await pw.chromium.connect(info.endpoint);
  const context = browser.contexts()[0] || (await browser.newContext());
  const allEntries = collectPagesFromTarget(browser);
  const pages = allEntries.map((e) => e.page);

  let page;
  if (isAllTabs && info.target && pages.length === 1) {
    // Broker's single-tab filtered CDP proxy already isolated the exact requested tab.
    page = pages[0];
  } else if (tabMatch) {
    const matched = await findTabs(browser, { match: tabMatch });
    if (matched.length === 0) {
      await browser.close().catch(() => {});
      throw new Error(
        `connectSession: no open tab matched ${String(tabMatch)} (inspected ${pages.length} tab(s))`
      );
    }
    page = matched[0].page;
  } else {
    page = pages[pageIndex] || pages[0] || (await context.newPage());
  }

  const collector =
    trackEvents && trackNetworkErrors
      ? createEventCollector(page, { maxEvents, maxNetworkErrors, captureOkResponses })
      : createEventCollector(null, { maxEvents, maxNetworkErrors, captureOkResponses });

  if (url) {
    await page.goto(url, { waitUntil, timeout: navTimeoutMs });
  }

  let closed = false;
  const disconnect = async () => {
    if (closed) return;
    closed = true;
    await browser.close().catch(() => {});
  };

  const detach = async ({ closeTabs } = {}) => {
    const effectiveClose = closeTabs === undefined ? !isAllTabs : Boolean(closeTabs);
    if (isAllTabs && effectiveClose) {
      throw new Error(
        "pw-helper detach: refusing closeTabs=true on all-tabs CDP session (would risk closing user tabs)"
      );
    }
    await disconnect();
    const args = ["detach", isAllTabs ? "@all" : profile, `--session=${info.session}`];
    if (effectiveClose) args.push("--close-tabs");
    const invocation = resolvePwChromeInvocation(pwChromeBin);
    execFileSync(invocation.command, [...invocation.prefixArgs, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  };

  return {
    browser,
    context,
    page,
    pages,
    info,
    listTabs: (opts) => listTabs(browser, opts),
    findTabs: (opts) => findTabs(browser, opts),
    networkErrors: collector.networkErrors,
    getEventCursor: collector.getCursor,
    drainEvents: collector.drainEvents,
    disconnect,
    detach,
  };
}

/**
 * Scroll a locator into view via DOM API (immune to background tab rAF throttling).
 */
export async function safeScroll(locator, { block = "center", inline = "nearest" } = {}) {
  await locator.evaluate(
    (el, opts) => {
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: opts.block, inline: opts.inline, behavior: "instant" });
      }
    },
    { block, inline }
  );
}

/**
 * Background-safe click:
 * - On hidden background tabs (`document.hidden === true`), Chromium's compositor silently
 *   drops synthetic CDP mouse events even with `{ force: true }`, so `mode: "auto"` uses
 *   DOM `.click()` (falling back to `MouseEvent("click")`) directly.
 * - On visible tabs (`document.hidden === false`), uses `locator.click({ force: true })`
 *   for a trusted CDP click and falls back to DOM `.click()` on error.
 */
export async function safeClick(locator, { timeout = 8000, scroll = true, mode = "auto" } = {}) {
  await locator.waitFor({ state: "attached", timeout });
  if (scroll) {
    await safeScroll(locator).catch(() => {});
  }

  const domClick = () =>
    locator.evaluate((el) => {
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      }
      if (typeof el.focus === "function") {
        try {
          el.focus({ preventScroll: true });
        } catch {}
      }
      if (typeof el.click === "function") {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }));
      }
    });

  if (mode === "dom") {
    await domClick();
    return;
  }

  if (mode === "auto") {
    const isHidden = await locator
      .evaluate((el) => Boolean(el.ownerDocument?.hidden))
      .catch(() => false);
    if (isHidden) {
      await domClick();
      return;
    }
  }

  try {
    await locator.click({ force: true, timeout: Math.min(timeout, 5000) });
  } catch {
    await domClick();
  }
}

/**
 * Trigger a popup (window.open or <a target="_blank">) and open the captured URL via
 * `page.context().newPage()` so it is 100% Playwright-controlled under Playwright Extension.
 */
export async function openPopupAsPage(
  page,
  triggerFn,
  { timeout = 10000, waitUntil = "domcontentloaded", interceptAnchor = true } = {}
) {
  const rawFrames = typeof page.frames === "function" ? page.frames() : [];
  const frames = rawFrames.length > 0 ? rawFrames : [page];
  const hookedFrames = [];

  for (const frame of frames) {
    try {
      await frame.evaluate((hookAnchor) => {
        if (window.__pwHelperOrigOpen) return;
        window.__pwHelperPopupUrls = [];
        window.__pwHelperOrigOpen = window.open;
        window.open = function (url) {
          if (url) {
            try {
              window.__pwHelperPopupUrls.push(new URL(String(url), location.href).href);
            } catch {
              window.__pwHelperPopupUrls.push(String(url));
            }
          }
          const stub = { closed: false, focus() {}, blur() {}, close() { this.closed = true; } };
          stub.location = {
            set href(v) {
              if (v) {
                try {
                  window.__pwHelperPopupUrls.push(new URL(String(v), location.href).href);
                } catch {
                  window.__pwHelperPopupUrls.push(String(v));
                }
              }
            },
            get href() {
              return window.__pwHelperPopupUrls[window.__pwHelperPopupUrls.length - 1] || "";
            },
          };
          return stub;
        };
        if (hookAnchor) {
          window.__pwHelperAnchorListener = (ev) => {
            const a = ev.target && ev.target.closest ? ev.target.closest('a[target="_blank"][href]') : null;
            if (!a) return;
            const href = a.href || a.getAttribute("href");
            if (!href || href.startsWith("javascript:")) return;
            ev.preventDefault();
            try {
              window.__pwHelperPopupUrls.push(new URL(href, location.href).href);
            } catch {
              window.__pwHelperPopupUrls.push(href);
            }
          };
          document.addEventListener("click", window.__pwHelperAnchorListener, true);
        }
      }, interceptAnchor);
      hookedFrames.push(frame);
    } catch {
      // Cross-origin or detached frames are skipped gracefully.
    }
  }

  let capturedUrl = "";
  try {
    const directRet = await triggerFn();
    if (typeof directRet === "string" && /^https?:\/\//i.test(directRet)) {
      capturedUrl = directRet;
    }

    const deadline = Date.now() + timeout;
    while (!capturedUrl && Date.now() < deadline) {
      for (const frame of hookedFrames) {
        try {
          const urls = await frame.evaluate(() => {
            const arr = Array.isArray(window.__pwHelperPopupUrls) ? window.__pwHelperPopupUrls : [];
            return arr.slice();
          });
          if (urls.length > 0) {
            capturedUrl = urls[urls.length - 1];
            break;
          }
        } catch {
          // Frame may have navigated or detached.
        }
      }
      if (!capturedUrl) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  } finally {
    for (const frame of hookedFrames) {
      try {
        await frame.evaluate(() => {
          if (window.__pwHelperOrigOpen) {
            window.open = window.__pwHelperOrigOpen;
            delete window.__pwHelperOrigOpen;
          }
          if (window.__pwHelperAnchorListener) {
            document.removeEventListener("click", window.__pwHelperAnchorListener, true);
            delete window.__pwHelperAnchorListener;
          }
          delete window.__pwHelperPopupUrls;
        });
      } catch {
        // Ignore frames that navigated away.
      }
    }
  }

  if (!capturedUrl) {
    throw new Error(`openPopupAsPage: no popup URL captured within ${timeout}ms`);
  }

  const popupPage = await page.context().newPage();
  await popupPage.goto(capturedUrl, { waitUntil, timeout: Math.max(timeout, 30000) });
  return popupPage;
}

/**
 * Dump a compact, secret-safe page DOM summary for fast selector discovery.
 * Never returns input values or URL query strings unless `keepQuery: true`.
 * Pass `scope` (CSS selector, e.g. `.arco-modal` or `form`) to restrict inspection to a subtree.
 */
export async function probePage(
  page,
  { maxItems = 40, includeFrames = true, keepQuery = false, scope = "" } = {}
) {
  const probeFrame = async (frame) => {
    return frame.evaluate(
      ({ limit, keepQ, scopeSelector }) => {
        const cleanUrl = (raw) => {
          if (!raw || keepQ) return raw || "";
          try {
            const u = new URL(raw, location.href);
            return `${u.origin}${u.pathname}`;
          } catch {
            return String(raw).split("?")[0].split("#")[0];
          }
        };
        const isVisible = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const norm = (s, max = 80) => String(s || "").replace(/\s+/g, " ").trim().slice(0, max);

        let root = document;
        let scopeFound = true;
        if (scopeSelector) {
          try {
            root = document.querySelector(scopeSelector);
          } catch {
            root = null;
          }
          if (!root) {
            scopeFound = false;
            return {
              url: cleanUrl(location.href),
              title: norm(document.title, 120),
              scope: scopeSelector,
              scopeFound: false,
              headings: [],
              buttons: [],
              inputs: [],
              links: [],
              modals: [],
            };
          }
        }

        const headings = [...root.querySelectorAll("h1, h2, h3")]
          .filter(isVisible)
          .map((el) => norm(el.innerText))
          .filter(Boolean)
          .slice(0, Math.min(limit, 20));

        const buttons = [...root.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')]
          .filter(isVisible)
          .map((el) => {
            const item = {
              text: norm(el.innerText || el.value || el.getAttribute("aria-label") || ""),
            };
            if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
            if (el.id) item.id = el.id;
            const testId = el.getAttribute("data-testid") || el.getAttribute("data-e2e");
            if (testId) item.testId = testId;
            return item;
          })
          .filter((b) => b.text || b.id || b.testId)
          .slice(0, limit);

        const inputs = [...root.querySelectorAll('input, textarea, select, [role="combobox"]')]
          .filter((el) => el.type !== "hidden" && isVisible(el))
          .map((el) => {
            const item = {
              tag: el.tagName.toLowerCase(),
              type: el.type || el.getAttribute("role") || "",
            };
            if (el.name) item.name = el.name;
            if (el.id) item.id = el.id;
            const ph = norm(el.getAttribute("placeholder") || "", 60);
            if (ph) item.placeholder = ph;
            const aria = norm(el.getAttribute("aria-label") || "", 60);
            if (aria) item.ariaLabel = aria;
            if (el.disabled) item.disabled = true;
            if (el.type === "checkbox" || el.type === "radio") {
              item.checked = Boolean(el.checked);
            } else {
              item.hasValue = Boolean(el.value);
            }
            return item;
          })
          .slice(0, limit);

        const links = [...root.querySelectorAll("a[href]")]
          .filter(isVisible)
          .map((el) => {
            const item = {
              text: norm(el.innerText || el.getAttribute("aria-label") || "", 60),
              href: cleanUrl(el.href),
            };
            if (el.target) item.target = el.target;
            return item;
          })
          .filter((l) => l.text || l.href)
          .slice(0, limit);

        const modalNodes = [...root.querySelectorAll('[role="dialog"], .arco-modal, .ant-modal')];
        if (root !== document && typeof root.matches === "function" && root.matches('[role="dialog"], .arco-modal, .ant-modal')) {
          modalNodes.unshift(root);
        }
        const modals = modalNodes
          .filter(isVisible)
          .map((dlg) => ({
            title: norm(dlg.querySelector("h1, h2, h3, .arco-modal-title, .ant-modal-title")?.innerText || "", 80),
            buttons: [...dlg.querySelectorAll("button")]
              .filter(isVisible)
              .map((b) => norm(b.innerText, 40))
              .filter(Boolean)
              .slice(0, 10),
          }))
          .slice(0, 5);

        const out = {
          url: cleanUrl(location.href),
          title: norm(document.title, 120),
          headings,
          buttons,
          inputs,
          links,
          modals,
        };
        if (scopeSelector) {
          out.scope = scopeSelector;
          out.scopeFound = scopeFound;
        }
        return out;
      },
      { limit: maxItems, keepQ: keepQuery, scopeSelector: scope || "" }
    );
  };

  const main = await probeFrame(page);
  if (!includeFrames) {
    return main;
  }

  const childFrames = [];
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const fInfo = await probeFrame(frame);
      if (fInfo.buttons.length || fInfo.inputs.length || fInfo.modals.length) {
        childFrames.push({
          name: frame.name() || "",
          url: fInfo.url,
          buttons: fInfo.buttons,
          inputs: fInfo.inputs,
          modals: fInfo.modals,
        });
      }
    } catch {
      childFrames.push({
        name: frame.name() || "",
        url: stripUrlQuery(frame.url(), keepQuery),
        inaccessible: true,
      });
    }
  }
  return { ...main, frames: childFrames };
}

function indexByKey(items, keyFn) {
  const map = new Map();
  const seenCounts = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const base = keyFn(item);
    const n = (seenCounts.get(base) || 0) + 1;
    seenCounts.set(base, n);
    const key = n === 1 ? base : `${base}#${n}`;
    map.set(key, item);
  }
  return map;
}

function diffIndexedList(prevItems, currItems, keyFn) {
  const prevMap = indexByKey(prevItems, keyFn);
  const currMap = indexByKey(currItems, keyFn);
  const added = [];
  const removed = [];
  const changed = [];

  for (const [k, item] of currMap.entries()) {
    if (!prevMap.has(k)) {
      added.push(item);
    } else {
      const prevItem = prevMap.get(k);
      if (JSON.stringify(prevItem) !== JSON.stringify(item)) {
        changed.push({ key: k, from: prevItem, to: item });
      }
    }
  }
  for (const [k, item] of prevMap.entries()) {
    if (!currMap.has(k)) {
      removed.push(item);
    }
  }
  return { added, removed, changed };
}

/**
 * Compute a compact incremental diff between two `probePage()` snapshots.
 * Returns `{ changed: false, url }` when nothing changed (saving token overhead across steps).
 */
export function diffProbe(prev, curr) {
  if (!prev || typeof prev !== "object") {
    return { changed: true, full: true, snapshot: curr };
  }
  const diff = {};
  if (prev.url !== curr.url) diff.urlChanged = { from: prev.url, to: curr.url };
  if (prev.title !== curr.title) diff.titleChanged = { from: prev.title, to: curr.title };

  const prevHeads = new Set(prev.headings || []);
  const currHeads = new Set(curr.headings || []);
  const addedHeadings = [...currHeads].filter((h) => !prevHeads.has(h));
  const removedHeadings = [...prevHeads].filter((h) => !currHeads.has(h));
  if (addedHeadings.length) diff.addedHeadings = addedHeadings;
  if (removedHeadings.length) diff.removedHeadings = removedHeadings;

  const btnDiff = diffIndexedList(prev.buttons, curr.buttons, (b) => b.id || b.testId || b.text || "button");
  if (btnDiff.added.length) diff.addedButtons = btnDiff.added;
  if (btnDiff.removed.length) diff.removedButtons = btnDiff.removed;
  if (btnDiff.changed.length) diff.changedButtons = btnDiff.changed;

  const inputDiff = diffIndexedList(
    prev.inputs,
    curr.inputs,
    (i) => i.id || i.name || i.ariaLabel || i.placeholder || `${i.tag}:${i.type}`
  );
  if (inputDiff.added.length) diff.addedInputs = inputDiff.added;
  if (inputDiff.removed.length) diff.removedInputs = inputDiff.removed;
  if (inputDiff.changed.length) diff.changedInputs = inputDiff.changed;

  if (JSON.stringify(prev.modals || []) !== JSON.stringify(curr.modals || [])) {
    diff.modalsChanged = { from: prev.modals || [], to: curr.modals || [] };
  }

  if (Array.isArray(prev.frames) || Array.isArray(curr.frames)) {
    const prevFrames = prev.frames || [];
    const currFrames = curr.frames || [];
    if (JSON.stringify(prevFrames) !== JSON.stringify(currFrames)) {
      diff.framesChanged = {
        fromCount: prevFrames.length,
        toCount: currFrames.length,
        frames: currFrames,
      };
    }
  }

  const changed = Object.keys(diff).length > 0;
  return changed ? { changed: true, url: curr.url, ...diff } : { changed: false, url: curr.url };
}

/**
 * Stateful probe tracker: returns full snapshot on first call (or `{ full: true }`),
 * and compact `diffProbe()` output on subsequent calls.
 */
export function createProbeTracker(page, defaultOpts = {}) {
  let lastSnap = null;
  return {
    async snapshot(opts = {}) {
      const { full = false, ...probeOpts } = opts;
      const curr = await probePage(page, { ...defaultOpts, ...probeOpts });
      const prev = lastSnap;
      lastSnap = curr;
      if (full || !prev) {
        return { full: true, snapshot: curr };
      }
      return { full: false, ...diffProbe(prev, curr) };
    },
    reset() {
      lastSnap = null;
    },
    last() {
      return lastSnap;
    },
  };
}

/**
 * Capture compact structured failure diagnostics (DOM summary + text snippet + recent network errors + screenshot).
 */
export async function captureFailureDiag(
  page,
  { screenshotPath, networkErrors = [], maxItems = 25, keepQuery = false } = {}
) {
  const diag = {
    ok: false,
    timestamp: new Date().toISOString(),
    url: "",
    title: "",
    screenshotPath: null,
    textSnippet: "",
    visibleButtons: [],
    modals: [],
    frameCount: 0,
    networkErrors: Array.isArray(networkErrors) ? networkErrors.slice(-10) : [],
  };

  if (!page) return diag;

  try {
    diag.url = stripUrlQuery(page.url(), keepQuery);
    diag.title = await page.title().catch(() => "");
    diag.frameCount = page.frames().length;
  } catch {
    // Page may be closed.
  }

  if (screenshotPath) {
    try {
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, timeout: 10000 });
      diag.screenshotPath = screenshotPath;
    } catch (err) {
      diag.screenshotError = err.message;
    }
  }

  try {
    const probed = await probePage(page, { maxItems, includeFrames: true, keepQuery });
    diag.visibleButtons = probed.buttons.map((b) => b.text).filter(Boolean);
    diag.modals = probed.modals;
    diag.frames = (probed.frames || []).map((f) => ({
      name: f.name,
      url: f.url,
      buttons: (f.buttons || []).map((b) => b.text).filter(Boolean).slice(0, 10),
    }));
  } catch (err) {
    diag.probeError = err.message;
  }

  try {
    diag.textSnippet = await page.evaluate(() =>
      String(document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 600)
    );
  } catch {
    // Ignore evaluation errors on closed pages.
  }

  return diag;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Resumable step runner with JSON checkpointing and automatic failure diagnostics.
 *
 * - Skips steps already marked `ok: true` in `checkpointFile`.
 * - If `fromStep` (step name or 0-based index) is given, skips steps before it and
 *   forces re-execution from `fromStep` onward.
 */
export async function runSteps(
  steps,
  {
    checkpointFile,
    fromStep,
    page,
    diagDir,
    networkErrors = [],
    getEventCursor,
    drainEvents,
    state = {},
    onStepDone,
  } = {}
) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("runSteps: `steps` must be a non-empty array");
  }

  let checkpoint = { completed: {}, state: {} };
  if (checkpointFile && fs.existsSync(checkpointFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        checkpoint = {
          completed: parsed.completed && typeof parsed.completed === "object" ? parsed.completed : {},
          state: parsed.state && typeof parsed.state === "object" ? parsed.state : {},
        };
      }
    } catch {
      // Ignore corrupt checkpoint and start cleanly.
    }
  }

  let startIndex = -1;
  if (fromStep !== undefined && fromStep !== null && fromStep !== "") {
    if (typeof fromStep === "number") {
      startIndex = fromStep;
    } else if (/^\d+$/.test(String(fromStep))) {
      startIndex = Number(fromStep);
    } else {
      startIndex = steps.findIndex((s) => s.name === fromStep);
    }
    if (startIndex < 0 || startIndex >= steps.length) {
      throw new Error(
        `runSteps: unknown fromStep=${JSON.stringify(fromStep)}; valid steps: ${steps.map((s) => s.name).join(", ")}`
      );
    }
  }

  const sharedState = { ...checkpoint.state, ...state };
  const summary = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step?.name || typeof step.run !== "function") {
      throw new Error(`runSteps: step[${i}] must have { name, run }`);
    }

    const beforeFromStep = startIndex >= 0 && i < startIndex;
    const alreadyDone = startIndex < 0 && checkpoint.completed[step.name]?.ok === true;
    if (beforeFromStep || alreadyDone) {
      const entry = {
        name: step.name,
        status: "skipped",
        reason: beforeFromStep ? "before_from_step" : "checkpoint",
        result: checkpoint.completed[step.name]?.result,
      };
      summary.push(entry);
      if (onStepDone) await onStepDone(entry);
      continue;
    }

    const startedAt = Date.now();
    const stepStartSeq = typeof getEventCursor === "function" ? getEventCursor() : undefined;
    try {
      const result = await step.run({
        state: sharedState,
        stepIndex: i,
        stepName: step.name,
        completed: checkpoint.completed,
        stepStartSeq,
      });
      const durationMs = Date.now() - startedAt;
      checkpoint.completed[step.name] = {
        ok: true,
        at: new Date().toISOString(),
        durationMs,
        result: result === undefined ? null : result,
      };
      checkpoint.state = sharedState;
      delete checkpoint.lastError;
      if (checkpointFile) {
        writeJsonAtomic(checkpointFile, checkpoint);
      }
      const entry = { name: step.name, status: "passed", durationMs, result };
      summary.push(entry);
      if (onStepDone) await onStepDone(entry);
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const safeName = step.name.replace(/[^A-Za-z0-9._-]+/g, "_");
      const screenshotPath = diagDir ? path.join(diagDir, `fail_${safeName}.png`) : undefined;
      const diag = page
        ? await captureFailureDiag(page, { screenshotPath, networkErrors })
        : { ok: false, timestamp: new Date().toISOString(), networkErrors: networkErrors.slice(-10) };
      if (typeof drainEvents === "function") {
        const drained = drainEvents({ afterSeq: stepStartSeq, onlyErrors: true, clear: false, limit: 20 });
        diag.stepEvents = drained.events;
      }

      checkpoint.state = sharedState;
      checkpoint.lastError = {
        step: step.name,
        message: err?.message || String(err),
        durationMs,
        diag,
      };
      if (checkpointFile) {
        writeJsonAtomic(checkpointFile, checkpoint);
      }
      if (diagDir) {
        writeJsonAtomic(path.join(diagDir, `fail_${safeName}.json`), checkpoint.lastError);
      }

      const wrapped = new Error(`Step "${step.name}" failed after ${durationMs}ms: ${err?.message || err}`);
      wrapped.step = step.name;
      wrapped.diag = diag;
      wrapped.cause = err;
      throw wrapped;
    }
  }

  return { ok: true, steps: summary, state: sharedState };
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-frames") {
      flags.frames = false;
    } else if (a === "--keep-query") {
      flags.keepQuery = true;
    } else if (a === "--all-tabs") {
      flags.allTabs = true;
    } else if (a === "--allow-all-profiles") {
      flags.allowAllProfiles = true;
    } else if (a === "--resume") {
      flags.resume = true;
    } else if (a === "--foreground") {
      flags.foreground = true;
    } else if (a === "--keep-open") {
      flags.keepOpen = true;
    } else if (a === "--handoff") {
      flags.handoff = true;
    } else if (a === "--allow-personal" || a === "--allow-protected") {
      flags.allowPersonal = true;
    } else if (a.startsWith("--cdp-url=")) {
      flags.cdpUrl = a.slice("--cdp-url=".length);
      flags.allTabs = true;
    } else if (a === "--cdp-url" && argv[i + 1]) {
      flags.cdpUrl = argv[++i];
      flags.allTabs = true;
    } else if (a.startsWith("--browser=")) {
      flags.browser = a.slice("--browser=".length);
    } else if (a === "--browser" && argv[i + 1]) {
      flags.browser = argv[++i];
    } else if (a.startsWith("--session=")) {
      flags.session = a.slice("--session=".length);
    } else if (a === "--session" && argv[i + 1]) {
      flags.session = argv[++i];
    } else if (a.startsWith("--url=")) {
      flags.url = a.slice("--url=".length);
    } else if (a === "--url" && argv[i + 1]) {
      flags.url = argv[++i];
    } else if (a.startsWith("--scope=")) {
      flags.scope = a.slice("--scope=".length);
    } else if (a === "--scope" && argv[i + 1]) {
      flags.scope = argv[++i];
    } else if (a.startsWith("--tab=")) {
      flags.tab = a.slice("--tab=".length);
    } else if (a === "--tab" && argv[i + 1]) {
      flags.tab = argv[++i];
    } else if (a.startsWith("--tab-match=")) {
      flags.tabMatch = a.slice("--tab-match=".length);
    } else if (a === "--tab-match" && argv[i + 1]) {
      flags.tabMatch = argv[++i];
    } else if (a.startsWith("--match=")) {
      flags.match = a.slice("--match=".length);
    } else if (a === "--match" && argv[i + 1]) {
      flags.match = argv[++i];
    } else if (a.startsWith("--limit=")) {
      flags.limit = Number(a.slice("--limit=".length));
    } else if (a === "--limit" && argv[i + 1]) {
      flags.limit = Number(argv[++i]);
    } else if (a.startsWith("--max=")) {
      flags.max = Number(a.slice("--max=".length));
    } else if (a === "--max" && argv[i + 1]) {
      flags.max = Number(argv[++i]);
    } else if (a === "-h" || a === "--help") {
      flags.help = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function runCli(argv) {
  const { positional, flags } = parseCliArgs(argv);
  const cmd = positional[0];
  if (flags.help || !cmd || (cmd !== "probe" && cmd !== "tabs")) {
    console.log(
      [
        "Usage:",
        "  node pw-helper.mjs probe <profile|@all> [--all-tabs] [--allow-all-profiles] [--resume] [--tab=<idx>] [--tab-match=<substr>] [--session=<slug>] [--url=<url>] [--scope=<css>] [--no-frames] [--max=40]",
        "  node pw-helper.mjs tabs [@all|<profile>] [--all-tabs] [--allow-all-profiles] [--session=<slug>] [--match=<substr>] [--keep-query]",
        "",
        "probe: Probes the selected page (or CSS subtree via --scope) and child frames, outputting a compact, secret-safe JSON summary.",
        "tabs:  Lists open tabs (defaults to @all browser-wide CDP mode when no <profile> is given), with optional --match filtering.",
      ].join("\n")
    );
    process.exit(flags.help ? 0 : 2);
  }

  if (cmd === "tabs") {
    const target = positional[1];
    const useAllTabs = Boolean(flags.allTabs || flags.cdpUrl || !target || target === "@all");
    if (useAllTabs) {
      // Zero-freeze path: query the lightweight CDP broker directly via `pw-chrome tabs --json`.
      const invocation = resolvePwChromeInvocation();
      const args = ["tabs", "--json"];
      if (flags.allowAllProfiles || flags.allowPersonal) args.push("--allow-all-profiles");
      if (flags.cdpUrl) args.push(`--cdp-url=${flags.cdpUrl}`);
      if (flags.browser) args.push(`--browser=${flags.browser}`);
      if (flags.match) args.push(`--match=${flags.match}`);
      if (Number.isFinite(flags.limit) && flags.limit > 0) args.push(`--limit=${flags.limit}`);
      if (flags.keepQuery) args.push("--keep-query");
      const out = execFileSync(invocation.command, [...invocation.prefixArgs, ...args], {
        encoding: "utf8",
        timeout: 45000,
        stdio: ["ignore", "pipe", "inherit"],
      });
      process.stdout.write(out);
      return;
    }

    const conn = await connectSession({
      profile: target,
      browser: flags.browser,
      session: flags.session,
      resume: Boolean(flags.resume),
      allowPersonal: Boolean(flags.allowPersonal),
      trackNetworkErrors: false,
      trackEvents: false,
    });
    try {
      const keepQuery = Boolean(flags.keepQuery);
      const rawTabs = flags.match
        ? (await conn.findTabs({ match: flags.match, keepQuery })).map(({ page: _p, ...meta }) => meta)
        : await conn.listTabs({ keepQuery });
      console.log(
        JSON.stringify(
          {
            session: conn.info.session,
            mode: conn.info.mode,
            profile: conn.info.profile_name,
            count: rawTabs.length,
            tabs: rawTabs,
          },
          null,
          2
        )
      );
    } finally {
      await conn.disconnect();
    }
    return;
  }

  const profile = positional[1];
  const useAllTabs = Boolean(flags.allTabs || flags.cdpUrl || profile === "@all");
  if (!useAllTabs && !profile) {
    console.error("pw-helper probe: <profile> (or @all / --all-tabs) is required");
    process.exit(2);
  }

  const parsedTabIndex =
    flags.tab !== undefined && /^\d+$/.test(String(flags.tab)) ? Number(flags.tab) : 0;
  const conn = await connectSession({
    profile: useAllTabs ? "@all" : profile,
    allTabs: useAllTabs,
    allowAllProfiles: Boolean(flags.allowAllProfiles || flags.allowPersonal),
    tab: useAllTabs ? flags.tab : undefined,
    cdpUrl: flags.cdpUrl,
    browser: flags.browser,
    session: flags.session,
    url: flags.url,
    pageIndex: parsedTabIndex,
    tabMatch: flags.tabMatch,
    foreground: Boolean(flags.foreground),
    keepOpen: Boolean(flags.keepOpen),
    handoff: Boolean(flags.handoff),
    resume: Boolean(flags.resume),
    allowPersonal: Boolean(flags.allowPersonal),
    trackNetworkErrors: false,
    trackEvents: false,
  });
  try {
    const summary = await probePage(conn.page, {
      maxItems: Number.isFinite(flags.max) && flags.max > 0 ? flags.max : 40,
      includeFrames: flags.frames !== false,
      keepQuery: Boolean(flags.keepQuery),
      scope: flags.scope || "",
    });
    console.log(
      JSON.stringify(
        {
          session: conn.info.session,
          mode: conn.info.mode,
          profile: conn.info.profile_name,
          ...summary,
        },
        null,
        2
      )
    );
  } finally {
    await conn.disconnect();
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
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
