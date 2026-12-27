/**
 * A file path in a tool row, interactive (CHAT-USAB-03): on hover or focus a
 * card shows the first lines of the file with «Open» (a tab) and «Go to folder»
 * (the file explorer). The same two buttons answer a tap on touch.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { filesApi } from '../../lib/apiWorkspace';
import { menuWidthPx, POPOVER_PANEL } from '../../lib/popoverStyles';
import { useExitGhost } from '../../lib/exitGhost';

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

export function FilePathPreview({ path, children }: { path: string; children: ReactNode }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null | undefined>(undefined);
  const asked = useRef(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  useExitGhost(card, open);
  const [placement, setPlacement] = useState<CSSProperties | null>(null);
  useLayoutEffect(() => {
    if (open && anchor.current) setPlacement(cardPlacement(anchor.current.getBoundingClientRect()));
  }, [open]);
  useEffect(() => {
    if (!open || asked.current) return;
    asked.current = true;
    filesApi.content(path)
      .then((t) => setText(t.split('\n').slice(0, PREVIEW_LINES).join('\n')))
      .catch(() => setText(null));
  }, [open, path]);
  const act = (name: 'open-file' | 'reveal-in-explorer') => () => {
    window.dispatchEvent(new CustomEvent(name, { detail: { path } }));
    setOpen(false);
  };
  return (
    <span
      ref={anchor}
      data-testid="file-path-preview"
      className="tap-expand-y min-w-0 pointer-coarse:min-w-11 flex items-baseline"
      tabIndex={0}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); } }}
      onClick={() => setOpen(true)}
    >
      {children}
      {open && placement && createPortal(
        <span
          ref={card}
          data-testid="file-preview-card"
          style={placement}
          onMouseEnter={() => setOpen(true)}
          onMouseLeave={() => setOpen(false)}
          className={`z-50 block p-2 text-mini whitespace-normal font-sans ${POPOVER_PANEL}`}
        >
          <span className="block truncate font-mono text-app-text-secondary">{path}</span>
          <pre className="mt-1 max-h-40 overflow-auto rounded bg-app-bg p-1.5 font-mono text-app-text-muted whitespace-pre">
            {text === undefined ? tr('chat.filePreview.loading') : text === null ? tr('chat.filePreview.unavailable') : text}
          </pre>
          <span className="mt-1.5 flex gap-1.5" onClick={(e) => e.stopPropagation()}>
            <Button variant="outline" size="sm" testId="file-preview-open" onClick={act('open-file')}>{tr('chat.filePreview.open')}</Button>
            <Button variant="outline" size="sm" testId="file-preview-folder" onClick={act('reveal-in-explorer')}>{tr('chat.filePreview.folder')}</Button>
          </span>
        </span>,
        document.body,
      )}
    </span>
  );
}
