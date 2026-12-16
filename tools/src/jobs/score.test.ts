import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activatePerson, loadPerson } from "../person/context.js";
import { filterJobTitle, scoreJob } from "./score.js";
import type { Preferences } from "../types.js";

test("scoreJob and filterJobTitle work for custom iOS preferences as well as QA", () => {
  const iosPrefs: Preferences = {
    locations: ["Singapore", "Remote"],
    titles: ["Staff iOS Engineer", "Lead iOS Engineer"],
    keywords: ["Swift", "SwiftUI", "iOS", "Payments"],
    sites: [],
    exclude_companies: [],
    exclude_titles: ["intern"],
    daily_apply_cap: 5,
    dry_run_default: true,
    emergency_stop_file: "STOP",
    agent_id: "blake",
    min_match_score: 0.75,
  };

  assert.equal(filterJobTitle("Staff iOS Engineer", iosPrefs), true);
  assert.equal(filterJobTitle("QA Automation Engineer", iosPrefs), false);
  const scored = scoreJob("Staff iOS Engineer", "Swift SwiftUI Payments Singapore", iosPrefs);
  assert.ok(scored.score >= 0.8);
  assert.ok(scored.matched.includes("Swift"));
});

test("rescoreQueue marks non-matching jobs filtered instead of deleting them", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-score-"));
  try {
    fs.mkdirSync(path.join(repo, "agents/blake/memory"), { recursive: true });
    fs.mkdirSync(path.join(repo, "agents/blake/output/jobs"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "agents/blake/agent.yaml"),
      `schema: cv-agent/v2\nid: blake\nname: Blake\nowner: Blake Sample\nexpected_name: Blake Sample\n`
    );
    fs.writeFileSync(
      path.join(repo, "agents/blake/memory/preferences.yaml"),
      `locations: [Singapore]\ntitles: [Staff iOS Engineer]\nkeywords: [Swift]\nsites: []\nexclude_companies: []\nexclude_titles: []\ndaily_apply_cap: 5\ndry_run_default: true\nemergency_stop_file: STOP\nagent_id: blake\nmin_match_score: 0.75\n`
    );
    fs.writeFileSync(
      path.join(repo, "agents/blake/output/jobs/queue.json"),
      JSON.stringify([
        {
          id: "1",
          title: "Staff iOS Engineer",
          company: "Stripe",
          url: "https://stripe.com/1",
          location: "Singapore",
          remote: false,
          match_score: 0,
          keywords_matched: [],
          status: "discovered",
          description: "Swift Singapore",
        },
        {
          id: "2",
          title: "Accountant",
          company: "Other",
          url: "https://other.com/2",
          location: "Singapore",
          remote: false,
          match_score: 0.9,
          keywords_matched: [],
          status: "discovered",
        },
      ])
    );

    activatePerson(loadPerson("blake", repo));
    const { rescoreQueue: runRescore } = await import("./rescore-queue.js");
    const { loadQueue } = await import("../cv/tailor.js");
    const qualifying = runRescore();
    assert.equal(qualifying, 1);
    const queue = loadQueue();
    assert.equal(queue.length, 2);
    assert.equal(queue.find((j) => j.id === "2")?.status, "filtered");
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});
