/**
 * The list of a folder: columns that sort, rows of one height, and only the rows
 * on the screen in the page, so a folder of ten thousand draws like one of ten.
 *
 * The focus stays on the grid and `aria-activedescendant` names the row: rows
 * that come and go with the scroll cannot hold a focus.
 */
import { memo, useCallback, useId, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent } from 'react';
import { ArrowDown, ArrowUp, Link2, LockKeyhole } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useLongPress, openContextMenuAt } from '../../hooks/useLongPress';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { getFileIconDef } from '../../lib/fileIcons';
import { roomUnderBar } from '../../lib/contentUnderBar';
import type { HomeEntry } from '../../../../shared/home-files';
import { sizeLabel, stemLength, visibleRange, whenLabel, type Sort, type SortKey } from '../../lib/homeFiles';
import type { SelectMode, Selection } from '../../lib/homeFilesSelection';

/** The mark of a drag born in this list, for the folders and the places that take it. */
export const HOME_FILES_DRAG = 'application/x-topics-home-files';

/** The mark of a cell with no value: a folder has no size of its own. */
const NO_VALUE = '–'; // allow-emdash: a mark, not a sentence
/** The accent, as in the approved board: a list of files is picked from, it is not a menu one is in. */
const PICKED = 'bg-primary/10 dark:bg-primary/25';

/** On a very wide window the name stops growing: a date a metre away from its name is read on the wrong row. */
const COLUMNS = 'grid grid-cols-[minmax(0,1fr)_--spacing(21)] @lg/files:grid-cols-[minmax(0,1fr)_--spacing(37)_--spacing(21)] @7xl/files:grid-cols-[minmax(0,--spacing(215))_--spacing(37)_--spacing(21)] items-center gap-3 px-2';
const HEADINGS: { key: SortKey; label: string; className: string }[] = [
  { key: 'name', label: 'homeFiles.column.name', className: 'flex' },
  { key: 'mtime', label: 'homeFiles.column.modified', className: 'hidden @lg/files:flex' },
  { key: 'size', label: 'homeFiles.column.size', className: 'flex justify-end' },
];

interface RowProps {
  entry: HomeEntry;
  path: string;
  index: number;
  /** Prefix of the row's id: two pages can be on the screen at once. */
  owner: string;
  top: number;
  height: number;
  selected: boolean;
  /** The row the keys are on, when the list has the focus. */
  current: boolean;
  renaming: boolean;
  /** Folders under a drag take a tint; everything else ignores it. */
  target: boolean;
  when: string;
  size: string;
  onPress: (index: number, mode: SelectMode) => void;
  onOpen: (entry: HomeEntry) => void;
  onMenu: (e: MouseEvent, index: number) => void;
  onRename: (path: string, name: string | null) => void;
  onDragStart: (e: DragEvent, index: number) => void;
  onDragOver: (e: DragEvent, folder: string | null) => void;
  onDrop: (e: DragEvent, folder: string) => void;
}

function RenameInput({ entry, onDone }: { entry: HomeEntry; onDone: (name: string | null) => void }) {
  const tr = useT();
  const ref = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(entry.name);
  const done = useRef(false);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.setSelectionRange(0, stemLength(entry));
  }, [entry]);
  const finish = (typed: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(typed);
  };
  return (
    <span role="presentation" className="-my-0.5 flex min-w-0 flex-1" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <TextField
        inputRef={ref}
        value={name}
        onChange={setName}
        size="sm"
        ariaLabel={tr('homeFiles.rename')}
        testId="home-files-rename"
        verbatim
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') { e.preventDefault(); finish(name); }
          if (e.key === 'Escape') { e.preventDefault(); finish(null); }
        }}
        onBlur={() => finish(name)}
        className="flex-1 [&_input]:text-prose"
      />
    </span>
  );
}

const Row = memo(function Row({ entry, path, index, owner, top, height, selected, current, renaming, target, when, size, onPress, onOpen, onMenu, onRename, onDragStart, onDragOver, onDrop }: RowProps) {
  const tr = useT();
  const press = useLongPress(openContextMenuAt);
  const { icon: Icon, color } = getFileIconDef(entry.name, entry.kind === 'folder');
  const folder = entry.kind === 'folder' ? path : null;
  return (
    <div
      {...press.handlers}
      id={`${owner}-${index}`}
      role="row"
      aria-rowindex={index + 2}
      aria-selected={selected}
      data-testid="home-files-row"
      data-name={entry.name}
      draggable={!renaming}
      onClick={(e) => { if (!press.consumeClick()) onPress(index, e.shiftKey ? 'extend' : e.metaKey || e.ctrlKey ? 'toggle' : 'only'); }}
      onDoubleClick={() => onOpen(entry)}
      onContextMenu={(e) => onMenu(e, index)}
      onDragStart={(e) => onDragStart(e, index)}
      onDragOver={(e) => onDragOver(e, folder)}
      onDrop={(e) => { if (folder) onDrop(e, folder); }}
      style={{ transform: `translateY(${top}px)`, height } as CSSProperties}
      className={`absolute inset-x-0 top-0 ${COLUMNS} cursor-default select-none rounded-md text-prose ${
        target ? 'bg-primary/15' : selected ? PICKED : 'hover:bg-app-hover'
      } ${current ? 'ring-1 ring-inset ring-primary/60' : ''}`}
    >
      <div role="gridcell" className="flex min-w-0 items-center gap-2">
        <span className="relative flex h-4 w-4 shrink-0 items-center justify-center" style={{ color }}>
          <Icon size={16} aria-hidden="true" />
          {entry.linked && <Link2 size={9} strokeWidth={3} className="absolute -bottom-1 -left-1 rounded-full bg-surface text-app-text-secondary" aria-hidden="true" />}
        </span>
        {renaming
          ? <RenameInput entry={entry} onDone={(name) => onRename(path, name)} />
          : <span className={`min-w-0 truncate ${entry.name.startsWith('.') || entry.kind === 'link' ? 'text-app-text-secondary' : 'text-app-text'}`}>{entry.name}</span>}
        {entry.secret && !renaming && <LockKeyhole size={12} className="shrink-0 text-app-text-tertiary" aria-label={tr('homeFiles.secret.badge')} />}
      </div>
      <div role="gridcell" className="hidden truncate text-compact text-app-text-secondary tabular-nums @lg/files:block">{when}</div>
      <div role="gridcell" className="truncate text-right text-compact text-app-text-secondary tabular-nums">{size}</div>
    </div>
  );
});

