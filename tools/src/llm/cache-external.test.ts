import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { readCache, writeCache } from "./cache.js";
import { llmComplete } from "./provider.js";
import { listPendingLlmRequests, submitLlmAnswer } from "./requests.js";
import { activatePerson, loadPerson } from "../person/context.js";
import { registerPerson } from "../person/register.js";
import { recordLlmCall } from "../orchestrate/ledger.js";
import {
  HUMAN_ONLY_QUESTION_RE,
  hasProfilePath,
  isAnswerGroundedInProfile,
  resolveUnknownRequiredField,
} from "../apply/ats/resolve-unknown.js";
import { todayLlmCalls } from "../orchestrate/ledger.js";

test("llmComplete hits cache, enforces daily call budget, and queues external requests", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-llm-"));
  registerPerson({
    id: "alice",
    name: "Alice Tan",
    email: "alice@example.com",
    phone: "+65-11112222",
    llmProvider: "external",
    repoRoot: repo,
  });

  try {
    const person = loadPerson("alice", repo);
    person.manifest.llm.daily_call_cap = 1;
    const schema = z.object({ answer: z.string(), grounded_in: z.array(z.string()) });

    // 1. Deferred in external mode
    const r1 = await llmComplete(person, {
      task: "screening_answer",
      cacheKey: "q1-hash",
      prompt: "Where are you based?",
      schema,
      maxOutputTokens: 100,
      context: { question: "Where are you based?" },
    });
    assert.equal(r1.status, "deferred");
    const pending = listPendingLlmRequests(person);
    assert.equal(pending.length, 1);

    // 2. Submitting invalid JSON fails schema; valid JSON caches it
    assert.throws(() => submitLlmAnswer(person, pending[0].id, { answer: "" }));
    submitLlmAnswer(person, pending[0].id, {
      answer: "Singapore",
      grounded_in: ["personal.location"],
    });
    assert.equal(listPendingLlmRequests(person).length, 0);

    // 3. Replaying hits cache without counting toward budget
    const r2 = await llmComplete(person, {
      task: "screening_answer",
      cacheKey: "q1-hash",
      prompt: "Where are you based?",
      schema,
      maxOutputTokens: 100,
      context: {},
    });
    assert.equal(r2.status, "ok");
    if (r2.status === "ok") {
      assert.equal(r2.source, "cache");
      assert.equal(r2.value.answer, "Singapore");
    }

    // 4. Budget exhausted returns unavailable
    recordLlmCall(person, 1);
    const r3 = await llmComplete(person, {
      task: "screening_answer",
      cacheKey: "q2-hash",
      prompt: "Another question?",
      schema,
      maxOutputTokens: 100,
      context: {},
    });
    assert.equal(r3.status, "unavailable");
    if (r3.status === "unavailable") {
      assert.equal(r3.reason, "budget");
    }

    // Direct cache write/read sanity
    writeCache(person.paths.llmCacheDir, "tailor_select", "k1", "test", { ok: true });
    assert.deepEqual(readCache<{ ok: boolean }>(person.paths.llmCacheDir, "tailor_select", "k1")?.value, {
      ok: true,
    });
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});

test("hasProfilePath verifies grounded profile paths accurately", () => {
  const profile = {
    agent_id: "x",
    personal: { name: "A", email: "a@b.c", phone: "+1", location: "Singapore" },
    summary: "Eng",
    experience: [
      {
        company: "Acme",
        title: "Staff",
        dates: { start: "2020-01", end: null },
        location: "SG",
        bullets: ["Built things"],
      },
    ],
  };
  assert.equal(hasProfilePath(profile, "personal.location"), true);
  assert.equal(hasProfilePath(profile, "experience[0].company"), true);
  assert.equal(hasProfilePath(profile, "experience[2].company"), false);
  assert.equal(hasProfilePath(profile, "personal.nonexistent"), false);
  assert.equal(hasProfilePath(profile, "personal.constructor"), false);
  assert.equal(hasProfilePath(profile, "__proto__"), false);
  assert.equal(isAnswerGroundedInProfile(profile, "Singapore", ["personal.location"]), true);
  assert.equal(isAnswerGroundedInProfile(profile, "Yes, I hold an EP", ["personal.location"]), false);
});

test("resolveUnknownRequiredField keeps visa/salary questions out of LLM and provider errors count toward cap", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-llm-budget-"));
  const prevUrl = process.env.MUSE_BASE_URL;
  try {
    registerPerson({
      id: "bob",
      name: "Bob Tan",
      email: "bob@example.com",
      phone: "+65-11112222",
      llmProvider: "muse",
      repoRoot: repo,
    });
    const person = loadPerson("bob", repo);
    activatePerson(person);

    // Visa / salary never reach LLM even when external queue is active
    const visa = await resolveUnknownRequiredField("Do you require visa sponsorship?");
    assert.equal(visa.field, null);
    assert.equal(visa.deferredRequestId, undefined);

    // Simulated failed HTTP provider attempt still increments daily budget
    process.env.MUSE_BASE_URL = "http://127.0.0.1:1"; // connection refused immediately
    const res = await llmComplete(person, {
      task: "screening_answer",
      cacheKey: "fail-key",
      prompt: "test",
      schema: z.object({ answer: z.string(), grounded_in: z.array(z.string()) }),
      maxOutputTokens: 50,
      context: {},
    });
    assert.equal(res.status, "unavailable");
    assert.equal(todayLlmCalls(person), 1);
  } finally {
    if (prevUrl === undefined) delete process.env.MUSE_BASE_URL;
    else process.env.MUSE_BASE_URL = prevUrl;
    activatePerson(loadPerson("alex-qa"));
  }
});

test("HUMAN_ONLY_QUESTION_RE catches authorization/stem questions and isAnswerGroundedInProfile checks all content tokens", () => {
  const humanQuestions = [
    "Are you legally authorized to work in the United States?",
    "Work authorization status",
    "Do you have a disability?",
    "What is your ethnicity?",
    "Are you willing to relocate?",
    "What is your nationality?",
    "Have you ever been convicted of a felony?",
    "Are you authorised to work in Singapore?",
  ];
  for (const q of humanQuestions) {
    assert.equal(HUMAN_ONLY_QUESTION_RE.test(q), true, `Expected human-only match for: ${q}`);
  }
  assert.equal(HUMAN_ONLY_QUESTION_RE.test("How many years of Playwright experience do you have?"), false);

  const profile = {
    agent_id: "x",
    personal: { name: "Alice Tan", email: "alice@example.com", phone: "+65-11112222", location: "Singapore" },
    summary: "QA Engineer",
    experience: [],
    education: [],
    skills: {},
    target: { roles: ["QA"], locations: ["Singapore"], min_salary: 0 },
  } as any;

  assert.equal(
    isAnswerGroundedInProfile(profile, "Yes, authorized to work in Singapore", ["personal.location"]),
    false
  );
  assert.equal(
    isAnswerGroundedInProfile(profile, "Singapore", ["personal.location"]),
    true
  );
});
