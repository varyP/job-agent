#!/usr/bin/env python3
"""List application records across one or all registered people.

Usage:
  python3 applications_list.py [--dir PATH | --person ID | --all] [--status S] [--applicant A]
  python3 applications_list.py [--dir PATH | --person ID] --index

One record per role. Mirrors tools/src/memory/applications.ts.
Requires PyYAML (see tools/python/requirements.txt).
"""
import argparse
import re
import subprocess
import sys
from pathlib import Path

import yaml

VALID_PERSON_RE = re.compile(r"^[a-z][a-z0-9-]{1,31}$")

REPO_ROOT = Path(__file__).resolve().parents[2]
AGENTS_DIR = REPO_ROOT / "agents"
STATUS_ORDER = [
    "submitted",
    "approved",
    "asked",
    "cv_ready",
    "referral",
    "paused",
    "parked",
    "declined",
    "failed",
    "dry_run",
]


def text(value):
    """Render a YAML scalar as text; None becomes ""."""
    if value is None:
        return ""
    return str(value)


def yaml_files(directory):
    if not directory.exists():
        return []
    return sorted(
        p for p in directory.iterdir() if p.is_file() and p.suffix in (".yaml", ".yml")
    )


def tracked_yaml_files(directory):
    """YAML files in `directory` that git tracks. Falls back to every file when
    git or the repo is unavailable, so local gitignored records never leak into
    committed INDEX.md."""
    if not directory.exists():
        return []
    try:
        out = subprocess.run(
            ["git", "-C", str(directory), "ls-files", "-z", "--", "*.yaml", "*.yml"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
    except (OSError, subprocess.CalledProcessError) as exc:
        print(f"WARN: git ls-files unavailable ({exc}); indexing all files", file=sys.stderr)
        return yaml_files(directory)
    names = {name for name in out.split("\0") if name and "/" not in name}
    return [p for p in yaml_files(directory) if p.name in names]


def load_records(paths, person_id=None):
    records = []
    for path in paths:
        try:
            rec = yaml.safe_load(path.read_text())
            if not isinstance(rec, dict):
                print(f"WARN: skipping {path.name}: not a mapping", file=sys.stderr)
                continue
        except Exception as exc:  # noqa: BLE001
            print(f"WARN: could not parse {path.name}: {exc}", file=sys.stderr)
            continue
        job_id = text(rec.get("job_id")).strip()
        company = text(rec.get("company")).strip()
        if not job_id or not company:
            print(f"WARN: skipping {path.name}: missing job_id or company", file=sys.stderr)
            continue
        rec["job_id"] = job_id
        rec["company"] = company
        status = rec.get("status")
        rec["status"] = status if isinstance(status, str) and status else "unknown"
        if person_id:
            rec["_person"] = person_id
        records.append(rec)
    return records


def status_rank(rec):
    try:
        return STATUS_ORDER.index(rec["status"])
    except ValueError:
        return len(STATUS_ORDER)


def sort_key(rec):
    return (
        status_rank(rec),
        rec["company"].lower(),
        text(rec.get("title")).lower(),
        rec["job_id"].lower(),
    )


def filter_records(records, status=None, applicant=None):
    if status:
        records = [r for r in records if r["status"].lower() == status.lower()]
    if applicant:
        records = [r for r in records if text(r.get("applicant")).lower() == applicant.lower()]
    return records


def render_table(records, show_person=False):
    rows = [
        (
            rec.get("_person", ""),
            rec["job_id"],
            rec["status"],
            rec["company"],
            text(rec.get("title")),
        )
        for rec in sorted(records, key=sort_key)
    ]
    w_person = max([len("person")] + [len(r[0]) for r in rows]) if show_person else 0
    w_job = max([len("job_id")] + [len(r[1]) for r in rows])
    w_status = max([len("status")] + [len(r[2]) for r in rows])
    w_company = max([len("company")] + [len(r[3]) for r in rows])
    w_title = max([len("title")] + [len(r[4]) for r in rows])

    if show_person:
        lines = [
            f"{'person':<{w_person}} {'job_id':<{w_job}} {'status':<{w_status}} {'company':<{w_company}} title",
            "-" * (w_person + w_job + w_status + w_company + w_title + 4),
        ]
        for person, job, status, company, title in rows:
            lines.append(
                f"{person:<{w_person}} {job:<{w_job}} {status:<{w_status}} {company:<{w_company}} {title}"
            )
    else:
        lines = [
            f"{'job_id':<{w_job}} {'status':<{w_status}} {'company':<{w_company}} title",
            "-" * (w_job + w_status + w_company + w_title + 3),
        ]
        for _, job, status, company, title in rows:
            lines.append(f"{job:<{w_job}} {status:<{w_status}} {company:<{w_company}} {title}")

    lines.append("")
    lines.append(f"Total: {len(records)} record{'' if len(records) == 1 else 's'}")
    return "\n".join(lines)


def md_cell(value):
    return text(value).replace("\\", "\\\\").replace("|", "\\|").replace("\n", " ").strip()


def render_index(records):
    lines = [
        "# Applications index",
        "",
        "Generated by `applications_list.py --index` from the git-tracked records only. One record",
        "per role; the YAML file is the source of truth. Statuses: submitted, approved,",
        "asked, cv_ready, referral, paused, parked, declined, failed, dry_run. See",
        "README.md for the rules.",
        "",
        "| Job | Company | Title | Status | Applicant | Pay | Applied |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for rec in sorted(records, key=sort_key):
        cells = [
            rec["job_id"],
            rec["company"],
            rec.get("title"),
            rec["status"],
            rec.get("applicant"),
            rec.get("pay"),
            text(rec.get("applied_at"))[:10],
        ]
        lines.append("| " + " | ".join(md_cell(c) for c in cells) + " |")
    lines.append("")
    lines.append(f"Total: {len(records)} records.")
    lines.append("")
    return "\n".join(lines)


def list_people_dirs(agents_dir=AGENTS_DIR):
    if not agents_dir.exists():
        return []
    out = []
    for entry in sorted(agents_dir.iterdir(), key=lambda p: p.name):
        if not entry.is_dir() or entry.name.startswith(("_", ".")):
            continue
        if (entry / "agent.yaml").exists():
            out.append((entry.name, entry / "memory" / "applications"))
    return out


def main(argv=None, default_dir=None):
    parser = argparse.ArgumentParser(description="List application records.")
    parser.add_argument("--dir", help="Applications directory path")
    parser.add_argument("--person", help="Registered person id under agents/")
    parser.add_argument("--all", action="store_true", help="List records across all registered people")
    parser.add_argument(
        "--index", action="store_true", help="Regenerate INDEX.md from git-tracked records"
    )
    parser.add_argument("--status", help="Filter by status")
    parser.add_argument("--applicant", help="Filter by applicant (case-insensitive)")
    args = parser.parse_args(argv)

    if args.all:
        if args.index:
            parser.error("--index cannot be combined with --all")
        all_records = []
        for pid, app_dir in list_people_dirs():
            all_records.extend(load_records(yaml_files(app_dir), person_id=pid))
        filtered = filter_records(all_records, args.status, args.applicant)
        print(render_table(filtered, show_person=True))
        return

    if args.dir:
        target_dir = Path(args.dir).resolve()
    elif args.person:
        if not VALID_PERSON_RE.match(args.person):
            parser.error(f"Invalid --person id: {args.person!r}")
        target_dir = AGENTS_DIR / args.person / "memory" / "applications"
    elif default_dir is not None:
        target_dir = Path(default_dir).resolve()
    else:
        parser.error("pass --person <id> or --dir <path>")

    if args.index:
        if args.status or args.applicant:
            parser.error("--index always covers every tracked record; drop --status/--applicant")
        records = load_records(tracked_yaml_files(target_dir))
        target_dir.mkdir(parents=True, exist_ok=True)
        (target_dir / "INDEX.md").write_text(render_index(records))
        print(f"Wrote {target_dir / 'INDEX.md'} ({len(records)} records)")
        return

    records = filter_records(load_records(yaml_files(target_dir)), args.status, args.applicant)
    print(render_table(records))


if __name__ == "__main__":
    main()