interface HomeFilesListProps {
  rows: readonly HomeEntry[];
  paths: readonly string[];
  label: string;
  selection: Selection;
  sort: Sort;
  touch: boolean;
  locale: string;
  now: number;
  renaming: string | null;
  target: string | null;
  onSort: (key: SortKey) => void;
  onPress: RowProps['onPress'];
  onOpen: RowProps['onOpen'];
  onMenu: RowProps['onMenu'];
  /** The empty part of the list: the menu of the folder itself. */
  onFolderMenu: (e: MouseEvent) => void;
  onRename: RowProps['onRename'];
  /** Told how many rows a page of keys jumps. */
  onPage: (rows: number) => void;
  onDragStart: RowProps['onDragStart'];
  onDragOver: RowProps['onDragOver'];
  onDrop: RowProps['onDrop'];
}

export function HomeFilesList(props: HomeFilesListProps) {
  const { rows, paths, label, selection, sort, touch, locale, now, renaming, target, onSort, onPage, onFolderMenu, onPress, onOpen, onMenu, onRename, onDragStart, onDragOver, onDrop } = props;
  const tr = useT();
  const owner = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const height = touch ? 44 : 30;
  const [view, setView] = useState({ top: 0, height: 900 });
  const [focused, setFocused] = useState(false);

  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    // By row, not by pixel: between two rows nothing on the page changes.
    const top = Math.floor(el.scrollTop / height) * height;
    const seen = el.clientHeight - roomUnderBar(el);
    setView((was) => (was.top === top && was.height === seen ? was : { top, height: seen }));
  }, [height]);

  useLayoutEffect(() => {
    measure();
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);

  useLayoutEffect(() => { onPage(Math.max(1, Math.floor(view.height / height) - 1)); }, [onPage, view.height, height]);

  // The row the keys moved to is brought into view, by the least that shows it whole.
  const { cursor } = selection;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || cursor < 0) return;
    const top = cursor * height;
    const seen = el.clientHeight - roomUnderBar(el);
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + height > el.scrollTop + seen) el.scrollTop = top + height - seen;
    measure();
  }, [cursor, height, measure]);

  const { from, to } = visibleRange(view.top, view.height, height, rows.length);
  const words = { today: tr('homeFiles.today'), yesterday: tr('homeFiles.yesterday') };

  return (
    <div className="under-chrome-headed @container/files flex min-h-0 min-w-0 flex-1 flex-col">
      <div role="presentation" data-line-at-bar="" className={`under-chrome-head ${COLUMNS} px-2 h-8 shrink-0 border-b border-app-border-light text-mini text-app-text-secondary`}>
        {HEADINGS.map(({ key, label: heading, className }) => {
          const active = sort.key === key;
          const Arrow = sort.down ? ArrowDown : ArrowUp;
          return (
            <div key={key} className={`${className} min-w-0`}>
              <Button variant="ghost" size="sm" onClick={() => onSort(key)} testId={`home-files-sort-${key}`} className={key === 'size' ? '-mr-2' : '-ml-2'}>
                <span className="sr-only">{tr(active ? (sort.down ? 'homeFiles.sort.down' : 'homeFiles.sort.up') : 'homeFiles.sort.by', { column: tr(heading) })}</span>
                <span className={active ? 'text-app-text' : ''} aria-hidden="true">{tr(heading)}</span>
                {active && <Arrow size={11} aria-hidden="true" />}
              </Button>
            </div>
          );
        })}
      </div>
      <div
        ref={scroller}
        role="grid"
        aria-label={label}
        aria-multiselectable="true"
        aria-rowcount={rows.length + 1}
        aria-activedescendant={cursor >= from && cursor < to ? `${owner}-${cursor}` : undefined}
        tabIndex={0}
        data-testid="home-files-list"
        onScroll={measure}
        onFocus={() => setFocused(true)}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}
        onContextMenu={(e) => { if (!(e.target as HTMLElement).closest('[role=row]')) onFolderMenu(e); }}
        onDragOver={(e) => onDragOver(e, null)}
        className="under-chrome-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-1 outline-none"
      >
        <div role="presentation" className="relative" style={{ height: rows.length * height }}>
          {rows.slice(from, to).map((entry, i) => {
            const index = from + i;
            const path = paths[index]!;
            return (
              <Row
                key={path}
                entry={entry}
                path={path}
                index={index}
                owner={owner}
                top={index * height}
                height={height}
                selected={selection.selected.has(path)}
                current={focused && cursor === index && selection.selected.size !== 1}
                renaming={renaming === path}
                target={target === path}
                when={entry.size < 0 ? '' : whenLabel(entry.mtime, now, locale, words)}
                size={entry.kind !== 'file' ? NO_VALUE : entry.size < 0 ? '' : sizeLabel(entry.size, locale)}
                onPress={onPress}
                onOpen={onOpen}
                onMenu={onMenu}
                onRename={onRename}
                onDragStart={onDragStart}
                onDragOver={onDragOver}
                onDrop={onDrop}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
