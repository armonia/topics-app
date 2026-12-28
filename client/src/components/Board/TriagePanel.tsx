/**
 * Every proposal of the triage in one place, each with its why: accept, correct
 * or refuse it; what was applied by itself can be undone. Same slot and same
 * sheet as the version panel.
 */
import { useEffect, useState } from 'react';
import { Check, Pencil, Undo2, X } from 'lucide-react';
import type { TriageDecision } from '../../../../shared/triage';
import { useLocale, useT } from '../../hooks/useT';
import { boardApi, type BoardTask } from '../../lib/board';
import { Button, RowButton } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { Select } from '../Shared/Select';
import type { OpenTask } from './constants';
import type { Goal } from './goals';
import { Sheet } from './GoalPanel';
import type { Triage } from './useTriage';
import '../../lib/i18n-board-words';

const ACTION = 'coarse:min-h-11';
const PICK = 'w-full rounded-lg border border-app-border-input bg-surface px-2.5 py-1 text-compact text-app-text coarse:min-h-11';
type Translate = ReturnType<typeof useT>;

/** What the decision would do, in one line. */
function summary(d: TriageDecision, tr: Translate): string {
  switch (d.kind) {
    case 'version': return tr('board.triage.version', { version: d.value.version });
    case 'branch': return tr('board.triage.branch', { version: d.value.version, area: d.value.area });
    case 'dependency': return tr('board.triage.dependency', { cards: d.value.waitFor.map((c) => c.text).join(', ') });
    case 'duplicate': return tr('board.triage.duplicate', { card: d.value.of.text });
    case 'new_version': return tr('board.triage.newVersion', { name: d.value.name, count: d.value.branches.reduce((n, b) => n + b.cards.length, 0) });
    case 'close_version': return tr('board.triage.closeVersion', { version: d.value.version, count: d.value.cards });
    case 'move_date': return tr('board.triage.moveDate', { version: d.value.version, from: d.value.from, to: d.value.to });
  }
}

/** The same shape as the decision's own `value`, edited. */
function CorrectForm({ d, versions, onSubmit, onCancel }: {
  d: TriageDecision; versions: readonly Goal[]; onSubmit: (value: unknown) => void; onCancel: () => void;
}) {
  const tr = useT();
  const fieldLanguage = useLocale().startsWith('it') ? 'it' : 'en';
  const [value, setValue] = useState<Record<string, unknown>>(d.value as unknown as Record<string, unknown>);
  const [cards, setCards] = useState<BoardTask[]>([]);
  const needsCards = d.kind === 'dependency' || d.kind === 'duplicate';
  useEffect(() => {
    if (needsCards) void boardApi.list(d.projectId).then(setCards).catch(() => setCards([]));
  }, [needsCards, d.projectId]);
  const set = (patch: Record<string, unknown>) => setValue((v) => ({ ...v, ...patch }));
  const text = (key: string, label: string, type: 'text' | 'date' = 'text') => (
    <div data-testid={`triage-correct-${key}`}>
      <TextField label={label} type={type} lang={fieldLanguage} value={String(value[key] ?? '')} onChange={(v) => set({ [key]: type === 'date' ? v || null : v })} />
    </div>
  );
  // The areas the board's versions already have: a branch is one of them.
  const areas = [...new Map(versions.filter((v) => v.projectId === d.projectId).flatMap((v) => v.groups).flatMap((g) => (g.areaId ? [[g.areaId, g.areaName] as const] : [])))];
  const candidates = cards.filter((c) => c.id !== d.taskId && c.status !== 'done');
  const picked = (value.waitFor as { id: string; text: string }[] | undefined) ?? [];

  return (
    <div className="mt-2 flex flex-col gap-2" data-testid="triage-correct-form">
      {(d.kind === 'version' || d.kind === 'branch' || d.kind === 'close_version') && (
        <Select<string>
          testId="triage-correct-version" ariaLabel={tr('board.triage.pickVersion')} value={String(value.version ?? '')}
          onChange={(version) => set({ version })}
          options={versions.filter((v) => !v.closed && v.projectId === d.projectId).map((v) => ({ value: v.title, label: v.title }))} className={PICK}
        />
      )}
      {d.kind === 'branch' && (
        <Select<string>
          testId="triage-correct-area" ariaLabel={tr('board.goal.groupName')} value={String(value.areaId ?? '')} className={PICK}
          onChange={(areaId) => set({ areaId, area: areas.find(([id]) => id === areaId)?.[1] ?? '' })}
          options={areas.map(([value, label]) => ({ value, label }))}
        />
      )}
      {d.kind === 'duplicate' && (
        <Select<string>
          ariaLabel={tr('board.triage.pickCard')} value={(value.of as { id: string }).id} className={PICK}
          onChange={(id) => set({ of: { id, text: candidates.find((c) => c.id === id)?.text ?? '' } })}
          options={candidates.map((c) => ({ value: c.id, label: c.text }))}
        />
      )}
      {d.kind === 'dependency' && (
        <div role="group" aria-label={tr('board.triage.pickCard')} className="max-h-44 overflow-y-auto rounded border border-app-border">
          {candidates.map((c) => {
            const on = picked.some((p) => p.id === c.id);
            return (
              <RowButton
                key={c.id} role="checkbox" aria-checked={on} className="flex items-start gap-2 px-2 py-1.5 text-compact text-app-text coarse:min-h-11"
                onClick={() => set({ waitFor: on ? picked.filter((p) => p.id !== c.id) : [...picked, { id: c.id, text: c.text }] })}
              >
                <span className="mt-0.5 h-3.5 w-3.5 shrink-0">{on && <Check className="h-3.5 w-3.5 text-primary" aria-hidden="true" />}</span>
                <span className="min-w-0 flex-1 break-words">{c.text}</span>
              </RowButton>
            );
          })}
        </div>
      )}
      {d.kind === 'new_version' && <>{text('name', tr('board.goal.name'))}{text('date', tr('board.goal.date'), 'date')}</>}
      {d.kind === 'move_date' && text('to', tr('board.goal.date'), 'date')}
      <div className="flex gap-1.5">
        <Button variant="primary" size="compact" className={ACTION} testId="triage-correct-save" onClick={() => onSubmit(value)}>{tr('board.goal.save')}</Button>
        <Button variant="ghost" size="compact" className={ACTION} onClick={onCancel}>{tr('board.goal.cancel')}</Button>
      </div>
    </div>
  );
}

