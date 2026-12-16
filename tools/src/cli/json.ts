export type ExitKind = "ok" | "needs_user" | "needs_llm" | "paused" | "blocked" | "error";

export const EXIT_CODES: Record<ExitKind, number> = {
  ok: 0,
  needs_user: 10,
  needs_llm: 11,
  paused: 12,
  blocked: 13,
  error: 1,
};

export interface NextAction {
  kind: "ask_user" | "run" | "answer_llm" | "resume" | "edit";
  command?: string;
  message?: string;
  job_ids?: string[];
}

export interface LlmRequestRef {
  id: string;
  task: string;
  respond: string;
}

export interface CliEnvelope<T = unknown> {
  schema: "cv-agent/v1";
  command: string;
  person: string | null;
  ok: boolean;
  exit: ExitKind;
  data: T;
  next_actions: NextAction[];
  llm_requests?: LlmRequestRef[];
  warnings: string[];
  run_id?: string;
}

let jsonModeActive = false;

export function isJsonMode(): boolean {
  return jsonModeActive;
}

/**
 * Redirect console.log / console.info to stderr so stdout carries only one
 * clean JSON envelope when `--json` is passed.
 */
export function installJsonMode(): void {
  if (jsonModeActive) return;
  jsonModeActive = true;
  const toStderr = (...args: unknown[]) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
}

export function buildEnvelope<T>(params: {
  command: string;
  person: string | null;
  exit: ExitKind;
  data: T;
  next_actions?: NextAction[];
  llm_requests?: LlmRequestRef[];
  warnings?: string[];
  run_id?: string;
}): CliEnvelope<T> {
  return {
    schema: "cv-agent/v1",
    command: params.command,
    person: params.person,
    ok: params.exit !== "error" && params.exit !== "blocked",
    exit: params.exit,
    data: params.data,
    next_actions: params.next_actions ?? [],
    ...(params.llm_requests?.length ? { llm_requests: params.llm_requests } : {}),
    warnings: params.warnings ?? [],
    ...(params.run_id ? { run_id: params.run_id } : {}),
  };
}

export function emitJsonEnvelope<T>(env: CliEnvelope<T>): void {
  process.stdout.write(`${JSON.stringify(env, null, 2)}\n`);
}

/** Await stdout flush before calling process.exit so >64KB pipes never truncate. */
export async function emitJsonAndExit<T>(env: CliEnvelope<T>, exitCode: number): Promise<never> {
  const payload = `${JSON.stringify(env, null, 2)}\n`;
  await new Promise<void>((resolve) => {
    process.stdout.write(payload, () => resolve());
  });
  process.exit(exitCode);
}
