/**
 * How the new-tab field draws its choices: one row shape for what a text
 * proposes, for what the empty page offers to resume and for the scripts.
 */
import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { MarkWords } from '../Shared/MarkWords';
import { Button } from '../../ui/primitives/Button';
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
  /** The keys that do the same thing from anywhere. */
  keys?: string;
  /** The searched words to mark in the text. */
  mark?: string;
  /** Reads ahead what the choice will need, once it is the highlighted one. */
  warm?: () => void;
  /** A page seen: takes its site out of the history. */
  forget?: () => void;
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

/** The «×» of a site, under the pointer, the keyboard or a finger. */
export function NewTabForget({ label, url, onForget, over = false }: {
  label: string;
  url: string;
  onForget: () => void;
  /** Drawn over the end of a short box, which keeps its width for the name. */
  over?: boolean;
}) {
  return (
    <span data-testid="new-tab-forget" data-value={url} className={`flex-shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 coarse:opacity-100 ${over ? 'absolute right-1 rounded bg-elevated coarse:static coarse:bg-transparent' : ''}`}>
      <Button variant="ghost" icon={X} onClick={onForget} title={label}><span className="sr-only">{label}</span></Button>
    </span>
  );
}

/** The place of a row not known yet, as tall as the row: nothing below it moves. */
export function NewTabSpace({ lines }: { lines: 1 | 2 }) {
  return (
    <div aria-hidden="true" data-testid="new-tab-space" className="invisible flex min-h-11 items-center px-2.5 py-1.5 coarse:min-h-13">
      <span>
        <span className="block text-prose">&nbsp;</span>
        {lines === 2 && <span className="block text-mini">&nbsp;</span>}
      </span>
    </div>
  );
}

export function NewTabOption({ row, id, active, enterLabel, modLabel, forgetLabel, onHover }: {
  row: NewTabRow;
  id: string;
  active: boolean;
  enterLabel: string;
  modLabel: string;
  forgetLabel: string;
  onHover: () => void;
}) {
  const option = (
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
      className={`flex min-h-11 min-w-0 flex-1 cursor-default items-center gap-2.5 rounded px-2.5 py-1.5 coarse:min-h-13 ${active ? 'bg-primary/10' : 'coarse:active:bg-app-hover'}`}
    >
      <span className={`flex h-4 w-4 flex-shrink-0 items-center justify-center ${active ? ACTIVE_TEXT : 'text-app-text-secondary'}`}>{row.icon}</span>
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-prose text-app-text @max-xl/newtab:whitespace-normal @max-xl/newtab:break-words ${row.mono ? 'font-mono' : ''}`}>
          {row.verb && <span className="font-semibold">{row.verb} </span>}
          {row.mark ? <MarkWords text={row.text} query={row.mark} /> : row.text}
        </span>
        {row.detail && <span className="block truncate text-mini text-app-text-muted">{row.detail}</span>}
      </span>
      {row.keys && <span className="flex @max-xl/newtab:hidden" data-testid="new-tab-row-keys"><KeyHint>{row.keys}</KeyHint></span>}
      {active
        ? <span className="flex @max-xl/newtab:hidden"><KeyHint on>{enterLabel}</KeyHint></span>
        : row.chat && <span className="flex gap-1 @max-xl/newtab:hidden"><KeyHint>{modLabel}</KeyHint><KeyHint>{enterLabel}</KeyHint></span>}
    </div>
  );
  return row.forget
    ? <div role="presentation" className="group flex items-center">{option}<NewTabForget label={forgetLabel} url={row.value} onForget={row.forget} /></div>
    : option;
}
