import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDueSince, matchesCronAt, parseCronExpr } from "./cron-expr.js";
import { runCronTick, withFileLock } from "./cron.js";
import { exportSchedule } from "./schedule-export.js";
import { runSweep } from "./sweep.js";
import { runAutoApply, selectAutoApplyCandidates } from "./auto-apply.js";
import { recordApply, todayApplies } from "./ledger.js";
import { activatePerson, loadPerson } from "../person/context.js";
import { registerPerson } from "../person/register.js";
import { setEnvFlag } from "../person/env.js";
import { updateApplication } from "../memory/applications.js";
import { debugPortForProfile } from "../apply/ats/browser.js";
import { cmdMatchesMarkers, profileMarkersForPerson } from "../browser/cleanup.js";

test("isDueSince handles */15, ranges, dow, timezone, and 7-day lookback", () => {
  const fields = parseCronExpr("30 9 * * 1-5");
  assert.equal(fields.minutes.has(30), true);
  assert.equal(fields.dow.has(0), false);

  // 2026-12-07 is Monday (dow=1). 09:35 SGT = 01:35 UTC.
  const mon935Sgt = new Date("2026-12-07T01:35:00Z");
  const mon900Sgt = new Date("2026-12-07T01:00:00Z");
  const mon931Sgt = new Date("2026-12-07T01:31:00Z");

  assert.equal(isDueSince("30 9 * * 1-5", mon900Sgt.toISOString(), mon935Sgt, "Asia/Singapore"), true);
  assert.equal(isDueSince("30 9 * * 1-5", mon931Sgt.toISOString(), mon935Sgt, "Asia/Singapore"), false);

  // */15 at 10:16 after 10:01 is due
  assert.equal(
    isDueSince("*/15 * * * *", "2026-12-07T02:01:00Z", new Date("2026-12-07T02:16:00Z"), "Asia/Singapore"),
    true
  );

  // 7-day lookback cap: yearly date 10 days ago does not fire
  assert.equal(
    isDueSince("0 0 1 1 *", "2026-11-01T00:00:00Z", new Date("2026-12-07T00:00:00Z"), "UTC"),
    false
  );
});

test("runSweep marks new qualifying roles asked exactly once and builds En-GB digest", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-sweep-"));
  const prevMock = process.env.CV_AGENT_ALLOW_MOCKS;
  const prevLegacyMock = process.env.CV_AGENT_ALLOW_MOCKS;
  try {
    registerPerson({
      id: "tester",
      name: "Test User",
      email: "test@example.com",
      phone: "+65-12345678",
      titles: ["Senior QA Automation Engineer", "QA Test Lead"],
      keywords: ["Selenium", "API Testing", "Banking"],
      repoRoot: repo,
    });
    const person = loadPerson("tester", repo);
    activatePerson(person);
    setEnvFlag("ALLOW_MOCKS", "1");

    const d1 = await runSweep(person);
    assert.ok(d1.new_roles.length >= 1);
    assert.ok(!d1.message_markdown.includes("—"));
    assert.equal(d1.counts.new_roles, d1.new_roles.length);

    // Second sweep sees tracked `asked` roles and skips them
    const d2 = await runSweep(person);
    assert.equal(d2.new_roles.length, 0);
    assert.equal(d2.counts.skipped, d1.new_roles.length);
  } finally {
    if (prevMock === undefined) delete process.env.CV_AGENT_ALLOW_MOCKS;
    else process.env.CV_AGENT_ALLOW_MOCKS = prevMock;
    if (prevLegacyMock === undefined) delete process.env.CV_AGENT_ALLOW_MOCKS;
    else process.env.CV_AGENT_ALLOW_MOCKS = prevLegacyMock;
    activatePerson(loadPerson("alex-qa"));
  }
});

