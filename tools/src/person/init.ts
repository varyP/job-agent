import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveRepoRoot } from "./env.js";
import { registerPerson, type RegisterPersonOptions, type RegisterPersonResult } from "./register.js";

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`git ${args[0]} failed in ${cwd}: ${res.stderr.trim()}`);
  return res.stdout;
}

/**
 * Make `agents/` its own git repo. The tool repo ignores the folder, and git never adds files
 * from a nested repo to the outer one, so profiles stay tracked but never reach the shared repo.
 * The nested repo needs its own ignore file: the outer rules do not apply inside it.
 */
export function ensureProfileRepo(repoRoot: string): string {
  const agentsDir = path.join(repoRoot, "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  const ignoreFile = path.join(agentsDir, ".gitignore");
  if (!fs.existsSync(ignoreFile)) {
    fs.copyFileSync(path.join(repoRoot, "tools/templates/agents.gitignore"), ignoreFile);
  }
  if (!fs.existsSync(path.join(agentsDir, ".git"))) git(agentsDir, ["init", "-q", "-b", "main"]);
  return agentsDir;
}

export interface InitPersonResult extends RegisterPersonResult {
  profileRepo: string;
}

export function initPerson(opts: RegisterPersonOptions): InitPersonResult {
  const agentsDir = ensureProfileRepo(opts.repoRoot ?? resolveRepoRoot());
  const res = registerPerson(opts);
  git(agentsDir, ["add", ".gitignore", opts.id]);
  // Use the person's own details so this works before `git config` is set up.
  git(agentsDir, [
    "-c", `user.name=${opts.name}`,
    "-c", `user.email=${opts.email}`,
    "commit", "-q", "-m", `Set up ${opts.id}`,
  ]);
  return { ...res, profileRepo: agentsDir };
}
