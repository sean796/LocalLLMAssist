const state = {
  data: null,
  selectedRoom: "all",
  curatorQuery: "Suggest 4 top movies or series included with Prime tonight.",
  ttsEnabled: true,
  visionEnabled: true,
  alwaysOnMic: true,
  voiceOnline: false,
  isRecording: false,
  activeAudio: null,
  faceTheme: "vega",
  faceMood: "idle",
  isThinking: false,
  talkTimer: null,
  moodResetTimer: null,
  useFahrenheit: false,
  kbdTargetId: null,
  kbdShift: false,
};

async function api(path, method = "GET", body = null, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const TALK_FRAMES = ["talk1", "talk2", "talk3", "talk1", "idle"];
let talkFrameIdx = 0;

function setFaceTheme(theme) {
  state.faceTheme = theme === "bmo" || theme === "stark" ? theme : "vega";
  const card = document.getElementById("faceCard");
  if (!card) return;
  card.classList.toggle("theme-vega", state.faceTheme === "vega");
  card.classList.toggle("theme-bmo", state.faceTheme === "bmo");
  card.classList.toggle("theme-stark", state.faceTheme === "stark");
}

function setFaceMood(mood, labelText = "") {
  const card = document.getElementById("faceCard");
  const pill = document.getElementById("faceStatePill");
  if (!card) return;
  state.faceMood = mood;
  card.dataset.mood = mood;
  clearInterval(state.talkTimer);
  clearTimeout(state.moodResetTimer);

  if (mood === "speaking") {
    talkFrameIdx = 0;
    card.dataset.mouth = "talk2";
    state.talkTimer = setInterval(() => {
      talkFrameIdx = (talkFrameIdx + 1) % TALK_FRAMES.length;
      card.dataset.mouth = TALK_FRAMES[talkFrameIdx];
    }, 115);
    if (pill) pill.textContent = labelText || "SPEAKING";
  } else if (mood === "listening") {
    card.dataset.mouth = "listen";
    if (pill) pill.textContent = labelText || "LISTENING...";
  } else if (mood === "thinking") {
    card.dataset.mouth = "think";
    if (pill) pill.textContent = labelText || "PROCESSING...";
  } else if (mood === "happy") {
    card.dataset.mouth = "talk3";
    if (pill) pill.textContent = labelText || "CONFIRMED";
    state.moodResetTimer = setTimeout(() => setFaceMood("idle"), 1400);
  } else {
    card.dataset.mouth = "idle";
    const prov = state.data?.settings?.aiProvider === "gemini" ? "GEMINI" : "QWEN";
    const wakeTag = state.alwaysOnMic ? ' • SAY "VEGA"' : "";
    if (pill) pill.textContent = labelText || `${prov}${wakeTag}`;
  }
}

function startFaceEyeLoop() {
  setInterval(() => {
    const card = document.getElementById("faceCard");
    if (!card || state.faceMood === "happy") return;
    card.classList.add("blinking");
    setTimeout(() => card.classList.remove("blinking"), 140);
  }, 3600);

  setInterval(() => {
    const left = document.getElementById("eyeLeftGroup");
    const right = document.getElementById("eyeRightGroup");
    if (!left || !right) return;
    let dx = 0;
    let dy = 0;
    if (state.faceMood === "thinking") {
      dx = (Math.random() > 0.5 ? 1 : -1) * 5;
      dy = -4;
    } else if (state.faceMood === "idle") {
      dx = Math.round((Math.random() - 0.5) * 8);
      dy = Math.round((Math.random() - 0.5) * 5);
    }
    left.setAttribute("transform", `translate(${80 + dx}, ${72 + dy})`);
    right.setAttribute("transform", `translate(${180 + dx}, ${72 + dy})`);
  }, 2100);
}

async function speakJarvis(text, followMood = "idle") {
  const caption = document.getElementById("faceCaption");
  if (caption && text) caption.textContent = text;
  if (!text) return;

  const estMs = Math.min(Math.max(text.split(/\s+/).length * 340, 1200), 6500);
  setFaceMood("speaking", "SPEAKING");

  const finishSpeaking = () => {
    if (state.faceMood === "speaking") {
      setFaceMood(followMood === "happy" ? "happy" : "idle");
    }
  };

  if (state.ttsEnabled && state.voiceOnline) {
    try {
      if (state.activeAudio) {
        state.activeAudio.pause();
        state.activeAudio = null;
      }
      const ttsCtrl = new AbortController();
      const ttsTimer = setTimeout(() => ttsCtrl.abort(), 10000);
      const resp = await fetch("/api/voice/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: ttsCtrl.signal,
      }).finally(() => clearTimeout(ttsTimer));
      if (resp.ok) {
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        state.activeAudio = audio;
        let done = false;
        const cleanup = () => {
          if (!done) {
            done = true;
            URL.revokeObjectURL(url);
            finishSpeaking();
          }
        };
        audio.onended = cleanup;
        audio.onerror = cleanup;
        await audio.play();
        setTimeout(cleanup, estMs + 3000);
        return;
      }
    } catch {}
  }

  if (state.ttsEnabled && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      const voices = window.speechSynthesis.getVoices();
      const uk = voices.find((v) => /en[-_]gb/i.test(v.lang)) || voices.find((v) => /en/i.test(v.lang));
      if (uk) utt.voice = uk;
      utt.rate = 1.02;
      utt.pitch = 0.95;
      let done = false;
      utt.onend = () => {
        if (!done) {
          done = true;
          finishSpeaking();
        }
      };
      utt.onerror = () => {
        if (!done) {
          done = true;
          setTimeout(finishSpeaking, estMs);
        }
      };
      window.speechSynthesis.speak(utt);
      setTimeout(() => {
        if (!done) {
          done = true;
          finishSpeaking();
        }
      }, estMs + 1500);
      return;
    } catch {}
  }

  setTimeout(finishSpeaking, estMs);
}

