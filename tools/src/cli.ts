#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { enforceAgentPolicy } from "./agent/policy.js";
import {
  buildEnvelope,
  emitJsonAndExit,
  EXIT_CODES,
  installJsonMode,
  isJsonMode,
  type ExitKind,
} from "./cli/json.js";
import { auditDefaultOutputs } from "./cv/audit-artifact.js";
import { generateOutputs } from "./cv/generate.js";
import { ensureProfileExists } from "./cv/import.js";
import { printValidation, validateAll } from "./cv/validate.js";
import { runPipeline, printStatus, resumeExternalApply } from "./harness/runner.js";
import {
  activatePerson,
  activePerson,
  listPeople,
  loadPerson,
  resolvePersonId,
} from "./person/context.js";
import { setEnvFlag } from "./person/env.js";
import { STOP_FILE } from "./paths.js";

const program = new Command();

const MUTATING_COMMANDS = new Set([
  "import",
  "generate",
  "run",
  "resume",
  "search",
  "enrich-jd",
  "rescore",
  "browser-cleanup",
  "login",
  "apply-external",
  "accounts-set",
  "sweep",
  "approve",
  "decline",
  "park",
  "auto-apply",
  "llm-answer",
  "answer",
  "process-inbox",
  "stop",
]);

const SKIP_PERSON_ACTIVATION = new Set([
  "people",
  "register",
  "init",
  "cron",
  "export",
  "install",
]);

function holdForManualCompletion(blockers: string[], personId: string, jobId?: string): void {
  console.log("\n⏸  PAUSED — captcha or verification required.");
  console.log(`   Blockers: ${blockers.join(", ") || "manual step"}`);
  console.log("   The ATS browser window stays OPEN. Solve captcha only — do NOT click Submit.");
  const resumeCmd = jobId
    ? `cv-agent --person ${personId} resume --job ${jobId}`
    : `cv-agent --person ${personId} resume --job <id>`;
  console.log(`   After captcha is solved, run in another terminal:\n     ${resumeCmd}\n`);
  console.log("   Automation will click Submit and verify confirmation.");
}

async function finishJson<T>(
  command: string,
  person: string | null,
  exit: ExitKind,
  data: T,
  extra: {
    next_actions?: { kind: "ask_user" | "run" | "answer_llm" | "resume" | "edit"; command?: string; message?: string; job_ids?: string[] }[];
    llm_requests?: { id: string; task: string; respond: string }[];
    warnings?: string[];
    run_id?: string;
  } = {}
): Promise<never> {
  return emitJsonAndExit(
    buildEnvelope({
      command,
      person,
      exit,
      data,
      ...extra,
    }),
    EXIT_CODES[exit]
  );
}

async function handleError(command: string, err: unknown): Promise<never> {
  const msg = err instanceof Error ? err.message : String(err);
  if (isJsonMode()) {
    let pid: string | null = null;
    try {
      pid = activePerson().id;
    } catch {
      pid = null;
    }
    return await finishJson(command, pid, "error", { error: msg });
  }
  const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
  await new Promise<void>((resolve) => {
    process.stderr.write(`${text}\n`, () => resolve());
  });
  process.exit(1);
}

program
  .name("cv-agent")
  .description("Multi-person script-first CV & Job Agent CLI")
  .version("2.0.0")
  .option("--person <id>", "Registered person id (under agents/<id>/)")
  .option("--agent <id>", "Alias for --person")
  .option("--json", "Emit a single structured JSON envelope on stdout")
  .hook("preAction", (_root, action) => {
    const globalOpts = program.opts<{ person?: string; agent?: string; json?: boolean }>();
    if (globalOpts.json) {
      installJsonMode();
    }
    const actionName = action.name();
    const actionOpts = action.opts<{ all?: boolean }>();
    if (SKIP_PERSON_ACTIVATION.has(actionName) || (actionName === "applications" && actionOpts.all)) {
      return;
    }
    const personId = resolvePersonId({
      flag: globalOpts.person ?? globalOpts.agent,
      mutating: MUTATING_COMMANDS.has(actionName),
    });
    const ctx = loadPerson(personId);
    activatePerson(ctx);
    if (actionName !== "import") {
      enforceAgentPolicy(ctx);
    }
  });

