import { extractJsonObject, type LlmProvider, type LlmRequest, type LlmResult } from "../provider.js";

export function openaiCompatibleProvider(opts: {
  name: string;
  baseUrlEnv: string;
  apiKeyEnv: string;
  model: string;
}): LlmProvider {
  return {
    name: opts.name,
    async complete<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
      const baseUrl = process.env[opts.baseUrlEnv]?.trim()?.replace(/\/+$/, "");
      if (!baseUrl) {
        return { status: "unavailable", reason: `missing_${opts.baseUrlEnv}` };
      }
      const apiKey = process.env[opts.apiKeyEnv]?.trim();
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      try {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers,
          body: JSON.stringify({
            model: opts.model,
            temperature: 0.2,
            max_tokens: req.maxOutputTokens,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: req.prompt }],
          }),
        });
        if (!res.ok) {
          return { status: "unavailable", reason: `${opts.name}_http_${res.status}` };
        }
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { total_tokens?: number };
        };
        const text = data.choices?.[0]?.message?.content ?? "";
        const parsed = req.schema.parse(extractJsonObject(text));
        return {
          status: "ok",
          value: parsed,
          source: opts.name,
          tokens: data.usage?.total_tokens,
        };
      } catch (err) {
        return { status: "unavailable", reason: `${opts.name}_error:${(err as Error).message}` };
      }
    },
  };
}
