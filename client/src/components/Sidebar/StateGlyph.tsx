import { Bell, TriangleAlert } from 'lucide-react';
import type { RowState } from '../../lib/rowState';

/** What a coloured row is, in the arrow's column where no arrow stands: a shape beside the hue. Its words are the sign's (`StateSign`). */
export function StateGlyph({ state }: { state: RowState }) {
  if (state === 'needs-you') return <Bell size={13} aria-hidden="true" />;
  return state === 'error' ? <TriangleAlert size={13} aria-hidden="true" /> : null;
}
