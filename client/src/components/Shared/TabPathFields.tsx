/**
 * THE PATH, EDITED WHERE IT IS WRITTEN (TABSHEET-01): a file of a project, the
 * folder of the Mac's files, a project. The same field as a browser tab's
 * (`TabField`); each kind says what it writes, what it proposes and where
 * Enter goes.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { File, Folder, FolderOpen } from 'lucide-react';
import { TabField, type FieldSource } from './TabAddressField';
import type { NewTabRow } from '../Browser/NewTabRows';
import { ProjectFavicon } from './ProjectFavicon';
import { useTopics, useWorkspaceProjects } from '../../contexts/TopicsContext';
import { usePaneSheetChrome, type FolderPaneChrome } from '../../state/paneSheetChrome';
import { sheetChromeKey } from '../../lib/tabPathField';
import type { Pane } from '../../types';
import { filesApi } from '../../lib/apiWorkspace';
import { homeFilesApi, joinPath } from '../../lib/homeFiles';
import { getProjectLabel, useProjectNames } from '../../lib/projectLabel';
import { createPaneId, isTaskWorkspacePath } from '../../state/pane/adapters';
import { projectRootOf } from '../../state/projectRoots';
import { addCatalogue } from '../../lib/i18n';
import TAB_SHEET_EN from '../../lib/i18n-tab-sheet-en';
import TAB_SHEET_IT from '../../lib/i18n-tab-sheet-it';
import { useT } from '../../hooks/useT';

addCatalogue('it', TAB_SHEET_IT);
addCatalogue('en', TAB_SHEET_EN);

/** Enough to choose from without becoming a second file tree. */
const ROWS = 8;
const ICON = 16;

interface FieldProps {
  anchor: () => HTMLElement | null;
  panelRef: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onCommands: () => void;
}

const separatorOf = (path: string) => (path.includes('\\') && !path.includes('/') ? '\\' : '/');
const nameOf = (path: string) => path.slice(path.lastIndexOf(separatorOf(path)) + 1);
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf(separatorOf(path))));
/** `path` as written from `root`: the root itself is nothing. */
const under = (root: string, path: string) => (path === root ? '' : path.startsWith(root) ? path.slice(root.length + 1) : path);

function FilePathField({ filePath, projectPath, ...field }: FieldProps & {
  filePath: string;
  projectPath: string;
}) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    let gone = false;
    filesApi.flatList(projectPath).then((r) => { if (!gone) setFiles(r.files); }, () => { /* the path can still be typed */ });
    return () => { gone = true; };
  }, [projectPath]);
  const short = under(projectPath, filePath);
  const { onClose } = field;
  const open = (path: string) => {
    onClose();
    window.dispatchEvent(new CustomEvent('open-file', { detail: { path, topicId: createPaneId('project', projectPath) } }));
  };
  const absolute = (path: string) => (path.startsWith('/') ? path : joinPath(projectPath, path));
  const wanted = typed?.trim().toLocaleLowerCase();
  // Untouched: the files beside this one. Typed: any file of the project whose path says it.
  const listed = files.map((f) => under(projectPath, absolute(f)));
  const found = wanted
    ? listed.filter((f) => f.toLocaleLowerCase().includes(wanted))
    : listed.filter((f) => folderOf(f) === folderOf(short) && f !== short);
  const rows: NewTabRow[] = found.slice(0, ROWS).map((path) => ({
    key: path, kind: 'file', value: path, icon: <File size={ICON} />,
    text: nameOf(path), detail: folderOf(path) || undefined, mark: typed ?? undefined,
    enter: t('tabSheet.does.open'), run: () => open(absolute(path)),
  }));
  const source: FieldSource = {
    short, whole: filePath, icon: <File size={14} />,
    label: t('tabSheet.path'), placeholder: t('tabSheet.path'), testId: 'tab-path-input',
    typed, setTyped, rows,
    commit: (text) => { if (text.trim() !== short) open(absolute(text.trim())); else onClose(); },
  };
  return <TabField {...field} inputRef={inputRef} source={source} />;
}

