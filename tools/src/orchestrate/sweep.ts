import type { PersonContext } from "../person/context.js";
import { loadQueue } from "../cv/tailor.js";
import { checkEmergencyStop } from "../harness/state.js";
import { enrichQueueDescriptions, isEnrichEnabled } from "../jobs/enrich-jd.js";
import { loadPreferences } from "../jobs/score.js";
import { searchJobs } from "../jobs/search.js";
import {
  findApplication,
  listApplications,
  shouldSkipApplication,
  updateApplication,
} from "../memory/applications.js";
import { processInbox } from "../memory/process-inbox.js";
import { withPersonRunLock } from "./cron.js";
import { buildDigest, type DigestRole, type SweepDigest } from "./digest.js";

export interface SweepOptions {
  noSearch?: boolean;
  enrich?: boolean;
  limit?: number;
  usePlaywright?: boolean;
  /** When true (e.g. headless cron), keep digest_delivered: false until delivered. */
  deferDelivery?: boolean;
}

export async function runSweep(
  person: PersonContext,
  opts: SweepOptions = {}
): Promise<SweepDigest> {
  return withPersonRunLock(person, async () => {
    checkEmergencyStop();
    await processInbox();

    if (!opts.noSearch) {
      await searchJobs({ usePlaywright: opts.usePlaywright });
    }
    if (opts.enrich || isEnrichEnabled()) {
      await enrichQueueDescriptions({ limit: opts.limit }).catch((err) => {
        console.warn(`Enrich skipped: ${(err as Error).message}`);
      });
    }

    const prefs = loadPreferences();
    const queue = loadQueue()
      .filter((j) => j.status !== "filtered" && j.match_score >= prefs.min_match_score)
      .sort((a, b) => b.match_score - a.match_score);

    const limited = opts.limit && opts.limit > 0 ? queue.slice(0, opts.limit) : queue;
    const newRoles: DigestRole[] = [];
    const readyToApply: DigestRole[] = [];
    const paused: DigestRole[] = [];
    let skippedCount = 0;

    const autoMode = person.manifest.auto_apply.mode === "auto";
    const autoMinScore = person.manifest.auto_apply.min_score;

    for (const job of limited) {
      const tracked = findApplication(
        {
          jobId: job.id,
          externalUrl: job.external_url ?? job.url,
          company: job.company,
          title: job.title,
        },
        person.paths.applicationsDir
      );

      const digestEntry: DigestRole = {
        job_id: job.id,
        company: job.company,
        title: job.title,
        location: job.location,
        match_score: job.match_score,
        url: job.external_url ?? job.url,
      };

      if (!tracked) {
        if (autoMode) {
          const autoStatus = job.match_score >= autoMinScore ? "approved" : "cv_ready";
          updateApplication(
            job.id,
            {
              company: job.company,
              title: job.title,
              location: job.location,
              external_url: job.external_url ?? job.url,
              status: autoStatus,
              applicant: person.applicantKey,
              source: "daily-sweep",
            },
            { dir: person.paths.applicationsDir }
          );
          if (autoStatus === "approved") readyToApply.push(digestEntry);
        } else {
          updateApplication(
            job.id,
            {
              company: job.company,
              title: job.title,
              location: job.location,
              external_url: job.external_url ?? job.url,
              status: "asked",
              digest_delivered: !opts.deferDelivery,
              applicant: person.applicantKey,
              source: "daily-sweep",
            },
            { dir: person.paths.applicationsDir }
          );
          newRoles.push(digestEntry);
        }
        continue;
      }

      if (tracked.status === "asked" && tracked.digest_delivered === false) {
        if (!opts.deferDelivery) {
          updateApplication(
            tracked.job_id,
            { company: tracked.company, digest_delivered: true },
            { dir: person.paths.applicationsDir }
          );
        }
        newRoles.push({ ...digestEntry, job_id: tracked.job_id });
      } else if (tracked.status === "approved") {
        readyToApply.push({ ...digestEntry, job_id: tracked.job_id });
      } else if (tracked.status === "paused") {
        paused.push({ ...digestEntry, job_id: tracked.job_id });
      } else if (shouldSkipApplication(tracked.status)) {
        skippedCount++;
      }
    }

    const seenPaused = new Set(paused.map((p) => p.job_id));
    for (const rec of listApplications(person.paths.applicationsDir, { status: "paused" })) {
      if (!seenPaused.has(rec.job_id)) {
        paused.push({
          job_id: rec.job_id,
          company: rec.company,
          title: rec.title ?? "",
          location: rec.location ?? "",
          match_score: 0,
          url: rec.external_url ?? "",
        });
      }
    }

    return buildDigest(person, {
      newRoles,
      readyToApply,
      paused,
      skippedCount,
    });
  });
}
