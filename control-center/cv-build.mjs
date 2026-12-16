// Cheap "best CV" build: the dashboard gathers every input (including the uploaded Base Resume and
// profile facts), the agent writes the CV in a single reply, and the dashboard compiles and checks
// the PDF itself (via LaTeX if installed, or Playwright Chromium HTML-to-PDF if LaTeX is absent).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { readOptional } from "../lib/utils.mjs";

const read = readOptional;
const noComments = (t) => t.replace(/<!--(?!\s*\/?job-search-control:)[\s\S]*?-->\n?/g, "");
const isPlaceholder = (s) => !s || /\[YOUR_|example\.com|^\+1-555/i.test(s.trim());

function sections(md, { from, drop } = {}) {
  const parts = md.split(/\n(?=## )/);
  let keep = from ? parts.slice(parts.findIndex((p) => from.test(p.split("\n")[0]))) : parts;
  if (drop) keep = keep.filter((p) => !drop.test(p.split("\n")[0]));
  return keep.join("\n").trim();
}

export function findLatexCompiler() {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const bin of ["lualatex", "xelatex", "pdflatex"]) {
    for (const d of dirs) {
      for (const ext of exts) {
        try {
          const full = path.join(d, bin + ext);
          if (fs.existsSync(full) && fs.statSync(full).isFile()) return bin;
        } catch {}
      }
    }
  }
  return null;
}

function readFactsSummary(rootDir) {
  const raw = read(path.join(rootDir, "control-center", "profile", "facts.json"));
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed) ? parsed : parsed?.facts;
    if (!Array.isArray(arr) || !arr.length) return "";
    return arr.map((f) => `- [${f.type}] ${f.title || ""}${f.employer ? ` @ ${f.employer}` : ""}${f.detail ? `: ${f.detail}` : ""}`).join("\n");
  } catch { return ""; }
}

