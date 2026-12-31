/** Pairing a node where the list is: its address, the code to read there, the verdict. Then the hosting providers' tokens. */
import '../../../lib/i18n-settings-words';
import { useState } from 'react';
import { useT } from '../../../hooks/useT';
import type { MachineOverview } from '../../../../../shared/machine-overview';
import { Button } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import { sendProviderToken, useNodePairing } from '../../Settings/useNodePairing';
import { TOUCH } from '../EntryRow';

const FIELD = 'min-w-0 flex-1 basis-48 coarse:[&_input]:h-11';

export function PairMachine({ onClose }: { onClose: () => void }) {
  const t = useT();
  const pair = useNodePairing();
  return (
    <div data-testid="settings-node-pair" className="flex flex-col gap-2 px-3.5 py-3 text-compact text-app-text">
      <p className="text-app-text-secondary">{t('settings.machines.pair.blurb')}</p>
      {pair.phase === 'address' && (
        <div data-testid="node-pair-address" className="flex flex-wrap items-end gap-2">
          <TextField
            label={t('settings.machines.pair.address')} value={pair.address} onChange={pair.setAddress} onEnter={() => void pair.start()}
            placeholder={t('settings.machines.pair.addressPlaceholder')} verbatim autoFocus testId="node-pair-url" className={FIELD}
          />
          <Button variant="primary" className={TOUCH} testId="node-pair-start" onClick={pair.busy || !pair.address.trim() ? false : () => void pair.start()}>{t('settings.machines.pair.add')}</Button>
          <Button variant="ghost" className={TOUCH} onClick={onClose}>{t('sdev.cancel')}</Button>
        </div>
      )}
      {pair.error && <p data-testid="node-pair-error" role="alert" className="text-red-700 dark:text-red-400">{pair.error}</p>}
      {pair.phase === 'code' && pair.pairing && (
        <div data-testid="node-pair-code" className="flex flex-col items-start gap-2">
          <p>{t('settings.machines.pair.codeIntro')}</p>
          <p className="font-mono text-headline tracking-[0.3em]">{pair.pairing.code}</p>
          <p className="text-app-text-secondary">{t('settings.machines.pair.codeWait')}</p>
          <Button variant="outline" className={TOUCH} onClick={pair.restart}>{t('settings.machines.pair.cancel')}</Button>
        </div>
      )}
      {pair.phase === 'outcome' && pair.outcome && (
        <div data-testid="node-pair-outcome" className="flex flex-col items-start gap-2">
          <p>
            {pair.outcome.state === 'approved'
              ? t('settings.machines.pair.approved', { name: pair.outcome.name ?? pair.address.trim() })
              : t(pair.outcome.state === 'denied' ? 'settings.machines.pair.denied' : 'settings.machines.pair.expired')}
          </p>
          <Button variant="outline" className={TOUCH} onClick={pair.outcome.state === 'approved' ? onClose : pair.restart}>
            {t(pair.outcome.state === 'approved' ? 'settings.machines.pair.close' : 'settings.machines.pair.again')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function ProviderTokenRows({ overview }: { overview: MachineOverview | null }) {
  const providers = overview?.providers ?? [];
  if (providers.length === 0) return null;
  return (
    <div data-testid="provider-tokens" className="divide-y divide-app-border">
      {providers.map((p) => <TokenRow key={p.id} id={p.id} label={p.label} configured={p.configured} />)}
    </div>
  );
}

/** An empty field saved removes the token. */
function TokenRow({ id, label, configured }: { id: string; label: string; configured: boolean }) {
  const t = useT();
  const [value, setValue] = useState('');
  const [saved, setSaved] = useState(false);
  const send = async () => {
    const token = value.trim() === '' ? null : value;
    const ok = await sendProviderToken(id, token);
    setSaved(ok && token !== null);
    setValue('');
  };
  return (
    <div className="flex flex-wrap items-center gap-2 px-3.5 py-2">
      <span className="min-w-0 flex-1 basis-32 text-prose text-app-text">
        {t('sdev.tokens', { name: label })}
        {(configured || saved) && <span className="ml-2 text-compact text-app-text-secondary" data-testid={`provider-token-set-${id}`}>{t('settings.machines.provider.set')}</span>}
      </span>
      <TextField type="password" value={value} onChange={setValue} onEnter={() => void send()} ariaLabel={t('sdev.tokens', { name: label })} placeholder={t('settings.machines.provider.placeholder')} testId={`provider-token-${id}`} className={FIELD} />
      <Button variant="outline" className={TOUCH} onClick={() => void send()}>{t('settings.machines.provider.save')}</Button>
    </div>
  );
}
