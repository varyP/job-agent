import type { JobEntry } from "../types.js";

export function isMockJob(job: Pick<JobEntry, "id" | "url">): boolean {
  return job.id.startsWith("mock-") || /\/mock[-/]|mock-\w+/i.test(job.url);
}

export function assertRealJob(job: Pick<JobEntry, "id" | "url" | "company" | "title">): void {
  if (isMockJob(job)) {
    throw new Error(
      `Blocked mock job (${job.id}) — will not use real LinkedIn profile or resume. URL: ${job.url}`
    );
  }
}
