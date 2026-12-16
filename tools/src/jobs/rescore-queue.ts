import { loadQueue, saveQueue } from "../cv/tailor.js";
import { loadPreferences, scoreJob, filterJobTitle } from "./score.js";

/**
 * Re-score queued jobs against the active person's preferences.
 * Non-matching jobs are marked "filtered" (never deleted) so applied/tailored
 * history stays intact (F7).
 */
export function rescoreQueue(): number {
  const prefs = loadPreferences();
  const jobs = loadQueue();
  for (const job of jobs) {
    if (!filterJobTitle(job.title, prefs)) {
      if (job.status !== "applied") {
        job.status = "filtered";
      }
      continue;
    }
    const { score, matched } = scoreJob(
      job.title,
      `${job.title} ${job.company} ${job.location} ${job.description ?? ""}`,
      prefs
    );
    job.match_score = score;
    job.keywords_matched = matched;
    if (job.status === "filtered") {
      job.status = "discovered";
    } else if (job.status === "tailored" && score < prefs.min_match_score) {
      job.status = "discovered";
    }
  }
  saveQueue(jobs);
  return jobs.filter((j) => j.status !== "filtered" && j.match_score >= prefs.min_match_score).length;
}
