/**
 * The conversation of a version, under the rest of its panel. The bubbles and
 * the composer are the ones of a card's thread (`CommentBubble`, `TaskComposer`):
 * nothing here draws a message of its own. A comment wakes no agent.
 */
import '../../lib/i18n-board-words';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { PlanComment } from '../../../../shared/plan';
import { useT } from '../../hooks/useT';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { useOwnerName } from '../../hooks/useOwnerName';
import { useStagedAttachments } from '../../hooks/useStagedAttachments';
import { req, type TaskComment } from '../../lib/board';
import { restoreCursor, writeCursor } from '../../lib/composerCursor';
import { subscribeReconnect } from '../../lib/wsFrameBus';
import { autoGrow } from './format';
import { CommentBubble } from './TaskComments';
import { TaskComposer } from './TaskThread';
import type { Goal } from './goals';

export type MessageSubscribe = (handler: (msg: unknown) => void) => (() => void) | void;

// What was typed and not sent survives closing the panel, as long as the window does.
const drafts = new Map<string, string>();

const asComment = (c: PlanComment): TaskComment => ({
  id: c.id, taskId: '', author: c.author, content: c.content, media: c.media, createdAt: c.createdAt, kind: 'comment', mentions: [],
});

export function GoalConversation({ goal, hidden, onMessage, children }: {
  goal: Goal;
  /** A card is open over the panel: its composer is the only one. */
  hidden?: boolean;
  onMessage?: MessageSubscribe;
  /** The rest of the panel: it scrolls with the conversation. */
  children: ReactNode;
}) {
  const tr = useT();
  const ownerName = useOwnerName();
  const isMobile = useMediaQuery('(max-width: 767px)');
  const [comments, setComments] = useState<PlanComment[]>([]);
  const [loadFailed, setLoadFailed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [draft, setDraftState] = useState(() => drafts.get(goal.key) ?? '');
  const setDraft = useCallback((next: string | ((prev: string) => string)) => {
    setDraftState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      drafts.set(goal.key, value);
      return value;
    });
  }, [goal.key]);
  const failure = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const files = useStagedAttachments(failure, () => setError(null));

  const load = useCallback(async () => {
    try {
      const res = await req<{ comments?: PlanComment[] }>(`/plan/comments?${new URLSearchParams({ projectId: goal.projectId, title: goal.title })}`);
      setComments(res?.comments ?? []);
      setLoadFailed(null);
    } catch (e) { setLoadFailed(e instanceof Error ? e.message : String(e)); }
  }, [goal.projectId, goal.title]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!onMessage) return;
    const off = onMessage((msg) => {
      const frame = msg as { type?: string; projectId?: string };
      // The title of the frame is as its writer typed it: the read is matched by the server.
      if (frame.type === 'plan:comment' && frame.projectId === goal.projectId) void load();
    });
    const offReconnect = subscribeReconnect(() => { void load(); });
    return () => { offReconnect(); off?.(); };
  }, [onMessage, goal.projectId, load]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const sent = useRef(false);
  useLayoutEffect(() => {
    if (!sent.current || !scrollRef.current) return;
    sent.current = false;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [comments]);

  const commentRef = useRef<HTMLTextAreaElement | null>(null);
  const cursorKey = `board:goal:${goal.key}`;
  const composerAreaRef = useRef<HTMLDivElement>(null);
  const [composerHeight, setComposerHeight] = useState(0);
  useLayoutEffect(() => {
    const el = composerAreaRef.current;
    if (!el) return;
    autoGrow(commentRef.current);
    restoreCursor(cursorKey, commentRef.current);
    const measure = () => setComposerHeight(el.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hidden, cursorKey]);

  const send = async () => {
    const content = draft.trim();
    if ((!content && files.attachments.length === 0) || sending || files.uploading) return;
    setSending(true);
    try {
      await req('/plan/comments', {
        method: 'POST',
        body: JSON.stringify({ projectId: goal.projectId, title: goal.title, content, media: files.attachments.map((a) => a.path) }),
      });
      setDraft('');
      files.setAttachments([]);
      setError(null);
      sent.current = true;
      await load();
    } catch (e) { failure(e); } // what was typed stays
    finally { setSending(false); }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3" style={{ paddingBottom: composerHeight + 12, scrollPaddingBottom: composerHeight }}>
        {children}
        <section aria-label={tr('board.goal.conversation')} data-testid="goal-conversation" className="space-y-2">
          <h3 className="text-compact font-semibold text-app-text">{tr('board.goal.conversation')}</h3>
          {comments.length === 0 && !loadFailed && <p className="text-compact leading-4 text-app-text-muted">{tr('board.goal.conversationEmpty')}</p>}
          {comments.map((c) => <CommentBubble key={c.id} comment={asComment(c)} ownerName={ownerName} />)}
        </section>
      </div>
      {!hidden && (
        <TaskComposer
          agentBusy={false} busy={false} canSendToAgent={false} sendToAgentWord="" isAgentReview={false} shownEffort={null}
          attachments={files.attachments} setAttachments={files.setAttachments} uploading={files.uploading} uploadFiles={files.uploadFiles}
          fileDragOver={files.fileDragOver} setFileDragOver={files.setFileDragOver} fileInputRef={files.fileInputRef}
          commentCursorKey={cursorKey} commentRef={commentRef} composerAreaRef={composerAreaRef}
          saveCommentCursor={() => { const ta = commentRef.current; if (ta) writeCursor(cursorKey, ta.selectionStart, ta.selectionEnd); }}
          composerPlaceholder={tr('board.goal.commentPlaceholder')} composerSendTitle={tr('board.goal.commentSend')}
          draft={draft} setDraft={setDraft} send={send} sending={sending} error={error} setError={setError}
          load={load} loadFailedMessage={loadFailed} stopAgent={async () => {}}
          onOpenTopic={undefined} sessionState="never" sessionTopic={undefined}
          isMobile={isMobile} tr={tr} twoCol={false} workspaceOpen={false}
        />
      )}
    </div>
  );
}
