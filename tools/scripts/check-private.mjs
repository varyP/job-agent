// Fails when the shared tool repo contains personal data. Used by the pre-push hook and by CI.
// It reports the file and line, never the value it found.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const git = (...args) => {
  // The pre-push hook sets GIT_DIR; -C must win.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k)));
  const res = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(res.stderr.trim());
  return res.stdout;
};
const problems = [];

const files = git("ls-files", "-z").split("\0").filter(Boolean);
for (const f of files) {
  if (f === "agents" || f.startsWith("agents/")) problems.push(`${f}: profiles must not be in this repo`);
  if (/\.(pdf|docx?)$/i.test(f)) problems.push(`${f}: documents are not allowed here`);
}

// Details of the real people on this computer. CI has none, so it runs the general rules only.
const mine = [];
const agentsDir = path.join(root, "agents");
for (const id of fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []) {
  const profile = path.join(agentsDir, id, "cv/profile.yaml");
  if (!fs.existsSync(profile)) continue;
  const text = fs.readFileSync(profile, "utf8").split(/^(?:summary|skills|experience):/m)[0];
  for (const key of ["name", "email", "phone", "linkedin"]) {
    const value = text.match(new RegExp(`^\\s+${key}:\\s*["']?([^"'\\n#]+)`, "m"))?.[1]?.trim();
    if (value && value.length >= 5) mine.push(value.toLowerCase());
  }
}

const EMAIL = /[\w.+-]+@([\w-]+\.)+[a-z]{2,}/gi;
const SAFE_EMAIL = /@(example\.(com|org)|users\.noreply\.github\.com)$/i;
const PHONE = /\+\d{1,3}[\s-]?\d{4}[\s-]?\d{4}\b/g;
const SAFE_PHONE = /^\+\d{1,3}(0{8}|1{8}|2{8}|12345678|99990000|11112222|22223333|33334444)$/;
for (const f of files) {
  const abs = path.join(root, f);
  if (f.endsWith("package-lock.json") || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
  const body = fs.readFileSync(abs);
  if (body.includes(0)) continue;
  body.toString("utf8").split("\n").forEach((line, i) => {
    const at = `${f}:${i + 1}`;
    if (mine.some((v) => line.toLowerCase().includes(v))) problems.push(`${at}: matches a real profile`);
    if ((line.match(EMAIL) ?? []).some((e) => !SAFE_EMAIL.test(e))) problems.push(`${at}: email address`);
    if ((line.match(PHONE) ?? []).some((p) => !SAFE_PHONE.test(p.replace(/[\s-]/g, "")))) problems.push(`${at}: phone number`);
  });
}

// Commits carry an email too.
let range = ["HEAD"];
try { git("rev-parse", "--verify", "-q", "origin/main"); range = ["origin/main..HEAD"]; } catch { /* first push */ }
const authors = git("log", "--format=%h %ae %ce", ...range).split("\n").filter(Boolean);
for (const line of authors) {
  const [sha, ...emails] = line.split(" ");
  if (emails.some((e) => !/(@users\.noreply\.github\.com|^noreply@github\.com)$/i.test(e))) {
    problems.push(`commit ${sha}: use your GitHub noreply email (git config user.email <id>+<login>@users.noreply.github.com)`);
  }
}

if (problems.length) {
  console.error(`Personal data check failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`Personal data check passed (${files.length} files).`);
