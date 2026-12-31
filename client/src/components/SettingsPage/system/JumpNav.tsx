/** «Jump to»: the parts of a long page, one press away, stuck under the bar. */
import { PressArea } from '../../../ui/primitives/Bare';
import { jumpToPart } from './jumpToPart';

export function JumpNav({ label, parts }: { label: string; parts: ReadonlyArray<{ id: string; label: string }> }) {
  return (
    <nav aria-label={label} className="sticky top-(--chat-gutter) z-20 -mx-2 -mb-2 flex gap-1 overflow-x-auto border-b border-app-border bg-surface px-2 py-1.5">
      {parts.map((p) => (
        <PressArea key={p.id} data-testid={`settings-system-jump-${p.id}`} onClick={() => jumpToPart(p.id)} className="h-7 flex-none rounded-md px-2.5 text-compact text-app-text-secondary transition-colors hover:bg-app-hover hover:text-app-text coarse:h-11">
          {p.label}
        </PressArea>
      ))}
    </nav>
  );
}
