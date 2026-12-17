// AI usage per task, from Claude Code's own session files (~/.claude/projects/<repo path>/*.jsonl).
// Read-only and local. Dollar figures are estimates at API list prices; on a subscription they show
// which tasks use the most of your limit, not a bill.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// $ per token. Cache writes are taken at 1.25× input (5-minute cache).
const PRICES = [
  [/opus-5-5|opus-5\b|opus/i, { in: 4, cw: 5, cr: 0.2, out: 20 }],
  [/sonnet/i, { in: 2, cw: 2.5, cr: 0.2, out: 10 }],
  [/haiku/i, { in: 1, cw: 1.25, cr: 0.1, out: 5 }],
];
const priceOf = (model) => (PRICES.find(([re]) => re.test(model || "")) || PRICES[0])[1];
const projectDir = (repoDir) => path.join(os.homedir(), ".claude", "projects", repoDir.replace(/[^A-Za-z0-9]/g, "-"));

const cache = new Map(); // file → { key, value }

function firstPrompt(lines) {
  for (const l of lines) {
    let m; try { m = JSON.parse(l); } catch { continue; }
    if (m.type !== "user" || m.isSidechain) continue;
    const c = m.message?.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) { const t = c.find((x) => x.type === "text"); if (t) return t.text; }
  }
  return "";
}

export function taskOf(prompt) {
  const txt = String(prompt || "");
  if (/aio-fill-form/.test(txt)) return "Fill form (ai-job-search)";
  if (/You are an expert CV writer/.test(txt)) return "Best CV (ai-job-search)";
  const cmd = (txt.match(/<command-name>\/?([\w-]+)<\/command-name>/) || [])[1];
  const args = ((txt.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1] || "").trim();
  const wrappedCmd = (txt.match(/(?:^|\n)Task:\s*(\/[\w-]+[^\n]*)/) || [])[1]
    || (txt.match(/(?:^|\n)(\/(?:career-ops|scrape|job-scraper|rank|apply|upskill|setup|interview)\b[^\n]*)/) || [])[1];
  const raw = cmd ? `/${cmd} ${args}` : (wrappedCmd || txt).trim();
  const m = raw.match(/^\/([\w-]+)\s*(\S*)/);
  if (!m) return "Other chat";
  const [, c, a] = m;
  if (c === "career-ops") {
    if (/^https?:/.test(a)) return "Review one job (career-ops)";
    if (a === "apply") return "Fill form (career-ops)";
    if (a === "pipeline") return "Review job list (career-ops)";
    if (a === "scan") return "Scan + summary (career-ops)";
    return `career-ops ${a || "menu"}`;
  }
  return { scrape: "Find jobs (ai-job-search)", "job-scraper": "Find jobs (ai-job-search)", rank: "Rank jobs (ai-job-search)",
    apply: "CV & letter (ai-job-search)", upskill: "Upskill (ai-job-search)", setup: "Setup (ai-job-search)", interview: "Interview prep (ai-job-search)" }[c] || `/${c}`;
}

function sessionUsage(file) {
  const st = fs.statSync(file);
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.value;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  // Subagent transcripts live next to the session, in a folder named after it.
  const subDir = file.replace(/\.jsonl$/, "");
  const extra = [];
  const walk = (d) => { try { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name)) : f.name.endsWith(".jsonl") && extra.push(path.join(d, f.name)); } catch {} };
  walk(subDir);
  const seen = new Set();
  const u = { in: 0, cw: 0, cr: 0, out: 0 };
  let cost = 0, steps = 0, first = null, last = null, model = null;
  for (const l of [...lines, ...extra.flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean))]) {
    let m; try { m = JSON.parse(l); } catch { continue; }
    if (m.timestamp) { first = first && first < m.timestamp ? first : m.timestamp; last = last && last > m.timestamp ? last : m.timestamp; }
    if (m.type !== "assistant") continue;
    const id = m.message?.id;
    if (!id || seen.has(id)) continue; // streamed chunks repeat one message's usage
    seen.add(id);
    const us = m.message.usage || {};
    const p = priceOf(m.message.model);
    if (!/synthetic/.test(m.message.model || "")) model = model || m.message.model;
    const add = { in: us.input_tokens || 0, cw: us.cache_creation_input_tokens || 0, cr: us.cache_read_input_tokens || 0, out: us.output_tokens || 0 };
    for (const k in add) u[k] += add[k];
    cost += (add.in * p.in + add.cw * p.cw + add.cr * p.cr + add.out * p.out) / 1e6;
    steps++;
  }
  const value = steps ? { sessionId: path.basename(file, ".jsonl"), task: taskOf(firstPrompt(lines)), steps, tokens: u, cost, model, startedAt: first, endedAt: last } : null;
  cache.set(file, { key, value });
  return value;
}

