/**
 * The keys of the new-tab field. In a file of its own: the field that waits for
 * the page draws them too, and it is part of what the app downloads on opening,
 * where the rows must not follow.
 */
import type { ReactNode } from 'react';
import { useT } from '../../hooks/useT';

export function KeyHint({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden="true" className="kbd inline-flex h-5 min-w-5 flex-shrink-0 items-center justify-center rounded-xs border border-app-border bg-elevated px-1.5 text-mini">
      {children}
    </span>
  );
}

/**
 * What the keys do now, in one line: it follows the chosen row. Only where a
 * pointer hovers, that is where there are keys: a finger would read of a key it has not.
 */
export function NewTabKeys({ enter, more = [], inField = false }: {
  enter?: string;
  more?: readonly { key: string; does: string }[];
  /** Under the address of a tab: the ground of that surface, and the keys one after the other. */
  inField?: boolean;
}) {
  const tr = useT();
  return (
    <div className={`${inField ? '' : 'bg-surface '}hidden h-8 flex-shrink-0 items-center gap-4 border-t border-app-border px-3.5 text-mini text-app-text-muted any-hover:flex`} aria-hidden="true" data-testid="new-tab-keys">
      {enter && <span className="flex min-w-0 items-center gap-1.5"><KeyHint>{tr('newTab.enter')}</KeyHint><span className="truncate">{enter}</span></span>}
      <span className={`${inField ? '' : 'ml-auto '}flex flex-shrink-0 items-center gap-4 @max-md/newtab:hidden`}>
        {more.map(({ key, does }) => <span key={key} className="flex items-center gap-1.5"><KeyHint>{key}</KeyHint>{does}</span>)}
      </span>
    </div>
  );
}
