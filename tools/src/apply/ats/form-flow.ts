import type { Locator, Page } from "playwright";
import {
  attachAndVerifyResume,
  checkRequiredFieldsComplete,
  detectValidationErrors,
  scrollAndFillAll,
  scrollAndFillCurrentPage,
  type RequiredFieldCheck,
} from "./fill-common.js";
import { fillFieldsViaA11y } from "./a11y.js";
import { resolveAndPersistUnknownFields } from "./resolve-unknown.js";
import { detectCaptcha, isCaptchaSolved, waitForCaptchaAndResubmit, waitForCaptchaSolve } from "./captcha.js";
import { verifyExternalSubmission } from "./verify-submission.js";
import { loadAtsPattern, recordAtsPattern, type AtsPattern } from "../../memory/ats-patterns.js";
import { activePerson } from "../../person/context.js";
import { loadProfile } from "../../profile.js";

const MAX_PAGES = 15;

const NEXT_SELECTORS = [
  "button:has-text('Save and continue')",
  "button:has-text('Save and Continue')",
  "button[data-automation-id='bottom-navigation-next-button']",
  "a.btn--next",
  ".btn--next",
  "button:has-text('Next')",
  "button:has-text('Continue')",
  "button:has-text('continue')",
  "button:has-text('Continue to')",
  "a:has-text('Continue')",
];

async function looksLikeSubmitButton(loc: Locator): Promise<boolean> {
  const text = ((await loc.innerText().catch(() => "")) ?? "").toLowerCase();
  return /submit|apply for|send application/.test(text);
}

const SUBMIT_SELECTORS = [
  "button.postings-btn.template-btn-submit.cerulean",
  "button.postings-btn.template-btn-submit:not(.hidden)",
  "#btn-submit",
  ".postings-btn.template-btn-submit",
  "button.postings-btn.template-btn-submit",
  "button:has-text('SUBMIT APPLICATION')",
  "button:has-text('Submit application')",
  "button:has-text('Submit Application')",
  "button >> text=/submit application/i",
  "button.template-btn-submit",
  "button[data-qa='btn-submit']",
  "button[data-automation-id='submitButton']",
  "#submit_app",
  "input[value='Submit Application']",
  "input[value='SUBMIT APPLICATION']",
  "button:has-text('Submit')",
  "button >> text=/^submit$/i",
  "input[type='submit']",
  "button[type='submit']",
  "button:has-text('Apply')",
  "button:has-text('Send')",
];

const COOKIE_OVERLAY_SELECTORS = [
  "#onetrust-accept-btn-handler",
  "#onetrust-reject-all-handler",
  ".onetrust-close-btn-handler",
  "button:has-text('Accept All Cookies')",
  "button:has-text('Accept all cookies')",
  "button:has-text('DISMISS')",
  "button:has-text('Dismiss')",
  "button:has-text('Accept')",
  "button:has-text('I Accept')",
  "button:has-text('Got it')",
];

export interface FormFlowOptions {
  page: Page;
  resumePdfPath: string;
  live: boolean;
  platform: string;
  beforePageLoop?: () => Promise<void>;
  /** Extra fill pass (Lever: profile + CV + question scroll). */
  afterFillPass?: () => Promise<void>;
  /** Platform-specific page fill (Lever: question-only scroll, not full DOM scan). */
  fillPage?: (page: Page) => Promise<number | { filled: number }>;
}

export interface FormFlowResult {
  ok: boolean;
  stepsReached: number;
  blockers: string[];
  pagesVisited: number;
  submitClicked: boolean;
}

async function scrollForNavigationButtons(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
  await new Promise((r) => setTimeout(r, 600));
}

async function findVisibleButton(page: Page, selectors: string[]): Promise<Locator | null> {
  await scrollForNavigationButtons(page);
  for (const sel of selectors) {
    const locs = page.locator(sel);
    const count = await locs.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const loc = locs.nth(i);
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      if (await loc.isVisible().catch(() => false)) return loc;
    }
  }
  return null;
}

