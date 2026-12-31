/** Inside a group of settings: the sentence of an empty list, or what a read that has not answered says. */
import type { ReactNode } from 'react';
import type { ReadState } from '../../lib/readState';
import { NotRead } from '../Shared/NotRead';

export function GroupNote({ children, testId }: { children: ReactNode; testId?: string }) {
  return <p data-testid={testId} className="px-3.5 py-3 text-prose text-app-text-secondary">{children}</p>;
}

export function GroupNotRead({ state, reread, testId }: { state: Exclude<ReadState, 'ok'>; reread: () => void; testId: string }) {
  return (
    <div data-testid={`${testId}-${state}`} className="px-3.5 py-3">
      <NotRead source={{ state, reread }} testId={`${testId}-again`} />
    </div>
  );
}
