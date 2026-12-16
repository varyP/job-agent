import fs from 'fs';
import path from 'path';
import { parse } from 'yaml';

export const VALID_PERSON_ID = /^[a-z][a-z0-9-]{1,31}$/;
export const VALID_JOB_ID = /^(?!.*\.\.)[\w.-]+$/;

export interface DashboardPerson {
  id: string;
  name: string;
  owner: string;
}

export function agentsRoot(): string {
  return path.join(process.cwd(), '../agents');
}

export function listDashboardPeople(): DashboardPerson[] {
  const root = agentsRoot();
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: DashboardPerson[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    if (!VALID_PERSON_ID.test(entry.name)) continue;
    const manifestPath = path.join(root, entry.name, 'agent.yaml');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const m = parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
      out.push({
        id: entry.name,
        name: typeof m.name === 'string' ? m.name : entry.name,
        owner: typeof m.owner === 'string' ? m.owner : entry.name,
      });
    } catch {
      out.push({ id: entry.name, name: entry.name, owner: entry.name });
    }
  }
  return out;
}

export function resolveDashboardPerson(raw: string | null | undefined): { ok: true; id: string } | { ok: false; error: string; status: number } {
  const people = listDashboardPeople();
  const id = (raw ?? '').trim() || (people[0]?.id ?? '');
  if (!id || !VALID_PERSON_ID.test(id)) {
    return { ok: false, error: 'Invalid person id', status: 400 };
  }
  const manifestPath = path.join(agentsRoot(), id, 'agent.yaml');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, error: `Unknown person: ${id}`, status: 404 };
  }
  return { ok: true, id };
}
