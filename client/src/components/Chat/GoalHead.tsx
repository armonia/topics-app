/**
 * The objective at the top of the chat's work panel: its words whole, how far
 * its plan is, and one «⋯» for what is rarely done to it (change, done, hide,
 * drop). Dropping one cannot be taken back, so it asks first.
 */
import '../../lib/chatWorkWords';
import { useEffect, useRef, useState } from 'react';
import { Bot, Check, Ellipsis, EyeOff, Pencil, Square, Target, Trash2, UserCheck } from 'lucide-react';
import type { TopicGoal } from '../../types';
import { useConfirm } from '../../hooks/useConfirm';
import { useT } from '../../hooks/useT';
import { useTextDraft } from '../../hooks/useTextDraft';
import { TextArea } from '../../ui/primitives/Field';
import { MenuButton, type MenuItemModel } from '../../ui/primitives/Menu';
import { DraftConflict } from '../Shared/DraftConflict';
import type { TodoSnapshot } from './selectLatestTodo';
import { PlanSteps, type PlanRow } from './PlanSteps';

export function GoalHead({ goal, fallback, onClose, onEdit, onStopLoop, onPromote, onHide }: {
  goal: TopicGoal;
  /** The turn's own list, for an objective with no steps of its own. */
  fallback?: TodoSnapshot;
  onClose: (status: 'achieved' | 'abandoned') => void;
  /** Rejects when the write failed: the field stays open, it holds the only copy of the words. */
  onEdit: (content: string) => Promise<void>;
  onStopLoop: () => void;
  onPromote: () => void;
  onHide: () => void;
}) {
  const tr = useT();
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => { if (editing) editor.current?.querySelector('textarea')?.focus(); }, [editing]);
  const [draft, setDraft, clearDraft, conflict] = useTextDraft(`goal:${goal.id}`, goal.content);
  const rows: PlanRow[] = goal.steps.length ? goal.steps : fallback?.items ?? [];
  const done = rows.filter((r) => r.status === 'completed').length;
  const chasing = goal.loopState === 'running' && goal.continuations > 0;
  const waiting = goal.loopState === 'blocked';
  const byAgent = goal.createdBy === 'agent';

  const commit = async () => {
    if (saving) return;
    // Changed meanwhile and not chosen: leave, keep the draft, write nothing.
    if (conflict) { setEditing(false); return; }
    const next = draft.trim();
    if (!next || next === goal.content) { clearDraft(); setEditing(false); return; }
    setSaving(true);
    try { await onEdit(next); clearDraft(next); setEditing(false); } catch { /* the toast is the caller's; the words stay */ } finally { setSaving(false); }
  };
  const drop = async () => {
    if (await confirm({ title: tr('goal.dropTitle'), body: goal.content, confirmLabel: tr('goal.menu.drop'), tone: 'danger', irreversible: true })) onClose('abandoned');
  };
  const items: MenuItemModel[] = [
    { id: 'edit', label: tr('goal.menu.edit'), icon: Pencil },
    ...(byAgent ? [{ id: 'promote', label: tr('goal.promote'), icon: UserCheck }] : []),
    ...(chasing ? [{ id: 'stop', label: tr('goal.loop.stop'), icon: Square }] : []),
    { id: 'achieved', label: tr('goal.menu.achieved'), icon: Check },
    { id: 'hide', label: tr('goal.menu.hide'), icon: EyeOff },
    { id: 'line', label: '', separator: true },
    { id: 'drop', label: tr('goal.menu.drop'), icon: Trash2, danger: true },
  ];
  const act: Record<string, () => void> = {
    edit: () => setEditing(true), promote: onPromote, stop: onStopLoop, hide: onHide,
    achieved: () => onClose('achieved'), drop: () => { void drop(); },
  };

  return (
    <section data-testid="goal-bar">
      {editing ? (
        <div
          ref={editor} className="px-2.5 pb-1" data-testid="goal-bar-edit"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void commit(); }
            if (e.key === 'Escape') { e.stopPropagation(); clearDraft(); setEditing(false); }
          }}
        >
          <DraftConflict conflict={conflict} />
          <TextArea value={draft} onChange={setDraft} disabled={saving} placeholder={tr('goal.placeholder')} onBlur={() => { void commit(); }} />
        </div>
      ) : (
        <div className="flex items-start gap-1.5 px-2.5 pb-1.5">
          <Target size={13} aria-hidden="true" className="mt-0.75 shrink-0 text-app-text-secondary" />
          <p data-testid="goal-bar-text" className="min-w-0 flex-1 break-words text-compact font-medium text-app-text">
            {goal.content}
            {byAgent && <Bot size={11} role="img" aria-label={tr('goal.byAgent')} data-testid="goal-by-agent" className="ml-1 inline align-[-1px] text-app-text-muted" />}
          </p>
          {rows.length > 0 && <span data-testid="goal-count" className="mt-px shrink-0 text-mini tabular-nums text-app-text-secondary">{tr('chat.work.of', { done: String(done), total: String(rows.length) })}</span>}
          <MenuButton iconOnly icon={Ellipsis} label={tr('goal.menu.title')} variant="ghost" size="sm" align="right" items={items} onSelect={(id) => act[id]?.()} className="-my-1 -mr-1.5" />
        </div>
      )}
      {(chasing || waiting) && (
        <p data-testid="goal-loop-state" className={`px-2.5 pb-1 text-mini ${waiting ? 'text-amber-800 dark:text-amber-400' : 'text-app-text-secondary'}`}>
          {waiting ? tr('goal.loop.waitingYou') : tr('goal.loop.continuing', { n: String(goal.continuations) })}
        </p>
      )}
      <PlanSteps rows={rows} />
    </section>
  );
}
