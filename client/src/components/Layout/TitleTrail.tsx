/**
 * WHERE YOU ARE, before the name in a window's title (LAYOUT-TITLE-02): the
 * chats a sub-agent hangs from, the folder a file is in, each a click away. The
 * project's own piece is its tab, drawn by the row (`PaneTabBar`, `crumb`).
 *
 * One rule for every piece: the name leads to its level, or shows what stands
 * beside it when the level is no page of its own; the chevron before a piece
 * always shows what stands beside it.
 */
import { Fragment, useMemo } from 'react';
import { ChevronLeft } from 'lucide-react';
import type { Pane } from '../../types';
import { useTopics, useWorkspaceProjects } from '../../contexts/TopicsContext';
import { chatAncestors, chatSiblings } from '../../lib/titleTrail';
import { getProjectLabel, useProjectNames } from '../../lib/projectLabel';
import { createPaneId, isTaskWorkspacePath } from '../../state/pane/adapters';
import { TAB_LABEL_TYPE, TAB_BUTTON_H, ROW_PX } from '../../lib/selectionStyles';
import { BreadcrumbSegment, BreadcrumbSeparator, LevelChoices, type LevelMenu } from '../Shared/BreadcrumbTrail';
import { ProjectFavicon } from '../Shared/ProjectFavicon';
import { FolderChoices } from '../Editor/FolderChoices';
import { projectRootOf } from '../../state/projectRoots';

/** The pieces before the last give way first, down to a few letters. */
const PIECE = `${TAB_LABEL_TYPE} ${TAB_BUTTON_H} ${ROW_PX} flex min-w-10 items-center rounded-lg text-app-text-secondary transition-colors hover:bg-[var(--tab-bg-sel)] hover:text-app-text aria-expanded:bg-[var(--tab-bg-sel)]`;
const BACK = `${TAB_BUTTON_H} flex w-6 items-center justify-center rounded-lg text-app-text-secondary transition-colors hover:bg-[var(--tab-bg-sel)] hover:text-app-text coarse:w-11`;
export const GIVES_WAY = 10_000;
/** In a cell this narrow (`@container/title`, the row) the levels would leave
 *  the name no letter to show: of them only the way back to the chat above stays. */
export const LEVELS_NEED_ROOM = '@max-xs/title:hidden';

const openChat = (topicId: string) =>
  window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId, mode: 'permanent', reveal: true } }));

function ChatChoices({ topicId, close }: { topicId: string; close: () => void }) {
  const topics = useTopics();
  return (
    <LevelChoices
      choices={chatSiblings(topics, topicId).map((t) => ({
        key: t.id, label: t.name, current: t.id === topicId,
        onSelect: () => { close(); openChat(t.id); },
      }))}
    />
  );
}

/** The other projects, from the project's own piece: the workspace's folders
 *  and those a live chat works in, as in the palette, without the tasks' own. */
export function ProjectChoices({ projectPath, close }: { projectPath: string; close: () => void }) {
  const topics = useTopics();
  const workspace = useWorkspaceProjects();
  useProjectNames();
  const used = Object.values(topics).flatMap((t) => (t.projectPath && !t.archived && !isTaskWorkspacePath(t.projectPath) ? [projectRootOf(t.projectPath)] : []));
  const paths = [...new Set([projectPath, ...workspace, ...used])];
  return (
    <LevelChoices
      choices={paths
        .map((path) => ({ path, label: getProjectLabel(path) }))
        .sort((a, b) => a.label.localeCompare(b.label))
        .map(({ path, label }) => ({
          key: path, label, current: path === projectPath,
          icon: <ProjectFavicon path={path} size={14} />,
          onSelect: () => {
            close();
            window.dispatchEvent(new CustomEvent('topics:open-project', { detail: { projectPath: path } }));
          },
        }))}
    />
  );
}

interface Piece { key: string; label: string; onOpen?: () => void; beside?: LevelMenu }

export function TitleTrail({ pane, projectPath, label, underProject, peers, labelOf, onActivate }: {
  pane: Pane;
  /** The project whose window this is: an inner pane does not carry it. */
  projectPath?: string;
  /** The title's own words, for the name of the door before it. */
  label: string;
  /** The project's piece stands right before: the first level gets its door. */
  underProject: boolean;
  /** The panes open beside this one, for a title that is no chat and no file. */
  peers: readonly Pane[];
  labelOf: (pane: Pane) => string;
  onActivate: (paneId: string) => void;
}) {
  const topics = useTopics();
  const { type, topicId, filePath } = pane;
  const pieces = useMemo<Piece[]>(() => {
    if (type === 'chat' && topicId) {
      return chatAncestors(topics, topicId).map((t) => ({
        key: t.id, label: t.name, onOpen: () => openChat(t.id),
        beside: (close) => <ChatChoices topicId={t.id} close={close} />,
      }));
    }
    const above = type === 'file' && filePath && projectPath && filePath.startsWith(`${projectPath}/`)
      ? filePath.slice(projectPath.length + 1).split('/').slice(0, -1) : [];
    if (!projectPath) return [];
    // Every folder of the path, so the title says it whole and nothing repeats it below.
    return above.map((folder, i) => {
      const dir = [projectPath, ...above.slice(0, i)].join('/');
      return { key: `${dir}/${folder}`, label: folder, beside: folderMenu(dir, folder, projectPath) };
    });
  }, [topics, type, topicId, filePath, projectPath]);

  // A door on a level with nobody else in it would open on the title itself.
  const aloneHere = useMemo(
    () => (type === 'chat' ? !topicId || chatSiblings(topics, topicId).length < 2 : type !== 'file' && peers.length < 2),
    [type, topicId, topics, peers],
  );
  const last: LevelMenu | undefined = aloneHere ? undefined : type === 'chat'
    ? (close) => <ChatChoices topicId={topicId!} close={close} />
    : type === 'file' && filePath && projectPath
      ? folderMenu(filePath.slice(0, filePath.lastIndexOf('/')), filePath.slice(filePath.lastIndexOf('/') + 1), projectPath)
      : (close) => (
        <LevelChoices
          choices={peers.map((p) => ({
            key: p.id, label: labelOf(p), current: p.id === pane.id,
            onSelect: () => { close(); onActivate(p.id); },
          }))}
        />
      );

  if (!underProject && pieces.length === 0) return null;
  const above = pieces.at(-1);
  return (
    <>
    {above?.onOpen && <span data-testid="title-back" className="hidden shrink-0 @max-xs/title:flex"><BreadcrumbSegment label={above.label} icon={<ChevronLeft size={14} aria-hidden="true" />} onOpen={above.onOpen} className={BACK} /></span>}
    {/* No box of its own: each piece shrinks beside the name, and before it. */}
    <div data-testid="title-trail" className={`contents ${LEVELS_NEED_ROOM}`}>
      {pieces.map((piece, i) => (
        <Fragment key={piece.key}>
          {(i > 0 || underProject) && <BreadcrumbSeparator size={12} next={piece.label} menu={piece.beside} />}
          <BreadcrumbSegment label={piece.label} onOpen={piece.onOpen} menu={piece.beside} className={PIECE} gives={GIVES_WAY} />
        </Fragment>
      ))}
      <BreadcrumbSeparator size={12} next={label} menu={last} />
    </div>
    </>
  );
}

function folderMenu(dir: string, current: string, projectPath: string): LevelMenu {
  const openFile = (path: string) => window.dispatchEvent(new CustomEvent('open-file', {
    detail: { path, topicId: createPaneId('project', projectPath) },
  }));
  return (close) => <FolderChoices dir={dir} current={current} openFile={openFile} close={close} />;
}
