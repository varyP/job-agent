import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findApplication,
  formatApplicationTable,
  listApplications,
  loadApplication,
  shouldSkipApplication,
  updateApplication,
} from "./applications.js";
import type { ApplicationRecord } from "../types.js";

function tmpDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alex-qa-apps-"));
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}

function quiet<T>(fn: () => T): T {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
  }
}

test("listApplications sorts by status, company, title and reads .yml", () => {
  const dir = tmpDir({
    "a.yaml": "job_id: a\ncompany: Zeta\ntitle: Eng\nstatus: paused\n",
    "b.yml": "job_id: b\ncompany: alpha\ntitle: Eng\nstatus: submitted\n",
    "c.yaml": "job_id: c\ncompany: Beta\ntitle: Eng\nstatus: submitted\n",
    "notes.txt": "ignored",
  });
  const ids = listApplications(dir).map((r) => r.job_id);
  assert.deepEqual(ids, ["b", "c", "a"]);
});

test("listApplications coerces unquoted numeric job_id", () => {
  const dir = tmpDir({ "8256027.yaml": "job_id: 8256027\ncompany: Stripe\nstatus: submitted\n" });
  const [rec] = listApplications(dir);
  assert.equal(rec.job_id, "8256027");
  assert.equal(typeof rec.job_id, "string");
});

test("listApplications tolerates null fields and skips malformed files", () => {
  const dir = tmpDir({
    "a.yaml": "job_id: a\ncompany: Acme\ntitle: null\nstatus: null\n",
    "b.yaml": "job_id: b\ncompany: Acme\ntitle: QA Lead\nstatus: asked\n",
    "list.yaml": "- not\n- a mapping\n",
    "nocompany.yaml": "job_id: x\ncompany: null\nstatus: asked\n",
    "broken.yaml": "job_id: [unclosed\n",
  });
  const records = quiet(() => listApplications(dir));
  assert.deepEqual(
    records.map((r) => r.job_id),
    ["b", "a"]
  );
  const table = formatApplicationTable(records);
  assert.match(table, /Total: 2 records/);
  assert.ok(!table.includes("null"));
});

test("listApplications filters by status and applicant (case-insensitive)", () => {
  const dir = tmpDir({
    "a.yaml": "job_id: a\ncompany: A\nstatus: submitted\napplicant: blake\n",
    "b.yaml": "job_id: b\ncompany: B\nstatus: submitted\napplicant: alex\n",
    "c.yaml": "job_id: c\ncompany: C\nstatus: paused\napplicant: Blake\n",
    "d.yaml": "job_id: d\ncompany: D\nstatus: submitted\n",
  });
  assert.deepEqual(
    listApplications(dir, { applicant: "BLAKE" }).map((r) => r.job_id),
    ["a", "c"]
  );
  assert.deepEqual(
    listApplications(dir, { status: "submitted", applicant: "blake" }).map((r) => r.job_id),
    ["a"]
  );
  assert.deepEqual(
    listApplications(dir, { status: "submitted" }).map((r) => r.job_id),
    ["a", "b", "d"]
  );
});

test("formatApplicationTable separator spans the widest row", () => {
  const records = [
    { job_id: "airwallex-staff-ios-global-payments", company: "Airwallex", status: "approved", title: "Staff" },
    { job_id: "1", company: "B", status: "submitted" },
  ] as ApplicationRecord[];
  const lines = formatApplicationTable(records).split("\n");
  const width = Math.max(lines[0].length, lines[2].length, lines[3].length);
  assert.equal(lines[1], "-".repeat(width));
  assert.equal(lines[2].indexOf("approved"), lines[0].indexOf("status"));
});

test("formatApplicationTable does not crash on non-string fields", () => {
  const records = [
    { job_id: 42, company: null, status: undefined, title: 7 },
  ] as unknown as ApplicationRecord[];
  assert.doesNotThrow(() => formatApplicationTable(records));
});

