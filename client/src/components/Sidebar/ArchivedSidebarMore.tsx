import { ChevronsDown } from 'lucide-react';
import { ROW_H, ROW_PX } from '@/lib/selectionStyles';
import { useObjectMenu } from '@/components/Shared/ObjectMenu';
import { useT } from '@/hooks/useT';

/**
 * The row under a sidebar group that draws more of its archived chats
 * (IDLE-03). A treeitem like every other row of the column, so the tree's
 * keys reach it, and a real button, so Enter and Space press it.
 */
export function ArchivedSidebarMore({ label, onClick }: { label: string; onClick: () => void }) {
  const tr = useT();
  // A row of the tree: a right-click offers its one verb instead of the system menu.
  const moreMenu = useObjectMenu({
    label,
    testId: 'sidebar-show-more-archived-menu',
    items: [{ id: 'show-more', label: tr('objectMenu.showMore'), icon: ChevronsDown, run: onClick }],
  });
  return (
    <button
      type="button"
      role="treeitem"
      data-testid="sidebar-show-more-archived"
      // A row's inset and step (`sidebarRowCard`); inside a project's card index.css sets both.
      className={`archived-more-row mx-1.5 my-[3px] w-[calc(100%-12px)] flex-shrink-0 flex items-center ${ROW_PX} ${ROW_H} select-none text-mini text-app-text-muted hover:text-app-text-primary`}
      {...moreMenu.target}
      onClick={onClick}
    >
      {label}
      {moreMenu.menu}
    </button>
  );
}
