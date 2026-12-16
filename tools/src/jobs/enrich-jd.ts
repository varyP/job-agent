import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadQueue, saveQueue } from "../cv/tailor.js";
import { envFlag, isEnvEnabled } from "../person/env.js";
import { LINKEDIN_STORAGE_STATE, PYTHON_DIR } from "../paths.js";
import type { JobEntry } from "../types.js";

const FETCH_SCRIPT = path.join(PYTHON_DIR, "scrapling_jd_fetch.py");
const EXIT_NO_SCRAPLING = 3;
const LINKEDIN_JD_RE = /linkedin\.com\/jobs\/view\//;

export interface JdResult {
  description: string;
  ok: boolean;
  gated?: boolean;
  error?: string;
}

export type JdResults = Record<string, JdResult>;

export interface EnrichOptions {
  /** Per-page fetch timeout in ms (default 30000). */
  timeoutMs?: number;
  /** Cap how many jobs to enrich in one run. */
  limit?: number;
  /**
   * Playwright fallback for auth-gated JDs. Requires an open page. MUST NOT run
   * while the persistent profile is locked by another worker. Pass a page only
   * when you own the browser session.
   */
  page?: import("playwright").Page;
  /** Override cookies file (defaults to the exported LinkedIn storageState). */
  cookiesPath?: string;
}

export interface EnrichSummary {
  attempted: number;
  updated: number;
  gated: number;
  skipped?: string;
}

/** Pipeline opt-in flag. Default OFF — existing behavior is unchanged. */
export function isEnrichEnabled(): boolean {
  return isEnvEnabled("SCRAPLING_ENRICH");
}

/** Whether the Playwright gated-JD fallback is allowed (still needs a page). */
export function isPwFallbackEnabled(): boolean {
  return isEnvEnabled("ENRICH_PW_FALLBACK");
}

function resolvePython(): string {
  const custom = envFlag("PYTHON");
  if (custom) return custom;
  const venv = path.join(PYTHON_DIR, ".venv", "bin", "python");
  if (fs.existsSync(venv)) return venv;
  return "python3";
}

/**
 * Jobs that still carry a thin/stub description and point at a real LinkedIn
 * job page. The search scraper currently stores `"<title> at <company>"`.
 */
export function jobsNeedingEnrichment(jobs: JobEntry[]): JobEntry[] {
  return jobs.filter((j) => {
    if (!j.url || !LINKEDIN_JD_RE.test(j.url)) return false;
    const desc = (j.description ?? "").trim();
    const stub = `${j.title} at ${j.company}`.trim();
    return desc.length < 120 || desc === stub;
  });
}

/** Convert a Playwright storageState object (or raw cookie list) to cookies. */
export function storageStateToCookies(state: unknown): Array<Record<string, unknown>> {
  if (!state) return [];
  const raw = Array.isArray(state)
    ? state
    : ((state as { cookies?: unknown[] }).cookies ?? []);
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (c): c is Record<string, unknown> =>
      !!c && typeof c === "object" && "name" in c && "value" in c
  );
}

/**
 * Materialize a cookies file the python fetcher can read. Reads the saved
 * storageState (read-only) — it NEVER opens the locked persistent profile.
 * Returns the path, or null when no cookies are available.
 */
function prepareCookiesFile(cookiesPath?: string): string | null {
  const src = cookiesPath ?? LINKEDIN_STORAGE_STATE;
  if (!fs.existsSync(src)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(src, "utf8"));
    const cookies = storageStateToCookies(state);
    if (cookies.length === 0) return null;
    const tmp = path.join(os.tmpdir(), `cv-agent-cookies-${process.pid}.json`);
    fs.writeFileSync(tmp, JSON.stringify({ cookies }));
    return tmp;
  } catch {
    return null;
  }
}

/** Apply fetch results onto the queue entries (pure). Returns counts. */
export function applyEnrichmentResults(
  jobs: JobEntry[],
  results: JdResults
): { updated: number; gated: number; gatedIds: string[] } {
  let updated = 0;
  let gated = 0;
  const gatedIds: string[] = [];
  for (const job of jobs) {
    const r = results[job.id];
    if (!r) continue;
    if (r.ok && r.description && r.description.length >= 40) {
      job.description = r.description;
      job.scraped_at = new Date().toISOString();
      updated++;
    } else if (r.gated) {
      gated++;
      gatedIds.push(job.id);
    }
  }
  return { updated, gated, gatedIds };
}

type FetchOutcome = { ok: true; results: JdResults } | { ok: false; skipped: string };

function runFetcher(
  jobs: Array<{ id: string; url: string }>,
  cookiesPath: string | null,
  timeoutMs: number
): FetchOutcome {
  const python = resolvePython();
  const input = JSON.stringify({
    cookies_path: cookiesPath ?? undefined,
    timeout_ms: timeoutMs,
    jobs,
  });
  const res = spawnSync(python, [FETCH_SCRIPT], {
    input,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs * jobs.length + 60000,
  });
  if (res.error) {
    return { ok: false, skipped: `python unavailable (${(res.error as Error).message})` };
  }
  if (res.status === EXIT_NO_SCRAPLING) {
    return {
      ok: false,
      skipped:
        "Scrapling not installed — run: pip install -r tools/python/requirements.txt && scrapling install",
    };
  }
  if (res.status !== 0) {
    return { ok: false, skipped: `fetcher exited ${res.status}: ${(res.stderr || "").trim()}` };
  }
  try {
    return { ok: true, results: JSON.parse(res.stdout || "{}") as JdResults };
  } catch {
    return { ok: false, skipped: "could not parse fetcher output" };
  }
}

