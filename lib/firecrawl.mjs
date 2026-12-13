import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENV_PATH = path.join(ROOT, ".env");
export const LOCAL_FIRECRAWL_DIR = path.join(ROOT, "local-firecrawl");
export const DEFAULT_FIRECRAWL_URL = "https://api.firecrawl.dev";

function loadEnvFile() {
  try {
    const raw = fs.readFileSync(ENV_PATH, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch {
    // .env is optional
  }
}

loadEnvFile();

export function getFirecrawlConfig() {
  const apiKey = (process.env.FIRECRAWL_API_KEY || "").trim();
  const baseUrl = (process.env.FIRECRAWL_URL || DEFAULT_FIRECRAWL_URL).trim().replace(/\/+$/, "");
  return { apiKey, baseUrl: baseUrl || DEFAULT_FIRECRAWL_URL };
}

export function isFirecrawlConfigured() {
  const { apiKey, baseUrl } = getFirecrawlConfig();
  return Boolean(apiKey || (baseUrl && baseUrl !== DEFAULT_FIRECRAWL_URL));
}

export function maskApiKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "*".repeat(s.length);
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function onPath(cmd) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext && !cmd.toLowerCase().endsWith(ext.toLowerCase()) ? `${cmd}${ext}` : cmd);
      try {
        fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

function execOk(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err) => resolve(!err));
  });
}

/**
 * Detect installed prerequisites for local Firecrawl (Docker or native Rust/C build).
 */
export async function detectPrereqs() {
  const hasDockerBin = Boolean(onPath("docker"));
  const hasGit = Boolean(onPath("git"));
  const hasRustc = Boolean(onPath("rustc"));
  const hasCargo = Boolean(onPath("cargo"));
  const hasCc = Boolean(onPath("cc") || onPath("gcc") || onPath("clang") || onPath("cl"));

  const [dockerOk, composeV2Ok] = await Promise.all([
    hasDockerBin ? execOk("docker", ["--version"]) : Promise.resolve(false),
    hasDockerBin ? execOk("docker", ["compose", "version"]) : Promise.resolve(false),
  ]);
  const compose = composeV2Ok || Boolean(onPath("docker-compose"));

  return {
    docker: dockerOk,
    compose,
    git: hasGit,
    rustc: hasRustc,
    cargo: hasCargo,
    cc: hasCc,
  };
}

/**
 * Return current Firecrawl configuration, mode, masked key, and local prerequisites.
 */
export async function getFirecrawlStatus() {
  const { apiKey, baseUrl } = getFirecrawlConfig();
  const hasApiKey = Boolean(apiKey);
  const mode = baseUrl !== DEFAULT_FIRECRAWL_URL ? "local" : hasApiKey ? "cloud" : "none";
  const prereqs = await detectPrereqs();
  return {
    configured: mode !== "none",
    hasApiKey,
    maskedKey: maskApiKey(apiKey),
    url: baseUrl,
    mode,
    prereqs,
    localDirExists: fs.existsSync(LOCAL_FIRECRAWL_DIR),
  };
}

function formatEnvValue(val) {
  const clean = String(val).replace(/[\r\n]/g, "");
  if (/[\s#"']/.test(clean)) return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return clean;
}

function upsertEnvContent(existingRaw, updates) {
  const lines = existingRaw ? existingRaw.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  const seen = new Set();
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const eq = trimmed && !trimmed.startsWith("#") ? trimmed.indexOf("=") : -1;
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        seen.add(key);
        if (updates[key] !== null) out.push(`${key}=${formatEnvValue(updates[key])}`);
        continue;
      }
    }
    out.push(line);
  }

  for (const [key, val] of Object.entries(updates)) {
    if (!seen.has(key) && val !== null) out.push(`${key}=${formatEnvValue(val)}`);
  }

  return out.length ? `${out.join("\n")}\n` : "";
}

