import { Suspense } from 'react';
import type { ConnectionStatus } from '../../types';
import { DegradedNotice } from './DegradedNotice';
import { LinkNotice } from './LinkNotice';
import { HeatNotice, PlanNotice, PrimaryHoldNotice } from '../../app/lazyHosts';
import { useMachineHeat } from '../../state/machineHeat';
import { usePlanUsage } from '../../state/planUsage';
import { useProviderHold } from '../../state/providerHold';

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
      {connected && planned && <Suspense fallback={null}><PlanNotice /></Suspense>}
      <Suspense fallback={null}><PrimaryHoldNotice /></Suspense>
      {hot && <Suspense fallback={null}><HeatNotice /></Suspense>}
    </>
  );
}