function updateClock() {
  const el = document.getElementById("clockDisplay");
  if (el) {
    el.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
}

function renderTopBar() {
  const d = state.data;
  if (!d) return;
  const prov = d.settings?.aiProvider || "ollama";
  const modelText =
    prov === "ollama"
      ? `${(d.settings?.ollamaModel || "qwen3.5:0.8b").toUpperCase()} • LOCAL`
      : (d.settings?.geminiModel || "gemini-4-hydrogen").toUpperCase();
  document.getElementById("modelBadge").textContent = modelText;
  setFaceTheme(d.settings?.faceTheme || state.faceTheme);
  state.visionEnabled = Boolean(d.settings?.visionEnabled ?? true);
  state.alwaysOnMic = Boolean(d.settings?.alwaysOnMic ?? false);
  state.voiceOnline = Boolean(d.settings?.voiceOnline ?? false);
  document.getElementById("btnVisionToggle")?.classList.toggle("active", state.visionEnabled);
  document.getElementById("btnAlwaysOnToggle")?.classList.toggle("active", state.alwaysOnMic);
  document.getElementById("camPipWrap")?.classList.toggle("hidden", !state.visionEnabled || !state.voiceOnline);
  if (state.faceMood === "idle") {
    const pill = document.getElementById("faceStatePill");
    if (pill) {
      const wakeTag = state.alwaysOnMic ? ' • SAY "VEGA"' : "";
      pill.textContent = `${prov === "ollama" ? "QWEN" : "GEMINI"}${wakeTag}`;
    }
  }
  const switcher = document.getElementById("tvSwitcher");
  switcher.innerHTML = "";
  for (const dev of d.devices || []) {
    const btn = document.createElement("button");
    const isActive = dev.id === d.tv?.activeDevice?.id;
    btn.className = `tv-pill ${isActive ? "active" : ""}`;
    btn.textContent = dev.name.replace("sean's Fire TV (Ember)", "Ember").replace("Samsung UN55TU690T", "Samsung");
    btn.onclick = async () => {
      await api("/api/tv/active", "POST", { id: dev.id });
      await refreshState();
    };
    switcher.appendChild(btn);
  }
  const dot = document.getElementById("apiStatusDot");
  dot.style.background = d.tv?.connected ? "var(--green)" : "var(--amber)";
  document.getElementById("btnTtsToggle").textContent = state.ttsEnabled ? "🔊" : "🔇";
}

function renderJarvisFeed() {
  const feed = document.getElementById("jarvisFeed");
  const logs = state.data?.jarvisLog || [];
  feed.innerHTML = "";
  for (const item of logs.slice(-8)) {
    const div = document.createElement("div");
    div.className = `msg ${item.role === "user" ? "user" : "jarvis"}`;
    div.innerHTML = `<div>${escapeHtml(item.text)}</div>${
      item.action ? `<div class="msg-meta">${escapeHtml(item.action)}</div>` : ""
    }`;
    feed.appendChild(div);
  }
  feed.scrollTop = feed.scrollHeight;
}

function renderLights() {
  const d = state.data;
  if (!d) return;
  const grid = document.getElementById("lightingModesGrid");
  grid.innerHTML = "";
  for (const m of d.lightingModes || []) {
    const btn = document.createElement("button");
    btn.className = "mode-tile";
    btn.innerHTML = `<span class="mode-dot" style="background:${m.badgeColorHex}"></span><span class="mode-name">${escapeHtml(
      m.displayName
    )}</span>`;
    btn.onclick = async () => {
      await api("/api/lights/control", "POST", { target: state.selectedRoom, mode: m.id });
      await refreshState();
    };
    grid.appendChild(btn);
  }

  const strip = document.getElementById("bulbsStrip");
  strip.innerHTML = "";
  for (const b of d.lights || []) {
    const chip = document.createElement("div");
    chip.className = `bulb-chip ${b.on ? "on" : ""}`;
    chip.innerHTML = `<span>${escapeHtml(b.name)}</span><span style="color:${b.on ? "var(--green)" : "var(--muted)"}">${
      b.on ? `${b.brightness}%` : "OFF"
    }</span>`;
    strip.appendChild(chip);
  }
}

function renderClimate() {
  const d = state.data;
  if (!d) return;
  const t = d.thermostat;
  state.useFahrenheit = Boolean(d.climatePrefs?.useFahrenheit);
  const fmt = (c) => (state.useFahrenheit ? `${Math.round((c * 9) / 5 + 32)}°F` : `${c.toFixed(1)}°C`);

  document.getElementById("thermoName").textContent = (t.name || "NEST THERMOSTAT").toUpperCase();
  document.getElementById("thermoSub").textContent = `Ambient: ${fmt(t.ambientTempC)} • Humidity: ${t.humidityPercent}%`;
  const target = t.mode === "COOL" ? t.targetCoolC : t.targetHeatC;
  document.getElementById("targetTempDisplay").textContent = fmt(target);
  document.getElementById("thermoModeBadge").textContent = `${t.mode} • ECO ${t.ecoMode}`;
  document.getElementById("btnUnitToggle").textContent = state.useFahrenheit ? "°F" : "°C";

  document.querySelectorAll("[data-hvac]").forEach((btn) => {
    const m = btn.dataset.hvac;
    const active = (m === "ECO" && t.ecoMode === "MANUAL_ECO") || (m !== "ECO" && t.ecoMode !== "MANUAL_ECO" && t.mode === m);
    btn.classList.toggle("active", active);
  });

  const list = document.getElementById("routinesList");
  list.innerHTML = "";
  for (const r of d.climateRoutines || []) {
    const btn = document.createElement("button");
    btn.className = "routine-btn";
    btn.innerHTML = `<div><div>${escapeHtml(r.displayName)}</div><div class="routine-sub">${escapeHtml(
      r.description
    )}</div></div><span style="color:${r.accentColorHex}">${fmt(r.targetTempC)}</span>`;
    btn.onclick = async () => {
      await api("/api/climate/routine", "POST", { routine: r.id });
      await refreshState();
    };
    list.appendChild(btn);
  }
}

function renderCurator() {
  const d = state.data;
  if (!d) return;
  document.getElementById("curatorSummary").textContent = d.tasteSummary || "Tap Ask Hydrogen for recommendations.";
  const cards = document.getElementById("curatorCards");
  cards.innerHTML = "";
  for (const rec of (d.recommendations || []).slice(0, 4)) {
    const card = document.createElement("div");
    card.className = "rec-card";
    card.innerHTML = `
      <div>
        <div class="rec-head">
          <span class="rec-title">${escapeHtml(rec.title)} (${escapeHtml(rec.year)})</span>
          <span class="rec-score">${rec.matchScore}%</span>
        </div>
        <div class="rec-meta">${escapeHtml(rec.genre)}</div>
        <div class="rec-why">${escapeHtml(rec.aiRationale || "")}</div>
      </div>
      <button class="touch-btn primary">▶ WATCH ON TV</button>
    `;
    card.querySelector("button").onclick = async () => {
      await api("/api/tv/app", "POST", { app: "PRIME", title: rec.title });
    };
    cards.appendChild(card);
  }
}

async function renderSystemTelemetry() {
  let h = null;
  try {
    h = await api("/api/health");
    const temp = h.cpuTempC !== null ? ` • CPU ${h.cpuTempC}°C` : "";
    const ollamaBadge = h.ollamaOnline ? "Ollama READY" : "Ollama OFFLINE";
    const searxBadge = h.searxngOnline ? "SearXNG ON" : "SearXNG OFF";
    document.getElementById(
      "sysTelemetry"
    ).textContent = `API ONLINE (${h.platform}) • ${h.aiModel} • ${ollamaBadge} • ${searxBadge}${temp}`;
    const svcEl = document.getElementById("sysServicesStat");
    if (svcEl) {
      svcEl.textContent = `Ollama: ${h.ollamaOnline ? "ONLINE" : "OFF"} • Voice: ${h.voiceOnline ? "ONLINE" : "OFF"} • SearXNG: ${h.searxngOnline ? "ONLINE" : "OFF"} • Wake: ${h.wakeEnabled ? "ON" : "OFF"}`;
    }
  } catch {}
  const s = state.data?.settings;
  if (s) {
    document.getElementById("cfgAiProvider").value = s.aiProvider || "ollama";
    document.getElementById("cfgFaceTheme").value = s.faceTheme || "vega";
    const sel = document.getElementById("cfgOllamaModel");
    if (sel && Array.isArray(h?.ollamaModels) && h.ollamaModels.length) {
      for (const opt of sel.options) {
        const installed = h.ollamaModels.includes(opt.value);
        const baseLabel = opt.textContent.replace(/ \[.*\]$/, "");
        opt.textContent = installed ? `${baseLabel} [INSTALLED]` : `${baseLabel} [NOT PULLED]`;
        opt.disabled = !installed;
      }
    }
    document.getElementById("cfgOllamaModel").value = s.ollamaModel || "qwen3.5:0.8b";
    document.getElementById("cfgOllamaUrl").value = s.ollamaUrl || "http://127.0.0.1:11434";
    document.getElementById("cfgModel").value = s.geminiModel || "gemini-4-hydrogen";
    document.getElementById("cfgSteamHost").value = s.steamPcHost || "";
    document.getElementById("cfgSteamPin").value = s.steamPin || "505050";
    const wsBtn = document.getElementById("btnCfgWebSearch");
    if (wsBtn) {
      const wsOn = Boolean(s.webSearchEnabled ?? true);
      wsBtn.classList.toggle("active", wsOn);
      wsBtn.textContent = wsOn ? "🌐 WEB SEARCH: ON" : "🌐 WEB SEARCH: OFF";
    }
  }
}

function renderSystemDevices(d) {
  const sinkSel = document.getElementById("devSinkSelect");
  const micSel = document.getElementById("devMicSelect");
  const camSel = document.getElementById("devCamSelect");
  const btList = document.getElementById("btList");
  if (!sinkSel || !micSel || !camSel || !btList) return;

  sinkSel.innerHTML = "";
  const sinks = d.sinks || [];
  if (!sinks.length) {
    sinkSel.innerHTML = `<option value="">No PipeWire sinks found</option>`;
  } else {
    for (const sk of sinks) {
      const opt = document.createElement("option");
      opt.value = String(sk.id);
      opt.textContent = `${sk.isDefault ? "★ " : ""}${sk.name} (${sk.volume}%)`;
      if (sk.isDefault) {
        opt.selected = true;
        document.getElementById("devOutVol").value = sk.volume;
        document.getElementById("devOutVolVal").textContent = `${sk.volume}%`;
      }
      sinkSel.appendChild(opt);
    }
  }

  micSel.innerHTML = "";
  const mics = d.mics || [];
  if (!mics.length) {
    micSel.innerHTML = `<option value="plughw:2,0">No ALSA mic found</option>`;
  } else {
    for (const m of mics) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = `${m.name} [${m.id}]`;
      if (m.id === d.activeMic) opt.selected = true;
      micSel.appendChild(opt);
    }
  }

  if (typeof d.micGain === "number") {
    document.getElementById("devMicGain").value = d.micGain;
    document.getElementById("devMicGainVal").textContent = `${d.micGain}%`;
  }

  camSel.innerHTML = "";
  const cams = d.cameras || [];
  if (!cams.length) {
    camSel.innerHTML = `<option value="/dev/video0">No webcam found</option>`;
  } else {
    for (const c of cams) {
      const opt = document.createElement("option");
      opt.value = c.id;
      opt.textContent = `${c.name} [${c.id}]`;
      if (c.id === d.activeCamera) opt.selected = true;
      camSel.appendChild(opt);
    }
  }

  const btDiscBtn = document.getElementById("btnBtDiscoverable");
  if (btDiscBtn && d.bluetooth) {
    btDiscBtn.classList.toggle("active", Boolean(d.bluetooth.discoverable));
    btDiscBtn.textContent = d.bluetooth.discoverable ? "📡 VISIBLE: ON" : "📡 VISIBLE: OFF";
  }

  btList.innerHTML = "";
  const devs = d.bluetooth?.devices || [];
  if (!devs.length) {
    btList.innerHTML = `<div class="bt-empty">No Bluetooth devices yet. Tap SCAN BT or make PC pairable.</div>`;
    return;
  }
  for (const dev of devs) {
    const row = document.createElement("div");
    row.className = "bt-row";
    const statusTxt = dev.connected ? "CONNECTED" : dev.paired ? "PAIRED" : "DISCOVERED";
    const btnLabel = dev.connected ? "DISCONNECT" : dev.paired ? "CONNECT" : "PAIR";
    const action = dev.connected ? "disconnect" : dev.paired ? "connect" : "pair";
    row.innerHTML = `
      <div>
        <div class="bt-name">${escapeHtml(dev.name)}</div>
        <div class="bt-meta">${escapeHtml(dev.mac)} • ${statusTxt}${dev.isAudio ? " • AUDIO" : ""}</div>
      </div>
      <div class="btn-row">
        <button class="touch-btn ${dev.connected ? "danger" : "primary"}">${btnLabel}</button>
        ${dev.paired ? `<button class="touch-btn secondary" title="Forget">✕</button>` : ""}
      </div>
    `;
    const btns = row.querySelectorAll("button");
    btns[0].onclick = async () => {
      document.getElementById("saveMsg").textContent = `${btnLabel}ing ${dev.name}...`;
      const res = await api("/api/system/bluetooth/action", "POST", { action, mac: dev.mac });
      if (res.devices) renderSystemDevices(res.devices);
      document.getElementById("saveMsg").textContent = res.success ? `${dev.name} updated ✓` : (res.output || "BT action failed");
    };
    if (btns[1]) {
      btns[1].onclick = async () => {
        const res = await api("/api/system/bluetooth/action", "POST", { action: "remove", mac: dev.mac });
        if (res.devices) renderSystemDevices(res.devices);
      };
    }
    btList.appendChild(row);
  }
}

