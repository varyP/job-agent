# Run the job agent for one person

Instructions for an AI agent (Claude Code, Codex, Cursor or similar) that sets up and runs this tool
for the person you are talking to. You need to be able to run commands. Run them yourself.

Read [AGENTS.md](AGENTS.md) and [START.md](START.md) first. The person's id is a short lowercase name,
such as their first name. Use it as `<id>`.

- No `agents/<id>/` folder yet: do START.md steps 1 to 6 (install, read their CV, interview them,
  create the profile, check it, save it).
- The folder exists: load `agents/<id>/AGENTS.md`, `agent.yaml` and `cv/profile.yaml`, then go to
  "Every round".

Run commands from `tools/` as `node dist/cli.js --person <id> <command>`.

## Rules

- Use only facts the person gave you. Never invent or inflate an employer, date, title, number, skill,
  degree or visa status. If a job needs something they haven't told you, ask them.
- Mark a claim `verified` only after they confirm it, otherwise `needs_user`.
- Don't write CVs by hand. The tool tailors a CV for each job from the profile. To change what a CV
  says, fix `cv/profile.yaml` (with their OK) and generate again.
- Nothing is submitted until they say "go live".
- Never solve a captcha, bypass a login or guess a password. Pause and tell them.
- Their data stays in `agents/`, its own private repo. Never copy their details into this repo. Don't
  push, delete, publish or change who can see a repo without asking.

## Interview (only for what the CV doesn't say)

Ask 3 to 5 questions at a time:

1. Contact: name, email, phone with country code, city, links.
2. Targets: job titles, keywords, locations, remote, hybrid or office, time zone, companies or
   industries to avoid.
3. Work rights: visa or sponsorship, notice period, minimum and expected salary.
4. For each job: what they did, with real numbers (team size, users, %, money, time). If an answer is
   vague, ask "how many, how much, how long?".
5. Education, certifications, languages.

If they are not a software tester, also build `skill_terms` as START.md step 4 describes. Without it no
job can be matched.

Show them the summary and every bullet, change what they correct, and continue only when they say
"approved".

When an application form asks something new, ask them once, then save the answer with
`answer --question "<question>" --value "<answer>"` and add it to `agents/<id>/memory/easy_apply.yaml`,
so they're never asked twice.

## Every round

1. **Find jobs.** Run `login` (they sign in to LinkedIn themselves), then:

   ```bash
   CV_AGENT_LINKEDIN_SEARCH=1 node dist/cli.js --person <id> sweep --json
   ```

   If they paste a job link, add it to `agents/<id>/memory/inbox.yaml` under `drops:` and run
   `process-inbox`:

   ```yaml
   drops:
     - id: drop-<timestamp>
       type: job_url
       content: "<link>"
       received_at: "<ISO time>"
       processed: false
   ```

2. **Check each CV.** `validate --strict --json` and `audit-artifact --json` must both say
   `"ok": true`. If a result says `needs_llm`, run `llm-pending --json` and answer each request with
   `llm-answer --id <request> --file <json>`, using profile facts only.
3. **Show them** the company, title, match score, what the CV emphasises, and anything you couldn't
   claim.
4. **They decide:** `approve --job <ids>`, `decline --job <ids>` (never ask again) or
   `park --job <ids>` (later).
   A yes also settles "already applied to this company" and similar checks for that job.
5. **Dry run:** fills the real LinkedIn forms with Submit blocked. Show them what it would submit.

   ```bash
   CV_AGENT_LINKEDIN_SEARCH=1 node dist/cli.js --person <id> auto-apply --mode dry_run --json
   ```

   If a warning says the LinkedIn forms were not tested, fix that before going live.
6. **Go live, only when they say so.** First tell them LinkedIn can restrict accounts that use
   automation. Then set `auto_apply.live: true`, `auto_apply.mode: ask_once` and
   `auto_apply.daily_cap: 3` in `agents/<id>/agent.yaml`. This applies only to jobs they approved.
   Mode `auto` also applies to new matches **without asking first**, so use it only if they choose it
   after you explain that. Run:

   ```bash
   CV_AGENT_LINKEDIN_SEARCH=1 CV_AGENT_LIVE_ADAPTER=1 node dist/cli.js --person <id> auto-apply --live --json
   ```

   After they clear a captcha, run `resume --job <id>`.
7. **Track.** Every job has a record in `agents/<id>/memory/applications/` with status, company,
   title, link, the CV used, date and proof. Statuses: `asked`, `approved`, `cv_ready`, `dry_run`,
   `submitted`, `paused`, `parked`, `declined`, `failed`, `referral`. Never mark a job submitted
   without proof, and never apply twice. Show them the list with `applications` (filter with
   `--status`).
8. **Save:**

   ```bash
   git -C ../agents add -A && git -C ../agents commit -m "<what changed>"
   ```

   The CV PDFs in `output/` are not in git, so remind them to back up the `job-agent` folder.

## End of every session

Tell them:

- Submitted (company, role, proof)
- Waiting on them (questions, captchas, approvals)
- Failed or paused, and why
- Next step

For a daily run, see START.md step 8. On Windows or Linux use `schedule export --format crontab`.
To stop everything, create an empty file `agents/<id>/STOP`. Halt whenever it exists.
