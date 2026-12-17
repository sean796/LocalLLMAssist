import { store } from "../store.js";
import { controlLights } from "./lightsService.js";

const SDM_BASE_URL = "https://smartdevicemanagement.googleapis.com/v1";
const OAUTH_TOKEN_URL = "https://www.googleapis.com/oauth2/v4/token";

export function clampCelsius(c) {
  return Math.max(9.0, Math.min(32.0, Math.round(c * 10) / 10));
}

export function fToC(f) {
  return ((f - 32) * 5) / 9;
}

export function cToF(c) {
  return (c * 9) / 5 + 32;
}

export function resolveRoutineId(input) {
  if (!input) return null;
  const norm = String(input).toLowerCase().trim().replace(/[_-]/g, " ");
  if (norm.includes("morning") || norm.includes("warm up") || norm.includes("warmup") || norm.includes("wake")) {
    return "morning_warmup";
  }
  if (norm.includes("comfort") || norm.includes("home mode") || norm.includes("normal")) {
    return "home_comfort";
  }
  if (norm.includes("movie") || norm.includes("cinema")) {
    return "movie_night";
  }
  if (norm.includes("sleep") || norm.includes("goodnight") || norm.includes("good night") || norm.includes("bedtime") || norm.includes("night")) {
    return "sleep";
  }
  if (norm.includes("away") || norm.includes("leave") || norm.includes("leaving") || norm.includes("eco")) {
    return "away_eco";
  }
  return store.get().climateRoutines.find((r) => r.id === input)?.id || null;
}

async function ensureAccessToken() {
  const oauth = store.get().nestOAuth;
  if (!oauth.accessToken && !oauth.refreshToken) return null;
  if (oauth.accessToken && Date.now() < oauth.expiresAtMs - 60_000) {
    return oauth.accessToken;
  }
  if (!oauth.refreshToken || !oauth.clientId || !oauth.clientSecret) {
    return oauth.accessToken || null;
  }
  try {
    const params = new URLSearchParams({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      refresh_token: oauth.refreshToken,
      grant_type: "refresh_token",
    });
    const resp = await fetch(OAUTH_TOKEN_URL, { method: "POST", body: params });
    if (!resp.ok) return null;
    const json = await resp.json();
    oauth.accessToken = json.access_token || oauth.accessToken;
    oauth.expiresAtMs = Date.now() + (Number(json.expires_in) || 3600) * 1000;
    store.save();
    return oauth.accessToken;
  } catch {
    return null;
  }
}