export function usageReport(repos, dashboardRuns) {
  const bySession = new Map(dashboardRuns.filter((r) => r.sessionId).map((r) => [r.sessionId, r]));
  const sessions = [];
  for (const [key, repo] of Object.entries(repos)) {
    const dir = projectDir(repo.dir);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f)); } catch {}
    for (const f of files) {
      let s; try { s = sessionUsage(f); } catch { continue; }
      if (!s) continue;
      const run = bySession.get(s.sessionId);
      sessions.push({ ...s, repo: key, source: run ? "dashboard" : "terminal", runId: run?.id || null, label: run ? `${run.label}${run.input ? " · " + run.input.replace(/^https?:\/\/(www\.)?/, "").slice(0, 40) : ""}` : null,
        task: run ? taskOfLabel(run) || s.task : s.task });
    }
  }
  // Dashboard runs without a Claude JSONL transcript (e.g. AGENT_PROVIDER=agy, CV builds, fast-filter)
  // still need to show up in AI usage, using their recorded cost.
  const seenSessionIds = new Set(sessions.map((s) => s.sessionId));
  const isoOf = (v) => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  for (const run of dashboardRuns) {
    if (!run || run.kind === "cmd") continue;
    if (run.sessionId && seenSessionIds.has(run.sessionId)) continue;
    const sessionId = run.sessionId || run.id;
    if (!sessionId || seenSessionIds.has(sessionId)) continue;
    seenSessionIds.add(sessionId);
    sessions.push({
      sessionId,
      task: taskOfLabel(run) || run.label || "AI task",
      label: run.label || null,
      repo: run.repo || "ops",
      source: "dashboard",
      runId: run.id,
      model: run.model || "agy",
      steps: 1,
      tokens: { in: 0, cw: 0, cr: 0, out: 0 },
      cost: typeof run.costUsd === "number" ? run.costUsd : 0,
      costEstimated: run.costUsd == null,
      startedAt: isoOf(run.startedAt),
      endedAt: isoOf(run.endedAt),
    });
  }
  sessions.sort((a, b) => {
    if (!a.startedAt && !b.startedAt) return 0;
    if (!a.startedAt) return 1;
    if (!b.startedAt) return -1;
    return String(b.startedAt).localeCompare(String(a.startedAt));
  });
  return sessions;
}

const LABEL_TASK = {
  "ops-eval-url-ai": "Review one job (career-ops)", "ops-fill-form": "Fill form (career-ops)", "ops-pipeline-ai": "Review job list (career-ops)",
  "ops-scan-ai": "Scan + summary (career-ops)", "aio-scrape-ai": "Find jobs (ai-job-search)", "aio-rank-ai": "Rank jobs (ai-job-search)",
  "aio-apply-ai": "CV & letter (ai-job-search)", "aio-best-cv": "Best CV (ai-job-search)", "aio-fill-form": "Fill form (ai-job-search)", "aio-upskill-ai": "Upskill (ai-job-search)",
};
const taskOfLabel = (run) => LABEL_TASK[run.actionId];
