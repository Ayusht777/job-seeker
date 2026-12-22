// Fast two-stage job filter: instant local heuristic pre-filter across thousands of pending
// jobs followed by a single zero-tool AI shortlist pass. Never auto-applies; hands the
// curated shortlist to the user to review and apply manually or with Fill form.
import fs from "node:fs";
import path from "node:path";

import { readOptional } from "../lib/utils.mjs";

export const INDIA_LOCATION_RE = /\b(?:india|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|ncr|gurgaon|gurugram|noida|chennai)\b/i;
export const REMOTE_LOCATION_RE = /\b(?:remote|anywhere|worldwide|distributed)\b/i;
export const GEO_LOCKED_RE = /\b(us|usa|u\.s\.|u\.s\.a\.|united states|north america|americas|latam|canada|uk|u\.k\.|united kingdom|england|london|eu|europe|emea|dach|nordics|anz|australia|sydney|melbourne|germany|berlin|munich|france|paris|spain|madrid|barcelona|netherlands|amsterdam|ireland|dublin|poland|portugal|italy|sweden|denmark|norway|finland|switzerland|zurich|austria|belgium|singapore|japan|tokyo|korea|china|brazil|mexico|argentina|colombia|israel|tel aviv|uae|dubai|south africa|new zealand|est|pst|cst|mst|cet|cest|bst|aest|us timezones?)\b/i;

function isWordChar(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9");
}

export function containsWordToken(text, token) {
  if (!token || token.length > text.length) return false;
  let start = 0;
  while (start <= text.length - token.length) {
    const idx = text.indexOf(token, start);
    if (idx < 0) return false;
    const end = idx + token.length;
    const beforeOk = idx === 0 || !isWordChar(text[idx - 1]);
    const afterOk = end >= text.length || !isWordChar(text[end]);
    if (beforeOk && afterOk) return true;
    start = idx + 1;
  }
  return false;
}

const EXCLUDE_TITLE_RE = /\b(?:staff|principal|distinguished|director|vice president|vp\b|chief\b|head of|engineering manager|product manager|project manager|program manager|account executive|sales|recruiter|talent|counsel|legal|attorney|payroll|accounting|finance manager|nurse|physician|ios\b|android\b|flutter|swift\b|embedded|firmware|silicon|fpga|asic|hardware engineer|mechanical|civil engineer|marketing|brand|ux designer|graphic designer)\b/i;

const ROLE_SIGNALS = [
  [/\b(?:golang|go\s+engineer|go\s+developer|backend|back-end|back end|distributed systems|microservices)\b/i, 28],
  [/\b(?:ai\s+agent|agentic|llm|ai\s+engineer|ai\s+infrastructure|mcp|ml\s+engineer|genai|generative ai)\b/i, 26],
  [/\b(?:python|fastapi|software engineer|software developer|sde|platform engineer|systems engineer|api engineer)\b/i, 20],
  [/\b(?:full[- ]stack|node\.?js|typescript|react|devops|cloud|kubernetes|infrastructure)\b/i, 12],
  [/\b(?:intern|junior|associate|i\b|ii\b|early career|entry)\b/i, 8],
];

function extractYamlSection(txt, key) {
  const m = String(txt || "").match(new RegExp(`^${key}:\\s*([\\s\\S]*?)(?=^\\S|\\Z)`, "m"));
  return m ? m[0].trim() : "";
}

