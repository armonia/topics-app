/**
 * The last row of a chat at rest (CHAT-CLOSE-02): the button that archives it,
 * or the one line that says what it waits for. The verdict is the server's
 * (`useCloseState`), never the text of a message. While a turn is open or the
 * chat has work of its own running the row says nothing but keeps its place, so
 * the end of the turn draws it without moving the transcript. When another chat
 * already follows everything this one waits for, the line offers to hand the
 * waits over and archive. Both clicks go through `topic-archive-requested`,
 * handled by `CloseChatBridge` below.
 */
import { memo, useEffect, useRef } from 'react';
import { useRefMirror } from '../../hooks/useRefMirror';
import { Archive } from 'lucide-react';
import type { CloseHandoffOffer, CloseState, CloseWait } from '../../../../shared/close-state';
import { Button } from '../../ui/primitives/Button';
import { useLocale, useT } from '../../hooks/useT';
import { useToast } from '../Shared/Toast';
import { closeStateApi } from '../../lib/api';
import { closeWithHandoff } from '../../lib/closeWithHandoff';
import { STATUS_ICON } from '../../lib/statusVisual';
import { useCloseState } from '../../state/closeStates';
import { useTopicLoading } from '../../state/signals';

interface ArchiveRequest {
  topicId: string;
  /** Set when the waits of the chat go to this one before the archive. */
  handoffTo?: CloseHandoffOffer;
}

const requestArchive = (detail: ArchiveRequest) =>
  window.dispatchEvent(new CustomEvent<ArchiveRequest>('topic-archive-requested', { detail }));

/** Reasons written on the row; the tooltip has them all. */
const SHOWN_WAITS = 2;

/** One height for every state, so the row does not jump from one to the next: the compact button, or a finger. */
const ROW = 'flex h-6.5 items-center gap-2 text-compact text-app-text-secondary coarse:h-11';
const TOUCH = 'coarse:min-h-11 coarse:min-w-11';

const WaitIcon = STATUS_ICON.pending;

export const CloseChatButton = memo(function CloseChatButton({ topicId, isMobile }: { topicId: string; isMobile: boolean }) {
  const tr = useT();
  const state = useCloseState(topicId);
  const turnOpen = useTopicLoading(topicId);
  // No verdict is a chat the board closes: it never gets a row, so it keeps no place for one.
  if (!state) return null;
  const row = `chat-measure pb-2 ${isMobile ? 'px-2' : 'px-4'}`;
  if (turnOpen || state.phase === 'working') {
    // The background work line, when it is up, already holds the place this row will take.
    return (
      <div data-testid="close-chat-place" aria-hidden="true" className={`${row} peer-data-[work-line]:hidden`}>
        <div className={ROW} />
      </div>
    );
  }
  if (state.phase === 'waiting') {
    return (
      <div data-testid="close-chat-waiting" className={row}>
        <WaitingRow topicId={topicId} state={state} />
      </div>
    );
  }
  if (state.phase === 'undeclared') {
    return (
      <div data-testid="close-chat-undeclared" className={row}>
        <div className={ROW}>
          <span className="min-w-0 truncate" title={tr('chat.closeUndeclared')}>{tr('chat.closeUndeclared')}</span>
          <ArchiveButton topicId={topicId} variant="ghost" />
        </div>
      </div>
    );
  }
  return (
    <div data-testid="close-chat-button" className={row}>
      <div className={ROW}>
        <ArchiveButton topicId={topicId} variant="outline" />
        {/* Why this chat is not archived by itself; the button stays the person's call. */}
        {state.followUp && (
          <span data-testid="close-chat-follow-up" className="min-w-0 truncate" title={tr(`chat.closeFollowUp.${state.followUp}`)}>
            {tr(`chat.closeFollowUp.${state.followUp}`)}
          </span>
        )}
      </div>
    </div>
  );
});

/** `outline` when the work is known to be over, `ghost` when nobody said so: same action, less push. */
function ArchiveButton({ topicId, variant }: { topicId: string; variant: 'outline' | 'ghost' }) {
  const tr = useT();
  return (
    <Button variant={variant} size="compact" icon={Archive} className={TOUCH} onClick={() => requestArchive({ topicId })}>
      {tr('chat.closeChat')}
    </Button>
  );
}

function WaitingRow({ topicId, state }: { topicId: string; state: CloseState }) {
  const tr = useT();
  const locale = useLocale();
  const { waits, handoff } = state;
  const shown = waits.slice(0, SHOWN_WAITS);
  const more = waits.length - shown.length;
  return (
    <div className={ROW}>
      <WaitIcon size={12} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate" title={`${tr('chat.closeWaiting')} ${waits.map((w) => waitText(w, tr, locale)).join(', ')}`}>
        {tr('chat.closeWaiting')}{' '}
        {shown.map((w, i) => (
          <span key={w.key}>
            {i > 0 && ', '}
            <WaitReason wait={w} text={waitText(w, tr, locale)} />
          </span>
        ))}
        {more > 0 && ` ${more === 1 ? tr('chat.closeWaitMoreOne') : tr('chat.closeWaitMore', { n: more })}`}
      </span>
      {handoff && <HandoffButton topicId={topicId} handoff={handoff} />}
    </div>
  );
}

