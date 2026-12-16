import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EasyApplyResult } from "../apply/easy-apply.js";
import { listApplications } from "../memory/applications.js";
import type { PersonContext } from "../person/context.js";
import { dateKeyInTz } from "./ledger.js";

/** Plain-language daily summary, including every role still waiting on the user. */
export function buildSummary(person: PersonContext, results: EasyApplyResult[], now: Date = new Date()): string {
  const line = (r: { company: string; title?: string; url?: string; reason?: string }) =>
    `- ${r.company}: ${r.title ?? ""}${r.reason ? `. ${r.reason}` : ""}${r.url ? ` ${r.url}` : ""}`;
  const section = (title: string, rows: string[]) => (rows.length ? [`## ${title} (${rows.length})`, ...rows, ""] : []);
  const pick = (...kinds: EasyApplyResult["outcome"][]) => results.filter((r) => kinds.includes(r.outcome)).map(line);
  const waiting = listApplications(person.paths.applicationsDir, { status: "asked" })
    .filter((r) => r.hold_reason)
    .map((r) => line({ company: r.company, title: r.title, url: r.external_url, reason: r.hold_reason }));
  return [
    `# Job applications for ${person.expectedName}, ${dateKeyInTz(now, person.manifest.schedule.timezone)}`,
    "",
    ...section("Submitted", pick("submitted")),
    ...section("Check these: LinkedIn did not confirm", pick("unconfirmed")),
    ...section("Needs you", waiting),
    ...section("Skipped", pick("closed", "low_ats", "already_applied")),
    ...section("Problems", pick("stopped", "error")),
    ...(results.length ? [] : ["No new roles to apply to today.", ""]),
  ].join("\n");
}

export function publishSummary(person: PersonContext, results: EasyApplyResult[]): string {
  const file = path.join(person.paths.cronDir, "latest-summary.md");
  fs.mkdirSync(person.paths.cronDir, { recursive: true });
  fs.writeFileSync(file, buildSummary(person, results));
  const count = (kind: EasyApplyResult["outcome"]) => results.filter((r) => r.outcome === kind).length;
  if (process.platform === "darwin" && results.length) {
    const text = `${count("submitted")} submitted, ${count("needs_user")} need you, ${count("stopped") + count("error") + count("unconfirmed")} problems`;
    spawnSync("/usr/bin/osascript", ["-e", `display notification "${text}" with title "Daily job applications"`], { timeout: 10000 });
  }
  return file;
}
