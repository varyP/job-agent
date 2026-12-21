# Job agent

Finds jobs, tailors your CV to each one, and fills in applications. It runs on your own computer.

**To use it:** you need Git, Node.js 22 or newer, Google Chrome, and an AI agent that can run
commands (Claude Code, Codex, Cursor or similar). Send your agent:

> Clone https://github.com/varyP/job-agent and follow PROMPT.md to set it up and run it for me.

Your agent asks for your CV and the facts it needs, tailors a CV for each job, applies only after you
say "go live", and keeps track of every application.

Keep your personal profile repo private if you back it up online.

## What is where

| Path | Contents |
|---|---|
| `PROMPT.md` | What your AI agent follows: interview, tailored CVs, applying, tracking |
| `START.md` | Setup, step by step |
| `tools/` | The `cv-agent` command line tool ([README](tools/README.md)) |
| `dashboard/` | Optional local web view of the job queue |
| `agents/` | Your profile. A separate private git repo: this repo ignores it |

## Your data stays yours

`cv-agent init` makes `agents/` its own git repo. Your profile and application history are tracked there.
Passwords and form answers are ignored there too. A check runs before each push to this repo and stops it
if it finds personal data.
