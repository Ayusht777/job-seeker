import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { atomicWrite, readOptional } from "./utils.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

export const LOCAL_DATA_DIR = path.join(REPO_ROOT, "local-data");
export const BASE_RESUME_DIR = path.join(LOCAL_DATA_DIR, "base-resume");
export const APPS_DIR = path.join(LOCAL_DATA_DIR, "applications");
export const DB_PATH = path.join(LOCAL_DATA_DIR, "job-search.db");

// Load bun:sqlite in Bun, falling back to node:sqlite DatabaseSync on Node >=22.13.
const DatabaseCtor = await (async () => {
  if (typeof globalThis.Bun !== "undefined") {
    const mod = await import("bun:sqlite");
    return mod.Database;
  }
  const mod = await import("node:sqlite");
  return mod.DatabaseSync;
})();

let _db = null;
let fileSeq = 0;
let txSeq = 0;

function withSavepoint(db, fn) {
  const sp = `sp_${++txSeq}`;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
    try { db.exec(`RELEASE SAVEPOINT ${sp}`); } catch {}
    throw err;
  }
}

function ensureDirs() {
  fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
  fs.mkdirSync(BASE_RESUME_DIR, { recursive: true });
  fs.mkdirSync(APPS_DIR, { recursive: true });
}

function toRelPath(absPath) {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join("/");
}

function assertInsideLocalData(absPath) {
  const resolved = path.resolve(absPath);
  const rel = path.relative(LOCAL_DATA_DIR, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path escapes local-data directory");
  }
  return resolved;
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function safeDisplayFilename(raw, fallback = "file.txt") {
  const base = path.basename(String(raw || "").trim()).replace(/[\r\n\0/\\]+/g, "_");
  return base || fallback;
}

function safeDiskName(rawFilename, defaultExt = ".txt") {
  const display = safeDisplayFilename(rawFilename, `resume${defaultExt}`);
  const rawExt = path.extname(display).toLowerCase();
  const ext = /^\.[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : defaultExt;
  const stem = slugify(path.basename(display, rawExt));
  return { display, ext, safeName: `${stem}${ext}` };
}

/**
 * Convert arbitrary text into a lowercase, path-traversal-safe slug (max 60 chars).
 */
export function slugify(str) {
  const s = String(str ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return s || "unknown";
}

const TRACKING_PARAM_RE =
  /^(?:utm_.*|ref|src|source|fbclid|gclid|mc_.*|gh_src|lever-origin|trk|trackingid|igshid|_hsenc|_hsmi|msclkid|gbraid|wbraid|yclid|ttclid|twclid|li_fat_id|mkt_tok|_ga|_gl)$/i;
const HASH_ROUTE_RE = /^#!?(?:\/|detail\/)/i;

function defaultNormUrl(u) {
  const raw = String(u || "").trim();
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    try {
      if (/^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(raw)) parsed = new URL(`https://${raw}`);
    } catch {}
  }
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return raw.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "");
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "") + (parsed.port ? `:${parsed.port}` : "");
  const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, "");
  const kept = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (TRACKING_PARAM_RE.test(k)) continue;
    kept.push([k.toLowerCase(), v.toLowerCase()]);
  }
  kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const qs = kept.length ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}` : "";
  let hash = "";
  if (parsed.hash && HASH_ROUTE_RE.test(parsed.hash)) {
    const [hPathRaw, hQueryRaw] = parsed.hash.split("?");
    const hPath = hPathRaw.toLowerCase().replace(/\/+$/, "");
    let hQs = "";
    if (hQueryRaw) {
      const hp = [];
      for (const [k, v] of new URLSearchParams(hQueryRaw).entries()) {
        if (TRACKING_PARAM_RE.test(k)) continue;
        hp.push([k.toLowerCase(), v.toLowerCase()]);
      }
      hp.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
      if (hp.length) hQs = `?${hp.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
    }
    hash = `${hPath}${hQs}`;
  }
  return `${host}${pathname}${qs}${hash}`;
}

/** Canonical job-URL identity (tracking params, www, trailing slash and case removed). */
export const normUrl = defaultNormUrl;

/**
 * Initialize SQLite database, pragmas, and schema tables/indexes.
 */
export function initDb() {
  ensureDirs();
  if (_db) return _db;
  const db = new DatabaseCtor(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS base_resumes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      ext TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      extracted_text TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company TEXT NOT NULL,
      company_slug TEXT NOT NULL,
      role TEXT NOT NULL,
      job_slug TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      norm_url TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'pending',
      score TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      folder_path TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      applied_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_norm_url
      ON applications(norm_url) WHERE norm_url != '';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_slugs
      ON applications(company_slug, job_slug);

    CREATE TABLE IF NOT EXISTS resume_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      base_resume_id INTEGER,
      filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      sent_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const existingCols = new Set(db.prepare("PRAGMA table_info(applications)").all().map((c) => c.name));
  const extraCols = [
    ["jd_summary", "TEXT NOT NULL DEFAULT ''"],
    ["referral", "TEXT NOT NULL DEFAULT 'No'"],
    ["referrer", "TEXT NOT NULL DEFAULT ''"],
    ["work_mode", "TEXT NOT NULL DEFAULT ''"],
    ["compensation", "TEXT NOT NULL DEFAULT ''"],
    ["next_step_date", "TEXT NOT NULL DEFAULT ''"],
    ["follow_up_done", "INTEGER NOT NULL DEFAULT 0"],
    ["status_manual", "INTEGER NOT NULL DEFAULT 0"],
  ];
  for (const [col, def] of extraCols) {
    if (!existingCols.has(col)) db.exec(`ALTER TABLE applications ADD COLUMN ${col} ${def};`);
  }

  _db = db;
  return _db;
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    });
}

