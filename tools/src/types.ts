export type ClaimStatus = "verified" | "softened" | "excluded" | "needs_user";

export interface ProfileBullet {
  id?: string;
  text?: string;
  claim_status?: ClaimStatus;
}

export interface ExperienceEntry {
  company: string;
  title: string;
  dates: { start: string; end: string | null; current?: boolean };
  location: string;
  bullets: (string | ProfileBullet)[];
}

export interface ProjectEntry {
  name: string;
  description?: string;
  outcome?: string;
  claim_status?: ClaimStatus;
  note?: string;
}

export interface PersonalProfile {
  name: string;
  first_name?: string;
  last_name?: string;
  email: string;
  phone: string;
  location: string;
  links?: Record<string, string>;
}

export interface Profile {
  agent_id: string;
  personal: PersonalProfile;
  summary: string;
  skills?: { category: string; items: string[] }[];
  experience: ExperienceEntry[];
  education?: {
    institution: string;
    degree: string;
    dates: { start: string; end: string };
    location?: string;
  }[];
  projects?: ProjectEntry[];
  awards?: string[];
  certifications?: string[];
}

export interface JobEntry {
  id: string;
  title: string;
  company: string;
  url: string;
  location: string;
  remote: boolean;
  match_score: number;
  keywords_matched: string[];
  status: "discovered" | "tailored" | "applied" | "blocked" | "failed" | "filtered";
  description?: string;
  easy_apply?: boolean;
  apply_type?: "easy_apply" | "external" | "unknown";
  external_url?: string;
  ats_platform?: "workday" | "greenhouse" | "lever" | "icims" | "taleo" | "custom";
  scraped_at?: string;
}

export type AtsPlatform = NonNullable<JobEntry["ats_platform"]>;

export interface SiteAccount {
  email: string;
  password: string;
  created_at: string;
  last_used: string;
  account_created_by_agent?: boolean;
  browser_profile?: string;
}

export interface SiteAccountsFile {
  default_identity: {
    email: string;
    name: string;
    phone: string;
  };
  sites: Record<string, SiteAccount>;
}

export type ApplicationStatus =
  | "submitted"
  | "paused"
  | "failed"
  | "dry_run"
  | "asked"
  | "approved"
  | "declined"
  | "parked"
  | "cv_ready"
  | "referral";

export interface ApplicationRecord {
  job_id: string;
  company: string;
  title?: string;
  location?: string;
  external_url?: string;
  ats_platform?: string;
  status: ApplicationStatus;
  pay?: string;
  cv_path?: string;
  applied_at?: string;
  submitted_by?: string;
  /** Whose application this is (multi-person tracker). */
  applicant?: string;
  /** False when marked asked during headless cron before digest delivery. */
  digest_delivered?: boolean;
  /** ISO timestamp of the last dry-run pass (prevents repeat dry-run loops). */
  last_dry_run_at?: string;
  /** Why automatic apply handed this role back; set means never retry it unasked. */
  hold_reason?: string;
  /** "user" once the person said yes to this exact role; the sweep's own approvals leave it unset. */
  approved_by?: string;
  /** Fingerprint of the CV that was scored too low, so the role is only rescored after the CV changes. */
  scored_cv?: string;
  /** Failed automatic attempts so far. */
  apply_attempts?: number;
  source?: string;
  notes?: string;
  confirmation_evidence?: string;
  credentials_site_key?: string;
  screenshots?: string[];
  updated_at: string;
}

export interface RunState {
  run_id: string;
  agent_id: string;
  person_id?: string;
  pipeline: string;
  status: "running" | "paused" | "completed" | "failed";
  current_step?: string;
  current_job_id?: string;
  current_apply_phase?: string;
  resume_sha256?: string;
  answers_hash?: string;
  submitted?: boolean;
  confirmation_evidence?: string | null;
  duplicate_key?: string;
  live_mode: boolean;
  max_applies?: number;
  steps: Record<string, { status: string; started_at?: string; finished_at?: string; error?: string; [k: string]: unknown }>;
  blockers: string[];
  agent_notes: string[];
}

export interface Preferences {
  /** JD must match this (case-insensitive) once a full description is known. */
  required_jd_pattern?: string;
  /** Skills adverts in this field ask for, including ones the person lacks. "a | b" are spellings of one skill. */
  skill_terms?: string[];
  /** CV keyword coverage to aim for, and the floor below which a live apply is refused. */
  ats_target_score?: number;
  ats_min_score?: number;
  locations: string[];
  titles: string[];
  title_pattern?: string;
  /** A string searches the first location; an object can name another, remote-only if wanted. */
  search_queries?: (string | { keywords: string; location?: string; geo_id?: number; remote?: boolean })[];
  keywords: string[];
  sites: { name: string; enabled: boolean }[];
  exclude_companies: string[];
  exclude_titles: string[];
  requires_sponsorship?: boolean;
  sponsorship_note?: string;
  /** `none` means no limit. */
  daily_apply_cap: number | "none";
  dry_run_default: boolean;
  emergency_stop_file: string;
  agent_id: string;
  min_match_score: number;
  linkedin_easy_apply_only?: boolean;
  discovery_min_match_score?: number;
}
