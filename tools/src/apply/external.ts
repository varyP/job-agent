import path from "node:path";
import fs from "node:fs";
import type { Page } from "playwright";
import { assertRealJob } from "../jobs/guard.js";
import { getOrCreateSiteAccount, siteKeyFromUrl } from "../memory/site-accounts.js";
import { activePerson } from "../person/context.js";
import { isEnvEnabled } from "../person/env.js";
import { loadApplication } from "../memory/applications.js";
import { updateApplication } from "../memory/applications.js";
import { recordAtsPattern } from "../memory/ats-patterns.js";
import { OUTPUT_ROOT } from "../paths.js";
import type { AtsPlatform, JobEntry } from "../types.js";
import { detectAtsPlatform, isJobClosed } from "./ats/detect.js";
import { getAtsPage } from "./ats/browser.js";
import { runWorkdayAts } from "./ats/workday.js";
import { runGreenhouseAts } from "./ats/greenhouse.js";
import { runLeverAts } from "./ats/lever.js";
import { autoSubmitAfterCaptcha, runGenericAts } from "./ats/generic.js";
import { scrollAndFillLeverPage, validateResumePdfPath } from "./ats/fill-common.js";
import {
  finalizeExternalSubmission,
  screenshotExternalConfirmation,
  verifyExternalSubmission,
} from "./ats/verify-submission.js";
import type { ApplyResult } from "./router.js";

/**
 * Click "Apply on company website" on LinkedIn, capture the destination ATS URL
 * (following the LinkedIn → ATS redirect), then CLOSE the popup tab so we don't
 * leave two surfaces open. The actual apply runs in the dedicated ATS profile
 * context (see {@link externalApply}). Returns the captured URL only.
 */
async function captureExternalUrl(linkedInPage: Page): Promise<string> {
  const candidateSelectors = [
    "a[aria-label*='Apply on company website']",
    "button[aria-label*='Apply on company website']",
    "a[aria-label*='company website']",
    "button[aria-label*='company website']",
    "a.jobs-apply-button--top-card",
    "button.jobs-apply-button",
  ];
  let applyBtn = linkedInPage.locator(candidateSelectors[0]).first();
  let found = false;
  for (const sel of candidateSelectors) {
    const loc = linkedInPage.locator(`${sel} >> visible=true`).first();
    if ((await loc.count().catch(() => 0)) > 0) {
      applyBtn = loc;
      found = true;
      break;
    }
  }
  if (!found) {
    applyBtn = linkedInPage
      .locator("a:has-text('Apply'), button:has-text('Apply')")
      .locator("visible=true")
      .first();
  }

  const [popup] = await Promise.all([
    linkedInPage.context().waitForEvent("page", { timeout: 15000 }).catch(() => null),
    applyBtn.click(),
  ]);

  if (popup) {
    await popup.waitForLoadState("domcontentloaded", { timeout: 60000 }).catch(() => {});
    // Wait out the LinkedIn interstitial/redirect to the real ATS host.
    let url = popup.url();
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && (url === "about:blank" || url.includes("linkedin.com"))) {
      await popup.waitForTimeout(500);
      url = popup.url();
      if (url.includes("linkedin.com") && url.includes("url=")) {
        try {
          const parsedUrl = new URL(url);
          const targetUrl = parsedUrl.searchParams.get("url");
          if (targetUrl) {
            url = targetUrl;
            break;
          }
        } catch {
          // ignore parsing error
        }
      }
    }
    await popup.close().catch(() => {});
    return url;
  }

  // Same-tab navigation fallback: read the URL, then send LinkedIn back so the
  // shared session page isn't stranded on the ATS site.
  await linkedInPage.waitForTimeout(3000);
  const url = linkedInPage.url();
  await linkedInPage.goBack().catch(() => {});
  return url;
}

async function runPlatformHandler(
  platform: AtsPlatform,
  ctx: Parameters<typeof runWorkdayAts>[0]
): Promise<{ ok: boolean; stepsReached: number; blockers: string[] }> {
  switch (platform) {
    case "workday":
      return runWorkdayAts(ctx);
    case "greenhouse":
      return runGreenhouseAts(ctx);
    case "lever":
      return runLeverAts(ctx);
    default:
      return runGenericAts(ctx);
  }
}

