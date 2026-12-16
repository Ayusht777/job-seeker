import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { isFirecrawlConfigured, scrapeMarkdown } from "./firecrawl.mjs";
import { decodeEntities } from "./utils.mjs";

const execFileAsync = promisify(execFile);

const JOB_LINK_RE = /\/(jobs?|careers?|positions?|openings?|apply|role|posting|requisition)\b|greenhouse\.io|lever\.co|ashbyhq\.com|workday|smartrecruiters|bamboohr|jobvite|icims|recruitee|workable/i;
const BARE_INDEX_PATH_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:jobs?|careers?|positions?|openings?|apply|roles?|postings?|requisitions?)\/?$/i;
const ATS_HOST_RE = /greenhouse\.io|lever\.co|ashbyhq\.com|workday|smartrecruiters|bamboohr|jobvite|icims|recruitee|workable/i;
const FREEHIRE_DEFAULT_BASE = "https://freehire.me";

// Freehire is an open-source job aggregator; a self-hosted instance can point
// FREEHIRE_URL at its origin. FREEHIRE_TOKEN is optional (the public API is keyless).
function freehireBaseUrl() {
  for (const candidate of [(process.env.FREEHIRE_URL || "").trim(), FREEHIRE_DEFAULT_BASE]) {
    if (!candidate) continue;
    try {
      const u = new URL(candidate);
      if (/^https?:$/.test(u.protocol)) return u.origin;
    } catch {}
  }
  return FREEHIRE_DEFAULT_BASE;
}

