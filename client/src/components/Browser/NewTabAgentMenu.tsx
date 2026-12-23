/** The agents of the «Agent» box, the last one used first (NEWTAB-ARC-01). */
import type { RefObject } from 'react';
import { Menu } from '../Shared/Menu';
import { AddMenuIcon } from '../Shared/AddMenuIcon';
import type { AddMenuItem } from '../Shared/addMenuItems';
import { RowMenuItem } from '../Sidebar/RowMenuItem';

export function NewTabAgentMenu({ anchorRef, items, label, onClose }: {
  anchorRef: RefObject<HTMLElement | null>;
  items: readonly AddMenuItem[];
  label: string;
  onClose: () => void;
}) {
  return (
    <Menu open anchorRef={anchorRef} onClose={onClose} minWidth={180} restoreFocus={false} ariaLabel={label} testId="new-tab-agent-menu">
      {items.map((item) => (
        <RowMenuItem key={item.id} glyph={<AddMenuIcon item={item} size={14} />} label={item.label} onClick={() => { onClose(); item.run(); }} testId={`new-tab-agent-${item.id}`} />
      ))}
    </Menu>
  );
}
