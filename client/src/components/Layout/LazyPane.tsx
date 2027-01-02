/**
 * LazyPane — `<Suspense fallback={…}>` wrapper used by every
 * lazy-loaded pane body in the layout layer (ProjectWindow,
 * StandaloneChatGroup, ChatPanel, …).
 *
 * Before extraction the same five-line wrapper was repeated 12+ times
 * across the codebase. Centralised here so adding a new lazy pane is
 * `<LazyPane><MyNewPane /></LazyPane>` instead of remembering the
 * fallback markup; and the fallback can be tweaked in one place.
 */

import { useT } from '../../hooks/useT';
import { Suspense, type ReactNode } from 'react';
import { SpinnerFallback } from '../Shared/Spinner';
import { useSlowLoad } from '../../lib/slowLoad';
import { useReopening } from '../../state/reopenings';
import { PaneSkeleton, type PaneSkeletonKind } from './PaneSkeletons';

/**
 * L'attesa di una pane, che è ESATTAMENTE il caso per cui esiste
 * `SpinnerFallback`. Qui viveva una copia a mano dello stesso anello, e
 * copiata male: il cerchio spento lo prendeva da `app-border-light` invece che
 * da `app-spinner`, cioè la pane che carica girava di un grigio diverso da
 * ogni altro pannello che carica. Il markup adesso è uno solo, il tono anche.
 */
export const LazySpinner = <SpinnerFallback />;

/**
 * `kind` picks a skeleton with the pane's own geometry (fluidity audit
 * panes:F10): the board, the dashboard, the profile and the file editor used to
 * wait as a ring in an empty rectangle and then appear whole in one frame.
 * Panes without a skeleton of their own keep the ring.
 */
export function LazyPane({ children, kind = 'spinner' }: { children: ReactNode; kind?: PaneSkeletonKind }) {
  return <Suspense fallback={<>{kind === 'spinner' ? LazySpinner : <PaneSkeleton kind={kind} />}<SlowLoadSign /></>}>{children}</Suspense>;
}

/** Why the pane is still empty, when its code is being asked for again (BUNDLE-TOAST-03). Out of flow: it moves nothing. */
function SlowLoadSign() {
  const tr = useT();
  if (!useSlowLoad()) return null;
  return <p role="status" data-testid="slow-load" className="pointer-events-none absolute inset-x-4 bottom-1/3 z-10 text-center text-compact text-app-text-secondary">{tr('common.slowLoad')}</p>;
}

/** A chat tab with no chat to draw: gone, or a closed one the server has not reopened (yet). */
export function MissingChat({ topicId }: { topicId?: string }) {
  const tr = useT();
  const { phase, retry } = useReopening(topicId);
  if (phase === 'going' || phase === 'done') return <>{LazySpinner}</>;
  return (
    <div role={phase ? 'alert' : undefined} className="flex-1 flex flex-col gap-3 items-center justify-center text-app-text-muted text-body-lg leading-5">
      {tr(phase ? 'chat.reopenFailed' : 'surface.chatNotFound')}
      {phase && <button type="button" data-testid="chat-reopen-retry" onClick={retry} className="text-app-text-primary underline underline-offset-2">{tr('common.retry')}</button>}
    </div>
  );
}

/** A chat whose reopening failed says so in place of its messages, for as long as it is closed: a toast alone goes away. */
export function ReopenedChat({ topicId, children }: { topicId: string; children: ReactNode }) {
  return useReopening(topicId).phase === 'failed' ? <MissingChat topicId={topicId} /> : <>{children}</>;
}
