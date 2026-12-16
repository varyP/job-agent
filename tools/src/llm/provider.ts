import { z } from "zod";
import type { PersonContext } from "../person/context.js";
import { readCache, writeCache } from "./cache.js";
import { recordLlmCall, todayLlmCalls } from "../orchestrate/ledger.js";
import { noneProvider } from "./providers/none.js";
import { externalProvider } from "./providers/external.js";
import { geminiProvider } from "./providers/gemini.js";
import { claudeProvider } from "./providers/claude.js";
import { openaiCompatibleProvider } from "./providers/openai-compatible.js";

export type LlmTask = "tailor_select" | "screening_answer";

export interface LlmRequest<T> {
  task: LlmTask;
  person: PersonContext;
  cacheKey: string;
  prompt: string;
  schema: z.ZodType<T>;
  maxOutputTokens: number;
  context: Record<string, unknown>;
}

export type LlmResult<T> =
  | { status: "ok"; value: T; source: "cache" | string; tokens?: number }
  | { status: "deferred"; requestId: string }
  | { status: "unavailable"; reason: string };

export interface LlmProvider {
  name: string;
  complete<T>(req: LlmRequest<T>): Promise<LlmResult<T>>;
}

export function extractJsonObject(text: string): unknown {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Could not parse JSON object from LLM response");
  return JSON.parse(match[0]);
}

export function resolveProvider(person: PersonContext): LlmProvider {
  const cfg = person.manifest.llm;
  if (cfg.provider === "none") return noneProvider;
  if (cfg.provider === "external") return externalProvider;
  if (cfg.provider === "muse") {
    const baseUrlEnv = cfg.base_url_env ?? "MUSE_BASE_URL";
    if (process.env[baseUrlEnv]?.trim()) {
      return openaiCompatibleProvider({
        name: "muse",
        baseUrlEnv,
        apiKeyEnv: cfg.api_key_env ?? "MUSE_API_KEY",
        model: cfg.model ?? "muse",
      });
    }
    return externalProvider;
  }
  if (cfg.provider === "gemini") return geminiProvider(cfg.model ?? "gemini-2.5-flash");
  if (cfg.provider === "claude") {
    return claudeProvider({
      model: cfg.model ?? "claude-sonnet-5-5",
      apiKeyEnv: cfg.api_key_env ?? "ANTHROPIC_API_KEY",
    });
  }
  if (cfg.provider === "openai-compatible") {
    return openaiCompatibleProvider({
      name: "openai-compatible",
      baseUrlEnv: cfg.base_url_env ?? "OPENAI_BASE_URL",
      apiKeyEnv: cfg.api_key_env ?? "OPENAI_API_KEY",
      model: cfg.model ?? "gpt-4o-mini",
    });
  }
  return noneProvider;
}

export async function llmComplete<T>(
  person: PersonContext,
  req: Omit<LlmRequest<T>, "person">
): Promise<LlmResult<T>> {
  const cfg = person.manifest.llm;
  if (!cfg.tasks[req.task]) {
    return { status: "unavailable", reason: "task_disabled" };
  }

  const hit = readCache<T>(person.paths.llmCacheDir, req.task, req.cacheKey);
  if (hit) {
    const validated = req.schema.safeParse(hit.value);
    if (validated.success) {
      return { status: "ok", value: validated.data, source: "cache" };
    }
  }

  if (todayLlmCalls(person) >= cfg.daily_call_cap) {
    return { status: "unavailable", reason: "budget" };
  }

  const provider = resolveProvider(person);
  const res = await provider.complete({ ...req, person });
  const countsTowardBudget =
    provider.name !== "none" &&
    provider.name !== "external" &&
    !(res.status === "unavailable" && res.reason.startsWith("missing_"));

  if (countsTowardBudget) {
    recordLlmCall(person, 1);
  }

  if (res.status === "ok") {
    const parsed = req.schema.parse(res.value);
    writeCache(person.paths.llmCacheDir, req.task, req.cacheKey, provider.name, parsed);
    return { ...res, value: parsed };
  }
  return res;
}
