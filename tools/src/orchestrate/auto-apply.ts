import type { PersonContext } from "../person/context.js";
import { isEnvEnabled } from "../person/env.js";
import { loadQueue, tailorJob } from "../cv/tailor.js";
import { assertValidForPipeline } from "../cv/validate.js";
import { runPipeline } from "../harness/runner.js";
import { checkEmergencyStop } from "../harness/state.js";
import { loadPreferences } from "../jobs/score.js";
import {
  findApplication,
  isTerminalStatus,
  listApplications,
  shouldSkipApplication,
  updateApplication,
} from "../memory/applications.js";
import { listPendingLlmRequests } from "../llm/requests.js";
import { loadEasyApplyConfig, runEasyApplyBatch, type EasyApplyResult } from "../apply/easy-apply.js";
import { withPersonRunLock } from "./cron.js";
import { publishSummary } from "./summary.js";
import { dateKeyInTz, todayApplies } from "./ledger.js";
import type { JobEntry } from "../types.js";

export type AutoApplyMode = "dry_run" | "ask_once" | "auto";

export interface AutoApplyOptions {
  mode?: AutoApplyMode;
  max?: number;
  live?: boolean;
}

export interface AutoApplyAttempt {
  job_id: string;
  company: string;
  title: string;
  status: "submitted" | "dry_run" | "paused" | "needs_llm" | "failed";
  run_id?: string;
  blockers?: string[];
}

export interface AutoApplyResult {
  person: string;
  mode: AutoApplyMode;
  live: boolean;
  daily_cap: number;
  used_today: number;
  remaining_before: number;
  attempted: AutoApplyAttempt[];
  paused_job_id?: string;
  needs_llm_requests: string[];
  /** Outcome per role for unattended LinkedIn Easy Apply runs. */
  easy_apply?: EasyApplyResult[];
  warnings: string[];
}

/** Listings found longer ago than this are mostly closed. */
const MAX_LISTING_AGE_DAYS = 30;

const MODE_RANK: Record<AutoApplyMode, number> = {
  dry_run: 0,
  ask_once: 1,
  auto: 2,
};

export function selectAutoApplyCandidates(
  person: PersonContext,
  mode: AutoApplyMode,
  limit: number,
  opts: { live?: boolean; now?: Date } = {}
): JobEntry[] {
  if (limit <= 0) return [];
  const prefs = loadPreferences();
  const queue = loadQueue();
  const minScore =
    mode === "auto"
      ? Math.max(prefs.min_match_score, person.manifest.auto_apply.min_score)
      : prefs.min_match_score;
  const todayKey = dateKeyInTz(opts.now ?? new Date(), person.manifest.schedule.timezone);
  const alreadyDryRunToday = (rec?: { last_dry_run_at?: string } | null): boolean => {
    if (opts.live || !rec?.last_dry_run_at) return false;
    const ts = new Date(rec.last_dry_run_at);
    if (Number.isNaN(ts.getTime())) return false;
    return dateKeyInTz(ts, person.manifest.schedule.timezone) === todayKey;
  };

  if (mode === "ask_once") {
    const approvedRecords = listApplications(person.paths.applicationsDir, { status: "approved" });
    const approvedById = new Map(approvedRecords.map((r) => [r.job_id, r]));
    const selected: JobEntry[] = [];
    for (const job of queue) {
      if (selected.length >= limit) break;
      if (job.status === "filtered" || job.status === "applied") continue;
      const matched =
        approvedById.get(job.id) ??
        findApplication(
          {
            jobId: job.id,
            externalUrl: job.external_url ?? job.url,
            company: job.company,
            title: job.title,
          },
          person.paths.applicationsDir
        );
      if (matched?.status === "approved" && !alreadyDryRunToday(matched)) {
        selected.push(job);
      }
    }
    return selected;
  }

  return queue
    .filter((job) => {
      if (job.status === "filtered" || job.status === "applied") return false;
      if (job.match_score < minScore) return false;
      if (mode === "auto" && opts.live) {
        const age = (opts.now ?? new Date()).getTime() - Date.parse(job.scraped_at ?? "");
        if (!(age < MAX_LISTING_AGE_DAYS * 86_400_000)) return false;
      }
      const tracked = findApplication(
        {
          jobId: job.id,
          externalUrl: job.external_url ?? job.url,
          company: job.company,
          title: job.title,
        },
        person.paths.applicationsDir
      );
      if (tracked) {
        if (mode === "auto") {
          if (isTerminalStatus(tracked.status) || tracked.status === "paused" || tracked.hold_reason) return false;
        } else if (shouldSkipApplication(tracked.status)) {
          return false;
        }
        if (alreadyDryRunToday(tracked)) return false;
      }
      return true;
    })
    .sort((a, b) => b.match_score - a.match_score)
    .slice(0, limit);
}

