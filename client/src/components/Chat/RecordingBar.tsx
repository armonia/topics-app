/**
 * What is said while the microphone is open, over the composer's card.
 * The buttons (Cancel, Stop) stay in the composer's row, above this.
 */
import { ChevronLeft, Trash2 } from 'lucide-react';
import { useT } from '../../hooks/useT';

export function RecordingBar({ holding, slidAway, time }: { holding: boolean; slidAway: boolean; time: string }) {
  const tr = useT();
  return (
    <div data-testid="recording-bar" data-slid-away={slidAway ? '' : undefined} className="absolute inset-0 z-20 flex items-end rounded-2xl bg-surface p-1.5 select-none [-webkit-touch-callout:none]">
      <div className={`flex min-h-8 coarse:min-h-11 flex-1 min-w-0 items-center gap-2 rounded-xl border px-3 transition-colors ${slidAway ? 'border-app-border bg-app-hover' : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800/40'}`}>
        <span className="w-2 h-2 shrink-0 bg-red-500 rounded-full animate-pulse motion-reduce:animate-none" />
        {/* Held, the hint needs the room: the dot and the clock already say it records. */}
        {!holding && <span className="min-w-0 truncate text-red-500 font-medium text-compact">{tr('chat.recording.label')}</span>}
        <span className="shrink-0 text-red-500 font-mono text-compact">{time}</span>
        {holding && (
          // Beside the clock: the right side is where the button under the finger travels.
          <span role="status" className={`ml-1 flex min-w-0 items-center gap-1 text-compact ${slidAway ? 'font-medium text-app-text' : 'text-app-text-muted'}`}>
            {slidAway ? <Trash2 size={14} className="shrink-0" aria-hidden="true" /> : <ChevronLeft size={14} className="shrink-0" aria-hidden="true" />}
            <span className="truncate">{tr(slidAway ? 'chat.recording.releaseToCancel' : 'chat.recording.slideToCancel')}</span>
          </span>
        )}
      </div>
    </div>
  );
}
