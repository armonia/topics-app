/**
 * The jobs Topics runs itself, read from `/api/scheduled-jobs` and nowhere
 * else: no hub and no jarvis-channels in the way. The list is read when the
 * view opens, every 15 s while it is on screen (a list that did not
 * change is answered with no body), and again after each
 * write, so the screen shows what the server answered.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { startVisibleInterval } from '../../state/documentVisibility';
import { scheduledJobsApi, shownVersion, type JobInput, type JobRun, type ScheduledJob } from '../../lib/scheduledJobs';
import { scheduledCardsApi, type ScheduledCardInput } from '../../lib/scheduledCards';

// No frame says that a run started or ended (the server announces writes only), so the list is still read on a
// round while it is on screen. A write made here reads again at once.
const REFRESH_MS = 15_000;

export interface ScheduledJobsData {
  jobs: ScheduledJob[] | null;
  /** The server did not answer the list. */
  failing: boolean;
  /** Reason the last write was refused, in the server's words. */
  error: string | null;
  create(input: JobInput): Promise<boolean>;
  update(id: string, input: Partial<JobInput>): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  runNow(id: string): Promise<boolean>;
  /** A recurring card is written through its board's door, which keeps what the form does not show. */
  updateCard(job: ScheduledJob, card: ScheduledCardInput): Promise<boolean>;
  answerStep(job: ScheduledJob, answer: 'approve' | 'reject'): Promise<boolean>;
  runs(id: string): Promise<JobRun[]>;
  clearError(): void;
  /** Reads the list again, after a write made elsewhere. */
  reload(): Promise<void>;
}

export function useScheduledJobs(onScreen = true): ScheduledJobsData {
  const [jobs, setJobs] = useState<ScheduledJob[] | null>(null);
  const [failing, setFailing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const etag = useRef<string | null>(null);

  const read = useCallback(async () => {
    try {
      const answer = await scheduledJobsApi.listIfChanged(etag.current);
      if (!alive.current) return;
      if (answer) { etag.current = answer.etag; setJobs(answer.data.jobs); }
      setFailing(false);
    } catch {
      if (alive.current) setFailing(true);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    if (!onScreen) return () => { alive.current = false; };
    void read();
    const stop = startVisibleInterval(() => { void read(); }, REFRESH_MS);
    return () => { alive.current = false; stop(); };
  }, [read, onScreen]);

  const write = useCallback(async (action: () => Promise<unknown>) => {
    setError(null);
    try { await action(); } catch (cause) { setError((cause as Error).message); await read(); return false; }
    await read();
    return true;
  }, [read]);

  const runs = useCallback((id: string) => scheduledJobsApi.runs(id).catch(() => [] as JobRun[]), []);
  const clearError = useCallback(() => setError(null), []);

  /** The version on screen when the person acts: a job rewritten since is refused, not switched on. */
  const seen = (id: string) => shownVersion(jobs, id);

  return {
    jobs, failing, error,
    create: (input) => write(() => scheduledJobsApi.create(input)),
    update: (id, input) => write(() => scheduledJobsApi.update(id, input, seen(id))),
    remove: (id) => write(() => scheduledJobsApi.remove(id)),
    runNow: (id) => write(() => scheduledJobsApi.runNow(id, seen(id))),
    updateCard: (job, card) => write(() => scheduledCardsApi.update(job.projectId!, job.id, card)),
    answerStep: (job, answer) => write(async () => {
      if (job.asks) await scheduledJobsApi.answerStep(job.id, job.asks.runId, job.asks.step, answer);
    }),
    runs,
    clearError,
    reload: read,
  };
}
