import { useRef } from 'react';
import { ChevronRight } from 'lucide-react';
import { useFoldAlong } from '@/lib/foldMotion';
import { ROW_CHEVRON } from '@/lib/selectionStyles';

const turned = (share: number): Keyframe => ({ transform: `rotate(${share * 90}deg)` });

/** The arrow of a row that opens a fold: it turns on the fold's own clock. */
export function FoldChevron({ open }: { open: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useFoldAlong(ref, open, turned);
  return (
    <span ref={ref} className="flex" data-fold-chevron="" style={{ transform: open ? 'rotate(90deg)' : undefined }}>
      <ChevronRight size={ROW_CHEVRON} />
    </span>
  );
}
