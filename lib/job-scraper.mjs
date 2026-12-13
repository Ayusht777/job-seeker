import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isFirecrawlConfigured, scrapeMarkdown } from "./firecrawl.mjs";

const execFileAsync = promisify(execFile);

const JOB_LINK_RE = /\/(jobs?|careers?|positions?|openings?|apply|role|posting|requisition)\b|greenhouse\.io|lever\.co|ashbyhq\.com|workday|smartrecruiters|bamboohr|jobvite|icims|recruitee|workable/i;
const BARE_INDEX_PATH_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:jobs?|careers?|positions?|openings?|apply|roles?|postings?|requisitions?)\/?$/i;
const ATS_HOST_RE = /greenhouse\.io|lever\.co|ashbyhq\.com|workday|smartrecruiters|bamboohr|jobvite|icims|recruitee|workable/i;
const JOB_TITLE_RE = /\b(engineer|developer|architect|manager|director|vp|vice president|coordinator|recruiter|consultant|product|operations|analyst|designer|intern|lead|specialist|scientist|strategist|associate|executive|counsel|administrator|devops|sre)\b/i;
const NAV_NOISE_RE = /^(sign in|log in|login|register|sign up|privacy( policy)?|terms( of (use|service))?|cookies?|about( us)?|home|careers?(\s+(home|faq|page))?|faq|frequently asked questions|back to (jobs|careers)|(?:view|see|browse|show|search|find|explore) all(?: open)?(?: jobs?| careers?| positions?| roles?| openings?)?(?:\s*\(\d+\))?|(?:browse|search|find|explore)(?: open)? (?:jobs?|careers?|positions?|roles?|openings?)(?:\s*\(\d+\))?|all(?: open)? (?:jobs|positions|roles|openings)(?:\s*\(\d+\))?|(?:auto[- ]?)?apply(?: now| today| here| to jobs(?:\s+with\s+ai)?)?|easy apply|quick apply|learn more|read more|skip to content|join (?:our|the) (?:team|talent (?:network|pool)))(?:\s*[→›»]+)?$/i;
const BLOCKED_RE = /\b(enable javascript|just a moment|checking your browser|access denied|captcha|verify you are human|cloudflare)\b/i;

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

export function decodeHtmlEntities(str = "") {
  return String(str)
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (orig, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : orig;
    })
    .replace(/&#x([0-9a-f]+);/gi, (orig, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : orig;
    });
}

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
    const title = decodeHtmlEntities(item.title || item.url).replace(/\s+/g, " ").trim().slice(0, 140);
    if (!title || NAV_NOISE_RE.test(title)) continue;
    if (seen.has(cleanUrl)) continue;
    seen.add(cleanUrl);
    out.push({ title, url: item.url });
  }
  return out;
}

export function extractJobsFromHtml(html, baseUrl) {
  const jobs = [];
  // 1. JSON-LD JobPosting blocks
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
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
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = normalizeJobUrl(decodeHtmlEntities(m[1]), baseUrl);
    if (!url) continue;
    const text = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (!text || text.length < 3) continue;
    if (isJobLink(url) || JOB_TITLE_RE.test(text)) {
      jobs.push({ title: text, url });
    }
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : baseUrl;
  const visibleText = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();

  return { title, jobs: dedupeJobs(jobs, baseUrl), visibleText };
}

export function extractJobsFromMarkdown(md, baseUrl) {
  const jobs = [];
  for (const m of md.matchAll(/\[([^\]]{3,140})\]\(([^\s)]+)\)/g)) {
    const url = normalizeJobUrl(m[2], baseUrl);
    if (!url) continue;
    const text = decodeHtmlEntities(m[1]).replace(/\s+/g, " ").trim();
    if (isJobLink(url) || JOB_TITLE_RE.test(text)) {
      jobs.push({ title: text, url });
    }
  }
  return dedupeJobs(jobs, baseUrl);
}

export async function tryAtsApi(url) {
  const u = new URL(url);
  const pathSeg = u.pathname.split("/").filter(Boolean)[0] || "";

  if (/^(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io$/i.test(u.hostname)) {
    let ghSeg = pathSeg;
    if (!ghSeg || ghSeg.toLowerCase() === "embed") {
      ghSeg = u.searchParams.get("for")?.trim() || "";
    }
    if (!ghSeg || ghSeg.toLowerCase() === "embed") return null;
    const res = await fetch(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(ghSeg)}/jobs`, {
      signal: AbortSignal.timeout(30000),
    });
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

  if (!pathSeg) return null;

  const leverMatch = u.hostname.match(/^jobs\.((?:eu\.)?lever\.co)$/i);
  if (leverMatch) {
    const res = await fetch(`https://api.${leverMatch[1].toLowerCase()}/v0/postings/${encodeURIComponent(pathSeg)}?mode=json`, {
      signal: AbortSignal.timeout(30000),
    });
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
    const res = await fetch(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(pathSeg)}`, {
      signal: AbortSignal.timeout(30000),
    });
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

export async function tryDirectFetch(url) {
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

  const finalUrl = res.url || url;
  if (finalUrl !== url) {
    const redirectedAts = await tryAtsApi(finalUrl).catch(() => null);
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
  if (BLOCKED_RE.test(visibleText.slice(0, 1200)) && jobs.length === 0) {
    throw new Error("Blocked by JS/bot challenge");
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

async function tryLocalBrowser(url) {
  const { bin, prefix } = findAgentBrowserCmd();
  const sessionId = `job_scraper_${process.pid}_${randomUUID().slice(0, 8)}`;
  const sessionArgs = ["--session", sessionId];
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
    const jobs = dedupeJobs(
      (parsed.links || [])
        .map((l) => ({ title: l.title, url: normalizeJobUrl(l.url, effectiveUrl) }))
        .filter((l) => l.url && l.title && (isJobLink(l.url) || JOB_TITLE_RE.test(l.title))),
      effectiveUrl
    );
    if (BLOCKED_RE.test(parsed.text || "") && jobs.length === 0) {
      throw new Error("Browser blocked by JS/bot challenge");
    }
    if (jobs.length === 0 && (parsed.textLen || 0) < 250) {
      throw new Error("Browser returned empty or blocked page");
    }
    return { title: parsed.title || effectiveUrl, jobs, textLength: parsed.textLen || 0 };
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
    if (r.jobs.length > 0 || atsConfirmedResults.has(r) || (!useBrowser && !useFirecrawl)) {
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
