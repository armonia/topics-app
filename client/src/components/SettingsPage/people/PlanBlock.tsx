/** The plan, as rows: what you have, how to move up, the licence you already hold. */
import '../../../lib/i18n-people-words';
import { useState } from 'react';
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
  return (
    <SettingGroup title={tr('settingsPage.item.plan')}>
      <PreferenceRow
        testId="settings-plan-current"
        label={tr(plan.plan === 'team' ? 'plan.current.team' : 'plan.current.free', { posti: String(plan.seats) })}
        hint={(
          <>
            <span className="block">{tr(plan.remoteAccess ? 'plan.remote.on' : 'plan.remote.off')}</span>
            {days !== null && scadenzaVicina(plan.expiresAt, now) && (
              <span data-testid="settings-plan-expiry" className="block text-app-text">{tr(days < 0 ? 'plan.expiredSince' : 'plan.expiresIn', { giorni: String(Math.abs(days)) })}</span>
            )}
            {mostraMotivo(plan.reason) && <span data-testid="settings-plan-reason" className="block text-app-text">{tr(chiaveMotivo(plan.reason))}</span>}
          </>
        )}
      >
        {null}
      </PreferenceRow>
      {siPuoComprare(payment) && plan.plan !== 'team' && (
        <PreferenceRow wide label={tr('settingsPeople.plan.upgrade')} hint={tr('settingsPeople.plan.upgradeHint')}>
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-compact text-app-text-secondary">{tr('plan.seatsLabel')}</span>
            <Stepper value={seats} min={POSTI_MIN_ACQUISTO} max={POSTI_MAX_ACQUISTO} step={1} ariaLabel={tr('plan.seatsLabel')} onChange={setSeats} testId="settings-plan-seats" />
            <Button variant="primary" className="coarse:h-11" testId="settings-plan-buy" onClick={busy ? false : () => { void buy(); }}>{tr('plan.subscribe')}</Button>
          </span>
        </PreferenceRow>
      )}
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
      {plan.plan === 'team' && (
        <PreferenceRow label={tr('plan.remove')} hint={tr('settingsPeople.plan.removeHint')}>
          <Button variant="danger" className="coarse:h-11" label={tr('plan.remove')} testId="settings-plan-remove" onClick={busy ? false : () => { void remove(); }}>{tr('settingsPeople.plan.removeButton')}</Button>
        </PreferenceRow>
      )}
      {errorKey && <p role="alert" data-testid="settings-plan-error" className={`px-3.5 py-2.5 text-compact ${DANGER_TEXT}`}>{tr(errorKey)}</p>}
    </SettingGroup>
  );
}