export function buildCandidateSummary(rootDir) {
  const brief = (readOptional(path.join(rootDir, "career-ops", "modes", "_brief.md")) || "").trim();
  const profileYml = readOptional(path.join(rootDir, "career-ops", "config", "profile.yml")) || "";
  const baseResume = (readOptional(path.join(rootDir, "local-data", "base-resume", "base-resume.txt")) || "").trim();
  const factsRaw = readOptional(path.join(rootDir, "control-center", "profile", "facts.json")) || "";

  let factsText = "";
  const skillTokens = new Set();
  try {
    const parsed = JSON.parse(factsRaw);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.facts) ? parsed.facts : []);
    const skills = list.filter((f) => f.type === "skill").map((f) => f.title).filter(Boolean);
    const other = list.filter((f) => f.type !== "skill").slice(0, 8).map((f) => `${f.type}: ${f.title || ""}${f.detail ? " — " + f.detail : ""}`);
    for (const s of skills) skillTokens.add(String(s).toLowerCase());
    if (skills.length) factsText += `Confirmed skills: ${skills.slice(0, 35).join(", ")}\n`;
    if (other.length) factsText += `Confirmed highlights:\n${other.join("\n")}\n`;
  } catch {}

  const yoeMatch = profileYml.match(/years_of_experience:\s*([0-9.]+)/);
  const years = yoeMatch ? Number(yoeMatch[1]) : null;
  const preferIndia = /\bindia\b/i.test(profileYml) || /\bindia\b/i.test(baseResume);
  const isEarlyCareer = years != null ? years <= 3.5 : !/\b(?:8\+|10\+|staff|principal)\b/i.test(baseResume);

  const parts = [];
  if (brief) {
    parts.push(brief.replace(/<!--[\s\S]*?-->/g, "").trim());
  } else {
    const targetRoles = extractYamlSection(profileYml, "target_roles");
    const narrative = extractYamlSection(profileYml, "narrative");
    const loc = extractYamlSection(profileYml, "location");
    if (targetRoles) parts.push(targetRoles);
    if (narrative) parts.push(narrative);
    if (loc) parts.push(loc);
  }
  if (factsText) parts.push(factsText.trim());
  if (!brief && baseResume) parts.push("Base resume excerpt:\n" + baseResume.slice(0, 1400));

  const summary = parts.join("\n\n").slice(0, 2600);
  return { summary, preferIndia, isEarlyCareer, years, skillTokens };
}

export function preFilterPipelineJobs(items, candidate, { limit = 55 } = {}) {
  const now = Date.now();
  const scored = [];
  let excluded = 0;

  for (const item of items || []) {
    const role = String(item.role || "");
    const company = String(item.company || "");
    const loc = String(item.location || "");
    if (!role || !item.url) continue;
    if (EXCLUDE_TITLE_RE.test(role)) { excluded++; continue; }

    let score = 0;
    for (const [re, pts] of ROLE_SIGNALS) {
      if (re.test(role)) score += pts;
    }
    if (candidate?.skillTokens?.size) {
      const low = role.toLowerCase();
      for (const tok of candidate.skillTokens) {
        if (tok.length >= 2 && containsWordToken(low, tok)) { score += 10; break; }
      }
    }
    const isIndia = item.region === "india" || INDIA_LOCATION_RE.test(loc);
    const isGeoLocked = GEO_LOCKED_RE.test(loc) && !INDIA_LOCATION_RE.test(loc);
    const isGlobalRemote = !isGeoLocked && (item.region === "remote" || REMOTE_LOCATION_RE.test(loc));
    const effectiveRegion = isGeoLocked ? "abroad" : item.region;
    if (candidate?.preferIndia) {
      if (isIndia) score += 26;
      else if (isGlobalRemote) score += 18;
      else score -= 6;
    } else if (isGlobalRemote) {
      score += 12;
    }

    if (candidate?.isEarlyCareer && /\b(?:senior|sr\.?|lead|iii|3)\b/i.test(role)) {
      score -= 30;
    }

    if (item.posted) {
      const days = (now - Date.parse(item.posted)) / 864e5;
      if (Number.isFinite(days)) {
        if (days <= 7) score += 12;
        else if (days <= 21) score += 6;
        else if (days > 45) score -= 6;
      }
    }

    if (score >= 12) scored.push({ ...item, company, role, region: effectiveRegion, preScore: score });
    else excluded++;
  }

  scored.sort((a, b) => (b.preScore - a.preScore) || String(b.posted || "").localeCompare(String(a.posted || "")));
  const unique = [];
  const seenRole = new Set();
  for (const row of scored) {
    const k = `${row.company.toLowerCase()}|${row.role.toLowerCase()}`;
    if (seenRole.has(k)) continue;
    seenRole.add(k);
    unique.push(row);
    if (unique.length >= limit) break;
  }
  return {
    total: (items || []).length,
    excluded,
    matchedCount: scored.length,
    candidates: unique,
  };
}

