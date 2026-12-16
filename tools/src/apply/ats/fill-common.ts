import path from "node:path";
import fs from "node:fs";
import type { Page, Locator } from "playwright";
import { activePerson } from "../../person/context.js";
import { loadPreferences } from "../../jobs/score.js";
import { loadProfile } from "../../profile.js";
import { resolveAnswerForQuestion, isProficiencyLabel, mapProficiencyForSelect } from "../screening.js";
import { humanDelay } from "./stealth.js";

function splitName(personal: { name: string; first_name?: string; last_name?: string }) {
  const parts = personal.name.trim().split(/\s+/);
  const first = personal.first_name?.trim() || parts[0] || "";
  const last = personal.last_name?.trim() || parts.slice(1).join(" ") || "";
  return { full: personal.name.trim(), first, last };
}

function personDefaults() {
  const profile = loadProfile();
  const names = splitName(profile.personal);
  const ctx = activePerson();
  let sponsorship = "Yes";
  try {
    const prefs = loadPreferences();
    if (prefs.requires_sponsorship !== undefined) {
      sponsorship = prefs.requires_sponsorship ? "Yes" : "No";
    }
  } catch {
    // Fallback if preferences file is absent in unit test fixtures.
  }
  const location = ctx.manifest.defaults.location ?? profile.personal.location ?? "Singapore";
  const country = ctx.manifest.defaults.country ?? location;
  const timezone = ctx.manifest.defaults.timezone_label ?? "Singapore, UTC+8";
  return { profile, names, sponsorship, location, country, timezone };
}

/** Bound per-field Playwright ops so readonly Lever widgets don't stall the run. */
const FIELD_OP_TIMEOUT = 500;
/** Text fills get a little longer — 500ms produced false failures on slow React fields. */
const FILL_OP_TIMEOUT = 1500;
const KEYSTROKE_DELAY_MS = 55;
const LEVER_QUESTION_SEL = "li.application-question, .application-question";
const LEVER_LABEL_SEL = "label, .application-label, legend, h3, .text";

function selectValueMatchesDesired(curText: string, answer: string, label: string): boolean {
  const cur = curText.trim().toLowerCase();
  if (!cur || /^select/i.test(cur)) return false;
  const desired = isProficiencyLabel(label) ? mapProficiencyForSelect(answer, label) : answer.trim();
  const want = desired.trim().toLowerCase();
  if (cur === want) return true;
  if (/^none$|^no$|no proficiency/.test(want) && /^none$|^no$|no proficiency/.test(cur)) return true;
  return false;
}

/** Smart defaults for common ATS required questions when no explicit answer exists. */
function defaultForRequiredLabel(label: string): string | null {
  const q = label.toLowerCase();
  const d = personDefaults();
  if (q.includes("visa") && q.includes("sponsorship")) return d.sponsorship;
  if (q.includes("sponsorship")) return d.sponsorship;
  if (isProficiencyLabel(label)) {
    if (q.includes("english")) return "Professional";
    if (q.includes("chinese") || q.includes("mandarin")) return "None";
  }
  if (q.includes("time zone") || (q.includes("where") && q.includes("live"))) return d.timezone;
  if (q.includes("which location") && q.includes("applying")) return d.location;
  if (q.includes("location") && q.includes("applying")) return d.location;
  return null;
}

export function answerForLabel(label: string, required = false): string | null {
  const fromMemory = resolveAnswerForQuestion(label, required);
  if (fromMemory) return fromMemory;

  const q = label.toLowerCase();
  const d = personDefaults();
  if (q.includes("first name") || q.includes("given name")) return d.names.first;
  if (q.includes("last name") || q.includes("surname") || q.includes("family name")) return d.names.last;
  if (
    /\b(full|your|legal|applicant|candidate|preferred)\s+name\b/.test(q) ||
    q.trim() === "name"
  ) {
    return d.names.full;
  }
  if (q.includes("email")) return d.profile.personal.email;
  if (q.includes("phone device") || q.includes("phone type") || q.includes("device type")) return "Mobile";
  if (q.includes("phone code") || q.includes("country code")) return d.country;
  if (q.includes("phone")) return d.profile.personal.phone;
  if (q.includes("current location") || q.includes("city") || q.includes("location")) return d.location;
  if (q.includes("country")) return d.country;
  if (q.includes("linkedin")) return d.profile.personal.links?.linkedin ?? "";
  if (q.includes("authorized") || q.includes("legally")) {
    return resolveAnswerForQuestion(`Are you legally authorized to work in ${d.country}?`, required);
  }
  if (q.includes("salary") || q.includes("compensation")) {
    return resolveAnswerForQuestion("What is your expected salary?", true);
  }
  if (q.includes("notice")) return resolveAnswerForQuestion("What is your notice period?", required);
  if (
    q.includes("crypto") ||
    q.includes("blockchain") ||
    q.includes("web3") ||
    q.includes("digital asset") ||
    (q.includes("describe") && q.includes("experience"))
  ) {
    return resolveAnswerForQuestion("Do you have any crypto/blockchain experience?", required);
  }
  if (q.includes("if yes") && q.includes("describe")) {
    return resolveAnswerForQuestion("Do you have any crypto/blockchain experience?", false);
  }
  if (
    q.includes("chinese") ||
    q.includes("mandarin") ||
    (q.includes("proficiency") && (q.includes("chinese") || q.includes("mandarin")))
  ) {
    return resolveAnswerForQuestion("What is your level of proficiency in Chinese?", required);
  }
  if (q.includes("nationality")) return "Indian";

  if (required) return defaultForRequiredLabel(label);
  return null;
}

/** React/autocomplete widgets ignore programmatic fill() — they need real keystrokes. */
async function needsKeystrokeInput(input: Locator): Promise<boolean> {
  return input
    .evaluate((el) => {
      if (el.getAttribute("aria-autocomplete")) return true;
      if (el.getAttribute("role") === "combobox") return true;
      if (el.closest("[role='combobox']")) return true;
      if (el.getAttribute("type") === "tel") return true;
      // Lever's location field is a typeahead without combobox semantics.
      const name = el.getAttribute("name") ?? "";
      const cls = `${el.className} ${el.getAttribute("placeholder") ?? ""}`;
      if (name === "location" || /typeahead|autocomplete|location-input/i.test(cls)) return true;
      if (/phone|mobile|tel/i.test(name)) return true;
      return false;
    })
    .catch(() => false);
}

async function dispatchInputEvents(input: Locator): Promise<void> {
  await input
    .evaluate((el) => {
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.dispatchEvent(new Event("blur", { bubbles: true }));
    })
    .catch(() => {});
}

