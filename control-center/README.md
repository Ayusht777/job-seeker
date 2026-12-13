# Job Search Control Center

Local dashboard (`control-center/`) for `career-ops` and `ai-job-search` with zero external npm dependencies.

```bash
bun run start        # http://localhost:4600 (or: bun run control-center/server.mjs)
bun run dev          # watch mode (bun --watch control-center/server.mjs)
bun run scan         # run career-ops/scan.mjs
```

Environment options:
- `CC_PORT=4700` — change listen port (default `4600`, bound to `127.0.0.1` only).
- `AGENT_PROVIDER=agy|claude` — choose CLI provider (auto-selects `agy` when `agy` is on `PATH` and `claude` is not; otherwise `claude`).
- `AGY_SETTINGS=/path/to/settings.json` — optional `--settings` passed to `agy`.

---

## Pages

- **Overview:** running tasks, suggested next step, progress funnel, and pipeline charts.
- **career-ops:** run portal scans (`scan.mjs`), check liveness, let AI review your pending list, and browse pending jobs.
- **ai-job-search:** run AI job discovery (`/scrape`), ranking (`/rank`), CV & cover letter tailoring (`/apply`), and inspect your shortlist.
- **Providers:** manage custom/built-in job sources (`control-center/providers.json`), configure **Firecrawl Setup** (Cloud `FIRECRAWL_API_KEY` or local Docker auto-setup), and scrape any URL via the 3-tier scraper ([../lib/job-scraper.mjs](../lib/job-scraper.mjs)):
  1. **Direct HTTP / ATS JSON API** (Greenhouse, Lever, Ashby, JSON-LD, HTML)
  2. **Local `agent-browser`**
  3. **Firecrawl** (`/v1/scrape` via [../lib/firecrawl.mjs](../lib/firecrawl.mjs), optional fallback)
  Click **+ Queue** on any scraped role to add it to `career-ops/data/pipeline.md`.
- **My profile:** upload/paste your **Base Resume** (`local-data/base-resume/`), manage facts (`profile/facts.json`) synced across both tools, and build your 2-page general CV (`cv-build.mjs`).
- **Applications:** SQLite tracker (`local-data/job-search.db`), per-company/per-job folders (`local-data/applications/<company>/<job>/resumes/vN_...`) with downloadable `v1`, `v2`, ... resumes, and tool trackers.
- **Activity:** live/historical dashboard runs (`logs/`, `runs.jsonl`) and external terminal scripts.
- **AI usage:** local token/cost breakdown per task and session.

---

## Actions, Interactive Chat & Auto-Apply

- **Free** buttons run local scripts (`scan.mjs`, `check-liveness.mjs`, `tracker.mjs`, `tools/html_report.py`).
- **Uses AI** buttons start an interactive `agy` or `claude` conversation in the side panel. When the agent asks a question ("Your turn"), reply in the panel to continue the same session. Press **Finish** when done (also closes any browser opened for form filling). Unanswered sessions close after 1 hour.
- **Fill form** (`ops-fill-form`, `aio-fill-form`) runs in lean mode and **never clicks Submit** — you review and submit manually.
- **Auto-apply (opt-in)** (`ops-auto-apply`) fills and submits an application automatically **only after you verify and choose that job** (stops if blocked by login, CAPTCHA, or missing required fields).

---

## Skip / Bring Back

Clicking **Skip** (`✕`) hides a job in `control-center/skipped.json` and syncs the skip to both tools:
- `ai-job-search/job_scraper/seen_jobs.json` → sets status to `skipped` so `/rank` ignores it.
- `career-ops/data/pipeline.md` → moves the line from Pending to Processed as `- [x] … | SKIP (skipped by candidate in the dashboard DATE)`.

**Bring back** restores the previous status/pending entry. Changed files are backed up to `control-center/backups/` (last 5 copies each).

---

## My Profile & Your Best CV

