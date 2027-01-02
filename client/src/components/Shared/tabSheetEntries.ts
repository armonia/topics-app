/**
 * WHAT THE TAB SHEET OFFERS, AND WHERE (TABSHEET-02, TABSHEET-03).
 *
 * Pure on purpose: the sheet's body hands in what a tab can do (callbacks
 * already bound to the tab, flags for what exists right now) and gets back the
 * tree of rows, so the rules of the shape are tested without a DOM
 * (`tabSheetEntries.test.ts`). Every kind of tab has the same shape:
 *
 *   - a row of icons with its frequent gestures (a browser tab has a second
 *     row under it, the zoom and the device);
 *   - the rows that exist only now, the search, the rows of its kind;
 *   - «This tab», the level with what every tab can do, and Close;
 *   - a command has ONE place: what is an icon above is not a row below;
 *   - a level with ONE row does not exist: the row goes up to the first level,
 *     unless it destroys something; a level with none is not drawn.
 *
 * A command that does not exist for a tab is absent from its model: nothing is
 * drawn greyed out, except the history arrows, which have a state.
 *
 * Rows that are a control rather than a command (zoom and device, the console
 * list, the rename row) are `control` entries: the body draws them, the tree
 * only says where they go.
 */
import '../../lib/i18n-delete-chat-words';
import '../../lib/i18n-browser-tab-words';
import type { ComponentType } from 'react';
import {
  Hand, CornerUpLeft, ArrowUpRight, ArrowLeft, ArrowRight, Search, Square, Settings, RotateCw, Wrench,
  MonitorSmartphone, PanelTop, LayoutGrid, X, Pin, PinOff, Link2, Maximize2, Maximize, Minimize2,
  Columns2, Layers, Check, Plus, ExternalLink, Combine, Trash2, Code2, Copy, Share, Edit3,
  PanelRight, PanelLeft, PanelBottom, Proportions, Volume2, VolumeX,
} from 'lucide-react';
import type { KindCommands } from './tabSheetKindTypes';

type Glyph = ComponentType<{ size?: number; className?: string }>;

/** A command: a click runs it and closes the sheet (unless `keepOpen`). */
export interface SheetAction {
  kind: 'action';
  id: string;
  label: string;
  icon?: Glyph;
  onSelect: () => void;
  testId?: string;
  /** A keyboard hint drawn at the end of the row. */
  hint?: string;
  /** What the thing the row leads to is doing now: a branch, a count. */
  tail?: string;
  title?: string;
  danger?: boolean;
  /** Drawn as the current choice and not clickable (the group the tab is in). */
  current?: boolean;
}

/** One icon of a strip: its name is its tooltip. */
export interface SheetGesture {
  id: string;
  label: string;
  icon: Glyph;
  onSelect?: () => void;
  testId?: string;
  disabled?: boolean;
  /** A toggle that is on. */
  pressed?: boolean;
  /** The work it asked for is running: a spinner in place of the icon. */
  busy?: boolean;
  /** A copy: the sheet stays and the icon says it was done. */
  flashes?: boolean;
}

/** A row of icons: the frequent gestures at the top, the four sides of a split. */
export interface SheetStrip {
  kind: 'strip';
  id: 'gestures' | 'split';
  /** Written before the icons; the top row has none. */
  label?: string;
  start: SheetGesture[];
  end: SheetGesture[];
}

/** A row the body draws itself, because it is a control and not a command. */
export interface SheetControl {
  kind: 'control';
  id: 'page' | 'console' | 'downloads' | 'share' | 'engine' | 'render' | 'mirror-layout' | 'rename' | 'move-chat';
}

export interface SheetLevel {
  kind: 'level';
  id: 'devices' | 'tools' | 'this-tab' | 'move-to-group' | 'scripts' | 'move-chat';
  /** Stays a level with one child: what is inside is a panel of its own. */
  keep?: boolean;
  label: string;
  icon?: Glyph;
  /** What the level says while closed: sharing, the group, the scripts. */
  tail?: string;
  /** The tail reports something broken. */
  tailDanger?: boolean;
  children: SheetEntry[];
}

