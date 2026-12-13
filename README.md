# Job Search Control

A local dashboard that runs two open-source AI job-search tools from one place:

- **[career-ops](https://github.com/career-ops-hq/career-ops)** scans company job boards, scores each job and tracks your applications.
- **[ai-job-search](https://github.com/MadsLorentzen/ai-job-search)** finds and ranks jobs, then writes a tailored CV and cover letter for each one.

Both tools run on [Claude Code](https://claude.com/claude-code). With the dashboard you click buttons and chat in a side panel instead of typing commands in a terminal.

> **You always press Submit.** Claude finds jobs, scores them, writes your documents and fills in application forms, but it stops before the final button. You review the application and send it yourself.

## What you can do

| Step | What happens | Cost |
|---|---|---|
| **Find** | career-ops searches company job boards. ai-job-search has Claude search LinkedIn and other job sites. | Scan is free · search uses AI |
| **Score & sort** | Claude ranks every job against your profile. The best matches go to a shortlist, with jobs in your country first. | AI (Sonnet) |
| **Skip** | The ✕ button hides a job here and also removes it from both tools' queues, so neither tool spends AI on it again. You can undo it with *Bring back*. | Free |
| **Prepare** | Claude checks the fit, asks you a few questions, and writes a tailored CV and cover letter as PDFs. | AI |
| **Apply** | Claude fills in the job's application form in a browser window you can see. You press Submit. | AI (Sonnet) |
| **Track** | Applications, interviews and outcomes are shown in one place, with charts. | Free |
| **My profile** | Add a skill, project or certification once and it is written into both tools' profiles. Your existing text is never edited, and every addition can be undone. Facts you mention while chatting with Claude are saved too. | Free |
| **Best CV** | Writes your strongest general 2-page CV in one AI step, then compiles and checks it for free. | ≈ $0.12–0.25 |
| **AI usage** | Shows the estimated cost of every task and session, plus a model switch: *Smart* (Sonnet for routine work), *Always Opus* or *Always Sonnet*. | Free |

A typical application (prepare + fill the form) costs about **$2–3** at API prices. On a Claude subscription it counts against your plan's limits instead.

## Requirements

- macOS or Linux (Windows should work through WSL; it is untested)
- [Node.js](https://nodejs.org) 22.13 or newer
- Python 3.10 or newer
- [Claude Code](https://claude.com/claude-code), signed in with a Claude plan or an API key
- LaTeX (TinyTeX is enough), used to compile CVs into PDFs
- Playwright browser tools for Claude Code, used to fill application forms

## Setup

### The easy way: let Claude set it up

```bash
git clone https://github.com/jayjoshi-dev/job-search.git
cd job-search
claude
```

Then type **"set this up for me"**. Claude follows [SETUP.md](SETUP.md): it checks what's installed, downloads both tools, walks you through your profile (CV, target roles, location, salary) and starts the dashboard.

### By hand

```bash
git clone https://github.com/jayjoshi-dev/job-search.git
cd job-search

# the two tools go next to control-center/, with these exact folder names
git clone https://github.com/career-ops-hq/career-ops.git
git clone https://github.com/MadsLorentzen/ai-job-search.git
```

Next, follow each tool's own setup:

- **career-ops:** run `cd career-ops && npm install && npx playwright install chromium`, then open `claude` there and run `/career-ops` to go through its onboarding (CV, profile, job boards).
- **ai-job-search:** follow [its SETUP.md](https://github.com/MadsLorentzen/ai-job-search/blob/main/SETUP.md) (Python, Bun, TinyTeX), then open `claude` there and fill in your profile.

Then start the dashboard:

```bash
node control-center/server.mjs
# open http://localhost:4600
```

The dashboard has no dependencies of its own, so there is no `npm install` step for it.

## Using it

1. Open **http://localhost:4600**. The **Overview** page shows what's running, suggests a next step and shows your progress (Search → Shortlist → Review → Apply → Interview).
2. Buttons marked **Free** run scripts on your computer. Buttons marked **Uses AI** open a chat with Claude in the side panel.
3. When Claude needs an answer, the panel shows **Your turn**. Type your reply or tap a quick reply.
4. Press **Finish** when you're done with a chat. This also closes any browser window Claude opened.
5. A good first run:
   - **career-ops → Find new jobs**
   - **Let AI review my job list**
   - skip the jobs you don't want
   - **ai-job-search → Prepare an application** for a top job
   - **Fill the application form**
   - review the form and press Submit yourself.

More detail on each page is in [control-center/README.md](control-center/README.md).

### Settings

- **Port:** `CC_PORT=4700 node control-center/server.mjs`
- **Home country:** jobs are sorted with India first, then remote, then abroad. To use another country, change `INDIA_RE` in `control-center/server.mjs` to your country's cities.
- **AI model and permissions:** set these in the dashboard's sidebar.

## Privacy and safety

- Everything runs on your computer. The server only accepts connections from `127.0.0.1`, and every request must carry a random token that the page includes automatically.
- Your CV, profile, application history and chat logs stay in your local folders. The `.gitignore` keeps them out of git, so you can fork this repo without publishing your data.
- Text on job pages is treated as data, never as instructions to Claude.
- Claude never creates accounts, never enters passwords and never presses Submit.

## Credits

This dashboard is a layer on top of two MIT-licensed projects:
- [career-ops](https://github.com/career-ops-hq/career-ops) by Santiago Fernández de Valderrama and contributors
- [ai-job-search](https://github.com/MadsLorentzen/ai-job-search) by Mads Lorentzen

Neither tool's code is included here. You download them during setup.

## License

[MIT](LICENSE)
