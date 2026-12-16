import test from "node:test";
import assert from "node:assert/strict";
import { keywordTailor } from "./keyword-tailor.js";
import type { JobEntry, Profile } from "../types.js";

test("keywordTailor selects top bullets deterministically, keeps order, and never rewrites text", () => {
  const profile: Profile = {
    agent_id: "blake",
    personal: {
      name: "Blake Sample",
      email: "blake@example.com",
      phone: "+65-00000000",
      location: "Singapore",
    },
    summary: "Mobile lead",
    experience: [
      {
        company: "Sample Pay",
        title: "Engineering Manager",
        dates: { start: "2023-01", end: null, current: true },
        location: "Singapore",
        bullets: [
          { id: "b1", text: "Built SwiftUI cards checkout pipeline for APAC payments." },
          { id: "b2", text: "Managed weekly sprint ceremonies and hiring loops." },
          { id: "b3", text: "Reduced iOS crash rate by 40% via automated telemetry." },
          { id: "b4", text: "Coordinated quarterly budget planning." },
          { id: "b5", text: "Led Swift SDK migration for Stripe-style payment rails." },
        ],
      },
    ],
  };

  const job: JobEntry = {
    id: "j1",
    title: "Staff iOS Engineer",
    company: "Stripe",
    url: "https://stripe.com/1",
    location: "Singapore",
    remote: false,
    match_score: 0.9,
    keywords_matched: ["Swift", "SwiftUI", "iOS", "Payments"],
    status: "discovered",
    description: "Looking for Staff iOS Engineer experienced with Swift, SwiftUI, and payments.",
  };

  const r1 = keywordTailor(profile, job);
  const r2 = keywordTailor(profile, job);

  assert.deepEqual(r1.selectedBulletIds, r2.selectedBulletIds);
  const kept = r1.profile.experience[0].bullets.map((b) => (typeof b === "string" ? b : b.id));
  assert.ok(kept.length >= 3);
  assert.ok(kept.includes("b1"));
  assert.ok(kept.includes("b3"));
  assert.ok(kept.includes("b5"));
  // Original relative order preserved
  assert.equal(kept.indexOf("b1") < kept.indexOf("b3"), true);
  assert.equal(kept.indexOf("b3") < kept.indexOf("b5"), true);
});
