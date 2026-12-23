/** The view's search field: with the hub or without it, the same one. */
import type { Ref } from 'react';
import { Search } from 'lucide-react';
import { useT } from '../../hooks/useT';

interface Props {
  query: string;
  onQuery(q: string): void;
  /** Given where «/» brings the focus here: the field then shows the key. */
  shortcutRef?: Ref<HTMLInputElement>;
}

export function AutomationsSearch({ query, onQuery, shortcutRef }: Props) {
  const tr = useT();
  return (
    <label className="ml-auto inline-flex h-6.5 w-60 items-center gap-1.5 rounded-sm border border-app-border-input bg-app-input px-2 text-app-text-muted @max-2xl:mt-2 @max-2xl:flex @max-2xl:h-9 @max-2xl:w-full">
      <Search size={13} aria-hidden="true" />
      <input
        ref={shortcutRef}
        type="search"
        aria-keyshortcuts={shortcutRef ? '/' : undefined}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        placeholder={tr('auto.search')}
        aria-label={tr('auto.search')}
        data-testid="automations-search"
        className="min-w-0 flex-1 bg-transparent text-mini text-app-text outline-none placeholder:text-app-text-muted @max-2xl:text-compact"
      />
      {shortcutRef && <kbd aria-hidden="true" className="rounded-xs border border-app-border-subtle px-1 text-mini text-app-text-faint @max-2xl:hidden">/</kbd>}
    </label>
  );
}
