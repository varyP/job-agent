import fs from "node:fs";
import path from "node:path";
import { auditTextArtifact } from "../cv/audit-artifact.js";
import { generateOutputs, resolveTailoredResumePaths } from "../cv/generate.js";
import { ensureProfileExists } from "../cv/import.js";
import { tailorQueue, tailorSingleFromBase, loadQueue } from "../cv/tailor.js";
import { validateAll, printValidation } from "../cv/validate.js";
import { searchJobs } from "../jobs/search.js";
import { loadPreferences } from "../jobs/score.js";
import { atsScore, skillTermsFor, skillTermsProblem } from "../cv/ats-score.js";
import { activePerson } from "../person/context.js";
import { isEnvEnabled, setEnvFlag } from "../person/env.js";
import { recordApply, todayApplies } from "../orchestrate/ledger.js";
import { enforceAgentPolicy } from "../agent/policy.js";
import { withBrowserSession, closeSharedBrowser, getSharedBrowser } from "../apply/linkedin.js";
import { closeAtsBrowsers, getAtsPage } from "../apply/ats/browser.js";
import { detectAtsPlatform } from "../apply/ats/detect.js";
import {
  finalizeExternalSubmission,
  screenshotExternalConfirmation,
  verifyExternalSubmission,
} from "../apply/ats/verify-submission.js";
import { continueExternalApply } from "../apply/external.js";
import { applyToJob } from "../apply/router.js";
import { assertRealJob } from "../jobs/guard.js";
import { wasAlreadyApplied } from "../memory/learnings.js";
import { findApplication, loadApplication, shouldSkipApplication } from "../memory/applications.js";
import { getOrCreateSiteAccount, siteKeyFromUrl } from "../memory/site-accounts.js";
import { STOP_FILE, RUNS_DIR } from "../paths.js";
import {
  appendLearning,
  checkEmergencyStop,
  initRun,
  latestRun,
  loadRunState,
  loadWorkflow,
  markStep,
  saveRunState,
} from "./state.js";
import type { RunState } from "../types.js";

export type StepHandler = (state: RunState, ctx: RunContext) => Promise<void>;

export interface RunContext {
  strict: boolean;
  live: boolean;
  maxApplies: number;
  jobId?: string;
  candidateIds?: string[];
  dryRun: boolean;
  browserPage?: import("playwright").Page;
}

const PAUSE_BLOCKERS = [
  "browser_closed",
  "not_logged_in",
  "stuck_before_submit",
  "submit_clicked_no_confirmation",
  "captcha_or_email_verification",
  "unknown_form",
  "external_click_failed",
  "resume_not_attached",
  "required_fields_missing",
  "unknown_required_field",
];

function isPauseBlocker(blocker: string): boolean {
  return PAUSE_BLOCKERS.includes(blocker) || blocker.startsWith("needs_llm:");
}