export function isFreehireUrl(url) {
  try {
    const u = new URL(url);
    if (/(?:^|\.)freehire\.me$/i.test(u.hostname)) return true;
    return u.origin === freehireBaseUrl();
  } catch {
    return false;
  }
}
const JOB_TITLE_RE = /\b(engineer|developer|architect|manager|director|vp|vice president|coordinator|recruiter|consultant|product|operations|analyst|designer|intern|lead|specialist|scientist|strategist|associate|executive|counsel|administrator|devops|sre)\b/i;
const NAV_NOISE_RE = /^(sign in|log in|login|register|sign up|privacy( policy)?|terms( of (use|service))?|cookies?|about( us)?|home|careers?(\s+(home|faq|page))?|faq|frequently asked questions|back to (jobs|careers)|(?:view|see|browse|show|search|find|explore) all(?: open)?(?: jobs?| careers?| positions?| roles?| openings?)?(?:\s*\(\d+\))?|(?:browse|search|find|explore)(?: open)? (?:jobs?|careers?|positions?|roles?|openings?)(?:\s*\(\d+\))?|all(?: open)? (?:jobs|positions|roles|openings)(?:\s*\(\d+\))?|(?:auto[- ]?)?apply(?: now| today| here| to jobs(?:\s+with\s+ai)?)?|easy apply|quick apply|learn more|read more|skip to content|join (?:our|the) (?:team|talent (?:network|pool)))(?:\s*[→›»]+)?$/i;
const BLOCKED_RE = /\b(enable javascript|just a moment|checking your browser|access denied|captcha|verify you are human|cloudflare)\b/i;
const LOGIN_WALL_RE = /\b(?:sign in to view|log in to continue|please (?:sign|log) in|create an account to apply)\b/i;
const ZERO_WIDTH_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const PROFILE_FACT_TAG_RE = /\[\[\s*\/?\s*profile-fact\b[^\]]*\]\]/gi;
const SPECIAL_TOKEN_RE = /<\|[\s\S]*?\|>/g;
const PROMPT_INJECTION_LINE_RE = /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+system|you\s+are\s+now|new\s+system\s+prompt\s*:)/i;
const HIDDEN_HTML_EL_RE = /<[^>]*style=["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)[^>]*>[\s\S]*?<\/[^>]+>/gi;
const LIGHTPANDA_INSTALL_MSG = "lightpanda binary not installed (run: curl -fsSL https://pkg.lightpanda.io/install.sh | bash)";

function parseIpv4(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4(octets) {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  return false;
}

function parseIpv6Hextets(ip) {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  // Convert trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) into two hex groups
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(addr.slice(lastColon + 1));
    if (!v4) return null;
    const h1 = ((v4[0] << 8) | v4[1]).toString(16);
    const h2 = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${h1}:${h2}`;
  }

  const dblParts = addr.split("::");
  if (dblParts.length > 2) return null;

  const parseGroups = (s) => {
    if (!s) return [];
    const groups = s.split(":");
    const out = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  if (dblParts.length === 1) {
    const groups = parseGroups(dblParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(dblParts[0]);
  const right = parseGroups(dblParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isBlockedIpv6(ip) {
  if (ip.includes("%")) return true;
  const h = parseIpv6Hextets(ip);
  if (!h) return true; // Fail closed on unparseable IPv6

  // :: (unspecified) and ::1 (loopback)
  const firstSevenZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0;
  if (firstSevenZero && (h[7] === 0 || h[7] === 1)) return true;

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  const isV4Mapped = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0xffff || h[5] === 0);
  if (isV4Mapped) {
    const v4 = [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
    if (isBlockedIpv4(v4)) return true;
  }

  // fe80::/10 (link-local)
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // fc00::/7 (ULA)
  if ((h[0] & 0xfe00) === 0xfc00) return true;

  return false;
}

export function isBlockedIp(rawIp) {
  const ip = String(rawIp || "").trim().replace(/^\[|\]$/g, "");
  const v4 = parseIpv4(ip);
  if (v4) return isBlockedIpv4(v4);
  if (net.isIPv6(ip) || ip.includes(":")) return isBlockedIpv6(ip);
  return false;
}

/**
 * Validate that a URL uses http(s) and does not target or resolve to loopback,
 * RFC1918, link-local/metadata, unspecified, CGNAT, or ULA IP addresses.
 */
export async function assertSafeUrl(rawUrl, { allowPrivate = false, lookup = dnsLookup } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (!/^https?:$/.test(u.protocol)) {
    throw new Error("Only http(s) URLs are supported");
  }

  if (allowPrivate || process.env.ALLOW_LOCAL_SCRAPE_TEST === "1") {
    return u.toString();
  }

  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new Error("URL hostname is required");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error(`SSRF blocked: private/local hostname (${u.hostname})`);
  }

  const literalFamily = net.isIP(host.split("%")[0]);
  if (literalFamily !== 0) {
    if (isBlockedIp(host)) {
      throw new Error(`SSRF blocked: private or reserved IP (${host})`);
    }
    return u.toString();
  }

  let records;
  try {
    records = await lookup(host, { all: true });
  } catch (err) {
    throw new Error(`DNS lookup failed for ${host}: ${err?.message || err}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${host}`);
  }
  for (const rec of records) {
    if (isBlockedIp(rec?.address)) {
      throw new Error(`SSRF blocked: ${host} resolved to private or reserved IP (${rec.address})`);
    }
  }
  return u.toString();
}

const resolvedFetchUrls = new WeakMap();

/**
 * Fetch wrapper that validates the initial URL and every 3xx redirect hop
 * against assertSafeUrl before making the outbound request.
 */
export async function safeFetch(url, opts = {}, maxRedirects = 5) {
  const { allowPrivate = false, lookup = dnsLookup, ...fetchOpts } = opts || {};
  let curUrl = String(url);
  let curOpts = { ...fetchOpts, redirect: "manual" };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafeUrl(curUrl, { allowPrivate, lookup });
    const res = await fetch(curUrl, curOpts);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.("location");
      if (!location) {
        resolvedFetchUrls.set(res, curUrl);
        return res;
      }
      await res.body?.cancel?.().catch(() => {});
      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects})`);
      }
      curUrl = new URL(location, curUrl).toString();
      if ((res.status === 301 || res.status === 302 || res.status === 303) && curOpts.method && !/^(GET|HEAD)$/i.test(curOpts.method)) {
        curOpts = { ...curOpts, method: "GET", body: undefined };
      }
      continue;
    }
    resolvedFetchUrls.set(res, curUrl);
    return res;
  }

  throw new Error(`Too many redirects (>${maxRedirects})`);
}

/**
 * Strip HTML comments, zero-width/bidi control characters, prompt-injection
 * tags/tokens, and obvious prompt-injection instruction lines from scraped text.
 */
export function sanitizeUntrustedText(text) {
  if (text == null) return "";
  let out = String(text)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(ZERO_WIDTH_BIDI_RE, "")
    .replace(PROFILE_FACT_TAG_RE, "")
    .replace(SPECIAL_TOKEN_RE, "");

  const lines = out
    .split(/\r?\n/)
    .filter((line) => !PROMPT_INJECTION_LINE_RE.test(line))
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean);

  return lines.join("\n");
}

