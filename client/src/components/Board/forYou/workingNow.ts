/** Who is working on a card right now, and what at: the words the chat and the Agents page use (`lib/doing.ts`). */
import { useCallback, useEffect, useRef, useState } from 'react';
import { boardApi, type TaskSessionPeek } from '../../../lib/board';
import { sayCall, sayLine, type Tr } from '../../../lib/doing';
import { startVisibleInterval } from '../../../state/documentVisibility';
import { stripMarkdown } from '../../../lib/stripMarkdown';
import type { LiveUsage } from '../constants';

/** The least time between two reads of one row: the board's live frame comes every four seconds. */
const PEEK_GAP_MS = 3500;

/** How often a turn run on another machine is asked again: nothing here says when it moves. */
const ELSEWHERE_MS = 20_000;

/**
 * The turn as its own session tells it: when it began, the tool running, the last words. Read when the row is drawn and
 * again when the turn or the card says something. A turn run elsewhere sends this window no frame at all, so it is also
 * asked again while its row is drawn and the window is in sight, and at once when it comes back into sight.
 */
export function useTurnPeek(taskId: string, live: LiveUsage | undefined, updatedAt: string, elsewhere: boolean): TaskSessionPeek | null {
  const [peek, setPeek] = useState<TaskSessionPeek | null>(null);
  const readAt = useRef(0);
  // A read that fails says nothing: an old sentence about another machine would be a false one.
  const read = useCallback(() => {
    readAt.current = Date.now();
    void boardApi.sessionPeek(taskId).then(setPeek).catch(() => setPeek(null));
  }, [taskId]);
  useEffect(() => {
    if (Date.now() - readAt.current >= PEEK_GAP_MS) read();
  }, [read, live, updatedAt]);
  const asked = elsewhere && !live;
  useEffect(() => (asked ? startVisibleInterval(read, ELSEWHERE_MS) : undefined), [asked, read]);
  return peek;
}

/** The line the app writes in the chat a card was born from: nobody's work. */
const BORN_NOTICE = /\[Apri la card\]\(\/task\/[^)]*\)\s*$/; // allow-italian: matched against server text

/** The tool running, else the last words of the turn. Empty when nothing says it: the row then says where it runs. */
export function doingNow(tr: Tr, live: LiveUsage | undefined, peek: TaskSessionPeek | null): string {
  if (live?.lastTool) return sayLine(tr, live.lastTool.name, live.lastTool.input);
  if (peek?.tool) return sayCall(tr, peek.tool, undefined);
  const said = peek?.lines.filter((line) => !BORN_NOTICE.test(line)).at(-1) ?? '';
  return stripMarkdown(said).trim();
}
