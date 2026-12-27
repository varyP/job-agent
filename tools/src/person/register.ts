import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { resolveRepoRoot } from "./env.js";
import {
  activatePerson,
  assertValidPersonId,
  listPeople,
  loadPerson,
  type PersonContext,
} from "./context.js";
import { validateProfile, type ValidationResult } from "../cv/validate.js";
import type { Profile } from "../types.js";

export interface RegisterPersonOptions {
  id: string;
  name: string;
  email: string;
  phone: string;
  location?: string;
  country?: string;
  timezoneLabel?: string;
  timezone?: string;
  applicantKey?: string;
  browserRoot?: string;
  fromProfile?: string;
  titles?: string[];
  keywords?: string[];
  locations?: string[];
  requiresSponsorship?: boolean;
  llmProvider?: "none" | "external" | "muse" | "gemini" | "claude" | "openai-compatible";
  autoApplyMode?: "dry_run" | "ask_once" | "auto";
  sweepCron?: string;
  autoApplyCron?: string;
  scheduleEnabled?: boolean;
  force?: boolean;
  repoRoot?: string;
}

export interface RegisterPersonResult {
  person: string;
  applicantKey: string;
  root: string;
  homeRoot: string;
  files: string[];
  validation: ValidationResult;
  nextActions: { kind: string; command: string }[];
}

function writeIfMissing(filePath: string, content: string, created: string[]): void {
  if (fs.existsSync(filePath)) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  created.push(filePath);
}

const EASY_APPLY_EXAMPLE = `# Copy to easy_apply.yaml (gitignored). Live LinkedIn Easy Apply submits only when
# every form question matches an answer here. First match wins.
# Add an answer only after the person has confirmed it.
min_salary_sgd: null
# Optional: advert wording that needs a person to look first (replaces the defaults).
# review_pattern: "citizens?|permanent residents?"
# review_title_pattern: "\\\\bintern(ship)?\\\\b"
answers: []
#  - match: "notice period"
#    answer: "1 month"
`;

function buildStubProfile(opts: RegisterPersonOptions): Profile {
  const parts = opts.name.trim().split(/\s+/);
  return {
    agent_id: opts.id,
    personal: {
      name: opts.name.trim(),
      first_name: parts[0] ?? opts.name.trim(),
      last_name: parts.slice(1).join(" ") || undefined,
      email: opts.email.trim(),
      phone: opts.phone.trim(),
      location: opts.location?.trim() || "Singapore",
      links: {},
    },
    summary: `Profile stub for ${opts.name.trim()}. Update cv/profile.yaml before live apply.`,
    skills: opts.keywords?.length ? [{ category: "Core", items: opts.keywords }] : [],
    experience: [
      {
        company: "Pending Verification",
        title: opts.titles?.[0] ?? "Software Engineer",
        dates: { start: "2024-01", end: null, current: true },
        location: opts.location?.trim() || "Singapore",
        bullets: [
          {
            id: `${opts.id}_stub_1`,
            text: "Replace this stub with verified experience before running live apply.",
            claim_status: "needs_user",
          },
        ],
      },
    ],
  };
}

function loadFromProfile(fromPath: string, opts: RegisterPersonOptions): Profile {
  const raw = parseYaml(fs.readFileSync(fromPath, "utf8")) as Profile;
  return {
    ...raw,
    agent_id: opts.id,
    personal: {
      ...raw.personal,
      name: opts.name.trim() || raw.personal.name,
      email: opts.email.trim() || raw.personal.email,
      phone: opts.phone.trim() || raw.personal.phone,
      location: opts.location?.trim() || raw.personal.location || "Singapore",
    },
  };
}

