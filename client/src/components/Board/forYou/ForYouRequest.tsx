import '../../../lib/i18n-board-words';
import '../../../lib/i18n-card-words';
/**
 * ONE REQUEST OF «PER TE»: whose it is, the question as the title, a line or two of context, the picture, and at the
 * foot, always in the same place, the card's own answers (`useCardDecision`, the same the card in Review uses) and the
 * line to write in. The card's technical text stays in its own page.
 */
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { ChevronDown, ChevronRight, Send } from 'lucide-react';
import { deliverySections } from '../../../../../shared/board';
import { useAnswerKeys } from '../../../hooks/useAnswerKeys';
import { useT } from '../../../hooks/useT';
import { getMediaUrl } from '../../../lib/api';
import type { BoardTask, CardComment } from '../../../lib/board';
import { REFLEX_MS } from '../../../lib/answerKeys';
import { isComposingKey } from '../../../lib/isComposingKey';
import type { Locale } from '../../../lib/i18n';
import { isVideoPath } from '../../../lib/mediaKind';
import { ENTER, MOD_ENTER } from '../../../lib/shortcutLabel';
import { stripMarkdown } from '../../../lib/stripMarkdown';
import { HOLD_MS, changeDecision, useDecision, useUnsent, useUnsentAt } from '../../../state/cardDecisions';
import { Button, RowButton, TextButton } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import { AnswerButtons } from '../AnswerButtons';
import { AnswerViewer } from '../AnswerViewer';
import { cardCommentsFromRow, selectCardComments } from '../cardComments';
import { Receipt, WaitAge } from '../ReviewFace';
import { usableQuestionOptions } from '../taskChoices';
import { useCardDecision } from '../useCardDecision';
import type { CardAnswer } from '../AnswerButtons';
import { readRoutedQuestion } from '../cardAsk';
import { asksYesNo } from '../../../lib/asksYesNo';
import { HANDS_KINDS } from '../../../../../shared/person-wait';
import { reviewPlaceOf } from '../../../lib/reviewPlace';
import { numberNeedsEnter, type ForYouGroup } from './forYouModel';
import { askedPictures, askersWords, forYouAsk, forYouPictures, forYouSource, forYouTitle, isAttachedSheet, splitAsk, threadQuestion, titleOfAsk, waitingSince } from './forYouText';
import { useFullCard } from './useFullCard';

/** The number keys of «Per te», wherever in it the focus is. */
export interface ForYouKeys {
  /** The key of the answer at `at`: gives it, or only chooses it where Enter has to confirm. */
  number: (at: number) => void;
  /** Enter on `target`: true when it confirmed the chosen answer. */
  enter: (target: HTMLElement) => boolean;
  /** Escape: true when there was a choice to give up. */
  drop: () => boolean;
}

export interface ForYouRequestProps {
  keys: Ref<ForYouKeys>;
  task: BoardTask;
  /** Absent on a project's own board. */
  project: ReactNode;
  position: number;
  total: number;
  locale: Locale;
  /** One screen at a time: a phone, or a pane too tight for the list beside it. */
  narrow: boolean;
  /** On a phone the title row says where one is and leads back; elsewhere this sheet does. */
  phone: boolean;
  onBack?: () => void;
  onOpenCard: (id: string) => void;
  /** The answer is on its way (held, with its «Undo»): move on. */
  onAnswered: (id: string) => void;
  /** «Later»: nothing is sent, the next one opens and this one goes to the foot of the list. */
  onLater: (id: string) => void;
  /** The group it is read in: a picture to judge («look»), a choice, a thing to do, a piece of news. */
  group: ForYouGroup | null;
  onRefetch: () => void;
}

