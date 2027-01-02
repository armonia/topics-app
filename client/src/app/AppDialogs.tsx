import { Suspense, useEffect, type Dispatch, type SetStateAction } from 'react';
import { FieldOverHost } from '../components/Browser/NewTab';
import type { UsePanelLifecycleReturn } from '../hooks/usePanelLifecycle';
import type { useTopics } from '../hooks/useTopics';
import type { useChat } from '../hooks/useChat';
import type { useWebSocket } from '../hooks/useWebSocket';
import { createPaneId } from '../state/pane/adapters';
import { popOutTopic } from '../lib/popOutTopic';
import { requestTearOff } from '../lib/windowTabs';
import { useDeleteChatAsk } from '../state/deleteChat';
import { DeleteChatHost, FileSearch, KeyboardShortcuts, NewTopicModal, TopicContextMenu } from './lazyHosts';
import { requestSplit } from '../lib/splitCommands';

type PanelState = UsePanelLifecycleReturn['state'];
type PanelHandlers = UsePanelLifecycleReturn['handlers'];
type TopicsApi = ReturnType<typeof useTopics>;

interface AppDialogsProps {
  contextMenu: PanelState['contextMenu'];
  setContextMenu: PanelHandlers['setContextMenu'];
  updateTopic: TopicsApi['updateTopic'];
  archiveTopic: TopicsApi['archiveTopic'];
  pinnedIds: ReadonlySet<string>;
  unpinAlsoArchives: (id: string) => boolean;
  handleTogglePin: (id: string) => void;
  handleClosePanel: PanelHandlers['handleClosePanel'];
  stopSession: ReturnType<typeof useChat>['stopSession'];
  showNewTopic: false | { projectPath?: string; worktreeId?: string };
  setShowNewTopic: Dispatch<SetStateAction<false | { projectPath?: string; worktreeId?: string }>>;
  handleCreateTopic: PanelHandlers['handleCreateTopic'];
  onWSMessage: ReturnType<typeof useWebSocket>['onMessage'];
  showSearch: boolean;
  searchScope: 'all' | 'files' | 'projects' | 'history';
  closePalette: () => void;
  topics: TopicsApi['topics'];
  workspaceProjects: TopicsApi['workspaceProjects'];
  splitLayoutAvailable: boolean;
  searchProjectPaths: string[];
  showFileSearch: false | { projectPaths: string[]; query?: string };
  setShowFileSearch: Dispatch<SetStateAction<false | { projectPaths: string[]; query?: string }>>;
  focusedProjectPath: string | undefined;
  showShortcuts: boolean;
  setShowShortcuts: Dispatch<SetStateAction<boolean>>;
}

