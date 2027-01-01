/** The box of one question of «Now» and its rows: five in sight, the rest folded behind their number. */
import { useId, useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import type { ReadSource } from '../../lib/readState';
import { RowButton } from '../../ui/primitives/Button';
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { NotRead, PartialRead } from '../Shared/NotRead';
import { IN_SIGHT } from './nowSight';

/**
 * `source`: everything the box draws from. It says «nothing» only once all of it was read.
 * `rows` in the order of what matters most; `whole` when the person asked for all of them elsewhere.
 * `last`: one row more that never folds and is in no number, in the place of the fifth. With it the box is not empty.
 */
export function Box({ title, count, testId, action, foot, empty, source, rows, last, whole = false }: {
  title: string; count: number; testId: string; action?: ReactNode; foot?: ReactNode; empty: string; source: ReadSource; rows: ReactNode[]; last?: ReactNode; whole?: boolean;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const sight = last ? IN_SIGHT - 1 : IN_SIGHT;
  const hidden = whole ? 0 : rows.length - sight;
  return (
    <section data-testid={testId} data-count={count} data-read={source.state} className="min-w-0">
      <div className="mb-2 flex min-h-7 items-center gap-2">
        <h2 className="m-0 text-body font-semibold text-app-text">{title}</h2>
        {count > 0 && <span className="tabular-nums text-app-text-muted">{count}</span>}
        <span className="ml-auto">{action}</span>
      </div>
      <div className="overflow-hidden rounded border border-app-border bg-surface">
        {rows.length > 0 ? (
          <ul className="m-0 list-none p-0">
            {hidden > 0 && !open ? rows.slice(0, sight) : rows}
            {source.state === 'failed' && (
              <li data-testid="now-partial" className="border-t border-app-border-subtle"><PartialRead source={source} testId="now-read-again" /></li>
            )}
          </ul>
        ) : source.state !== 'ok' ? <NotRead source={source} testId="now-read-again" />
          : !last && <p className="m-0 px-3 py-3 text-compact text-app-text-secondary">{empty}</p>}
        {hidden > 0 && (
          <RowButton data-testid="now-more" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-h-9 items-center gap-2 border-t border-app-border-subtle px-3 text-compact text-app-text-secondary hover:text-app-text coarse:min-h-11">
            <FoldArrow open={open} />{open ? tr('ag.now.fewer') : hidden === 1 ? tr('ag.now.moreOne') : tr('ag.more', { n: hidden })}
          </RowButton>
        )}
        {last && <ul className="m-0 list-none border-t border-app-border-subtle p-0 first:border-t-0">{last}</ul>}
      </div>
      {foot && <div className="mt-1.5">{foot}</div>}
    </section>
  );
}

export function Line({ icon, title, detail, onOpen, testId = 'now-row', children }: { icon: ReactNode; title: string; detail?: ReactNode; onOpen?: () => void; testId?: string; children?: ReactNode }) {
  const words = (
    <>
      <span className="line-clamp-2 break-words text-compact font-medium text-app-text">{title}</span>
      {detail && <span className="block truncate text-mini text-app-text-secondary">{detail}</span>}
    </>
  );
  return (
    <li data-testid={testId} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-app-border-subtle px-3 py-1.5 last:border-b-0">
      <span className="flex w-4 flex-none justify-center" aria-hidden="true">{icon}</span>
      {onOpen
        ? <RowButton onClick={onOpen} className="min-w-0 flex-1 basis-40 rounded-xs">{words}</RowButton>
        : <span className="min-w-0 flex-1 basis-40">{words}</span>}
      {children && <span className="flex flex-none items-center gap-1.5">{children}</span>}
    </li>
  );
}

/** Many rows that ask the same thing: one line with their number, which opens on them in place. */
export function LineGroup({ title, detail, testId, children }: { title: string; detail: string; testId: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const list = useId();
  return (
    <li className="border-b border-app-border-subtle last:border-b-0">
      <RowButton data-testid={testId} aria-expanded={open} aria-controls={open ? list : undefined} onClick={() => setOpen((v) => !v)} className="flex items-center gap-3 px-3 py-1.5 coarse:min-h-11">
        <span className="flex w-4 flex-none justify-center"><FoldArrow open={open} className="text-app-text-muted" /></span>
        <span className="min-w-0 flex-1">
          <span className="block text-compact font-medium text-app-text">{title}</span>
          <span className="block text-mini text-app-text-secondary">{detail}</span>
        </span>
      </RowButton>
      {open && <ul id={list} className="m-0 list-none border-t border-app-border-subtle p-0 pl-4">{children}</ul>}
    </li>
  );
}
