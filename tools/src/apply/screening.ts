import fs from "node:fs";
import { parse as parseYaml } from "yaml";
import { ANSWERS_PATH, LEARNINGS_PATH } from "../paths.js";
import type { Page, Locator } from "playwright";

type ScreeningMap = Record<string, { answer?: string; answer_if_required?: string }>;
type AnswersFile = Record<
  string,
  { question?: string; answer?: string; answer_if_required?: string; requires_sponsorship?: boolean }
>;

export function loadScreeningAnswers(): ScreeningMap {
  if (!fs.existsSync(LEARNINGS_PATH)) return {};
  const data = parseYaml(fs.readFileSync(LEARNINGS_PATH, "utf8")) as {
    screening_questions?: ScreeningMap;
  };
  return data.screening_questions ?? {};
}

function loadAnswersFile(): AnswersFile {
  if (!fs.existsSync(ANSWERS_PATH)) return {};
  return parseYaml(fs.readFileSync(ANSWERS_PATH, "utf8")) as AnswersFile;
}

export function isProficiencyLabel(label: string): boolean {
  const q = label.toLowerCase();
  return (
    q.includes("proficiency") &&
    (q.includes("chinese") || q.includes("mandarin") || q.includes("english"))
  );
}

/** Map free-text or shorthand answers to Lever/Greenhouse proficiency select labels. */
export function mapProficiencyForSelect(answer: string, label = ""): string {
  const a = answer.toLowerCase().trim();
  const q = label.toLowerCase();
  if (/native|bilingual|mother tongue|first language/i.test(a)) return "Native or bilingual";
  if (/professional|advanced|fluent|business/i.test(a)) return "Professional";
  if (/conversational|basic|intermediate|working|elementary|limited/i.test(a)) return "Conversational";
  if (/^none$|^no$|^0$|no proficiency|no chinese|not applicable|n\/a/i.test(a)) return "None";
  if (q.includes("english") && !a) return "Professional";
  if ((q.includes("chinese") || q.includes("mandarin")) && !a) return "None";
  return answer;
}

/** Normalize answer for dropdown/radio choice fields. */
export function mapChoiceAnswer(answer: string, label: string): string {
  if (isProficiencyLabel(label)) return mapProficiencyForSelect(answer, label);
  const a = answer.trim();
  if (/^yes$/i.test(a)) return "Yes";
  if (/^no$/i.test(a)) return "No";
  return answer;
}

/** Strip AI-ish punctuation from screening text before paste into forms. */
export function humanizeScreeningAnswer(text: string): string {
  return text
    .replace(/\s*—\s*/g, ". ")
    .replace(/\s*--\s*/g, ", ")
    .replace(/\s+/g, " ")
    .replace(/(\.\s*){2,}/g, ". ")
    .trim();
}

function finalizeAnswer(raw: string | null): string | null {
  if (!raw) return null;
  return humanizeScreeningAnswer(raw);
}

/** Fuzzy match from learnings screening_questions + answers.yaml question text. */
export function resolveAnswerForQuestion(question: string, required = false): string | null {
  const map = loadScreeningAnswers();
  const fromLearnings = matchAnswer(question, map, required);
  if (fromLearnings) return finalizeAnswer(fromLearnings);

  const q = question.toLowerCase().trim();
  for (const [key, entry] of Object.entries(loadAnswersFile())) {
    const entryQ = (entry.question ?? "").toLowerCase();
    const keyLower = key.toLowerCase();
    const chineseKey =
      keyLower.includes("chinese") ||
      keyLower.includes("mandarin") ||
      keyLower.includes("proficiency");
    const chineseQ =
      q.includes("chinese") ||
      q.includes("mandarin") ||
      (q.includes("proficiency") && (q.includes("chinese") || q.includes("mandarin")));
    if (entryQ && (q.includes(entryQ) || entryQ.includes(q))) {
      const raw = required
        ? (entry.answer_if_required ?? entry.answer ?? null)
        : (entry.answer ?? entry.answer_if_required ?? null);
      return finalizeAnswer(raw);
    }
    if (chineseKey && chineseQ) {
      const raw = required
        ? (entry.answer_if_required ?? entry.answer ?? null)
        : (entry.answer ?? entry.answer_if_required ?? null);
      return finalizeAnswer(raw);
    }
    if (q.includes("sponsorship") && entry.requires_sponsorship) {
      return finalizeAnswer(required ? "Yes" : (entry.answer ?? "Yes"));
    }
  }
  return null;
}

