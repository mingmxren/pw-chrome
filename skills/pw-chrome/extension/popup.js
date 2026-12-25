const statusPill = document.getElementById("statusPill");
const statusText = document.getElementById("statusText");
const profileSubtitle = document.getElementById("profileSubtitle");
const openTabsCount = document.getElementById("openTabsCount");
const attachedCount = document.getElementById("attachedCount");
const attachedCard = document.getElementById("attachedCard");
const attachedList = document.getElementById("attachedList");
const sessionCountChip = document.getElementById("sessionCountChip");
const errorBox = document.getElementById("errorBox");
const toggleBtn = document.getElementById("toggleBtn");
const toggleIcon = document.getElementById("toggleIcon");
const toggleLabel = document.getElementById("toggleLabel");
const detachBtn = document.getElementById("detachBtn");
const footerMeta = document.getElementById("footerMeta");
const copyIdBtn = document.getElementById("copyIdBtn");
const extIdShort = document.getElementById("extIdShort");

const PAUSE_ICON =
  '<rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect>';
const PLAY_ICON = '<polygon points="6 4 20 12 6 20 6 4"></polygon>';

let currentState = null;

function shortId(id) {
  if (!id || id.length <= 14) return id || "-";
  return `${id.slice(0, 7)}…${id.slice(-6)}`;
}

function renderAttached(infos) {
  const list = Array.isArray(infos) ? infos : [];
  if (list.length === 0) {
    attachedCard.classList.add("hidden");
    attachedList.innerHTML = "";
    return;
  }
  attachedCard.classList.remove("hidden");
  sessionCountChip.textContent = String(list.length);
  attachedList.innerHTML = "";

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

    info.appendChild(title);
    info.appendChild(sub);

    const btn = document.createElement("button");
    btn.className = "icon-btn";
    btn.type = "button";
    btn.title = "Detach debugger from this tab";
    btn.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
    btn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "popup.detachTab", tabId: item.tabId });
      await refresh();
    });

    row.appendChild(info);
    row.appendChild(btn);
    attachedList.appendChild(row);
  }
}

function render(state) {
  currentState = state;
  if (!state || !state.ok) {
    statusPill.className = "status-pill err";
    statusText.textContent = "Error";
    errorBox.textContent = state?.error || "Failed to read bridge state.";
    errorBox.classList.add("visible");
    return;
  }

  if (state.paused) {
    statusPill.className = "status-pill off";
    statusText.textContent = "Paused";
    toggleIcon.innerHTML = PLAY_ICON;
    toggleLabel.textContent = "Resume";
    toggleBtn.classList.add("primary");
  } else if (state.connected) {
    statusPill.className = "status-pill ok";
    statusText.textContent = "Connected";
    toggleIcon.innerHTML = PAUSE_ICON;
    toggleLabel.textContent = "Pause";
    toggleBtn.classList.remove("primary");
  } else {
    statusPill.className = "status-pill err";
    statusText.textContent = "Offline";
    toggleIcon.innerHTML = PAUSE_ICON;
    toggleLabel.textContent = "Pause";
    toggleBtn.classList.remove("primary");
  }

  if (state.binding?.profileDir) {
    const { profileName, profileDir } = state.binding;
    profileSubtitle.textContent =
      profileName && profileName !== profileDir ? `${profileName} · ${profileDir}` : profileDir;
  } else {
    profileSubtitle.textContent = state.connected ? "Auto-detecting profile…" : "Disconnected";
  }

  openTabsCount.textContent = Number.isFinite(state.openTabCount) ? String(state.openTabCount) : "-";
  const count = Number(state.attachedCount || 0);
  attachedCount.textContent = String(count);
  attachedCount.classList.toggle("active", count > 0);
  detachBtn.disabled = count === 0;

  renderAttached(state.attachedTabInfos);

  if (state.lastError) {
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
  await chrome.runtime.sendMessage({
    type: "popup.setPaused",
    paused: !currentState?.paused,
  });
  await refresh();
});

detachBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "popup.detachAll" });
  await refresh();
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
