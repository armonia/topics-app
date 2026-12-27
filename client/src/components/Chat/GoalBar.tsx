/**
 * La barra dell'obiettivo, sopra il composer (3.4).
 *
 * Perché prende il posto di `TodoStrip` invece di affiancarsi: sarebbero due
 * elenchi di cose da fare uno sopra l'altro, che è il modo più veloce per far
 * smettere l'umano di guardarli entrambi. Una superficie sola, con una
 * precedenza dichiarata: i passi PERSISTITI del goal se ci sono, altrimenti
 * l'ultimo `TodoWrite` del trascritto — che resta utile ma non sopravvive a una
 * compattazione, e infatti si vede che è preso in prestito («piano del turno»).
 *
 * L'obiettivo non ha una spunta «fatto» accanto ai passi: i passi li scrive
 * l'agente col suo piano, e una casella cliccabile prometterebbe che spuntarla
 * conta qualcosa. Quello che l'umano decide è se l'obiettivo è raggiunto,
 * abbandonato o cambiato — e quelle tre azioni ci sono.
 */

import { useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import {
  Bot,
  Check,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  EyeOff,
  Pencil,
  Square,
  Target,
  UserCheck,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { TopicGoal } from '../../types';
import type { TodoSnapshot } from './selectLatestTodo';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { POPOVER_ITEM } from '../../lib/popoverStyles';
import { DockedStripPanel } from './DockedStripPanel';
import { PlanSteps } from './PlanSteps';
import { useDisclosureToggle } from './transcriptDisclosure';
import { useTextDraft } from '../../hooks/useTextDraft';
import { DraftConflict } from '../Shared/DraftConflict';

interface Props {
  goal: TopicGoal;
  /** Ripiego quando il goal non ha passi suoi: l'ultimo TodoWrite del turno. */
  fallback?: TodoSnapshot;
  onClose: (status: 'achieved' | 'abandoned') => void;
  /**
   * Renames the goal. If the promise REJECTS the field stays open with the typed
   * text: whoever passes it shows the error and then re-throws, because this
   * field is the only copy of that text.
   */
  onEdit: (content: string) => void | Promise<void>;
  /** Stop the auto-continuation, leaving the objective alive. */
  onStopLoop?: () => void;
  /** The person adopts a goal the agent proposed. Absent = no button. */
  onPromote?: () => void;
  /** Whether the steps are open. Controlled when `onExpandedChange` is given (remembered per topic), local otherwise. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Hides the whole strip for this chat (view only: the agent still gets the goal). Absent = no command. */
  onHide?: () => void;
  /** In the chat's work panel: the objective whole and its steps under it, nothing to open. The most steps shown. */
  planMax?: number;
}

/** The small way back once the strip is hidden: one icon where the strip was. */
export function GoalBarHiddenChip({ onShow }: { onShow: () => void }) {
  const tr = useT();
  return (
    <div className="mx-2 mb-1 flex justify-end">
      <button
        type="button"
        data-testid="goal-bar-show"
        onClick={onShow}
        title={tr('goal.show')}
        aria-label={tr('goal.show')}
        className="flex items-center rounded-md border border-app-border/60 bg-app-hover/40 p-1 text-app-text-muted hover:text-app-text coarse:min-h-11 coarse:min-w-11 coarse:justify-center"
      >
        <Target size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

type Row = { content: string; status: 'pending' | 'in_progress' | 'completed' };

export function GoalBar({ goal, fallback, onClose, onEdit, onStopLoop, onPromote, expanded: expandedProp, onExpandedChange, onHide, planMax }: Props) {
  const tr = useT();
  // Closed until the person opens it, whoever wrote the goal. An agent goal
  // used to open its plan by itself, and a list of steps sitting open above the
  // input got in the way of typing (24/09). The closed line still carries the
  // step in progress and the done/total counter, which is what a glance needs.
  const [localExpanded, setLocalExpanded] = useState(false);
  const inPanel = planMax !== undefined;
  const expanded = !inPanel && (onExpandedChange ? !!expandedProp : localExpanded);
  const setExpanded = onExpandedChange ?? setLocalExpanded;
  const disclose = useDisclosureToggle();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft, clearDraft, goalConflict] = useTextDraft(`goal:${goal.id}`, goal.content);
  // The write is in flight. Two jobs: no second write (Enter and then the blur
  // of a click elsewhere called `commit` twice), and no closing the field before
  // the server has answered.
  const [saving, setSaving] = useState(false);

  const own = goal.steps.length > 0;
  const rows: Row[] = own
    ? goal.steps.map((s) => ({ content: s.content, status: s.status }))
    : (fallback?.items ?? []).map((t) => ({
        content: t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content,
        status: t.status,
      }));
  const done = rows.filter((r) => r.status === 'completed').length;
  const active = rows.find((r) => r.status === 'in_progress');
  const byAgent = goal.createdBy === 'agent';
  // Whether the line hides part of the objective: only then the chevron says
  // there is more, and the opened panel repeats it whole. Measured on the text
  // itself, which stays one line open or closed, and re-measured when the pane
  // changes width.
  const textRef = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const measure = () => setTruncated(el.scrollWidth > el.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [goal.content]);

  // THE STATE OF THE LOOP, which is not the state of the objective.
  //
  // An active goal may or may not be chased on its own at the end of a turn
  // (server/services/goal-loop.ts), and the difference shows up only here:
  // without it, the only way to know the chat was carrying on by itself was to
  // watch it start again. `chasing` is a live loop that has already spent
  // something, `waiting` is a loop stopped because it is the reader's turn.
  const chasing = goal.loopState === 'running' && goal.continuations > 0;
  const waiting = goal.loopState === 'blocked';

  // ONE LIST OF COMMANDS, drawn twice: small glyphs on the row where a pointer
  // aims, finger-sized rows under the open bar on a phone.
  const actions: { id: string; testId?: string; label: string; icon: LucideIcon; glyph: number; run: () => void }[] = [
    ...(chasing && onStopLoop ? [{ id: 'stop', testId: 'goal-loop-stop', label: tr('goal.loop.stop'), icon: Square, glyph: 11, run: onStopLoop }] : []),
    ...(byAgent && onPromote ? [{ id: 'promote', testId: 'goal-promote', label: tr('goal.promote'), icon: UserCheck, glyph: 13, run: onPromote }] : []),
    { id: 'edit', testId: 'goal-edit', label: tr('goal.edit'), icon: Pencil, glyph: 12, run: () => { setEditing(true); } },
    ...(onHide ? [{ id: 'hide', testId: 'goal-hide', label: tr('goal.hide'), icon: EyeOff, glyph: 12, run: onHide }] : []),
    { id: 'achieved', label: tr('goal.achieved'), icon: Check, glyph: 13, run: () => onClose('achieved') },
    { id: 'abandoned', label: tr('goal.abandon'), icon: X, glyph: 12, run: () => onClose('abandoned') },
  ];

  // THE FIELD CLOSES AFTER THE SERVER, NOT BEFORE.
  //
  // `setEditing(false)` used to sit above `onEdit`: with the write refused the
  // field vanished and the OLD title came back on screen, which is exactly how a
  // success looks, and the text just typed was gone. The write is awaited now:
  // on success the field closes, on a rejection it stays open with what the
  // person typed, ready for a retry (the toast comes from whoever passes
  // `onEdit`).
  async function commit() {
    if (saving) return;
    // Changed meanwhile and not chosen: leave, keep the draft, write nothing.
    if (goalConflict) { setEditing(false); return; }
    const next = draft.trim();
    if (!next || next === goal.content) {
      clearDraft();
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      await onEdit(next);
      clearDraft(next);
      setEditing(false);
    } catch {
      // Stay in edit mode: the typed text is the only copy there is.
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    return (
      <>
      <DraftConflict conflict={goalConflict} />
      <div
        data-testid="goal-bar-edit"
        className={`${CHAT_STRIP_NEUTRAL} flex items-center gap-2 px-2.5 py-1.5`}
      >
        <Target size={13} className="flex-shrink-0 text-app-text-secondary" />
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { void commit(); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void commit();
            if (e.key === 'Escape') {
              clearDraft();
              setEditing(false);
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-compact text-app-text outline-none"
          placeholder={tr('goal.placeholder')}
        />
      </div>
      </>
    );
  }

  return (
    <div
      data-testid="goal-bar"
      className={CHAT_STRIP_NEUTRAL}
    >
      {/* Opened ABOVE the line that was clicked, in the bar's flow
          (`DockedStripPanel`): the bar is docked to the bottom, so a line that
          wrapped or a list under it climbed by its own height under the
          pointer. The line keeps its place and its single row. */}
      <DockedStripPanel open={expanded && (truncated || rows.length > 0)} testId="goal-bar-panel">
        {truncated && (
          <p data-testid="goal-bar-full-text" className={`whitespace-pre-wrap break-words px-2.5 pt-1.5 pl-9.5 text-compact font-medium text-app-text ${rows.length ? '' : 'pb-1.5'}`}>
            {goal.content}
          </p>
        )}
        {rows.length > 0 && (
          <ul className="space-y-0.5 px-2.5 py-1.5">
            {!own && (
              <li className="pb-0.5 text-mini uppercase tracking-wide text-app-text-muted">
                {tr('goal.notCompacted')}
              </li>
            )}
            {rows.map((r, i) => (
              <li key={i} className="flex items-start gap-2 text-compact">
                <span className="mt-0.5 flex-shrink-0">
                  {r.status === 'completed' ? (
                    <CircleCheck size={13} aria-hidden="true" />
                  ) : r.status === 'in_progress' ? (
                    <CircleDot size={13} aria-hidden="true" />
                  ) : (
                    <Circle size={13} aria-hidden="true" />
                  )}
                </span>
                <span
                  className={
                    r.status === 'completed'
                      ? 'text-app-text-muted line-through'
                      : r.status === 'in_progress'
                        ? 'font-medium text-app-text'
                        : 'text-app-text-secondary'
                  }
                >
                  {r.content}
                </span>
              </li>
            ))}
          </ul>
        )}
      </DockedStripPanel>
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <button
          type="button"
          // A click OPENS the bar, with or without steps: a long objective cut
          // to one line was readable only through the native tooltip, which is
          // slow, small and gone on touch (23/09). Open, the panel above shows
          // it whole.
          onClick={inPanel ? undefined : (e) => { disclose(e.currentTarget); setExpanded(!expanded); }}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          aria-expanded={inPanel ? undefined : expanded}
          data-testid="goal-bar-toggle"
        >
          {/* On a phone the bar always opens: its commands live in there. */}
          <ChevronRight
            size={13}
            className={`${inPanel ? 'hidden' : ''} flex-shrink-0 text-app-text-muted transition-transform ${expanded ? '-rotate-90' : ''} ${rows.length > 0 || truncated ? '' : 'md:hidden'}`}
          />
          <Target size={13} className="flex-shrink-0 text-app-text-secondary" />
          <span
            ref={textRef}
            data-testid="goal-bar-text"
            className={`min-w-12 flex-1 ${inPanel ? 'line-clamp-3' : 'truncate'} text-compact font-medium text-app-text`}
          >
            {goal.content}
          </span>
          {/* The words on a wide row, a glyph on a phone: at 390 the pill,
              the count and the loop state did not fit beside the goal, the
              goal's text shrank to nothing and the count was drawn over the
              loop state. */}
          {byAgent && (
            <span
              data-testid="goal-by-agent"
              className="flex-shrink-0 rounded border border-app-border px-1 py-px text-mini uppercase tracking-wide text-app-text-muted"
            >
              <Bot size={11} aria-hidden="true" className="sm:hidden" />
              <span className="max-sm:sr-only">{tr('goal.byAgent')}</span>
            </span>
          )}
          {rows.length > 0 && (
            <span className="flex-shrink-0 text-mini tabular-nums text-app-text-muted">
              {done}/{rows.length}
            </span>
          )}
        </button>
        {(chasing || waiting) && (
          <span
            data-testid="goal-loop-state"
            className={`flex-shrink-0 text-mini tabular-nums ${waiting ? 'text-amber-500' : 'text-app-text-secondary'}`}
          >
            {waiting ? tr('goal.loop.waitingYou') : tr('goal.loop.continuing', { n: String(goal.continuations) })}
          </span>
        )}
        {actions.map((a) => (
          <button
            key={a.id}
            type="button"
            data-testid={a.testId}
            onClick={a.run}
            title={a.label}
            className={`flex-shrink-0 p-0.5 text-app-text-muted max-md:hidden ${a.id === 'achieved' ? 'hover:text-green-500' : 'hover:text-app-text'}`}
          >
            <a.icon size={a.glyph} />
          </button>
        ))}
      </div>

      {/* THE PHONE'S COMMANDS, opened with the bar (08/12: the tiny glyphs on
          the row were not a finger's target). One finger-sized row each, the
          menus' own row, under the goal they act on. */}
      {expanded && (
        <div className="md:hidden flex flex-col pb-1" data-testid="goal-actions-phone">
          {actions.map((a) => (
            <button key={a.id} type="button" onClick={a.run} className={POPOVER_ITEM}>
              <a.icon size={16} aria-hidden="true" />{a.label}
            </button>
          ))}
        </div>
      )}

      {/* Open or closed: dropping it on open would pull the line above down. */}
      {inPanel && <PlanSteps rows={rows} max={planMax} />}
      {active && !inPanel && (
        <div className="truncate px-2.5 pb-1.5 pl-9.5 text-mini text-app-text-secondary">
          {active.content}
        </div>
      )}
    </div>
  );
}
