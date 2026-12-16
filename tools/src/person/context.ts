import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { envFlag, resolveRepoRoot } from "./env.js";
import { parseAgentManifest, type AgentManifestV2, type ScheduleConfig } from "./manifest.js";

export const VALID_PERSON_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;

export interface PersonPaths {
  repoRoot: string;
  root: string;
  profile: string;
  profileSchema: string;
  sourcePdf?: string;
  preferences: string;
  answers: string;
  learnings: string;
  siteAccounts: string;
  inbox: string;
  applicationsDir: string;
  workflow: string;
  stopFile: string;
  outputRoot: string;
  runsDir: string;
  jobsQueue: string;
  baseCvTxt: string;
  mainTex?: string;
  llmCacheDir: string;
  llmRequestsDir: string;
  cronDir: string;
  homeRoot: string;
  browserProfile: string;
  atsProfilesRoot: string;
  linkedinStorageState: string;
}

export interface PersonContext {
  id: string;
  applicantKey: string;
  expectedName: string;
  manifest: AgentManifestV2;
  paths: PersonPaths;
}

export interface PersonSummary {
  id: string;
  name: string;
  expectedName: string;
  applicantKey: string;
  schedule: ScheduleConfig;
}

let currentPerson: PersonContext | null = null;
let pathBinder: ((paths: PersonPaths) => void) | null = null;

export function registerPathBinder(fn: (paths: PersonPaths) => void): void {
  pathBinder = fn;
}

export function assertValidPersonId(id: string): void {
  if (!VALID_PERSON_ID_RE.test(id)) {
    throw new Error(
      `Invalid person id "${id}": must match ${VALID_PERSON_ID_RE.source} (lowercase alphanumeric and hyphens, 2-32 chars)`
    );
  }
}

function expandHome(p: string): string {
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolveHomeRoot(id: string, manifest: AgentManifestV2): string {
  if (manifest.browser_root) {
    return path.resolve(expandHome(manifest.browser_root));
  }
  return path.join(os.homedir(), ".cv-agent", id);
}

export function buildPersonPaths(
  id: string,
  manifest: AgentManifestV2,
  repoRoot: string = resolveRepoRoot()
): PersonPaths {
  const root = path.join(repoRoot, "agents", id);
  const outputRoot = path.join(root, "output");
  const homeRoot = resolveHomeRoot(id, manifest);

  const localSchema = path.join(root, "cv/schema/profile.schema.json");
  const sharedSchema = path.join(repoRoot, "tools/schema/profile.schema.json");
  const profileSchema = fs.existsSync(localSchema) ? localSchema : sharedSchema;

  const localWorkflow = path.join(root, "harness/workflow.yaml");
  const defaultWorkflow = path.join(repoRoot, "tools/templates/workflow.default.yaml");
  const workflow = fs.existsSync(localWorkflow) ? localWorkflow : defaultWorkflow;

  const sourcePdf = manifest.cv.source_pdf
    ? path.resolve(root, manifest.cv.source_pdf)
    : undefined;

  const mainTex = manifest.cv.main_tex
    ? path.resolve(repoRoot, manifest.cv.main_tex)
    : undefined;

  return {
    repoRoot,
    root,
    profile: path.join(root, "cv/profile.yaml"),
    profileSchema,
    sourcePdf,
    preferences: path.join(root, "memory/preferences.yaml"),
    answers: path.join(root, "memory/answers.yaml"),
    learnings: path.join(root, "memory/learnings.yaml"),
    siteAccounts: path.join(root, "memory/site_accounts.yaml"),
    inbox: path.join(root, "memory/inbox.yaml"),
    applicationsDir: path.join(root, "memory/applications"),
    workflow,
    stopFile: path.join(root, "STOP"),
    outputRoot,
    runsDir: path.join(outputRoot, "runs"),
    jobsQueue: path.join(outputRoot, "jobs/queue.json"),
    baseCvTxt: path.join(outputRoot, "base-cv.txt"),
    mainTex,
    llmCacheDir: path.join(outputRoot, "llm-cache"),
    llmRequestsDir: path.join(outputRoot, "llm/requests"),
    cronDir: path.join(outputRoot, "cron"),
    homeRoot,
    browserProfile: path.join(homeRoot, "browser-profile"),
    atsProfilesRoot: path.join(homeRoot, "ats-profiles"),
    linkedinStorageState: path.join(homeRoot, "linkedin-state.json"),
  };
}

export function listPeople(repoRoot: string = resolveRepoRoot()): PersonSummary[] {
  const agentsDir = path.join(repoRoot, "agents");
  if (!fs.existsSync(agentsDir)) return [];
  const entries = fs.readdirSync(agentsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const people: PersonSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    if (!VALID_PERSON_ID_RE.test(entry.name)) continue;
    const manifestPath = path.join(agentsDir, entry.name, "agent.yaml");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = parseYaml(fs.readFileSync(manifestPath, "utf8"));
      const manifest = parseAgentManifest(raw);
      people.push({
        id: entry.name,
        name: manifest.name,
        expectedName: manifest.expected_name,
        applicantKey: manifest.applicant_key ?? entry.name,
        schedule: manifest.schedule,
      });
    } catch {
      // Skip malformed agent.yaml during discovery; loadPerson() will report explicitly.
    }
  }
  return people;
}

export function loadPerson(id: string, repoRoot: string = resolveRepoRoot()): PersonContext {
  assertValidPersonId(id);
  const manifestPath = path.join(repoRoot, "agents", id, "agent.yaml");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Person "${id}" is not registered (missing ${manifestPath})`);
  }
  const raw = parseYaml(fs.readFileSync(manifestPath, "utf8"));
  const manifest = parseAgentManifest(raw);
  if (manifest.id !== id) {
    throw new Error(`Manifest id "${manifest.id}" does not match directory "${id}"`);
  }
  const applicantKey = manifest.applicant_key ?? id;
  return {
    id,
    applicantKey,
    expectedName: manifest.expected_name,
    manifest,
    paths: buildPersonPaths(id, manifest, repoRoot),
  };
}

export function resolvePersonId(
  opts: { flag?: string; mutating?: boolean; repoRoot?: string } = {}
): string {
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const explicit = opts.flag?.trim() || envFlag("AGENT_ID")?.trim();
  if (explicit) {
    assertValidPersonId(explicit);
    return explicit;
  }

  const people = listPeople(repoRoot);
  if (opts.mutating && people.length > 1) {
    const ids = people.map((p) => p.id).join(", ");
    throw new Error(
      `${people.length} people are registered (${ids}). Pass --person <id> (or set CV_AGENT_ID) for mutating commands.`
    );
  }

  if (people.length > 0) {
    return people[0].id;
  }
  throw new Error("No people are registered yet. Run: cv-agent init <id> --name ... --email ... --phone ...");
}

export function activatePerson(ctx: PersonContext): PersonContext {
  currentPerson = ctx;
  pathBinder?.(ctx.paths);
  return ctx;
}

export function activePerson(): PersonContext {
  if (!currentPerson) {
    const id = resolvePersonId({});
    currentPerson = loadPerson(id);
    pathBinder?.(currentPerson.paths);
  }
  return currentPerson;
}
