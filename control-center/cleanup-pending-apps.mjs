#!/usr/bin/env bun
/**
 * Remove stale pending career-ops-pipeline rows from local-data/job-search.db.
 * Dry-run by default; pass --apply to back up the DB and delete matching rows.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DB_PATH, initDb } from "../lib/tracking-db.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKUPS_DIR = path.join(HERE, "backups");
const APPLY = process.argv.includes("--apply");

const WHERE_CLAUSE = `
  source = 'career-ops-pipeline'
  AND LOWER(status) = 'pending'
  AND TRIM(COALESCE(notes, '')) = ''
  AND id NOT IN (SELECT application_id FROM resume_versions)
`;

function backupDb(db) {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // Ignore if DB is not in WAL mode
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(BACKUPS_DIR, `job-search.db.${stamp}.bak`);
  fs.copyFileSync(DB_PATH, dest);
  return dest;
}

function main() {
  const db = initDb();
  const totalBefore = db.prepare("SELECT COUNT(*) AS n FROM applications").get().n;
  const candidateCount = db.prepare(`SELECT COUNT(*) AS n FROM applications WHERE ${WHERE_CLAUSE}`).get().n;
  const protectedCount = db
    .prepare(
      `SELECT COUNT(*) AS n FROM applications
       WHERE source = 'career-ops-pipeline' AND LOWER(status) = 'pending'
         AND NOT (${WHERE_CLAUSE})`
    )
    .get().n;

  if (!APPLY) {
    console.log(`[dry-run] DB: ${DB_PATH}`);
    console.log(`[dry-run] Total applications: ${totalBefore}`);
    console.log(`[dry-run] Would delete (source=career-ops-pipeline, status=pending, no notes, no resumes): ${candidateCount}`);
    console.log(`[dry-run] Would keep (has notes or resumes): ${protectedCount}`);
    console.log(`[dry-run] Pass --apply to back up the DB and delete ${candidateCount} rows.`);
    return;
  }

  const backupPath = backupDb(db);
  const info = db.prepare(`DELETE FROM applications WHERE ${WHERE_CLAUSE}`).run();
  const totalAfter = db.prepare("SELECT COUNT(*) AS n FROM applications").get().n;
  console.log(`[apply] Backed up DB to: ${backupPath}`);
  console.log(`[apply] Deleted rows: ${info.changes}`);
  console.log(`[apply] Applications before: ${totalBefore}, after: ${totalAfter}`);
}

main();
