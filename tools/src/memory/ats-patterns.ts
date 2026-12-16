import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { LEARNINGS_PATH } from "../paths.js";

/**
 * Repeatable, per-platform apply knowledge so handlers try known-good selectors
 * first before falling back to discovery. Stored under an `ats_patterns`
 * section in learnings.yaml, keyed by platform
 * (workday/greenhouse/lever/generic/linkedin_easy_apply). NEVER store secrets.
 */
export interface AtsSuccessSignals {
  url_patterns?: string[];
  body_patterns?: string[];
  selectors?: string[];
  last_matched?: string;
}

export interface AtsPattern {
  redirect_host?: string;
  resume_upload_selector?: string;
  field_mappings?: Record<string, string>;
  submit_strategy?: string;
  next_button_selector?: string;
  multi_page?: boolean;
  blockers_seen?: string[];
  success_signals?: AtsSuccessSignals;
  last_updated?: string;
}

function loadRaw(): Record<string, unknown> {
  if (!fs.existsSync(LEARNINGS_PATH)) return {};
  return (parseYaml(fs.readFileSync(LEARNINGS_PATH, "utf8")) as Record<string, unknown>) ?? {};
}

export function loadAtsPatterns(): Record<string, AtsPattern> {
  const data = loadRaw();
  return (data.ats_patterns as Record<string, AtsPattern>) ?? {};
}

export function loadAtsPattern(platform: string): AtsPattern | undefined {
  return loadAtsPatterns()[platform];
}

/** Merge a pattern fragment for `platform` (unions blockers, merges mappings). */
export function recordAtsPattern(platform: string, patch: AtsPattern): void {
  const data = loadRaw();
  const patterns = (data.ats_patterns as Record<string, AtsPattern>) ?? {};
  const existing: AtsPattern = patterns[platform] ?? {};
  const merged: AtsPattern = { ...existing, ...patch };

  if (existing.field_mappings || patch.field_mappings) {
    merged.field_mappings = { ...(existing.field_mappings ?? {}), ...(patch.field_mappings ?? {}) };
  }
  if (existing.blockers_seen || patch.blockers_seen) {
    merged.blockers_seen = Array.from(
      new Set([...(existing.blockers_seen ?? []), ...(patch.blockers_seen ?? [])])
    );
  }
  merged.last_updated = new Date().toISOString();

  patterns[platform] = merged;
  data.ats_patterns = patterns;
  fs.writeFileSync(LEARNINGS_PATH, stringifyYaml(data));
}
