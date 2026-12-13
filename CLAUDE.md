# Job Search Control

A local dashboard (`control-center/`, Node, no dependencies) that drives two separate tools. Each tool is cloned next to `control-center/`:
- `career-ops/`
- `ai-job-search/`

These tools are not part of this repo, and the `.gitignore` excludes them.

- **Setup:** when the user asks to set this up, install it, or get started, follow [SETUP.md](SETUP.md) step by step.
- **Running:** `node control-center/server.mjs`, then open http://localhost:4600.
- **Personal data** lives in:
  - both tool folders
  - `control-center/profile/`, `logs/`, `runs.jsonl`, `skipped.json` and `backups/`
  - `control-center/.token`

  Never commit these.
- **Never submit a job application.** The user always presses Submit.
