import { FileText, Server, ShieldCheck, ShieldX, Sparkles } from 'lucide-react';
import { useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from 'react';
import { STATUS_CHIP } from '@/lib/statusVisual';
import { type BoardTask, type UpdateTaskBody } from '../../lib/board';
import { machineLabel } from '../../state/machinesStore';
import type { Machine } from '../../types';
import { canDecideReview } from '../../../../shared/board';
import { ReviewDecisionRow } from './TaskDeliveryBand';
import { TaskChoiceRow } from './TaskChoiceRow';
import { ChecksSection } from './TaskChecks';
import { BarLine } from './TaskMandate';
import { forcesChecksGate } from './taskActionWords';
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import '../../lib/i18n-card-words';

type Tr = (key: string, vars?: Record<string, string | number>) => string;

/** One summary chip of the head strip: same register as the metadata chips. */
const CHIP_LOOK = 'flex min-w-0 items-center gap-1 rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5 text-mini text-app-text-secondary';
const CHIP = `${CHIP_LOOK} shrink-0`;

/** The «more» opener: a chevron and one word, the same register as the old tabs. */
function MoreToggle({ open, onClick, testId, label }: { open: boolean; onClick: () => void; testId: string; label: string; }) {
  return (
    <button type="button" data-testid={testId} aria-expanded={open} onClick={onClick}
      className="ml-auto flex shrink-0 items-center gap-1 rounded px-2 py-1 text-compact leading-4 text-app-text-muted hover:bg-black/5 dark:hover:bg-white/5 hover:text-app-text coarse:min-h-11">
      <FoldArrow open={open} />
      {label}
    </button>
  );
}

/** Checks outcome as one chip: the full verdict (runs, tail) opens in the delivery panel. Under way they are the list, not a chip. */
function ChecksChip({ task, tr }: { task: BoardTask; tr: Tr }) {
  const state = task.checksState;
  if (!state || state === 'running') return null;
  if (state === 'pass') {
    return <span data-testid="task-head-checks" className={`${CHIP} ${STATUS_CHIP.ok}`}><ShieldCheck className="h-3 w-3 shrink-0" />{tr('board.task.checks.pass')}</span>;
  }
  const unknown = state === 'unknown';
  return (
    <span data-testid="task-head-checks" className={`${CHIP} ${unknown ? STATUS_CHIP.wait : STATUS_CHIP.danger}`}>
      <ShieldX className="h-3 w-3 shrink-0" />{unknown ? tr('board.task.checks.unknown') : tr('board.task.checks.fail')}
    </span>
  );
}

/**
 * The head of the card, under the title: DETAILS as chips (node, model) and,
 * when the card has a delivery, the compact DELIVERY band (outcome, checks, files).
 * Both stay above the conversation; their full sections open in place below
 * (`expandedDetails` / `expandedDelivery`) in a capped region, so the thread
 * never leaves the screen.
 */
export function TaskHeadStrip({ phoneLead, deliveryOpen, detailsOpen, expandedDelivery, expandedDetails, hasDelivery, machines, modelLine, outcome, scrollRequestedRef, setDeliveryOpen, setDetailsOpen, stickRef, task, tr }: {
  /** A phone judging a delivery: one row, led by this node, so the risk has room over the question.
   *  Node and model stay under «More». */
  phoneLead?: ReactNode;
  deliveryOpen: boolean;
  detailsOpen: boolean;
  expandedDelivery: ReactNode;
  expandedDetails: ReactNode;
  hasDelivery: boolean;
  machines: Machine[] | null;
  modelLine: string;
  outcome: string | null;
  scrollRequestedRef: RefObject<boolean>;
  setDeliveryOpen: Dispatch<SetStateAction<boolean>>;
  setDetailsOpen: Dispatch<SetStateAction<boolean>>;
  stickRef: RefObject<boolean>;
  task: BoardTask;
  tr: Tr;
}) {
  const toggle = (which: 'details' | 'delivery') => {
    scrollRequestedRef.current = false;
    // The workspace is left alone: side by side it shares the screen with this head, and single-column this head is hidden while it is open.
    stickRef.current = false;
    // One region open at a time: two capped panels together would leave the thread no room.
    if (which === 'details') { setDeliveryOpen(false); setDetailsOpen((o) => !o); } else { setDetailsOpen(false); setDeliveryOpen((o) => !o); }
  };
  const files = task.deliveryFilesChanged;
  const deliveryToggle = <MoreToggle open={deliveryOpen} onClick={() => toggle('delivery')} testId="task-delivery-toggle" label={tr('board.task.deliveryBand')} />;
  const checking = task.checksState === 'running';
  // With nothing else to say, the delivery row would hold its opener alone.
  const onlyChecking = checking && !outcome && !files;
  return (
    <div className="shrink-0 border-b border-app-border" data-testid="task-head-strip">
      <div className="flex items-center gap-1.5 px-3 py-1.5" data-testid="task-head-details">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto scrollbar-topbar">
          {phoneLead ? <>{phoneLead}<ChecksChip task={task} tr={tr} /></> : <>
          <span data-testid="task-head-node" className={`${CHIP} max-w-1/2`}>
            <Server className="h-3 w-3 shrink-0 text-app-text-muted" />
            <span className="truncate">{task.machineId ? machineLabel(machines, task.machineId) : tr('board.task.node.chipLocal')}</span>
          </span>
          {/* The one that gives way: a long model ends in an ellipsis, never cut by the row. */}
          <span data-testid="task-head-model" title={modelLine} className={CHIP_LOOK}>
            <Sparkles className="h-3 w-3 shrink-0 text-app-text-muted" />
            <span className="truncate">{modelLine}</span>
          </span>
          </>}
        </div>
        {(!hasDelivery || !!phoneLead || onlyChecking) && deliveryToggle}
        <MoreToggle open={detailsOpen} onClick={() => toggle('details')} testId="task-details-toggle" label={tr('board.task.moreLabel')} />
      </div>
      {expandedDetails}
      {/* The checks under way, one row each. In the head because the round runs
          while the card is still in progress, where no decision zone is shown (KANBAN-CHECKLIVE-01). */}
      {checking && (
        <div data-testid="task-checks-live" className="max-h-48 overflow-y-auto border-t border-app-border-subtle px-3 py-1.5">
          <ChecksSection task={task} />
        </div>
      )}
      {hasDelivery && !phoneLead && !onlyChecking && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-app-border-subtle px-3 py-1.5" data-testid="task-head-delivery">
          {outcome && <p data-testid="task-head-outcome" className="min-w-0 flex-1 basis-40 truncate text-compact leading-4 text-app-text-heading">{outcome}</p>}
          <ChecksChip task={task} tr={tr} />
          {files != null && files > 0 && (
            <span data-testid="task-head-files" className={CHIP}><FileText className="h-3 w-3 shrink-0 text-app-text-muted" />{tr('board.task.filesCount', { n: files })}</span>
          )}
          {deliveryToggle}
        </div>
      )}
      {expandedDelivery}
    </div>
  );
}

