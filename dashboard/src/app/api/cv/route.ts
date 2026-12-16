import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { agentsRoot, resolveDashboardPerson, VALID_JOB_ID } from '@/lib/person';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const jobId = searchParams.get('jobId');
  const resolved = resolveDashboardPerson(searchParams.get('person'));
  if (!resolved.ok) {
    return new NextResponse(resolved.error, { status: resolved.status });
  }

  if (!jobId || !VALID_JOB_ID.test(jobId)) {
    return new NextResponse('Invalid or missing jobId', { status: 400 });
  }

  try {
    const baseDir = path.join(agentsRoot(), resolved.id, 'output/tailored', jobId);
    const tailoredPath = path.join(baseDir, 'cv.txt');
    const tailoredYamlPath = path.join(baseDir, 'profile.yaml');

    if (fs.existsSync(tailoredPath)) {
      return new NextResponse(fs.readFileSync(tailoredPath, 'utf-8'));
    }
    if (fs.existsSync(tailoredYamlPath)) {
      return new NextResponse(fs.readFileSync(tailoredYamlPath, 'utf-8'));
    }

    return new NextResponse('CV not found for this job ID.', { status: 404 });
  } catch (err) {
    console.error('Error reading CV', err);
    return new NextResponse('Internal Server Error', { status: 500 });
  }
}
