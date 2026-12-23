#!/usr/bin/env node
// Job Search Control Center — local dashboard for ai-job-search + career-ops.
// Zero dependencies. Binds to 127.0.0.1 only. Runs only allowlisted actions.
import { spawn, execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createProfileStore } from "./profile-sync.mjs";
import { usageReport } from "./usage.mjs";
import { gatherInputs, systemPrompt as cvSystemPrompt, firstMessage as cvFirstMessage, extractLatex, extractHtml, compileAndCheck } from "./cv-build.mjs";
import { buildCandidateSummary, preFilterPipelineJobs, buildFilterPrompt, parseFilterResponse, mergeShortlistResults, GEO_LOCKED_RE } from "./fast-filter.mjs";
import { scrapeJobsFromUrl, scrapeSingleJob } from "../lib/job-scraper.mjs";
import {
  ENV_PATH,
  ensureFirecrawlLocalRunning,
  findFirecrawlLocalBin,
  getFirecrawlConfig,
  getFirecrawlStatus,
  isLoopbackHost,
  loadEnvFile,
  saveFirecrawlEnv,
  stopFirecrawlLocal,
  testFirecrawlConnection,
  writeEnvFile,
} from "../lib/firecrawl.mjs";
import { atomicWrite, cleanText, execCmd, onPath, readOptional } from "../lib/utils.mjs";
import {
  BASE_RESUME_DIR,
  APPS_DIR,
  initDb,
  getActiveBaseResume,
  saveBaseResume,
  upsertApplication,
  listApplications,
  getApplication,
  updateApplicationStatus,
  restoreApplicationState,
  slugify,
  attachResumeVersion,
  getResumeVersionFile,
  getBaseResumeFile,
  syncFromFiles,
  getTrackingSummary,
  getSetting,
  setSetting,
  getAllSettings,
  normUrl,
  parseCsv,
  extractUrls,
  mdTableRows,
  splitMdRow,
  TRACKER_ALIASES,
  DEFAULT_GOOGLE_SHEET_URL,
  SHEET_COLUMNS,
  extractGoogleSheetInfo,
  sheetRowFromApp,
  listSheetRows,
  updateSheetRow,
  importGoogleSheetCsv,
  serializeSheetCsv,
  serializeSheetTsv,
} from "../lib/tracking-db.mjs";

function getSheetConfig() {
  const saved = getSetting("google_sheet_config", null) || {};
  const sheetUrl = String(saved.sheetUrl ?? DEFAULT_GOOGLE_SHEET_URL ?? "").trim();
  const info = extractGoogleSheetInfo(sheetUrl);
  return {
    sheetUrl,
    sheetId: info?.sheetId || "",
    gid: info?.gid || "",
    editUrl: info?.editUrl || "",
    csvExportUrl: info?.csvExportUrl || "",
    webhookUrl: String(saved.webhookUrl || "").trim(),
    lastSyncAt: saved.lastSyncAt || null,
    lastSyncCount: saved.lastSyncCount ?? null,
    lastSyncError: saved.lastSyncError || null,
    lastPushAt: saved.lastPushAt || null,
    lastPushError: saved.lastPushError || null,
  };
}

function saveSheetConfig(patch = {}) {
  const cur = getSetting("google_sheet_config", null) || {};
  const next = { ...cur, ...patch };
  setSetting("google_sheet_config", next);
  return getSheetConfig();
}

async function syncGoogleSheet(overrideUrl) {
  const cur = getSheetConfig();
  const targetUrl = String(overrideUrl ?? cur.sheetUrl ?? DEFAULT_GOOGLE_SHEET_URL ?? "").trim();
  if (!targetUrl) throw new Error("No Google Sheet URL configured — add your sheet URL first.");
  const info = extractGoogleSheetInfo(targetUrl);
  if (!info) throw new Error("Valid Google Sheets https://docs.google.com/spreadsheets/d/... URL required");
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 12000);
  let res, text;
  try {
    res = await fetch(info.csvExportUrl, {
      redirect: "follow",
      signal: ac.signal,
      headers: { Accept: "text/csv,text/plain,*/*" },
    });
    text = await res.text();
  } catch (e) {
    saveSheetConfig({ sheetUrl: targetUrl, lastSyncError: e?.message || "Failed to fetch Google Sheet" });
    throw new Error(`Could not fetch Google Sheet: ${e?.message || e}`);
  } finally {
    clearTimeout(t);
  }
  const ctype = String(res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok || ctype.includes("text/html") || /^\s*<!doctype\s+html/i.test(text)) {
    const errMsg = "Sheet is private or requires Google login — set Share to 'Anyone with the link can view' to pull live CSV.";
    saveSheetConfig({ sheetUrl: targetUrl, lastSyncError: errMsg });
    throw new Error(errMsg);
  }
  const stats = importGoogleSheetCsv(text, { normUrlFn: normUrl });
  const cfg = saveSheetConfig({
    sheetUrl: targetUrl,
    lastSyncAt: new Date().toISOString(),
    lastSyncCount: stats.imported,
    lastSyncError: null,
  });
  return { ...stats, config: cfg };
}