export async function runAutoApply(
  person: PersonContext,
  opts: AutoApplyOptions = {}
): Promise<AutoApplyResult> {
  return withPersonRunLock(person, async () => {
    checkEmergencyStop();
    const warnings: string[] = [];
    const allowedMode = person.manifest.auto_apply.mode;
    const requestedMode = opts.mode ?? allowedMode;

    if (MODE_RANK[requestedMode] > MODE_RANK[allowedMode]) {
      throw new Error(
        `Requested mode "${requestedMode}" exceeds ${person.id}'s manifest auto_apply.mode "${allowedMode}"`
      );
    }

    const prefs = loadPreferences();
    const dailyCap = Math.min(person.manifest.auto_apply.daily_cap, prefs.daily_apply_cap);
    const usedToday = todayApplies(person);
    const remainingBefore = Math.max(0, dailyCap - usedToday);
    const batchLimit = opts.max && opts.max > 0 ? Math.min(opts.max, remainingBefore) : remainingBefore;

    let live = !!opts.live;
    if (requestedMode === "dry_run" && live) {
      live = false;
      warnings.push("Mode is dry_run; forcing live=false");
    }
    if (live && !person.manifest.auto_apply.live) {
      live = false;
      warnings.push(`Manifest auto_apply.live is false for ${person.id}; forcing dry-run`);
    }
    if (live && !isEnvEnabled("LIVE_ADAPTER")) {
      live = false;
      warnings.push("CV_AGENT_LIVE_ADAPTER=1 is not set; forcing dry-run");
    }

    if (live) {
      assertValidForPipeline(true);
    }

    const easyApply = live && requestedMode === "auto" ? loadEasyApplyConfig() : null;
    if (easyApply) {
      const jobs = batchLimit > 0
        ? selectAutoApplyCandidates(person, "auto", Infinity, { live }).filter((j) => /linkedin\.com\/jobs\/view/.test(j.url))
        : [];
      const results = await runEasyApplyBatch(jobs, easyApply, batchLimit);
      publishSummary(person, results);
      return {
        person: person.id,
        mode: requestedMode,
        live,
        daily_cap: dailyCap,
        used_today: usedToday,
        remaining_before: remainingBefore,
        attempted: [],
        needs_llm_requests: [],
        easy_apply: results,
        warnings: [...warnings, ...results.filter((r) => r.outcome === "stopped").map((r) => r.reason ?? "stopped")],
      };
    }

    const candidates = selectAutoApplyCandidates(person, requestedMode, batchLimit, { live });
    const attempted: AutoApplyAttempt[] = [];
    const needsLlmIds: string[] = [];
    let pausedJobId: string | undefined;

    for (const job of candidates) {
      checkEmergencyStop();
      try {
        await tailorJob(job.id, 0);
        const state = await runPipeline("apply_one", {
          strict: true,
          live,
          maxApplies: 1,
          jobId: job.id,
          dryRun: !live,
        });

        const llmBlockers = state.blockers.filter((b) => b.includes("needs_llm:"));
        for (const b of llmBlockers) {
          const id = b.split("needs_llm:")[1];
          if (id) needsLlmIds.push(id);
        }

        if (llmBlockers.length > 0) {
          attempted.push({
            job_id: job.id,
            company: job.company,
            title: job.title,
            status: "needs_llm",
            run_id: state.run_id,
            blockers: state.blockers,
          });
          pausedJobId = job.id;
          break;
        }

        if (state.status === "paused") {
          attempted.push({
            job_id: job.id,
            company: job.company,
            title: job.title,
            status: "paused",
            run_id: state.run_id,
            blockers: state.blockers,
          });
          pausedJobId = job.id;
          break;
        }

        const attemptStatus = live && state.submitted ? "submitted" : "dry_run";
        if (attemptStatus === "dry_run") {
          const existing = findApplication(
            { jobId: job.id, externalUrl: job.external_url ?? job.url, company: job.company, title: job.title },
            person.paths.applicationsDir
          );
          const todayKey = dateKeyInTz(new Date(), person.manifest.schedule.timezone);
          const recordedToday =
            existing?.last_dry_run_at &&
            dateKeyInTz(new Date(existing.last_dry_run_at), person.manifest.schedule.timezone) === todayKey;
          if (!recordedToday) {
            const safeStatus =
              existing?.status === "approved" || existing?.status === "cv_ready" ? existing.status : "dry_run";
            updateApplication(job.id, {
              company: job.company,
              title: job.title,
              external_url: job.external_url ?? job.url,
              status: safeStatus,
              last_dry_run_at: new Date().toISOString(),
            });
          }
        }
        attempted.push({
          job_id: job.id,
          company: job.company,
          title: job.title,
          status: attemptStatus,
          run_id: state.run_id,
        });
      } catch (err) {
        attempted.push({
          job_id: job.id,
          company: job.company,
          title: job.title,
          status: "failed",
          blockers: [(err as Error).message],
        });
        if ((err as Error).message.includes("paused")) {
          pausedJobId = job.id;
          break;
        }
      }
    }

    for (const pending of listPendingLlmRequests(person)) {
      if (!needsLlmIds.includes(pending.id)) needsLlmIds.push(pending.id);
    }

    return {
      person: person.id,
      mode: requestedMode,
      live,
      daily_cap: dailyCap,
      used_today: usedToday,
      remaining_before: remainingBefore,
      attempted,
      paused_job_id: pausedJobId,
      needs_llm_requests: needsLlmIds,
      warnings,
    };
  });
}
