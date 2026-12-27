import type { ConnectionStatus } from '../../types';
import { DegradedNotice } from './DegradedNotice';
import { HeatNotice } from './HeatNotice';
import { LinkNotice } from './LinkNotice';
import { PlanNotice } from './PlanNotice';
import { PrimaryHoldNotice } from './PrimaryHoldNotice';

/** What can raise a notice from the server's side, mounted once: the bar moves, the sources do not. */
export function NoticeSources({ wsStatus, dataNotice }: { wsStatus?: ConnectionStatus; dataNotice?: string | null }) {
  const connected = wsStatus === 'connected';
  return (
    <>
      <DegradedNotice wsStatus={wsStatus} />
      <LinkNotice dataNotice={connected ? dataNotice : null} />
      {connected && <PlanNotice />}
      <PrimaryHoldNotice />
      <HeatNotice />
    </>
  );
}
