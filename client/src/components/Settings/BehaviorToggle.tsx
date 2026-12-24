import { type AppBehaviorSettings } from '../../lib/api';
import { ToggleRow } from './ToggleRow';
import { usePageRows } from '../Shared/rowLook';
import { useT } from '@/hooks/useT';

/**
 * A boolean behaviour switch with its "saving" line, shared by the settings
 * that are one `AppBehaviorSettings` key behind one toggle. `i18nKey` names the
 * `.label`, `.blurb` and `.saving` strings.
 */
export function BehaviorToggle({
  i18nKey, value, field, saving, onSave, setting,
}: {
  /** The setting's address on the Settings page. */
  setting?: string;
  i18nKey: string;
  value: boolean;
  field: keyof AppBehaviorSettings;
  saving: boolean;
  onSave: (patch: Partial<AppBehaviorSettings>) => Promise<void>;
}) {
  const tr = useT();
  const page = usePageRows();
  const toggle = (
    <ToggleRow
      setting={setting}
      label={tr(`${i18nKey}.label`)}
      description={tr(`${i18nKey}.blurb`)}
      value={value}
      onChange={(v) => {
        void onSave({ [field]: v }).catch(() => { /* the section renders the error */ });
      }}
    />
  );
  if (page) return toggle;
  return (
    <div className="border-t border-app-border pt-2">
      {toggle}
      {saving && <div className="pb-1 text-mini text-app-text-muted">{tr(`${i18nKey}.saving`)}</div>}
    </div>
  );
}