function WaitReason({ wait, text }: { wait: CloseWait; text: string }) {
  if (wait.kind !== 'pr' || !wait.repo || !wait.prNumber) return <>{text}</>;
  return (
    <a href={`https://github.com/${wait.repo}/pull/${wait.prNumber}`} target="_blank" rel="noreferrer" className="text-blue-500 hover:underline">
      {text}
    </a>
  );
}

function HandoffButton({ topicId, handoff }: { topicId: string; handoff: CloseHandoffOffer }) {
  const tr = useT();
  // Only the name gives up room: what the click does stays readable on a phone.
  const [before, after] = tr('chat.closeHandoff', { name: '\n' }).split('\n');
  return (
    <Button
      variant="outline"
      size="compact"
      icon={Archive}
      testId="close-chat-handoff"
      className={`max-w-[65%] ${TOUCH}`}
      title={tr('chat.closeHandoff', { name: handoff.name })}
      onClick={() => requestArchive({ topicId, handoffTo: handoff })}
    >
      <span className="flex min-w-0 whitespace-pre">
        {before}
        <span className="min-w-0 truncate">{handoff.name}</span>
        {after}
      </span>
    </Button>
  );
}

/** One reason in the person's words; the server leaves the label empty when the kind says it all. */
function waitText(wait: CloseWait, tr: ReturnType<typeof useT>, locale: string): string {
  switch (wait.kind) {
    case 'pr':
      return wait.prNumber ? `PR #${wait.prNumber}` : wait.label || 'PR';
    case 'time':
      return wait.at ? waitTime(wait.at, locale) : wait.label || tr('chat.closeWait.time');
    case 'question':
      return tr('chat.closeWait.question');
    case 'goal':
      return wait.label ? tr('chat.closeWait.goalNamed', { label: wait.label }) : tr('chat.closeWait.goal');
    default:
      return wait.label || tr(`chat.closeWait.${wait.kind}`);
  }
}

/** Hour and minute today, with the day otherwise, as the resume picker writes them. */
function waitTime(iso: string, locale: string): string {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
    : d.toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}

/**
 * Handles `topic-archive-requested`. It lives inside `<ToastProvider>` (App
 * renders the provider, so a hook in App would get the no-op toast): the
 * context menu's archive, then an Undo toast. With `handoffTo` the waits move
 * first, and the Undo brings back both.
 */
export function CloseChatBridge({ archiveTopic, topics }: {
  archiveTopic: (topicId: string, archive: boolean) => Promise<boolean>;
  topics: Record<string, { isGlobalOrchestrator?: boolean } | undefined>;
}) {
  const tr = useT();
  const toast = useToast();
  const topicsRef = useRefMirror(topics);
  // A second click while the first hand-off is on its way would be refused, and say so for nothing.
  const handingOff = useRef(new Set<string>());
  useEffect(() => {
    // The archive also closed the tab, and a loose chat has its sidebar row only while its tab is open.
    const reopen = async (id: string) => {
      const ok = await archiveTopic(id, false);
      if (ok) window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: id, mode: 'permanent' } }));
      return ok;
    };
    const archiveWithHandoff = async (id: string, to: CloseHandoffOffer) => {
      if (handingOff.current.has(id)) return;
      handingOff.current.add(id);
      const outcome = await closeWithHandoff(id, to.topicId, {
        handoff: closeStateApi.handoff,
        undoHandoff: closeStateApi.undoHandoff,
        archive: (topicId, archived) => (archived ? archiveTopic(topicId, true) : reopen(topicId)),
      }).finally(() => handingOff.current.delete(id));
      const name = to.name;
      if (outcome.kind === 'handoff-failed') return toast.error(tr('chat.closeHandoffFailed', { name }));
      if (outcome.kind === 'archive-failed') {
        return toast.error(outcome.handoffLeft ? tr('chat.closeArchiveFailedLeft', { name }) : tr('chat.closeArchiveFailed'));
      }
      toast.success(tr('chat.closeHandoffDone', { name }), 8000, {
        label: tr('sidebar.undoPending'),
        onClick: () => {
          void outcome.undo().then((undone) => {
            if (undone === 'reopen-failed') toast.error(tr('chat.closeUndoFailed', { name }));
            if (undone === 'handoff-left') toast.error(tr('chat.closeUndoLeft', { name }));
          });
        },
      });
    };
    const onRequested = (e: Event) => {
      const { topicId: id, handoffTo } = (e as CustomEvent<Partial<ArchiveRequest> | undefined>).detail ?? {};
      const t = id ? topicsRef.current[id] : undefined;
      if (!id || !t || t.isGlobalOrchestrator) return;
      if (handoffTo) {
        void archiveWithHandoff(id, handoffTo);
        return;
      }
      void archiveTopic(id, true).then((ok) => {
        if (ok) toast.info(tr('chat.closeChatDone'), 8000, { label: tr('sidebar.undoPending'), onClick: () => { void reopen(id); } });
      });
    };
    window.addEventListener('topic-archive-requested', onRequested);
    return () => window.removeEventListener('topic-archive-requested', onRequested);
  }, [archiveTopic, toast, tr, topicsRef]);
  return null;
}
