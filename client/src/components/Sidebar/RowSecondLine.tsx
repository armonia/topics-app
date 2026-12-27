import type { AttentionReason } from '../../../../shared/attention';
import { useT } from '../../hooks/useT';
import { wantsPerson, type RowState } from '../../lib/rowState';
import { useAllOpenQuestions } from '../../state/openQuestionsAll';
import { useTopicAttention, type SubjectAttention } from '../../state/attention';
import { TopicSubline } from '../Shared/SessionActivity';

/** «Asks you: …» in the ink of the sign: what the row wants, in place of the last message. */
function AskLine({ reason, detail }: { reason: AttentionReason | null; detail: string | null }) {
  const tr = useT();
  const lead = tr(`rowState.ask.${detail ? reason ?? 'question' : reason === 'plan' || reason === 'permission' ? `${reason}Bare` : 'bare'}`);
  return (
    <span className="truncate-tight text-mini text-app-text-secondary" data-testid="row-ask" title={[lead, detail].filter(Boolean).join(' ')}>
      <span className="row-ask-lead">{lead}</span>{detail && ` ${detail}`}
    </span>
  );
}

/** What went wrong, after its word. */
function FailLine({ detail }: { detail: string | null }) {
  const tr = useT();
  const text = detail || tr('rowState.failed');
  return <span className="truncate-tight text-mini text-app-text-secondary" data-testid="row-fail" title={text}>{text}</span>;
}

/** A terminal's or a chat's own words for the two states that want the person (`wantsPerson`). */
export function WantedLine({ state, attention: a, question }: { state: RowState; attention: Pick<SubjectAttention, 'tier' | 'reason' | 'detail'>; question?: string }) {
  if (state === 'error') return <FailLine detail={a.detail} />;
  return a.tier === 'needs-you' ? <AskLine reason={a.reason} detail={a.detail} /> : <AskLine reason="question" detail={question ?? null} />;
}

/**
 * The second line of a chat's row. The end of the row says the state and since
 * when, so here is only what it does, what it asks, or the last message.
 * `asking`: the chats this row answers for (itself, and those folded under it).
 */
export function RowSecondLine({ topicId, state, asking }: { topicId: string; state: RowState; asking: readonly string[] }) {
  const attention = useTopicAttention(topicId);
  const questions = useAllOpenQuestions();
  const asked = questions.find((q) => asking.includes(q.topicId));
  return wantsPerson(state) ? <WantedLine state={state} attention={attention} question={asked?.question} /> : <TopicSubline topicId={topicId} />;
}