export function ForYouRequest({ keys, task, project, position, total, locale, narrow, phone, onBack, onOpenCard, onAnswered, onLater, group, onRefetch }: ForYouRequestProps) {
  const tr = useT();
  const root = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewer, setViewer] = useState<number | null>(null);
  const [originalOpen, setOriginalOpen] = useState(false);
  const decision = useDecision(task.id);
  const { full, failed } = useFullCard(task);

  const thread = useMemo(() => (full ? selectCardComments(full.comments) : null), [full]);
  const row = useMemo(() => cardCommentsFromRow(task), [task]);
  const comment: CardComment | null = row?.questionComment ?? thread?.questionComment ?? null;
  const usable = useMemo(() => {
    const pending = threadQuestion(comment);
    return pending ? usableQuestionOptions(task, pending.options, { t: tr }) : [];
  }, [comment, task, tr]);
  const delivery = useMemo(() => {
    const word = full?.comments.slice().reverse().find((c) => c.kind === 'delivery') ?? [row?.latest, row?.agentWord].find((c) => c?.kind === 'delivery');
    return word ? deliverySections(word.content) : null;
  }, [full, row]);

  // Found on the page, not through a ref: the answers that call this are built while drawing. At once, in the press
  // itself, or a phone does not raise its keyboard.
  const toField = useCallback(() => {
    document.querySelector<HTMLInputElement>(`[data-task-id="${task.id}"] [data-answer-field] input`)?.focus();
  }, [task.id]);
  // The question on screen: the title, the row of the list and the buttons all read this one.
  const source = forYouSource(task, comment);
  const said = askersWords(task, source);
  const { question, step, steps, back, answers, evidence, consent, cannotUndo, askClass, reply, say, busy, why } = useCardDecision(task, {
    asked: forYouAsk(task, tr, comment), source, change: null, comment, usable, buttons: 'all', replying: false,
    onReplying: (open) => { if (open) toField(); }, onDone: onRefetch, onError: setError, onLanding: () => {},
    decision, height: () => undefined, holdAll: true,
  });
  const settled = !!decision && decision.phase !== 'changing';
  const reviewing = task.status === 'review';
  const toWrite = () => (reply.text.trim() ? reply.send() : toField());
  const approve = reviewing ? answers.find((a) => a.id === 'approve') : undefined;
  const kind = task.humanAskKind;
  // A QUESTION IS ANSWERED, NOT APPROVED: «Merge the fix?» answered by approving the card would close it and merge
  // nothing. Where somebody asked, the yes goes to them as words; only a delivery with no question is approved.
  const asked = !!(task.humanAsk?.trim() || task.openQuestions?.length || threadQuestion(comment));
  const approves = asked ? undefined : approve;
  const yesWords = (label: string): CardAnswer => ({ id: 'yes', label, testId: approves?.testId, onPick: approves ? approves.onPick : () => say(label, label) });
  const noWords = (label: string): CardAnswer => ({ id: 'no', label, onPick: toWrite });
  // The answers of the question on screen; else the two a yes-or-no takes. Green is only ever the asker's own pick.
  const own = answers.filter((a) => /^\d+$/.test(a.id) || a.id === 'retry' || a.id === 'close');
  // One shape for every answer of a question: its detail under its name, and where one has it they stand one per row.
  const detailed = own.some((a) => a.why);
  const offered = own.map((a) => ({ ...a, recommended: a.id === 'retry' ? false : a.recommended }));
  const choicesNow: CardAnswer[] = kind === 'news'
    // «Read it» asks for nothing back: where the card can be closed it closes it.
    ? [{ id: 'read', label: tr('board.forYou.read'), onPick: approve ? approve.onPick : () => say(tr('board.forYou.read'), tr('board.forYou.read')) }]
    : offered.length ? offered
    : kind === 'open' || (kind && HANDS_KINDS.has(kind)) ? []
    : group === 'look' ? [yesWords(tr('board.forYou.fine')), noWords(tr('board.forYou.notLikeThat'))]
    : asksYesNo(question) || approve ? [yesWords(tr('board.forYou.yes')), noWords(tr('board.forYou.noWhy'))]
    : [];
  const shown: CardAnswer[] = settled ? [] : choicesNow;
  const lostAt = useUnsentAt(task.id, shown);
  // Said beside the answers even when the one chosen is no longer among them: the strip leaves this request to us.
  const lost = useUnsent().some((u) => u.id === task.id);
  // What the yes does: said by the asker, else by the card's own action. «Read it» is no yes: it says something only
  // when it closes the card.
  const closes = approve ? tr(reviewPlaceOf(task)?.lands ? 'board.forYou.yesLands' : 'board.forYou.yesCloses') : null;
  const yesDoes = settled ? null
    : (kind ?? 'choice') === 'choice' && said.yes ? said.yes
    : choicesNow.some((a) => a.id === 'read') ? closes
    : choicesNow.some((a) => a.id === 'yes') ? (approves ? closes : tr('board.forYou.yesResumes'))
    : null;
  // On a question that cannot be taken back no key takes the recommended answer by itself.
  const green = cannotUndo ? -1 : shown.findIndex((a) => a.recommended);
  const marked = useAnswerKeys(root, {
    id: `${task.id}:${step}:${decision?.phase ?? ''}`,
    recommended: green < 0 ? null : green,
    consent, leaves: true, busy, canSend: !!reply.text.trim(),
    onPick: (at) => shown[at]?.onPick(),
    onSend: reply.send,
  });

  // The number keys: they give the answer, or choose it and wait for Enter where it commits the person.
  const needsEnter = numberNeedsEnter(consent, askClass);
  const stepKey = `${step}:${decision?.phase ?? ''}`;
  const [choice, setChoice] = useState<{ key: string; at: number } | null>(null);
  const chosen = choice?.key === stepKey && shown[choice.at] ? choice.at : null;
  // A number pressed as a card appears was meant for the one before it.
  const shownAt = useRef(Infinity);
  useEffect(() => { shownAt.current = performance.now(); }, [stepKey]);
  useImperativeHandle(keys, () => ({
    number: (at) => {
      const answer = shown[at];
      if (!answer || busy || performance.now() - shownAt.current < REFLEX_MS) return;
      if (!needsEnter) { answer.onPick(); return; }
      setChoice({ key: stepKey, at });
      root.current?.querySelector<HTMLElement>(`[data-answer-option="${at}"]`)?.focus();
    },
    enter: (target) => {
      if (chosen === null || busy) return false;
      // Another button keeps its own Enter.
      const button = target.closest('button, a');
      if (button && button.getAttribute('data-answer-option') !== String(chosen)) return false;
      setChoice(null);
      shown[chosen]!.onPick();
      return true;
    },
    drop: () => { if (chosen === null) return false; setChoice(null); return true; },
  }));

  // Told once, the moment the choice is taken: a later «Undo» or «Change» brings the card back without moving again.
  const held = useRef(decision?.phase === 'held');
  useLayoutEffect(() => {
    const now = decision?.phase === 'held';
    if (now && !held.current) onAnswered(task.id);
    held.current = now;
  }, [decision?.phase, task.id, onAnswered]);

  const all = forYouPictures(task);
  const every = all.length ? all : evidence.filter((p) => !isAttachedSheet(p));
  // A CHOICE SHOWS ONLY WHAT WAS ATTACHED TO ITS QUESTION: a card's cover may be about something else. It stays one tap
  // away, with the original words. Where there is something to judge, the pictures are the request.
  const media = group === 'decide' ? askedPictures(task, comment) : every;
  const apart = group === 'decide' ? every.filter((p) => !media.includes(p)) : [];
  const picture = media[0];
  const column = `mx-auto w-full max-w-4xl ${narrow ? 'px-4' : 'px-10'}`;
  const short = step === 0 ? said.short : undefined;
  // With the asker's own sentence as the title the whole question stays under it, in small. Without it, a long ask
  // keeps its question in the title and the rest under it.
  const split = splitAsk(question || task.text);
  // The same words as the row of the list; a later question of the same card has its own.
  const title = step === 0 ? forYouTitle(task, tr, comment) : titleOfAsk(task.text, question || task.text);
  // Under the card's name alone the ask is read whole, as it was written, and never cut.
  const whole = !short && !!question && question !== title && title === task.text;
  const context = short ? null : whole ? question : split.lead ?? (delivery ? stripMarkdown(delivery.change) : null);
  const original = short && question && question !== short ? question : null;
  // A second question the card carries in its thread: read with the original, never confused with the one answered.
  const other = source === 'ask' && threadQuestion(comment) ? stripMarkdown(readRoutedQuestion(threadQuestion(comment)!.question).question) : null;
  const second = other && other !== question ? other : null;

  // «Later» is no answer: it has its own place, the same on every request, however long the answers are.
  const later = !settled && (
    <TextButton tone="quiet" data-testid="review-answer-later" onClick={() => onLater(task.id)} className="flex min-h-7 shrink-0 items-center text-compact! coarse:min-h-11">{tr('board.forYou.later')}</TextButton>
  );
  const choices = shown.length > 0 && (
    <div data-testid="for-you-answers" className="min-w-0 max-w-full">
      <AnswerButtons
        key={`${step}:${question}`} appears
        neutral={cannotUndo} answers={shown} marked={chosen ?? marked} lostAt={lostAt} enter={chosen !== null || !consent ? ENTER : MOD_ENTER} busy={busy} even={detailed}
        onPicture={(at) => setViewer(shown.slice(0, at).filter((a) => a.picture).length)}
      />
    </div>
  );

  const answerBlock = (
    <div data-testid="for-you-answer" className={`flex w-full shrink-0 flex-col pt-2 ${phone ? 'max-h-[50cqh]' : ''} ${narrow ? 'pb-[calc(var(--mobile-band-own-h,0rem)+--spacing(3))]' : 'pb-4'}`}>
        <div className={phone ? 'min-h-0 overflow-y-auto' : ''}>
          <div className={column}>
            {yesDoes && <p data-testid="for-you-yes" className="line-clamp-3 break-words text-compact leading-4 text-app-text-secondary">{yesDoes}</p>}
            {lost && <p role="status" data-testid="answer-unsent" className="mt-1 text-compact font-medium leading-4 text-amber-700 dark:text-amber-400">{tr('board.review.confirmUnsent')}</p>}
            {!settled && why && <p data-testid="review-why" className="text-compact leading-4 text-app-text-secondary">{why}</p>}
            {error && <p role="alert" className="mt-1 text-compact leading-4 text-rose-600 dark:text-rose-400">{error}</p>}
            {/* On a computer «Later» stands at the right end of the first row of answers. */}
            {!settled && (narrow ? choices && <div className="pt-2">{choices}</div> : (
              <div className="flex items-start gap-3 pt-2"><div className="min-w-0 flex-1">{choices}</div>{later}</div>
            ))}
            {chosen !== null && <p role="status" data-testid="for-you-chosen" className="mt-2 text-compact leading-4 text-app-text">{tr('board.forYou.chosen', { answer: shown[chosen]!.label })}</p>}
          </div>
        </div>
        <div className="shrink-0">
          <div className={column}>
            {settled ? <Receipt decision={decision} onChange={() => changeDecision(task.id)} /> : (
              <div data-answer-field className="mt-2 flex min-w-0 items-center gap-1.5">
                <TextField
                  testId="for-you-field" value={reply.text} disabled={busy} onChange={reply.setText}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (isComposingKey(e)) return;
                    if (e.key === 'Escape') { e.preventDefault(); root.current?.focus(); }
                    // Words sent from here are a reply or a send-back, never a yes.
                    if (e.key === 'Enter' && reply.text.trim()) { e.preventDefault(); reply.send(); }
                  }}
                  placeholder={tr(reply.beside ? 'board.review.replyPlaceholder' : 'board.forYou.changePlaceholder')} className="flex-1 [&_input]:h-10 coarse:[&_input]:h-11"
                />
                {reply.text.trim() && (
                  <Button testId="for-you-send" variant="primary" label={reply.sendLabel} title={reply.sendLabel} onClick={busy ? false : reply.send} className="coarse:h-11 coarse:min-w-11">
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                )}
              </div>
            )}
            <div className="mt-2 flex items-center gap-3 text-compact leading-4">
              <span className="min-w-0 flex-1 truncate text-app-text-tertiary">{narrow ? cannotUndo && tr('board.forYou.leaves', { n: String(HOLD_MS / 1000) }) : tr(`board.forYou.${needsEnter ? 'hintConfirm' : 'hint'}${cannotUndo ? 'NoUndo' : ''}`, { n: String(HOLD_MS / 1000) })}</span>
              {narrow && later}
              <TextButton tone="quiet" data-testid="for-you-open-card" onClick={() => onOpenCard(task.id)} className="shrink-0 text-compact! coarse:min-h-11">{tr('board.forYou.open')}</TextButton>
            </div>
          </div>
        </div>
      </div>
  );

  return (
    <div ref={root} data-testid="for-you-request" data-task-id={task.id} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none [container-type:size]">
      {/* On a computer the question stands at the same spot with or without a picture, and the answers follow it. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className={`${column} flex flex-col pb-2 ${narrow ? 'pt-2' : 'pt-5'} ${phone ? 'min-h-0 flex-1' : 'min-h-0 shrink'}`}>
          {onBack && (
            <Button testId="for-you-back" variant="ghost" onClick={onBack} className="-ml-2 mb-1 self-start coarse:h-11">‹ {tr('board.forYou.title')}</Button>
          )}
          {/* With no picture the question rests just above its answers, not at the top of an empty sheet. */}
          <div className="flex items-baseline gap-2 text-compact leading-4 text-app-text-secondary">
            <span className="min-w-0 flex-1 truncate">
              {project}{project ? ' · ' : ''}{tr('board.forYou.waiting')}{' '}
              <WaitAge iso={waitingSince(task)} locale={locale} className="tabular-nums" />
            </span>
            {!phone && position > 0 && <span data-testid="for-you-position" className="shrink-0 tabular-nums">{tr('board.forYou.position', { n: position, total })}</span>}
          </div>
          <h2 data-testid="for-you-ask" className={`mt-2 shrink-0 break-words font-semibold text-app-text ${title.length > 90 ? 'text-headline leading-7' : 'text-display leading-8'}`}>
            {title}
            {steps > 1 && !settled && <span className="ml-2 text-compact font-normal tabular-nums text-app-text-secondary">
              {step > 0
                ? <TextButton tone="quiet" data-testid="review-step-back" onClick={back} className="text-compact!">‹ {tr('questionsDeck.counter', { n: step + 1, total: steps })}</TextButton>
                : tr('questionsDeck.counter', { n: 1, total: steps })}
            </span>}
          </h2>
          {cannotUndo && !settled && <p data-testid="cannot-undo" className="mt-1 shrink-0 text-compact font-medium leading-4 text-amber-700 dark:text-amber-400">{tr('board.review.noUndo')}</p>}
          {context && context !== title && <p data-testid="for-you-context" className={`mt-2 ${whole || !picture ? '' : 'line-clamp-4'} shrink-0 break-words text-body-lg leading-6 text-app-text-body`}>{context}</p>}
          {/* The asker's own words, one tap away: under a title already rewritten they would only say it twice. */}
          {(original || second || apart.length > 0) && (
            <div className="mt-2 flex shrink-0 flex-col items-start">
              <TextButton tone="quiet" data-testid="for-you-original-toggle" aria-expanded={originalOpen} onClick={() => setOriginalOpen((v) => !v)} className="flex items-center gap-1 text-compact! coarse:min-h-11">
                {originalOpen ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}
                {tr('board.forYou.original')}
              </TextButton>
              {originalOpen && (
                <div data-testid="for-you-original" className="mt-1 flex max-h-[30cqh] flex-col gap-2 overflow-y-auto text-compact leading-4 text-app-text-secondary">
                  {original && <p className="break-words">{original}</p>}
                  {second && <p className="break-words">{second}</p>}
                  {apart.map((path) => (isVideoPath(path)
                    ? <video key={path} src={getMediaUrl(path)} preload="metadata" muted playsInline controls className="max-h-40 max-w-full self-start rounded-md" />
                    : <img key={path} data-testid="for-you-apart" src={getMediaUrl(path)} alt="" draggable={false} className="max-h-40 max-w-full self-start rounded-md" />))}
                </div>
              )}
            </div>
          )}
          {!full && !context && !failed && !original && <p className="mt-2 text-compact leading-4 text-app-text-secondary">{tr('common.loading')}</p>}
          {picture && (
            // Whole, never cropped. On a phone all the height left; on a computer as tall as it is, up to what leaves the
            // answers in sight right under it.
            <div className={`mt-4 flex flex-col gap-1 ${phone ? 'min-h-52 flex-1' : 'min-h-40 shrink'}`}>
              <div className={phone ? 'relative min-h-0 flex-1' : 'flex min-h-0 flex-col'}>
                {isVideoPath(picture)
                  ? <video data-testid="for-you-video" src={getMediaUrl(picture)} preload="metadata" muted playsInline controls className={`rounded-lg object-contain object-left-top ${phone ? 'absolute inset-0 h-full w-full' : 'max-h-[52cqh] min-h-0 w-full'}`} />
                  : (
                    <RowButton data-testid="for-you-picture" onClick={() => setViewer(0)} aria-label={tr('board.review.enlarge', { name: task.text })} className={`cursor-zoom-in ${phone ? 'absolute inset-0 block' : 'flex min-h-0 flex-col'}`}>
                      <img src={getMediaUrl(picture)} alt="" draggable={false} className={`rounded-lg object-contain object-left-top ${phone ? 'h-full w-full' : 'max-h-[52cqh] min-h-0 w-full'}`} />
                    </RowButton>
                  )}
              </div>
              {media.length > 1 && (
                <TextButton tone="quiet" data-testid="for-you-more-pictures" onClick={() => setViewer(1)} className="shrink-0 self-start text-compact! coarse:min-h-11">{tr('board.forYou.morePictures', { n: media.length - 1 })}</TextButton>
              )}
            </div>
          )}
        </div>
        {!phone && answerBlock}
      </div>
      {phone && answerBlock}
      {viewer !== null && media.length > 0 && (
        <AnswerViewer
          question={question} slides={shown.some((a) => a.picture) ? shown.filter((a) => a.picture).map((a) => ({ path: a.picture!, answer: a })) : media.map((path) => ({ path }))}
          start={viewer} onClose={() => setViewer(null)} answers={shown.some((a) => a.picture) ? [] : shown}
        />
      )}
    </div>
  );
}
