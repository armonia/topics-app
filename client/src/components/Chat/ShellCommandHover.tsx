/**
 * The command of a Shell row with an IntelliSense-like card on hover or focus
 * (CHAT-USAB-02): the first lines of the command, what it does in words, the
 * working folder and the exit code. Esc or leaving closes it; the whole command is in the open row.
 */
import { useRef, type ReactNode } from 'react';
import { useHoverCard } from '../../hooks/useHoverCard';
import { useT } from '../../hooks/useT';
import { sayCall } from '../../lib/doing';
import { useExitGhost } from '../../lib/exitGhost';
import { menuWidthCss, POPOVER_PANEL } from '../../lib/popoverStyles';

export function ShellCommandHover({ command, cwd, exitCode, children }: {
  command: string;
  cwd?: string;
  exitCode?: number | null;
  children: ReactNode;
}) {
  const tr = useT();
  const anchor = useRef<HTMLSpanElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  const { open, handlers } = useHoverCard(anchor, card);
  useExitGhost(card, open);
  return (
    <span
      data-testid="shell-command-hover"
      className="tap-expand-y min-w-0 shrink-[999] flex items-baseline"
      tabIndex={0}
      ref={anchor}
      {...handlers}
    >
      {children}
      {open && (
        <span
          data-testid="shell-command-card"
          ref={card}
          style={{ width: menuWidthCss('list') }}
          className={`pointer-events-none absolute left-0 top-full z-30 mt-1 p-2 text-mini whitespace-normal font-sans ${POPOVER_PANEL}`}
        >
          <span className="line-clamp-6 font-mono text-app-text break-all">{command}</span>
          <span className="mt-1 block text-app-text-secondary">{sayCall(tr, 'bash', { command })}</span>
          {cwd && <span className="mt-1 block text-app-text-muted">{tr('chat.shellHover.cwd')}: <code className="font-mono">{cwd}</code></span>}
          {typeof exitCode === 'number' && (
            <span className="block text-app-text-muted">{tr('chat.shellHover.exit')}: {exitCode}</span>
          )}
        </span>
      )}
    </span>
  );
}
