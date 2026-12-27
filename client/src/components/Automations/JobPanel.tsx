/**
 * One job Topics runs on a schedule, opened in the list of automations: its
 * rounds (when they started, how they ended, what they printed, why one was
 * skipped or lost), «Run now», edit, delete and the card it can become; and the
 * form that makes a new one, with the next three occurrences under the field.
 *
 * It reads `/api/scheduled-jobs` only, so it is whole on an installation with
 * no hub and no jarvis-channels.
 */
import { useEffect, useMemo, useState } from 'react';
import { Pencil, Repeat, Trash2, Zap } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { MoreActions } from './MoreActions';
import { useConfirm } from '../../hooks/useConfirm';
import { previewOccurrences, type JobRun, type ScheduledJob } from '../../lib/scheduledJobs';
import { Segmented } from '../Shared/Segmented';
import { Select } from '../Shared/Select';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { BOX } from './automationsUi';
import { draftOf, inputOf, isEditable, scheduleOf, type JobDraft, type WhenKind } from './scheduledJobForm';
import { useDateWords } from './itemWords';
import { useBoardProjects } from './useBoardProjects';
import type { ScheduledJobsData } from './useScheduledJobs';

const WHEN_KINDS: WhenKind[] = ['daily', 'weekly', 'hourly', 'every', 'once', 'custom'];
const KNOWN_CAUSES = new Set(['overlap', 'down']);
const DELIVERY_STATES = new Set(['delivered', 'delivering', 'delivery_failed', 'empty', 'not_delivered']);
const BAD_STATUS = new Set(['error', 'timeout', 'failed_to_start', 'interrupted', 'missed']);

/** An opened job of Topics: its commands, the form in place, and its rounds. */
export function JobPanel({ job, data, onRemoved }: { job: ScheduledJob; data: ScheduledJobsData; onRemoved(): void }) {
  const tr = useT();
  const confirm = useConfirm();
  const [part, setPart] = useState<'edit' | 'convert' | null>(null);
  // Same limits as the server: only an agent job that does not run as a registry agent becomes a card.
  const canConvert = !job.shadow && job.action.kind === 'agent' && !job.action.agentId;
  const remove = async () => {
    const ok = await confirm({ title: tr('sj.confirm.title', { name: job.name }), body: tr('sj.confirm.body'), confirmLabel: tr('sj.delete'), irreversible: true });
    if (ok && await data.remove(job.id)) onRemoved();
  };
  if (part === 'edit') return <JobForm initial={draftOf(job)} id={job.id} data={data} onDone={() => setPart(null)} />;
  return (
    <div data-testid="sj-panel">
      {job.waitsForSwitchOn && <p className={`m-0 mb-2 text-compact ${WARNING_TEXT}`} data-testid="sj-waits">{tr('sj.waits')}</p>}
      {data.error && part !== 'convert' && <p role="alert" className="m-0 mb-2 text-mini text-red-600 dark:text-red-400" data-testid="sj-error">{data.error}</p>}
      <RunHistory job={job} data={data} />
      {!job.shadow && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {job.waitsForSwitchOn && <Button variant="primary" className="coarse:min-h-11" testId="sj-switch-on" onClick={() => { void data.update(job.id, { enabled: true }); }}>{tr('sj.switchOnShort')}</Button>}
          <Button icon={Zap} variant="outline" className="coarse:min-h-11" testId="sj-run" onClick={() => { void data.runNow(job.id); }}>{tr('sj.runNow')}</Button>
          {isEditable(job) && <Button icon={Pencil} variant="outline" className="coarse:min-h-11" testId="sj-edit" onClick={() => { data.clearError(); setPart('edit'); }}>{tr('sj.editShort')}</Button>}
          {canConvert && <Button icon={Repeat} variant="ghost" className="coarse:min-h-11" testId="sj-convert" expanded={part === 'convert'} onClick={() => setPart((p) => (p ? null : 'convert'))}>{tr('sj.convertShort')}</Button>}
          <MoreActions testId="sj" items={[{ id: 'delete', label: tr('sj.delete'), icon: Trash2, danger: true, run: remove }]} />
        </div>
      )}
      {part === 'convert' && canConvert && <ConvertToCard job={job} data={data} onDone={() => setPart(null)} />}
    </div>
  );
}

