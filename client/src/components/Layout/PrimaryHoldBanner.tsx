// PrimaryHoldBanner: the boot wait of this server as primary, said at the top
// of the app, with the one way out by hand.
//
// While the hold is active the server refuses writes until the paired nodes
// confirm it is still the primary at its epoch. Without this band the app just
// looks broken: nothing saves and nothing says why. It names the nodes still
// missing, and "write anyway" releases the hold after a confirmation, because
// if another node took over while this one was off, what is written here is
// lost.
//
// Same amber band as `UnsentBanner` (the system warning of the grid), floated
// at the top: the app root is a fixed full-viewport row, so there is no flow to
// sit in above it, and the state is rare and short.
import { useState } from 'react';
import { ServerCog } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { ConfirmDialog } from '../Shared/ConfirmDialog';
import { missingNamesLine } from '../../state/primaryHold';
import { releasePrimaryHold, usePrimaryHold } from '../../state/primaryHoldStore';

export function PrimaryHoldBanner() {
  const tr = useT();
  const hold = usePrimaryHold();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!hold?.active) return null;

  const names = missingNamesLine(hold);
  const release = async () => {
    setConfirming(false);
    setBusy(true);
    const outcome = await releasePrimaryHold();
    setBusy(false);
    if (outcome === 'localOnly') setError(tr('app.primaryHold.error.localOnly'));
    else if (outcome === 'failed') setError(tr('app.primaryHold.error.failed'));
  };

  return (
    <>
      <div
        data-testid="primary-hold-banner"
        role="status"
        aria-live="polite"
        className="fixed left-1/2 top-[max(0.5rem,var(--sat))] z-50 w-[min(40rem,calc(100vw-2rem))] -translate-x-1/2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-amber-700 shadow-lg dark:border-amber-800/40 dark:bg-amber-900/20 dark:text-amber-400"
      >
        <div className="flex items-start gap-2">
          <ServerCog size={14} aria-hidden="true" className="mt-px flex-shrink-0 text-amber-600 dark:text-amber-500" />
          <span className="min-w-0 flex-1 text-mini font-medium">
            {tr('app.primaryHold.waiting')}
            {names && <> {tr('app.primaryHold.missing', { names })}</>}
          </span>
          <button
            type="button"
            data-testid="primary-hold-release"
            disabled={busy}
            onClick={() => { setError(null); setConfirming(true); }}
            className="flex-shrink-0 rounded-sm bg-amber-500 px-2.5 py-0.5 text-mini text-white transition-colors hover:bg-amber-600 disabled:opacity-60"
          >
            {tr('app.primaryHold.writeAnyway')}
          </button>
        </div>
        {error && (
          <div data-testid="primary-hold-error" role="alert" className="mt-0.5 pl-5.5 text-mini">
            {error}
          </div>
        )}
      </div>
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
