import path from "node:path";
import fs from "node:fs";
import type { Page } from "playwright";
import { withBrowserSession } from "../apply/linkedin.js";
import { loadPreferences, scoreJob, filterJobTitle } from "./score.js";
import { loadRejected, rememberRejected } from "./seen.js";
import { OUTPUT_ROOT } from "../paths.js";
import type { JobEntry, Preferences } from "../types.js";

/** 2026 search-results layout: ids live in `componentkey`, class names are obfuscated. */
const RESULT_CARD_SELECTOR = '[componentkey^="job-card-component-ref-"]';
/** LinkedIn answers 429 after ~10 rapid job views; keep views sequential and spaced. */
const JOB_VIEW_GAP_MS = 8000;

const JOB_CARD_SELECTORS = [
  RESULT_CARD_SELECTOR,
  "div[data-job-id]",
  ".job-card-container",
  ".jobs-search-results__list-item",
  ".jobs-search-results-list__list-item",
];

/** No search page loaded at all: different from a search that found nothing new. */
export const SEARCH_UNAVAILABLE = "linkedin_search_unavailable: no search page loaded (signed out, offline or blocked)";

const LOGIN_HINTS = ["/login", "/authwall", "checkpoint/challenge"];

async function waitForJobsOrLogin(page: Page, timeoutMs = 120000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  console.log("Waiting for LinkedIn jobs (log in via the browser if prompted)...");
  while (Date.now() < deadline) {
    const url = page.url();
    if (LOGIN_HINTS.some((h) => url.includes(h))) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    for (const sel of JOB_CARD_SELECTORS) {
      const count = await page.locator(sel).count();
      if (count > 0) return true;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

async function scrollJobList(page: Page, rounds = 6): Promise<void> {
  const list = page.locator(".jobs-search-results-list, .scaffold-layout__list").first();
  for (let i = 0; i < rounds; i++) {
    if ((await list.count()) > 0) {
      await list.evaluate((el) => el.scrollBy(0, 800));
    } else {
      await page.mouse.wheel(0, 800);
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
}

/** A search that ran within this many days only needs the newest adverts. */
const RECENT_SEARCH_DAYS = 5;

export function searchedRecently(jobs: Pick<JobEntry, "scraped_at">[], now: Date = new Date()): boolean {
  return jobs.some((j) => now.getTime() - Date.parse(j.scraped_at ?? "") < RECENT_SEARCH_DAYS * 86_400_000);
}

export function buildSearchUrl(keywords: string, location: string, easyApplyOnly: boolean, newestOnly = false, remoteOnly = false, geoId?: number): string {
  // First search: best matches of the past month (older ones are mostly closed). Daily: past week, newest first.
  const window = newestOnly ? "f_TPR=r604800&sortBy=DD" : "f_TPR=r2592000";
  const base = `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(keywords)}&location=${encodeURIComponent(location)}&${window}`;
  // LinkedIn ignores a foreign `location` name; only its numeric geoId moves the search.
  return `${base}${geoId ? `&geoId=${geoId}` : ""}${remoteOnly ? "&f_WT=2" : ""}${easyApplyOnly ? "&f_AL=true" : ""}`;
}

export interface ResultCard {
  id: string;
  title: string;
  company: string;
  location: string;
  easyApply: boolean;
  applied: boolean;
}

/** Parse the visible text of one search-results card (one value per line). */
export function parseResultCard(id: string, text: string): ResultCard | null {
  const lines = text
    .split("\n")
    .map((l) => l.replace(/^Selected,\s*/, "").replace(/\s*\(Verified job\)\s*$/, "").trim())
    .filter(Boolean);
  if (!id || lines.length < 2) return null;
  const title = lines[0];
  const rest = lines.slice(lines[1] === title ? 2 : 1);
  if (!rest[0]) return null;
  return {
    id,
    title,
    company: rest[0],
    location: rest[1] ?? "",
    easyApply: lines.includes("Easy Apply"),
    applied: lines.includes("Applied"),
  };
}

async function scrapeResultCards(page: Page): Promise<ResultCard[]> {
  const raw = await page.evaluate(
    (sel) =>
      [...document.querySelectorAll<HTMLElement>(sel)].map((e) => ({
        id: e.getAttribute("componentkey")?.match(/\d+$/)?.[0] ?? "",
        text: e.innerText ?? "",
      })),
    RESULT_CARD_SELECTOR
  );
  const out = new Map<string, ResultCard>();
  for (const r of raw) {
    const card = parseResultCard(r.id, r.text);
    if (card && !out.has(card.id)) out.set(card.id, card);
  }
  return [...out.values()];
}

/** Read one job's full description. Throws on 429 so callers stop instead of hammering. */
async function fetchJobDescription(page: Page, url: string): Promise<string> {
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch((e) => {
    if (String(e).includes("ERR_HTTP_RESPONSE_CODE_FAILURE")) throw new Error("linkedin_rate_limited");
    throw e;
  });
  if (res?.status() === 429) throw new Error("linkedin_rate_limited");
  await page
    .waitForFunction(() => /About the job/i.test(document.body.innerText), null, { timeout: 12000 })
    .catch(() => {});
  await page.locator('[data-testid="expandable-text-button"]').first().click({ timeout: 1500 }).catch(() => {});
  return page.evaluate(() => {
    const t = (document.querySelector("main") ?? document.body).innerText;
    const i = t.search(/About the job/i);
    if (i < 0) return "";
    return t.slice(i + 13).split(/\n(?:Set alert for similar jobs|Job search (?:smarter|faster) with Premium)/)[0].trim();
  });
}

async function scrapePage(
  page: Page,
  prefs: Preferences,
  maxResults: number,
  tagEasyApply = false,
  existingIds: Set<string>
): Promise<{ jobs: JobEntry[]; cardsFound: number; cardIds: string[] }> {
  const results = await scrapeResultCards(page);
  if (results.length > 0) return collectFromResults(results, prefs, maxResults, tagEasyApply, existingIds);

  await scrollJobList(page);
  let cards: import("playwright").Locator[] = [];
  for (const sel of JOB_CARD_SELECTORS) {
    cards = await page.locator(sel).all();
    if (cards.length > 0) break;
  }

  const jobs: JobEntry[] = [];
  let rejected = 0;
  let skipped = 0;

  for (let i = 0; i < Math.min(cards.length, maxResults * 2); i++) {
    // Bail early if the browser was closed (e.g. LinkedIn kicked us)
    if (page.isClosed()) {
      console.warn("  Browser page closed — stopping card scan");
      break;
    }
    try {
      const card = cards[i];
      const title = (
        (await card
          .locator(
            "h3, .artdeco-entity-lockup__title, .job-card-list__title, .base-search-card__title, strong"
          )
          .first()
          .textContent({ timeout: 2000 })
          .catch(() => "")) || ""
      ).trim();
      const company = (
        (await card
          .locator("h4, .job-card-container__company-name, .base-search-card__subtitle, .artdeco-entity-lockup__subtitle")
          .first()
          .textContent({ timeout: 2000 })
          .catch(() => "")) || ""
      ).trim();
      const loc = (
        (await card
          .locator(".job-card-container__metadata-item, .job-search-card__location, .artdeco-entity-lockup__caption")
          .first()
          .textContent({ timeout: 2000 })
          .catch(() => "Singapore")) || "Singapore"
      ).trim();
      const linkEl = card.locator("a[href*='/jobs/view/'], a[href*='/job/']").first();
      const href = await linkEl.getAttribute("href", { timeout: 2000 }).catch(() => null);
      if (!title || !href) {
        continue;
      }
      const url = href.startsWith("http") ? href : `https://www.linkedin.com${href.split("?")[0]}`;
      if (!filterJobTitle(title, prefs)) {
        console.log(`  Skip: title filter rejected "${title}"`);
        rejected++;
        continue;
      }
      // PHASE 1: Quick pre-filter using title only (use lower discovery threshold)
      const discoveryMin = prefs.discovery_min_match_score ?? prefs.min_match_score;
      const { score: titleScore } = scoreJob(title, `${title} ${company} ${loc}`, prefs);
      if (titleScore < discoveryMin) {
        console.log(`  Skip low title score (${titleScore.toFixed(2)}): ${title} @ ${company}`);
        rejected++;
        continue;
      }
      const id = `linkedin-${url.match(/(\d+)/)?.[1] ?? i}`;
      if (jobs.some((j) => j.id === id)) continue;
      if (existingIds.has(id)) {
        skipped++;
        continue;
      }

      // PHASE 2: Click and read right pane to get the full JD
      let description = `${title} at ${company}`;
      try {
        if (process.env.DEBUG) console.log(`  [Trace] Clicking card ${i}: ${title}`);
        await card.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        await linkEl.click({ timeout: 3000 }).catch(() => card.click({ timeout: 3000 }).catch(() => {}));
        // Wait for right pane to load with some human fuzzing
        await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1000));
        
        if (process.env.DEBUG) console.log(`  [Trace] Reading description for card ${i}`);
        
        const descLocators = [
          ".jobs-description__content",
          ".jobs-description-content__text",
          ".jobs-box__html-content",
          "#job-details"
        ];
        for (const dSel of descLocators) {
          const descLoc = page.locator(dSel).first();
          if ((await descLoc.count().catch(() => 0)) > 0) {
            const text = (await descLoc.innerText({ timeout: 2000 }).catch(() => "")).trim();
            if (text && text.length > 100) {
              description = text;
              break;
            }
          }
        }
      } catch (e) {
        console.warn(`  Failed to extract right pane for ${title}`, e);
      }

      // PHASE 3: Re-score with the full JD text (strict threshold)
      const { score: fullScore, matched } = scoreJob(title, `${title} ${company} ${loc} ${description}`, prefs);
      if (fullScore < prefs.min_match_score) {
        console.log(`  Skip after JD rescore (${fullScore.toFixed(2)} < ${prefs.min_match_score}): ${title} @ ${company}`);
        rejected++;
        continue;
      }

      // Also detect easy-apply from the right pane
      let detectedEasyApply = tagEasyApply;
      if (!detectedEasyApply) {
        try {
          const easyBtn = page.locator("button.jobs-apply-button:has-text('Easy Apply'), .jobs-apply-button--top-card:has-text('Easy Apply')").first();
          if ((await easyBtn.count().catch(() => 0)) > 0) {
            detectedEasyApply = true;
          }
        } catch { /* ignore */ }
      }

      console.log(`  ✓ ${title} @ ${company} — score ${fullScore.toFixed(2)}, ${matched.length} keywords${detectedEasyApply ? ' [Easy Apply]' : ''}`);

      jobs.push({
        id,
        title,
        company: company || "Unknown",
        url,
        location: loc || "Singapore",
        remote: loc.toLowerCase().includes("remote"),
        match_score: Math.round(fullScore * 100) / 100,
        keywords_matched: matched,
        status: "discovered",
        description,
        scraped_at: new Date().toISOString(),
        ...(detectedEasyApply
          ? { easy_apply: true, apply_type: "easy_apply" as const }
          : { apply_type: "unknown" as const }),
      });
      if (jobs.length >= maxResults) break;
    } catch {
      continue;
    }
  }
  console.log(`  Cards: ${cards.length}, new: ${jobs.length}, rejected: ${rejected}, already in queue: ${skipped}`);
  return { jobs, cardsFound: cards.length, cardIds: jobs.map((j) => j.id) };
}

/** Title/location filter only; descriptions are fetched afterwards, once per unique job. */
function collectFromResults(
  cards: ResultCard[],
  prefs: Preferences,
  maxResults: number,
  tagEasyApply: boolean,
  existingIds: Set<string>
): { jobs: JobEntry[]; cardsFound: number; cardIds: string[] } {
  const jobs: JobEntry[] = [];
  for (const c of cards) {
    const id = `linkedin-${c.id}`;
    if (c.applied || existingIds.has(id) || !filterJobTitle(c.title, prefs)) continue;
    const { score, matched } = scoreJob(c.title, `${c.title} ${c.company} ${c.location}`, prefs);
    if (score < (prefs.discovery_min_match_score ?? prefs.min_match_score)) continue;
    const easy = tagEasyApply || c.easyApply;
    jobs.push({
      id,
      title: c.title,
      company: c.company,
      url: `https://www.linkedin.com/jobs/view/${c.id}/`,
      location: c.location || "Singapore",
      remote: /remote/i.test(c.location),
      match_score: score,
      keywords_matched: matched,
      status: "discovered",
      description: `${c.title} at ${c.company}`,
      scraped_at: new Date().toISOString(),
      ...(easy ? { easy_apply: true, apply_type: "easy_apply" as const } : { apply_type: "unknown" as const }),
    });
    if (jobs.length >= maxResults) break;
  }
  console.log(`  Cards: ${cards.length}, new: ${jobs.length}`);
  return { jobs, cardsFound: cards.length, cardIds: cards.map((c) => `linkedin-${c.id}`) };
}

async function hydrateDescriptions(page: Page, jobs: JobEntry[], prefs: Preferences): Promise<JobEntry[]> {
  const kept: JobEntry[] = [];
  const rejected: string[] = [];
  let limited = false;
  for (const [i, job] of jobs.entries()) {
    // Legacy-layout jobs already carry their full description.
    if (!limited && (job.description ?? "").length < 200) {
      if (i > 0) await new Promise((r) => setTimeout(r, JOB_VIEW_GAP_MS + Math.random() * 4000));
      try {
        const jd = await fetchJobDescription(page, job.url);
        if (jd) job.description = jd;
      } catch (e) {
        if (String(e).includes("linkedin_rate_limited")) {
          limited = true;
          console.warn("  LinkedIn rate limit hit; keeping remaining jobs without full descriptions");
        }
      }
    }
    const { score, matched } = scoreJob(job.title, `${job.title} ${job.company} ${job.location} ${job.description}`, prefs);
    job.match_score = score;
    job.keywords_matched = matched;
    if (score >= prefs.min_match_score) kept.push(job);
    else if ((job.description ?? "").length >= 400) rejected.push(job.id);
  }
  rememberRejected(prefs, rejected);
  if (rejected.length) console.log(`  Read and rejected: ${rejected.length} (won't be opened again)`);
  return kept;
}

/** Take one from each list in turn so no single search term uses up the limit. */
export function interleave<T>(lists: T[][]): T[] {
  const longest = Math.max(0, ...lists.map((l) => l.length));
  return Array.from({ length: longest }, (_, i) => lists.flatMap((l) => (i < l.length ? [l[i]] : []))).flat();
}

async function runLinkedInSearch(page: Page, maxResults: number, queuedIds: Set<string>, newestOnly: boolean): Promise<JobEntry[]> {
  const prefs = loadPreferences();
  const existingIds = new Set([...queuedIds, ...Object.keys(loadRejected(prefs))]);
  const cardsSeen = new Set<string>(existingIds);
  const easyOnly = prefs.linkedin_easy_apply_only ?? false;
  const defaultLoc = prefs.locations[0] ?? "Singapore";
  const queries: { keywords: string; easyApply: boolean; location?: string; geo_id?: number; remote?: boolean }[] = prefs.search_queries?.length
    ? prefs.search_queries.map((q) => ({ easyApply: easyOnly, ...(typeof q === "string" ? { keywords: q } : q) }))
    : [
        { keywords: prefs.keywords.slice(0, 3).join(" "), easyApply: easyOnly },
        ...prefs.titles.slice(0, 3).map((t) => ({ keywords: `${t} ${defaultLoc}`, easyApply: easyOnly })),
      ];

  // Every search term should be able to contribute at least two jobs.
  maxResults = Math.max(maxResults, queries.length * 2);

  const seen = new Map<string, JobEntry>();
  const perQuery: JobEntry[][] = [];
  let pagesRead = 0;

  for (const { keywords, easyApply, location = defaultLoc, geo_id, remote } of queries) {
    const found: JobEntry[] = [];
    perQuery.push(found);
    try {
      let start = 0;
      while (found.length < maxResults && start < 50) {
        const searchUrl = buildSearchUrl(keywords, location, easyApply, newestOnly, remote, geo_id) + (start > 0 ? `&start=${start}` : "");
        console.log(`Searching: ${keywords} in ${location}${remote ? " (remote)" : ""}${easyApply ? " (Easy Apply only)" : ""} (start=${start})`);
        await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
        const ready = await waitForJobsOrLogin(page, 20000);
        if (!ready) {
          const shot = path.join(OUTPUT_ROOT, "linkedin-search-timeout.png");
          fs.mkdirSync(OUTPUT_ROOT, { recursive: true });
          await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
          console.warn(`LinkedIn: no job cards — screenshot: ${shot}`);
          break;
        }
        
        pagesRead++;
        const batch = await scrapePage(page, prefs, maxResults, easyApply, existingIds);
        for (const job of batch.jobs) {
          const existing = seen.get(job.id);
          if (existing) {
            if (job.easy_apply) {
              existing.easy_apply = true;
              existing.apply_type = "easy_apply";
            }
          } else {
            seen.set(job.id, job);
            found.push(job);
          }
        }
        
        // Stop only when the page held nothing unfamiliar; matches can still sit on the next page.
        const unfamiliar = batch.cardIds.filter((id) => !cardsSeen.has(id));
        unfamiliar.forEach((id) => cardsSeen.add(id));
        if (!unfamiliar.length) {
          console.log(`  Nothing unfamiliar on this page (cards found: ${batch.cardsFound}), moving to next search term.`);
          break;
        }
        
        start += 25;
      }
    } catch (e) {
      console.warn(`Query failed (${keywords}):`, e);
      continue;
    }
  }

  if (pagesRead === 0) throw new Error(SEARCH_UNAVAILABLE);

  const jobs = await hydrateDescriptions(page, interleave(perQuery).slice(0, maxResults), prefs);
  console.log(`LinkedIn scrape total: ${jobs.length} new jobs`);
  if (jobs.length === 0) {
    const shot = path.join(OUTPUT_ROOT, "linkedin-search-empty.png");
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    console.warn(`LinkedIn: 0 new jobs matched — screenshot: ${shot}`);
  }
  return jobs;
}

export async function linkedInSearchJobs(
  maxResults = 15,
  page?: Page,
  existingIds = new Set<string>(),
  newestOnly = false
): Promise<JobEntry[]> {
  if (page) return runLinkedInSearch(page, maxResults, existingIds, newestOnly);
  return withBrowserSession((p) => runLinkedInSearch(p, maxResults, existingIds, newestOnly));
}