async function refreshSystemDevices() {
  try {
    const d = await api("/api/system/devices");
    renderSystemDevices(d);
  } catch {}
}

async function refreshState() {
  state.data = await api("/api/state");
  state.ttsEnabled = Boolean(state.data?.settings?.ttsEnabled ?? true);
  renderTopBar();
  renderJarvisFeed();
  renderLights();
  renderClimate();
  renderCurator();
  renderSystemTelemetry();
  const logs = state.data?.jarvisLog || [];
  const lastJarvis = [...logs].reverse().find((l) => l.role !== "user");
  const cap = document.getElementById("faceCaption");
  if (cap && lastJarvis?.text && state.faceMood === "idle") {
    cap.textContent = lastJarvis.text;
  }
}

async function sendJarvisQuery(query) {
  const clean = (query || "").trim();
  if (!clean) return;
  document.getElementById("jarvisInput").value = "";
  if (!state.data) state.data = { jarvisLog: [] };
  if (!Array.isArray(state.data.jarvisLog)) state.data.jarvisLog = [];
  state.data.jarvisLog.push({ role: "user", text: clean, ts: Date.now() });
  renderJarvisFeed();
  const cap = document.getElementById("faceCaption");
  if (cap) cap.textContent = `You: ${clean}`;
  state.isThinking = true;
  setFaceMood("thinking", "QWEN THINKING...");
  try {
    const res = await api("/api/jarvis/command", "POST", { query: clean }, 45000);
    if (res.speech) {
      speakJarvis(res.speech, res.action && res.action !== "none" ? "happy" : "idle");
      state.data.jarvisLog.push({ role: "jarvis", text: res.speech, action: res.summary || "", ts: Date.now() });
      renderJarvisFeed();
    } else {
      setFaceMood("happy", "DONE!");
    }
    refreshState().catch(() => {});
  } catch {
    setFaceMood("idle", "READY");
  } finally {
    state.isThinking = false;
  }
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Navigation Tabs
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    if (btn.dataset.tab === "system") refreshSystemDevices();
  };
});

