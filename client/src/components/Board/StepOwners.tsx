/**
 * Who does each step of a card (KANBAN-RECON-03, 04): the line that says whose
 * turn it is, the drawer's control, and the board's defaults.
 */
import { useEffect, useRef, useState } from 'react';
import { Bot, Check, ChevronDown, Hand, UserRound } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Menu } from '../Shared/Menu';
import { boardApi, type BoardTask } from '../../lib/board';
import { formatRelative } from '../../state/workLongevity';
import {
  STEPS, STEP_OWNERS, approvalOfIntent, effectiveOwners, turnOf, NO_OWNERSHIP,
  type Step, type StepChoices, type StepOwner, type Turn,
} from '../../../../shared/step-owners';
import type { Locale } from '../../lib/i18n';

const turnCard = (task: BoardTask) => ({
  status: task.status,
  autoMergeIntent: task.autoMergeIntent ?? 'board' as const,
  deliveryCommit: task.deliveryCommit,
  checksState: task.checksState,
  reviewCleared: !!task.checks?.some((r) => r.cmd.startsWith('scheduled-review:') && r.ok),
  humanAsk: task.humanAsk,
  createdAt: task.createdAt,
  inProgressAt: task.inProgressAt,
  reviewAt: task.reviewAt,
  ownership: task.ownership,
});

/** Did somebody choose anything about who does this card's steps? */
function chosen(task: BoardTask): boolean {
  const o = task.ownership;
  return (task.autoMergeIntent ?? 'board') !== 'board'
    || !!(o && (o.hold || Object.keys(o.card).length || Object.keys(o.board).length || o.conflictCommit));
}

/** The time, moving once a minute: "since" counts without a render reading the clock. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** "Your turn: review. You do it. 3 h ago." */
function useTurnText(turn: Turn, locale: Locale): { who: string; detail: string } {
  const tr = useT();
  const now = useMinuteClock();
  const since = turn.since ? formatRelative(Date.parse(turn.since), now, locale) : '';
  return {
    who: tr(turn.who === 'person' ? 'board.owners.turnPerson' : 'board.owners.turnAi', { step: tr(`board.owners.step.${turn.step}`) }),
    detail: [tr(`board.owners.reason.${turn.reason}`), since].filter(Boolean).join(' · '),
  };
}

function TurnText({ turn, locale }: { turn: Turn; locale: Locale }) {
  const { who, detail } = useTurnText(turn, locale);
  const Icon = turn.reason === 'taken' ? Hand : turn.who === 'person' ? UserRound : Bot;
  return (
    <span className="flex min-w-0 flex-1 items-start gap-1.5" data-who={turn.who} data-step={turn.step} title={turn.since ? new Date(turn.since).toLocaleString(locale) : undefined}>
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0">
        <span className="font-medium">{who}</span>
        <span className="text-app-text-muted"> · {detail}</span>
        {turn.quote && <span className="block text-app-text-muted">«{turn.quote}»</span>}
      </span>
    </span>
  );
}

/** The card face's line: only where somebody chose, and it is a person's turn. */
export function CardTurnLine({ task, locale }: { task: BoardTask; locale: Locale }) {
  const turn = chosen(task) ? turnOf(turnCard(task)) : null;
  if (!turn || turn.who !== 'person') return null;
  return (
    <div data-testid="card-turn" className="mt-1 flex text-compact leading-4 text-amber-800 dark:text-amber-300 md:text-mini">
      <TurnText turn={turn} locale={locale} />
    </div>
  );
}

const BUTTON = 'rounded border border-app-border px-2.5 py-1 text-compact leading-4 text-app-text-secondary hover:bg-white/10 disabled:opacity-50 coarse:min-h-11';

