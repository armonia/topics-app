/** The few shapes the System page draws over and over. */
import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { PressArea } from '../../../ui/primitives/Bare';

/** A quiet heading between the rows of one list. */
export function SubHead({ children }: { children: ReactNode }) {
  return <h3 className="bg-app-inset px-3.5 py-1.5 text-mini font-semibold text-app-text-secondary">{children}</h3>;
}

/** A sentence that stands where rows would be. */
export function Said({ children, testId }: { children: ReactNode; testId?: string }) {
  return <p data-testid={testId} className="px-3.5 py-3 text-prose text-app-text-secondary">{children}</p>;
}

/** A whole row that opens a place: its name, what is behind it, the arrow. */
export function DoorRow({ icon, label, fact, onOpen, testId }: {
  icon: ReactNode;
  label: string;
  fact?: ReactNode;
  onOpen: () => void;
  testId: string;
}) {
  return (
    <PressArea
      data-testid={testId} onClick={onOpen}
      className="flex min-h-13 w-full items-center gap-3 px-3.5 py-2 text-left transition-colors hover:bg-app-hover coarse:min-h-14"
    >
      <span className="flex-none text-app-text-secondary" aria-hidden="true">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-prose text-app-text">{label}</span>
      {fact && <span data-testid={`${testId}-fact`} className="min-w-0 truncate text-compact tabular-nums text-app-text-secondary">{fact}</span>}
      <ChevronRight size={14} className="flex-none text-app-text-muted" aria-hidden="true" />
    </PressArea>
  );
}

/** A share of something, as a bar; `null` is not measured and draws an empty track. */
export function ShareBar({ pct }: { pct: number | null }) {
  return (
    <span className="block h-1.5 w-full overflow-hidden rounded-full bg-app-hover" aria-hidden="true">
      <span className="block h-full rounded-full bg-app-text-secondary transition-[width]" style={{ width: `${Math.min(100, Math.max(0, pct ?? 0))}%` }} />
    </span>
  );
}