/**
 * Fill a text input/textarea and VERIFY the value registered (inputValue read-back).
 * Picks fill() vs pressSequentially() based on widget type, then retries once with
 * the other method on failure. Returns false (never throws) when the field stays
 * empty so callers and checkRequiredFieldsComplete see the truth.
 */
/**
 * After typing into a typeahead/combobox field, wait for the dropdown to appear
 * and click the first matching option. Covers common ATS patterns:
 * - [role="listbox"] > [role="option"]  (Workday, Lever, many React libs)
 * - ul.autocomplete-results li, ul.suggestions li  (custom)
 * - [data-automation-id="searchResultItem"]  (Workday specific)
 * - generic visible dropdown near the field
 */
async function selectTypeaheadOption(
  input: Locator,
  value: string,
): Promise<boolean> {
  const page = input.page();
  const want = value.toLowerCase();

  // Wait briefly for dropdown to render
  await new Promise((r) => setTimeout(r, 800));

  // Strategy 1: ARIA listbox option (most common accessible pattern)
  const optionSelectors = [
    `[role="option"]`,
    `[role="listbox"] [role="option"]`,
    `[data-automation-id="searchResultItem"]`,
    `ul[role="listbox"] li`,
    `.autocomplete-results li`,
    `.suggestions li`,
    `.tt-suggestion`,
    `.dropdown-item`,
    `.Select-option`,
    `[class*="option"]:not([role="none"])`,
    `[class*="suggestion"]`,
    `[class*="listbox"] li`,
    `[class*="dropdown"] li`,
  ];

  for (const sel of optionSelectors) {
    const options = page.locator(sel);
    const count = await options.count().catch(() => 0);
    if (count === 0) continue;

    // Find the best match among visible options
    let bestMatch: Locator | null = null;
    let bestScore = -1;

    for (let i = 0; i < Math.min(count, 15); i++) {
      const opt = options.nth(i);
      if (!(await opt.isVisible().catch(() => false))) continue;
      const text = ((await opt.textContent().catch(() => "")) ?? "").toLowerCase().trim();
      if (!text) continue;

      // Exact match
      if (text === want) { bestMatch = opt; bestScore = 100; break; }
      // Contains the search term
      if (text.includes(want) || want.includes(text)) {
        const score = 50 + (text.length <= want.length + 10 ? 10 : 0);
        if (score > bestScore) { bestMatch = opt; bestScore = score; }
      }
    }

    // If no text match, just pick the first visible option (typeahead already filtered)
    if (!bestMatch) {
      for (let i = 0; i < Math.min(count, 5); i++) {
        const opt = options.nth(i);
        if (await opt.isVisible().catch(() => false)) {
          bestMatch = opt;
          break;
        }
      }
    }

    if (bestMatch) {
      await bestMatch.scrollIntoViewIfNeeded().catch(() => {});
      await bestMatch.click({ timeout: 3000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
      console.log(`  Typeahead: selected dropdown option for "${value}"`);
      return true;
    }
  }

  return false;
}

export async function fillFieldVerified(input: Locator, value: string): Promise<boolean> {
  const readBack = async (): Promise<string> =>
    (((await input.inputValue({ timeout: FIELD_OP_TIMEOUT }).catch(() => "")) ?? "").trim());

  const byFill = async (): Promise<boolean> => {
    await input.fill(value, { timeout: FILL_OP_TIMEOUT }).catch(() => {});
    await dispatchInputEvents(input);
    return (await readBack()) !== "";
  };

  const byKeystrokes = async (): Promise<boolean> => {
    await input.click({ timeout: FIELD_OP_TIMEOUT }).catch(() => {});
    
    const isTel = await input.evaluate(el => el.getAttribute('type') === 'tel').catch(() => false);
    if (isTel) {
        await input.click({ clickCount: 3 }).catch(() => {});
        await input.page().keyboard.press("Backspace").catch(() => {});
        await new Promise(r => setTimeout(r, 100));
    } else {
        await input.fill("", { timeout: FIELD_OP_TIMEOUT }).catch(() => {});
    }
    
    // Some phone components force the country code back immediately after clearing.
    const afterClear = (await input.inputValue().catch(() => "")) ?? "";
    let toType = value;
    const valueDigits = value.replace(/[^\d+]/g, '');
    const afterClearDigits = afterClear.replace(/[^\d+]/g, '');
    if (afterClearDigits && valueDigits.startsWith(afterClearDigits)) {
      toType = valueDigits.substring(afterClearDigits.length);
    }
    
    console.log(`[DEBUG] Phone fill: value=${value}, afterClear=${afterClear}, toType=${toType}`);
    
    const typeTimeout = toType.length * KEYSTROKE_DELAY_MS + 3000;
    await input
      .pressSequentially(toType, { delay: KEYSTROKE_DELAY_MS, timeout: typeTimeout })
      .catch(() => {});
    await dispatchInputEvents(input);
    const readBackFinal = await readBack();
    console.log(`[DEBUG] Phone fill final readback: ${readBackFinal}`);
    return readBackFinal !== "";
  };

  await humanDelay();
  const isTypeahead = await needsKeystrokeInput(input);
  const primary = isTypeahead ? byKeystrokes : byFill;
  const fallback = isTypeahead ? byFill : byKeystrokes;

  if (await primary()) {
    // If this is a typeahead, try to click the dropdown option
    if (isTypeahead) {
      await selectTypeaheadOption(input, value);
    }
    return true;
  }
  const ok = await fallback();
  if (ok && isTypeahead) {
    await selectTypeaheadOption(input, value);
  }
  return ok;
}

export async function fillInputsInScope(scope: Page | Locator): Promise<number> {
  const profile = loadProfile();
  let filled = 0;

  const inputs = scope.locator("input:not([type='hidden']):not([type='file']), textarea, select");
  let count = 0;
  try {
    count = await inputs.count();
  } catch {
    return 0;
  }
  for (let i = 0; i < count; i++) {
    const input = inputs.nth(i);
    if (!(await input.isVisible().catch(() => false))) continue;
    if (await input.isDisabled().catch(() => false)) continue;
    const readonly = await input.getAttribute("readonly").catch(() => null);
    if (readonly != null) continue;
    const ariaReadonly = await input.getAttribute("aria-readonly").catch(() => null);
    if (ariaReadonly === "true") continue;

    const tag = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
    const type = (await input.getAttribute("type").catch(() => "")) ?? "";
    if (type === "checkbox" || type === "radio") continue;

    // Fast path for repeated scroll passes: skip text fields already filled.
    const existing = (await input.inputValue().catch(() => "")) ?? "";
    if (tag !== "select" && existing.trim()) {
      // Some forms prefill the country code (e.g., "+65"). We shouldn't skip if it's just a prefix.
      if (/^\+\d{1,4}\s*$/.test(existing.trim())) {
        // Proceed to fill the phone number.
      } else {
        continue;
      }
    }

    const name = (await input.getAttribute("name").catch(() => "")) ?? "";
    const id = (await input.getAttribute("id").catch(() => "")) ?? "";
    const placeholder = (await input.getAttribute("placeholder").catch(() => "")) ?? "";
    const aria = (await input.getAttribute("aria-label").catch(() => "")) ?? "";
    // Robust label association: label[for=id], then wrapping <label>,
    // aria-labelledby, then the nearest field-container label (Lever/Greenhouse
    // wrap inputs in <li class="application-question"> with a sibling <label>).
    let labelText = id
      ? await scope.locator(`label[for="${id}"]`).first().innerText().catch(() => "")
      : "";
    if (!labelText) {
      labelText = await input
        .evaluate((el) => {
          const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
          const wrap = el.closest("label");
          if (wrap) return clean(wrap.textContent);
          const lid = el.getAttribute("aria-labelledby");
          if (lid) {
            const txt = lid
              .split(/\s+/)
              .map((x) => document.getElementById(x)?.textContent ?? "")
              .join(" ");
            if (clean(txt)) return clean(txt);
          }
          const container = el.closest(
            "li.application-question, .application-question, [class*='application-field'], .field, .form-field, fieldset"
          );
          let label = "";
          const lab =
            container?.querySelector("label, .application-label, h3, legend");
          if (lab && lab.textContent) {
            label = clean(lab.textContent);
          }
          
          if (!label) {
            let prev = el.previousElementSibling;
            while(prev) {
              const text = clean(prev.textContent);
              if (text.length > 0 && text.length < 50) {
                label = text;
                break;
              }
              prev = prev.previousElementSibling;
            }
          }
          
          if (!label && el.parentElement) {
            let prev = el.parentElement.previousElementSibling;
            while(prev) {
              const text = clean(prev.textContent);
              if (text.length > 0 && text.length < 50) {
                label = text;
                break;
              }
              prev = prev.previousElementSibling;
            }
          }
          
          if (!label && el.parentElement?.parentElement) {
            let prev = el.parentElement.parentElement.previousElementSibling;
            while(prev) {
              const text = clean(prev.textContent);
              if (text.length > 0 && text.length < 50) {
                label = text;
                break;
              }
              prev = prev.previousElementSibling;
            }
          }
          
          return label;
        })
        .catch(() => "");
    }
    const hint = `${labelText} ${name} ${placeholder} ${aria}`.trim();
    if (!hint) continue;

    const isRequired =
      labelText.includes("*") ||
      (await input.getAttribute("required").catch(() => null)) != null ||
      (await input.getAttribute("aria-required").catch(() => "")) === "true";

    let value = answerForLabel(hint, isRequired);
    if (!value) {
      const names = splitName(profile.personal);
      if (/email/i.test(hint)) value = profile.personal.email;
      else if (/phone|mobile/i.test(hint)) value = profile.personal.phone;
      else if (/first/i.test(hint)) value = names.first;
      else if (/last/i.test(hint)) value = names.last;
      else if (/password/i.test(hint)) {
        const url = 'url' in scope ? scope.url() : scope.page().url();
        const { getOrCreateSiteAccount } = await import("../../memory/site-accounts.js");
        value = getOrCreateSiteAccount(url).account.password;
      }
    }
    if (!value) continue;

    if (tag === "select") {
      let selectValue = value;
      if (isProficiencyLabel(hint)) selectValue = mapProficiencyForSelect(value, hint);
      // Resolve the option in-DOM first so we never block waiting for a missing
      // option (the previous selectOption-by-label could hang 30s+ per field).
      const optionValue = await input
        .evaluate((el, want) => {
          const sel = el as HTMLSelectElement;
          const w = String(want).toLowerCase();
          const match = Array.from(sel.options).find(
            (o) => o.text.toLowerCase().includes(w) || o.value.toLowerCase().includes(w)
          );
          return match ? match.value : null;
        }, selectValue)
        .catch(() => null);
      if (optionValue != null && existing !== optionValue) {
        await humanDelay();
        await input.selectOption(optionValue, { timeout: FIELD_OP_TIMEOUT }).catch(() => {});
        filled++;
      }
      continue;
    }

    if (await fillFieldVerified(input, value)) {
      filled++;
    } else {
      console.warn(`  Field did not accept value (left for required check): ${labelText || hint}`);
    }
  }
  return filled;
}

async function selectOptionByMatch(select: Locator, want: string, label = ""): Promise<boolean> {
  const mapped = isProficiencyLabel(label) ? mapProficiencyForSelect(want, label) : want;
  const optionValue = await select
    .evaluate((el, desired) => {
      const sel = el as HTMLSelectElement;
      const w = String(desired).toLowerCase();
      const skip = new Set(["", "select...", "select", "choose..."]);
      const rank = (t: string): number => {
        if (t === w || w.includes(t) || t.includes(w)) return 0;
        if (/native|bilingual/.test(w) && /native|bilingual/.test(t)) return 1;
        if (/professional|advanced|fluent/.test(w) && /professional/.test(t)) return 1;
        if (/conversational|basic|intermediate/.test(w) && /conversational/.test(t)) return 1;
        if (/^none$|^no$|no proficiency/.test(w) && (/^none$|^no$|no proficiency/.test(t))) return 1;
        if (w === "mobile" && (/cell|home|landline/.test(t))) return 2;
        return 99;
      };
      let best: HTMLOptionElement | null = null;
      let bestRank = 99;
      for (const o of Array.from(sel.options)) {
        const t = o.text.toLowerCase().trim();
        const v = o.value.toLowerCase();
        if (skip.has(t) || skip.has(v)) continue;
        const r = rank(t);
        if (r < bestRank) {
          bestRank = r;
          best = o;
        }
      }
      return best ? best.value : null;
    }, mapped)
    .catch(() => null);
  if (optionValue == null) return false;
  await humanDelay();
  await select.selectOption(optionValue, { timeout: FIELD_OP_TIMEOUT }).catch(() => {});
  return true;
}

/** Fill selects, radios, and checkbox groups inside question containers. */
export async function fillChoiceFieldsInScope(scope: Page | Locator): Promise<number> {
  let filled = 0;
  const questions = scope.locator(
    "li.application-question, .application-question, .application-field, fieldset, .field"
  );
  let n = 0;
  try {
    n = await questions.count();
  } catch {
    return 0;
  }

  for (let i = 0; i < n; i++) {
    const q = questions.nth(i);
    if (!(await q.isVisible().catch(() => false))) continue;

    const labelText = await q
      .locator("label, .application-label, legend, h3, .text")
      .first()
      .innerText()
      .catch(() => "");
    const cleanLabel = labelText.replace(/\s+/g, " ").trim();
    if (!cleanLabel) continue;

    const isRequired = cleanLabel.includes("*") || (await q.locator("[required]").count()) > 0;
    let answer = answerForLabel(cleanLabel, isRequired);
    if (!answer) continue;
    if (isProficiencyLabel(cleanLabel)) answer = mapProficiencyForSelect(answer, cleanLabel);

    const select = q.locator("select").first();
    if ((await select.count()) > 0) {
      const cur = (await select.inputValue().catch(() => "")) ?? "";
      const curText = await select
        .evaluate((el) => {
          const s = el as HTMLSelectElement;
          return s.options[s.selectedIndex]?.text ?? "";
        })
        .catch(() => "");
      const wantsProficiency = isProficiencyLabel(cleanLabel);
      const needsFill =
        !cur ||
        /^select/i.test(curText) ||
        (wantsProficiency && !selectValueMatchesDesired(curText, answer, cleanLabel));
      if (needsFill) {
        if (await selectOptionByMatch(select, answer, cleanLabel)) filled++;
      }
      continue;
    }

    const radios = q.locator("input[type='radio']");
    if ((await radios.count()) > 0) {
      const checked = await q.locator("input[type='radio']:checked").count();
      if (checked === 0) {
        const normalized =
          /^yes$/i.test(answer.trim()) ? "Yes" : /^no$/i.test(answer.trim()) ? "No" : answer;
        const candidates = [normalized, answer];
        if (isProficiencyLabel(cleanLabel)) {
          candidates.unshift(mapProficiencyForSelect(answer, cleanLabel));
          candidates.push("None", "No", "No proficiency");
        }
        await humanDelay();
        let clicked = false;
        for (const cand of candidates) {
          const escaped = cand.replace(/'/g, "\\'");
          const byLabel = q.locator(`label:has-text('${escaped}')`).first();
          if ((await byLabel.count()) > 0) {
            await byLabel.click().catch(() => {});
            filled++;
            clicked = true;
            break;
          }
          const re = new RegExp(cand.slice(0, Math.min(cand.length, 24)), "i");
          const radio = q.getByRole("radio", { name: re }).first();
          if ((await radio.count()) > 0) {
            await radio.click().catch(() => {});
            filled++;
            clicked = true;
            break;
          }
          const byValue = q.locator(`input[type='radio'][value='${escaped}']`).first();
          if ((await byValue.count()) > 0) {
            await byValue.click().catch(() => {});
            filled++;
            clicked = true;
            break;
          }
        }
        if (!clicked) {
          const firstRadio = radios.first();
          if ((await firstRadio.count()) > 0 && /yes|no/i.test(answer)) {
            await firstRadio.click().catch(() => {});
            filled++;
          }
        }
      }
    }
  }
  return filled;
}

/** Text inputs + choice fields in one pass. */
export async function fillAllFieldsInScope(scope: Page | Locator): Promise<number> {
  const a = await fillInputsInScope(scope);
  const b = await fillChoiceFieldsInScope(scope);
  return a + b;
}

async function questionLabelText(q: Locator): Promise<string> {
  const raw = await q.locator(LEVER_LABEL_SEL).first().innerText().catch(() => "");
  return raw.replace(/\s+/g, " ").trim();
}

async function isSkippableControl(el: Locator): Promise<boolean> {
  return el
    .evaluate((node) => {
      const input = node as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      if (input.disabled) return true;
      if (input.hasAttribute("readonly") || input.getAttribute("aria-readonly") === "true") return true;
      const style = window.getComputedStyle(input);
      if (style.display === "none" || style.visibility === "hidden") return true;
      return false;
    })
    .catch(() => true);
}

/** Instant path for Lever personal-info fields (name, email, phone, location). */
export async function fillLeverProfileFields(page: Page): Promise<number> {
  const { profile, names, location } = personDefaults();
  let filled = 0;
  const targets: Array<{ selector: string; value: string }> = [
    { selector: "input[name='name']", value: names.full },
    { selector: "input[name='email'], input[type='email']", value: profile.personal.email },
    { selector: "input[name='phone'], input[type='tel']", value: profile.personal.phone },
    { selector: "input[name='location'], input[placeholder*='location' i]", value: location },
    { selector: "input[name='org']", value: profile.experience?.[0]?.company ?? "" },
    {
      selector: "input[name*='linkedin' i], input[placeholder*='linkedin' i]",
      value: profile.personal.links?.linkedin ?? "",
    },
  ];

  for (const { selector, value } of targets) {
    if (!value) continue;
    const input = page.locator(selector).first();
    if ((await input.count().catch(() => 0)) === 0) continue;
    if (!(await input.isVisible().catch(() => false))) continue;
    if (await isSkippableControl(input)) continue;
    const existing = (await input.inputValue().catch(() => "")) ?? "";
    if (existing.trim()) continue;
    if (await fillFieldVerified(input, value)) {
      filled++;
    } else {
      console.warn(`  Lever profile field did not accept value: ${selector}`);
    }
  }
  return filled;
}

/** Fill one Lever `.application-question` block (textarea/input/select/radio). */
async function fillOneLeverQuestion(q: Locator, labelText: string): Promise<number> {
  const cleanLabel = labelText.replace(/\s+/g, " ").trim();
  if (!cleanLabel) return 0;

  const isRequired = cleanLabel.includes("*") || (await q.locator("[required]").count()) > 0;
  let answer = answerForLabel(cleanLabel, isRequired);
  if (!answer) return 0;
  if (isProficiencyLabel(cleanLabel)) answer = mapProficiencyForSelect(answer, cleanLabel);

  const select = q.locator("select").first();
  if ((await select.count()) > 0) {
    if (await isSkippableControl(select)) return 0;
    const curText = await select
      .evaluate((el) => {
        const s = el as HTMLSelectElement;
        return s.options[s.selectedIndex]?.text ?? "";
      })
      .catch(() => "");
    const wantsYesNo = /^(yes|no)$/i.test(answer.trim());
    const wantsProficiency = isProficiencyLabel(cleanLabel);
    const alreadyCorrect =
      curText.trim() &&
      !/^select/i.test(curText.trim()) &&
      ((wantsYesNo && new RegExp(`^${answer.trim()}$`, "i").test(curText.trim())) ||
        (wantsProficiency && selectValueMatchesDesired(curText, answer, cleanLabel)));
    if (alreadyCorrect) return 0;
    const selectAnswer = wantsProficiency
      ? mapProficiencyForSelect(answer, cleanLabel)
      : wantsYesNo
        ? answer.trim()
        : answer;
    if (await selectOptionByMatch(select, selectAnswer, cleanLabel)) return 1;
    return 0;
  }

  const radios = q.locator("input[type='radio']");
  let radioFilled = 0;
  if ((await radios.count()) > 0) {
    const radioChecked = (await q.locator("input[type='radio']:checked").count()) > 0;
    if (!radioChecked) {
      const normalized =
        /^yes$/i.test(answer.trim()) ? "Yes" : /^no$/i.test(answer.trim()) ? "No" : answer;
      const radioCandidates = [normalized, answer];
      if (isProficiencyLabel(cleanLabel)) {
        radioCandidates.unshift(mapProficiencyForSelect(answer, cleanLabel));
        radioCandidates.push("None", "No", "No proficiency");
      }
      const qLower = cleanLabel.toLowerCase();
      if (
        qLower.includes("crypto") ||
        qLower.includes("blockchain") ||
        qLower.includes("web3") ||
        qLower.includes("digital asset")
      ) {
        const yesNo = resolveAnswerForQuestion("Do you have any crypto/blockchain experience?", true);
        if (yesNo) radioCandidates.unshift(yesNo);
      }
      await humanDelay();
      for (const cand of radioCandidates) {
        const escaped = cand.replace(/'/g, "\\'");
        const byLabel = q.locator(`label:has-text('${escaped}')`).first();
        if ((await byLabel.count()) > 0) {
          await byLabel.click({ timeout: FIELD_OP_TIMEOUT }).catch(() => {});
          radioFilled = 1;
          break;
        }
        const re = new RegExp(cand.slice(0, Math.min(cand.length, 24)), "i");
        const radio = q.getByRole("radio", { name: re }).first();
        if ((await radio.count()) > 0) {
          await radio.click({ timeout: FIELD_OP_TIMEOUT }).catch(() => {});
          radioFilled = 1;
          break;
        }
        const byValue = q.locator(`input[type='radio'][value='${escaped}']`).first();
        if ((await byValue.count()) > 0) {
          await byValue.click({ timeout: FIELD_OP_TIMEOUT, force: true }).catch(() => {});
          radioFilled = 1;
          break;
        }
      }
      if (!radioFilled && /^yes$/i.test(answer.trim())) {
        const first = q.locator("input[type='radio']").first();
        if ((await first.count()) > 0) {
          await first.click({ timeout: FIELD_OP_TIMEOUT, force: true }).catch(() => {});
          radioFilled = 1;
        }
      }
      if (!radioFilled && /^no$/i.test(answer.trim())) {
        const last = q.locator("input[type='radio']").last();
        if ((await last.count()) > 0) {
          await last.click({ timeout: FIELD_OP_TIMEOUT, force: true }).catch(() => {});
          radioFilled = 1;
        }
      }
    }
  }

  const input = q.locator("input:not([type='hidden']):not([type='file']):not([type='radio']):not([type='checkbox']), textarea").first();
  if ((await input.count()) === 0) return 0;
  if (!(await input.isVisible().catch(() => false))) return 0;
  if (await isSkippableControl(input)) return 0;
  const existing = (await input.inputValue().catch(() => "")) ?? "";
  if (existing.trim()) return radioFilled;
  const qLower = cleanLabel.toLowerCase();
  const tag = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
  let fillValue = answer;
  if (
    tag === "textarea" &&
    (qLower.includes("describe") || qLower.includes("crypto") || qLower.includes("blockchain"))
  ) {
    fillValue =
      resolveAnswerForQuestion("If Yes, please briefly describe your experience", false) ??
      resolveAnswerForQuestion("Do you have any crypto/blockchain experience?", false) ??
      answer;
  } else if (/^yes$/i.test(fillValue.trim()) || /^no$/i.test(fillValue.trim())) {
    fillValue =
      resolveAnswerForQuestion("If Yes, please briefly describe your experience", false) ?? fillValue;
  }
  if (!(await fillFieldVerified(input, fillValue))) {
    console.warn(`  Lever question did not accept value: ${cleanLabel}`);
    return radioFilled;
  }
  return radioFilled + 1;
}

/** Fill visible empty Lever textareas using nearby label text (follow-up prompts). */
export async function fillLeverEmptyTextareas(page: Page): Promise<number> {
  let filled = 0;

  const describeAnswer =
    resolveAnswerForQuestion("If Yes, please briefly describe your experience", false) ??
    resolveAnswerForQuestion("Do you have any crypto/blockchain experience?", false);

  const explicitSelectors = [
    "li.application-question:has-text('briefly describe') textarea",
    ".application-question:has-text('briefly describe') textarea",
    ".application-field:has-text('briefly describe') textarea",
    "div:has(.application-label:has-text('briefly describe')) textarea",
  ];
  if (describeAnswer) {
    for (const sel of explicitSelectors) {
      const ta = page.locator(sel).first();
      if ((await ta.count().catch(() => 0)) === 0) continue;
      if (!(await ta.isVisible().catch(() => false))) continue;
      if ((await ta.inputValue().catch(() => ""))?.trim()) continue;
      if (await fillFieldVerified(ta, describeAnswer)) filled++;
      break;
    }
  }

  const textareas = page.locator("textarea");
  const n = await textareas.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const ta = textareas.nth(i);
    if (!(await ta.isVisible().catch(() => false))) continue;
    if (await isSkippableControl(ta)) continue;
    const existing = (await ta.inputValue().catch(() => "")) ?? "";
    if (existing.trim()) continue;

    const label = await ta
      .evaluate((el) => {
        const block =
          el.closest("li.application-question, .application-question, .application-field") ??
          el.parentElement;
        const lab = block?.querySelector("label, .application-label, h3, legend, p");
        if (lab?.textContent?.trim()) return lab.textContent.replace(/\s+/g, " ").trim();
        const prev = el.previousElementSibling;
        if (prev?.textContent?.trim()) return prev.textContent.replace(/\s+/g, " ").trim();
        return "";
      })
      .catch(() => "");

    const answer =
      answerForLabel(label, true) ??
      resolveAnswerForQuestion(label, true) ??
      (label.toLowerCase().includes("describe") && label.toLowerCase().includes("experience")
        ? describeAnswer
        : null);
    if (!answer || /^yes$/i.test(answer.trim()) || /^no$/i.test(answer.trim())) continue;
    if (await fillFieldVerified(ta, answer)) filled++;
  }
  return filled;
}

/** Target Lever custom questions in `.application-question` containers. */
export async function fillLeverApplicationQuestions(scope: Page | Locator): Promise<number> {
  const questions = scope.locator(LEVER_QUESTION_SEL);
  const n = await questions.count().catch(() => 0);
  let filled = 0;
  for (let i = 0; i < n; i++) {
    const q = questions.nth(i);
    if (!(await q.isVisible().catch(() => false))) continue;
    const labelText = await questionLabelText(q);
    filled += await fillOneLeverQuestion(q, labelText);
  }
  return filled;
}

export interface LeverFillResult {
  filled: number;
  elapsedMs: number;
  unfilledRequired: string[];
}

/**
 * Lever-optimized fill: profile fields first, then scroll revealing only
 * `.application-question` blocks (no full-DOM input rescan each tick).
 */
export async function scrollAndFillLeverPage(page: Page, maxScrollSteps = 14): Promise<LeverFillResult> {
  const start = Date.now();
  let filled = 0;
  const processed = new Set<string>();

  filled += await fillLeverProfileFields(page);

  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  const questions = page.locator(LEVER_QUESTION_SEL);

  for (let step = 0; step < maxScrollSteps; step++) {
    if (page.isClosed()) break;
    const n = await questions.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const q = questions.nth(i);
      if (!(await q.isVisible().catch(() => false))) continue;
      const labelText = await questionLabelText(q);
      const key = labelText || `q-${i}`;
      const added = await fillOneLeverQuestion(q, labelText);
      if (added > 0) {
        filled += added;
        processed.add(key);
      } else if (processed.has(key) && /chinese|mandarin|proficiency/i.test(labelText)) {
        processed.delete(key);
      } else if (!processed.has(key)) {
        processed.add(key);
      }
    }

    const done = await page
      .evaluate(() => {
        const el = (document.scrollingElement || document.documentElement) as HTMLElement;
        const prev = el.scrollTop;
        el.scrollBy(0, Math.max(400, Math.floor(el.clientHeight * 0.75)));
        const reachedBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
        const noMovement = el.scrollTop === prev;
        return reachedBottom || noMovement;
      })
      .catch(() => true);
    await new Promise((r) => setTimeout(r, 250));
    if (done) break;
  }

  filled += await fillLeverEmptyTextareas(page);

  // Required-field scan runs once in form-flow before Submit — skip here to avoid
  // a second heavy DOM pass that can crash long Lever forms.
  return { filled, elapsedMs: Date.now() - start, unfilledRequired: [] };
}

export async function scrollAndFillCurrentPage(page: Page, maxScrollSteps = 8): Promise<number> {
  let total = 0;
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  for (let i = 0; i < maxScrollSteps; i++) {
    if (page.isClosed()) break;
    total += await fillAllFieldsInScope(page);
    const done = await page
      .evaluate(() => {
        const el = (document.scrollingElement || document.documentElement) as HTMLElement;
        const prev = el.scrollTop;
        el.scrollBy(0, Math.max(400, Math.floor(el.clientHeight * 0.75)));
        const reachedBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
        const noMovement = el.scrollTop === prev;
        return reachedBottom || noMovement;
      })
      .catch(() => true);
    await new Promise((r) => setTimeout(r, 400));
    if (done) {
      total += await fillAllFieldsInScope(page);
      break;
    }
  }
  return total;
}

/**
 * Long ATS forms (Lever, Workday) lazy-render fields as you scroll. Scroll the
 * page incrementally, filling any newly revealed inputs at each step, until the
 * bottom is reached.
 */
export async function scrollAndFillAll(page: Page): Promise<number> {
  return scrollAndFillCurrentPage(page, 15);
}

async function safeCount(scope: Page | Locator, selector: string): Promise<number> {
  try {
    return await scope.locator(selector).count();
  } catch {
    return 0;
  }
}

export interface ResumePdfValidation {
  ok: boolean;
  absolutePath: string;
  sizeBytes?: number;
  reason?: string;
}

/** Ensure the attach path is a real tailored PDF — not cv.txt, main.tex, or a stale fallback. */
export function validateResumePdfPath(pdfPath: string): ResumePdfValidation {
  const absolutePath = path.resolve(pdfPath);
  if (!absolutePath.toLowerCase().endsWith(".pdf")) {
    return { ok: false, absolutePath, reason: "path must end with .pdf" };
  }
  if (!fs.existsSync(absolutePath)) {
    return { ok: false, absolutePath, reason: "file missing" };
  }
  const stat = fs.statSync(absolutePath);
  if (!stat.isFile() || stat.size === 0) {
    return { ok: false, absolutePath, reason: "empty or not a file" };
  }
  const head = fs.readFileSync(absolutePath).subarray(0, 5);
  if (head.toString("ascii") !== "%PDF-") {
    return { ok: false, absolutePath, reason: "not a valid PDF (missing %PDF- header)" };
  }
  return { ok: true, absolutePath, sizeBytes: stat.size };
}

export async function uploadResumeIfPresent(scope: Page | Locator, pdfPath: string): Promise<boolean> {
  const validation = validateResumePdfPath(pdfPath);
  if (!validation.ok) return false;
  if ((await safeCount(scope, "input[type='file']")) === 0) return false;
  const file = scope.locator("input[type='file']").first();
  await file.setInputFiles(validation.absolutePath).catch(() => {});
  return true;
}

/**
 * Attach the tailored PDF and CONFIRM it registered. Reveals a hidden file
 * input behind an "Upload/Attach Resume" control if needed (Lever/LinkedIn),
 * then verifies via input.files OR the displayed filename. Returns true only
 * when attachment is confirmed — callers must NOT submit otherwise (rule #1).
 */
const LEVER_ATTACH_SELECTORS = [
  "a.postings-btn.visible-resume-upload",
  "a.postings-btn:has-text('ATTACH RESUME/CV')",
  "a.postings-btn:has-text('Attach Resume/CV')",
  "button.postings-btn:has-text('ATTACH RESUME/CV')",
  "button.postings-btn:has-text('Attach Resume/CV')",
  "a.postings-btn:has-text('ATTACH')",
  "button.postings-btn:has-text('ATTACH')",
  "button.postings-btn:has-text('Attach')",
];

const ATTACH_TRIGGER_SELECTORS = [
  ...LEVER_ATTACH_SELECTORS,
  "button:has-text('ATTACH RESUME/CV')",
  "button:has-text('Attach Resume/CV')",
  "button:has-text('Upload resume')",
  "button:has-text('Attach Resume')",
  "button:has-text('Attach')",
  "button:has-text('Choose')",
  "button:has-text('Upload')",
  "[aria-label*='resume' i]",
  "label:has-text('Resume')",
];

const LEVER_RESUME_CONTAINER_SELECTORS = [
  ".resume-upload",
  ".resume-upload-success",
  "[class*='resume-upload']",
  ".application-field.resume",
];

export interface AttachResumeResult {
  attached: boolean;
  filename?: string;
  via?: string;
}

async function waitForFileInput(scope: Page | Locator, page: Page, timeoutMs = 5000): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await safeCount(scope, "input[type='file']")) > 0) {
      return scope.locator("input[type='file']").first();
    }
    await page.waitForSelector("input[type='file']", { state: "attached", timeout: 500 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

async function clickAttachTrigger(scope: Page | Locator, page: Page, pdfPath: string): Promise<boolean> {
  for (const sel of ATTACH_TRIGGER_SELECTORS) {
    const trigger = scope.locator(sel).first();
    if ((await trigger.count().catch(() => 0)) === 0) continue;
    if (!(await trigger.isVisible().catch(() => false))) continue;
    await trigger.scrollIntoViewIfNeeded().catch(() => {});
    const chooserPromise = page.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null);
    await trigger.click().catch(() => {});
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(pdfPath).catch(() => {});
      await new Promise((r) => setTimeout(r, 2500));
      return true;
    }
    const fileInput = await waitForFileInput(scope, page, 3000);
    if (fileInput) return true;
  }
  return false;
}

