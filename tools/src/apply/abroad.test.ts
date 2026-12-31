import { test } from "node:test";
import assert from "node:assert/strict";
import { abroadReason, answersFor } from "./easy-apply.js";

test("a job listed abroad is held unless the advert allows working from here", () => {
  assert.match(abroadReason("United States (Remote)", "Remote role on our QA team.") ?? "", /Singapore/);
  assert.equal(abroadReason("United States (Remote)", "Work from anywhere."), null);
  assert.equal(abroadReason("Singapore (Hybrid)", "Hybrid role."), null);
});

test("home-country visa and pay answers are not reused abroad", () => {
  const config = { answers: [{ match: /require sponsorship/i, answer: "Yes" }, { match: /jira/i, answer: "7" }] };
  assert.equal(answersFor("United States (Remote)", config).answers.length, 1);
  assert.equal(answersFor("Singapore", config).answers.length, 2);
});
