// Profile sync: facts you add in the dashboard, written into both tools' profile files.
//
// Rules this module keeps:
// - Your existing profile text is never edited or removed. The dashboard writes only inside its own
//   marked blocks (<!-- job-search-control:KEY --> … <!-- /job-search-control:KEY -->), and rewrites
//   only those blocks on each sync.
// - Each file is backed up before it is changed.
// - A section the dashboard had to create (e.g. "## Certifications" where none existed) lives inside
//   the block, so removing the last fact removes the section cleanly.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { atomicWrite, readOptional } from "../lib/utils.mjs";

const TAG = "job-search-control";
const TYPES = ["skill", "project", "certification", "experience", "other"];

export function createProfileStore({ dir, repos }) {
  const STORE = path.join(dir, "facts.json");
  const BACKUPS = path.join(dir, "backups");
  fs.mkdirSync(BACKUPS, { recursive: true });

  const FILES = {
    opsCv: { tool: "career-ops", label: "CV (cv.md)", path: path.join(repos.ops.dir, "cv.md") },
    opsProfile: { tool: "career-ops", label: "Profile notes (modes/_profile.md)", path: path.join(repos.ops.dir, "modes", "_profile.md") },
    aioProfile: { tool: "ai-job-search", label: "Candidate profile (01-candidate-profile.md)", path: path.join(repos.aio.dir, ".claude", "skills", "job-application-assistant", "01-candidate-profile.md") },
    aioClaude: { tool: "ai-job-search", label: "Project profile (CLAUDE.md)", path: path.join(repos.aio.dir, "CLAUDE.md") },
  };

  const read = readOptional;
  const load = () => { try { const d = JSON.parse(read(STORE)); return Array.isArray(d?.facts) ? d.facts : []; } catch { return []; } };
  const save = (facts) => {
    atomicWrite(STORE, JSON.stringify({ facts }, null, 2));
  };

  // ---------- markdown section helpers ----------
  const headingLevel = (line) => (line.match(/^(#{1,6})\s/) || [])[1]?.length || 0;
  // A dashboard block that starts with its own heading (a section it created) also ends the section
  // before it — otherwise the next block would be inserted inside it.
  const opensSection = (lines, j, lvl) => {
    if (!new RegExp(`^<!-- ${TAG}:[\\w-]+ -->$`).test(lines[j].trim())) return false;
    const k = lines.findIndex((l, x) => x > j && l.trim() !== "");
    return k > 0 && headingLevel(lines[k]) > 0 && headingLevel(lines[k]) <= lvl;
  };
  const plainHeading = (line) => String(line || "").replace(/\[([^\]\n]*)\]\{[^}\n]*\}/g, "$1").replace(/\*\*/g, "").replace(/__(?!\s)(.+?)(?<!\s)__/g, "$1");
  // [start, end) of the section whose heading matches `re`; end is the next heading at the same or higher level.
  function findSection(lines, re, { within } = {}) {
    let from = 0, to = lines.length;
    if (within) { const w = findSection(lines, within); if (!w) return null; [from, to] = w; }
    for (let i = from; i < to; i++) {
      const lvl = headingLevel(lines[i]);
      if (lvl && re.test(plainHeading(lines[i]))) {
        let j = i + 1;
        while (j < to && !(headingLevel(lines[j]) && headingLevel(lines[j]) <= lvl) && !opensSection(lines, j, lvl)) j++;
        return [i, j];
      }
    }
    return null;
  }
  // Remove an existing block (markers included) and return the index where it was.
  function stripBlock(lines, key) {
    const s = lines.findIndex((l) => l.trim() === `<!-- ${TAG}:${key} -->`);
    if (s < 0) return -1;
    let e = lines.findIndex((l, i) => i > s && l.trim() === `<!-- /${TAG}:${key} -->`);
    if (e < 0) e = s; // a half block: drop just the opening marker
    lines.splice(s, e - s + 1);
    if (lines[s - 1] === "" && lines[s] === "") lines.splice(s, 1);
    return s;
  }
  function insertAt(lines, idx, block) {
    // Keep one blank line between the block and whatever precedes/follows it.
    while (idx > 0 && lines[idx - 1] === "") idx--;
    const chunk = ["", ...block, ""];
    if (lines[idx] === "") chunk.pop();
    lines.splice(idx, 0, ...chunk);
  }
  // place: { section, within?, create?: { heading, before?: RegExp } }
  function writeBlock(text, key, body, place) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const wasAt = stripBlock(lines, key);
    if (!body.length) return lines.join("\n");
    const wrap = (inner) => [`<!-- ${TAG}:${key} -->`, ...inner, `<!-- /${TAG}:${key} -->`];
    const sec = place.section && findSection(lines, place.section, { within: place.within });
    if (sec) { insertAt(lines, sec[1], wrap(body)); return lines.join("\n"); }
    if (!place.create) {
      // Section is gone: keep the block where it was, or at the end.
      insertAt(lines, wasAt >= 0 ? wasAt : lines.length, wrap(body));
      return lines.join("\n");
    }
    const created = wrap([place.create.heading, "", ...body]);
    const before = place.create.before && findSection(lines, place.create.before, { within: place.within });
    if (before) { insertAt(lines, before[0], created); return lines.join("\n"); }
    const withinSec = place.within && findSection(lines, place.within);
    if (withinSec) { insertAt(lines, withinSec[1], created); return lines.join("\n"); }
    const fallbackBefore = place.create.fallbackBefore && findSection(lines, place.create.fallbackBefore);
    const at = fallbackBefore ? fallbackBefore[0] : (wasAt >= 0 ? wasAt : lines.length);
    if (place.create.fallbackHeading) {
      const parts = place.create.fallbackHeading.split(/\n\s*\n/);
      const sectionHeading = parts.shift();
      const inner = [...parts, ...(parts.length ? [""] : []), ...body];
      insertAt(lines, at, [sectionHeading, "", ...wrap(inner)]);
      return lines.join("\n");
    }
    insertAt(lines, at, created);
    return lines.join("\n");
  }

  // ---------- what each fact looks like in each file ----------
  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const slug = (s) => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "x";
  const dateBit = (f) => (clean(f.date) ? ` (${clean(f.date)})` : "");
  const sentence = (t) => (t && !/[.!?]$/.test(t) ? `${t}.` : t);
  const toolsBit = (f) => (clean(f.tools) ? ` Tools: ${clean(f.tools)}` : "");

  const EXP_SECTION_RE = /^##\s+(?:(?:Work|Professional|Career|Employment)\s+)?Experience\b/i;
  function extractEmployerFromHeading(line) {
    const raw = clean(plainHeading(line).replace(/^###\s+/, ""));
    if (!raw) return "";
    const stripDateTail = (s) => clean(s.replace(/\s*\([^)]*(?:\d{4}|present|current)[^)]*\)\s*$/i, ""));
    if (/\s+\|\s+/.test(raw)) return stripDateTail(raw.split(/\s+\|\s+/)[1] || raw.split(/\s+\|\s+/)[0]);
    if (/\s+(?:---|--|—|–)\s+/.test(raw)) return stripDateTail(raw.split(/\s+(?:---|--|—|–)\s+/)[0]);
    if (/\s+-\s+/.test(raw)) return stripDateTail(raw.split(/\s+-\s+/)[1] || raw.split(/\s+-\s+/)[0]);
    return stripDateTail(raw);
  }
  function employersFromCv() {
    const cv = read(FILES.opsCv.path) || "";
    const lines = cv.replace(/\r\n/g, "\n").split("\n");
    const sec = findSection(lines, EXP_SECTION_RE);
    if (!sec) return [];
    return lines.slice(sec[0] + 1, sec[1]).filter((l) => /^###\s/.test(l)).map(extractEmployerFromHeading).filter(Boolean);
  }

  // Returns [{ file, key, body, place }] for the current set of facts.
  function plan(facts) {
    const by = (t) => facts.filter((f) => f.type === t);
    const out = [];
    const skills = by("skill");
    const skillNames = skills.map((f) => clean(f.title)).filter(Boolean);
    // Skills
    out.push({ file: "opsCv", key: "skills", place: { section: /^##\s+(?:Technical\s+)?Skills/i, create: { heading: "## Skills" } },
      body: skillNames.length ? [`- **Additional:** ${skillNames.join(", ")}`] : [] });
    out.push({ file: "aioProfile", key: "skills", place: { section: /^##\s+Technical Skills/i, create: { heading: "## Technical Skills", before: /^##\s+(Publications|Awards|References)/i } },
      body: skills.length ? ["### Added in Job Search Control", ...skills.map((f) => `- ${clean(f.title)}${clean(f.detail) ? ` — ${clean(f.detail)}` : ""}`)] : [] });
    out.push({ file: "aioClaude", key: "skills", place: { section: /^###\s+Technical Skills/i, within: /^##\s+Candidate Profile/i },
      body: skillNames.length ? [`- **Additional:** ${skillNames.join(", ")}`] : [] });
    // Projects
    const projects = by("project");
    out.push({ file: "opsCv", key: "projects", place: { section: /^##\s+Projects/i, create: { heading: "## Projects", before: /^##\s+(Education|Skills)/i } },
      body: projects.map((f) => `- **${clean(f.title)}**${dateBit(f)} -- ${sentence(clean(f.detail))}${toolsBit(f)}`) });
    out.push({ file: "aioProfile", key: "projects", place: { section: /^##\s+(Independent )?Projects/i, create: { heading: "## Independent Projects", before: /^##\s+Technical Skills/i } },
      body: projects.map((f) => `- **${clean(f.title)}**${dateBit(f)}: ${sentence(clean(f.detail))}${toolsBit(f)}`) });
    // Certifications
    const certs = by("certification");
    const certLine = (f) => `- **${clean(f.title)}**${clean(f.detail) ? ` — ${clean(f.detail)}` : ""}${dateBit(f)}`;
    out.push({ file: "opsCv", key: "certifications", place: { section: /^##\s+Certifications/i, create: { heading: "## Certifications", before: /^##\s+Skills/i } }, body: certs.map(certLine) });
    out.push({ file: "aioProfile", key: "certifications", place: { section: /^##\s+Certifications/i, create: { heading: "## Certifications", before: /^##\s+(Publications|Awards|References)/i } }, body: certs.map(certLine) });
    out.push({ file: "aioClaude", key: "certifications", place: { section: /^###\s+Certifications/i, within: /^##\s+Candidate Profile/i }, body: certs.map(certLine) });
    // Experience details, grouped by employer (each employer gets its own block under its own heading)
    const exp = by("experience");
    const employers = new Set([...exp.map((f) => clean(f.employer)), ...employersFromCv()]);
    for (const emp of employers) {
      if (!emp) continue;
      const items = exp.filter((f) => clean(f.employer).toLowerCase() === emp.toLowerCase());
      const esc = emp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const secRe = new RegExp(`^###\\s+(?:.*?(?<![a-z0-9]))?${esc}(?![a-z0-9])`, "i");
      const body = items.map((f) => `- ${clean(f.detail || f.title)}`);
      out.push({ file: "opsCv", key: `exp-${slug(emp)}`,
        place: { section: secRe, within: EXP_SECTION_RE, create: { heading: `### ${emp}`, fallbackHeading: `## Experience\n\n### ${emp}`, fallbackBefore: /^##\s+(?:Independent\s+)?Projects|^##\s+(?:Technical\s+)?Skills|^##\s+(?:Education|Publications|Awards|References)/i } }, body });
      out.push({ file: "aioProfile", key: `exp-${slug(emp)}`,
        place: { section: secRe, within: EXP_SECTION_RE, create: { heading: `### ${emp}`, fallbackHeading: `## Professional Experience\n\n### ${emp}`, fallbackBefore: /^##\s+(?:Independent\s+)?Projects|^##\s+Technical\s+Skills|^##\s+(?:Publications|Awards|References)/i } }, body });
    }
    // Other facts (not CV material: notice period, preferences, availability…)
    const other = by("other");
    const otherBody = other.map((f) => `- ${clean(f.title)}${clean(f.detail) ? `: ${clean(f.detail)}` : ""}`);
    out.push({ file: "opsProfile", key: "facts", place: { create: { heading: "## Additional facts (added in Job Search Control)" } }, body: otherBody });
    out.push({ file: "aioProfile", key: "facts", place: { create: { heading: "## Additional facts (added in Job Search Control)", before: /^##\s+References/i } }, body: otherBody });
    return out;
  }

  function sync() {
    const facts = load();
    const steps = plan(facts);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const results = {};
    for (const [id, f] of Object.entries(FILES)) {
      const before = read(f.path);
      if (before == null) { results[id] = { ...f, ok: false, error: "file not found" }; continue; }
      let text = before;
      for (const st of steps.filter((s) => s.file === id)) text = writeBlock(text, st.key, st.body, st.place);
      // Safety net: everything that was in the file before must still be there, outside our blocks.
      const outside = (t) => t.replace(new RegExp(`<!-- ${TAG}:[\\w-]+ -->[\\s\\S]*?<!-- /${TAG}:[\\w-]+ -->\\n?`, "g"), "").replace(/\s+/g, " ").trim();
      let outsideText = outside(text);
      if (outsideText !== outside(before)) {
        // A fallback section heading (e.g. "## Experience") is created outside its block by design.
        const beforeOutside = outside(before);
        const addedHeadings = steps
          .filter((st) => st.file === id)
          .map((st) => st.place?.create?.fallbackHeading?.split(/\n\s*\n/)[0]?.trim())
          .filter((h) => h && !beforeOutside.includes(h));
        if (addedHeadings.length) {
          const scrubbed = text.split("\n").filter((l) => !addedHeadings.includes(l.trim())).join("\n");
          outsideText = outside(scrubbed);
        }
      }
      if (outsideText !== outside(before)) {
        results[id] = { tool: f.tool, label: f.label, ok: false, error: "refusing to overwrite: existing content changed outside dashboard blocks", changed: false };
        continue;
      }
      const changed = text !== before;
      if (changed) {
        const tmp = `${f.path}.jsc-${process.pid}.tmp`;
        fs.writeFileSync(tmp, text);
        const bdir = path.join(BACKUPS, stamp);
        fs.mkdirSync(bdir, { recursive: true });
        fs.writeFileSync(path.join(bdir, `${id}-${path.basename(f.path)}`), before);
        if (read(f.path) !== before) {
          fs.rmSync(tmp, { force: true });
          results[id] = { tool: f.tool, label: f.label, ok: false, error: "file changed concurrently; skipped overwrite", changed: false };
          continue;
        }
        fs.renameSync(tmp, f.path);
      }
      results[id] = { tool: f.tool, label: f.label, ok: true, changed };
    }
    return { facts, results };
  }

  function validate(input) {
    const type = TYPES.includes(input?.type) ? input.type : null;
    if (!type) throw new Error("Pick what kind of information this is");
    const f = {
      type,
      title: clean(input.title).slice(0, 200),
      detail: clean(input.detail).slice(0, 1200),
      employer: clean(input.employer).slice(0, 120),
      date: clean(input.date).slice(0, 60),
      tools: clean(input.tools).slice(0, 300),
    };
    if (type === "experience" && !f.employer) throw new Error("Pick which job this was at");
    if (type === "experience" ? !f.detail : !f.title) throw new Error(type === "experience" ? "Describe what you did" : "Fill in the name");
    // Our block markers must never appear inside content.
    for (const v of Object.values(f)) if (/<!--|-->/.test(v)) throw new Error("Please remove “<!--” or “-->” from the text");
    return f;
  }

  // ---------- "skills only one tool knows" ----------
  const noBlocks = (t) => (t || "").replace(new RegExp(`<!-- ${TAG}:[\\w-]+ -->[\\s\\S]*?<!-- /${TAG}:[\\w-]+ -->`, "g"), "");
  function sectionText(text, re) {
    const lines = noBlocks(text).split("\n");
    const sec = findSection(lines, re);
    return sec ? lines.slice(sec[0] + 1, sec[1]).join("\n") : "";
  }
  function skillsIn(txt) {
    const out = new Set();
    for (let line of txt.split("\n")) {
      if (!/^\s*-\s/.test(line)) continue;
      line = line.replace(/^\s*-\s*/, "").replace(/\*\*[^*]+:\*\*/, "").replace(/^[^:]{0,40}:\s/, "")
        .replace(/\((?=[^)]*(confirmed|recorded|not yet|\d{4}))[^)]*\)/gi, "").replace(/hands-on with\s*/i, "");
      for (let part of line.replace(/\(([^)]*)\)/g, ",$1,").split(/,|;|\band\b|\//)) {
        part = part.replace(/[*:.]/g, "").trim();
        if (part.length < 2 || part.length > 30 || part.split(/\s+/).length > 3 || /\d{4}|infrastructure and|automation$/i.test(part)) continue;
        out.add(part);
      }
    }
    return [...out];
  }
  function hasSkill(text, skill) {
    const s = clean(skill);
    if (!s) return false;
    const plain = String(text || "").replace(/[*`]/g, "");
    const esc = s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    return new RegExp(`(?<![a-z0-9_])${esc}(?![a-z0-9_+#])`, "i").test(plain);
  }
  function skillGaps() {
    const cv = read(FILES.opsCv.path) || "", p01 = read(FILES.aioProfile.path) || "", cl = read(FILES.aioClaude.path) || "";
    // Text each tool can see, including skills already added through the dashboard.
    const opsAll = cv, aioAll = `${p01}\n${cl}`;
    const ops = skillsIn(sectionText(cv, /^##\s+(?:Technical\s+)?Skills/i));
    const aio = skillsIn(sectionText(p01, /^##\s+Technical Skills/i) + "\n" + sectionText(cl, /^###\s+Technical Skills/i));
    return {
      onlyAio: aio.filter((x) => !hasSkill(opsAll, x)),
      onlyOps: ops.filter((x) => !hasSkill(aioAll, x)),
    };
  }

  return {
    skillGaps,
    files: FILES,
    employers: employersFromCv,
    list: () => load(),
    add(input) {
      const f = validate(input);
      const facts = load();
      facts.push({ id: crypto.randomUUID(), ...f, addedAt: new Date().toISOString() });
      save(facts);
      return sync();
    },
    // Add a batch: validate everything first, deduplicate skills already recorded, persist once, sync once.
    addMany(inputs) {
      const list = Array.isArray(inputs) ? inputs : [inputs];
      const facts = load();
      const normKey = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9+#]/g, "");
      const seenSkills = new Set(facts.filter((x) => x.type === "skill").map((x) => normKey(x.title)));
      let added = 0;
      for (const input of list) {
        const f = validate(input);
        if (f.type === "skill") {
          const k = normKey(f.title);
          if (!k || seenSkills.has(k)) continue;
          seenSkills.add(k);
        }
        facts.push({ id: crypto.randomUUID(), ...f, addedAt: new Date().toISOString() });
        added++;
      }
      if (!facts.length || !added) return { facts, results: {} };
      save(facts);
      return sync();
    },
    // From a conversation: skip anything already recorded here, or (for skills) already known to both tools.
    addFromChat(input, source) {
      const f = validate(input);
      const n = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9+#]/g, "");
      const label = f.type === "experience" ? `${f.employer}: ${f.detail}` : f.title;
      const facts = load();
      const same = (x) => x.type === f.type && (f.type === "experience" ? n(x.employer) === n(f.employer) && n(x.detail) === n(f.detail) : n(x.title) === n(f.title));
      if (facts.some(same)) return { added: null, label };
      if (f.type === "skill") {
        const cv = noBlocks(read(FILES.opsCv.path)), aio = `${noBlocks(read(FILES.aioProfile.path))}\n${noBlocks(read(FILES.aioClaude.path))}`;
        if (hasSkill(cv, f.title) && hasSkill(aio, f.title)) return { added: null, label };
      }
      const fact = { id: crypto.randomUUID(), ...f, addedAt: new Date().toISOString(), source };
      facts.push(fact);
      save(facts);
      const { results } = sync();
      return { added: fact, label, results };
    },
    update(id, input) {
      const facts = load();
      const i = facts.findIndex((x) => x.id === id);
      if (i < 0) throw new Error("Not found");
      facts[i] = { ...facts[i], ...validate({ ...facts[i], ...input }), updatedAt: new Date().toISOString() };
      save(facts);
      return sync();
    },
    remove(id) {
      save(load().filter((x) => x.id !== id));
      return sync();
    },
    sync,
    read: (id) => (FILES[id] ? read(FILES[id].path) : null),
  };
}
