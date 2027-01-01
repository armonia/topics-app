/** The two plans side by side, yours marked, then the licence you already hold. */
import '../../../lib/i18n-settings-parts-words';
import '../../../lib/i18n-people-words';
import { useState, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { Button } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import { SettingGroup } from '../../../ui/settings/SettingList';
import {
  chiaveMotivo, giorniAllaScadenza, mostraMotivo, POSTI_MAX_ACQUISTO, POSTI_MIN_ACQUISTO, scadenzaVicina, siPuoComprare,
} from '../../Settings/pianoState';
import { usePlan } from '../../Settings/usePlan';
import { Stepper } from '../../Shared/Stepper';
import { PreferenceRow } from '../../Sidebar/PreferenceRow';
import { useNow } from '../useNow';
import { GroupNotRead } from '../GroupNote';

export function PlanBlock() {
  const tr = useT();
  const now = useNow();
  const { plan, payment, failed, reload, seats, setSeats, token, setToken, errorKey, busy, copied, buy, install, remove, copyId } = usePlan();
  const [pasting, setPasting] = useState(false);
  const activate = () => { void install().then((done) => { if (done) setPasting(false); }); };

  if (!plan) {
    return (
      <SettingGroup title={tr('settingsPage.item.plan')}>
        <GroupNotRead state={failed ? 'failed' : 'reading'} reread={reload} testId="settings-plan" />
      </SettingGroup>
    );
  }
  const days = giorniAllaScadenza(plan.expiresAt, now);
  const team = plan.plan === 'team';
  const current = (
    <div data-testid="settings-plan-current" className="text-compact leading-4.5 text-app-text-secondary">
      <span className="block text-app-text">{tr(team ? 'plan.current.team' : 'plan.current.free', { posti: String(plan.seats) })}</span>
      <span className="block">{tr(plan.remoteAccess ? 'plan.remote.on' : 'plan.remote.off')}</span>
      {days !== null && scadenzaVicina(plan.expiresAt, now) && (
        <span data-testid="settings-plan-expiry" className="block text-app-text">{tr(days < 0 ? 'plan.expiredSince' : 'plan.expiresIn', { giorni: String(Math.abs(days)) })}</span>
      )}
      {mostraMotivo(plan.reason) && <span data-testid="settings-plan-reason" className="block text-app-text">{tr(chiaveMotivo(plan.reason))}</span>}
    </div>
  );
  return (
    <SettingGroup title={tr('settingsPage.item.plan')} plain>
      <div className="mb-3 grid gap-3 @lg:grid-cols-2">
        <PlanCard name={tr('settingsPeople.plan.free')} about={tr('settingsPeople.plan.free.about')} gives={['app', 'devices', 'agents'].map((k) => tr(`settingsPeople.plan.free.${k}`))} mine={!team}>
          {!team && current}
        </PlanCard>
        {(team || siPuoComprare(payment)) && (
          <PlanCard name={tr('settingsPeople.plan.team')} about={tr('settingsPeople.plan.team.about')} gives={['all', 'people', 'outside'].map((k) => tr(`settingsPeople.plan.team.${k}`))} mine={team}>
            {team ? current : (
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-compact text-app-text-secondary">{tr('plan.seatsLabel')}</span>
                <Stepper value={seats} min={POSTI_MIN_ACQUISTO} max={POSTI_MAX_ACQUISTO} step={1} ariaLabel={tr('plan.seatsLabel')} onChange={setSeats} testId="settings-plan-seats" />
                <Button variant="primary" className="ml-auto coarse:h-11" testId="settings-plan-buy" onClick={busy ? false : () => { void buy(); }}>{tr('settingsPeople.plan.upgrade')}</Button>
              </span>
            )}
          </PlanCard>
        )}
      </div>
      <div className="divide-y divide-app-border rounded-lg border border-app-border bg-surface">
      <div>
        <PreferenceRow label={tr('settingsPeople.plan.license')} hint={tr('settingsPeople.plan.licenseHint')}>
          <Button variant="outline" className="coarse:h-11" expanded={pasting} testId="settings-plan-paste" onClick={() => setPasting(!pasting)}>{tr('settingsPeople.plan.paste')}</Button>
        </PreferenceRow>
        {pasting && (
          <div className="flex items-center gap-2 px-3.5 pb-3 coarse:[&_input]:h-11 coarse:[&_input]:text-title">
            <TextField
              value={token} onChange={setToken} onEnter={activate} autoFocus verbatim mono
              ariaLabel={tr('plan.tokenLabel')} placeholder={tr('plan.tokenPlaceholder')} testId="settings-plan-token" className="min-w-0 flex-1"
            />
            <Button variant="outline" className="coarse:h-11" testId="settings-plan-activate" onClick={busy || !token.trim() ? false : activate}>{tr('settingsPeople.plan.activate')}</Button>
          </div>
        )}
      </div>
      {plan.installationId && (
        <PreferenceRow label={tr('settingsPeople.plan.id')} hint={<span className="block font-mono wrap-anywhere">{plan.installationId}</span>}>
          <Button variant="outline" className="coarse:h-11" label={tr('plan.copyId')} testId="settings-plan-copy" onClick={copyId}>{tr(copied ? 'profile.public.copied' : 'settingsPeople.plan.copy')}</Button>
        </PreferenceRow>
      )}
      {team && (
        <PreferenceRow label={tr('plan.remove')} hint={tr('settingsPeople.plan.removeHint')}>
          <Button variant="danger" className="coarse:h-11" label={tr('plan.remove')} testId="settings-plan-remove" onClick={busy ? false : () => { void remove(); }}>{tr('settingsPeople.plan.removeButton')}</Button>
        </PreferenceRow>
      )}
      {errorKey && <p role="alert" data-testid="settings-plan-error" className={`px-3.5 py-2.5 text-compact ${DANGER_TEXT}`}>{tr(errorKey)}</p>}
      </div>
    </SettingGroup>
  );
}

/** One plan: who it is for, what it gives, and at its foot your state or the way in. */
function PlanCard({ name, about, gives, mine, children }: { name: string; about: string; gives: string[]; mine: boolean; children: ReactNode }) {
  return (
    <div className={`flex min-w-0 flex-col rounded-lg bg-surface p-3.5 ring-inset ${mine ? 'ring-2 ring-primary' : 'ring-1 ring-app-border'}`}>
      <h3 className="text-body-lg font-semibold leading-5 text-app-text">{name}</h3>
      <p className="text-compact leading-4.5 text-app-text-secondary">{about}</p>
      <ul className="mb-4 mt-3 flex flex-col gap-1.5 text-prose text-app-text">
        {gives.map((line) => (
          <li key={line} className="flex gap-2"><Check size={14} aria-hidden="true" className="mt-0.5 flex-none text-emerald-600 dark:text-emerald-400" />{line}</li>
        ))}
      </ul>
      <div className="mt-auto">{children}</div>
    </div>
  );
}
