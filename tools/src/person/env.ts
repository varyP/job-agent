import path from "node:path";
import { fileURLToPath } from "node:url";

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(toolsDir, "../../..");

/** Return the repo root, honoring CV_AGENT_REPO_ROOT (used by tests and cron children). */
export function resolveRepoRoot(): string {
  const override = process.env.CV_AGENT_REPO_ROOT?.trim();
  return override ? path.resolve(override) : DEFAULT_REPO_ROOT;
}

/** Read CV_AGENT_<suffix>; empty counts as unset. */
export function envFlag(suffix: string): string | undefined {
  const primary = process.env[`CV_AGENT_${suffix}`];
  if (primary !== undefined && primary !== "") return primary;
  return undefined;
}

export function isEnvEnabled(suffix: string): boolean {
  return envFlag(suffix) === "1";
}

/** Set CV_AGENT_<suffix> for this process and its children. */
export function setEnvFlag(suffix: string, value: string): void {
  process.env[`CV_AGENT_${suffix}`] = value;
}
