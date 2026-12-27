import { Suspense, type ReactNode } from 'react';
import type { ConnectionStatus } from '../../types';
import { ErrorBoundary } from '../Shared/ErrorBoundary';
import { DegradedNotice } from './DegradedNotice';
import { LinkNotice } from './LinkNotice';
import { HeatNotice, PlanNotice, PrimaryHoldNotice } from '../../app/lazyHosts';
import { useMachineHeat } from '../../state/machineHeat';
import { usePlanUsage } from '../../state/planUsage';
import { useProviderHold } from '../../state/providerHold';

/** A notice that loads when it is needed. The link can be down by then: what does not load draws nothing and takes nothing with it. */
function Late({ children }: { children: ReactNode }) {
  return <ErrorBoundary frame={() => null}><Suspense fallback={null}>{children}</Suspense></ErrorBoundary>;
}

/** What can raise a notice from the server's side, mounted once: the bar moves, the sources do not. */
export function NoticeSources({ wsStatus, dataNotice }: { wsStatus?: ConnectionStatus; dataNotice?: string | null }) {
  const connected = wsStatus === 'connected';
  const hot = useMachineHeat().level > 0;
  // Both read here, not only in the notice: their stores must be listening before its chunk arrives.
  const planned = [useProviderHold(), usePlanUsage()].some(Boolean);
  return (
    <>
      <DegradedNotice wsStatus={wsStatus} />
      <LinkNotice dataNotice={connected ? dataNotice : null} />
      {connected && planned && <Late><PlanNotice /></Late>}
      <Late><PrimaryHoldNotice /></Late>
      {hot && <Late><HeatNotice /></Late>}
    </>
  );
}