program
  .command("people")
  .description("List registered people")
  .action(async () => {
    const people = listPeople();
    if (isJsonMode()) {
      return await finishJson("people", null, "ok", { people });
    }
    if (people.length === 0) {
      console.log("No people registered.");
      return;
    }
    for (const p of people) {
      const sched = p.schedule.enabled ? `cron:${p.schedule.sweep ?? "-"}` : "cron:off";
      console.log(`${p.id}\t${p.expectedName}\tapplicant=${p.applicantKey}\t${sched}`);
    }
  });

const registerCommand = program
  .command("register <personId>")
  .description("Register a new person under agents/<personId>/ (init also sets up the private profile repo)");
const initCommand = program
  .command("init <personId>")
  .description("First-time setup: make agents/ a private git repo, register the person, and commit");

for (const command of [registerCommand, initCommand]) {
  const isInit = command === initCommand;
  command
  .requiredOption("--name <name>", "Full name")
  .requiredOption("--email <email>", "Email address")
  .requiredOption("--phone <phone>", "Phone number with country code")
  .option("--location <loc>", "Default location", "Singapore")
  .option("--country <country>", "Default country")
  .option("--timezone <tz>", "IANA timezone", "Asia/Singapore")
  .option("--applicant-key <key>", "Applicant key for tracker records")
  .option("--browser-root <dir>", "Override browser root directory")
  .option("--from-profile <path>", "Seed profile.yaml from an existing YAML file")
  .option("--titles <csv>", "Comma-separated preferred job titles")
  .option("--keywords <csv>", "Comma-separated keywords")
  .option("--locations <csv>", "Comma-separated preferred locations")
  .option("--sponsorship", "Requires visa sponsorship")
  .option("--llm <provider>", "LLM provider (none|external|muse|gemini|claude|openai-compatible)", "external")
  .option("--mode <mode>", "Auto-apply mode (dry_run|ask_once|auto)", "ask_once")
  .option("--force", "Fill missing files in an existing directory")
  .action(async (personId: string, opts: Record<string, unknown>) => {
    try {
      const { registerPerson } = await import("./person/register.js");
      const { initPerson } = await import("./person/init.js");
      const csv = (v: unknown) =>
        typeof v === "string"
          ? v
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const res = (isInit ? initPerson : registerPerson)({
        id: personId,
        name: String(opts.name),
        email: String(opts.email),
        phone: String(opts.phone),
        location: opts.location ? String(opts.location) : undefined,
        country: opts.country ? String(opts.country) : undefined,
        timezone: opts.timezone ? String(opts.timezone) : undefined,
        applicantKey: opts.applicantKey ? String(opts.applicantKey) : undefined,
        browserRoot: opts.browserRoot ? String(opts.browserRoot) : undefined,
        fromProfile: opts.fromProfile ? String(opts.fromProfile) : undefined,
        titles: csv(opts.titles),
        keywords: csv(opts.keywords),
        locations: csv(opts.locations),
        requiresSponsorship: !!opts.sponsorship,
        llmProvider: opts.llm as any,
        autoApplyMode: opts.mode as any,
        force: !!opts.force,
      });
      const exit: ExitKind = res.validation.ok ? "ok" : "needs_user";
      if (isJsonMode()) {
        return await finishJson(command.name(), res.person, exit, res, {
          next_actions: res.nextActions.map((a) => ({ kind: a.kind as any, command: a.command })),
        });
      }
      console.log(`Registered ${res.person} (${res.files.length} files created)`);
      console.log(`Home root: ${res.homeRoot}`);
      if (!res.validation.ok) {
        console.log(`Validation (needs_user): ${res.validation.errors.join("; ")}`);
      }
      for (const a of res.nextActions) console.log(`  Next: ${a.command}`);
    } catch (e) {
      return await handleError(command.name(), e);
    }
  });
}

program
  .command("import")
  .description("Verify profile.yaml exists")
  .action(() => {
    ensureProfileExists();
    console.log("Profile ready");
  });

program
  .command("validate")
  .option("--strict", "Fail on needs_user claims")
  .action(async (opts: { strict?: boolean }) => {
    const result = validateAll(!!opts.strict);
    if (isJsonMode()) {
      return await finishJson("validate", activePerson().id, result.ok ? "ok" : "needs_user", result);
    }
    printValidation(result);
    process.exit(result.ok ? 0 : 1);
  });

