import type { LlmProvider, LlmRequest, LlmResult } from "../provider.js";
import { createExternalRequest } from "../requests.js";

export const externalProvider: LlmProvider = {
  name: "external",
  async complete<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
    const created = createExternalRequest(req.person, {
      task: req.task,
      cacheKey: req.cacheKey,
      prompt: req.prompt,
      context: req.context,
    });
    return { status: "deferred", requestId: created.id };
  },
};
