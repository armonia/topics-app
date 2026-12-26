/**
 * The command of a Shell row with an IntelliSense-like card on hover or focus
 * (CHAT-USAB-02): what the program does, the options it knows, the working
 * folder and the exit code. Esc or leaving closes it.
 */
import { useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { explainCommand } from './shellExplain';

export function ShellCommandHover({ command, cwd, exitCode, children }: {
  command: string;
  cwd?: string;
  exitCode?: number | null;
  children: ReactNode;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const explanation = explainCommand(command);
  return (
    <span
      data-testid="shell-command-hover"
      className="tap-expand-y min-w-0 flex items-baseline"
      tabIndex={0}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); } }}
    >
      {children}
      {open && (
        <span
          data-testid="shell-command-card"
          className="pointer-events-none absolute left-0 top-full z-30 mt-1 w-80 max-w-[80vw] rounded-md border border-app-border bg-app-bg-secondary p-2 text-mini text-app-text shadow-lg whitespace-normal font-sans"
        >
          <span className="block font-mono text-app-text break-all">{command}</span>
          {explanation?.summary && (
            <span className="mt-1 block text-app-text-secondary"><b>{explanation.program}</b> {explanation.summary}{explanation.piped ? tr('chat.shellHover.piped') : ''}</span>
          )}
          {explanation?.options.map((o) => (
            <span key={o.flag} className="block text-app-text-secondary"><code className="font-mono">{o.flag}</code> {o.meaning}</span>
          ))}
          {cwd && <span className="mt-1 block text-app-text-muted">{tr('chat.shellHover.cwd')}: <code className="font-mono">{cwd}</code></span>}
          {typeof exitCode === 'number' && (
            <span className="block text-app-text-muted">{tr('chat.shellHover.exit')}: {exitCode}</span>
          )}
        </span>
      )}
    </span>
  );
}
