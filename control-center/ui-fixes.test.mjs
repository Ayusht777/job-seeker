import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../career-ops/node_modules/playwright/index.mjs";

const CC_DIR = path.dirname(new URL(import.meta.url).pathname);
const INDEX_HTML = fs.readFileSync(path.join(CC_DIR, "index.html"), "utf8");
const GEIST_CSS = fs.readFileSync(path.join(CC_DIR, "geist.css"), "utf8");
const TOKEN = "test-token-ui-fixes";

describe("control-center UI fixes (U1-U10)", () => {
  let server;
  let browser;
  let page;
  let baseUrl;

  let requests = [];
  let pageErrors = [];
  let stateStatus = 200;
  let pipeStatus = 200;
  let sheetStatus = 200;
  let logStatus = 200;
  let autoApplyResponse = { status: 409, body: { error: "Already applied to this job" } };
  let sheetConfig = {};
  let sheetRows = [];
  let pendingAll = [];
  let stateObj = {};
  let trackingObj = {};
  let providersList = [];
  let firecrawlCfg = { configured: false, mode: "none" };
  let shortlistClearStatus = 200;

  function resetFixtures() {
    requests = [];
    pageErrors = [];
    stateStatus = 200;
    pipeStatus = 200;
    sheetStatus = 200;
    logStatus = 200;
    shortlistClearStatus = 200;
    providersList = [];
    firecrawlCfg = { configured: false, mode: "none" };
    autoApplyResponse = { status: 409, body: { error: "Already applied to this job" } };
    sheetConfig = {
      sheetUrl: "",
      editUrl: "",
      webhookUrl: "",
      lastSyncAt: null,
      lastSyncError: "",
      lastPushError: "",
    };

    pendingAll = Array.from({ length: 650 }, (_, i) => {
      const n = i + 1;
      const isRare = n === 620;
      const region = n <= 40 ? "india" : n <= 120 ? "remote" : "abroad";
      return {
        url: isRare ? "https://jobs.example.com/rare-620" : `https://jobs.example.com/role-${n}`,
        company: isRare ? "RareCorp620" : `Company ${n}`,
        role: isRare ? "RareJob620 Staff Platform Engineer" : `Senior Backend Systems & Distributed Infrastructure Engineer Role ${n}`,
        location: region === "india" ? "Bengaluru, India" : region === "remote" ? "Remote — Worldwide" : "Berlin, Germany",
        posted: new Date(Date.now() - (n % 25) * 86400_000).toISOString().slice(0, 10),
        region,
      };
    });

    sheetRows = [
      {
        id: 1,
        company: "AcmeVeryLongCompanyNameTechnologies Inc.",
        role: "Senior Staff Fullstack Distributed Platform Software Engineer",
        jdSummary: "https://jobs.example.com/jd/1",
        dateApplied: "2026-12-10",
        status: "Applied",
        statusLower: "applied",
        referral: "No",
        referrer: "Priya Sharma · priya.sharma@very-long-company-domain.example.com · LinkedIn DM",
        locationMode: "Bengaluru, Karnataka · Hybrid 3 days/week",
        compensation: "45-60 LPA + ESOPs + sign-on bonus",
        nextStepDate: "2026-12-28 recruiter screen follow-up",
        url: "https://jobs.example.com/apply/very-long-job-id-1234567890",
        notes: "Strong overlap on Kubernetes, Go, PostgreSQL, Terraform and multi-region observability; mentioned open-source work.",
        followUpDone: false,
        followUpDue: true,
        daysSince: 12,
        actionAlert: "Follow up overdue (12d)",
      },
      {
        id: 2,
        company: "Beta Systems",
        role: "Backend Engineer",
        jdSummary: "Built high-throughput payments APIs with Go and Postgres and Kubernetes",
        dateApplied: "2026-12-18",
        status: "Interview",
        statusLower: "interview",
        referral: "Yes",
        referrer: "Arjun Rao",
        locationMode: "Remote",
        compensation: "$140k",
        nextStepDate: "2026-12-26",
        url: "https://jobs.example.com/apply/2",
        notes: "System design round scheduled",
        followUpDone: true,
        followUpDue: false,
        daysSince: 4,
        actionAlert: "Interviewing",
      },
    ];

    stateObj = {
      now: Date.now(),
      repos: {
        ops: {
          name: "career-ops",
          dir: "/tmp/mock-ops",
          setup: { cv: true, profile: true },
          scan: { runs: [], historyRows: 1200, portals: { total: 10, reachable: 9 }, lastAt: new Date().toISOString() },
          pipeline: {
            pending: pendingAll.length,
            processed: 25,
            items: pendingAll.slice(0, 500),
            updatedAt: "2026-12-22T10:00:00Z",
            fresh: { "This week": 120, "1–2 weeks": 150, "2–4 weeks": 200, "Older": 180, "Unknown": 0 },
            remote: 80,
            companies: 200,
            topCompanies: [["Company 1", 5]],
            byRegion: { india: 40, remote: 80, abroad: 530 },
          },
          liveness: { byResult: { active: 10, expired: 2 } },
          history: { rows: 1200, byStatus: { added: 650, skipped_title: 550 } },
          reports: { count: 4 },
          tracker: { total: 12, byStatus: { Evaluated: 12 }, rows: [], recent: [] },
        },
        aio: {
          name: "ai-job-search",
          dir: "/tmp/mock-aio",
          setup: { profileFilled: true, portals: ["mock"] },
          scrape: {
            seen: 3,
            updatedAt: new Date().toISOString(),
            byStatus: { new: 3 },
            jobs: [
              { url: "https://jobs.example.com/aio-1", company: "GammaAI", title: "Platform Engineer", location: "Remote", status: "new", fit: "high", score: 88 },
            ],
          },
          rank: {
            ranked: 1,
            applied: 0,
            vetoed: 0,
            top: [
              { url: "https://jobs.example.com/aio-1", company: "GammaAI", title: "Platform Engineer", location: "Remote", score: 88, verdict: "Strong fit", strengths: ["Go"], gaps: [] },
            ],
          },
          apply: { cvs: 1, covers: 1 },
          tracker: { total: 0, byStatus: {}, rows: [], recent: [] },
        },
      },
      opsShortlist: {
        totalScanned: 650,
        createdAt: new Date().toISOString(),
        items: [
          {
            fit: 92,
            company: "ShortlistLabs",
            role: "Senior Infrastructure & Cloud Platform Engineer with Kubernetes Focus",
            reason: "Matches Go, Kubernetes, Terraform, and distributed systems background.",
            location: "Bengaluru, India",
            region: "india",
            url: "https://jobs.example.com/shortlist-1",
          },
        ],
      },
      skipped: [],
      jobs: [
        {
          id: "job-fill-wait",
          actionId: "ops-fill-form",
          label: "Fill the application form",
          repo: "ops",
          stage: "apply",
          kind: "claude",
          input: "https://jobs.example.com/role-1",
          status: "waiting",
          startedAt: Date.now() - 60_000,
          sessionId: "sess-1",
        },
        {
          id: "job-auto-ok",
          actionId: "ops-auto-apply",
          label: "Auto-apply (approved job)",
          repo: "ops",
          stage: "apply",
          kind: "claude",
          input: "https://jobs.example.com/role-2",
          status: "ok",
          startedAt: Date.now() - 120_000,
          endedAt: Date.now() - 60_000,
          sessionId: "sess-2",
        },
        {
          id: "job-aio-stop",
          actionId: "aio-fill-form",
          label: "Fill the application form",
          repo: "aio",
          stage: "apply",
          kind: "claude",
          input: "https://jobs.example.com/aio-1",
          status: "stopped",
          startedAt: Date.now() - 120_000,
          endedAt: Date.now() - 90_000,
          sessionId: "sess-3",
        },
        {
          id: "job-fill-running",
          actionId: "ops-fill-form",
          label: "Fill the application form",
          repo: "ops",
          stage: "apply",
          kind: "claude",
          input: "https://jobs.example.com/role-3",
          status: "running",
          startedAt: Date.now() - 10_000,
          sessionId: "sess-4",
        },
        {
          id: "job-scan-ok",
          actionId: "ops-scan",
          label: "Find new jobs",
          repo: "ops",
          stage: "scan",
          kind: "cmd",
          input: null,
          status: "ok",
          startedAt: Date.now() - 10_000,
          endedAt: Date.now() - 5_000,
        },
      ],
      history: [],
      tracking: {
        total: 25,
        applied: 10,
        interview: 4,
        offer: 1,
        rejected: 3,
        reviewed: 5,
        pending: 2,
        skipped: 0,
        latestAppliedAt: "2026-12-20",
      },
      external: [],
    };

    trackingObj = {
      baseResume: null,
      applications: [
        {
          id: 1,
          company: "AcmeVeryLongCompanyNameTechnologies",
          role: "Senior Distributed Backend Systems Engineer",
          url: "https://jobs.example.com/apply/1",
          source: "career-ops",
          status: "applied",
          location: "Bengaluru, India",
          folder_path: "local-data/applications/acmeverylongcompanynametechnologies/senior-distributed-backend-systems-engineer",
          notes: "Long unbroken token: https://example.com/very/long/path/without/any/spaces/at/all/to/check/mobile/wrapping/390px",
          resumes: [
            { id: 10, version: 1, filename: "candidate_senior_distributed_backend_systems_engineer_resume_v1_final.pdf", stored_path: "resumes/v1.pdf", sent_at: "2026-12-10" },
          ],
        },
      ],
    };
  }

  beforeAll(async () => {
    resetFixtures();

    const actions = [
      { id: "ops-scan", repo: "ops", stage: "scan", primary: true, icon: "search", label: "Find new jobs", kind: "cmd", desc: "Scan boards" },
      { id: "ops-eval-url-ai", repo: "ops", stage: "evaluate", icon: "spark", label: "Review one job", kind: "claude", input: "url", desc: "Evaluate" },
      { id: "ops-fill-form", repo: "ops", stage: "apply", primary: true, icon: "form", label: "Fill the application form", kind: "claude", input: "url", desc: "Fill form" },
      { id: "ops-auto-apply", repo: "ops", stage: "apply", icon: "form", label: "Auto-apply (approved job)", kind: "claude", input: "url", autoSubmit: true, desc: "Auto apply" },
      { id: "ops-ask-ai", repo: "ops", stage: "apply", icon: "spark", label: "Ask AI about a job", kind: "claude", input: "text", askBox: true, desc: "Ask AI" },
      { id: "aio-apply-ai", repo: "aio", stage: "apply", primary: true, icon: "spark", label: "Prepare an application", kind: "claude", input: "url", desc: "Prep" },
      { id: "aio-fill-form", repo: "aio", stage: "apply", primary: true, icon: "form", label: "Fill the application form", kind: "claude", input: "url", desc: "Fill" },
    ];

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const method = req.method;
        if (url.pathname === "/") {
          return new Response(INDEX_HTML.replaceAll("__CC_TOKEN__", TOKEN), {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (url.pathname === "/geist.css") {
          return new Response(GEIST_CSS, { headers: { "content-type": "text/css; charset=utf-8" } });
        }
        const rawBody = method === "POST" ? await req.text() : "";
        let body = null;
        if (rawBody) { try { body = JSON.parse(rawBody); } catch {} }
        requests.push({ method, path: url.pathname, search: url.search, body });

        const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

        if (url.pathname === "/api/actions") return json(200, { actions, provider: "agy", models: [], permissionModes: ["auto", "acceptEdits", "plan"], effortLevels: ["auto", "low", "medium", "high"] });
        if (url.pathname === "/api/state") return stateStatus === 200 ? json(200, stateObj) : json(stateStatus, { error: `Mock state error ${stateStatus}` });
        if (url.pathname === "/api/providers") {
          if (method === "POST") {
            if (body?.op === "remove") {
              providersList = providersList.filter((p) => String(p.id) !== String(body.id));
            }
            return json(200, { ok: true, providers: providersList });
          }
          return json(200, { providers: providersList });
        }
        if (url.pathname === "/api/firecrawl-config") {
          if (method === "POST") {
            if (body?.clear) {
              firecrawlCfg = { configured: false, mode: "none", hasApiKey: false, localUrl: "http://localhost:3002", url: "https://api.firecrawl.dev", firecrawlCloud: "auto" };
            }
            return json(200, firecrawlCfg);
          }
          return json(200, firecrawlCfg);
        }
        if (url.pathname === "/api/ops-shortlist/clear") {
          if (shortlistClearStatus !== 200) {
            return json(shortlistClearStatus, { error: `Clear failed (${shortlistClearStatus})` });
          }
          stateObj.opsShortlist = { totalScanned: 0, createdAt: null, items: [] };
          return json(200, { ok: true });
        }
        if (url.pathname === "/api/skip") {
          pendingAll = pendingAll.filter((i) => i.url !== body.url);
          stateObj.skipped = [...(stateObj.skipped || []), { url: body.url, from: "ops", at: new Date().toISOString() }];
          return json(200, { ok: true });
        }
        if (url.pathname === "/api/cover-letter") return json(200, { files: [] });
        if (url.pathname === "/api/profile") return json(200, { facts: [], gaps: { onlyAio: [], onlyOps: [] }, files: {}, current: { aio: "", ops: "" }, employers: [] });
        if (url.pathname === "/api/best-cv") return json(200, { exists: false });
        if (url.pathname === "/api/base-resume") return json(200, { active: null, history: [] });
        if (url.pathname === "/api/tracking") return json(200, trackingObj);
        if (url.pathname === "/api/tracking/status") return json(200, { ok: true });
        if (url.pathname === "/api/usage") return json(200, { sessions: [] });
        if (url.pathname === "/api/log") return logStatus === 200 ? new Response("[ai] Done\n", { headers: { "content-type": "text/plain" } }) : json(logStatus, { error: "Log missing" });
        if (url.pathname === "/api/stream") return new Response("event: state\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
        if (url.pathname === "/api/pipeline") {
          if (pipeStatus !== 200) return json(pipeStatus, { error: `Mock pipeline error ${pipeStatus}` });
          const where = url.searchParams.get("where") || "all";
          const fresh = url.searchParams.get("fresh") || "all";
          const q = (url.searchParams.get("q") || "").toLowerCase();
          const limit = Number(url.searchParams.get("limit")) || 60;
          const days = { all: Infinity, week: 7, month: 28 }[fresh] ?? Infinity;
          const filtered = pendingAll.filter((i) =>
            (where === "all" || i.region === where) &&
            (!q || `${i.company} ${i.role} ${i.location}`.toLowerCase().includes(q)) &&
            (days === Infinity || (i.posted && (Date.now() - Date.parse(i.posted)) / 864e5 <= days))
          );
          return json(200, { total: filtered.length, items: filtered.slice(0, limit) });
        }
        if (url.pathname === "/api/run") {
          if (body?.id === "ops-auto-apply") {
            if (body.confirmed !== true) return json(400, { error: "Confirmation required" });
            if (autoApplyResponse.status !== 200) return json(autoApplyResponse.status, autoApplyResponse.body);
          }
          const newJob = {
            id: "job-new-auto",
            actionId: body?.id || "ops-auto-apply",
            label: "Auto-apply (approved job)",
            repo: "ops",
            stage: "apply",
            kind: "claude",
            input: body?.input || "",
            status: "ok",
            startedAt: Date.now(),
            endedAt: Date.now(),
          };
          stateObj.jobs.unshift(newJob);
          return json(200, { jobId: newJob.id });
        }
        if (url.pathname === "/api/manual-apply") {
          if (body?.undo) {
            return json(200, { ok: true, restored: true, status: body.previousStatus || "pending" });
          }
          return json(200, { ok: true, previousStatus: "pending" });
        }
        if (url.pathname === "/api/sheet") {
          return sheetStatus === 200 ? json(200, { config: sheetConfig, columns: [], rows: sheetRows }) : json(sheetStatus, { error: `Mock sheet error ${sheetStatus}` });
        }
        if (url.pathname === "/api/sheet/config") {
          const nextUrl = String(body?.sheetUrl ?? "").trim();
          sheetConfig = { ...sheetConfig, sheetUrl: nextUrl, editUrl: nextUrl, webhookUrl: String(body?.webhookUrl ?? "").trim() };
          return json(200, { ok: true, config: sheetConfig });
        }
        if (url.pathname === "/api/sheet/sync") {
          if (!String(body?.sheetUrl || sheetConfig.sheetUrl).trim()) {
            return json(400, { error: "Add your Google Sheet URL first" });
          }
          return json(200, { ok: true, imported: 0, config: sheetConfig, rows: sheetRows });
        }
        if (url.pathname === "/api/sheet/update") {
          if (body?.id) {
            const r = sheetRows.find((x) => x.id === Number(body.id));
            if (r) {
              if (body.status !== undefined) { r.statusLower = body.status; r.status = body.status[0].toUpperCase() + body.status.slice(1); }
              if (body.referral !== undefined) r.referral = body.referral;
              if (body.followUpDone !== undefined) r.followUpDone = !!body.followUpDone;
              if (body.notes !== undefined) r.notes = body.notes;
              if (body.company !== undefined) r.company = body.company;
            }
            return json(200, { ok: true, row: r });
          }
          return json(200, { ok: true, row: body });
        }
        return json(404, { error: "Not found" });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;

    browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await ctx.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.goto(`${baseUrl}/#overview`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(document.querySelector(".stat .value") && STATE && SHEET && TRACKING));
  }, 30_000);

  afterAll(async () => {
    try { await browser?.close(); } catch {}
    try { server?.stop(true); } catch {}
  });

  test("U5: Applied counts match state.tracking (18) on overview, ops, sheet, and sidebar", async () => {
    resetFixtures();
    await page.evaluate(() => go("overview"));
    const ov = await page.evaluate(() => ({
      navCount: document.querySelector('[data-nav="apps"] .count')?.textContent?.trim(),
      statVal: [...document.querySelectorAll(".stat")].find((s) => s.textContent.includes("Applications"))?.querySelector(".value")?.textContent?.trim(),
      journeyApply: [...document.querySelectorAll(".journey .step")].find((s) => s.textContent.includes("Apply"))?.querySelector(".num")?.textContent?.trim(),
      funnelApplied: document.querySelector(".funnel-applied b")?.textContent?.trim(),
    }));
    expect(ov).toEqual({ navCount: "18", statVal: "18", journeyApply: "18", funnelApplied: "18" });

    await page.evaluate(() => go("ops"));
    const opsApplied = await page.evaluate(() => [...document.querySelectorAll(".stat")].find((s) => s.textContent.includes("Applied"))?.querySelector(".value")?.textContent?.trim());
    expect(opsApplied).toBe("18");

    await page.evaluate(() => go("sheet"));
    const sheetStats = await page.evaluate(() => ({
      applied: [...document.querySelectorAll(".stat")].find((s) => s.querySelector(".label")?.textContent?.trim() === "Applied")?.querySelector(".value")?.textContent?.trim(),
      interviews: [...document.querySelectorAll(".stat")].find((s) => s.textContent.includes("Interviews / Offers"))?.querySelector(".value")?.textContent?.trim(),
    }));
    expect(sheetStats).toEqual({ applied: "18", interviews: "5" });
    expect(pageErrors).toEqual([]);
  });

  test("U1: Auto-apply requires no preselection from More tools, explicit checkbox, confirmed:true, and displays 409 error", async () => {
    resetFixtures();
    await page.evaluate(() => go("ops"));
    await page.locator('[data-run="ops-auto-apply"]').click();

    const openState = await page.evaluate(() => ({
      open: document.querySelector("#dlg").open,
      url: document.querySelector("#dlgUrl")?.value,
      pickedCount: document.querySelectorAll("#dlgList .pick.on").length,
      confirmExists: Boolean(document.querySelector("#dlgConfirm")),
      confirmChecked: document.querySelector("#dlgConfirm")?.checked,
      startDisabled: document.querySelector("#dlgGo")?.disabled,
      focusedId: document.activeElement?.id,
    }));
    expect(openState.open).toBe(true);
    expect(openState.url).toBe("");
    expect(openState.pickedCount).toBe(0);
    expect(openState.confirmExists).toBe(true);
    expect(openState.confirmChecked).toBe(false);
    expect(openState.startDisabled).toBe(true);
    expect(openState.focusedId).not.toBe("dlgGo");

    // Pick a job: checkbox must remain unchecked & Start disabled
    await page.locator("#dlgList .pick").first().click();
    expect(await page.locator("#dlgConfirm").isChecked()).toBe(false);
    expect(await page.locator("#dlgGo").isDisabled()).toBe(true);

    // Check confirmation box -> Start enabled
    await page.locator("#dlgConfirm").check();
    expect(await page.locator("#dlgGo").isDisabled()).toBe(false);

    // Click Start -> server returns 409 -> dialog stays open & displays error
    await page.locator("#dlgGo").click();
    await page.waitForFunction(() => document.querySelector("#dlgErr")?.textContent?.includes("Already applied"));
    expect(await page.evaluate(() => document.querySelector("#dlg").open)).toBe(true);
    const runReq = requests.find((r) => r.path === "/api/run");
    expect(runReq?.body?.id).toBe("ops-auto-apply");
    expect(runReq?.body?.confirmed).toBe(true);

    // Preset job button (inside row overflow menu): preselects URL, still requires checkbox, focuses checkbox
    autoApplyResponse = { status: 200, body: {} };
    await page.evaluate(() => document.querySelector("#dlg").close());
    await page.locator("details.row-more summary").first().click();
    await page.locator('[data-quick="ops-auto-apply"]').first().click();
    const quickState = await page.evaluate(() => ({
      url: document.querySelector("#dlgUrl")?.value,
      checked: document.querySelector("#dlgConfirm")?.checked,
      disabled: document.querySelector("#dlgGo")?.disabled,
      focusedId: document.activeElement?.id,
    }));
    expect(quickState.url.startsWith("https://")).toBe(true);
    expect(quickState.checked).toBe(false);
    expect(quickState.disabled).toBe(true);
    expect(quickState.focusedId).toBe("dlgConfirm");
    await page.evaluate(() => document.querySelector("#dlg").close());
    expect(pageErrors).toEqual([]);
  });

  test("U3: career-ops pending list uses C2 /api/pipeline with debounce, search past 500, and error/retry", async () => {
    resetFixtures();
    await page.evaluate(() => { PIPE = null; ui.opsFilter = ""; ui.opsWhere = "all"; ui.opsFresh = "all"; ui.opsLimit = 60; go("ops"); });
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("Showing 60 of 650 pending jobs"));

    const beforeCount = requests.filter((r) => r.path === "/api/pipeline").length;
    await page.locator("#opsQ").fill("RareJob620");
    // Debounced: shouldn't have fired synchronously
    expect(requests.filter((r) => r.path === "/api/pipeline").length).toBe(beforeCount);

    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("RareCorp620"));
    expect(requests.some((r) => r.path === "/api/pipeline" && r.search.includes("q=RareJob620"))).toBe(true);

    // Error + Retry
    pipeStatus = 500;
    await page.locator('[data-where="india"]').click();
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("Couldn't load pending jobs") && Boolean(document.querySelector('[data-retry="pipeline"]')));

    pipeStatus = 200;
    await page.locator('[data-retry="pipeline"]').click();
    await page.waitForFunction(() => !document.querySelector("#main").textContent.includes("Couldn't load pending jobs") && document.querySelector('[data-where="india"]').classList.contains("on"));
    await page.evaluate(() => { ui.opsFilter = ""; ui.opsWhere = "all"; ui.opsFresh = "all"; ui.opsLimit = 60; PIPE = null; });
    expect(pageErrors).toEqual([]);
  });

  test("U2, U6, U9: Sheet dirty-only save, draft persistence across re-renders, and empty URL handling", async () => {
    resetFixtures();
    await page.evaluate(() => {
      SHEET = null;
      sheetCfgSynced = null;
      ui.sheet.sheetUrl = null;
      ui.sheet.webhookUrl = null;
      ui.sheet.showConfig = false;
      ui.sheet.showAdd = false;
      ui.sheet.editId = null;
      ui.sheet.draft = {};
      ui.sheet.dirty = {};
      go("sheet");
    });
    await page.waitForFunction(() => Boolean(SHEET) && document.querySelector("#main").textContent.includes("No Google Sheet linked"));

    // U9: Hint says no sheet URL added, clicking Sync opens config and focuses #shUrlInput
    expect(await page.evaluate(() => document.querySelector("#main").textContent.includes("No sheet URL added"))).toBe(true);
    await page.locator("#shSyncBtn").click();
    expect(await page.locator("#shUrlInput").isVisible()).toBe(true);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("shUrlInput");
    expect(requests.filter((r) => r.path === "/api/sheet/sync").length).toBe(0);

    // U6: Add Row + URL/webhook inputs survive re-render
    await page.locator("#shToggleAdd").click();
    await page.locator("#shUrlInput").fill("https://docs.google.com/spreadsheets/d/abc123/edit");
    await page.locator("#shWebhookInput").fill("https://script.google.com/macros/s/xyz/exec");
    await page.locator("#shAddCompany").fill("KeepMeCorp");
    await page.locator("#shAddRole").fill("KeepMeRole");
    await page.locator("#shAddNotes").fill("Keep these notes");
    await page.evaluate(() => render(true));
    expect(await page.locator("#shUrlInput").inputValue()).toBe("https://docs.google.com/spreadsheets/d/abc123/edit");
    expect(await page.locator("#shWebhookInput").inputValue()).toBe("https://script.google.com/macros/s/xyz/exec");
    expect(await page.locator("#shAddCompany").inputValue()).toBe("KeepMeCorp");
    expect(await page.locator("#shAddRole").inputValue()).toBe("KeepMeRole");
    expect(await page.locator("#shAddNotes").inputValue()).toBe("Keep these notes");

    // U9: Saving empty URL is allowed via Save settings
    await page.locator("#shUrlInput").fill("");
    await page.locator("#shSaveCfgBtn").click();
    await page.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("Cleared Google Sheet URL"));
    const cfgReq = requests.findLast((r) => r.path === "/api/sheet/config");
    expect(cfgReq?.body?.sheetUrl).toBe("");

    // U2: Edit row 1, change notes, change status & followUpDone dropdown/checkbox meanwhile, Save sends ONLY notes
    await page.locator('[data-shedit="1"]').click();
    await page.locator('[data-shd="notes"]').fill("Updated note only");
    await page.locator('[data-shstatus="1"]').selectOption("interview");
    await page.locator('[data-shdone="1"]').check();
    await page.waitForTimeout(150);
    requests.length = 0;
    await page.locator('[data-shsave="1"]').click();
    await page.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("Saved to Sheet Tracker"));
    const saveReq = requests.find((r) => r.path === "/api/sheet/update");
    expect(saveReq.body).toEqual({ id: 1, notes: "Updated note only" });
    expect(saveReq.body.status).toBeUndefined();
    expect(saveReq.body.referral).toBeUndefined();
    expect(saveReq.body.followUpDone).toBeUndefined();
    expect(await page.locator('[data-shstatus="1"]').inputValue()).toBe("interview");
    expect(await page.locator('[data-shdone="1"]').isChecked()).toBe(true);
    expect(pageErrors).toEqual([]);
  });

  test("U4 & U7: Drawer mark-applied button appears when fill/auto-apply waits or ends, and Undo uses C3", async () => {
    resetFixtures();
    await page.evaluate(() => { go("overview"); refresh(true); });
    await page.waitForTimeout(60);

    await page.evaluate(() => openDrawer("job-fill-wait"));
    expect(await page.locator("#dMarkApplied").isVisible()).toBe(true);
    expect(await page.locator("#dMarkApplied").textContent()).toContain("I submitted it — mark applied");

    await page.evaluate(() => openDrawer("job-auto-ok"));
    expect(await page.locator("#dMarkApplied").isVisible()).toBe(true);

    await page.evaluate(() => openDrawer("job-aio-stop"));
    expect(await page.locator("#dMarkApplied").isVisible()).toBe(true);

    await page.evaluate(() => openDrawer("job-fill-running"));
    expect(await page.locator("#dMarkApplied").isVisible()).toBe(false);

    await page.evaluate(() => openDrawer("job-scan-ok"));
    expect(await page.locator("#dMarkApplied").isVisible()).toBe(false);

    await page.evaluate(() => openDrawer("job-fill-wait"));
    requests.length = 0;
    await page.locator("#dMarkApplied").click();
    await page.waitForFunction(() => document.querySelector("#toast button")?.textContent === "Undo");
    const applyReq = requests.find((r) => r.path === "/api/manual-apply");
    expect(applyReq.body.url).toBe("https://jobs.example.com/role-1");
    expect(await page.locator("#dMarkApplied").isDisabled()).toBe(true);

    await page.locator("#toast button", { hasText: "Undo" }).click();
    await page.waitForFunction(() => document.querySelector("#dMarkApplied").disabled === false);
    const undoReq = requests.find((r) => r.path === "/api/manual-apply" && r.body?.undo === true);
    expect(undoReq.body).toEqual({
      url: "https://jobs.example.com/role-1",
      undo: true,
      previousStatus: "pending",
    });
    await page.evaluate(() => closeDrawer());
    expect(pageErrors).toEqual([]);
  });

  test("U8: refresh() only shows 'server isn't running' on real network failure", async () => {
    resetFixtures();
    await page.evaluate(() => go("overview"));
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("Your job search at a glance"));

    // 1. HTTP 500 keeps page and shows toast
    stateStatus = 500;
    await page.evaluate(() => refresh(true));
    expect(await page.evaluate(() => document.querySelector("#main").textContent.includes("The dashboard server isn't running"))).toBe(false);
    expect(await page.evaluate(() => document.querySelector("#main").textContent.includes("Your job search at a glance"))).toBe(true);
    expect(await page.evaluate(() => document.querySelector("#toast")?.textContent?.length > 0)).toBe(true);

    // 2. Render exception keeps page and shows toast
    stateStatus = 200;
    await page.evaluate(() => {
      window.__origRender = render;
      render = () => { throw new Error("boom render"); };
    });
    await page.evaluate(() => refresh(true));
    expect(await page.evaluate(() => document.querySelector("#main").textContent.includes("The dashboard server isn't running"))).toBe(false);
    expect(await page.evaluate(() => document.querySelector("#main").textContent.includes("Your job search at a glance"))).toBe(true);
    expect(await page.evaluate(() => document.querySelector("#toast")?.textContent?.includes("boom render"))).toBe(true);
    await page.evaluate(() => { render = window.__origRender; delete window.__origRender; });

    // 3. Real network failure shows "The dashboard server isn't running"
    await page.evaluate(() => {
      window.__origFetch = window.fetch;
      window.fetch = (u, opts) => String(u).includes("/api/state") ? Promise.reject(new TypeError("Failed to fetch")) : window.__origFetch(u, opts);
    });
    await page.evaluate(() => refresh(true));
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("The dashboard server isn't running"));
    await page.evaluate(() => { window.fetch = window.__origFetch; delete window.__origFetch; });
    await page.evaluate(() => refresh(true));
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("Your job search at a glance"));
    expect(pageErrors).toEqual([]);
  });

  test("U10: 1440px actions visible & sheet capped/sticky, 390px zero horizontal scroll on Applications and Sheet", async () => {
    resetFixtures();
    await page.setViewportSize({ width: 1440, height: 900 });

    // career-ops shortlist + pending at 1440px
    await page.evaluate(() => { PIPE = null; go("ops"); });
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("ShortlistLabs") && document.querySelector("#main").textContent.includes("Company 1"));
    const opsLayout = await page.evaluate(() => {
      const pageOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const wraps = [...document.querySelectorAll(".table-wrap")];
      const clippedButtons = [];
      for (const w of wraps) {
        const wr = w.getBoundingClientRect();
        for (const btn of w.querySelectorAll("tbody tr:first-child td.acts button")) {
          const br = btn.getBoundingClientRect();
          if (br.width === 0 && br.height === 0) continue;
          if (br.right > wr.right + 1 || br.left < wr.left - 1) {
            clippedButtons.push({ text: btn.textContent.trim(), br: Math.round(br.right), wr: Math.round(wr.right) });
          }
        }
      }
      return { pageOverflow, clippedButtons };
    });
    console.log("U10 opsLayout (1440px):", JSON.stringify(opsLayout));
    expect(opsLayout.pageOverflow).toBeLessThanOrEqual(0);
    expect(opsLayout.clippedButtons).toEqual([]);

    // ai-job-search shortlist + found table at 1440px
    await page.evaluate(() => go("aio"));
    const aioLayout = await page.evaluate(() => {
      const pageOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const card = document.querySelector(".shortlist")?.closest(".card")?.getBoundingClientRect();
      const clippedSl = card ? [...document.querySelectorAll(".sl-acts button")].filter((b) => { const r = b.getBoundingClientRect(); return (r.width > 0 || r.height > 0) && r.right > card.right + 1; }).length : 0;
      const clippedTbl = [];
      for (const w of document.querySelectorAll(".table-wrap")) {
        const wr = w.getBoundingClientRect();
        for (const b of w.querySelectorAll("tbody tr:first-child td.acts button")) {
          const br = b.getBoundingClientRect();
          if (br.width === 0 && br.height === 0) continue;
          if (br.right > wr.right + 1 || br.left < wr.left - 1) clippedTbl.push(b.textContent.trim());
        }
      }
      return { pageOverflow, clippedSl, clippedTbl };
    });
    console.log("U10 aioLayout (1440px):", JSON.stringify(aioLayout));
    expect(aioLayout.pageOverflow).toBeLessThanOrEqual(0);
    expect(aioLayout.clippedSl).toBe(0);
    expect(aioLayout.clippedTbl).toEqual([]);

    // Sheet table at 1440px
    await page.evaluate(() => { ui.sheet.showConfig = false; ui.sheet.showAdd = false; ui.sheet.editId = null; go("sheet"); });
    await page.waitForFunction(() => Boolean(document.querySelector("table.sheet-table")));
    const sheetLayout = await page.evaluate(() => {
      const wrap = document.querySelector(".sheet-wrap");
      const tbl = document.querySelector("table.sheet-table");
      const wr = wrap.getBoundingClientRect();
      const editBtn = tbl.querySelector("tbody tr:first-child td.sh-acts button");
      const eb0 = editBtn.getBoundingClientRect();
      wrap.scrollLeft = wrap.scrollWidth;
      const eb1 = editBtn.getBoundingClientRect();
      return {
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        tableWidth: Math.round(tbl.scrollWidth),
        wrapWidth: Math.round(wr.width),
        stickyAtLeftScroll: eb0.right <= wr.right + 1 && eb0.left >= wr.left - 1,
        stickyAtRightScroll: eb1.right <= wr.right + 1 && eb1.left >= wr.left - 1,
      };
    });
    console.log("U10 sheetLayout (1440px):", JSON.stringify(sheetLayout));
    expect(sheetLayout.pageOverflow).toBeLessThanOrEqual(0);
    expect(sheetLayout.tableWidth).toBeLessThan(1900);
    expect(sheetLayout.stickyAtLeftScroll).toBe(true);
    expect(sheetLayout.stickyAtRightScroll).toBe(true);

    // 390px mobile viewport on Applications, Sheet, and career-ops
    await page.setViewportSize({ width: 390, height: 844 });

    const check390 = async (route) => {
      await page.evaluate((r) => go(r), route);
      await page.waitForTimeout(80);
      return page.evaluate(() => {
        const scrollW = document.documentElement.scrollWidth;
        const innerW = window.innerWidth;
        const offenders = [];
        if (scrollW > innerW) {
          for (const el of document.querySelectorAll("main *")) {
            const r = el.getBoundingClientRect();
            if (r.right > innerW + 1) offenders.push({ tag: el.tagName, cls: el.className, right: Math.round(r.right) });
          }
        }
        return { scrollW, innerW, offenders: offenders.slice(0, 8) };
      });
    };
    const apps390 = await check390("apps");
    const sheet390 = await check390("sheet");
    const ops390 = await check390("ops");
    console.log("U10 390px:", JSON.stringify({ apps: apps390, sheet: sheet390, ops: ops390 }));
    expect(apps390.scrollW).toBeLessThanOrEqual(apps390.innerW);
    expect(sheet390.scrollW).toBeLessThanOrEqual(sheet390.innerW);
    expect(ops390.scrollW).toBeLessThanOrEqual(ops390.innerW);
    expect(pageErrors).toEqual([]);
  });

  test("UI2 #1, #2, #3: Auto-apply resets confirmation on every URL change, names job or unknown URL, and keeps checkbox unstretched", async () => {
    resetFixtures();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => go("ops"));

    // Also check UI2 #1 reset flow against an open dialog
    await page.evaluate(() => { closeAllRowMenus(); if (document.querySelector("#dlg").open) document.querySelector("#dlg").close(); });
    // Seed from clicked row (shortlist overflow menu)
    await page.locator("details.row-more summary").first().click();
    await page.locator('[data-quick="ops-auto-apply"]').first().click();
    const initial = await page.evaluate(() => {
      const cb = document.querySelector("#dlgConfirm");
      const r = cb.getBoundingClientRect();
      return {
        summary: document.querySelector("#dlgJobSummary")?.textContent || "",
        confirmText: document.querySelector("#dlgConfirmText")?.textContent || "",
        cbWidth: Math.round(r.width),
        labelWidth: Math.round(document.querySelector("#dlgConfirmLabel").getBoundingClientRect().width),
        ariaLabelledBy: document.querySelector("#dlg").getAttribute("aria-labelledby"),
        titleId: document.querySelector("#dlgTitle")?.id,
      };
    });
    expect(initial.summary).toContain("ShortlistLabs");
    expect(initial.confirmText).toContain("ShortlistLabs");
    expect(initial.cbWidth).toBeLessThan(40);
    expect(initial.labelWidth).toBeGreaterThan(200);
    expect(initial.ariaLabelledBy).toBe("dlgTitle");
    expect(initial.titleId).toBe("dlgTitle");

    // Clicking the label (not just checkbox) checks it and enables Start
    await page.locator("#dlgConfirmLabel").click();
    expect(await page.locator("#dlgConfirm").isChecked()).toBe(true);
    expect(await page.locator("#dlgGo").isDisabled()).toBe(false);

    // 1. Picking another job from list clears checkbox, disables Start, and updates job name
    await page.locator(".dlg-change > summary").click(); // picker is collapsed when a job was clicked
    await page.locator("#dlgList .pick").nth(1).click();
    expect(await page.locator("#dlgConfirm").isChecked()).toBe(false);
    expect(await page.locator("#dlgGo").isDisabled()).toBe(true);
    const afterPick = await page.evaluate(() => ({
      summary: document.querySelector("#dlgJobSummary")?.textContent || "",
      confirmText: document.querySelector("#dlgConfirmText")?.textContent || "",
    }));
    expect(afterPick.summary).not.toContain("ShortlistLabs");
    expect(afterPick.confirmText).not.toContain("ShortlistLabs");

    // 2. Typing an unknown URL clears checkbox, disables Start, and warns unknown URL
    await page.locator("#dlgConfirm").check();
    expect(await page.locator("#dlgGo").isDisabled()).toBe(false);
    await page.locator("#dlgUrl").fill("https://unknown.example.org/mystery-job");
    expect(await page.locator("#dlgConfirm").isChecked()).toBe(false);
    expect(await page.locator("#dlgGo").isDisabled()).toBe(true);
    const afterType = await page.evaluate(() => ({
      summary: document.querySelector("#dlgJobSummary")?.textContent || "",
      confirmText: document.querySelector("#dlgConfirmText")?.textContent || "",
    }));
    expect(afterType.summary).toMatch(/unknown url/i);
    expect(afterType.confirmText).toMatch(/unknown url/i);

    // 3. Pasting clears checkbox and disables Start
    await page.locator("#dlgConfirm").check();
    expect(await page.locator("#dlgGo").isDisabled()).toBe(false);
    await page.locator("#dlgUrl").evaluate((el) => {
      el.dispatchEvent(new Event("paste", { bubbles: true }));
      el.value = "https://jobs.example.com/role-2";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(await page.locator("#dlgConfirm").isChecked()).toBe(false);
    expect(await page.locator("#dlgGo").isDisabled()).toBe(true);
    expect(await page.locator("#dlgJobSummary").textContent()).toContain("Company 2");
    expect(await page.locator("#dlgConfirmText").textContent()).toContain("Company 2");

    await page.evaluate(() => document.querySelector("#dlg").close());
    expect(pageErrors).toEqual([]);
  });

  test("UI2 #4 & #9: 390px ops shortlist resets td.loc nowrap with zero overflow; Sheet has mobile field labels and no nested scroll box", async () => {
    resetFixtures();
    stateObj.opsShortlist.items = [
      {
        fit: 94,
        company: "VeryLongShortlistCompanyNameTechnologiesInternational Inc.",
        role: "Staff Distributed Cloud Infrastructure Platform Engineer",
        reason: "Strong overlap across Kubernetes, Go, Terraform, observability, and distributed storage systems.",
        location: "Bengaluru, Karnataka, India / Hybrid 3 days per week / VeryLongUnbrokenLocationTokenWithoutSpacesForMobileWrapCheck",
        region: "india",
        url: "https://jobs.example.com/shortlist-long-loc",
      },
    ];
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { PIPE = null; go("ops"); refresh(true); });
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("VeryLongUnbrokenLocationTokenWithoutSpacesForMobileWrapCheck"));

    const opsCheck = await page.evaluate(() => {
      const locTd = document.querySelector("td.loc");
      const wrap = document.querySelector(".table-wrap");
      return {
        docScrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        locWhiteSpace: locTd ? getComputedStyle(locTd).whiteSpace : null,
        wrapMaxHeight: wrap ? getComputedStyle(wrap).maxHeight : null,
        wrapOverflowX: wrap ? getComputedStyle(wrap).overflowX : null,
        wrapScrollW: wrap ? wrap.scrollWidth : 0,
        wrapClientW: wrap ? wrap.clientWidth : 0,
      };
    });
    expect(opsCheck.docScrollW).toBeLessThanOrEqual(opsCheck.innerW);
    expect(opsCheck.locWhiteSpace).toBe("normal");
    expect(opsCheck.wrapMaxHeight).toBe("none");
    expect(opsCheck.wrapOverflowX).toBe("visible");
    expect(opsCheck.wrapScrollW).toBeLessThanOrEqual(opsCheck.wrapClientW + 1);

    await page.evaluate(() => go("sheet"));
    await page.waitForFunction(() => Boolean(document.querySelector("table.sheet-table")));
    const sheetCheck = await page.evaluate(() => {
      const wrap = document.querySelector(".sheet-wrap");
      const tds = [...document.querySelectorAll("table.sheet-table tbody tr:first-child td")];
      const labels = tds.map((td) => td.getAttribute("data-label"));
      const beforeContent = tds[0] ? getComputedStyle(tds[0], "::before").content : "";
      return {
        docScrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        wrapMaxHeight: wrap ? getComputedStyle(wrap).maxHeight : null,
        wrapOverflowY: wrap ? getComputedStyle(wrap).overflowY : null,
        allHaveLabels: labels.length > 0 && labels.every(Boolean),
        beforeContent,
      };
    });
    expect(sheetCheck.docScrollW).toBeLessThanOrEqual(sheetCheck.innerW);
    expect(sheetCheck.wrapMaxHeight).toBe("none");
    expect(sheetCheck.wrapOverflowY).toBe("visible");
    expect(sheetCheck.allHaveLabels).toBe(true);
    expect(sheetCheck.beforeContent).toContain("Company");
    expect(pageErrors).toEqual([]);
  });

  test("UI2 #13: Destructive actions confirm before acting, and shortlist Clear checks r.ok before success toast", async () => {
    resetFixtures();
    providersList = [
      { id: "pv-1", name: "ExampleBoard", url: "https://board.example.com/jobs", category: "Job Board", enabled: true },
    ];
    firecrawlCfg = {
      configured: true,
      mode: "cloud",
      hasApiKey: true,
      maskedKey: "fc-***123",
      localUrl: "http://localhost:3002",
      url: "https://api.firecrawl.dev",
      firecrawlCloud: "auto",
    };
    await page.setViewportSize({ width: 1440, height: 900 });

    const dialogsSeen = [];
    let dialogDecision = false;
    const onDialog = async (dlg) => {
      dialogsSeen.push(dlg.message());
      if (dialogDecision) await dlg.accept();
      else await dlg.dismiss();
    };
    page.on("dialog", onDialog);
    try {
      // 1. Shortlist Clear: cancel does not POST; confirm with 500 shows error toast (never "Shortlist cleared"); confirm with 200 succeeds
      await page.evaluate(() => { go("ops"); refresh(true); });
      await page.waitForSelector("#opsShortlistClear");
      requests.length = 0;
      dialogDecision = false;
      await page.locator("#opsShortlistClear").click();
      expect(dialogsSeen.length).toBe(1);
      expect(requests.some((r) => r.path === "/api/ops-shortlist/clear")).toBe(false);

      shortlistClearStatus = 500;
      dialogDecision = true;
      await page.locator("#opsShortlistClear").click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("Clear failed"));
      expect(await page.locator("#toast").textContent()).not.toContain("Shortlist cleared");
      expect(await page.locator("#opsShortlistClear").isDisabled()).toBe(false);

      shortlistClearStatus = 200;
      await page.locator("#opsShortlistClear").click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("Shortlist cleared"));

      // 2. Provider delete: cancel does not POST; confirm removes provider
      await page.evaluate(() => { PROVIDERS = null; go("providers"); });
      await page.waitForSelector('[data-pvdel="pv-1"]');
      requests.length = 0;
      dialogDecision = false;
      await page.locator('[data-pvdel="pv-1"]').click();
      expect(dialogsSeen.length).toBe(4);
      expect(requests.some((r) => r.path === "/api/providers" && r.body?.op === "remove")).toBe(false);

      dialogDecision = true;
      await page.locator('[data-pvdel="pv-1"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("Provider removed"));
      expect(requests.some((r) => r.path === "/api/providers" && r.body?.op === "remove" && r.body?.id === "pv-1")).toBe(true);

      // 3. Firecrawl Clear: cancel does not POST; confirm clears config
      await page.evaluate(() => { FIRECRAWL = null; ui.settingsTab = "scraping"; go("settings"); });
      await page.waitForSelector("#fcClearBtn");
      requests.length = 0;
      dialogDecision = false;
      await page.locator("#fcClearBtn").click();
      expect(dialogsSeen.length).toBe(6);
      expect(requests.some((r) => r.path === "/api/firecrawl-config" && r.body?.clear === true)).toBe(false);

      dialogDecision = true;
      await page.locator("#fcClearBtn").click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("Cleared Firecrawl"));
      expect(requests.some((r) => r.path === "/api/firecrawl-config" && r.body?.clear === true)).toBe(true);
    } finally {
      page.off("dialog", onDialog);
    }
    expect(pageErrors).toEqual([]);
  });

  test("UI2 #5, #6, #7, #8, #10, #11, #12: derived region copy, mobile controls, cover draft, offline banner + reconnect, and a11y", async () => {
    resetFixtures();
    // #5: India majority derives "India" wording
    stateObj.repos.ops.pipeline.byRegion = { india: 400, remote: 150, abroad: 100 };
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { go("overview"); refresh(true); });
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("Most waiting jobs are in India"));
    expect(await page.locator("#main").textContent()).not.toContain("most jobs are abroad");

    // #12: aria-live on #toast, not #drawer; drawer role=dialog & inert when closed; Space on action cards; nav keeps focus; aria-current; aria-pressed
    const a11yInit = await page.evaluate(() => ({
      toastLive: document.querySelector("#toast").getAttribute("aria-live"),
      drawerLive: document.querySelector("#drawer").getAttribute("aria-live"),
      drawerRole: document.querySelector("#drawer").getAttribute("role"),
      drawerInert: document.querySelector("#drawer").hasAttribute("inert"),
      navCurrent: document.querySelector('#sideNav [data-nav="overview"]').getAttribute("aria-current"),
      clAriaLabelledBy: document.querySelector("#clDlg").getAttribute("aria-labelledby"),
    }));
    expect(a11yInit).toEqual({
      toastLive: "polite",
      drawerLive: null,
      drawerRole: "dialog",
      drawerInert: true,
      navCurrent: "page",
      clAriaLabelledBy: "clDlgTitle",
    });

    await page.evaluate(() => document.querySelector('#sideNav [data-nav="ops"]').focus());
    stateObj.repos.ops.pipeline.pending = 651;
    await page.evaluate(() => refresh(true));
    expect(await page.evaluate(() => document.activeElement?.dataset?.nav)).toBe("ops");

    // #6: Source labels prevent contradictory counts across views
    await page.evaluate(() => go("sheet"));
    await page.waitForFunction(() => Boolean(document.querySelector("table.sheet-table")));
    expect(await page.locator('[data-shfilter="applied"]').textContent()).toContain("Applied only");
    expect(await page.locator("#main").textContent()).toContain("SQLite total: 10 applied, 4 interview, 1 offer, 3 rejected");

    // Check aria-pressed on segments, Space on action card, dialog focus & return
    await page.evaluate(() => go("ops"));
    expect(await page.locator('[data-where="all"]').getAttribute("aria-pressed")).toBe("true");
    expect(await page.locator('[data-where="india"]').getAttribute("aria-pressed")).toBe("false");
    requests.length = 0;
    await page.locator(".action").first().focus();
    await page.keyboard.press("Space");
    await page.waitForFunction(() => document.querySelector("#dlg").open);
    expect(requests.some((r) => r.path === "/api/run")).toBe(false);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.querySelector("#dlg").open)).toBe(false);

    // Drawer role=dialog, inert toggle, focus enter & return
    await page.evaluate(() => {
      const btn = document.querySelector(".action");
      btn.focus();
      openDrawer("job-fill-wait");
    });
    await page.waitForFunction(() => document.querySelector("#drawer").classList.contains("open"));
    expect(await page.evaluate(() => document.querySelector("#drawer").hasAttribute("inert"))).toBe(false);
    expect(await page.evaluate(() => document.querySelector("#drawer").contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.querySelector("#drawer").hasAttribute("inert"))).toBe(true);
    expect(await page.evaluate(() => document.activeElement?.classList?.contains("action"))).toBe(true);

    // Focusable activity & usage rows
    await page.evaluate(() => go("activity"));
    expect(await page.locator(".run-item").first().getAttribute("tabindex")).toBe("0");
    await page.evaluate(() => {
      USAGE = { sessions: [{ runId: "job-scan-ok", task: "Find new jobs", source: "dashboard", model: "agy", steps: 1, cost: 0, costEstimated: true, startedAt: new Date().toISOString() }] };
      usageAt = Date.now();
      go("usage");
    });
    // A12: the row stays a table row; a real button opens the run.
    expect(await page.locator('tr[data-open="job-scan-ok"]').getAttribute("role")).toBeNull();
    expect(await page.locator('button[data-open="job-scan-ok"]').textContent()).toBe("Open run");

    // #10: Cover-letter draft survives Esc and Close per application
    await page.evaluate(() => go("apps"));
    await page.waitForSelector('[data-coverletter="1"]');
    await page.locator('[data-coverletter="1"]').click();
    await page.locator("#clContent").fill("Dear Acme team, keep this draft!");
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.querySelector("#clDlg").open)).toBe(false);
    await page.locator('[data-coverletter="1"]').click();
    expect(await page.locator("#clContent").inputValue()).toBe("Dear Acme team, keep this draft!");
    await page.locator("#clClose").click();
    await page.locator('[data-coverletter="1"]').click();
    expect(await page.locator("#clContent").inputValue()).toBe("Dear Acme team, keep this draft!");
    await page.locator("#clClose").click();

    // #11: Server dies after load -> sidebar says Offline, banner shown, typed input kept, then reconnects
    await page.evaluate(() => go("ops"));
    await page.locator("#opsQ").fill("KeepMyTypedQuery");
    await page.evaluate(() => {
      window.__origFetch = window.fetch;
      window.fetch = (u, opts) => String(u).includes("/api/state") ? Promise.reject(new TypeError("Failed to fetch")) : window.__origFetch(u, opts);
    });
    await page.evaluate(() => refresh(true));
    expect(await page.locator("#conn").textContent()).toContain("Offline");
    expect(await page.locator("#offlineBanner").isVisible()).toBe(true);
    expect(await page.locator("#opsQ").inputValue()).toBe("KeepMyTypedQuery");
    await page.evaluate(() => { window.fetch = window.__origFetch; delete window.__origFetch; });
    await page.evaluate(() => refresh(true));
    expect(await page.locator("#conn").textContent()).toContain("Live");
    expect(await page.locator("#offlineBanner").count()).toBe(0);
    expect(await page.locator("#opsQ").inputValue()).toBe("KeepMyTypedQuery");

    // #7 & #8: At 390px, mobile bar exposes runtime controls + theme toggle + scroll cue + active item scrolled into view
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => go("usage"));
    await page.waitForTimeout(100);
    const mobileState = await page.evaluate(() => {
      const mnav = document.querySelector("#mnav");
      const active = mnav.querySelector(".nav.on");
      const wrap = document.querySelector("#mnavWrap");
      return {
        themeBtnVisible: Boolean(document.querySelector(".mobile-bar [data-theme-toggle]")?.offsetParent),
        runtimeBtnVisible: Boolean(document.querySelector("#mRuntimeBtn")?.offsetParent),
        mnavScrollLeft: mnav.scrollLeft,
        activeRightInView: active.getBoundingClientRect().right <= mnav.getBoundingClientRect().right + 2,
        hasScrollCue: wrap.classList.contains("can-scroll-left") || wrap.classList.contains("can-scroll-right"),
      };
    });
    expect(mobileState.themeBtnVisible).toBe(true);
    expect(mobileState.runtimeBtnVisible).toBe(true);
    expect(mobileState.activeRightInView).toBe(true);
    expect(mobileState.hasScrollCue).toBe(true);
    await page.locator("#mRuntimeBtn").click();
    expect(await page.locator("#providerPref").isVisible()).toBe(true);
    expect(await page.locator("#effortPref").isVisible()).toBe(true);
    expect(await page.locator("#modelPref").isVisible()).toBe(true);
    expect(await page.locator("#perm").isVisible()).toBe(true);
    await page.locator("#mRuntimeBtn").click();
    expect(pageErrors).toEqual([]);
  });

  test("UI3 #0 (P0): Enter and Space on .action cards open dialog and send NO POST /api/run", async () => {
    resetFixtures();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => go("ops"));
    requests.length = 0;

    const firstCard = page.locator(".action").first();
    expect(await firstCard.evaluate((el) => el.tagName)).toBe("BUTTON");

    // Enter must open #dlg without triggering #dlgGo submit
    await firstCard.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#dlg").open);
    await page.waitForTimeout(120);
    expect(requests.filter((r) => r.path === "/api/run" && r.method === "POST")).toEqual([]);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.querySelector("#dlg").open)).toBe(false);

    // Space must open #dlg without triggering #dlgGo submit
    await firstCard.focus();
    await page.keyboard.press("Space");
    await page.waitForFunction(() => document.querySelector("#dlg").open);
    await page.waitForTimeout(120);
    expect(requests.filter((r) => r.path === "/api/run" && r.method === "POST")).toEqual([]);
    await page.keyboard.press("Escape");

    // Also test an AI URL card (ops-fill-form) with Enter when no fill job is already running
    stateObj.jobs = stateObj.jobs.filter((j) => j.actionId !== "ops-fill-form");
    await page.evaluate(() => refresh(true));
    const fillCard = page.locator('.action[data-run="ops-fill-form"]');
    await fillCard.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#dlg").open);
    await page.waitForTimeout(120);
    expect(requests.filter((r) => r.path === "/api/run" && r.method === "POST")).toEqual([]);
    await page.keyboard.press("Escape");
    expect(pageErrors).toEqual([]);
  });

  test("UI3 #1-#10: focus restore, labels, toast, tabs/landmarks/title, listbox, log/state/sheet errors, contrast, 320px, short dialog, row menu, visibility pause", async () => {
    resetFixtures();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => refresh(true));

    // #4: Side nav wrapped in <nav>, distinct labels, skip link, per-view document.title
    await page.evaluate(() => go("overview"));
    const landmarks = await page.evaluate(() => ({
      sideTag: document.querySelector("#sideNav")?.tagName,
      sideLabel: document.querySelector("#sideNav")?.getAttribute("aria-label"),
      mnavLabel: document.querySelector("#mnav")?.getAttribute("aria-label"),
      hasSkip: Boolean(document.querySelector(".skip-link")),
      ovTitle: document.title,
    }));
    expect(landmarks.sideTag).toBe("NAV");
    expect(Boolean(landmarks.sideLabel)).toBe(true);
    expect(Boolean(landmarks.mnavLabel)).toBe(true);
    expect(landmarks.sideLabel).not.toBe(landmarks.mnavLabel);
    expect(landmarks.hasSkip).toBe(true);
    expect(landmarks.ovTitle).toContain("Overview");

    // #1: Activating filter/tab restores focus by stable data-* attribute
    await page.evaluate(() => go("ops"));
    expect(await page.title()).toContain("career-ops");
    await page.locator('[data-where="india"]').focus();
    await page.locator('[data-where="india"]').click();
    await page.waitForFunction(() => document.querySelector('[data-where="india"]').classList.contains("on"));
    expect(await page.evaluate(() => document.activeElement?.dataset?.where)).toBe("india");

    // #2: Unlabelled inputs now have accessible names
    const labeledCheck = async () => page.evaluate(() => {
      const ids = ["opsQ", "opsAddUrl", "shQ", "trackSearch", "scrapeUrl", "pvName", "pvUrl", "pvCat", "dlgFind", "dlgUrl", "replyBox",
        "shAddCompany", "shAddRole", "shAddDate", "shAddStatus", "shAddRef", "shAddReferrer", "shAddLoc", "shAddCtc", "shAddNext", "shAddJd", "shAddUrl", "shAddNotes"];
      const missing = [];
      for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) continue;
        const ok = Boolean(el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.labels?.length);
        if (!ok) missing.push(id);
      }
      return missing;
    });
    expect(await labeledCheck()).toEqual([]);
    await page.evaluate(() => { ui.sheet.showAdd = true; go("sheet"); });
    expect(await labeledCheck()).toEqual([]);
    await page.evaluate(() => { ui.sheet.showAdd = false; go("apps"); });
    expect(await labeledCheck()).toEqual([]);
    await page.evaluate(() => { PROVIDERS = []; go("providers"); });
    expect(await labeledCheck()).toEqual([]);

    // #4: WAI-ARIA tabs ArrowRight moves active tab AND focus
    await page.evaluate(() => { ui.settingsTab = "all"; go("settings"); });
    await page.locator('[data-settingstab="all"]').focus();
    await page.keyboard.press("ArrowRight");
    expect(await page.evaluate(() => document.activeElement?.dataset?.settingstab)).toBe("agent");
    expect(await page.locator('[data-settingstab="agent"]').getAttribute("aria-selected")).toBe("true");
    expect(await page.locator('[role="tabpanel"]').getAttribute("aria-labelledby")).toBe("settings-tab-agent");

    // #3: Toast is inert & hidden when closed, error persists with Dismiss, #dlgErr is alert
    await page.evaluate(() => hideToast());
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => ({
      inert: document.querySelector("#toast").hasAttribute("inert"),
      visibility: getComputedStyle(document.querySelector("#toast")).visibility,
    }))).toEqual({ inert: true, visibility: "hidden" });
    await page.evaluate(() => toastError("Persistent error test"));
    expect(await page.evaluate(() => ({
      role: document.querySelector("#toast").getAttribute("role"),
      inert: document.querySelector("#toast").hasAttribute("inert"),
      btn: document.querySelector("#toast button")?.textContent,
    }))).toEqual({ role: "alert", inert: false, btn: "Dismiss" });
    await page.locator("#toast button").click();
    expect(await page.evaluate(() => document.querySelector("#toast").hasAttribute("inert"))).toBe(true);

    // #5: Auto-apply picker uses listbox roving tabindex (1 tab stop, ArrowDown moves option focus)
    await page.evaluate(() => go("ops"));
    await page.locator('[data-run="ops-auto-apply"]').click();
    expect(await labeledCheck()).toEqual([]);
    const pickerA11y = await page.evaluate(() => ({
      role: document.querySelector("#dlgList").getAttribute("role"),
      tabStops: document.querySelectorAll('#dlgList [role="option"][tabindex="0"]').length,
      errRole: document.querySelector("#dlgErr").getAttribute("role"),
    }));
    expect(pickerA11y).toEqual({ role: "listbox", tabStops: 1, errRole: "alert" });
    await page.locator('#dlgList [role="option"][tabindex="0"]').focus();
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => document.querySelectorAll("#dlgList .pick")[1] === document.activeElement)).toBe(true);
    await page.keyboard.press("Escape");

    // #6: Failed run log shows explicit error message (never blank)
    logStatus = 404;
    await page.evaluate(() => openDrawer("job-auto-ok"));
    await page.waitForFunction(() => document.querySelector("#feed").textContent.includes("Couldn't load the log"));
    await page.evaluate(() => closeDrawer());
    logStatus = 200;

    // #7: Sheet load failure shows error + Retry; empty matches shows filter message
    sheetStatus = 500;
    await page.evaluate(() => { SHEET = null; sheetError = null; go("sheet"); });
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("Couldn't load Sheet Tracker") && Boolean(document.querySelector('[data-retry="sheet"]')));
    sheetStatus = 200;
    await page.locator('[data-retry="sheet"]').click();
    await page.waitForFunction(() => Boolean(document.querySelector("table.sheet-table")));
    await page.locator("#shQ").fill("definitely-no-matching-row-xyz");
    await page.waitForFunction(() => document.querySelector("#main").textContent.includes("No rows match that filter")); // search renders after a typing pause
    expect(await page.locator("#main").textContent()).toContain("No rows match that filter");
    await page.locator("#shQ").fill("");

    // #9: Actions header present, "Applied" rename & distinct icon vs Auto-apply, contrast >= 4.5:1 in light & dark, upward gap check
    await page.evaluate(() => go("ops"));
    await page.waitForFunction(() => !pipeLoading);
    expect(await page.evaluate(() => [...document.querySelectorAll("th.acts-sticky")].every((th) => th.textContent.trim() === "Actions"))).toBe(true);
    await page.evaluate(() => document.querySelector("details.row-more").scrollIntoView({ block: "center" }));
    await page.locator("details.row-more summary").first().click();
    const menuState = await page.evaluate(() => {
      const parseRgba = (s) => {
        const m = s.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
        if (!m) return [0, 0, 0, 0];
        return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
      };
      const effBg = (el) => {
        let cur = el;
        while (cur) {
          const [r, g, b, a] = parseRgba(getComputedStyle(cur).backgroundColor);
          if (a > 0.05) return [r, g, b];
          cur = cur.parentElement;
        }
        return [255, 255, 255];
      };
      const lum = ([r, g, b]) => {
        const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const ratio = (a, b) => { const la = lum(a), lb = lum(b); return Math.round(((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)) * 100) / 100; };
      const checkTheme = (theme) => {
        document.documentElement.dataset.theme = theme;
        const menu = document.querySelector("details.row-more[open] .row-more-menu");
        // Force settled styles (ignore 0.12s background transition during theme flip)
        const s = document.createElement("style");
        s.textContent = ".row-more-menu, .row-more-menu * { transition: none !important; }";
        document.head.appendChild(s);
        const rows = [...menu.querySelectorAll("button, .menu-note")].map((el) => ({
          text: el.textContent.trim(),
          contrast: ratio(parseRgba(getComputedStyle(el).color), effBg(el)),
        }));
        s.remove();
        return rows;
      };
      const orig = document.documentElement.dataset.theme;
      const light = checkTheme("light");
      const dark = checkTheme("dark");
      if (orig) document.documentElement.dataset.theme = orig; else delete document.documentElement.dataset.theme;
      return {
        appliedText: document.querySelector(".row-more-menu [data-markapplied]")?.textContent?.trim(),
        autoText: document.querySelector(".row-more-menu [data-quick='ops-auto-apply']")?.textContent?.trim(),
        hasSep: Boolean(document.querySelector(".row-more-menu .menu-sep")),
        light,
        dark,
      };
    });
    expect(menuState.appliedText).toBe("Applied");
    expect(menuState.autoText).toContain("Auto-apply");
    expect(menuState.hasSep).toBe(true);
    for (const item of [...menuState.light, ...menuState.dark]) {
      expect(item.contrast).toBeGreaterThanOrEqual(4.5);
    }
    // Check hover contrast on Ask AI in both light and dark
    const hoverRatios = {};
    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        const det = document.querySelector("details.row-more");
        if (!det.open) { det.open = true; positionRowMenu(det); }
      }, theme);
      await page.locator("details.row-more[open] .row-more-menu .btn.ai").hover();
      await page.waitForTimeout(160);
      hoverRatios[theme] = await page.evaluate(() => {
        const el = document.querySelector("details.row-more[open] .row-more-menu .btn.ai");
        if (!el) return 0;
        const parseRgba = (s) => {
          const m = s.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
          return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : [0, 0, 0, 0];
        };
        const lum = ([r, g, b]) => {
          const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const cs = getComputedStyle(el);
        const la = lum(parseRgba(cs.color)), lb = lum(parseRgba(cs.backgroundColor));
        return Math.round(((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)) * 100) / 100;
      });
      expect(hoverRatios[theme]).toBeGreaterThanOrEqual(4.5);
    }
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
    console.log("Menu contrast:", JSON.stringify({ light: menuState.light, dark: menuState.dark, askAiHover: hoverRatios }));

    // Check upward menu opening near bottom of viewport has flush 4px gap (no blank space)
    await page.keyboard.press("Escape");
    // A short list cannot be scrolled far enough, so shrink the window until the last menu is at its bottom edge.
    const menuBottom = await page.evaluate(() => Math.ceil([...document.querySelectorAll("details.row-more > summary")].at(-1).getBoundingClientRect().bottom + scrollY));
    await page.setViewportSize({ width: 1440, height: Math.min(900, menuBottom + 12) });
    await page.evaluate(() => {
      const det = [...document.querySelectorAll("details.row-more")].at(-1);
      det.scrollIntoView({ block: "end" });
      window.scrollBy(0, -10);
      det.open = true;
      positionRowMenu(det);
    });
    const upwardGap = await page.evaluate(() => {
      const det = document.querySelector("details.row-more[open]");
      const sr = det.querySelector("summary").getBoundingClientRect();
      const mr = det.querySelector(".row-more-menu").getBoundingClientRect();
      return { gap: Math.round(sr.top - mr.bottom), topInView: mr.top >= 0, bottomStyle: det.querySelector(".row-more-menu").style.bottom };
    });
    console.log("Upward menu gap:", JSON.stringify(upwardGap));
    expect(upwardGap.gap).toBeGreaterThanOrEqual(3);
    expect(upwardGap.gap).toBeLessThanOrEqual(5);
    expect(upwardGap.topInView).toBe(true);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });

    // #8: Input border contrast >= 3:1 in light and dark, 24px links under 640px, 320px zero overflow, short viewport dialog scroll
    const borderContrast = await page.evaluate(() => {
      const parseRgb = (s) => s.match(/\d+/g).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => {
        const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const ratio = (a, b) => { const la = lum(a), lb = lum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
      const check = () => {
        const el = document.querySelector("#opsAddUrl");
        const cs = getComputedStyle(el);
        return Math.round(ratio(parseRgb(cs.borderTopColor), parseRgb(cs.backgroundColor)) * 100) / 100;
      };
      const orig = document.documentElement.dataset.theme;
      document.documentElement.dataset.theme = "light";
      const light = check();
      document.documentElement.dataset.theme = "dark";
      const dark = check();
      if (orig) document.documentElement.dataset.theme = orig; else delete document.documentElement.dataset.theme;
      return { light, dark };
    });
    expect(borderContrast.light).toBeGreaterThanOrEqual(3);
    expect(borderContrast.dark).toBeGreaterThanOrEqual(3);

    await page.setViewportSize({ width: 320, height: 640 });
    for (const route of ["overview", "ops", "aio", "sheet", "apps", "profile", "settings", "providers", "activity", "usage"]) {
      await page.evaluate((r) => go(r), route);
      await page.waitForTimeout(50);
      const ov = await page.evaluate(() => ({ route: location.hash, sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
      expect(ov.sw).toBeLessThanOrEqual(ov.iw);
    }
    await page.evaluate(() => go("ops"));
    const linkHeight = await page.evaluate(() => document.querySelector(".table-wrap td a")?.getBoundingClientRect().height || 0);
    expect(linkHeight).toBeGreaterThanOrEqual(24);

    await page.setViewportSize({ width: 800, height: 380 });
    await page.locator('[data-run="ops-auto-apply"]').click();
    const dlgScroll = await page.evaluate(() => {
      const dlg = document.querySelector("#dlg");
      const body = dlg.querySelector(".dlg-body");
      const foot = dlg.querySelector(".dlg-foot");
      return {
        dlgBottomInView: dlg.getBoundingClientRect().bottom <= window.innerHeight + 1,
        footBottomInView: foot.getBoundingClientRect().bottom <= window.innerHeight + 1,
        bodyCanScroll: body.scrollHeight >= body.clientHeight && getComputedStyle(body).overflowY === "auto",
      };
    });
    expect(dlgScroll).toEqual({ dlgBottomInView: true, footBottomInView: true, bodyCanScroll: true });
    await page.keyboard.press("Escape");

    // #6: Initial state load 500 shows error card with Retry (not "Loading..." forever)
    stateStatus = 500;
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const p2 = await ctx2.newPage();
    try {
      await p2.goto(`${baseUrl}/#overview`, { waitUntil: "domcontentloaded" });
      await p2.waitForFunction(() => document.querySelector("#main").textContent.includes("Couldn't load dashboard state") && Boolean(document.querySelector("#stateRetryBtn")));
      stateStatus = 200;
      await p2.locator("#stateRetryBtn").click();
      await p2.waitForFunction(() => document.querySelector("#main").textContent.includes("Your job search at a glance"));
    } finally {
      await ctx2.close();
    }

    // #10: Polling pauses when document.hidden
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    });
    const prevStateCalls = requests.filter((r) => r.path === "/api/state").length;
    await page.evaluate(() => {
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(100);
    // Just verify visibilitychange handler didn't fire when hidden; restore hidden
    expect(requests.filter((r) => r.path === "/api/state").length).toBe(prevStateCalls);
    await page.evaluate(() => {
      delete document.hidden;
    });
    expect(pageErrors).toEqual([]);
  }, 15_000);

  test("UI4 #1-#13: Resume menu + 768px Apps, no 460px scrollbox on ops, unknown AI usage, Sheet link CTA/labels, friendly errors, cover JD empty and no AI claim, settings helper/agy badge, activity group/filter, md hr/autolink, why-open persist, dark seg, journey icons", async () => {
    resetFixtures();
    await page.evaluate(() => refresh(true));

    // #1: Applications at 768px has Resume menu, 20-per-page default, zero horizontal overflow
    await page.setViewportSize({ width: 768, height: 900 });
    await page.evaluate(() => go("apps"));
    await page.waitForSelector(".track-table");
    const apps768 = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
      hasResumeMenu: Boolean(document.querySelector(".track-table details.row-more summary")?.textContent?.includes("Resume")),
      pageSize: ui.track.pageSize,
    }));
    expect(apps768.sw).toBeLessThanOrEqual(apps768.iw);
    expect(apps768.hasResumeMenu).toBe(true);
    expect(apps768.pageSize).toBe(20);

    // #2: Ops shortlist & pending tables use page scroll (maxHeight: none)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { ui.opsFilter = ""; ui.opsWhere = "all"; ui.opsFresh = "all"; PIPE = null; go("ops"); });
    await page.waitForFunction(() => Boolean(PIPE) && !pipeLoading && document.querySelectorAll(".table-wrap").length >= 2);
    const opsMaxHeights = await page.evaluate(() => [...document.querySelectorAll(".table-wrap")].map((w) => getComputedStyle(w).maxHeight));
    expect(opsMaxHeights.every((h) => h === "none")).toBe(true);

    // #3: AI usage shows "unknown", "cost known for 0 of 1 sessions", hides empty charts, neutral copy
    await page.evaluate(() => {
      USAGE = { sessions: [{ runId: "job-scan-ok", task: "Find new jobs", source: "dashboard", model: "gemini-2.5-pro", steps: 2, cost: 0, costEstimated: true, startedAt: new Date().toISOString() }] };
      usageAt = Date.now();
      go("usage");
    });
    const usageTxt = await page.locator("#main").textContent();
    expect(usageTxt).toContain("unknown");
    expect(usageTxt).toContain("cost known for 0 of 1 sessions");
    expect(usageTxt).not.toContain("$0.00");
    expect(usageTxt).not.toContain("Claude Code's own records");
    expect(await page.evaluate(() => document.querySelectorAll(".hbars, .meter").length)).toBe(0);

    // #4: Sheet with no URL offers Link Google Sheet as primary; Add Row has visible labels + inline error
    await page.evaluate(() => { SHEET.config.sheetUrl = ""; ui.sheet.form.company = ""; ui.sheet.form.role = ""; ui.sheet.showAdd = true; ui.sheet.addError = ""; go("sheet"); });
    expect(await page.locator("#shLinkBtn").isVisible()).toBe(true);
    expect(await page.locator("#shSyncBtn").evaluate((el) => el.classList.contains("primary"))).toBe(false);
    await page.locator("#shAddSave").click();
    expect(await page.locator("#shAddErr").textContent()).toContain("Enter a Company Name and a Role");
    expect(await page.locator("#shAddCompany").evaluate((el) => el.labels?.length)).toBeGreaterThan(0);
    await page.evaluate(() => { ui.sheet.showAdd = false; ui.sheet.addError = ""; });

    // #5: friendlyError converts raw "Failed to fetch"
    const fe = await page.evaluate(() => friendlyError(new TypeError("Failed to fetch"), "loading pending jobs"));
    expect(fe).not.toContain("Failed to fetch");
    expect(fe).toContain("bun run start");

    // #6: Cover letter does NOT prefill JD from app.notes; Generate draft is .ai with model pill
    await page.evaluate(() => go("apps"));
    await page.locator('[data-coverletter="1"]').click();
    expect(await page.locator("#clJd").inputValue()).toBe("");
    // The server builds this draft from a local template, so it must not look like an AI action.
    expect(await page.locator("#clGenerate").evaluate((el) => el.classList.contains("ai"))).toBe(false);
    expect(await page.locator("#clDlgBody").textContent()).toContain("No AI model is used");
    await page.locator("#clClose").click();

    // #7: Settings hides "agy CLI not found" when provider is claude; env vars as helper text
    await page.evaluate(() => {
      TOOLS_CFG = { agyAvailable: false, config: { agentProvider: "claude", browserEngine: "chrome", lightpandaInstalled: false }, mcpServers: [], plugins: [], skills: [] };
      toolsCfgSynced = TOOLS_CFG;
      ui.toolsProvider = "claude";
      ui.settingsTab = "all";
      go("settings");
    });
    const setTxt = await page.locator("#main").textContent();
    expect(setTxt).not.toContain("agy CLI not found");
    expect(setTxt).toContain("Claude Code active");
    expect(await page.locator("label .help code").first().textContent()).toBe("AGENT_PROVIDER");

    // #8: Activity groups by day, shows target, filters by status
    await page.evaluate(() => go("activity"));
    expect(await page.locator(".fact-group-label").first().textContent()).toContain("Today");
    expect(await page.locator('[data-actfilter="waiting"]').isVisible()).toBe(true);
    await page.locator('[data-actfilter="waiting"]').click();
    expect(await page.locator(".run-item").count()).toBe(1);
    await page.locator('[data-actfilter="all"]').click();

    // #10 & #11: Overview has no "Hover" copy, no "0% closed" noise, journey uses icons instead of step numbers
    stateObj.repos.ops.liveness.byResult = { active: 10, expired: 0 };
    stateObj.repos.ops.scan.runs = [{ at: "2026-12-22T10:30:00Z", added: 5, found: 20 }];
    await page.evaluate(() => refresh(true));
    await page.evaluate(() => go("overview"));
    const ovTxt = await page.locator("#main").textContent();
    expect(ovTxt).not.toContain("Hover any bar");
    expect(ovTxt).not.toContain("0% of checked links");
    expect(ovTxt).toContain("All 10 checked link(s) are still open");
    expect(await page.locator(".col-labels span").last().textContent()).toMatch(/Dec|22/);
    expect((await page.locator(".journey .step .bubble").first().textContent()).trim()).toBe("");

    // #12: md() renders <hr> and links bare URLs without double-wrapping markdown links; "Why this score" stays open across re-render
    const mdHtml = await page.evaluate(() => md("Hello https://example.com/a and [link](https://example.com/b)\n\n---"));
    expect(mdHtml).toContain("<hr>");
    expect(mdHtml).toContain('<a href="https://example.com/a"');
    expect(mdHtml).toContain('<a href="https://example.com/b"');
    expect(mdHtml).not.toContain('<a href="<a');

    await page.evaluate(() => go("aio"));
    await page.locator("details.sl-why summary").first().click();
    await page.evaluate(() => render(true));
    expect(await page.locator("details.sl-why").first().evaluate((d) => d.open)).toBe(true);
    expect(pageErrors).toEqual([]);
  }, 15_000);

  test("UI4 gaps: Apps paging, friendly errors at call sites, journey done state, md edge cases, 44px fields, unchanged poll keeps DOM", async () => {
    resetFixtures();
    trackingObj.applications = Array.from({ length: 25 }, (_, i) => ({ ...trackingObj.applications[0], id: i + 1 }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(async () => { await refresh(true); await loadTracking(); ui.track.limit = 20; ui.appsTab = "sqlite"; go("apps"); });
    expect(await page.locator(".track-table tbody tr").count()).toBe(20);

    const profileErr = await page.evaluate(async () => {
      const real = window.fetch;
      window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
      await loadProfile();
      window.fetch = real;
      const msg = profileError;
      profileError = null;
      return msg;
    });
    expect(profileErr).toContain("loading your profile");
    expect(profileErr).not.toContain("Failed to fetch");

    await page.evaluate(() => go("overview"));
    expect(await page.locator(".journey .step.done").count()).toBe(0);

    const html = await page.evaluate(() => md("`curl https://a.com/x` see https://a.com/p.\n---"));
    expect(html).toContain("<code>curl https://a.com/x</code>");
    expect(html).toContain('href="https://a.com/p"');
    expect(html).toContain("<hr>");

    const bold = await page.evaluate(() => md("**Apply at https://a.com/x**"));
    expect(bold).toContain("<b>Apply at <a ");
    expect(bold).toContain('href="https://a.com/x"');

    const offline = await page.evaluate(async () => {
      const real = window.fetch;
      window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
      const out = [];
      await stop({ jobId: "x" });
      out.push(document.querySelector("#toast").textContent);
      await document.querySelector("#dFinish").onclick();
      out.push(document.querySelector("#toast").textContent);
      await openReport("r.md", "Report");
      out.push(document.querySelector("#feed").textContent);
      window.fetch = async () => new Response("no", { status: 500 });
      await openReport("r.md", "Report");
      out.push(document.querySelector("#feed").textContent);
      window.fetch = real;
      closeDrawer();
      hideToast();
      return out;
    });
    expect(offline[0]).toContain("stopping the run");
    expect(offline[1]).toContain("finishing the conversation");
    expect(offline[2]).toContain("loading this report");
    expect(offline[3]).toContain("HTTP 500");
    expect(offline[3]).not.toContain("This report is empty");

    const same = await page.evaluate(async () => {
      const node = document.querySelector("#main > *");
      await refresh();
      return node === document.querySelector("#main > *");
    });
    expect(same).toBe(true);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => go("ops"));
    for (const id of ["#opsQ", "#opsAddUrl"]) {
      expect((await page.locator(id).boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    expect(pageErrors).toEqual([]);
  }, 15_000);

  // ---------- UI round 3, wave 1 ----------
  async function freshPage(hash = "overview", width = 1440, height = 900) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => { localStorage.removeItem("cc-opsWhere"); localStorage.removeItem("cc-opsFresh"); });
    await page.goto("about:blank");
    await page.goto(`${baseUrl}/#${hash}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(STATE && SHEET && TRACKING && ACTIONS.length));
    await page.evaluate(() => render(true));
    if (hash === "ops") await page.waitForFunction(() => Boolean(PIPE && !pipeLoading));
    requests = [];
  }
  const runPosts = () => requests.filter((r) => r.path === "/api/run").length;
  const dlgOpen = () => page.evaluate(() => document.querySelector("#dlg").open);

  test("UI3W1 A1 (P0): holding Enter or Space on any opener never submits the dialog", async () => {
    resetFixtures();
    stateObj.jobs = []; // a live fill run would make the card open its log instead of the dialog
    const openers = [
      ["ops", '[data-quick="ops-fill-form"]'],
      ["ops", '#opsPending [data-quick="ops-fill-form"]', "#opsPending tbody tr:first-child details.row-more > summary"],
      ["ops", '[data-quick="ops-eval-url-ai"]'],
      ["ops", ".action[data-run='ops-fill-form']"],
      ["aio", '[data-quick="aio-fill-form"]'],
    ];
    for (const [view, sel, menu] of openers) {
      for (const key of ["Enter", " "]) {
        await freshPage(view);
        if (menu) await page.locator(menu).click();
        await page.locator(sel).first().focus();
        await page.keyboard.down(key);
        for (let i = 0; i < 4; i++) await page.keyboard.down(key); // auto-repeat
        await page.keyboard.up(key); // Space on a plain button opens on release
        await page.waitForTimeout(150);
        expect(`${view} ${sel} [${key}] open=${await dlgOpen()} runs=${runPosts()}`).toBe(`${view} ${sel} [${key}] open=true runs=0`);
      }
    }
    // Outside dialogs a held key presses a button once, even though focus is restored after each rebuild.
    await freshPage("ops");
    await page.locator("[data-opsmore]").focus();
    await page.keyboard.down("Enter");
    await page.waitForFunction(() => PIPE?.items.length === 120 && !pipeLoading);
    for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(await page.evaluate(() => ui.opsLimit)).toBe(120);
    // A deliberate new press on Start still works, once.
    await freshPage("ops");
    await page.locator('[data-quick="ops-fill-form"]').first().focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(runPosts()).toBe(0);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    expect(runPosts()).toBe(1);
  }, 60_000);

  test("UI3W1 A2/A3/A21: focus survives background and in-view rebuilds, and the run log scrolls by keyboard", async () => {
    resetFixtures();
    const rebuild = () => page.evaluate(() => { STATE.jobs[0].costUsd = Math.random(); render(); });
    const marked = () => page.evaluate(() => {
      const a = document.activeElement;
      return a && a !== document.body ? [a.tagName, a.getAttribute("href"), a.getAttribute("aria-label"), a.dataset.open || "", a.closest("tr")?.querySelector("a[href]")?.getAttribute("href") || ""].join("|") : "BODY";
    });
    for (const [view, sel] of [
      ["ops", "#opsPending tbody tr:nth-child(3) details.row-more > summary"],
      ["ops", "#opsPending tbody tr:nth-child(3) a"],
      ["overview", ".meter > div"],
      ["overview", ".hbar >> nth=2"],
      ["activity", ".run-item[data-open] >> nth=1"],
    ]) {
      await freshPage(view);
      await page.locator(sel).first().focus();
      const before = await marked();
      await rebuild();
      expect([sel, await marked()]).toEqual([sel, before]);
    }
    // Drawer return focus after the opener was replaced, then keyboard scrolling of the log.
    await freshPage("activity");
    await page.locator(".run-item[data-open] >> nth=1").focus();
    const opener = await marked();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => $("#feed").textContent.trim() && !$("#feed").textContent.includes("Loading run log"));
    await rebuild();
    await page.evaluate(() => { $("#feed").innerHTML = Array.from({ length: 200 }, (_, i) => `<div class="msg out">line ${i}</div>`).join(""); $("#feed").scrollTop = 0; });
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement.id)).toBe("feed");
    await page.keyboard.press("PageDown");
    await page.waitForFunction(() => $("#feed").scrollTop > 0);
    await page.keyboard.press("Escape");
    expect(await marked()).toBe(opener);

    await freshPage("sheet");
    const act = () => page.evaluate(() => ({ ...document.activeElement.dataset }));
    await page.locator('[data-shedit="2"]').focus();
    await page.keyboard.press("Enter");
    expect((await act()).shd).toBe("company");
    await page.locator('[data-shcancel="2"]').focus();
    await page.keyboard.press("Enter");
    expect((await act()).shedit).toBe("2");
    await page.keyboard.press("Enter");
    await page.locator('[data-shd="notes"]').fill("changed");
    await page.locator('[data-shsave="2"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.dataset?.shedit === "2");

    await freshPage("ops");
    await page.locator('[data-opsmore]').focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement === document.querySelector("#opsPending tbody tr:nth-child(61) a"));

    await freshPage("overview");
    await page.locator('#main [data-nav="ops"]').first().focus().catch(async () => page.locator('#main [data-duefollow]').focus());
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => document.activeElement.id)).toBe("main");
  }, 60_000);

  test("UI3W1 A4/A5/A6/A8: toast is reachable and shown over dialogs; sticky bar and forced colors keep focus visible", async () => {
    resetFixtures();
    await freshPage("ops");
    await page.locator("#opsPending tbody tr:nth-child(2) a").focus();
    await page.evaluate(() => toast("Skipped Acme", { label: "Undo", run: () => { window.__undone = true; } }));
    await page.keyboard.press("Alt+t");
    expect(await page.evaluate(() => document.activeElement.textContent)).toBe("Undo");
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => [window.__undone, document.activeElement.getAttribute("href")])).toEqual([true, "https://jobs.example.com/role-2"]);

    await page.locator("#opsPending details.row-more > summary").first().click();
    await page.locator("#opsPending [data-quick='ops-fill-form']").first().click();
    await page.evaluate(() => toastError("Error over a dialog"));
    const over = await page.evaluate(() => {
      const t = $("#toast"), r = t.getBoundingClientRect();
      return { inDlg: t.parentElement.id, hit: t.contains(document.elementFromPoint(r.left + 8, r.top + r.height / 2)) };
    });
    expect(over).toEqual({ inDlg: "dlg", hit: true });
    await page.keyboard.press("Alt+t");
    await page.keyboard.press("Enter"); // Dismiss
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => $("#toast").parentElement === document.body);

    await freshPage("ops", 390, 844);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingTop)).toBe("69px");
    await page.emulateMedia({ forcedColors: "active" });
    for (const sel of ["#opsQ", "#opsAddUrl"]) {
      await page.locator(sel).focus();
      expect(await page.evaluate((q) => getComputedStyle(q === "#opsQ" ? $(q).closest(".search") : $(q)).outlineStyle, sel)).toBe("solid");
    }
    await page.emulateMedia({ forcedColors: "none" });
  }, 60_000);

  test("UI3W1 ux A1: the clicked job is named and selected, with the picker behind Change job", async () => {
    resetFixtures();
    const dup = { fit: 70, company: "Company 1", role: pendingAll[0].role, reason: "dup", location: "Bengaluru, India", region: "india", url: "https://other.example.com/same-role" };
    stateObj.opsShortlist.items.push(dup);
    await freshPage("ops");
    for (const url of ["https://jobs.example.com/shortlist-1", dup.url]) {
      await page.locator(`[data-quick="ops-fill-form"][data-url="${url}"]`).click();
      const got = await page.evaluate(() => ({ summary: $("#dlgJobSummary").textContent, on: $("#dlgList .pick.on")?.dataset.pick, open: $(".dlg-change").open, start: $("#dlgGo").disabled }));
      expect(got.summary).toContain(url === dup.url ? "Company 1" : "ShortlistLabs");
      expect([got.on, got.open, got.start]).toEqual([url, false, false]);
      await page.keyboard.press("Escape");
    }
  });

  test("UI3W1 ux T1: due follow-ups surface on Overview, the tile filters, and due rows sort first", async () => {
    resetFixtures();
    sheetRows.reverse(); // the due row is now second
    await freshPage("overview");
    expect(await page.locator(".next-card .headline").textContent()).toBe("1 follow-up due");
    await page.locator(".next-card [data-duefollow]").click();
    expect(await page.evaluate(() => [page, ui.sheet.status, document.querySelectorAll("table.sheet-table tbody tr").length])).toEqual(["sheet", "due", 1]);
    await page.locator('[data-shfilter="all"]').click();
    expect(await page.locator("table.sheet-table tbody tr").first().getAttribute("data-rowid")).toBe("1");
    await page.locator("button.stat-btn").click();
    expect(await page.evaluate(() => ui.sheet.status)).toBe("due");
  });

  test("UI3W1 V1/V4/PM1/PM2: compact paged sheet on phones; pinned Company, kept scroll and one search rebuild on wider screens", async () => {
    resetFixtures();
    sheetRows = Array.from({ length: 50 }, (_, i) => ({ ...sheetRows[1], id: i + 1, company: `Co ${i + 1}`, referrer: "" }));
    await freshPage("sheet", 390, 844);
    const rows = () => page.locator("table.sheet-table tbody tr").count();
    expect(await rows()).toBe(20);
    const visible = () => page.evaluate(() => [...document.querySelector("table.sheet-table tbody tr").querySelectorAll("td")].filter((td) => td.offsetParent).map((td) => td.dataset.label));
    expect(await visible()).toEqual(["Company", "Role", "Applied", "Status", "Alert", "Actions"]);
    await page.locator('[data-shopen="1"]').click();
    const open = await visible();
    expect(open).toContain("Notes");
    expect(open).not.toContain("Referrer"); // empty fields stay hidden
    await page.locator('[data-shmore]').click();
    expect(await rows()).toBe(40);
    expect(await page.evaluate(() => document.activeElement.dataset.shopen)).toBe("21");

    await freshPage("sheet", 1024, 768);
    expect(await rows()).toBe(50);
    await page.evaluate(() => { const w = $(".sheet-wrap"); w.scrollLeft = 600; w.scrollTop = 200; render(true); });
    expect(await page.evaluate(() => [$(".sheet-wrap").scrollLeft, $(".sheet-wrap").scrollTop])).toEqual([600, 200]);
    expect(await page.evaluate(() => Math.round(document.querySelector("table.sheet-table tbody td").getBoundingClientRect().left - $(".sheet-wrap").getBoundingClientRect().left))).toBeLessThanOrEqual(1);
    await page.evaluate(() => { window.__builds = 0; new MutationObserver(() => window.__builds++).observe($("#main"), { childList: true }); });
    await page.locator("#shQ").pressSequentially("Co 1", { delay: 20 });
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => [window.__builds, document.activeElement.id, document.activeElement.value])).toEqual([1, "shQ", "Co 1"]);
    expect(pageErrors).toEqual([]);
  }, 30_000);

  test("UI3W1 A2/A3/A5/A8 edges: no jump to another row, menu and dialog focus return, profile, usage, chart, cover dialog, forced colors", async () => {
    resetFixtures();
    const active = () => page.evaluate(() => { const a = document.activeElement; return [a.tagName, a.id, a.className].join("|"); });
    // The focused row vanishes: focus must not move to another job's button.
    await freshPage("ops");
    await page.locator("#opsPending tbody tr:nth-child(3) [data-quick='ops-eval-url-ai']").focus();
    await page.evaluate(() => { PIPE.items.splice(2, 1); STATE.jobs[0].costUsd = 1; render(); });
    expect(await active()).toStartWith("MAIN|main|");
    // More menu, Auto-apply: held Space never ticks the confirm box, and Escape returns to the row's More button.
    await freshPage("ops");
    const more = page.locator("#opsPending tbody tr:nth-child(3) details.row-more > summary");
    await more.click();
    await page.locator("#opsPending tbody tr:nth-child(3) [data-quick='ops-auto-apply']").focus();
    await page.keyboard.down(" ");
    for (let i = 0; i < 3; i++) await page.keyboard.down(" ");
    await page.keyboard.up(" ");
    await page.waitForFunction(() => $("#dlg").open);
    expect(await page.locator("#dlgConfirm").isChecked()).toBe(false);
    expect(runPosts()).toBe(0);
    // A failed start reports inside the still-open dialog.
    autoApplyResponse = { status: 409, body: { error: "Already applied to this job" } };
    await page.locator("#dlgConfirm").check();
    await page.locator("#dlgGo").click();
    await page.waitForFunction(() => $("#toast").textContent.includes("Already applied"));
    expect(await page.evaluate(() => $("#toast").parentElement.id)).toBe("dlg");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    expect(await more.evaluate((el) => el === document.activeElement)).toBe(true);

    // Cover letter dialog: toast is inside it; forced colors outline on its select and textarea.
    await freshPage("apps");
    await page.locator("[data-coverletter]").first().click();
    await page.evaluate(() => toast("Saved"));
    expect(await page.evaluate(() => $("#toast").parentElement.id)).toBe("clDlg");
    await page.emulateMedia({ forcedColors: "active" });
    for (const sel of ["#clTone", "#clJd"]) {
      await page.locator(sel).focus();
      expect(await page.locator(sel).evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
    }
    await page.emulateMedia({ forcedColors: "none" });
    await page.keyboard.press("Escape");

    for (const [view, sel] of [["overview", ".col >> nth=1"], ["aio", "details.sl-why > summary >> nth=0"]]) {
      await freshPage(view);
      await page.locator(sel).focus();
      const before = await page.evaluate(() => document.activeElement.outerHTML.slice(0, 80));
      await page.evaluate(() => { STATE.jobs[0].costUsd = 2; render(); });
      expect(await page.evaluate(() => document.activeElement.outerHTML.slice(0, 80))).toBe(before);
    }

    await freshPage("profile");
    await page.evaluate(() => { PROFILE.facts = [{ id: "f1", type: "skill", title: "Go" }]; ui.pf.view = "all"; ui.pf.profileTab = "facts"; render(true); });
    const edit = page.locator('[data-pfedit="f1"]').first();
    expect(await edit.isVisible()).toBe(true);
    await edit.focus();
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => document.activeElement.dataset.pf)).toBeTruthy();

    await freshPage("usage");
    await page.waitForFunction(() => Boolean(document.querySelector("[data-usagerefresh]")));
    await page.locator("[data-usagerefresh]").first().focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => Boolean(USAGE) && "usagerefresh" in document.activeElement.dataset);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  // ---------- UI round 3, wave 2 ----------
  const posts = (p) => requests.filter((r) => r.path === p);

  test("UI3W2 rows, ops order, anchors, filters and Back", async () => {
    resetFixtures();
    stateObj.repos.ops.scan.lastAt = new Date(Date.now() - 3 * 86400_000).toISOString();
    sheetRows = [];
    await freshPage("overview");
    expect(await page.locator('.next-card [data-run="ops-scan"]').count()).toBe(1);
    await page.locator('.next-card [data-nav="ops"]').click();
    await page.waitForFunction(() => Boolean(PIPE) && !pipeLoading);
    expect(await page.evaluate(() => Math.round($("#opsShortlistH").getBoundingClientRect().top))).toBeLessThan(120);
    const got = await page.evaluate(() => {
      const row = document.querySelector("#opsPending tbody tr");
      return {
        visible: [...row.querySelectorAll(".acts-group > button, .acts-group > details > summary")].map((b) => b.textContent.trim()),
        menu: row.querySelector(".row-more-menu button").dataset.quick,
        filled: document.querySelectorAll("#main .acts-group > .btn.primary, #main .acts-group > .btn.ai").length,
        order: !!($("#opsShortlistH").compareDocumentPosition($(".ops-stats")) & Node.DOCUMENT_POSITION_FOLLOWING),
      };
    });
    expect(got).toEqual({ visible: ["Review", "Skip", "More"], menu: "ops-fill-form", filled: 0, order: true });
    await page.locator('[data-jump="opsPendingH"]').click();
    expect(await page.evaluate(() => document.activeElement.id)).toBe("opsPendingH");

    await page.locator('[data-where="remote"]').click();
    await page.waitForFunction(() => $("#resultStatus").textContent === "80 pending jobs match");
    await page.reload();
    await page.waitForFunction(() => Boolean(PIPE) && !pipeLoading);
    expect(await page.evaluate(() => ui.opsWhere)).toBe("remote");

    await page.evaluate(() => { go("apps"); go("usage"); });
    await page.goBack();
    await page.waitForFunction(() => page === "apps" && document.title.startsWith("Applications"));
    await page.goBack();
    await page.waitForFunction(() => page === "ops");
    await page.goForward();
    await page.waitForFunction(() => page === "apps");
    expect(pageErrors).toEqual([]);
  }, 30_000);

  test("UI3W2 add forms: Enter submits once, both fields required, errors tied to the field", async () => {
    resetFixtures();
    await freshPage("sheet");
    await page.locator("#shToggleAdd").click();
    await page.locator("#shAddCompany").fill("Acme");
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => [document.activeElement.id, document.activeElement.getAttribute("aria-invalid"), document.activeElement.getAttribute("aria-describedby"), $("#shAddErr").textContent])).toEqual(["shAddRole", "true", "shAddErr", "Enter a Role before saving."]);
    expect(posts("/api/sheet/update")).toHaveLength(0);
    await page.keyboard.type("Engineer");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !document.querySelector("#shAddForm"));
    expect(posts("/api/sheet/update")).toHaveLength(1);

    await freshPage("apps");
    await page.locator("#trackToggleAdd").click();
    await page.locator("#trackRole").fill("Engineer");
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => [document.activeElement.id, $("#trackAddErr").textContent])).toEqual(["trackCompany", "Enter a company before saving."]);
    await page.locator("#trackCancelAdd").click();
    expect(posts("/api/tracking/app")).toHaveLength(0);
  }, 30_000);

  test("UI3W2 sheet editing: Enter saves, Escape cancels, a status change can be undone", async () => {
    resetFixtures();
    await freshPage("sheet");
    await page.locator('[data-shedit="2"]').focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(await page.evaluate(() => [ui.sheet.editId, document.querySelector('[data-shd="nextStepDate"]').type])).toEqual([2, "date"]);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => ui.sheet.editId)).toBe(null);
    await page.locator('[data-shedit="1"]').click();
    // A saved free-text reminder stays visible in a text field.
    expect(await page.locator('[data-shd="nextStepDate"]').inputValue()).toBe("2026-12-28 recruiter screen follow-up");
    await page.locator('[data-shd="notes"]').fill("by keyboard");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.dataset?.shedit === "1");
    expect(posts("/api/sheet/update").map((r) => r.body.notes)).toEqual(["by keyboard"]);

    sheetRows[0].dateApplied = "";
    await page.evaluate(() => loadSheet());
    await page.locator('[data-shstatus="1"]').selectOption("rejected");
    await page.locator("#toast button", { hasText: "Undo" }).click();
    await page.waitForFunction(() => $("#toast").textContent.startsWith("Status back to"));
    expect(posts("/api/sheet/update").at(-1).body).toEqual({ id: 1, status: "applied", clearDateApplied: true });
  }, 30_000);

  test("UI3W2 dialog preselects nothing; drawer, meter and tooltip are announced and dismissable", async () => {
    resetFixtures();
    stateObj.jobs = [];
    await freshPage("ops");
    await page.locator('.action[data-run="ops-fill-form"]').click();
    expect(await page.evaluate(() => [$("#dlgUrl").value, $("#dlgGo").disabled, document.activeElement.id, document.querySelectorAll("#dlgList .pick.on").length])).toEqual(["", true, "dlgFind", 0]);
    await page.keyboard.press("Enter"); // picks the first match, starts nothing
    expect(await page.evaluate(() => [$("#dlg").open, $("#dlgGo").disabled])).toEqual([true, false]);
    expect(runPosts()).toBe(0);
    await page.keyboard.press("Escape");

    await freshPage("overview");
    const seg = page.locator(".meter > div").first();
    expect(await seg.getAttribute("aria-label")).toContain("Still open");
    await seg.focus();
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => $("#tip").style.opacity)).toBe("0");
    await page.evaluate(() => { STATE.repos.ops.liveness.byResult.active = 30; render(); });
    expect(await page.evaluate(() => document.activeElement.getAttribute("role"))).toBe("img");

    await page.evaluate(() => { STATE.jobs.push({ id: "w", repo: "ops", status: "waiting", kind: "claude", label: "Fill", startedAt: Date.now() }); openDrawer("w"); });
    expect(await page.locator("#dSay").textContent()).toBe("Waiting for your reply");
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).toBe("hidden");
    await page.keyboard.press("Escape");
    expect(pageErrors).toEqual([]);
  }, 30_000);

  test("UI3W2 layout: no sideways scroll at 320, labelled stacked cells, sheet focus clears the header, Active filter", async () => {
    resetFixtures();
    stateObj.repos.ops.scan.runs = Array.from({ length: 8 }, (_, i) => ({ at: new Date(Date.now() - i * 86400_000).toISOString(), added: i, found: 100 }));
    await freshPage("overview", 320, 640);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await freshPage("ops", 390, 844);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector("#opsPending td[data-label=Posted]"), "::before").content)).toContain("Posted");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    for (const w of [1440, 1024, 768]) {
      await freshPage("ops", w, 900);
      expect([w, await page.evaluate(() => [...document.querySelectorAll(".table-wrap")].filter((t) => t.querySelector(".acts-group") && t.scrollWidth > t.clientWidth + 1).length)]).toEqual([w, 0]);
    }
    await freshPage("apps");
    expect(await page.evaluate(() => [ui.track.status, document.querySelector('[data-trackfilter="active"]').getAttribute("aria-pressed"), document.querySelectorAll(".mono-path").length])).toEqual(["active", "true", 0]);
  }, 30_000);

  test("UI3W2 mark applied offers Undo and a follow-up date; application status changes can be undone", async () => {
    resetFixtures();
    await freshPage("ops");
    await page.evaluate(() => markApplied({ url: "https://jobs.example.com/apply/2", company: "Beta Systems", role: "Backend Engineer" }));
    expect(await page.locator("#toast button").allTextContents()).toEqual(["Undo", "Set follow-up date"]);
    await page.locator("#toast button", { hasText: "Set follow-up date" }).click();
    await page.waitForFunction(() => document.activeElement?.dataset?.shd === "nextStepDate");
    const want = await page.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 7); return d.toLocaleDateString("en-CA"); });
    expect(await page.evaluate(() => [ui.sheet.editId, document.activeElement.value, ui.sheet.dirty])).toEqual([2, want, { nextStepDate: want }]);
    expect(posts("/api/sheet/update")).toHaveLength(0); // nothing is written until Save

    await freshPage("apps");
    await page.locator("[data-trackstatus]").first().selectOption("rejected");
    await page.locator("#toast button", { hasText: "Undo" }).click();
    await page.waitForFunction(() => $("#toast").textContent.startsWith("Status back to"));
    expect(posts("/api/sheet/update").at(-1).body.status).toBe("applied");
    expect(pageErrors).toEqual([]);
  }, 30_000);

  test("UI3W2 follow-up from the run drawer, search announcements, and Sheet Undo keeps the date", async () => {
    resetFixtures();
    await freshPage("ops");
    await page.locator("#opsQ").fill("Company 1");
    await page.waitForFunction(() => / pending jobs match$/.test($("#resultStatus").textContent));

    await freshPage("apps");
    await page.evaluate(() => { ui.appsTab = "all"; render(true); });
    await page.locator('[data-appsshow="all"]').click();
    await page.waitForFunction(() => $("#resultStatus").textContent.endsWith("tool tracker rows shown"));

    stateObj.jobs = [{ id: "d1", repo: "ops", actionId: "ops-fill-form", status: "ok", kind: "claude", label: "Fill", input: "https://jobs.example.com/new-one", startedAt: Date.now() }];
    await freshPage("overview");
    await page.evaluate(() => openDrawer("d1"));
    await page.locator("#dMarkApplied").click();
    await page.locator("#toast button", { hasText: "Set follow-up date" }).waitFor();
    sheetRows.push({ ...sheetRows[1], id: 9, url: "https://jobs.example.com/new-one", nextStepDate: "" }); // appears only on a later load
    await page.locator("#toast button", { hasText: "Set follow-up date" }).click();
    await page.waitForFunction(() => document.activeElement?.dataset?.shd === "nextStepDate");
    expect(await page.evaluate(() => [ui.sheet.editId, $("#drawer").classList.contains("open")])).toEqual([9, false]);

    await freshPage("sheet");
    await page.locator('[data-shstatus="1"]').selectOption("rejected");
    await page.locator("#toast button", { hasText: "Undo" }).click();
    await page.waitForFunction(() => $("#toast").textContent.startsWith("Status back to"));
    expect(posts("/api/sheet/update").at(-1).body).toEqual({ id: 1, status: "applied", dateApplied: "2026-12-10" });
    expect(pageErrors).toEqual([]);
  }, 40_000);

  test("UI3W3 triage keys work inside a pending row only, ignore auto-repeat, and Tab closes a More menu", async () => {
    resetFixtures();
    stateObj.jobs = [];
    await freshPage("ops");
    const where = () => page.evaluate(() => document.activeElement.closest("tr")?.sectionRowIndex ?? null);
    await page.locator("#opsPending tbody tr a").first().focus();
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    expect(await where()).toBe(1);
    await page.keyboard.down("s");
    await page.keyboard.down("s");
    await page.keyboard.down("s");
    await page.keyboard.up("s");
    await page.waitForFunction(() => $("#toast").textContent.startsWith("Skipped"));
    expect(posts("/api/skip")).toHaveLength(1);
    // The row is gone and the next one has focus, even though the list answers after the state.
    const focusedIs = (n) => page.waitForFunction((n) => { const rows = document.querySelectorAll("#opsPending tbody tr"); return !pipeLoading && PIPE && rows[n] && document.activeElement === rows[n].querySelector("a[href]"); }, n, { timeout: 4000 });
    await focusedIs(1);
    const slow = async (r) => { await new Promise((done) => setTimeout(done, 500)); await r.continue(); };
    await page.route("**/api/pipeline*", slow);
    await page.keyboard.press("s");
    await page.waitForFunction(() => (STATE.skipped || []).length === 2);
    await focusedIs(1);
    await page.keyboard.press("j");
    expect(await where()).toBe(2);
    await page.unroute("**/api/pipeline*", slow);
    await page.locator("#opsPending tbody tr a").first().focus();
    await page.keyboard.press("r");
    expect(await page.evaluate(() => [$("#dlg").open, $("#dlgFind")?.value || ""])).toEqual([true, ""]);
    await page.keyboard.press("Escape");
    // Outside a row the letters are just letters.
    await page.locator("#opsQ").focus();
    await page.keyboard.type("jksr");
    await page.locator("[data-jump]").first().focus();
    await page.keyboard.press("s");
    expect(posts("/api/skip")).toHaveLength(2);
    expect(runPosts()).toBe(0);

    await freshPage("ops");
    const menu = page.locator("#opsPending tbody tr:first-child details.row-more");
    await menu.locator("summary").click();
    await menu.locator(".row-more-menu button").last().focus();
    await page.keyboard.press("Tab");
    expect(await menu.getAttribute("open")).toBe(null);
    expect(pageErrors).toEqual([]);
  }, 30_000);

  test("UI3W3 bars open the matching list; labels, chips and tracked marks", async () => {
    resetFixtures();
    await freshPage("overview");
    await page.locator('[data-barwhere="remote"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => page === "ops" && $("#resultStatus") && PIPE && !pipeLoading && ui.opsWhere === "remote");
    expect(await page.evaluate(() => [PIPE.items.every((i) => i.region === "remote"), document.activeElement.id])).toEqual([true, "opsPendingH"]);
    const names = await page.evaluate(() => [...document.querySelectorAll("#opsPending tbody tr:first-child .acts-group > button")].map((b) => [b.textContent.trim(), b.getAttribute("aria-label")]));
    for (const [text, name] of names) expect(name.startsWith(`${text} `)).toBe(true);
    expect(await page.evaluate(() => [quickReplies({ lastAi: "What is your notice period?" }).length, quickReplies({ lastAi: "Do you need a visa?" }).slice(0, 2), quickReplies({ lastAi: "Should I draft the answer?" })[0]]))
      .toEqual([1, ["Yes", "No"], "Yes, go ahead"]);
    expect(await page.evaluate(() => [sourceLabel("career-ops-manual"), sourceLabel("manual"), sourceLabel("greenhouse")])).toEqual(["career-ops", "Added by you", "greenhouse"]);
    await page.evaluate(() => { TRACKING.applications.push({ url: STATE.opsShortlist.items[0].url, status: "pending" }); render(true); });
    expect(await page.locator("#opsShortlistH + span + .card tbody tr:first-child .tag.stopped, #main tbody tr:first-child td .tag.stopped").first().textContent()).toBeTruthy();
    expect(pageErrors).toEqual([]);
  }, 30_000);

  test("UI3W3 phones keep filter rows on one scrolling line; touch fields are 16px and targets 24px", async () => {
    resetFixtures();
    await freshPage("apps", 390, 844);
    const row = await page.evaluate(() => { const r = $(".toolbar .pill-row"); r.scrollLeft = 120; render(true); const n = $(".toolbar .pill-row"); return [n.scrollLeft, new Set([...n.children].map((c) => c.offsetTop)).size]; });
    expect(row).toEqual([120, 1]);
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const touch = await ctx.newPage();
    await touch.route("**/*", (r) => r.request().method() === "GET" ? r.continue() : r.abort());
    for (const view of ["sheet", "apps", "profile", "providers"]) {
      await touch.goto(`${baseUrl}/#${view}`);
      await touch.reload();
      await touch.waitForFunction(() => Boolean(STATE && SHEET && TRACKING));
      await touch.waitForTimeout(200);
      expect([view, await touch.evaluate(() => [...document.querySelectorAll("#main input:not([type=checkbox], [type=radio]), #main select, #main textarea")].filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16).length)]).toEqual([view, 0]);
      expect([view, await touch.evaluate(() => document.documentElement.scrollWidth)]).toEqual([view, 390]);
    }
    await ctx.close();
    const small = () => [...document.querySelectorAll("#main .btn:not(.icon-btn), #main button.hbar, #main label:has(> input[type=checkbox]), dialog[open] .dlg-foot .btn")].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 43.5).map((e) => e.outerHTML.slice(0, 80));
    stateObj.jobs = [];
    for (const [w, opts] of [[390, {}], [768, { hasTouch: true, isMobile: true }]]) {
      const sized = await browser.newContext({ viewport: { width: w, height: 900 }, ...opts });
      const p = await sized.newPage();
      await p.route("**/*", (r) => r.request().method() === "GET" ? r.continue() : r.abort());
      for (const view of ["overview", "providers", "profile", "settings", "ops"]) {
        await p.goto(`${baseUrl}/#${view}`);
        await p.reload();
        await p.waitForFunction(() => Boolean(STATE && SHEET && TRACKING));
        await p.waitForTimeout(200);
        if (view === "ops") await p.locator('.action[data-run="ops-fill-form"]').click();
        expect([w, view, await p.evaluate(small)]).toEqual([w, view, []]);
      }
      await sized.close();
    }
    for (const view of ["ops", "sheet", "settings", "providers", "overview"]) {
      await freshPage(view);
      expect([view, await page.evaluate(() => [...document.querySelectorAll("#main :is(button, summary, label:has(> input[type=checkbox]))")].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 24).map((e) => e.outerHTML.slice(0, 80)))]).toEqual([view, []]);
    }
  }, 60_000);
});
