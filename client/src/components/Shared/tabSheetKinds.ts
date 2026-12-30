/**
 * WHAT EACH KIND OF TAB ADDS TO ITS SHEET (TABSHEET-03), bound: a file of a
 * project, the folder of the Mac's files, a project, a terminal, a chat. The
 * places are `tabSheetEntries`'; here only what exists is handed in, so a
 * command a pane cannot do now is simply not there.
 */
import { useMemo } from 'react';
import {
  Save, GitCompare, WrapText, Copy, FolderSearch, MessageSquarePlus, CopyPlus, Trash2, FilePlus, FolderPlus,
  SquareTerminal, FolderInput, FolderKanban, EyeOff, Eye, MessageSquare, Globe, Files, SquareKanban, GitBranch,
  Activity, Play, ClipboardCopy, FolderOpen,
} from 'lucide-react';
import type { KindCommands } from './tabSheetKindTypes';
import type { TabSheetTarget } from './tabSheetTypes';
import { useToast } from './Toast';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import TAB_SHEET_EN from '../../lib/i18n-tab-sheet-en';
import TAB_SHEET_IT from '../../lib/i18n-tab-sheet-it';
import { useGitStatusPeek } from '../../hooks/useGitStatus';
import { useRunningCountPeek } from '../../hooks/useScripts';
import { useDetectedScripts } from '../../hooks/useDetectedScripts';
import { useTerminalSessions } from '../../contexts/TopicsContext';
import { usePaneSheetChrome } from '../../state/paneSheetChrome';
import { requestProjectSection } from '../../state/projectSectionRequest';
import { createPaneId, getTerminalSessionFromPaneId, isTerminalPaneId } from '../../state/pane/adapters';
import { launchNewTab, type NewTabTarget } from '../../lib/newTabLaunch';
import { filesApi, scriptsApi } from '../../lib/apiWorkspace';
import { askAboutFiles, homeFilesApi } from '../../lib/homeFiles';
import { copyText } from '../../lib/clipboard';
import { apiFetch, serverHttpBase } from '../../lib/shell/net';
import { shellKind } from '../../lib/shell';
import { revealLabelKey, revealOffered } from '../../lib/revealInFinder';
import { sheetChromeKey } from '../../lib/tabPathField';
import { errMessage } from '../../lib/errMessage';

addCatalogue('it', TAB_SHEET_IT);
addCatalogue('en', TAB_SHEET_EN);

const icon = (id: string, label: string, Icon: typeof Save, onSelect?: () => void, extra: { disabled?: boolean; pressed?: boolean; flashes?: boolean } = {}) =>
  ({ id, label, icon: Icon, onSelect, testId: `tab-sheet-${id}`, ...extra });
const row = (id: string, label: string, Icon: typeof Save, onSelect: () => void, extra: { tail?: string; danger?: boolean } = {}) =>
  ({ kind: 'action' as const, id, label, icon: Icon, onSelect, testId: `tab-sheet-${id}`, ...extra });

