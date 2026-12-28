import type { ReactNode } from 'react';
import '../../lib/i18n-surface-words';
import { useT } from '../../hooks/useT';

/**
 * The ONE "the agent is working" row, shared by the chat transcript and the
 * task drawer (card 045ef721). Left: the glyph, the phrase and, when a tool is
 * running, "Esegue: <tool>". The numbers (timer, tokens, rate) are children:
 * the chat shows them all the time (CHAT-LIVEBAR-01), the drawer on hover.
 * Vertical padding is 8px on both sides, so the two surfaces cannot drift apart
 * again, except where the row IS a message's 14px meta line (`inMetaLine`):
 * padded there, it spilled 18px over whatever came below.
 */
export function TurnLoader({
  icon,
  phrase,
  phraseClassName = 'font-medium',
  tool,
  runningLabel,
  children,
  testId = 'chat-streaming-indicator',
  numbersShown = false,
  inMetaLine = false,
  className = '',
  ...rest
}: {
  icon: ReactNode;
  phrase: ReactNode;
  phraseClassName?: string;
  /** Short description of the tool running now, or null. */
  tool?: string | null;
  /** Already-translated "Running:" prefix. */
  runningLabel?: string;
  /** The numbers: shown only while the row is hovered or focused. */
  children?: ReactNode;
  testId?: string;
  /** The chat's running turn shows its numbers without hovering (CHAT-LIVEBAR-01); the task drawer keeps them on hover. */
  numbersShown?: boolean;
  /** The row sits in the fixed box of a message's meta line: it takes that height and no padding. */
  inMetaLine?: boolean;
  className?: string;
} & Partial<Record<`data-${string}` | `aria-${string}` | 'role', string | undefined>>) {
  const tr = useT();
  return (
    <div
      data-testid={testId}
      data-turn-loader="true"
      // min-w-0: in the chat this row is a flex item of a nowrap meta row, and
      // without it the row grew to its content (540px at 375px) and pushed the
      // numbers off screen. Now the row fits its box: the tool text gives way
      // first (its huge shrink factor), then the phrase; the numbers never do.
      className={`group flex min-w-0 items-center gap-2 ${inMetaLine ? 'h-3.5' : 'py-2'} text-mini leading-none select-none ${className}`}
      {...rest}
    >
      {icon}
      <span className={`${phraseClassName} min-w-0 truncate`} data-testid="turn-phrase">{phrase}</span>
      {tool && (
        <span className="min-w-0 shrink-[999] truncate text-app-text-muted" data-testid="turn-running-tool" title={tool}>
          {runningLabel ?? tr('chat.turn.running')} {tool}
        </span>
      )}
      {children && (
        <span
          data-testid="turn-loader-numbers"
          data-shown={numbersShown ? 'true' : undefined}
          className={`ml-auto flex shrink-0 items-center gap-2${numbersShown ? '' : ' opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100'}`}
        >
          {children}
        </span>
      )}
    </div>
  );
}
