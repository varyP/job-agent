import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import path from "node:path";
import { AGENT_ROOT } from "../paths.js";

function inboxPath(): string {
  return path.join(AGENT_ROOT, "memory/inbox.yaml");
}

export interface InboxDrop {
  id: string;
  type: "job_url" | "site" | "screening_answer" | "cv_correction" | "note" | "preference";
  content: string;
  meta?: Record<string, string>;
  received_at: string;
  processed: boolean;
}

export function loadInbox(): { drops: InboxDrop[] } {
  const p = inboxPath();
  if (!fs.existsSync(p)) return { drops: [] };
  return parseYaml(fs.readFileSync(p, "utf8")) as { drops: InboxDrop[] };
}

export function saveInbox(data: { drops: InboxDrop[] }): void {
  const p = inboxPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, stringifyYaml(data));
}

export function addDrop(type: InboxDrop["type"], content: string, meta?: Record<string, string>): InboxDrop {
  const inbox = loadInbox();
  const drop: InboxDrop = {
    id: `drop-${Date.now()}`,
    type,
    content: content.trim(),
    meta,
    received_at: new Date().toISOString(),
    processed: false,
  };
  inbox.drops.push(drop);
  saveInbox(inbox);
  return drop;
}

export function markProcessed(ids: string[]): void {
  const inbox = loadInbox();
  for (const d of inbox.drops) {
    if (ids.includes(d.id)) d.processed = true;
  }
  saveInbox(inbox);
}

export function pendingDrops(): InboxDrop[] {
  return loadInbox().drops.filter((d) => !d.processed);
}
