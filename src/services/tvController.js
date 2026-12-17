import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import WebSocket from "ws";
import { store } from "../store.js";
import { wakeDeviceOnLan } from "./wol.js";

const execFileAsync = promisify(execFile);

const SAMSUNG_APP_IDS = {
  PRIME: "3201910019365",
  PRIME_VIDEO: "3201910019365",
  AMAZON: "3201910019365",
  AMAZON_PRIME: "3201910019365",
  YOUTUBE: "111299001912",
  NETFLIX: "3201907018807",
  SPOTIFY: "3201606009684",
  APPLE_TV: "3201807016597",
};

const ANDROID_KEYCODES = {
  KEY_UP: 19,
  KEY_DOWN: 20,
  KEY_LEFT: 21,
  KEY_RIGHT: 22,
  KEY_ENTER: 23,
  KEY_OK: 23,
  KEY_RETURN: 4,
  KEY_BACK: 4,
  KEY_HOME: 3,
  KEY_POWER: 26,
  KEY_VOLUP: 24,
  KEY_VOLDOWN: 25,
  KEY_MUTE: 164,
  KEY_CHUP: 166,
  KEY_CHDOWN: 167,
  KEY_MENU: 82,
  KEY_PLAY: 126,
  KEY_PAUSE: 127,
  KEY_PLAY_PAUSE: 85,
  KEY_PLAYPAUSE: 85,
  KEY_PREVIOUS: 88,
  KEY_PREV: 88,
  KEY_NEXT: 87,
  KEY_REWIND: 89,
  KEY_FF: 90,
  KEY_FASTFORWARD: 90,
  KEY_SOURCE: 178,
  KEY_INFO: 165,
  KEY_TV: 170,
  KEY_HDMI1: 243,
  KEY_HDMI2: 244,
  KEY_HDMI3: 245,
  KEY_HDMI4: 246,
};

export function resolvePrimeVideoUrl(titleOrUrl) {
  if (!titleOrUrl || !String(titleOrUrl).trim()) return "https://www.primevideo.com";
  const clean = String(titleOrUrl).trim();
  if (clean.startsWith("http://") || clean.startsWith("https://")) return clean;
  const lower = clean.toLowerCase();
  if (lower.includes("murder") && lower.includes("bot")) {
    return "https://www.primevideo.com/region/na/detail/0GGSK0601JM6NFQEFK850Z0U1L?jic=8%7CEgNhbGw%3D&ref_=atv_hm_hom_c_4qpoT6_2_1";
  }
  if (lower.includes("reacher")) return "https://www.primevideo.com/region/na/detail/0TRCRBUHOC542KOG0L5Y2ZJ721";
  if (lower.includes("fallout")) return "https://www.primevideo.com/region/na/detail/0HAIB441SS1B144T2O13A0108A";
  if (lower.includes("the boys") || lower === "boys") return "https://www.primevideo.com/region/na/detail/0KRGHGCH2WJ755Q7L5GPMICSR1";
  if (lower.includes("invincible")) return "https://www.primevideo.com/region/na/detail/0R22MYOIS7102Y3805NZ4757KM";
  return `https://www.primevideo.com/search/ref=atv_sr_sug?phrase=${encodeURIComponent(clean)}`;
}

function tcpProbe(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (!settled) {
        settled = true;
        try {
          sock.destroy();
        } catch {}
        resolve(ok);
      }
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    sock.connect(port, host);
  });
}

class SamsungController {
  constructor() {
    this.ws = null;
    this.ip = "";
    this.mac = "";
    this.connected = false;
    this.connecting = false;
    this.isPlaybackPaused = false;
    this.reconnectTimer = null;
    this.pendingKey = null;
  }

  updateTarget(device) {
    if (!device) return;
    const changed = device.ipAddress !== this.ip;
    this.ip = device.ipAddress;
    this.mac = device.macAddress;
    if (changed) {
      this.disconnect();
      this.connect();
    }
  }