**My profile** stores user-added skills, projects, certifications, job achievements, and other facts in `profile/facts.json` and syncs `<!-- job-search-control:… -->` blocks into both tools (backing up modified files to `profile/backups/`):

| Added | career-ops | ai-job-search |
|---|---|---|
| Skill | `cv.md` › Skills | `01-candidate-profile.md` › Technical Skills, `CLAUDE.md` › Technical Skills |
| Project | `cv.md` › Projects | `01-candidate-profile.md` › Independent Projects |
| Certification | `cv.md` › Certifications | `01-candidate-profile.md` & `CLAUDE.md` › Certifications |
| Achievement at a job | `cv.md`, under that employer | `01-candidate-profile.md`, under that employer |
| Other info | `modes/_profile.md` | `01-candidate-profile.md` › Additional facts |

Facts stated in dashboard chats tagged with `[[profile-fact]] {…}` are saved automatically (with an **Undo** button).

**My profile → Your best CV** (`cv-build.mjs`) builds a 2-page `ai-job-search/cv/main_best.pdf` in a single AI turn, compiles with `lualatex`, checks page count/fill with `pdftotext`, and runs `tools/verify_pdf.py` (keeping the prior version as `main_best.prev.*`).

---

## SQLite Tracking, Base Resume & Per-Job Folders (`local-data/`)

Everything under `local-data/` (plus `*.db`) is explicitly `.gitignore`d so personal resumes and application records stay local:

- **SQLite Tracking (`local-data/job-search.db`):** [../lib/tracking-db.mjs](../lib/tracking-db.mjs) uses `bun:sqlite` (with `node:sqlite` fallback on Node.js >=22.13) to track discovered/applied jobs, statuses, and resume versions (`career-ops/tracker.mjs` also uses `node:sqlite`).
- **Base Resume Storage (`local-data/base-resume/`):** Upload or paste your base resume in **My profile → Base Resume**; stored locally inside `local-data/` and never committed.
- **Per-Company / Per-Job Folders & Resume Versions (`local-data/applications/<company>/<job>/resumes/vN_...`):** Every tracked application gets a git-ignored local folder storing `job.json` and every versioned resume sent to that job (`v1`, `v2`, ...), visible and downloadable in **Applications**.

---

## AI Models & Usage

- **AI model (sidebar):** populated from `agy models` (when `AGENT_PROVIDER=agy`) or `opus` / `sonnet` / `haiku` (when `AGENT_PROVIDER=claude`). **Smart (recommended)** pairs faster connected models with routine steps and high-capability models with reviews and CVs.
- **AI usage (`usage.mjs`):** reads local Claude Code session logs (`~/.claude/projects/…`) and reports estimated API-list-price usage per task.

---

## If a tool is missing (Fallbacks)

- **Bun unavailable:** install Bun (`curl -fsSL https://bun.sh/install | bash`) or run with Node.js 22.13+:
  ```bash
  node control-center/server.mjs
  node career-ops/scan.mjs
  ```
- **`agy` unavailable:** start with Claude Code (`AGENT_PROVIDER=claude bun run start`) or install `agy` and run `agy login`.
- **Docker unavailable for local Firecrawl:** add a Cloud `FIRECRAWL_API_KEY` in root `.env` / **Providers → Firecrawl Setup**, or run the manual OS/Rust/C-libs steps in [../SETUP.md](../SETUP.md). Direct fetch + `agent-browser` still work without Firecrawl.
- **`agent-browser` or `pdftotext` unavailable:**
  - `agent-browser`: `bun add -g agent-browser` (or `npm install -g agent-browser`)
  - `pdftotext`: `sudo apt-get install -y poppler-utils` (Debian/Ubuntu), `sudo dnf install -y poppler-utils` (Fedora), `sudo pacman -S --needed poppler` (Arch), `brew install poppler` (macOS), or `winget install oschwartz10612.Poppler` (Windows).
