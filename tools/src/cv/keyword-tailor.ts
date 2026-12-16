import type { JobEntry, Preferences, Profile } from "../types.js";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have", "in", "is",
  "it", "its", "of", "on", "or", "our", "that", "the", "their", "this", "to", "we", "will",
  "with", "you", "your", "all", "can", "into", "more", "other", "such", "than", "they", "who",
  "work", "working", "years", "experience", "team", "teams", "role", "ability", "strong",
]);

export function extractJdTerms(description: string, extraKeywords: string[] = []): Set<string> {
  const clean = description.toLowerCase().replace(/[^a-z0-9+.#/\s-]/g, " ");
  const words = clean
    .split(/\s+/)
    .map((w) => w.replace(/^[-.]+|[-.]+$/g, ""))
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));

  const terms = new Set<string>(words);
  for (let i = 0; i < words.length - 1; i++) {
    terms.add(`${words[i]} ${words[i + 1]}`);
  }
  for (const kw of extraKeywords) {
    const k = kw.toLowerCase().trim();
    if (k) terms.add(k);
  }
  return terms;
}

function bulletOverlapScore(text: string, terms: Set<string>, matchedKeywords: Set<string>): number {
  const lower = text.toLowerCase();
  let hits = 0;
  for (const k of matchedKeywords) {
    if (lower.includes(k)) hits += 2;
  }
  for (const t of terms) {
    if (t.includes(" ")) {
      if (lower.includes(t)) hits += 2;
    } else if (lower.includes(t)) {
      hits += 1;
    }
  }
  return hits;
}

export interface KeywordTailorResult {
  profile: Profile;
  confidence: number;
  selectedBulletIds: string[];
  selectedProjectIds: string[];
}

/**
 * Deterministic script-first CV tailoring. Scores bullets by JD token/bigram +
 * keyword overlap, keeps max(3, ceil(0.7 * n)) bullets per role (all bullets
 * when n <= 4 for the current role) in their original order, and never
 * rewrites text.
 */
export function keywordTailor(
  profile: Profile,
  job: JobEntry,
  prefs?: Pick<Preferences, "keywords">
): KeywordTailorResult {
  const jdText = `${job.title} ${job.description ?? ""}`.trim();
  const terms = extractJdTerms(jdText, [...(job.keywords_matched ?? []), ...(prefs?.keywords ?? [])]);
  const matchedKeywords = new Set((job.keywords_matched ?? []).map((k) => k.toLowerCase()));

  const cloned = structuredClone(profile);
  const selectedBulletIds: string[] = [];
  let strongHits = 0;
  let totalSelected = 0;

  for (let i = 0; i < cloned.experience.length; i++) {
    const exp = cloned.experience[i];
    const bullets = exp.bullets ?? [];
    if (bullets.length === 0) continue;

    const scored = bullets.map((b, j) => {
      const id = typeof b === "string" ? `exp_${i}_${j}` : (b.id || `exp_${i}_${j}`);
      const text = typeof b === "string" ? b : (b.text ?? "");
      const score = bulletOverlapScore(text, terms, matchedKeywords);
      return { b, j, id, score };
    });

    const isCurrent = !!exp.dates?.current || i === 0;
    const keepCount =
      isCurrent && bullets.length <= 4
        ? bullets.length
        : Math.min(bullets.length, Math.max(3, Math.ceil(0.7 * bullets.length)));

    const topIndices = new Set(
      [...scored]
        .sort((a, b) => b.score - a.score || a.j - b.j)
        .slice(0, keepCount)
        .map((s) => s.j)
    );

    // Keep original order — never reorder or rewrite bullet text.
    exp.bullets = bullets.filter((_, j) => topIndices.has(j));
    for (const s of scored) {
      if (topIndices.has(s.j)) {
        selectedBulletIds.push(s.id);
        totalSelected++;
        if (s.score >= 2) strongHits++;
      }
    }
  }

  const selectedProjectIds: string[] = [];
  if (cloned.projects?.length) {
    const kept = cloned.projects.filter((p, i) => {
      const text = `${p.name} ${p.description ?? ""} ${p.outcome ?? ""}`;
      const score = bulletOverlapScore(text, terms, matchedKeywords);
      if (score > 0) {
        selectedProjectIds.push(`proj_${i}`);
        return true;
      }
      return false;
    });
    if (kept.length > 0) {
      cloned.projects = kept;
    } else {
      cloned.projects.forEach((_, i) => selectedProjectIds.push(`proj_${i}`));
    }
  }

  const confidence = totalSelected === 0 ? 1 : Math.round((strongHits / totalSelected) * 100) / 100;
  return { profile: cloned, confidence, selectedBulletIds, selectedProjectIds };
}
