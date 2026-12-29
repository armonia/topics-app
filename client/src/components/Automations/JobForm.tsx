/**
 * The one form of an automation: when it starts, and what it does (an agent, a
 * script or a workflow), with the next three occurrences under the field.
 */
import { useMemo, useState } from 'react';
import { useT } from '../../hooks/useT';
import { useTextDraft } from '../../hooks/useTextDraft';
import { previewOccurrences } from '../../lib/scheduledJobs';
import { DraftConflict } from '../Shared/DraftConflict';
import { Segmented } from '../Shared/Segmented';
import { Select } from '../Shared/Select';
import { Button } from '../../ui/primitives/Button';
import { TextArea, TextField } from '../../ui/primitives/Field';
import { BOX } from './automationsUi';
import { inputOf, scheduleOf, type JobDraft, type NewKind, type WhenKind } from './scheduledJobForm';
import { useDateWords } from './itemWords';
import { useBoardProjects } from './useBoardProjects';
import type { ScheduledJobsData } from './useScheduledJobs';
import { WorkflowFields } from './WorkflowFields';

const WHEN_KINDS: WhenKind[] = ['daily', 'weekly', 'hourly', 'every', 'once', 'custom'];
const NEW_KINDS: NewKind[] = ['agent', 'command', 'workflow'];

export function JobForm({ initial, id, data, onDone }: { initial: JobDraft; id: string | null; data: ScheduledJobsData; onDone(): void }) {
  const tr = useT();
  const when = useDateWords();
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  // The one long sentence of the form is kept as it is typed: a closed view or a reload does not lose it.
  const [prompt, setPrompt, clearPrompt, promptConflict] = useTextDraft(`automation-prompt:${id ?? 'new'}`, initial.prompt);
  const projects = useBoardProjects();
  const set = <K extends keyof JobDraft>(key: K, value: JobDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  // The preview is read from the shared schedule module on every keystroke: it is the same arithmetic the server does.
  const preview = useMemo(() => previewOccurrences(scheduleOf(draft), new Date(), id === null), [draft, id]);
  const needsZone = draft.whenKind === 'daily' || draft.whenKind === 'weekly' || draft.whenKind === 'hourly' || draft.whenKind === 'custom';
  const card = draft.kind === 'card' ? data.jobs?.find((job) => job.id === id) ?? null : null;
  const save = () => {
    const input = inputOf({ ...draft, prompt });
    if (card?.action.kind === 'card' && input.schedule.kind === 'cron') {
      return data.updateCard(card, { text: draft.name.trim(), status: card.action.status, labels: card.action.labels, cron: input.schedule.expr, timeZone: input.schedule.tz });
    }
    return id ? data.update(id, input) : data.create(input);
  };
  const submit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    // A text rewritten meanwhile is not written over until the person chooses.
    if (draft.kind === 'agent' && promptConflict) return;
    setBusy(true);
    const ok = await save();
    setBusy(false);
    if (ok) { clearPrompt(prompt); onDone(); }
  };
  const projectOptions = [{ value: '', label: tr('sj.noProject') }, ...projects.map((p) => ({ value: p.projectId, label: p.name }))];

  return (
    <form onSubmit={(e) => { void submit(e); }} data-testid="sj-form" aria-label={tr(id ? 'sj.editTitle' : 'sj.newTitle')} className={`mb-3 grid gap-3 p-3 ${BOX}`}>
      <h3 className="m-0 text-compact font-medium text-app-text">{tr(id ? 'sj.editTitle' : 'sj.newTitle')}</h3>
      <div data-testid="sj-name-input"><TextField label={tr(draft.kind === 'card' ? 'sj.cardText' : 'sj.name')} value={draft.name} onChange={(v) => set('name', v)} placeholder={tr('sj.namePlaceholder')} /></div>
      <div className="grid gap-1.5">
        <span className="text-mini text-app-text-secondary">{tr('sj.when')}</span>
        <Segmented<WhenKind> value={draft.whenKind} ariaLabel={tr('sj.when')} testId="sj-when" columns={3} onChange={(v) => set('whenKind', v)} options={WHEN_KINDS.filter((value) => (draft.kind !== 'card' || (value !== 'once' && value !== 'every')) && (id === null || (value === 'once') === (initial.whenKind === 'once'))).map((value) => ({ value, label: tr(`sj.when.${value}`) }))} />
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
      {draft.kind !== 'card' && (
        <div className="grid gap-1.5">
          <span className="text-mini text-app-text-secondary">{tr('sj.what')}</span>
          {id === null
            ? <Segmented<NewKind> value={draft.kind} ariaLabel={tr('sj.what')} testId="sj-what" onChange={(v) => set('kind', v)} options={NEW_KINDS.map((value) => ({ value, label: tr(`sj.action.${value}`) }))} />
            : <span className="text-compact text-app-text">{tr(`sj.action.${draft.kind}`)}</span>}
        </div>
      )}
      {draft.kind === 'agent' && <div data-testid="sj-prompt"><TextArea label={tr('sj.prompt')} value={prompt} onChange={setPrompt} placeholder={tr('sj.promptPlaceholder')} /><DraftConflict conflict={promptConflict} /></div>}
      {draft.kind === 'command' && <div data-testid="sj-command"><TextField label={tr('sj.command')} value={draft.commandLine} onChange={(v) => set('commandLine', v)} placeholder={tr('sj.commandPlaceholder')} mono /></div>}
      {draft.kind === 'workflow' && <WorkflowFields steps={draft.steps} onChange={(steps) => set('steps', steps)} />}
      {(draft.kind === 'command' || (draft.kind === 'workflow' && draft.steps.some((step) => step.kind === 'command'))) && (
        <div data-testid="sj-cwd"><TextField label={tr('sj.cwd')} value={draft.cwd} onChange={(v) => set('cwd', v)} placeholder={tr('sj.cwdPlaceholder')} /></div>
      )}
      {draft.kind !== 'card' && (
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
      )}
      {data.error && <p role="alert" className="m-0 text-mini text-red-600 dark:text-red-400" data-testid="sj-form-error">{data.error}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={() => { clearPrompt(); data.clearError(); onDone(); }}>{tr('sj.cancel')}</Button>
        <span data-testid="sj-save"><Button variant="primary" onClick={busy || !preview.ok || (draft.kind === 'agent' && promptConflict) ? false : () => { void submit(); }}>{tr(id ? 'sj.save' : 'sj.create')}</Button></span>
      </div>
    </form>
  );
}
