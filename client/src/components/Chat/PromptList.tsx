import { useMemo, useRef, useState, type RefObject } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { useLocale, useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { readableDate } from '../../lib/readableDate';
import { Menu } from '../Shared/Menu';
import type { PromptEntry } from '../../../../shared/prompt-index';

interface PromptListProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  prompts: readonly PromptEntry[];
  /** Beside its anchor (a tick of the rail) instead of under it. */
  beside?: boolean;
  /** Number of the prompt the list opens on. */
  current: number;
  onPick: (p: PromptEntry) => void;
  onClose: () => void;
}

/** Width of a panel of data, from the menu scale (240 / 320 / 420). */
const PANEL_WIDTH = 420;

/** Every message of the person in this chat, to filter and jump to (CHAT-MYPROMPTS-01). */
export function PromptList({ open, anchorRef, beside = false, onClose, ...rest }: PromptListProps) {
  const tr = useT();
  return (
    <Menu open={open} anchorRef={anchorRef} onClose={onClose} align="right" side={beside ? 'right' : 'bottom'} role="dialog" minWidth={PANEL_WIDTH} maxWidth={PANEL_WIDTH} unmanagedFocus sheet="door" sheetTitle={tr('chat.prompts.list')} closeLabel={tr('common.close')} ariaLabel={tr('chat.prompts.list')} testId="my-prompt-list">
      <PromptListBody {...rest} />
    </Menu>
  );
}

function PromptListBody({ prompts: all, current, onPick }: Pick<PromptListProps, 'prompts' | 'current' | 'onPick'>) {
  const tr = useT();
  const locale = useLocale();
  const { isMobile } = useMobile();
  const listRef = useRef<VirtuosoHandle>(null);
  const [query, setQuery] = useState('');
  const prompts = useMemo(() => all.filter((p) => p.id), [all]);
  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? prompts.filter((p) => p.text.toLowerCase().includes(q) || `#${p.n}` === q) : prompts;
  }, [prompts, query]);
  const start = Math.max(0, prompts.findIndex((p) => p.n === current));
  const [chosen, setChosen] = useState(start);
  const active = Math.min(chosen, found.length - 1);
  const move = (to: number) => {
    const next = Math.max(0, Math.min(found.length - 1, to));
    setChosen(next);
    listRef.current?.scrollIntoView({ index: next });
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-2 py-1 flex-shrink-0">
        <input
          // On a phone the keyboard would cover the list before it is read.
          autoFocus={!isMobile}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setChosen(0); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); move(active + 1); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); move(active - 1); }
            else if (e.key === 'Enter' && found[active]) { e.preventDefault(); onPick(found[active]); }
          }}
          placeholder={tr('chat.prompts.filter')}
          aria-label={tr('chat.prompts.filter')}
          data-testid="my-prompt-filter"
          spellCheck={false}
          autoComplete="off"
          className="w-full h-7 coarse:h-11 px-2 text-compact rounded bg-surface border border-app-border text-app-text placeholder:text-app-text-faint focus:outline-none focus:border-primary"
        />
      </div>
      {found.length === 0 ? (
        <div className="px-3 py-2 text-compact text-app-text-muted">{tr('chat.prompts.none')}</div>
      ) : (
        <Virtuoso
          ref={listRef}
          style={isMobile ? { flex: 1 } : { height: 'min(50vh, 360px)' }}
          data={found}
          initialTopMostItemIndex={{ index: start, align: 'center' }}
          computeItemKey={(_, p) => p.id}
          itemContent={(i, p) => (
            <button
              type="button"
              data-testid="my-prompt-entry"
              data-prompt-number={p.n}
              aria-current={p.n === current ? 'true' : undefined}
              onClick={() => onPick(p)}
              className={`w-full h-8 coarse:h-11 px-3 flex items-center gap-2 text-left text-compact hover:bg-app-hover ${i === active ? 'bg-app-hover' : ''} ${p.n === current ? 'text-app-text font-medium' : 'text-app-text-secondary'}`}
            >
              <span className="w-9 flex-shrink-0 text-mini tabular-nums text-app-text-muted">#{p.n}</span>
              <span className="flex-1 min-w-0 truncate">{p.text}</span>
              <span className="flex-shrink-0 text-mini tabular-nums text-app-text-muted">{p.at ? readableDate(new Date(p.at).toISOString(), undefined, locale) : ''}</span>
            </button>
          )}
        />
      )}
    </div>
  );
}
