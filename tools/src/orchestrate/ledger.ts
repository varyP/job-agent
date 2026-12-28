import fs from "node:fs";
import path from "node:path";
import type { PersonContext } from "../person/context.js";
import { listApplications } from "../memory/applications.js";
import type { Preferences } from "../types.js";

export interface LedgerDay {
  date: string;
  applies: number;
  llm_calls: number;
  /** Failed scheduled attempts today, per task. */
  failures?: Record<string, number>;
}

export interface CronLedger {
  today: LedgerDay;
  last_run: {
    sweep?: string;
    auto_apply?: string;
  };
}

export function dateKeyInTz(now: Date = new Date(), timeZone = "Asia/Singapore"): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function ledgerPath(person: PersonContext): string {
  return path.join(person.paths.cronDir, "ledger.json");
}

export function readLedger(person: PersonContext, now: Date = new Date()): CronLedger {
  const today = dateKeyInTz(now, person.manifest.schedule.timezone);
  const p = ledgerPath(person);
  if (!fs.existsSync(p)) {
    return { today: { date: today, applies: 0, llm_calls: 0 }, last_run: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<CronLedger>;
    const sameDay = raw.today?.date === today;
    return {
      today: sameDay
        ? {
            date: today,
            applies: Number(raw.today?.applies ?? 0),
            llm_calls: Number(raw.today?.llm_calls ?? 0),
            ...(raw.today?.failures ? { failures: raw.today.failures } : {}),
          }
        : { date: today, applies: 0, llm_calls: 0 },
      last_run: raw.last_run ?? {},
    };
  } catch {
    return { today: { date: today, applies: 0, llm_calls: 0 }, last_run: {} };
  }
}

export function writeLedger(person: PersonContext, ledger: CronLedger): void {
  const p = ledgerPath(person);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2));
  fs.renameSync(tmp, p);
}

/**
 * Count automated submissions today from both the ledger and tracker records
 * (`status === "submitted"`, `applied_at` in the person's timezone matching today,
 * and not self-reported by the user). Prevents multiple ticks on the same day
 * from exceeding cap (F2).
 */
/** The lower of the two daily limits; Infinity when both are `none`. */
export function dailyApplyCap(person: PersonContext, prefs: Pick<Preferences, "daily_apply_cap">): number {
  const own = prefs.daily_apply_cap === "none" ? Infinity : prefs.daily_apply_cap;
  return Math.min(person.manifest.auto_apply.daily_cap, own);
}

export function todayApplies(person: PersonContext, now: Date = new Date()): number {
  const tz = person.manifest.schedule.timezone;
  const ledger = readLedger(person, now);
  const today = ledger.today.date;
  const userKey = person.applicantKey.toLowerCase();
  const trackerCount = listApplications(person.paths.applicationsDir).filter((r) => {
    if (r.status !== "submitted" || !r.applied_at) return false;
    const parsed = Date.parse(r.applied_at);
    const appliedDate = Number.isNaN(parsed)
      ? r.applied_at.slice(0, 10)
      : dateKeyInTz(new Date(parsed), tz);
    if (appliedDate !== today) return false;
    const by = (r.submitted_by ?? "").toLowerCase();
    return by !== "user" && by !== userKey;
  }).length;
  return Math.max(ledger.today.applies, trackerCount);
}

export function todayLlmCalls(person: PersonContext, now: Date = new Date()): number {
  return readLedger(person, now).today.llm_calls;
}

export function recordApply(person: PersonContext, count = 1, now: Date = new Date()): CronLedger {
  const ledger = readLedger(person, now);
  ledger.today.applies += count;
  writeLedger(person, ledger);
  return ledger;
}

export function recordLlmCall(person: PersonContext, count = 1, now: Date = new Date()): CronLedger {
  const ledger = readLedger(person, now);
  ledger.today.llm_calls += count;
  writeLedger(person, ledger);
  return ledger;
}

/** Count a failed scheduled attempt and return today's total for that task. */
export function recordCronFailure(person: PersonContext, task: string, now: Date = new Date()): number {
  const ledger = readLedger(person, now);
  const count = (ledger.today.failures?.[task] ?? 0) + 1;
  ledger.today.failures = { ...ledger.today.failures, [task]: count };
  writeLedger(person, ledger);
  return count;
}

export function recordCronRun(
  person: PersonContext,
  task: "sweep" | "auto_apply",
  now: Date = new Date()
): CronLedger {
  const ledger = readLedger(person, now);
  ledger.last_run[task] = now.toISOString();
  writeLedger(person, ledger);
  return ledger;
}
