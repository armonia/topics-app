/**
 * HEALTH: the problems found, one per line with the way to where each is fixed,
 * then what answers as it should. Two readings stand behind it: the checks on
 * the agents and the state of the services of this installation.
 */
import { useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import { useLocale, useT } from '../../../hooks/useT';
import { useSystemHealth as useServices } from '../../../hooks/useSystemHealth';
import { useSystemStatus } from '../../../hooks/useSystemStatus';
import { useSystemHealth } from '../../../state/systemHealth';
import { Button } from '../../../ui/primitives/Button';
import { LoadingState } from '../../../ui/primitives/States';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { healthReason } from '../../../lib/healthReason';
import { NotRead } from '../../Shared/NotRead';
import { healthSentence } from '../../System/healthSentence';
import { openHealthTarget } from '../../System/openHealthTarget';
import { healthTarget } from '../../System/systemNav';
import { jumpToPart } from './jumpToPart';
import { Said } from './rows';

const DOT = { error: 'bg-red-500', warning: 'bg-amber-500' } as const;

function Problem({ severity, title, detail, action, testId }: {
  severity: keyof typeof DOT;
  title: string;
  detail?: React.ReactNode;
  action?: React.ReactNode;
  testId: string;
}) {
  return (
    <div data-testid={testId} data-severity={severity} className="flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5">
      <span className={`h-2 w-2 flex-none rounded-full ${DOT[severity]}`} aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-56">
        <p className="break-words text-prose leading-5 text-app-text">{title}</p>
        {detail && <div className="break-words text-compact leading-4.5 text-app-text-secondary">{detail}</div>}
      </div>
      {action}
    </div>
  );
}

export function HealthPart({ seen }: { seen: boolean }) {
  const tr = useT();
  const locale = useLocale();
  const { problems, failed, reload } = useSystemHealth();
  const services = useServices(seen, 30_000);
  const { status, refresh: rereadStatus } = useSystemStatus(seen, 60_000);
  const [checking, setChecking] = useState(false);
  const recheck = () => {
    setChecking(true);
    void Promise.all([reload(), services.refresh(), rereadStatus()]).finally(() => setChecking(false));
  };
  const subsystems = services.health?.subsystems ?? [];
  const broken = subsystems.filter((s) => s.state === 'error' || s.state === 'warn');
  const fine = subsystems.filter((s) => s.state === 'ok' || s.state === 'off');
  const unpriced = status?.server.unpricedModels ?? [];
  // Said only once both readings have answered: a service not read yet is not a fine one.
  const clear = problems !== null && !!services.health && problems.length === 0 && broken.length === 0 && unpriced.length === 0;
  const checkedAt = services.health ? new Date(services.health.checkedAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : null;

  return (
    <div className="flex flex-col gap-7">
      <SettingGroup
        title={tr('settingsPage.item.health')}
        description={checkedAt ? tr('settingsSystem.health.checked', { time: checkedAt }) : undefined}
        actions={(
          <Button variant="outline" size="compact" icon={RefreshCw} className="coarse:h-11" testId="settings-health-recheck" onClick={checking ? false : recheck}>
            {tr('settingsSystem.health.recheck')}
          </Button>
        )}
      >
        {problems === null && (failed
          ? <NotRead source={{ state: 'failed', reread: recheck }} testId="settings-health-retry" />
          : <LoadingState compact lines={1} title={tr('freshness.reading')} />)}
        {clear && (
          <p data-testid="settings-health-clear" className="flex items-center gap-3 px-3.5 py-3 text-prose text-app-text">
            <Check size={14} className="flex-none text-app-text-secondary" aria-hidden="true" />{tr('settingsSystem.health.clear')}
          </p>
        )}
        {problems?.map((p) => (
          <Problem
            key={p.id} testId="settings-health-problem" severity={p.severity} title={healthSentence(tr, p)}
            action={(
              <Button
                variant="outline" size="compact" className="coarse:h-11" testId="settings-health-open"
                onClick={() => {
                  const target = healthTarget(p.destination);
                  // The figures are on this very page.
                  if (target.kind === 'performance') jumpToPart('performance'); else openHealthTarget(target);
                }}
              >
                {tr('settingsSystem.health.open')}
              </Button>
            )}
          />
        ))}
        {broken.map((s) => (
          <Problem
            key={s.id} testId={`settings-health-service-${s.id}`} severity={s.state === 'error' ? 'error' : 'warning'}
            title={`${tr(`systemHealth.name.${s.id}`)}: ${healthReason(s, tr)}`}
            detail={(
              <>
                <p>{tr(`systemHealth.action.${s.reason}`, s.params)}</p>
                {s.lastError && <p>{tr('systemHealth.lastError', { message: s.lastError.message, at: new Date(s.lastError.at).toLocaleString(locale) })}</p>}
              </>
            )}
          />
        ))}
        {unpriced.length > 0 && (
          <Problem testId="settings-health-unpriced" severity="warning" title={tr('settingsSystem.health.unpriced', { names: unpriced.join(', ') })} detail={tr('settingsSystem.health.unpricedHint')} />
        )}
        {services.error && !services.health && (
          <NotRead source={{ state: 'failed', reread: services.refresh }} title={tr('settingsSystem.retry.servicesFailed')} testId="settings-health-services-retry" />
        )}
        {problems !== null && !services.health && !services.error && <Said>{tr('freshness.reading')}</Said>}
      </SettingGroup>
      {fine.length > 0 && (
        <SettingGroup title={tr('settingsSystem.health.fine')}>
          <ul data-testid="settings-health-fine" className="grid gap-px overflow-hidden rounded-lg bg-app-border @xl:grid-cols-2">
            {fine.map((s) => (
              <li key={s.id} data-testid={`settings-health-ok-${s.id}`} data-state={s.state} className="flex min-w-0 items-center gap-3 bg-surface px-3.5 py-2.5">
                <Check size={14} className={`flex-none ${s.state === 'off' ? 'text-app-text-muted' : 'text-emerald-600 dark:text-emerald-400'}`} aria-hidden="true" />
                <span className="min-w-0">
                  <span className="block text-prose text-app-text">{tr(`systemHealth.name.${s.id}`)}</span>
                  <span className="block break-words text-compact text-app-text-secondary">{healthReason(s, tr)}</span>
                </span>
              </li>
            ))}
            {/* The last cell of an odd list, so the hairline grid does not show a grey hole. */}
            {fine.length % 2 === 1 && <li aria-hidden="true" className="hidden bg-surface @xl:block" />}
          </ul>
        </SettingGroup>
      )}
    </div>
  );
}