async function pushSheetWebhook(payload) {
  const cfg = getSheetConfig();
  if (!cfg.webhookUrl) return { skipped: true };
  let parsed;
  try {
    parsed = new URL(cfg.webhookUrl);
  } catch { return { skipped: true }; }
  if (parsed.protocol !== "https:") return { skipped: true };
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 10000);
  try {
    const res = await fetch(cfg.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    saveSheetConfig({ lastPushAt: new Date().toISOString(), lastPushError: null });
    return { ok: true };
  } catch (e) {
    saveSheetConfig({ lastPushError: e?.message || "Webhook push failed" });
    return { ok: false, error: e?.message || String(e) };
  } finally {
    clearTimeout(t);
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const REPOS = {
  aio: { name: "ai-job-search", dir: path.join(ROOT, "ai-job-search") },
  ops: { name: "career-ops", dir: path.join(ROOT, "career-ops") },
};
const opsSections = await import(pathToFileURL(path.join(REPOS.ops.dir, "lib/pipeline-sections.mjs")).href).catch(() => ({
  sectionKind: (l) => (/^##\s+pending\s*$/i.test(l) ? "pending" : /^##\s+processed\s*$/i.test(l) ? "processed" : null),
  processedHeadingFor: () => "## Processed",
}));
loadEnvFile();
const PORT = Number(process.env.CC_PORT || 4600);
const HOST = "127.0.0.1";
// Kept across restarts (owner-only file) so open tabs keep working when the server is restarted.
const TOKEN_FILE = path.join(HERE, ".token");
const TOKEN = (() => {
  try { const t = fs.readFileSync(TOKEN_FILE, "utf8").trim(); if (/^[a-f0-9]{48}$/.test(t)) return t; } catch {}
  const t = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
  return t;
})();
const LOG_DIR = path.join(HERE, "logs");
const PROVIDERS_FILE = path.join(HERE, "providers.json");
const DEFAULT_PROVIDERS = [
  { id: "greenhouse", name: "Greenhouse", url: "https://boards.greenhouse.io", category: "ATS", enabled: true },
  { id: "lever", name: "Lever", url: "https://jobs.lever.co", category: "ATS", enabled: true },
  { id: "ashby", name: "Ashby", url: "https://jobs.ashbyhq.com", category: "ATS", enabled: true },
  { id: "linkedin", name: "LinkedIn Jobs", url: "https://www.linkedin.com/jobs", category: "Job Board", enabled: true },
  { id: "naukri", name: "Naukri", url: "https://www.naukri.com", category: "Job Board", enabled: true },
  { id: "wellfound", name: "Wellfound", url: "https://wellfound.com/jobs", category: "Job Board", enabled: true },
];
function loadProviders() {
  try {
    const fromDb = getSetting("providers", null);
    if (Array.isArray(fromDb)) return fromDb.map((p) => ({ ...p }));
  } catch {}
  try {
    const raw = fs.readFileSync(PROVIDERS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((p) => ({ ...p }));
  } catch {}
  return DEFAULT_PROVIDERS.map((p) => ({ ...p }));
}
function saveProviders(list) {
  const tmp = `${PROVIDERS_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, PROVIDERS_FILE);
  try {
    setSetting("providers", list);
  } catch {}
}
const profile = createProfileStore({ dir: path.join(HERE, "profile"), repos: REPOS });
const HISTORY = path.join(HERE, "runs.jsonl");
fs.mkdirSync(LOG_DIR, { recursive: true });

// ---------- Actions (allowlist) ----------
// kind "cmd": plain process. kind "claude": a live Claude conversation (spends tokens) that you can
// reply to from the dashboard; it stays open between messages until you press Finish.
// input: "url" → value must be an http(s) URL and is passed as a single argv element (no shell).
const ACTIONS = [
  // career-ops — free scripts
  { id: "ops-scan", repo: "ops", stage: "scan", primary: true, icon: "search", label: "Find new jobs", kind: "cmd", cmd: [process.execPath, "scan.mjs"], desc: "Search company job boards and add matching roles to your review list." },
  { id: "ops-scan-verify", repo: "ops", stage: "scan", icon: "search", label: "Find jobs + confirm they're open", kind: "cmd", cmd: [process.execPath, "scan.mjs", "--verify"], desc: "Same search, but also checks each new posting is still accepting applications. Slower." },
  { id: "ops-scan-dry", repo: "ops", stage: "scan", icon: "eye", label: "Preview a search", kind: "cmd", cmd: [process.execPath, "scan.mjs", "--dry-run"], desc: "Shows what a search would find without saving anything." },
  { id: "ops-liveness", repo: "ops", stage: "liveness", icon: "check", label: "Is this job still open?", kind: "cmd", cmd: [process.execPath, "check-liveness.mjs"], input: "url", desc: "Pick a job (or paste a link) to check whether it's still accepting applications." },
  { id: "ops-verify", repo: "ops", stage: "pipeline", icon: "shield", label: "Health check of my data", kind: "cmd", cmd: [process.execPath, "verify-pipeline.mjs"], desc: "Looks for broken links, duplicates or bad statuses in your lists." },
  { id: "ops-tracker", repo: "ops", stage: "tracker", icon: "list", label: "Show my applications", kind: "cmd", cmd: [process.execPath, "tracker.mjs", "query"], desc: "Prints every application and its status." },
  { id: "ops-dedup", repo: "ops", stage: "tracker", icon: "broom", label: "Remove duplicate applications", kind: "cmd", cmd: [process.execPath, "dedup-tracker.mjs"], desc: "Cleans up repeated rows in your application list." },
  { id: "ops-normalize", repo: "ops", stage: "tracker", icon: "broom", label: "Tidy application statuses", kind: "cmd", cmd: [process.execPath, "normalize-statuses.mjs"], desc: "Makes status names consistent (e.g. 'applied' vs 'Applied')." },
  { id: "ops-doctor", repo: "ops", stage: "setup", icon: "shield", label: "Check my setup", kind: "cmd", cmd: [process.execPath, "doctor.mjs"], desc: "Confirms career-ops is installed and configured correctly." },
  { id: "ops-fix-setup-ai", model: "sonnet", effort: "medium", repo: "ops", stage: "setup", icon: "spark", label: "Auto-fix setup with AI", kind: "claude", input: "text",
    prompt: `Fix all setup issues in career-ops so doctor.mjs passes cleanly. Follow these steps:
1. Run \`bun doctor.mjs\` (or \`node doctor.mjs\`) in the career-ops directory to inspect every current error and warning.
2. Check what user data already exists in the workspace: \`career-ops/cv.md\`, \`../local-data/base-resume/\`, \`../control-center/profile/facts.json\`, and \`../ai-job-search/CLAUDE.md\` (plus templates \`config/profile.example.yml\`, \`modes/_profile.template.md\`, \`templates/portals.example.yml\`, and \`examples/cv-example.md\`).
3. Fix each reported issue using ONLY real facts from the user's CV/profile (never invent roles, companies, metrics, or skills):
   - If multiple agent CLIs are on PATH and none is selected, run \`node remember-cli.mjs <cli>\` matching the active provider (\`antigravity\` or \`claude\`).
   - If \`config/profile.yml\` is missing, create it from \`config/profile.example.yml\` (or \`onboard-write.mjs\`) populated from the user's CV/facts.
   - If \`modes/_profile.md\` is missing, create it from \`modes/_profile.template.md\` tailored to the user's real background.
   - If \`portals.yml\` is missing, copy \`templates/portals.example.yml\` to \`portals.yml\`.
   - If \`cv.md\` has structure warnings (e.g. unrecognized \`## Experience\` heading, \`### Company — Location\`, bold \`**Title**\`, or dates line), reformat \`cv.md\` to match \`examples/cv-example.md\` while preserving 100% of the user's original content.
   - If \`web\` UI dependencies are missing and \`web/package.json\` exists, run \`npm --prefix web ci\` (or report if skipped).
   - If any personal preferences (target roles, locations, salary/notice period) cannot be inferred from existing files, ask the user briefly in one message before finalizing.
4. Re-run \`bun doctor.mjs\` (or \`node doctor.mjs\`) at the end and summarize what was fixed and the final doctor result.`,
    desc: "Runs doctor.mjs, fixes missing config/profile files and cv.md formatting using your real resume/profile data, and re-checks setup." },
  // career-ops — AI
  { id: "ops-filter-ai", model: "haiku", effort: "low", repo: "ops", stage: "evaluate", primary: true, icon: "spark", label: "Filter best matches (fast AI)", kind: "fastfilter",
    desc: "Pre-filters all pending jobs locally in milliseconds, then runs one fast AI pass to shortlist roles that suit your profile so you can review and apply." },
  { id: "ops-pipeline-ai", model: "sonnet", repo: "ops", stage: "evaluate", primary: false, icon: "spark", label: "Deep AI review of whole job list", kind: "claude", prompt: "/career-ops pipeline", desc: "Sequential full A–H evaluation of pending jobs (slow on large queues — use Filter best matches first)." },
  { id: "ops-eval-url-ai", repo: "ops", stage: "evaluate", primary: true, icon: "spark", label: "Review one job with AI", kind: "claude", prompt: "/career-ops", input: "url", desc: "Full review: checks the job is open and fits your rules, scores it against your CV (x/5) and saves a report. Score 3.0+: also makes a tailored CV PDF. 4.5+: drafts form answers. Adds it to your tracker." },
  { id: "ops-fill-form", model: "sonnet", repo: "ops", stage: "apply", primary: true, icon: "form", label: "Fill the application form", kind: "claude", prompt: "/career-ops apply", input: "url", lean: true, desc: "Pick a job. Agent opens its application form in a browser and fills it in from your CV. You check it and press Submit yourself." },
  { id: "ops-auto-apply", model: "sonnet", repo: "ops", stage: "apply", icon: "form", label: "Auto-apply (approved job)", kind: "claude", prompt: "/career-ops apply", input: "url", lean: true, autoSubmit: true, desc: "Opt-in: after you verify a job is correct, fills the form and submits it automatically (stops only if login/CAPTCHA or missing info)." },
  { id: "ops-ask-ai", model: "sonnet", effort: "medium", repo: "ops", stage: "apply", icon: "spark", label: "Ask AI about a job", kind: "claude", input: "text", askBox: true,
    prompt: `Help the candidate answer application questions or fill out fields for this specific job.
Use ONLY real facts from the candidate's uploaded Base Resume (\`../local-data/base-resume/base-resume.txt\`), \`../control-center/profile/facts.json\`, and \`career-ops/cv.md\` (never invent roles, metrics, or skills).
If the candidate gave a specific question below, answer it concisely and ready to paste into the form. If they didn't give a question yet, briefly summarize the role's key requirements and ask what form question(s) they want answered.`,
    desc: "Answers custom application form questions for any job using your Base Resume and saved profile." },
  { id: "ops-scan-ai", model: "sonnet", effort: "medium", repo: "ops", stage: "scan", icon: "spark", label: "Find jobs + AI summary", kind: "claude", prompt: "/career-ops scan", desc: "Searches for jobs, then AI summarizes the best new matches." },
  // ai-job-search — free scripts
  { id: "aio-report", repo: "aio", stage: "outcome", icon: "chart", label: "Build my progress report", kind: "cmd", cmd: ["python3", "tools/html_report.py"], desc: "Creates an HTML page with charts of all your applications." },
  { id: "aio-updates", repo: "aio", stage: "setup", icon: "shield", label: "Check for updates", kind: "cmd", cmd: ["python3", "tools/check_upstream_updates.py"], desc: "Sees whether a newer version of ai-job-search is available." },
  // ai-job-search — AI
  { id: "aio-scrape-ai", model: "sonnet", repo: "aio", stage: "scrape", primary: true, icon: "spark", label: "Find jobs for me", kind: "claude", prompt: "/scrape", desc: "AI searches job sites for roles that match your profile." },
  { id: "aio-rank-ai", model: "sonnet", effort: "medium", repo: "aio", stage: "rank", primary: true, icon: "spark", label: "Rank the jobs found", kind: "claude", prompt: "/rank", desc: "AI scores every job it found and gives you a shortlist, best first." },
  { id: "aio-apply-ai", repo: "aio", stage: "apply", primary: true, icon: "spark", label: "Prepare an application", kind: "claude", prompt: "/apply", input: "url", desc: "Pick a job. AI checks the fit, asks you a few questions, then writes a tailored CV and cover letter." },
  { id: "aio-fill-form", model: "sonnet", repo: "aio", stage: "apply", primary: true, icon: "form", label: "Fill the application form", kind: "claude",
    prompt: `Read ${path.join(HERE, "prompts", "aio-fill-form.md")} and follow it for this job:`, addDir: path.join(HERE, "prompts"),
    input: "url", lean: true, desc: "Pick a job. The agent fills its application form using your tailored CV and cover letter from “Prepare an application”. You press Submit." },
  { id: "aio-best-cv", repo: "aio", stage: "apply", icon: "file", label: "Build my best CV", kind: "cvbuild",
    desc: "AI writes your strongest general 2-page CV from your current profile (including what you've added here) in one step; the dashboard compiles it to PDF and checks it. Updates it in place if it already exists." },
  { id: "aio-upskill-ai", model: "sonnet", repo: "aio", stage: "outcome", icon: "spark", label: "What skills should I learn?", kind: "claude", prompt: "/upskill", desc: "AI compares your profile with the jobs you want and builds a learning plan." },
];
// Self-test conversation (only with CC_SELFTEST=1): cheap model, no tools, checks the chat round-trip.
if (process.env.CC_SELFTEST) ACTIONS.push({ id: "selftest", repo: "ops", stage: "setup", icon: "spark", label: "Self-test", kind: "claude", model: process.env.CC_SELFTEST_MODEL || "haiku",
  prompt: "Self-test. Ask me one yes/no question, then wait.", desc: "Chat round-trip check" });
// Provider-accurate capabilities. agy (Antigravity) and claude (Claude Code) accept different
// permission modes and effort levels, so the dashboard asks the server what is valid per provider
// instead of hard-coding one list for both.
const PROVIDER_CAPABILITIES = {
  agy: {
    permissionModes: ["auto", "acceptEdits", "plan"],
    effortLevels: ["auto", "none", "low", "medium", "high", "xhigh", "max"],
  },
  claude: {
    permissionModes: ["auto", "acceptEdits", "dontAsk", "plan"],
    effortLevels: ["auto", "low", "medium", "high", "max"],
  },
};
const capsForProvider = (p = getAgentProvider()) => PROVIDER_CAPABILITIES[p] || PROVIDER_CAPABILITIES.claude;
// Legacy fallbacks for callers without a provider context (Claude Code's set is the safe subset).
const PERMISSION_MODES = PROVIDER_CAPABILITIES.claude.permissionModes;
const CLAUDE_MODELS = [
  { id: "opus", label: "Opus (best quality)" },
  { id: "sonnet", label: "Sonnet (fast / lower cost)" },
  { id: "haiku", label: "Haiku (lightest)" },
];
let connectedModelsCache = null;
let connectedModelsPending = null;

function parseMcpList(raw) {
  const clean = String(raw || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "\n");
  const servers = [];
  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /^NAME\s+TYPE\s+STATUS/i.test(trimmed)) continue;
    const m = trimmed.match(/^(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (m) servers.push({ name: m[1], type: m[2], status: m[3], target: m[4].trim() });
  }
  return servers;
}

function parsePluginList(raw) {
  const clean = String(raw || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "\n");
  const plugins = [];
  for (const line of clean.split("\n")) {
    const m = line.trim().match(/^-\s+([a-zA-Z0-9._-]+)\s*\(([^)]+)\)/);
    if (!m) continue;
    const parts = m[2].split(",").map((s) => s.trim());
    plugins.push({
      name: m[1],
      enabled: (parts[0] || "").toLowerCase() === "enabled",
      version: parts[1] || "",
    });
  }
  return plugins;
}

function listSkills() {
  const enabledDir = path.join(ROOT, ".agents/skills");
  const disabledDir = path.join(ROOT, ".agents/skills-disabled");
  const byName = new Map();
  try {
    for (const d of fs.readdirSync(enabledDir, { withFileTypes: true })) {
      if (d.isDirectory() || d.isSymbolicLink()) byName.set(d.name, true);
    }
  } catch {}
  try {
    for (const d of fs.readdirSync(disabledDir, { withFileTypes: true })) {
      if ((d.isDirectory() || d.isSymbolicLink()) && !byName.has(d.name)) {
        byName.set(d.name, false);
      }
    }
  } catch {}
  return [...byName.entries()]
    .map(([name, enabled]) => ({ name, enabled }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function getToolsConfig() {
  const agyAvailable = !!onPath("agy");
  let mcpServers = [];
  let plugins = [];
  if (agyAvailable) {
    const [mcpRes, pluginRes] = await Promise.all([
      execCmd("agy", ["mcp", "list"]),
      execCmd("agy", ["plugin", "list"]),
    ]);
    if (mcpRes.ok) mcpServers = parseMcpList(mcpRes.stdout);
    if (pluginRes.ok) plugins = parsePluginList(pluginRes.stdout);
  }
  try {
    const mcpStates = getSetting("mcp_states", {}) || {};
    const pluginStates = getSetting("plugin_states", {}) || {};
    if (mcpStates && typeof mcpStates === "object" && !Array.isArray(mcpStates)) {
      mcpServers = mcpServers.map((m) => (typeof mcpStates[m.name] === "boolean"
        ? { ...m, status: mcpStates[m.name] ? "enabled" : "disabled" }
        : m));
    }
    if (pluginStates && typeof pluginStates === "object" && !Array.isArray(pluginStates)) {
      plugins = plugins.map((p) => (typeof pluginStates[p.name] === "boolean"
        ? { ...p, enabled: pluginStates[p.name] }
        : p));
    }
  } catch {}
  const caps = capsForProvider();
  return {
    agyAvailable,
    mcpServers,
    plugins,
    skills: listSkills(),
    permissionModes: caps.permissionModes,
    effortLevels: caps.effortLevels,
    config: {
      agentProvider: getAgentProvider(),
      browserEngine: process.env.AGENT_BROWSER_ENGINE || "chrome",
      lightpandaTelemetry: process.env.LIGHTPANDA_DISABLE_TELEMETRY === "true",
      usajobsEmail: process.env.USAJOBS_API_KEY ? (process.env.USAJOBS_EMAIL || "") : (process.env.USAJOBS_EMAIL || ""),
      hasUsajobsKey: !!process.env.USAJOBS_API_KEY,
      freehireUrl: process.env.FREEHIRE_URL || "https://freehire.me",
      hasFreehireToken: !!process.env.FREEHIRE_TOKEN,
      lightpandaInstalled: !!onPath("lightpanda"),
    },
  };
}

// Persist env changes for the running server: file first (0o600), then process.env.
function updateRootEnv(updates) {
  const clean = {};
  for (const [key, value] of Object.entries(updates || {})) {
    if (value === undefined) continue;
    if (value === "" || value === null) {
      clean[key] = null;
      delete process.env[key];
    } else {
      clean[key] = String(value);
      process.env[key] = String(value);
    }
  }
  if (Object.keys(clean).length) writeEnvFile(ENV_PATH, clean);
}

// AGENT_PROVIDER is read on every call so switching it in the sidebar or Settings takes effect immediately.
function getAgentProvider() {
  const raw = (process.env.AGENT_PROVIDER || "").trim().toLowerCase();
  if (raw === "agy" || raw === "claude") return raw;
  return onPath("agy") && !onPath("claude") ? "agy" : "claude";
}

const EFFORT_LEVELS = PROVIDER_CAPABILITIES.claude.effortLevels;

// Accept only what the active provider supports; anything else falls back to a safe default.
const validPermissionMode = (mode, caps = capsForProvider()) => caps.permissionModes.includes(mode) ? mode : "auto";
const validEffort = (effort, caps = capsForProvider()) => caps.effortLevels.filter((e) => e !== "auto").includes(effort) ? effort : null;

function parseAgyModelsOutput(raw) {
  const clean = String(raw || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "\n");
  const models = [];
  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /fetching available models/i.test(trimmed)) continue;
    const m = trimmed.match(/^([a-z0-9][a-z0-9._-]+)\s+(.+)$/i);
    if (m) models.push({ id: m[1].trim(), label: m[2].trim() });
  }
  return models;
}

function discoverConnectedModels(force = false) {
  if (connectedModelsCache?.length && !force) return Promise.resolve(connectedModelsCache);
  if (getAgentProvider() === "agy") {
    if (!onPath("agy")) return Promise.resolve([]);
  } else {
    connectedModelsCache = CLAUDE_MODELS;
    return Promise.resolve(connectedModelsCache);
  }
  if (connectedModelsPending && !force) return connectedModelsPending;
  connectedModelsPending = new Promise((resolve) => {
    execFile("agy", ["models"], { timeout: 45000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const parsed = parseAgyModelsOutput(stdout || "");
      if (parsed.length) connectedModelsCache = parsed;
      connectedModelsPending = null;
      resolve(connectedModelsCache || []);
    });
  });
  return connectedModelsPending;
}

function currentModelsSync() {
  if (Array.isArray(connectedModelsCache)) return connectedModelsCache;
  return getAgentProvider() === "agy" ? [] : CLAUDE_MODELS;
}

function modelPrefsList() {
  return ["smart", ...currentModelsSync().map((m) => m.id)];
}

// Told to every dashboard conversation. Without it, career-ops treats `-p` as an unattended run
// and stops at every question instead of asking.
const CHAT_NOTE_BASE = [
  "You are running inside the candidate's Job Search Control dashboard.",
  "The candidate is present: they read your messages in a chat panel and reply there, so treat this as an interactive session, not an unattended or headless run.",
  "When your workflow needs an answer or a confirmation, ask in plain text and end your turn; their reply arrives as the next message. Do not use the AskUserQuestion tool.",
  "Write for a non-technical reader: short paragraphs, plain words, simple markdown.",
];
const CHAT_NOTE = [
  ...CHAT_NOTE_BASE,
  "Never submit, send or finalize a job application: stop before any final Submit/Send/Apply button and tell the candidate it is ready for them to review and submit.",
].join(" ");
const AUTO_APPLY_NOTE = [
  ...CHAT_NOTE_BASE,
  "The candidate has explicitly verified and confirmed this single job for auto-apply. For this one confirmed job only, this instruction explicitly overrides the never-submit / stop-before-Submit step in career-ops modes/apply.md (and any similar instruction to pause before clicking Submit): fill all required fields from their profile/CV, upload the tailored PDFs, and submit this one application if no login wall, CAPTCHA, or unknown required field blocks you. Do not submit any other job.",
].join(" ");
// Lets a conversation hand new facts about the candidate to the dashboard, which saves them to
// "My profile" and writes them into both tools. Built per conversation so it lists the current jobs.
const FACT_TAG = "[[profile-fact]]";
const factNote = () => [
  `Profile capture: when the candidate tells you something new and true about themselves in this conversation — a skill, a project, a certification, something they did at a job, or another fact such as notice period or availability — and it is not already in their profile files, add one line per fact anywhere in your reply, exactly in this form:`,
  `${FACT_TAG} {"type":"skill|project|certification|experience|other","title":"…","detail":"…","employer":"…","date":"…","tools":"…"}`,
  `Use only the fields that apply: skill = title (+ optional detail on how/where used); project = title, detail, date, tools; certification = title, date, and detail only if the candidate named the issuing body (detail is the issuer, e.g. "The Linux Foundation"); experience = employer (one of: ${profile.employers().join(", ") || "their employers"}) and detail written as one CV bullet; other = title (label) and detail.`,
  `Record only what the candidate stated, in their meaning — never infer, guess, round up or embellish, and never record a gap or something they said they have NOT done. The dashboard saves these lines to the candidate's profile in both career-ops and ai-job-search and hides them from the chat, so you don't need to edit profile files yourself to record them.`,
].join(" ");
// Form filling re-reads everything it has loaded on every step, so keep big items out of the conversation.
const LEAN_FORM_NOTE = [
  "Keep this session lean — every file, page or image you load is re-read on each later step, which is what uses up the candidate's limit.",
  "Do not take screenshots to check the form; read the page's accessibility snapshot or text instead. Take one screenshot only if a field cannot be checked any other way, and only of that part of the page.",
  "Do not open CV or cover-letter source files (.tex/.html) or old session transcripts; upload the finished PDFs and take answers from the candidate profile and any drafted answers file.",
  "Read long instruction files only in the parts you need (search them first), not in full.",
].join(" ");
const IDLE_CLOSE_MS = 60 * 60 * 1000; // an unanswered conversation closes itself after an hour

// ---------- Jobs ----------
const jobs = new Map(); // id → job
const listeners = new Map(); // id → Set(res)
let jobSeq = 0;

function publicJob(j) {
  const { proc, logStream, idleTimer, _childProcs, _fastFilterDone, ...rest } = j;
  return rest;
}

function logStreamFor(job) {
  if (!job.logStream) job.logStream = fs.createWriteStream(path.join(LOG_DIR, `${job.id}.log`), { flags: "a" });
  return job.logStream;
}

function closeJobLog(job) {
  const stream = job.logStream;
  if (!stream) return;
  job.logStream = null;
  try { stream.end(); } catch {}
}

function emit(job, line, kind = "out") {
  const ev = { t: Date.now(), kind, line };
  job.tail.push(ev);
  if (job.tail.length > 3000) job.tail.shift();
  logStreamFor(job).write(`[${kind}] ${String(line).replace(/\n/g, "\n    ")}\n`);
  for (const res of listeners.get(job.id) || []) {
    try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch {}
  }
}
function notify(job, event) {
  const set = listeners.get(job.id);
  if (!set) return;
  for (const res of set) {
    try {
      res.write(`event: ${event}\ndata: {}\n\n`);
      if (event === "end") res.end();
    } catch {}
  }
  if (event === "end") listeners.delete(job.id);
}
function saveHistory(job) {
  fs.appendFileSync(HISTORY, JSON.stringify({ ...publicJob(job), tail: undefined }) + "\n");
}

// Turn claude/agy stream-json events into readable lines.
function failAgentTurn(job, errText) {
  job.agentFailed = true;
  clearTimeout(job.idleTimer);
  emit(job, errText, "err");
  if (job.status !== "stopping") {
    job.status = "failed";
    notify(job, "state");
  }
  const proc = job.proc;
  if (proc) {
    proc.stdin?.end();
    setTimeout(() => { if (job.proc === proc) stopPid(proc.pid); }, 5000).unref();
  }
}

function handoffAgentTurn(job) {
  if (job.status === "stopping") return;
  job.status = "waiting";
  job.turnEndedAt = Date.now();
  emit(job, "turn", "turn");
  notify(job, "state");
  clearTimeout(job.idleTimer);
  job.idleTimer = setTimeout(() => finishJob(job, "closed after an hour without a reply"), IDLE_CLOSE_MS);
  job.idleTimer.unref();
}

function renderAgentEvent(job, obj) {
  const sid = obj.conversation_id || obj.session_id || obj.sessionID || obj.result?.conversation_id || obj.step_update?.conversation_id;
  if (sid) job.sessionId = sid;
  if (obj.event === "init") return;
  if (obj.event === "step_update" && obj.step_update) {
    const su = obj.step_update;
    if (su.step_type === "agent_response") {
      job._agySteps = job._agySteps || {};
      const key = su.step_index ?? 0;
      if (su.text_delta) job._agySteps[key] = (job._agySteps[key] || "") + su.text_delta;
      if (su.state === "DONE") {
        const raw = job._agySteps[key] || "";
        delete job._agySteps[key];
        const text = captureFacts(job, raw);
        if (text.trim()) { emit(job, text, "ai"); job.lastAi = text; job._agyEmittedTurn = true; }
      }
      return;
    }
    if (su.step_type && su.step_type !== "user_input") {
      job._agySeenTools = job._agySeenTools || new Set();
      const key = su.step_index ?? su.step_type;
      if (!job._agySeenTools.has(key)) {
        job._agySeenTools.add(key);
        const label = su.tool_name || su.name || su.step_type;
        const arg = su.command || su.url || su.file_path || "";
        emit(job, `${label}${arg ? " · " + String(arg).split("\n")[0].slice(0, 160) : ""}`, "tool");
      }
    }
    return;
  }
  if (obj.event === "result" && obj.result) {
    const res = obj.result;
    if ((res.status && res.status !== "SUCCESS") || res.error) {
      failAgentTurn(job, res.error || res.response || `Agent finished with status ${res.status || "error"}`);
      return;
    }
    if (!job._agyEmittedTurn && res.response?.trim()) {
      const text = captureFacts(job, res.response);
      if (text.trim()) { emit(job, text, "ai"); job.lastAi = text; }
    }
    job._agyEmittedTurn = false;
    handoffAgentTurn(job);
    return;
  }
  if (obj.type === "system" && obj.subtype === "init") return;
  if (obj.type === "assistant") {
    for (const c of obj.message?.content || []) {
      if (c.type === "text" && c.text.trim()) {
        const text = captureFacts(job, c.text);
        if (text.trim()) { emit(job, text, "ai"); job.lastAi = text; }
      }
      if (c.type === "tool_use") {
        const arg = c.input?.command || c.input?.url || c.input?.query || c.input?.file_path || c.input?.description || c.input?.skill || "";
        emit(job, `${c.name}${arg ? " · " + String(arg).split("\n")[0].slice(0, 160) : ""}`, "tool");
      }
    }
  }
  if (obj.type === "user") {
    for (const c of obj.message?.content || []) {
      if (c.type === "tool_result" && c.is_error) {
        const txt = Array.isArray(c.content) ? c.content.map((x) => x.text || "").join(" ") : String(c.content || "");
        emit(job, txt.slice(0, 300), "err");
      }
    }
  }
  if (obj.type === "result") {
    job.costUsd = (job.costBase || 0) + (obj.total_cost_usd || 0);
    if (obj.permission_denials?.length) emit(job, `${obj.permission_denials.length} action(s) were blocked by the permission setting: ${[...new Set(obj.permission_denials.map((d) => d.tool_name))].join(", ")}`, "err");
    if ((obj.status && obj.status !== "SUCCESS") || obj.is_error) {
      failAgentTurn(job, obj.error || obj.result || `Agent finished with status ${obj.status || "error"}`);
      return;
    }
    // The conversation stays open: hand the turn to the candidate.
    handoffAgentTurn(job);
  }
}

// Pull [[profile-fact]] lines out of Claude's reply, save each to the profile, and show a receipt.
function captureFacts(job, text) {
  if (!text.includes(FACT_TAG)) return text;
  const keep = [];
  for (const line of text.split("\n")) {
    const at = line.indexOf(FACT_TAG);
    if (at < 0) { keep.push(line); continue; }
    if (line.slice(0, at).trim().replace(/^[-*`]+/, "").trim()) keep.push(line.slice(0, at));
    const raw = line.slice(at + FACT_TAG.length).trim().replace(/`+$/, "");
    try {
      const r = profile.addFromChat(JSON.parse(raw), { jobId: job.id, label: job.label });
      if (r.added) {
        const failed = Object.values(r.results || {}).filter((x) => x && x.ok === false);
        if (failed.length) {
          const detail = failed.map((x) => `${x.label || x.tool}: ${x.error || "failed"}`).join("; ");
          emit(job, `Saved "${r.label}" to your profile, but couldn't sync to all tool files (${detail})`, "err");
        } else {
          emit(job, JSON.stringify({ id: r.added.id, type: r.added.type, title: r.added.title, detail: r.added.detail, employer: r.added.employer }), "fact");
        }
      } else emit(job, `Already in your profile: ${r.label}`, "sys");
    } catch (e) { emit(job, `Couldn't save a profile fact: ${e.message}`, "err"); }
  }
  return keep.join("\n").replace(/\n{3,}/g, "\n\n");
}

function agyModelEffortSuffix(model) {
  const m = String(model || "").trim().match(/-(none|low|medium|high|xhigh|max)$/i);
  return m ? m[1].toLowerCase() : null;
}

function resolveAgyEffort(model, effort) {
  if (!effort) return null;
  const suffix = agyModelEffortSuffix(model);
  if (suffix && suffix !== effort) return null;
  return effort;
}

function pickModel(action, pref, effort = null) {
  const models = currentModelsSync();
  if (pref && pref !== "smart") {
    const exact = models.find((m) => m.id === pref);
    if (exact) return exact.id;
    if (getAgentProvider() !== "agy" && ["opus", "sonnet", "haiku"].includes(pref)) return pref;
  }
  if (getAgentProvider() === "agy") {
    if (models.length) {
      const targetEffort = validEffort(effort || action?.effort || null, capsForProvider("agy"));
      if (targetEffort) {
        const suffixRe = new RegExp(`-${targetEffort}$`, "i");
        const matched = models.find((m) => suffixRe.test(m.id));
        if (matched) return matched.id;
      }
      const wantFast = pref === "sonnet" || (!pref || pref === "smart") && (action?.model === "sonnet" || action?.model === "haiku");
      if (wantFast) {
        return (models.find((m) => /medium|low|flash|mini|lite/i.test(m.id)) || models[0]).id;
      }
      return (models.find((m) => /high(?!.*x)|pro|max/i.test(m.id)) || models[0]).id;
    }
    return null;
  }
  if (pref === "opus") return "opus";
  if (pref === "sonnet") return "sonnet";
  return action?.model || null; // null = your default model
}
const TRACKED_JOB_ACTIONS = new Set(["ops-eval-url-ai", "ops-fill-form", "ops-auto-apply", "aio-apply-ai", "aio-fill-form"]);
const ALLOWED_RESUME_EXTS = new Set([".pdf", ".docx", ".md", ".txt", ".tex"]);
const MAX_RESUME_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_RESUME_BODY_BYTES = 15 * 1024 * 1024;

function safeHeaderFilename(name, fallback = "resume.pdf") {
  const cleaned = path.basename(String(name || "").trim()).replace(/[\r\n"\\/\0]+/g, "_").trim();
  return cleaned || fallback;
}

function contentTypeForExt(ext) {
  const e = String(ext || "").toLowerCase();
  if (e === ".pdf") return "application/pdf";
  if (e === ".docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (e === ".md") return "text/markdown; charset=utf-8";
  if (e === ".txt" || e === ".tex") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function decodeBase64Payload(rawBase64) {
  const stripped = String(rawBase64 || "").replace(/^(?:data:[^;,]*;?(?:[^,]*;)?base64,)/i, "").replace(/\s+/g, "");
  if (!stripped || !/^[A-Za-z0-9+/=]+$/.test(stripped) || stripped.length % 4 !== 0) {
    throw new Error("Invalid base64 file payload");
  }
  const buf = Buffer.from(stripped, "base64");
  if (!buf.length) throw new Error("Decoded file is empty");
  if (buf.length > MAX_RESUME_UPLOAD_BYTES) throw new Error(`File exceeds ${MAX_RESUME_UPLOAD_BYTES / (1024 * 1024)} MB limit`);
  return buf;
}

function resolveJobMetaForUrl(jobUrl) {
  const k = normUrl(jobUrl);
  try {
    const existing = listApplications().applications.find((a) => a.norm_url && a.norm_url === k);
    if (existing) {
      return {
        company: existing.company,
        role: existing.role,
        location: existing.location || "",
        status: existing.status || "pending",
        source: existing.source || "manual",
      };
    }
  } catch {}
  try {
    const pipe = read(path.join(REPOS.ops.dir, "data/pipeline.md")) || "";
    for (const rawLine of pipe.replace(/\r\n/g, "\n").split("\n")) {
      const line = rawLine.trim();
      if (!line.startsWith("- [ ] ") && !/^- \[x\] /i.test(line)) continue;
      const parts = splitPipeFields(line);
      if (parts[0] && normUrl(parts[0]) === k) {
        const location = parts.slice(3).find((c) => c && !PIPE_META_RE.test(c)) || "";
        return { company: parts[1] || "", role: parts[2] || "", location, source: "career-ops-pipeline" };
      }
    }
  } catch {}
  try {
    const doc = JSON.parse(read(path.join(REPOS.aio.dir, "job_scraper/seen_jobs.json")) || "{}");
    const seen = doc && typeof doc === "object" && "seen" in doc ? doc.seen : doc;
    for (const e of Object.values(seen && typeof seen === "object" ? seen : {})) {
      if (e && typeof e === "object" && e.url && normUrl(e.url) === k) {
        return { company: e.company || "", role: e.title || "", location: e.location || "", source: "ai-job-search" };
      }
    }
  } catch {}
  let host = "Unknown";
  try { host = new URL(jobUrl).hostname.replace(/^www\./, ""); } catch {}
  return { company: host, role: "Role", location: "" };
}

function ensureTrackedJobForAction(action, jobUrl) {
  if (!TRACKED_JOB_ACTIONS.has(action?.id) || !jobUrl) return null;
  try {
    const meta = resolveJobMetaForUrl(jobUrl);
    return upsertApplication({
      company: meta.company || "Unknown",
      role: meta.role || "Role",
      url: jobUrl,
      normUrl: normUrl(jobUrl),
      source: meta.source || (action.repo === "ops" ? "career-ops" : "ai-job-search"),
      status: meta.status || "pending",
      location: meta.location || "",
    });
  } catch (err) {
    console.error("tracking-db startJob upsert warning:", err?.message || err);
    return null;
  }
}

function trackingNote({ appFolder } = {}) {
  const notes = [];
  try {
    const active = getActiveBaseResume()?.active;
    if (active?.stored_path) {
      const txtRel = path.relative(ROOT, path.join(BASE_RESUME_DIR, "base-resume.txt")).split(path.sep).join("/");
      notes.push(`Candidate's active base resume is stored at ${active.stored_path} (extracted plain text: ${txtRel}).`);
    }
  } catch {}
  if (appFolder) {
    notes.push(`Per-job tracking folder: ${appFolder} (store tailored resume versions for this job in ${appFolder}/resumes/).`);
  }
  return notes.join(" ");
}

function agentNote(action, context = {}) {
  return [
    action.autoSubmit ? AUTO_APPLY_NOTE : CHAT_NOTE,
    factNote(),
    action.lean ? LEAN_FORM_NOTE : "",
    trackingNote(context),
  ].filter(Boolean).join("\n\n");
}

function agentArgv(action, mode, resumeId, model, context = {}, effortOverride = null) {
  const note = agentNote(action, context);
  const caps = capsForProvider();
  const permMode = validPermissionMode(mode, caps);
  const effort = validEffort(effortOverride || action.effort || null, caps);
  if (getAgentProvider() === "agy") {
    const agyMode = permMode === "acceptEdits" ? "accept-edits" : permMode === "plan" ? "plan" : "auto";
    const argv = ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--mode", agyMode, "-p="];
    if (action.addDir) argv.push("--add-dir", action.addDir);
    if (model && !["opus", "sonnet", "haiku"].includes(model)) argv.push("--model", model);
    const agyEffort = resolveAgyEffort(model, effort);
    if (agyEffort) argv.push("--effort", agyEffort);
    if (resumeId) argv.push("--conversation", resumeId);
    if (process.env.AGY_SETTINGS) argv.push("--settings", process.env.AGY_SETTINGS);
    return argv;
  }
  const argv = ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--permission-mode", permMode, "--append-system-prompt", note, "--disallowedTools", "AskUserQuestion"];
  if (action.addDir) argv.push("--add-dir", action.addDir);
  if (model) argv.push("--model", model);
  if (effort) argv.push("--effort", effort);
  if (resumeId) argv.push("--resume", resumeId);
  return argv;
}

function streamUserPayload(text) {
  return getAgentProvider() === "agy"
    ? { event: "user", message: { role: "user", content: text } }
    : { type: "user", message: { role: "user", content: text } };
}

function sendMessage(job, text) {
  job.proc.stdin.write(JSON.stringify(streamUserPayload(text)) + "\n");
}

// Spawns (or re-spawns) the process behind a job and wires its output into the job's feed.
function runProcess(job, argv, firstMessage) {
  const repo = REPOS[job.repo] || { name: "workspace", dir: ROOT };
  const bin = argv[0];
  if (job.kind === "claude" && !onPath(bin)) {
    emit(job, `${bin} is not installed or not on PATH (AGENT_PROVIDER=${getAgentProvider()})`, "err");
    job.status = "failed";
    job.endedAt = Date.now();
    saveHistory(job);
    notify(job, "end");
    return;
  }
  const usesStdin = job.kind === "claude";
  const proc = spawn(bin, argv.slice(1), {
    cwd: repo.dir, detached: true, stdio: [usesStdin ? "pipe" : "ignore", "pipe", "pipe"],
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  job.proc = proc;
  job.pid = proc.pid;
  job.status = "running";
  job.endedAt = null;
  job.agentFailed = false;
  if (firstMessage != null && usesStdin) sendMessage(job, firstMessage);

  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\x1b\[[0-9;]*m/g, "");
      buf = buf.slice(i + 1);
      if (job.kind === "claude") {
        try { renderAgentEvent(job, JSON.parse(line)); } catch { if (line.trim()) emit(job, line); }
      } else emit(job, line);
    }
  });
  proc.stderr.on("data", (d) => d.toString().split("\n").filter((l) => l.trim() && !/^Ignoring \d+ permissions/.test(l)).forEach((l) => emit(job, l.replace(/\x1b\[[0-9;]*m/g, ""), "err")));
  proc.stdin?.on("error", () => {});
  proc.on("error", (e) => {
    emit(job, `failed to start: ${e.message}`, "err");
    if (job.proc !== proc) return;
    clearTimeout(job.idleTimer);
    job.endedAt = Date.now();
    job.status = "failed";
    job.proc = null;
    saveHistory(job);
    notify(job, "end");
    closeJobLog(job);
  });
  proc.on("close", (code, signal) => {
    if (job.proc !== proc) return; // superseded by a newer process for the same conversation
    if (buf.trim()) {
      if (job.kind === "claude") {
        try { renderAgentEvent(job, JSON.parse(buf)); } catch { emit(job, buf); }
      } else emit(job, buf);
    }
    clearTimeout(job.idleTimer);
    job.exitCode = code;
    job.endedAt = Date.now();
    job.status = job.status === "stopping" ? "stopped" : (code === 0 && !job.agentFailed) || job.status === "finishing" || (job.status === "waiting" && !job.agentFailed) ? "ok" : "failed";
    job.proc = null;
    emit(job, `exit ${code ?? signal} · ${job.status}`, "sys");
    saveHistory(job);
    notify(job, "end");
    closeJobLog(job);
  });
}

function startJob(action, { input, permissionMode, modelPref, effort }) {
  const repo = REPOS[action.repo] || { name: "workspace", dir: ROOT };
  const caps = capsForProvider();
  const mode = validPermissionMode(permissionMode, caps);
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${++jobSeq}-${action.id}`;
  const trackedApp = ensureTrackedJobForAction(action, input);
  const noteCtx = { appFolder: trackedApp?.folder_path || null };
  const rawPrompt = action.kind === "claude"
    ? (input ? (action.input === "text" ? `${action.prompt}\n\n${action.id === "ops-fix-setup-ai" ? "Latest doctor.mjs output:" : "Job & question:"}\n\`\`\`\n${input}\n\`\`\`` : `${action.prompt} ${input}`) : action.prompt)
    : null;
  const prompt = rawPrompt && getAgentProvider() === "agy" ? `${rawPrompt}\n\n${agentNote(action, noteCtx)}` : rawPrompt;
  const chosenEffort = validEffort(effort, caps) || validEffort(action.effort, caps);
  const prefs = modelPrefsList();
  const rawModel = action.kind !== "cmd" ? pickModel(action, prefs.includes(modelPref) ? modelPref : "smart", chosenEffort) : null;
  const model = getAgentProvider() === "agy" && ["opus", "sonnet", "haiku"].includes(rawModel) ? null : rawModel;
  const argv = action.kind === "cmd" ? [...action.cmd, ...(input ? [input] : [])] : action.kind === "cvbuild" ? [] : agentArgv(action, mode, null, model, noteCtx, chosenEffort);
  const job = {
    id, actionId: action.id, label: action.label, repo: action.repo, stage: action.stage, kind: action.kind,
    argv, cwd: repo.dir, mode, model: model || "default", effort: chosenEffort, input: input || null,
    trackingFolder: noteCtx.appFolder, status: "running", startedAt: Date.now(), endedAt: null, exitCode: null,
    tail: [], sessionId: null, costUsd: null,
    logStream: fs.createWriteStream(path.join(LOG_DIR, `${id}.log`), { flags: "a" }),
  };
  jobs.set(id, job);
  saveHistory(job);
  if (action.kind === "cvbuild") { runCvBuild(job, model); return job; }
  if (action.kind === "fastfilter") { runFastFilter(job, model); return job; }
  if (action.kind === "cmd") emit(job, `$ ${argv.join(" ")}   (in ${repo.name})`, "sys");
  else emit(job, rawPrompt, "you");
  runProcess(job, argv, prompt);
  return job;
}


// ---------- Cheap best-CV build ----------
// One Claude reply (no tools, no connectors, short system prompt) writes the LaTeX; compiling and checking
// are free and done here. A failed check gets at most two short fix-up replies.
const CV_DIR = path.join(HERE, "cvbuild"); // neutral folder: no project CLAUDE.md or settings get loaded
function runCvBuild(job, model) {
  fs.mkdirSync(CV_DIR, { recursive: true });
  const aio = REPOS.aio.dir;
  emit(job, "Gathering your profile, uploaded base resume, and CV rules…", "sys");
  const inp = gatherInputs(aio);
  if (inp.mode === "latex" && !inp.template) { emit(job, "Couldn't find cv/main_example.tex in ai-job-search.", "err"); job.status = "failed"; job.endedAt = Date.now(); saveHistory(job); notify(job, "end"); return; }
  if (!inp.hasCandidateData) { emit(job, "No candidate resume or profile data found. Upload your Base Resume in My profile → Base Resume (or populate career-ops/cv.md) first.", "err"); job.status = "failed"; job.endedAt = Date.now(); saveHistory(job); notify(job, "end"); return; }
  const sysPrompt = cvSystemPrompt(inp.mode);
  const rawEffort = validEffort(job.effort);
  const effort = getAgentProvider() === "agy" ? resolveAgyEffort(model, rawEffort) : rawEffort;
  const argv = getAgentProvider() === "agy"
    ? ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--mode", "auto", "--disable-slash-commands", "-p="]
    : ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "project", "--system-prompt", sysPrompt];
  if (effort) argv.push("--effort", effort);
  if (model && !(getAgentProvider() === "agy" && ["opus", "sonnet", "haiku"].includes(model))) argv.push("--model", model);
  if (!onPath(argv[0])) {
    emit(job, `${argv[0]} is not installed or not on PATH (AGENT_PROVIDER=${getAgentProvider()})`, "err");
    job.status = "failed"; job.endedAt = Date.now(); saveHistory(job); notify(job, "end"); return;
  }
  const displayArgv = getAgentProvider() === "agy"
    ? argv
    : (() => {
      const i = argv.indexOf("--system-prompt");
      return i >= 0
        ? [...argv.slice(0, i), "--system-prompt", "(CV writer)", ...argv.slice(i + 2)]
        : [...argv, "--system-prompt", "(CV writer)"];
    })();
  job.argv = displayArgv;
  const proc = spawn(argv[0], argv.slice(1), { cwd: CV_DIR, detached: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" } });
  proc.stdin.on("error", () => {});
  proc.on("error", (e) => {
    emit(job, `failed to start: ${e.message}`, "err");
    job.status = "failed"; job.endedAt = Date.now(); job.proc = null; saveHistory(job); notify(job, "end");
    closeJobLog(job);
  });
  job.proc = proc; job.pid = proc.pid; job.status = "running";
  const send = (t) => {
    if (job.status === "stopping" || proc.stdin.destroyed || !proc.stdin.writable) return;
    proc.stdin.write(JSON.stringify(streamUserPayload(t)) + "\n");
  };
  let replies = 0, fixes = 0, text = "";
  emit(job, `Agent (${getAgentProvider()}) is writing your ${inp.mode === "html" ? "HTML/PDF" : "LaTeX"} CV${inp.current ? " (updating the current one)" : ""} — one step…`, "sys");
  send(getAgentProvider() === "agy" ? `${sysPrompt}\n\n${cvFirstMessage(inp)}` : cvFirstMessage(inp));
  const finish = (ok, msg) => {
    job.buildOk = ok;
    if (msg) emit(job, msg, ok ? "sys" : "err");
    if (job.status !== "stopping" && job.status !== "stopped") {
      job.status = ok ? "ok" : "failed";
      if (!ok) notify(job, "state");
    }
    proc.stdin.end();
    setTimeout(() => { if (job.proc === proc) stopPid(proc.pid); }, 5000).unref();
  };
  async function onReply() {
    if (job.status === "stopping" || job.status === "stopped") return;
    replies++;
    const reply = text; text = "";
    const src = inp.mode === "html" ? extractHtml(reply) : extractLatex(reply);
    const note = reply.replace(/```[\s\S]*?```/g, "").trim();
    if (note) emit(job, note, "ai");
    if (!src) {
      const wantBlock = inp.mode === "html" ? "complete HTML document in one ```html code block" : "complete .tex file in one ```latex code block";
      if (replies < 3) { emit(job, `The reply had no complete ${inp.mode === "html" ? "HTML" : "LaTeX"} file — asking once more…`, "sys"); return send(`Reply with the ${wantBlock}.`); }
      return finish(false, "The agent didn't return a complete CV file. Your previous CV (if any) is unchanged.");
    }
    if (job.status === "stopping" || job.status === "stopped") return;
    emit(job, inp.mode === "html" ? "Rendering PDF with Chromium and checking it (free)…" : "Compiling the PDF and checking it (free)…", "sys");
    const r = await compileAndCheck(aio, src, inp);
    if (job.status === "stopping" || job.status === "stopped") return;
    if (r.ok) {
      emit(job, `✓ Compiled: ${r.pages} pages (page 2 ${r.fill}% as full as page 1) · ✓ ATS check passed (text readable${inp.email ? ", email and phone found" : ""}, plain-hyphen dates)`, "sys");
      return finish(true, "Your CV is ready — download it from My profile → Your best CV.");
    }
    if (r.stage === "pdftotext" || r.stage === "toolchain") return finish(false, r.problem);
    const fixBlock = inp.mode === "html" ? "corrected HTML document in one ```html code block" : "corrected .tex file in one ```latex code block";
    if (fixes < 2) { fixes++; emit(job, `Check failed (${r.stage}) — asking for a fix (${fixes}/2)…`, "sys"); return send(`${r.problem}\n\nReply with the complete ${fixBlock}.`); }
    finish(false, `Couldn't get a CV that passes the checks (${r.stage}). Your previous CV is unchanged. Last problem: ${r.problem.slice(0, 300)}`);
  }
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d.toString(); let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let o; try { o = JSON.parse(line); } catch { continue; }
      const sid = o.conversation_id || o.session_id || o.result?.conversation_id || o.step_update?.conversation_id;
      if (sid) job.sessionId = sid;
      if (o.event === "step_update" && o.step_update?.step_type === "agent_response" && o.step_update.text_delta) text += o.step_update.text_delta;
      if (o.event === "result" && o.result) {
        if (!text && o.result.response) text = o.result.response;
        if ((o.result.status && o.result.status !== "SUCCESS") || o.result.error) {
          finish(false, o.result.error || o.result.response || `Agent finished with status ${o.result.status || "error"}`);
          continue;
        }
        onReply().catch((e) => finish(false, `Build error: ${e.message}`));
      }
      if (o.type === "assistant") for (const c of o.message?.content || []) if (c.type === "text") text += c.text;
      if (o.type === "result") {
        job.costUsd = o.total_cost_usd ?? job.costUsd;
        if ((o.status && o.status !== "SUCCESS") || o.is_error) {
          finish(false, o.error || o.result || `Agent finished with status ${o.status || "error"}`);
          continue;
        }
        onReply().catch((e) => finish(false, `Build error: ${e.message}`));
      }
    }
  });
  proc.stderr.on("data", (d) => d.toString().split("\n").filter((l) => l.trim()).forEach((l) => emit(job, l, "err")));
  proc.on("close", (code) => {
    if (job.proc !== proc) return;
    job.exitCode = code; job.endedAt = Date.now(); job.proc = null;
    job.status = job.status === "stopping" ? "stopped" : job.buildOk ? "ok" : "failed";
    emit(job, `exit ${code} · ${job.status}`, "sys");
    saveHistory(job); notify(job, "end");
    closeJobLog(job);
  });
}

function getAllOpenPipelineRows(pipeTxt, skipsObj) {
  const pipe = pipeTxt ?? (read(path.join(REPOS.ops.dir, "data/pipeline.md")) || "");
  const skips = skipsObj ?? loadSkips();
  return pendingLinesFromPipeline(pipe)
    .filter((l) => !isSkipped(skips, splitPipeFields(l)[0]))
    .map((l) => {
      const parts = splitPipeFields(l);
      const url = parts[0] || "";
      const company = parts[1] || "Unknown";
      const role = parts[2] || "";
      const location = parts.slice(3).find((c) => c && !PIPE_META_RE.test(c)) || "";
      const posted = (l.match(/posted:\s*(\d{4}-\d{2}-\d{2})/i) || [])[1] || null;
      return { url, company, role, location, posted, region: region(location) };
    })
    .sort((a, b) => REGION_ORDER[a.region] - REGION_ORDER[b.region] || (b.posted || "").localeCompare(a.posted || ""));
}

function getFilteredShortlist() {
  const saved = getSetting("ops_ai_shortlist", null);
  if (!saved || !Array.isArray(saved.items)) return null;
  const skips = loadSkips();
  const appliedUrls = new Set();
  try {
    const opsApps = mdTableRows(read(path.join(REPOS.ops.dir, "data/applications.md")), TRACKER_ALIASES);
    for (const r of opsApps) {
      if (/\b(?:applied|submitted|interview|offer|accepted|hired|pending|aplicad[oa]|enviad[oa])\b/i.test(String(r.status || ""))) {
        for (const u of extractUrls([r.url, r.applylink, r.notes].filter(Boolean).join(" "))) {
          const nu = normUrl(u);
          if (nu) appliedUrls.add(nu);
        }
      }
    }
  } catch {}
  try {
    const dbState = listApplications();
    for (const a of dbState?.applications || []) {
      const nu = a.norm_url || (a.url ? normUrl(a.url) : "");
      if (nu && ["applied", "interview", "offer", "hired", "accepted", "skipped"].includes(String(a.status || "").toLowerCase())) {
        appliedUrls.add(nu);
      }
    }
  } catch {}
  const items = saved.items.filter((x) => {
    if (!x?.url) return false;
    const nu = normUrl(x.url);
    return !isSkipped(skips, x.url) && !appliedUrls.has(nu);
  });
  return { ...saved, items };
}

const GO_FILTER_DIR = path.join(ROOT, "tools", "job-filter-go");

// Builds (or reuses) the parallel Go JD pre-filter binary. Returns its path,
// or null when Go is unavailable / the build fails (caller falls back to JS).
function ensureGoFilterBinary() {
  const goDir = GO_FILTER_DIR;
  const mainGo = path.join(goDir, "main.go");
  if (!fs.existsSync(mainGo)) return null;
  const binPath = path.join(goDir, process.platform === "win32" ? "job-filter.exe" : "job-filter");
  let stale = true;
  try {
    stale = fs.statSync(binPath).mtimeMs < fs.statSync(mainGo).mtimeMs;
  } catch {
    stale = true;
  }
  if (!stale) return binPath;
  if (!onPath("go")) return null;
  try {
    execFileSync("go", ["build", "-o", binPath, "."], { cwd: goDir, timeout: 60000, stdio: "pipe" });
    return fs.existsSync(binPath) ? binPath : null;
  } catch {
    return null;
  }
}

function trackChildProc(job, proc) {
  if (!job._childProcs) job._childProcs = new Set();
  job._childProcs.add(proc);
  const drop = () => { job._childProcs?.delete(proc); };
  proc.once("close", drop);
  proc.once("error", drop);
}

function finishFastFilter(job, ok, msg) {
  if (job._fastFilterDone) return;
  job._fastFilterDone = true;
  job.buildOk = ok;
  if (msg) emit(job, msg, ok ? "sys" : "err");
  const stopped = job.status === "stopping" || job.status === "stopped";
  job.status = stopped ? "stopped" : ok ? "ok" : "failed";
  job.endedAt = Date.now();
  job.exitCode = stopped ? null : (ok ? 0 : 1);
  const pids = new Set();
  if (job.proc?.pid) pids.add(job.proc.pid);
  if (job.pid) pids.add(job.pid);
  for (const p of job._childProcs || []) if (p?.pid) pids.add(p.pid);
  job.proc = null;
  job.pid = null;
  for (const pid of pids) stopPid(pid);
  job._childProcs?.clear();
  if (!ok && !stopped) notify(job, "state");
  emit(job, `exit ${job.exitCode ?? "signal"} · ${job.status}`, "sys");
  saveHistory(job);
  notify(job, "end");
  closeJobLog(job);
}

// Runs the Go binary (stdin JSON -> NDJSON progress/result on stdout), tracking
// the child so /api/stop and shutdown kill it cleanly. Resolves the result line
// or null if the process failed / produced no result.
function runGoFilter(job, goBin, payload) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(goBin, [], {
        cwd: GO_FILTER_DIR, detached: true, stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      });
    } catch (e) {
      emit(job, `Go filter failed to start (${e.message}); falling back to JS pre-filter.`, "sys");
      resolve(null);
      return;
    }
    job.proc = proc; job.pid = proc.pid;
    trackChildProc(job, proc);
    let buf = "", result = null, stderrBuf = "", settled = false;
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let o;
      try { o = JSON.parse(trimmed); } catch { return; }
      if (o.type === "progress") {
        emit(job, `Live JD scan: ${o.done}/${o.total} checked · ${o.live} alive · ${o.dead} dead`, "sys");
      } else if (o.type === "result") {
        result = o;
      } else if (o.type === "error") {
        emit(job, `Go filter error: ${o.error}`, "err");
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      if (buf.trim()) { handleLine(buf); buf = ""; }
      if (job.proc === proc) { job.proc = null; job.pid = null; }
      if (resolve) resolve(result);
    };
    proc.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    proc.stderr.on("data", (d) => {
      if (stderrBuf.length < 4000) stderrBuf += d.toString();
    });
    proc.stdin.on("error", () => {});
    proc.on("error", (e) => {
      emit(job, `Go filter failed: ${e.message}`, "err");
      finish();
    });
    proc.on("close", (code) => {
      if (code !== 0 && code !== null && stderrBuf.trim()) {
        emit(job, `Go filter stderr: ${stderrBuf.trim().slice(0, 500)}`, "err");
      }
      finish();
    });
    try {
      proc.stdin.end(JSON.stringify(payload));
    } catch (e) {
      emit(job, `Go filter input error: ${e.message}`, "err");
      finish();
    }
  });
}

function buildFilterShardArgv(model, effort) {
  const effectiveEffort = getAgentProvider() === "agy" ? resolveAgyEffort(model, effort) : effort;
  const argv = getAgentProvider() === "agy"
    ? ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--mode", "plan", "--disable-slash-commands", "-p="]
    : ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "project"];
  if (effectiveEffort) argv.push("--effort", effectiveEffort);
  if (model && !(getAgentProvider() === "agy" && ["opus", "sonnet", "haiku"].includes(model))) argv.push("--model", model);
  return argv;
}