/**
 * Playwright fallback for gated JDs. Only used when a page is supplied AND the
 * fallback flag is set. Reuses the caller's session — never launches the
 * profile itself, so it cannot collide with a locked profile.
 */
async function fetchGatedViaPlaywright(
  page: import("playwright").Page,
  jobs: JobEntry[]
): Promise<JdResults> {
  const out: JdResults = {};
  const selectors = [
    ".jobs-description__content",
    ".jobs-description-content__text",
    ".jobs-box__html-content",
    ".show-more-less-html__markup",
  ];
  for (const job of jobs) {
    try {
      await page.goto(job.url, { waitUntil: "domcontentloaded", timeout: 45000 });
      await new Promise((r) => setTimeout(r, 1500));
      let text = "";
      for (const sel of selectors) {
        const loc = page.locator(sel).first();
        if ((await loc.count()) > 0) {
          text = (await loc.innerText().catch(() => "")).trim();
          if (text) break;
        }
      }
      out[job.id] = text
        ? { description: text, ok: text.length >= 40, gated: false }
        : { description: "", ok: false, gated: true };
    } catch (e) {
      out[job.id] = { description: "", ok: false, gated: false, error: String(e) };
    }
  }
  return out;
}

/**
 * Hydrate thin JD descriptions in the queue using Scrapling (read-only).
 * Fully graceful: any missing dependency / cookie file / candidate set results
 * in a no-op skip so the existing pipeline never breaks.
 */
export async function enrichQueueDescriptions(opts: EnrichOptions = {}): Promise<EnrichSummary> {
  if (!fs.existsSync(FETCH_SCRIPT)) {
    return { attempted: 0, updated: 0, gated: 0, skipped: "fetch script missing" };
  }

  const queue = loadQueue();
  let candidates = jobsNeedingEnrichment(queue);
  if (opts.limit && candidates.length > opts.limit) {
    candidates = candidates.slice(0, opts.limit);
  }
  if (candidates.length === 0) {
    return { attempted: 0, updated: 0, gated: 0, skipped: "no thin LinkedIn JDs to enrich" };
  }

  const cookiesPath = prepareCookiesFile(opts.cookiesPath);
  if (!cookiesPath) {
    console.warn(
      `JD enrich: no LinkedIn cookies at ${LINKEDIN_STORAGE_STATE} — proceeding unauthenticated (most JDs will be gated). ` +
        `Produce cookies with: cv-agent --person <id> enrich-jd --export-cookies (run only when the profile is free).`
    );
  }

  const timeoutMs = opts.timeoutMs ?? 30000;
  const fetched = runFetcher(
    candidates.map((j) => ({ id: j.id, url: j.url })),
    cookiesPath,
    timeoutMs
  );
  if (cookiesPath) fs.rmSync(cookiesPath, { force: true });

  if (!fetched.ok) {
    console.warn(`JD enrich skipped: ${fetched.skipped}`);
    return { attempted: candidates.length, updated: 0, gated: 0, skipped: fetched.skipped };
  }

  let { updated, gated, gatedIds } = applyEnrichmentResults(candidates, fetched.results);

  if (gatedIds.length > 0 && opts.page && isPwFallbackEnabled()) {
    console.log(`JD enrich: Playwright fallback for ${gatedIds.length} gated JD(s)`);
    const gatedJobs = candidates.filter((j) => gatedIds.includes(j.id));
    const fallback = await fetchGatedViaPlaywright(opts.page, gatedJobs);
    const re = applyEnrichmentResults(gatedJobs, fallback);
    updated += re.updated;
    gated = re.gated;
  }

  saveQueue(queue);
  console.log(
    `JD enrich: ${updated} hydrated, ${gated} gated, of ${candidates.length} candidate(s) → queue updated`
  );
  return { attempted: candidates.length, updated, gated };
}

/**
 * One-time helper: open the persistent profile and dump storageState (cookies)
 * to LINKEDIN_STORAGE_STATE for later read-only use by the fetcher.
 *
 * WARNING: this LOCKS the LinkedIn profile while it runs. Never call it while a
 * live search/apply run is using the profile.
 */
export async function exportLinkedInCookies(): Promise<string> {
  const { getSharedBrowser, closeSharedBrowser } = await import("../apply/linkedin.js");
  try {
    const { context, page } = await getSharedBrowser();
    await page
      .goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded", timeout: 60000 })
      .catch(() => {});
    fs.mkdirSync(path.dirname(LINKEDIN_STORAGE_STATE), { recursive: true });
    await context.storageState({ path: LINKEDIN_STORAGE_STATE });
    console.log(`Saved LinkedIn cookies → ${LINKEDIN_STORAGE_STATE}`);
    return LINKEDIN_STORAGE_STATE;
  } finally {
    await closeSharedBrowser();
  }
}
