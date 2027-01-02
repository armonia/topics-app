// PrimaryHoldNotice: the boot wait of this server as primary, said among the
// system notices, with the one way out by hand.
//
// While the hold is active the server refuses writes until the paired nodes
// confirm it is still the primary at its epoch. Without this notice the app just
// looks broken: nothing saves and nothing says why. It names the nodes still
// missing, and "write anyway" releases the hold after a confirmation, because
// if another node took over while this one was off, what is written here is
// lost.
import { SystemNotice } from './SystemNotice';
import { useState } from 'react';
import { ServerCog } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { ConfirmDialog } from '../Shared/ConfirmDialog';
import { missingNamesLine, namesLine } from '../../state/primaryHold';
import { releasePrimaryHold, usePrimaryHold } from '../../state/primaryHoldStore';

export function PrimaryHoldNotice() {
  const tr = useT();
  const hold = usePrimaryHold();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (hold?.stoppedBy) {
    const name = namesLine([hold.stoppedBy]);
    return (
      <SystemNotice id="hold" tone="danger" icon={<ServerCog size={14} aria-hidden="true" />} title={tr('notices.hold.stopped')} testId="primary-stopped-banner">
        <p>{tr('app.primaryHold.stopped', { name })}</p>
      </SystemNotice>
    );
  }
  if (hold && !hold.active && hold.unconfirmed?.length) {
    const names = namesLine(hold.unconfirmed);
    return (
      <SystemNotice id="hold" tone="wait" icon={<ServerCog size={14} aria-hidden="true" />} title={tr('notices.hold.unconfirmed', { names })} testId="primary-unconfirmed-banner">
        <p>{tr('app.primaryHold.unconfirmed', { names })}</p>
      </SystemNotice>
    );
  }
  if (!hold?.active) return null;

  const names = missingNamesLine(hold);
  const release = async () => {
    setConfirming(false);
    setBusy(true);
    const outcome = await releasePrimaryHold();
    setBusy(false);
    if (outcome === 'localOnly') setError(tr('app.primaryHold.error.localOnly'));
    else if (outcome === 'personOnly') setError(tr('app.primaryHold.error.personOnly'));
    else if (outcome === 'failed') setError(tr('app.primaryHold.error.failed'));
  };

  return (
    <>
      <SystemNotice
        id="hold"
        tone="wait"
        icon={<ServerCog size={14} aria-hidden="true" />}
        title={names ? tr('notices.hold.for', { names }) : tr('notices.hold')}
        testId="primary-hold-banner"
        actions={busy ? [] : [{ label: tr('app.primaryHold.writeAnyway'), testId: 'primary-hold-release', run: () => { setError(null); setConfirming(true); } }]}
      >
        <p>{tr('app.primaryHold.waiting')}{names && <> {tr('app.primaryHold.missing', { names })}</>}</p>
        {error && <p data-testid="primary-hold-error" role="alert">{error}</p>}
      </SystemNotice>
      {confirming && (
        <ConfirmDialog
          title={tr('app.primaryHold.confirmTitle')}
          confirmLabel={tr('app.primaryHold.writeAnyway')}
          irreversible
          onConfirm={() => { void release(); }}
          onCancel={() => setConfirming(false)}
        >
          {tr('app.primaryHold.confirmBody')}
        </ConfirmDialog>
      )}
    </>
  );
}