// JARVIS Input & Voice Mic
document.getElementById("btnSendJarvis").onclick = () => sendJarvisQuery(document.getElementById("jarvisInput").value);
document.getElementById("jarvisInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendJarvisQuery(e.target.value);
});

document.querySelectorAll(".chip-btn").forEach((btn) => {
  btn.onclick = () => sendJarvisQuery(btn.dataset.cmd);
});

document.getElementById("btnTtsToggle").onclick = async () => {
  state.ttsEnabled = !state.ttsEnabled;
  await api("/api/settings", "POST", { ttsEnabled: state.ttsEnabled });
  renderTopBar();
};

document.getElementById("btnTopPower").onclick = () => api("/api/tv/power", "POST", { state: "toggle" });

async function startVoiceMic() {
  const micBtn = document.getElementById("btnMic");
  const fsMicBtn = document.getElementById("btnFsMic");
  if (state.isRecording) {
    await api("/api/voice/stop", "POST", {});
    return;
  }

  if (state.voiceOnline) {
    state.isRecording = true;
    micBtn.classList.add("listening");
    fsMicBtn?.classList.add("listening");
    document.getElementById("micLabel").textContent = "LISTENING...";
    setFaceMood("listening", "LISTENING...");
    const recPoll = setInterval(async () => {
      try {
        const p = await api("/api/voice/poll");
        if (p.wakeState === "transcribing") {
          document.getElementById("micLabel").textContent = "THINKING...";
          setFaceMood("thinking", "TRANSCRIBING...");
        }
      } catch {}
    }, 250);
    try {
      const res = await api("/api/voice/listen", "POST", {});
      clearInterval(recPoll);
      state.isRecording = false;
      micBtn.classList.remove("listening");
      fsMicBtn?.classList.remove("listening");
      document.getElementById("micLabel").textContent = "SPEAK";
      if (res?.text) {
        await sendJarvisQuery(res.text);
      } else {
        setFaceMood("idle", "DIDN'T CATCH THAT");
      }
    } catch {
      clearInterval(recPoll);
      state.isRecording = false;
      micBtn.classList.remove("listening");
      fsMicBtn?.classList.remove("listening");
      document.getElementById("micLabel").textContent = "SPEAK";
      setFaceMood("idle");
    }
    return;
  }

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    openKeyboard("jarvisInput");
    return;
  }
  const rec = new SpeechRec();
  rec.lang = "en-US";
  rec.interimResults = false;
  micBtn.classList.add("listening");
  document.getElementById("micLabel").textContent = "LISTENING...";
  setFaceMood("listening", "LISTENING...");
  rec.onresult = (ev) => {
    const text = ev.results?.[0]?.[0]?.transcript || "";
    if (text) sendJarvisQuery(text);
  };
  rec.onerror = () => setFaceMood("idle");
  rec.onend = () => {
    micBtn.classList.remove("listening");
    document.getElementById("micLabel").textContent = "SPEAK";
    if (state.faceMood === "listening") setFaceMood("idle");
  };
  rec.start();
}

