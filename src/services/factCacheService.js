import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "..", "data");
const CACHE_FILE = path.join(DATA_DIR, "factsCache.json");

const MAX_ENTRIES = 150;

const STOP_WORDS = new Set([
  "hey", "vega", "jarvis", "bmo", "please", "can", "you", "could", "would", "tell", "me",
  "what", "whats", "who", "whos", "where", "when", "is", "are", "the", "a", "an", "of",
  "in", "on", "at", "for", "to", "currently", "current", "right", "now", "today", "todays",
  "search", "google", "look", "up", "find", "check", "online", "web", "about", "latest",
]);

const ALIASES = [
  [/\bu\.?\s*s\.?\s*a\.?\b/g, "united states"],
  [/\bu\.?\s*s\.?\b/g, "united states"],
  [/\bunited states of america\b/g, "united states"],
  [/\bamerica\b/g, "united states"],
  [/\bpm\b/g, "prime minister"],
  [/\bpres\b/g, "president"],
  [/\bbtc\b/g, "bitcoin"],
  [/\beth\b/g, "ethereum"],
  [/\bnvda\b/g, "nvidia"],
];

export function normalizeFactKey(query) {
  let s = String(query || "").toLowerCase().trim();
  s = s.replace(/['’]s\b/g, "");
  for (const [pat, rep] of ALIASES) {
    s = s.replace(pat, rep);
  }
  s = s.replace(/[^a-z0-9\s]/g, " ");
  const tokens = s
    .split(/\s+/)
    .filter((w) => w && !STOP_WORDS.has(w));
  if (!tokens.length) return "";
  return [...new Set(tokens)].sort().join(" ");
}

export function classifyFactTtlMs(query) {
  const lower = String(query || "").toLowerCase();
  if (/\b(stock|share|price|bitcoin|btc|ethereum|crypto|exchange rate|weather|forecast|temperature|right now|live score|score)\b/.test(lower)) {
    return 10 * 60 * 1000; // 10 minutes
  }
  if (/\b(news|headlines|latest|happening|events|today|yesterday|won|winner|recent|recently)\b/.test(lower)) {
    return 90 * 60 * 1000; // 90 minutes
  }
  return 7 * 24 * 60 * 60 * 1000; // 7 days for officeholders / current factual roles
}

function loadCacheFile() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return {};
    const raw = fs.readFileSync(CACHE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveCacheFile(obj) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const now = Date.now();
    const freshEntries = Object.entries(obj)
      .filter(([, v]) => v && typeof v.expiresAt === "number" && v.expiresAt > now)
      .sort((a, b) => (b[1].fetchedAt || 0) - (a[1].fetchedAt || 0))
      .slice(0, MAX_ENTRIES);
    const trimmed = Object.fromEntries(freshEntries);
    const tmp = `${CACHE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), "utf8");
    fs.renameSync(tmp, CACHE_FILE);
  } catch {}
}

export function lookupFactCache(query) {
  const key = normalizeFactKey(query);
  if (!key || key.split(" ").length < 2) return null;
  const cache = loadCacheFile();
  const entry = cache[key];
  if (!entry || !entry.speech) return null;
  if (typeof entry.expiresAt === "number" && entry.expiresAt <= Date.now()) {
    delete cache[key];
    saveCacheFile(cache);
    return null;
  }
  return { key, ...entry };
}

export function saveFactCache(query, speech, searchQuery = "") {
  const key = normalizeFactKey(query);
  if (!key || key.split(" ").length < 2 || !speech) return null;
  const now = Date.now();
  const ttlMs = classifyFactTtlMs(query);
  const cache = loadCacheFile();
  cache[key] = {
    query: String(query || "").trim(),
    searchQuery: String(searchQuery || "").trim(),
    speech: String(speech).trim(),
    fetchedAt: now,
    expiresAt: now + ttlMs,
    ttlMs,
  };
  saveCacheFile(cache);
  return cache[key];
}

export function clearFactCache() {
  saveCacheFile({});
}
