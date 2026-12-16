# CV & Job Agent Tools (`cv-agent`)

Multi-person script-first CLI for CV tailoring, job discovery, ATS auto-apply, and cron scheduling. Commands that change something require `--person <id>` when 2+ people exist.

```bash
npm install
npm run build
npm test
```

## Quick start

```bash
npx cv-agent people --json
npx cv-agent init <id> --name "Full Name" --email ... --phone +65...
npx cv-agent --person <id> sweep --json
npx cv-agent --person <id> approve --job <id1>,<id2> --json
npx cv-agent --person <id> auto-apply --mode ask_once --json
npx cv-agent cron --all --json
npx cv-agent schedule export --format launchd --person <id>
```

## External LLM orchestration (Muse, Claude, Gemini)

When `llm.provider` is `external` or `muse` (without `MUSE_BASE_URL`), scripts defer LLM-only tasks to `output/llm/requests/*.json` and exit with code `11` (`needs_llm`):

```bash
npx cv-agent --person <id> llm-pending --json
npx cv-agent --person <id> llm-answer --id <request-id> --file answer.json --json
```

## Browser profile cleanup

Each person uses an isolated profile under `~/.cv-agent/<id>/` (or `browser_root` in `agent.yaml`):

```bash
npx cv-agent --person <id> browser-cleanup --kill-chrome
```
