import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");

export const DEFAULT_DEVICES = [
  {
    id: "ember_living_room",
    name: "Living Room",
    platform: "EMBER_FIRE_TV",
    ipAddress: "192.168.1.65",
    macAddress: "88:29:bf:0e:0f:39",
    port: 5555,
    isEmberFireTv: true,
  },
  {
    id: "ember_fire_tv",
    name: "sean's Fire TV (Ember)",
    platform: "EMBER_FIRE_TV",
    ipAddress: "192.168.1.69",
    macAddress: "4c:60:ad:9c:1a:55",
    port: 5555,
    isEmberFireTv: true,
  },
  {
    id: "samsung_tu690t",
    name: "Samsung UN55TU690T",
    platform: "SAMSUNG",
    ipAddress: "192.168.1.68",
    macAddress: "a0:d7:f3:ab:e5:32",
    port: 8002,
    isEmberFireTv: false,
  },
];

export const DEFAULT_LIGHTS = [
  {
    deviceId: "D4:13:68:DE:2C:B2",
    mac: "D4:13:68:DE:2C:B2",
    sku: "H6008",
    name: "Living Room 1",
    roomName: "Living Room",
    ipAddress: "192.168.1.70",
    on: false,
    brightness: 100,
    colorHex: "#FFFFFF",
  },
  {
    deviceId: "E0:2A:25:01:23:EA",
    mac: "E0:2A:25:01:23:EA",
    sku: "H6008",
    name: "Living Room 2",
    roomName: "Living Room",
    ipAddress: "192.168.1.71",
    on: false,
    brightness: 100,
    colorHex: "#FFFFFF",
  },
  {
    deviceId: "AF:96:D4:13:68:64:54:A8",
    mac: "D4:13:68:64:54:A8",
    sku: "H6008",
    name: "Hallway 1",
    roomName: "Living Room",
    ipAddress: "192.168.1.68",
    on: false,
    brightness: 100,
    colorHex: "#FFFFFF",
  },
  {
    deviceId: "02:6A:D4:13:68:83:64:F7",
    mac: "D4:13:68:83:64:F7",
    sku: "H6008",
    name: "Hallway 2",
    roomName: "Living Room",
    ipAddress: "192.168.1.69",
    on: false,
    brightness: 100,
    colorHex: "#FFFFFF",
  },
  {
    deviceId: "D4:13:68:20:E2:12",
    mac: "D4:13:68:20:E2:12",
    sku: "H6008",
    name: "Bedroom 1",
    roomName: "Bedroom",
    ipAddress: "",
    on: false,
    brightness: 100,
    colorHex: "#FFFFFF",
  },
  {
    deviceId: "D4:13:68:83:82:44",
    mac: "D4:13:68:83:82:44",
    sku: "H6008",
    name: "Bedroom 2",
    roomName: "Bedroom",
    ipAddress: "",
    on: false,
    brightness: 100,
    colorHex: "#FFFFFF",
  },
];

export const DEFAULT_CLIMATE_ROUTINES = [
  {
    id: "morning_warmup",
    displayName: "Morning Warmup",
    shortLabel: "MORNING",
    description: "Warm home for waking up + Early AM lights",
    hvacMode: "HEAT",
    enableEco: false,
    targetTempC: 21.0,
    pairedLightAction: "early_morning",
    accentColorHex: "#FFB74D",
  },
  {
    id: "home_comfort",
    displayName: "Home Comfort",
    shortLabel: "COMFORT",
    description: "Balanced daytime comfort temperature",
    hvacMode: "HEAT",
    enableEco: false,
    targetTempC: 21.5,
    pairedLightAction: "warm_white",
    accentColorHex: "#00F0FF",
  },
  {
    id: "movie_night",
    displayName: "Movie Night",
    shortLabel: "MOVIE",
    description: "Cozy living room climate + Movie Mode lights",
    hvacMode: "HEAT",
    enableEco: false,
    targetTempC: 20.5,
    pairedLightAction: "movie_mode",
    accentColorHex: "#6B3FD6",
  },
  {
    id: "sleep",
    displayName: "Sleep / Night",
    shortLabel: "SLEEP",
    description: "Cooler sleep temp + all lights off",
    hvacMode: "HEAT",
    enableEco: false,
    targetTempC: 18.5,
    pairedLightAction: "off",
    accentColorHex: "#3B82F6",
  },
  {
    id: "away_eco",
    displayName: "Away / Eco",
    shortLabel: "AWAY ECO",
    description: "Engages Nest Eco mode + all lights off",
    hvacMode: "HEAT",
    enableEco: true,
    targetTempC: 16.5,
    pairedLightAction: "off",
    accentColorHex: "#00FF88",
  },
];

