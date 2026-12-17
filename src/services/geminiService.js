import { store } from "../store.js";
import { tvService } from "./tvController.js";
import { controlLights } from "./lightsService.js";
import { controlThermostat } from "./climateService.js";
import { connectSteam, submitSteamPin } from "./steamService.js";
import { lookupFactCache, saveFactCache } from "./factCacheService.js";

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "qwen3.5:0.8b";
const DEFAULT_VOICE_URL = "http://127.0.0.1:4112";
const DEFAULT_SEARXNG_URL = "http://127.0.0.1:8888";

export async function checkSearxngHealth(searxngUrl = DEFAULT_SEARXNG_URL) {
  const base = String(searxngUrl || DEFAULT_SEARXNG_URL).replace(/\/+$/, "");
  try {
    const resp = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1500) });
    return { online: resp.ok };
  } catch {
    return { online: false };
  }
}

export async function searchSearxng(query, searxngUrl = DEFAULT_SEARXNG_URL) {
  const base = String(searxngUrl || DEFAULT_SEARXNG_URL).replace(/\/+$/, "");
  const cleanQ = String(query || "")
    .replace(/^(hey\s+vega|vega|hey\s+jarvis|jarvis|bmo|please|can\s+you\s+tell\s+me|can\s+you\s+find\s+me|can\s+you|tell\s+me|find\s+me|search\s+google\s+for|search\s+the\s+web\s+for|search\s+for|look\s+up|google)\s+/gi, "")
    .replace(/\b(please|can\s+you)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const finalQ = cleanQ || String(query || "").trim();
  if (!finalQ) return { ok: false, snippets: [] };
  try {
    const url = `${base}/search?q=${encodeURIComponent(finalQ)}&format=json&language=en-US`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (!resp.ok) return { ok: false, snippets: [], error: `HTTP ${resp.status}` };
    const data = await resp.json();
    const snippets = [];
    if (Array.isArray(data.answers) && data.answers.length) {
      snippets.push(`Instant Answer: ${String(data.answers[0]).slice(0, 220)}`);
    }
    if (Array.isArray(data.infoboxes) && data.infoboxes.length) {
      const box = data.infoboxes[0];
      const txt = [box.infobox, box.content].filter(Boolean).join(" — ");
      if (txt) snippets.push(`Info: ${txt.slice(0, 260)}`);
    }
    for (const r of (data.results || []).slice(0, 3)) {
      const line = [r.title, r.content].filter(Boolean).join(": ");
      if (line) snippets.push(line.slice(0, 160));
    }
    return { ok: snippets.length > 0, query: finalQ, snippets };
  } catch (err) {
    return { ok: false, snippets: [], error: err.message };
  }
}

export async function captureCameraBase64(voiceDaemonUrl = DEFAULT_VOICE_URL) {
  const base = String(voiceDaemonUrl || DEFAULT_VOICE_URL).replace(/\/+$/, "");
  try {
    const resp = await fetch(`${base}/camera/snapshot?w=192&h=144`, { signal: AbortSignal.timeout(5000) });
    if (!resp.ok) return null;
    const arr = new Uint8Array(await resp.arrayBuffer());
    return Buffer.from(arr).toString("base64");
  } catch {
    return null;
  }
}

export async function checkVoiceHealth(voiceDaemonUrl = DEFAULT_VOICE_URL) {
  const base = String(voiceDaemonUrl || DEFAULT_VOICE_URL).replace(/\/+$/, "");
  try {
    const resp = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) });
    if (!resp.ok) return { online: false };
    return await resp.json();
  } catch {
    return { online: false };
  }
}

export async function checkOllamaHealth(ollamaUrl = DEFAULT_OLLAMA_URL) {
  const base = String(ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  try {
    const resp = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!resp.ok) return { online: false, models: [], error: `HTTP ${resp.status}` };
    const data = await resp.json();
    const models = Array.isArray(data?.models) ? data.models.map((m) => m.name).filter(Boolean) : [];
    return { online: true, models };
  } catch (err) {
    return { online: false, models: [], error: err.message };
  }
}

