import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { parse as parseYaml } from "yaml";
import { auditTextArtifact } from "../cv/audit-artifact.js";
import { atsScore, MIN_ADVERT_TERMS, skillTermsFor } from "../cv/ats-score.js";
import { profileToAtsText, profileToHtml } from "../cv/generate.js";
import { keywordTailor } from "../cv/keyword-tailor.js";
import { renderHtmlToPdf } from "../cv/pdf.js";
import { applyCvVariant, loadCvVariants, selectCvVariant } from "../cv/variants.js";
import { checkEmergencyStop } from "../harness/state.js";
import { loadPreferences } from "../jobs/score.js";
import { findApplication, isTerminalStatus, listApplications, updateApplication } from "../memory/applications.js";
import { ANSWERS_PATH, OUTPUT_ROOT, PROFILE_PATH, REPO_ROOT } from "../paths.js";
import { loadProfile } from "../profile.js";
import type { JobEntry } from "../types.js";
import { withBrowserSession } from "./linkedin.js";

/**
 * Unattended LinkedIn Easy Apply. Submits only when every question on the form
 * matches a pre-approved answer in `memory/easy_apply.yaml`; anything else is
 * handed back to the user with a reason.
 */

export interface EasyApplyConfig {
  min_salary_sgd?: number;
  /** Advert wording that needs a person to look first. Defaults to REVIEW_RE / REVIEW_TITLE_RE. */
  review?: RegExp;
  review_title?: RegExp;
  answers: { match: RegExp; answer: string }[];
}

export type EasyApplyOutcome =
  | "submitted"
  | "ready"
  | "already_applied"
  | "closed"
  | "low_ats"
  | "needs_user"
  | "unconfirmed"
  | "error"
  | "stopped";

export interface EasyApplyResult {
  job_id: string;
  company: string;
  title: string;
  url: string;
  outcome: EasyApplyOutcome;
  reason?: string;
  ats?: number;
}

const SETTINGS_URL = "https://www.linkedin.com/jobs/application-settings/";
const CONTACT_FIELDS = /^(email|phone country code|phone|mobile phone number|first name|last name)\b/i;
/** Requirements a person should look at before applying. */
const REVIEW_RE =
  /singaporeans?( only)?|\bcitizens?\b|permanent residents?|\bPRs?\b|mandarin|chinese|malay\b|servicenow|murex|avaloq|flexcube|cardlink|no (visa|sponsor)\w*|1[3-9]\+? years|authori[sz]ed to work in the (u\.?s\.?a?\b|united states)|(reside|located|based) in the (u\.?s\.?a?\b|united states)|\bUS[- ]based\b|\bW-?2\b|security clearance/gi;
/** Only meaningful in the title: senior adverts often say "mentor junior testers". */
const REVIEW_TITLE_RE = /\bintern(ship)?\b|\bjunior\b|\bgraduate\b|entry.level|early careers?|semiconductor|embedded|hardware/gi;

const AI_RE = /generative ai|artificial intelligence|\bai\b|chatgpt/i;
const BAN_RE = /prohibit|not (?:allowed|permitted|accept)|(?:do|must|should|may|can) ?not (?:use|submit|rely)|refrain from/i;

