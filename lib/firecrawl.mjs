import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { onPath } from "./utils.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENV_PATH = path.join(ROOT, ".env");
export const DEFAULT_FIRECRAWL_URL = "https://api.firecrawl.dev";
export const DEFAULT_FIRECRAWL_LOCAL_URL = "http://localhost:3002";
export const FIRECRAWL_MODES = ["local", "cloud", "auto"];
export const FIRECRAWL_CLOUD_MODES = ["auto", "search", "off"];

export function loadEnvFile() {
  try {
    const raw = fs.readFileSync(ENV_PATH, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (val.startsWith('"') && val.endsWith('"')) {
        val = val.slice(1, -1).replace(/\\(["\\])/g, "$1");
      } else if (val.startsWith("'") && val.endsWith("'")) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch {
    // .env is optional
  }
}

loadEnvFile();

function stripTrailingSlashes(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function isValidHttpUrl(value) {
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
}

function safeBaseUrl(value, fallback) {
  const raw = stripTrailingSlashes(value);
  if (!raw) return fallback;
  if (!isValidHttpUrl(raw)) return fallback;
  try {
    return new URL(raw).origin;
  } catch {
    return fallback;
  }
}

export function isLoopbackHost(base) {
  try {
    const host = new URL(base).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "::1" || host === "0.0.0.0" || host.endsWith(".localhost") || /^127\./.test(host);
  } catch {
    return false;
  }
}

/**
 * Locate the firecrawl-local binary: PATH first, then the cargo bin dir.
 * Returns the absolute path or null when it is not installed.
 */
export function findFirecrawlLocalBin() {
  const direct = onPath("firecrawl-local");
  if (direct) return direct;

  const name = process.platform === "win32" ? "firecrawl-local.exe" : "firecrawl-local";
  const candidates = [];
  const cargoHome = (process.env.CARGO_HOME || "").trim();
  if (cargoHome) candidates.push(path.join(cargoHome, "bin", name));
  try {
    candidates.push(path.join(os.homedir(), ".cargo", "bin", name));
  } catch {}

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

/**
 * Fast liveness probe against a self-hosted firecrawl-local `/health` endpoint.
 */
export async function probeLocalHealth(localUrl, timeoutMs = 1500) {
  const base = safeBaseUrl(localUrl, getFirecrawlConfig().localUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/health`, { headers: { accept: "application/json" }, signal: controller.signal });
    return { running: res.ok, status: res.status };
  } catch {
    return { running: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

// ---- managed local Firecrawl process (no Docker) ----
let localProc = null;
let localProcUrl = null;
let localProcStderr = [];

/**
 * True when this dashboard spawned a firecrawl-local child that is still alive.
 */
export function isManagedFirecrawlRunning() {
  return Boolean(localProc && localProc.exitCode === null && localProc.signalCode === null && !localProc.killed);
}

function clearManagedProc(child) {
  if (!child || localProc === child) {
    localProcStderr = [];
    localProc = null;
    localProcUrl = null;
  }
}

let ensureLocalInFlight = null;

/**
 * Start `firecrawl-local serve` for localUrl when nothing is listening yet.
 *
 * Returns { ok, installed, running, started, pid?, url, error?, status? }.
 */
export async function ensureFirecrawlLocalRunning(opts = {}) {
  if (ensureLocalInFlight) return ensureLocalInFlight;
  const run = ensureFirecrawlLocalRunningInner(opts).finally(() => {
    if (ensureLocalInFlight === run) ensureLocalInFlight = null;
  });
  ensureLocalInFlight = run;
  return run;
}

async function ensureFirecrawlLocalRunningInner({ localUrl } = {}) {
  const cfg = getFirecrawlConfig();
  const targetUrl = safeBaseUrl(localUrl !== undefined ? localUrl : cfg.localUrl, cfg.localUrl);
  const bin = findFirecrawlLocalBin();

  if (!bin) {
    return {
      ok: false,
      installed: false,
      running: false,
      started: false,
      url: targetUrl,
      error: "firecrawl-local is not installed",
    };
  }

  if (!isLoopbackHost(targetUrl)) {
    return {
      ok: false,
      installed: true,
      running: false,
      started: false,
      url: targetUrl,
      error: "firecrawl-local can only be started on a loopback host (localhost / 127.0.0.1)",
    };
  }

  const health = await probeLocalHealth(targetUrl);
  if (health.running) {
    return { ok: true, installed: true, running: true, started: false, url: targetUrl, status: health.status };
  }

  let host = "127.0.0.1";
  let port = "3002";
  try {
    const parsed = new URL(targetUrl);
    host = parsed.hostname.replace(/^\[|\]$/g, "") || "127.0.0.1";
    if (host.toLowerCase() === "localhost") host = "127.0.0.1";
    port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  } catch {}

  // One managed child at a time — restart it when the URL changed.
  if (localProc) await stopFirecrawlLocal();

  localProcStderr = [];
  let child;
  try {
    child = spawn(bin, ["serve", "--host", host, "--port", String(port)], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    return {
      ok: false,
      installed: true,
      running: false,
      started: false,
      url: targetUrl,
      error: err?.message || "Could not spawn firecrawl-local",
    };
  }

  localProc = child;
  localProcUrl = targetUrl;
  let exited = false;
  let exitError = "";

  // Drain stdout so the child never blocks on a full pipe; keep the stderr tail for errors.
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", (buf) => {
    for (const line of String(buf).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) localProcStderr.push(trimmed);
    }
    if (localProcStderr.length > 20) localProcStderr = localProcStderr.slice(-20);
  });
  child.on("close", () => {
    exited = true;
    clearManagedProc(child);
  });
  child.on("error", (err) => {
    exited = true;
    exitError = err?.message || String(err);
    clearManagedProc(child);
  });

  const startedAt = Date.now();
  while (Date.now() - startedAt < 6000) {
    if (exited || child.exitCode !== null) break;
    await sleep(150);
    if (exited || child.exitCode !== null) break;
    const probe = await probeLocalHealth(targetUrl);
    if (probe.running) {
      return { ok: true, installed: true, running: true, started: true, pid: child.pid, url: targetUrl, status: probe.status };
    }
  }

  const stderr = localProcStderr.join("\n");
  const error = exited || child.exitCode !== null
    ? `firecrawl-local exited before it became healthy${exitError ? `: ${exitError}` : ""}${stderr ? ` — ${stderr}` : ""}`
    : `firecrawl-local did not answer ${targetUrl}/health within 6000ms${stderr ? ` — ${stderr}` : ""}`;

  // Never leave a half-started server behind.
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  } catch {}
  clearManagedProc(child);

  return { ok: false, installed: true, running: false, started: false, url: targetUrl, error, stderr };
}

/**
 * Stop the firecrawl-local child spawned by this process (SIGTERM, then SIGKILL).
 */
export async function stopFirecrawlLocal() {
  const child = localProc;
  if (!child) return { ok: true, stopped: false };

  localProc = null;
  localProcUrl = null;

  if (child.exitCode !== null || child.signalCode !== null) return { ok: true, stopped: false, pid: child.pid };

  const exited = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once("close", finish);
    child.once("exit", finish);
    setTimeout(finish, 3000).unref?.();
  });

  try {
    child.kill("SIGTERM");
  } catch {}
  await Promise.race([exited, sleep(2000)]);

  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {}
    await Promise.race([exited, sleep(1000)]);
  }

  localProcStderr = [];
  return { ok: true, stopped: true, pid: child.pid };
}

/**
 * Resolve the effective Firecrawl configuration.
 *
 * FIRECRAWL_MODE is explicit ('local' | 'cloud' | 'auto'). When it is unset we keep
 * the legacy behaviour: an API key means cloud, a custom FIRECRAWL_URL means local,
 * otherwise Firecrawl is not configured.
 */
export function getFirecrawlConfig() {
  const apiKey = (process.env.FIRECRAWL_API_KEY || "").trim();
  let cloudUrl = safeBaseUrl(process.env.FIRECRAWL_URL, DEFAULT_FIRECRAWL_URL);
  let localUrl = safeBaseUrl(process.env.FIRECRAWL_LOCAL_URL, DEFAULT_FIRECRAWL_LOCAL_URL);

  const explicitRaw = String(process.env.FIRECRAWL_MODE || "").trim().toLowerCase();
  const explicitMode = FIRECRAWL_MODES.includes(explicitRaw) ? explicitRaw : "";
  const cloudRaw = String(process.env.FIRECRAWL_CLOUD || "").trim().toLowerCase();
  const firecrawlCloud = FIRECRAWL_CLOUD_MODES.includes(cloudRaw) ? cloudRaw : "auto";

  let mode = explicitMode;
  if (!mode) {
    // Legacy configs pointed FIRECRAWL_URL at a self-hosted instance.
    if (cloudUrl !== DEFAULT_FIRECRAWL_URL && isLoopbackHost(cloudUrl)) {
      mode = "local";
      localUrl = cloudUrl;
      cloudUrl = DEFAULT_FIRECRAWL_URL;
    } else if (cloudUrl !== DEFAULT_FIRECRAWL_URL) {
      mode = "local";
      localUrl = cloudUrl;
    } else if (apiKey) {
      mode = "cloud";
    } else {
      mode = "none";
    }
  }

  return {
    mode,
    explicitMode: Boolean(explicitMode),
    apiKey,
    hasApiKey: Boolean(apiKey),
    localUrl,
    url: cloudUrl,
    firecrawlCloud,
    baseUrl: mode === "local" ? localUrl : cloudUrl,
  };
}

/**
 * Firecrawl is considered configured whenever a mode is selected. 'auto' counts even
 * without an API key because the local instance may still be running.
 */
export function isFirecrawlConfigured() {
  return getFirecrawlConfig().mode !== "none";
}

export function maskApiKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "*".repeat(s.length);
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/**
 * Detect installed prerequisites for native/local tooling.
 */
export async function detectPrereqs() {
  return {
    git: Boolean(onPath("git")),
    rustc: Boolean(onPath("rustc")),
    cargo: Boolean(onPath("cargo")),
    cc: Boolean(onPath("cc") || onPath("gcc") || onPath("clang") || onPath("cl")),
  };
}

/**
 * Return current Firecrawl configuration and mode.
 */
export async function getFirecrawlStatus() {
  const cfg = getFirecrawlConfig();
  const prereqs = await detectPrereqs();
  const firecrawlLocalInstalled = Boolean(findFirecrawlLocalBin());
  const localHealth = await probeLocalHealth(cfg.localUrl);
  return {
    configured: cfg.mode !== "none",
    mode: cfg.mode,
    explicitMode: cfg.explicitMode,
    modes: FIRECRAWL_MODES,
    cloudModes: FIRECRAWL_CLOUD_MODES,
    hasApiKey: cfg.hasApiKey,
    maskedKey: maskApiKey(cfg.apiKey),
    localUrl: cfg.localUrl,
    url: cfg.url,
    baseUrl: cfg.baseUrl,
    firecrawlCloud: cfg.firecrawlCloud,
    firecrawlLocalInstalled,
    firecrawlLocalRunning: Boolean(localHealth.running),
    firecrawlLocalManaged: isManagedFirecrawlRunning(),
    prereqs,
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

export function writeEnvFile(filePath, updates) {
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

const ENV_KEYS = [
  "FIRECRAWL_MODE",
  "FIRECRAWL_LOCAL_URL",
  "FIRECRAWL_URL",
  "FIRECRAWL_API_KEY",
  "FIRECRAWL_CLOUD",
];

/**
 * Save or clear the Firecrawl settings in root .env (0o600) and process.env.
 * Accepts { mode, localUrl, url, apiKey, firecrawlCloud, clear }.
 */
export function saveFirecrawlEnv({ mode, localUrl, url, apiKey, firecrawlCloud, clear = false } = {}) {
  const clearing = clear || String(mode || "").trim().toLowerCase() === "none";
  if (clearing) {
    const wipe = Object.fromEntries(ENV_KEYS.map((k) => [k, null]));
    writeEnvFile(ENV_PATH, wipe);
    for (const k of ENV_KEYS) delete process.env[k];
    return getFirecrawlConfig();
  }

  const updates = {};

  if (mode !== undefined) {
    const cleanMode = String(mode).trim().toLowerCase();
    if (!FIRECRAWL_MODES.includes(cleanMode)) {
      throw new Error(`FIRECRAWL_MODE must be one of: ${FIRECRAWL_MODES.join(", ")}`);
    }
    updates.FIRECRAWL_MODE = cleanMode;
    process.env.FIRECRAWL_MODE = cleanMode;
  }

  if (localUrl !== undefined) {
    const cleanUrl = stripTrailingSlashes(localUrl);
    if (cleanUrl) {
      if (!isValidHttpUrl(cleanUrl)) throw new Error("FIRECRAWL_LOCAL_URL must be a valid http(s) URL");
      updates.FIRECRAWL_LOCAL_URL = cleanUrl;
      process.env.FIRECRAWL_LOCAL_URL = cleanUrl;
    } else {
      updates.FIRECRAWL_LOCAL_URL = null;
      delete process.env.FIRECRAWL_LOCAL_URL;
    }
  }

  if (url !== undefined) {
    const cleanUrl = stripTrailingSlashes(url);
    if (cleanUrl) {
      if (!isValidHttpUrl(cleanUrl)) throw new Error("FIRECRAWL_URL must be a valid http(s) URL");
      updates.FIRECRAWL_URL = cleanUrl;
      process.env.FIRECRAWL_URL = cleanUrl;
    } else {
      updates.FIRECRAWL_URL = null;
      delete process.env.FIRECRAWL_URL;
    }
  }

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

  if (firecrawlCloud !== undefined) {
    const cleanCloud = String(firecrawlCloud).trim().toLowerCase();
    if (cleanCloud) {
      if (!FIRECRAWL_CLOUD_MODES.includes(cleanCloud)) {
        throw new Error(`FIRECRAWL_CLOUD must be one of: ${FIRECRAWL_CLOUD_MODES.join(", ")}`);
      }
      updates.FIRECRAWL_CLOUD = cleanCloud;
      process.env.FIRECRAWL_CLOUD = cleanCloud;
    } else {
      updates.FIRECRAWL_CLOUD = null;
      delete process.env.FIRECRAWL_CLOUD;
    }
  }

  if (Object.keys(updates).length) writeEnvFile(ENV_PATH, updates);
  return getFirecrawlConfig();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POST one /v{n}/scrape request and classify the outcome.
 */
async function postScrape({ base, apiKey, targetUrl, version, timeoutMs, onlyMainContent }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { "content-type": "application/json", accept: "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const res = await fetch(`${base}/v${version}/scrape`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: targetUrl, formats: ["markdown"], onlyMainContent }),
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

    const objectBody = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    const data = objectBody?.data && typeof objectBody.data === "object" ? objectBody.data : null;
    const markdown =
      typeof data?.markdown === "string" ? data.markdown : typeof objectBody?.markdown === "string" ? objectBody.markdown : "";

    if (res.ok && objectBody && objectBody.success !== false && (data || objectBody.markdown) && markdown) {
      return { ok: true, status: res.status, version, markdown, metadata: data?.metadata || objectBody.metadata || null };
    }

    if (res.status === 404) {
      return { ok: false, status: res.status, version, notFound: true, error: `HTTP 404 from ${base}/v${version}/scrape` };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        version,
        authError: true,
        error: `Authentication failed (HTTP ${res.status}) — check FIRECRAWL_API_KEY`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        version,
        retryable: res.status === 429 || res.status >= 500,
        error: objectBody?.error || `HTTP ${res.status} from ${base}/v${version}/scrape`,
      };
    }
    if (parseErr || !objectBody) {
      const ct = res.headers.get("content-type") || "unknown";
      return { ok: false, status: res.status, version, error: `Invalid non-JSON response (HTTP ${res.status}, ${ct})` };
    }
    if (objectBody.success === false) {
      return { ok: false, status: res.status, version, error: objectBody.error || `Firecrawl scrape failed (HTTP ${res.status})` };
    }
    if (!markdown) {
      return { ok: false, status: res.status, version, error: objectBody.error || "Firecrawl response missing markdown payload" };
    }
    return { ok: false, status: res.status, version, error: "Unexpected Firecrawl response" };
  } catch (err) {
    const error = err?.name === "AbortError" ? `Timeout after ${timeoutMs}ms` : err?.message || String(err);
    return { ok: false, status: 0, version, retryable: true, error };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Scrape one endpoint: /v2/scrape, falling back to /v1/scrape only on 404.
 */
async function scrapeBase(base, apiKey, targetUrl, { timeoutMs = 20000, retries = 2, onlyMainContent = true } = {}) {
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    last = await postScrape({ base, apiKey, targetUrl, version: 2, timeoutMs, onlyMainContent });
    if (last.notFound) {
      last = await postScrape({ base, apiKey, targetUrl, version: 1, timeoutMs, onlyMainContent });
    }
    if (last.ok) return last;
    if (last.authError || !last.retryable) break;
    if (attempt < retries) await sleep(500 * 2 ** attempt);
  }
  return last || { ok: false, status: 0, error: "Unknown Firecrawl error" };
}

/**
 * Scrape a URL into markdown.
 *
 * mode 'local'  → self-hosted /v2/scrape (v1 only on 404)
 * mode 'cloud'  → https://api.firecrawl.dev /v2/scrape with Bearer key
 * mode 'auto'   → local first, then cloud when local is unreachable and an API key exists
 *
 * Returns { ok, url, markdown, metadata, source: 'local'|'cloud'|null, error }.
 */
export async function scrapeMarkdown(url, { timeoutMs = 20000, retries = 2, onlyMainContent = true } = {}) {
  const cfg = getFirecrawlConfig();
  const opts = { timeoutMs, retries, onlyMainContent };
  const fail = (error, extra = {}) => ({ ok: false, url, markdown: "", metadata: null, source: null, error, ...extra });
  const win = (r, source, extra = {}) => ({
    ok: true,
    url,
    markdown: r.markdown,
    metadata: r.metadata || null,
    source,
    error: null,
    ...extra,
  });

  if (cfg.mode === "none") {
    return fail("Firecrawl is not configured — choose a mode (local/cloud/auto) in Providers → Firecrawl Setup");
  }

  if (cfg.mode === "local") {
    const r = await scrapeBase(cfg.localUrl, "", url, opts);
    return r.ok ? win(r, "local") : fail(`Local Firecrawl (${cfg.localUrl}): ${r.error}`);
  }

  const cloudDisabledError = `Firecrawl Cloud scraping is disabled by FIRECRAWL_CLOUD=${cfg.firecrawlCloud} — set FIRECRAWL_CLOUD=auto to enable Cloud scraping`;

  if (cfg.mode === "cloud") {
    if (cfg.firecrawlCloud !== "auto") return fail(cloudDisabledError);
    if (!cfg.apiKey) return fail("FIRECRAWL_API_KEY is not set for Firecrawl Cloud mode");
    const r = await scrapeBase(cfg.url, cfg.apiKey, url, opts);
    return r.ok ? win(r, "cloud") : fail(`Firecrawl Cloud (${cfg.url}): ${r.error}`);
  }

  // auto: local first, then cloud only if a key is available and cloud scraping is enabled.
  const local = await scrapeBase(cfg.localUrl, "", url, { ...opts, retries: Math.min(retries, 1) });
  if (local.ok) return win(local, "local");

  const localError = `Local Firecrawl (${cfg.localUrl}): ${local.error}`;
  if (cfg.firecrawlCloud !== "auto") {
    return fail(`${localError} — ${cloudDisabledError}`, { localError });
  }
  if (!cfg.apiKey) {
    return fail(`${localError} — set FIRECRAWL_API_KEY to enable cloud fallback`, { localError });
  }

  const cloud = await scrapeBase(cfg.url, cfg.apiKey, url, opts);
  if (cloud.ok) return win(cloud, "cloud", { localError, fallbackFrom: "local" });
  return fail(`${localError}; Firecrawl Cloud fallback (${cfg.url}): ${cloud.error}`, { localError });
}

/**
 * Probe one endpoint with /v2/scrape, retrying /v1/scrape only on 404.
 */
async function probeEndpoint(base, apiKey, timeoutMs) {
  for (const version of [2, 1]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { "content-type": "application/json", accept: "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const res = await fetch(`${base}/v${version}/scrape`, {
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
      const objectBody = body && typeof body === "object" && !Array.isArray(body) ? body : null;
      const success =
        res.ok && !parseErr && objectBody && objectBody.success !== false && Boolean(objectBody.data || objectBody.markdown);

      if (success) return { ok: true, status: res.status, version };
      if (res.status === 404 && version === 2) continue;
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          status: res.status,
          version,
          authError: true,
          error: `Authentication failed (HTTP ${res.status}) — check FIRECRAWL_API_KEY`,
        };
      }
      if (res.ok) {
        const ct = res.headers.get("content-type") || "unknown";
        return {
          ok: false,
          status: res.status,
          version,
          error: parseErr || !objectBody ? `Invalid non-JSON response (HTTP ${res.status}, ${ct})` : objectBody.error || "Unexpected response",
        };
      }
      return { ok: false, status: res.status, version, error: objectBody?.error || `HTTP ${res.status}` };
    } catch (err) {
      const error = err?.name === "AbortError" ? `Timed out after ${timeoutMs}ms` : err?.message || String(err);
      return { ok: false, status: 0, version, error };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, status: 404, error: "HTTP 404 from both /v2/scrape and /v1/scrape" };
}

/**
 * Quick connectivity/auth check for the configured (or supplied) endpoint.
 */
export async function testFirecrawlConnection({ mode, localUrl, url, apiKey, timeoutMs = 8000 } = {}) {
  const cfg = getFirecrawlConfig();
  const requested = String(mode || "").trim().toLowerCase();
  const targetMode = FIRECRAWL_MODES.includes(requested) ? requested : cfg.mode;
  const targetLocal = localUrl !== undefined ? safeBaseUrl(localUrl, cfg.localUrl) : cfg.localUrl;
  const targetCloud = url !== undefined ? safeBaseUrl(url, cfg.url) : cfg.url;
  const targetKey = apiKey !== undefined ? String(apiKey).trim() : cfg.apiKey;
  const firecrawlLocalInstalled = Boolean(findFirecrawlLocalBin());
  const base = { mode: targetMode, firecrawlLocalInstalled };

  if (targetMode === "none") {
    return {
      ok: false,
      status: 0,
      ...base,
      message: "Firecrawl is not configured. Pick a mode (Local v2, Cloud, or Auto) and save.",
    };
  }

  const describe = (r, kind, endpoint) =>
    r.ok
      ? {
          ok: true,
          status: r.status,
          version: r.version,
          source: kind,
          ...base,
          message: `Connected to ${kind === "local" ? "local Firecrawl" : "Firecrawl Cloud"} at ${endpoint} (/v${r.version}/scrape HTTP ${r.status})`,
        }
      : {
          ok: false,
          status: r.status,
          version: r.version,
          source: kind,
          ...base,
          message:
            r.status === 0
              ? `${kind === "local" ? "Local Firecrawl" : "Firecrawl Cloud"} at ${endpoint} unreachable: ${r.error}`
              : r.error,
        };

  if (targetMode === "local") {
    return describe(await probeEndpoint(targetLocal, "", timeoutMs), "local", targetLocal);
  }

  if (targetMode === "cloud") {
    if (cfg.firecrawlCloud !== "auto") {
      return {
        ok: false,
        status: 0,
        source: "cloud",
        ...base,
        message: `Firecrawl Cloud scraping is disabled by FIRECRAWL_CLOUD=${cfg.firecrawlCloud} — set FIRECRAWL_CLOUD=auto to enable Cloud scraping`,
      };
    }
    if (!targetKey) {
      return { ok: false, status: 0, source: "cloud", ...base, message: "FIRECRAWL_API_KEY is required for cloud mode" };
    }
    return describe(await probeEndpoint(targetCloud, targetKey, timeoutMs), "cloud", targetCloud);
  }

  // auto
  const local = await probeEndpoint(targetLocal, "", timeoutMs);
  if (local.ok) return describe(local, "local", targetLocal);
  if (cfg.firecrawlCloud !== "auto") {
    return {
      ok: false,
      status: local.status,
      source: "local",
      ...base,
      localError: local.error,
      message: `${local.error} — cloud fallback disabled by FIRECRAWL_CLOUD=${cfg.firecrawlCloud} (set FIRECRAWL_CLOUD=auto to enable Cloud scraping)`,
    };
  }
  if (!targetKey) {
    return {
      ok: false,
      status: local.status,
      source: "local",
      ...base,
      message: `${local.error} — cloud fallback needs FIRECRAWL_API_KEY`,
    };
  }
  const cloud = await probeEndpoint(targetCloud, targetKey, timeoutMs);
  const result = describe(cloud, "cloud", targetCloud);
  return { ...result, localError: local.error };
}
