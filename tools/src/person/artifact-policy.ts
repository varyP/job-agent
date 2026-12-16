import fs from "node:fs";
import { parse as parseYaml } from "yaml";
import { listPeople, loadPerson, type PersonContext } from "./context.js";
import type { Profile } from "../types.js";

function uniq(values: (string | undefined | null)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const s = typeof v === "string" ? v.trim() : "";
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function loadProfileRaw(profilePath: string): Profile | null {
  if (!fs.existsSync(profilePath)) return null;
  try {
    return parseYaml(fs.readFileSync(profilePath, "utf8")) as Profile;
  } catch {
    return null;
  }
}

/** Extract identifying strings for cross-person leakage detection. */
export function identityStrings(profile: Profile | null, expectedName?: string): string[] {
  if (!profile && !expectedName) return [];
  const name = profile?.personal?.name ?? expectedName ?? "";
  const email = profile?.personal?.email ?? "";
  const emailLocal = email.includes("@") ? email.split("@")[0] : "";
  const compactName = name ? name.toLowerCase().replace(/\s+/g, "") : "";
  const dotName = name ? name.toLowerCase().replace(/\s+/g, ".") : "";
  return uniq([name, expectedName, email, emailLocal, compactName, dotName]);
}

export function artifactPolicy(person: PersonContext): { forbidden: string[]; required: string[] } {
  const prof = loadProfileRaw(person.paths.profile);
  const required = uniq([
    prof?.personal?.name ?? person.expectedName,
    prof?.personal?.email,
    prof?.personal?.phone,
    ...(person.manifest.artifact_policy?.required_strings ?? []),
  ]);

  const requiredSet = new Set(required);
  const others = listPeople(person.paths.repoRoot)
    .filter((o) => o.id !== person.id)
    .flatMap((o) => {
      try {
        const other = loadPerson(o.id, person.paths.repoRoot);
        return identityStrings(loadProfileRaw(other.paths.profile), other.expectedName);
      } catch {
        return o.expectedName ? [o.expectedName] : [];
      }
    });

  const forbidden = uniq([
    ...others,
    ...(person.manifest.artifact_policy?.forbidden_strings ?? []),
  ]).filter((s) => !requiredSet.has(s));

  return { forbidden, required };
}
