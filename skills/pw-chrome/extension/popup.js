const statusPill = document.getElementById("statusPill");
const profileSelect = document.getElementById("profileSelect");
const debugMeta = document.getElementById("debugMeta");
const extIdEl = document.getElementById("extId");
const errorBox = document.getElementById("errorBox");
const toggleBtn = document.getElementById("toggleBtn");
const detachBtn = document.getElementById("detachBtn");

let currentState = null;

function render(state) {
  currentState = state;
  if (!state || !state.ok) {
    statusPill.textContent = "Error";
    statusPill.className = "pill err";
    errorBox.textContent = state?.error || "Failed to read bridge state.";
    return;
  }

  if (state.paused) {
    statusPill.textContent = "Paused";
    statusPill.className = "pill off";
    toggleBtn.textContent = "Resume";
  } else if (state.connected) {
    statusPill.textContent = "Connected";
    statusPill.className = "pill ok";
    toggleBtn.textContent = "Pause";
  } else {
    statusPill.textContent = "Disconnected";
    statusPill.className = "pill err";
    toggleBtn.textContent = "Pause";
  }

  const profiles = Array.isArray(state.availableProfiles) ? state.availableProfiles : [];
  profileSelect.innerHTML = "";
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = state.binding?.profileDir
    ? `${state.binding.profileName} (${state.binding.profileDir})`
    : "(auto / unbound)";
  if (!profiles.some((p) => p.dir === state.binding?.profileDir)) {
    profileSelect.appendChild(placeholder);
  }
  for (const p of profiles) {
    const opt = document.createElement("option");
    opt.value = p.dir;
    opt.dataset.name = p.name;
    opt.textContent = `${p.name} (${p.dir})`;
    if (state.binding?.profileDir === p.dir) opt.selected = true;
    profileSelect.appendChild(opt);
  }

  const sessText = state.ownedSessions?.length
    ? ` · sessions: ${state.ownedSessions.join(", ")}`
    : "";
  debugMeta.textContent = `${state.attachedCount || 0} attached tab(s)${sessText}`;
  extIdEl.textContent = state.extensionId || "-";
  errorBox.textContent = state.lastError || "";
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: "popup.getState" }).catch((e) => ({
    ok: false,
    error: String(e),
  }));
  render(res);
}

profileSelect.addEventListener("change", async () => {
  const opt = profileSelect.selectedOptions[0];
  if (!opt || !opt.value) return;
  await chrome.runtime.sendMessage({
    type: "popup.setBinding",
    profileDir: opt.value,
    profileName: opt.dataset.name || opt.value,
  });
  await refresh();
});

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

void refresh();
