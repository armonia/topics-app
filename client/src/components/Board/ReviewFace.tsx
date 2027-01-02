import '../../lib/i18n-board-words';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Check, MoreHorizontal, Send } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { Locale } from '../../lib/i18n';
import type { BoardTask, CardComment, LandingTicket } from '../../lib/board';
import { getMinuteClockSnapshot, subscribeMinuteClock } from '../../lib/minuteClock';
import { isComposingKey } from '../../lib/isComposingKey';
import { answerLook } from '../../lib/recommendedAnswer';
import { ENTER, MOD_ENTER } from '../../lib/shortcutLabel';
import { useAnswerKeys } from '../../hooks/useAnswerKeys';
import { changeDecision, dropDecision, useDecision, useUnsentAt, type CardDecision } from '../../state/cardDecisions';
import { Button, TextButton } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { AnswerButtons, Thumb } from './AnswerButtons';
import { AgentNow } from './AgentNow';
import { AnswerViewer, type AnswerSlide } from './AnswerViewer';
import { useCardDecision } from './useCardDecision';
import { fmtWaited } from './format';
import '../../lib/i18n-card-words';

/** How long it has waited: «11 h», moving with the minute. */
export function WaitAge({ iso, locale, className }: { iso: string | null | undefined; locale: Locale; className: string }) {
  useSyncExternalStore(subscribeMinuteClock, getMinuteClockSnapshot, getMinuteClockSnapshot);
  const waited = fmtWaited(iso, locale);
  return waited && iso ? <span data-testid="review-age" title={new Date(iso).toLocaleString(locale)} className={className}>{waited}</span> : null;
}

/** The seconds left of a held choice. */
function useCountdown(until: number, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, [running]);
  return Math.max(1, Math.ceil((until - now) / 1000));
}

/** What was chosen, and the way back: «Undo» while it has not left, «Change» after, when it can still be changed. */
export function Receipt({ decision, onChange, onUndo }: { decision: CardDecision; onChange: () => void; onUndo?: () => void }) {
  const tr = useT();
  const { phase, said, next, until, changeable, task } = decision;
  const left = useCountdown(until, phase === 'held');
  // An agent at work reads it later, and saying so takes a second line; there the answers it replaces were as tall.
  const wraps = phase !== 'held' && task.status === 'in_progress';
  return (
    // As tall as a row of answers: the card below must not move.
    <div className="mt-1.5 flex min-h-7 items-center gap-2 coarse:min-h-11">
      <Check className="h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
      <p data-testid="review-said" data-phase={phase} role="status" title={said} className={`flex min-w-0 flex-1 gap-x-1 text-body-lg leading-5 text-app-text ${wraps ? 'flex-wrap' : ''}`}>
        {/* Long words give way; what happens next, and in how long, is always whole. */}
        <span className="min-w-0 max-w-full truncate font-medium">{said},</span>{' '}
        <span className={`text-app-text-secondary ${wraps ? 'min-w-0' : 'shrink-0 whitespace-nowrap'}`}>{phase === 'held' ? <span aria-hidden="true" data-testid="review-count" className="tabular-nums">{tr(!decision.commits ? 'board.review.leavesIn' : left === 1 ? 'board.review.leavesCountOne' : 'board.review.leavesCount', { n: left })}</span> : next}</span>
      </p>
      {phase === 'held' && <Button testId="review-undo" variant="outline" onClick={() => { dropDecision(task.id); onUndo?.(); }} className="coarse:h-11">{tr(decision.commits ? 'board.review.stop' : 'board.review.undo')}</Button>}
      {phase === 'sent' && changeable && <Button testId="review-change" variant="ghost" onClick={onChange} className="coarse:h-11">{tr('board.review.change')}</Button>}
    </div>
  );
}

/**
 * THE CARD THAT IS UP TO YOU, enough by itself to decide (KANBAN-REVIEW-DECIDE-01): one small row says whose it is, its
 * name and how long it has waited; then the question whole, every answer with the recommended one first, and the pictures
 * one chooses by. Its own page is for the detail only.
 */
