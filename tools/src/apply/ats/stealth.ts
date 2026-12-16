import { execFileSync } from "node:child_process";
import { chromium, type BrowserContext } from "playwright";

/**
 * Fingerprint alignment so ATS sites see a normal Singapore Chrome session and
 * don't escalate to captcha. This is NOT captcha bypass — when a captcha does
 * appear the flow still pauses for a human (see captcha.ts / AGENTS.md).
 */

const FALLBACK_CHROME_MAJOR = "148";

let cachedChromeMajor: string | null = null;

/** Major version of the installed Playwright Chromium (e.g. "148"). */
function chromeMajorVersion(): string {
  if (cachedChromeMajor) return cachedChromeMajor;
  try {
    const out = execFileSync(chromium.executablePath(), ["--version"], {
      encoding: "utf8",
      timeout: 5000,
    });
    const m = out.match(/(\d+)\.\d+\.\d+\.\d+/);
    if (m) {
      cachedChromeMajor = m[1];
      return cachedChromeMajor;
    }
  } catch {
    /* fall back to a recent known major */
  }
  cachedChromeMajor = FALLBACK_CHROME_MAJOR;
  return cachedChromeMajor;
}

function uaPlatformToken(): string {
  switch (process.platform) {
    case "darwin":
      return "Macintosh; Intel Mac OS X 10_15_7";
    case "win32":
      return "Windows NT 10.0; Win64; x64";
    default:
      return "X11; Linux x86_64";
  }
}

/** Reduced-UA string matching the real installed Chromium (no automation markers). */
export function stealthUserAgent(): string {
  return `Mozilla/5.0 (${uaPlatformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajorVersion()}.0.0.0 Safari/537.36`;
}

export const STEALTH_ARGS = ["--disable-blink-features=AutomationControlled"];

export interface StealthContextOptions {
  locale: string;
  timezoneId: string;
  userAgent: string;
}

export function stealthContextOptions(): StealthContextOptions {
  return {
    locale: "en-SG",
    timezoneId: "Asia/Singapore",
    userAgent: stealthUserAgent(),
  };
}

const STEALTH_INIT_SCRIPT = `(() => {
  try {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined, configurable: true });
  } catch (e) {}
  try {
    Object.defineProperty(navigator, 'languages', { get: () => ['en-SG', 'en'], configurable: true });
  } catch (e) {}
  try {
    if (!navigator.plugins || navigator.plugins.length === 0) {
      const fakePlugins = [
        { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      ];
      Object.defineProperty(navigator, 'plugins', {
        get: () => Object.assign(fakePlugins.slice(), { length: fakePlugins.length }),
        configurable: true,
      });
    }
  } catch (e) {}
  try {
    if (!window.chrome) {
      Object.defineProperty(window, 'chrome', {
        value: { runtime: {}, loadTimes: () => ({}), csi: () => ({}) },
        configurable: true,
        writable: true,
      });
    }
  } catch (e) {}
})();`;

/** Mask the remaining automation tells that context options can't cover. */
export async function applyStealthInitScript(context: BrowserContext): Promise<void> {
  await context.addInitScript(STEALTH_INIT_SCRIPT).catch(() => {});
}

/** Small human-like pause between field interactions. */
export function humanDelay(minMs = 50, maxMs = 250): Promise<void> {
  const ms = Math.floor(minMs + Math.random() * (maxMs - minMs));
  return new Promise((r) => setTimeout(r, ms));
}