// One headless AI turn scoring a shard of candidates. The child proc is
// registered in job._childProcs so Stop/shutdown kills all shards.
function runFilterShard(job, shardCandidates, candSummary, model, effort, shardLabel) {
  return new Promise((resolve) => {
    if (job.status === "stopping" || job.status === "stopped") { resolve({ ok: false, label: shardLabel, matches: [], error: "stopped" }); return; }
    const prompt = buildFilterPrompt(candSummary, shardCandidates);
    const argv = buildFilterShardArgv(model, effort);
    if (!onPath(argv[0])) {
      const error = `${argv[0]} is not installed or not on PATH (AGENT_PROVIDER=${getAgentProvider()})`;
      emit(job, error, "err");
      resolve({ ok: false, label: shardLabel, matches: [], error });
      return;
    }
    job.argv = argv;
    let proc;
    try {
      proc = spawn(argv[0], argv.slice(1), {
        cwd: CV_DIR, detached: true, stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      });
    } catch (e) {
      emit(job, `AI shard ${shardLabel} failed to start: ${e.message}`, "err");
      resolve({ ok: false, label: shardLabel, matches: [], error: e.message });
      return;
    }
    proc.stdin.on("error", () => {});
    trackChildProc(job, proc);

    let text = "", buf = "", handled = false, timer = null;
    const settle = (outcome) => {
      if (handled) return;
      handled = true;
      if (timer) clearTimeout(timer);
      try { proc.stdin.end(); } catch {}
      const linger = setTimeout(() => {
        try { if (proc.exitCode === null && proc.signalCode === null) stopPid(proc.pid); } catch {}
      }, 5000);
      linger.unref?.();
      resolve(outcome);
    };
    timer = setTimeout(() => {
      if (job.status !== "stopping" && job.status !== "stopped") emit(job, `AI shard ${shardLabel} timed out.`, "err");
      try { stopPid(proc.pid); } catch {}
      settle({ ok: false, label: shardLabel, matches: [], error: "timed out" });
    }, 180000);
    timer.unref?.();

    proc.stderr.on("data", (d) => d.toString().split("\n").filter((l) => l.trim()).forEach((l) => emit(job, `[shard ${shardLabel}] ${l.replace(/\x1b\[[0-9;]*m/g, "")}`, "err")));

    const handleTurn = () => {
      if (handled) return;
      if (job.status === "stopping" || job.status === "stopped") { settle({ ok: false, label: shardLabel, matches: [], error: "stopped" }); return; }
      const matches = parseFilterResponse(text, shardCandidates);
      const ok = matches.length > 0 || /\[\s*\]/.test(text);
      if (!ok) emit(job, `[shard ${shardLabel}] could not parse a JSON shortlist response.`, "err");
      settle({ ok, label: shardLabel, matches: ok ? matches : [], error: ok ? null : "unparseable response" });
    };

    proc.stdout.on("data", (d) => {
      buf += d.toString(); let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let o; try { o = JSON.parse(line); } catch { continue; }
        const sid = o.conversation_id || o.session_id || o.result?.conversation_id || o.step_update?.conversation_id;
        if (sid) job.sessionId = sid;
        if (o.event === "step_update" && o.step_update?.step_type === "agent_response" && o.step_update.text_delta) text += o.step_update.text_delta;
        if (o.event === "result" && o.result) {
          if (!text && o.result.response) text = o.result.response;
          if ((o.result.status && o.result.status !== "SUCCESS") || o.result.error) {
            const errMsg = String(o.result.error || o.result.response || `agent status ${o.result.status || "error"}`).slice(0, 400);
            if (job.status !== "stopping" && job.status !== "stopped") emit(job, `[shard ${shardLabel}] ${errMsg}`, "err");
            settle({ ok: false, label: shardLabel, matches: [], error: errMsg });
            continue;
          }
          handleTurn();
        }
        if (o.type === "assistant") for (const c of o.message?.content || []) if (c.type === "text") text += c.text;
        if (o.type === "result") {
          job.costUsd = (job.costUsd || 0) + (Number(o.total_cost_usd) || 0);
          if (!text && typeof o.result === "string") text = o.result;
          if ((o.status && o.status !== "SUCCESS") || o.is_error) {
            const errMsg = String(o.error || o.result || `agent status ${o.status || "error"}`).slice(0, 400);
            if (job.status !== "stopping" && job.status !== "stopped") emit(job, `[shard ${shardLabel}] ${errMsg}`, "err");
            settle({ ok: false, label: shardLabel, matches: [], error: errMsg });
            continue;
          }
          handleTurn();
        }
      }
    });
    proc.on("error", (e) => {
      if (job.status !== "stopping" && job.status !== "stopped") emit(job, `[shard ${shardLabel}] failed: ${e.message}`, "err");
      settle({ ok: false, label: shardLabel, matches: [], error: e.message });
    });
    proc.on("close", (code) => {
      if (job.status === "stopping" || job.status === "stopped") { settle({ ok: false, label: shardLabel, matches: [], error: "stopped" }); return; }
      if (handled) return;
      if (buf.trim()) { text += buf; buf = ""; }
      if (text.trim()) {
        const parsed = parseFilterResponse(text, shardCandidates);
        const ok = code === 0 && (parsed.length > 0 || /\[\s*\]/.test(text));
        if (!ok) emit(job, `[shard ${shardLabel}] exited with code ${code} without a valid shortlist response.`, "err");
        settle({ ok, label: shardLabel, matches: ok ? parsed : [], error: ok ? null : `exit ${code}` });
      } else {
        emit(job, `[shard ${shardLabel}] exited with code ${code} and returned no matches.`, "err");
        settle({ ok: false, label: shardLabel, matches: [], error: `exit ${code} (empty response)` });
      }
    });
    emit(job, `AI shard ${shardLabel}: scoring ${shardCandidates.length} candidates…`, "sys");
    try {
      proc.stdin.write(JSON.stringify(streamUserPayload(prompt)) + "\n");
    } catch (e) {
      emit(job, `[shard ${shardLabel}] input error: ${e.message}`, "err");
      settle({ ok: false, label: shardLabel, matches: [], error: e.message });
    }
  });
}

async function runFastFilter(job, model) {
  fs.mkdirSync(CV_DIR, { recursive: true });
  const t0 = Date.now();
  job._childProcs = new Set();
  job._fastFilterDone = false;
  const allOpen = getAllOpenPipelineRows();
  if (!allOpen.length) {
    emit(job, "No pending jobs in career-ops/data/pipeline.md. Run 'Find new jobs' first.", "sys");
    job.buildOk = true; job.status = "ok"; job.endedAt = Date.now();
    saveHistory(job); notify(job, "end"); closeJobLog(job); return;
  }
  const cand = buildCandidateSummary(ROOT);
  if (!cand.summary.trim()) {
    emit(job, "Upload your Base Resume in My profile → Base Resume first so AI knows what roles fit you.", "err");
    job.status = "failed"; job.endedAt = Date.now();
    saveHistory(job); notify(job, "end"); closeJobLog(job); return;
  }

  let candidates = [];
  const totalScanned = allOpen.length;
  let usedGo = false;
  const goBin = ensureGoFilterBinary();
  if (goBin) {
    const payload = {
      preferIndia: !!cand.preferIndia,
      isEarlyCareer: !!cand.isEarlyCareer,
      yearsOfExperience: cand.years || 0,
      skillTokens: [...cand.skillTokens],
      candidateLimit: 120,
      finalLimit: 45,
      concurrency: 24,
      items: allOpen.map((x) => ({
        url: x.url, company: x.company, role: x.role,
        location: x.location || "", posted: x.posted || "", region: x.region || "abroad",
      })),
    };
    emit(job, `Go JD pre-filter: scanning ${allOpen.length} pending jobs with 24 concurrent workers (live ATS descriptions, SSRF-safe)…`, "sys");
    const goResult = await runGoFilter(job, goBin, payload);
    if (job.status === "stopping" || job.status === "stopped") { finishFastFilter(job, false, ""); return; }
    if (goResult && Array.isArray(goResult.candidates)) {
      usedGo = true;
      candidates = goResult.candidates.filter((c) => c && c.url).slice(0, 45);
      emit(job, `Go JD pre-filter done (${goResult.durationMs ?? 0}ms): ${goResult.total} pending → ${goResult.sieved} sieved → ${goResult.fetched} live JDs fetched, ${goResult.dead} dead dropped → ${candidates.length} candidates for AI.`, "sys");
    } else {
      emit(job, "Go JD pre-filter produced no result — falling back to local JS title pre-filter.", "sys");
    }
  } else {
    emit(job, "Go JD pre-filter binary not available (go not on PATH or build failed) — using local JS title pre-filter.", "sys");
  }
  if (!usedGo) {
    const pre = preFilterPipelineJobs(allOpen, cand, { limit: 45 });
    candidates = pre.candidates;
    emit(job, `Local pre-filter (${Date.now() - t0}ms, 0 AI tokens): ${pre.total} pending jobs → ${candidates.length} strongest role/location candidates.`, "sys");
  }
  if (!candidates.length) {
    setSetting("ops_ai_shortlist", { createdAt: new Date().toISOString(), totalScanned, prefilteredCount: 0, model: job.model, items: [] });
    finishFastFilter(job, true, "No matching roles passed the local role/location pre-filter.");
    return;
  }

  const rawEffort = validEffort(job.effort);
  const effort = getAgentProvider() === "agy" ? resolveAgyEffort(model, rawEffort) : rawEffort;
  const shardCount = Math.max(1, Math.min(3, Math.ceil(candidates.length / 15)));
  const perShard = Math.ceil(candidates.length / shardCount);
  const shards = [];
  for (let i = 0; i < candidates.length; i += perShard) shards.push(candidates.slice(i, i + perShard));
  emit(job, `AI shortlist: ${shards.length} parallel shard(s) (${candidates.length} candidates) via ${getAgentProvider()} — curated shortlist only, no auto-apply.`, "sys");
  const shardResults = await Promise.all(
    shards.map((shard, i) =>
      runFilterShard(job, shard, cand.summary, model, effort, `${i + 1}/${shards.length}`).catch((e) => {
        const msg = e?.message || String(e);
        emit(job, `AI shard ${i + 1}/${shards.length} failed: ${msg}`, "err");
        return { ok: false, label: `${i + 1}/${shards.length}`, matches: [], error: msg };
      })
    )
  );
  if (job.status === "stopping" || job.status === "stopped") { finishFastFilter(job, false, ""); return; }
  const failedShards = shardResults.filter((r) => !r.ok);
  const chunks = shardResults.filter((r) => r.ok).map((r) => r.matches);
  const matched = mergeShortlistResults(chunks, candidates);
  if (failedShards.length) {
    const failedLabels = failedShards.map((s) => s.label).join(", ");
    const prev = getSetting("ops_ai_shortlist", null);
    const hasPrev = Array.isArray(prev?.items) && prev.items.length > 0;
    if (matched.length) {
      const table = [
        "| Fit | Company | Role | Location | Why it suits you |",
        "| --- | --- | --- | --- | --- |",
        ...matched.map((m) => `| ${m.fit}% (${m.verdict}) | ${m.company} | [${m.role}](${m.url}) | ${m.location || m.region} | ${m.reason} |`),
      ].join("\n");
      emit(job, table, "ai");
    }
    const kept = hasPrev
      ? " Kept your previous saved shortlist instead of overwriting it with partial results."
      : " Saved shortlist was not updated because the run was incomplete.";
    finishFastFilter(
      job,
      false,
      `AI filter incomplete: ${failedShards.length}/${shards.length} shard(s) failed (${failedLabels}).${kept}`
    );
    return;
  }
  if (!matched.length) {
    finishFastFilter(job, false, "Could not parse any job matches from the AI shard responses.");
    return;
  }

  setSetting("ops_ai_shortlist", {
    createdAt: new Date().toISOString(),
    totalScanned,
    prefilteredCount: candidates.length,
    model: job.model,
    items: matched,
  });
  const table = [
    "| Fit | Company | Role | Location | Why it suits you |",
    "| --- | --- | --- | --- | --- |",
    ...matched.map((m) => `| ${m.fit}% (${m.verdict}) | ${m.company} | [${m.role}](${m.url}) | ${m.location || m.region} | ${m.reason} |`),
  ].join("\n");
  emit(job, table, "ai");
  notify(job, "state");
  finishFastFilter(job, true, `Shortlisted ${matched.length} matching job(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s. Review them on career-ops and apply to the ones you want.`);
}

