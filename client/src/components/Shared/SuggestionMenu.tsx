import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import type { MenuWidth } from '@/lib/popoverStyles';
import { useT } from '@/hooks/useT';
import { Menu } from './Menu';
import { Spinner } from './Spinner';
import '../../lib/i18n-surface-words';

/**
 * SuggestionMenu — the dropdown SHELL shared by every "type, see matches, pick
 * one" field: header (icon + label + optional live-query badge + a keyboard
 * hint) and a scrollable listbox with loading/empty states, on the app's `Menu`
 * (placement, dismissal, exit). The field itself is left "inside", so typing in
 * it never closes the menu, and on the phone it stays anchored: a sheet would
 * cover the field that drives the list.
 *
 * Extracted from `FileMentionMenu` (the chat's @-file autocomplete), which had
 * this chrome soldered to file search. The MATCHING — what counts as an item,
 * how it is scored — stays with each caller; this owns only the chrome and the
 * arrow-key scroll behaviour, so a second field (the board's priority/assignee
 * filter, `FilterTokenField`) gets the same look and the same keyboard
 * contract without vendoring file-search logic that has nothing to do with it.
 */
export interface SuggestionMenuProps<T> {
  visible: boolean;
  items: readonly T[];
  getKey: (item: T) => string;
  selectedIndex: number;
  /** Renders one row. The scroll-into-view wrapper is SuggestionMenu's own
   *  (a plain block div around whatever this returns), so the caller's row
   *  never has to hand a ref back up through a render prop. */
  renderItem: (item: T, index: number, ctx: { selected: boolean }) => React.ReactNode;
  /** Dismiss the menu (outside-pointer / Escape). Owned by the parent, which
   *  holds the open flag. */
  onClose?: () => void;
  /** The field that drives this menu — kept "inside" the dismissal so
   *  typing/clicking in it never closes it; the caret is left untouched. When it
   *  is the textarea itself, the list is also announced from it. */
  inputRef?: React.RefObject<HTMLElement | null>;
  headerIcon?: React.ReactNode;
  headerLabel: string;
  /** Shown next to the label — the live query, e.g. "@foo". */
  filterBadge?: string;
  hint?: string;
  loading?: boolean;
  loadingLabel?: string;
  emptyLabel?: string;
  /** 'above' (default: a chat textarea sits at the bottom of its pane) or
   *  'below' (a filter field sits at the top of the board). */
  position?: 'above' | 'below';
  /** A role of the scale. Absent = as wide as the anchor, the field it completes. */
  width?: MenuWidth;
  /** Extra attributes spread on the root, e.g. `data-mention-menu` — the
   *  legacy hook ChatInput's textarea keydown handler queries by selector. */
  rootAttrs?: Record<string, string | boolean | undefined>;
  /** What the panel hangs from. Absent = the positioned box this is rendered in
   *  (the composer's form). */
  anchorRef?: React.RefObject<HTMLElement | null>;
  /** `id` of the inner listbox, so the caller's combobox can `aria-controls` it. */
  listboxId?: string;
  /** Accessible name of the listbox. */
  listboxLabel?: string;
  /** The rows are toggles, not a single choice. */
  multiSelectable?: boolean;
  /** Panel height cap (default `max-h-64`). */
  maxHeightClass?: string;
  /**
   * The group of an item. Consecutive items of one group are drawn under a
   * header, inside a `role="group"` named by `groupLabel` (the «/» menu,
   * CMDUI-01). The header is not a row: `selectedIndex` counts items only, so
   * the arrows cross groups without stopping on a header.
   */
  groupOf?: (item: T) => string;
  groupLabel?: (group: string) => string;
  /** A line under the list, outside the listbox (what the rows' marks mean). */
  footer?: React.ReactNode;
  /** Test hook on the root. */
  testId?: string;
  /** While true, a press outside and Escape do not close it: a dialog it
   *  opened is being answered, and that press belongs to the dialog. */
  holdOpen?: boolean;
}

