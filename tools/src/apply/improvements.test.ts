import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { atsScore, parseSkillTerms, skillTermsFor, skillTermsProblem } from "../cv/ats-score.js";
import { buildSearchUrl, searchedRecently } from "../jobs/linkedin-search.js";
import { loadRejected, rememberRejected } from "../jobs/seen.js";
import { loadPreferences } from "../jobs/score.js";
import { loadApplication, updateApplication } from "../memory/applications.js";
import { dailyApplyCap } from "../orchestrate/ledger.js";
import { runAutoApply, selectAutoApplyCandidates } from "../orchestrate/auto-apply.js";
import { buildSummary, reminderText } from "../orchestrate/summary.js";
import { activatePerson, loadPerson } from "../person/context.js";
import { registerPerson } from "../person/register.js";
import type { JobEntry, Preferences } from "../types.js";
import { bansAi, blockSubmit, recordOutcome, reopenParked, reviewReason, screenJobs } from "./easy-apply.js";

const config = { answers: [] };
const prefsOf = (p: Partial<Preferences>) => ({ titles: ["Accountant"], ...p }) as Preferences;
const ACCOUNTING = ["IFRS", "GAAP", "month-end close | month end", "SAP", "Excel", "audit", "tax", "budgeting", "forecasting", "accounts payable", "accounts receivable", "Xero", "payroll", "CPA", "consolidation"];

function setup(titles = ["QA Lead"]) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-improve-"));
  registerPerson({ id: "tester", name: "Test User", email: "test@example.com", phone: "+65-12345678", titles, keywords: ["Selenium"], repoRoot: repo });
  const person = loadPerson("tester", repo);
  activatePerson(person);
  return { repo, person };
}
const job = (n: number, company: string, description = ""): JobEntry => ({
  id: `linkedin-${n}`, title: "QA Lead", company, url: `https://www.linkedin.com/jobs/view/${n}/`, location: "Singapore", remote: false,
  match_score: 0.95, keywords_matched: [], status: "discovered", description, scraped_at: new Date().toISOString(),
});
const saveQueue = (file: string, jobs: JobEntry[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(jobs));
};

test("a non-tester is scored on their own skill list", () => {
  const prefs = prefsOf({ skill_terms: ACCOUNTING });
  const advert = "Month end reporting under IFRS and GAAP. SAP, Excel, audit and payroll.";
  const cv = "Month-end close under IFRS and GAAP using SAP and Excel. Statutory audit.";
  const r = atsScore(advert, cv, skillTermsFor(prefs)!);
  assert.deepEqual(r.missing, ["payroll"]);
  assert.equal(r.score, 86);
  assert.equal(skillTermsProblem(prefs, cv), null);
});

test("skill lists that can't give a fair score are reported", () => {
  assert.match(skillTermsProblem(prefsOf({}), "") ?? "", /is empty/);
  assert.match(skillTermsProblem(prefsOf({ skill_terms: ["SAP"] }), "") ?? "", /at least 15/);
  assert.match(skillTermsProblem(prefsOf({ skill_terms: ACCOUNTING }), ACCOUNTING.join(" ").replace(/\|/g, " ")) ?? "", /only lists skills already on the CV/);
  assert.equal(skillTermsProblem(prefsOf({ titles: ["QA Lead"] }), ""), null);
});

test("skill terms match whole words and symbols", () => {
  const t = parseSkillTerms(["C++", "C#", ".NET", "SAP"]);
  assert.ok(t["c++"].test("Modern C++, please") && t["c#"].test("C# or Java") && t[".net"].test("the .NET stack"));
  assert.ok(!t.sap.test("disappear"));
});

test("AI bans are held; adverts that merely mention AI or citizenship are not", () => {
  assert.ok(bansAi("X prohibits the use of generative artificial intelligence (AI) in the application and interview process."));
  assert.ok(bansAi("Do not use ChatGPT to write your cover letter."));
  assert.ok(!bansAi("Candidates are encouraged to use AI tools to enhance their resume."));
  assert.ok(!bansAi("AI tools help review applications but do not replace human judgement."));
  assert.equal(reviewReason("QA Lead", "We hire regardless of age or citizenship status.", config), null);
  assert.match(reviewReason("QA Lead", "Singapore citizens only", config) ?? "", /citizens/);
});

