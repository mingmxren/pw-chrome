const statusPill = document.getElementById("statusPill");
const statusText = document.getElementById("statusText");
const profileSubtitle = document.getElementById("profileSubtitle");
const openTabsCount = document.getElementById("openTabsCount");
const attachedCount = document.getElementById("attachedCount");
const managedSub = document.getElementById("managedSub");
const sessionsCard = document.getElementById("sessionsCard");
const sessionsList = document.getElementById("sessionsList");
const sessionCountChip = document.getElementById("sessionCountChip");
const setupCard = document.getElementById("setupCard");
const copyCmdBtn = document.getElementById("copyCmdBtn");
const copyCmdLabel = document.getElementById("copyCmdLabel");
const errorBox = document.getElementById("errorBox");
const toggleBtn = document.getElementById("toggleBtn");
const iconPause = document.getElementById("iconPause");
const iconPlay = document.getElementById("iconPlay");
const iconRefresh = document.getElementById("iconRefresh");
const toggleLabel = document.getElementById("toggleLabel");
const detachBtn = document.getElementById("detachBtn");
const footerMeta = document.getElementById("footerMeta");
const copyIdBtn = document.getElementById("copyIdBtn");
const extIdShort = document.getElementById("extIdShort");
const permBar = document.getElementById("permBar");
const downloadsEnableBtn = document.getElementById("downloadsEnableBtn");
const downloadsGrantedBadge = document.getElementById("downloadsGrantedBadge");

const SVG_NS = "http://www.w3.org/2000/svg";
const GROUP_COLOR_HEX = {
  blue: "#2563eb",
  green: "#10b981",
  orange: "#f97316",
  purple: "#8b5cf6",
  cyan: "#06b6d4",
  pink: "#ec4899",
  yellow: "#eab308",
  red: "#ef4444",
  grey: "#94a3b8",
};
const AGENT_LABELS = {
  antigravity: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  cli: "CLI",
};

let currentState = null;
let renderSeq = 0;
let actionError = "";
let copyCmdTimer = null;
let copyIdTimer = null;
let copyIdFlashActive = false;
let portConnected = false;

// Keyed DOM reconciliation map: sessionName -> CardView (avoids tearing down DOM on updates)
const cardViews = new Map();

toggleBtn.disabled = true;

function shortId(id) {
  if (!id || id.length <= 14) return id || "-";
  return `${id.slice(0, 7)}…${id.slice(-6)}`;
}

function shortConv(id) {
  if (!id) return "";
  return id.length <= 8 ? id : id.slice(0, 8);
}

function formatHostPath(rawUrl) {
  if (!rawUrl) return "about:blank";
  try {
    const u = new URL(rawUrl);
    if (u.protocol === "http:" || u.protocol === "https:") {
      const p = u.pathname && u.pathname !== "/" ? u.pathname : "";
      return `${u.host}${p}`;
    }
    if (u.host || u.protocol === "file:") {
      return `${u.protocol}//${u.host}${u.pathname || ""}`;
    }
    return `${u.protocol}${u.pathname || ""}`;
  } catch {
    return rawUrl;
  }
}

