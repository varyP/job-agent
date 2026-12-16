import { activePerson } from "../../person/context.js";
import { loadProfile } from "../../profile.js";
import { humanizeScreeningAnswer, resolveAnswerForQuestion } from "../screening.js";
import { recordScreeningAnswer } from "../../memory/screening-memory.js";
import { normalizeQuestion, sha256 } from "../../llm/cache.js";
import { llmComplete } from "../../llm/provider.js";
import { ScreeningAnswerSchema } from "../../llm/requests.js";
import type { Profile } from "../../types.js";

/**
 * Last-chance resolution for unknown required fields before the run pauses.
 * Every answer must be grounded in cv/profile.yaml or screening memory —
 * no invented claims. Sensitive/human-declaration topics never reach the LLM.
 */

export interface ResolvedField {
  question: string;
  answer: string;
  source: string;
}

export interface UnknownBatchResult {
  resolved: ResolvedField[];
  deferredRequestIds: string[];
}

export const HUMAN_ONLY_QUESTION_RE =
  /\b(gender|race|ethnic\w*|veteran|disabilit\w*|pronoun\w*|religion|orientation|visa\w*|sponsor\w*|salary|compensation|pay|notice\s*period|relocat\w*|citizen\w*|passport|national\w*|work\s*authori[sz]\w*|legally\s*authori[sz]\w*|authori[sz]ed\s+to\s+work|right\s*to\s*work|convict\w*|criminal|background\s*check)\b/i;

const GROUNDING_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "have", "i",
  "in", "is", "it", "my", "of", "on", "or", "the", "to", "with",
]);

function earliestExperienceStart(profile: Profile): Date | null {
  let earliest: Date | null = null;
  for (const exp of profile.experience) {
    const start = exp.dates?.start;
    if (!start) continue;
    const iso = /^\d{4}-\d{2}$/.test(start) ? `${start}-01` : start;
    const d = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) continue;
    if (!earliest || d < earliest) earliest = d;
  }
  return earliest;
}

function totalExperienceYears(profile: Profile): number | null {
  const start = earliestExperienceStart(profile);
  if (!start) return null;
  const years = (Date.now() - start.getTime()) / (365.25 * 24 * 3600 * 1000);
  return years > 0 ? Math.floor(years) : null;
}

function currentRole(profile: Profile): { company: string; title: string } | null {
  const cur = profile.experience.find((e) => e.dates?.current) ?? profile.experience[0];
  return cur ? { company: cur.company, title: cur.title } : null;
}

/** Resolve an own-property dot/bracket path against profile (blocks prototype keys). */
export function resolveProfilePath(profile: Profile, rawPath: string): unknown {
  const normalized = rawPath.trim().replace(/^profile\./, "");
  if (!normalized) return undefined;
  const parts = normalized
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);
  let cur: unknown = profile;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    if (part === "__proto__" || part === "constructor" || part === "prototype") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.hasOwn(cur, part)) return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}

/** Verify that a dot/bracket path exists in profile as an own non-empty property. */
export function hasProfilePath(profile: Profile, rawPath: string): boolean {
  const val = resolveProfilePath(profile, rawPath);
  return val !== undefined && val !== null && val !== "";
}

/**
 * Check that every cited `grounded_in` path exists AND that every non-stopword
 * content token in the answer is backed by the cited profile values (or the full
 * answer matches a cited string verbatim). Prevents one-word coincidence leaks.
 */
