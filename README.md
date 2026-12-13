# Job Search Control

Local dashboard ([control-center/](control-center/)) with scraping helpers ([lib/](lib/)) that runs two open-source AI job-search tools from one interface:

- **[career-ops](https://github.com/career-ops-hq/career-ops)** — scans company job boards (`scan.mjs`), evaluates roles against your CV, and tracks applications.
- **[ai-job-search](https://github.com/MadsLorentzen/ai-job-search)** — searches boards, ranks matches, and generates tailored LaTeX CVs and cover letters.

Supports **Bun** (or Node.js 22.13+), **`agy` (Antigravity CLI) / `claude` (Claude Code)** provider switching, a **Providers & 3-tier URL scraper** (`direct` → `agent-browser` → Firecrawl), and **opt-in Auto-apply** after you verify a job.

> **Human-in-the-loop by default:** **Fill form** (`ops-fill-form`, `aio-fill-form`) fills fields and uploads PDFs, then stops before Submit so you review and send. Only the explicit **Auto-apply** (`ops-auto-apply`) action submits an already-verified job automatically (stopping on logins, CAPTCHAs, or missing required fields).

---

## Quick Start (Bun)

If Bun is installed at `~/.bun/bin` and not on `PATH` yet:

```bash
export PATH="$HOME/.bun/bin:$PATH"
```

Run from the repository root ([package.json](package.json)):

```bash
bun run start        # start dashboard at http://localhost:4600
bun run dev          # start dashboard with bun --watch
bun run scan         # run career-ops/scan.mjs
bun run scan:verify  # run career-ops/scan.mjs --verify
```

Custom port:

```bash
CC_PORT=4700 bun run start
```

First-time tool setup (`career-ops/`, `ai-job-search/`, CVs, LaTeX, Playwright) is documented in [SETUP.md](SETUP.md).

---

## AI Providers (`agy` / `claude`)

[control-center/server.mjs](control-center/server.mjs) selects the CLI via `AGENT_PROVIDER`:

- **Auto-detected (default):** uses `agy` when `agy` is on `PATH` and `claude` is not; otherwise defaults to `claude`.
- **Antigravity (`agy`):**
  ```bash
  agy login
  agy models
  AGENT_PROVIDER=agy bun run start
  ```
  Optional settings override: `AGENT_PROVIDER=agy AGY_SETTINGS=/path/to/settings.json bun run start`.
- **Claude Code (`claude`):**
  ```bash
  AGENT_PROVIDER=claude bun run start
  ```

The sidebar **AI model** selector queries `agy models` dynamically for `agy` or exposes `opus` / `sonnet` / `haiku` for `claude`, plus **Smart (recommended)** to pair routine steps with faster models and reviews/CVs with high-capability models.

---

## Providers & 3-Tier URL Scraper

Open the **Providers** page in the dashboard to manage job sources (saved in `control-center/providers.json`; preconfigured with Greenhouse, Lever, Ashby, LinkedIn Jobs, Naukri, and Wellfound) and scrape any careers/board URL via [lib/job-scraper.mjs](lib/job-scraper.mjs):

1. **Tier 1 — Direct HTTP / ATS JSON API:** queries Greenhouse, Lever, and Ashby JSON APIs directly or fetches HTML/JSON-LD directly (no Firecrawl).
2. **Tier 2 — Local browser (`agent-browser`):** renders JS-heavy pages locally if Tier 1 finds no jobs or hits a JS wall.
3. **Tier 3 — Firecrawl (`/v1/scrape`):** optional last-resort markdown scrape via [lib/firecrawl.mjs](lib/firecrawl.mjs) when configured.

Click **+ Queue** on any scraped job to append it directly to `career-ops/data/pipeline.md` (with URL deduplication).

---

## Firecrawl Setup (Optional)

Firecrawl is only used as Tier 3 fallback in the URL scraper and as an optional pre-Playwright check during `career-ops/scan.mjs --verify`. Configure it from **Providers → Firecrawl Setup** or in root `.env`:

1. **Cloud API key:**
   ```env
   FIRECRAWL_API_KEY=fc-your-key
   # optional: FIRECRAWL_URL=https://api.firecrawl.dev
   ```
2. **Local Self-Hosted Firecrawl (Docker Auto-setup):**
   Click **Auto-setup Local Firecrawl (Docker)** in **Providers → Firecrawl Setup**. Requires `git`, `docker`, and `docker compose`. It clones `https://github.com/firecrawl/firecrawl.git` into `local-firecrawl/`, writes `local-firecrawl/.env` (`PORT=3002`, `HOST=0.0.0.0`, `USE_DB_AUTHENTICATION=false`), runs `docker compose up -d`, and writes `FIRECRAWL_URL=http://localhost:3002` to root `.env`.
3. **Manual / OS + Rust + C/C++ fallback:**
   If Docker auto-setup cannot run, use the platform commands (Linux `apt`/`dnf`/`pacman`, macOS Homebrew + Xcode CLT, Windows WSL2/PowerShell + VS Build Tools + `rustup`) in **Providers → Local Firecrawl Setup Commands** or [SETUP.md](SETUP.md).

---

## Features at a Glance

| Feature | How it works | Cost |
|---|---|---|
| **Find (`ops-scan`, `aio-scrape-ai`)** | `career-ops` scans `portals.yml` via `scan.mjs`; `ai-job-search` searches boards with AI. | Scan is free · AI search uses credits |
| **Verify Open (`ops-scan-verify`)** | Checks posting liveness during scan via ATS APIs, optional Firecrawl, and Playwright. | Free (or Firecrawl credits if configured) |
| **Providers & URL Scraper** | Manage providers and scrape any URL (direct → `agent-browser` → Firecrawl), then queue to `pipeline.md`. | Free (Firecrawl fallback optional) |
| **Score & Skip** | Ranks/evaluates jobs (home region first, then remote, then abroad); **Skip** syncs across `skipped.json`, `pipeline.md`, and `seen_jobs.json`. | Review uses AI · Skip is free |
| **Prepare (`aio-apply-ai`)** | Checks fit, asks clarifying questions in chat, and writes a tailored CV and cover letter PDF. | Uses AI |
| **Fill form (human review)** | `ops-fill-form` / `aio-fill-form`: fills fields and uploads PDFs, stopping before Submit. | Uses AI |
| **Auto-apply (opt-in)** | `ops-auto-apply`: after you verify a job, fills and submits automatically unless blocked by login/CAPTCHA/missing info. | Uses AI |
| **My profile & Best CV** | Upload/paste your **Base Resume** (`local-data/base-resume/`), sync facts across both tools ([control-center/profile-sync.mjs](control-center/profile-sync.mjs)), and build a 2-page general CV ([control-center/cv-build.mjs](control-center/cv-build.mjs)) via `lualatex` + `pdftotext`. | Base resume & sync are free · Best CV uses 1 AI step |
| **Applications & Resume Versions** | SQLite tracker (`local-data/job-search.db`) stores jobs, statuses, and per-company/per-job folders (`local-data/applications/<company>/<job>/resumes/vN_...`) with downloadable `v1`, `v2`, ... CVs. | Free |

More page-by-page details are in [control-center/README.md](control-center/README.md).

---

## Local Data & SQLite Tracking (`local-data/`)

All personal resumes, application records, and SQLite databases live under `local-data/` (explicitly excluded by [.gitignore](.gitignore) alongside `*.db` files so personal data is never committed):

- **SQLite Tracking (`local-data/job-search.db`):** [lib/tracking-db.mjs](lib/tracking-db.mjs) runs on `bun:sqlite` with automatic `node:sqlite` fallback on Node.js >=22.13, tracking discovered/applied jobs, statuses, and resume versions (`career-ops/tracker.mjs` also uses `node:sqlite`).
- **Base Resume Storage (`local-data/base-resume/`):** Upload or paste your base resume in **My profile → Base Resume**. Stored locally inside `local-data/` and never committed.
- **Per-Company / Per-Job Folders & Resume Versions (`local-data/applications/<company>/<job>/resumes/vN_...`):** Every tracked application gets its own git-ignored local folder storing `job.json` and every versioned resume sent to that job (`v1`, `v2`, ...), visible and downloadable in **Applications**.

---

## If a tool is missing (Fallbacks)

- **Bun unavailable:**
  Install Bun (`curl -fsSL https://bun.sh/install | bash` on Linux/macOS, or `powershell -ExecutionPolicy Bypass -c "irm https://bun.sh/install.ps1 | iex"` on Windows), **or** run directly with Node.js 22.13+:
  ```bash
  node control-center/server.mjs
  node career-ops/scan.mjs
  node career-ops/scan.mjs --verify
  ```
- **`agy` unavailable:**
  Switch to Claude Code:
  ```bash
  AGENT_PROVIDER=claude bun run start
  # or with Node:
  AGENT_PROVIDER=claude node control-center/server.mjs
  ```
  Or install the [Antigravity CLI (`agy`)](https://antigravity.google/cli) and authenticate once with `agy login`.
- **Docker unavailable for local Firecrawl:**
  Set a Cloud `FIRECRAWL_API_KEY` in root `.env` (or in **Providers → Firecrawl Setup**), or follow the manual OS / Rust / C-libs instructions in [SETUP.md](SETUP.md). Note that **Tier 1 (direct fetch / ATS APIs) and Tier 2 (`agent-browser`) still work without Firecrawl**.
- **`agent-browser` or `pdftotext` unavailable:**
  - `agent-browser` (Tier 2 JS-rendered URL scraping):
    ```bash
    bun add -g agent-browser
    # or: npm install -g agent-browser
    ```
  - `pdftotext` (Poppler, used by `cv-build.mjs` and PDF checks):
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

---

## Privacy & Safety

- Server binds to `127.0.0.1` only, checks `Host` headers against DNS rebinding, and uses a per-install token in `control-center/.token` (`0600`).
- Personal data (`local-data/`, `*.db`, `career-ops/`, `ai-job-search/`, `.env`, `local-firecrawl/`, `control-center/profile/`, `logs/`, `runs.jsonl`, `skipped.json`, `providers.json`, `backups/`, `cvbuild/`, `.token`) is excluded by [.gitignore](.gitignore).

## License

[MIT](LICENSE)
