import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_TRACKING_DB = path.join(HERE, "tracking-db.mjs");
const SRC_UTILS = path.join(HERE, "utils.mjs");

const tempDirs = [];

async function loadIsolatedEnv(prefix = "tracking-db-test-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  const libDir = path.join(root, "lib");
  fs.mkdirSync(libDir, { recursive: true });
  fs.copyFileSync(SRC_TRACKING_DB, path.join(libDir, "tracking-db.mjs"));
  fs.copyFileSync(SRC_UTILS, path.join(libDir, "utils.mjs"));

  const opsDir = path.join(root, "ops");
  const aioDir = path.join(root, "aio");
  fs.mkdirSync(path.join(opsDir, "data"), { recursive: true });
  fs.mkdirSync(path.join(opsDir, "output"), { recursive: true });
  fs.mkdirSync(path.join(aioDir, "documents", "applications"), { recursive: true });

  const modUrl = pathToFileURL(path.join(libDir, "tracking-db.mjs")).href;
  const mod = await import(modUrl);
  return { root, opsDir, aioDir, mod };
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("tracking-db D1: nested transactions and stray file cleanup", () => {
  it("syncFromFiles attaches career-ops and ai-job-search PDFs without nested-transaction crash", async () => {
    const { opsDir, aioDir, mod } = await loadIsolatedEnv();
    const opsPdf = path.join(opsDir, "output", "acme-backend-engineer.pdf");
    const aioPdfDir = path.join(aioDir, "documents", "applications", "globex-platform-engineer");
    fs.mkdirSync(aioPdfDir, { recursive: true });
    const aioPdf = path.join(aioPdfDir, "cv.pdf");
    fs.writeFileSync(opsPdf, "%PDF-1.4 ops dummy content");
    fs.writeFileSync(aioPdf, "%PDF-1.4 aio dummy content");

    fs.writeFileSync(
      path.join(opsDir, "data", "applications.md"),
      [
        "| # | Date | Company | Role | Status | Score | PDF | Notes |",
        "| -- | ---- | ------- | ---- | ------ | ----- | --- | ----- |",
        "| 1 | 2026-01-10 | Acme | Backend Engineer | applied | 4.2/5 | [pdf](output/acme-backend-engineer.pdf) | https://example.com/acme-be |",
      ].join("\n") + "\n"
    );

    fs.writeFileSync(
      path.join(aioDir, "job_search_tracker.csv"),
      [
        "company,role,source,status,date,fit_rating,cv_file,notes",
        "Globex,Platform Engineer,https://example.com/globex-pe,applied,2026-01-12,4/5,documents/applications/globex-platform-engineer/cv.pdf,Direct",
      ].join("\n") + "\n"
    );

    const res = mod.syncFromFiles({ opsDir, aioDir });
    expect(res.opsApplications).toBe(1);
    expect(res.aioTracker).toBe(1);
    expect(res.resumesAttached).toBe(2);

    const { applications } = mod.listApplications();
    expect(applications).toHaveLength(2);
    for (const app of applications) {
      expect(app.resumes).toHaveLength(1);
    }
  });

  it("saveBaseResume and attachResumeVersion work inside db.transaction()", async () => {
    const { mod } = await loadIsolatedEnv();
    const db = mod.initDb();
    const app = mod.upsertApplication({
      company: "NestedCo",
      role: "Engineer",
      url: "https://example.com/nested",
      status: "reviewed",
    });

    const tx = db.transaction(() => {
      const base = mod.saveBaseResume({ filename: "base.txt", text: "My base resume" });
      expect(base.active).not.toBeNull();
      const updated = mod.attachResumeVersion(app.id, {
        filename: "tailored.pdf",
        buffer: Buffer.from("%PDF-1.4 nested"),
        markSent: true,
      });
      expect(updated.status).toBe("applied");
      expect(updated.resumes).toHaveLength(1);
    });
    tx();

    expect(mod.getActiveBaseResume().active?.filename).toBe("base.txt");
    expect(mod.getApplication(app.id)?.resumes).toHaveLength(1);
  });

  it("attachResumeVersion leaves no stray file when DB insert fails", async () => {
    const { mod } = await loadIsolatedEnv();
    const db = mod.initDb();
    const app = mod.upsertApplication({
      company: "FailAttach",
      role: "Engineer",
      url: "https://example.com/fail-attach",
      status: "reviewed",
    });
    const resumesDir = path.join(mod.APPS_DIR, app.company_slug, app.job_slug, "resumes");

    db.exec(`
      CREATE TRIGGER fail_rv_insert
      BEFORE INSERT ON resume_versions
      BEGIN
        SELECT RAISE(ABORT, 'boom rv');
      END;
    `);

    expect(() =>
      mod.attachResumeVersion(app.id, {
        filename: "should-clean.pdf",
        buffer: Buffer.from("%PDF-1.4 nope"),
        markSent: true,
      })
    ).toThrow("boom rv");

    expect(listFilesRecursive(resumesDir)).toEqual([]);
    expect(mod.getApplication(app.id)?.status).toBe("reviewed");
    expect(mod.getApplication(app.id)?.resumes).toEqual([]);
  });

  it("saveBaseResume leaves no stray file and preserves prior active resume when DB insert fails", async () => {
    const { mod } = await loadIsolatedEnv();
    const db = mod.initDb();
    const first = mod.saveBaseResume({ filename: "first.txt", text: "First resume" });
    const firstActiveId = first.active.id;
    const beforeFiles = listFilesRecursive(mod.BASE_RESUME_DIR).sort();

    db.exec(`
      CREATE TRIGGER fail_br_insert
      BEFORE INSERT ON base_resumes
      BEGIN
        SELECT RAISE(ABORT, 'boom br');
      END;
    `);

    expect(() =>
      mod.saveBaseResume({ filename: "second.txt", text: "Second resume" })
    ).toThrow("boom br");

    const afterFiles = listFilesRecursive(mod.BASE_RESUME_DIR).sort();
    expect(afterFiles).toEqual(beforeFiles);
    expect(mod.getActiveBaseResume().active?.id).toBe(firstActiveId);
    expect(fs.readFileSync(path.join(mod.BASE_RESUME_DIR, "base-resume.txt"), "utf8")).toBe("First resume");
  });

  it("syncFromFiles deletes newly attached resume files if the outer transaction aborts later", async () => {
    const { opsDir, aioDir, mod } = await loadIsolatedEnv();
    const db = mod.initDb();

    const opsPdf = path.join(opsDir, "output", "alpha-dev.pdf");
    fs.writeFileSync(opsPdf, "%PDF-1.4 alpha");

    const existingApp = mod.upsertApplication({
      company: "KeepCo",
      role: "Dev",
      url: "https://example.com/keep",
      status: "applied",
    });
    const kept = mod.attachResumeVersion(existingApp.id, {
      filename: "existing.pdf",
      buffer: Buffer.from("%PDF-1.4 keep me"),
      markSent: false,
    });
    const keptFile = path.join(mod.LOCAL_DATA_DIR, "..", kept.resumes[0].stored_path);

    fs.writeFileSync(
      path.join(opsDir, "data", "applications.md"),
      [
        "| # | Date | Company | Role | Status | PDF | Notes |",
        "| -- | ---- | ------- | ---- | ------ | --- | ----- |",
        "| 1 | 2026-01-10 | Alpha | Dev | applied | [pdf](output/alpha-dev.pdf) | https://example.com/alpha-dev |",
        "| 2 | 2026-01-11 | BoomCo | Dev | applied | | https://example.com/boom-dev |",
      ].join("\n") + "\n"
    );

    db.exec(`
      CREATE TRIGGER fail_boom_co
      BEFORE INSERT ON applications
      WHEN NEW.company = 'BoomCo'
      BEGIN
        SELECT RAISE(ABORT, 'late sync failure');
      END;
    `);

    expect(() => mod.syncFromFiles({ opsDir, aioDir })).toThrow("late sync failure");

    const allFiles = listFilesRecursive(mod.APPS_DIR).filter((f) => f.endsWith(".pdf"));
    expect(allFiles).toEqual([keptFile]);
    expect(mod.listApplications().applications).toHaveLength(1);
  });
});

describe("tracking-db D2: attachResumeVersion markSent only moves status forward", () => {
  it("moves pending/reviewed forward to applied but preserves applied/interview/offer/rejected/hired", async () => {
    const { mod } = await loadIsolatedEnv();
    const cases = [
      { initial: "pending", expected: "applied" },
      { initial: "reviewed", expected: "applied" },
      { initial: "applied", expected: "applied" },
      { initial: "interview", expected: "interview" },
      { initial: "offer", expected: "offer" },
      { initial: "rejected", expected: "rejected" },
      { initial: "hired", expected: "hired" },
      { initial: "entrevista", expected: "entrevista" },
      { initial: "oferta", expected: "oferta" },
      { initial: "rechazado", expected: "rechazado" },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const app = mod.upsertApplication({
        company: `Co${i}`,
        role: "Engineer",
        url: `https://example.com/co-${i}`,
        status: c.initial,
      });
      const updated = mod.attachResumeVersion(app.id, {
        filename: `cv-${i}.pdf`,
        buffer: Buffer.from(`%PDF-1.4 case ${i}`),
        markSent: true,
      });
      expect(updated.status).toBe(c.expected);
      expect(updated.resumes[0].sent_at).toBeTruthy();
      expect(updated.applied_at).toBeTruthy();
    }
  });

  it("syncFromFiles attachIfNew does not downgrade interview/offer/rejected to applied", async () => {
    const { opsDir, aioDir, mod } = await loadIsolatedEnv();
    for (const slug of ["intco-eng", "offco-eng", "rejco-eng"]) {
      fs.writeFileSync(path.join(opsDir, "output", `${slug}.pdf`), `%PDF-1.4 ${slug}`);
    }
    fs.writeFileSync(
      path.join(opsDir, "data", "applications.md"),
      [
        "| # | Date | Company | Role | Status | PDF | Notes |",
        "| -- | ---- | ------- | ---- | ------ | --- | ----- |",
        "| 1 | 2026-01-10 | IntCo | Eng | interview | [pdf](output/intco-eng.pdf) | https://example.com/intco |",
        "| 2 | 2026-01-11 | OffCo | Eng | offer | [pdf](output/offco-eng.pdf) | https://example.com/offco |",
        "| 3 | 2026-01-12 | RejCo | Eng | rejected | [pdf](output/rejco-eng.pdf) | https://example.com/rejco |",
      ].join("\n") + "\n"
    );

    const res = mod.syncFromFiles({ opsDir, aioDir });
    expect(res.resumesAttached).toBe(3);

    const byCompany = Object.fromEntries(
      mod.listApplications().applications.map((a) => [a.company, a])
    );
    expect(byCompany.IntCo.status).toBe("interview");
    expect(byCompany.OffCo.status).toBe("offer");
    expect(byCompany.RejCo.status).toBe("rejected");
  });
});

describe("tracking-db D3: findAioAppPdfs requires role to match", () => {
  it("does not attach another role's PDF from the same company", async () => {
    const { opsDir, aioDir, mod } = await loadIsolatedEnv();

    const otherDir = path.join(aioDir, "documents", "applications", "acme-data-scientist");
    const exactDir = path.join(aioDir, "documents", "applications", "acme-software-engineer");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(exactDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, "ds_resume.pdf"), "%PDF-1.4 wrong role");
    fs.writeFileSync(path.join(exactDir, "swe_resume.pdf"), "%PDF-1.4 right role");
    fs.writeFileSync(path.join(exactDir, "cover_letter.pdf"), "%PDF-1.4 cover");

    fs.writeFileSync(
      path.join(aioDir, "job_search_tracker.csv"),
      [
        "company,role,source,status,date,fit_rating,cv_file,notes",
        "Acme,Software Engineer,https://example.com/acme-swe,applied,2026-01-10,4/5,,",
        "Acme,Frontend Engineer,https://example.com/acme-fe,applied,2026-01-11,4/5,,",
      ].join("\n") + "\n"
    );

    mod.syncFromFiles({ opsDir, aioDir });
    const byRole = Object.fromEntries(
      mod.listApplications().applications.map((a) => [a.role, a])
    );
    expect(byRole["Software Engineer"].resumes.map((r) => r.filename)).toEqual(["swe_resume.pdf"]);
    expect(byRole["Frontend Engineer"].resumes).toEqual([]);
  });
});

