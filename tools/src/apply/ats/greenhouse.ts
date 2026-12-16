import type { Page } from "playwright";
import { runAtsFormFlow } from "./form-flow.js";
import type { AtsHandlerContext, AtsHandlerResult } from "./types.js";

async function clickIfVisible(page: Page, selector: string): Promise<boolean> {
  const el = page.locator(selector).first();
  if ((await el.count()) === 0) return false;
  await el.click().catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  return true;
}

export async function runGreenhouseAts(ctx: AtsHandlerContext): Promise<AtsHandlerResult> {
  const { page, account, accountCreated } = ctx;

  const flow = await runAtsFormFlow({
    page,
    resumePdfPath: ctx.resumePdfPath,
    live: ctx.live,
    platform: "greenhouse",
    beforePageLoop: async () => {
      await new Promise((r) => setTimeout(r, 2000));
      await clickIfVisible(page, "a:has-text('Apply for this job'), button:has-text('Apply for this job')");
      if (accountCreated || (await page.locator("input[type='password']").count()) > 0) {
        const emailInput = page.locator("#email, input[type='email']").first();
        if ((await emailInput.count()) > 0) await emailInput.fill(account.email);
        const pwd = page.locator("input[type='password']").first();
        if ((await pwd.count()) > 0 && accountCreated) await pwd.fill(account.password);
        await clickIfVisible(page, "button:has-text('Create Account'), input[type='submit']");
      }
    },
  });

  return {
    ok: flow.ok,
    stepsReached: flow.stepsReached,
    blockers: flow.blockers,
  };
}
