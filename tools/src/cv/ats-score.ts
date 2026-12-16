/**
 * JD coverage score for a tailored CV. There is no universal "ATS score"; this
 * measures what keyword-matching systems do: of the recognised skills/terms the
 * JD asks for, how many appear in the CV text. Missing terms are reported, never
 * injected, so the only way to raise the score is a fact in cv/profile.yaml.
 */
const TERMS: Record<string, RegExp> = {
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
  "ai/llm": /\bllms?\b|generative ai|\bgenai\b|ai agents?/i,
};

export interface AtsScore { score: number; wanted: string[]; missing: string[] }

export function atsScore(jd: string, cvText: string): AtsScore {
  const wanted = Object.keys(TERMS).filter((k) => TERMS[k].test(jd));
  const missing = wanted.filter((k) => !TERMS[k].test(cvText));
  // Too few recognised terms is no evidence of a match.
  const score = wanted.length < 5 ? 0 : Math.round((100 * (wanted.length - missing.length)) / wanted.length);
  return { score, wanted, missing };
}
