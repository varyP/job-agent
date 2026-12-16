import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import fs from "node:fs";
import path from "node:path";
import { loadQueue, saveQueue } from "../cv/tailor.js";
import { loadPreferences } from "../jobs/score.js";
import { scoreJob, filterJobTitle } from "../jobs/score.js";
import { ANSWERS_PATH } from "../paths.js";
import { markProcessed, pendingDrops, type InboxDrop } from "./inbox.js";
import type { JobEntry } from "../types.js";

export async function processInbox(): Promise<{ handled: number; summary: string[] }> {
  const drops = pendingDrops();
  const summary: string[] = [];
  const handledIds: string[] = [];
  const prefs = loadPreferences();
  const queue = loadQueue();

  for (const drop of drops) {
    switch (drop.type) {
      case "job_url": {
        const job = urlToJob(drop.content, prefs);
        if (job) {
          queue.push(job);
          summary.push(`Queued job from URL: ${job.title} @ ${job.company}`);
        } else {
          summary.push(`Could not parse job URL: ${drop.content}`);
        }
        handledIds.push(drop.id);
        break;
      }
      case "screening_answer": {
        appendScreeningAnswer(drop);
        summary.push(`Saved screening answer: ${drop.content.slice(0, 60)}...`);
        handledIds.push(drop.id);
        break;
      }
      case "site": {
        summary.push(`Site preference noted: ${drop.content} (edit preferences.yaml to enable)`);
        handledIds.push(drop.id);
        break;
      }
      case "cv_correction":
      case "note":
      case "preference":
        summary.push(`Logged ${drop.type}: ${drop.content.slice(0, 80)}`);
        handledIds.push(drop.id);
        break;
    }
  }

  if (queue.length) saveQueue(queue);
  markProcessed(handledIds);
  return { handled: handledIds.length, summary };
}

function urlToJob(url: string, prefs: ReturnType<typeof loadPreferences>): JobEntry | null {
  try {
    const u = new URL(url);
    const host = u.hostname;
    const id = `${host}-${Date.now()}`;
    const title = "Role from user drop";
    const company = host.replace("www.", "");
    if (!filterJobTitle(title, prefs)) return null;
    const { score, matched } = scoreJob(title, url, prefs);
    return {
      id,
      title,
      company,
      url,
      location: "Singapore",
      remote: url.toLowerCase().includes("remote"),
      match_score: score,
      keywords_matched: matched,
      status: "discovered",
      description: `User-provided: ${url}`,
    };
  } catch {
    return null;
  }
}

function appendScreeningAnswer(drop: InboxDrop): void {
  const key = drop.meta?.key ?? `screening_${Date.now()}`;
  let answers: Record<string, unknown> = {};
  if (fs.existsSync(ANSWERS_PATH)) {
    answers = parseYaml(fs.readFileSync(ANSWERS_PATH, "utf8")) as Record<string, unknown>;
  }
  answers[key] = {
    question: drop.meta?.question ?? "From chat drop",
    answer: drop.content,
    verified_at: new Date().toISOString().slice(0, 10),
  };
  fs.writeFileSync(ANSWERS_PATH, stringifyYaml(answers));
}