describe("tracking-db D4: hand-set statuses survive syncFromFiles", () => {
  it("safely migrates existing databases lacking status_manual column", async () => {
    const { root, mod } = await loadIsolatedEnv();
    const { Database } = await import("bun:sqlite");
    fs.mkdirSync(path.join(root, "local-data"), { recursive: true });
    const db = new Database(path.join(root, "local-data", "job-search.db"));
    db.exec(`
      CREATE TABLE applications (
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
      INSERT INTO applications (company, company_slug, role, job_slug, folder_path, created_at, updated_at)
      VALUES ('OldCo', 'oldco', 'Eng', 'eng', 'local-data/applications/oldco/eng', '2026-01-01', '2026-01-01');
    `);
    db.close();

    const migrated = mod.initDb();
    const cols = migrated.prepare("PRAGMA table_info(applications)").all().map((c) => c.name);
    expect(cols).toContain("status_manual");
    const row = mod.listApplications().applications[0];
    expect(row.company).toBe("OldCo");
    expect(row.status_manual).toBe(0);
  });

  it("never lets syncFromFiles overwrite statuses set via updateApplicationStatus or updateSheetRow", async () => {
    const { opsDir, aioDir, mod } = await loadIsolatedEnv();

    const appSkipped = mod.upsertApplication({
      company: "SkipCo",
      role: "Eng",
      url: "https://example.com/skipco",
      status: "reviewed",
    });
    mod.updateApplicationStatus(appSkipped.id, { status: "skipped" });

    const appPending = mod.upsertApplication({
      company: "PendCo",
      role: "Eng",
      url: "https://example.com/pendco",
      status: "reviewed",
    });
    mod.updateApplicationStatus(appPending.id, { status: "pending" });

    const appSheet = mod.upsertApplication({
      company: "SheetCo",
      role: "Eng",
      url: "https://example.com/sheetco",
      status: "applied",
    });
    mod.updateSheetRow(appSheet.id, { status: "interview" });

    const appAppliedManual = mod.upsertApplication({
      company: "AppliedCo",
      role: "Eng",
      url: "https://example.com/appliedco",
      status: "reviewed",
    });
    mod.updateApplicationStatus(appAppliedManual.id, { status: "applied" });

    const appNotesOnly = mod.upsertApplication({
      company: "NoteCo",
      role: "Eng",
      url: "https://example.com/noteco",
      status: "reviewed",
    });
    mod.updateApplicationStatus(appNotesOnly.id, { notes: "only note changed" });

    const appSheetNotesOnly = mod.upsertApplication({
      company: "SheetNoteCo",
      role: "Eng",
      url: "https://example.com/sheetnoteco",
      status: "reviewed",
    });
    mod.updateSheetRow(appSheetNotesOnly.id, { notes: "sheet note only" });

    fs.writeFileSync(
      path.join(opsDir, "data", "applications.md"),
      [
        "| # | Date | Company | Role | Status | Notes |",
        "| -- | ---- | ------- | ---- | ------ | ----- |",
        "| 1 | 2026-01-10 | SkipCo | Eng | applied | https://example.com/skipco |",
        "| 2 | 2026-01-11 | PendCo | Eng | applied | https://example.com/pendco |",
        "| 3 | 2026-01-12 | SheetCo | Eng | offer | https://example.com/sheetco |",
        "| 4 | 2026-01-13 | AppliedCo | Eng | rejected | https://example.com/appliedco |",
        "| 5 | 2026-01-14 | NoteCo | Eng | applied | https://example.com/noteco |",
        "| 6 | 2026-01-15 | SheetNoteCo | Eng | applied | https://example.com/sheetnoteco |",
      ].join("\n") + "\n"
    );

    mod.syncFromFiles({ opsDir, aioDir });

    const byCo = Object.fromEntries(mod.listApplications().applications.map((a) => [a.company, a]));
    expect(byCo.SkipCo.status).toBe("skipped");
    expect(byCo.SkipCo.applied_at).toBeNull();
    expect(byCo.PendCo.status).toBe("pending");
    expect(byCo.PendCo.applied_at).toBeNull();
    expect(byCo.SheetCo.status).toBe("interview");
    expect(byCo.AppliedCo.status).toBe("applied");
    expect(byCo.NoteCo.status).toBe("applied");
    expect(byCo.SheetNoteCo.status).toBe("applied");
  });

  it("explicit manual apply and attachResumeVersion still advance hand-set statuses", async () => {
    const { mod } = await loadIsolatedEnv();

    const app1 = mod.upsertApplication({
      company: "ManualCo",
      role: "Eng",
      url: "https://example.com/manualco",
      status: "reviewed",
    });
    mod.updateApplicationStatus(app1.id, { status: "skipped" });
    const afterManualApply = mod.upsertApplication({
      company: "ManualCo",
      role: "Eng",
      url: "https://example.com/manualco",
      status: "applied",
    });
    expect(afterManualApply.status).toBe("applied");

    const app2 = mod.upsertApplication({
      company: "AttachCo",
      role: "Eng",
      url: "https://example.com/attachco",
      status: "reviewed",
    });
    mod.updateApplicationStatus(app2.id, { status: "pending" });
    const afterAttach = mod.attachResumeVersion(app2.id, {
      filename: "cv.pdf",
      buffer: Buffer.from("%PDF-1.4 attach"),
      markSent: true,
    });
    expect(afterAttach.status).toBe("applied");
  });
});

