import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activatePerson, loadPerson } from "./context.js";
import { resolveRepoRoot } from "./env.js";
import { initPerson } from "./init.js";

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

test("initPerson tracks the profile privately, ignores secrets, and keeps both out of the tool repo", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-init-"));
  fs.mkdirSync(path.join(repo, "tools/templates"), { recursive: true });
  fs.copyFileSync(
    path.join(resolveRepoRoot(), "tools/templates/agents.gitignore"),
    path.join(repo, "tools/templates/agents.gitignore")
  );
  fs.writeFileSync(path.join(repo, ".gitignore"), "/agents/\n");
  git(repo, "init", "-q");

  try {
    initPerson({ id: "casey", name: "Casey Demo", email: "casey@example.com", phone: "+65-00000000", repoRoot: repo });
    const agents = path.join(repo, "agents");
    for (const f of ["site_accounts.yaml", "answers.yaml", "easy_apply.yaml"]) {
      fs.writeFileSync(path.join(agents, "casey/memory", f), "secret: 1\n");
    }
    fs.writeFileSync(path.join(agents, "casey/memory/applications/job-1.yaml"), "job_id: job-1\n");
    git(agents, "add", "-A");
    const tracked = git(agents, "ls-files").stdout;
    assert.match(tracked, /casey\/cv\/profile\.yaml/);
    assert.match(tracked, /casey\/memory\/applications\/job-1\.yaml/);
    assert.doesNotMatch(tracked, /memory\/(site_accounts|answers|easy_apply)\.yaml$/m);
    assert.doesNotMatch(tracked, /output\//);

    git(repo, "add", "-A");
    // Git reports success here but adds nothing, so check the index and not the exit code.
    git(repo, "add", "-f", "agents/casey/cv/profile.yaml");
    assert.doesNotMatch(git(repo, "ls-files").stdout, /^agents\//m);
  } finally {
    activatePerson(loadPerson("alex-qa"));
  }
});
