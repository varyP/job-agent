import fs from 'fs';
import path from 'path';
import Link from 'next/link';
import { parse } from 'yaml';
import JobTable from '@/components/JobTable';
import AgentButton from '@/components/AgentButton';
import { agentsRoot, listDashboardPeople, resolveDashboardPerson } from '@/lib/person';

export const dynamic = 'force-dynamic';

export default async function Dashboard({
  searchParams,
}: {
  searchParams?: Promise<{ person?: string }>;
}) {
  const params = searchParams ? await searchParams : {};
  const people = listDashboardPeople();
  const resolved = resolveDashboardPerson(params?.person);
  const activePersonId = resolved.ok ? resolved.id : (people[0]?.id ?? '');
  const activePerson = people.find((p) => p.id === activePersonId);

  let jobs: any[] = [];
  try {
    const queuePath = path.join(agentsRoot(), activePersonId, 'output/jobs/queue.json');
    if (fs.existsSync(queuePath)) {
      const data = fs.readFileSync(queuePath, 'utf-8');
      jobs = parse(data) ?? [];
      jobs.sort((a: any, b: any) => {
        if (a.scraped_at && b.scraped_at) {
          return new Date(b.scraped_at).getTime() - new Date(a.scraped_at).getTime();
        }
        return 0;
      });
    }
  } catch (err) {
    console.error('Failed to load queue.json', err);
  }

  const applied = jobs.filter((j) => j.status === 'applied').length;
  const tailored = jobs.filter((j) => j.status === 'tailored').length;
  const discovered = jobs.filter((j) => j.status === 'discovered').length;

  const kpis = [
    { label: 'Total Jobs', value: jobs.length, color: 'text-accent-blue' },
    { label: 'Applied', value: applied, color: 'text-accent-green' },
    { label: 'CV Tailored', value: tailored, color: 'text-accent-orange' },
    { label: 'Discovered', value: discovered, color: 'text-accent-purple' },
  ];

  return (
    <main className="min-h-screen bg-page-bg p-5 sm:p-8 font-sans text-text-primary text-sm">
      <div className="max-w-6xl mx-auto">
        <header className="mb-8 flex flex-col sm:flex-row sm:justify-between sm:items-end gap-4">
          <div>
            <h1 className="text-[28px] font-bold tracking-tight text-text-primary leading-tight">
              {activePerson ? `${activePerson.owner}'s Job Discovery` : 'Job Discovery'}
            </h1>
            <p className="text-[13px] text-text-secondary mt-1">
              Automated Application Tracking ({activePersonId})
            </p>
            {people.length > 1 && (
              <div className="flex flex-wrap gap-2 mt-3">
                {people.map((p) => (
                  <Link
                    key={p.id}
                    href={`/?person=${encodeURIComponent(p.id)}`}
                    className={`px-3 py-1 rounded-full text-[12px] font-medium border transition-colors ${
                      p.id === activePersonId
                        ? 'bg-accent-blue text-white border-accent-blue'
                        : 'bg-card-bg text-text-secondary border-border-color hover:text-text-primary'
                    }`}
                  >
                    {p.owner} ({p.id})
                  </Link>
                ))}
              </div>
            )}
          </div>
          <AgentButton personId={activePersonId} />
        </header>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-6">
          {kpis.map((kpi) => (
            <div key={kpi.label} className="apple-card apple-card-lift px-5 py-4 cursor-default">
              <p className="text-[11px] text-text-secondary font-medium mb-1">{kpi.label}</p>
              <p className={`text-[32px] font-bold font-mono leading-none tracking-tight ${kpi.color}`}>
                {kpi.value}
              </p>
            </div>
          ))}
        </div>

        <div className="apple-card overflow-hidden">
          <JobTable jobs={jobs} personId={activePersonId} />
        </div>
      </div>
    </main>
  );
}