/** The employer rules out AI in the application, so the person has to apply themselves. */
export function bansAi(jd: string): boolean {
  return jd
    .split(/(?<=[.!?])\s+|\n+/)
    .some((s) => AI_RE.test(s) && BAN_RE.test(s) && /application|applying|interview|resume|\bcv\b|cover letter/i.test(s));
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** LinkedIn answers 429 after roughly ten quick page views. */
const gap = () => wait(12000 + Math.random() * 8000);

export function easyApplyConfigPath(): string {
  return path.join(path.dirname(ANSWERS_PATH), "easy_apply.yaml");
}

export function loadEasyApplyConfig(file: string = easyApplyConfigPath()): EasyApplyConfig | null {
  if (!fs.existsSync(file)) return null;
  const raw = parseYaml(fs.readFileSync(file, "utf8")) as {
    min_salary_sgd?: number;
    review_pattern?: string;
    review_title_pattern?: string;
    answers?: { match: string; answer: unknown }[];
  };
  return {
    min_salary_sgd: raw?.min_salary_sgd,
    review: raw?.review_pattern ? new RegExp(raw.review_pattern, "gi") : undefined,
    review_title: raw?.review_title_pattern ? new RegExp(raw.review_title_pattern, "gi") : undefined,
    answers: (raw?.answers ?? []).map((a) => ({ match: new RegExp(a.match, "i"), answer: String(a.answer) })),
  };
}

export function answerFor(config: EasyApplyConfig, question: string): string | undefined {
  const q = question.replace(/\s+/g, " ").trim();
  return config.answers.find((a) => a.match.test(q))?.answer;
}

/** Highest monthly SGD figure in an advertised range, e.g. "$5,000 - $7,000" or "5k-7k". */
export function advertisedMaxSalary(text: string): number | null {
  let max: number | null = null;
  const re = /\$?\s?(\d{1,2}(?:[.,]\d{1,3})?)\s?(k)?\s?(?:-|–|to)\s?(?:S?\$|SGD)?\s?(\d{1,2}(?:[.,]\d{1,3})?)\s?(k)?\b/gi;
  for (const m of text.matchAll(re)) {
    const thousands = /,\d{3}$/.test(m[3]);
    const value = thousands ? Number(m[3].replace(",", "")) : m[4] ? Number(m[3]) * 1000 : NaN;
    const marked = /\$|sgd|salary|month/i.test(text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 25));
    if (marked && value >= 1000 && value < 100000) max = Math.max(max ?? 0, value);
  }
  return max;
}

/** The advert says a remote hire may live outside the employer's country. */
const ANYWHERE_RE =
  /work(ing)? from anywhere|anywhere in the world|remote[ ,(:-]{1,4}(worldwide|global(ly)?|international(ly)?|anywhere)\b|(candidates|applicants|hir(e|ing)|talent)[^.]{0,30}\b(worldwide|globally|from any(where| country))|(based|located|residing|reside) (anywhere )?in (singapore|apac|asia)/i;

/** A job listed outside the home country needs an explicit "from anywhere" before it is applied to. */
export function abroadReason(location: string | undefined, jd: string, home = "singapore"): string | null {
  if (!location || location.toLowerCase().includes(home) || ANYWHERE_RE.test(jd)) return null;
  return `listed in ${location}; the advert doesn't say it can be done from ${home[0].toUpperCase()}${home.slice(1)}`;
}

/** Saved visa, work-permission and pay answers were given for the home country only. */
export function answersFor(location: string | undefined, config: EasyApplyConfig, home = "singapore"): EasyApplyConfig {
  if (!location || location.toLowerCase().includes(home)) return config;
  return { ...config, answers: config.answers.filter((a) => !/sponsor|authori|salary/i.test(a.match.source)) };
}

/** Reason a person should look first, or null when the job is safe to automate. */
export function reviewReason(title: string, jd: string, config: EasyApplyConfig): string | null {
  const flags = [...(`${title}\n${jd}`.match(config.review ?? REVIEW_RE) ?? []), ...(title.match(config.review_title ?? REVIEW_TITLE_RE) ?? [])];
  if (flags.length) return `the advert mentions: ${[...new Set(flags.map((f) => f.toLowerCase()))].join(", ")}`;
  const salary = advertisedMaxSalary(jd);
  if (config.min_salary_sgd && salary && salary < config.min_salary_sgd) {
    return `advertised pay tops out at SGD ${salary}, below ${config.min_salary_sgd}`;
  }
  return null;
}

const companyKey = (s: string) =>
  s.toLowerCase().replace(/\b(pte|ltd|pvt|limited|singapore|inc|private|group)\b/g, "").replace(/[^a-z0-9]+/g, "");

export function appliedToCompany(company: string): boolean {
  const key = companyKey(company);
  return !!key && listApplications(undefined, { status: "submitted" }).some((r) => companyKey(r.company) === key);
}

class LinkedInStop extends Error {}

async function open(page: Page, url: string): Promise<void> {
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 }).catch((e) => {
    if (String(e).includes("RESPONSE_CODE_FAILURE")) throw new LinkedInStop("LinkedIn is limiting requests");
    throw e;
  });
  if (res?.status() === 429) throw new LinkedInStop("LinkedIn is limiting requests");
  if (/login|checkpoint|authwall/.test(page.url())) throw new LinkedInStop("LinkedIn needs a sign-in");
}

