import test from "node:test";
import assert from "node:assert/strict";
import {
  jobsNeedingEnrichment,
  storageStateToCookies,
  applyEnrichmentResults,
} from "./enrich-jd.js";
import type { JobEntry } from "../types.js";

function job(partial: Partial<JobEntry>): JobEntry {
  return {
    id: "linkedin-1",
    title: "QA Engineer",
    company: "DBS",
    url: "https://www.linkedin.com/jobs/view/123",
    location: "Singapore",
    remote: false,
    match_score: 0.8,
    keywords_matched: [],
    status: "discovered",
    description: "QA Engineer at DBS",
    ...partial,
  };
}

test("jobsNeedingEnrichment selects stub LinkedIn descriptions", () => {
  const jobs = [
    job({ id: "a", description: "QA Engineer at DBS" }), // stub -> needs
    job({ id: "b", description: "x".repeat(300) }), // rich -> skip
    job({ id: "c", url: "https://example.com/job/1", description: "short" }), // non-linkedin -> skip
    job({ id: "d", url: "", description: "short" }), // no url -> skip
  ];
  const ids = jobsNeedingEnrichment(jobs).map((j) => j.id);
  assert.deepEqual(ids, ["a"]);
});

test("storageStateToCookies handles storageState object and raw list", () => {
  const fromState = storageStateToCookies({
    cookies: [
      { name: "li_at", value: "abc", domain: ".linkedin.com" },
      { bad: true },
    ],
  });
  assert.equal(fromState.length, 1);
  assert.equal((fromState[0] as { name: string }).name, "li_at");

  const fromList = storageStateToCookies([{ name: "x", value: "y" }]);
  assert.equal(fromList.length, 1);

  assert.deepEqual(storageStateToCookies(null), []);
  assert.deepEqual(storageStateToCookies({}), []);
});

test("applyEnrichmentResults hydrates ok results and flags gated", () => {
  const jobs = [job({ id: "a" }), job({ id: "b" }), job({ id: "c" })];
  const { updated, gated, gatedIds } = applyEnrichmentResults(jobs, {
    a: { description: "Full JD ".repeat(20), ok: true },
    b: { description: "", ok: false, gated: true },
    c: { description: "tiny", ok: true }, // too short -> ignored
  });
  assert.equal(updated, 1);
  assert.equal(gated, 1);
  assert.deepEqual(gatedIds, ["b"]);
  assert.match(jobs[0].description ?? "", /Full JD/);
  assert.ok(jobs[0].scraped_at);
  assert.equal(jobs[2].description, "QA Engineer at DBS"); // unchanged
});
