/**
 * One job Topics runs on a schedule, opened in the list of automations: the
 * steps of a workflow, its rounds (when they started, how they ended, what they
 * printed, why one was skipped or lost), «Run now», edit and delete.
 *
 * It reads `/api/scheduled-jobs` only, so it is whole on an installation with
 * no hub and no jarvis-channels.
 */
import { useEffect, useState } from 'react';
import { Pencil, Trash2, Zap } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { MoreActions } from './MoreActions';
import { useConfirm } from '../../hooks/useConfirm';
import type { JobRun, ScheduledJob } from '../../lib/scheduledJobs';
import { Button } from '../../ui/primitives/Button';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { draftOf, isEditable } from './scheduledJobForm';
import { useDateWords } from './itemWords';
import { JobForm } from './JobForm';
import { JobSteps } from './JobSteps';
import type { ScheduledJobsData } from './useScheduledJobs';

const KNOWN_CAUSES = new Set(['overlap', 'down']);
const DELIVERY_STATES = new Set(['delivered', 'delivering', 'delivery_failed', 'empty', 'not_delivered']);
const BAD_STATUS = new Set(['error', 'timeout', 'failed_to_start', 'interrupted', 'missed']);

/** An opened job of Topics: its steps, its commands, the form in place, and its rounds. */
export function JobPanel({ job, data, held, onRemoved }: { job: ScheduledJob; data: ScheduledJobsData; held: string | null; onRemoved(): void }) {
  const tr = useT();
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const remove = async () => {
    const ok = await confirm({ title: tr('sj.confirm.title', { name: job.name }), body: tr('sj.confirm.body'), confirmLabel: tr('sj.delete'), irreversible: true });
    if (ok && await data.remove(job.id)) onRemoved();
  };
  if (editing) return <JobForm initial={draftOf(job)} id={job.id} data={data} onDone={() => setEditing(false)} />;
  return (
    <div data-testid="sj-panel">
      {held && <p className={`m-0 mb-2 text-compact ${WARNING_TEXT}`} data-testid="sj-held">{held}</p>}
      {job.waitsForSwitchOn && <p className={`m-0 mb-2 text-compact ${WARNING_TEXT}`} data-testid="sj-waits">{tr('sj.waits')}</p>}
      {data.error && <p role="alert" className="m-0 mb-2 text-mini text-red-600 dark:text-red-400" data-testid="sj-error">{data.error}</p>}
      {job.action.kind === 'workflow' && <JobSteps job={job} data={data} />}
      <RunHistory job={job} data={data} />
      {!job.shadow && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {job.waitsForSwitchOn && <Button variant="primary" className="coarse:min-h-11" testId="sj-switch-on" onClick={held ? false : () => { void data.update(job.id, { enabled: true }); }}>{tr('sj.switchOnShort')}</Button>}
          <Button icon={Zap} variant="outline" className="coarse:min-h-11" testId="sj-run" onClick={held ? false : () => { void data.runNow(job.id); }}>{tr('sj.runNow')}</Button>
          {isEditable(job) && <Button icon={Pencil} variant="outline" className="coarse:min-h-11" testId="sj-edit" onClick={() => { data.clearError(); setEditing(true); }}>{tr('sj.editShort')}</Button>}
          <MoreActions testId="sj" items={[{ id: 'delete', label: tr('sj.delete'), icon: Trash2, danger: true, run: remove }]} />
        </div>
      )}
    </div>
  );
}

export function RunStatus({ run }: { run: JobRun }) {
  const tr = useT();
  const bad = BAD_STATUS.has(run.status);
  // A round stopped on the person's ok is open for the engine, not at work.
  if (run.status === 'running' && run.steps?.some((step) => step.state === 'asking')) return <span>{tr('sj.stepState.asking')}</span>;
  return <span className={bad ? 'text-red-600 dark:text-red-400' : undefined}>{tr(`sj.status.${run.status}`)}</span>;
}

function durationOf(run: JobRun, tr: ReturnType<typeof useT>): string {
  if (!run.startedAt || !run.finishedAt) return '';
  const seconds = Math.max(0, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000));
  return seconds < 60 ? tr('sj.sec', { n: seconds }) : tr('sj.minSec', { m: Math.floor(seconds / 60), s: seconds % 60 });
}

function RunHistory({ job, data }: { job: ScheduledJob; data: ScheduledJobsData }) {
  const tr = useT();
  const when = useDateWords();
  const [runs, setRuns] = useState<JobRun[] | null>(null);
  const lastId = job.lastRun?.id ?? null;
  const lastStatus = job.lastRun?.status ?? null;
  const { runs: readRuns } = data;
  // Read again whenever the newest round appears or changes state.
  useEffect(() => {
    let alive = true;
    void readRuns(job.id).then((list) => { if (alive) setRuns(list); });
    return () => { alive = false; };
  }, [readRuns, job.id, lastId, lastStatus]);
  if (runs === null) return <p className="m-0 pb-2 text-mini text-app-text-muted">{tr('auto.reading')}</p>;
  if (runs.length === 0) return <p className="m-0 pb-2 text-mini text-app-text-muted" data-testid="sj-no-runs">{tr('sj.noRuns')}</p>;
  return (
    <ol className="m-0 list-none p-0 pb-2" data-testid="sj-runs">
      {runs.map((run) => {
        const why = [run.cause ? (KNOWN_CAUSES.has(run.cause) ? tr(`sj.cause.${run.cause}`) : run.cause) : null, run.reason, run.missedCount > 1 ? tr('sj.missed', { n: run.missedCount }) : null].filter(Boolean).join(' · ');
        const output = [run.stdout, run.stderr].filter((part): part is string => !!part && part.trim() !== '').join('\n');
        return (
          <li key={run.id} data-testid="sj-run-row" data-status={run.status} className="border-t border-app-border-subtle py-1.5 text-mini">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-app-text-secondary">
              <span className="font-medium"><RunStatus run={run} /></span>
              <span>{when(run.startedAt ?? run.scheduledFor)}</span>
              {durationOf(run, tr) && <span data-testid="sj-run-duration">{durationOf(run, tr)}</span>}
              {run.exitCode !== null && <span>{tr('sj.exit', { code: run.exitCode })}</span>}
              {run.delivery && <span>{tr(DELIVERY_STATES.has(run.delivery.state) ? `sj.delivery.${run.delivery.state}` : 'sj.delivery.unknown')}</span>}
            </div>
            {why && <div className="text-app-text-muted" data-testid="sj-run-why">{why}</div>}
            {output && <pre className="m-0 mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-sm bg-app-inset p-2 font-mono text-mini text-app-text" data-testid="sj-run-output" tabIndex={0} aria-label={tr('sj.output')}>{output}</pre>}
          </li>
        );
      })}
    </ol>
  );
}