export function TriagePanel({ triage, versions, projectName, hidden, onClose, onOpenTask }: {
  triage: Triage; versions: readonly Goal[];
  /** Said on each row of the board of every project; absent on a single one. */
  projectName?: (projectId: string) => string | undefined;
  hidden?: boolean; onClose: () => void; onOpenTask: OpenTask;
}) {
  const tr = useT();
  const [correcting, setCorrecting] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const run = async (d: TriageDecision, change: Promise<unknown>) => {
    setError(null);
    try { await change; }
    catch (e) {
      setError({ id: d.id, message: e instanceof Error ? e.message : String(e) });
      // Decided elsewhere, or the facts moved: show what is true now.
      await triage.reload();
    }
  };
  const open = triage.items.filter((d) => d.state === 'proposed').length;

  return (
    <Sheet label={tr('board.triage.title')} hidden={hidden} onClose={onClose}>
      <div data-testid="triage-panel" className="flex shrink-0 items-center gap-2 border-b border-app-border px-3 py-2">
        <h2 className="min-w-0 flex-1 text-title font-semibold text-app-text">{tr('board.triage.title')} · {open}</h2>
        <Button variant="ghost" testId="triage-close" className="w-7 px-0! coarse:h-11 coarse:w-11" label={tr('board.goal.close')} title={tr('board.goal.close')} onClick={onClose}><X className="h-4 w-4" aria-hidden="true" /></Button>
      </div>
      <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {triage.items.length === 0 && <li className="text-compact text-app-text-secondary">{tr('board.triage.none')}</li>}
        {triage.items.map((d) => {
          const project = projectName?.(d.projectId);
          return (
            <li key={d.id} data-testid="triage-row" data-state={d.state} className="rounded border border-app-border p-2">
              {project && <p className="truncate text-mini text-app-text-muted">{project}</p>}
              {d.taskId && (
                <RowButton className="block break-words text-body-lg leading-5 text-app-text" onClick={() => onOpenTask(d.taskId!)}>{d.taskText}</RowButton>
              )}
              <p className="mt-0.5 break-words text-compact font-medium text-app-text">{summary(d, tr)}</p>
              <p data-testid="triage-reason" className="mt-0.5 break-words text-compact text-app-text-secondary">{d.reason}</p>
              {d.state !== 'proposed' && <p data-testid="triage-state" className="mt-1 text-compact text-app-text-muted">{tr(`board.triage.state.${d.state}`)}</p>}
              {error?.id === d.id && <p role="alert" className="mt-1 text-compact text-rose-800 dark:text-rose-300">{error.message}</p>}
              {correcting === d.id ? (
                <CorrectForm
                  d={d} versions={versions} onCancel={() => setCorrecting(null)}
                  onSubmit={(value) => { setCorrecting(null); void run(d, triage.decide(d, 'correct', { value })); }}
                />
              ) : d.state === 'proposed' ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Button variant="primary" size="compact" icon={Check} className={ACTION} testId="triage-accept" onClick={() => void run(d, triage.decide(d, 'accept'))}>{tr('board.triage.accept')}</Button>
                  <Button variant="outline" size="compact" icon={Pencil} className={ACTION} testId="triage-correct" onClick={() => setCorrecting(d.id)}>{tr('board.triage.correct')}</Button>
                  <Button variant="ghost" size="compact" icon={X} className={ACTION} testId="triage-reject" onClick={() => void run(d, triage.decide(d, 'reject'))}>{tr('board.triage.reject')}</Button>
                </div>
              ) : d.state === 'applied' && (
                <Button variant="ghost" size="compact" icon={Undo2} className={`${ACTION} mt-1`} testId="triage-undo" onClick={() => void run(d, triage.decide(d, 'undo'))}>{tr('board.triage.undo')}</Button>
              )}
            </li>
          );
        })}
      </ul>
    </Sheet>
  );
}