function writeEnvFile(filePath, updates) {
  let existing = "";
  let existed = false;
  try {
    existing = fs.readFileSync(filePath, "utf8");
    existed = true;
  } catch {}
  const next = upsertEnvContent(existing, updates);
  if (!existed && !next) return;
  fs.writeFileSync(filePath, next, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

/**
 * Save or clear FIRECRAWL_API_KEY and FIRECRAWL_URL in root .env (0o600) and process.env.
 */
export function saveFirecrawlEnv({ apiKey, url, clear = false } = {}) {
  if (clear) {
    writeEnvFile(ENV_PATH, { FIRECRAWL_API_KEY: null, FIRECRAWL_URL: null });
    delete process.env.FIRECRAWL_API_KEY;
    delete process.env.FIRECRAWL_URL;
    return getFirecrawlConfig();
  }

  const updates = {};
  if (apiKey !== undefined) {
    const cleanKey = String(apiKey).replace(/[\r\n]/g, "").trim();
    if (cleanKey) {
      updates.FIRECRAWL_API_KEY = cleanKey;
      process.env.FIRECRAWL_API_KEY = cleanKey;
    } else {
      updates.FIRECRAWL_API_KEY = null;
      delete process.env.FIRECRAWL_API_KEY;
    }
  }

  if (url !== undefined) {
    const cleanUrl = String(url).replace(/[\r\n]/g, "").trim().replace(/\/+$/, "");
    if (cleanUrl) {
      let parsed;
      try {
        parsed = new URL(cleanUrl);
      } catch {
        throw new Error("FIRECRAWL_URL must be a valid http(s) URL");
      }
      if (!/^https?:$/.test(parsed.protocol)) {
        throw new Error("FIRECRAWL_URL must use http:// or https://");
      }
      updates.FIRECRAWL_URL = cleanUrl;
      process.env.FIRECRAWL_URL = cleanUrl;
    } else {
      updates.FIRECRAWL_URL = null;
      delete process.env.FIRECRAWL_URL;
    }
  }

  if (Object.keys(updates).length) writeEnvFile(ENV_PATH, updates);
  return getFirecrawlConfig();
}

/**
 * Write minimal local-firecrawl/.env required by Firecrawl's docker-compose stack.
 */
export function writeLocalFirecrawlEnv() {
  const localEnvPath = path.join(LOCAL_FIRECRAWL_DIR, ".env");
  writeEnvFile(localEnvPath, {
    PORT: "3002",
    HOST: "0.0.0.0",
    USE_DB_AUTHENTICATION: "false",
  });
  return localEnvPath;
}

/**
 * Perform a quick connectivity/auth check against the configured (or given) Firecrawl endpoint.
 */
export async function testFirecrawlConnection({ url, apiKey, timeoutMs = 8000 } = {}) {
  const cfg = getFirecrawlConfig();
  const targetUrl = (url ? String(url).trim().replace(/\/+$/, "") : cfg.baseUrl) || DEFAULT_FIRECRAWL_URL;
  const targetKey = apiKey !== undefined ? String(apiKey).trim() : cfg.apiKey;

  if (!targetKey && targetUrl === DEFAULT_FIRECRAWL_URL) {
    return { ok: false, status: 0, message: "Firecrawl is not configured. Add a FIRECRAWL_API_KEY or set a local FIRECRAWL_URL." };
  }

  const headers = { "content-type": "application/json" };
  if (targetKey) headers.authorization = `Bearer ${targetKey}`;

  async function runScrapeProbe() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${targetUrl}/v1/scrape`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url: "https://example.com", formats: ["markdown"] }),
        signal: controller.signal,
      });
      const rawText = await res.text();
      let body = null;
      let parseErr = null;
      try {
        body = rawText ? JSON.parse(rawText) : null;
      } catch (err) {
        parseErr = err;
      }
      if (res.ok && !parseErr && body && typeof body === "object" && !Array.isArray(body) && body.success !== false && body.data) {
        return { ok: true, status: res.status, message: `Connected to ${targetUrl} (/v1/scrape HTTP ${res.status})` };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: res.status, message: `Authentication failed (HTTP ${res.status}) — check FIRECRAWL_API_KEY` };
      }
      if (res.ok && (parseErr || !body || typeof body !== "object")) {
        const ct = res.headers.get("content-type") || "unknown";
        return { ok: false, status: res.status, message: `Invalid non-JSON response from ${targetUrl}/v1/scrape (HTTP ${res.status}, ${ct})` };
      }
      return { ok: false, status: res.status, message: body?.error || `HTTP ${res.status} from ${targetUrl}/v1/scrape` };
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    if (targetUrl !== DEFAULT_FIRECRAWL_URL) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetch(`${targetUrl}/`, { method: "GET", headers, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (res.ok) {
        return { ok: true, status: res.status, message: `Connected to local Firecrawl at ${targetUrl} (HTTP ${res.status})` };
      }
      if (res.status === 404 || res.status === 405) {
        return await runScrapeProbe();
      }
      return { ok: false, status: res.status, message: `HTTP ${res.status} from ${targetUrl}` };
    }
    return await runScrapeProbe();
  } catch (err) {
    const msg = err?.name === "AbortError" ? `Timed out after ${timeoutMs}ms connecting to ${targetUrl}` : (err?.message || String(err));
    return { ok: false, status: 0, message: msg };
  }
}

/**
 * Scrape a URL into markdown using Firecrawl /v1/scrape with timeout & retries.
 */
export async function scrapeMarkdown(url, { timeoutMs = 20000, retries = 2, onlyMainContent = true } = {}) {
  const { apiKey, baseUrl } = getFirecrawlConfig();
  if (!apiKey && baseUrl === DEFAULT_FIRECRAWL_URL) {
    return { ok: false, url, markdown: "", metadata: null, error: "FIRECRAWL_API_KEY is not set" };
  }

  let lastError = "Unknown error";
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const res = await fetch(`${baseUrl}/v1/scrape`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url, formats: ["markdown"], onlyMainContent }),
        signal: controller.signal,
      });

      const rawText = await res.text();
      let body = null;
      let parseErr = null;
      try {
        body = rawText ? JSON.parse(rawText) : null;
      } catch (err) {
        parseErr = err;
      }

      if (!res.ok) {
        lastError = (body && typeof body === "object" && !Array.isArray(body) && body.error) || `HTTP ${res.status}`;
        if (res.status !== 429 && res.status < 500) break;
      } else if (parseErr || !body || typeof body !== "object" || Array.isArray(body)) {
        const ct = res.headers.get("content-type") || "unknown";
        lastError = `Invalid non-JSON response from Firecrawl (HTTP ${res.status}, ${ct})`;
        break;
      } else if (body.success === false) {
        lastError = body.error || `Firecrawl scrape failed (HTTP ${res.status})`;
        break;
      } else if (!body.data || typeof body.data !== "object") {
        lastError = body.error || "Firecrawl response missing data payload";
        break;
      } else {
        return {
          ok: true,
          url,
          markdown: typeof body.data.markdown === "string" ? body.data.markdown : "",
          metadata: body.data.metadata || null,
          error: null,
        };
      }
    } catch (err) {
      lastError = err?.name === "AbortError" ? `Timeout after ${timeoutMs}ms` : err?.message || String(err);
    } finally {
      clearTimeout(timer);
    }

    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }

  return { ok: false, url, markdown: "", metadata: null, error: lastError };
}
