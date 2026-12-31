/**
 * The two rows of the bell that ask on behalf of an agent (HUBBR-06): a card, and a question pinned in a chat or on a
 * card. The first line is what is asked, the second where it comes from. A question is one line like the others until
 * «Answer» opens its choices under it: five rows on top stay five rows.
 */
import { useState } from 'react';
import { Archive, Check, CreditCard, ExternalLink, Eye, Megaphone, MessageCircle, MessageCircleQuestion, Scale, ShieldAlert, User, type LucideIcon } from 'lucide-react';
import '../../lib/i18n-bell-words';
import { isAgentWorking } from '../../../../shared/board-base';
import { useConfirm } from '../../hooks/useConfirm';
import { useToast } from '../Shared/Toast';
import { useMobile } from '../../hooks/useMobile';
import { useLocale, useT } from '../../hooks/useT';
import { ageText } from '../../../../shared/duration';
import { formatProjectFamilyLabel } from '../../../../shared/project-family';
import { TOPIC_SUBJECT_PREFIX } from '../../../../shared/attention';
import { cardAsk, type BellEntry } from '../../lib/bellGroups';
import { bellText } from '../../lib/bellText';
import { boardApi } from '../../lib/board';
import { useProjectFamilyLabel } from '../../lib/boardProjectsStore';
import { answerOpenQuestion } from '../../lib/openQuestionAnswer';
import { openChatSubject } from '../../lib/openSubject';
import { openTaskInApp } from '../../lib/openTaskLink';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { STATUS_CHIP } from '../../lib/statusVisual';
import { useSharedNow } from '../../state/useSharedNow';
import { PicturesButton } from '../Chat/AskImages';
import { OpenQuestionAnswer } from '../Chat/OpenQuestionAnswer';
import { OpenButton, RowShell, useBellButton } from './BellRows';

type Entry<S extends BellEntry['source']> = Extract<BellEntry, { source: S }>;

/** What the question is about, as its icon; the classes with a word of their own (`bell.class.*`). */
const CLASS_ICON: Readonly<Record<string, LucideIcon>> = { money: CreditCard, people: User, public: Megaphone, irreversible: ShieldAlert, visual: Eye, decision: Scale };

/** «3 h fa»: the age of a row, in the words of `ageText`. */
function ago(ms: number, locale: 'it' | 'en'): string {
  const age = ageText(ms, locale);
  return ms < 60_000 ? age : `${age} ${locale === 'it' ? 'fa' : 'ago'}`;
}

/**
 * Where a row comes from, on one line on every width. On a phone the row unwraps what is `truncate`, which put the mark,
 * the name and the age one under the other: there the name takes the room left beside them.
 */
function useWhereClass(): string {
  const { isMobile } = useMobile();
  return isMobile ? 'flex-1 basis-0 min-w-0 text-left whitespace-nowrap overflow-hidden text-ellipsis' : 'min-w-0 truncate';
}

/** What the question is about, one mark for a card and for a pinned question. */
function ClassChip({ askClass }: { askClass?: string | null }) {
  const tr = useT();
  if (!askClass || !(askClass in CLASS_ICON)) return null;
  return <span className={`flex-shrink-0 px-1.25 rounded-xs font-semibold text-mini leading-4 ${STATUS_CHIP.wait}`} data-testid="bell-reason">{tr(`bell.class.${askClass}`)}</span>;
}

