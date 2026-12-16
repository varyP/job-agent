#!/usr/bin/env python3
"""Read-only LinkedIn job-description fetcher backed by Scrapling.

Contract (invoked by the Node `enrich-jd` module):

  stdin  : JSON object
           {
             "cookies_path": "/path/to/cookies.json",   # optional
             "timeout_ms": 30000,                         # optional, per-page
             "jobs": [{"id": "linkedin-123", "url": "https://..."}, ...]
           }
  stdout : JSON object mapping id -> {"description": str, "ok": bool, "gated": bool}
  exit 0 : ran (per-job ok/gated flags carry success)
  exit 3 : Scrapling not installed (Node side degrades gracefully)
  exit 4 : bad input

The HTML parsing lives in `jd_parse.py` (stdlib only) so it can be unit-tested
without Scrapling installed. Scrapling is used ONLY to fetch pages read-only.
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from jd_parse import parse_jd_html  # noqa: E402

EXIT_NO_SCRAPLING = 3
EXIT_BAD_INPUT = 4


def _eprint(*args) -> None:
    print(*args, file=sys.stderr)


def _load_cookies(cookies_path: str | None) -> list[dict]:
    """Load Playwright-storage-state style cookies into Scrapling-friendly dicts."""
    if not cookies_path or not os.path.exists(cookies_path):
        return []
    try:
        with open(cookies_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:  # pragma: no cover - defensive
        _eprint(f"[scrapling_jd_fetch] failed to read cookies: {exc}")
        return []
    # Accept either a raw cookie list or a Playwright storageState object.
    cookies = data.get("cookies", data) if isinstance(data, dict) else data
    out: list[dict] = []
    for c in cookies or []:
        if not isinstance(c, dict) or "name" not in c or "value" not in c:
            continue
        out.append(c)
    return out


def _build_fetcher():
    """Return a callable fetch(url, cookies, timeout_ms) -> html string.

    Tries StealthyFetcher (camoufox) first, falls back to Fetcher (httpx).
    Raises ImportError if Scrapling is unavailable.
    """
    try:
        from scrapling.fetchers import StealthyFetcher  # type: ignore

        def fetch(url: str, cookies: list[dict], timeout_ms: int) -> str:
            kwargs = {
                "headless": True,
                "network_idle": True,
                "timeout": timeout_ms,
            }
            if cookies:
                kwargs["cookies"] = cookies
            page = StealthyFetcher.fetch(url, **kwargs)
            return getattr(page, "html_content", "") or getattr(page, "body", "") or ""

        return fetch
    except ImportError:
        pass

    # Fallback: lightweight httpx-based fetcher (no JS, may be gated more often).
    from scrapling.fetchers import Fetcher  # type: ignore

    def fetch(url: str, cookies: list[dict], timeout_ms: int) -> str:
        cookie_header = "; ".join(f"{c['name']}={c['value']}" for c in cookies)
        headers = {"Cookie": cookie_header} if cookie_header else {}
        page = Fetcher.get(url, headers=headers, timeout=timeout_ms / 1000.0)
        return getattr(page, "html_content", "") or getattr(page, "body", "") or ""

    return fetch


def main() -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except Exception as exc:
        _eprint(f"[scrapling_jd_fetch] bad stdin JSON: {exc}")
        return EXIT_BAD_INPUT

    jobs = payload.get("jobs") or []
    if not isinstance(jobs, list):
        _eprint("[scrapling_jd_fetch] 'jobs' must be a list")
        return EXIT_BAD_INPUT

    cookies = _load_cookies(payload.get("cookies_path"))
    timeout_ms = int(payload.get("timeout_ms") or 30000)

    try:
        fetch = _build_fetcher()
    except ImportError:
        _eprint(
            "[scrapling_jd_fetch] Scrapling not installed. "
            "Install via: pip install -r tools/python/requirements.txt"
        )
        return EXIT_NO_SCRAPLING

    results: dict[str, dict] = {}
    for job in jobs:
        jid = str(job.get("id", ""))
        url = job.get("url", "")
        if not jid or not url:
            continue
        try:
            html = fetch(url, cookies, timeout_ms)
            parsed = parse_jd_html(html)
        except Exception as exc:  # network / browser errors -> mark not ok
            _eprint(f"[scrapling_jd_fetch] fetch failed for {jid}: {exc}")
            parsed = {"description": "", "ok": False, "gated": False, "error": str(exc)}
        results[jid] = parsed

    json.dump(results, sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
