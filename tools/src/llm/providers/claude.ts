import { extractJsonObject, type LlmProvider, type LlmRequest, type LlmResult } from "../provider.js";

export function claudeProvider(opts: { model: string; apiKeyEnv: string }): LlmProvider {
  return {
    name: "claude",
    async complete<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
      const apiKey = process.env[opts.apiKeyEnv]?.trim();
      if (!apiKey) {
        return { status: "unavailable", reason: `missing_${opts.apiKeyEnv}` };
      }
      try {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: opts.model,
            max_tokens: req.maxOutputTokens,
            temperature: 0.2,
            messages: [{ role: "user", content: req.prompt }],
          }),
        });
        if (!res.ok) {
          return { status: "unavailable", reason: `claude_http_${res.status}` };
        }
        const data = (await res.json()) as {
          content?: Array<{ type: string; text?: string }>;
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        const text = (data.content ?? []).map((b) => b.text ?? "").join("\n");
        const parsed = req.schema.parse(extractJsonObject(text));
        const tokens = (data.usage?.input_tokens ?? 0) + (data.usage?.output_tokens ?? 0);
        return { status: "ok", value: parsed, source: "claude", tokens: tokens || undefined };
      } catch (err) {
        return { status: "unavailable", reason: `claude_error:${(err as Error).message}` };
      }
    },
  };
}
