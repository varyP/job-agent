import path from "node:path";
import { runAtsFormFlow } from "./form-flow.js";
import {
  attachAndVerifyResume,
  scrollAndFillLeverPage,
  fillLeverProfileFields,
} from "./fill-common.js";
import { recordAtsPattern } from "../../memory/ats-patterns.js";
import type { AtsHandlerContext, AtsHandlerResult } from "./types.js";

export async function runLeverAts(ctx: AtsHandlerContext): Promise<AtsHandlerResult> {
  const { page } = ctx;

  const flow = await runAtsFormFlow({
    page,
    resumePdfPath: ctx.resumePdfPath,
    live: ctx.live,
    platform: ctx.platform ?? "lever",
    beforePageLoop: async () => {
      const applyLink = page.locator("a.postings-btn, a:has-text('Apply for this job')").first();
      if ((await applyLink.count().catch(() => 0)) > 0 && (await applyLink.isVisible().catch(() => false))) {
        await applyLink.click().catch(() => {});
        await page
          .waitForSelector(
            "form, .application-form, .application-question, input[name='resume'], input[type='file']",
            { timeout: 20000 }
          )
          .catch(() => {});
        await new Promise((r) => setTimeout(r, 1500));
      }
      await page.keyboard.press("Escape").catch(() => {});
      // Dismiss OneTrust / cookie overlays that block the submit button.
      const cookieDismiss = page.locator(
        "#onetrust-accept-btn-handler, #onetrust-reject-all-handler, .onetrust-close-btn-handler, button:has-text('Accept All Cookies')"
      ).first();
      if ((await cookieDismiss.count().catch(() => 0)) > 0 && (await cookieDismiss.isVisible().catch(() => false))) {
        await cookieDismiss.click().catch(() => {});
        await new Promise((r) => setTimeout(r, 500));
      }
    },
    afterFillPass: async () => {
      const profileFilled = await fillLeverProfileFields(page);
      console.log(`  Lever profile fields: ${profileFilled} filled`);

      await page
        .waitForSelector("input#resume-upload-input, a.postings-btn.visible-resume-upload", {
          state: "attached",
          timeout: 15000,
        })
        .catch(() => {});

      const attach = await attachAndVerifyResume(
        page,
        page,
        ctx.resumePdfPath,
        "input#resume-upload-input, input.application-file-input[name='resume']"
      );
      console.log(
        attach.attached
          ? `  Lever CV attach: verified ${attach.filename ?? path.basename(ctx.resumePdfPath)} (${attach.via ?? "ok"})`
          : "  Lever CV attach: NOT verified — blocking submit"
      );
      if (!attach.attached) {
        throw new Error("resume_not_attached");
      }

      const result = await scrollAndFillLeverPage(page);
      console.log(
        `  Lever questions: filled ${result.filled} fields in ${result.elapsedMs}ms`
      );
      if (result.unfilledRequired.length > 0) {
        console.warn(`  Lever required still empty: ${result.unfilledRequired.join("; ")}`);
      }

      if (attach.attached) {
        recordAtsPattern("lever", {
          resume_upload_selector: "input[type='file']",
          field_mappings: {
            "Full name": "input[name='name']",
            Email: "input[name='email']",
            Phone: "input[name='phone']",
            "Current location": "input[name='location']",
            "ATTACH RESUME/CV": "button.postings-btn:has-text('ATTACH')",
            custom_questions: "li.application-question, .application-question",
          },
        });
      }
    },
    fillPage: scrollAndFillLeverPage,
  });

  return {
    ok: flow.ok,
    stepsReached: flow.stepsReached,
    blockers: flow.blockers,
  };
}
