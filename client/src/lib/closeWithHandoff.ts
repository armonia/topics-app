/**
 * Hand what a chat waits for to another chat, then archive it: two calls that
 * must read as one. A chat is never archived with its waits lost, and a wait
 * never stays with the other chat when this one is still open, unless the
 * outcome says so. Pure sequence: the calls come in as dependencies, the words
 * are the caller's (`CloseChatBridge`).
 */
export interface CloseWithHandoffDeps {
  handoff: (topicId: string, toTopicId: string) => Promise<{ handoffId: string }>;
  undoHandoff: (topicId: string, handoffId: string) => Promise<{ restored: number; missed: number }>;
  /** False when the server refused; the caller's list is already rolled back. */
  archive: (topicId: string, archived: boolean) => Promise<boolean>;
}

/**
 * - `reopen-failed`: the chat is still archived and its waits stay with the
 *   other chat, which goes on following them.
 * - `handoff-left`: the chat is open again, but some of its waits did not come back.
 */
export type UndoOutcome = 'undone' | 'reopen-failed' | 'handoff-left';

export type CloseWithHandoffOutcome =
  | { kind: 'closed'; undo: () => Promise<UndoOutcome> }
  /** Nothing moved, nothing archived. */
  | { kind: 'handoff-failed' }
  /** Still open. `handoffLeft`: the waits could not be taken back from the other chat. */
  | { kind: 'archive-failed'; handoffLeft: boolean };

export async function closeWithHandoff(
  topicId: string,
  toTopicId: string,
  deps: CloseWithHandoffDeps,
): Promise<CloseWithHandoffOutcome> {
  let handoffId: string;
  try {
    ({ handoffId } = await deps.handoff(topicId, toTopicId));
  } catch (err) {
    console.error('Failed to hand off the waits of the chat:', err);
    return { kind: 'handoff-failed' };
  }

  const takeBack = async (): Promise<boolean> => {
    try {
      return (await deps.undoHandoff(topicId, handoffId)).missed === 0;
    } catch (err) {
      console.error('Failed to take back the waits of the chat:', err);
      return false;
    }
  };

  if (!(await deps.archive(topicId, true))) {
    return { kind: 'archive-failed', handoffLeft: !(await takeBack()) };
  }
  return {
    kind: 'closed',
    undo: async () => {
      // Reopen first: an archived chat that took its waits back would follow them unseen.
      if (!(await deps.archive(topicId, false))) return 'reopen-failed';
      return (await takeBack()) ? 'undone' : 'handoff-left';
    },
  };
}
