import { runAtsFormFlow } from "./form-flow.js";
import {
  clickSubmitButton,
  detectCaptcha,
  isCaptchaSolved,
  waitForCaptchaAndResubmit,
  waitForCaptchaSolve,
} from "./captcha.js";
import type { AtsHandlerContext, AtsHandlerResult } from "./types.js";

export { clickSubmitButton, detectCaptcha, isCaptchaSolved, waitForCaptchaAndResubmit, waitForCaptchaSolve };

/** Resume path: auto-submit when captcha already solved, or wait for user then submit. */
export async function autoSubmitAfterCaptcha(page: import("playwright").Page): Promise<{
  submitClicked: boolean;
  captchaHandled: boolean;
}> {
  const hasCaptcha = await detectCaptcha(page);

  if (hasCaptcha && !(await isCaptchaSolved(page))) {
    const wait = await waitForCaptchaAndResubmit(page);
    return { submitClicked: wait.submitClicked, captchaHandled: true };
  }

  const clicked = await clickSubmitButton(page);
  return { submitClicked: clicked, captchaHandled: hasCaptcha };
}

export async function runGenericAts(ctx: AtsHandlerContext): Promise<AtsHandlerResult> {
  const platform = ctx.platform ?? "custom";
  const flow = await runAtsFormFlow({
    page: ctx.page,
    resumePdfPath: ctx.resumePdfPath,
    live: ctx.live,
    platform,
  });
  return {
    ok: flow.ok,
    stepsReached: flow.stepsReached,
    blockers: flow.blockers,
  };
}
