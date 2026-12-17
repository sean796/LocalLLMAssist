import assert from "node:assert/strict";
import { createServer } from "../src/server.js";
import { normalizeFactKey, saveFactCache, lookupFactCache, clearFactCache } from "../src/services/factCacheService.js";
import { dispatchJarvisAction, parseDeterministicCommand } from "../src/services/geminiService.js";

const server = createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  // 1. Health check & Local Qwen config
  const healthRes = await fetch(`${base}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, "ONLINE");
  assert.equal(health.aiProvider, "ollama");
  assert.ok(health.aiModel.includes("qwen"));

  // 2. State snapshot check
  const stateRes = await fetch(`${base}/api/state`);
  assert.equal(stateRes.status, 200);
  const st = await stateRes.json();
  assert.equal(st.devices.length, 3);
  assert.equal(st.lights.length, 6);
  assert.equal(st.climateRoutines.length, 5);
  assert.equal(st.settings.aiProvider, "ollama");

  // 3. Static 800x480 Kiosk UI + Talking Head Face check
  const uiRes = await fetch(`${base}/`);
  assert.equal(uiRes.status, 200);
  const html = await uiRes.text();
  assert.ok(html.includes("V.E.G.A."));
  assert.ok(html.includes("bmo-face-svg"));
  assert.ok(html.includes("kbdModal"));

  // 4. J.A.R.V.I.S. command check
  const jarvisRes = await fetch(`${base}/api/jarvis/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "System status check" }),
  });
  assert.equal(jarvisRes.status, 200);
  const jarvis = await jarvisRes.json();
  assert.equal(jarvis.success, true);
  assert.ok(jarvis.speech && jarvis.speech.length > 0);
  console.log("JARVIS_TEST_OK:", { action: jarvis.action, model: jarvis.model, speech: jarvis.speech });

  // 5. Switch TV device endpoint check
  const switchRes = await fetch(`${base}/api/tv/active`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "samsung_tu690t" }),
  });
  assert.equal(switchRes.status, 200);
  const switched = await switchRes.json();
  assert.equal(switched.activeDevice.id, "samsung_tu690t");

  // Restore default Living Room device
  await fetch(`${base}/api/tv/active`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "ember_living_room" }),
  });

  // 6. Grounded Fact Cache normalization, save, hit & API instant replay
  assert.equal(
    normalizeFactKey("Who is the president of the United States?"),
    normalizeFactKey("Who's currently the US president?")
  );
  saveFactCache("Who is the president of the United States?", "Donald Trump is currently the President of the United States.", "president of united states");
  const hit = lookupFactCache("Who's currently the US president?");
  assert.ok(hit && hit.speech.includes("Donald Trump"));

  const cachedRes = await fetch(`${base}/api/jarvis/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "Who's currently the US president?" }),
  });
  assert.equal(cachedRes.status, 200);
  const cachedJson = await cachedRes.json();
  assert.equal(cachedJson.action, "cached_fact");
  assert.equal(cachedJson.model, "fact-cache (instant)");
  clearFactCache();

  // 7. Multi-action task dispatch check
  const multi = await dispatchJarvisAction({
    actions: [
      { action: "control_lights", target: "bedroom", brightness: 25, speech: "Lights dimmed." },
      { action: "control_thermostat", temperature: 20, speech: "Thermostat set." },
    ],
    speech: "Bedroom dimmed and thermostat set.",
  });
  assert.equal(multi.success, true);
  assert.deepEqual(multi.actions, ["control_lights", "control_thermostat"]);

  const multiCmdRes = await fetch(`${base}/api/jarvis/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "Dim the bedroom lights to 25 percent and set thermostat to 20" }),
  });
  assert.equal(multiCmdRes.status, 200);
  const multiCmdJson = await multiCmdRes.json();
  assert.equal(multiCmdJson.action !== "launch_app", true);
  assert.deepEqual(multiCmdJson.actions, ["control_lights", "control_thermostat"]);
  assert.ok(multiCmdJson.model.includes("(instant)"));

  // 8. Non-launch mentions of app/device words must NOT hijack queries into launch_app or lights
  saveFactCache("Who is the prime minister of Canada?", "Mark Carney is the Prime Minister of Canada.", "prime minister of canada");
  const pmRes = await fetch(`${base}/api/jarvis/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "Who is the prime minister of Canada?" }),
  });
  assert.equal(pmRes.status, 200);
  const pmJson = await pmRes.json();
  assert.notEqual(pmJson.action, "launch_app");
  assert.equal(pmJson.action, "cached_fact");
  clearFactCache();

  // Explicit launch phrasing DOES parse as launch_app; mentions inside questions do NOT
  assert.equal(parseDeterministicCommand("Who is the prime minister of Canada?"), null);
  assert.equal(parseDeterministicCommand("Who owns YouTube?"), null);
  assert.equal(parseDeterministicCommand("How fast is the speed of light?"), null);
  assert.equal(parseDeterministicCommand("Tell me about Amazon Prime"), null);
  assert.equal(parseDeterministicCommand("Open YouTube")?.action, "launch_app");
  assert.equal(parseDeterministicCommand("Launch Prime Video")?.appName, "PRIME");

  console.log("ALL_SMOKE_TESTS_PASSED");
} finally {
  server.close();
  process.exit(0);
}
