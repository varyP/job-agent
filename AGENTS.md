# Job agent: instructions for AI agents

- **First-time setup:** follow [START.md](START.md).
- **Working for a person:** load `agents/<id>/AGENTS.md`, `agents/<id>/agent.yaml` and `agents/<id>/cv/profile.yaml` first.
- **Private data:** `agents/` is a separate private git repo. Commit profile changes there with `git -C agents ...`. Never copy names, emails, CV text or application records into this repo. Tests use the invented people in `tools/fixtures/agents/`.
- **Identity isolation:** never mix one person's profile, records or CV with another's.
- **CLI:** `cv-agent --person <id> <cmd>`, from `tools/` after `npm install && npm run build`. Commands that change something need `--person` when 2 or more people are registered.
- **Scripts first:** use `sweep --json`, `approve`, `auto-apply --json`, `cron --json`, `llm-pending` and `llm-answer` before any free-form model work.
- **Never** invent CV facts, bypass a captcha, or submit live unless the person asked for it.