document.getElementById("btnMic").onclick = startVoiceMic;
document.getElementById("btnFsMic").onclick = startVoiceMic;
document.getElementById("btnFsType").onclick = () => openKeyboard("jarvisInput");
document.getElementById("faceViewport").onclick = () => {
  if (document.body.classList.contains("face-fullscreen")) {
    document.body.classList.remove("face-fullscreen");
  }
};
document.getElementById("btnFaceFullscreen").onclick = () => document.body.classList.toggle("face-fullscreen");
document.getElementById("btnFsExit").onclick = () => document.body.classList.remove("face-fullscreen");
document.getElementById("btnFaceTheme").onclick = async () => {
  const order = ["vega", "stark", "bmo"];
  const next = order[(order.indexOf(state.faceTheme) + 1) % order.length];
  setFaceTheme(next);
  await api("/api/settings", "POST", { faceTheme: next });
};
document.getElementById("btnVisionToggle").onclick = async () => {
  state.visionEnabled = !state.visionEnabled;
  await api("/api/settings", "POST", { visionEnabled: state.visionEnabled });
  renderTopBar();
};
document.getElementById("btnAlwaysOnToggle").onclick = async () => {
  state.alwaysOnMic = !state.alwaysOnMic;
  await api("/api/voice/wake", "POST", { enabled: state.alwaysOnMic });
  renderTopBar();
};
document.getElementById("camPipWrap").onclick = (e) => {
  e.stopPropagation();
  document.getElementById("camPipWrap").classList.toggle("hidden");
};