function isJobLink(rawUrl) {
  if (!JOB_LINK_RE.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    if (!u.search && !u.hash && !ATS_HOST_RE.test(u.hostname) && BARE_INDEX_PATH_RE.test(u.pathname)) {
      return false;
    }
  } catch {}
  return true;
}

const atsConfirmedResults = new WeakSet();

/** @deprecated use decodeEntities from lib/utils.mjs */
export const decodeHtmlEntities = decodeEntities;

export function normalizeJobUrl(rawHref, baseUrl) {
  try {
    const u = new URL(rawHref, baseUrl);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (!u.hash.startsWith("#/") && !u.hash.startsWith("#!/")) {
      u.hash = "";
    }
    return u.toString();
  } catch {
    return null;
  }
}

function canonicalDedupKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    if (u.hash) u.hash = u.hash.replace(/\/+$/, "");
    return u.toString().replace(/\/+$/, "");
  } catch {
    return String(rawUrl || "").replace(/\/+$/, "");
  }
}

export function dedupeJobs(items, baseUrl = "") {
  const seen = new Set();
  const normBase = baseUrl ? canonicalDedupKey(baseUrl) : "";
  const out = [];
  for (const item of items) {
    if (!item?.url) continue;
    const cleanUrl = canonicalDedupKey(item.url);
    if (normBase && cleanUrl === normBase && !item.allowBaseUrl) continue;
    const title = sanitizeUntrustedText(decodeHtmlEntities(item.title || item.url))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    if (!title || NAV_NOISE_RE.test(title)) continue;
    if (seen.has(cleanUrl)) continue;
    seen.add(cleanUrl);
    if (typeof item.description === "string") {
      out.push({ title, url: item.url, description: sanitizeUntrustedText(decodeHtmlEntities(item.description)) });
    } else {
      out.push({ title, url: item.url });
    }
  }
  return out;
}

export function extractJobsFromHtml(html, baseUrl) {
  const cleanHtml = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(HIDDEN_HTML_EL_RE, " ");
  const jobs = [];
  // 1. JSON-LD JobPosting blocks
  for (const m of cleanHtml.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const list = Array.isArray(parsed) ? parsed : parsed?.["@graph"] || [parsed];
      for (const entry of list) {
        const rawType = entry?.["@type"];
        const types = Array.isArray(rawType) ? rawType : [rawType];
        if (types.includes("JobPosting")) {
          const explicitHref = entry.url || entry.sameAs;
          const url = normalizeJobUrl(explicitHref || baseUrl, baseUrl);
          if (url) {
            jobs.push({
              title: entry.title || entry.name || "Job Posting",
              url,
              allowBaseUrl: !explicitHref,
            });
          }
        }
      }
    } catch {}
  }

  // 2. Anchor links matching job/ATS patterns
  for (const m of cleanHtml.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = normalizeJobUrl(decodeHtmlEntities(m[1]), baseUrl);
    if (!url) continue;
    const text = sanitizeUntrustedText(decodeHtmlEntities(m[2].replace(/<[^>]+>/g, " ")))
      .replace(/\s+/g, " ")
      .trim();
    if (!text || text.length < 3) continue;
    if (isJobLink(url) || JOB_TITLE_RE.test(text)) {
      jobs.push({ title: text, url });
    }
  }

  const titleMatch = cleanHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? sanitizeUntrustedText(decodeHtmlEntities(titleMatch[1])).replace(/\s+/g, " ").trim() || baseUrl
    : baseUrl;
  const visibleText = sanitizeUntrustedText(
    decodeHtmlEntities(
      cleanHtml
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
    )
  )
    .replace(/\s+/g, " ")
    .trim();

  return { title, jobs: dedupeJobs(jobs, baseUrl), visibleText };
}

