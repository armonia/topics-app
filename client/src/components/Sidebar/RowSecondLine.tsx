import '../../lib/chatWorkWords';
import type { AttentionReason } from '../../../../shared/attention';
import { useT } from '../../hooks/useT';
import { wantsPerson, type RowState } from '../../lib/rowState';
import { useAllOpenQuestions } from '../../state/openQuestionsAll';
import { useTopicAttention, type SubjectAttention } from '../../state/attention';
import { useWaitWords } from '../../state/chatStandsWaiting';
import { TopicSubline } from '../Shared/SessionActivity';

/** «Asks you: …»: what the row wants, in place of the last message. */
function AskLine({ reason, detail }: { reason: AttentionReason | null; detail: string | null }) {
  const tr = useT();
  const lead = tr(`rowState.ask.${detail ? reason ?? 'question' : reason === 'plan' || reason === 'permission' ? `${reason}Bare` : 'bare'}`);
  return (
    <span className="truncate-tight row-second" data-testid="row-ask" title={[lead, detail].filter(Boolean).join(' ')}>
      <span className="row-ask-lead">{lead}</span>{detail && ` ${detail}`}
    </span>
  );
}

/** «Error: …»: what went wrong, after its word. */
function FailLine({ detail }: { detail: string | null }) {
  const tr = useT();
  const lead = detail ? `${tr('rowState.errorWord')}:` : tr('rowState.failed');
  return (
    <span className="truncate-tight row-second" data-testid="row-fail" title={[lead, detail].filter(Boolean).join(' ')}>
      <span className="row-ask-lead">{lead}</span>{detail && ` ${detail}`}
    </span>
  );
}

/** A terminal's or a chat's own words for the two states that want the person (`wantsPerson`). */
export function WantedLine({ state, attention: a, question }: { state: RowState; attention: Pick<SubjectAttention, 'tier' | 'reason' | 'detail'>; question?: string }) {
  if (state === 'error') return <FailLine detail={a.detail} />;
  return a.tier === 'needs-you' ? <AskLine reason={a.reason} detail={a.detail} /> : <AskLine reason="question" detail={question ?? null} />;
}

/** «Waits for: …», in the words of the line over the field. */
function WaitLine({ topicId, sessionKey }: { topicId: string; sessionKey?: string }) {
  const tr = useT();
  const words = useWaitWords(topicId, sessionKey) ?? tr('chat.now.waits');
  return <span className="truncate-tight row-second" data-testid="row-waits" title={words}>{words}</span>;
}

/**
 * The second line of a chat's row, drawn only where it says something new: what
 * the chat asks, what went wrong, the message nobody has read, what it waits for (`saysMore`). What
 * works is said by its moving mark, and what is quiet by its time.
 * `asking`: the chats this row answers for (itself, and those folded under it).
 */
export function RowSecondLine({ topicId, sessionKey, state, asking, ask }: { topicId: string; sessionKey?: string; state: RowState; asking: readonly string[]; /** What it waits for from the person with no question open (`askOfOwner`). */ ask?: string | null }) {
  const attention = useTopicAttention(topicId);
  const questions = useAllOpenQuestions();
  const asked = questions.find((q) => asking.includes(q.topicId));
  if (state === 'waiting') return <WaitLine topicId={topicId} sessionKey={sessionKey} />;
  return wantsPerson(state) ? <WantedLine state={state} attention={attention} question={asked?.question ?? (ask || undefined)} /> : <span className="row-second flex min-w-0"><TopicSubline topicId={topicId} /></span>;
}
