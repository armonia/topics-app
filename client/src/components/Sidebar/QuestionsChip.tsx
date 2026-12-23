import { BellRing, MessageCircleQuestion } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { STATUS_INK } from '../../lib/statusVisual';
import { sumQuestions, useQuestionsByChat } from '../../state/chatQuestions';
import { RowCountChip } from './RowCountChip';

/** The deck's own two glyphs: a question that stops the agent, and one that does not. */
export const QUESTION_GLYPH = { blocking: BellRing, open: MessageCircleQuestion } as const;

/**
 * The questions waiting for the person in one chat, or in every chat under a
 * closed container (project, group): the chip that counts sub-agents and cards,
 * drawn before them because it is the only one that waits for the person. The
 * glyph says whether an agent is stopped, by shape and not only by ink: an
 * attention fill takes the ink away. Zero questions draw nothing.
 */
export function QuestionsChip({ topicIds, onFill = false, onOpen, nameOf }: {
  topicIds: readonly string[];
  onFill?: boolean;
  /** Brings a chat in front, its deck in sight. Absent where the row around the chip already does. */
  onOpen?: (topicId: string) => void;
  /** For a sum: the names of the chats that ask, which the closed container hides. */
  nameOf?: (topicId: string) => string | undefined;
}) {
  const tr = useT();
  const { open, blocking, chats } = sumQuestions(useQuestionsByChat(), topicIds);
  const count = open + blocking;
  if (count === 0) return null;
  const words = count === 1 ? tr('questionsChip.one') : tr('questionsChip.many', { n: count });
  const stopped = blocking === 0 ? '' : blocking === 1 ? tr('questionsChip.blockingOne') : tr('questionsChip.blockingMany', { n: blocking });
  const names = nameOf ? chats.map(nameOf).filter(Boolean).join(', ') : '';
  const hidden = [stopped, names].filter(Boolean).join(' · ');
  return (
    <RowCountChip
      icon={blocking > 0 ? QUESTION_GLYPH.blocking : QUESTION_GLYPH.open}
      count={count}
      label={[words, hidden].filter(Boolean).join(' · ')}
      tip={hidden}
      ink={blocking > 0 ? STATUS_INK.wait : undefined}
      signal={blocking > 0 ? 'blocking' : 'open'}
      onToggle={onOpen && (() => onOpen(chats[0]))}
      onFill={onFill}
      testId="questions-chip"
    />
  );
}
