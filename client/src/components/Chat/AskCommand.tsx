import { useT } from '../../hooks/useT';
import '../../lib/i18n-surface-words';
import { hostOf, type Approval } from './askSignature';

/**
 * The command an option lets run once (AGENT-PERMIT-01), whole and as written, with its folder.
 * An `ssh` says the host it really lands on, or why it stays blocked; a device that cannot give
 * the signature says so. Both before the click.
 */
export function AskCommand({ command, cwd, approval }: { command: string; cwd?: string; approval: Approval | undefined }) {
  const tr = useT();
  const at = approval && hostOf(approval, command);
  const note = 'text-compact leading-snug text-amber-700 dark:text-amber-400';
  return (
    <>
      {[cwd, command].map((text, i) => text && <code key={i} className="block whitespace-pre-wrap break-all">{text}</code>)}
      {at && (
        <div data-testid="ask-command-host" className={at.refused ? note : 'text-compact leading-snug text-app-text break-all'}>
          {at.refused ? tr(`ask.command.host.${at.refused}`) : tr('ask.command.lands', { user: at.user ?? '', host: at.host ?? '', port: at.port ?? '' })}
        </div>
      )}
      {approval && !approval.signs && <div data-testid="ask-cannot-sign" className={note}>{tr('ask.command.cannotSign')}</div>}
    </>
  );
}

/**
 * Why the answer did not go. `onPlain` only when the signature is what was missing: the answer is
 * still on the panel, and it can go without approving the command.
 */
export function AskError({ text, onPlain }: { text: string; onPlain?: () => void }) {
  const tr = useT();
  return (
    <div className="shrink-0 text-compact text-red-500 bg-red-500/5 rounded px-2 py-1">
      {onPlain ? tr('ask.command.notSigned') : text}
      {onPlain && (
        <button type="button" onClick={onPlain} data-testid="ask-send-plain" className="ml-2 underline hover:no-underline coarse:min-h-11">
          {tr('ask.command.plain')}
        </button>
      )}
    </div>
  );
}
