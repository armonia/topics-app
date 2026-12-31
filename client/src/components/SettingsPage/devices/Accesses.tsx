/** The logins and tokens the system depends on: the request that waits first, then each one with its state and «Renew». */
import '../../../lib/i18n-settings-words';
import { useState } from 'react';
import { Check, KeyRound, Plus, RefreshCw, X } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { Button } from '../../../ui/primitives/Button';
import { NotRead } from '../../Shared/NotRead';
import { AddConnectionForm } from '../../Settings/ConnectionsSection';
import { connectionTone, connectionWhen, nextConnectionRound, useConnections } from '../../Settings/useConnections';
import { EmptyLine, EntryRow, TOUCH } from '../EntryRow';

export function Accesses() {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const { rows, failed, busy, requests, answering, answerFailed, renewRefused, renew, answer, added, reread } = useConnections();
  return (
    <SettingGroup
      plain
      title={t('settingsPage.item.accesses')}
      description={t('sdev.accesses.desc')}
      actions={<Button variant="outline" icon={Plus} className={TOUCH} expanded={adding} testId="settings-access-add" onClick={rows ? () => setAdding((v) => !v) : false}>{t('sdev.accesses.add')}</Button>}
    >
      <div data-testid="settings-accesses" className="min-w-0 divide-y divide-app-border rounded-lg border border-app-border bg-surface">
        {requests.map((q) => (
          <div key={q.id} data-testid="connection-request" role="alert" className="bg-red-500/5">
            <EntryRow
              icon={KeyRound}
              title={q.account ? t('connections.request.titleAccount', { service: q.service, account: q.account }) : t('connections.request.title', { service: q.service })}
              sub={<>{t('connections.request.hint')}{answerFailed?.id === q.id && <span className="block text-red-700 dark:text-red-400">{t(answerFailed.key)}</span>}</>}
            >
              <Button variant="primary" icon={Check} className={TOUCH} onClick={answering === q.id ? false : () => void answer(q.id, 'approve')} testId="connection-request-approve">{t('connections.request.approve')}</Button>
              <Button variant="danger" icon={X} className={TOUCH} onClick={answering === q.id ? false : () => void answer(q.id, 'refuse')} testId="connection-request-refuse">{t('connections.request.refuse')}</Button>
            </EntryRow>
          </div>
        ))}
        {!rows && <NotRead source={{ state: failed ? 'failed' : 'reading', reread }} title={failed ? t('connections.error') : undefined} testId="settings-accesses-retry" />}
        {rows?.length === 0 && <EmptyLine testId="connections-empty">{t('sdev.accesses.empty')}</EmptyLine>}
        {rows?.map((r) => (
          <div key={r.id} data-testid="connection-row" data-status={r.status}>
            <EntryRow
              icon={KeyRound}
              title={<span className="min-w-0 break-all">{r.name}</span>}
              sub={(
                <>
                  <span className={`block ${connectionTone(r.status)}`} data-testid="connection-status">
                    {t(`connections.status.${r.status}`, { t: r.status === 'expired' ? nextConnectionRound(r) : connectionWhen(r.expiresAt) })}
                  </span>
                  <span className="block">{t(`connections.kind.${r.kind}`)}{r.account ? ` · ${r.account}` : ''}{r.usedBy ? ` · ${r.usedBy}` : ''}</span>
                  <span className="block" data-testid="connection-last-check">{r.lastCheckAt ? t('connections.lastCheck', { t: connectionWhen(r.lastCheckAt) }) : t('connections.neverChecked')}</span>
                  {renewRefused === r.id && <span className="block text-red-700 dark:text-red-400" role="alert">{t('connections.needsSignature')}</span>}
                </>
              )}
            >
              <Button variant={r.status === 'needs-person' ? 'primary' : 'outline'} icon={RefreshCw} className={TOUCH} label={`${t('connections.renew')} ${r.name}`} testId="connection-renew" onClick={busy === r.id ? false : () => void renew(r.id)}>
                {busy === r.id ? t('connections.renewing') : t('connections.renew')}
              </Button>
            </EntryRow>
          </div>
        ))}
        {adding && rows && <AddConnectionForm existingNames={rows.map((r) => r.name)} onAdded={added} />}
      </div>
    </SettingGroup>
  );
}