export function gatherInputs(aioDir) {
  const rootDir = path.dirname(aioDir);
  const skill = path.join(aioDir, ".claude", "skills", "job-application-assistant");
  const claudeMd = read(path.join(aioDir, "CLAUDE.md")) || "";
  const start = claudeMd.indexOf("## Candidate Profile");
  const end = claudeMd.indexOf("\n## ", start + 5);
  const template = read(path.join(aioDir, "cv", "main_example.tex")) || "";
  const baseResume = (read(path.join(rootDir, "local-data", "base-resume", "base-resume.txt")) || "").trim();
  const cvMd = (read(path.join(rootDir, "career-ops", "cv.md")) || "").trim();
  const profile = noComments(read(path.join(skill, "01-candidate-profile.md")) || "");
  const claudeProfile = start >= 0 ? noComments(claudeMd.slice(start, end > 0 ? end : undefined)) : "";
  const factsText = readFactsSummary(rootDir);

  const tplEmail = (template.match(/\\email\{([^}]+)\}/) || [])[1] || null;
  const tplPhone = (template.match(/\\phone(?:\[[^\]]*\])?\{([^}]+)\}/) || [])[1] || null;
  const srcText = `${baseResume}\n${cvMd}\n${profile}\n${claudeProfile}`;
  const foundEmail = !isPlaceholder(tplEmail) ? tplEmail : ((srcText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) || [])[0] || null);
  const foundPhone = !isPlaceholder(tplPhone) ? tplPhone : ((srcText.match(/(?:\+?\d[\d\s().-]{7,}\d)/) || [])[0]?.trim() || null);

  const compiler = findLatexCompiler();
  const mode = compiler ? "latex" : "html";
  const hasCandidateData = Boolean(
    baseResume.length > 80
    || (cvMd.length > 80 && !/\[YOUR_NAME\]/i.test(cvMd))
    || (claudeProfile.length > 80 && !/\[YOUR_NAME\]/i.test(claudeProfile))
  );

  return {
    mode,
    compiler,
    hasCandidateData,
    profile,
    claudeProfile,
    baseResume,
    cvMd,
    factsText,
    rules: sections(read(path.join(skill, "05-cv-templates.md")) || "", { from: /^## Document Structure/, drop: /^## Compile-and-Inspect/ }),
    style: sections(read(path.join(skill, "03-writing-style.md")) || "", { drop: /Cover Letter|Multi-language/ }),
    template,
    current: read(path.join(aioDir, "cv", mode === "latex" ? "main_best.tex" : "main_best.html")),
    email: foundEmail,
    phone: foundPhone,
  };
}

export function systemPrompt(mode = "latex") {
  if (mode === "html") {
    return [
      "You are an expert CV writer producing clean, ATS-friendly 2-page HTML/CSS resumes for headless Chromium PDF rendering.",
      "Reply with exactly one ```html code block containing a complete self-contained HTML document (<!DOCTYPE html>...</html>), then at most three short lines saying what is on the CV or what you changed.",
      "Use only facts from the sources you are given; never invent, round up or embellish, and never output template placeholders like [YOUR_NAME].",
    ].join(" ");
  }
  return [
    "You are an expert CV writer working in LaTeX (moderncv, banking style).",
    "Reply with exactly one ```latex code block containing the complete .tex file, then at most three short lines saying what is on the CV or what you changed.",
    "Use only facts from the sources you are given; never invent, round up or embellish.",
  ].join(" ");
}

export const SYSTEM = systemPrompt("latex");

export function firstMessage(inp) {
  const isHtml = inp.mode === "html";
  const task = inp.current
    ? "Update CURRENT BEST CV so it reflects the profile and base resume as they are now (new skills, achievements, certifications, projects). Keep what still works; change only what the sources now support differently."
    : isHtml
      ? "Write the candidate's best general-purpose 2-page CV as a clean, ATS-friendly self-contained HTML/CSS document."
      : "Write the candidate's best general-purpose CV, starting from the TEMPLATE's LaTeX preamble and structure.";

  const formatReqs = isHtml
    ? `Hard requirements:
- Exactly 2 US Letter pages when printed to PDF via Chromium (@page { size: letter; margin: 0.42in 0.48in; }), with page 2 at least half full (do not leave page 2 sparse, and do not spill onto page 3).
- Single-column layout, clean sans-serif typography (system-ui, Arial, sans-serif), dark ink (#171717) on white, subtle 1px section dividers, no multi-column tables that break ATS reading order.
- Include the candidate's real name, email${inp.email ? ` (${inp.email})` : ""}, phone${inp.phone ? ` (${inp.phone})` : ""}, links, work experience, projects, skills, and education from the sources below.
- Dates must use ASCII hyphens (2024-2025, not en-dashes).
- Zero template placeholders ([YOUR_...], [COMPANY], etc.).`
    : `Hard requirements: exactly 2 pages when compiled with ${inp.compiler || "lualatex"}, using both well — page 2 at least half full (two pages of strong content beat one and a half; restore relevant projects, freelance work or achievement detail from the sources rather than leaving it empty); escape every % and & in text; brace any \\item whose text starts with [; dates as ASCII ranges (2024-2025, not an en-dash); keep real \\email and \\phone (never placeholders); mention Claude Code by name if AI tooling comes up; follow the rules below.`;

  return `${task}

Goal: the strongest general 2-page CV for the candidate's target roles — not tailored to one posting. Lead with the strongest quantified achievements, put the most in-demand skills first, cut weaker or repeated points. Prefer real details from UPLOADED BASE RESUME, CONFIRMED PROFILE FACTS, and CAREER-OPS CV over unpopulated template placeholders.

${formatReqs}

${inp.baseResume ? `=== UPLOADED BASE RESUME ===\n${inp.baseResume}\n` : ""}
${inp.cvMd && inp.cvMd !== inp.baseResume ? `=== CAREER-OPS CV (career-ops/cv.md) ===\n${inp.cvMd}\n` : ""}
${inp.factsText ? `=== CONFIRMED PROFILE FACTS ===\n${inp.factsText}\n` : ""}
=== CANDIDATE PROFILE (01-candidate-profile.md) ===
${inp.profile}

=== PROFILE SUMMARY (CLAUDE.md) ===
${inp.claudeProfile}

=== CV RULES (05-cv-templates.md) ===
${inp.rules}

=== WRITING STYLE (03-writing-style.md) ===
${inp.style}
${!isHtml ? `\n=== TEMPLATE / MASTER CV (cv/main_example.tex) ===\n${inp.template}` : ""}
${inp.current ? `\n=== CURRENT BEST CV ===\n${inp.current}` : ""}`;
}

export function extractLatex(text) {
  const blocks = [...String(text).matchAll(/```(?:latex|tex)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const tex = blocks.reverse().find((b) => b.includes("\\documentclass") && b.includes("\\end{document}"));
  return tex ? tex.trimEnd() + "\n" : null;
}

export function extractHtml(text) {
  const blocks = [...String(text).matchAll(/```(?:html|htm)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const html = blocks.reverse().find((b) => /<html[\s>]|<!doctype\s+html/i.test(b) && /<\/html>/i.test(b));
  return html ? html.trimEnd() + "\n" : null;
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

async function renderHtmlToPdf(aioDir, html, pdfPath) {
  const pwPath = path.join(path.dirname(aioDir), "career-ops", "node_modules", "playwright", "index.mjs");
  const { chromium } = await import(pwPath);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "load" });
    await page.pdf({
      path: pdfPath,
      format: "Letter",
      printBackground: true,
      margin: { top: "0.42in", right: "0.48in", bottom: "0.42in", left: "0.48in" },
    });
  } finally {
    await browser.close();
  }
}

let buildSeq = 0;

// Compiles into a separate PID-unique job name so a failed or concurrent build never replaces the last good PDF.
export async function compileAndCheck(aioDir, source, { email, phone, mode = "latex", compiler = null }) {
  const cv = path.join(aioDir, "cv");
  fs.mkdirSync(cv, { recursive: true });
  const stem = `main_best.build.${process.pid}.${++buildSeq}`;
  const srcExt = mode === "html" ? "html" : "tex";
  const cleanBuildFiles = () => {
    for (const ext of ["tex", "html", "pdf", "log", "aux", "out"]) fs.rmSync(path.join(cv, `${stem}.${ext}`), { force: true });
  };
  fs.writeFileSync(path.join(cv, `${stem}.${srcExt}`), source);

  if (mode === "html") {
    try {
      await renderHtmlToPdf(aioDir, source, path.join(cv, `${stem}.pdf`));
    } catch (e) {
      cleanBuildFiles();
      return { ok: false, stage: "toolchain", problem: `HTML-to-PDF rendering failed: ${e?.message || e}` };
    }
  } else {
    const bin = compiler || findLatexCompiler();
    if (!bin) {
      cleanBuildFiles();
      return { ok: false, stage: "toolchain", problem: "No LaTeX compiler (lualatex, xelatex, pdflatex) found on PATH." };
    }
    const c = await run(bin, ["-interaction=nonstopmode", "-halt-on-error", `${stem}.tex`], cv, 180000);
    const log = read(path.join(cv, `${stem}.log`)) || c.out;
    const pages = +((log.match(/Output written on .*?\((\d+) pages?/) || [])[1] || 0);
    if (!pages) {
      const errs = log.split("\n").map((l, i, a) => (l.startsWith("!") ? a.slice(i, i + 4).join("\n") : null)).filter(Boolean).slice(0, 3).join("\n---\n");
      cleanBuildFiles();
      return { ok: false, stage: "compile", problem: `LaTeX did not compile:\n${errs || log.slice(-1500)}` };
    }
  }

  // Free page count + fill check via pdftotext / pdfinfo / verify_pdf.py.
  const pageText = async (pg) => {
    const r = await run("pdftotext", ["-layout", "-f", String(pg), "-l", String(pg), `${stem}.pdf`, "-"], cv, 30000);
    if (r.code !== 0) return { ok: false, out: r.out, problem: `pdftotext failed (exit ${r.code}): ${r.out.trim().slice(0, 300)}` };
    return { ok: true, lines: r.out.split("\n").filter((l) => l.trim()).length };
  };
  const [t1, t2, t3] = [await pageText(1), await pageText(2), await pageText(3)];
  if (!t1.ok) {
    cleanBuildFiles();
    return { ok: false, stage: "pdftotext", problem: t1.problem };
  }
  const actualPages = t3.ok && t3.lines > 0 ? "3+" : (t2.ok && t2.lines > 0 ? 2 : 1);
  if (actualPages !== 2) {
    cleanBuildFiles();
    return { ok: false, stage: "pages", pages: actualPages, problem: `The PDF has ${actualPages} page(s); it must be exactly 2. ${actualPages === "3+" ? "Tighten spacing or cut weaker bullets so it fits cleanly on 2 pages." : "Add back relevant content or adjust spacing so page 2 is used properly."}` };
  }
  const [p1, p2] = [t1.lines, t2.lines];
  if (p1 && p2 < p1 * 0.5) {
    cleanBuildFiles();
    return { ok: false, stage: "fill", pages: 2, problem: `Page 2 is only about ${Math.round((p2 / p1) * 100)}% as full as page 1 (${p2} vs ${p1} text lines). Use the space: add back relevant content from the sources (more achievement detail, remaining projects) so page 2 is at least half full — while staying at exactly 2 pages.` };
  }
  const args = ["tools/verify_pdf.py", `cv/${stem}.pdf`, "--pages", "2", "--ascii-dates"];
  if (email) args.push("--contains", email);
  if (phone) args.push("--contains", phone);
  const v = await run("python3", args, aioDir, 60000);
  if (v.code !== 0) {
    cleanBuildFiles();
    return { ok: false, stage: "ats", pages: 2, problem: `The ATS text check failed:\n${v.out.trim().slice(0, 1500)}` };
  }

  for (const ext of [srcExt, "pdf"]) {
    const cur = path.join(cv, `main_best.${ext}`);
    if (fs.existsSync(cur)) fs.copyFileSync(cur, path.join(cv, `main_best.prev.${ext}`));
    fs.renameSync(path.join(cv, `${stem}.${ext}`), cur);
  }
  if (fs.existsSync(path.join(cv, `${stem}.log`))) fs.renameSync(path.join(cv, `${stem}.log`), path.join(cv, "main_best.log"));
  for (const ext of ["aux", "out"]) fs.rmSync(path.join(cv, `${stem}.${ext}`), { force: true });
  return { ok: true, pages: 2, fill: Math.round((p2 / p1) * 100), check: v.out.trim() };
}