program.command("generate").action(() => {
  generateOutputs();
  console.log("Generated cv.html and base-cv.txt");
});

program
  .command("audit-artifact")
  .description("Audit generated CV for profile lock")
  .action(async () => {
    const r = auditDefaultOutputs();
    if (isJsonMode()) {
      return await finishJson("audit-artifact", activePerson().id, r.ok ? "ok" : "blocked", r);
    }
    if (!r.ok) {
      console.error(r.errors.join("\n"));
      process.exit(1);
    }
    console.log(`Artifact OK sha256=${r.sha256}`);
  });

program
  .command("run <pipeline>")
  .option("--live", "Enable live submit (requires CV_AGENT_LIVE_ADAPTER=1)")
  .option("--max-applies <n>", "Max live applies (required with --live)")
  .option("--job <id>", "Job ID for apply_one")
  .option("--strict", "Strict validation")
  .action(async (pipeline: string, opts: { live?: boolean; maxApplies?: string; job?: string; strict?: boolean }) => {
    if (opts.live && !opts.maxApplies) {
      console.error("--live requires --max-applies <n>");
      process.exit(1);
    }
    try {
      const state = await runPipeline(pipeline, {
        strict: !!opts.strict,
        live: !!opts.live,
        maxApplies: parseInt(opts.maxApplies ?? "5", 10),
        jobId: opts.job,
        dryRun: !opts.live,
      });
      if (isJsonMode()) {
        return await finishJson("run", activePerson().id, state.status === "paused" ? "paused" : "ok", state, {
          run_id: state.run_id,
        });
      }
      console.log(`Pipeline ${pipeline} completed`);
    } catch (e) {
      return await handleError("run", e);
    }
  });

program.command("status").action(() => printStatus());

program
  .command("applications")
  .description("List tracked application records (memory/applications/)")
  .option("--status <status>", "Filter by status")
  .option("--applicant <name>", "Filter by applicant (case-insensitive)")
  .option("--all", "List records across all registered people")
  .action(async (opts: { status?: string; applicant?: string; all?: boolean }) => {
    const {
      APPLICATION_STATUS_ORDER,
      formatApplicationTable,
      isApplicationStatus,
      listApplications,
      printApplicationTable,
    } = await import("./memory/applications.js");
    if (opts.status && !isApplicationStatus(opts.status)) {
      console.error(
        `Unknown status "${opts.status}". Expected one of: ${APPLICATION_STATUS_ORDER.join(", ")}`
      );
      process.exit(1);
    }
    if (opts.all) {
      const people = listPeople();
      const combined = people.flatMap((p) => {
        const ctx = loadPerson(p.id);
        return listApplications(ctx.paths.applicationsDir, {
          status: opts.status,
          applicant: opts.applicant,
        }).map((r) => ({ ...r, _person: p.id }));
      });
      if (isJsonMode()) {
        return await finishJson("applications", null, "ok", { records: combined });
      }
      for (const p of people) {
        const ctx = loadPerson(p.id);
        const recs = listApplications(ctx.paths.applicationsDir, {
          status: opts.status,
          applicant: opts.applicant,
        });
        console.log(`\n=== ${p.id} (${recs.length}) ===`);
        console.log(formatApplicationTable(recs));
      }
      return;
    }
    const person = activePerson();
    if (isJsonMode()) {
      const records = listApplications(person.paths.applicationsDir, {
        status: opts.status,
        applicant: opts.applicant,
      });
      return await finishJson("applications", person.id, "ok", { records });
    }
    printApplicationTable({ status: opts.status, applicant: opts.applicant });
  });

