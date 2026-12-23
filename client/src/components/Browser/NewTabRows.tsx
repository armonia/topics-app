/**
 * How the new-tab field draws its choices: one row shape for what a text
 * proposes, for what the empty page offers to resume and for the scripts.
 */
import type { ReactNode } from 'react';
import { ACTIVE_TEXT } from '../../lib/popoverStyles';

/** A choice, already worded: `verb` is bold, what follows it is plain. */
export interface NewTabRow {
  key: string;
  icon: ReactNode;
  verb?: string;
  text: string;
  detail?: string;
  /** Terminal text: a script name. */
  mono?: boolean;
  /** Shows the shortcut that always goes to the chat. */
  chat?: boolean;
  kind: string;
  value: string;
  run: () => void;
}

export function KeyHint({ children, on }: { children: ReactNode; on?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`kbd inline-flex h-5 min-w-5 flex-shrink-0 items-center justify-center rounded-xs border px-1.5 text-mini ${
        on ? 'border-primary bg-primary !text-on-primary' : 'border-app-border bg-elevated'
      }`}
    >
      {children}
    </span>
  );
}

export function NewTabOption({ row, id, active, enterLabel, modLabel, onHover }: {
  row: NewTabRow;
  id: string;
  active: boolean;
  enterLabel: string;
  modLabel: string;
  onHover: () => void;
}) {
  return (
    // A row is an option of the field's listbox: the caret never leaves the
    // field, so the arrows and the typing are one gesture.
    <div
      id={id}
      role="option"
      aria-selected={active}
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={active ? undefined : onHover}
      onClick={row.run}
      // The whole text only where the row may cut it: elsewhere the tooltip
      // would repeat the row and cover the next one.
      title={row.text.length > 60 ? row.text : undefined}
      data-testid="new-tab-row"
      data-kind={row.kind}
      data-value={row.value}
      data-active={active || undefined}
      className={`flex min-h-11 cursor-default items-center gap-2.5 rounded px-2.5 py-1.5 coarse:min-h-13 ${active ? 'bg-primary/10' : 'coarse:active:bg-app-hover'}`}
    >
      <span className={`flex h-4 w-4 flex-shrink-0 items-center justify-center ${active ? ACTIVE_TEXT : 'text-app-text-secondary'}`}>{row.icon}</span>
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-prose text-app-text max-md:whitespace-normal max-md:break-words ${row.mono ? 'font-mono' : ''}`}>
          {row.verb && <span className="font-semibold">{row.verb} </span>}
          {row.text}
        </span>
        {row.detail && <span className="block truncate text-mini text-app-text-muted">{row.detail}</span>}
      </span>
      {active
        ? <span className="flex max-md:hidden"><KeyHint on>{enterLabel}</KeyHint></span>
        : row.chat && <span className="flex gap-1 max-md:hidden"><KeyHint>{modLabel}</KeyHint><KeyHint>{enterLabel}</KeyHint></span>}
    </div>
  );
}