function FolderPathField({ chrome, ...field }: FieldProps & { chrome: FolderPaneChrome }) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const { home, folder, children, go } = chrome;
  const short = under(home, folder);
  // The folder whose inside is proposed: what is typed up to its last separator;
  // untouched, the one that holds the open folder, so that its neighbours show.
  const sep = separatorOf(home);
  const cut = typed?.lastIndexOf(sep) ?? -1;
  const beside = folder === home ? folder : folderOf(folder);
  const parent = typed === null ? beside : cut < 0 ? home : typed.startsWith(sep) ? typed.slice(0, cut) : joinPath(home, typed.slice(0, cut));
  const [read, setRead] = useState<{ path: string; names: string[] }>({ path: '', names: [] });
  useEffect(() => {
    if (parent === folder) return;
    const abort = new AbortController();
    homeFilesApi.list(parent, abort.signal).then(
      ({ entries }) => setRead({ path: parent, names: entries.filter((e) => e.kind === 'folder').map((e) => e.name) }),
      () => { if (!abort.signal.aborted) setRead({ path: parent, names: [] }); },
    );
    return () => abort.abort();
  }, [parent, folder]);
  const names = parent === folder ? children : read.path === parent ? read.names : [];
  const last = (typed === null ? '' : typed.slice(cut + 1)).toLocaleLowerCase();
  const { onClose } = field;
  const open = (path: string) => { onClose(); go(path); };
  const rows: NewTabRow[] = names
    .filter((name) => (last.startsWith('.') || !name.startsWith('.')) && name.toLocaleLowerCase().startsWith(last))
    .sort((a, b) => Number(joinPath(parent, b) === folder) - Number(joinPath(parent, a) === folder) || a.localeCompare(b))
    .slice(0, ROWS)
    .map((name) => {
      const path = joinPath(parent, name);
      return {
        key: path, kind: 'folder', value: path, icon: <Folder size={ICON} />,
        text: name, detail: under(home, parent) || undefined,
        aside: t(path === folder ? 'tabSheet.row.current' : 'tabSheet.row.folder'),
        enter: t('tabSheet.does.open'), run: () => open(path),
      };
    });
  const source: FieldSource = {
    short, whole: folder, icon: <FolderOpen size={14} />,
    label: t('tabSheet.path'), placeholder: t('tabSheet.path'), testId: 'tab-path-input',
    typed, setTyped, rows,
    commit: (text) => {
      const path = text.trim().replace(/^~[/\\]?/, '').replace(/(?<=.)[/\\]$/, '');
      open(path.startsWith(sep) || /^[a-z]:/i.test(path) ? path : path ? joinPath(home, path) : home);
    },
  };
  return <TabField {...field} inputRef={inputRef} source={source} />;
}

function ProjectJumpField({ projectPath, ...field }: FieldProps & { projectPath: string }) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const topics = useTopics();
  const workspace = useWorkspaceProjects();
  useProjectNames();
  const paths = useMemo(() => {
    const used = Object.values(topics).flatMap((topic) => (topic.projectPath && !topic.archived && !isTaskWorkspacePath(topic.projectPath) ? [projectRootOf(topic.projectPath)] : []));
    return [...new Set([projectPath, ...workspace, ...used])];
  }, [topics, workspace, projectPath]);
  const short = getProjectLabel(projectPath);
  const { onClose } = field;
  const open = (path: string) => {
    onClose();
    window.dispatchEvent(new CustomEvent('topics:open-project', { detail: { projectPath: path } }));
  };
  const wanted = typed?.trim().toLocaleLowerCase() ?? '';
  const rows: NewTabRow[] = paths
    .filter((path) => !wanted || `${getProjectLabel(path)} ${path}`.toLocaleLowerCase().includes(wanted))
    .sort((a, b) => Number(b === projectPath) - Number(a === projectPath) || getProjectLabel(a).localeCompare(getProjectLabel(b)))
    .slice(0, ROWS)
    .map((path) => ({
      key: path, kind: 'project', value: path, icon: <ProjectFavicon path={path} size={ICON} fallback={<Folder size={ICON} />} />,
      text: getProjectLabel(path), mark: typed ?? undefined,
      aside: t(path === projectPath ? 'tabSheet.row.currentProject' : 'tabSheet.project'),
      enter: t('tabSheet.does.open'), run: () => open(path),
    }));
  const source: FieldSource = {
    short, whole: projectPath, icon: <ProjectFavicon path={projectPath} size={14} />,
    label: t('tabSheet.project'), placeholder: t('tabSheet.project'), testId: 'tab-path-input',
    typed, setTyped, rows,
    commit: () => onClose(),
  };
  return <TabField {...field} inputRef={inputRef} source={source} />;
}

/** The field of this tab's kind; nothing when its pane lends nothing to write. */
export function TabPathDoor({ pane, projectPath, ...field }: FieldProps & {
  pane: Pane;
  /** The project window the tab is in. */
  projectPath?: string;
}) {
  const chrome = usePaneSheetChrome(sheetChromeKey(pane));
  if (pane.type === 'project' && pane.projectPath) return <ProjectJumpField {...field} projectPath={pane.projectPath} />;
  if (chrome?.kind === 'folder') return <FolderPathField {...field} chrome={chrome} />;
  const project = chrome?.kind === 'file' ? chrome.projectPath : projectPath;
  return pane.type === 'file' && pane.filePath && project ? <FilePathField {...field} filePath={pane.filePath} projectPath={project} /> : null;
}
