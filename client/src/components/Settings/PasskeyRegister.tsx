import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { apiFetch } from '../../lib/shell/net';
import { isTauri } from '../../lib/shell';
import { registerPasskey, type RegisterOutcome } from '../../lib/shell/passkey';
import { Spinner } from '../Shared/Spinner';

/** One button to register this phone's passkey; the Mac shows an admin prompt the person confirms. */
export function PasskeyRegister() {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<RegisterOutcome | null>(null);
  // The desktop shell signs with its own key.
  if (isTauri) return null;

  async function run() {
    setBusy(true);
    setOutcome(null);
    setOutcome(await registerPasskey((p, i) => apiFetch(p, i)));
    setBusy(false);
  }

  return (
    <div className="space-y-2" data-testid="settings-passkey">
      <div>
        <h3 className="text-prose font-medium text-app-text mb-1">{tr('passkey.title')}</h3>
        <p className="text-compact leading-snug text-app-text-muted">{tr('passkey.blurb')}</p>
      </div>
      <button
        type="button"
        onClick={() => void run()}
        disabled={busy}
        data-testid="passkey-register"
        className="inline-flex items-center gap-2 rounded border border-app-border px-3 py-1.5 text-compact text-app-text hover:bg-app-hover disabled:opacity-40"
      >
        {busy ? <Spinner size={11} box={13} tone="current" /> : <KeyRound size={13} />}
        {busy ? tr('passkey.waiting') : tr('passkey.action')}
      </button>
      {outcome && (
        <div className={`text-compact ${outcome === 'registered' ? 'text-app-text-muted' : 'text-red-500'}`} data-testid="passkey-outcome">
          {tr(`passkey.${outcome}`)}
        </div>
      )}
    </div>
  );
}
