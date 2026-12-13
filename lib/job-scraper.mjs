import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isFirecrawlConfigured, scrapeMarkdown } from "./firecrawl.mjs";

const execFileAsync = promisify(execFile);

const JOB_LINK_RE = /\/(jobs?|careers?|positions?|openings?|apply|role|posting|requisition)\b|greenhouse\.io|lever\.co|ashbyhq\.com|workday|smartrecruiters|bamboohr|jobvite|icims|recruitee|workable/i;
const NAV_NOISE_RE = /^(sign in|log in|login|register|sign up|privacy( policy)?|terms( of (use|service))?|cookies?|about( us)?|home|careers? home|back to (jobs|careers)|view all( jobs)?|learn more|skip to content)$/i;
const BLOCKED_RE = /\b(enable javascript|just a moment|checking your browser|access denied|captcha|verify you are human|cloudflare)\b/i;

function normalizeJobUrl(rawHref, baseUrl) {
  try {
    const u = new URL(rawHref, baseUrl);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function dedupeJobs(items, baseUrl = "") {
  const seen = new Set();
  const normBase = baseUrl.replace(/\/+$/, "");
  const out = [];
  for (const item of items) {
    if (!item?.url) continue;
    const cleanUrl = item.url.replace(/\/+$/, "");
    if (normBase && cleanUrl === normBase) continue;
    const title = (item.title || item.url).replace(/\s+/g, " ").trim().slice(0, 140);
    if (!title || NAV_NOISE_RE.test(title)) continue;
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push({ title, url: item.url });
  }
  return out;
}

function extractJobsFromHtml(html, baseUrl) {
  const jobs = [];
  // 1. JSON-LD JobPosting blocks
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const list = Array.isArray(parsed) ? parsed : parsed?.["@graph"] || [parsed];
      for (const entry of list) {
        if (entry?.["@type"] === "JobPosting") {
          const url = normalizeJobUrl(entry.url || entry.sameAs || baseUrl, baseUrl);
          if (url) jobs.push({ title: entry.title || entry.name || "Job Posting", url });
        }
      }
    } catch {}
  }

  // 2. Anchor links matching job/ATS patterns
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = normalizeJobUrl(m[1], baseUrl);
    if (!url) continue;
    const text = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!text || text.length < 3) continue;
    if (JOB_LINK_RE.test(url) || /\b(engineer|developer|architect|manager|analyst|designer|intern|lead|specialist|scientist|devops|sre)\b/i.test(text)) {
      jobs.push({ title: text, url });
    }
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : baseUrl;
  const visibleText = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return { title, jobs: dedupeJobs(jobs, baseUrl), visibleText };
}

function extractJobsFromMarkdown(md, baseUrl) {
  const jobs = [];
  for (const m of md.matchAll(/\[([^\]]{3,140})\]\((https?:\/\/[^\s)]+|\/[^\s)]+)\)/g)) {
    const url = normalizeJobUrl(m[2], baseUrl);
    if (!url) continue;
    const text = m[1].replace(/\s+/g, " ").trim();
    if (JOB_LINK_RE.test(url) || /\b(engineer|developer|architect|manager|analyst|designer|intern|lead|specialist|scientist|devops|sre)\b/i.test(text)) {
      jobs.push({ title: text, url });
    }
  }
  return dedupeJobs(jobs, baseUrl);
}

