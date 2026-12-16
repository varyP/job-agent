import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { artifactPolicy } from "./artifact-policy.js";
import { loadPerson } from "./context.js";
import { registerPerson } from "./register.js";
import type { Profile } from "../types.js";

test("golden: alex-qa artifactPolicy preserves required and legacy forbidden strings", () => {
  const alex = loadPerson("alex-qa");
  const profile = parseYaml(fs.readFileSync(alex.paths.profile, "utf8")) as Profile;
  const policy = artifactPolicy(alex);
  assert.deepEqual(policy.required, [
    profile.personal.name,
    profile.personal.email,
    profile.personal.phone,
  ]);
  for (const s of ["Blake Sample", "blake.sample", "blakesample", "Web3", "iOS Engineer", "Sample Exchange"]) {
    assert.ok(policy.forbidden.includes(s), `Expected forbidden string: ${s}`);
  }
});

test("registering a second person automatically adds their identity to other people's forbidden list", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-policy-"));
  fs.mkdirSync(path.join(repo, "agents/alex-qa/cv"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "agents/alex-qa/agent.yaml"),
    `schema: cv-agent/v2\nid: alex-qa\nname: Alex\nowner: Alex Example\nexpected_name: Alex Example\nartifact_policy:\n  forbidden_strings: ["Sample Exchange"]\n`
  );
  fs.writeFileSync(
    path.join(repo, "agents/alex-qa/cv/profile.yaml"),
    `agent_id: alex-qa\npersonal:\n  name: Alex Example\n  email: alex@example.com\n  phone: "+65-11111111"\n  location: Singapore\nsummary: QA\nexperience: []\n`
  );

  registerPerson({
    id: "alice",
    name: "Alice Tan",
    email: "alice.tan@example.com",
    phone: "+65-22222222",
    repoRoot: repo,
  });

  const alexPolicy = artifactPolicy(loadPerson("alex-qa", repo));
  assert.ok(alexPolicy.forbidden.includes("Alice Tan"));
  assert.ok(alexPolicy.forbidden.includes("alice.tan"));
  assert.ok(!alexPolicy.forbidden.includes("Alex Example"));

  const alicePolicy = artifactPolicy(loadPerson("alice", repo));
  assert.ok(alicePolicy.required.includes("Alice Tan"));
  assert.ok(alicePolicy.forbidden.includes("Alex Example"));
});
