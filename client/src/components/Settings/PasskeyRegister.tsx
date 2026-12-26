import '../../lib/i18n-settings-words';
import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { apiFetch } from '../../lib/shell/net';
import { isTauri } from '../../lib/shell';
import { registerPasskey, type PasskeyRegisterOutcome } from '../../lib/shell/passkey';
import { Button } from '../../ui/primitives/Button';

/** One button to register this phone's passkey; the Mac shows an admin prompt the person confirms. */
export function PasskeyRegister() {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<PasskeyRegisterOutcome | null>(null);
  // What the Mac is asked to approve, while it has not answered yet.
  const [asked, setAsked] = useState<string | null>(null);
  // The desktop shell signs with its own key.
  if (isTauri) return null;

  async function run() {
    setBusy(true);
    setOutcome(null);
    setOutcome(await registerPasskey((p, i) => apiFetch(p, i), setAsked));
    setAsked(null);
    setBusy(false);
  }

  return (
    <div className="space-y-2" data-testid="settings-passkey">
      <div>
        <h3 className="text-prose font-medium text-app-text mb-1">{tr('passkey.title')}</h3>
        <p className="text-compact leading-snug text-app-text-muted">{tr('passkey.blurb')}</p>
      </div>
      <Button variant="outline" size="compact" icon={KeyRound} testId="passkey-register" className="coarse:min-h-11 coarse:min-w-11" onClick={busy ? false : () => void run()}>
        {busy ? tr('passkey.waiting') : tr('passkey.action')}
      </Button>
      {asked && (
        <div className="text-compact text-app-text-muted" data-testid="passkey-fingerprint">
          {tr('passkey.compare')} <span className="font-mono">{asked.replace(/(.{4})(?=.)/g, '$1 ')}</span>
        </div>
      )}
      {outcome && (
        <div className={`text-compact ${outcome === 'registered' ? 'text-app-text-muted' : 'text-red-500'}`} data-testid="passkey-outcome">
          {tr(`passkey.${outcome}`)}
        </div>
      )}
    </div>
  );
}
