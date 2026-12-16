import type { Page } from "playwright";
import type { JobEntry } from "../types.js";
import { linkedInEasyApply } from "./linkedin.js";
import { externalApply } from "./external.js";

export interface ApplyResult {
  ok: boolean;
  applyType: "easy_apply" | "external" | "unknown";
  easyApplyFound?: boolean;
  stepsReached?: number;
  blockers: string[];
  fieldsSeen?: string[];
  externalUrl?: string;
  atsPlatform?: string;
  /** ATS page confirmation evidence (external apply only — not LinkedIn). */
  confirmationEvidence?: string;
  confirmed?: boolean;
}

export type DetectedApplyType = JobEntry["apply_type"] | "already_applied" | "not_logged_in";

export async function detectApplyType(page: Page, job: JobEntry): Promise<DetectedApplyType> {
  await page.goto(job.url, { waitUntil: "load", timeout: 60000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 2500));

  if (
    page.url().includes("/login") ||
    page.url().includes("/authwall") ||
    (await page.locator("text=/Sign in to see/i").count()) > 0
  ) {
    return "not_logged_in";
  }

  const alreadyApplied =
    (await page.locator("text=/Application submitted/i").count()) > 0 ||
    (await page.locator("text=/You applied/i").count()) > 0;
  if (alreadyApplied) return "already_applied";

  // The main top-card Easy Apply control has a unique aria-label. Bare text
  // selectors are avoided: the similar-jobs sidebar also shows "Easy Apply"
  // badges, which would mis-classify external jobs as easy_apply.
  const easySelectors = [
    "button[aria-label*='Easy Apply']",
    "a[aria-label*='Easy Apply']",
    "button.jobs-apply-button:has-text('Easy Apply')",
  ];
  for (const sel of easySelectors) {
    if ((await page.locator(`${sel} >> visible=true`).count().catch(() => 0)) > 0) {
      return "easy_apply";
    }
  }

  const offLinkedIn = (await page.locator("text=/Responses managed off LinkedIn/i").count()) > 0;
  const externalSelectors = [
    "a.jobs-apply-button--top-card",
    "button:has-text('Apply on company website')",
    "a:has-text('Apply on company website')",
    "a[aria-label*='Apply on company website']",
    "button[aria-label*='Apply on company website']",
    "a[aria-label*='company website']",
    "button[aria-label*='company website']",
  ];
  let externalBtn = false;
  for (const sel of externalSelectors) {
    if ((await page.locator(`${sel} >> visible=true`).count().catch(() => 0)) > 0) {
      externalBtn = true;
      break;
    }
  }
  if (offLinkedIn || externalBtn) return "external";

  return "unknown";
}

export async function applyToJob(
  job: JobEntry,
  cvTxtPath: string,
  resumePdfPath: string,
  options: { live?: boolean; page?: Page }
): Promise<ApplyResult> {
  const page = options.page;
  if (!page) {
    return {
      ok: false,
      applyType: job.apply_type ?? "unknown",
      blockers: ["no_browser_page"],
    };
  }

  const detected = await detectApplyType(page, job);
  if (detected === "not_logged_in") {
    console.warn("  Blocker: not logged in — run: cv-agent --person <id> login");
    return { ok: false, applyType: "unknown", blockers: ["not_logged_in"] };
  }
  if (detected === "already_applied") {
    // LinkedIn may show "Applied" for off-site jobs before ATS is complete — still try external.
    const offLinkedIn = (await page.locator("text=/Responses managed off LinkedIn/i").count()) > 0;
    const externalSelectors = [
      "a.jobs-apply-button--top-card",
      "button:has-text('Apply on company website')",
      "a:has-text('Apply on company website')",
      "a[aria-label*='Apply on company website']",
      "button[aria-label*='Apply on company website']",
      "a[aria-label*='company website']",
      "button[aria-label*='company website']",
    ];
    let externalBtn = false;
    for (const sel of externalSelectors) {
      if ((await page.locator(`${sel} >> visible=true`).count().catch(() => 0)) > 0) {
        externalBtn = true;
        break;
      }
    }
    if (offLinkedIn || externalBtn) {
      console.log("  LinkedIn shows applied — proceeding with external ATS apply");
      return externalApply(job, resumePdfPath, { live: options.live, linkedInPage: page });
    }
    console.log("  Already applied on LinkedIn — treating as success");
    return { ok: true, applyType: job.apply_type ?? "unknown", blockers: ["already_applied"] };
  }

  job.apply_type = detected;
  if (detected === "external") {
    return externalApply(job, resumePdfPath, { live: options.live, linkedInPage: page });
  }

  const easy = await linkedInEasyApply(job, cvTxtPath, {
    live: options.live,
    resumePdfPath: resumePdfPath,
    page,
  });

  if (!easy.ok && easy.blockers.includes("external_apply_only")) {
    const retryExternal = await externalApply(job, resumePdfPath, {
      live: options.live,
      linkedInPage: page,
    });
    if (retryExternal.ok || retryExternal.blockers.length) {
      job.apply_type = "external";
      return retryExternal;
    }
  }

  return {
    ok: easy.ok,
    applyType: "easy_apply",
    easyApplyFound: easy.easyApplyFound,
    stepsReached: easy.stepsReached,
    blockers: easy.blockers,
    fieldsSeen: easy.fieldsSeen,
  };
}
