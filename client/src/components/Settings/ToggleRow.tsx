import { SettingLine } from '../../ui/settings/SettingList';
import { useRowWords } from '../Shared/rowLook';
import { Switch } from '../Shared/Switch';

interface ToggleRowProps {
  label: string;
  description?: string;
  /** The setting's address on the Settings page. */
  setting?: string;
  value: boolean;
  onChange: (v: boolean) => void;
  /** Switches the toggle off for real: out of the tab order, Space inert, state
   *  exposed to AT. It also dims the label so the row reads as off. A wrapper
   *  `opacity-50 pointer-events-none` is NOT enough: the button stays focusable
   *  and switchable from the keyboard, and `aria-checked` changes without
   *  saying it is disabled. */
  disabled?: boolean;
}

/**
 * The Settings toggle. It lives in a file of its own because TWO tabs use it
 * (Appearance and Notifications): keeping it inside one of them would make the
 * other import a whole tab for a single button.
 *
 * The switch itself is `Shared/Switch`: the drawing used to be copied here and
 * in the topic settings modal, so the off-state defect (white on white in the
 * light theme) had to be fixed in two places.
 */
export function ToggleRow({ label: ownLabel, description: ownDescription, value, onChange, disabled, setting }: ToggleRowProps) {
  const { page, label, hint: description } = useRowWords(setting, ownLabel, ownDescription);
  if (page) {
    return (
      <SettingLine
        id={setting} lit={!!setting && page.lit === setting} label={label} hint={description}
        control={<Switch checked={value} onChange={onChange} label={label} disabled={disabled} />}
      />
    );
  }
  return (
    <div className="flex items-start justify-between gap-3 py-2 border-b border-app-border last:border-b-0">
      <div className={`min-w-0 flex-1${disabled ? ' opacity-50' : ''}`}>
        <div className="text-prose text-app-text">{label}</div>
        {description && (
          <div className="text-mini text-app-text-muted mt-0.5">{description}</div>
        )}
      </div>
      <Switch checked={value} onChange={onChange} label={label} disabled={disabled} className="mt-0.5" />
    </div>
  );
}
