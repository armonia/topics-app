/**
 * The files of this computer, in a tab (HOME-FILE-01..08): the places on the
 * left, the folder in the middle, what is selected on the right.
 *
 * Three doors before the list: from anywhere but the app on this computer the
 * page says where to go; the first time it asks what it is about to open; when
 * the system says no it names the permission and opens the panel that gives it.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import {
  Copy, CopyPlus, Download, FileText, Film, Folder, FolderOpen, FolderPlus, FolderSearch, HardDrive, House, Image, MessageSquarePlus, Monitor, Music, Pencil, Pin, PinOff, Plus, Search, Trash2,
  type LucideIcon,
} from 'lucide-react';
import { addCatalogue } from '../../lib/i18n';
import HOME_FILES_EN from '../../lib/i18n-home-files-en';
import HOME_FILES_IT from '../../lib/i18n-home-files-it';
import { useLocale, useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { useTopics } from '../../contexts/TopicsContext';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { ContextMenuPortal } from '../Shared/ContextMenuPortal';
import { EmptyState } from '../Shared/EmptyState';
import { Menu } from '../Shared/Menu';
import { PlaceRow } from '../Shared/PlaceRow';
import { Spinner } from '../Shared/Spinner';
import { useToast } from '../Shared/Toast';
import { RowMenuItem } from '../Sidebar/RowMenuItem';
import { revealLabelKey } from '../../lib/revealInFinder';
import { startDragPreview, endDragPreview } from '../../lib/dragPreview';
import { POPOVER_DIVIDER } from '../../lib/popoverStyles';
import type { HomeEntry } from '../../../../shared/home-files';
import {
  askAboutFiles, codeOf, folderOf, freeName, homeFilesApi, homeFilesHere, HomeFilesError, joinPath, LAST_FOLDER, nameOf, openHomeFile, placeLabels, togglePin,
  pathOf, sortEntries, typedRow, useHomeSession, type HomePlaceId, type HomeSession, type Sort, type SortKey,
} from '../../lib/homeFiles';
import { commandOf, keep, NOTHING, select, selectAll, type FileCommand, type SelectMode, type Selection } from '../../lib/homeFilesSelection';
import { publishPaneSheetChrome, retirePaneSheetChrome } from '../../state/paneSheetChrome';
import { HomeFilePreview } from './HomeFilePreview';
import { HomeFilesList, HOME_FILES_DRAG } from './HomeFilesList';
import { ConsentCard, ElsewhereCard, PermissionCard } from './HomeFilesDoors';

addCatalogue('it', HOME_FILES_IT);
addCatalogue('en', HOME_FILES_EN);

const MAC = /mac/i.test(navigator.platform);
const SORT_KEY = 'home-files:sort';
const HIDDEN_KEY = 'home-files:dotfiles';
const PINNED_KEY = 'home-files:pinned';
const UNDO_MS = 8_000;
/** Folders kept as they were last seen, to draw them again at once. */
const SEEN_MAX = 20;
/** Letters typed one after the other name one file; after a pause they start another. */
const TYPED_MS = 700;

const PLACE_ICON: Record<HomePlaceId, LucideIcon> = {
  home: House, desktop: Monitor, documents: FileText, downloads: Download, pictures: Image, music: Music, videos: Film,
};

const stored = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key: string, value: string): void => { try { localStorage.setItem(key, value); } catch { /* the next visit starts from the default */ } };

function storedSort(): Sort {
  const [key, way] = (stored(SORT_KEY) ?? '').split(' ');
  return key === 'mtime' || key === 'size' || key === 'name' ? { key, down: way === 'down' } : { key: 'name', down: false };
}