export interface SheetDivider {
  kind: 'divider';
  id: string;
}

export type SheetEntry = SheetAction | SheetStrip | SheetControl | SheetLevel | SheetDivider;

export type TabSheetKind = 'browser' | 'chat' | 'terminal' | 'file' | 'folder' | 'project' | 'utility';

/** What a tab can do right now, bound by the body. Absent = not offered. */
export interface TabSheetModel extends KindCommands {
  kind: TabSheetKind;
  /** The tab is the focused pane: the keyboard hints (Cmd+F, Cmd+W) act on it. */
  focused: boolean;
  /** Labels, already in the app's language. */
  t: (key: string, vars?: Record<string, string>) => string;
  /** Keyboard hints, already formatted for the platform; absent = not drawn. */
  hints?: { find?: string; close?: string };
  contextual?: {
    takeControl?: () => void;
    returnToChat?: () => void;
    openAsTab?: () => void;
    openInProject?: () => void;
    backToSpawner?: () => void;
  };
  /** The speaker of a page that can make a sound here. */
  sound?: { muted: boolean; toggle: () => void };
  find?: () => void;
  /** The browser's history, address and size: the two strips of its sheet. */
  browser?: {
    back?: () => void;
    forward?: () => void;
    reload?: () => void;
    loading?: boolean;
    copyAddress?: () => void;
    share?: () => void;
    openExternal?: () => void;
    /** Zoom or device can be set: the second row is drawn. */
    page: boolean;
  };
  tools?: {
    console: boolean;
    downloads: boolean;
    devTools?: () => void;
    devToolsHint?: string;
    engine: boolean;
    render: boolean;
    forgetSite?: () => void;
  };
  devices?: {
    share: boolean;
    layout: boolean;
    tail?: string;
  };
  tab?: {
    rename?: () => void;
    /** One row for a top-level bar, two inside a project (project, this tab). */
    pins: Array<{ scope: 'single' | 'project' | 'tab'; pinned: boolean; toggle: () => void }>;
    copyLink?: () => void;
    /** On a browser tab the row says «link to the tab», not the page's. */
    copyLinkIsTabOfPage: boolean;
    /** A store of its own for this page, so a second account can sign in. */
    keepSeparate?: () => void;
  };
  layout?: {
    zoom?: { zoomed: boolean; toggle: (scope: 'derived' | 'cell') => void };
    splitRight?: () => void;
    splitLeft?: () => void;
    splitDown?: () => void;
    splitUp?: () => void;
    /** Every divider of the surface at even shares, splits kept. */
    equalize?: () => void;
    resetLayout?: () => void;
    moveToGroup?: {
      groups: Array<{ id: string; name: string; current: boolean }>;
      move: (groupId: string) => void;
      newGroup?: () => void;
      /** The name of the group the tab is in, for the row's tail. */
      currentName?: string;
    };
    detach?: () => void;
    reattach?: () => void;
    popOut?: () => void;
    popIn?: () => void;
    popOutGroup?: () => void;
  };
  close?: () => void;
  closeOthers?: () => void;
}

/** The name of each device mode, as a catalogue key: the mode is an identifier. */
export const DEVICE_LABEL_KEY: Record<'desktop' | 'mobile' | 'tablet' | 'auto' | 'custom', string> = {
  desktop: 'tabSheet.device.desktop', mobile: 'tabSheet.device.mobile', tablet: 'tabSheet.device.tablet',
  auto: 'tabSheet.device.auto', custom: 'tabSheet.device.custom',
};

const action = (a: Omit<SheetAction, 'kind'>): SheetAction => ({ kind: 'action', ...a });
const control = (id: SheetControl['id']): SheetControl => ({ kind: 'control', id });
const divider = (id: string): SheetDivider => ({ kind: 'divider', id });
/** The gestures that exist: an absent command leaves no hole and no grey icon. */
const gestures = (...list: Array<SheetGesture | false | undefined>): SheetGesture[] =>
  list.filter((g): g is SheetGesture => !!g);