export interface ExternalApplyOptions {
  live?: boolean;
  linkedInPage?: Page;
  /** Skip LinkedIn URL capture — use cached external_url and reuse ATS window. */
  reuseAts?: boolean;
  skipNavigation?: boolean;
}

async function driveExternalAts(
  job: JobEntry,
  resumePdfPath: string,
  externalUrl: string,
  platform: AtsPlatform,
  live: boolean,
  opts: {
    reuseAts?: boolean;
    skipNavigation?: boolean;
    linkedInPage?: Page;
    manualConfirm?: boolean;
    /** Resume path: verify on existing ATS tab only — do not re-fill the form. */
    verifyOnly?: boolean;
  }
): Promise<ApplyResult> {
  const result: ApplyResult = {
    ok: false,
    applyType: "external",
    blockers: [],
    stepsReached: 0,
    externalUrl,
    atsPlatform: platform,
  };

  const { key, account } = getOrCreateSiteAccount(externalUrl);
  const profileKey = account.browser_profile ?? siteKeyFromUrl(externalUrl);
  const hostHint = new URL(externalUrl).host;

  const { page: atsPage, context: atsContext, reused } = await getAtsPage(profileKey, {
    reuseOnly: opts.reuseAts,
    hostHint,
    targetUrl: externalUrl,
    skipNavigation: opts.skipNavigation,
  });

  if (opts.linkedInPage) {
    try {
      const liCookies = await opts.linkedInPage.context().cookies("https://www.linkedin.com");
      if (liCookies.length > 0) await atsContext.addCookies(liCookies);
    } catch {
      /* non-fatal */
    }
  }

  if (reused) {
    console.log(`  ATS surface reused — URL: ${atsPage.url()}`);
  }

  if (!opts.skipNavigation) {
    await atsPage.waitForTimeout(2000);
    if (await isJobClosed(atsPage)) {
      console.warn(`  Job posting is closed or not found (${externalUrl})`);
      result.blockers.push("job_closed");
      return result;
    }
  }

  const verifyOpts = { originalUrl: externalUrl, manualConfirm: opts.manualConfirm };

  if (live) {
    const preCheck = await verifyExternalSubmission(atsPage, platform, externalUrl, verifyOpts);
    if (preCheck.confirmed) {
      result.ok = true;
      result.confirmed = true;
      result.confirmationEvidence = preCheck.evidence;
      const confirmShot = await screenshotExternalConfirmation(atsPage, job.id);
      finalizeExternalSubmission({
        jobId: job.id,
        company: job.company,
        externalUrl,
        atsPlatform: platform,
        evidence: preCheck.evidence,
        screenshotPath: confirmShot,
      });
      updateApplication(job.id, {
        company: job.company,
        credentials_site_key: key,
        screenshots: [confirmShot],
      });
      return result;
    }
    if (opts.verifyOnly) {
      const onForm = atsPage.url().toLowerCase().includes("/apply");
      if (onForm) {
        if (platform === "lever") {
          console.log("  Resume: filling any empty required fields from answers.yaml...");
          const fillResult = await scrollAndFillLeverPage(atsPage);
          console.log(
            `  Lever questions: filled ${fillResult.filled} fields (${fillResult.unfilledRequired.length} still empty)`
          );
          if (fillResult.unfilledRequired.length > 0) {
            console.warn(`  Lever required still empty: ${fillResult.unfilledRequired.join("; ")}`);
          }
        }
        console.log("  Resume: auto-submitting on ATS form (user only solves captcha if shown)...");
        const auto = await autoSubmitAfterCaptcha(atsPage);
        if (auto.submitClicked) {
          await new Promise((r) => setTimeout(r, 2000));
          const postSubmit = await verifyExternalSubmission(atsPage, platform, externalUrl, verifyOpts);
          if (postSubmit.confirmed) {
            result.ok = true;
            result.confirmed = true;
            result.confirmationEvidence = postSubmit.evidence;
            result.blockers = [];
            const confirmShot = await screenshotExternalConfirmation(atsPage, job.id);
            finalizeExternalSubmission({
              jobId: job.id,
              company: job.company,
              externalUrl,
              atsPlatform: platform,
              evidence: postSubmit.evidence,
              screenshotPath: confirmShot,
            });
            updateApplication(job.id, {
              company: job.company,
              credentials_site_key: key,
              status: "submitted",
              confirmation_evidence: postSubmit.evidence,
              screenshots: [confirmShot],
            });
            return result;
          }
        }
        result.blockers.push(
          auto.captchaHandled ? "captcha_or_email_verification" : "submit_clicked_no_confirmation"
        );
      } else {
        result.blockers.push("captcha_or_email_verification");
      }
      return result;
    }
  }

  const handlerResult = await runPlatformHandler(platform, {
    page: atsPage,
    resumePdfPath,
    live,
    account,
    accountCreated: false,
    platform,
  });

  result.stepsReached = handlerResult.stepsReached;
  result.blockers = handlerResult.blockers;

  const shotDir = path.join(OUTPUT_ROOT, live ? "apply" : "dry-run", job.id);
  fs.mkdirSync(shotDir, { recursive: true });
  const shot = path.join(shotDir, "external-ats.png");
  await atsPage.screenshot({ path: shot, fullPage: true }).catch(() => {});
  
  const htmlPath = path.join(shotDir, "external-ats.html");
  const htmlContent = await atsPage.content().catch(() => "");
  if (htmlContent) fs.writeFileSync(htmlPath, htmlContent);

  if (live) {
    const captchaPause = result.blockers.includes("captcha_or_email_verification");
    const shouldVerify =
      handlerResult.ok ||
      captchaPause ||
      result.blockers.includes("submit_clicked_no_confirmation");

    if (shouldVerify) {
      const verification = await verifyExternalSubmission(atsPage, platform, externalUrl, verifyOpts);

      if (verification.confirmed) {
        result.ok = true;
        result.confirmed = true;
        result.confirmationEvidence = verification.evidence;
        result.blockers = result.blockers.filter(
          (b) => b !== "submit_clicked_no_confirmation" && b !== "captcha_or_email_verification"
        );

        const confirmShot = await screenshotExternalConfirmation(atsPage, job.id);
        finalizeExternalSubmission({
          jobId: job.id,
          company: job.company,
          externalUrl,
          atsPlatform: platform,
          evidence: verification.evidence,
          screenshotPath: confirmShot,
        });
        updateApplication(job.id, {
          company: job.company,
          credentials_site_key: key,
          screenshots: [shot, confirmShot],
        });
      } else if (captchaPause) {
        result.ok = false;
        updateApplication(job.id, {
          company: job.company,
          external_url: externalUrl,
          ats_platform: platform,
          status: "paused",
          credentials_site_key: key,
          screenshots: [shot],
        });
      } else {
        result.ok = false;
        if (!result.blockers.includes("submit_clicked_no_confirmation")) {
          result.blockers.push("submit_clicked_no_confirmation");
        }
        updateApplication(job.id, {
          company: job.company,
          external_url: externalUrl,
          ats_platform: platform,
          status: "paused",
          credentials_site_key: key,
          screenshots: [shot],
        });
      }
    } else {
      const newStatus = handlerResult.ok ? "submitted" : 
                        result.blockers.includes("job_closed") ? "failed" :
                        result.blockers.length ? "paused" : "dry_run";
      result.ok = handlerResult.ok;
      updateApplication(job.id, {
        company: job.company,
        external_url: externalUrl,
        ats_platform: platform,
        status: newStatus,
        credentials_site_key: key,
        screenshots: [shot],
      });
    }
  } else {
    result.ok = handlerResult.ok;
    const existing = loadApplication(job.id);
    const dryStatus =
      result.blockers.length > 0
        ? "paused"
        : existing?.status === "approved" || existing?.status === "cv_ready"
          ? existing.status
          : "dry_run";
    updateApplication(job.id, {
      company: job.company,
      external_url: externalUrl,
      ats_platform: platform,
      status: dryStatus,
      last_dry_run_at: new Date().toISOString(),
      credentials_site_key: key,
      screenshots: [shot],
    });
  }

  if (result.blockers.includes("captcha_or_email_verification")) {
    let pid = "<id>";
    try { pid = activePerson().id; } catch { /* fallback */ }
    console.warn(
      `  Paused: solve captcha on ATS page (do NOT click Submit) — then: cv-agent --person ${pid} resume --job <id>`
    );
  }

  return result;
}

