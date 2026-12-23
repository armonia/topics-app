import type { ReactNode } from 'react';
import { SettingLine } from '../../ui/settings/SettingList';
import { usePageRows } from '../Shared/rowLook';
import { Switch } from '../Shared/Switch';

/**
 * ONE PREFERENCE, ONE LINE: its name on the left, the control on the right.
 *
 * The levels of the user menu (appearance, notifications, view) are lists of
 * these. A preference that needs more than this line (a key, a URL, a code)
 * does not belong in the menu: it stays in the Settings panel.
 *
 * 44px under a finger, like every row of the menus (`menuRowClass`).
 *
 * On the Settings page (`PageRowsContext`) the same row is a line of its lists.
 */
export function PreferenceRow({ label, hint, children, testId, icon, setting, changed, wide }: {
  label: string;
  /** The setting's address on the Settings page. */
  setting?: string;
  /** On the page: the mark that puts the first value back. */
  changed?: ReactNode;
  /** On the page: the control goes under the words when there is no room. */
  wide?: boolean;
  /** A short second line, for the one preference that needs a gloss. */
  hint?: ReactNode;
  children: ReactNode;
  testId?: string;
  icon?: ReactNode;
}) {
  const page = usePageRows();
  if (page) {
    return (
      <div data-testid={testId}>
        <SettingLine id={setting} lit={!!setting && page.lit === setting} label={label} hint={hint} changed={changed} control={children} wide={wide} />
      </div>
    );
  }
  return (
    <div data-testid={testId} className="flex items-center gap-2 px-3 py-1 text-compact text-app-text coarse:min-h-11 coarse:text-body-lg">
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        {hint && <span className="block text-mini leading-snug text-app-text-muted">{hint}</span>}
      </span>
      {children}
    </div>
  );
}

/** A preference that is on or off: the row and the app's switch. */
export function SwitchRow({ label, hint, checked, onChange, disabled, testId, setting, changed }: {
  setting?: string;
  changed?: ReactNode;
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  /** On the switch itself, which is what a person (and a spec) presses. */
  testId?: string;
}) {
  return (
    <PreferenceRow label={label} hint={hint} setting={setting} changed={changed}>
      <Switch checked={checked} onChange={onChange} label={label} disabled={disabled} testId={testId} />
    </PreferenceRow>
  );
}

/** The quiet heading over a group of rows inside a level. */
export function LevelHeading({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 pb-0.5 pt-1.5 text-mini uppercase tracking-wide text-app-text-muted">{children}</div>
  );
}
