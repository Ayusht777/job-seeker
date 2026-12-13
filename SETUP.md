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

## 6. Firecrawl setup (optional Tier 3 scraper & `--verify` check)

The **Providers** URL scraper ([lib/job-scraper.mjs](lib/job-scraper.mjs)) runs **1) Direct HTTP / ATS API** → **2) Local `agent-browser`** → **3) Firecrawl**. Firecrawl is optional and configured via **Providers → Firecrawl Setup** or root `.env`:

1. **Cloud API key:**
   Save `FIRECRAWL_API_KEY=fc-...` (and optionally `FIRECRAWL_URL=https://api.firecrawl.dev`) in **Providers → Firecrawl Setup** or in root `.env` (`chmod 600 .env`).
2. **Local Self-Hosted Firecrawl (Docker Auto-setup):**
   Click **Auto-setup Local Firecrawl (Docker)** in **Providers → Firecrawl Setup** (requires `git`, `docker`, `docker compose`). It clones `https://github.com/firecrawl/firecrawl.git` into `local-firecrawl/`, writes `local-firecrawl/.env` (`PORT=3002`, `HOST=0.0.0.0`, `USE_DB_AUTHENTICATION=false`), starts `docker compose up -d`, and writes `FIRECRAWL_URL=http://localhost:3002` to root `.env`.
3. **Manual OS, Rust, and C/C++ prerequisites (Docker or native builds of `html-to-markdown`, `playwright`, `pdf`, `bullmq` / Redis / Postgres):**
   - **Linux:**
     - *Debian / Ubuntu:*
       ```bash
       sudo apt-get update && sudo apt-get install -y build-essential pkg-config libssl-dev clang cmake libpq-dev git curl docker.io docker-compose-v2
       curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
       ```
     - *Fedora / RHEL:*
       ```bash
       sudo dnf install -y gcc gcc-c++ make pkgconf-pkg-config openssl-devel clang cmake postgresql-devel git curl docker docker-compose-plugin
       curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
       ```
     - *Arch Linux:*
       ```bash
       sudo pacman -Syu --needed base-devel pkgconf openssl clang cmake postgresql-libs git curl docker docker-compose
       curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
       ```
   - **macOS:**
     ```bash
     xcode-select --install
     brew install pkg-config openssl@3 cmake postgresql@16 git
     brew install --cask docker   # or Colima: brew install docker docker-compose colima && colima start
     curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
     ```
   - **Windows:**
     - *WSL2 (recommended):* `wsl --install -d Ubuntu` with Docker Desktop WSL 2 engine, then run the Debian/Ubuntu steps.
     - *Native PowerShell:*
       ```powershell
       winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
       winget install Kitware.CMake LLVM.LLVM ShiningLight.OpenSSL.Dev Git.Git Rustlang.Rustup Docker.DockerDesktop
       rustup default stable-msvc
       ```
   - Then clone & start manually:
     ```bash
     git clone https://github.com/firecrawl/firecrawl.git local-firecrawl
     printf "PORT=3002\nHOST=0.0.0.0\nUSE_DB_AUTHENTICATION=false\n" > local-firecrawl/.env
     cd local-firecrawl && docker compose up -d
     ```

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