export function isAnswerGroundedInProfile(
  profile: Profile,
  answer: string,
  groundedIn: string[]
): boolean {
  if (groundedIn.length === 0) return false;
  const values: unknown[] = [];
  for (const p of groundedIn) {
    const val = resolveProfilePath(profile, p);
    if (val === undefined || val === null || val === "") return false;
    values.push(val);
  }
  const citedText = JSON.stringify(values).toLowerCase();
  const answerLower = answer.toLowerCase().trim();
  if (!answerLower) return false;
  if (citedText.includes(answerLower)) return true;

  const contentTokens = answerLower
    .replace(/[^a-z0-9+.#/\s-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !GROUNDING_STOPWORDS.has(t));
  if (contentTokens.length === 0) return false;

  return contentTokens.every((t) => citedText.includes(t));
}

async function llmResolveFromProfile(
  question: string,
  profile: Profile
): Promise<{ field?: ResolvedField; deferredRequestId?: string }> {
  let person;
  try {
    person = activePerson();
  } catch {
    return {};
  }
  if (!person.manifest.llm.tasks.screening_answer) return {};

  const compactProfile = {
    personal: profile.personal,
    summary: profile.summary,
    skills: profile.skills ?? [],
    experience: profile.experience.map((e) => ({
      company: e.company,
      title: e.title,
      dates: e.dates,
      location: e.location,
    })),
    education: profile.education ?? [],
    certifications: profile.certifications ?? [],
  };

  const profileHash = sha256(JSON.stringify(compactProfile));
  const cacheKey = sha256(`v1|${normalizeQuestion(question)}|${profileHash}`);

  const prompt = [
    "Answer the job application screening question strictly from the candidate profile below.",
    "Never invent employers, years, visas, salary, or facts not present in the profile.",
    "Return ONLY valid JSON: {\"answer\": string, \"grounded_in\": string[]} where each grounded_in item is a path like \"personal.location\" or \"experience[0].company\".",
    "",
    `Question: ${question}`,
    `Profile: ${JSON.stringify(compactProfile)}`,
  ].join("\n");

  const res = await llmComplete(person, {
    task: "screening_answer",
    cacheKey,
    prompt,
    schema: ScreeningAnswerSchema,
    maxOutputTokens: 250,
    context: { question },
  });

  if (res.status === "deferred") {
    return { deferredRequestId: res.requestId };
  }
  if (res.status !== "ok") {
    return {};
  }
  if (!isAnswerGroundedInProfile(profile, res.value.answer, res.value.grounded_in)) {
    return {};
  }
  return {
    field: {
      question,
      answer: humanizeScreeningAnswer(res.value.answer),
      source: `llm:${res.source}`,
    },
  };
}

export async function resolveUnknownRequiredField(
  question: string
): Promise<{ field: ResolvedField | null; deferredRequestId?: string }> {
  const cleaned = question.replace(/\s+/g, " ").trim();
  if (!cleaned) return { field: null };
  const q = cleaned.toLowerCase();

  const fromMemory = resolveAnswerForQuestion(cleaned, true);
  if (fromMemory) return { field: { question: cleaned, answer: fromMemory, source: "memory" } };

  // Demographic / EEO / visa / salary / notice / work-auth questions must come from memory or user.
  if (HUMAN_ONLY_QUESTION_RE.test(q)) {
    return { field: null };
  }

  let profile: Profile;
  try {
    profile = loadProfile();
  } catch {
    return { field: null };
  }

  const done = (answer: string, source: string): { field: ResolvedField } => ({
    field: {
      question: cleaned,
      answer: humanizeScreeningAnswer(answer),
      source,
    },
  });

  if (/(how many )?years? of (work |relevant |professional |total )*(experience|exp)\b|years of qa|years in (qa|testing)/.test(q)) {
    const years = totalExperienceYears(profile);
    if (years != null) return done(String(years), "profile:experience_dates");
  }
  if (/current (employer|company|organisation|organization)\b/.test(q)) {
    const role = currentRole(profile);
    if (role) return done(role.company, "profile:experience");
  }
  if (/current (job )?(title|role|position)\b/.test(q)) {
    const role = currentRole(profile);
    if (role) return done(role.title, "profile:experience");
  }
  if (/(highest|level of) (education|degree|qualification)|highest qualification/.test(q)) {
    const edu = profile.education?.[0];
    if (edu) return done(edu.degree, "profile:education");
  }
  if (/(university|college|school|institution) (you )?(attended|graduated)/.test(q)) {
    const edu = profile.education?.[0];
    if (edu) return done(edu.institution, "profile:education");
  }
  if (/\blinkedin\b/.test(q)) {
    const link = profile.personal.links?.linkedin;
    if (link) return done(link, "profile:links");
  }
  if (/where (are you|do you) (based|located|living|live)|country of residence/.test(q)) {
    return done(profile.personal.location, "profile:personal");
  }

  const llm = await llmResolveFromProfile(cleaned, profile);
  return { field: llm.field ?? null, deferredRequestId: llm.deferredRequestId };
}

/**
 * Resolve a batch of unknown required labels and persist grounded answers to
 * screening memory so the next fill pass (and future runs) picks them up.
 */
export async function resolveAndPersistUnknownFields(
  unknownLabels: string[]
): Promise<UnknownBatchResult> {
  const resolved: ResolvedField[] = [];
  const deferredRequestIds: string[] = [];
  for (const label of unknownLabels) {
    const { field, deferredRequestId } = await resolveUnknownRequiredField(label);
    if (deferredRequestId) {
      deferredRequestIds.push(deferredRequestId);
      continue;
    }
    if (!field) continue;
    recordScreeningAnswer(field.question, field.answer, field.source);
    resolved.push(field);
  }
  return { resolved, deferredRequestIds };
}
