import path from "node:path";
import { resolveRepoRoot } from "./person/env.js";
import {
  activatePerson,
  loadPerson,
  registerPathBinder,
  resolvePersonId,
  type PersonPaths,
} from "./person/context.js";

export let REPO_ROOT = resolveRepoRoot();
export let PYTHON_DIR = path.join(REPO_ROOT, "tools/python");

export let AGENT_ROOT = "";
export let PROFILE_PATH = "";
export let PROFILE_SCHEMA_PATH = "";
export let SOURCE_PDF = "";
export let PREFERENCES_PATH = "";
export let ANSWERS_PATH = "";
export let LEARNINGS_PATH = "";
export let SITE_ACCOUNTS_PATH = "";
export let APPLICATIONS_DIR = "";
export let ATS_PROFILES_ROOT = "";
export let WORKFLOW_PATH = "";
export let STOP_FILE = "";
export let OUTPUT_ROOT = "";
export let RUNS_DIR = "";
export let JOBS_QUEUE = "";
export let BASE_CV_TXT = "";
export let MAIN_TEX = "";
export let BROWSER_PROFILE = "";
// Saved Playwright storageState used (read-only) to hand LinkedIn cookies to the
// Scrapling JD fetcher. Produced via `cv-agent enrich-jd --export-cookies`
// (which briefly opens the profile) — never the live locked profile.
export let LINKEDIN_STORAGE_STATE = "";
export let LLM_CACHE_DIR = "";
export let LLM_REQUESTS_DIR = "";
export let CRON_DIR = "";

export function bindPaths(p: PersonPaths): void {
  REPO_ROOT = p.repoRoot;
  PYTHON_DIR = path.join(p.repoRoot, "tools/python");
  AGENT_ROOT = p.root;
  PROFILE_PATH = p.profile;
  PROFILE_SCHEMA_PATH = p.profileSchema;
  SOURCE_PDF = p.sourcePdf ?? "";
  PREFERENCES_PATH = p.preferences;
  ANSWERS_PATH = p.answers;
  LEARNINGS_PATH = p.learnings;
  SITE_ACCOUNTS_PATH = p.siteAccounts;
  APPLICATIONS_DIR = p.applicationsDir;
  ATS_PROFILES_ROOT = p.atsProfilesRoot;
  WORKFLOW_PATH = p.workflow;
  STOP_FILE = p.stopFile;
  OUTPUT_ROOT = p.outputRoot;
  RUNS_DIR = p.runsDir;
  JOBS_QUEUE = p.jobsQueue;
  BASE_CV_TXT = p.baseCvTxt;
  MAIN_TEX = p.mainTex ?? "";
  BROWSER_PROFILE = p.browserProfile;
  LINKEDIN_STORAGE_STATE = p.linkedinStorageState;
  LLM_CACHE_DIR = p.llmCacheDir;
  LLM_REQUESTS_DIR = p.llmRequestsDir;
  CRON_DIR = p.cronDir;
}

registerPathBinder(bindPaths);

try {
  const defaultId = resolvePersonId({});
  activatePerson(loadPerson(defaultId));
} catch {
  // During bootstrap/test before any agents exist, leave empty until activatePerson().
}