export function matchAnswer(question: string, map: ScreeningMap, required = false): string | null {
  const q = question.toLowerCase().trim();
  for (const [key, val] of Object.entries(map)) {
    const k = key.toLowerCase();
    if (q.includes(k) || k.includes(q)) {
      const raw = required
        ? (val.answer_if_required ?? val.answer ?? null)
        : (val.answer ?? val.answer_if_required ?? null);
      return finalizeAnswer(raw);
    }
  }
  if (q.includes("sponsorship")) return finalizeAnswer(map["Do you require sponsorship?"]?.answer ?? null);
  if (
    q.includes("crypto") ||
    q.includes("blockchain") ||
    q.includes("web3") ||
    q.includes("digital asset") ||
    (q.includes("describe") && q.includes("experience"))
  ) {
    const entry =
      map["Do you have any crypto/blockchain experience?"] ??
      map["If Yes, please briefly describe your experience"];
    return finalizeAnswer(entry?.answer ?? entry?.answer_if_required ?? null);
  }
  if ((q.includes("authorized") || q.includes("legally")) && q.includes("singapore")) {
    return finalizeAnswer(map["Are you legally authorized to work in Singapore?"]?.answer ?? null);
  }
  if (q.includes("salary") || q.includes("compensation")) {
    return finalizeAnswer(map["What is your expected salary?"]?.answer_if_required ?? null);
  }
  if (q.includes("notice")) return finalizeAnswer(map["What is your notice period?"]?.answer ?? null);
  if (
    q.includes("chinese") ||
    q.includes("mandarin") ||
    (q.includes("proficiency") && (q.includes("chinese") || q.includes("mandarin")))
  ) {
    const entry =
      map["What is your level of proficiency in Chinese?"] ??
      map["proficiency in Chinese"] ??
      map["Chinese"] ??
      map["Mandarin"];
    const raw = required
      ? (entry?.answer_if_required ?? entry?.answer ?? null)
      : (entry?.answer ?? entry?.answer_if_required ?? null);
    return finalizeAnswer(raw);
  }
  return null;
}

/** "None"-style options are only equivalent for language-proficiency questions. */
function choiceCandidates(choice: string, answer: string, label: string): string[] {
  const base = [choice, answer];
  const lead = answer.match(/^(yes|no)\b/i)?.[1];
  if (lead) base.push(lead[0].toUpperCase() + lead.slice(1).toLowerCase());
  if (isProficiencyLabel(label) && /^none$/i.test(choice)) base.push("None", "No proficiency");
  return [...new Set(base)];
}

export async function fillScreeningFields(modal: Locator, page: Page): Promise<number> {
  const map = loadScreeningAnswers();
  let filled = 0;

  const labels = await modal.locator("label").all();
  for (const label of labels) {
    const text = (await label.innerText({ timeout: 2000 }).catch(() => "")).trim();
    if (!text) continue;
    const answer = resolveAnswerForQuestion(text);
    if (!answer) continue;
    const choiceAnswer = mapChoiceAnswer(answer, text);

    const forId = await label.getAttribute("for", { timeout: 2000 }).catch(() => null);
    if (forId) {
      const input = modal.locator(`#${forId}`);
      const tag = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
      if (tag === "select") {
        const opts = choiceCandidates(choiceAnswer, answer, text);
        for (const opt of opts) {
          const ok = await input.selectOption({ label: opt }, { timeout: 3000 }).catch(() => null);
          if (ok) break;
          await input.selectOption(opt, { timeout: 3000 }).catch(() => {});
        }
        filled++;
        continue;
      }
      if (tag === "input" || tag === "textarea") {
        await input.fill(answer, { timeout: 3000 }).catch(() => {});
        filled++;
        continue;
      }
    }

    const container = label.locator("xpath=ancestor::div[contains(@class,'fb-dash-form-element')][1]");
    const select = container.locator("select").first();
    if ((await select.count()) > 0) {
      const opts = choiceCandidates(choiceAnswer, answer, text);
      for (const opt of opts) {
        const ok = await select.selectOption({ label: opt }, { timeout: 3000 }).catch(() => null);
        if (ok) break;
        await select.selectOption(opt, { timeout: 3000 }).catch(() => {});
      }
      filled++;
      continue;
    }
    const radioNames = choiceCandidates(choiceAnswer, answer, text);
    let radioClicked = false;
    for (const cand of radioNames) {
      // Scope to this question's own group; a modal-wide lookup answers the wrong question.
      const radio = container.getByRole("radio", { name: cand, exact: true }).first();
      if ((await radio.count()) > 0) {
        await radio.click({ timeout: 3000 }).catch(() => {});
        filled++;
        radioClicked = true;
        break;
      }
    }
    if (radioClicked) continue;
  }

  const textareas = modal.locator("textarea");
  for (let i = 0; i < (await textareas.count()); i++) {
    const ta = textareas.nth(i);
    const ph = (await ta.getAttribute("placeholder").catch(() => "")) ?? "";
    const answer = resolveAnswerForQuestion(ph);
    if (answer && !(await ta.inputValue({ timeout: 1000 }).catch(() => ""))) {
      await ta.fill(answer, { timeout: 3000 }).catch(() => {});
      filled++;
    }
  }

  return filled;
}
