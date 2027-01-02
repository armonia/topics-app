/** The quiet heading above a group of rows in the tab sheet. */
import type { ReactNode } from 'react';

/** A quiet heading: the list is read top to bottom. */
export function SuggestionSectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 pt-1.5 pb-0.5 text-mini font-medium uppercase tracking-wide text-app-text-faint select-none">
      {children}
    </div>
  );
}
