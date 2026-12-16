import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { loadQueue, saveQueue } from "../../cv/tailor.js";
import { appendLearning } from "../../harness/state.js";
import { updateApplication } from "../../memory/applications.js";
import { recordAtsPattern } from "../../memory/ats-patterns.js";
import { OUTPUT_ROOT } from "../../paths.js";
import type { AtsPlatform, JobEntry } from "../../types.js";

export interface VerifySubmissionOptions {
  /** Original ATS apply URL — used to detect redirect away from the form. */
  originalUrl?: string;
  /** User confirmed they submitted manually (e.g. after captcha pause). */
  manualConfirm?: boolean;
}

export interface VerifySubmissionResult {
  confirmed: boolean;
  evidence: string;
}

export interface SuccessSignals {
  url_patterns?: string[];
  body_patterns?: string[];
  selectors?: string[];
}

const PLATFORM_SIGNALS: Record<string, SuccessSignals> = {
  lever: {
    url_patterns: ["/apply/confirm", "/confirmation", "/thanks"],
    body_patterns: ["thank", "application received", "submitted", "success"],
    selectors: [".application-confirmation", "[data-qa='msg-submit-success']"],
  },
  greenhouse: {
    body_patterns: ["thank you for applying", "thank you for your application"],
    selectors: ["#application_confirmation", ".confirmation-page", "[data-qa='confirmation']"],
  },
  workday: {
    body_patterns: ["application submitted", "thank you for applying"],
  },
  generic: {
    body_patterns: ["thank", "submitted", "received", "success"],
  },
};

function learnKey(platform: string): string {
  if (platform === "custom") return "generic";
  if (platform in PLATFORM_SIGNALS) return platform;
  return "generic";
}

function slug(s: string): string {
  return s.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "");
}

/** origin+path, lowercase, no query/hash/trailing slash — for URL comparison. */
function normalizeUrl(u: string): string {
  try {
    const parsed = new URL(u);
    return `${parsed.origin}${parsed.pathname}`.toLowerCase().replace(/\/+$/, "");
  } catch {
    return u.toLowerCase().split(/[?#]/)[0].replace(/\/+$/, "");
  }
}

const CONFIRMATION_PATH_RE = /confirm|thanks|thank-you|success/;
/** Redirects to these are NOT submission confirmations. */
const NON_CONFIRMATION_URL_RE = /login|sign[-_]?in|signin|error|expired|captcha|challenge|verify/;

/** Pure signal matcher — testable without a browser. */
export function matchSubmissionSignals(
  url: string,
  bodyText: string,
  platform: string,
  options?: VerifySubmissionOptions
): VerifySubmissionResult {
  const key = learnKey(platform);
  const signals = PLATFORM_SIGNALS[key] ?? PLATFORM_SIGNALS.generic;
  const body = bodyText.toLowerCase();
  const urlLower = url.toLowerCase();
  const originalUrl = options?.originalUrl;

  for (const pat of signals.url_patterns ?? []) {
    if (urlLower.includes(pat.toLowerCase())) {
      return { confirmed: true, evidence: `external_page:url_${slug(pat)}` };
    }
  }

  const stillOnForm = (() => {
    if (!originalUrl) return false;
    const normalized = normalizeUrl(url);
    if (normalized === normalizeUrl(originalUrl)) return true;
    return (
      (normalized.includes("/apply") && !CONFIRMATION_PATH_RE.test(normalized)) ||
      normalized.includes("applicationform")
    );
  })();

  // Body text on the apply form can include false positives (e.g. Lever CV "Success!").
  if (!stillOnForm) {
    for (const pat of signals.body_patterns ?? []) {
      if (body.includes(pat.toLowerCase())) {
        return { confirmed: true, evidence: `external_page:body_${slug(pat)}` };
      }
    }
  }

  // Generic fallback: navigated away from the apply form URL — but a redirect
  // to a login/error/captcha/verification page is not a confirmation.
  if (
    originalUrl &&
    !stillOnForm &&
    normalizeUrl(url) !== normalizeUrl(originalUrl) &&
    !NON_CONFIRMATION_URL_RE.test(urlLower)
  ) {
    return { confirmed: true, evidence: "external_page:url_redirect" };
  }

  if (options?.manualConfirm) {
    return { confirmed: true, evidence: "external_page:manual_confirm" };
  }

  return { confirmed: false, evidence: "no_confirmation_signals" };
}

async function checkSelectors(page: Page, selectors: string[]): Promise<string | null> {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
      return sel;
    }
  }
  return null;
}

