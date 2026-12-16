"use client";
import { useState, useEffect, useCallback } from 'react';
import { Play, Loader2, CheckCircle2 } from 'lucide-react';

export default function AgentButton({ personId }: { personId: string }) {
  const [status, setStatus] = useState<'idle' | 'running' | 'starting'>('idle');

  const checkStatus = useCallback(async () => {
    try {
      const res = await fetch(`/api/agent?person=${encodeURIComponent(personId)}`);
      const data = await res.json();
      setStatus(data.running ? 'running' : 'idle');
    } catch {
      setStatus('idle');
    }
  }, [personId]);

  useEffect(() => {
    checkStatus();
    const interval = setInterval(checkStatus, 5000);
    return () => clearInterval(interval);
  }, [checkStatus]);

  const startAgent = async () => {
    setStatus('starting');
    try {
      const res = await fetch(`/api/agent?person=${encodeURIComponent(personId)}`, { method: 'POST' });
      if (res.ok) {
        setStatus('running');
      } else {
        const data = await res.json();
        if (res.status === 409) {
          setStatus('running');
        } else {
          console.error('Failed to start agent:', data.error);
          setStatus('idle');
        }
      }
    } catch {
      setStatus('idle');
    }
  };

  if (status === 'running') {
    return (
      <div className="flex items-center gap-2 bg-card-bg px-3 py-1.5 rounded-full cursor-default" style={{ boxShadow: 'var(--shadow-sm)' }}>
        <span className="w-[6px] h-[6px] rounded-full bg-accent-green animate-pulse" />
        <span className="text-[11px] text-text-secondary font-medium">Agent Running</span>
      </div>
    );
  }

  if (status === 'starting') {
    return (
      <button disabled className="flex items-center gap-2 bg-card-bg px-3 py-1.5 rounded-full opacity-70" style={{ boxShadow: 'var(--shadow-sm)' }}>
        <Loader2 className="w-3.5 h-3.5 text-accent-blue animate-spin" />
        <span className="text-[11px] text-text-secondary font-medium">Starting…</span>
      </button>
    );
  }

  return (
    <button
      onClick={startAgent}
      className="flex items-center gap-2 bg-accent-blue text-white px-4 py-1.5 rounded-full text-[12px] font-semibold cursor-pointer hover:bg-accent-blue-hover transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-accent-blue focus-visible:outline-none"
      style={{ boxShadow: 'var(--shadow-sm)' }}
    >
      <Play className="w-3.5 h-3.5" />
      Start Agent
    </button>
  );
}
