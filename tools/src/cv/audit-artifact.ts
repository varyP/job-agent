import fs from "node:fs";
import crypto from "node:crypto";
import { activePerson, type PersonContext } from "../person/context.js";
import { artifactPolicy } from "../person/artifact-policy.js";
import { BASE_CV_TXT, MAIN_TEX } from "../paths.js";

export interface AuditResult {
  ok: boolean;
  errors: string[];
  sha256: string;
}

export function auditTextArtifact(
  content: string,
  label: string,
  person: PersonContext = activePerson()
): AuditResult {
  const { forbidden: forbiddenStrings, required: requiredStrings } = artifactPolicy(person);
  const errors: string[] = [];
  for (const forbidden of forbiddenStrings) {
    if (content.includes(forbidden)) {
      errors.push(`${label}: forbidden string "${forbidden}" found`);
    }
  }
  for (const required of requiredStrings) {
    if (!content.includes(required)) {
      errors.push(`${label}: missing required "${required}"`);
    }
  }
  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  return { ok: errors.length === 0, errors, sha256 };
}

export function auditArtifactFiles(
  paths: string[],
  person: PersonContext = activePerson()
): AuditResult {
  const combined: string[] = [];
  for (const p of paths) {
    if (!fs.existsSync(p)) {
      return { ok: false, errors: [`Missing artifact: ${p}`], sha256: "" };
    }
    combined.push(fs.readFileSync(p, "utf8"));
  }
  return auditTextArtifact(combined.join("\n"), paths.join(", "), person);
}

export function auditDefaultOutputs(person: PersonContext = activePerson()): AuditResult {
  const baseTxt = person.paths.baseCvTxt || BASE_CV_TXT;
  const mainTex = person.paths.mainTex ?? (MAIN_TEX || undefined);
  const candidates = [baseTxt, ...(mainTex ? [mainTex] : [])];
  const paths = candidates.filter((p) => p && fs.existsSync(p));
  if (paths.length === 0) {
    return {
      ok: false,
      errors: [`No generated artifacts found — run cv-agent --person ${person.id} generate first`],
      sha256: "",
    };
  }
  return auditArtifactFiles(paths, person);
}