async function openJob(page: Page, url: string): Promise<{ head: string; jd: string }> {
  await open(page, url);
  await page.waitForFunction(() => /About the job/i.test(document.body.innerText), null, { timeout: 20000 });
  await wait(1500);
  await page.locator('[data-testid="expandable-text-button"]').first().click({ timeout: 1500 }).catch(() => {});
  const text = await page.evaluate(() => (document.querySelector("main") ?? document.body).innerText);
  const i = text.search(/About the job/i);
  return {
    head: text.slice(0, i),
    jd: text.slice(i + 13).split(/\n(?:Set alert for similar jobs|Job search (?:smarter|faster))/)[0].trim(),
  };
}

async function settingsPage(page: Page): Promise<void> {
  await open(page, SETTINGS_URL);
  await wait(7000);
}

/** Uploading inside the Easy Apply dialog fails, so save the CV in settings first. */
async function uploadCv(page: Page, pdf: string): Promise<void> {
  await settingsPage(page);
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 10000 }),
    page.getByText("Upload resume", { exact: true }).last().click({ timeout: 8000 }),
  ]);
  await chooser.setFiles(pdf);
  await page
    .getByRole("button", { name: `Show options for ${path.basename(pdf)}`, exact: true })
    .first()
    .waitFor({ timeout: 25000 });
}

/** LinkedIn caps saved CVs. Removes only the exact file this run uploaded. */
async function deleteCv(page: Page, fileName: string): Promise<void> {
  await settingsPage(page);
  const button = page.getByRole("button", { name: `Show options for ${fileName}`, exact: true });
  if ((await button.count()) !== 1) return;
  await button.click();
  await wait(3000);
  await page
    .locator("[role=menuitem],[role=menu] *,button,a,li,p,span,div")
    .filter({ hasText: /^\s*Delete\s*$/ })
    .filter({ visible: true })
    .first()
    .click({ timeout: 8000 });
  await wait(2000);
  const confirm = page.locator("[role=dialog]:visible,[role=alertdialog]:visible").last();
  if (await confirm.count()) {
    await confirm.getByRole("button", { name: /^(delete|remove|yes)/i }).first().click({ timeout: 5000 }).catch(() => {});
  }
  await wait(3000);
}

interface Question {
  n: number;
  group: number;
  q: string;
  type: string;
  required: boolean;
  value: string;
  options: string[];
}