const handlers: Record<string, StepHandler> = {
  import: async (state) => {
    ensureProfileExists();
    markStep(state, "import", "passed");
  },
  validate: async (state, ctx) => {
    const result = validateAll(ctx.strict);
    printValidation(result);
    if (!result.ok && ctx.strict) {
      markStep(state, "validate", "failed", { errors: result.errors });
      throw new Error("Validation failed");
    }
    markStep(state, "validate", "passed", { warnings: result.warnings });
  },
  validate_artifacts: async (state) => {
    const { validateArtifacts, printValidation } = await import("../cv/validate.js");
    const result = validateArtifacts();
    printValidation(result);
    if (!result.ok) throw new Error(result.errors.join("; "));
    markStep(state, "validate_artifacts", "passed");
  },
  generate: async (state) => {
    generateOutputs();
    markStep(state, "generate", "passed");
  },
  search: async (state, ctx) => {
    const { processInbox } = await import("../memory/process-inbox.js");
    await processInbox();
    const count = await searchJobs({
      usePlaywright: isEnvEnabled("LINKEDIN_SEARCH"),
      page: ctx.browserPage,
    });
    markStep(state, "search", "passed", { jobs_found: count });
  },
  tailor: async (state, ctx) => {
    const prefs = loadPreferences();
    if (ctx.jobId) {
      await tailorSingleFromBase(ctx.jobId);
      markStep(state, "tailor", "passed", { job_id: ctx.jobId });
    } else {
      const dirs = await tailorQueue(prefs.min_match_score);
      markStep(state, "tailor_batch", "passed", { tailored: dirs.length });
    }
  },
  apply: async (state, ctx) => {
    if (ctx.live && !isEnvEnabled("LIVE_ADAPTER")) {
      throw new Error(
        "Live apply blocked: Playwright adapter not enabled. Set CV_AGENT_LIVE_ADAPTER=1 after manual review."
      );
    }
    const person = activePerson();
    const prefs = loadPreferences();
    const allJobs = loadQueue();
    const jobs = ctx.jobId
      ? allJobs.filter((j) => j.id === ctx.jobId)
      : ctx.candidateIds
        ? allJobs.filter((j) => ctx.candidateIds!.includes(j.id))
        : allJobs.filter((j) => j.match_score >= prefs.min_match_score && j.status === "tailored");

    let applied = 0;
    const effectiveDailyCap = Math.min(person.manifest.auto_apply.daily_cap, prefs.daily_apply_cap);
    const remainingDaily = Math.max(0, effectiveDailyCap - todayApplies(person));
    const cap = ctx.live ? Math.min(ctx.maxApplies, remainingDaily) : jobs.length;
    const queue = loadQueue();
    const useLinkedIn = isEnvEnabled("LINKEDIN_SEARCH") || ctx.live;

    const runApplyLoop = async (page?: import("playwright").Page) => {
      for (const job of jobs) {
        if (applied >= cap) break;
        checkEmergencyStop();
        state.current_job_id = job.id;
        state.duplicate_key = `linkedin:${job.company}:${job.title}:${job.url}`;
        state.confirmation_evidence = null;

        if (wasAlreadyApplied(state.duplicate_key)) {
          console.log(`Skip duplicate (already submitted): ${job.company} — ${job.title}`);
          continue;
        }

        const tracked = findApplication({
          jobId: job.id,
          externalUrl: job.external_url,
          company: job.company,
          title: job.title,
        });
        if (tracked && shouldSkipApplication(tracked.status)) {
          console.log(
            `Skip ${job.company} — ${job.title}: tracker record ${tracked.job_id} is "${tracked.status}"`
          );
          continue;
        }

        assertRealJob(job);

        const tailoredDir = await resolveTailoredResumePaths(job.id);
        if (!fs.existsSync(tailoredDir.cvTxt)) {
          console.error(`Missing tailored cv.txt for ${job.id} — skipping this job`);
          continue;
        }
        const { cvTxt: cvPath, cvPdf: resumePdf } = tailoredDir;
        if (!resumePdf) {
          console.error(`Missing tailored PDF for ${job.id} — run tailor step again (cv.html missing) — skipping this job`);
          continue;
        }

        if (prefs.ats_min_score) {
          const cvText = fs.readFileSync(cvPath, "utf8");
          const problem = skillTermsProblem(prefs, cvText);
          if (problem) {
            console.warn(`Skip ${job.company} — ${job.title}: ${problem}`);
            state.blockers.push(`${job.id}:skill_terms_missing`);
            continue;
          }
          const ats = atsScore(`${job.title} ${job.description ?? ""}`, cvText, skillTermsFor(prefs) ?? undefined);
          console.log(`  ATS coverage ${ats.score}${ats.missing.length ? ` (missing: ${ats.missing.join(", ")})` : ""}`);
          if (ats.score < prefs.ats_min_score) {
            console.warn(`Skip ${job.company} — ${job.title}: ATS ${ats.score} < ${prefs.ats_min_score}`);
            state.blockers.push(`${job.id}:ats_below_min`);
            continue;
          }
        }

        let audit: ReturnType<typeof auditTextArtifact> | null = null;
        let applyResult: import("../apply/router.js").ApplyResult | undefined;
        const phases = ["prepare", "fill", "pre_submit_audit", "submit", "verify_confirmation"];
        for (const phase of phases) {
          state.current_apply_phase = phase;
          saveRunState(state);

          if (phase === "pre_submit_audit") {
            const cvText = fs.readFileSync(cvPath, "utf8");
            audit = auditTextArtifact(cvText, cvPath);
            state.resume_sha256 = audit.sha256;
            if (!audit.ok) {
              markStep(state, "apply", "failed", { job_id: job.id, errors: audit.errors });
              state.status = "failed";
              saveRunState(state);
              throw new Error(`Artifact audit failed for ${job.id}: ${audit.errors.join("; ")}`);
            }
            continue;
          }

          if (phase === "submit") {
            const appRecord = loadApplication(job.id);
            const cachedExternalUrl = job.external_url ?? appRecord?.external_url;
            const canSkipLinkedIn =
              !!cachedExternalUrl && !cachedExternalUrl.includes("linkedin.com");

            if (!page && !canSkipLinkedIn) {
              throw new Error("Browser required for apply — set CV_AGENT_LINKEDIN_SEARCH=1 or use --live");
            }
            if (!ctx.live) console.log(`[DRY-RUN] Would submit to ${job.company} — ${job.title}`);
            else console.log(`[LIVE] Submitting to ${job.company} — ${job.title}`);

            if (canSkipLinkedIn) {
              const { externalApply } = await import("../apply/external.js");
              job.external_url = cachedExternalUrl;
              job.apply_type = "external";
              if (appRecord?.ats_platform) {
                job.ats_platform = appRecord.ats_platform as typeof job.ats_platform;
              }
              applyResult = await externalApply(job, resumePdf, { live: ctx.live });
            } else {
              applyResult = await applyToJob(job, cvPath, resumePdf, {
                live: ctx.live,
                page: page!,
              });
            }

            if (applyResult.blockers.length) {
              state.blockers.push(...applyResult.blockers.map((b) => `${job.id}:${b}`));
            }

            if (!applyResult.ok) {
              const paused = applyResult.blockers.some(isPauseBlocker);
              state.status = paused ? "paused" : "failed";
              saveRunState(state);
              if (paused) {
                console.warn(`Apply paused for ${job.id}: ${applyResult.blockers.join(", ")}`);
              } else {
                console.error(
                  `Apply blocked for ${job.id}: ${applyResult.blockers.join(", ") || "unknown"} — skipping to next job`
                );
              }
              break;
            }

            if (ctx.live) {
              if (applyResult.applyType === "external") {
                state.confirmation_evidence =
                  applyResult.confirmationEvidence ??
                  (applyResult.confirmed ? "external_page" : null);
              } else if (applyResult.blockers.includes("already_applied")) {
                // LinkedIn badge alone is not proof of external ATS submission.
                state.confirmation_evidence = null;
                state.status = "paused";
                state.blockers.push(`${job.id}:already_applied_no_external`);
                console.warn(
                  "  LinkedIn shows already applied — no external ATS URL. Skipping false submit."
                );
              } else {
                state.confirmation_evidence = applyResult.applyType;
              }
            }
            break;
          }

          if (phase === "verify_confirmation" && ctx.live) {
            const isExternal =
              job.apply_type === "external" || applyResult?.applyType === "external";

            if (isExternal) {
              // External success is verified on the ATS confirmation page — not LinkedIn.
              if (applyResult?.confirmationEvidence) {
                state.confirmation_evidence = applyResult.confirmationEvidence;
                break;
              }

              const app = loadApplication(job.id);
              const externalUrl = job.external_url ?? app?.external_url;
              if (!externalUrl) {
                state.status = "paused";
                state.blockers.push(`${job.id}:missing_external_url`);
                saveRunState(state);
                throw new Error("Apply paused: no external ATS URL — cannot verify submission");
              }

              const platform = job.ats_platform ?? detectAtsPlatform(externalUrl);
              const { account } = getOrCreateSiteAccount(externalUrl);
              const profileKey = account.browser_profile ?? siteKeyFromUrl(externalUrl);
              const { page: atsPage } = await getAtsPage(profileKey, {
                reuseOnly: true,
                hostHint: new URL(externalUrl).host,
                skipNavigation: true,
              });

              const verification = await verifyExternalSubmission(atsPage, platform, externalUrl, {
                originalUrl: externalUrl,
              });

              if (!verification.confirmed) {
                state.status = "paused";
                state.blockers.push("captcha_or_missing_confirmation");
                saveRunState(state);
                throw new Error(
                  `Apply paused: ATS confirmation not verified — run cv-agent --person ${person.id} resume after captcha is solved`
                );
              }

              const confirmShot = await screenshotExternalConfirmation(atsPage, job.id);
              state.confirmation_evidence = verification.evidence;
              finalizeExternalSubmission({
                jobId: job.id,
                company: job.company,
                externalUrl,
                atsPlatform: platform,
                evidence: verification.evidence,
                screenshotPath: confirmShot,
              });
            } else if (!state.confirmation_evidence) {
              state.status = "paused";
              state.blockers.push("captcha_or_missing_confirmation");
              saveRunState(state);
              throw new Error(
                `Apply paused: confirmation not verified (CAPTCHA/2FA?) — run cv-agent --person ${person.id} resume after resolving`
              );
            }
          }
        }

        if (!audit) {
          throw new Error(`Pre-submit audit did not run for ${job.id}`);
        }

        if (state.status === "paused" || (ctx.live && !state.confirmation_evidence)) {
          continue;
        }

        const qJob = queue.find((j) => j.id === job.id);
        if (qJob) {
          qJob.status = ctx.live ? "applied" : "tailored";
          if (job.external_url) qJob.external_url = job.external_url;
          if (job.ats_platform) qJob.ats_platform = job.ats_platform;
          if (job.apply_type) qJob.apply_type = job.apply_type;
        }

        appendLearning({
          job_id: job.id,
          duplicate_key: state.duplicate_key,
          result: ctx.live ? "submitted" : "dry_run",
          resume_sha256: audit.sha256,
          company: job.company,
        });
        if (ctx.live) {
          recordApply(person, 1);
        }
        applied++;
      }
    };

    const needsBrowser =
      useLinkedIn &&
      jobs.length > 0 &&
      !jobs.every((j) => {
        const app = loadApplication(j.id);
        const cached = j.external_url ?? app?.external_url;
        return !!cached && !cached.includes("linkedin.com");
      });

    try {
      if (needsBrowser) {
        if (ctx.browserPage) {
          await runApplyLoop(ctx.browserPage);
        } else {
          await withBrowserSession(async (page) => {
            await runApplyLoop(page);
          });
        }
      } else if (jobs.length > 0) {
        await runApplyLoop();
      }
    } finally {
      // On a manual pause (captcha/verification/missing resume), KEEP the ATS
      // browser open so the user can finish in the same window. Close it only
      // when the run is not paused.
      if (state.status !== "paused") {
        await closeAtsBrowsers();
      } else {
        console.warn(
          "  ⏸ Leaving the ATS window OPEN — solve captcha only; automation submits on resume."
        );
      }
      if (!ctx.browserPage) {
        await closeSharedBrowser();
      }
    }

    const { saveQueue } = await import("../cv/tailor.js");
    saveQueue(queue);
    markStep(state, ctx.jobId ? "apply" : "apply_batch", "passed", { applied, live: ctx.live });
  },
};