describe("tracking-db D5: pipeline score/PDF cells ignored and cleaned up", () => {
  it("skips score and PDF cells when parsing pipeline locations and cleans existing bad values", async () => {
    const { root, opsDir, aioDir, mod } = await loadIsolatedEnv();

    const stale = mod.upsertApplication({
      company: "StaleCo",
      role: "Backend Engineer",
      url: "https://example.com/stale",
      source: "career-ops-pipeline",
      status: "reviewed",
      location: "3.8/5",
    });
    const staleReplaced = mod.upsertApplication({
      company: "ReplacedCo",
      role: "Dev",
      url: "https://example.com/replaced",
      source: "career-ops-pipeline",
      status: "reviewed",
      location: "4/5",
    });
    const staleSkipped = mod.upsertApplication({
      company: "SkippedBadLoc",
      role: "Dev",
      url: "https://example.com/skipped-bad",
      source: "career-ops-pipeline",
      status: "skipped",
      location: "PDF ✅",
      skipDisk: true,
    });
    const valid = mod.upsertApplication({
      company: "ValidLocCo",
      role: "Dev",
      url: "https://example.com/valid-loc",
      source: "career-ops-pipeline",
      status: "reviewed",
      location: "Bengaluru, India",
    });

    fs.writeFileSync(
      path.join(opsDir, "data", "pipeline.md"),
      [
        "- [x] #001 | https://example.com/a | Alpha | Backend Engineer | 3.8/5 | PDF ✅",
        "- [x] #002 | https://example.com/b | Beta | Frontend Engineer | **4.5/5** | PDF ❌",
        "- [x] #003 | https://example.com/c | Gamma | SRE | 3.8/5 | PDF ✅ | Remote",
        "- [x] #004 | https://example.com/d | Delta | ML Engineer | London (Hybrid 2/3 days) | 4.2/5 | PDF ✅",
        "- [x] #005 | https://example.com/replaced | ReplacedCo | Dev | 4/5 | PDF ✅ | Berlin",
      ].join("\n") + "\n"
    );

    const res = mod.syncFromFiles({ opsDir, aioDir });
    expect(res.cleanedLocations).toBe(3);

    const byCo = Object.fromEntries(mod.listApplications().applications.map((a) => [a.company, a]));
    expect(byCo.Alpha.location).toBe("");
    expect(byCo.Beta.location).toBe("");
    expect(byCo.Gamma.location).toBe("Remote");
    expect(byCo.Delta.location).toBe("London (Hybrid 2/3 days)");
    expect(byCo.StaleCo.location).toBe("");
    expect(byCo.ReplacedCo.location).toBe("Berlin");
    expect(byCo.SkippedBadLoc.location).toBe("");
    expect(byCo.ValidLocCo.location).toBe("Bengaluru, India");

    const staleJobJson = JSON.parse(fs.readFileSync(path.join(root, stale.folder_path, "job.json"), "utf8"));
    expect(staleJobJson.location).toBe("");
    const replacedJobJson = JSON.parse(fs.readFileSync(path.join(root, staleReplaced.folder_path, "job.json"), "utf8"));
    expect(replacedJobJson.location).toBe("Berlin");
    const validJobJson = JSON.parse(fs.readFileSync(path.join(root, valid.folder_path, "job.json"), "utf8"));
    expect(validJobJson.location).toBe("Bengaluru, India");
    expect(fs.existsSync(path.join(root, staleSkipped.folder_path))).toBe(false);
  });
});

