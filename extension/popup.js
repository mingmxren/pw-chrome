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
const liveNodes = [];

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
    return `${u.protocol}//${u.host}${u.pathname || ""}`;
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
    return;
  }
  const rem = session.expiresAt - now;
  const verb = session.mode === "temp-group" && session.closeOnExpire ? "close" : "detach";
  if (rem <= 0) {
    el.textContent = verb === "close" ? "Closing…" : "Detaching…";
    el.classList.add("soon");
    return;
  }
  el.textContent = `${formatCountdown(rem)} · ${verb}`;
  el.classList.toggle("soon", rem <= 120_000);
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

function renderSessions(sessions, now) {
  liveNodes.length = 0;
  const list = Array.isArray(sessions)
    ? [...sessions].sort((a, b) => {
        const ca = Number(a?.createdAt || 0);
        const cb = Number(b?.createdAt || 0);
        if (ca !== cb) return ca - cb;
        return String(a?.session || "").localeCompare(String(b?.session || ""));
      })
    : [];
  if (list.length === 0) {
    sessionsCard.classList.add("hidden");
    sessionsList.replaceChildren();
    return;
  }
  const prevScrollTop = sessionsList.scrollTop;

  sessionsCard.classList.remove("hidden");
  sessionCountChip.textContent = String(list.length);
  const frag = document.createDocumentFragment();

  for (const s of list) {
    const card = document.createElement("div");
    card.className = "session-card";

    // Row 1: group color dot + session name + mode badge + live countdown chip
    const top = document.createElement("div");
    top.className = "session-top";

    const idWrap = document.createElement("div");
    idWrap.className = "session-id-wrap";

    const dot = document.createElement("span");
    dot.className = s.mode === "existing-tab" ? "group-dot existing" : "group-dot";
    if (s.mode !== "existing-tab") {
      dot.style.background = GROUP_COLOR_HEX[s.color] || GROUP_COLOR_HEX.blue;
    }

    const nameEl = document.createElement("span");
    nameEl.className = "session-name";
    const displayName =
      s.mode === "existing-tab" && s.session.startsWith("bridge-tab-") && s.tabIds?.length === 1
        ? `Tab #${s.tabIds[0]}`
        : s.session;
    nameEl.textContent = displayName;
    nameEl.title = s.session;

    const modeBadge = document.createElement("span");
    modeBadge.className = `mode-badge ${s.mode}`;
    modeBadge.textContent = formatModeLabel(s.mode);

    idWrap.append(dot, nameEl, modeBadge);

    const ttlChip = document.createElement("span");
    ttlChip.className = "ttl-chip";
    updateLiveTtlText(ttlChip, s, now);
    liveNodes.push({ kind: "ttl", el: ttlChip, session: s });

    top.append(idWrap, ttlChip);
    card.appendChild(top);

    // Row 2: caller provenance (Agent, Workspace, copyable Conversation ID)
    const prov = document.createElement("div");
    prov.className = "provenance-row";

    const agentPill = document.createElement("span");
    agentPill.className = "meta-pill agent";
    agentPill.textContent = formatAgentLabel(s.agent, s.subagent);
    prov.appendChild(agentPill);

    if (s.workspace) {
      const wsPill = document.createElement("span");
      wsPill.className = "meta-pill";
      wsPill.textContent = s.workspace;
      wsPill.title = s.cwd || s.workspace;
      prov.appendChild(wsPill);
    }

    if (s.conversationId) {
      const convBtn = document.createElement("button");
      convBtn.type = "button";
      convBtn.className = "meta-pill conv-btn";
      const convShort = `conv ${shortConv(s.conversationId)}`;
      convBtn.textContent = convShort;
      const copyVal =
        s.agent === "antigravity" ? `conversation://${s.conversationId}` : s.conversationId;
      convBtn.title = `Click to copy: ${copyVal}`;
      convBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(copyVal);
          convBtn.textContent = "Copied ✓";
          setTimeout(() => {
            convBtn.textContent = convShort;
          }, 1200);
        } catch {}
      });
      prov.appendChild(convBtn);
    }
    card.appendChild(prov);

    if (s.label) {
      const labelEl = document.createElement("div");
      labelEl.className = "session-label-note";
      labelEl.textContent = s.label;
      labelEl.title = s.label;
      card.appendChild(labelEl);
    }

    const actEl = document.createElement("div");
    actEl.className = "activity-line";
    updateActivityText(actEl, s, now);
    liveNodes.push({ kind: "activity", el: actEl, session: s });
    card.appendChild(actEl);

    // Row 3: tabs belonging to this session (click to focus, × to detach single tab)
    const tabRows = document.createElement("div");
    tabRows.className = "tab-rows";
    for (const tab of s.tabs || []) {
      const row = document.createElement("div");
      row.className = "session-tab";

      const focusBtn = document.createElement("button");
      focusBtn.type = "button";
      focusBtn.className = "tab-focus-btn";
      focusBtn.title = `Focus tab #${tab.tabId}: ${tab.url || tab.title}`;

      const tdot = document.createElement("span");
      tdot.className = tab.attached ? "tab-state-dot" : "tab-state-dot idle";

      const ttext = document.createElement("div");
      ttext.className = "tab-text";

      const ttitle = document.createElement("div");
      ttitle.className = "tab-title";
      ttitle.textContent = tab.title || `Tab ${tab.tabId}`;

      const turl = document.createElement("div");
      turl.className = "tab-url";
      turl.textContent = `${formatHostPath(tab.url)} · #${tab.tabId}`;

      ttext.append(ttitle, turl);
      focusBtn.append(tdot, ttext);
      focusBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "popup.focusTab", tabId: tab.tabId });
      });

      row.appendChild(focusBtn);

      if (tab.attached) {
        const detBtn = document.createElement("button");
        detBtn.type = "button";
        detBtn.className = "icon-btn";
        detBtn.title = "Detach debugger from this tab";
        detBtn.appendChild(createCloseSvg());
        detBtn.addEventListener("click", async () => {
          await chrome.runtime.sendMessage({ type: "popup.detachTab", tabId: tab.tabId });
          await refresh();
        });
        row.appendChild(detBtn);
      }

      tabRows.appendChild(row);
    }
    card.appendChild(tabRows);

    // Row 4: session lifecycle action buttons
    const actions = document.createElement("div");
    actions.className = "session-actions";

    if (s.mode === "temp-group") {
      const keepBtn = document.createElement("button");
      keepBtn.type = "button";
      keepBtn.className = "mini-btn keep";
      keepBtn.textContent = "Keep";
      keepBtn.title = "Keep tabs open and disable auto-close";
      keepBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "popup.keepSession", session: s.session });
        await refresh();
      });
      actions.appendChild(keepBtn);
    }

    if (s.expiresAt !== null && s.expiresAt !== undefined) {
      const extBtn = document.createElement("button");
      extBtn.type = "button";
      extBtn.className = "mini-btn";
      extBtn.textContent = "+15m";
      extBtn.title = "Extend expiry countdown by 15 minutes";
      extBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({
          type: "popup.extendSession",
          session: s.session,
          deltaMs: 15 * 60 * 1000,
        });
        await refresh();
      });
      actions.appendChild(extBtn);
    }

    if (s.mode !== "temp-group" && s.attachedCount > 0) {
      const detachSessionBtn = document.createElement("button");
      detachSessionBtn.type = "button";
      detachSessionBtn.className = "mini-btn spacer-right";
      detachSessionBtn.textContent = "Detach";
      detachSessionBtn.title = "Detach debugger while keeping tab(s) open";
      detachSessionBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "popup.detachSession", session: s.session });
        await refresh();
      });
      actions.appendChild(detachSessionBtn);
    }

    if (s.mode !== "existing-tab") {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = s.mode === "temp-group" ? "mini-btn danger spacer-right" : "mini-btn danger";
      closeBtn.textContent = "Close Group";
      closeBtn.title = "Detach and close all temporary tabs in this group";
      closeBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "popup.closeSession", session: s.session });
        await refresh();
      });
      actions.appendChild(closeBtn);
    }

    card.appendChild(actions);
    frag.appendChild(card);
  }

  sessionsList.replaceChildren(frag);
  sessionsList.scrollTop = prevScrollTop;
}

