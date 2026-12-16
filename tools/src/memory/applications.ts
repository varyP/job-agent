import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { activePerson } from "../person/context.js";
import { APPLICATIONS_DIR } from "../paths.js";
import type { ApplicationRecord, ApplicationStatus } from "../types.js";

/**
 * Display order for the status table: decided outcomes first, then
 * in-flight states, then terminal no-go states.
 */
export const APPLICATION_STATUS_ORDER: ApplicationStatus[] = [
  "submitted",
  "approved",
  "asked",
  "cv_ready",
  "referral",
  "paused",
  "parked",
  "declined",
  "failed",
  "dry_run",
];

/**
 * Decided outcomes. A non-terminal status (dry_run, paused, failed, ...)
 * never overwrites one of these unless the caller passes `force: true`.
 */
export const TERMINAL_STATUSES: readonly ApplicationStatus[] = [
  "submitted",
  "declined",
  "parked",
  "referral",
];

/**
 * Statuses the apply pipeline and the daily sweep skip: the role is already
 * handled, or the user has been asked and an answer is pending. `paused` can
 * still be resumed; `dry_run`, `failed`, `approved` and `cv_ready` stay
 * runnable.
 */
export const SKIP_STATUSES: readonly ApplicationStatus[] = [...TERMINAL_STATUSES, "asked"];

export function isApplicationStatus(value: unknown): value is ApplicationStatus {
  return typeof value === "string" && (APPLICATION_STATUS_ORDER as string[]).includes(value);
}

export function isTerminalStatus(status: unknown): boolean {
  return typeof status === "string" && (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function shouldSkipApplication(status: unknown): boolean {
  return typeof status === "string" && (SKIP_STATUSES as readonly string[]).includes(status);
}

function statusRank(status: string): number {
  const i = APPLICATION_STATUS_ORDER.indexOf(status as ApplicationStatus);
  return i === -1 ? APPLICATION_STATUS_ORDER.length : i;
}

/** Plain case-insensitive ordering, identical to list.py's `str.lower()` sort keys. */
function compareText(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

function asText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return undefined;
}

/**
 * Coerce a parsed YAML document into an ApplicationRecord. Unquoted numeric
 * job ids become strings; null/non-string display fields are dropped. Returns
 * null when the document is not a mapping or lacks job_id/company.
 */
export function normalizeApplicationRecord(raw: unknown): ApplicationRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = { ...(raw as Record<string, unknown>) };
  const jobId = asText(rec.job_id)?.trim();
  const company = asText(rec.company)?.trim();
  if (!jobId || !company) return null;
  rec.job_id = jobId;
  rec.company = company;
  rec.status = typeof rec.status === "string" && rec.status ? rec.status : "unknown";
  for (const key of ["title", "applicant", "external_url", "applied_at", "updated_at"]) {
    const text = asText(rec[key]);
    if (text === undefined) delete rec[key];
    else rec[key] = text;
  }
  return rec as unknown as ApplicationRecord;
}

export const VALID_JOB_ID_RE = /^[\w.-]+$/;

export function assertSafeJobId(jobId: string): string {
  if (!jobId || !VALID_JOB_ID_RE.test(jobId) || jobId.includes("..")) {
    throw new Error(`Invalid job_id "${jobId}": unsafe path characters`);
  }
  return jobId;
}

export function applicationPath(jobId: string, dir: string = APPLICATIONS_DIR): string {
  return path.join(dir, `${assertSafeJobId(jobId)}.yaml`);
}

export function loadApplication(jobId: string, dir: string = APPLICATIONS_DIR): ApplicationRecord | null {
  const p = applicationPath(jobId, dir);
  if (!fs.existsSync(p)) return null;
  const raw = parseYaml(fs.readFileSync(p, "utf8"));
  const normalized = normalizeApplicationRecord(raw);
  if (normalized) return normalized;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ApplicationRecord) : null;
}

export function saveApplication(record: ApplicationRecord, dir: string = APPLICATIONS_DIR): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(applicationPath(record.job_id, dir), stringifyYaml(record));
}

export interface UpdateApplicationOptions {
  /** Allow a non-terminal status to overwrite a terminal one. */
  force?: boolean;
  /** Override the records directory (tests). */
  dir?: string;
}

export function updateApplication(
  jobId: string,
  patch: Partial<ApplicationRecord> & { company: string },
  opts: UpdateApplicationOptions = {}
): ApplicationRecord {
  const dir = opts.dir ?? APPLICATIONS_DIR;
  const existing = loadApplication(jobId, dir);
  let status: ApplicationStatus = patch.status ?? existing?.status ?? "dry_run";
  const preserveApproval =
    existing &&
    (existing.status === "approved" || existing.status === "cv_ready" || existing.status === "asked") &&
    status === "dry_run" &&
    !opts.force;
  if (preserveApproval) {
    status = existing.status;
  } else if (
    existing &&
    isTerminalStatus(existing.status) &&
    !isTerminalStatus(status) &&
    !opts.force
  ) {
    console.warn(
      `  Keeping ${jobId} as "${existing.status}" (refusing to downgrade to "${status}"; pass force to override)`
    );
    status = existing.status;
  }
  let defaultApplicant: string | undefined;
  try {
    defaultApplicant = activePerson().applicantKey;
  } catch {
    defaultApplicant = undefined;
  }
  const applicant = patch.applicant ?? existing?.applicant ?? defaultApplicant;
  const record: ApplicationRecord = {
    ...existing,
    ...patch,
    ...(applicant ? { applicant } : {}),
    job_id: jobId,
    status,
    updated_at: new Date().toISOString(),
  };
  saveApplication(record, dir);
  return record;
}

