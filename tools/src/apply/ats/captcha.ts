import type { Page } from "playwright";

const SUBMIT_SELECTORS = [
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
];

const CAPTCHA_SELECTORS = [
  "iframe[src*='hcaptcha']",
  "iframe[src*='recaptcha']",
  "iframe[src*='turnstile']",
  "iframe[src*='challenges.cloudflare.com']",
  "iframe[title*='captcha' i]",
  ".h-captcha",
  ".g-recaptcha",
  ".cf-turnstile",
  "[data-hcaptcha-widget-id]",
];

const DEFAULT_MAX_WAIT_MS = 5 * 60 * 1000;
const DEFAULT_POLL_MS = 2500;
const DEFAULT_RESUBMIT_RETRIES = 2;

export interface CaptchaWaitResult {
  solved: boolean;
  submitClicked: boolean;
  timedOut: boolean;
  retriesUsed: number;
}

/** Best-effort detection of visible captcha widgets on the page. */
export async function detectCaptcha(page: Page): Promise<boolean> {
  for (const sel of CAPTCHA_SELECTORS) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) === 0) continue;
    if (await loc.isVisible().catch(() => false)) return true;
  }
  // Turnstile's response input is hidden — present with an empty value means
  // an unsolved challenge even when the widget itself renders invisibly.
  const turnstile = page.locator("input[name='cf-turnstile-response']").first();
  if ((await turnstile.count().catch(() => 0)) > 0) {
    const token = (await turnstile.inputValue().catch(() => "")) ?? "";
    if (token.length < 20) return true;
  }
  return false;
}

/** Heuristics for hCaptcha / reCAPTCHA completion (best effort). */
export async function isCaptchaSolved(page: Page): Promise<boolean> {
  const tokenPresent = await page
    .evaluate(() => {
      const hcaptcha =
        document.querySelector<HTMLTextAreaElement>("textarea[name='h-captcha-response']")?.value ||
        document.querySelector<HTMLInputElement>("input[name='h-captcha-response']")?.value;
      const recaptcha =
        document.querySelector<HTMLTextAreaElement>("textarea[name='g-recaptcha-response']")?.value;
      const turnstile =
        document.querySelector<HTMLInputElement>("input[name='cf-turnstile-response']")?.value;
      if (hcaptcha && hcaptcha.length > 20) return true;
      if (recaptcha && recaptcha.length > 20) return true;
      if (turnstile && turnstile.length > 20) return true;

      const hcaptchaBox = document.querySelector(".hcaptcha-box");
      if (hcaptchaBox) {
        const cls = hcaptchaBox.className.toLowerCase();
        if (cls.includes("success") || cls.includes("passed")) return true;
      }

      const iframe = document.querySelector<HTMLIFrameElement>("iframe[src*='hcaptcha']");
      if (iframe) {
        const hidden =
          iframe.offsetParent === null ||
          iframe.style.display === "none" ||
          iframe.style.visibility === "hidden";
        if (hidden) return true;
      }

      return false;
    })
    .catch(() => false);

  if (tokenPresent) return true;

  const captchaVisible = await detectCaptcha(page);
  return !captchaVisible;
}

async function findEnabledSubmit(page: Page) {
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
  for (const sel of SUBMIT_SELECTORS) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) === 0) continue;
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    if (await loc.isVisible().catch(() => false) && (await loc.isEnabled().catch(() => false))) {
      return loc;
    }
  }
  return null;
}

/** Click the first visible enabled Submit / Apply button. */
export async function clickSubmitButton(page: Page): Promise<boolean> {
  const btn = await findEnabledSubmit(page);
  if (!btn) return false;
  console.log("  Automation clicking Submit...");
  await btn.click({ timeout: 15000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 2500));
  return true;
}

export interface WaitForCaptchaOptions {
  maxWaitMs?: number;
  pollIntervalMs?: number;
  maxResubmitRetries?: number;
}

/** Poll until captcha is solved or timeout. Does not click Submit. */
export async function waitForCaptchaSolve(
  page: Page,
  opts?: Pick<WaitForCaptchaOptions, "maxWaitMs" | "pollIntervalMs">
): Promise<boolean> {
  const maxWaitMs = opts?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const pollMs = opts?.pollIntervalMs ?? DEFAULT_POLL_MS;

  if (!(await detectCaptcha(page))) return true;
  if (await isCaptchaSolved(page)) return true;

  console.log("\n  ⏸  Solve captcha — automation will submit when done.");
  console.log("     Do NOT click Submit; the agent will click it after captcha is solved.\n");

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (page.isClosed()) return false;
    if (await isCaptchaSolved(page)) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }

  console.warn("  Captcha wait timed out (5 min) — solve captcha and run: cv-agent --person <id> resume --job <id>");
  return false;
}

/**
 * Pause while the user solves captcha, then automatically re-click Submit.
 * User must NOT click Submit — only solve the captcha challenge.
 */
export async function waitForCaptchaAndResubmit(
  page: Page,
  opts?: WaitForCaptchaOptions
): Promise<CaptchaWaitResult> {
  const maxRetries = opts?.maxResubmitRetries ?? DEFAULT_RESUBMIT_RETRIES;

  const result: CaptchaWaitResult = {
    solved: false,
    submitClicked: false,
    timedOut: false,
    retriesUsed: 0,
  };

  result.solved = await waitForCaptchaSolve(page, opts);
  if (!result.solved) {
    result.timedOut = true;
    await page.screenshot({ fullPage: true }).catch(() => {});
    return result;
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    result.retriesUsed = attempt;
    result.submitClicked = (await clickSubmitButton(page)) || result.submitClicked;

    await new Promise((r) => setTimeout(r, 2000));
    const stillBlocked = (await detectCaptcha(page)) && !(await isCaptchaSolved(page));
    if (!stillBlocked) return result;

    if (attempt < maxRetries) {
      console.log(`  Submit still blocked by captcha — waiting for solve (retry ${attempt + 1}/${maxRetries})...`);
      result.solved = await waitForCaptchaSolve(page, { maxWaitMs: 60000, pollIntervalMs: opts?.pollIntervalMs });
      if (!result.solved) break;
    }
  }

  if ((await detectCaptcha(page)) && !(await isCaptchaSolved(page))) {
    console.warn("  Captcha still blocking submit after retries — pausing with screenshot.");
    await page.screenshot({ fullPage: true }).catch(() => {});
    result.timedOut = true;
  }

  return result;
}