/** The modal surfaces of the app root: topic context menu, new topic, palette, shortcuts, file search. */
export function AppDialogs({
  contextMenu, setContextMenu, updateTopic, archiveTopic, pinnedIds, unpinAlsoArchives,
  handleTogglePin, handleClosePanel, stopSession, showNewTopic, setShowNewTopic, handleCreateTopic,
  onWSMessage, showSearch, searchScope, closePalette, topics, workspaceProjects,
  splitLayoutAvailable, searchProjectPaths,
  showFileSearch, setShowFileSearch, focusedProjectPath, 
  showShortcuts, setShowShortcuts,
}: AppDialogsProps) {
  // «Search inside the files» from the new tab, with the words already typed.
  useEffect(() => {
    const onSearch = (e: Event) => {
      const { projectPath, query } = (e as CustomEvent<{ projectPath?: string; query?: string }>).detail ?? {};
      if (projectPath) setShowFileSearch({ projectPaths: [projectPath], query });
    };
    window.addEventListener('topics:search-files', onSearch);
    return () => window.removeEventListener('topics:search-files', onSearch);
  }, [setShowFileSearch]);

  return (
    <>

      <DeleteChatAsked />

      {/* Context menu, keyed by topic so a right-click on a DIFFERENT topic
          remounts it: without the key, React reuses the instance and its local
          state (an open level, a half-typed filter) survives the prop swap. */}
      {contextMenu && (
        <Suspense fallback={null}><TopicContextMenu
          key={contextMenu.topic.id}
          x={contextMenu.x}
          y={contextMenu.y}
          topic={contextMenu.topic}
          onClose={() => setContextMenu(null)}
          onCloseTab={contextMenu.closeTab}
          onUpdate={updateTopic}
          onDelete={archiveTopic}
          isPinned={pinnedIds.has(contextMenu.topic.id)}
          // Unpinning a chat you are not looking at ARCHIVES it, i.e. removes it
          // from the list: the label says so instead of letting it be
          // discovered afterwards.
          unpinAlsoArchives={unpinAlsoArchives(contextMenu.topic.id)}
          onTogglePin={() => handleTogglePin(contextMenu.topic.id)}
          onPopOut={() => {
            if (requestTearOff([contextMenu.topic.id])) return;
            // Same contract as the pane-menu pop-out: drop the source pane only
            // when a window actually opened (popOutTopic returns false when it
            // just focused an existing window or the popup was blocked).
            void popOutTopic(contextMenu.topic.id).then((opened) => {
              if (opened) handleClosePanel(contextMenu.topic.id);
            });
          }}
          // The SAME command the composer and the row rail fire, not a third
          // path: the menu row exists because the rail does not reveal itself
          // to a finger (see `onStopStreaming` in ContextMenu).
          onStopStreaming={contextMenu.topic.isGlobalOrchestrator ? undefined : () => {
            void stopSession(contextMenu.topic.sessionKey);
          }}
          onSplit={splitLayoutAvailable ? (side) => requestSplit(contextMenu.topic.id, side) : undefined}
          moveTargets={{ topics, projects: workspaceProjects }}
        /></Suspense>
      )}

      {/* New topic modal */}
      {showNewTopic && (
        <Suspense fallback={null}>
          <NewTopicModal
            isOpen={!!showNewTopic}
            onClose={() => setShowNewTopic(false)}
            onCreate={handleCreateTopic}
            projectPath={showNewTopic ? showNewTopic.projectPath : undefined}
            worktreeId={showNewTopic ? showNewTopic.worktreeId : undefined}
            onMessage={onWSMessage}
          />
        </Suspense>
      )}

      {/* The new-tab field over the page: ⌘K, ⌘P (files), ⇧⌘P (projects), the history. */}
      {showSearch && <FieldOverHost scope={searchScope === 'all' ? null : searchScope} projectPath={focusedProjectPath ?? undefined} roots={searchProjectPaths} onClose={closePalette} />}

      {/* Keyboard Shortcuts (⌘?) */}
      {showShortcuts && (
        <Suspense fallback={null}>
          <KeyboardShortcuts
            isOpen={showShortcuts}
            onClose={() => setShowShortcuts(false)}
          />
        </Suspense>
      )}

      {showFileSearch !== false && (
        <Suspense fallback={null}>
          <FileSearch
            projectPaths={showFileSearch.projectPaths}
            initialQuery={showFileSearch.query}
            onOpenFile={(path, lineNumber) => {
              // The file opens in the window of the project THAT CONTAINS IT, not
              // in the focused one: since the search became multi-project the two
              // can differ, and opening it in the wrong window means showing you
              // the right file in the wrong place.
              const owner = showFileSearch.projectPaths.find((root) => path.startsWith(root + '/'))
                ?? showFileSearch.projectPaths[0];
              window.dispatchEvent(new CustomEvent('open-file', {
                detail: { path, lineNumber, topicId: createPaneId('project', owner) },
              }));
            }}
            onClose={() => setShowFileSearch(false)}
          />
        </Suspense>
      )}
    </>
  );
}

/** The dialog of «delete forever», loaded the first time a menu asks for it. */
function DeleteChatAsked() {
  const asked = useDeleteChatAsk((s) => s.topic !== null);
  return asked ? <Suspense fallback={null}><DeleteChatHost /></Suspense> : null;
}
