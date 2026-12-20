/**
 * THE BREADCRUMB for the levels before a title in a cell's header
 * (LAYOUT-USAB-03). The file path above the editor (`Editor/BreadcrumbNav`)
 * keeps its own clipping logic but draws the same type size and chevron. One segment per level, the same separator and the
 * same type size everywhere, so two breadcrumbs on screen never disagree.
 *
 * Presentational only: a segment with `onSelect` is a button, one without is
 * plain text (the level you are on). A caller that needs more on a segment (the
 * file path's sibling menu) draws it through `renderItem` with
 * `BreadcrumbSegmentButton`, which keeps the look.
 */
import { Fragment, type ReactNode, type Ref } from 'react';
import { ChevronRight } from 'lucide-react';

export interface BreadcrumbItem {
  key: string;
  label: string;
  /** The whole label, for a segment that may be truncated. */
  title?: string;
  /** Present = the segment opens that level. */
  onSelect?: () => void;
}

const SEGMENT = 'text-mini transition-colors';
const segmentInk = (isLast: boolean) => (isLast ? 'text-app-text-secondary' : 'text-app-text-muted');

export function BreadcrumbSeparator() {
  return <ChevronRight size={10} data-testid="breadcrumb-separator" className="text-app-text-faint mx-0.5 flex-shrink-0" aria-hidden="true" />;
}

/** One segment: a button when it leads somewhere, text when it is where you are. */
function BreadcrumbSegmentButton({ label, title, isLast, onClick, ref }: {
  label: string;
  title?: string;
  isLast: boolean;
  onClick?: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  if (!onClick) {
    return <span data-testid="breadcrumb-segment" title={title} className={`${SEGMENT} min-w-0 truncate ${segmentInk(isLast)}`}>{label}</span>;
  }
  return (
    <button
      ref={ref}
      type="button"
      data-testid="breadcrumb-segment"
      title={title}
      onClick={onClick}
      className={`${SEGMENT} hover:text-primary hover:underline flex-shrink-0 ${segmentInk(isLast)}`}
    >
      {label}
    </button>
  );
}

export function BreadcrumbTrail({ items, renderItem, trailingSeparator = false, testId = 'breadcrumb-trail', className = '' }: {
  items: readonly BreadcrumbItem[];
  /** Draws a segment in place of the plain one (keep `BreadcrumbSegmentButton` inside it for the look). */
  renderItem?: (item: BreadcrumbItem, index: number, isLast: boolean) => ReactNode;
  /** A separator after the last segment too: the trail leads into a title drawn by someone else. */
  trailingSeparator?: boolean;
  testId?: string;
  className?: string;
}) {
  if (items.length === 0) return null;
  return (
    <div data-testid={testId} className={`flex min-w-0 items-center ${className}`}>
      {items.map((item, i) => {
        // With a title after the trail, its last segment is not the level you are on.
        const isLast = i === items.length - 1 && !trailingSeparator;
        return (
          <Fragment key={item.key}>
            {i > 0 && <BreadcrumbSeparator />}
            {renderItem ? renderItem(item, i, isLast) : <BreadcrumbSegmentButton label={item.label} title={item.title} isLast={isLast} onClick={item.onSelect} />}
          </Fragment>
        );
      })}
      {trailingSeparator && <BreadcrumbSeparator />}
    </div>
  );
}
