/** The shortcuts used most, in two columns, and the window that holds them all. */
import { SHORTCUT_GROUPS, type Shortcut } from '../../../../../shared/shortcuts';
import { useT } from '../../../hooks/useT';
import { keyLabel } from '../../../lib/shortcutLabel';
import { shortcutShownHere } from '../../../lib/shortcutsShown';
import { Button } from '../../../ui/primitives/Button';
import { KeyHint } from '../../../ui/primitives/Chip';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { useSettingsPageState } from '../settingsPageContext';

const MOST_USED = [
  'shortcuts.row.addMenu', 'shortcuts.row.toggleSidebar',
  'shortcuts.row.commandPalette', 'shortcuts.row.nextWaiting',
  'shortcuts.row.settings', 'shortcuts.row.reopenTab',
  'shortcuts.row.closePanel', 'shortcuts.row.chooseModel',
];

export function ShortcutsBlock() {
  const tr = useT();
  const { preferences } = useSettingsPageState();
  const all = SHORTCUT_GROUPS.flatMap((g) => g.shortcuts);
  const rows = MOST_USED.map((key) => all.find((s) => s.labelKey === key)).filter((s): s is Shortcut => !!s && shortcutShownHere(s));
  return (
    <SettingGroup
      title={tr('settingsPage.item.shortcuts')}
      actions={<Button variant="ghost" className="coarse:h-11" label={tr('settingsHelp.allShortcuts')} testId="settings-shortcuts-all" onClick={preferences.onOpenShortcuts}>{tr('settingsHelp.all')}</Button>}
      plain
    >
      <ul data-testid="settings-shortcuts" className="grid gap-x-8 @2xl:grid-cols-2">
        {rows.map((s) => (
          <li key={s.labelKey} className="flex min-h-10 items-center gap-3 border-b border-app-border py-1.5">
            <span className="min-w-0 flex-1 text-prose text-app-text">{tr(s.labelKey)}</span>
            <span className="flex flex-none items-center gap-1">{s.keys.map((k, i) => <KeyHint key={i}>{keyLabel(k)}</KeyHint>)}</span>
          </li>
        ))}
      </ul>
    </SettingGroup>
  );
}