function startCameraAndWakeLoops() {
  setInterval(() => {
    if (!state.visionEnabled || !state.voiceOnline || state.isRecording || state.isThinking) return;
    if (!document.getElementById("tab-jarvis")?.classList.contains("active")) return;
    const pip = document.getElementById("camPipWrap");
    const img = document.getElementById("camPreview");
    if (!pip || !img || pip.classList.contains("hidden")) return;
    img.src = `/api/camera/snapshot?t=${Date.now()}`;
  }, 12000);

  let pollingWake = false;
  setInterval(async () => {
    if (pollingWake || !state.alwaysOnMic || state.isRecording || state.faceMood === "thinking" || state.faceMood === "speaking") {
      return;
    }
    pollingWake = true;
    try {
      const p = await api("/api/voice/poll");
      if (p.wakeState === "recording" && state.faceMood === "idle") {
        setFaceMood("listening", "HEARING YOU...");
      } else if (p.wakeState === "listening" && state.faceMood === "listening") {
        setFaceMood("idle");
      }
      if (p.pendingText) {
        await sendJarvisQuery(p.pendingText);
      }
    } catch {} finally {
      pollingWake = false;
    }
  }, 450);
}

// Remote Tab Actions
document.querySelectorAll("[data-key]").forEach((btn) => {
  btn.onclick = () => {
    setFaceMood("happy", btn.dataset.key.replace("KEY_", ""));
    api("/api/tv/key", "POST", { key: btn.dataset.key });
  };
});
document.querySelectorAll("[data-app]").forEach((btn) => {
  btn.onclick = () => api("/api/tv/app", "POST", { app: btn.dataset.app });
});
document.getElementById("btnTvWake").onclick = () => api("/api/tv/power", "POST", { state: "on" });
document.getElementById("btnTvSleep").onclick = () => api("/api/tv/power", "POST", { state: "off" });
document.getElementById("btnSendTvText").onclick = async () => {
  const inp = document.getElementById("tvTextInput");
  if (inp.value.trim()) {
    await api("/api/tv/text", "POST", { text: inp.value.trim() });
    inp.value = "";
  }
};
document.getElementById("btnSteamConnect").onclick = () => api("/api/steam/connect", "POST", {});
document.getElementById("btnSteamPin").onclick = () => api("/api/steam/pin", "POST", {});

