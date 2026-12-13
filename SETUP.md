# Setup Guide

Step-by-step setup for **Job Search Control** (for both human users and AI coding assistants running setup).

## Ground rules

- **Ask before installing system-wide packages** (Homebrew, apt/dnf/pacman, TinyTeX, Docker, Rust, global packages). Explain what each package is for.
- **Never invent candidate facts.** CV details, skills, salary, and location must come from the candidate's CV or direct input.
- **Never commit personal data.** [.gitignore](.gitignore) excludes `local-data/`, `*.db`, `career-ops/`, `ai-job-search/`, `.env`, `local-firecrawl/`, and runtime files in `control-center/`. Never force-add them.
- **Human-in-the-loop by default.** Standard form fillers (`ops-fill-form`, `aio-fill-form`) stop before Submit. Only the explicit **Auto-apply** (`ops-auto-apply`) action submits a job the user has already verified.

---

## 1. Check prerequisites

```bash
bun --version        # recommended runtime (or Node.js 22.13+)
node --version       # fallback runtime (>= 22.13) and career-ops tooling
python3 --version    # >= 3.10 (for ai-job-search tools)
git --version
agy --version        # Antigravity CLI (or claude --version for Claude Code)
lualatex --version   # LaTeX for CV PDFs
pdftotext -v         # Poppler, for CV page-fill & ATS checks
```

Recommended installs:
- **Bun:** `curl -fsSL https://bun.sh/install | bash` (Windows PowerShell: `powershell -ExecutionPolicy Bypass -c "irm https://bun.sh/install.ps1 | iex"` or `winget install Oven-sh.Bun`)
- **AI CLI (at least one):**
  - **Antigravity (`agy`):** install `agy` and run `agy login` (verify with `agy models`)
  - **Claude Code (`claude`):** `npm install -g @anthropic-ai/claude-code`
- **Browser tools:**
  - `bun add -g agent-browser` (used by Tier 2 of the Providers URL scraper)
  - For Claude Code form filling: `claude mcp add playwright -- npx @playwright/mcp@latest`
- **LaTeX & `pdftotext`:** follow the TinyTeX / MiKTeX section in `ai-job-search/SETUP.md` for `lualatex`, and install Poppler for `pdftotext` (see Fallbacks below).

---

## 2. Clone the two tools

From the repo root (next to `control-center/`), clone with these exact folder names:

```bash
git clone https://github.com/career-ops-hq/career-ops.git
git clone https://github.com/MadsLorentzen/ai-job-search.git
```

If both folders already exist, run `git pull` inside each instead.

---

## 3. Set up each tool

**career-ops**
1. Install dependencies and Playwright Chromium:
   ```bash
   cd career-ops && npm install && npx playwright install chromium
   ```
2. Read `career-ops/README.md` and `career-ops/CLAUDE.md`, then run onboarding to create `cv.md`, `config/profile.yml`, `modes/_profile.md`, and `portals.yml`.
3. Verify with:
   ```bash
   node doctor.mjs
   ```

**ai-job-search**
1. Follow `ai-job-search/SETUP.md` (Python packages, Bun, LaTeX/TinyTeX, smoke tests).
2. Populate the candidate profile in `ai-job-search/CLAUDE.md`, `ai-job-search/.claude/skills/job-application-assistant/01-candidate-profile.md`, and the master CV in `ai-job-search/cv/`.

Collect candidate details once (CV, target roles, locations/relocation, minimum salary, work authorization, notice period, target skills, deal-breakers) and reuse them across both tools.

---

## 4. Set the home country

The dashboard sorts jobs by home country first, then remote, then abroad (`INDIA_RE` in [control-center/server.mjs](control-center/server.mjs) and `"India"` labels in [control-center/index.html](control-center/index.html)). Update those if the candidate is based outside India.

---

## 5. Start the dashboard

From the repository root:

```bash
bun run start        # dashboard at http://localhost:4600
# or watch mode:
bun run dev
# or portal scan:
bun run scan
bun run scan:verify
```

To select the AI provider explicitly or change the port:

```bash
AGENT_PROVIDER=agy bun run start
# or
AGENT_PROVIDER=claude CC_PORT=4700 bun run start
```

