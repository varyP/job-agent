import type { LlmProvider, LlmRequest, LlmResult } from "../provider.js";

export const noneProvider: LlmProvider = {
  name: "none",
  async complete<T>(_req: LlmRequest<T>): Promise<LlmResult<T>> {
    return { status: "unavailable", reason: "provider_none" };
  },
};