function pipelineUsesLinkedInBrowser(pipelineName: string, ctx: RunContext): boolean {
  const wf = loadWorkflow();
  const pipeline = wf.pipelines[pipelineName];
  if (!pipeline) return false;
  const cmds = new Set(pipeline.steps.map((s) => s.cmd));
  const linkedInEnv = isEnvEnabled("LINKEDIN_SEARCH");
  const needsSearchBrowser = cmds.has("search") && linkedInEnv;
  if (cmds.has("apply") && ctx.jobId) {
    const job = loadQueue().find((j) => j.id === ctx.jobId);
    const app = job ? loadApplication(job.id) : null;
    const cachedExternalUrl = job?.external_url ?? app?.external_url;
    if (cachedExternalUrl && !cachedExternalUrl.includes("linkedin.com")) {
      return needsSearchBrowser;
    }
  }
  const needsApplyBrowser = cmds.has("apply") && (linkedInEnv || ctx.live);
  return needsSearchBrowser || needsApplyBrowser;
}

export async function runPipeline(
  pipelineName: string,
  ctx: RunContext
): Promise<RunState> {
  enforceAgentPolicy();
  const wf = loadWorkflow();
  const pipeline = wf.pipelines[pipelineName];
  if (!pipeline) throw new Error(`Unknown pipeline: ${pipelineName}`);

  const state = initRun(pipelineName, {
    live: ctx.live,
    maxApplies: ctx.maxApplies,
    jobId: ctx.jobId,
  });

  const useSharedBrowser = pipelineUsesLinkedInBrowser(pipelineName, ctx);
  const runCtx: RunContext = { ...ctx };

  try {
    if (useSharedBrowser) {
      const { page } = await getSharedBrowser();
      runCtx.browserPage = page;
    }
    for (const step of pipeline.steps) {
      checkEmergencyStop();
      const handler = handlers[step.cmd];
      if (!handler) throw new Error(`No handler for cmd: ${step.cmd}`);
      await handler(state, runCtx);
      if (step.on_fail === "halt" && state.steps[step.id]?.status === "failed") break;
    }
    if (state.status !== "paused") state.status = "completed";
  } catch (e) {
    if (state.status !== "paused") state.status = "failed";
    state.blockers.push(String(e));
    saveRunState(state);
    throw e;
  } finally {
    // Keep ATS browser open on a manual pause so the user can finish there.
    if (state.status !== "paused") {
      await closeAtsBrowsers();
    }
    if (useSharedBrowser) {
      await closeSharedBrowser();
    }
  }
  saveRunState(state);
  return state;
}

