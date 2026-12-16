import type { Page } from "playwright";
import { fillInputsInScope } from "./fill-common.js";
import { runAtsFormFlow } from "./form-flow.js";
import type { AtsHandlerContext, AtsHandlerResult } from "./types.js";

async function clickIfVisible(page: Page, selector: string): Promise<boolean> {
  const el = page.locator(selector).first();
  if ((await el.count()) === 0) return false;
  await el.click().catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  return true;
}

async function tryAuth(page: Page, email: string, password: string, create: boolean): Promise<void> {
  if (create) {
    await clickIfVisible(page, "a:has-text('Create Account'), button:has-text('Create Account')");
    await fillInputsInScope(page);
    const pwd = page.locator("input[type='password']").first();
    if ((await pwd.count()) > 0) await pwd.fill(password).catch(() => {});
    await clickIfVisible(page, "button:has-text('Create Account'), button:has-text('Register')");
  } else {
    await clickIfVisible(page, "button:has-text('Sign In'), a:has-text('Sign In')");
    const emailInput = page.locator("input[type='email'], input[name*='email']").first();
    if ((await emailInput.count()) > 0) await emailInput.fill(email);
    const pwd = page.locator("input[type='password']").first();
    if ((await pwd.count()) > 0) await pwd.fill(password);
    await clickIfVisible(page, "button:has-text('Sign In'), button[type='submit']");
  }
}

export async function runWorkdayAts(ctx: AtsHandlerContext): Promise<AtsHandlerResult> {
  const { page, account, accountCreated } = ctx;

  const flow = await runAtsFormFlow({
    page,
    resumePdfPath: ctx.resumePdfPath,
    live: ctx.live,
    platform: "workday",
    beforePageLoop: async () => {
      await new Promise((r) => setTimeout(r, 2000));
      await clickIfVisible(page, "[data-automation-id='jobApplyButton'], a:has-text('Apply')");
      
      const applyOptions = page.locator("[data-automation-id='autofillWithResume'], [data-automation-id='applyManually'], a:has-text('Autofill with Resume'), button:has-text('Autofill with Resume'), a:has-text('Apply Manually'), button:has-text('Apply Manually')").first();
      try {
        await applyOptions.waitFor({ state: "visible", timeout: 5000 });
        const chooserPromise = page.waitForEvent("filechooser", { timeout: 3000 }).catch(() => null);
        await applyOptions.click();
        const chooser = await chooserPromise;
        if (chooser) {
          await chooser.setFiles(ctx.resumePdfPath).catch(() => {});
          await new Promise((r) => setTimeout(r, 3000));
        } else {
          await new Promise((r) => setTimeout(r, 1500));
        }
      } catch (e) {
        // Modal didn't appear or timeout
      }
      
      const needsAuth = (await page.locator("text=/Sign In|Create Account|Log In/i").count()) > 0;
      if (needsAuth) {
        await tryAuth(page, account.email, account.password, accountCreated);
      }
    },

  });

  return {
    ok: flow.ok,
    stepsReached: flow.stepsReached,
    blockers: flow.blockers,
  };
}
