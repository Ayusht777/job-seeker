# Job Search Control

A local web dashboard that puts two open-source AI job-search tools, a job board scraper, and a private resume/application tracker into one place on your machine.

If you've tried running terminal AI agents for job hunting, you end up bouncing between separate folders, Markdown files, and shell commands just to see what you applied to or which CV you sent. **Job Search Control** (`control-center/`) sits on top of two separate tools you clone during setup:

- **[career-ops](https://github.com/career-ops-hq/career-ops)** — scans company career pages (`scan.mjs`), evaluates postings against your CV, generates PDFs and reports, and tracks applications.
- **[ai-job-search](https://github.com/MadsLorentzen/ai-job-search)** — searches job boards, ranks matches, writes tailored LaTeX CVs and cover letters, and checks skill gaps.

On top of those two tools, the repo adds its own lightweight helpers in [lib/](lib/) for SQLite tracking, base-resume storage, ATS PDF checks, JSON Resume export, cover letter versioning, and a 3-tier URL scraper.

> **You stay in charge of clicking Submit.** The standard form-filling buttons (**Fill the application form** / **Fill form**) open the application in a browser, fill out the fields, upload your PDF, and stop before submitting so you can double-check everything. Automatic submission (**Auto-apply**) is strictly opt-in and only meant for jobs you've already reviewed.

---

## How this project is put together

There are no npm packages to install at the root of this repository. The dashboard server ([control-center/server.mjs](control-center/server.mjs)) uses built-in Node/Bun modules only, and talks to:

- **Runtime & SQLite:** [Bun](https://bun.sh) (`bun:sqlite`) by default, or Node.js 22.13+ (`node:sqlite` fallback) if you don't want to install Bun.
- **UI:** a single-page app in [control-center/index.html](control-center/index.html) served on `http://localhost:4600`.
- **Workspace helpers:**
  - [control-center/profile-sync.mjs](control-center/profile-sync.mjs) — keeps facts you add in the dashboard (`control-center/profile/facts.json`) synced into marked sections of both tools' profile files, taking backups first.
  - [control-center/cv-build.mjs](control-center/cv-build.mjs) — asks your AI CLI once for a general 2-page LaTeX CV, compiles it with `lualatex`, checks page fill with `pdftotext`, and verifies it with `ai-job-search/tools/verify_pdf.py`.
  - [control-center/usage.mjs](control-center/usage.mjs) — reads local Claude Code session logs (`~/.claude/projects/...`) to estimate per-task token usage.
  - [lib/tracking-db.mjs](lib/tracking-db.mjs) — manages `local-data/job-search.db` (applications, base resumes, per-job resume versions, and saved settings), extracts text from `.pdf` and `.docx` resumes, and syncs with both tools.
  - [lib/job-scraper.mjs](lib/job-scraper.mjs) — runs the 3-tier URL scraper with SSRF checks and prompt-injection filtering.
  - [lib/firecrawl.mjs](lib/firecrawl.mjs) — talks to Firecrawl v2 (`local`, `cloud`, or `auto`) and reads/writes `.env`.
  - [lib/utils.mjs](lib/utils.mjs) — small shared helpers (`onPath`, `execCmd`, `atomicWrite`, entity decoding).

---

## Before you start (Prerequisites)

Before cloning and running commands, it helps to know what each external piece actually does so you only install what you need:

1. **JavaScript runtime — Bun (recommended) or Node.js >= 22.13:** Runs the dashboard server, SQLite database, and `career-ops` scripts. Node 22.13+ is needed for the built-in `node:sqlite` module.
2. **Git & Python >= 3.10:** `git` clones `career-ops` and `ai-job-search`. Python runs helper scripts in `ai-job-search` (progress reports, PDF verification, update checks).
3. **At least one AI CLI (`agy`, `claude`, or `opencode`):** Local scripts like `scan.mjs` and URL scraping are free, while AI steps (reviewing jobs, ranking, writing tailored CVs, filling forms) spawn whichever AI CLI you pick.
4. **Poppler (`pdftotext` & `pdfinfo`):** Extracts text and page counts from PDFs. The dashboard uses it when you upload a PDF base resume, run an ATS readability check, or build your 2-page best CV.
5. **LaTeX (`lualatex` via TinyTeX or MiKTeX):** Compiles `.tex` CVs into PDFs for **Build my best CV** and `ai-job-search` applications. If you only want job scanning, Markdown CVs, cover letters, and tracking, you can skip LaTeX at first.
6. **Browser tools (optional, needed for JS-heavy scraping and form filling):**
   - `career-ops` installs Playwright Chromium for portal scanning and browser form filling.
   - `agent-browser` powers Tier 2 of the dashboard's URL scraper (using Chrome by default, or the lightweight `lightpanda` browser if installed).
7. **Firecrawl (optional Tier 3 scraper):** Self-hosted `firecrawl-local` (needs Rust `cargo` and a C compiler, no Docker required) or a Firecrawl Cloud API key. Direct HTTP and `agent-browser` work without it.

Check what you already have on your machine:

```bash
bun --version        # or: node --version (needs >= 22.13)
python3 --version    # >= 3.10
git --version
agy --version        # or: claude --version, or: opencode --version
pdftotext -v
lualatex --version
```

If you installed Bun recently and `bun` isn't found yet, add `~/.bun/bin` to your shell `PATH`:

```bash
export PATH="$HOME/.bun/bin:$PATH"
```

---

## Step-by-step setup (from zero to running)

The full checklist—including OS-specific package installs and candidate onboarding prompts—lives in [SETUP.md](SETUP.md). Here is the short path to get up and running.

### 1. Clone the two embedded tools

Clone `career-ops` and `ai-job-search` directly into the root of this repository (right next to `control-center/`), keeping these exact folder names. Both folders are in [.gitignore](.gitignore) so your personal files stay private.

```bash
git clone https://github.com/career-ops-hq/career-ops.git
git clone https://github.com/MadsLorentzen/ai-job-search.git
```

If you already cloned them earlier, run `git pull` inside each folder instead.

### 2. Set up `career-ops`

Install its Node dependencies and Playwright's Chromium browser, then set up your candidate files (`cv.md`, `config/profile.yml`, `modes/_profile.md`, and `portals.yml` copied from `career-ops/templates/portals.example.yml`):

```bash
cd career-ops
npm install
npx playwright install chromium
node doctor.mjs
cd ..
```

Read `career-ops/README.md` and `career-ops/CLAUDE.md` (or ask your AI CLI inside `career-ops/` to walk you through onboarding) so those profile files reflect your real experience.

### 3. Set up `ai-job-search`

Follow `ai-job-search/SETUP.md` to install its Python dependencies and TinyTeX/LaTeX (if you want PDF CV generation), then fill in your candidate details in:

- `ai-job-search/CLAUDE.md`
- `ai-job-search/.claude/skills/job-application-assistant/01-candidate-profile.md`
- `ai-job-search/cv/` (your master `.tex` template)

Collect your facts once (work history, target roles, locations, minimum salary, work authorization, notice period, deal-breakers) and use the same details in both tools.

### 4. Adjust your home country (optional)

By default, the dashboard sorts discovered jobs with India first, then remote roles, then abroad. If you're based somewhere else, update `INDIA_RE` in [control-center/server.mjs](control-center/server.mjs) and the `"India"` labels in [control-center/index.html](control-center/index.html).

### 5. Start the dashboard

From the repository root:

```bash
bun run start        # opens at http://localhost:4600
```

Other handy scripts from [package.json](package.json):

```bash
bun run dev          # auto-reloads server.mjs on edits (bun --watch)
bun run scan         # runs career-ops/scan.mjs from the terminal
bun run scan:verify  # runs career-ops/scan.mjs --verify
```

Want a different port or a specific AI CLI?

```bash
CC_PORT=4700 bun run start
AGENT_PROVIDER=claude bun run start
AGENT_PROVIDER=opencode bun run start
```

Open `http://localhost:4600` in your browser. To verify the server from a terminal:

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4600/
# should print 200
```

---

## How `portals.yml` filtering differs from profile scoring

Beginners often wonder where job filtering happens because there are two stages:

1. **Keyword & location filtering (`career-ops/portals.yml`):** When `scan.mjs` scans company boards, it uses `title_filter.positive`, `title_filter_overrides`, and `location_filter` in `portals.yml` to decide which job titles and locations even make it into your pending list. This is fast, rule-based, and costs zero AI credits.
2. **Fit scoring against your CV & profile:** Once jobs are in your list, AI review (`ops-pipeline-ai`, `ops-eval-url-ai`, `aio-rank-ai`) compares the full job description against your CV, `01-candidate-profile.md`, and any extra facts saved in `control-center/profile/facts.json` to score how well the role actually fits you.

---

## AI providers, model discovery, and Smart mode

[control-center/server.mjs](control-center/server.mjs) checks `AGENT_PROVIDER` on every run (so switching it in **Providers** takes effect immediately without editing code). When `AGENT_PROVIDER` is not set, it picks `agy` if `agy` is on `PATH` and `claude` isn't, then `opencode` if `opencode` is on `PATH` and `claude` isn't, and falls back to `claude`.

| Provider | Setup & flags | How models are listed |
|---|---|---|
| `agy` (Antigravity) | Run `agy login` once. Set `AGY_SETTINGS=/path/to/settings.json` to pass `--settings`. | Discovered live via `agy models`. |
| `opencode` | Uses your existing OpenCode auth/config; runs `opencode run --format json`. | Discovered live via `opencode models` (`provider/model` IDs). |
| `claude` (Claude Code) | Uses your existing Claude Code login. | Static `opus`, `sonnet`, and `haiku` choices. |

The **AI model** dropdown in the sidebar defaults to **Smart (recommended)**:

- For routine steps (form filling, board scans, ranking), Smart picks a faster connected model (`medium`/`low`/`flash`/`mini`/`lite` on `agy`, or `sonnet`).
- For deeper steps (individual job reviews, tailored CVs, **Build my best CV**), Smart picks a higher-capability model (`high`/`pro`/`max` on `agy`, or your default/Opus model).

---

## Tools, Skills & MCP Config

Open **Providers → Tools, Skills & MCP Config** in the dashboard to turn integrations on or off and save scraper settings. State is saved in SQLite (`local-data/job-search.db` → `settings` keys `tools_config`, `mcp_states`, `plugin_states`, `disabled_skills`), and environment variables are written to your git-ignored root `.env` (`chmod 600`).

### MCP servers

The dashboard runs `agy mcp list` and renders whatever servers your `agy` install reports, with an Enable/Disable button (`agy mcp enable|disable <name>`). In this workspace, `agy mcp list` shows:

| Server | Transport | What it's used for |
|---|---|---|
| `agent-browser` | `stdio` | Browser automation (`bun .../agent-browser mcp`) |
| `firecrawl` | `http` | Hosted Firecrawl MCP endpoint (`https://mcp.firecrawl.dev/v2/mcp`) |
| `inspo` | `http` | UI/design reference archive (`https://inspomcp.dev/api/mcp`) |
| `stitch` | `stdio` | Design tooling via `stitch-mcp-proxy` |
| `ui-skills` | `http` | UI skills catalog (`https://www.ui-skills.com/mcp`) |

### Plugins

Plugin toggles run `agy plugin list` and `agy plugin enable|disable <name>`. This workspace includes:

- `career-ops` (`1.41.0`, `gemini-cli` source, 2 hooks)

Note: MCP and plugin toggles invoke the `agy` CLI under the hood, so `agy` needs to be on your `PATH` to toggle them even if you run AI jobs with `claude` or `opencode`.

### Workspace skills (`.agents/skills/`)

The dashboard scans `.agents/skills/` and `.agents/skills-disabled/`:

- `career-ops` — full career-ops command surface (scan, evaluate, CV/PDF, tracker, interview prep, outreach).
- `job-application-assistant` — evaluates postings, tailors CVs, writes cover letters, preps interviews.
- `job-scraper` (`scrape`) — finds postings via portal-search CLIs or WebSearch fallback and deduplicates runs.
- `upskill` — compares tracked postings against your profile to build a prioritized learning plan.

Disabling a skill simply moves its symlink/folder into `.agents/skills-disabled/<name>` so nothing is deleted, and re-enabling moves it back.

### Scraper & agent config

The bottom of the **Tools, Skills & MCP Config** card saves these directly to SQLite and `.env`:

- `AGENT_PROVIDER` — `agy`, `claude`, or `opencode`.
- `AGENT_BROWSER_ENGINE` — `chrome` (default) or `lightpanda` (falls back to `chrome` if the `lightpanda` binary isn't installed).
- `LIGHTPANDA_DISABLE_TELEMETRY` — `true` (default) or `false`.
- `USAJOBS_API_KEY` & `USAJOBS_EMAIL` — free key + email (sent as `User-Agent`) for the official USAJOBS REST API.
- `FREEHIRE_URL` & `FREEHIRE_TOKEN` — defaults to `https://freehire.me` (keyless public API); change the URL for a self-hosted Freehire instance and add a token only if it requires one.

---

## Job feeds and the 3-tier URL scraper

On the **Providers** page, you can paste any careers page or job board URL and click **Scrape jobs**. [lib/job-scraper.mjs](lib/job-scraper.mjs) tries three tiers in order and tells you which one worked (`direct`, `browser`, or `firecrawl`):

### Tier 1 — Direct HTTP & ATS/Job JSON APIs (free)

Before launching a browser or calling Firecrawl, Tier 1 checks for known public feeds and APIs:

- **Greenhouse:** `https://boards-api.greenhouse.io/v1/boards/<board>/jobs`
- **Lever:** `https://api.lever.co/v0/postings/<board>?mode=json` (including `jobs.eu.lever.co`)
- **Ashby:** `https://api.ashbyhq.com/posting-api/job-board/<board>`
- **Arbeitnow:** `https://www.arbeitnow.com/api/job-board-api` (keyless)
- **Remotive:** `https://remotive.com/api/remote-jobs` (keyless)
- **USAJOBS:** `https://data.usajobs.gov/api/search` (requires `USAJOBS_API_KEY` + `USAJOBS_EMAIL`)
- **Freehire:** `${FREEHIRE_URL}/api/v1/jobs` (keyless on `https://freehire.me`, optional `FREEHIRE_TOKEN`)

For other URLs, Tier 1 fetches the HTML directly, extracts `JobPosting` JSON-LD blocks and job-like links, and rejects empty/JS-blocked pages so Tier 2 can take over. Every outbound URL and redirect hop is checked against `assertSafeUrl` (blocking loopback, RFC1918 private networks, CGNAT, link-local/metadata IPs, and ULA IPv6) and scrubbed of hidden HTML and prompt-injection patterns.

### Tier 2 — Local browser (`agent-browser`, free)

If Tier 1 hits a JavaScript wall or finds no job links, Tier 2 opens the page locally with `agent-browser` (using `chrome` or `lightpanda`), waits briefly for rendering, and extracts links from the live DOM.

### Tier 3 — Firecrawl v2 (optional fallback)

If both direct fetch and local browser fail (and Firecrawl is enabled), [lib/firecrawl.mjs](lib/firecrawl.mjs) posts to `/v2/scrape` (falling back to `/v1/scrape` only if a server returns `404`). Pick a mode in **Providers → Firecrawl Setup**:

- `local` — calls `FIRECRAWL_LOCAL_URL` (default `http://localhost:3002`).
- `cloud` — calls `FIRECRAWL_URL` (default `https://api.firecrawl.dev`) with `FIRECRAWL_API_KEY`.
- `auto` — tries `local` first, then falls back to `cloud` if local fails and a key is set.
- `none` — disables Firecrawl.

`FIRECRAWL_CLOUD` lets you restrict cloud calls further (`auto`, `search`, or `off`).

To run Firecrawl locally **without Docker**, install Rust (`cargo`) and a C compiler/linker (see [SETUP.md](SETUP.md) for Debian/Ubuntu, macOS, and Windows commands, or expand **Install firecrawl-local (No Docker)** in the UI), then run:

```bash
cargo install firecrawl-local
firecrawl-local serve      # listens on http://localhost:3002
```

When the scraper finds jobs, click **+ Queue** on any row to add it to `career-ops/data/pipeline.md` (deduplicated by normalized URL) and `local-data/job-search.db`. Your saved boards on **Providers** are stored in `control-center/providers.json` and SQLite, starting with Greenhouse, Lever, Ashby, LinkedIn Jobs, Naukri, and Wellfound.

---

## Walking through the features

A typical week using the dashboard looks like this:

1. **Find & Verify Open:** Run **Find new jobs** (`ops-scan`) or **Find jobs + confirm they're open** (`ops-scan-verify`) on the **career-ops** tab, or **Find jobs for me** (`aio-scrape-ai`) on **ai-job-search**. Both **Preview a search** (`ops-scan-dry`) and **Is this job still open?** (`ops-liveness`) run locally without spending AI credits.
2. **Providers & URL Scraper:** Scrape individual company Greenhouse/Lever/Ashby boards or custom career pages directly from **Providers**, then **+ Queue** the ones you want to evaluate, or click **Review** / **Fill form** straight from the results table.
3. **Score & Skip:** Run **Let AI review my job list** (`ops-pipeline-ai`) or **Review one job with AI** (`ops-eval-url-ai`) in `career-ops`, or **Rank the jobs found** (`aio-rank-ai`) in `ai-job-search`. Jobs sort with your home region first, then remote, then abroad. Anything you don't want gets hidden with **Skip** (which syncs across `control-center/skipped.json`, `career-ops/data/pipeline.md`, and `ai-job-search/job_scraper/seen_jobs.json`, with backups in `control-center/backups/`), and you can **Bring back** skipped jobs anytime.
4. **Prepare (Tailored CV + Cover Letter editor):**
   - Click **Prepare an application** (`aio-apply-ai`) on a job: the AI checks fit, asks clarifying questions in the chat drawer, writes a tailored CV and cover letter, and logs the job.
   - On **Applications**, click **Cover letter** on any tracked job to draft a tailored letter directly from your active base resume, saved profile facts, and job description (choosing `professional`, `warm`, `formal`, or `concise` tone), edit it in the modal, and save each revision as `cover_letter_v1.md`, `cover_letter_v2.md`, etc. inside that job's folder.
5. **Fill form vs Opt-in Auto-apply:**
   - **Fill form** (`ops-fill-form`, `aio-fill-form`) opens the form, fills your details, uploads your PDF, and pauses so you can inspect every answer and press **Submit** yourself. Afterward, tell the agent `"I submitted it"` in the chat drawer so it updates your tracker.
   - **Auto-apply (approved job)** (`ops-auto-apply`) is opt-in on jobs you've already verified and will submit automatically, stopping only if it hits a login wall, CAPTCHA, or missing required field.
6. **My profile & Best CV:**
   - Add skills, projects, certifications, employer-specific achievements, or extra notes (notice period, availability) in **My profile**. Everything saves to `control-center/profile/facts.json` and writes marked `<!-- job-search-control:... -->` blocks into both tools without overwriting your existing prose (backups go to `control-center/profile/backups/`). If you share a fact during a dashboard chat, the agent can tag it with `[[profile-fact]]` to save automatically (with an Undo button).
   - **Skills only one tool knows** highlights skills present in one tool's profile but missing from the other so you can sync them in a couple of clicks.
   - **Build my best CV** (`aio-best-cv`) generates a general-purpose 2-page `ai-job-search/cv/main_best.pdf` in one AI turn, compiles with `lualatex`, checks page count and page-2 fill with `pdftotext`, runs `verify_pdf.py`, and keeps your prior build as `main_best.prev.*`.
7. **Base Resume, ATS PDF check & JSON Resume export:**
   - In **My profile → Base Resume**, upload a `.pdf`, `.docx`, `.md`, `.txt`, or `.tex` file (up to 10 MB) or paste plain text/Markdown/LaTeX. Files are saved under `local-data/base-resume/`, text is extracted (`pdftotext` for PDF, `unzip` XML parsing for `.docx`), and you can optionally check **Seed `career-ops/cv.md` if missing**.
   - Click **Run ATS Check** (`/api/ats-check`) to run `pdftotext -layout` and `pdfinfo` on your active PDF base resume (or `main_best.pdf`) and see word count, page count, detected email/phone, standard section headings (`Experience`, `Education`, `Skills`), and warnings if a PDF is a scanned image or runs 3+ pages.
   - Click **Export JSON Resume** (`/api/json-resume`) to download a [JSON Resume v1.0.0](https://jsonresume.org/schema/) `.json` file built from your active base resume and `profile/facts.json`.
8. **Applications & per-job `vN` folders:**
   - The **Applications** page reads `local-data/job-search.db` alongside the `career-ops` and `ai-job-search` trackers. Click **Sync from tools** to import tracked roles, or **Log application** to add one manually.
   - Every tracked job gets its own folder at `local-data/applications/<company>/<job>/` containing `job.json`, versioned resumes (`resumes/v1_...`, `resumes/v2_...` via file upload, **Use base resume**, or **Use best CV**), and versioned cover letters (`cover_letter_vN.md`), all downloadable from the table.
   - You can also open Markdown evaluation reports from `career-ops/reports/` and review per-session cost estimates under **AI usage** or live/past runs under **Activity**.

Page-by-page reference notes are also in [control-center/README.md](control-center/README.md).

---

## Local storage, privacy, and security

Everything personal stays on your disk:

- **Localhost only:** [control-center/server.mjs](control-center/server.mjs) binds strictly to `127.0.0.1` (default port `4600`), checks the `Host` header against DNS rebinding (`127.0.0.1:<port>` or `localhost:<port>`), and protects every `/api/*` endpoint with a 48-character hex token stored in `control-center/.token` (`0600`).
- **Git-ignored personal data:** [.gitignore](.gitignore) excludes `local-data/` (`job-search.db`, `base-resume/`, `applications/`), `*.db` / `*.db-wal` / `*.db-shm`, `career-ops/`, `ai-job-search/`, `.env`, `local-firecrawl/`, `control-center/.token`, `logs/`, `runs.jsonl`, `server.log`, `server.out`, `profile/`, `skipped.json`, `providers.json`, `backups/`, and `cvbuild/`. Don't force-add any of those if you push a fork.

---

## Troubleshooting & fallbacks

- **Bun isn't installed:** Install it (`curl -fsSL https://bun.sh/install | bash`), or skip Bun and run directly with Node.js 22.13+:
  ```bash
  node control-center/server.mjs
  node career-ops/scan.mjs
  node career-ops/scan.mjs --verify
  ```
- **`agy` isn't installed:** Use Claude Code or OpenCode instead:
  ```bash
  AGENT_PROVIDER=claude bun run start
  AGENT_PROVIDER=opencode bun run start
  ```
  (Or swap `bun run start` for `node control-center/server.mjs`. Just note that the MCP server and plugin toggles in **Providers → Tools, Skills & MCP Config** still require `agy`.)
- **Firecrawl or Docker isn't available:** You don't need Docker. Direct HTTP (Tier 1) and `agent-browser` (Tier 2) work without Firecrawl. If you want Tier 3, either add a Cloud `FIRECRAWL_API_KEY` in **Providers → Firecrawl Setup** (or `.env`), or compile `firecrawl-local` manually with Rust and a C compiler as shown above.
- **`agent-browser` or `lightpanda` isn't installed:**
  - Install `agent-browser` globally:
    ```bash
    bun add -g agent-browser
    # or: npm install -g agent-browser
    ```
  - `lightpanda` is optional; if it isn't on `PATH` (or in `~/.local/bin/lightpanda`), you can install it from [lightpanda.io](https://lightpanda.io) or leave `AGENT_BROWSER_ENGINE=chrome` (the scraper falls back to Chrome automatically).
- **`pdftotext` / `pdfinfo` isn't installed:** Install Poppler for your OS:
  ```bash
  # Debian / Ubuntu
  sudo apt-get install -y poppler-utils
  # Fedora / RHEL
  sudo dnf install -y poppler-utils
  # Arch Linux
  sudo pacman -S --needed poppler
  # macOS
  brew install poppler
  # Windows
  winget install oschwartz10612.Poppler
  ```
- **`lualatex` isn't installed:** Follow the TinyTeX / MiKTeX setup in `ai-job-search/SETUP.md`. Until it's installed, Base Resume storage, ATS checks on uploaded PDFs, JSON Resume export, Cover Letter drafting, and `career-ops` Markdown/URL workflows all still work.

---

## License

[MIT](LICENSE)
