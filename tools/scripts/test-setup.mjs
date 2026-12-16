// Runs before each test file: a temporary repo root with invented people, so tests never
// read or write real profiles. HOME is temporary too, because browser profiles live there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tools = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!process.env.CV_AGENT_TEST_ROOT) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cv-agent-test-"));
  fs.symlinkSync(tools, path.join(root, "tools"));
  process.env.CV_AGENT_TEST_ROOT = root;
  process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
}
const own = path.join(process.env.CV_AGENT_TEST_ROOT, String(process.pid));
fs.mkdirSync(path.join(own, "home"), { recursive: true });
fs.symlinkSync(tools, path.join(own, "tools"));
fs.cpSync(path.join(tools, "fixtures/agents"), path.join(own, "agents"), { recursive: true });
process.env.CV_AGENT_REPO_ROOT = own;
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  const cache = { darwin: "Library/Caches", win32: "AppData/Local" }[process.platform] ?? ".cache";
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(os.homedir(), cache, "ms-playwright");
}
process.env.HOME = path.join(own, "home");
for (const k of Object.keys(process.env)) {
  if (/^CV_AGENT_(ID|LIVE_ADAPTER|LINKEDIN_SEARCH)$/.test(k)) delete process.env[k];
}