function formatCountdown(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatRelativeAge(ts, now) {
  if (!ts) return "";
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.floor(min / 60)}h ago`;
}

function formatModeLabel(mode) {
  if (mode === "temp-group") return "Temp Group";
  if (mode === "keep-open") return "Keep Open";
  return "Existing Tab";
}

function formatAgentLabel(agent, subagent) {
  const base = AGENT_LABELS[String(agent || "").toLowerCase()] || String(agent || "CLI");
  return subagent ? `${base} · Sub` : base;
}

function updateLiveTtlText(el, session, now) {
  if (!Number.isFinite(session.expiresAt) || !session.expiresAt) {
    el.textContent = "No expiry";
    el.classList.remove("soon");
    return false;
  }
  const rem = session.expiresAt - now;
  const verb = session.mode === "temp-group" ? "close" : "detach";
  if (rem <= 0) {
    el.textContent = verb === "close" ? "Closing…" : "Detaching…";
    el.classList.add("soon");
    return true;
  }
  el.textContent = `${formatCountdown(rem)} · ${verb}`;
  el.classList.toggle("soon", rem <= 120_000);
  return false;
}

function updateActivityText(el, session, now) {
  const parts = [];
  if (session.deferredClose && session.attachedCount === 0) {
    parts.push("Detached · awaiting expiry");
  } else {
    const age = formatRelativeAge(session.lastActivityAt || session.createdAt, now);
    parts.push(age ? `Active ${age}` : "Active");
    if (session.lastMethod) parts.push(session.lastMethod);
  }
  if (session.mode === "existing-tab") {
    parts.push("never auto-closed");
  }
  el.textContent = parts.join(" · ");
}

function setActionIcon(mode) {
  iconPause.classList.toggle("hidden", mode !== "pause");
  iconPlay.classList.toggle("hidden", mode !== "play");
  iconRefresh.classList.toggle("hidden", mode !== "refresh");
}

function createCloseSvg() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.2");
  svg.setAttribute("stroke-linecap", "round");

  const p1 = document.createElementNS(SVG_NS, "path");
  p1.setAttribute("d", "M18 6 6 18");
  const p2 = document.createElementNS(SVG_NS, "path");
  p2.setAttribute("d", "m6 6 12 12");
  svg.append(p1, p2);
  return svg;
}

function renderErrorBox() {
  const msg = actionError || (currentState && !currentState.hostMissing ? currentState.lastError : "");
  if (msg) {
    errorBox.textContent = msg;
    errorBox.classList.add("visible");
  } else {
    errorBox.textContent = "";
    errorBox.classList.remove("visible");
  }
}

async function runAction(btn, msg, { refreshAfter = true } = {}) {
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  actionError = "";
  try {
    const res = await chrome.runtime.sendMessage(msg);
    if (res && res.ok === false) {
      actionError = res.error || "Action failed.";
    }
  } catch (err) {
    actionError = err?.message || String(err);
  } finally {
    if (btn) btn.disabled = false;
    if (refreshAfter) {
      await refresh();
    } else {
      renderErrorBox();
    }
  }
}

function createTabRowView(tabId) {
  const root = document.createElement("div");
  root.className = "session-tab";

  const focusBtn = document.createElement("button");
  focusBtn.type = "button";
  focusBtn.className = "tab-focus-btn";

  const tdot = document.createElement("span");
  tdot.className = "tab-state-dot";

  const ttext = document.createElement("div");
  ttext.className = "tab-text";

  const ttitle = document.createElement("div");
  ttitle.className = "tab-title";

  const turl = document.createElement("div");
  turl.className = "tab-url";

  ttext.append(ttitle, turl);
  focusBtn.append(tdot, ttext);
  focusBtn.addEventListener("click", () => {
    void runAction(focusBtn, { type: "popup.focusTab", tabId }, { refreshAfter: false });
  });

  const detBtn = document.createElement("button");
  detBtn.type = "button";
  detBtn.className = "icon-btn hidden";
  detBtn.title = "Detach debugger from this tab";
  detBtn.appendChild(createCloseSvg());
  detBtn.addEventListener("click", () => {
    void runAction(detBtn, { type: "popup.detachTab", tabId });
  });

  root.append(focusBtn, detBtn);
  return { root, focusBtn, tdot, ttitle, turl, detBtn };
}

function createSessionCardView(sessionName) {
  const root = document.createElement("div");
  root.className = "session-card";

  // Row 1: dot + name + mode badge + live countdown chip
  const top = document.createElement("div");
  top.className = "session-top";
  const idWrap = document.createElement("div");
  idWrap.className = "session-id-wrap";

  const dot = document.createElement("span");
  dot.className = "group-dot";
  const nameEl = document.createElement("span");
  nameEl.className = "session-name";
  const modeBadge = document.createElement("span");
  modeBadge.className = "mode-badge";
  idWrap.append(dot, nameEl, modeBadge);

  const ttlChip = document.createElement("span");
  ttlChip.className = "ttl-chip";
  top.append(idWrap, ttlChip);
  root.appendChild(top);

  // Row 2: provenance pills
  const prov = document.createElement("div");
  prov.className = "provenance-row";

  const agentPill = document.createElement("span");
  agentPill.className = "meta-pill agent";
  const wsPill = document.createElement("span");
  wsPill.className = "meta-pill hidden";
  const convBtn = document.createElement("button");
  convBtn.type = "button";
  convBtn.className = "meta-pill conv-btn hidden";

  const view = {
    sessionName,
    session: null,
    root,
    dot,
    nameEl,
    modeBadge,
    ttlChip,
    agentPill,
    wsPill,
    convBtn,
    convCopyVal: "",
    convShortText: "",
    convCopiedTimer: null,
    convCopyActive: false,
    labelEl: document.createElement("div"),
    actEl: document.createElement("div"),
    tabRows: document.createElement("div"),
    tabViews: new Map(),
    keepBtn: document.createElement("button"),
    extBtn: document.createElement("button"),
    detachSessionBtn: document.createElement("button"),
    dismissBtn: document.createElement("button"),
    closeBtn: document.createElement("button"),
  };

  convBtn.addEventListener("click", async () => {
    if (!view.convCopyVal) return;
    try {
      await navigator.clipboard.writeText(view.convCopyVal);
      if (view.convCopiedTimer) clearTimeout(view.convCopiedTimer);
      view.convCopyActive = true;
      convBtn.textContent = "Copied ✓";
      view.convCopiedTimer = setTimeout(() => {
        view.convCopyActive = false;
        convBtn.textContent = view.convShortText;
      }, 1200);
    } catch {}
  });

  prov.append(agentPill, wsPill, convBtn);
  root.appendChild(prov);

  view.labelEl.className = "session-label-note hidden";
  root.appendChild(view.labelEl);

  view.actEl.className = "activity-line";
  root.appendChild(view.actEl);

  view.tabRows.className = "tab-rows";
  root.appendChild(view.tabRows);

  // Row 4: lifecycle action buttons (reused in place across updates)
  const actions = document.createElement("div");
  actions.className = "session-actions";

  view.keepBtn.type = "button";
  view.keepBtn.className = "mini-btn keep hidden";
  view.keepBtn.textContent = "Keep";
  view.keepBtn.title = "Keep tabs open and disable auto-close";
  view.keepBtn.addEventListener("click", () => {
    void runAction(view.keepBtn, { type: "popup.keepSession", session: sessionName });
  });

  view.extBtn.type = "button";
  view.extBtn.className = "mini-btn hidden";
  view.extBtn.textContent = "+15m";
  view.extBtn.title = "Extend expiry countdown by 15 minutes";
  view.extBtn.addEventListener("click", () => {
    void runAction(view.extBtn, { type: "popup.extendSession", session: sessionName });
  });

  view.detachSessionBtn.type = "button";
  view.detachSessionBtn.className = "mini-btn spacer-right hidden";
  view.detachSessionBtn.textContent = "Detach";
  view.detachSessionBtn.title = "Detach debugger while keeping tab(s) open";
  view.detachSessionBtn.addEventListener("click", () => {
    void runAction(view.detachSessionBtn, { type: "popup.detachSession", session: sessionName });
  });

  view.dismissBtn.type = "button";
  view.dismissBtn.className = "mini-btn keep hidden";
  view.dismissBtn.textContent = "Ungroup";
  view.dismissBtn.title = "Ungroup and dismiss this session card while keeping tabs open";
  view.dismissBtn.addEventListener("click", () => {
    void runAction(view.dismissBtn, { type: "popup.dismissSession", session: sessionName });
  });

  view.closeBtn.type = "button";
  view.closeBtn.className = "mini-btn danger hidden";
  view.closeBtn.title = "Detach and close all temporary tabs in this session";
  view.closeBtn.addEventListener("click", () => {
    void runAction(view.closeBtn, { type: "popup.closeSession", session: sessionName });
  });

  actions.append(view.keepBtn, view.extBtn, view.detachSessionBtn, view.dismissBtn, view.closeBtn);
  root.appendChild(actions);
  return view;
}

function updateSessionCardView(view, s, now) {
  view.session = s;

  view.dot.className = s.mode === "existing-tab" ? "group-dot existing" : "group-dot";
  view.dot.style.background = s.mode === "existing-tab" ? "" : GROUP_COLOR_HEX[s.color] || GROUP_COLOR_HEX.blue;

  const displayName =
    s.mode === "existing-tab" && s.session.startsWith("bridge-tab-") && s.tabIds?.length === 1
      ? `Tab #${s.tabIds[0]}`
      : s.session;
  view.nameEl.textContent = displayName;
  view.nameEl.title = s.session;

  view.modeBadge.className = `mode-badge ${s.mode}`;
  view.modeBadge.textContent = formatModeLabel(s.mode);

  updateLiveTtlText(view.ttlChip, s, now);

  view.agentPill.textContent = formatAgentLabel(s.agent, s.subagent);

  if (s.workspace) {
    view.wsPill.classList.remove("hidden");
    view.wsPill.textContent = s.workspace;
    view.wsPill.title = s.cwd || s.workspace;
  } else {
    view.wsPill.classList.add("hidden");
  }

  if (s.conversationId) {
    view.convBtn.classList.remove("hidden");
    view.convShortText = `conv ${shortConv(s.conversationId)}`;
    view.convCopyVal =
      String(s.agent || "").toLowerCase() === "antigravity"
        ? `conversation://${s.conversationId}`
        : s.conversationId;
    view.convBtn.title = `Click to copy: ${view.convCopyVal}`;
    if (!view.convCopyActive) view.convBtn.textContent = view.convShortText;
  } else {
    view.convBtn.classList.add("hidden");
  }

  if (s.label) {
    view.labelEl.classList.remove("hidden");
    view.labelEl.textContent = s.label;
    view.labelEl.title = s.label;
  } else {
    view.labelEl.classList.add("hidden");
  }

  updateActivityText(view.actEl, s, now);

  // Reconcile tab rows in place by tabId
  const tabs = Array.isArray(s.tabs) ? s.tabs : [];
  const nextTabIds = new Set(tabs.map((t) => t.tabId));
  for (const [tid, row] of [...view.tabViews.entries()]) {
    if (!nextTabIds.has(tid)) {
      row.root.remove();
      view.tabViews.delete(tid);
    }
  }
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    let row = view.tabViews.get(tab.tabId);
    if (!row) {
      row = createTabRowView(tab.tabId);
      view.tabViews.set(tab.tabId, row);
    }
    row.focusBtn.title = `Focus tab #${tab.tabId}: ${tab.url || tab.title}`;
    row.tdot.className = tab.attached ? "tab-state-dot" : "tab-state-dot idle";
    row.ttitle.textContent = tab.title || `Tab ${tab.tabId}`;
    row.turl.textContent = `${formatHostPath(tab.url)} · #${tab.tabId}`;
    row.detBtn.classList.toggle("hidden", !tab.attached);
    if (view.tabRows.children[i] !== row.root) {
      view.tabRows.insertBefore(row.root, view.tabRows.children[i] || null);
    }
  }

  // Update lifecycle button visibility & right-alignment cleanly
  const showKeep = s.mode === "temp-group";
  const showExtend = s.expiresAt !== null && s.expiresAt !== undefined;
  const showDetach = s.mode !== "temp-group" && s.attachedCount > 0;
  const showDismiss = s.mode === "keep-open" && s.attachedCount === 0;
  const showClose = s.mode !== "existing-tab";

  view.keepBtn.classList.toggle("hidden", !showKeep);
  view.extBtn.classList.toggle("hidden", !showExtend);
  view.detachSessionBtn.classList.toggle("hidden", !showDetach);
  view.dismissBtn.classList.toggle("hidden", !showDismiss);
  view.dismissBtn.textContent = s.tabGroup === false ? "Dismiss" : "Ungroup";
  view.dismissBtn.classList.toggle("spacer-right", showDismiss && !showDetach);
  view.closeBtn.classList.toggle("hidden", !showClose);
  view.closeBtn.textContent = s.tabGroup === false ? "Close Tabs" : "Close Group";
  view.closeBtn.classList.toggle("spacer-right", showClose && !showDetach && !showDismiss);
}