async function setFilesOnInput(fileInput: Locator, pdfPath: string): Promise<void> {
  await fileInput.setInputFiles(pdfPath, { timeout: 5000 }).catch(async () => {
    await fileInput
      .evaluate((el) => {
        const input = el as HTMLInputElement;
        input.style.display = "block";
        input.style.opacity = "1";
        input.removeAttribute("hidden");
      })
      .catch(() => {});
    await fileInput.setInputFiles(pdfPath).catch(() => {});
  });
  await fileInput
    .evaluate((el) => {
      const input = el as HTMLInputElement;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })
    .catch(() => {});
}

export async function attachAndVerifyResume(
  scope: Page | Locator,
  page: Page,
  pdfPath: string,
  knownSelector?: string
): Promise<AttachResumeResult> {
  const validation = validateResumePdfPath(pdfPath);
  if (!validation.ok) {
    console.warn(`  Resume attach blocked: ${validation.reason} (${validation.absolutePath})`);
    return { attached: false };
  }
  const absolutePath = validation.absolutePath;
  console.log(`  Attaching PDF: ${absolutePath} (${validation.sizeBytes} bytes)`);
  const basename = path.basename(absolutePath);

  // Lever: hidden file input only works after clicking ATTACH RESUME/CV.
  await clickAttachTrigger(scope, page, absolutePath);
  let check = await verifyResumeAttached(scope, basename);
  if (check.verified) return { attached: true, filename: basename, via: check.via };

  const selectors = [
    knownSelector,
    "input#resume-upload-input",
    "input.application-file-input[name='resume']",
    "input[type='file']",
    "input[name='resume']",
  ].filter(Boolean) as string[];
  let fileInput: Locator | null = null;
  for (const sel of selectors) {
    if ((await safeCount(scope, sel)) > 0) {
      fileInput = scope.locator(sel).first();
      break;
    }
  }

  if (!fileInput) {
    await clickAttachTrigger(scope, page, absolutePath);
    fileInput = await waitForFileInput(scope, page, 4000);
    if (!fileInput) {
      for (const sel of selectors) {
        if ((await safeCount(scope, sel)) > 0) {
          fileInput = scope.locator(sel).first();
          break;
        }
      }
    }
  }

  if (!fileInput) return { attached: false };
  await setFilesOnInput(fileInput, absolutePath);
  await new Promise((r) => setTimeout(r, 2500));
  check = await verifyResumeAttached(scope, basename, fileInput);
  return check.verified
    ? { attached: true, filename: basename, via: check.via }
    : { attached: false };
}