/** Continue a paused external apply on the existing ATS window — no LinkedIn, no new window. */
export async function continueExternalApply(
  job: JobEntry,
  resumePdfPath: string,
  options: {
    live?: boolean;
    skipNavigation?: boolean;
    manualConfirm?: boolean;
    verifyOnly?: boolean;
  } = {}
): Promise<ApplyResult> {
  assertRealJob(job);
  const app = loadApplication(job.id);
  const externalUrl = job.external_url ?? app?.external_url;
  if (!externalUrl) {
    return { ok: false, applyType: "external", blockers: ["missing_external_url"], stepsReached: 0 };
  }

  const platform = (job.ats_platform ?? app?.ats_platform ?? detectAtsPlatform(externalUrl)) as AtsPlatform;
  job.external_url = externalUrl;
  job.ats_platform = platform;
  job.apply_type = "external";

  console.log(`Continuing external ATS on existing window: ${job.company} — ${externalUrl}`);

  const pdfCheck = validateResumePdfPath(resumePdfPath);
  if (!pdfCheck.ok) {
    console.warn(`  Invalid resume PDF: ${pdfCheck.reason} (${pdfCheck.absolutePath})`);
    return {
      ok: false,
      applyType: "external",
      blockers: ["invalid_resume_pdf"],
      stepsReached: 0,
      externalUrl,
      atsPlatform: platform,
    };
  }
  console.log(`  PDF: ${pdfCheck.absolutePath} (${pdfCheck.sizeBytes} bytes)`);

  return driveExternalAts(job, pdfCheck.absolutePath, externalUrl, platform, options.live ?? false, {
    reuseAts: true,
    skipNavigation: options.skipNavigation ?? true,
    manualConfirm: options.manualConfirm,
    verifyOnly: options.verifyOnly ?? true,
  });
}

