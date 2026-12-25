/** The agents of the «Agent» box, the last one used first (NEWTAB-ARC-01). */
import type { RefObject } from 'react';
import { Check } from 'lucide-react';
import { useClaudeSkipPermissions } from '../../hooks/useClaudePrefs';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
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
  const tr = useT();
  const [skip, setSkip] = useClaudeSkipPermissions();
  return (
    <Menu open anchorRef={anchorRef} onClose={onClose} restoreFocus={false} ariaLabel={label} testId="new-tab-agent-menu">
      {items.map((item) => (
        <div key={item.id} className="flex items-center">
          <RowMenuItem glyph={<AddMenuIcon item={item} size={14} />} label={item.label} onClick={() => { onClose(); item.run(); }} testId={`new-tab-agent-${item.id}`} />
          {/* How it starts, on its own row: with or without asking for permissions. */}
          {item.id === 'claude-code' && (
            <Button variant="ghost" size="sm" pressed={skip} icon={skip ? Check : undefined} title={tr('paneMenu.yolo')} onClick={() => setSkip(!skip)} className="mr-1 flex-shrink-0" testId="new-tab-agent-yolo">yolo</Button>
          )}
        </div>
      ))}
    </Menu>
  );
}