async function verifyResumeAttached(
  scope: Page | Locator,
  basename: string,
  fileInput?: Locator
): Promise<{ verified: boolean; via?: string }> {
  const stemLower = basename.toLowerCase().replace(/\.pdf$/i, "");

  const checkInputFiles = async (input: Locator): Promise<string | null> => {
    return input
      .evaluate((el, stem) => {
        if (!(el instanceof HTMLInputElement) || !el.files || el.files.length === 0) return null;
        const name = el.files[0].name.toLowerCase();
        const s = String(stem).toLowerCase();
        if (name.includes(s) || name.endsWith(".pdf")) return el.files[0].name;
        return null;
      }, stemLower)
      .catch(() => null);
  };

  if (fileInput) {
    const name = await checkInputFiles(fileInput);
    if (name) return { verified: true, via: `input.files:${name}` };
  }

  const allInputs = scope.locator("input[type='file']");
  const inputCount = await allInputs.count().catch(() => 0);
  for (let i = 0; i < inputCount; i++) {
    const name = await checkInputFiles(allInputs.nth(i));
    if (name) return { verified: true, via: `input.files:${name}` };
  }

  for (const sel of LEVER_RESUME_CONTAINER_SELECTORS) {
    const container = scope.locator(sel).first();
    if ((await container.count().catch(() => 0)) === 0) continue;
    if (!(await container.isVisible().catch(() => false))) continue;
    const text = ((await container.innerText().catch(() => "")) ?? "").toLowerCase();
    if (text.includes(stemLower) || /\b[\w.-]+\.pdf\b/i.test(text)) {
      return { verified: true, via: `lever:${sel}` };
    }
  }

  const esc = basename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const filenameLoc = scope.locator(`text=/${esc}/i`).first();
  if ((await filenameLoc.count().catch(() => 0)) > 0 && (await filenameLoc.isVisible().catch(() => false))) {
    return { verified: true, via: "filename_chip" };
  }

  // Workday and other ATS generic file upload chips (check for .pdf text anywhere in upload regions)
  const genericChips = scope.locator("[data-automation-id*='file'], [data-automation-id*='upload'], [class*='upload'], [class*='file']");
  const chipsCount = await genericChips.count().catch(() => 0);
  for (let i = 0; i < chipsCount; i++) {
    const el = genericChips.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const text = (await el.innerText().catch(() => "")).toLowerCase();
    const aria = ((await el.getAttribute("aria-label").catch(() => "")) ?? "").toLowerCase();
    if (
      text.includes(stemLower) || text.includes(".pdf") ||
      aria.includes(stemLower) || aria.includes(".pdf")
    ) {
      return { verified: true, via: "generic_file_chip" };
    }
  }

  // Do NOT treat generic "Success!" on the apply form as attachment proof.
  return { verified: false };
}

