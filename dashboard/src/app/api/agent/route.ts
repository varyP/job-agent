import { NextResponse } from 'next/server';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { agentsRoot, resolveDashboardPerson } from '@/lib/person';

const TOOLS_DIR = path.join(process.cwd(), '../tools');

function pidFileFor(personId: string): string {
  return path.join(agentsRoot(), personId, 'output/agent.pid');
}

function isAgentRunning(personId: string): boolean {
  const pidFile = pidFileFor(personId);
  try {
    if (!fs.existsSync(pidFile)) return false;
    const pid = parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
    if (isNaN(pid)) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
    return false;
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const resolved = resolveDashboardPerson(searchParams.get('person'));
  if (!resolved.ok) {
    return NextResponse.json({ error: resolved.error }, { status: resolved.status });
  }
  return NextResponse.json({ person: resolved.id, running: isAgentRunning(resolved.id) });
}

export async function POST(request: Request) {
  const { searchParams } = new URL(request.url);
  const resolved = resolveDashboardPerson(searchParams.get('person'));
  if (!resolved.ok) {
    return NextResponse.json({ error: resolved.error }, { status: resolved.status });
  }
  const personId = resolved.id;

  if (isAgentRunning(personId)) {
    return NextResponse.json({ error: 'Agent is already running' }, { status: 409 });
  }

  try {
    const pidFile = pidFileFor(personId);
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });

    const child = spawn(process.execPath, ['dist/cli.js', '--person', personId, 'run', 'full_hunt'], {
      cwd: TOOLS_DIR,
      env: {
        ...process.env,
        CV_AGENT_LINKEDIN_SEARCH: '1',
      },
      detached: true,
      stdio: 'ignore',
    });

    child.unref();

    if (child.pid) {
      fs.writeFileSync(pidFile, String(child.pid));
    }

    return NextResponse.json({ started: true, person: personId, pid: child.pid });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
