import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function getPipeWireEnv() {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  return {
    ...process.env,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
  };
}

async function runCmd(cmd, args, opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: opts.timeout || 5000,
      env: opts.env || process.env,
    });
    return { ok: true, stdout: stdout || "", stderr: stderr || "" };
  } catch (err) {
    return { ok: false, stdout: err.stdout || "", stderr: err.stderr || err.message };
  }
}

function parseWpctlSinks(text) {
  const sinks = [];
  const lines = String(text || "").split(/\r?\n/);
  let inAudio = false;
  let inSinks = false;
  for (const raw of lines) {
    const line = raw.replace(/[│├└─]/g, " ");
    if (/^\s*Audio\s*$/.test(line)) {
      inAudio = true;
      continue;
    }
    if (inAudio && /^\s*(Video|Settings)\s*$/.test(line)) break;
    if (inAudio && /^\s*Sinks:\s*$/.test(line)) {
      inSinks = true;
      continue;
    }
    if (inSinks && /^\s*(Sources|Filters|Streams):/.test(line)) break;
    if (inSinks) {
      const m = line.match(/^\s*(\*)?\s*(\d+)\.\s+(.+?)(?:\s+\[vol:\s*([0-9.]+)\])?\s*$/);
      if (m) {
        sinks.push({
          id: Number(m[2]),
          name: m[3].trim(),
          volume: m[4] ? Math.round(Number(m[4]) * 100) : 100,
          isDefault: Boolean(m[1]),
        });
      }
    }
  }
  return sinks;
}

function parseArecordMics(text) {
  const mics = [];
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^card\s+(\d+):\s*([^\s\[]+)\s*\[([^\]]+)\],\s*device\s+(\d+):\s*([^\[]+)/i);
    if (m) {
      mics.push({
        id: `plughw:${m[1]},${m[4]}`,
        card: Number(m[1]),
        device: Number(m[4]),
        name: `${m[3].trim()} (${m[5].trim()})`,
      });
    }
  }
  return mics;
}

function parseV4l2Cameras(text) {
  const cams = [];
  const blocks = String(text || "").split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const header = lines[0];
    if (/^(pispbe|rpi-hevc-dec)/i.test(header)) continue;
    const dev = lines.find((l) => l.startsWith("/dev/video"));
    if (dev) {
      cams.push({
        id: dev,
        name: header.replace(/:$/, "").trim(),
      });
    }
  }
  return cams;
}

export async function getSystemDevices() {
  if (os.platform() !== "linux") {
    return {
      supported: false,
      sinks: [],
      mics: [],
      cameras: [],
      bluetooth: { powered: false, discoverable: false, devices: [] },
    };
  }

  const pwEnv = getPipeWireEnv();
  const [wpRes, recRes, v4lRes, btShowRes, btDevRes] = await Promise.all([
    runCmd("wpctl", ["status"], { env: pwEnv }),
    runCmd("arecord", ["-l"]),
    runCmd("v4l2-ctl", ["--list-devices"]),
    runCmd("bluetoothctl", ["show"]),
    runCmd("bluetoothctl", ["devices"]),
  ]);

  const sinks = parseWpctlSinks(wpRes.stdout);
  const mics = parseArecordMics(recRes.stdout);
  const cameras = parseV4l2Cameras(v4lRes.stdout);

  const btShow = btShowRes.stdout || "";
  const btPowered = /Powered:\s*yes/i.test(btShow);
  const btDiscoverable = /Discoverable:\s*yes/i.test(btShow);
  const btDevices = [];
  for (const line of String(btDevRes.stdout || "").split(/\r?\n/)) {
    const m = line.match(/^Device\s+([0-9A-F:]{17})\s+(.+)$/i);
    if (m) {
      const mac = m[1].toUpperCase();
      const name = m[2].trim();
      const infoRes = await runCmd("bluetoothctl", ["info", mac], { timeout: 2500 });
      const info = infoRes.stdout || "";
      btDevices.push({
        mac,
        name,
        paired: /Paired:\s*yes/i.test(info),
        connected: /Connected:\s*yes/i.test(info),
        trusted: /Trusted:\s*yes/i.test(info),
        isAudio: /Audio Sink|Headset|Handsfree/i.test(info),
      });
    }
  }

  return {
    supported: true,
    sinks,
    mics,
    cameras,
    bluetooth: {
      powered: btPowered,
      discoverable: btDiscoverable,
      devices: btDevices,
    },
  };
}

export async function setAudioSink(sinkId) {
  const pwEnv = getPipeWireEnv();
  const r = await runCmd("wpctl", ["set-default", String(Number(sinkId))], { env: pwEnv });
  return { success: r.ok, error: r.ok ? null : r.stderr };
}

export async function setAudioVolume(percent) {
  const pwEnv = getPipeWireEnv();
  const clamped = Math.max(0, Math.min(100, Number(percent) || 50));
  const r = await runCmd("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", (clamped / 100).toFixed(2)], { env: pwEnv });
  return { success: r.ok, volume: clamped, error: r.ok ? null : r.stderr };
}

export async function scanBluetoothDevices() {
  await runCmd("bluetoothctl", ["power", "on"]);
  await runCmd("bluetoothctl", ["--timeout", "5", "scan", "on"], { timeout: 8000 });
  return getSystemDevices();
}

export async function runBluetoothAction(action, mac = "", enabled = true) {
  const cleanMac = String(mac || "").trim();
  if (action === "discoverable") {
    await runCmd("bluetoothctl", ["power", "on"]);
    await runCmd("bluetoothctl", ["pairable", "on"]);
    const r = await runCmd("bluetoothctl", ["discoverable", enabled ? "on" : "off"]);
    return { success: r.ok, devices: await getSystemDevices() };
  }
  if (!/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(cleanMac)) {
    return { success: false, error: "Invalid Bluetooth MAC address" };
  }
  if (action === "connect") {
    await runCmd("bluetoothctl", ["trust", cleanMac], { timeout: 4000 });
    const r = await runCmd("bluetoothctl", ["connect", cleanMac], { timeout: 10000 });
    await new Promise((res) => setTimeout(res, 1200));
    return { success: r.ok, output: r.stdout || r.stderr, devices: await getSystemDevices() };
  }
  if (action === "pair") {
    await runCmd("bluetoothctl", ["pair", cleanMac], { timeout: 10000 });
    await runCmd("bluetoothctl", ["trust", cleanMac], { timeout: 4000 });
    const r = await runCmd("bluetoothctl", ["connect", cleanMac], { timeout: 10000 });
    return { success: r.ok, output: r.stdout || r.stderr, devices: await getSystemDevices() };
  }
  if (action === "disconnect") {
    const r = await runCmd("bluetoothctl", ["disconnect", cleanMac], { timeout: 6000 });
    return { success: r.ok, devices: await getSystemDevices() };
  }
  if (action === "remove") {
    const r = await runCmd("bluetoothctl", ["remove", cleanMac], { timeout: 5000 });
    return { success: r.ok, devices: await getSystemDevices() };
  }
  return { success: false, error: "Unsupported Bluetooth action" };
}