async function readQuestions(dialog: Locator): Promise<Question[]> {
  return dialog.evaluate((root) => {
    const GROUPS = "fieldset,[role=radiogroup],[role=group]";
    const groups = [...root.querySelectorAll(GROUPS)];
    const seen = new Set<Element>();
    const out: any[] = [];
    let n = 0;
    for (const el of root.querySelectorAll("input,select,textarea") as any) {
      if (el.type === "file" || el.type === "hidden") continue;
      const aria = el.getAttribute("aria-label") ?? "";
      if (/\.(pdf|docx?)$/i.test(aria) || /^Follow /.test(aria)) continue;
      const own = (el.labels?.[0]?.innerText || aria).trim();
      let q = own;
      let group = -1;
      let options: string[] = [];
      let value = el.value;
      if (el.type === "radio" || el.type === "checkbox") {
        const g = el.closest(GROUPS);
        value = el.checked ? own : "";
        if (g) {
          if (seen.has(g)) continue;
          seen.add(g);
          group = groups.indexOf(g);
          const by = g.getAttribute("aria-labelledby");
          q = (
            g.querySelector("legend")?.innerText ||
            g.getAttribute("aria-label") ||
            (by && document.getElementById(by)?.innerText) ||
            own
          ).trim();
          const inputs = [...g.querySelectorAll("input")];
          options = inputs.map((o: any) => {
            const label = (o.labels?.[0]?.innerText || "").trim();
            if (/^(yes|no)$/i.test(label)) return label;
            for (let k = 0, w = o.parentElement; k < 5 && w && w !== g; k++, w = w.parentElement) {
              if (w.querySelectorAll("input").length > 1) break;
              const t = (w.innerText || "").trim();
              if (t && t !== q) return t;
            }
            return label || o.getAttribute("aria-label") || "";
          });
          value = options.filter((_, k) => (inputs[k] as any).checked).join();
        }
      }
      if (el.tagName === "SELECT") options = [...el.options].map((o: any) => o.text);
      el.setAttribute("data-qn", String(n));
      out.push({
        n: n++,
        group,
        q,
        type: el.type,
        required: el.required || el.getAttribute("aria-required") === "true" || /\*\s*$/.test(q),
        value,
        options,
      });
    }
    return out;
  });
}