const gesture = (g: SheetGesture): SheetGesture | false => (g.onSelect || g.disabled ? g : false);

/**
 * A level with one row does not exist (the row takes its place), one with none
 * is not drawn. The exception is a row that destroys something: it stays behind
 * a level, never one slip away. Applied from the inside out.
 */
export function shapeLevels(entries: SheetEntry[]): SheetEntry[] {
  const out: SheetEntry[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'level') { out.push(entry); continue; }
    const children = tidyDividers(shapeLevels(entry.children));
    const rows = children.filter((c) => c.kind !== 'divider');
    if (rows.length === 0) continue;
    const only = rows.length === 1 ? rows[0] : null;
    if (only && !entry.keep && !(only.kind === 'action' && only.danger)) {
      out.push(only);
      continue;
    }
    out.push({ ...entry, children });
  }
  return tidyDividers(out);
}

function tidyDividers(entries: SheetEntry[]): SheetEntry[] {
  const out: SheetEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === 'divider' && (out.length === 0 || out[out.length - 1].kind === 'divider')) continue;
    out.push(entry);
  }
  while (out.length > 0 && out[out.length - 1].kind === 'divider') out.pop();
  return out;
}

function pinLabel(t: TabSheetModel['t'], scope: 'single' | 'project' | 'tab', pinned: boolean): string {
  if (scope === 'project') return t(pinned ? 'tab.menu.unpinProject' : 'tab.menu.pinProject');
  if (scope === 'tab') return t(pinned ? 'tab.menu.unpinTab' : 'tab.menu.pinTab');
  return t(pinned ? 'tab.menu.unpin' : 'tab.menu.pin');
}

/** Which of the tab's own commands are frequent enough, for this kind, to be icons at the top. */
const ON_TOP: Record<TabSheetKind, { rename?: true; pin?: true; copyLink?: true }> = {
  chat: { rename: true, pin: true, copyLink: true },
  terminal: { rename: true, pin: true },
  utility: { pin: true, copyLink: true },
  browser: {},
  file: {},
  folder: {},
  project: {},
};

const FIND_LABEL: Partial<Record<TabSheetKind, string>> = {
  browser: 'tabSheet.find.page', chat: 'tabSheet.find.chat', file: 'tabSheet.find.file', folder: 'tabSheet.find.here',
};

/** The top row of each kind: what it does most, left; what it hands out, right. */
function topStrip(m: TabSheetModel): { strip: SheetStrip; used: Set<string> } {
  const { t, kind } = m;
  const onTop = ON_TOP[kind];
  const tab = m.tab;
  // Two pins (the project, this tab) would be two identical icons: rows then.
  const pin = onTop.pin && tab && tab.pins.length === 1 ? tab.pins[0] : undefined;
  const rename = onTop.rename ? tab?.rename : undefined;
  const link = onTop.copyLink ? tab?.copyLink : undefined;

  const renameIcon = rename && { id: 'rename', label: t('tab.menu.rename'), icon: Edit3, onSelect: rename, testId: 'tab-sheet-rename' };
  const pinIcon = pin && {
    id: 'pin-single', label: pinLabel(t, pin.scope, pin.pinned), icon: pin.pinned ? PinOff : Pin,
    onSelect: pin.toggle, pressed: pin.pinned, testId: 'tab-menu-pin-tab',
  };
  const linkIcon = link && { id: 'copy-link', label: t('tab.menu.copyLink'), icon: Link2, onSelect: link, testId: 'tab-sheet-copy-link' };

  let start: SheetGesture[] = [];
  let end: SheetGesture[] = [];
  const b = m.browser;
  if (b) {
    // A tab whose page is not mounted has no history to walk and nothing to reload.
    start = !b.reload ? [] : gestures(
      gesture({ id: 'back', label: t('browser.tab.back'), icon: ArrowLeft, onSelect: b.back, disabled: !b.back, testId: 'browser-tab-back' }),
      gesture({ id: 'forward', label: t('browser.tab.forward'), icon: ArrowRight, onSelect: b.forward, disabled: !b.forward, testId: 'browser-tab-forward' }),
      b.reload && { id: 'reload', label: t('browser.tab.reload'), icon: RotateCw, onSelect: b.reload, busy: b.loading, testId: 'tab-sheet-reload' },
    );
    end = gestures(
      b.copyAddress && { id: 'copy-address', label: t('browser.tab.copyAddress'), icon: Copy, onSelect: b.copyAddress, flashes: true, testId: 'browser-tab-copy-url' },
      b.share && { id: 'share-address', label: t('tabSheet.share'), icon: Share, onSelect: b.share, testId: 'tab-sheet-share' },
      b.openExternal && { id: 'open-external', label: t('browser.openSystem'), icon: ExternalLink, onSelect: b.openExternal, testId: 'tab-sheet-open-external' },
    );
  } else {
    start = gestures(
      m.stopTurn && { id: 'stop-turn', label: t('tab.menu.stopTurn'), icon: Square, onSelect: m.stopTurn, testId: 'tab-menu-stop' },
      m.reloadSession && { id: 'reload-session', label: t('terminal.reload'), icon: RotateCw, onSelect: m.reloadSession, testId: 'tab-sheet-reload-session' },
      ...(m.kindStart ?? []),
      renameIcon,
      pinIcon,
    );
    end = gestures(...(m.kindEnd ?? []), linkIcon);
  }
  const used = new Set([...start, ...end].map((g) => g.id));
  return { strip: { kind: 'strip', id: 'gestures', start, end }, used };
}

