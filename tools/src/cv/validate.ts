import fs from "node:fs";
import { activePerson } from "../person/context.js";
import { loadProfile, hasUnresolvedClaims } from "../profile.js";
import { loadPreferences } from "../jobs/score.js";
import { skillTermsProblem } from "./ats-score.js";
import { auditDefaultOutputs } from "./audit-artifact.js";
import { profileToAtsText } from "./generate.js";
import { BASE_CV_TXT, MAIN_TEX } from "../paths.js";

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export function validateProfile(strict = false): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  try {
    const profile = loadProfile();
    if (!profile.personal.email.includes("@")) errors.push("Invalid email");
    if (!profile.personal.phone.startsWith("+")) warnings.push("Phone should include country code");

    const unresolved = hasUnresolvedClaims(profile);
    if (unresolved.length > 0) {
      const msg = `Unresolved claims (needs_user): ${unresolved.join("; ")}`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }

    const problem = skillTermsProblem(loadPreferences(), profileToAtsText(profile));
    if (problem) warnings.push(problem);

    if (profile.projects?.some((p) => p.note)) {
      warnings.push("Projects have known PDF inconsistencies — verify before live apply");
    }
  } catch (e) {
    errors.push(String(e));
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function validateArtifacts(): ValidationResult {
  const audit = auditDefaultOutputs();
  return {
    ok: audit.ok,
    errors: audit.errors,
    warnings: [],
  };
}

export function validateAll(strict = false): ValidationResult {
  const p = validateProfile(strict);
  const person = activePerson();
  let a: ValidationResult = { ok: true, errors: [], warnings: [] };
  if (fs.existsSync(BASE_CV_TXT) && fs.readFileSync(BASE_CV_TXT, "utf8").includes(person.expectedName)) {
    a = validateArtifacts();
  }
  return {
    ok: p.ok && a.ok,
    errors: [...p.errors, ...a.errors],
    warnings: [...p.warnings, ...a.warnings],
  };
}

export function printValidation(result: ValidationResult): void {
  for (const w of result.warnings) console.warn(`WARN: ${w}`);
  for (const e of result.errors) console.error(`ERROR: ${e}`);
  if (result.ok) console.log("Validation passed");
  else console.error("Validation failed");
}

export function assertValidForPipeline(strict: boolean): void {
  const person = activePerson();
  const genExists =
    fs.existsSync(BASE_CV_TXT) && (!person.paths.mainTex || fs.existsSync(MAIN_TEX));
  const result = validateProfile(strict);
  if (strict && !result.ok) {
    throw new Error(result.errors.join("\n"));
  }
  if (genExists) {
    const art = validateArtifacts();
    if (!art.ok) throw new Error(art.errors.join("\n"));
  }
}
