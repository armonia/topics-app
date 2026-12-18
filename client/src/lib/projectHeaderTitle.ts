
/**
 * What a project window's header says (LAYOUT-USAB-07). The header is the
 * title of the cell: it names the topic you are in, and the project folder is
 * a breadcrumb segment beside it, never in its place. Without an open topic
 * the folder name is the title, as before.
 */
export interface ProjectHeader {
  /** The title text of the header. */
  title: string;
  /** The breadcrumb segment before the title, or null when the folder is the title. */
  crumb: string | null;
}

export function projectHeader(folderName: string, topicName: string | null | undefined): ProjectHeader {
  const topic = topicName?.trim();
  return topic ? { title: topic, crumb: folderName } : { title: folderName, crumb: null };
}

/**
 * The phone header's title row (LAYOUT-USAB-06). It always keeps the sidebar
 * toggle's room on the left, also when the toggle is drawn by the window (zoom,
 * no cell owning it): a title never starts under the button. `ownsToggle` only
 * adds the hook the toggle's own placement reads.
 */
// Phone room is the toggle's own (step + button + step); desktop keeps its 40.
const PHONE_TITLE_RESERVE = 'pl-[56px] md:pl-[40px]';

export function phoneTitleRowClass(ownsToggle: boolean): string {
  return `flex-1 flex items-center min-w-0 overflow-hidden outline-none ${PHONE_TITLE_RESERVE}${ownsToggle ? ' column-toggle-room' : ''}`;
}

/**
 * The parent a sub-topic names before its own title (LAYOUT-USAB-03), or null
 * for a topic with no parent or whose parent is not loaded.
 */
export function parentCrumb(
  topics: Readonly<Record<string, { name: string; parentId?: string | null } | undefined>>,
  topicId: string,
): { id: string; name: string } | null {
  const parentId = topics[topicId]?.parentId;
  const name = parentId ? topics[parentId]?.name : null;
  return parentId && name ? { id: parentId, name } : null;
}