/** The two checkbox groups seen so far: "need a visa" and privacy consent. */
async function fillCheckbox(dialog: Locator, n: number, config: EasyApplyConfig): Promise<boolean> {
  const visa = answerFor(config, "Do you require visa sponsorship?");
  return dialog.evaluate(
    (root, [n, visa]) => {
      const near = (o: Element) => {
        for (let k = 0, w = o.parentElement; k < 5 && w; k++, w = w.parentElement) {
          if (w.querySelectorAll("input").length > 1) return "";
          const t = (w.innerText || "").trim();
          if (t) return t;
        }
        return "";
      };
      const el = root.querySelector(`[data-qn="${n}"]`);
      for (let k = 0, w = el?.parentElement; k < 8 && w && w !== root; k++, w = w.parentElement) {
        const boxes = [...w.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
        const text = w.innerText || "";
        if (/need a visa to work/i.test(text) && boxes.length === 2 && visa) {
          const pick = boxes.find((b) => near(b).toLowerCase() === String(visa).toLowerCase());
          if (!pick || boxes.some((b) => b !== pick && b.checked)) return false;
          if (!pick.checked) pick.click();
          return true;
        }
        if (/consent to the collection/i.test(text) && boxes.length === 1) {
          if (!boxes[0].checked) boxes[0].click();
          return true;
        }
      }
      return false;
    },
    [n, visa ?? ""] as const
  );
}

/** Fill one step of the form. Returns the questions nobody has approved an answer for. */
async function fillStep(dialog: Locator, config: EasyApplyConfig): Promise<string[]> {
  const unanswered: string[] = [];
  const questions = (await readQuestions(dialog)).sort((a, b) => Number(a.type === "radio") - Number(b.type === "radio"));
  for (const q of questions) {
    if (CONTACT_FIELDS.test(q.q)) {
      if (!q.value) unanswered.push(q.q);
      continue;
    }
    if (q.type === "checkbox") {
      if (!(await fillCheckbox(dialog, q.n, config))) unanswered.push(q.q || "an unlabelled checkbox");
      await wait(700);
      continue;
    }
    const answer = answerFor(config, q.q);
    if (answer === undefined) {
      if (q.required || q.value || /radio|select/.test(q.type)) unanswered.push(q.q || "an unlabelled question");
      continue;
    }
    const matches = q.options.map((o, k) => (o.trim().toLowerCase() === answer.toLowerCase() ? k : -1)).filter((k) => k >= 0);
    if (q.type === "radio") {
      if (q.group < 0 || matches.length !== 1) {
        unanswered.push(q.q);
        continue;
      }
      const pick = (click: boolean) =>
        dialog.evaluate(
          (root, [g, k, click]) => {
            const el = root
              .querySelectorAll("fieldset,[role=radiogroup],[role=group]")
              [g as number]?.querySelectorAll<HTMLInputElement>("input[type=radio]")[k as number];
            if (click && !el?.checked) el?.click();
            return !!el?.checked;
          },
          [q.group, matches[0], click] as const
        );
      await pick(true);
      await wait(900);
      if (!(await pick(false))) unanswered.push(q.q);
    } else if (/select/.test(q.type)) {
      if (matches.length !== 1) unanswered.push(q.q);
      else await dialog.locator(`[data-qn="${q.n}"]`).selectOption({ index: matches[0] });
    } else {
      await dialog.locator(`[data-qn="${q.n}"]`).fill(answer, { timeout: 5000 });
    }
  }
  return unanswered;
}

async function selectSavedCv(dialog: Locator, fileName: string): Promise<boolean> {
  const run = () =>
    dialog.evaluate((root, f) => {
      const radios = [...root.querySelectorAll<HTMLInputElement>("input[type=radio]")];
      const mine = radios.filter((r) => r.getAttribute("aria-label") === f);
      if (mine.length !== 1) return false;
      if (!mine[0].checked) mine[0].click();
      return mine[0].checked;
    }, fileName);
  await run();
  await wait(1500);
  return run();
}

const APPLIED_RE = /Applied \d|Applied now|Application submitted/i;

/**
 * Make "Submit application" impossible on this page: ignore the button for the
 * script and for anyone clicking in the visible window, and drop the request.
 */
export async function blockSubmit(page: Page): Promise<void> {
  await page.route(/submitApplication|onsiteApply.*action=submit/i, (route) => route.abort());
  await page.addInitScript(() => {
    const stop = (e: Event) => {
      const hit = e
        .composedPath()
        .some(
          (n) =>
            n instanceof HTMLElement &&
            n.matches("button,[role=button],input[type=submit]") &&
            /submit application/i.test(`${n.getAttribute("aria-label") ?? ""} ${n.innerText || (n as HTMLInputElement).value || ""}`)
        );
      if (!hit) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    for (const type of ["pointerdown", "mousedown", "touchstart", "keydown", "click"]) window.addEventListener(type, stop, true);
  });
}

const EASY_APPLY_BUTTON = 'a[aria-label*="Easy Apply"]:visible,button[aria-label*="Easy Apply"]:visible';

/** The person said yes to this role, so the "look first" checks are settled. */
const userApproved = (jobId: string): boolean => {
  const rec = findApplication({ jobId });
  return rec?.status === "approved" && rec.approved_by === "user";
};

/** Changes whenever something that affects the coverage score does. */
export function cvFingerprint(): string {
  const { skill_terms, titles } = loadPreferences();
  return createHash("sha256")
    .update(JSON.stringify([loadProfile(), loadCvVariants(PROFILE_PATH), skill_terms ?? null, titles]))
    .digest("hex")
    .slice(0, 16);
}

/** Everything that can be decided from the advert text alone. */
function assess(job: JobEntry, jd: string, config: EasyApplyConfig) {
  const reason = bansAi(jd)
    ? "the employer bans AI in applications, so apply yourself"
    : userApproved(job.id)
      ? null
      : reviewReason(job.title, jd, config) ?? abroadReason(job.location, jd);
  const target = { ...job, description: jd, keywords_matched: [] };
  const profile = applyCvVariant(
    keywordTailor(loadProfile(), target).profile,
    selectCvVariant(loadCvVariants(PROFILE_PATH), target)
  );
  const text = profileToAtsText(profile);
  const prefs = loadPreferences();
  const { score: ats, wanted } = atsScore(`${job.title} ${jd}`, text, skillTermsFor(prefs) ?? undefined);
  const floor = prefs.ats_min_score ?? 80;
  const low =
    wanted.length < MIN_ADVERT_TERMS
      ? `the advert names only ${wanted.length} known skills, too few to compare`
      : `CV covers ${ats}% of the advert's keywords, below ${floor}%`;
  const verdict: { outcome: EasyApplyOutcome; reason: string } | null =
    ats < floor
      ? { outcome: "low_ats", reason: low }
      : reason
        ? { outcome: "needs_user", reason }
        : null;
  return { profile, text, ats, verdict };
}

async function applyToJob(page: Page, job: JobEntry, config: EasyApplyConfig, submit: boolean): Promise<Omit<EasyApplyResult, "job_id" | "company" | "title" | "url">> {
  const { head, jd } = await openJob(page, job.url);
  if (APPLIED_RE.test(head)) return { outcome: "already_applied" };
  if (/No longer accepting/i.test(head)) return { outcome: "closed", reason: "no longer accepting applications" };

  const { profile, text, ats, verdict } = assess(job, jd, config);
  if (verdict) return { ats, ...verdict };
  const dir = path.join(OUTPUT_ROOT, "tailored", job.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "jd.txt"), `${head.replace(/\s*\n\s*/g, " / ").slice(0, 260)}\n${jd}`);
  fs.writeFileSync(path.join(dir, "cv.txt"), text);
  if (!auditTextArtifact(text, path.join(dir, "cv.txt")).ok) {
    return { outcome: "needs_user", ats, reason: "the CV failed its identity check" };
  }
  if (!(await page.locator(EASY_APPLY_BUTTON).count())) {
    return { outcome: "needs_user", ats, reason: "needs applying on the company's own site" };
  }

  const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, "_");
  const fileName = `${slug(profile.personal.name)}_${slug(job.company).slice(0, 30)}.pdf`;
  const pdf = path.join(dir, fileName);
  await renderHtmlToPdf(profileToHtml(profile), pdf, { format: "a4", baseDir: path.join(REPO_ROOT, "tools") });

  await gap();
  await uploadCv(page, pdf);
  try {
    await gap();
    await openJob(page, job.url);
    const filled = await completeForm(page, job, fileName, pdf, dir, ats, answersFor(job.location, config), submit);
    if (submit || filled.outcome !== "ready") return { ats, ...filled };
    // Never trust "not submitted": ask LinkedIn.
    await gap();
    const after = await openJob(page, job.url);
    if (!APPLIED_RE.test(after.head)) return { ats, ...filled };
    const reason = "LinkedIn shows this as submitted even though this was a dry run";
    updateApplication(job.id, {
      company: job.company,
      title: job.title,
      external_url: job.url,
      status: "submitted",
      applied_at: new Date().toISOString(),
      submitted_by: "unknown",
      cv_path: pdf,
      confirmation_evidence: "linkedin: job page shows the application as submitted",
      notes: reason,
    });
    return { ats, outcome: "submitted", reason };
  } finally {
    await gap();
    await deleteCv(page, fileName).catch((e) => console.warn(`Could not remove ${fileName}: ${(e as Error).message}`));
  }
}

