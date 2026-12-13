# Job Search Control

A local dashboard (`control-center/`) that runs two open-source AI job-search tools from one place, with support for **Bun**, **Google Antigravity (`agy`)** or **Claude Code (`claude`)**, a **3-tier URL job scraper** (direct → `agent-browser` → Firecrawl), a **Providers** manager, and optional **Auto-apply** after review:

- **[career-ops](https://github.com/career-ops-hq/career-ops)** scans company job boards, scores each job and tracks your applications.
- **[ai-job-search](https://github.com/MadsLorentzen/ai-job-search)** finds and ranks jobs, then writes a tailored CV and cover letter for each one.

> **Human-in-the-loop by default:** **Fill form** (`ops-fill-form`, `aio-fill-form`) fills out forms and uploads PDFs, then stops before Submit so you review and send. After you verify a job, you can optionally use **Auto-apply** (`ops-auto-apply`), which fills and submits that approved job automatically (stopping only for logins, CAPTCHAs, or missing required fields).

---

## Feature List

| Feature | How it works | Cost |
|---|---|---|
| **Find (`ops-scan`, `aio-scrape-ai`)** | `career-ops` scans company boards via `scan.mjs` (free); `ai-job-search` searches boards with AI. | Scan is free · AI search uses credits |
| **Verify Open (`ops-scan-verify`)** | Checks postings during scan via ATS APIs, optional Firecrawl ([lib/firecrawl.mjs](lib/firecrawl.mjs)), and Playwright. | Free (or Firecrawl credits if configured) |
| **Providers & 3-Tier URL Scraper** | Manage third-party job providers (Greenhouse, Lever, Ashby, LinkedIn, Naukri, Wellfound, custom) and scrape any URL in 3 tiers: **1) Direct fetch / ATS JSON API** → **2) Local `agent-browser`** → **3) Firecrawl**. Queue found jobs straight into `career-ops/data/pipeline.md`. | Free (Firecrawl only as fallback if configured) |
| **Score & Shortlist** | AI ranks/evaluates jobs against your CV/profile; dashboard sorts by region (`INDIA_RE` first, then remote, then abroad). | Uses AI |
| **Skip / Bring back** | Hides unwanted jobs in `control-center/skipped.json` and syncs skips back into both `career-ops/data/pipeline.md` and `ai-job-search/job_scraper/seen_jobs.json`. | Free |
| **Prepare (`aio-apply-ai`)** | Checks fit, asks clarifying questions in chat, and generates a tailored CV and cover letter PDF. | Uses AI |
| **Fill form (human review)** | Opens the application form in a browser, fills fields and uploads PDFs, and **stops before Submit**. | Uses AI |
| **Auto-apply (opt-in)** | `ops-auto-apply`: after you verify a job, fills and submits it automatically unless blocked by login/CAPTCHA/missing info. | Uses AI |
| **Track & Analytics** | Shows applications, statuses, scan history, and pipeline charts in one view. | Free |
| **My profile & Best CV** | Add skills/projects/certifications once (synced to both tools) or build a 2-page general CV (`cv-build.mjs`) compiled with `lualatex` and checked via `pdftotext`. | Profile sync is free · Best CV uses 1 AI step |
| **Live Connected Models** | Automatically queries `agy models` (for `agy`) or exposes Claude models (`opus`/`sonnet`/`haiku`), plus a `Smart` preset that picks fast vs. high-capability models per task. | Free |
| **AI usage** | Tracks run history and token/cost estimates across dashboard and local sessions. | Free |

---

## What Changed in This Setup

Compared to the upstream `job-search` dashboard:

1. **Bun Runtime & Root Scripts ([package.json](package.json)):**
   - Added `package.json` with `start`, `dev`, `scan`, and `scan:verify` running on **Bun**.
   - Updated [control-center/server.mjs](control-center/server.mjs) child spawns (`ops-scan`, `ops-liveness`, `ops-tracker`, etc.) from hardcoded `"node"` to `process.execPath` so child scripts inherit Bun automatically.
2. **Google Antigravity (`agy`) & Connected Model Discovery ([control-center/server.mjs](control-center/server.mjs), [control-center/index.html](control-center/index.html)):**
   - Added `AGENT_PROVIDER=agy|claude` support (auto-selects `agy` if `agy` is on `PATH` and `claude` is not).
   - Replaced hardcoded model options with live model discovery via `agy models` (`GET /api/actions` and `GET /api/models`), wired into the sidebar **AI model** selector and `pickModel()`.
   - Mapped session resume to `--conversation <id>` (reading `conversation_id || session_id`) and failed runs on non-zero exit or `status !== "SUCCESS"`.
3. **Providers Section & 3-Tier URL Scraper ([lib/job-scraper.mjs](lib/job-scraper.mjs), [lib/firecrawl.mjs](lib/firecrawl.mjs)):**
   - Added **Providers** tab (`GET/POST /api/providers`, saved in `control-center/providers.json`), `POST /api/scrape-url`, and `POST /api/queue-job`.
   - Scraper tries **Direct HTTP + Greenhouse/Lever/Ashby JSON APIs** first (no Firecrawl), falls back to **`agent-browser`**, and uses **Firecrawl** (`/v1/scrape`) only if both fail.
   - Wired `lib/firecrawl.mjs` into `verifyOffers()` inside `career-ops/scan.mjs` as a fast pre-Playwright check when `FIRECRAWL_API_KEY` or `FIRECRAWL_URL` is set.
