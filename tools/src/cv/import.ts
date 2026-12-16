import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import pdf from "pdf-parse";
import { activePerson } from "../person/context.js";
import { PROFILE_PATH, SOURCE_PDF } from "../paths.js";
import { assertProfileLock } from "../profile.js";
import type { Profile } from "../types.js";

export async function importFromPdf(pdfPath: string = SOURCE_PDF): Promise<Profile> {
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    throw new Error(`PDF not found: ${pdfPath || "(none configured)"}`);
  }
  if (fs.existsSync(PROFILE_PATH)) {
    console.log("profile.yaml already exists — skipping import (delete to re-import)");
    return parseYaml(fs.readFileSync(PROFILE_PATH, "utf8")) as Profile;
  }
  const person = activePerson();
  const buffer = fs.readFileSync(pdfPath);
  const data = await pdf(buffer);
  const text = data.text;
  if (!text.includes(person.expectedName)) {
    throw new Error(`PDF does not contain ${person.expectedName} — wrong file?`);
  }
  throw new Error(
    `PDF import requires manual profile.yaml. Edit ${PROFILE_PATH}`
  );
}

export function ensureProfileExists(): Profile {
  const person = activePerson();
  if (!fs.existsSync(PROFILE_PATH)) {
    throw new Error(`Missing ${PROFILE_PATH} — run cv-agent --person ${person.id} import or edit profile.yaml`);
  }
  const profile = parseYaml(fs.readFileSync(PROFILE_PATH, "utf8")) as Profile;
  assertProfileLock(profile, person);
  return profile;
}

export function writeProfile(profile: Profile): void {
  fs.writeFileSync(PROFILE_PATH, stringifyYaml(profile));
}