/**
 * The decision dock: what the delivery is judged on and the buttons that judge
 * it (approve, send back, land, the choices), right above the composer, where
 * the person is already writing. Renders nothing when the card cannot be decided.
 */
export function ReviewDecisionDock({ phone, asking, aside = false, quiet = false, busy, commentRef, decide, doLand, load, onChanged, saveField, sendBack, sending, setError, task, tr }: {
  /** The buttons on one row. */
  phone: boolean;
  /** A question waits above: «done when» is one line, opened by a tap. With none there is room for all of it. */
  asking: boolean;
  /** The question above is about something else: these buttons decide the delivery and say so. */
  aside?: boolean;
  /** None of them is filled: something above is the thing to answer. */
  quiet?: boolean;
  busy: boolean;
  commentRef: RefObject<HTMLTextAreaElement | null>;
  decide: (decision: 'approve' | 'reject', opts?: { force?: boolean; }) => Promise<void>;
  doLand: () => Promise<void>;
  load: () => Promise<void>;
  onChanged: () => void;
  saveField: (patch: UpdateTaskBody) => Promise<boolean>;
  sendBack: () => Promise<void>;
  sending: boolean;
  setError: Dispatch<SetStateAction<string | null>>;
  task: BoardTask;
  tr: Tr;
}) {
  const [editingBar, setEditingBar] = useState(false);
  const [barOpen, setBarOpen] = useState(false);
  const barFolded = asking && !barOpen;
  if (!canDecideReview(task)) return null;
  return (
    // On a phone under a question the lines stand closer: what the foot takes, the answers above it lose.
    <div className={`flex shrink-0 flex-col ${phone && asking ? 'gap-0.5' : 'gap-1.5'} border-t border-app-border px-3 py-1.5`} data-testid="task-decision-dock">
      {task.bar && (
        editingBar ? <BarLine testId="task-head-bar-edit" task={task} saveField={saveField} editing onEditing={setEditingBar} /> :
        <p data-testid="task-head-bar" onClick={() => (barFolded ? setBarOpen(true) : setEditingBar(true))} title={tr('board.task.editBarTitle')} aria-expanded={asking ? barOpen : undefined} className={`${barFolded ? 'line-clamp-1' : 'line-clamp-6'} ${phone ? 'in-data-[keyboard=open]:hidden' : ''} w-full cursor-text break-words rounded-sm text-compact leading-4 text-app-text hover:bg-app-hover`}>
          <span className="text-app-text-muted">{tr('board.task.barLabel')}:</span> {task.bar}
        </p>
      )}
      {aside && <p data-testid="task-delivery-aside" className={`text-mini leading-4 text-app-text-secondary ${phone ? 'in-data-[keyboard=open]:hidden' : ''}`}>{tr('board.task.aboutDelivery')}</p>}
      <div className="flex w-full flex-wrap items-center gap-1.5 max-md:flex-nowrap max-md:overflow-x-auto max-md:[&>div]:shrink-0 max-md:[&>div]:flex-nowrap max-md:[&_button]:whitespace-nowrap max-md:[&:has([data-testid=task-land],[data-testid=task-choices]>:nth-child(2))_button]:px-2 max-md:[&:has([data-testid=task-land],[data-testid=task-choices]>:nth-child(2))_svg]:hidden" data-testid="task-review-actions">
        <ReviewDecisionRow
          task={task} busy={busy || sending} quiet={quiet}
          onAccept={() => decide('approve', { force: forcesChecksGate(task) })}
          onSendBack={() => void sendBack()}
          onLand={doLand}
        />
        <TaskChoiceRow
          task={task} disabled={busy || sending} exclude={['land', 'send-back', 'accept', 'redo', 'stop']}
          onDone={() => { void load(); onChanged(); }}
          onError={setError} onNeedText={() => commentRef.current?.focus()}
        />
      </div>
    </div>
  );
}
