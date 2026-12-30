/**
 * The body of a project's own tab: a file, the file tree, the changes, the
 * board, a process log. One component for the project's window and for the
 * window such a tab was moved to (WINDOW-06).
 */
import type { ReactNode } from 'react';
import type { Pane, WSMessage } from '../../types';
import type { Mission } from '../../lib/missions';
import { lazyWarm } from '../../lib/lazyWarm';
import { loadBoard, loadDashboard, loadFileExplorer, loadFilePane, loadGitChanges, loadProcessLog } from '../../state/pane/panePreload';
import { boardIdForPath } from '../../lib/board';
import { LazyPane } from './LazyPane';

const FileExplorer = lazyWarm(loadFileExplorer, (m) => m.FileExplorer);
const FilePane = lazyWarm(loadFilePane, (m) => m.FilePane);
const GitChanges = lazyWarm(loadGitChanges, (m) => m.GitChanges);
const DashboardPane = lazyWarm(loadDashboard, (m) => m.DashboardPane);
const KanbanBoardPane = lazyWarm(loadBoard, (m) => m.KanbanBoardPane);
const ProcessLogPane = lazyWarm(loadProcessLog, (m) => m.ProcessLogPane);

interface Props {
  pane: Pane;
  projectPath: string;
  onWSMessage: (handler: (msg: WSMessage) => void) => () => void;
  loadHistory: (sk: string) => Promise<boolean>;
  onOpenTopic: (topicId: string) => void;
  onStartMission?: (mission: Mission) => string | null;
  /** The file tab was a preview: an edit keeps it. */
  onPin?: () => void;
}

export function ProjectToolPane({ pane, projectPath, onWSMessage, loadHistory, onOpenTopic, onStartMission, onPin }: Props): ReactNode {
  switch (pane.type) {
    case 'file':
      return pane.filePath ? (
        <LazyPane kind="file">
          <FilePane filePath={pane.filePath} projectPath={projectPath} diff={pane.diff} diffProjectPath={pane.diffProjectPath} onPin={onPin} />
        </LazyPane>
      ) : null;
    case 'files':
      return <LazyPane><FileExplorer projectPath={projectPath} /></LazyPane>;
    case 'git':
      return <LazyPane><GitChanges projectPath={projectPath} /></LazyPane>;
    case 'dashboard':
      return <LazyPane kind="dashboard"><DashboardPane onMessage={onWSMessage} /></LazyPane>;
    case 'kanban':
      return (
        <LazyPane kind="board" boardId={boardIdForPath(projectPath)}>
          <KanbanBoardPane projectPath={projectPath} onMessage={onWSMessage} loadHistory={loadHistory} onOpenTopic={onOpenTopic} onStartMission={onStartMission} />
        </LazyPane>
      );
    case 'process-log':
      return pane.processId ? (
        <LazyPane><ProcessLogPane processId={pane.processId} scriptName={pane.title} onMessage={onWSMessage} /></LazyPane>
      ) : null;
    default:
      return null;
  }
}
