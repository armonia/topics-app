import { useRef } from 'react';
import { ChevronRight } from 'lucide-react';
import { useFoldAlong } from '@/lib/foldMotion';
import { ROW_CHEVRON } from '@/lib/selectionStyles';

const turned = (share: number): Keyframe => ({ rotate: `${share * 90}deg` });

/** The arrow of a row that opens a fold: it turns on the fold's own clock. */
export function FoldChevron({ open, className = '', testId }: { open: boolean; className?: string; testId?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useFoldAlong(ref, open, turned);
  return (
    <span ref={ref} aria-hidden="true" className={`flex ${className}`} data-testid={testId} data-fold-chevron="" style={{ rotate: open ? '90deg' : undefined }}>
      <ChevronRight size={ROW_CHEVRON} />
    </span>
  );
}
