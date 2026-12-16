import path from "node:path";
import fs from "node:fs";
import { chromium, type BrowserContext, type Page } from "playwright";
import { assertRealJob } from "../jobs/guard.js";
import { fillScreeningFields } from "./screening.js";
import { attachAndVerifyResume } from "./ats/fill-common.js";
import { applyStealthInitScript, stealthContextOptions, STEALTH_ARGS } from "./ats/stealth.js";
import { loadAtsPattern, recordAtsPattern } from "../memory/ats-patterns.js";
import { updateApplication } from "../memory/applications.js";
import { clearProfileLocks } from "../browser/cleanup.js";
import { BROWSER_PROFILE, OUTPUT_ROOT } from "../paths.js";
import type { JobEntry } from "../types.js";

let sharedContext: BrowserContext | null = null;
let launchPromise: Promise<BrowserContext> | null = null;

async function launchContext(): Promise<BrowserContext> {
  if (sharedContext) return sharedContext;
  if (launchPromise) return launchPromise;

  launchPromise = (async () => {
    clearProfileLocks(BROWSER_PROFILE);
    try {
      const ctx = await chromium.launchPersistentContext(BROWSER_PROFILE, {
        headless: false,
        viewport: { width: 1280, height: 900 },
        ...stealthContextOptions(),
        // Scheduled runs happen with the window covered or the screen off.
        args: [...STEALTH_ARGS, "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"],
      });
      await applyStealthInitScript(ctx);
      sharedContext = ctx;
      return ctx;
    } catch (e) {
      const msg = String(e);
      if (msg.includes("existing browser session") || msg.includes("already in use")) {
        let pid = "<id>";
        try { const { activePerson } = await import("../person/context.js"); pid = activePerson().id; } catch { /* fallback */ }
        throw new Error(
          `LinkedIn browser profile in use — run: cv-agent --person ${pid} browser-cleanup, close Chrome for Testing, retry`
        );
      }
      throw e;
    } finally {
      launchPromise = null;
    }
  })();

  return launchPromise;
}

export async function getSharedBrowser(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await launchContext();
  const page = context.pages()[0] ?? (await context.newPage());
  return { context, page };
}

export async function closeSharedBrowser(): Promise<void> {
  launchPromise = null;
  if (sharedContext) {
    await sharedContext.close().catch(() => {});
    sharedContext = null;
  }
}

export async function withBrowser<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  const owned = !sharedContext;
  const { page } = await getSharedBrowser();
  try {
    return await fn(page);
  } finally {
    if (owned) await closeSharedBrowser();
  }
}

export async function withBrowserSession<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  const { page } = await getSharedBrowser();
  try {
    return await fn(page);
  } finally {
    await closeSharedBrowser();
  }
}

/** Reuse shared browser without closing (search → apply within one pipeline run). */
export async function withSharedBrowser<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  const { page } = await getSharedBrowser();
  return fn(page);
}