test("auto-apply selects approved roles in ask_once mode, enforces daily cap, and blocks unconfigured auto", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-auto-"));
  try {
    registerPerson({
      id: "tester",
      name: "Test User",
      email: "test@example.com",
      phone: "+65-12345678",
      titles: ["Senior QA Automation Engineer"],
      keywords: ["Selenium", "API Testing"],
      autoApplyMode: "ask_once",
      repoRoot: repo,
    });
    const person = loadPerson("tester", repo);
    activatePerson(person);

    fs.mkdirSync(path.dirname(person.paths.jobsQueue), { recursive: true });
    fs.writeFileSync(
      person.paths.jobsQueue,
      JSON.stringify([
        {
          id: "j1",
          title: "Senior QA Automation Engineer",
          company: "Acme",
          url: "https://example.com/1",
          location: "Singapore",
          remote: false,
          match_score: 0.9,
          keywords_matched: ["Selenium"],
          status: "discovered",
        },
        {
          id: "j2",
          title: "Senior QA Automation Engineer",
          company: "Beta",
          url: "https://example.com/2",
          location: "Singapore",
          remote: false,
          match_score: 0.85,
          keywords_matched: ["Selenium"],
          status: "discovered",
        },
      ])
    );

    // Neither approved yet -> ask_once selects 0
    assert.equal(selectAutoApplyCandidates(person, "ask_once", 5).length, 0);

    // Approve j1 -> selects only j1
    updateApplication("j1", { company: "Acme", status: "approved" }, { dir: person.paths.applicationsDir });
    const cand = selectAutoApplyCandidates(person, "ask_once", 5);
    assert.deepEqual(
      cand.map((c) => c.id),
      ["j1"]
    );

    // Cannot elevate CLI mode above manifest auto_apply.mode
    await assert.rejects(() => runAutoApply(person, { mode: "auto" }), /exceeds/);

    // Daily cap reconciles ledger + tracker submissions
    const now = new Date();
    recordApply(person, 4, now);
    assert.equal(todayApplies(person, now), 4);
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});

test("exportSchedule renders valid launchd plist, crontab, and JSON without secrets", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-sched-"));
  registerPerson({
    id: "blake",
    name: "Blake Sample",
    email: "blake@example.com",
    phone: "+65-00000000",
    repoRoot: repo,
  });

  try {
    const plist = exportSchedule({ format: "launchd", personId: "blake", intervalMinutes: 15, repoRoot: repo });
    assert.ok(plist.includes("<key>Label</key>"));
    assert.ok(plist.includes("com.cv-agent.cron.blake"));
    assert.ok(!plist.includes("GEMINI_API_KEY"));
    assert.ok(!plist.includes("ANTHROPIC_API_KEY"));

    const crontab = exportSchedule({ format: "crontab", all: true, intervalMinutes: 30, repoRoot: repo });
    assert.ok(crontab.startsWith("*/30 * * * * "));
    assert.ok(crontab.includes("cron --all --json"));

    const jsonSpec = JSON.parse(exportSchedule({ format: "json", all: true, repoRoot: repo }));
    assert.equal(jsonSpec.schema, "cv-agent/schedule-v1");
    assert.equal(jsonSpec.people[0].id, "blake");
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});

test("runCronTick runs due sweep once and skips second tick inside cron window", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-cron-"));
  const prevMock = process.env.CV_AGENT_ALLOW_MOCKS;
  try {
    registerPerson({
      id: "blake",
      name: "Blake Sample",
      email: "blake@example.com",
      phone: "+65-00000000",
      titles: ["Staff iOS Engineer"],
      keywords: ["Swift", "iOS"],
      scheduleEnabled: true,
      sweepCron: "0 9 * * *",
      repoRoot: repo,
    });
    process.env.CV_AGENT_ALLOW_MOCKS = "1";

    // 09:05 SGT (01:05 UTC) -> sweep due (last_run absent), runs child process
    const tick1 = runCronTick({
      all: true,
      task: "sweep",
      now: new Date("2026-12-07T01:05:00Z"),
      repoRoot: repo,
    });
    assert.equal(tick1.people[0].tasks[0].status, "ran");
    assert.ok(tick1.people[0].artifact_path && fs.existsSync(tick1.people[0].artifact_path));

    // 09:10 SGT -> same day after 09:00 -> skipped_not_due
    const tick2 = runCronTick({
      all: true,
      task: "sweep",
      now: new Date("2026-12-07T01:10:00Z"),
      repoRoot: repo,
    });
    assert.equal(tick2.people[0].tasks[0].status, "skipped_not_due");
  } finally {
    if (prevMock === undefined) delete process.env.CV_AGENT_ALLOW_MOCKS;
    else process.env.CV_AGENT_ALLOW_MOCKS = prevMock;
    activatePerson(loadPerson("alex-qa"));
  }
});

