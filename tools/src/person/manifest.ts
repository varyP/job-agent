import { z } from "zod";
import { parseCronExpr } from "../orchestrate/cron-expr.js";

const CronExprString = z.string().superRefine((val, ctx) => {
  try {
    parseCronExpr(val);
  } catch (err) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
  }
});

const TimezoneString = z.string().superRefine((val, ctx) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: val });
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid IANA timezone "${val}"` });
  }
});

export const ScheduleSchema = z.object({
  enabled: z.boolean().default(false),
  timezone: TimezoneString.default("Asia/Singapore"),
  sweep: CronExprString.optional(),
  auto_apply: CronExprString.optional(),
});

export const AutoApplyConfigSchema = z.object({
  mode: z.enum(["dry_run", "ask_once", "auto"]).default("ask_once"),
  /** `none` means no limit, held as Infinity. */
  daily_cap: z.union([z.number().int().positive(), z.literal("none").transform(() => Infinity)]).default(5),
  min_score: z.number().min(0).max(1).default(0.8),
  live: z.boolean().default(false),
});

export const LlmConfigSchema = z.object({
  provider: z
    .enum(["none", "external", "muse", "gemini", "claude", "openai-compatible"])
    .default("external"),
  model: z.string().nullable().optional(),
  base_url_env: z.string().nullable().optional(),
  api_key_env: z.string().nullable().optional(),
  daily_call_cap: z.number().int().nonnegative().default(20),
  tasks: z
    .object({
      tailor_select: z.boolean().default(true),
      screening_answer: z.boolean().default(true),
    })
    .default({ tailor_select: true, screening_answer: true }),
});

export const AgentManifestV2Schema = z.object({
  schema: z.literal("cv-agent/v2").default("cv-agent/v2"),
  id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  name: z.string().min(1),
  owner: z.string().min(1),
  expected_name: z.string().min(1),
  applicant_key: z.string().min(1).optional(),
  cli: z.string().default("cv-agent"),
  rules: z.array(z.string()).default([]),
  artifact_policy: z
    .object({
      forbidden_strings: z.array(z.string()).default([]),
      required_strings: z.array(z.string()).default([]),
    })
    .default({ forbidden_strings: [], required_strings: [] }),
  cv: z
    .object({
      source_pdf: z.string().nullable().optional(),
      main_tex: z.string().nullable().optional(),
    })
    .default({}),
  defaults: z
    .object({
      country: z.string().default("Singapore"),
      timezone_label: z.string().default("Singapore, UTC+8"),
      location: z.string().optional(),
    })
    .default({ country: "Singapore", timezone_label: "Singapore, UTC+8" }),
  browser_root: z.string().nullable().optional(),
  schedule: ScheduleSchema.default({ enabled: false, timezone: "Asia/Singapore" }),
  auto_apply: AutoApplyConfigSchema.default({
    mode: "ask_once",
    daily_cap: 5,
    min_score: 0.8,
    live: false,
  }),
  llm: LlmConfigSchema.default({
    provider: "external",
    daily_call_cap: 20,
    tasks: { tailor_select: true, screening_answer: true },
  }),
});

export type AgentManifestV2 = z.infer<typeof AgentManifestV2Schema>;
export type ScheduleConfig = z.infer<typeof ScheduleSchema>;
export type AutoApplyConfig = z.infer<typeof AutoApplyConfigSchema>;
export type LlmConfig = z.infer<typeof LlmConfigSchema>;

/**
 * Parse agent.yaml (v2 or legacy v1). Legacy manifests without `schema` map
 * `forbidden` prose rules to `rules` and fill in safe defaults.
 */
export function parseAgentManifest(raw: unknown): AgentManifestV2 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid agent.yaml: expected a YAML mapping");
  }
  const obj = { ...(raw as Record<string, unknown>) };
  if (obj.schema !== "cv-agent/v2") {
    const id = typeof obj.id === "string" ? obj.id : "";
    const owner = typeof obj.owner === "string" ? obj.owner : typeof obj.expected_name === "string" ? obj.expected_name : "";
    const expectedName = typeof obj.expected_name === "string" ? obj.expected_name : owner;
    const legacyRules = Array.isArray(obj.forbidden) ? obj.forbidden : Array.isArray(obj.rules) ? obj.rules : [];
    const upgraded: Record<string, unknown> = {
      ...obj,
      schema: "cv-agent/v2",
      id,
      name: typeof obj.name === "string" ? obj.name : `${expectedName} Job Agent`,
      owner,
      expected_name: expectedName,
      applicant_key:
        typeof obj.applicant_key === "string"
          ? obj.applicant_key
          : id,
      rules: legacyRules,
    };
    if (typeof obj.browser_profile === "string" && obj.browser_root === undefined) {
      upgraded.browser_root = obj.browser_profile.replace(/\/browser-profile\/?$/, "");
    }
    return AgentManifestV2Schema.parse(upgraded);
  }
  return AgentManifestV2Schema.parse(obj);
}