export async function linkedInLoginWait(timeoutMs = 180000): Promise<void> {
  await withBrowserSession(async (page) => {
    console.log(`Opening LinkedIn — log in if needed. Session persists in ${BROWSER_PROFILE}`);
    await page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded", timeout: 60000 });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const url = page.url();
      if (!url.includes("/login") && !url.includes("/authwall") && !url.includes("checkpoint")) {
        console.log("LinkedIn session ready.");
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error("LinkedIn login timeout — complete login in the browser window and retry");
  });
}

export interface EasyApplyDryRunResult {
  ok: boolean;
  easyApplyFound: boolean;
  stepsReached: number;
  blockers: string[];
  fieldsSeen: string[];
}

export async function linkedInEasyApply(
  job: JobEntry,
  resumePath: string,
  options: { live?: boolean; resumePdfPath?: string; page?: Page } = {}
): Promise<EasyApplyDryRunResult> {
  assertRealJob(job);
  const live = options.live ?? false;
  const result: EasyApplyDryRunResult = {
    ok: false,
    easyApplyFound: false,
    stepsReached: 0,
    blockers: [],
    fieldsSeen: [],
  };

  console.log(`LinkedIn adapter [${live ? "LIVE" : "dry-run"}]: ${job.url}`);
  console.log(`  Resume: ${resumePath}`);
  if (options.resumePdfPath) console.log(`  PDF: ${options.resumePdfPath}`);

  const run = async (p: Page) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await p.goto(job.url, { waitUntil: "load", timeout: 60000 });
        break;
      } catch (e) {
        const msg = String(e);
        if (attempt < 2 && (msg.includes("ERR_ABORTED") || msg.includes("Timeout"))) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        throw e;
      }
    }
    await new Promise((r) => setTimeout(r, 3000));

    if (p.url().includes("/login") || p.url().includes("/authwall")) {
      result.blockers.push("not_logged_in");
      console.warn("  Blocker: not logged in — run: cv-agent --person <id> login");
      return result;
    }

    // LinkedIn renders the Easy Apply control as either a <button> or an <a>,
    // with obfuscated class names. Match on aria-label / text and require a
    // VISIBLE element so we never pick a hidden sticky-header duplicate.
    // Match ONLY the main top-card apply control. Its aria-label is unique
    // ("Easy Apply to this job"); bare text selectors are avoided because the
    // similar-jobs sidebar cards also render an "Easy Apply" badge.
    const easyApplySelectors = [
      "button[aria-label*='Easy Apply']",
      "a[aria-label*='Easy Apply']",
      "button.jobs-apply-button:has-text('Easy Apply')",
    ];
    let easyApply = p.locator(easyApplySelectors[0]).first();
    let hasEasyApply = false;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !hasEasyApply) {
      if (p.isClosed()) break;
      for (const sel of easyApplySelectors) {
        if (p.isClosed()) break;
        const visible = p.locator(`${sel} >> visible=true`).first();
        if ((await visible.count().catch(() => 0)) > 0) {
          easyApply = visible;
          hasEasyApply = true;
          break;
        }
      }
      if (!hasEasyApply) await new Promise((r) => setTimeout(r, 1000));
    }
    result.easyApplyFound = hasEasyApply;

    if (!hasEasyApply) {
      if (p.isClosed()) {
        result.blockers.push("browser_closed");
        console.warn("  Blocker: browser closed during apply — keep the Chrome window open");
        return result;
      }
      const alreadyApplied = (await p.locator("text=/Application submitted/i").count()) > 0;
      if (alreadyApplied) {
        result.blockers.push("already_applied");
        console.warn("  Blocker: already applied to this job");
      } else {
        const offLinkedIn = (await p.locator("text=/Responses managed off LinkedIn/i").count()) > 0;
        const external = offLinkedIn || (await p.locator("a.jobs-apply-button--top-card").count()) > 0;
        result.blockers.push(external ? "external_apply_only" : "no_apply_button");
        console.warn(`  Blocker: ${result.blockers[0]}`);
      }
      const shotDir = live ? "apply" : "dry-run";
      const shot = path.join(OUTPUT_ROOT, shotDir, job.id, "no-easy-apply.png");
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      await p.screenshot({ path: shot }).catch(() => {});
      return result;
    }

    try {
      await easyApply.click({ timeout: 8000 });
    } catch {
      result.blockers.push("easy_apply_unclickable");
      return result;
    }
    await new Promise((r) => setTimeout(r, 2000));
    result.stepsReached = 1;

    const modal = p.locator(".jobs-easy-apply-modal, [data-test-modal], div[role='dialog']").first();
    const known = loadAtsPattern("linkedin_easy_apply");

    // The résumé step usually appears on a LATER modal page and pre-selects the
    // last-used resume behind an "Upload/Choose resume" control. We attach +
    // verify our tailored PDF on EVERY page where a résumé step is detected.
    let resumeStepSeen = false;
    let resumeAttached = false;
    const tryAttachResume = async (): Promise<void> => {
      if (!options.resumePdfPath || !fs.existsSync(options.resumePdfPath)) return;
      if (resumeAttached) return;
      const hasFileInput = (await modal.locator("input[type='file']").count().catch(() => 0)) > 0;
      const uploadCtrl = modal.locator(
        "button:has-text('Upload resume'), label:has-text('Upload resume'), " +
          "button:has-text('Choose'), button:has-text('Upload'), button[aria-label*='resume' i]"
      );
      const hasUploadCtrl = (await uploadCtrl.count().catch(() => 0)) > 0;
      const looksLikeResumeStep =
        hasFileInput ||
        hasUploadCtrl ||
        (await modal.locator("text=/resume|cv|curriculum/i").count().catch(() => 0)) > 0;
      if (!looksLikeResumeStep) return;
      resumeStepSeen = true;
      const ok = await attachAndVerifyResume(
        modal,
        p,
        options.resumePdfPath,
        known?.resume_upload_selector
      );
      if (ok.attached) {
        resumeAttached = true;
        console.log(`  Tailored résumé attached and verified${ok.filename ? `: ${ok.filename}` : ""}.`);
      }
    };

    await tryAttachResume();

    const labels = await modal.locator("label, legend, h3").allInnerTexts().catch(() => []);
    result.fieldsSeen = labels.map((t) => t.trim()).filter(Boolean).slice(0, 20);

    let safety = 0;
    while (safety++ < 12) {
      await fillScreeningFields(modal, p).catch(() => 0);
      await tryAttachResume();

      const submit = modal.locator(
        "button:has-text('Submit application'), button[aria-label*='Submit application']"
      );
      if ((await submit.count()) > 0) {
        // Rule #1: never submit unless the tailored résumé is confirmed attached.
        if (!resumeAttached) {
          await tryAttachResume();
        }
        if (!resumeAttached) {
          result.blockers.push("resume_not_attached");
          console.warn(
            resumeStepSeen
              ? "  Blocker: résumé step found but tailored CV could not be confirmed attached — not submitting."
              : "  Blocker: no résumé upload step detected — refusing to submit without the tailored CV."
          );
          recordAtsPattern("linkedin_easy_apply", { blockers_seen: ["resume_not_attached"] });
          break;
        }
        result.stepsReached++;
        if (live) {
          console.log("  Submitting application...");
          await submit.first().click({ timeout: 5000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 3000));
          const body = ((await p.locator("body").textContent().catch(() => "")) ?? "").toLowerCase();
          if (
            body.includes("application sent") ||
            body.includes("your application was sent") ||
            body.includes("application submitted")
          ) {
            result.ok = true;
            console.log("  Application submitted successfully.");
          } else {
            result.blockers.push("submit_clicked_no_confirmation");
            // It may have gone through: hold it so a later run cannot apply twice.
            updateApplication(job.id, {
              company: job.company,
              title: job.title,
              external_url: job.url,
              status: "paused",
              notes: "submit_clicked_no_confirmation",
            });
            const shot = path.join(OUTPUT_ROOT, "apply", job.id, "post-submit.png");
            fs.mkdirSync(path.dirname(shot), { recursive: true });
            await p.screenshot({ path: shot }).catch(() => {});
            console.warn(`  Submit clicked but not confirmed — verify manually. Screenshot: ${shot}`);
          }
        } else {
          console.log("  Reached final submit step — stopping (dry-run, no submit)");
          result.ok = true;
        }
        break;
      }

      const review = modal.locator("button:has-text('Review'), button[aria-label*='Review']");
      if ((await review.count()) > 0) {
        await review.first().click({ timeout: 5000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 1500));
        result.stepsReached++;
        continue;
      }

      const next = modal.locator(
        "button:has-text('Next'), button:has-text('Continue'), button[aria-label*='Continue']"
      );
      if ((await next.count()) > 0) {
        await next.first().click({ timeout: 5000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 1500));
        result.stepsReached++;
        const moreLabels = await modal.locator("label, legend").allInnerTexts().catch(() => []);
        result.fieldsSeen.push(...moreLabels.map((t) => t.trim()).filter(Boolean));
        continue;
      }

      result.blockers.push("stuck_before_submit");
      break;
    }

    const shotDir = live ? "apply" : "dry-run";
    const shot = path.join(OUTPUT_ROOT, shotDir, job.id, "easy-apply.png");
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    await p.screenshot({ path: shot }).catch(() => {});
    console.log(`  Steps: ${result.stepsReached}, fields: ${result.fieldsSeen.length}, screenshot: ${shot}`);

    // Persist what worked (or the blocker seen) for repeatability.
    if (resumeAttached || result.blockers.length) {
      recordAtsPattern("linkedin_easy_apply", {
        resume_upload_selector: resumeAttached ? "input[type='file']" : undefined,
        submit_strategy: "Submit application button after Next/Review loop",
        blockers_seen: result.blockers.length ? result.blockers : undefined,
      });
    }

    if (result.blockers.length === 0) result.ok = result.ok || !live;
    return result;
  };

  if (options.page) return run(options.page);
  return withBrowser(run);
}

export async function linkedInEasyApplyDryRun(
  job: JobEntry,
  resumePath: string,
  page?: Page
): Promise<EasyApplyDryRunResult> {
  return linkedInEasyApply(job, resumePath, { live: false, page });
}

export { BROWSER_PROFILE };
