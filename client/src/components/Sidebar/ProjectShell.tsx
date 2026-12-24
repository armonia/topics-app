import { useRef, useState, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react';
import { useFoldAlong } from '@/lib/foldMotion';
import { pageIsHidden } from '@/lib/motion';
import { prefersReducedMotion } from '@/lib/reducedMotion';
import { COLUMN_GAP, PROJECT_ISLAND, SIDEBAR_INDENT_STEP } from '@/lib/selectionStyles';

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

/** A box for the motion, no ground of its own. */
function FolderMemberShell({ open: _open, children, ...rest }: ShellProps) {
  return (
    <div {...rest} data-sidebar-flip="" className="flex flex-col" style={{ marginLeft: SIDEBAR_INDENT_STEP }}>
      {children}
    </div>
  );
}

/** What the row says only while it is shut gives its room back as the project opens, and takes it as it closes. */
const cues = (share: number, el: HTMLElement): Keyframe => {
  const gap = parseFloat(getComputedStyle(el.parentElement ?? el).columnGap) || 0;
  return { opacity: 1 - share, width: `${el.scrollWidth * (1 - share)}px`, marginRight: `${-gap * share}px` };
};

export function ShutCues({ shut, children }: { shut: boolean; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(shut);
  const [leaving, setLeaving] = useState(false);
  if (shown !== shut) {
    setShown(shut);
    setLeaving(!shut && !prefersReducedMotion() && !pageIsHidden());
  }
  useFoldAlong(ref, !shut, cues, { onGone: () => setLeaving(false) });
  if (!shut && !leaving) return null;
  return <span ref={ref} className="flex flex-shrink-0 items-center gap-[inherit] overflow-hidden empty:hidden [&>*]:shrink-0">{children}</span>;
}