describe("tracking-db D6 / C4: default Google Sheet URL removed", () => {
  it("exports empty DEFAULT_GOOGLE_SHEET_URL and preserves extractGoogleSheetInfo", async () => {
    const { mod } = await loadIsolatedEnv();
    expect(mod.DEFAULT_GOOGLE_SHEET_URL).toBe("");
    expect(mod.extractGoogleSheetInfo("")).toBeNull();
    expect(mod.extractGoogleSheetInfo("https://example.com/spreadsheets/d/abc")).toBeNull();
    expect(
      mod.extractGoogleSheetInfo("https://docs.google.com/spreadsheets/d/abc123_XYZ/edit#gid=42")
    ).toEqual({
      sheetId: "abc123_XYZ",
      gid: "42",
      editUrl: "https://docs.google.com/spreadsheets/d/abc123_XYZ/edit#gid=42",
      csvExportUrl: "https://docs.google.com/spreadsheets/d/abc123_XYZ/export?format=csv&gid=42",
    });
  });
});

describe("tracking-db: restoreApplicationState", () => {
  it("restores status, applied_at (including null), and status_manual verbatim and syncs job.json", async () => {
    const { root, mod } = await loadIsolatedEnv();
    const app = mod.upsertApplication({
      company: "RestoreCo",
      role: "Backend Engineer",
      url: "https://example.com/restoreco",
      status: "applied",
      appliedAt: "2026-12-22T10:00:00.000Z",
    });
    mod.updateApplicationStatus(app.id, { status: "applied" });
    expect(mod.getApplication(app.id).status_manual).toBe(1);

    const restoredAuto = mod.restoreApplicationState(app.id, {
      status: "reviewed",
      appliedAt: null,
      statusManual: 0,
    });
    expect(restoredAuto.status).toBe("reviewed");
    expect(restoredAuto.applied_at).toBeNull();
    expect(restoredAuto.status_manual).toBe(0);
    const jobJson1 = JSON.parse(fs.readFileSync(path.join(root, app.folder_path, "job.json"), "utf8"));
    expect(jobJson1.status).toBe("reviewed");
    expect(jobJson1.applied_at).toBeNull();
    expect(jobJson1.status_manual).toBe(0);

    const restoredManual = mod.restoreApplicationState(app.id, {
      status: "applied",
      appliedAt: "2026-01-15",
      statusManual: 1,
    });
    expect(restoredManual.status).toBe("applied");
    expect(restoredManual.applied_at).toBe("2026-01-15");
    expect(restoredManual.status_manual).toBe(1);

    expect(() => mod.restoreApplicationState(999999, { status: "pending" })).toThrow();
  });
});

