/**
 * One entry of a sidebar row's right-click menu: glyph and label on
 * POPOVER_ITEM, inside a ContextMenuPortal. Shared so every row of the column
 * (topics, terminals, browser tabs, projects, the system tab doors) opens the
 * same menu, not one per row kind.
 */
import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { POPOVER_ITEM } from '@/lib/popoverStyles';

export function RowMenuItem({ icon: Icon, glyph, label, onClick, testId, expanded, indent }: { icon?: LucideIcon; /** Drawn instead of `icon`: a brand mark is not a lucide icon. */ glyph?: ReactNode; label: string; onClick: () => void; testId?: string; /** For an entry that opens more entries under it. */ expanded?: boolean; /** Left padding in px of an entry that is a choice under another; a long name is cut. */ indent?: number }) {
  return (
    <button type="button" role="menuitem" onClick={onClick} className={POPOVER_ITEM} data-testid={testId} aria-expanded={expanded} style={indent === undefined ? undefined : { paddingLeft: indent }}>
      {glyph ?? (Icon && <Icon size={14} className="text-app-text-tertiary" />)}
      {indent === undefined ? label : <span className="min-w-0 truncate">{label}</span>}
    </button>
  );
}