/** Detect browser-native and ATS inline validation errors after a failed submit. */
export async function detectValidationErrors(scope: Page | Locator): Promise<string[]> {
  const errors: string[] = [];

  const invalid = scope.locator(
    "input:invalid:not([type='hidden']), textarea:invalid, select:invalid"
  );
  const invN = await invalid.count().catch(() => 0);
  for (let i = 0; i < invN; i++) {
    const el = invalid.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const label = await el
      .evaluate((node) => {
        const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
        const id = node.getAttribute("id");
        if (id) {
          const lab = document.querySelector(`label[for="${id}"]`);
          if (lab) return clean(lab.textContent);
        }
        const c = node.closest("li.application-question, .application-question, .field");
        const l = c?.querySelector("label");
        return l ? clean(l.textContent) : clean(node.getAttribute("name"));
      })
      .catch(() => "invalid field");
    if (label && !errors.includes(label)) errors.push(label);
  }

  const alerts = scope.locator(
    "[role='alert'], .error, .field-error, .validation-error, .error-message, .invalid-feedback, [class*='text-red-'], .text-danger"
  );
  const alertN = await alerts.count().catch(() => 0);
  for (let i = 0; i < alertN; i++) {
    const t = (await alerts.nth(i).innerText().catch(() => "")).trim();
    if (t && t.length < 200 && !errors.includes(t)) errors.push(t);
  }

  return errors;
}

