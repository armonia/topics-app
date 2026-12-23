/**
 * The closed row that holds one run of a finished turn's commands, where it ran
 * (`turnFold.ts` decides what goes in). Same look and same summary line as the
 * board task's fold, so the two read as one language: how many actions, how
 * many failed, which files, how long. It opens onto exactly the rows that were
 * there before.
 */
import type { ReactNode } from 'react';
import type { ToolCall } from '../../types';
import { FlatToolRowsContext } from './turnHeaderContext';
import { TaskWorkAccordion } from './TaskWorkAccordion';

/** No text or reasoning folds: the find bar opens this row for its calls only. */
const NO_TEXTS: readonly string[] = [];

export function TurnWorkRow({ tools, children, messageId }: {
  tools: ToolCall[];
  children: ReactNode;
  /** For the chat find bar: the message the turn belongs to. */
  messageId?: string;
}) {
  return (
    <TaskWorkAccordion tools={tools} testId="turn-work-fold" messageId={messageId} foldedTexts={NO_TEXTS}>
      <FlatToolRowsContext.Provider value={true}>{children}</FlatToolRowsContext.Provider>
    </TaskWorkAccordion>
  );
}
