import type { ReactNode } from 'react';

/**
 * «There is nothing to show», in one place: the empty of a whole panel, centred,
 * with room for an icon, a title, a hint and an action. Waiting is `Spinner`.
 */
export interface EmptyStateProps {
  /** The picture, usually a lucide icon already sized. */
  icon?: ReactNode;
  title: ReactNode;
  /** What explains it, or suggests what to do. */
  hint?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ icon, title, hint, action, className = '' }: EmptyStateProps) {
  return (
    <div data-testid="empty-state" className={`flex flex-col items-center justify-center gap-1 px-4 py-8 text-center ${className}`}>
      {icon && <div className="text-app-text-muted opacity-40 mb-1">{icon}</div>}
      <p className="text-prose text-app-text-muted">{title}</p>
      {hint && <p className="text-compact text-app-text-tertiary max-w-xs">{hint}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