program
  .command("sweep")
  .description("Script-first daily sweep: search, score, gate tracker, mark asked, build digest")
  .option("--no-search", "Skip job search and inspect existing queue")
  .option("--enrich", "Run JD enrichment")
  .option("--limit <n>", "Max qualifying jobs to evaluate")
  .option("--playwright", "Use logged-in Playwright LinkedIn search")
  .option("--defer-delivery", "Keep digest_delivered=false until an orchestrator delivers it")
  .action(
    async (opts: {
      search?: boolean;
      enrich?: boolean;
      limit?: string;
      playwright?: boolean;
      deferDelivery?: boolean;
    }) => {
      try {
        const { runSweep } = await import("./orchestrate/sweep.js");
        const person = activePerson();
        const digest = await runSweep(person, {
          noSearch: opts.search === false,
          enrich: !!opts.enrich,
          limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
          usePlaywright: !!opts.playwright,
          deferDelivery: !!opts.deferDelivery,
        });
        const exit: ExitKind = digest.new_roles.length > 0 ? "needs_user" : "ok";
        const next_actions =
          digest.new_roles.length > 0
            ? [
                {
                  kind: "ask_user" as const,
                  message: digest.message_markdown,
                  job_ids: digest.new_roles.map((r) => r.job_id),
                },
              ]
            : [];
        if (isJsonMode()) {
          return await finishJson("sweep", person.id, exit, digest, { next_actions });
        }
        console.log(digest.message_markdown);
        process.exit(EXIT_CODES[exit]);
      } catch (e) {
        return await handleError("sweep", e);
      }
    }
  );

function registerDecisionCommand(
  name: "approve" | "decline" | "park",
  targetStatus: "approved" | "declined" | "parked",
  description: string
): void {
  program
    .command(name)
    .description(description)
    .requiredOption("--job <ids>", "Comma-separated job IDs")
    .action(async (opts: { job: string }) => {
      try {
        const { loadApplication, updateApplication } = await import("./memory/applications.js");
        const { loadQueue } = await import("./cv/tailor.js");
        const person = activePerson();
        const queue = loadQueue();
        const ids = opts.job
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const updated = [];
        for (const id of ids) {
          const existing = loadApplication(id, person.paths.applicationsDir);
          const q = queue.find((j) => j.id === id);
          const company = existing?.company ?? q?.company;
          if (!company) {
            throw new Error(`Cannot determine company for job "${id}" (missing in tracker and queue)`);
          }
          if (existing?.status === "submitted") {
            throw new Error(`${id} (${company}) is already submitted, so it can't be changed to ${targetStatus}`);
          }
          const rec = updateApplication(
            id,
            {
              company,
              title: existing?.title ?? q?.title,
              location: existing?.location ?? q?.location,
              external_url: existing?.external_url ?? q?.external_url ?? q?.url,
              status: targetStatus,
              applicant: person.applicantKey,
              // The person has decided, so whatever the tool was waiting on is settled.
              hold_reason: undefined,
              approved_by: targetStatus === "approved" ? "user" : undefined,
            },
            { dir: person.paths.applicationsDir, force: true }
          );
          updated.push(rec);
        }
        if (isJsonMode()) {
          return await finishJson(name, person.id, "ok", { updated });
        }
        for (const r of updated) {
          console.log(`${r.job_id} (${r.company}) -> ${r.status}`);
        }
      } catch (e) {
        return await handleError(name, e);
      }
    });
}

registerDecisionCommand("approve", "approved", "Approve asked/cv_ready roles for auto-apply");
registerDecisionCommand("decline", "declined", "Decline roles so sweeps never re-ask");
registerDecisionCommand("park", "parked", "Park roles for later");

program
  .command("auto-apply")
  .description("Apply to eligible roles respecting approval mode and daily cap")
  .option("--mode <mode>", "Approval mode (dry_run|ask_once|auto)")
  .option("--max <n>", "Max roles to process in this run")
  .option("--live", "Attempt live submission (requires manifest live:true and CV_AGENT_LIVE_ADAPTER=1)")
  .action(async (opts: { mode?: string; max?: string; live?: boolean }) => {
    try {
      const { runAutoApply } = await import("./orchestrate/auto-apply.js");
      const person = activePerson();
      const res = await runAutoApply(person, {
        mode: opts.mode as any,
        max: opts.max ? parseInt(opts.max, 10) : undefined,
        live: !!opts.live,
      });
      const exit: ExitKind =
        res.needs_llm_requests.length > 0 ? "needs_llm" : res.paused_job_id ? "paused" : "ok";
      const next_actions =
        res.needs_llm_requests.length > 0
          ? res.needs_llm_requests.map((id) => ({
              kind: "answer_llm" as const,
              command: `cv-agent --person ${person.id} llm-answer --id ${id} --file <answer.json>`,
            }))
          : res.paused_job_id
            ? [
                {
                  kind: "resume" as const,
                  command: `cv-agent --person ${person.id} resume --job ${res.paused_job_id}`,
                  job_ids: [res.paused_job_id],
                },
              ]
            : [];
      const llm_requests = res.needs_llm_requests.map((id) => ({
        id,
        task: "screening_answer",
        respond: `cv-agent --person ${person.id} llm-answer --id ${id} --file <answer.json>`,
      }));
      if (isJsonMode()) {
        return await finishJson("auto-apply", person.id, exit, res, {
          next_actions,
          llm_requests,
          warnings: res.warnings,
        });
      }
      console.log(
        `auto-apply (${res.person}, mode=${res.mode}, live=${res.live}): attempted ${res.attempted.length}`
      );
      process.exit(EXIT_CODES[exit]);
    } catch (e) {
      return await handleError("auto-apply", e);
    }
  });