/** One row per step, one pressed choice per row. `inherit` = the value in force when nothing is chosen. */
function OwnerRows({ value, inForce, busy, onPick, idPrefix }: {
  value: (step: Step) => StepOwner | null;
  inForce: Record<Step, StepOwner>;
  busy: boolean;
  onPick: (step: Step, owner: StepOwner | null) => void;
  idPrefix: string;
}) {
  const tr = useT();
  return (
    <div className="flex flex-col gap-1.5">
      {STEPS.map((step) => (
        <div key={step} className="flex flex-wrap items-center gap-1" role="group" aria-label={tr(`board.owners.step.${step}`)}>
          <span className="w-20 shrink-0 text-compact text-app-text-muted">{tr(`board.owners.step.${step}`)}</span>
          {STEP_OWNERS.map((owner) => {
            const picked = value(step) === owner;
            const active = inForce[step] === owner;
            return (
              <button
                key={owner} type="button" disabled={busy} aria-pressed={picked}
                data-testid={`${idPrefix}-${step}-${owner}`}
                // Pressing the chosen one again goes back to the default.
                onClick={() => onPick(step, picked ? null : owner)}
                className={`${BUTTON} flex items-center gap-1 ${active ? 'bg-black/10 font-medium text-app-text dark:bg-white/15' : ''}`}
              >
                {picked && <Check className="h-3 w-3 shrink-0" aria-hidden="true" />}
                {tr(`board.owners.owner.${owner}`)}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/**
 * The drawer's control: a chip on the card's identity row says whose turn it is;
 * it opens "I'll take it" / "Give it back" and the choice per step. A chip and
 * not a panel: the head of a narrow drawer has no spare line.
 */
export function StepOwnersChip({ task, projectId, locale, onChanged, onError }: {
  task: BoardTask; projectId: string; locale: Locale; onChanged: () => void; onError: (e: unknown) => void;
}) {
  const turn = turnOf(turnCard(task));
  if (!turn) return null;
  return <OwnersMenu turn={turn} task={task} projectId={projectId} locale={locale} onChanged={onChanged} onError={onError} />;
}

function OwnersMenu({ turn, task, projectId, locale, onChanged, onError }: {
  turn: Turn; task: BoardTask; projectId: string; locale: Locale; onChanged: () => void; onError: (e: unknown) => void;
}) {
  const tr = useT();
  const { who, detail } = useTurnText(turn, locale);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const own = task.ownership ?? NO_OWNERSHIP;
  const inForce = effectiveOwners({ board: own.board, card: own.card, autoMergeIntent: task.autoMergeIntent ?? 'board', boardAutoMerge: own.boardAutoMerge });
  const cardValue = (step: Step): StepOwner | null => step !== 'approval' ? own.card[step] ?? null : approvalOfIntent(task.autoMergeIntent);
  const run = (write: () => Promise<unknown>) => {
    setBusy(true);
    write().then(onChanged).catch(onError).finally(() => setBusy(false));
  };
  const needsReviewOk = turn.reason === 'review_by_person';
  const Icon = turn.reason === 'taken' ? Hand : turn.who === 'person' ? UserRound : Bot;

  return (
    <>
      <button
        ref={anchor} type="button" data-testid="task-turn" aria-haspopup="dialog" aria-expanded={open}
        data-who={turn.who} data-step={turn.step} title={`${who} · ${detail}`}
        onClick={() => setOpen((v) => !v)}
        className={`tap-expand-y flex min-w-0 flex-1 basis-0 items-center gap-1 rounded px-1.5 py-0.5 text-mini hover:bg-black/5 dark:hover:bg-white/10 coarse:min-h-11 ${turn.who === 'person' ? 'text-amber-800 dark:text-amber-300' : 'text-app-text-muted'}`}
      >
        <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate"><span className="font-medium">{who}</span> · {detail}</span>
        <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
      </button>
      <Menu open={open} anchorRef={anchor} onClose={() => setOpen(false)} role="dialog" minWidth={320} maxWidth={360} align="right" unmanagedFocus testId="task-owners">
        <div className="flex flex-col gap-2 px-2.5 py-2">
          <div className="flex text-compact leading-4 text-app-text"><TurnText turn={turn} locale={locale} /></div>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button" disabled={busy} data-testid={own.hold ? 'task-give-back' : 'task-take'} className={BUTTON}
              onClick={() => run(() => own.hold ? boardApi.giveCardBack(projectId, task.id) : boardApi.takeCard(projectId, task.id))}
            >
              {tr(own.hold ? 'board.owners.giveBack' : 'board.owners.take')}
            </button>
            {needsReviewOk && (
              <button type="button" disabled={busy} data-testid="task-review-ok" className={BUTTON}
                onClick={() => run(() => boardApi.clearReview(projectId, task.id))}>
                {tr('board.owners.reviewOk')}
              </button>
            )}
          </div>
          <div className="border-t border-app-border-subtle pt-2">
            <OwnerRows idPrefix="task-owner" value={cardValue} inForce={inForce} busy={busy}
              onPick={(step, owner) => run(() => boardApi.setStepOwner(projectId, task.id, step, owner))} />
          </div>
          <p className="text-mini leading-snug text-app-text-muted">{tr('board.owners.cardHint')}</p>
        </div>
      </Menu>
    </>
  );
}

/** The board's defaults per step, in its settings. */
export function BoardStepOwners({ projectId }: { projectId: string }) {
  const tr = useT();
  const [state, setState] = useState<{ choices: StepChoices; autoMerge: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    boardApi.boardStepOwners(projectId).then((s) => { if (live) setState(s); }).catch((e) => { if (live) setError(String((e as Error).message ?? e)); });
    return () => { live = false; };
  }, [projectId]);
  const inForce = effectiveOwners({ board: state?.choices ?? {}, card: {}, autoMergeIntent: 'board', boardAutoMerge: !!state?.autoMerge });
  return (
    <div data-testid="board-step-owners">
      <p className="mb-1.5 text-compact font-medium text-app-text">{tr('board.owners.boardHeading')}</p>
      <OwnerRows
        idPrefix="board-owner" inForce={inForce} busy={busy || !state} value={(step) => inForce[step]}
        onPick={(step, owner) => {
          setBusy(true);
          boardApi.setBoardStepOwner(projectId, step, owner ?? inForce[step])
            .then((s) => { setState(s); setError(null); })
            .catch((e) => setError(String((e as Error).message ?? e)))
            .finally(() => setBusy(false));
        }}
      />
      {error && <p className="mt-1 text-mini text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