// Lights Tab Actions
document.querySelectorAll("#roomPills .pill").forEach((p) => {
  p.onclick = () => {
    document.querySelectorAll("#roomPills .pill").forEach((x) => x.classList.remove("active"));
    p.classList.add("active");
    state.selectedRoom = p.dataset.room;
  };
});
document.getElementById("btnLightsOn").onclick = async () => {
  await api("/api/lights/control", "POST", { target: state.selectedRoom, power: "on" });
  await refreshState();
};
document.getElementById("btnLightsOff").onclick = async () => {
  await api("/api/lights/control", "POST", { target: state.selectedRoom, power: "off" });
  await refreshState();
};
document.getElementById("btnLightsScan").onclick = async () => {
  await api("/api/lights/scan", "POST", {});
  await refreshState();
};
document.getElementById("brightSlider").onchange = async (e) => {
  const val = Number(e.target.value);
  document.getElementById("brightVal").textContent = `${val}%`;
  await api("/api/lights/control", "POST", { target: state.selectedRoom, brightness: val });
  await refreshState();
};
document.getElementById("brightSlider").oninput = (e) => {
  document.getElementById("brightVal").textContent = `${e.target.value}%`;
};
document.querySelectorAll(".swatch").forEach((s) => {
  s.onclick = async () => {
    await api("/api/lights/control", "POST", { target: state.selectedRoom, color: s.dataset.color });
    await refreshState();
  };
});

// Climate Tab Actions
document.getElementById("btnTempUp").onclick = async () => {
  await api("/api/climate/control", "POST", { delta: 1 });
  await refreshState();
};
document.getElementById("btnTempDown").onclick = async () => {
  await api("/api/climate/control", "POST", { delta: -1 });
  await refreshState();
};
document.getElementById("btnUnitToggle").onclick = async () => {
  await api("/api/climate/control", "POST", { useFahrenheit: !state.useFahrenheit });
  await refreshState();
};
document.getElementById("btnSyncNest").onclick = async () => {
  await api("/api/climate/refresh", "POST", {});
  await refreshState();
};
document.querySelectorAll("[data-hvac]").forEach((b) => {
  b.onclick = async () => {
    await api("/api/climate/control", "POST", { mode: b.dataset.hvac });
    await refreshState();
  };
});

// Curator Tab Actions
document.querySelectorAll("[data-cquery]").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll("[data-cquery]").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    state.curatorQuery = b.dataset.cquery;
  };
});
document.getElementById("btnCurateAsk").onclick = async () => {
  document.getElementById("curatorSummary").textContent = "Querying local Qwen...";
  setFaceMood("thinking", "CURATING...");
  await api("/api/curator/generate", "POST", { query: state.curatorQuery });
  await refreshState();
  setFaceMood("happy", "PICKS READY");
};

// System Tab Actions & Device Pickers
document.querySelectorAll("[data-syspane]").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll("[data-syspane]").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".sys-pane").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`sys-pane-${btn.dataset.syspane}`)?.classList.add("active");
    if (btn.dataset.syspane === "devices") refreshSystemDevices();
  };
});

document.getElementById("btnRefreshDevices").onclick = refreshSystemDevices;
document.getElementById("btnAutoDetectUsb").onclick = async () => {
  await api("/api/system/auto-detect", "POST", {});
  await refreshSystemDevices();
  document.getElementById("saveMsg").textContent = "Auto-selected USB speaker, mic & camera ✓";
};
document.getElementById("devSinkSelect").onchange = async (e) => {
  if (!e.target.value) return;
  await api("/api/system/audio-sink", "POST", { sinkId: Number(e.target.value) });
  document.getElementById("saveMsg").textContent = "Speaker output updated ✓";
  await refreshSystemDevices();
};
document.getElementById("devOutVol").oninput = (e) => {
  document.getElementById("devOutVolVal").textContent = `${e.target.value}%`;
};
document.getElementById("devOutVol").onchange = async (e) => {
  await api("/api/system/audio-volume", "POST", { volume: Number(e.target.value) });
  document.getElementById("saveMsg").textContent = `Output volume ${e.target.value}% ✓`;
};
document.getElementById("devMicSelect").onchange = async (e) => {
  await api("/api/system/media-config", "POST", { micDevice: e.target.value });
  document.getElementById("saveMsg").textContent = "Microphone switched ✓";
};
document.getElementById("devCamSelect").onchange = async (e) => {
  await api("/api/system/media-config", "POST", { camDevice: e.target.value });
  document.getElementById("saveMsg").textContent = "Camera switched ✓";
};
document.getElementById("devMicGain").oninput = (e) => {
  document.getElementById("devMicGainVal").textContent = `${e.target.value}%`;
};
document.getElementById("devMicGain").onchange = async (e) => {
  await api("/api/system/media-config", "POST", { micGain: Number(e.target.value) });
  document.getElementById("saveMsg").textContent = `Mic gain ${e.target.value}% ✓`;
};
document.getElementById("btnTestPiVoice").onclick = async () => {
  await api("/api/voice/tts", "POST", { text: "V.E.G.A. audio systems online.", playOnPi: true });
  document.getElementById("saveMsg").textContent = "Played test audio on Pi output ✓";
};
document.getElementById("btnTestBrowserVoice").onclick = () => {
  speakJarvis("V.E.G.A. local intelligence online. Audio check complete.");
};
document.getElementById("btnBtScan").onclick = async () => {
  document.getElementById("saveMsg").textContent = "Scanning Bluetooth (5s)...";
  const d = await api("/api/system/bluetooth/scan", "POST", {});
  renderSystemDevices(d);
  document.getElementById("saveMsg").textContent = "Bluetooth scan complete ✓";
};
document.getElementById("btnBtDiscoverable").onclick = async () => {
  const cur = document.getElementById("btnBtDiscoverable").classList.contains("active");
  const res = await api("/api/system/bluetooth/action", "POST", { action: "discoverable", enabled: !cur });
  if (res.devices) renderSystemDevices(res.devices);
};
document.getElementById("btnCfgWebSearch").onclick = async () => {
  const cur = document.getElementById("btnCfgWebSearch").classList.contains("active");
  await api("/api/settings", "POST", { webSearchEnabled: !cur });
  await refreshState();
};

