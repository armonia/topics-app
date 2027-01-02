import { usePaneStore } from '../state/pane/store';
import type { Topic } from '../types';

/**
 * The tabs of chats archived by somebody else (the server on its own, another
 * client) are closed like any tab, so the history has them and reopening finds
 * their place. A no-op for a tab that is gone already: a close of the person left
 * its own record.
 */
export function closeArchivedTabs(ids: readonly string[], topics: Record<string, Topic>): void {
  const { dispatch } = usePaneStore.getState();
  const groupOf = (id: string) => Object.entries(usePaneStore.getState().groups).find(([, g]) => g.paneIds.includes(id));
  for (const id of ids) {
    if (!groupOf(id)) continue;
    // The history row is read from the pane: it carries the chat's name. Said only
    // when it differs: a subscriber that draws at once comes back here before the
    // close, and repeating the same update would never let it get there.
    const title = topics[id]?.name;
    if (title && usePaneStore.getState().panes[id]?.title !== title) {
      dispatch({ type: 'UPDATE_PANE', payload: { id, updates: { title } } });
    }
    // Read again: the update above may have closed the tab already.
    const group = groupOf(id);
    if (group) dispatch({ type: 'CLOSE_PANE', payload: { id, groupId: group[0], groupIndex: group[1].paneIds.indexOf(id) } });
  }
}
