# Job agent

Finds jobs, tailors your CV to each one, and fills in applications. It runs on your own computer.

**Setting it up?** Give [START.md](START.md) to your AI agent (Claude Code, Codex, Cursor or similar).

## What is where

| Path | Contents |
|---|---|
| `START.md` | Setup, step by step |
| `tools/` | The `cv-agent` command line tool ([README](tools/README.md)) |
| `dashboard/` | Optional local web view of the job queue |
| `agents/` | Your profile. A separate private git repo: this repo ignores it |

## Your data stays yours

`cv-agent init` makes `agents/` its own git repo. Your profile and application history are tracked there.
Passwords and form answers are ignored there too. A check runs before each push to this repo and stops it
if it finds personal data.