export function useKindCommands(target: TabSheetTarget): KindCommands {
  const { pane, actions } = target;
  const t = useT();
  const toast = useToast();
  const lent = usePaneSheetChrome(sheetChromeKey(pane));
  const terminals = useTerminalSessions();
  const fileProject = lent?.kind === 'file' ? lent.projectPath : actions.linkContext?.projectPath;
  const projectPath = pane.type === 'project' ? pane.projectPath ?? '' : '';
  const git = useGitStatusPeek(pane.type === 'file' ? fileProject ?? '' : projectPath);
  const running = useRunningCountPeek(projectPath);
  const { scripts } = useDetectedScripts(projectPath);

  return useMemo<KindCommands>(() => {
    const failed = (key: string) => (e: unknown) => toast.error(t(key, { reason: errMessage(e) }));
    const canReveal = revealOffered(shellKind, serverHttpBase());
    const reveal = (path: string, action: 'reveal' | 'open' = 'reveal') => () => {
      filesApi.reveal(path, action).catch(failed('files.menu.revealFailed'));
    };
    const copy = (text: string) => () => {
      void copyText(text).then((ok) => { if (!ok) toast.error(t('objectMenu.copyFailed')); });
    };
    const copyPath = (path: string) => icon('copy-path', t('tabSheet.copyPath'), Copy, copy(path), { flashes: true });
    const revealIcon = (path: string) => icon('reveal', t(revealLabelKey(navigator.platform)), FolderSearch, reveal(path));
    const openFile = (path: string, project: string, diffProjectPath?: string) => {
      window.dispatchEvent(new CustomEvent('open-file', { detail: { path, topicId: createPaneId('project', project), diffProjectPath } }));
    };
    /** Opens beside this tab, never in its place. */
    const launch = (what: NewTabTarget) => () => { void launchNewTab(what, { paneId: pane.id, elsewhere: () => {} }); };

    if (pane.type === 'file' && pane.filePath) {
      const path = pane.filePath;
      const chrome = lent?.kind === 'file' ? lent : undefined;
      const project = fileProject;
      const changed = !!project && !pane.diff && !!git.gitStatus?.files.some((f) => `${project}/${f.path}` === path);
      return {
        kind: 'file',
        kindStart: [
          ...(chrome ? [icon('save', t('tabSheet.save'), Save, chrome.dirty ? chrome.save : undefined, { disabled: !chrome.dirty })] : []),
          ...(changed ? [icon('diff', t('tabSheet.compare'), GitCompare, () => openFile(path, project, project))] : []),
          ...(chrome?.wrap ? [icon('wrap', t('tabSheet.wrap'), WrapText, chrome.wrap.toggle, { pressed: chrome.wrap.on })] : []),
        ],
        kindEnd: [copyPath(path), ...(canReveal ? [revealIcon(path)] : [])],
        kindRows: [
          row('ask', t('tabSheet.askFile'), MessageSquarePlus, () => { askAboutFiles([path]).catch(failed('tabSheet.askFailed')); }),
          ...(project ? [row('duplicate', t('tabSheet.duplicate'), CopyPlus, () => {
            filesApi.duplicate(path).then((r) => openFile(r.newPath, project), failed('tabSheet.fileFailed'));
          })] : []),
          // Text not saved would be left behind by a file that is gone: save or discard first.
          ...(chrome && !chrome.dirty ? [row('trash', t('tabSheet.trash'), Trash2, () => {
            filesApi.remove(path).then(() => {
              (actions.onCloseImmediate ?? actions.onClose)?.(pane.id);
              toast.success(t('tabSheet.trashed'));
            }, failed('tabSheet.fileFailed'));
          })] : []),
        ],
      };
    }

    if (pane.type === 'home-files') {
      if (lent?.kind !== 'folder' || !lent.folder) return { kind: 'folder' };
      const folder = lent.folder;
      return {
        kind: 'folder',
        find: lent.find,
        kindStart: [
          icon('new-file', t('homeFiles.new.file'), FilePlus, lent.newFile),
          icon('new-folder', t('homeFiles.new.folder'), FolderPlus, lent.newFolder),
          icon('terminal-here', t('tabSheet.terminalHere'), SquareTerminal, launch({ kind: 'terminal', agent: 'shell', cwd: folder })),
        ],
        kindEnd: [
          copyPath(folder),
          ...(canReveal ? [icon('reveal', t(revealLabelKey(navigator.platform)), FolderSearch, () => { homeFilesApi.reveal(folder, false).catch(failed('files.menu.revealFailed')); })] : []),
        ],
        kindRows: [
          ...(folder !== lent.home ? [row('open-as-project', t('tabSheet.openAsProject'), FolderKanban, () => {
            window.dispatchEvent(new CustomEvent('topics:open-project', { detail: { projectPath: folder } }));
          })] : []),
          row('system-files', t(lent.systemFiles.on ? 'tabSheet.systemFiles.hide' : 'tabSheet.systemFiles.show'), lent.systemFiles.on ? EyeOff : Eye, lent.systemFiles.toggle),
        ],
      };
    }

    if (pane.type === 'project' && projectPath) {
      const status = git.gitStatus;
      const showSection = (section: 'git' | 'processes') => () => {
        requestProjectSection(projectPath, section);
        window.dispatchEvent(new CustomEvent('topics:open-project', { detail: { projectPath } }));
      };
      return {
        kind: 'project',
        find: () => { window.dispatchEvent(new CustomEvent('topics:search-files', { detail: { projectPath } })); },
        kindStart: [
          icon('new-chat', t('tabSheet.newChat'), MessageSquare, launch({ kind: 'chat', projectPath })),
          icon('new-terminal', t('tabSheet.newTerminal'), SquareTerminal, launch({ kind: 'terminal', projectPath, agent: 'shell' })),
          icon('new-page', t('tabSheet.newPage'), Globe, launch({ kind: 'view', projectPath, type: 'browser' })),
          icon('files', t('tabSheet.files'), Files, launch({ kind: 'view', projectPath, type: 'files' })),
        ],
        kindEnd: [copyPath(projectPath), ...(canReveal ? [icon('reveal', t(revealLabelKey(navigator.platform)), FolderSearch, reveal(projectPath, 'open'))] : [])],
        kindRows: [
          row('board', t('tabSheet.board'), SquareKanban, launch({ kind: 'view', projectPath, type: 'kanban' })),
          ...(status ? [row('git', 'Git', GitBranch, showSection('git'), {
            tail: status.files.length ? `${status.branch} · ${t(status.files.length === 1 ? 'tabSheet.git.file' : 'tabSheet.git.files', { n: String(status.files.length) })}` : status.branch,
          })] : []),
          row('processes', t('tabSheet.processes'), Activity, showSection('processes'), {
            tail: running ? t(running === 1 ? 'tabSheet.running.one' : 'tabSheet.running', { n: String(running) }) : undefined,
          }),
          ...(scripts.length ? [{
            kind: 'level' as const, id: 'scripts' as const, label: t('tabSheet.run'), icon: Play, tail: scripts.slice(0, 2).map((s) => s.name).join(', '),
            children: scripts.map((s) => row(`script-${s.id}`, s.name, Play, () => {
              scriptsApi.run(projectPath, s.id).then(showSection('processes'), failed('tabSheet.runFailed'));
            })),
          }] : []),
        ],
      };
    }

    if (isTerminalPaneId(pane.id)) {
      const sid = getTerminalSessionFromPaneId(pane.id);
      const cwd = terminals.find((s) => s.id === sid)?.cwd;
      if (!sid) return {};
      return {
        kindEnd: [icon('copy-output', t('tabSheet.copyOutput'), ClipboardCopy, () => {
          void apiFetch(`/api/terminal/sessions/${encodeURIComponent(sid)}/screen?full=1`)
            .then(async (res) => { if (!res.ok) throw new Error(String(res.status)); return (await res.json()) as { text: string }; })
            .then(({ text }) => copy(text.trimEnd())(), failed('tabSheet.copyOutputFailed'));
        }, { flashes: true })],
        kindRows: cwd && canReveal ? [row('open-cwd', t('tabSheet.openCwd'), FolderOpen, reveal(cwd, 'open'))] : [],
      };
    }

    if (pane.type === 'chat' && pane.topicId) {
      return {
        kindRows: [{
          kind: 'level', id: 'move-chat', keep: true, label: t('chatMove.menu.move'), icon: FolderInput,
          children: [{ kind: 'control', id: 'move-chat' }],
        }],
      };
    }
    return {};
  }, [pane, actions, lent, fileProject, projectPath, git.gitStatus, running, scripts, terminals, toast, t]);
}
