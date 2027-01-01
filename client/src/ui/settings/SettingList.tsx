import type { ReactNode } from 'react';
import clsx from 'clsx';
import { Undo2 } from 'lucide-react';
import { PressArea } from '../primitives/Bare';

/**
 * A titled group of settings, and the list inside it: ONE bordered surface with
 * full-width hairlines between the rows, whatever the rows are.
 */
export function SettingGroup({ title, description, actions, children, plain }: {
  title?: ReactNode;
  description?: ReactNode;
  /** Controls that change how the whole group is read, on the title's line. */
  actions?: ReactNode;
  children: ReactNode;
  /** The children draw their own surface (a set of cards, a preview). */
  plain?: boolean;
}) {
  return (
    <section className="min-w-0">
      {(title || actions) && (
        <header className="mb-2.5 flex flex-wrap items-end gap-x-4 gap-y-2">
          <div className="min-w-50 flex-1">
            {title && <h2 className="text-body-lg font-semibold leading-5 text-app-text">{title}</h2>}
            {description && <p className="mt-0.5 text-compact leading-4.5 text-app-text-secondary">{description}</p>}
          </div>
          {actions}
        </header>
      )}
      {plain ? children : <div className="min-w-0 divide-y divide-app-border rounded-lg border border-app-border bg-surface">{children}</div>}
    </section>
  );
}

/**
 * ONE WIDTH FOR EVERY SELECT, whatever width it asks for elsewhere: they all end
 * on the same edge and start on the same line. A list of selects of six widths
 * reads as six different things. On a phone the room is the words': there a
 * select is as wide as its choice, and never cuts it.
 */
const ONE_SELECT_WIDTH = 'has-[>[role=combobox]]:max-w-[60%] @2xl:has-[>[role=combobox]]:w-52 [&>[role=combobox]]:w-full [&>[role=combobox]]:min-w-0';

/**
 * One setting: its name and one line about it on the left, its control on the
 * right edge. `id` is its address (`setting-<id>`), `lit` marks the one a search
 * or a link just led to.
 */
export function SettingLine({ id, icon, label, hint, changed, control, lit, wide }: {
  id?: string;
  /** Only in a list of things to open or connect, where it tells the rows apart. */
  icon?: ReactNode;
  label: ReactNode;
  hint?: ReactNode;
  /** Shown beside the name when the value is not the one it was born with. */
  changed?: ReactNode;
  control: ReactNode;
  lit?: boolean;
  /** A control with several choices in a row: under the words when the pane is narrow. */
  wide?: boolean;
}) {
  return (
    <div
      id={id ? `setting-${id}` : undefined}
      data-setting={id}
      data-lit={lit || undefined}
      className={clsx(
        'flex min-h-13 items-center gap-x-4 gap-y-2 px-3.5 py-2 transition-colors duration-slow coarse:min-h-14',
        wide && 'flex-wrap @2xl:flex-nowrap',
        lit && 'bg-primary/10',
      )}
    >
      {icon && <span aria-hidden="true" className="flex w-5 flex-none justify-center text-app-text-secondary">{icon}</span>}
      <div className={clsx('min-w-0 flex-1', wide && 'basis-full @2xl:basis-0')}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-prose leading-5 text-app-text">
          <span>{label}</span>
          {changed}
        </div>
        {hint && <div className="text-compact leading-4.5 text-app-text-secondary">{hint}</div>}
      </div>
      <div className={clsx('flex shrink-0 items-center justify-end', ONE_SELECT_WIDTH, wide && 'w-full max-w-full [&>[role=radiogroup]]:w-full @2xl:w-auto @2xl:[&>[role=radiogroup]]:w-auto')}>{control}</div>
    </div>
  );
}

/** The value a setting was born with: pressing it puts that value back. `said` writes the whole gesture, where the value alone reads as one more value. */
export function ChangedMark({ value, label, said, onReset }: { value: string; label: string; said?: boolean; onReset: () => void }) {
  return (
    <PressArea
      aria-label={label}
      data-tip={said ? undefined : label}
      onClick={onReset}
      className={clsx(
        'inline-flex min-h-6 max-w-full items-center gap-1 text-left rounded-md bg-app-hover px-1.5 text-mini text-app-text-secondary transition-colors hover:text-app-text coarse:min-h-11 coarse:px-3',
        // Alone on its line it takes the whole of it (`action` of `EntryRow`).
        said && 'grow justify-center',
      )}
    >
      <Undo2 size={11} aria-hidden="true" className="flex-none text-primary" />
      {said ? label : value}
    </PressArea>
  );
}
