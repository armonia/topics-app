/** «Jump to»: the parts of a long page, one press away, stuck under the bar. The part on screen is marked. */
import { useEffect, useState } from 'react';
import { PressArea } from '../../ui/primitives/Bare';

/** The last part whose top has passed the bar, or the first one. */
function usePartOnScreen(partId: (id: string) => string, ids: readonly string[]): string | undefined {
  const key = ids.join();
  const [on, setOn] = useState(ids[0]);
  useEffect(() => {
    const list = key.split(',');
    let frame = 0;
    const read = () => {
      frame = 0;
      const passed = list.filter((id) => (document.getElementById(partId(id))?.getBoundingClientRect().top ?? Infinity) < window.innerHeight * 0.3);
      setOn(passed.at(-1) ?? list[0]);
    };
    const later = () => { if (!frame) frame = requestAnimationFrame(read); };
    later();
    // The page scrolls inside its pane: a scroll does not bubble, it is caught on the way down.
    window.addEventListener('scroll', later, { capture: true, passive: true });
    return () => { window.removeEventListener('scroll', later, true); cancelAnimationFrame(frame); };
  }, [key, partId]);
  return on;
}

export function JumpBar({ label, parts, partId, onJump, testId }: {
  label: string;
  parts: ReadonlyArray<{ id: string; label: string }>;
  /** The DOM id of a part. Stable. */
  partId: (id: string) => string;
  onJump: (id: string) => void;
  testId: string;
}) {
  const seen = usePartOnScreen(partId, parts.map((p) => p.id));
  // The last parts are too short to reach the top: the one pressed stays marked until the person scrolls.
  const [pressed, setPressed] = useState<string | null>(null);
  useEffect(() => {
    if (pressed === null) return;
    const forget = () => setPressed(null);
    for (const type of ['wheel', 'touchmove', 'keydown'] as const) window.addEventListener(type, forget, { capture: true, passive: true });
    return () => { for (const type of ['wheel', 'touchmove', 'keydown'] as const) window.removeEventListener(type, forget, true); };
  }, [pressed]);
  const on = pressed ?? seen;
  return (
    <nav aria-label={label} className="sticky top-(--chat-gutter) z-20 -mx-2 -mb-2 flex gap-1 overflow-x-auto border-b border-app-border bg-surface px-2 py-1.5">
      {parts.map((p) => (
        <PressArea
          key={p.id} data-testid={`${testId}-${p.id}`} aria-current={p.id === on ? 'location' : undefined} onClick={() => { setPressed(p.id); onJump(p.id); }}
          className={`h-7 flex-none rounded-md px-2.5 text-compact transition-colors hover:bg-app-hover hover:text-app-text coarse:h-11 ${p.id === on ? 'bg-app-hover font-medium text-app-text' : 'text-app-text-secondary'}`}
        >
          {p.label}
        </PressArea>
      ))}
    </nav>
  );
}
