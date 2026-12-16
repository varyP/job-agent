import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { PersonContext } from "../person/context.js";
import { writeCache } from "./cache.js";

export const TailorSelectionSchema = z.object({
  experience_bullet_ids: z.array(z.string()),
  project_ids: z.array(z.string()).default([]),
});

export const ScreeningAnswerSchema = z.object({
  answer: z.string().min(1),
  grounded_in: z.array(z.string()).min(1),
});

export const TASK_JSON_SCHEMAS: Record<string, Record<string, unknown>> = {
  tailor_select: {
    type: "object",
    required: ["experience_bullet_ids", "project_ids"],
    properties: {
      experience_bullet_ids: { type: "array", items: { type: "string" } },
      project_ids: { type: "array", items: { type: "string" } },
    },
  },
  screening_answer: {
    type: "object",
    required: ["answer", "grounded_in"],
    properties: {
      answer: { type: "string" },
      grounded_in: { type: "array", items: { type: "string" } },
    },
  },
};

export interface PendingLlmRequest {
  id: string;
  task: "tailor_select" | "screening_answer";
  person: string;
  cacheKey: string;
  prompt: string;
  json_schema: Record<string, unknown>;
  context: Record<string, unknown>;
  respond: string;
  status: "pending" | "answered";
  created_at: string;
  answered_at?: string;
}

export function requestPath(requestsDir: string, id: string): string {
  const safe = id.replace(/[^a-z0-9_-]/gi, "_");
  return path.join(requestsDir, `${safe}.json`);
}

export function createExternalRequest(
  person: PersonContext,
  params: {
    task: "tailor_select" | "screening_answer";
    cacheKey: string;
    prompt: string;
    context: Record<string, unknown>;
  }
): PendingLlmRequest {
  const id = `${params.task}-${params.cacheKey.slice(0, 12)}-${crypto.randomBytes(2).toString("hex")}`;
  // Reuse any existing pending request with the same task + cacheKey so sweeps stay idempotent.
  const existing = listPendingLlmRequests(person).find(
    (r) => r.task === params.task && r.cacheKey === params.cacheKey
  );
  if (existing) return existing;

  const req: PendingLlmRequest = {
    id,
    task: params.task,
    person: person.id,
    cacheKey: params.cacheKey,
    prompt: params.prompt,
    json_schema: TASK_JSON_SCHEMAS[params.task] ?? {},
    context: params.context,
    respond: `cv-agent --person ${person.id} llm-answer --id ${id} --file <answer.json>`,
    status: "pending",
    created_at: new Date().toISOString(),
  };

  fs.mkdirSync(person.paths.llmRequestsDir, { recursive: true });
  fs.writeFileSync(requestPath(person.paths.llmRequestsDir, id), JSON.stringify(req, null, 2));
  return req;
}

export function listPendingLlmRequests(person: PersonContext): PendingLlmRequest[] {
  const dir = person.paths.llmRequestsDir;
  if (!fs.existsSync(dir)) return [];
  const out: PendingLlmRequest[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as PendingLlmRequest;
      if (rec && rec.status === "pending") out.push(rec);
    } catch {
      // skip malformed request
    }
  }
  return out;
}

export function submitLlmAnswer(
  person: PersonContext,
  requestId: string,
  payload: unknown
): { id: string; task: string; cacheKey: string; value: unknown } {
  const p = requestPath(person.paths.llmRequestsDir, requestId);
  if (!fs.existsSync(p)) {
    throw new Error(`LLM request not found: ${requestId}`);
  }
  const req = JSON.parse(fs.readFileSync(p, "utf8")) as PendingLlmRequest;
  const schema = req.task === "tailor_select" ? TailorSelectionSchema : ScreeningAnswerSchema;
  const parsed = schema.parse(payload);

  writeCache(person.paths.llmCacheDir, req.task, req.cacheKey, "external", parsed);
  req.status = "answered";
  req.answered_at = new Date().toISOString();
  fs.writeFileSync(p, JSON.stringify(req, null, 2));
  return { id: req.id, task: req.task, cacheKey: req.cacheKey, value: parsed };
}
