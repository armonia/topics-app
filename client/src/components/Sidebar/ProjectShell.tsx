import { useRef, type CSSProperties, type HTMLAttributes } from 'react';
import { useFoldAlong } from '@/lib/foldMotion';
import { COLUMN_GAP, NESTED_ISLAND, PROJECT_ISLAND, SIDEBAR_INDENT_STEP } from '@/lib/selectionStyles';

const ground = (share: number): Keyframe => ({ opacity: share });

type ShellProps = { open: boolean } & HTMLAttributes<HTMLDivElement>;

/** A project's box in the column. Inside a folder (`member`) it sits on the folder's card instead, one step in. */
export function ProjectShell({ member, ...props }: ShellProps & { member?: boolean }) {
  return member ? <FolderMemberShell {...props} /> : <OwnShell {...props} />;
}

/** The project's own box (`PROJECT_ISLAND`), always mounted: opening it only brings its ground in. */
function OwnShell({ open, children, ...rest }: ShellProps) {
  const ref = useRef<HTMLDivElement>(null);
  useFoldAlong(ref, open, ground, { pseudoElement: '::before' });
  return (
    <div
      {...rest}
      ref={ref}
      data-sidebar-flip=""
      data-project-shell=""
      data-project-island={open ? '' : undefined}
      className={PROJECT_ISLAND}
      style={{ '--row-gap': `${COLUMN_GAP}px` } as CSSProperties}
    >
      {children}
    </div>
  );
}

/** A folder inside a folder: open, it wraps what it holds like its parent does. */
export function NestedFolderShell({ open, children, ...rest }: ShellProps) {
  const ref = useRef<HTMLDivElement>(null);
  useFoldAlong(ref, open, ground, { pseudoElement: '::before' });
  return (
    <div {...rest} ref={ref} data-sidebar-flip="" data-project-island={open ? '' : undefined} className={NESTED_ISLAND}>
      {children}
    </div>
  );
}

/** A box for the motion, no ground of its own. */
function FolderMemberShell({ open: _open, children, ...rest }: ShellProps) {
  return (
    <div {...rest} data-sidebar-flip="" className="flex flex-col" style={{ marginLeft: SIDEBAR_INDENT_STEP }}>
      {children}
    </div>
  );
}
