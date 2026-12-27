import { Component, type ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';
import clsx from 'clsx';
import { Spinner } from './Progress';
import { Button } from './Button';

/** A grey bar that shimmers where text will be (`.skeleton` in index.css). */
export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden="true" className={clsx('skeleton block h-3 rounded', className)} />;
}

const LINE_WIDTHS = ['w-11/12', 'w-4/5', 'w-2/3', 'w-5/6', 'w-3/5'];

/**
 * A place whose content is on its way: one line that says what is loading,
 * then the shape of the text to come. `data-loading` marks it, so a test can
 * tell a slow place from an empty one. `compact` is the size for a box inside
 * a page, where the full one would push the other boxes off the screen.
 */
export function LoadingState({ title, lines = 3, compact = false, className }: { title: string; lines?: number; compact?: boolean; className?: string }) {
  return (
    <div role="status" aria-busy="true" data-loading="true" className={clsx('flex flex-1 flex-col', compact ? 'gap-2.5 px-3 py-3' : 'gap-4 px-6 py-6', className)}>
      <div className={clsx('flex items-center gap-2 text-app-text-secondary', compact ? 'text-compact' : 'text-prose')}>
        <Spinner size={compact ? 12 : 14} />
        {title}
      </div>
      <div className="flex max-w-140 flex-col gap-2.5">
        {!compact && <Skeleton className="h-4 w-1/3" />}
        {Array.from({ length: Math.max(0, lines) }, (_, i) => <Skeleton key={i} className={LINE_WIDTHS[i % LINE_WIDTHS.length]} />)}
      </div>
    </div>
  );
}

/**
 * What a place shows when it could not load: the same shape as EmptyState,
 * with a red glyph, one plain line, an optional sentence, the way on, and the
 * technical details in a quiet box for whoever has to report it.
 * `data-error` marks it. `compact` is the size for a box inside a page: the
 * same words and the same way on, without the glyph.
 */
export function ErrorState({ title, body, action, details, compact = false, className }: {
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  details?: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div role="alert" data-error="true" className={clsx('flex flex-col', compact ? 'items-start gap-1 px-3 py-3' : 'min-h-full flex-1 items-center justify-center gap-2 px-8 py-10 text-center', className)}>
      {!compact && (
        <span className="mb-1 inline-flex h-10 w-10 items-center justify-center rounded-xl bg-rose-500/10 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400">
          <CircleAlert size={18} aria-hidden="true" />
        </span>
      )}
      <p className={clsx('m-0 max-w-110 text-app-text', compact ? 'text-compact font-medium' : 'text-body-lg font-semibold')}>{title}</p>
      {body && <div className={clsx('max-w-110 text-app-text-secondary', compact ? 'text-mini' : 'text-prose leading-6')}>{body}</div>}
      {action && <div className={clsx('flex flex-wrap items-center gap-2', compact ? 'mt-1' : 'mt-2 justify-center')}>{action}</div>}
      {details && (
        <div className="mt-3 max-h-32 w-full max-w-110 select-text overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/[0.04] px-3 py-2 text-left font-mono text-mini leading-4 text-app-text-secondary dark:bg-white/[0.06]">
          {details}
        </div>
      )}
    </div>
  );
}

/**
 * Catches what a region failed to render (a lazy chunk that did not arrive, a
 * throw while drawing) and shows ErrorState with a retry instead of a blank
 * box. `onRetry` lets the caller start the load again (a fresh `lazy()`).
 */
export class RetryBoundary extends Component<{
  title: string;
  retryLabel: string;
  onRetry?: () => void;
  children: ReactNode;
}, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  private retry = () => {
    this.props.onRetry?.();
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <ErrorState
        title={this.props.title}
        details={error.message}
        action={(
          <Button variant="primary" onClick={this.retry}>{this.props.retryLabel}</Button>
        )}
      />
    );
  }
}