async function sendSdmCommand(command, params) {
  const t = store.get().thermostat;
  const token = await ensureAccessToken();
  if (!token || !t.deviceId) return false;
  try {
    const resp = await fetch(`${SDM_BASE_URL}/${t.deviceId}:executeCommand`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ command, params }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function refreshThermostat() {
  const oauth = store.get().nestOAuth;
  const token = await ensureAccessToken();
  if (!token || !oauth.projectId) {
    return { synced: false, thermostat: store.get().thermostat, message: "Local simulation (Nest OAuth not paired)" };
  }
  try {
    const resp = await fetch(`${SDM_BASE_URL}/enterprises/${oauth.projectId}/devices`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      return { synced: false, thermostat: store.get().thermostat, message: `Nest HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const dev = (data.devices || []).find((d) => String(d.type || "").includes("THERMOSTAT"));
    if (dev) {
      const traits = dev.traits || {};
      const t = store.get().thermostat;
      t.deviceId = dev.name;
      t.name = traits["sdm.devices.traits.Info"]?.customName || "Nest Thermostat";
      t.ambientTempC = traits["sdm.devices.traits.Temperature"]?.ambientTemperatureCelsius ?? t.ambientTempC;
      t.humidityPercent = traits["sdm.devices.traits.Humidity"]?.ambientHumidityPercent ?? t.humidityPercent;
      t.mode = traits["sdm.devices.traits.ThermostatMode"]?.mode || t.mode;
      t.ecoMode = traits["sdm.devices.traits.ThermostatEco"]?.mode || t.ecoMode;
      t.hvacStatus = traits["sdm.devices.traits.ThermostatHvac"]?.status || t.hvacStatus;
      const setpt = traits["sdm.devices.traits.ThermostatTemperatureSetpoint"] || {};
      if (typeof setpt.heatCelsius === "number") t.targetHeatC = setpt.heatCelsius;
      if (typeof setpt.coolCelsius === "number") t.targetCoolC = setpt.coolCelsius;
      t.online = true;
      t.lastSyncedAt = Date.now();
      store.save();
      return { synced: true, thermostat: t, message: "Nest telemetry synced" };
    }
    return { synced: false, thermostat: store.get().thermostat, message: "No thermostat returned by SDM" };
  } catch (err) {
    return { synced: false, thermostat: store.get().thermostat, message: err.message };
  }
}

export async function controlThermostat({ temperature, unit, delta, mode, ecoMode, routine }) {
  const s = store.get();
  const t = s.thermostat;

  if (routine) {
    const rid = resolveRoutineId(routine) || routine;
    const found = s.climateRoutines.find((r) => r.id === rid);
    if (found) {
      t.mode = found.hvacMode;
      t.ecoMode = found.enableEco ? "MANUAL_ECO" : "OFF";
      t.targetHeatC = clampCelsius(found.targetTempC);
      await sendSdmCommand("sdm.devices.commands.ThermostatMode.SetMode", { mode: found.hvacMode });
      await sendSdmCommand("sdm.devices.commands.ThermostatEco.SetMode", { mode: t.ecoMode });
      if (!found.enableEco) {
        await sendSdmCommand("sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat", { heatCelsius: t.targetHeatC });
      }
      if (s.climatePrefs.pairLightsInRoutines && found.pairedLightAction) {
        if (found.pairedLightAction === "off") {
          await controlLights({ target: "all", power: "off" });
        } else {
          await controlLights({ target: "all", mode: found.pairedLightAction });
        }
      }
      store.save();
      return { success: true, thermostat: t, message: `${found.displayName} engaged` };
    }
  }

  if (ecoMode) {
    const eco = String(ecoMode).toUpperCase().includes("ECO") ? "MANUAL_ECO" : "OFF";
    t.ecoMode = eco;
    await sendSdmCommand("sdm.devices.commands.ThermostatEco.SetMode", { mode: eco });
    store.save();
    return { success: true, thermostat: t, message: `Eco mode ${eco}` };
  }

  if (mode) {
    const upper = String(mode).toUpperCase();
    if (upper === "ECO") {
      t.ecoMode = "MANUAL_ECO";
      await sendSdmCommand("sdm.devices.commands.ThermostatEco.SetMode", { mode: "MANUAL_ECO" });
    } else if (["HEAT", "COOL", "HEATCOOL", "OFF"].includes(upper)) {
      t.mode = upper;
      t.ecoMode = "OFF";
      await sendSdmCommand("sdm.devices.commands.ThermostatMode.SetMode", { mode: upper });
    }
    store.save();
    return { success: true, thermostat: t, message: `HVAC mode set to ${t.mode}` };
  }

  if (typeof temperature === "number" && !Number.isNaN(temperature)) {
    const isF = unit === "F" || (unit !== "C" && temperature > 35);
    const c = clampCelsius(isF ? fToC(temperature) : temperature);
    if (t.mode === "COOL") {
      t.targetCoolC = c;
      await sendSdmCommand("sdm.devices.commands.ThermostatTemperatureSetpoint.SetCool", { coolCelsius: c });
    } else {
      t.targetHeatC = c;
      await sendSdmCommand("sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat", { heatCelsius: c });
    }
    store.save();
    return { success: true, thermostat: t, message: `Target set to ${c}°C` };
  }

  if (typeof delta === "number" && delta !== 0) {
    const stepC = s.climatePrefs.useFahrenheit ? delta * (5 / 9) : delta;
    if (t.mode === "COOL") {
      t.targetCoolC = clampCelsius(t.targetCoolC + stepC);
      await sendSdmCommand("sdm.devices.commands.ThermostatTemperatureSetpoint.SetCool", { coolCelsius: t.targetCoolC });
    } else {
      t.targetHeatC = clampCelsius(t.targetHeatC + stepC);
      await sendSdmCommand("sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat", { heatCelsius: t.targetHeatC });
    }
    store.save();
    return { success: true, thermostat: t, message: `Target adjusted` };
  }

  return { success: true, thermostat: t, message: "Climate status checked" };
}
