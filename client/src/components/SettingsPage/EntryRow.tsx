/** A thing in a list (a device, a machine, a login): what it is on the left, what can be done on the right, under it when there is no room. */
import type { ComponentPropsWithRef, ReactNode } from 'react';
import clsx from 'clsx';
import type { LucideIcon } from 'lucide-react';

/** A finger's target on the page's buttons. */
export const TOUCH = 'coarse:min-h-11 coarse:px-3';

export function EntryRow({ icon: Icon, title, sub, children, action, className, ...rest }: Omit<ComponentPropsWithRef<'div'>, 'title'> & {
  icon?: LucideIcon;
  title: ReactNode;
  sub?: ReactNode;
  /** One long button (`ChangedMark` with `said`): beside the rest while it fits on one line, else under it across the row. */
  action?: ReactNode;
}) {
  return (
    <div {...rest} className={clsx('flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2', className)}>
      {Icon && <Icon size={16} aria-hidden="true" className="flex-none text-app-text-secondary" />}
      <div className={clsx('min-w-0', action ? 'grow-999 basis-32' : 'flex-1 basis-40')}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 break-words text-prose leading-5 text-app-text">{title}</div>
        {sub && <div className="break-words text-compact leading-4.5 text-app-text-secondary">{sub}</div>}
      </div>
      {children && <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">{children}</div>}
      {action}
    </div>
  );
}

/** A state said in words, with the dot of its colour. */
export function StateMark({ dot, children, testId }: { dot: string; children: ReactNode; testId?: string }) {
  return (
    <span data-testid={testId} className="flex items-center gap-1.5 text-compact text-app-text-secondary">
      <span aria-hidden="true" className={clsx('h-2 w-2 flex-none rounded-full', dot)} />
      {children}
    </span>
  );
}

/** The sentence of an empty list, inside its box. */
export function EmptyLine({ children, testId }: { children: ReactNode; testId?: string }) {
  return <p data-testid={testId} className="px-3.5 py-3 text-compact text-app-text-secondary">{children}</p>;
}
