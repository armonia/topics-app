import { BellRing, MessageCircleQuestion } from 'lucide-react';
import { useTopics } from '../../contexts/TopicsContext';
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
export function QuestionsChip({ topicIds, ...rest }: QuestionsChipProps) {
  const { open, blocking, chats } = sumQuestions(useQuestionsByChat(), topicIds);
  // The chip reads the topics for their names: a row with no question does not.
  return open + blocking === 0 ? null : <Chip open={open} blocking={blocking} chats={chats} {...rest} />;
}

interface QuestionsChipProps {
  topicIds: readonly string[];
  onFill?: boolean;
  /** Brings a chat in front, its deck in sight. Absent where the row around the chip already does. */
  onOpen?: (topicId: string) => void;
  /** The chat the row is of: the others it speaks for, folded away under it, are named on hover. */
  ownId?: string;
}

type Asked = { open: number; blocking: number; chats: readonly string[]; ownId?: string };

function useWords({ open, blocking, chats, ownId }: Asked): { label: string; hidden: string } {
  const tr = useT();
  const topics = useTopics();
  const count = open + blocking;
  const words = count === 1 ? tr('questionsChip.one') : tr('questionsChip.many', { n: count });
  const stopped = blocking === 0 ? '' : blocking === 1 ? tr('questionsChip.blockingOne') : tr('questionsChip.blockingMany', { n: blocking });
  const names = chats.filter((id) => id !== ownId).map((id) => topics[id]?.name).filter(Boolean).join(', ');
  const hidden = [stopped, names].filter(Boolean).join(' · ');
  return { label: [words, hidden].filter(Boolean).join(' · '), hidden };
}

function Chip({ open, blocking, chats, onFill = false, onOpen, ownId }: Omit<QuestionsChipProps, 'topicIds'> & Asked) {
  const { label, hidden } = useWords({ open, blocking, chats, ownId });
  return (
    <RowCountChip
      icon={blocking > 0 ? QUESTION_GLYPH.blocking : QUESTION_GLYPH.open}
      count={open + blocking}
      label={label}
      tip={hidden}
      ink={blocking > 0 ? STATUS_INK.wait : undefined}
      signal={blocking > 0 ? 'blocking' : 'open'}
      onToggle={onOpen && (() => onOpen(chats[0]))}
      onFill={onFill}
      testId="questions-chip"
    />
  );
}
