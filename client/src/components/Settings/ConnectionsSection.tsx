import '../../lib/i18n-settings-words';
import { useState } from 'react';
import { Check, Plus, RefreshCw, X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { connectionsApi, type ConnectionRow } from '../../lib/api';
import { needsSignature } from '../../lib/apiConnections';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { Select } from '../Shared/Select';
import { Tabs } from '../../ui/primitives/Tabs';
import { PasteConnections } from './PasteConnections';
import { connectionTone, connectionWhen, nextConnectionRound, useConnections } from './useConnections';
import { Spinner } from '../Shared/Spinner';

/**
 * ACCESS: the one list of every login and token the system depends on, with
 * its state, the time of the last check and a Renew button (card 3f468723).
 * It shows state only: the secrets stay where they live.
 */
/** A command as typed: words split on spaces, no shell and no quoting. */
const argv = (line: string): string[] => line.trim().split(/\s+/).filter(Boolean);

const KINDS: ConnectionRow['kind'][] = ['cli-token', 'browser-session', 'oauth'];

/** Adds rows, one by hand or a pasted list: names, kinds and commands, never a secret. */
export function AddConnectionForm({ existingNames, onAdded }: { existingNames: string[]; onAdded: (row: ConnectionRow) => void }) {
  const t = useT();
  const [mode, setMode] = useState<'one' | 'list'>('one');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ConnectionRow['kind']>('cli-token');
  const [check, setCheck] = useState('');
  const [renewCmd, setRenewCmd] = useState('');
  const [site, setSite] = useState('');
  const [account, setAccount] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = name.trim() !== '' && argv(check).length > 0 && argv(renewCmd).length > 0 && (kind !== 'browser-session' || site.trim() !== '');

  const submit = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setError(null);
    try {
      const row = await connectionsApi.add({
        name: name.trim(), kind, checkCommand: argv(check), renewCommand: argv(renewCmd),
        ...(kind === 'browser-session' ? { site: site.trim() } : {}),
        ...(account.trim() ? { account: account.trim() } : {}),
      });
      onAdded(row);
      setName(''); setCheck(''); setRenewCmd(''); setSite(''); setAccount('');
    } catch (err) {
      setError(needsSignature(err) ? 'connections.needsSignature' : 'connections.add.failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 p-3" data-testid="connection-add-form">
      <h3 className="text-prose font-medium">{t('connections.add.title')}</h3>
      <Tabs value={mode} onChange={setMode} ariaLabel={t('connections.add.title')}
        options={[{ value: 'one', label: t('connections.add.one') }, { value: 'list', label: t('connections.paste.tab') }]} />
      {/* Both stay mounted: switching never loses what was typed. */}
      <form className={mode === 'one' ? 'flex flex-col gap-2' : 'hidden'} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <TextField label={t('connections.add.name')} value={name} onChange={setName} testId="connection-add-name" />
        <div className="flex flex-col gap-0.5 text-mini text-app-text-secondary">{t('connections.add.kind')}
          <Select ariaLabel={t('connections.add.kind')} value={kind} onChange={(v) => setKind(v as ConnectionRow['kind'])} testId="connection-add-kind"
            options={KINDS.map((k) => ({ value: k, label: t(`connections.kind.${k}`) }))} />
        </div>
        {kind === 'browser-session' && <TextField label={t('connections.add.site')} value={site} onChange={setSite} hint={t('connections.add.siteHint')} testId="connection-add-site" />}
        <TextField label={t('connections.add.check')} value={check} onChange={setCheck} hint={t('connections.add.commandHint')} testId="connection-add-check" />
        <TextField label={t('connections.add.renew')} value={renewCmd} onChange={setRenewCmd} testId="connection-add-renew" />
        <TextField label={t('connections.add.account')} value={account} onChange={setAccount} testId="connection-add-account" />
        {error && <p className="text-mini text-red-500" role="alert">{t(error)}</p>}
        <div>
          <Button size="sm" variant="primary" icon={Plus} onClick={ready && !saving ? () => void submit() : false} testId="connection-add-submit">
            {t('connections.add.submit')}
          </Button>
        </div>
      </form>
      <div className={mode === 'list' ? undefined : 'hidden'}>
        <PasteConnections existingNames={existingNames} onAdded={onAdded} />
      </div>
    </div>
  );
}

export function ConnectionsSection() {
  const t = useT();
  const { rows, failed, busy, requests, answering, answerFailed, renewRefused, renew, answer, added } = useConnections();

  const banner = requests.length > 0 && (
    <ul className="flex flex-col gap-2 p-3" data-testid="connection-requests">
      {requests.map((q) => (
        <li key={q.id} className="flex flex-col gap-2 rounded-md border border-red-500/40 bg-red-500/5 p-3" data-testid="connection-request" role="alert">
          <div className="text-prose font-medium">
            {q.account ? t('connections.request.titleAccount', { service: q.service, account: q.account }) : t('connections.request.title', { service: q.service })}
          </div>
          <div className="text-mini text-app-text-secondary">{t('connections.request.hint')}</div>
          {answerFailed?.id === q.id && <div className="text-mini text-red-500">{t(answerFailed.key)}</div>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" icon={Check} onClick={answering === q.id ? false : () => void answer(q.id, 'approve')} testId="connection-request-approve">
              {t('connections.request.approve')}
            </Button>
            <Button size="sm" variant="danger" icon={X} onClick={answering === q.id ? false : () => void answer(q.id, 'refuse')} testId="connection-request-refuse">
              {t('connections.request.refuse')}
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );

  if (failed && !rows) return <p className="p-3 text-prose text-red-500" role="alert">{t('connections.error')}</p>;
  if (!rows) return <div className="p-3"><Spinner /></div>;
  // One tree for the empty and the filled list: the form keeps its place, so
  // its state survives the first row it adds.
  return (
    <>
    {rows.length > 0 && banner}
    {rows.length === 0 ? (
      <p className="p-3 text-prose text-app-text-secondary" data-testid="connections-empty">{t('connections.empty')}</p>
    ) : (
      <ul className="flex flex-col divide-y divide-app-border" data-testid="connections-list">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-col gap-1 px-3 py-2" data-testid="connection-row" data-status={r.status}>
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1 break-words text-prose font-medium">{r.name}</div>
              <Button
                size="sm"
                icon={RefreshCw}
                onClick={busy === r.id ? false : () => void renew(r.id)}
                testId="connection-renew"
              >
                {busy === r.id ? t('connections.renewing') : t('connections.renew')}
              </Button>
            </div>
            {renewRefused === r.id && <div className="text-mini text-red-500" role="alert">{t('connections.needsSignature')}</div>}
            <div className={`break-words text-mini ${connectionTone(r.status)}`} data-testid="connection-status">
              {t(`connections.status.${r.status}`, { t: r.status === 'expired' ? nextConnectionRound(r) : connectionWhen(r.expiresAt) })}
            </div>
            <div className="break-words text-mini text-app-text-secondary">
              {t(`connections.kind.${r.kind}`)}{r.account ? ` · ${r.account}` : ''}{r.usedBy ? ` · ${r.usedBy}` : ''}
            </div>
            <div className="break-words text-mini text-app-text-secondary" data-testid="connection-last-check">
              {r.lastCheckAt ? t('connections.lastCheck', { t: connectionWhen(r.lastCheckAt) }) : t('connections.neverChecked')}
            </div>
          </li>
        ))}
      </ul>
    )}
    <AddConnectionForm existingNames={rows.map((r) => r.name)} onAdded={added} />
    </>
  );
}
