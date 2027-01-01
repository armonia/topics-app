import '../../lib/i18n-board-words';
/**
 * WHAT A CARD THAT ASKS OFFERS, and what each answer does. The face only draws it.
 *
 * Every answer goes through `decide` (`state/cardDecisions.ts`): the card keeps its place, and what cannot be undone
 * leaves after a pause. An answer is a send-back that carries the person's words (`comment` of the review route, never
 * `note`, which that route reads for an approval only): the same session goes on from there.
 */
import '../../lib/i18n-board-words';
import { useCallback, useMemo } from 'react';
import { useReplyDraft } from '../../hooks/useReplyDraft';
import { useT } from '../../hooks/useT';
import { useTextDraft } from '../../hooks/useTextDraft';
import { boardApi, type BoardTask, type CardComment, type LandingTicket, isUnfinishedReview } from '../../lib/board';
import { peekReplyDraft, setReplyDraft } from '../../lib/replyDrafts';
import { reviewPlaceOf } from '../../lib/reviewPlace';
import { approvalOnFace } from '../../lib/asksYesNo';
import { stripMarkdown } from '../../lib/stripMarkdown';
import { decide, dropDecision, type CardDecision } from '../../state/cardDecisions';
import { answersNoResume, answersText } from '../../../../shared/board';
import { isDeliverySheetPath, isPreviewablePath } from '../../../../shared/media-kind';
import { isAgentWorking } from '../../../../shared/board-base';
import type { OpenQuestion } from '../../../../shared/open-questions';
import type { CardAnswer } from './AnswerButtons';
import { readAsk, readHumanAsk, readOpenQuestions, readRoutedQuestion, threadSpeaks, type AskOption, sendBackWhy } from './cardAsk';
import { choiceOfOption, reviewDecisions, usableQuestionOptions, type TaskChoice } from './taskChoices';
import { taskActionErrorMessage } from './taskActionError';
import { taskActionWord } from './taskActionWords';
import { useTaskChoiceRunner } from './useTaskChoiceRunner';
import '../../lib/i18n-card-words';

interface Around {
  asked: string;
  change: string | null;
  comment: CardComment | null;
  usable: readonly string[];
  buttons: 'all' | 'asked' | 'none';
  replying: boolean;
  onReplying: (open: boolean) => void;
  onDone: () => void;
  onError: (message: string | null) => void;
  onLanding: (ticket: LandingTicket) => void;
  decision: CardDecision | undefined;
  /** The card's height now: the receipt keeps it. */
  height: () => number | undefined;
  /** Every choice waits its pause, with «Undo»: where an answer moves on to the next card, that pause is the way back. */
  holdAll?: boolean;
  /** Which question is on screen, where the caller already chose it: the answers are that one's (`forYouSource`). */
  source?: 'ask' | 'thread' | 'open';
}

const NOTHING_ASKED: readonly OpenQuestion[] = [];

/** The places that only ask for a yes on finished work: what it changes says more than the sentence of the place. */
const PLAIN_APPROVAL = new Set(['approve', 'look', 'asks_to_look', 'no_reviewer', 'reserved', 'review_yours'].map((c) => `board.review.ask.${c}`));

/** The answers given so far to a card with more questions, kept with the first question they belong to. */
function readGiven(raw: string, first: string): string[] {
  try {
    const kept = JSON.parse(raw) as { first?: unknown; given?: unknown };
    return kept.first === first && Array.isArray(kept.given) ? kept.given.filter((g): g is string => typeof g === 'string') : [];
  } catch { return []; }
}