/** The whole tree for one tab, already shaped. */
export function buildTabSheetEntries(m: TabSheetModel): SheetEntry[] {
  const { t } = m;
  const out: SheetEntry[] = [];

  // 1. THE GESTURES, as icons.
  const { strip, used } = topStrip(m);
  if (strip.start.length + strip.end.length > 0) out.push(strip);
  if (m.browser?.page) out.push(control('page'));
  out.push(divider('d-top'));

  // 2. CONTEXTUAL: who drives it, where it lives. Only what exists now.
  const c = m.contextual ?? {};
  if (c.takeControl) out.push(action({ id: 'take-control', label: t('browser.agent.takeControl'), icon: Hand, onSelect: c.takeControl, testId: 'tab-sheet-take-control' }));
  if (c.returnToChat) out.push(action({ id: 'return-to-chat', label: t('topicBrowser.returnToChat'), icon: CornerUpLeft, onSelect: c.returnToChat, testId: 'browser-tab-return-to-window' }));
  if (c.openAsTab) out.push(action({ id: 'open-as-tab', label: t('topicBrowser.openAsTab'), icon: ExternalLink, onSelect: c.openAsTab, testId: 'tab-sheet-open-as-tab' }));
  if (c.openInProject) out.push(action({ id: 'open-in-project', label: t('board.task.openTabInProject'), icon: ArrowUpRight, onSelect: c.openInProject, testId: 'tab-menu-open-in-project', title: t('board.task.openTabInProjectTitle') }));
  if (c.backToSpawner) out.push(action({ id: 'back-to-spawner', label: t('browser.spawner.title'), icon: CornerUpLeft, onSelect: c.backToSpawner, testId: 'browser-tab-spawner' }));
  if (m.sound) out.push(action({ id: 'sound', label: t(m.sound.muted ? 'browser.sound.turnOn' : 'browser.sound.turnOff'), icon: m.sound.muted ? VolumeX : Volume2, onSelect: m.sound.toggle, testId: 'tab-sheet-sound' }));

  // 3. SEARCH, then the rows of this kind of tab.
  if (m.find) {
    out.push(action({ id: 'find', label: t(FIND_LABEL[m.kind] ?? 'find.label'), icon: Search, onSelect: m.find, testId: 'tab-menu-find', hint: m.focused ? m.hints?.find : undefined }));
  }
  if (m.chatSettings) out.push(action({ id: 'chat-settings', label: t('chat.panel.topicSettings'), icon: Settings, onSelect: m.chatSettings, testId: 'tab-sheet-chat-settings' }));
  out.push(...(m.kindRows ?? []));
  if (m.tools?.console) out.push(control('console'));
  if (m.tools?.downloads) out.push(control('downloads'));
  if (m.devices) {
    out.push({
      kind: 'level', id: 'devices', label: t('tabSheet.level.devices'), icon: MonitorSmartphone, tail: m.devices.tail,
      children: [
        ...(m.devices.share ? [control('share')] : []),
        ...(m.devices.layout ? [control('mirror-layout')] : []),
      ],
    });
  }
  if (m.tools) {
    const { devTools, forgetSite } = m.tools;
    out.push({
      kind: 'level', id: 'tools', label: t('tabSheet.level.tools'), icon: Wrench,
      children: [
        ...(m.tools.engine ? [control('engine')] : []),
        ...(m.tools.render ? [control('render')] : []),
        ...(devTools ? [action({ id: 'devtools', label: t('tabSheet.devTools'), icon: Code2, onSelect: devTools, hint: m.tools.devToolsHint, testId: 'browser-tab-devtools' })] : []),
        ...(forgetSite ? [divider('d-forget'), action({ id: 'forget-site', label: t('browser.forget.label'), icon: Trash2, onSelect: forgetSite, danger: true, testId: 'browser-tab-forget-site' })] : []),
      ],
    });
  }

  // 4. WHAT EVERY TAB CAN DO, one level down, and the close.
  out.push(divider('d-tab'));
  out.push({ kind: 'level', id: 'this-tab', label: t('tabSheet.level.thisTab'), icon: PanelTop, children: thisTabRows(m, used) });
  if (m.close) out.push(action({ id: 'close', label: t('tab.menu.close'), icon: X, onSelect: m.close, testId: 'tab-sheet-close', hint: m.focused ? m.hints?.close : undefined }));

  return shapeLevels(out);
}