async function callOllamaChat(ollamaUrl, model, systemPrompt, userPrompt, opts = 220, images = null) {
  const base = String(ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  const modelName = model || DEFAULT_OLLAMA_MODEL;
  const maxTokens = typeof opts === "object" && opts !== null ? (opts.maxTokens ?? 120) : Number(opts || 120);
  const jsonMode = typeof opts === "object" && opts !== null ? (opts.jsonMode ?? true) : true;
  const imgList = typeof opts === "object" && opts !== null && opts.images !== undefined ? opts.images : images;
  const userMessage = { role: "user", content: userPrompt };
  if (Array.isArray(imgList) && imgList.length > 0) {
    userMessage.images = imgList;
  }
  const makeBody = (includeThink) => {
    const body = {
      model: modelName,
      stream: false,
      keep_alive: "20m",
      options: {
        temperature: 0.15,
        num_ctx: 768,
        num_predict: maxTokens,
      },
      messages: [
        { role: "system", content: systemPrompt },
        userMessage,
      ],
    };
    if (jsonMode) body.format = "json";
    if (includeThink) body.think = false;
    return body;
  };

  for (const includeThink of [true, false]) {
    try {
      const resp = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makeBody(includeThink)),
        signal: AbortSignal.timeout(90000),
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        if (includeThink && resp.status === 400 && errBody.toLowerCase().includes("think")) {
          continue;
        }
        if (resp.status === 404 && modelName !== DEFAULT_OLLAMA_MODEL) {
          const health = await checkOllamaHealth(base);
          const fallbackModel = health.models?.[0];
          if (fallbackModel && fallbackModel !== modelName) {
            return callOllamaChat(base, fallbackModel, systemPrompt, userPrompt, { maxTokens, jsonMode, images: imgList });
          }
        }
        return { ok: false, error: `Ollama ${modelName} HTTP ${resp.status}: ${errBody.slice(0, 160)}` };
      }
      const root = await resp.json();
      const text = root?.message?.content;
      if (text && String(text).trim()) {
        return { ok: true, model: modelName, text: String(text).trim() };
      }
      return { ok: false, error: `Ollama ${modelName} returned empty content` };
    } catch (err) {
      return { ok: false, error: `Ollama ${modelName}: ${err.message}` };
    }
  }
  return { ok: false, error: "Ollama request failed" };
}

export async function prewarmOllama() {
  const s = store.get();
  if ((s.settings.aiProvider || "ollama") !== "ollama") return;
  const ollamaUrl = s.settings.ollamaUrl || DEFAULT_OLLAMA_URL;
  const ollamaModel = s.settings.ollamaModel || DEFAULT_OLLAMA_MODEL;
  try {
    await callOllamaChat(ollamaUrl, ollamaModel, "Reply OK.", "ping", { maxTokens: 4, jsonMode: false });
  } catch {}
}

function cleanJsonText(raw) {
  let cleaned = String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  if (cleaned.startsWith("```json")) cleaned = cleaned.slice(7);
  else if (cleaned.startsWith("```")) cleaned = cleaned.slice(3);
  if (cleaned.endsWith("```")) cleaned = cleaned.slice(0, -3);
  cleaned = cleaned.trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start !== -1 && end > start) {
    cleaned = cleaned.slice(start, end + 1);
  }
  return cleaned;
}

