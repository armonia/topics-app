import type { ReactNode } from 'react';
import { useFieldHelp } from './useFieldHelp';

/**
 * A one-line setting: name and help on the left, control on the right. With
 * `controlId` (a native checkbox) both the name and the free width of the row
 * are labels of the control, so the whole line still toggles it.
 */
export function SettingRow({ name, label, help, controlId, className, children }: {
  /** The setting's name in plain text, for the help button. */
  name: string;
  /** What is drawn as the name; `name` when omitted. */
  label?: ReactNode;
  help: string;
  controlId?: string;
  className?: string;
  children: ReactNode;
}) {
  const { button, note } = useFieldHelp(name, help);
  return (
    <div className={className}>
      <div className="flex min-h-6 items-center justify-between gap-2 coarse:min-h-11">
        <span className="flex min-w-0 items-center gap-1">
          {controlId
            ? <label htmlFor={controlId} className="flex min-w-0 cursor-pointer items-center gap-1.5">{label ?? name}</label>
            : <span className="min-w-0">{label ?? name}</span>}
          {button}
        </span>
        {controlId
          ? <label htmlFor={controlId} className="flex flex-1 cursor-pointer items-center justify-end self-stretch">{children}</label>
          : children}
      </div>
      {note}
    </div>
  );
}
