import { isQaPerson } from "../jobs/score.js";
import type { Preferences } from "../types.js";

/**
 * JD coverage score for a tailored CV. There is no universal "ATS score"; this
 * measures what keyword-matching systems do: of the recognised skills/terms the
 * JD asks for, how many appear in the CV text. Missing terms are reported, never
 * injected, so the only way to raise the score is a fact in cv/profile.yaml.
 *
 * The built-in list covers software testing. Anyone else lists what adverts in
 * their field ask for in `skill_terms` (memory/preferences.yaml).
 */
export type SkillTerms = Record<string, RegExp>;

const QA_TERMS: SkillTerms = {
  selenium: /selenium/i,
  java: /\bjava\b/i,
  "api testing": /\bapis?\b/i,
  rest: /\brest(ful)?\b(?! of| assured)/i,
  sql: /\bsql\b/i,
  oracle: /\boracle\b/i,
  etl: /\betl\b/i,
  jira: /\bjira\b/i,
  confluence: /\bconfluence\b/i,
  zephyr: /\bzephyr\b/i,
  "hp alm": /\balm\b/i,
  "azure devops": /azure devops/i,
  agile: /\bagile\b|\bscrum\b/i,
  waterfall: /waterfall/i,
  uat: /\buat\b|user acceptance/i,
  sit: /\bSIT\b|system integration test|integration test/,
  regression: /regression/i,
  functional: /\bfunctional\b/i,
  smoke: /\bsmoke\b/i,
  performance: /(performance|load)[ /&and]*(load )?test|\bnfr\b|non-functional/i,
  automation: /automat/i,
  "test strategy": /test strateg/i,
  "test plan": /test plan/i,
  "test case": /test cases?|test design|test scenarios?/i,
  defects: /defect|bug (track|report)/i,
  "root cause": /root cause/i,
  requirements: /requirements?/i,
  mentoring: /mentor|coach/i,
  web: /\bweb\b/i,
  mobile: /\bmobile\b/i,
  banking: /\bbank(ing|s)?\b|financial services|\bbfsi\b/i,
  payments: /\bpayments?\b/i,
  t24: /temenos|\bt24\b/i,
  playwright: /playwright/i,
  cypress: /cypress/i,
  appium: /appium/i,
  python: /\bpython\b/i,
  typescript: /typescript/i,
  javascript: /\bjavascript\b/i,
  "c#": /\bc#|\.net\b/i,
  cucumber: /cucumber|\bbdd\b|gherkin/i,
  testng: /testng|junit/i,
  "rest assured": /rest[- ]?assured/i,
  postman: /postman/i,
  jmeter: /jmeter|loadrunner|\bk6\b|gatling/i,
  "ci/cd": /\bci\s*\/\s*cd\b|jenkins|continuous integration|gitlab|github actions/i,
  git: /\bgit(hub|lab)?\b/i,
  docker: /docker|kubernetes/i,
  cloud: /\baws\b|\bgcp\b|\bazure\b(?! devops)/i,
  tosca: /tosca|tricentis/i,
  robot: /robot framework/i,
  avaloq: /avaloq/i,
  murex: /murex|\bmx\.?3\b/i,
  mandarin: /mandarin|chinese/i,
  istqb: /istqb/i,
  linux: /\blinux\b|\bunix\b/i,
  kafka: /kafka/i,
  security: /security test|penetration/i,
  roadmap: /road ?map/i,
  "product management": /product (management|strategy|vision|lifecycle|ownership)/i,
  "user research": /(user|customer|market) research|product discovery/i,
  "go-to-market": /go[- ]to[- ]market|\bgtm\b/i,
  "product analytics": /product analytics|a\/b test|\bkpis? for (the )?product/i,
  prioritisation: /prioriti[sz](e|ation) (the )?(backlog|features)|backlog/i,
  stakeholders: /stakeholder management|manag\w+ stakeholders/i,
  "ux design": /\bfigma\b|wireframe|prototyp/i,
  "ai/llm": /\bllms?\b|generative ai|\bgenai\b|ai agents?/i,
};

export interface AtsScore { score: number; wanted: string[]; missing: string[] }

/** Fewest recognised terms an advert must name before a score means anything. */
export const MIN_ADVERT_TERMS = 5;
const MIN_LIST_TERMS = 15;

/** "month-end close | month end" matches either spelling, as whole words, ignoring case. */
export function parseSkillTerms(list: string[]): SkillTerms {
  const out: SkillTerms = {};
  for (const entry of list) {
    const spellings = String(entry).split("|").map((s) => s.trim()).filter(Boolean);
    if (!spellings.length) continue;
    const escaped = spellings.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"));
    out[spellings[0].toLowerCase()] = new RegExp(`(?<![a-z0-9])(?:${escaped.join("|")})(?![a-z0-9])`, "i");
  }
  return out;
}

/** The person's own list, else the built-in one for testers, else null. */
export function skillTermsFor(prefs: Preferences): SkillTerms | null {
  if (prefs.skill_terms?.length) return parseSkillTerms(prefs.skill_terms);
  return isQaPerson(prefs) ? QA_TERMS : null;
}

/** Why adverts can't be scored fairly for this person yet, or null when they can. */
export function skillTermsProblem(prefs: Preferences, cvText: string): string | null {
  const terms = skillTermsFor(prefs);
  const file = "skill_terms in memory/preferences.yaml";
  if (!terms) return `${file} is empty, so adverts can't be compared with the CV. List the skills adverts in this field ask for.`;
  if (!prefs.skill_terms?.length) return null;
  const names = Object.keys(terms);
  if (names.length < MIN_LIST_TERMS) return `${file} has ${names.length} entries; it needs at least ${MIN_LIST_TERMS}.`;
  if (names.every((k) => terms[k].test(cvText))) {
    return `${file} only lists skills already on the CV, so every advert would look like a full match. Add skills the adverts ask for that the person does not have.`;
  }
  return null;
}

export function atsScore(jd: string, cvText: string, terms: SkillTerms = QA_TERMS): AtsScore {
  const wanted = Object.keys(terms).filter((k) => terms[k].test(jd));
  const missing = wanted.filter((k) => !terms[k].test(cvText));
  // Too few recognised terms is no evidence of a match.
  const score = wanted.length < MIN_ADVERT_TERMS ? 0 : Math.round((100 * (wanted.length - missing.length)) / wanted.length);
  return { score, wanted, missing };
}
