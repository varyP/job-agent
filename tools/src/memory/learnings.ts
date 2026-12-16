import fs from "node:fs";
import { parse as parseYaml } from "yaml";
import { LEARNINGS_PATH } from "../paths.js";

export function loadLearnings(): {
  apply_outcomes: { duplicate_key?: string; job_id?: string; result?: string }[];
} {
  if (!fs.existsSync(LEARNINGS_PATH)) return { apply_outcomes: [] };
  return parseYaml(fs.readFileSync(LEARNINGS_PATH, "utf8")) as ReturnType<typeof loadLearnings>;
}

export function wasAlreadyApplied(duplicateKey: string): boolean {
  const data = loadLearnings();
  return data.apply_outcomes.some(
    (o) =>
      o.duplicate_key === duplicateKey &&
      (o.result === "submitted" || o.result === "submitted_stub")
  );
}