async function completeForm(
  page: Page,
  job: JobEntry,
  fileName: string,
  pdf: string,
  dir: string,
  ats: number,
  config: EasyApplyConfig,
  live: boolean
): Promise<{ outcome: EasyApplyOutcome; reason?: string }> {
  await page.locator(EASY_APPLY_BUTTON).first().click({ timeout: 8000 });
  const dialog = page.locator("[role=dialog]:visible,dialog:visible").last();
  await dialog.waitFor({ timeout: 10000 });
  await wait(2500);

  let cvSelected = false;
  const unanswered: string[] = [];
  const shot = (name: string) => page.screenshot({ path: path.join(dir, name) }).catch(() => undefined);

  for (let step = 0; step < 8; step++) {
    if (!cvSelected && (await dialog.getByRole("button", { name: /upload resume/i }).count())) {
      cvSelected = await selectSavedCv(dialog, fileName);
      if (!cvSelected) {
        await shot("hold.png");
        return { outcome: "error", reason: "the tailored CV could not be selected" };
      }
    }
    unanswered.push(...(await fillStep(dialog, config)));
    if (unanswered.length) {
      await shot("hold.png");
      return { outcome: "needs_user", reason: `new question: ${unanswered.join(" | ")}` };
    }
    // The real input is hidden behind a styled box, so click it directly.
    await dialog.evaluate((root) => {
      for (const box of root.querySelectorAll<HTMLInputElement>('input[type=checkbox][aria-label^="Follow"]')) {
        if (box.checked) box.click();
      }
    });
    await wait(500);

    const submit = dialog.getByRole("button", { name: /^submit application$/i }).first();
    if (await submit.count()) {
      if (!cvSelected) return { outcome: "needs_user", reason: "the form had no CV step" };
      await shot("before-submit.png");
      if (!live) return { outcome: "ready" };
      checkEmergencyStop();
      // Recorded before the click so a crash can never lead to a second application.
      updateApplication(job.id, {
        company: job.company,
        title: job.title,
        external_url: job.url,
        status: "paused",
        cv_path: pdf,
        notes: "unconfirmed: submit clicked",
      });
      await submit.click();
      let evidence = "";
      for (let k = 0; k < 15 && !evidence; k++) {
        await wait(1000);
        const body = await page.evaluate(() => document.body.innerText);
        evidence = body.match(/application (was )?sent[^\n]*|application submitted|Applied (now|just now|\d+ \w+ ago)/i)?.[0] ?? "";
      }
      await shot("after-submit.png");
      if (!evidence) return { outcome: "unconfirmed", reason: "LinkedIn showed no confirmation" };
      updateApplication(job.id, {
        company: job.company,
        status: "submitted",
        applied_at: new Date().toISOString(),
        submitted_by: "cv-agent",
        confirmation_evidence: `linkedin: ${evidence}`,
        notes: `ATS ${ats}`,
      });
      return { outcome: "submitted" };
    }

    const next = dialog.getByRole("button", { name: /^(next|review|continue)/i }).first();
    const before = await dialog.innerText();
    if (!(await next.count())) break;
    await next.click();
    await wait(2500);
    if ((await dialog.innerText()) === before) break;
  }
  await shot("hold.png");
  return { outcome: "error", reason: "the form did not move forward" };
}

