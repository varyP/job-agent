import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isEnvEnabled, resolveRepoRoot } from "../person/env.js";
import { loadPerson, resolvePersonId, VALID_PERSON_ID_RE, type PersonContext } from "../person/context.js";
import { isDueSince } from "./cron-expr.js";
import { readLedger, recordCronFailure, recordCronRun } from "./ledger.js";

/** A failing task is retried on later ticks, but only this many times a day. */
const MAX_FAILURES_PER_DAY = 3;

export type CronTaskName = "sweep" | "auto_apply";

export interface CronOptions {
  personId?: string;
  all?: boolean;
  task?: CronTaskName | "all";
  force?: boolean;
  now?: Date;
  repoRoot?: string;
}

export interface CronTaskOutcome {
  task: CronTaskName;
  status: "ran" | "skipped_not_due" | "skipped_disabled" | "skipped_locked" | "error";
  exit_code?: number;
  envelope?: unknown;
  error?: string;
}

export interface CronPersonOutcome {
  id: string;
  tasks: CronTaskOutcome[];
  artifact_path?: string;
}

function discoverAgentDirs(repoRoot: string): string[] {
  const agentsDir = path.join(repoRoot, "agents");
  if (!fs.existsSync(agentsDir)) return [];
  return fs
    .readdirSync(agentsDir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        !d.name.startsWith("_") &&
        !d.name.startsWith(".") &&
        VALID_PERSON_ID_RE.test(d.name) &&
        fs.existsSync(path.join(agentsDir, d.name, "agent.yaml"))
    )
    .map((d) => d.name)
    .sort();
}

export interface CronTickResult {
  tick_at: string;
  people: CronPersonOutcome[];
  artifact_path?: string;
}