export function resumeRun(runId?: string): RunState | null {
  const state = findPausedRun(runId);
  if (!state || state.status !== "paused") {
    console.log("No paused run to resume");
    return state;
  }
  if (fs.existsSync(STOP_FILE)) {
    throw new Error("Emergency stop active");
  }
  state.status = "running";
  saveRunState(state);
  return state;
}

function findPausedRun(runId?: string): RunState | null {
  if (runId) return loadRunState(runId);
  if (!fs.existsSync(RUNS_DIR)) return null;
  const dirs = fs
    .readdirSync(RUNS_DIR)
    .filter((d) => fs.existsSync(path.join(RUNS_DIR, d, "state.json")))
    .sort()
    .reverse();
  for (const d of dirs) {
    const s = loadRunState(d);
    if (s.status === "paused") return s;
  }
  return latestRun();
}

/** Resume a paused external apply — reuses the open ATS window, skips LinkedIn. */
export async function resumeExternalApply(
  runId?: string,
  opts?: { manualConfirm?: boolean; jobId?: string }
): Promise<RunState | null> {
  setEnvFlag("REUSE_ATS", "1");
  enforceAgentPolicy();
  checkEmergencyStop();

  let state = runId ? loadRunState(runId) : findPausedRun();
  const jobId = opts?.jobId ?? state?.current_job_id;
  if (!jobId) {
    console.log("No paused job to resume — pass --job <id>");
    return state;
  }

  const appRecord = loadApplication(jobId);
  if (!state) {
    state = initRun("resume", { live: true, jobId });
  } else if (state.status === "paused") {
    state.status = "running";
    saveRunState(state);
  } else if (appRecord?.status !== "paused" && !opts?.jobId) {
    console.log("No paused run to resume");
    return state;
  }

  const queue = loadQueue();
  const job = queue.find((j) => j.id === jobId);
  if (!job) throw new Error(`Job not found in queue: ${jobId}`);

  const app = loadApplication(jobId);
  const externalUrl = job.external_url ?? app?.external_url;
  if (!externalUrl) throw new Error(`No external_url for ${jobId} — cannot resume`);

  job.external_url = externalUrl;
  job.apply_type = "external";
  job.ats_platform = (job.ats_platform ?? app?.ats_platform ?? detectAtsPlatform(externalUrl)) as typeof job.ats_platform;

  const tailoredDir = await resolveTailoredResumePaths(jobId);
  if (!tailoredDir.cvPdf) {
    throw new Error(`Missing tailored PDF for ${jobId}`);
  }

  state.current_job_id = jobId;
  state.duplicate_key =
    state.duplicate_key ?? `linkedin:${job.company}:${job.title}:${job.url}`;
  saveRunState(state);

  console.log(`Resuming external apply: ${job.company} (${jobId})`);

  try {
    const applyResult = await continueExternalApply(job, tailoredDir.cvPdf, {
      live: true,
      skipNavigation: true,
      manualConfirm: opts?.manualConfirm,
      verifyOnly: true,
    });

    if (applyResult.blockers.length) {
      state.blockers.push(...applyResult.blockers.map((b) => `${jobId}:${b}`));
    }

    if (applyResult.ok) {
      state.status = "completed";
      state.confirmation_evidence = applyResult.confirmationEvidence ?? "external_page";
      state.submitted = true;
      appendLearning({
        job_id: jobId,
        duplicate_key: state.duplicate_key,
        result: "submitted",
        resume_sha256: state.resume_sha256,
        company: job.company,
      });
      const qJob = queue.find((j) => j.id === jobId);
      if (qJob) qJob.status = "applied";
      const { saveQueue } = await import("../cv/tailor.js");
      saveQueue(queue);
      recordApply(activePerson(), 1);
    } else if (applyResult.blockers.some(isPauseBlocker)) {
      state.status = "paused";
      console.warn(`  Resume paused: ${applyResult.blockers.join(", ")}`);
    } else {
      state.status = "failed";
    }

    saveRunState(state);
    return state;
  } finally {
    if (state.status !== "paused") {
      await closeAtsBrowsers();
    } else {
      console.warn(`  ⏸ ATS window left open — solve captcha only, then run cv-agent --person ${activePerson().id} resume`);
    }
  }
}

export function printStatus(): void {
  const state = latestRun();
  if (!state) {
    console.log("No runs yet");
    return;
  }
  console.log(JSON.stringify(state, null, 2));
}
