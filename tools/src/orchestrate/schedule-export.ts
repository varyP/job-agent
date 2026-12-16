import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRepoRoot } from "../person/env.js";
import { listPeople, loadPerson, resolvePersonId, type PersonContext } from "../person/context.js";

export type ScheduleFormat = "launchd" | "crontab" | "json";

export interface ScheduleExportOptions {
  format: ScheduleFormat;
  personId?: string;
  all?: boolean;
  intervalMinutes?: number;
  repoRoot?: string;
}

function cliDistPath(repoRoot: string): string {
  const fromRoot = path.join(repoRoot, "tools/dist/cli.js");
  if (fs.existsSync(fromRoot)) return fromRoot;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../cli.js");
}

/** Homebrew's versioned Cellar path disappears on upgrade; prefer the symlink to the same binary. */
function stableNodePath(): string {
  for (const link of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    try {
      if (fs.realpathSync(link) === fs.realpathSync(process.execPath)) return link;
    } catch {
      /* not installed there */
    }
  }
  return process.execPath;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function crontabExprForMinutes(intervalMinutes: number): string {
  if (intervalMinutes < 60) {
    return `*/${intervalMinutes} * * * *`;
  }
  const hours = Math.max(1, Math.min(23, Math.floor(intervalMinutes / 60)));
  return hours === 1 ? "0 * * * *" : `0 */${hours} * * *`;
}

function buildLaunchdPlist(params: {
  label: string;
  nodePath: string;
  cliPath: string;
  args: string[];
  logDir: string;
  intervalSeconds: number;
  personId?: string;
  repoRoot: string;
  live: boolean;
}): string {
  const envEntries = [
    `<key>PATH</key><string>${xmlEscape(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")}</string>`,
    ...(params.personId
      ? [`<key>CV_AGENT_ID</key><string>${xmlEscape(params.personId)}</string>`]
      : []),
    `<key>CV_AGENT_LINKEDIN_SEARCH</key><string>1</string>`,
    ...(params.live ? [`<key>CV_AGENT_LIVE_ADAPTER</key><string>1</string>`] : []),
  ];
  const progArgs = [params.nodePath, params.cliPath, ...params.args]
    .map((a) => `      <string>${xmlEscape(a)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xmlEscape(params.label)}</string>
    <key>WorkingDirectory</key>
    <string>${xmlEscape(path.join(params.repoRoot, "tools"))}</string>
    <key>ProgramArguments</key>
    <array>
${progArgs}
    </array>
    <key>StartInterval</key>
    <integer>${params.intervalSeconds}</integer>
    <key>EnvironmentVariables</key>
    <dict>
      ${envEntries.join("\n      ")}
    </dict>
    <key>StandardOutPath</key>
    <string>${xmlEscape(path.join(params.logDir, "launchd.out.log"))}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(path.join(params.logDir, "launchd.err.log"))}</string>
  </dict>
</plist>
`;
}

export function exportSchedule(opts: ScheduleExportOptions): string {
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const intervalMinutes = Math.max(1, opts.intervalMinutes ?? 15);
  const intervalSeconds = intervalMinutes * 60;
  const cliPath = cliDistPath(repoRoot);
  const nodePath = stableNodePath();

  const people: PersonContext[] = opts.all
    ? listPeople(repoRoot).map((p) => loadPerson(p.id, repoRoot))
    : [loadPerson(resolvePersonId({ flag: opts.personId, mutating: true, repoRoot }), repoRoot)];

  const targetArgs = opts.all ? ["cron", "--all", "--json"] : ["cron", "--person", people[0].id, "--json"];
  const label = opts.all ? "com.cv-agent.cron.all" : `com.cv-agent.cron.${people[0].id}`;
  const logDir = people[0].paths.cronDir;

  if (opts.format === "launchd") {
    return buildLaunchdPlist({
      label,
      nodePath,
      cliPath,
      args: targetArgs,
      logDir,
      intervalSeconds,
      personId: opts.all ? undefined : people[0].id,
      repoRoot,
      live: people.some((p) => p.manifest.auto_apply.live),
    });
  }

  if (opts.format === "crontab") {
    const logFile = path.join(logDir, "cron.log");
    const expr = crontabExprForMinutes(intervalMinutes);
    return `${expr} cd "${path.join(repoRoot, "tools")}" && "${nodePath}" "${cliPath}" ${targetArgs.join(" ")} >> "${logFile}" 2>&1\n`;
  }

  const spec = {
    schema: "cv-agent/schedule-v1",
    command: [nodePath, cliPath, ...targetArgs],
    interval_seconds: intervalSeconds,
    people: people.map((p) => ({
      id: p.id,
      schedule: p.manifest.schedule,
      auto_apply: p.manifest.auto_apply,
      llm_provider: p.manifest.llm.provider,
    })),
  };
  return `${JSON.stringify(spec, null, 2)}\n`;
}

export function installLaunchdSchedule(opts: {
  personId?: string;
  all?: boolean;
  intervalMinutes?: number;
  yes?: boolean;
  repoRoot?: string;
}): { plistPath: string; written: boolean; plist: string } {
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const resolvedId = opts.all
    ? undefined
    : resolvePersonId({ flag: opts.personId, mutating: true, repoRoot });
  const label = opts.all ? "com.cv-agent.cron.all" : `com.cv-agent.cron.${resolvedId}`;
  const plistPath = path.join(os.homedir(), "Library/LaunchAgents", `${label}.plist`);
  const plist = exportSchedule({
    format: "launchd",
    personId: resolvedId,
    all: opts.all,
    intervalMinutes: opts.intervalMinutes,
    repoRoot,
  });

  if (!opts.yes) {
    return { plistPath, written: false, plist };
  }

  const targets = opts.all
    ? listPeople(repoRoot).map((p) => loadPerson(p.id, repoRoot))
    : [loadPerson(resolvedId!, repoRoot)];
  for (const p of targets) {
    fs.mkdirSync(p.paths.cronDir, { recursive: true });
  }
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  // launchd refuses plists on volumes mounted without ownership, so a home folder on an
  // external drive needs the real file on the system disk and a link in LaunchAgents.
  if (os.homedir().startsWith("/Volumes/")) {
    const sharedDir = `/Users/Shared/cv-agent-${process.getuid?.() ?? 0}`;
    const target = path.join(sharedDir, path.basename(plistPath));
    fs.mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, plist, { encoding: "utf8", mode: 0o644 });
    fs.rmSync(plistPath, { force: true });
    fs.symlinkSync(target, plistPath);
  } else {
    fs.writeFileSync(plistPath, plist, "utf8");
  }
  return { plistPath, written: true, plist };
}
