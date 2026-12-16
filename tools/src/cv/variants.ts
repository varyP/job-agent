import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { JobEntry, Profile } from "../types.js";

export interface CvVariant {
  id: string;
  match_title?: string;
  match_jd?: string;
  summary: string;
  lead_skills?: string[];
}

export function loadCvVariants(profilePath: string): CvVariant[] {
  const file = path.join(path.dirname(profilePath), "variants.yaml");
  if (!fs.existsSync(file)) return [];
  const raw = parseYaml(fs.readFileSync(file, "utf8")) as { variants?: CvVariant[] } | null;
  return raw?.variants ?? [];
}

export function selectCvVariant(variants: CvVariant[], job: Pick<JobEntry, "title" | "description">): CvVariant | null {
  const jd = `${job.title} ${job.description ?? ""}`;
  return (
    variants.find(
      (v) =>
        (!!v.match_title && new RegExp(v.match_title, "i").test(job.title)) ||
        (!!v.match_jd && new RegExp(v.match_jd, "i").test(jd))
    ) ?? null
  );
}

/**
 * Apply a variant: swap in its reviewed summary and reorder skills so the ones
 * the role asks for come first. Never adds a skill the profile does not list.
 */
export function applyCvVariant(profile: Profile, variant: CvVariant | null): Profile {
  if (!variant) return profile;
  const cloned = structuredClone(profile);
  cloned.summary = variant.summary;
  const lead = (variant.lead_skills ?? []).map((s) => s.toLowerCase());
  const rank = (s: string): number => {
    const i = lead.indexOf(s.toLowerCase());
    return i === -1 ? lead.length : i;
  };
  const best = (items: string[]): number => Math.min(...items.map(rank));
  cloned.skills = (cloned.skills ?? [])
    .map((s) => ({ ...s, items: [...s.items].sort((a, b) => rank(a) - rank(b)) }))
    .sort((a, b) => best(a.items) - best(b.items));
  return cloned;
}