function createInitialState() {
  return {
    activeDeviceId: "ember_living_room",
    devices: structuredClone(DEFAULT_DEVICES),
    samsungTokens: {},
    lights: structuredClone(DEFAULT_LIGHTS),
    thermostat: {
      deviceId: "",
      name: "Nest Thermostat",
      roomName: "Home",
      ambientTempC: 21.0,
      humidityPercent: 42,
      targetHeatC: 21.0,
      targetCoolC: 24.0,
      mode: "HEAT",
      ecoMode: "OFF",
      hvacStatus: "OFF",
      online: false,
      lastSyncedAt: 0,
    },
    climateRoutines: structuredClone(DEFAULT_CLIMATE_ROUTINES),
    climatePrefs: {
      useFahrenheit: false,
      pairLightsInRoutines: true,
    },
    nestOAuth: {
      projectId: process.env.NEST_PROJECT_ID || "",
      clientId: process.env.NEST_CLIENT_ID || "",
      clientSecret: process.env.NEST_CLIENT_SECRET || "",
      accessToken: "",
      refreshToken: "",
      expiresAtMs: 0,
    },
    watchHistory: [],
    recommendations: [],
    tasteSummary: "CURATING PICKS BASED ON YOUR PRIME WATCH HISTORY",
    settings: {
      aiProvider: "ollama",
      ollamaUrl: process.env.OLLAMA_URL || "http://127.0.0.1:11434",
      ollamaModel: process.env.OLLAMA_MODEL || "qwen3.5:0.8b",
      voiceDaemonUrl: process.env.VOICE_DAEMON_URL || "http://127.0.0.1:4112",
      micDevice: process.env.MIC_DEVICE || "plughw:2,0",
      camDevice: process.env.CAM_DEVICE || "/dev/video0",
      micGain: Number(process.env.MIC_GAIN) || 86,
      searxngUrl: process.env.SEARXNG_URL || "http://127.0.0.1:8888",
      webSearchEnabled: true,
      visionEnabled: true,
      alwaysOnMic: true,
      goveeApiKey: process.env.GOVEE_API_KEY || "",
      steamPcHost: process.env.STEAM_PC_HOST || "DESKTOP-2FL54DK",
      steamHelperPort: Number(process.env.STEAM_HELPER_PORT) || 8765,
      steamHelperToken: process.env.STEAM_HELPER_TOKEN || "",
      steamPin: process.env.STEAM_PIN || "505050",
      ttsEnabled: true,
      faceTheme: "vega",
      volumeLockEnabled: false,
      lockedVolumePercent: 100,
    },
    jarvisLog: [
      {
        role: "jarvis",
        text: "V.E.G.A. online. Local Qwen core and voice matrix standing by.",
        ts: Date.now(),
      },
    ],
  };
}

class StateStore {
  constructor() {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    this.state = this.load();
  }

  load() {
    const initial = createInitialState();
    if (!fs.existsSync(STATE_FILE)) {
      this.writeFileSafe(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(STATE_FILE, "utf8");
      const parsed = JSON.parse(raw);
      return {
        ...initial,
        ...parsed,
        thermostat: { ...initial.thermostat, ...(parsed.thermostat || {}) },
        climatePrefs: { ...initial.climatePrefs, ...(parsed.climatePrefs || {}) },
        nestOAuth: { ...initial.nestOAuth, ...(parsed.nestOAuth || {}) },
        settings: {
          ...initial.settings,
          ...(parsed.settings || {}),
          aiProvider: "ollama",
          ollamaUrl: parsed.settings?.ollamaUrl || initial.settings.ollamaUrl,
          ollamaModel: parsed.settings?.ollamaModel || initial.settings.ollamaModel,
          voiceDaemonUrl: parsed.settings?.voiceDaemonUrl || initial.settings.voiceDaemonUrl,
          searxngUrl: parsed.settings?.searxngUrl || initial.settings.searxngUrl,
        },
      };
    } catch {
      return initial;
    }
  }

  writeFileSafe(data) {
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, STATE_FILE);
  }

  save() {
    this.writeFileSafe(this.state);
  }

  get() {
    return this.state;
  }

  appendJarvisLog(role, text, action = "") {
    this.state.jarvisLog.push({ role, text, action, ts: Date.now() });
    if (this.state.jarvisLog.length > 40) {
      this.state.jarvisLog = this.state.jarvisLog.slice(-40);
    }
    this.save();
  }
}

export const store = new StateStore();
