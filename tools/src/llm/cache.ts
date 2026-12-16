import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function normalizeJd(jd: string): string {
  return jd
    .toLowerCase()
    .replace(/equal opportunity employer[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeQuestion(q: string): string {
  return q.toLowerCase().replace(/\s+/g, " ").trim();
}

export function cacheEntryPath(cacheDir: string, task: string, cacheKey: string): string {
  const safeKey = cacheKey.replace(/[^a-z0-9_-]/gi, "_");
  return path.join(cacheDir, task, `${safeKey}.json`);
}

export interface CacheEntry<T> {
  task: string;
  cacheKey: string;
  provider: string;
  createdAt: string;
  value: T;
}

export function readCache<T>(cacheDir: string, task: string, cacheKey: string): CacheEntry<T> | null {
  const p = cacheEntryPath(cacheDir, task, cacheKey);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as CacheEntry<T>;
  } catch {
    return null;
  }
}

export function writeCache<T>(
  cacheDir: string,
  task: string,
  cacheKey: string,
  provider: string,
  value: T
): void {
  const p = cacheEntryPath(cacheDir, task, cacheKey);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const entry: CacheEntry<T> = {
    task,
    cacheKey,
    provider,
    createdAt: new Date().toISOString(),
    value,
  };
  fs.writeFileSync(p, JSON.stringify(entry, null, 2));
}
