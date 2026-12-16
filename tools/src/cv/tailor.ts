import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { activePerson } from "../person/context.js";
import { loadProfile } from "../profile.js";
import { findApplication, shouldSkipApplication } from "../memory/applications.js";
import { generateForJob } from "./generate.js";
import { JOBS_QUEUE, OUTPUT_ROOT, PROFILE_PATH } from "../paths.js";
import { applyCvVariant, loadCvVariants, selectCvVariant } from "./variants.js";
import type { JobEntry } from "../types.js";
import { tailorProfileWithLLM } from "./evaluate.js";

export function loadQueue(): JobEntry[] {
  if (!fs.existsSync(JOBS_QUEUE)) return [];
  return parseYaml(fs.readFileSync(JOBS_QUEUE, "utf8")) as JobEntry[];
}

export function saveQueue(jobs: JobEntry[]): void {
  fs.mkdirSync(path.dirname(JOBS_QUEUE), { recursive: true });
  fs.writeFileSync(JOBS_QUEUE, stringifyYaml(jobs));
}

export async function tailorJob(jobId: string, minScore = 0.75): Promise<string> {
  const jobs = loadQueue();
  const job = jobs.find((j) => j.id === jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);
  if (job.match_score < minScore) throw new Error(`Job ${jobId} below min score ${minScore}`);

  const tracked = findApplication({
    jobId: job.id,
    externalUrl: job.external_url,
    company: job.company,
    title: job.title,
  });
  if (tracked && shouldSkipApplication(tracked.status)) {
    throw new Error(`Job ${jobId} already handled in tracker (${tracked.job_id}: ${tracked.status})`);
  }

  const person = activePerson();
  const profile = loadProfile();
  const variant = selectCvVariant(loadCvVariants(PROFILE_PATH), job);
  const tailored = applyCvVariant(await tailorProfileWithLLM(profile, job, person), variant);
  const tailoredPath = path.join(OUTPUT_ROOT, "tailored", jobId, "profile.yaml");
  fs.mkdirSync(path.dirname(tailoredPath), { recursive: true });
  fs.writeFileSync(tailoredPath, stringifyYaml(tailored));
  const outDir = generateForJob(jobId, tailoredPath);
  // Drop PDFs from an earlier tailoring so the upload always matches this CV.
  for (const f of fs.readdirSync(outDir)) {
    if (f.toLowerCase().endsWith(".pdf")) fs.unlinkSync(path.join(outDir, f));
  }
  job.status = "tailored";
  saveQueue(jobs);
  return outDir;
}

export async function tailorQueue(minScore = 0.75): Promise<string[]> {
  const jobs = loadQueue().filter((j) => j.match_score >= minScore && j.status === "discovered");
  const results: string[] = [];
  for (const j of jobs) {
    const tracked = findApplication({
      jobId: j.id,
      externalUrl: j.external_url,
      company: j.company,
      title: j.title,
    });
    if (tracked && shouldSkipApplication(tracked.status)) {
      console.log(`Skip tailor (${tracked.status}): ${j.company} — ${j.title}`);
      continue;
    }
    results.push(await tailorJob(j.id, minScore));
  }
  return results;
}

export async function tailorSingleFromBase(jobId: string): Promise<string> {
  return tailorJob(jobId, 0);
}
