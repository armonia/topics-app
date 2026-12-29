/**
 * «‹ Title»: the way back from something that took a panel's place. A level
 * drawn inside its menu (`InsideLevel`) and a choice that covers a sheet of the
 * phone (`Select`) wear the same row.
 */
import { ChevronLeft } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { menuRowClass } from '../Sidebar/menuRow';

export function LevelBack({ title, onBack }: { title: string; onBack: () => void }) {
  const tr = useT();
  const { isMobile } = useMobile();
  return (
    // Sticky on an opaque ground: a long list must not scroll the way back off.
    <button
      type="button"
      role="menuitem"
      data-testid="level-back"
      aria-label={tr('menu.level.back', { name: title })}
      onClick={onBack}
      className={`${menuRowClass(isMobile)} sticky top-0 z-10 mb-1 border-b border-app-border font-semibold`}
      style={{ backgroundColor: 'var(--popover-bg, var(--bg-surface))' }}
    >
      <ChevronLeft size={14} className="flex-shrink-0 text-app-text-tertiary" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{title}</span>
    </button>
  );
}