export interface RequiredFieldCheck {
  complete: boolean;
  missing: string[];
  unknown: string[];
}

function isPageGoneError(e: unknown): boolean {
  const msg = String(e);
  return msg.includes("has been closed") || msg.includes("Target crashed");
}

/** Scan question containers and native required attrs for unfilled required fields. */
export async function checkRequiredFieldsComplete(scope: Page | Locator): Promise<RequiredFieldCheck> {
  try {
    return await scanRequiredFields(scope);
  } catch (e) {
    if (isPageGoneError(e)) {
      return { complete: false, missing: ["browser_closed"], unknown: [] };
    }
    throw e;
  }
}

async function scanRequiredFields(scope: Page | Locator): Promise<RequiredFieldCheck> {
  const missing: string[] = [];
  const unknown: string[] = [];

  const questions = scope.locator(
    "li.application-question, .application-question, .application-field, fieldset"
  );
  const qn = await questions.count().catch(() => 0);
  for (let i = 0; i < qn; i++) {
    const q = questions.nth(i);
    if (!(await q.isVisible().catch(() => false))) continue;

    const labelText = await q
      .locator("label, .application-label, legend, h3")
      .first()
      .innerText()
      .catch(() => "");
    const clean = labelText.replace(/\s+/g, " ").trim();
    const isRequired = clean.includes("*") || (await q.locator("[required]").count()) > 0;
    if (!isRequired) continue;

    const select = q.locator("select").first();
    if ((await select.count()) > 0) {
      const curText = await select
        .evaluate((el) => {
          const s = el as HTMLSelectElement;
          return s.options[s.selectedIndex]?.text ?? "";
        })
        .catch(() => "");
      if (!curText.trim() || /^select/i.test(curText.trim())) {
        missing.push(clean || "select");
        if (!answerForLabel(clean, true)) unknown.push(clean);
      }
      continue;
    }

    if ((await q.locator("input[type='radio']").count()) > 0) {
      if ((await q.locator("input[type='radio']:checked").count()) === 0) {
        missing.push(clean || "radio");
        if (!answerForLabel(clean, true)) unknown.push(clean);
      }
      continue;
    }

    const input = q.locator("input:not([type='hidden']):not([type='file']), textarea").first();
    if ((await input.count()) > 0) {
      const val = (await input.inputValue().catch(() => "")) ?? "";
      if (!val.trim()) {
        missing.push(clean || "field");
        if (!answerForLabel(clean, true)) unknown.push(clean);
      }
    }
  }

  // Fallback: native required attributes (Greenhouse, Workday, etc.)
  const req = scope.locator(
    "input[required]:not([type='hidden']):not([type='file']), textarea[required], select[required]"
  );
  const rn = await req.count().catch(() => 0);
  for (let i = 0; i < rn; i++) {
    const el = req.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const type = (await el.getAttribute("type").catch(() => "")) ?? "";
    if (type === "checkbox" || type === "radio" || type === "file") continue;
    const val = (await el.inputValue().catch(() => "")) ?? "";
    if (val.trim()) continue;
    const id =
      (await el.getAttribute("name").catch(() => "")) ||
      (await el.getAttribute("aria-label").catch(() => "")) ||
      (await el.getAttribute("id").catch(() => "")) ||
      "field";
    if (!missing.includes(id)) missing.push(id);
  }

  // HTML5 :invalid fields and visible error hints
  const validationErrors = await detectValidationErrors(scope);
  for (const err of validationErrors) {
    if (!missing.includes(err)) missing.push(err);
  }

  // Labels marked .required with empty associated inputs
  const requiredLabels = scope.locator("label.required, .required label, .application-label.required");
  const rlN = await requiredLabels.count().catch(() => 0);
  for (let i = 0; i < rlN; i++) {
    const lab = requiredLabels.nth(i);
    const clean = (await lab.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (!clean.includes("*") && !clean.toLowerCase().includes("required")) continue;
    const forId = await lab.getAttribute("for").catch(() => null);
    if (forId) {
      const inp = scope.locator(`#${forId}`);
      const val = (await inp.inputValue().catch(() => "")) ?? "";
      if (!val.trim() && !missing.includes(clean)) {
        missing.push(clean);
        if (!answerForLabel(clean, true)) unknown.push(clean);
      }
    }
  }

  return { complete: missing.length === 0, missing, unknown };
}

/** @deprecated use checkRequiredFieldsComplete */
export async function missingRequiredFields(scope: Page | Locator): Promise<string[]> {
  return (await checkRequiredFieldsComplete(scope)).missing;
}