async function saveAllConfig() {
  await api("/api/settings", "POST", {
    aiProvider: document.getElementById("cfgAiProvider").value,
    faceTheme: document.getElementById("cfgFaceTheme").value,
    ollamaModel: document.getElementById("cfgOllamaModel").value,
    ollamaUrl: document.getElementById("cfgOllamaUrl").value,
    geminiModel: document.getElementById("cfgModel").value,
    geminiApiKey: document.getElementById("cfgGeminiKey").value,
    goveeApiKey: document.getElementById("cfgGoveeKey").value,
    steamPcHost: document.getElementById("cfgSteamHost").value,
    steamPin: document.getElementById("cfgSteamPin").value,
    nestProjectId: document.getElementById("cfgNestProject").value,
  });
  document.getElementById("saveMsg").textContent = "Saved to persistent storage ✓";
  await refreshState();
}

document.getElementById("btnSaveSettings").onclick = saveAllConfig;
document.getElementById("btnSaveHubSettings").onclick = saveAllConfig;
document.getElementById("btnReloadApp").onclick = () => window.location.reload();

// Touch On-Screen Keyboard
const KBD_LAYOUT = [
  ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "⌫"],
  ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
  ["a", "s", "d", "f", "g", "h", "j", "k", "l", "-"],
  ["⇧", "z", "x", "c", "v", "b", "n", "m", ".", "_"],
  ["SPACE", "CLEAR"],
];

function renderKeyboard() {
  const rowsEl = document.getElementById("kbdRows");
  rowsEl.innerHTML = "";
  for (const row of KBD_LAYOUT) {
    const rowDiv = document.createElement("div");
    rowDiv.className = "kbd-row";
    for (const key of row) {
      const btn = document.createElement("button");
      btn.className = `kbd-key ${key === "SPACE" || key === "CLEAR" ? "wide" : ""}`;
      const label = key.length === 1 && state.kbdShift ? key.toUpperCase() : key;
      btn.textContent = label;
      btn.onclick = () => {
        const prev = document.getElementById("kbdPreview");
        if (key === "⌫") prev.value = prev.value.slice(0, -1);
        else if (key === "SPACE") prev.value += " ";
        else if (key === "CLEAR") prev.value = "";
        else if (key === "⇧") {
          state.kbdShift = !state.kbdShift;
          renderKeyboard();
        } else {
          prev.value += label;
        }
      };
      rowDiv.appendChild(btn);
    }
    rowsEl.appendChild(rowDiv);
  }
}

function openKeyboard(targetId) {
  state.kbdTargetId = targetId;
  const target = document.getElementById(targetId);
  document.getElementById("kbdPreview").value = target ? target.value : "";
  renderKeyboard();
  document.getElementById("kbdModal").classList.remove("hidden");
}

document.querySelectorAll(".kbd-trigger").forEach((btn) => {
  btn.onclick = () => openKeyboard(btn.dataset.target);
});
document.getElementById("kbdDone").onclick = () => {
  const target = document.getElementById(state.kbdTargetId);
  if (target) target.value = document.getElementById("kbdPreview").value;
  document.getElementById("kbdModal").classList.add("hidden");
};
document.getElementById("kbdCancel").onclick = () => {
  document.getElementById("kbdModal").classList.add("hidden");
};

updateClock();
setInterval(updateClock, 15000);
startFaceEyeLoop();
setFaceMood("idle");
refreshState();
startCameraAndWakeLoops();
setInterval(() => {
  if (!state.isThinking) refreshState();
}, 20000);