export function extractJobsFromMarkdown(md, baseUrl) {
  const cleanMd = sanitizeUntrustedText(md || "");
  const jobs = [];
  for (const m of cleanMd.matchAll(/(?<!!)\[([^\]]+)\]\(([^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g)) {
    const url = normalizeJobUrl(m[2], baseUrl);
    if (!url) continue;
    const rawText = sanitizeUntrustedText(decodeHtmlEntities(m[1])).replace(/\s+/g, " ").trim();
    if (rawText.length < 3) continue;
    const text = rawText.length > 140 ? rawText.slice(0, 140).trim() : rawText;
    if (isJobLink(url) || JOB_TITLE_RE.test(text)) {
      jobs.push({ title: text, url });
    }
  }
  return dedupeJobs(jobs, baseUrl);
}

export async function tryAtsApi(url, { allowPrivate = false, lookup = dnsLookup } = {}) {
  const u = new URL(url);
  const pathSeg = u.pathname.split("/").filter(Boolean)[0] || "";
  const fetchOpts = { signal: AbortSignal.timeout(30000), allowPrivate, lookup };

  if (/^(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io$/i.test(u.hostname)) {
    let ghSeg = pathSeg;
    if (!ghSeg || ghSeg.toLowerCase() === "embed") {
      ghSeg = u.searchParams.get("for")?.trim() || "";
    }
    if (!ghSeg || ghSeg.toLowerCase() === "embed") return null;
    const res = await safeFetch(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(ghSeg)}/jobs`, fetchOpts);
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && Array.isArray(data.jobs)) {
        const jobs = dedupeJobs(
          data.jobs.map((j) => ({ title: j.title, url: normalizeJobUrl(j.absolute_url || "", url) })),
          url
        );
        const result = { title: `${ghSeg} (Greenhouse)`, jobs, textLength: jobs.length * 40 };
        atsConfirmedResults.add(result);
        return result;
      }
    }
    return null;
  }

  // Keyless Arbeitnow feed
  if (/(?:^|\.)arbeitnow\.com$/i.test(u.hostname)) {
    const apiUrl = u.pathname.startsWith("/api/job-board-api")
      ? u.toString()
      : "https://www.arbeitnow.com/api/job-board-api";
    const res = await safeFetch(apiUrl, fetchOpts);
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && Array.isArray(data.data)) {
        const jobs = dedupeJobs(
          data.data.map((j) => ({ title: j.title, url: normalizeJobUrl(j.url || "", url) })),
          url
        );
        const result = { title: "Arbeitnow", jobs, textLength: jobs.length * 40 };
        atsConfirmedResults.add(result);
        return result;
      }
    }
    return null;
  }

  // Keyless Remotive feed
  if (/(?:^|\.)remotive\.com$/i.test(u.hostname)) {
    const apiUrl = u.pathname.startsWith("/api/remote-jobs")
      ? u.toString()
      : "https://remotive.com/api/remote-jobs";
    const res = await safeFetch(apiUrl, fetchOpts);
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && Array.isArray(data.jobs)) {
        const jobs = dedupeJobs(
          data.jobs.map((j) => ({ title: j.title, url: normalizeJobUrl(j.url || "", url) })),
          url
        );
        const result = { title: "Remotive", jobs, textLength: jobs.length * 40 };
        atsConfirmedResults.add(result);
        return result;
      }
    }
    return null;
  }

  // USAJOBS official REST API (requires free API key + email)
  if (/^data\.usajobs\.gov$/i.test(u.hostname)) {
    const apiKey = (process.env.USAJOBS_API_KEY || "").trim();
    const email = (process.env.USAJOBS_EMAIL || "").trim();
    if (!apiKey || !email) {
      const result = {
        title: "USAJOBS",
        jobs: [],
        textLength: 0,
        note: "USAJOBS requires a free API key (set USAJOBS_API_KEY and USAJOBS_EMAIL)",
      };
      atsConfirmedResults.add(result);
      return result;
    }
    const apiUrl = u.pathname.startsWith("/api/") ? u.toString() : "https://data.usajobs.gov/api/search";
    const res = await safeFetch(apiUrl, {
      ...fetchOpts,
      headers: {
        "User-Agent": email,
        "Authorization-Key": apiKey,
        Accept: "application/json",
      },
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const rawItems = data?.SearchResult?.SearchResultItems || data?.jobs || data?.results || [];
      if (Array.isArray(rawItems)) {
        const jobs = dedupeJobs(
          rawItems.map((item) => {
            const desc = item?.MatchedObjectDescriptor || item;
            const rawUrl =
              desc?.PositionURI ||
              (Array.isArray(desc?.ApplyURI) ? desc.ApplyURI[0] : desc?.ApplyURI) ||
              desc?.url ||
              "";
            return {
              title: desc?.PositionTitle || desc?.title,
              url: normalizeJobUrl(rawUrl, url),
            };
          }),
          url
        );
        const result = { title: "USAJOBS", jobs, textLength: jobs.length * 40 };
        atsConfirmedResults.add(result);
        return result;
      }
    }
    return null;
  }

  // Freehire REST API (freehire.me, or a self-hosted FREEHIRE_URL).
  if (isFreehireUrl(url)) {
    const base = freehireBaseUrl();
    let apiUrl;
    if (u.pathname.startsWith("/api/")) {
      apiUrl = u.toString();
    } else {
      const params = new URLSearchParams(u.searchParams);
      params.delete("src");
      apiUrl = `${base}/api/v1/jobs${params.toString() ? `?${params}` : ""}`;
    }
    const token = (process.env.FREEHIRE_TOKEN || "").trim();
    const headers = {
      Accept: "application/json",
      "User-Agent": "job-search-control/1.0 (freehire)",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await safeFetch(apiUrl, { ...fetchOpts, headers });
    if (res.status === 401 || res.status === 403) {
      const result = {
        title: "Freehire",
        jobs: [],
        textLength: 0,
        note: token
          ? "Freehire rejected FREEHIRE_TOKEN (401/403) — check the token, or clear it if this API is public"
          : "Freehire requires a token for this endpoint — set FREEHIRE_TOKEN",
      };
      atsConfirmedResults.add(result);
      return result;
    }
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const rawItems = Array.isArray(data) ? data : data?.data || data?.jobs || data?.results || [];
      if (Array.isArray(rawItems)) {
        const jobs = dedupeJobs(
          rawItems.map((j) => {
            const slug = String(j?.public_slug || j?.slug || "").trim();
            return {
              title: j?.title || j?.name,
              url: normalizeJobUrl(
                j?.public_url || (slug ? `${base}/jobs/${encodeURIComponent(slug)}` : "") || j?.url || j?.apply_url || "",
                url
              ),
            };
          }),
          url
        );
        const result = { title: "Freehire", jobs, textLength: jobs.length * 40 };
        if (!jobs.length) result.note = "Freehire returned no jobs for this URL";
        atsConfirmedResults.add(result);
        return result;
      }
    }
    return null;
  }

  if (!pathSeg) return null;

  const leverMatch = u.hostname.match(/^jobs\.((?:eu\.)?lever\.co)$/i);
  if (leverMatch) {
    const res = await safeFetch(
      `https://api.${leverMatch[1].toLowerCase()}/v0/postings/${encodeURIComponent(pathSeg)}?mode=json`,
      fetchOpts
    );
    if (res.ok) {
      const list = await res.json().catch(() => null);
      if (Array.isArray(list)) {
        const jobs = dedupeJobs(
          list.map((j) => ({ title: j.text || j.title, url: normalizeJobUrl(j.hostedUrl || j.applyUrl || "", url) })),
          url
        );
        const result = { title: `${pathSeg} (Lever)`, jobs, textLength: jobs.length * 40 };
        atsConfirmedResults.add(result);
        return result;
      }
    }
    return null;
  }

  if (/^jobs\.ashbyhq\.com$/i.test(u.hostname)) {
    const res = await safeFetch(
      `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(pathSeg)}`,
      fetchOpts
    );
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && Array.isArray(data.jobs)) {
        const jobs = dedupeJobs(
          data.jobs.map((j) => ({ title: j.title, url: normalizeJobUrl(j.jobUrl || j.applyUrl || "", url) })),
          url
        );
        const result = { title: `${pathSeg} (Ashby)`, jobs, textLength: jobs.length * 40 };
        atsConfirmedResults.add(result);
        return result;
      }
    }
    return null;
  }

  return null;
}

