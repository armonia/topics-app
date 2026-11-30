import { type AppBehaviorSettings } from '../../lib/api';
import { ToggleRow } from './ToggleRow';
import { useT } from '@/hooks/useT';

/**
 * A boolean behaviour switch with its "saving" line, shared by the settings
 * that are one `AppBehaviorSettings` key behind one toggle. `i18nKey` names the
 * `.label`, `.blurb` and `.saving` strings.
 */
export function BehaviorToggle({
  i18nKey, value, field, saving, onSave,
}: {
  i18nKey: string;
  value: boolean;
  field: keyof AppBehaviorSettings;
  saving: boolean;
  onSave: (patch: Partial<AppBehaviorSettings>) => Promise<void>;
}) {
  const tr = useT();
  return (
    <div className="border-t border-app-border pt-2">
      <ToggleRow
        label={tr(`${i18nKey}.label`)}
        description={tr(`${i18nKey}.blurb`)}
        value={value}
        onChange={(v) => {
          void onSave({ [field]: v }).catch(() => { /* the section renders the error */ });
        }}
      />
      {saving && <div className="pb-1 text-mini text-app-text-muted">{tr(`${i18nKey}.saving`)}</div>}
    </div>
  );
}
