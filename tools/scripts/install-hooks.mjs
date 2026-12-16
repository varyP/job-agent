// Runs on `npm install`. Turns on the check that keeps personal data out of this repo.
import { spawnSync } from "node:child_process";
const res = spawnSync("git", ["config", "core.hooksPath", ".githooks"], { stdio: "ignore" });
if (res.status !== 0) console.warn("Not a git checkout: the private-data check is not installed.");
