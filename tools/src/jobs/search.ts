import fs from "node:fs";
import { loadPreferences, mockSearchJobs } from "./score.js";
import { linkedInSearchJobs, searchedRecently, SEARCH_UNAVAILABLE } from "./linkedin-search.js";
import { saveQueue } from "../cv/tailor.js";
import { isEnvEnabled } from "../person/env.js";
import { JOBS_QUEUE } from "../paths.js";

export async function searchJobs(
  options: { usePlaywright?: boolean; page?: import("playwright").Page } = {}
): Promise<number> {
  const prefs = loadPreferences();
  const useLinkedIn = options.usePlaywright || isEnvEnabled("LINKEDIN_SEARCH");
  let jobs: import("../types.js").JobEntry[] = [];

  const { loadQueue, saveQueue } = await import("../cv/tailor.js");
  const existing = loadQueue();
  const existingIds = new Set(existing.map((j) => j.id));

  if (useLinkedIn) {
    try {
      jobs = await linkedInSearchJobs(15, options.page, existingIds, searchedRecently(existing));
    } catch (e) {
      if ((e as Error).message === SEARCH_UNAVAILABLE) throw e;
      console.warn("LinkedIn search failed:", e);
    }
    if (jobs.length === 0) {
      console.warn("LinkedIn returned 0 new jobs — not falling back to mocks when LINKEDIN_SEARCH=1");
    }
  } else if (isEnvEnabled("ALLOW_MOCKS")) {
    jobs = mockSearchJobs(prefs);
    jobs = jobs.filter((j) => !existingIds.has(j.id));
    console.warn("Using mock jobs (ALLOW_MOCKS=1) — never use with live apply");
  } else {
    console.warn("Mock jobs disabled — set CV_AGENT_LINKEDIN_SEARCH=1 or CV_AGENT_ALLOW_MOCKS=1");
  }

  // Merge new jobs into the existing queue to preserve status/history of applied jobs!
  const mergedJobs = [...existing];
  for (const newJob of jobs) {
    if (!existingIds.has(newJob.id)) {
      mergedJobs.push(newJob);
    }
  }

  const { rescoreQueue } = await import("./rescore-queue.js");
  saveQueue(mergedJobs);

  // Optional read-only JD hydration between search and tailor (default OFF).
  // Enrich BEFORE rescore so fuller descriptions feed keyword scoring.
  const { isEnrichEnabled, enrichQueueDescriptions } = await import("./enrich-jd.js");
  if (isEnrichEnabled() && jobs.length > 0) {
    try {
      await enrichQueueDescriptions({ page: options.page });
    } catch (e) {
      console.warn("JD enrich failed (continuing without enrichment):", e);
    }
  }

  const qualifying = rescoreQueue();
  console.log(`Found ${jobs.length} jobs (${qualifying} ≥ min score) → ${JOBS_QUEUE}`);
  return jobs.length;
}
