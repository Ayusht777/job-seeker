import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createProfileStore } from "./profile-sync.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

const LIB_FILES = ["firecrawl.mjs", "job-scraper.mjs", "tracking-db.mjs", "utils.mjs"];
const CC_FILES = ["server.mjs", "profile-sync.mjs", "usage.mjs", "cv-build.mjs", "fast-filter.mjs", "index.html", "geist.css"];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      s.close(() => resolve(addr.port));
    });
    s.on("error", reject);
  });
}

function makeTempProject({ patchEmptyDefaultSheet = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-server-fixes-"));
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "control-center"), { recursive: true });
  fs.mkdirSync(path.join(root, "control-center", "profile"), { recursive: true });
  fs.mkdirSync(path.join(root, "control-center", "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "career-ops", "data"), { recursive: true });
  fs.mkdirSync(path.join(root, "career-ops", "modes"), { recursive: true });
  fs.mkdirSync(path.join(root, "career-ops", "config"), { recursive: true });
  fs.mkdirSync(path.join(root, "ai-job-search", "job_scraper"), { recursive: true });
  fs.mkdirSync(path.join(root, "ai-job-search", ".claude", "skills", "job-application-assistant"), { recursive: true });
  fs.mkdirSync(path.join(root, "local-data", "base-resume"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });

  for (const f of LIB_FILES) {
    let txt = fs.readFileSync(path.join(REPO_ROOT, "lib", f), "utf8");
    if (f === "tracking-db.mjs" && patchEmptyDefaultSheet) {
      txt = txt.replace(
        /export const DEFAULT_GOOGLE_SHEET_URL\s*=\s*[\s\S]*?;/,
        'export const DEFAULT_GOOGLE_SHEET_URL = "";'
      );
    }
    fs.writeFileSync(path.join(root, "lib", f), txt);
  }
  for (const f of CC_FILES) {
    fs.copyFileSync(path.join(REPO_ROOT, "control-center", f), path.join(root, "control-center", f));
  }

  fs.writeFileSync(path.join(root, "career-ops", "cv.md"), "# Candidate\n\n## Skills\n- Go\n");
  fs.writeFileSync(path.join(root, "career-ops", "modes", "_profile.md"), "# Profile\n");
  fs.writeFileSync(path.join(root, "career-ops", "config", "profile.yml"), "location: India\nyears_of_experience: 2\n");
  fs.writeFileSync(path.join(root, "local-data", "base-resume", "base-resume.txt"), "Backend Engineer in India with Go and Node.js experience.\n");
  fs.writeFileSync(path.join(root, "ai-job-search", "CLAUDE.md"), "# Candidate Profile\n\n### Technical Skills\n- Go\n");
  fs.writeFileSync(path.join(root, "ai-job-search", ".claude", "skills", "job-application-assistant", "01-candidate-profile.md"), "# Profile\n\n## Technical Skills\n- Go\n");
  fs.writeFileSync(path.join(root, "ai-job-search", "job_scraper", "seen_jobs.json"), '{"seen":{}}');
  fs.writeFileSync(path.join(root, "ai-job-search", "job_search_tracker.csv"), "date,company,role,status,source\n");
  fs.writeFileSync(path.join(root, "career-ops", "data", "applications.md"), "| # | Date | Company | Role | Score | Status | Apply Link | Notes |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n");
  fs.writeFileSync(path.join(root, "career-ops", "data", "pipeline.md"), "# Pipeline\n\n## Pending\n\n## Processed\n");

  return root;
}

function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10);
}

async function waitForServer(port, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Temp server on port ${port} did not start in time`);
}

function readToken(root) {
  return fs.readFileSync(path.join(root, "control-center", ".token"), "utf8").trim();
}

function writeFakeClaude(binDir, scriptBody) {
  const p = path.join(binDir, "claude");
  fs.writeFileSync(p, `#!${process.execPath}\n${scriptBody}\n`, { mode: 0o755 });
  return p;
}

