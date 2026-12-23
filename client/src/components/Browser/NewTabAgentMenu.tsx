/** The agents of the «Agent» box, the last one used first (NEWTAB-ARC-01). */
import type { RefObject } from 'react';
import { Menu } from '../Shared/Menu';
import { AddMenuIcon } from '../Shared/AddMenuIcon';
import type { AddMenuItem } from '../Shared/addMenuItems';
import { POPOVER_ITEM } from '../../lib/popoverStyles';

export function NewTabAgentMenu({ anchorRef, items, label, onClose }: {
  anchorRef: RefObject<HTMLElement | null>;
  items: readonly AddMenuItem[];
  label: string;
  onClose: () => void;
}) {
  return (
    <Menu open anchorRef={anchorRef} onClose={onClose} minWidth={180} restoreFocus={false} ariaLabel={label} testId="new-tab-agent-menu">
      {items.map((item) => (
        <button key={item.id} type="button" role="menuitem" className={POPOVER_ITEM} onClick={() => { onClose(); item.run(); }} data-testid={`new-tab-agent-${item.id}`}>
          <span className="flex w-4 flex-shrink-0 justify-center"><AddMenuIcon item={item} size={14} /></span>
          {item.label}
        </button>
      ))}
    </Menu>
  );
}