/** Asks the destination board and confirms: the server turns the job into a recurring card on it. */
function ConvertToCard({ job, data, onDone }: { job: ScheduledJob; data: ScheduledJobsData; onDone(): void }) {
  const tr = useT();
  const projects = useBoardProjects();
  const [projectId, setProjectId] = useState('');
  const [busy, setBusy] = useState(false);
  const options = [{ value: '', label: tr('sj.convert.pick') }, ...projects.map((p) => ({ value: p.projectId, label: p.name }))];
  const confirmConvert = async () => {
    setBusy(true);
    const ok = await data.convertToCard(job.id, projectId);
    setBusy(false);
    if (ok) onDone();
  };
  return (
    <div className="mt-3 grid gap-2" data-testid="sj-convert-form" role="group" aria-label={tr('sj.convert', { name: job.name })}>
      <p className="m-0 text-mini text-app-text-secondary">{tr('sj.convert.body')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={projectId} options={options} ariaLabel={tr('sj.convert.board')} testId="sj-convert-board" onChange={setProjectId} />
        <Button onClick={() => { data.clearError(); onDone(); }}>{tr('sj.cancel')}</Button>
        <span data-testid="sj-convert-confirm"><Button variant="primary" onClick={busy || !projectId ? false : () => { void confirmConvert(); }}>{tr('sj.convert.confirm')}</Button></span>
      </div>
      {data.error && <p role="alert" className="m-0 text-mini text-red-600 dark:text-red-400" data-testid="sj-convert-error">{data.error}</p>}
    </div>
  );
}

export function RunStatus({ run }: { run: JobRun }) {
  const tr = useT();
  const bad = BAD_STATUS.has(run.status);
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


export function JobForm({ initial, id, data, onDone }: { initial: JobDraft; id: string | null; data: ScheduledJobsData; onDone(): void }) {
  const tr = useT();
  const when = useDateWords();
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const projects = useBoardProjects();
  const set = <K extends keyof JobDraft>(key: K, value: JobDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  // The preview is read from the shared schedule module on every keystroke: it is the same arithmetic the server does.
  const preview = useMemo(() => previewOccurrences(scheduleOf(draft), new Date(), id === null), [draft, id]);
  const needsZone = draft.whenKind === 'daily' || draft.whenKind === 'weekly' || draft.whenKind === 'hourly' || draft.whenKind === 'custom';
  const submit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    setBusy(true);
    const input = inputOf(draft);
    const ok = id ? await data.update(id, input) : await data.create(input);
    setBusy(false);
    if (ok) onDone();
  };
  const projectOptions = [{ value: '', label: tr('sj.noProject') }, ...projects.map((p) => ({ value: p.projectId, label: p.name }))];

  return (
    <form onSubmit={(e) => { void submit(e); }} data-testid="sj-form" aria-label={tr(id ? 'sj.editTitle' : 'sj.newTitle')} className={`mb-3 grid gap-3 p-3 ${BOX}`}>
      <h3 className="m-0 text-compact font-medium text-app-text">{tr(id ? 'sj.editTitle' : 'sj.newTitle')}</h3>
      <div data-testid="sj-name-input"><TextField label={tr('sj.name')} value={draft.name} onChange={(v) => set('name', v)} placeholder={tr('sj.namePlaceholder')} /></div>
      <div data-testid="sj-command"><TextField label={tr('sj.command')} value={draft.commandLine} onChange={(v) => set('commandLine', v)} placeholder={tr('sj.commandPlaceholder')} /></div>
      <div data-testid="sj-cwd"><TextField label={tr('sj.cwd')} value={draft.cwd} onChange={(v) => set('cwd', v)} placeholder={tr('sj.cwdPlaceholder')} /></div>
      <div className="grid gap-1.5">
        <span className="text-mini text-app-text-secondary">{tr('sj.when')}</span>
        <Segmented<WhenKind> value={draft.whenKind} ariaLabel={tr('sj.when')} testId="sj-when" onChange={(v) => set('whenKind', v)} options={WHEN_KINDS.filter((value) => id === null || (value === 'once') === (initial.whenKind === 'once')).map((value) => ({ value, label: tr(`sj.when.${value}`) }))} />
        <div className="grid grid-cols-2 gap-2 @max-2xl:grid-cols-1">
          {(draft.whenKind === 'daily' || draft.whenKind === 'weekly') && (
            <div data-testid="sj-time"><TextField label={tr('sj.time')} value={draft.time} onChange={(v) => set('time', v)} type="time" /></div>
          )}
          {draft.whenKind === 'every' && (
            <div data-testid="sj-every"><TextField label={tr('sj.everyLabel')} value={draft.everyMinutes} onChange={(v) => set('everyMinutes', v)} type="number" /></div>
          )}
          {draft.whenKind === 'once' && (
            <div data-testid="sj-once"><TextField label={tr('sj.onceLabel')} value={draft.onceAt} onChange={(v) => set('onceAt', v)} type="datetime-local" /></div>
          )}
          {draft.whenKind === 'custom' && (
            <div data-testid="sj-cron"><TextField label={tr('sj.cron')} value={draft.cron} onChange={(v) => set('cron', v)} placeholder="0 9 * * 1" /></div>
          )}
          {needsZone && (
            <div data-testid="sj-zone"><TextField label={tr('sj.zone')} value={draft.timeZone} onChange={(v) => set('timeZone', v)} /></div>
          )}
        </div>
        <div className="text-mini" data-testid="sj-preview" aria-live="polite">
          {preview.ok ? (
            preview.at.length === 0 ? <span className="text-app-text-muted">{tr('sj.previewNone')}</span> : (
              <>
                <span className="text-app-text-secondary">{tr('sj.previewTitle')}</span>
                <ol className="m-0 mt-0.5 list-none p-0 text-app-text">
                  {preview.at.map((at) => <li key={at.toISOString()} data-testid="sj-preview-item" data-at={at.toISOString()}>{when(at)}</li>)}
                </ol>
              </>
            )
          ) : <span className="text-red-600 dark:text-red-400" data-testid="sj-preview-error">{preview.error}</span>}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 @max-2xl:grid-cols-1">
        <div className="grid gap-1.5">
          <span className="text-mini text-app-text-secondary">{tr('sj.deliver')}</span>
          <Segmented value={draft.deliver} ariaLabel={tr('sj.deliver')} testId="sj-deliver" onChange={(v) => set('deliver', v)} options={[{ value: 'app', label: tr('sj.deliver.app') }, { value: 'owner', label: tr('sj.deliver.owner') }]} />
        </div>
        <div className="grid gap-1.5">
          <span className="text-mini text-app-text-secondary">{tr('sj.project')}</span>
          <Select value={draft.projectId} options={projectOptions} ariaLabel={tr('sj.project')} testId="sj-project" onChange={(v) => set('projectId', v)} />
        </div>
      </div>
      {data.error && <p role="alert" className="m-0 text-mini text-red-600 dark:text-red-400" data-testid="sj-form-error">{data.error}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={() => { data.clearError(); onDone(); }}>{tr('sj.cancel')}</Button>
        <span data-testid="sj-save"><Button variant="primary" onClick={busy || !preview.ok ? false : () => { void submit(); }}>{tr(id ? 'sj.save' : 'sj.create')}</Button></span>
      </div>
    </form>
  );
}
