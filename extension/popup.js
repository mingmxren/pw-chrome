const statusPill = document.getElementById("statusPill");
const statusText = document.getElementById("statusText");
const profileSubtitle = document.getElementById("profileSubtitle");
const openTabsCount = document.getElementById("openTabsCount");
const attachedCount = document.getElementById("attachedCount");
const attachedCard = document.getElementById("attachedCard");
const attachedList = document.getElementById("attachedList");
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
let currentState = null;

function shortId(id) {
  if (!id || id.length <= 14) return id || "-";
  return `${id.slice(0, 7)}…${id.slice(-6)}`;
}

function setActionIcon(mode) {
  iconPause.classList.toggle("hidden", mode !== "pause");
  iconPlay.classList.toggle("hidden", mode !== "play");
  iconRefresh.classList.toggle("hidden", mode !== "refresh");
}

function createCloseSvg() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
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

function renderAttached(infos) {
  const list = Array.isArray(infos) ? infos : [];
  if (list.length === 0) {
    attachedCard.classList.add("hidden");
    attachedList.replaceChildren();
    return;
  }
  attachedCard.classList.remove("hidden");
  sessionCountChip.textContent = String(list.length);
  const frag = document.createDocumentFragment();

  for (const item of list) {
    const row = document.createElement("div");
    row.className = "attached-item";

    const info = document.createElement("div");
    info.className = "attached-info";

    const title = document.createElement("div");
    title.className = "attached-title";
    title.textContent = item.title || `Tab ${item.tabId}`;

    const sub = document.createElement("div");
    sub.className = "attached-sub";
    sub.textContent = item.session ? `${item.session} · #${item.tabId}` : `existing tab · #${item.tabId}`;

    info.append(title, sub);

    const btn = document.createElement("button");
    btn.className = "icon-btn";
    btn.type = "button";
    btn.title = "Detach debugger from this tab";
    btn.appendChild(createCloseSvg());
    btn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "popup.detachTab", tabId: item.tabId });
      await refresh();
    });

    row.append(info, btn);
    frag.appendChild(row);
  }
  attachedList.replaceChildren(frag);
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
  const count = Number(state.attachedCount || 0);
  attachedCount.textContent = String(count);
  attachedCount.classList.toggle("active", count > 0);
  detachBtn.disabled = count === 0;

  renderAttached(state.attachedTabInfos);

  if (state.lastError && !state.hostMissing) {
    errorBox.textContent = state.lastError;
    errorBox.classList.add("visible");
  } else {
    errorBox.textContent = "";
    errorBox.classList.remove("visible");
  }

  footerMeta.textContent = `Native Messaging · v${state.version || "0.1.0"}`;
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

void refresh();
