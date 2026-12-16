import type { Page } from "playwright";
import type { AtsPlatform, SiteAccount } from "../../types.js";

export interface AtsHandlerContext {
  page: Page;
  resumePdfPath: string;
  live: boolean;
  account: SiteAccount;
  accountCreated: boolean;
  platform?: AtsPlatform;
}

export interface AtsHandlerResult {
  ok: boolean;
  stepsReached: number;
  blockers: string[];
}
