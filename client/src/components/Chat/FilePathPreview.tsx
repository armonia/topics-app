/**
 * A file path in a tool row, interactive (CHAT-USAB-03): on hover or focus a
 * card shows the first lines of the file with «Open» (a tab) and «Go to folder»
 * (the file explorer). The same two buttons answer a tap on touch.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { filesApi } from '../../lib/apiWorkspace';

const PREVIEW_LINES = 12;

export function FilePathPreview({ path, children }: { path: string; children: ReactNode }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null | undefined>(undefined);
  const asked = useRef(false);
  useEffect(() => {
    if (!open || asked.current) return;
    asked.current = true;
    filesApi.content(path)
      .then((t) => setText(t.split('\n').slice(0, PREVIEW_LINES).join('\n')))
      .catch(() => setText(null));
  }, [open, path]);
  const act = (name: 'open-file' | 'reveal-in-explorer') => (e: React.MouseEvent) => {
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent(name, { detail: { path } }));
    setOpen(false);
  };
  return (
    <span
      data-testid="file-path-preview"
      className="relative min-w-0 flex items-baseline"
      tabIndex={0}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); } }}
      onClick={() => setOpen(true)}
    >
      {children}
      {open && (
        <span
          data-testid="file-preview-card"
          className="absolute left-0 top-full z-30 mt-1 w-96 max-w-[80vw] rounded-md border border-app-border bg-app-bg-secondary p-2 text-mini shadow-lg whitespace-normal font-sans"
        >
          <span className="block truncate font-mono text-app-text-secondary">{path}</span>
          <pre className="mt-1 max-h-40 overflow-auto rounded bg-app-bg p-1.5 font-mono text-app-text-muted whitespace-pre">
            {text === undefined ? tr('chat.filePreview.loading') : text === null ? tr('chat.filePreview.unavailable') : text}
          </pre>
          <span className="mt-1.5 flex gap-1.5">
            <button type="button" data-testid="file-preview-open" onClick={act('open-file')} className="rounded border border-app-border px-2 py-0.5 text-app-text hover:bg-app-bg-tertiary coarse:min-h-11">{tr('chat.filePreview.open')}</button>
            <button type="button" data-testid="file-preview-folder" onClick={act('reveal-in-explorer')} className="rounded border border-app-border px-2 py-0.5 text-app-text hover:bg-app-bg-tertiary coarse:min-h-11">{tr('chat.filePreview.folder')}</button>
          </span>
        </span>
      )}
    </span>
  );
}