export interface ApplicationFilter {
  status?: string;
  /** Case-insensitive match on the record's `applicant` field. */
  applicant?: string;
}

function readRecords(dir: string): ApplicationRecord[] {
  if (!fs.existsSync(dir)) return [];
  const records: ApplicationRecord[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".yaml") && !name.endsWith(".yml")) continue;
    const p = path.join(dir, name);
    try {
      const rec = normalizeApplicationRecord(parseYaml(fs.readFileSync(p, "utf8")));
      if (rec) records.push(rec);
      else console.warn(`Skipping ${name}: not a mapping with job_id and company`);
    } catch (err) {
      console.warn(`Skipping ${name}: could not parse (${(err as Error).message})`);
    }
  }
  return records;
}

/**
 * Read every record in the applications directory and return them sorted by
 * status (see APPLICATION_STATUS_ORDER), then company, then title, then
 * job_id. Unparseable or malformed files are skipped with a warning.
 */
export function listApplications(
  dir: string = APPLICATIONS_DIR,
  filter: ApplicationFilter = {}
): ApplicationRecord[] {
  const status = filter.status?.toLowerCase();
  const applicant = filter.applicant?.toLowerCase();
  const records = readRecords(dir).filter(
    (r) =>
      (!status || r.status.toLowerCase() === status) &&
      (!applicant || (r.applicant ?? "").toLowerCase() === applicant)
  );
  records.sort(
    (a, b) =>
      statusRank(a.status) - statusRank(b.status) ||
      compareText(a.company, b.company) ||
      compareText(a.title ?? "", b.title ?? "") ||
      compareText(a.job_id, b.job_id)
  );
  return records;
}

function normalizeUrl(url: string): string {
  return url.trim().toLowerCase().replace(/[?#].*$/, "").replace(/\/+$/, "");
}

function normalizeKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export interface FindApplicationQuery {
  jobId?: string;
  externalUrl?: string;
  company?: string;
  title?: string;
}

/**
 * Find an existing record for a role: by job id, then by external URL, then
 * by normalised company + title (catches backfilled slug records whose id
 * differs from the queue's id).
 */
export function findApplication(
  query: FindApplicationQuery,
  dir: string = APPLICATIONS_DIR
): ApplicationRecord | null {
  if (query.jobId) {
    try {
      const direct = loadApplication(query.jobId, dir);
      if (direct) return direct;
    } catch {
      // fall through to the scan
    }
  }
  const wantUrl = query.externalUrl ? normalizeUrl(query.externalUrl) : "";
  const wantKey =
    query.company && query.title ? `${normalizeKey(query.company)}|${normalizeKey(query.title)}` : "";
  if (!wantUrl && !wantKey) return null;
  const records = readRecords(dir);
  if (wantUrl) {
    const byUrl = records.find((r) => r.external_url && normalizeUrl(r.external_url) === wantUrl);
    if (byUrl) return byUrl;
  }
  if (wantKey) {
    const byKey = records.find(
      (r) => r.title && `${normalizeKey(r.company)}|${normalizeKey(r.title)}` === wantKey
    );
    if (byKey) return byKey;
  }
  return null;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

/** Render the status table for a set of records (same shape as list.py). */
export function formatApplicationTable(records: ApplicationRecord[]): string {
  const rows = records.map((r) => ({
    job: asText(r.job_id) ?? "",
    status: asText(r.status) ?? "",
    company: asText(r.company) ?? "",
    title: asText(r.title) ?? "",
  }));
  const wJob = Math.max("job_id".length, ...rows.map((r) => r.job.length));
  const wStatus = Math.max("status".length, ...rows.map((r) => r.status.length));
  const wCompany = Math.max("company".length, ...rows.map((r) => r.company.length));
  const wTitle = Math.max("title".length, ...rows.map((r) => r.title.length));
  const lines = [
    `${pad("job_id", wJob)} ${pad("status", wStatus)} ${pad("company", wCompany)} title`,
    "-".repeat(wJob + wStatus + wCompany + wTitle + 3),
    ...rows.map(
      (r) => `${pad(r.job, wJob)} ${pad(r.status, wStatus)} ${pad(r.company, wCompany)} ${r.title}`
    ),
    "",
    `Total: ${records.length} record${records.length === 1 ? "" : "s"}`,
  ];
  return lines.join("\n");
}

/** List records (optionally filtered) and print the status table to stdout. */
export function printApplicationTable(filter: ApplicationFilter = {}): void {
  console.log(formatApplicationTable(listApplications(APPLICATIONS_DIR, filter)));
}
