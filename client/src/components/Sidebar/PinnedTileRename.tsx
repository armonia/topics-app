import type { Topic } from '@/types';
import { RenameField } from '../Shared/RenameField';
import { endInlineRename, useInlineRename } from '@/state/inlineRename';
import { useT } from '@/hooks/useT';

/**
 * A pinned chat renamed on its tile. Over the tile and not in it, like the
 * tile's «+»: the tile is a button, and a field cannot live in a button.
 */
export function PinnedTileRename({ topic }: { topic?: Topic }) {
  const tr = useT();
  const id = topic?.id ?? '';
  const save = useInlineRename(id);
  if (!topic || !save) return null;
  return (
    <RenameField
      value={topic.name}
      onSave={save}
      onDone={() => endInlineRename(id)}
      ariaLabel={tr('ctx.renameTopic')}
      className="absolute inset-x-1.5 top-1/2 z-10 h-6 -translate-y-1/2 text-compact"
    />
  );
}