describe("follow-up due from next step date", () => {
  it("uses an ISO next step date when there is one, the 7-day rule otherwise", async () => {
    const { mod } = await loadIsolatedEnv();
    const today = new Date().toISOString().slice(0, 10);
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const row = (next_step_date, extra = {}) => mod.sheetRowFromApp({ id: 1, status: "applied", applied_at: day(-30), next_step_date, ...extra });
    expect(row(day(5)).followUpDue).toBe(false);
    expect(row(day(-1))).toMatchObject({ followUpDue: true, actionAlert: `Overdue ${day(-1)}` });
    expect(row(today).actionAlert).toBe(`Due today ${today}`);
    expect(row("call Priya").followUpDue).toBe(true);
    expect(row(day(-1), { status: "reviewed", applied_at: null }).followUpDue).toBe(true);
    expect(row(day(-1), { status: "rejected" }).followUpDue).toBe(false);
    expect(row(day(-1), { follow_up_done: 1 }).followUpDue).toBe(false);
  });
});

describe("undoing a status change", () => {
  it("clears a date the change stamped, or puts the earlier date back", async () => {
    const { mod } = await loadIsolatedEnv();
    const app = mod.upsertApplication({ company: "Acme", role: "Engineer", source: "manual", status: "pending" });
    expect(mod.updateSheetRow(app.id, { status: "applied" }).dateApplied).not.toBe("");
    const undone = mod.updateSheetRow(app.id, { status: "pending", clearDateApplied: true });
    expect([undone.dateApplied, undone.status]).toEqual(["", "Pending"]);
    mod.updateSheetRow(app.id, { status: "applied" });
    expect(mod.updateSheetRow(app.id, { status: "pending", dateApplied: "2026-01-05" }).dateApplied).toBe("2026-01-05");
  });
});
