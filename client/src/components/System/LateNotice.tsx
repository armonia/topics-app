import { Suspense, type ReactNode } from 'react';
import { ErrorBoundary } from '../Shared/ErrorBoundary';

/**
 * A notice that loads after the start. The link can be down by then: what does
 * not load draws nothing and takes nothing with it.
 */
export function LateNotice({ children }: { children: ReactNode }) {
  return <ErrorBoundary frame={() => null}><Suspense fallback={null}>{children}</Suspense></ErrorBoundary>;
}
