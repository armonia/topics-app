import '../../lib/i18n-board-words';
import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { MoreHorizontal, Send } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { Locale } from '../../lib/i18n';
import { getMinuteClockSnapshot, subscribeMinuteClock } from '../../lib/minuteClock';
import { fmtWaited } from './format';
import { ReviewAsk, type ReviewAnswer } from './ReviewSections';

/** How long it has waited: «11 h», moving with the minute. */
function WaitAge({ iso, locale, className }: { iso: string | null | undefined; locale: Locale; className: string }) {
  useSyncExternalStore(subscribeMinuteClock, getMinuteClockSnapshot, getMinuteClockSnapshot);
  const waited = fmtWaited(iso, locale);
  return waited && iso ? <span data-testid="review-age" title={new Date(iso).toLocaleString(locale)} className={className}>{waited}</span> : null;
}

/** The field «Correct» and «Reply» open, inside the card. */
export interface ReviewReply {
  open: boolean;
  text: string;
  onText: (text: string) => void;
  onSend: () => void;
  onClose: () => void;
  /** What sending does, by the name of its action. */
  sendTitle: string;
  /** The hint of a `/command` typed here, which only the session can run. */
  hint?: ReactNode;
}

/**
 * THE CARD THAT IS UP TO YOU: whose it is and how long it has waited, its name, what it asks, the answers. Nothing else
 * (KANBAN-REVIEW-CARD-01): labels, description, evidence and measures are in the card's own page, one click away.
 */
export function ReviewFace({ project, title, since, locale, question, answers, busy, reply, menuOpen, onMenu }: {
  /** Absent on a project's own board, where every card would say the same name: the age then closes the title's row. */
  project: ReactNode;
  title: ReactNode;
  since: string | null | undefined;
  locale: Locale;
  question: string;
  answers: readonly ReviewAnswer[];
  busy: boolean;
  reply: ReviewReply;
  menuOpen: boolean;
  onMenu: (at: { x: number; y: number }) => void;
}) {
  const tr = useT();
  const field = useRef<HTMLInputElement>(null);
  // At once, inside the press: on an iPhone a focus given later opens no keyboard. And again after the frame: opened from
  // the menu, the menu gives the focus back to the card as it closes.
  useLayoutEffect(() => {
    if (!reply.open) return;
    field.current?.focus();
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [reply.open]);
  // With a pointer the menu takes the age's place while the card is under it; with a finger both are always there.
  const age = (
    <WaitAge
      iso={since} locale={locale}
      className={`shrink-0 text-compact leading-4 text-app-text-secondary group-focus-within:opacity-0 group-hover:opacity-0 coarse:mr-7 coarse:opacity-100! ${menuOpen ? 'opacity-0' : ''}`}
    />
  );
  return (
    <div data-testid="review-face">
      {project && (
        <div className="mb-1 flex items-center gap-2 text-compact leading-4 text-app-text-secondary">
          <span className="flex min-w-0 flex-1 items-center gap-1">{project}</span>
          {age}
        </div>
      )}
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 break-words font-medium">{title}</span>
        {!project && age}
      </div>
      <ReviewAsk question={question} answers={reply.open ? [] : answers} busy={busy} />
      {reply.open && (
        <div className="mt-2.5" onClick={(e) => e.stopPropagation()}>
          {reply.hint}
          <div className="flex items-center gap-1">
            <input
              ref={field} data-testid="review-reply-field" value={reply.text} disabled={busy}
              onChange={(e) => reply.onText(e.target.value)}
              onKeyDown={(e) => {
                // The keys are the field's: the card under it lifts with Space and opens with Enter.
                e.stopPropagation();
                if (e.key === 'Escape') { e.preventDefault(); reply.onClose(); }
                if (e.key === 'Enter' && reply.text.trim()) { e.preventDefault(); reply.onSend(); }
              }}
              placeholder={tr('board.card.commentPlaceholder')} aria-label={tr('board.card.commentPlaceholder')}
              className="min-w-0 flex-1 rounded-md bg-app-inset px-2.5 py-1.5 text-compact leading-4 text-app-text placeholder:text-app-placeholder coarse:min-h-11"
            />
            <button
              data-testid="card-reply-send" disabled={busy || !reply.text.trim()} onClick={reply.onSend} title={reply.sendTitle} aria-label={reply.sendTitle}
              className="flex shrink-0 items-center gap-1 rounded-md bg-sky-500/80 px-2.5 py-1.5 text-compact leading-4 text-white hover:bg-sky-500 disabled:opacity-50 coarse:min-h-11 coarse:min-w-11 coarse:justify-center"
            ><Send className="h-3.5 w-3.5" aria-hidden="true" /></button>
          </div>
        </div>
      )}
      <button
        data-testid="card-more" aria-haspopup="menu" aria-expanded={menuOpen} aria-label={tr('board.card.turnActions')} title={tr('board.card.turnActions')}
        onClick={(e) => { e.stopPropagation(); const box = e.currentTarget.getBoundingClientRect(); onMenu({ x: box.right, y: box.bottom }); }}
        className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded text-app-text-secondary opacity-0 hover:bg-app-hover hover:text-app-text focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100 coarse:right-0 coarse:top-0 coarse:h-11 coarse:w-11 coarse:pb-2 coarse:opacity-100"
      ><MoreHorizontal className="h-4 w-4" aria-hidden="true" /></button>
    </div>
  );
}