function renderSessions(sessions, now) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (list.length === 0) {
    sessionsCard.classList.add("hidden");
    for (const view of cardViews.values()) {
      if (view.convCopiedTimer) clearTimeout(view.convCopiedTimer);
      view.root.remove();
    }
    cardViews.clear();
    return;
  }

  sessionsCard.classList.remove("hidden");
  sessionCountChip.textContent = String(list.length);

  const nextKeys = new Set(list.map((s) => s.session));
  for (const [key, view] of [...cardViews.entries()]) {
    if (!nextKeys.has(key)) {
      if (view.convCopiedTimer) clearTimeout(view.convCopiedTimer);
      view.root.remove();
      cardViews.delete(key);
    }
  }

  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    let view = cardViews.get(s.session);
    if (!view) {
      view = createSessionCardView(s.session);
      cardViews.set(s.session, view);
    }
    updateSessionCardView(view, s, now);
    if (sessionsList.children[i] !== view.root) {
      sessionsList.insertBefore(view.root, sessionsList.children[i] || null);
    }
  }
}

function render(state) {
  currentState = state;
  toggleBtn.disabled = false;

  if (!state || !state.ok) {
    statusPill.className = "status-pill err";
    statusText.textContent = "Error";
    setupCard.classList.add("hidden");
    detachBtn.disabled = true;
    renderSessions([], Date.now());
    errorBox.textContent = state?.error || "Failed to read bridge state.";
    errorBox.classList.add("visible");
    return;
  }

  if (state.paused) {
    statusPill.className = "status-pill off";
    statusText.textContent = "Paused";
    setActionIcon("play");
    toggleLabel.textContent = "Resume";
    toggleBtn.classList.add("primary");
    setupCard.classList.add("hidden");
  } else if (state.connected) {
    statusPill.className = "status-pill ok";
    statusText.textContent = "Connected";
    setActionIcon("pause");
    toggleLabel.textContent = "Pause";
    toggleBtn.classList.remove("primary");
    setupCard.classList.add("hidden");
  } else if (state.connectionState === "connecting") {
    statusPill.className = "status-pill warn";
    statusText.textContent = "Connecting";
    setActionIcon("pause");
    toggleLabel.textContent = "Pause";
    toggleBtn.classList.remove("primary");
    setupCard.classList.add("hidden");
  } else if (state.hostMissing) {
    statusPill.className = "status-pill warn";
    statusText.textContent = "Setup";
    setActionIcon("refresh");
    toggleLabel.textContent = "Reconnect";
    toggleBtn.classList.add("primary");
    setupCard.classList.remove("hidden");
  } else {
    statusPill.className = "status-pill err";
    statusText.textContent = "Offline";
    setActionIcon("refresh");
    toggleLabel.textContent = "Reconnect";
    toggleBtn.classList.add("primary");
    setupCard.classList.add("hidden");
  }

  if (state.binding?.profileDir) {
    const { profileName, profileDir } = state.binding;
    profileSubtitle.textContent =
      profileName && profileName !== profileDir ? `${profileName} · ${profileDir}` : profileDir;
  } else if (state.hostMissing) {
    profileSubtitle.textContent = "Companion CLI required";
  } else if (state.connectionState === "connecting") {
    profileSubtitle.textContent = "Connecting to local host…";
  } else {
    profileSubtitle.textContent = state.connected ? "Auto-detecting profile…" : "Disconnected";
  }

  openTabsCount.textContent = Number.isFinite(state.openTabCount) ? String(state.openTabCount) : "-";
  const attached = Number(state.attachedCount || 0);
  const managed = Number(state.managedTabCount ?? attached);
  const sessCount = Array.isArray(state.sessions) ? state.sessions.length : 0;
  attachedCount.textContent = String(managed);
  attachedCount.classList.toggle("active", managed > 0);
  managedSub.textContent = sessCount > 0 ? `${sessCount} session${sessCount === 1 ? "" : "s"}` : "active";
  detachBtn.disabled = attached === 0;

  renderSessions(state.sessions, Date.now());
  renderErrorBox();

  const hasDownloadsPerm = Boolean(state.downloadsPermission);
  const canRequestDownloads = typeof chrome.permissions?.request === "function";
  if (permBar) {
    permBar.classList.toggle("hidden", !hasDownloadsPerm && !canRequestDownloads);
  }
  if (downloadsEnableBtn) {
    downloadsEnableBtn.classList.toggle("hidden", hasDownloadsPerm || !canRequestDownloads);
  }
  if (downloadsGrantedBadge) {
    downloadsGrantedBadge.classList.toggle("hidden", !hasDownloadsPerm);
  }

  footerMeta.textContent = `Native Messaging · v${state.version || chrome.runtime.getManifest?.().version || ""}`;
  if (!copyIdFlashActive) {
    extIdShort.textContent = shortId(state.extensionId);
  }
  copyIdBtn.title = state.extensionId ? `Copy ID: ${state.extensionId}` : "Copy Extension ID";
}

