import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadEnvFile() {
  const envPath = path.join(ROOT, ".env");
  try {
    const raw = fs.readFileSync(envPath, "utf8");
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
  const apiKey = process.env.FIRECRAWL_API_KEY || "";
  const baseUrl = (process.env.FIRECRAWL_URL || "https://api.firecrawl.dev").replace(/\/+$/, "");
  return { apiKey, baseUrl };
}

export function isFirecrawlConfigured() {
  const { apiKey, baseUrl } = getFirecrawlConfig();
  return Boolean(apiKey || (baseUrl && baseUrl !== "https://api.firecrawl.dev"));
}

/**
 * Scrape a URL into markdown using Firecrawl /v1/scrape with timeout & retries.
 */
export async function scrapeMarkdown(url, { timeoutMs = 20000, retries = 2, onlyMainContent = true } = {}) {
  const { apiKey, baseUrl } = getFirecrawlConfig();
  if (!apiKey && baseUrl === "https://api.firecrawl.dev") {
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

      const body = await res.json().catch(() => ({}));
      if (res.ok && body?.success !== false) {
        const data = body?.data || {};
        return {
          ok: true,
          url,
          markdown: data.markdown || "",
          metadata: data.metadata || null,
          error: null,
        };
      }

      lastError = body?.error || `HTTP ${res.status}`;
      if (res.status !== 429 && res.status < 500) break;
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
