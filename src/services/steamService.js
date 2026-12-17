import { store } from "../store.js";
import { tvService } from "./tvController.js";

function getSteamBaseUrl() {
  const s = store.get().settings;
  let host = (s.steamPcHost || "DESKTOP-2FL54DK").trim();
  if (!host.startsWith("http://") && !host.startsWith("https://")) {
    host = `http://${host}`;
  }
  const port = s.steamHelperPort || 8765;
  return host.includes(`:${port}`) ? host : `${host}:${port}`;
}

async function callHelper(method, path, body = null) {
  const token = store.get().settings.steamHelperToken || "";
  try {
    const resp = await fetch(`${getSteamBaseUrl()}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4500),
    });
    const text = await resp.text();
    let msg = text;
    try {
      const json = JSON.parse(text);
      msg = json.message || text;
    } catch {}
    return { ok: resp.ok, message: msg };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

export async function steamHealth() {
  return callHelper("GET", "/health");
}

export async function connectSteam(pinOverride) {
  const s = store.get().settings;
  const pin = pinOverride || s.steamPin || "505050";
  const ensure = await callHelper("POST", "/ensure-steam", {});
  const tvStarted = await tvService.launchApp("STEAMLINK");
  return {
    success: true,
    helper: ensure,
    tvLaunched: tvStarted,
    pin,
    message: ensure.ok
      ? `Steam Link launched; PC helper: ${ensure.message}`
      : "Steam Link launched on TV (PC helper unreachable on LAN)",
  };
}

export async function submitSteamPin(pinOverride) {
  const s = store.get().settings;
  const active = tvService.getActiveDevice();
  const pin = pinOverride || s.steamPin || "505050";
  const pcRes = await callHelper("POST", "/submit-stream-pin", { pin });
  const tvHelperRes = active?.ipAddress
    ? await callHelper("POST", "/enter-tv-pin", { pin, host: active.ipAddress, port: active.port || 5555 })
    : { ok: false };
  const adbRes = tvHelperRes.ok ? true : await tvService.enterSteamPin(pin);
  return {
    success: pcRes.ok || tvHelperRes.ok || adbRes,
    message: tvHelperRes.ok || adbRes ? `PIN ${pin} sent to TV` : pcRes.message || "PIN dispatched",
  };
}
