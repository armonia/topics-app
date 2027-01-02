import { useT } from '../../hooks/useT';
import '../../lib/i18n-surface-words';

/**
 * The command an option lets run once (AGENT-PERMIT-01), whole and as written, with its folder.
 * `signs` false: this device cannot give the signature it takes, said here before the click.
 */
export function AskCommand({ command, cwd, signs }: { command: string; cwd?: string; signs: boolean | undefined }) {
  const tr = useT();
  return (
    <>
      {[cwd, command].map((text, i) => text && <code key={i} className="block whitespace-pre-wrap break-all">{text}</code>)}
      {signs === false && (
        <div data-testid="ask-cannot-sign" className="text-compact leading-snug text-amber-700 dark:text-amber-400">{tr('ask.command.cannotSign')}</div>
      )}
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
