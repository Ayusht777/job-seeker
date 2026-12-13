// Cheap "best CV" build: the dashboard gathers every input, Claude writes the LaTeX in a single reply
// (no tools, short system prompt, no connectors), and the dashboard compiles and checks the PDF itself.
// Only if a free check fails does Claude get one short follow-up with the error.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
const noComments = (t) => t.replace(/<!--(?!\s*\/?job-search-control:)[\s\S]*?-->\n?/g, "");

// Keep only the `## ` sections of a markdown file whose titles match / don't match.
function sections(md, { from, drop } = {}) {
  const parts = md.split(/\n(?=## )/);
  let keep = from ? parts.slice(parts.findIndex((p) => from.test(p.split("\n")[0]))) : parts;
  if (drop) keep = keep.filter((p) => !drop.test(p.split("\n")[0]));
  return keep.join("\n").trim();
}

export function gatherInputs(aioDir) {
  const skill = path.join(aioDir, ".claude", "skills", "job-application-assistant");
  const claudeMd = read(path.join(aioDir, "CLAUDE.md")) || "";
  const start = claudeMd.indexOf("## Candidate Profile");
  const end = claudeMd.indexOf("\n## ", start + 5);
  const template = read(path.join(aioDir, "cv", "main_example.tex")) || "";
  return {
    profile: noComments(read(path.join(skill, "01-candidate-profile.md")) || ""),
    claudeProfile: start >= 0 ? noComments(claudeMd.slice(start, end > 0 ? end : undefined)) : "",
    // CV rules minus install/compile notes — the dashboard compiles.
    rules: sections(read(path.join(skill, "05-cv-templates.md")) || "", { from: /^## Document Structure/, drop: /^## Compile-and-Inspect/ }),
    // Writing style minus the cover-letter and multi-language parts.
    style: sections(read(path.join(skill, "03-writing-style.md")) || "", { drop: /Cover Letter|Multi-language/ }),
    template,
    current: read(path.join(aioDir, "cv", "main_best.tex")),
    email: (template.match(/\\email\{([^}]+)\}/) || [])[1] || null,
    phone: (template.match(/\\phone(?:\[[^\]]*\])?\{([^}]+)\}/) || [])[1] || null,
  };
}

export const SYSTEM = [
  "You are an expert CV writer working in LaTeX (moderncv, banking style).",
  "Reply with exactly one ```latex code block containing the complete .tex file, then at most three short lines saying what is on the CV or what you changed.",
  "Use only facts from the sources you are given; never invent, round up or embellish.",
].join(" ");

export function firstMessage(inp) {
  const task = inp.current
    ? "Update CURRENT BEST CV so it reflects the profile as it is now (new skills, achievements, certifications, projects). Keep what still works; change only what the profile now supports differently."
    : "Write the candidate's best general-purpose CV, starting from the TEMPLATE's LaTeX preamble and structure.";
  return `${task}

Goal: the strongest general 2-page CV for the candidate's target roles in the profile — not tailored to one posting. Lead with the strongest quantified achievements, put the most in-demand skills first, cut weaker or repeated points. Text in <!-- job-search-control --> sections of the profile was confirmed by the candidate. If sources disagree, prefer the candidate profile.

Hard requirements: exactly 2 pages when compiled with lualatex, using both well — page 2 at least half full (two pages of strong content beat one and a half; restore relevant projects, freelance work or achievement detail from the sources rather than leaving it empty); escape every % and & in text; brace any \\item whose text starts with [; dates as ASCII ranges (2024-2025, not an en-dash); keep \\email and \\phone exactly as in the template; mention Claude Code by name if AI tooling comes up; follow the rules below.

=== CANDIDATE PROFILE (01-candidate-profile.md) ===
${inp.profile}

=== PROFILE SUMMARY (CLAUDE.md) ===
${inp.claudeProfile}

=== CV RULES (05-cv-templates.md) ===
${inp.rules}

=== WRITING STYLE (03-writing-style.md) ===
${inp.style}

=== TEMPLATE / MASTER CV (cv/main_example.tex) ===
${inp.template}
${inp.current ? `\n=== CURRENT BEST CV (cv/main_best.tex) ===\n${inp.current}` : ""}`;
}

export function extractLatex(text) {
  const blocks = [...String(text).matchAll(/```(?:latex|tex)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const tex = blocks.reverse().find((b) => b.includes("\\documentclass") && b.includes("\\end{document}"));
  return tex ? tex.trimEnd() + "\n" : null;
}

const run = (cmd, args, cwd, timeoutMs) => new Promise((resolve) => {
  const p = spawn(cmd, args, { cwd, env: { ...process.env } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
  p.on("close", (code) => { clearTimeout(t); resolve({ code, out }); });
  p.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out: String(e.message) }); });
});

let buildSeq = 0;

// Compiles into a separate PID-unique job name so a failed or concurrent build never replaces the last good PDF.
export async function compileAndCheck(aioDir, tex, { email, phone }) {
  const cv = path.join(aioDir, "cv");
  const stem = `main_best.build.${process.pid}.${++buildSeq}`;
  const cleanBuildFiles = () => {
    for (const ext of ["tex", "pdf", "log", "aux", "out"]) fs.rmSync(path.join(cv, `${stem}.${ext}`), { force: true });
  };
  fs.writeFileSync(path.join(cv, `${stem}.tex`), tex);
  const c = await run("lualatex", ["-interaction=nonstopmode", "-halt-on-error", `${stem}.tex`], cv, 180000);
  const log = read(path.join(cv, `${stem}.log`)) || c.out;
  const pages = +((log.match(/Output written on .*?\((\d+) pages?/) || [])[1] || 0);
  if (!pages) {
    const errs = log.split("\n").map((l, i, a) => (l.startsWith("!") ? a.slice(i, i + 4).join("\n") : null)).filter(Boolean).slice(0, 3).join("\n---\n");
    cleanBuildFiles();
    return { ok: false, stage: "compile", problem: `LaTeX did not compile:\n${errs || log.slice(-1500)}` };
  }
  if (pages !== 2) {
    cleanBuildFiles();
    return { ok: false, stage: "pages", pages, problem: `The PDF has ${pages} page(s); it must be exactly 2. ${pages > 2 ? "Cut the weakest content as the rules describe." : "Add back relevant content so page 2 is used properly."}` };
  }
  // Free fill check: page 2 should carry at least half as many text lines as page 1.
  const pageText = async (pg) => {
    const r = await run("pdftotext", ["-layout", "-f", String(pg), "-l", String(pg), `${stem}.pdf`, "-"], cv, 30000);
    if (r.code !== 0) return { ok: false, problem: `pdftotext failed (exit ${r.code}): ${r.out.trim().slice(0, 300)}` };
    return { ok: true, lines: r.out.split("\n").filter((l) => l.trim()).length };
  };
  const [t1, t2] = [await pageText(1), await pageText(2)];
  if (!t1.ok || !t2.ok) {
    cleanBuildFiles();
    return { ok: false, stage: "pdftotext", pages, problem: t1.ok ? t2.problem : t1.problem };
  }
  const [p1, p2] = [t1.lines, t2.lines];
  if (p1 && p2 < p1 * 0.5) {
    cleanBuildFiles();
    return { ok: false, stage: "fill", pages, problem: `Page 2 is only about ${Math.round((p2 / p1) * 100)}% as full as page 1 (${p2} vs ${p1} text lines). Use the space: add back relevant content from the sources (more achievement detail, remaining projects, freelance work) so page 2 is at least half full — while staying at exactly 2 pages.` };
  }
  const args = ["tools/verify_pdf.py", `cv/${stem}.pdf`, "--pages", "2", "--ascii-dates"];
  if (email) args.push("--contains", email);
  if (phone) args.push("--contains", phone);
  const v = await run("python3", args, aioDir, 60000);
  if (v.code !== 0) {
    cleanBuildFiles();
    return { ok: false, stage: "ats", pages, problem: `The ATS text check failed:\n${v.out.trim().slice(0, 1500)}` };
  }
  // Promote the build to main_best.*, keeping the previous version as main_best.prev.*.
  for (const ext of ["tex", "pdf"]) {
    const cur = path.join(cv, `main_best.${ext}`);
    if (fs.existsSync(cur)) fs.copyFileSync(cur, path.join(cv, `main_best.prev.${ext}`));
    fs.renameSync(path.join(cv, `${stem}.${ext}`), cur);
  }
  if (fs.existsSync(path.join(cv, `${stem}.log`))) fs.renameSync(path.join(cv, `${stem}.log`), path.join(cv, "main_best.log"));
  for (const ext of ["aux", "out"]) fs.rmSync(path.join(cv, `${stem}.${ext}`), { force: true });
  return { ok: true, pages, fill: Math.round((p2 / p1) * 100), check: v.out.trim() };
}
