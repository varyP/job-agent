import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { parse, stringify } from 'yaml';
import { agentsRoot, resolveDashboardPerson } from '@/lib/person';

const VALID_STATUSES = ['discovered', 'tailored', 'applied', 'blocked', 'failed', 'filtered'];

function queuePathFor(personId: string): string {
  return path.join(agentsRoot(), personId, 'output/jobs/queue.json');
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const resolved = resolveDashboardPerson(searchParams.get('person'));
  if (!resolved.ok) {
    return NextResponse.json({ error: resolved.error }, { status: resolved.status });
  }
  const queuePath = queuePathFor(resolved.id);
  if (!fs.existsSync(queuePath)) {
    return NextResponse.json({ person: resolved.id, jobs: [] });
  }
  try {
    const jobs = parse(fs.readFileSync(queuePath, 'utf-8')) ?? [];
    return NextResponse.json({ person: resolved.id, jobs });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const { jobId, status, person } = body ?? {};
    const resolved = resolveDashboardPerson(person);
    if (!resolved.ok) {
      return NextResponse.json({ error: resolved.error }, { status: resolved.status });
    }
    const queuePath = queuePathFor(resolved.id);

    if (!jobId || !status) {
      return NextResponse.json({ error: 'Missing jobId or status' }, { status: 400 });
    }

    if (!VALID_STATUSES.includes(status)) {
      return NextResponse.json(
        { error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` },
        { status: 400 }
      );
    }

    if (!fs.existsSync(queuePath)) {
      return NextResponse.json({ error: 'Queue file not found' }, { status: 404 });
    }

    const data = fs.readFileSync(queuePath, 'utf-8');
    const jobs = parse(data) ?? [];

    const job = jobs.find((j: any) => j.id === jobId);
    if (!job) {
      return NextResponse.json({ error: `Job not found: ${jobId}` }, { status: 404 });
    }

    job.status = status;
    fs.writeFileSync(queuePath, stringify(jobs));

    return NextResponse.json({ success: true, person: resolved.id, jobId, status });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
