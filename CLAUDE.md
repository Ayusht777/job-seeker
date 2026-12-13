# Job Search Control

A local dashboard (`control-center/`, Bun or Node.js, zero external npm dependencies) with scraping helpers in `lib/` that drives two separate tools. Each tool is cloned next to `control-center/`:
- `career-ops/`
- `ai-job-search/`

These tools are not part of this repo, and the `.gitignore` excludes them.

- **Setup:** when the user asks to set this up, install it, or get started, follow [SETUP.md](SETUP.md) step by step.
- **Running:** `bun run start` (or `bun run control-center/server.mjs`), then open http://localhost:4600. Set `AGENT_PROVIDER=agy|claude` if needed (defaults to `agy` when `agy` is on `PATH` and `claude` is not).
- **Personal data** lives in:
  - both tool folders and `.env`
  - `control-center/profile/`, `logs/`, `runs.jsonl`, `skipped.json`, `providers.json` and `backups/`
  - `control-center/.token`

  Never commit these.
- **Human-in-the-loop by default:** standard form fillers (`ops-fill-form`, `aio-fill-form`) never submit an application — the user reviews and presses Submit. Only the explicit opt-in `ops-auto-apply` action submits a job the user has already verified.