async function refresh() {
  const seq = ++renderSeq;
  const res = await chrome.runtime.sendMessage({ type: "popup.getState" }).catch((e) => ({
    ok: false,
    error: String(e),
  }));
  if (seq !== renderSeq) return;
  render(res);
}

toggleBtn.addEventListener("click", () => {
  if (!currentState) return;
  if (!currentState.paused && !currentState.connected && currentState.connectionState !== "connecting") {
    void runAction(toggleBtn, { type: "popup.reconnect" });
  } else {
    void runAction(toggleBtn, { type: "popup.setPaused", paused: !currentState.paused });
  }
});

detachBtn.addEventListener("click", () => {
  void runAction(detachBtn, { type: "popup.detachAll" });
});

downloadsEnableBtn?.addEventListener("click", async () => {
  if (downloadsEnableBtn.disabled) return;
  if (typeof chrome.permissions?.request !== "function") return;
  downloadsEnableBtn.disabled = true;
  actionError = "";
  try {
    // Must be invoked directly in the click user-gesture handler for Chrome optional permissions.
    const granted = await chrome.permissions.request({ permissions: ["downloads"] });
    if (granted) {
      await chrome.runtime.sendMessage({ type: "popup.syncPermissions" }).catch(() => {});
    }
  } catch (err) {
    actionError = err?.message || String(err);
  } finally {
    downloadsEnableBtn.disabled = false;
    await refresh();
  }
});

copyCmdBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText("pw-chrome bridge install");
    if (copyCmdTimer) clearTimeout(copyCmdTimer);
    copyCmdLabel.textContent = "Copied ✓";
    copyCmdTimer = setTimeout(() => {
      copyCmdLabel.textContent = "Copy";
    }, 1200);
  } catch {}
});

copyIdBtn.addEventListener("click", async () => {
  const id = currentState?.extensionId;
  if (!id) return;
  try {
    await navigator.clipboard.writeText(id);
    if (copyIdTimer) clearTimeout(copyIdTimer);
    copyIdFlashActive = true;
    extIdShort.textContent = "Copied ✓";
    copyIdTimer = setTimeout(() => {
      copyIdFlashActive = false;
      extIdShort.textContent = shortId(currentState?.extensionId);
    }, 1200);
  } catch {}
});

// Connect push port so background SW delivers state updates immediately without polling churn.
try {
  const port = chrome.runtime.connect({ name: "popup" });
  portConnected = true;
  port.onMessage.addListener((msg) => {
    if (msg?.type === "popup.state" && msg.state) {
      renderSeq++;
      render(msg.state);
    }
  });
  port.onDisconnect.addListener(() => {
    portConnected = false;
  });
} catch {
  portConnected = false;
}

// Lightweight local 1s timer updates countdown/activity text in place; only pulls on overdue expiry or fallback.
let tickCount = 0;
setInterval(() => {
  const now = Date.now();
  let overdue = false;
  for (const view of cardViews.values()) {
    if (!view.session) continue;
    const hitZero = updateLiveTtlText(view.ttlChip, view.session, now);
    updateActivityText(view.actEl, view.session, now);
    if (hitZero && now - view.session.expiresAt >= 1500) overdue = true;
  }
  tickCount += 1;
  if (overdue || (!portConnected && tickCount % 4 === 0)) {
    void refresh();
  }
}, 1000);

void refresh();