function sanitizeSpeech(text, fallback = "Done.") {
  if (!text) return fallback;
  let s = String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/[*#_`~{}\[\]"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const lower = s.toLowerCase();
  if (lower.includes("neighbor") || lower.includes("eardrum") || lower.includes("decibel") || !s) {
    return fallback;
  }
  return s;
}

const QUESTION_PREFIX_RE = /^(?:what|who|whose|whom|why|how|when|where|which|explain|tell me about|define|describe|is there|are there|do you know|search|google|look up)\b/;
const APP_TRIGGER_RE = /(?:^(?:youtube|prime video|netflix|disney(?:\s+plus|\+)?|spotify|plex|steam(?:\s+link)?)$|\b(?:open|launch|start|put on|load|play)\s+(?:the\s+)?(?:youtube|prime(?:\s+video)?|netflix|disney(?:\s+plus|\+)?|spotify|plex|steam(?:\s+link)?)\b)/;

function hasMultipleDeviceDomains(lowerQ) {
  if (QUESTION_PREFIX_RE.test(lowerQ.trim())) return false;
  const domains = [
    /\b(?:turn|switch|set|dim|brighten|lights?|lamps?|bulbs?|mood lighting|movie mode|nightlight)\b.*\b(?:lights?|lamps?|bulbs?|brightness|on|off|%|percent|mode|nightlight)\b/.test(lowerQ),
    /\b(?:thermostat|temperature|warmer|cooler|away eco|sleep routine|morning warmup)\b/.test(lowerQ),
    /\b(?:turn off|turn on|power off|power on|switch to)\b.*\b(?:tv|samsung|ember|fire tv)\b/.test(lowerQ),
    /\b(?:volume|mute|unmute|louder|quieter)\b/.test(lowerQ),
    APP_TRIGGER_RE.test(lowerQ),
  ].filter(Boolean).length;
  return domains >= 2 && /\b(and|then|also)\b|,/.test(lowerQ);
}

function parseMultiDeterministic(query) {
  const parts = String(query || "")
    .split(/\s*(?:,|;|\band\b|\bthen\b|\balso\b)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;
  const actions = [];
  for (const part of parts) {
    const parsed = parseDeterministicCommand(part, { allowMulti: true });
    if (!parsed || parsed.action === "none") return null;
    actions.push(parsed);
  }
  if (actions.length < 2) return null;
  return {
    actions,
    speech: actions.map((a) => a.speech).filter(Boolean).join(" "),
  };
}

export function parseDeterministicCommand(spoken, opts = {}) {
  const cleaned = String(spoken || "")
    .toLowerCase()
    .replace(/\b(vega|hey vega|jarvis|hey jarvis|please|can you|could you|would you kindly)\b/g, "")
    .trim();

  if (!cleaned) return { action: "none", speech: "Listening." };
  if (/^(hi|hello|hey|yo|good morning|good afternoon|good evening)[!.?]*$/.test(cleaned)) {
    return { action: "none", speech: "Online and standing by." };
  }
  if (/^(thanks|thank you|thx|appreciate it)[!.?]*$/.test(cleaned)) {
    return { action: "none", speech: "Anytime." };
  }
  if (/\b(who are you|what is your name|what's your name)\b/.test(cleaned)) {
    return { action: "none", speech: "I am V.E.G.A., your local smart home intelligence." };
  }
  if (!opts.allowMulti && hasMultipleDeviceDomains(cleaned)) return null;

  const isQuestion = QUESTION_PREFIX_RE.test(cleaned);

  if (/\b(?:what time is it|current time)\b|^time$/.test(cleaned)) {
    return {
      action: "none",
      speech: `It is ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`,
    };
  }
  if (/\b(?:what day is it|what's the date|what is the date|today's date)\b/.test(cleaned)) {
    return {
      action: "none",
      speech: `Today is ${new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}.`,
    };
  }

  // Only trigger device/app controls when not asking a general knowledge / search question
  if (!isQuestion) {
    if (/\b(?:lights?|lamps?|bulbs?|mood lighting|movie mode|nightlight)\b/.test(cleaned) || /\b(?:dim|brighten)\b.*\b(?:room|living|bed|all)\b/.test(cleaned)) {
      const target = cleaned.includes("bed") ? "bedroom" : cleaned.includes("living") || cleaned.includes("hall") ? "living room" : "all";
      if (/\boff\b/.test(cleaned)) return { action: "control_lights", target, power: "off", speech: `${target} lights off.` };
      const pct = cleaned.match(/(\d{1,3})\s*(%|percent)?/);
      if (pct && (/\b(bright|dim|set)\b/.test(cleaned) || cleaned.includes("%") || cleaned.includes("percent"))) {
        return { action: "control_lights", target, brightness: Number(pct[1]), speech: `Lights set to ${pct[1]} percent.` };
      }
      if (/\bdim\b/.test(cleaned)) return { action: "control_lights", target, brightness: 25, speech: "Dimming lights." };
      if (/\bbright(en)?\b/.test(cleaned)) return { action: "control_lights", target, brightness: 100, speech: "Lights to full brightness." };
      if (cleaned.includes("movie mode")) return { action: "control_lights", target, mode: "movie_mode", speech: "Movie mode engaged." };
      if (cleaned.includes("mood lighting")) return { action: "control_lights", target, mode: "mood_lighting", speech: "Mood lighting engaged." };
      if (cleaned.includes("cyber") || cleaned.includes("cyan")) return { action: "control_lights", target, mode: "cyber_cyan", speech: "Cyber blue lighting engaged." };
      if (cleaned.includes("nightlight")) return { action: "control_lights", target, mode: "nightlight", speech: "Nightlight engaged." };
      if (/\bon\b/.test(cleaned)) return { action: "control_lights", target, power: "on", speech: `${target} lights on.` };
    }

    if (/\b(thermostat|temperature|away eco|sleep routine|morning warmup)\b/.test(cleaned) || /\bmake it (warmer|cooler)\b/.test(cleaned)) {
      const tempMatch = cleaned.match(/(\d{2}(?:\.\d)?)/);
      if (cleaned.includes("away eco") || cleaned.includes("eco mode")) return { action: "control_thermostat", routine: "away_eco", speech: "Away Eco engaged." };
      if (cleaned.includes("sleep routine")) return { action: "control_thermostat", routine: "sleep", speech: "Sleep routine engaged." };
      if (cleaned.includes("morning warmup")) return { action: "control_thermostat", routine: "morning_warmup", speech: "Morning warmup engaged." };
      if (tempMatch) return { action: "control_thermostat", temperature: Number(tempMatch[1]), speech: `Thermostat set to ${tempMatch[1]} degrees.` };
      if (cleaned.includes("warmer") || /\bturn\b.*\bup\b/.test(cleaned)) return { action: "control_thermostat", delta: 1, speech: "Raising temperature." };
      if (cleaned.includes("cooler") || /\bturn\b.*\bdown\b/.test(cleaned)) return { action: "control_thermostat", delta: -1, speech: "Lowering temperature." };
    }

    if (/\b(volume up|turn up the volume|louder|crank it)\b/.test(cleaned)) {
      return { action: "adjust_volume", direction: "up", steps: 3, speech: "Volume up." };
    }
    if (/\b(volume down|turn down the volume|quieter|softer)\b/.test(cleaned)) {
      return { action: "adjust_volume", direction: "down", steps: 3, speech: "Volume down." };
    }
    if (/\bunmute\b/.test(cleaned)) return { action: "adjust_volume", direction: "unmute", speech: "Audio restored." };
    if (/\bmute(\s+the\s+tv|\s+tv)?\b/.test(cleaned) && cleaned.length < 24) return { action: "adjust_volume", direction: "mute", speech: "Audio muted." };
    if (/^(?:pause|pause tv|pause the tv|stop playing)$/.test(cleaned)) return { action: "control_playback", command: "pause", speech: "Paused." };
    if (/^(?:resume|play|resume tv|play tv)$/.test(cleaned)) return { action: "control_playback", command: "play", speech: "Playing." };
    if (/^(?:go home|home screen)$/.test(cleaned)) return { action: "navigate_hub", key: "home", speech: "Going home." };
    if (/^(?:go back)$/.test(cleaned)) return { action: "navigate_hub", key: "back", speech: "Going back." };

    if (/\bsteam\b.*\bpin\b/.test(cleaned)) return { action: "enter_steam_pin_on_tv", speech: "Entering Steam PIN." };
    if (/^(?:steam|steam link)$/.test(cleaned) || /\b(?:open|launch|start|connect)\s+(?:the\s+)?steam(?:\s+link)?\b/.test(cleaned)) {
      return { action: "connect_steam", speech: "Connecting Steam Link." };
    }

    const appMatch = cleaned.match(/^(?:(?:open|launch|start|put on|load|play|watch)\s+(?:the\s+)?)?(youtube|prime video|prime|netflix|disney(?:\s+plus|\+)?|spotify|plex)(?:\s+app|\s+on\s+tv)?$/);
    const appPhrase = appMatch || cleaned.match(/\b(?:open|launch|start|put on|load)\s+(?:the\s+)?(youtube|prime video|prime|netflix|disney(?:\s+plus|\+)?|spotify|plex)\b/);
    if (appPhrase) {
      const token = appPhrase[1].toUpperCase();
      if (token.startsWith("YOUTUBE")) return { action: "launch_app", appName: "YOUTUBE", speech: "Opening YouTube." };
      if (token.startsWith("PRIME")) return { action: "launch_app", appName: "PRIME", speech: "Opening Prime Video." };
      if (token.startsWith("NETFLIX")) return { action: "launch_app", appName: "NETFLIX", speech: "Opening Netflix." };
      if (token.startsWith("DISNEY")) return { action: "launch_app", appName: "DISNEY", speech: "Opening Disney Plus." };
      if (token.startsWith("SPOTIFY")) return { action: "launch_app", appName: "SPOTIFY", speech: "Opening Spotify." };
      if (token.startsWith("PLEX")) return { action: "launch_app", appName: "PLEX", speech: "Opening Plex." };
    }

    if (/\b(?:turn off|power off|shut off)\s+(?:the\s+)?tv\b|^tv off$|^power off$/.test(cleaned)) return { action: "power_control", state: "off", speech: "Powering off." };
    if (/\b(?:turn on|power on|wake)\s+(?:the\s+)?tv\b|^tv on$|^power on$/.test(cleaned)) return { action: "power_control", state: "on", speech: "Powering on." };
    if (/\b(?:switch to|use|target|select)\s+(?:the\s+)?samsung\b/.test(cleaned)) return { action: "switch_device", target: "samsung", speech: "Switched to Samsung TV." };
    if (/\b(?:switch to|use|target|select)\s+(?:the\s+)?living room(?:\s+tv)?\b/.test(cleaned)) return { action: "switch_device", target: "living room", speech: "Switched to Living Room TV." };
    if (/\b(?:switch to|use|target|select)\s+(?:the\s+)?(?:ember|fire tv)\b/.test(cleaned)) return { action: "switch_device", target: "ember", speech: "Switched to Ember Fire TV." };
    if (/\b(?:system status|hub status|status check|are you online)\b/.test(cleaned)) return { action: "get_hub_status", speech: "All systems nominal." };
  }
  return null;
}

export async function dispatchJarvisAction(actObj) {
  if (Array.isArray(actObj?.actions) && actObj.actions.length > 0) {
    const valid = actObj.actions.filter((a) => a && a.action && a.action !== "none").slice(0, 5);
    if (valid.length > 0) {
      const results = [];
      for (const step of valid) {
        results.push(await dispatchJarvisAction(step));
      }
      const summary = results.map((r) => r.summary).filter(Boolean).join(" • ") || "Multi-step task";
      const speech = sanitizeSpeech(actObj.speech, results.map((r) => r.speech).join(" "));
      return {
        success: results.every((r) => r.success),
        action: valid[valid.length - 1].action,
        actions: results.map((r) => r.action),
        summary,
        speech,
      };
    }
  }

  const action = actObj.action || "none";
  const speech = sanitizeSpeech(actObj.speech, "Done, sir.");

  switch (action) {
    case "adjust_volume": {
      const dir = String(actObj.direction || "up").toLowerCase();
      const steps = Math.min(Math.max(Number(actObj.steps) || 1, 1), 5);
      if (dir === "up" || dir === "down") {
        const key = dir === "up" ? "KEY_VOLUP" : "KEY_VOLDOWN";
        for (let i = 0; i < steps; i++) {
          await tvService.sendKey(key);
          await new Promise((r) => setTimeout(r, 150));
        }
        return { success: true, action, summary: `Volume ${dir} x${steps}`, speech: sanitizeSpeech(actObj.speech, `Volume ${dir}, sir.`) };
      }
      await tvService.sendKey("KEY_MUTE");
      return { success: true, action, summary: dir === "unmute" ? "Audio Restored" : "Audio Muted", speech };
    }
    case "launch_app": {
      const app = String(actObj.appName || "PRIME").toUpperCase();
      if (app === "STEAMLINK" || app === "STEAM") {
        const r = await connectSteam();
        return { success: r.success, action: "connect_steam", summary: r.message, speech };
      }
      await tvService.launchApp(app, actObj.contentTitle || "");
      return { success: true, action, summary: `Launched ${app}`, speech };
    }
    case "connect_steam": {
      const r = await connectSteam();
      return { success: r.success, action, summary: r.message, speech };
    }
    case "enter_steam_pin_on_tv": {
      const r = await submitSteamPin(actObj.pin);
      return { success: r.success, action, summary: r.message, speech };
    }
    case "control_playback": {
      const map = { pause: "KEY_PAUSE", play: "KEY_PLAY", stop: "KEY_STOP", forward: "KEY_FF", rewind: "KEY_REWIND" };
      await tvService.sendKey(map[actObj.command] || "KEY_PLAY_PAUSE");
      return { success: true, action, summary: `Playback: ${actObj.command || "play"}`, speech };
    }
    case "navigate_hub": {
      const map = { up: "KEY_UP", down: "KEY_DOWN", left: "KEY_LEFT", right: "KEY_RIGHT", select: "KEY_OK", back: "KEY_BACK", home: "KEY_HOME" };
      await tvService.sendKey(map[actObj.key] || "KEY_OK");
      return { success: true, action, summary: `Nav: ${actObj.key || "select"}`, speech };
    }
    case "switch_device": {
      const dev = tvService.setActiveDevice(actObj.target || "");
      return {
        success: Boolean(dev),
        action,
        summary: dev ? `Switched to ${dev.name}` : "Device not found",
        speech: dev ? sanitizeSpeech(actObj.speech, `Switched to ${dev.name}, sir.`) : "Device not found, sir.",
      };
    }
    case "power_control": {
      await tvService.power(actObj.state || "off");
      return { success: true, action, summary: `Power ${actObj.state || "off"}`, speech };
    }
    case "control_lights": {
      const res = await controlLights(actObj);
      return { success: res.success, action, summary: res.summary, speech };
    }
    case "control_thermostat": {
      const res = await controlThermostat(actObj);
      return { success: res.success, action, summary: res.message, speech };
    }
    case "get_hub_status": {
      const st = tvService.getStatus();
      return {
        success: true,
        action,
        summary: st.statusText,
        speech: `Online and targeting ${st.activeDevice?.name || "home hub"}, sir.`,
      };
    }
    default:
      return { success: true, action: "none", summary: "J.A.R.V.I.S. Response", speech };
  }
}

export async function runJarvisCommand(query, opts = {}) {
  const s = store.get();
  const ollamaUrl = s.settings.ollamaUrl || DEFAULT_OLLAMA_URL;
  const ollamaModel = s.settings.ollamaModel || DEFAULT_OLLAMA_MODEL;
  const voiceUrl = s.settings.voiceDaemonUrl || DEFAULT_VOICE_URL;
  const searxngUrl = s.settings.searxngUrl || DEFAULT_SEARXNG_URL;
  store.appendJarvisLog("user", query);

  const lowerQ = String(query || "").toLowerCase();
  const explicitVision = /\b(see me|can you see|look at|what do you see|what am i|who is in|in front of|wearing|holding|shirt|face|hair|room|behind me|camera|describe me|how do i look)\b/.test(lowerQ);

  const forceRefresh = /\b(search again|check again|refresh|force search)\b/.test(lowerQ);

  // Instant 0ms deterministic path for greetings, time/date, single OR multi-step home controls
  if (!explicitVision) {
    const multiFast = parseMultiDeterministic(query);
    if (multiFast) {
      const result = await dispatchJarvisAction(multiFast);
      store.appendJarvisLog("jarvis", result.speech, result.summary);
      return { ...result, model: `${ollamaModel} (instant)` };
    }
    const fast = parseDeterministicCommand(query);
    if (fast) {
      const result = await dispatchJarvisAction(fast);
      store.appendJarvisLog("jarvis", result.speech, result.summary);
      return { ...result, model: `${ollamaModel} (instant)` };
    }
  }

  // Tier 3 classifier: detect queries needing current real-world grounding (politics, leaders, news, prices, live state)
  const explicitWebPhrase =
    /\b(google|search(\s+the\s+web|\s+online|\s+google|\s+for|\s+about|\s+again)?|look\s+up|browse(\s+the\s+web)?|check\s+(online|again)|web\s+search|live\s+results?)\b/.test(
      lowerQ
    );
  const politicsOrLeaders =
    /\b(president|prime\s+minister|vice\s+president|governor|mayor|senator|congress|parliament|speaker|chancellor|minister|leader\s+of|king\s+of|queen\s+of|pope|ceo\s+of|politic(?:s|al|ian)?|election|administration|white\s+house|who\s+is\s+the)\b/.test(
      lowerQ
    );
  const mutableCurrent =
    /\b(latest|news|headlines|current|currently|events|breaking|happening|right\s+now|as\s+of\s+today|today'?s|yesterday|this\s+(week|month|year)|recent|recently|who\s+won|winner|champion|score|scores|standings|weather|forecast|stock|share\s+price|crypto|bitcoin|ethereum|price\s+of|exchange\s+rate|net\s+worth|population\s+of|richest|still\s+alive|release\s+date)\b/.test(
      lowerQ
    );
  const wantsWebSearch =
    Boolean(s.settings.webSearchEnabled ?? true) &&
    !explicitVision &&
    !hasMultipleDeviceDomains(lowerQ) &&
    (explicitWebPhrase || politicsOrLeaders || mutableCurrent);

  // Tier 2: Check local persistent Grounded Fact Cache before calling SearXNG + LLM
  if (wantsWebSearch && !forceRefresh) {
    const cached = lookupFactCache(query);
    if (cached) {
      store.appendJarvisLog("jarvis", cached.speech, `Cached Web Fact`);
      return {
        success: true,
        action: "cached_fact",
        summary: "Cached Web Fact",
        speech: cached.speech,
        model: "fact-cache (instant)",
      };
    }
  }

  const runSearchAndAnswer = async (searchInput) => {
    const sr = await searchSearxng(searchInput, searxngUrl);
    if (!sr.ok || !sr.snippets.length) return null;
    const searchSys =
      `You are VEGA, a factual AI. Today is ${new Date().toISOString().slice(0, 10)}. ` +
      `Answer the question directly in 1-2 short spoken sentences using ONLY these live search results. Plain text only.`;
    const searchUser = `Question: ${query}\nResults:\n- ${sr.snippets.join("\n- ")}`;
    const aiSearchRes = await callOllamaChat(ollamaUrl, ollamaModel, searchSys, searchUser, { maxTokens: 65, jsonMode: false });
    if (aiSearchRes.ok) {
      const speech = sanitizeSpeech(aiSearchRes.text, sr.snippets[0]);
      saveFactCache(query, speech, sr.query);
      store.appendJarvisLog("jarvis", speech, `Web: ${sr.query}`);
      return { success: true, action: "web_search", summary: `Web: ${sr.query}`, speech, model: `${ollamaModel} + searxng` };
    }
    return null;
  };

  if (wantsWebSearch) {
    const searchResult = await runSearchAndAnswer(query);
    if (searchResult) return searchResult;
  }

  // Only attach webcam image when Vision is enabled AND user asks something visual
  const useVision = typeof opts.vision === "boolean" ? opts.vision : (Boolean(s.settings.visionEnabled) && explicitVision);
  let images = null;
  if (useVision) {
    const b64 = await captureCameraBase64(voiceUrl);
    if (b64) images = [b64];
  }

  const isMultiTool = !images && hasMultipleDeviceDomains(lowerQ);
  const mightBeDeviceControl =
    !images &&
    !QUESTION_PREFIX_RE.test(lowerQ.trim()) &&
    (isMultiTool ||
      APP_TRIGGER_RE.test(lowerQ) ||
      /\b(thermostat|lights?|lamps?|bulbs?|volume|mute|unmute|tv\s+(?:on|off)|(?:turn|power)\s+(?:on|off)\s+(?:the\s+)?(?:tv|lights?))\b/.test(
        lowerQ
      ));
  const isComplexReasoning =
    !images &&
    !mightBeDeviceControl &&
    /\b(compare|difference\s+between|pros\s+and\s+cons|plan|schedule|calculate|how\s+long|if\s+i|step\s+by\s+step|troubleshoot|why\s+would|explain\s+how|analyze)\b/.test(
      lowerQ
    );

  const systemPrompt = images
    ? `You are VEGA with a webcam. Describe what you see in 1 brief sentence under 18 words. Plain text only.`
    : isMultiTool
      ? `You are VEGA home planner. Output ONLY compact JSON for the requested actions, e.g. {"actions":[{"action":"control_lights","target":"bedroom","brightness":25},{"action":"control_thermostat","temperature":20}],"speech":"Done."}`
      : mightBeDeviceControl
        ? `You are VEGA home controller. Reply ONLY JSON: {"action":"none|adjust_volume|launch_app|control_playback|power_control|control_lights|control_thermostat","speech":"short reply"}`
        : isComplexReasoning
          ? `You are VEGA, a precise analytical AI. Answer clearly and accurately in 2 concise spoken sentences. Plain text only.`
          : `You are VEGA, a sharp sci-fi AI. Answer in 1 brief spoken sentence under 20 words. Plain text only.`;

  const aiRes = await callOllamaChat(ollamaUrl, ollamaModel, systemPrompt, query, {
    maxTokens: images ? 36 : isMultiTool ? 130 : mightBeDeviceControl ? 50 : isComplexReasoning ? 85 : 40,
    jsonMode: mightBeDeviceControl,
    images,
  });

  if (aiRes.ok) {
    if (!mightBeDeviceControl) {
      const plain = sanitizeSpeech(aiRes.text, "Ready.");
      store.appendJarvisLog("jarvis", plain, images ? "V.E.G.A. Vision" : "V.E.G.A. Reply");
      return { success: true, action: "none", summary: images ? "V.E.G.A. Vision" : "V.E.G.A. Reply", speech: plain, model: aiRes.model };
    }
    try {
      const parsed = JSON.parse(cleanJsonText(aiRes.text));
      const result = await dispatchJarvisAction(parsed);
      store.appendJarvisLog("jarvis", result.speech, result.summary);
      return { ...result, model: aiRes.model };
    } catch {
      const plain = sanitizeSpeech(aiRes.text, "Ready.");
      store.appendJarvisLog("jarvis", plain, "V.E.G.A. Reply");
      return { success: true, action: "none", summary: "V.E.G.A. Reply", speech: plain, model: aiRes.model };
    }
  }

  const errMsg = {
    success: false,
    action: "none",
    summary: "Ollama Error",
    speech: aiRes.error || "Local Qwen model did not respond.",
    model: ollamaModel,
  };
  store.appendJarvisLog("jarvis", errMsg.speech, errMsg.summary);
  return errMsg;
}

export async function generatePrimeCurator(historyInput, userQuery = "") {
  const s = store.get();
  const ollamaUrl = s.settings.ollamaUrl || DEFAULT_OLLAMA_URL;
  const ollamaModel = s.settings.ollamaModel || DEFAULT_OLLAMA_MODEL;
  const history = Array.isArray(historyInput) && historyInput.length ? historyInput : s.watchHistory;

  const watchedList = history.map((h) => (typeof h === "string" ? h : h.title)).slice(0, 20);
  const prompt =
    `You are an elite streaming movie & TV curator for Amazon Prime Video.\n` +
    `Watched titles: ${watchedList.length ? watchedList.join(", ") : "None yet"}.\n` +
    `User Request: ${userQuery || "Suggest 4 incredible movies or TV shows included with Prime tonight."}\n` +
    `Rules:\n` +
    `1. INCLUDED WITH PRIME ONLY (no rent/buy or paid add-ons).\n` +
    `2. NEVER repeat already watched titles.\n` +
    `3. Return strictly valid JSON:\n` +
    `{\n` +
    `  "aiMessage": "1-sentence intro summarizing taste",\n` +
    `  "recommendations": [\n` +
    `    { "title": "Title", "year": "2024", "genre": "Sci-Fi // Thriller", "matchScore": 96, "aiRationale": "2 sentences", "amazonUrl": "https://www.primevideo.com" }\n` +
    `  ]\n` +
    `}`;

  const aiRes = await callOllamaChat(ollamaUrl, ollamaModel, "Return strictly valid JSON only.", prompt, 650);

  if (aiRes.ok) {
    try {
      const parsed = JSON.parse(cleanJsonText(aiRes.text));
      if (Array.isArray(parsed.recommendations) && parsed.recommendations.length > 0) {
        s.recommendations = parsed.recommendations;
        s.tasteSummary = parsed.aiMessage || s.tasteSummary;
        store.save();
        return { success: true, model: aiRes.model, aiMessage: s.tasteSummary, recommendations: s.recommendations };
      }
    } catch {}
  }

  const fallbackRecs = [
    {
      title: "Reacher",
      year: "2022",
      genre: "Action // Crime // Mystery",
      matchScore: 99,
      aiRationale: "Razor-sharp investigative thrills and bone-crunching action included with Prime.",
      amazonUrl: "https://www.primevideo.com/region/na/detail/0TRCRBUHOC542KOG0L5Y2ZJ721",
    },
    {
      title: "Fallout",
      year: "2024",
      genre: "Sci-Fi // Dark Comedy",
      matchScore: 98,
      aiRationale: "High-stakes post-apocalyptic storytelling with retro-futuristic style.",
      amazonUrl: "https://www.primevideo.com/region/na/detail/0HAIB441SS1B144T2O13A0108A",
    },
    {
      title: "The Boys",
      year: "2019",
      genre: "Dark Satire // Action",
      matchScore: 96,
      aiRationale: "Subversive, razor-sharp superhero critique.",
      amazonUrl: "https://www.primevideo.com/region/na/detail/0KRGHGCH2WJ755Q7L5GPMICSR1",
    },
    {
      title: "Invincible",
      year: "2021",
      genre: "Animation // Action",
      matchScore: 95,
      aiRationale: "Uncompromising sci-fi superhero drama.",
      amazonUrl: "https://www.primevideo.com/region/na/detail/0R22MYOIS7102Y3805NZ4757KM",
    },
  ];
  s.recommendations = fallbackRecs;
  s.tasteSummary = "Curated Prime Video selections matching your streaming taste.";
  store.save();
  return { success: true, model: "curated-fallback", aiMessage: s.tasteSummary, recommendations: fallbackRecs };
}