function storedPins(): string[] {
  try {
    const list: unknown = JSON.parse(stored(PINNED_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
  } catch { return []; }
}

export function HomeFilesPane() {
  const session = useHomeSession();
  if (!homeFilesHere()) return <ElsewhereCard />;
  return session ? <HomeFiles key={session.home} session={session} /> : <ConsentCard />;
}

type Undo = { kind: 'trash'; ids: string[] } | { kind: 'move'; pairs: { from: string; to: string }[] };
interface FolderState { path: string; entries: HomeEntry[] }
/** `on`: the selected rows, the open folder, or the place whose path it is. */
interface MenuAt { x: number; y: number; on: 'rows' | 'folder' | { place: string } }

/** The folder where most of the person's projects are, when it is not already among the places. */
function useProjectsPlace(session: HomeSession): string | null {
  const topics = useTopics();
  return useMemo(() => {
    const count = new Map<string, number>();
    for (const project of new Set(Object.values(topics).map((topic) => topic.projectPath ?? ''))) {
      if (!project.startsWith(`${session.home}/`) && !project.startsWith(`${session.home}\\`)) continue;
      const top = joinPath(session.home, project.slice(session.home.length + 1).split(/[\\/]/)[0]!);
      if (top !== project && !nameOf(top).startsWith('.')) count.set(top, (count.get(top) ?? 0) + 1);
    }
    const best = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return best && !session.places.some((p) => p.path === best) ? best : null;
  }, [topics, session]);
}

function HomeFiles({ session }: { session: HomeSession }) {
  const tr = useT();
  const locale = useLocale();
  const toast = useToast();
  const { isMobile } = useMobile();
  const projectsPlace = useProjectsPlace(session);

  const [folder, setFolder] = useState<FolderState | null>(null);
  const [failure, setFailure] = useState<{ code: string; panel?: string; path: string } | null>(null);
  const [sort, setSort] = useState<Sort>(storedSort);
  const [systemFiles, setSystemFiles] = useState(() => stored(HIDDEN_KEY) !== 'hidden');
  const [selection, setSelection] = useState<Selection>(NOTHING);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [large, setLarge] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [pinned, setPinned] = useState(storedPins);
  const [found, setFound] = useState<{ q: string; entries: HomeEntry[] } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const sortRef = useRef(sort);
  const shownRef = useRef<string | null>(null);
  useLayoutEffect(() => { sortRef.current = sort; shownRef.current = folder?.path ?? null; }, [sort, folder]);

  const root = useRef<HTMLDivElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const openCommands = useRef<(() => void) | null>(null);
  const newButton = useRef<HTMLDivElement>(null);
  const trail = useRef<{ back: string[]; forward: string[] }>({ back: [], forward: [] });
  const asked = useRef<AbortController | null>(null);
  const seen = useRef(new Map<string, FolderState>());
  const undos = useRef<Undo[]>([]);
  const clipboard = useRef<string[]>([]);
  const typed = useRef({ text: '', at: 0 });
  const dragged = useRef<string[]>([]);
  const page = useRef(1);
  const middle = useRef<HTMLElement>(null);

  const explain = useCallback((code: string) => {
    const key = `homeFiles.error.${code}`;
    const text = tr(key);
    return text === key ? tr('homeFiles.error.failed') : text;
  }, [tr]);

  // ── The folder ──

  /** Reads a folder; `pick` is what stays, or becomes, selected in it. */
  const read = useCallback(async (path: string, pick?: readonly string[]): Promise<boolean> => {
    asked.current?.abort();
    const abort = new AbortController();
    asked.current = abort;
    const show = (next: FolderState) => {
      seen.current.delete(next.path);
      seen.current.set(next.path, next);
      if (seen.current.size > SEEN_MAX) seen.current.delete(seen.current.keys().next().value!);
      setFolder(next);
      setNow(Date.now());
      setFailure(null);
    };
    // A folder already seen is drawn as it was, at once, while the disk is asked again.
    const known = path === shownRef.current ? undefined : seen.current.get(path);
    if (known) {
      show(known);
      if (pick) setSelection({ selected: new Set(pick), anchor: -1, cursor: -1 });
    }
    for (;;) {
      try {
        // By name a large folder can be drawn before its dates and sizes are known; one already on the screen has them.
        const next = await homeFilesApi.list(path, abort.signal, sortRef.current.key === 'name' && !known && path !== shownRef.current);
        if (abort.signal.aborted) return false;
        show(next);
        if (pick && !known) setSelection({ selected: new Set(pick), anchor: -1, cursor: -1 });
        store(LAST_FOLDER, next.path);
        if (next.rough) {
          const whole = await homeFilesApi.list(path, abort.signal);
          if (!abort.signal.aborted) show(whole);
        }
        return true;
      } catch (error) {
        if (abort.signal.aborted) return false;
        const code = codeOf(error);
        setFailure({ code, path, ...(error instanceof HomeFilesError && error.panel ? { panel: error.panel } : {}) });
        // The system is asking the person right now: the answer is worth waiting for, on this page only.
        if (code !== 'macos_waiting') return false;
        await new Promise((next) => setTimeout(next, 800));
        if (abort.signal.aborted) return false;
      }
    }
  }, []);

  const current = folder?.path ?? session.home;
  const go = useCallback((path: string, pick: readonly string[] = []) => {
    setQuery('');
    setRenaming(null);
    if (path !== current) trail.current = { back: [...trail.current.back, current].slice(-50), forward: [] };
    void read(path, pick);
  }, [current, read]);

  const step = useCallback((way: 'back' | 'forward') => {
    const other = way === 'back' ? 'forward' : 'back';
    const path = trail.current[way].at(-1);
    if (!path) return;
    trail.current = { ...trail.current, [way]: trail.current[way].slice(0, -1), [other]: [...trail.current[other], current] };
    void read(path, [current]);
  }, [current, read]);

  // The folder of the last visit, or the home folder when it is gone.
  useEffect(() => {
    const last = stored(LAST_FOLDER);
    void (async () => { if (!last || !(await read(last, []))) { if (!last) await read(session.home, []); } })();
    return () => asked.current?.abort();
  }, [read, session.home]);

  // Asked from elsewhere in the app, and again whenever the window comes back: files change outside it.
  useEffect(() => {
    const onFolder = (e: Event) => { const path = (e as CustomEvent<{ path?: string }>).detail?.path; if (path) go(path); };
    const onFocus = () => { if (!renaming) void read(current); };
    window.addEventListener('topics:home-files-folder', onFolder);
    window.addEventListener('focus', onFocus);
    return () => { window.removeEventListener('topics:home-files-folder', onFolder); window.removeEventListener('focus', onFocus); };
  }, [current, go, read, renaming]);

  // ── The search ──

  const q = query.trim();
  useEffect(() => {
    if (q.length < 2) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      homeFilesApi.search(current, q, abort.signal).then(
        (entries) => setFound({ q, entries }),
        () => { if (!abort.signal.aborted) setFound({ q, entries: [] }); },
      );
    }, 160);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [current, q]);

  const rows = useMemo(() => {
    const own = (folder?.entries ?? []).filter((e) => systemFiles || !e.name.startsWith('.'));
    if (!q) return sortEntries(own, sort);
    // What is on the screen answers at the first letter; what the index knows joins it below.
    const wanted = q.toLocaleLowerCase();
    const here = sortEntries(own.filter((e) => e.name.toLocaleLowerCase().includes(wanted)), sort);
    const elsewhere = found && q.startsWith(found.q) ? found.entries.filter((e) => e.folder !== current && e.name.toLocaleLowerCase().includes(wanted)) : [];
    return [...here, ...elsewhere];
  }, [folder, systemFiles, q, sort, found, current]);
  const paths = useMemo(() => rows.map((e) => pathOf(current, e)), [rows, current]);

  // A selection follows its files when the list changes under it, and forgets those that went.
  const [listed, setListed] = useState(paths);
  if (listed !== paths) {
    setListed(paths);
    setSelection((was) => keep(paths, was));
  }

  const chosen = useMemo(() => rows.filter((_, i) => selection.selected.has(paths[i]!)), [rows, paths, selection]);
  const chosenPaths = useMemo(() => paths.filter((p) => selection.selected.has(p)), [paths, selection]);

  // ── What can be done ──

  const refresh = useCallback((pick?: readonly string[]) => read(current, pick), [current, read]);

  const open = useCallback((entry: HomeEntry) => {
    const path = pathOf(current, entry);
    if (entry.kind === 'folder') go(path);
    else if (entry.kind === 'file') openHomeFile(path);
    else toast.info(tr(entry.outside ? 'homeFiles.link.outside' : 'homeFiles.link.broken'));
  }, [current, go, toast, tr]);

  /** The last thing done, or the very one a message names: another may have been done since. */
  const undo = useCallback(async (which?: Undo) => {
    const last = which ?? undos.current.at(-1);
    if (!last || !undos.current.includes(last)) return;
    undos.current = undos.current.filter((one) => one !== last);
    try {
      if (last.kind === 'trash') {
        const { failed } = await homeFilesApi.restore(last.ids);
        if (failed.length > 0) toast.warning(tr(failed[0]!.code === 'exists' ? 'homeFiles.undo.taken' : 'homeFiles.undo.inTrash'), 6_000);
      } else for (const { from, to } of last.pairs) await homeFilesApi.move(to, from);
    } catch (error) { toast.error(explain(codeOf(error))); }
    void refresh();
  }, [explain, refresh, toast, tr]);

  const trash = useCallback(async (list: readonly string[]) => {
    if (list.length === 0) return;
    try {
      const { done, failed } = await homeFilesApi.trash([...list]);
      const ids = done.filter((d) => d.undoable).map((d) => d.id);
      const step: Undo = { kind: 'trash', ids };
      if (ids.length > 0) undos.current.push(step);
      if (done.length > 0) {
        const text = done.length === 1 ? tr('homeFiles.trashed.one', { name: nameOf(done[0]!.path) }) : tr('homeFiles.trashed.many', { n: done.length });
        toast.toast('info', text, UNDO_MS, ids.length > 0 ? { label: tr('homeFiles.undo'), onClick: () => { void undo(step); } } : undefined);
      }
      if (failed.length > 0) toast.error(tr('homeFiles.trashFailed', { name: nameOf(failed[0]!.item), reason: explain(failed[0]!.code) }));
    } catch (error) { toast.error(explain(codeOf(error))); }
    void refresh();
  }, [explain, refresh, toast, tr, undo]);

  /** Moves or copies into `into`, one by one: a taken name stops that one, and says so. */
  const bring = useCallback(async (from: readonly string[], into: string, how: 'move' | 'copy') => {
    const moved: { from: string; to: string }[] = [];
    let refused: { name: string; code: string } | null = null;
    const taken = new Set(into === current ? (folder?.entries ?? []).map((e) => e.name.toLowerCase()) : []);
    for (const path of from) {
      // Copied where it already is, a file gets the next free name, as every file manager does.
      const here = how === 'copy' && folderOf(path) === into;
      const name = here ? freeName(nameOf(path), taken, tr('homeFiles.copyWord')) : nameOf(path);
      const to = joinPath(into, name);
      if (to === path) continue;
      try {
        await homeFilesApi[how](path, to);
        taken.add(name.toLowerCase());
        moved.push({ from: path, to });
      } catch (error) { refused ??= { name: nameOf(path), code: codeOf(error) }; }
    }
    if (how === 'move' && moved.length > 0) {
      const step: Undo = { kind: 'move', pairs: moved };
      undos.current.push(step);
      const text = moved.length === 1 ? tr('homeFiles.moved.one', { name: nameOf(moved[0]!.to), folder: nameOf(into) }) : tr('homeFiles.moved.many', { n: moved.length, folder: nameOf(into) });
      toast.toast('info', text, UNDO_MS, { label: tr('homeFiles.undo'), onClick: () => { void undo(step); } });
    }
    if (refused) toast.error(tr('homeFiles.notMoved', { name: refused.name, reason: explain(refused.code) }), 6_000);
    void refresh(into === current ? moved.map((m) => m.to) : undefined);
  }, [current, explain, folder, refresh, toast, tr, undo]);

  const create = useCallback(async (kind: 'file' | 'folder') => {
    setNewOpen(false);
    setQuery('');
    const taken = new Set((folder?.entries ?? []).map((e) => e.name.toLowerCase()));
    const path = joinPath(current, freeName(tr(kind === 'folder' ? 'homeFiles.new.folderName' : 'homeFiles.new.fileName'), taken));
    try {
      await homeFilesApi.create(path, kind);
      await refresh([path]);
      setRenaming(path);
    } catch (error) { toast.error(explain(codeOf(error))); }
  }, [current, explain, folder, refresh, toast, tr]);

  const rename = useCallback(async (path: string, name: string | null) => {
    setRenaming(null);
    root.current?.querySelector<HTMLElement>('[role=grid]')?.focus();
    const wanted = name?.trim();
    if (!wanted || wanted === nameOf(path)) return;
    if (/[\\/]/.test(wanted) || wanted === '.' || wanted === '..') { toast.error(explain('bad_name')); return; }
    const to = joinPath(folderOf(path), wanted);
    try {
      await homeFilesApi.move(path, to);
      undos.current.push({ kind: 'move', pairs: [{ from: path, to }] });
      void refresh([to]);
    } catch (error) { toast.error(tr('homeFiles.notRenamed', { name: nameOf(path), reason: explain(codeOf(error)) }), 6_000); }
  }, [explain, refresh, toast, tr]);

  const ask = useCallback((list: readonly string[]) => {
    askAboutFiles([...list]).catch((error: unknown) => toast.error(explain(codeOf(error))));
  }, [explain, toast]);

  const showOutside = useCallback((path: string, inside: boolean) => {
    homeFilesApi.reveal(path, inside).catch((error: unknown) => toast.error(explain(codeOf(error))));
  }, [explain, toast]);

  const run = useCallback((command: FileCommand) => {
    switch (command) {
      case 'open': if (chosen[0]) open(chosen[0]); return;
      case 'up': if (current !== session.home) go(folderOf(current), [current]); return;
      case 'rename': if (chosenPaths.length === 1) setRenaming(chosenPaths[0]!); return;
      case 'trash': void trash(chosenPaths); return;
      case 'undo': void undo(); return;
      case 'copy': clipboard.current = [...chosenPaths]; return;
      case 'paste': void bring(clipboard.current, current, 'copy'); return;
      case 'moveHere': void bring(clipboard.current, current, 'move'); return;
      case 'duplicate': void bring(chosenPaths, current, 'copy'); return;
      case 'newFolder': void create('folder'); return;
      case 'selectAll': setSelection((was) => selectAll(paths, was)); return;
      case 'preview': setLarge((was) => !was); return;
      case 'back': step('back'); return;
      case 'forward': step('forward'); return;
      case 'hidden': setSystemFiles((was) => { store(HIDDEN_KEY, was ? 'hidden' : 'shown'); return !was; }); return;
      case 'search':
        if (searchField.current) searchField.current.focus(); else openCommands.current?.();
        return;
      case 'clear': setSelection(NOTHING); setLarge(false); return;
    }
  }, [bring, chosen, chosenPaths, create, current, go, open, paths, session.home, step, trash, undo]);

  const onPage = useCallback((count: number) => { page.current = count; }, []);
  const onKeyDown = useCallback((e: KeyboardEvent) => {
    // The buttons of the column titles and of the preview keep their own keys.
    if (renaming || (e.target as HTMLElement).closest('input, button')) return;
    const command = commandOf(e.nativeEvent, MAC);
    const take = () => { e.preventDefault(); e.stopPropagation(); };
    if (command) { take(); run(command); return; }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const last = rows.length - 1;
    const at = selection.cursor;
    const jump: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at < 0 ? last : at - 1, PageDown: at + page.current, PageUp: at - page.current, Home: 0, End: last };
    const to = jump[e.key];
    if (to !== undefined) {
      take();
      if (last >= 0) setSelection((was) => select(paths, was, Math.max(0, Math.min(last, to)), e.shiftKey ? 'extend' : 'only'));
      return;
    }
    if (e.key.length !== 1) return;
    take();
    const again = e.timeStamp - typed.current.at < TYPED_MS;
    typed.current = { text: (again ? typed.current.text : '') + e.key, at: e.timeStamp };
    const row = typedRow(rows, typed.current.text, again ? Math.max(0, at) : at + 1);
    if (row >= 0) setSelection((was) => select(paths, was, row));
  }, [paths, renaming, rows, run, selection.cursor]);

  // The rows of a folder leave the page with it, and the keys with them: whoever was on the old list goes on in the new one.
  const shownPath = folder?.path;
  const bare = rows.length === 0;
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (!shownPath || !middle.current || (at !== null && at !== document.body && !middle.current.contains(at))) return;
    (middle.current.querySelector<HTMLElement>('[role=grid]') ?? middle.current).focus({ preventScroll: true });
  }, [shownPath, bare]);

  // ── Pointer ──

  const onPress = useCallback((index: number, mode: SelectMode) => setSelection((was) => select(paths, was, index, mode)), [paths]);
  const onMenu = useCallback((e: MouseEvent, index: number) => {
    e.preventDefault();
    e.stopPropagation();
    setSelection((was) => (was.selected.has(paths[index]!) ? was : select(paths, was, index)));
    setMenu({ x: e.clientX, y: e.clientY, on: 'rows' });
  }, [paths]);
  const onFolderMenu = useCallback((e: MouseEvent) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, on: 'folder' });
  }, []);
  const onSort = useCallback((key: SortKey) => setSort((was) => {
    // The first press on a date or a size asks for the newest and the largest.
    const next = was.key === key ? { key, down: !was.down } : { key, down: key !== 'name' };
    store(SORT_KEY, `${next.key} ${next.down ? 'down' : 'up'}`);
    return next;
  }), []);

  const onDragStart = useCallback((e: DragEvent, index: number) => {
    const path = paths[index]!;
    const list = selection.selected.has(path) ? chosenPaths : [path];
    if (!selection.selected.has(path)) setSelection((was) => select(paths, was, index));
    dragged.current = [...list];
    e.stopPropagation();
    e.dataTransfer.setData(HOME_FILES_DRAG, String(list.length));
    e.dataTransfer.effectAllowed = 'copyMove';
    startDragPreview(e, { title: list.length === 1 ? nameOf(path) : tr('homeFiles.many', { n: list.length }) });
  }, [chosenPaths, paths, selection, tr]);
  const onDragOver = useCallback((e: DragEvent, into: string | null) => {
    if (!e.dataTransfer.types.includes(HOME_FILES_DRAG)) return;
    e.stopPropagation();
    const takes = into !== null && !dragged.current.some((path) => path === into || folderOf(path) === into);
    if (takes) { e.preventDefault(); e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move'; }
    setTarget(takes ? into : null);
  }, []);
  const onDrop = useCallback((e: DragEvent, into: string) => {
    if (!e.dataTransfer.types.includes(HOME_FILES_DRAG)) return;
    e.preventDefault();
    e.stopPropagation();
    setTarget(null);
    void bring(dragged.current, into, e.altKey ? 'copy' : 'move');
  }, [bring]);

  // ── The page ──

  const pin = (path: string) => {
    const next = togglePin(pinned, path);
    setPinned(next);
    store(PINNED_KEY, JSON.stringify(next));
  };
  const own = new Set([...session.places.map((p) => p.path), projectsPlace]);
  const places = placeLabels<{ path: string; label: string; icon: LucideIcon }>([
    ...session.places.map((p) => ({ path: p.path, label: tr(`homeFiles.place.${p.id}`), icon: PLACE_ICON[p.id] })),
    ...(projectsPlace ? [{ path: projectsPlace, label: nameOf(projectsPlace), icon: Folder }] : []),
    ...pinned.filter((path) => !own.has(path)).map((path) => ({ path, label: nameOf(path), icon: Folder })),
  ]);
  const childFolders = useMemo(() => (folder?.entries ?? []).filter((e) => e.kind === 'folder').map((e) => e.name), [folder]);
  useEffect(() => {
    publishPaneSheetChrome('home-files', {
      kind: 'folder', folder: folder?.path ?? '', home: session.home, children: childFolders,
      go: (path) => go(path),
      newFile: () => { void create('file'); },
      newFolder: () => { void create('folder'); },
      systemFiles: {
        on: systemFiles,
        toggle: () => setSystemFiles((was) => { store(HIDDEN_KEY, was ? 'hidden' : 'shown'); return !was; }),
      },
      find: () => { if (searchField.current) searchField.current.focus(); else openCommands.current?.(); },
    });
  }, [folder, session.home, childFolders, go, create, systemFiles]);
  useEffect(() => () => retirePaneSheetChrome('home-files'), []);
  const here = places.filter((p) => current === p.path || (p.path !== session.home && (current.startsWith(`${p.path}/`) || current.startsWith(`${p.path}\\`)))).sort((a, b) => b.path.length - a.path.length)[0];
  const revealLabel = tr(revealLabelKey(navigator.platform));
  const item = (icon: LucideIcon, label: string, act: () => void, testId?: string): ReactNode => (
    <RowMenuItem icon={icon} label={label} testId={testId} onClick={() => { setMenu(null); act(); }} />
  );
  const pinItem = (path: string): ReactNode => !own.has(path)
    && item(pinned.includes(path) ? PinOff : Pin, tr(pinned.includes(path) ? 'homeFiles.unpin' : 'homeFiles.pin'), () => pin(path), 'home-files-menu-pin');
  const readable = chosen.length > 0 && chosen.every((e) => e.kind === 'file' && !e.secret);

  // The folder is not written here: the tab says it and edits it (TABSHEET-01).
  // On the title's bar where there is room, in its menu where there is not.
  const reveal = <Button variant="outline" icon={FolderSearch} onClick={() => showOutside(chosenPaths[0] ?? current, chosenPaths.length === 0)} testId="home-files-reveal">{revealLabel}</Button>;
  const search = (width: string) => (
    <TextField
      inputRef={searchField}
      type="search"
      icon={Search}
      value={query}
      onChange={setQuery}
      testId="home-files-search"
      verbatim
      placeholder={tr('homeFiles.search')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') { e.stopPropagation(); setQuery(''); root.current?.querySelector<HTMLElement>('[role=grid]')?.focus(); }
        if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); setSelection((was) => select(paths, was, 0)); root.current?.querySelector<HTMLElement>('[role=grid]')?.focus(); }
      }}
      className={`${width} shrink-0`}
    />
  );

  return (
    <div
      ref={root}
      data-testid="home-files"
      onDragEnd={() => { setTarget(null); endDragPreview(); }}
      onMouseUp={(e) => { if (e.button === 3) step('back'); if (e.button === 4) step('forward'); }}
      className="under-chrome @container/home flex min-h-0 flex-1 flex-col bg-surface"
    >
      <PaneCommands tiers={[560, 860]}>
        {(tier) => tier === 0 ? (
          <CommandsMenu testId="home-files-commands" openRef={openCommands}>
            <div className="@container/home flex flex-col gap-3 px-3 pb-3 pt-1">
              {search('w-full')}
              <div className="flex flex-wrap gap-2">
                {reveal}
                <Button variant="outline" icon={FolderPlus} onClick={() => { void create('folder'); }}>{tr('homeFiles.new.folder')}</Button>
                <Button variant="outline" icon={FileText} onClick={() => { void create('file'); }}>{tr('homeFiles.new.file')}</Button>
              </div>
            </div>
          </CommandsMenu>
        ) : (
          <>
            {search(tier > 1 ? 'w-44' : 'w-28')}
            {tier > 1 && reveal}
            <div ref={newButton} className="shrink-0">
              <Button variant="outline" icon={Plus} expanded={newOpen} onClick={() => setNewOpen((was) => !was)} testId="home-files-new"><span className={tier > 1 ? '' : 'sr-only'}>{tr('homeFiles.new')}</span></Button>
            </div>
            <Menu open={newOpen} anchorRef={newButton} align="right" onClose={() => setNewOpen(false)} ariaLabel={tr('homeFiles.new')}>
              <RowMenuItem icon={FolderPlus} label={tr('homeFiles.new.folder')} onClick={() => { void create('folder'); }} testId="home-files-new-folder" />
              <RowMenuItem icon={FileText} label={tr('homeFiles.new.file')} onClick={() => { void create('file'); }} />
            </Menu>
          </>
        )}
      </PaneCommands>

      <div className="flex min-h-0 flex-1">
        <nav aria-label={tr('homeFiles.places')} className="under-chrome-scroll hidden w-44 shrink-0 flex-col gap-0.5 overflow-y-auto rule-below-bar border-r border-app-border-light p-2 @2xl/home:flex">
          {places.map(({ path, label, icon }) => (
            <PlaceRow key={path} icon={icon} label={label} current={here?.path === path} target={target === path} onOpen={() => go(path)} onDragOver={(e) => onDragOver(e, path)} onDrop={(e) => onDrop(e, path)}
              onMenu={own.has(path) ? undefined : (e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, on: { place: path } }); }} />
          ))}
        </nav>

        <section ref={middle} tabIndex={-1} aria-label={nameOf(current)} onKeyDown={onKeyDown} className="flex min-h-0 min-w-0 flex-1 outline-none">
        {failure ? (
          failure.code === 'macos_permission' || failure.code === 'macos_waiting'
            ? <PermissionCard waiting={failure.code === 'macos_waiting'} panel={failure.panel} name={nameOf(failure.path)} onRetry={() => { void read(failure.path); }} />
            : <EmptyState className="flex-1" icon={<FolderOpen size={28} />} title={explain(failure.code)} hint={nameOf(failure.path)} action={<div className="flex gap-2"><Button variant="outline" onClick={() => { void read(failure.path); }}>{tr('homeFiles.retry')}</Button><Button variant="primary" icon={House} onClick={() => go(session.home)}>{tr('homeFiles.goHome')}</Button></div>} />
        ) : folder === null ? (
          <div className="flex flex-1 items-center justify-center"><Spinner size="sm" /></div>
        ) : rows.length === 0 ? (
          <div className="flex flex-1 items-center justify-center" onContextMenu={onFolderMenu}>
            <EmptyState icon={q ? <Search size={28} /> : <FolderOpen size={28} />} title={tr(q ? 'homeFiles.noneFound' : 'homeFiles.empty')} hint={q || undefined} />
          </div>
        ) : (
          <HomeFilesList
            // A folder of its own starts from its own top.
            key={q ? 'search' : current}
            rows={rows} paths={paths} label={nameOf(current)} selection={selection} sort={sort} touch={isMobile} locale={locale} now={now}
            renaming={renaming} target={target} onSort={onSort} onPress={onPress} onOpen={open} onMenu={onMenu} onFolderMenu={onFolderMenu}
            onRename={rename} onPage={onPage} onDragStart={onDragStart} onDragOver={onDragOver} onDrop={onDrop}
          />
        )}
        </section>

        {!failure && chosen.length > 0 && (
          <HomeFilePreview
            entries={chosen} path={chosenPaths[0]!} locale={locale} now={now} large={large}
            onOpen={() => open(chosen[0]!)} onAsk={() => ask(chosenPaths)} onTrash={() => { void trash(chosenPaths); }}
          />
        )}
      </div>

      <ContextMenuPortal open={menu !== null} x={menu?.x ?? 0} y={menu?.y ?? 0} onClose={() => setMenu(null)} testId="home-files-menu">
        {typeof menu?.on === 'object' ? pinItem(menu.on.place) : menu?.on === 'rows' ? (
          <>
            {chosen.length === 1 && chosen[0]!.kind !== 'link' && item(chosen[0]!.kind === 'folder' ? FolderOpen : FileText, tr(chosen[0]!.kind === 'folder' ? 'homeFiles.openFolder' : 'homeFiles.openHere'), () => open(chosen[0]!))}
            {readable && item(MessageSquarePlus, tr(chosen.length === 1 ? 'homeFiles.ask' : 'homeFiles.askMany'), () => ask(chosenPaths))}
            {chosen.length === 1 && item(FolderSearch, revealLabel, () => showOutside(chosenPaths[0]!, false))}
            {chosen.length === 1 && chosen[0]!.kind === 'folder' && pinItem(chosenPaths[0]!)}
            {(chosen.length === 1 || readable) && <div className={POPOVER_DIVIDER} />}
            {chosen.length === 1 && item(Pencil, tr('homeFiles.rename'), () => run('rename'), 'home-files-menu-rename')}
            {item(CopyPlus, tr('homeFiles.duplicate'), () => run('duplicate'))}
            {item(Copy, tr('homeFiles.copy'), () => run('copy'))}
            <div className={POPOVER_DIVIDER} />
            {item(Trash2, tr('homeFiles.trash'), () => run('trash'), 'home-files-menu-trash')}
          </>
        ) : (
          <>
            {item(FolderPlus, tr('homeFiles.new.folder'), () => { void create('folder'); })}
            {item(FileText, tr('homeFiles.new.file'), () => { void create('file'); })}
            {clipboard.current.length > 0 && item(Copy, tr('homeFiles.paste'), () => run('paste'))}
            <div className={POPOVER_DIVIDER} />
            {item(HardDrive, revealLabel, () => showOutside(current, true))}
            {pinItem(current)}
            {item(Search, tr(systemFiles ? 'homeFiles.dotfiles.hide' : 'homeFiles.dotfiles.show'), () => run('hidden'))}
          </>
        )}
      </ContextMenuPortal>
    </div>
  );
}
