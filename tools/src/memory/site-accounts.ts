import crypto from "node:crypto";
import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { activePerson } from "../person/context.js";
import { loadProfile } from "../profile.js";
import { SITE_ACCOUNTS_PATH } from "../paths.js";
import type { SiteAccount, SiteAccountsFile } from "../types.js";

function defaultFile(): SiteAccountsFile {
  const profile = loadProfile();
  return {
    default_identity: {
      email: profile.personal.email,
      name: profile.personal.name,
      phone: profile.personal.phone,
    },
    sites: {},
  };
}

export function loadSiteAccounts(): SiteAccountsFile {
  if (!fs.existsSync(SITE_ACCOUNTS_PATH)) return defaultFile();
  const data = parseYaml(fs.readFileSync(SITE_ACCOUNTS_PATH, "utf8")) as SiteAccountsFile;
  if (!data.sites) data.sites = {};
  if (!data.default_identity) {
    const d = defaultFile();
    data.default_identity = d.default_identity;
  }
  return data;
}

export function saveSiteAccounts(data: SiteAccountsFile): void {
  fs.mkdirSync(SITE_ACCOUNTS_PATH.replace(/\/[^/]+$/, ""), { recursive: true });
  fs.writeFileSync(SITE_ACCOUNTS_PATH, stringifyYaml(data));
}

export function registrableDomain(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const parts = host.split(".");
    if (parts.length <= 2) return host;
    return parts.slice(-2).join(".");
  } catch {
    return url;
  }
}

export function siteKeyFromUrl(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
}

export function getSiteAccount(url: string): SiteAccount | null {
  const data = loadSiteAccounts();
  const host = siteKeyFromUrl(url);
  const reg = registrableDomain(url);
  return data.sites[host] ?? data.sites[reg] ?? null;
}

function stablePassword(domain: string, email: string): string {
  const seed = `${activePerson().id}:${domain}:${email}`;
  const hash = crypto.createHash("sha256").update(seed).digest("base64url").slice(0, 16);
  return `Rm!${hash}9`;
}

export function getOrCreateSiteAccount(url: string): { key: string; account: SiteAccount; created: boolean } {
  const data = loadSiteAccounts();
  const key = siteKeyFromUrl(url);
  const existing = data.sites[key];
  if (existing) {
    existing.last_used = new Date().toISOString();
    saveSiteAccounts(data);
    return { key, account: existing, created: false };
  }

  const email = data.default_identity.email;
  const account: SiteAccount = {
    email,
    password: stablePassword(key, email),
    created_at: new Date().toISOString(),
    last_used: new Date().toISOString(),
    account_created_by_agent: true,
    browser_profile: key.replace(/[^a-z0-9.-]/gi, "_"),
  };
  data.sites[key] = account;
  saveSiteAccounts(data);
  return { key, account, created: true };
}

export function setSiteAccountPassword(domain: string, password: string): void {
  const data = loadSiteAccounts();
  const email = data.default_identity.email;
  const now = new Date().toISOString();
  data.sites[domain] = {
    email,
    password,
    created_at: data.sites[domain]?.created_at ?? now,
    last_used: now,
    account_created_by_agent: false,
    browser_profile: domain.replace(/[^a-z0-9.-]/gi, "_"),
  };
  saveSiteAccounts(data);
}

export function listSiteDomains(): string[] {
  return Object.keys(loadSiteAccounts().sites);
}
