/**
 * A whole row of a list that is one button: it opens what is under it
 * (`expanded`) or leads somewhere. The row's grid and its cells are the
 * caller's; what every such row must have is here: the finger's 44 px, the
 * focus ring, the state for who listens.
 */
import type { ReactNode } from 'react';
import { FOCUS_RING } from '../../ui/shell/pressable';

export function RowButton({ onClick, expanded, testId, dataKey, className, children }: {
  onClick: () => void;
  /** Left out where the row does not open in place. */
  expanded?: boolean;
  testId: string;
  /** What the row is about, for the tests: an id, never a translated name. */
  dataKey?: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <button type="button" data-testid={testId} data-key={dataKey} aria-expanded={expanded} onClick={onClick}
      className={`w-full text-left hover:bg-app-hover coarse:min-h-11 ${FOCUS_RING} ${className}`}>
      {children}
    </button>
  );
}
