"use client";
import { useState, useRef, useEffect } from 'react';
import { FileText, ExternalLink, X, ChevronDown } from 'lucide-react';

const STATUSES = ['discovered', 'tailored', 'applied', 'blocked', 'failed', 'filtered'] as const;

const STATUS_STYLES: Record<string, string> = {
  applied:    'bg-pill-green-bg text-accent-green',
  tailored:   'bg-pill-orange-bg text-accent-orange',
  failed:     'bg-pill-red-bg text-accent-red',
  blocked:    'bg-pill-red-bg text-accent-red',
  discovered: 'bg-pill-blue-bg text-accent-blue',
  filtered:   'bg-page-bg text-text-tertiary',
};

function StatusPill({
  jobId,
  currentStatus,
  personId,
}: {
  jobId: string;
  currentStatus: string;
  personId: string;
}) {
  const [status, setStatus] = useState(currentStatus);
  const [open, setOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const changeStatus = async (newStatus: string) => {
    setOpen(false);
    if (newStatus === status) return;
    setUpdating(true);
    try {
      const res = await fetch('/api/jobs', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, status: newStatus, person: personId }),
      });
      if (res.ok) {
        setStatus(newStatus);
      }
    } catch { /* ignore */ }
    setUpdating(false);
  };

  const style = STATUS_STYLES[status] || STATUS_STYLES.discovered;

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(!open)}
        className={`inline-flex items-center gap-1 px-2.5 py-[3px] rounded-full text-[11px] font-semibold capitalize cursor-pointer transition-opacity duration-150 ${style} ${updating ? 'opacity-50' : ''}`}
        aria-label={`Change status, currently ${status}`}
      >
        {status}
        <ChevronDown className="w-3 h-3 opacity-50" />
      </button>

      {open && (
        <div className="absolute z-40 top-full left-0 mt-1 bg-card-bg rounded-xl overflow-hidden py-1 min-w-[130px]" style={{ boxShadow: 'var(--shadow-lg)' }}>
          {STATUSES.map((s) => (
            <button
              key={s}
              onClick={() => changeStatus(s)}
              className={`w-full text-left px-3 py-1.5 text-[12px] font-medium capitalize transition-colors duration-150 cursor-pointer hover:bg-table-hover ${s === status ? 'text-accent-blue font-semibold' : 'text-text-primary'}`}
            >
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function JobTable({ jobs, personId }: { jobs: any[]; personId: string }) {
  const [selectedJob, setSelectedJob] = useState<any>(null);
  const [cvContent, setCvContent] = useState<string | null>(null);

  const handleViewCv = async (job: any) => {
    setSelectedJob(job);
    setCvContent("Loading...");
    try {
      const res = await fetch(`/api/cv?person=${encodeURIComponent(personId)}&jobId=${encodeURIComponent(job.id)}`);
      if (res.ok) {
        const text = await res.text();
        setCvContent(text);
      } else {
        setCvContent("CV not found or not tailored yet.");
      }
    } catch {
      setCvContent("Error loading CV.");
    }
  };

  const closeDialog = () => {
    setSelectedJob(null);
    setCvContent(null);
  };

  if (!jobs || jobs.length === 0) {
    return (
      <div className="text-center py-20 text-text-secondary">
        <div className="w-12 h-12 rounded-2xl bg-page-bg flex items-center justify-center mx-auto mb-4">
          <FileText className="w-6 h-6 text-text-tertiary" />
        </div>
        <p className="text-[15px] font-medium text-text-primary mb-1">No jobs found yet</p>
        <p className="text-[13px] text-text-secondary">
          Run <code className="font-mono bg-page-bg px-1.5 py-0.5 rounded-md text-accent-blue text-[12px]">cv-agent --person {personId} sweep</code> to start discovering.
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="overflow-x-auto w-full">
        <table className="w-full text-left text-[13px]">
          <thead>
            <tr className="border-b border-border-color">
              <th className="py-3 px-4 text-[11px] uppercase tracking-wider text-text-tertiary font-semibold">Company</th>
              <th className="py-3 px-4 text-[11px] uppercase tracking-wider text-text-tertiary font-semibold">Title</th>
              <th className="py-3 px-4 text-[11px] uppercase tracking-wider text-text-tertiary font-semibold">Status</th>
              <th className="py-3 px-4 text-[11px] uppercase tracking-wider text-text-tertiary font-semibold">Location</th>
              <th className="py-3 px-4 text-[11px] uppercase tracking-wider text-text-tertiary font-semibold">Match</th>
              <th className="py-3 px-4 text-[11px] uppercase tracking-wider text-text-tertiary font-semibold">Scraped</th>
              <th className="py-3 px-4 text-[11px] uppercase tracking-wider text-text-tertiary font-semibold text-center">CV</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr
                key={job.id}
                className="border-b border-border-color last:border-b-0 hover:bg-table-hover transition-colors duration-200 group"
              >
                <td className="py-2.5 px-4 font-medium text-text-primary whitespace-nowrap">{job.company}</td>
                <td className="py-2.5 px-4">
                  <a
                    href={job.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-accent-blue hover:text-accent-blue-hover font-medium transition-colors duration-200 cursor-pointer focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-accent-blue rounded"
                  >
                    {job.title}
                    <ExternalLink className="w-3 h-3 shrink-0 opacity-0 group-hover:opacity-60 transition-opacity duration-200" />
                  </a>
                </td>
                <td className="py-2.5 px-4">
                  <StatusPill jobId={job.id} currentStatus={job.status || 'discovered'} personId={personId} />
                </td>
                <td className="py-2.5 px-4 text-text-secondary whitespace-nowrap">
                  {job.location}{job.remote ? ' · Remote' : ''}
                </td>
                <td className="py-2.5 px-4 font-mono text-[12px]">
                  {job.match_score != null ? (
                    <span className={job.match_score >= 0.8 ? 'text-accent-green' : job.match_score >= 0.6 ? 'text-accent-orange' : 'text-text-tertiary'}>
                      {Math.round(job.match_score * 100)}%
                    </span>
                  ) : (
                    <span className="text-text-tertiary">—</span>
                  )}
                </td>
                <td className="py-2.5 px-4 text-text-secondary text-[12px] font-mono whitespace-nowrap">
                  {job.scraped_at ? new Date(job.scraped_at).toLocaleDateString() : '—'}
                </td>
                <td className="py-2.5 px-4 text-center">
                  <button
                    onClick={() => handleViewCv(job)}
                    className="inline-flex items-center gap-1.5 text-accent-blue bg-pill-blue-bg px-3 py-[5px] rounded-full text-[12px] font-semibold hover:brightness-110 transition-all duration-200 cursor-pointer focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-accent-blue focus-visible:outline-none"
                    aria-label={`View tailored CV for ${job.title} at ${job.company}`}
                  >
                    <FileText className="w-3.5 h-3.5" />
                    View
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* CV Preview Modal */}
      {selectedJob && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-modal-backdrop backdrop-blur-xl p-4"
          onClick={closeDialog}
          role="dialog"
          aria-modal="true"
          aria-label="Tailored CV preview"
        >
          <div
            className="apple-card max-w-3xl w-full max-h-[85vh] flex flex-col overflow-hidden"
            style={{ boxShadow: 'var(--shadow-lg)' }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex justify-between items-center px-6 py-4 border-b border-border-color">
              <div>
                <h2 className="text-[15px] font-bold text-text-primary">Tailored CV</h2>
                <p className="text-[12px] text-text-secondary mt-0.5">{selectedJob.title} · {selectedJob.company}</p>
              </div>
              <button
                onClick={closeDialog}
                className="text-text-tertiary hover:text-text-primary bg-page-bg hover:brightness-95 rounded-full w-8 h-8 flex items-center justify-center transition-all duration-200 cursor-pointer focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-accent-blue focus-visible:outline-none"
                aria-label="Close dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {/* Modal Body */}
            <div className="overflow-y-auto flex-1 p-6 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-text-primary bg-modal-body-bg">
              {cvContent}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
