/**
 * The closed row that holds one run of a finished turn's commands, where it ran
 * (`turnFold.ts` decides what goes in). Same look and same summary line as the
 * board task's fold, so the two read as one language: how many actions, how
 * many failed, which files, how long. It opens onto exactly the rows that were
 * there before.
 *
 * A turn can have many rows, and only one head (CHAT-USAB-01): agent, model,
 * duration and outcome of the WHOLE turn are said by the first row alone; the
 * others say their own commands, or the same eight minutes read nine times.
 */
import { useContext, type ReactNode } from 'react';
import type { ToolCall } from '../../types';
import { FlatToolRowsContext, TurnHeaderContext } from './turnHeaderContext';
import { TaskWorkAccordion } from './TaskWorkAccordion';

/** No text or reasoning folds: the find bar opens this row for its calls only. */
const NO_TEXTS: readonly string[] = [];

export function TurnWorkRow({ tools, children, messageId, head }: {
  tools: ToolCall[];
  /** The first row of the turn, the one that carries its head. */
  head: boolean;
  children: ReactNode;
  /** For the chat find bar: the message the turn belongs to. */
  messageId?: string;
}) {
  const turn = useContext(TurnHeaderContext);
  return (
    <TurnHeaderContext.Provider value={head ? turn : null}>
      <TaskWorkAccordion tools={tools} testId="turn-work-fold" messageId={messageId} foldedTexts={NO_TEXTS}>
        <FlatToolRowsContext.Provider value={true}>{children}</FlatToolRowsContext.Provider>
      </TaskWorkAccordion>
    </TurnHeaderContext.Provider>
  );
}
