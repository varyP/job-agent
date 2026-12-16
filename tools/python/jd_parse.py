"""LinkedIn job-description HTML parser (stdlib only).

This module is intentionally dependency-free so it can be imported and tested
without Scrapling / camoufox / lxml installed. ``scrapling_jd_fetch.py`` reuses
``parse_jd_html`` after fetching a page, and ``test_jd_parse.py`` exercises it
against saved HTML fixtures (no live fetch required).
"""

from __future__ import annotations

import re
from html.parser import HTMLParser
from html import unescape

# Container classes (substring match) that hold the full JD text on the various
# LinkedIn surfaces (logged-in app, guest job view, and the embedded card).
JD_CONTAINER_CLASSES = (
    "show-more-less-html__markup",
    "jobs-description__content",
    "jobs-description-content__text",
    "jobs-box__html-content",
    "jobs-description__container",
    "description__text",
)

# Markers that indicate the page is an auth/login wall rather than a real JD.
GATED_MARKERS = (
    "authwall",
    "join linkedin",
    "sign in to view",
    "sign in to see",
    "please log in",
    "join to view",
    "to view this job",
)

_BLOCK_TAGS = {"p", "br", "li", "div", "ul", "ol", "section", "h1", "h2", "h3", "h4"}


class _JDExtractor(HTMLParser):
    """Collects text inside the first matching JD container element."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._capture_depth = 0  # >0 while inside a JD container
        self._tag_stack: list[bool] = []  # True if that open tag is a capture container
        self._skip_depth = 0  # >0 while inside script/style
        self.chunks: list[str] = []

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag in ("script", "style", "noscript"):
            self._skip_depth += 1
            self._tag_stack.append(False)
            return
        is_container = False
        if self._capture_depth == 0:
            class_attr = ""
            for name, value in attrs:
                if name == "class" and value:
                    class_attr = value
                    break
            cls = class_attr.lower()
            if any(c in cls for c in JD_CONTAINER_CLASSES):
                is_container = True
                self._capture_depth = 1
        elif self._capture_depth > 0:
            self._capture_depth += 1
        self._tag_stack.append(is_container)
        if self._capture_depth > 0 and tag in _BLOCK_TAGS:
            self.chunks.append("\n")

    def handle_startendtag(self, tag: str, attrs) -> None:
        if self._capture_depth > 0 and tag in _BLOCK_TAGS:
            self.chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("script", "style", "noscript"):
            if self._skip_depth > 0:
                self._skip_depth -= 1
            if self._tag_stack:
                self._tag_stack.pop()
            return
        was_container = self._tag_stack.pop() if self._tag_stack else False
        if self._capture_depth > 0:
            self._capture_depth -= 1
            if was_container:
                self._capture_depth = 0

    def handle_data(self, data: str) -> None:
        if self._skip_depth > 0:
            return
        if self._capture_depth > 0 and data:
            self.chunks.append(data)


def _normalize(text: str) -> str:
    text = unescape(text)
    # Collapse runs of spaces/tabs but keep newlines as paragraph breaks.
    lines = [re.sub(r"[ \t\u00a0]+", " ", ln).strip() for ln in text.split("\n")]
    out: list[str] = []
    blank = False
    for ln in lines:
        if not ln:
            blank = True
            continue
        if out and blank:
            out.append("")
        out.append(ln)
        blank = False
    return "\n".join(out).strip()


def is_gated(html: str) -> bool:
    """Heuristic: does the HTML look like an auth/login wall?"""
    low = html.lower()
    if any(m in low for m in GATED_MARKERS):
        # Only treat as gated if we ALSO failed to find a JD container, to avoid
        # false positives from "Sign in" links present on real JD pages.
        return not _has_container(low)
    # authwall URLs / redirects sometimes leave an almost-empty body.
    return False


def _has_container(low_html: str) -> bool:
    return any(c in low_html for c in JD_CONTAINER_CLASSES)


def parse_jd_html(html: str) -> dict:
    """Extract the job-description text from a LinkedIn job HTML page.

    Returns a dict: {"description": str, "ok": bool, "gated": bool}.
    - ok=True when a non-trivial description was extracted.
    - gated=True when the page looks like an auth/login wall.
    """
    if not html or not html.strip():
        return {"description": "", "ok": False, "gated": False}

    extractor = _JDExtractor()
    try:
        extractor.feed(html)
    except Exception:
        pass

    description = _normalize("".join(extractor.chunks))

    if not description:
        gated = is_gated(html)
        return {"description": "", "ok": False, "gated": gated}

    # A real JD is more than a few words; very short capture usually means we
    # only grabbed a teaser behind an auth wall.
    ok = len(description) >= 40
    gated = (not ok) and is_gated(html)
    return {"description": description, "ok": ok, "gated": gated}