program
  .command("cron")
  .description("Idempotent scheduled tick across one or all registered people")
  .option("--all", "Check all registered people")
  .option("--task <task>", "sweep|auto_apply|all", "all")
  .option("--force", "Run even if schedule is disabled or not due")
  .action(async (opts: { all?: boolean; task?: string; force?: boolean }) => {
    try {
      const globalOpts = program.opts<{ person?: string; agent?: string }>();
      const { runCronTick } = await import("./orchestrate/cron.js");
      const res = runCronTick({
        personId: globalOpts.person ?? globalOpts.agent,
        all: !!opts.all,
        task: (opts.task as any) ?? "all",
        force: !!opts.force,
      });
      if (isJsonMode()) {
        return await finishJson("cron", opts.all ? null : (globalOpts.person ?? globalOpts.agent ?? null), "ok", res);
      }
      for (const p of res.people) {
        const summary = p.tasks.map((t) => `${t.task}:${t.status}`).join(", ");
        console.log(`${p.id}: ${summary}`);
      }
    } catch (e) {
      return await handleError("cron", e);
    }
  });

const scheduleCmd = program.command("schedule").description("Export or install cron triggers");

scheduleCmd
  .command("export")
  .description("Export launchd plist, crontab line, or JSON trigger config")
  .requiredOption("--format <fmt>", "launchd|crontab|json")
  .option("--all", "Target all registered people")
  .option("--interval <minutes>", "Poll interval in minutes", "15")
  .action(async (opts: { format: string; all?: boolean; interval: string }) => {
    try {
      const globalOpts = program.opts<{ person?: string; agent?: string }>();
      const { exportSchedule } = await import("./orchestrate/schedule-export.js");
      const out = exportSchedule({
        format: opts.format as any,
        personId: globalOpts.person ?? globalOpts.agent,
        all: !!opts.all,
        intervalMinutes: parseInt(opts.interval, 10),
      });
      process.stdout.write(out);
    } catch (e) {
      return await handleError("schedule export", e);
    }
  });

scheduleCmd
  .command("install")
  .description("Install launchd plist into ~/Library/LaunchAgents/")
  .option("--format <fmt>", "launchd", "launchd")
  .option("--all", "Target all registered people")
  .option("--interval <minutes>", "Poll interval in minutes", "15")
  .option("--yes", "Write the plist file")
  .action(async (opts: { all?: boolean; interval: string; yes?: boolean }) => {
    try {
      const globalOpts = program.opts<{ person?: string; agent?: string }>();
      const { installLaunchdSchedule } = await import("./orchestrate/schedule-export.js");
      const res = installLaunchdSchedule({
        personId: globalOpts.person ?? globalOpts.agent,
        all: !!opts.all,
        intervalMinutes: parseInt(opts.interval, 10),
        yes: !!opts.yes,
      });
      if (isJsonMode()) {
        return await finishJson("schedule install", null, "ok", res);
      }
      if (res.written) {
        console.log(`Wrote ${res.plistPath}`);
        console.log(`Load with: launchctl load ${res.plistPath}`);
      } else {
        console.log(`Dry run — pass --yes to write ${res.plistPath}:\n`);
        process.stdout.write(res.plist);
      }
    } catch (e) {
      return await handleError("schedule install", e);
    }
  });

program
  .command("llm-pending")
  .description("List pending external-orchestrator LLM requests")
  .action(async () => {
    const person = activePerson();
    const { listPendingLlmRequests } = await import("./llm/requests.js");
    const requests = listPendingLlmRequests(person);
    if (isJsonMode()) {
      return await finishJson("llm-pending", person.id, requests.length ? "needs_llm" : "ok", { requests });
    }
    if (requests.length === 0) {
      console.log("No pending LLM requests.");
      return;
    }
    for (const r of requests) {
      console.log(`${r.id}\t${r.task}\t${r.respond}`);
    }
  });

