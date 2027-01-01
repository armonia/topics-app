/**
 * THE WORK OF A CHAT, OPENED (CHAT-WORK-01): a panel on its right, or a sheet on
 * the phone. It opens by hand only, from the panel over
 * the field (`ChatStatusPanel`): work that starts or ends never moves the text.
 */
import '../../lib/chatWorkWords';
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { Activity, ChevronDown, Clock, Square, X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { aboveChatRow } from '../../lib/selectionStyles';
import { WORK_PANEL_WIDTH, type WorkLayout } from '../../lib/chatWorkLayout';
import type { PanelShare } from '../../lib/chatColumn';
import { askedFor, joinColumn } from '../../lib/chatColumnLive';
import type { ChatWait } from '../../state/chatWaits';
import { useSharedNow } from '../../state/useSharedNow';
import { formatElapsedCompact, formatRunningFor } from '../../state/workLongevity';
import { Button } from '../../ui/primitives/Button';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { Dialog } from '../Shared/Dialog';

const TOUCH = 'coarse:min-h-11 coarse:min-w-11';

/** A mail and a fact of this machine have rows of their own in the panel, with their way out. */
const OWN_BANNER = new Set(['mail', 'local']);

export function WaitRows({ waits, silentMs, onStop }: { waits: readonly ChatWait[]; silentMs: number; /** Set when some of it is the engine's own: it can only be stopped together. */ onStop?: () => void }) {
  const tr = useT();
  const now = useSharedNow();
  const rows = waits.filter((w) => !OWN_BANNER.has(w.kind));
  if (!rows.length) return null;
  return (
    <section data-testid="chat-work-waits">
      <h3 className="flex items-center gap-1.5 px-2.5 pb-1 text-mini text-app-text-secondary">
        <Clock size={12} aria-hidden="true" />{tr('chat.work.background')} <span className="text-app-text">{rows.length}</span>
        {silentMs > 0 && <span data-testid="chat-work-stale" className="ml-auto tabular-nums text-app-text-secondary">{tr('chat.background.stale', { t: formatElapsedCompact(silentMs) })}</span>}
        {onStop && <Button variant="ghost" size="compact" icon={Square} testId="chat-work-stop" title={tr('chat.send.stopBackground')} onClick={onStop} className={`${silentMs > 0 ? '' : 'ml-auto'} ${TOUCH}`}>{tr('chat.work.stopAll')}</Button>}
      </h3>
      {rows.map((w) => (
        <div key={w.key} data-testid="chat-work-wait" data-type={w.kind} className="flex min-w-0 items-center gap-1.5 px-2.5 py-1 text-mini">
          <span data-loader-state="pending" className="flex shrink-0"><SparkLoader size={12} state="pending" /></span>
          <span title={w.label} className="min-w-0 flex-1 truncate text-app-text">
            {w.kind === 'monitor' && <Activity className="mr-1 inline h-3 w-3 align-[-1px] text-app-text-secondary" role="img" aria-label={tr('chat.background.monitor')} />}
            {w.label}{w.count > 1 && <span className="text-app-text-muted"> ×{w.count}</span>}
          </span>
          {w.since !== undefined && <span data-testid="chat-work-wait-time" className="shrink-0 tabular-nums text-app-text-secondary">{formatRunningFor(Math.max(0, now - w.since))}</span>}
        </div>
      ))}
    </section>
  );
}

/** The room the panel has in its column, out of what the chat's right side is shared in (`chatColumn`). */
function usePanelShare(frame: HTMLElement | null, topicId: string): (PanelShare & { drop: number }) | undefined {
  const [share, setShare] = useState<PanelShare & { drop: number }>();
  useLayoutEffect(() => {
    const chat = frame?.parentElement;
    if (!frame || !chat) return;
    let from = 0;
    let holds = Infinity;
    const ask = () => {
      const [f, c] = [frame.getBoundingClientRect(), chat.getBoundingClientRect()];
      const [head, body] = [frame.querySelector('header'), frame.querySelector('.work-flat')];
      // Folded it holds nothing that can be measured: what it held still counts.
      if (body?.clientHeight) holds = (head?.offsetHeight ?? 0) + body.scrollHeight + 2;
      from = f.top - c.top;
      return { box: { left: f.left - c.left, right: f.right - c.left, top: from, bottom: f.bottom - c.top }, height: holds };
    };
    const column = joinColumn(chat, topicId, 'panel', ask, (next) => setShare(next && { ...next, drop: Math.round(next.top - from) }));
    const sizes = new ResizeObserver(column.read);
    sizes.observe(frame);
    return () => { sizes.disconnect(); column.leave(); };
  }, [frame, topicId]);
  return share;
}

/**
 * Same content in three frames: beside the text of a wide chat, over the right of
 * a narrow one (nothing behind it is blurred or blocked), a sheet on the phone. As tall as what it holds, up to the room
 * its column leaves: it covers what lies still in the chat, never a question that waits or a window opened there. With no
 * room for both, it or the window keeps its head only, and a click brings it back.
 */
export function ChatWorkSurface({ topicId, layout, foot, onClose, children }: { topicId: string; layout: WorkLayout; /** The height of the field's block, which a panel over the chat leaves free. */ foot: number; onClose: () => void; children: ReactNode }) {
  const tr = useT();
  // What is opened from the sheet still belongs to this chat (`lib/openLink`).
  const body = <div data-chat-topic-id={topicId} className="work-flat min-h-0 flex-1 overflow-y-auto overscroll-contain py-2">{children}</div>;
  const over = layout.mode === 'over';
  const [frame, setFrame] = useState<HTMLElement | null>(null);
  const { hand } = layout;
  useLayoutEffect(() => { if (hand) askedFor('panel', topicId, 'opened'); }, [hand, topicId]);
  const share = usePanelShare(frame, topicId);
  const folded = share?.folded;
  // Opened with the mouse the focus never entered it: Escape is heard on the whole window. A field being written in keeps its own.
  useEffect(() => {
    if (!over) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || (e.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [over, onClose]);
  if (layout.mode === 'sheet') return <Dialog sheet title={tr('chat.work.title')} onClose={onClose} testId="chat-work-sheet">{body}</Dialog>;
  return (
    <div ref={setFrame} data-work-over={over || undefined}
      style={{ width: WORK_PANEL_WIDTH, right: layout.right, ...(over ? { bottom: aboveChatRow(foot + 4) } : null) }}
      className={`pointer-events-none absolute z-20 max-w-[calc(100%-1rem)] ${over ? 'top-11' : 'bottom-3 top-3'}`}>
    <aside data-testid="chat-work-panel" data-over={over || undefined} data-folded={folded || undefined} aria-label={tr('chat.work.title')}
      style={share ? { marginTop: share.drop, maxHeight: Math.floor(share.bottom - share.top) } : { maxHeight: '100%' }}
      className={`pointer-events-auto flex flex-col rounded-xl border bg-surface ${share?.gone ? 'invisible' : ''} ${over ? 'border-app-border shadow-lg' : 'border-app-border/60'}`}>
      <header className="relative flex items-center justify-between pl-2.5 pr-1 pt-1 text-mini text-app-text-secondary">
        <span className="min-w-0 flex-1 truncate">{tr('chat.work.title')}</span>
        {/* All of the head is its door while the head is all there is. */}
        {folded && <Button variant="ghost" testId="chat-work-unfold" title={tr('chat.work.show')} label={tr('chat.work.show')} expanded={false} onClick={() => askedFor('panel', topicId, 'opened')} className={`after:absolute after:inset-0 ${TOUCH}`}><ChevronDown size={14} aria-hidden="true" /></Button>}
        <Button variant="ghost" testId="chat-work-close" title={tr('chat.work.close')} label={tr('chat.work.close')} onClick={onClose} className={`relative z-1 ${TOUCH}`}><X size={14} aria-hidden="true" /></Button>
      </header>
      <div className={folded ? 'hidden' : 'contents'}>{body}</div>
    </aside>
    </div>
  );
}
