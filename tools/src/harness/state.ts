import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { activePerson } from "../person/context.js";
import { LEARNINGS_PATH, RUNS_DIR, STOP_FILE, WORKFLOW_PATH } from "../paths.js";
import type { RunState } from "../types.js";

export function checkEmergencyStop(): void {
  if (fs.existsSync(STOP_FILE)) {
    throw new Error(`Emergency stop active: ${STOP_FILE} exists — remove to continue`);
  }
}

export function createRunId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(2).toString("hex")}`;
}

export function runDir(runId: string): string {
  return path.join(RUNS_DIR, runId);
}

export function loadWorkflow(): {
  pipelines: Record<
    string,
    { steps: { id: string; cmd: string; gate?: string; on_fail?: string; foreach?: string; single_job?: boolean }[] }
  >;
} {
  return parseYaml(fs.readFileSync(WORKFLOW_PATH, "utf8")) as ReturnType<typeof loadWorkflow>;
}

export function loadRunState(runId: string): RunState {
  const p = path.join(runDir(runId), "state.json");
  return JSON.parse(fs.readFileSync(p, "utf8")) as RunState;
}

export function saveRunState(state: RunState): void {
  const dir = runDir(state.run_id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state, null, 2));
}

export function latestRun(): RunState | null {
  if (!fs.existsSync(RUNS_DIR)) return null;
  const dirs = fs
    .readdirSync(RUNS_DIR)
    .filter((d) => fs.existsSync(path.join(RUNS_DIR, d, "state.json")))
    .sort()
    .reverse();
  if (dirs.length === 0) return null;
  return loadRunState(dirs[0]);
}

export function initRun(pipeline: string, opts: { live?: boolean; maxApplies?: number; jobId?: string }): RunState {
  checkEmergencyStop();
  const run_id = createRunId();
  const person = activePerson();
  const state: RunState = {
    run_id,
    agent_id: person.id,
    person_id: person.id,
    pipeline,
    status: "running",
    live_mode: opts.live ?? false,
    max_applies: opts.maxApplies,
    steps: {},
    blockers: [],
    agent_notes: [],
  };
  if (opts.jobId) state.current_job_id = opts.jobId;
  saveRunState(state);
  return state;
}

export function markStep(state: RunState, stepId: string, status: string, extra: Record<string, unknown> = {}): void {
  state.steps[stepId] = {
    status,
    started_at: state.steps[stepId]?.started_at ?? new Date().toISOString(),
    finished_at: status === "passed" || status === "failed" ? new Date().toISOString() : undefined,
    ...extra,
  };
  state.current_step = stepId;
  saveRunState(state);
}

export function appendLearning(outcome: Record<string, unknown>): void {
  const full = path.resolve(LEARNINGS_PATH);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const data = fs.existsSync(full)
    ? (parseYaml(fs.readFileSync(full, "utf8")) as { apply_outcomes: unknown[] })
    : { apply_outcomes: [] };
  data.apply_outcomes = data.apply_outcomes ?? [];
  data.apply_outcomes.push({ ...outcome, at: new Date().toISOString() });
  fs.writeFileSync(full, stringifyYaml(data));
}