async function runInTempSubprocess(root, code, extraEnv = {}) {
  const bunBin = process.execPath;
  const proc = spawn(bunBin, ["-e", code], {
    cwd: path.join(root, "control-center"),
    env: { ...process.env, AGENT_PROVIDER: "claude", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  proc.stdout.on("data", (d) => { stdout += d.toString(); });
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  const exitCode = await new Promise((resolve) => proc.on("close", resolve));
  return { exitCode, stdout, stderr };
}

describe("control-center server fixes (isolated temp fixture)", () => {
  let root;
  let port;
  let proc;
  let token;
  let baseUrl;
  let headers;

  const tempRoots = [];

  beforeAll(async () => {
    root = makeTempProject({ patchEmptyDefaultSheet: true });
    tempRoots.push(root);

    // Fake claude stub that stays alive briefly so start-of-run history can be checked, then succeeds.
    writeFakeClaude(
      path.join(root, "bin"),
      `
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  if (buf.includes("\\n")) {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ type: "result", status: "SUCCESS", result: "ok" }) + "\\n");
      process.exit(0);
    }, 350);
  }
});
`
    );

    // Seed pipeline with 520 pending jobs across regions and freshness buckets, including a needle past index 500.
    const lines = ["# Pipeline", "", "## Pending"];
    const dWeek = isoDaysAgo(2);
    const dMonth = isoDaysAgo(18);
    const dOld = isoDaysAgo(60);
    lines.push(`- [ ] https://example.com/jobs/manual-new | ManualCo | Backend Engineer | Bengaluru, India | posted: ${dWeek}`);
    lines.push(`- [ ] https://example.com/jobs/manual-reviewed | ReviewedCo | Platform Engineer | Remote | posted: ${dMonth}`);
    for (let i = 0; i < 515; i++) {
      lines.push(`- [ ] https://example.com/jobs/india-${i} | IndiaCorp${i} | Engineer ${i} | Pune, India | posted: ${dWeek}`);
    }
    lines.push(`- [ ] https://example.com/jobs/remote-recent | RemoteCo | Go Dev | Remote | posted: ${dWeek}`);
    lines.push(`- [ ] https://example.com/jobs/remote-old | RemoteOld | Go Dev | Remote | posted: ${dOld}`);
    lines.push(`- [ ] https://example.com/jobs/abroad-needle | NeedleAbroadCo | Systems Engineer | Berlin, Germany | posted: ${dMonth}`);
    lines.push("", "## Processed", "");
    fs.writeFileSync(path.join(root, "career-ops", "data", "pipeline.md"), lines.join("\n"));

    // Seed applications.md with markdown-linked URLs (S1 & S2).
    fs.writeFileSync(
      path.join(root, "career-ops", "data", "applications.md"),
      [
        "| # | Date | Company | Role | Score | Status | Apply Link | Notes |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        "| 1 | 2026-12-01 | MdCo | Eng | 4/5 | Applied | [Apply](https://example.com/jobs/md-applied) | |",
        "| 2 | 2026-12-02 | MdUtmCo | Eng | 4/5 | Applied | [Link](https://example.com/jobs/md-utm?utm_source=board) | |",
        "",
      ].join("\n")
    );

    // Seed stale running & stopping records in runs.jsonl to verify S6 on restart.
    fs.writeFileSync(
      path.join(root, "control-center", "runs.jsonl"),
      [
        JSON.stringify({ id: "stale-run-1", actionId: "ops-scan", label: "Scan", status: "running", startedAt: 1000, endedAt: null }),
        JSON.stringify({ id: "stale-stop-1", actionId: "ops-scan", label: "Scan", status: "stopping", startedAt: 2000, endedAt: null }),
        "",
      ].join("\n")
    );

    port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, [path.join(root, "control-center", "server.mjs")], {
      cwd: path.join(root, "control-center"),
      env: {
        ...process.env,
        CC_PORT: String(port),
        AGENT_PROVIDER: "claude",
        PATH: `${path.join(root, "bin")}:/usr/bin:/bin`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForServer(port);
    token = readToken(root);
    headers = { "content-type": "application/json", "x-cc-token": token };

    // Seed DB rows via temp subprocess helper or API.
    const res = await runInTempSubprocess(
      root,
      `
import { upsertApplication, setSetting, normUrl } from "../lib/tracking-db.mjs";
for (const [slug, status] of [["db-applied", "applied"], ["db-interview", "interview"], ["db-offer", "offer"], ["db-rejected", "rejected"], ["manual-reviewed", "reviewed"], ["db-pending", "pending"]]) {
  upsertApplication({ company: slug, role: "Role", url: "https://example.com/jobs/" + slug, normUrl: normUrl("https://example.com/jobs/" + slug), status, source: "manual" });
}
setSetting("ops_ai_shortlist", {
  createdAt: new Date().toISOString(),
  totalScanned: 4,
  prefilteredCount: 4,
  model: "haiku",
  items: [
    { company: "DbApplied", role: "R", url: "https://example.com/jobs/db-applied", location: "India", region: "india", fit: 90, verdict: "Strong fit", reason: "r" },
    { company: "MdCo", role: "R", url: "https://example.com/jobs/md-applied", location: "India", region: "india", fit: 88, verdict: "Strong fit", reason: "r" },
    { company: "MdUtmCo", role: "R", url: "https://example.com/jobs/md-utm", location: "India", region: "india", fit: 87, verdict: "Strong fit", reason: "r" },
    { company: "OpenCo", role: "R", url: "https://example.com/jobs/open-keep", location: "India", region: "india", fit: 85, verdict: "Strong fit", reason: "r" },
  ],
});
`
    );
    if (res.exitCode !== 0) throw new Error(`Fixture seed failed: ${res.stderr}`);
  });

  afterAll(async () => {
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
    }
    for (const r of tempRoots) {
      try { fs.rmSync(r, { recursive: true, force: true }); } catch {}
    }
  });

  test("S1/C1: ops-auto-apply requires confirmed === true and blocks already applied/interview/offer/rejected without jobId", async () => {
    const rNoConfirm = await fetch(`${baseUrl}/api/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "ops-auto-apply", input: "https://example.com/jobs/db-pending" }),
    });
    expect(rNoConfirm.status).toBe(400);
    const dNoConfirm = await rNoConfirm.json();
    expect(typeof dNoConfirm.error).toBe("string");

    const rStrConfirm = await fetch(`${baseUrl}/api/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "ops-auto-apply", input: "https://example.com/jobs/db-pending", confirmed: "true" }),
    });
    expect(rStrConfirm.status).toBe(400);

    for (const slug of ["db-applied", "db-interview", "db-offer", "db-rejected", "md-applied"]) {
      const rBlocked = await fetch(`${baseUrl}/api/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "ops-auto-apply",
          input: `https://example.com/jobs/${slug}`,
          confirmed: true,
          force: true,
        }),
      });
      expect(rBlocked.status).toBe(409);
      const dBlocked = await rBlocked.json();
      expect(typeof dBlocked.error).toBe("string");
      expect("jobId" in dBlocked).toBe(false);
    }

    // Allowed when confirmed === true and job is pending.
    const rAllowed = await fetch(`${baseUrl}/api/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "ops-auto-apply", input: "https://example.com/jobs/db-pending", confirmed: true }),
    });
    expect(rAllowed.status).toBe(200);
    const dAllowed = await rAllowed.json();
    expect(typeof dAllowed.jobId).toBe("string");

    // S6: job should already be persisted as "running" in runs.jsonl immediately at start.
    const runsTxt = fs.readFileSync(path.join(root, "control-center", "runs.jsonl"), "utf8");
    const startedRecords = runsTxt.trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.id === dAllowed.jobId);
    expect(startedRecords.length).toBeGreaterThanOrEqual(1);
    expect(startedRecords[0].status).toBe("running");

    // Wait for fake claude stub to finish and confirm runs.jsonl recorded the final "ok" state.
    await new Promise((r) => setTimeout(r, 600));
    const afterRunsTxt = fs.readFileSync(path.join(root, "control-center", "runs.jsonl"), "utf8");
    const finalRecords = afterRunsTxt.trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.id === dAllowed.jobId);
    expect(finalRecords.at(-1)?.status).toBe("ok");
  });

  test("S2: getFilteredShortlist excludes DB applied jobs and markdown-linked applications.md URLs", async () => {
    const r = await fetch(`${baseUrl}/api/state`, { headers });
    expect(r.status).toBe(200);
    const state = await r.json();
    expect(state.opsShortlist.items.map((x) => x.url)).toEqual(["https://example.com/jobs/open-keep"]);
  });

  test("S3/C2: /api/pipeline filters over all pending jobs, preserves sort order, and keeps state.pipeline.items at 500", async () => {
    const stateRes = await fetch(`${baseUrl}/api/state`, { headers });
    const state = await stateRes.json();
    expect(state.repos.ops.pipeline.items.length).toBe(500);
    const expectedKeys = Object.keys(state.repos.ops.pipeline.items[0]).sort();

    // Finds row past index 500.
    const needleRes = await fetch(`${baseUrl}/api/pipeline?where=all&fresh=all&q=NeedleAbroadCo&limit=10`, { headers });
    expect(needleRes.status).toBe(200);
    const needle = await needleRes.json();
    expect(needle.total).toBe(1);
    expect(needle.items[0].company).toBe("NeedleAbroadCo");
    expect(Object.keys(needle.items[0]).sort()).toEqual(expectedKeys);

    // Filter by region & freshness.
    const remWeek = await (await fetch(`${baseUrl}/api/pipeline?where=remote&fresh=week&limit=20`, { headers })).json();
    expect(remWeek.items.every((x) => x.region === "remote")).toBe(true);
    expect(remWeek.items.some((x) => x.company === "RemoteCo")).toBe(true);
    expect(remWeek.items.some((x) => x.company === "RemoteOld")).toBe(false);

    const indiaCount = await (await fetch(`${baseUrl}/api/pipeline?where=india&fresh=week&limit=5`, { headers })).json();
    expect(indiaCount.total).toBeGreaterThan(500);
    expect(indiaCount.items.length).toBe(5);

    const zeroLimit = await (await fetch(`${baseUrl}/api/pipeline?where=abroad&fresh=month&limit=0`, { headers })).json();
    expect(zeroLimit.total).toBe(1);
    expect(zeroLimit.items).toEqual([]);
  });

  test("S4/C3: manual-apply returns previousStatus and undo restores exact status, applied_at, status_manual, and pipeline.md", async () => {
    // Case A: job not previously in DB (previousStatus: null -> undo restores pending, applied_at: null, status_manual: 0, leaves /api/sheet).
    const urlA = "https://example.com/jobs/manual-new";
    const markA = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlA, company: "ManualCo", role: "Backend Engineer" }),
    })).json();
    expect(markA.ok).toBe(true);
    expect(markA.previousStatus).toBeNull();
    expect(markA.application.status).toBe("applied");
    expect(markA.application.applied_at).toBeTruthy();

    // Double mark-applied before undo must not overwrite the original snapshot.
    const markA2 = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlA, company: "ManualCo", role: "Backend Engineer" }),
    })).json();
    expect(markA2.ok).toBe(true);

    const sheetBeforeUndoA = await (await fetch(`${baseUrl}/api/sheet`, { headers })).json();
    expect(sheetBeforeUndoA.rows.some((r) => r.url === urlA)).toBe(true);

    const afterMarkA = await (await fetch(`${baseUrl}/api/pipeline?q=ManualCo`, { headers })).json();
    expect(afterMarkA.total).toBe(0);

    // Client sends a bogus previousStatus ("offer"); server must ignore it and restore its own snapshot.
    const undoA = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlA, undo: true, previousStatus: "offer" }),
    })).json();
    expect(undoA.ok).toBe(true);
    expect(undoA.application.status).toBe("pending");
    expect(undoA.application.applied_at).toBeNull();
    expect(undoA.application.status_manual).toBe(0);
    expect(undoA.restoredPipeline).toBe(true);

    const sheetAfterUndoA = await (await fetch(`${baseUrl}/api/sheet`, { headers })).json();
    expect(sheetAfterUndoA.rows.some((r) => r.url === urlA)).toBe(false);

    const afterUndoA = await (await fetch(`${baseUrl}/api/pipeline?q=ManualCo`, { headers })).json();
    expect(afterUndoA.total).toBe(1);

    // Second undo with nothing left to undo must return 409 and leave the row untouched.
    const undoA2 = await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlA, undo: true, previousStatus: "offer" }),
    });
    expect(undoA2.status).toBe(409);

    // Case B: existing DB row with status="reviewed", applied_at=null, status_manual=0.
    const urlB = "https://example.com/jobs/manual-reviewed";
    const markB = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlB, company: "ReviewedCo", role: "Platform Engineer" }),
    })).json();
    expect(markB.previousStatus).toBe("reviewed");
    expect(markB.application.status).toBe("applied");

    const undoB = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlB, undo: true, previousStatus: "rejected" }),
    })).json();
    expect(undoB.ok).toBe(true);
    expect(undoB.application.status).toBe("reviewed");
    expect(undoB.application.applied_at).toBeNull();
    expect(undoB.application.status_manual).toBe(0);
    expect(undoB.restoredPipeline).toBe(true);

    const sheetAllB = await (await fetch(`${baseUrl}/api/sheet?all=1`, { headers })).json();
    const rowB = sheetAllB.rows.find((r) => r.url === urlB);
    expect(rowB?.dateApplied).toBe("");
    expect(rowB?.followUpDue).toBe(false);

    // Case C: existing DB row with status_manual=1 must keep status_manual=1 after undo,
    // and case D: a job applied long ago with no snapshot must be untouched on undo.
    const seedRes = await runInTempSubprocess(
      root,
      `
import { upsertApplication, updateApplicationStatus, normUrl } from "../lib/tracking-db.mjs";
const handSet = upsertApplication({ company: "HandSetCo", role: "SRE", url: "https://example.com/jobs/hand-set", normUrl: normUrl("https://example.com/jobs/hand-set"), status: "reviewed", source: "manual" });
updateApplicationStatus(handSet.id, { status: "reviewed" });
upsertApplication({ company: "OldAppliedCo", role: "Eng", url: "https://example.com/jobs/old-applied", normUrl: normUrl("https://example.com/jobs/old-applied"), status: "applied", appliedAt: "2026-01-05", source: "manual" });
`
    );
    if (seedRes.exitCode !== 0) throw new Error(`Seed C/D failed: ${seedRes.stderr}`);

    const urlC = "https://example.com/jobs/hand-set";
    const markC = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlC, company: "HandSetCo", role: "SRE" }),
    })).json();
    expect(markC.previousStatus).toBe("reviewed");
    const undoC = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlC, undo: true, previousStatus: "reviewed" }),
    })).json();
    expect(undoC.ok).toBe(true);
    expect(undoC.application.status).toBe("reviewed");
    expect(undoC.application.applied_at).toBeNull();
    expect(undoC.application.status_manual).toBe(1);

    // Verify syncFromFiles updates Case B (status_manual=0) but preserves Case C (status_manual=1).
    const appsPath = path.join(root, "career-ops", "data", "applications.md");
    const prevAppsMd = fs.readFileSync(appsPath, "utf8");
    fs.writeFileSync(
      appsPath,
      prevAppsMd +
        `| 3 | 2026-12-20 | ReviewedCo | Platform Engineer | 4/5 | Applied | [Apply](${urlB}) | |\n` +
        `| 4 | 2026-12-20 | HandSetCo | SRE | 4/5 | Applied | [Apply](${urlC}) | |\n`
    );
    const syncRes = await fetch(`${baseUrl}/api/tracking/sync`, { method: "POST", headers, body: "{}" });
    expect(syncRes.status).toBe(200);
    const syncData = await syncRes.json();
    const afterB = syncData.applications.find((a) => a.url === urlB);
    const afterC = syncData.applications.find((a) => a.url === urlC);
    expect(afterB.status).toBe("applied");
    expect(afterC.status).toBe("reviewed");
    fs.writeFileSync(appsPath, prevAppsMd);

    // Case D: undo with nothing to undo must return 409 and not change the old application.
    const urlD = "https://example.com/jobs/old-applied";
    const undoD = await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlD, undo: true, previousStatus: "pending" }),
    });
    expect(undoD.status).toBe(409);
    const trackingAfterD = await (await fetch(`${baseUrl}/api/tracking`, { headers })).json();
    const rowD = trackingAfterD.applications.find((a) => a.url === urlD);
    expect(rowD.status).toBe("applied");
    expect(rowD.applied_at).toBe("2026-01-05");
    expect(rowD.status_manual).toBe(0);

    // Case E: mark-applied -> attach resume version -> undo does NOT delete the row or lose the resume.
    const urlE = "https://example.com/jobs/new-with-resume";
    const markE = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlE, company: "ResumeCo", role: "Go Engineer" }),
    })).json();
    expect(markE.previousStatus).toBeNull();
    const attachE = await fetch(`${baseUrl}/api/tracking/resume`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        applicationId: markE.application.id,
        filename: "tailored.txt",
        dataBase64: Buffer.from("tailored resume content").toString("base64"),
      }),
    });
    expect(attachE.status).toBe(200);
    const undoE = await (await fetch(`${baseUrl}/api/manual-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: urlE, undo: true, previousStatus: null }),
    })).json();
    expect(undoE.ok).toBe(true);
    expect(undoE.application.status).toBe("pending");
    expect(undoE.application.applied_at).toBeNull();
    expect(undoE.application.status_manual).toBe(0);
    expect(undoE.application.resumes.length).toBe(1);
  });

  test("S4/undo persists snapshot across server restart", async () => {
    const rRestart = makeTempProject({ patchEmptyDefaultSheet: true });
    tempRoots.push(rRestart);
    const jobUrl = "https://example.com/jobs/restart-undo";
    fs.writeFileSync(
      path.join(rRestart, "career-ops", "data", "pipeline.md"),
      `# Pipeline\n\n## Pending\n- [ ] ${jobUrl} | RestartCo | Backend Engineer | India\n\n## Processed\n`
    );

    const p1 = await getFreePort();
    const s1 = spawn(process.execPath, [path.join(rRestart, "control-center", "server.mjs")], {
      cwd: path.join(rRestart, "control-center"),
      env: { ...process.env, CC_PORT: String(p1), PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForServer(p1);
    const h1 = { "content-type": "application/json", "x-cc-token": readToken(rRestart) };
    const markRes = await (await fetch(`http://127.0.0.1:${p1}/api/manual-apply`, {
      method: "POST",
      headers: h1,
      body: JSON.stringify({ url: jobUrl, company: "RestartCo", role: "Backend Engineer" }),
    })).json();
    expect(markRes.previousStatus).toBeNull();
    expect(markRes.application.status).toBe("applied");
    s1.kill("SIGTERM");
    await new Promise((r) => s1.on("close", r));

    const p2 = await getFreePort();
    const s2 = spawn(process.execPath, [path.join(rRestart, "control-center", "server.mjs")], {
      cwd: path.join(rRestart, "control-center"),
      env: { ...process.env, CC_PORT: String(p2), PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForServer(p2);
    const h2 = { "content-type": "application/json", "x-cc-token": readToken(rRestart) };
    const undoRes = await (await fetch(`http://127.0.0.1:${p2}/api/manual-apply`, {
      method: "POST",
      headers: h2,
      body: JSON.stringify({ url: jobUrl, undo: true, previousStatus: null }),
    })).json();
    expect(undoRes.ok).toBe(true);
    expect(undoRes.application.status).toBe("pending");
    expect(undoRes.application.applied_at).toBeNull();
    expect(undoRes.application.status_manual).toBe(0);
    expect(undoRes.restoredPipeline).toBe(true);
    const pipeRes = await (await fetch(`http://127.0.0.1:${p2}/api/pipeline?q=RestartCo`, { headers: h2 })).json();
    expect(pipeRes.total).toBe(1);
    s2.kill("SIGTERM");
    await new Promise((r) => s2.on("close", r));
  });

  test("S5/C4: empty default Google Sheet URL, clear error on sync, saving empty URL allowed, no startup sync", async () => {
    const sheet = await (await fetch(`${baseUrl}/api/sheet`, { headers })).json();
    expect(sheet.config.sheetUrl).toBe("");
    expect(sheet.config.lastSyncError).toBeNull();

    const syncRes = await fetch(`${baseUrl}/api/sheet/sync`, { method: "POST", headers, body: JSON.stringify({}) });
    expect(syncRes.status).toBe(400);
    const syncData = await syncRes.json();
    expect(syncData.error.toLowerCase()).toContain("add your sheet url");

    const saveValid = await fetch(`${baseUrl}/api/sheet/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sheetUrl: "https://docs.google.com/spreadsheets/d/abc123XYZ/edit" }),
    });
    expect(saveValid.status).toBe(200);
    expect((await saveValid.json()).config.sheetId).toBe("abc123XYZ");

    const saveInvalid = await fetch(`${baseUrl}/api/sheet/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sheetUrl: "https://evil.example/not-a-sheet" }),
    });
    expect(saveInvalid.status).toBe(400);

    const saveEmpty = await fetch(`${baseUrl}/api/sheet/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sheetUrl: "" }),
    });
    expect(saveEmpty.status).toBe(200);
    expect((await saveEmpty.json()).config.sheetUrl).toBe("");

    // Confirm startup sync does not call fetch when no sheet URL is configured.
    const r5 = makeTempProject({ patchEmptyDefaultSheet: true });
    tempRoots.push(r5);
    const fetchLog = path.join(r5, "fetch.log");
    const preload = path.join(r5, "fetch-guard.mjs");
    fs.writeFileSync(
      preload,
      `import fs from "node:fs"; const orig = globalThis.fetch; globalThis.fetch = async (u, init) => { fs.appendFileSync(${JSON.stringify(fetchLog)}, String(u) + "\\n"); return orig(u, init); };\n`
    );
    const p5 = await getFreePort();
    const s5 = spawn(process.execPath, ["--preload", preload, path.join(r5, "control-center", "server.mjs")], {
      cwd: path.join(r5, "control-center"),
      env: { ...process.env, CC_PORT: String(p5), PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForServer(p5);
    await new Promise((r) => setTimeout(r, 200));
    s5.kill("SIGTERM");
    await new Promise((r) => s5.on("close", r));
    const fetched = fs.existsSync(fetchLog) ? fs.readFileSync(fetchLog, "utf8") : "";
    expect(fetched).not.toContain("docs.google.com");
  });

  test("S6: stale running/stopping records read as stopped after restart, and SIGHUP shuts down cleanly", async () => {
    const state = await (await fetch(`${baseUrl}/api/state`, { headers })).json();
    const staleRun = state.history.find((h) => h.id === "stale-run-1");
    const staleStop = state.history.find((h) => h.id === "stale-stop-1");
    expect(staleRun?.status).toBe("stopped");
    expect(staleStop?.status).toBe("stopped");

    // Test SIGHUP on a separate short-lived server instance.
    const r2 = makeTempProject({ patchEmptyDefaultSheet: true });
    tempRoots.push(r2);
    const p2 = await getFreePort();
    const s2 = spawn(process.execPath, [path.join(r2, "control-center", "server.mjs")], {
      cwd: path.join(r2, "control-center"),
      env: { ...process.env, CC_PORT: String(p2), PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForServer(p2);
    const exitPromise = new Promise((resolve) => s2.on("close", (code, signal) => resolve({ code, signal })));
    s2.kill("SIGHUP");
    const res = await exitPromise;
    expect(res.code).toBe(0);
    expect(res.signal).toBeNull();
  });

  test("S7: fast filter reports failed shards, preserves existing shortlist, skips saving partial when empty, and saves when all succeed", async () => {
    const r7 = makeTempProject({ patchEmptyDefaultSheet: true });
    tempRoots.push(r7);

    // 30 strong matching India backend jobs -> splits into 2 shards of 15.
    const pipe = ["# Pipeline", "", "## Pending"];
    const today = isoDaysAgo(1);
    for (let i = 0; i < 30; i++) {
      pipe.push(`- [ ] https://example.com/jobs/ff-${i} | Co${i} | Backend Go Engineer | Bengaluru, India | posted: ${today}`);
    }
    pipe.push("", "## Processed", "");
    fs.writeFileSync(path.join(r7, "career-ops", "data", "pipeline.md"), pipe.join("\n"));

    // Fake claude: shard containing Co0 succeeds with valid JSON; the second shard exits 1.
    writeFakeClaude(
      path.join(r7, "bin"),
      `
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  if (!buf.includes("\\n")) return;
  if (buf.includes("Co0 |")) {
    const reply = JSON.stringify([{ i: 0, fit: 91, verdict: "Strong fit", reason: "Matches Go backend" }]);
    process.stdout.write(JSON.stringify({ type: "result", status: "SUCCESS", result: reply }) + "\\n");
    process.exit(0);
  }
  process.stderr.write("rate limit\\n");
  process.stdout.write(JSON.stringify({ type: "result", status: "ERROR", is_error: true, error: "rate limit" }) + "\\n");
  process.exit(1);
});
`
    );

    const out = await runInTempSubprocess(
      r7,
      `
import { setSetting, getSetting } from "../lib/tracking-db.mjs";
import { runFastFilter } from "./server.mjs";

const good = {
  createdAt: "2026-12-01T00:00:00.000Z",
  totalScanned: 1,
  prefilteredCount: 1,
  model: "haiku",
  items: [{ url: "https://example.com/jobs/good-existing", company: "GoodCo", role: "Go Dev", location: "India", region: "india", fit: 95, verdict: "Strong fit", reason: "good" }],
};
setSetting("ops_ai_shortlist", good);
const job1 = { id: "ff-partial-keep", status: "running", model: "haiku", effort: "low", tail: [], logStream: null };
await runFastFilter(job1, "haiku");
const afterKeep = getSetting("ops_ai_shortlist", null);

setSetting("ops_ai_shortlist", null);
const job2 = { id: "ff-partial-empty", status: "running", model: "haiku", effort: "low", tail: [], logStream: null };
await runFastFilter(job2, "haiku");
const afterEmpty = getSetting("ops_ai_shortlist", null);

console.log(JSON.stringify({ status1: job1.status, tail1: job1.tail, afterKeep, status2: job2.status, afterEmpty }));
`,
      { PATH: `${path.join(r7, "bin")}:/usr/bin:/bin` }
    );
    expect(out.exitCode).toBe(0);
    const data = JSON.parse(out.stdout.trim().split("\n").pop());
    expect(data.status1).toBe("failed");
    expect(data.afterKeep.items.map((x) => x.url)).toEqual(["https://example.com/jobs/good-existing"]);
    expect(data.tail1.some((e) => e.kind === "err" && /1\/2 shard\(s\) failed \(2\/2\)/.test(e.line))).toBe(true);
    expect(data.status2).toBe("failed");
    expect(data.afterEmpty).toBeNull();

    // All shards succeed -> shortlist IS saved and status is "ok".
    writeFakeClaude(
      path.join(r7, "bin"),
      `
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  if (!buf.includes("\\n")) return;
  const reply = JSON.stringify([{ i: 0, fit: 90, verdict: "Strong fit", reason: "Matches Go backend" }]);
  process.stdout.write(JSON.stringify({ type: "result", status: "SUCCESS", result: reply }) + "\\n");
  process.exit(0);
});
`
    );
    const okOut = await runInTempSubprocess(
      r7,
      `
import { getSetting } from "../lib/tracking-db.mjs";
import { runFastFilter } from "./server.mjs";
const job = { id: "ff-ok", status: "running", model: "haiku", effort: "low", tail: [], logStream: null };
await runFastFilter(job, "haiku");
console.log(JSON.stringify({ status: job.status, after: getSetting("ops_ai_shortlist", null) }));
`,
      { PATH: `${path.join(r7, "bin")}:/usr/bin:/bin` }
    );
    expect(okOut.exitCode).toBe(0);
    const okData = JSON.parse(okOut.stdout.trim().split("\n").pop());
    expect(okData.status).toBe("ok");
    expect(okData.after.items.length).toBe(2);
  });

  test("S8: /api/stream stays open when job.proc is null but job.status is running, and ends for terminal status", async () => {
    const r8 = makeTempProject({ patchEmptyDefaultSheet: true });
    tempRoots.push(r8);
    const p8 = await getFreePort();
    const out = await runInTempSubprocess(
      r8,
      `
import { server, jobs, TOKEN } from "./server.mjs";
jobs.set("ff-live", { id: "ff-live", status: "running", proc: null, tail: [{ t: 1, kind: "sys", line: "shard phase" }] });
jobs.set("ff-done", { id: "ff-done", status: "ok", proc: null, tail: [{ t: 2, kind: "sys", line: "done" }] });
await new Promise((res) => server.listen(${p8}, "127.0.0.1", res));

const ac = new AbortController();
let liveChunk = "";
let liveEnded = false;
const livePromise = (async () => {
  try {
    const res = await fetch("http://127.0.0.1:${p8}/api/stream?id=ff-live&token=" + TOKEN, { signal: ac.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) { liveEnded = true; break; }
      liveChunk += dec.decode(value, { stream: true });
    }
  } catch {}
})();
await new Promise((r) => setTimeout(r, 250));
const stayedOpen = !liveEnded && !liveChunk.includes("event: end") && liveChunk.includes("shard phase");
ac.abort();
await livePromise;

const doneRes = await fetch("http://127.0.0.1:${p8}/api/stream?id=ff-done&token=" + TOKEN);
const doneText = await doneRes.text();
server.close();
console.log(JSON.stringify({ stayedOpen, doneEnded: doneText.includes("event: end") && doneText.includes("done") }));
process.exit(0);
`,
      { CC_PORT: String(p8) }
    );
    expect(out.exitCode).toBe(0);
    const data = JSON.parse(out.stdout.trim().split("\n").pop());
    expect(data.stayedOpen).toBe(true);
    expect(data.doneEnded).toBe(true);
  });

  test("S9: AUTO_APPLY_NOTE explicitly overrides career-ops modes/apply.md never-submit step for one confirmed job", async () => {
    const out = await runInTempSubprocess(
      root,
      `import { AUTO_APPLY_NOTE } from "./server.mjs"; console.log(JSON.stringify({ note: AUTO_APPLY_NOTE }));`
    );
    expect(out.exitCode).toBe(0);
    const { note } = JSON.parse(out.stdout.trim().split("\n").pop());
    expect(note).toMatch(/overrides/i);
    expect(note).toMatch(/modes\/apply\.md/i);
    expect(note).toMatch(/never-submit/i);
    expect(note).toMatch(/this one confirmed job/i);
  });

  test("S10: profile-sync addFromChat returns sync failures and captureFacts emits err instead of fact", async () => {
    const r10 = makeTempProject({ patchEmptyDefaultSheet: true });
    tempRoots.push(r10);
    // Remove aioProfile so sync() fails for that target file.
    fs.rmSync(path.join(r10, "ai-job-search", ".claude", "skills", "job-application-assistant", "01-candidate-profile.md"));

    const store = createProfileStore({
      dir: path.join(r10, "control-center", "profile"),
      repos: {
        ops: { dir: path.join(r10, "career-ops") },
        aio: { dir: path.join(r10, "ai-job-search") },
      },
    });
    const addRes = store.addFromChat({ type: "skill", title: "Zig" }, { jobId: "t1", label: "Test" });
    expect(addRes.added?.title).toBe("Zig");
    expect(addRes.results?.aioProfile?.ok).toBe(false);

    // captureFacts inside temp server emits err (not fact) when sync fails, and fact when all targets succeed.
    const out = await runInTempSubprocess(
      r10,
      `
import fs from "node:fs";
import path from "node:path";
import { captureFacts } from "./server.mjs";

const job1 = { id: "cf-1", label: "Chat 1", tail: [], logStream: null };
const stripped1 = captureFacts(job1, 'Hello\\n[[profile-fact]] {"type":"skill","title":"Rust"}\\nBye');

const aioProfilePath = path.resolve("../ai-job-search/.claude/skills/job-application-assistant/01-candidate-profile.md");
fs.writeFileSync(aioProfilePath, "# Profile\\n\\n## Technical Skills\\n- Go\\n");

const job2 = { id: "cf-2", label: "Chat 2", tail: [], logStream: null };
const stripped2 = captureFacts(job2, '[[profile-fact]] {"type":"skill","title":"Elixir"}');
console.log(JSON.stringify({ stripped1, tail1: job1.tail, stripped2, tail2: job2.tail }));
`
    );
    expect(out.exitCode).toBe(0);
    const data = JSON.parse(out.stdout.trim().split("\n").pop());
    expect(data.stripped1).not.toContain("[[profile-fact]]");
    expect(data.tail1.some((e) => e.kind === "err")).toBe(true);
    expect(data.tail1.some((e) => e.kind === "fact")).toBe(false);
    expect(data.tail2.some((e) => e.kind === "fact")).toBe(true);
    expect(data.tail2.some((e) => e.kind === "err")).toBe(false);
  });
});