// Rebuild a finished conversation (e.g. from before a server restart) so it can be continued.
function reviveJob(id) {
  if (jobs.has(id)) return jobs.get(id);
  const h = history().find((x) => x.id === id);
  if (!h || h.kind !== "claude" || !h.sessionId) return null;
  const tail = [];
  for (const raw of (read(path.join(LOG_DIR, `${id}.log`)) || "").split(/\n(?=\[\w+\] )/)) {
    const m = raw.match(/^\[(\w+)\] ([\s\S]*)$/);
    if (m) tail.push({ t: 0, kind: m[1], line: m[2].replace(/\n    /g, "\n").replace(/\n$/, "") });
  }
  const job = { ...h, tail, logStream: null };
  jobs.set(id, job);
  return job;
}

function replyToJob(job, text) {
  if (job.status === "waiting" && job.proc) {
    clearTimeout(job.idleTimer);
    job.status = "running";
    emit(job, text, "you");
    sendMessage(job, text);
    notify(job, "state");
    return;
  }
  // The process is gone (finished, idle-closed, or server restarted): resume the same Claude session.
  const action = ACTIONS.find((a) => a.id === job.actionId) || {};
  job.costBase = job.costUsd || 0;
  emit(job, text, "you");
  const resumeModel = job.model && job.model !== "default" && !(getAgentProvider() === "agy" && ["opus", "sonnet", "haiku"].includes(job.model)) ? job.model : null;
  if (!resumeModel && job.model && job.model !== "default") job.model = "default";
  const noteCtx = { appFolder: job.trackingFolder || null };
  const resumedPrompt = getAgentProvider() === "agy" ? `${text}\n\n${agentNote(action, noteCtx)}` : text;
  runProcess(job, agentArgv(action, job.mode || "auto", job.sessionId, resumeModel, noteCtx, job.effort || null), resumedPrompt);
  notify(job, "state");
}

function finishJob(job, why) {
  if (!job.proc) return;
  clearTimeout(job.idleTimer);
  if (why) emit(job, why, "sys");
  job.status = "finishing";
  const proc = job.proc;
  proc.stdin?.end();
  // Only the process being finished: a reply sent meanwhile may have started a new one for this job.
  setTimeout(() => { if (job.proc === proc) stopPid(proc.pid); }, 15000).unref();
}

function stopPid(pid) {
  if (!pid) return;
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
  setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
  }, 5000).unref();
}

// ---------- State readers ----------
const exists = (p) => fs.existsSync(p);
const read = readOptional;
const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return null; } };
const countFiles = (dir, re) => { try { return fs.readdirSync(dir).filter((f) => re.test(f)).length; } catch { return 0; } };
const countBy = (arr) => arr.reduce((m, k) => ((m[k || "unknown"] = (m[k || "unknown"] || 0) + 1), m), {});

function tsv(p) {
  const txt = read(p);
  if (!txt) return [];
  const [head, ...rows] = txt.trim().split("\n");
  const cols = head.split("\t");
  return rows.map((r) => Object.fromEntries(r.split("\t").map((v, i) => [cols[i], v])));
}

function lineCount(p) {
  // scan-history.tsv is MBs: count newlines without splitting into strings
  try {
    const b = fs.readFileSync(p);
    let n = 0;
    for (let i = 0; i < b.length; i++) if (b[i] === 10) n++;
    return Math.max(0, n - 1);
  } catch { return 0; }
}

// Where a job is, relative to the candidate (India-based): India first, then global remote, then abroad.
const INDIA_RE = /\b(india|bengaluru|bangalore|pune|hyderabad|gurugram|gurgaon|noida|mumbai|chennai|delhi|ncr|kolkata|ahmedabad|jaipur|udaipur|kochi|coimbatore|chandigarh|indore|trivandrum|thiruvananthapuram)\b/i;
const region = (loc = "") => (INDIA_RE.test(loc) ? "india" : (/\b(remote|anywhere|worldwide)\b/i.test(loc) && !GEO_LOCKED_RE.test(loc)) ? "remote" : "abroad");
const REGION_ORDER = { india: 0, remote: 1, abroad: 2 };
const PIPE_META_RE = /^(?:posted|trust|yrs|note|rank|score):\s*/i;

let histCache = { m: null, v: null };
function scanHistoryStats(p) {
  const m = mtime(p);
  if (histCache.m === m && histCache.v) return histCache.v;
  const txt = read(p) || "";
  const lines = txt.split("\n");
  const cols = (lines[0] || "").split("\t");
  const ix = (c) => cols.indexOf(c);
  const iS = ix("status"), iD = ix("first_seen"), iP = ix("portal");
  const byStatus = {}, addedByDay = {}, seenByDay = {}, addedBySource = {};
  let rows = 0;
  for (let k = 1; k < lines.length; k++) {
    if (!lines[k]) continue;
    const f = lines[k].split("\t");
    rows++;
    byStatus[f[iS]] = (byStatus[f[iS]] || 0) + 1;
    seenByDay[f[iD]] = (seenByDay[f[iD]] || 0) + 1;
    if (f[iS] === "added") {
      addedByDay[f[iD]] = (addedByDay[f[iD]] || 0) + 1;
      const src = (f[iP] || "other").replace(/-(api|jobs)$/, "");
      addedBySource[src] = (addedBySource[src] || 0) + 1;
    }
  }
  histCache = { m, v: { rows, byStatus, addedByDay, seenByDay, addedBySource } };
  return histCache.v;
}

function splitPipeFields(line) {
  return splitMdRow(line.slice(6));
}

function pendingLinesFromPipeline(pipe) {
  const lines = String(pipe || "").replace(/\r\n/g, "\n").split("\n");
  const hasPendingHeading = lines.some((l) => opsSections.sectionKind(l) === "pending");
  let section = hasPendingHeading ? null : "pending";
  const out = [];
  for (const l of lines) {
    const h = /^(#+)[ \t]/.exec(l);
    if (h) {
      if (h[1].length === 1) section = null;
      else if (h[1].length === 2) section = opsSections.sectionKind(l);
      continue;
    }
    if (section === "pending" && /^\s*- \[ \] /.test(l)) out.push(l.trimStart());
  }
  return out;
}

function opsState() {
  const d = REPOS.ops.dir;
  const pipe = read(path.join(d, "data/pipeline.md")) || "";
  const skips = loadSkips();
  const mappedPending = getAllOpenPipelineRows(pipe, skips);
  const pending = mappedPending.length;
  const processed = (pipe.match(/^- \[x\]/gim) || []).length;
  const pendingItems = mappedPending.slice(0, 500);
  const today = Date.now();
  const fresh = { "This week": 0, "1–2 weeks": 0, "2–4 weeks": 0, "Older": 0, "Unknown": 0 };
  for (const j of mappedPending) {
    if (!j.posted) { fresh.Unknown++; continue; }
    const diff = (today - Date.parse(j.posted)) / 864e5;
    fresh[diff <= 7 ? "This week" : diff <= 14 ? "1–2 weeks" : diff <= 28 ? "2–4 weeks" : "Older"]++;
  }
  const byCompany = Object.entries(countBy(mappedPending.map((j) => j.company))).sort((a, b) => b[1] - a[1]);
  const hist = scanHistoryStats(path.join(d, "data/scan-history.tsv"));
  const runs = tsv(path.join(d, "data/scan-runs.tsv"));
  const live = tsv(path.join(d, "data/liveness-checks.tsv"));
  const health = tsv(path.join(d, "data/portal-health.tsv"));
  const apps = mdTableRows(read(path.join(d, "data/applications.md")), TRACKER_ALIASES);
  return {
    name: REPOS.ops.name, dir: d,
    setup: { cv: exists(path.join(d, "cv.md")), profile: exists(path.join(d, "config/profile.yml")) },
    scan: {
      runs: runs.slice(-15).map((r) => ({ at: r.timestamp, status: r.status, found: +r.found, added: +r.new_added, companies: +r.companies, errors: +r.errors })),
      historyRows: hist.rows,
      portals: { total: health.length, reachable: health.filter((h) => h.status === "reachable").length },
      lastAt: runs.at(-1)?.timestamp || null,
    },
    pipeline: { pending, processed, items: pendingItems, updatedAt: mtime(path.join(d, "data/pipeline.md")),
      fresh, remote: mappedPending.filter((j) => /\bremote\b/i.test(j.location)).length,
      topCompanies: byCompany.slice(0, 8), companies: byCompany.length,
      byRegion: countBy(mappedPending.map((i) => i.region)) },
    history: hist,
    liveness: { checked: live.length, byResult: countBy(live.map((l) => l.result)) },
    reports: { count: countFiles(path.join(d, "reports"), /\.md$/) },
    tracker: {
      total: apps.length, byStatus: countBy(apps.map((a) => a.status)), recent: apps.slice(-8).reverse(),
      rows: apps.map((a) => ({
        source: "ops", num: a.num || a["#"], date: a.date, company: a.company, role: a.role, score: a.score, status: a.status,
        pdf: /✅/.test(a.pdf || ""), notes: a.notes,
        report: ((a.report || "").match(/(?:data\/)?reports\/(\d{3}-[\w.-]+\.md)/) || [])[1] || null,
      })).reverse(),
    },
    output: { pdfs: countFiles(path.join(d, "output"), /\.pdf$/) },
  };
}

// Same identity rule as ai-job-search's rank_state.norm: ignore case and separators, keep letters,
// digits, combining marks and "+"/"#" ("C++" ≠ "C").
const norm = (t) => (String(t ?? "").normalize("NFC").toLowerCase().match(/[\p{L}\p{N}\p{M}+#]/gu) || []).join("");
const APPLIED_RE = /applied|assessment|interview|offer|reject|respond|hired|accept|withdraw|discard|closed|skip|aplicad[oa]|enviada|respondido|entrevista|oferta|rechazad[oa]|descartad[oa]|contratad[oa]/i;
// Jobs you skipped in the dashboard. Kept here, not in the tools' own files, so a running Claude job can't clash with it.
const SKIP_FILE = path.join(HERE, "skipped.json");
function loadSkips() { try { const s = JSON.parse(fs.readFileSync(SKIP_FILE, "utf8")); return s && typeof s === "object" ? s : {}; } catch { return {}; } }
function saveSkips(skips) { atomicWrite(SKIP_FILE, JSON.stringify(skips, null, 2)); }
const isSkipped = (skips, url) => { const s = url && skips[normUrl(url)]; return !!(s && !s.undone); };
function setSkip({ url, company, role, from, undo }) {
  const k = normUrl(url);
  if (!/^[a-z0-9]/.test(k) || !/^https?:\/\//i.test(String(url))) throw new Error("A job link is needed");
  const skips = loadSkips();
  if (undo) { if (skips[k]?.aioKey || skips[k]?.opsLine) skips[k].undone = true; else delete skips[k]; } // undone: the tools' files still have to be put back
  else skips[k] = { ...(skips[k]?.undone ? skips[k] : {}), undone: undefined, url: String(url).slice(0, 500), company: String(company || "").slice(0, 120), role: String(role || "").slice(0, 200), from: from === "ops" ? "ops" : "aio", at: Date.now() };
  saveSkips(skips);
  syncSkips();
}
const dropFinished = (skips) => { for (const [u, sk] of Object.entries(skips)) if (sk.undone && !sk.aioKey && !sk.opsLine) delete skips[u]; };
// Replace a tool's file only if nobody changed it since we read it (same idea as the tools' own atomic writes).
function replaceIfUnchanged(file, before, after, tag) {
  fs.mkdirSync(SEEN_BACKUPS, { recursive: true });
  fs.writeFileSync(path.join(SEEN_BACKUPS, `${tag}.${Date.now()}${path.extname(file)}`), before);
  for (const old of fs.readdirSync(SEEN_BACKUPS).filter((f) => f.startsWith(tag + ".")).sort().slice(0, -5)) fs.rmSync(path.join(SEEN_BACKUPS, old));
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.dashboard.${process.pid}.tmp`);
  fs.writeFileSync(tmp, after);
  if (fs.readFileSync(file, "utf8") !== before) { fs.rmSync(tmp, { force: true }); return false; }
  fs.renameSync(tmp, file);
  return true;
}
let skipSyncQueue = Promise.resolve();
function syncSkips() {
  skipSyncQueue = skipSyncQueue.then(async () => {
    try { syncAioSkips(); } catch (e) { console.error("skip sync (ai-job-search):", e.message); }
    try { await syncOpsSkips(); } catch (e) { console.error("skip sync (career-ops):", e.message); }
  });
  return skipSyncQueue;
}

// career-ops' own way to skip: the line moves from Pending to Processed as "- [x] … | SKIP (reason)" —
// the same shape as a job you declined in a chat. Its scanner never re-adds a URL that is in the file,
// and its pipeline only reads "- [ ]" lines. "Bring back" moves the original line back to Pending.
const OPS_MARK = " | SKIP (skipped by candidate in the dashboard";
const OPS_APPLIED_MARK = " | APPLIED (marked applied in dashboard, ";
async function syncOpsSkips() {
  const skips = loadSkips();
  if (!Object.keys(skips).length) return;
  const file = path.join(REPOS.ops.dir, "data/pipeline.md");
  let txt; try { txt = fs.readFileSync(file, "utf8"); } catch { return; }
  const eol = txt.includes("\r\n") ? "\r\n" : "\n";
  const lines = txt.replace(/\r\n/g, "\n").split("\n");
  const urlOf = (l) => normUrl((l.slice(6).split(" | ")[0] || "").trim());
  const today = new Date().toISOString().slice(0, 10);
  let changed = false, skipsChanged = false;
  for (const [u, sk] of Object.entries(skips)) {
    if (sk.undone && sk.opsLine) {
      const i = lines.findIndex((l) => l.startsWith("- [x] ") && l.includes(OPS_MARK) && urlOf(l) === u);
      if (i >= 0) {
        lines.splice(i, 1);
        const p = lines.findIndex((l) => opsSections.sectionKind(l) === "pending");
        let at = p < 0 ? lines.length : lines.findIndex((l, j) => j > p && /^#{1,2}[ \t]/.test(l));
        if (at < 0) at = lines.length;
        while (at > p + 1 && lines[at - 1].trim() === "") at--; // after the last pending entry
        lines.splice(at, 0, sk.opsLine.replace(/\r$/, ""));
        changed = true;
      }
      delete sk.opsLine; skipsChanged = true;
    } else if (!sk.undone && !sk.opsLine) {
      const i = lines.findIndex((l) => l.startsWith("- [ ] ") && urlOf(l) === u);
      if (i < 0) continue;
      const [orig] = lines.splice(i, 1);
      const cleanOrig = orig.replace(/\r$/, "");
      let h = lines.findIndex((l) => opsSections.sectionKind(l) === "processed");
      if (h < 0) {
        const p = lines.findIndex((l) => opsSections.sectionKind(l) === "pending");
        while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
        lines.push("", p >= 0 ? opsSections.processedHeadingFor(lines[p]) : "## Processed");
        h = lines.length - 1;
      }
      lines.splice(h + 1, 0, "- [x] " + cleanOrig.slice(6) + OPS_MARK + " " + today + ")");
      sk.opsLine = cleanOrig; changed = skipsChanged = true;
    }
  }
  if (changed && !replaceIfUnchanged(file, txt, lines.join(eol), "pipeline")) return; // changed under us: retry later
  if (skipsChanged) { const fresh = loadSkips(); for (const [u, sk] of Object.entries(skips)) if (fresh[u]) { if (sk.opsLine) fresh[u].opsLine = sk.opsLine; else delete fresh[u].opsLine; } dropFinished(fresh); saveSkips(fresh); }
}

// Mirror dashboard skips into ai-job-search's own state as status "skipped", so its /rank never picks
// them (rank_state.py excludes "skipped" even with --all). The previous status is remembered and put back
// on "Bring back". Matched by posting link, so a job skipped on the career-ops side is covered too.
// Same atomic replace as rank_state.save_state; if the file changes while we work, we retry next round.
const SEEN_BACKUPS = path.join(HERE, "backups");
function syncAioSkips() {
  const skips = loadSkips();
  if (!Object.keys(skips).length) return;
  const file = path.join(REPOS.aio.dir, "job_scraper/seen_jobs.json");
  let txt, doc;
  try { txt = fs.readFileSync(file, "utf8"); doc = JSON.parse(txt); } catch { return; }
  const seen = doc && typeof doc === "object" && "seen" in doc ? doc.seen : doc;
  if (!seen || typeof seen !== "object") return;
  const byUrl = new Map();
  for (const [k, e] of Object.entries(seen)) if (e && typeof e === "object" && e.url) byUrl.set(normUrl(e.url), k);
  let changed = false, skipsChanged = false;
  for (const [u, sk] of Object.entries(skips)) {
    const key = sk.aioKey && seen[sk.aioKey] ? sk.aioKey : byUrl.get(u);
    const e = key ? seen[key] : null;
    if (sk.undone) {
      if (!sk.aioKey) continue;
      if (e && sk.aioPrev && e.status === "skipped") { e.status = sk.aioPrev; changed = true; }
      delete sk.aioKey; delete sk.aioPrev; skipsChanged = true;
    } else if (e && e.status !== "skipped" && !sk.aioKey) {
      sk.aioKey = key; sk.aioPrev = e.status || "new"; e.status = "skipped"; changed = skipsChanged = true;
    }
  }
  if (changed && !replaceIfUnchanged(file, txt, JSON.stringify(doc, null, 2) + "\n", "seen_jobs")) return; // changed under us: retry later
  if (skipsChanged) { const fresh = loadSkips(); for (const [u, sk] of Object.entries(skips)) if (fresh[u]) { for (const f of ["aioKey", "aioPrev"]) { if (sk[f]) fresh[u][f] = sk[f]; else delete fresh[u][f]; } } dropFinished(fresh); saveSkips(fresh); }
}
setInterval(syncSkips, 60000).unref();
setTimeout(syncSkips, 2000).unref();

function aioState() {
  const d = REPOS.aio.dir;
  const claudeMd = read(path.join(d, "CLAUDE.md")) || "";
  // Same rule as ai-job-search's tools/rank_state.py load_state: jobs live under "seen" (older files are the map itself).
  let doc = {};
  try { doc = JSON.parse(read(path.join(d, "job_scraper/seen_jobs.json")) || "{}"); } catch {}
  const seen = doc && typeof doc === "object" && "seen" in doc ? doc.seen : doc;
  const seenList = Object.values(seen && typeof seen === "object" ? seen : {}).filter((e) => e && typeof e === "object");
  const trackerTxt = read(path.join(d, "job_search_tracker.csv"));
  const tracker = trackerTxt ? parseCsv(trackerTxt) : [];
  // Tracker status per company+role & URL, keeping ai-job-search tracker vs career-ops tracker distinct.
  const aioTrackedMap = new Map(), aioTrackedUrl = new Map();
  for (const r of tracker) {
    const st = r.status || "tracked";
    aioTrackedMap.set(`${norm(r.company)}|${norm(r.role)}`, st);
    for (const u of extractUrls(r.source || "")) aioTrackedUrl.set(normUrl(u), st);
  }
  const opsTrackedMap = new Map(), opsTrackedUrl = new Map();
  for (const r of mdTableRows(read(path.join(REPOS.ops.dir, "data/applications.md")), TRACKER_ALIASES)) {
    const st = r.status || "tracked";
    const k = `${norm(r.company)}|${norm(r.role)}`;
    if (!opsTrackedMap.has(k) || APPLIED_RE.test(st)) opsTrackedMap.set(k, st);
    for (const u of extractUrls([r.url, r.applylink, r.notes].filter(Boolean).join(" "))) {
      const uk = normUrl(u);
      if (uk && (!opsTrackedUrl.has(uk) || APPLIED_RE.test(st))) opsTrackedUrl.set(uk, st);
    }
  }
  const aioTrackStatus = (e) => aioTrackedMap.get(`${norm(e.company)}|${norm(e.title)}`) || (e.url && aioTrackedUrl.get(normUrl(e.url))) || null;
  const opsTrackStatus = (e) => opsTrackedMap.get(`${norm(e.company)}|${norm(e.title)}`) || (e.url && opsTrackedUrl.get(normUrl(e.url))) || null;
  const inAioTracker = (e) => aioTrackStatus(e) != null;
  const trackStatus = (e) => {
    const aioSt = aioTrackStatus(e), opsSt = opsTrackStatus(e);
    if (opsSt && APPLIED_RE.test(opsSt)) return opsSt;
    return aioSt || opsSt;
  };
  const isApplied = (e) => inAioTracker(e) || (APPLIED_RE.test(opsTrackStatus(e) || "") && !/^(?:skip|no[_ ]aplicar)/i.test((opsTrackStatus(e) || "").trim()));
  const isVetoed = (e) => (e.location_verdict ? e.location_verdict === "FAIL" : e.location === "FAIL") || e.language_gate === "FAIL";
  // Off the shortlist: skipped/expired postings, anything in ai-job-search's tracker, and anything career-ops applied to or skipped.
  const skips = loadSkips();
  const offList = (e) => e.status === "skipped" || isSkipped(skips, e.url) || e.status === "expired" || inAioTracker(e) || APPLIED_RE.test(opsTrackStatus(e) || "");
  const portals = (() => {
    const found = new Set();
    for (const sub of [".agents/skills", ".claude/skills"]) {
      try { for (const f of fs.readdirSync(path.join(d, sub))) if (f.endsWith("-search") || f === "job-scraper") found.add(f); } catch {}
    }
    return [...found];
  })();
  // Same rule as ai-job-search's rank_state.py shortlist: ranked jobs by rank_score (0-100), best first,
  // minus any that failed the location or language gate.
  const scoreOf = (e) => (typeof e.rank_score === "number" ? e.rank_score : typeof e.score === "number" ? e.score : null);
  const ranked = seenList.filter((e) => e.status === "ranked" || scoreOf(e) != null);
  return {
    name: REPOS.aio.name, dir: d,
    setup: { profileFilled: !claudeMd.includes("[YOUR_NAME]"), portals },
    scrape: {
      seen: seenList.length, byStatus: countBy(seenList.map((e) => e.status)), byFit: countBy(seenList.map((e) => e.fit)),
      updatedAt: mtime(path.join(d, "job_scraper/seen_jobs.json")),
      jobs: seenList.map((e) => ({ company: e.company || "Unknown", title: e.title, url: e.url, location: e.location, fit: e.fit, status: isSkipped(skips, e.url) ? "skipped" : e.status, score: scoreOf(e), verdict: e.rank_verdict, tracked: trackStatus(e), aioTracked: inAioTracker(e), opsTracked: opsTrackStatus(e), firstSeen: e.first_seen, posted: e.posted_date, deadline: e.deadline, source: e.source || e.portal }))
        .sort((a, b) => ((b.status !== "expired") - (a.status !== "expired")) || ((b.score ?? -1) - (a.score ?? -1)) || ({ high: 2, medium: 1 }[b.fit] || 0) - ({ high: 2, medium: 1 }[a.fit] || 0)),
    },
    rank: {
      ranked: ranked.length,
      top: ranked.filter((e) => scoreOf(e) != null && !isVetoed(e) && !offList(e))
        .sort((a, b) => scoreOf(b) - scoreOf(a))
        .map((e) => ({ company: e.company || "Unknown", title: e.title, score: scoreOf(e), verdict: e.rank_verdict, url: e.url, location: e.location,
          deadline: e.deadline, strengths: Array.isArray(e.strengths) ? e.strengths : [], gaps: Array.isArray(e.gaps) ? e.gaps : [],
          tracked: trackStatus(e), aioTracked: inAioTracker(e), opsTracked: opsTrackStatus(e) })),
      applied: ranked.filter((e) => isApplied(e)).length,
      vetoed: ranked.filter((e) => isVetoed(e)).length,
    },
    apply: {
      cvs: countFiles(path.join(d, "cv"), /^main_(?!example).*\.tex$/),
      covers: countFiles(path.join(d, "cover_letters"), /^cover_(?!example).*\.tex$/),
    },
    tracker: {
      total: tracker.length, byStatus: countBy(tracker.map((r) => r.status)),
      recent: tracker.slice(-8).reverse().map((r) => ({ company: r.company, role: r.role, status: r.status, date: r.date || r.applied || "" })),
      rows: tracker.map((r) => ({
        source: "aio", date: r.date, company: r.company, role: r.role, score: r.fit_rating, status: r.status, notes: r.notes,
        channel: r.channel, deadline: r.deadline, pdf: !!r.cv_file,
      })).reverse(),
    },
  };
}

// External processes touching either repo (not started by us).
function externalProcs() {
  return new Promise((resolve) => {
    execFile("ps", ["-axo", "pid=,etime=,command="], { maxBuffer: 4e6 }, (err, out) => {
      if (err) return resolve([]);
      const ours = new Set([...jobs.values()].filter((j) => j.proc).map((j) => j.pid));
      const cands = out.split("\n").map((l) => l.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/)).filter(Boolean)
        .map(([, pid, etime, cmd]) => ({ pid: +pid, etime, cmd }))
        .filter((p) => p.pid !== process.pid && !ours.has(p.pid))
        .filter((p) => /^(node|bun|python3?)\s+\S+\.(mjs|js|py)\b/.test(p.cmd.replace(/^\S*\//, "")) || /^(\S*\/)?(claude|agy)(\s|$)/.test(p.cmd));
      if (!cands.length) return resolve([]);
      execFile("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", cands.map((c) => c.pid).join(",")], (e2, out2) => {
        const cwd = {}; let cur;
        for (const l of (out2 || "").split("\n")) { if (l[0] === "p") cur = +l.slice(1); if (l[0] === "n") cwd[cur] = l.slice(1); }
        resolve(cands.map((c) => {
          const dir = cwd[c.pid] || "";
          const repo = Object.entries(REPOS).find(([, r]) => dir === r.dir || dir.startsWith(r.dir + "/"))?.[0] || (dir === ROOT ? "root" : null);
          const tokens = String(c.cmd || "").split(/\s+/);
          const names = [path.basename(tokens[0] || ""), path.basename(tokens[1] || "")];
          const isClaude = names.includes("claude");
          // Claude and agy are interactive agent sessions — never SIGTERM them from the dashboard.
          const isInteractive = names.some((n) => /^(claude|agy)(\.(mjs|js))?$/.test(n));
          return { ...c, cwd: dir, repo, isClaude, isInteractive };
        }).filter((c) => c.repo));
      });
    });
  });
}

const ACTIVE_JOB_STATUSES = new Set(["running", "waiting", "stopping", "finishing"]);
function history() {
  const txt = read(HISTORY) || "";
  const byId = new Map();
  for (const l of txt.trim().split("\n").filter(Boolean)) { try { const r = JSON.parse(l); if (r?.id) { byId.delete(r.id); byId.set(r.id, r); } } catch {} }
  return [...byId.values()].slice(-40).reverse().map((r) => {
    const live = jobs.get(r.id);
    if ((r.status === "running" || r.status === "stopping") && (!live || !ACTIVE_JOB_STATUSES.has(live.status))) {
      return { ...r, status: "stopped" };
    }
    return r;
  });
}

// ---------- HTTP ----------
function json(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}

// ---------- JSON Resume export ----------
// Maps the active base resume (plain text) plus the facts added in this app into
// JSON Resume v1.0.0 (https://jsonresume.org/schema/). Only standard top-level
// fields are emitted because the schema forbids additional properties at the root;
// dashboard-only details live in meta["x-job-search-control"].

const MONTH_NUM = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };

// Free-text dates ("Jan 2020 – Present", "2019 - 2021", "2024-06") -> JSON Resume
// ISO 8601 fragments (YYYY, YYYY-MM or YYYY-MM-DD).
function jsonIsoRange(raw) {
  const t = cleanText(raw);
  if (!t) return {};
  const out = [];
  const re = /\b((?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b|\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?,?\s+((?:19|20)\d{2})\b|\b((?:19|20)\d{2})[-/](0?[1-9]|1[0-2])\b|\b((?:19|20)\d{2})\b/gi;
  for (const m of t.matchAll(re)) {
    if (m[1]) out.push(m[1]);
    else if (m[2]) out.push(`${m[3]}-${MONTH_NUM[m[2].slice(0, 3).toLowerCase()]}`);
    else if (m[4]) out.push(`${m[4]}-${String(Number(m[5])).padStart(2, "0")}`);
    else if (m[6]) out.push(m[6]);
  }
  if (!out.length) return {};
  if (out.length >= 2) return { startDate: out[0], endDate: out[1] };
  return { startDate: out[0] };
}

// Certificates require a full date (YYYY-MM-DD) in the schema, so only pass exact dates.
function jsonFullDate(raw) {
  const m = cleanText(raw).match(/\b((?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/);
  return m ? m[1] : "";
}

const ROLE_RE = /\b(engineer|developer|manager|analyst|intern|consultant|designer|lead|architect|scientist|director|officer|specialist|researcher|administrator|coordinator|associate|head|founder|owner|president|programmer|technician|strategist|accountant|marketer|editor|writer|teacher|professor)\b/i;
const DEGREE_RE = /\b(B\.?Sc\.?|M\.?Sc\.?|B\.?A\.?|M\.?A\.?|Ph\.?D\.?|MBA|Bachelor(?:'s)?|Master(?:'s)?|Doctorate|Associate(?:'s)?|Diploma|Certificate|High School)\b/i;
const DATE_PART = "(?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?\\s+)?(?:19|20)\\d{2}(?:[-/](?:0?[1-9]|1[0-2]))?";
const DATE_RANGE_RE = new RegExp(`\\(?\\s*${DATE_PART}\\s*(?:[-–—]|to)\\s*(?:${DATE_PART}|present|current|now)\\s*\\)?`, "gi");
const DATE_SINGLE_RE = new RegExp(`\\b(?:19|20)\\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])\\b|\\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?\\s+(?:19|20)\\d{2}\\b|\\(?\\b${DATE_PART}\\b\\)?`, "gi");

function stripResumeDates(raw) {
  return cleanText(String(raw || "")
    .replace(DATE_RANGE_RE, " ")
    .replace(/\b(?:present|current|now)\b/gi, " ")
    .replace(DATE_SINGLE_RE, " ")
    .replace(/\(\s*\)/g, " ")
    .replace(/^[\s|,–—-]+|[\s|,–—-]+$/g, ""));
}

function textLines(lines) {
  return (lines || [])
    .map((raw) => cleanText(String(raw || "").replace(/^[-•*]\s+/, "").replace(/[*_`~]/g, "")))
    .filter(Boolean);
}

