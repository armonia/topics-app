/** «More»: the commands of an open automation that are not for every day, such as the one that deletes it. */
import { useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { Menu } from '../Shared/Menu';
import type { ObjectMenuEntry } from '../Shared/ObjectMenu';
import { ObjectMenuItems } from '../Shared/ObjectMenuItems';

export function MoreActions({ testId, items }: { testId: string; items: readonly ObjectMenuEntry[] }) {
  const tr = useT();
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon={MoreHorizontal} variant="ghost" buttonRef={anchor} hasPopup="menu" expanded={open} testId={`${testId}-more`} className="coarse:min-h-11" onClick={() => setOpen((v) => !v)}>{tr('ag.moreActions')}</Button>
      <Menu open={open} anchorRef={anchor} onClose={() => setOpen(false)} minWidth={190} ariaLabel={tr('ag.moreActions')}>
        <ObjectMenuItems entries={items} testId={testId} onPick={() => setOpen(false)} />
      </Menu>
    </>
  );
}
