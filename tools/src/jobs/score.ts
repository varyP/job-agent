import fs from "node:fs";
import { parse as parseYaml } from "yaml";
import { PREFERENCES_PATH } from "../paths.js";
import type { JobEntry, Preferences } from "../types.js";

export function loadPreferences(): Preferences {
  return parseYaml(fs.readFileSync(PREFERENCES_PATH, "utf8")) as Preferences;
}

const DEFAULT_QA_TITLE_RE =
  /\b(qa|quality assurance|quality engineering|test lead|automation engineer|automation tester|sdet)\b/i;

// Stricter hint for "this person is a QA": a generic "AI Automation Engineer"
// target must not switch the whole title filter to QA-only.
const QA_TITLE_HINT_RE =
  /\b(qa|quality assurance|quality engineering|test lead|automation tester|sdet)\b/i;

/** True when the person is looking for software testing roles. */
export function isQaPerson(prefs: Pick<Preferences, "titles">): boolean {
  return prefs.titles.some((t) => QA_TITLE_HINT_RE.test(t));
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTitleRegex(prefs: Preferences): RegExp {
  if (prefs.title_pattern) {
    return new RegExp(prefs.title_pattern, "i");
  }
  if (isQaPerson(prefs)) {
    return DEFAULT_QA_TITLE_RE;
  }
  const tokens = new Set<string>();
  for (const t of prefs.titles) {
    const trimmed = t.trim();
    if (trimmed) tokens.add(escapeRegex(trimmed));
    for (const w of trimmed.split(/\s+/)) {
      if (w.length >= 3 && !/^(and|the|for|with|lead|senior|staff|principal|engineer)$/i.test(w)) {
        tokens.add(escapeRegex(w));
      }
    }
  }
  if (tokens.size === 0) return /.*/i;
  return new RegExp(`\\b(${[...tokens].join("|")})\\b`, "i");
}

export function scoreJob(
  title: string,
  description: string,
  prefs: Preferences
): { score: number; matched: string[] } {
  const text = `${title} ${description}`.toLowerCase();
  const titleLower = title.toLowerCase();
  const matched = prefs.keywords.filter((k) => text.includes(k.toLowerCase()));

  for (const k of prefs.keywords) {
    const token = k.toLowerCase();
    if (titleLower.includes(token) && !matched.includes(k)) matched.push(k);
    if (token === "qa automation" && /\bqa\b/.test(titleLower) && !matched.includes(k)) matched.push(k);
    if (token === "api testing" && titleLower.includes("api") && !matched.includes(k)) matched.push(k);
  }

  const preferredTitle = prefs.titles.some((t) => {
    const tl = t.toLowerCase();
    return (
      titleLower.includes(tl) ||
      tl
        .split(/\s+/)
        .filter((w) => w.length > 3)
        .some((w) => titleLower.includes(w))
    );
  });
  const patternMatch = buildTitleRegex(prefs).test(titleLower);
  const locationMatch =
    prefs.locations.some((l) => text.includes(l.toLowerCase())) || text.includes("remote");

  let score = (matched.length / Math.max(prefs.keywords.length, 1)) * 0.35;
  if (preferredTitle || patternMatch) score += 0.5;
  if (locationMatch) score += 0.15;
  if ((preferredTitle || patternMatch) && locationMatch) score = Math.max(score, 0.8);
  // A title match alone lets factory/semiconductor QA through. Once a real JD is
  // available, require it to look like the person's field.
  if (
    prefs.required_jd_pattern &&
    description.length >= 400 &&
    !new RegExp(prefs.required_jd_pattern, "i").test(text)
  ) {
    score = 0;
  }
  return { score: Math.min(Math.round(score * 100) / 100, 1), matched };
}

export function filterJobTitle(title: string, prefs: Preferences): boolean {
  const lower = title.toLowerCase();
  if (prefs.exclude_titles.some((t) => lower.includes(t.toLowerCase()))) return false;
  if (buildTitleRegex(prefs).test(lower)) return true;
  return prefs.titles.some((t) => lower.includes(t.toLowerCase()));
}

export function mockSearchJobs(prefs: Preferences): JobEntry[] {
  const isQa = isQaPerson(prefs);
  const loc = prefs.locations[0] ?? "Singapore";
  const samples = isQa
    ? [
        {
          title: "Senior QA Automation Engineer",
          company: "DBS Bank",
          location: "Singapore",
          remote: false,
          url: "https://www.linkedin.com/jobs/view/mock-dbs-qa",
          description: "Selenium API testing banking Temenos Agile JIRA Singapore",
        },
        {
          title: "QA Test Lead",
          company: "OCBC",
          location: "Singapore",
          remote: false,
          url: "https://www.linkedin.com/jobs/view/mock-ocbc-qa",
          description: "Private banking QA automation Selenium API testing",
        },
        {
          title: "Senior Quality Assurance Engineer",
          company: "Remote Fintech",
          location: "Remote",
          remote: true,
          url: "https://www.linkedin.com/jobs/view/mock-remote-qa",
          description: "Remote QA Automation Selenium Java API banking",
        },
      ]
    : prefs.titles.slice(0, 2).map((t, i) => ({
        title: t,
        company: i === 0 ? "Stripe" : "Grab",
        location: loc,
        remote: loc.toLowerCase() === "remote",
        url: `https://www.linkedin.com/jobs/view/mock-${prefs.agent_id}-${i + 1}`,
        description: `${t} ${prefs.keywords.join(" ")} ${loc}`,
      }));

  return samples
    .filter((s) => filterJobTitle(s.title, prefs))
    .map((s, i) => {
      const { score, matched } = scoreJob(s.title, s.description, prefs);
      return {
        id: `mock-${i + 1}`,
        title: s.title,
        company: s.company,
        url: s.url,
        location: s.location,
        remote: s.remote,
        match_score: Math.round(score * 100) / 100,
        keywords_matched: matched,
        status: "discovered" as const,
        description: s.description,
      };
    })
    .filter((j) => j.match_score >= prefs.min_match_score);
}
