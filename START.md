# Start here

Instructions for an AI agent that sets this tool up for one person. Run the commands yourself.
Stop and ask the person when a step needs their input. Do the steps in order.

Rules for the whole setup:

- Use only facts the person gives you. Never invent or inflate an employer, date, number or skill.
- Profiles stay in `agents/`, which is a separate private git repo. Never add them to this repo.
- Nothing is submitted until the person says "go live" (step 8).

In the commands, `<id>` is a short lowercase id such as `alex`. Run every command from `tools/`.

## 1. Install

Needs git, Node 22 or newer, and Google Chrome.

```bash
cd tools
npm install
npx playwright install chromium
npm run build
npm test
```

## 2. Take the CV

Ask for the current CV (PDF or text) and the LinkedIn address. Read everything you can from them.

## 3. Interview

Ask in short batches, and only for what the CV does not say:

- Name, email, phone with country code, location, links
- Job titles, keywords, locations, remote or office, time zone
- Visa sponsorship, work authorization, notice period, minimum and expected salary
- For each job: what they did, with real numbers (scale, %, money, time, team size)
- Companies or kinds of job to avoid

## 4. Create the private profile

```bash
node dist/cli.js init <id> --name "<name>" --email "<email>" --phone "<phone>" \
  --location "<city>" --country "<country>" --timezone "<Area/City>" \
  --titles "<a,b>" --keywords "<a,b>" --locations "<a,b>"
```

Add `--sponsorship` if they need a visa sponsor. This makes `agents/` a private git repo on this computer.

Then fill in:

| File in `agents/<id>/` | What goes in it |
|---|---|
| `cv/profile.yaml` | The full CV. Copy the format of `tools/fixtures/agents/alex-qa/cv/profile.yaml`. Every bullet needs an `id`. Use `claim_status: verified` only for claims the person confirmed, otherwise `needs_user`. |
| `memory/preferences.yaml` | Titles, keywords, locations, `exclude_companies`, `exclude_titles` |
| `memory/easy_apply.yaml` | Copy from `easy_apply.yaml.example`. Answers for application forms, each confirmed by the person. Not tracked by git. |

Show the person the summary and every bullet. Change what they correct. Continue only when they approve.

## 5. Check and generate

```bash
node dist/cli.js --person <id> validate --strict --json
node dist/cli.js --person <id> generate
node dist/cli.js --person <id> audit-artifact --json
```

Both JSON results must say `"ok": true`. Show the person the CV in `agents/<id>/output/`.

## 6. Save

```bash
git -C ../agents add -A && git -C ../agents commit -m "Complete profile"
```

Do this after each later change too. The history stays on this computer only, so tell the person to
include the folder in their normal backup.

## 7. Dry run

```bash
node dist/cli.js --person <id> login
CV_AGENT_LINKEDIN_SEARCH=1 node dist/cli.js --person <id> sweep --json
node dist/cli.js --person <id> auto-apply --mode dry_run --json
```

The person signs in to LinkedIn themselves in the window that opens. If a result says `needs_llm`, run
`llm-pending --json`, then answer each request with `llm-answer --id <request> --file <json>`, using only
facts from the profile. Show the person which jobs it found and what it would do. Adjust
`preferences.yaml` and repeat until the matches look right.

## 8. Go live (only when the person asks)

Tell them first: LinkedIn does not allow automation and can restrict an account that uses it. This is
their decision.

In `agents/<id>/agent.yaml` set `auto_apply.live: true`, `auto_apply.mode: auto` and a low `daily_cap`
such as 3. Run once and check the results together:

```bash
CV_AGENT_LINKEDIN_SEARCH=1 CV_AGENT_LIVE_ADAPTER=1 node dist/cli.js --person <id> auto-apply --live --json
```

It submits a LinkedIn Easy Apply form only when every question has an answer in `easy_apply.yaml`.
Everything else comes back to the person.

For a daily run on a Mac, set `schedule.enabled: true`, then:

```bash
node dist/cli.js --person <id> schedule install --yes
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.cv-agent.cron.<id>.plist
```

On other systems use `node dist/cli.js --person <id> schedule export --format crontab`.

To stop everything at once, create an empty file `agents/<id>/STOP`.

## Update the tool later

```bash
git pull && cd tools && npm install && npm run build
```

Updates never touch `agents/`.
