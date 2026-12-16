/**
 * Minimal 5-field cron matcher (`min hour dom month dow`) supporting `*`,
 * `* /n`, `a/n`, `a-b`, `a-b/n`, and comma-separated lists, standard Vixie OR
 * semantics when both DOM and DOW are restricted, cached Intl.DateTimeFormat,
 * and a 7-day lookback cap.
 */

export interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  dom: Set<number>;
  domRestricted: boolean;
  months: Set<number>;
  dow: Set<number>;
  dowRestricted: boolean;
}

function parseField(field: string, min: number, max: number, wrapDow = false): { values: Set<number>; restricted: boolean } {
  const out = new Set<number>();
  const trimmed = field.trim();
  const restricted = !trimmed
    .split(",")
    .every((part) => part.trim() === "*" || part.trim().startsWith("*/"));
  for (const rawPart of field.split(",")) {
    const part = rawPart.trim();
    if (!part) throw new Error(`Empty cron segment in "${field}"`);
    const [rangePart, stepStr] = part.split("/");
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${part}"`);
    }

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-").map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) {
          throw new Error(`Invalid cron range "${part}"`);
        }
        start = a;
        end = b;
      } else {
        const v = Number(rangePart);
        if (!Number.isInteger(v)) throw new Error(`Invalid cron number "${part}"`);
        start = v;
        end = stepStr !== undefined ? max : v;
      }
    }

    for (let v = start; v <= end; v += step) {
      const normalized = wrapDow && v === 7 ? 0 : v;
      if (normalized < min || normalized > max) {
        throw new Error(`Cron value ${v} out of bounds [${min}, ${max}]`);
      }
      out.add(normalized);
    }
  }
  return { values: out, restricted };
}

export function parseCronExpr(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields, got "${expr}"`);
  }
  const dom = parseField(parts[2], 1, 31);
  const dow = parseField(parts[4], 0, 6, true);
  return {
    minutes: parseField(parts[0], 0, 59).values,
    hours: parseField(parts[1], 0, 23).values,
    dom: dom.values,
    domRestricted: dom.restricted,
    months: parseField(parts[3], 1, 12).values,
    dow: dow.values,
    dowRestricted: dow.restricted,
  };
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function makeTzFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
    hourCycle: "h23",
  });
}

function datePartsWithFormatter(
  date: Date,
  fmt: Intl.DateTimeFormat
): { minute: number; hour: number; day: number; month: number; dow: number } {
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour) % 24,
    day: Number(parts.day),
    month: Number(parts.month),
    dow: WEEKDAY_MAP[parts.weekday] ?? date.getUTCDay(),
  };
}

function matchesWithParts(
  fields: CronFields,
  p: { minute: number; hour: number; day: number; month: number; dow: number }
): boolean {
  if (!fields.minutes.has(p.minute) || !fields.hours.has(p.hour) || !fields.months.has(p.month)) {
    return false;
  }
  const domOk = fields.dom.has(p.day);
  const dowOk = fields.dow.has(p.dow);
  if (fields.domRestricted && fields.dowRestricted) {
    return domOk || dowOk;
  }
  return domOk && dowOk;
}

export function matchesCronAt(fields: CronFields, date: Date, timeZone = "UTC"): boolean {
  return matchesWithParts(fields, datePartsWithFormatter(date, makeTzFormatter(timeZone)));
}

/**
 * Return true if any minute in `(lastRun, now]` matches `expr` in `timeZone`.
 * When `lastRun` is omitted, looks back up to 24 hours; total lookback is capped
 * at 7 days.
 */
export function isDueSince(
  expr: string,
  lastRunIso: string | undefined,
  now: Date = new Date(),
  timeZone = "UTC"
): boolean {
  const fields = parseCronExpr(expr);
  const fmt = makeTzFormatter(timeZone);
  const nowMinuteMs = Math.floor(now.getTime() / 60000) * 60000;
  const maxLookbackMs = 7 * 24 * 60 * 60 * 1000;
  const defaultLookbackMs = 24 * 60 * 60 * 1000;

  let sinceMs = nowMinuteMs - defaultLookbackMs;
  if (lastRunIso) {
    const parsed = Date.parse(lastRunIso);
    if (!Number.isNaN(parsed)) {
      sinceMs = Math.max(Math.floor(parsed / 60000) * 60000 + 60000, nowMinuteMs - maxLookbackMs);
    }
  }
  if (sinceMs > nowMinuteMs) return false;

  for (let ts = nowMinuteMs; ts >= sinceMs; ts -= 60000) {
    if (matchesWithParts(fields, datePartsWithFormatter(new Date(ts), fmt))) {
      return true;
    }
  }
  return false;
}
