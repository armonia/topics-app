/** «Aspetto»: every choice about the look is made on a picture of the app that changes with it. */
import { useEffect, useState, type ReactNode } from 'react';
import type { AppSettings, ThemeMode } from '../../types';
import { DEFAULT_SETTINGS } from '../../lib/settings';
import { WIDTH_FULL, WIDTH_MAX, WIDTH_MIN, WIDTH_STEP, stepToWidth, widthToStep } from '../../lib/chatWidth';
import { isDesktop, isTauri } from '../../lib/shell';
import { tauriInvoke } from '../../lib/shell/tauri';
import { shortcut } from '../../lib/shortcutLabel';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { Slider } from '../../ui/primitives/Slider';
import { ChoiceCard, ChoiceGroup } from '../../ui/settings/Appearance';
import { AppPreview, SplitPreview, type PreviewTheme } from '../../ui/settings/AppPreview';
import { SettingGroup } from '../../ui/settings/SettingList';
import { Segmented } from '../Shared/Segmented';
import { FirstRunRow, SupportRow } from '../Sidebar/IdentityMenuItems';
import { LanguageRow } from '../Sidebar/LanguageRow';
import { PreferenceRow, SwitchRow } from '../Sidebar/PreferenceRow';
import { TimeZoneRow } from '../Sidebar/TimeZoneRow';
import { Changed } from './Changed';
import { useSettingsPageState } from './settingsPageContext';
import { SettingSpot } from './SettingSpot';
import { usePreviewRows, usePreviewWords, useThemeOnScreen } from './usePreview';
import { PREVIEW_CLOSE } from '../../ui/settings/previewLook';

const FONT = { min: 12, max: 18, step: 1 };
/** The window «whole window» draws: a common laptop, so the chat width reads against something. */
const WINDOW_WIDTH = 1440;

export function AppearanceSettings() {
  const tr = useT();
  const { isMobile } = useMobile();
  const { preferences } = useSettingsPageState();
  const { settings, onSettingChange, themeMode, onThemeChange, onOpenShortcuts } = preferences;
  const words = usePreviewWords();
  const rows = usePreviewRows();
  const picture = (theme: PreviewTheme) => <AppPreview theme={theme} rows={rows} words={words} scale="1cqw" />;
  const themes: Array<{ mode: ThemeMode; hint: string; body: ReactNode }> = [
    { mode: 'light', hint: tr('settingsPage.theme.always'), body: picture('light') },
    { mode: 'dark', hint: tr('settingsPage.theme.always'), body: picture('dark') },
    { mode: 'system', hint: tr('settingsPage.theme.follows'), body: <SplitPreview left={picture('light')} right={picture('dark')} /> },
  ];
  return (
    <>
      <SettingSpot id="theme">
        <SettingGroup title={tr('settingsPage.item.theme')} plain>
          <ChoiceGroup ariaLabel={tr('appearance.theme')}>
            {themes.map(({ mode, hint, body }) => (
              <ChoiceCard
                key={mode} label={tr(`appearance.theme.${mode}`)} hint={hint} checked={themeMode === mode}
                onSelect={() => onThemeChange(mode)} testId={`settings-theme-${mode}`}
              >
                {body}
              </ChoiceCard>
            ))}
          </ChoiceGroup>
        </SettingGroup>
      </SettingSpot>

      <Reading settings={settings} onSettingChange={onSettingChange} theme={useThemeOnScreen(themeMode)} isMobile={isMobile} />

      <SettingGroup title={tr('settingsPage.languageWindow')}>
        <LanguageRow value={settings.language ?? 'auto'} onChange={(v) => onSettingChange('language', v)} />
        {isTauri && !isMobile && <OpenAtLoginRow />}
        <TimeZoneRow />
        {isDesktop && !isMobile && (
          <SwitchRow
            setting="floatingSplits" label={tr('settingsPage.item.floatingSplits')} hint={tr('settingsPage.floating.hint')}
            checked={settings.floatingSplits} onChange={(v) => onSettingChange('floatingSplits', v)} testId="settings-floating-splits"
          />
        )}
        {!isMobile && (
          <PreferenceRow setting="shortcuts" label={tr('settingsPage.item.shortcuts')} hint={tr('settingsPage.shortcuts.hint')}>
            <Button size="sm" onClick={onOpenShortcuts}>{tr('settingsPage.shortcuts.open')}<kbd className="kbd">{shortcut('/')}</kbd></Button>
          </PreferenceRow>
        )}
      </SettingGroup>

      <SettingSpot id="help">
        <SettingGroup title={tr('settingsPage.item.help')}>
          <FirstRunRow onClose={() => {}} />
          <SupportRow onClose={() => {}} />
        </SettingGroup>
      </SettingSpot>
    </>
  );
}

type View = 'near' | 'far';

