/**
 * THE MENU OF AN OBJECT: what a right-click (or a held finger) opens on any
 * thing the app draws as something you can act on — a notification, a task
 * card in a chat, an archived topic, a device, a job, an automation.
 *
 * 10/12, the owner: «the right button should always be handled well across
 * the whole app». The column's rows had their menus; ~40 other surfaces
 * answered a right-click with the system menu (Back, Reload, Inspect), which in
 * the desktop shell is a page-level menu over an object that had its own
 * verbs one click away. Each of them now spreads `useObjectMenu(...)` and gets
 * the whole contract in one go, so none can get half of it:
 *
 *  - the SHARED CURSOR MENU (`ContextMenuPortal`): portal to `<body>` (the
 *    column moves its rows with `transform`, which traps a `fixed` child),
 *    flip at the edges, `role="menu"`, focus in and back out;
 *  - CONTAINMENT: the menu is rendered under the object, and a portal bubbles
 *    to its React parent, so a click on «Copy link» would also open the card.
 *    The portal is `contain`ed, and a right-click that comes from inside the
 *    menu is not a right-click on the object;
 *  - the INNERMOST OBJECT WINS: a notification inside a panel row opens the
 *    notification's menu, not both;
 *  - INSIDE A POPOVER (the user menu, a dropdown) the menu is a sub-surface
 *    of it, not a rival that closes it;
 *  - TEXT FIELDS keep the system menu (cut, copy, paste, spelling);
 *  - a HELD FINGER on a touch device opens the same menu (`useLongPress` +
 *    `openContextMenuAt`), and the click the browser synthesises after the
 *    hold is swallowed before it reaches the object's own `onClick`.
 *
 * The rail in `lib/contextMenuSurfaces.test.ts` reads the spread
 * `{...xxxMenu.target}` on an element as "this element has its menu".
 */
