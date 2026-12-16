import fs from "node:fs";
import { parse as parseYaml } from "yaml";
import { activePerson, type PersonContext } from "./person/context.js";
import { PROFILE_PATH } from "./paths.js";
import type { Profile } from "./types.js";

export function loadProfile(customPath?: string): Profile {
  const file = customPath ?? PROFILE_PATH;
  const raw = parseYaml(fs.readFileSync(file, "utf8")) as Profile;
  if (!customPath) {
    assertProfileLock(raw);
  }
  return raw;
}

export function assertProfileLock(profile: Profile, person: PersonContext = activePerson()): void {
  if (profile.agent_id !== person.id) {
    throw new Error(`Profile agent_id must be ${person.id}, got ${profile.agent_id}`);
  }
  if (profile.personal.name !== person.expectedName) {
    throw new Error(`Profile lock failed: expected ${person.expectedName}, got ${profile.personal.name}`);
  }
}

export function bulletText(b: string | { text?: string }): string {
  return typeof b === "string" ? b : (b.text ?? "");
}

export function bulletClaimStatus(b: string | { claim_status?: string }): string | undefined {
  return typeof b === "string" ? "verified" : b.claim_status;
}

export function filterVerifiedBullets(bullets: Profile["experience"][0]["bullets"]): string[] {
  return bullets
    .filter((b) => {
      const status = bulletClaimStatus(b);
      return status === "verified" || status === "softened" || status === undefined;
    })
    .map(bulletText);
}

export function filterVerifiedProjects(projects: Profile["projects"] = []): Profile["projects"] {
  return projects.filter((p) => p.claim_status === "verified" || p.claim_status === "softened" || !p.claim_status);
}

export function hasUnresolvedClaims(profile: Profile): string[] {
  const issues: string[] = [];
  for (const exp of profile.experience) {
    for (const b of exp.bullets) {
      if (typeof b !== "string" && b.claim_status === "needs_user") {
        issues.push(`${exp.company}: ${b.id ?? b.text}`);
      }
    }
  }
  for (const p of profile.projects ?? []) {
    if (p.claim_status === "needs_user") {
      issues.push(`project: ${p.name}`);
    }
  }
  return issues;
}