async function dismissCookieBanner(page: Page): Promise<void> {
  for (const sel of COOKIE_OVERLAY_SELECTORS) {
    const dismiss = page.locator(sel).first();
    if ((await dismiss.count().catch(() => 0)) === 0) continue;
    if (!(await dismiss.isVisible().catch(() => false))) continue;
    await dismiss.click({ timeout: 3000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function findSubmitButton(page: Page): Promise<Locator | null> {
  await dismissCookieBanner(page);
  for (let scroll = 0; scroll < 3; scroll++) {
    await scrollForNavigationButtons(page);
    for (const sel of SUBMIT_SELECTORS) {
      const locs = page.locator(sel);
      const count = await locs.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const loc = locs.nth(i);
        await loc.scrollIntoViewIfNeeded().catch(() => {});
        if (await loc.isVisible().catch(() => false)) {
          if (sel === "button[type='submit']" || sel === "input[type='submit']") {
            let text = await loc.innerText().catch(() => "");
            if (!text) {
              text = await loc.getAttribute("value").catch(() => "") || "";
            }
            text = text.toLowerCase();
            if (/next|continue|save/i.test(text) && !/submit|apply/i.test(text)) {
              continue; // Actually a next button, not a final submit button
            }
          }
          const enabled = await loc.isEnabled().catch(() => false);
          console.log(`  Submit button matched selector: ${sel}${enabled ? "" : " (disabled)"}`);
          return loc;
        }
      }
    }
    // A11y-tree fallback: match by accessible role+name when CSS selectors miss.
    const roleNames = [/submit\s+application/i, /^submit$/i, /send\s+application/i];
    for (const name of roleNames) {
      const roleSubmit = page.getByRole("button", { name }).first();
      if ((await roleSubmit.count().catch(() => 0)) > 0 && (await roleSubmit.isVisible().catch(() => false))) {
        console.log(`  Submit button matched role: ${name}`);
        return roleSubmit;
      }
    }
    await page.evaluate(() => window.scrollBy(0, 600)).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

async function pageHasFileInput(page: Page): Promise<boolean> {
  return (await page.locator("input[type='file']").count().catch(() => 0)) > 0;
}

async function waitForDomChange(page: Page, prevUrl: string): Promise<void> {
  await new Promise((r) => setTimeout(r, 1500));
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (page.url() !== prevUrl) return;
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
  }
}

async function needsEmailVerification(page: Page): Promise<boolean> {
  const body = (await page.locator("body").innerText().catch(() => "")).toLowerCase();
  return (
    body.includes("verify your email") ||
    body.includes("verification email") ||
    body.includes("confirm your email") ||
    body.includes("check your inbox")
  );
}

function learnKey(platform: string, pageUrl: string): string {
  if (platform !== "custom") return platform;
  try { return new URL(pageUrl).hostname; } catch { return "generic"; }
}

function blockForRequired(check: Awaited<ReturnType<typeof checkRequiredFieldsComplete>>): string {
  return check.unknown.length > 0 ? "unknown_required_field" : "required_fields_missing";
}

/**
 * Before pausing on unknown required fields, try grounded resolution from
 * profile/memory (resolve-unknown.ts), persist any answers, refill, recheck.
 */
async function resolveUnknownsAndRecheck(
  page: Page,
  check: RequiredFieldCheck,
  fillPage: (p: Page) => Promise<number>
): Promise<{ check: RequiredFieldCheck; deferredRequestIds: string[] }> {
  if (check.complete || check.unknown.length === 0) {
    return { check, deferredRequestIds: [] };
  }
  const { resolved, deferredRequestIds } = await resolveAndPersistUnknownFields(check.unknown as any);
  if (resolved.length === 0) {
    return { check, deferredRequestIds };
  }
  for (const r of resolved) {
    console.log(`  Resolved unknown required field (${r.source}): ${r.question}`);
  }
  await fillPage(page);
  return { check: await checkRequiredFieldsComplete(page), deferredRequestIds };
}

/**
 * Multi-page ATS apply flow: scroll+fill each page, attach CV when file input appears,
 * navigate Next/Continue until Submit page, then mandatory CV verify + required check +
 * Submit click (with one post-validation retry).
 */
export async function runAtsFormFlow(opts: FormFlowOptions): Promise<FormFlowResult> {
  const { page, resumePdfPath, live, platform } = opts;
  const known = loadAtsPattern(learnKey(platform, page.url()));
  const result: FormFlowResult = {
    ok: false,
    stepsReached: 0,
    blockers: [],
    pagesVisited: 0,
    submitClicked: false,
  };
  const stuckTimeout = Date.now() + 120000;

  if (opts.beforePageLoop) await opts.beforePageLoop();
  await dismissCookieBanner(page);
  if (opts.afterFillPass) {
    try {
      await opts.afterFillPass();
    } catch (e) {
      const msg = String(e);
      if (msg.includes("resume_not_attached")) {
        result.blockers.push("resume_not_attached");
        return result;
      }
      if (page.isClosed() || msg.includes("has been closed") || msg.includes("crashed")) {
        result.blockers.push("browser_closed");
        return result;
      }
      throw e;
    }
  }
  if (page.isClosed()) {
    result.blockers.push("browser_closed");
    return result;
  }

  const fillPage = async (p: Page): Promise<number> => {
    let filled = 0;
    if (opts.fillPage) {
      const r = await opts.fillPage(p);
      filled = typeof r === "number" ? r : r.filled;
    } else {
      filled = await scrollAndFillAll(p);
    }
    // Semantic sweep: a11y role+name discovery catches fields CSS missed.
    filled += await fillFieldsViaA11y(p).catch(() => 0);
    return filled;
  };

  let resumeAttached = false;
  let resumeRequired = false;

  for (let i = 0; i < MAX_PAGES; i++) {
    if (page.isClosed()) {
      result.blockers.push("browser_closed");
      return result;
    }
    result.pagesVisited++;
    result.stepsReached++;

    await fillPage(page);

    resumeRequired = true;
    const attach = await attachAndVerifyResume(
      page,
      page,
      resumePdfPath,
      known?.resume_upload_selector ?? "input[type='file']"
    );
    if (attach.attached) resumeAttached = true;
    await fillPage(page);

    const req = await checkRequiredFieldsComplete(page);
    const submitBtn = await findSubmitButton(page);
    let nextBtn = await findVisibleButton(page, NEXT_SELECTORS);
    if (nextBtn && (await looksLikeSubmitButton(nextBtn))) nextBtn = null;

    if (submitBtn && req.complete) {
      break;
    }

    if (nextBtn) {
      const prevUrl = page.url();
      await nextBtn.scrollIntoViewIfNeeded().catch(() => {});
      await nextBtn.click({ timeout: 10000 }).catch(() => {});
      await waitForDomChange(page, prevUrl);
      
      if (page.url() === prevUrl) {
        const errors = await detectValidationErrors(page);
        if (errors.length > 0) {
          console.warn(`  Blocked from advancing by validation errors: ${errors.join("; ")}`);
          result.blockers.push("validation_error", ...errors.map(e => `error:${e}`));
          recordFlowPattern(platform, page.url(), known, result);
          return result;
        } else {
          continue;
        }
      } else {
        continue;
      }
    }

    if (submitBtn && !req.complete) {
      await fillPage(page);
      const initialRetry = await checkRequiredFieldsComplete(page);
      const { check: retry, deferredRequestIds } = await resolveUnknownsAndRecheck(
        page,
        initialRetry,
        fillPage
      );
      if (retry.complete) break;
      for (const reqId of deferredRequestIds) result.blockers.push(`needs_llm:${reqId}`);
      result.blockers.push(blockForRequired(retry));
      console.warn(`  Required fields still empty: ${retry.missing.join("; ")}`);
      recordFlowPattern(platform, page.url(), known, result);
      return result;
    }

    if (!submitBtn && !nextBtn) {
      await fillPage(page);
      const retrySubmit = await findSubmitButton(page);
      if (Date.now() > stuckTimeout) {
        console.warn("  Form appears stuck submitting without error message");
        result.blockers.push("submit_stuck");
        recordFlowPattern(platform, page.url(), known, result);
        return result;
      }
      if (retrySubmit) break;
      
      const retryReq = await checkRequiredFieldsComplete(page);
      if (!retryReq.complete) {
        console.warn(`  Blocked from advancing due to required fields: ${retryReq.missing.join("; ")}`);
        result.blockers.push(blockForRequired(retryReq));
        recordFlowPattern(platform, page.url(), known, result);
        return result;
      }

      console.warn("  No Submit or Next button visible on ATS form");
      result.blockers.push("unknown_form");
      recordFlowPattern(platform, page.url(), known, result);
      return result;
    }
  }

  if (result.pagesVisited >= MAX_PAGES) {
    result.blockers.push("stuck_before_submit");
    recordFlowPattern(platform, page.url(), known, result);
    return result;
  }

  // --- Submit phase ---
  await fillPage(page);
  result.stepsReached++;

  if (resumeRequired && !resumeAttached) {
    const attach = await attachAndVerifyResume(
      page,
      page,
      resumePdfPath,
      known?.resume_upload_selector
    );
    if (!attach.attached) {
      result.blockers.push("resume_not_attached");
      recordFlowPattern(platform, page.url(), known, result);
      return result;
    }
    resumeAttached = true;
    await fillPage(page);
  }

  const preSubmit = await checkRequiredFieldsComplete(page);
  if (!preSubmit.complete) {
    if (opts.afterFillPass) await opts.afterFillPass();
    const initialReq = await checkRequiredFieldsComplete(page);
    const { check: retryReq, deferredRequestIds } = await resolveUnknownsAndRecheck(
      page,
      initialReq,
      fillPage
    );
    if (!retryReq.complete) {
      for (const reqId of deferredRequestIds) result.blockers.push(`needs_llm:${reqId}`);
      result.blockers.push(blockForRequired(retryReq));
      console.warn(`  Pre-submit required fields missing: ${retryReq.missing.join("; ")}`);
      recordFlowPattern(platform, page.url(), known, result);
      return result;
    }
  }

  const submitBtn = await findSubmitButton(page);
  if (!submitBtn) {
    result.blockers.push("unknown_form");
    recordFlowPattern(platform, page.url(), known, result);
    return result;
  }

  if (!live) {
    result.ok = true;
    recordFlowPattern(platform, page.url(), known, result);
    return result;
  }

  const applyUrl = page.url();

  // Captcha visible before submit — wait for user solve, then automation clicks Submit.
  if (await detectCaptcha(page) && !(await isCaptchaSolved(page))) {
    await waitForCaptchaSolve(page);
  }

  await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
  await submitBtn.click({ timeout: 15000 }).catch(() => {
    result.blockers.push("submit_click_failed");
  });
  result.submitClicked = true;
  result.stepsReached++;
  await new Promise((r) => setTimeout(r, 2500));

  // Post-click HTML5 / inline validation — refill once and retry submit.
  let validation = await detectValidationErrors(page);
  if (validation.length > 0) {
    console.warn(`  Post-submit validation errors: ${validation.join("; ")}`);
    await fillPage(page);
    const initialRecheck = await checkRequiredFieldsComplete(page);
    const { check: recheck, deferredRequestIds } = await resolveUnknownsAndRecheck(
      page,
      initialRecheck,
      fillPage
    );
    if (!recheck.complete) {
      for (const reqId of deferredRequestIds) result.blockers.push(`needs_llm:${reqId}`);
      result.blockers.push(blockForRequired(recheck));
      recordFlowPattern(platform, page.url(), known, result);
      return result;
    }
    const retrySubmit = await findSubmitButton(page);
    if (retrySubmit) {
      await retrySubmit.click({ timeout: 15000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 2500));
      validation = await detectValidationErrors(page);
      if (validation.length > 0) {
        result.blockers.push("required_fields_missing");
        console.warn(`  Validation still blocking: ${validation.join("; ")}`);
        recordFlowPattern(platform, page.url(), known, result);
        return result;
      }
    }
  }

  let verification = await verifyExternalSubmission(page, platform, applyUrl, {
    originalUrl: applyUrl,
  });

  if (!verification.confirmed) {
    const captchaVisible = await detectCaptcha(page);
    const stillOnForm = page.url().toLowerCase().includes("/apply");
    const needsCaptchaWait =
      captchaVisible ||
      stillOnForm ||
      result.blockers.includes("submit_click_failed");

    if (needsCaptchaWait && !(await needsEmailVerification(page))) {
      const captchaWait = await waitForCaptchaAndResubmit(page);
      if (captchaWait.submitClicked) {
        result.submitClicked = true;
        result.stepsReached++;
      }
      verification = await verifyExternalSubmission(page, platform, applyUrl, {
        originalUrl: applyUrl,
      });
      if (!verification.confirmed && (captchaWait.timedOut || !captchaWait.solved)) {
        result.blockers.push("captcha_or_email_verification");
      } else if (!verification.confirmed) {
        result.blockers.push("submit_clicked_no_confirmation");
      }
    }
  }

  const body = (await page.locator("body").innerText().catch(() => "")).toLowerCase();
  // Body-text fallback only counts once we've left the apply form — on-form
  // toasts (Lever CV-upload "Success!") must not confirm a submission.
  const leftApplyForm =
    !page.url().toLowerCase().includes("/apply") &&
    page.url().split(/[?#]/)[0] !== applyUrl.split(/[?#]/)[0];
  if (verification.confirmed) {
    result.ok = true;
  } else if (await needsEmailVerification(page)) {
    result.blockers.push("captcha_or_email_verification");
  let pid = "<id>";
  try { pid = activePerson().id; } catch { /* fallback */ }
  console.warn(`  Email verification required — complete on ATS page, then run cv-agent --person ${pid} resume`);
  } else if (leftApplyForm && (body.includes("thank") || body.includes("submitted") || body.includes("received"))) {
    result.ok = true;
  } else if (!result.blockers.includes("captcha_or_email_verification")) {
    result.blockers.push("submit_clicked_no_confirmation");
  }

  recordFlowPattern(platform, page.url(), known, result);
  return result;
}

function recordFlowPattern(
  platform: string,
  pageUrl: string,
  known: AtsPattern | undefined,
  result: FormFlowResult
): void {
  let fullName = "";
  let location = "Singapore";
  try {
    const profile = loadProfile();
    fullName = profile.personal.name;
    location = activePerson().manifest.defaults.location ?? profile.personal.location ?? "Singapore";
  } catch {
    fullName = "";
  }
  const patch: AtsPattern = {
    redirect_host: known?.redirect_host,
    resume_upload_selector: known?.resume_upload_selector ?? "input[type='file']",
    submit_strategy: "multi-page scroll+fill → required check → Submit (validation retry)",
    multi_page: result.pagesVisited > 1,
    next_button_selector: known?.next_button_selector,
    field_mappings: {
      ...(fullName ? { "Full name": fullName } : {}),
      "Current location": location,
    },
  };
  if (result.submitClicked) patch.success_signals = { last_matched: new Date().toISOString() };
  if (result.pagesVisited > 1) patch.multi_page = true;
  if (result.blockers.length) patch.blockers_seen = result.blockers;
  recordAtsPattern(learnKey(platform, pageUrl), patch);
}
