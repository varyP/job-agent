import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseAgentManifest } from "./manifest.js";
import {
  assertValidPersonId,
  listPeople,
  loadPerson,
  resolvePersonId,
} from "./context.js";

function makeTempRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-ctx-"));
  fs.mkdirSync(path.join(root, "agents/alex-qa"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "agents/alex-qa/agent.yaml"),
    `id: alex-qa\nowner: Alex Example\nexpected_name: Alex Example\nforbidden:\n  - Invent employers\n`
  );
  return root;
}

test("parseAgentManifest upgrades legacy v1 agent.yaml", () => {
  const m = parseAgentManifest({
    id: "alex-qa",
    owner: "Alex Example",
    expected_name: "Alex Example",
    forbidden: ["Rule 1", "Rule 2"],
  });
  assert.equal(m.schema, "cv-agent/v2");
  assert.equal(m.applicant_key, "alex-qa");
  assert.deepEqual(m.rules, ["Rule 1", "Rule 2"]);
  assert.equal(m.auto_apply.mode, "ask_once");
});

test("assertValidPersonId rejects path traversal and uppercase", () => {
  assert.throws(() => assertValidPersonId("../etc"));
  assert.throws(() => assertValidPersonId("Blake"));
  assert.throws(() => assertValidPersonId("a"));
  assertValidPersonId("blake-2");
});

test("resolvePersonId enforces explicit --person on mutating commands when 2+ people exist", () => {
  const repo = makeTempRepo();
  assert.equal(resolvePersonId({ repoRoot: repo, mutating: true }), "alex-qa");

  fs.mkdirSync(path.join(repo, "agents/blake"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "agents/blake/agent.yaml"),
    `schema: cv-agent/v2\nid: blake\nname: Blake\nowner: Blake Sample\nexpected_name: Blake Sample\n`
  );
  assert.equal(listPeople(repo).length, 2);

  // Read-only falls back to the first person
  assert.equal(resolvePersonId({ repoRoot: repo, mutating: false }), "alex-qa");
  // Mutating without explicit flag throws 
  assert.throws(
    () => resolvePersonId({ repoRoot: repo, mutating: true }),
    /Pass --person/
  );
  // Explicit flag works
  assert.equal(resolvePersonId({ repoRoot: repo, flag: "blake", mutating: true }), "blake");
});

test("no registered people gives a clear next step", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-empty-"));
  assert.throws(() => resolvePersonId({ repoRoot: repo }), /cv-agent init/);
});

test("browser_root overrides the default home folder", () => {
  const repo = makeTempRepo();
  fs.appendFileSync(path.join(repo, "agents/alex-qa/agent.yaml"), "browser_root: ~/.custom-home\n");
  assert.equal(loadPerson("alex-qa", repo).paths.homeRoot, path.join(os.homedir(), ".custom-home"));
});