program
  .command("llm-answer")
  .description("Submit a schema-validated answer for a pending external LLM request")
  .requiredOption("--id <requestId>", "Request ID from llm-pending")
  .option("--data <json>", "Inline JSON payload")
  .option("--file <path>", "Path to JSON payload file")
  .action(async (opts: { id: string; data?: string; file?: string }) => {
    try {
      const person = activePerson();
      const { submitLlmAnswer } = await import("./llm/requests.js");
      if (!opts.data && !opts.file) {
        throw new Error("Pass --file <path> or --data '<json>'");
      }
      const raw = opts.file ? fs.readFileSync(opts.file, "utf8") : opts.data!;
      const payload = JSON.parse(raw);
      const saved = submitLlmAnswer(person, opts.id, payload);
      if (isJsonMode()) {
        return await finishJson("llm-answer", person.id, "ok", saved);
      }
      console.log(`Cached LLM answer for ${saved.id} (${saved.task})`);
    } catch (e) {
      return await handleError("llm-answer", e);
    }
  });

program
  .command("answer")
  .description("Persist a screening answer to memory/learnings.yaml")
  .requiredOption("--question <q>", "Question label")
  .requiredOption("--value <v>", "Answer value")
  .option("--source <s>", "Source note", "user")
  .action(async (opts: { question: string; value: string; source: string }) => {
    const person = activePerson();
    const { recordScreeningAnswer } = await import("./memory/screening-memory.js");
    recordScreeningAnswer(opts.question, opts.value, opts.source);
    if (isJsonMode()) {
      return await finishJson("answer", person.id, "ok", { question: opts.question, value: opts.value });
    }
    console.log(`Saved screening answer for "${opts.question}"`);
  });

program
  .command("resume")
  .option("--run <id>", "Run ID")
  .option("--job <id>", "Job ID (when no paused run state)")
  .option("--manual-confirm", "Accept user-confirmed manual submit")
  .action(async (opts: { run?: string; job?: string; manualConfirm?: boolean }) => {
    try {
      setEnvFlag("LIVE_ADAPTER", "1");
      const person = activePerson();
      const state = await resumeExternalApply(opts.run, {
        manualConfirm: opts.manualConfirm,
        jobId: opts.job,
      });
      if (isJsonMode()) {
        return await finishJson("resume", person.id, state?.status === "paused" ? "paused" : "ok", state, {
          run_id: state?.run_id,
        });
      }
      if (state?.status === "paused") {
        holdForManualCompletion(state.blockers, person.id, opts.job ?? state.current_job_id);
      } else if (state?.status === "completed") {
        console.log(`Resume completed — confirmation: ${state.confirmation_evidence ?? "ok"}`);
      }
    } catch (e) {
      return await handleError("resume", e);
    }
  });

program
  .command("search")
  .option("--playwright", "Use Playwright (logged-in)")
  .action(async (opts: { playwright?: boolean }) => {
    const { searchJobs } = await import("./jobs/search.js");
    const { closeSharedBrowser } = await import("./apply/linkedin.js");
    try {
      await searchJobs({ usePlaywright: opts.playwright });
    } finally {
      await closeSharedBrowser();
    }
  });

program
  .command("enrich-jd")
  .description("Hydrate thin LinkedIn JDs in the queue using Scrapling (read-only, optional)")
  .option("--export-cookies", "Open the profile once and save LinkedIn cookies (do NOT run during a live apply)")
  .option("--limit <n>", "Max jobs to enrich")
  .option("--timeout <ms>", "Per-page fetch timeout (ms)")
  .action(async (opts: { exportCookies?: boolean; limit?: string; timeout?: string }) => {
    const { enrichQueueDescriptions, exportLinkedInCookies } = await import("./jobs/enrich-jd.js");
    if (opts.exportCookies) {
      await exportLinkedInCookies();
      return;
    }
    const summary = await enrichQueueDescriptions({
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
      timeoutMs: opts.timeout ? parseInt(opts.timeout, 10) : undefined,
    });
    console.log(JSON.stringify(summary, null, 2));
  });

