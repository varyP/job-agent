import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { LEARNINGS_PATH } from "../paths.js";

interface ScreeningEntry {
  answer?: string;
  answer_if_required?: string;
  answer_key?: string;
  source?: string;
  recorded_at?: string;
}

/**
 * Persist a resolved Q→A pair into learnings.yaml `screening_questions` so
 * future runs answer it without re-resolving (same store screening.ts reads).
 * Never overwrites an existing entry for the same question.
 */
export function recordScreeningAnswer(question: string, answer: string, source: string): void {
  const q = question.replace(/\s+/g, " ").trim();
  if (!q || !answer.trim()) return;

  const data: Record<string, unknown> = fs.existsSync(LEARNINGS_PATH)
    ? ((parseYaml(fs.readFileSync(LEARNINGS_PATH, "utf8")) as Record<string, unknown>) ?? {})
    : {};
  const questions = (data.screening_questions as Record<string, ScreeningEntry>) ?? {};
  if (questions[q]?.answer || questions[q]?.answer_if_required) return;

  questions[q] = {
    ...questions[q],
    answer,
    answer_key: "auto_resolved",
    source,
    recorded_at: new Date().toISOString(),
  };
  data.screening_questions = questions;
  fs.writeFileSync(LEARNINGS_PATH, stringifyYaml(data));
}