test("roles waiting for an answer are never applied to; an explicit yes is", () => {
  const { repo, person } = setup();
  try {
    saveQueue(person.paths.jobsQueue, [job(1, "Waiting"), job(2, "Said Yes")]);
    updateApplication("linkedin-1", { company: "Waiting", status: "asked" });
    updateApplication("linkedin-2", { company: "Said Yes", status: "approved", approved_by: "user" });
    for (const mode of ["auto", "ask_once"] as const) {
      assert.deepEqual(selectAutoApplyCandidates(person, mode, 9, { live: true }).map((j) => j.id), ["linkedin-2"]);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("an explicit yes settles the same-company check but not an AI ban", () => {
  const { repo } = setup();
  try {
    const ban = "Selenium. We prohibit the use of generative AI in the application. ".padEnd(500, "x ");
    updateApplication("linkedin-9", { company: "Agency", status: "submitted" });
    assert.match(screenJobs([job(1, "Agency")], config).rejected[0].reason ?? "", /already applied/);
    updateApplication("linkedin-1", { company: "Agency", status: "approved", approved_by: "user" });
    updateApplication("linkedin-2", { company: "Bans", status: "approved", approved_by: "user" });
    const { prospects, rejected } = screenJobs([job(1, "Agency"), job(2, "Bans", ban)], config);
    assert.deepEqual(prospects.map((j) => j.id), ["linkedin-1"]);
    assert.equal(rejected[0].job_id, "linkedin-2");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a parked role reopens once the CV covers it, and only then", () => {
  const { repo, person } = setup();
  try {
    const jd = "Selenium, Git, SQL, JIRA, regression testing. ".padEnd(500, ". ");
    const jobs = [job(1, "Low"), job(2, "By Hand")].map((j) => ({ ...j, description: jd }));
    recordOutcome(jobs[0], { outcome: "low_ats", reason: "CV covers 20% of the advert's keywords, below 80%" });
    updateApplication("linkedin-2", { company: "By Hand", status: "parked" });
    assert.deepEqual(reopenParked(jobs, config, "approved"), []);

    const profile = parseYaml(fs.readFileSync(person.paths.profile, "utf8"));
    profile.skills = [{ category: "Tools", items: ["Selenium", "Git", "SQL", "JIRA", "Regression"] }];
    fs.writeFileSync(person.paths.profile, stringifyYaml(profile));
    assert.deepEqual(reopenParked(jobs, config, "approved"), ["linkedin-1"]);
    const rec = loadApplication("linkedin-1");
    assert.equal(rec?.status, "approved");
    assert.equal(rec?.hold_reason, undefined);

    // Parked again from the live page with the same CV: must not bounce back.
    recordOutcome(jobs[0], { outcome: "low_ats", reason: "CV covers 70% of the advert's keywords, below 80%" });
    updateApplication("linkedin-1", { company: "Low", status: "parked" }, { force: true });
    assert.deepEqual(reopenParked(jobs, config, "approved"), []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("the approve command clears the hold, reopens parked roles and refuses submitted ones", () => {
  const { repo, person } = setup();
  try {
    updateApplication("linkedin-1", { company: "Held", status: "parked", hold_reason: "x" });
    updateApplication("linkedin-2", { company: "Done", status: "submitted" });
    const run = (cmd: string, id: string) =>
      spawnSync(process.execPath, [path.resolve("dist/cli.js"), "--person", "tester", "--json", cmd, "--job", id], {
        encoding: "utf8",
        env: { ...process.env, CV_AGENT_REPO_ROOT: repo },
      }).status;
    assert.equal(run("approve", "linkedin-1"), 0);
    const rec = loadApplication("linkedin-1", person.paths.applicationsDir);
    assert.deepEqual([rec?.status, rec?.approved_by, rec?.hold_reason], ["approved", "user", undefined]);
    assert.notEqual(run("park", "linkedin-2"), 0);
    assert.equal(loadApplication("linkedin-2", person.paths.applicationsDir)?.status, "submitted");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a dry run says when it did not test the LinkedIn forms", async () => {
  const { repo, person } = setup();
  try {
    const res = await runAutoApply(person, { mode: "dry_run" });
    assert.match(res.warnings.join(), /LinkedIn forms were not tested/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("daily searches ask for the newest adverts and skip ones already rejected", () => {
  const { repo } = setup();
  try {
    assert.match(buildSearchUrl("QA", "Singapore", false, true), /f_TPR=r604800&sortBy=DD/);
    assert.match(buildSearchUrl("QA", "Singapore", false), /f_TPR=r2592000$/);
    assert.equal(searchedRecently([{ scraped_at: new Date().toISOString() }]), true);
    assert.equal(searchedRecently([{ scraped_at: "2020-01-01" }, {}]), false);

    const prefs = loadPreferences();
    rememberRejected(prefs, ["linkedin-1"]);
    assert.deepEqual(Object.keys(loadRejected(prefs)), ["linkedin-1"]);
    assert.deepEqual(loadRejected({ ...prefs, keywords: ["changed"] }), {});
    assert.deepEqual(loadRejected(prefs, new Date(Date.now() + 50 * 86_400_000)), {});
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("reminders continue while anything is waiting", () => {
  assert.equal(reminderText([], 0), null);
  assert.equal(reminderText([], 5), "0 submitted, 5 waiting for you, 0 problems");
  assert.equal(reminderText([{ outcome: "submitted" }, { outcome: "error" }], 0), "1 submitted, 0 waiting for you, 1 problems");
  const { repo, person } = setup();
  try {
    updateApplication("linkedin-1", { company: "Waiting", status: "asked" });
    assert.match(buildSummary(person, []), /Needs you \(1\)[\s\S]*waiting for a yes or no/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a dry run can't press Submit, by script, mouse or keyboard", async () => {
  const browser = await chromium.launch();
  try {
    const html = `<form onsubmit="window.sent=(window.sent||0)+1;return false"><input id=q>
      <button type=button id=next onclick="window.next=1">Next</button>
      <button id=go aria-label="Submit application"><span>Submit application</span></button></form>`;
    const load = async (guard: boolean) => {
      const page = await browser.newPage();
      if (guard) await blockSubmit(page);
      await page.goto(`data:text/html,${encodeURIComponent(html)}`);
      await page.click("#next");
      await page.click("#go span");
      await page.locator("#go").evaluate((b) => (b as HTMLElement).click());
      await page.locator("#go").focus();
      await page.keyboard.press("Enter");
      await page.locator("#q").press("Enter");
      return page.evaluate(() => [(window as any).next, (window as any).sent ?? 0]);
    };
    assert.deepEqual(await load(false), [1, 4]);
    assert.deepEqual(await load(true), [1, 0]);
  } finally {
    await browser.close();
  }
});

test("a daily cap of none removes the limit only when both files say so", () => {
  const { repo, person } = setup();
  assert.equal(dailyApplyCap(person, { daily_apply_cap: "none" }), 5);
  const file = path.join(repo, "agents/tester/agent.yaml");
  const manifest = parseYaml(fs.readFileSync(file, "utf8"));
  manifest.auto_apply.daily_cap = "none";
  fs.writeFileSync(file, stringifyYaml(manifest));
  const free = loadPerson("tester", repo);
  assert.equal(dailyApplyCap(free, { daily_apply_cap: 25 }), 25);
  assert.equal(dailyApplyCap(free, { daily_apply_cap: "none" }), Infinity);
  activatePerson(free);
  const many = Array.from({ length: 30 }, (_, i) => job(i + 1, `Company ${i + 1}`));
  saveQueue(free.paths.jobsQueue, many);
  assert.equal(selectAutoApplyCandidates(free, "auto", dailyApplyCap(free, { daily_apply_cap: "none" }), { live: true }).length, 30);
});