Verify the server responds:

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4600/
# expect 200
```

### Local Tracking & Base Resume (`local-data/`)

All tracking state and uploaded resumes are stored locally under `local-data/` (excluded by [.gitignore](.gitignore) along with `*.db` so personal resumes are never committed):

- **SQLite Tracking (`local-data/job-search.db`):** Powered by `bun:sqlite` in [lib/tracking-db.mjs](lib/tracking-db.mjs) (with `node:sqlite` fallback on Node.js >=22.13), tracking discovered/applied jobs, statuses, and resume versions (`career-ops/tracker.mjs` also uses `node:sqlite`).
- **Base Resume (`local-data/base-resume/`):** Upload or paste your base resume in **My profile → Base Resume**.
- **Per-Company / Per-Job Folders (`local-data/applications/<company>/<job>/resumes/vN_...`):** Every tracked application gets its own git-ignored local folder containing `job.json` and every versioned resume sent to that role (`v1`, `v2`, ...), visible and downloadable in **Applications**.

---

## 6. Firecrawl setup (optional Tier 3 scraper)

The **Providers** URL scraper ([lib/job-scraper.mjs](lib/job-scraper.mjs)) runs **1) Direct HTTP / ATS API** → **2) Local `agent-browser`** → **3) Firecrawl**. Firecrawl is optional. Pick a mode in **Providers → Firecrawl Setup** (persisted in SQLite and root `.env`, `chmod 600`) or set it directly in `.env`:

| Mode | Behaviour |
|---|---|
| `local` | POST `FIRECRAWL_LOCAL_URL` (default `http://localhost:3002`) `/v2/scrape`; `/v1/scrape` is tried only on a 404. |
| `cloud` | POST `FIRECRAWL_URL` (default `https://api.firecrawl.dev`) `/v2/scrape` with `Authorization: Bearer FIRECRAWL_API_KEY`; `/v1/scrape` only on a 404. |
| `auto` (recommended) | Try Local v2 first; if it is unreachable or errors **and** a key is set, fall back to Cloud v2 automatically. |
| `none` | Firecrawl disabled. |

`FIRECRAWL_CLOUD` records the cloud usage policy: `auto` (default), `search` (cloud only for search), or `off` (never call cloud).

```env
FIRECRAWL_MODE=auto
FIRECRAWL_LOCAL_URL=http://localhost:3002
FIRECRAWL_URL=https://api.firecrawl.dev
FIRECRAWL_API_KEY=fc-...
FIRECRAWL_CLOUD=auto
```

### Cloud only

Set **Mode = Cloud**, paste `FIRECRAWL_API_KEY`, and click **Test connection**. No local process is needed.

### Local v2 (no Docker, no host installation by the dashboard)

The dashboard never runs `cargo install`, Docker, or any installer for you. To self-host:

1. **Prerequisites:** Rust (`cargo`) plus a C compiler/linker.
   ```bash
   # Debian / Ubuntu
   sudo apt-get update && sudo apt-get install -y build-essential pkg-config libssl-dev curl
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y && source "$HOME/.cargo/env"

   # macOS
   xcode-select --install && brew install pkg-config openssl@3
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y && source "$HOME/.cargo/env"

   # Windows (PowerShell)
   winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
   winget install Rustlang.Rustup && rustup default stable-msvc
   ```
2. **Install and serve:**
   ```bash
   cargo install firecrawl-local
   firecrawl-local serve            # http://localhost:3002
   ```
3. In **Providers → Firecrawl Setup**, set **Mode = Local v2** (or **Auto**) and keep `FIRECRAWL_LOCAL_URL=http://localhost:3002`, then click **Test connection**.

The same commands are available under **Install firecrawl-local (No Docker)** in the dashboard.

---

## 7. If a tool is missing (Fallbacks)

- **Bun unavailable:**
  Install Bun (`curl -fsSL https://bun.sh/install | bash`), or fall back to Node.js 22.13+:
  ```bash
  node control-center/server.mjs
  node career-ops/scan.mjs
  node career-ops/scan.mjs --verify
  ```
- **`agy` unavailable:**
  Use Claude Code instead (`AGENT_PROVIDER=claude bun run start` or `AGENT_PROVIDER=claude node control-center/server.mjs`), or install `agy` and run `agy login`.
- **Docker unavailable for local Firecrawl:**
  Use a Cloud `FIRECRAWL_API_KEY` in `.env` / **Providers → Firecrawl Setup**, or run the manual OS/Rust/C-libs setup above. Direct fetch (Tier 1) and `agent-browser` (Tier 2) continue working without Firecrawl.
- **`agent-browser` or `pdftotext` unavailable:**
  - `agent-browser`: `bun add -g agent-browser` (or `npm install -g agent-browser`)
  - `pdftotext` (Poppler): `sudo apt-get install -y poppler-utils` (Debian/Ubuntu), `sudo dnf install -y poppler-utils` (Fedora), `sudo pacman -S --needed poppler` (Arch), `brew install poppler` (macOS), or `winget install oschwartz10612.Poppler` (Windows).

---

## 8. Hand over

- Free actions (`Find new jobs`, `Still open?`, `Skip`, `Providers` Tier 1/2 scrape) spend zero AI credits. AI actions stream in the side panel.
- Recommended workflow: **Find new jobs** (or **Providers → Scrape → + Queue**) → **Let AI review my job list** → **Skip** unwanted roles → **Prepare an application** / **Fill form** → review and press **Submit** yourself (or use opt-in **Auto-apply** only on jobs you already verified).
- See [control-center/README.md](control-center/README.md) for page-by-page reference.