export function registerPerson(opts: RegisterPersonOptions): RegisterPersonResult {
  assertValidPersonId(opts.id);
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const personDir = path.join(repoRoot, "agents", opts.id);

  if (fs.existsSync(personDir) && !opts.force) {
    throw new Error(`Person "${opts.id}" already exists at ${personDir} (pass --force to fill missing files)`);
  }

  const applicantKey = opts.applicantKey?.trim() || opts.id;
  for (const existing of listPeople(repoRoot)) {
    if (existing.id === opts.id) continue;
    if (
      existing.applicantKey.toLowerCase() === applicantKey.toLowerCase() ||
      existing.id.toLowerCase() === applicantKey.toLowerCase() ||
      existing.applicantKey.toLowerCase() === opts.id.toLowerCase()
    ) {
      throw new Error(
        `applicant_key "${applicantKey}" collides with existing person "${existing.id}"`
      );
    }
  }
  const location = opts.location?.trim() || "Singapore";
  const country = opts.country?.trim() || location;
  const timezone = opts.timezone?.trim() || "Asia/Singapore";
  const timezoneLabel = opts.timezoneLabel?.trim() || `${location}, UTC+8`;
  const titles = opts.titles?.length ? opts.titles : ["Software Engineer"];
  const keywords = opts.keywords?.length ? opts.keywords : ["TypeScript", "API"];
  const locations = opts.locations?.length ? opts.locations : [location, "Remote"];
  const created: string[] = [];

  const manifest = {
    schema: "cv-agent/v2",
    id: opts.id,
    name: `${opts.name.trim()} Job Agent`,
    owner: opts.name.trim(),
    expected_name: opts.name.trim(),
    applicant_key: applicantKey,
    cli: "cv-agent",
    rules: [
      "Invent employers, dates, metrics, or certifications",
      "Skip harness gates or submit without external confirmation",
      "Mix another person's CV or profile data into artifacts",
    ],
    artifact_policy: {
      forbidden_strings: [],
      required_strings: [],
    },
    cv: {
      source_pdf: null,
      main_tex: null,
    },
    defaults: {
      country,
      timezone_label: timezoneLabel,
      location,
    },
    browser_root: opts.browserRoot ?? null,
    schedule: {
      enabled: opts.scheduleEnabled ?? false,
      timezone,
      sweep: opts.sweepCron ?? "0 9 * * *",
      auto_apply: opts.autoApplyCron ?? "30 9 * * 1-5",
    },
    auto_apply: {
      mode: opts.autoApplyMode ?? "ask_once",
      daily_cap: 5,
      min_score: 0.8,
      live: false,
    },
    llm: {
      provider: opts.llmProvider ?? "external",
      model: null,
      base_url_env: null,
      api_key_env: null,
      daily_call_cap: 20,
      tasks: {
        tailor_select: true,
        screening_answer: true,
      },
    },
  };

  writeIfMissing(path.join(personDir, "agent.yaml"), stringifyYaml(manifest), created);

  const profileObj = opts.fromProfile
    ? loadFromProfile(opts.fromProfile, opts)
    : buildStubProfile(opts);
  writeIfMissing(path.join(personDir, "cv/profile.yaml"), stringifyYaml(profileObj), created);

  const preferencesObj = {
    locations,
    titles,
    keywords,
    // Skills adverts in this field ask for, including ones the person lacks. Testers can leave it empty.
    skill_terms: [],
    sites: [
      { name: "linkedin", enabled: true },
      { name: "jobstreet", enabled: true },
    ],
    exclude_companies: [],
    exclude_titles: [],
    requires_sponsorship: opts.requiresSponsorship ?? false,
    daily_apply_cap: 5,
    dry_run_default: true,
    emergency_stop_file: `agents/${opts.id}/STOP`,
    agent_id: opts.id,
    min_match_score: 0.8,
    linkedin_easy_apply_only: false,
    discovery_min_match_score: 0.45,
  };
  writeIfMissing(path.join(personDir, "memory/preferences.yaml"), stringifyYaml(preferencesObj), created);

  writeIfMissing(
    path.join(personDir, "memory/answers.yaml.example"),
    "# Copy to answers.yaml (gitignored). Keys map to screening answers.\n",
    created
  );
  writeIfMissing(
    path.join(personDir, "memory/site_accounts.yaml.example"),
    "# Copy to site_accounts.yaml (gitignored). Stores ATS login credentials.\n",
    created
  );
  writeIfMissing(
    path.join(personDir, "memory/easy_apply.yaml.example"),
    EASY_APPLY_EXAMPLE,
    created
  );
  writeIfMissing(
    path.join(personDir, "memory/learnings.yaml"),
    stringifyYaml({ apply_outcomes: [], screening_questions: {}, ats_patterns: {} }),
    created
  );
  writeIfMissing(path.join(personDir, "memory/inbox.yaml"), stringifyYaml({ drops: [] }), created);
  writeIfMissing(
    path.join(personDir, "memory/applications/README.md"),
    `# Applications tracker (${opts.id})\n\nPer-role YAML records for ${opts.name.trim()}. Run \`cv-agent --person ${opts.id} applications\` or \`python3 list.py\`.\n`,
    created
  );
  writeIfMissing(
    path.join(personDir, "memory/applications/list.py"),
    `#!/usr/bin/env python3\nimport sys\nfrom pathlib import Path\n\nHERE = Path(__file__).resolve().parent\nsys.path.insert(0, str(HERE.parents[3] / "tools" / "python"))\n\nfrom applications_list import main\n\nif __name__ == "__main__":\n    main(default_dir=HERE)\n`,
    created
  );
  writeIfMissing(
    path.join(personDir, "AGENTS.md"),
    `# ${opts.name.trim()} Job Agent (\`${opts.id}\`)\n\n- Canonical CV: \`agents/${opts.id}/cv/profile.yaml\`\n- Run commands with: \`cv-agent --person ${opts.id} <cmd>\`\n- Never submit without external ATS confirmation.\n`,
    created
  );
  writeIfMissing(path.join(personDir, "output/.gitkeep"), "", created);

  const ctx: PersonContext = loadPerson(opts.id, repoRoot);
  fs.mkdirSync(ctx.paths.browserProfile, { recursive: true, mode: 0o700 });
  fs.mkdirSync(ctx.paths.atsProfilesRoot, { recursive: true, mode: 0o700 });

  activatePerson(ctx);
  const validation = validateProfile(true);

  return {
    person: opts.id,
    applicantKey,
    root: ctx.paths.root,
    homeRoot: ctx.paths.homeRoot,
    files: created,
    validation,
    nextActions: [
      { kind: "edit", command: `Edit ${ctx.paths.profile} and verify claims` },
      { kind: "run", command: `cv-agent --person ${opts.id} validate --strict` },
      { kind: "run", command: `cv-agent --person ${opts.id} login` },
      { kind: "run", command: `cv-agent --person ${opts.id} sweep --json` },
    ],
  };
}