function extractTextFromFile(absPath, ext, buffer) {
  if (ext === ".pdf") {
    try {
      const out = execFileSync("pdftotext", ["-layout", absPath, "-"], {
        encoding: "utf8",
        timeout: 15000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return String(out || "").trim();
    } catch {
      return "";
    }
  }
  if (ext === ".docx") {
    try {
      const xml = execFileSync("unzip", ["-p", absPath, "word/document.xml"], {
        encoding: "utf8",
        timeout: 15000,
        maxBuffer: 10 * 1024 * 1024,
      });
      const stripped = String(xml || "")
        .replace(/<w:del\b[^>]*>[\s\S]*?<\/w:del>/gi, "")
        .replace(/<w:instrText\b[^>]*>[\s\S]*?<\/w:instrText>/gi, "")
        .replace(/<\/w:p>/gi, "\n")
        .replace(/<\/w:tr>/gi, "\n")
        .replace(/<w:br\b[^>]*\/>/gi, "\n")
        .replace(/<w:tab\b[^>]*\/>/gi, "\t")
        .replace(/<[^>]+>/g, "");
      return decodeXmlEntities(stripped)
        .replace(/\r\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    } catch {
      return "";
    }
  }
  if (ext === ".md" || ext === ".txt" || ext === ".tex") {
    return buffer.toString("utf8");
  }
  return "";
}

/**
 * Return the active base resume and upload history (relative paths from repo root).
 */
export function getActiveBaseResume() {
  const db = initDb();
  const rows = db.prepare("SELECT * FROM base_resumes ORDER BY id DESC").all();
  const active = rows.find((r) => Number(r.is_active) === 1) || null;
  return { active, history: rows };
}

/**
 * Save a new base resume file (or pasted text), extract plain text, and mark it active.
 */
export function saveBaseResume({ filename, buffer, text } = {}) {
  const db = initDb();
  ensureDirs();

  let buf;
  if (buffer !== undefined && buffer !== null) {
    if (Buffer.isBuffer(buffer)) buf = buffer;
    else if (buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer)) buf = Buffer.from(buffer);
    else if (typeof buffer === "string") buf = Buffer.from(buffer, "utf8");
    else throw new Error("Invalid resume buffer");
  } else if (typeof text === "string" && text.trim()) {
    buf = Buffer.from(text, "utf8");
  } else {
    throw new Error("Either buffer or text is required");
  }

  if (!buf.length) throw new Error("Resume content is empty");

  const { display, ext, safeName } = safeDiskName(filename || "base-resume.txt", ".txt");
  const diskFilename = `base_${Date.now()}_${++fileSeq}_${safeName}`;
  const absPath = assertInsideLocalData(path.join(BASE_RESUME_DIR, diskFilename));
  const now = new Date().toISOString();
  let extractedText;

  try {
    fs.writeFileSync(absPath, buf);

    extractedText =
      typeof text === "string" && text.trim()
        ? text.trim()
        : extractTextFromFile(absPath, ext, buf);

    const storedPath = toRelPath(absPath);
    const sha256 = sha256Hex(buf);

    withSavepoint(db, () => {
      db.prepare("UPDATE base_resumes SET is_active = 0 WHERE is_active = 1").run();
      db.prepare(
        `INSERT INTO base_resumes
          (filename, stored_path, ext, size_bytes, sha256, extracted_text, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(display, storedPath, ext, buf.length, sha256, extractedText, now);
    });
  } catch (err) {
    try { fs.unlinkSync(absPath); } catch {}
    throw err;
  }

  fs.writeFileSync(path.join(BASE_RESUME_DIR, "base-resume.txt"), extractedText, "utf8");

  return getActiveBaseResume();
}

const APPLIED_STATUS_RE =
  /applied|assessment|interview|offer|reject|hired|accept|withdraw|sent|submitted|aplicad|enviada|entrevista|oferta|rechazad/i;

function statusRank(st) {
  const s = String(st || "").trim().toLowerCase();
  if (!s || s === "pending" || s === "new" || s === "discovered" || s === "ranked" || s === "queued") return 1;
  if (s === "skipped" || s === "ignored") return 1;
  if (s === "reviewed" || s === "evaluated" || s === "drafted") return 2;
  if (/hired|accepted|accept/.test(s)) return 6;
  if (/offer|oferta/.test(s)) return 5;
  if (/interview|assessment|entrevista/.test(s)) return 4;
  if (/rejected|closed|declined|withdraw|rechazad/.test(s)) return 3;
  if (/applied|sent|submitted|aplicad|enviada/.test(s)) return 3;
  return 2;
}

function getResumesForApp(db, appId) {
  return db
    .prepare("SELECT * FROM resume_versions WHERE application_id = ? ORDER BY version DESC, id DESC")
    .all(appId);
}

function writeJobJson(app, resumes) {
  const folderAbs = assertInsideLocalData(path.resolve(REPO_ROOT, app.folder_path));
  const resumesDir = path.join(folderAbs, "resumes");
  fs.mkdirSync(resumesDir, { recursive: true });
  const payload = { ...app, resumes };
  atomicWrite(path.join(folderAbs, "job.json"), JSON.stringify(payload, null, 2) + "\n");
}

function hydrateApplication(db, row) {
  if (!row) return null;
  const resumes = getResumesForApp(db, row.id);
  return { ...row, resumes };
}

function notFoundError(msg) {
  const err = new Error(msg);
  err.statusCode = 404;
  err.code = "NOT_FOUND";
  return err;
}

/**
 * Create or update an application, ensuring its per-company/per-job folder and job.json exist.
 */
export function upsertApplication({
  company,
  role,
  url = "",
  normUrl,
  source = "manual",
  status = "pending",
  score = "",
  location = "",
  notes = "",
  appliedAt = null,
  jdSummary = "",
  referral = "",
  referrer = "",
  workMode = "",
  compensation = "",
  nextStepDate = "",
  followUpDone = null,
  skipDisk = false,
  preserveManualStatus = false,
} = {}) {
  const db = initDb();
  ensureDirs();

  const rawCompany = String(company || "").trim();
  const rawRole = String(role || "").trim();
  const cleanCompany = rawCompany || "Unknown";
  const cleanRole = rawRole || "Unknown Role";
  const cleanUrl = String(url || "").trim();
  const cleanNormUrl = String(normUrl !== undefined ? normUrl : cleanUrl ? defaultNormUrl(cleanUrl) : "").trim();
  const cleanSource = String(source || "manual").trim() || "manual";
  const incomingStatus = String(status || "pending").trim() || "pending";
  const cleanScore = score !== undefined && score !== null ? String(score).trim() : "";
  const cleanLocation = String(location || "").trim();
  const cleanNotes = String(notes || "").trim();
  const cleanJdSummary = String(jdSummary || "").trim();
  const cleanReferral = String(referral || "").trim();
  const cleanReferrer = String(referrer || "").trim();
  const cleanWorkMode = String(workMode || "").trim();
  const cleanComp = String(compensation || "").trim();
  const cleanNextStep = String(nextStepDate || "").trim();
  const hasFollowUp = followUpDone !== null && followUpDone !== undefined && followUpDone !== "";
  const cleanFollowUp = hasFollowUp ? (followUpDone === true || followUpDone === 1 || /^true|yes|1$/i.test(String(followUpDone)) ? 1 : 0) : null;
  const now = new Date().toISOString();

  let existing = null;
  if (cleanNormUrl) {
    existing = db.prepare("SELECT * FROM applications WHERE norm_url = ?").get(cleanNormUrl) || null;
  }

  let companySlug = slugify(cleanCompany);
  let jobSlug = slugify(cleanRole);

  if (!existing) {
    const bySlug = db
      .prepare("SELECT * FROM applications WHERE company_slug = ? AND job_slug = ?")
      .get(companySlug, jobSlug);
    if (bySlug) {
      if (!cleanNormUrl || !bySlug.norm_url || bySlug.norm_url === cleanNormUrl) {
        existing = bySlug;
      } else {
        // Different URL sharing identical company+role slug: disambiguate slug deterministically.
        const suffix = sha256Hex(Buffer.from(cleanNormUrl, "utf8")).slice(0, 6);
        jobSlug = `${jobSlug.slice(0, 53).replace(/-+$/, "")}-${suffix}`;
        existing =
          db.prepare("SELECT * FROM applications WHERE company_slug = ? AND job_slug = ?").get(companySlug, jobSlug) ||
          null;
      }
    }
  }

  let appId;
  if (existing) {
    const existingStatusLower = String(existing.status || "").trim().toLowerCase();
    const incomingStatusLower = String(incomingStatus || "").trim().toLowerCase();
    const keepExistingStatus =
      (preserveManualStatus && Number(existing.status_manual) === 1 && Boolean(existing.status)) ||
      statusRank(existing.status) > statusRank(incomingStatus) ||
      (existing.status && existing.status !== "pending" && incomingStatus === "pending") ||
      ((existingStatusLower === "skipped" || existingStatusLower === "ignored") && incomingStatusLower === "reviewed");
    const nextStatus = keepExistingStatus ? existing.status : incomingStatus;
    const nextAppliedAt =
      existing.applied_at ||
      (keepExistingStatus && !APPLIED_STATUS_RE.test(nextStatus) ? null : appliedAt) ||
      (APPLIED_STATUS_RE.test(nextStatus) ? now : null);
    const nextUrl = cleanUrl || existing.url;
    const nextNormUrl = existing.norm_url || cleanNormUrl;
    const nextScore = cleanScore || existing.score;
    const nextLocation = cleanLocation || existing.location;
    const nextNotes = cleanNotes || existing.notes;
    const nextSource = existing.source === "manual" && cleanSource !== "manual" ? cleanSource : existing.source;
    const nextJdSummary = cleanJdSummary || existing.jd_summary || "";
    const nextReferral = cleanReferral || existing.referral || "No";
    const nextReferrer = cleanReferrer || existing.referrer || "";
    const nextWorkMode = cleanWorkMode || existing.work_mode || "";
    const nextComp = cleanComp || existing.compensation || "";
    const nextStep = cleanNextStep || existing.next_step_date || "";
    const nextFollowUp = cleanFollowUp !== null ? cleanFollowUp : (existing.follow_up_done ? 1 : 0);

    db.prepare(
      `UPDATE applications
       SET company = ?, role = ?, url = ?, norm_url = ?, source = ?, status = ?,
           score = ?, location = ?, notes = ?, applied_at = ?, updated_at = ?,
           jd_summary = ?, referral = ?, referrer = ?, work_mode = ?, compensation = ?,
           next_step_date = ?, follow_up_done = ?
       WHERE id = ?`
    ).run(
      rawCompany || existing.company,
      rawRole || existing.role,
      nextUrl,
      nextNormUrl,
      nextSource,
      nextStatus,
      nextScore,
      nextLocation,
      nextNotes,
      nextAppliedAt,
      now,
      nextJdSummary,
      nextReferral,
      nextReferrer,
      nextWorkMode,
      nextComp,
      nextStep,
      nextFollowUp,
      existing.id
    );
    appId = existing.id;
  } else {
    const folderAbs = assertInsideLocalData(path.join(APPS_DIR, companySlug, jobSlug));
    const folderRel = toRelPath(folderAbs);
    if (!skipDisk) fs.mkdirSync(path.join(folderAbs, "resumes"), { recursive: true });
    const nextAppliedAt = appliedAt || (APPLIED_STATUS_RE.test(incomingStatus) ? now : null);

    const res = db
      .prepare(
        `INSERT INTO applications
          (company, company_slug, role, job_slug, url, norm_url, source, status, score, location, folder_path, notes, applied_at, created_at, updated_at,
           jd_summary, referral, referrer, work_mode, compensation, next_step_date, follow_up_done)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        cleanCompany,
        companySlug,
        cleanRole,
        jobSlug,
        cleanUrl,
        cleanNormUrl,
        cleanSource,
        incomingStatus,
        cleanScore,
        cleanLocation,
        folderRel,
        cleanNotes,
        nextAppliedAt,
        now,
        now,
        cleanJdSummary,
        cleanReferral || "No",
        cleanReferrer,
        cleanWorkMode,
        cleanComp,
        cleanNextStep,
        cleanFollowUp ?? 0
      );
    appId = Number(res.lastInsertRowid);
  }

  const row = db.prepare("SELECT * FROM applications WHERE id = ?").get(appId);
  const resumes = skipDisk ? [] : getResumesForApp(db, appId);
  if (!skipDisk) writeJobJson(row, resumes);
  return { ...row, resumes };
}

/**
 * List applications with optional status & search filters, plus global status counts.
 */
export function listApplications({ status, search } = {}) {
  const db = initDb();
  const allRows = db.prepare("SELECT id, status FROM applications").all();
  const byStatus = {};
  for (const r of allRows) {
    const key = r.status || "pending";
    byStatus[key] = (byStatus[key] || 0) + 1;
  }

  const where = [];
  const params = [];

  if (status && String(status).trim() && String(status).trim().toLowerCase() !== "all") {
    where.push("LOWER(status) = LOWER(?)");
    params.push(String(status).trim());
  }

  if (search && String(search).trim()) {
    const escaped = String(search).trim().replace(/[\\%_]/g, "\\$&");
    const like = `%${escaped}%`;
    where.push(
      "(company LIKE ? ESCAPE '\\' OR role LIKE ? ESCAPE '\\' OR location LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\')"
    );
    params.push(like, like, like, like, like);
  }

  const sql = `SELECT * FROM applications ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id DESC`;
  const rows = db.prepare(sql).all(...params);
  const applications = rows.map((row) => hydrateApplication(db, row));

  return {
    applications,
    stats: {
      total: allRows.length,
      byStatus,
    },
  };
}

/**
 * Fetch a single application by ID with attached resume versions.
 */
export function getApplication(id) {
  const db = initDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  const row = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
  return hydrateApplication(db, row);
}

/**
 * Explicitly update an application's status and/or notes, syncing job.json.
 */
export function updateApplicationStatus(id, { status, notes } = {}) {
  const db = initDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw notFoundError("Invalid application id");
  const existing = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
  if (!existing) throw notFoundError(`Application ${numId} not found`);

  const statusExplicit = status !== undefined && status !== null && String(status).trim() !== "";
  const nextStatus = statusExplicit ? String(status).trim() : existing.status;
  const nextStatusManual = statusExplicit ? 1 : (existing.status_manual ? 1 : 0);
  const nextNotes = notes !== undefined && notes !== null ? String(notes) : existing.notes;
  const now = new Date().toISOString();
  const nextAppliedAt =
    existing.applied_at || (APPLIED_STATUS_RE.test(nextStatus) ? now : null);

  db.prepare(
    "UPDATE applications SET status = ?, status_manual = ?, notes = ?, applied_at = ?, updated_at = ? WHERE id = ?"
  ).run(nextStatus, nextStatusManual, nextNotes, nextAppliedAt, now, numId);

  const updated = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
  const resumes = getResumesForApp(db, numId);
  writeJobJson(updated, resumes);
  return { ...updated, resumes };
}

/**
 * Restore an application's status, applied_at, and status_manual fields verbatim (e.g. undo of mark-applied),
 * without coercing applied_at or setting status_manual = 1. Syncs job.json.
 */
export function restoreApplicationState(id, { status, appliedAt, statusManual } = {}) {
  const db = initDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw notFoundError("Invalid application id");
  const existing = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
  if (!existing) throw notFoundError(`Application ${numId} not found`);

  const nextStatus = status !== undefined && status !== null && String(status).trim() !== ""
    ? String(status).trim()
    : existing.status;
  const nextAppliedAt = appliedAt === undefined
    ? existing.applied_at
    : (appliedAt === null || String(appliedAt).trim() === "" ? null : String(appliedAt).trim());
  const nextStatusManual = statusManual === undefined
    ? (existing.status_manual ? 1 : 0)
    : (statusManual ? 1 : 0);
  const now = new Date().toISOString();

  db.prepare(
    "UPDATE applications SET status = ?, status_manual = ?, applied_at = ?, updated_at = ? WHERE id = ?"
  ).run(nextStatus, nextStatusManual, nextAppliedAt, now, numId);

  const updated = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
  const resumes = getResumesForApp(db, numId);
  writeJobJson(updated, resumes);
  return { ...updated, resumes };
}

/**
 * Attach a new versioned resume file to an application under `<folder_path>/resumes/vN_<safeName>`.
 */
export function attachResumeVersion(
  applicationId,
  { filename, buffer, sourcePath, baseResumeId = null, notes = "", markSent = false } = {}
) {
  const db = initDb();
  const numId = Number(applicationId);
  if (!Number.isInteger(numId) || numId <= 0) throw notFoundError("Invalid application id");
  const app = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
  if (!app) throw notFoundError(`Application ${numId} not found`);

  let buf;
  let resolvedFilename = filename;
  if (buffer !== undefined && buffer !== null) {
    if (Buffer.isBuffer(buffer)) buf = buffer;
    else if (buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer)) buf = Buffer.from(buffer);
    else throw new Error("Invalid resume buffer");
  } else if (sourcePath) {
    const absSrc = path.isAbsolute(sourcePath) ? sourcePath : path.resolve(REPO_ROOT, sourcePath);
    if (!fs.existsSync(absSrc)) throw notFoundError(`Source resume file not found: ${sourcePath}`);
    buf = fs.readFileSync(absSrc);
    if (!resolvedFilename) resolvedFilename = path.basename(absSrc);
  } else {
    throw new Error("Either buffer or sourcePath is required");
  }

  if (!buf.length) throw new Error("Resume file is empty");

  const { display, safeName } = safeDiskName(resolvedFilename || "resume.pdf", ".pdf");
  const maxRow = db
    .prepare("SELECT COALESCE(MAX(version), 0) AS max_v FROM resume_versions WHERE application_id = ?")
    .get(numId);
  const nextVersion = Number(maxRow?.max_v || 0) + 1;

  const folderAbs = assertInsideLocalData(path.resolve(REPO_ROOT, app.folder_path));
  const resumesDir = path.join(folderAbs, "resumes");
  fs.mkdirSync(resumesDir, { recursive: true });

  const diskName = `v${nextVersion}_${Date.now()}_${++fileSeq}_${safeName}`;
  const destAbs = assertInsideLocalData(path.join(resumesDir, diskName));

  try {
    fs.writeFileSync(destAbs, buf);

    const storedPath = toRelPath(destAbs);
    const sha256 = sha256Hex(buf);
    const now = new Date().toISOString();
    const sentAt = markSent ? now : null;
    const cleanNotes = String(notes || "").trim();
    const baseId = baseResumeId !== null && baseResumeId !== undefined ? Number(baseResumeId) : null;

    return withSavepoint(db, () => {
      db.prepare(
        `INSERT INTO resume_versions
          (application_id, version, base_resume_id, filename, stored_path, sha256, notes, sent_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(numId, nextVersion, baseId, display, storedPath, sha256, cleanNotes, sentAt, now);

      if (markSent) {
        const nextStatus = statusRank(app.status) >= statusRank("applied") ? app.status : "applied";
        const nextAppliedAt = app.applied_at || now;
        db.prepare("UPDATE applications SET status = ?, applied_at = ?, updated_at = ? WHERE id = ?").run(
          nextStatus,
          nextAppliedAt,
          now,
          numId
        );
      } else {
        db.prepare("UPDATE applications SET updated_at = ? WHERE id = ?").run(now, numId);
      }

      const updated = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
      const resumes = getResumesForApp(db, numId);
      writeJobJson(updated, resumes);
      return { ...updated, resumes };
    });
  } catch (err) {
    try { fs.unlinkSync(destAbs); } catch {}
    throw err;
  }
}

/**
 * Resolve a stored resume version file strictly inside LOCAL_DATA_DIR.
 */
export function getResumeVersionFile(versionId) {
  const db = initDb();
  const id = Number(versionId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const row = db.prepare("SELECT * FROM resume_versions WHERE id = ?").get(id);
  if (!row) return null;
  const absPath = assertInsideLocalData(path.resolve(REPO_ROOT, row.stored_path));
  if (!fs.existsSync(absPath)) return null;
  return { absPath, filename: row.filename, ext: path.extname(row.filename).toLowerCase(), stored_path: row.stored_path };
}

/**
 * Resolve a stored base resume file strictly inside LOCAL_DATA_DIR.
 */
export function getBaseResumeFile(id) {
  const db = initDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  const row = db.prepare("SELECT * FROM base_resumes WHERE id = ?").get(numId);
  if (!row) return null;
  const absPath = assertInsideLocalData(path.resolve(REPO_ROOT, row.stored_path));
  if (!fs.existsSync(absPath)) return null;
  return { absPath, filename: row.filename, ext: row.ext, stored_path: row.stored_path };
}

// ---------- Sync helpers (career-ops + ai-job-search) ----------

const DEFAULT_ALIASES = {
  "#": "num", num: "num", date: "date", fecha: "date", datum: "date", data: "date", dato: "date",
  company: "company", empresa: "company", firma: "company", role: "role", puesto: "role", rolle: "role",
  location: "location", ort: "location", score: "score", status: "status", estado: "status",
  statut: "status", stato: "status", pdf: "pdf", materials: "pdf", report: "report",
  "apply link": "applylink", apply: "applylink", notes: "notes", notas: "notes", url: "url", enlace: "url",
};

function loadAliases(opsDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(opsDir, "tracker-aliases.json"), "utf8"));
    return { ...DEFAULT_ALIASES, ...raw };
  } catch {
    return DEFAULT_ALIASES;
  }
}

/** Column aliases used by the career-ops tracker table (DEFAULT_ALIASES + tracker-aliases.json). */
export const TRACKER_ALIASES = loadAliases(path.join(REPO_ROOT, "career-ops"));

export function splitMdRow(line) {
  const cells = [];
  let cur = "";
  let escaped = false;
  const trimmed = line.replace(/\r$/, "").trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) {
      cur += ch === "|" ? "|" : "\\" + ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

export function mdTableRows(txt, aliases = TRACKER_ALIASES) {
  if (!txt) return [];
  const lines = txt.replace(/\r\n/g, "\n").split("\n");
  const tables = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith("|")) continue;
    const block = [];
    while (i < lines.length && lines[i].trim().startsWith("|")) {
      block.push(lines[i].trim());
      i++;
    }
    if (block.length >= 3 && /^\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(block[1])) {
      const rawHead = splitMdRow(block[0]).map((s) => s.toLowerCase());
      const canonHead = rawHead.map((k) => aliases[k] || k);
      tables.push({ rawHead, canonHead, body: block.slice(2) });
    }
  }
  if (!tables.length) return [];
  const picked =
    tables.find((t) => t.canonHead.includes("company") && (t.canonHead.includes("role") || t.canonHead.includes("status"))) ||
    tables[0];
  return picked.body.map((l) => {
    const vals = splitMdRow(l);
    const row = {};
    picked.canonHead.forEach((canon, idx) => {
      const v = vals[idx] || "";
      row[canon] = v;
      const raw = picked.rawHead[idx];
      if (raw && !(raw in row)) row[raw] = v;
    });
    return row;
  });
}

export function parseCsv(txt) {
  const rows = [];
  let row = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < txt.length; i++) {
    const c = txt[i];
    if (q) {
      if (c === '"' && txt[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        q = false;
      } else {
        cell += c;
      }
    } else if (c === '"') {
      q = true;
    } else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (c !== "\r") {
      cell += c;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const [head = [], ...body] = rows;
  const h = head.map((s) => s.replace(/^\uFEFF/, "").trim().toLowerCase());
  return body.filter((r) => r.some((v) => v.trim())).map((r) => Object.fromEntries(h.map((k, i) => [k, r[i] || ""])));
}

export function extractUrls(line) {
  const unwrapped = String(line || "").replace(/~~/g, "");
  const out = [];
  for (const m of unwrapped.matchAll(/\[[^\]]*\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s|<>]+)/gi)) {
    const raw = m[1] || m[2];
    if (raw) out.push(raw.replace(/[,.;\]>]+$/, ""));
  }
  return out;
}

function extractMarkdownLinkTarget(cell) {
  const m = String(cell || "").match(/\[[^\]]*\]\(([^)\s]+)\)/);
  return m ? m[1] : "";
}

function canonicalStatus(raw, fallback = "pending") {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return fallback;
  if (/^(new|discovered|queued|pending|por revisar|pendiente)$/.test(s)) return "pending";
  if (/^(evaluat|review|analy[sz]|draft|scored|ranked)/.test(s)) return "reviewed";
  if (/^(applied|sent|submitted|aplicad|enviada)/.test(s)) return "applied";
  if (/^(interview|assessment|screen|entrevista)/.test(s)) return "interview";
  if (/^(offer|hired|accept|oferta)/.test(s)) return "offer";
  if (/^(reject|declined|rechazad)/.test(s)) return "rejected";
  if (/^(skip|discard|no[_ ]?aplicar|ignored|closed|expired|descartad)/.test(s)) return "skipped";
  return s;
}

const PIPELINE_SKIP_CELL_RE = /^(?:posted|trust|yrs|note|rank|score|SKIP):?/i;
const SCORE_CELL_RE = /^(?:\*\*)?\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?(?:\*\*)?$/;
const PDF_CELL_RE = /^(?:\*\*)?PDF(?:\b|\s|$)/i;

function isNonLocationCell(cell) {
  return PIPELINE_SKIP_CELL_RE.test(cell) || SCORE_CELL_RE.test(cell) || PDF_CELL_RE.test(cell);
}

function cleanBadLocations(db) {
  const rows = db.prepare("SELECT id, location FROM applications WHERE location != ''").all();
  const upd = db.prepare("UPDATE applications SET location = '' WHERE id = ?");
  const cleanedIds = [];
  for (const row of rows) {
    const loc = String(row.location || "").trim();
    if (!SCORE_CELL_RE.test(loc) && !PDF_CELL_RE.test(loc)) continue;
    upd.run(row.id);
    cleanedIds.push(row.id);
  }
  return cleanedIds;
}

function attachIfNew(app, candidatePath, notes = "", createdFiles = null) {
  if (!candidatePath || !fs.existsSync(candidatePath) || !fs.statSync(candidatePath).isFile()) return false;
  const buf = fs.readFileSync(candidatePath);
  if (!buf.length) return false;
  const hash = sha256Hex(buf);
  if ((app.resumes || []).some((r) => r.sha256 === hash)) return false;
  const markSent = APPLIED_STATUS_RE.test(app.status || "");
  const beforeIds = new Set((app.resumes || []).map((r) => r.id));
  const updated = attachResumeVersion(app.id, {
    filename: path.basename(candidatePath),
    buffer: buf,
    notes,
    markSent,
  });
  if (createdFiles) {
    for (const r of updated.resumes || []) {
      if (!beforeIds.has(r.id) && r.stored_path) {
        createdFiles.push(assertInsideLocalData(path.resolve(REPO_ROOT, r.stored_path)));
      }
    }
  }
  return true;
}

function findOpsOutputPdfs(opsDir, company, role) {
  const outDir = path.join(opsDir, "output");
  if (!fs.existsSync(outDir)) return [];
  const cSlug = slugify(company);
  const rSlug = slugify(role);
  const hasCompany = cSlug !== "unknown";
  const hasRole = rSlug !== "unknown-role";
  try {
    return fs
      .readdirSync(outDir)
      .filter((f) => /\.pdf$/i.test(f))
      .filter((f) => {
        if (!hasCompany && !hasRole) return false;
        const s = slugify(path.basename(f, ".pdf"));
        if (hasCompany && hasRole) return s.includes(cSlug) && s.includes(rSlug);
        return hasCompany ? s.includes(cSlug) : s.includes(rSlug);
      })
      .map((f) => path.join(outDir, f));
  } catch {
    return [];
  }
}

function findAioAppPdfs(aioDir, company, role) {
  const appsRoot = path.join(aioDir, "documents", "applications");
  if (!fs.existsSync(appsRoot)) return [];
  const cSlug = slugify(company);
  const rSlug = slugify(role);
  const found = [];
  try {
    for (const dir of fs.readdirSync(appsRoot)) {
      const dirAbs = path.join(appsRoot, dir);
      if (!fs.statSync(dirAbs).isDirectory()) continue;
      const dirSlug = slugify(dir);
      if (cSlug !== "unknown" && dirSlug.includes(cSlug) && (rSlug === "unknown-role" || dirSlug.includes(rSlug))) {
        for (const f of fs.readdirSync(dirAbs)) {
          if (/\.pdf$/i.test(f) && !/cover/i.test(f)) found.push(path.join(dirAbs, f));
        }
      }
    }
  } catch {}
  return found;
}

/**
 * Idempotently import applications and existing tailored PDFs from career-ops and ai-job-search trackers.
 */
export function syncFromFiles({ opsDir, aioDir, normUrlFn } = {}) {
  const db = initDb();
  const resolvedOpsDir = opsDir || path.join(REPO_ROOT, "career-ops");
  const resolvedAioDir = aioDir || path.join(REPO_ROOT, "ai-job-search");
  const norm = typeof normUrlFn === "function" ? normUrlFn : defaultNormUrl;

  let opsApplications = 0;
  let opsPipeline = 0;
  let aioTracker = 0;
  let resumesAttached = 0;
  let cleanedLocationIds = [];
  const createdResumeFiles = [];

  const runSync = db.transaction(() => {
    cleanedLocationIds = cleanBadLocations(db);

    // 1. career-ops/data/applications.md
  const opsAppsTxt = readOptional(path.join(resolvedOpsDir, "data", "applications.md"));
  if (opsAppsTxt) {
    const aliases = loadAliases(resolvedOpsDir);
    for (const r of mdTableRows(opsAppsTxt, aliases)) {
      if (!r.company && !r.role) continue;
      const urls = extractUrls([r.url, r.applylink, r.notes].filter(Boolean).join(" "));
      const url = urls[0] || "";
      const st = canonicalStatus(r.status, "reviewed");
      const appliedAt = APPLIED_STATUS_RE.test(st) && r.date ? String(r.date).trim() : null;
      const app = upsertApplication({
        company: r.company || "Unknown",
        role: r.role || "Unknown Role",
        url,
        normUrl: url ? norm(url) : "",
        source: "career-ops",
        status: st,
        score: r.score || "",
        location: r.location || "",
        notes: r.notes || "",
        appliedAt,
        preserveManualStatus: true,
      });
      opsApplications++;

      const pdfCandidates = [];
      const linkedPdf = extractMarkdownLinkTarget(r.pdf || "");
      if (linkedPdf) {
        pdfCandidates.push(path.resolve(resolvedOpsDir, linkedPdf));
        pdfCandidates.push(path.resolve(resolvedOpsDir, "data", linkedPdf));
      }
      pdfCandidates.push(...findOpsOutputPdfs(resolvedOpsDir, app.company, app.role));

      for (const cand of new Set(pdfCandidates)) {
        if (attachIfNew(app, cand, "Synced from career-ops", createdResumeFiles)) {
          resumesAttached++;
          app.resumes = getResumesForApp(initDb(), app.id);
        }
      }
    }
  }

  // 2. career-ops/data/pipeline.md
  const pipeTxt = readOptional(path.join(resolvedOpsDir, "data", "pipeline.md"));
  if (pipeTxt) {
    for (const rawLine of pipeTxt.replace(/\r\n/g, "\n").split("\n")) {
      const line = rawLine.trim();
      // Pending pipeline rows stay in pipeline.md until processed/reviewed so they do not bloat applications.
      const isDone = /^- \[x\] /i.test(line);
      if (!isDone) continue;
      // Rows bulk-skipped by career-ops/cleanup-backlog.mjs were never candidates: keep them out of applications.
      if (/\| SKIP \((?:title|location):/.test(line)) continue;
      const parts = splitMdRow(line.slice(6));
      const first = (parts[0] || "").trim();
      const isHashRow = first.startsWith("#");
      let url;
      let company;
      let role;
      if (isHashRow) {
        url = (parts[1] || "").trim();
        const rawCompany = (parts[2] || "").trim();
        const rawRole = (parts[3] || "").trim();
        const isSkippedRow = /^#--$/.test(first) || /^skipped\b/i.test(rawCompany);
        if (isSkippedRow && !rawRole) {
          company = rawCompany && !/^skipped\b/i.test(rawCompany) ? rawCompany : "Unknown";
          role = "Unknown Role";
        } else {
          company = rawCompany || "Unknown";
          role = rawRole || "Unknown Role";
        }
      } else {
        url = first;
        company = (parts[1] || "").trim() || "Unknown";
        role = (parts[2] || "").trim() || "Unknown Role";
      }
      // Unlabelled rows (e.g. "- [x] #--" skipped lines) carry no identity: never import them.
      if (company === "Unknown" && role === "Unknown Role") continue;
      const location =
        parts
          .slice(isHashRow ? 4 : 3)
          .find((c) => c && !isNonLocationCell(c)) || "";
      const skippedLine = /\b(?:SKIP|skipped)\b/i.test(line) || /^#--$/.test(first);
      const st = skippedLine ? "skipped" : "reviewed";
      upsertApplication({
        company,
        role,
        url,
        normUrl: url ? norm(url) : "",
        source: "career-ops-pipeline",
        status: st,
        location,
        skipDisk: st === "skipped",
        preserveManualStatus: true,
      });
      opsPipeline++;
    }
  }

  // 3. ai-job-search/job_search_tracker.csv
  const aioCsvTxt = readOptional(path.join(resolvedAioDir, "job_search_tracker.csv"));
  if (aioCsvTxt) {
    for (const r of parseCsv(aioCsvTxt)) {
      if (!r.company && !r.role) continue;
      const urls = extractUrls(r.source || "");
      const url = urls[0] || "";
      const st = canonicalStatus(r.status, "reviewed");
      const appliedAt = APPLIED_STATUS_RE.test(st) && r.date ? String(r.date).trim() : null;
      const app = upsertApplication({
        company: r.company || "Unknown",
        role: r.role || "Unknown Role",
        url,
        normUrl: url ? norm(url) : "",
        source: "ai-job-search",
        status: st,
        score: r.fit_rating || "",
        notes: r.notes || "",
        appliedAt,
        preserveManualStatus: true,
      });
      aioTracker++;

      const pdfCandidates = [];
      if (r.cv_file) {
        pdfCandidates.push(path.resolve(resolvedAioDir, r.cv_file));
        pdfCandidates.push(path.resolve(REPO_ROOT, r.cv_file));
      }
      pdfCandidates.push(...findAioAppPdfs(resolvedAioDir, app.company, app.role));

      for (const cand of new Set(pdfCandidates)) {
        if (attachIfNew(app, cand, "Synced from ai-job-search", createdResumeFiles)) {
          resumesAttached++;
          app.resumes = getResumesForApp(initDb(), app.id);
        }
      }
    }
  }
  });
  try {
    runSync();
  } catch (err) {
    for (const absPath of createdResumeFiles) {
      try { fs.unlinkSync(absPath); } catch {}
    }
    throw err;
  }
  for (const id of cleanedLocationIds) {
    const row = db.prepare("SELECT * FROM applications WHERE id = ?").get(id);
    if (!row || !row.folder_path) continue;
    try {
      const folderAbs = assertInsideLocalData(path.resolve(REPO_ROOT, row.folder_path));
      if (fs.existsSync(folderAbs)) writeJobJson(row, getResumesForApp(db, row.id));
    } catch {}
  }
  const prunedUnknown = pruneUnknownPipelineRows(db);

  return {
    opsApplications,
    opsPipeline,
    aioTracker,
    resumesAttached,
    cleanedLocations: cleanedLocationIds.length,
    prunedUnknown,
    total: opsApplications + opsPipeline + aioTracker,
  };
}

// Remove stale pipeline rows that carry no identity (Unknown / Unknown Role) and have no
// attached resumes, then clean up any leftover empty folders they created on disk.
function pruneUnknownPipelineRows(db) {
  const rows = db.prepare(`
    SELECT id FROM applications
    WHERE source = 'career-ops-pipeline' AND company = 'Unknown' AND role = 'Unknown Role'
      AND id NOT IN (SELECT application_id FROM resume_versions)
  `).all();
  if (!rows.length) return 0;
  const del = db.prepare("DELETE FROM applications WHERE id = ?");
  for (const r of rows) del.run(r.id);
  const unknownDir = path.join(APPS_DIR, "unknown");
  try {
    for (const name of fs.readdirSync(unknownDir)) {
      if (!/^unknown-role/.test(name)) continue;
      const dir = path.join(unknownDir, name);
      try {
        if (fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch {}
    }
    if (fs.readdirSync(unknownDir).length === 0) fs.rmdirSync(unknownDir);
  } catch {}
  return rows.length;
}

/**
 * Fast SQLite-only status counts for /api/state (no disk scans).
 */
export function getTrackingSummary() {
  const db = initDb();
  const rows = db.prepare("SELECT status, COUNT(*) AS n FROM applications GROUP BY status").all();
  const counts = {};
  let total = 0;
  for (const r of rows) {
    const key = String(r.status || "").trim().toLowerCase();
    const n = Number(r.n) || 0;
    counts[key] = (counts[key] || 0) + n;
    total += n;
  }
  const latest = db.prepare("SELECT MAX(applied_at) AS t FROM applications").get();
  return {
    total,
    applied: counts.applied || 0,
    reviewed: counts.reviewed || 0,
    pending: counts.pending || 0,
    interview: counts.interview || 0,
    offer: counts.offer || 0,
    rejected: counts.rejected || 0,
    skipped: (counts.skipped || 0) + (counts.ignored || 0),
    latestAppliedAt: latest?.t || null,
  };
}

/**
 * Read a setting by key, JSON.parsing the stored value with fallback to raw string or `fallback`.
 */
export function getSetting(key, fallback = null) {
  const db = initDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(String(key));
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value ?? fallback;
  }
}

/**
 * Upsert a setting key with JSON-serialized value and updated_at timestamp.
 */
export function setSetting(key, value) {
  const db = initDb();
  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(String(key), JSON.stringify(value === undefined ? null : value), new Date().toISOString());
}

/**
 * Return all settings as a `{ [key]: parsedValue }` object.
 */
export function getAllSettings() {
  const db = initDb();
  const rows = db.prepare("SELECT key, value FROM settings").all();
  const out = {};
  for (const row of rows) {
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      out[row.key] = row.value;
    }
  }
  return out;
}

// ---------- Google Sheet / 15-Column Sheet Tracker ----------

export const DEFAULT_GOOGLE_SHEET_URL = "";

export const SHEET_COLUMNS = [
  "Company Name",
  "Role",
  "JD Link / Summary",
  "Date Applied",
  "Status",
  "Referral (Yes/No)",
  "Referrer Name & Contact",
  "Location / Mode",
  "Compensation / CTC",
  "Next Step / Follow-Up Date",
  "Application URL",
  "Notes",
  "Follow-Up Done",
  "Days Since Applied",
  "Action / Alert",
];

export function extractGoogleSheetInfo(rawUrl) {
  const txt = String(rawUrl || "").trim();
  if (!txt) return null;
  let parsed;
  try {
    parsed = new URL(txt);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || !/^(?:docs|sheets)\.google\.com$/i.test(parsed.hostname)) return null;
  const m = parsed.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!m) return null;
  const sheetId = m[1];
  const gidFromQuery = parsed.searchParams.get("gid");
  const gidFromHash = (parsed.hash.match(/gid=([0-9]+)/) || [])[1];
  const gid = gidFromQuery || gidFromHash || "";
  return {
    sheetId,
    gid,
    editUrl: `https://docs.google.com/spreadsheets/d/${sheetId}/edit${gid ? `#gid=${gid}` : ""}`,
    csvExportUrl: `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv${gid ? `&gid=${gid}` : ""}`,
  };
}

export function parseSheetDate(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
  if (m) {
    const day = m[1].padStart(2, "0");
    const mon = m[2].padStart(2, "0");
    const yr = m[3].length === 2 ? `20${m[3]}` : m[3];
    const iso = `${yr}-${mon}-${day}`;
    if (!Number.isNaN(Date.parse(iso))) return iso;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

function formatSheetStatus(st) {
  const s = String(st || "applied").trim().toLowerCase();
  if (!s) return "Applied";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function sheetRowFromApp(app) {
  const statusRaw = String(app.status || "pending").trim();
  const statusLabel = formatSheetStatus(statusRaw);
  const dateApplied = parseSheetDate(app.applied_at) || (APPLIED_STATUS_RE.test(statusRaw) ? parseSheetDate(app.created_at) : "") || "";
  let daysSince = "";
  if (dateApplied) {
    const ms = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) - Date.parse(`${dateApplied}T00:00:00Z`);
    if (Number.isFinite(ms)) daysSince = Math.max(0, Math.floor(ms / 86400000));
  }
  const followUpDone = Boolean(app.follow_up_done);
  const stLow = statusRaw.toLowerCase();
  const terminal = ["rejected", "closed", "hired", "accepted", "offer", "skipped", "ignored"].includes(stLow);
  // A real date in "next step" decides when the follow-up is due; free text leaves the 7-day rule in charge.
  const today = new Date().toISOString().slice(0, 10);
  const nextRaw = String(app.next_step_date || "").trim();
  const nextIso = /^\d{4}-\d{2}-\d{2}$/.test(nextRaw) && !Number.isNaN(Date.parse(`${nextRaw}T00:00:00Z`)) ? nextRaw : "";
  const followUpDue = !followUpDone && !terminal && (nextIso ? nextIso <= today : typeof daysSince === "number" && daysSince >= 7);
  let actionAlert = "";
  if (followUpDone) actionAlert = "Followed up";
  else if (terminal) actionAlert = statusLabel;
  else if (nextIso && followUpDue) actionAlert = nextIso < today ? `Overdue ${nextIso}` : `Due today ${nextIso}`;
  else if (app.next_step_date) actionAlert = `Follow up ${app.next_step_date}`;
  else if (followUpDue) actionAlert = "Follow up due (7d+)";
  else if (stLow === "applied" || stLow === "submitted") actionAlert = "Wait / track reply";
  else if (stLow === "interview" || stLow === "assessment") actionAlert = "Prep interview";

  const locationMode = app.work_mode || app.location || "";
  const jdLink = app.jd_summary || app.url || "";
  const referral = app.referral || "No";

  return {
    id: app.id,
    source: app.source || "manual",
    company: app.company || "",
    role: app.role || "",
    jdSummary: jdLink,
    dateApplied,
    status: statusLabel,
    statusLower: stLow,
    referral,
    referrer: app.referrer || "",
    locationMode,
    compensation: app.compensation || "",
    nextStepDate: app.next_step_date || "",
    url: app.url || "",
    notes: app.notes || "",
    followUpDone,
    daysSince,
    actionAlert,
    followUpDue,
    values: [
      app.company || "",
      app.role || "",
      jdLink,
      dateApplied,
      statusLabel,
      referral,
      app.referrer || "",
      locationMode,
      app.compensation || "",
      app.next_step_date || "",
      app.url || "",
      app.notes || "",
      followUpDone ? "TRUE" : "FALSE",
      daysSince === "" ? "" : String(daysSince),
      actionAlert,
    ],
  };
}

export function listSheetRows({ includePending = false } = {}) {
  const db = initDb();
  const where = includePending
    ? ""
    : "WHERE LOWER(status) != 'pending' OR source = 'google-sheet' OR (applied_at IS NOT NULL AND applied_at != '')";
  const rows = db
    .prepare(`SELECT * FROM applications ${where} ORDER BY COALESCE(applied_at, created_at) DESC, updated_at DESC, id DESC`)
    .all();
  return rows.map((r) => sheetRowFromApp(r));
}

export function updateSheetRow(id, fields = {}) {
  const db = initDb();
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) throw notFoundError("Invalid application id");
  const existing = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
  if (!existing) throw notFoundError(`Application ${numId} not found`);

  const now = new Date().toISOString();
  const nextCompany = fields.company !== undefined ? (String(fields.company).trim() || existing.company) : existing.company;
  const nextRole = fields.role !== undefined ? (String(fields.role).trim() || existing.role) : existing.role;
  const nextUrl = fields.url !== undefined ? String(fields.url).trim() : existing.url;
  const nextNorm = nextUrl ? defaultNormUrl(nextUrl) : existing.norm_url;
  const nextJd = fields.jdSummary !== undefined ? String(fields.jdSummary).trim() : existing.jd_summary;
  const statusExplicit = fields.status !== undefined && fields.status !== null && String(fields.status).trim() !== "";
  const nextStatus = statusExplicit ? String(fields.status).trim().toLowerCase() : existing.status;
  const nextStatusManual = statusExplicit ? 1 : (existing.status_manual ? 1 : 0);
  const parsedDate = fields.dateApplied !== undefined ? (parseSheetDate(fields.dateApplied) || (fields.dateApplied === "" ? null : existing.applied_at)) : existing.applied_at;
  // clearDateApplied is for undoing a status change that stamped the date.
  const nextAppliedAt = fields.clearDateApplied === true
    ? null
    : parsedDate || (APPLIED_STATUS_RE.test(nextStatus) && !existing.applied_at ? now.slice(0, 10) : existing.applied_at);
  const nextRef = fields.referral !== undefined ? (String(fields.referral).trim() || "No") : existing.referral;
  const nextReferrer = fields.referrer !== undefined ? String(fields.referrer).trim() : existing.referrer;
  const nextWorkMode = fields.locationMode !== undefined ? String(fields.locationMode).trim() : existing.work_mode;
  const nextLoc = fields.locationMode !== undefined ? String(fields.locationMode).trim() : existing.location;
  const nextComp = fields.compensation !== undefined ? String(fields.compensation).trim() : existing.compensation;
  const nextStep = fields.nextStepDate !== undefined ? String(fields.nextStepDate).trim() : existing.next_step_date;
  const nextNotes = fields.notes !== undefined ? String(fields.notes) : existing.notes;
  const nextFollow = fields.followUpDone !== undefined ? (fields.followUpDone ? 1 : 0) : existing.follow_up_done;

  db.prepare(`
    UPDATE applications SET
      company = ?, role = ?, url = ?, norm_url = ?, jd_summary = ?, status = ?, status_manual = ?,
      applied_at = ?, referral = ?, referrer = ?, location = ?, work_mode = ?,
      compensation = ?, next_step_date = ?, notes = ?, follow_up_done = ?, updated_at = ?
    WHERE id = ?
  `).run(
    nextCompany, nextRole, nextUrl, nextNorm, nextJd, nextStatus, nextStatusManual,
    nextAppliedAt, nextRef, nextReferrer, nextLoc, nextWorkMode,
    nextComp, nextStep, nextNotes, nextFollow, now, numId
  );

  const updated = db.prepare("SELECT * FROM applications WHERE id = ?").get(numId);
  const resumes = getResumesForApp(db, numId);
  writeJobJson(updated, resumes);
  return sheetRowFromApp(updated);
}

function parseRfcCsv(text) {
  const rows = [];
  let row = [], cell = "", inQuotes = false;
  const src = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export function importGoogleSheetCsv(csvText, { normUrlFn } = {}) {
  const db = initDb();
  const norm = typeof normUrlFn === "function" ? normUrlFn : defaultNormUrl;
  const grid = parseRfcCsv(csvText);
  if (!grid.length) return { imported: 0, skipped: 0 };
  const headers = grid[0].map((h) => String(h || "").trim().toLowerCase());
  const col = (...names) => headers.findIndex((h) => names.some((n) => h === n || h.includes(n)));

  const idxCompany = col("company name", "company");
  const idxRole = col("role", "title", "position");
  const idxJd = col("jd link", "jd summary", "summary");
  const idxDate = col("date applied", "applied date", "date");
  const idxStatus = col("status");
  const idxRef = col("referral (yes/no)", "referral");
  const idxReferrer = col("referrer");
  const idxLoc = col("location / mode", "location");
  const idxComp = col("compensation", "ctc", "salary");
  const idxNext = col("next step", "follow-up date");
  const idxAppUrl = col("application url", "apply url", "url");
  const idxNotes = col("notes");
  const idxDone = col("follow-up done");

  let imported = 0, skipped = 0;
  const runImport = db.transaction(() => {
    for (const cells of grid.slice(1)) {
      const company = String((idxCompany >= 0 ? cells[idxCompany] : cells[0]) || "").trim();
      const role = String((idxRole >= 0 ? cells[idxRole] : cells[1]) || "").trim();
      if (!company && !role) { skipped++; continue; }

      const jdSummary = String((idxJd >= 0 ? cells[idxJd] : "") || "").trim();
      const rawAppUrl = String((idxAppUrl >= 0 ? cells[idxAppUrl] : "") || "").trim();
      const url = rawAppUrl || (/^https?:\/\//i.test(jdSummary) ? jdSummary : "");
      const dateApplied = parseSheetDate(idxDate >= 0 ? cells[idxDate] : "");
      const status = canonicalStatus(idxStatus >= 0 ? cells[idxStatus] : "", "applied");
      const referral = String((idxRef >= 0 ? cells[idxRef] : "") || "No").trim() || "No";
      const referrer = String((idxReferrer >= 0 ? cells[idxReferrer] : "") || "").trim();
      const workMode = String((idxLoc >= 0 ? cells[idxLoc] : "") || "").trim();
      const compensation = String((idxComp >= 0 ? cells[idxComp] : "") || "").trim();
      const nextStepDate = String((idxNext >= 0 ? cells[idxNext] : "") || "").trim();
      const notes = String((idxNotes >= 0 ? cells[idxNotes] : "") || "").trim();
      const doneRaw = String((idxDone >= 0 ? cells[idxDone] : "") || "").trim();
      const followUpDone = /^true|yes|1$/i.test(doneRaw);

      upsertApplication({
        company: company || "Unknown",
        role: role || "Unknown Role",
        url,
        normUrl: url ? norm(url) : "",
        source: "google-sheet",
        status,
        location: workMode,
        workMode,
        jdSummary,
        referral,
        referrer,
        compensation,
        nextStepDate,
        notes,
        appliedAt: dateApplied,
        followUpDone,
      });
      imported++;
    }
  });
  runImport();
  return { imported, skipped };
}

function escapeCsvCell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function serializeSheetCsv(sheetRows) {
  const lines = [SHEET_COLUMNS.map(escapeCsvCell).join(",")];
  for (const r of sheetRows) lines.push(r.values.map(escapeCsvCell).join(","));
  return lines.join("\r\n") + "\r\n";
}

export function serializeSheetTsv(sheetRows) {
  const clean = (v) => {
    let s = String(v ?? "").replace(/[\t\r\n]+/g, " ");
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return s;
  };
  const lines = [SHEET_COLUMNS.map(clean).join("\t")];
  for (const r of sheetRows) lines.push(r.values.map(clean).join("\t"));
  return lines.join("\n") + "\n";
}
