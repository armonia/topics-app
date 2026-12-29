import type { ConnectionStatus } from '../../types';
import { DegradedNotice } from './DegradedNotice';
import { LateNotice } from './LateNotice';
import { LinkNotice } from './LinkNotice';
import { ServerFallbackNotice } from './ServerFallbackNotice';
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
      <ServerFallbackNotice />
      <LinkNotice dataNotice={connected ? dataNotice : null} />
      {connected && planned && <LateNotice><PlanNotice /></LateNotice>}
      <LateNotice><PrimaryHoldNotice /></LateNotice>
      {hot && <LateNotice><HeatNotice /></LateNotice>}
    </>
  );
}
