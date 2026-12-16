#!/usr/bin/env python3
"""Probe LinkedIn job search via Scrapling (authenticated session).

Uses Scrapling DynamicFetcher with a persistent Chrome profile.
Default profile: ~/.cv-agent/scrapling-browser-profile (separate from Playwright to avoid lock conflicts).

Usage:
  python3 tools/scripts/scrapling-linkedin-search.py
  python3 tools/scripts/scrapling-linkedin-search.py --login   # headful, wait for manual login
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

from scrapling.fetchers import DynamicFetcher


def profile_dir() -> str:
    return os.environ.get(
        "CV_AGENT_SCRAPLING_PROFILE",
        os.path.expanduser("~/.cv-agent/scrapling-browser-profile"),
    )


def search_url(keywords: str, location: str = "Singapore", easy_apply: bool = False) -> str:
    base = (
        "https://www.linkedin.com/jobs/search/"
        f"?keywords={keywords.replace(' ', '+')}&location={location.replace(' ', '+')}"
    )
    return f"{base}&f_AL=true" if easy_apply else base


def parse_jobs(html: str, limit: int = 15) -> list[dict]:
    jobs: list[dict] = []
    seen: set[str] = set()
    for m in re.finditer(
        r'base-search-card__title[^>]*>\s*<span[^>]*>([^<]+)</span>.*?'
        r'base-search-card__subtitle[^>]*>\s*<span[^>]*>([^<]+)</span>.*?'
        r'href="([^"]*jobs/view/\d+[^"]*)"',
        html,
        re.DOTALL,
    ):
        title, company, href = m.group(1).strip(), m.group(2).strip(), m.group(3)
        job_id = re.search(r"(\d+)", href)
        if not job_id:
            continue
        jid = job_id.group(1)
        if jid in seen:
            continue
        seen.add(jid)
        url = href if href.startswith("http") else f"https://www.linkedin.com{href.split('?')[0]}"
        jobs.append({"id": jid, "title": title, "company": company, "url": url})
        if len(jobs) >= limit:
            break
    return jobs


def main() -> int:
    parser = argparse.ArgumentParser(description="Scrapling LinkedIn job search probe")
    parser.add_argument("--login", action="store_true", help="Headful login to LinkedIn feed first")
    parser.add_argument("--easy-apply", action="store_true", help="Filter Easy Apply only")
    parser.add_argument("--keywords", default="QA Automation Singapore")
    args = parser.parse_args()

    ud = profile_dir()
    os.makedirs(ud, exist_ok=True)

    common = dict(
        real_chrome=True,
        user_data_dir=ud,
        timeout=60000,
        wait=4000,
        headless=not args.login,
    )

    if args.login:
        print(f"Log in via Chrome (profile: {ud})...")
        DynamicFetcher.fetch("https://www.linkedin.com/feed/", headless=False, real_chrome=True, user_data_dir=ud, timeout=120000, wait=5000)

    url = search_url(args.keywords, easy_apply=args.easy_apply)
    print(f"Fetching: {url}")
    resp = DynamicFetcher.fetch(
        url,
        wait_selector=".jobs-search-results-list, .scaffold-layout__list, .base-search-card__title",
        wait_selector_state="attached",
        **common,
    )
    html = (
        resp.body.decode(resp.encoding or "utf-8", errors="replace")
        if hasattr(resp, "body")
        else str(resp)
    )
    blocked = "/login" in html or "authwall" in html
    jobs = parse_jobs(html)
    out = {
        "status": getattr(resp, "status", None),
        "blocked": blocked,
        "html_length": len(html),
        "jobs_found": len(jobs),
        "jobs": jobs,
        "profile_dir": ud,
    }
    print(json.dumps(out, indent=2))
    return 0 if jobs else 1


if __name__ == "__main__":
    sys.exit(main())