/** A card that waits for the person: its question over its name, or its name over the approval it waits for. */
export function CardRow({ entry, first, onNavigate }: { entry: Entry<'card'>; first: boolean; onNavigate?: () => void }) {
  const tr = useT();
  const locale = useLocale();
  const now = useSharedNow();
  const button = useBellButton('row');
  const whereClass = useWhereClass();
  const c = entry.card;
  const project = useProjectFamilyLabel(c.projectId ?? '', true);
  const ask = cardAsk(c);
  const name = bellText(c.text, tr);
  const title = ask ? bellText(ask, tr) : name;
  const open = () => { onNavigate?.(); openTaskInApp({ taskId: c.id }); };
  const confirm = useConfirm();
  const toast = useToast();
  // The question goes with its card, among the archived ones: said before, because the row alone looks like a note.
  const drop = async () => {
    const running = isAgentWorking(c.dispatchState ?? null);
    if (!c.projectId || !await confirm({
      title: tr('bell.notNeeded.confirm'), confirmLabel: tr('bell.notNeeded.card'), irreversible: running,
      body: <p>{tr('bell.notNeeded.body')}{running && ` ${tr('bell.notNeeded.running')}`}</p>,
    })) return;
    try { await boardApi.archive(c.projectId, c.id); } catch (err) { toast.error(err instanceof Error ? err.message : String(err)); }
  };
  const age = c.reviewAt ? ago(now - Date.parse(c.reviewAt), locale) : null;
  return (
    <RowShell
      attrs={{ 'data-testid': 'bell-row', 'data-source': 'card', 'data-ask-class': c.humanAskClass ?? undefined }}
      icon={CLASS_ICON[c.humanAskClass ?? ''] ?? Scale}
      tint={WARNING_TEXT}
      first={first}
      wrap
      title={title}
      at={null}
      full={[title, ask && name, c.projectId && formatProjectFamilyLabel(project), age].filter(Boolean).join(' · ')}
      verbs={[{ id: 'open', label: tr('bell.open'), icon: ExternalLink, run: open }, !!c.projectId && { id: 'drop', label: tr('bell.notNeeded'), icon: Archive, run: () => void drop() }]}
      second={(
        <>
          <ClassChip askClass={c.humanAskClass} />
          <span className={whereClass} data-testid="bell-card-name">{ask ? name : tr('bell.card.approve')}</span>
          {age && <span className="flex-shrink-0 text-app-text-muted" data-testid="bell-card-age">{'· '}{age}</span>}
        </>
      )}
      actions={<OpenButton onOpen={open} target="task" label={tr(ask ? 'bell.answer' : 'bell.open')} className={button.primary} />}
    />
  );
}

/** A question an agent pinned: answered here as in the chat (its choices and «Other»), once the row is opened. */
export function QuestionRow({ entry, first, onNavigate }: { entry: Entry<'open-question'>; first: boolean; onNavigate?: () => void }) {
  const tr = useT();
  const button = useBellButton('row');
  const whereClass = useWhereClass();
  const { isMobile } = useMobile();
  const [answering, setAnswering] = useState(false);
  const { question, chatName, sessionKey, card } = entry;
  const open = () => (card ? openTaskInApp({ taskId: card.id }) : openChatSubject(`${TOPIC_SUBJECT_PREFIX}${question.topicId}`, chatName));
  const title = bellText(question.question, tr);
  const toast = useToast();
  const answerWith = async (answer: string) => {
    const sent = card ? await boardApi.answer(card.projectId, card.id, [{ id: question.id, answer }]).then(() => true) : await answerOpenQuestion(question, sessionKey, answer);
    if (!sent) throw new Error('not sent');
  };
  return (
    <RowShell
      attrs={{ 'data-testid': 'bell-row', 'data-source': 'open-question', 'data-open-question': question.id }}
      icon={CLASS_ICON[question.class ?? ''] ?? MessageCircleQuestion}
      tint={WARNING_TEXT}
      first={first}
      wrap
      title={title}
      at={Date.parse(question.createdAt)}
      full={title}
      verbs={[
        { id: 'answer', label: tr(answering ? 'bell.answer.close' : 'bell.answer'), icon: MessageCircle, run: () => setAnswering((v) => !v) },
        { id: 'open', label: tr('bell.open'), icon: ExternalLink, run: () => { onNavigate?.(); open(); } },
        // Told to who asked, as an answer: the question closes and the agent knows why.
        { id: 'drop', label: tr('bell.notNeeded'), icon: Check, run: () => { answerWith(tr('bell.notNeeded')).catch(() => toast.error(tr('openQuestion.failed'))); } },
      ]}
      second={(
        <>
          <ClassChip askClass={question.class} />
          <OpenButton
            onOpen={() => { onNavigate?.(); open(); }}
            target={card ? 'task' : 'chat'}
            // The touch area is drawn outside the button: the words are cut by their own box, not by its.
            className={`tap-expand flex min-w-0 hover:text-app-text hover:underline ${isMobile ? 'flex-1 basis-0' : ''}`}
            testId="bell-open-question-chat"
            label={<span className={whereClass}>{tr('openQuestion.inChat', { chat: bellText(chatName, tr) })}</span>}
          />
        </>
      )}
      below={answering}
      aside={answering ? <PicturesButton question={question} /> : undefined}
      actions={answering ? (
        <OpenQuestionAnswer
          question={question}
          pictures={false}
          className="flex"
          onAnswer={answerWith}
        />
      ) : (
        <OpenButton onOpen={() => setAnswering(true)} target="answer" label={tr('bell.answer')} className={button.primary} testId="bell-answer" />
      )}
    />
  );
}
