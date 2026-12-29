import '../../lib/i18n-settings-words';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Plus, RefreshCw, X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { connectionsApi, type ConnectionAnswer, type ConnectionRequest, type ConnectionRow } from '../../lib/api';
import { needsSignature } from '../../lib/apiConnections';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { Select } from '../Shared/Select';
import { Tabs } from '../../ui/primitives/Tabs';
import { PasteConnections } from './PasteConnections';
import { CONNECTION_ROUND_MS } from '../../../../shared/connections';
import { Spinner } from '../Shared/Spinner';

/**
 * ACCESS: the one list of every login and token the system depends on, with
 * its state, the time of the last check and a Renew button (card 3f468723).
 * It shows state only: the secrets stay where they live.
 */
const TONE: Record<ConnectionRow['status'], string> = {
  valid: 'text-app-text-secondary',
  expiring: 'text-app-text-secondary',
  expired: 'text-amber-500',
  'needs-person': 'text-red-500',
  unknown: 'text-app-text-secondary',
};

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '';
}

/** The time the next round will try again: the last check plus one round. */
function nextRound(row: ConnectionRow): string {
  return row.lastCheckAt ? when(new Date(Date.parse(row.lastCheckAt) + CONNECTION_ROUND_MS).toISOString()) : '';
}

/** A command as typed: words split on spaces, no shell and no quoting. */
const argv = (line: string): string[] => line.trim().split(/\s+/).filter(Boolean);

const KINDS: ConnectionRow['kind'][] = ['cli-token', 'browser-session', 'oauth'];

/** Adds rows, one by hand or a pasted list: names, kinds and commands, never a secret. */
function AddConnectionForm({ existingNames, onAdded }: { existingNames: string[]; onAdded: (row: ConnectionRow) => void }) {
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
  const [rows, setRows] = useState<ConnectionRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [requests, setRequests] = useState<ConnectionRequest[]>([]);
  const [answering, setAnswering] = useState<string | null>(null);
  const [answerFailed, setAnswerFailed] = useState<{ id: string; key: string } | null>(null);
  const [renewRefused, setRenewRefused] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    connectionsApi.list()
      .then((r) => { if (alive.current) setRows(r); })
      .catch(() => { if (alive.current) setFailed(true); });
    // The requests are a second read: a failure leaves the list usable.
    connectionsApi.requests()
      .then((r) => { if (alive.current) setRequests(r); })
      .catch(() => {});
    return () => { alive.current = false; };
  }, []);

  const renew = useCallback(async (id: string) => {
    setBusy(id);
    setRenewRefused(null);
    try {
      const next = await connectionsApi.renew(id);
      if (alive.current) setRows((cur) => (cur ?? []).map((r) => (r.id === id ? next : r)));
    } catch (err) {
      if (!alive.current) return;
      if (needsSignature(err)) setRenewRefused(id);
      else setFailed(true);
    } finally {
      if (alive.current) setBusy(null);
    }
  }, []);

  const answer = useCallback(async (id: string, choice: ConnectionAnswer) => {
    setAnswering(id);
    setAnswerFailed(null);
    try {
      const out = await connectionsApi.answer(id, choice);
      if (!alive.current) return;
      // Approve that did not fix it leaves the request pending: it stays on screen.
      if (out.request.status !== 'pending') setRequests((cur) => cur.filter((r) => r.id !== id));
      else setAnswerFailed({ id, key: 'connections.request.failed' });
      if (out.connection) setRows((cur) => (cur ?? []).map((r) => (r.id === out.connection!.id ? out.connection! : r)));
    } catch (err) {
      if (alive.current) setAnswerFailed({ id, key: needsSignature(err) ? 'connections.needsSignature' : 'connections.request.failed' });
    } finally {
      if (alive.current) setAnswering(null);
    }
  }, []);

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
            <div className={`break-words text-mini ${TONE[r.status]}`} data-testid="connection-status">
              {t(`connections.status.${r.status}`, { t: r.status === 'expired' ? nextRound(r) : when(r.expiresAt) })}
            </div>
            <div className="break-words text-mini text-app-text-secondary">
              {t(`connections.kind.${r.kind}`)}{r.account ? ` · ${r.account}` : ''}{r.usedBy ? ` · ${r.usedBy}` : ''}
            </div>
            <div className="break-words text-mini text-app-text-secondary" data-testid="connection-last-check">
              {r.lastCheckAt ? t('connections.lastCheck', { t: when(r.lastCheckAt) }) : t('connections.neverChecked')}
            </div>
          </li>
        ))}
      </ul>
    )}
    <AddConnectionForm existingNames={rows.map((r) => r.name)} onAdded={(row) => setRows((cur) => [...(cur ?? []), row])} />
    </>
  );
}