  connect() {
    clearTimeout(this.reconnectTimer);
    if (!this.ip || (this.connected && this.ws?.readyState === WebSocket.OPEN)) return;

    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }

    this.connecting = true;
    const nameB64 = Buffer.from("JarvisPiHub", "utf8").toString("base64");
    const token = store.get().samsungTokens[this.ip] || "";
    const url =
      `wss://${this.ip}:8002/api/v2/channels/samsung.remote.control?name=${nameB64}` +
      (token ? `&token=${encodeURIComponent(token)}` : "");

    const ws = new WebSocket(url, { rejectUnauthorized: false, handshakeTimeout: 3500 });
    this.ws = ws;

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.event === "ms.channel.connect") {
          const newToken = msg.data?.token;
          if (newToken) {
            store.get().samsungTokens[this.ip] = newToken;
            store.save();
          }
          this.connected = true;
          this.connecting = false;
          if (this.pendingKey) {
            const k = this.pendingKey;
            this.pendingKey = null;
            setTimeout(() => this.sendKey(k), 200);
          }
        } else if (msg.event === "ms.channel.unauthorized") {
          this.connected = false;
          this.connecting = false;
          delete store.get().samsungTokens[this.ip];
          store.save();
        }
      } catch {}
    });

    ws.on("close", () => {
      this.connected = false;
      this.connecting = false;
      this.scheduleReconnect();
    });

    ws.on("error", () => {
      this.connected = false;
      this.connecting = false;
      this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    if (!this.ip) return;
    this.reconnectTimer = setTimeout(() => this.connect(), 5000);
  }

  disconnect() {
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.connecting = false;
  }

  sendKey(rawKey) {
    let keyCode = rawKey;
    if (keyCode === "KEY_BACK") keyCode = "KEY_RETURN";
    else if (keyCode === "KEY_OK") keyCode = "KEY_ENTER";
    else if (/^KEY_HDMI[1-4]$/.test(keyCode)) keyCode = "KEY_HDMI";
    else if (keyCode === "KEY_TV") keyCode = "KEY_DTV";
    else if (keyCode === "KEY_FASTFORWARD") keyCode = "KEY_FF";
    else if (keyCode === "KEY_PLAY_PAUSE" || keyCode === "KEY_PLAYPAUSE") {
      keyCode = this.isPlaybackPaused ? "KEY_PLAY" : "KEY_PAUSE";
      this.isPlaybackPaused = !this.isPlaybackPaused;
    } else if (keyCode === "KEY_PLAY") {
      this.isPlaybackPaused = false;
    } else if (keyCode === "KEY_PAUSE") {
      this.isPlaybackPaused = true;
    } else if (keyCode === "KEY_NEXT") {
      this.sendKey("KEY_UP");
      setTimeout(() => this.sendKey("KEY_RIGHT"), 200);
      setTimeout(() => this.sendKey("KEY_ENTER"), 450);
      return true;
    } else if (keyCode === "KEY_PREV" || keyCode === "KEY_PREVIOUS") {
      this.sendKey("KEY_UP");
      setTimeout(() => this.sendKey("KEY_LEFT"), 200);
      setTimeout(() => this.sendKey("KEY_ENTER"), 450);
      return true;
    }

    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.pendingKey = keyCode;
      this.connect();
      return false;
    }

    this.ws.send(
      JSON.stringify({
        method: "ms.remote.control",
        params: {
          Cmd: "Click",
          DataOfCmd: keyCode,
          Option: "false",
          TypeOfRemote: "SendRemoteKey",
        },
      })
    );
    return true;
  }

  sendText(text) {
    if (!text || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(
      JSON.stringify({
        method: "ms.remote.control",
        params: {
          Cmd: Buffer.from(text, "utf8").toString("base64"),
          DataOfCmd: "base64",
          Option: "false",
          TypeOfRemote: "SendRemoteKey",
        },
      })
    );
    return true;
  }

  async launchApp(appType, contentTitle = "") {
    await wakeDeviceOnLan(this.mac, this.ip);
    if (!this.connected) this.connect();

    const upper = String(appType || "PRIME").toUpperCase().trim();
    const appId = SAMSUNG_APP_IDS[upper] || appType;
    const targetUrl =
      appId === SAMSUNG_APP_IDS.PRIME ? resolvePrimeVideoUrl(contentTitle) : String(contentTitle || "").trim();

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const data = { appId, action_type: "DEEP_LINK" };
      if (targetUrl) {
        data.uri = targetUrl;
        data.url = targetUrl;
        data.metaTag = targetUrl;
      }
      this.ws.send(
        JSON.stringify({
          method: "ms.channel.emit",
          params: { event: "ed.apps.launch", to: "host", data },
        })
      );
    }

    const body = { action_type: "DEEP_LINK" };
    if (targetUrl) {
      body.uri = targetUrl;
      body.url = targetUrl;
    }
    try {
      await fetch(`http://${this.ip}:8001/api/v2/applications/${appId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {}
    return true;
  }

  async wake() {
    await wakeDeviceOnLan(this.mac, this.ip);
    this.connect();
  }
}

class FireTvAdbController {
  constructor() {
    this.ip = "";
    this.mac = "";
    this.port = 5555;
    this.connected = false;
    this.connecting = false;
  }

  get target() {
    return `${this.ip}:${this.port || 5555}`;
  }

  updateTarget(device) {
    if (!device) return;
    const changed = device.ipAddress !== this.ip || (device.port || 5555) !== this.port;
    this.ip = device.ipAddress;
    this.mac = device.macAddress;
    this.port = device.port || 5555;
    if (changed) {
      this.connected = false;
      this.connect().catch(() => {});
    }
  }

  async runAdb(args, timeoutMs = 2500) {
    try {
      const { stdout } = await execFileAsync("adb", args, { timeout: timeoutMs });
      return { ok: true, stdout: stdout || "" };
    } catch (err) {
      return { ok: false, stdout: "", error: err.message };
    }
  }

  async connect() {
    if (!this.ip) return false;
    this.connecting = true;
    try {
      const res = await this.runAdb(["connect", this.target], 2500);
      if (res.ok && /connected|already connected/i.test(res.stdout)) {
        this.connected = true;
        return true;
      }
      // Fallback probe on DIAL/Cast/ADB ports
      const reachable =
        (await tcpProbe(this.ip, this.port, 800)) ||
        (await tcpProbe(this.ip, 8008, 800)) ||
        (await tcpProbe(this.ip, 8009, 800));
      this.connected = reachable;
      return reachable;
    } finally {
      this.connecting = false;
    }
  }

  async shell(cmd, timeoutMs = 2500) {
    let res = await this.runAdb(["-s", this.target, "shell", cmd], timeoutMs);
    if (!res.ok) {
      await this.runAdb(["connect", this.target], 2000);
      res = await this.runAdb(["-s", this.target, "shell", cmd], timeoutMs);
    }
    if (res.ok) this.connected = true;
    return res;
  }

  async sendKey(standardKey) {
    if (standardKey === "KEY_VOLUP" || standardKey === "KEY_VOLDOWN") {
      const isUp = standardKey === "KEY_VOLUP";
      const adj = isUp ? "raise" : "lower";
      const code = isUp ? 24 : 25;
      const prefix = isUp ? "" : "input keyevent 0 2>/dev/null; ";
      const cmd = `${prefix}cmd media_session volume --show --adj ${adj} 2>/dev/null || media volume --stream 3 --adj ${adj} 2>/dev/null || input keyevent ${code}`;
      const res = await this.shell(cmd);
      return res.ok;
    }
    if (standardKey === "KEY_MUTE") {
      const res = await this.shell("input keyevent 0 2>/dev/null; cmd media_session volume --adj mute 2>/dev/null || input keyevent 164");
      return res.ok;
    }
    if (standardKey === "KEY_POWER") {
      return this.togglePower();
    }
    const code = ANDROID_KEYCODES[standardKey] ?? 23;
    const res = await this.shell(`input keyevent ${code}`);
    return res.ok;
  }

  async togglePower() {
    const state = await this.shell("dumpsys power | grep mWakefulness=", 1500);
    if (state.ok && state.stdout.includes("mWakefulness=Awake")) {
      const res = await this.shell("input keyevent 223");
      return res.ok;
    }
    return this.wake();
  }

  async wake() {
    await wakeDeviceOnLan(this.mac, this.ip);
    await this.shell("input keyevent 224");
    const res = await this.shell("input keyevent 3");
    return res.ok;
  }

  async sendText(text) {
    if (!text) return false;
    const sanitized = String(text).replace(/ /g, "%s").replace(/"/g, '\\"');
    const res = await this.shell(`input text "${sanitized}"`);
    return res.ok;
  }

  async launchDial(appName) {
    try {
      const resp = await fetch(`http://${this.ip}:8008/apps/${appName}`, { method: "POST" });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async launchApp(appType, contentTitle = "") {
    const upper = String(appType || "PRIME").toUpperCase().trim();
    if (upper === "YOUTUBE" || upper === SAMSUNG_APP_IDS.YOUTUBE) {
      let r = await this.shell("am start -n com.amazon.firetv.youtube/dev.cobalt.app.MainActivity");
      if (!r.ok) r = await this.shell("monkey -p com.amazon.firetv.youtube -c android.intent.category.LAUNCHER 1");
      if (!r.ok) return this.launchDial("YouTube");
      return true;
    }
    if (upper === "PRIME" || upper === "PRIME_VIDEO" || upper === "AMAZON" || upper === SAMSUNG_APP_IDS.PRIME) {
      const deepUrl = contentTitle ? resolvePrimeVideoUrl(contentTitle) : "https://app.primevideo.com";
      let r = await this.shell(
        `am start -n com.amazon.firebat/com.amazon.firebatcore.deeplink.DeepLinkRoutingActivity -a android.intent.action.VIEW -d '${deepUrl}'`
      );
      if (!r.ok) r = await this.shell("monkey -p com.amazon.firebat -c android.intent.category.LAUNCHER 1");
      if (!r.ok) return this.launchDial("AmazonVideo");
      return true;
    }
    if (upper === "NETFLIX" || upper === SAMSUNG_APP_IDS.NETFLIX) {
      let r = await this.shell("am start -n com.netflix.ninja/.MainActivity");
      if (!r.ok) r = await this.shell("monkey -p com.netflix.ninja -c android.intent.category.LAUNCHER 1");
      if (!r.ok) return this.launchDial("Netflix");
      return true;
    }
    if (upper === "STEAMLINK" || upper === "STEAM_LINK" || upper === "STEAM") {
      let r = await this.shell("am start -n com.valvesoftware.steamlink/.SteamShellActivity");
      if (!r.ok) r = await this.shell("monkey -p com.valvesoftware.steamlink -c android.intent.category.LAUNCHER 1");
      return r.ok;
    }
    const r = await this.shell(`am start -a android.intent.action.VIEW -d "${appType}"`);
    return r.ok;
  }

  async enterPinOnTv(pin) {
    const digits = String(pin || "").replace(/\D/g, "");
    if (!digits) return false;
    for (let i = 0; i < 6; i++) {
      await this.shell("input keyevent 67");
      await new Promise((r) => setTimeout(r, 90));
    }
    await this.shell("input keyevent 23");
    await new Promise((r) => setTimeout(r, 300));
    for (const ch of digits) {
      const code = 7 + Number(ch);
      await this.shell(`input keyevent ${code}`);
      await new Promise((r) => setTimeout(r, 350));
    }
    await this.shell("input keyevent 66");
    return true;
  }

  async steamLinkAutoConnect(pin) {
    await this.shell("input keyevent 224");
    await new Promise((r) => setTimeout(r, 400));
    await this.launchApp("STEAMLINK");
    await new Promise((r) => setTimeout(r, 9000));
    await this.shell("input keyevent 66");
    await new Promise((r) => setTimeout(r, 6000));
    return this.enterPinOnTv(pin);
  }
}

class UnifiedTvService {
  constructor() {
    this.samsung = new SamsungController();
    this.fireTv = new FireTvAdbController();
    this.lastVolumeAt = 0;
    this.syncActiveDevice();
  }

  getDevices() {
    return store.get().devices;
  }

  getActiveDevice() {
    const s = store.get();
    return s.devices.find((d) => d.id === s.activeDeviceId) || s.devices[0];
  }

  setActiveDevice(deviceIdOrQuery) {
    const s = store.get();
    const q = String(deviceIdOrQuery || "").toLowerCase();
    const found = s.devices.find(
      (d) => d.id.toLowerCase() === q || d.name.toLowerCase().includes(q) || d.platform.toLowerCase().includes(q)
    );
    if (!found) return null;
    s.activeDeviceId = found.id;
    store.save();
    this.syncActiveDevice();
    return found;
  }

  addOrUpdateDevice(dev) {
    const s = store.get();
    const id = dev.id || `tv_${Date.now()}`;
    const entry = {
      id,
      name: dev.name || "Smart TV",
      platform: dev.platform || "EMBER_FIRE_TV",
      ipAddress: dev.ipAddress || "",
      macAddress: dev.macAddress || "",
      port: Number(dev.port) || (dev.platform === "SAMSUNG" ? 8002 : 5555),
      isEmberFireTv: (dev.platform || "EMBER_FIRE_TV") !== "SAMSUNG",
    };
    const idx = s.devices.findIndex((d) => d.id === id);
    if (idx >= 0) s.devices[idx] = entry;
    else s.devices.push(entry);
    store.save();
    this.syncActiveDevice();
    return entry;
  }

  syncActiveDevice() {
    const active = this.getActiveDevice();
    if (!active) return;
    if (active.isEmberFireTv) {
      this.samsung.disconnect();
      this.fireTv.updateTarget(active);
    } else {
      this.samsung.updateTarget(active);
    }
  }

  getClient() {
    const active = this.getActiveDevice();
    return active?.isEmberFireTv ? this.fireTv : this.samsung;
  }

  getStatus() {
    const active = this.getActiveDevice();
    const client = this.getClient();
    return {
      activeDevice: active,
      connected: Boolean(client?.connected),
      connecting: Boolean(client?.connecting),
      statusText: client?.connected
        ? `ONLINE // ${active?.name}`
        : client?.connecting
        ? `LINKING // ${active?.name}`
        : `STANDBY // ${active?.name}`,
    };
  }

  async connect() {
    const client = this.getClient();
    if (client) return client.connect();
    return false;
  }

  async sendKey(keyCode) {
    if (keyCode === "KEY_VOLUP" || keyCode === "KEY_VOLDOWN") {
      const now = Date.now();
      if (now - this.lastVolumeAt < 140) return false;
      this.lastVolumeAt = now;
    }
    const client = this.getClient();
    return client.sendKey(keyCode);
  }

  async sendText(text) {
    return this.getClient().sendText(text);
  }

  async launchApp(appName, contentTitle = "") {
    return this.getClient().launchApp(appName, contentTitle);
  }

  async power(state = "toggle") {
    const active = this.getActiveDevice();
    const client = this.getClient();
    if (state === "on" || state === "wake") {
      return client.wake();
    }
    if (state === "off") {
      if (active?.isEmberFireTv) return client.shell("input keyevent 223");
      return client.sendKey("KEY_POWER");
    }
    return client.sendKey("KEY_POWER");
  }

  async enterSteamPin(pin) {
    const active = this.getActiveDevice();
    if (active?.isEmberFireTv) {
      return this.fireTv.enterPinOnTv(pin);
    }
    return false;
  }

  async steamAutoConnect(pin) {
    const active = this.getActiveDevice();
    if (active?.isEmberFireTv) {
      return this.fireTv.steamLinkAutoConnect(pin);
    }
    return false;
  }
}

export const tvService = new UnifiedTvService();
