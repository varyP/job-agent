import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activatePerson, loadPerson } from "./context.js";
import { registerPerson } from "./register.js";

test("registerPerson creates full scaffold, rejects duplicates without --force, and fails strict validation on stub", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-reg-"));
  const res = registerPerson({
    id: "bob",
    name: "Bob Lim",
    email: "bob@example.com",
    phone: "+65-99990000",
    titles: ["Staff iOS Engineer"],
    keywords: ["Swift", "SwiftUI"],
    repoRoot: repo,
  });

  try {
    assert.equal(res.person, "bob");
    assert.equal(res.validation.ok, false);
    assert.ok(res.validation.errors.some((e) => e.includes("needs_user")));
    assert.ok(fs.existsSync(path.join(repo, "agents/bob/agent.yaml")));
    assert.ok(fs.existsSync(path.join(repo, "agents/bob/cv/profile.yaml")));
    assert.ok(fs.existsSync(path.join(repo, "agents/bob/memory/preferences.yaml")));
    assert.ok(fs.existsSync(path.join(repo, "agents/bob/memory/applications/README.md")));

    assert.throws(
      () =>
        registerPerson({
          id: "bob",
          name: "Bob Lim",
          email: "bob@example.com",
          phone: "+65-99990000",
          repoRoot: repo,
        }),
      /already exists/
    );
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});
