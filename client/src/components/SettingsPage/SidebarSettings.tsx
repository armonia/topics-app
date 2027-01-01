/** The column and the tabs: the choices beside a picture of the column that follows them. */
import { DEFAULT_SETTINGS } from '../../lib/settings';
import { DEFAULT_COLUMN, type SidebarViewMode } from '../../hooks/useSidebarState';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { ChoiceCard, ChoiceGroup } from '../../ui/settings/Appearance';
import { AppPreview, PreviewColumn } from '../../ui/settings/AppPreview';
import { SettingGroup } from '../../ui/settings/SettingList';
import { Segmented } from '../Shared/Segmented';
import { PreferenceRow, SwitchRow } from '../Sidebar/PreferenceRow';
import { Changed } from './Changed';
import { SettingSpot } from './SettingSpot';
import { useSettingsPageState } from './settingsPageContext';
import { usePreviewRows, usePreviewWords, useThemeOnScreen } from './usePreview';
import { PREVIEW_CLOSE } from '../../ui/settings/previewLook';

type Flag = 'showBoardRow' | 'closeArchives' | 'pinnedClosable' | 'footMemory' | 'footCpu' | 'footFps';

export function SidebarSettings() {
  const tr = useT();
  const { isMobile } = useMobile();
  const { preferences: { settings, onSettingChange, themeMode }, column } = useSettingsPageState();
  const words = usePreviewWords();
  const theme = useThemeOnScreen(themeMode);
  const plain = usePreviewRows();
  const rows = usePreviewRows({ byState: column.viewMode === 'state', archived: column.showArchived });
  const tabs = settings.tabsPosition === 'top' ? 'top' : 'side';
  const onOff = (v: boolean) => tr(v ? 'settingsPage.on' : 'settingsPage.off');

  const flag = (key: Flag, setting: string, hint: string) => (
    <SwitchRow
      setting={setting} label={tr(`settingsPage.item.${setting}`)} hint={hint} testId={`settings-${setting}`}
      checked={settings[key]} onChange={(v) => onSettingChange(key, v)}
      changed={<Changed value={settings[key]} initial={DEFAULT_SETTINGS[key]} say={onOff(DEFAULT_SETTINGS[key])} onReset={(v) => onSettingChange(key, v)} />}
    />
  );

  return (
    <div className="grid gap-7 @3xl:grid-cols-[minmax(0,1fr)_17.5rem] @4xl:grid-cols-[minmax(0,1fr)_19rem] @3xl:items-start">
      <div className="order-2 flex min-w-0 flex-col gap-7 @3xl:order-1">
        {!isMobile && (
          <SettingSpot id="tabs">
            <SettingGroup title={tr('settingsPage.item.tabs')} plain>
              <ChoiceGroup ariaLabel={tr('settingsPage.item.tabs')} columns={2}>
                {(['side', 'top'] as const).map((value) => (
                  <ChoiceCard
                    key={value} label={tr(`settingsPage.tabs.${value}`)} hint={tr(`settingsPage.tabs.${value}Hint`)} checked={tabs === value}
                    onSelect={() => onSettingChange('tabsPosition', value)} testId={`settings-tabs-${value}`}
                  >
                    <AppPreview theme={theme} rows={plain} words={words} scale="1cqw" tabs={value} />
                  </ChoiceCard>
                ))}
              </ChoiceGroup>
            </SettingGroup>
          </SettingSpot>
        )}
        <SettingGroup title={tr('settingsPage.shows')}>
          <PreferenceRow
            setting="order" wide label={tr('settingsPage.item.order')} hint={tr(column.viewMode === 'state' ? 'settingsPage.order.stateHint' : 'settingsPage.order.manualHint')}
            changed={<Changed<SidebarViewMode> value={column.viewMode} initial={DEFAULT_COLUMN.viewMode} say={tr('settingsPage.order.manual')} onReset={column.onViewModeChange} />}
          >
            <Segmented<SidebarViewMode>
              value={column.viewMode} onChange={column.onViewModeChange} ariaLabel={tr('settingsPage.item.order')} testId="settings-order"
              options={[{ value: 'timeline', label: tr('settingsPage.order.manual') }, { value: 'state', label: tr('settingsPage.order.state') }]}
            />
          </PreferenceRow>
          {flag('showBoardRow', 'boardRow', tr('settingsPage.boardRow.hint'))}
          <SwitchRow
            setting="archived" label={tr('settingsPage.item.archived')} hint={tr('settingsPage.archived.hint')} testId="settings-archived"
            checked={column.showArchived} onChange={column.onToggleArchived}
            changed={<Changed value={column.showArchived} initial={DEFAULT_COLUMN.showArchived} say={onOff(DEFAULT_COLUMN.showArchived)} onReset={column.onToggleArchived} />}
          />
        </SettingGroup>
        {/* The phone has no card at the foot of its list. */}
        {!isMobile && (
          <SettingGroup title={tr('settingsPage.foot')} description={tr('settingsPage.foot.hint')}>
            {flag('footMemory', 'footMemory', tr('settingsPage.footMemory.hint'))}
            {flag('footCpu', 'footCpu', tr('settingsPage.footCpu.hint'))}
            {flag('footFps', 'footFps', tr('settingsPage.footFps.hint'))}
          </SettingGroup>
        )}
        <SettingGroup title={tr('settingsPage.closing')}>
          {flag('closeArchives', 'closeArchives', tr(`settingsPage.closeArchives.${settings.closeArchives ? 'on' : 'off'}`))}
          {flag('pinnedClosable', 'pinnedClosable', tr(`settingsPage.pinnedClosable.${settings.pinnedClosable ? 'on' : 'off'}`))}
        </SettingGroup>
      </div>
      <div
        role="img" aria-label={tr('settingsPage.columnPreview')} data-testid="settings-column-preview"
        className="order-1 h-80 overflow-hidden rounded-lg bg-black/10 px-5 pt-5 @3xl:sticky @3xl:top-[calc(var(--chat-gutter)+1rem)] @3xl:order-2 @3xl:h-140 dark:bg-black/30"
      >
        <div aria-hidden="true" className="mx-auto h-full max-w-66 overflow-hidden rounded-t-lg shadow-lg" style={{ fontSize: PREVIEW_CLOSE }}>
          <PreviewColumn theme={theme} rows={tabs === 'top' ? rows.filter((r) => r.kind === 'project' || r.closed || r.kind === 'archived') : rows} words={words} board={settings.showBoardRow} width="100%"
            foot={isMobile ? undefined : { name: tr('settingsPage.preview.name'), memory: settings.footMemory, cpu: settings.footCpu, fps: settings.footFps }} />
        </div>
      </div>
    </div>
  );
}