export async function externalApply(
  job: JobEntry,
  resumePdfPath: string,
  options: { live?: boolean; linkedInPage?: Page }
): Promise<ApplyResult> {
  assertRealJob(job);
  const live = options.live ?? false;
  const result: ApplyResult = {
    ok: false,
    applyType: "external",
    blockers: [],
    stepsReached: 0,
  };

  console.log(`External ATS adapter [${live ? "LIVE" : "dry-run"}]: ${job.company} — ${job.title}`);
  const pdfCheck = validateResumePdfPath(resumePdfPath);
  if (!pdfCheck.ok) {
    console.warn(`  Invalid resume PDF: ${pdfCheck.reason} (${pdfCheck.absolutePath})`);
    result.blockers.push("invalid_resume_pdf");
    return result;
  }
  console.log(`  PDF: ${pdfCheck.absolutePath} (${pdfCheck.sizeBytes} bytes)`);

  const appRecord = loadApplication(job.id);
  let externalUrl: string;
  const cachedUrl = job.external_url ?? appRecord?.external_url;
  if (cachedUrl && !cachedUrl.includes("linkedin.com")) {
    externalUrl = cachedUrl;
    job.external_url = externalUrl;
    console.log(`  ATS URL (cached): ${externalUrl}`);
  } else {
    if (!options.linkedInPage) {
      result.blockers.push("external_click_failed");
      return result;
    }
    try {
      externalUrl = await captureExternalUrl(options.linkedInPage);
    } catch (e) {
      result.blockers.push("external_click_failed");
      return result;
    }
  }

  if (!externalUrl || externalUrl.includes("linkedin.com") || externalUrl === "about:blank") {
    result.blockers.push("external_redirect_failed");
    return result;
  }
  result.externalUrl = externalUrl;
  const platform = detectAtsPlatform(externalUrl);
  result.atsPlatform = platform;
  job.external_url = externalUrl;
  job.ats_platform = platform;
  job.apply_type = "external";

  // Remember the working redirect host so future runs recognise this platform.
  try {
    const pKey = platform === "custom" ? new URL(externalUrl).hostname : platform;
    recordAtsPattern(pKey, {
      redirect_host: new URL(externalUrl).hostname,
    });
  } catch {
    /* non-fatal */
  }

  // SINGLE surface: drive the apply in the dedicated ATS profile context so
  // cookies/site_accounts persist. The LinkedIn popup tab was already closed.
  const handlerResult = await driveExternalAts(job, pdfCheck.absolutePath, externalUrl, platform, live, {
    reuseAts: isEnvEnabled("REUSE_ATS"),
    linkedInPage: options.linkedInPage,
  });

  result.ok = handlerResult.ok;
  result.stepsReached = handlerResult.stepsReached;
  result.blockers = handlerResult.blockers;
  result.confirmed = handlerResult.confirmed;
  result.confirmationEvidence = handlerResult.confirmationEvidence;

  return result;
}