4. **Opt-in Auto-Apply & Core Reliability Fixes:**
   - Added `ops-auto-apply` (**Auto-apply** button) next to **Fill form** for verified jobs.
   - Added `onPath()` (with Windows `PATHEXT` handling), `shutdown()` guard so `"stopping"` jobs stay `"stopped"`, `proc.on("error")` failure handling, scoped `## Pending` / escaped-pipe (`\|`) markdown table parsing, and `.agents/skills` symlinks for `career-ops` and `ai-job-search`.

---

## Requirements

- Linux or macOS (Windows `PATHEXT` path lookup is supported in `onPath()`, WSL recommended for full tooling)
- [Bun](https://bun.sh) (installed at `~/.bun/bin/bun`) or Node.js 22.13+
- Python 3.10+ (for `ai-job-search` tools)
- At least one AI CLI: **[Antigravity CLI (`agy`)](https://antigravity.google/cli)** or **[Claude Code (`claude`)](https://claude.com/claude-code)**
- `pdftotext` and LaTeX (`lualatex` / TinyTeX) for Best CV / PDF compilation
- Optional: `agent-browser` (installed globally via Bun and registered as an `agy` MCP server) and a `FIRECRAWL_API_KEY` (or self-hosted `FIRECRAWL_URL`)

---

## How to Run

### 1. Run with Bun (Recommended)

If Bun is not yet in your shell `PATH`:

```bash
export PATH="$HOME/.bun/bin:$PATH"
```

Start the dashboard from the repo root:

```bash
bun run start
# open http://localhost:4600
```

Other root scripts in [package.json](package.json):

```bash
bun run dev          # run dashboard with bun --watch
bun run scan         # run career-ops/scan.mjs
bun run scan:verify  # run career-ops/scan.mjs --verify
```

Custom port:

```bash
CC_PORT=4700 bun run start
```

### 2. Run with Antigravity (`agy`) vs Claude Code (`claude`)

The server checks `AGENT_PROVIDER`:
- **Auto-detected:** If `AGENT_PROVIDER` is unset, it uses `agy` when `agy` is on `PATH` and `claude` is not; otherwise it defaults to `claude`.
- **Force Antigravity (`agy`):**
  1. Authenticate once: `agy login`
  2. Check connected models: `agy models`
  3. Start the dashboard:
     ```bash
     AGENT_PROVIDER=agy bun run start
     ```
  Optional `agy` settings file or inline JSON:
  ```bash
  AGENT_PROVIDER=agy AGY_SETTINGS=/path/to/settings.json bun run start
  ```
- **Force Claude Code (`claude`):**
  1. Ensure `claude` is installed and signed in.
  2. Start the dashboard:
     ```bash
     AGENT_PROVIDER=claude bun run start
     ```

### 3. Enable Firecrawl & Complete Tool Onboarding (Optional / First-Time)

- **Firecrawl fallback (optional):** Create `.env` in the repo root:
  ```env
  FIRECRAWL_API_KEY=fc-your-key
  # or for self-hosted Firecrawl:
  # FIRECRAWL_URL=http://localhost:3002
  ```
- **Tool onboarding:** If you haven't set up your CV/profile and job boards inside `career-ops/` and `ai-job-search/` yet, follow [SETUP.md](SETUP.md) (for example, `career-ops/scan.mjs` requires `career-ops/portals.yml` from `career-ops` onboarding).

---

## Using the Dashboard

1. Open **http://localhost:4600**.
2. In the sidebar, confirm **AI model** shows your connected provider (`agy` or `claude`) and pick **Smart (recommended)** or a specific connected model.
3. **Find & scrape jobs:**
   - Use **career-ops → Find new jobs** (`ops-scan`) or **ai-job-search → Find jobs for me** (`aio-scrape-ai`).
   - Or open **Providers**, add any third-party job board/careers URL, click **Scrape**, and click **+ Queue** on jobs you want to add to `career-ops`.
4. **Review & apply:**
   - Run **Review** / **Let AI review my job list** and **Skip** anything you don't want.
   - Click **Fill form** to fill the application and review/submit it yourself, or click **Auto-apply** on a verified job to let the agent fill and submit it automatically.

More detail on existing pages is in [control-center/README.md](control-center/README.md).

---

## Privacy and Safety

- Binds to `127.0.0.1` only, with a per-install token in `control-center/.token` (`0600`) and host-header checks against DNS rebinding.
- Personal files (`career-ops/`, `ai-job-search/`, `control-center/profile/`, `logs/`, `runs.jsonl`, `skipped.json`, `providers.json`, `backups/`, `.token`) are excluded by [.gitignore](.gitignore).
- Text scraped from job pages is treated as untrusted data. Standard **Fill form** actions never click Submit; only the explicit **Auto-apply** (`ops-auto-apply`) action submits an application.

## Credits

Built on top of two MIT-licensed projects (cloned locally during setup, not committed to this repo):
- [career-ops](https://github.com/career-ops-hq/career-ops) by Santiago Fernández de Valderrama and contributors
- [ai-job-search](https://github.com/MadsLorentzen/ai-job-search) by Mads Lorentzen

## License

[MIT](LICENSE)
