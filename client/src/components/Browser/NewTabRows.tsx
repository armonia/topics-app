/**
 * How the new-tab field draws its choices: one row shape for what a text
 * proposes, for what the empty page offers to resume and for the scripts.
 */
import type { ReactNode, Ref } from 'react';
import { ChevronRight, X } from 'lucide-react';
import { MarkWords } from '../Shared/MarkWords';
import { Button } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';

/** A choice, already worded: icon, title, what tells it apart, and at the end its kind or its time. */
export interface NewTabRow {
  key: string;
  icon: ReactNode;
  /** Only where the row does something that has no name yet: «Search the web». */
  verb?: string;
  text: string;
  detail?: string;
  /** At the end of the row: when, or what kind of thing it is. */
  aside?: string;
  /** The aside is what the terminal will be given. */
  command?: boolean;
  kind: string;
  value: string;
  run: () => void;
  /** What Enter does on it, for the line of keys below and for a screen reader. */
  enter: string;
  /** The keys that do the same thing from anywhere. */
  keys?: string;
  /** The searched words to mark in the text. */
  mark?: string;
  /** Opens a menu instead of leaving. */
  menu?: boolean;
  /** Starts a chat: who answers can be chosen on the row. */
  chat?: boolean;
  testId?: string;
  /** Reads ahead what the choice will need, once it is the highlighted one. */
  warm?: () => void;
  /** A page seen: takes its site out of the history. */
  forget?: () => void;
}

/** One height for every row of the field, whatever it names: a tab's, or a finger's. */
const ROW_HEIGHT = 'h-8.5 coarse:h-11';
const ROW_HEIGHT_TALL = 'h-11';

export function KeyHint({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden="true" className="kbd inline-flex h-5 min-w-5 flex-shrink-0 items-center justify-center rounded-xs border border-app-border bg-elevated px-1.5 text-mini">
      {children}
    </span>
  );
}

/**
 * What the keys do now, in one line: it follows the chosen row. Only where a
 * pointer hovers, that is where there are keys: a finger would read of a key it has not.
 */
export function NewTabKeys({ enter, more = [] }: { enter?: string; more?: readonly { key: string; does: string }[] }) {
  const tr = useT();
  return (
    <div className="hidden h-8 flex-shrink-0 items-center gap-4 border-t border-app-border bg-surface px-3.5 text-mini text-app-text-muted any-hover:flex" aria-hidden="true" data-testid="new-tab-keys">
      {enter && <span className="flex min-w-0 items-center gap-1.5"><KeyHint>{tr('newTab.enter')}</KeyHint><span className="truncate">{enter}</span></span>}
      <span className="ml-auto flex flex-shrink-0 items-center gap-4 @max-md/newtab:hidden">
        {more.map(({ key, does }) => <span key={key} className="flex items-center gap-1.5"><KeyHint>{key}</KeyHint>{does}</span>)}
      </span>
    </div>
  );
}

/** The «×» of a site, under the pointer, the keyboard or a finger. */
function NewTabForget({ label, url, onForget }: { label: string; url: string; onForget: () => void }) {
  return (
    <span data-testid="new-tab-forget" data-value={url} className="flex-shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 coarse:opacity-100">
      <Button variant="ghost" size="sm" icon={X} onClick={onForget} title={label}><span className="sr-only">{label}</span></Button>
    </span>
  );
}

/** The place of a row not known yet, as tall as the row: nothing below it moves. */
export function NewTabSpace({ tall }: { tall?: boolean }) {
  return <div aria-hidden="true" data-testid="new-tab-space" className={tall ? ROW_HEIGHT_TALL : ROW_HEIGHT} />;
}

export function NewTabOption({ row, id, optionRef, active, tall, forgetLabel, who, onHover }: {
  row: NewTabRow;
  id: string;
  optionRef?: Ref<HTMLDivElement>;
  active: boolean;
  /** A phone: every row is a finger tall. */
  tall?: boolean;
  forgetLabel: string;
  /** Who answers, on the rows that start a chat: a control of its own beside the option. */
  who?: ReactNode;
  onHover: () => void;
}) {
  return (
    <div role="presentation" onMouseMove={active ? undefined : onHover} className={`group flex items-center rounded pr-1 ${tall ? ROW_HEIGHT_TALL : ROW_HEIGHT} ${active ? 'bg-primary/10' : 'coarse:active:bg-app-hover'}`}>
      {/* A row is an option of the field's listbox: the caret never leaves the
          field, so the arrows and the typing are one gesture. */}
      <div
        ref={optionRef}
        id={id}
        role="option"
        aria-selected={active}
        aria-haspopup={row.menu ? 'menu' : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={row.run}
        // The whole text only where the row may cut it: elsewhere the tooltip
        // would repeat the row and cover the next one.
        title={row.text.length > 60 ? row.text : undefined}
        data-testid={row.testId ?? 'new-tab-row'}
        data-kind={row.kind}
        data-value={row.value}
        data-active={active || undefined}
        className="flex h-full min-w-0 flex-1 cursor-default items-center gap-2.5 pl-2 pr-1.5"
      >
        <span className={`flex h-4 w-4 flex-shrink-0 items-center justify-center ${active ? 'text-app-text' : 'text-app-text-secondary'}`}>{row.icon}</span>
        {/* The title keeps its room: what tells it apart is cut first, and where the pane is
            narrow it is there whole or not at all. */}
        <span className="flex min-w-0 flex-1 items-baseline gap-2 @max-md/newtab:h-5 @max-md/newtab:flex-wrap @max-md/newtab:overflow-hidden">
          <span className="min-w-0 max-w-full truncate text-prose text-app-text">
            {row.verb && <span className="font-medium">{row.verb} </span>}
            {row.mark ? <MarkWords text={row.text} query={row.mark} quiet /> : row.text}
          </span>
          {row.detail && <span className="min-w-0 max-w-full flex-shrink-[999] truncate text-compact text-app-text-muted @max-md/newtab:flex-shrink-0">{row.detail}</span>}
        </span>
        <span className="sr-only">, {row.enter}</span>
        {row.aside && <span className={`max-w-2/5 flex-shrink-0 truncate text-mini text-app-text-muted ${row.command ? 'font-mono' : ''}`}>{row.aside}</span>}
        {row.keys && <span className="hidden any-hover:flex" data-testid="new-tab-row-keys"><KeyHint>{row.keys}</KeyHint></span>}
        {row.menu && <ChevronRight size={14} className="flex-shrink-0 text-app-text-muted" aria-hidden="true" />}
      </div>
      {who}
      {row.forget && <NewTabForget label={forgetLabel} url={row.value} onForget={row.forget} />}
    </div>
  );
}
