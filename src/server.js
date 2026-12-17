import "dotenv/config";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { store } from "./store.js";
import { tvService } from "./services/tvController.js";
import { controlLights, scanLanLights, LIGHTING_MODES } from "./services/lightsService.js";
import { controlThermostat, refreshThermostat } from "./services/climateService.js";
import { connectSteam, submitSteamPin, steamHealth } from "./services/steamService.js";
import { runJarvisCommand, generatePrimeCurator, prewarmOllama, checkOllamaHealth, checkVoiceHealth, checkSearxngHealth } from "./services/geminiService.js";
import { getSystemDevices, setAudioSink, setAudioVolume, scanBluetoothDevices, runBluetoothAction } from "./services/systemDevices.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
  });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function getCpuTempC() {
  try {
    const raw = fs.readFileSync("/sys/class/thermal/thermal_zone0/temp", "utf8").trim();
    return Math.round((Number(raw) / 1000) * 10) / 10;
  } catch {
    return null;
  }
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === "/" ? "/index.html" : reqPath.split("?")[0];
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

export function createServer() {
  return http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type,Authorization",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    try {
      // Health & Always-On API Status (also Mastra /health compatible)
      if (req.method === "GET" && (pathname === "/health" || pathname === "/api/health")) {
        const s = store.get();
        const [ollama, voice, searxng] = await Promise.all([
          checkOllamaHealth(s.settings.ollamaUrl),
          checkVoiceHealth(s.settings.voiceDaemonUrl),
          checkSearxngHealth(s.settings.searxngUrl),
        ]);
        return sendJson(res, 200, {
          status: "ONLINE",
          platform: `${os.platform()}/${os.arch()}`,
          hostname: os.hostname(),
          uptimeSec: Math.round(os.uptime()),
          cpuTempC: getCpuTempC(),
          aiProvider: "ollama",
          aiModel: s.settings.ollamaModel || "qwen3.5:0.8b",
          ollamaOnline: ollama.online,
          ollamaModels: ollama.models,
          voiceOnline: Boolean(voice.online),
          searxngOnline: Boolean(searxng.online),
          webSearchEnabled: Boolean(s.settings.webSearchEnabled ?? true),
          wakeEnabled: Boolean(voice.wakeEnabled),
          tv: tvService.getStatus(),
          timestamp: new Date().toISOString(),
        });
      }

      // Full dashboard state snapshot
      if (req.method === "GET" && pathname === "/api/state") {
        const s = store.get();
        const voice = await checkVoiceHealth(s.settings.voiceDaemonUrl);
        return sendJson(res, 200, {
          tv: tvService.getStatus(),
          devices: s.devices,
          lights: s.lights,
          lightingModes: LIGHTING_MODES,
          thermostat: s.thermostat,
          climateRoutines: s.climateRoutines,
          climatePrefs: s.climatePrefs,
          watchHistory: s.watchHistory,
          recommendations: s.recommendations,
          tasteSummary: s.tasteSummary,
          jarvisLog: s.jarvisLog,
          settings: {
            aiProvider: "ollama",
            ollamaUrl: s.settings.ollamaUrl || "http://127.0.0.1:11434",
            ollamaModel: s.settings.ollamaModel || "qwen3.5:0.8b",
            visionEnabled: Boolean(s.settings.visionEnabled ?? true),
            webSearchEnabled: Boolean(s.settings.webSearchEnabled ?? true),
            alwaysOnMic: Boolean(voice.online ? voice.wakeEnabled : s.settings.alwaysOnMic),
            voiceOnline: Boolean(voice.online),
            micDevice: voice.micDevice || s.settings.micDevice || "plughw:2,0",
            camDevice: voice.camDevice || s.settings.camDevice || "/dev/video0",
            micGain: typeof voice.micGain === "number" ? voice.micGain : (s.settings.micGain ?? 86),
            hasGoveeKey: Boolean(s.settings.goveeApiKey),
            steamPcHost: s.settings.steamPcHost,
            steamHelperPort: s.settings.steamHelperPort,
            steamPin: s.settings.steamPin,
            ttsEnabled: s.settings.ttsEnabled,
            faceTheme: s.settings.faceTheme || "bmo",
          },
        });
      }

      // Local Camera & Voice Daemon Proxies
      if (req.method === "GET" && pathname === "/api/camera/snapshot") {
        const vUrl = (store.get().settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        const r = await fetch(`${vUrl}/camera/snapshot`, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) return sendJson(res, 503, { success: false, error: "Camera unavailable" });
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Content-Length": buf.length });
        res.end(buf);
        return;
      }

      if (req.method === "GET" && pathname === "/api/voice/poll") {
        const vUrl = (store.get().settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        try {
          const r = await fetch(`${vUrl}/wake/poll`, { signal: AbortSignal.timeout(1500) });
          return sendJson(res, 200, await r.json());
        } catch {
          return sendJson(res, 200, { online: false, wakeEnabled: false, wakeState: "idle", pendingText: null });
        }
      }

      if (req.method === "POST" && pathname === "/api/voice/listen") {
        const body = await readJsonBody(req);
        const vUrl = (store.get().settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        const r = await fetch(`${vUrl}/listen`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
        return sendJson(res, r.status, await r.json());
      }

      if (req.method === "POST" && pathname === "/api/voice/stop") {
        const vUrl = (store.get().settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        const r = await fetch(`${vUrl}/listen/stop`, { method: "POST", body: "{}", signal: AbortSignal.timeout(2000) });
        return sendJson(res, r.status, await r.json());
      }

      if (req.method === "POST" && pathname === "/api/voice/wake") {
        const body = await readJsonBody(req);
        const vUrl = (store.get().settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        const enabled = Boolean(body.enabled);
        store.get().settings.alwaysOnMic = enabled;
        store.save();
        const r = await fetch(`${vUrl}/wake`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled }),
          signal: AbortSignal.timeout(3000),
        });
        return sendJson(res, r.status, await r.json());
      }

      if (req.method === "POST" && pathname === "/api/voice/tts") {
        const body = await readJsonBody(req);
        const vUrl = (store.get().settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        const r = await fetch(`${vUrl}/tts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: body.text || "", playOnPi: Boolean(body.playOnPi) }),
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) return sendJson(res, 503, { success: false, error: "TTS unavailable" });
        if (body.playOnPi) {
          return sendJson(res, 200, await r.json());
        }
        const wav = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store", "Content-Length": wav.length });
        res.end(wav);
        return;
      }

      // System Hardware Devices & Bluetooth Control
      if (req.method === "GET" && pathname === "/api/system/devices") {
        const s = store.get();
        const [devs, voice] = await Promise.all([
          getSystemDevices(),
          checkVoiceHealth(s.settings.voiceDaemonUrl),
        ]);
        return sendJson(res, 200, {
          ...devs,
          activeMic: voice.micDevice || s.settings.micDevice || "plughw:2,0",
          activeCamera: voice.camDevice || s.settings.camDevice || "/dev/video0",
          micGain: typeof voice.micGain === "number" ? voice.micGain : (s.settings.micGain ?? 75),
        });
      }

      if (req.method === "POST" && pathname === "/api/system/audio-sink") {
        const body = await readJsonBody(req);
        const resSink = await setAudioSink(body.sinkId);
        const vUrl = (store.get().settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        fetch(`${vUrl}/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ manualSinkOverride: true }),
          signal: AbortSignal.timeout(2000),
        }).catch(() => {});
        return sendJson(res, 200, resSink);
      }

      if (req.method === "POST" && pathname === "/api/system/auto-detect") {
        const vUrl = (store.get().settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        const r = await fetch(`${vUrl}/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ autoDetect: true }),
          signal: AbortSignal.timeout(4000),
        });
        return sendJson(res, 200, await r.json());
      }

      if (req.method === "POST" && pathname === "/api/system/audio-volume") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await setAudioVolume(body.volume));
      }

      if (req.method === "POST" && pathname === "/api/system/bluetooth/scan") {
        return sendJson(res, 200, await scanBluetoothDevices());
      }

      if (req.method === "POST" && pathname === "/api/system/bluetooth/action") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await runBluetoothAction(body.action, body.mac, body.enabled));
      }

      if (req.method === "POST" && pathname === "/api/system/media-config") {
        const body = await readJsonBody(req);
        const s = store.get();
        if (typeof body.micDevice === "string" && body.micDevice.trim()) s.settings.micDevice = body.micDevice.trim();
        if (typeof body.camDevice === "string" && body.camDevice.trim()) s.settings.camDevice = body.camDevice.trim();
        if (body.micGain !== undefined) s.settings.micGain = Number(body.micGain);
        store.save();
        const vUrl = (s.settings.voiceDaemonUrl || "http://127.0.0.1:4112").replace(/\/+$/, "");
        try {
          const r = await fetch(`${vUrl}/config`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              micDevice: s.settings.micDevice,
              camDevice: s.settings.camDevice,
              micGain: s.settings.micGain,
            }),
            signal: AbortSignal.timeout(4000),
          });
          return sendJson(res, 200, await r.json());
        } catch (err) {
          return sendJson(res, 200, { success: true, savedOnly: true, error: err.message });
        }
      }

      // J.A.R.V.I.S. Always-On AI Command
      if (req.method === "POST" && pathname === "/api/jarvis/command") {
        const body = await readJsonBody(req);
        const result = await runJarvisCommand(body.query || body.command || "", {
          vision: typeof body.vision === "boolean" ? body.vision : undefined,
        });
        return sendJson(res, 200, result);
      }

      // Mastra-compatible TV Remote Agent Endpoint
      if (req.method === "POST" && pathname === "/api/agents/tv-remote/command") {
        const body = await readJsonBody(req);
        if (body.deviceIp) {
          const match = tvService.getDevices().find((d) => d.ipAddress === body.deviceIp);
          if (match) tvService.setActiveDevice(match.id);
        }
        const result = await runJarvisCommand(body.command || "");
        return sendJson(res, 200, { success: result.success, data: result.speech, result });
      }

      // TV Endpoints
      if (req.method === "GET" && pathname === "/api/tv/devices") {
        return sendJson(res, 200, { devices: tvService.getDevices(), ...tvService.getStatus() });
      }
      if (req.method === "POST" && pathname === "/api/tv/active") {
        const body = await readJsonBody(req);
        const dev = tvService.setActiveDevice(body.id || body.target);
        return sendJson(res, dev ? 200 : 404, { success: Boolean(dev), ...tvService.getStatus() });
      }
      if (req.method === "POST" && pathname === "/api/tv/devices") {
        const body = await readJsonBody(req);
        const dev = tvService.addOrUpdateDevice(body);
        return sendJson(res, 200, { success: true, device: dev, ...tvService.getStatus() });
      }
      if (req.method === "POST" && pathname === "/api/tv/connect") {
        const ok = await tvService.connect();
        return sendJson(res, 200, { success: ok, ...tvService.getStatus() });
      }
      if (req.method === "POST" && pathname === "/api/tv/key") {
        const body = await readJsonBody(req);
        const ok = await tvService.sendKey(body.key);
        return sendJson(res, 200, { success: ok, key: body.key });
      }
      if (req.method === "POST" && pathname === "/api/tv/text") {
        const body = await readJsonBody(req);
        const ok = await tvService.sendText(body.text || "");
        return sendJson(res, 200, { success: ok });
      }
      if (req.method === "POST" && pathname === "/api/tv/app") {
        const body = await readJsonBody(req);
        const ok = await tvService.launchApp(body.app || body.appName, body.title || "");
        return sendJson(res, 200, { success: ok });
      }
      if (req.method === "POST" && pathname === "/api/tv/power") {
        const body = await readJsonBody(req);
        const ok = await tvService.power(body.state || "toggle");
        return sendJson(res, 200, { success: ok });
      }

      // Lights Endpoints
      if (req.method === "GET" && pathname === "/api/lights") {
        return sendJson(res, 200, { lights: store.get().lights, modes: LIGHTING_MODES });
      }
      if (req.method === "POST" && pathname === "/api/lights/scan") {
        const resScan = await scanLanLights();
        return sendJson(res, 200, { success: true, ...resScan });
      }
      if (req.method === "POST" && pathname === "/api/lights/control") {
        const body = await readJsonBody(req);
        const resLight = await controlLights(body);
        return sendJson(res, 200, resLight);
      }

      // Climate Endpoints
      if (req.method === "GET" && pathname === "/api/climate") {
        const s = store.get();
        return sendJson(res, 200, { thermostat: s.thermostat, routines: s.climateRoutines, prefs: s.climatePrefs });
      }
      if (req.method === "POST" && pathname === "/api/climate/refresh") {
        const resRefresh = await refreshThermostat();
        return sendJson(res, 200, resRefresh);
      }
      if (req.method === "POST" && (pathname === "/api/climate/control" || pathname === "/api/climate/routine")) {
        const body = await readJsonBody(req);
        if (typeof body.useFahrenheit === "boolean") {
          store.get().climatePrefs.useFahrenheit = body.useFahrenheit;
          store.save();
        }
        const resClim = await controlThermostat(body);
        return sendJson(res, 200, resClim);
      }

      // Curator Endpoints (plus Mastra-compatible /api/agents/curator/generate)
      if (req.method === "GET" && pathname === "/api/curator") {
        const s = store.get();
        return sendJson(res, 200, {
          watchHistory: s.watchHistory,
          recommendations: s.recommendations,
          tasteSummary: s.tasteSummary,
        });
      }
      if (req.method === "POST" && pathname === "/api/curator/history") {
        const body = await readJsonBody(req);
        if (body.title) {
          store.get().watchHistory.unshift({ title: body.title.trim(), genre: body.genre || "Prime Video" });
          store.save();
        }
        return sendJson(res, 200, { success: true, watchHistory: store.get().watchHistory });
      }
      if (req.method === "POST" && pathname === "/api/curator/generate") {
        const body = await readJsonBody(req);
        const resCur = await generatePrimeCurator(body.history, body.query);
        return sendJson(res, 200, resCur);
      }
      if (req.method === "POST" && pathname === "/api/agents/curator/generate") {
        const body = await readJsonBody(req);
        const resCur = await generatePrimeCurator(body.history, body.query);
        return sendJson(res, 200, {
          success: true,
          data: JSON.stringify({ aiMessage: resCur.aiMessage, recommendations: resCur.recommendations }),
          model: resCur.model,
        });
      }

      // Steam Endpoints
      if (req.method === "GET" && pathname === "/api/steam/health") {
        return sendJson(res, 200, await steamHealth());
      }
      if (req.method === "POST" && pathname === "/api/steam/connect") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await connectSteam(body.pin));
      }
      if (req.method === "POST" && pathname === "/api/steam/pin") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await submitSteamPin(body.pin));
      }

      // Settings Endpoints
      if (req.method === "GET" && pathname === "/api/settings") {
        const s = store.get();
        return sendJson(res, 200, {
          aiProvider: s.settings.aiProvider || "ollama",
          ollamaUrl: s.settings.ollamaUrl || "http://127.0.0.1:11434",
          ollamaModel: s.settings.ollamaModel || "qwen3.5:0.8b",
          geminiModel: s.settings.geminiModel,
          hasGeminiKey: Boolean(s.settings.geminiApiKey),
          hasGoveeKey: Boolean(s.settings.goveeApiKey),
          steamPcHost: s.settings.steamPcHost,
          steamHelperPort: s.settings.steamHelperPort,
          steamPin: s.settings.steamPin,
          ttsEnabled: s.settings.ttsEnabled,
          faceTheme: s.settings.faceTheme || "bmo",
          nestProjectId: s.nestOAuth.projectId,
        });
      }
      if (req.method === "POST" && pathname === "/api/settings") {
        const body = await readJsonBody(req);
        const s = store.get();
        if (typeof body.aiProvider === "string" && (body.aiProvider === "ollama" || body.aiProvider === "gemini")) {
          s.settings.aiProvider = body.aiProvider;
        }
        if (typeof body.ollamaUrl === "string" && body.ollamaUrl.trim()) {
          s.settings.ollamaUrl = body.ollamaUrl.trim();
        }
        if (typeof body.ollamaModel === "string" && body.ollamaModel.trim()) {
          s.settings.ollamaModel = body.ollamaModel.trim();
        }
        if (typeof body.faceTheme === "string" && ["vega", "bmo", "stark"].includes(body.faceTheme)) {
          s.settings.faceTheme = body.faceTheme;
        }
        if (typeof body.visionEnabled === "boolean") {
          s.settings.visionEnabled = body.visionEnabled;
        }
        if (typeof body.webSearchEnabled === "boolean") {
          s.settings.webSearchEnabled = body.webSearchEnabled;
        }
        if (typeof body.searxngUrl === "string" && body.searxngUrl.trim()) {
          s.settings.searxngUrl = body.searxngUrl.trim();
        }
        if (typeof body.alwaysOnMic === "boolean") {
          s.settings.alwaysOnMic = body.alwaysOnMic;
        }
        if (typeof body.geminiApiKey === "string" && body.geminiApiKey.trim()) {
          s.settings.geminiApiKey = body.geminiApiKey.trim();
        }
        if (typeof body.geminiModel === "string" && body.geminiModel.trim()) {
          s.settings.geminiModel = body.geminiModel.trim();
        }
        if (typeof body.goveeApiKey === "string") s.settings.goveeApiKey = body.goveeApiKey.trim();
        if (typeof body.steamPcHost === "string") s.settings.steamPcHost = body.steamPcHost.trim();
        if (body.steamHelperPort) s.settings.steamHelperPort = Number(body.steamHelperPort);
        if (typeof body.steamHelperToken === "string" && body.steamHelperToken.trim()) {
          s.settings.steamHelperToken = body.steamHelperToken.trim();
        }
        if (typeof body.steamPin === "string" && body.steamPin.trim()) s.settings.steamPin = body.steamPin.trim();
        if (typeof body.ttsEnabled === "boolean") s.settings.ttsEnabled = body.ttsEnabled;
        if (typeof body.nestProjectId === "string") s.nestOAuth.projectId = body.nestProjectId.trim();
        if (typeof body.nestClientId === "string") s.nestOAuth.clientId = body.nestClientId.trim();
        if (typeof body.nestClientSecret === "string") s.nestOAuth.clientSecret = body.nestClientSecret.trim();
        if (typeof body.nestRefreshToken === "string") s.nestOAuth.refreshToken = body.nestRefreshToken.trim();
        store.save();
        return sendJson(res, 200, { success: true });
      }

      if (req.method === "GET" && serveStatic(pathname, res)) {
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4111;
  const host = process.env.HOST || "0.0.0.0";
  const server = createServer();
  server.listen(port, host, () => {
    const s = store.get().settings;
    console.log(
      `⚡ J.A.R.V.I.S. Pi 5 Hub listening on http://${host}:${port} (Provider: ${s.aiProvider}, Model: ${
        s.aiProvider === "ollama" ? s.ollamaModel : s.geminiModel
      })`
    );
    setTimeout(() => prewarmOllama().catch(() => {}), 500);
  });
}