/** Verify submission on the ATS page (NOT LinkedIn). */
export async function verifyExternalSubmission(
  page: Page,
  platform: AtsPlatform | string,
  externalUrl: string,
  options?: VerifySubmissionOptions
): Promise<VerifySubmissionResult> {
  await new Promise((r) => setTimeout(r, 1500));
  await page.waitForLoadState("domcontentloaded").catch(() => {});

  const url = page.url();
  const bodyText = (await page.locator("body").innerText().catch(() => "")) ?? "";

  const key = learnKey(platform);
  const signals = PLATFORM_SIGNALS[key] ?? PLATFORM_SIGNALS.generic;
  const selectorHit = await checkSelectors(page, signals.selectors ?? []);
  if (selectorHit) {
    const result: VerifySubmissionResult = {
      confirmed: true,
      evidence: `external_page:selector_${slug(selectorHit)}`,
    };
    recordSuccessPattern(key, result, url, bodyText);
    return result;
  }

  const result = matchSubmissionSignals(url, bodyText, platform, {
    ...options,
    originalUrl: options?.originalUrl ?? externalUrl,
  });

  if (result.confirmed) {
    recordSuccessPattern(key, result, url, bodyText);
  }

  return result;
}

function recordSuccessPattern(
  platform: string,
  result: VerifySubmissionResult,
  url: string,
  bodyText: string
): void {
  const patch: SuccessSignals & { last_matched?: string } = { last_matched: result.evidence };
  if (result.evidence.includes("url_")) {
    const matched = new URL(url).pathname;
    patch.url_patterns = [matched];
  }
  if (result.evidence.includes("body_")) {
    const lower = bodyText.toLowerCase();
    const hits = (PLATFORM_SIGNALS[platform]?.body_patterns ?? PLATFORM_SIGNALS.generic.body_patterns ?? []).filter(
      (p) => lower.includes(p.toLowerCase())
    );
    if (hits.length) patch.body_patterns = hits;
  }
  recordAtsPattern(platform, { success_signals: patch });
}

export interface FinalizeExternalParams {
  jobId: string;
  company: string;
  externalUrl?: string;
  atsPlatform?: string;
  evidence: string;
  screenshotPath: string;
  duplicateKey?: string;
  resumeSha256?: string;
}

/** Update queue, application record, and learnings after confirmed external submit. */
export function finalizeExternalSubmission(params: FinalizeExternalParams): void {
  const queue = loadQueue();
  const qJob = queue.find((j) => j.id === params.jobId);
  if (qJob) {
    qJob.status = "applied";
    qJob.apply_type = "external";
    if (params.externalUrl) qJob.external_url = params.externalUrl;
    if (params.atsPlatform) qJob.ats_platform = params.atsPlatform as JobEntry["ats_platform"];
    saveQueue(queue);
  }

  const existing = updateApplication(params.jobId, {
    company: params.company,
    status: "submitted",
    confirmation_evidence: params.evidence,
    external_url: params.externalUrl,
    ats_platform: params.atsPlatform,
    screenshots: [params.screenshotPath],
  });

  const screenshots = new Set(existing.screenshots ?? []);
  screenshots.add(params.screenshotPath);
  if (screenshots.size > (existing.screenshots?.length ?? 0)) {
    updateApplication(params.jobId, {
      company: params.company,
      screenshots: Array.from(screenshots),
    });
  }

  if (params.duplicateKey) {
    appendLearning({
      job_id: params.jobId,
      duplicate_key: params.duplicateKey,
      result: "submitted",
      resume_sha256: params.resumeSha256,
      company: params.company,
    });
  }
}

export async function screenshotExternalConfirmation(page: Page, jobId: string): Promise<string> {
  const shotDir = path.join(OUTPUT_ROOT, "apply", jobId);
  fs.mkdirSync(shotDir, { recursive: true });
  const shot = path.join(shotDir, "external-confirmation.png");
  await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
  return shot;
}