import { Fragment, useCallback, useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { useMobile } from '@/hooks/useMobile';
import { useLongPress, openContextMenuAt } from '@/hooks/useLongPress';
import { isTextField, type OriginElement } from '@/lib/contextMenuOrigin';
import { POPOVER_DIVIDER, POPOVER_ITEM, POPOVER_ITEM_DANGER } from '@/lib/popoverStyles';
import { copyText } from '@/lib/clipboard';
import { useT } from '@/hooks/useT';
import { ContextMenuPortal } from './ContextMenuPortal';
import { useToast } from './Toast';

export interface ObjectMenuEntry {
  /** Stable key, and the tail of the item's test id (`<testId>-<id>`). */
  id: string;
  label: string;
  icon: LucideIcon;
  run: () => void | Promise<unknown>;
  /** Destructive verb: drawn in the danger ink. */
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  /** A hairline above this item: the start of a new group. */
  separated?: boolean;
}

export interface ObjectMenuOptions {
  /** The verbs, in order. `false`/`null` entries are dropped, so call sites can write `cond && {...}`. */
  items: ReadonlyArray<ObjectMenuEntry | false | null | undefined | '' | 0>;
  /** The object's name: the menu's accessible name. */
  label: string;
  /** `data-testid` of the menu; items get `<testId>-<id>`. Default `object-menu`. */
  testId?: string;
  /** Off: the element keeps the system menu (e.g. a card still loading). */
  enabled?: boolean;
  minWidth?: number;
}

/** Spread on the object's element. */
export interface ObjectMenuTarget {
  onContextMenu: (e: React.MouseEvent) => void;
  onClickCapture: (e: React.MouseEvent) => void;
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: (e: React.TouchEvent) => void;
  onTouchCancel: (e: React.TouchEvent) => void;
  'data-pressing'?: true;
  'data-object-menu': 'closed' | 'open';
}

export interface ObjectMenu {
  /** `<div {...menu.target}>` (inside a `.map`, use `WithObjectMenu`): the right-click, the long press, the echo click. */
  target: ObjectMenuTarget;
  /** Render it INSIDE the object's element (it portals to `<body>`). */
  menu: ReactNode;
  open: boolean;
  close: () => void;
}

/** The entries that survive the `cond && {...}` shorthand. */
/** The open popovers an object can live in. */
const HOST_POPOVER = '[role="menu"], [role="dialog"], [role="listbox"]';

export function objectMenuEntries(items: ObjectMenuOptions['items']): ObjectMenuEntry[] {
  return items.filter((i): i is ObjectMenuEntry => !!i);
}

/** The verbs as menu items: inside the right-click menu, or under a button. */
export function ObjectMenuItems({ entries, testId, onPick }: { entries: readonly ObjectMenuEntry[]; testId: string; onPick: () => void }) {
  return (
    <>
      {entries.map((entry) => {
        const Icon = entry.icon;
        return (
          <Fragment key={entry.id}>
            {entry.separated && <div className={POPOVER_DIVIDER} role="separator" />}
            <button
              type="button"
              role="menuitem"
              data-testid={`${testId}-${entry.id}`}
              disabled={entry.disabled}
              title={entry.title}
              className={`${entry.danger ? POPOVER_ITEM_DANGER : POPOVER_ITEM} disabled:cursor-default disabled:opacity-50`}
              onClick={() => { onPick(); void entry.run(); }}
            >
              <Icon className={`h-3.5 w-3.5 flex-shrink-0 ${entry.danger ? '' : 'text-app-text-secondary'}`} />
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
            </button>
          </Fragment>
        );
      })}
    </>
  );
}

export function useObjectMenu({ items, label, testId = 'object-menu', enabled = true, minWidth = 200 }: ObjectMenuOptions): ObjectMenu {
  const { isTouch } = useMobile();
  const entries = objectMenuEntries(items);
  const live = enabled && entries.length > 0;
  const press = useLongPress(openContextMenuAt, { enabled: isTouch && live });
  const [at, setAt] = useState<{ x: number; y: number; nested: boolean } | null>(null);
  const close = useCallback(() => setAt(null), []);

  const onContextMenu = useCallback((e: React.MouseEvent) => {
    // From inside our own menu (a portal bubbles to us): not a gesture on the object.
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (!live || isTextField(e.target as unknown as OriginElement)) return;
    e.preventDefault();
    // The innermost object wins: the panel row around this notification
    // must not open its own menu on top of this one.
    e.stopPropagation();
    // An object inside an open popover (a device in the user menu, a row of a
    // dropdown): its menu is a SUB-SURFACE of that popover. Exclusive, it
    // closed the popover it lives in, the row unmounted, and the menu with it.
    const nested = !!e.currentTarget.parentElement?.closest(HOST_POPOVER);
    setAt({ x: e.clientX, y: e.clientY, nested });
  }, [live]);

  const { consumeClick } = press;
  const onClickCapture = useCallback((e: React.MouseEvent) => {
    // The click a browser synthesises after a successful hold: the menu just
    // opened, the object must not activate under it.
    if (consumeClick()) { e.preventDefault(); e.stopPropagation(); }
  }, [consumeClick]);

  const target: ObjectMenuTarget = {
    ...press.handlers,
    onContextMenu,
    onClickCapture,
    'data-object-menu': at ? 'open' : 'closed',
    ...(press.pressed ? { 'data-pressing': true as const } : {}),
  };

  const menu = at ? (
    <ContextMenuPortal open contain exclusive={!at.nested} x={at.x} y={at.y} onClose={close} minWidth={minWidth} testId={testId} ariaLabel={label}>
      <ObjectMenuItems entries={entries} testId={testId} onPick={close} />
    </ContextMenuPortal>
  ) : null;

  return { target, menu, open: !!at, close };
}


/**
 * «Copy …» from an object menu: the menu closes on the click, so the feedback
 * is a toast, and it says «copied» only when the clipboard took it
 * (`copyText` is the one door that survives a missing `navigator.clipboard`).
 */
export function useCopyWithToast(): (text: string) => Promise<void> {
  const toast = useToast();
  const tr = useT();
  return useCallback(async (text: string) => {
    if (await copyText(text)) toast.success(tr('objectMenu.copied'));
    else toast.warning(tr('objectMenu.copyFailed'));
  }, [toast, tr]);
}