function render(state) {
  currentState = state;
  if (!state || !state.ok) {
    statusPill.className = "status-pill err";
    statusText.textContent = "Error";
    setupCard.classList.add("hidden");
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
  } else {
    profileSubtitle.textContent = state.connected ? "Auto-detecting profile…" : "Disconnected";
  }

  openTabsCount.textContent = Number.isFinite(state.openTabCount) ? String(state.openTabCount) : "-";
  const attached = Number(state.attachedCount || 0);
  const managed = Number(state.managedTabCount ?? attached);
  const sessCount = Array.isArray(state.sessions) ? state.sessions.length : 0;
  attachedCount.textContent = String(managed);
  attachedCount.classList.toggle("active", managed > 0);
  managedSub.textContent =
    sessCount > 0 ? `${sessCount} session${sessCount === 1 ? "" : "s"}` : "active";
  detachBtn.disabled = attached === 0;

  renderSessions(state.sessions, Date.now());

  if (state.lastError && !state.hostMissing) {
    errorBox.textContent = state.lastError;
    errorBox.classList.add("visible");
  } else {
    errorBox.textContent = "";
    errorBox.classList.remove("visible");
  }

  footerMeta.textContent = `Native Messaging · v${state.version || "0.2.0"}`;
  extIdShort.textContent = shortId(state.extensionId);
  copyIdBtn.title = state.extensionId ? `Copy ID: ${state.extensionId}` : "Copy Extension ID";
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: "popup.getState" }).catch((e) => ({
    ok: false,
    error: String(e),
  }));
  render(res);
}

toggleBtn.addEventListener("click", async () => {
  if (!currentState?.paused && !currentState?.connected) {
    await chrome.runtime.sendMessage({ type: "popup.reconnect" });
  } else {
    await chrome.runtime.sendMessage({
      type: "popup.setPaused",
      paused: !currentState?.paused,
    });
  }
  await refresh();
});

detachBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "popup.detachAll" });
  await refresh();
});

copyCmdBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText("pw-chrome bridge install");
    copyCmdLabel.textContent = "Copied ✓";
    setTimeout(() => {
      copyCmdLabel.textContent = "Copy";
    }, 1200);
  } catch {}
});

copyIdBtn.addEventListener("click", async () => {
  const id = currentState?.extensionId;
  if (!id) return;
  try {
    await navigator.clipboard.writeText(id);
    extIdShort.textContent = "Copied ✓";
    setTimeout(() => {
      extIdShort.textContent = shortId(currentState?.extensionId);
    }, 1200);
  } catch {}
});

// Live 1s countdown & activity tick while popup is open; refresh full state every 3s.
let tickCount = 0;
setInterval(() => {
  const now = Date.now();
  let hitZero = false;
  for (const item of liveNodes) {
    if (item.kind === "ttl") {
      updateLiveTtlText(item.el, item.session, now);
      if (item.session.expiresAt && now >= item.session.expiresAt) hitZero = true;
    } else if (item.kind === "activity") {
      updateActivityText(item.el, item.session, now);
    }
  }
  tickCount += 1;
  if (hitZero || tickCount % 3 === 0) {
    void refresh();
  }
}, 1000);

void refresh();
