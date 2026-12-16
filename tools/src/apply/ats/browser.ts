import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { clearProfileLocks, cmdMatchesMarkers } from "../../browser/cleanup.js";
import { applyStealthInitScript, stealthContextOptions, STEALTH_ARGS } from "./stealth.js";
import { activePerson } from "../../person/context.js";
import { ATS_PROFILES_ROOT } from "../../paths.js";
import { isEnvEnabled } from "../../person/env.js";

const contexts = new Map<string, BrowserContext>();
const DEBUG_PORT_BASE = 9333;

function contextCacheKey(profileKey: string, personId: string = currentPersonId()): string {
  return `${personId}:${profileKey}`;
}

function currentPersonId(): string {
  try {
    return activePerson().id;
  } catch {
    return "default";
  }
}

export interface GetAtsPageOptions {
  /** Never launch — reuse in-process context or connect via CDP to an already-open window. */
  reuseOnly?: boolean;
  /** Prefer a tab whose URL contains this host (e.g. jobs.lever.co). */
  hostHint?: string;
  /** Navigate to this URL only when the current page is not already on the target host/form. */
  targetUrl?: string;
  /** When true, never call page.goto — keep whatever tab the user has open. */
  skipNavigation?: boolean;
}

function profileSlug(profileKey: string): string {
  return profileKey.replace(/[^a-z0-9.-]/gi, "_");
}

function profileDir(profileKey: string): string {
  return path.join(ATS_PROFILES_ROOT, profileSlug(profileKey));
}

function cdpPortMetaPath(profileKey: string): string {
  return path.join(profileDir(profileKey), "cdp-port.json");
}

function portDebugProcesses(port: number): string[] {
  try {
    const res = spawnSync("pgrep", ["-fal", `remote-debugging-port=${port}([^0-9]|$)`], {
      encoding: "utf8",
    });
    return (res.stdout ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function portOwnedByOtherProcess(port: number, expectedDir: string): boolean {
  const lines = portDebugProcesses(port);
  return lines.some((line) => !cmdMatchesMarkers(line, [expectedDir]));
}

export function debugPortForProfile(
  profileKey: string,
  personId: string = currentPersonId(),
  writeMeta = true
): number {
  const scopedKey = `${personId}:${profileKey}`;
  const dir = profileDir(profileKey);
  const metaPath = cdpPortMetaPath(profileKey);
  if (writeMeta && fs.existsSync(metaPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
        port?: number;
        personId?: string;
        userDataDir?: string;
      };
      if (
        data.port &&
        data.personId === personId &&
        (!data.userDataDir || path.resolve(data.userDataDir) === path.resolve(dir)) &&
        !portOwnedByOtherProcess(data.port, dir)
      ) {
        return data.port;
      }
    } catch {
      /* regenerate */
    }
  }
  let hash = 0;
  for (const c of scopedKey) hash = (hash * 31 + c.charCodeAt(0)) | 0;
  const baseOffset = Math.abs(hash) % 5000;
  let port = DEBUG_PORT_BASE + baseOffset;
  if (writeMeta) {
    for (let step = 0; step < 20; step++) {
      const candidate = DEBUG_PORT_BASE + ((baseOffset + step) % 5000);
      if (!portOwnedByOtherProcess(candidate, dir)) {
        port = candidate;
        break;
      }
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        port,
        personId,
        profileKey,
        userDataDir: dir,
        updated: new Date().toISOString(),
      })
    );
  }
  return port;
}

function pickPage(context: BrowserContext, hostHint?: string): Page | null {
  const pages = context.pages().filter((p) => !p.isClosed());
  if (hostHint) {
    const match = pages.find((p) => {
      try {
        return p.url().includes(hostHint);
      } catch {
        return false;
      }
    });
    if (match) return match;
  }
  return pages[0] ?? null;
}

function urlsMatchTarget(current: string, target: string): boolean {
  if (!current || current === "about:blank") return false;
  try {
    const cur = new URL(current);
    const tgt = new URL(target);
    if (cur.host !== tgt.host) return false;
    // Same job posting or apply form on Lever.
    if (cur.pathname === tgt.pathname) return true;
    if (cur.host.includes("lever.co") && tgt.host.includes("lever.co")) {
      const curId = cur.pathname.split("/").filter(Boolean).pop();
      const tgtId = tgt.pathname.split("/").filter(Boolean).pop();
      return !!curId && curId === tgtId;
    }
    return cur.pathname.includes(tgt.pathname) || tgt.pathname.includes(cur.pathname);
  } catch {
    return current.includes(target);
  }
}