export async function tryDirectFetch(url, { allowPrivate = false, lookup = dnsLookup } = {}) {
  const ats = await tryAtsApi(url, { allowPrivate, lookup }).catch((err) => {
    if (/SSRF blocked/i.test(err?.message || "")) throw err;
    return null;
  });
  if (ats) return ats;

  const res = await safeFetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    },
    signal: AbortSignal.timeout(15000),
    allowPrivate,
    lookup,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const finalUrl = res.url || resolvedFetchUrls.get(res) || url;
  if (finalUrl !== url) {
    const redirectedAts = await tryAtsApi(finalUrl, { allowPrivate, lookup }).catch((err) => {
      if (/SSRF blocked/i.test(err?.message || "")) throw err;
      return null;
    });
    if (redirectedAts) return redirectedAts;
  }

  const ct = res.headers.get("content-type") || "";
  const body = await res.text();
  if (ct.includes("application/json")) {
    const data = JSON.parse(body);
    const list = Array.isArray(data) ? data : data?.jobs || data?.postings || data?.results || [];
    const jobs = dedupeJobs(
      list
        .map((j) => ({
          title: j.title || j.text || j.name,
          url: normalizeJobUrl(j.absolute_url || j.hostedUrl || j.applyUrl || j.jobUrl || j.url || "", finalUrl),
        }))
        .filter((j) => j.url),
      finalUrl
    );
    if (!jobs.length) throw new Error("JSON response had no recognizable job items");
    return { title: finalUrl, jobs, textLength: body.length };
  }

  const { title, jobs, visibleText } = extractJobsFromHtml(body, finalUrl);
  if ((BLOCKED_RE.test(visibleText.slice(0, 1200)) || LOGIN_WALL_RE.test(visibleText.slice(0, 1200))) && jobs.length === 0) {
    throw new Error("Blocked by JS/bot challenge or login wall");
  }
  if (jobs.length === 0 && visibleText.length < 250) {
    throw new Error("Page looks JS-rendered or empty");
  }
  return { title, jobs, textLength: visibleText.length };
}

