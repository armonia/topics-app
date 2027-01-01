/** Which version runs, the one gesture about updates, and the facts of the build. */
import '../../../lib/i18n-settings-parts-words';
import '../../../lib/i18n-settings-words';
import { useEffect, useRef, type ReactNode } from 'react';
import { useAppVersion } from '../../../hooks/useAppVersion';
import { useOnScreen } from '../../../hooks/useOnScreen';
import { useServiceWorkerUpdate } from '../../../hooks/useServiceWorkerUpdate';
import { useSystemStatus } from '../../../hooks/useSystemStatus';
import { useLocale, useT } from '../../../hooks/useT';
import { WARNING_TEXT } from '../../../lib/popoverStyles';
import { isDesktop } from '../../../lib/shell';
import { shouldWarnAboutSidecars, useSidecarIntegrity } from '../../../lib/sidecarIntegrity';
import { useUpdater } from '../../../lib/updater';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { PreferenceRow } from '../../Sidebar/PreferenceRow';
import { updateOffer, type UpdateOffer } from '../../Sidebar/updateOffer';
import { buildAge, platformLabel } from '../../Sidebar/versionFacts';
import { useNow } from '../useNow';
import { ShellFact } from './ShellFact';

export function VersionBlock() {
  const tr = useT();
  const locale = useLocale();
  const now = useNow();
  const { status: system } = useSystemStatus(true, 60000);
  const devReload = system?.server?.devReload;
  const { version, shellVersion, drift, devInstall, hmrAge, buildIso, buildSha } = useAppVersion(devReload);
  const updater = useUpdater();
  const { updateAvailable } = useServiceWorkerUpdate();
  const sidecars = useSidecarIntegrity();
  const offer = updateOffer({ available: updater.available, status: updater.status, swUpdate: updateAvailable, autoUpdate: !!devReload });
  const run: Record<NonNullable<UpdateOffer['action']>['run'], () => void> = {
    check: () => { void updater.check(); },
    download: () => { void updater.download(); },
    install: () => { void updater.install(); },
    reload: () => window.location.reload(),
  };
  const built = Date.parse(buildIso);
  const builtOn = Number.isFinite(built) ? new Date(built).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : '';
  const age = buildAge(buildIso, now, tr);
  const fact = (label: string, value: string, testId: string, mono = false) => (
    <PreferenceRow label={label} testId={testId}>
      <span className={`max-w-60 text-right text-compact text-app-text-secondary wrap-anywhere ${mono ? 'font-mono' : 'tabular-nums'}`}>{value || '-'}</span>
    </PreferenceRow>
  );
  const warning = (testId: string, title: string, body: ReactNode) => (
    <p data-testid={testId} className={`px-3.5 py-2.5 text-compact ${WARNING_TEXT}`}><span className="font-semibold">{title}</span> {body}</p>
  );

  // While this block is in sight it IS the update's surface: `UpdaterToast`
  // steps aside instead of asking the same thing beside it. In sight and not
  // mounted: a page kept alive behind another tab must not silence the notice.
  const area = useRef<HTMLDivElement>(null);
  const seen = useOnScreen(area, false);
  useEffect(() => {
    if (!seen) return;
    const say = (open: boolean) => { window.dispatchEvent(new CustomEvent('topics:version-popover', { detail: { open } })); };
    say(true);
    return () => say(false);
  }, [seen]);

  return (
    <div ref={area}>
    <SettingGroup title={tr('settingsPage.item.version')}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-4">
        <span aria-hidden="true" className="flex h-14 w-14 flex-none items-center justify-center rounded-xl bg-primary text-title font-bold text-on-primary">T</span>
        <div className="min-w-40 flex-1">
          <p data-testid="settings-version" className="text-title font-semibold tabular-nums text-app-text">Topics {version}</p>
          <p data-testid="settings-update-state" role="status" className="text-compact leading-4.5 text-app-text-secondary">
            {offer.text ? tr(offer.text.key, offer.text.params) : offer.kind === 'web-ready' ? tr('settingsHelp.swWaiting') : tr('settingsHelp.notChecked')}
          </p>
        </div>
        {offer.action && (
          <Button
            variant={offer.action.run === 'check' ? 'outline' : 'primary'} className="coarse:h-11"
            testId="settings-update-action" onClick={run[offer.action.run]}
          >
            {tr(offer.action.labelKey)}
          </Button>
        )}
      </div>
      {drift && warning('settings-version-drift', tr('version.drift'), tr('version.driftDetail', { bundle: drift.bundle, repo: drift.repo }))}
      {shouldWarnAboutSidecars(sidecars) && warning('settings-version-incomplete', tr('version.incompleteInstall'), tr('version.incompleteInstallDetail', { names: (sidecars?.bad ?? []).join(', ') }))}
      {devInstall && (
        <PreferenceRow label={tr('settingsHelp.devInstall')} hint={`${tr('settingsHelp.devInstallHint')}.${hmrAge ? tr('statusBar.lastCodeUpdateAgo', { t: hmrAge }) : ''}`} testId="settings-version-dev">{null}</PreferenceRow>
      )}
      {fact(tr('version.builtAt'), age ? `${builtOn} (${age})` : builtOn, 'settings-version-built')}
      {buildSha && fact(tr('settingsHelp.build'), buildSha, 'settings-version-build', true)}
      {fact(tr('version.platform'), `${platformLabel()}${isDesktop ? ' · desktop' : ''}`, 'settings-version-platform')}
      <ShellFact version={version} shellVersion={shellVersion} desktop={isDesktop} />
    </SettingGroup>
    </div>
  );
}
