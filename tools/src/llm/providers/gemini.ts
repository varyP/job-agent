import { GoogleGenerativeAI } from "@google/generative-ai";
import { extractJsonObject, type LlmProvider, type LlmRequest, type LlmResult } from "../provider.js";

export function geminiProvider(modelName = "gemini-2.5-flash"): LlmProvider {
  return {
    name: "gemini",
    async complete<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
      const keyEnv = req.person.manifest.llm.api_key_env ?? "GEMINI_API_KEY";
      const apiKey = process.env[keyEnv]?.trim();
      if (!apiKey) {
        return { status: "unavailable", reason: `missing_${keyEnv}` };
      }
      try {
        const genAI = new GoogleGenerativeAI(apiKey);
        const model = genAI.getGenerativeModel({
          model: modelName,
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: req.maxOutputTokens,
          },
        });
        const TIMEOUT_MS = 30_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          model.generateContent([{ text: req.prompt }]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`gemini_timeout:${TIMEOUT_MS}ms`)), TIMEOUT_MS);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        const raw = extractJsonObject(result.response.text());
        const parsed = req.schema.parse(raw);
        return { status: "ok", value: parsed, source: "gemini" };
      } catch (err) {
        return { status: "unavailable", reason: `gemini_error:${(err as Error).message}` };
      }
    },
  };
}