/** Persist the outcome so a role is never retried or raised twice. */
export function recordOutcome(job: JobEntry, result: Pick<EasyApplyResult, "outcome" | "reason" | "ats">): void {
  const base = { company: job.company, title: job.title, location: job.location, external_url: job.url };
  const existing = findApplication({ jobId: job.id });
  switch (result.outcome) {
    case "already_applied":
      updateApplication(job.id, { ...base, status: "submitted", submitted_by: "user", notes: "LinkedIn already shows this as applied" });
      return;
    case "low_ats":
      updateApplication(job.id, { ...base, status: "parked", hold_reason: result.reason, scored_cv: cvFingerprint() });
      return;
    case "closed":
      updateApplication(job.id, { ...base, status: "parked", hold_reason: result.reason });
      return;
    case "needs_user":
      updateApplication(job.id, { ...base, status: "asked", hold_reason: result.reason, approved_by: undefined, digest_delivered: false });
      return;
    case "error": {
      // One retry on a later day, then hand it over.
      const attempts = (existing?.apply_attempts ?? 0) + 1;
      updateApplication(job.id, {
        ...base,
        apply_attempts: attempts,
        ...(attempts >= 2 ? { status: "asked" as const, hold_reason: `could not finish the form: ${result.reason}`, digest_delivered: false } : {}),
      });
      return;
    }
    default:
      return;
  }
}

/**
 * Rescore roles parked only for low coverage once the CV has changed, and put
 * the ones that now pass back in play: approved in auto mode, else asked.
 */
export function reopenParked(jobs: JobEntry[], config: EasyApplyConfig, status: "approved" | "asked"): string[] {
  const cv = cvFingerprint();
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const reopened: string[] = [];
  for (const rec of listApplications(undefined, { status: "parked" })) {
    const job = byId.get(rec.job_id);
    if (!job || rec.scored_cv === cv || !/^CV covers \d+%/.test(rec.hold_reason ?? "")) continue;
    if ((job.description ?? "").length < 400) continue;
    if (assess(job, job.description ?? "", config).verdict?.outcome === "low_ats") continue;
    updateApplication(
      rec.job_id,
      { company: rec.company, status, hold_reason: undefined, scored_cv: undefined, notes: "reopened: the CV now covers enough of the advert" },
      { force: true }
    );
    reopened.push(rec.job_id);
  }
  return reopened;
}