export function useCardDecision(task: BoardTask, around: Around) {
  const { asked, change, comment, usable, buttons, replying, onReplying, onDone, onError, onLanding, decision, height, holdAll = false, source } = around;
  const tr = useT();
  const place = reviewPlaceOf(task);
  const reason = place?.section === 'you' ? place.reason : null;
  const spent = reason?.key === 'board.review.ask.spent';
  // Who is stopped goes first: a question in the thread holds its agent, the ones of the card do not.
  // The answers sent with the delivery, only under the very question they were sent with.
  const declaredHere = source ? source === 'ask' : task.status === 'review' && reason?.vars.question?.trim() === task.humanAsk?.trim();
  const offered = !spent && declaredHere && task.humanAsk && task.humanAskOptions?.length ? task.humanAskOptions : undefined;
  const offeredUsable = useMemo(() => (offered ? usableQuestionOptions(task, offered, { t: tr }) : []), [offered, task, tr]);
  // On the card, where nobody chose: a report of the thread never answers for the question that waits.
  const covered = !source && !!(task.humanAsk?.trim() || task.openQuestions?.length) && !threadSpeaks(task, comment);
  const fromThread = !offered && !!comment && usable.length > 0 && !spent && !covered && (!source || source === 'thread');
  const open = offered || fromThread || spent || (source && source !== 'open') ? NOTHING_ASKED : task.openQuestions ?? NOTHING_ASKED;
  // A card drawn this way outside Review is there because it asks.
  const openQuestion = !!reason?.vars.question || open.length > 0 || task.status !== 'review';
  const steps = useMemo(
    () => (offered ? readHumanAsk(stripMarkdown(task.humanAsk!), offered, task.humanAskClass) : fromThread ? readAsk(comment!, task.humanAskClass) : readOpenQuestions(open)),
    [offered, fromThread, comment, open, task.humanAsk, task.humanAskClass],
  );

  // ── The step on screen ──
  const first = steps[0]?.question ?? '';
  const [raw, setRaw, clearRaw] = useTextDraft(`card-steps:${task.id}`);
  const given = useMemo(() => (steps.length > 1 ? readGiven(raw, first).slice(0, steps.length - 1) : []), [raw, first, steps.length]);
  const step = given.length;
  const now = steps[step];
  // Only what the question declares: nothing is guessed from its words.
  const cannotUndo = (now?.askClass ?? task.humanAskClass) === 'irreversible';
  // The answers leave together with the last one: it commits the person if any of them does.
  const commits = !!now && (now.consent || (step === steps.length - 1 && steps.some((s) => s.consent)));
  const keepGiven = (next: string[]) => setRaw(next.length ? JSON.stringify({ first, given: next }) : '');
  // A draft for each question: what is written under the first is not found under the second.
  const draftOf = (i: number) => (i > 0 ? `${task.id}:${i}` : task.id);
  const [text, setText] = useReplyDraft(draftOf(step));

  const failed = useCallback((e: unknown, action: Parameters<typeof taskActionWord>[0]) =>
    onError(taskActionErrorMessage(e, tr, tr('board.card.actionFailed', { action: taskActionWord(action, tr).label }))), [onError, tr]);
  const { run } = useTaskChoiceRunner(task, { onDone, onError: (m) => onError(taskActionErrorMessage(m, tr)), onLanding });

  const changing = decision?.phase === 'changing';
  // Options read off the thread under a place that quotes nobody («do you approve?») go with their own question.
  const question = step > 0 || open.length > 0 || (fromThread && !reason?.vars.question) ? now!.question
    : steps.length > 0 || openQuestion || !change || !reason || !PLAIN_APPROVAL.has(reason.key) ? readRoutedQuestion(asked).question
    : stripMarkdown(change);

  /** The question on screen when a button is pressed: a send held for «Undo» still names that one. */
  const answerTo = fromThread ? comment!.id : undefined;

  /** The words of an answer to the agent. Once one has left, another is a correction, and says both. */
  const send = async (words: string, each: readonly string[]): Promise<boolean> => {
    onError(null);
    try {
      if (steps.length > 0 && open.length > 0) await boardApi.answer(task.projectId, task.id, open.map((q, i) => ({ id: q.id, answer: each[i]!, ...(changing ? { change: true } : {}) })));
      else if (changing) await boardApi.comment(task.projectId, task.id, tr('board.review.changed', { from: decision.words ?? decision.said, to: words }));
      else if (task.status !== 'review') {
        const saved = await boardApi.comment(task.projectId, task.id, words, { answerTo });
        if (saved.stale) { onError(taskActionErrorMessage({ code: `question_${saved.stale}` }, tr)); return false; }
      } else await boardApi.review(task.projectId, task.id, 'reject', words, { answerTo });
      clearRaw();
      onDone();
      return true;
    } catch (e) { failed(e, 'send-back'); return false; }
  };
  const answer = (words: string, said: string, consent: boolean) => {
    if (step < steps.length - 1) { keepGiven([...given, words]); onReplying(false); return; }
    const each = [...given, words];
    const whole = steps.length > 1 ? answersText(steps.map((s, i) => ({ question: s.question, answer: each[i]! }))) : words;
    onReplying(false);
    // The correction to an answer already given leaves at once: that one could be changed, so this one can too.
    if (changing) dropDecision(task.id);
    decide({
      task, question, hold: holdAll || consent, commits: consent || cannotUndo, changeable: !consent, height: height(), words: whole, next: tr(fromThread && answersNoResume(comment!.content, whole) ? 'board.review.answerRecorded' : open.length > 0 && isAgentWorking(task.dispatchState) ? 'board.review.agentReads' : 'board.review.agentResumes'),
      said: steps.length > 1 ? tr('board.review.allAnswered', { n: steps.length }) : said,
      send: async () => {
        const ok = await send(whole, each);
        // What was typed is dropped only once it has arrived; words typed and not sent stay.
        if (ok) each.forEach((sent, i) => { if (peekReplyDraft(draftOf(i)).trim() === sent) setReplyDraft(draftOf(i), ''); });
        return ok;
      },
    });
  };
  /** One of the card's own actions. `hold`: it cannot be undone. */
  const act = (choice: TaskChoice, said: string, next: string, hold: boolean, option?: string) => {
    onReplying(false);
    onError(null);
    decide({ task, question, said, next, hold: holdAll || hold, commits: hold || cannotUndo, changeable: false, height: height(), send: () => run(choice, option && answerTo ? { answerTo, said: option } : undefined) });
  };

  const decisions = reviewDecisions(task, tr);
  const goesIn = tr(place?.lands ? 'board.review.goesIn' : 'board.review.closed');
  const free = (label: string, id = 'other'): CardAnswer => ({
    id, label, testId: id === 'other' ? 'review-answer-other' : 'review-correct', quiet: id === 'other', open: replying, onPick: () => onReplying(!replying),
  });
  // Options written as words (in the thread or with the delivery), and the ones of them that leave as words.
  const written = fromThread || !!offered;
  const passes = offered ? offeredUsable : usable;
  const answers = ((): CardAnswer[] => {
    if (buttons === 'none' || (buttons === 'asked' && !now)) return [];
    if (now) {
      const option = (o: AskOption, i: number): CardAnswer | null => {
        // Another name of one of the card's own actions does what that action does; as words it would do the opposite.
        const own = passes.includes(o.words) || step > 0 || !written ? null : choiceOfOption(task, o.words, tr);
        if (!own && written && step === 0 && !passes.includes(o.words)) return null;
        return {
          id: String(i), label: o.label, why: o.why, picture: o.picture, recommended: o.recommended,
          onPick: () => (own ? act(own, o.label, goesIn, true, o.words) : answer(o.words, o.label, commits)),
        };
      };
      return [...now.options.map(option).filter((a) => a !== null), free(tr('board.review.other'))];
    }
    if (spent) {
      return [
        { id: 'retry', label: tr('board.review.retry'), recommended: true, onPick: () => act({ id: 'requeue', tone: 'primary', ...taskActionWord('requeue', tr) }, tr('board.review.retry'), tr('board.review.retryNext'), false) },
        { id: 'close', label: tr('board.review.close'), onPick: () => act({ id: 'drop', tone: 'danger', ...taskActionWord('drop', tr) }, tr('board.review.close'), tr('board.review.closeNext'), true) },
        free(tr('board.review.other')),
      ];
    }
    // GREEN IS THE ASKER'S OWN PICK: a question that came without answers has none, so neither button of it is filled.
    // And «Approve» is not there at all when asked what, which or «this or that»: a yes would say nothing.
    const approves = !!decisions.approve && approvalOnFace(openQuestion, question);
    const back = { ...free(tr(openQuestion ? 'board.review.reply' : 'board.review.sendBack'), 'correct'), recommended: !openQuestion && decisions.correctFirst };
    if (!approves || !decisions.approve || task.status !== 'review') return [back];
    const approve: CardAnswer = {
      id: 'approve', label: decisions.approve.label, title: decisions.approve.title, testId: 'task-choice-accept', recommended: !openQuestion && !decisions.correctFirst,
      onPick: () => act(decisions.approve!, tr('board.review.approved'), goesIn, true),
    };
    return decisions.correctFirst ? [back, approve] : [approve, back];
  })();

  const sentBack = now ? null : sendBackWhy({ asked: openQuestion, spent, correctFirst: decisions.correctFirst, unfinished: isUnfinishedReview(task) });
  /** Is there a yes here that a plain Enter must not give? Words being written are an answer or a send-back, never a yes. */
  const consent = now ? commits : !spent && !replying;
  const evidence = useMemo(() => {
    if (now?.pictures.length) return now.pictures;
    // A question with its own answers is about something else, unless it asks to look.
    if (steps.length > 0 && !offered && task.humanAskClass !== 'visual') return [];
    const own = [task.previewImage, ...(task.previewImages ?? [])].filter((p): p is string => !!p && isPreviewablePath(p) && !isDeliverySheetPath(p));
    return [...new Set(own)];
  }, [now, steps.length, offered, task.humanAskClass, task.previewImage, task.previewImages]);

  const answering = steps.length > 0 || openQuestion || spent;
  // The send button names the whole gesture its words go with, as the menu calls it.
  const replyName = answering ? tr('board.review.reply') : decisions.others.find((c) => c.id === 'send-back')?.label ?? tr('board.review.sendBack');
  return {
    question, step, steps: steps.length, consent, cannotUndo, evidence,
    askClass: now?.askClass ?? task.humanAskClass ?? null,
    /** Words given as the answer, from a button the caller draws itself. */
    say: (words: string, said: string) => answer(words, said, commits),
    /** Why sending back comes before approving: said on the card, or «Approve anyway» is a riddle. */
    why: sentBack ? tr(sentBack === 'unfinished' ? 'board.review.why.unfinished' : 'board.review.why.checksRed') : null,
    // What has been sent as a send-back can only be said again in other words.
    answers: changing && !now ? [] : answers,
    busy: decision?.phase === 'sending',
    back: () => { keepGiven(given.slice(0, -1)); onReplying(false); },
    reply: {
      text, setText,
      /** The field of a free answer stands under the options; the one of a send-back takes the buttons' place. */
      beside: answering,
      placeholder: tr(answering ? 'board.review.replyPlaceholder' : 'board.card.commentPlaceholder'),
      sendLabel: replyName,
      send: () => { const words = text.trim(); if (words) answer(words, words, commits); },
      close: () => {
        onReplying(false);
        if (!changing) return;
        // The words «Change» put back were sent already: they are no draft.
        if (text.trim() === decision.words) setText('');
        dropDecision(task.id);
      },
      /** «Change» on words written by hand: they are back in the field, to be said better. */
      again: () => { if (steps.length > 0 || !decision?.words) return; setText(decision.words); onReplying(true); },
    },
  };
}
