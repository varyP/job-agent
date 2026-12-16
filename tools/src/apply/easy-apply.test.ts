import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { interleave } from "../jobs/linkedin-search.js";
import { updateApplication, loadApplication } from "../memory/applications.js";
import { selectAutoApplyCandidates } from "../orchestrate/auto-apply.js";
import { buildSummary } from "../orchestrate/summary.js";
import { activatePerson, loadPerson } from "../person/context.js";
import { registerPerson } from "../person/register.js";
import type { JobEntry } from "../types.js";
import { advertisedMaxSalary, answerFor, appliedToCompany, loadEasyApplyConfig, recordOutcome, reviewReason } from "./easy-apply.js";

const config = {
  min_salary_sgd: 8000,
  answers: [
    { match: /^how many years .* selenium\s*\?/i, answer: "5" },
    { match: /notice period/i, answer: "14" },
  ],
};

test("only approved questions get an answer", () => {
  assert.equal(answerFor(config, "How many years of experience do you have with\n Selenium?"), "5");
  assert.equal(answerFor(config, "How many years of experience do you have with Cypress?"), undefined);
});

test("advertisedMaxSalary reads common ranges and ignores other numbers", () => {
  assert.equal(advertisedMaxSalary("Salary: $5,000 - $7,000 per month"), 7000);
  assert.equal(advertisedMaxSalary("SGD 3k-5k"), 5000);
  assert.equal(advertisedMaxSalary("Pay $8,000 to $10,000"), 10000);
  assert.equal(advertisedMaxSalary("8 - 10 years of experience, team of 5 to 7"), null);
});

test("interleave shares the limit across search terms", () => {
  assert.deepEqual(interleave([[1, 2, 3], [], [4, 5]]), [1, 4, 2, 5, 3]);
});

test("reviewReason flags restrictions, junior titles and low pay only", () => {
  assert.equal(reviewReason("Senior QA Engineer", "Mentor junior testers, embedded in the squad.", config), null);
  assert.match(reviewReason("Junior QA Engineer", "Testing", config) ?? "", /junior/);
  assert.match(reviewReason("QA Lead", "Singaporeans only", config) ?? "", /singaporeans/);
  assert.match(reviewReason("QA Lead", "Salary $5,000 - $7,000", config) ?? "", /7000/);
});

test("outcomes are recorded once and never retried or downgraded", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-easy-"));
  try {
    registerPerson({
      id: "tester",
      name: "Test User",
      email: "test@example.com",
      phone: "+65-12345678",
      titles: ["QA Lead"],
      keywords: ["Selenium"],
      repoRoot: repo,
    });
    const person = loadPerson("tester", repo);
    activatePerson(person);
    assert.equal(loadEasyApplyConfig(), null);

    const job = (n: number, company: string): JobEntry => ({
      id: `linkedin-${n}`,
      title: "QA Lead",
      company,
      url: `https://www.linkedin.com/jobs/view/${n}/`,
      location: "Singapore",
      remote: false,
      match_score: 0.95,
      keywords_matched: [],
      status: "discovered",
      description: "Selenium",
      scraped_at: new Date(Date.now() - (n === 6 ? 40 : 1) * 86_400_000).toISOString(),
    });
    const jobs = [job(1, "Asks"), job(2, "Closed"), job(3, "Flaky"), job(4, "Done Pte Ltd"), job(5, "Fresh"), job(6, "Stale")];
    fs.mkdirSync(path.dirname(person.paths.jobsQueue), { recursive: true });
    fs.writeFileSync(person.paths.jobsQueue, JSON.stringify(jobs));

    recordOutcome(jobs[0], { outcome: "needs_user", reason: "new question: X" });
    recordOutcome(jobs[1], { outcome: "closed", reason: "closed" });
    recordOutcome(jobs[2], { outcome: "error", reason: "timeout" });
    updateApplication("linkedin-4", { company: "Done Pte Ltd", title: "QA Lead", status: "submitted" });
    recordOutcome(jobs[3], { outcome: "needs_user", reason: "late" });

    assert.equal(loadApplication("linkedin-4")?.status, "submitted");
    assert.equal(appliedToCompany("Done"), true);
    assert.equal(appliedToCompany("Fresh"), false);
    const ids = () => selectAutoApplyCandidates(person, "auto", 10, { live: true }).map((j) => j.id);
    assert.deepEqual(ids(), ["linkedin-3", "linkedin-5"]);
    recordOutcome(jobs[2], { outcome: "error", reason: "timeout" });
    assert.deepEqual(ids(), ["linkedin-5"]);

    const summary = buildSummary(person, []);
    assert.match(summary, /Needs you \(2\)/);
    assert.match(summary, /new question: X/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
