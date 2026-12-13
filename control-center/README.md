# Job Search Control

One dashboard for both `ai-job-search` and `career-ops`.

```bash
bun run start   # run from the repo folder (or: bun run control-center/server.mjs)
open http://localhost:4600
```

Pages:
- **Overview**: what's running right now, a suggested next step, your progress (Search → Shortlist →
  Review → Apply → Interview) and charts.
- **career-ops**: start a job search, let AI review jobs, and browse or filter the jobs waiting for review.
- **ai-job-search**: let AI find, rank and apply to jobs; see your shortlist.
- **Providers**: manage third-party job providers (`control-center/providers.json`) and scrape jobs from any URL using a 3-tier pipeline (direct HTTP/ATS JSON API → local `agent-browser` → Firecrawl fallback), then queue jobs straight into `career-ops/data/pipeline.md`.
- **Skip a job**: the Skip button (✕) on any job hides it from the shortlist, the job lists and the job picker. Skipped jobs are listed under each list with "Bring back". They are saved in `control-center/skipped.json`. A skipped job that ai-job-search knows (matched by its link, whichever tool you skipped it in) is also set to status `skipped` in `ai-job-search/job_scraper/seen_jobs.json`, so `/rank` never scores it, even with `--all`. "Bring back" restores its previous status. A skipped job in career-ops' list moves from Pending to Processed in `career-ops/data/pipeline.md` as `- [x] … | SKIP (skipped by candidate in the dashboard DATE)`, career-ops' own format for a declined job, so its pipeline review never picks it and its scanner never re-adds it. "Bring back" moves the original line back to the end of Pending. Before each change the dashboard keeps a backup of the file it changes in `control-center/backups/` (last 5 of each), and it never overwrites a file that changed while it was working; it retries a minute later.
- **Activity**: every run started here (click one to re-read it), plus scripts running in your terminals.

"Free" buttons run scripts on your machine. "Uses AI" buttons start a conversation with Claude that you
follow in the side panel and spend credits. When Claude asks something, the panel shows "Your turn":
type your answer (or tap a quick reply) and it carries on in the same conversation. Press **Finish**
when you're done; this also closes any browser Claude opened to fill a form. A finished conversation can
be picked up again from Activity by sending another message. Unanswered conversations close after an hour.
The sidebar setting controls what Claude may do without asking. Nothing ever opens Terminal.

Logs are saved in `logs/`, run history in `runs.jsonl`, and server output in `server.log`. The server
only accepts connections from this computer. Use `CC_PORT=4700` to change the port.

## My profile

The **My profile** page keeps one list of things you add (skills, projects, certifications, achievements
at a job, other facts) in `profile/facts.json`, and writes them into both tools:

| Added | career-ops | ai-job-search |
|---|---|---|
| Skill | `cv.md` › Skills | `01-candidate-profile.md` › Technical Skills, `CLAUDE.md` › Technical Skills |
| Project | `cv.md` › Projects | `01-candidate-profile.md` › Independent Projects |
| Certification | `cv.md` › Certifications | `01-candidate-profile.md` and `CLAUDE.md` › Certifications |
| Achievement at a job | `cv.md`, under that employer | `01-candidate-profile.md`, under that employer |
| Other info | `modes/_profile.md` | `01-candidate-profile.md` › Additional facts |

Your existing text is never edited. Additions live between `<!-- job-search-control:… -->` markers and
only those blocks are rewritten; anything Claude writes inside a block is replaced on the next save.
Each file is backed up to `profile/backups/` before it changes. Removing an item removes only its block.
The "Skills only one tool knows" panel lists skills in one tool's profile that the other doesn't have.

Facts you tell Claude in a dashboard chat are captured too: each conversation is told to tag new facts
the candidate states (`[[profile-fact]] {…}`), and the server saves them here and syncs them. The chat
shows "Saved to your profile" with an Undo button; duplicates and things already in both profiles are
skipped. Conversations in your own terminal aren't captured — add those facts on the My profile page.

## AI usage and cost controls

- **AI usage** page: estimated cost per task and per session, read locally from Claude Code's session files
  (`~/.claude/projects/…`) for both tools, including Terminal sessions. API-price estimates; on a plan,
  read them as relative usage.
- **AI model** (sidebar): populated dynamically from the connected provider (`agy models` for Antigravity `agy`, or `opus`/`sonnet`/`haiku` for Claude Code). *Smart* picks a fast/medium connected model for routine steps (finding, ranking, scans, upskill, form filling) and a high-capability connected model for single-job reviews and CV & letter. Choosing a specific connected model overrides it. Rank and scan run at medium effort.
- Form fillers run in lean mode: no screenshots (one small one only if a field can't be checked
  otherwise), no reading CV sources or old transcripts, long files searched rather than read whole.
- These apply to dashboard runs only; Terminal sessions use your Claude Code settings.

## Your best CV

**My profile → Your best CV** builds a general 2-page CV for ai-job-search's template and lets you download
it as `<Name>_CV.pdf`. To keep it cheap (`cv-build.mjs`): the dashboard gathers the profile (including
dashboard additions), the master CV, the CV rules and writing style into one message; Claude replies once
with the LaTeX — no tools, no connectors, short system prompt; the dashboard compiles with lualatex and
checks for free: exactly 2 pages, page 2 at least half full, ATS text with email/phone, ASCII date ranges.
A failed check gets at most two short fix-up replies. Measured: one step, ~20 s, $0.12 on Sonnet
(~$0.25 on Opus) versus ~$1.21 for a multi-step session. Output: `cv/main_best.tex/.pdf` (previous kept
as `main_best.prev.*`); a failed build never replaces the last good PDF. The master CV and per-job CVs
are never changed.