export function ReviewFace({ task, project, title, locale, asked, change, comment, usable, buttons, replying, onReplying, hint, menuOpen, onMenu, onDone, onError, onLanding }: {
  task: BoardTask;
  /** Absent on a project's own board, where every card would say the same name. */
  project: ReactNode;
  title: ReactNode;
  locale: Locale;
  /** What the server says it asks. */
  asked: string;
  /** What the delivery changes, in the words of whoever delivered it. */
  change: string | null;
  /** The comment with the asker's options, when there is one. */
  comment: CardComment | null;
  /** The options that are an answer, and not another name of one of the card's own actions. */
  usable: readonly string[];
  /** `all`; `asked`: only the asker's own options (compact cards); `none`: the titles alone. */
  buttons: 'all' | 'asked' | 'none';
  replying: boolean;
  onReplying: (open: boolean) => void;
  /** The hint of a `/command` typed in the field, which only the session can run. */
  hint: ReactNode;
  menuOpen: boolean;
  onMenu: (at: { x: number; y: number }) => void;
  onDone: () => void;
  onError: (message: string | null) => void;
  onLanding: (ticket: LandingTicket) => void;
}) {
  const tr = useT();
  const decision = useDecision(task.id);
  const face = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  /** The card itself: the keys are its own wherever the focus is inside it. Set before `useAnswerKeys` reads it. */
  const card = useRef<HTMLElement>(null);
  useLayoutEffect(() => { card.current = face.current?.closest<HTMLElement>('[data-task-card]') ?? null; }, []);
  const [viewer, setViewer] = useState<number | null>(null);
  const settled = !!decision && decision.phase !== 'changing';
  const { question, step, steps, back, answers, evidence, consent, cannotUndo, reply, busy } = useCardDecision(task, {
    asked, change, comment, usable, buttons, replying, onReplying, onDone, onError, onLanding, decision,
    height: () => face.current?.offsetHeight,
  });
  const shown = settled || (replying && !reply.beside) ? [] : answers;
  const lostAt = useUnsentAt(task.id, shown);
  const marked = useAnswerKeys(card, {
    id: `${task.id}:${step}:${decision?.phase ?? ''}`,
    recommended: shown[0] && answerLook(shown[0]).filled && !cannotUndo ? 0 : null,
    consent, leaves: true, busy,
    canSend: replying && !!reply.text.trim(),
    onPick: (at) => shown[at]?.onPick(),
    onSend: reply.send,
  });
  // At once, inside the press: on an iPhone a focus given later opens no keyboard. And again after the frame: opened from
  // the menu, the menu gives the focus back to the card as it closes.
  useLayoutEffect(() => {
    if (!replying) return;
    field.current?.focus();
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [replying, step]);
  // Answered from the keyboard: the button is gone, the card keeps the focus and its «Undo» is one Tab away.
  const byKey = useRef(false);
  useLayoutEffect(() => {
    if (settled && byKey.current && document.activeElement === document.body) card.current?.focus();
  }, [settled]);

  const slides = useMemo<AnswerSlide[]>(() => {
    const chosen = answers.filter((a) => a.picture).map((a) => ({ path: a.picture!, answer: a }));
    return chosen.length ? chosen : evidence.map((path) => ({ path }));
  }, [answers, evidence]);
  // With a pointer the menu takes the age's place while the card is under it; with a finger both are always there.
  const age = (
    <WaitAge
      iso={task.openQuestions?.[0]?.createdAt ?? task.reviewAt ?? task.updatedAt} locale={locale}
      className={`shrink-0 text-app-text-secondary group-focus-within:opacity-0 group-hover:opacity-0 coarse:mr-7 coarse:opacity-100! ${menuOpen ? 'opacity-0' : ''}`}
    />
  );
  return (
    <div
      ref={face} data-testid="review-face" data-decision={decision?.phase} style={decision?.height ? { minHeight: decision.height } : undefined}
      onKeyDownCapture={() => { byKey.current = true; }} onPointerDownCapture={() => { byKey.current = false; }}
    >
      <div className="flex items-start gap-2 text-compact leading-4">
        <span className="min-w-0 flex-1 break-words">
          {project && <span data-testid="review-project" className="text-app-text-secondary">{project} · </span>}
          <span data-testid="review-title" className="font-medium text-app-text">{title}</span>
        </span>
        {age}
      </div>
      {/* A press in here answers; anywhere else it opens the card. */}
      <div className="mt-0.5 flex gap-2.5">
        <div className="min-w-0 flex-1">
          {/* With a finger the «…» is 44 px and reaches the first line of the question: the way back, at the end of it, stays clear. */}
          <p data-testid="review-ask" className={`break-words text-body-lg font-medium leading-5 ${steps > 1 && !settled ? 'coarse:pr-9' : ''} ${settled ? 'text-app-text-secondary' : 'text-app-text'}`}>
            {question}
            {steps > 1 && !settled && <>
              {' '}
              {step > 0
                ? <TextButton tone="quiet" data-testid="review-step-back" aria-label={tr('board.review.stepBack')} onClick={(e) => { e.stopPropagation(); back(); }} className="tap-expand text-compact! font-normal! tabular-nums">‹ {tr('questionsDeck.counter', { n: step + 1, total: steps })}</TextButton>
                : <span data-testid="review-step" className="text-compact font-normal tabular-nums text-app-text-secondary">{tr('questionsDeck.counter', { n: 1, total: steps })}</span>}
            </>}
          </p>
          {cannotUndo && !settled && <p data-testid="cannot-undo" className="mt-0.5 text-compact font-medium leading-4 text-amber-700 dark:text-amber-400">{tr('board.review.noUndo')}</p>}
          {settled
            ? <div onClick={(e) => e.stopPropagation()}><Receipt decision={decision} onChange={() => { changeDecision(task.id); reply.again(); }} /></div>
            : shown.length > 0 && (
              <div data-testid="review-answers" className="mt-2" onClick={(e) => e.stopPropagation()}>
                {lostAt >= 0 && <p role="status" data-testid="answer-unsent" className="mb-1 text-compact font-medium leading-4 text-amber-700 dark:text-amber-400">{tr('board.review.confirmUnsent')}</p>}
                <AnswerButtons
                  // Buttons of their own for each question: one used again for the next took the press meant for this one.
                  key={`${step}:${question}`}
                  answers={shown} marked={marked} keys={!replying} enter={consent ? MOD_ENTER : ENTER} busy={busy}
                  onPicture={(at) => setViewer(shown.slice(0, at).filter((a) => a.picture).length)}
                  neutral={cannotUndo} lostAt={lostAt}
                />
              </div>
            )}
        </div>
        {!settled && evidence.length > 0 && !answers.some((a) => a.picture) && (
          <span className="shrink-0" onClick={(e) => e.stopPropagation()}>
            <Thumb path={evidence[0]!} name={task.text} more={evidence.length - 1} className="h-16 w-18! coarse:h-22" onOpen={() => setViewer(0)} />
          </span>
        )}
      </div>
      {!settled && <AgentNow task={task} stopped={usable.length > 0 || !task.openQuestions?.length} />}
      {decision?.phase === 'changing' && !replying && (
        <div className="mt-1.5" onClick={(e) => e.stopPropagation()}>
          <Button testId="review-keep" variant="ghost" onClick={() => dropDecision(task.id)} className="coarse:h-11">{tr('board.review.keep', { said: decision.said })}</Button>
        </div>
      )}
      {replying && !settled && (
        <div className="mt-1.5" onClick={(e) => e.stopPropagation()}>
          {hint}
          <div className="flex items-center gap-1.5">
            <TextField
              inputRef={field} testId="review-reply-field" value={reply.text} disabled={busy} onChange={reply.setText}
              onKeyDown={(e) => {
                // The keys are the field's: the card under it lifts with Space.
                e.stopPropagation();
                if (isComposingKey(e)) return;
                if (e.key === 'Escape') { e.preventDefault(); reply.close(); card.current?.focus(); }
                if (e.key === 'Enter' && reply.text.trim()) { e.preventDefault(); reply.send(); }
              }}
              placeholder={reply.placeholder} className="flex-1 coarse:[&_input]:h-11"
            />
            <Button
              testId="card-reply-send" variant="primary" label={reply.sendLabel} title={reply.sendLabel}
              onClick={busy || !reply.text.trim() ? false : reply.send} className="coarse:h-11 coarse:min-w-11"
            ><Send className="h-3.5 w-3.5" aria-hidden="true" /></Button>
          </div>
        </div>
      )}
      <span data-answer-outside className="absolute right-1.5 top-1.5 coarse:right-0 coarse:top-0" onClick={(e) => e.stopPropagation()}>
        <Button
          buttonRef={more} testId="card-more" variant="ghost" size="sm" hasPopup="menu" expanded={menuOpen} label={tr('board.card.turnActions')} title={tr('board.card.turnActions')}
          onClick={() => { const box = more.current!.getBoundingClientRect(); onMenu({ x: box.right, y: box.bottom }); }}
          className="w-6 px-0! opacity-0 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100 coarse:h-11! coarse:w-11 coarse:pb-2 coarse:opacity-100"
        ><MoreHorizontal className="h-4 w-4" aria-hidden="true" /></Button>
      </span>
      {viewer !== null && slides.length > 0 && !settled && (
        <AnswerViewer
          question={question} slides={slides} start={Math.min(viewer, slides.length - 1)} onClose={() => setViewer(null)}
          answers={slides.some((s) => s.answer) ? [] : answers}
        />
      )}
    </div>
  );
}
