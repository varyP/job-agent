import { activePerson, type PersonContext } from "../person/context.js";
import { loadPreferences } from "../jobs/score.js";
import { normalizeJd, sha256 } from "../llm/cache.js";
import { llmComplete } from "../llm/provider.js";
import { TailorSelectionSchema } from "../llm/requests.js";
import { keywordTailor } from "./keyword-tailor.js";
import type { JobEntry, Profile } from "../types.js";

const MIN_JD_CHARS_FOR_LLM = 600;
const KEYWORD_CONFIDENCE_THRESHOLD = 0.6;

function applySelectionById(
  profile: Profile,
  selection: { experience_bullet_ids: string[]; project_ids?: string[] }
): Profile {
  const cloned = structuredClone(profile);
  const allowedBullets = new Set(selection.experience_bullet_ids);
  for (let i = 0; i < cloned.experience.length; i++) {
    const exp = cloned.experience[i];
    const filtered = exp.bullets.filter((b, j) => {
      const id = typeof b === "string" ? `exp_${i}_${j}` : (b.id || `exp_${i}_${j}`);
      return allowedBullets.has(id);
    });
    if (filtered.length > 0) {
      exp.bullets = filtered;
    }
  }
  const projIds = selection.project_ids ?? [];
  if (cloned.projects && projIds.length > 0) {
    const allowedProj = new Set(projIds);
    const filteredProj = cloned.projects.filter((_, i) => allowedProj.has(`proj_${i}`));
    if (filteredProj.length > 0) cloned.projects = filteredProj;
  }
  return cloned;
}

export async function tailorProfileWithLLM(
  profile: Profile,
  job: JobEntry,
  person: PersonContext = activePerson()
): Promise<Profile> {
  let prefs;
  try {
    prefs = loadPreferences();
  } catch {
    prefs = undefined;
  }

  const deterministic = keywordTailor(profile, job, prefs);
  const jdText = (job.description ?? "").trim();

  // Script-first gate: short JDs or high-confidence keyword matches skip LLM calls.
  if (
    !person.manifest.llm.tasks.tailor_select ||
    jdText.length < MIN_JD_CHARS_FOR_LLM ||
    deterministic.confidence >= KEYWORD_CONFIDENCE_THRESHOLD
  ) {
    return deterministic.profile;
  }

  const expMap = profile.experience.map((exp, i) => ({
    company: exp.company,
    bullets: exp.bullets.map((b, j) => {
      const id = typeof b === "string" ? `exp_${i}_${j}` : (b.id || `exp_${i}_${j}`);
      const text = typeof b === "string" ? b : (b.text ?? "");
      return { id, text };
    }),
  }));
  const projMap =
    profile.projects?.map((p, i) => ({ id: `proj_${i}`, name: p.name, description: p.description })) ?? [];

  const bulletsHash = sha256(JSON.stringify({ expMap, projMap }));
  const cacheKey = sha256(`v1|${bulletsHash}|${normalizeJd(jdText)}`);

  const prompt = [
    "You are an ATS resume selector. Select the most relevant bullet IDs and project IDs for the job description.",
    "You MUST NOT rewrite text. Return ONLY valid JSON matching {\"experience_bullet_ids\": string[], \"project_ids\": string[]}.",
    "",
    "--- JOB DESCRIPTION ---",
    jdText.slice(0, 6000),
    "",
    "--- CANDIDATE EXPERIENCE ---",
    JSON.stringify(expMap),
    "",
    "--- CANDIDATE PROJECTS ---",
    JSON.stringify(projMap),
  ].join("\n");

  const res = await llmComplete(person, {
    task: "tailor_select",
    cacheKey,
    prompt,
    schema: TailorSelectionSchema,
    maxOutputTokens: 600,
    context: { job_id: job.id, company: job.company, title: job.title },
  });

  if (res.status === "ok") {
    return applySelectionById(profile, res.value);
  }
  return deterministic.profile;
}