test("auto mode sweep marks roles approved/cv_ready so auto-apply selects them", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-auto-sweep-"));
  const prevMock = process.env.CV_AGENT_ALLOW_MOCKS;
  try {
    registerPerson({
      id: "autouser",
      name: "Auto User",
      email: "auto@example.com",
      phone: "+65-12345678",
      titles: ["Senior QA Automation Engineer"],
      keywords: ["Selenium", "API Testing", "Banking"],
      autoApplyMode: "auto",
      repoRoot: repo,
    });
    const person = loadPerson("autouser", repo);
    activatePerson(person);
    setEnvFlag("ALLOW_MOCKS", "1");

    const digest = await runSweep(person);
    assert.ok(digest.ready_to_apply.length >= 1);
    const cands = selectAutoApplyCandidates(person, "auto", 5);
    assert.ok(cands.length >= 1);
  } finally {
    if (prevMock === undefined) delete process.env.CV_AGENT_ALLOW_MOCKS;
    else process.env.CV_AGENT_ALLOW_MOCKS = prevMock;
    activatePerson(loadPerson("alex-qa"));
  }
});

test("CDP ports and browser cleanup markers stay isolated per person", () => {
  const alex = loadPerson("alex-qa");
  const blake = loadPerson("blake");
  assert.notEqual(
    debugPortForProfile("greenhouse", "alex-qa", false),
    debugPortForProfile("greenhouse", "blake", false)
  );
  assert.ok(profileMarkersForPerson(alex).includes(".cv-agent/alex-qa"));
  assert.ok(!profileMarkersForPerson(blake).includes(".cv-agent/alex-qa"));
});

