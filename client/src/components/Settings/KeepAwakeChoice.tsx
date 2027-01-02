import '../../lib/i18n-settings-words';
import { type AppBehaviorSettings } from '../../lib/api';
import { BehaviorToggle } from './BehaviorToggle';

/**
 * The switch that keeps the computer from idle-sleeping while an agent works.
 * ON until you turn it off: an unset value means on. The screen may still go dark.
 */
export function KeepAwakeChoice({
  settings, saving, onSave,
}: {
  settings: AppBehaviorSettings;
  saving: boolean;
  onSave: (patch: Partial<AppBehaviorSettings>) => Promise<void>;
}) {
  return (
    <BehaviorToggle
      setting="keepAwake"
      i18nKey="settings.keepAwake"
      field="keepAwakeEnabled"
      value={settings.keepAwakeEnabled !== false}
      saving={saving}
      onSave={onSave}
    />
  );
}
