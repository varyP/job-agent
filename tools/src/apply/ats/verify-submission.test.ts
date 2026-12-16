import test from "node:test";
import assert from "node:assert/strict";
import { matchSubmissionSignals } from "./verify-submission.js";

// Guards the Aster/Lever false positive: the CV-upload "Success!" toast matched
// body_success while the page was still on /apply.

const LEVER_APPLY = "https://jobs.lever.co/aster/1234-abcd/apply";

test("Lever 'Success!' toast on the /apply form is NOT a confirmation", () => {
  const r = matchSubmissionSignals(LEVER_APPLY, "Success! Resume uploaded", "lever", {
    originalUrl: LEVER_APPLY,
  });
  assert.equal(r.confirmed, false);
});

test("same /apply URL with extra query params is still the form", () => {
  const r = matchSubmissionSignals(`${LEVER_APPLY}?source=li`, "Success!", "lever", {
    originalUrl: LEVER_APPLY,
  });
  assert.equal(r.confirmed, false);
});

test("Lever /thanks redirect confirms", () => {
  const r = matchSubmissionSignals(
    "https://jobs.lever.co/aster/1234-abcd/thanks",
    "Thank you for applying",
    "lever",
    { originalUrl: LEVER_APPLY }
  );
  assert.equal(r.confirmed, true);
  assert.match(r.evidence, /url_/);
});

test("redirect to a login page does NOT confirm", () => {
  const r = matchSubmissionSignals("https://jobs.lever.co/login", "Sign in", "lever", {
    originalUrl: LEVER_APPLY,
  });
  assert.equal(r.confirmed, false);
});

test("redirect to a captcha challenge page does NOT confirm", () => {
  const r = matchSubmissionSignals(
    "https://challenges.cloudflare.com/turnstile/v0/abc",
    "",
    "lever",
    { originalUrl: LEVER_APPLY }
  );
  assert.equal(r.confirmed, false);
});

test("redirect off the form with thank-you body confirms", () => {
  const r = matchSubmissionSignals(
    "https://jobs.lever.co/aster/1234-abcd",
    "Thank you for your application",
    "lever",
    { originalUrl: LEVER_APPLY }
  );
  assert.equal(r.confirmed, true);
});

test("manual confirm still works while on the form", () => {
  const r = matchSubmissionSignals(LEVER_APPLY, "", "lever", {
    originalUrl: LEVER_APPLY,
    manualConfirm: true,
  });
  assert.equal(r.confirmed, true);
  assert.equal(r.evidence, "external_page:manual_confirm");
});