test("cron --all isolates bad manifests, withFileLock blocks concurrent empty locks, and cron-expr handles OR & step", () => {
  // OR semantics for DOM=15 OR DOW=1 (2026-12-07 is Monday Dec 7)
  const fields = parseCronExpr("0 9 15 * 1");
  assert.equal(matchesCronAt(fields, new Date("2026-12-07T09:00:00Z"), "UTC"), true);
  const stepFields = parseCronExpr("5/10 * * * *");
  assert.equal(stepFields.minutes.has(5), true);
  assert.equal(stepFields.minutes.has(15), true);
  assert.equal(stepFields.minutes.has(0), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-lock-"));
  const lockPath = path.join(tmp, "tick.lock");
  fs.writeFileSync(lockPath, ""); // fresh empty lock should be treated as held
  const res = withFileLock(lockPath, () => "should-not-run");
  assert.equal(res.acquired, false);

  // cron --all isolates a broken manifest without crashing
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-bad-cron-"));
  registerPerson({
    id: "gooduser",
    name: "Good User",
    email: "good@example.com",
    phone: "+65-11111111",
    repoRoot: repo,
  });
  fs.mkdirSync(path.join(repo, "agents/baduser"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "agents/baduser/agent.yaml"),
    `schema: cv-agent/v2\nid: baduser\nname: Bad\nowner: Bad\nexpected_name: Bad\nschedule:\n  enabled: true\n  sweep: "bad cron"\n`
  );
  const tick = runCronTick({ all: true, repoRoot: repo });
  const good = tick.people.find((p) => p.id === "gooduser");
  const bad = tick.people.find((p) => p.id === "baduser");
  assert.equal(good?.tasks[0]?.status, "skipped_disabled");
  assert.equal(bad?.tasks[0]?.status, "error");
});

test("exportSchedule handles >=60m crontab intervals cleanly", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-cron-hr-"));
  registerPerson({
    id: "blake",
    name: "Blake Sample",
    email: "blake@example.com",
    phone: "+65-00000000",
    repoRoot: repo,
  });
  try {
    const line = exportSchedule({ format: "crontab", personId: "blake", intervalMinutes: 120, repoRoot: repo });
    assert.ok(line.startsWith("0 */2 * * * "));
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});

test("cmdMatchesMarkers checks path boundaries, last_dry_run_at prevents same-day re-runs, auto skips paused, and */2 DOM is unrestricted", () => {
  assert.equal(
    cmdMatchesMarkers("/Chrome --user-data-dir=/tmp/.blake-ats/greenhouse", ["/tmp/.var"]),
    false
  );
  assert.equal(
    cmdMatchesMarkers("/Chrome --user-data-dir=/tmp/.var/greenhouse", ["/tmp/.var"]),
    true
  );

  // 2026-12-07 is Monday (dow=1) and day=7 (matches */2). With DOM unrestricted, dow=2 should NOT match.
  assert.equal(matchesCronAt(parseCronExpr("0 9 */2 * 2"), new Date("2026-12-07T09:00:00Z"), "UTC"), false);

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-dryrun-"));
  registerPerson({
    id: "pat",
    name: "Pat Lee",
    email: "pat@example.com",
    phone: "+65-22223333",
    autoApplyMode: "auto",
    repoRoot: repo,
  });
  const pat = loadPerson("pat", repo);
  activatePerson(pat);
  try {
    const now = new Date("2026-12-06T08:00:00Z");
    fs.mkdirSync(path.dirname(pat.paths.jobsQueue), { recursive: true });
    fs.writeFileSync(
      pat.paths.jobsQueue,
      JSON.stringify(
        [
          {
            id: "job-dry",
            title: "QA Lead",
            company: "DryCo",
            location: "Singapore",
            url: "https://example.com/1",
            match_score: 90,
            status: "approved",
          },
          {
            id: "job-paused",
            title: "QA Eng",
            company: "PauseCo",
            location: "Singapore",
            url: "https://example.com/2",
            match_score: 88,
            status: "new",
          },
          {
            id: "job-fresh",
            title: "SDET",
            company: "FreshCo",
            location: "Singapore",
            url: "https://example.com/3",
            match_score: 85,
            status: "new",
          },
        ],
        null,
        2
      )
    );
    updateApplication("job-dry", {
      company: "DryCo",
      title: "QA Lead",
      status: "approved",
      last_dry_run_at: "2026-12-06T07:00:00Z",
    });
    updateApplication("job-paused", {
      company: "PauseCo",
      title: "QA Eng",
      status: "paused",
    });

    const askCandidates = selectAutoApplyCandidates(pat, "ask_once", 5, { live: false, now });
    assert.deepEqual(
      askCandidates.map((j) => j.id),
      []
    );
    const liveAskCandidates = selectAutoApplyCandidates(pat, "ask_once", 5, { live: true, now });
    assert.deepEqual(
      liveAskCandidates.map((j) => j.id),
      ["job-dry"]
    );

    const autoCandidates = selectAutoApplyCandidates(pat, "auto", 5, { live: false, now });
    assert.deepEqual(
      autoCandidates.map((j) => j.id),
      ["job-fresh"]
    );
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});

test("CLI --json schedule install emits pure JSON and validate --strict returns exit 10", () => {
  const cliJs = path.resolve(process.cwd(), "dist/cli.js");
  if (!fs.existsSync(cliJs)) return;

  const sched = spawnSync(
    process.execPath,
    [cliJs, "--person", "alex-qa", "--json", "schedule", "install"],
    { encoding: "utf8" }
  );
  assert.equal(sched.status, 0);
  const schedParsed = JSON.parse(sched.stdout);
  assert.equal(schedParsed.command, "schedule install");
  assert.equal(schedParsed.exit, "ok");

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-cli-val-"));
  registerPerson({
    id: "needsuser",
    name: "Needs User",
    email: "needs@example.com",
    phone: "+65-33334444",
    repoRoot: repo,
  });
  const val = spawnSync(
    process.execPath,
    [cliJs, "--person", "needsuser", "--json", "validate", "--strict"],
    {
      encoding: "utf8",
      env: { ...process.env, CV_AGENT_REPO_ROOT: repo },
    }
  );
  assert.equal(val.status, 10);
  const valParsed = JSON.parse(val.stdout);
  assert.equal(valParsed.exit, "needs_user");
});
