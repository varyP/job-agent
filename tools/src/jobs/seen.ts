import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { JOBS_QUEUE } from "../paths.js";
import type { Preferences } from "../types.js";

/** Adverts read in full and rejected, so the daily search spends its page views on new ones. */
interface SeenFile {
  /** Fingerprint of the preferences that rejected them; a change makes them worth another look. */
  rules: string;
  /** Job id to the time it was rejected. */
  rejected: Record<string, string>;
}

const KEEP_DAYS = 45;
const seenPath = () => path.join(path.dirname(JOBS_QUEUE), "seen.json");

function rulesOf(p: Preferences): string {
  const rules = [p.titles, p.title_pattern, p.keywords, p.locations, p.required_jd_pattern, p.min_match_score, p.exclude_titles];
  return createHash("sha256").update(JSON.stringify(rules)).digest("hex").slice(0, 16);
}

export function loadRejected(prefs: Preferences, now: Date = new Date()): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(seenPath(), "utf8")) as SeenFile;
    if (raw.rules !== rulesOf(prefs)) return {};
    const oldest = now.getTime() - KEEP_DAYS * 86_400_000;
    return Object.fromEntries(Object.entries(raw.rejected ?? {}).filter(([, at]) => Date.parse(at) > oldest));
  } catch {
    return {};
  }
}

export function rememberRejected(prefs: Preferences, ids: string[], now: Date = new Date()): void {
  if (!ids.length) return;
  const rejected = loadRejected(prefs, now);
  for (const id of ids) rejected[id] = now.toISOString();
  fs.mkdirSync(path.dirname(seenPath()), { recursive: true });
  fs.writeFileSync(seenPath(), JSON.stringify({ rules: rulesOf(prefs), rejected } satisfies SeenFile, null, 2));
}
