import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answerForLabel, validateResumePdfPath } from "./fill-common.js";

// Guards the two field-mapping bugs observed on the Aster/Lever form:
// "Full name" and "Current location" were left empty.

test("Full name maps to the full legal name", () => {
  assert.equal(answerForLabel("Full name"), "Alex Example");
  assert.equal(answerForLabel("Your name"), "Alex Example");
  assert.equal(answerForLabel("Legal name"), "Alex Example");
});

test("Current location maps to Singapore", () => {
  assert.equal(answerForLabel("Current location"), "Singapore");
  assert.equal(answerForLabel("City"), "Singapore");
});

test("First/Last name still take precedence over the generic full-name rule", () => {
  assert.equal(answerForLabel("First name"), "Alex");
  assert.equal(answerForLabel("Last name"), "Example");
  assert.equal(answerForLabel("Surname"), "Example");
});

test("Unrelated name-like fields are not force-filled with the full name", () => {
  assert.equal(answerForLabel("Username"), null);
  assert.equal(answerForLabel("Company name"), null);
});

test("Chinese proficiency maps to None for Lever select/radio", () => {
  assert.equal(
    answerForLabel("What is your level of proficiency in Chinese?", true),
    "None"
  );
});

test("validateResumePdfPath rejects non-PDF extensions and missing files", () => {
  const badExt = validateResumePdfPath("/tmp/cv.txt");
  assert.equal(badExt.ok, false);
  assert.match(badExt.reason ?? "", /\.pdf/);

  const missing = validateResumePdfPath("/tmp/does-not-exist-alex-qa.pdf");
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "file missing");
});

test("validateResumePdfPath accepts a real PDF with %PDF- header", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alex-pdf-"));
  const pdfPath = path.join(dir, "cv.pdf");
  fs.writeFileSync(pdfPath, "%PDF-1.7\n%EOF");
  const ok = validateResumePdfPath(pdfPath);
  assert.equal(ok.ok, true);
  assert.equal(ok.absolutePath, pdfPath);
  assert.ok((ok.sizeBytes ?? 0) > 0);
});

test("answerForLabel adapts name, location, and sponsorship=false for a different person", async () => {
  const { activatePerson, loadPerson } = await import("../../person/context.js");
  const { registerPerson } = await import("../../person/register.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-fill-"));
  try {
    registerPerson({
      id: "alex",
      name: "Alex Chen",
      email: "alex@example.com",
      phone: "+1-5550001111",
      location: "San Francisco",
      country: "United States",
      requiresSponsorship: false,
      repoRoot: repo,
    });
    assert.equal(answerForLabel("Full name"), "Alex Chen");
    assert.equal(answerForLabel("First name"), "Alex");
    assert.equal(answerForLabel("Last name"), "Chen");
    assert.equal(answerForLabel("Current location"), "San Francisco");
    assert.equal(answerForLabel("Will you now or in the future require sponsorship?", true), "No");
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});