async function tryConnectCdp(profileKey: string): Promise<BrowserContext | null> {
  const personId = currentPersonId();
  const dir = profileDir(profileKey);
  const port = debugPortForProfile(profileKey, personId);
  const listeners = portDebugProcesses(port);
  if (listeners.length > 0 && !listeners.some((l) => cmdMatchesMarkers(l, [dir]))) {
    return null;
  }
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 4000 });
    const ctx = browser.contexts()[0];
    if (ctx) {
      contexts.set(contextCacheKey(profileKey, personId), ctx);
      console.log(`  Reusing ATS window (${personId}, CDP reconnect on port ${port})`);
      return ctx;
    }
  } catch {
    /* no browser listening */
  }
  return null;
}

/** Close in-process contexts for other profile keys so only one ATS window is active. */
export async function ensureSingleAtsContext(activeProfileKey: string): Promise<void> {
  const activeKey = contextCacheKey(activeProfileKey);
  for (const [key, ctx] of contexts.entries()) {
    if (key === activeKey) continue;
    await ctx.close().catch(() => {});
    contexts.delete(key);
  }
}

export function isReuseAtsRequested(): boolean {
  return isEnvEnabled("REUSE_ATS");
}

export async function getAtsPage(
  profileKey: string,
  opts: GetAtsPageOptions = {}
): Promise<{ context: BrowserContext; page: Page; reused: boolean }> {
  const reuseRequested = opts.reuseOnly || isReuseAtsRequested();
  const cacheKey = contextCacheKey(profileKey);
  let context = contexts.get(cacheKey);
  let reused = false;

  if (context) {
    try {
      if (!context.browser()?.isConnected()) {
        contexts.delete(cacheKey);
        context = undefined;
      }
    } catch {
      contexts.delete(cacheKey);
      context = undefined;
    }
  }

  if (context) {
    const page = pickPage(context, opts.hostHint);
    if (page) {
      console.log("  Reusing ATS window (same process)");
      reused = true;
      await maybeNavigate(page, opts);
      return { context, page, reused: true };
    }
  }

  if (reuseRequested) {
    const connected = await tryConnectCdp(profileKey);
    if (connected) {
      context = connected;
      reused = true;
      const page = pickPage(context, opts.hostHint) ?? context.pages()[0];
      if (!page) {
        const newPage = await context.newPage();
        await maybeNavigate(newPage, opts);
        return { context, page: newPage, reused: true };
      }
      await maybeNavigate(page, opts);
      return { context, page, reused: true };
    }
    if (opts.reuseOnly) {
      throw new Error(
        "No ATS browser to reuse — finish in the open Lever window, or run apply-external without resume."
      );
    }
    console.warn("  No CDP ATS window found — launching single profile window");
  } else {
    const connected = await tryConnectCdp(profileKey);
    if (connected) {
      context = connected;
      reused = true;
      const page = pickPage(context, opts.hostHint) ?? context.pages()[0] ?? (await context.newPage());
      await maybeNavigate(page, opts);
      return { context, page, reused: true };
    }
  }

  await ensureSingleAtsContext(profileKey);
  const userDataDir = profileDir(profileKey);
  const port = debugPortForProfile(profileKey);
  clearProfileLocks(userDataDir);
  console.log("  Opening ATS window (first time)");
  context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    ...stealthContextOptions(),
    args: [`--remote-debugging-port=${port}`, ...STEALTH_ARGS],
  });
  await applyStealthInitScript(context);
  contexts.set(cacheKey, context);

  const page = pickPage(context, opts.hostHint) ?? context.pages()[0] ?? (await context.newPage());
  await maybeNavigate(page, opts);
  return { context, page, reused: false };
}

async function maybeNavigate(page: Page, opts: GetAtsPageOptions): Promise<void> {
  if (opts.skipNavigation || !opts.targetUrl) return;
  const current = page.url();
  if (urlsMatchTarget(current, opts.targetUrl)) {
    console.log(`  Keeping current ATS page: ${current}`);
    return;
  }
  if (opts.hostHint && current.includes(opts.hostHint) && current.includes("/apply")) {
    console.log(`  Keeping open apply form: ${current}`);
    return;
  }
  await page.goto(opts.targetUrl, { waitUntil: "load", timeout: 60000 }).catch(() => {});
}

export async function closeAtsBrowsers(): Promise<void> {
  for (const ctx of contexts.values()) {
    await ctx.close().catch(() => {});
  }
  contexts.clear();
}
