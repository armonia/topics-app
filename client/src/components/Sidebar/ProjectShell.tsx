import type { CSSProperties, HTMLAttributes, ReactNode } from 'react';
import { isWarmTint } from '@/lib/islandTint';
import { COLUMN_GAP, NESTED_ISLAND, PROJECT_ISLAND, SIDEBAR_INDENT_STEP } from '@/lib/selectionStyles';

type ShellProps = { open: boolean; /** The colour the person picked for it. None: grey, whatever holds it. */ tint?: string | null } & HTMLAttributes<HTMLDivElement>;

/** The ground's colour, read by `[data-island-tint]` in index.css. */
const tinted = (tint: string | null | undefined) => (tint ? { 'data-island-tint': isWarmTint(tint) ? 'warm' : '', style: { '--island-tint': tint } as CSSProperties } : {});

/** A folder's or a project's box in the column. Inside a folder (`member`) it is a card on the folder's, one step in. */
export function ProjectShell({ member, ...props }: ShellProps & { member?: boolean }) {
  return member ? <NestedFolderShell {...props} /> : <OwnShell {...props} />;
}

/** The box on the column (`PROJECT_ISLAND`): the same ground shut and open, so a fold changes only its height. */
function OwnShell({ open, tint, children, ...rest }: ShellProps) {
  const { style, ...mark } = tinted(tint);
  return (
    <div
      {...rest}
      {...mark}
      data-sidebar-flip=""
      data-project-shell=""
      data-project-island={open ? '' : undefined}
      className={PROJECT_ISLAND}
      style={{ '--row-gap': `${COLUMN_GAP}px`, ...style } as CSSProperties}
    >
      {children}
    </div>
  );
}

/** A folder or a project inside a folder: its own ground covers its parent's (`[data-nested-shell]`, index.css). */
export function NestedFolderShell({ open, tint, children, ...rest }: ShellProps) {
  return (
    <div {...rest} {...tinted(tint)} data-sidebar-flip="" data-nested-shell="" data-project-island={open ? '' : undefined} className={NESTED_ISLAND}>
      {children}
    </div>
  );
}

/**
 * A folder's row that is not a project: the same step in as {@link NestedFolderShell}, so the two read as siblings.
 * The base goes back by that step: the row's own `rowIndent(1)` lands on the box's edge, what it nests one step in.
 */
export function FolderRowShell({ children }: { children: ReactNode }) {
  return (
    <div data-folder-row="" className="flex flex-col" style={{ marginLeft: SIDEBAR_INDENT_STEP, '--row-base': `${-SIDEBAR_INDENT_STEP}px` } as CSSProperties}>
      {children}
    </div>
  );
}
