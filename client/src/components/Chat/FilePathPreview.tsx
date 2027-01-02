/**
 * A file path in the chat, interactive: in a tool row (CHAT-USAB-03) and in the
 * text of a message (CHAT-USAB-19). A card shows the first lines of the file,
 * or the picture, with «Open» (a tab) and «Go to folder» (the file explorer).
 * `useHoverCard` says when it opens.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { filesApi } from '../../lib/apiWorkspace';
import { getMediaUrl } from '../../lib/api';
import { menuWidthPx, POPOVER_PANEL } from '../../lib/popoverStyles';
import { useExitGhost } from '../../lib/exitGhost';
import { useHoverCard } from '../../hooks/useHoverCard';

const PREVIEW_LINES = 12;
const CARD_HEIGHT_ESTIMATE = 260;
const EDGE = 8;

/** Fixed box that stays inside the viewport, above the anchor when there is no room below. */
function cardPlacement(rect: DOMRect): CSSProperties {
  const width = Math.min(menuWidthPx('panel'), window.innerWidth - EDGE * 2);
  const left = Math.max(EDGE, Math.min(rect.left, window.innerWidth - width - EDGE));
  const below = rect.bottom + CARD_HEIGHT_ESTIMATE <= window.innerHeight - EDGE;
  return below
    ? { position: 'fixed', left, width, top: rect.bottom }
    : { position: 'fixed', left, width, bottom: window.innerHeight - rect.top };
}

type Peek = Awaited<ReturnType<typeof filesApi.peek>>;

/** A path inside a sentence flows with it, and says it can be asked about. */
const IN_TEXT = 'cursor-pointer break-words underline decoration-dotted underline-offset-2 [-webkit-touch-callout:none] pointer-coarse:select-none';

export function FilePathPreview({ path, inline = false, children }: { path: string; inline?: boolean; children: ReactNode }) {
  const tr = useT();
  const anchor = useRef<HTMLSpanElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  const hover = useHoverCard(anchor, card);
  const { open } = hover;
  const [peek, setPeek] = useState<Peek | null>(null);
  useExitGhost(card, open);
  const [placement, setPlacement] = useState<CSSProperties | null>(null);
  useLayoutEffect(() => {
    if (open && anchor.current) setPlacement(cardPlacement(anchor.current.getBoundingClientRect()));
  }, [open]);
  // Asked at every opening: a file changes, or goes, while the chat stays.
  useEffect(() => {
    if (!open) return;
    let live = true;
    filesApi.peek(path)
      .then((answer) => { if (live) setPeek(answer); })
      .catch(() => { if (live) setPeek({ state: 'unavailable' }); });
    return () => { live = false; };
  }, [open, path]);
  const act = (name: 'open-file' | 'reveal-in-explorer') => () => {
    window.dispatchEvent(new CustomEvent(name, { detail: { path } }));
    hover.close();
  };
  const note = !peek ? tr('chat.filePreview.loading')
    : peek.state === 'missing' ? tr('chat.filePreview.missing')
    : peek.state === 'protected' ? tr('chat.filePreview.protected')
    : peek.state === 'large' ? tr('chat.filePreview.large')
    : tr('chat.filePreview.unavailable');
  return (
    <span
      ref={anchor}
      data-testid="file-path-preview"
      className="tap-expand-y min-w-0 pointer-coarse:min-w-11 flex items-baseline"
      tabIndex={0}
      {...hover.handlers}
      {...(inline ? { className: IN_TEXT } : null)}
    >
      {children}
      {open && placement && createPortal(
        <span
          ref={card}
          data-testid="file-preview-card"
          data-state={peek?.state ?? 'loading'}
          style={placement}
          onMouseEnter={hover.show}
          onClick={(e) => e.stopPropagation()}
          className={`z-50 block p-2 text-mini whitespace-normal font-sans ${POPOVER_PANEL}`}
        >
          <span className="block truncate font-mono text-app-text-secondary">{path}</span>
          {peek?.state === 'picture' ? (
            <img data-testid="file-preview-image" src={getMediaUrl(path)} alt="" className="mt-1 block max-h-40 max-w-full rounded object-contain" />
          ) : peek?.state === 'text' ? (
            <pre className="mt-1 max-h-40 overflow-auto rounded bg-app-bg p-1.5 font-mono text-app-text-muted whitespace-pre">
              {peek.text.split('\n').slice(0, PREVIEW_LINES).join('\n')}
            </pre>
          ) : (
            <span className="mt-1 block rounded bg-app-bg p-1.5 text-app-text-muted">{note}</span>
          )}
          <span className="mt-1.5 flex gap-1.5">
            {peek?.state !== 'missing' && <Button variant="outline" size="sm" testId="file-preview-open" onClick={act('open-file')}>{tr('chat.filePreview.open')}</Button>}
            <Button variant="outline" size="sm" testId="file-preview-folder" onClick={act('reveal-in-explorer')}>{tr('chat.filePreview.folder')}</Button>
          </span>
        </span>,
        document.body,
      )}
    </span>
  );
}
