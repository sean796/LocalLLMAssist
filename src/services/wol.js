import dgram from "node:dgram";
import os from "node:os";
import http from "node:http";

function parseMac(macStr) {
  const clean = String(macStr || "").replace(/[^0-9a-fA-F]/g, "");
  if (clean.length !== 12) {
    throw new Error(`Invalid MAC address: ${macStr}`);
  }
  const bytes = Buffer.alloc(6);
  for (let i = 0; i < 6; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function buildMagicPacket(macBytes) {
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let offset = 6; offset < packet.length; offset += 6) {
    macBytes.copy(packet, offset);
  }
  return packet;
}

function getBroadcastTargets(targetIp) {
  const targets = new Set(["255.255.255.255"]);
  if (targetIp && targetIp.trim()) {
    targets.add(targetIp.trim());
    const parts = targetIp.trim().split(".");
    if (parts.length === 4) {
      targets.add(`${parts[0]}.${parts[1]}.${parts[2]}.255`);
    }
  }
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const info of entries || []) {
      if (info.family === "IPv4" && !info.internal && info.address) {
        const parts = info.address.split(".");
        if (parts.length === 4) {
          targets.add(`${parts[0]}.${parts[1]}.${parts[2]}.255`);
        }
      }
    }
  }
  return [...targets];
}

function sendUdpPacket(socket, buffer, port, host) {
  return new Promise((resolve) => {
    socket.send(buffer, 0, buffer.length, port, host, () => resolve());
  });
}

function sendSsdpWake() {
  const msg = Buffer.from(
    "M-SEARCH * HTTP/1.1\r\n" +
      "HOST: 239.255.255.250:1900\r\n" +
      'MAN: "ssdp:discover"\r\n' +
      "MX: 2\r\n" +
      "ST: urn:samsung.com:device:RemoteControlReceiver:1\r\n\r\n"
  );
  const sock = dgram.createSocket("udp4");
  sock.send(msg, 0, msg.length, 1900, "239.255.255.250", () => {
    try {
      sock.close();
    } catch {}
  });
}

function sendHttpWakeTriggers(ip) {
  if (!ip) return;
  const req1 = http.get(`http://${ip}:8001/api/v2/`, { timeout: 1000 }, (res) => res.resume());
  req1.on("error", () => {});
  req1.on("timeout", () => req1.destroy());

  for (const app of ["YouTube", "AmazonVideo", "system"]) {
    const req = http.request(
      `http://${ip}:8008/apps/${app}`,
      { method: "POST", timeout: 1000 },
      (res) => res.resume()
    );
    req.on("error", () => {});
    req.on("timeout", () => req.destroy());
    req.end();
  }
}

export async function wakeDeviceOnLan(macAddress, targetIp = "") {
  if (!macAddress || !macAddress.trim()) {
    return false;
  }
  const macBytes = parseMac(macAddress);
  const magic = buildMagicPacket(macBytes);
  const targets = getBroadcastTargets(targetIp);
  const ports = [9, 7];

  const socket = dgram.createSocket("udp4");
  await new Promise((resolve) => socket.bind(0, resolve));
  socket.setBroadcast(true);

  try {
    for (let burst = 0; burst < 3; burst++) {
      for (const host of targets) {
        for (const port of ports) {
          await sendUdpPacket(socket, magic, port, host);
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    try {
      socket.close();
    } catch {}
  }

  sendSsdpWake();
  if (targetIp) {
    sendHttpWakeTriggers(targetIp.trim());
  }
  return true;
}