function cliEntrypoint(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../cli.js");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomic file lock via unique temp file + hardlink (`fs.linkSync`).
 * Unparseable/empty lock files are treated as held unless older than 5s,
 * preventing another process from stealing a lock while it is being written.
 */
export function withFileLock<T>(
  lockPath: string,
  fn: () => T
): { acquired: true; value: T } | { acquired: false } {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tmpPath = `${lockPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    fs.writeFileSync(tmpPath, String(process.pid), { flag: "wx" });
    try {
      fs.linkSync(tmpPath, lockPath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        const content = fs.readFileSync(lockPath, "utf8").trim();
        const pid = Number(content);
        const ageMs = Date.now() - stat.mtimeMs;
        if (pid > 0 && !isPidAlive(pid)) {
          fs.unlinkSync(lockPath);
          continue;
        }
        if (!content && ageMs > 5000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        /* lock vanished or unreadable */
      }
      return { acquired: false };
    }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }

    try {
      const value = fn();
      return { acquired: true, value };
    } finally {
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }
  return { acquired: false };
}

/** Acquire per-person lock unless already held by a parent `cron` process. */
export async function withPersonRunLock<T>(person: PersonContext, fn: () => Promise<T>): Promise<T> {
  if (process.env.CV_AGENT_LOCK_HELD === "1") {
    return fn();
  }
  const lockPath = path.join(person.paths.cronDir, "tick.lock");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tmpPath = `${lockPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, String(process.pid), { flag: "wx" });
  try {
    fs.linkSync(tmpPath, lockPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const pid = Number(fs.readFileSync(lockPath, "utf8").trim());
        if (pid > 0 && !isPidAlive(pid)) {
          fs.unlinkSync(lockPath);
          return withPersonRunLock(person, fn);
        }
      } catch { /* ignore */ }
      throw new Error(`Another run is already holding ${lockPath} for ${person.id}`);
    }
    throw err;
  }
  try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  try {
    return await fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

export function runCronTick(opts: CronOptions = {}): CronTickResult {
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const now = opts.now ?? new Date();
  const targetIds: string[] = opts.all
    ? discoverAgentDirs(repoRoot)
    : [resolvePersonId({ flag: opts.personId, mutating: true, repoRoot })];

  const tasksToCheck: CronTaskName[] =
    opts.task === "sweep" ? ["sweep"] : opts.task === "auto_apply" ? ["auto_apply"] : ["sweep", "auto_apply"];

  const cliJs = cliEntrypoint();
  const peopleResults: CronPersonOutcome[] = [];
  const ts = now.toISOString().replace(/[:.]/g, "-");

  for (const id of targetIds) {
    let person: PersonContext;
    try {
      person = loadPerson(id, repoRoot);
    } catch (err) {
      peopleResults.push({
        id,
        tasks: [{ task: tasksToCheck[0], status: "error", error: (err as Error).message }],
      });
      continue;
    }

    const ledger = readLedger(person, now);
    const taskResults: CronTaskOutcome[] = [];

    for (const task of tasksToCheck) {
      try {
        const sched = person.manifest.schedule;
        const expr = sched[task];
        if (!opts.force && (!sched.enabled || !expr)) {
          taskResults.push({ task, status: "skipped_disabled" });
          continue;
        }
        if (!opts.force && expr && !isDueSince(expr, ledger.last_run[task], now, sched.timezone)) {
          taskResults.push({ task, status: "skipped_not_due" });
          continue;
        }

        const lockPath = path.join(person.paths.cronDir, "tick.lock");
        const errLogPath = path.join(person.paths.cronDir, "tick.err.log");
        const locked = withFileLock(lockPath, () => {
          fs.mkdirSync(person.paths.cronDir, { recursive: true });
          const errFd = fs.openSync(errLogPath, "a");
          try {
            const args =
              task === "sweep"
                ? [cliJs, "--person", person.id, "sweep", "--defer-delivery", "--json"]
                : [
                    cliJs,
                    "--person",
                    person.id,
                    "auto-apply",
                    ...(person.manifest.auto_apply.live && isEnvEnabled("LIVE_ADAPTER") ? ["--live"] : []),
                    "--json",
                  ];
            // LinkedIn runs use a visible browser, so keep the Mac and its display awake meanwhile.
            const keepAwake =
              process.platform === "darwin" && (isEnvEnabled("LINKEDIN_SEARCH") || isEnvEnabled("LIVE_ADAPTER"));
            if (keepAwake) spawnSync("/usr/bin/caffeinate", ["-u", "-t", "3"]);
            const command = keepAwake ? "/usr/bin/caffeinate" : process.execPath;
            const res = spawnSync(command, keepAwake ? ["-dims", process.execPath, ...args] : args, {
              encoding: "utf8",
              // With no daily limit a run can work through many roles, each with pauses.
              timeout: (task === "auto_apply" && person.manifest.auto_apply.daily_cap === Infinity ? 240 : 45) * 60 * 1000,
              maxBuffer: 16 * 1024 * 1024,
              stdio: ["ignore", "pipe", errFd],
              env: {
                ...process.env,
                CV_AGENT_REPO_ROOT: repoRoot,
                CV_AGENT_LOCK_HELD: "1",
              },
            });
            let parsed: unknown;
            try {
              parsed = res.stdout.trim() ? JSON.parse(res.stdout) : undefined;
            } catch {
              parsed = undefined;
            }
            return { res, parsed };
          } finally {
            fs.closeSync(errFd);
          }
        });

        if (!locked.acquired) {
          taskResults.push({ task, status: "skipped_locked" });
          continue;
        }

        const { res, parsed } = locked.value;
        if (res.error) {
          taskResults.push({ task, status: "error", error: res.error.message });
          continue;
        }

        const exitCode = res.status ?? 1;
        const succeeded = [0, 10, 11, 12].includes(exitCode);
        const gaveUp = !succeeded && recordCronFailure(person, task, now) >= MAX_FAILURES_PER_DAY;
        if (succeeded || gaveUp) {
          recordCronRun(person, task, now);
        }
        taskResults.push({
          task,
          status: [0, 10, 11, 12].includes(exitCode) ? "ran" : "error",
          exit_code: exitCode,
          envelope: parsed,
          ...([0, 10, 11, 12].includes(exitCode) ? {} : { error: `child exited with status ${exitCode}` }),
        });
        // Let the search be retried before applying from a stale queue.
        if (task === "sweep" && !succeeded && !gaveUp) break;
      } catch (err) {
        taskResults.push({ task, status: "error", error: (err as Error).message });
      }
    }

    // Write full per-person tick details into that person's own cronDir only.
    const personOut = path.join(person.paths.cronDir, `${ts}.json`);
    fs.mkdirSync(path.dirname(personOut), { recursive: true });
    fs.writeFileSync(personOut, JSON.stringify({ tick_at: now.toISOString(), id: person.id, tasks: taskResults }, null, 2));

    // Strip full envelopes from the shared multi-person tick result to avoid mixing PII.
    peopleResults.push({
      id: person.id,
      artifact_path: personOut,
      tasks: taskResults.map((t) => ({
        task: t.task,
        status: t.status,
        ...(t.exit_code !== undefined ? { exit_code: t.exit_code } : {}),
        ...(t.error ? { error: t.error } : {}),
      })),
    });
  }

  const result: CronTickResult = {
    tick_at: now.toISOString(),
    people: peopleResults,
  };

  if (!opts.all && targetIds.length === 1) {
    try {
      const p = loadPerson(targetIds[0], repoRoot);
      result.artifact_path = path.join(p.paths.cronDir, `${ts}.json`);
    } catch {
      /* ignore */
    }
  }

  return result;
}
