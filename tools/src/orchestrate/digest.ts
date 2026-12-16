import type { PersonContext } from "../person/context.js";

export interface DigestRole {
  job_id: string;
  company: string;
  title: string;
  location: string;
  match_score: number;
  url: string;
}

export interface SweepDigest {
  person: string;
  expected_name: string;
  new_roles: DigestRole[];
  ready_to_apply: DigestRole[];
  paused: DigestRole[];
  counts: {
    new_roles: number;
    ready_to_apply: number;
    paused: number;
    skipped: number;
  };
  message_markdown: string;
}

/**
 * Render a concise, En-GB sweep digest message with no em dashes so any
 * calling LLM (Muse, Claude, Gemini) can relay it verbatim without burning
 * inference tokens.
 */
export function buildDigest(
  person: PersonContext,
  params: {
    newRoles: DigestRole[];
    readyToApply: DigestRole[];
    paused: DigestRole[];
    skippedCount: number;
  }
): SweepDigest {
  const lines: string[] = [];
  lines.push(`Daily job sweep for ${person.expectedName} (${person.id})`);
  lines.push("");

  if (params.newRoles.length > 0) {
    lines.push(`New roles (${params.newRoles.length}, marked asked):`);
    for (const r of params.newRoles) {
      const scorePct = Math.round(r.match_score * 100);
      lines.push(`- [${r.job_id}] ${r.company}: ${r.title} (${r.location}, ${scorePct}% match) ${r.url}`);
    }
    lines.push("");
    lines.push(
      `Reply with the job IDs to approve, or run: cv-agent --person ${person.id} approve --job ${params.newRoles
        .map((r) => r.job_id)
        .join(",")}`
    );
  } else {
    lines.push("No new roles found in this sweep.");
  }

  if (params.readyToApply.length > 0) {
    lines.push("");
    lines.push(`Approved and ready to apply (${params.readyToApply.length}):`);
    for (const r of params.readyToApply) {
      lines.push(`- [${r.job_id}] ${r.company}: ${r.title}`);
    }
  }

  if (params.paused.length > 0) {
    lines.push("");
    lines.push(`Paused applications (${params.paused.length}):`);
    for (const r of params.paused) {
      lines.push(`- [${r.job_id}] ${r.company}: ${r.title} (run cv-agent --person ${person.id} resume --job ${r.job_id})`);
    }
  }

  return {
    person: person.id,
    expected_name: person.expectedName,
    new_roles: params.newRoles,
    ready_to_apply: params.readyToApply,
    paused: params.paused,
    counts: {
      new_roles: params.newRoles.length,
      ready_to_apply: params.readyToApply.length,
      paused: params.paused.length,
      skipped: params.skippedCount,
    },
    message_markdown: lines.join("\n"),
  };
}
