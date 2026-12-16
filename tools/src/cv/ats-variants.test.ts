import test from "node:test";
import assert from "node:assert/strict";
import { atsScore } from "./ats-score.js";
import { applyCvVariant, selectCvVariant, type CvVariant } from "./variants.js";
import { parseResultCard } from "../jobs/linkedin-search.js";
import { scoreJob } from "../jobs/score.js";
import type { Preferences, Profile } from "../types.js";

test("atsScore reports missing terms and refuses to score thin JDs", () => {
  const jd = "Selenium, Java, SQL, JIRA, regression testing and Playwright";
  const r = atsScore(jd, "Selenium Java SQL JIRA regression");
  assert.deepEqual(r.missing, ["playwright"]);
  assert.equal(r.score, 83);
  assert.equal(atsScore("Great team, free lunch", "Selenium").score, 0);
});

test("CV variants reorder skills but never add ones missing from the profile", () => {
  const variants: CvVariant[] = [
    { id: "bank", match_jd: "\\bt24\\b", summary: "Bank", lead_skills: ["SQL", "Cucumber"] },
    { id: "any", match_jd: ".", summary: "Any" },
  ];
  const v = selectCvVariant(variants, { title: "T24 Test Analyst", description: "" });
  assert.equal(v?.id, "bank");
  const profile = { summary: "x", skills: [{ category: "Tools", items: ["JIRA", "SQL"] }], experience: [] };
  const out = applyCvVariant(profile as unknown as Profile, v);
  assert.equal(out.summary, "Bank");
  assert.deepEqual(out.skills?.[0].items, ["SQL", "JIRA"]);
  assert.equal(profile.summary, "x");
});

test("parseResultCard reads LinkedIn search-results cards", () => {
  const card = parseResultCard(
    "4497756747",
    "Selected, Test Engineer (Verified job)\nTest Engineer \n\nTikTok\n\nSingapore (On-site)\n\n1 week ago\n\nEasy Apply"
  );
  assert.deepEqual(card, {
    id: "4497756747",
    title: "Test Engineer",
    company: "TikTok",
    location: "Singapore (On-site)",
    easyApply: true,
    applied: false,
  });
  assert.equal(parseResultCard("1", "QA\nAcme\nSingapore\nApplied")?.applied, true);
  assert.equal(parseResultCard("1", ""), null);
});

test("required_jd_pattern rejects factory QA once a full JD is known", () => {
  const prefs = {
    titles: ["QA Engineer"],
    keywords: ["Selenium"],
    locations: ["Singapore"],
    exclude_titles: [],
    required_jd_pattern: "software test|selenium",
  } as unknown as Preferences;
  const factory = "wafer fabrication yield and supplier audits in Singapore. ".repeat(10);
  assert.equal(scoreJob("QA Engineer", factory, prefs).score, 0);
  assert.ok(scoreJob("QA Engineer", factory + " Selenium", prefs).score >= 0.8);
});