export function SuggestionMenu<T>({
  visible, items, getKey, selectedIndex, renderItem, onClose, inputRef,
  headerIcon, headerLabel, filterBadge, hint, loading, loadingLabel, emptyLabel,
  position = 'above', width, rootAttrs,
  anchorRef, listboxId, listboxLabel, multiSelectable, maxHeightClass,
  groupOf, groupLabel, footer, testId, holdOpen = false,
}: SuggestionMenuProps<T>) {
  const tr = useT();
  const boxRef = useRef<HTMLSpanElement>(null);
  const anchor = anchorRef ?? boxRef;
  const itemRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [fieldWidth, setFieldWidth] = useState(0);
  const ownListId = useId();
  const listId = listboxId ?? ownListId;

  useEffect(() => {
    itemRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  // The list is drawn at the end of <body>, far from a textarea that keeps the
  // focus: these attributes are the only way a screen reader has to reach it. A
  // combobox (the board's filter, `SuggestField`) says them by itself.
  useLayoutEffect(() => {
    const field = inputRef?.current;
    if (!visible || !(field instanceof HTMLTextAreaElement)) return;
    const option = itemRefs.current[selectedIndex]?.querySelector('[role="option"]');
    const named = option && !option.id ? option : null;
    if (named) named.id = `${listId}-active`;
    field.setAttribute('aria-controls', listId);
    if (option) field.setAttribute('aria-activedescendant', option.id);
    return () => {
      field.removeAttribute('aria-controls');
      field.removeAttribute('aria-activedescendant');
      named?.removeAttribute('id');
    };
  }, [visible, inputRef, listId, selectedIndex, items, loading]);

  // As wide as the field, followed while it is open (the window or a divider moves).
  useLayoutEffect(() => {
    const el = anchor.current;
    if (!visible || width || !el) return;
    const read = () => setFieldWidth(el.getBoundingClientRect().width);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, width, anchor]);

  return (
    <>
      {!anchorRef && <span ref={boxRef} aria-hidden="true" className="pointer-events-none absolute inset-0" />}
      <Menu
        open={visible}
        anchorRef={anchor}
        onClose={onClose ?? (() => {})}
        dismissable={!holdOpen}
        side={position === 'above' ? 'top' : 'bottom'}
        role="group"
        ariaLabel={headerLabel}
        width={width ?? { field: fieldWidth }}
        // The caret stays in the field: the list never takes the focus nor gives it back.
        unmanagedFocus
        restoreFocus={false}
        extraRefs={inputRef ? [inputRef] : undefined}
        sheet="none"
        bare
        testId={testId}
        dataAttrs={rootAttrs}
        className="flex flex-col overflow-hidden"
      >
        {/* Its own cap, inside the room `Menu` leaves the panel. */}
        <div className={`flex min-h-0 flex-col ${maxHeightClass ?? 'max-h-64'}`}>
      <div className="px-3 py-1.5 border-b border-app-border flex items-center gap-2">
        {headerIcon ?? <Search size={12} className="text-app-text-secondary" />}
        <span className="text-mini text-app-text-muted font-medium">{headerLabel}</span>
        {filterBadge && <span className="text-mini text-primary font-mono">{filterBadge}</span>}
        <div className="flex-1" />
        <span className="text-mini text-app-text-muted">{hint ?? tr('suggest.hint')}</span>
      </div>

      <div
        role="listbox"
        id={listId}
        aria-label={listboxLabel}
        aria-multiselectable={multiSelectable || undefined}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {loading ? (
          <div className="px-3 py-4 text-center text-compact text-app-text-muted">
            <Spinner size="md" className="mx-auto mb-2" />
            {loadingLabel ?? tr('suggest.loading')}
          </div>
        ) : items.length === 0 ? (
          <div className="px-3 py-4 text-center text-compact text-app-text-muted">
            {emptyLabel ?? tr('suggest.empty')}
          </div>
        ) : groupOf ? (
          groupSegments(items, groupOf).map((seg) => (
            <div key={seg.group} role="group" aria-label={groupLabel?.(seg.group) ?? seg.group} data-group={seg.group}>
              <div aria-hidden="true" className="px-3 pt-2 pb-0.5 text-mini font-medium uppercase tracking-wide text-app-text-tertiary">
                {groupLabel?.(seg.group) ?? seg.group}
              </div>
              {seg.items.map(({ item, idx }) => (
                <div key={getKey(item)} ref={(el) => { itemRefs.current[idx] = el; }}>
                  {renderItem(item, idx, { selected: idx === selectedIndex })}
                </div>
              ))}
            </div>
          ))
        ) : (
          items.map((item, idx) => (
            // A plain block div, not `display:contents`: it is what makes the
            // scroll-into-view ref legal here (a JSX `ref=` attribute owned by
            // THIS component, not threaded back up through `renderItem`'s
            // return value) — and it costs nothing layout-wise, the button
            // `renderItem` returns is already `w-full` block.
            <div key={getKey(item)} ref={(el) => { itemRefs.current[idx] = el; }}>
              {renderItem(item, idx, { selected: idx === selectedIndex })}
            </div>
          ))
        )}
      </div>
      {footer && <div className="px-3 py-1.5 border-t border-app-border text-mini text-app-text-muted">{footer}</div>}
        </div>
      </Menu>
    </>
  );
}

/** Consecutive runs of one group, each item with its index in the flat list. */
function groupSegments<T>(items: readonly T[], groupOf: (item: T) => string): Array<{ group: string; items: Array<{ item: T; idx: number }> }> {
  const out: Array<{ group: string; items: Array<{ item: T; idx: number }> }> = [];
  items.forEach((item, idx) => {
    const group = groupOf(item);
    const last = out[out.length - 1];
    if (last && last.group === group) last.items.push({ item, idx });
    else out.push({ group, items: [{ item, idx }] });
  });
  return out;
}
