import { type AppBehaviorSettings } from '../../lib/api';
import { ToggleRow } from './ToggleRow';
import { useT } from '@/hooks/useT';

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
  const tr = useT();
  return (
    <div className="border-t border-app-border pt-2">
      <ToggleRow
        label={tr('settings.keepAwake.label')}
        description={tr('settings.keepAwake.blurb')}
        value={settings.keepAwakeEnabled !== false}
        onChange={(v) => {
          void onSave({ keepAwakeEnabled: v }).catch(() => { /* the section renders the error */ });
        }}
      />
      {saving && <div className="pb-1 text-mini text-app-text-muted">{tr('settings.keepAwake.saving')}</div>}
    </div>
  );
}