/** The preview and the three controls under it: what is moved below changes above, at once. */
function Reading({ settings, onSettingChange, theme, isMobile }: {
  settings: AppSettings;
  onSettingChange: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  theme: PreviewTheme;
  isMobile: boolean;
}) {
  const tr = useT();
  const words = usePreviewWords();
  const rows = usePreviewRows();
  const [view, setView] = useState<View>('near');
  const widthSay = (step: number) => (step > WIDTH_MAX ? tr('appearance.full') : `${step} px`);
  const width = widthToStep(settings.chatMaxWidth);
  const densitySay = (d: AppSettings['messageDensity']) => tr(`appearance.density.${d}`);
  return (
    <SettingGroup
      title={tr('settingsPage.reading.title')} description={tr('settingsPage.reading.hint')} plain
      actions={!isMobile && (
        <Segmented<View>
          value={view} onChange={setView} ariaLabel={tr('settingsPage.reading.view')} testId="settings-reading-view"
          options={[{ value: 'near', label: tr('settingsPage.reading.near') }, { value: 'far', label: tr('settingsPage.reading.far') }]}
        />
      )}
    >
      <div className="overflow-hidden rounded-lg border border-app-border bg-surface">
        <div data-testid="settings-reading-preview" data-view={view} className="h-72 bg-black/10 px-3.5 pt-3.5 @2xl:h-88 @2xl:px-5 @2xl:pt-5 dark:bg-black/30">
          <div className="@container h-full overflow-hidden rounded-t-lg shadow-lg">
            <AppPreview
              theme={theme} rows={rows} words={words} column={!isMobile} title={false}
              scale={view === 'far' && !isMobile ? `calc(100cqw * 10 / ${WINDOW_WIDTH})` : PREVIEW_CLOSE}
              fontSize={settings.fontSize} compact={settings.messageDensity === 'compact'} chatWidth={settings.chatMaxWidth}
            />
          </div>
        </div>
        <div className="grid divide-y divide-app-border border-t border-app-border @3xl:grid-cols-[1fr_auto_1fr] @3xl:divide-x @3xl:divide-y-0">
          <Knob
            id="fontSize" name={tr('settingsPage.item.fontSize')} value={`${settings.fontSize} px`}
            changed={<Changed value={settings.fontSize} initial={DEFAULT_SETTINGS.fontSize} say={`${DEFAULT_SETTINGS.fontSize} px`} onReset={(v) => onSettingChange('fontSize', v)} />}
          >
            <span className="text-compact text-app-text-secondary" aria-hidden="true">A</span>
            <Slider {...FONT} value={settings.fontSize} label={tr('appearance.fontSize')} valueText={`${settings.fontSize} px`} onChange={(v) => onSettingChange('fontSize', v)} />
            <span className="text-title text-app-text-secondary" aria-hidden="true">A</span>
          </Knob>
          <Knob
            id="density" name={tr('settingsPage.item.density')}
            changed={<Changed value={settings.messageDensity} initial={DEFAULT_SETTINGS.messageDensity} say={densitySay(DEFAULT_SETTINGS.messageDensity)} onReset={(v) => onSettingChange('messageDensity', v)} />}
          >
            <Segmented<AppSettings['messageDensity']>
              value={settings.messageDensity} onChange={(v) => onSettingChange('messageDensity', v)}
              ariaLabel={tr('appearance.density')} testId="settings-density"
              options={[{ value: 'compact', label: densitySay('compact') }, { value: 'comfortable', label: densitySay('comfortable') }]}
            />
          </Knob>
          {!isMobile && (
            <Knob
              id="chatWidth" name={tr('settingsPage.item.chatWidth')} value={widthSay(width)}
              changed={<Changed value={settings.chatMaxWidth} initial={DEFAULT_SETTINGS.chatMaxWidth} say={`${DEFAULT_SETTINGS.chatMaxWidth} px`} onReset={(v) => onSettingChange('chatMaxWidth', v)} />}
            >
              <Slider
                min={WIDTH_MIN} max={WIDTH_FULL} step={WIDTH_STEP} value={width} label={tr('appearance.chatWidth.aria')} valueText={widthSay(width)}
                // Up close the column is always narrower than the width chosen: the change shows only on the whole window.
                onChange={(v) => { setView('far'); onSettingChange('chatMaxWidth', stepToWidth(v)); }}
              />
            </Knob>
          )}
        </div>
      </div>
    </SettingGroup>
  );
}

function Knob({ id, name, value, changed, children }: { id: string; name: string; value?: string; changed?: ReactNode; children: ReactNode }) {
  return (
    <SettingSpot id={id} className="rounded-none px-4 py-3 @3xl:px-5">
      <div className="flex min-h-6 items-center gap-2 text-prose text-app-text">
        <span className="whitespace-nowrap">{name}</span>
        {changed}
        {value && <span className="ml-auto whitespace-nowrap text-compact font-medium tabular-nums">{value}</span>}
      </div>
      <div className="mt-1 flex min-h-8 items-center gap-2.5">{children}</div>
    </SettingSpot>
  );
}

/**
 * Open at login: the shell's own autostart entry. A shell older than the
 * permission this needs refuses the question, and then there is no row: a
 * switch that cannot do anything is worse than none.
 */
function OpenAtLoginRow() {
  const tr = useT();
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    tauriInvoke<boolean>('plugin:autostart|is_enabled').then((v) => { if (live) setOn(v); }).catch(() => {});
    return () => { live = false; };
  }, []);
  if (on === null) return null;
  const change = (next: boolean) => {
    setOn(next);
    tauriInvoke(next ? 'plugin:autostart|enable' : 'plugin:autostart|disable').catch(() => setOn(!next));
  };
  return (
    <SwitchRow
      setting="openAtLogin" label={tr('settingsPage.item.openAtLogin')} hint={tr('settingsPage.openAtLogin.hint')}
      checked={on} onChange={change} testId="settings-open-at-login"
    />
  );
}
