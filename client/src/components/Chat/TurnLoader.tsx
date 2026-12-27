import type { ReactNode } from 'react';
import type { RunningTool } from './runningToolLabel';

/**
 * The ONE "the agent is working" row, shared by the chat transcript and the
 * task drawer (card 045ef721). Left: the glyph, the phrase and, when a tool is
 * running, what it is doing (a command says it in words) or "Esegue: <tool>". The numbers (timer, tokens, rate) are children:
 * the chat shows them all the time (CHAT-LIVEBAR-01), the drawer on hover.
 * Vertical padding is 8px on both sides, always, so the two surfaces cannot
 * drift apart again.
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
  className = '',
  ...rest
}: {
  icon: ReactNode;
  phrase: ReactNode;
  phraseClassName?: string;
  /** The tool running now, or null. A `said` one is a sentence and takes no prefix. */
  tool?: RunningTool | null;
  /** Already-translated "Running:" prefix. */
  runningLabel?: string;
  /** The numbers: shown only while the row is hovered or focused. */
  children?: ReactNode;
  testId?: string;
  /** The chat's running turn shows its numbers without hovering (CHAT-LIVEBAR-01); the task drawer keeps them on hover. */
  numbersShown?: boolean;
  className?: string;
} & Partial<Record<`data-${string}` | `aria-${string}` | 'role', string | undefined>>) {
  return (
    <div
      data-testid={testId}
      data-turn-loader="true"
      // min-w-0: in the chat this row is a flex item of a nowrap meta row, and
      // without it the row grew to its content (540px at 375px) and pushed the
      // numbers off screen. Now the row fits its box: the tool text gives way
      // first (its huge shrink factor), then the phrase; the numbers never do.
      className={`group flex min-w-0 items-center gap-2 py-2 text-mini leading-none select-none ${className}`}
      {...rest}
    >
      {icon}
      <span className={`${phraseClassName} min-w-0 truncate`} data-testid="turn-phrase">{phrase}</span>
      {tool && (
        <span className="min-w-0 shrink-[999] truncate text-app-text-muted" data-testid="turn-running-tool" title={tool.text}>
          {tool.said ? tool.text : `${runningLabel ?? 'Esegue:'} ${tool.text}`}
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