// Split the resume text into canonical sections using the same headings the ATS
// check looks for (falls back to one "basics" bucket when there are no headings).
function resumeSections(text) {
  const sections = { basics: [] };
  let current = "basics";
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    const heading = cleanText(line.replace(/^#{1,6}\s*/, "").replace(/[*_`~]/g, "")).replace(/[:\s]+$/, "");
    let kind = null;
    if (line && heading && heading.length <= 64 && heading.split(/\s+/).length <= 6 && !/^[-•*]/.test(line)) {
      for (const [name, re] of ATS_SECTION_PATTERNS) {
        if (re.test(heading)) { kind = name; break; }
      }
    }
    if (kind) {
      current = kind;
      sections[current] = sections[current] || [];
      continue;
    }
    (sections[current] = sections[current] || []).push(raw);
  }
  return sections;
}

// Group resume lines into entries: a header line followed by prose and bullets.
function groupResumeEntries(lines) {
  const entries = [];
  let cur = null;
  for (const raw of lines || []) {
    const line = String(raw || "").trim();
    if (!line) continue;
    const bullet = /^[-•*]\s+/.test(line);
    const subheading = /^#{2,6}\s+/.test(line);
    const text = cleanText(line.replace(/^#{1,6}\s+/, "").replace(/^[-•*]\s+/, "").replace(/[*_`~]/g, ""));
    if (!text) continue;
    const hasDate = /(?:(?:19|20)\d{2}|present|current|now)/i.test(text);
    const headerLike = !bullet && (subheading || hasDate || (!cur && !entries.length));
    if ((subheading && cur) || (headerLike && (!cur || cur.body.length || cur.bullets.length))) {
      if (cur) entries.push(cur);
      cur = { header: text, body: [], bullets: [] };
    } else if (!cur) {
      cur = { header: text, body: [], bullets: [] };
    } else if (bullet) {
      cur.bullets.push(text);
    } else {
      cur.body.push(text);
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

function splitRoleAndCompany(raw) {
  const title = cleanText(raw);
  if (!title) return {};
  const parts = title.split(/\s+\|\s+|\s+[–—]\s+|\s+-\s+/).map(cleanText).filter(Boolean);
  if (parts.length >= 2) {
    const firstIsRole = ROLE_RE.test(parts[0]);
    const secondIsRole = ROLE_RE.test(parts[1]);
    if (firstIsRole && !secondIsRole) return { position: parts[0], name: parts.slice(1).join(" - ") };
    return { name: parts[0], position: parts.slice(1).join(" - ") };
  }
  const at = title.match(/^(.+?)\s+(?:at|@)\s+(.+)$/i);
  if (at) return { position: cleanText(at[1]), name: cleanText(at[2]) };
  if (ROLE_RE.test(title)) return { position: title, name: "" };
  return { name: title };
}

function parseWorkSection(lines) {
  return groupResumeEntries(lines).map((entry) => {
    const combined = cleanText([entry.header, ...entry.body].join(" "));
    const title = stripResumeDates(entry.header);
    const item = { ...splitRoleAndCompany(title), ...jsonIsoRange(combined) };
    const summary = stripResumeDates(entry.body.join(" "));
    if (summary) item.summary = summary;
    if (entry.bullets.length) item.highlights = entry.bullets;
    return item;
  }).filter((item) => item.name || item.position);
}

function parseEducationSection(lines) {
  return groupResumeEntries(lines).map((entry) => {
    const combined = cleanText([entry.header, ...entry.body].join(", "));
    const title = stripResumeDates(combined);
    const parts = title.split(/\s*\|\s*|\s*,\s*/).map(cleanText).filter(Boolean);
    let institution = title, studyType = "", area = "";
    if (parts.length >= 2) {
      const degreeIndex = parts.findIndex((part) => DEGREE_RE.test(part));
      if (degreeIndex >= 0 && degreeIndex < parts.length - 1) {
        const degreePart = parts[degreeIndex];
        institution = parts.slice(degreeIndex + 1).join(", ");
        area = parts.slice(0, degreeIndex).join(", ");
        const degreeMatch = degreePart.match(/^(B\.?Sc\.?|M\.?Sc\.?|B\.?A\.?|M\.?A\.?|Ph\.?D\.?|MBA|Bachelor(?:'s)?|Master(?:'s)?|Doctorate|Associate(?:'s)?|Diploma|Certificate|High School)\s*(?:in\s+|of\s+)?(.*)$/i);
        if (degreeMatch) {
          studyType = degreeMatch[1];
          if (degreeMatch[2]) area = cleanText([area, degreeMatch[2]].filter(Boolean).join(", "));
        } else {
          studyType = degreePart;
        }
      } else if (degreeIndex === parts.length - 1) {
        institution = parts.slice(0, degreeIndex).join(", ");
        studyType = parts[degreeIndex];
      }
    }
    const item = { institution, ...(area ? { area } : {}), ...(studyType ? { studyType } : {}), ...jsonIsoRange(combined) };
    if (entry.bullets.length) item.courses = entry.bullets;
    return item;
  }).filter((item) => item.institution);
}

function parseSkillsSection(lines) {
  const groups = new Map();
  for (const line of textLines(lines)) {
    const match = line.match(/^([^:]{2,40}):\s*(.+)$/);
    const label = match ? cleanText(match[1]) : "Skills";
    const values = (match ? match[2] : line).split(/[,;|]+|\s+\/\s+|\s{2,}/).map(cleanText)
      .filter((value) => value && value.length <= 60);
    if (!values.length) continue;
    const key = label.toLowerCase();
    if (!groups.has(key)) groups.set(key, { name: label, keywords: [] });
    const group = groups.get(key);
    for (const value of values) {
      if (!group.keywords.some((existing) => existing.toLowerCase() === value.toLowerCase())) group.keywords.push(value);
    }
  }
  return [...groups.values()];
}

function parseProjectsSection(lines) {
  const nonEmpty = (lines || []).map((line) => String(line || "").trim()).filter(Boolean);
  if (!nonEmpty.length) return [];
  if (nonEmpty.every((line) => /^[-•*]\s+/.test(line))) {
    return nonEmpty.map((raw) => {
      const text = cleanText(raw.replace(/^[-•*]\s+/, "").replace(/[*_`~]/g, ""));
      const match = text.match(/^([^:—–]{2,80})(?::|\s+[—–]\s+|\s+-\s+)(.+)$/);
      const name = cleanText(match ? match[1] : text);
      const description = cleanText(match ? match[2] : "");
      return { name, ...(description ? { description } : {}) };
    }).filter((item) => item.name);
  }
  return groupResumeEntries(lines).map((entry) => {
    const name = stripResumeDates(entry.header);
    const description = cleanText(entry.body.join(" "));
    const item = { name, ...(description ? { description } : {}), ...jsonIsoRange(entry.header) };
    if (entry.bullets.length) item.highlights = entry.bullets;
    return item;
  }).filter((item) => item.name);
}

function parseCertificatesSection(lines) {
  return textLines(lines).map((line) => {
    const parts = line.split(/\s+[—–|]\s+|\s+-\s+/).map(cleanText).filter(Boolean);
    const titled = parts.filter((part) => stripResumeDates(part));
    const name = stripResumeDates(titled[0] || line);
    const issuer = titled.length > 1 ? stripResumeDates(titled.slice(1).join(" — ")) : "";
    const date = jsonFullDate(line);
    return { name, ...(issuer ? { issuer } : {}), ...(date ? { date } : {}) };
  }).filter((item) => item.name);
}

function mergeWork(parsed, facts) {
  const out = [];
  const index = new Map();
  for (const item of [...parsed, ...facts]) {
    const key = cleanText(item.name).toLowerCase() || `position:${cleanText(item.position).toLowerCase()}`;
    if (!key) continue;
    if (!index.has(key)) {
      const copy = { ...item, highlights: [...(item.highlights || [])] };
      index.set(key, copy);
      out.push(copy);
      continue;
    }
    const current = index.get(key);
    for (const highlight of item.highlights || []) {
      if (highlight && !current.highlights.includes(highlight)) current.highlights.push(highlight);
    }
    if (!current.summary && item.summary) current.summary = item.summary;
    if (!current.position && item.position) current.position = item.position;
    if (!current.startDate && item.startDate) current.startDate = item.startDate;
    if (!current.endDate && item.endDate) current.endDate = item.endDate;
  }
  return out.map((item) => {
    const { highlights, ...rest } = item;
    return highlights.length ? { ...rest, highlights } : rest;
  });
}

function mergeSkills(parsed, facts) {
  const out = parsed.map((item) => ({ ...item, keywords: [...item.keywords] }));
  for (const fact of facts) {
    const key = cleanText(fact.name).toLowerCase();
    if (!key) continue;
    const existing = out.find((group) => group.name.toLowerCase() === key || group.keywords.some((word) => word.toLowerCase() === key));
    if (existing) {
      for (const word of fact.keywords || []) {
        if (word && !existing.keywords.some((current) => current.toLowerCase() === word.toLowerCase())) existing.keywords.push(word);
      }
      continue;
    }
    out.push({ ...fact, keywords: [...(fact.keywords || [])] });
  }
  return out.filter((group) => group.name || group.keywords.length);
}

function mergeProjects(parsed, facts) {
  const out = [];
  const index = new Map();
  for (const item of [...parsed, ...facts]) {
    const key = cleanText(item.name).toLowerCase();
    if (!key) continue;
    if (!index.has(key)) {
      const copy = { ...item, keywords: [...(item.keywords || [])], highlights: [...(item.highlights || [])] };
      index.set(key, copy);
      out.push(copy);
      continue;
    }
    const current = index.get(key);
    if (!current.description && item.description) current.description = item.description;
    for (const word of item.keywords || []) if (word && !current.keywords.includes(word)) current.keywords.push(word);
    for (const highlight of item.highlights || []) if (highlight && !current.highlights.includes(highlight)) current.highlights.push(highlight);
    if (!current.startDate && item.startDate) current.startDate = item.startDate;
    if (!current.endDate && item.endDate) current.endDate = item.endDate;
  }
  return out.map((item) => {
    const { keywords, highlights, ...rest } = item;
    return { ...rest, ...(keywords.length ? { keywords } : {}), ...(highlights.length ? { highlights } : {}) };
  });
}

function mergeCertificates(parsed, facts) {
  const out = [];
  const index = new Map();
  for (const item of [...parsed, ...facts]) {
    const key = cleanText(item.name).toLowerCase();
    if (!key) continue;
    if (!index.has(key)) { index.set(key, { ...item }); out.push(index.get(key)); continue; }
    const current = index.get(key);
    if (!current.issuer && item.issuer) current.issuer = item.issuer;
    if (!current.date && item.date) current.date = item.date;
  }
  return out;
}

function guessEmail(text) {
  return (String(text || "").match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) || [])[0] || "";
}

function guessPhone(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    for (const candidate of line.match(/(?:\+?\d[\d\s().-]{7,}\d)/g) || []) {
      const digits = candidate.replace(/\D/g, "");
      if (digits.length >= 10 && digits.length <= 15) return candidate.trim();
    }
  }
  return "";
}

function guessName(text) {
  const lines = String(text || "").split(/\r?\n/).slice(0, 15);
  for (const raw of lines) {
    const line = cleanText(raw.replace(/^#{1,6}\s*/, "").replace(/[*_`~]/g, "").replace(/^[|•-]\s*/, ""));
    if (!line || line.length > 64) continue;
    if (/@|https?:|www\.|\[|\]/.test(line)) continue;
    if (/\d{3,}/.test(line)) continue;
    if (/^(resume|curriculum vitae|cv|profile|contact|name)\b/i.test(line)) continue;
    if (/^(professional|work|education|skills|experience|summary|projects)\b/i.test(line) && line.split(/\s+/).length > 2) continue;
    if (DEGREE_RE.test(line) || ROLE_RE.test(line) || /\b(university|college|institute|school)\b/i.test(line)) continue;
    const words = line.split(/\s+/);
    if (words.length < 2 || words.length > 5) continue;
    if (!words.every((w) => /^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ.'’-]*$/.test(w))) continue;
    return line;
  }
  return "";
}

function fallbackName() {
  const txt = read(path.join(REPOS.aio.dir, "CLAUDE.md")) || "";
  const m = txt.match(/\*\*Name:\*\*\s*([^\n<]+)/);
  const name = m ? cleanText(m[1]) : "";
  return name && !/\[/.test(name) ? name : "";
}

function extractProfiles(text) {
  const t = String(text || "");
  const defs = [
    ["LinkedIn", /(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/([A-Za-z0-9_%-]+)/i, (u) => `https://www.linkedin.com/in/${u}`],
    ["GitHub", /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)/i, (u) => `https://github.com/${u}`],
    ["GitLab", /(?:https?:\/\/)?(?:www\.)?gitlab\.com\/([A-Za-z0-9_.-]+)/i, (u) => `https://gitlab.com/${u}`],
    ["Twitter", /(?:https?:\/\/)?(?:www\.)?(?:twitter|x)\.com\/([A-Za-z0-9_]+)/i, (u) => `https://x.com/${u}`],
    ["Stack Overflow", /stackoverflow\.com\/users\/(\d+)/i, (u) => `https://stackoverflow.com/users/${u}`],
  ];
  const seen = new Set();
  const out = [];
  for (const [network, re, toUrl] of defs) {
    const m = t.match(re);
    if (!m) continue;
    const username = m[1].replace(/[.,;:]+$/, "");
    if (!username || seen.has(network)) continue;
    seen.add(network);
    out.push({ network, username, url: toUrl(username) });
  }
  return out;
}

function extractWebsite(text) {
  const urls = String(text || "").match(/\bhttps?:\/\/[^\s<>"')\]]+/gi) || [];
  for (const raw of urls) {
    const candidate = raw.replace(/[.,;:]+$/, "");
    try {
      const u = new URL(candidate);
      if (!/(linkedin|github|gitlab|twitter|x|facebook|instagram|stackoverflow)\./i.test(u.hostname)) return u.toString();
    } catch {}
  }
  return "";
}

function sectionBody(text, headingRe) {
  const lines = String(text || "").split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => {
    const h = cleanText(line.replace(/^#{1,6}\s*/, "").replace(/[*_`~]/g, "")).replace(/[:\s]+$/, "");
    return h && h.length <= 60 && headingRe.test(h);
  });
  if (headingIndex < 0) return "";
  const out = [];
  for (let i = headingIndex + 1; i < lines.length; i++) {
    const line = cleanText(lines[i]);
    if (!line) {
      if (out.length) break;
      continue;
    }
    const raw = lines[i].trim();
    const looksHeading = /^#{1,6}\s+/.test(raw)
      || (line.length <= 60 && !/[.!?;]$/.test(line) && /^(summary|profile|experience|education|skills|projects|certifications?|awards?|publications?|languages?|references?|contact)\b/i.test(line));
    if (looksHeading) break;
    out.push(line);
    if (out.join(" ").length >= 900) break;
  }
  return cleanText(out.join(" ")).slice(0, 1200);
}

function buildJsonResume(baseText, facts, active) {
  const text = String(baseText || "");
  const items = Array.isArray(facts) ? facts.filter((f) => f && typeof f === "object") : [];
  const by = (type) => items.filter((f) => f.type === type);
  const sections = resumeSections(text);
  const sectionLines = (name) => textLines(sections[name] || []);

  const basics = {
    name: guessName(text) || fallbackName(),
    summary: sectionBody(text, /^(?:professional\s+)?(?:summary|profile|objective|about(?:\s+me)?)$/i) || cleanText((sections.Summary || []).join(" ")).slice(0, 1200),
  };
  const email = guessEmail(text);
  const phone = guessPhone(text);
  const website = extractWebsite(text);
  const profiles = extractProfiles(text);
  if (email) basics.email = email;
  if (phone) basics.phone = phone;
  if (website) basics.url = website;
  if (profiles.length) basics.profiles = profiles;

  // Experience facts are one bullet each, grouped by employer. Parsed resume
  // entries and facts are merged so the same job is never listed twice.
  const workByEmployer = new Map();
  for (const f of by("experience")) {
    const employer = cleanText(f.employer);
    if (!employer) continue;
    if (!workByEmployer.has(employer)) workByEmployer.set(employer, { highlights: [], dates: [] });
    const bucket = workByEmployer.get(employer);
    const detail = cleanText(f.detail || f.title);
    if (detail) bucket.highlights.push(detail);
    if (cleanText(f.date)) bucket.dates.push(cleanText(f.date));
  }
  const factWork = [...workByEmployer].map(([name, bucket]) => ({
    name,
    ...jsonIsoRange(bucket.dates[0] || ""),
    highlights: bucket.highlights,
  }));
  const work = mergeWork(parseWorkSection(sections.Experience || []), factWork);

  const education = parseEducationSection(sections.Education || []);

  const factSkills = by("skill").map((f) => {
    const name = cleanText(f.title);
    const detail = cleanText(f.detail);
    return { name, ...(detail ? { keywords: [detail] } : {}) };
  }).filter((skill) => skill.name);
  const skills = mergeSkills(parseSkillsSection(sections.Skills || []), factSkills);

  const factProjects = by("project").map((f) => {
    const name = cleanText(f.title);
    const detail = cleanText(f.detail);
    const keywords = cleanText(f.tools).split(/,|;|\s+\/\s+/).map(cleanText).filter(Boolean);
    return { name, ...(detail ? { description: detail } : {}), ...(keywords.length ? { keywords } : {}), ...jsonIsoRange(f.date) };
  }).filter((project) => project.name);
  const projects = mergeProjects(parseProjectsSection(sections.Projects || []), factProjects);

  const factCertificates = by("certification").map((f) => {
    const name = cleanText(f.title);
    const issuer = cleanText(f.detail);
    const date = jsonFullDate(f.date);
    return { name, ...(issuer ? { issuer } : {}), ...(date ? { date } : {}) };
  }).filter((certificate) => certificate.name);
  const certificates = mergeCertificates(parseCertificatesSection(sections.Certifications || []), factCertificates);

  const awards = sectionLines("Awards").map((line) => {
    const date = jsonIsoRange(line).startDate;
    return { title: stripResumeDates(line), ...(date ? { date } : {}) };
  }).filter((award) => award.title);
  const publications = sectionLines("Publications").map((line) => ({ name: stripResumeDates(line) })).filter((item) => item.name);
  const languages = sectionLines("Languages").flatMap((line) => {
    const parseLanguage = (part) => {
      const value = cleanText(part);
      if (!value) return [];
      const match = value.match(/^(.+?)\s*[\(,]\s*([^)]+)\)?$/);
      return [{ language: cleanText(match ? match[1] : value), ...(match ? { fluency: cleanText(match[2]) } : {}) }];
    };
    const commaParts = line.split(/[,;]+/).map(cleanText).filter(Boolean);
    return commaParts.length > 1 && commaParts.every((part) => /\([^)]*\)/.test(part))
      ? commaParts.flatMap(parseLanguage)
      : parseLanguage(line);
  }).filter((item) => item.language);
  const interests = sectionLines("Interests").map((line) => ({ name: stripResumeDates(line) })).filter((item) => item.name);
  const references = sectionLines("References").map((line) => ({ reference: line }));

  const otherFacts = by("other").map((f) => ({ title: cleanText(f.title), detail: cleanText(f.detail) })).filter((f) => f.title || f.detail);

  return {
    "$schema": "https://raw.githubusercontent.com/jsonresume/resume-schema/v1.0.0/schema.json",
    basics,
    work,
    volunteer: [],
    education,
    awards,
    certificates,
    publications,
    skills,
    languages,
    interests,
    references,
    projects,
    meta: {
      version: "v1.0.0",
      lastModified: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      "x-job-search-control": {
        exportedAt: new Date().toISOString(),
        baseResume: active ? { filename: active.filename || "", uploadedAt: active.created_at || null } : null,
        additionalFacts: otherFacts,
      },
    },
  };
}

function jsonResumeFilename(resume) {
  const slug = cleanText(resume?.basics?.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return slug ? `${slug}-resume.json` : "resume.json";
}

// ---------- ATS readability check ----------

function resolveAtsPdf() {
  try {
    const active = getActiveBaseResume().active;
    if (active) {
      const file = getBaseResumeFile(active.id);
      if (file && file.ext === ".pdf" && fs.existsSync(file.absPath)) return file.absPath;
    }
  } catch {}
  const bestCv = path.join(REPOS.aio.dir, "cv", "main_best.pdf");
  return fs.existsSync(bestCv) ? bestCv : null;
}

const ATS_SECTION_PATTERNS = [
  ["Summary", /^(?:professional\s+)?(?:summary|profile|objective|about(?:\s+me)?)$/i],
  ["Experience", /^(?:(?:work|professional|employment|career|relevant|industry|leadership)\s+)?(?:experience|history)(?:\s+history)?(?:\s*(?:&|and|\/)\s*(?:projects?|education|skills))?$/i],
  ["Education", /^(?:education|academic\s+background)(?:\s*(?:&|and|\/)\s*(?:training|certifications?))?$/i],
  ["Skills", /^(?:(?:technical|core|key|professional)\s+)?(?:skills|competencies|technologies|proficiencies)(?:\s*(?:&|and|\/)\s*[a-z ]+)?$/i],
  ["Projects", /^(?:personal\s+|independent\s+|selected\s+|key\s+)?projects?(?:\s*(?:&|and|\/)\s*[a-z ]+)?$/i],
  ["Certifications", /^(?:certifications?|certificates?|licenses?(?:\s*(?:&|and)\s*certifications?)?|certifications?\s*(?:&|and)\s*licenses?)$/i],
  ["Awards", /^(?:awards?|honors?|achievements?)(?:\s*(?:&|and)\s*[a-z ]+)?$/i],
  ["Publications", /^(?:publications?|papers?|research)(?:\s*(?:&|and)\s*[a-z ]+)?$/i],
  ["Languages", /^languages?(?:\s*(?:&|and)\s*[a-z ]+)?$/i],
  ["References", /^references?$/i],
];

function detectAtsSections(text) {
  const found = new Set();
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[-•*]\s/.test(line)) continue;
    const heading = cleanText(line.replace(/^#{1,6}\s*/, "").replace(/[*_`~]/g, "")).replace(/[:\s]+$/, "");
    if (!heading || heading.length > 64 || heading.split(/\s+/).length > 6) continue;
    for (const [name, re] of ATS_SECTION_PATTERNS) {
      if (re.test(heading)) found.add(name);
    }
  }
  return [...found];
}

async function runAtsCheck() {
  const warnings = [];
  const pdf = resolveAtsPdf();
  if (!pdf) {
    warnings.push("No PDF found. Upload a base resume PDF or build ai-job-search/cv/main_best.pdf first.");
    return { ok: false, sectionsFound: [], emailFound: false, phoneFound: false, wordCount: 0, pageCount: 0, warnings };
  }

  const extracted = await execCmd("pdftotext", ["-layout", pdf, "-"], 20000);
  if (!extracted.ok) {
    const detail = cleanText(extracted.stderr).slice(0, 300);
    warnings.push(`pdftotext failed${detail ? `: ${detail}` : "."} Install poppler-utils (pdftotext) to run this check.`);
    return { ok: false, sectionsFound: [], emailFound: false, phoneFound: false, wordCount: 0, pageCount: 0, warnings };
  }

  const text = extracted.stdout || "";
  const wordCount = (text.match(/\S+/g) || []).length;
  const emailFound = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text);
  const phoneFound = Boolean(guessPhone(text));
  const sectionsFound = detectAtsSections(text);

  let pageCount = 0;
  const info = await execCmd("pdfinfo", [pdf], 10000);
  if (info.ok) {
    const m = info.stdout.match(/^Pages:\s+(\d+)/m);
    if (m) pageCount = Number(m[1]) || 0;
  }
  if (!pageCount) {
    const formFeeds = (text.match(/\f/g) || []).length;
    pageCount = wordCount ? Math.max(1, formFeeds || 1) : 0;
  }

  if (!text.trim()) {
    warnings.push("No text could be extracted — this PDF may be a scanned image. Export a text-based PDF instead.");
  } else {
    if (!emailFound) warnings.push("No email address was found in the extracted text.");
    if (!phoneFound) warnings.push("No phone number was found in the extracted text.");
    for (const required of ["Experience", "Education", "Skills"]) {
      if (!sectionsFound.includes(required)) warnings.push(`No “${required}” section heading was detected — use a plain heading like “${required}”.`);
    }
    if (!sectionsFound.length) warnings.push("No standard section headings were detected. ATS parsers rely on headings such as Experience, Education and Skills.");
    if (wordCount < 120) warnings.push(`Only ${wordCount} words were extracted — the resume may be too short or its text layer may be broken.`);
    if (pageCount > 2) warnings.push(`${pageCount} pages — many recruiters and ATS parsers prefer a 1–2 page resume.`);
  }

  return { ok: Boolean(text.trim()), sectionsFound, emailFound, phoneFound, wordCount, pageCount, warnings };
}

// ---------- Cover letter drafting ----------
// Drafts a clean, tailored letter from the active base resume + profile facts and
// saves it as a versioned cover_letter_vN.md inside the job's application folder.

function normalizeTone(raw) {
  const t = String(raw || "").toLowerCase().trim();
  if (/(enthusiast|warm|friendly|excited|personable)/.test(t)) return "warm";
  if (/(concise|short|brief|direct|punchy)/.test(t)) return "concise";
  if (/(formal|traditional|conservative|corporate)/.test(t)) return "formal";
  return "professional";
}

function coverLetterDir(app) {
  const abs = path.resolve(ROOT, String(app?.folder_path || ""));
  const rel = path.relative(APPS_DIR, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Application folder is outside local-data/applications");
  }
  return abs;
}

function nextCoverLetterName(dirAbs) {
  let max = 0;
  try {
    for (const name of fs.readdirSync(dirAbs)) {
      const m = name.match(/^cover_letter_v(\d+)\.md$/i);
      if (m) max = Math.max(max, Number(m[1]) || 0);
    }
  } catch {}
  return `cover_letter_v${max + 1}.md`;
}

function listCoverLetters(app) {
  try {
    const dir = coverLetterDir(app);
    return fs.readdirSync(dir)
      .filter((name) => /^cover_letter_v\d+\.md$/i.test(name))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        return { name, size: st.size, updatedAt: st.mtime.toISOString() };
      })
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
  } catch {
    return [];
  }
}

function saveCoverLetterContent(app, content) {
  const dir = coverLetterDir(app);
  fs.mkdirSync(dir, { recursive: true });
  const name = nextCoverLetterName(dir);
  const abs = path.join(dir, name);
  const text = String(content || "").trim();
  if (!text) throw new Error("Cover letter content is empty");
  fs.writeFileSync(abs, text.endsWith("\n") ? text : `${text}\n`, "utf8");
  return { absPath: abs, fileName: name, filePath: path.relative(ROOT, abs).split(path.sep).join("/") };
}

const RESUME_TECH_TERMS = [
  "JavaScript", "TypeScript", "Python", "Go", "Rust", "Java", "C++", "C#", "Ruby", "PHP", "Swift", "Kotlin", "Scala", "Bash", "SQL", "NoSQL",
  "PostgreSQL", "MySQL", "MongoDB", "Redis", "Elasticsearch", "DynamoDB", "SQLite",
  "React", "Next.js", "Angular", "Vue", "Node.js", "Express", "FastAPI", "Django", "Flask", "Spring Boot", "Tailwind CSS",
  "Docker", "Kubernetes", "Helm", "Terraform", "Ansible", "Packer", "AWS", "Azure", "GCP", "Linux", "Git", "GitHub Actions", "GitLab CI", "Jenkins", "ArgoCD", "CI/CD",
  "Prometheus", "Grafana", "Datadog", "Nginx", "Vault", "CloudFormation",
  "GraphQL", "REST", "gRPC", "Kafka", "RabbitMQ", "Spark", "Hadoop", "Pandas", "NumPy", "TensorFlow", "PyTorch", "Machine Learning", "Agile", "Scrum",
];

function extractSkillsFromResumeText(baseText) {
  const words = new Map();
  const add = (raw) => {
    const w = cleanText(raw).replace(/^[•*-]\s*/, "");
    if (!w || w.length < 2 || w.length > 40) return;
    const key = w.toLowerCase();
    if (!words.has(key)) words.set(key, w);
  };
  const sections = resumeSections(baseText);
  for (const group of parseSkillsSection(sections.Skills || [])) {
    for (const kw of group.keywords) add(kw);
  }
  const text = String(baseText || "");
  for (const term of RESUME_TECH_TERMS) {
    const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    if (new RegExp(`(?<![a-z0-9_])${esc}(?![a-z0-9_+#])`, "i").test(text)) add(term);
  }
  return [...words.values()];
}

function coverSkillWords(baseText, facts) {
  const words = new Map();
  const add = (raw) => {
    const w = cleanText(raw).replace(/^[•*-]\s*/, "");
    if (!w || w.length > 40) return;
    const key = w.toLowerCase();
    if (!words.has(key)) words.set(key, w);
  };
  for (const kw of extractSkillsFromResumeText(baseText)) add(kw);
  for (const f of Array.isArray(facts) ? facts : []) {
    if (f?.type === "skill" && f.title) add(f.title);
    if (f?.type === "project" && f.tools) String(f.tools).split(/[,;/]+/).forEach(add);
  }
  return [...words.values()];
}

function matchedCoverSkills(baseText, facts, jobDescription, limit = 6) {
  const jd = String(jobDescription || "").toLowerCase();
  if (!jd.trim()) return [];
  const scored = [];
  for (const word of coverSkillWords(baseText, facts)) {
    const w = word.toLowerCase();
    if (!w || w.length < 2) continue;
    const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![a-z0-9+#])${escaped}(?![a-z0-9+#])`, "i");
    const at = jd.search(re);
    if (at >= 0) scored.push({ word, at });
  }
  scored.sort((a, b) => a.at - b.at);
  const seen = new Set();
  return scored.filter(({ word }) => {
    const key = word.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit).map((s) => s.word);
}

function coverHighlights(baseText, limit = 3) {
  const sections = resumeSections(baseText);
  const out = [];
  for (const entry of parseWorkSection(sections.Experience || [])) {
    for (const raw of entry.highlights || []) {
      const text = cleanText(raw).replace(/\.$/, "");
      if (text && !out.includes(text)) out.push(text);
    }
    if (out.length < limit && entry.summary) {
      const text = cleanText(entry.summary).replace(/\.$/, "");
      if (text && !out.includes(text)) out.push(text);
    }
  }
  return out.slice(0, limit);
}

function joinList(items) {
  const list = (items || []).filter(Boolean);
  if (!list.length) return "";
  if (list.length === 1) return list[0];
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

function sentenceCase(raw) {
  const t = cleanText(raw);
  if (!t) return "";
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function firstPersonAction(raw) {
  const t = cleanText(raw).replace(/\.$/, "");
  if (!t) return "";
  if (/^i\b/i.test(t)) return t.replace(/^i\b/, "I");
  if (/^[A-Z]{2,}/.test(t)) return t; // keep acronyms (AWS, SQL…)
  return t.charAt(0).toLowerCase() + t.slice(1);
}

function generateCoverLetter({ baseText, facts, company, role, url, jobDescription, tone, customNotes }) {
  const targetRole = cleanText(role) || "the advertised role";
  const org = cleanText(company);
  const orgPhrase = org || "your team";
  const jd = cleanText(jobDescription);
  const t = normalizeTone(tone);
  const name = guessName(baseText) || fallbackName();
  const email = guessEmail(baseText);
  const phone = guessPhone(baseText);
  const website = extractWebsite(baseText);
  const summary = sectionBody(baseText, /^(?:professional\s+)?(?:summary|profile|objective|about(?:\s+me)?)$/i);
  const skills = matchedCoverSkills(baseText, facts, jd);
  const highlights = coverHighlights(baseText, 3);
  const skillPhrase = joinList(skills.slice(0, 4));

  const opening = {
    professional: `I am writing to apply for the ${targetRole} role at ${orgPhrase}.${skillPhrase ? ` My background in ${skillPhrase} aligns closely with what the role calls for.` : ""}`,
    warm: `I was genuinely excited to see the ${targetRole} opening at ${orgPhrase}, and I would love to bring my experience to your team.${skillPhrase ? ` Working with ${skillPhrase} is where I do my best work.` : ""}`,
    formal: `I am writing to express my interest in the ${targetRole} position at ${orgPhrase}.${skillPhrase ? ` I believe my experience with ${skillPhrase} makes me a strong candidate.` : ""}`,
    concise: `I would like to apply for the ${targetRole} role at ${orgPhrase}.${skillPhrase ? ` I bring hands-on experience with ${skillPhrase}.` : ""}`,
  }[t];

  const paragraphs = [opening];
  const proof = [];
  if (highlights.length) {
    const [first, second] = highlights;
    proof.push(`In my recent work, I ${firstPersonAction(first)}${second ? `, and I ${firstPersonAction(second)}` : ""}.`);
  } else if (summary) {
    proof.push(`${sentenceCase(summary).replace(/\.$/, "")}.`);
  }
  if (skillPhrase && jd) proof.push(`Your description highlights ${skillPhrase}, which I have used to deliver practical, measurable results.`);
  if (proof.length) paragraphs.push(proof.join(" "));

  if (cleanText(customNotes)) paragraphs.push(`${sentenceCase(customNotes).replace(/\.$/, "")}.`);

  paragraphs.push({
    professional: `I would welcome the opportunity to discuss how I can contribute to ${orgPhrase}. Thank you for your time and consideration.`,
    warm: `I would love the chance to talk about how I can help ${orgPhrase} build on this momentum. Thank you so much for your time.`,
    formal: `I would appreciate the opportunity to discuss my qualifications further and how I can contribute to ${orgPhrase}. Thank you for your consideration.`,
    concise: `I would be glad to discuss how I can help ${orgPhrase}. Thank you for your consideration.`,
  }[t]);

  const contact = [email, phone, website].filter(Boolean).join(" · ");
  const lines = [`# ${name || "Cover letter"}`];
  if (contact) lines.push("", contact);
  if (url) lines.push("", `Re: ${targetRole}${org ? ` at ${org}` : ""} — ${url}`);
  lines.push("", "Dear Hiring Manager,", "", ...paragraphs.flatMap((p) => [p, ""]), "Sincerely,", name || "");
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

function body(req, maxBytes = 1e5) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (d) => {
      if (settled) return;
      bytes += d.length;
      if (bytes > maxBytes) {
        const err = new Error(`Request body too large (max ${maxBytes} bytes)`);
        err.statusCode = 413;
        // Stop buffering but drain the rest of the request so the client can read the 413.
        chunks.length = 0;
        fail(err);
        req.resume();
        return;
      }
      chunks.push(d);
    });
    req.on("end", () => {
      if (settled) return;
      let parsed;
      try {
        const s = chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
        parsed = s ? JSON.parse(s) : {};
      } catch (e) {
        e.statusCode = 400;
        fail(e);
        return;
      }
      settled = true;
      resolve(parsed);
    });
    req.on("aborted", () => {
      const err = new Error("Request aborted");
      err.statusCode = 400;
      fail(err);
    });
    req.on("error", fail);
  });
}

// Read and parse a JSON body, turning oversize/invalid payloads into a real HTTP error
// instead of silently falling back to an empty object.
async function readBody(req, res, maxBytes = 1e5) {
  try {
    return { ok: true, body: await body(req, maxBytes) };
  } catch (e) {
    const status = Number(e?.statusCode) === 413 ? 413 : 400;
    if (!res.headersSent) {
      json(res, status, {
        error: status === 413
          ? `Request body too large (max ${maxBytes} bytes)`
          : "Invalid JSON body",
      });
    }
    return { ok: false, body: null };
  }
}

const AUTO_APPLY_BLOCKED_STATUS_RE = /^(?:applied|submitted|interview|offer|rejected|aplicad[oa]|enviad[oa]|entrevista|oferta|rechazad[oa])(?:\b|[\s(/_-]|$)/i;
function findAutoApplyBlockStatus(jobUrl) {
  const k = normUrl(jobUrl);
  if (!k) return null;
  try {
    const dbApp = listApplications().applications.find((a) => (a.norm_url || (a.url ? normUrl(a.url) : "")) === k);
    if (dbApp && AUTO_APPLY_BLOCKED_STATUS_RE.test(String(dbApp.status || "").trim())) {
      return String(dbApp.status).trim();
    }
  } catch {}
  try {
    const opsApps = mdTableRows(read(path.join(REPOS.ops.dir, "data/applications.md")), TRACKER_ALIASES);
    for (const r of opsApps) {
      const st = String(r.status || "").trim();
      if (!AUTO_APPLY_BLOCKED_STATUS_RE.test(st)) continue;
      if (extractUrls([r.url, r.applylink, r.notes].filter(Boolean).join(" ")).some((u) => normUrl(u) === k)) {
        return st;
      }
    }
  } catch {}
  return null;
}

const isObjectBody = (b) => b !== null && typeof b === "object" && !Array.isArray(b);

const server = http.createServer(async (req, res) => {
  try {
  // DNS-rebinding guard: only accept our own host header.
  const okHost = [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`];
  if (PORT === 80) okHost.push("127.0.0.1", "localhost", "[::1]");
  if (!okHost.includes(req.headers.host)) return json(res, 403, { error: "bad host" });
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname === "/") {
    const html = read(path.join(HERE, "index.html")).replace("__CC_TOKEN__", TOKEN);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(html);
  }

  if (req.method === "GET" && url.pathname === "/geist.css") {
    const css = read(path.join(HERE, "geist.css"));
    if (css == null) return json(res, 404, { error: "geist.css not found" });
    res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    return res.end(css);
  }

  if (url.pathname.startsWith("/api/")) {
    // Every API call (GET included — logs can hold personal data) must carry the page token.
    if (req.headers["x-cc-token"] !== TOKEN && url.searchParams.get("token") !== TOKEN) return json(res, 403, { error: "bad token" });

    if (req.method === "GET" && url.pathname === "/api/state") {
      const [procs] = await Promise.all([externalProcs()]);
      return json(res, 200, {
        now: Date.now(),
        repos: { aio: aioState(), ops: opsState() },
        opsShortlist: getFilteredShortlist(),
        skipped: Object.values(loadSkips()).filter((j) => !j.undone).sort((a, b) => b.at - a.at),
        jobs: [...jobs.values()].map((j) => ({ ...publicJob(j), tail: undefined })).reverse(),
        history: history(),
        tracking: getTrackingSummary(),
        external: procs,
      });
    }
    if (req.method === "GET" && url.pathname === "/api/pipeline") {
      const whereRaw = (url.searchParams.get("where") || "all").trim().toLowerCase();
      const where = ["india", "remote", "abroad"].includes(whereRaw) ? whereRaw : "all";
      const freshRaw = (url.searchParams.get("fresh") || "all").trim().toLowerCase();
      const days = { week: 7, month: 28 }[freshRaw] ?? Infinity;
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const rawLimit = Number(url.searchParams.get("limit"));
      const limit = url.searchParams.has("limit") && Number.isFinite(rawLimit) && rawLimit >= 0
        ? Math.min(Math.floor(rawLimit), 5000)
        : 500;
      const now = Date.now();
      const filtered = getAllOpenPipelineRows().filter((i) =>
        (where === "all" || i.region === where) &&
        (days === Infinity || (i.posted && Number.isFinite(Date.parse(i.posted)) && (now - Date.parse(i.posted)) / 864e5 <= days)) &&
        (!q || `${i.company} ${i.role} ${i.location}`.toLowerCase().includes(q))
      );
      return json(res, 200, { total: filtered.length, items: filtered.slice(0, limit) });
    }
    if (req.method === "POST" && url.pathname === "/api/ops-shortlist/clear") {
      setSetting("ops_ai_shortlist", null);
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/actions") {
      const models = await discoverConnectedModels();
      const caps = capsForProvider();
      return json(res, 200, { actions: ACTIONS, permissionModes: caps.permissionModes, effortLevels: caps.effortLevels, provider: getAgentProvider(), models, modelPrefs: ["smart", ...models.map((m) => m.id)] });
    }
    if (req.method === "GET" && url.pathname === "/api/models") {
      const models = await discoverConnectedModels(url.searchParams.get("refresh") === "1");
      const caps = capsForProvider();
      return json(res, 200, { provider: getAgentProvider(), models, permissionModes: caps.permissionModes, effortLevels: caps.effortLevels });
    }

    if (req.method === "GET" && url.pathname === "/api/stream") {
      const job = jobs.get(url.searchParams.get("id"));
      if (!job) return json(res, 404, { error: "no such job" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      for (const ev of job.tail) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      if (!ACTIVE_JOB_STATUSES.has(job.status)) { res.write(`event: end\ndata: {}\n\n`); listeners.delete(job.id); return res.end(); }
      if (!listeners.has(job.id)) listeners.set(job.id, new Set());
      listeners.get(job.id).add(res);
      req.on("close", () => {
        const set = listeners.get(job.id);
        if (!set) return;
        set.delete(res);
        if (!set.size) listeners.delete(job.id);
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/log") {
      const id = url.searchParams.get("id") || "";
      if (!/^[\w-]+$/.test(id)) return json(res, 400, { error: "bad id" });
      const txt = read(path.join(LOG_DIR, `${id}.log`));
      if (txt == null) return json(res, 404, { error: "no log" });
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(txt);
    }

    if (req.method === "GET" && url.pathname === "/api/base-resume") {
      try {
        return json(res, 200, getActiveBaseResume());
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/base-resume") {
      let b;
      try { b = await body(req, MAX_RESUME_BODY_BYTES); } catch (e) { return json(res, e?.statusCode || 400, { error: e?.message || "Invalid request body" }); }
      try {
        const rawFilename = String(b.filename || "").trim();
        if (b.dataBase64 !== undefined && b.dataBase64 !== null && String(b.dataBase64).trim() !== "") {
          const filename = rawFilename || "base-resume.pdf";
          const ext = path.extname(filename).toLowerCase();
          if (!ALLOWED_RESUME_EXTS.has(ext)) {
            return json(res, 400, { error: "Unsupported file type. Allowed: .pdf, .docx, .md, .txt, .tex" });
          }
          const buffer = decodeBase64Payload(b.dataBase64);
          saveBaseResume({ filename, buffer, text: typeof b.text === "string" ? b.text : undefined });
        } else if (typeof b.text === "string" && b.text.trim()) {
          const baseName = rawFilename || "base-resume.md";
          const rawExt = path.extname(baseName).toLowerCase();
          const ext = rawExt || ".md";
          if (!ALLOWED_RESUME_EXTS.has(ext)) {
            return json(res, 400, { error: "Unsupported file type. Allowed: .pdf, .docx, .md, .txt, .tex" });
          }
          const filename = rawExt ? baseName : `${baseName}.md`;
          if (Buffer.byteLength(b.text, "utf8") > MAX_RESUME_UPLOAD_BYTES) {
            return json(res, 413, { error: `Resume text exceeds ${MAX_RESUME_UPLOAD_BYTES / (1024 * 1024)} MB limit` });
          }
          saveBaseResume({ filename, text: b.text });
        } else {
          return json(res, 400, { error: "Provide a resume file (dataBase64) or pasted text" });
        }

        const state = getActiveBaseResume();
        if (b.seedOpsCv && fs.existsSync(REPOS.ops.dir)) {
          const opsCvPath = path.join(REPOS.ops.dir, "cv.md");
          const extracted = state.active?.extracted_text || "";
          if (!fs.existsSync(opsCvPath) && extracted.trim()) {
            fs.writeFileSync(opsCvPath, extracted.trim() + "\n", "utf8");
          }
        }
        return json(res, 200, { ok: true, ...state });
      } catch (e) {
        return json(res, e?.statusCode || 400, { error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/base-resume/file") {
      try {
        const rawId = url.searchParams.get("id");
        const targetId = rawId || getActiveBaseResume().active?.id;
        const file = targetId ? getBaseResumeFile(targetId) : null;
        if (!file) return json(res, 404, { error: "Base resume file not found" });
        const disp = url.searchParams.get("download") ? "attachment" : "inline";
        res.writeHead(200, {
          "content-type": contentTypeForExt(file.ext),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-disposition": `${disp}; filename="${safeHeaderFilename(file.filename, `base-resume${file.ext || ".txt"}`)}"`,
        });
        return fs.createReadStream(file.absPath).pipe(res);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/json-resume") {
      try {
        const active = getActiveBaseResume().active;
        const resume = buildJsonResume(active?.extracted_text || "", profile.list(), active);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-disposition": `attachment; filename="${safeHeaderFilename(jsonResumeFilename(resume), "resume.json")}"`,
        });
        return res.end(JSON.stringify(resume, null, 2));
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/ats-check") {
      try {
        return json(res, 200, await runAtsCheck());
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/cover-letter") {
      const parsed = await readBody(req, res, 2_000_000);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!b || typeof b !== "object") return json(res, 400, { error: "Invalid JSON body" });
      try {
        let application = null;
        const appId = Number(b.applicationId);
        if (Number.isInteger(appId) && appId > 0) {
          application = getApplication(appId);
          if (!application) return json(res, 404, { error: "Application not found" });
        } else {
          const company = String(b.company || "").trim();
          const role = String(b.role || "").trim();
          if (!company || !role) return json(res, 400, { error: "applicationId is required (or provide both company and role)" });
          application = upsertApplication({ company, role, url: b.url || "", source: "manual" });
        }

        const active = getActiveBaseResume().active;
        const baseText = active?.extracted_text || "";
        const provided = typeof b.content === "string" && b.content.trim() ? b.content : "";
        const content = provided || generateCoverLetter({
          baseText,
          facts: profile.list(),
          company: b.company || application.company,
          role: b.role || application.role,
          url: b.url || application.url,
          jobDescription: b.jobDescription || application.notes || "",
          tone: b.tone,
          customNotes: b.customNotes,
        });

        const saved = saveCoverLetterContent(application, content);
        const fresh = getApplication(application.id) || application;
        return json(res, 200, { ok: true, filePath: saved.filePath, fileName: saved.fileName, content, application: fresh });
      } catch (e) {
        return json(res, e?.statusCode || 400, { error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/cover-letter") {
      const appId = Number(url.searchParams.get("applicationId"));
      const application = Number.isInteger(appId) && appId > 0 ? getApplication(appId) : null;
      if (!application) return json(res, 404, { error: "Application not found" });
      return json(res, 200, { ok: true, files: listCoverLetters(application) });
    }

    if (req.method === "GET" && url.pathname === "/api/cover-letter/file") {
      try {
        const appId = Number(url.searchParams.get("applicationId"));
        const application = Number.isInteger(appId) && appId > 0 ? getApplication(appId) : null;
        if (!application) return json(res, 404, { error: "Application not found" });
        const name = path.basename(String(url.searchParams.get("name") || ""));
        if (!/^cover_letter_v\d+\.md$/i.test(name)) return json(res, 400, { error: "Invalid cover letter name" });
        const abs = path.join(coverLetterDir(application), name);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return json(res, 404, { error: "Cover letter not found" });
        const disp = url.searchParams.get("download") ? "attachment" : "inline";
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-disposition": `${disp}; filename="${safeHeaderFilename(name, "cover-letter.md")}"`,
        });
        return fs.createReadStream(abs).pipe(res);
      } catch (e) {
        return json(res, e?.statusCode || 400, { error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/tracking") {
      try {
        const status = url.searchParams.get("status") || "";
        const search = url.searchParams.get("search") || "";
        const data = listApplications({ status, search });
        return json(res, 200, { ...data, baseResume: getActiveBaseResume().active });
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/tracking/sync") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      try {
        const synced = syncFromFiles({ opsDir: REPOS.ops.dir, aioDir: REPOS.aio.dir, normUrlFn: normUrl });
        return json(res, 200, { ok: true, synced, ...listApplications() });
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/tracking/app") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!b || typeof b !== "object") return json(res, 400, { error: "Invalid JSON body" });
      if (!String(b.company || "").trim() || !String(b.role || "").trim()) {
        return json(res, 400, { error: "Company and role are required" });
      }
      try {
        const rawUrl = String(b.url || "").trim();
        const application = upsertApplication({
          company: b.company,
          role: b.role,
          url: rawUrl,
          normUrl: rawUrl ? normUrl(rawUrl) : "",
          source: b.source || "manual",
          status: b.status || "pending",
          score: b.score ?? "",
          location: b.location || "",
          notes: b.notes || "",
        });
        pushSheetWebhook({ action: "upsert", columns: SHEET_COLUMNS, row: sheetRowFromApp(application) }).catch(() => {});
        return json(res, 200, { ok: true, application });
      } catch (e) {
        return json(res, e?.statusCode || 400, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/tracking/status") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!b || typeof b !== "object") return json(res, 400, { error: "Invalid JSON body" });
      try {
        const application = updateApplicationStatus(b.id, { status: b.status, notes: b.notes });
        pushSheetWebhook({ action: "upsert", columns: SHEET_COLUMNS, row: sheetRowFromApp(application) }).catch(() => {});
        return json(res, 200, { ok: true, application });
      } catch (e) {
        return json(res, e?.statusCode || 400, { error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/sheet") {
      try {
        const includePending = url.searchParams.get("all") === "1";
        return json(res, 200, {
          config: getSheetConfig(),
          columns: SHEET_COLUMNS,
          rows: listSheetRows({ includePending }),
        });
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/sheet/config") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      try {
        const patch = {};
        if (b.sheetUrl !== undefined) {
          const rawUrl = String(b.sheetUrl || "").trim();
          if (rawUrl && !extractGoogleSheetInfo(rawUrl)) return json(res, 400, { error: "Valid Google Sheets URL required" });
          patch.sheetUrl = rawUrl;
        }
        if (b.webhookUrl !== undefined) {
          const wh = String(b.webhookUrl || "").trim();
          if (wh) {
            try {
              const u = new URL(wh);
              if (u.protocol !== "https:") throw 0;
            } catch { return json(res, 400, { error: "Apps Script webhook URL must start with https://" }); }
          }
          patch.webhookUrl = wh;
        }
        return json(res, 200, { ok: true, config: saveSheetConfig(patch) });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/sheet/sync") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (b !== null && b !== undefined && !isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      try {
        const resSync = await syncGoogleSheet(b?.sheetUrl);
        return json(res, 200, { ok: true, ...resSync, rows: listSheetRows({ includePending: Boolean(b?.includePending) }) });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/sheet/update") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      try {
        let row;
        if (b.id) {
          row = updateSheetRow(b.id, b);
        } else {
          if (!String(b.company || "").trim() || !String(b.role || "").trim()) {
            return json(res, 400, { error: "Company Name and Role are required" });
          }
          const rawUrl = String(b.url || "").trim();
          const app = upsertApplication({
            company: b.company,
            role: b.role,
            url: rawUrl,
            normUrl: rawUrl ? normUrl(rawUrl) : "",
            source: "manual",
            status: String(b.status || "applied").toLowerCase(),
            location: String(b.locationMode || ""),
            workMode: String(b.locationMode || ""),
            jdSummary: String(b.jdSummary || ""),
            referral: String(b.referral || "No"),
            referrer: String(b.referrer || ""),
            compensation: String(b.compensation || ""),
            nextStepDate: String(b.nextStepDate || ""),
            notes: String(b.notes || ""),
            appliedAt: b.dateApplied || null,
            followUpDone: b.followUpDone,
          });
          row = sheetRowFromApp(app);
        }
        pushSheetWebhook({ action: "upsert", columns: SHEET_COLUMNS, row }).catch(() => {});
        return json(res, 200, { ok: true, row });
      } catch (e) {
        return json(res, e?.statusCode || 400, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/sheet/push-all") {
      const cfg = getSheetConfig();
      if (!cfg.webhookUrl) return json(res, 400, { error: "Add an Apps Script Web App URL first to push automatically to Google Sheets." });
      const rows = listSheetRows();
      const pushed = await pushSheetWebhook({ action: "sync_all", columns: SHEET_COLUMNS, rows });
      if (!pushed.ok) return json(res, 502, { error: pushed.error || "Push failed" });
      return json(res, 200, { ok: true, count: rows.length, config: getSheetConfig() });
    }

    if (req.method === "GET" && url.pathname === "/api/sheet/export") {
      const format = (url.searchParams.get("format") || "csv").toLowerCase();
      const includePending = url.searchParams.get("all") === "1";
      const rows = listSheetRows({ includePending });
      if (format === "tsv") {
        res.writeHead(200, {
          "content-type": "text/tab-separated-values; charset=utf-8",
          "content-disposition": 'attachment; filename="job-applications-sheet.tsv"',
          "cache-control": "no-store",
        });
        return res.end(serializeSheetTsv(rows));
      }
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="job-applications-sheet.csv"',
        "cache-control": "no-store",
      });
      return res.end(serializeSheetCsv(rows));
    }

    if (req.method === "POST" && url.pathname === "/api/tracking/resume") {
      let b;
      try { b = await body(req, MAX_RESUME_BODY_BYTES); } catch (e) { return json(res, e?.statusCode || 400, { error: e?.message || "Invalid request body" }); }
      try {
        const appId = Number(b.applicationId);
        if (!Number.isInteger(appId) || appId <= 0 || !getApplication(appId)) {
          return json(res, 404, { error: "Application not found" });
        }
        const notes = String(b.notes || "").trim();
        const markSent = Boolean(b.markSent);
        let application;

        if (b.useBaseResume) {
          const active = getActiveBaseResume().active;
          if (!active) return json(res, 404, { error: "No active base resume uploaded yet" });
          const baseFile = getBaseResumeFile(active.id);
          if (!baseFile) return json(res, 404, { error: "Active base resume file not found on disk" });
          application = attachResumeVersion(appId, {
            filename: b.filename || baseFile.filename,
            sourcePath: baseFile.absPath,
            baseResumeId: active.id,
            notes: notes || "Base resume",
            markSent,
          });
        } else if (b.useBestCv) {
          const bestCvPath = path.join(REPOS.aio.dir, "cv", "main_best.pdf");
          if (!fs.existsSync(bestCvPath)) {
            return json(res, 404, { error: "Best CV (ai-job-search/cv/main_best.pdf) not found" });
          }
          application = attachResumeVersion(appId, {
            filename: b.filename || "main_best.pdf",
            sourcePath: bestCvPath,
            notes: notes || "Best CV",
            markSent,
          });
        } else {
          const filename = String(b.filename || "resume.pdf").trim() || "resume.pdf";
          const ext = path.extname(filename).toLowerCase() || ".pdf";
          if (!ALLOWED_RESUME_EXTS.has(ext)) {
            return json(res, 400, { error: "Unsupported file type. Allowed: .pdf, .docx, .md, .txt, .tex" });
          }
          const buffer = decodeBase64Payload(b.dataBase64);
          application = attachResumeVersion(appId, {
            filename: path.extname(filename) ? filename : `${filename}.pdf`,
            buffer,
            notes,
            markSent,
          });
        }
        return json(res, 200, { ok: true, application });
      } catch (e) {
        return json(res, e?.statusCode || 400, { error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/tracking/resume/file") {
      try {
        const file = getResumeVersionFile(url.searchParams.get("id"));
        if (!file) return json(res, 404, { error: "Resume version not found" });
        const contentType = contentTypeForExt(file.ext);
        const disp = url.searchParams.get("download") ? "attachment" : "inline";
        res.writeHead(200, {
          "content-type": contentType,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-disposition": `${disp}; filename="${safeHeaderFilename(file.filename, `resume${file.ext || ".pdf"}`)}"`,
        });
        return fs.createReadStream(file.absPath).pipe(res);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/best-cv") {
      const d = REPOS.aio.dir;
      const m = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return null; } };
      const pdfPath = path.join(d, "cv", "main_best.pdf");
      const pdf = m(pdfPath);
      // Newest change to anything the CV is built from.
      const profileAt = Math.max(...[path.join(d, "CLAUDE.md"), path.join(d, ".claude/skills/job-application-assistant/01-candidate-profile.md"),
        path.join(d, "cv", "main_example.tex"), path.join(ROOT, "local-data", "base-resume", "base-resume.txt"),
        path.join(REPOS.ops.dir, "cv.md"), path.join(HERE, "profile", "facts.json")].map(m).filter(Boolean));
      const log = read(path.join(d, "cv", "main_best.log")) || "";
      let pages = +((log.match(/Output written on .*?\((\d+) pages?/) || [])[1] || 0) || null;
      if (!pages && pdf) {
        const info = await execCmd("pdfinfo", [pdfPath], 10000);
        if (info.ok) {
          const pm = info.stdout.match(/^Pages:\s+(\d+)/m);
          if (pm) pages = Number(pm[1]) || null;
        }
        if (!pages) {
          const txt = await execCmd("pdftotext", ["-layout", pdfPath, "-"], 20000);
          if (txt.ok) {
            const formFeeds = (txt.stdout.match(/\f/g) || []).length;
            pages = formFeeds || (txt.stdout.trim() ? 1 : null);
          }
        }
      }
      const job = [...jobs.values()].find((j) => j.actionId === "aio-best-cv" && j.proc);
      const last = [...jobs.values(), ...history()].filter((j) => j.actionId === "aio-best-cv").sort((a, b) => b.startedAt - a.startedAt)[0];
      return json(res, 200, { exists: !!pdf, builtAt: pdf, profileAt, stale: !!pdf && profileAt > pdf, pages, running: job?.id || null,
        lastCost: last?.costUsd ?? null, lastStatus: last?.status || null });
    }

    if (req.method === "GET" && url.pathname === "/api/best-cv/file") {
      const file = path.join(REPOS.aio.dir, "cv", "main_best.pdf");
      if (!fs.existsSync(file)) return json(res, 404, { error: "No CV built yet" });
      const name = ((read(path.join(REPOS.aio.dir, "CLAUDE.md")) || "").match(/\*\*Name:\*\*\s*([^\n<]+)/) || [])[1]?.trim().replace(/[^\w .-]/g, "") || "My";
      const fname = `${name.replace(/\s+/g, "_")}_CV.pdf`;
      res.writeHead(200, { "content-type": "application/pdf", "cache-control": "no-store",
        "content-disposition": `${url.searchParams.get("download") ? "attachment" : "inline"}; filename="${fname}"` });
      return fs.createReadStream(file).pipe(res);
    }

    if (req.method === "GET" && url.pathname === "/api/usage") {
      const runs = [];
      const seenRunIds = new Set();
      for (const r of [...history(), ...[...jobs.values()].map(publicJob)]) {
        if (r?.id) { if (seenRunIds.has(r.id)) continue; seenRunIds.add(r.id); }
        runs.push(r);
      }
      return json(res, 200, { sessions: usageReport({ ...REPOS, cvb: { dir: CV_DIR } }, runs) });
    }

    if (req.method === "GET" && url.pathname === "/api/profile") {
      const strip = (t) => (t || "").replace(/<!-- job-search-control:[\w-]+ -->[\s\S]*?<!-- \/job-search-control:[\w-]+ -->\n?/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/^---\n[\s\S]*?\n---\n/, "");
      return json(res, 200, {
        facts: profile.list(),
        employers: profile.employers(),
        gaps: profile.skillGaps(),
        files: Object.fromEntries(Object.entries(profile.files).map(([k, f]) => [k, { tool: f.tool, label: f.label, exists: fs.existsSync(f.path) }])),
        current: { aio: strip(profile.read("aioProfile")), ops: strip(profile.read("opsCv")) },
      });
    }

    if (req.method === "GET" && url.pathname === "/api/profile/resume-skills") {
      const base = getActiveBaseResume();
      const active = base?.active || null;
      if (!active || !String(active.extracted_text || "").trim()) {
        return json(res, 404, { error: "Upload a base resume with readable text first." });
      }
      const normKey = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9+#]/g, "");
      const saved = new Set(profile.list().filter((x) => x.type === "skill").map((x) => normKey(x.title)));
      const skills = extractSkillsFromResumeText(active.extracted_text).map((name) => ({
        name,
        alreadyAdded: saved.has(normKey(name)),
      }));
      return json(res, 200, { ok: true, filename: active.filename, skills });
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/profile/")) {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      try {
        const op = url.pathname.slice("/api/profile/".length);
        const r = op === "add" ? (Array.isArray(b.facts) ? profile.addMany(b.facts) : profile.add(b.fact))
          : op === "update" ? profile.update(String(b.id), b.fact)
          : op === "remove" ? profile.remove(String(b.id))
          : op === "sync" ? profile.sync() : null;
        if (!r) return json(res, 404, { error: "unknown profile action" });
        return json(res, 200, { ok: true, results: r.results });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }

    if (req.method === "GET" && url.pathname === "/api/report") {
      const name = url.searchParams.get("name") || "";
      if (!/^\d{3}-[\w.-]+\.md$/.test(name) || name.includes("..")) return json(res, 400, { error: "bad report name" });
      const txt = read(path.join(REPOS.ops.dir, "reports", name));
      if (txt == null) return json(res, 404, { error: "Report not found" });
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end(txt);
    }

    if (req.method === "GET" && url.pathname === "/api/providers") {
      return json(res, 200, { providers: loadProviders() });
    }

    if (req.method === "POST" && url.pathname === "/api/providers") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const list = loadProviders();
      if (b.op === "add") {
        const name = String(b.name || "").trim().slice(0, 80);
        const category = String(b.category || "Custom").trim().slice(0, 40);
        let pUrl;
        try {
          const u = new URL(String(b.url || "").trim());
          if (!/^https?:$/.test(u.protocol)) throw 0;
          pUrl = u.toString();
        } catch { return json(res, 400, { error: "Valid http(s) URL is required" }); }
        if (!name) return json(res, 400, { error: "Provider name is required" });
        const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "provider"}-${Date.now().toString(36)}`;
        list.push({ id, name, url: pUrl, category, enabled: true });
        saveProviders(list);
        return json(res, 200, { ok: true, providers: list });
      }
      if (b.op === "toggle") {
        const item = list.find((p) => p.id === b.id);
        if (!item) return json(res, 404, { error: "Provider not found" });
        item.enabled = !item.enabled;
        saveProviders(list);
        return json(res, 200, { ok: true, providers: list });
      }
      if (b.op === "remove") {
        const next = list.filter((p) => p.id !== b.id);
        saveProviders(next);
        return json(res, 200, { ok: true, providers: next });
      }
      return json(res, 400, { error: "Unknown provider operation" });
    }

    if (req.method === "GET" && url.pathname === "/api/firecrawl-config") {
      return json(res, 200, await getFirecrawlStatus());
    }

    if (req.method === "POST" && url.pathname === "/api/firecrawl-config") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const clearing = Boolean(b.clear) || String(b.mode || "").trim().toLowerCase() === "none";
      try {
        saveFirecrawlEnv({
          mode: clearing ? undefined : b.mode,
          localUrl: clearing ? undefined : b.localUrl,
          url: clearing ? undefined : b.url,
          apiKey: clearing ? undefined : b.apiKey,
          firecrawlCloud: clearing ? undefined : b.firecrawlCloud,
          clear: clearing,
        });
        const status = await getFirecrawlStatus();
        try {
          if (clearing) {
            setSetting("firecrawl_config", null);
          } else {
            const prev = getSetting("firecrawl_config", null);
            const prevKey = prev && typeof prev === "object" && typeof prev.firecrawlApiKey === "string" ? prev.firecrawlApiKey : "";
            const providedKey = b.apiKey ? String(b.apiKey).trim() : "";
            const firecrawlApiKey = status.hasApiKey ? (providedKey || prevKey) : "";
            setSetting("firecrawl_config", {
              mode: status.mode,
              localUrl: status.localUrl,
              url: status.url,
              firecrawlCloud: status.firecrawlCloud,
              hasApiKey: status.hasApiKey,
              // Keep the key in SQLite so the dashboard survives an .env wipe;
              // only the masked value is ever returned to the browser.
              firecrawlApiKey,
            });
          }
        } catch {}
        let localStartResult = null;
        if (!clearing && (status.mode === "local" || status.mode === "auto") && status.firecrawlLocalInstalled && isLoopbackHost(status.localUrl)) {
          // Saving Local v2 / Auto brings up `firecrawl-local serve` automatically.
          localStartResult = await ensureFirecrawlLocalRunning({ localUrl: status.localUrl });
        } else if (clearing || status.mode === "cloud") {
          await stopFirecrawlLocal();
        }
        const nextStatus = await getFirecrawlStatus();
        return json(res, 200, { ok: true, ...nextStatus, localStartResult });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/firecrawl-local") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body || {};
      const op = String(b.op || "").trim().toLowerCase();
      if (op === "start") {
        const r = await ensureFirecrawlLocalRunning({ localUrl: b.localUrl === undefined ? undefined : String(b.localUrl) });
        return json(res, r.ok ? 200 : 400, { ok: r.ok, ...(await getFirecrawlStatus()), localStartResult: r });
      }
      if (op === "stop") {
        await stopFirecrawlLocal();
        return json(res, 200, { ok: true, ...(await getFirecrawlStatus()) });
      }
      return json(res, 400, { error: "Unknown op — use 'start' or 'stop'" });
    }

    if (req.method === "POST" && url.pathname === "/api/firecrawl-test") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const r = await testFirecrawlConnection({
        mode: b.mode,
        localUrl: b.localUrl,
        url: b.url,
        apiKey: b.apiKey,
      });
      return json(res, 200, r);
    }

    if (req.method === "GET" && url.pathname === "/api/tools-config") {
      return json(res, 200, await getToolsConfig());
    }

    if (req.method === "POST" && url.pathname === "/api/tools-config") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const op = String(b.op || "").trim();
      if (op === "mcp-toggle" || op === "plugin-toggle") {
        const name = String(b.name || "").trim();
        if (!/^[a-zA-Z0-9._-]+$/.test(name) || name === "." || name === "..") return json(res, 400, { error: "Invalid name" });
        if (!onPath("agy")) return json(res, 400, { error: "agy CLI is not installed" });
        const sub = op === "mcp-toggle" ? "mcp" : "plugin";
        const requested = b.enable ?? b.enabled;
        const on = requested === true || requested === 1 || requested === "1" || requested === "true";
        const action = on ? "enable" : "disable";
        const r = await execCmd("agy", [sub, action, name]);
        if (!r.ok) return json(res, 500, { error: r.stderr || r.stdout || `agy ${sub} ${action} failed` });
        try {
          const stateKey = op === "mcp-toggle" ? "mcp_states" : "plugin_states";
          const cur = getSetting(stateKey, {}) || {};
          cur[name] = on;
          setSetting(stateKey, cur);
        } catch {}
        return json(res, 200, await getToolsConfig());
      }
      if (op === "skill-toggle") {
        const name = String(b.name || "").trim();
        if (!/^[a-zA-Z0-9._-]+$/.test(name) || name === "." || name === "..") return json(res, 400, { error: "Invalid name" });
        const enable = b.enable === true || b.enable === 1 || b.enable === "1" || b.enable === "true";
        const enabledDir = path.join(ROOT, ".agents/skills");
        const disabledDir = path.join(ROOT, ".agents/skills-disabled");
        const enabledPath = path.join(enabledDir, name);
        const disabledPath = path.join(disabledDir, name);
        const present = (p) => {
          if (fs.existsSync(p)) return true;
          try { fs.lstatSync(p); return true; } catch { return false; }
        };
        fs.mkdirSync(disabledDir, { recursive: true });
        if (enable) {
          if (present(disabledPath) && !present(enabledPath)) {
            fs.renameSync(disabledPath, enabledPath);
          }
        } else {
          if (present(enabledPath) && !present(disabledPath)) {
            fs.renameSync(enabledPath, disabledPath);
          }
        }
        const disabledSkills = listSkills().filter((s) => !s.enabled).map((s) => s.name);
        setSetting("disabled_skills", disabledSkills);
        return json(res, 200, { ok: true, ...(await getToolsConfig()) });
      }
      if (op === "save-env") {
        const updates = {};
        const prev = getSetting("tools_config", {}) || {};
        const nextCfg = { ...(typeof prev === "object" && prev ? prev : {}) };
        if (b.agentProvider === "agy" || b.agentProvider === "claude") {
          if (getAgentProvider() !== b.agentProvider) {
            connectedModelsCache = null;
            connectedModelsPending = null;
          }
          updates.AGENT_PROVIDER = b.agentProvider;
          nextCfg.agentProvider = b.agentProvider;
        }
        if (b.browserEngine === "chrome" || b.browserEngine === "lightpanda") {
          updates.AGENT_BROWSER_ENGINE = b.browserEngine;
          nextCfg.browserEngine = b.browserEngine;
        }
        if (typeof b.lightpandaTelemetry === "boolean") {
          updates.LIGHTPANDA_DISABLE_TELEMETRY = b.lightpandaTelemetry ? "true" : "false";
          nextCfg.lightpandaTelemetry = b.lightpandaTelemetry;
        }
        if (typeof b.usajobsKey === "string") {
          const key = b.usajobsKey.trim();
          if (key) {
            updates.USAJOBS_API_KEY = key;
            nextCfg.usajobsApiKey = key;
          } else {
            updates.USAJOBS_API_KEY = "";
            delete nextCfg.usajobsApiKey;
          }
        }
        if (typeof b.usajobsEmail === "string") {
          const email = b.usajobsEmail.trim();
          if (email) {
            updates.USAJOBS_EMAIL = email;
            nextCfg.usajobsEmail = email;
          } else {
            updates.USAJOBS_EMAIL = "";
            delete nextCfg.usajobsEmail;
          }
        }
        if (typeof b.freehireUrl === "string") {
          const rawUrl = b.freehireUrl.trim();
          if (rawUrl) {
            let parsed;
            try { parsed = new URL(rawUrl); } catch { return json(res, 400, { error: "FREEHIRE_URL must be a valid URL" }); }
            if (!/^https?:$/.test(parsed.protocol)) return json(res, 400, { error: "FREEHIRE_URL must use http or https" });
            updates.FREEHIRE_URL = parsed.origin;
            nextCfg.freehireUrl = parsed.origin;
          } else {
            updates.FREEHIRE_URL = "";
            nextCfg.freehireUrl = "";
          }
        }
        if (typeof b.freehireToken === "string") {
          const token = b.freehireToken.trim();
          if (token) {
            updates.FREEHIRE_TOKEN = token;
            nextCfg.freehireToken = token;
          } else {
            updates.FREEHIRE_TOKEN = "";
            delete nextCfg.freehireToken;
          }
        }
        updateRootEnv(updates);
        setSetting("tools_config", nextCfg);
        const caps = capsForProvider();
        const models = updates.AGENT_PROVIDER ? await discoverConnectedModels(true) : undefined;
        return json(res, 200, { ok: true, ...(await getToolsConfig()), provider: getAgentProvider(), permissionModes: caps.permissionModes, effortLevels: caps.effortLevels, ...(models ? { models } : {}) });
      }
      return json(res, 400, { error: "Unknown op" });
    }

    if (req.method === "POST" && url.pathname === "/api/scrape-url") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const r = await scrapeJobsFromUrl(b.url, {
        useBrowser: b.useBrowser !== false,
        useFirecrawl: b.useFirecrawl !== false,
        engine: b.engine || process.env.AGENT_BROWSER_ENGINE || "chrome",
      });
      return json(res, r.ok ? 200 : 422, r);
    }

    const queueJobIntoPipeline = ({ url: rawJobUrl, role: rawRole, company: rawCompany, location: rawLoc, postedAt, jdSummary }) => {
      const u = new URL(String(rawJobUrl || "").trim());
      if (!/^https?:$/.test(u.protocol)) throw new Error("Valid http(s) URL is required");
      const jobUrl = u.toString();
      const cleanCell = (v, fallback = "") => String(v || fallback).replace(/[\r\n|]+/g, " ").replace(/\s+/g, " ").trim();
      const role = cleanCell(rawRole, "Role");
      const company = cleanCell(rawCompany, u.hostname.replace(/^www\./, ""));
      const location = cleanCell(rawLoc, "Unknown");
      const rawPosted = String(postedAt || "").trim();
      const postedIso = /^\d{4}-\d{2}-\d{2}$/.test(rawPosted)
        ? rawPosted
        : (rawPosted && Number.isFinite(Date.parse(rawPosted)) ? new Date(Date.parse(rawPosted)).toISOString().slice(0, 10) : null);
      const file = path.join(REPOS.ops.dir, "data", "pipeline.md");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const k = normUrl(jobUrl);
      const entry = `- [ ] ${jobUrl} | ${company} | ${role} | ${location}${postedIso ? ` | posted: ${postedIso}` : ""}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        const existed = fs.existsSync(file);
        const rawCur = existed ? fs.readFileSync(file, "utf8") : "# Pipeline\n\n## Pending\n\n## Processed\n";
        const eol = rawCur.includes("\r\n") ? "\r\n" : "\n";
        const lines = rawCur.replace(/\r\n/g, "\n").split("\n");
        if (lines.some((l) => extractUrls(l).some((x) => normUrl(x) === k))) {
          let application = null;
          try {
            application = upsertApplication({ company, role, url: jobUrl, normUrl: k, source: "career-ops-pipeline", status: "pending", location, jdSummary: String(jdSummary || "").slice(0, 500) });
          } catch (e) { console.error("tracking-db queue-job upsert warning:", e.message); }
          return { ok: true, duplicate: true, application };
        }
        const pIdx = lines.findIndex((l) => opsSections.sectionKind(l) === "pending");
        if (pIdx >= 0) {
          let at = lines.findIndex((l, j) => j > pIdx && /^#{1,2}[ \t]/.test(l));
          if (at < 0) at = lines.length;
          while (at > pIdx + 1 && lines[at - 1].trim() === "") at--;
          lines.splice(at, 0, entry);
        } else {
          const procIdx = lines.findIndex((l) => opsSections.sectionKind(l) === "processed");
          if (procIdx >= 0) lines.splice(procIdx, 0, "## Pending", entry, "");
          else lines.push("## Pending", entry);
        }
        const nextTxt = lines.join(eol).replace(/(?:\r?\n)*$/, eol);
        const tmp = path.join(path.dirname(file), `.${path.basename(file)}.dashboard.${process.pid}.${Date.now()}.tmp`);
        fs.writeFileSync(tmp, nextTxt);
        if (existed && fs.readFileSync(file, "utf8") !== rawCur) {
          fs.rmSync(tmp, { force: true });
          continue;
        }
        fs.renameSync(tmp, file);
        let application = null;
        try {
          application = upsertApplication({ company, role, url: jobUrl, normUrl: k, source: "career-ops-pipeline", status: "pending", location, jdSummary: String(jdSummary || "").slice(0, 500) });
        } catch (e) { console.error("tracking-db queue-job upsert warning:", e.message); }
        return { ok: true, duplicate: false, application };
      }
      return { ok: false, conflict: true, error: "pipeline.md changed concurrently; retry" };
    };

    if (req.method === "POST" && url.pathname === "/api/scrape-single-job") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const rawUrl = String(b.url || "").trim();
      const r = await scrapeSingleJob(rawUrl, {
        useBrowser: b.useBrowser !== false,
        useFirecrawl: b.useFirecrawl !== false,
        engine: b.engine || process.env.AGENT_BROWSER_ENGINE || "chrome",
      });
      if (!r.ok || !r.job) return json(res, 422, r);
      let queued = null;
      if (b.queue) {
        queued = queueJobIntoPipeline({
          url: r.job.url || rawUrl,
          role: r.job.role,
          company: r.job.company,
          location: r.job.location,
          postedAt: r.job.postedAt,
          jdSummary: r.job.description || r.job.canonicalUrl || "",
        });
        if (queued?.conflict) return json(res, 409, { error: queued.error });
      }
      return json(res, 200, { ok: true, method: r.method, job: r.job, attempts: r.attempts, ...(queued ? { queued: true, duplicate: queued.duplicate, application: queued.application } : {}) });
    }

    if (req.method === "POST" && url.pathname === "/api/queue-job") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      try {
        const resQ = queueJobIntoPipeline({
          url: b.url,
          role: b.title || b.role,
          company: b.company,
          location: b.location,
          postedAt: b.postedAt,
          jdSummary: b.jdSummary,
        });
        if (resQ.conflict) return json(res, 409, { error: resQ.error });
        return json(res, 200, resQ);
      } catch {
        return json(res, 400, { error: "Valid http(s) URL is required" });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/run") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const action = ACTIONS.find((a) => a.id === b?.id);
      if (!action) return json(res, 400, { error: "unknown action" });
      if (action.id === "ops-auto-apply" && b.confirmed !== true) {
        return json(res, 400, { error: "Confirm this job before starting auto-apply." });
      }
      let input = null;
      if (action.input === "url") {
        try {
          const u = new URL(String(b.input || "").trim());
          if (!/^https?:$/.test(u.protocol)) throw 0;
          input = u.toString();
        } catch { return json(res, 400, { error: "a valid http(s) URL is required" }); }
      } else if (action.input === "text" && b?.input) {
        input = String(b.input).trim().slice(0, 6000) || null;
      }
      if (action.id === "ops-auto-apply") {
        const blockedStatus = findAutoApplyBlockStatus(input);
        if (blockedStatus) return json(res, 409, { error: `Auto-apply blocked: this job is already marked ${blockedStatus}.` });
      }
      const clash = [...jobs.values()].find((j) => ["running", "waiting"].includes(j.status) && j.actionId === action.id && (!input || j.input === input));
      if (clash && !b.force) return json(res, 409, { error: `"${action.label}" is already running`, jobId: clash.id });
      const job = startJob(action, { input, permissionMode: b.permissionMode, modelPref: b.modelPref, effort: b.effort });
      return json(res, 200, { jobId: job.id });
    }

    if (req.method === "POST" && url.pathname === "/api/reply") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const text = String(b.text || "").trim().slice(0, 8000);
      if (!text) return json(res, 400, { error: "Type a message first" });
      const job = reviveJob(String(b.jobId || ""));
      if (!job || job.kind !== "claude") return json(res, 404, { error: "That conversation can't be continued" });
      if (job.status === "running" || job.status === "stopping" || job.status === "finishing") return json(res, 409, { error: "Claude is still working — wait for it to finish its turn" });
      if (!job.proc && !job.sessionId) return json(res, 409, { error: "That conversation has no saved session to continue" });
      replyToJob(job, text);
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/skip") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      try { setSkip(b); } catch (e) { return json(res, 400, { error: e.message }); }
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/manual-apply") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const rawUrl = String(b.url || "").trim();
      const company = String(b.company || "").trim() || (rawUrl ? (() => { try { return new URL(rawUrl).hostname.replace(/^www\./, ""); } catch { return "Manual"; } })() : "Manual");
      const role = String(b.role || "").trim() || "Applied Role";
      try {
        const k = rawUrl ? normUrl(rawUrl) : "";
        const loadUndoMap = () => {
          const cur = getSetting("manual_apply_undo", null);
          return cur && typeof cur === "object" && !Array.isArray(cur) ? { ...cur } : {};
        };
        const saveUndoMap = (map) => {
          const entries = Object.entries(map).sort((a, c) => (Number(a[1]?.at) || 0) - (Number(c[1]?.at) || 0));
          const pruned = entries.length > 500 ? Object.fromEntries(entries.slice(-500)) : map;
          setSetting("manual_apply_undo", pruned);
        };
        if (b.undo === true) {
          if (!k) return json(res, 400, { error: "A valid job URL is required to undo" });
          const undoMap = loadUndoMap();
          const snap = undoMap[k];
          if (!snap || typeof snap !== "object") {
            return json(res, 409, { error: "Nothing to undo for this job." });
          }
          const restoreStatus = snap.created ? "pending" : (typeof snap.status === "string" && snap.status.trim() ? snap.status.trim() : "pending");
          const restoreAppliedAt = snap.created ? null : (snap.appliedAt ?? null);
          const restoreStatusManual = snap.created ? 0 : (snap.statusManual ? 1 : 0);
          const existing = Number.isInteger(Number(snap.appId)) ? getApplication(snap.appId) : null;
          const application = existing
            ? restoreApplicationState(existing.id, {
              status: restoreStatus,
              appliedAt: restoreAppliedAt,
              statusManual: restoreStatusManual,
            })
            : null;
          let restoredPipeline = false;
          if (snap.pipelineMoved) {
            const pipeFile = path.join(REPOS.ops.dir, "data/pipeline.md");
            for (let attempt = 0; attempt < 2 && !restoredPipeline; attempt++) {
              try {
                const txt = fs.readFileSync(pipeFile, "utf8");
                const eol = txt.includes("\r\n") ? "\r\n" : "\n";
                const lines = txt.replace(/\r\n/g, "\n").split("\n");
                const urlOf = (l) => normUrl((l.slice(6).split(" | ")[0] || "").trim());
                const idx = lines.findIndex((l) => l.startsWith("- [x] ") && l.includes(OPS_APPLIED_MARK) && urlOf(l) === k);
                if (idx < 0) break;
                const bodyPart = lines[idx].slice(6);
                const markAt = bodyPart.indexOf(OPS_APPLIED_MARK);
                const restoredLine = `- [ ] ${(markAt >= 0 ? bodyPart.slice(0, markAt) : bodyPart).trimEnd()}`;
                lines.splice(idx, 1);
                const p = lines.findIndex((l) => opsSections.sectionKind(l) === "pending");
                let at = p < 0 ? lines.length : lines.findIndex((l, j) => j > p && /^#{1,2}[ \t]/.test(l));
                if (at < 0) at = lines.length;
                while (at > p + 1 && lines[at - 1].trim() === "") at--;
                lines.splice(at, 0, restoredLine);
                restoredPipeline = replaceIfUnchanged(pipeFile, txt, lines.join(eol), "pipeline");
              } catch { break; }
            }
          }
          delete undoMap[k];
          saveUndoMap(undoMap);
          if (application) pushSheetWebhook({ action: "upsert", columns: SHEET_COLUMNS, row: sheetRowFromApp(application) }).catch(() => {});
          return json(res, 200, { ok: true, application, restoredPipeline });
        }
        const findExisting = () => {
          const apps = listApplications().applications;
          if (k) {
            const byUrl = apps.find((a) => (a.norm_url || (a.url ? normUrl(a.url) : "")) === k);
            if (byUrl) return byUrl;
          }
          const cSlug = slugify(company);
          const jSlug = slugify(role);
          return apps.find((a) => a.company_slug === cSlug && a.job_slug === jSlug && (!k || !a.norm_url || a.norm_url === k)) || null;
        };
        const existing = findExisting();
        const previousStatus = existing?.status ?? null;
        const application = upsertApplication({
          company,
          role,
          url: rawUrl,
          normUrl: k,
          source: String(b.source || "manual"),
          status: "applied",
          location: String(b.location || ""),
          notes: String(b.notes || "Applied manually from dashboard"),
        });
        // If present as pending in career-ops/data/pipeline.md, mark it applied so it leaves the pending list.
        let pipelineMoved = false;
        if (k) {
          const pipeFile = path.join(REPOS.ops.dir, "data/pipeline.md");
          for (let attempt = 0; attempt < 2 && !pipelineMoved; attempt++) {
            try {
              const txt = fs.readFileSync(pipeFile, "utf8");
              const eol = txt.includes("\r\n") ? "\r\n" : "\n";
              const lines = txt.replace(/\r\n/g, "\n").split("\n");
              const urlOf = (l) => normUrl((l.slice(6).split(" | ")[0] || "").trim());
              const idx = lines.findIndex((l) => l.startsWith("- [ ] ") && urlOf(l) === k);
              if (idx < 0) break;
              const today = new Date().toISOString().slice(0, 10);
              const doneLine = `- [x] ${lines[idx].slice(6)}${OPS_APPLIED_MARK}${today})`;
              lines.splice(idx, 1);
              const procIdx = lines.findIndex((l) => opsSections.sectionKind(l) === "processed");
              if (procIdx >= 0) lines.splice(procIdx + 1, 0, doneLine);
              else lines.push(doneLine);
              pipelineMoved = replaceIfUnchanged(pipeFile, txt, lines.join(eol), "pipeline");
            } catch { break; }
          }
          const undoMap = loadUndoMap();
          const prevSnap = undoMap[k];
          const unchangedRepeat = prevSnap && existing && prevSnap.appId === existing.id && existing.status === "applied" && existing.updated_at === prevSnap.appliedUpdatedAt;
          if (!unchangedRepeat) {
            undoMap[k] = {
              appId: application.id,
              created: !existing,
              status: existing ? existing.status : "pending",
              appliedAt: existing ? (existing.applied_at ?? null) : null,
              statusManual: existing ? (existing.status_manual ? 1 : 0) : 0,
              appliedUpdatedAt: application.updated_at,
              pipelineMoved,
              at: Date.now(),
            };
            saveUndoMap(undoMap);
          }
        }
        pushSheetWebhook({ action: "upsert", columns: SHEET_COLUMNS, row: sheetRowFromApp(application) }).catch(() => {});
        return json(res, 200, { ok: true, application, previousStatus });
      } catch (e) {
        return json(res, e?.statusCode || 400, { error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/finish") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      const job = jobs.get(String(b.jobId || ""));
      if (!job?.proc) return json(res, 404, { error: "Nothing to finish" });
      finishJob(job);
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/stop") {
      const parsed = await readBody(req, res);
      if (!parsed.ok) return;
      const b = parsed.body;
      if (!isObjectBody(b)) return json(res, 400, { error: "Invalid JSON body" });
      if (b.jobId) {
        const job = jobs.get(b.jobId);
        const childProcs = job?._childProcs ? [...job._childProcs] : [];
        const runningFastFilter = job?.kind === "fastfilter" && job?.status === "running";
        if (!job || (!job.proc && !childProcs.length && !runningFastFilter)) return json(res, 404, { error: "not running" });
        job.status = "stopping";
        emit(job, "stop requested", "sys");
        const pids = new Set();
        if (job.proc && (job.pid || job.proc.pid)) pids.add(job.pid || job.proc.pid);
        for (const p of childProcs) if (p?.pid) pids.add(p.pid);
        for (const pid of pids) stopPid(pid);
        return json(res, 200, { ok: true });
      }
      if (b.pid) {
        // Only script processes inside the two repos — never interactive claude sessions.
        const procs = await externalProcs();
        const p = procs.find((x) => x.pid === Number(b.pid));
        if (!p || p.isInteractive || !["aio", "ops"].includes(p.repo)) return json(res, 403, { error: "can only stop node/python scripts running in the two repos; interactive agent sessions are left alone" });
        try { process.kill(p.pid, "SIGTERM"); } catch (e) { return json(res, 500, { error: e.message }); }
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: "jobId or pid required" });
    }
  }
  json(res, 404, { error: "not found" });
  } catch (err) {
    if (!res.headersSent) return json(res, 500, { error: err?.message || "Internal server error" });
    try { res.end(); } catch {}
  }
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const active = [];
  for (const j of jobs.values()) {
    const childProcs = j._childProcs ? [...j._childProcs] : [];
    if (j.proc || childProcs.length) {
      active.push(j);
      if (j.status !== "stopping") j.status = "stopping";
      const pids = new Set();
      if (j.proc && (j.pid || j.proc.pid)) pids.add(j.pid || j.proc.pid);
      for (const p of childProcs) if (p?.pid) pids.add(p.pid);
      for (const pid of pids) stopPid(pid);
    }
  }
  try { await stopFirecrawlLocal(); } catch {}
  if (active.length) {
    const deadline = Date.now() + 2000;
    while (active.some((j) => j.proc || (j._childProcs && j._childProcs.size)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    for (const j of active) {
      const pids = new Set();
      if (j.proc && (j.pid || j.proc.pid)) pids.add(j.pid || j.proc.pid);
      for (const p of j._childProcs || []) if (p?.pid) pids.add(p.pid);
      for (const pid of pids) {
        try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
      }
    }
  }
  for (const j of jobs.values()) {
    if (active.includes(j)) {
      if (j.status === "stopping") j.status = "stopped";
      if (!j.endedAt) j.endedAt = Date.now();
      saveHistory(j);
    }
    closeJobLog(j);
  }
  process.exit(0);
}
function _setConnectedModelsCacheForTest(models) {
  connectedModelsCache = models;
}

export {
  agyModelEffortSuffix,
  resolveAgyEffort,
  pickModel,
  agentArgv,
  buildFilterShardArgv,
  _setConnectedModelsCacheForTest,
  AUTO_APPLY_NOTE,
  captureFacts,
  runFastFilter,
  getFilteredShortlist,
  history,
  jobs,
  server,
  TOKEN,
};

const isDirectEntry = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const argPath = path.resolve(entry);
  if (argPath === selfPath) return true;
  try {
    return fs.realpathSync(argPath) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);

  try {
    loadEnvFile();
    initDb();
    const savedTools = getSetting("tools_config", null);
    if (savedTools && typeof savedTools === "object") {
      if ((savedTools.agentProvider === "agy" || savedTools.agentProvider === "claude") && !process.env.AGENT_PROVIDER) process.env.AGENT_PROVIDER = String(savedTools.agentProvider);
      if (savedTools.browserEngine && !process.env.AGENT_BROWSER_ENGINE) process.env.AGENT_BROWSER_ENGINE = String(savedTools.browserEngine);
      if (typeof savedTools.lightpandaTelemetry === "boolean" && process.env.LIGHTPANDA_DISABLE_TELEMETRY === undefined) {
        process.env.LIGHTPANDA_DISABLE_TELEMETRY = savedTools.lightpandaTelemetry ? "true" : "false";
      }
      if (savedTools.usajobsApiKey && !process.env.USAJOBS_API_KEY) process.env.USAJOBS_API_KEY = String(savedTools.usajobsApiKey);
      if (savedTools.usajobsEmail && !process.env.USAJOBS_EMAIL) process.env.USAJOBS_EMAIL = String(savedTools.usajobsEmail);
      if (savedTools.freehireUrl && !process.env.FREEHIRE_URL) process.env.FREEHIRE_URL = String(savedTools.freehireUrl);
      if (savedTools.freehireToken && !process.env.FREEHIRE_TOKEN) process.env.FREEHIRE_TOKEN = String(savedTools.freehireToken);
    }
    const savedFirecrawl = getSetting("firecrawl_config", null);
    if (savedFirecrawl && typeof savedFirecrawl === "object") {
      if (savedFirecrawl.mode && !process.env.FIRECRAWL_MODE) process.env.FIRECRAWL_MODE = String(savedFirecrawl.mode);
      if (savedFirecrawl.localUrl && !process.env.FIRECRAWL_LOCAL_URL) process.env.FIRECRAWL_LOCAL_URL = String(savedFirecrawl.localUrl);
      if (savedFirecrawl.url && !process.env.FIRECRAWL_URL) process.env.FIRECRAWL_URL = String(savedFirecrawl.url);
      if (savedFirecrawl.firecrawlCloud && !process.env.FIRECRAWL_CLOUD) process.env.FIRECRAWL_CLOUD = String(savedFirecrawl.firecrawlCloud);
      if (savedFirecrawl.firecrawlApiKey && !process.env.FIRECRAWL_API_KEY) process.env.FIRECRAWL_API_KEY = String(savedFirecrawl.firecrawlApiKey);
    }
    syncFromFiles({ opsDir: REPOS.ops.dir, aioDir: REPOS.aio.dir, normUrlFn: normUrl });
  } catch (err) {
    console.error("tracking-db startup sync warning:", err?.message || err);
  }

  server.listen(PORT, HOST, () => {
    console.log(`Job Search Control Center → http://localhost:${PORT}`);
    console.log(`  watching ${REPOS.aio.dir}`);
    console.log(`  watching ${REPOS.ops.dir}`);
    console.log(`  local-data ${path.relative(ROOT, BASE_RESUME_DIR)} & ${path.relative(ROOT, APPS_DIR)}`);
    discoverConnectedModels().catch(() => {});
    try {
      const fcfg = getFirecrawlConfig();
      if ((fcfg.mode === "local" || fcfg.mode === "auto") && findFirecrawlLocalBin()) {
        ensureFirecrawlLocalRunning({ localUrl: fcfg.localUrl }).catch(() => {});
      }
    } catch {}
    try {
      const scfg = getSheetConfig();
      if (scfg.sheetUrl && !scfg.lastSyncAt) syncGoogleSheet().catch(() => {});
    } catch {}
  });
}
