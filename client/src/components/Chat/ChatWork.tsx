/**
 * THE WORK OF A CHAT, IN TWO SIZES (CHAT-WORK-01/02): one row over the
 * composer that says how the chat stands and counts what is going, and what it
 * opens, a panel on the right of a wide chat or a sheet over a narrow one. It
 * opens by hand only: work that starts or ends never moves the text.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Archive, Bot, ChevronDown, ChevronUp, Hourglass, Target, X, type LucideIcon } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { STATUS_ICON, STATUS_INK, type StatusTone } from '../../lib/statusVisual';
import { Z_POPOVER } from '../../lib/popoverStyles';
import { WORK_PANEL_WIDTH, type WorkLayout } from '../../lib/chatWorkLayout';
import type { ChatWait } from '../../state/chatWaits';
import type { StandingKind } from '../../state/chatStanding';
import { standingOf } from '../../state/chatStanding';
import { useCloseState } from '../../state/closeStates';
import { useTopicLoading } from '../../state/signals';
import { useSharedNow } from '../../state/useSharedNow';
import { formatRunningFor } from '../../state/workLongevity';
import { Button } from '../../ui/primitives/Button';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { SheetGrabber } from '../Shared/SheetGrabber';
import { requestArchive, waitText } from './closeWaits';

const LOOK: Record<StandingKind, { tone?: StatusTone; ground: string }> = {
  needsYou: { tone: 'wait', ground: 'border-amber-500/40 bg-amber-500/10' },
  onItsOwn: { tone: 'pending', ground: 'border-app-border/60 bg-app-hover/40' },
  finished: { tone: 'ok', ground: 'border-app-border/60 bg-app-hover/40' },
  stopped: { tone: 'danger', ground: 'border-app-border/60 bg-app-hover/40' },
  undeclared: { ground: 'border-transparent' },
};

export interface WorkCounts { agents: number; waits: number; done: number; steps: number }

export function ChatWorkRow({ topicId, counts, open, onToggle, onAnswer }: {
  topicId: string; counts: WorkCounts; open: boolean; onToggle: () => void; onAnswer: () => void;
}) {
  const tr = useT();
  const locale = useLocale();
  const state = useCloseState(topicId);
  const turnOpen = useTopicLoading(topicId);
  const busy = counts.agents + counts.waits > 0;
  const standing = standingOf(state, turnOpen, busy);
  const chips: [string, LucideIcon, string, string][] = [
    ...(counts.agents ? [['agents', Bot, String(counts.agents), tr(counts.agents === 1 ? 'chat.work.agent' : 'chat.work.agents')] as [string, LucideIcon, string, string]] : []),
    ...(counts.waits ? [['waits', Hourglass, String(counts.waits), tr(counts.waits === 1 ? 'chat.work.wait' : 'chat.work.waits')] as [string, LucideIcon, string, string]] : []),
    ...(counts.steps ? [['plan', Target, tr('chat.work.of', { done: String(counts.done), total: String(counts.steps) }), ''] as [string, LucideIcon, string, string]] : []),
  ];
  const look = standing ? LOOK[standing.kind] : LOOK.onItsOwn;
  const Icon = look.tone && STATUS_ICON[look.tone];
  const why = standing?.waits.map((w) => waitText(w, tr, locale)).join(', ') ?? '';
  const word = standing ? tr(`chat.standing.${standing.kind}`) : '';
  // Its place is kept with nothing to say, so the text over it never moves.
  if (!standing && !chips.length) return <div data-testid="chat-work-row" data-empty="" aria-hidden="true" className="mx-2 mb-1 h-9 coarse:h-11" />;
  return (
    <div data-testid="chat-work-row" data-standing={standing?.kind} className={`mx-2 mb-1 flex h-9 items-center gap-1 rounded-lg border pr-1 text-compact text-app-text coarse:h-11 ${look.ground}`}>
      <button type="button" data-testid="chat-work-toggle" aria-expanded={open} onClick={onToggle} title={why ? `${word}: ${why}` : tr('chat.work.title')}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pl-2.5 text-left">
        {busy && standing?.kind !== 'needsYou'
          ? <SparkLoader size={13} state={turnOpen ? 'working' : 'pending'} className="shrink-0" />
          : Icon && look.tone && <Icon size={13} aria-hidden="true" className={`shrink-0 ${STATUS_INK[look.tone]}`} />}
        {standing && (
          <span data-testid="chat-standing" className="min-w-0 truncate">
            <span className={`font-medium ${standing.kind === 'needsYou' ? STATUS_INK.wait : ''}`}>{word}{why && ': '}</span>
            <span className="text-app-text-secondary">{why}</span>
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-3 text-app-text-secondary first:ml-0">
          {chips.map(([id, Glyph, n, name]) => (
            <span key={id} data-testid={`chat-work-${id}`} className="flex items-center gap-1 tabular-nums">
              <Glyph size={12} aria-hidden="true" /><span className="text-app-text">{n}</span>
              {name && <span className={standing ? 'sr-only' : undefined}>{name}</span>}
            </span>
          ))}
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
        </span>
      </button>
      {standing?.kind === 'needsYou' && <Button size="compact" testId="chat-standing-answer" onClick={onAnswer}>{tr('chat.standing.answer')}</Button>}
      {(standing?.kind === 'finished' || standing?.kind === 'undeclared') && (
        <Button size="compact" variant={standing.kind === 'finished' ? 'outline' : 'ghost'} icon={Archive} testId="chat-standing-archive" onClick={() => requestArchive({ topicId })}>{tr('chat.standing.archive')}</Button>
      )}
      {standing?.kind === 'onItsOwn' && state?.handoff && (
        <Button size="compact" variant="ghost" icon={Archive} testId="chat-standing-handoff" title={tr('chat.closeHandoff', { name: state.handoff.name })} onClick={() => requestArchive({ topicId, handoffTo: state.handoff! })}>{tr('chat.standing.archive')}</Button>
      )}
    </div>
  );
}

export function WaitRows({ waits }: { waits: readonly ChatWait[] }) {
  const tr = useT();
  const now = useSharedNow();
  return (
    <section data-testid="chat-work-waits">
      <h3 className="flex items-center gap-1.5 px-2.5 pb-1 text-mini text-app-text-secondary"><Hourglass size={12} aria-hidden="true" />{tr('chat.work.background')} <span className="text-app-text">{waits.length}</span></h3>
      {waits.map((w) => (
        <div key={w.key} data-testid="chat-work-wait" className="flex min-w-0 items-center gap-1.5 px-2.5 py-1 text-mini">
          <SparkLoader size={12} state="pending" className="shrink-0" />
          <span className="min-w-0 flex-1 truncate text-app-text" title={w.label}>{w.label}{w.count > 1 && <span className="text-app-text-muted"> ×{w.count}</span>}</span>
          {w.since !== undefined && <span className="shrink-0 tabular-nums text-app-text-secondary">{formatRunningFor(Math.max(0, now - w.since))}</span>}
        </div>
      ))}
    </section>
  );
}

/** The panel of a wide chat, or the sheet of a narrow one: same content. */
export function ChatWorkSurface({ layout, onClose, children }: { layout: WorkLayout; onClose: () => void; children: ReactNode }) {
  const tr = useT();
  const ref = useRef<HTMLDivElement>(null);
  const sheet = layout.mode === 'sheet';
  useEffect(() => {
    if (!sheet) return;
    const from = document.activeElement;
    ref.current?.focus();
    return () => { if (from instanceof HTMLElement) from.focus({ preventScroll: true }); };
  }, [sheet]);
  const body = <div className="work-flat min-h-0 flex-1 overflow-y-auto overscroll-contain py-2">{children}</div>;
  if (!sheet) {
    return (
      <aside data-testid="chat-work-panel" aria-label={tr('chat.work.title')} style={{ width: WORK_PANEL_WIDTH, right: layout.right }}
        className="absolute bottom-3 top-3 z-20 flex flex-col rounded-xl border border-app-border/60 bg-surface">
        <header className="flex items-center justify-between pl-2.5 pr-1 pt-1 text-mini text-app-text-secondary">
          {tr('chat.work.title')}
          <button type="button" data-testid="chat-work-close" title={tr('chat.work.close')} aria-label={tr('chat.work.close')} onClick={onClose} className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-app-hover hover:text-app-text coarse:h-11 coarse:w-11"><X size={14} aria-hidden="true" /></button>
        </header>
        {body}
      </aside>
    );
  }
  return createPortal(
    <div className="fixed inset-0" style={{ zIndex: Z_POPOVER }}>
      <div data-testid="chat-work-scrim" className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={ref} role="dialog" aria-modal="true" tabIndex={-1} aria-label={tr('chat.work.title')} data-testid="chat-work-sheet"
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
        className="native-occlude absolute inset-x-0 bottom-0 mx-auto flex max-h-[70dvh] max-w-xl flex-col rounded-t-2xl bg-surface pb-[env(safe-area-inset-bottom)] pt-2 shadow-lg outline-none">
        <button type="button" aria-label={tr('chat.work.close')} onClick={onClose} className="flex h-6 shrink-0 items-center justify-center"><SheetGrabber /></button>
        {body}
      </div>
    </div>,
    document.body,
  );
}