/** «This tab»: its name and link, where it stands, and the other tabs. */
function thisTabRows(m: TabSheetModel, used: Set<string>): SheetEntry[] {
  const { t } = m;
  const rows: SheetEntry[] = [];
  const tab = m.tab;
  if (tab) {
    if (tab.rename && !used.has('rename')) rows.push(control('rename'));
    for (const pin of tab.pins) {
      const id = `pin-${pin.scope}`;
      if (used.has(id)) continue;
      rows.push(action({
        id, label: pinLabel(t, pin.scope, pin.pinned), icon: pin.pinned ? PinOff : Pin, onSelect: pin.toggle,
        testId: `tab-menu-pin-${pin.scope === 'project' ? 'project' : 'tab'}`,
      }));
    }
    if (tab.copyLink && !used.has('copy-link')) {
      rows.push(action({
        id: 'copy-link', label: t(tab.copyLinkIsTabOfPage ? 'tab.menu.copyTabLink' : 'tab.menu.copyLink'), icon: Link2,
        onSelect: tab.copyLink, title: t('tab.copyLink'), testId: 'tab-sheet-copy-link',
      }));
    }
    if (tab.keepSeparate) rows.push(action({ id: 'keep-separate', label: t('tabSheet.keepSeparate'), icon: Columns2, onSelect: tab.keepSeparate, title: t('tabSheet.keepSeparate.hint'), testId: 'tab-sheet-keep-separate' }));
  }
  const l = m.layout;
  if (l) {
    rows.push(divider('d-split'));
    // The four sides, each with the glyph of where the pane goes (SPLIT-05).
    const sides = gestures(
      l.splitLeft && { id: 'split-left', label: t('tab.menu.splitLeft'), icon: PanelLeft, onSelect: l.splitLeft, testId: 'tab-sheet-split-left' },
      l.splitRight && { id: 'split-right', label: t('tab.menu.splitRight'), icon: PanelRight, onSelect: l.splitRight, testId: 'tab-sheet-split-right' },
      l.splitUp && { id: 'split-up', label: t('tab.menu.splitUp'), icon: PanelTop, onSelect: l.splitUp, testId: 'tab-sheet-split-up' },
      l.splitDown && { id: 'split-down', label: t('tab.menu.splitDown'), icon: PanelBottom, onSelect: l.splitDown, testId: 'tab-sheet-split-down' },
    );
    if (sides.length > 0) rows.push({ kind: 'strip', id: 'split', label: t('tabSheet.split'), start: [], end: sides });
    if (l.equalize) rows.push(action({ id: 'equalize', label: t('tab.menu.equalize'), icon: Proportions, onSelect: l.equalize, testId: 'tab-sheet-equalize' }));
    if (l.resetLayout) rows.push(action({ id: 'reset-layout', label: t('tab.menu.resetLayout'), icon: LayoutGrid, onSelect: l.resetLayout, title: t('tab.flattenSplits'), testId: 'tab-sheet-reset-layout' }));
    if (l.zoom) {
      const zoom = l.zoom;
      if (zoom.zoomed) {
        rows.push(action({ id: 'unzoom', label: t('tab.menu.unzoom'), icon: Minimize2, onSelect: () => zoom.toggle('derived'), testId: 'tab-menu-unzoom' }));
      } else {
        rows.push(action({ id: 'zoom-pane', label: t('tab.menu.zoom'), icon: Maximize2, onSelect: () => zoom.toggle('derived'), testId: 'tab-menu-zoom' }));
        rows.push(action({ id: 'zoom-cell', label: t('tab.menu.zoomCellOnly'), icon: Maximize, onSelect: () => zoom.toggle('cell'), testId: 'tab-menu-zoom-cell' }));
      }
    }
    if (l.moveToGroup) {
      const g = l.moveToGroup;
      rows.push({
        kind: 'level', id: 'move-to-group', label: t('tab.moveToGroup'), icon: Layers, tail: g.currentName,
        children: [
          ...g.groups.map((group) => action({
            id: `group-${group.id}`, label: group.name, icon: group.current ? Check : undefined,
            onSelect: () => g.move(group.id), current: group.current,
          })),
          ...(g.newGroup ? [action({ id: 'new-group', label: t('tab.newGroup'), icon: Plus, onSelect: g.newGroup, testId: 'tab-sheet-new-group' })] : []),
        ],
      });
    }
    if (l.detach) rows.push(action({ id: 'detach', label: t('tab.splitOut'), icon: Columns2, onSelect: l.detach, title: t('tab.splitOut.hint'), testId: 'tab-sheet-detach' }));
    if (l.reattach) rows.push(action({ id: 'reattach', label: t('tab.reattach'), icon: Combine, onSelect: l.reattach, title: t('tab.reattach.hint'), testId: 'tab-sheet-reattach' }));
    if (l.popOut) rows.push(action({ id: 'pop-out', label: t('tab.popOut'), icon: ExternalLink, onSelect: l.popOut, title: t('tab.popOut.hint'), testId: 'tab-sheet-pop-out' }));
    if (l.popIn) rows.push(action({ id: 'pop-in', label: t('tab.popIn'), icon: ExternalLink, onSelect: l.popIn, title: t('tab.popIn.hint'), testId: 'tab-sheet-pop-in' }));
    if (l.popOutGroup) rows.push(action({ id: 'pop-out-group', label: t('tab.popOutGroup'), icon: ExternalLink, onSelect: l.popOutGroup, title: t('tab.popOutGroup.hint'), testId: 'tab-sheet-pop-out-group' }));
  }
  // The other tabs, and what cannot be undone: last, away from the rest.
  rows.push(divider('d-others'));
  if (m.closeOthers) rows.push(action({ id: 'close-others', label: t('tab.menu.closeOthers'), icon: X, onSelect: m.closeOthers, testId: 'tab-sheet-close-others' }));
  if (m.deleteChat) rows.push(action({ id: 'delete-chat', label: t('deleteChat.menu'), icon: Trash2, onSelect: m.deleteChat, danger: true, testId: 'tab-sheet-delete-chat' }));
  return rows;
}