test("updateApplication keeps terminal statuses unless forced", () => {
  const dir = tmpDir({});
  for (const terminal of ["submitted", "declined", "parked", "referral"] as const) {
    const id = `job-${terminal}`;
    updateApplication(id, { company: "Acme", status: terminal }, { dir });
    const kept = quiet(() =>
      updateApplication(id, { company: "Acme", status: "dry_run", screenshots: ["s.png"] }, { dir })
    );
    assert.equal(kept.status, terminal);
    assert.deepEqual(kept.screenshots, ["s.png"]);
    assert.equal(quiet(() => updateApplication(id, { company: "Acme", status: "paused" }, { dir })).status, terminal);
    assert.equal(loadApplication(id, dir)?.status, terminal);
    const forced = updateApplication(id, { company: "Acme", status: "paused" }, { dir, force: true });
    assert.equal(forced.status, "paused");
  }
});

test("updateApplication allows normal progressions", () => {
  const dir = tmpDir({});
  assert.equal(updateApplication("x", { company: "Acme" }, { dir }).status, "dry_run");
  assert.equal(updateApplication("x", { company: "Acme", status: "paused" }, { dir }).status, "paused");
  assert.equal(updateApplication("x", { company: "Acme", status: "submitted" }, { dir }).status, "submitted");
  // patch without status (screenshot merge after finalize) keeps submitted
  assert.equal(updateApplication("x", { company: "Acme", screenshots: ["a"] }, { dir }).status, "submitted");
  // referral -> submitted is a terminal-to-terminal move and is allowed
  updateApplication("y", { company: "Acme", status: "referral" }, { dir });
  assert.equal(updateApplication("y", { company: "Acme", status: "submitted" }, { dir }).status, "submitted");
});

test("findApplication matches by id, URL, then company + title", () => {
  const dir = tmpDir({
    "grab-lead-ios-sg.yaml":
      "job_id: grab-lead-ios-sg\ncompany: Grab\ntitle: Lead Software Engineer, Mobile (iOS)\nstatus: submitted\n",
    "8282169.yaml":
      "job_id: '8282169'\ncompany: Stripe\ntitle: EM\nexternal_url: https://stripe.com/jobs/8282169/\nstatus: approved\n",
  });
  assert.equal(findApplication({ jobId: "8282169" }, dir)?.job_id, "8282169");
  assert.equal(
    findApplication({ jobId: "li-1", externalUrl: "https://Stripe.com/jobs/8282169?src=li" }, dir)?.job_id,
    "8282169"
  );
  assert.equal(
    findApplication({ jobId: "li-2", company: "grab", title: "Lead Software Engineer - Mobile iOS" }, dir)?.job_id,
    "grab-lead-ios-sg"
  );
  assert.equal(findApplication({ jobId: "nope", company: "Grab", title: "Other" }, dir), null);
});

test("shouldSkipApplication: handled statuses skip, runnable ones do not", () => {
  for (const s of ["submitted", "declined", "parked", "asked", "referral"]) {
    assert.equal(shouldSkipApplication(s), true, s);
  }
  for (const s of ["paused", "dry_run", "failed", "approved", "cv_ready", undefined]) {
    assert.equal(shouldSkipApplication(s), false, String(s));
  }
});

test("updateApplication auto-populates applicant and keeps person directories isolated", async () => {
  const { loadPerson } = await import("../person/context.js");
  const dir = tmpDir({});
  const rec = updateApplication("auto-app", { company: "Stripe", status: "asked" }, { dir });
  assert.equal(rec.applicant, "alex");

  // Alex's tracker should not see Blake's migrated records (e.g. Stripe 8256027)
  const alex = loadPerson("alex-qa");
  const blake = loadPerson("blake");
  assert.equal(findApplication({ jobId: "8256027" }, alex.paths.applicationsDir), null);
  assert.equal(findApplication({ jobId: "8256027" }, blake.paths.applicationsDir)?.applicant, "blake");
});

test("updateApplication preserves approved/cv_ready on dry_run and rejects path traversal ids", () => {
  const dir = tmpDir({});
  updateApplication("app-1", { company: "Stripe", status: "approved" }, { dir });
  const afterDry = updateApplication("app-1", { company: "Stripe", status: "dry_run" }, { dir });
  assert.equal(afterDry.status, "approved");
  assert.throws(() => updateApplication("../../escape", { company: "Evil", status: "asked" }, { dir }), /unsafe path/);
});
