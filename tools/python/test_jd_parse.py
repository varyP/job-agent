#!/usr/bin/env python3
"""Offline parser tests for jd_parse — no Scrapling / network required.

Run:  python3 tools/python/test_jd_parse.py
"""

from __future__ import annotations

import os
import unittest

from jd_parse import parse_jd_html

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")


def _read(name: str) -> str:
    # Saved job pages are not in git, so a fresh clone skips the tests that need them.
    if not os.path.exists(os.path.join(FIXTURES, name)):
        raise unittest.SkipTest(f"no saved page {name}")
    with open(os.path.join(FIXTURES, name), "r", encoding="utf-8") as fh:
        return fh.read()


class TestJDParse(unittest.TestCase):
    def test_extracts_full_description(self) -> None:
        result = parse_jd_html(_read("linkedin_jd_sample.html"))
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["gated"], result)
        desc = result["description"]
        # Real JD keywords must survive extraction (so tailoring has signal).
        for kw in ("Selenium", "API testing", "REST Assured", "Jenkins", "Agile", "JIRA"):
            self.assertIn(kw, desc, f"missing keyword: {kw}")
        # Nav/footer chrome must NOT leak in.
        self.assertNotIn("Sign in", desc)
        self.assertNotIn("window.__INITIAL_STATE__", desc)

    def test_gated_page_flagged(self) -> None:
        result = parse_jd_html(_read("linkedin_jd_gated.html"))
        self.assertFalse(result["ok"], result)
        self.assertTrue(result["gated"], result)
        self.assertEqual(result["description"], "")

    def test_empty_html(self) -> None:
        result = parse_jd_html("")
        self.assertFalse(result["ok"])
        self.assertFalse(result["gated"])
        self.assertEqual(result["description"], "")


if __name__ == "__main__":
    unittest.main(verbosity=2)
