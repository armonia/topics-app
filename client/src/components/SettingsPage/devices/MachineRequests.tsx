/** A computer asking to work with this one (a folder and an identity are chosen before allowing), and the authorizations still open. */
import '../../../lib/i18n-share-words';
import '../../../lib/i18n-settings-words';
import { Server, ShieldCheck } from 'lucide-react';
import { useLocale, useT } from '../../../hooks/useT';
import { friendlyModelLabel } from '../../../lib/modelLabel';
import { Button } from '../../../ui/primitives/Button';
import { Select } from '../../Shared/Select';
import { delegatedAuthorizationActor, type DelegatedMachineRequest } from '../../Settings/delegatedMachineAccess';
import type { useRemoteNodeRequests } from '../../Settings/useRemoteNodeRequests';
import { EntryRow, TOUCH } from '../EntryRow';

type Remote = ReturnType<typeof useRemoteNodeRequests>;

export function PendingRequest({ request, remote }: { request: DelegatedMachineRequest; remote: Remote }) {
  const t = useT();
  const chosen = remote.selection[request.id] ?? { projectId: '', personId: '' };
  const choose = (next: { projectId: string; personId: string }) => remote.setSelection((current) => ({ ...current, [request.id]: next }));
  const who = request.originName ?? request.requestedBy ?? t('settings.machines.remote.otherComputer');
  const what = [
    request.subjectName,
    request.repositoryName ?? request.repositoryKey,
    request.model && friendlyModelLabel(request.model),
    request.effort,
    request.maxDurationMinutes && t('share.agentStart.minutes', { n: request.maxDurationMinutes }),
  ].filter(Boolean).join(' · ');
  const busy = remote.busy === request.id;
  return (
    <div data-testid="remote-node-request">
      <EntryRow
        icon={Server}
        title={t('sdev.request.title', { name: who })}
        sub={(
          <>
            {request.code && <span className="block">{t('sdev.request.code', { code: request.code })}</span>}
            {what && <span className="block">{what}</span>}
            <span className="block">{t(request.purpose === 'catalog' ? 'settings.machines.remote.catalogScope' : 'settings.machines.remote.scope')}</span>
            <span className="mt-2 flex flex-wrap gap-2">
              <Select value={chosen.projectId} options={remote.projectOptions} onChange={(projectId) => choose({ ...chosen, projectId })} ariaLabel={t('settings.machines.remote.checkout')} placeholder={t('settings.machines.remote.chooseCheckout')} className="max-w-56" />
              <Select value={chosen.personId} options={remote.ownerOptions} onChange={(personId) => choose({ ...chosen, personId })} ariaLabel={t('settings.machines.remote.identity')} placeholder={t('settings.machines.remote.chooseIdentity')} className="max-w-56" />
            </span>
          </>
        )}
      >
        <Button variant="outline" className={TOUCH} testId="remote-node-deny" onClick={busy ? false : () => void remote.decide(request, false)}>{t('settings.machines.remote.deny')}</Button>
        <Button variant="primary" className={TOUCH} testId="remote-node-approve" onClick={busy || !chosen.projectId || !chosen.personId ? false : () => void remote.decide(request, true)}>{t('settings.machines.remote.approve')}</Button>
      </EntryRow>
    </div>
  );
}

export function Authorizations({ remote }: { remote: Remote }) {
  const t = useT();
  const locale = useLocale();
  return (
    <div data-testid="remote-node-authorizations" className="mt-3">
      <h3 className="mb-1.5 text-compact font-medium text-app-text-secondary">{t('settings.machines.remote.activeHeading')}</h3>
      <ul className="divide-y divide-app-border rounded-lg border border-app-border bg-surface">
        {remote.active.map((request) => {
          const actor = delegatedAuthorizationActor(request) ?? t('settings.machines.remote.otherComputer');
          const until = request.state === 'approved'
            ? t('settings.machines.remote.activating')
            : request.expiresAt
              ? t('settings.machines.remote.expiresAt', { when: new Intl.DateTimeFormat(locale === 'it' ? 'it-IT' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(request.expiresAt)) })
              : '';
          const second = [
            request.model ? friendlyModelLabel(request.model) : '',
            request.effort ?? '',
            request.maxDurationMinutes ? t('share.agentStart.minutes', { n: request.maxDurationMinutes }) : '',
            until,
          ].filter(Boolean).join(' · ');
          return (
            <li key={request.id} data-testid="remote-node-authorization">
              <EntryRow icon={ShieldCheck} title={`${actor} · ${request.repositoryName ?? request.repositoryKey ?? ''}`} sub={second}>
                <Button variant="danger" className={TOUCH} onClick={remote.busy === request.id ? false : () => void remote.revoke(request)}>{t('settings.machines.remote.revoke')}</Button>
              </EntryRow>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