program.command("rescore").action(async () => {
  const { rescoreQueue } = await import("./jobs/rescore-queue.js");
  const n = rescoreQueue();
  console.log(`${n} jobs meet min_match_score`);
});

program
  .command("browser-cleanup")
  .description("Clear stale Chrome profile locks and close shared browser session")
  .option("--no-kill-chrome", "Do not kill orphaned Chrome for Testing processes")
  .action(async (opts: { killChrome?: boolean }) => {
    const { closeSharedBrowser } = await import("./apply/linkedin.js");
    const { browserCleanup, printBrowserCleanupResult } = await import("./browser/cleanup.js");
    await closeSharedBrowser();
    const result = browserCleanup({ killChrome: opts.killChrome !== false });
    printBrowserCleanupResult(result);
    console.log("Shared browser session closed.");
  });

program
  .command("login")
  .description("Open LinkedIn and wait for manual login (session saved)")
  .action(async () => {
    const { linkedInLoginWait } = await import("./apply/linkedin.js");
    await linkedInLoginWait();
  });

program
  .command("accounts")
  .description("List ATS site accounts (passwords hidden)")
  .action(async () => {
    const { listSiteDomains, loadSiteAccounts } = await import("./memory/site-accounts.js");
    const domains = listSiteDomains();
    const data = loadSiteAccounts();
    console.log(`Default identity: ${data.default_identity.email}`);
    if (domains.length === 0) {
      console.log("No ATS accounts stored yet.");
      return;
    }
    for (const d of domains) {
      const s = data.sites[d];
      console.log(
        `  ${d} — ${s.email} (created ${s.created_at.slice(0, 10)}, agent: ${!!s.account_created_by_agent})`
      );
    }
  });

program
  .command("accounts-set")
  .description("Set password for an ATS domain manually")
  .requiredOption("--domain <domain>", "ATS hostname e.g. wd3.myworkdayjobs.com")
  .requiredOption("--password <password>", "Account password")
  .action(async (opts: { domain: string; password: string }) => {
    const { setSiteAccountPassword } = await import("./memory/site-accounts.js");
    setSiteAccountPassword(opts.domain, opts.password);
    console.log(`Saved account for ${opts.domain}`);
  });

program
  .command("apply-external")
  .description("Apply to one external ATS job (debug)")
  .requiredOption("--job <id>", "Job ID from queue")
  .option("--live", "Live submit")
  .option("--strict", "Strict validation")
  .action(async (opts: { job: string; live?: boolean; strict?: boolean }) => {
    setEnvFlag("LINKEDIN_SEARCH", "1");
    if (opts.live) setEnvFlag("LIVE_ADAPTER", "1");
    try {
      const person = activePerson();
      const state = await runPipeline("apply_one", {
        strict: !!opts.strict,
        live: !!opts.live,
        maxApplies: 1,
        jobId: opts.job,
        dryRun: !opts.live,
      });
      if (opts.live && state.status === "paused") {
        holdForManualCompletion(state.blockers, person.id, opts.job);
      }
    } catch (e) {
      return await handleError("apply-external", e);
    }
  });

program
  .command("process-inbox")
  .description("Process pending chat drops from memory/inbox.yaml")
  .action(async () => {
    const { processInbox } = await import("./memory/process-inbox.js");
    const r = await processInbox();
    console.log(`Processed ${r.handled} drops`);
    r.summary.forEach((s) => console.log(`  - ${s}`));
  });

program
  .command("learn")
  .description("Aggregate learnings (noop if none)")
  .action(() => console.log("Learnings appended per apply run"));

program
  .command("stop")
  .description("Create emergency stop file")
  .action(() => {
    fs.writeFileSync(STOP_FILE, new Date().toISOString());
    console.log(`STOP file created: ${STOP_FILE}`);
  });

program.parseAsync(process.argv).catch(async (err) => {
  const wantsJson = isJsonMode() || process.argv.includes("--json");
  if (wantsJson) {
    installJsonMode();
    const cmd = process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "cli";
    return await finishJson(cmd, null, "error", { error: err instanceof Error ? err.message : String(err) });
  }
  const text = err instanceof Error ? err.message : String(err);
  await new Promise<void>((resolve) => {
    process.stderr.write(`${text}\n`, () => resolve());
  });
  process.exit(1);
});
