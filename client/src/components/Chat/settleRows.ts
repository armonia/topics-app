/** The rows of a settled chat: what is one thing for the reader is one item of the list. */
import type { ChatMessage } from '../../types';
import { coalesceToolRuns } from './coalesceToolRun';
import { collapseRewrites } from './rewrittenReport';
import { groupSessionRuns } from './sessionRuns';

export function settleRows(messages: readonly ChatMessage[]): ReturnType<typeof groupSessionRuns> {
  // A report a hook made the agent write again is drawn once (CHAT-REWRITE-01).
  const once = collapseRewrites(messages);
  const runs = coalesceToolRuns(once.messages as ChatMessage[]);
  // Messages with one session, one after the other, are one item too.
  const grouped = groupSessionRuns(runs.items, runs.carrierById);
  if (!once.carrierById.size) return grouped;
  return { items: grouped.items, carrierById: new Map([...grouped.carrierById, ...once.carrierById]) };
}