function findOnPath(cmd) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext && !cmd.toLowerCase().endsWith(ext.toLowerCase()) ? `${cmd}${ext}` : cmd);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

function isNativeBinary(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(128);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead >= 4) {
      // ELF: 0x7f 'E' 'L' 'F'
      if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
      // Mach-O (32/64/fat)
      if (
        (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && (buf[3] === 0xce || buf[3] === 0xcf)) ||
        ((buf[0] === 0xce || buf[0] === 0xcf) && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) ||
        (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe)
      ) {
        return true;
      }
      // PE/MZ (Windows .exe)
      if (buf[0] === 0x4d && buf[1] === 0x5a) return true;
    }
    const header = buf.subarray(0, bytesRead).toString("utf8");
    const resolved = fs.realpathSync(filePath);
    if (header.startsWith("#!") && /\b(node|bun)\b/.test(header.split(/\r?\n/, 1)[0])) return false;
    if (/\.(m?js|cjs)$/i.test(resolved)) return false;
    return !header.startsWith("#!");
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function findAgentBrowserCmd({
  globalBin = path.join(process.env.HOME || "", ".bun", "bin", "agent-browser"),
  pathBin = findOnPath("agent-browser"),
  execPath = process.execPath,
} = {}) {
  for (const candidate of [globalBin, pathBin]) {
    if (!candidate) continue;
    try {
      if (!fs.existsSync(candidate)) continue;
    } catch {
      continue;
    }
    if (isNativeBinary(candidate)) {
      return { bin: candidate, prefix: [] };
    }
    return { bin: execPath, prefix: [candidate] };
  }
  return { bin: "agent-browser", prefix: [] };
}

