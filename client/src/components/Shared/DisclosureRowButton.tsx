/**
 * The part of a list row that opens and shuts what is under it: the whole width
 * of the row is the target, and it says whether it is open.
 */
import type { ReactNode } from 'react';

export function DisclosureRowButton({ open, onClick, testId, className, children }: {
  open: boolean;
  onClick: () => void;
  testId?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button type="button" data-testid={testId} aria-expanded={open} onClick={onClick} className={className}>
      {children}
    </button>
  );
}
