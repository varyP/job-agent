import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { activePerson, type PersonContext } from "../person/context.js";
import { ATS_PROFILES_ROOT, BROWSER_PROFILE } from "../paths.js";

function scraplingBrowserProfile(person: PersonContext): string {
  return path.join(person.paths.homeRoot, "scrapling-browser-profile");
}

const LOCK_FILES = ["SingletonLock", "SingletonCookie", "SingletonSocket", "RunningChromeVersion"];

export function clearProfileLocks(profileDir: string): string[] {
  const removed: string[] = [];
  for (const name of LOCK_FILES) {
    const lockPath = path.join(profileDir, name);
    try {
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
        removed.push(lockPath);
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}

export function profileMarkersForPerson(person: PersonContext): string[] {
  return [...new Set([person.paths.homeRoot, `.cv-agent/${person.id}`])];
}

/** Check whether a process command line targets one of this person's user-data-dir markers cleanly. */
export function cmdMatchesMarkers(cmdLine: string, markers: string[]): boolean {
  if (!/chrome|chromium/i.test(cmdLine)) return false;
  const match = cmdLine.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const dir = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!dir) return false;
  return markers.some((m) => {
    const normalized = m.replace(/\/+$/, "");
    if (normalized.startsWith("/")) {
      return dir === normalized || dir.startsWith(`${normalized}/`);
    }
    const idx = dir.indexOf(`/${normalized}`);
    if (idx === -1) return dir === normalized || dir.startsWith(`${normalized}/`);
    const after = dir.slice(idx + 1 + normalized.length);
    return after === "" || after.startsWith("/");
  });
}

export function killOrphanedChromeForTesting(
  options: { dryRun?: boolean; person?: PersonContext } = {}
): string[] {
  const person = options.person ?? activePerson();
  const markers = profileMarkersForPerson(person);
  const listed = spawnSync("pgrep", ["-fal", "Chrome|chrome|Chromium"], { encoding: "utf8" });
  const matched: { pid: number; line: string }[] = [];
  for (const line of (listed.stdout ?? "").split("\n")) {
    if (!line.trim()) continue;
    if (!cmdMatchesMarkers(line, markers)) continue;
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (Number.isInteger(pid) && pid > 0) {
      matched.push({ pid, line });
    }
  }
  if (options.dryRun) return matched.map((m) => m.line);

  for (const m of matched) {
    try {
      process.kill(m.pid, "SIGTERM");
    } catch {
      /* process already exited */
    }
  }
  return matched.map((m) => m.line);
}

export interface BrowserCleanupResult {
  profiles: { dir: string; locksRemoved: string[] }[];
  processesKilled: string[];
}

export function browserCleanup(
  options: { scrapling?: boolean; killChrome?: boolean; dryRun?: boolean; person?: PersonContext } = {}
): BrowserCleanupResult {
  const person = options.person ?? activePerson();
  const dirs = [person.paths.browserProfile || BROWSER_PROFILE];
  if (options.scrapling) dirs.push(scraplingBrowserProfile(person));
  const atsRoot = person.paths.atsProfilesRoot || ATS_PROFILES_ROOT;
  if (fs.existsSync(atsRoot)) {
    for (const entry of fs.readdirSync(atsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(path.join(atsRoot, entry.name));
    }
  }

  const profiles = dirs.map((dir) => ({
    dir,
    locksRemoved: clearProfileLocks(dir),
  }));

  const processesKilled =
    options.killChrome !== false ? killOrphanedChromeForTesting({ dryRun: options.dryRun, person }) : [];

  return { profiles, processesKilled };
}

export function printBrowserCleanupResult(result: BrowserCleanupResult): void {
  const person = activePerson();
  for (const { dir, locksRemoved } of result.profiles) {
    console.log(`Profile: ${dir}`);
    if (locksRemoved.length === 0) {
      console.log("  No stale lock files found");
    } else {
      for (const p of locksRemoved) console.log(`  Removed: ${p}`);
    }
  }
  if (result.processesKilled.length > 0) {
    console.log(`Chrome processes matched ${person.id} profiles (killed unless --no-kill-chrome):`);
    for (const line of result.processesKilled) console.log(`  ${line}`);
  } else {
    console.log(`No orphaned Chrome for Testing processes found for ${person.id} profiles`);
  }
  console.log(`Tip: close any ${person.id} browser window before the next run.`);
}