async function tryAtsApi(url) {
  const u = new URL(url);
  const seg = u.pathname.split("/").filter(Boolean)[0];
  if (!seg) return null;

  if (/^(boards|job-boards)\.greenhouse\.io$/i.test(u.hostname)) {
    const res = await fetch(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(seg)}/jobs`, { signal: AbortSignal.timeout(12000) });
    if (res.ok) {
      const data = await res.json();
      const jobs = dedupeJobs((data?.jobs || []).map((j) => ({ title: j.title, url: normalizeJobUrl(j.absolute_url || "", url) })), url);
      if (jobs.length) return { title: `${seg} (Greenhouse)`, jobs, textLength: jobs.length * 40 };
    }
  }

  if (/^jobs\.lever\.co$/i.test(u.hostname)) {
    const res = await fetch(`https://api.lever.co/v0/postings/${encodeURIComponent(seg)}?mode=json`, { signal: AbortSignal.timeout(12000) });
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list)) {
        const jobs = dedupeJobs(list.map((j) => ({ title: j.text || j.title, url: normalizeJobUrl(j.hostedUrl || j.applyUrl || "", url) })), url);
        if (jobs.length) return { title: `${seg} (Lever)`, jobs, textLength: jobs.length * 40 };
      }
    }
  }

  if (/^jobs\.ashbyhq\.com$/i.test(u.hostname)) {
    const res = await fetch(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(seg)}`, { signal: AbortSignal.timeout(12000) });
    if (res.ok) {
      const data = await res.json();
      const jobs = dedupeJobs((data?.jobs || []).map((j) => ({ title: j.title, url: normalizeJobUrl(j.jobUrl || j.applyUrl || "", url) })), url);
      if (jobs.length) return { title: `${seg} (Ashby)`, jobs, textLength: jobs.length * 40 };
    }
  }

  return null;
}

async function tryDirectFetch(url) {
  const ats = await tryAtsApi(url).catch(() => null);
  if (ats) return ats;

  const res = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ct = res.headers.get("content-type") || "";
  const body = await res.text();
  if (ct.includes("application/json")) {
    const data = JSON.parse(body);
    const list = Array.isArray(data) ? data : data?.jobs || data?.postings || data?.results || [];
    const jobs = dedupeJobs(
      list
        .map((j) => ({ title: j.title || j.text || j.name, url: normalizeJobUrl(j.absolute_url || j.hostedUrl || j.applyUrl || j.jobUrl || j.url || "", url) }))
        .filter((j) => j.url),
      url
    );
    if (!jobs.length) throw new Error("JSON response had no recognizable job items");
    return { title: url, jobs, textLength: body.length };
  }

  const { title, jobs, visibleText } = extractJobsFromHtml(body, url);
  if (BLOCKED_RE.test(visibleText.slice(0, 1200)) && jobs.length === 0) {
    throw new Error("Blocked by JS/bot challenge");
  }
  if (jobs.length === 0 && visibleText.length < 250) {
    throw new Error("Page looks JS-rendered or empty");
  }
  return { title, jobs, textLength: visibleText.length };
}

function findAgentBrowserCmd() {
  const bunBin = process.execPath;
  const globalJs = path.join(process.env.HOME || "", ".bun", "bin", "agent-browser");
  if (fs.existsSync(globalJs)) return { bin: bunBin, prefix: [globalJs] };
  return { bin: "agent-browser", prefix: [] };
}

async function tryLocalBrowser(url) {
  const { bin, prefix } = findAgentBrowserCmd();
  const sessionArgs = ["--session-name", "job-search-scraper"];
  const runAb = async (args) => {
    const { stdout } = await execFileAsync(bin, [...prefix, ...sessionArgs, ...args], {
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.trim();
  };

  try {
    await runAb(["open", url]);
    await runAb(["wait", "2500"]).catch(() => {});
    const rawEval = await runAb([
      "eval",
      "JSON.stringify({ title: document.title, textLen: (document.body?.innerText || '').trim().length, links: [...document.querySelectorAll('a[href]')].slice(0, 300).map(a => ({ title: (a.innerText || a.textContent || '').trim(), url: a.href })) })",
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
    const jobs = dedupeJobs(
      (parsed.links || []).filter((l) => l.url && l.title && (JOB_LINK_RE.test(l.url) || /\b(engineer|developer|architect|manager|analyst|designer|intern|lead|specialist|scientist|devops|sre)\b/i.test(l.title))),
      url
    );
    if (jobs.length === 0 && (parsed.textLen || 0) < 250) {
      throw new Error("Browser returned empty or blocked page");
    }
    return { title: parsed.title || url, jobs, textLength: parsed.textLen || 0 };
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
export async function scrapeJobsFromUrl(url, { useBrowser = true, useFirecrawl = true } = {}) {
  let validUrl;
  try {
    const u = new URL(String(url || "").trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error("Only http(s) URLs are supported");
    validUrl = u.toString();
  } catch (err) {
    return { ok: false, method: null, attempts: [], url, title: "", jobs: [], error: err.message };
  }

  const attempts = [];

  // Tier 1: Direct fetch (without Firecrawl)
  try {
    const r = await tryDirectFetch(validUrl);
    attempts.push({ method: "direct", ok: true, jobs: r.jobs.length });
    if (r.jobs.length > 0 || (!useBrowser && !useFirecrawl)) {
      return { ok: true, method: "direct", attempts, url: validUrl, title: r.title, jobs: r.jobs, error: null };
    }
    attempts[attempts.length - 1].note = "No job links found directly; trying fallback";
  } catch (err) {
    attempts.push({ method: "direct", ok: false, error: err.message });
  }

  // Tier 2: Local browser (agent-browser)
  if (useBrowser) {
    try {
      const r = await tryLocalBrowser(validUrl);
      attempts.push({ method: "browser", ok: true, jobs: r.jobs.length });
      if (r.jobs.length > 0 || !useFirecrawl) {
        return { ok: true, method: "browser", attempts, url: validUrl, title: r.title, jobs: r.jobs, error: null };
      }
      attempts[attempts.length - 1].note = "No job links found in browser; trying Firecrawl";
    } catch (err) {
      attempts.push({ method: "browser", ok: false, error: err.message });
    }
  }

  // Tier 3: Firecrawl fallback
  if (useFirecrawl) {
    if (!isFirecrawlConfigured()) {
      attempts.push({ method: "firecrawl", ok: false, error: "FIRECRAWL_API_KEY is not configured" });
    } else {
      const fc = await scrapeMarkdown(validUrl, { timeoutMs: 25000, retries: 1 });
      if (fc.ok) {
        const jobs = extractJobsFromMarkdown(fc.markdown || "", validUrl);
        attempts.push({ method: "firecrawl", ok: true, jobs: jobs.length });
        return {
          ok: true,
          method: "firecrawl",
          attempts,
          url: validUrl,
          title: fc.metadata?.title || validUrl,
          jobs,
          error: null,
        };
      }
      attempts.push({ method: "firecrawl", ok: false, error: fc.error });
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