export function buildFilterPrompt(candidateSummary, candidates) {
  const lines = candidates.map((c, idx) => {
    const base = `${idx} | ${c.company} | ${c.role} | ${c.location || c.region || "unspecified"} | ${c.posted || "recent"}`;
    const yrs = Number.isFinite(c.minYearsRequired) && c.minYearsRequired > 0 ? ` | min_yrs: ${c.minYearsRequired}` : "";
    const jd = typeof c.jdExcerpt === "string" ? c.jdExcerpt.replace(/\s+/g, " ").trim() : "";
    return jd ? `${base}${yrs} | JD: ${jd.slice(0, 900)}` : `${base}${yrs}`;
  }).join("\n");

  return `Do NOT call any tools, read files, or run shell commands. Respond immediately in a single JSON message using ONLY the candidate profile and job list below.

Task: Select the best 10 to 20 jobs that genuinely suit this candidate's tech stack, experience level, and location/work eligibility. Reject mismatches in seniority (e.g. heavy Staff/Lead roles if early career) or unrelated tech stacks. Do not invent candidate skills.

Return ONLY a valid JSON array sorted by best fit first:
[{"i": 0, "fit": 92, "verdict": "Strong fit", "reason": "Matches Go microservices + India/Remote eligibility"}]

Verdict must be "Strong fit" (>=80) or "Good fit" (65-79). Keep "reason" concise (8-18 words).

=== CANDIDATE PROFILE ===
${candidateSummary}

=== PRE-FILTERED CANDIDATE JOBS (index | company | role | location | posted | JD excerpt) ===
${lines}`;
}

export function parseFilterResponse(rawText, candidates) {
  const txt = String(rawText || "").trim();
  const blockMatch = txt.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  const candidateJson = blockMatch ? blockMatch[1].trim() : txt;
  const start = candidateJson.indexOf("[");
  const end = candidateJson.lastIndexOf("]");
  if (start < 0 || end <= start) return [];

  let parsed;
  try {
    parsed = JSON.parse(candidateJson.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seen = new Set();
  const out = [];
  for (const row of parsed) {
    const idx = Number(row?.i ?? row?.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length) continue;
    const base = candidates[idx];
    if (!base?.url || seen.has(base.url)) continue;
    seen.add(base.url);
    const fitRaw = Number(row?.fit ?? row?.score ?? 75);
    const fit = Math.max(0, Math.min(100, Math.round(Number.isFinite(fitRaw) ? fitRaw : 75)));
    out.push({
      company: base.company,
      role: base.role,
      url: base.url,
      location: base.location || "",
      posted: base.posted || "",
      region: base.region || "abroad",
      fit,
      verdict: String(row?.verdict || (fit >= 80 ? "Strong fit" : "Good fit")).slice(0, 32),
      reason: String(row?.reason || "Matches your target role and background").slice(0, 220),
    });
  }
  out.sort((a, b) => b.fit - a.fit);
  return out;
}

// Merge results from several parallel AI shards (each parsed against its own
// candidate slice), keeping the highest-scored row per URL.
export function mergeShortlistResults(chunks, candidates) {
  const allowed = Array.isArray(candidates) && candidates.length
    ? new Set(candidates.map((c) => c?.url).filter(Boolean))
    : null;
  const seen = new Set();
  const out = [];
  for (const chunk of chunks || []) {
    for (const item of chunk || []) {
      const url = item?.url;
      if (!url || seen.has(url)) continue;
      if (allowed && !allowed.has(url)) continue;
      seen.add(url);
      const fitRaw = Number(item.fit);
      const fit = Math.max(0, Math.min(100, Math.round(Number.isFinite(fitRaw) ? fitRaw : 75)));
      out.push({
        company: String(item.company || ""),
        role: String(item.role || ""),
        url,
        location: String(item.location || ""),
        posted: String(item.posted || ""),
        region: item.region || "abroad",
        fit,
        verdict: String(item.verdict || (fit >= 80 ? "Strong fit" : "Good fit")).slice(0, 32),
        reason: String(item.reason || "Matches your target role and background").slice(0, 220),
      });
    }
  }
  out.sort((a, b) => b.fit - a.fit);
  return out;
}
