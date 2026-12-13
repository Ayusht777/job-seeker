# Setup guide (for Claude)

This file is written for Claude Code. When the user asks you to set this project up, follow these steps in order. Talk to the user in plain, non-technical language: they may never have used a terminal.

## Ground rules

- **Ask before you install anything system-wide**, such as Homebrew packages, TinyTeX or global npm packages. Tell the user what it is for and roughly how big it is.
- **Never invent facts about the user.** Their CV, skills, salary and location must come from them, from a CV file they give you, or from their LinkedIn profile if they paste it.
- **Never commit personal data.** The `.gitignore` already excludes both tool folders, the logs and the profile files. Don't change that, and don't use `git add -f`.
- **Never submit a job application.** This applies during setup and at every other time.
- If a step fails, show the user the error in a sentence and fix it before moving on. Don't skip steps silently.

## 1. Check prerequisites

Run these and summarise what's missing in one short list:

```bash
node --version      # need 22.13 or newer
python3 --version   # need 3.10 or newer
git --version
claude --version    # Claude Code
bun --version       # optional, used by ai-job-search's scrapers
lualatex --version  # LaTeX, for CV PDFs
```

Install what's missing, after asking the user first:
- **Node:** `brew install node` on macOS, or nvm.
- **Python:** `brew install python`.
- **Bun:** `curl -fsSL https://bun.sh/install | bash`.
- **LaTeX:** follow the TinyTeX section of ai-job-search's `SETUP.md` (step 3 below). It includes the `tlmgr install …` package list the CV template needs.

**Browser tools:** form filling needs Playwright tools in Claude Code. Check with `claude mcp list`, or look for the Playwright plugin. If they're missing, help the user add the Playwright MCP server: `claude mcp add playwright -- npx @playwright/mcp@latest`.

## 2. Download the two tools

From the repo root, which contains `control-center/`, clone them **with these exact folder names**, because the dashboard looks for them there:

```bash
git clone https://github.com/career-ops-hq/career-ops.git
git clone https://github.com/MadsLorentzen/ai-job-search.git
```

If the folders already exist, leave them alone and run `git pull` in each.

## 3. Set up each tool

Each tool has its own setup docs. Read them and follow them; they are the source of truth and change over time.

**career-ops**
1. Run `cd career-ops && npm install && npx playwright install chromium`.
2. Read `career-ops/README.md` (the setup / "your turn" part) and `career-ops/CLAUDE.md`.
3. Run its onboarding. It creates `cv.md`, `config/profile.yml`, `modes/_profile.md` and `portals.yml`, using the user's CV and preferences.
4. Run `node doctor.mjs` and fix anything it reports.

**ai-job-search**
1. Follow `ai-job-search/SETUP.md`: Python packages, Bun, LaTeX and the smoke tests.
2. Fill in the candidate profile it describes: the profile section of `CLAUDE.md`, `.claude/skills/job-application-assistant/01-candidate-profile.md`, and the master CV in `cv/`.
3. Set up the job sites it searches, as its docs describe.

**Collect the user's details once and reuse them for both tools.** Ask for:
- their CV (a PDF or pasted text);
- target roles;
- locations, and whether they would relocate;
- a minimum salary;
- work authorisation;
- notice period;
- skills they want to learn;
- deal-breakers.

Don't ask for anything you can read from their CV.

## 4. Set the home country

The dashboard sorts jobs by home country first, then remote, then abroad. The default is India: see `INDIA_RE` in `control-center/server.mjs` and the `"India"` labels in `control-center/index.html`. If the user lives somewhere else, ask whether they want this changed. If they do, replace the city list with their country's main cities and change the labels.

## 5. Start the dashboard

```bash
node control-center/server.mjs
```

It prints `Job Search Control Center → http://localhost:4600`. Check that it works:
1. `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:4600/` should print `200`.
2. Open the page for the user with `open http://localhost:4600` on macOS or `xdg-open` on Linux.

If port 4600 is busy, use `CC_PORT=4700 node control-center/server.mjs`.

Optional: if the user wants it running in the background or starting at login, offer a `nohup` command or a launchd/systemd entry, and explain how to stop it.

## 6. Hand over

Tell the user, in a few lines:
- Free buttons cost nothing. **Uses AI** buttons use their Claude plan or API credits.
- A good first run:
  - Find new jobs (career-ops)
  - Let AI review my job list
  - skip unwanted jobs
  - Prepare an application (ai-job-search)
  - Fill the application form
  - they review it and press Submit themselves.
- They can add skills and projects on the **My profile** page, and both tools get them.
- `control-center/README.md` explains every page.