export function findLightpandaBinary({
  pathBin = findOnPath("lightpanda"),
  localBin = path.join(process.env.HOME || "", ".local", "bin", "lightpanda"),
} = {}) {
  for (const candidate of [pathBin, localBin]) {
    if (!candidate) continue;
    try {
      fs.accessSync(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function buildAgentBrowserInvocation({
  engine = process.env.AGENT_BROWSER_ENGINE || "chrome",
  sessionId = "",
  args = [],
  env = process.env,
  findLightpanda = findLightpandaBinary,
} = {}) {
  const normalizedEngine = String(engine || "chrome").trim().toLowerCase() || "chrome";
  const sessionArgs = sessionId ? ["--session", sessionId] : [];
  if (normalizedEngine === "lightpanda") {
    const lpBin = findLightpanda();
    if (!lpBin) {
      throw new Error(LIGHTPANDA_INSTALL_MSG);
    }
    const engineArgs = ["--engine", "lightpanda"];
    return {
      engine: "lightpanda",
      engineArgs,
      env: {
        ...env,
        AGENT_BROWSER_ENGINE: "lightpanda",
        LIGHTPANDA_DISABLE_TELEMETRY: "true",
      },
      fullArgs: [...engineArgs, ...sessionArgs, ...args],
    };
  }
  return {
    engine: normalizedEngine,
    engineArgs: [],
    env: { ...env },
    fullArgs: [...sessionArgs, ...args],
  };
}

async function preflightRedirectTargets(startUrl, { allowPrivate = false, lookup = dnsLookup, maxHops = 5 } = {}) {
  let current = startUrl;
  for (let hop = 0; hop <= maxHops; hop++) {
    await assertSafeUrl(current, { allowPrivate, lookup });
    let res;
    try {
      res = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
        headers: { accept: "text/html,application/xhtml+xml" },
      });
    } catch {
      return; // Network failure here is not an SSRF signal; the browser will report it.
    }
    if (!(res.status >= 300 && res.status < 400)) {
      await res.body?.cancel?.().catch(() => {});
      return;
    }
    const location = res.headers?.get?.("location");
    await res.body?.cancel?.().catch(() => {});
    if (!location) return;
    if (hop >= maxHops) throw new Error(`Too many redirects (>${maxHops})`);
    let next;
    try {
      next = new URL(location, current).toString();
    } catch {
      return;
    }
    await assertSafeUrl(next, { allowPrivate, lookup });
    current = next;
  }
}

export async function tryLocalBrowser(
  url,
  {
    engine = process.env.AGENT_BROWSER_ENGINE || "chrome",
    fallbackChrome = false,
    allowPrivate = false,
    lookup = dnsLookup,
    execFileFn = execFileAsync,
    findLightpanda = findLightpandaBinary,
  } = {}
) {
  await assertSafeUrl(url, { allowPrivate, lookup });
  await preflightRedirectTargets(url, { allowPrivate, lookup });

  const { bin, prefix } = findAgentBrowserCmd();
  const sessionId = `job_scraper_${process.pid}_${randomUUID().slice(0, 8)}`;

  let launchCfg;
  try {
    launchCfg = buildAgentBrowserInvocation({ engine, sessionId, findLightpanda });
  } catch (err) {
    if (String(engine).toLowerCase() === "lightpanda" && fallbackChrome) {
      launchCfg = buildAgentBrowserInvocation({ engine: "chrome", sessionId, findLightpanda });
    } else {
      throw err;
    }
  }

  const runAb = async (args) => {
    const { stdout } = await execFileFn(bin, [...prefix, ...launchCfg.fullArgs, ...args], {
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
      env: launchCfg.env,
    });
    return stdout.trim();
  };

  try {
    await runAb(["open", url]);
    await runAb(["wait", "2500"]).catch(() => {});
    const rawEval = await runAb([
      "eval",
      "JSON.stringify({ title: document.title, finalUrl: window.location.href, text: (document.body?.innerText || '').trim().slice(0, 2000), textLen: (document.body?.innerText || '').trim().length, links: [...document.querySelectorAll('a[href]')].slice(0, 3000).map(a => ({ title: (a.innerText || a.textContent || '').trim(), url: a.href })) })",
    ]);
    let parsed = null;
    try {
      const first = JSON.parse(rawEval);
      parsed = typeof first === "string" ? JSON.parse(first) : first;
    } catch {
      const m = rawEval.match(/\{[\s\S]*\}/);
      if (m) parsed = JSON.parse(m[0]);
    }
    if (!parsed) throw new Error("Could not parse browser output");
    const effectiveUrl = parsed.finalUrl || url;
    if (effectiveUrl !== url) {
      await assertSafeUrl(effectiveUrl, { allowPrivate, lookup });
    }
    const jobs = dedupeJobs(
      (parsed.links || [])
        .map((l) => ({ title: l.title, url: normalizeJobUrl(l.url, effectiveUrl) }))
        .filter((l) => l.url && l.title && (isJobLink(l.url) || JOB_TITLE_RE.test(l.title))),
      effectiveUrl
    );
    const cleanText = sanitizeUntrustedText(parsed.text || "");
    if ((BLOCKED_RE.test(cleanText) || LOGIN_WALL_RE.test(cleanText)) && jobs.length === 0) {
      throw new Error("Browser blocked by JS/bot challenge or login wall");
    }
    if (jobs.length === 0 && (parsed.textLen || 0) < 250) {
      throw new Error("Browser returned empty or blocked page");
    }
    return {
      title: sanitizeUntrustedText(parsed.title || "") || effectiveUrl,
      jobs,
      textLength: parsed.textLen || 0,
    };
  } finally {
    await runAb(["close"]).catch(() => {});
  }
}

/**
 * Scrape jobs from any URL using a 3-tier strategy:
 * 1. Direct fetch (no Firecrawl)
 * 2. Local browser via agent-browser (if direct fails)
 * 3. Firecrawl markdown scrape (last resort fallback)
 */
export async function scrapeJobsFromUrl(
  url,
  {
    useBrowser = true,
    useFirecrawl = true,
    engine = process.env.AGENT_BROWSER_ENGINE || "chrome",
    fallbackChrome = false,
    allowPrivate = false,
  } = {}
) {
  let validUrl;
  try {
    validUrl = await assertSafeUrl(url, { allowPrivate });
  } catch (err) {
    return { ok: false, method: null, attempts: [], url, title: "", jobs: [], error: err.message };
  }

  const attempts = [];

  // Tier 1: Direct fetch (without Firecrawl)
  try {
    const r = await tryDirectFetch(validUrl, { allowPrivate });
    if (r.note && r.jobs.length === 0) {
      attempts.push({ method: "direct", ok: false, jobs: 0, note: r.note, error: r.note });
      return { ok: false, method: "direct", attempts, url: validUrl, title: r.title, jobs: [], note: r.note, error: r.note };
    }
    attempts.push({ method: "direct", ok: true, jobs: r.jobs.length });
    if (r.jobs.length > 0 || atsConfirmedResults.has(r) || (!useBrowser && !useFirecrawl)) {
      return {
        ok: true,
        method: "direct",
        attempts,
        url: validUrl,
        title: sanitizeUntrustedText(r.title || "") || validUrl,
        jobs: r.jobs,
        error: null,
      };
    }
    attempts[attempts.length - 1].note = "No job links found directly; trying fallback";
  } catch (err) {
    attempts.push({ method: "direct", ok: false, error: err.message });
  }

  // Tier 2: Local browser (agent-browser)
  if (useBrowser) {
    try {
      await assertSafeUrl(validUrl, { allowPrivate });
      const r = await tryLocalBrowser(validUrl, { engine, fallbackChrome: false, allowPrivate });
      attempts.push({ method: "browser", ok: true, jobs: r.jobs.length });
      if (r.jobs.length > 0 || !useFirecrawl) {
        return { ok: true, method: "browser", attempts, url: validUrl, title: r.title, jobs: r.jobs, error: null };
      }
      attempts[attempts.length - 1].note = "No job links found in browser; trying Firecrawl";
    } catch (err) {
      attempts.push({ method: "browser", ok: false, error: err.message });
      if (String(engine).toLowerCase() === "lightpanda" && fallbackChrome) {
        try {
          await assertSafeUrl(validUrl, { allowPrivate });
          const r = await tryLocalBrowser(validUrl, { engine: "chrome", fallbackChrome: false, allowPrivate });
          attempts.push({ method: "browser", engine: "chrome", ok: true, jobs: r.jobs.length });
          if (r.jobs.length > 0 || !useFirecrawl) {
            return { ok: true, method: "browser", attempts, url: validUrl, title: r.title, jobs: r.jobs, error: null };
          }
          attempts[attempts.length - 1].note = "No job links found in browser; trying Firecrawl";
        } catch (chromeErr) {
          attempts.push({ method: "browser", engine: "chrome", ok: false, error: chromeErr.message });
        }
      }
    }
  }

  // Tier 3: Firecrawl fallback
  if (useFirecrawl) {
    try {
      await assertSafeUrl(validUrl, { allowPrivate });
      if (!isFirecrawlConfigured()) {
        attempts.push({ method: "firecrawl", ok: false, error: "Firecrawl is not configured (choose local/cloud/auto in Providers → Firecrawl Setup)" });
      } else {
        const fc = await scrapeMarkdown(validUrl, { timeoutMs: 25000, retries: 1 });
        if (fc.ok) {
          const md = fc.markdown || "";
          const jobs = extractJobsFromMarkdown(md, validUrl);
          const cleanMd = sanitizeUntrustedText(md).replace(/\s+/g, " ").trim();
          if (jobs.length === 0 && (BLOCKED_RE.test(cleanMd) || LOGIN_WALL_RE.test(cleanMd))) {
            attempts.push({ method: "firecrawl", ok: false, error: "Blocked by JS/bot challenge or login wall" });
          } else if (jobs.length === 0 && cleanMd.length < 250) {
            attempts.push({ method: "firecrawl", ok: false, error: "Page looks JS-rendered or empty" });
          } else {
            attempts.push({ method: "firecrawl", ok: true, jobs: jobs.length });
            return {
              ok: true,
              method: "firecrawl",
              attempts,
              url: validUrl,
              title: sanitizeUntrustedText(fc.metadata?.title || "") || validUrl,
              jobs,
              error: null,
            };
          }
        } else {
          attempts.push({ method: "firecrawl", ok: false, error: fc.error });
        }
      }
    } catch (err) {
      attempts.push({ method: "firecrawl", ok: false, error: err.message });
    }
  }

  return {
    ok: false,
    method: null,
    attempts,
    url: validUrl,
    title: "",
    jobs: [],
    error: attempts.map((a) => `${a.method}: ${a.error || a.note || "failed"}`).join(" · "),
  };
}