const metaOf = (job: JobEntry) => ({ job_id: job.id, company: job.company, title: job.title, url: job.url });

/** Screen on saved advert text, so LinkedIn pages are only opened for real prospects, best match first. */
export function screenJobs(jobs: JobEntry[], config: EasyApplyConfig): { prospects: JobEntry[]; rejected: EasyApplyResult[] } {
  const rejected: EasyApplyResult[] = [];
  const prospects: { job: JobEntry; rank: number }[] = [];
  for (const job of jobs) {
    if (!userApproved(job.id) && appliedToCompany(job.company)) {
      rejected.push({ ...metaOf(job), outcome: "needs_user", reason: `already applied to another role at ${job.company}` });
      continue;
    }
    if ((job.description ?? "").length < 400) {
      prospects.push({ job, rank: 0 });
      continue;
    }
    const { ats, verdict } = assess(job, job.description ?? "", config);
    if (verdict) rejected.push({ ...metaOf(job), ats, ...verdict });
    else prospects.push({ job, rank: ats + (job.easy_apply ? 1000 : 0) });
  }
  prospects.sort((a, b) => b.rank - a.rank);
  return { prospects: prospects.map((p) => p.job), rejected };
}

/** Roles opened per run unless the person set no daily limit; LinkedIn starts refusing after roughly ten quick views. */
const MAX_ROLES_OPENED = 8;

/** Try each job in order until `maxSubmissions` is reached or LinkedIn pushes back. */
export async function runEasyApplyBatch(
  jobs: JobEntry[],
  config: EasyApplyConfig,
  maxSubmissions: number,
  opts: { /** False fills the form with Submit blocked, and records nothing unless LinkedIn shows it as submitted. */ submit?: boolean } = {}
): Promise<EasyApplyResult[]> {
  const live = opts.submit !== false;
  if (!jobs.length || maxSubmissions <= 0) return [];
  const { prospects, rejected: results } = screenJobs(jobs, config);
  if (live) for (const r of results) recordOutcome(jobs.find((j) => j.id === r.job_id)!, r);
  if (!prospects.length) return results;
  const maxOpened = maxSubmissions === Infinity ? Infinity : MAX_ROLES_OPENED;
  let submitted = 0;
  let errors = 0;
  await withBrowserSession(async (page) => {
    if (!live) await blockSubmit(page);
    let opened = 0;
    for (const job of prospects) {
      if (submitted >= maxSubmissions || errors >= 2 || opened >= maxOpened) break;
      checkEmergencyStop();
      const meta = metaOf(job);
      if (isTerminalStatus(findApplication({ jobId: job.id })?.status)) continue;
      let outcome: Omit<EasyApplyResult, keyof typeof meta>;
      if (!userApproved(job.id) && appliedToCompany(job.company)) {
        outcome = { outcome: "needs_user", reason: `already applied to another role at ${job.company}` };
      } else {
        if (opened) await gap();
        opened++;
        try {
          outcome = await applyToJob(page, job, config, live);
        } catch (e) {
          const message = (e as Error).message.split("\n")[0].slice(0, 160);
          const clicked = findApplication({ jobId: job.id })?.notes?.startsWith("unconfirmed");
          outcome = {
            outcome: clicked ? "unconfirmed" : e instanceof LinkedInStop ? "stopped" : "error",
            reason: message,
          };
        }
      }
      if (live) recordOutcome(job, outcome);
      results.push({ ...meta, ...outcome });
      if (outcome.outcome === "submitted" || outcome.outcome === "ready") submitted++;
      if (outcome.outcome === "error") errors++;
      if (outcome.outcome === "stopped" || outcome.outcome === "unconfirmed") break;
    }
  });
  return results;
}
